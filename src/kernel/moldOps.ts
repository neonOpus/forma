import {
  Face,
  Plane,
  Shape3D,
  Sketch,
  Wire,
  cast,
  draw,
  drawRoundedRectangle,
  getOC,
  makeFace,
  measureArea,
  measureVolume,
  revolution,
} from 'replicad';

const DEG2RAD = Math.PI / 180;

// ---------------------------------------------------------------------------
// Public Option Interfaces
// ---------------------------------------------------------------------------

export interface DraftOptions {
  /** Draft angle in degrees (non-zero, |angleDeg| <= 30). Positive tapers inward along +pullDir. */
  angleDeg: number;
  /** Mold pull axis direction: 'Z' | 'X' | 'Y' (also supports '+Z', '-Z', '+X', '-X', '+Y', '-Y'). */
  pullDir?: 'Z' | 'X' | 'Y' | string;
  /** Coordinate along pull axis where the neutral (fixed) plane sits. Defaults to bbox.min[axis]. */
  neutral?: number;
}

export interface SnapHookOptions {
  /** Extruded hook width along Y (centered on Y = 0), mm. Default 8. */
  width?: number;
  /** Cantilevered beam length above mounting base, mm. Default 18. */
  length?: number;
  /** Beam root thickness along X, mm (tapers to 0.78× at tip). Default 2.2. */
  thickness?: number;
  /** 90° retention undercut shelf protrusion along +X, mm. Default 2.0. */
  hookDepth?: number;
  /** Vertical height of the barb + 45° lead-in insertion ramp zone, mm. Default 4.0. */
  hookHeight?: number;
  /** Rectangular mounting base height resting at Z = 0, mm. Default 2.0. */
  baseH?: number;
}

export interface EnclosureLipOptions {
  /** Outer enclosure width along X, mm. Default 80. */
  w?: number;
  /** Outer enclosure depth along Y, mm. Default 50. */
  d?: number;
  /** Nominal enclosure shell wall thickness, mm. Default 2.5. */
  wall?: number;
  /** Interlocking lip height along +Z (resting at Z = 0), mm. Default 3.0. */
  lipH?: number;
  /** Outer enclosure corner radius, mm. Default 5. */
  cornerR?: number;
  /** Radial mating tolerance between male inner lip and female outer rim, mm. Default 0.2. */
  clearance?: number;
  /** false (default) = male inner step lip; true = female outer step rim / groove mate. */
  groove?: boolean;
}

// ---------------------------------------------------------------------------
// Internal Geometry & OCCT Memory Hygiene Helpers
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

function dot3(a: [number, number, number], b: [number, number, number]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function normalizeVec3(v: [number, number, number]): [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len < 1e-12) return [0, 0, 1];
  return [v[0] / len, v[1] / len, v[2] / len];
}

/**
 * Direct OCCT boolean WITHOUT calling SimplifyResult (ShapeUpgrade_UnifySameDomain),
 * preventing WASM hangs on complex curved/conical/filleted intersections.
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

function getRawShapeBBox(shape: {
  boundingBox: { bounds: [[number, number, number], [number, number, number]]; delete(): void };
}): BBox3D {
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

function getTightShapeBBox(shape: {
  wrapped: unknown;
  boundingBox: { bounds: [[number, number, number], [number, number, number]]; delete(): void };
}): BBox3D {
  const oc = getOC();
  const bb = new oc.Bnd_Box_1();
  let pMin: ReturnType<typeof bb.CornerMin> | null = null;
  let pMax: ReturnType<typeof bb.CornerMax> | null = null;
  try {
    oc.BRepBndLib.AddOptimal(
      shape.wrapped as Parameters<typeof oc.BRepBndLib.AddOptimal>[0],
      bb,
      false,
      false
    );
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

/**
 * Extracts exact topological vertex points (plus AddOptimal AABB corners of any non-planar
 * faces) without running BRepMesh triangulation, for O(V) convex hull wall testing.
 */
function extractHullSamplePoints(shape: Shape3D, summaries?: FaceSummary[]): number[] {
  const oc = getOC();
  const pts: number[] = [];
  const exp = new oc.TopExp_Explorer_2(
    shape.wrapped,
    oc.TopAbs_ShapeEnum.TopAbs_VERTEX as unknown as Parameters<
      typeof oc.TopExp_Explorer_2.prototype.Init
    >[1],
    oc.TopAbs_ShapeEnum.TopAbs_SHAPE as unknown as Parameters<
      typeof oc.TopExp_Explorer_2.prototype.Init
    >[2]
  );
  try {
    while (exp.More()) {
      const cur = exp.Current();
      let vtx: ReturnType<typeof oc.TopoDS.Vertex_1> | null = null;
      let pnt: ReturnType<typeof oc.BRep_Tool.Pnt> | null = null;
      try {
        vtx = oc.TopoDS.Vertex_1(cur);
        pnt = oc.BRep_Tool.Pnt(vtx);
        pts.push(pnt.X(), pnt.Y(), pnt.Z());
      } finally {
        safeDelete(pnt);
        safeDelete(vtx);
        safeDelete(cur);
      }
      exp.Next();
    }
  } finally {
    safeDelete(exp);
  }

  if (summaries) {
    for (const s of summaries) {
      if (s.geomType === 'PLANE' || s.geomType === 'PLAN') continue;
      const fb = getTightShapeBBox(s.face);
      const [x0, y0, z0] = fb.min;
      const [x1, y1, z1] = fb.max;
      pts.push(
        x0, y0, z0, x1, y0, z0, x0, y1, z0, x1, y1, z0,
        x0, y0, z1, x1, y0, z1, x0, y1, z1, x1, y1, z1
      );
    }
  }

  return pts;
}

function isValidSolidWithVolume(shape: Shape3D | null | undefined): boolean {
  if (!shape) return false;
  try {
    if (shape.isNull) return false;
    const vol = measureVolume(shape);
    if (!Number.isFinite(vol) || vol <= 1e-4) return false;
    const faces = shape.faces;
    const hasFaces = faces.length > 0;
    for (const f of faces) safeDelete(f);
    return hasFaces;
  } catch {
    return false;
  }
}

/**
 * Ensures a closed B-Rep solid has outward-pointing normals and strictly positive signed volume.
 * Fixes inverted shell orientation that can occur when lofting CW wires from a -Z base face.
 */
function ensurePositiveOrientation(shape: Shape3D): void {
  const oc = getOC();
  try {
    const vol = measureVolume(shape);
    if (Number.isFinite(vol) && vol > 1e-4) return;
    const ta = oc.TopAbs_ShapeEnum;
    if (shape.wrapped.ShapeType() === ta.TopAbs_SOLID) {
      oc.BRepLib.OrientClosedSolid(oc.TopoDS.Solid_1(shape.wrapped));
    }
    const fixedVol = measureVolume(shape);
    if (Number.isFinite(fixedVol) && fixedVol < -1e-4) {
      shape.wrapped.Reverse();
    }
  } catch {
    // Best effort; caller validates via isValidSolidWithVolume
  }
}

interface FaceSummary {
  face: Face;
  geomType: string;
  normal: [number, number, number];
  center: [number, number, number];
  area: number;
  bbox: BBox3D;
}

function summarizeFaces(shape: Shape3D): FaceSummary[] {
  const rawFaces = shape.faces;
  const out: FaceSummary[] = [];
  for (const face of rawFaces) {
    let normal: [number, number, number] = [0, 0, 1];
    let center: [number, number, number] = [0, 0, 0];
    try {
      const nVec = face.normalAt();
      normal = normalizeVec3([nVec.x, nVec.y, nVec.z]);
      safeDelete(nVec);
    } catch {
      // keep default
    }
    try {
      const cVec = face.center;
      center = [cVec.x, cVec.y, cVec.z];
      safeDelete(cVec);
    } catch {
      // keep default
    }
    let area = 0;
    try {
      area = Math.abs(measureArea(face));
    } catch {
      area = 0;
    }
    const bbox = getRawShapeBBox(face);
    const geomType = String(face.geomType || 'OTHER').toUpperCase();
    out.push({ face, geomType, normal, center, area, bbox });
  }
  return out;
}

function disposeFaceSummaries(summaries: FaceSummary[]): void {
  for (const s of summaries) {
    safeDelete(s.face);
  }
}

// ---------------------------------------------------------------------------
// Pull Direction Canonicalization (Rotate any ±X / ±Y / ±Z to +Z and back)
// ---------------------------------------------------------------------------

interface PullFrame {
  axisIndex: 0 | 1 | 2;
  sign: 1 | -1;
  pullVec: [number, number, number];
  toCanonicalZ: (s: Shape3D) => Shape3D;
  fromCanonicalZ: (s: Shape3D) => Shape3D;
}

function resolvePullFrame(rawPull?: string): PullFrame {
  const norm = (rawPull ?? 'Z').trim().toUpperCase();
  switch (norm) {
    case 'Z':
    case '+Z':
    case 'TOP':
      return {
        axisIndex: 2,
        sign: 1,
        pullVec: [0, 0, 1],
        toCanonicalZ: (s) => s.clone(),
        fromCanonicalZ: (s) => s.clone(),
      };
    case '-Z':
    case 'BOTTOM':
      return {
        axisIndex: 2,
        sign: -1,
        pullVec: [0, 0, -1],
        toCanonicalZ: (s) => s.clone().rotate(180, [0, 0, 0], [1, 0, 0]),
        fromCanonicalZ: (s) => s.clone().rotate(-180, [0, 0, 0], [1, 0, 0]),
      };
    case 'X':
    case '+X':
    case 'RIGHT':
      // Rotate -90deg about Y maps +X -> +Z; inverse is +90deg about Y
      return {
        axisIndex: 0,
        sign: 1,
        pullVec: [1, 0, 0],
        toCanonicalZ: (s) => s.clone().rotate(-90, [0, 0, 0], [0, 1, 0]),
        fromCanonicalZ: (s) => s.clone().rotate(90, [0, 0, 0], [0, 1, 0]),
      };
    case '-X':
    case 'LEFT':
      // Rotate +90deg about Y maps -X -> +Z; inverse is -90deg about Y
      return {
        axisIndex: 0,
        sign: -1,
        pullVec: [-1, 0, 0],
        toCanonicalZ: (s) => s.clone().rotate(90, [0, 0, 0], [0, 1, 0]),
        fromCanonicalZ: (s) => s.clone().rotate(-90, [0, 0, 0], [0, 1, 0]),
      };
    case 'Y':
    case '+Y':
    case 'BACK':
      // Rotate +90deg about X maps +Y -> +Z; inverse is -90deg about X
      return {
        axisIndex: 1,
        sign: 1,
        pullVec: [0, 1, 0],
        toCanonicalZ: (s) => s.clone().rotate(90, [0, 0, 0], [1, 0, 0]),
        fromCanonicalZ: (s) => s.clone().rotate(-90, [0, 0, 0], [1, 0, 0]),
      };
    case '-Y':
    case 'FRONT':
      // Rotate -90deg about X maps -Y -> +Z; inverse is +90deg about X
      return {
        axisIndex: 1,
        sign: -1,
        pullVec: [0, -1, 0],
        toCanonicalZ: (s) => s.clone().rotate(-90, [0, 0, 0], [1, 0, 0]),
        fromCanonicalZ: (s) => s.clone().rotate(90, [0, 0, 0], [1, 0, 0]),
      };
    default:
      throw new Error(
        `draft(): invalid pull direction "${rawPull}". Expected Z, X, or Y (optionally prefixed with + or -).`
      );
  }
}

// ---------------------------------------------------------------------------
// 1. Injection-Molding Draft Angle B-Rep Engine
// ---------------------------------------------------------------------------

/**
 * Dynamically invokes OCCT's `BRepOffsetAPI_DraftAngle` if the active WASM runtime
 * includes that module; returns `null` when unavailable (e.g. standard replicad_single.wasm)
 * so our exact native OCCT B-Rep drafting engine executes seamlessly.
 */
function tryNativeOcctDraftAngle(
  workShape: Shape3D,
  angleRad: number,
  neutralZ: number
): Shape3D | null {
  const oc = getOC() as unknown as Record<string, unknown>;
  const DraftCtor = oc.BRepOffsetAPI_DraftAngle_2 as
    | (new (shape: unknown) => {
        Add_1: (
          face: unknown,
          dir: unknown,
          angle: number,
          neutralPlane: unknown,
          flag: boolean
        ) => void;
        Build: (progress?: unknown) => void;
        IsDone: () => boolean;
        Shape: () => unknown;
        delete: () => void;
      })
    | undefined;
  const PlnCtor = oc.gp_Pln_3 as (new (p: unknown, d: unknown) => { delete: () => void }) | undefined;
  if (!DraftCtor || !PlnCtor) {
    return null;
  }

  const ocTyped = getOC();
  const dir = new ocTyped.gp_Dir_4(0, 0, 1);
  const pt = new ocTyped.gp_Pnt_3(0, 0, neutralZ);
  const pln = new PlnCtor(pt, dir);
  const progress = new ocTyped.Message_ProgressRange_1();
  const summaries = summarizeFaces(workShape);

  const attempt = (planarOnly: boolean): Shape3D | null => {
    const draft = new DraftCtor(workShape.wrapped);
    try {
      let added = 0;
      for (const s of summaries) {
        const isPlanar = s.geomType === 'PLANE' || s.geomType === 'PLAN';
        const isCyl = s.geomType === 'CYLINDRE' || s.geomType === 'CYLINDER';
        if (planarOnly && !isPlanar) continue;
        if (!isPlanar && !isCyl) continue;
        if (Math.abs(s.normal[2]) < 0.15) {
          draft.Add_1(s.face.wrapped, dir, angleRad, pln, true);
          added++;
        }
      }
      if (added === 0) return null;
      draft.Build(progress);
      if (!draft.IsDone()) return null;
      const result = cast(draft.Shape() as Parameters<typeof cast>[0]) as Shape3D;
      if (!isValidSolidWithVolume(result)) {
        safeDelete(result);
        return null;
      }
      return result;
    } catch {
      return null;
    } finally {
      safeDelete(draft);
    }
  };

  try {
    return attempt(false) ?? attempt(true);
  } finally {
    disposeFaceSummaries(summaries);
    safeDelete(progress);
    safeDelete(pln);
    safeDelete(pt);
    safeDelete(dir);
  }
}

/**
 * Extracts a single closed Wire from an OCCT TopoDS_Shape (either Wire or Compound containing a Wire).
 */
function extractFirstWireFromRaw(raw: unknown): Wire | null {
  const casted = cast(raw as Parameters<typeof cast>[0]);
  if (casted instanceof Wire) {
    return casted;
  }
  const oc = getOC();
  const exp = new oc.TopExp_Explorer_2(
    casted.wrapped as Parameters<typeof oc.TopExp_Explorer_2.prototype.Init>[0],
    oc.TopAbs_ShapeEnum.TopAbs_WIRE as unknown as Parameters<
      typeof oc.TopExp_Explorer_2.prototype.Init
    >[1],
    oc.TopAbs_ShapeEnum.TopAbs_SHAPE as unknown as Parameters<
      typeof oc.TopExp_Explorer_2.prototype.Init
    >[2]
  );
  try {
    if (exp.More()) {
      const w = cast(exp.Current());
      if (w instanceof Wire) {
        const cloned = w.clone();
        safeDelete(w);
        return cloned;
      }
      safeDelete(w);
    }
    return null;
  } finally {
    safeDelete(exp);
    safeDelete(casted);
  }
}

function measureClosedPlanarWireArea(wire: Wire): number {
  let face: Face | null = null;
  try {
    face = makeFace(wire);
    return Math.abs(measureArea(face));
  } catch {
    const bb = getRawShapeBBox(wire);
    return bb.size[0] * bb.size[1];
  } finally {
    safeDelete(face);
  }
}

/**
 * Offsets a closed horizontal planar wire in XY with orientation-safe sign verification.
 * `signedDelta < 0` ALWAYS shrinks enclosed area; `signedDelta > 0` ALWAYS expands it.
 */
function offsetHorizontalWire(wire: Wire, signedDelta: number): Wire {
  if (Math.abs(signedDelta) < 1e-6) {
    return wire.clone();
  }

  const oc = getOC();
  const baseArea = measureClosedPlanarWireArea(wire);
  const wantShrink = signedDelta < 0;

  const tryOffset = (delta: number, joinKind: 'intersection' | 'arc'): Wire | null => {
    const joinEnum =
      joinKind === 'intersection'
        ? oc.GeomAbs_JoinType.GeomAbs_Intersection
        : oc.GeomAbs_JoinType.GeomAbs_Arc;
    const offsetter = new oc.BRepOffsetAPI_MakeOffset_3(
      wire.wrapped,
      joinEnum as unknown as Parameters<typeof oc.BRepOffsetAPI_MakeOffset_3.prototype.Init_1>[1],
      false
    );
    try {
      offsetter.Perform(delta, 0);
      const raw = offsetter.Shape();
      return extractFirstWireFromRaw(raw);
    } catch {
      return null;
    } finally {
      safeDelete(offsetter);
    }
  };

  const candidates: Array<[number, 'intersection' | 'arc']> = [
    [signedDelta, 'intersection'],
    [-signedDelta, 'intersection'],
    [signedDelta, 'arc'],
    [-signedDelta, 'arc'],
  ];

  for (const [delta, joinKind] of candidates) {
    const candidate = tryOffset(delta, joinKind);
    if (!candidate) continue;
    const area = measureClosedPlanarWireArea(candidate);
    if (!Number.isFinite(area) || area <= 1e-5) {
      safeDelete(candidate);
      continue;
    }
    const shrunk = area < baseArea - 1e-5;
    const expanded = area > baseArea + 1e-5;
    if ((wantShrink && shrunk) || (!wantShrink && expanded)) {
      return candidate;
    }
    safeDelete(candidate);
  }

  throw new Error(
    `draft(): cross-section collapses or self-intersects for offset ${signedDelta.toFixed(3)}mm`
  );
}

/**
 * Builds an analytical ruled solid loft between two horizontal closed wires via OCCT
 * `BRepOffsetAPI_ThruSections(isSolid = true, ruled = true, pres3d = 1e-6)`.
 */
function loftTwoWiresRuled(w0: Wire, w1: Wire): Shape3D {
  const oc = getOC();
  const progress = new oc.Message_ProgressRange_1();
  const thru = new oc.BRepOffsetAPI_ThruSections(true, true, 1e-6);
  try {
    thru.CheckCompatibility(true);
    thru.AddWire(w0.wrapped);
    thru.AddWire(w1.wrapped);
    thru.Build(progress);
    const raw = thru.Shape();
    const solid = cast(raw) as Shape3D;
    ensurePositiveOrientation(solid);
    if (!isValidSolidWithVolume(solid)) {
      safeDelete(solid);
      throw new Error('draft(): OCCT ThruSections loft produced an invalid solid');
    }
    return solid;
  } finally {
    safeDelete(thru);
    safeDelete(progress);
  }
}

/**
 * Builds an exact analytical tilted half-space box cutter whose inner face lies strictly on
 * plane `(p - pN) · nPrime = 0` and extends outward along `+nPrime` by `extent`.
 */
function makeTiltedHalfSpaceCutter(
  pN: [number, number, number],
  horizNormal: [number, number, number],
  angleRad: number,
  extent: number
): Shape3D {
  const [nx, ny] = horizNormal;
  const cosA = Math.cos(angleRad);
  const sinA = Math.sin(angleRad);
  // Outward normal of drafted plane: tilted upward toward +Z by angleRad
  const nPrime: [number, number, number] = [nx * cosA, ny * cosA, sinA];
  // Horizontal tangent along wall plane (orthogonal to both Z and nPrime)
  const uDir: [number, number, number] = [-ny, nx, 0];

  const plane = new Plane(pN, uDir, nPrime);
  const drawing = drawRoundedRectangle(extent * 2, extent * 2);
  let sk: Sketch | null = null;
  try {
    sk = drawing.sketchOnPlane(plane) as Sketch;
    return sk.extrude(extent) as Shape3D;
  } finally {
    safeDelete(sk);
    safeDelete(drawing);
    safeDelete(plane);
  }
}

/**
 * Builds a locally bounded tilted wedge cutter scoped to a single planar side face's
 * tangent span and Z range (used for stepped, pocketed, or non-convex walls).
 */
function makeLocalPlanarDraftCutter(
  faceSummary: FaceSummary,
  neutralZ: number,
  angleRad: number,
  maxShift: number
): Shape3D {
  const horiz = normalizeVec3([faceSummary.normal[0], faceSummary.normal[1], 0]);
  const [nx, ny] = horiz;
  const uDir: [number, number, number] = [-ny, nx, 0];

  const cosA = Math.cos(angleRad);
  const sinA = Math.sin(angleRad);
  const nPrime: [number, number, number] = [nx * cosA, ny * cosA, sinA];
  // In-plane slope vector: vDir = nPrime × uDir = (-nx*sinA, -ny*sinA, cosA)
  const vDir: [number, number, number] = [-nx * sinA, -ny * sinA, cosA];

  const bb = faceSummary.bbox;
  const corners: [number, number, number][] = [
    [bb.min[0], bb.min[1], bb.min[2]],
    [bb.max[0], bb.min[1], bb.min[2]],
    [bb.min[0], bb.max[1], bb.min[2]],
    [bb.max[0], bb.max[1], bb.min[2]],
    [bb.min[0], bb.min[1], bb.max[2]],
    [bb.max[0], bb.min[1], bb.max[2]],
    [bb.min[0], bb.max[1], bb.max[2]],
    [bb.max[0], bb.max[1], bb.max[2]],
  ];

  // Point on original wall plane projected to neutralZ
  const pN: [number, number, number] = [faceSummary.center[0], faceSummary.center[1], neutralZ];

  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (const c of corners) {
    const rel: [number, number, number] = [c[0] - pN[0], c[1] - pN[1], c[2] - pN[2]];
    const u = dot3(rel, uDir);
    const v = dot3(rel, vDir);
    if (u < uMin) uMin = u;
    if (u > uMax) uMax = u;
    if (v < vMin) vMin = v;
    if (v > vMax) vMax = v;
  }

  const padU = Math.max(0.5, maxShift * 1.5);
  const padV = Math.max(0.5, maxShift * 1.5);
  const uSpan = uMax - uMin + 2 * padU;
  const vSpan = vMax - vMin + 2 * padV;
  const uMid = (uMin + uMax) * 0.5;
  const vMid = (vMin + vMax) * 0.5;
  const depth = Math.max(1.0, maxShift + 1.0);

  const origin: [number, number, number] = [
    pN[0] + uDir[0] * uMid + vDir[0] * vMid,
    pN[1] + uDir[1] * uMid + vDir[1] * vMid,
    pN[2] + uDir[2] * uMid + vDir[2] * vMid,
  ];

  const plane = new Plane(origin, uDir, nPrime);
  const drawing = drawRoundedRectangle(uSpan, vSpan);
  let sk: Sketch | null = null;
  try {
    sk = drawing.sketchOnPlane(plane) as Sketch;
    return sk.extrude(depth) as Shape3D;
  } finally {
    safeDelete(sk);
    safeDelete(drawing);
    safeDelete(plane);
  }
}

/**
 * Checks whether every vertex of `meshVerts` lies on the `-n` side of plane `(p - pF) · n <= tol`,
 * proving `F` is a global convex exterior hull wall.
 */
function isGlobalHullWall(
  meshVerts: ArrayLike<number>,
  pF: [number, number, number],
  horizNormal: [number, number, number],
  tol: number
): boolean {
  const [nx, ny] = horizNormal;
  const planeD = pF[0] * nx + pF[1] * ny;
  for (let i = 0; i < meshVerts.length; i += 3) {
    const signed = meshVerts[i] * nx + meshVerts[i + 1] * ny - planeD;
    if (signed > tol) return false;
  }
  return true;
}

/**
 * Exact canonical +Z drafting engine:
 *  0. Dynamically delegates to `BRepOffsetAPI_DraftAngle` if exported by the OCCT runtime.
 *  1. Pure vertical cylinder -> exact analytical conical frustum (`revolution`).
 *  2. Pure convex planar prism (angle > 0, neutral <= minZ) -> exact analytical half-space cuts
 *     preserving 100% pure elementary `Geom_Plane` faces (zero BSplines!).
 *  3. General prisms (rounded corners, vertical fillets, through-holes, negative draft, or
 *     mid-height neutral plane) -> exact `BRepOffsetAPI_MakeOffset` + ruled `BRepOffsetAPI_ThruSections`.
 *  4. General non-prismatic solids (stepped bosses, pockets, bottom fillets, L-brackets) ->
 *     analytical planar/conical wall shaving with graceful face-skip recovery.
 */
function draftAlongCanonicalZ(
  workShape: Shape3D,
  angleDeg: number,
  neutralZ: number
): Shape3D {
  const angleRad = angleDeg * DEG2RAD;
  const tanA = Math.tan(angleRad);

  // Path 0: Use OCCT BRepOffsetAPI_DraftAngle directly if present in active WASM build
  const nativeResult = tryNativeOcctDraftAngle(workShape, angleRad, neutralZ);
  if (nativeResult) {
    return nativeResult;
  }

  const bbox = getTightShapeBBox(workShape);
  const minZ = bbox.min[2];
  const maxZ = bbox.max[2];
  const height = maxZ - minZ;
  if (height <= 1e-4) {
    throw new Error('draft(): solid has zero extent along pull direction');
  }

  const maxDim = Math.max(bbox.size[0], bbox.size[1], bbox.size[2], 1);
  const capTol = Math.max(0.05, maxDim * 1e-3);
  const summaries = summarizeFaces(workShape);

  try {
    const bottomCaps: FaceSummary[] = [];
    const topCaps: FaceSummary[] = [];
    const sideWalls: FaceSummary[] = [];
    const otherFaces: FaceSummary[] = [];

    for (const s of summaries) {
      const isPlanar = s.geomType === 'PLANE' || s.geomType === 'PLAN';
      if (isPlanar && s.normal[2] < -0.98 && Math.abs(s.center[2] - minZ) <= capTol) {
        bottomCaps.push(s);
      } else if (isPlanar && s.normal[2] > 0.98 && Math.abs(s.center[2] - maxZ) <= capTol) {
        topCaps.push(s);
      } else if (Math.abs(s.normal[2]) < 0.15) {
        sideWalls.push(s);
      } else {
        otherFaces.push(s);
      }
    }

    const isSinglePrism =
      bottomCaps.length === 1 &&
      topCaps.length === 1 &&
      otherFaces.length === 0 &&
      sideWalls.length > 0 &&
      Math.abs(bottomCaps[0].area - topCaps[0].area) <=
        Math.max(bottomCaps[0].area, topCaps[0].area, 1e-6) * 0.015;

    const deltaBottom = -(minZ - neutralZ) * tanA;
    const deltaTop = -(maxZ - neutralZ) * tanA;

    // -----------------------------------------------------------------------
    // Path 1: Pure Vertical Cylinder -> Exact Analytical Conical Frustum
    // -----------------------------------------------------------------------
    if (
      isSinglePrism &&
      sideWalls.length === 1 &&
      (sideWalls[0].geomType === 'CYLINDRE' || sideWalls[0].geomType === 'CYLINDER')
    ) {
      const innerWires = bottomCaps[0].face.clone().innerWires();
      const hasHoles = innerWires.length > 0;
      for (const w of innerWires) safeDelete(w);

      if (!hasHoles) {
        const cx = (bbox.min[0] + bbox.max[0]) * 0.5;
        const cy = (bbox.min[1] + bbox.max[1]) * 0.5;
        const radius = (bbox.size[0] + bbox.size[1]) * 0.25;
        const rBot = radius + deltaBottom;
        const rTop = radius + deltaTop;
        if (rBot <= 1e-3 || rTop <= 1e-3) {
          throw new Error(
            `draft(): angle ${angleDeg}° collapses cylinder radius (${radius.toFixed(2)}mm) over height ${height.toFixed(2)}mm`
          );
        }

        const revPlane = new Plane([cx, cy, 0], [1, 0, 0], [0, -1, 0]);
        const profile = draw([0, minZ])
          .lineTo([rBot, minZ])
          .lineTo([rTop, maxZ])
          .lineTo([0, maxZ])
          .close();
        let sk: Sketch | null = null;
        let face: Face | null = null;
        try {
          sk = profile.sketchOnPlane(revPlane) as Sketch;
          face = sk.face();
          const cone = revolution(face, [cx, cy, 0], [0, 0, 1], 360);
          if (!isValidSolidWithVolume(cone)) {
            safeDelete(cone);
            throw new Error('draft(): conical frustum revolution produced an invalid solid');
          }
          return cone;
        } finally {
          safeDelete(face);
          safeDelete(sk);
          safeDelete(profile);
          safeDelete(revPlane);
        }
      }
    }

    // -----------------------------------------------------------------------
    // Path 2: Pure Convex Planar Prism (angle > 0, neutral <= minZ)
    // Produces 100% pure analytical Geom_Plane faces (zero BSplines!).
    // -----------------------------------------------------------------------
    const allSidesPlanar =
      sideWalls.length > 0 &&
      sideWalls.every((s) => s.geomType === 'PLANE' || s.geomType === 'PLAN');

    if (isSinglePrism && allSidesPlanar && angleDeg > 0 && neutralZ <= minZ + 1e-4) {
      const innerWires = bottomCaps[0].face.clone().innerWires();
      const hasHoles = innerWires.length > 0;
      for (const w of innerWires) safeDelete(w);

      if (!hasHoles) {
        const hullVerts = extractHullSamplePoints(workShape);
        const hullTol = Math.max(0.05, maxDim * 1e-3);
        const allConvexHull =
          hullVerts.length >= 3 &&
          sideWalls.every((s) => {
            const hn = normalizeVec3([s.normal[0], s.normal[1], 0]);
            return isGlobalHullWall(hullVerts, s.center, hn, hullTol);
          });

        if (allConvexHull) {
          const extent = maxDim * 4 + 20;
          let acc = workShape.clone();
          try {
            for (const s of sideWalls) {
              const hn = normalizeVec3([s.normal[0], s.normal[1], 0]);
              const pN: [number, number, number] = [s.center[0], s.center[1], neutralZ];
              const cutter = makeTiltedHalfSpaceCutter(pN, hn, angleRad, extent);
              try {
                const next = safeBooleanDirect('cut', acc, cutter, 1e-4);
                safeDelete(acc);
                acc = next;
              } finally {
                safeDelete(cutter);
              }
            }
            if (isValidSolidWithVolume(acc)) {
              return acc;
            }
            safeDelete(acc);
          } catch {
            safeDelete(acc);
            // Fall through to Path 3
          }
        }
      }
    }

    // -----------------------------------------------------------------------
    // Path 3: General Prismatic Solid (rounded boxes, vertical fillets,
    // negative draft, mid-height neutral plane, or prisms with through-holes)
    // -----------------------------------------------------------------------
    if (isSinglePrism) {
      const baseFace = bottomCaps[0].face;
      const baseOuter = baseFace.clone().outerWire();
      const baseInners = baseFace.clone().innerWires();
      let botWire: Wire | null = null;
      let topWireBase: Wire | null = null;
      let topWire: Wire | null = null;
      let result: Shape3D | null = null;

      try {
        botWire = offsetHorizontalWire(baseOuter, deltaBottom);
        topWireBase = offsetHorizontalWire(baseOuter, deltaTop);
        topWire = topWireBase.clone().translate(0, 0, height);
        result = loftTwoWiresRuled(botWire, topWire);

        // Draft any vertical through-holes (inner walls move into material = wider at top for +angle)
        for (const inner of baseInners) {
          const holePad = 0.5;
          // At z = minZ - holePad: deltaHole = ((minZ - holePad) - neutralZ) * tanA = -deltaBottom - holePad * tanA
          // At z = maxZ + holePad: deltaHole = ((maxZ + holePad) - neutralZ) * tanA = -deltaTop + holePad * tanA
          // offsetHorizontalWire(wire, signedDelta): signedDelta > 0 expands enclosed area, < 0 shrinks it
          const holeDeltaBot = -deltaBottom - holePad * tanA;
          const holeDeltaTop = -deltaTop + holePad * tanA;
          let holeBotBase: Wire | null = null;
          let holeTopBase: Wire | null = null;
          let holeBot: Wire | null = null;
          let holeTop: Wire | null = null;
          let holeCutter: Shape3D | null = null;
          try {
            holeBotBase = offsetHorizontalWire(inner, holeDeltaBot);
            holeTopBase = offsetHorizontalWire(inner, holeDeltaTop);
            holeBot = holeBotBase.clone().translate(0, 0, -holePad);
            holeTop = holeTopBase.clone().translate(0, 0, height + holePad);
            holeCutter = loftTwoWiresRuled(holeBot, holeTop);
            const cutRes = safeBooleanDirect('cut', result, holeCutter, 1e-3);
            safeDelete(result);
            result = cutRes;
          } finally {
            safeDelete(holeCutter);
            safeDelete(holeTop);
            safeDelete(holeBot);
            safeDelete(holeTopBase);
            safeDelete(holeBotBase);
          }
        }

        if (isValidSolidWithVolume(result)) {
          return result;
        }
        safeDelete(result);
        result = null;
      } catch (err) {
        safeDelete(result);
        // If prismatic offset collapsed due to excessive angle, propagate directly!
        if (err instanceof Error && err.message.includes('collapses')) {
          throw err;
        }
        // Otherwise fall through to Path 4
      } finally {
        safeDelete(topWire);
        safeDelete(topWireBase);
        safeDelete(botWire);
        safeDelete(baseOuter);
        for (const w of baseInners) safeDelete(w);
      }
    }

    // -----------------------------------------------------------------------
    // Path 4: General Non-Prismatic B-Rep Solid (stepped bosses, pockets,
    // bottom fillets, L-brackets, shelled enclosures)
    // -----------------------------------------------------------------------
    if (sideWalls.length === 0) {
      throw new Error(
        'draft(): no vertical side walls found perpendicular to the pull direction'
      );
    }

    if (angleDeg < 0) {
      throw new Error(
        'draft(): negative (outward) draft angles are only supported on prismatic solids'
      );
    }

    const hullVerts = extractHullSamplePoints(workShape, summaries);
    const hullTol = Math.max(0.05, maxDim * 1e-3);
    const extent = maxDim * 4 + 20;
    const maxShift = Math.max(0, (maxZ - neutralZ) * tanA);

    // Deduplicate coplanar planar side walls
    const planarWalls: FaceSummary[] = [];
    const seenPlanes = new Set<string>();
    for (const s of sideWalls) {
      if (s.geomType !== 'PLANE' && s.geomType !== 'PLAN') continue;
      const hn = normalizeVec3([s.normal[0], s.normal[1], 0]);
      const d = s.center[0] * hn[0] + s.center[1] * hn[1];
      const key = `${Math.round(hn[0] * 1000)},${Math.round(hn[1] * 1000)},${Math.round(d * 100)}`;
      if (seenPlanes.has(key)) continue;
      seenPlanes.add(key);
      planarWalls.push(s);
    }

    if (planarWalls.length === 0) {
      throw new Error(
        'draft(): solid has no planar draftable side walls on this complex non-prismatic topology'
      );
    }

    let acc = workShape.clone();
    let draftedWallCount = 0;
    let lastError: unknown = null;

    try {
      for (const wall of planarWalls) {
        const hn = normalizeVec3([wall.normal[0], wall.normal[1], 0]);
        const pN: [number, number, number] = [wall.center[0], wall.center[1], neutralZ];
        const isHull =
          neutralZ <= minZ + 1e-4 &&
          hullVerts.length >= 3 &&
          isGlobalHullWall(hullVerts, wall.center, hn, hullTol);

        let cutter: Shape3D | null = null;
        try {
          cutter = isHull
            ? makeTiltedHalfSpaceCutter(pN, hn, angleRad, extent)
            : makeLocalPlanarDraftCutter(wall, neutralZ, angleRad, maxShift);
          const candidate = safeBooleanDirect('cut', acc, cutter, 1e-3);
          if (isValidSolidWithVolume(candidate)) {
            safeDelete(acc);
            acc = candidate;
            draftedWallCount++;
          } else {
            safeDelete(candidate);
          }
        } catch (err) {
          lastError = err;
          // Gracefully skip problematic wall on complex topology
        } finally {
          safeDelete(cutter);
        }
      }

      if (draftedWallCount === 0 || !isValidSolidWithVolume(acc)) {
        safeDelete(acc);
        const detail = lastError instanceof Error ? lastError.message : 'geometry collapsed';
        throw new Error(`draft(): failed to apply ${angleDeg}° draft (${detail})`);
      }

      return acc;
    } catch (err) {
      safeDelete(acc);
      throw err;
    }
  } finally {
    disposeFaceSummaries(summaries);
  }
}

/**
 * Applies genuine injection-molding draft angles to a 3D B-Rep solid along a pull direction.
 * The footprint at `neutral` (default `bbox.min[axis]`) stays fixed while walls above taper
 * inward by `angleDeg` toward the pull direction.
 */
export function makeDraft(shape: Shape3D, opts: DraftOptions): Shape3D {
  const angleDeg = opts.angleDeg;
  if (typeof angleDeg !== 'number' || !Number.isFinite(angleDeg)) {
    throw new Error('draft(): "angle" must be a finite number in degrees (e.g. angle: 3deg)');
  }
  if (Math.abs(angleDeg) < 1e-6) {
    throw new Error('draft(): "angle" must be non-zero (e.g. angle: 3deg)');
  }
  if (Math.abs(angleDeg) > 30) {
    throw new Error(`draft(): |angle| must be <= 30deg for mold release (got ${angleDeg}deg)`);
  }

  const frame = resolvePullFrame(opts.pullDir);
  const origBBox = getTightShapeBBox(shape);
  const defaultNeutralWorld =
    frame.sign > 0 ? origBBox.min[frame.axisIndex] : origBBox.max[frame.axisIndex];
  const neutralWorld =
    opts.neutral !== undefined && Number.isFinite(opts.neutral)
      ? opts.neutral
      : defaultNeutralWorld;
  const neutralCanonicalZ = neutralWorld * frame.sign;

  const workShape = frame.toCanonicalZ(shape);
  let draftedCanonical: Shape3D | null = null;
  try {
    draftedCanonical = draftAlongCanonicalZ(workShape, angleDeg, neutralCanonicalZ);
    const finalShape = frame.fromCanonicalZ(draftedCanonical);
    if (!isValidSolidWithVolume(finalShape)) {
      safeDelete(finalShape);
      throw new Error('draft(): resulting solid has invalid or zero volume');
    }
    return finalShape;
  } finally {
    safeDelete(draftedCanonical);
    safeDelete(workShape);
  }
}

// ---------------------------------------------------------------------------
// 2. Parametric Cantilevered Snap-Fit Latch (`snap_hook`)
// ---------------------------------------------------------------------------

/**
 * Builds a precision parametric cantilevered snap-fit latch resting at Z = 0, centered on
 * Y = 0 (`y ∈ [-width/2, +width/2]`), with flat back wall at X = 0 and mounting base +
 * tapered flexible beam + 90° retention undercut shelf + 45° lead-in insertion ramp protruding
 * along +X.
 */
export function makeSnapHook(opts: SnapHookOptions = {}): Shape3D {
  const width = opts.width ?? 8;
  const length = opts.length ?? 18;
  const thickness = opts.thickness ?? 2.2;
  const hookDepth = opts.hookDepth ?? 2.0;
  const hookHeight = opts.hookHeight ?? 4.0;
  const baseH = opts.baseH ?? 2.0;

  if (!Number.isFinite(width) || width <= 0) {
    throw new Error(`snap_hook(): "width" must be positive (got ${width})`);
  }
  if (!Number.isFinite(length) || length <= 0) {
    throw new Error(`snap_hook(): "length" must be positive (got ${length})`);
  }
  if (!Number.isFinite(thickness) || thickness <= 0) {
    throw new Error(`snap_hook(): "thickness" must be positive (got ${thickness})`);
  }
  if (!Number.isFinite(hookDepth) || hookDepth <= 0) {
    throw new Error(`snap_hook(): "hook_depth" must be positive (got ${hookDepth})`);
  }
  if (!Number.isFinite(hookHeight) || hookHeight <= 0) {
    throw new Error(`snap_hook(): "hook_height" must be positive (got ${hookHeight})`);
  }
  if (!Number.isFinite(baseH) || baseH < 0) {
    throw new Error(`snap_hook(): "base_h" must be non-negative (got ${baseH})`);
  }

  const rootThick = thickness;
  const tipThick = thickness * 0.78;
  const baseW = thickness + 1.2;

  const zBase = baseH;
  const zTip = baseH + length;
  const effHookH = Math.min(hookHeight, length * 0.75);
  const zShelf = zTip - effHookH;

  // Tapered cantilever front surface X at the retention shelf height
  const tShelf = Math.max(0, Math.min(1, (zShelf - zBase) / length));
  const xAtShelf = rootThick + (tipThick - rootThick) * tShelf;
  const xBarb = xAtShelf + hookDepth;

  // 45° lead-in chamfer ramp from nose back to beam tip (Δz = Δx = xBarb - tipThick)
  const dxRamp = xBarb - tipThick;
  const zRampStart = zTip - dxRamp;

  // Construct clean 2D XZ profile: Plane(origin=[0, +width/2, 0], xDir=[1,0,0], normal=[0,-1,0])
  // maps 2D (u, v) -> 3D (u, +width/2, v) and extrudes +width along -Y -> y ∈ [-width/2, +width/2].
  let pen = draw([0, 0]);
  if (baseH > 1e-4) {
    pen = pen
      .lineTo([baseW, 0])
      .lineTo([baseW, zBase])
      .lineTo([rootThick, zBase]);
  } else {
    pen = pen.lineTo([rootThick, 0]);
  }

  pen = pen
    .lineTo([xAtShelf, zShelf]) // Tapered beam front wall
    .lineTo([xBarb, zShelf]); // 90° retention undercut shelf along +X

  if (zRampStart > zShelf + 0.15) {
    // Vertical nose land followed by true 45° lead-in chamfer to beam tip
    pen = pen.lineTo([xBarb, zRampStart]);
  }

  const drawing = pen
    .lineTo([tipThick, zTip]) // 45° sloped lead-in ramp to tip
    .lineTo([0, zTip]) // Beam tip top
    .close();

  const plane = new Plane([0, width * 0.5, 0], [1, 0, 0], [0, -1, 0]);
  let sk: Sketch | null = null;
  try {
    sk = drawing.sketchOnPlane(plane) as Sketch;
    const solid = sk.extrude(width) as Shape3D;
    if (!isValidSolidWithVolume(solid)) {
      safeDelete(solid);
      throw new Error('snap_hook(): extrusion produced an invalid solid');
    }
    return solid;
  } finally {
    safeDelete(sk);
    safeDelete(drawing);
    safeDelete(plane);
  }
}

// ---------------------------------------------------------------------------
// 3. Interlocking 2-Part Enclosure Lip & Mating Groove Rim (`enclosure_lip`)
// ---------------------------------------------------------------------------

/**
 * Builds an interlocking rounded-rectangle perimeter lip resting at Z = 0, centered in XY:
 *  - `groove: false` (default — male inner step lip for bottom housing):
 *      outer inset = `wall * 0.5 + clearance * 0.5`, inner inset = `wall`
 *  - `groove: true` (female outer step lip / mating rim for top lid):
 *      outer inset = `0` (flush with `w × d`), inner inset = `wall * 0.5 - clearance * 0.5`
 * Mating radial tolerance between male outer wall and female inner wall equals `clearance` mm.
 */
export function makeEnclosureLip(opts: EnclosureLipOptions = {}): Shape3D {
  const w = opts.w ?? 80;
  const d = opts.d ?? 50;
  const wall = opts.wall ?? 2.5;
  const lipH = opts.lipH ?? 3.0;
  const cornerR = opts.cornerR ?? 5;
  const clearance = opts.clearance ?? 0.2;
  const groove = opts.groove ?? false;

  if (!Number.isFinite(w) || w <= 0) {
    throw new Error(`enclosure_lip(): "w" must be positive (got ${w})`);
  }
  if (!Number.isFinite(d) || d <= 0) {
    throw new Error(`enclosure_lip(): "d" must be positive (got ${d})`);
  }
  if (!Number.isFinite(wall) || wall <= 0) {
    throw new Error(`enclosure_lip(): "wall" must be positive (got ${wall})`);
  }
  if (!Number.isFinite(lipH) || lipH <= 0) {
    throw new Error(`enclosure_lip(): "lip_h" must be positive (got ${lipH})`);
  }
  if (!Number.isFinite(cornerR) || cornerR < 0) {
    throw new Error(`enclosure_lip(): "corner_r" must be non-negative (got ${cornerR})`);
  }
  if (!Number.isFinite(clearance) || clearance < 0) {
    throw new Error(`enclosure_lip(): "clearance" must be non-negative (got ${clearance})`);
  }

  const lipThick = wall * 0.5 - clearance * 0.5;
  if (lipThick <= 0.05) {
    throw new Error(
      `enclosure_lip(): radial lip thickness (${lipThick.toFixed(3)}mm) too thin; clearance (${clearance}mm) must be smaller than wall (${wall}mm)`
    );
  }

  const outerInset = groove ? 0 : wall * 0.5 + clearance * 0.5;
  const innerInset = groove ? wall * 0.5 - clearance * 0.5 : wall;

  const outerW = w - 2 * outerInset;
  const outerD = d - 2 * outerInset;
  const innerW = w - 2 * innerInset;
  const innerD = d - 2 * innerInset;

  if (innerW <= 0.5 || innerD <= 0.5 || outerW <= innerW + 0.05 || outerD <= innerD + 0.05) {
    throw new Error(
      `enclosure_lip(): outer dimensions (${w}×${d}mm) are too small for wall=${wall}mm`
    );
  }

  const maxOuterR = Math.min(outerW, outerD) * 0.5 - 1e-3;
  const maxInnerR = Math.min(innerW, innerD) * 0.5 - 1e-3;
  const outerR = Math.max(0, Math.min(cornerR - outerInset, maxOuterR));
  const innerR = Math.max(0, Math.min(cornerR - innerInset, maxInnerR));

  const outerDraw =
    outerR > 1e-4 ? drawRoundedRectangle(outerW, outerD, outerR) : drawRoundedRectangle(outerW, outerD);
  const innerDraw =
    innerR > 1e-4 ? drawRoundedRectangle(innerW, innerD, innerR) : drawRoundedRectangle(innerW, innerD);

  let ringDraw: ReturnType<typeof outerDraw.cut> | null = null;
  let ringSketch: ReturnType<typeof outerDraw.sketchOnPlane> | null = null;
  try {
    ringDraw = outerDraw.cut(innerDraw);
    ringSketch = ringDraw.sketchOnPlane('XY');
    if ('extrude' in ringSketch && typeof ringSketch.extrude === 'function') {
      const solid = ringSketch.extrude(lipH) as Shape3D;
      if (isValidSolidWithVolume(solid)) {
        return solid;
      }
      safeDelete(solid);
    }
  } catch {
    // Fall back to direct 3D analytical boolean cut below
  } finally {
    safeDelete(ringSketch);
    safeDelete(ringDraw);
  }

  // Analytical 3D fallback: extrude outer minus inner extended in Z
  let outerSk: Sketch | null = null;
  let innerSk: Sketch | null = null;
  let outerSolid: Shape3D | null = null;
  let innerSolid: Shape3D | null = null;
  let innerShifted: Shape3D | null = null;
  try {
    outerSk = outerDraw.sketchOnPlane('XY') as Sketch;
    innerSk = innerDraw.sketchOnPlane('XY') as Sketch;
    outerSolid = outerSk.extrude(lipH) as Shape3D;
    innerSolid = innerSk.extrude(lipH + 2) as Shape3D;
    innerShifted = innerSolid.clone().translate(0, 0, -1);
    const result = safeBooleanDirect('cut', outerSolid, innerShifted, 1e-4);
    if (!isValidSolidWithVolume(result)) {
      safeDelete(result);
      throw new Error('enclosure_lip(): failed to build watertight lip ring');
    }
    return result;
  } finally {
    safeDelete(innerShifted);
    safeDelete(innerSolid);
    safeDelete(outerSolid);
    safeDelete(innerSk);
    safeDelete(outerSk);
    safeDelete(innerDraw);
    safeDelete(outerDraw);
  }
}
