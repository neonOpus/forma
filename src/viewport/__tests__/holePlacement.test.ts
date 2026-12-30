import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { EdgeMeta, FaceMeta, TessellatedPart } from '../../kernel/types';
import {
  computeHoleFaceBasis,
  computeThroughExitDepth,
  extractFaceBoundaryFeatures,
  faceUVToWorld,
  makeRefEdgeConstraint,
  projectPointOntoRefEdge,
  projectWorldToFaceUV,
  snapHolePointOnFace,
  solvePointFromRefEdges,
  type HoleFaceBasis,
  type HolePreviewState,
  type Vec3,
} from '../holePlacement';
import { HolePreviewVisual } from '../HolePreviewVisual';

// ---------------------------------------------------------------------------
// Synthetic CAD Geometry Builders for Deterministic Unit Tests
// ---------------------------------------------------------------------------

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

function dist3(a: Vec3, b: Vec3): number {
  return Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
}

function makeCirclePolyline(
  center: Vec3,
  radius: number,
  uAxis: Vec3,
  vAxis: Vec3,
  segments = 36,
  startAngle = 0,
  sweepAngle = Math.PI * 2,
  closeLoop = true
): number[] {
  const pts: number[] = [];
  const count = closeLoop ? segments + 1 : segments;
  for (let i = 0; i < count; i++) {
    const frac = closeLoop ? i / segments : i / Math.max(1, segments - 1);
    const theta = startAngle + frac * sweepAngle;
    const c = Math.cos(theta) * radius;
    const s = Math.sin(theta) * radius;
    pts.push(
      center[0] + uAxis[0] * c + vAxis[0] * s,
      center[1] + uAxis[1] * c + vAxis[1] * s,
      center[2] + uAxis[2] * c + vAxis[2] * s
    );
  }
  return pts;
}

function makeFace(
  index: number,
  normal: Vec3,
  centroid: Vec3,
  semantic?: FaceMeta['semantic']
): FaceMeta {
  return {
    index,
    triStart: 0,
    triCount: 2,
    normal,
    centroid,
    geomType: 'PLANE',
    semantic,
  };
}

function makeLinearEdge(
  index: number,
  start: Vec3,
  end: Vec3,
  geomType = 'LINE',
  edgeKind: EdgeMeta['edgeKind'] = 'sharp'
): EdgeMeta {
  const len = dist3(start, end);
  return {
    index,
    points: [...start, ...end],
    midpoint: [
      (start[0] + end[0]) * 0.5,
      (start[1] + end[1]) * 0.5,
      (start[2] + end[2]) * 0.5,
    ],
    length: len,
    geomType,
    edgeKind,
  };
}

/**
 * Builds a closed watertight axis-aligned box spanning `[minX..maxX] x [minY..maxY] x [minZ..maxZ]`
 * with exact triangles, faces, and all 12 sharp edges.
 */
function makeBoxPart(
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  minZ: number,
  maxZ: number,
  extraEdges: EdgeMeta[] = []
): TessellatedPart {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const triFaceIds: number[] = [];
  const faces: FaceMeta[] = [];

  const addQuad = (
    faceIndex: number,
    normal: Vec3,
    p0: Vec3,
    p1: Vec3,
    p2: Vec3,
    p3: Vec3,
    semantic: FaceMeta['semantic']
  ) => {
    const base = positions.length / 3;
    const triStart = indices.length / 3;
    for (const p of [p0, p1, p2, p3]) {
      positions.push(...p);
      normals.push(...normal);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    triFaceIds.push(faceIndex, faceIndex);
    faces.push({
      index: faceIndex,
      triStart,
      triCount: 2,
      normal,
      centroid: [
        (p0[0] + p1[0] + p2[0] + p3[0]) * 0.25,
        (p0[1] + p1[1] + p2[1] + p3[1]) * 0.25,
        (p0[2] + p1[2] + p2[2] + p3[2]) * 0.25,
      ],
      geomType: 'PLANE',
      semantic,
    });
  };

  // Top (+Z)
  addQuad(0, [0, 0, 1], [minX, minY, maxZ], [maxX, minY, maxZ], [maxX, maxY, maxZ], [minX, maxY, maxZ], 'top');
  // Bottom (-Z)
  addQuad(1, [0, 0, -1], [minX, maxY, minZ], [maxX, maxY, minZ], [maxX, minY, minZ], [minX, minY, minZ], 'bottom');
  // Right (+X)
  addQuad(2, [1, 0, 0], [maxX, minY, minZ], [maxX, maxY, minZ], [maxX, maxY, maxZ], [maxX, minY, maxZ], 'right');
  // Left (-X)
  addQuad(3, [-1, 0, 0], [minX, maxY, minZ], [minX, minY, minZ], [minX, minY, maxZ], [minX, maxY, maxZ], 'left');
  // Front (-Y)
  addQuad(4, [0, -1, 0], [minX, minY, minZ], [maxX, minY, minZ], [maxX, minY, maxZ], [minX, minY, maxZ], 'front');
  // Back (+Y)
  addQuad(5, [0, 1, 0], [maxX, maxY, minZ], [minX, maxY, minZ], [minX, maxY, maxZ], [maxX, maxY, maxZ], 'back');

  const edges: EdgeMeta[] = [
    // Top 4 edges (z = maxZ)
    makeLinearEdge(0, [minX, minY, maxZ], [maxX, minY, maxZ]),
    makeLinearEdge(1, [maxX, minY, maxZ], [maxX, maxY, maxZ]),
    makeLinearEdge(2, [maxX, maxY, maxZ], [minX, maxY, maxZ]),
    makeLinearEdge(3, [minX, maxY, maxZ], [minX, minY, maxZ]),
    // Bottom 4 edges (z = minZ)
    makeLinearEdge(4, [minX, minY, minZ], [maxX, minY, minZ]),
    makeLinearEdge(5, [maxX, minY, minZ], [maxX, maxY, minZ]),
    makeLinearEdge(6, [maxX, maxY, minZ], [minX, maxY, minZ]),
    makeLinearEdge(7, [minX, maxY, minZ], [minX, minY, minZ]),
    // Vertical 4 edges
    makeLinearEdge(8, [minX, minY, minZ], [minX, minY, maxZ]),
    makeLinearEdge(9, [maxX, minY, minZ], [maxX, minY, maxZ]),
    makeLinearEdge(10, [maxX, maxY, minZ], [maxX, maxY, maxZ]),
    makeLinearEdge(11, [minX, maxY, minZ], [minX, maxY, maxZ]),
    ...extraEdges,
  ];

  const sx = maxX - minX;
  const sy = maxY - minY;
  const sz = maxZ - minZ;

  return {
    id: 'part_box',
    name: 'box',
    color: '#94a3b8',
    opacity: 1,
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    indices: new Uint32Array(indices),
    triangleFaceIds: new Int32Array(triFaceIds),
    faces,
    edges,
    bbox: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
      size: [sx, sy, sz],
    },
    volumeMm3: sx * sy * sz,
    surfaceAreaMm2: 2 * (sx * sy + sy * sz + sz * sx),
  };
}

function mergeTwoBoxes(a: TessellatedPart, b: TessellatedPart): TessellatedPart {
  const posA = a.positions;
  const posB = b.positions;
  const positions = new Float32Array(posA.length + posB.length);
  positions.set(posA, 0);
  positions.set(posB, posA.length);

  const normals = new Float32Array(a.normals.length + b.normals.length);
  normals.set(a.normals, 0);
  normals.set(b.normals, a.normals.length);

  const vertOffset = posA.length / 3;
  const indices = new Uint32Array(a.indices.length + b.indices.length);
  indices.set(a.indices, 0);
  for (let i = 0; i < b.indices.length; i++) {
    indices[a.indices.length + i] = b.indices[i] + vertOffset;
  }

  const triangleFaceIds = new Int32Array(a.triangleFaceIds.length + b.triangleFaceIds.length);
  triangleFaceIds.set(a.triangleFaceIds, 0);
  triangleFaceIds.set(b.triangleFaceIds, a.triangleFaceIds.length);

  const min: Vec3 = [
    Math.min(a.bbox.min[0], b.bbox.min[0]),
    Math.min(a.bbox.min[1], b.bbox.min[1]),
    Math.min(a.bbox.min[2], b.bbox.min[2]),
  ];
  const max: Vec3 = [
    Math.max(a.bbox.max[0], b.bbox.max[0]),
    Math.max(a.bbox.max[1], b.bbox.max[1]),
    Math.max(a.bbox.max[2], b.bbox.max[2]),
  ];

  return {
    ...a,
    id: 'part_merged',
    name: 'merged',
    positions,
    normals,
    indices,
    triangleFaceIds,
    bbox: {
      min,
      max,
      size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Face Basis & UV Projection Tests
// ---------------------------------------------------------------------------

describe('computeHoleFaceBasis & UV transforms', () => {
  it('matches evaluator.ts computeOrthonormalBasis identically on all 6 cardinal faces', () => {
    const cases: Array<{
      name: string;
      normal: Vec3;
      expectedU: Vec3;
      expectedV: Vec3;
    }> = [
      { name: 'top', normal: [0, 0, 1], expectedU: [1, 0, 0], expectedV: [0, 1, 0] },
      { name: 'bottom', normal: [0, 0, -1], expectedU: [1, 0, 0], expectedV: [0, -1, 0] },
      { name: 'right', normal: [1, 0, 0], expectedU: [0, 1, 0], expectedV: [0, 0, 1] },
      { name: 'left', normal: [-1, 0, 0], expectedU: [0, -1, 0], expectedV: [0, 0, 1] },
      { name: 'front', normal: [0, -1, 0], expectedU: [1, 0, 0], expectedV: [0, 0, 1] },
      { name: 'back', normal: [0, 1, 0], expectedU: [-1, 0, 0], expectedV: [0, 0, 1] },
    ];

    for (const c of cases) {
      const face = makeFace(0, c.normal, [5, -3, 12]);
      const basis = computeHoleFaceBasis(face);

      expect(basis.origin, `${c.name} origin`).toEqual([5, -3, 12]);
      expect(basis.normal, `${c.name} normal`).toEqual(c.normal);
      expect(basis.uAxis, `${c.name} uAxis`).toEqual(c.expectedU);
      expect(basis.vAxis, `${c.name} vAxis`).toEqual(c.expectedV);

      // Right-handed: u × v === normal
      const uCrossV = cross3(basis.uAxis, basis.vAxis);
      expect(dot3(uCrossV, basis.normal)).toBeCloseTo(1, 10);
    }
  });

  it('produces a right-handed orthonormal frame on tilted/oblique faces and round-trips UV', () => {
    const face = makeFace(0, [2, -3, 4], [10, 20, 30]);
    const basis = computeHoleFaceBasis(face);

    expect(Math.hypot(...basis.normal)).toBeCloseTo(1, 10);
    expect(Math.hypot(...basis.uAxis)).toBeCloseTo(1, 10);
    expect(Math.hypot(...basis.vAxis)).toBeCloseTo(1, 10);
    expect(dot3(basis.normal, basis.uAxis)).toBeCloseTo(0, 10);
    expect(dot3(basis.normal, basis.vAxis)).toBeCloseTo(0, 10);
    expect(dot3(basis.uAxis, basis.vAxis)).toBeCloseTo(0, 10);
    expect(dot3(cross3(basis.uAxis, basis.vAxis), basis.normal)).toBeCloseTo(1, 10);

    // Round-trip UV -> World -> UV
    const worldPt = faceUVToWorld(14.25, -8.75, basis);
    expect(dot3([worldPt[0] - 10, worldPt[1] - 20, worldPt[2] - 30], basis.normal)).toBeCloseTo(0, 10);
    const [u, v] = projectWorldToFaceUV(worldPt, basis);
    expect(u).toBeCloseTo(14.25, 10);
    expect(v).toBeCloseTo(-8.75, 10);

    // Off-plane point projects orthogonally onto same (u, v)
    const liftedPt: Vec3 = [
      worldPt[0] + basis.normal[0] * 7.5,
      worldPt[1] + basis.normal[1] * 7.5,
      worldPt[2] + basis.normal[2] * 7.5,
    ];
    const [u2, v2] = projectWorldToFaceUV(liftedPt, basis);
    expect(u2).toBeCloseTo(14.25, 10);
    expect(v2).toBeCloseTo(-8.75, 10);
  });
});

// ---------------------------------------------------------------------------
// 2. Boundary Feature Extraction Tests
// ---------------------------------------------------------------------------

describe('extractFaceBoundaryFeatures', () => {
  it('extracts only on-plane linear edges with inward normals pointing toward face centroid', () => {
    const part = makeBoxPart(-50, 50, -30, 30, 0, 20);
    const topFace = part.faces[0];
    const basis = computeHoleFaceBasis(topFace);

    const features = extractFaceBoundaryFeatures(part, topFace, basis);
    expect(features.circles).toHaveLength(0);
    expect(features.linearEdges).toHaveLength(4);

    for (const edge of features.linearEdges) {
      // Edge lies on z = 20
      expect(edge.start[2]).toBeCloseTo(20, 6);
      expect(edge.end[2]).toBeCloseTo(20, 6);
      // inwardNormal lies strictly in face plane and is perpendicular to edge.dir
      expect(dot3(edge.inwardNormal, basis.normal)).toBeCloseTo(0, 10);
      expect(dot3(edge.inwardNormal, edge.dir)).toBeCloseTo(0, 10);
      expect(Math.hypot(...edge.inwardNormal)).toBeCloseTo(1, 10);
      // Points toward face centroid [0, 0, 20]
      const toCentroid: Vec3 = [
        topFace.centroid[0] - edge.midpoint[0],
        topFace.centroid[1] - edge.midpoint[1],
        topFace.centroid[2] - edge.midpoint[2],
      ];
      expect(dot3(toCentroid, edge.inwardNormal)).toBeGreaterThan(0);
    }

    // Specifically check the front top edge at y = -30 -> inwardNormal = [0, 1, 0]
    const frontEdge = features.linearEdges.find((e) => e.edgeIndex === 0)!;
    expect(frontEdge.length).toBeCloseTo(100, 6);
    expect(frontEdge.midpoint).toEqual([0, -30, 20]);
    expect(frontEdge.inwardNormal).toEqual([0, 1, 0]);
  });

  it('fits circular edges/holes on face plane, ignores off-plane circles, and deduplicates concentric rings within 0.2mm', () => {
    const uAxis: Vec3 = [1, 0, 0];
    const vAxis: Vec3 = [0, 1, 0];

    const hole1HalfA: EdgeMeta = {
      index: 20,
      points: makeCirclePolyline([15, 10, 20], 4.5, uAxis, vAxis, 24, 0, Math.PI, false),
      midpoint: [15, 14.5, 20],
      length: Math.PI * 4.5,
      geomType: 'CIRCLE',
    };
    const hole1HalfB: EdgeMeta = {
      index: 21,
      points: makeCirclePolyline([15.05, 10, 20], 4.5, uAxis, vAxis, 24, Math.PI, Math.PI, false),
      midpoint: [15.05, 5.5, 20],
      length: Math.PI * 4.5,
      geomType: 'CERCLE',
    };
    const hole1ConcentricOuter: EdgeMeta = {
      index: 22,
      points: makeCirclePolyline([15, 10, 20], 8.0, uAxis, vAxis, 36),
      midpoint: [23, 10, 20],
      length: Math.PI * 16,
      geomType: 'CIRCLE',
    };
    const hole2Distinct: EdgeMeta = {
      index: 23,
      points: makeCirclePolyline([-20, -10, 20], 3.0, uAxis, vAxis, 36),
      midpoint: [-17, -10, 20],
      length: Math.PI * 6,
      geomType: 'CIRCLE',
    };
    const bottomFaceCircle: EdgeMeta = {
      index: 24,
      points: makeCirclePolyline([0, 0, 0], 6.0, uAxis, vAxis, 36),
      midpoint: [6, 0, 0],
      length: Math.PI * 12,
      geomType: 'CIRCLE',
    };

    const part = makeBoxPart(-50, 50, -30, 30, 0, 20, [
      hole1HalfA,
      hole1HalfB,
      hole1ConcentricOuter,
      hole2Distinct,
      bottomFaceCircle,
    ]);
    const topFace = part.faces[0];
    const basis = computeHoleFaceBasis(topFace);

    const features = extractFaceBoundaryFeatures(part, topFace, basis);
    expect(features.circles).toHaveLength(2);

    const c1 = features.circles.find((c) => c.center[0] > 0)!;
    const c2 = features.circles.find((c) => c.center[0] < 0)!;

    expect(c1.center[0]).toBeCloseTo(15, 1);
    expect(c1.center[1]).toBeCloseTo(10, 1);
    expect(c1.center[2]).toBeCloseTo(20, 6);
    expect(c1.radiusMm).toBeCloseTo(4.5, 2);

    expect(c2.center[0]).toBeCloseTo(-20, 3);
    expect(c2.center[1]).toBeCloseTo(-10, 3);
    expect(c2.radiusMm).toBeCloseTo(3.0, 2);
  });
});

// ---------------------------------------------------------------------------
// 3. Snap Engine Priority Tests
// ---------------------------------------------------------------------------

describe('snapHolePointOnFace', () => {
  const part = makeBoxPart(-50, 50, -30, 30, 0, 20, [
    {
      index: 30,
      points: makeCirclePolyline([1.2, 0, 20], 5.0, [1, 0, 0], [0, 1, 0], 36),
      midpoint: [6.2, 0, 20],
      length: Math.PI * 10,
      geomType: 'CIRCLE',
    },
  ]);
  const topFace = part.faces[0];
  const basis = computeHoleFaceBasis(topFace);
  const features = extractFaceBoundaryFeatures(part, topFace, basis);

  it('prioritizes concentric > face-center > midpoint > grid > none', () => {
    // 1. Near BOTH circle center (1.2, 0) and face center (0, 0) -> concentric wins
    const s1 = snapHolePointOnFace([0.4, 0.2, 20], basis, features, { snapRadiusMm: 3.0 });
    expect(s1.snapKind).toBe('concentric');
    expect(s1.point[0]).toBeCloseTo(1.2, 3);
    expect(s1.point[1]).toBeCloseTo(0, 3);
    expect(s1.snapRadiusMm).toBeCloseTo(5.0, 2);

    // 2. Remove circles -> same point snaps to face-center
    const noCircles = { circles: [], linearEdges: features.linearEdges };
    const s2 = snapHolePointOnFace([0.8, -0.5, 20], basis, noCircles, { snapRadiusMm: 3.0 });
    expect(s2.snapKind).toBe('face-center');
    expect(s2.point).toEqual([0, 0, 20]);
    expect(s2.offsetU).toBe(0);
    expect(s2.offsetV).toBe(0);

    // 3. Near front edge midpoint (0, -30, 20) -> midpoint wins over grid
    const s3 = snapHolePointOnFace([0.9, -29.1, 20], basis, features, {
      snapRadiusMm: 3.0,
      gridStepMm: 5,
    });
    expect(s3.snapKind).toBe('midpoint');
    expect(s3.point).toEqual([0, -30, 20]);

    // 4. Open area with gridStepMm = 5 -> grid snap
    const s4 = snapHolePointOnFace([22.3, -11.8, 20], basis, features, {
      snapRadiusMm: 2.5,
      gridStepMm: 5,
    });
    expect(s4.snapKind).toBe('grid');
    expect(s4.offsetU).toBe(20);
    expect(s4.offsetV).toBe(-10);
    expect(s4.point).toEqual([20, -10, 20]);

    // 5. Fine snap mode -> 0.1mm precision grid
    const s5 = snapHolePointOnFace([22.34, -11.76, 20], basis, features, {
      snapRadiusMm: 2.5,
      gridStepMm: 5,
      fineSnap: true,
    });
    expect(s5.snapKind).toBe('grid');
    expect(s5.offsetU).toBeCloseTo(22.3, 6);
    expect(s5.offsetV).toBeCloseTo(-11.8, 6);

    // 6. Grid disabled (gridStepMm <= 0) -> 'none'
    const s6 = snapHolePointOnFace([22.34, -11.76, 20], basis, features, {
      snapRadiusMm: 2.5,
      gridStepMm: 0,
    });
    expect(s6.snapKind).toBe('none');
    expect(s6.offsetU).toBeCloseTo(22.34, 6);
    expect(s6.offsetV).toBeCloseTo(-11.76, 6);
  });
});

// ---------------------------------------------------------------------------
// 4. Reference-Edge Constraint & 2x2 Solver Tests
// ---------------------------------------------------------------------------

describe('makeRefEdgeConstraint & solvePointFromRefEdges', () => {
  it('solves 1-edge constraint preserving tangential coordinate and exact perpendicular distance', () => {
    const part = makeBoxPart(-50, 50, -30, 30, 0, 20);
    const topFace = part.faces[0];
    const basis = computeHoleFaceBasis(topFace);
    const features = extractFaceBoundaryFeatures(part, topFace, basis);

    const leftEdge = features.linearEdges.find((e) => e.edgeIndex === 3)!; // x = -50, inward = +X
    const constraint = makeRefEdgeConstraint(leftEdge, [-35, 14, 20], 'Left Edge');
    expect(constraint.distanceMm).toBeCloseTo(15, 6);
    expect(constraint.label).toBe('Left Edge');

    // Update target distance to 22mm -> x should become -50 + 22 = -28, y stays 14!
    const moved = solvePointFromRefEdges(
      [{ ...constraint, distanceMm: 22 }],
      basis,
      [-35, 14, 20]
    );
    expect(moved[0]).toBeCloseTo(-28, 6);
    expect(moved[1]).toBeCloseTo(14, 6);
    expect(moved[2]).toBeCloseTo(20, 6);
  });

  it('solves 2 non-parallel edges (both orthogonal and 45° angled) exactly on tilted faces', () => {
    // Build a 30° tilted planar basis
    const face = makeFace(0, [0, -Math.sin(Math.PI / 6), Math.cos(Math.PI / 6)], [10, 5, 15]);
    const basis: HoleFaceBasis = computeHoleFaceBasis(face);

    // Edge 1 along uAxis at v = -20 (inward = +vAxis)
    const e1Start = faceUVToWorld(-40, -20, basis);
    const e1End = faceUVToWorld(40, -20, basis);
    const edge1 = {
      start: e1Start,
      end: e1End,
      midpoint: faceUVToWorld(0, -20, basis),
      dir: basis.uAxis,
      length: 80,
      inwardNormal: basis.vAxis,
      edgeIndex: 1,
    };

    // Edge 2 slanted at 45° in (u, v) passing through (-30, 0) with inward normal (1/√2, 1/√2)
    const invSqrt2 = Math.SQRT1_2;
    const slantDir: Vec3 = [
      basis.uAxis[0] * invSqrt2 - basis.vAxis[0] * invSqrt2,
      basis.uAxis[1] * invSqrt2 - basis.vAxis[1] * invSqrt2,
      basis.uAxis[2] * invSqrt2 - basis.vAxis[2] * invSqrt2,
    ];
    const slantInward: Vec3 = [
      basis.uAxis[0] * invSqrt2 + basis.vAxis[0] * invSqrt2,
      basis.uAxis[1] * invSqrt2 + basis.vAxis[1] * invSqrt2,
      basis.uAxis[2] * invSqrt2 + basis.vAxis[2] * invSqrt2,
    ];
    const edge2 = {
      start: faceUVToWorld(-40, 10, basis),
      end: faceUVToWorld(-20, -10, basis),
      midpoint: faceUVToWorld(-30, 0, basis),
      dir: slantDir,
      length: Math.hypot(20, 20),
      inwardNormal: slantInward,
      edgeIndex: 2,
    };

    const c1 = { ...makeRefEdgeConstraint(edge1, basis.origin, 'Bottom'), distanceMm: 12 };
    const c2 = { ...makeRefEdgeConstraint(edge2, basis.origin, 'Chamfer'), distanceMm: 15 };

    const solved = solvePointFromRefEdges([c1, c2], basis, basis.origin);

    // Must lie strictly on the tilted face plane
    const planeOffset = dot3(
      [solved[0] - basis.origin[0], solved[1] - basis.origin[1], solved[2] - basis.origin[2]],
      basis.normal
    );
    expect(planeOffset).toBeCloseTo(0, 8);

    // Must satisfy exact perpendicular distances to BOTH edges
    const p1 = projectPointOntoRefEdge(solved, c1);
    const p2 = projectPointOntoRefEdge(solved, c2);
    expect(p1.signedDistanceMm).toBeCloseTo(12, 8);
    expect(p2.signedDistanceMm).toBeCloseTo(15, 8);
  });

  it('gracefully falls back without NaN when given 2 parallel reference edges', () => {
    const part = makeBoxPart(-50, 50, -30, 30, 0, 20);
    const basis = computeHoleFaceBasis(part.faces[0]);
    const features = extractFaceBoundaryFeatures(part, part.faces[0], basis);

    const leftEdge = features.linearEdges.find((e) => e.edgeIndex === 3)!;
    const rightEdge = features.linearEdges.find((e) => e.edgeIndex === 1)!;

    const c1 = { ...makeRefEdgeConstraint(leftEdge, [0, 5, 20]), distanceMm: 10 };
    const c2 = { ...makeRefEdgeConstraint(rightEdge, [0, 5, 20]), distanceMm: 10 };

    const solved = solvePointFromRefEdges([c1, c2], basis, [0, 5, 20]);
    expect(Number.isFinite(solved[0])).toBe(true);
    expect(Number.isFinite(solved[1])).toBe(true);
    expect(Number.isFinite(solved[2])).toBe(true);
    expect(solved[0]).toBeCloseTo(-40, 6);
    expect(solved[1]).toBeCloseTo(5, 6);
  });
});

// ---------------------------------------------------------------------------
// 5. Through-Exit Depth Raycast Tests (Möller-Trumbore)
// ---------------------------------------------------------------------------

describe('computeThroughExitDepth', () => {
  it('computes exact thickness across a watertight box including rays landing on diagonal seams', () => {
    const part = makeBoxPart(-25, 25, -25, 25, 0, 20);

    // Top-to-bottom straight through center (hits diagonal seam at [0, 0, 0])
    expect(computeThroughExitDepth([0, 0, 20], [0, 0, 1], part)).toBeCloseTo(20, 4);
    // Bottom-to-top
    expect(computeThroughExitDepth([10, -5, 0], [0, 0, -1], part)).toBeCloseTo(20, 4);
    // Left-to-right (50mm width)
    expect(computeThroughExitDepth([-25, 0, 10], [-1, 0, 0], part)).toBeCloseTo(50, 4);
  });

  it('finds exact farthest exit depth across multi-wall hollow and stepped solids', () => {
    // Double-wall channel: top wall z=[16, 20], air gap z=[4, 16], bottom wall z=[0, 4]
    const topWall = makeBoxPart(-20, 20, -20, 20, 16, 20);
    const botWall = makeBoxPart(-20, 20, -20, 20, 0, 4);
    const channel = mergeTwoBoxes(topWall, botWall);

    expect(computeThroughExitDepth([0, 0, 20], [0, 0, 1], channel)).toBeCloseTo(20, 4);

    // Stepped block: left half x=[-20,0] has z=[0,20], right half x=[0,20] has z=[12,20]
    const thickSide = makeBoxPart(-20, 0, -20, 20, 0, 20);
    const thinSide = makeBoxPart(0, 20, -20, 20, 12, 20);
    const stepped = mergeTwoBoxes(thickSide, thinSide);

    expect(computeThroughExitDepth([-10, 0, 20], [0, 0, 1], stepped)).toBeCloseTo(20, 4);
    expect(computeThroughExitDepth([10, 0, 20], [0, 0, 1], stepped)).toBeCloseTo(8, 4);
  });

  it('clamps ultra-thin hits to >= 1mm and uses bounding-box fallback for empty meshes', () => {
    const thinSheet = makeBoxPart(-10, 10, -10, 10, 0, 0.3);
    expect(computeThroughExitDepth([0, 0, 0.3], [0, 0, 1], thinSheet)).toBe(1);

    const emptyPart: TessellatedPart = {
      ...makeBoxPart(-15, 15, -15, 15, 0, 14),
      positions: new Float32Array(0),
      normals: new Float32Array(0),
      indices: new Uint32Array(0),
      triangleFaceIds: new Int32Array(0),
    };
    expect(computeThroughExitDepth([0, 0, 14], [0, 0, 1], emptyPart)).toBeCloseTo(14, 4);
  });
});

// ---------------------------------------------------------------------------
// 6. Dual-Pass X-Ray HolePreviewVisual Tests
// ---------------------------------------------------------------------------

describe('HolePreviewVisual', () => {
  function makePreviewState(overrides: Partial<HolePreviewState> = {}): HolePreviewState {
    return {
      active: true,
      partId: 'part_box',
      partName: 'box',
      faceIndex: 0,
      entryPoint: [5, -4, 20],
      normal: [0, 0, 1],
      uAxis: [1, 0, 0],
      vAxis: [0, 1, 0],
      faceOrigin: [0, 0, 20],
      offsetU: 5,
      offsetV: -4,
      style: 'simple',
      diameterMm: 6,
      through: false,
      depthMm: 12,
      snapKind: 'none',
      ...overrides,
    };
  }

  it('marks dragHandleMesh with userData.holeHandle = true and raycasts accurately', () => {
    const visual = new HolePreviewVisual();
    expect(visual.dragHandleMesh.userData.holeHandle).toBe(true);
    expect(visual.root.visible).toBe(false);

    const camera = new THREE.PerspectiveCamera(45, 1.5, 0.1, 1000);
    camera.position.set(5, -4, 80);
    camera.lookAt(5, -4, 20);
    camera.updateMatrixWorld(true);

    visual.update(makePreviewState(), null, camera);
    expect(visual.root.visible).toBe(true);
    expect(visual.dragHandleMesh.visible).toBe(true);
    expect(visual.dragHandleMesh.position.x).toBeCloseTo(5, 5);
    expect(visual.dragHandleMesh.position.y).toBeCloseTo(-4, 5);
    expect(visual.dragHandleMesh.position.z).toBeCloseTo(20.06, 5);

    const raycaster = new THREE.Raycaster(
      new THREE.Vector3(5, -4, 80),
      new THREE.Vector3(0, 0, -1)
    );
    const hits = raycaster.intersectObject(visual.dragHandleMesh, false);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].object.userData.holeHandle).toBe(true);

    // Deactivating hides root and drag handle
    visual.update(null, null, camera);
    expect(visual.root.visible).toBe(false);
    expect(visual.dragHandleMesh.visible).toBe(false);

    visual.dispose();
  });

  it('enforces dual-pass X-ray invariants (depthTest=false, depthWrite=false, renderOrder 40..46) across all styles', () => {
    const visual = new HolePreviewVisual();
    const part = makeBoxPart(-50, 50, -30, 30, 0, 20);
    const basis = computeHoleFaceBasis(part.faces[0]);
    const features = extractFaceBoundaryFeatures(part, part.faces[0], basis);
    const refEdge = makeRefEdgeConstraint(features.linearEdges[0], [5, -4, 20], 'Front');

    const variants: HolePreviewState[] = [
      makePreviewState({ style: 'simple', through: false, depthMm: 10 }),
      makePreviewState({ style: 'simple', through: false, depthMm: 10, tipAngleDeg: 118 }),
      makePreviewState({ style: 'tapped', through: true }),
      makePreviewState({
        style: 'counterbore',
        diameterMm: 5.5,
        counterboreD: 9.2,
        counterboreDepth: 5.2,
        through: true,
        snapKind: 'concentric',
        snapAnchor: [5, -4, 20],
        snapRadiusMm: 6.0,
      }),
      makePreviewState({
        style: 'countersink',
        diameterMm: 5.5,
        countersinkD: 10.6,
        countersinkAngle: 90,
        through: false,
        depthMm: 14,
        snapKind: 'face-center',
        snapAnchor: [0, 0, 20],
        refEdges: [refEdge],
      }),
      makePreviewState({
        style: 'simple',
        snapKind: 'midpoint',
        snapAnchor: [0, -30, 20],
        refEdges: [refEdge, makeRefEdgeConstraint(features.linearEdges[3], [5, -4, 20], 'Left')],
      }),
    ];

    for (const spec of variants) {
      visual.update(spec, part, null);

      let meshCount = 0;
      let lineCount = 0;
      let hasPass1 = false;
      let hasPass2 = false;

      visual.root.traverse((obj) => {
        const renderable = obj as THREE.Mesh | THREE.Line | THREE.LineSegments;
        if (!renderable.material) return;
        const mats = Array.isArray(renderable.material)
          ? renderable.material
          : [renderable.material];

        for (const mat of mats) {
          expect(mat.depthTest).toBe(false);
          expect(mat.depthWrite).toBe(false);
          expect(mat.transparent).toBe(true);
        }

        expect(obj.renderOrder).toBeGreaterThanOrEqual(40);
        expect(obj.renderOrder).toBeLessThanOrEqual(46);
        if (obj.renderOrder <= 42) hasPass1 = true;
        if (obj.renderOrder >= 44) hasPass2 = true;

        if ((obj as THREE.Mesh).isMesh) meshCount++;
        if ((obj as THREE.Line).isLine || (obj as THREE.LineSegments).isLineSegments) lineCount++;
      });

      expect(meshCount).toBeGreaterThanOrEqual(4);
      expect(lineCount).toBeGreaterThanOrEqual(4);
      expect(hasPass1).toBe(true);
      expect(hasPass2).toBe(true);
    }

    visual.dispose();
  });

  it('disposes every dynamically created BufferGeometry and Material with zero GPU leaks', () => {
    const visual = new HolePreviewVisual();
    const part = makeBoxPart(-50, 50, -30, 30, 0, 20);

    const geoDisposeSpy = vi.spyOn(THREE.BufferGeometry.prototype, 'dispose');
    const matDisposeSpy = vi.spyOn(THREE.Material.prototype, 'dispose');

    try {
      visual.update(
        makePreviewState({
          style: 'counterbore',
          diameterMm: 6,
          counterboreD: 11,
          counterboreDepth: 6,
          through: true,
          snapKind: 'concentric',
          snapRadiusMm: 7,
        }),
        part,
        null
      );

      // Count dynamic objects currently alive (excluding persistent handle + border)
      let firstUpdateDynamicObjs = 0;
      visual.root.traverse((obj) => {
        if (obj === visual.dragHandleMesh) return;
        if (obj.name === 'FormaHoleDragHandleBorder') return;
        const r = obj as THREE.Mesh | THREE.Line | THREE.LineSegments;
        if (r.geometry && r.material) firstUpdateDynamicObjs++;
      });
      expect(firstUpdateDynamicObjs).toBeGreaterThan(8);

      // Second update must dispose every dynamic geometry/material from the first update
      geoDisposeSpy.mockClear();
      matDisposeSpy.mockClear();

      visual.update(
        makePreviewState({
          style: 'countersink',
          diameterMm: 5,
          countersinkD: 10,
          countersinkAngle: 82,
          through: false,
          depthMm: 12,
        }),
        part,
        null
      );

      expect(geoDisposeSpy).toHaveBeenCalledTimes(firstUpdateDynamicObjs);
      expect(matDisposeSpy).toHaveBeenCalledTimes(firstUpdateDynamicObjs);

      let secondUpdateDynamicObjs = 0;
      visual.root.traverse((obj) => {
        if (obj === visual.dragHandleMesh) return;
        if (obj.name === 'FormaHoleDragHandleBorder') return;
        const r = obj as THREE.Mesh | THREE.Line | THREE.LineSegments;
        if (r.geometry && r.material) secondUpdateDynamicObjs++;
      });

      // Final dispose must free all remaining dynamic objects + 2 persistent handle meshes
      geoDisposeSpy.mockClear();
      matDisposeSpy.mockClear();

      visual.dispose();
      expect(geoDisposeSpy).toHaveBeenCalledTimes(secondUpdateDynamicObjs + 2);
      expect(matDisposeSpy).toHaveBeenCalledTimes(secondUpdateDynamicObjs + 2);
    } finally {
      geoDisposeSpy.mockRestore();
      matDisposeSpy.mockRestore();
    }
  });
});
