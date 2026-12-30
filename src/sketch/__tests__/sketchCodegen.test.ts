import { describe, expect, it } from 'vitest';
import { parseForma } from '../../dsl/parser';
import {
  createPlaneFromFace,
  XY_GROUND_PLANE,
  XZ_FRONT_PLANE,
  YZ_RIGHT_PLANE,
  type SketchPlane,
  type SketchSession,
  type SketchShape,
} from '../../types/sketch';
import {
  mirrorSketchShape,
  offsetSketchShape,
  solveSketchConstraints,
} from '../constraintSolver';
import {
  compileShapeProfile,
  formatDim,
  generateSketchCode,
  getValidSketchShapes,
  isValidSketchShape,
  sampleSplinePoints,
  sampleThreePointArc,
} from '../sketchCodegen';

function makeSession(
  shapes: SketchShape[],
  plane: SketchPlane = XY_GROUND_PLANE
): SketchSession {
  return {
    active: true,
    plane,
    tool: 'rect',
    shapes,
    gridSnapMm: 1,
  };
}

function expectParsesCleanly(formaSource: string): void {
  const { diagnostics } = parseForma(formaSource);
  expect(diagnostics, `Diagnostics for:\n${formaSource}`).toHaveLength(0);
}

describe('formatDim', () => {
  it('rounds cleanly to max 2 decimals without trailing zero noise or -0', () => {
    expect(formatDim(40)).toBe('40');
    expect(formatDim(40.0)).toBe('40');
    expect(formatDim(12.5)).toBe('12.5');
    expect(formatDim(3.14159)).toBe('3.14');
    expect(formatDim(-8.00001)).toBe('-8');
    expect(formatDim(-0.00001)).toBe('0');
    expect(formatDim(-0)).toBe('0');
    expect(formatDim(Number.NaN)).toBe('0');
  });
});

describe('generateSketchCode — 2D shapes & profiles', () => {
  it('compiles centered rect without x/y, and rounded offset rect with x/y/r', () => {
    const centered = generateSketchCode(
      makeSession([{ id: 'r1', kind: 'rect', cx: 0, cy: 0, w: 40, h: 24 }]),
      'new-part',
      15
    );
    expect(centered.expression).toBe('rect(w: 40mm, h: 24mm) |> extrude(h: 15mm)');
    expect(centered.isCut).toBe(false);
    expect(centered.partBaseName).toBe('sketch_rect');
    expectParsesCleanly(`part p = ${centered.expression}`);

    const offsetRounded = generateSketchCode(
      makeSession([
        { id: 'r2', kind: 'rect', cx: 12.5, cy: -6, w: 30, h: 18, cornerR: 3 },
      ]),
      'new-part',
      10
    );
    expect(offsetRounded.expression).toBe(
      'rect(w: 30mm, h: 18mm, x: 12.5mm, y: -6mm, r: 3mm) |> extrude(h: 10mm)'
    );
    expectParsesCleanly(`part p = ${offsetRounded.expression}`);
  });

  it('compiles circle with diameter and omits zero x/y', () => {
    const centered = generateSketchCode(
      makeSession([{ id: 'c1', kind: 'circle', cx: 0, cy: 0, r: 8 }]),
      'new-part',
      12
    );
    expect(centered.expression).toBe('circle(d: 16mm) |> extrude(h: 12mm)');
    expect(centered.partBaseName).toBe('sketch_circle');
    expectParsesCleanly(`part p = ${centered.expression}`);

    const offset = generateSketchCode(
      makeSession([{ id: 'c2', kind: 'circle', cx: -15, cy: 0, r: 6.25 }]),
      'new-part',
      8
    );
    expect(offset.expression).toBe('circle(d: 12.5mm, x: -15mm) |> extrude(h: 8mm)');
    expectParsesCleanly(`part p = ${offset.expression}`);
  });

  it('compiles slot with length, width, and optional x/y offset', () => {
    const centered = generateSketchCode(
      makeSession([{ id: 's1', kind: 'slot', cx: 0, cy: 0, length: 28, width: 10 }]),
      'new-part',
      6
    );
    expect(centered.expression).toBe(
      'slot(length: 28mm, width: 10mm) |> extrude(h: 6mm)'
    );
    expect(centered.partBaseName).toBe('sketch_slot');
    expectParsesCleanly(`part p = ${centered.expression}`);

    const offset = generateSketchCode(
      makeSession([{ id: 's2', kind: 'slot', cx: 5, cy: 9.5, length: 24, width: 8 }]),
      'new-part',
      6
    );
    expect(offset.expression).toBe(
      'slot(length: 24mm, width: 8mm, x: 5mm, y: 9.5mm) |> extrude(h: 6mm)'
    );
    expectParsesCleanly(`part p = ${offset.expression}`);
  });

  it('compiles closed polyline with >= 3 vertices and optional corner_r, skipping open/degenerate polylines', () => {
    const openPoly: SketchShape = {
      id: 'p_open',
      kind: 'polyline',
      points: [
        [0, 0],
        [40, 0],
        [40, 20],
      ],
      closed: false,
    };
    const twoPtPoly: SketchShape = {
      id: 'p_two',
      kind: 'polyline',
      points: [
        [0, 0],
        [40, 0],
      ],
      closed: true,
    };
    const closedPoly: SketchShape = {
      id: 'p_ok',
      kind: 'polyline',
      points: [
        [0, 0],
        [40, 0],
        [40, 20],
        [0, 20],
      ],
      closed: true,
    };

    expect(compileShapeProfile(openPoly)).toBeNull();
    expect(compileShapeProfile(twoPtPoly)).toBeNull();
    expect(getValidSketchShapes([openPoly, twoPtPoly, closedPoly])).toHaveLength(1);

    const res = generateSketchCode(makeSession([openPoly, closedPoly]), 'new-part', 14);
    expect(res.expression).toBe(
      'polyline([[0mm, 0mm], [40mm, 0mm], [40mm, 20mm], [0mm, 20mm]]) |> extrude(h: 14mm)'
    );
    expect(res.partBaseName).toBe('sketch_profile');
    expectParsesCleanly(`part p = ${res.expression}`);

    const rounded = generateSketchCode(
      makeSession([{ ...closedPoly, cornerR: 2.5 }]),
      'new-part',
      14
    );
    expect(rounded.expression).toBe(
      'polyline([[0mm, 0mm], [40mm, 0mm], [40mm, 20mm], [0mm, 20mm]], corner_r: 2.5mm) |> extrude(h: 14mm)'
    );
    expectParsesCleanly(`part p = ${rounded.expression}`);

    // Deduplicates redundant consecutive/closing vertices cleanly
    const dupPoly: SketchShape = {
      id: 'p_dup',
      kind: 'polyline',
      points: [
        [0, 0],
        [40, 0],
        [40, 0],
        [40, 20],
        [0, 20],
        [0, 0],
      ],
      closed: true,
    };
    const deduped = generateSketchCode(makeSession([dupPoly]), 'new-part', 10);
    expect(deduped.expression).toBe(
      'polyline([[0mm, 0mm], [40mm, 0mm], [40mm, 20mm], [0mm, 20mm]]) |> extrude(h: 10mm)'
    );
    expectParsesCleanly(`part p = ${deduped.expression}`);
  });

  it('combines multiple non-nested shapes in one sketch cleanly via |> union(...)', () => {
    const res = generateSketchCode(
      makeSession([
        { id: 'r1', kind: 'rect', cx: 0, cy: 0, w: 40, h: 24 },
        { id: 'c1', kind: 'circle', cx: 28, cy: 0, r: 6 },
        { id: 's1', kind: 'slot', cx: -26, cy: 5, length: 16, width: 6 },
      ]),
      'new-part',
      12
    );

    expect(res.partBaseName).toBe('sketch_part');
    expect(res.expression).toBe(
      [
        'rect(w: 40mm, h: 24mm) |> extrude(h: 12mm)',
        '  |> union(circle(d: 12mm, x: 28mm) |> extrude(h: 12mm))',
        '  |> union(slot(length: 16mm, width: 6mm, x: -26mm, y: 5mm) |> extrude(h: 12mm))',
      ].join('\n')
    );

    // Must parse cleanly both as a standalone part AND nested inside cut(...) / union(...)
    expectParsesCleanly(`part multi = ${res.expression}`);
    expectParsesCleanly(`part host = box(60mm, 60mm, 20mm)\n  |> cut(${res.expression})`);
    expectParsesCleanly(`part host = box(60mm, 60mm, 20mm)\n  |> union(${res.expression})`);
  });

  it('automatically subtracts strictly nested inner shapes as holes via |> cut(...)', () => {
    const res = generateSketchCode(
      makeSession([
        { id: 'c1', kind: 'circle', cx: 12, cy: 0, r: 5 },
        { id: 'r1', kind: 'rect', cx: 0, cy: 0, w: 40, h: 24 },
        { id: 's1', kind: 'slot', cx: -10, cy: 5, length: 14, width: 6 },
      ]),
      'new-part',
      12
    );

    expect(res.expression).toContain('rect(w: 40mm, h: 24mm) |> extrude(h: 12mm)');
    expect(res.expression).toContain('|> cut(circle(d: 10mm, x: 12mm) |> extrude(h: 14mm) |> translate(z: -1mm))');
    expect(res.expression).toContain('|> cut(slot(length: 14mm, width: 6mm, x: -10mm, y: 5mm) |> extrude(h: 14mm) |> translate(z: -1mm))');
    expectParsesCleanly(`part plate_with_holes = ${res.expression}`);
  });
});

describe('generateSketchCode — cardinal planes, arbitrary 3D faces, and finish ops', () => {
  it('emits plane: XZ and plane: YZ for cardinal front/right planes at origin', () => {
    const xz = generateSketchCode(
      makeSession([{ id: 'r1', kind: 'rect', cx: 0, cy: 10, w: 30, h: 20 }], XZ_FRONT_PLANE),
      'new-part',
      15
    );
    expect(xz.expression).toBe(
      'rect(w: 30mm, h: 20mm, y: 10mm) |> extrude(h: 15mm, plane: XZ)'
    );
    expectParsesCleanly(`part p = ${xz.expression}`);

    const yz = generateSketchCode(
      makeSession([{ id: 'c1', kind: 'circle', cx: 0, cy: 0, r: 9 }], YZ_RIGHT_PLANE),
      'new-part',
      18
    );
    expect(yz.expression).toBe('circle(d: 18mm) |> extrude(h: 18mm, plane: YZ)');
    expectParsesCleanly(`part p = ${yz.expression}`);
  });

  it('emits exact origin, normal, u_axis for arbitrary 3D face planes', () => {
    const topFacePlane = createPlaneFromFace(
      [0, 0, 12],
      [0, 0, 1],
      'motor_mount · top',
      'motor_mount',
      '@face(5)'
    );
    const addRes = generateSketchCode(
      makeSession([{ id: 'c1', kind: 'circle', cx: 10, cy: -5, r: 6 }], topFacePlane),
      'add',
      15
    );

    expect(addRes.isCut).toBe(false);
    expect(addRes.targetPartName).toBe('motor_mount');
    expect(addRes.expression).toBe(
      'circle(d: 12mm, x: 10mm, y: -5mm) |> extrude(h: 15mm, origin: [0mm, 0mm, 12mm], normal: [0, 0, 1], u_axis: [1, 0, 0])'
    );
    expectParsesCleanly(`part motor_mount = box(50mm, 50mm, 12mm)\n  |> union(${addRes.expression})`);
  });

  it('negates extrude height for cut operations so pockets extrude inward along -normal', () => {
    const angledFacePlane = createPlaneFromFace(
      [25, 0, 10],
      [Math.SQRT1_2, 0, Math.SQRT1_2],
      'bracket · bevel',
      'bracket',
      '@face(7)'
    );

    const cutRes = generateSketchCode(
      makeSession([{ id: 's1', kind: 'slot', cx: 0, cy: 0, length: 20, width: 8 }], angledFacePlane),
      'cut',
      8
    );

    expect(cutRes.isCut).toBe(true);
    expect(cutRes.targetPartName).toBe('bracket');
    expect(cutRes.expression).toContain('extrude(h: -8mm, origin: [25mm, 0mm, 10mm]');
    expect(cutRes.expression).toContain('normal: [0.7071, 0, 0.7071]');
    expect(cutRes.expression).toContain('u_axis: ');
    expectParsesCleanly(`part bracket = box(50mm, 40mm, 20mm)\n  |> cut(${cutRes.expression})`);

    // Also verify cardinal origin planes preserve pocket: true for cut operations
    const xyCut = generateSketchCode(
      makeSession([{ id: 'r1', kind: 'rect', cx: 0, cy: 0, w: 20, h: 20 }], XY_GROUND_PLANE),
      'cut',
      10
    );
    expect(xyCut.expression).toBe('rect(w: 20mm, h: 20mm) |> extrude(h: -10mm, pocket: true)');
    expect(xyCut.isCut).toBe(true);
    expectParsesCleanly(`part base = box(40mm, 40mm, 12mm)\n  |> cut(${xyCut.expression})`);

    const xzCut = generateSketchCode(
      makeSession([{ id: 'r1', kind: 'rect', cx: 0, cy: 0, w: 12, h: 12 }], XZ_FRONT_PLANE),
      'cut',
      6
    );
    expect(xzCut.expression).toBe('rect(w: 12mm, h: 12mm) |> extrude(h: -6mm, plane: XZ, pocket: true)');
    expectParsesCleanly(`part base = box(40mm, 40mm, 12mm)\n  |> cut(${xzCut.expression})`);

    const yzCut = generateSketchCode(
      makeSession([{ id: 'c1', kind: 'circle', cx: 0, cy: 0, r: 4 }], YZ_RIGHT_PLANE),
      'cut',
      5
    );
    expect(yzCut.expression).toBe('circle(d: 8mm) |> extrude(h: -5mm, plane: YZ, pocket: true)');
    expectParsesCleanly(`part base = box(40mm, 40mm, 12mm)\n  |> cut(${yzCut.expression})`);
  });

  it('produces an exact right-handed orthonormal basis on gently sloped faces (0.9 < |nz| < 1.0)', () => {
    const slopedNormals: [number, number, number][] = [
      [0.2588, 0, 0.9659], // 15° ramp
      [0.15, -0.2, 0.9682], // compound gentle slope (+Z)
      [0.18, 0.12, -0.9763], // gently sloped underside (-Z)
    ];

    for (const rawN of slopedNormals) {
      const plane = createPlaneFromFace([10, 20, 5], rawN, 'sloped_face');
      const [nx, ny, nz] = plane.normal;
      const [ux, uy, uz] = plane.uAxis;
      const [vx, vy, vz] = plane.vAxis;

      expect(Math.hypot(nx, ny, nz)).toBeCloseTo(1, 6);
      expect(Math.hypot(ux, uy, uz)).toBeCloseTo(1, 6);
      expect(Math.hypot(vx, vy, vz)).toBeCloseTo(1, 6);
      expect(ux * nx + uy * ny + uz * nz).toBeCloseTo(0, 6);
      expect(vx * nx + vy * ny + vz * nz).toBeCloseTo(0, 6);
      expect(ux * vx + uy * vy + uz * vz).toBeCloseTo(0, 6);
      // Right-handed: u × v === normal
      expect(uy * vz - uz * vy).toBeCloseTo(nx, 6);
      expect(uz * vx - ux * vz).toBeCloseTo(ny, 6);
      expect(ux * vy - uy * vx).toBeCloseTo(nz, 6);
    }
  });

  it('omits targetPartName for new-part even when sketching on an existing part face', () => {
    const facePlane = createPlaneFromFace(
      [0, 0, 8],
      [0, 0, 1],
      'plate · top',
      'plate',
      '@face(2)'
    );
    const res = generateSketchCode(
      makeSession([{ id: 'r1', kind: 'rect', cx: 0, cy: 0, w: 16, h: 16 }], facePlane),
      'new-part',
      12
    );
    expect(res.isCut).toBe(false);
    expect(res.targetPartName).toBeUndefined();
    expectParsesCleanly(`part ${res.partBaseName} = ${res.expression}`);
  });

  it('returns empty expression gracefully when no valid closed shapes exist', () => {
    const res = generateSketchCode(makeSession([]), 'new-part', 12);
    expect(res.expression).toBe('');
    expect(res.isCut).toBe(false);
  });
});

describe('Pro 2D Sketcher — polygons, splines, 3-pt arcs, construction geometry & revolve', () => {
  it('compiles centered and offset regular polygon profiles cleanly', () => {
    const centeredHex: SketchShape = {
      id: 'hex0',
      kind: 'polygon',
      cx: 0,
      cy: 0,
      r: 15,
      sides: 6,
    };
    expect(compileShapeProfile(centeredHex)).toBe('polygon(sides: 6, r: 15mm)');

    const offsetHex: SketchShape = {
      id: 'hex1',
      kind: 'polygon',
      cx: 10,
      cy: -5,
      r: 15,
      sides: 6,
    };
    expect(compileShapeProfile(offsetHex)).toBe(
      'polygon(sides: 6, r: 15mm, x: 10mm, y: -5mm)'
    );

    const res = generateSketchCode(makeSession([offsetHex]), 'new-part', 12);
    expect(res.expression).toBe(
      'polygon(sides: 6, r: 15mm, x: 10mm, y: -5mm) |> extrude(h: 12mm)'
    );
    expect(res.partBaseName).toBe('sketch_polygon');
    expectParsesCleanly(`part p = ${res.expression}`);

    // Rejects invalid polygon (< 3 sides or non-positive radius)
    expect(
      isValidSketchShape({ id: 'bad1', kind: 'polygon', cx: 0, cy: 0, r: 10, sides: 2 })
    ).toBe(false);
    expect(
      isValidSketchShape({ id: 'bad2', kind: 'polygon', cx: 0, cy: 0, r: 0, sides: 6 })
    ).toBe(false);
  });

  it('samples smooth closed Catmull-Rom splines interpolating all control points', () => {
    const ctrl: [number, number][] = [
      [20, 0],
      [0, 20],
      [-20, 0],
      [0, -20],
    ];
    const sampled = sampleSplinePoints(ctrl, true, 8);
    expect(sampled).toHaveLength(ctrl.length * 8);

    // Every control point appears exactly at index i * 8
    for (let i = 0; i < ctrl.length; i++) {
      expect(sampled[i * 8][0]).toBeCloseTo(ctrl[i][0], 6);
      expect(sampled[i * 8][1]).toBeCloseTo(ctrl[i][1], 6);
    }

    // Mid-span point bulges smoothly outward past the straight chord (10, 10) -> ~(12.5, 12.5)
    const mid = sampled[4];
    expect(mid[0]).toBeGreaterThan(11);
    expect(mid[1]).toBeGreaterThan(11);

    // Open 2-point spline reduces cleanly to a straight line
    const openLine = sampleSplinePoints(
      [
        [0, 0],
        [10, 20],
      ],
      false,
      4
    );
    expect(openLine).toHaveLength(5);
    expect(openLine[2][0]).toBeCloseTo(5, 6);
    expect(openLine[2][1]).toBeCloseTo(10, 6);
  });

  it('compiles closed spline into smooth watertight polyline(...) code and ignores open splines', () => {
    const openSpline: SketchShape = {
      id: 'sp_open',
      kind: 'spline',
      points: [
        [0, 0],
        [15, 10],
        [30, 0],
      ],
      closed: false,
    };
    expect(isValidSketchShape(openSpline)).toBe(false);
    expect(compileShapeProfile(openSpline)).toBeNull();

    const closedSpline: SketchShape = {
      id: 'sp_closed',
      kind: 'spline',
      points: [
        [20, 0],
        [0, 18],
        [-20, 0],
        [0, -18],
      ],
      closed: true,
    };
    const profile = compileShapeProfile(closedSpline);
    expect(profile).not.toBeNull();
    expect(profile!.startsWith('polyline([[')).toBe(true);

    const res = generateSketchCode(makeSession([openSpline, closedSpline]), 'new-part', 10);
    expect(res.partBaseName).toBe('sketch_spline');
    expect(res.expression).toContain('polyline([[');
    expect(res.expression).toContain('|> extrude(h: 10mm)');
    expectParsesCleanly(`part smooth = ${res.expression}`);
  });

  it('samples 3-point arcs accurately on the exact circumcircle passing through start, mid, and end', () => {
    // 1. Semicircle centered at (5, -3) with R = 10 (CCW)
    const cx = 5;
    const cy = -3;
    const r = 10;
    const start: [number, number] = [cx + r, cy];
    const mid: [number, number] = [cx, cy + r];
    const end: [number, number] = [cx - r, cy];

    const ptsCCW = sampleThreePointArc(start, mid, end, 20);
    expect(ptsCCW).toHaveLength(21);
    expect(ptsCCW[0]).toEqual(start);
    expect(ptsCCW[ptsCCW.length - 1]).toEqual(end);
    // Midpoint at index 10 should match mid exactly
    expect(ptsCCW[10][0]).toBeCloseTo(mid[0], 5);
    expect(ptsCCW[10][1]).toBeCloseTo(mid[1], 5);
    for (const [u, v] of ptsCCW) {
      expect(Math.hypot(u - cx, v - cy)).toBeCloseTo(r, 5);
    }

    // 2. Clockwise arc (> 180 deg long arc passing through bottom)
    const start2: [number, number] = [10, 0];
    const mid2: [number, number] = [-10, 0];
    const end2: [number, number] = [0, 10];
    const ptsLong = sampleThreePointArc(start2, mid2, end2, 24);
    expect(ptsLong).toHaveLength(25);
    for (const [u, v] of ptsLong) {
      expect(Math.hypot(u, v)).toBeCloseTo(10, 5);
    }
    const minDistToMid2 = Math.min(
      ...ptsLong.map(([u, v]) => Math.hypot(u - mid2[0], v - mid2[1]))
    );
    expect(minDistToMid2).toBeLessThan(1e-5);

    // 3. Collinear fallback produces straight segment cleanly
    const collinear = sampleThreePointArc([0, 0], [10, 0], [20, 0], 10);
    expect(collinear).toHaveLength(11);
    expect(collinear[5][0]).toBeCloseTo(10, 5);
    expect(collinear[5][1]).toBeCloseTo(0, 5);
  });

  it('excludes standalone open arcs and all construction: true shapes from valid profiles and codegen', () => {
    const shapes: SketchShape[] = [
      { id: 'r_const', kind: 'rect', cx: 0, cy: 0, w: 40, h: 20, construction: true },
      { id: 'c_const', kind: 'circle', cx: 5, cy: 5, r: 8, construction: true },
      { id: 'p_const', kind: 'polygon', cx: 0, cy: 0, r: 12, sides: 6, construction: true },
      {
        id: 'sp_const',
        kind: 'spline',
        points: [
          [0, 0],
          [10, 10],
          [0, 20],
        ],
        closed: true,
        construction: true,
      },
      {
        id: 'arc_open',
        kind: 'arc',
        start: [0, 0],
        mid: [10, 8],
        end: [20, 0],
      },
      { id: 'real_circle', kind: 'circle', cx: 12, cy: 0, r: 6 },
    ];

    const valid = getValidSketchShapes(shapes);
    expect(valid).toHaveLength(1);
    expect(valid[0].id).toBe('real_circle');
    expect(compileShapeProfile(shapes[0])).toBeNull();
    expect(compileShapeProfile(shapes[2])).toBeNull();
    expect(compileShapeProfile(shapes[4])).toBeNull();

    const code = generateSketchCode(makeSession(shapes), 'new-part', 10);
    expect(code.expression).toBe('circle(d: 12mm, x: 12mm) |> extrude(h: 10mm)');
    expectParsesCleanly(`part p = ${code.expression}`);

    // All construction shapes -> empty expression
    const onlyConstruction = generateSketchCode(
      makeSession(shapes.slice(0, 5)),
      'new-part',
      10
    );
    expect(onlyConstruction.expression).toBe('');
  });

  it('chains connected 3-point arcs and open lines into closed polyline contours (including nested holes)', () => {
    // 1. D-shape arch: 3-segment open polyline + 3-point arc closing the top
    const archShapes: SketchShape[] = [
      {
        id: 'walls',
        kind: 'polyline',
        points: [
          [20, 15],
          [20, 0],
          [0, 0],
          [0, 15],
        ],
        closed: false,
      },
      {
        id: 'top_arc',
        kind: 'arc',
        start: [0, 15],
        mid: [10, 25],
        end: [20, 15],
      },
    ];

    const validArch = getValidSketchShapes(archShapes);
    expect(validArch).toHaveLength(1);
    expect(validArch[0].kind).toBe('polyline');

    const archCode = generateSketchCode(makeSession(archShapes), 'new-part', 10);
    expect(archCode.expression).toContain('polyline([[');
    expect(archCode.expression).toContain('|> extrude(h: 10mm)');
    expectParsesCleanly(`part arch = ${archCode.expression}`);

    // 2. Two connected 3-point arcs forming a closed lens (even with reversed second arc) + nested circular hole
    const lensShapes: SketchShape[] = [
      { id: 'arc_top', kind: 'arc', start: [0, 0], mid: [15, 10], end: [30, 0] },
      { id: 'arc_bot', kind: 'arc', start: [0, 0], mid: [15, -10], end: [30, 0] },
      { id: 'hole', kind: 'circle', cx: 15, cy: 0, r: 3 },
    ];
    const lensCode = generateSketchCode(makeSession(lensShapes), 'new-part', 8);
    expect(lensCode.expression).toContain('polyline([[');
    expect(lensCode.expression).toContain('|> cut(circle(d: 6mm, x: 15mm) |> extrude(h: 10mm) |> translate(z: -1mm))');
    expectParsesCleanly(`part lens = ${lensCode.expression}`);
  });

  it('emits valid plane-aware Forma revolve(...) syntax across XZ, XY, YZ, and 3D face planes', () => {
    const profileRect: SketchShape = {
      id: 'rev_r',
      kind: 'rect',
      cx: 15,
      cy: 10,
      w: 8,
      h: 20,
    };

    // Default XZ plane omits on_plane(...)
    const fullXZ = generateSketchCode(makeSession([profileRect], XZ_FRONT_PLANE), 'revolve', 12);
    expect(fullXZ.expression).toBe(
      'rect(w: 8mm, h: 20mm, x: 15mm, y: 10mm) |> revolve(angle: 360deg)'
    );
    expect(fullXZ.partBaseName).toBe('revolved_part');
    expect(fullXZ.isCut).toBe(false);
    expect(fullXZ.targetPartName).toBeUndefined();
    expectParsesCleanly(`part ${fullXZ.partBaseName} = ${fullXZ.expression}`);

    const halfXZ = generateSketchCode(makeSession([profileRect], XZ_FRONT_PLANE), 'revolve', 12, {
      revolveAngleDeg: 180,
    });
    expect(halfXZ.expression).toBe(
      'rect(w: 8mm, h: 20mm, x: 15mm, y: 10mm) |> revolve(angle: 180deg)'
    );
    expectParsesCleanly(`part ${halfXZ.partBaseName} = ${halfXZ.expression}`);

    // XY plane emits on_plane(XY) with in-plane axis: Y
    const fullXY = generateSketchCode(makeSession([profileRect], XY_GROUND_PLANE), 'revolve', 12);
    expect(fullXY.expression).toBe(
      'rect(w: 8mm, h: 20mm, x: 15mm, y: 10mm) |> on_plane(XY) |> revolve(angle: 360deg, axis: Y)'
    );
    expectParsesCleanly(`part ${fullXY.partBaseName} = ${fullXY.expression}`);

    // YZ plane emits on_plane(YZ) (vAxis is Z -> default axis)
    const fullYZ = generateSketchCode(makeSession([profileRect], YZ_RIGHT_PLANE), 'revolve', 12);
    expect(fullYZ.expression).toBe(
      'rect(w: 8mm, h: 20mm, x: 15mm, y: 10mm) |> on_plane(YZ) |> revolve(angle: 360deg)'
    );
    expectParsesCleanly(`part ${fullYZ.partBaseName} = ${fullYZ.expression}`);

    // Arbitrary 3D face plane emits on_plane(origin, normal, u_axis)
    const facePlane = createPlaneFromFace([0, 0, 12], [0, 0, 1], 'top_face');
    const faceRev = generateSketchCode(makeSession([profileRect], facePlane), 'revolve', 12);
    expect(faceRev.expression).toBe(
      'rect(w: 8mm, h: 20mm, x: 15mm, y: 10mm) |> on_plane(origin: [0mm, 0mm, 12mm], normal: [0, 0, 1], u_axis: [1, 0, 0]) |> revolve(angle: 360deg, axis: Y)'
    );
    expectParsesCleanly(`part ${faceRev.partBaseName} = ${faceRev.expression}`);

    // Clamps out-of-range angles safely to [5, 360]
    const clampedLow = generateSketchCode(makeSession([profileRect], XZ_FRONT_PLANE), 'revolve', 12, {
      revolveAngleDeg: 1,
    });
    expect(clampedLow.expression).toContain('revolve(angle: 5deg)');
    const clampedHigh = generateSketchCode(makeSession([profileRect], XZ_FRONT_PLANE), 'revolve', 12, {
      revolveAngleDeg: 720,
    });
    expect(clampedHigh.expression).toContain('revolve(angle: 360deg)');
  });

  it('unions multiple disjoint profiles and subtracts nested inner holes cleanly in revolve mode', () => {
    const shapes: SketchShape[] = [
      { id: 'guide', kind: 'rect', cx: 0, cy: 0, w: 50, h: 50, construction: true },
      { id: 'hub', kind: 'rect', cx: 12, cy: 10, w: 6, h: 20 },
      { id: 'rim', kind: 'polygon', cx: 26, cy: 10, r: 5, sides: 6 },
    ];
    const res = generateSketchCode(makeSession(shapes, XZ_FRONT_PLANE), 'revolve', 10, {
      revolveAngleDeg: 270,
    });
    expect(res.expression).toBe(
      [
        'rect(w: 6mm, h: 20mm, x: 12mm, y: 10mm) |> revolve(angle: 270deg)',
        '  |> union(polygon(sides: 6, r: 5mm, x: 26mm, y: 10mm) |> revolve(angle: 270deg))',
      ].join('\n')
    );
    expectParsesCleanly(`part ${res.partBaseName} = ${res.expression}`);

    // Nested inner circular hole inside outer profile is subtracted cleanly before revolving
    const hollowShapes: SketchShape[] = [
      { id: 'hole', kind: 'circle', cx: 20, cy: 10, r: 3 },
      { id: 'outer', kind: 'rect', cx: 20, cy: 10, w: 16, h: 20 },
    ];
    const hollowRes = generateSketchCode(makeSession(hollowShapes, XZ_FRONT_PLANE), 'revolve', 10, {
      revolveAngleDeg: 180,
    });
    expect(hollowRes.expression).toBe(
      'rect(w: 16mm, h: 20mm, x: 20mm, y: 10mm) |> cut(circle(d: 6mm, x: 20mm, y: 10mm)) |> revolve(angle: 180deg)'
    );
    expectParsesCleanly(`part ${hollowRes.partBaseName} = ${hollowRes.expression}`);
  });

  it('offsets polygon, spline, and arc shapes cleanly outward and inward', () => {
    const hex: SketchShape = { id: 'h1', kind: 'polygon', cx: 5, cy: -3, r: 12, sides: 6 };
    const hexOut = offsetSketchShape(hex, 3);
    const hexIn = offsetSketchShape(hex, -4);
    expect(hexOut?.kind).toBe('polygon');
    if (hexOut?.kind === 'polygon') {
      expect(hexOut.r).toBeCloseTo(15, 4);
      expect(hexOut.sides).toBe(6);
      expect(hexOut.cx).toBe(5);
      expect(hexOut.cy).toBe(-3);
    }
    if (hexIn?.kind === 'polygon') {
      expect(hexIn.r).toBeCloseTo(8, 4);
    }
    expect(offsetSketchShape(hex, -12)).toBeNull();

    const spline: SketchShape = {
      id: 'sp1',
      kind: 'spline',
      closed: true,
      points: [
        [10, 0],
        [0, 10],
        [-10, 0],
        [0, -10],
      ],
    };
    const spOut = offsetSketchShape(spline, 2);
    expect(spOut?.kind).toBe('spline');
    if (spOut?.kind === 'spline') {
      expect(spOut.points).toEqual([
        [12, 0],
        [0, 12],
        [-12, 0],
        [0, -12],
      ]);
    }
    const spIn = offsetSketchShape(spline, -3);
    if (spIn?.kind === 'spline') {
      expect(spIn.points).toEqual([
        [7, 0],
        [0, 7],
        [-7, 0],
        [0, -7],
      ]);
    }
    expect(offsetSketchShape(spline, -10)).toBeNull();

    const arc: SketchShape = {
      id: 'a1',
      kind: 'arc',
      start: [10, 0],
      mid: [0, 10],
      end: [-10, 0],
    };
    const arcOut = offsetSketchShape(arc, 2);
    expect(arcOut?.kind).toBe('arc');
    if (arcOut?.kind === 'arc') {
      expect(arcOut.start).toEqual([12, 0]);
      expect(arcOut.mid).toEqual([0, 12]);
      expect(arcOut.end).toEqual([-12, 0]);
    }
  });

  it('mirrors polygon, spline, and arc shapes cleanly across U and V axes', () => {
    const poly: SketchShape = { id: 'p1', kind: 'polygon', cx: 12, cy: 7, r: 8, sides: 5 };
    const pU = mirrorSketchShape(poly, 'U');
    const pV = mirrorSketchShape(poly, 'V');
    if (pU.kind === 'polygon') {
      expect(pU.cx).toBe(12);
      expect(pU.cy).toBe(-7);
      expect(pU.sides).toBe(5);
    }
    if (pV.kind === 'polygon') {
      expect(pV.cx).toBe(-12);
      expect(pV.cy).toBe(7);
    }

    const sp: SketchShape = {
      id: 's1',
      kind: 'spline',
      closed: true,
      points: [
        [4, 2],
        [14, 6],
        [8, 15],
      ],
    };
    const spU = mirrorSketchShape(sp, 'U');
    const spV = mirrorSketchShape(sp, 'V');
    if (spU.kind === 'spline') {
      expect(spU.points).toEqual([
        [4, -2],
        [14, -6],
        [8, -15],
      ]);
    }
    if (spV.kind === 'spline') {
      expect(spV.points).toEqual([
        [-4, 2],
        [-14, 6],
        [-8, 15],
      ]);
    }

    const arc: SketchShape = {
      id: 'a1',
      kind: 'arc',
      start: [2, 3],
      mid: [6, 9],
      end: [12, 3],
    };
    const arcU = mirrorSketchShape(arc, 'U');
    const arcV = mirrorSketchShape(arc, 'V');
    if (arcU.kind === 'arc') {
      expect(arcU.start).toEqual([2, -3]);
      expect(arcU.mid).toEqual([6, -9]);
      expect(arcU.end).toEqual([12, -3]);
    }
    if (arcV.kind === 'arc') {
      expect(arcV.start).toEqual([-2, 3]);
      expect(arcV.mid).toEqual([-6, 9]);
      expect(arcV.end).toEqual([-12, 3]);
    }
  });

  it('solves constraints cleanly on sketches containing polygon, spline, and arc shapes', () => {
    const hex: SketchShape = { id: 'hex', kind: 'polygon', cx: 14, cy: -8, r: 9, sides: 6 };
    const sp: SketchShape = {
      id: 'sp',
      kind: 'spline',
      closed: true,
      points: [
        [20, 0],
        [10, 15],
        [0, 0],
      ],
    };
    const arc: SketchShape = {
      id: 'arc',
      kind: 'arc',
      start: [0, 0],
      mid: [5, 5],
      end: [10, 0],
    };

    const solvedHex = solveSketchConstraints(
      [hex],
      [
        { id: 'c_fix', kind: 'fix_origin', shapeId: 'hex' },
        { id: 'c_rad', kind: 'radius', shapeId: 'hex', valueMm: 15 },
      ]
    );
    expect(solvedHex.converged).toBe(true);
    expect(solvedHex.dof).toBe(0);
    expect(solvedHex.status).toBe('fully-constrained');
    if (solvedHex.shapes[0].kind === 'polygon') {
      expect(solvedHex.shapes[0].cx).toBeCloseTo(0, 4);
      expect(solvedHex.shapes[0].cy).toBeCloseTo(0, 4);
      expect(solvedHex.shapes[0].r).toBeCloseTo(15, 4);
    }

    // Mixed sketch with polygon + spline + arc never crashes
    const mixed = solveSketchConstraints(
      [hex, sp, arc],
      [{ id: 'c_fix_hex', kind: 'fix_origin', shapeId: 'hex' }]
    );
    expect(mixed.converged).toBe(true);
    expect(mixed.shapes).toHaveLength(3);
  });
});
