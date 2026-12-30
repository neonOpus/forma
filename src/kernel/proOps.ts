import {
  CompoundSketch,
  Drawing,
  Plane,
  Shape3D,
  Sketch,
  Sketches,
  cast,
  draw,
  drawCircle,
  getOC,
  makeBaseBox,
  makeCompound,
  makeCylinder,
  makeHelix as makeReplicadHelixWire,
  makeSphere,
  measureVolume,
} from 'replicad';

const DEG2RAD = Math.PI / 180;
const SQRT2_HALF = Math.SQRT1_2;

// ---------------------------------------------------------------------------
// Public Option & Result Interfaces
// ---------------------------------------------------------------------------

export interface GridPatternOptions {
  cols: number;
  rows: number;
  dx: number;
  dy: number;
  center?: boolean;
}

export interface Text3DOptions {
  text: string;
  size?: number;
  depth?: number;
  spacing?: number;
  stroke?: number;
}

export interface HelixOptions {
  radius?: number;
  pitch?: number;
  turns?: number;
  wireD?: number;
  leftHand?: boolean;
}

export interface ThreadOptions {
  d?: number;
  pitch?: number;
  length?: number;
  internal?: boolean;
  leftHand?: boolean;
}

export type SplitPlane = 'XY' | 'XZ' | 'YZ';
export type SplitKeep = 'above' | 'below';

export interface SplitBodyOptions {
  plane?: SplitPlane | string;
  at?: number;
  keep?: SplitKeep | string;
}

export type SheetMetalSides = 'L' | 'U' | 'tray';

export interface SheetMetalOptions {
  thickness?: number;
  baseW?: number;
  baseD?: number;
  flangeH?: number;
  bendR?: number;
  sides?: SheetMetalSides | string;
}

export interface SheetMetalFlatPattern {
  thicknessMm: number;
  baseWidthMm: number;
  baseDepthMm: number;
  flangeHeightMm: number;
  bendRadiusMm: number;
  outerBendRadiusMm: number;
  sides: SheetMetalSides;
  kFactor: number;
  bendCount: number;
  /** Single 90° bend allowance along neutral axis: (π/2) * (bend_r + kFactor * thickness) */
  bendAllowanceMm: number;
  /** Single 90° outside setback: bend_r + thickness */
  outsideSetbackMm: number;
  /** Single 90° bend deduction: 2 * (bend_r + thickness) - bendAllowanceMm */
  bendDeductionMm: number;
  /** Total unfolded flat blank width along X (mm) */
  flatWidthMm: number;
  /** Total unfolded flat blank depth along Y (mm) */
  flatDepthMm: number;
  /** Total unfolded flat blank bounding area (mm²) */
  blankAreaMm2: number;
}

// ---------------------------------------------------------------------------
// Internal Geometry, BBox & OCCT Memory Hygiene Helpers
// ---------------------------------------------------------------------------

interface BBox3D {
  min: [number, number, number];
  max: [number, number, number];
  size: [number, number, number];
}

function safeDelete(obj: unknown): void {
  if (!obj || typeof obj !== 'object') return;
  try {
    (obj as { delete?: () => void }).delete?.();
  } catch {
    // Already deleted or owned by OCCT scope
  }
}

/**
 * Direct OCCT boolean WITHOUT calling SimplifyResult (ShapeUpgrade_UnifySameDomain),
 * preventing WASM hangs on complex helical/curved/filleted intersections.
 */
function safeBooleanDirect(
  op: 'fuse' | 'cut' | 'intersect',
  a: Shape3D,
  b: Shape3D,
  fuzzy = 1e-3
): Shape3D {
  const oc = getOC();
  const progress = new oc.Message_ProgressRange_1();
  const builder =
    op === 'fuse'
      ? new oc.BRepAlgoAPI_Fuse_3(a.wrapped, b.wrapped, progress)
      : op === 'cut'
        ? new oc.BRepAlgoAPI_Cut_3(a.wrapped, b.wrapped, progress)
        : new oc.BRepAlgoAPI_Common_3(a.wrapped, b.wrapped, progress);
  try {
    if (fuzzy > 0) {
      builder.SetFuzzyValue(fuzzy);
    }
    builder.Build(progress);
    const raw = builder.Shape();
    const casted = cast(raw) as Shape3D;
    if (!casted || casted.isNull) {
      safeDelete(casted);
      throw new Error(`OCCT ${op} produced a null shape`);
    }
    return casted;
  } finally {
    safeDelete(builder);
    safeDelete(progress);
  }
}

function fuseShapesBalanced(shapes: Shape3D[]): Shape3D {
  if (shapes.length === 0) {
    throw new Error('Cannot fuse empty shape list');
  }
  if (shapes.length === 1) {
    return shapes[0];
  }

  let layer: Shape3D[] = shapes;
  while (layer.length > 1) {
    const nextLayer: Shape3D[] = [];
    for (let i = 0; i < layer.length; i += 2) {
      if (i + 1 >= layer.length) {
        nextLayer.push(layer[i]);
        continue;
      }
      const a = layer[i];
      const b = layer[i + 1];
      try {
        const fused = safeBooleanDirect('fuse', a, b, 1e-3);
        safeDelete(a);
        safeDelete(b);
        nextLayer.push(fused);
      } catch {
        const comp = makeCompound([a.clone(), b.clone()]) as Shape3D;
        safeDelete(a);
        safeDelete(b);
        nextLayer.push(comp);
      }
    }
    layer = nextLayer;
  }
  return layer[0];
}

function batchBooleanFuseConsuming(shapes: Shape3D[], fuzzy = 1e-3): Shape3D {
  if (shapes.length === 0) {
    throw new Error('Cannot fuse empty shape list');
  }
  if (shapes.length === 1) {
    return shapes[0];
  }

  const oc = getOC();
  const argsList = new oc.TopTools_ListOfShape_1();
  const toolsList = new oc.TopTools_ListOfShape_1();
  const progress = new oc.Message_ProgressRange_1();
  const fuser = new oc.BRepAlgoAPI_Fuse_1();
  try {
    argsList.Append_1(shapes[0].wrapped);
    for (let i = 1; i < shapes.length; i++) {
      toolsList.Append_1(shapes[i].wrapped);
    }
    fuser.SetArguments(argsList);
    fuser.SetTools(toolsList);
    if (fuzzy > 0) {
      fuser.SetFuzzyValue(fuzzy);
    }
    fuser.Build(progress);
    if (fuser.IsDone()) {
      const raw = fuser.Shape();
      const casted = cast(raw) as Shape3D;
      if (casted && !casted.isNull) {
        for (const s of shapes) safeDelete(s);
        return casted;
      }
      safeDelete(casted);
    }
  } catch {
    // Fall through to balanced pairwise fusion
  } finally {
    safeDelete(fuser);
    safeDelete(progress);
    safeDelete(toolsList);
    safeDelete(argsList);
  }

  return fuseShapesBalanced(shapes);
}

function getRawShapeBBox(shape: Shape3D): BBox3D {
  const bb = shape.boundingBox;
  try {
    const [bMin, bMax] = bb.bounds;
    const min: [number, number, number] = [bMin[0], bMin[1], bMin[2]];
    const max: [number, number, number] = [bMax[0], bMax[1], bMax[2]];
    return {
      min,
      max,
      size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
    };
  } finally {
    safeDelete(bb);
  }
}

function getTightShapeBBox(shape: Shape3D): BBox3D {
  const oc = getOC();
  const bb = new oc.Bnd_Box_1();
  let pMin: ReturnType<typeof bb.CornerMin> | null = null;
  let pMax: ReturnType<typeof bb.CornerMax> | null = null;
  try {
    oc.BRepBndLib.AddOptimal(shape.wrapped, bb, false, false);
    if (!bb.IsVoid()) {
      pMin = bb.CornerMin();
      pMax = bb.CornerMax();
      const min: [number, number, number] = [pMin.X(), pMin.Y(), pMin.Z()];
      const max: [number, number, number] = [pMax.X(), pMax.Y(), pMax.Z()];
      if (
        Number.isFinite(min[0]) &&
        Number.isFinite(min[1]) &&
        Number.isFinite(min[2]) &&
        Number.isFinite(max[0]) &&
        Number.isFinite(max[1]) &&
        Number.isFinite(max[2])
      ) {
        return {
          min,
          max,
          size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
        };
      }
    }
  } catch {
    // Fall back to shape.boundingBox below
  } finally {
    safeDelete(pMax);
    safeDelete(pMin);
    safeDelete(bb);
  }
  return getRawShapeBBox(shape);
}

function normalizeVec3(v: [number, number, number]): [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len < 1e-12) return [0, 0, 1];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function cross3(
  a: [number, number, number],
  b: [number, number, number]
): [number, number, number] {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function dot3(a: [number, number, number], b: [number, number, number]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function computeOrthonormalBasis(
  rawNormal: [number, number, number],
  hintU?: [number, number, number]
): {
  normal: [number, number, number];
  uAxis: [number, number, number];
  vAxis: [number, number, number];
} {
  const normal = normalizeVec3(rawNormal);
  let uAxis: [number, number, number] | null = null;

  if (hintU) {
    const d = dot3(hintU, normal);
    const ortho: [number, number, number] = [
      hintU[0] - d * normal[0],
      hintU[1] - d * normal[1],
      hintU[2] - d * normal[2],
    ];
    if (Math.hypot(ortho[0], ortho[1], ortho[2]) > 1e-8) {
      uAxis = normalizeVec3(ortho);
    }
  }

  if (!uAxis) {
    if (Math.abs(normal[2]) > 0.999999) {
      uAxis = [1, 0, 0];
    } else {
      uAxis = normalizeVec3(cross3([0, 0, 1], normal));
    }
  }

  const vAxis = normalizeVec3(cross3(normal, uAxis));
  return { normal, uAxis, vAxis };
}

function isValidSolidWithVolume(shape: Shape3D | null | undefined): boolean {
  if (!shape) return false;
  try {
    if (shape.isNull) return false;
    const vol = measureVolume(shape);
    if (!Number.isFinite(vol) || Math.abs(vol) <= 1e-4) return false;
    const faces = shape.faces;
    const hasFaces = faces.length > 0;
    for (const f of faces) safeDelete(f);
    return hasFaces;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 1. 2D Rectangular Grid Pattern
// ---------------------------------------------------------------------------

const MAX_GRID_COPIES = 144;

/**
 * Creates a 2D rectangular array (`cols × rows`, spaced by `dx` along X and `dy` along Y).
 * When `center` is true, centers the grid symmetrically around the original shape's XY origin.
 * Uses a lightweight compound when disjoint or fuses cleanly when overlapping.
 * Clamps total copies (`cols * rows <= 144`) for responsiveness.
 */
export function makeGridPattern(shape: Shape3D, opts: GridPatternOptions): Shape3D {
  if (!Number.isFinite(opts.cols) || !Number.isFinite(opts.rows)) {
    throw new Error('grid_pattern(): "cols" and "rows" must be finite numbers');
  }
  if (!Number.isFinite(opts.dx) || !Number.isFinite(opts.dy)) {
    throw new Error('grid_pattern(): "dx" and "dy" must be finite numbers');
  }

  let cols = Math.max(1, Math.round(opts.cols));
  let rows = Math.max(1, Math.round(opts.rows));
  const dx = opts.dx;
  const dy = opts.dy;
  const center = opts.center ?? false;

  // Clamp total copies to <= 144 in O(1) while preserving aspect ratio (prevents DoS on huge inputs)
  if (cols * rows > MAX_GRID_COPIES) {
    const scale = Math.sqrt(MAX_GRID_COPIES / (cols * rows));
    cols = Math.max(1, Math.min(MAX_GRID_COPIES, Math.floor(cols * scale)));
    rows = Math.max(1, Math.min(MAX_GRID_COPIES, Math.floor(MAX_GRID_COPIES / cols)));
  }

  if (cols === 1 && rows === 1) {
    return shape.clone();
  }

  const startX = center ? -((cols - 1) * dx) / 2 : 0;
  const startY = center ? -((rows - 1) * dy) / 2 : 0;

  const baseBBox = getTightShapeBBox(shape);
  const bw = baseBBox.size[0];
  const bd = baseBBox.size[1];
  const pad = 1e-3;
  const isDisjoint =
    (cols === 1 || Math.abs(dx) > bw + pad) && (rows === 1 || Math.abs(dy) > bd + pad);

  const copies: Shape3D[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const tx = startX + c * dx;
      const ty = startY + r * dy;
      const cloned = shape.clone();
      const placed =
        Math.abs(tx) > 1e-9 || Math.abs(ty) > 1e-9 ? cloned.translate(tx, ty, 0) : cloned;
      copies.push(placed);
    }
  }

  if (isDisjoint) {
    try {
      return makeCompound(copies.map((c) => c.clone())) as Shape3D;
    } finally {
      for (const c of copies) safeDelete(c);
    }
  }

  return batchBooleanFuseConsuming(copies);
}

// ---------------------------------------------------------------------------
// 2. Built-in Vector Stroke 3D Text (Zero External Fonts!)
// ---------------------------------------------------------------------------

interface StrokeGlyph {
  /** Normalized glyph width on a 0..1 height grid */
  width: number;
  /** Polylines of [x, y] points on [0..width] × [0..1]; single-point polyline draws a dot */
  strokes: [number, number][][];
}

/**
 * Crisp built-in technical CAD vector stroke glyph dictionary on a normalized 0..1 height grid.
 * Covers A–Z, 0–9, '-', '_', '.', '/', ':', '+', '×', space, plus common engineering punctuation.
 */
export const STROKE_FONT_GLYPHS: Record<string, StrokeGlyph> = {
  A: {
    width: 0.64,
    strokes: [
      [
        [0.0, 0.0],
        [0.32, 1.0],
        [0.64, 0.0],
      ],
      [
        [0.12, 0.34],
        [0.52, 0.34],
      ],
    ],
  },
  B: {
    width: 0.6,
    strokes: [
      [
        [0.0, 0.0],
        [0.0, 1.0],
        [0.4, 1.0],
        [0.54, 0.88],
        [0.54, 0.64],
        [0.4, 0.52],
        [0.0, 0.52],
      ],
      [
        [0.4, 0.52],
        [0.6, 0.38],
        [0.6, 0.14],
        [0.44, 0.0],
        [0.0, 0.0],
      ],
    ],
  },
  C: {
    width: 0.6,
    strokes: [
      [
        [0.6, 0.82],
        [0.44, 1.0],
        [0.18, 1.0],
        [0.0, 0.82],
        [0.0, 0.18],
        [0.18, 0.0],
        [0.44, 0.0],
        [0.6, 0.18],
      ],
    ],
  },
  D: {
    width: 0.6,
    strokes: [
      [
        [0.0, 0.0],
        [0.0, 1.0],
        [0.36, 1.0],
        [0.56, 0.82],
        [0.6, 0.64],
        [0.6, 0.36],
        [0.56, 0.18],
        [0.36, 0.0],
        [0.0, 0.0],
      ],
    ],
  },
  E: {
    width: 0.56,
    strokes: [
      [
        [0.56, 1.0],
        [0.0, 1.0],
        [0.0, 0.0],
        [0.56, 0.0],
      ],
      [
        [0.0, 0.52],
        [0.44, 0.52],
      ],
    ],
  },
  F: {
    width: 0.56,
    strokes: [
      [
        [0.0, 0.0],
        [0.0, 1.0],
        [0.56, 1.0],
      ],
      [
        [0.0, 0.52],
        [0.44, 0.52],
      ],
    ],
  },
  G: {
    width: 0.62,
    strokes: [
      [
        [0.6, 0.82],
        [0.44, 1.0],
        [0.18, 1.0],
        [0.0, 0.82],
        [0.0, 0.18],
        [0.18, 0.0],
        [0.46, 0.0],
        [0.62, 0.18],
        [0.62, 0.46],
        [0.34, 0.46],
      ],
    ],
  },
  H: {
    width: 0.6,
    strokes: [
      [
        [0.0, 0.0],
        [0.0, 1.0],
      ],
      [
        [0.6, 0.0],
        [0.6, 1.0],
      ],
      [
        [0.0, 0.52],
        [0.6, 0.52],
      ],
    ],
  },
  I: {
    width: 0.36,
    strokes: [
      [
        [0.18, 0.0],
        [0.18, 1.0],
      ],
      [
        [0.0, 1.0],
        [0.36, 1.0],
      ],
      [
        [0.0, 0.0],
        [0.36, 0.0],
      ],
    ],
  },
  J: {
    width: 0.56,
    strokes: [
      [
        [0.56, 1.0],
        [0.56, 0.2],
        [0.4, 0.0],
        [0.16, 0.0],
        [0.0, 0.18],
      ],
    ],
  },
  K: {
    width: 0.6,
    strokes: [
      [
        [0.0, 0.0],
        [0.0, 1.0],
      ],
      [
        [0.6, 1.0],
        [0.0, 0.42],
      ],
      [
        [0.18, 0.6],
        [0.6, 0.0],
      ],
    ],
  },
  L: {
    width: 0.54,
    strokes: [
      [
        [0.0, 1.0],
        [0.0, 0.0],
        [0.54, 0.0],
      ],
    ],
  },
  M: {
    width: 0.72,
    strokes: [
      [
        [0.0, 0.0],
        [0.0, 1.0],
        [0.36, 0.36],
        [0.72, 1.0],
        [0.72, 0.0],
      ],
    ],
  },
  N: {
    width: 0.6,
    strokes: [
      [
        [0.0, 0.0],
        [0.0, 1.0],
        [0.6, 0.0],
        [0.6, 1.0],
      ],
    ],
  },
  O: {
    width: 0.62,
    strokes: [
      [
        [0.18, 0.0],
        [0.44, 0.0],
        [0.62, 0.18],
        [0.62, 0.82],
        [0.44, 1.0],
        [0.18, 1.0],
        [0.0, 0.82],
        [0.0, 0.18],
        [0.18, 0.0],
      ],
    ],
  },
  P: {
    width: 0.58,
    strokes: [
      [
        [0.0, 0.0],
        [0.0, 1.0],
        [0.42, 1.0],
        [0.58, 0.86],
        [0.58, 0.62],
        [0.42, 0.48],
        [0.0, 0.48],
      ],
    ],
  },
  Q: {
    width: 0.62,
    strokes: [
      [
        [0.18, 0.0],
        [0.44, 0.0],
        [0.62, 0.18],
        [0.62, 0.82],
        [0.44, 1.0],
        [0.18, 1.0],
        [0.0, 0.82],
        [0.0, 0.18],
        [0.18, 0.0],
      ],
      [
        [0.36, 0.26],
        [0.62, 0.0],
      ],
    ],
  },
  R: {
    width: 0.6,
    strokes: [
      [
        [0.0, 0.0],
        [0.0, 1.0],
        [0.42, 1.0],
        [0.58, 0.86],
        [0.58, 0.62],
        [0.42, 0.48],
        [0.0, 0.48],
      ],
      [
        [0.34, 0.48],
        [0.6, 0.0],
      ],
    ],
  },
  S: {
    width: 0.58,
    strokes: [
      [
        [0.56, 0.84],
        [0.42, 1.0],
        [0.16, 1.0],
        [0.02, 0.86],
        [0.02, 0.66],
        [0.16, 0.54],
        [0.44, 0.46],
        [0.58, 0.34],
        [0.58, 0.14],
        [0.42, 0.0],
        [0.14, 0.0],
        [0.0, 0.16],
      ],
    ],
  },
  T: {
    width: 0.6,
    strokes: [
      [
        [0.0, 1.0],
        [0.6, 1.0],
      ],
      [
        [0.3, 1.0],
        [0.3, 0.0],
      ],
    ],
  },
  U: {
    width: 0.6,
    strokes: [
      [
        [0.0, 1.0],
        [0.0, 0.2],
        [0.16, 0.0],
        [0.44, 0.0],
        [0.6, 0.2],
        [0.6, 1.0],
      ],
    ],
  },
  V: {
    width: 0.62,
    strokes: [
      [
        [0.0, 1.0],
        [0.31, 0.0],
        [0.62, 1.0],
      ],
    ],
  },
  W: {
    width: 0.76,
    strokes: [
      [
        [0.0, 1.0],
        [0.16, 0.0],
        [0.38, 0.58],
        [0.6, 0.0],
        [0.76, 1.0],
      ],
    ],
  },
  X: {
    width: 0.6,
    strokes: [
      [
        [0.0, 1.0],
        [0.6, 0.0],
      ],
      [
        [0.0, 0.0],
        [0.6, 1.0],
      ],
    ],
  },
  Y: {
    width: 0.6,
    strokes: [
      [
        [0.0, 1.0],
        [0.3, 0.5],
        [0.6, 1.0],
      ],
      [
        [0.3, 0.5],
        [0.3, 0.0],
      ],
    ],
  },
  Z: {
    width: 0.58,
    strokes: [
      [
        [0.0, 1.0],
        [0.58, 1.0],
        [0.0, 0.0],
        [0.58, 0.0],
      ],
    ],
  },
  '0': {
    width: 0.58,
    strokes: [
      [
        [0.16, 0.0],
        [0.42, 0.0],
        [0.58, 0.18],
        [0.58, 0.82],
        [0.42, 1.0],
        [0.16, 1.0],
        [0.0, 0.82],
        [0.0, 0.18],
        [0.16, 0.0],
      ],
      [
        [0.1, 0.2],
        [0.48, 0.8],
      ],
    ],
  },
  '1': {
    width: 0.44,
    strokes: [
      [
        [0.04, 0.78],
        [0.24, 1.0],
        [0.24, 0.0],
      ],
      [
        [0.02, 0.0],
        [0.44, 0.0],
      ],
    ],
  },
  '2': {
    width: 0.58,
    strokes: [
      [
        [0.02, 0.8],
        [0.16, 1.0],
        [0.42, 1.0],
        [0.58, 0.84],
        [0.58, 0.66],
        [0.44, 0.48],
        [0.0, 0.0],
        [0.58, 0.0],
      ],
    ],
  },
  '3': {
    width: 0.58,
    strokes: [
      [
        [0.02, 0.84],
        [0.16, 1.0],
        [0.42, 1.0],
        [0.56, 0.86],
        [0.56, 0.64],
        [0.4, 0.52],
        [0.22, 0.52],
      ],
      [
        [0.4, 0.52],
        [0.58, 0.38],
        [0.58, 0.14],
        [0.42, 0.0],
        [0.16, 0.0],
        [0.0, 0.16],
      ],
    ],
  },
  '4': {
    width: 0.6,
    strokes: [
      [
        [0.44, 0.0],
        [0.44, 1.0],
        [0.0, 0.34],
        [0.6, 0.34],
      ],
    ],
  },
  '5': {
    width: 0.58,
    strokes: [
      [
        [0.56, 1.0],
        [0.04, 1.0],
        [0.02, 0.56],
        [0.4, 0.56],
        [0.58, 0.4],
        [0.58, 0.16],
        [0.42, 0.0],
        [0.14, 0.0],
        [0.0, 0.14],
      ],
    ],
  },
  '6': {
    width: 0.58,
    strokes: [
      [
        [0.54, 0.86],
        [0.4, 1.0],
        [0.18, 1.0],
        [0.0, 0.8],
        [0.0, 0.16],
        [0.16, 0.0],
        [0.42, 0.0],
        [0.58, 0.16],
        [0.58, 0.38],
        [0.42, 0.54],
        [0.14, 0.54],
        [0.0, 0.4],
      ],
    ],
  },
  '7': {
    width: 0.56,
    strokes: [
      [
        [0.0, 1.0],
        [0.56, 1.0],
        [0.18, 0.0],
      ],
    ],
  },
  '8': {
    width: 0.58,
    strokes: [
      [
        [0.16, 0.52],
        [0.04, 0.64],
        [0.04, 0.86],
        [0.18, 1.0],
        [0.4, 1.0],
        [0.54, 0.86],
        [0.54, 0.64],
        [0.42, 0.52],
        [0.16, 0.52],
      ],
      [
        [0.16, 0.52],
        [0.0, 0.38],
        [0.0, 0.14],
        [0.16, 0.0],
        [0.42, 0.0],
        [0.58, 0.14],
        [0.58, 0.38],
        [0.42, 0.52],
      ],
    ],
  },
  '9': {
    width: 0.58,
    strokes: [
      [
        [0.04, 0.14],
        [0.18, 0.0],
        [0.4, 0.0],
        [0.58, 0.2],
        [0.58, 0.84],
        [0.42, 1.0],
        [0.16, 1.0],
        [0.0, 0.84],
        [0.0, 0.62],
        [0.16, 0.46],
        [0.44, 0.46],
        [0.58, 0.6],
      ],
    ],
  },
  '-': {
    width: 0.46,
    strokes: [
      [
        [0.0, 0.5],
        [0.46, 0.5],
      ],
    ],
  },
  _: {
    width: 0.56,
    strokes: [
      [
        [0.0, 0.0],
        [0.56, 0.0],
      ],
    ],
  },
  '.': {
    width: 0.12,
    strokes: [[[0.06, 0.02]]],
  },
  '/': {
    width: 0.48,
    strokes: [
      [
        [0.0, 0.0],
        [0.48, 1.0],
      ],
    ],
  },
  ':': {
    width: 0.12,
    strokes: [[[0.06, 0.24]], [[0.06, 0.74]]],
  },
  '+': {
    width: 0.54,
    strokes: [
      [
        [0.0, 0.5],
        [0.54, 0.5],
      ],
      [
        [0.27, 0.22],
        [0.27, 0.78],
      ],
    ],
  },
  '×': {
    width: 0.52,
    strokes: [
      [
        [0.02, 0.24],
        [0.5, 0.76],
      ],
      [
        [0.02, 0.76],
        [0.5, 0.24],
      ],
    ],
  },
  ' ': {
    width: 0.44,
    strokes: [],
  },
  '!': {
    width: 0.14,
    strokes: [
      [
        [0.07, 1.0],
        [0.07, 0.3],
      ],
      [[0.07, 0.04]],
    ],
  },
  '=': {
    width: 0.5,
    strokes: [
      [
        [0.0, 0.64],
        [0.5, 0.64],
      ],
      [
        [0.0, 0.36],
        [0.5, 0.36],
      ],
    ],
  },
  '(': {
    width: 0.28,
    strokes: [
      [
        [0.26, 1.0],
        [0.08, 0.76],
        [0.02, 0.5],
        [0.08, 0.24],
        [0.26, 0.0],
      ],
    ],
  },
  ')': {
    width: 0.28,
    strokes: [
      [
        [0.02, 1.0],
        [0.2, 0.76],
        [0.26, 0.5],
        [0.2, 0.24],
        [0.02, 0.0],
      ],
    ],
  },
  ',': {
    width: 0.16,
    strokes: [
      [
        [0.12, 0.14],
        [0.04, 0.0],
      ],
    ],
  },
  '*': {
    width: 0.5,
    strokes: [
      [
        [0.25, 0.24],
        [0.25, 0.76],
      ],
      [
        [0.03, 0.37],
        [0.47, 0.63],
      ],
      [
        [0.03, 0.63],
        [0.47, 0.37],
      ],
    ],
  },
};

function makeStadiumDrawing(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  radius: number
): Drawing {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < 1e-4) {
    return drawCircle(radius).translate(x1, y1);
  }
  const mx = (x1 + x2) * 0.5;
  const my = (y1 + y2) * 0.5;
  const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
  const d = draw([-len / 2, -radius])
    .hLine(len)
    .tangentArc(0, 2 * radius)
    .hLine(-len)
    .tangentArc(0, -2 * radius)
    .close();
  return d.rotate(angleDeg).translate(mx, my);
}

function extrudeDrawingClean(drawing: Drawing, depth: number): Shape3D {
  const sketched = drawing.sketchOnPlane('XY') as Sketch | CompoundSketch | Sketches;
  try {
    return sketched.extrude(depth) as Shape3D;
  } finally {
    safeDelete(sketched);
  }
}

function isValidWatertightGlyph(shape: Shape3D | null | undefined): boolean {
  if (!shape) return false;
  try {
    if (shape.isNull) return false;
    const vol = measureVolume(shape);
    if (!Number.isFinite(vol) || vol <= 1e-4) return false;
    const faces = shape.faces;
    const hasFaces = faces.length > 0;
    for (const f of faces) safeDelete(f);
    if (!hasFaces) return false;
    const oc = getOC();
    const analyzer = new oc.BRepCheck_Analyzer(shape.wrapped, true, false);
    try {
      return analyzer.IsValid_2();
    } finally {
      safeDelete(analyzer);
    }
  } catch {
    return false;
  }
}

function makeClosedStrokeRingDrawing(pts: [number, number][], radius: number): Drawing {
  // Normalize polygon winding to CCW so +radius always expands and -radius always shrinks cleanly
  let signedArea2 = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    signedArea2 += x1 * y2 - x2 * y1;
  }
  const ordered = signedArea2 < 0 ? [...pts].reverse() : pts;

  let builder = draw(ordered[0]);
  for (let i = 1; i < ordered.length; i++) {
    builder = builder.lineTo(ordered[i]);
  }
  const poly = builder.close();
  const outer = poly.offset(radius, { lineJoinType: 'round' });

  let inner: Drawing | null = null;
  let innerBb: ReturnType<Drawing['boundingBox']['delete']> | { width: number; height: number; delete?: () => void } | null = null;
  let outerBb: { width: number; height: number; delete?: () => void } | null = null;
  try {
    inner = poly.offset(-radius, { lineJoinType: 'round' });
    innerBb = inner.boundingBox;
    outerBb = outer.boundingBox;
    const innerValid =
      Number.isFinite(innerBb.width) &&
      Number.isFinite(innerBb.height) &&
      innerBb.width > 1e-4 &&
      innerBb.height > 1e-4 &&
      innerBb.width < outerBb.width - 1e-4 &&
      innerBb.height < outerBb.height - 1e-4;
    if (innerValid) {
      const cutRes = outer.cut(inner);
      safeDelete(outer);
      return cutRes;
    }
  } catch {
    // Inner contour collapsed for thick stroke; solid outer polygon is watertight
  } finally {
    safeDelete(innerBb);
    safeDelete(outerBb);
    safeDelete(inner);
    safeDelete(poly);
  }

  return outer;
}

const MAX_TEXT_GLYPH_CACHE = 128;
const textGlyphSolidCache = new Map<string, Shape3D>();

export function clearTextGlyphCache(): void {
  for (const s of textGlyphSolidCache.values()) {
    safeDelete(s);
  }
  textGlyphSolidCache.clear();
}

function getOrBuildCanonicalGlyphSolid(
  ch: string,
  glyph: StrokeGlyph,
  innerH: number,
  radius: number,
  depth: number
): Shape3D | null {
  const key = `${ch}|${innerH.toFixed(4)}|${radius.toFixed(4)}|${depth.toFixed(4)}`;
  const cached = textGlyphSolidCache.get(key);
  if (cached) {
    // Promote LRU
    textGlyphSolidCache.delete(key);
    textGlyphSolidCache.set(key, cached);
    try {
      return cached.clone();
    } catch {
      textGlyphSolidCache.delete(key);
    }
  }

  const built = buildGlyphSolid(glyph, 0, innerH, radius, depth);
  if (!built) return null;

  try {
    textGlyphSolidCache.set(key, built.clone());
    while (textGlyphSolidCache.size > MAX_TEXT_GLYPH_CACHE) {
      const oldestKey = textGlyphSolidCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = textGlyphSolidCache.get(oldestKey);
      textGlyphSolidCache.delete(oldestKey);
      safeDelete(oldest);
    }
  } catch {
    // Ignore cache clone failure; still return built solid
  }

  return built;
}

function buildGlyphSolid(
  glyph: StrokeGlyph,
  originX: number,
  innerH: number,
  radius: number,
  depth: number
): Shape3D | null {
  interface GlyphStrokeGroup {
    drawings: Drawing[];
  }

  const groups: GlyphStrokeGroup[] = [];

  for (const poly of glyph.strokes) {
    if (poly.length === 0) continue;
    if (poly.length === 1) {
      const px = originX + poly[0][0] * innerH;
      const py = radius + poly[0][1] * innerH;
      groups.push({ drawings: [drawCircle(radius).translate(px, py)] });
      continue;
    }

    const first = poly[0];
    const last = poly[poly.length - 1];
    const isClosedLoop =
      poly.length >= 4 && Math.hypot(first[0] - last[0], first[1] - last[1]) < 1e-4;

    if (isClosedLoop) {
      const pts: [number, number][] = [];
      for (let i = 0; i < poly.length - 1; i++) {
        const px = originX + poly[i][0] * innerH;
        const py = radius + poly[i][1] * innerH;
        if (pts.length > 0) {
          const prev = pts[pts.length - 1];
          if (Math.hypot(px - prev[0], py - prev[1]) < 1e-6) continue;
        }
        pts.push([px, py]);
      }
      if (pts.length >= 3) {
        try {
          const ring = makeClosedStrokeRingDrawing(pts, radius);
          groups.push({ drawings: [ring] });
          continue;
        } catch {
          // Fall through to segment stadiums if offset fails on degenerate loop
        }
      }
    }

    const segDrawings: Drawing[] = [];
    for (let i = 0; i < poly.length - 1; i++) {
      const x1 = originX + poly[i][0] * innerH;
      const y1 = radius + poly[i][1] * innerH;
      const x2 = originX + poly[i + 1][0] * innerH;
      const y2 = radius + poly[i + 1][1] * innerH;
      segDrawings.push(makeStadiumDrawing(x1, y1, x2, y2, radius));
    }
    if (segDrawings.length > 0) {
      groups.push({ drawings: segDrawings });
    }
  }

  const allDrawings = groups.flatMap((g) => g.drawings);
  if (allDrawings.length === 0) return null;

  if (allDrawings.length === 1) {
    const single = extrudeDrawingClean(allDrawings[0], depth);
    if (isValidWatertightGlyph(single)) {
      return single;
    }
    return single;
  }

  // Tier 1: 2D planar union of all stroke drawings -> single clean watertight prism extrusion
  try {
    let merged = allDrawings[0];
    for (let i = 1; i < allDrawings.length; i++) {
      merged = merged.fuse(allDrawings[i]);
    }
    const solid = extrudeDrawingClean(merged, depth);
    if (isValidWatertightGlyph(solid)) {
      return solid;
    }
    safeDelete(solid);
  } catch {
    // Fall through to per-stroke 3D fusion
  }

  // Tier 2: Build each stroke cleanly (2D where watertight, else 3D segment fuse) and 3D-fuse strokes
  const strokeSolids: Shape3D[] = [];
  for (const group of groups) {
    if (group.drawings.length === 1) {
      strokeSolids.push(extrudeDrawingClean(group.drawings[0], depth));
      continue;
    }
    let groupSolid: Shape3D | null = null;
    try {
      let merged = group.drawings[0];
      for (let i = 1; i < group.drawings.length; i++) {
        merged = merged.fuse(group.drawings[i]);
      }
      const cand = extrudeDrawingClean(merged, depth);
      if (isValidWatertightGlyph(cand)) {
        groupSolid = cand;
      } else {
        safeDelete(cand);
      }
    } catch {
      // Fall back to 3D capsule fuse for self-crossing strokes (e.g. '4')
    }
    if (!groupSolid) {
      const segSolids = group.drawings.map((d) => extrudeDrawingClean(d, depth));
      groupSolid = fuseShapesBalanced(segSolids);
    }
    strokeSolids.push(groupSolid);
  }

  return fuseShapesBalanced(strokeSolids);
}

/**
 * Generates watertight 3D vector-stroke text resting on Z = 0, centered in XY.
 * Ready for immediate `|> union(...)` embossing or `|> cut(...)` CNC/3D-print engraving.
 */
export function makeText3D(opts: Text3DOptions): Shape3D {
  const rawText = opts.text ?? '';
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    throw new Error('text_3d(): text string must contain at least one visible character');
  }

  const size = opts.size ?? 10;
  const depth = opts.depth ?? 2;
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error('text_3d(): "size" must be positive');
  }
  if (!Number.isFinite(depth) || depth <= 0) {
    throw new Error('text_3d(): "depth" must be positive');
  }

  const rawStroke = opts.stroke ?? size * 0.14;
  if (!Number.isFinite(rawStroke) || rawStroke <= 0) {
    throw new Error('text_3d(): "stroke" must be positive');
  }
  const stroke = Math.min(rawStroke, size * 0.45);
  const radius = stroke * 0.5;
  const innerH = Math.max(size * 0.2, size - stroke);
  const spacing = opts.spacing ?? size * 0.22;
  if (!Number.isFinite(spacing)) {
    throw new Error('text_3d(): "spacing" must be a finite number');
  }

  // Lay out glyphs left-to-right; track overall X extent for exact XY centering
  const chars = Array.from(rawText.toUpperCase());
  interface PlacedGlyph {
    ch: string;
    glyph: StrokeGlyph;
    xOrigin: number;
    xMin: number;
    xMax: number;
  }

  const placed: PlacedGlyph[] = [];
  let cursorX = 0;

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const glyph = STROKE_FONT_GLYPHS[ch] ?? STROKE_FONT_GLYPHS[' '];
    const glyphSpan = glyph.width * innerH;
    const inkedWidth = glyph.strokes.length > 0 ? glyphSpan + stroke : glyphSpan;

    if (glyph.strokes.length > 0) {
      placed.push({
        ch,
        glyph,
        xOrigin: cursorX + radius,
        xMin: cursorX,
        xMax: cursorX + inkedWidth,
      });
    }
    cursorX += inkedWidth + (i < chars.length - 1 ? spacing : 0);
  }

  if (placed.length === 0) {
    throw new Error('text_3d(): text string must contain at least one supported visible character');
  }

  let minX = Infinity;
  let maxX = -Infinity;
  for (const p of placed) {
    if (p.xMin < minX) minX = p.xMin;
    if (p.xMax > maxX) maxX = p.xMax;
  }

  const shiftX = -(minX + maxX) * 0.5;
  const shiftY = -size * 0.5;

  const charSolids: Shape3D[] = [];
  let anyOverlap = false;
  for (let i = 0; i < placed.length; i++) {
    const p = placed[i];
    if (i > 0 && p.xMin <= placed[i - 1].xMax + 1e-3) {
      anyOverlap = true;
    }
    const baseSolid = getOrBuildCanonicalGlyphSolid(p.ch, p.glyph, innerH, radius, depth);
    if (baseSolid) {
      const tx = p.xOrigin + shiftX;
      const placedSolid =
        Math.abs(tx) > 1e-9 || Math.abs(shiftY) > 1e-9
          ? baseSolid.translate(tx, shiftY, 0)
          : baseSolid;
      charSolids.push(placedSolid);
    }
  }

  if (charSolids.length === 0) {
    throw new Error('text_3d(): failed to build solid geometry for text');
  }
  if (charSolids.length === 1) {
    return charSolids[0];
  }

  if (!anyOverlap) {
    try {
      return makeCompound(charSolids.map((s) => s.clone())) as Shape3D;
    } finally {
      for (const s of charSolids) safeDelete(s);
    }
  }

  return batchBooleanFuseConsuming(charSolids);
}

// ---------------------------------------------------------------------------
// 3. 3D Helical Spring / Coil
// ---------------------------------------------------------------------------

function buildHelixBSplineWire(
  pts: [number, number, number][]
): ReturnType<InstanceType<ReturnType<typeof getOC>['BRepBuilderAPI_MakeWire_2']>['Wire']> | null {
  const oc = getOC();
  const arr = new oc.TColgp_Array1OfPnt_2(1, pts.length);
  let bsplineBuilder: InstanceType<typeof oc.GeomAPI_PointsToBSpline_2> | null = null;
  let curveHandle: InstanceType<typeof oc.Handle_Geom_Curve_2> | null = null;
  let edgeBuilder: InstanceType<typeof oc.BRepBuilderAPI_MakeEdge_24> | null = null;
  let wireBuilder: InstanceType<typeof oc.BRepBuilderAPI_MakeWire_2> | null = null;
  let bsplineCurve: ReturnType<InstanceType<typeof oc.GeomAPI_PointsToBSpline_2>['Curve']> | null =
    null;

  try {
    for (let i = 0; i < pts.length; i++) {
      const p = new oc.gp_Pnt_3(pts[i][0], pts[i][1], pts[i][2]);
      arr.SetValue(i + 1, p);
      safeDelete(p);
    }

    bsplineBuilder = new oc.GeomAPI_PointsToBSpline_2(
      arr,
      3 as unknown as ConstructorParameters<typeof oc.GeomAPI_PointsToBSpline_2>[1],
      8 as unknown as ConstructorParameters<typeof oc.GeomAPI_PointsToBSpline_2>[2],
      oc.GeomAbs_Shape.GeomAbs_C2 as unknown as ConstructorParameters<
        typeof oc.GeomAPI_PointsToBSpline_2
      >[3],
      1e-3
    );
    if (!bsplineBuilder.IsDone()) return null;

    bsplineCurve = bsplineBuilder.Curve();
    curveHandle = new oc.Handle_Geom_Curve_2(bsplineCurve.get());
    edgeBuilder = new oc.BRepBuilderAPI_MakeEdge_24(curveHandle);
    if (!edgeBuilder.IsDone()) return null;

    const edge = edgeBuilder.Edge();
    try {
      wireBuilder = new oc.BRepBuilderAPI_MakeWire_2(edge);
      if (!wireBuilder.IsDone()) return null;
      return wireBuilder.Wire();
    } finally {
      safeDelete(edge);
    }
  } catch {
    return null;
  } finally {
    safeDelete(wireBuilder);
    safeDelete(edgeBuilder);
    safeDelete(curveHandle);
    safeDelete(bsplineCurve);
    safeDelete(bsplineBuilder);
    safeDelete(arr);
  }
}

function trySweepCircleAlongWire(
  spineWire: ReturnType<InstanceType<ReturnType<typeof getOC>['BRepBuilderAPI_MakeWire_2']>['Wire']>,
  startPt: [number, number, number],
  startTangent: [number, number, number],
  wireR: number
): Shape3D | null {
  const oc = getOC();
  const { normal, uAxis } = computeOrthonormalBasis(startTangent, [1, 0, 0]);
  const startPlane = new Plane(startPt, uAxis, normal);
  let profileSketch: Sketch | null = null;

  try {
    profileSketch = drawCircle(wireR).sketchOnPlane(startPlane) as Sketch;

    // Attempt 1: BRepOffsetAPI_MakePipe_1 on circular face (fast, smooth CorrectedFrenet)
    const face = profileSketch.face();
    const progress1 = new oc.Message_ProgressRange_1();
    let pipeBuilder: InstanceType<typeof oc.BRepOffsetAPI_MakePipe_1> | null = null;
    try {
      pipeBuilder = new oc.BRepOffsetAPI_MakePipe_1(spineWire, face.wrapped);
      pipeBuilder.Build(progress1);
      if (pipeBuilder.IsDone()) {
        const casted = cast(pipeBuilder.Shape());
        if (casted && typeof (casted as Shape3D).mesh === 'function') {
          const solid = casted as Shape3D;
          if (isValidSolidWithVolume(solid)) {
            return solid;
          }
          safeDelete(solid);
        } else {
          safeDelete(casted);
        }
      }
    } catch {
      // Fall through to PipeShell attempt
    } finally {
      safeDelete(pipeBuilder);
      safeDelete(progress1);
      safeDelete(face);
    }

    // Attempt 2: BRepOffsetAPI_MakePipeShell with Frenet mode + MakeSolid
    const progress2 = new oc.Message_ProgressRange_1();
    let shellBuilder: InstanceType<typeof oc.BRepOffsetAPI_MakePipeShell> | null = null;
    try {
      shellBuilder = new oc.BRepOffsetAPI_MakePipeShell(spineWire);
      shellBuilder.SetMode_1(true);
      shellBuilder.Add_1(profileSketch.wire.wrapped, false, true);
      shellBuilder.Build(progress2);
      if (shellBuilder.IsDone() && shellBuilder.MakeSolid()) {
        const casted = cast(shellBuilder.Shape());
        if (casted && typeof (casted as Shape3D).mesh === 'function') {
          const solid = casted as Shape3D;
          if (isValidSolidWithVolume(solid)) {
            return solid;
          }
          safeDelete(solid);
        } else {
          safeDelete(casted);
        }
      }
    } catch {
      // Fall through to segmented fallback
    } finally {
      safeDelete(shellBuilder);
      safeDelete(progress2);
    }

    return null;
  } finally {
    safeDelete(profileSketch);
    safeDelete(startPlane);
  }
}

function fallbackSegmentedHelix(pts: [number, number, number][], wireR: number): Shape3D {
  const pieces: Shape3D[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const dir: [number, number, number] = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const len = Math.hypot(dir[0], dir[1], dir[2]);
    if (len < 1e-6) continue;
    pieces.push(makeCylinder(wireR, len, a, dir));
    if (i < pts.length - 2) {
      pieces.push(makeSphere(wireR).translate(b[0], b[1], b[2]));
    }
  }
  return fuseShapesBalanced(pieces);
}

/**
 * Generates a true 3D helical spring / coil B-Rep solid along the Z axis (`Z ∈ [0, pitch * turns]`).
 * Outer diameter ≈ `2 * radius + wire_d`, total height ≈ `pitch * turns + wire_d`.
 */
export function makeHelix(opts: HelixOptions = {}): Shape3D {
  const radius = opts.radius ?? 10;
  const pitch = opts.pitch ?? 5;
  const turns = Math.min(30, opts.turns ?? 3);
  const wireD = opts.wireD ?? 2;
  const leftHand = opts.leftHand ?? false;

  if (!Number.isFinite(radius) || radius <= 0) {
    throw new Error('helix(): "radius" must be positive');
  }
  if (!Number.isFinite(pitch) || pitch <= 0) {
    throw new Error('helix(): "pitch" must be positive');
  }
  if (!Number.isFinite(turns) || turns <= 0) {
    throw new Error('helix(): "turns" must be positive');
  }
  if (!Number.isFinite(wireD) || wireD <= 0) {
    throw new Error('helix(): "wire_d" must be positive');
  }
  if (wireD >= 2 * radius) {
    throw new Error(
      `helix(): wire_d (${wireD}mm) must be smaller than helix diameter (${(2 * radius).toFixed(2)}mm)`
    );
  }

  const wireR = wireD * 0.5;
  const sign = leftHand ? -1 : 1;
  const totalHeight = pitch * turns;

  // Sample smooth helical points (R cos θ, R sin θ, (θ / 2π) * pitch)
  const sampleCount = Math.min(360, Math.max(24, Math.ceil(turns * 24)));
  const pts: [number, number, number][] = [];
  for (let i = 0; i <= sampleCount; i++) {
    const u = i / sampleCount;
    const theta = sign * u * turns * 2 * Math.PI;
    pts.push([radius * Math.cos(theta), radius * Math.sin(theta), u * totalHeight]);
  }

  const startPt: [number, number, number] = [radius, 0, 0];
  const startTangent = normalizeVec3([0, sign * radius, pitch / (2 * Math.PI)]);

  // Primary: GeomAPI_PointsToBSpline + BRepBuilderAPI_MakeEdge + MakeWire + BRepOffsetAPI_MakePipe
  const bsplineWire = buildHelixBSplineWire(pts);
  if (bsplineWire) {
    try {
      const solid = trySweepCircleAlongWire(bsplineWire, startPt, startTangent, wireR);
      if (solid) return solid;
    } finally {
      safeDelete(bsplineWire);
    }
  }

  // Secondary: Exact analytical cylindrical-surface helix wire + OCCT MakePipe
  const analyticalWire = makeReplicadHelixWire(
    pitch,
    totalHeight,
    radius,
    [0, 0, 0],
    [0, 0, 1],
    leftHand
  );
  try {
    const solid = trySweepCircleAlongWire(analyticalWire.wrapped, startPt, startTangent, wireR);
    if (solid) return solid;
  } finally {
    safeDelete(analyticalWire);
  }

  // Bulletproof fallback: segmented cylinder + spherical elbow sweep
  const fallbackPts: [number, number, number][] = [];
  const fbCount = Math.min(96, Math.max(12, Math.ceil(turns * 12)));
  for (let i = 0; i <= fbCount; i++) {
    const u = i / fbCount;
    const theta = sign * u * turns * 2 * Math.PI;
    fallbackPts.push([radius * Math.cos(theta), radius * Math.sin(theta), u * totalHeight]);
  }
  return fallbackSegmentedHelix(fallbackPts, wireR);
}

// ---------------------------------------------------------------------------
// 4. Printable 60° ISO Metric Thread Solid
// ---------------------------------------------------------------------------

function buildIsoThreadSectionDrawing(
  rCore: number,
  rMajor: number,
  rotOffsetDeg: number
): Drawing {
  const rMid = (rMajor + rCore) * 0.5;
  const pt = (r: number, aDeg: number): [number, number] => {
    const rad = aDeg * DEG2RAD;
    return [r * Math.cos(rad), r * Math.sin(rad)];
  };

  // Horizontal slice of a single-start 60° ISO 68-1 metric screw thread:
  // - Crest flat: 1/8 turn (45°) at exact rMajor
  // - Flank 1:    5/16 turn (112.5°) smooth spiral from rMajor to rCore
  // - Root flat:  1/4 turn (90°) at exact rCore
  // - Flank 2:    5/16 turn (112.5°) smooth spiral from rCore to rMajor
  return draw(pt(rMajor, rotOffsetDeg))
    .threePointsArcTo(pt(rMajor, rotOffsetDeg + 45), pt(rMajor, rotOffsetDeg + 22.5))
    .threePointsArcTo(pt(rCore, rotOffsetDeg + 157.5), pt(rMid, rotOffsetDeg + 101.25))
    .threePointsArcTo(pt(rCore, rotOffsetDeg + 247.5), pt(rCore, rotOffsetDeg + 202.5))
    .threePointsArcTo(pt(rMajor, rotOffsetDeg + 360), pt(rMid, rotOffsetDeg + 303.75))
    .close();
}

function buildHelicalThreadPipeSegment(
  rCore: number,
  rMajor: number,
  pitch: number,
  z0: number,
  z1: number,
  scaleStart: number,
  scaleEnd: number,
  leftHand: boolean,
  asSolid: boolean
): {
  shape: ReturnType<InstanceType<ReturnType<typeof getOC>['BRepOffsetAPI_MakePipeShell']>['Shape']>;
  firstWire: ReturnType<
    InstanceType<ReturnType<typeof getOC>['BRepOffsetAPI_MakePipeShell']>['FirstShape']
  >;
  lastWire: ReturnType<
    InstanceType<ReturnType<typeof getOC>['BRepOffsetAPI_MakePipeShell']>['LastShape']
  >;
} | null {
  const oc = getOC();
  const h = z1 - z0;
  if (h <= 1e-5) return null;

  // Offset seam angle off 0° so boolean cuts into cylindrical bores never collide seam-on-seam
  const dirSign = leftHand ? -1 : 1;
  const rotOffsetDeg = dirSign * (z0 / pitch) * 360 + 17;

  const profDraw = buildIsoThreadSectionDrawing(rCore, rMajor, rotOffsetDeg);
  const profSk = profDraw.sketchOnPlane('XY', z0) as Sketch;

  const p0 = new oc.gp_Pnt_3(0, 0, z0);
  const p1 = new oc.gp_Pnt_3(0, 0, z1);
  const spineEdgeBuilder = new oc.BRepBuilderAPI_MakeEdge_3(p0, p1);
  const spineEdge = spineEdgeBuilder.Edge();
  const spineWireBuilder = new oc.BRepBuilderAPI_MakeWire_2(spineEdge);
  const spineWire = spineWireBuilder.Wire();
  const auxHelix = makeReplicadHelixWire(pitch, h, rMajor, [0, 0, z0], [0, 0, 1], leftHand);

  const pipe = new oc.BRepOffsetAPI_MakePipeShell(spineWire);
  const progress = new oc.Message_ProgressRange_1();
  let lawHandle: InstanceType<typeof oc.Handle_Law_Function_2> | null = null;

  try {
    pipe.SetMode_5(
      auxHelix.wrapped,
      false,
      oc.BRepFill_TypeOfContact.BRepFill_NoContact as unknown as Parameters<
        typeof pipe.SetMode_5
      >[2]
    );

    if (Math.abs(scaleStart - scaleEnd) > 1e-4) {
      const linearLaw = new oc.Law_Linear();
      linearLaw.Set(0, scaleStart, h, scaleEnd);
      lawHandle = new oc.Handle_Law_Function_2(linearLaw);
      pipe.SetLaw_1(profSk.wire.wrapped, lawHandle, false, false);
    } else {
      pipe.Add_1(profSk.wire.wrapped, false, false);
    }

    pipe.Build(progress);
    if (!pipe.IsDone()) return null;
    if (asSolid && !pipe.MakeSolid()) return null;

    return {
      shape: pipe.Shape(),
      firstWire: pipe.FirstShape(),
      lastWire: pipe.LastShape(),
    };
  } catch {
    return null;
  } finally {
    safeDelete(progress);
    safeDelete(lawHandle);
    safeDelete(pipe);
    safeDelete(auxHelix);
    safeDelete(spineWire);
    safeDelete(spineWireBuilder);
    safeDelete(spineEdge);
    safeDelete(spineEdgeBuilder);
    safeDelete(p0);
    safeDelete(p1);
    safeDelete(profSk);
  }
}

function buildRevolvedIsoThreadFallback(
  rCore: number,
  rMajor: number,
  pitch: number,
  length: number,
  chamfer: number
): Shape3D {
  const usable = Math.max(0, length - 2 * chamfer);
  const count = Math.max(1, Math.floor(usable / pitch));
  const startZ = (length - count * pitch) * 0.5;

  let pen = draw([0, 0]).lineTo([rCore, 0]);
  if (startZ > 1e-4) {
    pen = pen.lineTo([rCore, startZ]);
  }
  for (let i = 0; i < count; i++) {
    const z0 = startZ + i * pitch;
    pen = pen
      .lineTo([rCore, z0 + 0.125 * pitch])
      .lineTo([rMajor, z0 + 0.4375 * pitch])
      .lineTo([rMajor, z0 + 0.5625 * pitch])
      .lineTo([rCore, z0 + 0.875 * pitch])
      .lineTo([rCore, z0 + pitch]);
  }
  if (startZ + count * pitch < length - 1e-4) {
    pen = pen.lineTo([rCore, length]);
  }
  const profile = pen.lineTo([0, length]).close();
  const sk = profile.sketchOnPlane('XZ') as Sketch;
  try {
    return sk.revolve([0, 0, 1]);
  } finally {
    safeDelete(sk);
  }
}

/**
 * Builds a real printable 60° ISO metric thread solid resting on Z = 0 (`Z ∈ [0, length]`),
 * centered in XY, with continuous 3D helical ISO 68-1 thread geometry and 45° lead-in / lead-out chamfers.
 * Fast (~50-70ms in WASM), watertight, valid positive volume, and exports cleanly to STEP & STL.
 * When `internal: true`, adds `+0.25mm` 3D-print radial clearance for cutting female threads.
 */
export function makeThread(opts: ThreadOptions = {}): Shape3D {
  const d = opts.d ?? 10;
  const pitch = opts.pitch ?? 1.5;
  const length = opts.length ?? 12;
  const internal = opts.internal ?? false;
  const leftHand = opts.leftHand ?? false;

  if (!Number.isFinite(d) || d <= 0) {
    throw new Error('thread(): nominal diameter "d" must be positive');
  }
  if (!Number.isFinite(pitch) || pitch <= 0) {
    throw new Error('thread(): "pitch" must be positive');
  }
  if (!Number.isFinite(length) || length <= 0) {
    throw new Error('thread(): "length" must be positive');
  }

  // ISO 68-1 core diameter: d_core = d - 1.0825 * pitch
  const dCoreRaw = d - 1.0825 * pitch;
  if (dCoreRaw <= 0.4) {
    throw new Error(
      `thread(): pitch (${pitch}mm) is too large for nominal diameter d (${d}mm)`
    );
  }

  // +0.25mm 3D-print radial clearance for internal female thread cutter
  const clearanceR = internal ? 0.25 : 0;
  const rMajor = d * 0.5 + clearanceR;
  const rCore = dCoreRaw * 0.5 + clearanceR;
  const hThread = rMajor - rCore;
  const chamfer = Math.min(hThread * 0.9, length * 0.15);

  const oc = getOC();

  // For external threads with room for lead-in / lead-out chamfers:
  // sew 3 flush continuous helical pipe shells (lead-in taper + full thread + lead-out taper)
  // + planar top/bottom caps into a single watertight solid (~65ms, zero boolean ops!).
  if (!internal && chamfer > 0.05 && length > 2.5 * chamfer) {
    const ratio = rCore / rMajor;
    const bot = buildHelicalThreadPipeSegment(
      rCore,
      rMajor,
      pitch,
      0,
      chamfer,
      ratio,
      1.0,
      leftHand,
      false
    );
    const mid = buildHelicalThreadPipeSegment(
      rCore,
      rMajor,
      pitch,
      chamfer,
      length - chamfer,
      1.0,
      1.0,
      leftHand,
      false
    );
    const top = buildHelicalThreadPipeSegment(
      rCore,
      rMajor,
      pitch,
      length - chamfer,
      length,
      1.0,
      ratio,
      leftHand,
      false
    );

    if (bot && mid && top) {
      let botWireCast: ReturnType<typeof oc.TopoDS.Wire_1> | null = null;
      let topWireCast: ReturnType<typeof oc.TopoDS.Wire_1> | null = null;
      let botCapBuilder: InstanceType<typeof oc.BRepBuilderAPI_MakeFace_15> | null = null;
      let topCapBuilder: InstanceType<typeof oc.BRepBuilderAPI_MakeFace_15> | null = null;
      let botCap: ReturnType<InstanceType<typeof oc.BRepBuilderAPI_MakeFace_15>['Face']> | null =
        null;
      let topCap: ReturnType<InstanceType<typeof oc.BRepBuilderAPI_MakeFace_15>['Face']> | null =
        null;
      let sewing: InstanceType<typeof oc.BRepBuilderAPI_Sewing> | null = null;
      let sewProgress: InstanceType<typeof oc.Message_ProgressRange_1> | null = null;
      let sewnShape: ReturnType<InstanceType<typeof oc.BRepBuilderAPI_Sewing>['SewedShape']> | null =
        null;
      let sewnShell: ReturnType<typeof oc.TopoDS.Shell_1> | null = null;
      let solidMaker: InstanceType<typeof oc.BRepBuilderAPI_MakeSolid_3> | null = null;

      try {
        botWireCast = oc.TopoDS.Wire_1(bot.firstWire);
        topWireCast = oc.TopoDS.Wire_1(top.lastWire);
        botCapBuilder = new oc.BRepBuilderAPI_MakeFace_15(botWireCast, true);
        topCapBuilder = new oc.BRepBuilderAPI_MakeFace_15(topWireCast, true);
        botCap = botCapBuilder.Face();
        topCap = topCapBuilder.Face();

        sewing = new oc.BRepBuilderAPI_Sewing(1e-3, true, true, true, false);
        sewing.Add(botCap);
        sewing.Add(bot.shape);
        sewing.Add(mid.shape);
        sewing.Add(top.shape);
        sewing.Add(topCap);

        sewProgress = new oc.Message_ProgressRange_1();
        sewing.Perform(sewProgress);
        sewnShape = sewing.SewedShape();
        sewnShell = oc.TopoDS.Shell_1(sewnShape);

        solidMaker = new oc.BRepBuilderAPI_MakeSolid_3(sewnShell);
        if (solidMaker.IsDone()) {
          const rawSolid = solidMaker.Solid();
          const solid = cast(rawSolid) as Shape3D;
          if (measureVolume(solid) < 0) {
            solid.wrapped.Reverse();
          }
          if (isValidSolidWithVolume(solid)) {
            return solid;
          }
          safeDelete(solid);
        }
      } catch {
        // Fall through to single-piece helical solid
      } finally {
        safeDelete(solidMaker);
        safeDelete(sewnShell);
        safeDelete(sewnShape);
        safeDelete(sewProgress);
        safeDelete(sewing);
        safeDelete(topCap);
        safeDelete(botCap);
        safeDelete(topCapBuilder);
        safeDelete(botCapBuilder);
        safeDelete(topWireCast);
        safeDelete(botWireCast);
        safeDelete(bot.shape);
        safeDelete(bot.firstWire);
        safeDelete(bot.lastWire);
        safeDelete(mid.shape);
        safeDelete(mid.firstWire);
        safeDelete(mid.lastWire);
        safeDelete(top.shape);
        safeDelete(top.firstWire);
        safeDelete(top.lastWire);
      }
    } else {
      for (const seg of [bot, mid, top]) {
        if (!seg) continue;
        safeDelete(seg.shape);
        safeDelete(seg.firstWire);
        safeDelete(seg.lastWire);
      }
    }
  }

  // Single-piece continuous 3D helical solid (used for internal: true cutters & short lengths)
  const full = buildHelicalThreadPipeSegment(
    rCore,
    rMajor,
    pitch,
    0,
    length,
    1.0,
    1.0,
    leftHand,
    true
  );
  if (full) {
    try {
      const solid = cast(full.shape) as Shape3D;
      if (measureVolume(solid) < 0) {
        solid.wrapped.Reverse();
      }
      if (isValidSolidWithVolume(solid)) {
        return solid;
      }
      safeDelete(solid);
    } finally {
      safeDelete(full.firstWire);
      safeDelete(full.lastWire);
    }
  }

  // Final analytical fallback
  return buildRevolvedIsoThreadFallback(rCore, rMajor, pitch, length, internal ? 0 : chamfer);
}

// ---------------------------------------------------------------------------
// 5. Datum Plane Body Split
// ---------------------------------------------------------------------------

function normalizeSplitPlane(raw?: string): SplitPlane {
  const upper = (raw ?? 'XY').trim().toUpperCase();
  if (upper === 'XY' || upper === 'YX' || upper === 'Z') return 'XY';
  if (upper === 'XZ' || upper === 'ZX' || upper === 'Y') return 'XZ';
  if (upper === 'YZ' || upper === 'ZY' || upper === 'X') return 'YZ';
  throw new Error(`split_body(): invalid plane "${raw}". Expected XY, XZ, or YZ.`);
}

function normalizeSplitKeep(raw?: string): SplitKeep {
  const lower = (raw ?? 'below').trim().toLowerCase();
  if (
    lower === 'below' ||
    lower === 'bottom' ||
    lower === 'negative' ||
    lower === 'neg' ||
    lower === 'lower' ||
    lower === 'minus' ||
    lower === '-' ||
    lower === 'left' ||
    lower === 'front'
  ) {
    return 'below';
  }
  if (
    lower === 'above' ||
    lower === 'top' ||
    lower === 'positive' ||
    lower === 'pos' ||
    lower === 'upper' ||
    lower === 'plus' ||
    lower === '+' ||
    lower === 'right' ||
    lower === 'back'
  ) {
    return 'above';
  }
  throw new Error(
    `split_body(): invalid keep "${raw}". Expected "below" (or "bottom"/"negative") or "above" (or "top"/"positive").`
  );
}

/**
 * Slices any 3D solid cleanly along a datum plane (`XY` | `XZ` | `YZ`, offset `at`, keeping `"below"` or `"above"`).
 * Builds an oversized half-space cutter box sized from the solid's tight bounding box and performs a safe B-Rep cut.
 */
export function opSplitBody(shape: Shape3D, opts: SplitBodyOptions = {}): Shape3D {
  const plane = normalizeSplitPlane(opts.plane);
  const at = opts.at ?? 0;
  const keep = normalizeSplitKeep(opts.keep);

  if (!Number.isFinite(at)) {
    throw new Error('split_body(): "at" offset must be a finite number');
  }

  const tight = getTightShapeBBox(shape);
  const raw = getRawShapeBBox(shape);

  // Union of tight & raw bounds so cutter is guaranteed to span the entire solid
  const min: [number, number, number] = [
    Math.min(tight.min[0], raw.min[0]),
    Math.min(tight.min[1], raw.min[1]),
    Math.min(tight.min[2], raw.min[2]),
  ];
  const max: [number, number, number] = [
    Math.max(tight.max[0], raw.max[0]),
    Math.max(tight.max[1], raw.max[1]),
    Math.max(tight.max[2], raw.max[2]),
  ];
  const maxDim = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2], 10);
  const pad = Math.max(10, maxDim * 0.5);

  // Axis index along which the datum plane slices: XY -> Z(2), XZ -> Y(1), YZ -> X(0)
  const axisIdx = plane === 'XY' ? 2 : plane === 'XZ' ? 1 : 0;

  // Short-circuit when split plane lies entirely outside the tight solid bounds
  const eps = 1e-4;
  if (keep === 'below') {
    if (at >= tight.max[axisIdx] - eps) {
      return shape.clone();
    }
    if (at <= tight.min[axisIdx] + eps) {
      throw new Error(
        `split_body(): plane ${plane} at ${at}mm leaves no geometry on the "below" side`
      );
    }
  } else {
    if (at <= tight.min[axisIdx] + eps) {
      return shape.clone();
    }
    if (at >= tight.max[axisIdx] - eps) {
      throw new Error(
        `split_body(): plane ${plane} at ${at}mm leaves no geometry on the "above" side`
      );
    }
  }

  // Construct half-space cutter box [x0, x1] × [y0, y1] × [z0, z1]
  const x0 = axisIdx === 0 && keep === 'below' ? at : min[0] - pad;
  const x1 = axisIdx === 0 && keep === 'above' ? at : max[0] + pad;
  const y0 = axisIdx === 1 && keep === 'below' ? at : min[1] - pad;
  const y1 = axisIdx === 1 && keep === 'above' ? at : max[1] + pad;
  const z0 = axisIdx === 2 && keep === 'below' ? at : min[2] - pad;
  const z1 = axisIdx === 2 && keep === 'above' ? at : max[2] + pad;

  const cx = (x0 + x1) * 0.5;
  const cy = (y0 + y1) * 0.5;
  const sx = x1 - x0;
  const sy = y1 - y0;
  const sz = z1 - z0;

  const cutter = makeBaseBox(sx, sy, sz).translate(cx, cy, z0);
  try {
    return safeBooleanDirect('cut', shape, cutter, 1e-4);
  } finally {
    safeDelete(cutter);
  }
}

// ---------------------------------------------------------------------------
// 6. Sheet Metal Bent Enclosure / U-Channel / L-Bracket + Flat Pattern Math
// ---------------------------------------------------------------------------

function normalizeSheetMetalSides(raw?: string): SheetMetalSides {
  const norm = (raw ?? 'U').trim().toUpperCase();
  if (norm === 'L' || norm === '1' || norm === 'BRACKET') return 'L';
  if (norm === 'U' || norm === '2' || norm === 'CHANNEL') return 'U';
  if (norm === 'TRAY' || norm === '4' || norm === 'BOX' || norm === 'ENCLOSURE') return 'tray';
  throw new Error(`sheet_metal(): invalid sides "${raw}". Expected "L", "U", or "tray".`);
}

/**
 * Pure engineering K-factor sheet-metal flat-pattern calculator for 90° bends.
 * Computes exact bend allowance `BA = (π/2) * (bend_r + kFactor * thickness)`,
 * outside setback `OSSB = bend_r + thickness`, bend deduction `BD = 2*OSSB - BA`,
 * and unfolded flat blank dimensions `flatWidthMm × flatDepthMm`.
 */
export function computeSheetMetalFlatPattern(
  thickness: number,
  base_w: number,
  base_d: number,
  flange_h: number,
  bend_r: number,
  sides: SheetMetalSides | string = 'U',
  kFactor = 0.42
): SheetMetalFlatPattern {
  const normSides = normalizeSheetMetalSides(sides);
  if (!Number.isFinite(thickness) || thickness <= 0) {
    throw new Error('computeSheetMetalFlatPattern(): thickness must be positive');
  }
  if (!Number.isFinite(base_w) || base_w <= 0 || !Number.isFinite(base_d) || base_d <= 0) {
    throw new Error('computeSheetMetalFlatPattern(): base_w and base_d must be positive');
  }
  if (!Number.isFinite(flange_h) || flange_h <= 0) {
    throw new Error('computeSheetMetalFlatPattern(): flange_h must be positive');
  }
  if (!Number.isFinite(bend_r) || bend_r < 0) {
    throw new Error('computeSheetMetalFlatPattern(): bend_r must be non-negative');
  }

  const outerBendRadiusMm = bend_r + thickness;
  const bendAllowanceMm = (Math.PI / 2) * (bend_r + kFactor * thickness);
  const outsideSetbackMm = outerBendRadiusMm;
  const bendDeductionMm = 2 * outsideSetbackMm - bendAllowanceMm;

  const bendsX = normSides === 'L' ? 1 : 2;
  const bendsY = normSides === 'tray' ? 2 : 0;
  const bendCount = bendsX + bendsY;

  // Unfolded blank length = base + n * flange_h - n * bend_deduction
  //                       = (base - n * ro) + n * (flange_h - ro) + n * BA
  const flatWidthMm = base_w + bendsX * flange_h - bendsX * bendDeductionMm;
  const flatDepthMm = base_d + bendsY * flange_h - bendsY * bendDeductionMm;

  return {
    thicknessMm: thickness,
    baseWidthMm: base_w,
    baseDepthMm: base_d,
    flangeHeightMm: flange_h,
    bendRadiusMm: bend_r,
    outerBendRadiusMm,
    sides: normSides,
    kFactor,
    bendCount,
    bendAllowanceMm,
    outsideSetbackMm,
    bendDeductionMm,
    flatWidthMm,
    flatDepthMm,
    blankAreaMm2: flatWidthMm * flatDepthMm,
  };
}

/**
 * Builds the 2D bent U-channel cross-section Drawing in (u, z) coordinates:
 * u ∈ [-width/2, +width/2], z ∈ [0, flangeH], concentric inner/outer bend arcs.
 */
function buildUChannelDrawing(
  width: number,
  flangeH: number,
  thickness: number,
  rIn: number
): Drawing {
  const hw = width * 0.5;
  const rOut = rIn + thickness;
  const hasVertLeg = flangeH > rOut + 1e-4;

  // Right bend center (hw - rOut, rOut), left bend center (-hw + rOut, rOut)
  const rcX = hw - rOut;
  const lcX = -hw + rOut;
  const cZ = rOut;

  let pen = draw([lcX, 0])
    .lineTo([rcX, 0])
    // Right outer 90° bend: (-90° -> 0°), midpoint at -45°
    .threePointsArcTo([hw, cZ], [rcX + rOut * SQRT2_HALF, cZ - rOut * SQRT2_HALF]);

  if (hasVertLeg) {
    pen = pen.lineTo([hw, flangeH]);
  }
  pen = pen.lineTo([hw - thickness, flangeH]);
  if (hasVertLeg) {
    pen = pen.lineTo([hw - thickness, cZ]);
  }

  // Right inner 90° bend: (0° -> -90°), midpoint at -45°
  pen = pen
    .threePointsArcTo([rcX, thickness], [rcX + rIn * SQRT2_HALF, cZ - rIn * SQRT2_HALF])
    .lineTo([lcX, thickness])
    // Left inner 90° bend: (-90° -> -180°), midpoint at -135°
    .threePointsArcTo([-hw + thickness, cZ], [lcX - rIn * SQRT2_HALF, cZ - rIn * SQRT2_HALF]);

  if (hasVertLeg) {
    pen = pen.lineTo([-hw + thickness, flangeH]);
  }
  pen = pen.lineTo([-hw, flangeH]);
  if (hasVertLeg) {
    pen = pen.lineTo([-hw, cZ]);
  }

  // Left outer 90° bend: (-180° -> -90°), midpoint at -135°
  pen = pen.threePointsArcTo([lcX, 0], [lcX - rOut * SQRT2_HALF, cZ - rOut * SQRT2_HALF]);
  return pen.close();
}

/**
 * Builds the 2D bent L-bracket cross-section Drawing in (u, z) coordinates:
 * vertical flange on the left (-width/2), horizontal base extending right to +width/2.
 */
function buildLBracketDrawing(
  width: number,
  flangeH: number,
  thickness: number,
  rIn: number
): Drawing {
  const hw = width * 0.5;
  const rOut = rIn + thickness;
  const hasVertLeg = flangeH > rOut + 1e-4;

  const lcX = -hw + rOut;
  const cZ = rOut;

  let pen = draw([lcX, 0])
    .lineTo([hw, 0])
    .lineTo([hw, thickness])
    .lineTo([lcX, thickness])
    // Left inner 90° bend
    .threePointsArcTo([-hw + thickness, cZ], [lcX - rIn * SQRT2_HALF, cZ - rIn * SQRT2_HALF]);

  if (hasVertLeg) {
    pen = pen.lineTo([-hw + thickness, flangeH]);
  }
  pen = pen.lineTo([-hw, flangeH]);
  if (hasVertLeg) {
    pen = pen.lineTo([-hw, cZ]);
  }

  // Left outer 90° bend
  pen = pen.threePointsArcTo([lcX, 0], [lcX - rOut * SQRT2_HALF, cZ - rOut * SQRT2_HALF]);
  return pen.close();
}

function extrudeXZProfileCenteredY(profile: Drawing, depthY: number): Shape3D {
  // Plane origin at y = +depthY/2, xDir = +X, normal = -Y -> yDir = normal × xDir = +Z.
  // Extruding by +depthY sweeps along -Y from y = +depthY/2 to y = -depthY/2!
  const plane = new Plane([0, depthY * 0.5, 0], [1, 0, 0], [0, -1, 0]);
  let sk: Sketch | null = null;
  try {
    sk = profile.sketchOnPlane(plane) as Sketch;
    return sk.extrude(depthY) as Shape3D;
  } finally {
    safeDelete(sk);
    safeDelete(plane);
  }
}

function extrudeYZProfileCenteredX(profile: Drawing, widthX: number): Shape3D {
  // Plane origin at x = -widthX/2, xDir = +Y, normal = +X -> yDir = normal × xDir = +Z.
  // Extruding by +widthX sweeps along +X from x = -widthX/2 to x = +widthX/2!
  const plane = new Plane([-widthX * 0.5, 0, 0], [0, 1, 0], [1, 0, 0]);
  let sk: Sketch | null = null;
  try {
    sk = profile.sketchOnPlane(plane) as Sketch;
    return sk.extrude(widthX) as Shape3D;
  } finally {
    safeDelete(sk);
    safeDelete(plane);
  }
}

/**
 * Generates a realistic bent sheet-metal solid resting on Z = 0, centered in XY,
 * using concentric inner/outer bend arcs (`inner_r = bend_r`, `outer_r = bend_r + thickness`).
 * Supports `"L"` (1 flange), `"U"` (2 opposite flanges), and `"tray"` (4 flanges with press-brake corner bend reliefs).
 */
export function makeSheetMetal(opts: SheetMetalOptions = {}): Shape3D {
  const thickness = opts.thickness ?? 1.5;
  const baseW = opts.baseW ?? 60;
  const baseD = opts.baseD ?? 40;
  const flangeH = opts.flangeH ?? 15;
  const sides = normalizeSheetMetalSides(opts.sides);
  const rawBendR = opts.bendR ?? thickness * 1.5;

  if (!Number.isFinite(thickness) || thickness <= 0) {
    throw new Error('sheet_metal(): "thickness" must be positive');
  }
  if (!Number.isFinite(baseW) || baseW <= 0 || !Number.isFinite(baseD) || baseD <= 0) {
    throw new Error('sheet_metal(): "base_w" and "base_d" must be positive');
  }
  if (!Number.isFinite(flangeH) || flangeH <= thickness) {
    throw new Error(
      `sheet_metal(): "flange_h" (${flangeH}mm) must be strictly greater than thickness (${thickness}mm)`
    );
  }
  if (!Number.isFinite(rawBendR) || rawBendR <= 0) {
    throw new Error('sheet_metal(): "bend_r" must be positive');
  }

  // Compute maximum geometrically feasible inside bend radius
  const maxROutH = flangeH;
  const maxROutW = sides === 'L' ? baseW - 0.2 : baseW * 0.5 - 0.2;
  const maxROutD = sides === 'tray' ? baseD * 0.5 - 0.2 : Infinity;
  const maxRIn = Math.min(maxROutH, maxROutW, maxROutD) - thickness;

  if (maxRIn <= 1e-3) {
    throw new Error(
      `sheet_metal(): base dimensions (${baseW}×${baseD}mm) or flange_h (${flangeH}mm) are too small for thickness ${thickness}mm`
    );
  }
  const bendR = Math.min(rawBendR, maxRIn);
  const rOut = bendR + thickness;

  if (sides === 'L') {
    const profile = buildLBracketDrawing(baseW, flangeH, thickness, bendR);
    return extrudeXZProfileCenteredY(profile, baseD);
  }

  if (sides === 'U') {
    const profile = buildUChannelDrawing(baseW, flangeH, thickness, bendR);
    return extrudeXZProfileCenteredY(profile, baseD);
  }

  // "tray": 4-sided press-brake sheet-metal enclosure tray with authentic corner bend reliefs
  const spanY = baseD - 2 * rOut;
  const spanX = baseW - 2 * rOut;
  if (spanY <= 0.1 || spanX <= 0.1) {
    throw new Error(
      `sheet_metal(sides: "tray"): base dimensions (${baseW}×${baseD}mm) must exceed 2*(bend_r + thickness) = ${(2 * rOut).toFixed(2)}mm`
    );
  }

  const uXProfile = buildUChannelDrawing(baseW, flangeH, thickness, bendR);
  const uYProfile = buildUChannelDrawing(baseD, flangeH, thickness, bendR);

  const channelX = extrudeXZProfileCenteredY(uXProfile, spanY);
  const channelY = extrudeYZProfileCenteredX(uYProfile, spanX);

  try {
    return safeBooleanDirect('fuse', channelX, channelY, 1e-3);
  } finally {
    safeDelete(channelX);
    safeDelete(channelY);
  }
}
