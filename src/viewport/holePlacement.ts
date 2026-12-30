import type { HoleStyle } from '../kernel/holeStandards';
import type { FaceMeta, TessellatedPart } from '../kernel/types';
import { fitCircle3D } from './smartMeasure';

export type Vec3 = [number, number, number];

export type HoleCoordMode = 'uv' | 'world' | 'edges';

export type HoleSnapKind = 'none' | 'face-center' | 'concentric' | 'midpoint' | 'grid';

export interface HoleFaceBasis {
  origin: Vec3;
  normal: Vec3;
  uAxis: Vec3;
  vAxis: Vec3;
}

export interface HoleRefEdgeConstraint {
  edgeIndex: number;
  label: string;
  distanceMm: number;
  lineOrigin: Vec3;
  lineDir: Vec3;
  inwardNormal: Vec3;
  /** Optional segment endpoints on the face plane for highlighting the reference edge */
  start?: Vec3;
  end?: Vec3;
}

export interface HolePreviewState {
  active: boolean;
  partId: string;
  partName: string;
  faceIndex: number;
  entryPoint: Vec3;
  normal: Vec3;
  uAxis: Vec3;
  vAxis: Vec3;
  faceOrigin: Vec3;
  offsetU: number;
  offsetV: number;
  style: HoleStyle;
  diameterMm: number;
  through: boolean;
  depthMm: number;
  counterboreD?: number;
  counterboreDepth?: number;
  countersinkD?: number;
  countersinkAngle?: number;
  tipAngleDeg?: number;
  snapKind: HoleSnapKind;
  snapLabel?: string;
  snapAnchor?: Vec3;
  snapRadiusMm?: number;
  refEdges?: HoleRefEdgeConstraint[];
}

export interface FaceCircularFeature {
  center: Vec3;
  radiusMm: number;
  edgeIndex: number;
}

export interface FaceLinearEdgeFeature {
  start: Vec3;
  end: Vec3;
  midpoint: Vec3;
  dir: Vec3;
  length: number;
  inwardNormal: Vec3;
  edgeIndex: number;
}

export interface FaceBoundaryFeatures {
  circles: FaceCircularFeature[];
  linearEdges: FaceLinearEdgeFeature[];
}

export interface HoleSnapOptions {
  gridStepMm?: number;
  fineSnap?: boolean;
  snapRadiusMm?: number;
}

export interface HoleSnapResult {
  point: Vec3;
  offsetU: number;
  offsetV: number;
  snapKind: HoleSnapKind;
  snapLabel?: string;
  snapAnchor?: Vec3;
  snapRadiusMm?: number;
}

const FACE_PLANE_TOL_MM = 0.25;
const CONCENTRIC_DEDUP_TOL_MM = 0.2;
const DEFAULT_SNAP_RADIUS_MM = 3.0;
const DEFAULT_GRID_STEP_MM = 1.0;
const FINE_GRID_STEP_MM = 0.1;
const RAY_START_OFFSET_MM = 0.05;
const RAY_BARY_EPS = 1e-6;

function cleanZero(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.abs(v) < 1e-10 ? 0 : v;
}

function cleanVec3(v: Vec3): Vec3 {
  return [cleanZero(v[0]), cleanZero(v[1]), cleanZero(v[2])];
}

function sub3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function add3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function scale3(v: Vec3, s: number): Vec3 {
  return [v[0] * s, v[1] * s, v[2] * s];
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function len3(v: Vec3): number {
  return Math.hypot(v[0], v[1], v[2]);
}

function dist3(a: Vec3, b: Vec3): number {
  return Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
}

function normalizeVec3(v: Vec3, fallback: Vec3 = [0, 0, 1]): Vec3 {
  const l = len3(v);
  if (!Number.isFinite(l) || l < 1e-12) return fallback;
  return cleanVec3([v[0] / l, v[1] / l, v[2] / l]);
}

function normalizeGeomType(raw?: string): string {
  const up = (raw ?? '').trim().toUpperCase();
  if (up === 'CERCLE') return 'CIRCLE';
  if (up === 'DROITE') return 'LINE';
  return up;
}

function isCircularGeom(geomType?: string): boolean {
  const g = normalizeGeomType(geomType);
  return g.includes('CIRCL') || g.includes('ARC');
}

function isLinearGeom(geomType?: string): boolean {
  const g = normalizeGeomType(geomType);
  return g === 'LINE' || g === 'STRAIGHT' || g === 'SEGMENT';
}

function formatCompactMm(val: number): string {
  const rounded = Math.round(val * 100) / 100;
  const clean = Math.abs(rounded) < 1e-9 ? 0 : rounded;
  return String(clean);
}

/**
 * Computes the right-handed orthonormal face frame `(origin, normal, uAxis, vAxis)`
 * matching `evaluator.ts`'s `computeOrthonormalBasis` across all 6 cardinal faces
 * and arbitrary tilted planes.
 */
export function computeHoleFaceBasis(face: FaceMeta, hintU?: Vec3): HoleFaceBasis {
  const normal = normalizeVec3(face.normal, [0, 0, 1]);
  let uAxis: Vec3 | null = null;

  if (hintU) {
    const d = dot3(hintU, normal);
    const ortho: Vec3 = [
      hintU[0] - d * normal[0],
      hintU[1] - d * normal[1],
      hintU[2] - d * normal[2],
    ];
    if (Math.hypot(ortho[0], ortho[1], ortho[2]) > 1e-8) {
      uAxis = normalizeVec3(ortho);
    }
  }

  if (!uAxis) {
    if (normal[2] > 0.999999) {
      uAxis = [1, 0, 0];
    } else if (normal[2] < -0.999999) {
      uAxis = [1, 0, 0];
    } else {
      uAxis = normalizeVec3(cross3([0, 0, 1], normal), [1, 0, 0]);
    }
  }

  const vAxis = normalizeVec3(cross3(normal, uAxis), [0, 1, 0]);

  return {
    origin: cleanVec3(face.centroid),
    normal,
    uAxis,
    vAxis,
  };
}

/**
 * Projects a 3D world-space point into face-local `(u, v)` coordinates (mm)
 * relative to `basis.origin`.
 */
export function projectWorldToFaceUV(point: Vec3, basis: HoleFaceBasis): [number, number] {
  const rel = sub3(point, basis.origin);
  return [cleanZero(dot3(rel, basis.uAxis)), cleanZero(dot3(rel, basis.vAxis))];
}

/**
 * Converts face-local `(u, v)` coordinates (mm) back into a 3D world-space point
 * strictly on the face plane.
 */
export function faceUVToWorld(u: number, v: number, basis: HoleFaceBasis): Vec3 {
  return cleanVec3([
    basis.origin[0] + basis.uAxis[0] * u + basis.vAxis[0] * v,
    basis.origin[1] + basis.uAxis[1] * u + basis.vAxis[1] * v,
    basis.origin[2] + basis.uAxis[2] * u + basis.vAxis[2] * v,
  ]);
}

function projectPointToFacePlane(point: Vec3, basis: HoleFaceBasis): Vec3 {
  const [u, v] = projectWorldToFaceUV(point, basis);
  return faceUVToWorld(u, v, basis);
}

function readEdgePoints(flatPoints: number[]): Vec3[] {
  const count = Math.floor(flatPoints.length / 3);
  const pts: Vec3[] = [];
  for (let i = 0; i < count; i++) {
    const x = flatPoints[i * 3];
    const y = flatPoints[i * 3 + 1];
    const z = flatPoints[i * 3 + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    pts.push([x, y, z]);
  }
  return pts;
}

function isPolylineLinear(pts: Vec3[]): boolean {
  if (pts.length < 2) return false;
  const start = pts[0];
  const end = pts[pts.length - 1];
  const chord = sub3(end, start);
  const chordLen = len3(chord);
  if (chordLen < 1e-4) return false;

  const dir = scale3(chord, 1 / chordLen);
  const perpTol = Math.max(0.05, chordLen * 1e-3);
  let polyLen = 0;

  for (let i = 0; i < pts.length; i++) {
    if (i > 0) {
      polyLen += dist3(pts[i - 1], pts[i]);
    }
    const rel = sub3(pts[i], start);
    const along = dot3(rel, dir);
    const proj = add3(start, scale3(dir, along));
    if (dist3(pts[i], proj) > perpTol) {
      return false;
    }
  }

  return polyLen <= chordLen * 1.01 + 1e-3;
}

/**
 * Extracts circular (existing hole / arc / boss) and straight linear boundary features
 * lying on the selected planar face (`|dot(p - origin, normal)| < 0.25mm`).
 */
export function extractFaceBoundaryFeatures(
  part: TessellatedPart,
  face: FaceMeta,
  basis: HoleFaceBasis
): FaceBoundaryFeatures {
  const circles: FaceCircularFeature[] = [];
  const circleRmsErrors: number[] = [];
  const linearEdges: FaceLinearEdgeFeature[] = [];

  for (const edge of part.edges) {
    if (edge.edgeKind === 'seam') continue;
    const pts = readEdgePoints(edge.points);
    if (pts.length < 2) continue;

    // Verify all polyline samples lie within 0.25mm of the face plane
    let onPlane = true;
    for (let i = 0; i < pts.length; i++) {
      const signedDist = dot3(sub3(pts[i], basis.origin), basis.normal);
      if (Math.abs(signedDist) >= FACE_PLANE_TOL_MM) {
        onPlane = false;
        break;
      }
    }
    if (!onPlane) continue;

    // 1. Circular edges / existing holes
    const explicitCircle = isCircularGeom(edge.geomType);
    const explicitLinear = isLinearGeom(edge.geomType);

    if (explicitCircle || (!explicitLinear && pts.length >= 6 && !isPolylineLinear(pts))) {
      const fitted = fitCircle3D(edge.points);
      if (fitted && fitted.radiusMm > 0.05) {
        const axisParallel = Math.abs(dot3(fitted.axis, basis.normal)) > 0.92;
        const tightEnough =
          explicitCircle || fitted.rmsErrorMm <= Math.max(fitted.radiusMm * 0.02, 0.08);
        if (axisParallel && tightEnough) {
          const centerOnPlane = projectPointToFacePlane(fitted.center, basis);
          const existingIdx = circles.findIndex(
            (c) => dist3(c.center, centerOnPlane) <= CONCENTRIC_DEDUP_TOL_MM
          );
          if (existingIdx < 0) {
            circles.push({
              center: centerOnPlane,
              radiusMm: cleanZero(fitted.radiusMm),
              edgeIndex: edge.index,
            });
            circleRmsErrors.push(fitted.rmsErrorMm);
          } else if (
            Math.abs(circles[existingIdx].radiusMm - fitted.radiusMm) <= 0.2 &&
            fitted.rmsErrorMm < circleRmsErrors[existingIdx]
          ) {
            circles[existingIdx] = {
              center: centerOnPlane,
              radiusMm: cleanZero(fitted.radiusMm),
              edgeIndex: edge.index,
            };
            circleRmsErrors[existingIdx] = fitted.rmsErrorMm;
          }
          continue;
        }
      }
    }

    // 2. Straight linear edges
    if (explicitLinear || (!explicitCircle && isPolylineLinear(pts))) {
      const start = projectPointToFacePlane(pts[0], basis);
      const end = projectPointToFacePlane(pts[pts.length - 1], basis);
      const diff = sub3(end, start);
      const length = len3(diff);
      if (length < 1e-4) continue;

      const dir = cleanVec3(scale3(diff, 1 / length));
      const midpoint = cleanVec3([
        (start[0] + end[0]) * 0.5,
        (start[1] + end[1]) * 0.5,
        (start[2] + end[2]) * 0.5,
      ]);

      let inwardNormal = normalizeVec3(cross3(basis.normal, dir));
      const toCentroid = sub3(face.centroid, midpoint);
      if (dot3(toCentroid, inwardNormal) < -1e-9) {
        inwardNormal = cleanVec3([-inwardNormal[0], -inwardNormal[1], -inwardNormal[2]]);
      }

      linearEdges.push({
        start,
        end,
        midpoint,
        dir,
        length: cleanZero(length),
        inwardNormal,
        edgeIndex: edge.index,
      });
    }
  }

  return { circles, linearEdges };
}

/**
 * Snaps a raw 3D point onto the target face plane with priority:
 * 1. Concentric to circular edge / existing hole center (`'concentric'`)
 * 2. Face center (`'face-center'`)
 * 3. Linear edge midpoint (`'midpoint'`)
 * 4. Face-local `(u, v)` grid (`'grid'`, skipped if `gridStepMm <= 0`)
 * 5. Unsnapped face-plane projection (`'none'`)
 */
export function snapHolePointOnFace(
  rawWorldPt: Vec3,
  basis: HoleFaceBasis,
  features: FaceBoundaryFeatures,
  opts?: HoleSnapOptions
): HoleSnapResult {
  const [rawU, rawV] = projectWorldToFaceUV(rawWorldPt, basis);
  const planePt = faceUVToWorld(rawU, rawV, basis);
  const snapRadius = opts?.snapRadiusMm ?? DEFAULT_SNAP_RADIUS_MM;

  if (snapRadius > 0) {
    // Priority 1: Concentric to circular edge / existing hole center
    let bestCircle: FaceCircularFeature | null = null;
    let bestCircleDist = Infinity;
    for (const circle of features.circles) {
      const d = dist3(planePt, circle.center);
      if (d <= snapRadius && d < bestCircleDist) {
        bestCircleDist = d;
        bestCircle = circle;
      }
    }
    if (bestCircle) {
      const [u, v] = projectWorldToFaceUV(bestCircle.center, basis);
      const snappedPt = faceUVToWorld(u, v, basis);
      return {
        point: snappedPt,
        offsetU: u,
        offsetV: v,
        snapKind: 'concentric',
        snapLabel: `Concentric Ø${formatCompactMm(bestCircle.radiusMm * 2)}mm`,
        snapAnchor: snappedPt,
        snapRadiusMm: bestCircle.radiusMm,
      };
    }

    // Priority 2: Face center
    const centerDist = Math.hypot(rawU, rawV);
    if (centerDist <= snapRadius) {
      return {
        point: cleanVec3(basis.origin),
        offsetU: 0,
        offsetV: 0,
        snapKind: 'face-center',
        snapLabel: 'Face Center',
        snapAnchor: cleanVec3(basis.origin),
      };
    }

    // Priority 3: Linear edge midpoint
    let bestEdge: FaceLinearEdgeFeature | null = null;
    let bestEdgeDist = Infinity;
    for (const edge of features.linearEdges) {
      const d = dist3(planePt, edge.midpoint);
      if (d <= snapRadius && d < bestEdgeDist) {
        bestEdgeDist = d;
        bestEdge = edge;
      }
    }
    if (bestEdge) {
      const [u, v] = projectWorldToFaceUV(bestEdge.midpoint, basis);
      const snappedPt = faceUVToWorld(u, v, basis);
      return {
        point: snappedPt,
        offsetU: u,
        offsetV: v,
        snapKind: 'midpoint',
        snapLabel: 'Edge Midpoint',
        snapAnchor: snappedPt,
      };
    }
  }

  // Priority 4: Face-local (u, v) grid snap
  const rawGridStep = opts?.gridStepMm ?? DEFAULT_GRID_STEP_MM;
  if (rawGridStep > 0) {
    const step = opts?.fineSnap ? FINE_GRID_STEP_MM : rawGridStep;
    const snappedU = cleanZero(Math.round(rawU / step) * step);
    const snappedV = cleanZero(Math.round(rawV / step) * step);
    const snappedPt = faceUVToWorld(snappedU, snappedV, basis);
    return {
      point: snappedPt,
      offsetU: snappedU,
      offsetV: snappedV,
      snapKind: 'grid',
      snapLabel: `Grid ${formatCompactMm(step)}mm`,
    };
  }

  // Priority 5: Unsnapped projection onto face plane
  return {
    point: planePt,
    offsetU: rawU,
    offsetV: rawV,
    snapKind: 'none',
  };
}

/**
 * Projects a 3D point perpendicularly onto a reference edge line, returning
 * the foot point on the infinite edge line and signed distance along `inwardNormal`.
 */
export function projectPointOntoRefEdge(
  point: Vec3,
  refEdge: HoleRefEdgeConstraint
): { foot: Vec3; signedDistanceMm: number } {
  const dir = normalizeVec3(refEdge.lineDir, [1, 0, 0]);
  const inward = normalizeVec3(refEdge.inwardNormal, [0, 1, 0]);
  const rel = sub3(point, refEdge.lineOrigin);
  const t = dot3(rel, dir);
  const foot = cleanVec3(add3(refEdge.lineOrigin, scale3(dir, t)));
  const signedDistanceMm = cleanZero(dot3(sub3(point, foot), inward));
  return { foot, signedDistanceMm };
}

/**
 * Creates a reference-edge distance constraint measuring `currentPoint`'s
 * perpendicular distance inward from `edge`.
 */
export function makeRefEdgeConstraint(
  edge: FaceLinearEdgeFeature,
  currentPoint: Vec3,
  label?: string
): HoleRefEdgeConstraint {
  const lineOrigin = cleanVec3(edge.midpoint);
  const lineDir = normalizeVec3(edge.dir, [1, 0, 0]);
  const inwardNormal = normalizeVec3(edge.inwardNormal, [0, 1, 0]);
  const signedDist = dot3(sub3(currentPoint, lineOrigin), inwardNormal);

  return {
    edgeIndex: edge.edgeIndex,
    label: label && label.trim().length > 0 ? label : `Edge #${edge.edgeIndex}`,
    distanceMm: cleanZero(signedDist),
    lineOrigin,
    lineDir,
    inwardNormal,
    start: cleanVec3(edge.start),
    end: cleanVec3(edge.end),
  };
}

function projectNormalToFacePlane(rawNormal: Vec3, basis: HoleFaceBasis): Vec3 {
  const out = dot3(rawNormal, basis.normal);
  const inPlane: Vec3 = [
    rawNormal[0] - out * basis.normal[0],
    rawNormal[1] - out * basis.normal[1],
    rawNormal[2] - out * basis.normal[2],
  ];
  return normalizeVec3(inPlane, basis.uAxis);
}

/**
 * Solves the exact 3D hole center on the face plane from 0, 1, or 2 reference edges:
 * - 0 edges: projects `fallbackPoint` onto the face plane
 * - 1 edge: moves `fallbackPoint` perpendicularly to exact `distanceMm` while preserving tangential coordinate
 * - 2 non-parallel edges: solves the 2×2 face-plane linear system for exact `(d1, d2)` distances
 */
export function solvePointFromRefEdges(
  refEdges: readonly HoleRefEdgeConstraint[],
  basis: HoleFaceBasis,
  fallbackPoint: Vec3
): Vec3 {
  const basePt = projectPointToFacePlane(fallbackPoint, basis);
  if (refEdges.length === 0) {
    return basePt;
  }

  const solveSingle = (edge: HoleRefEdgeConstraint, anchor: Vec3): Vec3 => {
    const n = projectNormalToFacePlane(edge.inwardNormal, basis);
    const originOnPlane = projectPointToFacePlane(edge.lineOrigin, basis);
    const currentDist = dot3(sub3(anchor, originOnPlane), n);
    const delta = edge.distanceMm - currentDist;
    return projectPointToFacePlane(add3(anchor, scale3(n, delta)), basis);
  };

  if (refEdges.length === 1) {
    return solveSingle(refEdges[0], basePt);
  }

  const e1 = refEdges[0];
  const e2 = refEdges[1];
  const n1 = projectNormalToFacePlane(e1.inwardNormal, basis);
  const n2 = projectNormalToFacePlane(e2.inwardNormal, basis);
  const o1 = projectPointToFacePlane(e1.lineOrigin, basis);
  const o2 = projectPointToFacePlane(e2.lineOrigin, basis);

  // Solve in face-local (u, v):
  //   u * (uAxis · n_i) + v * (vAxis · n_i) = d_i + (o_i - basis.origin) · n_i
  const a11 = dot3(basis.uAxis, n1);
  const a12 = dot3(basis.vAxis, n1);
  const b1 = e1.distanceMm + dot3(sub3(o1, basis.origin), n1);

  const a21 = dot3(basis.uAxis, n2);
  const a22 = dot3(basis.vAxis, n2);
  const b2 = e2.distanceMm + dot3(sub3(o2, basis.origin), n2);

  const det = a11 * a22 - a12 * a21;
  if (Math.abs(det) <= 1e-4) {
    // Parallel reference edges cannot form a unique 2D intersection; satisfy first edge
    return solveSingle(e1, basePt);
  }

  const u = (b1 * a22 - b2 * a12) / det;
  const v = (a11 * b2 - a21 * b1) / det;
  return faceUVToWorld(cleanZero(u), cleanZero(v), basis);
}

function rayAABBExitDepth(
  rayOrigin: Vec3,
  rayDir: Vec3,
  bboxMin: Vec3,
  bboxMax: Vec3
): number | null {
  let tMin = -Infinity;
  let tMax = Infinity;

  for (let axis = 0; axis < 3; axis++) {
    const o = rayOrigin[axis];
    const d = rayDir[axis];
    const minB = bboxMin[axis];
    const maxB = bboxMax[axis];

    if (Math.abs(d) < 1e-10) {
      if (o < minB - 1e-4 || o > maxB + 1e-4) {
        return null;
      }
      continue;
    }

    let t1 = (minB - o) / d;
    let t2 = (maxB - o) / d;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return null;
  }

  if (!Number.isFinite(tMax) || tMax <= RAY_START_OFFSET_MM + 0.1) {
    return null;
  }
  return tMax - RAY_START_OFFSET_MM;
}

/**
 * Computes the exact through-hole exit depth along `-normal` from `entryPoint`
 * using a Möller-Trumbore ray-triangle test across all triangles of `part`,
 * returning the farthest exit hit distance (clamped `>= 1mm`), with a
 * bounding-box ray/projection fallback if no exit triangle is intersected.
 */
export function computeThroughExitDepth(
  entryPoint: Vec3,
  normal: Vec3,
  part: TessellatedPart
): number {
  const n = normalizeVec3(normal, [0, 0, 1]);
  const inwardDir: Vec3 = cleanVec3([-n[0], -n[1], -n[2]]);
  const rayOrigin: Vec3 = [
    entryPoint[0] + n[0] * RAY_START_OFFSET_MM,
    entryPoint[1] + n[1] * RAY_START_OFFSET_MM,
    entryPoint[2] + n[2] * RAY_START_OFFSET_MM,
  ];

  const pos = part.positions;
  const idx = part.indices;
  const triCount = Math.floor(idx.length / 3);

  const rx = rayOrigin[0];
  const ry = rayOrigin[1];
  const rz = rayOrigin[2];
  const dx = inwardDir[0];
  const dy = inwardDir[1];
  const dz = inwardDir[2];

  let maxExitDepth = -1;

  for (let t = 0; t < triCount; t++) {
    const i0 = idx[t * 3] * 3;
    const i1 = idx[t * 3 + 1] * 3;
    const i2 = idx[t * 3 + 2] * 3;

    const v0x = pos[i0];
    const v0y = pos[i0 + 1];
    const v0z = pos[i0 + 2];

    const e1x = pos[i1] - v0x;
    const e1y = pos[i1 + 1] - v0y;
    const e1z = pos[i1 + 2] - v0z;

    const e2x = pos[i2] - v0x;
    const e2y = pos[i2 + 1] - v0y;
    const e2z = pos[i2 + 2] - v0z;

    // h = cross(inwardDir, e2)
    const hx = dy * e2z - dz * e2y;
    const hy = dz * e2x - dx * e2z;
    const hz = dx * e2y - dy * e2x;

    const a = e1x * hx + e1y * hy + e1z * hz;
    if (Math.abs(a) < 1e-10) continue;

    const f = 1 / a;
    const sx = rx - v0x;
    const sy = ry - v0y;
    const sz = rz - v0z;

    const u = f * (sx * hx + sy * hy + sz * hz);
    if (u < -RAY_BARY_EPS || u > 1 + RAY_BARY_EPS) continue;

    // q = cross(s, e1)
    const qx = sy * e1z - sz * e1y;
    const qy = sz * e1x - sx * e1z;
    const qz = sx * e1y - sy * e1x;

    const v = f * (dx * qx + dy * qy + dz * qz);
    if (v < -RAY_BARY_EPS || u + v > 1 + RAY_BARY_EPS) continue;

    const hitT = f * (e2x * qx + e2y * qy + e2z * qz);
    const depth = hitT - RAY_START_OFFSET_MM;
    // Ignore self-hits on the entry face itself (depth ≈ 0)
    if (depth > 0.15 && depth > maxExitDepth) {
      maxExitDepth = depth;
    }
  }

  if (maxExitDepth > 0) {
    return cleanZero(Math.max(1, maxExitDepth));
  }

  // Fallback 1: exact ray-AABB exit slab distance
  const slabDepth = rayAABBExitDepth(rayOrigin, inwardDir, part.bbox.min, part.bbox.max);
  if (slabDepth !== null) {
    return cleanZero(Math.max(1, slabDepth));
  }

  // Fallback 2: bounding-box extreme corner projection along inwardDir
  const farCorner: Vec3 = [
    inwardDir[0] >= 0 ? part.bbox.max[0] : part.bbox.min[0],
    inwardDir[1] >= 0 ? part.bbox.max[1] : part.bbox.min[1],
    inwardDir[2] >= 0 ? part.bbox.max[2] : part.bbox.min[2],
  ];
  const projDepth = dot3(sub3(farCorner, entryPoint), inwardDir);
  return cleanZero(Math.max(1, projDepth));
}
