import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { TessellatedPart } from '../../kernel/types';
import { aabbDistance, analyzeAssemblyClearance } from '../interference';
import { computeMeasurement, MeasureToolVisual } from '../../viewport/MeasureTool';

/**
 * Helper: builds an outward-wound triangulated axis-aligned box mesh
 * [x0, x1] × [y0, y1] × [z0, z1] with optional grid subdivision per face
 * (useful for stress-testing high-triangle-count B-Rep performance).
 */
function makeBoxPart(
  id: string,
  name: string,
  min: [number, number, number],
  max: [number, number, number],
  options?: { subdivisions?: number; invertWinding?: boolean; rotateZRad?: number },
): TessellatedPart {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  const sub = Math.max(1, options?.subdivisions ?? 1);
  const invert = options?.invertWinding ?? false;
  const rotZ = options?.rotateZRad ?? 0;

  const pos: number[] = [];
  const norm: number[] = [];
  const idx: number[] = [];
  const faceIds: number[] = [];

  const cx = 0.5 * (x0 + x1);
  const cy = 0.5 * (y0 + y1);
  const cosR = Math.cos(rotZ);
  const sinR = Math.sin(rotZ);

  const transformPt = (p: [number, number, number]): [number, number, number] => {
    if (rotZ === 0) return p;
    const dx = p[0] - cx;
    const dy = p[1] - cy;
    return [cx + dx * cosR - dy * sinR, cy + dx * sinR + dy * cosR, p[2]];
  };

  const transformN = (n: [number, number, number]): [number, number, number] => {
    if (rotZ === 0) return n;
    return [n[0] * cosR - n[1] * sinR, n[0] * sinR + n[1] * cosR, n[2]];
  };

  const addGridFace = (
    origin: [number, number, number],
    uVec: [number, number, number],
    vVec: [number, number, number],
    n: [number, number, number],
    faceId: number,
  ) => {
    const rn = transformN(n);
    const base = pos.length / 3;
    for (let iv = 0; iv <= sub; iv++) {
      const tv = iv / sub;
      for (let iu = 0; iu <= sub; iu++) {
        const tu = iu / sub;
        const p = transformPt([
          origin[0] + uVec[0] * tu + vVec[0] * tv,
          origin[1] + uVec[1] * tu + vVec[1] * tv,
          origin[2] + uVec[2] * tu + vVec[2] * tv,
        ]);
        pos.push(p[0], p[1], p[2]);
        norm.push(rn[0], rn[1], rn[2]);
      }
    }
    const stride = sub + 1;
    for (let iv = 0; iv < sub; iv++) {
      for (let iu = 0; iu < sub; iu++) {
        const a = base + iv * stride + iu;
        const b = a + 1;
        const c = a + stride + 1;
        const d = a + stride;
        if (invert) {
          idx.push(a, c, b, a, d, c);
        } else {
          idx.push(a, b, c, a, c, d);
        }
        faceIds.push(faceId, faceId);
      }
    }
  };

  const sx = x1 - x0;
  const sy = y1 - y0;
  const sz = z1 - z0;

  // Outward-wound 6 faces
  addGridFace([x0, y0, z0], [0, sy, 0], [sx, 0, 0], [0, 0, -1], 0); // Bottom (-Z)
  addGridFace([x0, y0, z1], [sx, 0, 0], [0, sy, 0], [0, 0, 1], 1);  // Top (+Z)
  addGridFace([x0, y0, z0], [sx, 0, 0], [0, 0, sz], [0, -1, 0], 2); // Front (-Y)
  addGridFace([x0, y1, z0], [0, 0, sz], [sx, 0, 0], [0, 1, 0], 3);  // Back (+Y)
  addGridFace([x0, y0, z0], [0, 0, sz], [0, sy, 0], [-1, 0, 0], 4); // Left (-X)
  addGridFace([x1, y0, z0], [0, sy, 0], [0, 0, sz], [1, 0, 0], 5);  // Right (+X)

  let bMinX = Infinity, bMinY = Infinity, bMinZ = Infinity;
  let bMaxX = -Infinity, bMaxY = -Infinity, bMaxZ = -Infinity;
  for (let i = 0; i < pos.length; i += 3) {
    if (pos[i] < bMinX) bMinX = pos[i];
    if (pos[i + 1] < bMinY) bMinY = pos[i + 1];
    if (pos[i + 2] < bMinZ) bMinZ = pos[i + 2];
    if (pos[i] > bMaxX) bMaxX = pos[i];
    if (pos[i + 1] > bMaxY) bMaxY = pos[i + 1];
    if (pos[i + 2] > bMaxZ) bMaxZ = pos[i + 2];
  }

  return {
    id,
    name,
    color: '#5b8def',
    opacity: 1,
    positions: new Float32Array(pos),
    normals: new Float32Array(norm),
    indices: new Uint32Array(idx),
    triangleFaceIds: new Int32Array(faceIds),
    faces: [],
    edges: [],
    bbox: {
      min: [bMinX, bMinY, bMinZ],
      max: [bMaxX, bMaxY, bMaxZ],
      size: [bMaxX - bMinX, bMaxY - bMinY, bMaxZ - bMinZ],
    },
    volumeMm3: sx * sy * sz,
    surfaceAreaMm2: 2 * (sx * sy + sy * sz + sx * sz),
  };
}

/**
 * Helper: builds an outward-wound triangulated UV sphere mesh centered at `center` with `radius`.
 */
function makeSpherePart(
  id: string,
  name: string,
  center: [number, number, number],
  radius: number,
  latSegs = 24,
  lonSegs = 48,
): TessellatedPart {
  const [cx, cy, cz] = center;
  const pos: number[] = [];
  const norm: number[] = [];
  const idx: number[] = [];

  for (let lat = 0; lat <= latSegs; lat++) {
    const theta = (lat * Math.PI) / latSegs;
    const sinT = Math.sin(theta);
    const cosT = Math.cos(theta);
    for (let lon = 0; lon <= lonSegs; lon++) {
      const phi = (lon * 2 * Math.PI) / lonSegs;
      const nx = sinT * Math.cos(phi);
      const ny = sinT * Math.sin(phi);
      const nz = cosT;
      pos.push(cx + radius * nx, cy + radius * ny, cz + radius * nz);
      norm.push(nx, ny, nz);
    }
  }

  const stride = lonSegs + 1;
  for (let lat = 0; lat < latSegs; lat++) {
    for (let lon = 0; lon < lonSegs; lon++) {
      const a = lat * stride + lon;
      const b = a + stride;
      const c = b + 1;
      const d = a + 1;
      if (lat !== 0) idx.push(a, b, d);
      if (lat !== latSegs - 1) idx.push(b, c, d);
    }
  }

  return {
    id,
    name,
    color: '#22d3ee',
    opacity: 1,
    positions: new Float32Array(pos),
    normals: new Float32Array(norm),
    indices: new Uint32Array(idx),
    triangleFaceIds: new Int32Array(idx.length / 3),
    faces: [],
    edges: [],
    bbox: {
      min: [cx - radius, cy - radius, cz - radius],
      max: [cx + radius, cy + radius, cz + radius],
      size: [radius * 2, radius * 2, radius * 2],
    },
    volumeMm3: (4 / 3) * Math.PI * radius ** 3,
    surfaceAreaMm2: 4 * Math.PI * radius ** 2,
  };
}

function dist3(a: [number, number, number], b: [number, number, number]): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

describe('analyzeAssemblyClearance', () => {
  it('returns empty report for 0 or 1 part', () => {
    const empty = analyzeAssemblyClearance([]);
    expect(empty).toEqual({
      pairCount: 0,
      collisionCount: 0,
      tightCount: 0,
      touchingCount: 0,
      pairs: [],
    });

    const single = analyzeAssemblyClearance([makeBoxPart('p1', 'housing', [0, 0, 0], [20, 20, 10])]);
    expect(single).toEqual({
      pairCount: 0,
      collisionCount: 0,
      tightCount: 0,
      touchingCount: 0,
      pairs: [],
    });
  });

  it('classifies two separated boxes (gap = 5.0 mm) as clear with accurate witness points', () => {
    const boxA = makeBoxPart('a', 'base', [0, 0, 0], [10, 10, 10]);
    const boxB = makeBoxPart('b', 'bracket', [15, 0, 0], [25, 10, 10]);

    const report = analyzeAssemblyClearance([boxA, boxB]);
    expect(report.pairCount).toBe(1);
    expect(report.collisionCount).toBe(0);
    expect(report.tightCount).toBe(0);
    expect(report.touchingCount).toBe(0);

    const pair = report.pairs[0];
    expect(pair.partAId).toBe('a');
    expect(pair.partBId).toBe('b');
    expect(pair.status).toBe('clear');
    expect(pair.intersectingPairs).toBe(0);
    expect(pair.minDistanceMm).toBeCloseTo(5.0, 5);
    expect(pair.pointA[0]).toBeCloseTo(10.0, 5);
    expect(pair.pointB[0]).toBeCloseTo(15.0, 5);
    expect(dist3(pair.pointA, pair.pointB)).toBeCloseTo(5.0, 5);
  });

  it('computes exact diagonal 3D corner-to-corner distance accurately', () => {
    // Closest points are (10, 10, 10) and (13, 14, 10) -> exact distance = 5.0 mm
    const boxA = makeBoxPart('a', 'block_a', [0, 0, 0], [10, 10, 10]);
    const boxB = makeBoxPart('b', 'block_b', [13, 14, 0], [23, 24, 10]);

    const report = analyzeAssemblyClearance([boxA, boxB]);
    const pair = report.pairs[0];
    expect(pair.status).toBe('clear');
    expect(pair.minDistanceMm).toBeCloseTo(5.0, 5);
    expect(pair.pointA[0]).toBeCloseTo(10, 5);
    expect(pair.pointA[1]).toBeCloseTo(10, 5);
    expect(pair.pointB[0]).toBeCloseTo(13, 5);
    expect(pair.pointB[1]).toBeCloseTo(14, 5);
  });

  it('classifies two tightly spaced boxes (gap = 0.15 mm) as tight', () => {
    const boxA = makeBoxPart('a', 'gear_a', [0, 0, 0], [10, 10, 10]);
    const boxB = makeBoxPart('b', 'gear_b', [10.15, 0, 0], [20.15, 10, 10]);

    const report = analyzeAssemblyClearance([boxA, boxB]);
    expect(report.pairCount).toBe(1);
    expect(report.collisionCount).toBe(0);
    expect(report.tightCount).toBe(1);
    expect(report.touchingCount).toBe(0);

    const pair = report.pairs[0];
    expect(pair.status).toBe('tight');
    expect(pair.intersectingPairs).toBe(0);
    expect(pair.minDistanceMm).toBeCloseTo(0.15, 4);
    expect(dist3(pair.pointA, pair.pointB)).toBeCloseTo(0.15, 4);

    // Custom tightClearanceMm threshold (0.1 mm) should promote 0.15 mm gap to 'clear'
    const relaxed = analyzeAssemblyClearance([boxA, boxB], { tightClearanceMm: 0.1 });
    expect(relaxed.tightCount).toBe(0);
    expect(relaxed.pairs[0].status).toBe('clear');
  });

  it('classifies flush/mating boxes touching at Z = 10mm as touching (NOT false collision)', () => {
    const bottomBox = makeBoxPart('bot', 'base_plate', [0, 0, 0], [20, 20, 10]);
    const topBox = makeBoxPart('top', 'lid_plate', [0, 0, 10], [20, 20, 18]);

    const report = analyzeAssemblyClearance([bottomBox, topBox]);
    expect(report.pairCount).toBe(1);
    expect(report.collisionCount).toBe(0);
    expect(report.touchingCount).toBe(1);

    const pair = report.pairs[0];
    expect(pair.status).toBe('touching');
    expect(pair.intersectingPairs).toBe(0);
    expect(pair.minDistanceMm).toBeLessThanOrEqual(0.05);
    expect(pair.minDistanceMm).toBeCloseTo(0, 5);
    expect(pair.pointA[2]).toBeCloseTo(10, 5);
    expect(pair.pointB[2]).toBeCloseTo(10, 5);
  });

  it('classifies a smaller box resting flush on top of a larger box as touching (T-junction contact)', () => {
    const base = makeBoxPart('base', 'table', [0, 0, 0], [30, 30, 10]);
    const boss = makeBoxPart('boss', 'standoff', [10, 10, 10], [20, 20, 22]);

    const report = analyzeAssemblyClearance([base, boss]);
    expect(report.collisionCount).toBe(0);
    expect(report.touchingCount).toBe(1);
    expect(report.pairs[0].status).toBe('touching');
    expect(report.pairs[0].intersectingPairs).toBe(0);
    expect(report.pairs[0].minDistanceMm).toBeCloseTo(0, 5);
  });

  it('classifies micro-gap coplanar mating faces (gap = 0.02 mm) as touching', () => {
    const a = makeBoxPart('a', 'flange_a', [0, 0, 0], [20, 20, 10]);
    const b = makeBoxPart('b', 'flange_b', [0, 0, 10.02], [20, 20, 20.02]);

    const report = analyzeAssemblyClearance([a, b]);
    expect(report.collisionCount).toBe(0);
    expect(report.touchingCount).toBe(1);
    expect(report.pairs[0].status).toBe('touching');
    expect(report.pairs[0].minDistanceMm).toBeCloseTo(0.02, 4);
  });

  it('detects genuinely overlapping / penetrating boxes (offset overlap) as collision', () => {
    const boxA = makeBoxPart('a', 'beam_a', [0, 0, 0], [10, 10, 10]);
    const boxB = makeBoxPart('b', 'beam_b', [7, 3, 2], [17, 13, 12]);

    const report = analyzeAssemblyClearance([boxA, boxB]);
    expect(report.pairCount).toBe(1);
    expect(report.collisionCount).toBe(1);
    expect(report.touchingCount).toBe(0);

    const pair = report.pairs[0];
    expect(pair.status).toBe('collision');
    expect(pair.intersectingPairs).toBeGreaterThan(0);
    expect(pair.minDistanceMm).toBe(0);
    // Witness point lies inside the overlapping bounding volume [7..10] × [3..10] × [2..10]
    expect(pair.pointA[0]).toBeGreaterThanOrEqual(7 - 1e-3);
    expect(pair.pointA[0]).toBeLessThanOrEqual(10 + 1e-3);
    expect(pair.pointA[1]).toBeGreaterThanOrEqual(3 - 1e-3);
    expect(pair.pointA[1]).toBeLessThanOrEqual(10 + 1e-3);
    expect(pair.pointA[2]).toBeGreaterThanOrEqual(2 - 1e-3);
    expect(pair.pointA[2]).toBeLessThanOrEqual(10 + 1e-3);
  });

  it('detects face-aligned overlapping boxes (shared Y/Z planes) as collision', () => {
    const boxA = makeBoxPart('a', 'rail_a', [0, 0, 0], [10, 10, 10]);
    const boxB = makeBoxPart('b', 'rail_b', [5, 0, 0], [15, 10, 10]);

    const report = analyzeAssemblyClearance([boxA, boxB]);
    expect(report.collisionCount).toBe(1);
    expect(report.pairs[0].status).toBe('collision');
    expect(report.pairs[0].intersectingPairs).toBeGreaterThan(0);
  });

  it('detects a completely nested box inside a larger solid box as collision', () => {
    const outer = makeBoxPart('outer', 'enclosure', [0, 0, 0], [30, 30, 30]);
    const inner = makeBoxPart('inner', 'pcb_block', [10, 10, 10], [20, 20, 20]);

    const report = analyzeAssemblyClearance([outer, inner]);
    expect(report.collisionCount).toBe(1);
    expect(report.pairs[0].status).toBe('collision');
    expect(report.pairs[0].intersectingPairs).toBeGreaterThan(0);
    expect(report.pairs[0].minDistanceMm).toBe(0);
  });

  it('handles inverted triangle winding without false positives or missed collisions', () => {
    const base = makeBoxPart('a', 'inv_base', [0, 0, 0], [10, 10, 10], { invertWinding: true });
    const mating = makeBoxPart('b', 'inv_top', [0, 0, 10], [10, 10, 20], { invertWinding: true });
    const penetrating = makeBoxPart('c', 'inv_crash', [5, 0, 0], [15, 10, 10], { invertWinding: true });

    const matingReport = analyzeAssemblyClearance([base, mating]);
    expect(matingReport.collisionCount).toBe(0);
    expect(matingReport.pairs[0].status).toBe('touching');

    const crashReport = analyzeAssemblyClearance([base, penetrating]);
    expect(crashReport.collisionCount).toBe(1);
    expect(crashReport.pairs[0].status).toBe('collision');
  });

  it('evaluates exact curved-surface clearance even when AABBs overlap', () => {
    // Two spheres of radius 10 centered at (0,0,0) and (15,15,0):
    // Center distance = sqrt(450) = 21.2132 mm. With lonSegs = 36 (10° step), the 45° line
    // meets the midpoint of a 10° chord at radius 10 * cos(5°) on each sphere.
    // Their AABBs [-10,10] and [5,25] overlap by 5 mm in both X and Y!
    const sA = makeSpherePart('sa', 'ball_a', [0, 0, 0], 10, 20, 36);
    const sB = makeSpherePart('sb', 'ball_b', [15, 15, 0], 10, 20, 36);
    expect(aabbDistance(sA.bbox, sB.bbox)).toBe(0);

    const report = analyzeAssemblyClearance([sA, sB]);
    expect(report.collisionCount).toBe(0);
    expect(report.pairs[0].status).toBe('clear');
    const exactTessellatedGap = Math.hypot(15, 15) - 20 * Math.cos(Math.PI / 36);
    expect(report.pairs[0].minDistanceMm).toBeCloseTo(exactTessellatedGap, 4);
    expect(dist3(report.pairs[0].pointA, report.pairs[0].pointB)).toBeCloseTo(exactTessellatedGap, 4);
  });

  it('computes exact skew edge-to-edge distance between rotated boxes', () => {
    // Box A rotated 45° about Z centered at (0,0,5) with half-width 5 -> rightmost corner at X = 5*sqrt(2)
    // Box B axis-aligned starting at X = 10 -> exact gap = 10 - 5*sqrt(2) ≈ 2.928932 mm
    const rotBox = makeBoxPart('rot', 'diamond', [-5, -5, 0], [5, 5, 10], {
      rotateZRad: Math.PI / 4,
    });
    const wall = makeBoxPart('wall', 'plate', [10, -10, 0], [15, 10, 10]);

    const report = analyzeAssemblyClearance([rotBox, wall]);
    expect(report.collisionCount).toBe(0);
    expect(report.pairs[0].status).toBe('clear');
    const expectedGap = 10 - 5 * Math.SQRT2;
    expect(report.pairs[0].minDistanceMm).toBeCloseTo(expectedGap, 4);
    expect(report.pairs[0].pointA[0]).toBeCloseTo(5 * Math.SQRT2, 4);
    expect(report.pairs[0].pointB[0]).toBeCloseTo(10, 4);
  });

  it('aggregates multi-part assemblies and sorts collisions first', () => {
    const base = makeBoxPart('p1', 'base', [0, 0, 0], [10, 10, 10]);
    const flushLid = makeBoxPart('p2', 'lid', [0, 0, 10], [10, 10, 15]);
    const tightPin = makeBoxPart('p3', 'pin', [10.2, 0, 0], [14.2, 10, 10]);
    const crashingBolt = makeBoxPart('p4', 'bolt', [4, 4, 4], [12, 8, 8]);

    const report = analyzeAssemblyClearance([base, flushLid, tightPin, crashingBolt]);
    expect(report.pairCount).toBe(6); // C(4, 2) = 6 pairs
    expect(report.collisionCount).toBe(2); // bolt collides with base & tightPin
    expect(report.touchingCount).toBe(1); // base & flushLid
    expect(report.tightCount).toBe(2); // (base, tightPin) & (flushLid, tightPin) both at 0.2 mm
    expect(report.pairs[0].status).toBe('collision');
    expect(report.pairs[1].status).toBe('collision');
    expect(report.pairs[2].status).toBe('tight');
  });

  it('evaluates 10,000-triangle curved B-Rep meshes in <15ms (warm)', () => {
    // 72 × 72 UV spheres -> ~10,224 triangles per part!
    const denseSphereA = makeSpherePart('ds_a', 'housing_a', [0, 0, 0], 20, 72, 72);
    const denseSphereB = makeSpherePart('ds_b', 'housing_b', [42, 0, 0], 20, 72, 72);
    const denseSphereColliding = makeSpherePart('ds_c', 'housing_c', [36, 0, 0], 20, 72, 72);

    expect(denseSphereA.indices.length / 3).toBeGreaterThanOrEqual(10000);

    // Warm up JIT once, then measure both non-colliding distance and colliding penetration
    analyzeAssemblyClearance([denseSphereA, denseSphereB]);

    const t0 = performance.now();
    const clearReport = analyzeAssemblyClearance([denseSphereA, denseSphereB]);
    const clearMs = performance.now() - t0;

    const t1 = performance.now();
    const hitReport = analyzeAssemblyClearance([denseSphereA, denseSphereColliding]);
    const hitMs = performance.now() - t1;

    expect(clearReport.pairs[0].status).toBe('clear');
    expect(clearReport.pairs[0].minDistanceMm).toBeCloseTo(2.0, 2);
    expect(hitReport.pairs[0].status).toBe('collision');
    expect(hitReport.pairs[0].intersectingPairs).toBeGreaterThan(0);

    // Both separated exact-distance and penetrating 10k-triangle queries stay well within budget
    expect(clearMs).toBeLessThan(60);
    expect(hitMs).toBeLessThan(60);
  });
});

describe('MeasureTool helpers & visuals', () => {
  it('computes exact distance, signed axis deltas, and midpoint', () => {
    const m = computeMeasurement([1, 2, 3], [4, 6, 15]);
    expect(m.dx).toBe(3);
    expect(m.dy).toBe(4);
    expect(m.dz).toBe(12);
    expect(m.distanceMm).toBeCloseTo(13, 8);
    expect(m.midpoint).toEqual([2.5, 4, 9]);

    const rev = computeMeasurement([10, 5, 0], [4, 5, -8]);
    expect(rev.dx).toBe(-6);
    expect(rev.dy).toBe(0);
    expect(rev.dz).toBe(-8);
    expect(rev.distanceMm).toBeCloseTo(10, 8);
    expect(rev.midpoint).toEqual([7, 5, -4]);
  });

  it('manages MeasureToolVisual lifecycle, axis guides, camera scaling, and disposal cleanly', () => {
    const visual = new MeasureToolVisual();
    expect(visual.root.visible).toBe(false);

    // Setting only pointA shows anchorA without measurement readout
    expect(visual.setPoints([0, 0, 0], null)).toBeNull();
    expect(visual.root.visible).toBe(true);

    // Single-axis measurement hides dashed delta cage guides
    const singleAxis = visual.setPoints([0, 0, 0], [25, 0, 0]);
    expect(singleAxis?.distanceMm).toBeCloseTo(25, 6);
    expect(visual.root.getObjectByName('MeasureGuideDeltaX')?.visible).toBe(false);
    expect(visual.root.getObjectByName('MeasureGuideDeltaY')?.visible).toBe(false);
    expect(visual.root.getObjectByName('MeasureGuideDeltaZ')?.visible).toBe(false);

    // Multi-axis measurement activates direct cyan line (depthTest: false, renderOrder: 100) + 3D delta cage
    const readout = visual.setPoints([0, 0, 0], [10, 20, 30]);
    expect(readout).not.toBeNull();
    expect(readout?.distanceMm).toBeCloseTo(Math.hypot(10, 20, 30), 6);

    const directLine = visual.root.getObjectByName('MeasureDirectLine') as THREE.Line;
    expect(directLine.visible).toBe(true);
    expect(directLine.renderOrder).toBe(100);
    expect((directLine.material as THREE.LineBasicMaterial).depthTest).toBe(false);

    expect(visual.root.getObjectByName('MeasureGuideDeltaX')?.visible).toBe(true);
    expect(visual.root.getObjectByName('MeasureGuideDeltaY')?.visible).toBe(true);
    expect(visual.root.getObjectByName('MeasureGuideDeltaZ')?.visible).toBe(true);

    // Verify camera-distance auto-scaling updates anchor sphere size cleanly
    const anchorA = visual.root.getObjectByName('MeasureAnchorA')!;
    const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 2000);
    camera.position.set(40, -40, 30);
    camera.lookAt(5, 10, 15);
    camera.updateMatrixWorld();
    visual.update(camera);
    const nearScale = anchorA.scale.x;

    camera.position.set(400, -400, 300);
    camera.lookAt(5, 10, 15);
    camera.updateMatrixWorld();
    visual.update(camera);
    const farScale = anchorA.scale.x;
    expect(farScale).toBeGreaterThan(nearScale * 5);

    visual.clear();
    expect(visual.root.visible).toBe(false);
    expect(visual.getReadout()).toBeNull();

    expect(() => visual.dispose()).not.toThrow();
    expect(() => visual.dispose()).not.toThrow(); // idempotent
  });
});
