import {
  CompoundSketch,
  Drawing,
  Edge,
  Face,
  Plane,
  PlaneName,
  Shape3D,
  Sketch,
  Sketches,
  Vector,
  Wire,
  basicFaceExtrusion,
  cast,
  draw,
  drawCircle,
  drawPolysides,
  drawRoundedRectangle,
  exportSTEP,
  getOC,
  makeBaseBox,
  makeCompound,
  makeCylinder,
  makeFace,
  makePlane,
  makeSphere,
  makeVertex,
  measureArea,
  measureVolume,
  revolution,
} from 'replicad';
import {
  CallArg,
  CallExpr,
  Diagnostic,
  Expr,
  FnParam,
  Span,
  Statement,
  normalizeUnit,
} from '../dsl/ast';
import { parseForma } from '../dsl/parser';
import {
  FormaBuildCache,
  clearBuildCache,
  collectAstDependencies,
  globalBuildCache,
  hashAstNode,
  hashImportedAssets,
  hashString,
} from './cache';
import {
  BEARING_SPECS,
  makeBearing,
  makeHexBolt,
  makeHexNut,
  makeNemaMountHoles,
  makeRib,
  makeSpurGear,
  makeSweep,
  makeTube,
} from './stdParts';
import {
  makeGridPattern,
  makeHelix,
  makeSheetMetal,
  makeText3D,
  makeThread,
  opSplitBody,
} from './proOps';
import {
  makeDraft,
  makeEnclosureLip,
  makeSnapHook,
} from './moldOps';
import {
  BuildStats,
  EdgeMeta,
  EvaluateOptions,
  FaceMeta,
  SemanticDirection,
  TessellatedPart,
} from './types';
import { MATERIAL_LIST, resolveMaterialSpec } from '../analysis/materials';

export { FormaBuildCache, clearBuildCache };
export type { EvaluateOptions };

// ---------------------------------------------------------------------------
// Runtime Value Types
// ---------------------------------------------------------------------------

export interface SketchPlaneSpec {
  planeName?: PlaneName;
  origin?: [number, number, number] | number;
  normal?: [number, number, number];
  uAxis?: [number, number, number];
}

export interface SolidValue {
  kind: 'solid';
  shape: Shape3D;
  color: string;
  opacity: number;
  material?: string;
  span?: Span;
  cacheKey?: string;
}

export interface ProfileValue {
  kind: 'profile';
  drawing: Drawing;
  plane?: SketchPlaneSpec;
  span?: Span;
  cacheKey?: string;
}

export interface SelectorValue {
  kind: 'selector';
  selectorKind: 'face' | 'edge';
  index: number;
}

export interface SpatialSelectorValue {
  kind: 'spatial_selector';
  __selector: 'edge_near' | 'face_near' | 'edges_filter' | 'edge_chain';
  point?: [number, number, number];
  parallel?: 'X' | 'Y' | 'Z';
  atZ?: number;
  atX?: number;
  atY?: number;
}

export interface KeywordValue {
  kind: 'keyword';
  name: string;
}

export interface FnValue {
  kind: 'fn';
  name: string;
  params: FnParam[];
  body: Statement[];
  closure: Env;
  astHash: string;
  closureKey: string | null;
  usesImportStep: boolean;
}

export type RuntimeValue =
  | number
  | string
  | boolean
  | null
  | SolidValue
  | ProfileValue
  | SelectorValue
  | SpatialSelectorValue
  | KeywordValue
  | FnValue
  | RuntimeValue[];

export interface RawPart {
  name: string;
  shape: Shape3D;
  color: string;
  opacity: number;
  material?: string;
  span?: Span;
  cacheKey?: string;
}

export interface EvaluateResult {
  parts: TessellatedPart[];
  rawParts: RawPart[];
  diagnostics: Diagnostic[];
  stats: BuildStats;
}

interface BBox3D {
  min: [number, number, number];
  max: [number, number, number];
  size: [number, number, number];
}

const DEFAULT_PART_COLORS = [
  '#5b8def',
  '#38bdf8',
  '#f59e0b',
  '#10b981',
  '#a78bfa',
  '#fb7185',
];

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const MAX_LOOP_ITERATIONS = 500;
const MAX_CALL_DEPTH = 64;

const cachedSolidMaterials = new WeakMap<FormaBuildCache, Map<string, string | undefined>>();

function setCachedSolidMaterial(
  cache: FormaBuildCache,
  key: string,
  material: string | undefined
): void {
  let map = cachedSolidMaterials.get(cache);
  if (!map) {
    map = new Map();
    cachedSolidMaterials.set(cache, map);
  }
  if (material === undefined) {
    map.delete(key);
  } else {
    map.set(key, material);
  }
  if (map.size > 256) {
    for (const k of map.keys()) {
      if (!cache.hasSolid(k)) map.delete(k);
    }
  }
}

function getCachedSolidMaterial(cache: FormaBuildCache, key: string): string | undefined {
  return cachedSolidMaterials.get(cache)?.get(key);
}

// ---------------------------------------------------------------------------
// Scoped Environment
// ---------------------------------------------------------------------------

class Env {
  private values = new Map<string, RuntimeValue>();
  constructor(private parent?: Env) {}

  define(name: string, value: RuntimeValue): void {
    this.values.set(name, value);
  }

  get(name: string): RuntimeValue | undefined {
    if (this.values.has(name)) return this.values.get(name);
    return this.parent?.get(name);
  }

  has(name: string): boolean {
    return this.values.has(name) || Boolean(this.parent?.has(name));
  }
}

// ---------------------------------------------------------------------------
// Type Guards & Coercion Helpers
// ---------------------------------------------------------------------------

function isSolid(v: RuntimeValue | undefined): v is SolidValue {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && (v as SolidValue).kind === 'solid';
}

function isProfile(v: RuntimeValue | undefined): v is ProfileValue {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && (v as ProfileValue).kind === 'profile';
}

function isSelector(v: RuntimeValue | undefined): v is SelectorValue {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && (v as SelectorValue).kind === 'selector';
}

function isSpatialSelector(v: RuntimeValue | undefined): v is SpatialSelectorValue {
  return (
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    (v as SpatialSelectorValue).kind === 'spatial_selector'
  );
}

function isKeyword(v: RuntimeValue | undefined): v is KeywordValue {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && (v as KeywordValue).kind === 'keyword';
}

function isFn(v: RuntimeValue | undefined): v is FnValue {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && (v as FnValue).kind === 'fn';
}

function asVec3(v: RuntimeValue | undefined): [number, number, number] | undefined {
  if (!Array.isArray(v) || v.length !== 3) return undefined;
  const [x, y, z] = v;
  if (
    typeof x === 'number' &&
    Number.isFinite(x) &&
    typeof y === 'number' &&
    Number.isFinite(y) &&
    typeof z === 'number' &&
    Number.isFinite(z)
  ) {
    return [x, y, z];
  }
  return undefined;
}

function asVec2(v: RuntimeValue | undefined): [number, number] | undefined {
  if (!Array.isArray(v) || v.length !== 2) return undefined;
  const [x, y] = v;
  if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)) {
    return [x, y];
  }
  return undefined;
}

function isTruthy(v: RuntimeValue): boolean {
  if (v === null || v === false || v === 0 || v === '') return false;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

function asKeywordOrString(v: RuntimeValue | undefined): string | undefined {
  if (typeof v === 'string') return v;
  if (isKeyword(v)) return v.name;
  return undefined;
}

function flattenSolids(v: RuntimeValue | undefined, out: SolidValue[] = []): SolidValue[] {
  if (!v) return out;
  if (isSolid(v)) {
    out.push(v);
  } else if (Array.isArray(v)) {
    for (const item of v) flattenSolids(item, out);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Bounding Box & Geometry Helpers
// ---------------------------------------------------------------------------

function getShapeBBox(shape: { boundingBox: { bounds: [[number, number, number], [number, number, number]]; delete(): void } }): BBox3D {
  const bb = shape.boundingBox;
  try {
    const [bMin, bMax] = bb.bounds;
    const min: [number, number, number] = [bMin[0], bMin[1], bMin[2]];
    const max: [number, number, number] = [bMax[0], bMax[1], bMax[2]];
    const size: [number, number, number] = [
      max[0] - min[0],
      max[1] - min[1],
      max[2] - min[2],
    ];
    return { min, max, size };
  } finally {
    bb.delete();
  }
}

function computeTightMeshBBox(positions: ArrayLike<number>, fallback: BBox3D): BBox3D {
  if (positions.length < 3) return fallback;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i];
    const y = positions[i + 1];
    const z = positions[i + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) return fallback;
  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    size: [maxX - minX, maxY - minY, maxZ - minZ],
  };
}

function getTightShapeBBox(shape: Shape3D): BBox3D {
  const fallback = getShapeBBox(shape);
  try {
    const m = shape.mesh({ tolerance: 0.1, angularTolerance: 0.25 });
    if (m.vertices.length >= 3) {
      return computeTightMeshBBox(m.vertices, fallback);
    }
  } catch {
    // keep OCCT Bnd_Box fallback
  }
  return fallback;
}

function bboxesOverlap(a: BBox3D, b: BBox3D, pad = 1e-3): boolean {
  return (
    a.min[0] <= b.max[0] + pad &&
    a.max[0] + pad >= b.min[0] &&
    a.min[1] <= b.max[1] + pad &&
    a.max[1] + pad >= b.min[1] &&
    a.min[2] <= b.max[2] + pad &&
    a.max[2] + pad >= b.min[2]
  );
}

function normalizeVec3(v: [number, number, number]): [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len < 1e-12) return [0, 0, 1];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function cross3(a: [number, number, number], b: [number, number, number]): [number, number, number] {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function dot3(a: [number, number, number], b: [number, number, number]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function distSq3(a: [number, number, number], b: [number, number, number]): number {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  const dz = a[2] - b[2];
  return dx * dx + dy * dy + dz * dz;
}

function pointToSegmentDistSq(
  p: [number, number, number],
  a: [number, number, number],
  b: [number, number, number]
): number {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const abz = b[2] - a[2];
  const apx = p[0] - a[0];
  const apy = p[1] - a[1];
  const apz = p[2] - a[2];
  const abLenSq = abx * abx + aby * aby + abz * abz;
  let t = abLenSq > 1e-12 ? (apx * abx + apy * aby + apz * abz) / abLenSq : 0;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const dx = apx - t * abx;
  const dy = apy - t * aby;
  const dz = apz - t * abz;
  return dx * dx + dy * dy + dz * dz;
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
    if (normal[2] > 0.999999) {
      uAxis = [1, 0, 0];
    } else if (normal[2] < -0.999999) {
      uAxis = [1, 0, 0];
    } else {
      uAxis = normalizeVec3(cross3([0, 0, 1], normal));
    }
  }

  const vAxis = normalizeVec3(cross3(normal, uAxis));
  return { normal, uAxis, vAxis };
}

function edgePolylineDistance(edge: Edge, target: [number, number, number]): number {
  const curve = edge.curve;
  try {
    const samples = curve.curveType === 'LINE' ? 1 : 24;
    let prev: [number, number, number] | null = null;
    let minSq = Infinity;
    for (let i = 0; i <= samples; i++) {
      const p = curve.pointAt(i / samples);
      const cur: [number, number, number] = [p.x, p.y, p.z];
      p.delete();
      if (prev) {
        const dSq = pointToSegmentDistSq(target, prev, cur);
        if (dSq < minSq) minSq = dSq;
      }
      prev = cur;
    }
    return Math.sqrt(minSq);
  } finally {
    curve.delete();
  }
}

function pointToTriangleDistSq(
  px: number,
  py: number,
  pz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number
): number {
  // Ericson's Real-Time Collision Detection exact closest point on triangle
  const abx = bx - ax;
  const aby = by - ay;
  const abz = bz - az;
  const acx = cx - ax;
  const acy = cy - ay;
  const acz = cz - az;
  const apx = px - ax;
  const apy = py - ay;
  const apz = pz - az;

  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) {
    return apx * apx + apy * apy + apz * apz;
  }

  const bpx = px - bx;
  const bpy = py - by;
  const bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) {
    return bpx * bpx + bpy * bpy + bpz * bpz;
  }

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    const dx = px - (ax + v * abx);
    const dy = py - (ay + v * aby);
    const dz = pz - (az + v * abz);
    return dx * dx + dy * dy + dz * dz;
  }

  const cpx = px - cx;
  const cpy = py - cy;
  const cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) {
    return cpx * cpx + cpy * cpy + cpz * cpz;
  }

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    const dx = px - (ax + w * acx);
    const dy = py - (ay + w * acy);
    const dz = pz - (az + w * acz);
    return dx * dx + dy * dy + dz * dz;
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    const dx = px - (bx + w * (cx - bx));
    const dy = py - (by + w * (cy - by));
    const dz = pz - (bz + w * (cz - bz));
    return dx * dx + dy * dy + dz * dz;
  }

  const denom = 1 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  const dx = px - (ax + abx * v + acx * w);
  const dy = py - (ay + aby * v + acy * w);
  const dz = pz - (az + abz * v + acz * w);
  return dx * dx + dy * dy + dz * dz;
}

function measurePointToEdgeDistances(
  target: [number, number, number],
  edges: Edge[]
): number[] {
  // Pure-JS sampled polyline distance: ~0.2ms, 100% immune to OCCT BRepExtrema WASM hangs
  const results = new Array<number>(edges.length).fill(Infinity);
  for (let i = 0; i < edges.length; i++) {
    try {
      results[i] = edgePolylineDistance(edges[i], target);
    } catch {
      const bb = getShapeBBox(edges[i]);
      const cx = (bb.min[0] + bb.max[0]) * 0.5;
      const cy = (bb.min[1] + bb.max[1]) * 0.5;
      const cz = (bb.min[2] + bb.max[2]) * 0.5;
      results[i] = Math.sqrt(distSq3(target, [cx, cy, cz]));
    }
  }
  return results;
}

function measurePointToFaceDistances(
  target: [number, number, number],
  faces: Array<{ face: Face; centroid: [number, number, number] }>,
  shape?: Shape3D
): number[] {
  // Exact pure-JS point-to-triangle distance over shape.mesh() + faceGroups:
  // ~1ms, 100% hole-aware, works on PLANE/CYLINDRE/TORUS/BSPLINE/STEP, never deadlocks WASM!
  const minDistSq = new Array<number>(faces.length).fill(Infinity);
  if (faces.length === 0) return [];

  if (shape) {
    try {
      const hashToIndex = new Map<number, number>();
      for (let i = 0; i < faces.length; i++) {
        hashToIndex.set(faces[i].face.hashCode, i);
      }

      const meshData = shape.mesh({ tolerance: 0.1, angularTolerance: 0.25 });
      const verts = meshData.vertices;
      const tris = meshData.triangles;
      const groups = meshData.faceGroups ?? [];
      const [px, py, pz] = target;

      for (let g = 0; g < groups.length; g++) {
        const grp = groups[g];
        const fIdx = hashToIndex.get(grp.faceId);
        if (fIdx === undefined) continue;

        let bestSq = minDistSq[fIdx];
        const startTri = Math.floor(grp.start / 3);
        const triCount = Math.floor(grp.count / 3);

        for (let t = 0; t < triCount; t++) {
          const base = (startTri + t) * 3;
          const ia = tris[base] * 3;
          const ib = tris[base + 1] * 3;
          const ic = tris[base + 2] * 3;
          const dSq = pointToTriangleDistSq(
            px,
            py,
            pz,
            verts[ia],
            verts[ia + 1],
            verts[ia + 2],
            verts[ib],
            verts[ib + 1],
            verts[ib + 2],
            verts[ic],
            verts[ic + 1],
            verts[ic + 2]
          );
          if (dSq < bestSq) bestSq = dSq;
        }
        minDistSq[fIdx] = bestSq;
      }
    } catch {
      // Fall back to centroid distances below
    }
  }

  const results = new Array<number>(faces.length);
  for (let i = 0; i < faces.length; i++) {
    if (Number.isFinite(minDistSq[i])) {
      results[i] = Math.sqrt(minDistSq[i]);
    } else {
      results[i] = Math.sqrt(distSq3(target, faces[i].centroid));
    }
  }
  return results;
}

function normalizePlaneName(raw: string): PlaneName | undefined {
  const upper = raw.toUpperCase();
  if (
    upper === 'XY' ||
    upper === 'XZ' ||
    upper === 'YZ' ||
    upper === 'YX' ||
    upper === 'ZX' ||
    upper === 'ZY'
  ) {
    return upper as PlaneName;
  }
  const lower = raw.toLowerCase();
  if (
    lower === 'front' ||
    lower === 'back' ||
    lower === 'left' ||
    lower === 'right' ||
    lower === 'top' ||
    lower === 'bottom'
  ) {
    return lower as PlaneName;
  }
  return undefined;
}

function buildSketchPlane(spec?: SketchPlaneSpec): {
  plane: Plane;
  normal: [number, number, number];
} {
  if (spec?.normal) {
    const { normal, uAxis } = computeOrthonormalBasis(spec.normal, spec.uAxis);
    let origin: [number, number, number] = [0, 0, 0];
    if (Array.isArray(spec.origin)) {
      origin = spec.origin;
    } else if (typeof spec.origin === 'number') {
      origin = [normal[0] * spec.origin, normal[1] * spec.origin, normal[2] * spec.origin];
    }
    const plane = new Plane(origin, uAxis, normal);
    return { plane, normal };
  }

  const planeName: PlaneName = spec?.planeName ?? 'XY';
  const plane = makePlane(planeName, spec?.origin ?? [0, 0, 0]);
  const zTuple = plane.zDir.toTuple();
  return { plane, normal: normalizeVec3(zTuple) };
}

function importStepSync(stepText: string): Shape3D {
  const oc = getOC();
  const uniqueName = `forma_imp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}.step`;
  const fsPath = `/${uniqueName}`;
  const bytes = new TextEncoder().encode(stepText);
  oc.FS.writeFile(fsPath, bytes);

  const reader = new oc.STEPControl_Reader_1();
  const progress = new oc.Message_ProgressRange_1();
  let rawShape: ReturnType<typeof reader.OneShape> | null = null;
  try {
    const status = reader.ReadFile(fsPath);
    if (status !== oc.IFSelect_ReturnStatus.IFSelect_RetDone) {
      throw new Error('Failed to read STEP file syntax (invalid ISO-10303-21 data)');
    }
    reader.TransferRoots(progress);
    rawShape = reader.OneShape();
    const casted = cast(rawShape);
    if (!casted || typeof (casted as Shape3D).mesh !== 'function') {
      throw new Error('STEP file did not contain valid 3D solid/compound geometry');
    }
    const shape3d = casted as Shape3D;
    // Unwrap a single-solid compound so direct B-Rep ops (fillet, shell, hole) work natively
    const solids: Shape3D[] =
      'solids' in shape3d && Array.isArray((shape3d as { solids?: Shape3D[] }).solids)
        ? ((shape3d as { solids: Shape3D[] }).solids)
        : [];
    if (solids.length === 1) {
      const singleSolid = solids[0];
      const totalFaces = shape3d.faces;
      const solidFaces = singleSolid.faces;
      const sameFaceCount = totalFaces.length === solidFaces.length && totalFaces.length > 0;
      for (const f of totalFaces) f.delete();
      for (const f of solidFaces) f.delete();
      if (sameFaceCount && shape3d.wrapped !== singleSolid.wrapped) {
        shape3d.delete();
        return singleSolid;
      }
      singleSolid.delete();
    } else {
      for (const s of solids) s.delete();
    }
    return shape3d;
  } finally {
    try {
      oc.FS.unlink(fsPath);
    } catch {
      // ignore if already unlinked
    }
    try {
      rawShape?.delete();
    } catch {
      // ignore
    }
    progress.delete();
    reader.delete();
  }
}

function getTolerance(bbox: BBox3D): number {
  const maxDim = Math.max(bbox.size[0], bbox.size[1], bbox.size[2], 1);
  return Math.max(5e-2, maxDim * 1e-3);
}

function classifyFaceSemantic(
  normal: [number, number, number],
  centroid: [number, number, number],
  bbox: BBox3D
): SemanticDirection | undefined {
  const tol = getTolerance(bbox);
  if (normal[2] > 0.95 && Math.abs(centroid[2] - bbox.max[2]) <= tol) return 'top';
  if (normal[2] < -0.95 && Math.abs(centroid[2] - bbox.min[2]) <= tol) return 'bottom';
  if (normal[0] > 0.95 && Math.abs(centroid[0] - bbox.max[0]) <= tol) return 'right';
  if (normal[0] < -0.95 && Math.abs(centroid[0] - bbox.min[0]) <= tol) return 'left';
  if (normal[1] < -0.95 && Math.abs(centroid[1] - bbox.min[1]) <= tol) return 'front';
  if (normal[1] > 0.95 && Math.abs(centroid[1] - bbox.max[1]) <= tol) return 'back';
  return undefined;
}

function faceMatchesSemantic(
  normal: [number, number, number],
  centroid: [number, number, number],
  bbox: BBox3D,
  semantic: string
): boolean {
  const tol = getTolerance(bbox);
  switch (semantic.toLowerCase()) {
    case 'all':
      return true;
    case 'top':
      return normal[2] > 0.95 && Math.abs(centroid[2] - bbox.max[2]) <= tol;
    case 'bottom':
      return normal[2] < -0.95 && Math.abs(centroid[2] - bbox.min[2]) <= tol;
    case 'right':
      return normal[0] > 0.95 && Math.abs(centroid[0] - bbox.max[0]) <= tol;
    case 'left':
      return normal[0] < -0.95 && Math.abs(centroid[0] - bbox.min[0]) <= tol;
    case 'front':
      return normal[1] < -0.95 && Math.abs(centroid[1] - bbox.min[1]) <= tol;
    case 'back':
      return normal[1] > 0.95 && Math.abs(centroid[1] - bbox.max[1]) <= tol;
    default:
      return false;
  }
}

function edgeMatchesSemantic(edgeBbox: BBox3D, shapeBbox: BBox3D, semantic: string): boolean {
  const tol = getTolerance(shapeBbox);
  const dx = edgeBbox.max[0] - edgeBbox.min[0];
  const dy = edgeBbox.max[1] - edgeBbox.min[1];
  const dz = edgeBbox.max[2] - edgeBbox.min[2];

  switch (semantic.toLowerCase()) {
    case 'all':
      return true;
    case 'top':
      return (
        Math.abs(edgeBbox.min[2] - shapeBbox.max[2]) <= tol &&
        Math.abs(edgeBbox.max[2] - shapeBbox.max[2]) <= tol
      );
    case 'bottom':
      return (
        Math.abs(edgeBbox.min[2] - shapeBbox.min[2]) <= tol &&
        Math.abs(edgeBbox.max[2] - shapeBbox.min[2]) <= tol
      );
    case 'right':
      return (
        Math.abs(edgeBbox.min[0] - shapeBbox.max[0]) <= tol &&
        Math.abs(edgeBbox.max[0] - shapeBbox.max[0]) <= tol
      );
    case 'left':
      return (
        Math.abs(edgeBbox.min[0] - shapeBbox.min[0]) <= tol &&
        Math.abs(edgeBbox.max[0] - shapeBbox.min[0]) <= tol
      );
    case 'front':
      return (
        Math.abs(edgeBbox.min[1] - shapeBbox.min[1]) <= tol &&
        Math.abs(edgeBbox.max[1] - shapeBbox.min[1]) <= tol
      );
    case 'back':
      return (
        Math.abs(edgeBbox.min[1] - shapeBbox.max[1]) <= tol &&
        Math.abs(edgeBbox.max[1] - shapeBbox.max[1]) <= tol
      );
    case 'vertical':
      return dx <= tol && dy <= tol && dz > tol;
    case 'horizontal':
      return dz <= tol && (dx > tol || dy > tol);
    default:
      return false;
  }
}

function classifyEdgeSemantic(edgeBbox: BBox3D, shapeBbox: BBox3D): SemanticDirection | undefined {
  const order: SemanticDirection[] = [
    'top',
    'bottom',
    'vertical',
    'right',
    'left',
    'front',
    'back',
    'horizontal',
  ];
  for (const dir of order) {
    if (edgeMatchesSemantic(edgeBbox, shapeBbox, dir)) return dir;
  }
  return undefined;
}

function readFaceNormalAndCentroid(face: Face): {
  normal: [number, number, number];
  centroid: [number, number, number];
} {
  let centroid: [number, number, number] = [0, 0, 0];
  try {
    const c = face.center;
    centroid = c.toTuple();
    c.delete();
  } catch {
    const fb = getShapeBBox(face);
    centroid = [
      (fb.min[0] + fb.max[0]) * 0.5,
      (fb.min[1] + fb.max[1]) * 0.5,
      (fb.min[2] + fb.max[2]) * 0.5,
    ];
  }

  let normal: [number, number, number] = [0, 0, 1];
  try {
    const n = face.normalAt();
    normal = normalizeVec3(n.toTuple());
    n.delete();
  } catch {
    normal = [0, 0, 1];
  }

  return { normal, centroid };
}

// ---------------------------------------------------------------------------
// Argument Resolution Helpers
// ---------------------------------------------------------------------------

interface EvaluatedArgs {
  positional: RuntimeValue[];
  named: Map<string, RuntimeValue>;
}

function getNamedOrPositional(
  args: EvaluatedArgs,
  names: string[],
  posIndex: number
): RuntimeValue | undefined {
  for (const name of names) {
    if (args.named.has(name)) return args.named.get(name);
  }
  if (posIndex >= 0 && posIndex < args.positional.length) {
    return args.positional[posIndex];
  }
  return undefined;
}

function getNumberArg(
  args: EvaluatedArgs,
  names: string[],
  posIndex: number,
  fallback?: number
): number {
  const val = getNamedOrPositional(args, names, posIndex);
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (fallback !== undefined) return fallback;
  throw new Error(`Expected numeric argument "${names[0]}"`);
}

function getOptionalNumberArg(
  args: EvaluatedArgs,
  names: string[],
  posIndex: number
): number | undefined {
  const val = getNamedOrPositional(args, names, posIndex);
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  return undefined;
}

function getBoolArg(
  args: EvaluatedArgs,
  names: string[],
  posIndex: number,
  fallback: boolean
): boolean {
  const val = getNamedOrPositional(args, names, posIndex);
  if (typeof val === 'boolean') return val;
  return fallback;
}

function resolveRadiusFromArgs(
  args: EvaluatedArgs,
  rNames: string[],
  dNames: string[],
  posIndex: number,
  defaultRadius?: number
): number {
  for (const dn of dNames) {
    if (args.named.has(dn)) {
      const d = args.named.get(dn);
      if (typeof d !== 'number' || !Number.isFinite(d)) {
        throw new Error(`Expected numeric diameter "${dn}"`);
      }
      return d / 2;
    }
  }
  for (const rn of rNames) {
    if (args.named.has(rn)) {
      const r = args.named.get(rn);
      if (typeof r !== 'number' || !Number.isFinite(r)) {
        throw new Error(`Expected numeric radius "${rn}"`);
      }
      return r;
    }
  }
  if (posIndex >= 0 && posIndex < args.positional.length) {
    const v = args.positional[posIndex];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  if (defaultRadius !== undefined) return defaultRadius;
  throw new Error(`Expected radius ("${rNames[0]}") or diameter ("${dNames[0]}")`);
}

// ---------------------------------------------------------------------------
// Evaluator Engine
// ---------------------------------------------------------------------------

function formatOcctError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (/^\s*\d{4,12}\s*$/.test(raw)) {
    return 'OpenCASCADE geometry operation rejected (dimensions/radius/thickness may exceed valid B-Rep limits)';
  }
  return raw;
}

class FormaEvaluator {
  diagnostics: Diagnostic[] = [];
  cacheHits = 0;
  private trackedShapes = new Set<{ delete?: () => void }>();
  private callDepth = 0;
  private loopDepth = 0;
  private totalLoopIterations = 0;
  private importedAssets: Record<string, string>;
  private assetsHash: string;
  private cache: FormaBuildCache | null;

  constructor(options?: {
    importedAssets?: Record<string, string>;
    cache?: FormaBuildCache | null;
  }) {
    this.importedAssets = options?.importedAssets ?? {};
    this.assetsHash = hashImportedAssets(this.importedAssets);
    this.cache = options?.cache ?? null;
  }

  track<T extends { delete?: () => void }>(obj: T): T {
    this.trackedShapes.add(obj);
    return obj;
  }

  untrackAllExcept(keep: Set<unknown>): void {
    for (const obj of this.trackedShapes) {
      if (!keep.has(obj)) {
        try {
          obj.delete?.();
        } catch {
          // Already deleted by replicad or OCCT scope
        }
      }
    }
    this.trackedShapes.clear();
  }

  addDiagnostic(message: string, span: Span, severity: 'error' | 'warning' = 'error'): void {
    this.diagnostics.push({ message, span, severity });
  }

  private fingerprintValue(
    val: RuntimeValue | undefined,
    depth = 0
  ): { key: string; usesImportStep: boolean } | null {
    if (depth > 8) return null;
    if (val === undefined) return { key: 'u', usesImportStep: false };
    if (val === null) return { key: 'null', usesImportStep: false };
    if (typeof val === 'number') {
      return { key: `n:${Object.is(val, -0) ? 0 : val}`, usesImportStep: false };
    }
    if (typeof val === 'string') {
      return { key: `s:${JSON.stringify(val)}`, usesImportStep: false };
    }
    if (typeof val === 'boolean') {
      return { key: `b:${val ? 1 : 0}`, usesImportStep: false };
    }
    if (Array.isArray(val)) {
      const parts: string[] = [];
      let usesImport = false;
      for (const el of val) {
        const fp = this.fingerprintValue(el, depth + 1);
        if (!fp) return null;
        parts.push(fp.key);
        if (fp.usesImportStep) usesImport = true;
      }
      return { key: `[${parts.join(',')}]`, usesImportStep: usesImport };
    }
    if (isKeyword(val)) {
      return { key: `kw:${val.name}`, usesImportStep: false };
    }
    if (isSelector(val)) {
      return { key: `sel:${val.selectorKind}:${val.index}`, usesImportStep: false };
    }
    if (isSpatialSelector(val)) {
      return { key: `ssel:${JSON.stringify(val)}`, usesImportStep: false };
    }
    if (isSolid(val)) {
      if (!val.cacheKey) return null;
      return {
        key: `solid:${val.cacheKey}|${val.color}|${val.opacity}|${val.material ?? ''}`,
        usesImportStep: false,
      };
    }
    if (isProfile(val)) {
      if (!val.cacheKey) return null;
      return {
        key: `prof:${val.cacheKey}|${JSON.stringify(val.plane ?? null)}`,
        usesImportStep: false,
      };
    }
    if (isFn(val)) {
      if (val.closureKey === null) return null;
      return {
        key: `fn:${val.astHash}:${val.closureKey}`,
        usesImportStep: val.usesImportStep,
      };
    }
    return null;
  }

  private computeNodeCacheKey(node: Expr | Statement, env: Env): string | null {
    if (!this.cache) return null;
    const { identifiers, usesImportStep } = collectAstDependencies(node);
    const sortedIdents = Array.from(identifiers).sort();
    const depParts: string[] = [];
    let needsAssets = usesImportStep;

    for (const ident of sortedIdents) {
      const fp = this.fingerprintValue(env.get(ident));
      if (!fp) return null;
      depParts.push(`${ident}=${fp.key}`);
      if (fp.usesImportStep) needsAssets = true;
    }

    const astHash = hashAstNode(node);
    const raw = needsAssets
      ? `${astHash}|${depParts.join(';')}|assets:${this.assetsHash}`
      : `${astHash}|${depParts.join(';')}`;
    return hashString(raw);
  }

  createRootEnv(): Env {
    const env = new Env();
    env.define('PI', Math.PI);
    env.define('pi', Math.PI);
    env.define('TAU', Math.PI * 2);
    env.define('E', Math.E);

    const keywords = [
      'all',
      'top',
      'bottom',
      'front',
      'back',
      'left',
      'right',
      'vertical',
      'horizontal',
      'XY',
      'XZ',
      'YZ',
      'YX',
      'ZX',
      'ZY',
      'xy',
      'xz',
      'yz',
      'X',
      'Y',
      'Z',
    ];
    for (const kw of keywords) {
      env.define(kw, { kind: 'keyword', name: kw });
    }
    return env;
  }

  evalStatements(stmts: Statement[], env: Env): RuntimeValue {
    let last: RuntimeValue = null;
    for (const stmt of stmts) {
      last = this.evalStatement(stmt, env);
    }
    return last;
  }

  private evalExprWithSolidCache(expr: Expr, env: Env, span: Span): RuntimeValue {
    const canCache = this.cache !== null && this.loopDepth === 0;
    const cacheKey = canCache ? this.computeNodeCacheKey(expr, env) : null;

    if (cacheKey && this.cache) {
      const hit = this.cache.getSolid(cacheKey);
      if (hit) {
        this.track(hit.shape);
        this.cacheHits++;
        const material = getCachedSolidMaterial(this.cache, cacheKey);
        return {
          kind: 'solid',
          shape: hit.shape,
          color: hit.color,
          opacity: hit.opacity,
          ...(material !== undefined ? { material } : {}),
          span,
          cacheKey,
        };
      }
    }

    const diagBefore = this.diagnostics.length;
    const val = this.evalExpr(expr, env);

    if (cacheKey && this.diagnostics.length === diagBefore) {
      if (isSolid(val)) {
        if (!this.cache?.hasSolid(cacheKey)) {
          this.cache?.setSolid(cacheKey, {
            shape: val.shape,
            color: val.color,
            opacity: val.opacity,
          });
          if (this.cache) {
            setCachedSolidMaterial(this.cache, cacheKey, val.material);
          }
        }
        return val.cacheKey === cacheKey ? val : { ...val, cacheKey };
      } else if (isProfile(val) && !val.cacheKey) {
        return { ...val, cacheKey };
      }
    }

    return val;
  }

  evalStatement(stmt: Statement, env: Env): RuntimeValue {
    switch (stmt.type) {
      case 'ParamDecl': {
        const val = this.evalExpr(stmt.value, env);
        env.define(stmt.name, val);
        return val;
      }
      case 'LetDecl': {
        const val = this.evalExprWithSolidCache(stmt.value, env, stmt.span);
        env.define(stmt.name, val);
        return val;
      }
      case 'PartDecl': {
        const val = this.evalExprWithSolidCache(stmt.value, env, stmt.span);
        if (isSolid(val)) {
          val.span = stmt.span;
        }
        env.define(stmt.name, val);
        return val;
      }
      case 'FnDecl': {
        const astHash = hashAstNode(stmt);
        const { identifiers, usesImportStep } = collectAstDependencies(stmt);
        const paramNames = new Set(stmt.params.map((p) => p.name));
        paramNames.add(stmt.name);
        let closureKey: string | null = '';
        let fnUsesImport = usesImportStep;
        const depParts: string[] = [];
        for (const ident of Array.from(identifiers).sort()) {
          if (paramNames.has(ident)) continue;
          const fp = this.fingerprintValue(env.get(ident));
          if (!fp) {
            closureKey = null;
            break;
          }
          depParts.push(`${ident}=${fp.key}`);
          if (fp.usesImportStep) fnUsesImport = true;
        }
        if (closureKey !== null) {
          closureKey = hashString(depParts.join(';'));
        }

        const fn: FnValue = {
          kind: 'fn',
          name: stmt.name,
          params: stmt.params,
          body: stmt.body,
          closure: env,
          astHash,
          closureKey,
          usesImportStep: fnUsesImport,
        };
        env.define(stmt.name, fn);
        return fn;
      }
      case 'ExprStmt': {
        return this.evalExprWithSolidCache(stmt.expr, env, stmt.span);
      }
    }
  }

  evalExpr(expr: Expr, env: Env): RuntimeValue {
    switch (expr.type) {
      case 'NumberLiteral':
        return normalizeUnit(expr.value, expr.unit);

      case 'StringLiteral':
        return expr.value;

      case 'BoolLiteral':
        return expr.value;

      case 'IdentExpr': {
        const val = env.get(expr.name);
        if (val === undefined) {
          this.addDiagnostic(`Undefined identifier "${expr.name}"`, expr.span);
          return null;
        }
        return val;
      }

      case 'SelectorExpr':
        return {
          kind: 'selector',
          selectorKind: expr.kind,
          index: expr.index,
        };

      case 'ArrayExpr':
        return expr.elements.map((el) => this.evalExpr(el, env));

      case 'UnaryExpr': {
        const v = this.evalExpr(expr.operand, env);
        if (expr.op === '-') {
          if (typeof v !== 'number') {
            this.addDiagnostic('Unary "-" requires a numeric operand', expr.span);
            return 0;
          }
          return -v;
        }
        return !isTruthy(v);
      }

      case 'BinaryExpr':
        return this.evalBinary(expr.op, expr.left, expr.right, expr.span, env);

      case 'PipeExpr': {
        const canCache = this.cache !== null && this.loopDepth === 0;
        const cacheKey = canCache ? this.computeNodeCacheKey(expr, env) : null;
        if (cacheKey && this.cache) {
          const hit = this.cache.getSolid(cacheKey);
          if (hit) {
            this.track(hit.shape);
            this.cacheHits++;
            const material = getCachedSolidMaterial(this.cache, cacheKey);
            return {
              kind: 'solid',
              shape: hit.shape,
              color: hit.color,
              opacity: hit.opacity,
              ...(material !== undefined ? { material } : {}),
              span: expr.span,
              cacheKey,
            };
          }
        }

        const diagBefore = this.diagnostics.length;
        const subject = this.evalExpr(expr.left, env);
        if (subject === null) return null;
        const result = this.evalCall(expr.right, env, subject);

        if (cacheKey && this.diagnostics.length === diagBefore) {
          if (isSolid(result)) {
            this.cache?.setSolid(cacheKey, {
              shape: result.shape,
              color: result.color,
              opacity: result.opacity,
            });
            if (this.cache) {
              setCachedSolidMaterial(this.cache, cacheKey, result.material);
            }
            return { ...result, cacheKey };
          } else if (isProfile(result)) {
            return { ...result, cacheKey };
          }
        }
        return result;
      }

      case 'CallExpr': {
        const cacheKey =
          this.cache !== null && this.loopDepth === 0
            ? this.computeNodeCacheKey(expr, env)
            : null;
        const res = this.evalCall(expr, env, undefined);
        if (cacheKey) {
          if (isSolid(res) && !res.cacheKey) {
            return { ...res, cacheKey };
          } else if (isProfile(res) && !res.cacheKey) {
            return { ...res, cacheKey };
          }
        }
        return res;
      }

      case 'MemberExpr': {
        const obj = this.evalExpr(expr.object, env);
        return this.evalMember(obj, expr.property, expr.span);
      }

      case 'IfExpr': {
        const cond = this.evalExpr(expr.condition, env);
        const childEnv = new Env(env);
        if (isTruthy(cond)) {
          return this.evalStatements(expr.consequent, childEnv);
        }
        if (expr.alternate) {
          return this.evalStatements(expr.alternate, childEnv);
        }
        return null;
      }

      case 'ForExpr': {
        const startVal = this.evalExpr(expr.start, env);
        const endVal = this.evalExpr(expr.end, env);
        if (
          typeof startVal !== 'number' ||
          typeof endVal !== 'number' ||
          !Number.isFinite(startVal) ||
          !Number.isFinite(endVal)
        ) {
          this.addDiagnostic('For loop bounds must be finite numbers', expr.span);
          return [];
        }
        const s = Math.round(startVal);
        const e = Math.round(endVal);
        const count = Math.max(0, e - s);
        if (count > MAX_LOOP_ITERATIONS) {
          this.addDiagnostic(
            `For loop exceeds maximum iteration limit (${MAX_LOOP_ITERATIONS})`,
            expr.span
          );
          return [];
        }
        if (this.totalLoopIterations + count > MAX_LOOP_ITERATIONS * 4) {
          this.addDiagnostic(
            `Total nested loop iterations exceeded safe budget (${MAX_LOOP_ITERATIONS * 4})`,
            expr.span
          );
          return [];
        }
        this.totalLoopIterations += count;

        const results: RuntimeValue[] = [];
        this.loopDepth++;
        try {
          for (let i = s; i < e; i++) {
            const iterEnv = new Env(env);
            iterEnv.define(expr.variable, i);
            const item = this.evalStatements(expr.body, iterEnv);
            if (item !== null) results.push(item);
          }
        } finally {
          this.loopDepth--;
        }

        if (results.length > 0 && results.every((r) => isSolid(r))) {
          return this.combineSolids(results as SolidValue[], expr.span);
        }
        return results;
      }

      case 'BlockExpr': {
        const childEnv = new Env(env);
        return this.evalStatements(expr.statements, childEnv);
      }
    }
  }

  private evalBinary(
    op: string,
    leftExpr: Expr,
    rightExpr: Expr,
    span: Span,
    env: Env
  ): RuntimeValue {
    if (op === '&&') {
      const l = this.evalExpr(leftExpr, env);
      return isTruthy(l) ? isTruthy(this.evalExpr(rightExpr, env)) : false;
    }
    if (op === '||') {
      const l = this.evalExpr(leftExpr, env);
      return isTruthy(l) ? true : isTruthy(this.evalExpr(rightExpr, env));
    }

    const left = this.evalExpr(leftExpr, env);
    const right = this.evalExpr(rightExpr, env);

    if (op === '==') return left === right;
    if (op === '!=') return left !== right;

    if (op === '+' && (typeof left === 'string' || typeof right === 'string')) {
      return `${left ?? ''}${right ?? ''}`;
    }

    if (typeof left !== 'number' || typeof right !== 'number') {
      this.addDiagnostic(`Operator "${op}" requires numeric operands`, span);
      return 0;
    }

    switch (op) {
      case '+':
        return left + right;
      case '-':
        return left - right;
      case '*':
        return left * right;
      case '/':
        if (right === 0) {
          this.addDiagnostic('Division by zero', span);
          return 0;
        }
        return left / right;
      case '%':
        if (right === 0) {
          this.addDiagnostic('Modulo by zero', span);
          return 0;
        }
        return left % right;
      case '^':
        return Math.pow(left, right);
      case '<':
        return left < right;
      case '<=':
        return left <= right;
      case '>':
        return left > right;
      case '>=':
        return left >= right;
      default:
        return 0;
    }
  }

  private evalMember(obj: RuntimeValue, property: string, span: Span): RuntimeValue {
    if (Array.isArray(obj)) {
      if (property === 'length' || property === 'count') return obj.length;
    }
    if (isSolid(obj)) {
      const bb = getShapeBBox(obj.shape);
      switch (property) {
        case 'width':
        case 'dx':
          return bb.size[0];
        case 'depth':
        case 'dy':
          return bb.size[1];
        case 'height':
        case 'dz':
          return bb.size[2];
        case 'min_x':
          return bb.min[0];
        case 'max_x':
          return bb.max[0];
        case 'min_y':
          return bb.min[1];
        case 'max_y':
          return bb.max[1];
        case 'min_z':
          return bb.min[2];
        case 'max_z':
          return bb.max[2];
      }
    }
    this.addDiagnostic(`Unknown property ".${property}"`, span);
    return null;
  }

  private evalArgs(callArgs: CallArg[], env: Env): EvaluatedArgs {
    const positional: RuntimeValue[] = [];
    const named = new Map<string, RuntimeValue>();
    for (const arg of callArgs) {
      const val = this.evalExpr(arg.value, env);
      if (arg.name) {
        named.set(arg.name, val);
      } else {
        positional.push(val);
      }
    }
    return { positional, named };
  }

  private evalMaterialArgs(callArgs: CallArg[], env: Env): EvaluatedArgs {
    const positional: RuntimeValue[] = [];
    const named = new Map<string, RuntimeValue>();
    for (const arg of callArgs) {
      let val: RuntimeValue;
      if (arg.value.type === 'IdentExpr') {
        if (env.has(arg.value.name)) {
          const existing = env.get(arg.value.name);
          if (typeof existing === 'string' || isKeyword(existing)) {
            val = existing;
          } else if (resolveMaterialSpec(arg.value.name)) {
            val = { kind: 'keyword', name: arg.value.name };
          } else {
            val = existing ?? null;
          }
        } else {
          val = { kind: 'keyword', name: arg.value.name };
        }
      } else {
        val = this.evalExpr(arg.value, env);
      }
      if (arg.name) {
        named.set(arg.name, val);
      } else {
        positional.push(val);
      }
    }
    return { positional, named };
  }

  private evalCall(call: CallExpr, env: Env, pipedSubject: RuntimeValue | undefined): RuntimeValue {
    const name = call.callee;

    // 1. User-defined function in scope
    const userVal = env.get(name);
    if (isFn(userVal)) {
      const args = this.evalArgs(call.args, env);
      return this.callUserFn(userVal, args, pipedSubject, call.span);
    }

    const args =
      name === 'material'
        ? this.evalMaterialArgs(call.args, env)
        : this.evalArgs(call.args, env);

    // 2. Builtin math, 2D profiles, 3D primitives, and B-Rep operations
    try {
      return this.callBuiltin(name, args, pipedSubject, call.span);
    } catch (err) {
      this.addDiagnostic(`${name}(): ${formatOcctError(err)}`, call.span);
      return pipedSubject ?? null;
    }
  }

  private callUserFn(
    fn: FnValue,
    args: EvaluatedArgs,
    pipedSubject: RuntimeValue | undefined,
    span: Span
  ): RuntimeValue {
    if (this.callDepth >= MAX_CALL_DEPTH) {
      this.addDiagnostic(`Maximum call depth exceeded in "${fn.name}()"`, span);
      return null;
    }
    this.callDepth++;
    try {
      const fnEnv = new Env(fn.closure);
      const posList = pipedSubject !== undefined ? [pipedSubject, ...args.positional] : args.positional;
      let posIdx = 0;

      for (const param of fn.params) {
        if (args.named.has(param.name)) {
          fnEnv.define(param.name, args.named.get(param.name)!);
        } else if (posIdx < posList.length) {
          fnEnv.define(param.name, posList[posIdx++]);
        } else if (param.defaultValue) {
          fnEnv.define(param.name, this.evalExpr(param.defaultValue, fnEnv));
        } else {
          this.addDiagnostic(
            `Missing required argument "${param.name}" in call to "${fn.name}()"`,
            span
          );
          fnEnv.define(param.name, null);
        }
      }
      return this.evalStatements(fn.body, fnEnv);
    } finally {
      this.callDepth--;
    }
  }

  // -------------------------------------------------------------------------
  // Builtin Dispatch
  // -------------------------------------------------------------------------

  private callBuiltin(
    name: string,
    args: EvaluatedArgs,
    piped: RuntimeValue | undefined,
    span: Span
  ): RuntimeValue {
    // --- Math builtins (trig in degrees!) ---
    switch (name) {
      case 'sin':
        return Math.sin(getNumberArg(args, ['x', 'angle'], 0) * DEG2RAD);
      case 'cos':
        return Math.cos(getNumberArg(args, ['x', 'angle'], 0) * DEG2RAD);
      case 'tan':
        return Math.tan(getNumberArg(args, ['x', 'angle'], 0) * DEG2RAD);
      case 'asin':
        return Math.asin(getNumberArg(args, ['x'], 0)) * RAD2DEG;
      case 'acos':
        return Math.acos(getNumberArg(args, ['x'], 0)) * RAD2DEG;
      case 'atan':
        return Math.atan(getNumberArg(args, ['x'], 0)) * RAD2DEG;
      case 'atan2':
        return Math.atan2(getNumberArg(args, ['y'], 0), getNumberArg(args, ['x'], 1)) * RAD2DEG;
      case 'sqrt':
        return Math.sqrt(getNumberArg(args, ['x'], 0));
      case 'abs':
        return Math.abs(getNumberArg(args, ['x'], 0));
      case 'floor':
        return Math.floor(getNumberArg(args, ['x'], 0));
      case 'ceil':
        return Math.ceil(getNumberArg(args, ['x'], 0));
      case 'round':
        return Math.round(getNumberArg(args, ['x'], 0));
      case 'pow':
        return Math.pow(getNumberArg(args, ['base', 'x'], 0), getNumberArg(args, ['exp', 'y'], 1));
      case 'log':
        return Math.log(getNumberArg(args, ['x'], 0));
      case 'exp':
        return Math.exp(getNumberArg(args, ['x'], 0));
      case 'min': {
        const nums = args.positional.filter((v): v is number => typeof v === 'number');
        return nums.length > 0 ? Math.min(...nums) : 0;
      }
      case 'max': {
        const nums = args.positional.filter((v): v is number => typeof v === 'number');
        return nums.length > 0 ? Math.max(...nums) : 0;
      }
      case 'clamp': {
        const x = getNumberArg(args, ['x', 'val'], 0);
        const lo = getNumberArg(args, ['min', 'lo'], 1);
        const hi = getNumberArg(args, ['max', 'hi'], 2);
        return Math.min(hi, Math.max(lo, x));
      }
      case 'lerp': {
        const a = getNumberArg(args, ['a'], 0);
        const b = getNumberArg(args, ['b'], 1);
        const t = getNumberArg(args, ['t'], 2);
        return a + (b - a) * t;
      }
    }

    // --- Resilient Geometric Selectors ---
    switch (name) {
      case 'edge':
        return this.makeEdgeNearSelector(args);
      case 'face':
        return this.makeFaceNearSelector(args);
      case 'edges':
        return this.makeEdgesFilterSelector(args);
      case 'chain':
        return this.makeEdgeChainSelector(args);
    }

    // --- External CAD Import ---
    if (name === 'import_step') {
      return this.makeImportStepSolid(args, span);
    }

    // --- 2D Profile Builders ---
    switch (name) {
      case 'rect':
      case 'rectangle':
        return this.makeRectProfile(args, span);
      case 'circle':
        return this.makeCircleProfile(args, span);
      case 'polygon':
        return this.makePolygonProfile(args, span);
      case 'slot':
        return this.makeSlotProfile(args, span);
      case 'polyline':
      case 'profile':
        return this.makePolylineProfile(args, span);
    }

    // --- 3D Primitives ---
    switch (name) {
      case 'box':
      case 'cube':
        return this.makeBoxSolid(args, span);
      case 'cylinder':
        return this.makeCylinderSolid(args, span);
      case 'sphere':
        return this.makeSphereSolid(args, span);
      case 'cone':
        return this.makeConeSolid(args, span);
    }

    // --- Standard Mechanical Engineering Hardware Library ---
    switch (name) {
      case 'spur_gear':
        return this.makeSpurGearSolid(args, span);
      case 'hex_bolt':
        return this.makeHexBoltSolid(args, span);
      case 'hex_nut':
        return this.makeHexNutSolid(args, span);
      case 'bearing':
        return this.makeBearingSolid(args, span);
      case 'nema_mount_holes':
        return this.makeNemaMountHolesSolid(args, span);
      case 'tube':
      case 'washer':
        return this.makeTubeSolid(args, span);
      case 'rib':
        return this.makeRibSolid(args, span);
    }

    // --- Pro B-Rep & Sheet-Metal Kernel Builtins ---
    switch (name) {
      case 'text_3d':
      case 'text_emboss':
        return this.makeText3DSolid(args, span);
      case 'helix':
        return this.makeHelixSolid(args, span);
      case 'thread':
        return this.makeThreadSolid(args, span);
      case 'sheet_metal':
        return this.makeSheetMetalSolid(args, span);
      case 'snap_hook':
        return this.makeSnapHookSolid(args, span);
      case 'enclosure_lip':
        return this.makeEnclosureLipSolid(args, span);
    }

    // --- Operations (subject can come via pipe or as first positional arg) ---
    let subject = piped;
    let opArgs = args;
    if (subject === undefined && args.positional.length > 0) {
      const first = args.positional[0];
      if (isSolid(first) || isProfile(first) || Array.isArray(first)) {
        subject = first;
        opArgs = { positional: args.positional.slice(1), named: args.named };
      }
    }

    // 2D plane attachment & 2D -> 3D operations
    if (name === 'on_plane') {
      if (!isProfile(subject)) {
        throw new Error('on_plane() expects a 2D profile (rect, circle, polygon, slot, polyline)');
      }
      return this.opOnPlane(subject, opArgs, span);
    }
    if (name === 'extrude') {
      if (!isProfile(subject)) {
        throw new Error('extrude() expects a 2D profile (rect, circle, polygon, slot, polyline)');
      }
      return this.opExtrude(subject, opArgs, span);
    }
    if (name === 'revolve') {
      if (!isProfile(subject)) {
        throw new Error('revolve() expects a 2D profile');
      }
      return this.opRevolve(subject, opArgs, span);
    }
    if (name === 'loft') {
      if (!isProfile(subject)) {
        throw new Error('loft() expects a 2D profile (e.g. rect(40mm, 40mm) |> loft(circle(d: 24mm), h: 35mm))');
      }
      return this.opLoft(subject, opArgs, span);
    }
    if (name === 'sweep') {
      if (!isProfile(subject)) {
        throw new Error(
          'sweep() expects a 2D profile (e.g. circle(d: 8mm) |> sweep(path: [[0,0,0], [0,0,25mm], [30mm,0,25mm]]))'
        );
      }
      return this.opSweep(subject, opArgs, span);
    }

    // 2D profile transforms
    if (isProfile(subject)) {
      return this.opProfileTransform(name, subject, opArgs, span);
    }

    // Normalize array of solids as subject if piped into an op
    let solidSubject: SolidValue | undefined;
    if (isSolid(subject)) {
      solidSubject = subject;
    } else if (Array.isArray(subject)) {
      const solids = flattenSolids(subject);
      if (solids.length > 0) {
        solidSubject = this.combineSolids(solids, span);
      }
    }

    if (!solidSubject) {
      throw new Error(`Unknown function "${name}" or missing 3D solid subject`);
    }

    switch (name) {
      case 'translate':
      case 'move':
        return this.opTranslate(solidSubject, opArgs);
      case 'rotate':
        return this.opRotate(solidSubject, opArgs);
      case 'mirror':
        return this.opMirror(solidSubject, opArgs);
      case 'scale':
        return this.opScale(solidSubject, opArgs);
      case 'union':
      case 'fuse':
        return this.opUnion(solidSubject, opArgs, span);
      case 'cut':
      case 'subtract':
      case 'diff':
        return this.opCut(solidSubject, opArgs, span);
      case 'intersect':
        return this.opIntersect(solidSubject, opArgs, span);
      case 'fillet':
        return this.opFilletOrChamfer('fillet', solidSubject, opArgs, span);
      case 'chamfer':
        return this.opFilletOrChamfer('chamfer', solidSubject, opArgs, span);
      case 'shell':
        return this.opShell(solidSubject, opArgs, span);
      case 'hole':
        return this.opHole(solidSubject, opArgs, span);
      case 'extrude_face':
        return this.opExtrudeFace(solidSubject, opArgs, span);
      case 'linear_pattern':
        return this.opLinearPattern(solidSubject, opArgs, span);
      case 'polar_pattern':
        return this.opPolarPattern(solidSubject, opArgs, span);
      case 'grid_pattern':
        return this.opGridPattern(solidSubject, opArgs, span);
      case 'split_body':
        return this.opSplitBodySolid(solidSubject, opArgs, span);
      case 'draft':
        return this.opDraftSolid(solidSubject, opArgs, span);
      case 'color':
        return this.opColor(solidSubject, opArgs);
      case 'opacity':
        return this.opOpacity(solidSubject, opArgs);
      case 'material':
        return this.opMaterial(solidSubject, opArgs, span);
      case 'sit_on':
      case 'mate_top':
        return this.opSitOn(solidSubject, opArgs);
      case 'align_xy':
      case 'mate_concentric':
        return this.opAlignXY(solidSubject, opArgs);
      case 'mate_center':
        return this.opMateCenter(solidSubject, opArgs);
      case 'mate_flush':
        return this.opMateFlush(solidSubject, opArgs);
      default:
        throw new Error(`Unknown operation "${name}"`);
    }
  }

  // -------------------------------------------------------------------------
  // Resilient Geometric Selector Builders
  // -------------------------------------------------------------------------

  private makeEdgeNearSelector(args: EvaluatedArgs): SpatialSelectorValue {
    const rawPt = getNamedOrPositional(args, ['near', 'at', 'point', 'p'], 0);
    const pt = asVec3(rawPt);
    if (!pt) {
      throw new Error('edge() expects a 3D point [x, y, z], e.g. edge(near: [15mm, 0, 20mm])');
    }
    return {
      kind: 'spatial_selector',
      __selector: 'edge_near',
      point: pt,
    };
  }

  private makeEdgeChainSelector(args: EvaluatedArgs): SpatialSelectorValue {
    const rawPt = getNamedOrPositional(args, ['near', 'at', 'point', 'p'], 0);
    const pt = asVec3(rawPt);
    if (!pt) {
      throw new Error('chain() expects a 3D point [x, y, z], e.g. chain(near: [0, 25mm, 10mm])');
    }
    return {
      kind: 'spatial_selector',
      __selector: 'edge_chain',
      point: pt,
    };
  }

  private makeFaceNearSelector(args: EvaluatedArgs): SpatialSelectorValue {
    const rawPt = getNamedOrPositional(args, ['near', 'at', 'point', 'p'], 0);
    const pt = asVec3(rawPt);
    if (!pt) {
      throw new Error('face() expects a 3D point [x, y, z], e.g. face(near: [0, 0, 20mm])');
    }
    return {
      kind: 'spatial_selector',
      __selector: 'face_near',
      point: pt,
    };
  }

  private makeEdgesFilterSelector(args: EvaluatedArgs): SpatialSelectorValue {
    const rawParallel = args.named.get('parallel') ?? args.named.get('axis');
    let parallel: 'X' | 'Y' | 'Z' | undefined;
    if (rawParallel !== undefined) {
      const axisStr = asKeywordOrString(rawParallel)?.toUpperCase();
      if (axisStr === 'X' || axisStr === 'Y' || axisStr === 'Z') {
        parallel = axisStr;
      } else {
        throw new Error(`edges(parallel: ...) expects X, Y, or Z, got "${String(axisStr)}"`);
      }
    }

    const atZ = getOptionalNumberArg(args, ['at_z', 'z'], -1);
    const atX = getOptionalNumberArg(args, ['at_x', 'x'], -1);
    const atY = getOptionalNumberArg(args, ['at_y', 'y'], -1);

    if (parallel === undefined && atZ === undefined && atX === undefined && atY === undefined) {
      throw new Error(
        'edges() expects at least one geometric filter (e.g. edges(parallel: Z) or edges(at_z: 10mm))'
      );
    }

    return {
      kind: 'spatial_selector',
      __selector: 'edges_filter',
      parallel,
      atZ,
      atX,
      atY,
    };
  }

  // -------------------------------------------------------------------------
  // STEP Import Builtin
  // -------------------------------------------------------------------------

  private makeImportStepSolid(args: EvaluatedArgs, span: Span): SolidValue {
    const rawName = getNamedOrPositional(args, ['name', 'file', 'path'], 0);
    if (typeof rawName !== 'string' || rawName.trim().length === 0) {
      throw new Error('import_step() expects a filename string, e.g. import_step("bracket.step")');
    }

    const filename = rawName.trim();
    let stepText = this.importedAssets[filename];
    let resolvedName = filename;

    if (stepText === undefined) {
      // Fallback: match by basename if user passed a path or vice-versa
      const requestedBase = filename.split('/').pop() ?? filename;
      const matches = Object.keys(this.importedAssets).filter(
        (k) => (k.split('/').pop() ?? k) === requestedBase
      );
      if (matches.length === 1) {
        resolvedName = matches[0];
        stepText = this.importedAssets[resolvedName];
      }
    }

    if (stepText === undefined) {
      const loaded = Object.keys(this.importedAssets);
      const hint =
        loaded.length > 0
          ? `Loaded STEP assets: ${loaded.join(', ')}`
          : 'No STEP assets are currently loaded into the workspace';
      throw new Error(
        `STEP file "${filename}" is not loaded. Import it before referencing import_step("${filename}"). (${hint})`
      );
    }

    const stepCacheKey = hashString(`import_step|${resolvedName}|${hashString(stepText)}`);
    if (this.cache) {
      const hit = this.cache.getSolid(stepCacheKey);
      if (hit) {
        this.track(hit.shape);
        this.cacheHits++;
        return {
          kind: 'solid',
          shape: hit.shape,
          color: hit.color,
          opacity: hit.opacity,
          span,
          cacheKey: stepCacheKey,
        };
      }
    }

    const shape = importStepSync(stepText);
    this.track(shape);
    if (this.cache) {
      this.cache.setSolid(stepCacheKey, { shape, color: '', opacity: 1 });
    }
    return { kind: 'solid', shape, color: '', opacity: 1, span, cacheKey: stepCacheKey };
  }

  // -------------------------------------------------------------------------
  // 2D Profiles
  // -------------------------------------------------------------------------

  private applyProfileOffset(drawing: Drawing, x: number, y: number): Drawing {
    if (Math.abs(x) > 1e-9 || Math.abs(y) > 1e-9) {
      return drawing.translate(x, y);
    }
    return drawing;
  }

  private makeRectProfile(args: EvaluatedArgs, span: Span): ProfileValue {
    const w = getNumberArg(args, ['w', 'width'], 0);
    const h = getNumberArg(args, ['h', 'height', 'd', 'depth'], 1, w);
    const r = getNumberArg(args, ['r', 'radius'], 2, 0);
    const x = getNumberArg(args, ['x', 'cx'], 3, 0);
    const y = getNumberArg(args, ['y', 'cy'], 4, 0);
    if (w <= 0 || h <= 0) throw new Error('Rectangle dimensions must be positive');
    const maxR = Math.min(w, h) / 2 - 1e-4;
    const clampedR = r > 0 ? Math.min(r, Math.max(0, maxR)) : 0;
    const drawing = this.applyProfileOffset(drawRoundedRectangle(w, h, clampedR), x, y);
    return { kind: 'profile', drawing, span };
  }

  private makeCircleProfile(args: EvaluatedArgs, span: Span): ProfileValue {
    const hasNamedSize =
      args.named.has('r') ||
      args.named.has('radius') ||
      args.named.has('d') ||
      args.named.has('diameter');
    const r = resolveRadiusFromArgs(args, ['r', 'radius'], ['d', 'diameter'], 0);
    const xPos = hasNamedSize ? 0 : 1;
    const x = getNumberArg(args, ['x', 'cx'], xPos, 0);
    const y = getNumberArg(args, ['y', 'cy'], xPos + 1, 0);
    if (r <= 0) throw new Error('Circle radius/diameter must be positive');
    const drawing = this.applyProfileOffset(drawCircle(r), x, y);
    return { kind: 'profile', drawing, span };
  }

  private makePolygonProfile(args: EvaluatedArgs, span: Span): ProfileValue {
    const sides = Math.round(getNumberArg(args, ['sides', 'n'], 0, 6));
    const hasNamedSides = args.named.has('sides') || args.named.has('n');
    const hasNamedSize =
      args.named.has('r') ||
      args.named.has('radius') ||
      args.named.has('d') ||
      args.named.has('diameter');
    const rPos = hasNamedSides ? 0 : 1;
    const r = resolveRadiusFromArgs(args, ['r', 'radius'], ['d', 'diameter'], rPos, 10);
    const xyPos = (hasNamedSides ? 0 : 1) + (hasNamedSize ? 0 : 1);
    const x = getNumberArg(args, ['x', 'cx'], xyPos, 0);
    const y = getNumberArg(args, ['y', 'cy'], xyPos + 1, 0);
    if (sides < 3) throw new Error('Polygon must have at least 3 sides');
    if (r <= 0) throw new Error('Polygon radius must be positive');
    const drawing = this.applyProfileOffset(drawPolysides(r, sides), x, y);
    return { kind: 'profile', drawing, span };
  }

  private makeSlotProfile(args: EvaluatedArgs, span: Span): ProfileValue {
    const hasNamedL = args.named.has('length') || args.named.has('l');
    const hasNamedW = args.named.has('width') || args.named.has('w');
    const length = getNumberArg(args, ['length', 'l'], 0);
    const width = getNumberArg(args, ['width', 'w'], hasNamedL ? 0 : 1);
    const xyPos = (hasNamedL ? 0 : 1) + (hasNamedW ? 0 : 1);
    const x = getNumberArg(args, ['x', 'cx'], xyPos, 0);
    const y = getNumberArg(args, ['y', 'cy'], xyPos + 1, 0);
    if (length <= 0 || width <= 0) throw new Error('Slot dimensions must be positive');
    if (Math.abs(length - width) < 1e-3) {
      return {
        kind: 'profile',
        drawing: this.applyProfileOffset(drawCircle(width / 2), x, y),
        span,
      };
    }
    const big = Math.max(length, width);
    const small = Math.min(length, width);
    const r = small / 2;
    const straight = big - small;
    let d = draw([-straight / 2, -r])
      .hLine(straight)
      .tangentArc(0, small)
      .hLine(-straight)
      .tangentArc(0, -small)
      .close();
    if (width > length) {
      d = d.rotate(90);
    }
    return { kind: 'profile', drawing: this.applyProfileOffset(d, x, y), span };
  }

  private makePolylineProfile(args: EvaluatedArgs, span: Span): ProfileValue {
    const hasNamedPts = args.named.has('points') || args.named.has('pts');
    const rawPts = getNamedOrPositional(args, ['points', 'pts'], 0);
    if (!Array.isArray(rawPts) || rawPts.length < 3) {
      throw new Error('polyline() expects an array of at least 3 2D [u, v] points');
    }

    const pts: [number, number][] = [];
    for (let i = 0; i < rawPts.length; i++) {
      const p = asVec2(rawPts[i]);
      if (!p) {
        throw new Error(`polyline(): point at index ${i} must be a 2D [u, v] numeric pair`);
      }
      if (pts.length > 0) {
        const prev = pts[pts.length - 1];
        if (Math.hypot(p[0] - prev[0], p[1] - prev[1]) < 1e-6) continue;
      }
      pts.push(p);
    }

    // Drop duplicate closing vertex if last == first
    if (pts.length >= 2) {
      const first = pts[0];
      const last = pts[pts.length - 1];
      if (Math.hypot(last[0] - first[0], last[1] - first[1]) < 1e-6) {
        pts.pop();
      }
    }

    if (pts.length < 3) {
      throw new Error('polyline() requires at least 3 distinct non-collinear points');
    }

    const cornerRPos = hasNamedPts ? 0 : 1;
    const cornerR = getNumberArg(args, ['corner_r', 'r', 'radius', 'fillet'], cornerRPos, 0);
    const x = getNumberArg(args, ['x', 'cx'], cornerRPos + 1, 0);
    const y = getNumberArg(args, ['y', 'cy'], cornerRPos + 2, 0);

    let builder = draw(pts[0]);
    for (let i = 1; i < pts.length; i++) {
      builder = builder.lineTo(pts[i]);
    }
    let drawing = builder.close();

    if (cornerR > 0) {
      try {
        drawing = drawing.fillet(cornerR);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        this.addDiagnostic(
          `polyline(): corner_r=${cornerR.toFixed(2)}mm could not be applied to all corners, keeping sharp profile (${detail})`,
          span,
          'warning'
        );
      }
    }

    drawing = this.applyProfileOffset(drawing, x, y);
    return { kind: 'profile', drawing, span };
  }

  private extractPlaneSpecFromArgs(
    args: EvaluatedArgs,
    base?: SketchPlaneSpec,
    planePosIndex = -1
  ): SketchPlaneSpec | undefined {
    const rawPlane = getNamedOrPositional(args, ['plane', 'p'], planePosIndex);
    const rawOrigin = args.named.get('origin') ?? args.named.get('at');
    const rawNormal = args.named.get('normal') ?? args.named.get('n');
    const rawUAxis =
      args.named.get('u_axis') ??
      args.named.get('uAxis') ??
      args.named.get('x_dir') ??
      args.named.get('xDir') ??
      args.named.get('x_axis');

    const hasExplicit =
      rawPlane !== undefined ||
      rawOrigin !== undefined ||
      rawNormal !== undefined ||
      rawUAxis !== undefined;

    if (!hasExplicit) return base;

    const spec: SketchPlaneSpec = { ...(base ?? {}) };

    if (rawPlane !== undefined) {
      const kw = asKeywordOrString(rawPlane);
      const planeName = kw ? normalizePlaneName(kw) : undefined;
      if (!planeName) {
        throw new Error(
          `Invalid sketch plane "${String(kw ?? rawPlane)}". Expected XY, XZ, YZ, YX, ZX, ZY, or origin/normal.`
        );
      }
      spec.planeName = planeName;
      // Clear inherited custom normal unless explicitly re-specified in this call
      if (rawNormal === undefined) spec.normal = undefined;
    }

    if (rawOrigin !== undefined) {
      if (typeof rawOrigin === 'number' && Number.isFinite(rawOrigin)) {
        spec.origin = rawOrigin;
      } else {
        const pt = asVec3(rawOrigin);
        if (!pt) {
          throw new Error('Plane origin must be a 3D point [x, y, z] or numeric offset');
        }
        spec.origin = pt;
      }
    }

    if (rawNormal !== undefined) {
      const n = asVec3(rawNormal);
      if (!n || Math.hypot(n[0], n[1], n[2]) < 1e-9) {
        throw new Error('Plane normal must be a non-zero 3D vector [nx, ny, nz]');
      }
      spec.normal = n;
    }

    if (rawUAxis !== undefined) {
      const u = asVec3(rawUAxis);
      if (!u || Math.hypot(u[0], u[1], u[2]) < 1e-9) {
        throw new Error('Plane u_axis must be a non-zero 3D vector [ux, uy, uz]');
      }
      spec.uAxis = u;
    }

    return spec;
  }

  private opOnPlane(profile: ProfileValue, args: EvaluatedArgs, span: Span): ProfileValue {
    const plane = this.extractPlaneSpecFromArgs(args, profile.plane, 0);
    return {
      kind: 'profile',
      drawing: profile.drawing.clone(),
      plane,
      span,
    };
  }

  private opProfileTransform(
    name: string,
    profile: ProfileValue,
    args: EvaluatedArgs,
    span: Span
  ): ProfileValue {
    let d = profile.drawing.clone();
    const plane = profile.plane;
    switch (name) {
      case 'translate':
      case 'move': {
        const x = getNumberArg(args, ['x'], 0, 0);
        const y = getNumberArg(args, ['y'], 1, 0);
        d = d.translate(x, y);
        return { kind: 'profile', drawing: d, plane, span };
      }
      case 'rotate': {
        const angle = getNumberArg(args, ['angle', 'z', 'a'], 0, 0);
        d = d.rotate(angle);
        return { kind: 'profile', drawing: d, plane, span };
      }
      case 'scale': {
        const factor = getNumberArg(args, ['factor', 's', 'scale'], 0, 1);
        d = d.scale(factor);
        return { kind: 'profile', drawing: d, plane, span };
      }
      case 'union':
      case 'fuse': {
        const other = getNamedOrPositional(args, ['other'], 0);
        if (!isProfile(other)) throw new Error('2D union() requires another 2D profile');
        d = d.fuse(other.drawing.clone());
        return { kind: 'profile', drawing: d, plane, span };
      }
      case 'cut':
      case 'subtract': {
        const other = getNamedOrPositional(args, ['other'], 0);
        if (!isProfile(other)) throw new Error('2D cut() requires another 2D profile');
        d = d.cut(other.drawing.clone());
        return { kind: 'profile', drawing: d, plane, span };
      }
      case 'intersect': {
        const other = getNamedOrPositional(args, ['other'], 0);
        if (!isProfile(other)) throw new Error('2D intersect() requires another 2D profile');
        d = d.intersect(other.drawing.clone());
        return { kind: 'profile', drawing: d, plane, span };
      }
      case 'fillet': {
        const r = getNumberArg(args, ['r', 'radius'], 0);
        d = d.fillet(r);
        return { kind: 'profile', drawing: d, plane, span };
      }
      case 'chamfer': {
        const dist = getNumberArg(args, ['d', 'distance', 'r'], 0);
        d = d.chamfer(dist);
        return { kind: 'profile', drawing: d, plane, span };
      }
      case 'offset': {
        const dist = getNumberArg(args, ['d', 'distance', 'r'], 0);
        d = d.offset(dist);
        return { kind: 'profile', drawing: d, plane, span };
      }
      default:
        throw new Error(`Operation "${name}" is not supported on a 2D profile (try extrude() or revolve() first)`);
    }
  }

  // -------------------------------------------------------------------------
  // 2D -> 3D Operations
  // -------------------------------------------------------------------------

  private opExtrude(profile: ProfileValue, args: EvaluatedArgs, span: Span): SolidValue {
    const h = getNumberArg(args, ['h', 'height', 'distance', 'd'], 0);
    if (Math.abs(h) < 1e-6) throw new Error('Extrude height must be non-zero');
    const taper = getOptionalNumberArg(args, ['taper', 'draft'], 1);
    const center = getBoolArg(args, ['center'], -1, false);
    const pocket = getBoolArg(args, ['pocket'], -1, false);

    const planeSpec = this.extractPlaneSpecFromArgs(args, profile.plane);
    const { plane, normal } = buildSketchPlane(planeSpec);

    let effectiveH = h;
    let sketchPlane = plane;
    if (pocket) {
      // Shift start slightly outward along +normal and extrude inward along -normal
      // so boolean pocket cuts never suffer coplanar face z-fighting
      const clearance = 0.05;
      const depth = Math.abs(h);
      sketchPlane = plane.clone().translate(
        normal[0] * clearance,
        normal[1] * clearance,
        normal[2] * clearance
      );
      effectiveH = -(depth + clearance);
    }

    let shape: Shape3D;
    try {
      const sketch = profile.drawing.clone().sketchOnPlane(sketchPlane) as
        | Sketch
        | CompoundSketch
        | Sketches;

      if (taper !== undefined && Math.abs(taper) > 1e-6) {
        const bb2d = profile.drawing.boundingBox;
        const halfSpan = Math.max(bb2d.width, bb2d.height, 1) * 0.5;
        const delta = Math.abs(effectiveH) * Math.tan(taper * DEG2RAD);
        const endFactor = Math.max(0.05, 1 - delta / halfSpan);
        shape = sketch.extrude(effectiveH, {
          extrusionProfile: { profile: 'linear', endFactor },
        }) as Shape3D;
      } else {
        shape = sketch.extrude(effectiveH) as Shape3D;
      }
    } finally {
      if (sketchPlane !== plane) sketchPlane.delete();
      plane.delete();
    }

    if (center && !pocket) {
      shape = shape.translate(
        -normal[0] * (effectiveH / 2),
        -normal[1] * (effectiveH / 2),
        -normal[2] * (effectiveH / 2)
      );
    }
    this.track(shape);
    return { kind: 'solid', shape, color: '', opacity: 1, span };
  }

  private opRevolve(profile: ProfileValue, args: EvaluatedArgs, span: Span): SolidValue {
    const angle = getNumberArg(args, ['angle', 'a'], 0, 360);
    if (angle <= 0 || angle > 360) {
      throw new Error('Revolve angle must be in (0, 360] degrees');
    }

    let axisDir: [number, number, number] = [0, 0, 1];
    const rawAxis = args.named.get('axis');
    if (rawAxis !== undefined) {
      const vec = asVec3(rawAxis);
      if (vec && Math.hypot(vec[0], vec[1], vec[2]) > 1e-9) {
        axisDir = normalizeVec3(vec);
      } else {
        const axisStr = asKeywordOrString(rawAxis)?.toUpperCase();
        if (axisStr === 'X') axisDir = [1, 0, 0];
        else if (axisStr === 'Y') axisDir = [0, 1, 0];
        else if (axisStr === 'Z') axisDir = [0, 0, 1];
        else {
          throw new Error(
            `revolve(): unsupported axis "${String(axisStr ?? rawAxis)}". Expected X, Y, Z, or [dx, dy, dz]`
          );
        }
      }
    }

    const planeSpec = this.extractPlaneSpecFromArgs(args, profile.plane);
    let axisOrigin: [number, number, number] = [0, 0, 0];
    let sketched: Sketch | CompoundSketch | Sketches;
    if (planeSpec) {
      const { plane } = buildSketchPlane(planeSpec);
      try {
        const orig = plane.origin;
        axisOrigin = orig.toTuple();
        orig.delete();
        sketched = profile.drawing.clone().sketchOnPlane(plane) as
          | Sketch
          | CompoundSketch
          | Sketches;
      } finally {
        plane.delete();
      }
    } else {
      sketched = profile.drawing.clone().sketchOnPlane('XZ') as
        | Sketch
        | CompoundSketch
        | Sketches;
    }

    const revolveSingle = (sk: Sketch | CompoundSketch): Shape3D => {
      const face = sk.face();
      try {
        return revolution(face, axisOrigin, axisDir, angle);
      } finally {
        face.delete();
      }
    };

    let shape: Shape3D;
    try {
      if (sketched instanceof Sketches) {
        const subSolids = sketched.sketches.map((sub) => revolveSingle(sub));
        if (subSolids.length === 0) {
          throw new Error('revolve(): empty 2D profile');
        }
        if (subSolids.length === 1) {
          shape = subSolids[0];
        } else {
          for (const s of subSolids) this.track(s);
          shape = makeCompound(subSolids.map((s) => s.clone())) as Shape3D;
        }
      } else {
        shape = revolveSingle(sketched);
      }
    } finally {
      try {
        if (sketched instanceof Sketches) {
          for (const sub of sketched.sketches) {
            try {
              sub.delete();
            } catch {
              // ignore
            }
          }
        } else {
          sketched.delete();
        }
      } catch {
        // ignore
      }
    }

    this.track(shape);
    return { kind: 'solid', shape, color: '', opacity: 1, span };
  }

  private opLoft(profile: ProfileValue, args: EvaluatedArgs, span: Span): SolidValue {
    const hasNamedOther = args.named.has('other') || args.named.has('profile') || args.named.has('to');
    const rawOther = getNamedOrPositional(args, ['other', 'profile', 'to'], 0);
    const otherProfiles: ProfileValue[] = [];
    if (isProfile(rawOther)) {
      otherProfiles.push(rawOther);
    } else if (Array.isArray(rawOther)) {
      for (const item of rawOther) {
        if (isProfile(item)) otherProfiles.push(item);
      }
    }
    if (otherProfiles.length === 0) {
      throw new Error('loft() requires another 2D profile (e.g. rect(40mm, 40mm) |> loft(circle(d: 24mm), h: 35mm))');
    }

    const hPos = hasNamedOther ? 0 : 1;
    const height = getOptionalNumberArg(args, ['h', 'height', 'distance', 'd'], hPos);
    const ruled = getBoolArg(args, ['ruled'], -1, false);

    const basePlaneSpec = this.extractPlaneSpecFromArgs(args, profile.plane);
    const { plane: basePlane, normal } = buildSketchPlane(basePlaneSpec);

    const baseOrigin = basePlane.origin.toTuple();
    const baseXDir = basePlane.xDir.toTuple();

    const sketches: Sketch[] = [];
    try {
      const firstSketch = profile.drawing.clone().sketchOnPlane(basePlane);
      if (!(firstSketch instanceof Sketch)) {
        throw new Error('loft() currently requires single closed 2D profiles');
      }
      sketches.push(firstSketch);

      for (let i = 0; i < otherProfiles.length; i++) {
        const other = otherProfiles[i];
        let targetPlane: Plane;
        if (other.plane && height === undefined) {
          targetPlane = buildSketchPlane(other.plane).plane;
        } else {
          if (height === undefined || Math.abs(height) < 1e-6) {
            throw new Error('loft() requires a non-zero height "h" (or an explicit plane on the target profile)');
          }
          const frac = (i + 1) / otherProfiles.length;
          const dist = height * frac;
          const offsetOrigin: [number, number, number] = [
            baseOrigin[0] + normal[0] * dist,
            baseOrigin[1] + normal[1] * dist,
            baseOrigin[2] + normal[2] * dist,
          ];
          targetPlane = new Plane(offsetOrigin, baseXDir, normal);
        }

        try {
          const sk = other.drawing.clone().sketchOnPlane(targetPlane);
          if (!(sk instanceof Sketch)) {
            throw new Error('loft() currently requires single closed 2D profiles');
          }
          sketches.push(sk);
        } finally {
          targetPlane.delete();
        }
      }

      const [first, ...rest] = sketches;
      const shape = first.loftWith(rest.length === 1 ? rest[0] : rest, { ruled });
      // loftWith deletes all participating sketches
      sketches.length = 0;
      this.track(shape);
      return { kind: 'solid', shape, color: '', opacity: 1, span };
    } finally {
      basePlane.delete();
      for (const sk of sketches) {
        try {
          sk.delete();
        } catch {
          // ignore
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 3D Primitives
  // -------------------------------------------------------------------------

  private makeBoxSolid(args: EvaluatedArgs, span: Span): SolidValue {
    const w = getNumberArg(args, ['w', 'width', 'x'], 0);
    const d = getNumberArg(args, ['d', 'depth', 'y'], 1, w);
    const h = getNumberArg(args, ['h', 'height', 'z'], 2, w);
    const center = getBoolArg(args, ['center'], 3, false);

    if (w <= 0 || d <= 0 || h <= 0) {
      throw new Error('Box dimensions must be positive');
    }

    let shape: Shape3D = makeBaseBox(w, d, h);
    if (center) {
      shape = shape.translate(0, 0, -h / 2);
    }
    this.track(shape);
    return { kind: 'solid', shape, color: '', opacity: 1, span };
  }

  private makeCylinderSolid(args: EvaluatedArgs, span: Span): SolidValue {
    const hasNamedRadiusOrDiam =
      args.named.has('r') ||
      args.named.has('radius') ||
      args.named.has('d') ||
      args.named.has('diameter');
    const r = resolveRadiusFromArgs(args, ['r', 'radius'], ['d', 'diameter'], 0);
    const hPos = hasNamedRadiusOrDiam ? 0 : 1;
    const h = getNumberArg(args, ['h', 'height'], hPos);
    const center = getBoolArg(args, ['center'], hPos + 1, false);

    if (r <= 0 || h <= 0) {
      throw new Error('Cylinder radius/diameter and height must be positive');
    }

    let shape: Shape3D = makeCylinder(r, h);
    if (center) {
      shape = shape.translate(0, 0, -h / 2);
    }
    this.track(shape);
    return { kind: 'solid', shape, color: '', opacity: 1, span };
  }

  private makeSphereSolid(args: EvaluatedArgs, span: Span): SolidValue {
    const r = resolveRadiusFromArgs(args, ['r', 'radius'], ['d', 'diameter'], 0);
    const center = getBoolArg(args, ['center'], 1, true);

    if (r <= 0) {
      throw new Error('Sphere radius/diameter must be positive');
    }

    let shape: Shape3D = makeSphere(r);
    if (!center) {
      shape = shape.translate(0, 0, r);
    }
    this.track(shape);
    return { kind: 'solid', shape, color: '', opacity: 1, span };
  }

  private makeConeSolid(args: EvaluatedArgs, span: Span): SolidValue {
    const hasNamedR1 =
      args.named.has('r1') ||
      args.named.has('radius1') ||
      args.named.has('bottom_r') ||
      args.named.has('d1') ||
      args.named.has('diameter1') ||
      args.named.has('bottom_d');
    const hasNamedR2 =
      args.named.has('r2') ||
      args.named.has('radius2') ||
      args.named.has('top_r') ||
      args.named.has('d2') ||
      args.named.has('diameter2') ||
      args.named.has('top_d');

    let r1: number;
    let r2: number;
    let h: number;

    if (!hasNamedR1 && !hasNamedR2 && args.positional.length === 2 && !args.named.has('h') && !args.named.has('height')) {
      // cone(r1, h) -> pointed cone with r2 = 0
      r1 = getNumberArg(args, ['r1'], 0);
      r2 = 0;
      h = getNumberArg(args, ['h'], 1);
    } else {
      r1 = resolveRadiusFromArgs(
        args,
        ['r1', 'radius1', 'bottom_r', 'r'],
        ['d1', 'diameter1', 'bottom_d', 'd'],
        0
      );
      const r2Pos = hasNamedR1 ? 0 : 1;
      r2 = resolveRadiusFromArgs(
        args,
        ['r2', 'radius2', 'top_r'],
        ['d2', 'diameter2', 'top_d'],
        r2Pos,
        0
      );
      const hPos = (hasNamedR1 ? 0 : 1) + (hasNamedR2 ? 0 : 1);
      h = getNumberArg(args, ['h', 'height'], hPos);
    }

    const center = getBoolArg(args, ['center'], -1, false);
    if (h <= 0) throw new Error('Cone height must be positive');
    if (r1 < 0 || r2 < 0 || (r1 <= 1e-6 && r2 <= 1e-6)) {
      throw new Error('Cone must have at least one positive radius');
    }

    let profileDrawing: Drawing;
    if (r2 <= 1e-6) {
      profileDrawing = draw([0, 0]).lineTo([r1, 0]).lineTo([0, h]).close();
    } else if (r1 <= 1e-6) {
      profileDrawing = draw([0, 0]).lineTo([r2, h]).lineTo([0, h]).close();
    } else {
      profileDrawing = draw([0, 0]).lineTo([r1, 0]).lineTo([r2, h]).lineTo([0, h]).close();
    }

    const sketch = profileDrawing.sketchOnPlane('XZ') as Sketch;
    let shape: Shape3D = sketch.revolve([0, 0, 1]);
    if (center) {
      shape = shape.translate(0, 0, -h / 2);
    }
    this.track(shape);
    return { kind: 'solid', shape, color: '', opacity: 1, span };
  }

  // -------------------------------------------------------------------------
  // Standard Mechanical Engineering Hardware Library Builtins
  // -------------------------------------------------------------------------

  private makeSpurGearSolid(args: EvaluatedArgs, span: Span): SolidValue {
    const teeth = getNumberArg(args, ['teeth', 'z', 'n'], 0, 20);
    const mod = getNumberArg(args, ['module', 'm', 'mod'], 1, 2);
    const thickness = getNumberArg(args, ['thickness', 'h', 'height', 'width', 't'], 2, 8);
    const boreD =
      args.named.has('bore_r')
        ? 2 * getNumberArg(args, ['bore_r'], -1)
        : getNumberArg(args, ['bore_d', 'bore', 'shaft_d', 'hole_d'], 3, 6);
    const pressureAngle = getNumberArg(args, ['pressure_angle', 'pa', 'alpha'], 4, 20);

    const shape = makeSpurGear({
      teeth,
      module: mod,
      thickness,
      boreD,
      pressureAngle,
    });
    this.track(shape);
    return { kind: 'solid', shape, color: '', opacity: 1, span };
  }

  private makeHexBoltSolid(args: EvaluatedArgs, span: Span): SolidValue {
    const hasNamedSize = args.named.has('size') || args.named.has('metric');
    const rawSize = getNamedOrPositional(args, ['size', 'metric'], 0);
    let size = 'M5';
    if (rawSize !== undefined) {
      const s = asKeywordOrString(rawSize);
      if (!s) {
        throw new Error('hex_bolt() expects a metric size string such as "M5" or "M6"');
      }
      size = s;
    }

    const lenPos = hasNamedSize ? 0 : 1;
    const length = getNumberArg(args, ['length', 'l', 'h', 'shank'], lenPos, 20);
    const shankUp = getBoolArg(args, ['shank_up', 'up', 'flip'], -1, false);

    const shape = makeHexBolt({ size, length, shankUp });
    this.track(shape);
    return { kind: 'solid', shape, color: '', opacity: 1, span };
  }

  private makeHexNutSolid(args: EvaluatedArgs, span: Span): SolidValue {
    const hasNamedSize = args.named.has('size') || args.named.has('metric');
    const rawSize = getNamedOrPositional(args, ['size', 'metric'], 0);
    let size = 'M5';
    if (rawSize !== undefined) {
      const s = asKeywordOrString(rawSize);
      if (!s) {
        throw new Error('hex_nut() expects a metric size string such as "M5" or "M6"');
      }
      size = s;
    }

    const thickPos = hasNamedSize ? 0 : 1;
    const thickness = getOptionalNumberArg(args, ['thickness', 't', 'h', 'height'], thickPos);

    const shape = makeHexNut({ size, thickness });
    this.track(shape);
    return { kind: 'solid', shape, color: '', opacity: 1, span };
  }

  private makeBearingSolid(args: EvaluatedArgs, span: Span): SolidValue {
    const namedCode =
      args.named.get('code') ??
      args.named.get('size') ??
      args.named.get('type') ??
      args.named.get('model');

    let code: string | undefined;
    let dimPosOffset = 0;

    if (namedCode !== undefined) {
      const c = asKeywordOrString(namedCode) ?? (typeof namedCode === 'number' ? String(namedCode) : undefined);
      if (!c) {
        throw new Error('bearing() code must be a bearing designation string such as "608" or "MR105"');
      }
      code = c;
    } else if (args.positional.length > 0) {
      const first = args.positional[0];
      const firstStr = asKeywordOrString(first);
      if (firstStr !== undefined) {
        code = firstStr;
        dimPosOffset = 1;
      } else if (
        typeof first === 'number' &&
        args.positional.length === 1 &&
        !args.named.has('od') &&
        !args.named.has('id') &&
        !args.named.has('width') &&
        Object.prototype.hasOwnProperty.call(BEARING_SPECS, String(first))
      ) {
        code = String(first);
        dimPosOffset = 1;
      }
    }

    const od = getOptionalNumberArg(args, ['od', 'outer_d', 'outer_diameter'], dimPosOffset);
    const id = getOptionalNumberArg(args, ['id', 'inner_d', 'inner_diameter', 'bore_d'], dimPosOffset + 1);
    const width = getOptionalNumberArg(args, ['width', 'w', 'h', 'height', 'thickness', 't'], dimPosOffset + 2);

    const shape = makeBearing({ code, od, id, width });
    this.track(shape);
    return { kind: 'solid', shape, color: '', opacity: 1, span };
  }

  private makeNemaMountHolesSolid(args: EvaluatedArgs, span: Span): SolidValue {
    const hasNamedSize =
      args.named.has('size') ||
      args.named.has('type') ||
      args.named.has('frame') ||
      args.named.has('motor');
    const rawSize = getNamedOrPositional(args, ['size', 'type', 'frame', 'motor'], 0);
    let size = 'NEMA17';
    if (rawSize !== undefined) {
      const s = asKeywordOrString(rawSize);
      if (!s) {
        throw new Error('nema_mount_holes() expects a motor size string such as "NEMA14", "NEMA17", or "NEMA23"');
      }
      size = s;
    }

    const depthPos = hasNamedSize ? 0 : 1;
    const depth = getNumberArg(args, ['depth', 'h', 'height', 'thickness', 'd'], depthPos, 12);

    const shape = makeNemaMountHoles({ size, depth });
    this.track(shape);
    return { kind: 'solid', shape, color: '', opacity: 1, span };
  }

  private makeTubeSolid(args: EvaluatedArgs, span: Span): SolidValue {
    const od =
      args.named.has('or') || args.named.has('outer_r')
        ? 2 * getNumberArg(args, ['or', 'outer_r'], -1)
        : getNumberArg(args, ['od', 'outer_d', 'outer_diameter', 'd_out'], 0);
    const id =
      args.named.has('ir') || args.named.has('inner_r')
        ? 2 * getNumberArg(args, ['ir', 'inner_r'], -1)
        : getNumberArg(args, ['id', 'inner_d', 'inner_diameter', 'd_in', 'bore_d'], 1);
    const h = getNumberArg(args, ['h', 'height', 'length', 'l', 'thickness', 't'], 2);
    const center = getBoolArg(args, ['center'], 3, false);

    const shape = makeTube({ od, id, h, center });
    this.track(shape);
    return { kind: 'solid', shape, color: '', opacity: 1, span };
  }

  private makeRibSolid(args: EvaluatedArgs, span: Span): SolidValue {
    const length = getNumberArg(args, ['length', 'l', 'w', 'width', 'x'], 0);
    const height = getNumberArg(args, ['height', 'h', 'z'], 1);
    const thickness = getNumberArg(args, ['thickness', 't', 'd', 'depth', 'y'], 2);

    const shape = makeRib({ length, height, thickness });
    this.track(shape);
    return { kind: 'solid', shape, color: '', opacity: 1, span };
  }

  private opSweep(profile: ProfileValue, args: EvaluatedArgs, span: Span): SolidValue {
    const hasNamedPath =
      args.named.has('path') || args.named.has('points') || args.named.has('pts');
    const rawPath = getNamedOrPositional(args, ['path', 'points', 'pts'], 0);
    if (!Array.isArray(rawPath) || rawPath.length < 2) {
      throw new Error(
        'sweep() expects a path array of at least 2 3D [x, y, z] points, e.g. sweep(path: [[0,0,0], [0,0,25mm], [30mm,0,25mm]])'
      );
    }

    const pts: [number, number, number][] = [];
    for (let i = 0; i < rawPath.length; i++) {
      const p = asVec3(rawPath[i]);
      if (!p) {
        throw new Error(`sweep(): path point at index ${i} must be a 3D [x, y, z] numeric triple`);
      }
      pts.push(p);
    }

    const bendPos = hasNamedPath ? 0 : 1;
    const bendRadius = getNumberArg(
      args,
      ['bend_r', 'bend_radius', 'corner_r', 'fillet_r', 'r', 'radius'],
      bendPos,
      0
    );

    const rawTrans = asKeywordOrString(
      args.named.get('transition') ?? args.named.get('corner') ?? args.named.get('mode')
    )?.toLowerCase();
    let transition: 'round' | 'right' | 'transformed' | undefined;
    if (rawTrans !== undefined) {
      if (rawTrans === 'round' || rawTrans === 'right' || rawTrans === 'transformed') {
        transition = rawTrans;
      } else {
        throw new Error(
          `sweep(): unsupported transition "${rawTrans}". Expected "round", "right", or "transformed"`
        );
      }
    }

    const shape = makeSweep(profile.drawing, pts, { bendRadius, transition });
    this.track(shape);
    return { kind: 'solid', shape, color: '', opacity: 1, span };
  }

  // -------------------------------------------------------------------------
  // Pro B-Rep & Sheet-Metal Kernel Builtins
  // -------------------------------------------------------------------------

  private makeText3DSolid(args: EvaluatedArgs, span: Span): SolidValue {
    const hasNamedText =
      args.named.has('text') ||
      args.named.has('label') ||
      args.named.has('str') ||
      args.named.has('s');
    const rawText = getNamedOrPositional(args, ['text', 'label', 'str', 's'], 0);
    if (typeof rawText !== 'string') {
      throw new Error('text_3d() expects a text string as its first argument, e.g. text_3d("FORMA")');
    }

    const p0 = hasNamedText ? 0 : 1;
    const size = getNumberArg(args, ['size', 'height', 'h', 'font_size'], p0, 10);
    const hasNamedSize =
      args.named.has('size') ||
      args.named.has('height') ||
      args.named.has('h') ||
      args.named.has('font_size');
    const p1 = p0 + (hasNamedSize ? 0 : 1);
    const depth = getNumberArg(args, ['depth', 'd', 'thickness', 'extrude', 'z'], p1, 2);
    const hasNamedDepth =
      args.named.has('depth') ||
      args.named.has('d') ||
      args.named.has('thickness') ||
      args.named.has('extrude') ||
      args.named.has('z');
    const p2 = p1 + (hasNamedDepth ? 0 : 1);
    const spacing = getOptionalNumberArg(args, ['spacing', 'gap', 'tracking'], p2);
    const hasNamedSpacing =
      args.named.has('spacing') || args.named.has('gap') || args.named.has('tracking');
    const p3 = p2 + (hasNamedSpacing ? 0 : 1);
    const stroke = getOptionalNumberArg(
      args,
      ['stroke', 'stroke_w', 'weight', 'line_w', 'width'],
      p3
    );

    const shape = makeText3D({ text: rawText, size, depth, spacing, stroke });
    this.track(shape);
    return { kind: 'solid', shape, color: '', opacity: 1, span };
  }

  private makeHelixSolid(args: EvaluatedArgs, span: Span): SolidValue {
    const hasNamedRadius =
      args.named.has('radius') ||
      args.named.has('r') ||
      args.named.has('d') ||
      args.named.has('diameter');
    const radius = resolveRadiusFromArgs(args, ['radius', 'r'], ['d', 'diameter'], 0, 10);
    const p1 = hasNamedRadius ? 0 : 1;
    const pitch = getNumberArg(args, ['pitch', 'p'], p1, 5);
    const hasNamedPitch = args.named.has('pitch') || args.named.has('p');
    const p2 = p1 + (hasNamedPitch ? 0 : 1);
    const turns = getNumberArg(args, ['turns', 'n', 'coils', 'revolutions'], p2, 3);
    const hasNamedTurns =
      args.named.has('turns') ||
      args.named.has('n') ||
      args.named.has('coils') ||
      args.named.has('revolutions');
    const p3 = p2 + (hasNamedTurns ? 0 : 1);
    const wireD = args.named.has('wire_r')
      ? 2 * getNumberArg(args, ['wire_r'], -1)
      : getNumberArg(args, ['wire_d', 'wire_diameter', 'd_wire', 'thickness'], p3, 2);
    const leftHand = getBoolArg(args, ['left_hand', 'lefthand', 'lh'], -1, false);

    const shape = makeHelix({ radius, pitch, turns, wireD, leftHand });
    this.track(shape);
    return { kind: 'solid', shape, color: '', opacity: 1, span };
  }

  private makeThreadSolid(args: EvaluatedArgs, span: Span): SolidValue {
    const hasNamedD =
      args.named.has('d') ||
      args.named.has('diameter') ||
      args.named.has('major_d') ||
      args.named.has('od') ||
      args.named.has('r') ||
      args.named.has('radius');
    const d =
      args.named.has('r') || args.named.has('radius')
        ? 2 * getNumberArg(args, ['r', 'radius'], -1)
        : getNumberArg(args, ['d', 'diameter', 'major_d', 'od'], 0, 10);
    const p1 = hasNamedD ? 0 : 1;
    const pitch = getNumberArg(args, ['pitch', 'p'], p1, 1.5);
    const hasNamedPitch = args.named.has('pitch') || args.named.has('p');
    const p2 = p1 + (hasNamedPitch ? 0 : 1);
    const length = getNumberArg(args, ['length', 'l', 'h', 'height'], p2, 12);
    const hasNamedLength =
      args.named.has('length') ||
      args.named.has('l') ||
      args.named.has('h') ||
      args.named.has('height');
    const p3 = p2 + (hasNamedLength ? 0 : 1);
    const internal = getBoolArg(args, ['internal', 'female', 'nut'], p3, false);
    const leftHand = getBoolArg(args, ['left_hand', 'lefthand', 'lh'], -1, false);

    const shape = makeThread({ d, pitch, length, internal, leftHand });
    this.track(shape);
    return { kind: 'solid', shape, color: '', opacity: 1, span };
  }

  private makeSheetMetalSolid(args: EvaluatedArgs, span: Span): SolidValue {
    const hasNamedT =
      args.named.has('thickness') || args.named.has('t') || args.named.has('gauge');
    const thickness = getNumberArg(args, ['thickness', 't', 'gauge'], 0, 1.5);
    const p1 = hasNamedT ? 0 : 1;

    const hasNamedW =
      args.named.has('base_w') || args.named.has('w') || args.named.has('width');
    const baseW = getNumberArg(args, ['base_w', 'w', 'width'], p1, 60);
    const p2 = p1 + (hasNamedW ? 0 : 1);

    const hasNamedD =
      args.named.has('base_d') ||
      args.named.has('d') ||
      args.named.has('depth') ||
      args.named.has('length') ||
      args.named.has('l');
    const baseD = getNumberArg(args, ['base_d', 'd', 'depth', 'length', 'l'], p2, 40);
    const p3 = p2 + (hasNamedD ? 0 : 1);

    const hasNamedH =
      args.named.has('flange_h') ||
      args.named.has('h') ||
      args.named.has('height') ||
      args.named.has('flange');
    const flangeH = getNumberArg(args, ['flange_h', 'h', 'height', 'flange'], p3, 15);
    const p4 = p3 + (hasNamedH ? 0 : 1);

    const hasNamedR =
      args.named.has('bend_r') ||
      args.named.has('r') ||
      args.named.has('radius') ||
      args.named.has('inner_r');
    let bendR: number | undefined;
    let p5 = p4;
    if (hasNamedR) {
      bendR = getOptionalNumberArg(args, ['bend_r', 'r', 'radius', 'inner_r'], -1);
    } else if (p4 < args.positional.length && typeof args.positional[p4] === 'number') {
      bendR = args.positional[p4] as number;
      p5 = p4 + 1;
    }

    const rawSides = getNamedOrPositional(
      args,
      ['sides', 'type', 'profile', 'style', 'shape'],
      p5
    );
    const sides = rawSides !== undefined ? (asKeywordOrString(rawSides) ?? 'U') : 'U';

    const shape = makeSheetMetal({ thickness, baseW, baseD, flangeH, bendR, sides });
    this.track(shape);
    return { kind: 'solid', shape, color: '', opacity: 1, span };
  }

  private makeSnapHookSolid(args: EvaluatedArgs, span: Span): SolidValue {
    const hasNamedWidth = args.named.has('width') || args.named.has('w');
    const width = getNumberArg(args, ['width', 'w'], 0, 8);
    const p1 = hasNamedWidth ? 0 : 1;

    const hasNamedLength =
      args.named.has('length') ||
      args.named.has('l') ||
      args.named.has('h') ||
      args.named.has('height');
    const length = getNumberArg(args, ['length', 'l', 'h', 'height'], p1, 18);
    const p2 = p1 + (hasNamedLength ? 0 : 1);

    const hasNamedThick =
      args.named.has('thickness') || args.named.has('t') || args.named.has('beam_t');
    const thickness = getNumberArg(args, ['thickness', 't', 'beam_t'], p2, 2.2);
    const p3 = p2 + (hasNamedThick ? 0 : 1);

    const hasNamedHookD =
      args.named.has('hook_depth') ||
      args.named.has('depth') ||
      args.named.has('barb') ||
      args.named.has('undercut') ||
      args.named.has('d');
    const hookDepth = getNumberArg(
      args,
      ['hook_depth', 'depth', 'barb', 'undercut', 'd'],
      p3,
      2.0
    );
    const p4 = p3 + (hasNamedHookD ? 0 : 1);

    const hasNamedHookH =
      args.named.has('hook_height') ||
      args.named.has('barb_h') ||
      args.named.has('ramp_h') ||
      args.named.has('lead_h');
    const hookHeight = getNumberArg(
      args,
      ['hook_height', 'barb_h', 'ramp_h', 'lead_h'],
      p4,
      4.0
    );
    const p5 = p4 + (hasNamedHookH ? 0 : 1);

    const baseH = getNumberArg(args, ['base_h', 'base_height', 'base'], p5, 2.0);

    const shape = makeSnapHook({ width, length, thickness, hookDepth, hookHeight, baseH });
    this.track(shape);
    return { kind: 'solid', shape, color: '', opacity: 1, span };
  }

  private makeEnclosureLipSolid(args: EvaluatedArgs, span: Span): SolidValue {
    const hasNamedW = args.named.has('w') || args.named.has('width');
    const w = getNumberArg(args, ['w', 'width'], 0, 80);
    const p1 = hasNamedW ? 0 : 1;

    const hasNamedD =
      args.named.has('d') ||
      args.named.has('depth') ||
      args.named.has('length') ||
      args.named.has('l');
    const d = getNumberArg(args, ['d', 'depth', 'length', 'l'], p1, 50);
    const p2 = p1 + (hasNamedD ? 0 : 1);

    const hasNamedWall =
      args.named.has('wall') || args.named.has('thickness') || args.named.has('t');
    const wall = getNumberArg(args, ['wall', 'thickness', 't'], p2, 2.5);
    const p3 = p2 + (hasNamedWall ? 0 : 1);

    const hasNamedLipH =
      args.named.has('lip_h') ||
      args.named.has('h') ||
      args.named.has('height') ||
      args.named.has('lip_height');
    const lipH = getNumberArg(args, ['lip_h', 'h', 'height', 'lip_height'], p3, 3.0);
    const p4 = p3 + (hasNamedLipH ? 0 : 1);

    const hasNamedCornerR =
      args.named.has('corner_r') ||
      args.named.has('r') ||
      args.named.has('radius') ||
      args.named.has('fillet_r');
    const cornerR = getNumberArg(args, ['corner_r', 'r', 'radius', 'fillet_r'], p4, 5);
    const p5 = p4 + (hasNamedCornerR ? 0 : 1);

    const hasNamedClearance =
      args.named.has('clearance') ||
      args.named.has('tol') ||
      args.named.has('tolerance') ||
      args.named.has('gap');
    const clearance = getNumberArg(args, ['clearance', 'tol', 'tolerance', 'gap'], p5, 0.2);
    const p6 = p5 + (hasNamedClearance ? 0 : 1);

    const groove = getBoolArg(args, ['groove', 'female', 'lid', 'outer'], p6, false);

    const shape = makeEnclosureLip({ w, d, wall, lipH, cornerR, clearance, groove });
    this.track(shape);
    return { kind: 'solid', shape, color: '', opacity: 1, span };
  }

  // -------------------------------------------------------------------------
  // 3D B-Rep Pipeable Operations
  // -------------------------------------------------------------------------

  private cloneWithMeta(subject: SolidValue, newShape: Shape3D): SolidValue {
    this.track(newShape);
    return {
      kind: 'solid',
      shape: newShape,
      color: subject.color,
      opacity: subject.opacity,
      ...(subject.material !== undefined ? { material: subject.material } : {}),
      span: subject.span,
    };
  }

  private opTranslate(subject: SolidValue, args: EvaluatedArgs): SolidValue {
    const x = getNumberArg(args, ['x'], 0, 0);
    const y = getNumberArg(args, ['y'], 1, 0);
    const z = getNumberArg(args, ['z'], 2, 0);
    if (x === 0 && y === 0 && z === 0) return subject;
    const moved = subject.shape.clone().translate(x, y, z);
    return this.cloneWithMeta(subject, moved);
  }

  private opRotate(subject: SolidValue, args: EvaluatedArgs): SolidValue {
    const hasNamedAxis = args.named.has('x') || args.named.has('y') || args.named.has('z');
    let rx = 0;
    let ry = 0;
    let rz = 0;

    if (args.named.has('angle') || args.named.has('a')) {
      const ang = getNumberArg(args, ['angle', 'a'], 0, 0);
      const axisStr = (asKeywordOrString(args.named.get('axis')) ?? 'Z').toUpperCase();
      if (axisStr === 'X') rx = ang;
      else if (axisStr === 'Y') ry = ang;
      else rz = ang;
    } else if (hasNamedAxis) {
      rx = getNumberArg(args, ['x'], -1, 0);
      ry = getNumberArg(args, ['y'], -1, 0);
      rz = getNumberArg(args, ['z'], -1, 0);
    } else if (args.positional.length === 1) {
      // Single positional angle rotates around Z axis
      rz = getNumberArg(args, ['z'], 0, 0);
    } else {
      rx = getNumberArg(args, ['x'], 0, 0);
      ry = getNumberArg(args, ['y'], 1, 0);
      rz = getNumberArg(args, ['z'], 2, 0);
    }

    if (rx === 0 && ry === 0 && rz === 0) return subject;
    let cur = subject.shape.clone();
    if (rx !== 0) cur = cur.rotate(rx, [0, 0, 0], [1, 0, 0]);
    if (ry !== 0) cur = cur.rotate(ry, [0, 0, 0], [0, 1, 0]);
    if (rz !== 0) cur = cur.rotate(rz, [0, 0, 0], [0, 0, 1]);
    return this.cloneWithMeta(subject, cur);
  }

  private opMirror(subject: SolidValue, args: EvaluatedArgs): SolidValue {
    const rawPlane = getNamedOrPositional(args, ['plane', 'p'], 0);
    const planeName = (asKeywordOrString(rawPlane) ?? 'YZ').toUpperCase();
    const validPlanes: Record<string, PlaneName> = {
      XY: 'XY',
      XZ: 'XZ',
      YZ: 'YZ',
      YX: 'YX',
      ZX: 'ZX',
      ZY: 'ZY',
    };
    const plane = validPlanes[planeName];
    if (!plane) {
      throw new Error(`Invalid mirror plane "${planeName}". Expected XY, XZ, or YZ.`);
    }
    const mirrored = subject.shape.clone().mirror(plane);
    return this.cloneWithMeta(subject, mirrored);
  }

  private opScale(subject: SolidValue, args: EvaluatedArgs): SolidValue {
    const factor = getNumberArg(args, ['factor', 's', 'scale'], 0);
    if (factor <= 0) throw new Error('Scale factor must be positive');
    const scaled = subject.shape.clone().scale(factor);
    return this.cloneWithMeta(subject, scaled);
  }

  private combineSolids(solids: SolidValue[], _span?: Span): SolidValue {
    if (solids.length === 1) return solids[0];

    const bboxes = solids.map((s) => getShapeBBox(s.shape));
    let anyOverlap = false;
    outer: for (let i = 0; i < bboxes.length; i++) {
      for (let j = i + 1; j < bboxes.length; j++) {
        if (bboxesOverlap(bboxes[i], bboxes[j])) {
          anyOverlap = true;
          break outer;
        }
      }
    }

    if (!anyOverlap) {
      const comp = makeCompound(solids.map((s) => s.shape.clone())) as Shape3D;
      return this.cloneWithMeta(solids[0], comp);
    }

    let acc: Shape3D = solids[0].shape;
    for (let i = 1; i < solids.length; i++) {
      try {
        const next = this.safeBooleanOp('fuse', acc, solids[i].shape);
        this.track(next);
        acc = next;
      } catch {
        const comp = makeCompound([acc.clone(), solids[i].shape.clone()]) as Shape3D;
        this.track(comp);
        acc = comp;
      }
    }
    return {
      kind: 'solid',
      shape: acc,
      color: solids[0].color,
      opacity: solids[0].opacity,
      ...(solids[0].material !== undefined ? { material: solids[0].material } : {}),
      span: solids[0].span,
    };
  }

  private shapeHasBSplineFace(shape: Shape3D): boolean {
    const rawFaces = shape.faces;
    let found = false;
    try {
      for (const f of rawFaces) {
        if (!found) {
          const gt = String(f.geomType || '');
          if (gt === 'BSPLINE_SURFACE' || gt === 'BEZIER_SURFACE' || gt === 'OFFSET_SURFACE') {
            found = true;
          }
        }
      }
    } finally {
      for (const f of rawFaces) f.delete();
    }
    return found;
  }

  /**
   * Returns true ONLY when every face is elementary planar/cylindrical/conical
   * (zero torus/sphere/BSpline/Bezier fillet-corner blends) and face count <= 64,
   * guaranteeing ShapeUpgrade_UnifySameDomain removes coplanar seams in ~2-6ms
   * and NEVER deadlocks in OpenCASCADE WASM!
   */
  private shapeIsSafeForUnify(shape: Shape3D): boolean {
    const rawFaces = shape.faces;
    let safe = rawFaces.length > 0 && rawFaces.length <= 64;
    try {
      if (safe) {
        for (const f of rawFaces) {
          const gt = String(f.geomType || '').toUpperCase();
          if (
            gt !== 'PLANE' &&
            gt !== 'PLAN' &&
            gt !== 'CYLINDRE' &&
            gt !== 'CYLINDER' &&
            gt !== 'CONE'
          ) {
            safe = false;
            break;
          }
        }
      }
    } finally {
      for (const f of rawFaces) f.delete();
    }
    return safe;
  }

  private safeBooleanOp(op: 'fuse' | 'cut' | 'intersect', a: Shape3D, b: Shape3D): Shape3D {
    // Skip replicad's SimplifyResult (ShapeUpgrade_UnifySameDomain) when either operand
    // contains BSpline/Bezier/Offset surfaces (e.g. helical threads, coils, sweeps, lofts),
    // as OCCT SimplifyResult can deadlock in WASM on complex helical intersections!
    const skipSimplify = this.shapeHasBSplineFace(a) || this.shapeHasBSplineFace(b);
    if (!skipSimplify) {
      try {
        if (op === 'fuse') return a.fuse(b);
        if (op === 'cut') return a.cut(b);
        return a.intersect(b) as Shape3D;
      } catch {
        // Fall through to direct OCCT boolean without SimplifyResult
      }
    }

    const oc = getOC();
    const progress = new oc.Message_ProgressRange_1();
    const builder =
      op === 'fuse'
        ? new oc.BRepAlgoAPI_Fuse_3(a.wrapped, b.wrapped, progress)
        : op === 'cut'
          ? new oc.BRepAlgoAPI_Cut_3(a.wrapped, b.wrapped, progress)
          : new oc.BRepAlgoAPI_Common_3(a.wrapped, b.wrapped, progress);
    try {
      builder.Build(progress);
      return cast(builder.Shape()) as Shape3D;
    } finally {
      builder.delete();
      progress.delete();
    }
  }

  private opUnion(subject: SolidValue, args: EvaluatedArgs, span: Span): SolidValue {
    const others: SolidValue[] = [];
    if (args.named.has('other')) {
      flattenSolids(args.named.get('other'), others);
    }
    for (const p of args.positional) {
      flattenSolids(p, others);
    }
    if (others.length === 0) {
      throw new Error('union() requires at least one solid argument');
    }

    let acc: Shape3D = subject.shape;
    for (const other of others) {
      try {
        const fused = this.safeBooleanOp('fuse', acc, other.shape);
        this.track(fused);
        acc = fused;
      } catch {
        const comp = makeCompound([acc.clone(), other.shape.clone()]) as Shape3D;
        this.track(comp);
        acc = comp;
      }
    }
    return {
      kind: 'solid',
      shape: acc,
      color: subject.color,
      opacity: subject.opacity,
      ...(subject.material !== undefined ? { material: subject.material } : {}),
      span: subject.span ?? span,
    };
  }

  private opCut(subject: SolidValue, args: EvaluatedArgs, span: Span): SolidValue {
    const tools: SolidValue[] = [];
    if (args.named.has('other') || args.named.has('tool')) {
      flattenSolids(args.named.get('other') ?? args.named.get('tool'), tools);
    }
    for (const p of args.positional) {
      flattenSolids(p, tools);
    }
    if (tools.length === 0) {
      throw new Error('cut() requires at least one solid argument');
    }

    let acc: Shape3D = subject.shape;
    for (const tool of tools) {
      const result = this.safeBooleanOp('cut', acc, tool.shape);
      this.track(result);
      acc = result;
    }
    return {
      kind: 'solid',
      shape: acc,
      color: subject.color,
      opacity: subject.opacity,
      ...(subject.material !== undefined ? { material: subject.material } : {}),
      span: subject.span ?? span,
    };
  }

  private opIntersect(subject: SolidValue, args: EvaluatedArgs, span: Span): SolidValue {
    const others: SolidValue[] = [];
    if (args.named.has('other')) {
      flattenSolids(args.named.get('other'), others);
    }
    for (const p of args.positional) {
      flattenSolids(p, others);
    }
    if (others.length === 0) {
      throw new Error('intersect() requires at least one solid argument');
    }

    let acc: Shape3D = subject.shape;
    for (const other of others) {
      const result = this.safeBooleanOp('intersect', acc, other.shape);
      this.track(result);
      acc = result;
    }
    return {
      kind: 'solid',
      shape: acc,
      color: subject.color,
      opacity: subject.opacity,
      ...(subject.material !== undefined ? { material: subject.material } : {}),
      span: subject.span ?? span,
    };
  }

  // -------------------------------------------------------------------------
  // Topological & Resilient Geometric Selectors (Edges & Faces)
  // -------------------------------------------------------------------------

  private findClosestEdgeIndex(
    edgeEntries: Array<{ edge: Edge; index: number; hash: number; bbox: BBox3D }>,
    target: [number, number, number],
    edgeKinds?: Array<'sharp' | 'smooth' | 'seam'>,
    preferSharpOnly = false
  ): number {
    if (edgeEntries.length === 0) return -1;
    const dists = measurePointToEdgeDistances(
      target,
      edgeEntries.map((e) => e.edge)
    );

    const getMidDistSq = (entry: { edge: Edge; bbox: BBox3D }): number => {
      try {
        const mp = entry.edge.pointAt(0.5);
        const d = distSq3(target, [mp.x, mp.y, mp.z]);
        mp.delete();
        return d;
      } catch {
        const cx = (entry.bbox.min[0] + entry.bbox.max[0]) * 0.5;
        const cy = (entry.bbox.min[1] + entry.bbox.max[1]) * 0.5;
        const cz = (entry.bbox.min[2] + entry.bbox.max[2]) * 0.5;
        return distSq3(target, [cx, cy, cz]);
      }
    };

    const pickBest = (predicate: (idx: number) => boolean): { idx: number; dist: number } => {
      let bestIdx = -1;
      let bestDist = Infinity;
      let bestMidDistSq = Infinity;

      for (let i = 0; i < edgeEntries.length; i++) {
        if (!predicate(i)) continue;
        const d = dists[i];
        if (bestIdx === -1 || d < bestDist - 1e-4) {
          bestDist = d;
          bestIdx = i;
          bestMidDistSq = getMidDistSq(edgeEntries[i]);
        } else if (Math.abs(d - bestDist) <= 1e-4) {
          const midSq = getMidDistSq(edgeEntries[i]);
          if (midSq < bestMidDistSq) {
            bestDist = d;
            bestIdx = i;
            bestMidDistSq = midSq;
          }
        }
      }
      return { idx: bestIdx, dist: bestDist };
    };

    if (!edgeKinds || edgeKinds.length !== edgeEntries.length) {
      return pickBest(() => true).idx;
    }

    const bestSharp = pickBest((i) => edgeKinds[i] === 'sharp');
    if (bestSharp.idx >= 0) {
      if (preferSharpOnly) {
        return bestSharp.idx;
      }
      const bestNonSeam = pickBest((i) => edgeKinds[i] !== 'seam');
      // Strongly prefer sharp edges over smooth G1 edges, and never snap to hidden seam edges
      // when any sharp edge exists on the solid.
      if (
        bestNonSeam.idx === bestSharp.idx ||
        bestSharp.dist <= Math.max(bestNonSeam.dist + 5.0, 5.0)
      ) {
        return bestSharp.idx;
      }
      return bestNonSeam.idx;
    }

    const bestNonSeam = pickBest((i) => edgeKinds[i] !== 'seam');
    if (bestNonSeam.idx >= 0) return bestNonSeam.idx;
    return pickBest(() => true).idx;
  }

  private findClosestFaceIndex(
    faceEntries: Array<{
      face: Face;
      index: number;
      hash: number;
      normal: [number, number, number];
      centroid: [number, number, number];
    }>,
    target: [number, number, number],
    shape?: Shape3D
  ): number {
    if (faceEntries.length === 0) return -1;
    const dists = measurePointToFaceDistances(target, faceEntries, shape);
    let bestIdx = 0;
    let bestDist = dists[0];
    let bestCentroidDistSq = distSq3(target, faceEntries[0].centroid);

    for (let i = 1; i < faceEntries.length; i++) {
      const d = dists[i];
      const cSq = distSq3(target, faceEntries[i].centroid);
      if (d < bestDist - 1e-4 || (Math.abs(d - bestDist) <= 1e-4 && cSq < bestCentroidDistSq)) {
        bestDist = d;
        bestCentroidDistSq = cSq;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  private edgeMatchesSpatialFilter(
    entry: { edge: Edge; bbox: BBox3D },
    shapeBbox: BBox3D,
    filter: SpatialSelectorValue
  ): boolean {
    const tol = getTolerance(shapeBbox);
    const dx = entry.bbox.max[0] - entry.bbox.min[0];
    const dy = entry.bbox.max[1] - entry.bbox.min[1];
    const dz = entry.bbox.max[2] - entry.bbox.min[2];

    if (filter.parallel) {
      if (filter.parallel === 'X' && !(dy <= tol && dz <= tol && dx > tol)) return false;
      if (filter.parallel === 'Y' && !(dx <= tol && dz <= tol && dy > tol)) return false;
      if (filter.parallel === 'Z' && !(dx <= tol && dy <= tol && dz > tol)) return false;
    }

    if (filter.atZ !== undefined) {
      if (
        Math.abs(entry.bbox.min[2] - filter.atZ) > tol ||
        Math.abs(entry.bbox.max[2] - filter.atZ) > tol
      ) {
        return false;
      }
    }

    if (filter.atX !== undefined) {
      if (
        Math.abs(entry.bbox.min[0] - filter.atX) > tol ||
        Math.abs(entry.bbox.max[0] - filter.atX) > tol
      ) {
        return false;
      }
    }

    if (filter.atY !== undefined) {
      if (
        Math.abs(entry.bbox.min[1] - filter.atY) > tol ||
        Math.abs(entry.bbox.max[1] - filter.atY) > tol
      ) {
        return false;
      }
    }

    return true;
  }

  private resolveEdgeHashes(shape: Shape3D, spec: RuntimeValue | undefined, span: Span): Set<number> {
    const selected = new Set<number>();
    const rawEdges = shape.edges;

    const edgeEntries = rawEdges.map((edge, index) => ({
      edge,
      index,
      hash: edge.hashCode,
      bbox: getShapeBBox(edge),
    }));

    // Compute tight bounding box from tessellated vertices so OCCT's padded
    // spline/arc Bnd_Box (especially after BRepBuilderAPI_Copy/clone) never skews extrema!
    let shapeBbox = getShapeBBox(shape);
    try {
      const m = shape.mesh({ tolerance: 0.1, angularTolerance: 0.25 });
      if (m.vertices.length >= 3) {
        shapeBbox = computeTightMeshBBox(new Float32Array(m.vertices), shapeBbox);
      }
    } catch {
      // keep shapeBbox fallback
    }

    let faceEntries: Array<{
      face: Face;
      index: number;
      hash: number;
      normal: [number, number, number];
      centroid: [number, number, number];
    }> | null = null;
    const getFaceEntries = () => {
      if (!faceEntries) {
        const rawFaces = shape.faces;
        faceEntries = rawFaces.map((face, index) => {
          const { normal, centroid } = readFaceNormalAndCentroid(face);
          return { face, index, hash: face.hashCode, normal, centroid };
        });
      }
      return faceEntries;
    };

    type EdgeKind = 'sharp' | 'smooth' | 'seam';
    let edgeKinds: EdgeKind[] | null = null;
    const getEdgeKinds = (): EdgeKind[] => {
      if (edgeKinds) return edgeKinds;
      const faces = getFaceEntries();
      const edgeToFaceIndices = new Map<number, number[]>();
      for (let fi = 0; fi < faces.length; fi++) {
        try {
          const fEdges = faces[fi].face.edges;
          for (const fe of fEdges) {
            const eh = fe.hashCode;
            let adj = edgeToFaceIndices.get(eh);
            if (!adj) {
              adj = [];
              edgeToFaceIndices.set(eh, adj);
            }
            if (!adj.includes(fi)) adj.push(fi);
            fe.delete();
          }
        } catch {
          // Ignore degenerate face adjacency errors
        }
      }

      edgeKinds = edgeEntries.map((entry) => {
        try {
          if (entry.edge.length < 1e-5) return 'seam';
        } catch {
          return 'seam';
        }
        const adjFaces = edgeToFaceIndices.get(entry.hash);
        if (!adjFaces || adjFaces.length < 2) {
          return 'seam';
        }
        let mpVec: Vector | null = null;
        let n0: Vector | null = null;
        let n1: Vector | null = null;
        try {
          mpVec = entry.edge.pointAt(0.5);
          n0 = faces[adjFaces[0]].face.normalAt(mpVec);
          n1 = faces[adjFaces[1]].face.normalAt(mpVec);
          const u0 = normalizeVec3([n0.x, n0.y, n0.z]);
          const u1 = normalizeVec3([n1.x, n1.y, n1.z]);
          const d = Math.max(-1, Math.min(1, dot3(u0, u1)));
          const dihedralDeg = Math.acos(d) * RAD2DEG;
          return dihedralDeg < 5 ? 'smooth' : 'sharp';
        } catch {
          return 'sharp';
        } finally {
          n0?.delete();
          n1?.delete();
          mpVec?.delete();
        }
      });
      return edgeKinds;
    };

    interface EdgeChainKinematics {
      index: number;
      hash: number;
      p0: [number, number, number];
      p1: [number, number, number];
      t0: [number, number, number];
      t1: [number, number, number];
    }

    const extractEdgeKinematics = (entry: {
      edge: Edge;
      index: number;
      hash: number;
    }): EdgeChainKinematics | null => {
      let curve: Edge['curve'] | null = null;
      try {
        curve = entry.edge.curve;
        const v0 = curve.pointAt(0);
        const p0: [number, number, number] = [v0.x, v0.y, v0.z];
        v0.delete();

        const v1 = curve.pointAt(1);
        const p1: [number, number, number] = [v1.x, v1.y, v1.z];
        v1.delete();

        let t0: [number, number, number] | null = null;
        try {
          const tv0 = curve.tangentAt(0);
          const len0 = Math.hypot(tv0.x, tv0.y, tv0.z);
          if (len0 > 1e-8) {
            t0 = [tv0.x / len0, tv0.y / len0, tv0.z / len0];
          }
          tv0.delete();
        } catch {
          // fallback below
        }
        if (!t0) {
          const vp = curve.pointAt(0.02);
          const dx = vp.x - p0[0];
          const dy = vp.y - p0[1];
          const dz = vp.z - p0[2];
          vp.delete();
          const len = Math.hypot(dx, dy, dz);
          if (len < 1e-9) return null;
          t0 = [dx / len, dy / len, dz / len];
        }

        let t1: [number, number, number] | null = null;
        try {
          const tv1 = curve.tangentAt(1);
          const len1 = Math.hypot(tv1.x, tv1.y, tv1.z);
          if (len1 > 1e-8) {
            t1 = [tv1.x / len1, tv1.y / len1, tv1.z / len1];
          }
          tv1.delete();
        } catch {
          // fallback below
        }
        if (!t1) {
          const vp = curve.pointAt(0.98);
          const dx = p1[0] - vp.x;
          const dy = p1[1] - vp.y;
          const dz = p1[2] - vp.z;
          vp.delete();
          const len = Math.hypot(dx, dy, dz);
          if (len < 1e-9) return null;
          t1 = [dx / len, dy / len, dz / len];
        }

        // Verify tangent directions align with curve traversal p0 -> p1
        try {
          const va = curve.pointAt(0.02);
          const sec0: [number, number, number] = [va.x - p0[0], va.y - p0[1], va.z - p0[2]];
          va.delete();
          if (dot3(t0, sec0) < 0) {
            t0 = [-t0[0], -t0[1], -t0[2]];
          }
          const vb = curve.pointAt(0.98);
          const sec1: [number, number, number] = [p1[0] - vb.x, p1[1] - vb.y, p1[2] - vb.z];
          vb.delete();
          if (dot3(t1, sec1) < 0) {
            t1 = [-t1[0], -t1[1], -t1[2]];
          }
        } catch {
          // keep analytical tangents
        }

        return { index: entry.index, hash: entry.hash, p0, p1, t0, t1 };
      } catch {
        return null;
      } finally {
        try {
          curve?.delete();
        } catch {
          // ignore
        }
      }
    };

    const applyOne = (item: RuntimeValue | undefined) => {
      if (item === undefined || item === null) {
        for (const e of edgeEntries) selected.add(e.hash);
        return;
      }
      if (Array.isArray(item)) {
        for (const sub of item) applyOne(sub);
        return;
      }
      if (isSpatialSelector(item)) {
        if (item.__selector === 'edge_near' && item.point) {
          const kinds = getEdgeKinds();
          const bestIdx = this.findClosestEdgeIndex(edgeEntries, item.point, kinds);
          if (bestIdx >= 0) {
            selected.add(edgeEntries[bestIdx].hash);
          }
          return;
        }
        if (item.__selector === 'edge_chain' && item.point) {
          const kinds = getEdgeKinds();
          const seedIdx = this.findClosestEdgeIndex(edgeEntries, item.point, kinds, true);
          if (seedIdx >= 0) {
            selected.add(edgeEntries[seedIdx].hash);

            const sharpKinematics: EdgeChainKinematics[] = [];
            let seedKinPos = -1;
            for (let i = 0; i < edgeEntries.length; i++) {
              if (kinds[i] !== 'sharp' && i !== seedIdx) continue;
              const kin = extractEdgeKinematics(edgeEntries[i]);
              if (!kin) continue;
              if (i === seedIdx) seedKinPos = sharpKinematics.length;
              sharpKinematics.push(kin);
            }

            if (seedKinPos >= 0) {
              const VERTEX_TOL_SQ = 0.05 * 0.05;
              const MIN_TANGENT_DOT = 0.95; // ~18 deg G1 continuity
              const visited = new Set<number>([seedKinPos]);
              const queue: number[] = [seedKinPos];

              while (queue.length > 0) {
                const curPos = queue.shift()!;
                const a = sharpKinematics[curPos];
                selected.add(a.hash);

                for (let nextPos = 0; nextPos < sharpKinematics.length; nextPos++) {
                  if (visited.has(nextPos)) continue;
                  const b = sharpKinematics[nextPos];

                  let tangentConnected = false;
                  if (
                    distSq3(a.p1, b.p0) <= VERTEX_TOL_SQ &&
                    dot3(a.t1, b.t0) >= MIN_TANGENT_DOT
                  ) {
                    tangentConnected = true;
                  } else if (
                    distSq3(a.p1, b.p1) <= VERTEX_TOL_SQ &&
                    -dot3(a.t1, b.t1) >= MIN_TANGENT_DOT
                  ) {
                    tangentConnected = true;
                  } else if (
                    distSq3(a.p0, b.p0) <= VERTEX_TOL_SQ &&
                    -dot3(a.t0, b.t0) >= MIN_TANGENT_DOT
                  ) {
                    tangentConnected = true;
                  } else if (
                    distSq3(a.p0, b.p1) <= VERTEX_TOL_SQ &&
                    dot3(a.t0, b.t1) >= MIN_TANGENT_DOT
                  ) {
                    tangentConnected = true;
                  }

                  if (tangentConnected) {
                    visited.add(nextPos);
                    queue.push(nextPos);
                    selected.add(b.hash);
                  }
                }
              }
            }
          }
          return;
        }
        if (item.__selector === 'face_near' && item.point) {
          const faces = getFaceEntries();
          const bestIdx = this.findClosestFaceIndex(faces, item.point, shape);
          if (bestIdx >= 0) {
            const faceEdges = faces[bestIdx].face.edges;
            for (const fe of faceEdges) {
              selected.add(fe.hashCode);
              fe.delete();
            }
          }
          return;
        }
        if (item.__selector === 'edges_filter') {
          for (const e of edgeEntries) {
            if (this.edgeMatchesSpatialFilter(e, shapeBbox, item)) {
              selected.add(e.hash);
            }
          }
          return;
        }
      }
      if (isSelector(item)) {
        if (item.selectorKind === 'edge') {
          if (item.index >= 0 && item.index < edgeEntries.length) {
            selected.add(edgeEntries[item.index].hash);
          } else {
            this.addDiagnostic(
              `Edge selector @edge(${item.index}) out of range (shape has ${edgeEntries.length} edges)`,
              span,
              'warning'
            );
          }
        } else if (item.selectorKind === 'face') {
          const faces = getFaceEntries();
          if (item.index >= 0 && item.index < faces.length) {
            const faceEdges = faces[item.index].face.edges;
            for (const fe of faceEdges) {
              selected.add(fe.hashCode);
              fe.delete();
            }
          } else {
            this.addDiagnostic(
              `Face selector @face(${item.index}) out of range (shape has ${faces.length} faces)`,
              span,
              'warning'
            );
          }
        }
        return;
      }
      const kw = asKeywordOrString(item);
      if (kw) {
        if (kw.toLowerCase() === 'all') {
          for (const e of edgeEntries) selected.add(e.hash);
          return;
        }
        for (const e of edgeEntries) {
          if (edgeMatchesSemantic(e.bbox, shapeBbox, kw)) {
            selected.add(e.hash);
          }
        }
        // Fallback: if direct edge bbox matching found 0 edges (e.g. a filleted side face),
        // include bounding edges of any planar face matching that cardinal direction.
        const dir = kw.toLowerCase();
        if (
          selected.size === 0 &&
          (dir === 'top' ||
            dir === 'bottom' ||
            dir === 'front' ||
            dir === 'back' ||
            dir === 'left' ||
            dir === 'right')
        ) {
          const faces = getFaceEntries();
          for (const f of faces) {
            if (faceMatchesSemantic(f.normal, f.centroid, shapeBbox, dir)) {
              const fEdges = f.face.edges;
              for (const fe of fEdges) {
                selected.add(fe.hashCode);
                fe.delete();
              }
            }
          }
        }
        return;
      }
      this.addDiagnostic(`Unsupported edge selector`, span, 'warning');
    };

    try {
      applyOne(spec);
    } finally {
      for (const e of edgeEntries) e.edge.delete();
      if (faceEntries) {
        for (const f of faceEntries as Array<{ face: Face }>) f.face.delete();
      }
    }

    return selected;
  }

  private resolveFaceHashes(shape: Shape3D, spec: RuntimeValue | undefined, span: Span): Set<number> {
    const selected = new Set<number>();
    const rawFaces = shape.faces;
    const faceEntries = rawFaces.map((face, index) => {
      const { normal, centroid } = readFaceNormalAndCentroid(face);
      return {
        face,
        index,
        hash: face.hashCode,
        normal,
        centroid,
      };
    });

    // Compute tight bounding box from tessellated vertices so OCCT's padded
    // Bnd_Box never breaks semantic face matching!
    let shapeBbox = getShapeBBox(shape);
    try {
      const m = shape.mesh({ tolerance: 0.1, angularTolerance: 0.25 });
      if (m.vertices.length >= 3) {
        shapeBbox = computeTightMeshBBox(new Float32Array(m.vertices), shapeBbox);
      }
    } catch {
      // keep shapeBbox fallback
    }

    const applyOne = (item: RuntimeValue | undefined) => {
      if (item === undefined || item === null) {
        // Default open face for shell(): top face
        for (const f of faceEntries) {
          if (faceMatchesSemantic(f.normal, f.centroid, shapeBbox, 'top')) {
            selected.add(f.hash);
          }
        }
        return;
      }
      if (Array.isArray(item)) {
        for (const sub of item) applyOne(sub);
        return;
      }
      if (isSpatialSelector(item)) {
        if (item.__selector === 'face_near' && item.point) {
          const bestIdx = this.findClosestFaceIndex(faceEntries, item.point, shape);
          if (bestIdx >= 0) {
            selected.add(faceEntries[bestIdx].hash);
          }
          return;
        }
        this.addDiagnostic(
          `Expected a face selector (face(near: ...), @face(n), or semantic direction), got "${item.__selector}"`,
          span,
          'warning'
        );
        return;
      }
      if (isSelector(item)) {
        if (item.selectorKind === 'face') {
          if (item.index >= 0 && item.index < faceEntries.length) {
            selected.add(faceEntries[item.index].hash);
          } else {
            this.addDiagnostic(
              `Face selector @face(${item.index}) out of range (shape has ${faceEntries.length} faces)`,
              span,
              'warning'
            );
          }
        } else {
          this.addDiagnostic(
            `Expected a face selector (@face(n), face(near: ...), or top/bottom/front/back/left/right), got @edge(${item.index})`,
            span,
            'warning'
          );
        }
        return;
      }
      const kw = asKeywordOrString(item);
      if (kw) {
        for (const f of faceEntries) {
          if (faceMatchesSemantic(f.normal, f.centroid, shapeBbox, kw)) {
            selected.add(f.hash);
          }
        }
        return;
      }
      this.addDiagnostic(`Unsupported face selector`, span, 'warning');
    };

    try {
      applyOne(spec);
    } finally {
      for (const f of faceEntries) f.face.delete();
    }

    return selected;
  }

  private buildVariableFillet(
    shape: Shape3D,
    selectedHashes: Set<number>,
    rStart: number,
    rEnd: number
  ): Shape3D {
    const oc = getOC();
    const rawEdges = shape.edges;
    const progress = new oc.Message_ProgressRange_1();
    const filletBuilder = new oc.BRepFilletAPI_MakeFillet(
      shape.wrapped,
      oc.ChFi3d_FilletShape.ChFi3d_Rational as unknown as ConstructorParameters<
        typeof oc.BRepFilletAPI_MakeFillet
      >[1]
    );
    try {
      let addedCount = 0;
      for (const e of rawEdges) {
        if (selectedHashes.has(e.hashCode)) {
          filletBuilder.Add_3(rStart, rEnd, e.wrapped);
          addedCount++;
        }
      }
      if (addedCount === 0) {
        throw new Error('No matching edges found for variable-radius fillet');
      }
      filletBuilder.Build(progress);
      if (
        !filletBuilder.IsDone() ||
        filletBuilder.NbFaultyContours() > 0 ||
        filletBuilder.NbFaultyVertices() > 0
      ) {
        throw new Error('OpenCASCADE variable-radius fillet builder did not converge');
      }
      const rawResult = filletBuilder.Shape();
      const casted = cast(rawResult);
      if (!casted || typeof (casted as Shape3D).mesh !== 'function') {
        try {
          (casted as { delete?: () => void })?.delete?.();
        } catch {
          // ignore
        }
        throw new Error('Variable-radius fillet did not produce a valid 3D solid');
      }
      const shape3d = casted as Shape3D;
      const analyzer = new oc.BRepCheck_Analyzer(shape3d.wrapped, true, false);
      let isValid = true;
      try {
        isValid = analyzer.IsValid_2();
      } finally {
        analyzer.delete();
      }
      if (!isValid) {
        shape3d.delete();
        throw new Error(
          'Variable-radius fillet produced an invalid or self-intersecting solid (radius may be too large for adjacent faces)'
        );
      }
      return shape3d;
    } finally {
      filletBuilder.delete();
      progress.delete();
      for (const e of rawEdges) e.delete();
    }
  }

  private opFilletOrChamfer(
    mode: 'fillet' | 'chamfer',
    subject: SolidValue,
    args: EvaluatedArgs,
    span: Span
  ): SolidValue {
    const sizeNames = mode === 'fillet' ? ['r', 'radius', 'd', 'distance'] : ['d', 'distance', 'r', 'radius'];
    const edgeNames = ['edges', 'edge', 'e', 'selector'];

    // Support both fillet(2mm, top) and fillet(top, 2mm) as well as named args
    let sizeVal: RuntimeValue | undefined;
    let edgesSpec: RuntimeValue | undefined;

    for (const n of sizeNames) {
      if (args.named.has(n)) {
        sizeVal = args.named.get(n);
        break;
      }
    }
    for (const n of edgeNames) {
      if (args.named.has(n)) {
        edgesSpec = args.named.get(n);
        break;
      }
    }

    for (const pos of args.positional) {
      if (typeof pos === 'number' && sizeVal === undefined) {
        sizeVal = pos;
      } else if (edgesSpec === undefined) {
        edgesSpec = pos;
      }
    }

    // Check for variable-radius fillet: fillet(edges: ..., r_start: 1mm, r_end: 4mm) (or r1:/r2:)
    const hasVarStart = mode === 'fillet' && (args.named.has('r_start') || args.named.has('r1'));
    const hasVarEnd = mode === 'fillet' && (args.named.has('r_end') || args.named.has('r2'));
    let isVariableFillet = false;
    let rStart: number | undefined;
    let rEnd: number | undefined;

    if (hasVarStart || hasVarEnd) {
      rStart = getOptionalNumberArg(args, ['r_start', 'r1'], -1);
      rEnd = getOptionalNumberArg(args, ['r_end', 'r2'], -1);
      if (
        rStart === undefined ||
        rEnd === undefined ||
        !Number.isFinite(rStart) ||
        !Number.isFinite(rEnd) ||
        rStart <= 0 ||
        rEnd <= 0
      ) {
        this.addDiagnostic(
          'fillet() variable-radius mode requires positive r_start and r_end values',
          span
        );
        return subject;
      }
      if (Math.abs(rStart - rEnd) < 1e-6) {
        // Equal start/end radii -> use standard constant fillet path cleanly
        sizeVal = rStart;
      } else {
        isVariableFillet = true;
      }
    }

    if (!isVariableFillet && (typeof sizeVal !== 'number' || !Number.isFinite(sizeVal) || sizeVal <= 0)) {
      this.addDiagnostic(
        `${mode}() requires a positive ${mode === 'fillet' ? 'radius' : 'distance'}`,
        span
      );
      return subject;
    }

    const selectedHashes = this.resolveEdgeHashes(subject.shape, edgesSpec, span);
    if (selectedHashes.size === 0) {
      this.addDiagnostic(
        `${mode}(): no edges matched the given selector`,
        span,
        'warning'
      );
      return subject;
    }

    if (isVariableFillet && rStart !== undefined && rEnd !== undefined) {
      try {
        const result = this.buildVariableFillet(subject.shape, selectedHashes, rStart, rEnd);
        return this.cloneWithMeta(subject, result);
      } catch (varErr) {
        const detail = varErr instanceof Error ? varErr.message : String(varErr);
        this.addDiagnostic(
          `fillet() variable-radius (r_start=${rStart.toFixed(2)}mm, r_end=${rEnd.toFixed(2)}mm) failed${selectedHashes.size > 1 ? ` on ${selectedHashes.size}-edge selection` : ''}: ${detail}`,
          span,
          'error'
        );
        return subject;
      }
    }

    const radiusVal = sizeVal as number;

    try {
      const selectorFn = (edge: Edge): number | null =>
        selectedHashes.has(edge.hashCode) ? radiusVal : null;
      const result =
        mode === 'fillet'
          ? subject.shape.fillet(selectorFn)
          : subject.shape.chamfer(selectorFn);
      return this.cloneWithMeta(subject, result);
    } catch (firstErr) {
      // Resilient multi-edge fallback: when a selected face includes tangent seam edges
      // from prior fillets alongside sharp edges, OCCT aborts the entire group call.
      // Probe each edge individually against subject.shape to filter out tangent/failing
      // edges, then apply ONE clean group fillet/chamfer on all valid sharp edges!
      if (selectedHashes.size > 1 && selectedHashes.size <= 48) {
        const validHashes = new Set<number>();
        for (const targetHash of selectedHashes) {
          try {
            const probeFn = (edge: Edge): number | null =>
              edge.hashCode === targetHash ? radiusVal : null;
            const probe =
              mode === 'fillet'
                ? subject.shape.fillet(probeFn)
                : subject.shape.chamfer(probeFn);
            probe.delete();
            validHashes.add(targetHash);
          } catch {
            // Skip tangent / un-filletable seam edge
          }
        }
        if (validHashes.size > 0 && validHashes.size < selectedHashes.size) {
          try {
            const filteredFn = (edge: Edge): number | null =>
              validHashes.has(edge.hashCode) ? radiusVal : null;
            const result =
              mode === 'fillet'
                ? subject.shape.fillet(filteredFn)
                : subject.shape.chamfer(filteredFn);
            return this.cloneWithMeta(subject, result);
          } catch {
            // Fall through to single-valid-edge fallback if subset edges conflict
            const firstValid = validHashes.values().next().value;
            if (firstValid !== undefined) {
              try {
                const oneFn = (edge: Edge): number | null =>
                  edge.hashCode === firstValid ? radiusVal : null;
                const result =
                  mode === 'fillet'
                    ? subject.shape.fillet(oneFn)
                    : subject.shape.chamfer(oneFn);
                return this.cloneWithMeta(subject, result);
              } catch {
                // fall through to diagnostic
              }
            }
          }
        }
      }

      const detail = formatOcctError(firstErr);
      this.addDiagnostic(
        `${mode}() failed for ${mode === 'fillet' ? 'r' : 'd'}=${radiusVal.toFixed(2)}mm (value may be too large or edges already filleted): ${detail}`,
        span,
        'error'
      );
      // Return un-modified solid so the viewport never goes blank!
      return subject;
    }
  }

  private resolveSafeShellThickness(shape: Shape3D, thickness: number): number {
    const oc = getOC();
    const absT = Math.abs(thickness);
    const rawFaces = shape.faces;
    let hasTorusSingularity = false;

    try {
      for (const f of rawFaces) {
        if (hasTorusSingularity) break;
        const gt = String(f.geomType || '').toUpperCase();
        if (gt !== 'TORUS' && gt !== 'TORE') continue;

        // Try direct BRepAdaptor_Surface_2 -> Torus().MinorRadius() if bound in runtime
        let surfAdapt: InstanceType<typeof oc.BRepAdaptor_Surface_2> | null = null;
        try {
          surfAdapt = new oc.BRepAdaptor_Surface_2(f.wrapped, true);
          const torus = (
            surfAdapt as unknown as {
              Torus?: () => { MinorRadius: () => number; delete: () => void };
            }
          ).Torus?.();
          if (torus) {
            try {
              const minorR = torus.MinorRadius();
              if (Number.isFinite(minorR) && Math.abs(minorR - absT) < 2e-3) {
                hasTorusSingularity = true;
              }
            } finally {
              torus.delete();
            }
          }
        } catch {
          // gp_Torus is unbound in replicad_single.wasm; inspect torus circular boundary edges below
        } finally {
          surfAdapt?.delete();
        }

        if (hasTorusSingularity) break;

        // Inspect torus meridional & parallel circular boundary edges (exact minor radius)
        const faceEdges = f.edges;
        try {
          for (const e of faceEdges) {
            if (hasTorusSingularity) break;
            if (String(e.geomType || '').toUpperCase() !== 'CIRCLE') continue;
            const curveAdapt = new oc.BRepAdaptor_Curve_2(e.wrapped);
            let circ: ReturnType<typeof curveAdapt.Circle> | null = null;
            try {
              circ = curveAdapt.Circle();
              const r = circ.Radius();
              if (Number.isFinite(r) && Math.abs(r - absT) < 2e-3) {
                hasTorusSingularity = true;
              }
            } catch {
              // ignore non-circular edge adaptor errors
            } finally {
              circ?.delete();
              curveAdapt.delete();
            }
          }
        } finally {
          for (const e of faceEdges) e.delete();
        }
      }
    } finally {
      for (const f of rawFaces) f.delete();
    }

    if (hasTorusSingularity) {
      // Perturb by +3 microns beyond the exact fillet radius to eliminate zero-radius
      // inner torus degeneracy in OCCT BRepOffsetAPI_MakeThickSolid and STEP round-trips.
      return thickness > 0 ? thickness + 0.003 : thickness - 0.003;
    }
    return thickness;
  }

  private isValidShellResult(
    orig: Shape3D,
    candidate: Shape3D,
    thickness: number,
    requireVolumeReductionRatio = true
  ): boolean {
    if (!candidate || candidate.isNull) return false;

    const oc = getOC();
    const analyzer = new oc.BRepCheck_Analyzer(candidate.wrapped, true, false);
    let brepValid = false;
    try {
      brepValid = analyzer.IsValid_2();
    } catch {
      brepValid = false;
    } finally {
      analyzer.delete();
    }
    if (!brepValid) return false;

    const origFaces = orig.faces;
    const candFaces = candidate.faces;
    const origFaceCount = origFaces.length;
    const candFaceCount = candFaces.length;
    for (const f of origFaces) f.delete();
    for (const f of candFaces) f.delete();
    if (candFaceCount === 0 || candFaceCount < origFaceCount) return false;

    let origVol = 0;
    let candVol = 0;
    try {
      origVol = measureVolume(orig);
      candVol = measureVolume(candidate);
    } catch {
      return false;
    }
    if (!Number.isFinite(origVol) || !Number.isFinite(candVol)) return false;
    if (origVol <= 1e-4 || candVol <= 1e-4) return false;

    if (thickness > 0) {
      const maxRatio = requireVolumeReductionRatio ? 0.92 : 0.9999;
      if (!(candVol < origVol * maxRatio)) return false;
    } else {
      if (!(candVol > origVol)) return false;
    }

    return true;
  }

  private extractFirstWireFromRaw(raw: unknown): Wire | null {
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
          w.delete();
          return cloned;
        }
        w.delete();
      }
      return null;
    } finally {
      exp.delete();
      casted.delete();
    }
  }

  private measurePlanarWireArea(wire: Wire): number {
    let face: Face | null = null;
    try {
      face = makeFace(wire);
      return Math.abs(measureArea(face));
    } catch {
      return 0;
    } finally {
      face?.delete();
    }
  }

  private offsetHorizontalPlanarWire(wire: Wire, signedDelta: number): Wire {
    if (Math.abs(signedDelta) < 1e-6) {
      return wire.clone();
    }

    const oc = getOC();
    const baseArea = this.measurePlanarWireArea(wire);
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
        return this.extractFirstWireFromRaw(offsetter.Shape());
      } catch {
        return null;
      } finally {
        offsetter.delete();
      }
    };

    const joinOrder: Array<'intersection' | 'arc'> = wantShrink
      ? ['intersection', 'arc']
      : ['arc', 'intersection'];

    for (const joinKind of joinOrder) {
      for (const delta of [signedDelta, -signedDelta]) {
        const candidate = tryOffset(delta, joinKind);
        if (!candidate) continue;
        const area = this.measurePlanarWireArea(candidate);
        if (Number.isFinite(area) && area > 1e-5) {
          const ok = wantShrink ? area < baseArea - 1e-5 : area > baseArea + 1e-5;
          if (ok) return candidate;
        }
        candidate.delete();
      }
    }

    throw new Error(
      `shell(): cross-section collapsed while offsetting planar cavity wire by ${signedDelta.toFixed(3)}mm`
    );
  }

  private shellByCavityCutAlignedZ(
    shape: Shape3D,
    thickness: number,
    openFaceHashes: Set<number>
  ): Shape3D {
    const oc = getOC();
    const rawFaces = shape.faces;
    try {
      let openFace: Face | null = null;
      let openDir = 0; // +1 for +Z open face, -1 for -Z open face
      let openZ = 0;

      for (const f of rawFaces) {
        if (!openFaceHashes.has(f.hashCode)) continue;
        const gt = String(f.geomType || '').toUpperCase();
        if (gt !== 'PLANE' && gt !== 'PLAN') continue;
        const { normal, centroid } = readFaceNormalAndCentroid(f);
        if (Math.abs(normal[2]) > 0.98) {
          openDir = normal[2] > 0 ? 1 : -1;
          openZ = centroid[2];
          openFace = f;
          break;
        }
      }

      if (!openFace || openDir === 0) {
        throw new Error('shellByCavityCut: no planar ±Z open face found');
      }

      let oppFace: Face | null = null;
      let bestSpan = -1;
      for (const f of rawFaces) {
        const gt = String(f.geomType || '').toUpperCase();
        if (gt !== 'PLANE' && gt !== 'PLAN') continue;
        const { normal, centroid } = readFaceNormalAndCentroid(f);
        if (normal[2] * openDir < -0.98) {
          const span = (openZ - centroid[2]) * openDir;
          if (span > bestSpan) {
            bestSpan = span;
            oppFace = f;
          }
        }
      }

      const oppIsOpen = oppFace ? openFaceHashes.has(oppFace.hashCode) : false;
      const minRequiredSpan = oppIsOpen ? 1e-3 : thickness + 1e-3;
      if (!oppFace || bestSpan <= minRequiredSpan) {
        throw new Error('shellByCavityCut: no valid opposite planar floor face found');
      }

      const height = bestSpan;
      const ext = 0.5;
      const openBB = getShapeBBox(openFace);
      const oppBB = getShapeBBox(oppFace);
      const dxSide = (oppBB.size[0] - openBB.size[0]) * 0.5;
      const dySide = (oppBB.size[1] - openBB.size[1]) * 0.5;
      const uniformDraft = Math.abs(dxSide - dySide) < 0.1;

      const oppOuter = oppFace.clone().outerWire();
      const openOuter = openFace.clone().outerWire();
      let floorBase: Wire | null = null;
      let exitBase: Wire | null = null;
      let floorWire: Wire | null = null;
      let exitWire: Wire | null = null;
      let cavity: Shape3D | null = null;

      const progress = new oc.Message_ProgressRange_1();
      const thru = new oc.BRepOffsetAPI_ThruSections(true, true, 1e-6);

      try {
        const deltaOuter = -(dxSide + dySide) * 0.5;
        const slope = deltaOuter / height;
        const horizWall = thickness * Math.sqrt(1 + slope * slope);

        const uFloor = oppIsOpen ? -ext : thickness;
        const uExit = height + ext;

        if (uniformDraft) {
          const dFloor = slope * uFloor - horizWall;
          const dExit = slope * uExit - horizWall;
          floorBase = this.offsetHorizontalPlanarWire(oppOuter, dFloor);
          exitBase = this.offsetHorizontalPlanarWire(oppOuter, dExit);
          floorWire = floorBase.clone().translate(0, 0, openDir * uFloor);
          exitWire = exitBase.clone().translate(0, 0, openDir * uExit);
        } else {
          const dFloor = slope * uFloor - horizWall;
          const dExit = slope * ext - horizWall;
          floorBase = this.offsetHorizontalPlanarWire(oppOuter, dFloor);
          exitBase = this.offsetHorizontalPlanarWire(openOuter, dExit);
          floorWire = floorBase.clone().translate(0, 0, openDir * uFloor);
          exitWire = exitBase.clone().translate(0, 0, openDir * ext);
        }

        thru.CheckCompatibility(true);
        thru.AddWire(floorWire.wrapped);
        thru.AddWire(exitWire.wrapped);
        thru.Build(progress);
        cavity = cast(thru.Shape()) as Shape3D;

        if (!cavity || cavity.isNull) {
          throw new Error('shellByCavityCut: cavity loft produced a null solid');
        }

        // Enforce strictly positive outward shell orientation before boolean subtraction
        const rawVol = measureVolume(cavity);
        if (!Number.isFinite(rawVol) || rawVol <= 1e-4) {
          if (cavity.wrapped.ShapeType() === oc.TopAbs_ShapeEnum.TopAbs_SOLID) {
            oc.BRepLib.OrientClosedSolid(oc.TopoDS.Solid_1(cavity.wrapped));
          }
          if (measureVolume(cavity) < -1e-4) {
            cavity.wrapped.Reverse();
          }
        }
        if (measureVolume(cavity) <= 1e-4) {
          throw new Error('shellByCavityCut: cavity solid has non-positive volume');
        }

        const cutBuilder = new oc.BRepAlgoAPI_Cut_3(shape.wrapped, cavity.wrapped, progress);
        try {
          cutBuilder.SetFuzzyValue(1e-3);
          cutBuilder.Build(progress);
          const result = cast(cutBuilder.Shape()) as Shape3D;
          if (!result || result.isNull) {
            result?.delete();
            throw new Error('shellByCavityCut: boolean cut produced a null shape');
          }
          return result;
        } finally {
          cutBuilder.delete();
        }
      } finally {
        thru.delete();
        progress.delete();
        cavity?.delete();
        exitWire?.delete();
        floorWire?.delete();
        exitBase?.delete();
        floorBase?.delete();
        openOuter.delete();
        oppOuter.delete();
      }
    } finally {
      for (const f of rawFaces) f.delete();
    }
  }

  private shellByCavityCut(
    shape: Shape3D,
    thickness: number,
    openFaceHashes: Set<number>
  ): Shape3D {
    if (thickness <= 0 || openFaceHashes.size === 0) {
      throw new Error('shellByCavityCut requires positive inward thickness and at least one open face');
    }

    // Identify primary planar open face orientation so ±Z runs directly and ±X/±Y canonicalize cleanly
    const rawFaces = shape.faces;
    let axis: 'Z' | 'X' | 'Y' | null = null;
    let sign: 1 | -1 = 1;
    let targetCenter: [number, number, number] = [0, 0, 0];
    try {
      for (const f of rawFaces) {
        if (!openFaceHashes.has(f.hashCode)) continue;
        const gt = String(f.geomType || '').toUpperCase();
        if (gt !== 'PLANE' && gt !== 'PLAN') continue;
        const { normal, centroid } = readFaceNormalAndCentroid(f);
        if (Math.abs(normal[2]) > 0.98) {
          axis = 'Z';
          sign = normal[2] > 0 ? 1 : -1;
          targetCenter = centroid;
          break;
        }
        if (Math.abs(normal[0]) > 0.98) {
          axis = 'X';
          sign = normal[0] > 0 ? 1 : -1;
          targetCenter = centroid;
          break;
        }
        if (Math.abs(normal[1]) > 0.98) {
          axis = 'Y';
          sign = normal[1] > 0 ? 1 : -1;
          targetCenter = centroid;
          break;
        }
      }
    } finally {
      for (const f of rawFaces) f.delete();
    }

    if (!axis) {
      throw new Error('shellByCavityCut: open face is not a cardinal planar face');
    }
    if (axis === 'Z') {
      return this.shellByCavityCutAlignedZ(shape, thickness, openFaceHashes);
    }

    // Canonicalize ±X or ±Y open face to +Z, perform exact cavity cut, and rotate back
    const rotAxis: [number, number, number] = axis === 'X' ? [0, 1, 0] : [1, 0, 0];
    const rotDeg = axis === 'X' ? (sign > 0 ? -90 : 90) : (sign > 0 ? 90 : -90);
    const rotated = shape.clone().rotate(rotDeg, [0, 0, 0], rotAxis);
    try {
      const rotFaces = rotated.faces;
      const rotOpenHashes = new Set<number>();
      try {
        // Compute rotated open face Z coordinate from targetCenter
        const expectedZ = axis === 'X' ? sign * targetCenter[0] : sign * targetCenter[1];
        for (const rf of rotFaces) {
          const gt = String(rf.geomType || '').toUpperCase();
          if (gt !== 'PLANE' && gt !== 'PLAN') continue;
          const { normal, centroid } = readFaceNormalAndCentroid(rf);
          if (normal[2] > 0.98 && Math.abs(centroid[2] - expectedZ) <= 0.1) {
            rotOpenHashes.add(rf.hashCode);
          }
        }
      } finally {
        for (const rf of rotFaces) rf.delete();
      }
      if (rotOpenHashes.size === 0) {
        throw new Error('shellByCavityCut: failed to map rotated open face');
      }
      const cutRotated = this.shellByCavityCutAlignedZ(rotated, thickness, rotOpenHashes);
      try {
        return cutRotated.clone().rotate(-rotDeg, [0, 0, 0], rotAxis);
      } finally {
        cutRotated.delete();
      }
    } finally {
      rotated.delete();
    }
  }

  private opShell(subject: SolidValue, args: EvaluatedArgs, span: Span): SolidValue {
    const thickness = getNumberArg(args, ['thickness', 't', 'wall'], 0);
    if (Math.abs(thickness) < 1e-6) {
      this.addDiagnostic('shell() thickness must be non-zero', span);
      return subject;
    }

    const hasNamedThickness =
      args.named.has('thickness') || args.named.has('t') || args.named.has('wall');
    const openPos = hasNamedThickness ? 0 : 1;
    const openSpec = getNamedOrPositional(args, ['open', 'faces', 'face'], openPos);

    const faceHashes = this.resolveFaceHashes(subject.shape, openSpec, span);
    const effectiveThickness = this.resolveSafeShellThickness(subject.shape, thickness);

    let bestValidFallback: Shape3D | null = null;
    let lastError: unknown = null;

    // 1. Primary path: standard OCCT GeomAbs_Arc shell
    try {
      const result = subject.shape.shell(effectiveThickness, (finder) =>
        finder.when(({ element }) => faceHashes.has(element.hashCode))
      );
      if (this.isValidShellResult(subject.shape, result, effectiveThickness, true)) {
        return this.cloneWithMeta(subject, result);
      }
      if (this.isValidShellResult(subject.shape, result, effectiveThickness, false)) {
        bestValidFallback = result;
      } else {
        result.delete();
      }
    } catch (err) {
      lastError = err;
    }

    // 2. Fallback: GeomAbs_Intersection join handles wall thickness >= adjacent fillet radius cleanly
    try {
      const result = this.shellWithIntersectionJoin(subject.shape, effectiveThickness, faceHashes);
      if (this.isValidShellResult(subject.shape, result, effectiveThickness, true)) {
        bestValidFallback?.delete();
        return this.cloneWithMeta(subject, result);
      }
      if (
        !bestValidFallback &&
        this.isValidShellResult(subject.shape, result, effectiveThickness, false)
      ) {
        bestValidFallback = result;
      } else {
        result.delete();
      }
    } catch (err) {
      lastError = err;
    }

    // 3. Analytical Cavity Cut Fallback for drafted & planar-open prisms where MakeThickSolid
    //    corrupts ruled BSpline walls (e.g. box |> fillet(vertical) |> draft() |> shell(open: top))
    if (effectiveThickness > 0 && faceHashes.size > 0) {
      try {
        const result = this.shellByCavityCut(subject.shape, effectiveThickness, faceHashes);
        if (this.isValidShellResult(subject.shape, result, effectiveThickness, true)) {
          bestValidFallback?.delete();
          return this.cloneWithMeta(subject, result);
        }
        if (
          !bestValidFallback &&
          this.isValidShellResult(subject.shape, result, effectiveThickness, false)
        ) {
          bestValidFallback = result;
        } else {
          result.delete();
        }
      } catch (err) {
        lastError = err;
      }
    }

    if (bestValidFallback) {
      return this.cloneWithMeta(subject, bestValidFallback);
    }

    const detail = lastError
      ? formatOcctError(lastError)
      : 'OpenCASCADE shell operation produced an invalid or unhollowed B-Rep solid';
    this.addDiagnostic(
      `shell() failed for thickness=${thickness.toFixed(2)}mm: ${detail}`,
      span,
      'error'
    );
    return subject;
  }

  private shellWithIntersectionJoin(
    shape: Shape3D,
    thickness: number,
    faceHashes: Set<number>
  ): Shape3D {
    const oc = getOC();
    const effectiveThickness = this.resolveSafeShellThickness(shape, thickness);
    const rawFaces = shape.faces;
    const facesToRemove = new oc.TopTools_ListOfShape_1();
    const progress = new oc.Message_ProgressRange_1();
    const shellBuilder = new oc.BRepOffsetAPI_MakeThickSolid();

    try {
      for (const f of rawFaces) {
        if (faceHashes.has(f.hashCode)) {
          facesToRemove.Append_1(f.wrapped);
        }
      }
      shellBuilder.MakeThickSolidByJoin(
        shape.wrapped,
        facesToRemove,
        -effectiveThickness,
        1e-3,
        oc.BRepOffset_Mode.BRepOffset_Skin as unknown as Parameters<
          typeof shellBuilder.MakeThickSolidByJoin
        >[4],
        false,
        false,
        oc.GeomAbs_JoinType.GeomAbs_Intersection as unknown as Parameters<
          typeof shellBuilder.MakeThickSolidByJoin
        >[7],
        false,
        progress
      );
      const shaped = cast(shellBuilder.Shape()) as Shape3D;
      return shaped;
    } finally {
      shellBuilder.delete();
      progress.delete();
      facesToRemove.delete();
      for (const f of rawFaces) f.delete();
    }
  }

  private opHole(subject: SolidValue, args: EvaluatedArgs, span: Span): SolidValue {
    const hasNamedDiamOrR =
      args.named.has('d') ||
      args.named.has('diameter') ||
      args.named.has('r') ||
      args.named.has('radius');
    const r = resolveRadiusFromArgs(args, ['r', 'radius'], ['d', 'diameter'], 0);
    if (r <= 0) throw new Error('hole() diameter/radius must be positive');

    const nextPos = hasNamedDiamOrR ? 0 : 1;
    const depth = getOptionalNumberArg(args, ['depth', 'h'], nextPos);
    const faceSpec = getNamedOrPositional(args, ['face', 'on'], nextPos + 1);
    const offsetX = getNumberArg(args, ['x'], nextPos + 2, 0);
    const offsetY = getNumberArg(args, ['y'], nextPos + 3, 0);
    const through = getBoolArg(args, ['through'], -1, depth === undefined);
    const atPt = asVec3(args.named.get('at') ?? args.named.get('point'));

    const counterboreD = getOptionalNumberArg(args, ['counterbore_d', 'cb_d', 'cbore_d'], -1);
    const counterboreDepth = getOptionalNumberArg(
      args,
      ['counterbore_depth', 'cb_depth', 'cbore_depth'],
      -1
    );
    const countersinkD = getOptionalNumberArg(args, ['countersink_d', 'cs_d', 'csink_d'], -1);
    const countersinkAngle = getNumberArg(args, ['countersink_angle', 'cs_angle'], -1, 90);

    let bbox = getShapeBBox(subject.shape);
    try {
      const m = subject.shape.mesh({ tolerance: 0.1, angularTolerance: 0.25 });
      if (m.vertices.length >= 3) {
        bbox = computeTightMeshBBox(new Float32Array(m.vertices), bbox);
      }
    } catch {
      // keep bbox fallback
    }
    const cx = (bbox.min[0] + bbox.max[0]) * 0.5;
    const cy = (bbox.min[1] + bbox.max[1]) * 0.5;
    const cz = (bbox.min[2] + bbox.max[2]) * 0.5;
    const maxDim = Math.max(bbox.size[0], bbox.size[1], bbox.size[2], 10);

    let origin: [number, number, number] = [cx, cy, bbox.max[2]];
    let normal: [number, number, number] = [0, 0, 1];
    let uAxis: [number, number, number] = [1, 0, 0];
    let vAxis: [number, number, number] = [0, 1, 0];
    let faceIsPlanar = true;

    const resolveFromBRepFace = (
      selectorMode:
        | { mode: 'index'; index: number }
        | { mode: 'near'; point: [number, number, number] }
    ) => {
      const rawFaces = subject.shape.faces;
      try {
        const faceEntries = rawFaces.map((face, index) => {
          const info = readFaceNormalAndCentroid(face);
          return {
            face,
            index,
            hash: face.hashCode,
            normal: info.normal,
            centroid: info.centroid,
          };
        });

        let targetIdx = -1;
        if (selectorMode.mode === 'index') {
          if (selectorMode.index >= 0 && selectorMode.index < faceEntries.length) {
            targetIdx = selectorMode.index;
          } else {
            this.addDiagnostic(
              `hole(): face selector @face(${selectorMode.index}) out of range`,
              span,
              'warning'
            );
          }
        } else {
          targetIdx = this.findClosestFaceIndex(faceEntries, selectorMode.point, subject.shape);
        }

        if (targetIdx >= 0) {
          const entry = faceEntries[targetIdx];
          origin = entry.centroid;
          const basis = computeOrthonormalBasis(entry.normal);
          normal = basis.normal;
          uAxis = basis.uAxis;
          vAxis = basis.vAxis;
          faceIsPlanar = String(entry.face.geomType) === 'PLANE';
        }
      } finally {
        for (const f of rawFaces) f.delete();
      }
    };

    if (isSelector(faceSpec) && faceSpec.selectorKind === 'face') {
      resolveFromBRepFace({ mode: 'index', index: faceSpec.index });
    } else if (
      isSpatialSelector(faceSpec) &&
      faceSpec.__selector === 'face_near' &&
      faceSpec.point
    ) {
      resolveFromBRepFace({ mode: 'near', point: faceSpec.point });
    } else if (faceSpec !== undefined) {
      const dir = (asKeywordOrString(faceSpec) ?? 'top').toLowerCase();
      switch (dir) {
        case 'top':
          origin = [cx, cy, bbox.max[2]];
          normal = [0, 0, 1];
          uAxis = [1, 0, 0];
          vAxis = [0, 1, 0];
          break;
        case 'bottom':
          origin = [cx, cy, bbox.min[2]];
          normal = [0, 0, -1];
          uAxis = [1, 0, 0];
          vAxis = [0, -1, 0];
          break;
        case 'right':
          origin = [bbox.max[0], cy, cz];
          normal = [1, 0, 0];
          uAxis = [0, 1, 0];
          vAxis = [0, 0, 1];
          break;
        case 'left':
          origin = [bbox.min[0], cy, cz];
          normal = [-1, 0, 0];
          uAxis = [0, -1, 0];
          vAxis = [0, 0, 1];
          break;
        case 'front':
          origin = [cx, bbox.min[1], cz];
          normal = [0, -1, 0];
          uAxis = [1, 0, 0];
          vAxis = [0, 0, 1];
          break;
        case 'back':
          origin = [cx, bbox.max[1], cz];
          normal = [0, 1, 0];
          uAxis = [-1, 0, 0];
          vAxis = [0, 0, 1];
          break;
      }
    } else if (atPt) {
      // No explicit face given, but `at: [x, y, z]` provided -> snap orientation to nearest face
      resolveFromBRepFace({ mode: 'near', point: atPt });
    }

    let entryOrigin: [number, number, number] = origin;
    if (atPt) {
      if (faceIsPlanar) {
        const diff: [number, number, number] = [
          atPt[0] - origin[0],
          atPt[1] - origin[1],
          atPt[2] - origin[2],
        ];
        const signedDist = dot3(diff, normal);
        if (Math.abs(signedDist) <= 0.5) {
          // Project slightly-noisy clicked point onto exact face plane so blind/cbore depths are exact
          entryOrigin = [
            atPt[0] - signedDist * normal[0],
            atPt[1] - signedDist * normal[1],
            atPt[2] - signedDist * normal[2],
          ];
        } else {
          entryOrigin = atPt;
        }
      } else {
        entryOrigin = atPt;
      }
    }

    const effectiveDepth = through || depth === undefined ? maxDim * 2 : depth;
    const clearance = 1.0;
    const entryPt: [number, number, number] = [
      entryOrigin[0] + uAxis[0] * offsetX + vAxis[0] * offsetY,
      entryOrigin[1] + uAxis[1] * offsetX + vAxis[1] * offsetY,
      entryOrigin[2] + uAxis[2] * offsetX + vAxis[2] * offsetY,
    ];
    const startPt: [number, number, number] = [
      entryPt[0] + normal[0] * clearance,
      entryPt[1] + normal[1] * clearance,
      entryPt[2] + normal[2] * clearance,
    ];
    const inwardDir: [number, number, number] = [-normal[0], -normal[1], -normal[2]];

    let cutter: Shape3D = makeCylinder(r, effectiveDepth + clearance, startPt, inwardDir);
    this.track(cutter);

    // Optional counterbore at entry end
    if (counterboreD !== undefined) {
      if (counterboreD > 2 * r && counterboreDepth !== undefined && counterboreDepth > 0) {
        const cbCutter = makeCylinder(
          counterboreD / 2,
          counterboreDepth + clearance,
          startPt,
          inwardDir
        );
        this.track(cbCutter);
        const fused = this.safeBooleanOp('fuse', cutter, cbCutter);
        this.track(fused);
        cutter = fused;
      } else if (counterboreD <= 2 * r) {
        this.addDiagnostic(
          `hole(): counterbore_d (${counterboreD.toFixed(2)}mm) must be greater than hole diameter (${(2 * r).toFixed(2)}mm)`,
          span,
          'warning'
        );
      } else {
        this.addDiagnostic(
          'hole(): counterbore_depth must be positive when counterbore_d is specified',
          span,
          'warning'
        );
      }
    }

    // Optional conical countersink at entry end (default 90° included angle)
    if (countersinkD !== undefined) {
      if (countersinkD > 2 * r) {
        const rCs = countersinkD / 2;
        const clampedAngle = Math.min(170, Math.max(10, countersinkAngle));
        const halfAngleRad = (clampedAngle / 2) * DEG2RAD;
        const csDepth = (rCs - r) / Math.tan(halfAngleRad);
        const revPlane = new Plane(entryPt, uAxis, [-vAxis[0], -vAxis[1], -vAxis[2]]);
        try {
          const csDrawing = draw([0, -csDepth])
            .lineTo([r, -csDepth])
            .lineTo([rCs, 0])
            .lineTo([rCs, clearance])
            .lineTo([0, clearance])
            .close();
          const csSketch = csDrawing.sketchOnPlane(revPlane) as Sketch;
          const csFace = csSketch.face();
          let csSolid: Shape3D;
          try {
            csSolid = revolution(csFace, entryPt, normal, 360);
          } finally {
            csFace.delete();
            csSketch.delete();
          }
          this.track(csSolid);
          const fused = this.safeBooleanOp('fuse', cutter, csSolid);
          this.track(fused);
          cutter = fused;
        } finally {
          revPlane.delete();
        }
      } else {
        this.addDiagnostic(
          `hole(): countersink_d (${countersinkD.toFixed(2)}mm) must be greater than hole diameter (${(2 * r).toFixed(2)}mm)`,
          span,
          'warning'
        );
      }
    }

    const result = this.safeBooleanOp('cut', subject.shape, cutter);
    return this.cloneWithMeta(subject, result);
  }

  private opExtrudeFace(subject: SolidValue, args: EvaluatedArgs, span: Span): SolidValue {
    const distNames = ['distance', 'dist', 'd', 'h', 'height'];
    const faceNames = ['face', 'on', 'target', 'selector'];

    let distVal: RuntimeValue | undefined;
    let faceSpec: RuntimeValue | undefined;

    for (const n of distNames) {
      if (args.named.has(n)) {
        distVal = args.named.get(n);
        break;
      }
    }
    for (const n of faceNames) {
      if (args.named.has(n)) {
        faceSpec = args.named.get(n);
        break;
      }
    }

    for (const pos of args.positional) {
      if (typeof pos === 'number' && distVal === undefined) {
        distVal = pos;
      } else if (faceSpec === undefined) {
        faceSpec = pos;
      }
    }

    if (typeof distVal !== 'number' || !Number.isFinite(distVal)) {
      this.addDiagnostic('extrude_face() requires a numeric distance (e.g. distance: 10mm)', span);
      return subject;
    }
    if (Math.abs(distVal) < 1e-6) {
      return subject;
    }

    const targetHashes = this.resolveFaceHashes(subject.shape, faceSpec, span);
    if (targetHashes.size === 0) {
      this.addDiagnostic('extrude_face(): no face matched the given selector', span, 'warning');
      return subject;
    }

    const rawFaces = subject.shape.faces;
    try {
      const matched = rawFaces.filter((f) => targetHashes.has(f.hashCode));
      if (matched.length === 0) {
        this.addDiagnostic('extrude_face(): no face matched the given selector', span, 'warning');
        return subject;
      }

      for (const face of matched) {
        const gt = String(face.geomType || 'OTHER').toUpperCase();
        if (gt !== 'PLANE' && gt !== 'PLAN') {
          this.addDiagnostic(
            `extrude_face(): target face is non-planar (${gt}); only planar faces can be extruded`,
            span,
            'error'
          );
          return subject;
        }
      }

      let acc: Shape3D = subject.shape;
      const isPush = distVal < 0;
      const depth = Math.abs(distVal);
      const clearance = 0.05;

      const oc = getOC();
      for (const face of matched) {
        const { normal } = readFaceNormalAndCentroid(face);
        if (!isPush) {
          const vec = new Vector([normal[0] * depth, normal[1] * depth, normal[2] * depth]);
          let prism: Shape3D | null = null;
          const progress = new oc.Message_ProgressRange_1();
          let builder: ReturnType<typeof Object> | null = null;
          try {
            prism = basicFaceExtrusion(face, vec);
            this.track(prism);
            // Use direct BRepAlgoAPI_Fuse_3 with fuzzy tolerance and WITHOUT SimplifyResult,
            // because OCCT's ShapeUpgrade_UnifySameDomain (SimplifyResult) can deadlock in WASM
            // when merging a face prism across curved/filleted collar seams!
            const fuseBuilder = new oc.BRepAlgoAPI_Fuse_3(acc.wrapped, prism.wrapped, progress);
            builder = fuseBuilder;
            fuseBuilder.SetFuzzyValue(1e-3);
            fuseBuilder.Build(progress);
            const fused = cast(fuseBuilder.Shape()) as Shape3D;
            this.track(fused);
            // Unify coplanar adjacent walls ONLY when every face is elementary (no torus/BSpline
            // corner blends) so flat box/sketch extrusions leave ZERO residual seam edges while
            // double-filleted assemblies like motor_mount NEVER deadlock in WASM!
            let finalShape: Shape3D = fused;
            if (this.shapeIsSafeForUnify(fused)) {
              let unifier: InstanceType<typeof oc.ShapeUpgrade_UnifySameDomain_2> | null = null;
              try {
                unifier = new oc.ShapeUpgrade_UnifySameDomain_2(fused.wrapped, true, true, false);
                unifier.Build();
                const unified = cast(unifier.Shape()) as Shape3D;
                if (unified && !unified.isNull) {
                  this.track(unified);
                  finalShape = unified;
                }
              } catch {
                // Keep fused fallback if domain unification declines
              } finally {
                unifier?.delete?.();
              }
            }
            acc = finalShape;
          } finally {
            (builder as { delete?: () => void } | null)?.delete?.();
            progress.delete();
            vec.delete();
          }
        } else {
          const shiftedFace = face
            .clone()
            .translate(normal[0] * clearance, normal[1] * clearance, normal[2] * clearance) as Face;
          const vec = new Vector([
            -normal[0] * (depth + clearance),
            -normal[1] * (depth + clearance),
            -normal[2] * (depth + clearance),
          ]);
          const progress = new oc.Message_ProgressRange_1();
          let builder: ReturnType<typeof Object> | null = null;
          try {
            const prism = basicFaceExtrusion(shiftedFace, vec);
            this.track(prism);
            const cutBuilder = new oc.BRepAlgoAPI_Cut_3(acc.wrapped, prism.wrapped, progress);
            builder = cutBuilder;
            cutBuilder.SetFuzzyValue(1e-3);
            cutBuilder.Build(progress);
            const cutResult = cast(cutBuilder.Shape()) as Shape3D;
            this.track(cutResult);
            let finalCut: Shape3D = cutResult;
            if (this.shapeIsSafeForUnify(cutResult)) {
              let unifier: InstanceType<typeof oc.ShapeUpgrade_UnifySameDomain_2> | null = null;
              try {
                unifier = new oc.ShapeUpgrade_UnifySameDomain_2(cutResult.wrapped, true, true, false);
                unifier.Build();
                const unified = cast(unifier.Shape()) as Shape3D;
                if (unified && !unified.isNull) {
                  this.track(unified);
                  finalCut = unified;
                }
              } catch {
                // Keep cutResult fallback
              } finally {
                unifier?.delete?.();
              }
            }
            acc = finalCut;
          } finally {
            (builder as { delete?: () => void } | null)?.delete?.();
            progress.delete();
            vec.delete();
            shiftedFace.delete();
          }
        }
      }

      return {
        kind: 'solid',
        shape: acc,
        color: subject.color,
        opacity: subject.opacity,
        ...(subject.material !== undefined ? { material: subject.material } : {}),
        span: subject.span ?? span,
      };
    } catch (err) {
      const detail = formatOcctError(err);
      this.addDiagnostic(`extrude_face() failed: ${detail}`, span, 'error');
      return subject;
    } finally {
      for (const f of rawFaces) f.delete();
    }
  }

  private opLinearPattern(subject: SolidValue, args: EvaluatedArgs, span: Span): SolidValue {
    const count = Math.round(getNumberArg(args, ['count', 'n'], 0));
    if (count < 1 || count > MAX_LOOP_ITERATIONS) {
      throw new Error(`linear_pattern() count must be between 1 and ${MAX_LOOP_ITERATIONS}`);
    }
    const hasNamedCount = args.named.has('count') || args.named.has('n');
    const basePos = hasNamedCount ? 0 : 1;
    const dx = getNumberArg(args, ['dx', 'x', 'spacing'], basePos, 0);
    const dy = getNumberArg(args, ['dy', 'y'], basePos + 1, 0);
    const dz = getNumberArg(args, ['dz', 'z'], basePos + 2, 0);

    if (count === 1) return subject;

    const copies: SolidValue[] = [];
    for (let i = 0; i < count; i++) {
      const cloned =
        i === 0
          ? subject.shape.clone()
          : subject.shape.clone().translate(i * dx, i * dy, i * dz);
      copies.push(this.cloneWithMeta(subject, cloned));
    }
    return this.combineSolids(copies, span);
  }

  private opPolarPattern(subject: SolidValue, args: EvaluatedArgs, span: Span): SolidValue {
    const count = Math.round(getNumberArg(args, ['count', 'n'], 0));
    if (count < 1 || count > MAX_LOOP_ITERATIONS) {
      throw new Error(`polar_pattern() count must be between 1 and ${MAX_LOOP_ITERATIONS}`);
    }
    const hasNamedCount = args.named.has('count') || args.named.has('n');
    const basePos = hasNamedCount ? 0 : 1;
    const radius = getNumberArg(args, ['radius', 'r'], basePos, 0);
    const rawAxis = getNamedOrPositional(args, ['axis'], basePos + 1);
    const axis = (asKeywordOrString(rawAxis) ?? 'Z').toUpperCase();
    const totalAngle = getNumberArg(args, ['angle', 'a'], basePos + 2, 360);

    const axisDir: [number, number, number] =
      axis === 'X' ? [1, 0, 0] : axis === 'Y' ? [0, 1, 0] : [0, 0, 1];
    const radialOffset: [number, number, number] =
      axis === 'X'
        ? [0, radius, 0]
        : axis === 'Y'
          ? [radius, 0, 0]
          : [radius, 0, 0];

    const isFullCircle = Math.abs(totalAngle - 360) < 1e-4;
    const stepDeg =
      count === 1 ? 0 : isFullCircle ? 360 / count : totalAngle / (count - 1);

    const copies: SolidValue[] = [];
    for (let i = 0; i < count; i++) {
      let c = subject.shape.clone();
      if (radius !== 0) {
        c = c.translate(radialOffset[0], radialOffset[1], radialOffset[2]);
      }
      const deg = i * stepDeg;
      if (Math.abs(deg) > 1e-6) {
        c = c.rotate(deg, [0, 0, 0], axisDir);
      }
      copies.push(this.cloneWithMeta(subject, c));
    }

    return this.combineSolids(copies, span);
  }

  private opGridPattern(subject: SolidValue, args: EvaluatedArgs, _span: Span): SolidValue {
    const hasNamedCols =
      args.named.has('cols') ||
      args.named.has('nx') ||
      args.named.has('columns') ||
      args.named.has('count_x');
    const cols = getNumberArg(args, ['cols', 'nx', 'columns', 'count_x'], 0, 2);
    const p1 = hasNamedCols ? 0 : 1;

    const hasNamedRows =
      args.named.has('rows') || args.named.has('ny') || args.named.has('count_y');
    const rows = getNumberArg(args, ['rows', 'ny', 'count_y'], p1, 2);
    const p2 = p1 + (hasNamedRows ? 0 : 1);

    const hasNamedDx =
      args.named.has('dx') ||
      args.named.has('spacing_x') ||
      args.named.has('sx') ||
      args.named.has('step_x') ||
      args.named.has('pitch_x');
    const dx = getNumberArg(args, ['dx', 'spacing_x', 'sx', 'step_x', 'pitch_x'], p2, 10);
    const p3 = p2 + (hasNamedDx ? 0 : 1);

    const hasNamedDy =
      args.named.has('dy') ||
      args.named.has('spacing_y') ||
      args.named.has('sy') ||
      args.named.has('step_y') ||
      args.named.has('pitch_y');
    const dy = getNumberArg(args, ['dy', 'spacing_y', 'sy', 'step_y', 'pitch_y'], p3, dx);
    const p4 = p3 + (hasNamedDy ? 0 : 1);

    const center = getBoolArg(args, ['center', 'centered'], p4, false);

    const shape = makeGridPattern(subject.shape, { cols, rows, dx, dy, center });
    return this.cloneWithMeta(subject, shape);
  }

  private opSplitBodySolid(subject: SolidValue, args: EvaluatedArgs, _span: Span): SolidValue {
    let planeStr = asKeywordOrString(args.named.get('plane') ?? args.named.get('p'));
    let atVal = getOptionalNumberArg(args, ['at', 'offset', 'pos', 'z', 'y', 'x'], -1);
    let keepStr = asKeywordOrString(
      args.named.get('keep') ?? args.named.get('side') ?? args.named.get('half')
    );

    const planeKeywords = new Set(['XY', 'XZ', 'YZ', 'YX', 'ZX', 'ZY']);
    for (const pos of args.positional) {
      if (typeof pos === 'number' && Number.isFinite(pos) && atVal === undefined) {
        atVal = pos;
      } else {
        const s = asKeywordOrString(pos);
        if (s !== undefined) {
          if (planeStr === undefined && planeKeywords.has(s.trim().toUpperCase())) {
            planeStr = s;
          } else if (keepStr === undefined) {
            keepStr = s;
          }
        }
      }
    }

    const shape = opSplitBody(subject.shape, {
      plane: planeStr ?? 'XY',
      at: atVal ?? 0,
      keep: keepStr ?? 'below',
    });
    return this.cloneWithMeta(subject, shape);
  }

  private opDraftSolid(subject: SolidValue, args: EvaluatedArgs, span: Span): SolidValue {
    let angleDeg = getOptionalNumberArg(
      args,
      ['angle', 'a', 'deg', 'draft_angle', 'taper'],
      -1
    );
    let pullStr = asKeywordOrString(
      args.named.get('pull') ??
        args.named.get('dir') ??
        args.named.get('direction') ??
        args.named.get('axis') ??
        args.named.get('pull_dir')
    );
    let neutral = getOptionalNumberArg(
      args,
      ['neutral', 'neutral_plane', 'at', 'plane_at', 'offset'],
      -1
    );

    for (const pos of args.positional) {
      if (typeof pos === 'number' && Number.isFinite(pos)) {
        if (angleDeg === undefined) {
          angleDeg = pos;
        } else if (neutral === undefined) {
          neutral = pos;
        }
      } else {
        const s = asKeywordOrString(pos);
        if (s !== undefined && pullStr === undefined) {
          pullStr = s;
        }
      }
    }

    if (angleDeg === undefined) {
      angleDeg = 2;
    }

    try {
      const shape = makeDraft(subject.shape, {
        angleDeg,
        pullDir: pullStr ?? 'Z',
        neutral,
      });
      return this.cloneWithMeta(subject, shape);
    } catch (err) {
      const detail = formatOcctError(err);
      this.addDiagnostic(
        detail.startsWith('draft():') ? detail : `draft(): ${detail}`,
        span,
        'error'
      );
      return subject;
    }
  }

  private opColor(subject: SolidValue, args: EvaluatedArgs): SolidValue {
    const hex = getNamedOrPositional(args, ['hex', 'color', 'c'], 0);
    if (typeof hex !== 'string') {
      throw new Error('color() expects a hex color string (e.g. "#5b8def")');
    }
    const cloned = this.cloneWithMeta(subject, subject.shape.clone());
    cloned.color = hex;
    return cloned;
  }

  private opOpacity(subject: SolidValue, args: EvaluatedArgs): SolidValue {
    const val = getNumberArg(args, ['val', 'value', 'opacity', 'a', 'alpha'], 0);
    const cloned = this.cloneWithMeta(subject, subject.shape.clone());
    cloned.opacity = Math.min(1, Math.max(0, val));
    return cloned;
  }

  private opMaterial(subject: SolidValue, args: EvaluatedArgs, span: Span): SolidValue {
    const rawVal = getNamedOrPositional(args, ['material', 'mat', 'id', 'name', 'm'], 0);
    const rawName = asKeywordOrString(rawVal);
    const spec = resolveMaterialSpec(rawName);
    if (!spec) {
      const validIds = MATERIAL_LIST.map((m) => m.id).join(', ');
      this.addDiagnostic(
        `material(): unknown material "${String(rawName ?? rawVal ?? '')}". Valid materials: ${validIds}`,
        span,
        'warning'
      );
      return this.cloneWithMeta(subject, subject.shape.clone());
    }
    const replacingPreviousMaterial = subject.material !== undefined;
    const cloned = this.cloneWithMeta(subject, subject.shape.clone());
    cloned.material = spec.id;
    cloned.color = replacingPreviousMaterial
      ? spec.pbr.colorHex
      : subject.color || spec.pbr.colorHex;
    cloned.opacity = replacingPreviousMaterial
      ? spec.pbr.opacity
      : subject.opacity === 1
        ? spec.pbr.opacity
        : subject.opacity;
    return cloned;
  }

  // -------------------------------------------------------------------------
  // Persistent Parametric Assembly Mates
  // -------------------------------------------------------------------------

  private getAnchorBBox(rawAnchor: RuntimeValue | undefined, opName: string): BBox3D {
    if (isSolid(rawAnchor)) {
      return getTightShapeBBox(rawAnchor.shape);
    }
    if (Array.isArray(rawAnchor)) {
      const solids = flattenSolids(rawAnchor);
      if (solids.length > 0) {
        let minX = Infinity;
        let minY = Infinity;
        let minZ = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        let maxZ = -Infinity;
        for (const s of solids) {
          const b = getTightShapeBBox(s.shape);
          if (b.min[0] < minX) minX = b.min[0];
          if (b.min[1] < minY) minY = b.min[1];
          if (b.min[2] < minZ) minZ = b.min[2];
          if (b.max[0] > maxX) maxX = b.max[0];
          if (b.max[1] > maxY) maxY = b.max[1];
          if (b.max[2] > maxZ) maxZ = b.max[2];
        }
        return {
          min: [minX, minY, minZ],
          max: [maxX, maxY, maxZ],
          size: [maxX - minX, maxY - minY, maxZ - minZ],
        };
      }
    }
    throw new Error(`${opName}() expects an anchor solid (e.g. |> ${opName}(base))`);
  }

  private opSitOn(subject: SolidValue, args: EvaluatedArgs): SolidValue {
    const anchorNames = ['anchor', 'on', 'target', 'to', 'ref'];
    const hasNamedAnchor = anchorNames.some((n) => args.named.has(n));
    const rawAnchor = getNamedOrPositional(args, anchorNames, 0);
    const anchorBox = this.getAnchorBBox(rawAnchor, 'sit_on');
    const offsetPos = hasNamedAnchor ? 0 : 1;
    const offset = getNumberArg(args, ['offset', 'gap', 'clearance', 'dz', 'z'], offsetPos, 0);

    const subjectBox = getTightShapeBBox(subject.shape);
    const dz = anchorBox.max[2] - subjectBox.min[2] + offset;
    if (Math.abs(dz) < 1e-9) return subject;
    const moved = subject.shape.clone().translate(0, 0, dz);
    return this.cloneWithMeta(subject, moved);
  }

  private opAlignXY(subject: SolidValue, args: EvaluatedArgs): SolidValue {
    const anchorNames = ['anchor', 'to', 'target', 'on', 'ref'];
    const rawAnchor = getNamedOrPositional(args, anchorNames, 0);
    const anchorBox = this.getAnchorBBox(rawAnchor, 'align_xy');
    const extraDx = getNumberArg(args, ['dx', 'x'], -1, 0);
    const extraDy = getNumberArg(args, ['dy', 'y'], -1, 0);

    const subjectBox = getTightShapeBBox(subject.shape);
    const anchorCx = (anchorBox.min[0] + anchorBox.max[0]) * 0.5;
    const anchorCy = (anchorBox.min[1] + anchorBox.max[1]) * 0.5;
    const subjectCx = (subjectBox.min[0] + subjectBox.max[0]) * 0.5;
    const subjectCy = (subjectBox.min[1] + subjectBox.max[1]) * 0.5;

    const dx = anchorCx - subjectCx + extraDx;
    const dy = anchorCy - subjectCy + extraDy;
    if (Math.abs(dx) < 1e-9 && Math.abs(dy) < 1e-9) return subject;
    const moved = subject.shape.clone().translate(dx, dy, 0);
    return this.cloneWithMeta(subject, moved);
  }

  private opMateCenter(subject: SolidValue, args: EvaluatedArgs): SolidValue {
    const anchorNames = ['anchor', 'to', 'target', 'on', 'ref'];
    const rawAnchor = getNamedOrPositional(args, anchorNames, 0);
    const anchorBox = this.getAnchorBBox(rawAnchor, 'mate_center');

    const subjectBox = getTightShapeBBox(subject.shape);
    const anchorCx = (anchorBox.min[0] + anchorBox.max[0]) * 0.5;
    const anchorCy = (anchorBox.min[1] + anchorBox.max[1]) * 0.5;
    const anchorCz = (anchorBox.min[2] + anchorBox.max[2]) * 0.5;
    const subjectCx = (subjectBox.min[0] + subjectBox.max[0]) * 0.5;
    const subjectCy = (subjectBox.min[1] + subjectBox.max[1]) * 0.5;
    const subjectCz = (subjectBox.min[2] + subjectBox.max[2]) * 0.5;

    const dx = anchorCx - subjectCx;
    const dy = anchorCy - subjectCy;
    const dz = anchorCz - subjectCz;
    if (Math.abs(dx) < 1e-9 && Math.abs(dy) < 1e-9 && Math.abs(dz) < 1e-9) return subject;
    const moved = subject.shape.clone().translate(dx, dy, dz);
    return this.cloneWithMeta(subject, moved);
  }

  private opMateFlush(subject: SolidValue, args: EvaluatedArgs): SolidValue {
    const anchorNames = ['anchor', 'to', 'target', 'on', 'ref'];
    const faceNames = ['face', 'side', 'dir', 'direction'];
    const hasNamedAnchor = anchorNames.some((n) => args.named.has(n));
    const hasNamedFace = faceNames.some((n) => args.named.has(n));

    const rawAnchor = getNamedOrPositional(args, anchorNames, 0);
    const anchorBox = this.getAnchorBBox(rawAnchor, 'mate_flush');

    const facePos = hasNamedAnchor ? 0 : 1;
    const rawFace = getNamedOrPositional(args, faceNames, facePos);
    const face = (asKeywordOrString(rawFace) ?? 'top').trim().toLowerCase();

    const offsetPos = (hasNamedAnchor ? 0 : 1) + (hasNamedFace ? 0 : 1);
    const offset = getNumberArg(args, ['offset', 'gap', 'clearance'], offsetPos, 0);

    const subjectBox = getTightShapeBBox(subject.shape);
    let dx = 0;
    let dy = 0;
    let dz = 0;

    switch (face) {
      case 'top':
        dz = anchorBox.max[2] - subjectBox.min[2] + offset;
        break;
      case 'bottom':
        dz = anchorBox.min[2] - subjectBox.max[2] - offset;
        break;
      case 'right':
        dx = anchorBox.max[0] - subjectBox.min[0] + offset;
        break;
      case 'left':
        dx = anchorBox.min[0] - subjectBox.max[0] - offset;
        break;
      case 'back':
        dy = anchorBox.max[1] - subjectBox.min[1] + offset;
        break;
      case 'front':
        dy = anchorBox.min[1] - subjectBox.max[1] - offset;
        break;
      default:
        throw new Error(
          `mate_flush(): unknown face "${face}". Expected top, bottom, left, right, front, or back`
        );
    }

    if (Math.abs(dx) < 1e-9 && Math.abs(dy) < 1e-9 && Math.abs(dz) < 1e-9) return subject;
    const moved = subject.shape.clone().translate(dx, dy, dz);
    return this.cloneWithMeta(subject, moved);
  }
}

// ---------------------------------------------------------------------------
// Tessellation & Topological Metadata Extraction
// ---------------------------------------------------------------------------

function extractEdgePolyline(lines: number[], startVertex: number, vertexCount: number): number[] {
  const pts: number[] = [];
  const segCount = Math.floor(vertexCount / 2);
  for (let s = 0; s < segCount; s++) {
    const base = (startVertex + s * 2) * 3;
    const ax = lines[base];
    const ay = lines[base + 1];
    const az = lines[base + 2];
    const bx = lines[base + 3];
    const by = lines[base + 4];
    const bz = lines[base + 5];
    if (pts.length === 0) {
      pts.push(ax, ay, az, bx, by, bz);
    } else {
      const lx = pts[pts.length - 3];
      const ly = pts[pts.length - 2];
      const lz = pts[pts.length - 1];
      if (
        Math.abs(ax - lx) > 1e-4 ||
        Math.abs(ay - ly) > 1e-4 ||
        Math.abs(az - lz) > 1e-4
      ) {
        pts.push(ax, ay, az);
      }
      pts.push(bx, by, bz);
    }
  }
  return pts;
}

export function tessellateSolid(
  shape: Shape3D,
  meta: {
    id: string;
    name: string;
    color: string;
    opacity: number;
    material?: string;
    span?: Span;
  }
): TessellatedPart {
  // Note: replicad's BRepMesh_IncrementalMesh_2 takes angularTolerance in radians
  const mesh = shape.mesh({ tolerance: 0.1, angularTolerance: 0.25 });
  const edgeMesh = shape.meshEdges({ tolerance: 0.1, angularTolerance: 0.25 });

  const positions = new Float32Array(mesh.vertices);
  const normals = new Float32Array(mesh.normals);
  const indices = new Uint32Array(mesh.triangles);
  const triCountTotal = Math.floor(indices.length / 3);
  const triangleFaceIds = new Int32Array(triCountTotal);
  triangleFaceIds.fill(-1);

  const bbox = computeTightMeshBBox(positions, getShapeBBox(shape));

  // Map face hashCode -> mesh faceGroup
  const faceGroupMap = new Map<number, { start: number; count: number }>();
  for (const fg of mesh.faceGroups) {
    faceGroupMap.set(fg.faceId, { start: fg.start, count: fg.count });
  }

  const rawFaces = shape.faces;
  const faces: FaceMeta[] = [];
  // Build edgeHash -> adjacent face indices map so every edge can be classified as
  // 'seam' (1 face: cylinder seam), 'smooth' (G1 tangent fillet edge), or 'sharp' (filletable!).
  const edgeToFaceIndices = new Map<number, number[]>();

  try {
    for (let i = 0; i < rawFaces.length; i++) {
      const face = rawFaces[i];
      const group = faceGroupMap.get(face.hashCode);
      const triStart = group ? Math.floor(group.start / 3) : 0;
      const triCount = group ? Math.floor(group.count / 3) : 0;

      for (let t = triStart; t < triStart + triCount && t < triCountTotal; t++) {
        triangleFaceIds[t] = i;
      }

      const { normal, centroid } = readFaceNormalAndCentroid(face);
      let geomType = 'OTHER';
      try {
        geomType = String(face.geomType || 'OTHER');
      } catch {
        geomType = 'OTHER';
      }
      const semantic = classifyFaceSemantic(normal, centroid, bbox);

      faces.push({
        index: i,
        triStart,
        triCount,
        normal,
        centroid,
        geomType,
        semantic,
      });

      try {
        const fEdges = face.edges;
        for (const fe of fEdges) {
          const eh = fe.hashCode;
          let adj = edgeToFaceIndices.get(eh);
          if (!adj) {
            adj = [];
            edgeToFaceIndices.set(eh, adj);
          }
          if (!adj.includes(i)) adj.push(i);
          fe.delete();
        }
      } catch {
        // Ignore adjacency errors on degenerate faces
      }
    }

    // Map edge hashCode -> polyline points
    const edgePointsMap = new Map<number, number[]>();
    for (const eg of edgeMesh.edgeGroups) {
      const pts = extractEdgePolyline(edgeMesh.lines, eg.start, eg.count);
      if (pts.length >= 6) {
        edgePointsMap.set(eg.edgeId, pts);
      }
    }

    const rawEdges = shape.edges;
    const edges: EdgeMeta[] = [];

    for (let i = 0; i < rawEdges.length; i++) {
      const edge = rawEdges[i];
      try {
        let points = edgePointsMap.get(edge.hashCode);
        if (!points || points.length < 6) {
          points = [];
          try {
            const samples = 8;
            for (let s = 0; s <= samples; s++) {
              const p = edge.pointAt(s / samples);
              points.push(p.x, p.y, p.z);
              p.delete();
            }
          } catch {
            // Degenerate/seam edge without a 3D curve — skip cleanly
            continue;
          }
        }

        let midpoint: [number, number, number];
        let mpVec: Vector | null = null;
        try {
          mpVec = edge.pointAt(0.5);
          midpoint = mpVec.toTuple();
        } catch {
          const midIdx = Math.floor(points.length / 6) * 3;
          midpoint = [points[midIdx] ?? 0, points[midIdx + 1] ?? 0, points[midIdx + 2] ?? 0];
        }

        // Classify edge sharpness from exact adjacent face surface normals at edge midpoint
        let edgeKind: 'sharp' | 'smooth' | 'seam' = 'sharp';
        let dihedralDeg = 90;
        const adjFaces = edgeToFaceIndices.get(edge.hashCode);
        if (adjFaces && adjFaces.length < 2) {
          edgeKind = 'seam';
          dihedralDeg = 0;
        } else if (adjFaces && adjFaces.length >= 2 && mpVec) {
          try {
            const n0 = rawFaces[adjFaces[0]].normalAt(mpVec);
            const n1 = rawFaces[adjFaces[1]].normalAt(mpVec);
            const dot = Math.max(-1, Math.min(1, n0.x * n1.x + n0.y * n1.y + n0.z * n1.z));
            dihedralDeg = Math.round(((Math.acos(dot) * 180) / Math.PI) * 10) / 10;
            edgeKind = dihedralDeg < 5 ? 'smooth' : 'sharp';
            n0.delete();
            n1.delete();
          } catch {
            edgeKind = 'sharp';
          }
        }
        mpVec?.delete();

        let length = 0;
        try {
          length = edge.length;
          if (!Number.isFinite(length)) length = 0;
        } catch {
          length = 0;
        }

        let geomType = 'OTHER';
        try {
          geomType = String(edge.geomType || 'OTHER');
        } catch {
          geomType = 'OTHER';
        }
        const edgeBbox = getShapeBBox(edge);
        const semantic = classifyEdgeSemantic(edgeBbox, bbox);

        edges.push({
          index: i,
          points,
          midpoint,
          length,
          geomType,
          semantic,
          edgeKind,
          dihedralDeg,
        });
      } finally {
        edge.delete();
      }
    }

    let volumeMm3 = 0;
    try {
      const vol = measureVolume(shape);
      volumeMm3 = Number.isFinite(vol) ? Math.abs(vol) : 0;
    } catch {
      volumeMm3 = 0;
    }

    let surfaceAreaMm2 = 0;
    try {
      const area = measureArea(shape);
      surfaceAreaMm2 = Number.isFinite(area) ? Math.abs(area) : 0;
    } catch {
      surfaceAreaMm2 = 0;
    }

    return {
      id: meta.id,
      name: meta.name,
      color: meta.color,
      opacity: meta.opacity,
      ...(meta.material !== undefined ? { material: meta.material } : {}),
      positions,
      normals,
      indices,
      triangleFaceIds,
      faces,
      edges,
      bbox,
      volumeMm3,
      surfaceAreaMm2,
      span: meta.span,
    };
  } finally {
    for (const f of rawFaces) f.delete();
  }
}

// ---------------------------------------------------------------------------
// Public Program Evaluation API
// ---------------------------------------------------------------------------

export function evaluateProgram(
  source: string,
  options?: EvaluateOptions & { cache?: FormaBuildCache }
): EvaluateResult {
  const t0 = performance.now();
  const { program, diagnostics: parseDiagnostics } = parseForma(source);
  const tParse = performance.now();

  const useCache = options?.useCache !== false;
  const activeCache: FormaBuildCache | null = useCache
    ? (options?.cache ?? globalBuildCache)
    : null;

  const evaluator = new FormaEvaluator({
    importedAssets: options?.importedAssets,
    cache: activeCache,
  });
  const rootEnv = evaluator.createRootEnv();

  const explicitParts: RawPart[] = [];
  let lastImplicitSolid: RawPart | null = null;
  let colorCounter = 0;

  for (const stmt of program.statements) {
    const val = evaluator.evalStatement(stmt, rootEnv);

    if (stmt.type === 'PartDecl') {
      const solids = flattenSolids(val);
      if (solids.length > 0) {
        const solid = solids.length === 1 ? solids[0] : evaluator['combineSolids'](solids, stmt.span);
        const color =
          solid.color || DEFAULT_PART_COLORS[colorCounter++ % DEFAULT_PART_COLORS.length];
        explicitParts.push({
          name: stmt.name,
          shape: solid.shape,
          color,
          opacity: solid.opacity,
          ...(solid.material !== undefined ? { material: solid.material } : {}),
          span: stmt.span,
          cacheKey: solid.cacheKey,
        });
      }
    } else if (stmt.type === 'LetDecl' || stmt.type === 'ExprStmt') {
      const solids = flattenSolids(val);
      if (solids.length > 0) {
        const solid = solids.length === 1 ? solids[0] : evaluator['combineSolids'](solids, stmt.span);
        lastImplicitSolid = {
          name: 'model',
          shape: solid.shape,
          color: solid.color || DEFAULT_PART_COLORS[0],
          opacity: solid.opacity,
          ...(solid.material !== undefined ? { material: solid.material } : {}),
          span: stmt.span,
          cacheKey: solid.cacheKey,
        };
      }
    }
  }

  const rawParts: RawPart[] =
    explicitParts.length > 0
      ? explicitParts
      : lastImplicitSolid
        ? [lastImplicitSolid]
        : [];

  // Free all temporary WASM shapes except the returned rawParts
  const keepSet = new Set<unknown>(rawParts.map((p) => p.shape));
  evaluator.untrackAllExcept(keepSet);

  const tEval = performance.now();

  // Tessellate all output parts (reusing cached meshes when solid cacheKey matches)
  const parts: TessellatedPart[] = [];
  let faceCount = 0;
  let edgeCount = 0;
  let triangleCount = 0;

  for (let i = 0; i < rawParts.length; i++) {
    const rp = rawParts[i];
    const meta = {
      id: `${rp.name}_${i}`,
      name: rp.name,
      color: rp.color,
      opacity: rp.opacity,
      ...(rp.material !== undefined ? { material: rp.material } : {}),
      span: rp.span,
    };
    const meshKey = rp.cacheKey
      ? `mesh|${rp.cacheKey}|${rp.color}|${rp.opacity}|${rp.material ?? ''}`
      : null;

    try {
      let tess: TessellatedPart | undefined;
      if (activeCache && meshKey) {
        tess = activeCache.getMesh(meshKey, meta);
        if (tess && rp.material !== undefined) {
          tess.material = rp.material;
        }
      }
      if (!tess) {
        tess = tessellateSolid(rp.shape, meta);
        if (activeCache && meshKey) {
          activeCache.setMesh(meshKey, tess);
        }
      }
      parts.push(tess);
      faceCount += tess.faces.length;
      edgeCount += tess.edges.length;
      triangleCount += Math.floor(tess.indices.length / 3);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      evaluator.addDiagnostic(
        `Failed to tessellate part "${rp.name}": ${msg}`,
        rp.span ?? program.span
      );
    }
  }

  const tTess = performance.now();

  const stats: BuildStats = {
    parseMs: Math.round((tParse - t0) * 100) / 100,
    evalMs: Math.round((tEval - tParse) * 100) / 100,
    tessellateMs: Math.round((tTess - tEval) * 100) / 100,
    totalMs: Math.round((tTess - t0) * 100) / 100,
    partCount: parts.length,
    faceCount,
    edgeCount,
    triangleCount,
    cacheHits: evaluator.cacheHits,
  };

  return {
    parts,
    rawParts,
    diagnostics: [...parseDiagnostics, ...evaluator.diagnostics],
    stats,
  };
}

// ---------------------------------------------------------------------------
// Real CAD Export (STEP & STL)
// ---------------------------------------------------------------------------

export async function exportPartsToBytes(
  rawParts: { name: string; shape: Shape3D; color?: string; opacity?: number }[],
  format: 'step' | 'stl',
  partName?: string
): Promise<{ filename: string; data: Uint8Array }> {
  const selected = partName
    ? rawParts.filter((p) => p.name === partName)
    : rawParts;

  if (selected.length === 0) {
    throw new Error(
      partName
        ? `Part "${partName}" not found for export`
        : 'No solid geometry available to export'
    );
  }

  const baseName =
    partName ||
    (selected.length === 1 ? selected[0].name : 'forma_assembly');

  if (format === 'step') {
    // Use direct STEPControl_Writer via blobSTEP() instead of replicad's XCAF exportSTEP(),
    // because replicad@0.20.1's exportSTEP() double-registers XSControl_WorkSession in
    // FinalizationRegistry, corrupting WASM heap upon subsequent GC!
    let blob: Blob;
    if (selected.length === 1) {
      blob = selected[0].shape.blobSTEP();
    } else {
      const comp = makeCompound(selected.map((p) => p.shape.clone())) as Shape3D;
      try {
        blob = comp.blobSTEP();
      } finally {
        comp.delete();
      }
    }
    const buf = await blob.arrayBuffer();
    return {
      filename: `${baseName}.step`,
      data: new Uint8Array(buf),
    };
  }

  // STL export
  let blob: Blob;
  if (selected.length === 1) {
    blob = selected[0].shape.blobSTL({
      tolerance: 0.05,
      angularTolerance: 0.2,
      binary: true,
    });
  } else {
    const comp = makeCompound(selected.map((p) => p.shape.clone())) as Shape3D;
    try {
      blob = comp.blobSTL({
        tolerance: 0.05,
        angularTolerance: 0.2,
        binary: true,
      });
    } finally {
      comp.delete();
    }
  }

  const buf = await blob.arrayBuffer();
  return {
    filename: `${baseName}.stl`,
    data: new Uint8Array(buf),
  };
}
