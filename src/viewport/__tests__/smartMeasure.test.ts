import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { EdgeMeta, FaceMeta, TessellatedPart } from '../../kernel/types';
import type { SelectionTarget } from '../../types/selection';
import {
  computeFaceAreaMm2,
  computePolylineLengthMm,
  fitCircle3D,
  fitCylinderFromFace,
  inspectSingleEntity,
  measureEntityPair,
} from '../smartMeasure';
import {
  buildPartEdgesGeometry,
  buildPartMeshGeometry,
  computeCameraPoseForDirection,
  computeOrthoFrustumForPerspective,
  computePerspectiveDistanceForOrtho,
  createPartEdgeMaterial,
  createPartMaterial,
  getCameraWorldHeightAtPoint,
  pickEntityAtPointer,
  syncOrthoFromPerspective,
  syncPerspectiveFromOrtho,
  type PartRenderRecord,
} from '../sceneUtils';
import { MeasureToolVisual } from '../MeasureTool';
import { formatViewCubeLabel } from '../ViewCube';

// ---------------------------------------------------------------------------
// Synthetic B-Rep Tessellation Builders for Deterministic Engineering Tests
// ---------------------------------------------------------------------------

function makeCirclePolyline(
  center: [number, number, number],
  radius: number,
  uAxis: [number, number, number],
  vAxis: [number, number, number],
  segments = 48,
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

function makePlanarRectPart(opts: {
  id: string;
  name: string;
  origin: [number, number, number];
  uAxis: [number, number, number];
  vAxis: [number, number, number];
  normal: [number, number, number];
  width: number;
  height: number;
  faceIndex?: number;
  geomType?: string;
  semantic?: FaceMeta['semantic'];
}): { part: TessellatedPart; face: FaceMeta } {
  const {
    id,
    name,
    origin,
    uAxis,
    vAxis,
    normal,
    width,
    height,
    faceIndex = 0,
    geomType = 'PLANE',
    semantic,
  } = opts;
  const hw = width * 0.5;
  const hh = height * 0.5;

  const corners: [number, number, number][] = [
    [
      origin[0] - uAxis[0] * hw - vAxis[0] * hh,
      origin[1] - uAxis[1] * hw - vAxis[1] * hh,
      origin[2] - uAxis[2] * hw - vAxis[2] * hh,
    ],
    [
      origin[0] + uAxis[0] * hw - vAxis[0] * hh,
      origin[1] + uAxis[1] * hw - vAxis[1] * hh,
      origin[2] + uAxis[2] * hw - vAxis[2] * hh,
    ],
    [
      origin[0] + uAxis[0] * hw + vAxis[0] * hh,
      origin[1] + uAxis[1] * hw + vAxis[1] * hh,
      origin[2] + uAxis[2] * hw + vAxis[2] * hh,
    ],
    [
      origin[0] - uAxis[0] * hw + vAxis[0] * hh,
      origin[1] - uAxis[1] * hw + vAxis[1] * hh,
      origin[2] - uAxis[2] * hw + vAxis[2] * hh,
    ],
  ];

  const positions = new Float32Array(corners.flat());
  const normals = new Float32Array([
    ...normal,
    ...normal,
    ...normal,
    ...normal,
  ]);
  const indices = new Uint32Array([0, 1, 2, 0, 2, 3]);
  const triangleFaceIds = new Int32Array([faceIndex, faceIndex]);

  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const c of corners) {
    for (let k = 0; k < 3; k++) {
      if (c[k] < min[k]) min[k] = c[k];
      if (c[k] > max[k]) max[k] = c[k];
    }
  }

  const face: FaceMeta = {
    index: faceIndex,
    triStart: 0,
    triCount: 2,
    normal,
    centroid: origin,
    geomType,
    semantic,
  };

  const part: TessellatedPart = {
    id,
    name,
    color: '#64748b',
    opacity: 1,
    positions,
    normals,
    indices,
    triangleFaceIds,
    faces: [face],
    edges: [],
    bbox: {
      min,
      max,
      size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
    },
    volumeMm3: 0,
    surfaceAreaMm2: width * height,
  };

  return { part, face };
}

function makeCylinderPart(opts: {
  id: string;
  name: string;
  center: [number, number, number];
  axis: [number, number, number];
  radius: number;
  height: number;
  inwardNormals?: boolean;
  includeVertexNormals?: boolean;
  geomType?: string;
  radialSegments?: number;
  sweepAngle?: number;
}): { part: TessellatedPart; face: FaceMeta } {
  const {
    id,
    name,
    center,
    axis,
    radius,
    height,
    inwardNormals = false,
    includeVertexNormals = true,
    geomType = 'CYLINDER',
    radialSegments = 64,
    sweepAngle = Math.PI * 2,
  } = opts;

  const axVec = new THREE.Vector3(...axis).normalize();
  const ref = Math.abs(axVec.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
  const uVec = new THREE.Vector3().crossVectors(ref, axVec).normalize();
  const vVec = new THREE.Vector3().crossVectors(axVec, uVec).normalize();
  const cVec = new THREE.Vector3(...center);

  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const isFull = Math.abs(sweepAngle - Math.PI * 2) < 1e-5;
  const ringVerts = isFull ? radialSegments : radialSegments + 1;
  const nSign = inwardNormals ? -1 : 1;

  for (let i = 0; i < ringVerts; i++) {
    const frac = isFull ? i / radialSegments : i / radialSegments;
    const theta = frac * sweepAngle;
    const radDir = new THREE.Vector3()
      .addScaledVector(uVec, Math.cos(theta))
      .addScaledVector(vVec, Math.sin(theta));
    const bot = cVec
      .clone()
      .addScaledVector(axVec, -height * 0.5)
      .addScaledVector(radDir, radius);
    const top = cVec
      .clone()
      .addScaledVector(axVec, height * 0.5)
      .addScaledVector(radDir, radius);

    positions.push(bot.x, bot.y, bot.z, top.x, top.y, top.z);
    if (includeVertexNormals) {
      normals.push(
        radDir.x * nSign,
        radDir.y * nSign,
        radDir.z * nSign,
        radDir.x * nSign,
        radDir.y * nSign,
        radDir.z * nSign
      );
    }
  }

  const segCount = isFull ? radialSegments : radialSegments;
  for (let i = 0; i < segCount; i++) {
    const next = isFull ? (i + 1) % radialSegments : i + 1;
    const b0 = i * 2;
    const t0 = i * 2 + 1;
    const b1 = next * 2;
    const t1 = next * 2 + 1;
    if (inwardNormals) {
      indices.push(b0, t0, b1, t0, t1, b1);
    } else {
      indices.push(b0, b1, t0, t0, b1, t1);
    }
  }

  const triCount = indices.length / 3;
  const triangleFaceIds = new Int32Array(triCount).fill(0);
  const face: FaceMeta = {
    index: 0,
    triStart: 0,
    triCount,
    normal: [uVec.x * nSign, uVec.y * nSign, uVec.z * nSign],
    centroid: [
      center[0] + uVec.x * radius,
      center[1] + uVec.y * radius,
      center[2] + uVec.z * radius,
    ],
    geomType,
  };

  const part: TessellatedPart = {
    id,
    name,
    color: '#64748b',
    opacity: 1,
    positions: new Float32Array(positions),
    normals: includeVertexNormals ? new Float32Array(normals) : new Float32Array(0),
    indices: new Uint32Array(indices),
    triangleFaceIds,
    faces: [face],
    edges: [],
    bbox: {
      min: [center[0] - radius, center[1] - radius, center[2] - height * 0.5],
      max: [center[0] + radius, center[1] + radius, center[2] + height * 0.5],
      size: [radius * 2, radius * 2, height],
    },
    volumeMm3: Math.PI * radius * radius * height,
    surfaceAreaMm2: 2 * Math.PI * radius * height,
  };

  return { part, face };
}

function makeFaceTarget(
  part: TessellatedPart,
  face: FaceMeta,
  hitPoint?: [number, number, number]
): SelectionTarget {
  return {
    kind: 'face',
    partId: part.id,
    partName: part.name,
    face,
    hitPoint: hitPoint ?? face.centroid,
    suggestedSelector: `@face(${face.index})`,
    exactSelector: `@face(${face.index})`,
    semanticSelector: face.semantic,
  };
}

function makeEdgeTarget(
  partName: string,
  edge: EdgeMeta,
  hitPoint?: [number, number, number]
): SelectionTarget {
  return {
    kind: 'edge',
    partId: `part_${partName}`,
    partName,
    edge,
    hitPoint: hitPoint ?? edge.midpoint,
    suggestedSelector: `@edge(${edge.index})`,
    exactSelector: `@edge(${edge.index})`,
    semanticSelector: edge.semantic,
  };
}

// ---------------------------------------------------------------------------
// 1. Circle & Cylinder Fitting + Single-Entity Engineering Inspection
// ---------------------------------------------------------------------------

describe('Smart Measure 2.0 — Circle, Cylinder, Edge & Planar Face Inspection', () => {
  it('fits exact diameter, radius, center, and axis from a full 3D circular edge', () => {
    const pts = makeCirclePolyline([25, -10, 12], 8.5, [1, 0, 0], [0, 1, 0], 64);
    const fit = fitCircle3D(pts);
    expect(fit).not.toBeNull();
    expect(fit!.radiusMm).toBeCloseTo(8.5, 4);
    expect(fit!.diameterMm).toBeCloseTo(17.0, 4);
    expect(fit!.center[0]).toBeCloseTo(25, 4);
    expect(fit!.center[1]).toBeCloseTo(-10, 4);
    expect(fit!.center[2]).toBeCloseTo(12, 4);
    expect(fit!.axis).toEqual([0, 0, 1]);
    expect(fit!.rmsErrorMm).toBeLessThan(1e-5);
  });

  it('fits exact radius from a tilted 90° circular fillet arc far from the origin', () => {
    const n = new THREE.Vector3(1, 2, 2).normalize();
    const u = new THREE.Vector3(-2, 1, 0).normalize();
    const v = new THREE.Vector3().crossVectors(n, u).normalize();
    const pts = makeCirclePolyline(
      [1250, -640, 310],
      6.25,
      [u.x, u.y, u.z],
      [v.x, v.y, v.z],
      24,
      0.3,
      Math.PI * 0.5,
      false
    );

    const edge: EdgeMeta = {
      index: 4,
      points: pts,
      midpoint: [pts[36], pts[37], pts[38]],
      length: computePolylineLengthMm(pts),
      geomType: 'CERCLE', // OCCT French alias
      edgeKind: 'sharp',
    };

    const res = inspectSingleEntity(makeEdgeTarget('bracket', edge));
    expect(res.kind).toBe('circular-edge');
    expect(res.radiusMm).toBeCloseTo(6.25, 3);
    expect(res.diameterMm).toBeCloseTo(12.5, 3);
    expect(res.center[0]).toBeCloseTo(1250, 2);
    expect(res.center[1]).toBeCloseTo(-640, 2);
    expect(res.center[2]).toBeCloseTo(310, 2);
    expect(Math.abs(res.axis![0] * n.x + res.axis![1] * n.y + res.axis![2] * n.z)).toBeCloseTo(
      1,
      4
    );
  });

  it('fits exact cylinder diameter, radius, axis, area, and boss/bore polarity from face mesh', () => {
    // External boss along Z
    const boss = makeCylinderPart({
      id: 'boss1',
      name: 'shaft',
      center: [10, 20, 15],
      axis: [0, 0, 1],
      radius: 12.5,
      height: 40,
      inwardNormals: false,
      radialSegments: 96,
    });
    const bossFit = fitCylinderFromFace(boss.part, boss.face);
    expect(bossFit).not.toBeNull();
    expect(bossFit!.radiusMm).toBeCloseTo(12.5, 3);
    expect(bossFit!.diameterMm).toBeCloseTo(25.0, 3);
    expect(bossFit!.isInternalBore).toBe(false);
    expect(bossFit!.axis[2]).toBeCloseTo(1, 5);
    expect(bossFit!.center[0]).toBeCloseTo(10, 3);
    expect(bossFit!.center[1]).toBeCloseTo(20, 3);
    expect(bossFit!.center[2]).toBeCloseTo(15, 3);
    // Exact tessellated lateral area (96-gon chord length × height) and within 0.05% of 2πRh
    const expectedTessArea = 96 * 2 * 12.5 * Math.sin(Math.PI / 96) * 40;
    expect(bossFit!.areaMm2).toBeCloseTo(expectedTessArea, 4);
    expect(Math.abs(bossFit!.areaMm2 - 2 * Math.PI * 12.5 * 40) / (2 * Math.PI * 12.5 * 40)).toBeLessThan(0.001);

    const bossReadout = inspectSingleEntity(
      makeFaceTarget(boss.part, boss.face),
      boss.part
    );
    expect(bossReadout.kind).toBe('cylinder-face');
    expect(bossReadout.diameterMm).toBeCloseTo(25.0, 3);
    expect(bossReadout.radiusMm).toBeCloseTo(12.5, 3);

    // Internal bore on an arbitrary tilted axis, WITHOUT vertex normals (triangle fallback)
    const boreAxis = new THREE.Vector3(1, 1, 0).normalize();
    const bore = makeCylinderPart({
      id: 'bore1',
      name: 'housing',
      center: [-15, 5, 30],
      axis: [boreAxis.x, boreAxis.y, boreAxis.z],
      radius: 5.0,
      height: 20,
      inwardNormals: true,
      includeVertexNormals: false,
      geomType: 'CYLINDRE',
      radialSegments: 64,
    });
    const boreReadout = inspectSingleEntity(
      makeFaceTarget(bore.part, bore.face),
      bore.part
    );
    expect(boreReadout.kind).toBe('cylinder-face');
    expect(boreReadout.radiusMm).toBeCloseTo(5.0, 2);
    expect(boreReadout.diameterMm).toBeCloseTo(10.0, 2);
    expect(boreReadout.isInternalBore).toBe(true);
    const axisDot = Math.abs(
      boreReadout.axis![0] * boreAxis.x +
        boreReadout.axis![1] * boreAxis.y +
        boreReadout.axis![2] * boreAxis.z
    );
    expect(axisDot).toBeCloseTo(1, 3);
  });

  it('computes exact linear & curved edge length and planar face area', () => {
    const linearEdge: EdgeMeta = {
      index: 1,
      points: [0, 0, 0, 30, 40, 0],
      midpoint: [15, 20, 0],
      length: 50,
      geomType: 'LINE',
      edgeKind: 'sharp',
    };
    const linearInfo = inspectSingleEntity(makeEdgeTarget('plate', linearEdge));
    expect(linearInfo.kind).toBe('linear-edge');
    expect(linearInfo.lengthMm).toBeCloseTo(50, 6);
    expect(linearInfo.chordLengthMm).toBeCloseTo(50, 6);

    // Semicircle spline/curved edge: arc length ≈ pi * 10 = 31.416, chord = 20
    const semiPts = makeCirclePolyline([0, 0, 0], 10, [1, 0, 0], [0, 1, 0], 100, 0, Math.PI, false);
    const curvedEdge: EdgeMeta = {
      index: 2,
      points: semiPts,
      midpoint: [0, 10, 0],
      length: computePolylineLengthMm(semiPts),
      geomType: 'BSPLINE',
      edgeKind: 'sharp',
    };
    const curvedInfo = inspectSingleEntity(makeEdgeTarget('plate', curvedEdge));
    expect(curvedInfo.kind).toBe('curved-edge');
    expect(curvedInfo.lengthMm).toBeCloseTo(Math.PI * 10, 2);
    expect(curvedInfo.chordLengthMm).toBeCloseTo(20, 4);

    // Planar face area = 60 * 25 = 1500 mm²
    const { part, face } = makePlanarRectPart({
      id: 'p1',
      name: 'base_plate',
      origin: [0, 0, 12],
      uAxis: [1, 0, 0],
      vAxis: [0, 1, 0],
      normal: [0, 0, 1],
      width: 60,
      height: 25,
      semantic: 'top',
    });
    expect(computeFaceAreaMm2(part, face)).toBeCloseTo(1500, 6);
    const faceInfo = inspectSingleEntity(makeFaceTarget(part, face), part);
    expect(faceInfo.kind).toBe('planar-face');
    expect(faceInfo.areaMm2).toBeCloseTo(1500, 6);
    expect(faceInfo.normal).toEqual([0, 0, 1]);
    expect(faceInfo.semantic).toBe('top');
  });
});

// ---------------------------------------------------------------------------
// 2. Pairwise Entity Measurements (Parallel Gap, Face Angles, Coaxial Cylinders)
// ---------------------------------------------------------------------------

describe('Smart Measure 2.0 — Pairwise Entity Relations', () => {
  it('computes exact plane-to-plane parallel gap even with laterally offset click points', () => {
    const bot = makePlanarRectPart({
      id: 'plateA',
      name: 'plateA',
      origin: [0, 0, 0],
      uAxis: [1, 0, 0],
      vAxis: [0, 1, 0],
      normal: [0, 0, -1],
      width: 100,
      height: 80,
      semantic: 'bottom',
    });
    const top = makePlanarRectPart({
      id: 'plateB',
      name: 'plateB',
      origin: [0, 0, 18.5],
      uAxis: [1, 0, 0],
      vAxis: [0, 1, 0],
      normal: [0, 0, 1],
      width: 100,
      height: 80,
      semantic: 'top',
    });

    // Click at skewed lateral positions (-30, -20, 0) and (+40, +15, 18.5)
    const pair = measureEntityPair(
      makeFaceTarget(bot.part, bot.face, [-30, -20, 0]),
      makeFaceTarget(top.part, top.face, [40, 15, 18.5]),
      [bot.part, top.part]
    );

    expect(pair.relation).toBe('parallel-planes');
    expect(pair.isParallel).toBe(true);
    expect(pair.angleDeg).toBe(0);
    expect(pair.minDistanceMm).toBeCloseTo(18.5, 6);
    expect(Math.abs(pair.signedGapMm!)).toBeCloseTo(18.5, 6);
    expect(pair.euclideanDistanceMm).toBeCloseTo(Math.hypot(70, 35, 18.5), 5);
    // Display points form exact vertical perpendicular gap segment
    expect(pair.displayPointA).toEqual([-30, -20, 0]);
    expect(pair.displayPointB[0]).toBeCloseTo(-30, 5);
    expect(pair.displayPointB[1]).toBeCloseTo(-20, 5);
    expect(pair.displayPointB[2]).toBeCloseTo(18.5, 5);
  });

  it('computes exact dihedral angles (90°, 45°, 30°) between non-parallel planar faces', () => {
    const horizontal = makePlanarRectPart({
      id: 'fH',
      name: 'block',
      origin: [0, 0, 20],
      uAxis: [1, 0, 0],
      vAxis: [0, 1, 0],
      normal: [0, 0, 1],
      width: 40,
      height: 40,
    });

    const vertical = makePlanarRectPart({
      id: 'fV',
      name: 'block',
      origin: [20, 0, 10],
      uAxis: [0, 1, 0],
      vAxis: [0, 0, 1],
      normal: [1, 0, 0],
      width: 40,
      height: 20,
      faceIndex: 1,
    });

    const invSqrt2 = Math.SQRT1_2;
    const chamfer45 = makePlanarRectPart({
      id: 'f45',
      name: 'block',
      origin: [18, 0, 18],
      uAxis: [0, 1, 0],
      vAxis: [-invSqrt2, 0, invSqrt2],
      normal: [invSqrt2, 0, invSqrt2],
      width: 40,
      height: 6,
      faceIndex: 2,
    });

    const rad30 = Math.PI / 6;
    const draft30 = makePlanarRectPart({
      id: 'f30',
      name: 'block',
      origin: [0, 15, 10],
      uAxis: [1, 0, 0],
      vAxis: [0, -Math.cos(rad30), Math.sin(rad30)],
      normal: [0, Math.sin(rad30), Math.cos(rad30)],
      width: 40,
      height: 10,
      faceIndex: 3,
    });

    const p90 = measureEntityPair(
      makeFaceTarget(horizontal.part, horizontal.face),
      makeFaceTarget(vertical.part, vertical.face),
      [horizontal.part, vertical.part]
    );
    expect(p90.relation).toBe('angled-planes');
    expect(p90.isParallel).toBe(false);
    expect(p90.angleDeg).toBeCloseTo(90, 5);
    expect(p90.centerDistanceMm).toBeCloseTo(Math.hypot(20, 0, -10), 5);

    const p45 = measureEntityPair(
      makeFaceTarget(horizontal.part, horizontal.face),
      makeFaceTarget(chamfer45.part, chamfer45.face),
      [horizontal.part, chamfer45.part]
    );
    expect(p45.relation).toBe('angled-planes');
    expect(p45.angleDeg).toBeCloseTo(45, 5);

    const p30 = measureEntityPair(
      makeFaceTarget(horizontal.part, horizontal.face),
      makeFaceTarget(draft30.part, draft30.face),
      [horizontal.part, draft30.part]
    );
    expect(p30.relation).toBe('angled-planes');
    expect(p30.angleDeg).toBeCloseTo(30, 5);
  });

  it('detects coaxial cylinders and computes exact radial clearance + center-to-center spacing', () => {
    const shaft = makeCylinderPart({
      id: 'shaft',
      name: 'shaft',
      center: [15, -5, 10],
      axis: [0, 0, 1],
      radius: 8.0,
      height: 20,
      inwardNormals: false,
    });
    const bore = makeCylinderPart({
      id: 'bore',
      name: 'bearing',
      center: [15, -5, 35],
      axis: [0, 0, 1],
      radius: 10.5,
      height: 15,
      inwardNormals: true,
    });

    const pair = measureEntityPair(
      makeFaceTarget(shaft.part, shaft.face),
      makeFaceTarget(bore.part, bore.face),
      [shaft.part, bore.part]
    );

    expect(pair.relation).toBe('coaxial-cylinders');
    expect(pair.isCoaxial).toBe(true);
    expect(pair.isParallel).toBe(true);
    expect(pair.axisSpacingMm).toBeCloseTo(0, 4);
    expect(pair.radialClearanceMm).toBeCloseTo(2.5, 3);
    expect(pair.centerDistanceMm).toBeCloseTo(25.0, 3);
  });

  it('computes exact center-to-center axis pitch and wall clearance for parallel bolt holes', () => {
    const holeA = makeCylinderPart({
      id: 'hA',
      name: 'plate',
      center: [-20, 0, 5],
      axis: [0, 0, 1],
      radius: 4.0,
      height: 10,
      inwardNormals: true,
    });
    const holeB = makeCylinderPart({
      id: 'hB',
      name: 'plateB',
      center: [20, 30, 12],
      axis: [0, 0, 1],
      radius: 6.0,
      height: 10,
      inwardNormals: true,
    });

    const pair = measureEntityPair(
      makeFaceTarget(holeA.part, holeA.face),
      makeFaceTarget(holeB.part, holeB.face),
      [holeA.part, holeB.part]
    );

    expect(pair.relation).toBe('parallel-cylinders');
    expect(pair.isParallel).toBe(true);
    expect(pair.isCoaxial).toBe(false);
    // 2D perpendicular pitch = hypot(40, 30) = 50 mm; clearance = 50 - 4 - 6 = 40 mm
    expect(pair.axisSpacingMm).toBeCloseTo(50.0, 3);
    expect(pair.radialClearanceMm).toBeCloseTo(40.0, 3);
    expect(pair.minDistanceMm).toBeCloseTo(40.0, 3);
  });

  it('computes exact edge-to-edge minimum distance and signed ΔX/ΔY/ΔZ deltas', () => {
    const edgeA: EdgeMeta = {
      index: 0,
      points: [0, 0, 0, 50, 0, 0],
      midpoint: [25, 0, 0],
      length: 50,
      geomType: 'LINE',
      edgeKind: 'sharp',
    };
    const edgeB: EdgeMeta = {
      index: 1,
      points: [0, 14, 0, 50, 14, 0],
      midpoint: [25, 14, 0],
      length: 50,
      geomType: 'LINE',
      edgeKind: 'sharp',
    };

    const pair = measureEntityPair(
      makeEdgeTarget('box', edgeA, [5, 0, 0]),
      makeEdgeTarget('box', edgeB, [35, 14, 0]),
      []
    );

    expect(pair.relation).toBe('point-to-point');
    expect(pair.minDistanceMm).toBeCloseTo(14.0, 6);
    expect(pair.dx).toBeCloseTo(30, 6);
    expect(pair.dy).toBeCloseTo(14, 6);
    expect(pair.dz).toBe(0);
    expect(pair.euclideanDistanceMm).toBeCloseTo(Math.hypot(30, 14), 6);
  });
});

// ---------------------------------------------------------------------------
// 3. Orthographic <-> Perspective Zero-Jump Projection Math & GPU Visibility
// ---------------------------------------------------------------------------

describe('Projection Math, ViewCube Directions & GPU Hidden Part Raycasting', () => {
  it('preserves exact apparent scale across Perspective -> Orthographic -> Perspective round-trip', () => {
    const aspect = 16 / 9;
    const fov = 38;
    const target = new THREE.Vector3(12, -8, 15);

    const persp = new THREE.PerspectiveCamera(fov, aspect, 0.1, 5000);
    persp.up.set(0, 0, 1);
    persp.position.set(140, -160, 120);
    persp.lookAt(target);
    persp.updateMatrixWorld(true);

    const initialDist = persp.position.distanceTo(target);
    const expectedWorldH = getCameraWorldHeightAtPoint(persp, target);

    const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, -5000, 5000);
    syncOrthoFromPerspective(ortho, persp, target, aspect);

    // Exact frustum & near/far guarantees
    const frustum = computeOrthoFrustumForPerspective(initialDist, fov, aspect);
    expect(ortho.top).toBeCloseTo(frustum.halfH, 6);
    expect(ortho.bottom).toBeCloseTo(-frustum.halfH, 6);
    expect(ortho.right).toBeCloseTo(frustum.halfH * aspect, 6);
    expect(ortho.left).toBeCloseTo(-frustum.halfH * aspect, 6);
    expect(ortho.zoom).toBe(1);
    expect(ortho.near).toBeLessThanOrEqual(-5000);
    expect(ortho.far).toBeGreaterThanOrEqual(5000);
    expect(ortho.up.z).toBeCloseTo(1, 6);

    // Apparent vertical height at target matches to < 1e-6 mm
    expect(getCameraWorldHeightAtPoint(ortho, target)).toBeCloseTo(expectedWorldH, 6);

    // Simulate user zooming in 2.5× in Ortho mode, then switching back to Perspective
    ortho.zoom = 2.5;
    ortho.updateProjectionMatrix();
    const zoomedWorldH = getCameraWorldHeightAtPoint(ortho, target);
    expect(zoomedWorldH).toBeCloseTo(expectedWorldH / 2.5, 6);

    const equivDist = computePerspectiveDistanceForOrtho(
      ortho.top,
      ortho.bottom,
      ortho.zoom,
      fov
    );
    expect(equivDist).toBeCloseTo(initialDist / 2.5, 5);

    syncPerspectiveFromOrtho(persp, ortho, target, aspect);
    expect(persp.position.distanceTo(target)).toBeCloseTo(initialDist / 2.5, 5);
    expect(getCameraWorldHeightAtPoint(persp, target)).toBeCloseTo(zoomedWorldH, 5);
  });

  it('computes non-gimbal-locked Z-up poses for ViewCube cardinal faces and isometric corners', () => {
    const bbox = new THREE.Box3(
      new THREE.Vector3(-25, -25, 0),
      new THREE.Vector3(25, 25, 30)
    );

    const topPose = computeCameraPoseForDirection([0, 0, 1], bbox, 38, 1.5);
    expect(topPose.target.z).toBeCloseTo(15, 5);
    expect(topPose.position.z).toBeGreaterThan(topPose.target.z + 40);
    // Tiny -Y bias ensures lookAt with Z-up doesn't hit gimbal lock
    expect(topPose.position.y).toBeLessThan(topPose.target.y);

    const isoCorner = computeCameraPoseForDirection([1, -1, 1], bbox, 38, 1.5);
    const dir = isoCorner.position.clone().sub(isoCorner.target).normalize();
    expect(dir.x).toBeCloseTo(1 / Math.sqrt(3), 5);
    expect(dir.y).toBeCloseTo(-1 / Math.sqrt(3), 5);
    expect(dir.z).toBeCloseTo(1 / Math.sqrt(3), 5);

    expect(formatViewCubeLabel(1, -1, 1)).toBe('Top-Front-Right');
    expect(formatViewCubeLabel(0, -1, 1)).toBe('Top-Front');
    expect(formatViewCubeLabel(0, 0, 1)).toBe('Top');
  });

  it('skips GPU-hidden parts during raycasting and picks accurately in Orthographic mode', () => {
    const front = makePlanarRectPart({
      id: 'pFront',
      name: 'cover',
      origin: [0, 0, 20],
      uAxis: [1, 0, 0],
      vAxis: [0, 1, 0],
      normal: [0, 0, 1],
      width: 40,
      height: 40,
      semantic: 'top',
    });
    const back = makePlanarRectPart({
      id: 'pBack',
      name: 'base',
      origin: [0, 0, 0],
      uAxis: [1, 0, 0],
      vAxis: [0, 1, 0],
      normal: [0, 0, 1],
      width: 40,
      height: 40,
      semantic: 'top',
    });

    const buildRecord = (part: TessellatedPart): PartRenderRecord => {
      const group = new THREE.Group();
      const mesh = new THREE.Mesh(
        buildPartMeshGeometry(part),
        createPartMaterial(part, 'shaded-edges', [])
      );
      const edgeGeo = buildPartEdgesGeometry(part);
      const edges = edgeGeo
        ? new THREE.LineSegments(edgeGeo, createPartEdgeMaterial('shaded-edges', []))
        : null;
      group.add(mesh);
      if (edges) group.add(edges);
      group.updateMatrixWorld(true);
      return { part, group, mesh, edges };
    };

    const recFront = buildRecord(front.part);
    const recBack = buildRecord(back.part);

    const ortho = new THREE.OrthographicCamera(-50, 50, 50, -50, -5000, 5000);
    ortho.up.set(0, 0, 1);
    ortho.position.set(0, -0.01, 120);
    ortho.lookAt(0, 0, 0);
    ortho.updateMatrixWorld(true);
    ortho.updateProjectionMatrix();

    // Both visible -> picks front cover at Z=20 under OrthographicCamera
    const hit1 = pickEntityAtPointer({
      ndc: new THREE.Vector2(0, 0),
      pointerPx: { x: 200, y: 200 },
      viewportSize: { width: 400, height: 400 },
      camera: ortho,
      partRecords: [recFront, recBack],
      displayMode: 'shaded-edges',
      clipPlane: null,
    });
    expect(hit1?.partName).toBe('cover');
    expect(hit1?.hitPoint?.[2]).toBeCloseTo(20, 2);

    // Zero-rebuild GPU hide on front cover -> raycast skips it and picks rear base at Z=0!
    recFront.group.visible = false;
    const hit2 = pickEntityAtPointer({
      ndc: new THREE.Vector2(0, 0),
      pointerPx: { x: 200, y: 200 },
      viewportSize: { width: 400, height: 400 },
      camera: ortho,
      partRecords: [recFront, recBack],
      displayMode: 'shaded-edges',
      clipPlane: null,
    });
    expect(hit2?.partName).toBe('base');
    expect(hit2?.hitPoint?.[2]).toBeCloseTo(0, 2);
  });

  it('supports Smart Measure circular highlight and Orthographic scaling on MeasureToolVisual', () => {
    const visual = new MeasureToolVisual();
    visual.setCircularHighlight([10, 5, 0], [0, 0, 1], 7.5);
    expect(visual.root.visible).toBe(true);
    const circleGroup = visual.root.getObjectByName('MeasureSmartCircleHighlight');
    expect(circleGroup?.visible).toBe(true);
    expect(circleGroup?.scale.x).toBeCloseTo(7.5, 6);

    visual.setPoints([0, 0, 0], [20, 0, 0]);
    const ortho = new THREE.OrthographicCamera(-60, 60, 40, -40, -5000, 5000);
    ortho.zoom = 2;
    ortho.updateProjectionMatrix();
    ortho.updateMatrixWorld(true);
    visual.update(ortho);

    const anchorA = visual.root.getObjectByName('MeasureAnchorA')!;
    expect(anchorA.scale.x).toBeGreaterThan(0);

    visual.clearCircularHighlight();
    expect(circleGroup?.visible).toBe(false);
    expect(visual.root.visible).toBe(true); // points still active

    visual.clear();
    expect(visual.root.visible).toBe(false);
    expect(() => visual.dispose()).not.toThrow();
  });
});
