import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Circle,
  Crosshair,
  FlipHorizontal2,
  FlipVertical2,
  Grid3X3,
  Hexagon,
  Image as ImageIcon,
  Layers,
  Lock,
  Minus,
  MousePointer2,
  PenTool,
  Plus,
  RectangleHorizontal,
  RotateCw,
  Ruler,
  Scissors,
  Sparkles,
  Spline,
  Square,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import {
  planeUVToWorld,
  type SketchFinishOp,
  type SketchProjectionBridge,
  type SketchReferenceImage,
  type SketchSession,
  type SketchShape,
  type SketchTool,
} from '../types/sketch';
import {
  mirrorSketchShape,
  offsetSketchShape,
  patternSketchCircular,
  patternSketchLinear,
  pruneConstraintsForShapes,
  solveSketchConstraints,
  type SketchConstraint,
} from './constraintSolver';
import {
  formatDim,
  getValidSketchShapes,
  sampleSplinePoints,
  sampleThreePointArc,
} from './sketchCodegen';

export interface SketchOverlayProps {
  session: SketchSession;
  projection: SketchProjectionBridge | null;
  onChangeSession: (next: SketchSession) => void;
  onFinishSketch: (
    op: SketchFinishOp,
    heightMm: number,
    extra?: { revolveAngleDeg?: number }
  ) => void;
  onCancelSketch: () => void;
}

const ArcToolIcon: React.FC<{ size?: number }> = ({ size = 13 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.6}
    strokeLinecap="round"
  >
    <path d="M 2.5 12 A 6.5 6.5 0 0 1 13.5 12" />
    <circle cx={2.5} cy={12} r={1.3} fill="currentColor" stroke="none" />
    <circle cx={8} cy={5.5} r={1.3} fill="currentColor" stroke="none" />
    <circle cx={13.5} cy={12} r={1.3} fill="currentColor" stroke="none" />
  </svg>
);

const ConstructionDashIcon: React.FC<{ size?: number }> = ({ size = 12 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.8}
    strokeLinecap="round"
    strokeDasharray="3 2.5"
  >
    <line x1={2} y1={13} x2={14} y2={3} />
  </svg>
);

type CalibrationState =
  | { step: 'p1' }
  | { step: 'p2'; p1: [number, number] }
  | {
      step: 'input';
      p1: [number, number];
      p2: [number, number];
      measuredMm: number;
    };

type SnapKind = 'none' | 'grid' | 'origin' | 'vertex' | 'close-loop' | 'inference';

interface InferenceGuide {
  kind: 'H' | 'V';
  anchor: [number, number];
}

interface SnapResult {
  uv: [number, number];
  kind: SnapKind;
  label?: string;
  guides: InferenceGuide[];
}

type ActiveDraft =
  | {
      kind: 'line';
      points: [number, number][];
    }
  | {
      kind: 'rect';
      anchor: [number, number];
      downScreen: [number, number];
      startedOnCurrentDown: boolean;
    }
  | {
      kind: 'circle';
      center: [number, number];
      downScreen: [number, number];
      startedOnCurrentDown: boolean;
    }
  | {
      kind: 'slot';
      center: [number, number];
      downScreen: [number, number];
      startedOnCurrentDown: boolean;
    }
  | {
      kind: 'polygon';
      center: [number, number];
      sides: number;
      downScreen: [number, number];
      startedOnCurrentDown: boolean;
    }
  | {
      kind: 'spline';
      points: [number, number][];
    }
  | {
      kind: 'arc';
      start: [number, number];
      end?: [number, number];
    };

const SNAP_STEPS = [1, 2, 5, 0] as const;
const VERTEX_SNAP_PX = 10;
const ORIGIN_SNAP_PX = 11;
const CLOSE_LOOP_PX = 14;
const INFERENCE_DEG = 3;
const DRAG_COMMIT_PX = 10;

let shapeIdSeq = 0;
function nextShapeId(prefix: string): string {
  shapeIdSeq += 1;
  return `${prefix}_${Date.now().toString(36)}_${shapeIdSeq}`;
}

let constraintIdSeq = 0;
function nextConstraintId(prefix: string): string {
  constraintIdSeq += 1;
  return `c_${prefix}_${Date.now().toString(36)}_${constraintIdSeq}`;
}

interface SvgConstraintBadge {
  key: string;
  x: number;
  y: number;
  glyph: string;
  tone: 'emerald' | 'amber' | 'rose';
}

function shapeEdgeAnchorUV(
  shape: SketchShape,
  anchor: 'top' | 'right' | 'diag'
): [number, number] {
  switch (shape.kind) {
    case 'rect':
      if (anchor === 'top') return [shape.cx, shape.cy + shape.h / 2];
      if (anchor === 'right') return [shape.cx + shape.w / 2, shape.cy];
      return [shape.cx + shape.w / 2, shape.cy + shape.h / 2];
    case 'circle':
    case 'polygon': {
      if (anchor === 'top') return [shape.cx, shape.cy + shape.r];
      if (anchor === 'right') return [shape.cx + shape.r, shape.cy];
      const d = shape.r * Math.SQRT1_2;
      return [shape.cx + d, shape.cy + d];
    }
    case 'slot':
      if (anchor === 'top') return [shape.cx, shape.cy + shape.width / 2];
      if (anchor === 'right') return [shape.cx + shape.length / 2, shape.cy];
      return [shape.cx + shape.length / 2, shape.cy + shape.width / 2];
    case 'polyline':
    case 'spline': {
      if (shape.points.length === 0) return [0, 0];
      if (anchor === 'diag') {
        let best = shape.points[0];
        for (const p of shape.points) {
          if (p[0] + p[1] > best[0] + best[1]) best = p;
        }
        return best;
      }
      return shapeCenterUV(shape);
    }
    case 'arc':
      return shape.mid;
  }
}

function polylineSegMidUV(
  shape: SketchShape,
  segIndex: number
): [number, number] | null {
  if (shape.kind !== 'polyline' || shape.points.length < 2) return null;
  const n = shape.points.length;
  const i0 = ((segIndex % n) + n) % n;
  const i1 = (i0 + 1) % n;
  return [
    (shape.points[i0][0] + shape.points[i1][0]) / 2,
    (shape.points[i0][1] + shape.points[i1][1]) / 2,
  ];
}

function buildConstraintBadges(
  constraints: SketchConstraint[],
  shapes: SketchShape[],
  violatedIds: string[],
  projectUV: (u: number, v: number) => [number, number] | null
): SvgConstraintBadge[] {
  const shapeById = new Map(shapes.map((s) => [s.id, s]));
  const violatedSet = new Set(violatedIds);
  const raw: SvgConstraintBadge[] = [];

  for (const c of constraints) {
    const isViolated = violatedSet.has(c.id);

    switch (c.kind) {
      case 'horizontal':
      case 'vertical': {
        const s = shapeById.get(c.shapeId);
        if (!s) break;
        const mid = polylineSegMidUV(s, c.segIndex);
        if (!mid) break;
        const sp = projectUV(mid[0], mid[1]);
        if (!sp) break;
        raw.push({
          key: c.id,
          x: sp[0],
          y: sp[1],
          glyph: c.kind === 'horizontal' ? 'H' : 'V',
          tone: isViolated ? 'rose' : 'emerald',
        });
        break;
      }

      case 'fix_origin': {
        const s = shapeById.get(c.shapeId);
        if (!s) break;
        const ctr = shapeCenterUV(s);
        const sp = projectUV(ctr[0], ctr[1]);
        if (!sp) break;
        raw.push({
          key: c.id,
          x: sp[0] - 14,
          y: sp[1] + 12,
          glyph: '🔒',
          tone: isViolated ? 'rose' : 'emerald',
        });
        break;
      }

      case 'radius':
      case 'distance': {
        const s = shapeById.get(c.shapeId);
        if (!s) break;
        let uv: [number, number] | null = null;
        if (s.kind === 'polyline') {
          uv = polylineSegMidUV(s, c.kind === 'distance' ? (c.segIndex ?? 0) : 0);
        } else if (c.kind === 'radius') {
          uv = shapeEdgeAnchorUV(s, 'diag');
        } else if (c.axis === 'h') {
          uv = shapeEdgeAnchorUV(s, 'right');
        } else {
          uv = shapeEdgeAnchorUV(s, 'top');
        }
        if (!uv) break;
        const sp = projectUV(uv[0], uv[1]);
        if (!sp) break;
        raw.push({
          key: c.id,
          x: sp[0] + (s.kind === 'polyline' ? 14 : 0),
          y: sp[1] - (s.kind === 'polyline' ? 0 : 10),
          glyph: '🔒',
          tone: isViolated ? 'rose' : 'amber',
        });
        break;
      }

      case 'concentric': {
        const sA = shapeById.get(c.shapeAId);
        if (!sA) break;
        const ctr = shapeCenterUV(sA);
        const sp = projectUV(ctr[0], ctr[1]);
        if (!sp) break;
        raw.push({
          key: c.id,
          x: sp[0] + 14,
          y: sp[1] + 12,
          glyph: '◎',
          tone: isViolated ? 'rose' : 'emerald',
        });
        break;
      }

      case 'equal': {
        const sA = shapeById.get(c.shapeAId);
        const sB = shapeById.get(c.shapeBId);
        if (sA) {
          const uvA =
            sA.kind === 'polyline' && c.segA !== undefined
              ? polylineSegMidUV(sA, c.segA)
              : shapeEdgeAnchorUV(sA, 'diag');
          const spA = uvA ? projectUV(uvA[0], uvA[1]) : null;
          if (spA) {
            raw.push({
              key: `${c.id}_a`,
              x: spA[0] + 10,
              y: spA[1] - 10,
              glyph: '=',
              tone: isViolated ? 'rose' : 'amber',
            });
          }
        }
        if (sB && c.shapeBId !== c.shapeAId) {
          const uvB =
            sB.kind === 'polyline' && c.segB !== undefined
              ? polylineSegMidUV(sB, c.segB)
              : shapeEdgeAnchorUV(sB, 'diag');
          const spB = uvB ? projectUV(uvB[0], uvB[1]) : null;
          if (spB) {
            raw.push({
              key: `${c.id}_b`,
              x: spB[0] + 10,
              y: spB[1] - 10,
              glyph: '=',
              tone: isViolated ? 'rose' : 'amber',
            });
          }
        }
        break;
      }

      case 'parallel':
      case 'perpendicular': {
        const sA = shapeById.get(c.shapeAId);
        if (!sA) break;
        const mid = polylineSegMidUV(sA, c.segA);
        const sp = mid ? projectUV(mid[0], mid[1]) : null;
        if (sp) {
          raw.push({
            key: c.id,
            x: sp[0],
            y: sp[1] - 12,
            glyph: c.kind === 'parallel' ? '∥' : '⊥',
            tone: isViolated ? 'rose' : 'emerald',
          });
        }
        break;
      }

      case 'coincident': {
        const sA = shapeById.get(c.shapeAId);
        if (!sA) break;
        const uv =
          sA.kind === 'polyline' && sA.points.length > 0
            ? sA.points[((c.vertexA % sA.points.length) + sA.points.length) % sA.points.length]
            : shapeCenterUV(sA);
        const sp = projectUV(uv[0], uv[1]);
        if (sp) {
          raw.push({
            key: c.id,
            x: sp[0] + 10,
            y: sp[1] - 10,
            glyph: '●',
            tone: isViolated ? 'rose' : 'emerald',
          });
        }
        break;
      }
    }
  }

  // Gently separate badges that land directly on top of each other
  const placed: SvgConstraintBadge[] = [];
  for (const badge of raw) {
    let bx = badge.x;
    let by = badge.y;
    for (let pass = 0; pass < 4; pass++) {
      const collides = placed.some(
        (other) => Math.hypot(other.x - bx, other.y - by) < 16
      );
      if (!collides) break;
      bx += 18;
    }
    placed.push({ ...badge, x: bx, y: by });
  }
  return placed;
}

function cleanFloat(n: number): number {
  if (!Number.isFinite(n) || Math.abs(n) < 1e-6) return 0;
  return Math.round(n * 1000) / 1000;
}

function isInteractiveUiTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest('[data-sketch-ui="true"]')) return true;
  if (target.closest('button, input, select, textarea, a, label, [role="button"]')) {
    return true;
  }
  // Allow clicks on small canvases (such as the Viewport3D axis orientation triad)
  if (
    target instanceof HTMLCanvasElement &&
    target.clientWidth < 160 &&
    target.clientHeight < 160
  ) {
    return true;
  }
  return false;
}

function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if ((el as HTMLElement).isContentEditable) return true;
  if (el.closest('.cm-editor')) return true;
  return false;
}

// ---------------------------------------------------------------------------
// 2D Profile UV Samplers (exact match with Forma kernel geometry)
// ---------------------------------------------------------------------------

function sampleRectUV(
  cx: number,
  cy: number,
  w: number,
  h: number,
  cornerR?: number
): [number, number][] {
  const hw = w / 2;
  const hh = h / 2;
  const r =
    cornerR && cornerR > 1e-3
      ? Math.min(cornerR, Math.max(0, Math.min(hw, hh) - 1e-3))
      : 0;

  if (r <= 1e-3) {
    return [
      [cx - hw, cy - hh],
      [cx + hw, cy - hh],
      [cx + hw, cy + hh],
      [cx - hw, cy + hh],
    ];
  }

  const pts: [number, number][] = [];
  const segs = 6;
  const corners: Array<{ ox: number; oy: number; a0: number; a1: number }> = [
    { ox: cx + hw - r, oy: cy - hh + r, a0: -Math.PI / 2, a1: 0 },
    { ox: cx + hw - r, oy: cy + hh - r, a0: 0, a1: Math.PI / 2 },
    { ox: cx - hw + r, oy: cy + hh - r, a0: Math.PI / 2, a1: Math.PI },
    { ox: cx - hw + r, oy: cy - hh + r, a0: Math.PI, a1: (Math.PI * 3) / 2 },
  ];
  for (const c of corners) {
    for (let i = 0; i <= segs; i++) {
      const a = c.a0 + ((c.a1 - c.a0) * i) / segs;
      pts.push([c.ox + Math.cos(a) * r, c.oy + Math.sin(a) * r]);
    }
  }
  return pts;
}

function sampleCircleUV(
  cx: number,
  cy: number,
  r: number,
  segments = 48
): [number, number][] {
  const pts: [number, number][] = [];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
  }
  return pts;
}

function samplePolygonUV(
  cx: number,
  cy: number,
  r: number,
  sides: number,
  rotationDeg = 0
): [number, number][] {
  const n = Math.max(3, Math.round(sides));
  const rotRad = (rotationDeg * Math.PI) / 180;
  const pts: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    // Matches replicad drawPolysides(r, sides) vertex orientation at rotationDeg = 0
    const theta = -((Math.PI * 2) / n) * i - rotRad;
    pts.push([cx + Math.sin(theta) * r, cy + Math.cos(theta) * r]);
  }
  return pts;
}

function computeArcCircumcircle(
  start: [number, number],
  mid: [number, number],
  end: [number, number]
): { center: [number, number]; radius: number } | null {
  const [x1, y1] = start;
  const [x2, y2] = mid;
  const [x3, y3] = end;
  const det = 2 * (x1 * (y2 - y3) + x2 * (y3 - y1) + x3 * (y1 - y2));
  if (Math.abs(det) < 1e-6) return null;
  const aSq = x1 * x1 + y1 * y1;
  const bSq = x2 * x2 + y2 * y2;
  const cSq = x3 * x3 + y3 * y3;
  const ux = (aSq * (y2 - y3) + bSq * (y3 - y1) + cSq * (y1 - y2)) / det;
  const uy = (aSq * (x3 - x2) + bSq * (x1 - x3) + cSq * (x2 - x1)) / det;
  const r = Math.hypot(x1 - ux, y1 - uy);
  if (!Number.isFinite(ux) || !Number.isFinite(uy) || !Number.isFinite(r) || r > 1e6) {
    return null;
  }
  return { center: [ux, uy], radius: r };
}

/**
 * Compute exact CSS `matrix3d(...)` projective homography mapping a
 * `sizePx × sizePx` image box `(0,0) -> (sizePx, sizePx)` onto 4 arbitrary
 * screen corners `(pTL, pTR, pBR, pBL)` projected from the 3D sketch plane.
 */
function computeQuadHomographyCss(
  pTL: [number, number],
  pTR: [number, number],
  pBR: [number, number],
  pBL: [number, number],
  sizePx: number
): string | null {
  const [x0, y0] = pTL;
  const [x1, y1] = pTR;
  const [x2, y2] = pBR;
  const [x3, y3] = pBL;

  const dx1 = x1 - x2;
  const dx2 = x3 - x2;
  const dx3 = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2;
  const dy2 = y3 - y2;
  const dy3 = y0 - y1 + y2 - y3;

  const det = dx1 * dy2 - dx2 * dy1;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-4) return null;

  const g = (dx3 * dy2 - dx2 * dy3) / det;
  const h = (dx1 * dy3 - dx3 * dy1) / det;

  // Guard against perspective inversion near camera horizon
  if (1 + g <= 0.05 || 1 + h <= 0.05 || 1 + g + h <= 0.05) return null;

  const a = x1 - x0 + g * x1;
  const b = x3 - x0 + h * x3;
  const c = x0;
  const d = y1 - y0 + g * y1;
  const e = y3 - y0 + h * y3;
  const f = y0;

  const s = sizePx;
  const vals = [
    a / s,
    d / s,
    0,
    g / s,
    b / s,
    e / s,
    0,
    h / s,
    0,
    0,
    1,
    0,
    c,
    f,
    0,
    1,
  ];
  if (vals.some((v) => !Number.isFinite(v))) return null;
  return `matrix3d(${vals.map((v) => v.toFixed(6)).join(', ')})`;
}

function sampleSlotUV(
  cx: number,
  cy: number,
  length: number,
  width: number
): [number, number][] {
  if (Math.abs(length - width) < 1e-3) {
    return sampleCircleUV(cx, cy, width / 2, 40);
  }
  const pts: [number, number][] = [];
  const arcSegs = 16;

  if (length >= width) {
    const r = width / 2;
    const halfStraight = (length - width) / 2;
    for (let i = 0; i <= arcSegs; i++) {
      const a = -Math.PI / 2 + (Math.PI * i) / arcSegs;
      pts.push([cx + halfStraight + Math.cos(a) * r, cy + Math.sin(a) * r]);
    }
    for (let i = 0; i <= arcSegs; i++) {
      const a = Math.PI / 2 + (Math.PI * i) / arcSegs;
      pts.push([cx - halfStraight + Math.cos(a) * r, cy + Math.sin(a) * r]);
    }
  } else {
    const r = length / 2;
    const halfStraight = (width - length) / 2;
    for (let i = 0; i <= arcSegs; i++) {
      const a = (Math.PI * i) / arcSegs;
      pts.push([cx + Math.cos(a) * r, cy + halfStraight + Math.sin(a) * r]);
    }
    for (let i = 0; i <= arcSegs; i++) {
      const a = Math.PI + (Math.PI * i) / arcSegs;
      pts.push([cx + Math.cos(a) * r, cy - halfStraight + Math.sin(a) * r]);
    }
  }
  return pts;
}

function samplePolylineUV(
  points: [number, number][],
  cornerR?: number
): [number, number][] {
  if (!cornerR || cornerR <= 1e-3 || points.length < 3) return points;
  const n = points.length;
  const out: [number, number][] = [];

  for (let i = 0; i < n; i++) {
    const prev = points[(i - 1 + n) % n];
    const curr = points[i];
    const next = points[(i + 1) % n];

    const v1x = prev[0] - curr[0];
    const v1y = prev[1] - curr[1];
    const v2x = next[0] - curr[0];
    const v2y = next[1] - curr[1];
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);

    if (len1 < 1e-4 || len2 < 1e-4) {
      out.push(curr);
      continue;
    }

    const u1x = v1x / len1;
    const u1y = v1y / len1;
    const u2x = v2x / len2;
    const u2y = v2y / len2;

    const dot = Math.max(-1, Math.min(1, u1x * u2x + u1y * u2y));
    const angle = Math.acos(dot);
    if (angle < 0.08 || Math.abs(Math.PI - angle) < 0.08) {
      out.push(curr);
      continue;
    }

    const tanHalf = Math.tan(angle / 2);
    const maxOffset = Math.min(len1, len2) * 0.45;
    const offset = Math.min(cornerR / Math.max(tanHalf, 1e-3), maxOffset);
    const effR = offset * tanHalf;

    const p1: [number, number] = [curr[0] + u1x * offset, curr[1] + u1y * offset];
    const p2: [number, number] = [curr[0] + u2x * offset, curr[1] + u2y * offset];

    // Bisector center of fillet arc
    const bx = u1x + u2x;
    const by = u1y + u2y;
    const bLen = Math.hypot(bx, by);
    if (bLen < 1e-4 || effR < 1e-3) {
      out.push(curr);
      continue;
    }
    const distToCenter = effR / Math.sin(angle / 2);
    const cx = curr[0] + (bx / bLen) * distToCenter;
    const cy = curr[1] + (by / bLen) * distToCenter;

    let a1 = Math.atan2(p1[1] - cy, p1[0] - cx);
    let a2 = Math.atan2(p2[1] - cy, p2[0] - cx);
    let diff = a2 - a1;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;

    const arcSegs = 5;
    for (let s = 0; s <= arcSegs; s++) {
      const a = a1 + (diff * s) / arcSegs;
      out.push([cx + Math.cos(a) * effR, cy + Math.sin(a) * effR]);
    }
  }
  return out;
}

function uvRingToSvgPath(
  pts: [number, number][],
  projectUV: (u: number, v: number) => [number, number] | null,
  closed = true
): string | null {
  if (pts.length < 2) return null;
  const screenPts: [number, number][] = [];
  for (const [u, v] of pts) {
    const sp = projectUV(u, v);
    if (!sp) return null;
    screenPts.push(sp);
  }
  let d = `M ${screenPts[0][0].toFixed(1)} ${screenPts[0][1].toFixed(1)}`;
  for (let i = 1; i < screenPts.length; i++) {
    d += ` L ${screenPts[i][0].toFixed(1)} ${screenPts[i][1].toFixed(1)}`;
  }
  if (closed) d += ' Z';
  return d;
}

function collectSnapPoints(
  shapes: SketchShape[],
  draft: ActiveDraft | null
): Array<{ uv: [number, number]; label: string }> {
  const pts: Array<{ uv: [number, number]; label: string }> = [];

  for (const s of shapes) {
    switch (s.kind) {
      case 'rect': {
        const hw = s.w / 2;
        const hh = s.h / 2;
        pts.push({ uv: [s.cx, s.cy], label: 'Center' });
        pts.push({ uv: [s.cx - hw, s.cy - hh], label: 'Corner' });
        pts.push({ uv: [s.cx + hw, s.cy - hh], label: 'Corner' });
        pts.push({ uv: [s.cx + hw, s.cy + hh], label: 'Corner' });
        pts.push({ uv: [s.cx - hw, s.cy + hh], label: 'Corner' });
        break;
      }
      case 'circle': {
        pts.push({ uv: [s.cx, s.cy], label: 'Center' });
        pts.push({ uv: [s.cx + s.r, s.cy], label: 'Quadrant' });
        pts.push({ uv: [s.cx - s.r, s.cy], label: 'Quadrant' });
        pts.push({ uv: [s.cx, s.cy + s.r], label: 'Quadrant' });
        pts.push({ uv: [s.cx, s.cy - s.r], label: 'Quadrant' });
        break;
      }
      case 'slot': {
        pts.push({ uv: [s.cx, s.cy], label: 'Center' });
        if (s.length >= s.width) {
          const hs = (s.length - s.width) / 2;
          pts.push({ uv: [s.cx - hs, s.cy], label: 'Arc Center' });
          pts.push({ uv: [s.cx + hs, s.cy], label: 'Arc Center' });
        } else {
          const hs = (s.width - s.length) / 2;
          pts.push({ uv: [s.cx, s.cy - hs], label: 'Arc Center' });
          pts.push({ uv: [s.cx, s.cy + hs], label: 'Arc Center' });
        }
        break;
      }
      case 'polyline': {
        for (const p of s.points) {
          pts.push({ uv: p, label: 'Vertex' });
        }
        break;
      }
      case 'polygon': {
        pts.push({ uv: [s.cx, s.cy], label: 'Center' });
        const verts = samplePolygonUV(s.cx, s.cy, s.r, s.sides, s.rotationDeg ?? 0);
        for (const p of verts) {
          pts.push({ uv: p, label: 'Vertex' });
        }
        break;
      }
      case 'spline': {
        for (const p of s.points) {
          pts.push({ uv: p, label: 'Control Pt' });
        }
        break;
      }
      case 'arc': {
        pts.push({ uv: s.start, label: 'Arc End' });
        pts.push({ uv: s.mid, label: 'Arc Mid' });
        pts.push({ uv: s.end, label: 'Arc End' });
        break;
      }
    }
  }

  if (
    draft &&
    (draft.kind === 'line' || draft.kind === 'spline') &&
    draft.points.length > 2
  ) {
    // Allow snapping to earlier vertices (excluding first, which has close-loop, and last)
    for (let i = 1; i < draft.points.length - 1; i++) {
      pts.push({ uv: draft.points[i], label: 'Vertex' });
    }
  }

  return pts;
}

function pointToSegmentDist(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function pointInPolygon(u: number, v: number, pts: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    const intersect =
      yi > v !== yj > v && u < ((xj - xi) * (v - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function hitTestShapesUV(
  u: number,
  v: number,
  shapes: SketchShape[],
  tolMm: number
): SketchShape | null {
  for (let i = shapes.length - 1; i >= 0; i--) {
    const s = shapes[i];
    switch (s.kind) {
      case 'rect': {
        if (
          Math.abs(u - s.cx) <= s.w / 2 + tolMm &&
          Math.abs(v - s.cy) <= s.h / 2 + tolMm
        ) {
          return s;
        }
        break;
      }
      case 'circle': {
        if (Math.hypot(u - s.cx, v - s.cy) <= s.r + tolMm) {
          return s;
        }
        break;
      }
      case 'slot': {
        if (s.length >= s.width) {
          const hs = Math.max(0, (s.length - s.width) / 2);
          const d = pointToSegmentDist(
            u,
            v,
            s.cx - hs,
            s.cy,
            s.cx + hs,
            s.cy
          );
          if (d <= s.width / 2 + tolMm) return s;
        } else {
          const hs = Math.max(0, (s.width - s.length) / 2);
          const d = pointToSegmentDist(
            u,
            v,
            s.cx,
            s.cy - hs,
            s.cx,
            s.cy + hs
          );
          if (d <= s.length / 2 + tolMm) return s;
        }
        break;
      }
      case 'polyline': {
        if (s.points.length >= 3 && pointInPolygon(u, v, s.points)) {
          return s;
        }
        for (let k = 0; k < s.points.length; k++) {
          const a = s.points[k];
          const b = s.points[(k + 1) % s.points.length];
          if (pointToSegmentDist(u, v, a[0], a[1], b[0], b[1]) <= tolMm) {
            return s;
          }
        }
        break;
      }
      case 'polygon': {
        const verts = samplePolygonUV(s.cx, s.cy, s.r, s.sides, s.rotationDeg ?? 0);
        if (verts.length >= 3 && pointInPolygon(u, v, verts)) {
          return s;
        }
        for (let k = 0; k < verts.length; k++) {
          const a = verts[k];
          const b = verts[(k + 1) % verts.length];
          if (pointToSegmentDist(u, v, a[0], a[1], b[0], b[1]) <= tolMm) {
            return s;
          }
        }
        break;
      }
      case 'spline': {
        const sampled = sampleSplinePoints(s.points, s.closed, 8);
        if (s.closed && sampled.length >= 3 && pointInPolygon(u, v, sampled)) {
          return s;
        }
        const segCount = s.closed ? sampled.length : Math.max(0, sampled.length - 1);
        for (let k = 0; k < segCount; k++) {
          const a = sampled[k];
          const b = sampled[(k + 1) % sampled.length];
          if (pointToSegmentDist(u, v, a[0], a[1], b[0], b[1]) <= tolMm) {
            return s;
          }
        }
        break;
      }
      case 'arc': {
        const sampled = sampleThreePointArc(s.start, s.mid, s.end, 20);
        for (let k = 0; k < sampled.length - 1; k++) {
          const a = sampled[k];
          const b = sampled[k + 1];
          if (pointToSegmentDist(u, v, a[0], a[1], b[0], b[1]) <= tolMm) {
            return s;
          }
        }
        break;
      }
    }
  }
  return null;
}

function computeSlotFromDrag(
  center: [number, number],
  cursor: [number, number],
  gridSnapMm: number
): { length: number; width: number } {
  const dx = Math.abs(cursor[0] - center[0]);
  const dy = Math.abs(cursor[1] - center[1]);
  const snapVal = (v: number) =>
    gridSnapMm > 0 ? Math.max(gridSnapMm, Math.round(v / gridSnapMm) * gridSnapMm) : cleanFloat(v);

  if (dx >= dy) {
    const length = Math.max(4, cleanFloat(dx * 2));
    const autoW = Math.min(length * 0.72, Math.max(4, length * 0.36));
    const width = Math.min(length - 0.5, Math.max(2, snapVal(autoW)));
    return { length, width: cleanFloat(width) };
  }
  const width = Math.max(4, cleanFloat(dy * 2));
  const autoL = Math.min(width * 0.72, Math.max(4, width * 0.36));
  const length = Math.min(width - 0.5, Math.max(2, snapVal(autoL)));
  return { length: cleanFloat(length), width };
}

function computeRectFromDrag(
  anchor: [number, number],
  cursor: [number, number],
  centerMode: boolean
): { cx: number; cy: number; w: number; h: number } {
  if (centerMode) {
    return {
      cx: cleanFloat(anchor[0]),
      cy: cleanFloat(anchor[1]),
      w: cleanFloat(Math.abs(cursor[0] - anchor[0]) * 2),
      h: cleanFloat(Math.abs(cursor[1] - anchor[1]) * 2),
    };
  }
  return {
    cx: cleanFloat((anchor[0] + cursor[0]) / 2),
    cy: cleanFloat((anchor[1] + cursor[1]) / 2),
    w: cleanFloat(Math.abs(cursor[0] - anchor[0])),
    h: cleanFloat(Math.abs(cursor[1] - anchor[1])),
  };
}

function shapeCenterUV(shape: SketchShape): [number, number] {
  if (shape.kind === 'polyline' || shape.kind === 'spline') {
    if (shape.points.length === 0) return [0, 0];
    let su = 0;
    let sv = 0;
    for (const [u, v] of shape.points) {
      su += u;
      sv += v;
    }
    return [su / shape.points.length, sv / shape.points.length];
  }
  if (shape.kind === 'arc') {
    return shape.mid;
  }
  return [shape.cx, shape.cy];
}

function shapeDimensionSummary(shape: SketchShape): string {
  const constPrefix = shape.construction ? '⋯ ' : '';
  switch (shape.kind) {
    case 'rect':
      return `${constPrefix}${formatDim(shape.w)} × ${formatDim(shape.h)} mm${
        shape.cornerR && shape.cornerR > 0 ? ` · R${formatDim(shape.cornerR)}` : ''
      }`;
    case 'circle':
      return `${constPrefix}Ø ${formatDim(shape.r * 2)} mm`;
    case 'slot':
      return `${constPrefix}${formatDim(shape.length)} × ${formatDim(shape.width)} mm`;
    case 'polyline':
      return `${constPrefix}${shape.points.length} pts${
        shape.cornerR && shape.cornerR > 0 ? ` · R${formatDim(shape.cornerR)}` : ''
      }`;
    case 'polygon':
      return `${constPrefix}${shape.sides}-gon · R${formatDim(shape.r)} mm`;
    case 'spline':
      return `${constPrefix}Spline · ${shape.points.length} pts`;
    case 'arc': {
      const circ = computeArcCircumcircle(shape.start, shape.mid, shape.end);
      if (circ) return `${constPrefix}Arc · R${formatDim(circ.radius)} mm`;
      const chord = Math.hypot(
        shape.end[0] - shape.start[0],
        shape.end[1] - shape.start[1]
      );
      return `${constPrefix}Arc · L${formatDim(chord)} mm`;
    }
  }
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export const SketchOverlay: React.FC<SketchOverlayProps> = ({
  session,
  projection,
  onChangeSession,
  onFinishSketch,
  onCancelSketch,
}) => {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Synced refs for event handlers & RAF loop
  const sessionRef = useRef<SketchSession>(session);
  sessionRef.current = session;
  const projectionRef = useRef<SketchProjectionBridge | null>(projection);
  projectionRef.current = projection;
  const onChangeSessionRef = useRef(onChangeSession);
  onChangeSessionRef.current = onChangeSession;
  const onFinishSketchRef = useRef(onFinishSketch);
  onFinishSketchRef.current = onFinishSketch;
  const onCancelSketchRef = useRef(onCancelSketch);
  onCancelSketchRef.current = onCancelSketch;

  // Interactive sketch states
  const [draft, setDraft] = useState<ActiveDraft | null>(null);
  const draftRef = useRef<ActiveDraft | null>(null);
  draftRef.current = draft;

  const [cursorSnap, setCursorSnap] = useState<SnapResult | null>(null);
  const [cursorScreen, setCursorScreen] = useState<[number, number] | null>(null);
  const [selectedShapeId, setSelectedShapeId] = useState<string | null>(null);
  const [secondaryShapeId, setSecondaryShapeId] = useState<string | null>(null);
  const secondaryShapeIdRef = useRef<string | null>(secondaryShapeId);
  secondaryShapeIdRef.current = secondaryShapeId;
  const [hoveredShapeId, setHoveredShapeId] = useState<string | null>(null);
  const [constraints, setConstraints] = useState<SketchConstraint[]>([]);
  const constraintsRef = useRef<SketchConstraint[]>(constraints);
  constraintsRef.current = constraints;
  const [shiftHeld, setShiftHeld] = useState<boolean>(false);
  const shiftHeldRef = useRef<boolean>(false);
  shiftHeldRef.current = shiftHeld;
  const lastLineClickRef = useRef<{ time: number; screen: [number, number] } | null>(null);

  // Polygon sides stepper (3..12, default 6)
  const [polygonSides, setPolygonSides] = useState<number>(6);
  const polygonSidesRef = useRef<number>(polygonSides);
  polygonSidesRef.current = polygonSides;

  // Click-to-edit live dimension badge state
  const [editingDimShapeId, setEditingDimShapeId] = useState<string | null>(null);
  const editingDimShapeIdRef = useRef<string | null>(editingDimShapeId);
  editingDimShapeIdRef.current = editingDimShapeId;

  // Reference image 2-point scale calibration state
  const [calibState, setCalibState] = useState<CalibrationState | null>(null);
  const calibStateRef = useRef<CalibrationState | null>(calibState);
  calibStateRef.current = calibState;
  const [calibInputText, setCalibInputText] = useState<string>('');

  // Inline 2D Linear / Circular Pattern popover state
  const [patternMode, setPatternMode] = useState<null | 'linear' | 'circular'>(null);
  const patternModeRef = useRef<null | 'linear' | 'circular'>(patternMode);
  patternModeRef.current = patternMode;
  const [linCountX, setLinCountX] = useState<number>(3);
  const [linCountY, setLinCountY] = useState<number>(1);
  const [linSpacingX, setLinSpacingX] = useState<number>(20);
  const [linSpacingY, setLinSpacingY] = useState<number>(20);
  const [circCount, setCircCount] = useState<number>(6);
  const [circCenterU, setCircCenterU] = useState<number>(0);
  const [circCenterV, setCircCenterV] = useState<number>(0);
  const [circAngleDeg, setCircAngleDeg] = useState<number>(360);
  const [circRotateCopies, setCircRotateCopies] = useState<boolean>(true);

  // Atomic batch undo history (so 1 Undo removes an entire pattern batch or single shape cleanly)
  const addedBatchesRef = useRef<string[][]>([]);

  // Extrude / Revolve finish controls
  const hasHostPart = Boolean(session.plane.partName);
  const [finishOp, setFinishOp] = useState<SketchFinishOp>(
    hasHostPart ? 'add' : 'new-part'
  );
  const [heightMm, setHeightMm] = useState<number>(12);
  const [heightText, setHeightText] = useState<string>('12');
  const [revolveAngleDeg, setRevolveAngleDeg] = useState<number>(360);
  const [revolveAngleText, setRevolveAngleText] = useState<string>('360');
  const revolveAngleDegRef = useRef<number>(revolveAngleDeg);
  revolveAngleDegRef.current = revolveAngleDeg;

  // Re-render tick driven by RAF ONLY when camera projection or viewport size changes
  const [, setProjectionTick] = useState<number>(0);

  // Reset finish op default & constraints when host part changes or session activates
  useEffect(() => {
    if (!session.active) return;
    setFinishOp(session.plane.partName ? 'add' : 'new-part');
    setDraft(null);
    setSelectedShapeId(null);
    setSecondaryShapeId(null);
    setEditingDimShapeId(null);
    setCalibState(null);
    setPatternMode(null);
    setConstraints([]);
    addedBatchesRef.current = [];
  }, [session.active, session.plane.partName, session.plane.label]);

  // Clear stale selection & prune constraints if shapes were removed externally
  useEffect(() => {
    if (selectedShapeId && !session.shapes.some((s) => s.id === selectedShapeId)) {
      setSelectedShapeId(null);
      setEditingDimShapeId(null);
    }
    if (secondaryShapeId && !session.shapes.some((s) => s.id === secondaryShapeId)) {
      setSecondaryShapeId(null);
    }
    if (editingDimShapeId && editingDimShapeId !== selectedShapeId) {
      setEditingDimShapeId(null);
    }
    setConstraints((prev) => {
      const pruned = pruneConstraintsForShapes(prev, session.shapes);
      return pruned.length === prev.length ? prev : pruned;
    });
  }, [selectedShapeId, secondaryShapeId, editingDimShapeId, session.shapes]);

  // Clear draft when tool changes
  useEffect(() => {
    setDraft(null);
  }, [session.tool]);

  // Keep heightText synchronized with numeric heightMm
  const applyHeightMm = useCallback((val: number) => {
    const safe = Math.max(0.1, Math.min(2000, Math.round(val * 100) / 100));
    setHeightMm(safe);
    setHeightText(formatDim(safe));
  }, []);

  const applyRevolveAngleDeg = useCallback((val: number) => {
    const safe = Math.max(5, Math.min(360, Math.round(val * 100) / 100));
    setRevolveAngleDeg(safe);
    setRevolveAngleText(formatDim(safe));
  }, []);

  // Reference image upload / opacity / calibration handlers
  const handleReferenceFileChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = typeof reader.result === 'string' ? reader.result : '';
        if (!dataUrl) return;
        const img = new window.Image();
        img.onload = () => {
          const aspect =
            img.naturalWidth > 0 && img.naturalHeight > 0
              ? img.naturalHeight / img.naturalWidth
              : 1;
          const widthMm = 100;
          const heightMmImg = cleanFloat(Math.max(10, Math.min(400, widthMm * aspect)));
          const nextRef: SketchReferenceImage = {
            dataUrl,
            name: file.name,
            widthMm,
            heightMm: heightMmImg,
            offsetU: 0,
            offsetV: 0,
            opacity: 0.55,
          };
          setCalibState(null);
          onChangeSessionRef.current({
            ...sessionRef.current,
            referenceImage: nextRef,
          });
        };
        img.src = dataUrl;
      };
      reader.readAsDataURL(file);
    },
    []
  );

  const handleReferenceOpacityChange = useCallback((opacity: number) => {
    const cur = sessionRef.current;
    if (!cur.referenceImage) return;
    const clamped = Math.max(0.15, Math.min(0.85, opacity));
    onChangeSessionRef.current({
      ...cur,
      referenceImage: { ...cur.referenceImage, opacity: clamped },
    });
  }, []);

  const handleClearReferenceImage = useCallback(() => {
    setCalibState(null);
    const cur = sessionRef.current;
    onChangeSessionRef.current({
      ...cur,
      referenceImage: null,
    });
  }, []);

  const handleApplyCalibration = useCallback((targetMm: number) => {
    const st = calibStateRef.current;
    const cur = sessionRef.current;
    if (!st || st.step !== 'input' || !cur.referenceImage) return;
    if (!Number.isFinite(targetMm) || targetMm <= 0.05 || st.measuredMm <= 1e-4) {
      return;
    }
    const scale = targetMm / st.measuredMm;
    const nextW = cleanFloat(Math.max(1, Math.min(5000, cur.referenceImage.widthMm * scale)));
    const nextH = cleanFloat(Math.max(1, Math.min(5000, cur.referenceImage.heightMm * scale)));
    onChangeSessionRef.current({
      ...cur,
      referenceImage: {
        ...cur.referenceImage,
        widthMm: nextW,
        heightMm: nextH,
      },
    });
    setCalibState(null);
  }, []);

  // Live 60fps RAF projection sync (zero-cost when camera is stationary!)
  useEffect(() => {
    if (!session.active) return;
    let rafId = 0;
    let lastSig = '';

    const tick = () => {
      const proj = projectionRef.current;
      const plane = sessionRef.current.plane;
      if (proj) {
        const size = proj.getSize();
        const p0 = proj.worldToScreen(planeUVToWorld(plane, 0, 0));
        const pu = proj.worldToScreen(planeUVToWorld(plane, 10, 0));
        const pv = proj.worldToScreen(planeUVToWorld(plane, 0, 10));
        const fmt = (pt: [number, number] | null) =>
          pt ? `${Math.round(pt[0] * 10)},${Math.round(pt[1] * 10)}` : 'null';
        const sig = `${size.width}x${size.height}|${fmt(p0)}|${fmt(pu)}|${fmt(pv)}`;
        if (sig !== lastSig) {
          lastSig = sig;
          setProjectionTick((t) => (t + 1) & 0x7fffffff);
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [session.active]);

  // Projection helper
  const projectUV = useCallback(
    (u: number, v: number): [number, number] | null => {
      const proj = projectionRef.current;
      if (!proj) return null;
      return proj.worldToScreen(planeUVToWorld(sessionRef.current.plane, u, v));
    },
    []
  );

  // Smart snapping engine
  const resolveSnappedUV = useCallback(
    (
      px: number,
      py: number,
      rawUV: [number, number],
      currentDraft: ActiveDraft | null
    ): SnapResult => {
      const curSession = sessionRef.current;
      const proj = projectionRef.current;
      const plane = curSession.plane;

      const toScreen = (u: number, v: number): [number, number] | null =>
        proj ? proj.worldToScreen(planeUVToWorld(plane, u, v)) : null;

      // 1. Close-loop snap for active polyline or spline with >= 3 vertices
      if (
        currentDraft &&
        (currentDraft.kind === 'line' || currentDraft.kind === 'spline') &&
        currentDraft.points.length >= 3
      ) {
        const p0 = currentDraft.points[0];
        const sp0 = toScreen(p0[0], p0[1]);
        if (sp0 && Math.hypot(px - sp0[0], py - sp0[1]) <= CLOSE_LOOP_PX) {
          return {
            uv: [p0[0], p0[1]],
            kind: 'close-loop',
            label: currentDraft.kind === 'spline' ? 'Close Spline' : 'Close Loop',
            guides: [],
          };
        }
      }

      // 2. Existing vertex / corner / center snap within 10px
      const snapCandidates = collectSnapPoints(curSession.shapes, currentDraft);
      let bestDist = VERTEX_SNAP_PX;
      let bestCand: { uv: [number, number]; label: string } | null = null;
      for (const cand of snapCandidates) {
        const sp = toScreen(cand.uv[0], cand.uv[1]);
        if (!sp) continue;
        const d = Math.hypot(px - sp[0], py - sp[1]);
        if (d < bestDist) {
          bestDist = d;
          bestCand = cand;
        }
      }
      if (bestCand) {
        return {
          uv: [cleanFloat(bestCand.uv[0]), cleanFloat(bestCand.uv[1])],
          kind: 'vertex',
          label: bestCand.label,
          guides: [],
        };
      }

      // 3. Origin (0, 0) snap within 11px
      const originScreen = toScreen(0, 0);
      if (
        originScreen &&
        Math.hypot(px - originScreen[0], py - originScreen[1]) <= ORIGIN_SNAP_PX
      ) {
        return {
          uv: [0, 0],
          kind: 'origin',
          label: 'Origin (0, 0)',
          guides: [],
        };
      }

      // 4. H / V inference guides (for Line tool from last vertex + closing alignment with P0)
      let u = rawUV[0];
      let v = rawUV[1];
      const guides: InferenceGuide[] = [];
      let lockedH = false;
      let lockedV = false;

      if (
        currentDraft &&
        currentDraft.kind === 'line' &&
        currentDraft.points.length >= 1
      ) {
        const last = currentDraft.points[currentDraft.points.length - 1];
        const du = u - last[0];
        const dv = v - last[1];
        const dist = Math.hypot(du, dv);
        if (dist > 0.4) {
          const deg = Math.abs((Math.atan2(dv, du) * 180) / Math.PI);
          if (deg <= INFERENCE_DEG || deg >= 180 - INFERENCE_DEG) {
            v = last[1];
            lockedH = true;
            guides.push({ kind: 'H', anchor: last });
          } else if (Math.abs(deg - 90) <= INFERENCE_DEG) {
            u = last[0];
            lockedV = true;
            guides.push({ kind: 'V', anchor: last });
          }
        }

        // Secondary alignment guide to starting point P0 (helps draw crisp closed rectangles!)
        if (currentDraft.points.length >= 2) {
          const p0 = currentDraft.points[0];
          const p0Screen = toScreen(p0[0], p0[1]);
          const curScreen = toScreen(u, v);
          if (p0Screen && curScreen) {
            const p0uScreen = toScreen(p0[0], v);
            const p0vScreen = toScreen(u, p0[1]);
            if (
              !lockedV &&
              p0uScreen &&
              Math.hypot(curScreen[0] - p0uScreen[0], curScreen[1] - p0uScreen[1]) <= 7
            ) {
              u = p0[0];
              lockedV = true;
              guides.push({ kind: 'V', anchor: p0 });
            }
            if (
              !lockedH &&
              p0vScreen &&
              Math.hypot(curScreen[0] - p0vScreen[0], curScreen[1] - p0vScreen[1]) <= 7
            ) {
              v = p0[1];
              lockedH = true;
              guides.push({ kind: 'H', anchor: p0 });
            }
          }
        }
      }

      // 5. Grid Snap on free axes
      const step = curSession.gridSnapMm;
      if (step > 0) {
        if (!lockedV) u = Math.round(u / step) * step;
        if (!lockedH) v = Math.round(v / step) * step;
      }

      u = cleanFloat(u);
      v = cleanFloat(v);

      return {
        uv: [u, v],
        kind: guides.length > 0 ? 'inference' : step > 0 ? 'grid' : 'none',
        guides,
      };
    },
    []
  );

  // Helper to commit a new completed shape into session
  const commitShape = useCallback((shape: SketchShape) => {
    const cur = sessionRef.current;
    addedBatchesRef.current = [...addedBatchesRef.current.slice(-59), [shape.id]];
    onChangeSessionRef.current({
      ...cur,
      shapes: [...cur.shapes, shape],
    });
    setSelectedShapeId(shape.id);
    setSecondaryShapeId(null);
    setDraft(null);
  }, []);

  // Commit multiple generated shapes (e.g., linear/circular pattern copies) as one atomic Undo batch
  const commitShapesBatch = useCallback((newShapes: SketchShape[]) => {
    if (newShapes.length === 0) return;
    const cur = sessionRef.current;
    addedBatchesRef.current = [
      ...addedBatchesRef.current.slice(-59),
      newShapes.map((s) => s.id),
    ];
    onChangeSessionRef.current({
      ...cur,
      shapes: [...cur.shapes, ...newShapes],
    });
    setDraft(null);
  }, []);

  const applyConstraintsAndSolve = useCallback(
    (nextConstraints: SketchConstraint[], shapesOverride?: SketchShape[]) => {
      const cur = sessionRef.current;
      const baseShapes = shapesOverride ?? cur.shapes;
      const pruned = pruneConstraintsForShapes(nextConstraints, baseShapes);
      const solved = solveSketchConstraints(baseShapes, pruned);
      setConstraints(pruned);
      onChangeSessionRef.current({
        ...cur,
        shapes: solved.shapes,
      });
    },
    []
  );

  const updateShapeById = useCallback(
    (id: string, updater: (prev: SketchShape) => SketchShape) => {
      const cur = sessionRef.current;
      const prevShape = cur.shapes.find((s) => s.id === id);
      const nextShapes = cur.shapes.map((s) => (s.id === id ? updater(s) : s));
      const nextShape = nextShapes.find((s) => s.id === id);

      const activeConstraints = pruneConstraintsForShapes(
        constraintsRef.current,
        nextShapes
      );

      if (activeConstraints.length === 0) {
        onChangeSessionRef.current({
          ...cur,
          shapes: nextShapes,
        });
        return;
      }

      // Sync dimensional constraints on the edited shape so manual dimension edits drive the solver
      const syncedConstraints = activeConstraints.map((c): SketchConstraint => {
        if (!prevShape || !nextShape) return c;
        if (c.kind === 'radius' && c.shapeId === id) {
          if (nextShape.kind === 'circle' && prevShape.kind === 'circle' && prevShape.r !== nextShape.r) {
            return { ...c, valueMm: nextShape.r };
          }
          if (nextShape.kind === 'polygon' && prevShape.kind === 'polygon' && prevShape.r !== nextShape.r) {
            return { ...c, valueMm: nextShape.r };
          }
        }
        if (c.kind === 'distance' && c.shapeId === id) {
          if (nextShape.kind === 'rect' && prevShape.kind === 'rect') {
            if (c.axis === 'h' && prevShape.h !== nextShape.h) {
              return { ...c, valueMm: nextShape.h };
            }
            if ((c.axis === 'w' || c.axis === undefined) && prevShape.w !== nextShape.w) {
              return { ...c, valueMm: nextShape.w };
            }
          } else if (nextShape.kind === 'slot' && prevShape.kind === 'slot') {
            if (c.axis === 'h' && prevShape.width !== nextShape.width) {
              return { ...c, valueMm: nextShape.width };
            }
            if ((c.axis === 'w' || c.axis === undefined) && prevShape.length !== nextShape.length) {
              return { ...c, valueMm: nextShape.length };
            }
          } else if (nextShape.kind === 'circle' && prevShape.kind === 'circle') {
            if (prevShape.r !== nextShape.r) {
              return { ...c, valueMm: nextShape.r * 2 };
            }
          } else if (nextShape.kind === 'polygon' && prevShape.kind === 'polygon') {
            if (prevShape.r !== nextShape.r) {
              return { ...c, valueMm: nextShape.r * 2 };
            }
          }
        }
        return c;
      });

      const solved = solveSketchConstraints(nextShapes, syncedConstraints);
      setConstraints(syncedConstraints);
      onChangeSessionRef.current({
        ...cur,
        shapes: solved.shapes,
      });
    },
    []
  );

  const deleteShapeById = useCallback((id: string) => {
    const cur = sessionRef.current;
    const remaining = cur.shapes.filter((s) => s.id !== id);
    onChangeSessionRef.current({
      ...cur,
      shapes: remaining,
    });
    setConstraints((prev) => pruneConstraintsForShapes(prev, remaining));
    setSelectedShapeId((prev) => (prev === id ? null : prev));
    setSecondaryShapeId((prev) => (prev === id ? null : prev));
  }, []);

  const handleUndo = useCallback(() => {
    const curDraft = draftRef.current;
    if (curDraft) {
      if (
        (curDraft.kind === 'line' || curDraft.kind === 'spline') &&
        curDraft.points.length > 1
      ) {
        setDraft({
          kind: curDraft.kind,
          points: curDraft.points.slice(0, -1),
        });
      } else if (curDraft.kind === 'arc' && curDraft.end) {
        setDraft({
          kind: 'arc',
          start: curDraft.start,
        });
      } else {
        setDraft(null);
      }
      return;
    }
    const cur = sessionRef.current;
    if (cur.shapes.length > 0) {
      // Pop the latest non-empty added batch so patterning undoes atomically in 1 click
      let removedIds: Set<string> | null = null;
      while (addedBatchesRef.current.length > 0) {
        const batch = addedBatchesRef.current.pop()!;
        const batchSet = new Set(batch);
        if (cur.shapes.some((s) => batchSet.has(s.id))) {
          removedIds = batchSet;
          break;
        }
      }

      if (removedIds) {
        const remaining = cur.shapes.filter((s) => !removedIds!.has(s.id));
        onChangeSessionRef.current({
          ...cur,
          shapes: remaining,
        });
        setConstraints((prev) => pruneConstraintsForShapes(prev, remaining));
        setSelectedShapeId((prev) => (prev && removedIds!.has(prev) ? null : prev));
        setSecondaryShapeId((prev) => (prev && removedIds!.has(prev) ? null : prev));
      } else {
        const removed = cur.shapes[cur.shapes.length - 1];
        const remaining = cur.shapes.slice(0, -1);
        onChangeSessionRef.current({
          ...cur,
          shapes: remaining,
        });
        setConstraints((prev) => pruneConstraintsForShapes(prev, remaining));
        setSelectedShapeId((prev) => (prev === removed.id ? null : prev));
        setSecondaryShapeId((prev) => (prev === removed.id ? null : prev));
      }
    }
  }, []);

  const handleClear = useCallback(() => {
    setDraft(null);
    setSelectedShapeId(null);
    setSecondaryShapeId(null);
    setPatternMode(null);
    setConstraints([]);
    addedBatchesRef.current = [];
    const cur = sessionRef.current;
    if (cur.shapes.length > 0) {
      onChangeSessionRef.current({ ...cur, shapes: [] });
    }
  }, []);

  const setTool = useCallback((tool: SketchTool) => {
    const cur = sessionRef.current;
    if (cur.tool !== tool) {
      onChangeSessionRef.current({ ...cur, tool });
    }
  }, []);

  const cycleGridSnap = useCallback(() => {
    const cur = sessionRef.current;
    const idx = SNAP_STEPS.indexOf(
      cur.gridSnapMm as (typeof SNAP_STEPS)[number]
    );
    const nextSnap = SNAP_STEPS[(idx + 1) % SNAP_STEPS.length];
    onChangeSessionRef.current({ ...cur, gridSnapMm: nextSnap });
  }, []);

  // Capture-phase pointer handling on viewport pane:
  // Left-click draws on the 2D sketch plane, while Right-click / Middle-click / Wheel
  // pass directly through to Three.js OrbitControls!
  useEffect(() => {
    if (!session.active) return;
    const overlayEl = rootRef.current;
    const hostEl = overlayEl?.parentElement;
    if (!overlayEl || !hostEl) return;

    let modifiedCanvas: HTMLCanvasElement | null = null;
    let prevCanvasCursor = '';

    const getLocalPx = (clientX: number, clientY: number): [number, number] => {
      const rect = overlayEl.getBoundingClientRect();
      return [clientX - rect.left, clientY - rect.top];
    };

    const handlePointerMove = (e: PointerEvent) => {
      setShiftHeld(e.shiftKey);

      // Update crosshair cursor cleanly on the main WebGL canvas
      if (
        e.target instanceof HTMLCanvasElement &&
        e.target.clientWidth >= 160
      ) {
        if (modifiedCanvas !== e.target) {
          if (modifiedCanvas) modifiedCanvas.style.cursor = prevCanvasCursor;
          modifiedCanvas = e.target;
          prevCanvasCursor = e.target.style.cursor;
        }
        e.target.style.cursor =
          e.altKey || (e.buttons & 6) !== 0
            ? 'grabbing'
            : calibStateRef.current && calibStateRef.current.step !== 'input'
              ? 'crosshair'
              : sessionRef.current.tool === 'select'
                ? 'default'
                : 'crosshair';
      }

      // Let OrbitControls right-drag / middle-drag / Alt-orbit run unimpeded
      if ((e.buttons & 6) !== 0 || e.altKey) {
        return;
      }

      if (isInteractiveUiTarget(e.target)) {
        setCursorSnap(null);
        setCursorScreen(null);
        return;
      }

      const proj = projectionRef.current;
      if (!proj) return;

      // Prevent background 3D face hover flicker while drawing
      e.stopPropagation();

      const [px, py] = getLocalPx(e.clientX, e.clientY);
      const rawUV = proj.screenToPlaneUV(px, py, sessionRef.current.plane);
      if (!rawUV) {
        setCursorSnap(null);
        setCursorScreen(null);
        return;
      }

      if (calibStateRef.current && calibStateRef.current.step !== 'input') {
        setCursorSnap({
          uv: [cleanFloat(rawUV[0]), cleanFloat(rawUV[1])],
          kind: 'none',
          guides: [],
        });
        setCursorScreen([px, py]);
        return;
      }

      const snap = resolveSnappedUV(px, py, rawUV, draftRef.current);
      setCursorSnap(snap);
      const snappedScreen = proj.worldToScreen(
        planeUVToWorld(sessionRef.current.plane, snap.uv[0], snap.uv[1])
      );
      setCursorScreen(snappedScreen ?? [px, py]);

      // Hover hit-testing in Select mode
      if (sessionRef.current.tool === 'select') {
        const p0 = proj.worldToScreen(
          planeUVToWorld(sessionRef.current.plane, 0, 0)
        );
        const p1 = proj.worldToScreen(
          planeUVToWorld(sessionRef.current.plane, 10, 0)
        );
        const pxPerMm =
          p0 && p1 ? Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) / 10 : 4;
        const hit = hitTestShapesUV(
          rawUV[0],
          rawUV[1],
          sessionRef.current.shapes,
          Math.max(1.5, 8 / Math.max(pxPerMm, 0.5))
        );
        const nextHover = hit?.id ?? null;
        setHoveredShapeId((prev) => (prev === nextHover ? prev : nextHover));
      } else {
        setHoveredShapeId((prev) => (prev === null ? prev : null));
      }
    };

    const handlePointerDown = (e: PointerEvent) => {
      // ONLY capture left-button clicks not on UI; pass right/middle/Alt through to OrbitControls!
      if (e.button !== 0 || e.altKey || isInteractiveUiTarget(e.target)) {
        return;
      }

      const proj = projectionRef.current;
      if (!proj) return;

      e.stopPropagation();
      e.preventDefault();

      const [px, py] = getLocalPx(e.clientX, e.clientY);
      const rawUV = proj.screenToPlaneUV(px, py, sessionRef.current.plane);
      if (!rawUV) return;

      const curSession = sessionRef.current;
      const curDraft = draftRef.current;

      // Reference image 2-point scale calibration intercept
      const curCalib = calibStateRef.current;
      if (curCalib && curCalib.step !== 'input') {
        const pt: [number, number] = [cleanFloat(rawUV[0]), cleanFloat(rawUV[1])];
        if (curCalib.step === 'p1') {
          setCalibState({ step: 'p2', p1: pt });
        } else if (curCalib.step === 'p2') {
          const measuredMm = Math.hypot(
            pt[0] - curCalib.p1[0],
            pt[1] - curCalib.p1[1]
          );
          if (measuredMm >= 0.05) {
            setCalibState({
              step: 'input',
              p1: curCalib.p1,
              p2: pt,
              measuredMm,
            });
            setCalibInputText(formatDim(measuredMm));
          }
        }
        return;
      }

      // Select tool: click shape to inspect/edit dimensions; Shift-click to multi-select 2 shapes
      if (curSession.tool === 'select') {
        const p0 = proj.worldToScreen(planeUVToWorld(curSession.plane, 0, 0));
        const p1 = proj.worldToScreen(planeUVToWorld(curSession.plane, 10, 0));
        const pxPerMm =
          p0 && p1 ? Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) / 10 : 4;
        const hit = hitTestShapesUV(
          rawUV[0],
          rawUV[1],
          curSession.shapes,
          Math.max(1.5, 8 / Math.max(pxPerMm, 0.5))
        );
        if (e.shiftKey && hit) {
          if (selectedShapeIdRef.current && selectedShapeIdRef.current !== hit.id) {
            setSecondaryShapeId((prev) => (prev === hit.id ? null : hit.id));
          } else if (!selectedShapeIdRef.current) {
            setSelectedShapeId(hit.id);
          }
        } else {
          setSelectedShapeId(hit?.id ?? null);
          setSecondaryShapeId(null);
        }
        return;
      }

      const snap = resolveSnappedUV(px, py, rawUV, curDraft);
      setCursorSnap(snap);

      // 1. Line / Polyline Tool
      if (curSession.tool === 'line') {
        const now = performance.now();
        const prevClick = lastLineClickRef.current;
        if (
          curDraft &&
          curDraft.kind === 'line' &&
          prevClick &&
          now - prevClick.time < 320 &&
          Math.hypot(px - prevClick.screen[0], py - prevClick.screen[1]) <= 6
        ) {
          // Second click of a double-click: let dblclick close the loop cleanly without adding a micro-vertex
          return;
        }
        lastLineClickRef.current = { time: now, screen: [px, py] };

        if (!curDraft || curDraft.kind !== 'line') {
          setDraft({ kind: 'line', points: [snap.uv] });
          return;
        }

        // Clicking close-loop ring closes the polygon cleanly
        if (snap.kind === 'close-loop' && curDraft.points.length >= 3) {
          commitShape({
            id: nextShapeId('poly'),
            kind: 'polyline',
            points: curDraft.points,
            closed: true,
          });
          return;
        }

        // Ignore duplicate consecutive click on exact same point
        const last = curDraft.points[curDraft.points.length - 1];
        if (Math.hypot(snap.uv[0] - last[0], snap.uv[1] - last[1]) < 0.25) {
          return;
        }

        setDraft({
          kind: 'line',
          points: [...curDraft.points, snap.uv],
        });
        return;
      }

      // 2. Rectangle Tool
      if (curSession.tool === 'rect') {
        if (!curDraft || curDraft.kind !== 'rect') {
          setDraft({
            kind: 'rect',
            anchor: snap.uv,
            downScreen: [px, py],
            startedOnCurrentDown: true,
          });
          return;
        }
        const rect = computeRectFromDrag(
          curDraft.anchor,
          snap.uv,
          e.shiftKey || shiftHeldRef.current
        );
        if (rect.w >= 0.5 && rect.h >= 0.5) {
          commitShape({
            id: nextShapeId('rect'),
            kind: 'rect',
            cx: rect.cx,
            cy: rect.cy,
            w: rect.w,
            h: rect.h,
          });
        } else {
          setDraft(null);
        }
        return;
      }

      // 3. Circle Tool
      if (curSession.tool === 'circle') {
        if (!curDraft || curDraft.kind !== 'circle') {
          setDraft({
            kind: 'circle',
            center: snap.uv,
            downScreen: [px, py],
            startedOnCurrentDown: true,
          });
          return;
        }
        const r = cleanFloat(
          Math.hypot(
            snap.uv[0] - curDraft.center[0],
            snap.uv[1] - curDraft.center[1]
          )
        );
        if (r >= 0.25) {
          commitShape({
            id: nextShapeId('circle'),
            kind: 'circle',
            cx: curDraft.center[0],
            cy: curDraft.center[1],
            r,
          });
        } else {
          setDraft(null);
        }
        return;
      }

      // 4. Slot Tool
      if (curSession.tool === 'slot') {
        if (!curDraft || curDraft.kind !== 'slot') {
          setDraft({
            kind: 'slot',
            center: snap.uv,
            downScreen: [px, py],
            startedOnCurrentDown: true,
          });
          return;
        }
        const dist = Math.hypot(
          snap.uv[0] - curDraft.center[0],
          snap.uv[1] - curDraft.center[1]
        );
        if (dist >= 1.5) {
          const { length, width } = computeSlotFromDrag(
            curDraft.center,
            snap.uv,
            curSession.gridSnapMm
          );
          commitShape({
            id: nextShapeId('slot'),
            kind: 'slot',
            cx: curDraft.center[0],
            cy: curDraft.center[1],
            length,
            width,
          });
        } else {
          setDraft(null);
        }
        return;
      }

      // 5. Regular Polygon Tool (click center -> drag/click radius)
      if (curSession.tool === 'polygon') {
        if (!curDraft || curDraft.kind !== 'polygon') {
          setDraft({
            kind: 'polygon',
            center: snap.uv,
            sides: polygonSidesRef.current,
            downScreen: [px, py],
            startedOnCurrentDown: true,
          });
          return;
        }
        const r = cleanFloat(
          Math.hypot(
            snap.uv[0] - curDraft.center[0],
            snap.uv[1] - curDraft.center[1]
          )
        );
        if (r >= 0.25) {
          commitShape({
            id: nextShapeId('polyN'),
            kind: 'polygon',
            cx: curDraft.center[0],
            cy: curDraft.center[1],
            r,
            sides: curDraft.sides,
          });
        } else {
          setDraft(null);
        }
        return;
      }

      // 6. Smooth Spline Tool (click control points, close on start ring or Enter/dblclick)
      if (curSession.tool === 'spline') {
        const now = performance.now();
        const prevClick = lastLineClickRef.current;
        if (
          curDraft &&
          curDraft.kind === 'spline' &&
          prevClick &&
          now - prevClick.time < 320 &&
          Math.hypot(px - prevClick.screen[0], py - prevClick.screen[1]) <= 6
        ) {
          return;
        }
        lastLineClickRef.current = { time: now, screen: [px, py] };

        if (!curDraft || curDraft.kind !== 'spline') {
          setDraft({ kind: 'spline', points: [snap.uv] });
          return;
        }

        if (snap.kind === 'close-loop' && curDraft.points.length >= 3) {
          commitShape({
            id: nextShapeId('spline'),
            kind: 'spline',
            points: curDraft.points,
            closed: true,
          });
          return;
        }

        const last = curDraft.points[curDraft.points.length - 1];
        if (Math.hypot(snap.uv[0] - last[0], snap.uv[1] - last[1]) < 0.25) {
          return;
        }

        setDraft({
          kind: 'spline',
          points: [...curDraft.points, snap.uv],
        });
        return;
      }

      // 7. 3-Point Arc Tool (click Start -> click End -> click Midpoint bulge)
      if (curSession.tool === 'arc') {
        if (!curDraft || curDraft.kind !== 'arc') {
          setDraft({ kind: 'arc', start: snap.uv });
          return;
        }
        if (!curDraft.end) {
          if (
            Math.hypot(
              snap.uv[0] - curDraft.start[0],
              snap.uv[1] - curDraft.start[1]
            ) >= 0.25
          ) {
            setDraft({ kind: 'arc', start: curDraft.start, end: snap.uv });
          }
          return;
        }
        commitShape({
          id: nextShapeId('arc'),
          kind: 'arc',
          start: curDraft.start,
          mid: snap.uv,
          end: curDraft.end,
        });
      }
    };

    const handlePointerUp = (e: PointerEvent) => {
      if (e.button !== 0 || e.altKey || isInteractiveUiTarget(e.target)) return;
      const curDraft = draftRef.current;
      const proj = projectionRef.current;
      if (
        !curDraft ||
        !proj ||
        curDraft.kind === 'line' ||
        curDraft.kind === 'spline' ||
        curDraft.kind === 'arc'
      ) {
        return;
      }

      // Support Figma-style click-drag-release when pointer moved > 10px,
      // while preserving Onshape-style click-move-click when pointer stayed still!
      if (!curDraft.startedOnCurrentDown) return;

      const [px, py] = getLocalPx(e.clientX, e.clientY);
      const dragPx = Math.hypot(
        px - curDraft.downScreen[0],
        py - curDraft.downScreen[1]
      );

      if (dragPx < DRAG_COMMIT_PX) {
        // Stay in 2-click placement mode
        setDraft({ ...curDraft, startedOnCurrentDown: false });
        return;
      }

      e.stopPropagation();
      const rawUV = proj.screenToPlaneUV(px, py, sessionRef.current.plane);
      if (!rawUV) return;
      const snap = resolveSnappedUV(px, py, rawUV, curDraft);

      if (curDraft.kind === 'rect') {
        const rect = computeRectFromDrag(
          curDraft.anchor,
          snap.uv,
          e.shiftKey || shiftHeldRef.current
        );
        if (rect.w >= 0.5 && rect.h >= 0.5) {
          commitShape({
            id: nextShapeId('rect'),
            kind: 'rect',
            cx: rect.cx,
            cy: rect.cy,
            w: rect.w,
            h: rect.h,
          });
        } else {
          setDraft(null);
        }
      } else if (curDraft.kind === 'circle') {
        const r = cleanFloat(
          Math.hypot(
            snap.uv[0] - curDraft.center[0],
            snap.uv[1] - curDraft.center[1]
          )
        );
        if (r >= 0.25) {
          commitShape({
            id: nextShapeId('circle'),
            kind: 'circle',
            cx: curDraft.center[0],
            cy: curDraft.center[1],
            r,
          });
        } else {
          setDraft(null);
        }
      } else if (curDraft.kind === 'slot') {
        const { length, width } = computeSlotFromDrag(
          curDraft.center,
          snap.uv,
          sessionRef.current.gridSnapMm
        );
        if (length >= 2 && width >= 1) {
          commitShape({
            id: nextShapeId('slot'),
            kind: 'slot',
            cx: curDraft.center[0],
            cy: curDraft.center[1],
            length,
            width,
          });
        } else {
          setDraft(null);
        }
      } else if (curDraft.kind === 'polygon') {
        const r = cleanFloat(
          Math.hypot(
            snap.uv[0] - curDraft.center[0],
            snap.uv[1] - curDraft.center[1]
          )
        );
        if (r >= 0.25) {
          commitShape({
            id: nextShapeId('polyN'),
            kind: 'polygon',
            cx: curDraft.center[0],
            cy: curDraft.center[1],
            r,
            sides: curDraft.sides,
          });
        } else {
          setDraft(null);
        }
      }
    };

    const handleDblClick = (e: MouseEvent) => {
      if (isInteractiveUiTarget(e.target)) return;
      const curDraft = draftRef.current;
      if (curDraft && curDraft.kind === 'line' && curDraft.points.length >= 3) {
        e.stopPropagation();
        e.preventDefault();
        commitShape({
          id: nextShapeId('poly'),
          kind: 'polyline',
          points: curDraft.points,
          closed: true,
        });
      } else if (
        curDraft &&
        curDraft.kind === 'spline' &&
        curDraft.points.length >= 3
      ) {
        e.stopPropagation();
        e.preventDefault();
        commitShape({
          id: nextShapeId('spline'),
          kind: 'spline',
          points: curDraft.points,
          closed: true,
        });
      }
    };

    const handlePointerLeave = () => {
      setCursorSnap(null);
      setCursorScreen(null);
    };

    hostEl.addEventListener('pointermove', handlePointerMove, true);
    hostEl.addEventListener('pointerdown', handlePointerDown, true);
    hostEl.addEventListener('pointerup', handlePointerUp, true);
    hostEl.addEventListener('dblclick', handleDblClick, true);
    hostEl.addEventListener('pointerleave', handlePointerLeave);

    return () => {
      hostEl.removeEventListener('pointermove', handlePointerMove, true);
      hostEl.removeEventListener('pointerdown', handlePointerDown, true);
      hostEl.removeEventListener('pointerup', handlePointerUp, true);
      hostEl.removeEventListener('dblclick', handleDblClick, true);
      hostEl.removeEventListener('pointerleave', handlePointerLeave);
      if (modifiedCanvas) {
        modifiedCanvas.style.cursor = prevCanvasCursor;
      }
    };
  }, [session.active, resolveSnappedUV, commitShape]);

  // Keyboard shortcuts (L, R, C, O, V, Backspace/Delete, Enter, Esc)
  const validShapes = useMemo(
    () => getValidSketchShapes(session.shapes),
    [session.shapes]
  );

  // Live constraint solver telemetry (DOF, status, violated constraint IDs)
  const solveResult = useMemo(
    () => solveSketchConstraints(session.shapes, constraints),
    [session.shapes, constraints]
  );

  const selectedShape = useMemo(
    () => session.shapes.find((s) => s.id === selectedShapeId) ?? null,
    [session.shapes, selectedShapeId]
  );

  const activeTargetShape = useMemo(
    () =>
      selectedShape ??
      (session.shapes.length > 0
        ? session.shapes[session.shapes.length - 1]
        : null),
    [selectedShape, session.shapes]
  );

  const pairTargetShapes = useMemo<[SketchShape, SketchShape] | null>(() => {
    if (session.shapes.length < 2) return null;
    if (selectedShapeId && secondaryShapeId && selectedShapeId !== secondaryShapeId) {
      const a = session.shapes.find((s) => s.id === selectedShapeId);
      const b = session.shapes.find((s) => s.id === secondaryShapeId);
      if (a && b) return [a, b];
    }
    if (selectedShapeId) {
      const sel = session.shapes.find((s) => s.id === selectedShapeId);
      const other = [...session.shapes]
        .reverse()
        .find((s) => s.id !== selectedShapeId);
      if (sel && other) return [other, sel];
    }
    return [
      session.shapes[session.shapes.length - 2],
      session.shapes[session.shapes.length - 1],
    ];
  }, [session.shapes, selectedShapeId, secondaryShapeId]);

  const canInset2mm = useMemo(
    () =>
      activeTargetShape
        ? offsetSketchShape(activeTargetShape, -2) !== null
        : false,
    [activeTargetShape]
  );

  const handleToggleFixOrigin = useCallback(() => {
    if (!activeTargetShape) return;
    const cur = constraintsRef.current;
    const exists = cur.some(
      (c) => c.kind === 'fix_origin' && c.shapeId === activeTargetShape.id
    );
    const next = exists
      ? cur.filter(
          (c) => !(c.kind === 'fix_origin' && c.shapeId === activeTargetShape.id)
        )
      : [
          ...cur,
          {
            id: nextConstraintId('fix'),
            kind: 'fix_origin' as const,
            shapeId: activeTargetShape.id,
          },
        ];
    applyConstraintsAndSolve(next);
  }, [activeTargetShape, applyConstraintsAndSolve]);

  const handleToggleLockSize = useCallback(() => {
    if (!activeTargetShape) return;
    const cur = constraintsRef.current;
    const hasSizeLock = cur.some(
      (c) =>
        (c.kind === 'radius' || c.kind === 'distance') &&
        c.shapeId === activeTargetShape.id
    );
    if (hasSizeLock) {
      const next = cur.filter(
        (c) =>
          !(
            (c.kind === 'radius' || c.kind === 'distance') &&
            c.shapeId === activeTargetShape.id
          )
      );
      applyConstraintsAndSolve(next);
      return;
    }

    const added: SketchConstraint[] = [];
    if (activeTargetShape.kind === 'circle' || activeTargetShape.kind === 'polygon') {
      added.push({
        id: nextConstraintId('rad'),
        kind: 'radius',
        shapeId: activeTargetShape.id,
        valueMm: activeTargetShape.r,
      });
    } else if (activeTargetShape.kind === 'rect') {
      added.push(
        {
          id: nextConstraintId('dw'),
          kind: 'distance',
          shapeId: activeTargetShape.id,
          axis: 'w',
          valueMm: activeTargetShape.w,
        },
        {
          id: nextConstraintId('dh'),
          kind: 'distance',
          shapeId: activeTargetShape.id,
          axis: 'h',
          valueMm: activeTargetShape.h,
        }
      );
    } else if (activeTargetShape.kind === 'slot') {
      added.push(
        {
          id: nextConstraintId('dl'),
          kind: 'distance',
          shapeId: activeTargetShape.id,
          axis: 'w',
          valueMm: activeTargetShape.length,
        },
        {
          id: nextConstraintId('dw'),
          kind: 'distance',
          shapeId: activeTargetShape.id,
          axis: 'h',
          valueMm: activeTargetShape.width,
        }
      );
    } else if (activeTargetShape.kind === 'polyline') {
      const pts = activeTargetShape.points;
      const n = pts.length;
      const candidateList = [...cur];
      for (let i = 0; i < n; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % n];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len < 0.1) continue;
        const cand: SketchConstraint = {
          id: nextConstraintId(`d${i}`),
          kind: 'distance',
          shapeId: activeTargetShape.id,
          segIndex: i,
          valueMm: len,
        };
        const trial = solveSketchConstraints(sessionRef.current.shapes, [
          ...candidateList,
          cand,
        ]);
        if (trial.status !== 'over-constrained') {
          candidateList.push(cand);
          added.push(cand);
        }
      }
    }

    if (added.length > 0) {
      applyConstraintsAndSolve([...cur, ...added]);
    }
  }, [activeTargetShape, applyConstraintsAndSolve]);

  const handleAutoSnapHV = useCallback(() => {
    if (!activeTargetShape || activeTargetShape.kind !== 'polyline') return;
    const pts = activeTargetShape.points;
    const n = pts.length;
    if (n < 2) return;

    const cur = constraintsRef.current;
    const next = [...cur];
    const angleTolDeg = 18;

    for (let i = 0; i < n; i++) {
      const alreadyHV = next.some(
        (c) =>
          (c.kind === 'horizontal' || c.kind === 'vertical') &&
          c.shapeId === activeTargetShape.id &&
          c.segIndex === i
      );
      if (alreadyHV) continue;

      const a = pts[i];
      const b = pts[(i + 1) % n];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      if (Math.hypot(dx, dy) < 0.1) continue;

      const deg = Math.abs((Math.atan2(dy, dx) * 180) / Math.PI);
      let cand: SketchConstraint | null = null;
      if (deg <= angleTolDeg || deg >= 180 - angleTolDeg) {
        cand = {
          id: nextConstraintId(`h${i}`),
          kind: 'horizontal',
          shapeId: activeTargetShape.id,
          segIndex: i,
        };
      } else if (Math.abs(deg - 90) <= angleTolDeg) {
        cand = {
          id: nextConstraintId(`v${i}`),
          kind: 'vertical',
          shapeId: activeTargetShape.id,
          segIndex: i,
        };
      }

      if (cand) {
        const trial = solveSketchConstraints(sessionRef.current.shapes, [
          ...next,
          cand,
        ]);
        if (trial.status !== 'over-constrained') {
          next.push(cand);
        }
      }
    }

    if (next.length !== cur.length) {
      applyConstraintsAndSolve(next);
    }
  }, [activeTargetShape, applyConstraintsAndSolve]);

  const handleToggleConcentric = useCallback(() => {
    if (!pairTargetShapes) return;
    const [a, b] = pairTargetShapes;
    const cur = constraintsRef.current;
    const matchesPair = (c: SketchConstraint) =>
      c.kind === 'concentric' &&
      ((c.shapeAId === a.id && c.shapeBId === b.id) ||
        (c.shapeAId === b.id && c.shapeBId === a.id));
    const next = cur.some(matchesPair)
      ? cur.filter((c) => !matchesPair(c))
      : [
          ...cur,
          {
            id: nextConstraintId('conc'),
            kind: 'concentric' as const,
            shapeAId: a.id,
            shapeBId: b.id,
          },
        ];
    applyConstraintsAndSolve(next);
  }, [pairTargetShapes, applyConstraintsAndSolve]);

  const handleToggleEqual = useCallback(() => {
    if (!pairTargetShapes) return;
    const [a, b] = pairTargetShapes;
    const cur = constraintsRef.current;
    const matchesPair = (c: SketchConstraint) =>
      c.kind === 'equal' &&
      c.segA === undefined &&
      c.segB === undefined &&
      ((c.shapeAId === a.id && c.shapeBId === b.id) ||
        (c.shapeAId === b.id && c.shapeBId === a.id));
    const next = cur.some(matchesPair)
      ? cur.filter((c) => !matchesPair(c))
      : [
          ...cur,
          {
            id: nextConstraintId('eq'),
            kind: 'equal' as const,
            shapeAId: a.id,
            shapeBId: b.id,
          },
        ];
    applyConstraintsAndSolve(next);
  }, [pairTargetShapes, applyConstraintsAndSolve]);

  const handleOffsetShape = useCallback(
    (deltaMm: number) => {
      if (!activeTargetShape) return;
      const offsetShape = offsetSketchShape(activeTargetShape, deltaMm);
      if (!offsetShape) return;
      commitShape(offsetShape);
    },
    [activeTargetShape, commitShape]
  );

  const handleMirrorShape = useCallback(
    (axis: 'U' | 'V') => {
      if (!activeTargetShape) return;
      const mirrored = mirrorSketchShape(activeTargetShape, axis);
      commitShape(mirrored);
    },
    [activeTargetShape, commitShape]
  );

  // Close pattern popover if no target shape remains
  useEffect(() => {
    if (!activeTargetShape && patternMode !== null) {
      setPatternMode(null);
    }
  }, [activeTargetShape, patternMode]);

  const patternPreviewShapes = useMemo<SketchShape[]>(() => {
    if (!patternMode || !activeTargetShape) return [];
    if (patternMode === 'linear') {
      return patternSketchLinear(activeTargetShape, {
        countX: linCountX,
        countY: linCountY,
        spacingX: linSpacingX,
        spacingY: linSpacingY,
        idPrefix: 'preview_lin',
      });
    }
    return patternSketchCircular(activeTargetShape, {
      count: circCount,
      centerU: circCenterU,
      centerV: circCenterV,
      totalAngleDeg: circAngleDeg,
      rotateCopies: circRotateCopies,
      idPrefix: 'preview_circ',
    });
  }, [
    patternMode,
    activeTargetShape,
    linCountX,
    linCountY,
    linSpacingX,
    linSpacingY,
    circCount,
    circCenterU,
    circCenterV,
    circAngleDeg,
    circRotateCopies,
  ]);

  const handleApplyLinearPattern = useCallback(() => {
    if (!activeTargetShape) return;
    const copies = patternSketchLinear(activeTargetShape, {
      countX: linCountX,
      countY: linCountY,
      spacingX: linSpacingX,
      spacingY: linSpacingY,
    });
    if (copies.length === 0) return;
    commitShapesBatch(copies);
    setPatternMode(null);
  }, [activeTargetShape, linCountX, linCountY, linSpacingX, linSpacingY, commitShapesBatch]);

  const handleApplyCircularPattern = useCallback(() => {
    if (!activeTargetShape) return;
    const copies = patternSketchCircular(activeTargetShape, {
      count: circCount,
      centerU: circCenterU,
      centerV: circCenterV,
      totalAngleDeg: circAngleDeg,
      rotateCopies: circRotateCopies,
    });
    if (copies.length === 0) return;
    commitShapesBatch(copies);
    setPatternMode(null);
  }, [
    activeTargetShape,
    circCount,
    circCenterU,
    circCenterV,
    circAngleDeg,
    circRotateCopies,
    commitShapesBatch,
  ]);

  const handleClearConstraints = useCallback(() => {
    setConstraints([]);
  }, []);

  const handleToggleConstruction = useCallback(() => {
    if (!activeTargetShape) return;
    updateShapeById(activeTargetShape.id, (prev) => ({
      ...prev,
      construction: !prev.construction,
    }));
  }, [activeTargetShape, updateShapeById]);

  const activeTargetShapeRef = useRef(activeTargetShape);
  activeTargetShapeRef.current = activeTargetShape;
  const handleToggleConstructionRef = useRef(handleToggleConstruction);
  handleToggleConstructionRef.current = handleToggleConstruction;

  const validShapeCountRef = useRef(validShapes.length);
  validShapeCountRef.current = validShapes.length;
  const finishOpRef = useRef(finishOp);
  finishOpRef.current = finishOp;
  const heightMmRef = useRef(heightMm);
  heightMmRef.current = heightMm;
  const selectedShapeIdRef = useRef(selectedShapeId);
  selectedShapeIdRef.current = selectedShapeId;

  useEffect(() => {
    if (!session.active) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Shift') setShiftHeld(true);
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      const activeEl = document.activeElement;
      const inEditable = isEditableElement(activeEl);

      if (e.key === 'Escape') {
        if (inEditable && activeEl instanceof HTMLElement) {
          activeEl.blur();
          if (editingDimShapeIdRef.current) {
            setEditingDimShapeId(null);
          }
          if (patternModeRef.current) {
            setPatternMode(null);
          }
          return;
        }
        e.preventDefault();
        if (patternModeRef.current) {
          setPatternMode(null);
        } else if (editingDimShapeIdRef.current) {
          setEditingDimShapeId(null);
        } else if (calibStateRef.current) {
          setCalibState(null);
        } else if (draftRef.current) {
          setDraft(null);
        } else {
          onCancelSketchRef.current();
        }
        return;
      }

      if (inEditable) return;

      const key = e.key.toLowerCase();
      if (key === 'l') {
        e.preventDefault();
        setTool('line');
      } else if (key === 'r') {
        e.preventDefault();
        setTool('rect');
      } else if (key === 'c') {
        e.preventDefault();
        setTool('circle');
      } else if (key === 'o') {
        e.preventDefault();
        setTool('slot');
      } else if (key === 'p') {
        e.preventDefault();
        setTool('polygon');
      } else if (key === 'b') {
        e.preventDefault();
        setTool('spline');
      } else if (key === 'a') {
        e.preventDefault();
        setTool('arc');
      } else if (key === 'v') {
        e.preventDefault();
        setTool('select');
      } else if (key === 'g') {
        e.preventDefault();
        cycleGridSnap();
      } else if (key === 'x') {
        if (activeTargetShapeRef.current) {
          e.preventDefault();
          handleToggleConstructionRef.current();
        }
      } else if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        if (draftRef.current) {
          handleUndo();
        } else if (selectedShapeIdRef.current) {
          deleteShapeById(selectedShapeIdRef.current);
        } else {
          handleUndo();
        }
      } else if (e.key === 'Enter') {
        const curDraft = draftRef.current;
        if (
          curDraft &&
          curDraft.kind === 'line' &&
          curDraft.points.length >= 3
        ) {
          e.preventDefault();
          commitShape({
            id: nextShapeId('poly'),
            kind: 'polyline',
            points: curDraft.points,
            closed: true,
          });
        } else if (
          curDraft &&
          curDraft.kind === 'spline' &&
          curDraft.points.length >= 3
        ) {
          e.preventDefault();
          commitShape({
            id: nextShapeId('spline'),
            kind: 'spline',
            points: curDraft.points,
            closed: true,
          });
        } else if (validShapeCountRef.current > 0) {
          e.preventDefault();
          const op = finishOpRef.current;
          if (op === 'revolve') {
            onFinishSketchRef.current(op, heightMmRef.current, {
              revolveAngleDeg: revolveAngleDegRef.current,
            });
          } else {
            onFinishSketchRef.current(op, heightMmRef.current);
          }
        }
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Shift') setShiftHeld(false);
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, [session.active, setTool, cycleGridSnap, handleUndo, deleteShapeById, commitShape]);

  if (!session.active) return null;

  const rawSize = projection?.getSize() ?? { width: 1200, height: 800 };
  const viewportSize = {
    width: Math.max(1, rawSize.width),
    height: Math.max(1, rawSize.height),
  };
  const originPx = projectUV(0, 0);
  const uRefPx = projectUV(10, 0);
  const pxPerMm =
    originPx && uRefPx
      ? Math.max(0.2, Math.hypot(uRefPx[0] - originPx[0], uRefPx[1] - originPx[1]) / 10)
      : 4;

  // Adaptive local plane grid spacing (target ~45-90px between grid lines)
  const rawStep = 55 / pxPerMm;
  const gridStepMm =
    rawStep <= 3 ? 2 : rawStep <= 7 ? 5 : rawStep <= 15 ? 10 : rawStep <= 35 ? 20 : 50;
  const gridHalfCount = 5;
  const gridExtentMm = gridStepMm * gridHalfCount;

  // Build projected grid lines
  const gridLines: Array<{ x1: number; y1: number; x2: number; y2: number; key: string }> = [];
  for (let i = -gridHalfCount; i <= gridHalfCount; i++) {
    if (i === 0) continue;
    const d = i * gridStepMm;
    const hA = projectUV(-gridExtentMm, d);
    const hB = projectUV(gridExtentMm, d);
    if (hA && hB) {
      gridLines.push({ x1: hA[0], y1: hA[1], x2: hB[0], y2: hB[1], key: `gh_${i}` });
    }
    const vA = projectUV(d, -gridExtentMm);
    const vB = projectUV(d, gridExtentMm);
    if (vA && vB) {
      gridLines.push({ x1: vA[0], y1: vA[1], x2: vB[0], y2: vB[1], key: `gv_${i}` });
    }
  }

  const uAxisNeg = projectUV(-gridExtentMm, 0);
  const uAxisPos = projectUV(gridExtentMm, 0);
  const vAxisNeg = projectUV(0, -gridExtentMm);
  const vAxisPos = projectUV(0, gridExtentMm);

  // Build live draft preview & cursor badge
  let draftBadgeText: string | null = null;
  let draftBadgePos: [number, number] | null = cursorScreen;
  let draftPreviewPath: string | null = null;
  let draftPreviewOpen = false;
  let draftPolyPts: [number, number][] = [];
  let draftLineLastPx: [number, number] | null = null;
  let draftCenterPx: [number, number] | null = null;
  let draftCloseRingPx: [number, number] | null = null;
  let draftArcStartPx: [number, number] | null = null;
  let draftArcEndPx: [number, number] | null = null;

  if (calibState && calibState.step !== 'input' && cursorSnap) {
    if (calibState.step === 'p1') {
      draftBadgeText = `Calibrate Pt 1 · ${formatDim(cursorSnap.uv[0])}, ${formatDim(cursorSnap.uv[1])} mm`;
    } else {
      const dist = Math.hypot(
        cursorSnap.uv[0] - calibState.p1[0],
        cursorSnap.uv[1] - calibState.p1[1]
      );
      draftBadgeText = `Calibrate Pt 2 · Current ${formatDim(dist)} mm`;
    }
  } else if (draft && cursorSnap) {
    if (draft.kind === 'line') {
      draftPolyPts = draft.points
        .map(([u, v]) => projectUV(u, v))
        .filter((p): p is [number, number] => p !== null);

      const lastPt = draft.points[draft.points.length - 1];
      draftLineLastPx = projectUV(lastPt[0], lastPt[1]);

      const du = cursorSnap.uv[0] - lastPt[0];
      const dv = cursorSnap.uv[1] - lastPt[1];
      const segLen = Math.hypot(du, dv);
      const deg = ((Math.atan2(dv, du) * 180) / Math.PI + 360) % 360;
      const dispDeg = deg > 180 ? deg - 360 : deg;

      if (cursorSnap.kind === 'close-loop') {
        draftBadgeText = `Close Loop · L: ${formatDim(segLen)} mm`;
        draftCloseRingPx = projectUV(draft.points[0][0], draft.points[0][1]);
      } else {
        draftBadgeText = `L: ${formatDim(segLen)} mm · ${Math.round(dispDeg)}°`;
        if (draft.points.length >= 3) {
          draftCloseRingPx = projectUV(draft.points[0][0], draft.points[0][1]);
        }
      }
    } else if (draft.kind === 'rect') {
      const r = computeRectFromDrag(draft.anchor, cursorSnap.uv, shiftHeld);
      if (r.w > 0.05 && r.h > 0.05) {
        draftPreviewPath = uvRingToSvgPath(
          sampleRectUV(r.cx, r.cy, r.w, r.h),
          projectUV,
          true
        );
      }
      draftCenterPx = projectUV(r.cx, r.cy);
      draftBadgeText = `${formatDim(r.w)} × ${formatDim(r.h)} mm${
        shiftHeld ? ' · Center' : ''
      }`;
    } else if (draft.kind === 'circle') {
      const r = Math.hypot(
        cursorSnap.uv[0] - draft.center[0],
        cursorSnap.uv[1] - draft.center[1]
      );
      draftCenterPx = projectUV(draft.center[0], draft.center[1]);
      if (r > 0.05) {
        draftPreviewPath = uvRingToSvgPath(
          sampleCircleUV(draft.center[0], draft.center[1], r, 48),
          projectUV,
          true
        );
      }
      draftBadgeText = `Ø ${formatDim(r * 2)} mm (R ${formatDim(r)})`;
    } else if (draft.kind === 'slot') {
      const { length, width } = computeSlotFromDrag(
        draft.center,
        cursorSnap.uv,
        session.gridSnapMm
      );
      draftCenterPx = projectUV(draft.center[0], draft.center[1]);
      draftPreviewPath = uvRingToSvgPath(
        sampleSlotUV(draft.center[0], draft.center[1], length, width),
        projectUV,
        true
      );
      draftBadgeText = `L ${formatDim(length)} × W ${formatDim(width)} mm`;
    } else if (draft.kind === 'polygon') {
      const r = Math.hypot(
        cursorSnap.uv[0] - draft.center[0],
        cursorSnap.uv[1] - draft.center[1]
      );
      draftCenterPx = projectUV(draft.center[0], draft.center[1]);
      if (r > 0.05) {
        draftPreviewPath = uvRingToSvgPath(
          samplePolygonUV(draft.center[0], draft.center[1], r, draft.sides, 0),
          projectUV,
          true
        );
      }
      draftBadgeText = `${draft.sides}-gon · R ${formatDim(r)} mm`;
    } else if (draft.kind === 'spline') {
      draftPolyPts = draft.points
        .map(([u, v]) => projectUV(u, v))
        .filter((p): p is [number, number] => p !== null);

      const isClosing =
        cursorSnap.kind === 'close-loop' && draft.points.length >= 3;
      const previewCtrl = isClosing
        ? draft.points
        : [...draft.points, cursorSnap.uv];
      if (previewCtrl.length >= 2) {
        const sampled = sampleSplinePoints(previewCtrl, isClosing, 8);
        draftPreviewPath = uvRingToSvgPath(sampled, projectUV, isClosing);
        draftPreviewOpen = !isClosing;
      }
      if (draft.points.length >= 3) {
        draftCloseRingPx = projectUV(draft.points[0][0], draft.points[0][1]);
      }
      draftBadgeText = isClosing
        ? `Close Spline · ${draft.points.length} pts`
        : `Spline · ${draft.points.length} pt${draft.points.length > 1 ? 's' : ''}`;
    } else if (draft.kind === 'arc') {
      draftArcStartPx = projectUV(draft.start[0], draft.start[1]);
      if (!draft.end) {
        const chord = Math.hypot(
          cursorSnap.uv[0] - draft.start[0],
          cursorSnap.uv[1] - draft.start[1]
        );
        draftBadgeText = `Arc End · L: ${formatDim(chord)} mm`;
      } else {
        draftArcEndPx = projectUV(draft.end[0], draft.end[1]);
        const sampled = sampleThreePointArc(
          draft.start,
          cursorSnap.uv,
          draft.end,
          24
        );
        draftPreviewPath = uvRingToSvgPath(sampled, projectUV, false);
        draftPreviewOpen = true;
        const circ = computeArcCircumcircle(
          draft.start,
          cursorSnap.uv,
          draft.end
        );
        draftBadgeText = circ
          ? `Arc Bulge · R ${formatDim(circ.radius)} mm`
          : 'Arc Bulge · Straight';
      }
    }
  } else if (cursorSnap && session.tool !== 'select') {
    draftBadgeText = `${formatDim(cursorSnap.uv[0])}, ${formatDim(cursorSnap.uv[1])} mm${
      cursorSnap.label ? ` · ${cursorSnap.label}` : ''
    }`;
  }

  // Reference image projected 4-corner homography on the 3D sketch plane
  const refImg = session.referenceImage ?? null;
  let refImgTransformCss: string | null = null;
  let refImgFramePath: string | null = null;
  if (refImg && refImg.widthMm > 0 && refImg.heightMm > 0) {
    const hw = refImg.widthMm / 2;
    const hh = refImg.heightMm / 2;
    const pTL = projectUV(refImg.offsetU - hw, refImg.offsetV + hh);
    const pTR = projectUV(refImg.offsetU + hw, refImg.offsetV + hh);
    const pBR = projectUV(refImg.offsetU + hw, refImg.offsetV - hh);
    const pBL = projectUV(refImg.offsetU - hw, refImg.offsetV - hh);
    if (pTL && pTR && pBR && pBL) {
      refImgTransformCss = computeQuadHomographyCss(pTL, pTR, pBR, pBL, 1000);
      refImgFramePath = `M ${pTL[0].toFixed(1)} ${pTL[1].toFixed(1)} L ${pTR[0].toFixed(1)} ${pTR[1].toFixed(1)} L ${pBR[0].toFixed(1)} ${pBR[1].toFixed(1)} L ${pBL[0].toFixed(1)} ${pBL[1].toFixed(1)} Z`;
    }
  }

  // Calibration ruler screen endpoints
  const calibP1Px =
    calibState && (calibState.step === 'p2' || calibState.step === 'input')
      ? projectUV(calibState.p1[0], calibState.p1[1])
      : null;
  const calibP2Px =
    calibState && calibState.step === 'input'
      ? projectUV(calibState.p2[0], calibState.p2[1])
      : calibState && calibState.step === 'p2'
        ? cursorScreen
        : null;

  // Projected SVG constraint badges (H, V, ◎, =, 🔒)
  const constraintBadges = buildConstraintBadges(
    constraints,
    session.shapes,
    solveResult.violatedIds,
    projectUV
  );

  const hasFixOriginOnTarget = Boolean(
    activeTargetShape &&
      constraints.some(
        (c) => c.kind === 'fix_origin' && c.shapeId === activeTargetShape.id
      )
  );
  const hasSizeLockOnTarget = Boolean(
    activeTargetShape &&
      constraints.some(
        (c) =>
          (c.kind === 'radius' || c.kind === 'distance') &&
          c.shapeId === activeTargetShape.id
      )
  );
  const hasConcentricOnPair = Boolean(
    pairTargetShapes &&
      constraints.some(
        (c) =>
          c.kind === 'concentric' &&
          ((c.shapeAId === pairTargetShapes[0].id &&
            c.shapeBId === pairTargetShapes[1].id) ||
            (c.shapeAId === pairTargetShapes[1].id &&
              c.shapeBId === pairTargetShapes[0].id))
      )
  );
  const hasEqualOnPair = Boolean(
    pairTargetShapes &&
      constraints.some(
        (c) =>
          c.kind === 'equal' &&
          c.segA === undefined &&
          c.segB === undefined &&
          ((c.shapeAId === pairTargetShapes[0].id &&
            c.shapeBId === pairTargetShapes[1].id) ||
            (c.shapeAId === pairTargetShapes[1].id &&
              c.shapeBId === pairTargetShapes[0].id))
      )
  );

  const isCutMode = finishOp === 'cut';
  const isRevolveMode = finishOp === 'revolve';
  const sliderPct = Math.max(0, Math.min(100, ((heightMm - 1) / 99) * 100));

  const toolButtons: Array<{
    id: SketchTool;
    label: string;
    shortcut: string;
    icon: React.ReactNode;
  }> = [
    { id: 'line', label: 'Line', shortcut: 'L', icon: <PenTool size={12} /> },
    { id: 'rect', label: 'Rect', shortcut: 'R', icon: <Square size={12} /> },
    { id: 'circle', label: 'Circle', shortcut: 'C', icon: <Circle size={12} /> },
    {
      id: 'slot',
      label: 'Slot',
      shortcut: 'O',
      icon: <RectangleHorizontal size={12} />,
    },
    {
      id: 'polygon',
      label: 'Poly',
      shortcut: 'P',
      icon: <Hexagon size={12} />,
    },
    {
      id: 'spline',
      label: 'Spline',
      shortcut: 'B',
      icon: <Spline size={12} />,
    },
    {
      id: 'arc',
      label: 'Arc',
      shortcut: 'A',
      icon: <ArcToolIcon size={12} />,
    },
    {
      id: 'select',
      label: 'Select',
      shortcut: 'V',
      icon: <MousePointer2 size={12} />,
    },
  ];

  const finishLabel =
    finishOp === 'revolve'
      ? `Revolve ${formatDim(revolveAngleDeg)}°`
      : finishOp === 'cut'
        ? 'Cut Pocket'
        : finishOp === 'add'
          ? 'Extrude & Join'
          : 'Extrude Solid';

  // Position for interactive click-to-edit live dimension badge on selected shape
  const selectedEditableDimCenterPx =
    selectedShape &&
    (selectedShape.kind === 'rect' ||
      selectedShape.kind === 'circle' ||
      selectedShape.kind === 'slot' ||
      selectedShape.kind === 'polygon')
      ? projectUV(...shapeCenterUV(selectedShape))
      : null;

  return (
    <div
      ref={rootRef}
      style={{
        position: 'absolute',
        inset: 0,
        zIndex: 25,
        pointerEvents: 'none',
        overflow: 'hidden',
        userSelect: 'none',
      }}
    >
      {/* Hidden File Input for Calibrated Reference Image Underlay */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        onChange={handleReferenceFileChange}
        style={{ display: 'none' }}
      />

      {/* Projected Reference Image Canvas Underlay (positioned behind 2D sketch vectors) */}
      {refImg && refImgTransformCss && (
        <img
          src={refImg.dataUrl}
          alt={refImg.name}
          draggable={false}
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            width: 1000,
            height: 1000,
            objectFit: 'fill',
            transformOrigin: '0 0',
            transform: refImgTransformCss,
            opacity: refImg.opacity,
            pointerEvents: 'none',
            willChange: 'transform',
          }}
        />
      )}

      {/* Full-bleed Transparent Projected 2D Sketch SVG */}
      <svg
        width={viewportSize.width}
        height={viewportSize.height}
        viewBox={`0 0 ${viewportSize.width} ${viewportSize.height}`}
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          pointerEvents: 'none',
          overflow: 'visible',
        }}
      >
        <defs>
          <filter id="forma-sketch-glow" x="-40%" y="-40%" width="180%" height="180%">
            <feGaussianBlur stdDeviation="2.2" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        {/* Subtle Projected Plane Grid */}
        <g opacity={0.9}>
          {gridLines.map((gl) => (
            <line
              key={gl.key}
              x1={gl.x1}
              y1={gl.y1}
              x2={gl.x2}
              y2={gl.y2}
              stroke="rgba(56, 189, 248, 0.12)"
              strokeWidth={1}
            />
          ))}

          {/* Local U Axis Guide */}
          {uAxisNeg && uAxisPos && (
            <>
              <line
                x1={uAxisNeg[0]}
                y1={uAxisNeg[1]}
                x2={uAxisPos[0]}
                y2={uAxisPos[1]}
                stroke="rgba(248, 113, 113, 0.45)"
                strokeWidth={1.15}
                strokeDasharray="4 4"
              />
              <text
                x={uAxisPos[0] + 6}
                y={uAxisPos[1] + 3}
                fill="rgba(248, 113, 113, 0.78)"
                fontSize={10}
                fontWeight={700}
                fontFamily="JetBrains Mono, ui-monospace, monospace"
              >
                +U
              </text>
            </>
          )}

          {/* Local V Axis Guide */}
          {vAxisNeg && vAxisPos && (
            <>
              <line
                x1={vAxisNeg[0]}
                y1={vAxisNeg[1]}
                x2={vAxisPos[0]}
                y2={vAxisPos[1]}
                stroke="rgba(52, 211, 153, 0.45)"
                strokeWidth={1.15}
                strokeDasharray="4 4"
              />
              <text
                x={vAxisPos[0] + 6}
                y={vAxisPos[1] + 3}
                fill="rgba(52, 211, 153, 0.78)"
                fontSize={10}
                fontWeight={700}
                fontFamily="JetBrains Mono, ui-monospace, monospace"
              >
                +V
              </text>
            </>
          )}

          {/* Projected Sketch Plane Origin Crosshair (0, 0) */}
          {originPx && (
            <g>
              <circle
                cx={originPx[0]}
                cy={originPx[1]}
                r={5}
                fill="rgba(56, 189, 248, 0.12)"
                stroke={
                  cursorSnap?.kind === 'origin' ? '#10b981' : '#38bdf8'
                }
                strokeWidth={1.4}
              />
              <line
                x1={originPx[0] - 9}
                y1={originPx[1]}
                x2={originPx[0] + 9}
                y2={originPx[1]}
                stroke={
                  cursorSnap?.kind === 'origin' ? '#10b981' : '#38bdf8'
                }
                strokeWidth={1.2}
              />
              <line
                x1={originPx[0]}
                y1={originPx[1] - 9}
                x2={originPx[0]}
                y2={originPx[1] + 9}
                stroke={
                  cursorSnap?.kind === 'origin' ? '#10b981' : '#38bdf8'
                }
                strokeWidth={1.2}
              />
            </g>
          )}
        </g>

        {/* Horizontal / Vertical Inference Guides */}
        {cursorSnap &&
          cursorSnap.guides.map((guide, idx) => {
            const extend = gridExtentMm * 1.4;
            const a =
              guide.kind === 'H'
                ? projectUV(guide.anchor[0] - extend, guide.anchor[1])
                : projectUV(guide.anchor[0], guide.anchor[1] - extend);
            const b =
              guide.kind === 'H'
                ? projectUV(guide.anchor[0] + extend, guide.anchor[1])
                : projectUV(guide.anchor[0], guide.anchor[1] + extend);
            const anchorPx = projectUV(guide.anchor[0], guide.anchor[1]);
            if (!a || !b) return null;
            return (
              <g key={`inf_${idx}`}>
                <line
                  x1={a[0]}
                  y1={a[1]}
                  x2={b[0]}
                  y2={b[1]}
                  stroke="#22d3ee"
                  strokeWidth={1.25}
                  strokeDasharray="5 4"
                  opacity={0.9}
                />
                {anchorPx && (
                  <g transform={`translate(${anchorPx[0] + 8}, ${anchorPx[1] - 8})`}>
                    <rect
                      x={-2}
                      y={-10}
                      width={15}
                      height={14}
                      rx={3}
                      fill="rgba(8, 145, 178, 0.88)"
                    />
                    <text
                      x={5.5}
                      y={0}
                      textAnchor="middle"
                      fill="#ecfeff"
                      fontSize={9.5}
                      fontWeight={700}
                      fontFamily="JetBrains Mono, ui-monospace, monospace"
                    >
                      {guide.kind}
                    </text>
                  </g>
                )}
              </g>
            );
          })}

        {/* Subtle Reference Image Frame & 2-Pt Calibration Ruler */}
        {refImgFramePath && (
          <path
            d={refImgFramePath}
            fill="none"
            stroke="rgba(56, 189, 248, 0.42)"
            strokeWidth={1.2}
            strokeDasharray="6 4"
          />
        )}
        {calibP1Px && (
          <g>
            <circle
              cx={calibP1Px[0]}
              cy={calibP1Px[1]}
              r={5}
              fill="rgba(245, 158, 11, 0.25)"
              stroke="#f59e0b"
              strokeWidth={1.8}
            />
            {calibP2Px && (
              <>
                <line
                  x1={calibP1Px[0]}
                  y1={calibP1Px[1]}
                  x2={calibP2Px[0]}
                  y2={calibP2Px[1]}
                  stroke="#fbbf24"
                  strokeWidth={2}
                  strokeDasharray="5 3"
                />
                <circle
                  cx={calibP2Px[0]}
                  cy={calibP2Px[1]}
                  r={5}
                  fill="rgba(245, 158, 11, 0.25)"
                  stroke="#f59e0b"
                  strokeWidth={1.8}
                />
              </>
            )}
          </g>
        )}

        {/* Completed Sketch Shapes */}
        {session.shapes.map((shape) => {
          const isSelected = shape.id === selectedShapeId;
          const isSecondary = shape.id === secondaryShapeId;
          const isHovered = shape.id === hoveredShapeId;
          const isConstruction = Boolean(shape.construction);
          const isOpenCurve = shape.kind === 'arc' || (shape.kind === 'spline' && !shape.closed) || (shape.kind === 'polyline' && !shape.closed);

          let uvPts: [number, number][] = [];
          if (shape.kind === 'rect') {
            uvPts = sampleRectUV(shape.cx, shape.cy, shape.w, shape.h, shape.cornerR);
          } else if (shape.kind === 'circle') {
            uvPts = sampleCircleUV(shape.cx, shape.cy, shape.r, 48);
          } else if (shape.kind === 'slot') {
            uvPts = sampleSlotUV(shape.cx, shape.cy, shape.length, shape.width);
          } else if (shape.kind === 'polyline') {
            uvPts = samplePolylineUV(shape.points, shape.cornerR);
          } else if (shape.kind === 'polygon') {
            uvPts = samplePolygonUV(
              shape.cx,
              shape.cy,
              shape.r,
              shape.sides,
              shape.rotationDeg ?? 0
            );
          } else if (shape.kind === 'spline') {
            uvPts = sampleSplinePoints(shape.points, shape.closed, 8);
          } else if (shape.kind === 'arc') {
            uvPts = sampleThreePointArc(shape.start, shape.mid, shape.end, 24);
          }

          const pathD = uvRingToSvgPath(uvPts, projectUV, !isOpenCurve);
          if (!pathD) return null;

          const centerUV = shapeCenterUV(shape);
          const centerPx = projectUV(centerUV[0], centerUV[1]);

          const strokeColor = isConstruction
            ? isSelected
              ? '#f59e0b'
              : '#38bdf8'
            : isSelected
              ? '#f59e0b'
              : isSecondary
                ? '#10b981'
                : isHovered
                  ? '#38bdf8'
                  : isRevolveMode
                    ? '#c084fc'
                    : isCutMode
                      ? '#fb7185'
                      : '#4f8ef7';
          const fillColor =
            isOpenCurve || isConstruction
              ? 'none'
              : isSelected
                ? 'rgba(245, 158, 11, 0.18)'
                : isSecondary
                  ? 'rgba(16, 185, 129, 0.16)'
                  : isRevolveMode
                    ? 'rgba(168, 85, 247, 0.16)'
                    : isCutMode
                      ? 'rgba(244, 63, 94, 0.14)'
                      : 'rgba(79, 142, 247, 0.17)';

          const hasInteractiveHtmlBadge =
            isSelected &&
            (shape.kind === 'rect' ||
              shape.kind === 'circle' ||
              shape.kind === 'slot' ||
              shape.kind === 'polygon');

          return (
            <g
              key={shape.id}
              opacity={isConstruction ? (isSelected ? 0.88 : 0.55) : 1}
            >
              <path
                d={pathD}
                fill={fillColor}
                stroke={strokeColor}
                strokeWidth={isSelected ? 2.4 : isSecondary ? 2.2 : 1.9}
                strokeDasharray={isConstruction ? '6 4' : undefined}
                strokeLinejoin="round"
                strokeLinecap="round"
              />

              {/* Key control points (corners / vertices / arc handles / center) */}
              {shape.kind === 'polyline' || shape.kind === 'spline' ? (
                shape.points.map(([u, v], i) => {
                  const sp = projectUV(u, v);
                  if (!sp) return null;
                  return (
                    <circle
                      key={`${shape.id}_v${i}`}
                      cx={sp[0]}
                      cy={sp[1]}
                      r={isSelected ? 3.8 : 2.6}
                      fill="#0d1017"
                      stroke={strokeColor}
                      strokeWidth={1.6}
                    />
                  );
                })
              ) : shape.kind === 'arc' ? (
                [shape.start, shape.mid, shape.end].map(([u, v], i) => {
                  const sp = projectUV(u, v);
                  if (!sp) return null;
                  return (
                    <circle
                      key={`${shape.id}_a${i}`}
                      cx={sp[0]}
                      cy={sp[1]}
                      r={i === 1 ? 3.4 : isSelected ? 3.8 : 2.8}
                      fill={i === 1 ? strokeColor : '#0d1017'}
                      stroke={strokeColor}
                      strokeWidth={1.6}
                    />
                  );
                })
              ) : (
                centerPx && (
                  <g opacity={0.85}>
                    <line
                      x1={centerPx[0] - 4}
                      y1={centerPx[1]}
                      x2={centerPx[0] + 4}
                      y2={centerPx[1]}
                      stroke={strokeColor}
                      strokeWidth={1.2}
                    />
                    <line
                      x1={centerPx[0]}
                      y1={centerPx[1] - 4}
                      x2={centerPx[0]}
                      y2={centerPx[1] + 4}
                      stroke={strokeColor}
                      strokeWidth={1.2}
                    />
                  </g>
                )
              )}

              {/* Subtle non-interactive dimension tag at shape center (selected editable shapes render HTML click-to-edit pill) */}
              {centerPx &&
                !hasInteractiveHtmlBadge &&
                (isSelected || isHovered || session.shapes.length <= 4) && (
                  <g transform={`translate(${centerPx[0]}, ${centerPx[1] - 12})`}>
                    <rect
                      x={-52}
                      y={-10}
                      width={104}
                      height={17}
                      rx={4}
                      fill="rgba(13, 16, 23, 0.82)"
                      stroke={
                        isSelected
                          ? 'rgba(245, 158, 11, 0.55)'
                          : isConstruction
                            ? 'rgba(56, 189, 248, 0.45)'
                            : 'rgba(148, 163, 184, 0.22)'
                      }
                      strokeWidth={1}
                    />
                    <text
                      x={0}
                      y={1.5}
                      textAnchor="middle"
                      fill={
                        isSelected
                          ? '#fcd34d'
                          : isConstruction
                            ? '#7dd3fc'
                            : '#cbd5e1'
                      }
                      fontSize={10}
                      fontWeight={600}
                      fontFamily="JetBrains Mono, ui-monospace, monospace"
                    >
                      {shapeDimensionSummary(shape)}
                    </text>
                  </g>
                )}
            </g>
          );
        })}

        {/* Live Ghost Preview for Linear / Circular Pattern Popover */}
        {patternMode && patternPreviewShapes.length > 0 && (
          <g pointerEvents="none" opacity={0.82}>
            {patternPreviewShapes.map((shape) => {
              const isOpenCurve =
                shape.kind === 'arc' ||
                (shape.kind === 'spline' && !shape.closed) ||
                (shape.kind === 'polyline' && !shape.closed);
              let uvPts: [number, number][] = [];
              if (shape.kind === 'rect') {
                uvPts = sampleRectUV(shape.cx, shape.cy, shape.w, shape.h, shape.cornerR);
              } else if (shape.kind === 'circle') {
                uvPts = sampleCircleUV(shape.cx, shape.cy, shape.r, 36);
              } else if (shape.kind === 'slot') {
                uvPts = sampleSlotUV(shape.cx, shape.cy, shape.length, shape.width);
              } else if (shape.kind === 'polyline') {
                uvPts = samplePolylineUV(shape.points, shape.cornerR);
              } else if (shape.kind === 'polygon') {
                uvPts = samplePolygonUV(
                  shape.cx,
                  shape.cy,
                  shape.r,
                  shape.sides,
                  shape.rotationDeg ?? 0
                );
              } else if (shape.kind === 'spline') {
                uvPts = sampleSplinePoints(shape.points, shape.closed, 8);
              } else if (shape.kind === 'arc') {
                uvPts = sampleThreePointArc(shape.start, shape.mid, shape.end, 20);
              }
              const pathD = uvRingToSvgPath(uvPts, projectUV, !isOpenCurve);
              if (!pathD) return null;
              return (
                <path
                  key={shape.id}
                  d={pathD}
                  fill={isOpenCurve ? 'none' : 'rgba(34, 211, 238, 0.11)'}
                  stroke="#22d3ee"
                  strokeWidth={1.6}
                  strokeDasharray="5 3.5"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
              );
            })}
            {patternMode === 'circular' &&
              (() => {
                const pivotPx = projectUV(circCenterU, circCenterV);
                if (!pivotPx) return null;
                return (
                  <g>
                    <circle
                      cx={pivotPx[0]}
                      cy={pivotPx[1]}
                      r={4.5}
                      fill="none"
                      stroke="#22d3ee"
                      strokeWidth={1.6}
                    />
                    <line
                      x1={pivotPx[0] - 7}
                      y1={pivotPx[1]}
                      x2={pivotPx[0] + 7}
                      y2={pivotPx[1]}
                      stroke="#22d3ee"
                      strokeWidth={1.3}
                    />
                    <line
                      x1={pivotPx[0]}
                      y1={pivotPx[1] - 7}
                      x2={pivotPx[0]}
                      y2={pivotPx[1] + 7}
                      stroke="#22d3ee"
                      strokeWidth={1.3}
                    />
                  </g>
                );
              })()}
          </g>
        )}

        {/* Projected 2D Constraint Badges (H, V, ◎, =, 🔒) */}
        {constraintBadges.length > 0 && (
          <g>
            {constraintBadges.map((b) => {
              const palette =
                b.tone === 'rose'
                  ? {
                      fill: 'rgba(136, 19, 55, 0.92)',
                      stroke: '#fb7185',
                      text: '#fecdd3',
                    }
                  : b.tone === 'amber'
                    ? {
                        fill: 'rgba(120, 53, 15, 0.9)',
                        stroke: '#f59e0b',
                        text: '#fde68a',
                      }
                    : {
                        fill: 'rgba(6, 78, 59, 0.9)',
                        stroke: '#10b981',
                        text: '#6ee7b7',
                      };
              return (
                <g key={b.key} transform={`translate(${b.x.toFixed(1)}, ${b.y.toFixed(1)})`}>
                  <rect
                    x={-8.5}
                    y={-8.5}
                    width={17}
                    height={17}
                    rx={4}
                    fill={palette.fill}
                    stroke={palette.stroke}
                    strokeWidth={1.15}
                  />
                  <text
                    x={0}
                    y={3.2}
                    textAnchor="middle"
                    fill={palette.text}
                    fontSize={b.glyph === '🔒' ? 8.5 : 9.5}
                    fontWeight={700}
                    fontFamily="JetBrains Mono, ui-monospace, monospace"
                  >
                    {b.glyph}
                  </text>
                </g>
              );
            })}
          </g>
        )}

        {/* Active Draft Preview */}
        {draft && (
          <g>
            {/* Shape preview path for rect / circle / slot / polygon / spline / arc */}
            {draftPreviewPath && (
              <path
                d={draftPreviewPath}
                fill={draftPreviewOpen ? 'none' : 'rgba(56, 189, 248, 0.14)'}
                stroke={
                  cursorSnap?.kind === 'close-loop' ? '#10b981' : '#38bdf8'
                }
                strokeWidth={2}
                strokeDasharray="6 4"
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            )}

            {/* Center & radius guide for circle / slot / rect / polygon */}
            {draftCenterPx && (
              <circle
                cx={draftCenterPx[0]}
                cy={draftCenterPx[1]}
                r={3.5}
                fill="#38bdf8"
              />
            )}
            {(draft.kind === 'circle' || draft.kind === 'polygon') &&
              draftCenterPx &&
              cursorScreen && (
                <line
                  x1={draftCenterPx[0]}
                  y1={draftCenterPx[1]}
                  x2={cursorScreen[0]}
                  y2={cursorScreen[1]}
                  stroke="#38bdf8"
                  strokeWidth={1.25}
                  strokeDasharray="4 3"
                />
              )}

            {/* 3-Point Arc in-progress chord & nodes */}
            {draft.kind === 'arc' && draftArcStartPx && (
              <>
                {!draftArcEndPx && cursorScreen && (
                  <line
                    x1={draftArcStartPx[0]}
                    y1={draftArcStartPx[1]}
                    x2={cursorScreen[0]}
                    y2={cursorScreen[1]}
                    stroke="#38bdf8"
                    strokeWidth={1.6}
                    strokeDasharray="5 4"
                  />
                )}
                {draftArcEndPx && (
                  <>
                    <line
                      x1={draftArcStartPx[0]}
                      y1={draftArcStartPx[1]}
                      x2={draftArcEndPx[0]}
                      y2={draftArcEndPx[1]}
                      stroke="rgba(148, 163, 184, 0.35)"
                      strokeWidth={1.1}
                      strokeDasharray="3 3"
                    />
                    <circle
                      cx={draftArcEndPx[0]}
                      cy={draftArcEndPx[1]}
                      r={3.8}
                      fill="#0d1017"
                      stroke="#38bdf8"
                      strokeWidth={1.8}
                    />
                  </>
                )}
                <circle
                  cx={draftArcStartPx[0]}
                  cy={draftArcStartPx[1]}
                  r={3.8}
                  fill="#0d1017"
                  stroke="#38bdf8"
                  strokeWidth={1.8}
                />
              </>
            )}

            {/* Spline control polygon & close-loop ring */}
            {draft.kind === 'spline' && draftPolyPts.length > 0 && (
              <>
                {draftPolyPts.length >= 2 && (
                  <polyline
                    points={draftPolyPts
                      .map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`)
                      .join(' ')}
                    fill="none"
                    stroke="rgba(96, 165, 250, 0.35)"
                    strokeWidth={1.1}
                    strokeDasharray="3 3"
                  />
                )}
                {draftPolyPts.map(([x, y], idx) => (
                  <circle
                    key={`spline_pt_${idx}`}
                    cx={x}
                    cy={y}
                    r={idx === 0 ? 4.2 : 3.2}
                    fill={idx === 0 ? '#10b981' : '#0d1017'}
                    stroke={idx === 0 ? '#a7f3d0' : '#60a5fa'}
                    strokeWidth={1.8}
                  />
                ))}
                {draftCloseRingPx && (
                  <g filter="url(#forma-sketch-glow)">
                    <circle
                      cx={draftCloseRingPx[0]}
                      cy={draftCloseRingPx[1]}
                      r={cursorSnap?.kind === 'close-loop' ? 11 : 8}
                      fill={
                        cursorSnap?.kind === 'close-loop'
                          ? 'rgba(16, 185, 129, 0.28)'
                          : 'rgba(16, 185, 129, 0.08)'
                      }
                      stroke="#10b981"
                      strokeWidth={cursorSnap?.kind === 'close-loop' ? 2.4 : 1.4}
                    />
                  </g>
                )}
              </>
            )}

            {/* Polyline in-progress segments */}
            {draft.kind === 'line' && draftPolyPts.length > 0 && (
              <>
                {draftPolyPts.length >= 2 && (
                  <polyline
                    points={draftPolyPts
                      .map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`)
                      .join(' ')}
                    fill="none"
                    stroke="#60a5fa"
                    strokeWidth={2.2}
                    strokeLinejoin="round"
                  />
                )}

                {/* Live dashed rubber-band segment */}
                {draftLineLastPx && cursorScreen && (
                  <line
                    x1={draftLineLastPx[0]}
                    y1={draftLineLastPx[1]}
                    x2={cursorScreen[0]}
                    y2={cursorScreen[1]}
                    stroke={
                      cursorSnap?.kind === 'close-loop' ? '#10b981' : '#38bdf8'
                    }
                    strokeWidth={1.9}
                    strokeDasharray="6 4"
                  />
                )}

                {/* Placed polyline vertices */}
                {draftPolyPts.map(([x, y], idx) => (
                  <circle
                    key={`draft_pt_${idx}`}
                    cx={x}
                    cy={y}
                    r={idx === 0 ? 4.2 : 3.2}
                    fill={idx === 0 ? '#10b981' : '#0d1017'}
                    stroke={idx === 0 ? '#a7f3d0' : '#60a5fa'}
                    strokeWidth={1.8}
                  />
                ))}

                {/* Glowing Emerald Close-Loop Target Ring */}
                {draftCloseRingPx && (
                  <g filter="url(#forma-sketch-glow)">
                    <circle
                      cx={draftCloseRingPx[0]}
                      cy={draftCloseRingPx[1]}
                      r={cursorSnap?.kind === 'close-loop' ? 11 : 8}
                      fill={
                        cursorSnap?.kind === 'close-loop'
                          ? 'rgba(16, 185, 129, 0.28)'
                          : 'rgba(16, 185, 129, 0.08)'
                      }
                      stroke="#10b981"
                      strokeWidth={cursorSnap?.kind === 'close-loop' ? 2.4 : 1.4}
                    />
                  </g>
                )}
              </>
            )}
          </g>
        )}

        {/* Active Snap Reticle at Cursor */}
        {cursorScreen && cursorSnap && session.tool !== 'select' && (
          <g>
            {(cursorSnap.kind === 'vertex' ||
              cursorSnap.kind === 'origin' ||
              cursorSnap.kind === 'close-loop') ? (
              <g filter="url(#forma-sketch-glow)">
                <circle
                  cx={cursorScreen[0]}
                  cy={cursorScreen[1]}
                  r={7}
                  fill="rgba(16, 185, 129, 0.22)"
                  stroke="#10b981"
                  strokeWidth={2}
                />
                <circle
                  cx={cursorScreen[0]}
                  cy={cursorScreen[1]}
                  r={2.5}
                  fill="#6ee7b7"
                />
              </g>
            ) : (
              <circle
                cx={cursorScreen[0]}
                cy={cursorScreen[1]}
                r={3}
                fill={cursorSnap.kind === 'inference' ? '#22d3ee' : '#60a5fa'}
                stroke="#0d1017"
                strokeWidth={1.2}
              />
            )}
          </g>
        )}
      </svg>

      {/* Click-to-Edit Live Dimension Badge on Selected Shape */}
      {selectedShape &&
        selectedEditableDimCenterPx &&
        (selectedShape.kind === 'rect' ||
          selectedShape.kind === 'circle' ||
          selectedShape.kind === 'slot' ||
          selectedShape.kind === 'polygon') && (
          <InlineDimBadge
            shape={selectedShape}
            posPx={selectedEditableDimCenterPx}
            editing={editingDimShapeId === selectedShape.id}
            onStartEdit={() => setEditingDimShapeId(selectedShape.id)}
            onStopEdit={() => setEditingDimShapeId(null)}
            onUpdate={(updater) => updateShapeById(selectedShape.id, updater)}
          />
        )}

      {/* Live Floating Dimension / Coordinate Pill Next to Cursor */}
      {draftBadgeText &&
        draftBadgePos &&
        (session.tool !== 'select' || (calibState && calibState.step !== 'input')) && (
        <div
          style={{
            position: 'absolute',
            left: Math.max(
              12,
              Math.min(draftBadgePos[0] + 16, Math.max(12, viewportSize.width - 210))
            ),
            top: Math.max(
              58,
              Math.min(draftBadgePos[1] - 32, Math.max(58, viewportSize.height - 92))
            ),
            padding: '4px 9px',
            borderRadius: 6,
            background: 'rgba(13, 16, 23, 0.92)',
            border:
              cursorSnap?.kind === 'close-loop' ||
              cursorSnap?.kind === 'vertex' ||
              cursorSnap?.kind === 'origin'
                ? '1px solid rgba(16, 185, 129, 0.6)'
                : cursorSnap?.kind === 'inference'
                  ? '1px solid rgba(34, 211, 238, 0.6)'
                  : '1px solid rgba(79, 142, 247, 0.45)',
            color:
              cursorSnap?.kind === 'close-loop'
                ? '#6ee7b7'
                : cursorSnap?.kind === 'inference'
                  ? '#67e8f9'
                  : '#e6edf7',
            fontFamily:
              'var(--font-mono, JetBrains Mono, ui-monospace, monospace)',
            fontSize: 11,
            fontWeight: 600,
            fontVariantNumeric: 'tabular-nums',
            whiteSpace: 'nowrap',
            backdropFilter: 'blur(10px)',
            boxShadow: '0 6px 20px rgba(0, 0, 0, 0.45)',
            pointerEvents: 'none',
          }}
        >
          {draftBadgeText}
        </div>
      )}

      {/* Top-Center Floating Sketch Toolbar + Optional Compact Reference Image Strip */}
      <div
        data-sketch-ui="true"
        style={{
          position: 'absolute',
          top: 10,
          left: '50%',
          transform: 'translateX(-50%)',
          pointerEvents: 'none',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 6,
          maxWidth: 'calc(100% - 20px)',
        }}
      >
        <div
          role="toolbar"
          aria-label="2D Sketch Toolbar"
          style={{
            pointerEvents: 'auto',
            display: 'flex',
            alignItems: 'center',
            gap: 5,
            maxWidth: '100%',
            padding: '5px 8px',
            borderRadius: 11,
            background: 'var(--bg-glass-strong, rgba(15, 19, 29, 0.94))',
            border: '1px solid rgba(79, 142, 247, 0.35)',
            backdropFilter: 'blur(16px)',
            boxShadow: 'var(--shadow-float, 0 12px 36px rgba(0,0,0,0.55))',
            fontFamily: 'var(--font-ui, Inter, sans-serif)',
            color: 'var(--text-primary, #e6edf7)',
            flexWrap: 'wrap',
            justifyContent: 'center',
          }}
        >
          {/* Active Plane Badge */}
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '2.5px 8px',
              borderRadius: 999,
              background: 'rgba(56, 189, 248, 0.13)',
              border: '1px solid rgba(56, 189, 248, 0.32)',
              fontSize: 11,
              fontWeight: 600,
              color: '#7dd3fc',
              whiteSpace: 'nowrap',
            }}
          >
            <span
              style={{
                width: 6,
                height: 6,
                borderRadius: '50%',
                background: '#38bdf8',
                boxShadow: '0 0 8px #38bdf8',
              }}
            />
            <span style={{ color: '#f0f9ff' }}>{session.plane.label}</span>
          </div>

          <div
            style={{
              width: 1,
              height: 18,
              background: 'rgba(255, 255, 255, 0.1)',
              margin: '0 1px',
            }}
          />

          {/* Drawing Tools */}
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
            {toolButtons.map((tb) => {
              const active = session.tool === tb.id;
              return (
                <button
                  key={tb.id}
                  type="button"
                  onClick={() => setTool(tb.id)}
                  title={`${tb.label} (${tb.shortcut})`}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    padding: '3.5px 6.5px',
                    borderRadius: 7,
                    border: active
                      ? '1px solid rgba(79, 142, 247, 0.65)'
                      : '1px solid transparent',
                    background: active
                      ? 'rgba(79, 142, 247, 0.22)'
                      : 'transparent',
                    color: active ? '#bfdbfe' : '#cbd5e1',
                    fontSize: 11,
                    fontWeight: active ? 600 : 500,
                    cursor: 'pointer',
                    transition: 'all 120ms ease',
                  }}
                >
                  {tb.icon}
                  <span>{tb.label}</span>
                  <kbd
                    style={{
                      fontSize: 9,
                      fontFamily: 'var(--font-mono, monospace)',
                      padding: '0 3.5px',
                      borderRadius: 3,
                      background: active
                        ? 'rgba(79, 142, 247, 0.3)'
                        : 'rgba(255, 255, 255, 0.08)',
                      color: active ? '#e0f2fe' : '#94a3b8',
                      lineHeight: '14px',
                    }}
                  >
                    {tb.shortcut}
                  </kbd>
                </button>
              );
            })}
          </div>

          {/* Inline Compact Polygon Sides Stepper (3..12) when Polygon Tool is Active */}
          {session.tool === 'polygon' && (
            <div
              title="Polygon sides (3–12)"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 3,
                padding: '2px 5px',
                borderRadius: 6,
                background: 'rgba(79, 142, 247, 0.14)',
                border: '1px solid rgba(79, 142, 247, 0.38)',
                fontSize: 10.5,
                fontFamily: 'var(--font-mono, monospace)',
                color: '#bfdbfe',
              }}
            >
              <button
                type="button"
                onClick={() => setPolygonSides((s) => Math.max(3, s - 1))}
                disabled={polygonSides <= 3}
                aria-label="Decrease polygon sides"
                style={{
                  background: 'transparent',
                  border: 'none',
                  color: polygonSides <= 3 ? '#475569' : '#93c5fd',
                  cursor: polygonSides <= 3 ? 'not-allowed' : 'pointer',
                  padding: '0 3px',
                  fontWeight: 700,
                }}
              >
                −
              </button>
              <span style={{ fontWeight: 700, minWidth: 34, textAlign: 'center' }}>
                {polygonSides} sides
              </span>
              <button
                type="button"
                onClick={() => setPolygonSides((s) => Math.min(12, s + 1))}
                disabled={polygonSides >= 12}
                aria-label="Increase polygon sides"
                style={{
                  background: 'transparent',
                  border: 'none',
                  color: polygonSides >= 12 ? '#475569' : '#93c5fd',
                  cursor: polygonSides >= 12 ? 'not-allowed' : 'pointer',
                  padding: '0 3px',
                  fontWeight: 700,
                }}
              >
                +
              </button>
            </div>
          )}

          <div
            style={{
              width: 1,
              height: 18,
              background: 'rgba(255, 255, 255, 0.1)',
              margin: '0 1px',
            }}
          />

          {/* Calibrated Reference Image Underlay Button */}
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            title="Place calibrated reference image canvas on sketch plane (PNG/JPG/WebP)"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              padding: '3.5px 7px',
              borderRadius: 7,
              border: refImg
                ? '1px solid rgba(56, 189, 248, 0.5)'
                : '1px solid rgba(255, 255, 255, 0.12)',
              background: refImg
                ? 'rgba(56, 189, 248, 0.16)'
                : 'rgba(255, 255, 255, 0.04)',
              color: refImg ? '#7dd3fc' : '#cbd5e1',
              fontSize: 11,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            <ImageIcon size={12} />
            <span>Canvas</span>
          </button>

          {/* Grid Snap Toggle */}
          <button
            type="button"
            onClick={cycleGridSnap}
            title="Cycle Grid Snap: 1mm / 2mm / 5mm / Off (G)"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              padding: '3.5px 7px',
              borderRadius: 7,
              border:
                session.gridSnapMm > 0
                  ? '1px solid rgba(16, 185, 129, 0.35)'
                  : '1px solid rgba(255, 255, 255, 0.12)',
              background:
                session.gridSnapMm > 0
                  ? 'rgba(16, 185, 129, 0.12)'
                  : 'rgba(255, 255, 255, 0.04)',
              color: session.gridSnapMm > 0 ? '#6ee7b7' : '#94a3b8',
              fontSize: 10.5,
              fontWeight: 600,
              fontFamily: 'var(--font-mono, monospace)',
              cursor: 'pointer',
            }}
          >
            <Grid3X3 size={11} />
            <span>
              {session.gridSnapMm > 0 ? `${session.gridSnapMm}mm` : 'Off'}
            </span>
          </button>

          {/* Undo Shape / Point */}
          <button
            type="button"
            onClick={handleUndo}
            disabled={!draft && session.shapes.length === 0}
            title="Undo last point or shape (Backspace)"
            className="forma-btn forma-btn--ghost forma-btn--xs"
            style={{ padding: '3.5px 6px' }}
          >
            <Undo2 size={12} />
          </button>

          {/* Clear All */}
          <button
            type="button"
            onClick={handleClear}
            disabled={!draft && session.shapes.length === 0}
            title="Clear all sketch shapes"
            className="forma-btn forma-btn--ghost forma-btn--xs"
            style={{ padding: '3.5px 6px' }}
          >
            <Trash2 size={12} />
          </button>

          {/* Cancel Sketch */}
          <button
            type="button"
            onClick={onCancelSketch}
            title="Cancel Sketch (Esc)"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 3,
              padding: '3.5px 8px',
              borderRadius: 7,
              border: '1px solid rgba(244, 63, 94, 0.32)',
              background: 'rgba(244, 63, 94, 0.12)',
              color: '#fda4af',
              fontSize: 11,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            <X size={12} />
            <span>Cancel</span>
          </button>
        </div>

        {/* Compact Reference Image Underlay Controls Strip (when active) */}
        {refImg && (
          <div
            role="region"
            aria-label="Reference Image Canvas Controls"
            style={{
              pointerEvents: 'auto',
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '3.5px 10px',
              borderRadius: 9,
              background: 'rgba(13, 17, 27, 0.92)',
              border: calibState
                ? '1px solid rgba(245, 158, 11, 0.55)'
                : '1px solid rgba(56, 189, 248, 0.32)',
              backdropFilter: 'blur(12px)',
              boxShadow: '0 6px 20px rgba(0, 0, 0, 0.4)',
              fontSize: 11,
              color: '#cbd5e1',
              flexWrap: 'wrap',
              justifyContent: 'center',
            }}
          >
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                color: '#7dd3fc',
                fontWeight: 600,
                maxWidth: 150,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              title={refImg.name}
            >
              <ImageIcon size={11} />
              <span>{refImg.name}</span>
            </span>

            <span
              className="tabular-nums"
              style={{
                fontFamily: 'var(--font-mono, monospace)',
                fontSize: 10,
                color: '#94a3b8',
              }}
            >
              {formatDim(refImg.widthMm)}×{formatDim(refImg.heightMm)}mm
            </span>

            {/* Opacity Slider (15%–85%) */}
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                color: '#94a3b8',
                fontSize: 10.5,
              }}
            >
              <span>Opacity</span>
              <input
                type="range"
                min={15}
                max={85}
                step={1}
                value={Math.round(refImg.opacity * 100)}
                onChange={(e) =>
                  handleReferenceOpacityChange(parseInt(e.target.value, 10) / 100)
                }
                aria-label="Reference image opacity"
                style={{ width: 64, accentColor: '#38bdf8' }}
              />
              <span
                className="tabular-nums"
                style={{
                  fontFamily: 'var(--font-mono, monospace)',
                  fontSize: 10,
                  color: '#e2e8f0',
                  minWidth: 28,
                }}
              >
                {Math.round(refImg.opacity * 100)}%
              </span>
            </label>

            {/* Calibrate 2-Pt Scale Controls */}
            {!calibState ? (
              <button
                type="button"
                onClick={() => setCalibState({ step: 'p1' })}
                title="Click 2 known points on the reference image and enter exact distance in mm"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '2.5px 7px',
                  borderRadius: 6,
                  border: '1px solid rgba(245, 158, 11, 0.42)',
                  background: 'rgba(245, 158, 11, 0.14)',
                  color: '#fcd34d',
                  fontSize: 10.5,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                <Ruler size={11} />
                <span>Calibrate 2-Pt Scale</span>
              </button>
            ) : calibState.step === 'p1' || calibState.step === 'p2' ? (
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  color: '#fcd34d',
                  fontWeight: 600,
                  fontSize: 10.5,
                }}
              >
                <Ruler size={11} />
                <span>
                  {calibState.step === 'p1'
                    ? 'Click 1st point on image…'
                    : 'Click 2nd point on image…'}
                </span>
                <button
                  type="button"
                  onClick={() => setCalibState(null)}
                  style={{
                    background: 'transparent',
                    border: 'none',
                    color: '#94a3b8',
                    cursor: 'pointer',
                    padding: '0 3px',
                    fontSize: 10.5,
                  }}
                >
                  Cancel
                </button>
              </span>
            ) : (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  handleApplyCalibration(parseFloat(calibInputText));
                }}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                }}
              >
                <span style={{ color: '#fcd34d', fontSize: 10.5, fontWeight: 600 }}>
                  Real distance:
                </span>
                <input
                  type="number"
                  min={0.1}
                  max={5000}
                  step={0.1}
                  autoFocus
                  value={calibInputText}
                  onChange={(e) => setCalibInputText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.stopPropagation();
                      setCalibState(null);
                    }
                  }}
                  style={{
                    width: 52,
                    padding: '2px 5px',
                    borderRadius: 5,
                    border: '1px solid rgba(245, 158, 11, 0.55)',
                    background: '#0d1017',
                    color: '#fcd34d',
                    fontFamily: 'var(--font-mono, monospace)',
                    fontSize: 11,
                    fontWeight: 600,
                    textAlign: 'right',
                    outline: 'none',
                  }}
                />
                <span style={{ fontSize: 10, color: '#94a3b8' }}>mm</span>
                <button
                  type="submit"
                  style={{
                    padding: '2px 7px',
                    borderRadius: 5,
                    border: 'none',
                    background: '#f59e0b',
                    color: '#0d1017',
                    fontSize: 10.5,
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  Apply
                </button>
              </form>
            )}

            {/* Clear Reference Image */}
            <button
              type="button"
              onClick={handleClearReferenceImage}
              title="Remove reference image canvas"
              aria-label="Clear reference image"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                padding: '2px 4px',
                borderRadius: 5,
                border: '1px solid rgba(244, 63, 94, 0.3)',
                background: 'rgba(244, 63, 94, 0.1)',
                color: '#fda4af',
                cursor: 'pointer',
              }}
            >
              <X size={11} />
            </button>
          </div>
        )}
      </div>

      {/* Bottom-Center Stack: Compact Constraint & Modify Strip + Quick Dimension Editor + Finish Bar */}
      <div
        data-sketch-ui="true"
        style={{
          position: 'absolute',
          bottom: 14,
          left: '50%',
          transform: 'translateX(-50%)',
          pointerEvents: 'auto',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 6,
          maxWidth: 'calc(100% - 24px)',
        }}
      >
        {/* Compact Inline Linear (Grid) / Circular (Polar) Pattern Popover */}
        {activeTargetShape && patternMode && (
          <form
            data-sketch-ui="true"
            role="region"
            aria-label={
              patternMode === 'linear'
                ? 'Linear Grid Pattern Settings'
                : 'Circular Polar Pattern Settings'
            }
            onSubmit={(e) => {
              e.preventDefault();
              if (patternMode === 'linear') handleApplyLinearPattern();
              else handleApplyCircularPattern();
            }}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '5px 9px',
              borderRadius: 10,
              background: 'rgba(13, 17, 27, 0.96)',
              border: '1px solid rgba(56, 189, 248, 0.45)',
              backdropFilter: 'blur(14px)',
              boxShadow: '0 8px 26px rgba(0, 0, 0, 0.5)',
              fontSize: 10.5,
              fontFamily: 'var(--font-mono, monospace)',
              color: '#e2e8f0',
              flexWrap: 'wrap',
              justifyContent: 'center',
            }}
          >
            <span style={{ color: '#7dd3fc', fontWeight: 700, fontSize: 10.5 }}>
              {patternMode === 'linear' ? 'Grid' : 'Polar'}
            </span>

            {patternMode === 'linear' ? (
              <>
                <span style={{ color: '#94a3b8' }}>Cols</span>
                <input
                  type="number"
                  min={1}
                  max={24}
                  value={linCountX}
                  onChange={(e) =>
                    setLinCountX(Math.max(1, Math.min(24, parseInt(e.target.value, 10) || 1)))
                  }
                  style={{
                    width: 38,
                    padding: '2px 4px',
                    borderRadius: 5,
                    border: '1px solid rgba(255,255,255,0.16)',
                    background: 'rgba(8,11,18,0.88)',
                    color: '#f8fafc',
                    fontFamily: 'inherit',
                    fontSize: 11,
                    textAlign: 'right',
                    outline: 'none',
                  }}
                  title="Columns along U"
                />
                <span style={{ color: '#64748b' }}>×</span>
                <span style={{ color: '#94a3b8' }}>Rows</span>
                <input
                  type="number"
                  min={1}
                  max={24}
                  value={linCountY}
                  onChange={(e) =>
                    setLinCountY(Math.max(1, Math.min(24, parseInt(e.target.value, 10) || 1)))
                  }
                  style={{
                    width: 38,
                    padding: '2px 4px',
                    borderRadius: 5,
                    border: '1px solid rgba(255,255,255,0.16)',
                    background: 'rgba(8,11,18,0.88)',
                    color: '#f8fafc',
                    fontFamily: 'inherit',
                    fontSize: 11,
                    textAlign: 'right',
                    outline: 'none',
                  }}
                  title="Rows along V"
                />
                <span style={{ color: '#94a3b8' }}>dU</span>
                <input
                  type="number"
                  step={1}
                  value={linSpacingX}
                  onChange={(e) => setLinSpacingX(parseFloat(e.target.value) || 0)}
                  style={{
                    width: 48,
                    padding: '2px 4px',
                    borderRadius: 5,
                    border: '1px solid rgba(255,255,255,0.16)',
                    background: 'rgba(8,11,18,0.88)',
                    color: '#f8fafc',
                    fontFamily: 'inherit',
                    fontSize: 11,
                    textAlign: 'right',
                    outline: 'none',
                  }}
                  title="Horizontal spacing (mm)"
                />
                <span style={{ color: '#94a3b8' }}>dV</span>
                <input
                  type="number"
                  step={1}
                  value={linSpacingY}
                  onChange={(e) => setLinSpacingY(parseFloat(e.target.value) || 0)}
                  style={{
                    width: 48,
                    padding: '2px 4px',
                    borderRadius: 5,
                    border: '1px solid rgba(255,255,255,0.16)',
                    background: 'rgba(8,11,18,0.88)',
                    color: '#f8fafc',
                    fontFamily: 'inherit',
                    fontSize: 11,
                    textAlign: 'right',
                    outline: 'none',
                  }}
                  title="Vertical spacing (mm)"
                />
                <span style={{ color: '#64748b', fontSize: 10 }}>mm</span>
              </>
            ) : (
              <>
                <span style={{ color: '#94a3b8' }}>Count</span>
                <input
                  type="number"
                  min={2}
                  max={36}
                  value={circCount}
                  onChange={(e) =>
                    setCircCount(Math.max(2, Math.min(36, parseInt(e.target.value, 10) || 2)))
                  }
                  style={{
                    width: 40,
                    padding: '2px 4px',
                    borderRadius: 5,
                    border: '1px solid rgba(255,255,255,0.16)',
                    background: 'rgba(8,11,18,0.88)',
                    color: '#f8fafc',
                    fontFamily: 'inherit',
                    fontSize: 11,
                    textAlign: 'right',
                    outline: 'none',
                  }}
                  title="Total copies around circle (including original)"
                />
                <span style={{ color: '#94a3b8' }}>Center</span>
                <input
                  type="number"
                  step={1}
                  value={circCenterU}
                  onChange={(e) => setCircCenterU(parseFloat(e.target.value) || 0)}
                  style={{
                    width: 44,
                    padding: '2px 4px',
                    borderRadius: 5,
                    border: '1px solid rgba(255,255,255,0.16)',
                    background: 'rgba(8,11,18,0.88)',
                    color: '#f8fafc',
                    fontFamily: 'inherit',
                    fontSize: 11,
                    textAlign: 'right',
                    outline: 'none',
                  }}
                  title="Pattern center U (mm)"
                />
                <span style={{ color: '#64748b' }}>,</span>
                <input
                  type="number"
                  step={1}
                  value={circCenterV}
                  onChange={(e) => setCircCenterV(parseFloat(e.target.value) || 0)}
                  style={{
                    width: 44,
                    padding: '2px 4px',
                    borderRadius: 5,
                    border: '1px solid rgba(255,255,255,0.16)',
                    background: 'rgba(8,11,18,0.88)',
                    color: '#f8fafc',
                    fontFamily: 'inherit',
                    fontSize: 11,
                    textAlign: 'right',
                    outline: 'none',
                  }}
                  title="Pattern center V (mm)"
                />
                <span style={{ color: '#94a3b8' }}>Angle</span>
                <input
                  type="number"
                  step={15}
                  min={-360}
                  max={360}
                  value={circAngleDeg}
                  onChange={(e) => setCircAngleDeg(parseFloat(e.target.value) || 360)}
                  style={{
                    width: 46,
                    padding: '2px 4px',
                    borderRadius: 5,
                    border: '1px solid rgba(255,255,255,0.16)',
                    background: 'rgba(8,11,18,0.88)',
                    color: '#f8fafc',
                    fontFamily: 'inherit',
                    fontSize: 11,
                    textAlign: 'right',
                    outline: 'none',
                  }}
                  title="Total angular sweep (degrees)"
                />
                <span style={{ color: '#64748b' }}>°</span>
                <button
                  type="button"
                  onClick={() => setCircRotateCopies((v) => !v)}
                  title="Rotate shape orientation with each angular step"
                  style={{
                    padding: '2px 6px',
                    borderRadius: 5,
                    border: circRotateCopies
                      ? '1px solid rgba(56, 189, 248, 0.55)'
                      : '1px solid rgba(255,255,255,0.12)',
                    background: circRotateCopies
                      ? 'rgba(56, 189, 248, 0.2)'
                      : 'rgba(255,255,255,0.04)',
                    color: circRotateCopies ? '#7dd3fc' : '#94a3b8',
                    fontSize: 10,
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  Rot
                </button>
              </>
            )}

            <button
              type="submit"
              disabled={patternPreviewShapes.length === 0}
              title={`Add ${patternPreviewShapes.length} patterned shape${patternPreviewShapes.length === 1 ? '' : 's'} (Undo removes entire batch)`}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 3,
                padding: '3px 8px',
                borderRadius: 6,
                border: 'none',
                background:
                  patternPreviewShapes.length === 0
                    ? 'rgba(71, 85, 105, 0.5)'
                    : '#0ea5e9',
                color: '#0b1120',
                fontSize: 10.5,
                fontWeight: 700,
                cursor: patternPreviewShapes.length === 0 ? 'not-allowed' : 'pointer',
              }}
            >
              <Check size={11} strokeWidth={2.8} />
              <span>Apply (+{patternPreviewShapes.length})</span>
            </button>

            <button
              type="button"
              onClick={() => setPatternMode(null)}
              title="Close pattern popover (Esc)"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                padding: '2px 4px',
                borderRadius: 5,
                border: '1px solid rgba(255,255,255,0.12)',
                background: 'rgba(255,255,255,0.04)',
                color: '#94a3b8',
                cursor: 'pointer',
              }}
            >
              <X size={11} />
            </button>
          </form>
        )}

        {/* Compact Constraint & Modify Strip (appears when >= 1 shape is drawn or selected) */}
        {activeTargetShape && (
          <div
            role="region"
            aria-label="Sketch Constraints and Modify Tools"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 5,
              padding: '4px 8px',
              borderRadius: 10,
              background: 'rgba(15, 19, 29, 0.92)',
              border:
                solveResult.status === 'over-constrained'
                  ? '1px solid rgba(244, 63, 94, 0.5)'
                  : solveResult.status === 'fully-constrained'
                    ? '1px solid rgba(16, 185, 129, 0.45)'
                    : '1px solid rgba(148, 163, 184, 0.25)',
              backdropFilter: 'blur(12px)',
              boxShadow: '0 8px 24px rgba(0, 0, 0, 0.42)',
              flexWrap: 'wrap',
              justifyContent: 'center',
              maxWidth: '100%',
            }}
          >
            {/* Live DOF Status Badge */}
            <span
              className="tabular-nums"
              title={
                solveResult.status === 'over-constrained'
                  ? `Conflicting or redundant constraints (${solveResult.violatedIds.length} violated)`
                  : solveResult.status === 'fully-constrained'
                    ? 'All sketch degrees of freedom are locked (0 DOF)'
                    : `${solveResult.dof} free degrees of freedom remaining`
              }
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '2px 7px',
                borderRadius: 6,
                fontSize: 10.5,
                fontWeight: 700,
                fontFamily: 'var(--font-mono, monospace)',
                whiteSpace: 'nowrap',
                background:
                  solveResult.status === 'over-constrained'
                    ? 'rgba(244, 63, 94, 0.18)'
                    : solveResult.status === 'fully-constrained'
                      ? 'rgba(16, 185, 129, 0.16)'
                      : 'rgba(148, 163, 184, 0.14)',
                border:
                  solveResult.status === 'over-constrained'
                    ? '1px solid rgba(244, 63, 94, 0.45)'
                    : solveResult.status === 'fully-constrained'
                      ? '1px solid rgba(16, 185, 129, 0.45)'
                      : '1px solid rgba(148, 163, 184, 0.28)',
                color:
                  solveResult.status === 'over-constrained'
                    ? '#fda4af'
                    : solveResult.status === 'fully-constrained'
                      ? '#6ee7b7'
                      : '#cbd5e1',
              }}
            >
              {solveResult.status === 'over-constrained'
                ? 'Conflict'
                : solveResult.status === 'fully-constrained'
                  ? 'Fully Constrained ✓'
                  : `Under (${solveResult.dof} DOF)`}
            </span>

            <div
              style={{
                width: 1,
                height: 16,
                background: 'rgba(255, 255, 255, 0.1)',
                margin: '0 1px',
              }}
            />

            {/* Construction Geometry Toggle */}
            <ConstraintPillButton
              active={Boolean(activeTargetShape.construction)}
              accent="cyan"
              onClick={handleToggleConstruction}
              title="Toggle Construction Geometry (X) — dashed cyan guide excluded from 3D extrude/revolve"
              icon={<ConstructionDashIcon size={11} />}
              label="Construction"
            />

            {/* 1-Click Constraints */}
            <ConstraintPillButton
              active={hasFixOriginOnTarget}
              accent="emerald"
              onClick={handleToggleFixOrigin}
              title="Lock shape center to Sketch Origin (0, 0)"
              icon={<Crosshair size={11} />}
              label="Fix Origin (0,0)"
            />

            <ConstraintPillButton
              active={hasSizeLockOnTarget}
              accent="amber"
              onClick={handleToggleLockSize}
              title="Lock shape size / diameter dimension"
              icon={<Lock size={11} />}
              label="Lock Size / Ø"
            />

            {activeTargetShape.kind === 'polyline' && (
              <ConstraintPillButton
                active={false}
                accent="emerald"
                onClick={handleAutoSnapHV}
                title="Auto-detect and lock near-horizontal / near-vertical polyline segments"
                icon={<Sparkles size={11} />}
                label="Auto-Snap H/V"
              />
            )}

            {pairTargetShapes && (
              <>
                <ConstraintPillButton
                  active={hasConcentricOnPair}
                  accent="emerald"
                  onClick={handleToggleConcentric}
                  title="Make 2 shapes concentric (Shift-click 2 shapes in Select mode, or targets last 2 shapes)"
                  label="Concentric ◎"
                />
                <ConstraintPillButton
                  active={hasEqualOnPair}
                  accent="amber"
                  onClick={handleToggleEqual}
                  title="Equalize size/radius between 2 shapes (Shift-click 2 shapes in Select mode, or targets last 2 shapes)"
                  label="Equal ="
                />
              </>
            )}

            <div
              style={{
                width: 1,
                height: 16,
                background: 'rgba(255, 255, 255, 0.1)',
                margin: '0 1px',
              }}
            />

            {/* Modify Tools: Offset (+2mm / -2mm) & Mirror X / Y */}
            <span
              style={{
                fontSize: 10,
                fontWeight: 600,
                color: '#64748b',
                textTransform: 'uppercase',
                letterSpacing: '0.04em',
              }}
            >
              Offset
            </span>
            <ConstraintPillButton
              active={false}
              accent="slate"
              onClick={() => handleOffsetShape(2)}
              title="Create outward offset copy (+2mm)"
              label="+2mm"
            />
            <ConstraintPillButton
              active={false}
              accent="slate"
              disabled={!canInset2mm}
              onClick={() => handleOffsetShape(-2)}
              title={
                canInset2mm
                  ? 'Create inward offset copy (-2mm)'
                  : 'Shape too small to inset by -2mm'
              }
              label="-2mm"
            />

            <ConstraintPillButton
              active={false}
              accent="slate"
              onClick={() => handleMirrorShape('U')}
              title="Mirror copy across X (U) axis (Y → −Y)"
              icon={<FlipVertical2 size={11} />}
              label="Mirror X"
            />
            <ConstraintPillButton
              active={false}
              accent="slate"
              onClick={() => handleMirrorShape('V')}
              title="Mirror copy across Y (V) axis (X → −X)"
              icon={<FlipHorizontal2 size={11} />}
              label="Mirror Y"
            />

            <ConstraintPillButton
              active={patternMode === 'linear'}
              accent="cyan"
              onClick={() =>
                setPatternMode((prev) => (prev === 'linear' ? null : 'linear'))
              }
              title="Linear Pattern (1D / 2D Grid) of selected shape"
              icon={<Grid3X3 size={11} />}
              label="Grid"
            />
            <ConstraintPillButton
              active={patternMode === 'circular'}
              accent="cyan"
              onClick={() =>
                setPatternMode((prev) => (prev === 'circular' ? null : 'circular'))
              }
              title="Circular / Bolt-Circle Pattern around center point"
              icon={<RotateCw size={11} />}
              label="Polar"
            />

            {constraints.length > 0 && (
              <button
                type="button"
                onClick={handleClearConstraints}
                title={`Clear all ${constraints.length} sketch constraint${constraints.length > 1 ? 's' : ''}`}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 2,
                  padding: '2px 5px',
                  borderRadius: 5,
                  border: '1px solid rgba(244, 63, 94, 0.25)',
                  background: 'rgba(244, 63, 94, 0.08)',
                  color: '#fda4af',
                  fontSize: 10,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                <X size={10} />
                <span>{constraints.length}</span>
              </button>
            )}
          </div>
        )}

        {/* Quick Exact Dimension Entry Pill (for newly placed or selected shape) */}
        {selectedShape && (
          <QuickDimensionBar
            shape={selectedShape}
            onUpdate={(updater) => updateShapeById(selectedShape.id, updater)}
            onDelete={() => deleteShapeById(selectedShape.id)}
            onClose={() => setSelectedShapeId(null)}
          />
        )}

        {/* Finish / Extrude / Revolve Bar */}
        {validShapes.length === 0 ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              padding: '7px 14px',
              borderRadius: 999,
              background: 'var(--bg-glass-strong, rgba(15, 19, 29, 0.9))',
              border: '1px solid var(--border-subtle, rgba(255,255,255,0.13))',
              backdropFilter: 'blur(14px)',
              boxShadow: 'var(--shadow-float, 0 12px 36px rgba(0,0,0,0.5))',
              fontSize: 11.5,
              color: '#94a3b8',
            }}
          >
            <span style={{ color: '#e2e8f0', fontWeight: 500 }}>
              {draft?.kind === 'line'
                ? draft.points.length < 3
                  ? `Placed ${draft.points.length} pt${draft.points.length > 1 ? 's' : ''} — click to add vertices`
                  : 'Click the green start ring (or press Enter) to close loop'
                : draft?.kind === 'spline'
                  ? draft.points.length < 3
                    ? `Spline: ${draft.points.length} ctrl pt${draft.points.length > 1 ? 's' : ''} — click to add control points`
                    : 'Click the green start ring (or press Enter) to close smooth spline'
                  : draft?.kind === 'arc'
                    ? !draft.end
                      ? '3-Pt Arc: click End point'
                      : '3-Pt Arc: click Midpoint bulge to set curvature'
                    : session.shapes.length > 0
                      ? 'Only construction / open guide shapes — draw a closed profile or toggle Construction off'
                      : 'Click on the plane to draw a closed profile'}
            </span>
            <span style={{ opacity: 0.4 }}>·</span>
            <span>Right-drag pan/orbit · Wheel zoom</span>
          </div>
        ) : (
          <div
            role="region"
            aria-label="Finish Sketch and Extrude or Revolve"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              padding: '8px 12px',
              borderRadius: 13,
              background: 'var(--bg-glass-strong, rgba(15, 19, 29, 0.94))',
              border: isCutMode
                ? '1px solid rgba(244, 63, 94, 0.45)'
                : isRevolveMode
                  ? '1px solid rgba(168, 85, 247, 0.48)'
                  : '1px solid rgba(79, 142, 247, 0.42)',
              backdropFilter: 'blur(16px)',
              boxShadow: 'var(--shadow-float, 0 12px 36px rgba(0,0,0,0.55))',
              flexWrap: 'wrap',
              justifyContent: 'center',
            }}
          >
            {/* Profile Count Pill */}
            <span
              className="tabular-nums"
              style={{
                fontSize: 11,
                fontWeight: 600,
                fontFamily: 'var(--font-mono, monospace)',
                padding: '3px 7px',
                borderRadius: 6,
                background: 'rgba(255, 255, 255, 0.06)',
                color: '#cbd5e1',
              }}
            >
              {validShapes.length} profile{validShapes.length > 1 ? 's' : ''}
            </span>

            {/* Operation Mode Segmented Selector */}
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 2,
                padding: 2,
                borderRadius: 8,
                background: 'rgba(13, 16, 23, 0.85)',
                border: '1px solid rgba(255, 255, 255, 0.09)',
              }}
            >
              <ModeButton
                active={finishOp === 'new-part'}
                accent="blue"
                onClick={() => setFinishOp('new-part')}
                icon={<Layers size={12} />}
                label="New Part"
              />
              {hasHostPart && (
                <>
                  <ModeButton
                    active={finishOp === 'add'}
                    accent="emerald"
                    onClick={() => setFinishOp('add')}
                    icon={<Plus size={12} />}
                    label="+ Add"
                  />
                  <ModeButton
                    active={finishOp === 'cut'}
                    accent="rose"
                    onClick={() => setFinishOp('cut')}
                    icon={<Scissors size={12} />}
                    label="− Cut"
                  />
                </>
              )}
              <ModeButton
                active={finishOp === 'revolve'}
                accent="violet"
                onClick={() => setFinishOp('revolve')}
                icon={<RotateCw size={12} />}
                label={`Revolve ${formatDim(revolveAngleDeg)}°`}
              />
            </div>

            {/* Depth / Height Slider OR Revolve Angle Selector */}
            {isRevolveMode ? (
              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 600,
                    color: '#94a3b8',
                    textTransform: 'uppercase',
                    letterSpacing: '0.04em',
                  }}
                >
                  Angle
                </span>
                {([360, 180] as const).map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => applyRevolveAngleDeg(preset)}
                    style={{
                      padding: '2.5px 6px',
                      borderRadius: 5,
                      border:
                        Math.abs(revolveAngleDeg - preset) < 0.01
                          ? '1px solid rgba(192, 132, 252, 0.6)'
                          : '1px solid rgba(255, 255, 255, 0.1)',
                      background:
                        Math.abs(revolveAngleDeg - preset) < 0.01
                          ? 'rgba(168, 85, 247, 0.24)'
                          : 'rgba(255, 255, 255, 0.04)',
                      color:
                        Math.abs(revolveAngleDeg - preset) < 0.01
                          ? '#e9d5ff'
                          : '#94a3b8',
                      fontFamily: 'var(--font-mono, monospace)',
                      fontSize: 10.5,
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    {preset}°
                  </button>
                ))}
                <div
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    background: '#0d1017',
                    border: '1px solid rgba(192, 132, 252, 0.35)',
                    borderRadius: 6,
                    padding: '3px 7px',
                    gap: 2,
                  }}
                >
                  <input
                    type="number"
                    min={5}
                    max={360}
                    step={5}
                    value={revolveAngleText}
                    onChange={(e) => {
                      setRevolveAngleText(e.target.value);
                      const parsed = parseFloat(e.target.value);
                      if (Number.isFinite(parsed) && parsed >= 5 && parsed <= 360) {
                        setRevolveAngleDeg(parsed);
                      }
                    }}
                    onBlur={() => applyRevolveAngleDeg(revolveAngleDeg)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        const parsed = parseFloat(revolveAngleText);
                        const finalAngle =
                          Number.isFinite(parsed)
                            ? Math.max(5, Math.min(360, parsed))
                            : revolveAngleDeg;
                        onFinishSketch('revolve', heightMm, {
                          revolveAngleDeg: finalAngle,
                        });
                      }
                    }}
                    aria-label="Revolve angle in degrees"
                    style={{
                      width: 38,
                      background: 'transparent',
                      border: 'none',
                      outline: 'none',
                      color: '#d8b4fe',
                      fontFamily: 'var(--font-mono, monospace)',
                      fontSize: 12,
                      fontWeight: 600,
                      textAlign: 'right',
                    }}
                  />
                  <span
                    style={{
                      fontSize: 11,
                      color: '#64748b',
                      fontFamily: 'var(--font-mono, monospace)',
                    }}
                  >
                    °
                  </span>
                </div>
              </div>
            ) : (
              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                }}
              >
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 600,
                    color: '#94a3b8',
                    textTransform: 'uppercase',
                    letterSpacing: '0.04em',
                  }}
                >
                  {isCutMode ? 'Depth' : 'Height'}
                </span>
                <input
                  type="range"
                  min={1}
                  max={100}
                  step={0.5}
                  value={Math.min(100, Math.max(1, heightMm))}
                  onChange={(e) => applyHeightMm(parseFloat(e.target.value))}
                  className={`forma-slider ${isCutMode ? 'forma-slider--amber' : ''}`}
                  style={
                    {
                      width: 96,
                      '--slider-pct': `${sliderPct}%`,
                    } as React.CSSProperties
                  }
                  aria-label={isCutMode ? 'Cut depth in mm' : 'Extrude height in mm'}
                />
                <div
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    background: '#0d1017',
                    border: '1px solid rgba(255, 255, 255, 0.14)',
                    borderRadius: 6,
                    padding: '3px 7px',
                    gap: 3,
                  }}
                >
                  {isCutMode && (
                    <Minus size={10} style={{ color: '#fb7185', flexShrink: 0 }} />
                  )}
                  <input
                    type="number"
                    min={0.1}
                    max={2000}
                    step={1}
                    value={heightText}
                    onChange={(e) => {
                      setHeightText(e.target.value);
                      const parsed = parseFloat(e.target.value);
                      if (Number.isFinite(parsed) && parsed > 0) {
                        setHeightMm(parsed);
                      }
                    }}
                    onBlur={() => applyHeightMm(heightMm)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        const parsed = parseFloat(heightText);
                        const finalH =
                          Number.isFinite(parsed) && parsed > 0 ? parsed : heightMm;
                        onFinishSketch(finishOp, finalH);
                      }
                    }}
                    style={{
                      width: 44,
                      background: 'transparent',
                      border: 'none',
                      outline: 'none',
                      color: isCutMode ? '#fda4af' : '#93c5fd',
                      fontFamily: 'var(--font-mono, monospace)',
                      fontSize: 12,
                      fontWeight: 600,
                      textAlign: 'right',
                    }}
                  />
                  <span
                    style={{
                      fontSize: 10.5,
                      color: '#64748b',
                      fontFamily: 'var(--font-mono, monospace)',
                    }}
                  >
                    mm
                  </span>
                </div>
              </div>
            )}

            {/* Prominent Extrude / Revolve CTA */}
            <button
              type="button"
              onClick={() =>
                finishOp === 'revolve'
                  ? onFinishSketch('revolve', heightMm, { revolveAngleDeg })
                  : onFinishSketch(finishOp, heightMm)
              }
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '6px 13px',
                borderRadius: 8,
                border: 'none',
                background: isRevolveMode
                  ? 'linear-gradient(135deg, #a855f7 0%, #7c3aed 100%)'
                  : isCutMode
                    ? 'linear-gradient(135deg, #f43f5e 0%, #e11d48 100%)'
                    : finishOp === 'add'
                      ? 'linear-gradient(135deg, #10b981 0%, #059669 100%)'
                      : 'linear-gradient(135deg, #4f8ef7 0%, #2563eb 100%)',
                color: '#ffffff',
                fontSize: 12,
                fontWeight: 600,
                cursor: 'pointer',
                boxShadow: isRevolveMode
                  ? '0 4px 16px rgba(168, 85, 247, 0.38)'
                  : isCutMode
                    ? '0 4px 16px rgba(244, 63, 94, 0.35)'
                    : finishOp === 'add'
                      ? '0 4px 16px rgba(16, 185, 129, 0.35)'
                      : '0 4px 16px rgba(79, 142, 247, 0.38)',
                whiteSpace: 'nowrap',
              }}
            >
              <Check size={14} strokeWidth={2.5} />
              <span>{finishLabel}</span>
              <kbd
                style={{
                  fontSize: 9.5,
                  fontFamily: 'var(--font-mono, monospace)',
                  padding: '1px 4px',
                  borderRadius: 3,
                  background: 'rgba(255, 255, 255, 0.2)',
                  color: '#ffffff',
                }}
              >
                ↵
              </kbd>
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------
// Sub-components: InlineDimBadge, ConstraintPillButton, ModeButton & QuickDimensionBar
// ---------------------------------------------------------------------------

const InlineDimBadge: React.FC<{
  shape: Extract<SketchShape, { kind: 'rect' | 'circle' | 'slot' | 'polygon' }>;
  posPx: [number, number];
  editing: boolean;
  onStartEdit: () => void;
  onStopEdit: () => void;
  onUpdate: (updater: (prev: SketchShape) => SketchShape) => void;
}> = ({ shape, posPx, editing, onStartEdit, onStopEdit, onUpdate }) => {
  const [valA, setValA] = useState<string>('');
  const [valB, setValB] = useState<string>('');

  useEffect(() => {
    if (!editing) return;
    if (shape.kind === 'rect') {
      setValA(formatDim(shape.w));
      setValB(formatDim(shape.h));
    } else if (shape.kind === 'circle') {
      setValA(formatDim(shape.r * 2));
      setValB('');
    } else if (shape.kind === 'slot') {
      setValA(formatDim(shape.length));
      setValB(formatDim(shape.width));
    } else if (shape.kind === 'polygon') {
      setValA(formatDim(shape.r));
      setValB('');
    }
  }, [editing, shape]);

  const commitAndClose = () => {
    const a = parseFloat(valA);
    const b = parseFloat(valB);
    if (shape.kind === 'rect') {
      onUpdate((p) =>
        p.kind === 'rect'
          ? {
              ...p,
              w: Number.isFinite(a) && a >= 0.5 ? cleanFloat(a) : p.w,
              h: Number.isFinite(b) && b >= 0.5 ? cleanFloat(b) : p.h,
            }
          : p
      );
    } else if (shape.kind === 'circle') {
      if (Number.isFinite(a) && a >= 0.5) {
        onUpdate((p) =>
          p.kind === 'circle' ? { ...p, r: cleanFloat(a / 2) } : p
        );
      }
    } else if (shape.kind === 'slot') {
      onUpdate((p) =>
        p.kind === 'slot'
          ? {
              ...p,
              length: Number.isFinite(a) && a >= 1 ? cleanFloat(a) : p.length,
              width: Number.isFinite(b) && b >= 1 ? cleanFloat(b) : p.width,
            }
          : p
      );
    } else if (shape.kind === 'polygon') {
      if (Number.isFinite(a) && a >= 0.5) {
        onUpdate((p) =>
          p.kind === 'polygon' ? { ...p, r: cleanFloat(a) } : p
        );
      }
    }
    onStopEdit();
  };

  if (!editing) {
    return (
      <button
        type="button"
        data-sketch-ui="true"
        onClick={(e) => {
          e.stopPropagation();
          onStartEdit();
        }}
        title="Click to type exact dimension (mm)"
        style={{
          position: 'absolute',
          left: posPx[0],
          top: posPx[1] - 16,
          transform: 'translate(-50%, -50%)',
          pointerEvents: 'auto',
          padding: '2px 8px',
          borderRadius: 5,
          background: 'rgba(13, 16, 23, 0.92)',
          border: '1px solid rgba(245, 158, 11, 0.72)',
          color: '#fcd34d',
          fontFamily: 'var(--font-mono, JetBrains Mono, ui-monospace, monospace)',
          fontSize: 10.5,
          fontWeight: 700,
          whiteSpace: 'nowrap',
          cursor: 'text',
          boxShadow: '0 4px 14px rgba(0, 0, 0, 0.45)',
        }}
      >
        {shapeDimensionSummary(shape)}
      </button>
    );
  }

  const labelA =
    shape.kind === 'rect'
      ? 'W'
      : shape.kind === 'circle'
        ? 'Ø'
        : shape.kind === 'slot'
          ? 'L'
          : 'R';
  const labelB = shape.kind === 'rect' ? 'H' : shape.kind === 'slot' ? 'W' : null;

  return (
    <form
      data-sketch-ui="true"
      onSubmit={(e) => {
        e.preventDefault();
        commitAndClose();
      }}
      onClick={(e) => e.stopPropagation()}
      style={{
        position: 'absolute',
        left: posPx[0],
        top: posPx[1] - 18,
        transform: 'translate(-50%, -50%)',
        pointerEvents: 'auto',
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        padding: '3px 6px',
        borderRadius: 6,
        background: 'rgba(13, 16, 23, 0.96)',
        border: '1px solid rgba(245, 158, 11, 0.85)',
        boxShadow: '0 6px 20px rgba(0, 0, 0, 0.55)',
        fontFamily: 'var(--font-mono, JetBrains Mono, ui-monospace, monospace)',
        fontSize: 11,
      }}
    >
      <span style={{ color: '#94a3b8', fontWeight: 700 }}>{labelA}</span>
      <input
        type="number"
        step={0.5}
        autoFocus
        value={valA}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setValA(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            onStopEdit();
          }
        }}
        style={{
          width: 48,
          background: '#161b26',
          border: '1px solid rgba(245, 158, 11, 0.45)',
          borderRadius: 4,
          padding: '1px 4px',
          color: '#fcd34d',
          fontFamily: 'inherit',
          fontSize: 11,
          fontWeight: 700,
          textAlign: 'right',
          outline: 'none',
        }}
      />
      {labelB && (
        <>
          <span style={{ color: '#94a3b8', fontWeight: 700 }}>× {labelB}</span>
          <input
            type="number"
            step={0.5}
            value={valB}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setValB(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                onStopEdit();
              }
            }}
            style={{
              width: 48,
              background: '#161b26',
              border: '1px solid rgba(245, 158, 11, 0.45)',
              borderRadius: 4,
              padding: '1px 4px',
              color: '#fcd34d',
              fontFamily: 'inherit',
              fontSize: 11,
              fontWeight: 700,
              textAlign: 'right',
              outline: 'none',
            }}
          />
        </>
      )}
      <span style={{ fontSize: 9.5, color: '#64748b' }}>mm</span>
      <button
        type="submit"
        title="Apply dimension (Enter)"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '2px 4px',
          borderRadius: 4,
          border: 'none',
          background: '#f59e0b',
          color: '#0d1017',
          cursor: 'pointer',
        }}
      >
        <Check size={11} strokeWidth={2.8} />
      </button>
    </form>
  );
};

const ConstraintPillButton: React.FC<{
  active: boolean;
  accent: 'emerald' | 'amber' | 'slate' | 'cyan';
  disabled?: boolean;
  icon?: React.ReactNode;
  label: string;
  title: string;
  onClick: () => void;
}> = ({ active, accent, disabled = false, icon, label, title, onClick }) => {
  const palette = {
    emerald: {
      activeBg: 'rgba(16, 185, 129, 0.22)',
      activeBorder: 'rgba(16, 185, 129, 0.55)',
      activeColor: '#6ee7b7',
    },
    amber: {
      activeBg: 'rgba(245, 158, 11, 0.2)',
      activeBorder: 'rgba(245, 158, 11, 0.55)',
      activeColor: '#fcd34d',
    },
    slate: {
      activeBg: 'rgba(148, 163, 184, 0.2)',
      activeBorder: 'rgba(148, 163, 184, 0.45)',
      activeColor: '#e2e8f0',
    },
    cyan: {
      activeBg: 'rgba(56, 189, 248, 0.22)',
      activeBorder: 'rgba(56, 189, 248, 0.6)',
      activeColor: '#7dd3fc',
    },
  }[accent];

  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      title={title}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        padding: '3px 7px',
        borderRadius: 6,
        border: active
          ? `1px solid ${palette.activeBorder}`
          : '1px solid rgba(255, 255, 255, 0.1)',
        background: active ? palette.activeBg : 'rgba(255, 255, 255, 0.04)',
        color: disabled
          ? '#475569'
          : active
            ? palette.activeColor
            : '#cbd5e1',
        fontSize: 10.5,
        fontWeight: active ? 600 : 500,
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.5 : 1,
        whiteSpace: 'nowrap',
        transition: 'all 120ms ease',
      }}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
};

const ModeButton: React.FC<{
  active: boolean;
  accent: 'blue' | 'emerald' | 'rose' | 'violet';
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
}> = ({ active, accent, icon, label, onClick }) => {
  const stylesByAccent = {
    blue: {
      bg: 'rgba(79, 142, 247, 0.22)',
      border: 'rgba(79, 142, 247, 0.5)',
      color: '#bfdbfe',
    },
    emerald: {
      bg: 'rgba(16, 185, 129, 0.2)',
      border: 'rgba(16, 185, 129, 0.5)',
      color: '#a7f3d0',
    },
    rose: {
      bg: 'rgba(244, 63, 94, 0.2)',
      border: 'rgba(244, 63, 94, 0.5)',
      color: '#fecdd3',
    },
    violet: {
      bg: 'rgba(168, 85, 247, 0.24)',
      border: 'rgba(192, 132, 252, 0.55)',
      color: '#e9d5ff',
    },
  }[accent];

  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        padding: '4px 8px',
        borderRadius: 6,
        border: active
          ? `1px solid ${stylesByAccent.border}`
          : '1px solid transparent',
        background: active ? stylesByAccent.bg : 'transparent',
        color: active ? stylesByAccent.color : '#94a3b8',
        fontSize: 11.5,
        fontWeight: active ? 600 : 500,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      }}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
};

const DimField: React.FC<{
  label: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  onCommit: (nextVal: number) => void;
}> = ({ label, value, min, max, step = 0.5, unit = 'mm', onCommit }) => {
  const [text, setText] = useState(() => formatDim(value));

  useEffect(() => {
    setText(formatDim(value));
  }, [value]);

  const commit = (raw: string) => {
    const parsed = parseFloat(raw);
    if (!Number.isFinite(parsed)) {
      setText(formatDim(value));
      return;
    }
    let clamped = min !== undefined ? Math.max(min, parsed) : parsed;
    if (max !== undefined) clamped = Math.min(max, clamped);
    onCommit(cleanFloat(clamped));
  };

  return (
    <label
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        fontSize: 11,
        color: '#94a3b8',
      }}
    >
      <span style={{ fontWeight: 600 }}>{label}</span>
      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          background: '#0d1017',
          border: '1px solid rgba(255, 255, 255, 0.14)',
          borderRadius: 5,
          padding: '2px 5px',
          gap: 2,
        }}
      >
        <input
          type="number"
          step={step}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            const p = parseFloat(e.target.value);
            if (
              Number.isFinite(p) &&
              (min === undefined || p >= min) &&
              (max === undefined || p <= max)
            ) {
              onCommit(cleanFloat(p));
            }
          }}
          onBlur={() => commit(text)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              commit(text);
              e.currentTarget.blur();
            }
          }}
          style={{
            width: 44,
            background: 'transparent',
            border: 'none',
            outline: 'none',
            color: '#fcd34d',
            fontFamily: 'var(--font-mono, monospace)',
            fontSize: 11.5,
            fontWeight: 600,
            textAlign: 'right',
          }}
        />
        {unit && <span style={{ fontSize: 9.5, color: '#64748b' }}>{unit}</span>}
      </span>
    </label>
  );
};

const QuickDimensionBar: React.FC<{
  shape: SketchShape;
  onUpdate: (updater: (prev: SketchShape) => SketchShape) => void;
  onDelete: () => void;
  onClose: () => void;
}> = ({ shape, onUpdate, onDelete, onClose }) => {
  const kindBadge =
    shape.kind === 'rect'
      ? 'Rect'
      : shape.kind === 'circle'
        ? 'Circle'
        : shape.kind === 'slot'
          ? 'Slot'
          : shape.kind === 'polygon'
            ? `${shape.sides}-gon`
            : shape.kind === 'spline'
              ? `Spline (${shape.points.length} pts)`
              : shape.kind === 'arc'
                ? '3-Pt Arc'
                : `Polyline (${shape.points.length} pts)`;

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '5px 10px',
        borderRadius: 10,
        background: 'rgba(15, 19, 29, 0.92)',
        border: shape.construction
          ? '1px solid rgba(56, 189, 248, 0.5)'
          : '1px solid rgba(245, 158, 11, 0.42)',
        backdropFilter: 'blur(12px)',
        boxShadow: '0 8px 24px rgba(0, 0, 0, 0.45)',
        flexWrap: 'wrap',
      }}
    >
      <span
        style={{
          fontSize: 10.5,
          fontWeight: 700,
          textTransform: 'uppercase',
          letterSpacing: '0.05em',
          color: shape.construction ? '#7dd3fc' : '#fbbf24',
          padding: '2px 6px',
          borderRadius: 4,
          background: shape.construction
            ? 'rgba(56, 189, 248, 0.14)'
            : 'rgba(245, 158, 11, 0.14)',
        }}
      >
        {kindBadge}
      </span>

      {shape.kind === 'rect' && (
        <>
          <DimField
            label="W"
            value={shape.w}
            min={0.5}
            onCommit={(w) =>
              onUpdate((p) => (p.kind === 'rect' ? { ...p, w } : p))
            }
          />
          <DimField
            label="H"
            value={shape.h}
            min={0.5}
            onCommit={(h) =>
              onUpdate((p) => (p.kind === 'rect' ? { ...p, h } : p))
            }
          />
          <DimField
            label="R"
            value={shape.cornerR ?? 0}
            min={0}
            onCommit={(cornerR) =>
              onUpdate((p) =>
                p.kind === 'rect'
                  ? { ...p, cornerR: cornerR > 0 ? cornerR : undefined }
                  : p
              )
            }
          />
          <DimField
            label="X"
            value={shape.cx}
            onCommit={(cx) =>
              onUpdate((p) => (p.kind === 'rect' ? { ...p, cx } : p))
            }
          />
          <DimField
            label="Y"
            value={shape.cy}
            onCommit={(cy) =>
              onUpdate((p) => (p.kind === 'rect' ? { ...p, cy } : p))
            }
          />
        </>
      )}

      {shape.kind === 'circle' && (
        <>
          <DimField
            label="Ø"
            value={shape.r * 2}
            min={0.5}
            onCommit={(d) =>
              onUpdate((p) =>
                p.kind === 'circle' ? { ...p, r: cleanFloat(d / 2) } : p
              )
            }
          />
          <DimField
            label="X"
            value={shape.cx}
            onCommit={(cx) =>
              onUpdate((p) => (p.kind === 'circle' ? { ...p, cx } : p))
            }
          />
          <DimField
            label="Y"
            value={shape.cy}
            onCommit={(cy) =>
              onUpdate((p) => (p.kind === 'circle' ? { ...p, cy } : p))
            }
          />
        </>
      )}

      {shape.kind === 'slot' && (
        <>
          <DimField
            label="L"
            value={shape.length}
            min={1}
            onCommit={(length) =>
              onUpdate((p) => (p.kind === 'slot' ? { ...p, length } : p))
            }
          />
          <DimField
            label="W"
            value={shape.width}
            min={1}
            onCommit={(width) =>
              onUpdate((p) => (p.kind === 'slot' ? { ...p, width } : p))
            }
          />
          <DimField
            label="X"
            value={shape.cx}
            onCommit={(cx) =>
              onUpdate((p) => (p.kind === 'slot' ? { ...p, cx } : p))
            }
          />
          <DimField
            label="Y"
            value={shape.cy}
            onCommit={(cy) =>
              onUpdate((p) => (p.kind === 'slot' ? { ...p, cy } : p))
            }
          />
        </>
      )}

      {shape.kind === 'polygon' && (
        <>
          <DimField
            label="R"
            value={shape.r}
            min={0.5}
            onCommit={(r) =>
              onUpdate((p) => (p.kind === 'polygon' ? { ...p, r } : p))
            }
          />
          <DimField
            label="Sides"
            value={shape.sides}
            min={3}
            max={12}
            step={1}
            unit=""
            onCommit={(sides) =>
              onUpdate((p) =>
                p.kind === 'polygon'
                  ? { ...p, sides: Math.max(3, Math.min(12, Math.round(sides))) }
                  : p
              )
            }
          />
          <DimField
            label="X"
            value={shape.cx}
            onCommit={(cx) =>
              onUpdate((p) => (p.kind === 'polygon' ? { ...p, cx } : p))
            }
          />
          <DimField
            label="Y"
            value={shape.cy}
            onCommit={(cy) =>
              onUpdate((p) => (p.kind === 'polygon' ? { ...p, cy } : p))
            }
          />
        </>
      )}

      {shape.kind === 'polyline' && (
        <DimField
          label="Corner R"
          value={shape.cornerR ?? 0}
          min={0}
          onCommit={(cornerR) =>
            onUpdate((p) =>
              p.kind === 'polyline'
                ? { ...p, cornerR: cornerR > 0 ? cornerR : undefined }
                : p
            )
          }
        />
      )}

      {shape.kind === 'arc' && (
        <span
          className="tabular-nums"
          style={{
            fontSize: 11,
            color: '#94a3b8',
            fontFamily: 'var(--font-mono, monospace)',
          }}
        >
          {shapeDimensionSummary(shape)}
        </span>
      )}

      {/* Construction Geometry Toggle inside selected-shape strip */}
      <button
        type="button"
        onClick={() =>
          onUpdate((p) => ({ ...p, construction: !p.construction }))
        }
        title="Toggle Construction Geometry (dashed cyan guide excluded from 3D extrude/revolve)"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          padding: '2.5px 7px',
          borderRadius: 6,
          border: shape.construction
            ? '1px solid rgba(56, 189, 248, 0.6)'
            : '1px solid rgba(255, 255, 255, 0.12)',
          background: shape.construction
            ? 'rgba(56, 189, 248, 0.2)'
            : 'rgba(255, 255, 255, 0.04)',
          color: shape.construction ? '#7dd3fc' : '#cbd5e1',
          fontSize: 10.5,
          fontWeight: 600,
          cursor: 'pointer',
        }}
      >
        <ConstructionDashIcon size={11} />
        <span>{shape.construction ? 'Construction On' : 'Construction'}</span>
      </button>

      <button
        type="button"
        onClick={onDelete}
        title="Delete selected shape"
        className="forma-btn forma-btn--ghost forma-btn--xs"
        style={{ padding: '3px 5px', color: '#fda4af' }}
      >
        <Trash2 size={12} />
      </button>

      <button
        type="button"
        onClick={onClose}
        title="Close dimension editor"
        className="forma-btn forma-btn--ghost forma-btn--xs"
        style={{ padding: '3px 5px' }}
      >
        <X size={12} />
      </button>
    </div>
  );
};

export default SketchOverlay;
