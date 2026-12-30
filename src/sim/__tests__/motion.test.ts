import { describe, expect, it } from 'vitest';
import { CAD_PRESETS } from '../../examples/presets';
import type { TessellatedPart } from '../../kernel/types';
import {
  autoDetectMechanism,
  evaluateMotionFrame,
  evaluateMotionTrack,
  getPartBBoxCenter,
  summarizeGearTrain,
  type MotionTrack,
} from '../motion';

/**
 * Builds a minimal mock TessellatedPart with exact bounding box coordinates.
 */
function makeMockPart(
  name: string,
  min: [number, number, number],
  max: [number, number, number],
  color = '#4f8ef7',
): TessellatedPart {
  return {
    id: `part-${name}`,
    name,
    color,
    opacity: 1,
    positions: new Float32Array(0),
    normals: new Float32Array(0),
    indices: new Uint32Array(0),
    triangleFaceIds: new Int32Array(0),
    faces: [],
    edges: [],
    bbox: {
      min,
      max,
      size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
    },
    volumeMm3: 1000,
    surfaceAreaMm2: 600,
  };
}

function getPresetCode(id: string): string {
  const preset = CAD_PRESETS.find((p) => p.id === id);
  if (!preset) throw new Error(`Preset "${id}" not found`);
  return preset.code;
}

describe('evaluateMotionTrack & evaluateMotionFrame', () => {
  it('evaluates revolute motion with exact radians, zero drift at t=0, and counter-rotation', () => {
    const driverTrack: MotionTrack = {
      id: 'drive',
      partName: 'drive_gear',
      label: 'Drive Gear',
      kind: 'revolute',
      axis: [0, 0, 1],
      pivot: [0, 0, 12],
      speed: 30, // 30 RPM = 0.5 rev/s = pi rad/s
      ratio: 1,
      amplitudeMm: 0,
      phaseDeg: 0,
      teeth: 16,
      enabled: true,
    };

    const drivenTrack: MotionTrack = {
      id: 'driven',
      partName: 'driven_gear',
      label: 'Driven Gear',
      kind: 'revolute',
      axis: [0, 0, 1],
      pivot: [40, 0, 12],
      speed: 30,
      ratio: -16 / 24,
      amplitudeMm: 0,
      phaseDeg: 0,
      teeth: 24,
      enabled: true,
    };

    // Exact zero drift at t = 0
    const d0 = evaluateMotionTrack(driverTrack, 0);
    expect(d0.rotationAngleRad).toBe(0);
    expect(d0.translation).toEqual([0, 0, 0]);
    expect(d0.pivot).toEqual([0, 0, 12]);
    expect(d0.rotationAxis).toEqual([0, 0, 1]);

    // At t = 0.5s: 30 RPM -> 0.25 rev = pi/2 rad
    const dHalf = evaluateMotionTrack(driverTrack, 0.5);
    expect(dHalf.rotationAngleRad).toBeCloseTo(Math.PI / 2, 10);

    // At t = 1.0s: 30 RPM -> 0.5 rev = pi rad
    const dOne = evaluateMotionTrack(driverTrack, 1.0);
    expect(dOne.rotationAngleRad).toBeCloseTo(Math.PI, 10);

    // Driven gear counter-rotates at exact pitch-circle ratio (-16/24)
    const gHalf = evaluateMotionTrack(drivenTrack, 0.5);
    const gOne = evaluateMotionTrack(drivenTrack, 1.0);
    expect(gHalf.rotationAngleRad).toBeCloseTo(-(Math.PI / 2) * (16 / 24), 10);
    expect(gOne.rotationAngleRad).toBeCloseTo(-Math.PI * (16 / 24), 10);

    // Pitch-circle arc conservation: z1 * theta1 + z2 * theta2 === 0
    expect(16 * dOne.rotationAngleRad + 24 * gOne.rotationAngleRad).toBeCloseTo(0, 10);
  });

  it('respects phaseDeg and returns zero transform when disabled', () => {
    const track: MotionTrack = {
      id: 'rev-phase',
      partName: 'rotor',
      label: 'Rotor',
      kind: 'revolute',
      axis: [0, 0, 2], // non-unit axis should normalize
      pivot: [5, -3, 10],
      speed: 60,
      ratio: 1,
      amplitudeMm: 0,
      phaseDeg: 90,
      enabled: true,
    };

    const active = evaluateMotionTrack(track, 0);
    expect(active.rotationAxis).toEqual([0, 0, 1]);
    expect(active.rotationAngleRad).toBeCloseTo(Math.PI / 2, 10);

    const disabled = evaluateMotionTrack({ ...track, enabled: false }, 2.5);
    expect(disabled.rotationAngleRad).toBe(0);
    expect(disabled.translation).toEqual([0, 0, 0]);
  });

  it('evaluates prismatic sinusoidal stroke: 0 at t=0, amplitudeMm at half-period, 0 at full period', () => {
    const track: MotionTrack = {
      id: 'stroke',
      partName: 'hex_bolt',
      label: 'Bolt Stroke',
      kind: 'prismatic',
      axis: [0, 0, 1],
      pivot: [0, 0, 0],
      speed: 20, // 20 cycles/min -> period T = 3.0s
      ratio: 1,
      amplitudeMm: 14,
      phaseDeg: 0,
      enabled: true,
    };

    const t0 = evaluateMotionTrack(track, 0);
    expect(t0.translation).toEqual([0, 0, 0]);
    expect(t0.rotationAngleRad).toBe(0);

    // Quarter period (0.75s): cos(pi/2) = 0 -> amplitude/2 = 7mm
    const tQuarter = evaluateMotionTrack(track, 0.75);
    expect(tQuarter.translation[0]).toBeCloseTo(0, 10);
    expect(tQuarter.translation[1]).toBeCloseTo(0, 10);
    expect(tQuarter.translation[2]).toBeCloseTo(7, 10);

    // Half period (1.5s): cos(pi) = -1 -> peak amplitude = 14mm
    const tHalf = evaluateMotionTrack(track, 1.5);
    expect(tHalf.translation[2]).toBeCloseTo(14, 10);

    // Full period (3.0s): cos(2*pi) = 1 -> returns smoothly to 0mm
    const tFull = evaluateMotionTrack(track, 3.0);
    expect(tFull.translation[2]).toBeCloseTo(0, 10);
  });

  it('evaluates active tracks into a lookup and composes prismatic + revolute on the same part', () => {
    const tracks: MotionTrack[] = [
      {
        id: 'p1',
        partName: 'hex_bolt',
        label: 'Stroke',
        kind: 'prismatic',
        axis: [0, 0, 1],
        pivot: [0, 0, 5],
        speed: 20,
        ratio: 1,
        amplitudeMm: 14,
        phaseDeg: 0,
        enabled: true,
      },
      {
        id: 'r1',
        partName: 'hex_bolt',
        label: 'Spin',
        kind: 'revolute',
        axis: [0, 0, 1],
        pivot: [0, 0, 5],
        speed: 40,
        ratio: 1,
        amplitudeMm: 0,
        phaseDeg: 0,
        enabled: true,
      },
      {
        id: 'disabled-track',
        partName: 'washer',
        label: 'Washer',
        kind: 'revolute',
        axis: [0, 0, 1],
        pivot: [0, 0, 3.75],
        speed: 30,
        ratio: 1,
        amplitudeMm: 0,
        phaseDeg: 0,
        enabled: false,
      },
    ];

    const frame = evaluateMotionFrame(tracks, 1.5);
    expect(frame.washer).toBeUndefined();
    expect(frame.hex_bolt).toBeDefined();
    expect(frame.hex_bolt.translation[2]).toBeCloseTo(14, 10);
    expect(frame.hex_bolt.rotationAngleRad).toBeCloseTo(2 * Math.PI, 10);
    expect(frame.hex_bolt.pivot).toEqual([0, 0, 5]);
  });
});

describe('autoDetectMechanism', () => {
  it('detects spur-gearbox preset gears (16T driver, 24T driven, ratio -16/24) with exact bbox pivots', () => {
    const code = getPresetCode('spur-gearbox');
    // module = 2mm, z_drive = 16 -> pitch_r = 16mm (outer_r = 18mm), center_dist = 40mm
    // z_driven = 24 -> pitch_r = 24mm (outer_r = 26mm)
    const baseplate = makeMockPart('baseplate', [-22, -24, 0], [62, 24, 6], '#475569');
    const bearingDrive = makeMockPart('bearing_drive', [-11, -11, 0], [11, 11, 7], '#94a3b8');
    const bearingDriven = makeMockPart('bearing_driven', [29, -11, 0], [51, 11, 7], '#94a3b8');
    const driveGear = makeMockPart('drive_gear', [-18, -18, 8], [18, 18, 16], '#4f8ef7');
    const drivenGear = makeMockPart('driven_gear', [14, -26, 8], [66, 26, 16], '#f59e0b');

    const tracks = autoDetectMechanism(
      [baseplate, bearingDrive, bearingDriven, driveGear, drivenGear],
      code,
    );

    const driveTrack = tracks.find((t) => t.partName === 'drive_gear');
    const drivenTrack = tracks.find((t) => t.partName === 'driven_gear');
    const baseplateTrack = tracks.find((t) => t.partName === 'baseplate');

    expect(baseplateTrack).toBeUndefined();
    expect(driveTrack).toBeDefined();
    expect(drivenTrack).toBeDefined();

    // Driver gear assertions
    expect(driveTrack?.kind).toBe('revolute');
    expect(driveTrack?.teeth).toBe(16);
    expect(driveTrack?.speed).toBe(30);
    expect(driveTrack?.ratio).toBe(1);
    expect(driveTrack?.axis).toEqual([0, 0, 1]);
    expect(driveTrack?.pivot).toEqual(getPartBBoxCenter(driveGear)); // [0, 0, 12]
    expect(driveTrack?.enabled).toBe(true);

    // Driven gear assertions
    expect(drivenTrack?.kind).toBe('revolute');
    expect(drivenTrack?.teeth).toBe(24);
    expect(drivenTrack?.speed).toBe(30);
    expect(drivenTrack?.ratio).toBeCloseTo(-16 / 24, 10);
    expect(drivenTrack?.axis).toEqual([0, 0, 1]);
    expect(drivenTrack?.pivot).toEqual(getPartBBoxCenter(drivenGear)); // [40, 0, 12]
    expect(drivenTrack?.enabled).toBe(true);

    // Coaxial bearings should be attached as optional (disabled by default) tracks
    const bDriveTrack = tracks.find((t) => t.partName === 'bearing_drive');
    const bDrivenTrack = tracks.find((t) => t.partName === 'bearing_driven');
    expect(bDriveTrack?.enabled).toBe(false);
    expect(bDriveTrack?.pivot).toEqual([0, 0, 3.5]);
    expect(bDrivenTrack?.enabled).toBe(false);
    expect(bDrivenTrack?.pivot).toEqual([40, 0, 3.5]);

    // Gear train summary readout
    const summary = summarizeGearTrain(tracks);
    expect(summary).not.toBeNull();
    expect(summary?.teethChain).toEqual([16, 24]);
    expect(summary?.reductionRatio).toBeCloseTo(1.5, 10);
    expect(summary?.driverRpm).toBeCloseTo(30, 10);
    expect(summary?.outputRpm).toBeCloseTo(-20, 10);
  });

  it('alternates counter-rotation signs across 3+ meshing gears in a gear train', () => {
    const code = `
      param m = 2mm
      part g1 = spur_gear(teeth: 16, module: m, thickness: 8mm)
      part g2 = spur_gear(teeth: 20, module: m, thickness: 8mm) |> translate(x: 36mm)
      part g3 = spur_gear(teeth: 24, module: m, thickness: 8mm) |> translate(x: 80mm)
    `;
    // Pitch radii: 16, 20, 24 -> centers at x = 0, 36, 80
    const g1 = makeMockPart('g1', [-18, -18, 0], [18, 18, 8]);
    const g2 = makeMockPart('g2', [14, -22, 0], [58, 22, 8]);
    const g3 = makeMockPart('g3', [54, -26, 0], [106, 26, 8]);

    const tracks = autoDetectMechanism([g1, g2, g3], code);
    expect(tracks).toHaveLength(3);
    expect(tracks[0].ratio).toBeCloseTo(1, 10);
    expect(tracks[1].ratio).toBeCloseTo(-16 / 20, 10); // idler counter-rotates
    expect(tracks[2].ratio).toBeCloseTo(16 / 24, 10); // output rotates same sign as driver

    const summary = summarizeGearTrain(tracks);
    expect(summary?.teethChain).toEqual([16, 20, 24]);
    expect(summary?.outputRpm).toBeCloseTo(20, 10);
  });

  it('detects hex-assembly preset as prismatic bolt insertion stroke + synchronized thread spin', () => {
    const code = getPresetCode('hex-assembly');
    const hexBolt = makeMockPart('hex_bolt', [-13, -11.26, -24], [13, 11.26, 19], '#60a5fa');
    const washer = makeMockPart('washer', [-14, -14, 2], [14, 14, 5.5], '#fbbf24');

    const tracks = autoDetectMechanism([hexBolt, washer], code);

    const prismatic = tracks.find((t) => t.partName === 'hex_bolt' && t.kind === 'prismatic');
    const revolute = tracks.find((t) => t.partName === 'hex_bolt' && t.kind === 'revolute');
    const washerTrack = tracks.find((t) => t.partName === 'washer');

    expect(washerTrack).toBeUndefined();
    expect(prismatic).toBeDefined();
    expect(prismatic?.axis).toEqual([0, 0, 1]);
    expect(prismatic?.amplitudeMm).toBe(14);
    expect(prismatic?.speed).toBe(20);
    expect(prismatic?.enabled).toBe(true);

    expect(revolute).toBeDefined();
    expect(revolute?.axis).toEqual([0, 0, 1]);
    expect(revolute?.pivot).toEqual(getPartBBoxCenter(hexBolt));
    expect(revolute?.enabled).toBe(true);

    // Verify resting position at t=0 has zero drift
    const frame0 = evaluateMotionFrame(tracks, 0);
    expect(frame0.hex_bolt.translation).toEqual([0, 0, 0]);
    expect(frame0.hex_bolt.rotationAngleRad).toBe(0);
  });

  it('falls back to a 12 RPM Z-axis turntable for single-part models', () => {
    const code = getPresetCode('motor-mount');
    const mount = makeMockPart('motor_mount', [-27, -27, 0], [27, 27, 12], '#5b8def');

    const tracks = autoDetectMechanism([mount], code);

    expect(tracks).toHaveLength(1);
    expect(tracks[0].partName).toBe('motor_mount');
    expect(tracks[0].kind).toBe('revolute');
    expect(tracks[0].axis).toEqual([0, 0, 1]);
    expect(tracks[0].speed).toBe(12);
    expect(tracks[0].ratio).toBe(1);
    expect(tracks[0].pivot).toEqual([0, 0, 6]);
    expect(tracks[0].enabled).toBe(true);
  });

  it('returns an empty track list when no parts are present', () => {
    expect(autoDetectMechanism([], '')).toEqual([]);
  });

  it('resolves let-bound and expression-computed spur_gear teeth accurately', () => {
    const code = `
      param base_z = 12
      let driven_z = base_z * 2 + 6
      let g_in = spur_gear(teeth: base_z, module: 2mm)
      let g_out = spur_gear(teeth: driven_z, module: 2mm)
      part input_gear = g_in |> translate(z: 4mm)
      part output_gear = g_out |> translate(x: 42mm, z: 4mm)
    `;
    const inputGear = makeMockPart('input_gear', [-14, -14, 4], [14, 14, 12]);
    const outputGear = makeMockPart('output_gear', [10, -32, 4], [74, 32, 12]);

    const tracks = autoDetectMechanism([inputGear, outputGear], code);
    expect(tracks).toHaveLength(2);
    expect(tracks[0].teeth).toBe(12);
    expect(tracks[0].ratio).toBe(1);
    expect(tracks[1].teeth).toBe(30);
    expect(tracks[1].ratio).toBeCloseTo(-12 / 30, 10);
  });

  it('handles multi-part generic assemblies with a shared-center turntable fallback', () => {
    const code = `
      part block_a = box(20mm, 20mm, 10mm) |> translate(x: -10mm)
      part block_b = box(20mm, 20mm, 10mm) |> translate(x: 10mm)
    `;
    const blockA = makeMockPart('block_a', [-20, -10, 0], [0, 10, 10]);
    const blockB = makeMockPart('block_b', [0, -10, 0], [20, 10, 10]);

    const tracks = autoDetectMechanism([blockA, blockB], code);
    expect(tracks).toHaveLength(2);
    // Both parts rotate together around the combined assembly center [0, 0, 5]
    expect(tracks[0].pivot).toEqual([0, 0, 5]);
    expect(tracks[1].pivot).toEqual([0, 0, 5]);
    expect(tracks[0].speed).toBe(12);
    expect(tracks[1].speed).toBe(12);
  });
});
