import type { TessellatedPart } from '../kernel/types';
import type { ProjectedSegment2D } from './export2d';

export type HlrView = 'top' | 'front' | 'right' | 'iso';

export interface HlrStats {
  totalSegments: number;
  visibleCount: number;
  hiddenCount: number;
  hlrMs: number;
}

export interface HlrProjectionResult {
  view: HlrView;
  visible: ProjectedSegment2D[];
  hidden: ProjectedSegment2D[];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  width: number;
  height: number;
  stats: HlrStats;
}

export type SectionAxis = 'X' | 'Y' | 'Z';

export interface SectionPartSlice {
  partIndex: number;
  id: string;
  name: string;
  cutOutline: ProjectedSegment2D[];
  hatchSegments: ProjectedSegment2D[];
  hatchAngleDeg: number;
}

export interface SectionSliceOptions {
  /** Axis normal to the cutting plane (default 'Y' for standard Front Section A-A) */
  axis?: SectionAxis;
  /** Coordinate along `axis` for the cutting plane (defaults to assembly midpoint) */
  cutCoord?: number;
  /** Hatch line spacing in model millimeters (defaults to adaptive spacing from section size) */
  hatchSpacingMm?: number;
}

export interface SectionSliceResult {
  axis: SectionAxis;
  cutCoord: number;
  parts: SectionPartSlice[];
  cutOutline: ProjectedSegment2D[];
  hatchSegments: ProjectedSegment2D[];
  backgroundEdges: ProjectedSegment2D[];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  width: number;
  height: number;
  sliceMs: number;
}

// ============================================================================
// Exact Orthonormal Projection Bases (100% aligned with export2d.ts & drawingSheet.ts)
// ============================================================================

const ISO_COS_AZ = Math.SQRT1_2; // cos(45°) = 1 / sqrt(2)
const ISO_INV_SQRT6 = 1 / Math.sqrt(6); // sin(45°) * sin(35.264°)
const ISO_COS_EL = Math.sqrt(2 / 3); // cos(35.264°)
const ISO_INV_SQRT3 = 1 / Math.sqrt(3); // view depth axis (+X, -Y, +Z) / sqrt(3)

/** 0.01 mm deduplication tolerance -> 100 quantized units per mm (matches export2d.ts) */
const DEDUP_SCALE = 100;

/** Minimum double-area in 2D mm² to consider a projected triangle non-degenerate */
const TRI_DET_EPS = 1e-6;

/** Small barycentric margin preventing rays from leaking through shared mesh seams */
const BARY_EPS = 1e-5;

/** Flat triangle stride in Float64Array */
const TRI_STRIDE = 16;
// Layout per triangle i (base = i * 16):
//  0: u0,  1: v0,  2: d0
//  3: e0u, 4: e0v, 5: dd1 (d1 - d0)
//  6: e1u, 7: e1v, 8: dd2 (d2 - d0)
//  9: invDet
// 10: minU, 11: maxU, 12: minV, 13: maxV
// 14: minD, 15: maxD

const BVH_LEAF_SIZE = 8;
const BVH_MAX_DEPTH = 60;
const NODE_BOUNDS_STRIDE = 5; // [minU, maxU, minV, maxV, maxD]
const MAX_SEGMENT_CANDIDATES = 64;

/** Smooth dihedral cosine bounds for curved-surface silhouette extraction (dihedral in ~0.26°..30°) */
const SILHOUETTE_MIN_COS = Math.cos((30 * Math.PI) / 180); // ~0.8660254
const SILHOUETTE_MAX_COS = 0.99999;
const VERT_WELD_SCALE = 1e4;

const HLR_CACHE_LIMIT = 32;
const SECTION_CACHE_LIMIT = 16;
const SMOOTH_EDGE_CACHE_LIMIT = 64;

function quantize(v: number): number {
  const q = Math.round(v * DEDUP_SCALE);
  return q === 0 ? 0 : q;
}

function makeCanonicalSegmentKey(
  x1: number,
  y1: number,
  x2: number,
  y2: number
): string | null {
  const qx1 = quantize(x1);
  const qy1 = quantize(y1);
  const qx2 = quantize(x2);
  const qy2 = quantize(y2);
  if (qx1 === qx2 && qy1 === qy2) return null;
  if (qx1 < qx2 || (qx1 === qx2 && qy1 <= qy2)) {
    return `${qx1},${qy1}|${qx2},${qy2}`;
  }
  return `${qx2},${qy2}|${qx1},${qy1}`;
}

/**
 * Project a 3D CAD point (Z-up, millimeters) into view coordinates `(u, v, depth)`
 * where `+u` is right, `+v` is up, and larger `depth` is closer to the viewer.
 */
function projectPoint3D(
  x: number,
  y: number,
  z: number,
  view: HlrView
): [number, number, number] {
  switch (view) {
    case 'top':
      return [x, y, z];
    case 'front':
      return [x, z, -y];
    case 'right':
      return [y, z, x];
    case 'iso':
      return [
        (x + y) * ISO_COS_AZ,
        (-x + y) * ISO_INV_SQRT6 + z * ISO_COS_EL,
        (x - y + z) * ISO_INV_SQRT3,
      ];
  }
}

function getViewDirection(view: HlrView): readonly [number, number, number] {
  switch (view) {
    case 'top':
      return [0, 0, 1];
    case 'front':
      return [0, -1, 0];
    case 'right':
      return [1, 0, 0];
    case 'iso':
      return [ISO_INV_SQRT3, -ISO_INV_SQRT3, ISO_INV_SQRT3];
  }
}

function nextPow2(n: number): number {
  let p = 16;
  while (p < n) p <<= 1;
  return p;
}

// ============================================================================
// Fast Parts Fingerprinting & View-Independent Smooth-Edge Table (for Silhouettes)
// ============================================================================

function hashFloat32(arr: Float32Array | undefined, seed: number): number {
  if (!arr || arr.length === 0) return seed;
  let h = seed >>> 0;
  const len = arr.length;
  h = Math.imul(h ^ len, 16777619) >>> 0;
  const step = Math.max(1, Math.floor(len / 40));
  for (let i = 0; i < len; i += step) {
    const v = arr[i];
    const q = Number.isFinite(v) ? Math.round(v * 1e4) | 0 : 0x7fffffff;
    h = Math.imul(h ^ q, 16777619) >>> 0;
  }
  const last = arr[len - 1];
  h = Math.imul(h ^ (Number.isFinite(last) ? Math.round(last * 1e4) | 0 : 0x7fffffff), 16777619) >>> 0;
  return h;
}

function hashUint32(arr: Uint32Array | undefined, seed: number): number {
  if (!arr || arr.length === 0) return seed;
  let h = seed >>> 0;
  const len = arr.length;
  h = Math.imul(h ^ len, 16777619) >>> 0;
  const step = Math.max(1, Math.floor(len / 40));
  for (let i = 0; i < len; i += step) {
    h = Math.imul(h ^ (arr[i] | 0), 16777619) >>> 0;
  }
  h = Math.imul(h ^ (arr[len - 1] | 0), 16777619) >>> 0;
  return h;
}

function computePartMeshKey(part: TessellatedPart): string {
  const pos = part.positions;
  const idx = part.indices;
  const hPos = hashFloat32(pos, 2166136261);
  const hIdx = hashUint32(idx, 2166136261);
  return `${pos ? pos.length : 0}:${idx ? idx.length : 0}:${hPos.toString(36)}:${hIdx.toString(36)}`;
}

function computeHlrPartsFingerprint(parts: TessellatedPart[]): string {
  if (parts.length === 0) return 'empty';
  let h = 2166136261 >>> 0;
  const tokens: string[] = [];
  for (let p = 0; p < parts.length; p++) {
    const part = parts[p];
    const meshKey = computePartMeshKey(part);
    const edges = Array.isArray(part.edges) ? part.edges : [];
    let eHash = (2166136261 ^ edges.length) >>> 0;
    const eStep = Math.max(1, Math.floor(edges.length / 24));
    for (let e = 0; e < edges.length; e += eStep) {
      const edge = edges[e];
      if (!edge || !Array.isArray(edge.points)) continue;
      const pts = edge.points;
      const kindCode = edge.edgeKind === 'seam' ? 1 : edge.edgeKind === 'smooth' ? 2 : 3;
      eHash = Math.imul(eHash ^ pts.length ^ (kindCode << 24), 16777619) >>> 0;
      if (pts.length >= 6) {
        const pStep = Math.max(1, Math.floor(pts.length / 12));
        for (let k = 0; k < pts.length; k += pStep) {
          const v = pts[k];
          eHash = Math.imul(eHash ^ (Number.isFinite(v) ? Math.round(v * 1e3) | 0 : 0), 16777619) >>> 0;
        }
        const tail = pts[pts.length - 1];
        eHash = Math.imul(eHash ^ (Number.isFinite(tail) ? Math.round(tail * 1e3) | 0 : 0), 16777619) >>> 0;
      }
    }
    h = Math.imul(h ^ eHash, 16777619) >>> 0;
    tokens.push(`${part.id ?? p}|${part.name ?? ''}|${meshKey}|${edges.length}:${eHash.toString(36)}`);
  }
  return `${parts.length}:${h.toString(36)}:${tokens.join(';')}`;
}

/**
 * View-independent table of smooth curved-surface shared edges for a part.
 * For purely planar boxes/prisms `count === 0`, making per-view silhouette checks O(1).
 * Layout per smooth edge i:
 *  - `coords[i * 6 + 0..5]`: [ax, ay, az, bx, by, bz]
 *  - `normals[i * 6 + 0..5]`: [n0x, n0y, n0z, n1x, n1y, n1z]
 */
interface PartSmoothEdgeTable {
  count: number;
  coords: Float32Array;
  normals: Float32Array;
}

const _smoothEdgeByRef = new WeakMap<Float32Array, { key: string; table: PartSmoothEdgeTable }>();
const _smoothEdgeLru = new Map<string, PartSmoothEdgeTable>();

function buildPartSmoothEdgeTable(part: TessellatedPart): PartSmoothEdgeTable {
  const pos = part.positions;
  const idx = part.indices;
  if (!pos || !idx || pos.length < 9 || idx.length < 6) {
    return { count: 0, coords: new Float32Array(0), normals: new Float32Array(0) };
  }

  const rawVertCount = Math.floor(pos.length / 3);
  const triCount = Math.floor(idx.length / 3);

  // 1. Weld coincident split-face vertices to 1e-4 mm via open-addressed TypedArray table
  const vCap = nextPow2(Math.max(16, rawVertCount * 2));
  const vMask = vCap - 1;
  const vQx = new Int32Array(vCap);
  const vQy = new Int32Array(vCap);
  const vQz = new Int32Array(vCap);
  const vCanon = new Int32Array(vCap).fill(-1);
  const rawToCanon = new Int32Array(rawVertCount).fill(-1);
  let canonCount = 0;

  const resolveVert = (rawIdx: number): number => {
    const cached = rawToCanon[rawIdx];
    if (cached !== -1) return cached;
    const o = rawIdx * 3;
    const qx = Math.round(pos[o] * VERT_WELD_SCALE) | 0;
    const qy = Math.round(pos[o + 1] * VERT_WELD_SCALE) | 0;
    const qz = Math.round(pos[o + 2] * VERT_WELD_SCALE) | 0;
    let slot =
      (Math.imul(qx, 73856093) ^ Math.imul(qy, 19349663) ^ Math.imul(qz, 83492791)) & vMask;
    while (true) {
      const existing = vCanon[slot];
      if (existing === -1) {
        const id = canonCount++;
        vQx[slot] = qx;
        vQy[slot] = qy;
        vQz[slot] = qz;
        vCanon[slot] = id;
        rawToCanon[rawIdx] = id;
        return id;
      }
      if (vQx[slot] === qx && vQy[slot] === qy && vQz[slot] === qz) {
        rawToCanon[rawIdx] = existing;
        return existing;
      }
      slot = (slot + 1) & vMask;
    }
  };

  // 2. Open-addressed undirected edge table recording adjacent triangles (up to 2)
  const eCap = nextPow2(Math.max(32, triCount * 4));
  const eMask = eCap - 1;
  const eLo = new Int32Array(eCap).fill(-1);
  const eHi = new Int32Array(eCap);
  const eTri0 = new Int32Array(eCap);
  const eTri1 = new Int32Array(eCap).fill(-1);
  const eCount = new Uint8Array(eCap);
  const eRawA = new Int32Array(eCap);
  const eRawB = new Int32Array(eCap);
  const usedSlots = new Int32Array(triCount * 3);
  let usedCount = 0;

  const triNx = new Float32Array(triCount);
  const triNy = new Float32Array(triCount);
  const triNz = new Float32Array(triCount);

  const registerEdge = (cA: number, cB: number, rA: number, rB: number, triIdx: number): void => {
    if (cA === cB) return;
    const lo = cA < cB ? cA : cB;
    const hi = cA < cB ? cB : cA;
    let slot = (Math.imul(lo, 2654435761) ^ Math.imul(hi, 2246822519)) & eMask;
    while (true) {
      const curLo = eLo[slot];
      if (curLo === -1) {
        eLo[slot] = lo;
        eHi[slot] = hi;
        eTri0[slot] = triIdx;
        eCount[slot] = 1;
        eRawA[slot] = rA;
        eRawB[slot] = rB;
        usedSlots[usedCount++] = slot;
        return;
      }
      if (curLo === lo && eHi[slot] === hi) {
        const prev = eCount[slot];
        if (prev === 1) {
          eTri1[slot] = triIdx;
          eCount[slot] = 2;
        } else if (prev < 255) {
          eCount[slot] = prev + 1;
        }
        return;
      }
      slot = (slot + 1) & eMask;
    }
  };

  for (let t = 0; t < triCount; t++) {
    const tOff = t * 3;
    const i0 = idx[tOff];
    const i1 = idx[tOff + 1];
    const i2 = idx[tOff + 2];
    if (i0 >= rawVertCount || i1 >= rawVertCount || i2 >= rawVertCount) continue;

    const x0 = pos[i0 * 3], y0 = pos[i0 * 3 + 1], z0 = pos[i0 * 3 + 2];
    const x1 = pos[i1 * 3], y1 = pos[i1 * 3 + 1], z1 = pos[i1 * 3 + 2];
    const x2 = pos[i2 * 3], y2 = pos[i2 * 3 + 1], z2 = pos[i2 * 3 + 2];
    if (
      !Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(z0) ||
      !Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(z1) ||
      !Number.isFinite(x2) || !Number.isFinite(y2) || !Number.isFinite(z2)
    ) {
      continue;
    }

    const e1x = x1 - x0, e1y = y1 - y0, e1z = z1 - z0;
    const e2x = x2 - x0, e2y = y2 - y0, e2z = z2 - z0;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const nLenSq = nx * nx + ny * ny + nz * nz;
    if (nLenSq <= 1e-20) continue;

    const invN = 1 / Math.sqrt(nLenSq);
    triNx[t] = nx * invN;
    triNy[t] = ny * invN;
    triNz[t] = nz * invN;

    const c0 = resolveVert(i0);
    const c1 = resolveVert(i1);
    const c2 = resolveVert(i2);
    registerEdge(c0, c1, i0, i1, t);
    registerEdge(c1, c2, i1, i2, t);
    registerEdge(c2, c0, i2, i0, t);
  }

  // 3. Retain strictly smooth curved manifold edges (0.866 < dot(n0, n1) < 0.99999)
  //    Excludes both coplanar flat-face diagonals (dot == 1) and sharp creases (already in part.edges).
  const smoothSlots: number[] = [];
  for (let i = 0; i < usedCount; i++) {
    const slot = usedSlots[i];
    if (eCount[slot] !== 2) continue;
    const t0 = eTri0[slot];
    const t1 = eTri1[slot];
    const dot =
      triNx[t0] * triNx[t1] + triNy[t0] * triNy[t1] + triNz[t0] * triNz[t1];
    if (dot > SILHOUETTE_MIN_COS && dot < SILHOUETTE_MAX_COS) {
      smoothSlots.push(slot);
    }
  }

  const count = smoothSlots.length;
  if (count === 0) {
    return { count: 0, coords: new Float32Array(0), normals: new Float32Array(0) };
  }

  const coords = new Float32Array(count * 6);
  const normals = new Float32Array(count * 6);
  for (let i = 0; i < count; i++) {
    const slot = smoothSlots[i];
    const rA = eRawA[slot] * 3;
    const rB = eRawB[slot] * 3;
    const t0 = eTri0[slot];
    const t1 = eTri1[slot];
    const o = i * 6;
    coords[o] = pos[rA];
    coords[o + 1] = pos[rA + 1];
    coords[o + 2] = pos[rA + 2];
    coords[o + 3] = pos[rB];
    coords[o + 4] = pos[rB + 1];
    coords[o + 5] = pos[rB + 2];

    normals[o] = triNx[t0];
    normals[o + 1] = triNy[t0];
    normals[o + 2] = triNz[t0];
    normals[o + 3] = triNx[t1];
    normals[o + 4] = triNy[t1];
    normals[o + 5] = triNz[t1];
  }

  return { count, coords, normals };
}

function getOrBuildPartSmoothEdgeTable(part: TessellatedPart): PartSmoothEdgeTable {
  const pos = part.positions;
  if (!pos || pos.length < 9) {
    return { count: 0, coords: new Float32Array(0), normals: new Float32Array(0) };
  }
  const key = computePartMeshKey(part);
  const byRef = _smoothEdgeByRef.get(pos);
  if (byRef && byRef.key === key) {
    return byRef.table;
  }
  const cached = _smoothEdgeLru.get(key);
  if (cached) {
    _smoothEdgeLru.delete(key);
    _smoothEdgeLru.set(key, cached);
    _smoothEdgeByRef.set(pos, { key, table: cached });
    return cached;
  }
  const table = buildPartSmoothEdgeTable(part);
  _smoothEdgeLru.set(key, table);
  if (_smoothEdgeLru.size > SMOOTH_EDGE_CACHE_LIMIT) {
    const oldest = _smoothEdgeLru.keys().next().value;
    if (oldest !== undefined) _smoothEdgeLru.delete(oldest);
  }
  _smoothEdgeByRef.set(pos, { key, table });
  return table;
}

const _hlrViewCache = new Map<string, HlrProjectionResult>();
const _sectionSliceCache = new Map<string, SectionSliceResult>();

function computeAssemblyDiag(parts: TessellatedPart[]): number {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (const part of parts) {
    if (!part) continue;
    const min = part.bbox?.min;
    const max = part.bbox?.max;
    if (
      min &&
      max &&
      Number.isFinite(min[0]) &&
      Number.isFinite(min[1]) &&
      Number.isFinite(min[2]) &&
      Number.isFinite(max[0]) &&
      Number.isFinite(max[1]) &&
      Number.isFinite(max[2])
    ) {
      if (min[0] < minX) minX = min[0];
      if (min[1] < minY) minY = min[1];
      if (min[2] < minZ) minZ = min[2];
      if (max[0] > maxX) maxX = max[0];
      if (max[1] > maxY) maxY = max[1];
      if (max[2] > maxZ) maxZ = max[2];
      continue;
    }

    const pos = part.positions;
    if (pos && pos.length >= 3) {
      for (let i = 0; i < pos.length; i += 3) {
        const x = pos[i];
        const y = pos[i + 1];
        const z = pos[i + 2];
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (z < minZ) minZ = z;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        if (z > maxZ) maxZ = z;
      }
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(maxX)) {
    return 100;
  }
  const diag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
  return diag > 1e-6 ? diag : 100;
}

// ============================================================================
// Flat-Array 2D Screen-Space BVH with Depth-Max Pruning
// ============================================================================

class ScreenBvh2D {
  readonly triCount: number;
  private readonly triData: Float64Array;
  private readonly triIndices: Int32Array;
  private readonly nodeBounds: Float64Array;
  private readonly nodeLeft: Int32Array;
  private readonly nodeRight: Int32Array;
  private readonly nodeCount: Int32Array;
  private readonly queryStack: Int32Array;
  private readonly candTris: Int32Array;
  private totalNodes = 0;

  constructor(triData: Float64Array, triCount: number) {
    this.triCount = triCount;
    this.triData = triData;
    this.triIndices = new Int32Array(triCount);
    this.queryStack = new Int32Array(128);
    this.candTris = new Int32Array(MAX_SEGMENT_CANDIDATES);

    if (triCount === 0) {
      this.nodeBounds = new Float64Array(0);
      this.nodeLeft = new Int32Array(0);
      this.nodeRight = new Int32Array(0);
      this.nodeCount = new Int32Array(0);
      return;
    }

    const centU = new Float64Array(triCount);
    const centV = new Float64Array(triCount);
    for (let i = 0; i < triCount; i++) {
      this.triIndices[i] = i;
      const base = i * TRI_STRIDE;
      centU[i] = 0.5 * (triData[base + 10] + triData[base + 11]);
      centV[i] = 0.5 * (triData[base + 12] + triData[base + 13]);
    }

    const maxNodes = Math.max(1, 2 * triCount);
    this.nodeBounds = new Float64Array(maxNodes * NODE_BOUNDS_STRIDE);
    this.nodeLeft = new Int32Array(maxNodes);
    this.nodeRight = new Int32Array(maxNodes);
    this.nodeCount = new Int32Array(maxNodes);

    this.buildNode(0, triCount, 0, centU, centV);
  }

  private buildNode(
    start: number,
    count: number,
    depth: number,
    centU: Float64Array,
    centV: Float64Array
  ): number {
    const nodeIdx = this.totalNodes++;
    const triData = this.triData;
    const indices = this.triIndices;

    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    let maxD = -Infinity;

    let cMinU = Infinity;
    let cMaxU = -Infinity;
    let cMinV = Infinity;
    let cMaxV = -Infinity;

    const end = start + count;
    for (let i = start; i < end; i++) {
      const tIdx = indices[i];
      const base = tIdx * TRI_STRIDE;
      const tMinU = triData[base + 10];
      const tMaxU = triData[base + 11];
      const tMinV = triData[base + 12];
      const tMaxV = triData[base + 13];
      const tMaxD = triData[base + 15];

      if (tMinU < minU) minU = tMinU;
      if (tMaxU > maxU) maxU = tMaxU;
      if (tMinV < minV) minV = tMinV;
      if (tMaxV > maxV) maxV = tMaxV;
      if (tMaxD > maxD) maxD = tMaxD;

      const cu = centU[tIdx];
      const cv = centV[tIdx];
      if (cu < cMinU) cMinU = cu;
      if (cu > cMaxU) cMaxU = cu;
      if (cv < cMinV) cMinV = cv;
      if (cv > cMaxV) cMaxV = cv;
    }

    const bOff = nodeIdx * NODE_BOUNDS_STRIDE;
    this.nodeBounds[bOff] = minU;
    this.nodeBounds[bOff + 1] = maxU;
    this.nodeBounds[bOff + 2] = minV;
    this.nodeBounds[bOff + 3] = maxV;
    this.nodeBounds[bOff + 4] = maxD;

    const extU = cMaxU - cMinU;
    const extV = cMaxV - cMinV;

    if (count <= BVH_LEAF_SIZE || depth >= BVH_MAX_DEPTH || (extU < 1e-9 && extV < 1e-9)) {
      this.nodeLeft[nodeIdx] = start;
      this.nodeRight[nodeIdx] = -1;
      this.nodeCount[nodeIdx] = count;
      return nodeIdx;
    }

    const splitU = extU >= extV;
    const splitVal = splitU ? 0.5 * (cMinU + cMaxU) : 0.5 * (cMinV + cMaxV);
    const centArr = splitU ? centU : centV;

    // In-place Hoare-like partition
    let lo = start;
    let hi = end - 1;
    while (lo <= hi) {
      if (centArr[indices[lo]] < splitVal) {
        lo++;
      } else {
        const tmp = indices[lo];
        indices[lo] = indices[hi];
        indices[hi] = tmp;
        hi--;
      }
    }

    let leftCount = lo - start;
    if (leftCount === 0 || leftCount === count) {
      leftCount = count >> 1;
    }

    this.nodeCount[nodeIdx] = 0;
    const leftChild = this.buildNode(start, leftCount, depth + 1, centU, centV);
    const rightChild = this.buildNode(start + leftCount, count - leftCount, depth + 1, centU, centV);
    this.nodeLeft[nodeIdx] = leftChild;
    this.nodeRight[nodeIdx] = rightChild;
    return nodeIdx;
  }

  /**
   * Returns true iff any projected triangle covers screen point `(u, v)` at a depth
   * strictly greater than `depthThreshold` (i.e. strictly in front of the query point).
   */
  isOccluded(u: number, v: number, depthThreshold: number): boolean {
    if (this.triCount === 0) return false;

    const bounds = this.nodeBounds;
    // Root quick-reject
    if (
      bounds[4] <= depthThreshold ||
      u < bounds[0] ||
      u > bounds[1] ||
      v < bounds[2] ||
      v > bounds[3]
    ) {
      return false;
    }

    const stack = this.queryStack;
    const nodeLeft = this.nodeLeft;
    const nodeRight = this.nodeRight;
    const nodeCount = this.nodeCount;
    const triData = this.triData;
    const indices = this.triIndices;

    let sp = 0;
    stack[sp++] = 0;

    while (sp > 0) {
      const nodeIdx = stack[--sp];
      const count = nodeCount[nodeIdx];

      if (count > 0) {
        const start = nodeLeft[nodeIdx];
        const end = start + count;
        for (let i = start; i < end; i++) {
          const base = indices[i] * TRI_STRIDE;
          const maxD = triData[base + 15];
          if (maxD <= depthThreshold) continue;
          if (
            u < triData[base + 10] ||
            u > triData[base + 11] ||
            v < triData[base + 12] ||
            v > triData[base + 13]
          ) {
            continue;
          }

          const u0 = triData[base];
          const v0 = triData[base + 1];
          const e0u = triData[base + 3];
          const e0v = triData[base + 4];
          const e1u = triData[base + 6];
          const e1v = triData[base + 7];
          const invDet = triData[base + 9];

          const pu = u - u0;
          const pv = v - v0;
          const b1 = (pu * e1v - pv * e1u) * invDet;
          if (b1 < -BARY_EPS || b1 > 1 + BARY_EPS) continue;
          const b2 = (e0u * pv - e0v * pu) * invDet;
          if (b2 < -BARY_EPS || b1 + b2 > 1 + BARY_EPS) continue;

          let triDepth = triData[base + 2] + b1 * triData[base + 5] + b2 * triData[base + 8];
          const minD = triData[base + 14];
          if (triDepth > maxD) triDepth = maxD;
          if (triDepth < minD) triDepth = minD;
          if (triDepth > depthThreshold) {
            return true;
          }
        }
      } else {
        const leftIdx = nodeLeft[nodeIdx];
        const rightIdx = nodeRight[nodeIdx];
        const lOff = leftIdx * NODE_BOUNDS_STRIDE;
        const rOff = rightIdx * NODE_BOUNDS_STRIDE;

        const lMaxD = bounds[lOff + 4];
        const rMaxD = bounds[rOff + 4];

        const hitL =
          lMaxD > depthThreshold &&
          u >= bounds[lOff] &&
          u <= bounds[lOff + 1] &&
          v >= bounds[lOff + 2] &&
          v <= bounds[lOff + 3];

        const hitR =
          rMaxD > depthThreshold &&
          u >= bounds[rOff] &&
          u <= bounds[rOff + 1] &&
          v >= bounds[rOff + 2] &&
          v <= bounds[rOff + 3];

        if (hitL && hitR) {
          // Visit child with larger maxDepth first for faster early exit
          if (lMaxD >= rMaxD) {
            stack[sp++] = rightIdx;
            stack[sp++] = leftIdx;
          } else {
            stack[sp++] = leftIdx;
            stack[sp++] = rightIdx;
          }
        } else if (hitL) {
          stack[sp++] = leftIdx;
        } else if (hitR) {
          stack[sp++] = rightIdx;
        }
      }
    }

    return false;
  }

  /**
   * Collects all BVH triangles overlapping a segment's 2D AABB `[minU..maxU] x [minV..maxV]`
   * whose maximum depth exceeds `minDepthThreshold`.
   *
   * Returns:
   *  - `0` when NO triangle can possibly occlude any point along the segment (instant O(1) visible!)
   *  - `1..MAX_SEGMENT_CANDIDATES` when all candidate triangles fit in the flat L1 scratch buffer
   *  - `-1` when a long spanning segment overlaps > MAX_SEGMENT_CANDIDATES triangles (fall back to `isOccluded`)
   */
  collectSegmentCandidates(
    minU: number,
    maxU: number,
    minV: number,
    maxV: number,
    minDepthThreshold: number
  ): number {
    if (this.triCount === 0) return 0;

    const bounds = this.nodeBounds;
    // Root quick-reject: minD > rootMaxD or completely outside screen bounds
    if (
      bounds[4] <= minDepthThreshold ||
      maxU < bounds[0] ||
      minU > bounds[1] ||
      maxV < bounds[2] ||
      minV > bounds[3]
    ) {
      return 0;
    }

    const stack = this.queryStack;
    const nodeLeft = this.nodeLeft;
    const nodeRight = this.nodeRight;
    const nodeCount = this.nodeCount;
    const triData = this.triData;
    const indices = this.triIndices;
    const cands = this.candTris;

    let candCount = 0;
    let sp = 0;
    stack[sp++] = 0;

    while (sp > 0) {
      const nodeIdx = stack[--sp];
      const count = nodeCount[nodeIdx];

      if (count > 0) {
        const start = nodeLeft[nodeIdx];
        const end = start + count;
        for (let i = start; i < end; i++) {
          const tIdx = indices[i];
          const base = tIdx * TRI_STRIDE;
          if (triData[base + 15] <= minDepthThreshold) continue;
          if (
            maxU < triData[base + 10] ||
            minU > triData[base + 11] ||
            maxV < triData[base + 12] ||
            minV > triData[base + 13]
          ) {
            continue;
          }
          if (candCount >= MAX_SEGMENT_CANDIDATES) {
            return -1;
          }
          cands[candCount++] = base;
        }
      } else {
        const leftIdx = nodeLeft[nodeIdx];
        const rightIdx = nodeRight[nodeIdx];
        const lOff = leftIdx * NODE_BOUNDS_STRIDE;
        const rOff = rightIdx * NODE_BOUNDS_STRIDE;

        if (
          bounds[lOff + 4] > minDepthThreshold &&
          maxU >= bounds[lOff] &&
          minU <= bounds[lOff + 1] &&
          maxV >= bounds[lOff + 2] &&
          minV <= bounds[lOff + 3]
        ) {
          stack[sp++] = leftIdx;
        }
        if (
          bounds[rOff + 4] > minDepthThreshold &&
          maxU >= bounds[rOff] &&
          minU <= bounds[rOff + 1] &&
          maxV >= bounds[rOff + 2] &&
          minV <= bounds[rOff + 3]
        ) {
          stack[sp++] = rightIdx;
        }
      }
    }

    return candCount;
  }

  /**
   * Fast linear occlusion check against the `candCount` pre-gathered candidate triangle offsets.
   */
  isOccludedByCandidates(
    u: number,
    v: number,
    depthThreshold: number,
    candCount: number
  ): boolean {
    const triData = this.triData;
    const cands = this.candTris;

    for (let i = 0; i < candCount; i++) {
      const base = cands[i];
      const maxD = triData[base + 15];
      if (maxD <= depthThreshold) continue;
      if (
        u < triData[base + 10] ||
        u > triData[base + 11] ||
        v < triData[base + 12] ||
        v > triData[base + 13]
      ) {
        continue;
      }

      const u0 = triData[base];
      const v0 = triData[base + 1];
      const e0u = triData[base + 3];
      const e0v = triData[base + 4];
      const e1u = triData[base + 6];
      const e1v = triData[base + 7];
      const invDet = triData[base + 9];

      const pu = u - u0;
      const pv = v - v0;
      const b1 = (pu * e1v - pv * e1u) * invDet;
      if (b1 < -BARY_EPS || b1 > 1 + BARY_EPS) continue;
      const b2 = (e0u * pv - e0v * pu) * invDet;
      if (b2 < -BARY_EPS || b1 + b2 > 1 + BARY_EPS) continue;

      let triDepth = triData[base + 2] + b1 * triData[base + 5] + b2 * triData[base + 8];
      const minD = triData[base + 14];
      if (triDepth > maxD) triDepth = maxD;
      if (triDepth < minD) triDepth = minD;
      if (triDepth > depthThreshold) {
        return true;
      }
    }
    return false;
  }
}

function packTriangle(
  out: Float64Array,
  triIndex: number,
  u0: number,
  v0: number,
  d0: number,
  u1: number,
  v1: number,
  d1: number,
  u2: number,
  v2: number,
  d2: number
): boolean {
  const e0u = u1 - u0;
  const e0v = v1 - v0;
  const e1u = u2 - u0;
  const e1v = v2 - v0;
  const det = e0u * e1v - e0v * e1u;
  if (!Number.isFinite(det) || Math.abs(det) <= TRI_DET_EPS) {
    return false;
  }

  let minU = u0;
  let maxU = u0;
  if (u1 < minU) minU = u1;
  if (u2 < minU) minU = u2;
  if (u1 > maxU) maxU = u1;
  if (u2 > maxU) maxU = u2;

  let minV = v0;
  let maxV = v0;
  if (v1 < minV) minV = v1;
  if (v2 < minV) minV = v2;
  if (v1 > maxV) maxV = v1;
  if (v2 > maxV) maxV = v2;

  let minD = d0;
  let maxD = d0;
  if (d1 < minD) minD = d1;
  if (d2 < minD) minD = d2;
  if (d1 > maxD) maxD = d1;
  if (d2 > maxD) maxD = d2;

  const base = triIndex * TRI_STRIDE;
  out[base] = u0;
  out[base + 1] = v0;
  out[base + 2] = d0;
  out[base + 3] = e0u;
  out[base + 4] = e0v;
  out[base + 5] = d1 - d0;
  out[base + 6] = e1u;
  out[base + 7] = e1v;
  out[base + 8] = d2 - d0;
  out[base + 9] = 1 / det;
  // Tiny padding on bbox matches BARY_EPS so edge-grazing queries aren't prematurely culled
  out[base + 10] = minU - 1e-5;
  out[base + 11] = maxU + 1e-5;
  out[base + 12] = minV - 1e-5;
  out[base + 13] = maxV + 1e-5;
  out[base + 14] = minD;
  out[base + 15] = maxD;
  return true;
}

function buildViewBvh(parts: TessellatedPart[], view: HlrView): ScreenBvh2D {
  let maxTris = 0;
  for (const part of parts) {
    if (!part?.positions || !part?.indices) continue;
    maxTris += Math.floor(part.indices.length / 3);
  }
  if (maxTris === 0) {
    return new ScreenBvh2D(new Float64Array(0), 0);
  }

  const triData = new Float64Array(maxTris * TRI_STRIDE);
  let triCount = 0;

  for (const part of parts) {
    if (!part?.positions || !part?.indices) continue;
    const pos = part.positions;
    const idx = part.indices;
    const vertCount = Math.floor(pos.length / 3);
    const nTris = Math.floor(idx.length / 3);

    for (let t = 0; t < nTris; t++) {
      const i0 = idx[t * 3];
      const i1 = idx[t * 3 + 1];
      const i2 = idx[t * 3 + 2];
      if (i0 >= vertCount || i1 >= vertCount || i2 >= vertCount) continue;

      const x0 = pos[i0 * 3];
      const y0 = pos[i0 * 3 + 1];
      const z0 = pos[i0 * 3 + 2];
      const x1 = pos[i1 * 3];
      const y1 = pos[i1 * 3 + 1];
      const z1 = pos[i1 * 3 + 2];
      const x2 = pos[i2 * 3];
      const y2 = pos[i2 * 3 + 1];
      const z2 = pos[i2 * 3 + 2];

      if (
        !Number.isFinite(x0) ||
        !Number.isFinite(y0) ||
        !Number.isFinite(z0) ||
        !Number.isFinite(x1) ||
        !Number.isFinite(y1) ||
        !Number.isFinite(z1) ||
        !Number.isFinite(x2) ||
        !Number.isFinite(y2) ||
        !Number.isFinite(z2)
      ) {
        continue;
      }

      const [u0, v0, d0] = projectPoint3D(x0, y0, z0, view);
      const [u1, v1, d1] = projectPoint3D(x1, y1, z1, view);
      const [u2, v2, d2] = projectPoint3D(x2, y2, z2, view);

      if (packTriangle(triData, triCount, u0, v0, d0, u1, v1, d1, u2, v2, d2)) {
        triCount++;
      }
    }
  }

  return new ScreenBvh2D(triData, triCount);
}

// ============================================================================
// Adaptive Edge Segment Classifier (with Binary-Search Visibility Splitting)
// ============================================================================

interface VisibilityRun {
  t0: number;
  t1: number;
  hidden: boolean;
}

function classifySingleSegment(
  u1: number,
  v1: number,
  d1: number,
  u2: number,
  v2: number,
  d2: number,
  segLen: number,
  stepMm: number,
  minStubMm: number,
  eps: number,
  testOccluded: (u: number, v: number, depthThreshold: number) => boolean,
  runsOut: VisibilityRun[]
): void {
  runsOut.length = 0;

  const du = u2 - u1;
  const dv = v2 - v1;
  const dd = d2 - d1;

  const nSamples = Math.max(1, Math.min(48, Math.ceil(segLen / stepMm)));

  const evalHidden = (t: number): boolean =>
    testOccluded(u1 + du * t, v1 + dv * t, d1 + dd * t + eps);

  let prevT = 0.5 / nSamples;
  let prevHidden = evalHidden(prevT);
  let runStart = 0;

  for (let i = 1; i < nSamples; i++) {
    const currT = (i + 0.5) / nSamples;
    const currHidden = evalHidden(currT);

    if (currHidden !== prevHidden) {
      // Binary search exact visibility transition in [prevT, currT] (8 steps -> ~0.004 * stepMm)
      let lo = prevT;
      let hi = currT;
      for (let iter = 0; iter < 8; iter++) {
        const mid = 0.5 * (lo + hi);
        if (evalHidden(mid) === prevHidden) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      const splitT = 0.5 * (lo + hi);
      runsOut.push({ t0: runStart, t1: splitT, hidden: prevHidden });
      runStart = splitT;
      prevHidden = currHidden;
    }
    prevT = currT;
  }

  runsOut.push({ t0: runStart, t1: 1, hidden: prevHidden });

  // Suppress sub-epsilon transition slivers while preserving single-run edges intact
  if (runsOut.length >= 2 && minStubMm > 0) {
    let i = 0;
    while (i < runsOut.length && runsOut.length >= 2) {
      const runLen = (runsOut[i].t1 - runsOut[i].t0) * segLen;
      if (runLen < minStubMm) {
        if (i === 0) {
          runsOut[1].t0 = runsOut[0].t0;
          runsOut.splice(0, 1);
        } else {
          runsOut[i - 1].t1 = runsOut[i].t1;
          runsOut.splice(i, 1);
          // Merge with following run if they now share visibility
          if (i < runsOut.length && runsOut[i - 1].hidden === runsOut[i].hidden) {
            runsOut[i - 1].t1 = runsOut[i].t1;
            runsOut.splice(i, 1);
          }
          i = Math.max(0, i - 1);
        }
      } else {
        i++;
      }
    }
  }
}

/**
 * Fast BVH-accelerated Hidden-Line Removal (HLR) classifier for orthographic (`top`, `front`, `right`)
 * and true isometric (`iso`) views. Splits B-Rep edges AND smooth curved-surface silhouette contours
 * at exact visibility transitions, gathers per-segment 2D BVH candidate triangles once per edge
 * instead of 48x, and caches projections by geometry fingerprint + view.
 */
export function classifyProjectedEdgesHlr(
  parts: TessellatedPart[],
  view: HlrView = 'front'
): HlrProjectionResult {
  const t0 = performance.now();
  const safeParts = Array.isArray(parts) ? parts.filter(Boolean) : [];

  const fp = computeHlrPartsFingerprint(safeParts);
  const cacheKey = `${fp}|${view}`;
  const cached = _hlrViewCache.get(cacheKey);
  if (cached) {
    _hlrViewCache.delete(cacheKey);
    _hlrViewCache.set(cacheKey, cached);
    return {
      ...cached,
      stats: {
        ...cached.stats,
        hlrMs: Math.max(0, performance.now() - t0),
      },
    };
  }

  const diag = computeAssemblyDiag(safeParts);
  const eps = Math.max(1e-4, Math.min(diag * 0.02, Math.max(0.08, diag * 1e-4)));
  const stepMm = Math.max(0.45, Math.min(2.5, diag * 0.012));
  const minStubMm = Math.max(0.12, diag * 0.0012);

  const bvh = buildViewBvh(safeParts, view);
  const fullOccluded = (u: number, v: number, threshold: number): boolean =>
    bvh.isOccluded(u, v, threshold);

  const visibleMap = new Map<string, ProjectedSegment2D>();
  const hiddenMap = new Map<string, ProjectedSegment2D>();
  const runsScratch: VisibilityRun[] = [];

  const processSegment3D = (
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number
  ): void => {
    if (
      !Number.isFinite(ax) ||
      !Number.isFinite(ay) ||
      !Number.isFinite(az) ||
      !Number.isFinite(bx) ||
      !Number.isFinite(by) ||
      !Number.isFinite(bz)
    ) {
      return;
    }

    const [u1, v1, d1] = projectPoint3D(ax, ay, az, view);
    const [u2, v2, d2] = projectPoint3D(bx, by, bz, view);

    const segLen = Math.hypot(u2 - u1, v2 - v1);
    if (segLen < 0.005) return;

    if (bvh.triCount === 0) {
      const key = makeCanonicalSegmentKey(u1, v1, u2, v2);
      if (key && !visibleMap.has(key)) {
        visibleMap.set(key, { x1: u1, y1: v1, x2: u2, y2: v2 });
      }
      return;
    }

    // Gather candidate 2D BVH triangles ONCE per segment using segment 2D AABB + depth early-exit
    const segMinU = u1 < u2 ? u1 : u2;
    const segMaxU = u1 > u2 ? u1 : u2;
    const segMinV = v1 < v2 ? v1 : v2;
    const segMaxV = v1 > v2 ? v1 : v2;
    const segMinDepthThreshold = (d1 < d2 ? d1 : d2) + eps;

    const candCount = bvh.collectSegmentCandidates(
      segMinU,
      segMaxU,
      segMinV,
      segMaxV,
      segMinDepthThreshold
    );

    if (candCount === 0) {
      // Proven 100% unoccluded in a single BVH check!
      const key = makeCanonicalSegmentKey(u1, v1, u2, v2);
      if (key) {
        if (!visibleMap.has(key)) {
          visibleMap.set(key, { x1: u1, y1: v1, x2: u2, y2: v2 });
        }
        hiddenMap.delete(key);
      }
      return;
    }

    const segOccluded =
      candCount > 0
        ? (u: number, v: number, thr: number) => bvh.isOccludedByCandidates(u, v, thr, candCount)
        : fullOccluded;

    classifySingleSegment(
      u1,
      v1,
      d1,
      u2,
      v2,
      d2,
      segLen,
      stepMm,
      Math.min(segLen * 0.12, minStubMm),
      eps,
      segOccluded,
      runsScratch
    );

    const du = u2 - u1;
    const dv = v2 - v1;

    for (let r = 0; r < runsScratch.length; r++) {
      const run = runsScratch[r];
      const sx1 = u1 + du * run.t0;
      const sy1 = v1 + dv * run.t0;
      const sx2 = u1 + du * run.t1;
      const sy2 = v1 + dv * run.t1;
      const key = makeCanonicalSegmentKey(sx1, sy1, sx2, sy2);
      if (!key) continue;

      if (!run.hidden) {
        if (!visibleMap.has(key)) {
          visibleMap.set(key, { x1: sx1, y1: sy1, x2: sx2, y2: sy2 });
        }
        // Visible always beats hidden at identical 2D coordinates
        hiddenMap.delete(key);
      } else {
        if (!visibleMap.has(key) && !hiddenMap.has(key)) {
          hiddenMap.set(key, { x1: sx1, y1: sy1, x2: sx2, y2: sy2 });
        }
      }
    }
  };

  const [vdx, vdy, vdz] = getViewDirection(view);

  for (const part of safeParts) {
    // 1. Authored B-Rep sharp/feature edges
    const edges = Array.isArray(part.edges) ? part.edges : [];
    for (const edge of edges) {
      if (!edge || edge.edgeKind === 'seam' || !Array.isArray(edge.points) || edge.points.length < 6) {
        continue;
      }

      const pts = edge.points;
      const pointCount = Math.floor(pts.length / 3);
      for (let i = 0; i < pointCount - 1; i++) {
        processSegment3D(
          pts[i * 3],
          pts[i * 3 + 1],
          pts[i * 3 + 2],
          pts[(i + 1) * 3],
          pts[(i + 1) * 3 + 1],
          pts[(i + 1) * 3 + 2]
        );
      }
    }

    // 2. Smooth curved-surface silhouette contours (cylinders, spheres, tori, fillets)
    const smoothTable = getOrBuildPartSmoothEdgeTable(part);
    if (smoothTable.count > 0) {
      const sCoords = smoothTable.coords;
      const sNorms = smoothTable.normals;
      for (let i = 0; i < smoothTable.count; i++) {
        const o = i * 6;
        const nd0 = sNorms[o] * vdx + sNorms[o + 1] * vdy + sNorms[o + 2] * vdz;
        const nd1 = sNorms[o + 3] * vdx + sNorms[o + 4] * vdy + sNorms[o + 5] * vdz;
        if ((nd0 >= 0) !== (nd1 >= 0)) {
          processSegment3D(
            sCoords[o],
            sCoords[o + 1],
            sCoords[o + 2],
            sCoords[o + 3],
            sCoords[o + 4],
            sCoords[o + 5]
          );
        }
      }
    }
  }

  const visible = Array.from(visibleMap.values());
  const hidden = Array.from(hiddenMap.values());

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  const accumBounds = (segs: ProjectedSegment2D[]) => {
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (s.x1 < minX) minX = s.x1;
      if (s.x2 < minX) minX = s.x2;
      if (s.x1 > maxX) maxX = s.x1;
      if (s.x2 > maxX) maxX = s.x2;
      if (s.y1 < minY) minY = s.y1;
      if (s.y2 < minY) minY = s.y2;
      if (s.y1 > maxY) maxY = s.y1;
      if (s.y2 > maxY) maxY = s.y2;
    }
  };

  accumBounds(visible);
  accumBounds(hidden);

  const hasGeom = Number.isFinite(minX) && Number.isFinite(minY);
  const hlrMs = Math.max(0, performance.now() - t0);

  const result: HlrProjectionResult = {
    view,
    visible,
    hidden,
    minX: hasGeom ? minX : 0,
    maxX: hasGeom ? maxX : 0,
    minY: hasGeom ? minY : 0,
    maxY: hasGeom ? maxY : 0,
    width: hasGeom ? maxX - minX : 0,
    height: hasGeom ? maxY - minY : 0,
    stats: {
      totalSegments: visible.length + hidden.length,
      visibleCount: visible.length,
      hiddenCount: hidden.length,
      hlrMs,
    },
  };

  _hlrViewCache.set(cacheKey, result);
  if (_hlrViewCache.size > HLR_CACHE_LIMIT) {
    const oldest = _hlrViewCache.keys().next().value;
    if (oldest !== undefined) _hlrViewCache.delete(oldest);
  }
  return result;
}

// ============================================================================
// Exact Mesh Cross-Section Slicer & ANSI/ISO ±45° Hatching Engine
// ============================================================================

const HATCH_SPACING_FACTORS = [1.0, 1.0, 0.72, 0.72, 1.35, 1.35] as const;

interface SectionCoordFrame {
  coord: (x: number, y: number, z: number) => number;
  project: (x: number, y: number, z: number) => [number, number, number];
}

function getSectionFrame(axis: SectionAxis): SectionCoordFrame {
  switch (axis) {
    case 'Y':
      // Front Section A-A: cut at Y = cutCoord, view looking toward +Y (u = x, v = z, depth = -y)
      return {
        coord: (_x, y, _z) => y,
        project: (x, y, z) => [x, z, -y],
      };
    case 'X':
      // Side Section A-A: cut at X = cutCoord, view looking toward +X with +Z up.
      // Right-hand ISO/ASME sight-arrow frame: (+X) × (+Z) = (0, -1, 0) => u = -y, v = z, depth = -x
      return {
        coord: (x, _y, _z) => x,
        project: (x, y, z) => [-y, z, -x],
      };
    case 'Z':
      // Plan Section A-A: cut at Z = cutCoord, view looking toward +Z (u = x, v = y, depth = -z)
      return {
        coord: (_x, _y, z) => z,
        project: (x, y, z) => [x, y, -z],
      };
  }
}

interface CutPolygonRegion {
  segments: ProjectedSegment2D[];
  minU: number;
  maxU: number;
  minV: number;
  maxV: number;
}

/**
 * Exact even-odd point-in-polygon check against closed cut boundary segments
 * using strict half-open Y-interval crossing so vertices & horizontal edges never double-count.
 */
function isPointInsideCutRegions(u: number, v: number, regions: CutPolygonRegion[]): boolean {
  for (let r = 0; r < regions.length; r++) {
    const reg = regions[r];
    if (u < reg.minU || u > reg.maxU || v < reg.minV || v > reg.maxV) continue;

    let inside = false;
    const segs = reg.segments;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      const y1 = s.y1;
      const y2 = s.y2;
      if ((y1 <= v && y2 > v) || (y2 <= v && y1 > v)) {
        const xCross = s.x1 + ((v - y1) / (y2 - y1)) * (s.x2 - s.x1);
        if (xCross > u) {
          inside = !inside;
        }
      }
    }
    if (inside) return true;
  }
  return false;
}

/**
 * Generate crisp ±45° ANSI/ISO cross-hatch segments inside a closed set of 2D cut boundary segments
 * using rotated scanlines with half-open interval even-odd parity (automatically leaves holes unhatched!).
 */
function generateHatchSegments(
  cutSegments: ProjectedSegment2D[],
  angleDeg: number,
  spacingMm: number,
  phaseOffsetRatio: number
): ProjectedSegment2D[] {
  if (cutSegments.length < 3 || !Number.isFinite(spacingMm) || spacingMm <= 1e-4) {
    return [];
  }

  const rad = (angleDeg * Math.PI) / 180;
  const cosA = Math.cos(rad);
  const sinA = Math.sin(rad);

  // Transform all cut boundary segments into rotated (s along hatch, t perpendicular to hatch)
  const n = cutSegments.length;
  const rotSegs = new Float64Array(n * 4);
  let tMin = Infinity;
  let tMax = -Infinity;

  for (let i = 0; i < n; i++) {
    const seg = cutSegments[i];
    const s1 = seg.x1 * cosA + seg.y1 * sinA;
    const t1 = -seg.x1 * sinA + seg.y1 * cosA;
    const s2 = seg.x2 * cosA + seg.y2 * sinA;
    const t2 = -seg.x2 * sinA + seg.y2 * cosA;

    rotSegs[i * 4] = s1;
    rotSegs[i * 4 + 1] = t1;
    rotSegs[i * 4 + 2] = s2;
    rotSegs[i * 4 + 3] = t2;

    if (t1 < tMin) tMin = t1;
    if (t2 < tMin) tMin = t2;
    if (t1 > tMax) tMax = t1;
    if (t2 > tMax) tMax = t2;
  }

  if (!Number.isFinite(tMin) || tMax - tMin < 1e-4) {
    return [];
  }

  // Cap scanline count so pathological huge-extent / tiny-spacing inputs never explode
  const span = tMax - tMin;
  const effectiveSpacing = Math.max(spacingMm, span / 240);

  // Slight irrational phase offset avoids scanlines landing directly on coplanar vertices
  const startT = tMin + ((0.3719 + phaseOffsetRatio) % 1) * effectiveSpacing;

  const hatches: ProjectedSegment2D[] = [];
  const crossings: number[] = [];

  for (let tk = startT; tk < tMax; tk += effectiveSpacing) {
    crossings.length = 0;

    for (let i = 0; i < n; i++) {
      const off = i * 4;
      const t1 = rotSegs[off + 1];
      const t2 = rotSegs[off + 3];

      if ((t1 <= tk && t2 > tk) || (t2 <= tk && t1 > tk)) {
        const s1 = rotSegs[off];
        const s2 = rotSegs[off + 2];
        const sCross = s1 + ((tk - t1) / (t2 - t1)) * (s2 - s1);
        if (Number.isFinite(sCross)) {
          crossings.push(sCross);
        }
      }
    }

    if (crossings.length < 2) continue;
    crossings.sort((a, b) => a - b);

    const pairCount = crossings.length >> 1;
    for (let p = 0; p < pairCount; p++) {
      const sa = crossings[p * 2];
      const sb = crossings[p * 2 + 1];
      if (sb - sa < 0.02) continue;

      const x1 = sa * cosA - tk * sinA;
      const y1 = sa * sinA + tk * cosA;
      const x2 = sb * cosA - tk * sinA;
      const y2 = sb * sinA + tk * cosA;

      hatches.push({ x1, y1, x2, y2 });
    }
  }

  return hatches;
}

/**
 * Exact mesh cross-section slicer producing bold cut outlines, ANSI/ISO alternating ±45°
 * cross-hatching per part (leaving holes/cavities cleanly unhatched), and HLR-filtered
 * back-half (`coord >= cutCoord`) background geometry.
 */
export function slicePartsForSectionView(
  parts: TessellatedPart[],
  options: SectionSliceOptions = {}
): SectionSliceResult {
  const t0 = performance.now();
  const safeParts = Array.isArray(parts) ? parts.filter(Boolean) : [];
  const axis: SectionAxis = options.axis ?? 'Y';
  const frame = getSectionFrame(axis);

  // 1. Determine default cutting coordinate at assembly midpoint along `axis`
  let minAxis = Infinity;
  let maxAxis = -Infinity;
  const axisIdx = axis === 'X' ? 0 : axis === 'Y' ? 1 : 2;

  for (const part of safeParts) {
    const min = part.bbox?.min;
    const max = part.bbox?.max;
    if (min && max && Number.isFinite(min[axisIdx]) && Number.isFinite(max[axisIdx])) {
      if (min[axisIdx] < minAxis) minAxis = min[axisIdx];
      if (max[axisIdx] > maxAxis) maxAxis = max[axisIdx];
    } else if (part.positions && part.positions.length >= 3) {
      const pos = part.positions;
      for (let i = axisIdx; i < pos.length; i += 3) {
        const c = pos[i];
        if (!Number.isFinite(c)) continue;
        if (c < minAxis) minAxis = c;
        if (c > maxAxis) maxAxis = c;
      }
    }
  }

  const hasAxisBounds = Number.isFinite(minAxis) && Number.isFinite(maxAxis);
  const cutCoord =
    typeof options.cutCoord === 'number' && Number.isFinite(options.cutCoord)
      ? options.cutCoord
      : hasAxisBounds
        ? 0.5 * (minAxis + maxAxis)
        : 0;

  const fp = computeHlrPartsFingerprint(safeParts);
  const hatchKey =
    typeof options.hatchSpacingMm === 'number' && Number.isFinite(options.hatchSpacingMm)
      ? options.hatchSpacingMm.toFixed(4)
      : 'auto';
  const sectionCacheKey = `${fp}|${axis}|${cutCoord.toFixed(4)}|${hatchKey}`;
  const cachedSlice = _sectionSliceCache.get(sectionCacheKey);
  if (cachedSlice) {
    _sectionSliceCache.delete(sectionCacheKey);
    _sectionSliceCache.set(sectionCacheKey, cachedSlice);
    return {
      ...cachedSlice,
      sliceMs: Math.max(0, performance.now() - t0),
    };
  }

  // 2. Slice every part's triangles against `coord = cutCoord` and collect back-half triangles
  let totalSourceTris = 0;
  for (const part of safeParts) {
    if (part.indices) totalSourceTris += Math.floor(part.indices.length / 3);
  }

  // Up to 2 clipped triangles per source triangle in back half
  const backTriData = new Float64Array(Math.max(1, totalSourceTris * 2) * TRI_STRIDE);
  let backTriCount = 0;

  interface RawPartSlice {
    partIndex: number;
    id: string;
    name: string;
    rawCutSegs: ProjectedSegment2D[];
    dedupCutOutline: ProjectedSegment2D[];
    minU: number;
    maxU: number;
    minV: number;
    maxV: number;
  }

  const rawPartSlices: RawPartSlice[] = [];
  const allCutOutlineKeys = new Set<string>();
  const cutRegions: CutPolygonRegion[] = [];

  let cutMinU = Infinity;
  let cutMaxU = -Infinity;
  let cutMinV = Infinity;
  let cutMaxV = -Infinity;

  const interpPoint = (
    ax: number,
    ay: number,
    az: number,
    ca: number,
    bx: number,
    by: number,
    bz: number,
    cb: number
  ): [number, number, number] => {
    const denom = cb - ca;
    const t = Math.abs(denom) > 1e-12 ? (cutCoord - ca) / denom : 0.5;
    const tc = Math.max(0, Math.min(1, t));
    return [ax + (bx - ax) * tc, ay + (by - ay) * tc, az + (bz - az) * tc];
  };

  for (let pIdx = 0; pIdx < safeParts.length; pIdx++) {
    const part = safeParts[pIdx];
    const pos = part.positions;
    const idx = part.indices;

    const rawCutSegs: ProjectedSegment2D[] = [];
    const partCutMap = new Map<string, ProjectedSegment2D>();

    let pMinU = Infinity;
    let pMaxU = -Infinity;
    let pMinV = Infinity;
    let pMaxV = -Infinity;

    if (pos && idx && pos.length >= 9 && idx.length >= 3) {
      const vertCount = Math.floor(pos.length / 3);
      const nTris = Math.floor(idx.length / 3);

      for (let t = 0; t < nTris; t++) {
        const i0 = idx[t * 3];
        const i1 = idx[t * 3 + 1];
        const i2 = idx[t * 3 + 2];
        if (i0 >= vertCount || i1 >= vertCount || i2 >= vertCount) continue;

        const x0 = pos[i0 * 3];
        const y0 = pos[i0 * 3 + 1];
        const z0 = pos[i0 * 3 + 2];
        const x1 = pos[i1 * 3];
        const y1 = pos[i1 * 3 + 1];
        const z1 = pos[i1 * 3 + 2];
        const x2 = pos[i2 * 3];
        const y2 = pos[i2 * 3 + 1];
        const z2 = pos[i2 * 3 + 2];

        if (
          !Number.isFinite(x0) ||
          !Number.isFinite(y0) ||
          !Number.isFinite(z0) ||
          !Number.isFinite(x1) ||
          !Number.isFinite(y1) ||
          !Number.isFinite(z1) ||
          !Number.isFinite(x2) ||
          !Number.isFinite(y2) ||
          !Number.isFinite(z2)
        ) {
          continue;
        }

        const c0 = frame.coord(x0, y0, z0);
        const c1 = frame.coord(x1, y1, z1);
        const c2 = frame.coord(x2, y2, z2);

        // Strict half-open classification guarantees watertight closed cut loops on manifold meshes
        const b0 = c0 >= cutCoord;
        const b1 = c1 >= cutCoord;
        const b2 = c2 >= cutCoord;

        if (!b0 && !b1 && !b2) {
          // Completely in front of cutting plane -> discarded
          continue;
        }

        if (b0 && b1 && b2) {
          // Completely in back half -> add directly to back-half BVH
          const [u0, v0, d0] = frame.project(x0, y0, z0);
          const [u1, v1, d1] = frame.project(x1, y1, z1);
          const [u2, v2, d2] = frame.project(x2, y2, z2);
          if (packTriangle(backTriData, backTriCount, u0, v0, d0, u1, v1, d1, u2, v2, d2)) {
            backTriCount++;
          }
          continue;
        }

        // Triangle straddles `coord = cutCoord`: identify the lone vertex vs the pair on the other side
        const plusCount = (b0 ? 1 : 0) + (b1 ? 1 : 0) + (b2 ? 1 : 0);

        let lx: number, ly: number, lz: number, lc: number;
        let ax: number, ay: number, az: number, ac: number;
        let bx: number, by: number, bz: number, bc: number;

        if (plusCount === 1) {
          if (b0) {
            lx = x0; ly = y0; lz = z0; lc = c0;
            ax = x1; ay = y1; az = z1; ac = c1;
            bx = x2; by = y2; bz = z2; bc = c2;
          } else if (b1) {
            lx = x1; ly = y1; lz = z1; lc = c1;
            ax = x2; ay = y2; az = z2; ac = c2;
            bx = x0; by = y0; bz = z0; bc = c0;
          } else {
            lx = x2; ly = y2; lz = z2; lc = c2;
            ax = x0; ay = y0; az = z0; ac = c0;
            bx = x1; by = y1; bz = z1; bc = c1;
          }
        } else {
          // plusCount === 2: lone vertex is on the negative side
          if (!b0) {
            lx = x0; ly = y0; lz = z0; lc = c0;
            ax = x1; ay = y1; az = z1; ac = c1;
            bx = x2; by = y2; bz = z2; bc = c2;
          } else if (!b1) {
            lx = x1; ly = y1; lz = z1; lc = c1;
            ax = x2; ay = y2; az = z2; ac = c2;
            bx = x0; by = y0; bz = z0; bc = c0;
          } else {
            lx = x2; ly = y2; lz = z2; lc = c2;
            ax = x0; ay = y0; az = z0; ac = c0;
            bx = x1; by = y1; bz = z1; bc = c1;
          }
        }

        const [ix1, iy1, iz1] = interpPoint(lx, ly, lz, lc, ax, ay, az, ac);
        const [ix2, iy2, iz2] = interpPoint(lx, ly, lz, lc, bx, by, bz, bc);

        const [iu1, iv1, id1] = frame.project(ix1, iy1, iz1);
        const [iu2, iv2, id2] = frame.project(ix2, iy2, iz2);

        // Emit exact intersection segment if non-zero length
        if (Math.hypot(iu2 - iu1, iv2 - iv1) > 1e-6) {
          const cutSeg: ProjectedSegment2D = { x1: iu1, y1: iv1, x2: iu2, y2: iv2 };
          rawCutSegs.push(cutSeg);

          if (iu1 < pMinU) pMinU = iu1;
          if (iu2 < pMinU) pMinU = iu2;
          if (iu1 > pMaxU) pMaxU = iu1;
          if (iu2 > pMaxU) pMaxU = iu2;
          if (iv1 < pMinV) pMinV = iv1;
          if (iv2 < pMinV) pMinV = iv2;
          if (iv1 > pMaxV) pMaxV = iv1;
          if (iv2 > pMaxV) pMaxV = iv2;

          const key = makeCanonicalSegmentKey(iu1, iv1, iu2, iv2);
          if (key) {
            allCutOutlineKeys.add(key);
            if (!partCutMap.has(key)) {
              partCutMap.set(key, cutSeg);
            }
          }
        }

        // Pack clipped back-half triangle(s) into back-half BVH
        if (plusCount === 1) {
          const [lu, lv, ld] = frame.project(lx, ly, lz);
          if (packTriangle(backTriData, backTriCount, lu, lv, ld, iu1, iv1, id1, iu2, iv2, id2)) {
            backTriCount++;
          }
        } else {
          const [au, av, ad] = frame.project(ax, ay, az);
          const [bu, bv, bd] = frame.project(bx, by, bz);
          if (packTriangle(backTriData, backTriCount, au, av, ad, bu, bv, bd, iu2, iv2, id2)) {
            backTriCount++;
          }
          if (packTriangle(backTriData, backTriCount, au, av, ad, iu2, iv2, id2, iu1, iv1, id1)) {
            backTriCount++;
          }
        }
      }
    }

    if (rawCutSegs.length > 0) {
      if (pMinU < cutMinU) cutMinU = pMinU;
      if (pMaxU > cutMaxU) cutMaxU = pMaxU;
      if (pMinV < cutMinV) cutMinV = pMinV;
      if (pMaxV > cutMaxV) cutMaxV = pMaxV;

      cutRegions.push({
        segments: rawCutSegs,
        minU: pMinU - 1e-5,
        maxU: pMaxU + 1e-5,
        minV: pMinV - 1e-5,
        maxV: pMaxV + 1e-5,
      });
    }

    rawPartSlices.push({
      partIndex: pIdx,
      id: (part.id ?? '').trim() || `part_${pIdx + 1}`,
      name: (part.name ?? '').trim() || `Part ${pIdx + 1}`,
      rawCutSegs,
      dedupCutOutline: Array.from(partCutMap.values()),
      minU: pMinU,
      maxU: pMaxU,
      minV: pMinV,
      maxV: pMaxV,
    });
  }

  // 3. Generate alternating ±45° ANSI/ISO cross-hatching per sliced part
  const cutExtent =
    Number.isFinite(cutMinU) && Number.isFinite(cutMinV)
      ? Math.max(cutMaxU - cutMinU, cutMaxV - cutMinV)
      : 50;
  const baseSpacingMm =
    typeof options.hatchSpacingMm === 'number' &&
    Number.isFinite(options.hatchSpacingMm) &&
    options.hatchSpacingMm > 1e-3
      ? options.hatchSpacingMm
      : Math.max(1.0, cutExtent / 22);

  const partSlices: SectionPartSlice[] = [];
  const allCutOutline: ProjectedSegment2D[] = [];
  const allHatchSegments: ProjectedSegment2D[] = [];

  for (const raw of rawPartSlices) {
    const hatchAngleDeg = raw.partIndex % 2 === 0 ? 45 : -45;
    const spacingFactor = HATCH_SPACING_FACTORS[raw.partIndex % HATCH_SPACING_FACTORS.length];
    const partSpacing = baseSpacingMm * spacingFactor;
    const phaseOffset = (raw.partIndex % 3) * 0.23;

    const hatchSegments =
      raw.rawCutSegs.length >= 3
        ? generateHatchSegments(raw.rawCutSegs, hatchAngleDeg, partSpacing, phaseOffset)
        : [];

    partSlices.push({
      partIndex: raw.partIndex,
      id: raw.id,
      name: raw.name,
      cutOutline: raw.dedupCutOutline,
      hatchSegments,
      hatchAngleDeg,
    });

    for (let i = 0; i < raw.dedupCutOutline.length; i++) {
      allCutOutline.push(raw.dedupCutOutline[i]);
    }
    for (let i = 0; i < hatchSegments.length; i++) {
      allHatchSegments.push(hatchSegments[i]);
    }
  }

  // 4. Clip & HLR-filter back-half (`coord >= cutCoord`) B-Rep background edges
  const diag = computeAssemblyDiag(safeParts);
  const eps = Math.max(1e-4, Math.min(diag * 0.02, Math.max(0.08, diag * 1e-4)));
  const stepMm = Math.max(0.45, Math.min(2.5, diag * 0.012));
  const minStubMm = Math.max(0.12, diag * 0.0012);
  const cutPlaneDepth = -cutCoord;

  const backBvh = new ScreenBvh2D(backTriData, backTriCount);
  const testBackOccluded = (u: number, v: number, depthThreshold: number): boolean => {
    // Solid cut material at coord = cutCoord occludes anything strictly behind the cut plane
    if (cutPlaneDepth > depthThreshold && isPointInsideCutRegions(u, v, cutRegions)) {
      return true;
    }
    return backBvh.isOccluded(u, v, depthThreshold);
  };

  const backgroundMap = new Map<string, ProjectedSegment2D>();
  const runsScratch: VisibilityRun[] = [];

  for (const part of safeParts) {
    const edges = Array.isArray(part.edges) ? part.edges : [];
    for (const edge of edges) {
      if (!edge || edge.edgeKind === 'seam' || !Array.isArray(edge.points) || edge.points.length < 6) {
        continue;
      }

      const pts = edge.points;
      const pointCount = Math.floor(pts.length / 3);

      for (let i = 0; i < pointCount - 1; i++) {
        let ax = pts[i * 3];
        let ay = pts[i * 3 + 1];
        let az = pts[i * 3 + 2];
        let bx = pts[(i + 1) * 3];
        let by = pts[(i + 1) * 3 + 1];
        let bz = pts[(i + 1) * 3 + 2];

        if (
          !Number.isFinite(ax) ||
          !Number.isFinite(ay) ||
          !Number.isFinite(az) ||
          !Number.isFinite(bx) ||
          !Number.isFinite(by) ||
          !Number.isFinite(bz)
        ) {
          continue;
        }

        const ca = frame.coord(ax, ay, az);
        const cb = frame.coord(bx, by, bz);

        if (ca < cutCoord && cb < cutCoord) {
          continue; // Strictly cut away
        }

        if (ca < cutCoord && cb >= cutCoord) {
          const [px, py, pz] = interpPoint(ax, ay, az, ca, bx, by, bz, cb);
          ax = px;
          ay = py;
          az = pz;
        } else if (cb < cutCoord && ca >= cutCoord) {
          const [px, py, pz] = interpPoint(ax, ay, az, ca, bx, by, bz, cb);
          bx = px;
          by = py;
          bz = pz;
        }

        const [u1, v1, d1] = frame.project(ax, ay, az);
        const [u2, v2, d2] = frame.project(bx, by, bz);

        const segLen = Math.hypot(u2 - u1, v2 - v1);
        if (segLen < 0.005) continue;

        const segMinU = u1 < u2 ? u1 : u2;
        const segMaxU = u1 > u2 ? u1 : u2;
        const segMinV = v1 < v2 ? v1 : v2;
        const segMaxV = v1 > v2 ? v1 : v2;
        const segMinDepthThreshold = (d1 < d2 ? d1 : d2) + eps;
        const cutCanOcclude = cutPlaneDepth > segMinDepthThreshold && cutRegions.length > 0;
        const candCount = backBvh.collectSegmentCandidates(
          segMinU,
          segMaxU,
          segMinV,
          segMaxV,
          segMinDepthThreshold
        );

        if (candCount === 0 && !cutCanOcclude) {
          const key = makeCanonicalSegmentKey(u1, v1, u2, v2);
          if (key && !allCutOutlineKeys.has(key) && !backgroundMap.has(key)) {
            backgroundMap.set(key, { x1: u1, y1: v1, x2: u2, y2: v2 });
          }
          continue;
        }

        const segBackOccluded =
          candCount >= 0
            ? (u: number, v: number, depthThreshold: number): boolean => {
                if (
                  cutCanOcclude &&
                  cutPlaneDepth > depthThreshold &&
                  isPointInsideCutRegions(u, v, cutRegions)
                ) {
                  return true;
                }
                return candCount > 0 && backBvh.isOccludedByCandidates(u, v, depthThreshold, candCount);
              }
            : testBackOccluded;

        classifySingleSegment(
          u1,
          v1,
          d1,
          u2,
          v2,
          d2,
          segLen,
          stepMm,
          Math.min(segLen * 0.12, minStubMm),
          eps,
          segBackOccluded,
          runsScratch
        );

        const du = u2 - u1;
        const dv = v2 - v1;
        for (let r = 0; r < runsScratch.length; r++) {
          const run = runsScratch[r];
          if (run.hidden) continue;

          const sx1 = u1 + du * run.t0;
          const sy1 = v1 + dv * run.t0;
          const sx2 = u1 + du * run.t1;
          const sy2 = v1 + dv * run.t1;
          const key = makeCanonicalSegmentKey(sx1, sy1, sx2, sy2);
          if (!key || allCutOutlineKeys.has(key) || backgroundMap.has(key)) continue;

          backgroundMap.set(key, { x1: sx1, y1: sy1, x2: sx2, y2: sy2 });
        }
      }
    }
  }

  const backgroundEdges = Array.from(backgroundMap.values());

  // 5. Compute overall 2D section view bounds
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  const accum = (segs: ProjectedSegment2D[]) => {
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (s.x1 < minX) minX = s.x1;
      if (s.x2 < minX) minX = s.x2;
      if (s.x1 > maxX) maxX = s.x1;
      if (s.x2 > maxX) maxX = s.x2;
      if (s.y1 < minY) minY = s.y1;
      if (s.y2 < minY) minY = s.y2;
      if (s.y1 > maxY) maxY = s.y1;
      if (s.y2 > maxY) maxY = s.y2;
    }
  };

  accum(allCutOutline);
  accum(allHatchSegments);
  accum(backgroundEdges);

  const hasGeom = Number.isFinite(minX) && Number.isFinite(minY);
  const sliceMs = Math.max(0, performance.now() - t0);

  const sliceResult: SectionSliceResult = {
    axis,
    cutCoord,
    parts: partSlices,
    cutOutline: allCutOutline,
    hatchSegments: allHatchSegments,
    backgroundEdges,
    minX: hasGeom ? minX : 0,
    maxX: hasGeom ? maxX : 0,
    minY: hasGeom ? minY : 0,
    maxY: hasGeom ? maxY : 0,
    width: hasGeom ? maxX - minX : 0,
    height: hasGeom ? maxY - minY : 0,
    sliceMs,
  };

  _sectionSliceCache.set(sectionCacheKey, sliceResult);
  if (_sectionSliceCache.size > SECTION_CACHE_LIMIT) {
    const oldest = _sectionSliceCache.keys().next().value;
    if (oldest !== undefined) _sectionSliceCache.delete(oldest);
  }
  return sliceResult;
}
