import { beforeAll, describe, expect, it } from 'vitest';
import { setOC } from 'replicad';
import type { OpenCascadeInstance } from 'replicad-opencascadejs';
import opencascade from 'replicad-opencascadejs/src/replicad_single.js';
import { evaluateProgram } from '../evaluator';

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

describe('Track A: Tangent-Chain, Sharp-Edge Preference, Variable-Radius Fillet & Revolve', () => {
  it('chain(near: [...]) propagates across all 8 tangent edges around a corner-filleted box top perimeter', () => {
    const base = evaluateProgram(
      `
      part b = box(50mm, 50mm, 10mm)
        |> fillet(edges: vertical, r: 6mm)
      `,
      { useCache: false }
    );
    const baseVol = base.parts[0].volumeMm3;
    const baseFaces = base.parts[0].faces.length;
    cleanupRawParts(base.rawParts);

    const fullTop = evaluateProgram(
      `
      part b = box(50mm, 50mm, 10mm)
        |> fillet(edges: vertical, r: 6mm)
        |> fillet(edges: top, r: 1.5mm)
      `,
      { useCache: false }
    );
    const fullTopVol = fullTop.parts[0].volumeMm3;
    const fullTopFaces = fullTop.parts[0].faces.length;
    cleanupRawParts(fullTop.rawParts);

    // Reference volume removed by a single 38mm straight edge fillet of r=1.5mm:
    const singleStraightRemoved = (1 - Math.PI / 4) * 1.5 * 1.5 * 38;

    const chained = evaluateProgram(
      `
      part b = box(50mm, 50mm, 10mm)
        |> fillet(edges: vertical, r: 6mm)
        |> fillet(edges: chain(near: [0, 25mm, 10mm]), r: 1.5mm)
      `,
      { useCache: false }
    );
    try {
      const errors = chained.diagnostics.filter((d) => d.severity === 'error');
      expect(errors).toEqual([]);
      expect(chained.parts.length).toBe(1);

      const chainedVol = chained.parts[0].volumeMm3;
      const chainedFaces = chained.parts[0].faces.length;
      const chainedRemoved = baseVol - chainedVol;

      // Chained 8-edge perimeter removes strictly more (~4.9x) volume than a single straight edge fillet!
      expect(chainedRemoved).toBeGreaterThan(singleStraightRemoved * 4);
      // Must match filleting the entire top perimeter loop (all 8 tangent edges: 4 straights + 4 corner arcs)
      expect(chainedVol).toBeCloseTo(fullTopVol, 0);
      expect(chainedFaces).toBe(fullTopFaces);
      expect(chainedFaces).toBe(baseFaces + 8);
    } finally {
      cleanupRawParts(chained.rawParts);
    }
  });

  it('chain(near: [...]) chains all 24 smoothly-angled (<18 deg) perimeter edges where single edge() fillets only 1', () => {
    const base = evaluateProgram(
      `part p = polygon(sides: 24, r: 20mm) |> extrude(10mm)`,
      { useCache: false }
    );
    const baseVol = base.parts[0].volumeMm3;
    const baseFaces = base.parts[0].faces.length;
    cleanupRawParts(base.rawParts);

    const single = evaluateProgram(
      `
      part p = polygon(sides: 24, r: 20mm)
        |> extrude(10mm)
        |> fillet(edges: edge(near: [20mm, 0, 10mm]), r: 1mm)
      `,
      { useCache: false }
    );
    const singleVol = single.parts[0].volumeMm3;
    const singleFaces = single.parts[0].faces.length;
    expect(single.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    cleanupRawParts(single.rawParts);

    const chained = evaluateProgram(
      `
      part p = polygon(sides: 24, r: 20mm)
        |> extrude(10mm)
        |> fillet(edges: chain(near: [20mm, 0, 10mm]), r: 1mm)
      `,
      { useCache: false }
    );
    try {
      expect(chained.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      // Each corner turns 15 deg (cos 15 deg = 0.966 >= 0.95): single edge() adds 1 face,
      // while chain() propagates around all 24 top edges!
      expect(singleFaces).toBe(baseFaces + 1);
      expect(chained.parts[0].faces.length).toBe(baseFaces + 24);
      expect(singleVol).toBeLessThan(baseVol);
      expect(chained.parts[0].volumeMm3).toBeLessThan(singleVol - 15);
    } finally {
      cleanupRawParts(chained.rawParts);
    }
  });

  it('positional chain([x, y, z]) seeded from a corner arc also chains all 8 tangent perimeter edges', () => {
    const fullTop = evaluateProgram(
      `
      part b = box(50mm, 50mm, 10mm)
        |> fillet(edges: vertical, r: 6mm)
        |> fillet(edges: top, r: 1.5mm)
      `,
      { useCache: false }
    );
    const fullTopVol = fullTop.parts[0].volumeMm3;
    const fullTopFaces = fullTop.parts[0].faces.length;
    cleanupRawParts(fullTop.rawParts);

    // Corner arc on top-right (+X,+Y) sits at radius 6mm centered at (19, 19, 10),
    // so the 45° midpoint of the quarter-circle arc is ~(19 + 6*0.707, 19 + 6*0.707, 10) = (23.24, 23.24, 10)
    const chainedArc = evaluateProgram(
      `
      part b = box(50mm, 50mm, 10mm)
        |> fillet(edges: vertical, r: 6mm)
        |> fillet(edges: chain([23.24mm, 23.24mm, 10mm]), r: 1.5mm)
      `,
      { useCache: false }
    );
    try {
      expect(chainedArc.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(chainedArc.parts[0].volumeMm3).toBeCloseTo(fullTopVol, 0);
      expect(chainedArc.parts[0].faces.length).toBe(fullTopFaces);
    } finally {
      cleanupRawParts(chainedArc.rawParts);
    }
  });

  it('chain(near: [...]) stops cleanly at 90-degree non-tangent corners on a sharp box', () => {
    const baseVol = 50 * 50 * 10;
    const r = 2;
    const expectedSingleRemoved = (1 - Math.PI / 4) * r * r * 50;

    const res = evaluateProgram(
      `
      part b = box(50mm, 50mm, 10mm)
        |> fillet(edges: chain(near: [0, 25mm, 10mm]), r: 2mm)
      `,
      { useCache: false }
    );
    try {
      expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(res.parts[0].faces.length).toBe(7); // 6 box faces + 1 single filleted edge
      expect(res.parts[0].volumeMm3).toBeCloseTo(baseVol - expectedSingleRemoved, 0);
    } finally {
      cleanupRawParts(res.rawParts);
    }
  });

  it('multi-edge array fillet([edge(near: ...), edge(near: ...)], r: 2mm) fillets 2 distinct edges in 1 call', () => {
    const baseVol = 40 * 30 * 20;
    const r = 2;
    // Two opposite top edges along Y (each length 30mm): x = +20 and x = -20 at z = 20
    const expectedRemoved = 2 * (1 - Math.PI / 4) * r * r * 30;

    const res = evaluateProgram(
      `
      part b = box(40mm, 30mm, 20mm)
        |> fillet(edges: [edge(near: [20mm, 0, 20mm]), edge(near: [-20mm, 0, 20mm])], r: 2mm)
      `,
      { useCache: false }
    );
    try {
      expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(res.parts[0].faces.length).toBe(8); // 6 original faces + 2 filleted edges
      expect(res.parts[0].volumeMm3).toBeCloseTo(baseVol - expectedRemoved, 0);
    } finally {
      cleanupRawParts(res.rawParts);
    }
  });

  it('edge(near: [...]) on a cylinder never snaps to the hidden vertical seam edge near top or bottom rims', () => {
    const baseCylVol = Math.PI * 10 * 10 * 20;

    // Exact reference volume of filleting the top rim cleanly via semantic selector
    const refTop = evaluateProgram(
      `
      part c = cylinder(d: 20mm, h: 20mm)
        |> fillet(edges: top, r: 2mm)
      `,
      { useCache: false }
    );
    const refTopVol = refTop.parts[0].volumeMm3;
    expect(refTopVol).toBeLessThan(baseCylVol);
    cleanupRawParts(refTop.rawParts);

    // Case 1: Point lies directly at the intersection of the vertical seam (x=10, y=0) AND the top rim (z=20)
    const onSeamTopCorner = evaluateProgram(
      `
      part c = cylinder(d: 20mm, h: 20mm)
        |> fillet(edges: edge(near: [10mm, 0mm, 20mm]), r: 2mm)
      `,
      { useCache: false }
    );
    try {
      expect(onSeamTopCorner.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(onSeamTopCorner.parts[0].volumeMm3).toBeCloseTo(refTopVol, 0);
    } finally {
      cleanupRawParts(onSeamTopCorner.rawParts);
    }

    // Case 2: Point lies directly ON the vertical seam 1.5mm below the top rim (distance to seam = 0, distance to top rim = 1.5mm!)
    const onSeamNearTop = evaluateProgram(
      `
      part c = cylinder(d: 20mm, h: 20mm)
        |> fillet(edges: edge(near: [10mm, 0mm, 18.5mm]), r: 2mm)
      `,
      { useCache: false }
    );
    try {
      expect(onSeamNearTop.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(onSeamNearTop.parts[0].volumeMm3).toBeCloseTo(refTopVol, 0);
    } finally {
      cleanupRawParts(onSeamNearTop.rawParts);
    }

    // Case 3: Point lies directly ON the vertical seam 1.5mm above the bottom rim -> must snap to bottom rim!
    const onSeamNearBottom = evaluateProgram(
      `
      part c = cylinder(d: 20mm, h: 20mm)
        |> fillet(edges: edge(near: [10mm, 0mm, 1.5mm]), r: 2mm)
      `,
      { useCache: false }
    );
    try {
      expect(onSeamNearBottom.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(onSeamNearBottom.parts[0].volumeMm3).toBeCloseTo(refTopVol, 0);
    } finally {
      cleanupRawParts(onSeamNearBottom.rawParts);
    }
  });

  it('variable-radius fillet(r_start: 1mm, r_end: 4mm) creates a watertight tapered fillet strictly between r=1mm and r=4mm', () => {
    const resConst1 = evaluateProgram(
      `
      part b = box(40mm, 30mm, 20mm)
        |> fillet(edges: edge(near: [20mm, 0, 20mm]), r: 1mm)
      `,
      { useCache: false }
    );
    const vol1 = resConst1.parts[0].volumeMm3;
    cleanupRawParts(resConst1.rawParts);

    const resConst4 = evaluateProgram(
      `
      part b = box(40mm, 30mm, 20mm)
        |> fillet(edges: edge(near: [20mm, 0, 20mm]), r: 4mm)
      `,
      { useCache: false }
    );
    const vol4 = resConst4.parts[0].volumeMm3;
    cleanupRawParts(resConst4.rawParts);

    const resVar = evaluateProgram(
      `
      part b = box(40mm, 30mm, 20mm)
        |> fillet(edges: edge(near: [20mm, 0, 20mm]), r_start: 1mm, r_end: 4mm)
      `,
      { useCache: false }
    );
    try {
      expect(resVar.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      const part = resVar.parts[0];
      expect(part.faces.length).toBe(7); // 6 box faces + 1 variable-radius blend face
      expect(part.volumeMm3).toBeGreaterThan(vol4);
      expect(part.volumeMm3).toBeLessThan(vol1);

      // Verify the variable fillet face is strictly narrower (~1mm) at one Y-end and wider (~4mm) at the other Y-end
      const blendFace = part.faces.find((f) => f.geomType !== 'PLANE');
      expect(blendFace).toBeDefined();

      let maxSetbackLowY = 0;
      let maxSetbackHighY = 0;
      const startIdx = blendFace!.triStart * 3;
      const endIdx = (blendFace!.triStart + blendFace!.triCount) * 3;
      for (let i = startIdx; i < endIdx; i++) {
        const vi = part.indices[i] * 3;
        const x = part.positions[vi];
        const y = part.positions[vi + 1];
        const z = part.positions[vi + 2];
        const setback = Math.max(20 - x, 20 - z);
        if (y < -14.5 && setback > maxSetbackLowY) maxSetbackLowY = setback;
        if (y > 14.5 && setback > maxSetbackHighY) maxSetbackHighY = setback;
      }

      const narrowEnd = Math.min(maxSetbackLowY, maxSetbackHighY);
      const wideEnd = Math.max(maxSetbackLowY, maxSetbackHighY);
      expect(narrowEnd).toBeCloseTo(1.0, 1);
      expect(wideEnd).toBeCloseTo(4.0, 1);
      expect(wideEnd - narrowEnd).toBeGreaterThan(2.5);
    } finally {
      cleanupRawParts(resVar.rawParts);
    }
  });

  it('variable-radius fillet handles r_start == r_end via constant path and emits safe diagnostic on impossible radii', () => {
    const resConst = evaluateProgram(
      `
      part b = box(40mm, 30mm, 20mm)
        |> fillet(edges: edge(near: [20mm, 0, 20mm]), r: 2.5mm)
      `,
      { useCache: false }
    );
    const constVol = resConst.parts[0].volumeMm3;
    cleanupRawParts(resConst.rawParts);

    const resEqual = evaluateProgram(
      `
      part b = box(40mm, 30mm, 20mm)
        |> fillet(edges: edge(near: [20mm, 0, 20mm]), r1: 2.5mm, r2: 2.5mm)
      `,
      { useCache: false }
    );
    try {
      expect(resEqual.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(resEqual.parts[0].volumeMm3).toBeCloseTo(constVol, 1);
    } finally {
      cleanupRawParts(resEqual.rawParts);
    }

    // Impossible variable fillet on a small box -> clear error diagnostic and original solid preserved
    const resFail = evaluateProgram(
      `
      part b = box(10mm, 10mm, 10mm)
        |> fillet(edges: top, r_start: 1mm, r_end: 25mm)
      `,
      { useCache: false }
    );
    try {
      const errors = resFail.diagnostics.filter((d) => d.severity === 'error');
      expect(errors.length).toBeGreaterThan(0);
      expect(errors[0].message.toLowerCase()).toContain('variable-radius');
      expect(resFail.parts.length).toBe(1);
      expect(resFail.parts[0].volumeMm3).toBeCloseTo(1000, 0);
    } finally {
      cleanupRawParts(resFail.rawParts);
    }
  });

  it('revolve(angle: 360deg) of offset circle(d: 10mm, x: 20mm) produces exact torus geometry', () => {
    const res = evaluateProgram(
      `
      part ring = circle(d: 10mm, x: 20mm) |> revolve(angle: 360deg)
      `,
      { useCache: false }
    );
    try {
      expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(res.parts.length).toBe(1);
      const part = res.parts[0];
      // Torus volume = 2 * pi^2 * R * r^2 = 2 * pi^2 * 20 * 25
      const expectedVol = 2 * Math.PI * Math.PI * 20 * 25;
      expect(part.volumeMm3).toBeCloseTo(expectedVol, -1);
      expect(part.bbox.size[0]).toBeCloseTo(50, 0);
      expect(part.bbox.size[1]).toBeCloseTo(50, 0);
      expect(part.bbox.size[2]).toBeCloseTo(10, 0);
    } finally {
      cleanupRawParts(res.rawParts);
    }
  });

  it('revolve(angle: 360deg) of offset tapered polyline profile produces exact hollow solid of revolution', () => {
    const res = evaluateProgram(
      `
      part bushing = polyline([[10mm, 0], [22mm, 0], [22mm, 15mm], [14mm, 25mm], [10mm, 25mm]])
        |> revolve(angle: 360deg)
      `,
      { useCache: false }
    );
    try {
      expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(res.parts.length).toBe(1);
      const part = res.parts[0];
      // Lower hollow cyl (Z=0..15, R=22, r=10) + upper hollow frustum (Z=15..25, R1=22, R2=14, r=10)
      const lowerVol = Math.PI * (22 * 22 - 10 * 10) * 15;
      const upperOuter = ((Math.PI * 10) / 3) * (22 * 22 + 22 * 14 + 14 * 14);
      const upperInner = Math.PI * 10 * 10 * 10;
      const expectedVol = lowerVol + (upperOuter - upperInner);
      expect(part.volumeMm3).toBeCloseTo(expectedVol, -1);
      expect(part.bbox.size[0]).toBeCloseTo(44, 0);
      expect(part.bbox.size[1]).toBeCloseTo(44, 0);
      expect(part.bbox.size[2]).toBeCloseTo(25, 0);
    } finally {
      cleanupRawParts(res.rawParts);
    }
  });

  it('partial revolve(angle: 180deg) works cleanly on both circle and polyline profiles with exact half volumes', () => {
    const resCircleHalf = evaluateProgram(
      `
      part arc_ring = circle(d: 10mm, x: 20mm) |> revolve(angle: 180deg)
      `,
      { useCache: false }
    );
    try {
      expect(resCircleHalf.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      const expectedHalfTorus = Math.PI * Math.PI * 20 * 25;
      expect(resCircleHalf.parts[0].volumeMm3).toBeCloseTo(expectedHalfTorus, -1);
      expect(resCircleHalf.parts[0].bbox.size[0]).toBeCloseTo(50, 0);
      expect(resCircleHalf.parts[0].bbox.size[1]).toBeCloseTo(25, 0);
      expect(resCircleHalf.parts[0].bbox.size[2]).toBeCloseTo(10, 0);
    } finally {
      cleanupRawParts(resCircleHalf.rawParts);
    }

    const resPolyHalf = evaluateProgram(
      `
      part half_bushing = polyline([[10mm, 0], [22mm, 0], [22mm, 15mm], [14mm, 25mm], [10mm, 25mm]])
        |> revolve(angle: 180deg)
      `,
      { useCache: false }
    );
    try {
      expect(resPolyHalf.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      const fullVol =
        Math.PI * (22 * 22 - 10 * 10) * 15 +
        ((Math.PI * 10) / 3) * (22 * 22 + 22 * 14 + 14 * 14) -
        Math.PI * 10 * 10 * 10;
      expect(resPolyHalf.parts[0].volumeMm3).toBeCloseTo(fullVol / 2, -1);
      expect(resPolyHalf.parts[0].bbox.size[0]).toBeCloseTo(44, 0);
      expect(resPolyHalf.parts[0].bbox.size[1]).toBeCloseTo(22, 0);
      expect(resPolyHalf.parts[0].bbox.size[2]).toBeCloseTo(25, 0);
    } finally {
      cleanupRawParts(resPolyHalf.rawParts);
    }
  });
});
