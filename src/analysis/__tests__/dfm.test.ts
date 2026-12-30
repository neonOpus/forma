import { describe, expect, it } from 'vitest';
import type { TessellatedPart } from '../../kernel/types';
import {
  analyzeDfm,
  analyzeOverhangs,
  computeExplodedOffsets,
  computeMeshMassProperties,
  MATERIALS,
} from '../dfm';

/**
 * Helper: builds an outward-wound triangulated axis-aligned box mesh
 * [x0, x1] × [y0, y1] × [z0, z1] with 6 distinct face IDs:
 *   0: bottom (-Z), 1: top (+Z), 2: front (-Y), 3: back (+Y), 4: left (-X), 5: right (+X)
 */
function makeBoxMesh(
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  z0: number,
  z1: number,
  faceIdOffset = 0,
  invertWinding = false,
): {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  triangleFaceIds: Int32Array;
} {
  const pos: number[] = [];
  const norm: number[] = [];
  const idx: number[] = [];
  const faceIds: number[] = [];

  const addQuad = (
    p0: [number, number, number],
    p1: [number, number, number],
    p2: [number, number, number],
    p3: [number, number, number],
    n: [number, number, number],
    faceId: number,
  ) => {
    const base = pos.length / 3;
    pos.push(...p0, ...p1, ...p2, ...p3);
    norm.push(...n, ...n, ...n, ...n);
    if (invertWinding) {
      idx.push(base, base + 2, base + 1, base, base + 3, base + 2);
    } else {
      idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
    faceIds.push(faceId, faceId);
  };

  // Bottom (-Z)
  addQuad([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0], [0, 0, -1], faceIdOffset + 0);
  // Top (+Z)
  addQuad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1], faceIdOffset + 1);
  // Front (-Y)
  addQuad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0], faceIdOffset + 2);
  // Back (+Y)
  addQuad([x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [0, 1, 0], faceIdOffset + 3);
  // Left (-X)
  addQuad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0], faceIdOffset + 4);
  // Right (+X)
  addQuad([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1], [1, 0, 0], faceIdOffset + 5);

  return {
    positions: new Float32Array(pos),
    normals: new Float32Array(norm),
    indices: new Uint32Array(idx),
    triangleFaceIds: new Int32Array(faceIds),
  };
}

function makeBoxPart(
  id: string,
  name: string,
  min: [number, number, number],
  max: [number, number, number],
  options?: { invertWinding?: boolean; omitNormals?: boolean },
): TessellatedPart {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  const mesh = makeBoxMesh(x0, x1, y0, y1, z0, z1, 0, options?.invertWinding ?? false);
  const sx = x1 - x0;
  const sy = y1 - y0;
  const sz = z1 - z0;
  return {
    id,
    name,
    color: '#5b8def',
    opacity: 1,
    positions: mesh.positions,
    normals: options?.omitNormals ? new Float32Array(0) : mesh.normals,
    indices: mesh.indices,
    triangleFaceIds: mesh.triangleFaceIds,
    faces: [],
    edges: [],
    bbox: {
      min: [x0, y0, z0],
      max: [x1, y1, z1],
      size: [sx, sy, sz],
    },
    volumeMm3: sx * sy * sz,
    surfaceAreaMm2: 2 * (sx * sy + sy * sz + sz * sx),
  };
}

/**
 * Helper: combines two disjoint or face-meeting box meshes into a single TessellatedPart
 * (e.g., an L-bracket or T-overhang stepped block).
 * Note: For exact divergence theorem on a merged L-shape, touching shared interior faces
 * cancel out automatically if opposite-wound (which two abutting closed boxes are!).
 */
function mergeBoxParts(
  id: string,
  name: string,
  boxes: Array<{ min: [number, number, number]; max: [number, number, number]; faceOffset: number }>,
): TessellatedPart {
  const allPos: number[] = [];
  const allNorm: number[] = [];
  const allIdx: number[] = [];
  const allFaceIds: number[] = [];

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let approxVol = 0;

  for (const b of boxes) {
    const [x0, y0, z0] = b.min;
    const [x1, y1, z1] = b.max;
    minX = Math.min(minX, x0);
    minY = Math.min(minY, y0);
    minZ = Math.min(minZ, z0);
    maxX = Math.max(maxX, x1);
    maxY = Math.max(maxY, y1);
    maxZ = Math.max(maxZ, z1);
    approxVol += (x1 - x0) * (y1 - y0) * (z1 - z0);

    const mesh = makeBoxMesh(x0, x1, y0, y1, z0, z1, b.faceOffset);
    const baseVert = allPos.length / 3;
    for (let i = 0; i < mesh.positions.length; i++) allPos.push(mesh.positions[i]);
    for (let i = 0; i < mesh.normals.length; i++) allNorm.push(mesh.normals[i]);
    for (let i = 0; i < mesh.indices.length; i++) allIdx.push(mesh.indices[i] + baseVert);
    for (let i = 0; i < mesh.triangleFaceIds.length; i++) allFaceIds.push(mesh.triangleFaceIds[i]);
  }

  return {
    id,
    name,
    color: '#5b8def',
    opacity: 1,
    positions: new Float32Array(allPos),
    normals: new Float32Array(allNorm),
    indices: new Uint32Array(allIdx),
    triangleFaceIds: new Int32Array(allFaceIds),
    faces: [],
    edges: [],
    bbox: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
      size: [maxX - minX, maxY - minY, maxZ - minZ],
    },
    volumeMm3: approxVol,
    surfaceAreaMm2: 0,
  };
}

/**
 * Helper: constructs a single elevated quad face with a specified overhang angle from vertical
 * (0° = vertical wall, 45° = 45° outward-downward overhang, 90° = flat horizontal ceiling).
 */
function makeSlopedFacePart(overhangDeg: number, zBase: number, width: number, slantLen: number): TessellatedPart {
  const rad = (overhangDeg * Math.PI) / 180;
  // Surface rises along (+sin(rad), 0, +cos(rad)) so outward normal is (+cos(rad), 0, -sin(rad))
  const dx = Math.sin(rad) * slantLen;
  const dz = Math.cos(rad) * slantLen;

  const p0: [number, number, number] = [0, 0, zBase];
  const p1: [number, number, number] = [0, width, zBase];
  const p2: [number, number, number] = [dx, width, zBase + dz];
  const p3: [number, number, number] = [dx, 0, zBase + dz];

  // Check geometric normal: (p1 - p0) × (p2 - p0)
  // (0, width, 0) × (dx, width, dz) = (width*dz, 0, -width*dx) -> normalized: (cos(rad), 0, -sin(rad))
  const nx = Math.cos(rad);
  const nz = -Math.sin(rad);

  const positions = new Float32Array([...p0, ...p1, ...p2, ...p3]);
  const normals = new Float32Array([nx, 0, nz, nx, 0, nz, nx, 0, nz, nx, 0, nz]);
  const indices = new Uint32Array([0, 1, 2, 0, 2, 3]);
  const triangleFaceIds = new Int32Array([3, 3]);

  return {
    id: `slope-${overhangDeg}`,
    name: `Slope_${overhangDeg}deg`,
    color: '#999',
    opacity: 1,
    positions,
    normals,
    indices,
    triangleFaceIds,
    faces: [],
    edges: [],
    bbox: {
      min: [0, 0, 0], // Assume part rests on Z = 0 build plate
      max: [Math.max(1, dx), width, zBase + dz],
      size: [Math.max(1, dx), width, zBase + dz],
    },
    volumeMm3: 100,
    surfaceAreaMm2: width * slantLen,
  };
}

describe('computeMeshMassProperties (Signed Tetrahedron Divergence Theorem)', () => {
  it('computes exact volume, surface area, and center of mass on a unit cube', () => {
    const unitCube = makeBoxPart('unit', 'UnitCube', [0, 0, 0], [1, 1, 1]);
    const props = computeMeshMassProperties(unitCube);

    expect(props.usedFallback).toBe(false);
    expect(props.volumeMm3).toBeCloseTo(1, 6);
    expect(props.signedVolumeMm3).toBeCloseTo(1, 6);
    expect(props.surfaceAreaMm2).toBeCloseTo(6, 6);
    expect(props.centerOfMass[0]).toBeCloseTo(0.5, 6);
    expect(props.centerOfMass[1]).toBeCloseTo(0.5, 6);
    expect(props.centerOfMass[2]).toBeCloseTo(0.5, 6);
  });

  it('computes exact volume, surface area, and COM on an offset box far from origin', () => {
    // 10 × 20 × 5 = 1000 mm³, surface area = 2*(200 + 50 + 100) = 700 mm²
    const offsetBox = makeBoxPart('offset', 'OffsetBox', [1000, -50, 250], [1010, -30, 255]);
    const props = computeMeshMassProperties(offsetBox);

    expect(props.usedFallback).toBe(false);
    expect(props.volumeMm3).toBeCloseTo(1000, 4);
    expect(props.surfaceAreaMm2).toBeCloseTo(700, 4);
    expect(props.centerOfMass[0]).toBeCloseTo(1005, 4);
    expect(props.centerOfMass[1]).toBeCloseTo(-40, 4);
    expect(props.centerOfMass[2]).toBeCloseTo(252.5, 4);
  });

  it('computes exact non-trivial COM on an asymmetric L-shaped solid (distinct from bbox center)', () => {
    // Base block: [0, 20] × [0, 10] × [0, 10] -> V1 = 2000, COM1 = (10, 5, 5)
    // Tower block: [0, 10] × [0, 10] × [10, 30] -> V2 = 2000, COM2 = (5, 5, 20)
    // Combined: V = 4000, true COM = (7.5, 5.0, 12.5), whereas bbox center is (10, 5, 15)!
    const lBracket = mergeBoxParts('l-bracket', 'LBracket', [
      { min: [0, 0, 0], max: [20, 10, 10], faceOffset: 0 },
      { min: [0, 0, 10], max: [10, 10, 30], faceOffset: 6 },
    ]);

    const props = computeMeshMassProperties(lBracket);

    expect(props.usedFallback).toBe(false);
    expect(props.volumeMm3).toBeCloseTo(4000, 3);
    expect(props.centerOfMass[0]).toBeCloseTo(7.5, 4);
    expect(props.centerOfMass[1]).toBeCloseTo(5.0, 4);
    expect(props.centerOfMass[2]).toBeCloseTo(12.5, 4);
  });

  it('handles globally inverted triangle winding while preserving positive volume and exact COM', () => {
    const inverted = makeBoxPart('inv', 'Inverted', [10, 20, 30], [20, 40, 35], {
      invertWinding: true,
    });
    const props = computeMeshMassProperties(inverted);

    expect(props.usedFallback).toBe(false);
    expect(props.signedVolumeMm3).toBeCloseTo(-1000, 4);
    expect(props.volumeMm3).toBeCloseTo(1000, 4);
    expect(props.centerOfMass[0]).toBeCloseTo(15, 4);
    expect(props.centerOfMass[1]).toBeCloseTo(30, 4);
    expect(props.centerOfMass[2]).toBeCloseTo(32.5, 4);
  });

  it('falls back cleanly to part metadata and bbox center on degenerate/empty meshes', () => {
    const degenerate: TessellatedPart = {
      id: 'empty',
      name: 'EmptyMesh',
      color: '#aaa',
      opacity: 1,
      positions: new Float32Array(0),
      normals: new Float32Array(0),
      indices: new Uint32Array(0),
      triangleFaceIds: new Int32Array(0),
      faces: [],
      edges: [],
      bbox: { min: [2, 4, 6], max: [12, 14, 16], size: [10, 10, 10] },
      volumeMm3: 750,
      surfaceAreaMm2: 520,
    };

    const props = computeMeshMassProperties(degenerate);
    expect(props.usedFallback).toBe(true);
    expect(props.volumeMm3).toBe(750);
    expect(props.surfaceAreaMm2).toBe(520);
    expect(props.centerOfMass).toEqual([7, 9, 11]);
  });
});

describe('analyzeOverhangs (Z-up 3D-Print Overhang Analyzer)', () => {
  it('ignores bottom face resting on Z=0, vertical walls, and top face on a plain cube', () => {
    const cube = makeBoxPart('cube', 'GroundedCube', [0, 0, 0], [30, 30, 30]);
    const issues = analyzeOverhangs(cube, 45);
    expect(issues).toEqual([]);
  });

  it('ignores bottom face at Z=0 & vertical walls, and flags a floating downward overhang at Z=10mm', () => {
    // Pillar resting on Z=0: [0, 10] × [0, 20] × [0, 20] (faces 0..5, bottom face 0 at Z=0)
    // Cantilevered shelf: [10, 30] × [0, 20] × [10, 20] (faces 6..11, bottom face 6 is floating at Z=10mm!)
    // Shelf bottom face #6 area = 20 × 20 = 400 mm², normal = (0, 0, -1) -> 90° overhang
    const cantilever = mergeBoxParts('cantilever', 'CantileverBracket', [
      { min: [0, 0, 0], max: [10, 20, 20], faceOffset: 0 },
      { min: [10, 0, 10], max: [30, 20, 20], faceOffset: 6 },
    ]);

    const issues = analyzeOverhangs(cantilever, 45);

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      partId: 'cantilever',
      partName: 'CantileverBracket',
      faceIndex: 6,
      selector: '@face(6)',
      severity: 'critical',
    });
    expect(issues[0].maxOverhangDeg).toBeCloseTo(90, 2);
    expect(issues[0].areaMm2).toBeCloseTo(400, 2);
    expect(issues[0].centroid[2]).toBeCloseTo(10, 2);
  });

  it('flags a floating box at Z=10mm when buildPlateZ=0 is explicitly provided', () => {
    const floatingBox = makeBoxPart('float', 'FloatingPlate', [0, 0, 10], [20, 15, 14], {
      omitNormals: true,
    });
    const issues = analyzeOverhangs(floatingBox, 45, 0);

    expect(issues).toHaveLength(1);
    expect(issues[0].faceIndex).toBe(0);
    expect(issues[0].selector).toBe('@face(0)');
    expect(issues[0].maxOverhangDeg).toBeCloseTo(90, 2);
    expect(issues[0].areaMm2).toBeCloseTo(300, 2);
    expect(issues[0].severity).toBe('critical');
  });

  it('accurately classifies overhang angles relative to maxAngleDeg threshold', () => {
    // 30° from vertical -> safe
    expect(analyzeOverhangs(makeSlopedFacePart(30, 10, 10, 10), 45)).toHaveLength(0);

    // Exact 45° chamfer from vertical -> self-supporting (not falsely flagged)
    expect(analyzeOverhangs(makeSlopedFacePart(45, 10, 10, 10), 45)).toHaveLength(0);

    // 52° overhang with modest area (4 × 5 = 20 mm²) -> warning
    const warnIssues = analyzeOverhangs(makeSlopedFacePart(52, 10, 4, 5), 45);
    expect(warnIssues).toHaveLength(1);
    expect(warnIssues[0].severity).toBe('warning');
    expect(warnIssues[0].maxOverhangDeg).toBeCloseTo(52, 1);
    expect(warnIssues[0].areaMm2).toBeCloseTo(20, 2);
    expect(warnIssues[0].selector).toBe('@face(3)');

    // 75° steep overhang -> critical
    const critIssues = analyzeOverhangs(makeSlopedFacePart(75, 10, 4, 5), 45);
    expect(critIssues).toHaveLength(1);
    expect(critIssues[0].severity).toBe('critical');
    expect(critIssues[0].maxOverhangDeg).toBeCloseTo(75, 1);

    // Lowering threshold to 30° flags a 45° overhang
    const strictIssues = analyzeOverhangs(makeSlopedFacePart(45, 10, 5, 5), 30);
    expect(strictIssues).toHaveLength(1);
    expect(strictIssues[0].maxOverhangDeg).toBeCloseTo(45, 1);
  });
});

describe('analyzeDfm (Materials, Mass, Cost, Build Plate, Thin Walls & Score)', () => {
  it('defines all six engineering materials with accurate densities and costs', () => {
    expect(MATERIALS.pla.densityGCm3).toBe(1.24);
    expect(MATERIALS.petg.densityGCm3).toBe(1.27);
    expect(MATERIALS.abs.densityGCm3).toBe(1.04);
    expect(MATERIALS.al6061.densityGCm3).toBe(2.7);
    expect(MATERIALS.steel304.densityGCm3).toBe(8.0);
    expect(MATERIALS.ti64.densityGCm3).toBe(4.43);
  });

  it('calculates exact mass and cost (1000 mm³ = 1 cm³ of 6061 Aluminum = 2.70 g)', () => {
    const cube1cm3 = makeBoxPart('al-cube', 'TestCube', [0, 0, 0], [10, 10, 10]);

    const alReport = analyzeDfm([cube1cm3], 'al6061');
    expect(alReport.material.id).toBe('al6061');
    expect(alReport.totalVolumeMm3).toBeCloseTo(1000, 4);
    expect(alReport.totalVolumeCm3).toBeCloseTo(1, 5);
    expect(alReport.totalMassGrams).toBeCloseTo(2.7, 5);
    expect(alReport.estimatedCostUsd).toBeCloseTo(2.7 * 0.08, 5);
    expect(alReport.parts[0].massGrams).toBeCloseTo(2.7, 5);
    expect(alReport.fitsBuildPlate).toBe(true);
    expect(alReport.score).toBe(100);

    const plaReport = analyzeDfm([cube1cm3], 'pla');
    expect(plaReport.totalMassGrams).toBeCloseTo(1.24, 5);
    expect(plaReport.estimatedCostUsd).toBeCloseTo(1.24 * 0.025, 5);

    const steelReport = analyzeDfm([cube1cm3], 'steel304');
    expect(steelReport.totalMassGrams).toBeCloseTo(8.0, 5);

    const tiReport = analyzeDfm([cube1cm3], 'ti64');
    expect(tiReport.totalMassGrams).toBeCloseTo(4.43, 5);
  });

  it('emits a build-plate overflow warning when a part exceeds 256mm', () => {
    const longBeam = makeBoxPart('beam', 'LongRail', [0, 0, 0], [300, 30, 20]);
    const report = analyzeDfm([longBeam], 'pla');

    expect(report.fitsBuildPlate).toBe(false);
    expect(report.score).toBeLessThan(100);
    const overflowFinding = report.findings.find((f) => f.id === 'build-plate-overflow');
    expect(overflowFinding).toBeDefined();
    expect(overflowFinding?.severity).toBe('warning');
    expect(overflowFinding?.detail).toContain('300.0');
    expect(overflowFinding?.detail).toContain('256');

    // Fits when configured for a larger printer bed
    const largeBedReport = analyzeDfm([longBeam], 'pla', { buildVolumeMm: [350, 350, 350] });
    expect(largeBedReport.fitsBuildPlate).toBe(true);
    expect(largeBedReport.score).toBe(100);
  });

  it('flags ultra-thin features (< 1.2mm) and high tall-to-base aspect ratios', () => {
    const thinShim = makeBoxPart('shim', 'ThinShim', [0, 0, 0], [40, 40, 0.8]);
    const thinReport = analyzeDfm([thinShim], 'pla');
    const thinFinding = thinReport.findings.find((f) => f.id === 'thin-feature-shim');
    expect(thinFinding).toBeDefined();
    expect(thinFinding?.severity).toBe('warning');
    expect(thinReport.score).toBeLessThan(100);

    const tallTower = makeBoxPart('tower', 'SlenderPost', [0, 0, 0], [8, 8, 80]);
    const towerReport = analyzeDfm([tallTower], 'pla');
    const aspectFinding = towerReport.findings.find((f) => f.id === 'aspect-ratio-tower');
    expect(aspectFinding).toBeDefined();
    expect(aspectFinding?.severity).toBe('warning');
  });

  it('computes volume-weighted assembly center of mass across multiple parts', () => {
    // Part A: V = 1000, COM = (5, 5, 5)
    // Part B: V = 3000, COM = (25, 5, 5)
    // Combined COM X = (1000*5 + 3000*25) / 4000 = 80000 / 4000 = 20
    const partA = makeBoxPart('a', 'SmallBlock', [0, 0, 0], [10, 10, 10]);
    const partB = makeBoxPart('b', 'LargeBlock', [10, 0, 0], [40, 10, 10]);

    const report = analyzeDfm([partA, partB], 'pla');
    expect(report.partCount).toBe(2);
    expect(report.totalVolumeMm3).toBeCloseTo(4000, 3);
    expect(report.centerOfMass[0]).toBeCloseTo(20, 4);
    expect(report.centerOfMass[1]).toBeCloseTo(5, 4);
    expect(report.centerOfMass[2]).toBeCloseTo(5, 4);
  });

  it('handles empty assemblies cleanly', () => {
    const report = analyzeDfm([], 'pla');
    expect(report.partCount).toBe(0);
    expect(report.totalMassGrams).toBe(0);
    expect(report.score).toBe(0);
    expect(report.findings).toEqual([]);
  });
});

describe('computeExplodedOffsets (Assembly Exploded View)', () => {
  it('returns [0, 0, 0] for all parts when factor === 0', () => {
    const p1 = makeBoxPart('p1', 'Bottom', [0, 0, 0], [20, 20, 10]);
    const p2 = makeBoxPart('p2', 'Top', [0, 0, 10], [20, 20, 20]);

    const offsets = computeExplodedOffsets([p1, p2], 0);
    expect(offsets.p1).toEqual([0, 0, 0]);
    expect(offsets.p2).toEqual([0, 0, 0]);
  });

  it('returns [0, 0, 0] for a single-part model even at factor === 1', () => {
    const solo = makeBoxPart('solo', 'SinglePart', [10, 20, 0], [30, 40, 15]);
    const offsets = computeExplodedOffsets([solo], 1);
    expect(offsets.solo).toEqual([0, 0, 0]);
  });

  it('cleanly separates multi-part assemblies along radial/Z axes and scales linearly with factor', () => {
    const bottom = makeBoxPart('base', 'Base', [0, 0, 0], [40, 40, 10]);
    const top = makeBoxPart('lid', 'Lid', [0, 0, 10], [40, 40, 20]);
    const sideBolt = makeBoxPart('bolt', 'Bolt', [40, 15, 5], [50, 25, 15]);

    const half = computeExplodedOffsets([bottom, top, sideBolt], 0.5);
    const full = computeExplodedOffsets([bottom, top, sideBolt], 1.0);

    // Base moves down (-Z), Lid moves up (+Z), Bolt moves outward (+X)
    expect(full.base[2]).toBeLessThan(0);
    expect(full.lid[2]).toBeGreaterThan(0);
    expect(full.bolt[0]).toBeGreaterThan(0);

    // Linear scaling between factor=0.5 and factor=1.0
    for (const id of ['base', 'lid', 'bolt'] as const) {
      expect(half[id][0]).toBeCloseTo(full[id][0] * 0.5, 6);
      expect(half[id][1]).toBeCloseTo(full[id][1] * 0.5, 6);
      expect(half[id][2]).toBeCloseTo(full[id][2] * 0.5, 6);
    }

    // Distance between Lid and Base increases strictly under explosion
    const baseDist0 = Math.abs(15 - 5);
    const explodedDist = Math.abs((15 + full.lid[2]) - (5 + full.base[2]));
    expect(explodedDist).toBeGreaterThan(baseDist0 + 10);
  });

  it('separates concentric/coincident-centroid parts along Z so nested parts do not overlap', () => {
    const outer = makeBoxPart('outer', 'OuterRing', [-20, -20, 0], [20, 20, 10]);
    const inner = makeBoxPart('inner', 'InnerBushing', [-10, -10, 0], [10, 10, 10]);

    const offsets = computeExplodedOffsets([outer, inner], 1);
    expect(offsets.outer[2]).toBeLessThan(0);
    expect(offsets.inner[2]).toBeGreaterThan(0);
    expect(offsets.inner[2] - offsets.outer[2]).toBeGreaterThan(10);
  });

  it('clamps out-of-range explosion factors cleanly', () => {
    const a = makeBoxPart('a', 'A', [0, 0, 0], [10, 10, 10]);
    const b = makeBoxPart('b', 'B', [20, 0, 0], [30, 10, 10]);

    expect(computeExplodedOffsets([a, b], -0.5)).toEqual({ a: [0, 0, 0], b: [0, 0, 0] });
    expect(computeExplodedOffsets([a, b], 2.5)).toEqual(computeExplodedOffsets([a, b], 1));
  });
});
