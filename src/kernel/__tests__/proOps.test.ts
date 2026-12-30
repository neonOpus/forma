import { beforeAll, describe, expect, it } from 'vitest';
import { setOC } from 'replicad';
import type { OpenCascadeInstance } from 'replicad-opencascadejs';
import opencascade from 'replicad-opencascadejs/src/replicad_single.js';
import { evaluateProgram, exportPartsToBytes } from '../evaluator';
import { computeSheetMetalFlatPattern, STROKE_FONT_GLYPHS } from '../proOps';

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

describe('Pro B-Rep & Sheet-Metal Kernel (Forma v0.5)', () => {
  describe('grid_pattern()', () => {
    it('creates a 3x2 rectangular array with exact expected bbox and 6x volume', () => {
      const res = evaluateProgram(
        `part pins = box(6mm, 5mm, 10mm) |> grid_pattern(cols: 3, rows: 2, dx: 15mm, dy: 12mm)`,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(1);

        const p = res.parts[0];
        // Base box: 6 x 5 x 10 = 300 mm^3 -> 6 disjoint copies = 1800 mm^3
        expect(p.volumeMm3).toBeCloseTo(6 * 5 * 10 * 6, 0);

        // X spans [-3, 3 + 2*15] = [-3, 33] -> 36mm
        expect(p.bbox.min[0]).toBeCloseTo(-3, 2);
        expect(p.bbox.max[0]).toBeCloseTo(33, 2);
        expect(p.bbox.size[0]).toBeCloseTo(36, 2);

        // Y spans [-2.5, 2.5 + 1*12] = [-2.5, 14.5] -> 17mm
        expect(p.bbox.min[1]).toBeCloseTo(-2.5, 2);
        expect(p.bbox.max[1]).toBeCloseTo(14.5, 2);
        expect(p.bbox.size[1]).toBeCloseTo(17, 2);

        // Z unchanged: [0, 10]
        expect(p.bbox.min[2]).toBeCloseTo(0, 2);
        expect(p.bbox.max[2]).toBeCloseTo(10, 2);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });

    it('supports center: true, overlapping fusion, clamping <= 144 copies, and cutting grid holes', () => {
      const centered = evaluateProgram(
        `
        part centered_grid = cylinder(d: 4mm, h: 10mm)
          |> grid_pattern(cols: 3, rows: 2, dx: 15mm, dy: 12mm, center: true)
        part plate = box(50mm, 34mm, 6mm)
          |> cut(cylinder(d: 4mm, h: 10mm) |> translate(z: -2mm) |> grid_pattern(3, 2, 15mm, 12mm, center: true))
      `,
        { useCache: false }
      );
      try {
        expect(centered.diagnostics).toEqual([]);
        const g = centered.parts[0];
        // Centered: X in [-15-2, 15+2] = [-17, 17], Y in [-6-2, 6+2] = [-8, 8]
        expect(g.bbox.min[0]).toBeCloseTo(-17, 1);
        expect(g.bbox.max[0]).toBeCloseTo(17, 1);
        expect(g.bbox.min[1]).toBeCloseTo(-8, 1);
        expect(g.bbox.max[1]).toBeCloseTo(8, 1);
        expect(g.volumeMm3).toBeCloseTo(6 * Math.PI * 4 * 10, 0);

        const plate = centered.parts[1];
        const expectedPlateVol = 50 * 34 * 6 - 6 * Math.PI * 4 * 6;
        expect(plate.volumeMm3).toBeCloseTo(expectedPlateVol, 0);
      } finally {
        cleanupRawParts(centered.rawParts);
      }

      // Overlapping grid fuses cleanly without double-counting overlap volume
      const overlap = evaluateProgram(
        `part fused = box(10mm, 10mm, 4mm) |> grid_pattern(cols: 2, rows: 2, dx: 6mm, dy: 6mm)`,
        { useCache: false }
      );
      try {
        expect(overlap.diagnostics).toEqual([]);
        // Merged footprint is 16 x 16 x 4 = 1024 mm^3
        expect(overlap.parts[0].bbox.size[0]).toBeCloseTo(16, 1);
        expect(overlap.parts[0].bbox.size[1]).toBeCloseTo(16, 1);
        expect(overlap.parts[0].volumeMm3).toBeCloseTo(16 * 16 * 4, 0);
      } finally {
        cleanupRawParts(overlap.rawParts);
      }

      // Clamping: 20 x 20 = 400 copies clamped to <= 144 (12 x 12 = 144)
      const clamped = evaluateProgram(
        `part big = box(2mm, 2mm, 2mm) |> grid_pattern(cols: 20, rows: 20, dx: 5mm, dy: 5mm)`,
        { useCache: false }
      );
      try {
        expect(clamped.diagnostics).toEqual([]);
        // Single cube volume = 8mm^3, clamped <= 144 copies -> volume <= 144 * 8 = 1152mm^3
        expect(clamped.parts[0].volumeMm3).toBeCloseTo(144 * 8, 0);
      } finally {
        cleanupRawParts(clamped.rawParts);
      }
    });
  });

  describe('text_3d() & text_emboss()', () => {
    it('builds watertight 3D text "FORMA 05" with exact depth, centered XY, and engraves/embosses cleanly', async () => {
      const res = evaluateProgram(
        `
        part label = text_3d("FORMA 05", size: 8mm, depth: 2mm)
        part engraved = box(70mm, 20mm, 10mm)
          |> cut(text_3d("FORMA 05", size: 8mm, depth: 2mm) |> translate(z: 8.5mm))
        part embossed = box(70mm, 20mm, 8mm)
          |> union(text_emboss("FORMA", size: 8mm, depth: 1.5mm) |> translate(z: 8mm))
      `,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(3);

        const label = res.parts[0];
        expect(label.volumeMm3).toBeGreaterThan(20);
        // Exact depth = 2mm resting on Z = 0
        expect(label.bbox.min[2]).toBeCloseTo(0, 2);
        expect(label.bbox.max[2]).toBeCloseTo(2, 2);
        expect(label.bbox.size[2]).toBeCloseTo(2, 2);
        // Height ≈ 8mm, centered in XY
        expect(label.bbox.size[1]).toBeCloseTo(8, 0.2);
        expect((label.bbox.min[0] + label.bbox.max[0]) / 2).toBeCloseTo(0, 1);
        expect((label.bbox.min[1] + label.bbox.max[1]) / 2).toBeCloseTo(0, 1);

        // Engraved box volume strictly less than raw 70*20*10 = 14000 mm^3
        const engraved = res.parts[1];
        expect(engraved.volumeMm3).toBeLessThan(70 * 20 * 10 - 10);
        expect(engraved.volumeMm3).toBeGreaterThan(70 * 20 * 10 - label.volumeMm3 * 1.1);

        // Embossed box volume strictly greater than raw 70*20*8 = 11200 mm^3
        const embossed = res.parts[2];
        expect(embossed.volumeMm3).toBeGreaterThan(70 * 20 * 8 + 10);
        expect(embossed.bbox.max[2]).toBeCloseTo(9.5, 1);

        // STEP export succeeds cleanly
        const step = await exportPartsToBytes([res.rawParts[0]], 'step');
        expect(step.data.byteLength).toBeGreaterThan(1000);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });

    it('covers all required glyphs (A-Z, 0-9, -, _, ., /, :, +, ×, space) with positive watertight volume', () => {
      const requiredChars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_./:+× ';
      for (const ch of Array.from(requiredChars)) {
        expect(STROKE_FONT_GLYPHS[ch]).toBeDefined();
      }

      const res = evaluateProgram(
        `
        part alpha = text_3d("ABCDEFGHIJKLM", size: 6mm, depth: 1.5mm)
        part alpha2 = text_3d("NOPQRSTUVWXYZ", size: 6mm, depth: 1.5mm)
        part nums_sym = text_3d("0123456789-_./:+×", size: 6mm, depth: 1.5mm)
      `,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(3);
        for (const p of res.parts) {
          expect(p.volumeMm3).toBeGreaterThan(10);
          expect(p.bbox.size[2]).toBeCloseTo(1.5, 2);
        }
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });
  });

  describe('helix()', () => {
    it('builds a watertight 3D helical spring with expected outer diameter, height, and analytical volume', async () => {
      const res = evaluateProgram(
        `part spring = helix(radius: 10mm, pitch: 5mm, turns: 3, wire_d: 2mm)`,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(1);

        const p = res.parts[0];
        // Outer diameter ≈ 2 * radius + wire_d = 22mm
        expect(p.bbox.size[0]).toBeCloseTo(22, 0.5);
        expect(p.bbox.size[1]).toBeCloseTo(22, 0.5);
        // Height ≈ pitch * turns + wire_d = 17mm
        expect(p.bbox.size[2]).toBeCloseTo(17, 0.5);

        // Analytical helical arc length L = turns * sqrt((2*pi*R)^2 + pitch^2)
        // Volume = pi * (wire_d / 2)^2 * L ≈ 594 mm^3
        const arcLen = 3 * Math.hypot(2 * Math.PI * 10, 5);
        const expectedVol = Math.PI * 1 * 1 * arcLen;
        expect(p.volumeMm3).toBeGreaterThan(expectedVol * 0.9);
        expect(p.volumeMm3).toBeLessThan(expectedVol * 1.1);
        expect(p.faces.length).toBeGreaterThan(0);

        const step = await exportPartsToBytes(res.rawParts, 'step');
        expect(step.data.byteLength).toBeGreaterThan(1000);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });
  });

  describe('thread()', () => {
    it('builds a printable 60-deg ISO metric thread fast (<250ms), watertight, and exports to STEP & STL', async () => {
      const t0 = performance.now();
      const res = evaluateProgram(
        `part screw = thread(d: 10mm, pitch: 1.5mm, length: 9mm)`,
        { useCache: false }
      );
      const elapsedMs = performance.now() - t0;

      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(1);
        expect(res.stats.evalMs).toBeLessThan(250);
        expect(elapsedMs).toBeLessThan(1500);

        const p = res.parts[0];
        // Major OD ≈ 10mm, length = 9mm resting on Z = 0
        expect(p.bbox.size[0]).toBeCloseTo(10, 0.3);
        expect(p.bbox.size[1]).toBeCloseTo(10, 0.3);
        expect(p.bbox.min[2]).toBeCloseTo(0, 0.1);
        expect(p.bbox.max[2]).toBeCloseTo(9, 0.1);
        expect(p.bbox.size[2]).toBeCloseTo(9, 0.1);

        // Volume must lie strictly between core cylinder and full major cylinder
        const rCore = (10 - 1.0825 * 1.5) / 2;
        const coreVol = Math.PI * rCore * rCore * 9;
        const majorVol = Math.PI * 5 * 5 * 9;
        expect(p.volumeMm3).toBeGreaterThan(coreVol);
        expect(p.volumeMm3).toBeLessThan(majorVol);

        const step = await exportPartsToBytes(res.rawParts, 'step');
        expect(step.data.byteLength).toBeGreaterThan(2000);
        const stepText = new TextDecoder().decode(step.data);
        expect(stepText).toContain('ISO-10303-21;');

        const stl = await exportPartsToBytes(res.rawParts, 'stl');
        expect(stl.data.byteLength).toBeGreaterThan(1000);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });

    it('cuts printable female threads with internal: true (+0.25mm clearance) into a hex nut cleanly', () => {
      const res = evaluateProgram(
        `
        part raw_nut = polygon(6, r: 9.2mm) |> extrude(8.4mm)
        part threaded_nut = polygon(6, r: 9.2mm)
          |> extrude(8.4mm)
          |> cut(thread(d: 10mm, pitch: 1.5mm, length: 12mm, internal: true) |> translate(z: -1.5mm))
        part raw_iso_nut = hex_nut("M10")
        part iso_nut_threaded = hex_nut("M10")
          |> cut(thread(d: 10mm, pitch: 1.5mm, length: 12mm, internal: true) |> translate(z: -1.5mm))
      `,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(4);

        const rawNut = res.parts[0];
        const threadedNut = res.parts[1];
        const rawIsoNut = res.parts[2];
        const isoNutThreaded = res.parts[3];

        // Cutting female M10 thread (+0.25mm radial clearance) removes core + thread groove volume
        const rMajorInternal = 10 / 2 + 0.25;
        const rCoreInternal = (10 - 1.0825 * 1.5) / 2 + 0.25;
        const minRemoved = Math.PI * rCoreInternal * rCoreInternal * 8.4;
        const maxRemoved = Math.PI * rMajorInternal * rMajorInternal * 8.4;
        const removed = rawNut.volumeMm3 - threadedNut.volumeMm3;

        expect(removed).toBeGreaterThan(minRemoved);
        expect(removed).toBeLessThan(maxRemoved);
        expect(threadedNut.volumeMm3).toBeGreaterThan(0);

        // On ISO M10 nut (10.0mm bore), the +0.25mm radial clearance cuts real helical grooves into the bore wall
        expect(isoNutThreaded.volumeMm3).toBeGreaterThan(0);
        expect(isoNutThreaded.volumeMm3).toBeLessThan(rawIsoNut.volumeMm3 - 5);
      } finally {
        cleanupRawParts(res.rawParts);
      }

      // Default thread() (M10 x 1.5 x 12mm) + M6 + left-hand thread compile fast with 0 diagnostics
      const extras = evaluateProgram(
        `
        part def_thread = thread()
        part m6 = thread(d: 6mm, pitch: 1mm, length: 8mm)
        part lh = thread(d: 8mm, pitch: 1.25mm, length: 8mm, left_hand: true)
      `,
        { useCache: false }
      );
      try {
        expect(extras.diagnostics).toEqual([]);
        expect(extras.parts.length).toBe(3);
        expect(extras.parts[0].bbox.size[0]).toBeCloseTo(10, 0.3);
        expect(extras.parts[0].bbox.size[2]).toBeCloseTo(12, 0.1);
        expect(extras.parts[1].bbox.size[0]).toBeCloseTo(6, 0.3);
        expect(extras.parts[1].bbox.size[2]).toBeCloseTo(8, 0.1);
        expect(extras.parts[2].bbox.size[0]).toBeCloseTo(8, 0.3);
      } finally {
        cleanupRawParts(extras.rawParts);
      }
    });
  });

  describe('split_body()', () => {
    it('slices box(40, 40, 20) along XY at 8mm into exact 12800 mm^3 (below) and 19200 mm^3 (above)', () => {
      const res = evaluateProgram(
        `
        part lower = box(40mm, 40mm, 20mm) |> split_body(plane: XY, at: 8mm, keep: "below")
        part upper = box(40mm, 40mm, 20mm) |> split_body(plane: XY, at: 8mm, keep: "above")
      `,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(2);

        const lower = res.parts[0];
        expect(lower.volumeMm3).toBeCloseTo(12800, 1);
        expect(lower.bbox.size[0]).toBeCloseTo(40, 2);
        expect(lower.bbox.size[1]).toBeCloseTo(40, 2);
        expect(lower.bbox.min[2]).toBeCloseTo(0, 2);
        expect(lower.bbox.max[2]).toBeCloseTo(8, 2);
        expect(lower.bbox.size[2]).toBeCloseTo(8, 2);

        const upper = res.parts[1];
        expect(upper.volumeMm3).toBeCloseTo(19200, 1);
        expect(upper.bbox.size[0]).toBeCloseTo(40, 2);
        expect(upper.bbox.size[1]).toBeCloseTo(40, 2);
        expect(upper.bbox.min[2]).toBeCloseTo(8, 2);
        expect(upper.bbox.max[2]).toBeCloseTo(20, 2);
        expect(upper.bbox.size[2]).toBeCloseTo(12, 2);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });

    it('supports XZ and YZ datum planes and synonym keep labels (top/bottom/positive/negative)', () => {
      const res = evaluateProgram(
        `
        part half_x = box(40mm, 20mm, 10mm) |> split_body(plane: YZ, at: 5mm, keep: "positive")
        part half_y = box(40mm, 20mm, 10mm) |> split_body(plane: XZ, at: -2mm, keep: "negative")
      `,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        // YZ at x=5 keeps x in [5, 20] -> 15 * 20 * 10 = 3000 mm^3
        expect(res.parts[0].volumeMm3).toBeCloseTo(3000, 1);
        expect(res.parts[0].bbox.min[0]).toBeCloseTo(5, 2);
        expect(res.parts[0].bbox.max[0]).toBeCloseTo(20, 2);

        // XZ at y=-2 keeps y in [-10, -2] -> 40 * 8 * 10 = 3200 mm^3
        expect(res.parts[1].volumeMm3).toBeCloseTo(3200, 1);
        expect(res.parts[1].bbox.min[1]).toBeCloseTo(-10, 2);
        expect(res.parts[1].bbox.max[1]).toBeCloseTo(-2, 2);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });
  });

  describe('sheet_metal() & computeSheetMetalFlatPattern()', () => {
    it('builds exact bent U-channel, L-bracket, and 4-flange tray with concentric bend arcs', async () => {
      const res = evaluateProgram(
        `
        part u_chan = sheet_metal(thickness: 2mm, base_w: 60mm, base_d: 40mm, flange_h: 18mm, sides: "U")
        part l_brkt = sheet_metal(thickness: 2mm, base_w: 60mm, base_d: 40mm, flange_h: 18mm, sides: "L")
        part tray = sheet_metal(thickness: 1.5mm, base_w: 80mm, base_d: 60mm, flange_h: 16mm, sides: "tray")
      `,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(3);

        // U-channel: thickness=2, bend_r=3 (default 1.5*t), rOut=5
        const t = 2;
        const ri = 3;
        const ro = ri + t; // 5
        const uExpectedVol =
          40 * t * ((60 - 2 * ro) + 2 * (18 - ro) + (Math.PI / 2) * (2 * ri + t));

        const u = res.parts[0];
        expect(u.bbox.size[0]).toBeCloseTo(60, 1);
        expect(u.bbox.size[1]).toBeCloseTo(40, 1);
        expect(u.bbox.min[2]).toBeCloseTo(0, 1);
        expect(u.bbox.max[2]).toBeCloseTo(18, 1);
        expect(u.volumeMm3).toBeCloseTo(uExpectedVol, 0);

        // L-bracket analytical volume
        const lExpectedVol =
          40 * t * ((60 - ro) + (18 - ro) + (Math.PI / 4) * (2 * ri + t));
        const l = res.parts[1];
        expect(l.bbox.size[0]).toBeCloseTo(60, 1);
        expect(l.bbox.size[1]).toBeCloseTo(40, 1);
        expect(l.bbox.min[2]).toBeCloseTo(0, 1);
        expect(l.bbox.max[2]).toBeCloseTo(18, 1);
        expect(l.volumeMm3).toBeCloseTo(lExpectedVol, 0);

        // 4-sided tray
        const tray = res.parts[2];
        expect(tray.bbox.size[0]).toBeCloseTo(80, 1);
        expect(tray.bbox.size[1]).toBeCloseTo(60, 1);
        expect(tray.bbox.min[2]).toBeCloseTo(0, 1);
        expect(tray.bbox.max[2]).toBeCloseTo(16, 1);
        expect(tray.volumeMm3).toBeGreaterThan(80 * 60 * 1.5);

        const step = await exportPartsToBytes(res.rawParts, 'step');
        expect(step.data.byteLength).toBeGreaterThan(3000);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });

    it('computeSheetMetalFlatPattern() matches exact K-factor bend allowance & flat blank math', () => {
      // U-channel: t=2, base_w=60, base_d=40, flange_h=18, bend_r=3, sides="U", kFactor=0.42
      const uFlat = computeSheetMetalFlatPattern(2, 60, 40, 18, 3, 'U', 0.42);
      const expectedBA = (Math.PI / 2) * (3 + 0.42 * 2); // 6.03185789...
      const expectedOSSB = 3 + 2; // 5
      const expectedBD = 2 * expectedOSSB - expectedBA; // 3.9681421...
      const expectedFlatW = 60 + 2 * 18 - 2 * expectedBD; // 88.063715...

      expect(uFlat.bendCount).toBe(2);
      expect(uFlat.bendAllowanceMm).toBeCloseTo(expectedBA, 6);
      expect(uFlat.outsideSetbackMm).toBeCloseTo(expectedOSSB, 6);
      expect(uFlat.bendDeductionMm).toBeCloseTo(expectedBD, 6);
      expect(uFlat.flatWidthMm).toBeCloseTo(expectedFlatW, 6);
      expect(uFlat.flatDepthMm).toBeCloseTo(40, 6);
      // Cross-check identity: straight bottom + 2 straight flanges + 2 * BA === flatWidthMm
      expect((60 - 2 * 5) + 2 * (18 - 5) + 2 * expectedBA).toBeCloseTo(uFlat.flatWidthMm, 6);

      // L-bracket (1 bend along X, default kFactor = 0.42)
      const lFlat = computeSheetMetalFlatPattern(2, 60, 40, 18, 3, 'L');
      expect(lFlat.bendCount).toBe(1);
      expect(lFlat.flatWidthMm).toBeCloseTo(60 + 18 - expectedBD, 6);
      expect(lFlat.flatDepthMm).toBeCloseTo(40, 6);

      // 4-flange tray (2 bends along X + 2 bends along Y)
      const trayFlat = computeSheetMetalFlatPattern(1.5, 80, 60, 16, 2.25, 'tray', 0.42);
      const trayBA = (Math.PI / 2) * (2.25 + 0.42 * 1.5);
      const trayBD = 2 * (2.25 + 1.5) - trayBA;
      expect(trayFlat.bendCount).toBe(4);
      expect(trayFlat.flatWidthMm).toBeCloseTo(80 + 2 * 16 - 2 * trayBD, 6);
      expect(trayFlat.flatDepthMm).toBeCloseTo(60 + 2 * 16 - 2 * trayBD, 6);
      expect(trayFlat.blankAreaMm2).toBeCloseTo(trayFlat.flatWidthMm * trayFlat.flatDepthMm, 4);
    });
  });

  describe('Edge Cases & Integrated Pro Workflow', () => {
    it('handles empty text and out-of-bounds split_body cleanly with error diagnostics', () => {
      const emptyText = evaluateProgram(`part bad = text_3d("   ")`, { useCache: false });
      try {
        expect(emptyText.diagnostics.some((d) => d.severity === 'error')).toBe(true);
      } finally {
        cleanupRawParts(emptyText.rawParts);
      }

      const outOfBounds = evaluateProgram(
        `
        part kept = box(20mm, 20mm, 10mm) |> split_body(plane: XY, at: 25mm, keep: "below")
        part empty_half = box(20mm, 20mm, 10mm) |> split_body(plane: XY, at: 25mm, keep: "above")
      `,
        { useCache: false }
      );
      try {
        expect(outOfBounds.parts[0].volumeMm3).toBeCloseTo(4000, 1);
        expect(outOfBounds.diagnostics.some((d) => d.severity === 'error')).toBe(true);
      } finally {
        cleanupRawParts(outOfBounds.rawParts);
      }
    });

    it('combines sheet_metal, grid_pattern vent holes, embossed text_3d, and split_body cleanly', async () => {
      const code = `
        part enclosure = sheet_metal(thickness: 2mm, base_w: 70mm, base_d: 50mm, flange_h: 18mm, sides: "U")
          |> cut(
            cylinder(d: 3mm, h: 6mm)
              |> translate(z: -2mm)
              |> grid_pattern(cols: 4, rows: 3, dx: 10mm, dy: 8mm, center: true)
          )
          |> union(
            text_3d("V0.5", size: 6mm, depth: 1mm)
              |> translate(y: 16mm, z: 2mm)
          )
        part cutaway = enclosure |> split_body(plane: YZ, at: 0mm, keep: "above")
      `;
      const res = evaluateProgram(code, { useCache: false });
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(2);
        expect(res.parts[0].volumeMm3).toBeGreaterThan(0);
        expect(res.parts[1].volumeMm3).toBeGreaterThan(0);
        expect(res.parts[1].volumeMm3).toBeLessThan(res.parts[0].volumeMm3 * 0.6);

        const step = await exportPartsToBytes(res.rawParts, 'step');
        expect(step.data.byteLength).toBeGreaterThan(5000);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });
  });
});
