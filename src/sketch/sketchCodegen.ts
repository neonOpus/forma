import type {
  SketchFinishOp,
  SketchPlane,
  SketchSession,
  SketchShape,
} from '../types/sketch';

export interface SketchCodegenResult {
  /** Valid idiomatic `.forma` solid expression (single extrude or union chain) */
  expression: string;
  /** Clean identifier suggestion when creating a new `part <name> = ...` */
  partBaseName: string;
  /** True when the finish operation is a boolean cut / pocket */
  isCut: boolean;
  /** Target host part name for `add` or `cut` operations */
  targetPartName?: string;
}

const ZERO_EPS = 1e-4;
const MIN_EXTRUDE_MM = 0.1;

/**
 * Format a millimeter dimension cleanly to at most 2 decimal places
 * without trailing `.00` / `.50` noise or `-0`.
 */
export function formatDim(n: number): string {
  if (!Number.isFinite(n) || Math.abs(n) < ZERO_EPS) {
    return '0';
  }
  const rounded = Math.round(n * 100) / 100;
  if (Object.is(rounded, -0) || Math.abs(rounded) < 1e-9) {
    return '0';
  }
  return String(rounded);
}

/**
 * Format a unit vector component cleanly to at most 4 decimal places
 * so oblique face normals/axes keep accurate orientation without noisy floats.
 */
function formatAxisComponent(n: number): string {
  if (!Number.isFinite(n) || Math.abs(n) < 1e-5) {
    return '0';
  }
  const rounded = Math.round(n * 10000) / 10000;
  if (Object.is(rounded, -0) || Math.abs(rounded) < 1e-9) {
    return '0';
  }
  return String(rounded);
}

/**
 * Remove duplicate consecutive vertices (and trailing vertex duplicating the first),
 * including vertices that collapse to the same 0.01mm formatted coordinate,
 * so generated `polyline(...)` calls never emit zero-length segments.
 */
function cleanClosedPolylinePoints(points: [number, number][]): [number, number][] {
  const cleaned: [number, number][] = [];
  const sameFormattedPt = (a: [number, number], b: [number, number]): boolean =>
    Math.hypot(a[0] - b[0], a[1] - b[1]) <= ZERO_EPS ||
    (formatDim(a[0]) === formatDim(b[0]) && formatDim(a[1]) === formatDim(b[1]));

  for (const pt of points) {
    if (!Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) continue;
    if (cleaned.length === 0) {
      cleaned.push(pt);
      continue;
    }
    const prev = cleaned[cleaned.length - 1];
    if (!sameFormattedPt(pt, prev)) {
      cleaned.push(pt);
    }
  }
  if (cleaned.length >= 2) {
    const first = cleaned[0];
    const last = cleaned[cleaned.length - 1];
    if (sameFormattedPt(last, first)) {
      cleaned.pop();
    }
  }
  return cleaned;
}

function isPositiveDim(n: number): boolean {
  return Number.isFinite(n) && n > ZERO_EPS && formatDim(n) !== '0';
}

/**
 * Sample a smooth Catmull-Rom spline (tension = 0.5) through 2D control points.
 * - Closed splines with >= 3 points produce `n * subdivisions` points forming a smooth watertight loop.
 * - Open splines with >= 2 points interpolate all control points smoothly with natural end tangents.
 */
export function sampleSplinePoints(
  controlPts: [number, number][],
  closed: boolean,
  subdivisions = 8
): [number, number][] {
  const finitePts = controlPts.filter(
    (p): p is [number, number] => Number.isFinite(p[0]) && Number.isFinite(p[1])
  );
  if (finitePts.length < 2) {
    return finitePts.map(([u, v]) => [u, v]);
  }

  const pts = closed ? cleanClosedPolylinePoints(finitePts) : finitePts;
  if (closed && pts.length < 3) {
    return pts.map(([u, v]) => [u, v]);
  }
  if (!closed && pts.length < 2) {
    return pts.map(([u, v]) => [u, v]);
  }

  const steps = Math.max(1, Math.round(subdivisions));
  const out: [number, number][] = [];

  const evalCatmullRom = (
    p0: [number, number],
    p1: [number, number],
    p2: [number, number],
    p3: [number, number],
    t: number
  ): [number, number] => {
    const t2 = t * t;
    const t3 = t2 * t;
    const u =
      0.5 *
      (2 * p1[0] +
        (-p0[0] + p2[0]) * t +
        (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
        (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
    const v =
      0.5 *
      (2 * p1[1] +
        (-p0[1] + p2[1]) * t +
        (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
        (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);
    return [u, v];
  };

  const n = pts.length;
  if (closed) {
    for (let i = 0; i < n; i++) {
      const p0 = pts[(i - 1 + n) % n];
      const p1 = pts[i];
      const p2 = pts[(i + 1) % n];
      const p3 = pts[(i + 2) % n];
      for (let k = 0; k < steps; k++) {
        out.push(evalCatmullRom(p0, p1, p2, p3, k / steps));
      }
    }
    return out;
  }

  for (let i = 0; i < n - 1; i++) {
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p0: [number, number] =
      i === 0 ? [2 * p1[0] - p2[0], 2 * p1[1] - p2[1]] : pts[i - 1];
    const p3: [number, number] =
      i === n - 2 ? [2 * p2[0] - p1[0], 2 * p2[1] - p1[1]] : pts[i + 2];
    for (let k = 0; k < steps; k++) {
      out.push(evalCatmullRom(p0, p1, p2, p3, k / steps));
    }
  }
  out.push([pts[n - 1][0], pts[n - 1][1]]);
  return out;
}

/**
 * Compute the exact circumcircle passing through `start`, `mid`, and `end`,
 * and sample `segments` intervals (`segments + 1` points) smoothly from `start`
 * through `mid` to `end`. Falls back to a straight segment if collinear/degenerate.
 */
export function sampleThreePointArc(
  start: [number, number],
  mid: [number, number],
  end: [number, number],
  segments = 20
): [number, number][] {
  const segs = Math.max(2, Math.round(segments));
  const [x1, y1] = start;
  const [x2, y2] = mid;
  const [x3, y3] = end;

  const fallbackLine = (): [number, number][] => {
    const pts: [number, number][] = [];
    for (let i = 0; i <= segs; i++) {
      const t = i / segs;
      pts.push([x1 + (x3 - x1) * t, y1 + (y3 - y1) * t]);
    }
    return pts;
  };

  if (
    !Number.isFinite(x1) ||
    !Number.isFinite(y1) ||
    !Number.isFinite(x2) ||
    !Number.isFinite(y2) ||
    !Number.isFinite(x3) ||
    !Number.isFinite(y3)
  ) {
    return fallbackLine();
  }

  const d12 = Math.hypot(x2 - x1, y2 - y1);
  const d23 = Math.hypot(x3 - x2, y3 - y2);
  const d13 = Math.hypot(x3 - x1, y3 - y1);
  if (d12 < 1e-6 || d23 < 1e-6 || d13 < 1e-6) {
    return fallbackLine();
  }

  const det = 2 * (x1 * (y2 - y3) + x2 * (y3 - y1) + x3 * (y1 - y2));
  if (Math.abs(det) < 1e-7) {
    return fallbackLine();
  }

  const aSq = x1 * x1 + y1 * y1;
  const bSq = x2 * x2 + y2 * y2;
  const cSq = x3 * x3 + y3 * y3;
  const ux = (aSq * (y2 - y3) + bSq * (y3 - y1) + cSq * (y1 - y2)) / det;
  const uy = (aSq * (x3 - x2) + bSq * (x1 - x3) + cSq * (x2 - x1)) / det;
  const r = Math.hypot(x1 - ux, y1 - uy);

  if (!Number.isFinite(ux) || !Number.isFinite(uy) || !Number.isFinite(r) || r > 1e6) {
    return fallbackLine();
  }

  const aStart = Math.atan2(y1 - uy, x1 - ux);
  const aEnd = Math.atan2(y3 - uy, x3 - ux);
  let sweep = aEnd - aStart;

  // det > 0 iff start -> mid -> end is CCW around circumcircle
  if (det > 0) {
    while (sweep <= 0) sweep += Math.PI * 2;
    while (sweep > Math.PI * 2) sweep -= Math.PI * 2;
  } else {
    while (sweep >= 0) sweep -= Math.PI * 2;
    while (sweep < -Math.PI * 2) sweep += Math.PI * 2;
  }

  const out: [number, number][] = [];
  for (let i = 0; i <= segs; i++) {
    if (i === 0) {
      out.push([x1, y1]);
    } else if (i === segs) {
      out.push([x3, y3]);
    } else {
      const a = aStart + (sweep * i) / segs;
      out.push([ux + Math.cos(a) * r, uy + Math.sin(a) * r]);
    }
  }
  return out;
}

/** Return true if a sketch shape is closed, non-construction, and has positive non-degenerate geometry. */
export function isValidSketchShape(shape: SketchShape): boolean {
  if (shape.construction) return false;
  switch (shape.kind) {
    case 'rect':
      return (
        Number.isFinite(shape.cx) &&
        Number.isFinite(shape.cy) &&
        isPositiveDim(shape.w) &&
        isPositiveDim(shape.h)
      );
    case 'circle':
      return (
        Number.isFinite(shape.cx) &&
        Number.isFinite(shape.cy) &&
        Number.isFinite(shape.r) &&
        shape.r > ZERO_EPS &&
        formatDim(shape.r * 2) !== '0'
      );
    case 'slot':
      return (
        Number.isFinite(shape.cx) &&
        Number.isFinite(shape.cy) &&
        isPositiveDim(shape.length) &&
        isPositiveDim(shape.width)
      );
    case 'polyline':
      return shape.closed && cleanClosedPolylinePoints(shape.points).length >= 3;
    case 'polygon':
      return (
        Number.isFinite(shape.cx) &&
        Number.isFinite(shape.cy) &&
        isPositiveDim(shape.r) &&
        Number.isFinite(shape.sides) &&
        Math.round(shape.sides) >= 3
      );
    case 'spline':
      return shape.closed && cleanClosedPolylinePoints(shape.points).length >= 3;
    case 'arc':
      return false;
  }
}

const CHAIN_ENDPOINT_TOL_MM = 0.25;

interface OpenCurveSegment {
  id: string;
  pts: [number, number][];
  start: [number, number];
  end: [number, number];
}

function ptsWithinTol(a: [number, number], b: [number, number], tol = CHAIN_ENDPOINT_TOL_MM): boolean {
  return Math.hypot(a[0] - b[0], a[1] - b[1]) <= tol;
}

function polylineLength2D(pts: [number, number][]): number {
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  return total;
}

/**
 * Chains connected non-construction open curves (3-point arcs, open polylines, open splines)
 * whose endpoints meet within `CHAIN_ENDPOINT_TOL_MM` into watertight closed `polyline` contours.
 * Standalone open arcs/polylines that do not close a loop remain excluded.
 */
function chainOpenContours(shapes: SketchShape[]): SketchShape[] {
  const openSegs: OpenCurveSegment[] = [];

  for (const shape of shapes) {
    if (shape.construction) continue;
    let pts: [number, number][] | null = null;
    if (shape.kind === 'arc') {
      pts = sampleThreePointArc(shape.start, shape.mid, shape.end, 20);
    } else if (shape.kind === 'polyline' && !shape.closed) {
      pts = shape.points.filter(
        (p): p is [number, number] => Number.isFinite(p[0]) && Number.isFinite(p[1])
      );
    } else if (shape.kind === 'spline' && !shape.closed) {
      pts = sampleSplinePoints(shape.points, false, 8);
    }
    if (!pts || pts.length < 2) continue;
    if (polylineLength2D(pts) <= ZERO_EPS) continue;
    openSegs.push({
      id: shape.id,
      pts,
      start: pts[0],
      end: pts[pts.length - 1],
    });
  }

  if (openSegs.length === 0) return [];

  const used = new Uint8Array(openSegs.length);
  const closedContours: SketchShape[] = [];
  const maxDfsSteps = 4096;

  for (let seed = 0; seed < openSegs.length; seed++) {
    if (used[seed]) continue;

    const visited = new Uint8Array(openSegs.length);
    visited[seed] = 1;
    const path: Array<{ idx: number; reversed: boolean }> = [{ idx: seed, reversed: false }];
    const target = openSegs[seed].start;
    let steps = 0;

    const dfs = (tip: [number, number]): boolean => {
      if (++steps > maxDfsSteps) return false;
      if (ptsWithinTol(tip, target)) {
        if (path.length >= 2 || openSegs[seed].pts.length >= 3) {
          return true;
        }
      }
      if (path.length >= 64) return false;

      for (let j = seed + 1; j < openSegs.length; j++) {
        if (used[j] || visited[j]) continue;
        const seg = openSegs[j];
        if (ptsWithinTol(tip, seg.start)) {
          visited[j] = 1;
          path.push({ idx: j, reversed: false });
          if (dfs(seg.end)) return true;
          path.pop();
          visited[j] = 0;
        } else if (ptsWithinTol(tip, seg.end)) {
          visited[j] = 1;
          path.push({ idx: j, reversed: true });
          if (dfs(seg.start)) return true;
          path.pop();
          visited[j] = 0;
        }
      }
      return false;
    };

    if (dfs(openSegs[seed].end)) {
      const stitched: [number, number][] = [];
      for (const step of path) {
        const segPts = step.reversed
          ? openSegs[step.idx].pts.slice().reverse()
          : openSegs[step.idx].pts;
        for (let k = 0; k < segPts.length; k++) {
          const pt = segPts[k];
          if (stitched.length > 0 && k === 0 && ptsWithinTol(stitched[stitched.length - 1], pt)) {
            continue;
          }
          stitched.push(pt);
        }
      }

      const cleaned = cleanClosedPolylinePoints(stitched);
      if (cleaned.length >= 3 && computePolygonMetrics(cleaned).area > 1e-4) {
        for (const step of path) {
          used[step.idx] = 1;
        }
        closedContours.push({
          id: `chained_${path.map((p) => openSegs[p.idx].id).join('_')}`,
          kind: 'polyline',
          points: cleaned,
          closed: true,
        });
      }
    }
  }

  return closedContours;
}

/**
 * Filter a list of sketch shapes down to valid closed profiles ready for extrusion/revolve,
 * automatically chaining connected open arcs, lines, and splines that form closed loops.
 */
export function getValidSketchShapes(shapes: SketchShape[]): SketchShape[] {
  const closedDirect = shapes.filter(isValidSketchShape);
  const chained = chainOpenContours(shapes);
  return chained.length > 0 ? [...closedDirect, ...chained] : closedDirect;
}

/** Compile a single valid `SketchShape` into its idiomatic 2D `.forma` profile call. */
export function compileShapeProfile(shape: SketchShape): string | null {
  if (shape.construction) return null;
  switch (shape.kind) {
    case 'rect': {
      if (!isValidSketchShape(shape)) return null;
      const args: string[] = [
        `w: ${formatDim(shape.w)}mm`,
        `h: ${formatDim(shape.h)}mm`,
      ];
      const xStr = formatDim(shape.cx);
      const yStr = formatDim(shape.cy);
      if (xStr !== '0') args.push(`x: ${xStr}mm`);
      if (yStr !== '0') args.push(`y: ${yStr}mm`);
      if (shape.cornerR !== undefined && Number.isFinite(shape.cornerR) && shape.cornerR > ZERO_EPS) {
        const maxSafeR = Math.min(shape.w, shape.h) / 2 - 0.01;
        const safeR = maxSafeR > ZERO_EPS ? Math.min(shape.cornerR, maxSafeR) : 0;
        const rStr = formatDim(safeR);
        if (rStr !== '0') args.push(`r: ${rStr}mm`);
      }
      return `rect(${args.join(', ')})`;
    }

    case 'circle': {
      if (!isValidSketchShape(shape)) return null;
      const args: string[] = [`d: ${formatDim(shape.r * 2)}mm`];
      const xStr = formatDim(shape.cx);
      const yStr = formatDim(shape.cy);
      if (xStr !== '0') args.push(`x: ${xStr}mm`);
      if (yStr !== '0') args.push(`y: ${yStr}mm`);
      return `circle(${args.join(', ')})`;
    }

    case 'slot': {
      if (!isValidSketchShape(shape)) return null;
      const args: string[] = [
        `length: ${formatDim(shape.length)}mm`,
        `width: ${formatDim(shape.width)}mm`,
      ];
      const xStr = formatDim(shape.cx);
      const yStr = formatDim(shape.cy);
      if (xStr !== '0') args.push(`x: ${xStr}mm`);
      if (yStr !== '0') args.push(`y: ${yStr}mm`);
      return `slot(${args.join(', ')})`;
    }

    case 'polyline': {
      if (!shape.closed) return null;
      const pts = cleanClosedPolylinePoints(shape.points);
      if (pts.length < 3) return null;
      const ptsLiteral = `[${pts
        .map(([u, v]) => `[${formatDim(u)}mm, ${formatDim(v)}mm]`)
        .join(', ')}]`;
      if (shape.cornerR !== undefined && Number.isFinite(shape.cornerR) && shape.cornerR > ZERO_EPS) {
        const crStr = formatDim(shape.cornerR);
        if (crStr !== '0') {
          return `polyline(${ptsLiteral}, corner_r: ${crStr}mm)`;
        }
      }
      return `polyline(${ptsLiteral})`;
    }

    case 'polygon': {
      if (!isValidSketchShape(shape)) return null;
      const sides = Math.max(3, Math.round(shape.sides));
      const xStr = formatDim(shape.cx);
      const yStr = formatDim(shape.cy);
      const rotStr =
        shape.rotationDeg !== undefined && Number.isFinite(shape.rotationDeg)
          ? formatDim(shape.rotationDeg)
          : '0';

      if (rotStr !== '0') {
        const base = `polygon(sides: ${sides}, r: ${formatDim(shape.r)}mm) |> rotate(${rotStr}deg)`;
        if (xStr !== '0' || yStr !== '0') {
          const tArgs: string[] = [];
          if (xStr !== '0') tArgs.push(`x: ${xStr}mm`);
          if (yStr !== '0') tArgs.push(`y: ${yStr}mm`);
          return `${base} |> translate(${tArgs.join(', ')})`;
        }
        return base;
      }

      const args: string[] = [
        `sides: ${sides}`,
        `r: ${formatDim(shape.r)}mm`,
      ];
      if (xStr !== '0') args.push(`x: ${xStr}mm`);
      if (yStr !== '0') args.push(`y: ${yStr}mm`);
      return `polygon(${args.join(', ')})`;
    }

    case 'spline': {
      if (!isValidSketchShape(shape)) return null;
      const sampled = cleanClosedPolylinePoints(sampleSplinePoints(shape.points, true, 8));
      if (sampled.length < 3) return null;
      const ptsLiteral = `[${sampled
        .map(([u, v]) => `[${formatDim(u)}mm, ${formatDim(v)}mm]`)
        .join(', ')}]`;
      return `polyline(${ptsLiteral})`;
    }

    case 'arc':
      return null;
  }
}

function isOriginAtZero(origin: [number, number, number]): boolean {
  return (
    Math.abs(origin[0]) < ZERO_EPS &&
    Math.abs(origin[1]) < ZERO_EPS &&
    Math.abs(origin[2]) < ZERO_EPS
  );
}

const CONTAIN_EPS = 1e-3;
const NESTED_CUT_OVERSHOOT_MM = 1;

interface Shape2DMetrics {
  minU: number;
  maxU: number;
  minV: number;
  maxV: number;
  center: [number, number];
  area: number;
  samplePoints: [number, number][];
}

function getPolygonVertices(
  cx: number,
  cy: number,
  r: number,
  sides: number,
  rotationDeg = 0
): [number, number][] {
  const n = Math.max(3, Math.round(sides));
  const rotRad = (rotationDeg * Math.PI) / 180;
  const cosR = Math.cos(rotRad);
  const sinR = Math.sin(rotRad);
  const verts: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const theta = -((Math.PI * 2) / n) * i;
    const lx = r * Math.sin(theta);
    const ly = r * Math.cos(theta);
    verts.push([cx + lx * cosR - ly * sinR, cy + lx * sinR + ly * cosR]);
  }
  return verts;
}

function computePolygonMetrics(pts: [number, number][]): Shape2DMetrics {
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  let area2 = 0;
  let cxAcc = 0;
  let cyAcc = 0;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const [u0, v0] = pts[i];
    const [u1, v1] = pts[(i + 1) % n];
    if (u0 < minU) minU = u0;
    if (u0 > maxU) maxU = u0;
    if (v0 < minV) minV = v0;
    if (v0 > maxV) maxV = v0;
    const cross = u0 * v1 - u1 * v0;
    area2 += cross;
    cxAcc += (u0 + u1) * cross;
    cyAcc += (v0 + v1) * cross;
  }
  const area = Math.abs(area2) * 0.5;
  const center: [number, number] =
    Math.abs(area2) > 1e-9
      ? [cxAcc / (3 * area2), cyAcc / (3 * area2)]
      : [(minU + maxU) * 0.5, (minV + maxV) * 0.5];
  return {
    minU,
    maxU,
    minV,
    maxV,
    center,
    area,
    samplePoints: pts,
  };
}

function computeShape2DMetrics(shape: SketchShape): Shape2DMetrics | null {
  switch (shape.kind) {
    case 'rect': {
      const hw = shape.w * 0.5;
      const hh = shape.h * 0.5;
      const r = Math.min(
        Math.max(0, shape.cornerR ?? 0),
        Math.min(hw, hh)
      );
      const area = shape.w * shape.h - (4 - Math.PI) * r * r;
      const minU = shape.cx - hw;
      const maxU = shape.cx + hw;
      const minV = shape.cy - hh;
      const maxV = shape.cy + hh;
      return {
        minU,
        maxU,
        minV,
        maxV,
        center: [shape.cx, shape.cy],
        area,
        samplePoints: [
          [minU, minV],
          [maxU, minV],
          [maxU, maxV],
          [minU, maxV],
        ],
      };
    }
    case 'circle': {
      const samplePoints: [number, number][] = [];
      for (let i = 0; i < 8; i++) {
        const a = (i * Math.PI) / 4;
        samplePoints.push([
          shape.cx + shape.r * Math.cos(a),
          shape.cy + shape.r * Math.sin(a),
        ]);
      }
      return {
        minU: shape.cx - shape.r,
        maxU: shape.cx + shape.r,
        minV: shape.cy - shape.r,
        maxV: shape.cy + shape.r,
        center: [shape.cx, shape.cy],
        area: Math.PI * shape.r * shape.r,
        samplePoints,
      };
    }
    case 'slot': {
      const big = Math.max(shape.length, shape.width);
      const small = Math.min(shape.length, shape.width);
      const r = small * 0.5;
      const straight = big - small;
      const area = straight * small + Math.PI * r * r;
      const minU = shape.cx - shape.length * 0.5;
      const maxU = shape.cx + shape.length * 0.5;
      const minV = shape.cy - shape.width * 0.5;
      const maxV = shape.cy + shape.width * 0.5;
      const samplePoints: [number, number][] =
        shape.length >= shape.width
          ? [
              [minU, shape.cy],
              [maxU, shape.cy],
              [shape.cx - straight * 0.5, minV],
              [shape.cx + straight * 0.5, minV],
              [shape.cx - straight * 0.5, maxV],
              [shape.cx + straight * 0.5, maxV],
            ]
          : [
              [shape.cx, minV],
              [shape.cx, maxV],
              [minU, shape.cy - straight * 0.5],
              [minU, shape.cy + straight * 0.5],
              [maxU, shape.cy - straight * 0.5],
              [maxU, shape.cy + straight * 0.5],
            ];
      return {
        minU,
        maxU,
        minV,
        maxV,
        center: [shape.cx, shape.cy],
        area,
        samplePoints,
      };
    }
    case 'polygon': {
      const verts = getPolygonVertices(
        shape.cx,
        shape.cy,
        shape.r,
        shape.sides,
        shape.rotationDeg ?? 0
      );
      return computePolygonMetrics(verts);
    }
    case 'polyline': {
      if (!shape.closed) return null;
      const pts = cleanClosedPolylinePoints(shape.points);
      if (pts.length < 3) return null;
      return computePolygonMetrics(pts);
    }
    case 'spline': {
      if (!shape.closed) return null;
      const pts = cleanClosedPolylinePoints(sampleSplinePoints(shape.points, true, 8));
      if (pts.length < 3) return null;
      return computePolygonMetrics(pts);
    }
    case 'arc':
      return null;
  }
}

function pointStrictlyInPolygon(
  u: number,
  v: number,
  poly: [number, number][]
): boolean {
  const n = poly.length;
  if (n < 3) return false;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    // Reject points lying directly on a polygon edge
    const dx = xj - xi;
    const dy = yj - yi;
    const lenSq = dx * dx + dy * dy;
    if (lenSq > 1e-12) {
      const t = Math.max(0, Math.min(1, ((u - xi) * dx + (v - yi) * dy) / lenSq));
      const dist = Math.hypot(u - (xi + t * dx), v - (yi + t * dy));
      if (dist <= CONTAIN_EPS) return false;
    }
    const intersects =
      yi > v !== yj > v &&
      u < ((xj - xi) * (v - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function pointStrictlyInsideShape(
  shape: SketchShape,
  metrics: Shape2DMetrics,
  u: number,
  v: number
): boolean {
  switch (shape.kind) {
    case 'rect': {
      const hw = shape.w * 0.5;
      const hh = shape.h * 0.5;
      const du = Math.abs(u - shape.cx);
      const dv = Math.abs(v - shape.cy);
      if (du >= hw - CONTAIN_EPS || dv >= hh - CONTAIN_EPS) return false;
      const r = Math.min(Math.max(0, shape.cornerR ?? 0), Math.min(hw, hh));
      if (r > ZERO_EPS) {
        const rx = du - (hw - r);
        const ry = dv - (hh - r);
        if (rx > 0 && ry > 0 && Math.hypot(rx, ry) >= r - CONTAIN_EPS) {
          return false;
        }
      }
      return true;
    }
    case 'circle':
      return Math.hypot(u - shape.cx, v - shape.cy) < shape.r - CONTAIN_EPS;
    case 'slot': {
      const big = Math.max(shape.length, shape.width);
      const small = Math.min(shape.length, shape.width);
      const r = small * 0.5;
      const halfStraight = (big - small) * 0.5;
      if (shape.length >= shape.width) {
        const clampedU = Math.max(
          shape.cx - halfStraight,
          Math.min(shape.cx + halfStraight, u)
        );
        return Math.hypot(u - clampedU, v - shape.cy) < r - CONTAIN_EPS;
      }
      const clampedV = Math.max(
        shape.cy - halfStraight,
        Math.min(shape.cy + halfStraight, v)
      );
      return Math.hypot(u - shape.cx, v - clampedV) < r - CONTAIN_EPS;
    }
    case 'polygon':
    case 'polyline':
    case 'spline':
      return pointStrictlyInPolygon(u, v, metrics.samplePoints);
    case 'arc':
      return false;
  }
}

function isShapeStrictlyInside(
  inner: SketchShape,
  innerMetrics: Shape2DMetrics,
  outer: SketchShape,
  outerMetrics: Shape2DMetrics
): boolean {
  if (innerMetrics.area >= outerMetrics.area - CONTAIN_EPS) return false;
  if (
    innerMetrics.minU <= outerMetrics.minU + CONTAIN_EPS ||
    innerMetrics.maxU >= outerMetrics.maxU - CONTAIN_EPS ||
    innerMetrics.minV <= outerMetrics.minV + CONTAIN_EPS ||
    innerMetrics.maxV >= outerMetrics.maxV - CONTAIN_EPS
  ) {
    return false;
  }
  if (
    !pointStrictlyInsideShape(
      outer,
      outerMetrics,
      innerMetrics.center[0],
      innerMetrics.center[1]
    )
  ) {
    return false;
  }
  for (const [pu, pv] of innerMetrics.samplePoints) {
    if (!pointStrictlyInsideShape(outer, outerMetrics, pu, pv)) {
      return false;
    }
  }
  return true;
}

/** Build the `extrude(...)` pipe call for either cardinal or arbitrary 3D face planes. */
function buildExtrudeCall(
  plane: SketchPlane,
  signedHeightMm: number,
  isPocket = false
): string {
  const hStr = formatDim(signedHeightMm);
  const atOrigin = isOriginAtZero(plane.origin);
  const pocketSuffix = isPocket ? ', pocket: true' : '';

  if (plane.cardinal === 'XY' && atOrigin && plane.normal[2] > 0.99) {
    return `extrude(h: ${hStr}mm${pocketSuffix})`;
  }

  if (
    (plane.cardinal === 'XZ' || plane.cardinal === 'YZ') &&
    atOrigin
  ) {
    return `extrude(h: ${hStr}mm, plane: ${plane.cardinal}${pocketSuffix})`;
  }

  const [ox, oy, oz] = plane.origin.map(formatDim);
  const [nx, ny, nz] = plane.normal.map(formatAxisComponent);
  const [ux, uy, uz] = plane.uAxis.map(formatAxisComponent);

  return `extrude(h: ${hStr}mm, origin: [${ox}mm, ${oy}mm, ${oz}mm], normal: [${nx}, ${ny}, ${nz}], u_axis: [${ux}, ${uy}, ${uz}]${pocketSuffix})`;
}

/**
 * Build the plane-aware `on_plane(...) |> revolve(...)` pipe stage for a sketch plane.
 * - On default `XZ` at origin, omits `on_plane(...)` since `revolve()` defaults to XZ around Z.
 * - On `XY`, `YZ`, or arbitrary 3D planes, emits `on_plane(...)` and sets `axis:` to the
 *   sketch plane's in-plane vertical centerline (`vAxis`) whenever it differs from `+Z`.
 */
function buildRevolveStage(plane: SketchPlane, angleDeg: number): string {
  const angleStr = formatDim(angleDeg);
  const atOrigin = isOriginAtZero(plane.origin);

  if (plane.cardinal === 'XZ' && atOrigin) {
    return `revolve(angle: ${angleStr}deg)`;
  }

  let onPlaneCall: string;
  if (plane.cardinal === 'XY' && atOrigin && plane.normal[2] > 0.99) {
    onPlaneCall = 'on_plane(XY)';
  } else if (plane.cardinal === 'YZ' && atOrigin) {
    onPlaneCall = 'on_plane(YZ)';
  } else {
    const [ox, oy, oz] = plane.origin.map(formatDim);
    const [nx, ny, nz] = plane.normal.map(formatAxisComponent);
    const [ux, uy, uz] = plane.uAxis.map(formatAxisComponent);
    onPlaneCall = `on_plane(origin: [${ox}mm, ${oy}mm, ${oz}mm], normal: [${nx}, ${ny}, ${nz}], u_axis: [${ux}, ${uy}, ${uz}])`;
  }

  const vLen = Math.hypot(plane.vAxis[0], plane.vAxis[1], plane.vAxis[2]) || 1;
  const vx = plane.vAxis[0] / vLen;
  const vy = plane.vAxis[1] / vLen;
  const vz = plane.vAxis[2] / vLen;

  let axisSuffix = '';
  if (Math.abs(vz) > 0.9999) {
    axisSuffix = '';
  } else if (Math.abs(vx) > 0.9999) {
    axisSuffix = ', axis: X';
  } else if (Math.abs(vy) > 0.9999) {
    axisSuffix = ', axis: Y';
  } else {
    axisSuffix = `, axis: [${formatAxisComponent(vx)}, ${formatAxisComponent(vy)}, ${formatAxisComponent(vz)}]`;
  }

  return `${onPlaneCall} |> revolve(angle: ${angleStr}deg${axisSuffix})`;
}

/**
 * Build an overshot `extrude(...)` tool expression for a nested inner contour
 * subtracted via `|> cut(...)`, extending past both start and end faces so
 * boolean subtraction never produces coplanar zero-thickness skin artifacts.
 */
function buildNestedHoleCutExpr(
  profile: string,
  plane: SketchPlane,
  signedHeightMm: number
): string {
  const dir = signedHeightMm >= 0 ? 1 : -1;
  const overshootH = dir * (Math.abs(signedHeightMm) + 2 * NESTED_CUT_OVERSHOOT_MM);
  const hStr = formatDim(overshootH);
  const atOrigin = isOriginAtZero(plane.origin);

  if (plane.cardinal === 'XY' && atOrigin && plane.normal[2] > 0.99) {
    const shiftZ = formatDim(-dir * NESTED_CUT_OVERSHOOT_MM);
    return `${profile} |> extrude(h: ${hStr}mm) |> translate(z: ${shiftZ}mm)`;
  }

  if (plane.cardinal === 'XZ' && atOrigin) {
    // XZ plane normal is [0, -1, 0], so positive extrusion moves along -Y
    const shiftY = formatDim(dir * NESTED_CUT_OVERSHOOT_MM);
    return `${profile} |> extrude(h: ${hStr}mm, plane: XZ) |> translate(y: ${shiftY}mm)`;
  }

  if (plane.cardinal === 'YZ' && atOrigin) {
    // YZ plane normal is [1, 0, 0], so positive extrusion moves along +X
    const shiftX = formatDim(-dir * NESTED_CUT_OVERSHOOT_MM);
    return `${profile} |> extrude(h: ${hStr}mm, plane: YZ) |> translate(x: ${shiftX}mm)`;
  }

  const shiftedOrigin: [number, number, number] = [
    plane.origin[0] - plane.normal[0] * dir * NESTED_CUT_OVERSHOOT_MM,
    plane.origin[1] - plane.normal[1] * dir * NESTED_CUT_OVERSHOOT_MM,
    plane.origin[2] - plane.normal[2] * dir * NESTED_CUT_OVERSHOOT_MM,
  ];
  const [ox, oy, oz] = shiftedOrigin.map(formatDim);
  const [nx, ny, nz] = plane.normal.map(formatAxisComponent);
  const [ux, uy, uz] = plane.uAxis.map(formatAxisComponent);

  return `${profile} |> extrude(h: ${hStr}mm, origin: [${ox}mm, ${oy}mm, ${oz}mm], normal: [${nx}, ${ny}, ${nz}], u_axis: [${ux}, ${uy}, ${uz}])`;
}

function choosePartBaseName(shapes: SketchShape[], isCut: boolean): string {
  if (isCut) return 'sketch_pocket';
  if (shapes.length === 1) {
    switch (shapes[0].kind) {
      case 'rect':
        return 'sketch_rect';
      case 'circle':
        return 'sketch_circle';
      case 'slot':
        return 'sketch_slot';
      case 'polyline':
        return 'sketch_profile';
      case 'polygon':
        return 'sketch_polygon';
      case 'spline':
        return 'sketch_spline';
      case 'arc':
        return 'sketch_part';
    }
  }
  return 'sketch_part';
}

/**
 * Compile an interactive 2D `SketchSession` into clean, deterministic,
 * human-readable `.forma` source code.
 */
export function generateSketchCode(
  session: SketchSession,
  finishOp: SketchFinishOp,
  heightMm: number,
  opts?: { revolveAngleDeg?: number }
): SketchCodegenResult {
  const validShapes = getValidSketchShapes(session.shapes);

  if (finishOp === 'revolve') {
    const rawAngle =
      opts?.revolveAngleDeg !== undefined && Number.isFinite(opts.revolveAngleDeg)
        ? opts.revolveAngleDeg
        : 360;
    const angle = Math.max(5, Math.min(360, rawAngle));
    const revolveStage = buildRevolveStage(session.plane, angle);

    const compiledItems: Array<{
      shape: SketchShape;
      profile: string;
      metrics: Shape2DMetrics | null;
      origIndex: number;
    }> = [];

    for (let i = 0; i < validShapes.length; i++) {
      const shape = validShapes[i];
      const profile = compileShapeProfile(shape);
      if (!profile) continue;
      compiledItems.push({
        shape,
        profile,
        metrics: computeShape2DMetrics(shape),
        origIndex: i,
      });
    }

    if (compiledItems.length === 0) {
      return {
        expression: '',
        partBaseName: 'revolved_part',
        isCut: false,
      };
    }

    // Classify contour nesting depth (even-odd CAD rule) so nested inner holes
    // are cleanly subtracted in 2D before revolving (works cleanly for both 360° & partial angles).
    const withDepth = compiledItems.map((item, idx) => {
      let depth = 0;
      if (item.metrics) {
        for (let j = 0; j < compiledItems.length; j++) {
          if (j === idx) continue;
          const other = compiledItems[j];
          if (!other.metrics) continue;
          if (isShapeStrictlyInside(item.shape, item.metrics, other.shape, other.metrics)) {
            depth++;
          }
        }
      }
      return { ...item, depth };
    });

    const holesByParentIdx = new Map<number, string[]>();
    for (let i = 0; i < withDepth.length; i++) {
      const item = withDepth[i];
      if (item.depth % 2 === 1 && item.metrics) {
        let bestParent = -1;
        let bestArea = Infinity;
        for (let j = 0; j < withDepth.length; j++) {
          if (j === i) continue;
          const cand = withDepth[j];
          if (cand.depth !== item.depth - 1 || !cand.metrics) continue;
          if (
            cand.metrics.area < bestArea &&
            isShapeStrictlyInside(item.shape, item.metrics, cand.shape, cand.metrics)
          ) {
            bestArea = cand.metrics.area;
            bestParent = j;
          }
        }
        if (bestParent !== -1) {
          const list = holesByParentIdx.get(bestParent) ?? [];
          list.push(item.profile);
          holesByParentIdx.set(bestParent, list);
        }
      }
    }

    const solidEntries = withDepth
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => item.depth % 2 === 0)
      .sort((a, b) =>
        a.item.depth !== b.item.depth
          ? a.item.depth - b.item.depth
          : a.item.origIndex - b.item.origIndex
      );

    const solidExprs = solidEntries.map(({ item, idx }) => {
      const holes = holesByParentIdx.get(idx) ?? [];
      const profileWithHoles =
        holes.length > 0
          ? `${item.profile}${holes.map((h) => ` |> cut(${h})`).join('')}`
          : item.profile;
      return `${profileWithHoles} |> ${revolveStage}`;
    });

    const expression =
      solidExprs.length === 1
        ? solidExprs[0]
        : [
            solidExprs[0],
            ...solidExprs.slice(1).map((expr) => `  |> union(${expr})`),
          ].join('\n');

    return {
      expression,
      partBaseName: 'revolved_part',
      isCut: false,
    };
  }

  const isCut = finishOp === 'cut';
  const partBaseName = choosePartBaseName(validShapes, isCut);
  const targetPartName =
    finishOp === 'new-part' ? undefined : session.plane.partName;

  const mag =
    Number.isFinite(heightMm) && Math.abs(heightMm) >= MIN_EXTRUDE_MM
      ? Math.abs(heightMm)
      : 10;
  const signedHeight = isCut ? -mag : heightMm < 0 ? -mag : mag;

  const extrudeCall = buildExtrudeCall(session.plane, signedHeight, isCut);

  const compiledItems: Array<{
    shape: SketchShape;
    profile: string;
    metrics: Shape2DMetrics | null;
    origIndex: number;
  }> = [];

  for (let i = 0; i < validShapes.length; i++) {
    const shape = validShapes[i];
    const profile = compileShapeProfile(shape);
    if (!profile) continue;
    compiledItems.push({
      shape,
      profile,
      metrics: computeShape2DMetrics(shape),
      origIndex: i,
    });
  }

  if (compiledItems.length === 0) {
    return {
      expression: '',
      partBaseName,
      isCut,
      targetPartName,
    };
  }

  if (compiledItems.length === 1) {
    return {
      expression: `${compiledItems[0].profile} |> ${extrudeCall}`,
      partBaseName,
      isCut,
      targetPartName,
    };
  }

  // Classify contour nesting depth (even-odd CAD rule):
  // depth 0 = outer solid (union), depth 1 = inner hole strictly inside an outer contour (cut),
  // depth 2 = inner island inside a hole (union), etc.
  const withDepth = compiledItems.map((item, idx) => {
    let depth = 0;
    if (item.metrics) {
      for (let j = 0; j < compiledItems.length; j++) {
        if (j === idx) continue;
        const other = compiledItems[j];
        if (!other.metrics) continue;
        if (isShapeStrictlyInside(item.shape, item.metrics, other.shape, other.metrics)) {
          depth++;
        }
      }
    }
    return { ...item, depth };
  });

  // Emit outermost contours first (preserving original draw order within each depth level)
  // so nested holes always subtract from their enclosing solids even if drawn beforehand.
  withDepth.sort((a, b) =>
    a.depth !== b.depth ? a.depth - b.depth : a.origIndex - b.origIndex
  );

  const lines: string[] = [`${withDepth[0].profile} |> ${extrudeCall}`];
  for (let i = 1; i < withDepth.length; i++) {
    const item = withDepth[i];
    if (item.depth % 2 === 1) {
      const cutExpr = buildNestedHoleCutExpr(item.profile, session.plane, signedHeight);
      lines.push(`  |> cut(${cutExpr})`);
    } else {
      lines.push(`  |> union(${item.profile} |> ${extrudeCall})`);
    }
  }

  return {
    expression: lines.join('\n'),
    partBaseName,
    isCut,
    targetPartName,
  };
}
