import type { SketchShape } from '../types/sketch';

export type SketchConstraint =
  | { id: string; kind: 'horizontal'; shapeId: string; segIndex: number }
  | { id: string; kind: 'vertical'; shapeId: string; segIndex: number }
  | {
      id: string;
      kind: 'distance';
      shapeId: string;
      segIndex?: number;
      axis?: 'w' | 'h';
      valueMm: number;
    }
  | { id: string; kind: 'radius'; shapeId: string; valueMm: number }
  | { id: string; kind: 'concentric'; shapeAId: string; shapeBId: string }
  | {
      id: string;
      kind: 'equal';
      shapeAId: string;
      shapeBId: string;
      segA?: number;
      segB?: number;
    }
  | {
      id: string;
      kind: 'coincident';
      shapeAId: string;
      vertexA: number;
      shapeBId: string;
      vertexB: number;
    }
  | {
      id: string;
      kind: 'parallel';
      shapeAId: string;
      segA: number;
      shapeBId: string;
      segB: number;
    }
  | {
      id: string;
      kind: 'perpendicular';
      shapeAId: string;
      segA: number;
      shapeBId: string;
      segB: number;
    }
  | { id: string; kind: 'fix_origin'; shapeId: string };

export interface ConstraintSolveOptions {
  maxIterations?: number;
  tolerance?: number;
  initialLambda?: number;
}

export interface ConstraintSolveResult {
  shapes: SketchShape[];
  converged: boolean;
  maxResidual: number;
  iterations: number;
  dof: number; // totalVariables - rank(J)
  status: 'under-constrained' | 'fully-constrained' | 'over-constrained';
  violatedIds: string[];
}

// ---------------------------------------------------------------------------
// Internal Variable Layout & Linear Expression Helpers
// ---------------------------------------------------------------------------

type LinTerm = readonly [varIndex: number, coeff: number];
type LinExpr = LinTerm[];

interface PointExpr {
  u: LinExpr;
  v: LinExpr;
}

interface SegmentExpr {
  a: PointExpr;
  b: PointExpr;
}

interface ShapeVarInfo {
  shape: SketchShape;
  offset: number;
}

interface EvaluatedSystem {
  residuals: number[];
  jacobian: number[][];
  rowConstraintIds: string[];
}

const MIN_DIM_MM = 0.05;
const ZERO_CLEAN_EPS = 1e-10;
const GEOM_EPS = 1e-6;

let derivedShapeSeq = 0;

function nextDerivedId(baseId: string, suffix: string): string {
  derivedShapeSeq += 1;
  return `${baseId}_${suffix}_${derivedShapeSeq}`;
}

function cleanZero(n: number): number {
  if (!Number.isFinite(n) || Math.abs(n) < ZERO_CLEAN_EPS) return 0;
  return n;
}

function roundGeom(n: number): number {
  if (!Number.isFinite(n) || Math.abs(n) < 1e-7) return 0;
  const r = Math.round(n * 10000) / 10000;
  return Object.is(r, -0) || Math.abs(r) < 1e-9 ? 0 : r;
}

function evalLin(expr: LinExpr, x: Float64Array): number {
  let sum = 0;
  for (let i = 0; i < expr.length; i++) {
    const [idx, coeff] = expr[i];
    sum += coeff * x[idx];
  }
  return sum;
}

function addLinGrad(row: number[], expr: LinExpr, scale: number): void {
  if (scale === 0) return;
  for (let i = 0; i < expr.length; i++) {
    const [idx, coeff] = expr[i];
    row[idx] += coeff * scale;
  }
}

function wrapIndex(index: number, length: number, closed: boolean): number | null {
  if (length <= 0) return null;
  if (closed) {
    return ((index % length) + length) % length;
  }
  if (index < 0 || index >= length) return null;
  return index;
}

function getCenterExpr(info: ShapeVarInfo): PointExpr | null {
  const { shape, offset } = info;
  switch (shape.kind) {
    case 'rect':
    case 'circle':
    case 'slot':
    case 'polygon':
      return {
        u: [[offset, 1]],
        v: [[offset + 1, 1]],
      };
    case 'polyline':
    case 'spline': {
      const n = shape.points.length;
      if (n === 0) return null;
      const inv = 1 / n;
      const u: LinExpr = [];
      const v: LinExpr = [];
      for (let i = 0; i < n; i++) {
        u.push([offset + i * 2, inv]);
        v.push([offset + i * 2 + 1, inv]);
      }
      return { u, v };
    }
    case 'arc': {
      const inv = 1 / 3;
      return {
        u: [
          [offset, inv],
          [offset + 2, inv],
          [offset + 4, inv],
        ],
        v: [
          [offset + 1, inv],
          [offset + 3, inv],
          [offset + 5, inv],
        ],
      };
    }
  }
}

function getVertexExpr(info: ShapeVarInfo, vertexIndex: number): PointExpr | null {
  const { shape, offset } = info;
  switch (shape.kind) {
    case 'polyline':
    case 'spline': {
      const n = shape.points.length;
      const idx = wrapIndex(vertexIndex, n, shape.closed);
      if (idx === null) return null;
      return {
        u: [[offset + idx * 2, 1]],
        v: [[offset + idx * 2 + 1, 1]],
      };
    }
    case 'rect': {
      if (vertexIndex === -1) {
        return { u: [[offset, 1]], v: [[offset + 1, 1]] };
      }
      const c = ((vertexIndex % 4) + 4) % 4;
      const sx = c === 1 || c === 2 ? 0.5 : -0.5;
      const sy = c === 2 || c === 3 ? 0.5 : -0.5;
      return {
        u: [
          [offset, 1],
          [offset + 2, sx],
        ],
        v: [
          [offset + 1, 1],
          [offset + 3, sy],
        ],
      };
    }
    case 'circle':
    case 'polygon': {
      if (vertexIndex === 0) {
        return { u: [[offset, 1]], v: [[offset + 1, 1]] };
      }
      const q = ((vertexIndex - 1) % 4 + 4) % 4;
      if (q === 0) {
        return {
          u: [
            [offset, 1],
            [offset + 2, 1],
          ],
          v: [[offset + 1, 1]],
        };
      }
      if (q === 1) {
        return {
          u: [[offset, 1]],
          v: [
            [offset + 1, 1],
            [offset + 2, 1],
          ],
        };
      }
      if (q === 2) {
        return {
          u: [
            [offset, 1],
            [offset + 2, -1],
          ],
          v: [[offset + 1, 1]],
        };
      }
      return {
        u: [[offset, 1]],
        v: [
          [offset + 1, 1],
          [offset + 2, -1],
        ],
      };
    }
    case 'slot': {
      return { u: [[offset, 1]], v: [[offset + 1, 1]] };
    }
    case 'arc': {
      if (vertexIndex === 0) {
        return { u: [[offset, 1]], v: [[offset + 1, 1]] };
      }
      if (vertexIndex === 1) {
        return { u: [[offset + 2, 1]], v: [[offset + 3, 1]] };
      }
      if (vertexIndex === 2) {
        return { u: [[offset + 4, 1]], v: [[offset + 5, 1]] };
      }
      return null;
    }
  }
}

function getSegmentExpr(info: ShapeVarInfo, segIndex: number): SegmentExpr | null {
  const { shape } = info;
  if (shape.kind === 'polyline') {
    const n = shape.points.length;
    if (n < 2) return null;
    if (!shape.closed && (segIndex < 0 || segIndex >= n - 1)) return null;
    const idxA = wrapIndex(segIndex, n, shape.closed);
    const idxB = wrapIndex(segIndex + 1, n, shape.closed);
    if (idxA === null || idxB === null || idxA === idxB) return null;
    const a = getVertexExpr(info, idxA);
    const b = getVertexExpr(info, idxB);
    return a && b ? { a, b } : null;
  }
  if (shape.kind === 'rect') {
    const idxA = ((segIndex % 4) + 4) % 4;
    const idxB = (idxA + 1) % 4;
    const a = getVertexExpr(info, idxA);
    const b = getVertexExpr(info, idxB);
    return a && b ? { a, b } : null;
  }
  return null;
}

interface ScalarMeasure {
  value: number;
  addGrad: (row: number[], scale: number) => void;
}

function getScalarMeasure(
  info: ShapeVarInfo,
  x: Float64Array,
  segIndex: number | undefined,
  useDiameterForCircle: boolean
): ScalarMeasure | null {
  const { shape, offset } = info;
  switch (shape.kind) {
    case 'circle':
    case 'polygon': {
      const k = useDiameterForCircle ? 2 : 1;
      return {
        value: k * x[offset + 2],
        addGrad: (row, scale) => {
          row[offset + 2] += k * scale;
        },
      };
    }
    case 'rect': {
      const isH = segIndex !== undefined && Math.abs(segIndex) % 2 === 1;
      const varIdx = offset + (isH ? 3 : 2);
      return {
        value: x[varIdx],
        addGrad: (row, scale) => {
          row[varIdx] += scale;
        },
      };
    }
    case 'slot': {
      const isH = segIndex !== undefined && Math.abs(segIndex) % 2 === 1;
      const varIdx = offset + (isH ? 3 : 2);
      return {
        value: x[varIdx],
        addGrad: (row, scale) => {
          row[varIdx] += scale;
        },
      };
    }
    case 'polyline': {
      const seg = getSegmentExpr(info, segIndex ?? 0);
      if (!seg) return null;
      const dx = evalLin(seg.b.u, x) - evalLin(seg.a.u, x);
      const dy = evalLin(seg.b.v, x) - evalLin(seg.a.v, x);
      const len = Math.hypot(dx, dy);
      const nx = len > 1e-8 ? dx / len : 1;
      const ny = len > 1e-8 ? dy / len : 0;
      return {
        value: len,
        addGrad: (row, scale) => {
          addLinGrad(row, seg.b.u, nx * scale);
          addLinGrad(row, seg.a.u, -nx * scale);
          addLinGrad(row, seg.b.v, ny * scale);
          addLinGrad(row, seg.a.v, -ny * scale);
        },
      };
    }
    case 'spline':
    case 'arc':
      return null;
  }
}

// ---------------------------------------------------------------------------
// State Vector Packing / Unpacking
// ---------------------------------------------------------------------------

interface PackedState {
  x: Float64Array;
  positiveIndices: number[];
  shapeMap: Map<string, ShapeVarInfo>;
}

function packShapes(shapes: SketchShape[]): PackedState {
  const values: number[] = [];
  const positiveIndices: number[] = [];
  const shapeMap = new Map<string, ShapeVarInfo>();

  for (const shape of shapes) {
    const offset = values.length;
    shapeMap.set(shape.id, { shape, offset });
    switch (shape.kind) {
      case 'rect':
        values.push(shape.cx, shape.cy, Math.max(MIN_DIM_MM, shape.w), Math.max(MIN_DIM_MM, shape.h));
        positiveIndices.push(offset + 2, offset + 3);
        break;
      case 'circle':
      case 'polygon':
        values.push(shape.cx, shape.cy, Math.max(MIN_DIM_MM, shape.r));
        positiveIndices.push(offset + 2);
        break;
      case 'slot':
        values.push(
          shape.cx,
          shape.cy,
          Math.max(MIN_DIM_MM, shape.length),
          Math.max(MIN_DIM_MM, shape.width)
        );
        positiveIndices.push(offset + 2, offset + 3);
        break;
      case 'polyline':
      case 'spline':
        for (const [u, v] of shape.points) {
          values.push(u, v);
        }
        break;
      case 'arc':
        values.push(
          shape.start[0],
          shape.start[1],
          shape.mid[0],
          shape.mid[1],
          shape.end[0],
          shape.end[1]
        );
        break;
    }
  }

  return {
    x: new Float64Array(values),
    positiveIndices,
    shapeMap,
  };
}

function clampStateInPlace(x: Float64Array, positiveIndices: number[]): void {
  for (let i = 0; i < positiveIndices.length; i++) {
    const idx = positiveIndices[i];
    if (x[idx] < MIN_DIM_MM) {
      x[idx] = MIN_DIM_MM;
    }
  }
}

function unpackShapes(shapes: SketchShape[], x: Float64Array): SketchShape[] {
  let offset = 0;
  return shapes.map((shape): SketchShape => {
    switch (shape.kind) {
      case 'rect': {
        const cx = cleanZero(x[offset]);
        const cy = cleanZero(x[offset + 1]);
        const w = Math.max(MIN_DIM_MM, x[offset + 2]);
        const h = Math.max(MIN_DIM_MM, x[offset + 3]);
        offset += 4;
        return {
          ...shape,
          cx,
          cy,
          w,
          h,
        };
      }
      case 'circle': {
        const cx = cleanZero(x[offset]);
        const cy = cleanZero(x[offset + 1]);
        const r = Math.max(MIN_DIM_MM, x[offset + 2]);
        offset += 3;
        return {
          ...shape,
          cx,
          cy,
          r,
        };
      }
      case 'polygon': {
        const cx = cleanZero(x[offset]);
        const cy = cleanZero(x[offset + 1]);
        const r = Math.max(MIN_DIM_MM, x[offset + 2]);
        offset += 3;
        return {
          ...shape,
          cx,
          cy,
          r,
        };
      }
      case 'slot': {
        const cx = cleanZero(x[offset]);
        const cy = cleanZero(x[offset + 1]);
        const length = Math.max(MIN_DIM_MM, x[offset + 2]);
        const width = Math.max(MIN_DIM_MM, x[offset + 3]);
        offset += 4;
        return {
          ...shape,
          cx,
          cy,
          length,
          width,
        };
      }
      case 'polyline': {
        const points: [number, number][] = [];
        for (let i = 0; i < shape.points.length; i++) {
          points.push([cleanZero(x[offset]), cleanZero(x[offset + 1])]);
          offset += 2;
        }
        return {
          ...shape,
          points,
        };
      }
      case 'spline': {
        const points: [number, number][] = [];
        for (let i = 0; i < shape.points.length; i++) {
          points.push([cleanZero(x[offset]), cleanZero(x[offset + 1])]);
          offset += 2;
        }
        return {
          ...shape,
          points,
        };
      }
      case 'arc': {
        const start: [number, number] = [cleanZero(x[offset]), cleanZero(x[offset + 1])];
        const mid: [number, number] = [cleanZero(x[offset + 2]), cleanZero(x[offset + 3])];
        const end: [number, number] = [cleanZero(x[offset + 4]), cleanZero(x[offset + 5])];
        offset += 6;
        return {
          ...shape,
          start,
          mid,
          end,
        };
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Residual & Analytic Jacobian Assembly
// ---------------------------------------------------------------------------

function evaluateSystem(
  x: Float64Array,
  constraints: SketchConstraint[],
  shapeMap: Map<string, ShapeVarInfo>
): EvaluatedSystem {
  const n = x.length;
  const residuals: number[] = [];
  const jacobian: number[][] = [];
  const rowConstraintIds: string[] = [];

  const pushRow = (constraintId: string, residual: number): number[] => {
    const row = new Array<number>(n).fill(0);
    residuals.push(residual);
    jacobian.push(row);
    rowConstraintIds.push(constraintId);
    return row;
  };

  for (const c of constraints) {
    switch (c.kind) {
      case 'horizontal': {
        const info = shapeMap.get(c.shapeId);
        if (!info || info.shape.kind !== 'polyline') break;
        const seg = getSegmentExpr(info, c.segIndex);
        if (!seg) break;
        const r = evalLin(seg.b.v, x) - evalLin(seg.a.v, x);
        const row = pushRow(c.id, r);
        addLinGrad(row, seg.b.v, 1);
        addLinGrad(row, seg.a.v, -1);
        break;
      }

      case 'vertical': {
        const info = shapeMap.get(c.shapeId);
        if (!info || info.shape.kind !== 'polyline') break;
        const seg = getSegmentExpr(info, c.segIndex);
        if (!seg) break;
        const r = evalLin(seg.b.u, x) - evalLin(seg.a.u, x);
        const row = pushRow(c.id, r);
        addLinGrad(row, seg.b.u, 1);
        addLinGrad(row, seg.a.u, -1);
        break;
      }

      case 'fix_origin': {
        const info = shapeMap.get(c.shapeId);
        if (!info) break;
        const ctr = getCenterExpr(info);
        if (!ctr) break;
        const ru = evalLin(ctr.u, x);
        const rowU = pushRow(c.id, ru);
        addLinGrad(rowU, ctr.u, 1);

        const rv = evalLin(ctr.v, x);
        const rowV = pushRow(c.id, rv);
        addLinGrad(rowV, ctr.v, 1);
        break;
      }

      case 'radius': {
        const info = shapeMap.get(c.shapeId);
        if (!info) break;
        const target = Math.max(MIN_DIM_MM, c.valueMm);
        if (info.shape.kind === 'circle' || info.shape.kind === 'polygon') {
          const row = pushRow(c.id, x[info.offset + 2] - target);
          row[info.offset + 2] += 1;
        } else if (info.shape.kind === 'slot') {
          const row = pushRow(c.id, 0.5 * x[info.offset + 3] - target);
          row[info.offset + 3] += 0.5;
        }
        break;
      }

      case 'distance': {
        const info = shapeMap.get(c.shapeId);
        if (!info) break;
        const target = Math.max(MIN_DIM_MM, c.valueMm);
        if (info.shape.kind === 'rect' || info.shape.kind === 'slot') {
          const isH =
            c.axis === 'h' ||
            (c.axis === undefined && c.segIndex !== undefined && Math.abs(c.segIndex) % 2 === 1);
          const varIdx = info.offset + (isH ? 3 : 2);
          const row = pushRow(c.id, x[varIdx] - target);
          row[varIdx] += 1;
        } else if (info.shape.kind === 'circle' || info.shape.kind === 'polygon') {
          // Linear span / diameter across circle or circumscribed polygon: 2 * r = valueMm
          const row = pushRow(c.id, 2 * x[info.offset + 2] - target);
          row[info.offset + 2] += 2;
        } else if (info.shape.kind === 'polyline') {
          const measure = getScalarMeasure(info, x, c.segIndex ?? 0, true);
          if (!measure) break;
          const row = pushRow(c.id, measure.value - target);
          measure.addGrad(row, 1);
        }
        break;
      }

      case 'concentric': {
        if (c.shapeAId === c.shapeBId) break;
        const infoA = shapeMap.get(c.shapeAId);
        const infoB = shapeMap.get(c.shapeBId);
        if (!infoA || !infoB) break;
        const ctrA = getCenterExpr(infoA);
        const ctrB = getCenterExpr(infoB);
        if (!ctrA || !ctrB) break;

        const ru = evalLin(ctrB.u, x) - evalLin(ctrA.u, x);
        const rowU = pushRow(c.id, ru);
        addLinGrad(rowU, ctrB.u, 1);
        addLinGrad(rowU, ctrA.u, -1);

        const rv = evalLin(ctrB.v, x) - evalLin(ctrA.v, x);
        const rowV = pushRow(c.id, rv);
        addLinGrad(rowV, ctrB.v, 1);
        addLinGrad(rowV, ctrA.v, -1);
        break;
      }

      case 'coincident': {
        if (c.shapeAId === c.shapeBId && c.vertexA === c.vertexB) break;
        const infoA = shapeMap.get(c.shapeAId);
        const infoB = shapeMap.get(c.shapeBId);
        if (!infoA || !infoB) break;
        const ptA = getVertexExpr(infoA, c.vertexA);
        const ptB = getVertexExpr(infoB, c.vertexB);
        if (!ptA || !ptB) break;

        const ru = evalLin(ptB.u, x) - evalLin(ptA.u, x);
        const rowU = pushRow(c.id, ru);
        addLinGrad(rowU, ptB.u, 1);
        addLinGrad(rowU, ptA.u, -1);

        const rv = evalLin(ptB.v, x) - evalLin(ptA.v, x);
        const rowV = pushRow(c.id, rv);
        addLinGrad(rowV, ptB.v, 1);
        addLinGrad(rowV, ptA.v, -1);
        break;
      }

      case 'equal': {
        const infoA = shapeMap.get(c.shapeAId);
        const infoB = shapeMap.get(c.shapeBId);
        if (!infoA || !infoB) break;

        const noSegs = c.segA === undefined && c.segB === undefined;
        if (c.shapeAId === c.shapeBId && (noSegs || (c.segA ?? 0) === (c.segB ?? 0))) {
          break;
        }

        if (noSegs && infoA.shape.kind === 'rect' && infoB.shape.kind === 'rect') {
          const rowW = pushRow(c.id, x[infoA.offset + 2] - x[infoB.offset + 2]);
          rowW[infoA.offset + 2] += 1;
          rowW[infoB.offset + 2] -= 1;

          const rowH = pushRow(c.id, x[infoA.offset + 3] - x[infoB.offset + 3]);
          rowH[infoA.offset + 3] += 1;
          rowH[infoB.offset + 3] -= 1;
          break;
        }

        if (noSegs && infoA.shape.kind === 'slot' && infoB.shape.kind === 'slot') {
          const rowL = pushRow(c.id, x[infoA.offset + 2] - x[infoB.offset + 2]);
          rowL[infoA.offset + 2] += 1;
          rowL[infoB.offset + 2] -= 1;

          const rowW = pushRow(c.id, x[infoA.offset + 3] - x[infoB.offset + 3]);
          rowW[infoA.offset + 3] += 1;
          rowW[infoB.offset + 3] -= 1;
          break;
        }

        const bothRadial =
          (infoA.shape.kind === 'circle' || infoA.shape.kind === 'polygon') &&
          (infoB.shape.kind === 'circle' || infoB.shape.kind === 'polygon');
        const mA = getScalarMeasure(infoA, x, c.segA, !bothRadial);
        const mB = getScalarMeasure(infoB, x, c.segB, !bothRadial);
        if (!mA || !mB) break;

        const row = pushRow(c.id, mA.value - mB.value);
        mA.addGrad(row, 1);
        mB.addGrad(row, -1);
        break;
      }

      case 'parallel':
      case 'perpendicular': {
        if (c.shapeAId === c.shapeBId && c.segA === c.segB) break;
        const infoA = shapeMap.get(c.shapeAId);
        const infoB = shapeMap.get(c.shapeBId);
        if (!infoA || !infoB) break;
        const segA = getSegmentExpr(infoA, c.segA);
        const segB = getSegmentExpr(infoB, c.segB);
        if (!segA || !segB) break;

        const ux = evalLin(segA.b.u, x) - evalLin(segA.a.u, x);
        const uy = evalLin(segA.b.v, x) - evalLin(segA.a.v, x);
        const vx = evalLin(segB.b.u, x) - evalLin(segB.a.u, x);
        const vy = evalLin(segB.b.v, x) - evalLin(segB.a.v, x);

        const lenU2 = ux * ux + uy * uy;
        const lenV2 = vx * vx + vy * vy;
        if (lenU2 < 1e-10 || lenV2 < 1e-10) break;

        const cross = ux * vy - uy * vx;
        const dot = ux * vx + uy * vy;

        // Exact signed angular residual in [-pi/2, pi/2] with dr/d(theta_v - theta_u) === +1 everywhere
        const r =
          c.kind === 'parallel'
            ? dot >= 0
              ? Math.atan2(cross, dot)
              : Math.atan2(-cross, -dot)
            : cross >= 0
              ? Math.atan2(-dot, cross)
              : Math.atan2(dot, -cross);

        const row = pushRow(c.id, r);
        const invU2 = 1 / lenU2;
        const invV2 = 1 / lenV2;

        addLinGrad(row, segA.b.u, uy * invU2);
        addLinGrad(row, segA.a.u, -uy * invU2);
        addLinGrad(row, segA.b.v, -ux * invU2);
        addLinGrad(row, segA.a.v, ux * invU2);

        addLinGrad(row, segB.b.u, -vy * invV2);
        addLinGrad(row, segB.a.u, vy * invV2);
        addLinGrad(row, segB.b.v, vx * invV2);
        addLinGrad(row, segB.a.v, -vx * invV2);
        break;
      }
    }
  }

  return { residuals, jacobian, rowConstraintIds };
}

// ---------------------------------------------------------------------------
// Dense Linear Algebra: Cholesky + Gauss-Jordan Fallback & Numerical Rank
// ---------------------------------------------------------------------------

/** Solve symmetric positive-definite system A * dx = b via Cholesky, falling back to Gauss-Jordan. */
function solveLinearSystem(A: Float64Array, b: Float64Array, n: number): Float64Array | null {
  if (n === 0) return new Float64Array(0);

  // Attempt Cholesky L * L^T = A
  const L = new Float64Array(n * n);
  let choleskyOk = true;

  for (let i = 0; i < n; i++) {
    const rowI = i * n;
    for (let j = 0; j <= i; j++) {
      let sum = A[rowI + j];
      const rowJ = j * n;
      for (let k = 0; k < j; k++) {
        sum -= L[rowI + k] * L[rowJ + k];
      }
      if (i === j) {
        if (sum <= 1e-14 || !Number.isFinite(sum)) {
          choleskyOk = false;
          break;
        }
        L[rowI + j] = Math.sqrt(sum);
      } else {
        L[rowI + j] = sum / L[rowJ + j];
      }
    }
    if (!choleskyOk) break;
  }

  if (choleskyOk) {
    // Forward substitution: L * y = b
    const y = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let sum = b[i];
      const rowI = i * n;
      for (let k = 0; k < i; k++) {
        sum -= L[rowI + k] * y[k];
      }
      y[i] = sum / L[rowI + i];
    }

    // Back substitution: L^T * dx = y
    const dx = new Float64Array(n);
    for (let i = n - 1; i >= 0; i--) {
      let sum = y[i];
      for (let k = i + 1; k < n; k++) {
        sum -= L[k * n + i] * dx[k];
      }
      dx[i] = sum / L[i * n + i];
    }
    return dx;
  }

  // Fallback: Gaussian elimination with partial pivoting
  const M = new Float64Array(n * (n + 1));
  const stride = n + 1;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      M[i * stride + j] = A[i * n + j];
    }
    M[i * stride + n] = b[i];
  }

  for (let col = 0; col < n; col++) {
    let pivRow = col;
    let pivVal = Math.abs(M[col * stride + col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r * stride + col]);
      if (v > pivVal) {
        pivVal = v;
        pivRow = r;
      }
    }
    if (pivVal < 1e-14) return null;

    if (pivRow !== col) {
      for (let j = col; j <= n; j++) {
        const tmp = M[col * stride + j];
        M[col * stride + j] = M[pivRow * stride + j];
        M[pivRow * stride + j] = tmp;
      }
    }

    const diag = M[col * stride + col];
    for (let r = col + 1; r < n; r++) {
      const factor = M[r * stride + col] / diag;
      if (factor === 0) continue;
      for (let j = col + 1; j <= n; j++) {
        M[r * stride + j] -= factor * M[col * stride + j];
      }
    }
  }

  const dx = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let sum = M[i * stride + n];
    for (let j = i + 1; j < n; j++) {
      sum -= M[i * stride + j] * dx[j];
    }
    dx[i] = sum / M[i * stride + i];
  }
  return dx;
}

/** Compute numerical rank of m x n Jacobian via row-normalized complete-pivoting elimination. */
function computeJacobianRank(jacobian: number[][], numCols: number): number {
  if (jacobian.length === 0 || numCols === 0) return 0;

  // Normalize nonzero rows so mm-scale and radian-scale constraints share a uniform pivot tolerance
  const rows: number[][] = [];
  for (let i = 0; i < jacobian.length; i++) {
    const src = jacobian[i];
    let normSq = 0;
    for (let j = 0; j < numCols; j++) {
      normSq += src[j] * src[j];
    }
    if (normSq > 1e-20) {
      const invNorm = 1 / Math.sqrt(normSq);
      const copy = new Array<number>(numCols);
      for (let j = 0; j < numCols; j++) {
        copy[j] = src[j] * invNorm;
      }
      rows.push(copy);
    }
  }

  const numRows = rows.length;
  if (numRows === 0) return 0;

  const limit = Math.min(numRows, numCols);
  const rankTol = 1e-6;
  let rank = 0;

  for (let k = 0; k < limit; k++) {
    let pivRow = k;
    let pivCol = k;
    let maxVal = 0;

    for (let i = k; i < numRows; i++) {
      const rowI = rows[i];
      for (let j = k; j < numCols; j++) {
        const v = Math.abs(rowI[j]);
        if (v > maxVal) {
          maxVal = v;
          pivRow = i;
          pivCol = j;
        }
      }
    }

    if (maxVal <= rankTol) break;

    if (pivRow !== k) {
      const tmp = rows[k];
      rows[k] = rows[pivRow];
      rows[pivRow] = tmp;
    }

    if (pivCol !== k) {
      for (let i = k; i < numRows; i++) {
        const rowI = rows[i];
        const tmp = rowI[k];
        rowI[k] = rowI[pivCol];
        rowI[pivCol] = tmp;
      }
    }

    const pivot = rows[k][k];
    rank += 1;

    for (let i = k + 1; i < numRows; i++) {
      const rowI = rows[i];
      const factor = rowI[k] / pivot;
      if (Math.abs(factor) < 1e-14) continue;
      for (let j = k + 1; j < numCols; j++) {
        rowI[j] -= factor * rows[k][j];
      }
    }
  }

  return rank;
}

function residualStats(residuals: number[]): { cost: number; maxResidual: number } {
  let sumSq = 0;
  let maxRes = 0;
  for (let i = 0; i < residuals.length; i++) {
    const a = Math.abs(residuals[i]);
    if (a > maxRes) maxRes = a;
    sumSq += residuals[i] * residuals[i];
  }
  return { cost: 0.5 * sumSq, maxResidual: maxRes };
}

// ---------------------------------------------------------------------------
// Public Levenberg-Marquardt 2D Geometric Constraint Solver
// ---------------------------------------------------------------------------

/**
 * Solve 2D geometric sketch constraints using damped Gauss-Newton (Levenberg-Marquardt)
 * with Marquardt diagonal scaling, exact analytic Jacobians, and rank-based DOF analysis.
 */
export function solveSketchConstraints(
  shapes: SketchShape[],
  constraints: SketchConstraint[],
  options?: ConstraintSolveOptions
): ConstraintSolveResult {
  const maxIterations = Math.max(1, options?.maxIterations ?? 40);
  const tolerance = options?.tolerance ?? 1e-4;
  const polishTolerance = Math.max(1e-11, Math.min(tolerance * 1e-3, 1e-7));
  let lambda = options?.initialLambda ?? 1e-3;

  const { x, positiveIndices, shapeMap } = packShapes(shapes);
  const n = x.length;

  let sys = evaluateSystem(x, constraints, shapeMap);
  const m = sys.residuals.length;
  let { cost, maxResidual } = residualStats(sys.residuals);
  let iterations = 0;

  if (m > 0 && n > 0 && maxResidual >= polishTolerance) {
    const JtJ = new Float64Array(n * n);
    const A = new Float64Array(n * n);
    const g = new Float64Array(n);
    const xTrial = new Float64Array(n);

    for (let iter = 1; iter <= maxIterations; iter++) {
      // Assemble normal equations JtJ = J^T J and g = -J^T r
      JtJ.fill(0);
      g.fill(0);

      for (let rowIdx = 0; rowIdx < m; rowIdx++) {
        const row = sys.jacobian[rowIdx];
        const rVal = sys.residuals[rowIdx];

        // Collect nonzero columns in this sparse constraint row for fast O(k^2) accumulation
        const nzCols: number[] = [];
        for (let j = 0; j < n; j++) {
          if (row[j] !== 0) nzCols.push(j);
        }

        for (let a = 0; a < nzCols.length; a++) {
          const i = nzCols[a];
          const Ji = row[i];
          g[i] -= Ji * rVal;
          const rowOffset = i * n;
          for (let b = a; b < nzCols.length; b++) {
            const j = nzCols[b];
            const val = Ji * row[j];
            JtJ[rowOffset + j] += val;
            if (i !== j) {
              JtJ[j * n + i] += val;
            }
          }
        }
      }

      // Check gradient norm (stationary point for conflicting constraints)
      let maxGrad = 0;
      for (let i = 0; i < n; i++) {
        const ag = Math.abs(g[i]);
        if (ag > maxGrad) maxGrad = ag;
      }
      if (maxGrad < 1e-12) {
        break;
      }

      iterations = iter;
      let accepted = false;
      let stepNorm = 0;

      for (let attempt = 0; attempt < 16; attempt++) {
        A.set(JtJ);
        for (let i = 0; i < n; i++) {
          const diagScale = Math.max(JtJ[i * n + i], 1e-6);
          A[i * n + i] += lambda * diagScale;
        }

        const dx = solveLinearSystem(A, g, n);
        if (!dx) {
          lambda = Math.min(1e12, lambda * 4);
          continue;
        }

        stepNorm = 0;
        for (let i = 0; i < n; i++) {
          const d = dx[i];
          if (!Number.isFinite(d)) {
            stepNorm = Number.NaN;
            break;
          }
          const ad = Math.abs(d);
          if (ad > stepNorm) stepNorm = ad;
          xTrial[i] = x[i] + d;
        }

        if (!Number.isFinite(stepNorm)) {
          lambda = Math.min(1e12, lambda * 4);
          continue;
        }

        clampStateInPlace(xTrial, positiveIndices);
        const trialSys = evaluateSystem(xTrial, constraints, shapeMap);
        const trialStats = residualStats(trialSys.residuals);

        if (
          trialStats.cost < cost - 1e-15 ||
          trialStats.maxResidual < maxResidual - 1e-12
        ) {
          x.set(xTrial);
          sys = trialSys;
          cost = trialStats.cost;
          maxResidual = trialStats.maxResidual;
          lambda = Math.max(1e-10, lambda * 0.3);
          accepted = true;
          break;
        }

        lambda = Math.min(1e12, lambda * 4);
        if (lambda >= 1e12) break;
      }

      if (maxResidual < polishTolerance) {
        break;
      }
      if (!accepted || stepNorm < 1e-10) {
        break;
      }
    }
  }

  const converged = maxResidual < tolerance;
  const rank = computeJacobianRank(sys.jacobian, n);
  const dof = Math.max(0, n - rank);

  const violatedSet = new Set<string>();
  for (let i = 0; i < sys.residuals.length; i++) {
    if (Math.abs(sys.residuals[i]) >= tolerance) {
      violatedSet.add(sys.rowConstraintIds[i]);
    }
  }
  const violatedIds = Array.from(violatedSet);

  let status: ConstraintSolveResult['status'];
  if (!converged || m > rank) {
    status = 'over-constrained';
  } else if (n > 0 && dof === 0) {
    status = 'fully-constrained';
  } else {
    status = 'under-constrained';
  }

  return {
    shapes: unpackShapes(shapes, x),
    converged,
    maxResidual,
    iterations,
    dof,
    status,
    violatedIds,
  };
}

// ---------------------------------------------------------------------------
// Sketch Geometry Operations: Offset & Mirror
// ---------------------------------------------------------------------------

function cleanPolygonVertices(points: [number, number][]): [number, number][] {
  const cleaned: [number, number][] = [];
  for (const pt of points) {
    if (cleaned.length === 0) {
      cleaned.push(pt);
      continue;
    }
    const prev = cleaned[cleaned.length - 1];
    if (Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > GEOM_EPS) {
      cleaned.push(pt);
    }
  }
  if (cleaned.length >= 2) {
    const first = cleaned[0];
    const last = cleaned[cleaned.length - 1];
    if (Math.hypot(last[0] - first[0], last[1] - first[1]) <= GEOM_EPS) {
      cleaned.pop();
    }
  }
  return cleaned;
}

function signedPolygonArea2(pts: [number, number][]): number {
  let area2 = 0;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[(i + 1) % n];
    area2 += x0 * y1 - x1 * y0;
  }
  return area2;
}

/**
 * Classic Fusion 360 Offset: expands (deltaMm > 0) or insets (deltaMm < 0)
 * a rect, circle, slot, or closed polyline uniformly by `deltaMm`.
 * Returns `null` if the inset collapses or inverts the profile.
 */
export function offsetSketchShape(
  shape: SketchShape,
  deltaMm: number
): SketchShape | null {
  if (!Number.isFinite(deltaMm)) return null;

  switch (shape.kind) {
    case 'rect': {
      const w = roundGeom(shape.w + 2 * deltaMm);
      const h = roundGeom(shape.h + 2 * deltaMm);
      if (w <= 0.1 || h <= 0.1) return null;

      let cornerR: number | undefined = undefined;
      if (shape.cornerR !== undefined && shape.cornerR > 0) {
        const nextR = roundGeom(shape.cornerR + deltaMm);
        const maxR = Math.min(w, h) / 2 - 0.05;
        if (nextR > 0.05 && maxR > 0.05) {
          cornerR = Math.min(nextR, roundGeom(maxR));
        }
      }

      return {
        id: nextDerivedId(shape.id, 'off'),
        kind: 'rect',
        cx: roundGeom(shape.cx),
        cy: roundGeom(shape.cy),
        w,
        h,
        ...(cornerR !== undefined ? { cornerR } : {}),
        ...(shape.construction ? { construction: true } : {}),
      };
    }

    case 'circle': {
      const r = roundGeom(shape.r + deltaMm);
      if (r <= 0.1) return null;
      return {
        id: nextDerivedId(shape.id, 'off'),
        kind: 'circle',
        cx: roundGeom(shape.cx),
        cy: roundGeom(shape.cy),
        r,
        ...(shape.construction ? { construction: true } : {}),
      };
    }

    case 'slot': {
      const length = roundGeom(shape.length + 2 * deltaMm);
      const width = roundGeom(shape.width + 2 * deltaMm);
      if (length <= 0.1 || width <= 0.1) return null;
      return {
        id: nextDerivedId(shape.id, 'off'),
        kind: 'slot',
        cx: roundGeom(shape.cx),
        cy: roundGeom(shape.cy),
        length,
        width,
        ...(shape.construction ? { construction: true } : {}),
      };
    }

    case 'polyline': {
      if (!shape.closed) return null;
      const pts = cleanPolygonVertices(shape.points);
      const n = pts.length;
      if (n < 3) return null;

      const origArea2 = signedPolygonArea2(pts);
      if (Math.abs(origArea2) < 1e-4) return null;

      // For CCW (area2 > 0), outward normal of edge (dx, dy) is (dy, -dx)/len; for CW, (-dy, dx)/len
      const windingSign = origArea2 > 0 ? 1 : -1;
      const edgeNormals: [number, number][] = [];
      const edgeDirs: [number, number][] = [];

      for (let i = 0; i < n; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % n];
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const len = Math.hypot(dx, dy);
        if (len <= GEOM_EPS) return null;
        edgeDirs.push([dx / len, dy / len]);
        edgeNormals.push([(windingSign * dy) / len, (-windingSign * dx) / len]);
      }

      const miterLimit = 4 * Math.abs(deltaMm);
      const outPts: [number, number][] = [];

      for (let i = 0; i < n; i++) {
        const nPrev = edgeNormals[(i - 1 + n) % n];
        const nCurr = edgeNormals[i];
        const bx = nPrev[0] + nCurr[0];
        const by = nPrev[1] + nCurr[1];
        const denom = 1 + (nPrev[0] * nCurr[0] + nPrev[1] * nCurr[1]);

        let ox: number;
        let oy: number;
        if (denom > 1e-4) {
          ox = (deltaMm / denom) * bx;
          oy = (deltaMm / denom) * by;
          const offLen = Math.hypot(ox, oy);
          if (miterLimit > 0 && offLen > miterLimit) {
            const scale = miterLimit / offLen;
            ox *= scale;
            oy *= scale;
          }
        } else {
          // Near 180-degree spike fallback
          ox = deltaMm * nCurr[0];
          oy = deltaMm * nCurr[1];
        }

        outPts.push([roundGeom(pts[i][0] + ox), roundGeom(pts[i][1] + oy)]);
      }

      const newArea2 = signedPolygonArea2(outPts);
      if (newArea2 * origArea2 <= 0 || Math.abs(newArea2) < 0.02) {
        return null;
      }

      // Reject inset/offset that reversed any edge direction (self-crossing collapse)
      for (let i = 0; i < n; i++) {
        const a = outPts[i];
        const b = outPts[(i + 1) % n];
        const ndx = b[0] - a[0];
        const ndy = b[1] - a[1];
        const dot = ndx * edgeDirs[i][0] + ndy * edgeDirs[i][1];
        if (dot <= 1e-3) {
          return null;
        }
      }

      let cornerR: number | undefined = undefined;
      if (shape.cornerR !== undefined && shape.cornerR > 0) {
        const nextR = roundGeom(shape.cornerR + deltaMm);
        if (nextR > 0.05) cornerR = nextR;
      }

      return {
        id: nextDerivedId(shape.id, 'off'),
        kind: 'polyline',
        points: outPts,
        closed: true,
        ...(cornerR !== undefined ? { cornerR } : {}),
        ...(shape.construction ? { construction: true } : {}),
      };
    }

    case 'polygon': {
      const r = roundGeom(shape.r + deltaMm);
      if (r <= 0.1) return null;
      return {
        ...shape,
        id: nextDerivedId(shape.id, 'off'),
        cx: roundGeom(shape.cx),
        cy: roundGeom(shape.cy),
        r,
      };
    }

    case 'spline': {
      if (shape.points.length < 3) return null;
      let cx = 0;
      let cy = 0;
      for (const [u, v] of shape.points) {
        cx += u;
        cy += v;
      }
      cx /= shape.points.length;
      cy /= shape.points.length;

      const outPts: [number, number][] = [];
      for (const [u, v] of shape.points) {
        const dx = u - cx;
        const dy = v - cy;
        const dist = Math.hypot(dx, dy);
        if (dist < GEOM_EPS) {
          if (deltaMm < 0) return null;
          outPts.push([roundGeom(u), roundGeom(v)]);
          continue;
        }
        const nextDist = dist + deltaMm;
        if (nextDist <= 0.1) return null;
        const scale = nextDist / dist;
        outPts.push([roundGeom(cx + dx * scale), roundGeom(cy + dy * scale)]);
      }

      return {
        ...shape,
        id: nextDerivedId(shape.id, 'off'),
        points: outPts,
      };
    }

    case 'arc': {
      const [x1, y1] = shape.start;
      const [x2, y2] = shape.mid;
      const [x3, y3] = shape.end;
      const det = 2 * (x1 * (y2 - y3) + x2 * (y3 - y1) + x3 * (y1 - y2));
      if (Math.abs(det) < 1e-6) return null;

      const aSq = x1 * x1 + y1 * y1;
      const bSq = x2 * x2 + y2 * y2;
      const cSq = x3 * x3 + y3 * y3;
      const ux = (aSq * (y2 - y3) + bSq * (y3 - y1) + cSq * (y1 - y2)) / det;
      const uy = (aSq * (x3 - x2) + bSq * (x1 - x3) + cSq * (x2 - x1)) / det;
      const r = Math.hypot(x1 - ux, y1 - uy);
      const nextR = r + deltaMm;
      if (!Number.isFinite(r) || r < GEOM_EPS || nextR <= 0.1 || r > 1e6) {
        return null;
      }
      const scale = nextR / r;
      const scalePt = (p: [number, number]): [number, number] => [
        roundGeom(ux + (p[0] - ux) * scale),
        roundGeom(uy + (p[1] - uy) * scale),
      ];
      return {
        ...shape,
        id: nextDerivedId(shape.id, 'off'),
        start: scalePt(shape.start),
        mid: scalePt(shape.mid),
        end: scalePt(shape.end),
      };
    }
  }
}

/**
 * Classic SolidWorks Mirror Entities across the local U axis (v = 0, flips v -> -v)
 * or local V axis (u = 0, flips u -> -u).
 */
export function mirrorSketchShape(
  shape: SketchShape,
  axis: 'U' | 'V'
): SketchShape {
  const suffix = axis === 'U' ? 'mirU' : 'mirV';
  const mirrorPt = ([u, v]: [number, number]): [number, number] => [
    roundGeom(axis === 'V' ? -u : u),
    roundGeom(axis === 'U' ? -v : v),
  ];

  switch (shape.kind) {
    case 'rect':
      return {
        ...shape,
        id: nextDerivedId(shape.id, suffix),
        cx: roundGeom(axis === 'V' ? -shape.cx : shape.cx),
        cy: roundGeom(axis === 'U' ? -shape.cy : shape.cy),
      };

    case 'circle':
      return {
        ...shape,
        id: nextDerivedId(shape.id, suffix),
        cx: roundGeom(axis === 'V' ? -shape.cx : shape.cx),
        cy: roundGeom(axis === 'U' ? -shape.cy : shape.cy),
      };

    case 'slot':
      return {
        ...shape,
        id: nextDerivedId(shape.id, suffix),
        cx: roundGeom(axis === 'V' ? -shape.cx : shape.cx),
        cy: roundGeom(axis === 'U' ? -shape.cy : shape.cy),
      };

    case 'polyline':
      return {
        ...shape,
        id: nextDerivedId(shape.id, suffix),
        points: shape.points.map(mirrorPt),
      };

    case 'polygon':
      return {
        ...shape,
        id: nextDerivedId(shape.id, suffix),
        cx: roundGeom(axis === 'V' ? -shape.cx : shape.cx),
        cy: roundGeom(axis === 'U' ? -shape.cy : shape.cy),
        ...(shape.rotationDeg !== undefined
          ? {
              rotationDeg: roundGeom(
                axis === 'V' ? -shape.rotationDeg : 180 - shape.rotationDeg
              ),
            }
          : {}),
      };

    case 'spline':
      return {
        ...shape,
        id: nextDerivedId(shape.id, suffix),
        points: shape.points.map(mirrorPt),
      };

    case 'arc':
      return {
        ...shape,
        id: nextDerivedId(shape.id, suffix),
        start: mirrorPt(shape.start),
        mid: mirrorPt(shape.mid),
        end: mirrorPt(shape.end),
      };
  }
}

/**
 * Utility: prune any constraints referencing shapes that no longer exist in `shapes`.
 */
export function pruneConstraintsForShapes(
  constraints: SketchConstraint[],
  shapes: SketchShape[]
): SketchConstraint[] {
  const validIds = new Set(shapes.map((s) => s.id));
  return constraints.filter((c) => {
    switch (c.kind) {
      case 'horizontal':
      case 'vertical':
      case 'distance':
      case 'radius':
      case 'fix_origin':
        return validIds.has(c.shapeId);
      case 'concentric':
      case 'equal':
      case 'coincident':
      case 'parallel':
      case 'perpendicular':
        return validIds.has(c.shapeAId) && validIds.has(c.shapeBId);
    }
  });
}

// ---------------------------------------------------------------------------
// 2D Sketch Linear & Circular Pattern Generators
// ---------------------------------------------------------------------------

export interface SketchLinearPatternOptions {
  countX: number;
  countY?: number;
  spacingX: number;
  spacingY?: number;
  idPrefix?: string;
}

export interface SketchCircularPatternOptions {
  count: number;
  centerU?: number;
  centerV?: number;
  totalAngleDeg?: number;
  rotateCopies?: boolean;
  idPrefix?: string;
}

function nextPatternId(baseId: string, idPrefix: string | undefined, tag: string): string {
  derivedShapeSeq += 1;
  if (idPrefix && idPrefix.trim().length > 0) {
    return `${idPrefix.trim()}_${tag}_${derivedShapeSeq}`;
  }
  return `${baseId}_${tag}_${derivedShapeSeq}`;
}

function translateShape(
  shape: SketchShape,
  du: number,
  dv: number,
  id: string
): SketchShape {
  const shiftPt = ([u, v]: [number, number]): [number, number] => [
    roundGeom(u + du),
    roundGeom(v + dv),
  ];

  switch (shape.kind) {
    case 'rect':
      return {
        ...shape,
        id,
        cx: roundGeom(shape.cx + du),
        cy: roundGeom(shape.cy + dv),
      };
    case 'circle':
      return {
        ...shape,
        id,
        cx: roundGeom(shape.cx + du),
        cy: roundGeom(shape.cy + dv),
      };
    case 'slot':
      return {
        ...shape,
        id,
        cx: roundGeom(shape.cx + du),
        cy: roundGeom(shape.cy + dv),
      };
    case 'polygon':
      return {
        ...shape,
        id,
        cx: roundGeom(shape.cx + du),
        cy: roundGeom(shape.cy + dv),
      };
    case 'polyline':
      return {
        ...shape,
        id,
        points: shape.points.map(shiftPt),
      };
    case 'spline':
      return {
        ...shape,
        id,
        points: shape.points.map(shiftPt),
      };
    case 'arc':
      return {
        ...shape,
        id,
        start: shiftPt(shape.start),
        mid: shiftPt(shape.mid),
        end: shiftPt(shape.end),
      };
  }
}

function sampleSlotPerimeterPoints(
  cx: number,
  cy: number,
  length: number,
  width: number,
  arcSegs = 12
): [number, number][] {
  const pts: [number, number][] = [];
  const pushUnique = (u: number, v: number) => {
    if (pts.length > 0) {
      const prev = pts[pts.length - 1];
      if (Math.hypot(u - prev[0], v - prev[1]) <= GEOM_EPS) return;
    }
    pts.push([u, v]);
  };

  if (Math.abs(length - width) < 1e-3) {
    const r = width / 2;
    const n = Math.max(16, arcSegs * 2);
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      pushUnique(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
    }
    return pts;
  }

  if (length >= width) {
    const r = width / 2;
    const halfStraight = (length - width) / 2;
    for (let i = 0; i <= arcSegs; i++) {
      const a = -Math.PI / 2 + (Math.PI * i) / arcSegs;
      pushUnique(cx + halfStraight + Math.cos(a) * r, cy + Math.sin(a) * r);
    }
    for (let i = 0; i <= arcSegs; i++) {
      const a = Math.PI / 2 + (Math.PI * i) / arcSegs;
      pushUnique(cx - halfStraight + Math.cos(a) * r, cy + Math.sin(a) * r);
    }
  } else {
    const r = length / 2;
    const halfStraight = (width - length) / 2;
    for (let i = 0; i <= arcSegs; i++) {
      const a = (Math.PI * i) / arcSegs;
      pushUnique(cx + Math.cos(a) * r, cy + halfStraight + Math.sin(a) * r);
    }
    for (let i = 0; i <= arcSegs; i++) {
      const a = Math.PI + (Math.PI * i) / arcSegs;
      pushUnique(cx + Math.cos(a) * r, cy - halfStraight + Math.sin(a) * r);
    }
  }

  if (pts.length >= 2) {
    const first = pts[0];
    const last = pts[pts.length - 1];
    if (Math.hypot(last[0] - first[0], last[1] - first[1]) <= GEOM_EPS) {
      pts.pop();
    }
  }
  return pts;
}

function getShapeReferenceCenter(shape: SketchShape): [number, number] {
  switch (shape.kind) {
    case 'rect':
    case 'circle':
    case 'slot':
    case 'polygon':
      return [shape.cx, shape.cy];
    case 'polyline':
    case 'spline': {
      if (shape.points.length === 0) return [0, 0];
      let su = 0;
      let sv = 0;
      for (const [u, v] of shape.points) {
        su += u;
        sv += v;
      }
      return [su / shape.points.length, sv / shape.points.length];
    }
    case 'arc':
      return [
        (shape.start[0] + shape.mid[0] + shape.end[0]) / 3,
        (shape.start[1] + shape.mid[1] + shape.end[1]) / 3,
      ];
  }
}

/**
 * Generate a 1D or 2D linear grid pattern of any `SketchShape`.
 * Returns ONLY the newly created copies (excluding index `(0, 0)`), each with a fresh unique ID,
 * so the caller can append them cleanly to `session.shapes` without duplicating the source.
 */
export function patternSketchLinear(
  shape: SketchShape,
  opts: SketchLinearPatternOptions
): SketchShape[] {
  const countX = Number.isFinite(opts.countX)
    ? Math.max(1, Math.min(100, Math.round(opts.countX)))
    : 1;
  const countY = Number.isFinite(opts.countY ?? 1)
    ? Math.max(1, Math.min(100, Math.round(opts.countY ?? 1)))
    : 1;
  const spacingX = Number.isFinite(opts.spacingX) ? opts.spacingX : 0;
  const spacingY = Number.isFinite(opts.spacingY ?? 0) ? (opts.spacingY ?? 0) : 0;

  if (countX === 1 && countY === 1) return [];

  const copies: SketchShape[] = [];
  for (let iy = 0; iy < countY; iy++) {
    for (let ix = 0; ix < countX; ix++) {
      if (ix === 0 && iy === 0) continue;
      const du = ix * spacingX;
      const dv = iy * spacingY;
      const id = nextPatternId(shape.id, opts.idPrefix, `lin_${ix}_${iy}`);
      copies.push(translateShape(shape, du, dv, id));
    }
  }
  return copies;
}

/**
 * Generate a circular / bolt-circle pattern of any `SketchShape` around `(centerU, centerV)`.
 * Returns ONLY the newly created copies (`count - 1` shapes, excluding index `0`), each with a fresh unique ID.
 *
 * - Full-circle sweeps (`|totalAngleDeg| >= 360°`) space copies by `totalAngleDeg / count` so the
 *   last copy never overlaps the original at `0°`.
 * - Partial sweeps (`|totalAngleDeg| < 360°`) span `0° .. totalAngleDeg` inclusively with step
 *   `totalAngleDeg / (count - 1)`.
 * - Axis-aligned `rect` and `slot` shapes preserve their native kind on multiples of 90° and cleanly
 *   convert to rotated closed `polyline` contours when rotated off 90° multiples.
 */
export function patternSketchCircular(
  shape: SketchShape,
  opts: SketchCircularPatternOptions
): SketchShape[] {
  const count = Number.isFinite(opts.count)
    ? Math.max(1, Math.min(100, Math.round(opts.count)))
    : 1;
  if (count <= 1) return [];

  const cu = Number.isFinite(opts.centerU ?? 0) ? (opts.centerU ?? 0) : 0;
  const cv = Number.isFinite(opts.centerV ?? 0) ? (opts.centerV ?? 0) : 0;
  const totalAngleDeg = Number.isFinite(opts.totalAngleDeg ?? 360)
    ? (opts.totalAngleDeg ?? 360)
    : 360;
  const rotateCopies = opts.rotateCopies ?? true;

  const isFullCircle = Math.abs(totalAngleDeg) >= 360 - 1e-6;
  const stepDeg = isFullCircle ? totalAngleDeg / count : totalAngleDeg / (count - 1);

  const rotatePt = (u: number, v: number, cosA: number, sinA: number): [number, number] => {
    const du = u - cu;
    const dv = v - cv;
    return [
      roundGeom(cu + du * cosA - dv * sinA),
      roundGeom(cv + du * sinA + dv * cosA),
    ];
  };

  const [refCenterU, refCenterV] = getShapeReferenceCenter(shape);
  const copies: SketchShape[] = [];

  for (let i = 1; i < count; i++) {
    const angleDeg = i * stepDeg;
    const rad = (angleDeg * Math.PI) / 180;
    const cosA = Math.cos(rad);
    const sinA = Math.sin(rad);
    const id = nextPatternId(shape.id, opts.idPrefix, `circ_${i}`);

    if (!rotateCopies) {
      const [ncu, ncv] = rotatePt(refCenterU, refCenterV, cosA, sinA);
      copies.push(translateShape(shape, ncu - refCenterU, ncv - refCenterV, id));
      continue;
    }

    const normMod = ((angleDeg % 360) + 360) % 360;
    const near0or180 =
      Math.abs(normMod) < 1e-4 ||
      Math.abs(normMod - 360) < 1e-4 ||
      Math.abs(normMod - 180) < 1e-4;
    const near90or270 =
      Math.abs(normMod - 90) < 1e-4 || Math.abs(normMod - 270) < 1e-4;

    switch (shape.kind) {
      case 'circle': {
        const [ncx, ncy] = rotatePt(shape.cx, shape.cy, cosA, sinA);
        copies.push({
          ...shape,
          id,
          cx: ncx,
          cy: ncy,
        });
        break;
      }

      case 'rect': {
        if (near0or180 || near90or270) {
          const [ncx, ncy] = rotatePt(shape.cx, shape.cy, cosA, sinA);
          copies.push({
            ...shape,
            id,
            cx: ncx,
            cy: ncy,
            w: near90or270 ? shape.h : shape.w,
            h: near90or270 ? shape.w : shape.h,
          });
        } else {
          const hw = shape.w / 2;
          const hh = shape.h / 2;
          const corners: [number, number][] = [
            rotatePt(shape.cx - hw, shape.cy - hh, cosA, sinA),
            rotatePt(shape.cx + hw, shape.cy - hh, cosA, sinA),
            rotatePt(shape.cx + hw, shape.cy + hh, cosA, sinA),
            rotatePt(shape.cx - hw, shape.cy + hh, cosA, sinA),
          ];
          copies.push({
            id,
            kind: 'polyline',
            points: corners,
            closed: true,
            ...(shape.cornerR !== undefined ? { cornerR: shape.cornerR } : {}),
            ...(shape.construction ? { construction: true } : {}),
          });
        }
        break;
      }

      case 'slot': {
        if (near0or180 || near90or270) {
          const [ncx, ncy] = rotatePt(shape.cx, shape.cy, cosA, sinA);
          copies.push({
            ...shape,
            id,
            cx: ncx,
            cy: ncy,
            length: near90or270 ? shape.width : shape.length,
            width: near90or270 ? shape.length : shape.width,
          });
        } else {
          const sampled = sampleSlotPerimeterPoints(
            shape.cx,
            shape.cy,
            shape.length,
            shape.width,
            12
          );
          copies.push({
            id,
            kind: 'polyline',
            points: sampled.map(([u, v]) => rotatePt(u, v, cosA, sinA)),
            closed: true,
            ...(shape.construction ? { construction: true } : {}),
          });
        }
        break;
      }

      case 'polygon': {
        const [ncx, ncy] = rotatePt(shape.cx, shape.cy, cosA, sinA);
        const rawRot = ((shape.rotationDeg ?? 0) + angleDeg) % 360;
        const normalizedRot = roundGeom(rawRot < 0 ? rawRot + 360 : rawRot);
        copies.push({
          ...shape,
          id,
          cx: ncx,
          cy: ncy,
          rotationDeg: normalizedRot,
        });
        break;
      }

      case 'polyline': {
        copies.push({
          ...shape,
          id,
          points: shape.points.map(([u, v]) => rotatePt(u, v, cosA, sinA)),
        });
        break;
      }

      case 'spline': {
        copies.push({
          ...shape,
          id,
          points: shape.points.map(([u, v]) => rotatePt(u, v, cosA, sinA)),
        });
        break;
      }

      case 'arc': {
        copies.push({
          ...shape,
          id,
          start: rotatePt(shape.start[0], shape.start[1], cosA, sinA),
          mid: rotatePt(shape.mid[0], shape.mid[1], cosA, sinA),
          end: rotatePt(shape.end[0], shape.end[1], cosA, sinA),
        });
        break;
      }
    }
  }

  return copies;
}
