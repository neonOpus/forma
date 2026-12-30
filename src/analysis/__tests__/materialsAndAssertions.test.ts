import { describe, expect, it } from 'vitest';
import type { TessellatedPart } from '../../kernel/types';
import {
  MATERIALS as REGISTRY_MATERIALS,
  MATERIAL_LIST as REGISTRY_MATERIAL_LIST,
  getMaterialSpec,
  resolveMaterialSpec,
  type MaterialId,
} from '../materials';
import {
  MATERIALS,
  MATERIAL_LIST,
  analyzeDfm,
  resolveMaterialSpec as dfmResolveMaterialSpec,
  getMaterialSpec as dfmGetMaterialSpec,
} from '../dfm';
import {
  MATERIAL_MECHANICAL_PROPS,
  analyzeStructuralStress,
} from '../stress';
import { analyzeAssemblyClearance, type AssemblyClearanceReport } from '../interference';
import {
  appendHardwareAssertion,
  evaluateHardwareAssertions,
  parseHardwareAssertions,
} from '../assertions';

/**
 * Helper: builds an outward-wound triangulated axis-aligned box part [x0..x1] × [y0..y1] × [z0..z1].
 */
function makeBoxPart(
  id: string,
  name: string,
  min: [number, number, number],
  max: [number, number, number],
  material?: string,
): TessellatedPart {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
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
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    faceIds.push(faceId, faceId);
  };

  addQuad([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0], [0, 0, -1], 0);
  addQuad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1], 1);
  addQuad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0], 2);
  addQuad([x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [0, 1, 0], 3);
  addQuad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0], 4);
  addQuad([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1], [1, 0, 0], 5);

  const sx = x1 - x0;
  const sy = y1 - y0;
  const sz = z1 - z0;

  return {
    id,
    name,
    color: '#5b8def',
    opacity: 1,
    material,
    positions: new Float32Array(pos),
    normals: new Float32Array(norm),
    indices: new Uint32Array(idx),
    triangleFaceIds: new Int32Array(faceIds),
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
 * Helper: subdivided rectangular cantilever beam along X with optional per-part material.
 */
function makeSubdividedBeam(
  id: string,
  name: string,
  lengthX: number,
  widthY: number,
  heightZ: number,
  material?: string,
  segments = 16,
): TessellatedPart {
  const allPos: number[] = [];
  const allNorm: number[] = [];
  const allIdx: number[] = [];
  const allFaces: number[] = [];
  const dx = lengthX / segments;

  for (let s = 0; s < segments; s++) {
    const seg = makeBoxPart(
      `${id}-${s}`,
      name,
      [s * dx, -widthY * 0.5, -heightZ * 0.5],
      [(s + 1) * dx, widthY * 0.5, heightZ * 0.5],
    );
    const base = allPos.length / 3;
    for (let i = 0; i < seg.positions.length; i++) allPos.push(seg.positions[i]);
    for (let i = 0; i < seg.normals.length; i++) allNorm.push(seg.normals[i]);
    for (let i = 0; i < seg.indices.length; i++) allIdx.push(seg.indices[i] + base);
    for (let i = 0; i < seg.triangleFaceIds.length; i++) allFaces.push(seg.triangleFaceIds[i]);
  }

  return {
    id,
    name,
    color: '#5b8def',
    opacity: 1,
    material,
    positions: new Float32Array(allPos),
    normals: new Float32Array(allNorm),
    indices: new Uint32Array(allIdx),
    triangleFaceIds: new Int32Array(allFaces),
    faces: [],
    edges: [],
    bbox: {
      min: [0, -widthY * 0.5, -heightZ * 0.5],
      max: [lengthX, widthY * 0.5, heightZ * 0.5],
      size: [lengthX, widthY, heightZ],
    },
    volumeMm3: lengthX * widthY * heightZ,
    surfaceAreaMm2: 2 * (lengthX * widthY + widthY * heightZ + heightZ * lengthX),
  };
}

// ============================================================================
// 1. Unified 10-Material Registry & Aliases
// ============================================================================

describe('Unified 10-Material PBR & Engineering Registry', () => {
  const ALL_IDS: MaterialId[] = [
    'pla',
    'petg',
    'abs',
    'al6061',
    'steel304',
    'ti64',
    'brass',
    'copper',
    'carbon',
    'acrylic',
  ];

  it('exposes all 10 PBR engineering materials from a single source of truth across materials.ts, dfm.ts, and stress.ts', () => {
    expect(MATERIALS).toBe(REGISTRY_MATERIALS);
    expect(MATERIAL_LIST).toBe(REGISTRY_MATERIAL_LIST);
    expect(dfmResolveMaterialSpec).toBe(resolveMaterialSpec);
    expect(dfmGetMaterialSpec).toBe(getMaterialSpec);
    expect(MATERIAL_LIST).toHaveLength(10);

    for (const id of ALL_IDS) {
      const spec = MATERIALS[id];
      expect(spec).toBeDefined();
      expect(spec.id).toBe(id);
      expect(spec.densityGCm3).toBeGreaterThan(0);
      expect(spec.costUsdPerGram).toBeGreaterThan(0);
      expect(spec.yieldStrengthMPa).toBeGreaterThan(0);
      expect(spec.youngsModulusGPa).toBeGreaterThan(0);
      expect(spec.pbr.colorHex).toMatch(/^#[0-9a-f]{6}$/i);
      expect(spec.pbr.opacity).toBeGreaterThan(0);
      expect(spec.pbr.opacity).toBeLessThanOrEqual(1);

      // Zero drift between materials.ts and stress.ts mechanical lookup table
      expect(MATERIAL_MECHANICAL_PROPS[id]).toEqual({
        yieldStrengthMPa: spec.yieldStrengthMPa,
        youngsModulusGPa: spec.youngsModulusGPa,
        poissonRatio: spec.poissonRatio,
      });
    }

    // Spot-check new materials
    expect(MATERIALS.brass.densityGCm3).toBe(8.49);
    expect(MATERIALS.copper.densityGCm3).toBe(8.96);
    expect(MATERIALS.carbon.yieldStrengthMPa).toBe(600);
    expect(MATERIALS.acrylic.category).toBe('glass');
    expect(MATERIALS.acrylic.pbr.opacity).toBeLessThan(0.5);
  });

  it('resolves user-friendly aliases case-insensitively and falls back cleanly on unknown names', () => {
    expect(resolveMaterialSpec('aluminum')?.id).toBe('al6061');
    expect(resolveMaterialSpec('ALUMINIUM')?.id).toBe('al6061');
    expect(resolveMaterialSpec('6061')?.id).toBe('al6061');
    expect(resolveMaterialSpec('glass')?.id).toBe('acrylic');
    expect(resolveMaterialSpec('pmma')?.id).toBe('acrylic');
    expect(resolveMaterialSpec('clear')?.id).toBe('acrylic');
    expect(resolveMaterialSpec('stainless')?.id).toBe('steel304');
    expect(resolveMaterialSpec('ss304')?.id).toBe('steel304');
    expect(resolveMaterialSpec('cf')?.id).toBe('carbon');
    expect(resolveMaterialSpec('carbon fiber')?.id).toBe('carbon');
    expect(resolveMaterialSpec('titanium')?.id).toBe('ti64');
    expect(resolveMaterialSpec('bronze')?.id).toBe('brass');
    expect(resolveMaterialSpec('cu')?.id).toBe('copper');

    expect(resolveMaterialSpec('unobtainium')).toBeNull();
    expect(resolveMaterialSpec(undefined)).toBeNull();
    expect(resolveMaterialSpec(null)).toBeNull();
    expect(getMaterialSpec('unobtainium', 'al6061').id).toBe('al6061');
    expect(getMaterialSpec('stainless', 'pla').id).toBe('steel304');
  });
});

// ============================================================================
// 2. Mixed-Material DFM Mass, Cost & Mass-Weighted COM
// ============================================================================

describe('Mixed-Material DFM Mass, Cost & COM Weighting', () => {
  it('weights assembly center of mass by exact per-part mass (steel block pulls COM strongly away from PLA block)', () => {
    // Two identical 10×10×10 mm (1 cm³) blocks:
    //   pla_block centered at X = 5  -> mass = 1.24 g, cost = 1.24 * 0.025 = $0.031
    //   steel_bolt centered at X = 25 -> mass = 8.00 g, cost = 8.00 * 0.12  = $0.960
    // Geometric (volume-weighted) midpoint would be X = 15.0 mm.
    // Mass-weighted COM X = (1.24 * 5 + 8.0 * 25) / (1.24 + 8.0) = 206.2 / 9.24 ≈ 22.3160 mm!
    const plaBlock = makeBoxPart('p-pla', 'pla_block', [0, 0, 0], [10, 10, 10], 'pla');
    const steelBolt = makeBoxPart('p-steel', 'steel_bolt', [20, 0, 0], [30, 10, 10], 'steel304');

    const report = analyzeDfm([plaBlock, steelBolt], 'pla');

    expect(report.totalMassGrams).toBeCloseTo(1.24 + 8.0, 5);
    expect(report.estimatedCostUsd).toBeCloseTo(1.24 * 0.025 + 8.0 * 0.12, 6);

    const expectedComX = (1.24 * 5 + 8.0 * 25) / (1.24 + 8.0);
    expect(report.centerOfMass[0]).toBeGreaterThan(22);
    expect(report.centerOfMass[0]).toBeCloseTo(expectedComX, 4);
    expect(report.centerOfMass[1]).toBeCloseTo(5, 4);
    expect(report.centerOfMass[2]).toBeCloseTo(5, 4);

    expect(report.parts[0].materialId).toBe('pla');
    expect(report.parts[0].materialName).toBe('PLA Plastic');
    expect(report.parts[0].massGrams).toBeCloseTo(1.24, 5);

    expect(report.parts[1].materialId).toBe('steel304');
    expect(report.parts[1].materialName).toBe('304 Stainless Steel');
    expect(report.parts[1].massGrams).toBeCloseTo(8.0, 5);
  });

  it('resolves material aliases on parts and uses fallback material for unannotated parts', () => {
    // 1 cm³ each:
    //   plate: "aluminum" -> al6061 (2.7 g, $0.08/g)
    //   window: "glass" -> acrylic (1.18 g, $0.05/g)
    //   frame: undefined -> fallback "carbon" (1.55 g, $0.32/g)
    const plate = makeBoxPart('plate', 'plate', [0, 0, 0], [10, 10, 10], 'aluminum');
    const windowCover = makeBoxPart('win', 'window', [15, 0, 0], [25, 10, 10], 'glass');
    const frame = makeBoxPart('frame', 'frame', [30, 0, 0], [40, 10, 10]);

    const report = analyzeDfm([plate, windowCover, frame], 'carbon');

    expect(report.material.id).toBe('carbon');
    expect(report.parts[0].materialId).toBe('al6061');
    expect(report.parts[1].materialId).toBe('acrylic');
    expect(report.parts[2].materialId).toBe('carbon');
    expect(report.totalMassGrams).toBeCloseTo(2.7 + 1.18 + 1.55, 5);
    expect(report.estimatedCostUsd).toBeCloseTo(
      2.7 * 0.08 + 1.18 * 0.05 + 1.55 * 0.32,
      6,
    );
  });
});

// ============================================================================
// 3. Per-Part Material Override in Structural Stress (FEA)
// ============================================================================

describe('Per-Part Material Overrides in analyzeStructuralStress', () => {
  it('uses per-part yield strength and Young modulus overrides instead of fallback material', () => {
    const plaBeam = makeSubdividedBeam('b-pla', 'pla_arm', 80, 14, 10);
    const tiBeam = makeSubdividedBeam('b-ti', 'ti_arm', 80, 14, 10, 'ti64');

    const plaRun = analyzeStructuralStress([plaBeam], {
      materialId: 'pla',
      loadNewtons: 100,
      loadDirection: '-Z',
      fixedSupport: 'left',
    });
    const tiOverrideRun = analyzeStructuralStress([tiBeam], {
      materialId: 'pla', // Fallback is PLA, but part overrides to Ti-6Al-4V!
      loadNewtons: 100,
      loadDirection: '-Z',
      fixedSupport: 'left',
    });

    // Identical geometry => identical peak stress, but Ti-6Al-4V yield (880 MPa) is 17.6× PLA (50 MPa)
    expect(tiOverrideRun.peakStressMPa).toBeCloseTo(plaRun.peakStressMPa, 5);
    expect(tiOverrideRun.minSafetyFactor).toBeCloseTo(
      plaRun.minSafetyFactor * (880 / 50),
      4,
    );
    // Young's modulus ratio: E_ti / E_pla = 114 / 3.5 -> deflection is 3.5/114× smaller
    expect(tiOverrideRun.maxDeflectionMm).toBeCloseTo(
      plaRun.maxDeflectionMm * (3.5 / 114),
      5,
    );
    expect(tiOverrideRun.partSummaries[0].materialId).toBe('ti64');
    expect(tiOverrideRun.partSummaries[0].yieldStrengthMPa).toBe(880);
  });

  it('computes independent per-part safety factors and deflections in a mixed-material assembly', () => {
    const carbonArm = makeSubdividedBeam('arm-cf', 'carbon_arm', 80, 12, 10, 'cf');
    const acrylicCover = makeSubdividedBeam('cov-pmma', 'acrylic_cover', 80, 12, 10, 'glass');

    const report = analyzeStructuralStress([carbonArm, acrylicCover], {
      materialId: 'al6061',
      loadNewtons: 80,
      loadDirection: '-Z',
      fixedSupport: 'left',
    });

    expect(report.partSummaries).toHaveLength(2);
    const cfSummary = report.partSummaries.find((s) => s.partName === 'carbon_arm')!;
    const acSummary = report.partSummaries.find((s) => s.partName === 'acrylic_cover')!;

    expect(cfSummary.materialId).toBe('carbon');
    expect(acSummary.materialId).toBe('acrylic');
    // Carbon yield 600 MPa vs Acrylic 65 MPa
    expect(cfSummary.minSafetyFactor / acSummary.minSafetyFactor).toBeCloseTo(600 / 65, 4);
    // Carbon E=70 GPa vs Acrylic E=3.1 GPa
    expect(acSummary.maxDeflectionMm / cfSummary.maxDeflectionMm).toBeCloseTo(70 / 3.1, 4);
    // Assembly min safety factor is governed by the weakest link (acrylic)
    expect(report.minSafetyFactor).toBeCloseTo(acSummary.minSafetyFactor, 6);
    expect(report.maxDeflectionMm).toBeCloseTo(acSummary.maxDeflectionMm, 6);
  });
});

// ============================================================================
// 4. Hardware Unit Tests (`// @assert ...`) Parser, Evaluator & Appender
// ============================================================================

describe('parseHardwareAssertions (Syntax & Unit Normalization)', () => {
  it('parses labels, arguments, operators, booleans, and normalizes mass/length/volume/stress units', () => {
    const src = `
      // @assert mass < 50g
      // @ASSERT [Max drone mass] mass <= 0.12kg
      // @assert mass(bolt) <= 2oz
      // @assert mass(chassis) < 0.5lb
      // @assert bbox_x <= 2in
      // @assert width < 10cm
      // @assert height <= 0.25m
      // @assert clearance(gear_1, gear_2) >= 0.15mm
      // @assert volume <= 2500mm3
      // @assert volume(tank) <= 3.5cm3
      // @assert volume(cup) >= 4cc
      // @assert peak_stress < 0.25GPa
      // @assert peak_stress <= 180MPa
      // @assert fits_build_plate == true
      // @assert collisions == 0
      // regular comment that should be ignored
      // @assert malformed line without operator
    `;

    const parsed = parseHardwareAssertions(src);
    expect(parsed).toHaveLength(15);

    expect(parsed[0]).toMatchObject({
      line: 2,
      metric: 'mass',
      operator: '<',
      expectedValue: 50,
      expectedUnit: 'g',
    });
    expect(parsed[1]).toMatchObject({
      line: 3,
      label: 'Max drone mass',
      metric: 'mass',
      operator: '<=',
      expectedValue: 120,
      expectedUnit: 'g',
    });
    expect(parsed[2]).toMatchObject({
      metric: 'mass',
      metricArgs: ['bolt'],
      operator: '<=',
      expectedValue: 56.699,
      expectedUnit: 'g',
    });
    expect(parsed[3].expectedValue).toBeCloseTo(226.796, 3);
    expect(parsed[3].expectedUnit).toBe('g');

    // Length conversions to mm
    expect(parsed[4]).toMatchObject({ metric: 'bbox_x', expectedValue: 50.8, expectedUnit: 'mm' });
    expect(parsed[5]).toMatchObject({ metric: 'width', expectedValue: 100, expectedUnit: 'mm' });
    expect(parsed[6]).toMatchObject({ metric: 'height', expectedValue: 250, expectedUnit: 'mm' });
    expect(parsed[7]).toMatchObject({
      metric: 'clearance',
      metricArgs: ['gear_1', 'gear_2'],
      operator: '>=',
      expectedValue: 0.15,
      expectedUnit: 'mm',
    });

    // Volume conversions to cm3
    expect(parsed[8]).toMatchObject({ metric: 'volume', expectedValue: 2.5, expectedUnit: 'cm3' });
    expect(parsed[9]).toMatchObject({
      metric: 'volume',
      metricArgs: ['tank'],
      expectedValue: 3.5,
      expectedUnit: 'cm3',
    });
    expect(parsed[10]).toMatchObject({
      metric: 'volume',
      metricArgs: ['cup'],
      expectedValue: 4,
      expectedUnit: 'cm3',
    });

    // Stress conversions to MPa
    expect(parsed[11]).toMatchObject({
      metric: 'peak_stress',
      expectedValue: 250,
      expectedUnit: 'MPa',
    });
    expect(parsed[12]).toMatchObject({
      metric: 'peak_stress',
      expectedValue: 180,
      expectedUnit: 'MPa',
    });

    // Boolean & dimensionless count
    expect(parsed[13]).toMatchObject({
      metric: 'fits_build_plate',
      operator: '==',
      expectedValue: true,
    });
    expect(parsed[14]).toMatchObject({
      metric: 'collisions',
      operator: '==',
      expectedValue: 0,
    });
  });
});

describe('evaluateHardwareAssertions (All Hardware Metrics: Pass & Fail)', () => {
  it('evaluates mass, mass(part), volume, volume(part), bbox_x/y/z, width/depth/height, and part_count', () => {
    // gear_1: 20×10×10 = 2000 mm³ = 2 cm³ in al6061 (5.4 g)
    // gear_2: 10×10×10 = 1000 mm³ = 1 cm³ in steel304 (8.0 g), placed at X=[20.5..30.5]
    // Total assembly bbox: X=30.5, Y=10, Z=10; total mass = 13.4 g; total volume = 3 cm³
    const gear1 = makeBoxPart('g1', 'gear_1', [0, 0, 0], [20, 10, 10], 'al6061');
    const gear2 = makeBoxPart('g2', 'gear_2', [20.5, 0, 0], [30.5, 10, 10], 'steel304');
    const parts = [gear1, gear2];
    const dfmReport = analyzeDfm(parts, 'pla');

    const source = `
      // @assert [Total Weight] mass < 0.02kg
      // @assert mass(gear_1) <= 5.5g
      // @assert mass(gear_2) >= 7.5g
      // @assert volume == 3000mm3
      // @assert volume(gear_1) == 2cc
      // @assert bbox_x <= 2in
      // @assert width > 3cm
      // @assert bbox_y == 10mm
      // @assert depth <= 15mm
      // @assert bbox_z == 1cm
      // @assert height >= 10mm
      // @assert part_count == 2
      // @assert mass < 5g
      // @assert mass(nonexistent_part) < 10g
    `;

    const report = evaluateHardwareAssertions(source, { parts, dfmReport });

    expect(report.total).toBe(14);
    expect(report.passed).toBe(12);
    expect(report.failed).toBe(2);
    expect(report.allPassed).toBe(false);

    expect(report.results[0].label).toBe('Total Weight');
    expect(report.results[0].passed).toBe(true);
    expect(report.results[0].actualValue).toBeCloseTo(13.4, 4);

    // Passing checks
    for (let i = 0; i < 12; i++) {
      expect(report.results[i].passed).toBe(true);
    }

    // Failing checks
    expect(report.results[12].passed).toBe(false);
    expect(report.results[12].actualValue).toBeCloseTo(13.4, 4);
    expect(report.results[13].passed).toBe(false);
    expect(report.results[13].actualValue).toBeNull();
    expect(report.results[13].message).toContain('nonexistent_part');
  });

  it('evaluates collisions, min_clearance, and clearance(partA, partB) in both pass and fail scenarios', () => {
    const gear1 = makeBoxPart('g1', 'gear_1', [0, 0, 0], [10, 10, 10]);
    const gear2 = makeBoxPart('g2', 'gear_2', [10.4, 0, 0], [20.4, 10, 10]); // 0.4 mm gap from gear_1
    const housing = makeBoxPart('h1', 'housing', [22.0, 0, 0], [30, 10, 10]); // 1.6 mm gap from gear_2

    const parts = [gear1, gear2, housing];
    const clearanceReport = analyzeAssemblyClearance(parts);

    const passSrc = `
      // @assert collisions == 0
      // @assert min_clearance >= 0.35mm
      // @assert clearance(gear_1, gear_2) >= 0.35mm
      // @assert clearance(gear_2, gear_1) <= 0.45mm
      // @assert clearance(gear_2, housing) >= 1.5mm
    `;
    const passReport = evaluateHardwareAssertions(passSrc, { parts, clearanceReport });
    expect(passReport.allPassed).toBe(true);
    expect(passReport.passed).toBe(5);
    expect(passReport.results[2].actualValue).toBeCloseTo(0.4, 3);
    expect(passReport.results[4].actualValue).toBeCloseTo(1.6, 3);

    // Now test failing clearance + collision report
    const collidingReport: AssemblyClearanceReport = {
      pairCount: 1,
      collisionCount: 1,
      tightCount: 0,
      touchingCount: 0,
      pairs: [
        {
          partAId: 'g1',
          partAName: 'gear_1',
          partBId: 'g2',
          partBName: 'gear_2',
          status: 'collision',
          minDistanceMm: 0,
          intersectingPairs: 12,
          pointA: [10, 5, 5],
          pointB: [10, 5, 5],
        },
      ],
    };

    const failSrc = `
      // @assert collisions == 0
      // @assert min_clearance >= 0.15mm
      // @assert clearance(gear_1, gear_2) >= 0.15mm
      // @assert clearance(gear_1, unknown_part) >= 0.1mm
    `;
    const failReport = evaluateHardwareAssertions(failSrc, {
      parts: [gear1, gear2],
      clearanceReport: collidingReport,
    });
    expect(failReport.allPassed).toBe(false);
    expect(failReport.passed).toBe(0);
    expect(failReport.failed).toBe(4);
    expect(failReport.results[0].actualValue).toBe(1);
    expect(failReport.results[2].actualValue).toBe(0);
    expect(failReport.results[3].actualValue).toBeNull();
  });

  it('evaluates dfm_score, overhangs, and fits_build_plate across clean and oversized parts', () => {
    const cleanBox = makeBoxPart('ok', 'clean_box', [0, 0, 0], [40, 40, 20]);
    const cleanDfm = analyzeDfm([cleanBox], 'pla');

    const cleanSrc = `
      // @assert dfm_score >= 90
      // @assert overhangs == 0
      // @assert fits_build_plate == true
    `;
    const cleanRes = evaluateHardwareAssertions(cleanSrc, {
      parts: [cleanBox],
      dfmReport: cleanDfm,
    });
    expect(cleanRes.allPassed).toBe(true);
    expect(cleanRes.passed).toBe(3);

    // Oversized floating plate -> fails fits_build_plate, has overhang, lower dfm_score
    const hugeFloating = makeBoxPart('big', 'huge_plate', [0, 0, 12], [320, 40, 22]);
    const badDfm = analyzeDfm([hugeFloating], 'pla', { buildPlateZ: 0 });

    const failSrc = `
      // @assert dfm_score >= 90
      // @assert overhangs == 0
      // @assert fits_build_plate == true
      // @assert fits_build_plate == false
    `;
    const badRes = evaluateHardwareAssertions(failSrc, {
      parts: [hugeFloating],
      dfmReport: badDfm,
    });
    expect(badRes.results[0].passed).toBe(false);
    expect(badRes.results[1].passed).toBe(false);
    expect(badRes.results[1].actualValue).toBeGreaterThan(0);
    expect(badRes.results[2].passed).toBe(false);
    expect(badRes.results[3].passed).toBe(true);
    expect(badRes.passed).toBe(1);
    expect(badRes.failed).toBe(3);
  });

  it('evaluates safety_factor, peak_stress (MPa & GPa), and max_deflection against live FEA reports', () => {
    const alBeam = makeSubdividedBeam('beam', 'al_beam', 80, 16, 12, 'al6061');
    const stressReport = analyzeStructuralStress([alBeam], {
      materialId: 'al6061',
      loadNewtons: 100,
      loadDirection: '-Z',
      fixedSupport: 'left',
    });

    const src = `
      // @assert safety_factor >= 2x
      // @assert peak_stress < 0.2GPa
      // @assert peak_stress > 1MPa
      // @assert max_deflection < 1mm
      // @assert safety_factor >= 100
    `;

    const evalRes = evaluateHardwareAssertions(src, {
      parts: [alBeam],
      stressReport,
    });

    expect(evalRes.total).toBe(5);
    expect(evalRes.results[0].passed).toBe(true);
    expect(evalRes.results[1].passed).toBe(true);
    expect(evalRes.results[2].passed).toBe(true);
    expect(evalRes.results[3].passed).toBe(true);
    expect(evalRes.results[4].passed).toBe(false);
    expect(evalRes.passed).toBe(4);
    expect(evalRes.failed).toBe(1);

    // Graceful handling when stressReport is null
    const noStressRes = evaluateHardwareAssertions('// @assert safety_factor >= 2', {
      parts: [alBeam],
      stressReport: null,
    });
    expect(noStressRes.allPassed).toBe(false);
    expect(noStressRes.results[0].actualValue).toBeNull();
    expect(noStressRes.results[0].message).toContain('FEA stress report');
  });

  it('lazily evaluates DFM metrics even when dfmReport is omitted and handles empty sources cleanly', () => {
    const cube = makeBoxPart('c1', 'cube', [0, 0, 0], [10, 10, 10], 'copper');
    const res = evaluateHardwareAssertions('// @assert mass >= 8g\n// @assert collisions == 0', {
      parts: [cube],
    });
    expect(res.allPassed).toBe(true);
    expect(res.results[0].actualValue).toBeCloseTo(8.96, 4);
    expect(res.results[1].actualValue).toBe(0);

    const emptyRes = evaluateHardwareAssertions('param w = 40mm\nbox(w, w, 10)', {
      parts: [cube],
    });
    expect(emptyRes.total).toBe(0);
    expect(emptyRes.passed).toBe(0);
    expect(emptyRes.failed).toBe(0);
    expect(emptyRes.allPassed).toBe(true);
  });

  it('supports shorthand boolean fits_build_plate, != operator, and rejects invalid/unknown metrics cleanly', () => {
    const cube = makeBoxPart('c1', 'cube', [0, 0, 0], [10, 10, 10], 'brass');
    const src = `
      // @assert fits_build_plate
      // @assert part_count != 0
      // @assert fits_build_plate != false
      // @assert fits_build_plate > true
      // @assert nonexistent_metric < 10
    `;
    const res = evaluateHardwareAssertions(src, { parts: [cube] });

    expect(res.total).toBe(5);
    expect(res.results[0].passed).toBe(true);
    expect(res.results[1].passed).toBe(true);
    expect(res.results[2].passed).toBe(true);
    expect(res.results[3].passed).toBe(false);
    expect(res.results[3].message).toContain('boolean');
    expect(res.results[4].passed).toBe(false);
    expect(res.results[4].actualValue).toBeNull();
    expect(res.results[4].message).toContain('Unknown hardware metric');
  });

  it('computes accurate mass and cost across brass, copper, carbon, and acrylic parts in one assembly', () => {
    // 1 cm³ each
    const brassPart = makeBoxPart('m1', 'bushing', [0, 0, 0], [10, 10, 10], 'brass');
    const copperPart = makeBoxPart('m2', 'busbar', [15, 0, 0], [25, 10, 10], 'copper');
    const carbonPart = makeBoxPart('m3', 'spar', [30, 0, 0], [40, 10, 10], 'carbon');
    const acrylicPart = makeBoxPart('m4', 'lens', [45, 0, 0], [55, 10, 10], 'acrylic');

    const dfm = analyzeDfm([brassPart, copperPart, carbonPart, acrylicPart], 'pla');
    expect(dfm.totalMassGrams).toBeCloseTo(8.49 + 8.96 + 1.55 + 1.18, 5);
    expect(dfm.parts.map((p) => p.materialId)).toEqual(['brass', 'copper', 'carbon', 'acrylic']);

    const check = evaluateHardwareAssertions(
      [
        '// @assert mass(bushing) == 8.49g',
        '// @assert mass(busbar) == 8.96g',
        '// @assert mass(spar) == 1.55g',
        '// @assert mass(lens) == 1.18g',
        '// @assert mass <= 0.021kg',
      ].join('\n'),
      { parts: [brassPart, copperPart, carbonPart, acrylicPart], dfmReport: dfm },
    );
    expect(check.allPassed).toBe(true);
    expect(check.passed).toBe(5);
  });

  it('handles clearance() with missing arguments or missing clearanceReport gracefully', () => {
    const a = makeBoxPart('a', 'part_a', [0, 0, 0], [10, 10, 10]);
    const b = makeBoxPart('b', 'part_b', [20, 0, 0], [30, 10, 10]);
    const src = `
      // @assert clearance(part_a) >= 1mm
      // @assert clearance(part_a, part_b) >= 1mm
      // @assert min_clearance >= 1mm
      // @assert collisions == 0
    `;
    const res = evaluateHardwareAssertions(src, { parts: [a, b], clearanceReport: null });
    expect(res.total).toBe(4);
    expect(res.failed).toBe(4);
    expect(res.results[0].message).toContain('requires two part names');
    expect(res.results[1].message).toContain('clearance report');
    expect(res.results[2].message).toContain('clearance report');
    expect(res.results[3].message).toContain('clearance report');
  });
});

describe('appendHardwareAssertion (Clean Header Insertion)', () => {
  it('handles empty source and blank rule lines safely', () => {
    expect(appendHardwareAssertion('', 'mass < 50g')).toBe('// @assert mass < 50g\n');
    expect(appendHardwareAssertion('box(10, 10, 10)', '   ')).toBe('box(10, 10, 10)');
  });
  it('inserts at the top when no header comments exist', () => {
    const src = 'param w = 40mm\nbox(w, w, 10)\n';
    const next = appendHardwareAssertion(src, 'mass < 100g');
    expect(next).toBe('// @assert mass < 100g\nparam w = 40mm\nbox(w, w, 10)\n');
  });

  it('inserts directly after existing // @config annotations', () => {
    const src = [
      '// Drone Bracket',
      '// @config Light: wall = 2mm',
      '// @config Heavy: wall = 4mm',
      'param wall = 2mm',
    ].join('\n');

    const next = appendHardwareAssertion(src, 'fits_build_plate == true');
    expect(next.split('\n')).toEqual([
      '// Drone Bracket',
      '// @config Light: wall = 2mm',
      '// @config Heavy: wall = 4mm',
      '// @assert fits_build_plate == true',
      'param wall = 2mm',
    ]);
  });

  it('groups consecutive // @assert lines directly after existing assertions and preserves CRLF', () => {
    const src = [
      '// Gearbox',
      '// @config Fast: teeth = 16',
      '// @assert mass < 100g',
      'param teeth = 16',
    ].join('\r\n');

    const next = appendHardwareAssertion(src, '// @assert collisions == 0');
    expect(next).toBe(
      [
        '// Gearbox',
        '// @config Fast: teeth = 16',
        '// @assert mass < 100g',
        '// @assert collisions == 0',
        'param teeth = 16',
      ].join('\r\n'),
    );
  });

  it('inserts directly after leading header comments when no @config or @assert exists', () => {
    const src = [
      '// Thermal Heatsink',
      '// Machined in C110 Copper',
      '',
      'param fins = 8',
    ].join('\n');

    const next = appendHardwareAssertion(src, 'safety_factor >= 2');
    expect(next.split('\n')).toEqual([
      '// Thermal Heatsink',
      '// Machined in C110 Copper',
      '// @assert safety_factor >= 2',
      '',
      'param fins = 8',
    ]);
  });
});
