import { describe, expect, it } from 'vitest';
import { parseForma } from '../../dsl/parser';
import {
  XY_GROUND_PLANE,
  type SketchSession,
  type SketchShape,
} from '../../types/sketch';
import {
  mirrorSketchShape,
  offsetSketchShape,
  patternSketchCircular,
  patternSketchLinear,
  pruneConstraintsForShapes,
  solveSketchConstraints,
  type SketchConstraint,
} from '../constraintSolver';
import { generateSketchCode } from '../sketchCodegen';

function expectParsesCleanly(formaSource: string): void {
  const { diagnostics } = parseForma(formaSource);
  expect(diagnostics, `Diagnostics for:\n${formaSource}`).toHaveLength(0);
}

describe('solveSketchConstraints — 2D geometric constraint solver', () => {
  it('snaps a tilted quadrilateral polyline into an exact axis-aligned rectangle with horizontal + vertical', () => {
    const tiltedQuad: SketchShape = {
      id: 'quad',
      kind: 'polyline',
      closed: true,
      points: [
        [2, -3],
        [41, 4],
        [45, 25],
        [-2, 19],
      ],
    };

    const constraints: SketchConstraint[] = [
      { id: 'h0', kind: 'horizontal', shapeId: 'quad', segIndex: 0 },
      { id: 'v1', kind: 'vertical', shapeId: 'quad', segIndex: 1 },
      { id: 'h2', kind: 'horizontal', shapeId: 'quad', segIndex: 2 },
      { id: 'v3', kind: 'vertical', shapeId: 'quad', segIndex: 3 },
    ];

    const res = solveSketchConstraints([tiltedQuad], constraints);

    expect(res.converged).toBe(true);
    expect(res.maxResidual).toBeLessThan(1e-4);
    expect(res.violatedIds).toEqual([]);
    expect(res.dof).toBe(4); // 8 coords - 4 independent H/V constraints
    expect(res.status).toBe('under-constrained');

    const solved = res.shapes[0];
    expect(solved.kind).toBe('polyline');
    if (solved.kind === 'polyline') {
      const [p0, p1, p2, p3] = solved.points;
      expect(Math.abs(p1[1] - p0[1])).toBeLessThan(1e-4); // seg 0 horizontal
      expect(Math.abs(p2[0] - p1[0])).toBeLessThan(1e-4); // seg 1 vertical
      expect(Math.abs(p3[1] - p2[1])).toBeLessThan(1e-4); // seg 2 horizontal
      expect(Math.abs(p0[0] - p3[0])).toBeLessThan(1e-4); // seg 3 vertical
      // Non-degenerate positive rectangle
      expect(Math.abs(p1[0] - p0[0])).toBeGreaterThan(20);
      expect(Math.abs(p2[1] - p1[1])).toBeGreaterThan(10);
    }
  });

  it('pulls Circle B center to match Circle A center cleanly via concentric', () => {
    const circleA: SketchShape = { id: 'cA', kind: 'circle', cx: 10, cy: -6, r: 12 };
    const circleB: SketchShape = { id: 'cB', kind: 'circle', cx: 34, cy: 18, r: 5 };

    // Free concentric: both centers converge cleanly together
    const freeRes = solveSketchConstraints(
      [circleA, circleB],
      [{ id: 'conc1', kind: 'concentric', shapeAId: 'cA', shapeBId: 'cB' }]
    );
    expect(freeRes.converged).toBe(true);
    expect(freeRes.maxResidual).toBeLessThan(1e-4);
    expect(freeRes.dof).toBe(4); // 6 vars - 2 eqs

    const sA = freeRes.shapes[0];
    const sB = freeRes.shapes[1];
    if (sA.kind === 'circle' && sB.kind === 'circle') {
      expect(sB.cx).toBeCloseTo(sA.cx, 4);
      expect(sB.cy).toBeCloseTo(sA.cy, 4);
      expect(sA.r).toBeCloseTo(12, 4);
      expect(sB.r).toBeCloseTo(5, 4);
    }

    // Anchored Circle A at origin: Circle B pulls all the way to (0, 0)
    const anchoredRes = solveSketchConstraints(
      [circleA, circleB],
      [
        { id: 'fixA', kind: 'fix_origin', shapeId: 'cA' },
        { id: 'conc2', kind: 'concentric', shapeAId: 'cA', shapeBId: 'cB' },
      ]
    );
    expect(anchoredRes.converged).toBe(true);
    expect(anchoredRes.maxResidual).toBeLessThan(1e-4);
    const aB = anchoredRes.shapes[1];
    if (aB.kind === 'circle') {
      expect(aB.cx).toBeCloseTo(0, 4);
      expect(aB.cy).toBeCloseTo(0, 4);
    }
  });

  it('equalizes two circle radii, two rect widths, and two polyline segment lengths via equal', () => {
    // 1. Two circles
    const c1: SketchShape = { id: 'c1', kind: 'circle', cx: -15, cy: 0, r: 6 };
    const c2: SketchShape = { id: 'c2', kind: 'circle', cx: 15, cy: 0, r: 14 };
    const circleRes = solveSketchConstraints(
      [c1, c2],
      [{ id: 'eq_c', kind: 'equal', shapeAId: 'c1', shapeBId: 'c2' }]
    );
    expect(circleRes.converged).toBe(true);
    expect(circleRes.maxResidual).toBeLessThan(1e-4);
    if (circleRes.shapes[0].kind === 'circle' && circleRes.shapes[1].kind === 'circle') {
      expect(circleRes.shapes[0].r).toBeCloseTo(circleRes.shapes[1].r, 4);
      expect(circleRes.shapes[0].r).toBeCloseTo(10, 4);
    }

    // 2. Two rect widths (explicit segA/segB = 0) and full rect equality
    const r1: SketchShape = { id: 'r1', kind: 'rect', cx: -20, cy: 0, w: 30, h: 12 };
    const r2: SketchShape = { id: 'r2', kind: 'rect', cx: 20, cy: 0, w: 18, h: 24 };
    const rectWidthRes = solveSketchConstraints(
      [r1, r2],
      [{ id: 'eq_rw', kind: 'equal', shapeAId: 'r1', shapeBId: 'r2', segA: 0, segB: 0 }]
    );
    expect(rectWidthRes.converged).toBe(true);
    if (rectWidthRes.shapes[0].kind === 'rect' && rectWidthRes.shapes[1].kind === 'rect') {
      expect(rectWidthRes.shapes[0].w).toBeCloseTo(rectWidthRes.shapes[1].w, 4);
      expect(rectWidthRes.shapes[0].w).toBeCloseTo(24, 4);
      // Heights unchanged when segA/segB target width only
      expect(rectWidthRes.shapes[0].h).toBeCloseTo(12, 4);
      expect(rectWidthRes.shapes[1].h).toBeCloseTo(24, 4);
    }

    const rectFullRes = solveSketchConstraints(
      [r1, r2],
      [{ id: 'eq_rfull', kind: 'equal', shapeAId: 'r1', shapeBId: 'r2' }]
    );
    expect(rectFullRes.converged).toBe(true);
    if (rectFullRes.shapes[0].kind === 'rect' && rectFullRes.shapes[1].kind === 'rect') {
      expect(rectFullRes.shapes[0].w).toBeCloseTo(rectFullRes.shapes[1].w, 4);
      expect(rectFullRes.shapes[0].h).toBeCloseTo(rectFullRes.shapes[1].h, 4);
    }

    // 3. Two polyline segment lengths
    const poly: SketchShape = {
      id: 'tri',
      kind: 'polyline',
      closed: true,
      points: [
        [0, 0],
        [20, 0],
        [10, 26],
      ],
    };
    const segRes = solveSketchConstraints(
      [poly],
      [{ id: 'eq_seg', kind: 'equal', shapeAId: 'tri', shapeBId: 'tri', segA: 0, segB: 1 }]
    );
    expect(segRes.converged).toBe(true);
    expect(segRes.maxResidual).toBeLessThan(1e-4);
    if (segRes.shapes[0].kind === 'polyline') {
      const [p0, p1, p2] = segRes.shapes[0].points;
      const len0 = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
      const len1 = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
      expect(len0).toBeCloseTo(len1, 4);
    }
  });

  it('locks exact dimensions via distance (42.5mm) and radius (R = 12mm)', () => {
    const rect: SketchShape = { id: 'rect1', kind: 'rect', cx: 0, cy: 0, w: 30, h: 15 };
    const circle: SketchShape = { id: 'circ1', kind: 'circle', cx: 25, cy: 0, r: 7 };
    const poly: SketchShape = {
      id: 'poly1',
      kind: 'polyline',
      closed: true,
      points: [
        [0, 0],
        [30, 5],
        [30, 25],
        [0, 25],
      ],
    };

    const res = solveSketchConstraints(
      [rect, circle, poly],
      [
        { id: 'd_rect_w', kind: 'distance', shapeId: 'rect1', axis: 'w', valueMm: 42.5 },
        { id: 'r_circ', kind: 'radius', shapeId: 'circ1', valueMm: 12 },
        { id: 'd_poly_0', kind: 'distance', shapeId: 'poly1', segIndex: 0, valueMm: 42.5 },
      ]
    );

    expect(res.converged).toBe(true);
    expect(res.maxResidual).toBeLessThan(1e-4);

    const sRect = res.shapes[0];
    const sCirc = res.shapes[1];
    const sPoly = res.shapes[2];

    if (sRect.kind === 'rect') {
      expect(sRect.w).toBeCloseTo(42.5, 4);
    }
    if (sCirc.kind === 'circle') {
      expect(sCirc.r).toBeCloseTo(12, 4);
    }
    if (sPoly.kind === 'polyline') {
      const [p0, p1] = sPoly.points;
      expect(Math.hypot(p1[0] - p0[0], p1[1] - p0[1])).toBeCloseTo(42.5, 4);
    }
  });

  it('converges accurately for perpendicular and parallel constraints on arbitrary 2D polyline segments', () => {
    // Arbitrary skewed quad with diagonal orientation
    const skewed: SketchShape = {
      id: 'skew',
      kind: 'polyline',
      closed: true,
      points: [
        [0, 0],
        [28, 12],
        [24, 38],
        [-10, 20],
      ],
    };

    const res = solveSketchConstraints(
      [skewed],
      [
        { id: 'par_02', kind: 'parallel', shapeAId: 'skew', segA: 0, shapeBId: 'skew', segB: 2 },
        { id: 'perp_01', kind: 'perpendicular', shapeAId: 'skew', segA: 0, shapeBId: 'skew', segB: 1 },
        { id: 'perp_03', kind: 'perpendicular', shapeAId: 'skew', segA: 0, shapeBId: 'skew', segB: 3 },
      ]
    );

    expect(res.converged).toBe(true);
    expect(res.maxResidual).toBeLessThan(1e-4);

    if (res.shapes[0].kind === 'polyline') {
      const [p0, p1, p2, p3] = res.shapes[0].points;
      const e0 = [p1[0] - p0[0], p1[1] - p0[1]];
      const e1 = [p2[0] - p1[0], p2[1] - p1[1]];
      const e2 = [p3[0] - p2[0], p3[1] - p2[1]];
      const e3 = [p0[0] - p3[0], p0[1] - p3[1]];

      const norm = (v: number[]) => Math.hypot(v[0], v[1]);
      // e0 || e2 (cross product ~ 0)
      const sin02 = Math.abs(e0[0] * e2[1] - e0[1] * e2[0]) / (norm(e0) * norm(e2));
      expect(sin02).toBeLessThan(1e-4);

      // e0 ⊥ e1 and e0 ⊥ e3 (dot product ~ 0)
      const cos01 = Math.abs(e0[0] * e1[0] + e0[1] * e1[1]) / (norm(e0) * norm(e1));
      const cos03 = Math.abs(e0[0] * e3[0] + e0[1] * e3[1]) / (norm(e0) * norm(e3));
      expect(cos01).toBeLessThan(1e-4);
      expect(cos03).toBeLessThan(1e-4);
    }

    // Also verify extreme 0° start for perpendicular (no zero-gradient trap!)
    const flatLines: SketchShape = {
      id: 'flat',
      kind: 'polyline',
      closed: false,
      points: [
        [0, 0],
        [20, 0],
        [40, 0],
      ],
    };
    const perpExtreme = solveSketchConstraints(
      [flatLines],
      [{ id: 'perp_ext', kind: 'perpendicular', shapeAId: 'flat', segA: 0, shapeBId: 'flat', segB: 1 }]
    );
    expect(perpExtreme.converged).toBe(true);
    expect(perpExtreme.maxResidual).toBeLessThan(1e-4);

    // Also verify extreme 90° start for parallel (no zero-gradient trap!)
    const rightAngleLines: SketchShape = {
      id: 'lshape',
      kind: 'polyline',
      closed: false,
      points: [
        [0, 0],
        [20, 0],
        [20, 20],
      ],
    };
    const parExtreme = solveSketchConstraints(
      [rightAngleLines],
      [{ id: 'par_ext', kind: 'parallel', shapeAId: 'lshape', segA: 0, shapeBId: 'lshape', segB: 1 }]
    );
    expect(parExtreme.converged).toBe(true);
    expect(parExtreme.maxResidual).toBeLessThan(1e-4);
  });

  it('produces status === fully-constrained (dof === 0) for fix_origin + distance on a circle and fully constrained polyline', () => {
    const circle: SketchShape = { id: 'c', kind: 'circle', cx: 14, cy: -9, r: 6 };

    const res = solveSketchConstraints(
      [circle],
      [
        { id: 'fix', kind: 'fix_origin', shapeId: 'c' },
        { id: 'dist', kind: 'distance', shapeId: 'c', valueMm: 24 },
      ]
    );

    expect(res.converged).toBe(true);
    expect(res.maxResidual).toBeLessThan(1e-4);
    expect(res.dof).toBe(0);
    expect(res.status).toBe('fully-constrained');
    expect(res.violatedIds).toEqual([]);

    const solved = res.shapes[0];
    if (solved.kind === 'circle') {
      expect(solved.cx).toBeCloseTo(0, 4);
      expect(solved.cy).toBeCloseTo(0, 4);
      expect(solved.r).toBeCloseTo(12, 4); // diameter 24mm => R = 12mm
    }

    // 4-vertex closed quad polyline: 4 H/V + 2 side distances + fix_origin (2 eqs) = 8 independent eqs -> 0 DOF
    const quad: SketchShape = {
      id: 'q',
      kind: 'polyline',
      closed: true,
      points: [
        [2, -1],
        [32, 3],
        [34, 21],
        [-1, 18],
      ],
    };
    const quadRes = solveSketchConstraints(
      [quad],
      [
        { id: 'h0', kind: 'horizontal', shapeId: 'q', segIndex: 0 },
        { id: 'v1', kind: 'vertical', shapeId: 'q', segIndex: 1 },
        { id: 'h2', kind: 'horizontal', shapeId: 'q', segIndex: 2 },
        { id: 'v3', kind: 'vertical', shapeId: 'q', segIndex: 3 },
        { id: 'd0', kind: 'distance', shapeId: 'q', segIndex: 0, valueMm: 40 },
        { id: 'd1', kind: 'distance', shapeId: 'q', segIndex: 1, valueMm: 20 },
        { id: 'fixq', kind: 'fix_origin', shapeId: 'q' },
      ]
    );
    expect(quadRes.converged).toBe(true);
    expect(quadRes.maxResidual).toBeLessThan(1e-4);
    expect(quadRes.dof).toBe(0);
    expect(quadRes.status).toBe('fully-constrained');
  });

  it('detects over-constrained conflicting constraints and reports violatedIds cleanly', () => {
    const circle: SketchShape = { id: 'c', kind: 'circle', cx: 0, cy: 0, r: 10 };

    const conflict = solveSketchConstraints(
      [circle],
      [
        { id: 'r1', kind: 'radius', shapeId: 'c', valueMm: 8 },
        { id: 'r2', kind: 'radius', shapeId: 'c', valueMm: 16 },
      ]
    );

    expect(conflict.converged).toBe(false);
    expect(conflict.status).toBe('over-constrained');
    expect(conflict.violatedIds).toContain('r1');
    expect(conflict.violatedIds).toContain('r2');
  });

  it('snaps vertices cleanly with coincident and prunes constraints for deleted shapes', () => {
    const pA: SketchShape = {
      id: 'pA',
      kind: 'polyline',
      closed: true,
      points: [
        [0, 0],
        [10, 0],
        [5, 10],
      ],
    };
    const pB: SketchShape = {
      id: 'pB',
      kind: 'polyline',
      closed: true,
      points: [
        [14, 3],
        [24, 3],
        [19, 13],
      ],
    };

    const constraints: SketchConstraint[] = [
      { id: 'coinc', kind: 'coincident', shapeAId: 'pA', vertexA: 1, shapeBId: 'pB', vertexB: 0 },
    ];
    const res = solveSketchConstraints([pA, pB], constraints);
    expect(res.converged).toBe(true);
    if (res.shapes[0].kind === 'polyline' && res.shapes[1].kind === 'polyline') {
      expect(res.shapes[0].points[1][0]).toBeCloseTo(res.shapes[1].points[0][0], 4);
      expect(res.shapes[0].points[1][1]).toBeCloseTo(res.shapes[1].points[0][1], 4);
    }

    expect(pruneConstraintsForShapes(constraints, [pA])).toHaveLength(0);
    expect(pruneConstraintsForShapes(constraints, [pA, pB])).toHaveLength(1);
  });
});

describe('offsetSketchShape & mirrorSketchShape', () => {
  it('offsets rects, circles, slots, and closed polylines outward and inward cleanly', () => {
    const rect: SketchShape = { id: 'r1', kind: 'rect', cx: 5, cy: -4, w: 30, h: 20, cornerR: 3 };
    const rectOut = offsetSketchShape(rect, 2);
    const rectIn = offsetSketchShape(rect, -2);
    expect(rectOut?.kind).toBe('rect');
    if (rectOut?.kind === 'rect') {
      expect(rectOut.w).toBeCloseTo(34, 4);
      expect(rectOut.h).toBeCloseTo(24, 4);
      expect(rectOut.cornerR).toBeCloseTo(5, 4);
      expect(rectOut.cx).toBe(5);
      expect(rectOut.cy).toBe(-4);
    }
    if (rectIn?.kind === 'rect') {
      expect(rectIn.w).toBeCloseTo(26, 4);
      expect(rectIn.h).toBeCloseTo(16, 4);
      expect(rectIn.cornerR).toBeCloseTo(1, 4);
    }
    expect(offsetSketchShape(rect, -12)).toBeNull();

    const circle: SketchShape = { id: 'c1', kind: 'circle', cx: 10, cy: 10, r: 8 };
    const circOut = offsetSketchShape(circle, 2.5);
    const circIn = offsetSketchShape(circle, -3);
    if (circOut?.kind === 'circle') expect(circOut.r).toBeCloseTo(10.5, 4);
    if (circIn?.kind === 'circle') expect(circIn.r).toBeCloseTo(5, 4);
    expect(offsetSketchShape(circle, -8)).toBeNull();

    const slot: SketchShape = { id: 's1', kind: 'slot', cx: 0, cy: 0, length: 24, width: 10 };
    const slotOut = offsetSketchShape(slot, 2);
    const slotIn = offsetSketchShape(slot, -2);
    if (slotOut?.kind === 'slot') {
      expect(slotOut.length).toBeCloseTo(28, 4);
      expect(slotOut.width).toBeCloseTo(14, 4);
    }
    if (slotIn?.kind === 'slot') {
      expect(slotIn.length).toBeCloseTo(20, 4);
      expect(slotIn.width).toBeCloseTo(6, 4);
    }
    expect(offsetSketchShape(slot, -6)).toBeNull();

    // Closed square polyline (both CCW and CW)
    const squareCCW: SketchShape = {
      id: 'p_ccw',
      kind: 'polyline',
      closed: true,
      points: [
        [0, 0],
        [20, 0],
        [20, 20],
        [0, 20],
      ],
    };
    const polyOut = offsetSketchShape(squareCCW, 2);
    expect(polyOut?.kind).toBe('polyline');
    if (polyOut?.kind === 'polyline') {
      expect(polyOut.points).toEqual([
        [-2, -2],
        [22, -2],
        [22, 22],
        [-2, 22],
      ]);
    }
    const polyIn = offsetSketchShape(squareCCW, -2);
    if (polyIn?.kind === 'polyline') {
      expect(polyIn.points).toEqual([
        [2, 2],
        [18, 2],
        [18, 18],
        [2, 18],
      ]);
    }
    expect(offsetSketchShape(squareCCW, -12)).toBeNull();

    // CW square should still expand outward on +2mm
    const squareCW: SketchShape = {
      id: 'p_cw',
      kind: 'polyline',
      closed: true,
      points: [
        [0, 0],
        [0, 20],
        [20, 20],
        [20, 0],
      ],
    };
    const cwOut = offsetSketchShape(squareCW, 2);
    if (cwOut?.kind === 'polyline') {
      expect(cwOut.points).toEqual([
        [-2, -2],
        [-2, 22],
        [22, 22],
        [22, -2],
      ]);
    }
  });

  it('mirrors rects, circles, slots, and polylines cleanly across U and V axes', () => {
    const rect: SketchShape = { id: 'r1', kind: 'rect', cx: 12, cy: 7, w: 10, h: 6 };
    const mirU = mirrorSketchShape(rect, 'U');
    const mirV = mirrorSketchShape(rect, 'V');
    if (mirU.kind === 'rect') {
      expect(mirU.cx).toBe(12);
      expect(mirU.cy).toBe(-7);
      expect(mirU.id).not.toBe(rect.id);
    }
    if (mirV.kind === 'rect') {
      expect(mirV.cx).toBe(-12);
      expect(mirV.cy).toBe(7);
    }

    const circle: SketchShape = { id: 'c1', kind: 'circle', cx: -8, cy: 15, r: 4 };
    const cMirU = mirrorSketchShape(circle, 'U');
    const cMirV = mirrorSketchShape(circle, 'V');
    if (cMirU.kind === 'circle') {
      expect(cMirU.cx).toBe(-8);
      expect(cMirU.cy).toBe(-15);
    }
    if (cMirV.kind === 'circle') {
      expect(cMirV.cx).toBe(8);
      expect(cMirV.cy).toBe(15);
    }

    const slot: SketchShape = { id: 's1', kind: 'slot', cx: 6, cy: -9, length: 18, width: 6 };
    const sMirU = mirrorSketchShape(slot, 'U');
    const sMirV = mirrorSketchShape(slot, 'V');
    if (sMirU.kind === 'slot') {
      expect(sMirU.cx).toBe(6);
      expect(sMirU.cy).toBe(9);
    }
    if (sMirV.kind === 'slot') {
      expect(sMirV.cx).toBe(-6);
      expect(sMirV.cy).toBe(-9);
    }

    const poly: SketchShape = {
      id: 'p1',
      kind: 'polyline',
      closed: true,
      points: [
        [2, 3],
        [12, 3],
        [12, 10],
      ],
    };
    const pMirU = mirrorSketchShape(poly, 'U');
    const pMirV = mirrorSketchShape(poly, 'V');
    if (pMirU.kind === 'polyline') {
      expect(pMirU.points).toEqual([
        [2, -3],
        [12, -3],
        [12, -10],
      ]);
    }
    if (pMirV.kind === 'polyline') {
      expect(pMirV.points).toEqual([
        [-2, 3],
        [-12, 3],
        [-12, 10],
      ]);
    }
  });

  it('compiles constrained, offset, and mirrored shapes to zero-diagnostic .forma code', () => {
    const rawQuad: SketchShape = {
      id: 'q1',
      kind: 'polyline',
      closed: true,
      points: [
        [1, -2],
        [40, 3],
        [42, 22],
        [-1, 18],
      ],
    };
    const solved = solveSketchConstraints(
      [rawQuad],
      [
        { id: 'h0', kind: 'horizontal', shapeId: 'q1', segIndex: 0 },
        { id: 'v1', kind: 'vertical', shapeId: 'q1', segIndex: 1 },
        { id: 'h2', kind: 'horizontal', shapeId: 'q1', segIndex: 2 },
        { id: 'v3', kind: 'vertical', shapeId: 'q1', segIndex: 3 },
        { id: 'fix', kind: 'fix_origin', shapeId: 'q1' },
      ]
    );
    expect(solved.converged).toBe(true);

    const baseRect: SketchShape = { id: 'r1', kind: 'rect', cx: 15, cy: 10, w: 20, h: 12, cornerR: 2 };
    const offRect = offsetSketchShape(baseRect, 2)!;
    const mirRect = mirrorSketchShape(baseRect, 'V');
    const baseCircle: SketchShape = { id: 'c1', kind: 'circle', cx: 15, cy: 10, r: 5 };
    const mirCircle = mirrorSketchShape(baseCircle, 'U');
    const baseSlot: SketchShape = { id: 's1', kind: 'slot', cx: 0, cy: -18, length: 24, width: 8 };
    const offSlot = offsetSketchShape(baseSlot, -1.5)!;
    const offQuad = offsetSketchShape(solved.shapes[0], 2)!;

    const session: SketchSession = {
      active: true,
      plane: XY_GROUND_PLANE,
      tool: 'select',
      shapes: [
        solved.shapes[0],
        offQuad,
        offRect,
        mirRect,
        mirCircle,
        offSlot,
      ],
      gridSnapMm: 1,
    };

    const code = generateSketchCode(session, 'new-part', 12);
    expect(code.expression.length).toBeGreaterThan(0);
    expectParsesCleanly(`part constrained_sketch = ${code.expression}`);
  });
});

describe('patternSketchLinear & patternSketchCircular — 2D sketch patterns', () => {
  it('generates 1D and 2D linear grids excluding index (0,0) with unique IDs', () => {
    const hole: SketchShape = { id: 'h0', kind: 'circle', cx: 5, cy: 10, r: 2.75 };

    // 1D linear array
    const row = patternSketchLinear(hole, { countX: 4, spacingX: 15, idPrefix: 'bolt' });
    expect(row).toHaveLength(3);
    expect(new Set([hole.id, ...row.map((s) => s.id)]).size).toBe(4);
    for (const copy of row) {
      expect(copy.id.startsWith('bolt_')).toBe(true);
    }
    expect(
      row.map((s) => (s.kind === 'circle' ? [s.cx, s.cy, s.r] : null))
    ).toEqual([
      [20, 10, 2.75],
      [35, 10, 2.75],
      [50, 10, 2.75],
    ]);

    // 2D grid array (3 × 2 = 6 total → 5 new copies)
    const grid = patternSketchLinear(hole, {
      countX: 3,
      countY: 2,
      spacingX: 20,
      spacingY: -12,
    });
    expect(grid).toHaveLength(5);
    expect(
      grid.map((s) => (s.kind === 'circle' ? [s.cx, s.cy] : null))
    ).toEqual([
      [25, 10],
      [45, 10],
      [5, -2],
      [25, -2],
      [45, -2],
    ]);

    // Degenerate 1×1 returns empty array
    expect(patternSketchLinear(hole, { countX: 1, countY: 1, spacingX: 10, spacingY: 10 })).toEqual([]);
  });

  it('patterns all 7 SketchShape kinds linearly while preserving geometry attributes', () => {
    const shapes: SketchShape[] = [
      { id: 'r', kind: 'rect', cx: 0, cy: 0, w: 10, h: 6, cornerR: 1.5, construction: true },
      { id: 'c', kind: 'circle', cx: 2, cy: 3, r: 4 },
      { id: 's', kind: 'slot', cx: -5, cy: 4, length: 16, width: 6 },
      { id: 'pg', kind: 'polygon', cx: 0, cy: 0, r: 8, sides: 6, rotationDeg: 15 },
      { id: 'pl', kind: 'polyline', closed: true, points: [[0, 0], [10, 0], [5, 8]], cornerR: 1 },
      { id: 'sp', kind: 'spline', closed: false, points: [[0, 0], [5, 6], [12, 2]] },
      { id: 'ar', kind: 'arc', start: [0, 0], mid: [5, 5], end: [10, 0] },
    ];

    for (const shape of shapes) {
      const copies = patternSketchLinear(shape, { countX: 2, countY: 2, spacingX: 10, spacingY: 20 });
      expect(copies).toHaveLength(3);
      expect(copies.every((c) => c.kind === shape.kind && c.id !== shape.id)).toBe(true);
    }

    const arcCopy = patternSketchLinear(shapes[6], { countX: 2, spacingX: 10, spacingY: 0 })[0];
    expect(arcCopy.kind).toBe('arc');
    if (arcCopy.kind === 'arc') {
      expect(arcCopy.start).toEqual([10, 0]);
      expect(arcCopy.mid).toEqual([15, 5]);
      expect(arcCopy.end).toEqual([20, 0]);
    }
  });

  it('generates exact bolt-circle patterns with preserved radius and full symmetry', () => {
    const boltHole: SketchShape = { id: 'bolt0', kind: 'circle', cx: 25, cy: 0, r: 2.75 };
    const copies = patternSketchCircular(boltHole, { count: 6, centerU: 0, centerV: 0 });
    expect(copies).toHaveLength(5);

    const allHoles = [boltHole, ...copies];
    expect(new Set(allHoles.map((s) => s.id)).size).toBe(6);

    let sumU = 0;
    let sumV = 0;
    for (const h of allHoles) {
      expect(h.kind).toBe('circle');
      if (h.kind === 'circle') {
        expect(h.r).toBeCloseTo(2.75, 4);
        expect(Math.hypot(h.cx, h.cy)).toBeCloseTo(25, 3);
        sumU += h.cx;
        sumV += h.cy;
      }
    }
    // Symmetric 6-hole bolt circle centroid equals pattern center (0, 0)
    expect(sumU / 6).toBeCloseTo(0, 3);
    expect(sumV / 6).toBeCloseTo(0, 3);

    // Non-origin pivot (10, -5) with 4 holes
    const offCenterHole: SketchShape = { id: 'oc0', kind: 'circle', cx: 22, cy: -5, r: 3 };
    const offCopies = patternSketchCircular(offCenterHole, {
      count: 4,
      centerU: 10,
      centerV: -5,
    });
    expect(offCopies).toHaveLength(3);
    expect(
      offCopies.map((s) => (s.kind === 'circle' ? [s.cx, s.cy] : null))
    ).toEqual([
      [10, 7],
      [-2, -5],
      [10, -17],
    ]);

    // Partial 180° arc with count = 3 spans 0°, 90°, 180°
    const semiCopies = patternSketchCircular(boltHole, {
      count: 3,
      centerU: 0,
      centerV: 0,
      totalAngleDeg: 180,
    });
    expect(semiCopies).toHaveLength(2);
    expect(
      semiCopies.map((s) => (s.kind === 'circle' ? [s.cx, s.cy] : null))
    ).toEqual([
      [0, 25],
      [-25, 0],
    ]);
  });

  it('rotates rects, slots, polygons, polylines, splines, and arcs cleanly in circular patterns', () => {
    // 1. Rect at 90° multiples stays native rect with swapped w/h at 90° & 270°
    const rect: SketchShape = { id: 'r0', kind: 'rect', cx: 20, cy: 0, w: 12, h: 6, cornerR: 1 };
    const rectQuad = patternSketchCircular(rect, { count: 4 });
    expect(rectQuad).toHaveLength(3);
    expect(rectQuad[0].kind).toBe('rect');
    if (rectQuad[0].kind === 'rect') {
      expect(rectQuad[0].cx).toBeCloseTo(0, 3);
      expect(rectQuad[0].cy).toBeCloseTo(20, 3);
      expect(rectQuad[0].w).toBe(6);
      expect(rectQuad[0].h).toBe(12);
    }

    // 2. Rect rotated off 90° multiples (60°, 120°, ...) converts to closed 4-pt polyline with exact side lengths
    const rectHex = patternSketchCircular(rect, { count: 6 });
    expect(rectHex).toHaveLength(5);
    const rot60 = rectHex[0];
    expect(rot60.kind).toBe('polyline');
    if (rot60.kind === 'polyline') {
      expect(rot60.closed).toBe(true);
      expect(rot60.cornerR).toBe(1);
      expect(rot60.points).toHaveLength(4);
      const [p0, p1, p2, p3] = rot60.points;
      expect(Math.hypot(p1[0] - p0[0], p1[1] - p0[1])).toBeCloseTo(12, 3);
      expect(Math.hypot(p2[0] - p1[0], p2[1] - p1[1])).toBeCloseTo(6, 3);
      const cx = (p0[0] + p1[0] + p2[0] + p3[0]) / 4;
      const cy = (p0[1] + p1[1] + p2[1] + p3[1]) / 4;
      expect(Math.hypot(cx, cy)).toBeCloseTo(20, 3);
    }

    // 3. Slot at 90° swaps length/width; slot at 60° converts to smooth closed stadium polyline
    const slot: SketchShape = { id: 'sl0', kind: 'slot', cx: 18, cy: 0, length: 12, width: 4 };
    const slot90 = patternSketchCircular(slot, { count: 4 })[0];
    expect(slot90.kind).toBe('slot');
    if (slot90.kind === 'slot') {
      expect(slot90.length).toBe(4);
      expect(slot90.width).toBe(12);
    }
    const slot60 = patternSketchCircular(slot, { count: 6 })[0];
    expect(slot60.kind).toBe('polyline');
    if (slot60.kind === 'polyline') {
      expect(slot60.closed).toBe(true);
      expect(slot60.points.length).toBeGreaterThanOrEqual(20);
    }

    // 4. Polygon updates rotationDeg when rotateCopies=true, keeps upright when rotateCopies=false
    const hex: SketchShape = { id: 'hx0', kind: 'polygon', cx: 20, cy: 0, r: 5, sides: 6, rotationDeg: 10 };
    const hexRot = patternSketchCircular(hex, { count: 6, rotateCopies: true })[0];
    const hexNoRot = patternSketchCircular(hex, { count: 6, rotateCopies: false })[0];
    if (hexRot.kind === 'polygon' && hexNoRot.kind === 'polygon') {
      expect(hexRot.rotationDeg).toBeCloseTo(70, 3);
      expect(hexNoRot.rotationDeg).toBeCloseTo(10, 3);
      expect(Math.hypot(hexRot.cx, hexRot.cy)).toBeCloseTo(20, 3);
    }

    // 5. Polyline, spline, and arc preserve exact edge lengths and distances from origin
    const poly: SketchShape = {
      id: 'pl0',
      kind: 'polyline',
      closed: true,
      points: [
        [15, -2],
        [25, -2],
        [20, 4],
      ],
    };
    const polyCopy = patternSketchCircular(poly, { count: 3 })[0];
    expect(polyCopy.kind).toBe('polyline');
    if (polyCopy.kind === 'polyline') {
      const origLen = Math.hypot(25 - 15, 0);
      const copyLen = Math.hypot(
        polyCopy.points[1][0] - polyCopy.points[0][0],
        polyCopy.points[1][1] - polyCopy.points[0][1]
      );
      expect(copyLen).toBeCloseTo(origLen, 3);
    }

    const arc: SketchShape = {
      id: 'a0',
      kind: 'arc',
      start: [10, 0],
      mid: [15, 5],
      end: [20, 0],
    };
    const arcCopy = patternSketchCircular(arc, { count: 4 })[0];
    expect(arcCopy.kind).toBe('arc');
    if (arcCopy.kind === 'arc') {
      expect(arcCopy.start[0]).toBeCloseTo(0, 3);
      expect(arcCopy.start[1]).toBeCloseTo(10, 3);
      expect(arcCopy.mid[0]).toBeCloseTo(-5, 3);
      expect(arcCopy.mid[1]).toBeCloseTo(15, 3);
      expect(arcCopy.end[0]).toBeCloseTo(0, 3);
      expect(arcCopy.end[1]).toBeCloseTo(20, 3);
    }

    const spline: SketchShape = {
      id: 'sp0',
      kind: 'spline',
      closed: true,
      points: [
        [12, 0],
        [18, 4],
        [18, -4],
      ],
    };
    const splineCopies = patternSketchCircular(spline, { count: 3 });
    expect(splineCopies).toHaveLength(2);
    expect(splineCopies.every((s) => s.kind === 'spline')).toBe(true);

    // 6. Patterned bolt-circle + rotated shapes compile to valid zero-diagnostic .forma code
    const outerFlange: SketchShape = { id: 'flange', kind: 'circle', cx: 0, cy: 0, r: 40 };
    const m5Hole: SketchShape = { id: 'm5h', kind: 'circle', cx: 28, cy: 0, r: 2.75 };
    const boltRing = [m5Hole, ...patternSketchCircular(m5Hole, { count: 6 })];
    const patternSession: SketchSession = {
      active: true,
      plane: XY_GROUND_PLANE,
      tool: 'select',
      shapes: [outerFlange, ...boltRing, rect, ...rectHex, slot, slot60],
      gridSnapMm: 1,
    };
    const generated = generateSketchCode(patternSession, 'new-part', 8);
    expect(generated.expression.length).toBeGreaterThan(0);
    expectParsesCleanly(`part patterned_flange = ${generated.expression}`);
  });
});
