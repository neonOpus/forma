import type { TessellatedPart } from '../kernel/types';

export interface PartWallThicknessSummary {
  partName: string;
  minThicknessMm: number;
  medianThicknessMm: number;
  maxThicknessMm: number;
  thinAreaPercent: number;
  status: 'pass' | 'warning' | 'critical';
}

export interface WallThicknessReport {
  minSafeWallMm: number;
  minThicknessMm: number;
  medianThicknessMm: number;
  thinAreaPercent: number;
  status: 'pass' | 'warning' | 'critical';
  partSummaries: PartWallThicknessSummary[];
  vertexColors: Record<string, Float32Array>;
  solveMs: number;
}

const LEAF_SIZE = 8;
const MIN_SLIVER_MM = 0.05;
const DEDUP_VERTEX_THRESHOLD = 4000;
const PROBE_TILT_RAD = (10 * Math.PI) / 180;
const PROBE_COS = Math.cos(PROBE_TILT_RAD);
const PROBE_SIN = Math.sin(PROBE_TILT_RAD);

// Three mutually skewed irrational unit ray directions for unambiguous parity tests
const PARITY_DIRS: ReadonlyArray<readonly [number, number, number]> = (() => {
  const raw: Array<[number, number, number]> = [
    [1.0, 0.131723, 0.073191],
    [0.089137, 1.0, 0.147329],
    [0.117319, 0.061937, 1.0],
  ];
  return raw.map(([x, y, z]) => {
    const inv = 1 / Math.hypot(x, y, z);
    return [x * inv, y * inv, z * inv] as const;
  });
})();

const COLOR_CRITICAL: readonly [number, number, number] = [0.95, 0.16, 0.24]; // Crimson Red
const COLOR_WARNING: readonly [number, number, number] = [0.96, 0.62, 0.08]; // Amber/Orange
const COLOR_SAFE: readonly [number, number, number] = [0.08, 0.78, 0.52]; // Emerald Green
const COLOR_THICK: readonly [number, number, number] = [0.18, 0.54, 0.96]; // Cool Cyan/Blue

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function lerpRgb(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number,
): [number, number, number] {
  const u = clamp01(t);
  return [
    clamp01(a[0] + (b[0] - a[0]) * u),
    clamp01(a[1] + (b[1] - a[1]) * u),
    clamp01(a[2] + (b[2] - a[2]) * u),
  ];
}

/**
 * Maps a measured wall thickness (mm) relative to `minSafeWallMm` to an RGB triple in `[0, 1]`.
 *  - `<= 0.65 * safe`: Crimson Red `[0.95, 0.16, 0.24]`
 *  - `0.65 * safe .. 1.0 * safe`: Crimson Red -> Amber/Orange `[0.96, 0.62, 0.08]`
 *  - `1.0 * safe .. 2.0 * safe`: Amber/Orange -> Emerald Green `[0.08, 0.78, 0.52]`
 *  - `> 2.0 * safe`: Emerald Green -> Cool Cyan/Blue `[0.18, 0.54, 0.96]`
 */
export function mapWallThicknessToRgb(
  thicknessMm: number,
  minSafeWallMm: number,
): [number, number, number] {
  if (Number.isNaN(thicknessMm)) {
    return [COLOR_WARNING[0], COLOR_WARNING[1], COLOR_WARNING[2]];
  }
  if (thicknessMm === Infinity) {
    return [COLOR_THICK[0], COLOR_THICK[1], COLOR_THICK[2]];
  }
  const safe = Number.isFinite(minSafeWallMm) && minSafeWallMm > 1e-6 ? minSafeWallMm : 1.2;
  const r = thicknessMm / safe;

  if (r <= 0.65) {
    return [COLOR_CRITICAL[0], COLOR_CRITICAL[1], COLOR_CRITICAL[2]];
  }
  if (r <= 1.0) {
    return lerpRgb(COLOR_CRITICAL, COLOR_WARNING, (r - 0.65) / 0.35);
  }
  if (r <= 2.0) {
    return lerpRgb(COLOR_WARNING, COLOR_SAFE, r - 1.0);
  }
  if (r <= 3.0) {
    return lerpRgb(COLOR_SAFE, COLOR_THICK, r - 2.0);
  }
  return [COLOR_THICK[0], COLOR_THICK[1], COLOR_THICK[2]];
}

export interface WallRayHit {
  /** Closest hit distance where dot(triNormal, rayDir) > 0.05 (Infinity if none) */
  exitT: number;
  /** Closest hit distance regardless of normal orientation (Infinity if none) */
  anyT: number;
}

/**
 * Flat-array Axis-Aligned Bounding Volume Hierarchy (BVH) over mesh triangles.
 * Supports O(log T) Möller–Trumbore raycasting, ray-parity point containment,
 * and exact AABB-triangle SAT intersection queries with zero per-query allocations.
 */
export class TriangleBvh {
  readonly triCount: number;
  readonly boundsMin: [number, number, number];
  readonly boundsMax: [number, number, number];

  // Reordered triangle geometry (contiguous per BVH leaf for cache locality)
  private readonly v0x: Float64Array;
  private readonly v0y: Float64Array;
  private readonly v0z: Float64Array;
  private readonly e1x: Float64Array;
  private readonly e1y: Float64Array;
  private readonly e1z: Float64Array;
  private readonly e2x: Float64Array;
  private readonly e2y: Float64Array;
  private readonly e2z: Float64Array;
  private readonly nx: Float64Array;
  private readonly ny: Float64Array;
  private readonly nz: Float64Array;

  // Flat DFS-preorder BVH node storage:
  // If nodeCount[n] > 0 -> leaf: tris [nodeFirstOrRight[n] .. + nodeCount[n])
  // If nodeCount[n] === 0 -> internal: left = n + 1, right = nodeFirstOrRight[n]
  private readonly nodeBounds: Float64Array;
  private readonly nodeFirstOrRight: Int32Array;
  private readonly nodeCount: Int32Array;
  private readonly numNodes: number;

  // Reusable scratch buffers for zero-GC traversal
  private readonly stack = new Int32Array(96);
  private readonly hitScratch = new Float64Array(128);

  constructor(positions: Float32Array, indices: Uint32Array) {
    const rawTriCount = Math.floor(indices.length / 3);
    const vertCount = Math.floor(positions.length / 3);

    // Filter valid non-degenerate triangles
    const tmpV0x = new Float64Array(rawTriCount);
    const tmpV0y = new Float64Array(rawTriCount);
    const tmpV0z = new Float64Array(rawTriCount);
    const tmpE1x = new Float64Array(rawTriCount);
    const tmpE1y = new Float64Array(rawTriCount);
    const tmpE1z = new Float64Array(rawTriCount);
    const tmpE2x = new Float64Array(rawTriCount);
    const tmpE2y = new Float64Array(rawTriCount);
    const tmpE2z = new Float64Array(rawTriCount);
    const tmpNx = new Float64Array(rawTriCount);
    const tmpNy = new Float64Array(rawTriCount);
    const tmpNz = new Float64Array(rawTriCount);

    const triMinX = new Float64Array(rawTriCount);
    const triMinY = new Float64Array(rawTriCount);
    const triMinZ = new Float64Array(rawTriCount);
    const triMaxX = new Float64Array(rawTriCount);
    const triMaxY = new Float64Array(rawTriCount);
    const triMaxZ = new Float64Array(rawTriCount);
    const triCx = new Float64Array(rawTriCount);
    const triCy = new Float64Array(rawTriCount);
    const triCz = new Float64Array(rawTriCount);

    let gMinX = Infinity;
    let gMinY = Infinity;
    let gMinZ = Infinity;
    let gMaxX = -Infinity;
    let gMaxY = -Infinity;
    let gMaxZ = -Infinity;

    let valid = 0;
    for (let t = 0; t < rawTriCount; t++) {
      const i0 = indices[t * 3];
      const i1 = indices[t * 3 + 1];
      const i2 = indices[t * 3 + 2];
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

      const crx = e1y * e2z - e1z * e2y;
      const cry = e1z * e2x - e1x * e2z;
      const crz = e1x * e2y - e1y * e2x;
      const area2Sq = crx * crx + cry * cry + crz * crz;
      if (area2Sq < 1e-24) continue;

      const invLen = 1 / Math.sqrt(area2Sq);
      tmpV0x[valid] = ax;
      tmpV0y[valid] = ay;
      tmpV0z[valid] = az;
      tmpE1x[valid] = e1x;
      tmpE1y[valid] = e1y;
      tmpE1z[valid] = e1z;
      tmpE2x[valid] = e2x;
      tmpE2y[valid] = e2y;
      tmpE2z[valid] = e2z;
      tmpNx[valid] = crx * invLen;
      tmpNy[valid] = cry * invLen;
      tmpNz[valid] = crz * invLen;

      const bMinX = ax < bx ? (ax < cx ? ax : cx) : bx < cx ? bx : cx;
      const bMinY = ay < by ? (ay < cy ? ay : cy) : by < cy ? by : cy;
      const bMinZ = az < bz ? (az < cz ? az : cz) : bz < cz ? bz : cz;
      const bMaxX = ax > bx ? (ax > cx ? ax : cx) : bx > cx ? bx : cx;
      const bMaxY = ay > by ? (ay > cy ? ay : cy) : by > cy ? by : cy;
      const bMaxZ = az > bz ? (az > cz ? az : cz) : bz > cz ? bz : cz;

      triMinX[valid] = bMinX;
      triMinY[valid] = bMinY;
      triMinZ[valid] = bMinZ;
      triMaxX[valid] = bMaxX;
      triMaxY[valid] = bMaxY;
      triMaxZ[valid] = bMaxZ;

      triCx[valid] = (ax + bx + cx) * (1 / 3);
      triCy[valid] = (ay + by + cy) * (1 / 3);
      triCz[valid] = (az + bz + cz) * (1 / 3);

      if (bMinX < gMinX) gMinX = bMinX;
      if (bMinY < gMinY) gMinY = bMinY;
      if (bMinZ < gMinZ) gMinZ = bMinZ;
      if (bMaxX > gMaxX) gMaxX = bMaxX;
      if (bMaxY > gMaxY) gMaxY = bMaxY;
      if (bMaxZ > gMaxZ) gMaxZ = bMaxZ;

      valid++;
    }

    this.triCount = valid;
    if (valid === 0) {
      this.boundsMin = [0, 0, 0];
      this.boundsMax = [0, 0, 0];
      this.v0x = new Float64Array(0);
      this.v0y = new Float64Array(0);
      this.v0z = new Float64Array(0);
      this.e1x = new Float64Array(0);
      this.e1y = new Float64Array(0);
      this.e1z = new Float64Array(0);
      this.e2x = new Float64Array(0);
      this.e2y = new Float64Array(0);
      this.e2z = new Float64Array(0);
      this.nx = new Float64Array(0);
      this.ny = new Float64Array(0);
      this.nz = new Float64Array(0);
      this.nodeBounds = new Float64Array(0);
      this.nodeFirstOrRight = new Int32Array(0);
      this.nodeCount = new Int32Array(0);
      this.numNodes = 0;
      return;
    }

    this.boundsMin = [gMinX, gMinY, gMinZ];
    this.boundsMax = [gMaxX, gMaxY, gMaxZ];

    const triOrder = new Int32Array(valid);
    for (let i = 0; i < valid; i++) triOrder[i] = i;

    const maxNodes = Math.max(1, 2 * valid);
    const nodeBounds = new Float64Array(maxNodes * 6);
    const nodeFirstOrRight = new Int32Array(maxNodes);
    const nodeCount = new Int32Array(maxNodes);
    let nextNode = 0;

    const buildNode = (start: number, end: number): number => {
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
        const t = triOrder[i];
        if (triMinX[t] < minX) minX = triMinX[t];
        if (triMinY[t] < minY) minY = triMinY[t];
        if (triMinZ[t] < minZ) minZ = triMinZ[t];
        if (triMaxX[t] > maxX) maxX = triMaxX[t];
        if (triMaxY[t] > maxY) maxY = triMaxY[t];
        if (triMaxZ[t] > maxZ) maxZ = triMaxZ[t];

        const cx = triCx[t];
        const cy = triCy[t];
        const cz = triCz[t];
        if (cx < cMinX) cMinX = cx;
        if (cy < cMinY) cMinY = cy;
        if (cz < cMinZ) cMinZ = cz;
        if (cx > cMaxX) cMaxX = cx;
        if (cy > cMaxY) cMaxY = cy;
        if (cz > cMaxZ) cMaxZ = cz;
      }

      const bOff = nodeIdx * 6;
      const pad = 1e-9;
      nodeBounds[bOff] = minX - pad;
      nodeBounds[bOff + 1] = minY - pad;
      nodeBounds[bOff + 2] = minZ - pad;
      nodeBounds[bOff + 3] = maxX + pad;
      nodeBounds[bOff + 4] = maxY + pad;
      nodeBounds[bOff + 5] = maxZ + pad;

      const count = end - start;
      if (count <= LEAF_SIZE) {
        nodeFirstOrRight[nodeIdx] = start;
        nodeCount[nodeIdx] = count;
        return nodeIdx;
      }

      const extX = cMaxX - cMinX;
      const extY = cMaxY - cMinY;
      const extZ = cMaxZ - cMinZ;
      const axis = extX >= extY && extX >= extZ ? 0 : extY >= extZ ? 1 : 2;
      const cArr = axis === 0 ? triCx : axis === 1 ? triCy : triCz;
      const splitVal =
        axis === 0
          ? 0.5 * (cMinX + cMaxX)
          : axis === 1
            ? 0.5 * (cMinY + cMaxY)
            : 0.5 * (cMinZ + cMaxZ);

      let i = start;
      let j = end - 1;
      while (i <= j) {
        if (cArr[triOrder[i]] < splitVal) {
          i++;
        } else {
          const tmp = triOrder[i];
          triOrder[i] = triOrder[j];
          triOrder[j] = tmp;
          j--;
        }
      }

      let mid = i;
      if (mid === start || mid === end) {
        mid = (start + end) >>> 1;
      }

      // DFS preorder: left child is always nodeIdx + 1
      buildNode(start, mid);
      const rightIdx = buildNode(mid, end);
      nodeFirstOrRight[nodeIdx] = rightIdx;
      nodeCount[nodeIdx] = 0;
      return nodeIdx;
    };

    buildNode(0, valid);

    // Reorder triangle arrays into leaf-contiguous layout
    this.v0x = new Float64Array(valid);
    this.v0y = new Float64Array(valid);
    this.v0z = new Float64Array(valid);
    this.e1x = new Float64Array(valid);
    this.e1y = new Float64Array(valid);
    this.e1z = new Float64Array(valid);
    this.e2x = new Float64Array(valid);
    this.e2y = new Float64Array(valid);
    this.e2z = new Float64Array(valid);
    this.nx = new Float64Array(valid);
    this.ny = new Float64Array(valid);
    this.nz = new Float64Array(valid);

    for (let i = 0; i < valid; i++) {
      const src = triOrder[i];
      this.v0x[i] = tmpV0x[src];
      this.v0y[i] = tmpV0y[src];
      this.v0z[i] = tmpV0z[src];
      this.e1x[i] = tmpE1x[src];
      this.e1y[i] = tmpE1y[src];
      this.e1z[i] = tmpE1z[src];
      this.e2x[i] = tmpE2x[src];
      this.e2y[i] = tmpE2y[src];
      this.e2z[i] = tmpE2z[src];
      this.nx[i] = tmpNx[src];
      this.ny[i] = tmpNy[src];
      this.nz[i] = tmpNz[src];
    }

    this.numNodes = nextNode;
    this.nodeBounds = nodeBounds.subarray(0, nextNode * 6);
    this.nodeFirstOrRight = nodeFirstOrRight.subarray(0, nextNode);
    this.nodeCount = nodeCount.subarray(0, nextNode);
  }

  private rayBoxHitT(
    nodeIdx: number,
    ox: number,
    oy: number,
    oz: number,
    invDx: number,
    invDy: number,
    invDz: number,
    tMax: number,
  ): number {
    const b = nodeIdx * 6;
    const nb = this.nodeBounds;

    const tx1 = (nb[b] - ox) * invDx;
    const tx2 = (nb[b + 3] - ox) * invDx;
    let tmin = tx1 < tx2 ? tx1 : tx2;
    let tmax = tx1 > tx2 ? tx1 : tx2;

    const ty1 = (nb[b + 1] - oy) * invDy;
    const ty2 = (nb[b + 4] - oy) * invDy;
    const tyMin = ty1 < ty2 ? ty1 : ty2;
    const tyMax = ty1 > ty2 ? ty1 : ty2;
    if (tyMin > tmin) tmin = tyMin;
    if (tyMax < tmax) tmax = tyMax;

    const tz1 = (nb[b + 2] - oz) * invDz;
    const tz2 = (nb[b + 5] - oz) * invDz;
    const tzMin = tz1 < tz2 ? tz1 : tz2;
    const tzMax = tz1 > tz2 ? tz1 : tz2;
    if (tzMin > tmin) tmin = tzMin;
    if (tzMax < tmax) tmax = tzMax;

    if (tmax < 0 || tmin > tmax || tmin > tMax) return Infinity;
    return tmin > 0 ? tmin : 0;
  }

  /**
   * Casts a ray from `(ox, oy, oz)` in unit direction `(dx, dy, dz)` and finds:
   *  - `exitT`: closest hit `t > tMin` where `dot(triNormal, d) > 0.05` (exiting opposite wall)
   *  - `anyT`: closest hit `t > tMin` regardless of normal orientation
   */
  raycastWall(
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    tMin: number,
    tMax: number,
  ): WallRayHit {
    if (this.numNodes === 0) return { exitT: Infinity, anyT: Infinity };

    const invDx = Math.abs(dx) > 1e-15 ? 1 / dx : 1e30;
    const invDy = Math.abs(dy) > 1e-15 ? 1 / dy : 1e30;
    const invDz = Math.abs(dz) > 1e-15 ? 1 / dz : 1e30;

    let bestExitT = tMax;
    let bestAnyT = tMax;

    if (this.rayBoxHitT(0, ox, oy, oz, invDx, invDy, invDz, bestExitT) === Infinity) {
      return { exitT: Infinity, anyT: Infinity };
    }

    const stack = this.stack;
    let sp = 0;
    stack[sp++] = 0;

    const v0x = this.v0x;
    const v0y = this.v0y;
    const v0z = this.v0z;
    const e1x = this.e1x;
    const e1y = this.e1y;
    const e1z = this.e1z;
    const e2x = this.e2x;
    const e2y = this.e2y;
    const e2z = this.e2z;
    const nx = this.nx;
    const ny = this.ny;
    const nz = this.nz;

    while (sp > 0) {
      const nodeIdx = stack[--sp];
      const count = this.nodeCount[nodeIdx];
      if (count > 0) {
        const start = this.nodeFirstOrRight[nodeIdx];
        const end = start + count;
        for (let t = start; t < end; t++) {
          const ae2x = e2x[t];
          const ae2y = e2y[t];
          const ae2z = e2z[t];

          const px = dy * ae2z - dz * ae2y;
          const py = dz * ae2x - dx * ae2z;
          const pz = dx * ae2y - dy * ae2x;

          const ae1x = e1x[t];
          const ae1y = e1y[t];
          const ae1z = e1z[t];

          const det = ae1x * px + ae1y * py + ae1z * pz;
          if (det > -1e-12 && det < 1e-12) continue;

          const invDet = 1 / det;
          const tvx = ox - v0x[t];
          const tvy = oy - v0y[t];
          const tvz = oz - v0z[t];

          const u = (tvx * px + tvy * py + tvz * pz) * invDet;
          if (u < -1e-6 || u > 1 + 1e-6) continue;

          const qx = tvy * ae1z - tvz * ae1y;
          const qy = tvz * ae1x - tvx * ae1z;
          const qz = tvx * ae1y - tvy * ae1x;

          const v = (dx * qx + dy * qy + dz * qz) * invDet;
          if (v < -1e-6 || u + v > 1 + 1e-6) continue;

          const dist = (ae2x * qx + ae2y * qy + ae2z * qz) * invDet;
          if (dist <= tMin || dist >= bestExitT) continue;

          if (dist < bestAnyT) {
            bestAnyT = dist;
          }
          const nd = nx[t] * dx + ny[t] * dy + nz[t] * dz;
          if (nd > 0.05) {
            bestExitT = dist;
          }
        }
      } else {
        const left = nodeIdx + 1;
        const right = this.nodeFirstOrRight[nodeIdx];
        // Prune using bestExitT (which is always >= bestAnyT, so neither hit is missed)
        const tL = this.rayBoxHitT(left, ox, oy, oz, invDx, invDy, invDz, bestExitT);
        const tR = this.rayBoxHitT(right, ox, oy, oz, invDx, invDy, invDz, bestExitT);
        if (tL < Infinity && tR < Infinity) {
          if (tL <= tR) {
            stack[sp++] = right;
            stack[sp++] = left;
          } else {
            stack[sp++] = left;
            stack[sp++] = right;
          }
        } else if (tL < Infinity) {
          stack[sp++] = left;
        } else if (tR < Infinity) {
          stack[sp++] = right;
        }
      }
    }

    return {
      exitT: bestExitT < tMax ? bestExitT : Infinity,
      anyT: bestAnyT < tMax ? bestAnyT : Infinity,
    };
  }

  private castParityRay(
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
  ): { odd: boolean; ambiguous: boolean } {
    const invDx = Math.abs(dx) > 1e-15 ? 1 / dx : 1e30;
    const invDy = Math.abs(dy) > 1e-15 ? 1 / dy : 1e30;
    const invDz = Math.abs(dz) > 1e-15 ? 1 / dz : 1e30;

    if (this.rayBoxHitT(0, ox, oy, oz, invDx, invDy, invDz, Infinity) === Infinity) {
      return { odd: false, ambiguous: false };
    }

    const stack = this.stack;
    let sp = 0;
    stack[sp++] = 0;

    const hits = this.hitScratch;
    let hitCount = 0;
    let ambiguous = false;

    const v0x = this.v0x;
    const v0y = this.v0y;
    const v0z = this.v0z;
    const e1x = this.e1x;
    const e1y = this.e1y;
    const e1z = this.e1z;
    const e2x = this.e2x;
    const e2y = this.e2y;
    const e2z = this.e2z;

    while (sp > 0) {
      const nodeIdx = stack[--sp];
      const count = this.nodeCount[nodeIdx];
      if (count > 0) {
        const start = this.nodeFirstOrRight[nodeIdx];
        const end = start + count;
        for (let t = start; t < end; t++) {
          const ae2x = e2x[t];
          const ae2y = e2y[t];
          const ae2z = e2z[t];

          const px = dy * ae2z - dz * ae2y;
          const py = dz * ae2x - dx * ae2z;
          const pz = dx * ae2y - dy * ae2x;

          const ae1x = e1x[t];
          const ae1y = e1y[t];
          const ae1z = e1z[t];

          const det = ae1x * px + ae1y * py + ae1z * pz;
          if (det > -1e-12 && det < 1e-12) continue;

          const invDet = 1 / det;
          const tvx = ox - v0x[t];
          const tvy = oy - v0y[t];
          const tvz = oz - v0z[t];

          const u = (tvx * px + tvy * py + tvz * pz) * invDet;
          if (u < -1e-7 || u > 1 + 1e-7) continue;

          const qx = tvy * ae1z - tvz * ae1y;
          const qy = tvz * ae1x - tvx * ae1z;
          const qz = tvx * ae1y - tvy * ae1x;

          const v = (dx * qx + dy * qy + dz * qz) * invDet;
          if (v < -1e-7 || u + v > 1 + 1e-7) continue;

          const dist = (ae2x * qx + ae2y * qy + ae2z * qz) * invDet;
          if (dist <= 1e-9) continue;

          if (u < 1e-4 || v < 1e-4 || u + v > 1 - 1e-4 || Math.abs(det) < 1e-9) {
            ambiguous = true;
          }

          if (hitCount < hits.length) {
            hits[hitCount++] = dist;
          } else {
            // Overflow fallback: count directly
            hitCount++;
          }
        }
      } else {
        const left = nodeIdx + 1;
        const right = this.nodeFirstOrRight[nodeIdx];
        if (this.rayBoxHitT(left, ox, oy, oz, invDx, invDy, invDz, Infinity) < Infinity) {
          stack[sp++] = left;
        }
        if (this.rayBoxHitT(right, ox, oy, oz, invDx, invDy, invDz, Infinity) < Infinity) {
          stack[sp++] = right;
        }
      }
    }

    if (hitCount <= 1) {
      return { odd: hitCount === 1, ambiguous };
    }

    // Insertion-sort hits and deduplicate shared-edge double hits within 1e-6
    const n = Math.min(hitCount, hits.length);
    for (let i = 1; i < n; i++) {
      const val = hits[i];
      let j = i - 1;
      while (j >= 0 && hits[j] > val) {
        hits[j + 1] = hits[j];
        j--;
      }
      hits[j + 1] = val;
    }

    let unique = 1;
    let prev = hits[0];
    for (let i = 1; i < n; i++) {
      if (hits[i] - prev > 1e-6) {
        unique++;
        prev = hits[i];
      }
    }
    if (hitCount > hits.length) {
      unique += hitCount - hits.length;
    }

    return { odd: (unique & 1) === 1, ambiguous };
  }

  /**
   * Robust BVH ray-parity point-in-solid test using skewed ray directions
   * with automatic 2-of-3 majority vote on grazing / edge-adjacent intersections.
   */
  isPointInside(px: number, py: number, pz: number): boolean {
    if (this.numNodes === 0) return false;
    if (
      px < this.boundsMin[0] ||
      px > this.boundsMax[0] ||
      py < this.boundsMin[1] ||
      py > this.boundsMax[1] ||
      pz < this.boundsMin[2] ||
      pz > this.boundsMax[2]
    ) {
      return false;
    }

    const d0 = PARITY_DIRS[0];
    const r0 = this.castParityRay(px, py, pz, d0[0], d0[1], d0[2]);
    if (!r0.ambiguous) return r0.odd;

    const d1 = PARITY_DIRS[1];
    const r1 = this.castParityRay(px, py, pz, d1[0], d1[1], d1[2]);
    if (r0.odd === r1.odd) return r0.odd;

    const d2 = PARITY_DIRS[2];
    const r2 = this.castParityRay(px, py, pz, d2[0], d2[1], d2[2]);
    return r2.odd;
  }

  /**
   * Returns true if any mesh triangle intersects the axis-aligned box `[min..max]`
   * using exact 13-axis Separating Axis Theorem (Akenine-Möller).
   */
  intersectsAabb(
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
  ): boolean {
    if (this.numNodes === 0) return false;

    const cx = 0.5 * (minX + maxX);
    const cy = 0.5 * (minY + maxY);
    const cz = 0.5 * (minZ + maxZ);
    const ex = 0.5 * (maxX - minX) + 1e-9;
    const ey = 0.5 * (maxY - minY) + 1e-9;
    const ez = 0.5 * (maxZ - minZ) + 1e-9;

    const nb = this.nodeBounds;
    if (
      nb[3] < minX ||
      nb[0] > maxX ||
      nb[4] < minY ||
      nb[1] > maxY ||
      nb[5] < minZ ||
      nb[2] > maxZ
    ) {
      return false;
    }

    const stack = this.stack;
    let sp = 0;
    stack[sp++] = 0;

    while (sp > 0) {
      const nodeIdx = stack[--sp];
      const count = this.nodeCount[nodeIdx];
      if (count > 0) {
        const start = this.nodeFirstOrRight[nodeIdx];
        const end = start + count;
        for (let t = start; t < end; t++) {
          const ax = this.v0x[t] - cx;
          const ay = this.v0y[t] - cy;
          const az = this.v0z[t] - cz;
          const bx = ax + this.e1x[t];
          const by = ay + this.e1y[t];
          const bz = az + this.e1z[t];
          const dx = ax + this.e2x[t];
          const dy = ay + this.e2y[t];
          const dz = az + this.e2z[t];

          if (triangleIntersectsBoxOrigin(ax, ay, az, bx, by, bz, dx, dy, dz, ex, ey, ez)) {
            return true;
          }
        }
      } else {
        const left = nodeIdx + 1;
        const right = this.nodeFirstOrRight[nodeIdx];
        const lb = left * 6;
        if (
          nb[lb + 3] >= minX &&
          nb[lb] <= maxX &&
          nb[lb + 4] >= minY &&
          nb[lb + 1] <= maxY &&
          nb[lb + 5] >= minZ &&
          nb[lb + 2] <= maxZ
        ) {
          stack[sp++] = left;
        }
        const rb = right * 6;
        if (
          nb[rb + 3] >= minX &&
          nb[rb] <= maxX &&
          nb[rb + 4] >= minY &&
          nb[rb + 1] <= maxY &&
          nb[rb + 5] >= minZ &&
          nb[rb + 2] <= maxZ
        ) {
          stack[sp++] = right;
        }
      }
    }

    return false;
  }
}

function triangleIntersectsBoxOrigin(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
  ex: number,
  ey: number,
  ez: number,
): boolean {
  // 1. Box face normals (X, Y, Z)
  if (Math.min(ax, bx, cx) > ex || Math.max(ax, bx, cx) < -ex) return false;
  if (Math.min(ay, by, cy) > ey || Math.max(ay, by, cy) < -ey) return false;
  if (Math.min(az, bz, cz) > ez || Math.max(az, bz, cz) < -ez) return false;

  // Triangle edges
  const f0x = bx - ax;
  const f0y = by - ay;
  const f0z = bz - az;
  const f1x = cx - bx;
  const f1y = cy - by;
  const f1z = cz - bz;
  const f2x = ax - cx;
  const f2y = ay - cy;
  const f2z = az - cz;

  // 2. Triangle plane normal
  const nx = f0y * f1z - f0z * f1y;
  const ny = f0z * f1x - f0x * f1z;
  const nz = f0x * f1y - f0y * f1x;
  const rPlane = ex * Math.abs(nx) + ey * Math.abs(ny) + ez * Math.abs(nz);
  if (Math.abs(nx * ax + ny * ay + nz * az) > rPlane) return false;

  // 3. Nine cross-product axes (box axes x triangle edges)
  if (!satEdgeTest(f0x, f0y, f0z, ax, ay, az, bx, by, bz, cx, cy, cz, ex, ey, ez)) return false;
  if (!satEdgeTest(f1x, f1y, f1z, ax, ay, az, bx, by, bz, cx, cy, cz, ex, ey, ez)) return false;
  if (!satEdgeTest(f2x, f2y, f2z, ax, ay, az, bx, by, bz, cx, cy, cz, ex, ey, ez)) return false;

  return true;
}

function satEdgeTest(
  fx: number,
  fy: number,
  fz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
  ex: number,
  ey: number,
  ez: number,
): boolean {
  const afx = Math.abs(fx);
  const afy = Math.abs(fy);
  const afz = Math.abs(fz);

  // Axis (0, -fz, fy)
  {
    const p0 = -ay * fz + az * fy;
    const p1 = -by * fz + bz * fy;
    const p2 = -cy * fz + cz * fy;
    const r = ey * afz + ez * afy;
    if (Math.min(p0, p1, p2) > r || Math.max(p0, p1, p2) < -r) return false;
  }
  // Axis (fz, 0, -fx)
  {
    const p0 = ax * fz - az * fx;
    const p1 = bx * fz - bz * fx;
    const p2 = cx * fz - cz * fx;
    const r = ex * afz + ez * afx;
    if (Math.min(p0, p1, p2) > r || Math.max(p0, p1, p2) < -r) return false;
  }
  // Axis (-fy, fx, 0)
  {
    const p0 = -ax * fy + ay * fx;
    const p1 = -bx * fy + by * fx;
    const p2 = -cx * fy + cy * fx;
    const r = ex * afy + ey * afx;
    if (Math.min(p0, p1, p2) > r || Math.max(p0, p1, p2) < -r) return false;
  }
  return true;
}

function classifyWallStatus(
  minThicknessMm: number,
  thinAreaPercent: number,
  minSafeWallMm: number,
): 'pass' | 'warning' | 'critical' {
  if (minThicknessMm < minSafeWallMm * 0.7 || thinAreaPercent > 15) return 'critical';
  if (minThicknessMm < minSafeWallMm || thinAreaPercent > 2) return 'warning';
  return 'pass';
}

interface WeightedSample {
  thickness: number;
  weight: number;
}

function computeWeightedStats(
  samples: WeightedSample[],
  minSafeWallMm: number,
): {
  minThicknessMm: number;
  medianThicknessMm: number;
  maxThicknessMm: number;
  thinAreaPercent: number;
} {
  if (samples.length === 0) {
    return {
      minThicknessMm: 0,
      medianThicknessMm: 0,
      maxThicknessMm: 0,
      thinAreaPercent: 0,
    };
  }

  // Exclude microscopic sharp-corner bevel slivers (< 0.05 mm) unless all samples are < 0.05 mm
  let filtered = samples.filter((s) => s.thickness >= MIN_SLIVER_MM && s.weight > 0);
  if (filtered.length === 0) {
    filtered = samples.filter((s) => s.thickness > 0 && s.weight > 0);
  }
  if (filtered.length === 0) {
    return {
      minThicknessMm: 0,
      medianThicknessMm: 0,
      maxThicknessMm: 0,
      thinAreaPercent: 0,
    };
  }

  filtered.sort((a, b) => a.thickness - b.thickness);

  let totalWeight = 0;
  let thinWeight = 0;
  for (let i = 0; i < filtered.length; i++) {
    const s = filtered[i];
    totalWeight += s.weight;
    if (s.thickness < minSafeWallMm) {
      thinWeight += s.weight;
    }
  }

  const p2Target = totalWeight * 0.02;
  const medianTarget = totalWeight * 0.5;
  let minThicknessMm = filtered[0].thickness;
  let medianThicknessMm = filtered[filtered.length - 1].thickness;
  let foundMin = false;
  let foundMedian = false;

  let accum = 0;
  for (let i = 0; i < filtered.length; i++) {
    accum += filtered[i].weight;
    if (!foundMin && accum >= p2Target) {
      minThicknessMm = filtered[i].thickness;
      foundMin = true;
    }
    if (!foundMedian && accum >= medianTarget) {
      medianThicknessMm = filtered[i].thickness;
      foundMedian = true;
      break;
    }
  }

  const maxThicknessMm = filtered[filtered.length - 1].thickness;
  const thinAreaPercent = totalWeight > 1e-12 ? (thinWeight / totalWeight) * 100 : 0;

  return {
    minThicknessMm,
    medianThicknessMm,
    maxThicknessMm,
    thinAreaPercent,
  };
}

function measureVertexWallThickness(
  bvh: TriangleBvh,
  vx: number,
  vy: number,
  vz: number,
  dx: number,
  dy: number,
  dz: number,
  eps: number,
  maxDiag: number,
): number {
  const ox = vx + dx * eps;
  const oy = vy + dy * eps;
  const oz = vz + dz * eps;

  const hit = bvh.raycastWall(ox, oy, oz, dx, dy, dz, eps * 0.25, maxDiag);
  if (hit.exitT < Infinity) {
    return Math.min(hit.exitT + eps, maxDiag);
  }

  // Straight-ahead missed an exit-oriented wall: try +/- 10 degree tilted probe rays
  // Construct orthonormal tangent frame (t1, t2) perpendicular to d
  let ux = 0;
  let uy = 0;
  let uz = 1;
  if (Math.abs(dz) > 0.9) {
    ux = 1;
    uy = 0;
    uz = 0;
  }
  let t1x = dy * uz - dz * uy;
  let t1y = dz * ux - dx * uz;
  let t1z = dx * uy - dy * ux;
  const t1Inv = 1 / Math.max(1e-12, Math.hypot(t1x, t1y, t1z));
  t1x *= t1Inv;
  t1y *= t1Inv;
  t1z *= t1Inv;

  const t2x = dy * t1z - dz * t1y;
  const t2y = dz * t1x - dx * t1z;
  const t2z = dx * t1y - dy * t1x;

  let bestProbeExit = Infinity;
  let bestProbeAny = hit.anyT;

  for (let p = 0; p < 4; p++) {
    const sign = p % 2 === 0 ? 1 : -1;
    const tx = p < 2 ? t1x : t2x;
    const ty = p < 2 ? t1y : t2y;
    const tz = p < 2 ? t1z : t2z;

    const pdx = dx * PROBE_COS + tx * (sign * PROBE_SIN);
    const pdy = dy * PROBE_COS + ty * (sign * PROBE_SIN);
    const pdz = dz * PROBE_COS + tz * (sign * PROBE_SIN);

    const pHit = bvh.raycastWall(
      vx + pdx * eps,
      vy + pdy * eps,
      vz + pdz * eps,
      pdx,
      pdy,
      pdz,
      eps * 0.25,
      maxDiag,
    );
    if (pHit.exitT < bestProbeExit) {
      bestProbeExit = pHit.exitT;
    }
    if (pHit.anyT < bestProbeAny) {
      bestProbeAny = pHit.anyT;
    }
  }

  if (bestProbeExit < Infinity) {
    return Math.min((bestProbeExit + eps) * PROBE_COS, maxDiag);
  }
  if (bestProbeAny < Infinity) {
    return Math.min(bestProbeAny + eps, maxDiag);
  }
  return maxDiag;
}

/**
 * Performs exact BVH-accelerated 3D ray-cast wall-thickness analysis across all
 * tessellated parts and produces per-vertex RGB heatmap buffers.
 */
export function analyzeWallThickness(
  parts: TessellatedPart[],
  minSafeWallMm = 1.2,
): WallThicknessReport {
  const t0 = performance.now();
  const safeWall = Number.isFinite(minSafeWallMm) && minSafeWallMm > 1e-4 ? minSafeWallMm : 1.2;

  if (!parts || parts.length === 0) {
    return {
      minSafeWallMm: safeWall,
      minThicknessMm: 0,
      medianThicknessMm: 0,
      thinAreaPercent: 0,
      status: 'pass',
      partSummaries: [],
      vertexColors: {},
      solveMs: performance.now() - t0,
    };
  }

  const partSummaries: PartWallThicknessSummary[] = [];
  const vertexColors: Record<string, Float32Array> = {};
  const allSamples: WeightedSample[] = [];
  let worstStatus: 'pass' | 'warning' | 'critical' = 'pass';

  for (const part of parts) {
    const pos = part.positions;
    const idx = part.indices;
    const vertCount = pos ? Math.floor(pos.length / 3) : 0;
    const colors = new Float32Array(pos ? pos.length : 0);
    vertexColors[part.name] = colors;

    if (vertCount === 0 || !idx || idx.length < 3) {
      partSummaries.push({
        partName: part.name,
        minThicknessMm: 0,
        medianThicknessMm: 0,
        maxThicknessMm: 0,
        thinAreaPercent: 0,
        status: 'pass',
      });
      continue;
    }

    const bvh = new TriangleBvh(pos, idx);
    if (bvh.triCount === 0) {
      partSummaries.push({
        partName: part.name,
        minThicknessMm: 0,
        medianThicknessMm: 0,
        maxThicknessMm: 0,
        thinAreaPercent: 0,
        status: 'pass',
      });
      continue;
    }

    const sx = Math.max(1e-4, bvh.boundsMax[0] - bvh.boundsMin[0]);
    const sy = Math.max(1e-4, bvh.boundsMax[1] - bvh.boundsMin[1]);
    const sz = Math.max(1e-4, bvh.boundsMax[2] - bvh.boundsMin[2]);
    const minDim = Math.min(sx, sy, sz);
    const maxDiag = Math.hypot(sx, sy, sz);
    const eps = Math.max(1e-5, Math.min(0.03, minDim * 0.002));

    // Precompute area-weighted fallback vertex normals & per-vertex Voronoi/triangle area weights
    const fallbackNx = new Float64Array(vertCount);
    const fallbackNy = new Float64Array(vertCount);
    const fallbackNz = new Float64Array(vertCount);
    const vertArea = new Float64Array(vertCount);

    const triCountRaw = Math.floor(idx.length / 3);
    for (let t = 0; t < triCountRaw; t++) {
      const i0 = idx[t * 3];
      const i1 = idx[t * 3 + 1];
      const i2 = idx[t * 3 + 2];
      if (i0 >= vertCount || i1 >= vertCount || i2 >= vertCount) continue;

      const ax = pos[i0 * 3];
      const ay = pos[i0 * 3 + 1];
      const az = pos[i0 * 3 + 2];
      const e1x = pos[i1 * 3] - ax;
      const e1y = pos[i1 * 3 + 1] - ay;
      const e1z = pos[i1 * 3 + 2] - az;
      const e2x = pos[i2 * 3] - ax;
      const e2y = pos[i2 * 3 + 1] - ay;
      const e2z = pos[i2 * 3 + 2] - az;

      const crx = e1y * e2z - e1z * e2y;
      const cry = e1z * e2x - e1x * e2z;
      const crz = e1x * e2y - e1y * e2x;
      const area2 = Math.hypot(crx, cry, crz);
      if (area2 < 1e-12) continue;

      const thirdArea = area2 * (1 / 6);
      vertArea[i0] += thirdArea;
      vertArea[i1] += thirdArea;
      vertArea[i2] += thirdArea;

      fallbackNx[i0] += crx;
      fallbackNy[i0] += cry;
      fallbackNz[i0] += crz;
      fallbackNx[i1] += crx;
      fallbackNy[i1] += cry;
      fallbackNz[i1] += crz;
      fallbackNx[i2] += crx;
      fallbackNy[i2] += cry;
      fallbackNz[i2] += crz;
    }

    const norms = part.normals;
    const hasNormals = norms && norms.length >= vertCount * 3;
    const thicknesses = new Float64Array(vertCount);

    // Optional spatial+normal hash deduplication for very dense meshes (> 4000 vertices)
    const useDedup = vertCount > DEDUP_VERTEX_THRESHOLD;
    const invPosCell = useDedup ? 1 / Math.max(1e-3, maxDiag * 0.0015) : 0;
    const dedupCache = useDedup ? new Map<string, number>() : null;

    const partSamples: WeightedSample[] = [];
    for (let v = 0; v < vertCount; v++) {
      const o = v * 3;
      const vx = pos[o];
      const vy = pos[o + 1];
      const vz = pos[o + 2];

      let nx = hasNormals ? norms[o] : 0;
      let ny = hasNormals ? norms[o + 1] : 0;
      let nz = hasNormals ? norms[o + 2] : 0;
      let nLen = Math.hypot(nx, ny, nz);

      if (!Number.isFinite(nLen) || nLen < 1e-6) {
        nx = fallbackNx[v];
        ny = fallbackNy[v];
        nz = fallbackNz[v];
        nLen = Math.hypot(nx, ny, nz);
      }

      if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz) || nLen < 1e-12) {
        thicknesses[v] = maxDiag;
        const [r, g, b] = mapWallThicknessToRgb(maxDiag, safeWall);
        colors[o] = r;
        colors[o + 1] = g;
        colors[o + 2] = b;
        continue;
      }

      // Inward ray direction d = -normalize(vertexNormal)
      const invLen = -1 / nLen;
      const dx = nx * invLen;
      const dy = ny * invLen;
      const dz = nz * invLen;

      let measured: number;
      if (dedupCache) {
        const key = `${Math.round(vx * invPosCell)},${Math.round(vy * invPosCell)},${Math.round(vz * invPosCell)},${Math.round(dx * 16)},${Math.round(dy * 16)},${Math.round(dz * 16)}`;
        const cached = dedupCache.get(key);
        if (cached !== undefined) {
          measured = cached;
        } else {
          measured = measureVertexWallThickness(bvh, vx, vy, vz, dx, dy, dz, eps, maxDiag);
          dedupCache.set(key, measured);
        }
      } else {
        measured = measureVertexWallThickness(bvh, vx, vy, vz, dx, dy, dz, eps, maxDiag);
      }

      thicknesses[v] = measured;
      const weight = vertArea[v] > 0 ? vertArea[v] : 1e-6;
      const sample: WeightedSample = { thickness: measured, weight };
      partSamples.push(sample);
      allSamples.push(sample);

      const [r, g, b] = mapWallThicknessToRgb(measured, safeWall);
      colors[o] = r;
      colors[o + 1] = g;
      colors[o + 2] = b;
    }

    const stats = computeWeightedStats(partSamples, safeWall);
    const status = classifyWallStatus(stats.minThicknessMm, stats.thinAreaPercent, safeWall);

    if (status === 'critical' || (status === 'warning' && worstStatus === 'pass')) {
      worstStatus = status;
    }

    partSummaries.push({
      partName: part.name,
      minThicknessMm: stats.minThicknessMm,
      medianThicknessMm: stats.medianThicknessMm,
      maxThicknessMm: stats.maxThicknessMm,
      thinAreaPercent: stats.thinAreaPercent,
      status,
    });
  }

  const globalStats = computeWeightedStats(allSamples, safeWall);
  const globalMin =
    partSummaries.length > 0
      ? Math.min(
          ...partSummaries
            .filter((p) => p.minThicknessMm > 0)
            .map((p) => p.minThicknessMm),
          globalStats.minThicknessMm > 0 ? globalStats.minThicknessMm : Infinity,
        )
      : 0;
  const resolvedMin = Number.isFinite(globalMin) ? globalMin : 0;
  const overallStatus = classifyWallStatus(resolvedMin, globalStats.thinAreaPercent, safeWall);
  const finalStatus =
    worstStatus === 'critical' || overallStatus === 'critical'
      ? 'critical'
      : worstStatus === 'warning' || overallStatus === 'warning'
        ? 'warning'
        : 'pass';

  return {
    minSafeWallMm: safeWall,
    minThicknessMm: resolvedMin,
    medianThicknessMm: globalStats.medianThicknessMm,
    thinAreaPercent: globalStats.thinAreaPercent,
    status: finalStatus,
    partSummaries,
    vertexColors,
    solveMs: performance.now() - t0,
  };
}
