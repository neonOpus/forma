import type { TessellatedPart } from '../kernel/types';
import { computePartGeometryFingerprint } from './wallThickness';

export type ClearanceStatus = 'collision' | 'touching' | 'tight' | 'clear';

export interface PartPairClearance {
  partAId: string;
  partAName: string;
  partBId: string;
  partBName: string;
  status: ClearanceStatus;
  minDistanceMm: number;
  intersectingPairs: number;
  pointA: [number, number, number];
  pointB: [number, number, number];
}

export interface AssemblyClearanceReport {
  pairCount: number;
  collisionCount: number;
  tightCount: number;
  touchingCount: number;
  pairs: PartPairClearance[];
}

export interface AssemblyClearanceOptions {
  /** Clearance threshold in mm below which non-touching pairs are flagged as 'tight' (default 0.3 mm). */
  tightClearanceMm?: number;
}

export interface BoundingBox3D {
  min: readonly [number, number, number];
  max: readonly [number, number, number];
}

const DEFAULT_TIGHT_CLEARANCE_MM = 0.3;
const TOUCHING_THRESHOLD_MM = 0.05;

/** Tolerance for treating vertex-to-plane offsets as coplanar/contact rather than penetration (0.5 µm). */
const PLANE_EPS = 5e-4;
/** Minimum overlap length along a non-coplanar intersection line to count as penetration (0.5 µm). */
const OVERLAP_LEN_EPS = 5e-4;
/** Dot-product threshold for same-facing coplanar triangles (~2.5°). */
const COPLANAR_NORMAL_DOT = 0.999;
/** Minimum 2D overlap hydraulic radius (2 * area / perimeter) for coplanar same-normal penetration (0.5 µm). */
const COPLANAR_INRADIUS_EPS = 5e-4;
/** Broad-phase padding for triangle-triangle intersection BVH traversal. */
const BROADPHASE_OVERLAP_EPS = 1e-3;
/** Maximum triangles stored in a BVH leaf node. */
const BVH_LEAF_SIZE = 4;
/** Maximum BVH recursion depth to guarantee stack safety on degenerate geometry. */
const BVH_MAX_DEPTH = 48;
/** Minimum squared-distance improvement required to continue branch-and-bound exploration (1 nm²). */
const DIST_SQ_PRUNE_EPS = 1e-12;

/** Skewed unit ray directions for point-in-solid parity tests (avoids axis-aligned edge grazing). */
const CONTAINMENT_RAYS: readonly [number, number, number][] = [
  normalizeTuple(0.7319, 0.5173, 0.4437),
  normalizeTuple(-0.3917, 0.8123, 0.4321),
  normalizeTuple(0.2843, -0.4619, 0.8401),
  normalizeTuple(-0.6741, -0.5837, 0.4526),
  normalizeTuple(0.5413, -0.7191, -0.4358),
];

function normalizeTuple(x: number, y: number, z: number): [number, number, number] {
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

function cleanZero(v: number): number {
  return Math.abs(v) < 1e-9 ? 0 : v;
}

function cleanPoint(x: number, y: number, z: number): [number, number, number] {
  return [cleanZero(x), cleanZero(y), cleanZero(z)];
}

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

/**
 * Exact squared Euclidean distance between two axis-aligned bounding boxes (0 when overlapping or touching).
 */
export function aabbDistanceSq(a: BoundingBox3D, b: BoundingBox3D): number {
  let dx = 0;
  if (a.max[0] < b.min[0]) dx = b.min[0] - a.max[0];
  else if (b.max[0] < a.min[0]) dx = a.min[0] - b.max[0];

  let dy = 0;
  if (a.max[1] < b.min[1]) dy = b.min[1] - a.max[1];
  else if (b.max[1] < a.min[1]) dy = a.min[1] - b.max[1];

  let dz = 0;
  if (a.max[2] < b.min[2]) dz = b.min[2] - a.max[2];
  else if (b.max[2] < a.min[2]) dz = a.min[2] - b.max[2];

  return dx * dx + dy * dy + dz * dz;
}

/**
 * Exact Euclidean gap between two axis-aligned bounding boxes (0 when overlapping or touching).
 */
export function aabbDistance(a: BoundingBox3D, b: BoundingBox3D): number {
  return Math.sqrt(aabbDistanceSq(a, b));
}

function aabbPairDistanceSq(
  boundsA: Float64Array,
  offA: number,
  boundsB: Float64Array,
  offB: number,
): number {
  let dx = 0;
  if (boundsA[offA + 3] < boundsB[offB + 0]) dx = boundsB[offB + 0] - boundsA[offA + 3];
  else if (boundsB[offB + 3] < boundsA[offA + 0]) dx = boundsA[offA + 0] - boundsB[offB + 3];

  let dy = 0;
  if (boundsA[offA + 4] < boundsB[offB + 1]) dy = boundsB[offB + 1] - boundsA[offA + 4];
  else if (boundsB[offB + 4] < boundsA[offA + 1]) dy = boundsA[offA + 1] - boundsB[offB + 4];

  let dz = 0;
  if (boundsA[offA + 5] < boundsB[offB + 2]) dz = boundsB[offB + 2] - boundsA[offA + 5];
  else if (boundsB[offB + 5] < boundsA[offA + 2]) dz = boundsA[offA + 2] - boundsB[offB + 5];

  return dx * dx + dy * dy + dz * dz;
}

function aabbPairOverlapsEps(
  boundsA: Float64Array,
  offA: number,
  boundsB: Float64Array,
  offB: number,
  eps: number,
): boolean {
  return (
    boundsA[offA + 0] <= boundsB[offB + 3] + eps &&
    boundsA[offA + 3] + eps >= boundsB[offB + 0] &&
    boundsA[offA + 1] <= boundsB[offB + 4] + eps &&
    boundsA[offA + 4] + eps >= boundsB[offB + 1] &&
    boundsA[offA + 2] <= boundsB[offB + 5] + eps &&
    boundsA[offA + 5] + eps >= boundsB[offB + 2]
  );
}

function nodeExtentSq(bounds: Float64Array, off: number): number {
  const sx = bounds[off + 3] - bounds[off + 0];
  const sy = bounds[off + 4] - bounds[off + 1];
  const sz = bounds[off + 5] - bounds[off + 2];
  return sx * sx + sy * sy + sz * sz;
}

interface PartBvh {
  triCount: number;
  /** Compact triangle vertices [ax,ay,az, bx,by,bz, cx,cy,cz, ...] (length = triCount * 9) */
  triVerts: Float64Array;
  /** Unit outward triangle normals [nx,ny,nz, ...] (length = triCount * 3) */
  triNormals: Float64Array;
  /** Per-triangle AABBs [minX,minY,minZ, maxX,maxY,maxZ, ...] (length = triCount * 6) */
  triBounds: Float64Array;
  /** Per-triangle centroids [cx,cy,cz, ...] (length = triCount * 3) */
  triCenters: Float64Array;
  /** Triangle permutation array referenced by BVH leaf ranges */
  triOrder: Int32Array;
  /** Flat binary BVH node AABBs [minX,minY,minZ, maxX,maxY,maxZ, ...] */
  nodeBounds: Float64Array;
  /** If nodeCount[n] > 0: start offset in triOrder; else left child node index */
  nodeLeft: Int32Array;
  /** If nodeCount[n] === 0: right child node index */
  nodeRight: Int32Array;
  /** > 0 for leaf nodes (triangle count); 0 for internal nodes */
  nodeCount: Int32Array;
  /** Overall tight bounding box (from valid triangles, falling back to part.bbox) */
  bbox: {
    min: [number, number, number];
    max: [number, number, number];
  };
  /** True when the mesh encloses non-negligible signed volume (consistent outward normals available) */
  hasReliableOutwardNormal: boolean;
}

const PART_BVH_LRU_LIMIT = 128;
const _partBvhByRef = new WeakMap<Float32Array, { key: string; bvh: PartBvh }>();
const _partBvhLru = new Map<string, PartBvh>();

function getOrBuildPartBvh(part: TessellatedPart): PartBvh {
  const pos = part.positions;
  if (!pos || pos.length < 9) {
    return buildPartBvh(part);
  }
  const key = computePartGeometryFingerprint(part, false);
  const byRef = _partBvhByRef.get(pos);
  if (byRef && byRef.key === key) {
    return byRef.bvh;
  }
  const fromLru = _partBvhLru.get(key);
  if (fromLru) {
    _partBvhLru.delete(key);
    _partBvhLru.set(key, fromLru);
    _partBvhByRef.set(pos, { key, bvh: fromLru });
    return fromLru;
  }
  const bvh = buildPartBvh(part);
  _partBvhLru.set(key, bvh);
  if (_partBvhLru.size > PART_BVH_LRU_LIMIT) {
    const oldest = _partBvhLru.keys().next().value;
    if (oldest !== undefined) _partBvhLru.delete(oldest);
  }
  _partBvhByRef.set(pos, { key, bvh });
  return bvh;
}

function buildPartBvh(part: TessellatedPart): PartBvh {
  const positions = part.positions;
  const indices = part.indices;
  const indexed = indices.length >= 3;
  const rawTriCount = indexed
    ? Math.floor(indices.length / 3)
    : Math.floor(positions.length / 9);
  const vertCount = Math.floor(positions.length / 3);

  const vertsBuf = new Float64Array(rawTriCount * 9);
  const normsBuf = new Float64Array(rawTriCount * 3);
  const boundsBuf = new Float64Array(rawTriCount * 6);
  const centersBuf = new Float64Array(rawTriCount * 3);

  let validCount = 0;
  let signedVol6 = 0;

  let overallMinX = Infinity;
  let overallMinY = Infinity;
  let overallMinZ = Infinity;
  let overallMaxX = -Infinity;
  let overallMaxY = -Infinity;
  let overallMaxZ = -Infinity;

  for (let t = 0; t < rawTriCount; t++) {
    let i0: number;
    let i1: number;
    let i2: number;
    if (indexed) {
      i0 = indices[t * 3];
      i1 = indices[t * 3 + 1];
      i2 = indices[t * 3 + 2];
    } else {
      i0 = t * 3;
      i1 = t * 3 + 1;
      i2 = t * 3 + 2;
    }

    if (i0 >= vertCount || i1 >= vertCount || i2 >= vertCount) continue;

    const ax = positions[i0 * 3];
    const ay = positions[i0 * 3 + 1];
    const az = positions[i0 * 3 + 2];
    const bx = positions[i1 * 3];
    const by = positions[i1 * 3 + 1];
    const bz = positions[i1 * 3 + 2];
    const cx = positions[i2 * 3];
    const cy = positions[i2 * 3 + 1];
    const cz = positions[i2 * 3 + 2];

    if (
      !Number.isFinite(ax) ||
      !Number.isFinite(ay) ||
      !Number.isFinite(az) ||
      !Number.isFinite(bx) ||
      !Number.isFinite(by) ||
      !Number.isFinite(bz) ||
      !Number.isFinite(cx) ||
      !Number.isFinite(cy) ||
      !Number.isFinite(cz)
    ) {
      continue;
    }

    const e1x = bx - ax;
    const e1y = by - ay;
    const e1z = bz - az;
    const e2x = cx - ax;
    const e2y = cy - ay;
    const e2z = cz - az;

    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const nLenSq = nx * nx + ny * ny + nz * nz;
    if (nLenSq <= 1e-20) continue;

    const invNLen = 1 / Math.sqrt(nLenSq);
    const vOff = validCount * 9;
    vertsBuf[vOff + 0] = ax;
    vertsBuf[vOff + 1] = ay;
    vertsBuf[vOff + 2] = az;
    vertsBuf[vOff + 3] = bx;
    vertsBuf[vOff + 4] = by;
    vertsBuf[vOff + 5] = bz;
    vertsBuf[vOff + 6] = cx;
    vertsBuf[vOff + 7] = cy;
    vertsBuf[vOff + 8] = cz;

    const nOff = validCount * 3;
    normsBuf[nOff + 0] = nx * invNLen;
    normsBuf[nOff + 1] = ny * invNLen;
    normsBuf[nOff + 2] = nz * invNLen;

    const minX = ax < bx ? (ax < cx ? ax : cx) : bx < cx ? bx : cx;
    const minY = ay < by ? (ay < cy ? ay : cy) : by < cy ? by : cy;
    const minZ = az < bz ? (az < cz ? az : cz) : bz < cz ? bz : cz;
    const maxX = ax > bx ? (ax > cx ? ax : cx) : bx > cx ? bx : cx;
    const maxY = ay > by ? (ay > cy ? ay : cy) : by > cy ? by : cy;
    const maxZ = az > bz ? (az > cz ? az : cz) : bz > cz ? bz : cz;

    const bOff = validCount * 6;
    boundsBuf[bOff + 0] = minX;
    boundsBuf[bOff + 1] = minY;
    boundsBuf[bOff + 2] = minZ;
    boundsBuf[bOff + 3] = maxX;
    boundsBuf[bOff + 4] = maxY;
    boundsBuf[bOff + 5] = maxZ;

    centersBuf[nOff + 0] = (ax + bx + cx) / 3;
    centersBuf[nOff + 1] = (ay + by + cy) / 3;
    centersBuf[nOff + 2] = (az + bz + cz) / 3;

    if (minX < overallMinX) overallMinX = minX;
    if (minY < overallMinY) overallMinY = minY;
    if (minZ < overallMinZ) overallMinZ = minZ;
    if (maxX > overallMaxX) overallMaxX = maxX;
    if (maxY > overallMaxY) overallMaxY = maxY;
    if (maxZ > overallMaxZ) overallMaxZ = maxZ;

    signedVol6 +=
      ax * (by * cz - bz * cy) +
      ay * (bz * cx - bx * cz) +
      az * (bx * cy - by * cx);

    validCount++;
  }

  const triVerts = validCount === rawTriCount ? vertsBuf : vertsBuf.subarray(0, validCount * 9);
  const triNormals = validCount === rawTriCount ? normsBuf : normsBuf.subarray(0, validCount * 3);
  const triBounds = validCount === rawTriCount ? boundsBuf : boundsBuf.subarray(0, validCount * 6);
  const triCenters = validCount === rawTriCount ? centersBuf : centersBuf.subarray(0, validCount * 3);

  const signedVolume = signedVol6 / 6;
  const hasReliableOutwardNormal = Math.abs(signedVolume) > 1e-6;
  if (signedVolume < -1e-6) {
    // Normalize inverted-winding closed meshes so outward normals always point out of the solid
    for (let i = 0; i < validCount * 3; i++) {
      triNormals[i] = -triNormals[i];
    }
  }

  const bbox =
    validCount > 0
      ? {
          min: [overallMinX, overallMinY, overallMinZ] as [number, number, number],
          max: [overallMaxX, overallMaxY, overallMaxZ] as [number, number, number],
        }
      : {
          min: [part.bbox.min[0], part.bbox.min[1], part.bbox.min[2]] as [number, number, number],
          max: [part.bbox.max[0], part.bbox.max[1], part.bbox.max[2]] as [number, number, number],
        };

  if (validCount === 0) {
    return {
      triCount: 0,
      triVerts,
      triNormals,
      triBounds,
      triCenters,
      triOrder: new Int32Array(0),
      nodeBounds: new Float64Array(6),
      nodeLeft: new Int32Array(1),
      nodeRight: new Int32Array(1),
      nodeCount: new Int32Array(1),
      bbox,
      hasReliableOutwardNormal: false,
    };
  }

  const triOrder = new Int32Array(validCount);
  for (let i = 0; i < validCount; i++) triOrder[i] = i;

  const maxNodes = Math.max(1, validCount * 2);
  const nodeBounds = new Float64Array(maxNodes * 6);
  const nodeLeft = new Int32Array(maxNodes);
  const nodeRight = new Int32Array(maxNodes);
  const nodeCount = new Int32Array(maxNodes);
  let nextNode = 0;

  function buildNode(start: number, end: number, depth: number): number {
    const nodeIdx = nextNode++;
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    let cMinX = Infinity;
    let cMinY = Infinity;
    let cMinZ = Infinity;
    let cMaxX = -Infinity;
    let cMaxY = -Infinity;
    let cMaxZ = -Infinity;

    for (let i = start; i < end; i++) {
      const ti = triOrder[i];
      const bOff = ti * 6;
      const tMinX = triBounds[bOff + 0];
      const tMinY = triBounds[bOff + 1];
      const tMinZ = triBounds[bOff + 2];
      const tMaxX = triBounds[bOff + 3];
      const tMaxY = triBounds[bOff + 4];
      const tMaxZ = triBounds[bOff + 5];
      if (tMinX < minX) minX = tMinX;
      if (tMinY < minY) minY = tMinY;
      if (tMinZ < minZ) minZ = tMinZ;
      if (tMaxX > maxX) maxX = tMaxX;
      if (tMaxY > maxY) maxY = tMaxY;
      if (tMaxZ > maxZ) maxZ = tMaxZ;

      const cOff = ti * 3;
      const cx = triCenters[cOff + 0];
      const cy = triCenters[cOff + 1];
      const cz = triCenters[cOff + 2];
      if (cx < cMinX) cMinX = cx;
      if (cy < cMinY) cMinY = cy;
      if (cz < cMinZ) cMinZ = cz;
      if (cx > cMaxX) cMaxX = cx;
      if (cy > cMaxY) cMaxY = cy;
      if (cz > cMaxZ) cMaxZ = cz;
    }

    const nOff = nodeIdx * 6;
    nodeBounds[nOff + 0] = minX;
    nodeBounds[nOff + 1] = minY;
    nodeBounds[nOff + 2] = minZ;
    nodeBounds[nOff + 3] = maxX;
    nodeBounds[nOff + 4] = maxY;
    nodeBounds[nOff + 5] = maxZ;

    const count = end - start;
    if (count <= BVH_LEAF_SIZE || depth >= BVH_MAX_DEPTH) {
      nodeLeft[nodeIdx] = start;
      nodeRight[nodeIdx] = -1;
      nodeCount[nodeIdx] = count;
      return nodeIdx;
    }

    const extX = cMaxX - cMinX;
    const extY = cMaxY - cMinY;
    const extZ = cMaxZ - cMinZ;
    let axis = 0;
    let splitVal = 0.5 * (cMinX + cMaxX);
    let maxExt = extX;
    if (extY > maxExt) {
      axis = 1;
      maxExt = extY;
      splitVal = 0.5 * (cMinY + cMaxY);
    }
    if (extZ > maxExt) {
      axis = 2;
      maxExt = extZ;
      splitVal = 0.5 * (cMinZ + cMaxZ);
    }

    let mid = start;
    if (maxExt > 1e-12) {
      let left = start;
      let right = end - 1;
      while (left <= right) {
        const val = triCenters[triOrder[left] * 3 + axis];
        if (val < splitVal) {
          left++;
        } else {
          const tmp = triOrder[left];
          triOrder[left] = triOrder[right];
          triOrder[right] = tmp;
          right--;
        }
      }
      mid = left;
    }

    if (mid <= start || mid >= end) {
      mid = (start + end) >>> 1;
    }

    nodeCount[nodeIdx] = 0;
    nodeLeft[nodeIdx] = buildNode(start, mid, depth + 1);
    nodeRight[nodeIdx] = buildNode(mid, end, depth + 1);
    return nodeIdx;
  }

  buildNode(0, validCount, 0);

  return {
    triCount: validCount,
    triVerts,
    triNormals,
    triBounds,
    triCenters,
    triOrder,
    nodeBounds: nodeBounds.subarray(0, nextNode * 6),
    nodeLeft: nodeLeft.subarray(0, nextNode),
    nodeRight: nodeRight.subarray(0, nextNode),
    nodeCount: nodeCount.subarray(0, nextNode),
    bbox,
    hasReliableOutwardNormal,
  };
}

// ============================================================================
// Exact Coplanar 2D Triangle-Triangle Overlap (Sutherland-Hodgman Clipping)
// ============================================================================

const _clipBufA = new Float64Array(24);
const _clipBufB = new Float64Array(24);

function clipPolygonHalfPlane(
  src: Float64Array,
  srcLen: number,
  dst: Float64Array,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  insideSign: number,
): number {
  if (srcLen === 0) return 0;
  const ex = bx - ax;
  const ey = by - ay;
  let dstLen = 0;

  let prevX = src[(srcLen - 1) * 2];
  let prevY = src[(srcLen - 1) * 2 + 1];
  let prevSide = ((prevX - ax) * ey - (prevY - ay) * ex) * insideSign;
  let prevInside = prevSide <= 1e-12;

  for (let i = 0; i < srcLen; i++) {
    const currX = src[i * 2];
    const currY = src[i * 2 + 1];
    const currSide = ((currX - ax) * ey - (currY - ay) * ex) * insideSign;
    const currInside = currSide <= 1e-12;

    if (currInside !== prevInside) {
      const denom = prevSide - currSide;
      const t = Math.abs(denom) > 1e-18 ? clamp01(prevSide / denom) : 0.5;
      dst[dstLen * 2] = prevX + t * (currX - prevX);
      dst[dstLen * 2 + 1] = prevY + t * (currY - prevY);
      dstLen++;
    }
    if (currInside) {
      dst[dstLen * 2] = currX;
      dst[dstLen * 2 + 1] = currY;
      dstLen++;
    }

    prevX = currX;
    prevY = currY;
    prevSide = currSide;
    prevInside = currInside;
  }

  return dstLen;
}

/**
 * Tests two coplanar triangles with matching outward normals for positive-width 2D interior overlap.
 * Returns a 3D witness point inside the overlap polygon, or null if disjoint / boundary-only / jitter.
 */
function testCoplanarOverlap(
  a0x: number,
  a0y: number,
  a0z: number,
  a1x: number,
  a1y: number,
  a1z: number,
  a2x: number,
  a2y: number,
  a2z: number,
  b0x: number,
  b0y: number,
  b0z: number,
  b1x: number,
  b1y: number,
  b1z: number,
  b2x: number,
  b2y: number,
  b2z: number,
  nAx: number,
  nAy: number,
  nAz: number,
  outPoint: Float64Array,
): boolean {
  const anx = Math.abs(nAx);
  const any = Math.abs(nAy);
  const anz = Math.abs(nAz);

  // Drop the dominant normal axis to project cleanly to 2D (no foreshortening singularity)
  let dropAxis: 0 | 1 | 2 = 2;
  if (anx >= any && anx >= anz) dropAxis = 0;
  else if (any >= anx && any >= anz) dropAxis = 1;

  let au0: number, av0: number, au1: number, av1: number, au2: number, av2: number;
  let bu0: number, bv0: number, bu1: number, bv1: number, bu2: number, bv2: number;

  if (dropAxis === 0) {
    au0 = a0y; av0 = a0z; au1 = a1y; av1 = a1z; au2 = a2y; av2 = a2z;
    bu0 = b0y; bv0 = b0z; bu1 = b1y; bv1 = b1z; bu2 = b2y; bv2 = b2z;
  } else if (dropAxis === 1) {
    au0 = a0x; av0 = a0z; au1 = a1x; av1 = a1z; au2 = a2x; av2 = a2z;
    bu0 = b0x; bv0 = b0z; bu1 = b1x; bv1 = b1z; bu2 = b2x; bv2 = b2z;
  } else {
    au0 = a0x; av0 = a0y; au1 = a1x; av1 = a1y; au2 = a2x; av2 = a2y;
    bu0 = b0x; bv0 = b0y; bu1 = b1x; bv1 = b1y; bu2 = b2x; bv2 = b2y;
  }

  // Orientation sign of clip triangle A in 2D
  const orientA = (au1 - au0) * (av2 - av0) - (av1 - av0) * (au2 - au0);
  if (Math.abs(orientA) <= 1e-16) return false;
  // Note: clipPolygonHalfPlane treats (p - a) x (b - a) <= 0 as inside when insideSign = +1,
  // which corresponds to points to the LEFT of edge a->b (CCW triangle interior has orientA > 0).
  const insideSign = orientA > 0 ? 1 : -1;

  _clipBufA[0] = bu0; _clipBufA[1] = bv0;
  _clipBufA[2] = bu1; _clipBufA[3] = bv1;
  _clipBufA[4] = bu2; _clipBufA[5] = bv2;

  let len = clipPolygonHalfPlane(_clipBufA, 3, _clipBufB, au0, av0, au1, av1, insideSign);
  if (len < 3) return false;
  len = clipPolygonHalfPlane(_clipBufB, len, _clipBufA, au1, av1, au2, av2, insideSign);
  if (len < 3) return false;
  len = clipPolygonHalfPlane(_clipBufA, len, _clipBufB, au2, av2, au0, av0, insideSign);
  if (len < 3) return false;

  // Compute 2D signed area, perimeter, and vertex average centroid
  let area2 = 0;
  let perim = 0;
  let sumU = 0;
  let sumV = 0;
  for (let i = 0; i < len; i++) {
    const j = (i + 1) % len;
    const u0 = _clipBufB[i * 2];
    const v0 = _clipBufB[i * 2 + 1];
    const u1 = _clipBufB[j * 2];
    const v1 = _clipBufB[j * 2 + 1];
    area2 += u0 * v1 - u1 * v0;
    perim += Math.hypot(u1 - u0, v1 - v0);
    sumU += u0;
    sumV += v0;
  }

  const area = Math.abs(area2) * 0.5;
  if (area <= 1e-10 || perim <= 1e-10) return false;

  // Hydraulic radius (2 * area / perimeter) measures true overlap width in mm,
  // rejecting thin sub-micron float jitter slivers even along long edges.
  const inradius = (2 * area) / perim;
  if (inradius <= COPLANAR_INRADIUS_EPS) return false;

  const cu = sumU / len;
  const cv = sumV / len;

  // Lift 2D centroid back onto plane(T_A)
  if (dropAxis === 0) {
    outPoint[0] = a0x - (nAy * (cu - a0y) + nAz * (cv - a0z)) / nAx;
    outPoint[1] = cu;
    outPoint[2] = cv;
  } else if (dropAxis === 1) {
    outPoint[0] = cu;
    outPoint[1] = a0y - (nAx * (cu - a0x) + nAz * (cv - a0z)) / nAy;
    outPoint[2] = cv;
  } else {
    outPoint[0] = cu;
    outPoint[1] = cv;
    outPoint[2] = a0z - (nAx * (cu - a0x) + nAy * (cv - a0y)) / nAz;
  }

  return true;
}

// ============================================================================
// Exact Non-Coplanar Triangle-Triangle Penetration Test
// ============================================================================

interface SliceInterval {
  tMin: number;
  tMax: number;
  pMinX: number;
  pMinY: number;
  pMinZ: number;
  pMaxX: number;
  pMaxY: number;
  pMaxZ: number;
  straddles: boolean;
  inwardTouch: boolean;
  valid: boolean;
}

const _sliceA: SliceInterval = {
  tMin: 0, tMax: 0, pMinX: 0, pMinY: 0, pMinZ: 0, pMaxX: 0, pMaxY: 0, pMaxZ: 0,
  straddles: false, inwardTouch: false, valid: false,
};
const _sliceB: SliceInterval = {
  tMin: 0, tMax: 0, pMinX: 0, pMinY: 0, pMinZ: 0, pMaxX: 0, pMaxY: 0, pMaxZ: 0,
  straddles: false, inwardTouch: false, valid: false,
};

function computePlaneSlice(
  v0x: number, v0y: number, v0z: number,
  v1x: number, v1y: number, v1z: number,
  v2x: number, v2y: number, v2z: number,
  d0: number, d1: number, d2: number,
  lx: number, ly: number, lz: number,
  out: SliceInterval,
): void {
  const s0 = d0 > PLANE_EPS ? 1 : d0 < -PLANE_EPS ? -1 : 0;
  const s1 = d1 > PLANE_EPS ? 1 : d1 < -PLANE_EPS ? -1 : 0;
  const s2 = d2 > PLANE_EPS ? 1 : d2 < -PLANE_EPS ? -1 : 0;

  const hasPos = s0 > 0 || s1 > 0 || s2 > 0;
  const hasNeg = s0 < 0 || s1 < 0 || s2 < 0;

  out.straddles = hasPos && hasNeg;
  out.inwardTouch = hasNeg && !hasPos;

  let count = 0;
  let tMin = Infinity;
  let tMax = -Infinity;
  let pMinX = 0, pMinY = 0, pMinZ = 0;
  let pMaxX = 0, pMaxY = 0, pMaxZ = 0;

  const addPt = (px: number, py: number, pz: number) => {
    const t = px * lx + py * ly + pz * lz;
    if (count === 0) {
      tMin = tMax = t;
      pMinX = pMaxX = px;
      pMinY = pMaxY = py;
      pMinZ = pMaxZ = pz;
    } else {
      if (t < tMin) {
        tMin = t;
        pMinX = px; pMinY = py; pMinZ = pz;
      }
      if (t > tMax) {
        tMax = t;
        pMaxX = px; pMaxY = py; pMaxZ = pz;
      }
    }
    count++;
  };

  if (s0 === 0) addPt(v0x, v0y, v0z);
  if (s1 === 0) addPt(v1x, v1y, v1z);
  if (s2 === 0) addPt(v2x, v2y, v2z);

  if (s0 * s1 < 0) {
    const alpha = d0 / (d0 - d1);
    addPt(v0x + alpha * (v1x - v0x), v0y + alpha * (v1y - v0y), v0z + alpha * (v1z - v0z));
  }
  if (s1 * s2 < 0) {
    const alpha = d1 / (d1 - d2);
    addPt(v1x + alpha * (v2x - v1x), v1y + alpha * (v2y - v1y), v1z + alpha * (v2z - v1z));
  }
  if (s2 * s0 < 0) {
    const alpha = d2 / (d2 - d0);
    addPt(v2x + alpha * (v0x - v2x), v2y + alpha * (v0y - v2y), v2z + alpha * (v0z - v2z));
  }

  out.valid = count > 0;
  out.tMin = tMin;
  out.tMax = tMax;
  out.pMinX = pMinX;
  out.pMinY = pMinY;
  out.pMinZ = pMinZ;
  out.pMaxX = pMaxX;
  out.pMaxY = pMaxY;
  out.pMaxZ = pMaxZ;
}

function evalPointOnSlice(slice: SliceInterval, tTarget: number, out: Float64Array): void {
  const span = slice.tMax - slice.tMin;
  if (span <= 1e-12) {
    out[0] = slice.pMinX;
    out[1] = slice.pMinY;
    out[2] = slice.pMinZ;
    return;
  }
  const alpha = clamp01((tTarget - slice.tMin) / span);
  out[0] = slice.pMinX + alpha * (slice.pMaxX - slice.pMinX);
  out[1] = slice.pMinY + alpha * (slice.pMaxY - slice.pMinY);
  out[2] = slice.pMinZ + alpha * (slice.pMaxZ - slice.pMinZ);
}

/**
 * Exact solid-penetration test between triangle `ti` of `bvhA` and triangle `tj` of `bvhB`.
 * Distinguishes true interior penetration from flush/coplanar surface-to-surface touching.
 *
 * Returns a positive penetration score (segment overlap length or 1.0) if penetrating and writes
 * a witness point into `outPoint`; returns 0 if non-penetrating.
 */
function testTrianglesPenetration(
  bvhA: PartBvh,
  ti: number,
  bvhB: PartBvh,
  tj: number,
  bothReliableNormals: boolean,
  outPoint: Float64Array,
): number {
  const va = ti * 9;
  const a0x = bvhA.triVerts[va + 0], a0y = bvhA.triVerts[va + 1], a0z = bvhA.triVerts[va + 2];
  const a1x = bvhA.triVerts[va + 3], a1y = bvhA.triVerts[va + 4], a1z = bvhA.triVerts[va + 5];
  const a2x = bvhA.triVerts[va + 6], a2y = bvhA.triVerts[va + 7], a2z = bvhA.triVerts[va + 8];

  const na = ti * 3;
  const nAx = bvhA.triNormals[na + 0];
  const nAy = bvhA.triNormals[na + 1];
  const nAz = bvhA.triNormals[na + 2];

  const vb = tj * 9;
  const b0x = bvhB.triVerts[vb + 0], b0y = bvhB.triVerts[vb + 1], b0z = bvhB.triVerts[vb + 2];
  const b1x = bvhB.triVerts[vb + 3], b1y = bvhB.triVerts[vb + 4], b1z = bvhB.triVerts[vb + 5];
  const b2x = bvhB.triVerts[vb + 6], b2y = bvhB.triVerts[vb + 7], b2z = bvhB.triVerts[vb + 8];

  // Signed distances of B's vertices to plane(A) along outward normal nA
  const dB0 = (b0x - a0x) * nAx + (b0y - a0y) * nAy + (b0z - a0z) * nAz;
  const dB1 = (b1x - a0x) * nAx + (b1y - a0y) * nAy + (b1z - a0z) * nAz;
  const dB2 = (b2x - a0x) * nAx + (b2y - a0y) * nAy + (b2z - a0z) * nAz;

  const minDB = dB0 < dB1 ? (dB0 < dB2 ? dB0 : dB2) : dB1 < dB2 ? dB1 : dB2;
  const maxDB = dB0 > dB1 ? (dB0 > dB2 ? dB0 : dB2) : dB1 > dB2 ? dB1 : dB2;
  if (minDB > PLANE_EPS || maxDB < -PLANE_EPS) return 0;

  const nb = tj * 3;
  const nBx = bvhB.triNormals[nb + 0];
  const nBy = bvhB.triNormals[nb + 1];
  const nBz = bvhB.triNormals[nb + 2];

  // Signed distances of A's vertices to plane(B) along outward normal nB
  const dA0 = (a0x - b0x) * nBx + (a0y - b0y) * nBy + (a0z - b0z) * nBz;
  const dA1 = (a1x - b0x) * nBx + (a1y - b0y) * nBy + (a1z - b0z) * nBz;
  const dA2 = (a2x - b0x) * nBx + (a2y - b0y) * nBy + (a2z - b0z) * nBz;

  const minDA = dA0 < dA1 ? (dA0 < dA2 ? dA0 : dA2) : dA1 < dA2 ? dA1 : dA2;
  const maxDA = dA0 > dA1 ? (dA0 > dA2 ? dA0 : dA2) : dA1 > dA2 ? dA1 : dA2;
  if (minDA > PLANE_EPS || maxDA < -PLANE_EPS) return 0;

  // Cross product of normals gives the plane-plane intersection line direction
  const dx = nAy * nBz - nAz * nBy;
  const dy = nAz * nBx - nAx * nBz;
  const dz = nAx * nBy - nAy * nBx;
  const dLenSq = dx * dx + dy * dy + dz * dz;

  // Parallel / coplanar planes
  if (dLenSq <= 1e-8) {
    if (!bothReliableNormals) return 0;
    const normalDot = nAx * nBx + nAy * nBy + nAz * nBz;
    // Opposite normals => mating / flush surface contact, NOT penetration
    if (normalDot < COPLANAR_NORMAL_DOT) return 0;
    const overlaps = testCoplanarOverlap(
      a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z,
      b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z,
      nAx, nAy, nAz,
      outPoint,
    );
    return overlaps ? 0.5 : 0;
  }

  const invDLen = 1 / Math.sqrt(dLenSq);
  const lx = dx * invDLen;
  const ly = dy * invDLen;
  const lz = dz * invDLen;

  computePlaneSlice(a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z, dA0, dA1, dA2, lx, ly, lz, _sliceA);
  if (!_sliceA.valid) return 0;

  computePlaneSlice(b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z, dB0, dB1, dB2, lx, ly, lz, _sliceB);
  if (!_sliceB.valid) return 0;

  // Condition 1a: strict two-sided transverse crossing (interior of A pierces interior of B)
  if (_sliceA.straddles && _sliceB.straddles) {
    const ovMin = _sliceA.tMin > _sliceB.tMin ? _sliceA.tMin : _sliceB.tMin;
    const ovMax = _sliceA.tMax < _sliceB.tMax ? _sliceA.tMax : _sliceB.tMax;
    const ovLen = ovMax - ovMin;
    if (ovLen > OVERLAP_LEN_EPS) {
      evalPointOnSlice(_sliceA, 0.5 * (ovMin + ovMax), outPoint);
      return 1 + ovLen;
    }
    return 0;
  }

  if (!bothReliableNormals) return 0;

  // Condition 1b: A strictly crosses plane(B) while B enters the inward (-nA) side of A
  if (_sliceA.straddles && _sliceB.inwardTouch) {
    const spanB = _sliceB.tMax - _sliceB.tMin;
    if (spanB > OVERLAP_LEN_EPS) {
      const ovMin = _sliceA.tMin > _sliceB.tMin ? _sliceA.tMin : _sliceB.tMin;
      const ovMax = _sliceA.tMax < _sliceB.tMax ? _sliceA.tMax : _sliceB.tMax;
      const ovLen = ovMax - ovMin;
      if (ovLen > OVERLAP_LEN_EPS) {
        evalPointOnSlice(_sliceA, 0.5 * (ovMin + ovMax), outPoint);
        return ovLen;
      }
    } else {
      const tB = 0.5 * (_sliceB.tMin + _sliceB.tMax);
      if (tB > _sliceA.tMin + OVERLAP_LEN_EPS && tB < _sliceA.tMax - OVERLAP_LEN_EPS) {
        evalPointOnSlice(_sliceA, tB, outPoint);
        return 0.25;
      }
    }
  }

  // Condition 1b (symmetric): B strictly crosses plane(A) while A enters the inward (-nB) side of B
  if (_sliceB.straddles && _sliceA.inwardTouch) {
    const spanA = _sliceA.tMax - _sliceA.tMin;
    if (spanA > OVERLAP_LEN_EPS) {
      const ovMin = _sliceA.tMin > _sliceB.tMin ? _sliceA.tMin : _sliceB.tMin;
      const ovMax = _sliceA.tMax < _sliceB.tMax ? _sliceA.tMax : _sliceB.tMax;
      const ovLen = ovMax - ovMin;
      if (ovLen > OVERLAP_LEN_EPS) {
        evalPointOnSlice(_sliceB, 0.5 * (ovMin + ovMax), outPoint);
        return ovLen;
      }
    } else {
      const tA = 0.5 * (_sliceA.tMin + _sliceA.tMax);
      if (tA > _sliceB.tMin + OVERLAP_LEN_EPS && tA < _sliceB.tMax - OVERLAP_LEN_EPS) {
        evalPointOnSlice(_sliceB, tA, outPoint);
        return 0.25;
      }
    }
  }

  return 0;
}

// ============================================================================
// Dual-Tree BVH Penetration Pass
// ============================================================================

interface PenetrationResult {
  intersectingPairs: number;
  witnessPoint: [number, number, number];
}

const _tmpWitness = new Float64Array(3);

function detectMeshPenetration(bvhA: PartBvh, bvhB: PartBvh): PenetrationResult {
  if (bvhA.triCount === 0 || bvhB.triCount === 0) {
    return { intersectingPairs: 0, witnessPoint: [0, 0, 0] };
  }

  if (!aabbPairOverlapsEps(bvhA.nodeBounds, 0, bvhB.nodeBounds, 0, BROADPHASE_OVERLAP_EPS)) {
    return { intersectingPairs: 0, witnessPoint: [0, 0, 0] };
  }

  const bothReliableNormals = bvhA.hasReliableOutwardNormal && bvhB.hasReliableOutwardNormal;
  let intersectingPairs = 0;
  let bestScore = -1;
  let wx = 0, wy = 0, wz = 0;

  // Iterative stack-based dual-tree traversal (zero recursion overhead)
  const stackA: number[] = [0];
  const stackB: number[] = [0];

  while (stackA.length > 0) {
    const nodeA = stackA.pop()!;
    const nodeB = stackB.pop()!;

    const countA = bvhA.nodeCount[nodeA];
    const countB = bvhB.nodeCount[nodeB];

    if (countA > 0 && countB > 0) {
      const startA = bvhA.nodeLeft[nodeA];
      const startB = bvhB.nodeLeft[nodeB];
      for (let ia = 0; ia < countA; ia++) {
        const ti = bvhA.triOrder[startA + ia];
        const tOffA = ti * 6;
        for (let ib = 0; ib < countB; ib++) {
          const tj = bvhB.triOrder[startB + ib];
          const tOffB = tj * 6;
          if (!aabbPairOverlapsEps(bvhA.triBounds, tOffA, bvhB.triBounds, tOffB, BROADPHASE_OVERLAP_EPS)) {
            continue;
          }
          const score = testTrianglesPenetration(bvhA, ti, bvhB, tj, bothReliableNormals, _tmpWitness);
          if (score > 0) {
            intersectingPairs++;
            if (score > bestScore) {
              bestScore = score;
              wx = _tmpWitness[0];
              wy = _tmpWitness[1];
              wz = _tmpWitness[2];
            }
          }
        }
      }
      continue;
    }

    const splitA =
      countA === 0 &&
      (countB > 0 || nodeExtentSq(bvhA.nodeBounds, nodeA * 6) >= nodeExtentSq(bvhB.nodeBounds, nodeB * 6));

    if (splitA) {
      const leftA = bvhA.nodeLeft[nodeA];
      const rightA = bvhA.nodeRight[nodeA];
      if (aabbPairOverlapsEps(bvhA.nodeBounds, leftA * 6, bvhB.nodeBounds, nodeB * 6, BROADPHASE_OVERLAP_EPS)) {
        stackA.push(leftA);
        stackB.push(nodeB);
      }
      if (aabbPairOverlapsEps(bvhA.nodeBounds, rightA * 6, bvhB.nodeBounds, nodeB * 6, BROADPHASE_OVERLAP_EPS)) {
        stackA.push(rightA);
        stackB.push(nodeB);
      }
    } else {
      const leftB = bvhB.nodeLeft[nodeB];
      const rightB = bvhB.nodeRight[nodeB];
      if (aabbPairOverlapsEps(bvhA.nodeBounds, nodeA * 6, bvhB.nodeBounds, leftB * 6, BROADPHASE_OVERLAP_EPS)) {
        stackA.push(nodeA);
        stackB.push(leftB);
      }
      if (aabbPairOverlapsEps(bvhA.nodeBounds, nodeA * 6, bvhB.nodeBounds, rightB * 6, BROADPHASE_OVERLAP_EPS)) {
        stackA.push(nodeA);
        stackB.push(rightB);
      }
    }
  }

  return {
    intersectingPairs,
    witnessPoint: cleanPoint(wx, wy, wz),
  };
}

// ============================================================================
// Point-in-Solid Containment Detection (Handles Completely Nested Parts)
// ============================================================================

function lineIntersectsAabb(
  ox: number, oy: number, oz: number,
  invDx: number, invDy: number, invDz: number,
  bounds: Float64Array,
  off: number,
): boolean {
  const tx1 = (bounds[off + 0] - ox) * invDx;
  const tx2 = (bounds[off + 3] - ox) * invDx;
  let tMin = tx1 < tx2 ? tx1 : tx2;
  let tMax = tx1 > tx2 ? tx1 : tx2;

  const ty1 = (bounds[off + 1] - oy) * invDy;
  const ty2 = (bounds[off + 4] - oy) * invDy;
  const tyMin = ty1 < ty2 ? ty1 : ty2;
  const tyMax = ty1 > ty2 ? ty1 : ty2;
  if (tyMin > tMin) tMin = tyMin;
  if (tyMax < tMax) tMax = tyMax;

  const tz1 = (bounds[off + 2] - oz) * invDz;
  const tz2 = (bounds[off + 5] - oz) * invDz;
  const tzMin = tz1 < tz2 ? tz1 : tz2;
  const tzMax = tz1 > tz2 ? tz1 : tz2;
  if (tzMin > tMin) tMin = tzMin;
  if (tzMax < tMax) tMax = tzMax;

  return tMax >= tMin;
}

/**
 * Casts a bidirectional line `p + t * dir` through `host` BVH and checks whether both
 * `+dir` and `-dir` have odd intersection parity. Returns:
 *   1  => strictly inside solid
 *   0  => strictly outside solid
 *  -1  => grazing/ambiguous (ray hit edge/vertex or point lies on surface)
 */
function rayLineContainmentVote(
  host: PartBvh,
  px: number, py: number, pz: number,
  dx: number, dy: number, dz: number,
): -1 | 0 | 1 {
  const invDx = 1 / dx;
  const invDy = 1 / dy;
  const invDz = 1 / dz;

  let posHits = 0;
  let negHits = 0;

  const stack: number[] = [0];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (!lineIntersectsAabb(px, py, pz, invDx, invDy, invDz, host.nodeBounds, node * 6)) {
      continue;
    }

    const count = host.nodeCount[node];
    if (count > 0) {
      const start = host.nodeLeft[node];
      for (let i = 0; i < count; i++) {
        const ti = host.triOrder[start + i];
        if (!lineIntersectsAabb(px, py, pz, invDx, invDy, invDz, host.triBounds, ti * 6)) {
          continue;
        }
        const vo = ti * 9;
        const v0x = host.triVerts[vo + 0], v0y = host.triVerts[vo + 1], v0z = host.triVerts[vo + 2];
        const e1x = host.triVerts[vo + 3] - v0x;
        const e1y = host.triVerts[vo + 4] - v0y;
        const e1z = host.triVerts[vo + 5] - v0z;
        const e2x = host.triVerts[vo + 6] - v0x;
        const e2y = host.triVerts[vo + 7] - v0y;
        const e2z = host.triVerts[vo + 8] - v0z;

        // Möller-Trumbore line-triangle intersection
        const hx = dy * e2z - dz * e2y;
        const hy = dz * e2x - dx * e2z;
        const hz = dx * e2y - dy * e2x;
        const det = e1x * hx + e1y * hy + e1z * hz;
        if (Math.abs(det) < 1e-12) continue;

        const invDet = 1 / det;
        const sx = px - v0x;
        const sy = py - v0y;
        const sz = pz - v0z;
        const u = (sx * hx + sy * hy + sz * hz) * invDet;
        if (u < -1e-7 || u > 1 + 1e-7) continue;

        const qx = sy * e1z - sz * e1y;
        const qy = sz * e1x - sx * e1z;
        const qz = sx * e1y - sy * e1x;
        const v = (dx * qx + dy * qy + dz * qz) * invDet;
        if (v < -1e-7 || u + v > 1 + 1e-7) continue;

        // Reject grazing edge/vertex hits to stay immune to double-counting
        if (u < 1e-6 || v < 1e-6 || 1 - u - v < 1e-6) return -1;

        const t = (e2x * qx + e2y * qy + e2z * qz) * invDet;
        // Point lies right on the host surface -> ambiguous
        if (Math.abs(t) <= PLANE_EPS) return -1;

        if (t > 0) posHits++;
        else negHits++;
      }
    } else {
      stack.push(host.nodeLeft[node], host.nodeRight[node]);
    }
  }

  return (posHits & 1) === 1 && (negHits & 1) === 1 ? 1 : 0;
}

function isPointStrictlyInsideSolid(host: PartBvh, px: number, py: number, pz: number): boolean {
  if (!host.hasReliableOutwardNormal || host.triCount === 0) return false;
  const b = host.bbox;
  if (
    px <= b.min[0] + PLANE_EPS || px >= b.max[0] - PLANE_EPS ||
    py <= b.min[1] + PLANE_EPS || py >= b.max[1] - PLANE_EPS ||
    pz <= b.min[2] + PLANE_EPS || pz >= b.max[2] - PLANE_EPS
  ) {
    return false;
  }

  let insideVotes = 0;
  let validVotes = 0;

  for (let i = 0; i < CONTAINMENT_RAYS.length; i++) {
    const [dx, dy, dz] = CONTAINMENT_RAYS[i];
    const vote = rayLineContainmentVote(host, px, py, pz, dx, dy, dz);
    if (vote < 0) continue;
    validVotes++;
    if (vote === 1) insideVotes++;
    if (validVotes >= 3 && (insideVotes >= 2 || validVotes - insideVotes >= 2)) {
      break;
    }
  }

  return validVotes > 0 && insideVotes * 2 > validVotes;
}

/**
 * Checks whether any part of `inner` is strictly contained inside `host` when their
 * boundary meshes do not transversely intersect (e.g., nested solid inside a larger block).
 */
function findContainmentWitness(inner: PartBvh, host: PartBvh): [number, number, number] | null {
  if (!host.hasReliableOutwardNormal || inner.triCount === 0 || host.triCount === 0) {
    return null;
  }

  const hb = host.bbox;
  const ib = inner.bbox;

  // Require strict interior AABB overlap
  if (
    Math.min(hb.max[0], ib.max[0]) - Math.max(hb.min[0], ib.min[0]) <= PLANE_EPS ||
    Math.min(hb.max[1], ib.max[1]) - Math.max(hb.min[1], ib.min[1]) <= PLANE_EPS ||
    Math.min(hb.max[2], ib.max[2]) - Math.max(hb.min[2], ib.min[2]) <= PLANE_EPS
  ) {
    return null;
  }

  // Sample up to 12 spread-out centroids of `inner` that lie strictly inside `host.bbox`
  const maxSamples = 12;
  const step = Math.max(1, Math.floor(inner.triCount / maxSamples));
  let tested = 0;

  for (let ti = 0; ti < inner.triCount && tested < maxSamples; ti += step) {
    const cx = inner.triCenters[ti * 3 + 0];
    const cy = inner.triCenters[ti * 3 + 1];
    const cz = inner.triCenters[ti * 3 + 2];
    if (
      cx <= hb.min[0] + PLANE_EPS || cx >= hb.max[0] - PLANE_EPS ||
      cy <= hb.min[1] + PLANE_EPS || cy >= hb.max[1] - PLANE_EPS ||
      cz <= hb.min[2] + PLANE_EPS || cz >= hb.max[2] - PLANE_EPS
    ) {
      continue;
    }
    tested++;
    if (isPointStrictlyInsideSolid(host, cx, cy, cz)) {
      return cleanPoint(cx, cy, cz);
    }
  }

  return null;
}

// ============================================================================
// Exact Triangle-Triangle Minimum Euclidean Distance
// ============================================================================

const _cpOut1 = new Float64Array(3);
const _cpOut2 = new Float64Array(3);

/**
 * Closest point on triangle (a, b, c) to query point p (Ericson, Real-Time Collision Detection §5.1.5).
 */
function closestPointOnTriangle(
  px: number, py: number, pz: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
  out: Float64Array,
): void {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;

  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) {
    out[0] = ax; out[1] = ay; out[2] = az;
    return;
  }

  const bpx = px - bx, bpy = py - by, bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) {
    out[0] = bx; out[1] = by; out[2] = bz;
    return;
  }

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const denom = d1 - d3;
    const v = denom > 1e-18 ? d1 / denom : 0;
    out[0] = ax + v * abx;
    out[1] = ay + v * aby;
    out[2] = az + v * abz;
    return;
  }

  const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) {
    out[0] = cx; out[1] = cy; out[2] = cz;
    return;
  }

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const denom = d2 - d6;
    const w = denom > 1e-18 ? d2 / denom : 0;
    out[0] = ax + w * acx;
    out[1] = ay + w * acy;
    out[2] = az + w * acz;
    return;
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const denom = d4 - d3 + (d5 - d6);
    const w = denom > 1e-18 ? (d4 - d3) / denom : 0;
    out[0] = bx + w * (cx - bx);
    out[1] = by + w * (cy - by);
    out[2] = bz + w * (cz - bz);
    return;
  }

  const sum = va + vb + vc;
  if (sum <= 1e-18) {
    out[0] = ax; out[1] = ay; out[2] = az;
    return;
  }
  const invSum = 1 / sum;
  const v = vb * invSum;
  const w = vc * invSum;
  out[0] = ax + abx * v + acx * w;
  out[1] = ay + aby * v + acy * w;
  out[2] = az + abz * v + acz * w;
}

/**
 * Closest pair of points between line segments [p1, q1] and [p2, q2]
 * (Ericson, Real-Time Collision Detection §5.1.9). Returns squared distance.
 */
function closestPointsBetweenSegments(
  p1x: number, p1y: number, p1z: number,
  q1x: number, q1y: number, q1z: number,
  p2x: number, p2y: number, p2z: number,
  q2x: number, q2y: number, q2z: number,
  out1: Float64Array,
  out2: Float64Array,
): number {
  const d1x = q1x - p1x, d1y = q1y - p1y, d1z = q1z - p1z;
  const d2x = q2x - p2x, d2y = q2y - p2y, d2z = q2z - p2z;
  const rx = p1x - p2x, ry = p1y - p2y, rz = p1z - p2z;

  const a = d1x * d1x + d1y * d1y + d1z * d1z;
  const e = d2x * d2x + d2y * d2y + d2z * d2z;
  const f = d2x * rx + d2y * ry + d2z * rz;

  let s = 0;
  let t = 0;

  if (a <= 1e-18 && e <= 1e-18) {
    s = 0;
    t = 0;
  } else if (a <= 1e-18) {
    s = 0;
    t = clamp01(f / e);
  } else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (e <= 1e-18) {
      t = 0;
      s = clamp01(-c / a);
    } else {
      const b = d1x * d2x + d1y * d2y + d1z * d2z;
      const denom = a * e - b * b;
      if (denom > 1e-18) {
        s = clamp01((b * f - c * e) / denom);
      } else {
        s = 0;
      }
      const tnom = b * s + f;
      if (tnom < 0) {
        t = 0;
        s = clamp01(-c / a);
      } else if (tnom > e) {
        t = 1;
        s = clamp01((b - c) / a);
      } else {
        t = tnom / e;
      }
    }
  }

  const c1x = p1x + d1x * s;
  const c1y = p1y + d1y * s;
  const c1z = p1z + d1z * s;
  const c2x = p2x + d2x * t;
  const c2y = p2y + d2y * t;
  const c2z = p2z + d2z * t;

  out1[0] = c1x; out1[1] = c1y; out1[2] = c1z;
  out2[0] = c2x; out2[1] = c2y; out2[2] = c2z;

  const dx = c1x - c2x;
  const dy = c1y - c2y;
  const dz = c1z - c2z;
  return dx * dx + dy * dy + dz * dz;
}

interface DistanceAccumulator {
  bestDistSq: number;
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
}

/**
 * Evaluates exact minimum squared Euclidean distance between triangle `ti` of `bvhA` and
 * triangle `tj` of `bvhB` via all 6 vertex-triangle projections + all 9 edge-edge queries.
 * Updates `acc` in-place whenever a strictly closer witness pair is found.
 */
function updateMinDistanceTriTri(
  bvhA: PartBvh,
  ti: number,
  bvhB: PartBvh,
  tj: number,
  acc: DistanceAccumulator,
): void {
  const va = ti * 9;
  const a0x = bvhA.triVerts[va + 0], a0y = bvhA.triVerts[va + 1], a0z = bvhA.triVerts[va + 2];
  const a1x = bvhA.triVerts[va + 3], a1y = bvhA.triVerts[va + 4], a1z = bvhA.triVerts[va + 5];
  const a2x = bvhA.triVerts[va + 6], a2y = bvhA.triVerts[va + 7], a2z = bvhA.triVerts[va + 8];

  const vb = tj * 9;
  const b0x = bvhB.triVerts[vb + 0], b0y = bvhB.triVerts[vb + 1], b0z = bvhB.triVerts[vb + 2];
  const b1x = bvhB.triVerts[vb + 3], b1y = bvhB.triVerts[vb + 4], b1z = bvhB.triVerts[vb + 5];
  const b2x = bvhB.triVerts[vb + 6], b2y = bvhB.triVerts[vb + 7], b2z = bvhB.triVerts[vb + 8];

  const checkVertexToB = (px: number, py: number, pz: number) => {
    closestPointOnTriangle(px, py, pz, b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z, _cpOut2);
    const dx = px - _cpOut2[0];
    const dy = py - _cpOut2[1];
    const dz = pz - _cpOut2[2];
    const dSq = dx * dx + dy * dy + dz * dz;
    if (dSq < acc.bestDistSq) {
      acc.bestDistSq = dSq;
      acc.ax = px; acc.ay = py; acc.az = pz;
      acc.bx = _cpOut2[0]; acc.by = _cpOut2[1]; acc.bz = _cpOut2[2];
    }
  };

  const checkVertexToA = (px: number, py: number, pz: number) => {
    closestPointOnTriangle(px, py, pz, a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z, _cpOut1);
    const dx = _cpOut1[0] - px;
    const dy = _cpOut1[1] - py;
    const dz = _cpOut1[2] - pz;
    const dSq = dx * dx + dy * dy + dz * dz;
    if (dSq < acc.bestDistSq) {
      acc.bestDistSq = dSq;
      acc.ax = _cpOut1[0]; acc.ay = _cpOut1[1]; acc.az = _cpOut1[2];
      acc.bx = px; acc.by = py; acc.bz = pz;
    }
  };

  // 6 vertex-triangle tests
  checkVertexToB(a0x, a0y, a0z);
  checkVertexToB(a1x, a1y, a1z);
  checkVertexToB(a2x, a2y, a2z);
  checkVertexToA(b0x, b0y, b0z);
  checkVertexToA(b1x, b1y, b1z);
  checkVertexToA(b2x, b2y, b2z);

  if (acc.bestDistSq <= DIST_SQ_PRUNE_EPS) return;

  const checkEdgeEdge = (
    p1x: number, p1y: number, p1z: number,
    q1x: number, q1y: number, q1z: number,
    p2x: number, p2y: number, p2z: number,
    q2x: number, q2y: number, q2z: number,
  ) => {
    const dSq = closestPointsBetweenSegments(
      p1x, p1y, p1z, q1x, q1y, q1z,
      p2x, p2y, p2z, q2x, q2y, q2z,
      _cpOut1, _cpOut2,
    );
    if (dSq < acc.bestDistSq) {
      acc.bestDistSq = dSq;
      acc.ax = _cpOut1[0]; acc.ay = _cpOut1[1]; acc.az = _cpOut1[2];
      acc.bx = _cpOut2[0]; acc.by = _cpOut2[1]; acc.bz = _cpOut2[2];
    }
  };

  // 9 edge-edge tests
  checkEdgeEdge(a0x, a0y, a0z, a1x, a1y, a1z, b0x, b0y, b0z, b1x, b1y, b1z);
  checkEdgeEdge(a0x, a0y, a0z, a1x, a1y, a1z, b1x, b1y, b1z, b2x, b2y, b2z);
  checkEdgeEdge(a0x, a0y, a0z, a1x, a1y, a1z, b2x, b2y, b2z, b0x, b0y, b0z);

  checkEdgeEdge(a1x, a1y, a1z, a2x, a2y, a2z, b0x, b0y, b0z, b1x, b1y, b1z);
  checkEdgeEdge(a1x, a1y, a1z, a2x, a2y, a2z, b1x, b1y, b1z, b2x, b2y, b2z);
  checkEdgeEdge(a1x, a1y, a1z, a2x, a2y, a2z, b2x, b2y, b2z, b0x, b0y, b0z);

  checkEdgeEdge(a2x, a2y, a2z, a0x, a0y, a0z, b0x, b0y, b0z, b1x, b1y, b1z);
  checkEdgeEdge(a2x, a2y, a2z, a0x, a0y, a0z, b1x, b1y, b1z, b2x, b2y, b2z);
  checkEdgeEdge(a2x, a2y, a2z, a0x, a0y, a0z, b2x, b2y, b2z, b0x, b0y, b0z);
}

function evaluateLeafPairDistance(
  bvhA: PartBvh,
  nodeA: number,
  bvhB: PartBvh,
  nodeB: number,
  acc: DistanceAccumulator,
): void {
  const startA = bvhA.nodeLeft[nodeA];
  const countA = bvhA.nodeCount[nodeA];
  const startB = bvhB.nodeLeft[nodeB];
  const countB = bvhB.nodeCount[nodeB];

  for (let ia = 0; ia < countA; ia++) {
    const ti = bvhA.triOrder[startA + ia];
    const offA = ti * 6;
    for (let ib = 0; ib < countB; ib++) {
      const tj = bvhB.triOrder[startB + ib];
      const offB = tj * 6;
      if (aabbPairDistanceSq(bvhA.triBounds, offA, bvhB.triBounds, offB) >= acc.bestDistSq - DIST_SQ_PRUNE_EPS) {
        continue;
      }
      updateMinDistanceTriTri(bvhA, ti, bvhB, tj, acc);
      if (acc.bestDistSq <= DIST_SQ_PRUNE_EPS) return;
    }
  }
}

/**
 * Dual-tree BVH best-first branch-and-bound for globally exact minimum surface distance
 * and closest witness points between two triangle meshes.
 */
function computeExactMinSurfaceDistance(
  bvhA: PartBvh,
  bvhB: PartBvh,
): { minDistanceMm: number; pointA: [number, number, number]; pointB: [number, number, number] } {
  // Fallback when either mesh has no valid triangles: compute exact bbox-to-bbox closest points
  if (bvhA.triCount === 0 || bvhB.triCount === 0) {
    return computeBboxClosestPoints(bvhA.bbox, bvhB.bbox);
  }

  const acc: DistanceAccumulator = {
    bestDistSq: Infinity,
    ax: 0, ay: 0, az: 0,
    bx: 0, by: 0, bz: 0,
  };

  // 1. Greedy O(log N) descent to seed a tight upper bound immediately
  let gA = 0;
  let gB = 0;
  while (bvhA.nodeCount[gA] === 0 || bvhB.nodeCount[gB] === 0) {
    const countA = bvhA.nodeCount[gA];
    const countB = bvhB.nodeCount[gB];
    const splitA =
      countA === 0 &&
      (countB > 0 || nodeExtentSq(bvhA.nodeBounds, gA * 6) >= nodeExtentSq(bvhB.nodeBounds, gB * 6));
    if (splitA) {
      const l = bvhA.nodeLeft[gA];
      const r = bvhA.nodeRight[gA];
      const dl = aabbPairDistanceSq(bvhA.nodeBounds, l * 6, bvhB.nodeBounds, gB * 6);
      const dr = aabbPairDistanceSq(bvhA.nodeBounds, r * 6, bvhB.nodeBounds, gB * 6);
      gA = dl <= dr ? l : r;
    } else {
      const l = bvhB.nodeLeft[gB];
      const r = bvhB.nodeRight[gB];
      const dl = aabbPairDistanceSq(bvhA.nodeBounds, gA * 6, bvhB.nodeBounds, l * 6);
      const dr = aabbPairDistanceSq(bvhA.nodeBounds, gA * 6, bvhB.nodeBounds, r * 6);
      gB = dl <= dr ? l : r;
    }
  }
  evaluateLeafPairDistance(bvhA, gA, bvhB, gB, acc);

  // If greedy descent already proves global optimality (e.g., touching or parallel facing plates), return immediately
  const rootLb = aabbPairDistanceSq(bvhA.nodeBounds, 0, bvhB.nodeBounds, 0);
  if (acc.bestDistSq <= DIST_SQ_PRUNE_EPS || rootLb >= acc.bestDistSq - DIST_SQ_PRUNE_EPS) {
    return {
      minDistanceMm: cleanZero(Math.sqrt(Math.max(0, acc.bestDistSq))),
      pointA: cleanPoint(acc.ax, acc.ay, acc.az),
      pointB: cleanPoint(acc.bx, acc.by, acc.bz),
    };
  }

  // 2. Best-first min-heap branch-and-bound
  const heapA: number[] = [];
  const heapB: number[] = [];
  const heapDist: number[] = [];

  const heapPush = (na: number, nb: number, d: number) => {
    let i = heapDist.length;
    heapA.push(na);
    heapB.push(nb);
    heapDist.push(d);
    while (i > 0) {
      const p = (i - 1) >>> 1;
      if (heapDist[p] <= d) break;
      heapA[i] = heapA[p];
      heapB[i] = heapB[p];
      heapDist[i] = heapDist[p];
      i = p;
    }
    heapA[i] = na;
    heapB[i] = nb;
    heapDist[i] = d;
  };

  heapPush(0, 0, rootLb);

  while (heapDist.length > 0) {
    const topDist = heapDist[0];
    if (topDist >= acc.bestDistSq - DIST_SQ_PRUNE_EPS) {
      break;
    }

    const nodeA = heapA[0];
    const nodeB = heapB[0];

    // Pop min from heap
    const lastIdx = heapDist.length - 1;
    const lastA = heapA.pop()!;
    const lastB = heapB.pop()!;
    const lastD = heapDist.pop()!;
    if (lastIdx > 0) {
      let i = 0;
      const half = lastIdx >>> 1;
      while (i < half) {
        let child = (i << 1) + 1;
        const right = child + 1;
        if (right < lastIdx && heapDist[right] < heapDist[child]) {
          child = right;
        }
        if (lastD <= heapDist[child]) break;
        heapA[i] = heapA[child];
        heapB[i] = heapB[child];
        heapDist[i] = heapDist[child];
        i = child;
      }
      heapA[i] = lastA;
      heapB[i] = lastB;
      heapDist[i] = lastD;
    }

    const countA = bvhA.nodeCount[nodeA];
    const countB = bvhB.nodeCount[nodeB];

    if (countA > 0 && countB > 0) {
      evaluateLeafPairDistance(bvhA, nodeA, bvhB, nodeB, acc);
      if (acc.bestDistSq <= DIST_SQ_PRUNE_EPS) break;
      continue;
    }

    const splitA =
      countA === 0 &&
      (countB > 0 || nodeExtentSq(bvhA.nodeBounds, nodeA * 6) >= nodeExtentSq(bvhB.nodeBounds, nodeB * 6));

    const cutoff = acc.bestDistSq - DIST_SQ_PRUNE_EPS;
    if (splitA) {
      const leftA = bvhA.nodeLeft[nodeA];
      const rightA = bvhA.nodeRight[nodeA];
      const dL = aabbPairDistanceSq(bvhA.nodeBounds, leftA * 6, bvhB.nodeBounds, nodeB * 6);
      if (dL < cutoff) heapPush(leftA, nodeB, dL);
      const dR = aabbPairDistanceSq(bvhA.nodeBounds, rightA * 6, bvhB.nodeBounds, nodeB * 6);
      if (dR < cutoff) heapPush(rightA, nodeB, dR);
    } else {
      const leftB = bvhB.nodeLeft[nodeB];
      const rightB = bvhB.nodeRight[nodeB];
      const dL = aabbPairDistanceSq(bvhA.nodeBounds, nodeA * 6, bvhB.nodeBounds, leftB * 6);
      if (dL < cutoff) heapPush(nodeA, leftB, dL);
      const dR = aabbPairDistanceSq(bvhA.nodeBounds, nodeA * 6, bvhB.nodeBounds, rightB * 6);
      if (dR < cutoff) heapPush(nodeA, rightB, dR);
    }
  }

  return {
    minDistanceMm: cleanZero(Math.sqrt(Math.max(0, acc.bestDistSq))),
    pointA: cleanPoint(acc.ax, acc.ay, acc.az),
    pointB: cleanPoint(acc.bx, acc.by, acc.bz),
  };
}

function computeBboxClosestPoints(
  a: BoundingBox3D,
  b: BoundingBox3D,
): { minDistanceMm: number; pointA: [number, number, number]; pointB: [number, number, number] } {
  const pA: [number, number, number] = [0, 0, 0];
  const pB: [number, number, number] = [0, 0, 0];
  for (let axis = 0; axis < 3; axis++) {
    if (a.max[axis] < b.min[axis]) {
      pA[axis] = a.max[axis];
      pB[axis] = b.min[axis];
    } else if (b.max[axis] < a.min[axis]) {
      pA[axis] = a.min[axis];
      pB[axis] = b.max[axis];
    } else {
      const mid = 0.5 * (Math.max(a.min[axis], b.min[axis]) + Math.min(a.max[axis], b.max[axis]));
      pA[axis] = mid;
      pB[axis] = mid;
    }
  }
  return {
    minDistanceMm: cleanZero(Math.hypot(pA[0] - pB[0], pA[1] - pB[1], pA[2] - pB[2])),
    pointA: cleanPoint(pA[0], pA[1], pA[2]),
    pointB: cleanPoint(pB[0], pB[1], pB[2]),
  };
}

// ============================================================================
// Public Assembly Clearance & Interference Analyzer
// ============================================================================

const STATUS_SEVERITY_RANK: Record<ClearanceStatus, number> = {
  collision: 0,
  tight: 1,
  touching: 2,
  clear: 3,
};

/**
 * Evaluates exact pairwise interference, flush contact, tight clearance, and minimum surface
 * distance across every unique unordered pair of parts in a multi-part CAD assembly.
 */
export function analyzeAssemblyClearance(
  parts: TessellatedPart[],
  options?: AssemblyClearanceOptions,
): AssemblyClearanceReport {
  if (parts.length <= 1) {
    return {
      pairCount: 0,
      collisionCount: 0,
      tightCount: 0,
      touchingCount: 0,
      pairs: [],
    };
  }

  const tightClearanceMm =
    options?.tightClearanceMm !== undefined &&
    Number.isFinite(options.tightClearanceMm) &&
    options.tightClearanceMm > 0
      ? options.tightClearanceMm
      : DEFAULT_TIGHT_CLEARANCE_MM;

  // Retrieve cached geometry BVH per part (reused across all pairs and across runs)
  const n = parts.length;
  const bvhs = new Array<PartBvh>(n);
  const minX = new Float64Array(n);
  const maxX = new Float64Array(n);
  const sapOrder = new Int32Array(n);

  for (let i = 0; i < n; i++) {
    const bvh = getOrBuildPartBvh(parts[i]);
    bvhs[i] = bvh;
    minX[i] = bvh.bbox.min[0];
    maxX[i] = bvh.bbox.max[0];
    sapOrder[i] = i;
  }

  // X-axis Sweep-and-Prune ordering: sort part indices by bbox minX ascending
  sapOrder.sort((a, b) => minX[a] - minX[b]);

  // For medium/large assemblies (>= 16 parts), pairs separated by more than tightClearanceMm + margin
  // are guaranteed 'clear' and use fast AABB lower-bound distances without entering BVH traversal.
  const useLargeAssemblyCutoff = n >= 16;
  const exactDistCutoff = useLargeAssemblyCutoff
    ? Math.max(tightClearanceMm + 2.0, tightClearanceMm * 4)
    : Infinity;

  const pairs: PartPairClearance[] = [];
  let collisionCount = 0;
  let tightCount = 0;
  let touchingCount = 0;

  for (let si = 0; si < n; si++) {
    const idxI = sapOrder[si];
    const maxXI = maxX[idxI];

    for (let sj = si + 1; sj < n; sj++) {
      const idxJ = sapOrder[sj];
      const dx = minX[idxJ] - maxXI;

      // Preserve canonical original part order (partA = lower index, partB = higher index)
      const i = idxI < idxJ ? idxI : idxJ;
      const j = idxI < idxJ ? idxJ : idxI;
      const partA = parts[i];
      const partB = parts[j];
      const bvhA = bvhs[i];
      const bvhB = bvhs[j];

      // X-axis Sweep-and-Prune early exit for large assemblies:
      // Once minX[sj] - maxX[si] > exactDistCutoff, ALL remaining sk >= sj are strictly farther
      // along X and guaranteed 'clear' -> emit fast AABB lower-bound distances in a tight loop.
      if (useLargeAssemblyCutoff && dx > exactDistCutoff) {
        for (let sk = sj; sk < n; sk++) {
          const idxK = sapOrder[sk];
          const pi = idxI < idxK ? idxI : idxK;
          const pj = idxI < idxK ? idxK : idxI;
          const distResult = computeBboxClosestPoints(bvhs[pi].bbox, bvhs[pj].bbox);
          pairs.push({
            partAId: parts[pi].id,
            partAName: parts[pi].name,
            partBId: parts[pj].id,
            partBName: parts[pj].name,
            status: 'clear',
            minDistanceMm: distResult.minDistanceMm,
            intersectingPairs: 0,
            pointA: distResult.pointA,
            pointB: distResult.pointB,
          });
        }
        break;
      }

      // 1. Broad-phase 3D AABB gap check
      const broadphaseGap = aabbDistance(bvhA.bbox, bvhB.bbox);

      // Fast path for non-nearby pairs on large assemblies
      if (useLargeAssemblyCutoff && broadphaseGap > exactDistCutoff) {
        const distResult = computeBboxClosestPoints(bvhA.bbox, bvhB.bbox);
        pairs.push({
          partAId: partA.id,
          partAName: partA.name,
          partBId: partB.id,
          partBName: partB.name,
          status: 'clear',
          minDistanceMm: distResult.minDistanceMm,
          intersectingPairs: 0,
          pointA: distResult.pointA,
          pointB: distResult.pointB,
        });
        continue;
      }

      let intersectingPairs = 0;
      let collisionWitness: [number, number, number] | null = null;

      // 2. Narrow-phase penetration + containment check (only needed when AABBs overlap/touch)
      if (dx <= BROADPHASE_OVERLAP_EPS && broadphaseGap <= BROADPHASE_OVERLAP_EPS) {
        const pen = detectMeshPenetration(bvhA, bvhB);
        if (pen.intersectingPairs > 0) {
          intersectingPairs = pen.intersectingPairs;
          collisionWitness = pen.witnessPoint;
        } else {
          // Check strict solid-inside-solid nesting (disjoint boundaries, overlapping volume)
          const containedBInA = findContainmentWitness(bvhB, bvhA);
          if (containedBInA) {
            intersectingPairs = 1;
            collisionWitness = containedBInA;
          } else {
            const containedAInB = findContainmentWitness(bvhA, bvhB);
            if (containedAInB) {
              intersectingPairs = 1;
              collisionWitness = containedAInB;
            }
          }
        }
      }

      if (intersectingPairs > 0 && collisionWitness) {
        collisionCount++;
        pairs.push({
          partAId: partA.id,
          partAName: partA.name,
          partBId: partB.id,
          partBName: partB.name,
          status: 'collision',
          minDistanceMm: 0,
          intersectingPairs,
          pointA: collisionWitness,
          pointB: [collisionWitness[0], collisionWitness[1], collisionWitness[2]],
        });
        continue;
      }

      // 3. Exact minimum Euclidean surface distance & witness points via dual-tree BVH branch-and-bound.
      const distResult = computeExactMinSurfaceDistance(bvhA, bvhB);
      let status: ClearanceStatus;
      if (distResult.minDistanceMm <= TOUCHING_THRESHOLD_MM) {
        status = 'touching';
        touchingCount++;
      } else if (distResult.minDistanceMm < tightClearanceMm) {
        status = 'tight';
        tightCount++;
      } else {
        status = 'clear';
      }

      pairs.push({
        partAId: partA.id,
        partAName: partA.name,
        partBId: partB.id,
        partBName: partB.name,
        status,
        minDistanceMm: distResult.minDistanceMm,
        intersectingPairs: 0,
        pointA: distResult.pointA,
        pointB: distResult.pointB,
      });
    }
  }

  // Sort most critical pairs first (collisions -> tight -> touching -> clear), then closest distance
  pairs.sort((a, b) => {
    const rankDiff = STATUS_SEVERITY_RANK[a.status] - STATUS_SEVERITY_RANK[b.status];
    if (rankDiff !== 0) return rankDiff;
    return a.minDistanceMm - b.minDistanceMm;
  });

  return {
    pairCount: pairs.length,
    collisionCount,
    tightCount,
    touchingCount,
    pairs,
  };
}
