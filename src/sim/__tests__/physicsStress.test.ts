import { describe, expect, it } from 'vitest';
import {
  MATERIAL_MECHANICAL_PROPS,
  analyzeStructuralStress,
  mapStressToRgb,
  type StressAnalysisOptions,
} from '../../analysis/stress';
import type { TessellatedPart } from '../../kernel/types';
import {
  DEFAULT_PHYSICS_CONFIG,
  computeStabilityReport,
  createPhysicsWorld,
  getPhysicsMotionTransforms,
  isPhysicsWorldSettled,
  stepPhysicsWorld,
} from '../physics';

/**
 * Generates an exact closed outward-wound triangulated box mesh (12 triangles, 8 vertices)
 * spanning [minX..maxX] x [minY..maxY] x [minZ..maxZ].
 */
function makeClosedBoxMesh(
  min: [number, number, number],
  max: [number, number, number],
): { positions: number[]; indices: number[] } {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  const positions = [
    x0, y0, z0, // 0
    x1, y0, z0, // 1
    x1, y1, z0, // 2
    x0, y1, z0, // 3
    x0, y0, z1, // 4
    x1, y0, z1, // 5
    x1, y1, z1, // 6
    x0, y1, z1, // 7
  ];
  // Outward CCW winding
  const indices = [
    // Bottom (-Z)
    0, 2, 1, 0, 3, 2,
    // Top (+Z)
    4, 5, 6, 4, 6, 7,
    // Front (-Y)
    0, 1, 5, 0, 5, 4,
    // Back (+Y)
    3, 7, 6, 3, 6, 2,
    // Left (-X)
    0, 4, 7, 0, 7, 3,
    // Right (+X)
    1, 2, 6, 1, 6, 5,
  ];
  return { positions, indices };
}

/**
 * Builds a realistic TessellatedPart from one or more closed sub-boxes (merged mesh),
 * so computeMeshMassProperties computes exact volume & COM via divergence theorem.
 */
function makeCompositeBoxPart(
  name: string,
  boxes: Array<{ min: [number, number, number]; max: [number, number, number] }>,
  color = '#4f8ef7',
): TessellatedPart {
  const allPos: number[] = [];
  const allIdx: number[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let totalVol = 0;
  let totalArea = 0;

  for (const box of boxes) {
    const baseVert = allPos.length / 3;
    const { positions, indices } = makeClosedBoxMesh(box.min, box.max);
    allPos.push(...positions);
    for (const idx of indices) allIdx.push(baseVert + idx);

    minX = Math.min(minX, box.min[0]);
    minY = Math.min(minY, box.min[1]);
    minZ = Math.min(minZ, box.min[2]);
    maxX = Math.max(maxX, box.max[0]);
    maxY = Math.max(maxY, box.max[1]);
    maxZ = Math.max(maxZ, box.max[2]);

    const dx = box.max[0] - box.min[0];
    const dy = box.max[1] - box.min[1];
    const dz = box.max[2] - box.min[2];
    totalVol += dx * dy * dz;
    totalArea += 2 * (dx * dy + dy * dz + dx * dz);
  }

  return {
    id: `part-${name}`,
    name,
    color,
    opacity: 1,
    positions: new Float32Array(allPos),
    normals: new Float32Array(allPos.length),
    indices: new Uint32Array(allIdx),
    triangleFaceIds: new Int32Array(allIdx.length / 3),
    faces: [],
    edges: [],
    bbox: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
      size: [maxX - minX, maxY - minY, maxZ - minZ],
    },
    volumeMm3: totalVol,
    surfaceAreaMm2: totalArea,
  };
}

/**
 * Generates a finely subdivided rectangular cantilever beam along X with optional
 * central notch (reduced height in middle slices) for FEA stress-gradient testing.
 */
function makeSubdividedBeamPart(
  name: string,
  lengthX: number,
  widthY: number,
  heightZ: number,
  segments = 20,
  notchDepthZ = 0,
): TessellatedPart {
  const boxes: Array<{ min: [number, number, number]; max: [number, number, number] }> = [];
  const dx = lengthX / segments;

  for (let i = 0; i < segments; i++) {
    const x0 = i * dx;
    const x1 = (i + 1) * dx;
    const isNotched =
      notchDepthZ > 0 && i >= Math.floor(segments * 0.4) && i <= Math.floor(segments * 0.55);
    const h = isNotched ? Math.max(1, heightZ - notchDepthZ) : heightZ;
    boxes.push({
      min: [x0, -widthY * 0.5, -h * 0.5],
      max: [x1, widthY * 0.5, h * 0.5],
    });
  }

  return makeCompositeBoxPart(name, boxes);
}

// ---------------------------------------------------------------------------
// 1. Stability Report Tests
// ---------------------------------------------------------------------------

describe('computeStabilityReport', () => {
  it('classifies a wide flat plate as stable with large COM margin and high maxSafeTiltDeg', () => {
    const plate = makeCompositeBoxPart('wide_plate', [
      { min: [-50, -50, 0], max: [50, 50, 8] },
    ]);

    const report = computeStabilityReport([plate], 'pla');

    expect(report.status).toBe('stable');
    expect(report.comMm[0]).toBeCloseTo(0, 4);
    expect(report.comMm[1]).toBeCloseTo(0, 4);
    expect(report.comMm[2]).toBeCloseTo(4, 4);
    expect(report.marginMm).toBeCloseTo(50, 3);
    // atan2(50, 4) ≈ 85.4°
    expect(report.maxSafeTiltDeg).toBeGreaterThan(80);
    expect(report.supportVertexCount).toBeGreaterThanOrEqual(4);
    expect(report.summary.length).toBeGreaterThan(10);
  });

  it('classifies a tall narrow tower as unstable and a medium-aspect column as marginal', () => {
    // 10x10x100 tower -> margin 5mm, COM height 50mm -> atan2(5, 50) = 5.71° (< 10° -> unstable)
    const tallTower = makeCompositeBoxPart('tall_tower', [
      { min: [-5, -5, 0], max: [5, 5, 100] },
    ]);
    const tallReport = computeStabilityReport([tallTower], 'al6061');
    expect(tallReport.status).toBe('unstable');
    expect(tallReport.marginMm).toBeCloseTo(5, 3);
    expect(tallReport.maxSafeTiltDeg).toBeLessThan(10);

    // 20x20x60 column -> margin 10mm, COM height 30mm -> atan2(10, 30) = 18.43° (10..25° -> marginal)
    const medColumn = makeCompositeBoxPart('medium_column', [
      { min: [-10, -10, 0], max: [10, 10, 60] },
    ]);
    const medReport = computeStabilityReport([medColumn], 'al6061');
    expect(medReport.status).toBe('marginal');
    expect(medReport.maxSafeTiltDeg).toBeGreaterThanOrEqual(10);
    expect(medReport.maxSafeTiltDeg).toBeLessThan(25);
  });

  it('detects negative overhanging margin and unstable status for a top-heavy offset L-shape', () => {
    // Small base foot [0..16] x [0..16] x [0..6] supporting a heavy cantilevered top [0..80] x [0..16] x [6..26]
    const lShape = makeCompositeBoxPart('overhang_L', [
      { min: [0, 0, 0], max: [16, 16, 6] },
      { min: [0, 0, 6], max: [80, 16, 26] },
    ]);

    const report = computeStabilityReport([lShape], 'steel304');

    expect(report.comMm[0]).toBeGreaterThan(30); // Well beyond x=16 foot edge
    expect(report.marginMm).toBeLessThan(0);
    expect(report.maxSafeTiltDeg).toBe(0);
    expect(report.status).toBe('unstable');
  });

  it('handles empty part arrays and bbox-only mock parts gracefully without NaN', () => {
    const empty = computeStabilityReport([]);
    expect(empty.status).toBe('stable');
    expect(empty.supportVertexCount).toBe(0);

    const bboxOnly: TessellatedPart = {
      id: 'mock',
      name: 'mock',
      color: '#fff',
      opacity: 1,
      positions: new Float32Array(0),
      normals: new Float32Array(0),
      indices: new Uint32Array(0),
      triangleFaceIds: new Int32Array(0),
      faces: [],
      edges: [],
      bbox: { min: [-20, -20, 0], max: [20, 20, 10], size: [40, 40, 10] },
      volumeMm3: 40 * 40 * 10,
      surfaceAreaMm2: 4000,
    };
    const r = computeStabilityReport([bboxOnly]);
    expect(Number.isFinite(r.marginMm)).toBe(true);
    expect(Number.isFinite(r.maxSafeTiltDeg)).toBe(true);
    expect(r.status).toBe('stable');
    expect(r.marginMm).toBeCloseTo(20, 3);
  });
});

// ---------------------------------------------------------------------------
// 2. Rigid-Body Drop, Bounce, Tilt & Multi-Part Collision Tests
// ---------------------------------------------------------------------------

describe('Rigid-Body Physics Engine', () => {
  it('drops a part from 30mm, hits Z=0 without tunneling, bounces, and settles cleanly with zero NaN', () => {
    const block = makeCompositeBoxPart('drop_block', [
      { min: [-15, -15, 0], max: [15, 15, 12] },
    ]);

    const world = createPhysicsWorld([block], 'pla', {
      dropHeightMm: 30,
      restitution: 0.45,
      friction: 0.55,
      floorTiltDegX: 0,
      floorTiltDegY: 0,
    });

    const body = world.bodies[0];
    // Starts lifted 30mm above floor (resting COM Z = 6 -> starts at 36)
    expect(body.position[2]).toBeCloseTo(36, 4);
    expect(body.worldAabbMin[2]).toBeCloseTo(30, 4);
    expect(isPhysicsWorldSettled(world)).toBe(false);

    let minObservedZ = Infinity;
    let sawDownwardBeforeImpact = false;
    let sawUpwardBounce = false;

    for (let frame = 0; frame < 240; frame++) {
      stepPhysicsWorld(world, 1 / 60);

      for (let a = 0; a < 3; a++) {
        expect(Number.isFinite(body.position[a])).toBe(true);
        expect(Number.isFinite(body.velocity[a])).toBe(true);
        expect(Number.isFinite(body.angularVelocity[a])).toBe(true);
      }
      for (let q = 0; q < 4; q++) {
        expect(Number.isFinite(body.quaternion[q])).toBe(true);
      }

      if (body.worldAabbMin[2] < minObservedZ) {
        minObservedZ = body.worldAabbMin[2];
      }
      if (body.velocity[2] < -100) {
        sawDownwardBeforeImpact = true;
      }
      if (sawDownwardBeforeImpact && body.velocity[2] > 50) {
        sawUpwardBounce = true;
      }
    }

    // Never tunnels below Z = 0 floor
    expect(minObservedZ).toBeGreaterThanOrEqual(-1.0);
    // Actually fell and bounced
    expect(sawDownwardBeforeImpact).toBe(true);
    expect(sawUpwardBounce).toBe(true);
    // Settles cleanly on floor near Z = 0
    expect(body.worldAabbMin[2]).toBeGreaterThanOrEqual(-0.2);
    expect(body.worldAabbMin[2]).toBeLessThan(0.5);
    expect(isPhysicsWorldSettled(world)).toBe(true);
  });

  it('lifts parts with negative resting minZ so lowest vertex begins at Z = dropHeightMm', () => {
    const centered = makeCompositeBoxPart('centered_cube', [
      { min: [-10, -10, -10], max: [10, 10, 10] },
    ]);
    const world = createPhysicsWorld([centered], 'al6061', { dropHeightMm: 25 });
    expect(world.bodies[0].worldAabbMin[2]).toBeCloseTo(25, 3);
    expect(world.bodies[0].position[2]).toBeCloseTo(35, 3);
  });

  it('causes noticeable lateral sliding/tilting on a 35-degree tilted floor vs flat floor', () => {
    const block = makeCompositeBoxPart('slide_block', [
      { min: [-10, -10, 0], max: [10, 10, 20] },
    ]);

    const flatWorld = createPhysicsWorld([block], 'pla', {
      dropHeightMm: 10,
      floorTiltDegX: 0,
      friction: 0.45,
    });
    const tiltedWorld = createPhysicsWorld([block], 'pla', {
      dropHeightMm: 10,
      floorTiltDegX: 35,
      friction: 0.45,
    });

    for (let i = 0; i < 90; i++) {
      stepPhysicsWorld(flatWorld, 1 / 60);
      stepPhysicsWorld(tiltedWorld, 1 / 60);
    }

    const flatPos = flatWorld.bodies[0].position;
    const tiltedPos = tiltedWorld.bodies[0].position;

    const flatLateral = Math.hypot(flatPos[0], flatPos[1]);
    const tiltedLateral = Math.hypot(tiltedPos[0], tiltedPos[1]);

    expect(flatLateral).toBeLessThan(1.0);
    expect(tiltedLateral).toBeGreaterThan(20.0);
    expect(tiltedWorld.bodies[0].worldAabbMin[2]).toBeGreaterThanOrEqual(-1.0);
  });

  it('authentically torques and tips over an unbalanced overhanging L-bracket upon landing', () => {
    // Tall narrow stem [0..12] x [-8..8] x [0..28] with heavy cantilevered top [0..52] x [-8..8] x [28..42]
    // Physical tipping stop angle when arm corner (52, 28) reaches floor around foot edge (12, 0) is atan2(28, 40) ≈ 35°
    const lBracket = makeCompositeBoxPart('tip_L', [
      { min: [0, -8, 0], max: [12, 8, 28] },
      { min: [0, -8, 28], max: [52, 8, 42] },
    ]);

    const world = createPhysicsWorld([lBracket], 'pla', {
      dropHeightMm: 8,
      restitution: 0.2,
      friction: 0.6,
      floorTiltDegX: 0,
    });

    for (let i = 0; i < 180; i++) {
      stepPhysicsWorld(world, 1 / 60);
    }

    const transforms = getPhysicsMotionTransforms(world);
    const tf = transforms.tip_L;
    expect(tf).toBeDefined();
    // Overhanging part must tip all the way onto its cantilevered arm (~35 deg)
    const tiltDeg = (tf.rotationAngleRad * 180) / Math.PI;
    expect(tiltDeg).toBeGreaterThan(25);
    expect(tiltDeg).toBeLessThan(45);
    expect(world.bodies[0].worldAabbMin[2]).toBeGreaterThanOrEqual(-1.0);
  });

  it('keeps two vertically stacked parts colliding and separated instead of merging', () => {
    const bottomBlock = makeCompositeBoxPart('bottom_block', [
      { min: [-20, -20, 0], max: [20, 20, 12] },
    ]);
    const topBlock = makeCompositeBoxPart('top_block', [
      { min: [-12, -12, 16], max: [12, 12, 28] },
    ]);

    const world = createPhysicsWorld([bottomBlock, topBlock], 'al6061', {
      dropHeightMm: 20,
      restitution: 0.25,
      friction: 0.6,
    });

    for (let i = 0; i < 180; i++) {
      stepPhysicsWorld(world, 1 / 60);
    }

    const bBot = world.bodies[0];
    const bTop = world.bodies[1];

    // Bottom block sits on floor
    expect(bBot.worldAabbMin[2]).toBeGreaterThanOrEqual(-0.5);
    expect(bBot.worldAabbMin[2]).toBeLessThan(1.0);
    // Top block stays stacked ON TOP of bottom block (not passing through it)
    expect(bTop.worldAabbMin[2]).toBeGreaterThanOrEqual(bBot.worldAabbMax[2] - 0.5);
    expect(bTop.position[2]).toBeGreaterThan(bBot.position[2] + 10);
  });

  it('produces valid finite PartMotionTransform entries for every part via getPhysicsMotionTransforms', () => {
    const partA = makeCompositeBoxPart('part_a', [
      { min: [-10, -10, 0], max: [10, 10, 10] },
    ]);
    const partB = makeCompositeBoxPart('part_b', [
      { min: [30, -10, 0], max: [50, 10, 15] },
    ]);

    const world = createPhysicsWorld([partA, partB], 'pla', DEFAULT_PHYSICS_CONFIG);
    for (let i = 0; i < 45; i++) {
      stepPhysicsWorld(world, 1 / 60);
    }

    const transforms = getPhysicsMotionTransforms(world);
    expect(Object.keys(transforms).sort()).toEqual(['part_a', 'part_b']);

    for (const name of ['part_a', 'part_b']) {
      const tf = transforms[name];
      expect(tf.partName).toBe(name);
      expect(tf.translation.every((v) => Number.isFinite(v))).toBe(true);
      expect(tf.pivot.every((v) => Number.isFinite(v))).toBe(true);
      expect(tf.rotationAxis.every((v) => Number.isFinite(v))).toBe(true);
      expect(Number.isFinite(tf.rotationAngleRad)).toBe(true);
      expect(tf.rotationAngleRad).toBeGreaterThanOrEqual(0);
      expect(tf.rotationAngleRad).toBeLessThanOrEqual(Math.PI + 1e-6);

      const axisLen = Math.hypot(...tf.rotationAxis);
      expect(axisLen).toBeCloseTo(1, 5);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Structural Load & FEA Stress Heatmap Tests
// ---------------------------------------------------------------------------

describe('Structural Stress & FEA Heatmap (analyzeStructuralStress)', () => {
  it('maps normalized stress [0..1] smoothly across the FEA color ramp and clamps invalid inputs', () => {
    const blue = mapStressToRgb(0);
    const cyan = mapStressToRgb(0.25);
    const green = mapStressToRgb(0.5);
    const yellow = mapStressToRgb(0.75);
    const red = mapStressToRgb(1.0);

    // Blue dominates at 0, green dominates at 0.5, red dominates at 1.0
    expect(blue[2]).toBeGreaterThan(blue[0]);
    expect(cyan[1]).toBeGreaterThan(0.5);
    expect(cyan[2]).toBeGreaterThan(0.5);
    expect(green[1]).toBeGreaterThan(green[0]);
    expect(yellow[0]).toBeGreaterThan(0.8);
    expect(yellow[1]).toBeGreaterThan(0.6);
    expect(red[0]).toBeGreaterThan(0.8);
    expect(red[0]).toBeGreaterThan(red[2]);

    // Out-of-bounds and NaN values clamp safely to [0, 1]
    for (const sample of [-5, -0.1, 0, 0.33, 1.5, NaN, Infinity]) {
      const rgb = mapStressToRgb(sample);
      for (const ch of rgb) {
        expect(Number.isFinite(ch)).toBe(true);
        expect(ch).toBeGreaterThanOrEqual(0);
        expect(ch).toBeLessThanOrEqual(1);
      }
    }
  });

  it('scales peak stress and deflection strictly linearly with loadNewtons (doubling load halves safety factor)', () => {
    const beam = makeSubdividedBeamPart('cantilever', 100, 16, 12, 20);
    const baseOpts: StressAnalysisOptions = {
      materialId: 'al6061',
      loadNewtons: 50,
      loadDirection: '-Z',
      fixedSupport: 'left',
    };

    const r1 = analyzeStructuralStress([beam], baseOpts);
    const r2 = analyzeStructuralStress([beam], { ...baseOpts, loadNewtons: 100 });

    expect(r1.peakStressMPa).toBeGreaterThan(0);
    expect(r2.peakStressMPa).toBeCloseTo(r1.peakStressMPa * 2, 6);
    expect(r2.minSafetyFactor).toBeCloseTo(r1.minSafetyFactor * 0.5, 6);
    expect(r2.maxDeflectionMm).toBeCloseTo(r1.maxDeflectionMm * 2, 6);
  });

  it('ranks material safety factors accurately (ti64 > al6061 > pla) and classifies safe/caution/failure verdicts', () => {
    const beam = makeSubdividedBeamPart('bracket_beam', 80, 14, 10, 16);
    const common = { loadNewtons: 100, loadDirection: '-Z' as const, fixedSupport: 'left' as const };

    const plaReport = analyzeStructuralStress([beam], { ...common, materialId: 'pla' });
    const alReport = analyzeStructuralStress([beam], { ...common, materialId: 'al6061' });
    const tiReport = analyzeStructuralStress([beam], { ...common, materialId: 'ti64' });

    expect(MATERIAL_MECHANICAL_PROPS.ti64.yieldStrengthMPa).toBe(880);
    expect(MATERIAL_MECHANICAL_PROPS.al6061.yieldStrengthMPa).toBe(276);
    expect(MATERIAL_MECHANICAL_PROPS.pla.yieldStrengthMPa).toBe(50);

    // Same geometry & load -> identical stress, safety factor strictly ordered by yield strength
    expect(tiReport.minSafetyFactor).toBeGreaterThan(alReport.minSafetyFactor);
    expect(alReport.minSafetyFactor).toBeGreaterThan(plaReport.minSafetyFactor);

    // Deflection inversely proportional to Young's modulus (Al 68.9 GPa < Ti 114 GPa -> Ti deflects less)
    expect(tiReport.maxDeflectionMm).toBeLessThan(alReport.maxDeflectionMm);
    expect(alReport.maxDeflectionMm).toBeLessThan(plaReport.maxDeflectionMm);

    // Verify verdict thresholds using targeted loads on PLA
    const unitStress = plaReport.peakStressMPa / 100;
    const safeLoad = (50 / 3.0) / unitStress; // SF = 3.0 -> safe
    const cautionLoad = (50 / 1.5) / unitStress; // SF = 1.5 -> caution
    const failLoad = (50 / 0.8) / unitStress; // SF = 0.8 -> failure

    expect(
      analyzeStructuralStress([beam], { ...common, materialId: 'pla', loadNewtons: safeLoad }).verdict,
    ).toBe('safe');
    expect(
      analyzeStructuralStress([beam], { ...common, materialId: 'pla', loadNewtons: cautionLoad }).verdict,
    ).toBe('caution');
    expect(
      analyzeStructuralStress([beam], { ...common, materialId: 'pla', loadNewtons: failLoad }).verdict,
    ).toBe('failure');
  });

  it('concentrates cantilever bending stress near the fixed root rather than at the free tip', () => {
    const beam = makeSubdividedBeamPart('cantilever_grad', 100, 12, 12, 20);
    const report = analyzeStructuralStress([beam], {
      materialId: 'pla',
      loadNewtons: 60,
      loadDirection: '-Z',
      fixedSupport: 'left',
    });

    const colors = report.vertexColors.cantilever_grad;
    expect(colors).toBeDefined();
    expect(colors.length).toBe(beam.positions.length);

    // Compare average "heat" (R - B channel) on outer fibers near fixed root (x <= 10) vs free tip (x >= 90)
    let rootHeatSum = 0;
    let rootCount = 0;
    let tipHeatSum = 0;
    let tipCount = 0;

    const vertCount = beam.positions.length / 3;
    for (let i = 0; i < vertCount; i++) {
      const x = beam.positions[i * 3];
      const z = beam.positions[i * 3 + 2];
      const r = colors[i * 3];
      const b = colors[i * 3 + 2];
      const heat = r - b;

      if (Math.abs(z) >= 5.5) {
        if (x <= 10) {
          rootHeatSum += heat;
          rootCount++;
        } else if (x >= 90) {
          tipHeatSum += heat;
          tipCount++;
        }
      }
    }

    expect(rootCount).toBeGreaterThan(0);
    expect(tipCount).toBeGreaterThan(0);
    expect(rootHeatSum / rootCount).toBeGreaterThan(tipHeatSum / tipCount + 0.5);
  });

  it('generates exact-length [0..1] RGB vertexColors for all parts across bottom, left, and back supports', () => {
    const base = makeCompositeBoxPart('base_plate', [
      { min: [-25, -25, 0], max: [25, 25, 10] },
    ]);
    const arm = makeSubdividedBeamPart('arm', 60, 10, 10, 10);

    for (const fixedSupport of ['bottom', 'left', 'back'] as const) {
      for (const loadDirection of ['-Z', '+X', '+Y'] as const) {
        const report = analyzeStructuralStress([base, arm], {
          materialId: 'steel304',
          loadNewtons: 120,
          loadDirection,
          fixedSupport,
        });

        expect(report.partSummaries).toHaveLength(2);
        expect(Number.isFinite(report.peakStressMPa)).toBe(true);
        expect(Number.isFinite(report.minSafetyFactor)).toBe(true);
        expect(Number.isFinite(report.maxDeflectionMm)).toBe(true);

        for (const p of [base, arm]) {
          const vc = report.vertexColors[p.name];
          expect(vc).toBeInstanceOf(Float32Array);
          expect(vc.length).toBe(p.positions.length);
          for (let i = 0; i < vc.length; i++) {
            expect(Number.isFinite(vc[i])).toBe(true);
            expect(vc[i]).toBeGreaterThanOrEqual(0);
            expect(vc[i]).toBeLessThanOrEqual(1);
          }
        }
      }
    }
  });

  it('detects elevated stress concentration on a notched beam and handles empty parts safely', () => {
    const smoothBeam = makeSubdividedBeamPart('smooth', 100, 14, 14, 20, 0);
    const notchedBeam = makeSubdividedBeamPart('notched', 100, 14, 14, 20, 7);

    const opts: StressAnalysisOptions = {
      materialId: 'al6061',
      loadNewtons: 80,
      loadDirection: '-Z',
      fixedSupport: 'left',
    };

    const smoothRep = analyzeStructuralStress([smoothBeam], opts);
    const notchedRep = analyzeStructuralStress([notchedBeam], opts);

    expect(notchedRep.peakStressMPa).toBeGreaterThan(smoothRep.peakStressMPa);
    expect(notchedRep.maxDeflectionMm).toBeGreaterThan(smoothRep.maxDeflectionMm);

    const emptyRep = analyzeStructuralStress([], opts);
    expect(emptyRep.peakStressMPa).toBe(0);
    expect(emptyRep.verdict).toBe('safe');
    expect(emptyRep.partSummaries).toEqual([]);
    expect(emptyRep.vertexColors).toEqual({});
  });
});
