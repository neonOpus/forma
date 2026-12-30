import { beforeAll, describe, expect, it } from 'vitest';
import { measureVolume, setOC, type Shape3D } from 'replicad';
import type { OpenCascadeInstance } from 'replicad-opencascadejs';
import opencascade from 'replicad-opencascadejs/src/replicad_single.js';
import { evaluateProgram, exportPartsToBytes } from '../evaluator';
import {
  BEARING_SPECS,
  ISO_HEX_BOLT_SPECS,
  ISO_HEX_NUT_SPECS,
  NEMA_MOUNT_SPECS,
} from '../stdParts';

type OCInitFn = (options?: {
  wasmBinary?: ArrayBuffer | Uint8Array;
  locateFile?: (p: string) => string;
}) => Promise<OpenCascadeInstance>;

function cleanupRawParts(rawParts: { shape: { delete: () => void } }[]): void {
  for (const rp of rawParts) {
    try {
      rp.shape.delete();
    } catch {
      // ignore
    }
  }
}

beforeAll(async () => {
  const fsSpecifier = 'node:fs';
  const fsMod = (await import(/* @vite-ignore */ fsSpecifier)) as {
    readFileSync: (url: URL) => Uint8Array;
  };
  const wasmUrl = new URL(
    '../../../node_modules/replicad-opencascadejs/src/replicad_single.wasm',
    import.meta.url
  );
  const wasmBytes = fsMod.readFileSync(wasmUrl);
  const initOC = opencascade as unknown as OCInitFn;
  const OC = await initOC({
    wasmBinary: wasmBytes,
  });
  setOC(OC);
}, 60_000);

describe('Standard Mechanical Engineering Library (Forma v0.3)', () => {
  describe('spur_gear()', () => {
    it('builds an accurate 20-tooth module 2mm involute spur gear and exports cleanly to STEP', async () => {
      const res = evaluateProgram(
        `part gear = spur_gear(teeth: 20, module: 2mm, thickness: 8mm, bore_d: 8mm)`,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(1);

        const part = res.parts[0];
        // Outer diameter = (teeth + 2) * module = (20 + 2) * 2 = 44mm
        expect(part.bbox.size[0]).toBeCloseTo(44, 0.5);
        expect(part.bbox.size[1]).toBeCloseTo(44, 0.5);
        expect(part.bbox.size[2]).toBeCloseTo(8, 2);
        expect(part.bbox.min[2]).toBeCloseTo(0, 2);
        expect(part.bbox.max[2]).toBeCloseTo(8, 2);

        // Centered in XY
        expect((part.bbox.min[0] + part.bbox.max[0]) / 2).toBeCloseTo(0, 1);
        expect((part.bbox.min[1] + part.bbox.max[1]) / 2).toBeCloseTo(0, 1);

        // Volume should be close to pitch-circle disk minus 8mm bore:
        // pi * (20^2 - 4^2) * 8 = 9650.97 mm^3 (involute tooth area ≈ pitch circle area)
        const approxPitchVol = Math.PI * (20 * 20 - 4 * 4) * 8;
        expect(part.volumeMm3).toBeGreaterThan(approxPitchVol * 0.9);
        expect(part.volumeMm3).toBeLessThan(approxPitchVol * 1.1);

        expect(part.faces.length).toBeGreaterThan(20);
        expect(part.edges.length).toBeGreaterThan(60);
        expect(part.indices.length).toBeGreaterThan(0);

        // Exports cleanly to ISO-10303-21 STEP
        const step = await exportPartsToBytes(res.rawParts, 'step');
        expect(step.filename).toBe('gear.step');
        expect(step.data.byteLength).toBeGreaterThan(2000);
        const stepText = new TextDecoder().decode(step.data);
        expect(stepText).toContain('ISO-10303-21;');
        expect(stepText).toContain('END-ISO-10303-21;');
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });

    it('handles high tooth count (root > base circle), solid hub (bore_d: 0), and positional args', () => {
      const resHigh = evaluateProgram(
        `part g_high = spur_gear(60, 1mm, 5mm, 0mm)`,
        { useCache: false }
      );
      try {
        expect(resHigh.diagnostics).toEqual([]);
        const p = resHigh.parts[0];
        // OD = (60 + 2) * 1 = 62mm
        expect(p.bbox.size[0]).toBeCloseTo(62, 0.5);
        expect(p.bbox.size[1]).toBeCloseTo(62, 0.5);
        expect(p.bbox.size[2]).toBeCloseTo(5, 2);
        expect(p.volumeMm3).toBeGreaterThan(Math.PI * 29 * 29 * 5 * 0.9);
      } finally {
        cleanupRawParts(resHigh.rawParts);
      }

      // Guard impossible bore_d cleanly with diagnostic
      const resBad = evaluateProgram(
        `part bad_gear = spur_gear(teeth: 10, module: 1mm, bore_d: 20mm)`,
        { useCache: false }
      );
      try {
        expect(resBad.diagnostics.some((d) => d.severity === 'error')).toBe(true);
      } finally {
        cleanupRawParts(resBad.rawParts);
      }
    });

    it('clamps out-of-range gear params safely and produces non-interfering mating involute gears', () => {
      // Clamping: teeth=3 -> 6, module=0.1 -> 0.4, thickness=0.1 -> 0.5
      const clamped = evaluateProgram(
        `part tiny = spur_gear(teeth: 3, module: 0.1mm, thickness: 0.1mm, bore_d: 0mm)`,
        { useCache: false }
      );
      try {
        expect(clamped.diagnostics).toEqual([]);
        const p = clamped.parts[0];
        // Clamped OD = (6 + 2) * 0.4 = 3.2mm, thickness = 0.5mm
        expect(p.bbox.size[0]).toBeCloseTo(3.2, 0.3);
        expect(p.bbox.size[2]).toBeCloseTo(0.5, 2);
      } finally {
        cleanupRawParts(clamped.rawParts);
      }

      // Mating involute gear pair: z1=16, z2=24, m=2mm -> center distance = (16+24)*2/2 = 40mm
      // Rotating gear2 by 180/24 = 7.5deg aligns a tooth space of gear2 with gear1's +X tooth
      const meshCheck = evaluateProgram(
        `
        part g1 = spur_gear(teeth: 16, module: 2mm, thickness: 6mm, bore_d: 6mm)
        part g2_phased = spur_gear(teeth: 24, module: 2mm, thickness: 6mm, bore_d: 8mm)
          |> rotate(z: 180 / 24)
          |> translate(x: 40mm)
        part g2_clashing = spur_gear(teeth: 24, module: 2mm, thickness: 6mm, bore_d: 8mm)
          |> translate(x: 40mm)
      `,
        { useCache: false }
      );
      try {
        expect(meshCheck.diagnostics).toEqual([]);
        // Bounding boxes overlap by 2 * module = 4mm (full tooth working depth)
        expect(meshCheck.parts[0].bbox.max[0]).toBeCloseTo(18, 0.5);
        expect(meshCheck.parts[1].bbox.min[0]).toBeLessThan(15);

        const g1Shape = meshCheck.rawParts[0].shape;
        const g2Phased = meshCheck.rawParts[1].shape;
        const g2Clashing = meshCheck.rawParts[2].shape;

        // Phased involute teeth mesh cleanly with negligible interference
        const phasedOverlap = g1Shape.intersect(g2Phased) as Shape3D;
        let phasedVol = 0;
        try {
          phasedVol = Math.abs(measureVolume(phasedOverlap));
        } finally {
          phasedOverlap.delete();
        }
        expect(phasedVol).toBeLessThan(1.0);

        // Unphased tooth-on-tooth placement proves deep physical tooth engagement
        const clashOverlap = g1Shape.intersect(g2Clashing) as Shape3D;
        let clashVol = 0;
        try {
          clashVol = Math.abs(measureVolume(clashOverlap));
        } finally {
          clashOverlap.delete();
        }
        expect(clashVol).toBeGreaterThan(20);
      } finally {
        cleanupRawParts(meshCheck.rawParts);
      }
    });
  });

  describe('hex_bolt() & hex_nut() (ISO 4017 / ISO 4032)', () => {
    it('builds ISO 4017 M6 hex_bolt and ISO 4032 M6 hex_nut with exact dimensions', () => {
      const boltRes = evaluateProgram(`part bolt = hex_bolt("M6", length: 24mm)`, {
        useCache: false,
      });
      try {
        expect(boltRes.diagnostics).toEqual([]);
        expect(boltRes.parts.length).toBe(1);

        const spec = ISO_HEX_BOLT_SPECS.M6; // d=6, s=10, k=4
        const p = boltRes.parts[0];
        const acrossCorners = (2 * spec.s) / Math.sqrt(3);

        // Across flats along X = 10mm, across corners along Y = 11.547mm
        expect(p.bbox.size[0]).toBeCloseTo(spec.s, 1);
        expect(p.bbox.size[1]).toBeCloseTo(acrossCorners, 1);
        // Head sits above Z=0 (max_z = 4), shank extends along -Z (min_z = -24)
        expect(p.bbox.max[2]).toBeCloseTo(spec.k, 1);
        expect(p.bbox.min[2]).toBeCloseTo(-24, 1);
        expect(p.bbox.size[2]).toBeCloseTo(24 + spec.k, 1);

        // Volume close to (unchamfered hex head + cylinder shank), slightly reduced by chamfers
        const unchamferedHexArea = (Math.sqrt(3) / 2) * spec.s * spec.s;
        const maxVol = unchamferedHexArea * spec.k + Math.PI * (spec.d / 2) ** 2 * 24;
        expect(p.volumeMm3).toBeGreaterThan(maxVol * 0.92);
        expect(p.volumeMm3).toBeLessThan(maxVol);
      } finally {
        cleanupRawParts(boltRes.rawParts);
      }

      const nutRes = evaluateProgram(`part nut = hex_nut("M6")`, { useCache: false });
      try {
        expect(nutRes.diagnostics).toEqual([]);
        expect(nutRes.parts.length).toBe(1);

        const spec = ISO_HEX_NUT_SPECS.M6; // d=6, s=10, m=5.2
        const p = nutRes.parts[0];
        const acrossCorners = (2 * spec.s) / Math.sqrt(3);

        expect(p.bbox.size[0]).toBeCloseTo(spec.s, 1);
        expect(p.bbox.size[1]).toBeCloseTo(acrossCorners, 1);
        expect(p.bbox.min[2]).toBeCloseTo(0, 1);
        expect(p.bbox.max[2]).toBeCloseTo(spec.m, 1);
        expect(p.bbox.size[2]).toBeCloseTo(spec.m, 1);

        const unchamferedVol =
          ((Math.sqrt(3) / 2) * spec.s * spec.s - Math.PI * (spec.d / 2) ** 2) * spec.m;
        expect(p.volumeMm3).toBeGreaterThan(unchamferedVol * 0.85);
        expect(p.volumeMm3).toBeLessThan(unchamferedVol);
      } finally {
        cleanupRawParts(nutRes.rawParts);
      }
    });

    it('supports case-insensitive sizes, defaults (M5), and reports invalid sizes cleanly', () => {
      const res = evaluateProgram(
        `
        part b_def = hex_bolt()
        part b_m3 = hex_bolt("m3", 12mm)
        part n_m25 = hex_nut("m2.5")
        part n_m12 = hex_nut("M12", thickness: 12mm)
      `,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(4);
        // Default M5: s=8, k=3.5, length=20 -> dz=23.5
        expect(res.parts[0].bbox.size[0]).toBeCloseTo(8, 1);
        expect(res.parts[0].bbox.size[2]).toBeCloseTo(23.5, 1);
        // M3: s=5.5, k=2.0, length=12 -> dz=14
        expect(res.parts[1].bbox.size[0]).toBeCloseTo(5.5, 1);
        expect(res.parts[1].bbox.size[2]).toBeCloseTo(14, 1);
        // M2.5 nut: s=5.0, m=2.0
        expect(res.parts[2].bbox.size[0]).toBeCloseTo(5.0, 1);
        expect(res.parts[2].bbox.size[2]).toBeCloseTo(2.0, 1);
        // M12 nut with custom thickness=12mm
        expect(res.parts[3].bbox.size[0]).toBeCloseTo(18.0, 1);
        expect(res.parts[3].bbox.size[2]).toBeCloseTo(12.0, 1);
      } finally {
        cleanupRawParts(res.rawParts);
      }

      const bad = evaluateProgram(`part x = hex_bolt("M99")`, { useCache: false });
      try {
        expect(bad.diagnostics.some((d) => d.severity === 'error')).toBe(true);
      } finally {
        cleanupRawParts(bad.rawParts);
      }
    });

    it('builds every ISO 4017 bolt and ISO 4032 nut size from M2 through M12 accurately', () => {
      const sizes = Object.keys(ISO_HEX_BOLT_SPECS);
      const boltLines = sizes.map((sz, i) => `part b_${i} = hex_bolt("${sz}", length: 15mm)`);
      const nutLines = sizes.map((sz, i) => `part n_${i} = hex_nut("${sz}")`);
      const res = evaluateProgram([...boltLines, ...nutLines].join('\n'), { useCache: false });
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(sizes.length * 2);
        for (let i = 0; i < sizes.length; i++) {
          const sz = sizes[i];
          const bSpec = ISO_HEX_BOLT_SPECS[sz];
          const nSpec = ISO_HEX_NUT_SPECS[sz];
          const bp = res.parts[i];
          const np = res.parts[sizes.length + i];
          expect(bp.bbox.size[0]).toBeCloseTo(bSpec.s, 1);
          expect(bp.bbox.size[2]).toBeCloseTo(15 + bSpec.k, 1);
          expect(np.bbox.size[0]).toBeCloseTo(nSpec.s, 1);
          expect(np.bbox.size[2]).toBeCloseTo(nSpec.m, 1);
        }
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });
  });

  describe('bearing()', () => {
    it('builds a 608 ball bearing with exact 22 x 22 x 7 mm bbox, 8mm central bore, and recessed shield groove', () => {
      const res = evaluateProgram(`part brg = bearing("608")`, { useCache: false });
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(1);

        const p = res.parts[0];
        expect(p.bbox.size[0]).toBeCloseTo(22, 1);
        expect(p.bbox.size[1]).toBeCloseTo(22, 1);
        expect(p.bbox.size[2]).toBeCloseTo(7, 1);
        expect(p.bbox.min[2]).toBeCloseTo(0, 1);
        expect(p.bbox.max[2]).toBeCloseTo(7, 1);

        // Plain tube volume = pi * (11^2 - 4^2) * 7 = 2309.07 mm^3
        // Bearing with dust-shield recesses & subtle edge chamfers has strictly less volume
        const plainTubeVol = Math.PI * (11 * 11 - 4 * 4) * 7;
        expect(p.volumeMm3).toBeGreaterThan(plainTubeVol * 0.7);
        expect(p.volumeMm3).toBeLessThan(plainTubeVol * 0.96);

        // Recessed shield & chamfers create significantly more faces than a plain 4-face tube
        expect(p.faces.length).toBeGreaterThan(8);
      } finally {
        cleanupRawParts(res.rawParts);
      }

      // Verify exact 8mm central bore: cutting a 7.9mm cylinder removes 0 volume,
      // while cutting a 9mm cylinder removes volume from the inner race!
      const boreCheck = evaluateProgram(
        `
        part orig = bearing("608")
        part pass_thru = bearing("608") |> cut(cylinder(d: 7.9mm, h: 12mm) |> translate(z: -2mm))
        part widened = bearing("608") |> cut(cylinder(d: 9.0mm, h: 12mm) |> translate(z: -2mm))
      `,
        { useCache: false }
      );
      try {
        expect(boreCheck.diagnostics).toEqual([]);
        const origVol = boreCheck.parts[0].volumeMm3;
        const passVol = boreCheck.parts[1].volumeMm3;
        const wideVol = boreCheck.parts[2].volumeMm3;
        expect(passVol).toBeCloseTo(origVol, 1);
        expect(wideVol).toBeLessThan(origVol - 40);
      } finally {
        cleanupRawParts(boreCheck.rawParts);
      }
    });

    it('supports lookup codes (MR105, 6001) and explicit custom (od, id, width)', () => {
      const res = evaluateProgram(
        `
        part b_mr = bearing("mr105")
        part b_6001 = bearing("6001")
        part b_custom = bearing(od: 30mm, id: 12mm, width: 10mm)
      `,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts[0].bbox.size[0]).toBeCloseTo(BEARING_SPECS.MR105.od, 1);
        expect(res.parts[0].bbox.size[2]).toBeCloseTo(BEARING_SPECS.MR105.width, 1);

        expect(res.parts[1].bbox.size[0]).toBeCloseTo(BEARING_SPECS['6001'].od, 1);
        expect(res.parts[1].bbox.size[2]).toBeCloseTo(BEARING_SPECS['6001'].width, 1);

        expect(res.parts[2].bbox.size[0]).toBeCloseTo(30, 1);
        expect(res.parts[2].bbox.size[1]).toBeCloseTo(30, 1);
        expect(res.parts[2].bbox.size[2]).toBeCloseTo(10, 1);
      } finally {
        cleanupRawParts(res.rawParts);
      }

      // Every bearing code in BEARING_SPECS builds with exact OD and width
      const codes = Object.keys(BEARING_SPECS);
      const allRes = evaluateProgram(
        codes.map((c, i) => `part brg_${i} = bearing("${c}")`).join('\n'),
        { useCache: false }
      );
      try {
        expect(allRes.diagnostics).toEqual([]);
        expect(allRes.parts.length).toBe(codes.length);
        for (let i = 0; i < codes.length; i++) {
          const spec = BEARING_SPECS[codes[i]];
          expect(allRes.parts[i].bbox.size[0]).toBeCloseTo(spec.od, 1);
          expect(allRes.parts[i].bbox.size[1]).toBeCloseTo(spec.od, 1);
          expect(allRes.parts[i].bbox.size[2]).toBeCloseTo(spec.width, 1);
        }
      } finally {
        cleanupRawParts(allRes.rawParts);
      }
    });
  });

  describe('nema_mount_holes()', () => {
    it('accurately cuts NEMA17 pilot + 4 corner bolt holes out of a mounting plate', () => {
      const res = evaluateProgram(
        `part plate = box(54mm, 54mm, 8mm) |> cut(nema_mount_holes("NEMA17", depth: 10mm))`,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(1);

        const spec = NEMA_MOUNT_SPECS.NEMA17; // spacing=31, pilotD=22.5, boltD=3.4
        const plateH = 8;
        const boxVol = 54 * 54 * plateH;
        const pilotVol = Math.PI * (spec.pilotD / 2) ** 2 * plateH;
        const boltsVol = 4 * Math.PI * (spec.boltD / 2) ** 2 * plateH;
        const expectedVol = boxVol - pilotVol - boltsVol;

        const p = res.parts[0];
        expect(p.volumeMm3).toBeCloseTo(expectedVol, 0);
        expect(p.bbox.size[0]).toBeCloseTo(54, 1);
        expect(p.bbox.size[1]).toBeCloseTo(54, 1);
        expect(p.bbox.size[2]).toBeCloseTo(8, 1);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });

    it('supports NEMA14 and NEMA23 specifications', () => {
      const res = evaluateProgram(
        `
        part p14 = box(40mm, 40mm, 6mm) |> cut(nema_mount_holes("nema14", depth: 8mm))
        part p23 = box(65mm, 65mm, 10mm) |> cut(nema_mount_holes("NEMA23", depth: 12mm))
      `,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);

        const s14 = NEMA_MOUNT_SPECS.NEMA14;
        const exp14 =
          40 * 40 * 6 -
          (Math.PI * (s14.pilotD / 2) ** 2 + 4 * Math.PI * (s14.boltD / 2) ** 2) * 6;
        expect(res.parts[0].volumeMm3).toBeCloseTo(exp14, 0);

        const s23 = NEMA_MOUNT_SPECS.NEMA23;
        const exp23 =
          65 * 65 * 10 -
          (Math.PI * (s23.pilotD / 2) ** 2 + 4 * Math.PI * (s23.boltD / 2) ** 2) * 10;
        expect(res.parts[1].volumeMm3).toBeCloseTo(exp23, 0);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });
  });

  describe('tube() & washer()', () => {
    it('matches exact analytical hollow cylinder volume and guards id < od', () => {
      const res = evaluateProgram(
        `
        part t = tube(od: 20mm, id: 14mm, h: 30mm)
        part w = washer(16mm, 6.4mm, 1.6mm)
      `,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(2);

        const expectedTubeVol = Math.PI * (10 * 10 - 7 * 7) * 30;
        expect(res.parts[0].volumeMm3).toBeCloseTo(expectedTubeVol, 0);
        expect(res.parts[0].bbox.size[0]).toBeCloseTo(20, 1);
        expect(res.parts[0].bbox.size[1]).toBeCloseTo(20, 1);
        expect(res.parts[0].bbox.size[2]).toBeCloseTo(30, 1);

        const expectedWasherVol = Math.PI * (8 * 8 - 3.2 * 3.2) * 1.6;
        expect(res.parts[1].volumeMm3).toBeCloseTo(expectedWasherVol, 1);
        expect(res.parts[1].bbox.size[2]).toBeCloseTo(1.6, 2);
      } finally {
        cleanupRawParts(res.rawParts);
      }

      const bad = evaluateProgram(`part bad = tube(od: 10mm, id: 12mm, h: 5mm)`, {
        useCache: false,
      });
      try {
        expect(bad.diagnostics.some((d) => d.severity === 'error')).toBe(true);
      } finally {
        cleanupRawParts(bad.rawParts);
      }
    });
  });

  describe('rib()', () => {
    it('matches exact analytical triangular prism volume and coordinate conventions', () => {
      const res = evaluateProgram(`part gusset = rib(length: 25mm, height: 20mm, thickness: 4mm)`, {
        useCache: false,
      });
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(1);

        const p = res.parts[0];
        // Exact analytical triangular prism volume = 0.5 * 25 * 20 * 4 = 1000 mm^3
        expect(p.volumeMm3).toBeCloseTo(1000, 1);

        // Extending length along +X, centered on Y (thickness), height along +Z resting on Z=0
        expect(p.bbox.min[0]).toBeCloseTo(0, 2);
        expect(p.bbox.max[0]).toBeCloseTo(25, 2);
        expect(p.bbox.min[1]).toBeCloseTo(-2, 2);
        expect(p.bbox.max[1]).toBeCloseTo(2, 2);
        expect(p.bbox.min[2]).toBeCloseTo(0, 2);
        expect(p.bbox.max[2]).toBeCloseTo(20, 2);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });
  });

  describe('sweep()', () => {
    it('sweeps a circular profile along an L-bent 3D path into a connected solid pipe', async () => {
      const res = evaluateProgram(
        `part pipe = circle(d: 8mm) |> sweep(path: [[0,0,0], [0,0,25mm], [30mm,0,25mm]])`,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(1);

        const p = res.parts[0];
        // Cross-section area = pi * 4^2 = 50.265 mm^2, path length = 55mm -> ~2600-2900 mm^3
        expect(p.volumeMm3).toBeGreaterThan(2200);
        expect(p.volumeMm3).toBeLessThan(3200);

        // Expected bbox: x in [-4, 30] -> 34mm (>30mm), y in [-4, 4] -> 8mm, z in [0, 29] -> 29mm (>25mm)
        expect(p.bbox.size[0]).toBeGreaterThan(30);
        expect(p.bbox.size[0]).toBeCloseTo(34, 1);
        expect(p.bbox.size[1]).toBeCloseTo(8, 1);
        expect(p.bbox.size[2]).toBeGreaterThan(25);
        expect(p.bbox.size[2]).toBeCloseTo(29, 1);
        expect(p.faces.length).toBeGreaterThan(0);
        expect(p.edges.length).toBeGreaterThan(0);

        const step = await exportPartsToBytes(res.rawParts, 'step');
        expect(step.data.byteLength).toBeGreaterThan(1000);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });

    it('supports smooth bend_r curves, 3D non-planar rectangular ducts, and hollow ring sweeps', () => {
      const res = evaluateProgram(
        `
        part smooth_pipe = circle(d: 8mm)
          |> sweep(path: [[0,0,0], [0,0,25mm], [30mm,0,25mm]], bend_r: 6mm)

        part duct_3d = rect(8mm, 6mm)
          |> sweep(path: [[0,0,0], [0,0,20mm], [25mm,0,20mm], [25mm,20mm,20mm]])

        part hollow_pipe = circle(d: 12mm)
          |> cut(circle(d: 8mm))
          |> sweep(path: [[0,0,0], [0,0,25mm], [30mm,0,25mm]], bend_r: 8mm)
      `,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(3);

        // Smooth curved pipe
        const smooth = res.parts[0];
        expect(smooth.volumeMm3).toBeGreaterThan(2200);
        expect(smooth.bbox.size[0]).toBeGreaterThan(30);
        expect(smooth.bbox.size[2]).toBeGreaterThan(25);

        // 3D non-planar rectangular duct
        const duct = res.parts[1];
        expect(duct.volumeMm3).toBeGreaterThan(2500);
        expect(duct.bbox.size[0]).toBeGreaterThan(25);
        expect(duct.bbox.size[1]).toBeGreaterThan(20);
        expect(duct.bbox.size[2]).toBeGreaterThan(20);

        // Hollow pipe volume should be strictly less than outer 12mm solid pipe
        const hollow = res.parts[2];
        const approxHollowVol = Math.PI * (6 * 6 - 4 * 4) * 52;
        expect(hollow.volumeMm3).toBeGreaterThan(approxHollowVol * 0.75);
        expect(hollow.volumeMm3).toBeLessThan(approxHollowVol * 1.25);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });
  });

  describe('Integrated Mechanical Assembly Workflow', () => {
    it('builds a multi-part NEMA17 gearbox assembly using all new stdParts cleanly', async () => {
      const code = `
        part plate = box(54mm, 54mm, 8mm)
          |> cut(nema_mount_holes("NEMA17", depth: 10mm))
          |> union(rib(length: 18mm, height: 16mm, thickness: 4mm) |> translate(x: 9mm, z: 8mm))

        part brg = bearing("608")
          |> translate(z: 8mm)

        part gear = spur_gear(teeth: 20, module: 1.5mm, thickness: 6mm, bore_d: 8mm)
          |> translate(z: 16mm)

        part bolt = hex_bolt("M4", length: 16mm)
          |> translate(x: 15.5mm, y: 15.5mm, z: 8mm)

        part nut = hex_nut("M4")
          |> translate(x: 15.5mm, y: 15.5mm, z: -4mm)

        part spacer = washer(od: 14mm, id: 8mm, h: 1mm)
          |> translate(z: 15mm)
      `;
      const res = evaluateProgram(code, { useCache: false });
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(6);
        for (const p of res.parts) {
          expect(p.volumeMm3).toBeGreaterThan(0);
          expect(p.faces.length).toBeGreaterThan(0);
          expect(p.edges.length).toBeGreaterThan(0);
        }

        const step = await exportPartsToBytes(res.rawParts, 'step');
        expect(step.filename).toBe('forma_assembly.step');
        expect(step.data.byteLength).toBeGreaterThan(5000);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });
  });
});
