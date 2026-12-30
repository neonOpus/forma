import type { EdgeMeta, FaceMeta, TessellatedPart } from '../kernel/types';
import type { SelectionTarget } from '../types/selection';

export type Vec3 = [number, number, number];

export type EntityMeasurementKind =
  | 'cylinder-face'
  | 'planar-face'
  | 'curved-face'
  | 'circular-edge'
  | 'linear-edge'
  | 'curved-edge'
  | 'part';

export interface FittedCircle3D {
  center: Vec3;
  axis: Vec3;
  radiusMm: number;
  diameterMm: number;
  rmsErrorMm: number;
}

export interface FittedCylinder3D {
  center: Vec3;
  axis: Vec3;
  radiusMm: number;
  diameterMm: number;
  /** Axial height (span along cylinder axis between end caps) in mm */
  heightMm: number;
  areaMm2: number;
  rmsErrorMm: number;
  /** True when surface normals point inward toward the axis (internal bore / hole) */
  isInternalBore: boolean;
}

export interface SingleEntityMeasurement {
  kind: EntityMeasurementKind;
  partName: string;
  geomType: string;
  label: string;
  semantic?: string;
  /** Exact diameter in mm for cylindrical faces or circular edges */
  diameterMm?: number;
  /** Exact radius in mm for cylindrical faces or circular edges */
  radiusMm?: number;
  /** Exact axial height in mm for cylindrical faces */
  heightMm?: number;
  /** True when a cylindrical face is an internal bore rather than external boss */
  isInternalBore?: boolean;
  /** Exact arc/polyline length in mm for edges */
  lengthMm?: number;
  /** Straight-line chord length in mm between start and end vertices of an edge */
  chordLengthMm?: number;
  /** Exact triangulated surface area in mm² for faces */
  areaMm2?: number;
  /** Unit surface normal for planar faces */
  normal?: Vec3;
  /** Unit axis vector for cylinders or circle plane normal for circular edges */
  axis?: Vec3;
  /** Characteristic center (fitted circle/cylinder center, face centroid, or edge midpoint) */
  center: Vec3;
  /** Picked anchor point on the entity (hitPoint fallback to center) */
  anchorPoint: Vec3;
  /** Concise human-readable engineering summary */
  summary: string;
}

export type PairRelationKind =
  | 'parallel-planes'
  | 'angled-planes'
  | 'coaxial-cylinders'
  | 'parallel-cylinders'
  | 'cylinder-to-plane'
  | 'point-to-point';

export interface PairEntityMeasurement {
  relation: PairRelationKind;
  entityA: SingleEntityMeasurement;
  entityB: SingleEntityMeasurement;
  /** Primary engineering minimum / characteristic distance in mm */
  minDistanceMm: number;
  /** Exact Euclidean 3D distance between picked anchor points in mm */
  euclideanDistanceMm: number;
  /** Exact center-to-center distance between entity centers in mm */
  centerDistanceMm: number;
  /** Exact signed plane-to-plane gap (pB - pA) · nA in mm for parallel planar faces */
  signedGapMm?: number;
  /** True when two planar faces or two cylinder axes are parallel */
  isParallel?: boolean;
  /** True when two cylinders or circular edges share the same axis */
  isCoaxial?: boolean;
  /** Exact dihedral or axis-to-axis angle in degrees [0, 90] */
  angleDeg?: number;
  /** Radial clearance |Ra - Rb| (coaxial) or surface-to-surface gap (parallel cylinders) in mm */
  radialClearanceMm?: number;
  /** Perpendicular distance between two parallel cylinder axes in mm */
  axisSpacingMm?: number;
  /** Exact far-end axial depth/height of a perpendicular cylinder relative to a plane in mm */
  axialDepthMm?: number;
  /** Signed ΔX component (anchorB.x - anchorA.x) in mm */
  dx: number;
  /** Signed ΔY component (anchorB.y - anchorA.y) in mm */
  dy: number;
  /** Signed ΔZ component (anchorB.z - anchorA.z) in mm */
  dz: number;
  /** Optimal 3D calliper display endpoints in mm */
  displayPointA: Vec3;
  displayPointB: Vec3;
  /** Concise engineering readout headline */
  headline: string;
}

const PARALLEL_ANGLE_TOL_DEG = 0.5;
const COAXIAL_SPACING_TOL_MM = 0.05;

function cleanZero(v: number): number {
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

function normalize3(v: Vec3): Vec3 | null {
  const l = len3(v);
  if (!Number.isFinite(l) || l < 1e-12) return null;
  return cleanVec3([v[0] / l, v[1] / l, v[2] / l]);
}

function canonicalizeAxis(v: Vec3): Vec3 {
  const n = normalize3(v) ?? [0, 0, 1];
  const ax = Math.abs(n[0]);
  const ay = Math.abs(n[1]);
  const az = Math.abs(n[2]);
  if (az >= ax && az >= ay) {
    return n[2] < 0 ? cleanVec3([-n[0], -n[1], -n[2]]) : n;
  }
  if (ay >= ax && ay >= az) {
    return n[1] < 0 ? cleanVec3([-n[0], -n[1], -n[2]]) : n;
  }
  return n[0] < 0 ? cleanVec3([-n[0], -n[1], -n[2]]) : n;
}

function buildOrthonormalBasis(normal: Vec3): { u: Vec3; v: Vec3 } {
  const ref: Vec3 = Math.abs(normal[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const u = normalize3(cross3(ref, normal)) ?? [1, 0, 0];
  const v = normalize3(cross3(normal, u)) ?? [0, 1, 0];
  return { u, v };
}

function formatMm(v: number, decimals = 2): string {
  const clean = Math.abs(v) < 1e-5 ? 0 : v;
  return clean.toFixed(decimals);
}

function normalizeGeomType(raw?: string): string {
  const up = (raw ?? '').trim().toUpperCase();
  if (up === 'CYLINDRE') return 'CYLINDER';
  if (up === 'PLAN') return 'PLANE';
  if (up === 'CERCLE') return 'CIRCLE';
  if (up === 'DROITE') return 'LINE';
  if (up === 'TORE') return 'TORUS';
  return up || 'ENTITY';
}

function isCylinderGeom(geomType?: string): boolean {
  const g = normalizeGeomType(geomType);
  return g.includes('CYLIND');
}

function isPlanarGeom(geomType?: string): boolean {
  const g = normalizeGeomType(geomType);
  return g === 'PLANE' || g.includes('PLAN');
}

function isCircularEdgeGeom(geomType?: string): boolean {
  const g = normalizeGeomType(geomType);
  return g.includes('CIRCL') || g.includes('ARC');
}

function isLinearEdgeGeom(geomType?: string): boolean {
  const g = normalizeGeomType(geomType);
  return g === 'LINE' || g === 'STRAIGHT' || g === 'SEGMENT';
}

/**
 * Closed-form centered 2D Kåsa algebraic least-squares circle fit.
 * Exact for 3 points (circumcircle) and numerically conditioned at any offset from origin.
 */
function fitCircle2D(
  xs: number[],
  ys: number[]
): { cx: number; cy: number; radius: number; rmsError: number } | null {
  const n = xs.length;
  if (n < 3 || ys.length !== n) return null;

  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += xs[i];
    my += ys[i];
  }
  mx /= n;
  my /= n;

  let suu = 0;
  let suv = 0;
  let svv = 0;
  let suz = 0;
  let svz = 0;
  let sz = 0;

  for (let i = 0; i < n; i++) {
    const u = xs[i] - mx;
    const v = ys[i] - my;
    const z = u * u + v * v;
    suu += u * u;
    suv += u * v;
    svv += v * v;
    suz += u * z;
    svz += v * z;
    sz += z;
  }

  const denom = 2 * (suu * svv - suv * suv);
  if (!Number.isFinite(denom) || Math.abs(denom) < 1e-12) return null;

  const uc = (svv * suz - suv * svz) / denom;
  const vc = (suu * svz - suv * suz) / denom;
  const c = sz / n;
  const rSq = c + uc * uc + vc * vc;
  if (!Number.isFinite(rSq) || rSq <= 1e-10) return null;

  const radius = Math.sqrt(rSq);
  const cx = mx + uc;
  const cy = my + vc;

  let errSqSum = 0;
  for (let i = 0; i < n; i++) {
    const d = Math.hypot(xs[i] - cx, ys[i] - cy) - radius;
    errSqSum += d * d;
  }
  const rmsError = Math.sqrt(errSqSum / n);

  return { cx, cy, radius, rmsError };
}

/**
 * Cyclic Jacobi eigenvalue decomposition for a 3×3 symmetric matrix.
 * Returns eigenvectors sorted by ascending eigenvalue (index 0 is smallest eigenvalue).
 */
function symmetricEigen3x3(
  m00: number,
  m01: number,
  m02: number,
  m11: number,
  m12: number,
  m22: number
): Array<{ value: number; vector: Vec3 }> {
  const a = [
    [m00, m01, m02],
    [m01, m11, m12],
    [m02, m12, m22],
  ];
  const v = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];

  const pairs: Array<[number, number]> = [
    [0, 1],
    [0, 2],
    [1, 2],
  ];

  for (let iter = 0; iter < 24; iter++) {
    let maxOff = 0;
    for (const [p, q] of pairs) {
      const apq = a[p][q];
      const absApq = Math.abs(apq);
      if (absApq > maxOff) maxOff = absApq;
      if (absApq < 1e-14) continue;

      const tau = (a[q][q] - a[p][p]) / (2 * apq);
      const t =
        tau >= 0
          ? 1 / (tau + Math.sqrt(1 + tau * tau))
          : -1 / (-tau + Math.sqrt(1 + tau * tau));
      const c = 1 / Math.sqrt(1 + t * t);
      const s = t * c;

      const app = a[p][p];
      const aqq = a[q][q];
      a[p][p] = app - t * apq;
      a[q][q] = aqq + t * apq;
      a[p][q] = 0;
      a[q][p] = 0;

      for (let r = 0; r < 3; r++) {
        if (r === p || r === q) continue;
        const arp = a[r][p];
        const arq = a[r][q];
        a[r][p] = c * arp - s * arq;
        a[p][r] = a[r][p];
        a[r][q] = s * arp + c * arq;
        a[q][r] = a[r][q];
      }

      for (let r = 0; r < 3; r++) {
        const vrp = v[r][p];
        const vrq = v[r][q];
        v[r][p] = c * vrp - s * vrq;
        v[r][q] = s * vrp + c * vrq;
      }
    }
    if (maxOff < 1e-13) break;
  }

  const results: Array<{ value: number; vector: Vec3 }> = [0, 1, 2].map((col) => ({
    value: a[col][col],
    vector: normalize3([v[0][col], v[1][col], v[2][col]]) ?? [0, 0, 1],
  }));
  results.sort((x, y) => x.value - y.value);
  return results;
}

/**
 * Computes exact cumulative polyline arc length from flat xyz coordinates `[x0,y0,z0,...]`.
 */
export function computePolylineLengthMm(points: number[]): number {
  const count = Math.floor(points.length / 3);
  if (count < 2) return 0;
  let total = 0;
  for (let i = 0; i < count - 1; i++) {
    const a = i * 3;
    const b = (i + 1) * 3;
    total += Math.hypot(
      points[b] - points[a],
      points[b + 1] - points[a + 1],
      points[b + 2] - points[a + 2]
    );
  }
  return cleanZero(total);
}

/**
 * Fits an exact 3D circle (center, unit plane normal/axis, radius, diameter) to a circular
 * edge's flat xyz polyline points. Works for both full 360° circles and partial circular arcs.
 */
export function fitCircle3D(points: number[]): FittedCircle3D | null {
  const rawCount = Math.floor(points.length / 3);
  if (rawCount < 3) return null;

  // Deduplicate adjacent nearly identical samples
  const pts: Vec3[] = [];
  for (let i = 0; i < rawCount; i++) {
    const p: Vec3 = [points[i * 3], points[i * 3 + 1], points[i * 3 + 2]];
    if (
      !Number.isFinite(p[0]) ||
      !Number.isFinite(p[1]) ||
      !Number.isFinite(p[2])
    ) {
      continue;
    }
    if (pts.length === 0 || dist3(pts[pts.length - 1], p) > 1e-5) {
      pts.push(p);
    }
  }
  if (pts.length >= 2 && dist3(pts[0], pts[pts.length - 1]) < 1e-4) {
    pts.pop();
  }
  if (pts.length < 3) return null;

  // Mean centroid of sample points
  let mx = 0;
  let my = 0;
  let mz = 0;
  for (const p of pts) {
    mx += p[0];
    my += p[1];
    mz += p[2];
  }
  const mean: Vec3 = [mx / pts.length, my / pts.length, mz / pts.length];

  // Fit exact circle plane normal via 3×3 position covariance smallest eigenvector
  let c00 = 0;
  let c01 = 0;
  let c02 = 0;
  let c11 = 0;
  let c12 = 0;
  let c22 = 0;
  for (const p of pts) {
    const dx = p[0] - mean[0];
    const dy = p[1] - mean[1];
    const dz = p[2] - mean[2];
    c00 += dx * dx;
    c01 += dx * dy;
    c02 += dx * dz;
    c11 += dy * dy;
    c12 += dy * dz;
    c22 += dz * dz;
  }

  let planeNormal: Vec3 | null = null;
  const eigs = symmetricEigen3x3(c00, c01, c02, c11, c12, c22);
  if (eigs[2].value > 1e-10 && eigs[1].value > 1e-10) {
    planeNormal = eigs[0].vector;
  } else {
    // Fallback to well-spread 3-point cross product
    const p0 = pts[0];
    const p1 = pts[Math.floor(pts.length / 3)];
    const p2 = pts[Math.floor((2 * pts.length) / 3)];
    planeNormal = normalize3(cross3(sub3(p1, p0), sub3(p2, p0)));
  }

  if (!planeNormal) return null;
  const axis = canonicalizeAxis(planeNormal);
  const { u, v } = buildOrthonormalBasis(axis);

  // Project points onto circle plane (u, v) and run exact 2D Kåsa circle fit
  const xs: number[] = new Array(pts.length);
  const ys: number[] = new Array(pts.length);
  for (let i = 0; i < pts.length; i++) {
    const rel = sub3(pts[i], mean);
    xs[i] = dot3(rel, u);
    ys[i] = dot3(rel, v);
  }

  const fit2d = fitCircle2D(xs, ys);
  if (!fit2d || fit2d.radius < 1e-4) return null;

  // Guard against straight lines or wild non-circular curves
  if (fit2d.rmsError > Math.max(fit2d.radius * 0.08, 0.35)) {
    return null;
  }

  const center = cleanVec3(
    add3(mean, add3(scale3(u, fit2d.cx), scale3(v, fit2d.cy)))
  );

  return {
    center,
    axis,
    radiusMm: cleanZero(fit2d.radius),
    diameterMm: cleanZero(fit2d.radius * 2),
    rmsErrorMm: cleanZero(fit2d.rmsError),
  };
}

/**
 * Collects triangle indices belonging to a given `FaceMeta` on a `TessellatedPart`.
 */
function collectFaceTriangles(part: TessellatedPart, face: FaceMeta): number[] {
  const triCountTotal = Math.floor(part.indices.length / 3);
  const tris: number[] = [];

  if (part.triangleFaceIds.length === triCountTotal) {
    for (let t = 0; t < triCountTotal; t++) {
      if (part.triangleFaceIds[t] === face.index) {
        tris.push(t);
      }
    }
  }

  if (tris.length === 0 && face.triCount > 0) {
    const end = Math.min(triCountTotal, face.triStart + face.triCount);
    for (let t = Math.max(0, face.triStart); t < end; t++) {
      tris.push(t);
    }
  }

  return tris;
}

/**
 * Computes exact triangulated surface area (mm²) for a B-Rep face.
 */
export function computeFaceAreaMm2(part: TessellatedPart, face: FaceMeta): number {
  const tris = collectFaceTriangles(part, face);
  if (tris.length === 0) return 0;

  const pos = part.positions;
  const idx = part.indices;
  let totalArea = 0;

  for (let i = 0; i < tris.length; i++) {
    const t = tris[i];
    const i0 = idx[t * 3] * 3;
    const i1 = idx[t * 3 + 1] * 3;
    const i2 = idx[t * 3 + 2] * 3;

    const e1x = pos[i1] - pos[i0];
    const e1y = pos[i1 + 1] - pos[i0 + 1];
    const e1z = pos[i1 + 2] - pos[i0 + 2];

    const e2x = pos[i2] - pos[i0];
    const e2y = pos[i2 + 1] - pos[i0 + 1];
    const e2z = pos[i2 + 2] - pos[i0 + 2];

    const cx = e1y * e2z - e1z * e2y;
    const cy = e1z * e2x - e1x * e2z;
    const cz = e1x * e2y - e1y * e2x;

    totalArea += 0.5 * Math.hypot(cx, cy, cz);
  }

  return cleanZero(totalArea);
}

/**
 * Fits an exact cylinder (axis, center, radius, diameter, area, internal-bore flag) from
 * a cylindrical face's mesh triangles and normals. Works for any 3D axis orientation and
 * for both full 360° cylinders and partial cylindrical arcs (e.g., fillets, slot walls).
 */
export function fitCylinderFromFace(
  part: TessellatedPart,
  face: FaceMeta
): FittedCylinder3D | null {
  const tris = collectFaceTriangles(part, face);
  if (tris.length === 0) return null;

  const pos = part.positions;
  const nrm = part.normals;
  const idx = part.indices;
  const hasVertexNormals = nrm.length === pos.length && nrm.length > 0;

  const uniqueVertexIds = new Set<number>();
  const sampleNormals: Vec3[] = [];
  let areaMm2 = 0;

  for (let i = 0; i < tris.length; i++) {
    const t = tris[i];
    const v0 = idx[t * 3];
    const v1 = idx[t * 3 + 1];
    const v2 = idx[t * 3 + 2];
    uniqueVertexIds.add(v0);
    uniqueVertexIds.add(v1);
    uniqueVertexIds.add(v2);

    const i0 = v0 * 3;
    const i1 = v1 * 3;
    const i2 = v2 * 3;
    const p0: Vec3 = [pos[i0], pos[i0 + 1], pos[i0 + 2]];
    const p1: Vec3 = [pos[i1], pos[i1 + 1], pos[i1 + 2]];
    const p2: Vec3 = [pos[i2], pos[i2 + 1], pos[i2 + 2]];

    const cr = cross3(sub3(p1, p0), sub3(p2, p0));
    const crLen = len3(cr);
    areaMm2 += 0.5 * crLen;

    if (!hasVertexNormals && crLen > 1e-10) {
      sampleNormals.push([cr[0] / crLen, cr[1] / crLen, cr[2] / crLen]);
    }
  }

  const vertices: Vec3[] = [];
  const vertexNormals: Vec3[] = [];

  for (const vid of uniqueVertexIds) {
    const o = vid * 3;
    const p: Vec3 = [pos[o], pos[o + 1], pos[o + 2]];
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(p[2])) {
      continue;
    }
    vertices.push(p);
    if (hasVertexNormals) {
      const vn = normalize3([nrm[o], nrm[o + 1], nrm[o + 2]]);
      if (vn) {
        sampleNormals.push(vn);
        vertexNormals.push(vn);
      } else {
        vertexNormals.push([0, 0, 0]);
      }
    }
  }

  if (vertices.length < 3 || sampleNormals.length < 2) return null;

  // Step 1: On a cylinder, every normal satisfies n_i · axis = 0.
  // Therefore `axis` is the eigenvector of M = Σ (n_i ⊗ n_i) with the smallest eigenvalue.
  let m00 = 0;
  let m01 = 0;
  let m02 = 0;
  let m11 = 0;
  let m12 = 0;
  let m22 = 0;
  for (const n of sampleNormals) {
    m00 += n[0] * n[0];
    m01 += n[0] * n[1];
    m02 += n[0] * n[2];
    m11 += n[1] * n[1];
    m12 += n[1] * n[2];
    m22 += n[2] * n[2];
  }

  const eigs = symmetricEigen3x3(m00, m01, m02, m11, m12, m22);
  // Require at least two distinct normal directions spanning the radial plane
  if (eigs[2].value < 1e-8 || eigs[1].value / eigs[2].value < 1e-6) {
    return null;
  }

  const axis = canonicalizeAxis(eigs[0].vector);
  const { u, v } = buildOrthonormalBasis(axis);

  // Reference point = mean of vertices
  let rx = 0;
  let ry = 0;
  let rz = 0;
  for (const p of vertices) {
    rx += p[0];
    ry += p[1];
    rz += p[2];
  }
  const ref: Vec3 = [rx / vertices.length, ry / vertices.length, rz / vertices.length];

  // Step 2: Project vertices into the cross-section plane perpendicular to `axis`
  // Deduplicate 2D cross-section points (top/bottom rings share identical (u,v))
  const xs: number[] = [];
  const ys: number[] = [];
  let tMin = Infinity;
  let tMax = -Infinity;

  for (const p of vertices) {
    const rel = sub3(p, ref);
    const t = dot3(rel, axis);
    if (t < tMin) tMin = t;
    if (t > tMax) tMax = t;
    xs.push(dot3(rel, u));
    ys.push(dot3(rel, v));
  }

  const fit2d = fitCircle2D(xs, ys);
  if (!fit2d || fit2d.radius < 1e-4) return null;

  if (fit2d.rmsError > Math.max(fit2d.radius * 0.08, 0.35)) {
    return null;
  }

  const tMid = Number.isFinite(tMin) && Number.isFinite(tMax) ? 0.5 * (tMin + tMax) : 0;
  const heightMm =
    Number.isFinite(tMin) && Number.isFinite(tMax) ? cleanZero(Math.max(0, tMax - tMin)) : 0;
  const center = cleanVec3(
    add3(ref, add3(add3(scale3(u, fit2d.cx), scale3(v, fit2d.cy)), scale3(axis, tMid)))
  );

  // Determine whether normals point inward (bore/hole) or outward (boss/shaft)
  let outwardScore = 0;
  if (hasVertexNormals && vertexNormals.length === vertices.length) {
    for (let i = 0; i < vertices.length; i++) {
      const radial = sub3(vertices[i], center);
      const radialPerp = sub3(radial, scale3(axis, dot3(radial, axis)));
      outwardScore += dot3(radialPerp, vertexNormals[i]);
    }
  } else {
    for (let i = 0; i < tris.length; i++) {
      const t = tris[i];
      const i0 = idx[t * 3] * 3;
      const i1 = idx[t * 3 + 1] * 3;
      const i2 = idx[t * 3 + 2] * 3;
      const p0: Vec3 = [pos[i0], pos[i0 + 1], pos[i0 + 2]];
      const p1: Vec3 = [pos[i1], pos[i1 + 1], pos[i1 + 2]];
      const p2: Vec3 = [pos[i2], pos[i2 + 1], pos[i2 + 2]];
      const triCenter: Vec3 = [
        (p0[0] + p1[0] + p2[0]) / 3,
        (p0[1] + p1[1] + p2[1]) / 3,
        (p0[2] + p1[2] + p2[2]) / 3,
      ];
      const triN = normalize3(cross3(sub3(p1, p0), sub3(p2, p0)));
      if (!triN) continue;
      const radial = sub3(triCenter, center);
      const radialPerp = sub3(radial, scale3(axis, dot3(radial, axis)));
      outwardScore += dot3(radialPerp, triN);
    }
  }

  return {
    center,
    axis,
    radiusMm: cleanZero(fit2d.radius),
    diameterMm: cleanZero(fit2d.radius * 2),
    heightMm,
    areaMm2: cleanZero(areaMm2),
    rmsErrorMm: cleanZero(fit2d.rmsError),
    isInternalBore: outwardScore < 0,
  };
}

function resolvePart(parts: TessellatedPart[], target: SelectionTarget): TessellatedPart | undefined {
  return (
    parts.find((p) => p.id === target.partId) ??
    parts.find((p) => p.name === target.partName)
  );
}

function resolveFace(part: TessellatedPart | undefined, face: FaceMeta): FaceMeta {
  if (!part) return face;
  if (part.faces[face.index]?.index === face.index) return part.faces[face.index];
  return part.faces.find((f) => f.index === face.index) ?? face;
}

function resolveEdge(part: TessellatedPart | undefined, edge: EdgeMeta): EdgeMeta {
  if (!part) return edge;
  if (part.edges[edge.index]?.index === edge.index) return part.edges[edge.index];
  return part.edges.find((e) => e.index === edge.index) ?? edge;
}

/**
 * Inspects a single picked B-Rep entity (cylindrical face, circular edge, planar face,
 * linear/curved edge, or part) and extracts exact engineering measurements.
 */
export function inspectSingleEntity(
  target: SelectionTarget,
  part?: TessellatedPart
): SingleEntityMeasurement {
  if (target.kind === 'face' && target.face) {
    const face = resolveFace(part, target.face);
    const geomType = normalizeGeomType(face.geomType);
    const areaMm2 = part ? computeFaceAreaMm2(part, face) : undefined;
    const anchorPoint = cleanVec3(target.hitPoint ?? face.centroid);
    const semantic = face.semantic ?? target.semanticSelector;

    if (isCylinderGeom(geomType) && part) {
      const fitted = fitCylinderFromFace(part, face);
      if (fitted) {
        const tag = fitted.isInternalBore ? 'Bore' : 'Cylinder';
        return {
          kind: 'cylinder-face',
          partName: target.partName,
          geomType,
          label: `${tag} Ø ${formatMm(fitted.diameterMm)} mm`,
          semantic,
          diameterMm: fitted.diameterMm,
          radiusMm: fitted.radiusMm,
          heightMm: fitted.heightMm,
          isInternalBore: fitted.isInternalBore,
          areaMm2: fitted.areaMm2,
          axis: fitted.axis,
          center: fitted.center,
          anchorPoint,
          summary: `Ø ${formatMm(fitted.diameterMm)} mm · R ${formatMm(fitted.radiusMm)} mm`,
        };
      }
    }

    if (isPlanarGeom(geomType)) {
      const normal = normalize3(face.normal) ?? [0, 0, 1];
      const semPrefix = semantic
        ? `${semantic.charAt(0).toUpperCase()}${semantic.slice(1)} Plane`
        : 'Planar Face';
      return {
        kind: 'planar-face',
        partName: target.partName,
        geomType,
        label: semPrefix,
        semantic,
        areaMm2,
        normal,
        center: cleanVec3(face.centroid),
        anchorPoint,
        summary:
          areaMm2 !== undefined && areaMm2 > 0
            ? `${semPrefix} · ${formatMm(areaMm2, 1)} mm²`
            : semPrefix,
      };
    }

    return {
      kind: 'curved-face',
      partName: target.partName,
      geomType,
      label: geomType,
      semantic,
      areaMm2,
      normal: normalize3(face.normal) ?? undefined,
      center: cleanVec3(face.centroid),
      anchorPoint,
      summary:
        areaMm2 !== undefined && areaMm2 > 0
          ? `${geomType} · ${formatMm(areaMm2, 1)} mm²`
          : geomType,
    };
  }

  if (target.kind === 'edge' && target.edge) {
    const edge = resolveEdge(part, target.edge);
    const geomType = normalizeGeomType(edge.geomType);
    const polyLen = computePolylineLengthMm(edge.points);
    const lengthMm = polyLen > 1e-6 ? polyLen : cleanZero(edge.length);
    const ptCount = Math.floor(edge.points.length / 3);
    const chordLengthMm =
      ptCount >= 2
        ? cleanZero(
            Math.hypot(
              edge.points[(ptCount - 1) * 3] - edge.points[0],
              edge.points[(ptCount - 1) * 3 + 1] - edge.points[1],
              edge.points[(ptCount - 1) * 3 + 2] - edge.points[2]
            )
          )
        : lengthMm;
    const anchorPoint = cleanVec3(target.hitPoint ?? edge.midpoint);
    const semantic = edge.semantic ?? target.semanticSelector;

    if (isCircularEdgeGeom(geomType)) {
      const fitted = fitCircle3D(edge.points);
      if (fitted) {
        return {
          kind: 'circular-edge',
          partName: target.partName,
          geomType,
          label: `Circle Ø ${formatMm(fitted.diameterMm)} mm`,
          semantic,
          diameterMm: fitted.diameterMm,
          radiusMm: fitted.radiusMm,
          lengthMm,
          chordLengthMm,
          axis: fitted.axis,
          center: fitted.center,
          anchorPoint,
          summary: `Ø ${formatMm(fitted.diameterMm)} mm · R ${formatMm(fitted.radiusMm)} mm`,
        };
      }
    }

    const isLinear = isLinearEdgeGeom(geomType);
    return {
      kind: isLinear ? 'linear-edge' : 'curved-edge',
      partName: target.partName,
      geomType,
      label: isLinear ? 'Linear Edge' : `${geomType} Edge`,
      semantic,
      lengthMm,
      chordLengthMm,
      center: cleanVec3(edge.midpoint),
      anchorPoint,
      summary: `L ${formatMm(lengthMm)} mm`,
    };
  }

  const center: Vec3 = part
    ? cleanVec3([
        (part.bbox.min[0] + part.bbox.max[0]) * 0.5,
        (part.bbox.min[1] + part.bbox.max[1]) * 0.5,
        (part.bbox.min[2] + part.bbox.max[2]) * 0.5,
      ])
    : cleanVec3(target.hitPoint ?? [0, 0, 0]);

  return {
    kind: 'part',
    partName: target.partName,
    geomType: 'PART',
    label: target.partName,
    areaMm2: part?.surfaceAreaMm2,
    center,
    anchorPoint: cleanVec3(target.hitPoint ?? center),
    summary: part ? `${target.partName} · ${formatMm(part.surfaceAreaMm2, 1)} mm²` : target.partName,
  };
}

/**
 * Computes exact minimum distance between two 3D line segments [p0, p1] and [q0, q1].
 */
function closestPointsBetweenSegments(
  p0: Vec3,
  p1: Vec3,
  q0: Vec3,
  q1: Vec3
): { distSq: number; ptA: Vec3; ptB: Vec3 } {
  const u = sub3(p1, p0);
  const v = sub3(q1, q0);
  const w = sub3(p0, q0);
  const a = dot3(u, u);
  const b = dot3(u, v);
  const c = dot3(v, v);
  const d = dot3(u, w);
  const e = dot3(v, w);
  const D = a * c - b * b;

  let sN: number;
  let sD = D;
  let tN: number;
  let tD = D;

  if (D < 1e-10) {
    sN = 0;
    sD = 1;
    tN = e;
    tD = c;
  } else {
    sN = b * e - c * d;
    tN = a * e - b * d;
    if (sN < 0) {
      sN = 0;
      tN = e;
      tD = c;
    } else if (sN > sD) {
      sN = sD;
      tN = e + b;
      tD = c;
    }
  }

  if (tN < 0) {
    tN = 0;
    if (-d < 0) {
      sN = 0;
    } else if (-d > a) {
      sN = sD;
    } else {
      sN = -d;
      sD = a;
    }
  } else if (tN > tD) {
    tN = tD;
    if (-d + b < 0) {
      sN = 0;
    } else if (-d + b > a) {
      sN = sD;
    } else {
      sN = -d + b;
      sD = a;
    }
  }

  const sc = Math.abs(sN) < 1e-12 || Math.abs(sD) < 1e-12 ? 0 : sN / sD;
  const tc = Math.abs(tN) < 1e-12 || Math.abs(tD) < 1e-12 ? 0 : tN / tD;

  const ptA = add3(p0, scale3(u, sc));
  const ptB = add3(q0, scale3(v, tc));
  const diff = sub3(ptB, ptA);
  return { distSq: dot3(diff, diff), ptA: cleanVec3(ptA), ptB: cleanVec3(ptB) };
}

function minDistanceBetweenPolylines(
  ptsA: number[],
  ptsB: number[]
): { distanceMm: number; ptA: Vec3; ptB: Vec3 } | null {
  const nA = Math.floor(ptsA.length / 3);
  const nB = Math.floor(ptsB.length / 3);
  if (nA < 2 || nB < 2) return null;

  let bestDistSq = Infinity;
  let bestA: Vec3 = [ptsA[0], ptsA[1], ptsA[2]];
  let bestB: Vec3 = [ptsB[0], ptsB[1], ptsB[2]];

  // Bound work on ultra-dense splines by subsampling if needed
  const stepA = Math.max(1, Math.floor((nA - 1) / 64));
  const stepB = Math.max(1, Math.floor((nB - 1) / 64));

  for (let i = 0; i < nA - 1; i += stepA) {
    const iNext = Math.min(nA - 1, i + stepA);
    const p0: Vec3 = [ptsA[i * 3], ptsA[i * 3 + 1], ptsA[i * 3 + 2]];
    const p1: Vec3 = [ptsA[iNext * 3], ptsA[iNext * 3 + 1], ptsA[iNext * 3 + 2]];

    for (let j = 0; j < nB - 1; j += stepB) {
      const jNext = Math.min(nB - 1, j + stepB);
      const q0: Vec3 = [ptsB[j * 3], ptsB[j * 3 + 1], ptsB[j * 3 + 2]];
      const q1: Vec3 = [ptsB[jNext * 3], ptsB[jNext * 3 + 1], ptsB[jNext * 3 + 2]];

      const res = closestPointsBetweenSegments(p0, p1, q0, q1);
      if (res.distSq < bestDistSq) {
        bestDistSq = res.distSq;
        bestA = res.ptA;
        bestB = res.ptB;
      }
    }
  }

  return {
    distanceMm: cleanZero(Math.sqrt(bestDistSq)),
    ptA: bestA,
    ptB: bestB,
  };
}

/**
 * Measures the geometric engineering relationship between two picked B-Rep entities:
 * - Parallel planar faces: exact signed & unsigned plane-to-plane gap `|(pB - pA) · nA|` + parallel flag
 * - Non-parallel planar faces: exact dihedral angle `acos(|nA · nB|)` in degrees + center-to-center distance
 * - Coaxial / parallel cylinders or circular edges: axis spacing, center-to-center distance & radial clearance
 * - Cylinder-to-plane: exact axis-to-plane offset & minimum surface clearance
 * - Edge-to-edge / point-to-point: exact minimum & Euclidean distance + signed ΔX / ΔY / ΔZ
 */
export function measureEntityPair(
  a: SelectionTarget,
  b: SelectionTarget,
  parts: TessellatedPart[]
): PairEntityMeasurement {
  const partA = resolvePart(parts, a);
  const partB = resolvePart(parts, b);
  const entityA = inspectSingleEntity(a, partA);
  const entityB = inspectSingleEntity(b, partB);

  const anchorA = entityA.anchorPoint;
  const anchorB = entityB.anchorPoint;
  const dx = cleanZero(anchorB[0] - anchorA[0]);
  const dy = cleanZero(anchorB[1] - anchorA[1]);
  const dz = cleanZero(anchorB[2] - anchorA[2]);
  const euclideanDistanceMm = cleanZero(Math.hypot(dx, dy, dz));
  const centerDistanceMm = cleanZero(dist3(entityA.center, entityB.center));

  // Case 1: Two Planar Faces -> Parallel Gap OR Dihedral Angle
  if (
    entityA.kind === 'planar-face' &&
    entityB.kind === 'planar-face' &&
    entityA.normal &&
    entityB.normal
  ) {
    const nA = entityA.normal;
    const nB = entityB.normal;
    const absDot = Math.min(1, Math.max(0, Math.abs(dot3(nA, nB))));
    const angleDeg = cleanZero((Math.acos(absDot) * 180) / Math.PI);

    if (angleDeg <= PARALLEL_ANGLE_TOL_DEG) {
      // Use face centers (guaranteed to lie on the infinite planes) for exact plane-to-plane gap
      const signedGapMm = cleanZero(dot3(sub3(entityB.center, entityA.center), nA));
      const gapMm = cleanZero(Math.abs(signedGapMm));
      // Project anchorA straight along nA onto plane B for a crisp perpendicular caliper line
      const projOnB = cleanVec3(
        add3(anchorA, scale3(nA, dot3(sub3(entityB.center, anchorA), nA)))
      );

      return {
        relation: 'parallel-planes',
        entityA,
        entityB,
        minDistanceMm: gapMm,
        euclideanDistanceMm,
        centerDistanceMm,
        signedGapMm,
        isParallel: true,
        angleDeg: 0,
        dx,
        dy,
        dz,
        displayPointA: anchorA,
        displayPointB: projOnB,
        headline: `Parallel Gap ${formatMm(gapMm)} mm`,
      };
    }

    return {
      relation: 'angled-planes',
      entityA,
      entityB,
      minDistanceMm: euclideanDistanceMm,
      euclideanDistanceMm,
      centerDistanceMm,
      isParallel: false,
      angleDeg,
      dx,
      dy,
      dz,
      displayPointA: anchorA,
      displayPointB: anchorB,
      headline: `Face Angle ${formatMm(angleDeg, 1)}° · C-C ${formatMm(centerDistanceMm)} mm`,
    };
  }

  // Case 2: Two Cylinders or Circular Edges -> Coaxial or Parallel Axis Spacing + Radial Clearance
  const hasCylA =
    (entityA.kind === 'cylinder-face' || entityA.kind === 'circular-edge') &&
    entityA.axis !== undefined &&
    entityA.radiusMm !== undefined;
  const hasCylB =
    (entityB.kind === 'cylinder-face' || entityB.kind === 'circular-edge') &&
    entityB.axis !== undefined &&
    entityB.radiusMm !== undefined;

  if (hasCylA && hasCylB && entityA.axis && entityB.axis) {
    const aA = entityA.axis;
    const aB = entityB.axis;
    const rA = entityA.radiusMm!;
    const rB = entityB.radiusMm!;
    const absDot = Math.min(1, Math.max(0, Math.abs(dot3(aA, aB))));
    const angleDeg = cleanZero((Math.acos(absDot) * 180) / Math.PI);

    if (angleDeg <= PARALLEL_ANGLE_TOL_DEG) {
      const delta = sub3(entityB.center, entityA.center);
      const axialOffset = dot3(delta, aA);
      const perpVec = sub3(delta, scale3(aA, axialOffset));
      const axisSpacingMm = cleanZero(len3(perpVec));

      if (axisSpacingMm <= COAXIAL_SPACING_TOL_MM) {
        const radialClearanceMm = cleanZero(Math.abs(rA - rB));
        const minDist = radialClearanceMm > 1e-4 ? radialClearanceMm : centerDistanceMm;
        return {
          relation: 'coaxial-cylinders',
          entityA,
          entityB,
          minDistanceMm: minDist,
          euclideanDistanceMm,
          centerDistanceMm,
          isParallel: true,
          isCoaxial: true,
          angleDeg: 0,
          radialClearanceMm,
          axisSpacingMm: 0,
          dx,
          dy,
          dz,
          displayPointA: entityA.center,
          displayPointB: entityB.center,
          headline:
            radialClearanceMm > 1e-4
              ? `Coaxial · ΔR ${formatMm(radialClearanceMm)} mm · C-C ${formatMm(centerDistanceMm)} mm`
              : `Coaxial · C-C ${formatMm(centerDistanceMm)} mm`,
        };
      }

      const rMax = Math.max(rA, rB);
      const rMin = Math.min(rA, rB);
      // Detect when the smaller cylinder lies inside the larger cylinder (eccentric internal bore/shaft)
      const isNested = axisSpacingMm + rMin <= rMax + COAXIAL_SPACING_TOL_MM;
      const radialClearanceMm = cleanZero(
        isNested ? rMax - rMin - axisSpacingMm : axisSpacingMm - rA - rB
      );
      const projB = cleanVec3(add3(entityA.center, perpVec));
      return {
        relation: 'parallel-cylinders',
        entityA,
        entityB,
        minDistanceMm: cleanZero(Math.max(0, radialClearanceMm)),
        euclideanDistanceMm,
        centerDistanceMm,
        isParallel: true,
        isCoaxial: false,
        angleDeg: 0,
        radialClearanceMm,
        axisSpacingMm,
        dx,
        dy,
        dz,
        displayPointA: entityA.center,
        displayPointB: projB,
        headline: isNested
          ? `Eccentric C-C ${formatMm(axisSpacingMm)} mm · Annular Gap ${formatMm(radialClearanceMm)} mm`
          : `Axis C-C ${formatMm(axisSpacingMm)} mm · Clearance ${formatMm(radialClearanceMm)} mm`,
      };
    }

    return {
      relation: 'point-to-point',
      entityA,
      entityB,
      minDistanceMm: centerDistanceMm,
      euclideanDistanceMm,
      centerDistanceMm,
      isParallel: false,
      isCoaxial: false,
      angleDeg,
      dx,
      dy,
      dz,
      displayPointA: entityA.center,
      displayPointB: entityB.center,
      headline: `Axis Angle ${formatMm(angleDeg, 1)}° · C-C ${formatMm(centerDistanceMm)} mm`,
    };
  }

  // Case 3: Cylinder/Circle to Planar Face
  if ((hasCylA && entityB.kind === 'planar-face' && entityB.normal) ||
      (hasCylB && entityA.kind === 'planar-face' && entityA.normal)) {
    const cyl = hasCylA ? entityA : entityB;
    const pln = hasCylA ? entityB : entityA;
    const cAxis = cyl.axis!;
    const pNorm = pln.normal!;
    const axisDotNorm = Math.abs(dot3(cAxis, pNorm));
    const axisToPlaneMm = cleanZero(Math.abs(dot3(sub3(cyl.center, pln.center), pNorm)));

    // Cylinder axis parallel to plane -> exact minimum clearance = axisToPlane - radius
    if (axisDotNorm < Math.sin((PARALLEL_ANGLE_TOL_DEG * Math.PI) / 180)) {
      const clearance = cleanZero(Math.max(0, axisToPlaneMm - (cyl.radiusMm ?? 0)));
      return {
        relation: 'cylinder-to-plane',
        entityA,
        entityB,
        minDistanceMm: clearance,
        euclideanDistanceMm,
        centerDistanceMm,
        isParallel: true,
        angleDeg: 0,
        axisSpacingMm: axisToPlaneMm,
        radialClearanceMm: cleanZero(axisToPlaneMm - (cyl.radiusMm ?? 0)),
        dx,
        dy,
        dz,
        displayPointA: anchorA,
        displayPointB: anchorB,
        headline: `Axis–Plane ${formatMm(axisToPlaneMm)} mm · Min ${formatMm(clearance)} mm`,
      };
    }

    // Cylinder axis perpendicular to plane (|axis · normal| > cos(2°)) -> exact axial depth/distance + Ø/R
    if (axisDotNorm > Math.cos((2 * Math.PI) / 180)) {
      const halfH = (cyl.heightMm ?? 0) * 0.5;
      const endA = cleanVec3(add3(cyl.center, scale3(cAxis, -halfH)));
      const endB = cleanVec3(add3(cyl.center, scale3(cAxis, halfH)));
      const sA = dot3(sub3(endA, pln.center), pNorm);
      const sB = dot3(sub3(endB, pln.center), pNorm);
      const absA = Math.abs(sA);
      const absB = Math.abs(sB);
      const straddlesPlane = sA * sB < -1e-6;
      const minAxialMm = straddlesPlane ? 0 : cleanZero(Math.min(absA, absB));
      const maxAxialMm = cleanZero(Math.max(absA, absB));

      const cylRadius = cyl.radiusMm ?? 0;
      const cylDiam = cyl.diameterMm ?? cylRadius * 2;
      const useFarEnd = minAxialMm <= 1e-4 && maxAxialMm > 1e-4;
      const caliperCylPt = useFarEnd
        ? absA >= absB
          ? endA
          : endB
        : absA <= absB
          ? endA
          : endB;
      const caliperSigned = useFarEnd
        ? absA >= absB
          ? sA
          : sB
        : absA <= absB
          ? sA
          : sB;
      const caliperPlanePt = cleanVec3(sub3(caliperCylPt, scale3(pNorm, caliperSigned)));

      const headline =
        halfH > 1e-4
          ? minAxialMm <= 1e-4
            ? `Axial Depth ${formatMm(maxAxialMm)} mm · Ø ${formatMm(cylDiam)} mm (R ${formatMm(cylRadius)} mm)`
            : `Axial Dist ${formatMm(minAxialMm)} mm (Depth ${formatMm(maxAxialMm)} mm) · Ø ${formatMm(cylDiam)} mm (R ${formatMm(cylRadius)} mm)`
          : `Axial Dist ${formatMm(minAxialMm)} mm · Ø ${formatMm(cylDiam)} mm (R ${formatMm(cylRadius)} mm)`;

      return {
        relation: 'cylinder-to-plane',
        entityA,
        entityB,
        minDistanceMm: minAxialMm,
        euclideanDistanceMm,
        centerDistanceMm,
        signedGapMm: cleanZero(dot3(sub3(cyl.center, pln.center), pNorm)),
        isParallel: false,
        angleDeg: 90,
        axisSpacingMm: axisToPlaneMm,
        axialDepthMm: maxAxialMm,
        dx,
        dy,
        dz,
        displayPointA: hasCylA ? caliperCylPt : caliperPlanePt,
        displayPointB: hasCylA ? caliperPlanePt : caliperCylPt,
        headline,
      };
    }
  }

  // Case 4: Edge-to-Edge minimum polyline distance + classic Euclidean point-to-point
  if (a.kind === 'edge' && b.kind === 'edge' && a.edge && b.edge) {
    const edgeA = resolveEdge(partA, a.edge);
    const edgeB = resolveEdge(partB, b.edge);
    const polyDist = minDistanceBetweenPolylines(edgeA.points, edgeB.points);
    if (polyDist) {
      return {
        relation: 'point-to-point',
        entityA,
        entityB,
        minDistanceMm: polyDist.distanceMm,
        euclideanDistanceMm,
        centerDistanceMm,
        dx,
        dy,
        dz,
        displayPointA: polyDist.distanceMm > 1e-4 ? polyDist.ptA : anchorA,
        displayPointB: polyDist.distanceMm > 1e-4 ? polyDist.ptB : anchorB,
        headline:
          polyDist.distanceMm > 1e-4 &&
          Math.abs(polyDist.distanceMm - euclideanDistanceMm) > 0.05
            ? `Min Edge Dist ${formatMm(polyDist.distanceMm)} mm`
            : `Dist ${formatMm(euclideanDistanceMm)} mm`,
      };
    }
  }

  return {
    relation: 'point-to-point',
    entityA,
    entityB,
    minDistanceMm: euclideanDistanceMm,
    euclideanDistanceMm,
    centerDistanceMm,
    dx,
    dy,
    dz,
    displayPointA: anchorA,
    displayPointB: anchorB,
    headline: `Dist ${formatMm(euclideanDistanceMm)} mm`,
  };
}
