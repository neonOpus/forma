import { beforeAll, describe, expect, it } from 'vitest';
import { setOC } from 'replicad';
import type { OpenCascadeInstance } from 'replicad-opencascadejs';
import opencascade from 'replicad-opencascadejs/src/replicad_single.js';
import { CAD_PRESETS } from '../../examples/presets';
import {
  FormaBuildCache,
  clearBuildCache,
  evaluateProgram,
  exportPartsToBytes,
} from '../evaluator';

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

describe('Forma B-Rep Kernel Evaluator', () => {
  describe('All CAD Presets', () => {
    for (const preset of CAD_PRESETS) {
      it(`builds preset "${preset.id}" cleanly with valid mesh & topology`, () => {
        const res = evaluateProgram(preset.code);
        try {
          const errors = res.diagnostics.filter((d) => d.severity === 'error');
          expect(errors, `Errors in preset ${preset.id}: ${JSON.stringify(errors)}`).toEqual([]);

          const expectedPartCount =
            preset.id === 'spur-gearbox'
              ? 5
              : preset.id === 'pbr-optical-housing'
                ? 4
                : preset.id === 'hex-assembly' ||
                    preset.id === 'threaded-spring' ||
                    preset.id === 'molded-snap-case'
                  ? 2
                  : 1;
          expect(res.parts.length).toBe(expectedPartCount);
          expect(res.stats.partCount).toBe(expectedPartCount);
          expect(res.stats.triangleCount).toBeGreaterThan(0);

          for (const part of res.parts) {
            expect(part.volumeMm3).toBeGreaterThan(0);
            expect(part.surfaceAreaMm2).toBeGreaterThan(0);
            expect(part.positions.length).toBeGreaterThan(0);
            expect(part.normals.length).toBe(part.positions.length);
            expect(part.indices.length).toBeGreaterThan(0);
            expect(part.indices.length % 3).toBe(0);

            const triCount = part.indices.length / 3;
            expect(part.triangleFaceIds.length).toBe(triCount);
            expect(part.faces.length).toBeGreaterThan(0);
            expect(part.edges.length).toBeGreaterThan(0);

            // Every triangle maps to a valid face index 0..faces.length-1
            for (let t = 0; t < triCount; t++) {
              const fid = part.triangleFaceIds[t];
              expect(fid).toBeGreaterThanOrEqual(0);
              expect(fid).toBeLessThan(part.faces.length);
            }

            // Every edge has valid polyline points
            for (const edge of part.edges) {
              expect(edge.points.length).toBeGreaterThanOrEqual(6);
              expect(edge.points.length % 3).toBe(0);
            }

            // Bounding box has positive extents
            expect(part.bbox.size[0]).toBeGreaterThan(0);
            expect(part.bbox.size[1]).toBeGreaterThan(0);
            expect(part.bbox.size[2]).toBeGreaterThan(0);
          }
        } finally {
          cleanupRawParts(res.rawParts);
        }
      });
    }
  });

  describe('Direct Topological Selectors & B-Rep Operations', () => {
    it('supports @edge(0) fillet and @face(0) fillet', () => {
      const base = evaluateProgram(`part b = box(30mm, 30mm, 20mm)`);
      const baseVol = base.parts[0].volumeMm3;
      cleanupRawParts(base.rawParts);

      const resEdge = evaluateProgram(`
        part b = box(30mm, 30mm, 20mm)
          |> fillet(edges: @edge(0), r: 3mm)
      `);
      try {
        expect(resEdge.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        expect(resEdge.parts[0].volumeMm3).toBeLessThan(baseVol);
        expect(resEdge.parts[0].faces.length).toBeGreaterThan(6);
      } finally {
        cleanupRawParts(resEdge.rawParts);
      }

      const resFace = evaluateProgram(`
        part b = box(30mm, 30mm, 20mm)
          |> fillet(edges: @face(0), r: 2mm)
      `);
      try {
        expect(resFace.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        expect(resFace.parts[0].volumeMm3).toBeLessThan(baseVol);
        expect(resFace.parts[0].faces.length).toBeGreaterThan(6);
      } finally {
        cleanupRawParts(resFace.rawParts);
      }
    });

    it('supports @face(n) shell and preserves outer bbox on inward shell', () => {
      const boxRes = evaluateProgram(`part b = box(40mm, 30mm, 20mm)`);
      const topFace = boxRes.parts[0].faces.find((f) => f.semantic === 'top');
      expect(topFace).toBeDefined();
      const topIdx = topFace!.index;
      const solidVol = boxRes.parts[0].volumeMm3;
      cleanupRawParts(boxRes.rawParts);

      const shellRes = evaluateProgram(`
        part b = box(40mm, 30mm, 20mm)
          |> shell(thickness: 2.5mm, open: @face(${topIdx}))
      `);
      try {
        expect(shellRes.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        expect(shellRes.parts.length).toBe(1);
        const part = shellRes.parts[0];
        expect(part.volumeMm3).toBeGreaterThan(0);
        expect(part.volumeMm3).toBeLessThan(solidVol * 0.6);
        // Inward shell preserves outer dimensions (40 x 30 x 20)
        expect(part.bbox.size[0]).toBeCloseTo(40, 1);
        expect(part.bbox.size[1]).toBeCloseTo(30, 1);
        expect(part.bbox.size[2]).toBeCloseTo(20, 1);
      } finally {
        cleanupRawParts(shellRes.rawParts);
      }
    });

    it('supports hole() on top, side, and @face(n) faces', () => {
      const baseVol = 40 * 40 * 20;
      const res = evaluateProgram(`
        part block = box(40mm, 40mm, 20mm)
          |> hole(d: 10mm, depth: 12mm, face: top, x: 5mm, y: -5mm)
          |> hole(d: 6mm, face: right, through: true)
      `);
      try {
        expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        expect(res.parts.length).toBe(1);
        expect(res.parts[0].volumeMm3).toBeGreaterThan(0);
        expect(res.parts[0].volumeMm3).toBeLessThan(baseVol - 1000);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });

    it('emits a diagnostic with span on impossible fillet while keeping the solid rendered', () => {
      const res = evaluateProgram(`
        part b = box(10mm, 10mm, 10mm)
          |> fillet(edges: all, r: 20mm)
      `);
      try {
        expect(res.diagnostics.length).toBeGreaterThan(0);
        expect(res.diagnostics[0].span.line).toBeGreaterThan(0);
        // Viewport still receives the un-filleted solid!
        expect(res.parts.length).toBe(1);
        expect(res.parts[0].volumeMm3).toBeCloseTo(1000, 0);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });
  });

  describe('Language Features, Units, Primitives & 2D Profiles', () => {
    it('evaluates for loops, user fn definitions, and units (in, cm, mm, deg, rad)', () => {
      const res = evaluateProgram(`
        param pitch = 1in
        let base_h = 1cm
        let angle_check = sin(90deg) + cos(0deg) + sin(1.57079632679rad)

        fn post(px, r = 3mm) {
          cylinder(r: r, h: 12mm)
            |> translate(x: px, z: base_h)
        }

        let posts = for i in 0..3 {
          post((i - 1) * pitch, r: angle_check)
        }

        part plate = box(80mm, 20mm, base_h)
          |> union(posts)
          |> opacity(0.85)
      `);
      try {
        expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        expect(res.parts.length).toBe(1);
        const part = res.parts[0];
        expect(part.opacity).toBeCloseTo(0.85, 2);
        // Base box volume = 80 * 20 * 10 = 16000; 3 posts of r=3, h=12 add ~1017.88 mm3
        const expectedVol = 16000 + 3 * Math.PI * 9 * 12;
        expect(part.volumeMm3).toBeCloseTo(expectedVol, -1);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });

    it('supports 2D profiles (rect, circle, polygon, slot), extrude, revolve, sphere, cone, mirror, scale, intersect, and implicit model part', () => {
      const res = evaluateProgram(`
        let a = rect(20mm, 10mm, 2mm) |> extrude(6mm)
        let b = slot(24mm, 8mm) |> extrude(4mm) |> translate(z: 6mm)
        let c = cone(r1: 8mm, r2: 3mm, h: 10mm) |> translate(x: 30mm)
        let d = sphere(d: 12mm) |> translate(x: -30mm, z: 6mm)
        let e = circle(r: 4mm) |> translate(x: 12mm) |> revolve(180deg) |> translate(y: 25mm)
        a |> union(b) |> union(c) |> union(d) |> union(e)
      `);
      try {
        expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        expect(res.parts.length).toBe(1);
        expect(res.parts[0].name).toBe('model');
        expect(res.parts[0].volumeMm3).toBeGreaterThan(1000);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });
  });

  describe('Real STEP & STL CAD Export', () => {
    it('exports valid non-empty STEP (ISO-10303-21) and binary STL for single and multi-part models', async () => {
      const hexPreset = CAD_PRESETS.find((p) => p.id === 'hex-assembly')!;
      const res = evaluateProgram(hexPreset.code);
      try {
        expect(res.rawParts.length).toBe(2);

        const stepAll = await exportPartsToBytes(res.rawParts, 'step');
        expect(stepAll.filename).toBe('forma_assembly.step');
        expect(stepAll.data.byteLength).toBeGreaterThan(500);
        const stepHeader = new TextDecoder().decode(stepAll.data.slice(0, 200));
        expect(stepHeader).toContain('ISO-10303-21');

        const stepOne = await exportPartsToBytes(res.rawParts, 'step', 'washer');
        expect(stepOne.filename).toBe('washer.step');
        expect(stepOne.data.byteLength).toBeGreaterThan(200);
        const stepOneHeader = new TextDecoder().decode(stepOne.data.slice(0, 200));
        expect(stepOneHeader).toContain('ISO-10303-21');

        const stlAll = await exportPartsToBytes(res.rawParts, 'stl');
        expect(stlAll.filename).toBe('forma_assembly.stl');
        // Binary STL: 80-byte header + 4-byte triangle count + 50 bytes per triangle
        expect(stlAll.data.byteLength).toBeGreaterThan(84);
        const view = new DataView(
          stlAll.data.buffer,
          stlAll.data.byteOffset,
          stlAll.data.byteLength
        );
        const stlTriCount = view.getUint32(80, true);
        expect(stlTriCount).toBeGreaterThan(10);
        expect(stlAll.data.byteLength).toBe(84 + stlTriCount * 50);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });
  });

  describe('v0.2 Resilient Geometric Selectors', () => {
    it('resolves edge(near: [x,y,z]) and positional edge([x,y,z]) accurately and survives upstream topology changes', () => {
      const baseVol = 30 * 30 * 20;
      const r = 3;
      const expectedSingleFilletRemoved = (1 - Math.PI / 4) * r * r * 30;

      const res = evaluateProgram(`
        part b = box(30mm, 30mm, 20mm)
          |> fillet(edges: edge(near: [15mm, 0mm, 20mm]), r: 3mm)
      `);
      try {
        expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        expect(res.parts[0].volumeMm3).toBeCloseTo(baseVol - expectedSingleFilletRemoved, 0);
        expect(res.parts[0].faces.length).toBe(7); // 6 box faces + 1 filleted edge face
      } finally {
        cleanupRawParts(res.rawParts);
      }

      // Positional edge([x, y, z]) + resilience after adding an upstream hole that shifts B-Rep indices
      const resResilient = evaluateProgram(`
        part b = box(30mm, 30mm, 20mm)
          |> hole(d: 8mm, face: top, through: true)
          |> fillet(edges: [edge(near: [15mm, 0, 20mm]), edge([-15mm, 0, 20mm])], r: 3mm)
      `);
      try {
        expect(resResilient.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        const holeVol = Math.PI * 4 * 4 * 20;
        const expectedVol = baseVol - holeVol - 2 * expectedSingleFilletRemoved;
        expect(resResilient.parts[0].volumeMm3).toBeCloseTo(expectedVol, 0);
      } finally {
        cleanupRawParts(resResilient.rawParts);
      }
    });

    it('resolves face(near: [x,y,z]) by exact surface distance even near a face corner', () => {
      // On a 40x30x20 box (x in [-20,20], y in [-15,15], z in [0,20]),
      // point [18, 12, 20] lies ON the top face (z=20), though it is closer to the right face centroid [20,0,10]
      // than to the top face centroid [0,0,20]. Exact surface distance MUST select the top face!
      const res = evaluateProgram(`
        part tray = box(40mm, 30mm, 20mm)
          |> shell(thickness: 2mm, open: face(near: [18mm, 12mm, 20mm]))
      `);
      try {
        expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        const part = res.parts[0];
        // Open top tray: outer 40x30x20 minus inner 36x26x18 cavity
        const expectedVol = 40 * 30 * 20 - 36 * 26 * 18;
        expect(part.volumeMm3).toBeCloseTo(expectedVol, -1);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });

    it('resolves edges(parallel: Z | X | Y) and edges(at_z: ...) semantic geometric filters', () => {
      const baseVol = 40 * 30 * 20;

      // Chamfer 4 vertical edges (parallel: Z) with d = 2mm -> removes 4 * (0.5 * 2 * 2 * 20) = 160 mm3
      const resParZ = evaluateProgram(`
        part b = box(40mm, 30mm, 20mm)
          |> chamfer(edges: edges(parallel: Z), d: 2mm)
      `);
      try {
        expect(resParZ.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        expect(resParZ.parts[0].volumeMm3).toBeCloseTo(baseVol - 160, 0);
      } finally {
        cleanupRawParts(resParZ.rawParts);
      }

      // Chamfer only the 2 edges along X at z = 20mm (each length 40mm): removes 2 * (0.5 * 2 * 2 * 40) = 160 mm3
      const resCombo = evaluateProgram(`
        part b = box(40mm, 30mm, 20mm)
          |> chamfer(edges: edges(parallel: X, at_z: 20mm), d: 2mm)
      `);
      try {
        expect(resCombo.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        expect(resCombo.parts[0].volumeMm3).toBeCloseTo(baseVol - 160, 0);
      } finally {
        cleanupRawParts(resCombo.rawParts);
      }

      // Fillet all edges at z = 20mm
      const resAtZ = evaluateProgram(`
        part b = box(40mm, 30mm, 20mm)
          |> fillet(edges: edges(at_z: 20mm), r: 2mm)
      `);
      try {
        expect(resAtZ.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        expect(resAtZ.parts[0].volumeMm3).toBeLessThan(baseVol - 100);
      } finally {
        cleanupRawParts(resAtZ.rawParts);
      }
    });
  });

  describe('v0.2 Custom 2D Profiles, Arbitrary Planes & Pocket Extrude', () => {
    it('builds polyline() custom polygons with optional corner_r and profile offsets', () => {
      // Pentagon house shape: base 40x20 (area 800) + roof triangle 40x12/2 (area 240) = 1040 mm2
      const resSharp = evaluateProgram(`
        part house = polyline([[0, 0], [40mm, 0], [40mm, 20mm], [20mm, 32mm], [0, 20mm]])
          |> extrude(10mm)
      `);
      try {
        expect(resSharp.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        expect(resSharp.parts[0].volumeMm3).toBeCloseTo(10400, 0);
      } finally {
        cleanupRawParts(resSharp.rawParts);
      }

      const resRounded = evaluateProgram(`
        part house = profile([[0, 0], [40mm, 0], [40mm, 20mm], [20mm, 32mm], [0, 20mm]], corner_r: 3mm)
          |> extrude(10mm)
      `);
      try {
        expect(resRounded.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        expect(resRounded.parts[0].volumeMm3).toBeLessThan(10400);
        expect(resRounded.parts[0].volumeMm3).toBeGreaterThan(10000);
        expect(resRounded.parts[0].faces.length).toBeGreaterThan(7);
      } finally {
        cleanupRawParts(resRounded.rawParts);
      }

      // Local 2D offsets x/y on rect, circle, polygon, slot
      const resOffset = evaluateProgram(`
        part p = rect(20mm, 12mm, x: 5mm, y: -3mm) |> extrude(h: 10mm, plane: XY)
      `);
      try {
        expect(resOffset.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        const bb = resOffset.parts[0].bbox;
        expect((bb.min[0] + bb.max[0]) / 2).toBeCloseTo(5, 1);
        expect((bb.min[1] + bb.max[1]) / 2).toBeCloseTo(-3, 1);
        expect(bb.size[2]).toBeCloseTo(10, 1);
      } finally {
        cleanupRawParts(resOffset.rawParts);
      }
    });

    it('extrudes on XY, XZ, YZ, on_plane(), offset/tilted arbitrary 3D planes, and negative-height pocket cuts', () => {
      // XZ and YZ planes
      const resPlanes = evaluateProgram(`
        part on_xz = rect(20mm, 10mm) |> extrude(h: 6mm, plane: XZ)
        part on_yz = circle(d: 10mm, x: 4mm, y: 2mm) |> on_plane(YZ, origin: [15mm, 0, 0]) |> extrude(8mm)
      `);
      try {
        expect(resPlanes.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        expect(resPlanes.parts.length).toBe(2);
        // on_xz: width 20 (X), height 10 (Z), extruded 6 along Y
        expect(resPlanes.parts[0].bbox.size[0]).toBeCloseTo(20, 1);
        expect(resPlanes.parts[0].bbox.size[1]).toBeCloseTo(6, 1);
        expect(resPlanes.parts[0].bbox.size[2]).toBeCloseTo(10, 1);
        // on_yz: starts at x=15, extrudes +8 along X to x=23
        expect(resPlanes.parts[1].bbox.min[0]).toBeCloseTo(15, 1);
        expect(resPlanes.parts[1].bbox.max[0]).toBeCloseTo(23, 1);
      } finally {
        cleanupRawParts(resPlanes.rawParts);
      }

      // Offset + tilted 45 deg custom 3D plane (origin, normal, u_axis)
      const resTilted = evaluateProgram(`
        part ramp = polyline([[0, 0], [30mm, 0], [30mm, 15mm], [0, 15mm]])
          |> extrude(h: 8mm, origin: [0, 0, 12mm], normal: [0, 1, 1], u_axis: [1, 0, 0])
      `);
      try {
        expect(resTilted.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        // Exact analytical volume = 30 * 15 * 8 = 3600 mm3 regardless of tilt
        expect(resTilted.parts[0].volumeMm3).toBeCloseTo(3600, 0);
        // X runs [0, 30] along u_axis
        expect(resTilted.parts[0].bbox.min[0]).toBeCloseTo(0, 1);
        expect(resTilted.parts[0].bbox.max[0]).toBeCloseTo(30, 1);
      } finally {
        cleanupRawParts(resTilted.rawParts);
      }

      // Negative-height extrude pocket cut into top face of a 40x40x20 box
      const resPocket = evaluateProgram(`
        let cutter = polyline([[-10mm, -5mm], [10mm, -5mm], [10mm, 5mm], [-10mm, 5mm]])
          |> extrude(h: -6mm, origin: [0, 0, 20mm], normal: [0, 0, 1], u_axis: [1, 0, 0], pocket: true)
        part body = box(40mm, 40mm, 20mm) |> cut(cutter)
      `);
      try {
        expect(resPocket.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        // 40*40*20 - 20*10*6 = 32000 - 1200 = 30800 mm3
        expect(resPocket.parts[0].volumeMm3).toBeCloseTo(30800, 0);
      } finally {
        cleanupRawParts(resPocket.rawParts);
      }

      // Raw negative-height extrude (without pocket flag) also cuts cleanly and has exact height 6mm
      const resNegExtrude = evaluateProgram(`
        part neg = rect(20mm, 10mm)
          |> extrude(h: -6mm, origin: [0, 0, 20mm], normal: [0, 0, 1], u_axis: [1, 0, 0])
      `);
      try {
        expect(resNegExtrude.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        expect(resNegExtrude.parts[0].bbox.min[2]).toBeCloseTo(14, 1);
        expect(resNegExtrude.parts[0].bbox.max[2]).toBeCloseTo(20, 1);
        expect(resNegExtrude.parts[0].volumeMm3).toBeCloseTo(1200, 0);
      } finally {
        cleanupRawParts(resNegExtrude.rawParts);
      }
    });
  });

  describe('v0.2 Counterbore/Countersink Holes, extrude_face, and loft', () => {
    it('supports hole() with at: [x,y,z], counterbore_d/counterbore_depth, and countersink_d', () => {
      const baseVol = 40 * 40 * 20;

      // Counterbore hole at explicit 3D point on top face
      // Main d=8 (r=4), depth=15; counterbore d=14 (r=7), depth=5
      // Volume removed = pi*7^2*5 + pi*4^2*(15-5) = pi*(245 + 160) = 405*pi ≈ 1272.345 mm3
      const resCb = evaluateProgram(`
        part plate = box(40mm, 40mm, 20mm)
          |> hole(d: 8mm, depth: 15mm, at: [6mm, -4mm, 20mm], counterbore_d: 14mm, counterbore_depth: 5mm)
      `);
      try {
        expect(resCb.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        const removed = Math.PI * 49 * 5 + Math.PI * 16 * 10;
        expect(resCb.parts[0].volumeMm3).toBeCloseTo(baseVol - removed, 0);
      } finally {
        cleanupRawParts(resCb.rawParts);
      }

      // 90-degree countersink through hole (d=6 -> r=3, countersink_d=14 -> rCs=7, csDepth=4)
      // Frustum vol = (pi * 4 / 3) * (49 + 21 + 9) = (316/3)*pi; rest of hole = pi*9*16 = 144*pi
      const resCs = evaluateProgram(`
        part plate = box(40mm, 40mm, 20mm)
          |> hole(d: 6mm, face: face(near: [0, 0, 20mm]), at: [-5mm, 5mm, 20mm], through: true, countersink_d: 14mm)
      `);
      try {
        expect(resCs.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        const csVol = ((Math.PI * 4) / 3) * (49 + 21 + 9) + Math.PI * 9 * 16;
        expect(resCs.parts[0].volumeMm3).toBeCloseTo(baseVol - csVol, 0);
      } finally {
        cleanupRawParts(resCs.rawParts);
      }

      // Countersink hole on side face (right face, auto-detected from `at: [20mm, 0, 10mm]`)
      const resSideCs = evaluateProgram(`
        part block = box(40mm, 40mm, 20mm)
          |> hole(d: 6mm, depth: 12mm, at: [20mm, 0, 10mm], countersink_d: 12mm)
      `);
      try {
        expect(resSideCs.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        // csDepth = (12 - 6)/2 = 3; frustum rCs=6, r=3, h=3 + cyl r=3, h=9
        const sideVol = ((Math.PI * 3) / 3) * (36 + 18 + 9) + Math.PI * 9 * 9;
        expect(resSideCs.parts[0].volumeMm3).toBeCloseTo(baseVol - sideVol, 0);
      } finally {
        cleanupRawParts(resSideCs.rawParts);
      }
    });

    it('supports extrude_face() positive pull, negative push, and reports non-planar faces safely', () => {
      // Positive pull (+10mm on top of 30x30x20 -> 30x30x30 = 27000 mm3)
      // Must unify coplanar side walls so NO stray horizontal seam edges remain at z=20mm!
      const resPull = evaluateProgram(`
        part b = box(30mm, 30mm, 20mm)
          |> extrude_face(face(near: [0, 0, 20mm]), distance: 10mm)
      `);
      try {
        expect(resPull.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        expect(resPull.parts[0].bbox.size[2]).toBeCloseTo(30, 1);
        expect(resPull.parts[0].volumeMm3).toBeCloseTo(27000, 0);
        expect(resPull.parts[0].faces.length).toBe(6);
        expect(resPull.parts[0].edges.length).toBe(12);
      } finally {
        cleanupRawParts(resPull.rawParts);
      }

      // Edge sharpness classification: cylinder has 1 seam + 2 sharp rims; filleted box has smooth G1 transitions
      const resEdgeKinds = evaluateProgram(`
        part cyl = cylinder(d: 20mm, h: 20mm)
        part fbox = box(30mm, 30mm, 10mm) |> fillet(edges: vertical, r: 4mm)
      `);
      try {
        expect(resEdgeKinds.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        const cylEdges = resEdgeKinds.parts[0].edges;
        expect(cylEdges.filter((e) => e.edgeKind === 'seam').length).toBe(1);
        expect(cylEdges.filter((e) => e.edgeKind === 'sharp').length).toBe(2);
        const fboxEdges = resEdgeKinds.parts[1].edges;
        expect(fboxEdges.filter((e) => e.edgeKind === 'smooth').length).toBe(8);
        expect(fboxEdges.filter((e) => e.edgeKind === 'sharp').length).toBe(16);
      } finally {
        cleanupRawParts(resEdgeKinds.rawParts);
      }

      // Regression: extrude_face() on full double-filleted motor_mount preset must complete fast with 0 deadlocks
      const mountCode = CAD_PRESETS.find((p) => p.id === 'motor-mount')!.code;
      const resMountPull = evaluateProgram(
        `${mountCode.trimEnd()}\n  |> extrude_face(face: face(near: [20mm, 0mm, 8mm]), distance: 4mm)\n`
      );
      try {
        expect(resMountPull.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        expect(resMountPull.parts.length).toBe(1);
        expect(resMountPull.parts[0].volumeMm3).toBeGreaterThan(20000);
      } finally {
        cleanupRawParts(resMountPull.rawParts);
      }

      // Negative push (-5mm on top of 30x30x20 -> 30x30x15 = 13500 mm3)
      const resPush = evaluateProgram(`
        part b = box(30mm, 30mm, 20mm)
          |> extrude_face(face(near: [0, 0, 20mm]), distance: -5mm)
      `);
      try {
        expect(resPush.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        expect(resPush.parts[0].bbox.size[2]).toBeCloseTo(15, 1);
        expect(resPush.parts[0].volumeMm3).toBeCloseTo(13500, 0);
      } finally {
        cleanupRawParts(resPush.rawParts);
      }

      // Non-planar cylindrical side face emits clean diagnostic and keeps solid rendered
      const resNonPlanar = evaluateProgram(`
        part c = cylinder(r: 10mm, h: 20mm)
          |> extrude_face(face(near: [10mm, 0, 10mm]), distance: 5mm)
      `);
      try {
        expect(resNonPlanar.diagnostics.some((d) => d.severity === 'error' && d.message.toLowerCase().includes('non-planar'))).toBe(true);
        expect(resNonPlanar.parts.length).toBe(1);
        expect(resNonPlanar.parts[0].volumeMm3).toBeCloseTo(Math.PI * 100 * 20, -1);
      } finally {
        cleanupRawParts(resNonPlanar.rawParts);
      }
    });

    it('supports loft() from square profile to circular profile', () => {
      const res = evaluateProgram(`
        part nozzle = rect(40mm, 40mm) |> loft(circle(d: 24mm), h: 35mm)
      `);
      try {
        expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        expect(res.parts.length).toBe(1);
        const part = res.parts[0];
        expect(part.bbox.size[0]).toBeCloseTo(40, 1);
        expect(part.bbox.size[1]).toBeCloseTo(40, 1);
        expect(part.bbox.size[2]).toBeCloseTo(35, 1);
        // Volume strictly between top circle cylinder (15833 mm3) and base square prism (56000 mm3)
        expect(part.volumeMm3).toBeGreaterThan(25000);
        expect(part.volumeMm3).toBeLessThan(48000);
      } finally {
        cleanupRawParts(res.rawParts);
      }

      // Also verify ruled loft matches exact 40x40x35 outer bounds
      const resRuled = evaluateProgram(`
        part nozzle = rect(40mm, 40mm) |> loft(circle(d: 24mm), h: 35mm, ruled: true)
      `);
      try {
        expect(resRuled.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        expect(resRuled.parts[0].bbox.size[0]).toBeCloseTo(40, 1);
        expect(resRuled.parts[0].bbox.size[1]).toBeCloseTo(40, 1);
        expect(resRuled.parts[0].bbox.size[2]).toBeCloseTo(35, 1);
      } finally {
        cleanupRawParts(resRuled.rawParts);
      }
    });
  });

  describe('v0.2 Real STEP Round-Trip Import (import_step)', () => {
    it('exports a solid to STEP, re-imports via import_step(), cuts a hole, and verifies exact volume', async () => {
      const src = evaluateProgram(`part block = box(40mm, 30mm, 20mm)`);
      let stepText = '';
      try {
        const exported = await exportPartsToBytes(src.rawParts, 'step');
        stepText = new TextDecoder().decode(exported.data);
        expect(stepText).toContain('ISO-10303-21');
      } finally {
        cleanupRawParts(src.rawParts);
      }

      const reimported = evaluateProgram(
        `
        part machined = import_step("roundtrip.step")
          |> hole(d: 10mm, face: top, through: true)
        `,
        { importedAssets: { 'roundtrip.step': stepText } }
      );
      try {
        expect(reimported.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        expect(reimported.parts.length).toBe(1);
        const expectedVol = 40 * 30 * 20 - Math.PI * 25 * 20;
        expect(reimported.parts[0].volumeMm3).toBeCloseTo(expectedVol, 0);
        expect(reimported.parts[0].bbox.size[0]).toBeCloseTo(40, 1);
        expect(reimported.parts[0].bbox.size[1]).toBeCloseTo(30, 1);
        expect(reimported.parts[0].bbox.size[2]).toBeCloseTo(20, 1);
      } finally {
        cleanupRawParts(reimported.rawParts);
      }
    });

    it('emits a clear helpful diagnostic when import_step() references an unloaded file', () => {
      const res = evaluateProgram(`part p = import_step("missing_gear.step")`);
      try {
        expect(res.diagnostics.length).toBeGreaterThan(0);
        expect(res.diagnostics[0].severity).toBe('error');
        expect(res.diagnostics[0].message).toContain('missing_gear.step');
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });
  });

  describe('v0.2 Incremental Build Cache & LRU Eviction', () => {
    it('reuses cached upstream solids when editing downstream fillet or secondary assembly parts', () => {
      const cache = new FormaBuildCache({ maxSolids: 32, maxMeshes: 16 });
      try {
        const codeV1 = `
          param w = 50mm
          part housing = box(w, 40mm, 24mm)
            |> hole(d: 10mm, face: top, through: true)
            |> shell(thickness: 2.5mm, open: top)
            |> fillet(edges: top, r: 0.5mm)
          part lid = box(w, 40mm, 4mm) |> translate(z: 26mm)
        `;

        const cold = evaluateProgram(codeV1, { cache });
        const housingVolV1 = cold.parts[0].volumeMm3;
        const lidVolV1 = cold.parts[1].volumeMm3;
        try {
          expect(cold.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
          expect(cold.stats.cacheHits).toBe(0);
        } finally {
          cleanupRawParts(cold.rawParts);
        }

        // Edit ONLY the downstream fillet radius on housing (upstream shell+hole hits cache!)
        // AND keep lid untouched (lid hits solid + mesh cache!)
        const codeV2 = `
          // Comment shifts all line numbers — span-stripped AST hash still hits!
          param w = 50mm
          part housing = box(w, 40mm, 24mm)
            |> hole(d: 10mm, face: top, through: true)
            |> shell(thickness: 2.5mm, open: top)
            |> fillet(edges: top, r: 1.0mm)
          part lid = box(w, 40mm, 4mm) |> translate(z: 26mm)
        `;

        const warm = evaluateProgram(codeV2, { cache });
        try {
          expect(warm.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
          expect(warm.stats.cacheHits).toBeGreaterThanOrEqual(2);
          // Housing changed because fillet radius increased (less volume)
          expect(warm.parts[0].volumeMm3).toBeLessThan(housingVolV1);
          // Lid is identical
          expect(warm.parts[1].volumeMm3).toBeCloseTo(lidVolV1, 2);
        } finally {
          cleanupRawParts(warm.rawParts);
        }

        // Changing upstream param `w` MUST invalidate cache (zero stale results!)
        const codeV3 = codeV2.replace('param w = 50mm', 'param w = 60mm');
        const invalidated = evaluateProgram(codeV3, { cache });
        try {
          expect(invalidated.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
          expect(invalidated.parts[1].volumeMm3).toBeCloseTo(60 * 40 * 4, 0);
        } finally {
          cleanupRawParts(invalidated.rawParts);
        }
      } finally {
        cache.clear();
      }
    });

    it('bounds LRU cache size and cleans up evicted WASM shapes safely', () => {
      const smallCache = new FormaBuildCache({ maxSolids: 8, maxMeshes: 8 });
      try {
        for (let i = 1; i <= 12; i++) {
          const res = evaluateProgram(`part b = box(${10 + i}mm, 10mm, 10mm)`, {
            cache: smallCache,
          });
          expect(res.parts[0].volumeMm3).toBeCloseTo((10 + i) * 100, 0);
          cleanupRawParts(res.rawParts);
        }
        expect(smallCache.solidCount).toBeLessThanOrEqual(8);
        expect(smallCache.meshCount).toBeLessThanOrEqual(8);
      } finally {
        smallCache.clear();
        expect(smallCache.solidCount).toBe(0);
        expect(smallCache.meshCount).toBe(0);
      }

      // Also verify clearBuildCache() resets global cache cleanly
      clearBuildCache();
      const fresh = evaluateProgram(`part b = box(15mm, 15mm, 15mm)`);
      try {
        expect(fresh.stats.cacheHits).toBe(0);
      } finally {
        cleanupRawParts(fresh.rawParts);
      }
      const repeated = evaluateProgram(`part b = box(15mm, 15mm, 15mm)`);
      try {
        expect(repeated.stats.cacheHits).toBeGreaterThanOrEqual(1);
        expect(repeated.parts[0].volumeMm3).toBeCloseTo(15 * 15 * 15, 0);
      } finally {
        cleanupRawParts(repeated.rawParts);
      }
      clearBuildCache();
    });
  });
});
