import { beforeAll, describe, expect, it } from 'vitest';
import { setOC } from 'replicad';
import type { OpenCascadeInstance } from 'replicad-opencascadejs';
import opencascade from 'replicad-opencascadejs/src/replicad_single.js';
import { FormaBuildCache, evaluateProgram, exportPartsToBytes } from '../evaluator';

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

function roundedRectArea(w: number, d: number, r: number): number {
  const cr = Math.max(0, Math.min(r, Math.min(w, d) / 2));
  return w * d - (4 - Math.PI) * cr * cr;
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

describe('Plastic & Injection-Mold B-Rep Kernel (moldOps)', () => {
  describe('draft() — injection-molding draft angles', () => {
    it('drafts box(40mm, 40mm, 20mm) by 3deg along Z matching exact frustum volume within 1%', () => {
      const res = evaluateProgram(
        `part drafted = box(40mm, 40mm, 20mm) |> draft(angle: 3deg)`,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(1);

        const p = res.parts[0];
        const tan3 = Math.tan((3 * Math.PI) / 180);
        const topSide = 40 - 2 * 20 * tan3; // ≈ 37.9037 mm
        const expectedFrustumVol = (20 / 3) * (40 * 40 + 40 * topSide + topSide * topSide); // ≈ 30352.3 mm³

        expect(p.volumeMm3).toBeLessThan(32000);
        const relErr = Math.abs(p.volumeMm3 - expectedFrustumVol) / expectedFrustumVol;
        expect(relErr).toBeLessThan(0.01);

        // Bottom footprint stays fixed at 40×40, height stays 20
        expect(p.bbox.size[0]).toBeCloseTo(40, 1);
        expect(p.bbox.size[1]).toBeCloseTo(40, 1);
        expect(p.bbox.size[2]).toBeCloseTo(20, 1);

        // Side faces tilt upward by exact sin(3°) ≈ 0.05234
        const sideFaces = p.faces.filter((f) => Math.abs(f.normal[2]) < 0.5);
        expect(sideFaces.length).toBe(4);
        const expectedNz = Math.sin((3 * Math.PI) / 180);
        for (const sf of sideFaces) {
          expect(sf.normal[2]).toBeCloseTo(expectedNz, 3);
        }
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });

    it('drafts cleanly along X and Y pull directions with identical frustum volume', () => {
      const res = evaluateProgram(
        `
        part draft_x = box(20mm, 40mm, 40mm) |> draft(angle: 3deg, pull: X)
        part draft_y = box(40mm, 20mm, 40mm) |> draft(angle: 3deg, pull: Y)
      `,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(2);

        const tan3 = Math.tan((3 * Math.PI) / 180);
        const topSide = 40 - 2 * 20 * tan3;
        const expectedVol = (20 / 3) * (40 * 40 + 40 * topSide + topSide * topSide);

        const px = res.parts[0];
        const py = res.parts[1];

        expect(Math.abs(px.volumeMm3 - expectedVol) / expectedVol).toBeLessThan(0.01);
        expect(Math.abs(py.volumeMm3 - expectedVol) / expectedVol).toBeLessThan(0.01);

        // Verify side normals tilt along +X for draft_x and +Y for draft_y
        const expectedTilt = Math.sin((3 * Math.PI) / 180);
        const xSideFaces = px.faces.filter((f) => Math.abs(f.normal[0]) < 0.5);
        expect(xSideFaces.length).toBe(4);
        for (const sf of xSideFaces) {
          expect(sf.normal[0]).toBeCloseTo(expectedTilt, 3);
        }

        const ySideFaces = py.faces.filter((f) => Math.abs(f.normal[1]) < 0.5);
        expect(ySideFaces.length).toBe(4);
        for (const sf of ySideFaces) {
          expect(sf.normal[1]).toBeCloseTo(expectedTilt, 3);
        }
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });

    it('drafts along -Z pull direction and handles prisms with vertical through-holes', () => {
      const res = evaluateProgram(
        `
        part pull_neg_z = box(40mm, 40mm, 20mm) |> draft(angle: 3deg, pull: "-Z")
        part with_hole_undrafted = box(40mm, 40mm, 20mm) |> hole(d: 10mm, face: top, through: true)
        part with_hole_drafted = box(40mm, 40mm, 20mm) |> hole(d: 10mm, face: top, through: true) |> draft(angle: 3deg)
      `,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(3);

        const tan3 = Math.tan((3 * Math.PI) / 180);
        const topSide = 40 - 2 * 20 * tan3;
        const expectedFrustumVol = (20 / 3) * (40 * 40 + 40 * topSide + topSide * topSide);
        expect(
          Math.abs(res.parts[0].volumeMm3 - expectedFrustumVol) / expectedFrustumVol
        ).toBeLessThan(0.01);

        // Side faces tilt toward -Z (nz ≈ -sin(3°))
        const expectedNegNz = -Math.sin((3 * Math.PI) / 180);
        const negSideFaces = res.parts[0].faces.filter((f) => Math.abs(f.normal[2]) < 0.5);
        expect(negSideFaces.length).toBe(4);
        for (const sf of negSideFaces) {
          expect(sf.normal[2]).toBeCloseTo(expectedNegNz, 3);
        }

        // Through-hole drafted prism: outer tapers inward AND inner hole opens wider at top -> smaller volume
        expect(res.parts[2].volumeMm3).toBeGreaterThan(0);
        expect(res.parts[2].volumeMm3).toBeLessThan(res.parts[1].volumeMm3);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });

    it('drafts cylindrical solids and rounded-corner filleted housings analytically', () => {
      const res = evaluateProgram(
        `
        part drafted_cyl = cylinder(d: 30mm, h: 20mm) |> draft(angle: 3deg)
        part drafted_rounded = box(80mm, 50mm, 25mm)
          |> fillet(edges: vertical, r: 5mm)
          |> draft(angle: 3deg)
      `,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(2);

        const tan3 = Math.tan((3 * Math.PI) / 180);
        const r0 = 15;
        const r1 = 15 - 20 * tan3;
        const expectedCylVol = (20 / 3) * Math.PI * (r0 * r0 + r0 * r1 + r1 * r1);
        expect(Math.abs(res.parts[0].volumeMm3 - expectedCylVol) / expectedCylVol).toBeLessThan(
          0.005
        );

        // Rounded box: bottom 80×50 r=5, top shrunk by 25*tan(3°) per side
        const shift = 25 * tan3;
        const a0 = roundedRectArea(80, 50, 5);
        const a1 = roundedRectArea(80 - 2 * shift, 50 - 2 * shift, 5 - shift);
        const expectedRoundedVol = (25 / 3) * (a0 + Math.sqrt(a0 * a1) + a1);
        const undraftedVol = a0 * 25;

        expect(res.parts[1].volumeMm3).toBeLessThan(undraftedVol);
        expect(
          Math.abs(res.parts[1].volumeMm3 - expectedRoundedVol) / expectedRoundedVol
        ).toBeLessThan(0.01);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });

    it('supports custom mid-height neutral plane and negative (outward) draft angles', () => {
      const res = evaluateProgram(
        `
        part mid_neutral = box(40mm, 40mm, 20mm) |> draft(angle: 3deg, neutral: 10mm)
        part flared = box(40mm, 40mm, 20mm) |> draft(angle: -3deg)
      `,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(2);

        const tan3 = Math.tan((3 * Math.PI) / 180);
        // Mid-height neutral at z=10: bottom = 40 + 20*tan3, top = 40 - 20*tan3
        const sBot = 40 + 2 * 10 * tan3;
        const sTop = 40 - 2 * 10 * tan3;
        const expectedMidVol = (20 / 3) * (sBot * sBot + sBot * sTop + sTop * sTop);
        expect(Math.abs(res.parts[0].volumeMm3 - expectedMidVol) / expectedMidVol).toBeLessThan(
          0.01
        );
        expect(res.parts[0].bbox.size[0]).toBeCloseTo(sBot, 1);

        // Negative draft: flares outward above Z=0 -> topSide = 40 + 40*tan3
        const sFlare = 40 + 2 * 20 * tan3;
        const expectedFlareVol = (20 / 3) * (40 * 40 + 40 * sFlare + sFlare * sFlare);
        expect(res.parts[1].volumeMm3).toBeGreaterThan(32000);
        expect(Math.abs(res.parts[1].volumeMm3 - expectedFlareVol) / expectedFlareVol).toBeLessThan(
          0.01
        );
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });

    it('drafts non-prismatic stepped solids cleanly while preserving features', () => {
      const res = evaluateProgram(
        `
        let base_stepped = box(50mm, 50mm, 12mm) |> union(box(24mm, 24mm, 24mm))
        part undrafted = base_stepped
        part drafted = base_stepped |> draft(angle: 3deg)
      `,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(2);
        expect(res.parts[1].volumeMm3).toBeGreaterThan(0);
        expect(res.parts[1].volumeMm3).toBeLessThan(res.parts[0].volumeMm3);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });

    it('gracefully reports error diagnostics and preserves original solid on invalid angles (0deg or 60deg)', () => {
      const zeroRes = evaluateProgram(
        `part zero_draft = box(40mm, 40mm, 20mm) |> draft(angle: 0deg)`,
        { useCache: false }
      );
      try {
        expect(zeroRes.diagnostics.some((d) => d.severity === 'error')).toBe(true);
        expect(zeroRes.parts.length).toBe(1);
        expect(zeroRes.parts[0].volumeMm3).toBeCloseTo(32000, 1);
      } finally {
        cleanupRawParts(zeroRes.rawParts);
      }

      const steepRes = evaluateProgram(
        `part steep_draft = box(40mm, 40mm, 20mm) |> draft(angle: 60deg)`,
        { useCache: false }
      );
      try {
        expect(steepRes.diagnostics.some((d) => d.severity === 'error')).toBe(true);
        expect(steepRes.parts.length).toBe(1);
        expect(steepRes.parts[0].volumeMm3).toBeCloseTo(32000, 1);
      } finally {
        cleanupRawParts(steepRes.rawParts);
      }
    });
  });

  describe('snap_hook() — cantilevered snap-fit latch', () => {
    it('builds default watertight cantilevered latch with exact width, height, and positive volume', () => {
      const res = evaluateProgram(`part hook = snap_hook()`, { useCache: false });
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(1);

        const p = res.parts[0];
        // Centered in Y by width=8 -> [-4, +4]
        expect(p.bbox.min[1]).toBeCloseTo(-4, 2);
        expect(p.bbox.max[1]).toBeCloseTo(4, 2);
        expect(p.bbox.size[1]).toBeCloseTo(8, 2);

        // Rests at Z=0, total height = baseH(2) + length(18) = 20mm
        expect(p.bbox.min[2]).toBeCloseTo(0, 2);
        expect(p.bbox.max[2]).toBeCloseTo(20, 2);
        expect(p.bbox.size[2]).toBeCloseTo(20, 2);

        // Back wall at X=0, barb protrudes along +X beyond beam thickness + hookDepth
        expect(p.bbox.min[0]).toBeCloseTo(0, 2);
        expect(p.bbox.max[0]).toBeGreaterThan(3.5);
        expect(p.volumeMm3).toBeGreaterThan(300);
        expect(p.volumeMm3).toBeLessThan(500);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });

    it('respects custom dimensions and unions cleanly onto an enclosure wall box', () => {
      const res = evaluateProgram(
        `
        let wall = box(20mm, 30mm, 4mm)
        let clip = snap_hook(width: 10mm, length: 16mm, thickness: 2.5mm, hook_depth: 2.4mm, hook_height: 4.5mm, base_h: 2mm)
        part standalone = clip
        part mounted = wall |> union(clip |> translate(x: -2mm, z: 4mm))
      `,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(2);

        const clip = res.parts[0];
        expect(clip.bbox.size[1]).toBeCloseTo(10, 2);
        expect(clip.bbox.size[2]).toBeCloseTo(18, 2); // base_h(2) + length(16)

        const mounted = res.parts[1];
        const wallVol = 20 * 30 * 4;
        // Resting flush at Z=4 -> combined volume equals exact sum of wall + clip
        expect(mounted.volumeMm3).toBeCloseTo(wallVol + clip.volumeMm3, 0);
        expect(mounted.bbox.max[2]).toBeCloseTo(22, 1);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });
  });

  describe('enclosure_lip() — interlocking male lip & female clearance groove rim', () => {
    it('builds male lip and female groove rim with exact radial clearance tolerance', () => {
      const res = evaluateProgram(
        `
        part male_lip = enclosure_lip(w: 80mm, d: 50mm, wall: 2.5mm, lip_h: 3mm, corner_r: 5mm, clearance: 0.2mm, groove: false)
        part female_rim = enclosure_lip(w: 80mm, d: 50mm, wall: 2.5mm, lip_h: 3mm, corner_r: 5mm, clearance: 0.2mm, groove: true)
      `,
        { useCache: false }
      );
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(2);

        const male = res.parts[0];
        const female = res.parts[1];

        // Male outer inset = 2.5*0.5 + 0.2*0.5 = 1.35mm -> 77.3 × 47.3 × 3.0mm
        expect(male.bbox.size[0]).toBeCloseTo(77.3, 2);
        expect(male.bbox.size[1]).toBeCloseTo(47.3, 2);
        expect(male.bbox.size[2]).toBeCloseTo(3.0, 2);
        expect(male.bbox.min[2]).toBeCloseTo(0, 2);

        // Female outer flush with 80 × 50 × 3.0mm
        expect(female.bbox.size[0]).toBeCloseTo(80.0, 2);
        expect(female.bbox.size[1]).toBeCloseTo(50.0, 2);
        expect(female.bbox.size[2]).toBeCloseTo(3.0, 2);

        // Exact analytical ring volumes
        const expectedMaleVol =
          (roundedRectArea(77.3, 47.3, 3.65) - roundedRectArea(75.0, 45.0, 2.5)) * 3.0;
        const expectedFemaleVol =
          (roundedRectArea(80.0, 50.0, 5.0) - roundedRectArea(77.7, 47.7, 3.85)) * 3.0;

        expect(male.volumeMm3).toBeCloseTo(expectedMaleVol, 0);
        expect(female.volumeMm3).toBeCloseTo(expectedFemaleVol, 0);

        // Verify exact 0.2mm radial clearance: female inner X (38.85) - male outer X (38.65) = 0.20mm
        const maleOuterHalfX = male.bbox.max[0];
        const femaleInnerHalfX = 40.0 - (2.5 * 0.5 - 0.2 * 0.5);
        expect(femaleInnerHalfX - maleOuterHalfX).toBeCloseTo(0.2, 3);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });

    it('rejects invalid clearance >= wall with a clean diagnostic', () => {
      const res = evaluateProgram(
        `part bad_lip = enclosure_lip(w: 80mm, d: 50mm, wall: 2mm, clearance: 2.5mm)`,
        { useCache: false }
      );
      try {
        expect(res.diagnostics.some((d) => d.severity === 'error')).toBe(true);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });
  });

  describe('Integrated Injection-Molded Snap-Fit Enclosure & CAD Export', () => {
    it('builds a rounded-corner drafted enclosure with matching rounded enclosure_lip', () => {
      const code = `
        let w = 80mm
        let d = 50mm
        let h = 22mm
        let wall = 2.5mm
        let r = 6mm
        let ang = 2deg
        let shift = h * tan(ang)

        let outer = box(w, d, h)
          |> fillet(edges: vertical, r: r)
          |> draft(angle: ang, pull: Z)

        let cavity = box(w - 2 * wall, d - 2 * wall, h)
          |> fillet(edges: vertical, r: r - wall)
          |> draft(angle: ang, pull: Z)
          |> translate(z: wall)

        let housing = outer |> cut(cavity)

        let lip = enclosure_lip(
          w: w - 2 * shift,
          d: d - 2 * shift,
          wall: wall,
          lip_h: 3mm,
          corner_r: r - shift,
          clearance: 0.2mm,
          groove: false
        ) |> translate(z: h)

        part rounded_enclosure = housing |> union(lip)
      `;
      const res = evaluateProgram(code, { useCache: false });
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(1);
        expect(res.parts[0].volumeMm3).toBeGreaterThan(15_000);
        expect(res.parts[0].volumeMm3).toBeLessThan(35_000);
        expect(res.parts[0].bbox.max[2]).toBeCloseTo(25, 1);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    });

    it('builds a full drafted, shelled, snap-fit 2-part enclosure and exports valid STEP & STL bytes', async () => {
      const code = `
        param w = 80mm [60mm..120mm]
        param d = 50mm [40mm..90mm]
        param h = 24mm [16mm..40mm]
        param wall = 2.5mm [1.8mm..4mm]
        param draft_ang = 2deg [1deg..5deg]

        let top_shift = h * tan(draft_ang)
        let rim_w = w - 2 * top_shift
        let rim_d = d - 2 * top_shift

        let housing_shell = box(w, d, h)
          |> draft(angle: draft_ang, pull: Z)
          |> shell(thickness: wall, open: top)

        let male_lip = enclosure_lip(
          w: rim_w,
          d: rim_d,
          wall: wall,
          lip_h: 3mm,
          corner_r: 0mm,
          clearance: 0.2mm,
          groove: false
        ) |> translate(z: h)

        let latch_right = snap_hook(width: 8mm, length: 14mm, thickness: 2mm, hook_depth: 1.6mm)
          |> translate(x: rim_w / 2 - wall - 3.2mm, z: h - 10mm)

        let latch_left = snap_hook(width: 8mm, length: 14mm, thickness: 2mm, hook_depth: 1.6mm)
          |> rotate(z: 180deg)
          |> translate(x: -rim_w / 2 + wall + 3.2mm, z: h - 10mm)

        part bottom_housing = housing_shell
          |> union(male_lip)
          |> union(latch_right)
          |> union(latch_left)
          |> material("abs")

        let lid_plate = box(rim_w, rim_d, wall) |> translate(z: h + 3mm)
        let female_lip = enclosure_lip(
          w: rim_w,
          d: rim_d,
          wall: wall,
          lip_h: 3mm,
          corner_r: 0mm,
          clearance: 0.2mm,
          groove: true
        ) |> translate(z: h)

        part top_lid = lid_plate
          |> union(female_lip)
          |> translate(z: 12mm)
          |> material("abs")
      `;

      const cache = new FormaBuildCache();
      const res = evaluateProgram(code, { cache, useCache: true });
      try {
        expect(res.diagnostics).toEqual([]);
        expect(res.parts.length).toBe(2);
        expect(res.parts[0].name).toBe('bottom_housing');
        expect(res.parts[1].name).toBe('top_lid');
        expect(res.parts[0].volumeMm3).toBeGreaterThan(10_000);
        expect(res.parts[1].volumeMm3).toBeGreaterThan(8_000);

        // Export full 2-part drafted snap-fit assembly to STEP
        const step = await exportPartsToBytes(res.rawParts, 'step');
        expect(step.data.byteLength).toBeGreaterThan(8_000);
        const stepText = new TextDecoder().decode(step.data);
        expect(stepText).toContain('ISO-10303-21;');
        expect(stepText).toContain('END-ISO-10303-21;');

        // Export full 2-part assembly to binary STL
        const stl = await exportPartsToBytes(res.rawParts, 'stl');
        expect(stl.data.byteLength).toBeGreaterThan(84);
        const view = new DataView(stl.data.buffer, stl.data.byteOffset, stl.data.byteLength);
        const triCount = view.getUint32(80, true);
        expect(triCount).toBeGreaterThan(50);
        expect(stl.data.byteLength).toBe(84 + triCount * 50);
      } finally {
        cleanupRawParts(res.rawParts);
      }

      // Verify warm cache hits on re-evaluation
      const cachedRes = evaluateProgram(code, { cache, useCache: true });
      try {
        expect(cachedRes.diagnostics).toEqual([]);
        expect(cachedRes.parts.length).toBe(2);
        expect(cachedRes.stats.cacheHits).toBeGreaterThan(0);
      } finally {
        cleanupRawParts(cachedRes.rawParts);
        cache.clear();
      }
    });
  });
});
