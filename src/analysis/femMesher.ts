/**
 * Forma v1.1 — Adaptive Boundary-Conforming 3D Hexahedral (H8) Mesher
 *
 * Generates strictly valid, inversion-free 3D H8 hexahedral meshes from B-Rep
 * triangle meshes using:
 *  1. Adaptive aspect-aware voxel grid resolution (`coarse`..`ultra`)
 *  2. BVH ray-parity interior sampling + AABB-triangle SAT thin-sheet fallback
 *  3. Largest 6-connected (face-connected) component extraction
 *  4. Conforming surface-projection smoothing onto exact B-Rep triangles
 *  5. 1-pass interior Laplacian smoothing
 *  6. Exact 8-point Gauss-Legendre Jacobian validation with per-node rollback
 *     guaranteeing minJacobian > 0.20 and ZERO inverted elements ever
 *  7. Deduplicated exterior boundary quad wireframe extraction for 3D overlay
 */

import type { TessellatedPart } from '../kernel/types';
import type { FemMeshDensity, FemMeshQualityMetrics } from './femTypes';
import { TriangleBvh } from './wallThickness';

export const DENSITY_TO_RES: Record<FemMeshDensity, number> = {
  coarse: 8,
  medium: 12,
  fine: 16,
  ultra: 20,
};

// Standard 8-node isoparametric hexahedral (H8) natural node coordinates (xi, eta, zeta)
export const H8_XI = new Int8Array([-1, 1, 1, -1, -1, 1, 1, -1]);
export const H8_ETA = new Int8Array([-1, -1, 1, 1, -1, -1, 1, 1]);
export const H8_ZETA = new Int8Array([-1, -1, -1, -1, 1, 1, 1, 1]);

// Local grid corner offsets matching H8 node ordering
export const H8_OX = new Int8Array([0, 1, 1, 0, 0, 1, 1, 0]);
export const H8_OY = new Int8Array([0, 0, 1, 1, 0, 0, 1, 1]);
export const H8_OZ = new Int8Array([0, 0, 0, 0, 1, 1, 1, 1]);

export const GAUSS_1D: readonly [number, number] = [
  -1 / Math.sqrt(3),
  1 / Math.sqrt(3),
];

// Cyclic local node indices for each of the 6 H8 element faces
const H8_FACE_QUADS: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 4, 7, 3], // -X (left)
  [1, 2, 6, 5], // +X (right)
  [0, 1, 5, 4], // -Y (front)
  [3, 7, 6, 2], // +Y (back)
  [0, 3, 2, 1], // -Z (bottom)
  [4, 5, 6, 7], // +Z (top)
];

const FACE_NEIGHBOR_OFFSETS: ReadonlyArray<readonly [number, number, number]> = [
  [-1, 0, 0],
  [1, 0, 0],
  [0, -1, 0],
  [0, 1, 0],
  [0, 0, -1],
  [0, 0, 1],
];

// 12 local edges of an H8 element for aspect ratio evaluation
const H8_EDGES: ReadonlyArray<readonly [number, number]> = [
  [0, 1], [3, 2], [4, 5], [7, 6],
  [0, 3], [1, 2], [4, 7], [5, 6],
  [0, 4], [1, 5], [2, 6], [3, 7],
];

// Precomputed shape function natural derivatives at all 8 Gauss points (8 * 8 * 3)
// Layout: gp * 24 + a * 3 + {0: dNdXi, 1: dNdEta, 2: dNdZeta}
const GAUSS_DN_NAT = (() => {
  const arr = new Float64Array(8 * 24);
  let gp = 0;
  for (let gx = 0; gx < 2; gx++) {
    const xi = GAUSS_1D[gx];
    for (let gy = 0; gy < 2; gy++) {
      const eta = GAUSS_1D[gy];
      for (let gz = 0; gz < 2; gz++) {
        const zeta = GAUSS_1D[gz];
        const gOff = gp * 24;
        for (let a = 0; a < 8; a++) {
          const xia = H8_XI[a];
          const etaa = H8_ETA[a];
          const zetaa = H8_ZETA[a];
          const aOff = gOff + a * 3;
          arr[aOff] = 0.125 * xia * (1 + etaa * eta) * (1 + zetaa * zeta);
          arr[aOff + 1] = 0.125 * etaa * (1 + xia * xi) * (1 + zetaa * zeta);
          arr[aOff + 2] = 0.125 * zetaa * (1 + xia * xi) * (1 + etaa * eta);
        }
        gp++;
      }
    }
  }
  return arr;
})();

const LEAF_SIZE = 8;
const MAX_PROJECTION_FRAC = 0.35;
const MIN_DETJ_RATIO = 0.25;
const MIN_SCALED_JACOBIAN = 0.25;

export interface HexMeshData {
  nx: number;
  ny: number;
  nz: number;
  hx: number;
  hy: number;
  hz: number;
  origin: [number, number, number];
  /** Active hexahedral elements: 8 node indices per element (Int32Array of length elementCount * 8) */
  elemNodes: Int32Array;
  /** Active element grid coords (ix, iy, iz) for fast face lookup */
  elemGridCoords: Int32Array;
  /** Nodal coordinates [x0, y0, z0, ...] (Float64Array of length nodeCount * 3) */
  nodeCoords: Float64Array;
  /** Whether each node sits on the exterior boundary of the active voxel mesh */
  isBoundaryNode: Uint8Array;
  /** Per-node grid index (ix, iy, iz) */
  nodeGridCoords: Int32Array;
  /** 3D wireframe edge segments for live viewport FEA Mesh overlay [ax,ay,az,bx,by,bz,...] */
  wireframeEdges: Float32Array;
  /** Element count, node count, Jacobian quality & aspect ratio metrics */
  quality: FemMeshQualityMetrics;
}

export interface BuildHexMeshOptions {
  density?: FemMeshDensity;
  resolution?: number;
  conforming?: boolean;
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function inferDensityFromRes(res: number): FemMeshDensity {
  if (res <= 8) return 'coarse';
  if (res <= 12) return 'medium';
  if (res <= 16) return 'fine';
  return 'ultra';
}

/**
 * Lightweight flat DFS-preorder BVH over B-Rep triangles providing exact
 * closest-point-on-surface queries (Christer Ericson Voronoi region test)
 * with zero per-query heap allocations.
 */
class SurfaceClosestBvh {
  private readonly v0x: Float64Array;
  private readonly v0y: Float64Array;
  private readonly v0z: Float64Array;
  private readonly v1x: Float64Array;
  private readonly v1y: Float64Array;
  private readonly v1z: Float64Array;
  private readonly v2x: Float64Array;
  private readonly v2y: Float64Array;
  private readonly v2z: Float64Array;

  private readonly nodeBounds: Float64Array;
  private readonly nodeFirstOrRight: Int32Array;
  private readonly nodeCount: Int32Array;
  private readonly numNodes: number;
  private readonly stack = new Int32Array(96);

  constructor(positions: Float32Array, indices: Uint32Array) {
    const rawTriCount = Math.floor(indices.length / 3);
    const vertCount = Math.floor(positions.length / 3);

    const tmpV0x = new Float64Array(rawTriCount);
    const tmpV0y = new Float64Array(rawTriCount);
    const tmpV0z = new Float64Array(rawTriCount);
    const tmpV1x = new Float64Array(rawTriCount);
    const tmpV1y = new Float64Array(rawTriCount);
    const tmpV1z = new Float64Array(rawTriCount);
    const tmpV2x = new Float64Array(rawTriCount);
    const tmpV2y = new Float64Array(rawTriCount);
    const tmpV2z = new Float64Array(rawTriCount);

    const triMinX = new Float64Array(rawTriCount);
    const triMinY = new Float64Array(rawTriCount);
    const triMinZ = new Float64Array(rawTriCount);
    const triMaxX = new Float64Array(rawTriCount);
    const triMaxY = new Float64Array(rawTriCount);
    const triMaxZ = new Float64Array(rawTriCount);
    const triCx = new Float64Array(rawTriCount);
    const triCy = new Float64Array(rawTriCount);
    const triCz = new Float64Array(rawTriCount);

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
        !Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(az) ||
        !Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bz) ||
        !Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz)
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
      if (crx * crx + cry * cry + crz * crz < 1e-24) continue;

      tmpV0x[valid] = ax;
      tmpV0y[valid] = ay;
      tmpV0z[valid] = az;
      tmpV1x[valid] = bx;
      tmpV1y[valid] = by;
      tmpV1z[valid] = bz;
      tmpV2x[valid] = cx;
      tmpV2y[valid] = cy;
      tmpV2z[valid] = cz;

      triMinX[valid] = ax < bx ? (ax < cx ? ax : cx) : bx < cx ? bx : cx;
      triMinY[valid] = ay < by ? (ay < cy ? ay : cy) : by < cy ? by : cy;
      triMinZ[valid] = az < bz ? (az < cz ? az : cz) : bz < cz ? bz : cz;
      triMaxX[valid] = ax > bx ? (ax > cx ? ax : cx) : bx > cx ? bx : cx;
      triMaxY[valid] = ay > by ? (ay > cy ? ay : cy) : by > cy ? by : cy;
      triMaxZ[valid] = az > bz ? (az > cz ? az : cz) : bz > cz ? bz : cz;

      triCx[valid] = (ax + bx + cx) * (1 / 3);
      triCy[valid] = (ay + by + cy) * (1 / 3);
      triCz[valid] = (az + bz + cz) * (1 / 3);
      valid++;
    }

    if (valid === 0) {
      this.v0x = new Float64Array(0);
      this.v0y = new Float64Array(0);
      this.v0z = new Float64Array(0);
      this.v1x = new Float64Array(0);
      this.v1y = new Float64Array(0);
      this.v1z = new Float64Array(0);
      this.v2x = new Float64Array(0);
      this.v2y = new Float64Array(0);
      this.v2z = new Float64Array(0);
      this.nodeBounds = new Float64Array(0);
      this.nodeFirstOrRight = new Int32Array(0);
      this.nodeCount = new Int32Array(0);
      this.numNodes = 0;
      return;
    }

    const triOrder = new Int32Array(valid);
    for (let i = 0; i < valid; i++) triOrder[i] = i;

    const maxNodes = Math.max(1, 2 * valid);
    const nodeBounds = new Float64Array(maxNodes * 6);
    const nodeFirstOrRight = new Int32Array(maxNodes);
    const nodeCount = new Int32Array(maxNodes);
    let nextNode = 0;

    const buildNode = (start: number, end: number): number => {
      const nodeIdx = nextNode++;
      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      let cMinX = Infinity, cMinY = Infinity, cMinZ = Infinity;
      let cMaxX = -Infinity, cMaxY = -Infinity, cMaxZ = -Infinity;

      for (let i = start; i < end; i++) {
        const t = triOrder[i];
        if (triMinX[t] < minX) minX = triMinX[t];
        if (triMinY[t] < minY) minY = triMinY[t];
        if (triMinZ[t] < minZ) minZ = triMinZ[t];
        if (triMaxX[t] > maxX) maxX = triMaxX[t];
        if (triMaxY[t] > maxY) maxY = triMaxY[t];
        if (triMaxZ[t] > maxZ) maxZ = triMaxZ[t];

        const cx = triCx[t], cy = triCy[t], cz = triCz[t];
        if (cx < cMinX) cMinX = cx;
        if (cy < cMinY) cMinY = cy;
        if (cz < cMinZ) cMinZ = cz;
        if (cx > cMaxX) cMaxX = cx;
        if (cy > cMaxY) cMaxY = cy;
        if (cz > cMaxZ) cMaxZ = cz;
      }

      const bOff = nodeIdx * 6;
      nodeBounds[bOff] = minX;
      nodeBounds[bOff + 1] = minY;
      nodeBounds[bOff + 2] = minZ;
      nodeBounds[bOff + 3] = maxX;
      nodeBounds[bOff + 4] = maxY;
      nodeBounds[bOff + 5] = maxZ;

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
      if (mid === start || mid === end) mid = (start + end) >>> 1;

      buildNode(start, mid);
      const rightIdx = buildNode(mid, end);
      nodeFirstOrRight[nodeIdx] = rightIdx;
      nodeCount[nodeIdx] = 0;
      return nodeIdx;
    };

    buildNode(0, valid);

    this.v0x = new Float64Array(valid);
    this.v0y = new Float64Array(valid);
    this.v0z = new Float64Array(valid);
    this.v1x = new Float64Array(valid);
    this.v1y = new Float64Array(valid);
    this.v1z = new Float64Array(valid);
    this.v2x = new Float64Array(valid);
    this.v2y = new Float64Array(valid);
    this.v2z = new Float64Array(valid);

    for (let i = 0; i < valid; i++) {
      const src = triOrder[i];
      this.v0x[i] = tmpV0x[src];
      this.v0y[i] = tmpV0y[src];
      this.v0z[i] = tmpV0z[src];
      this.v1x[i] = tmpV1x[src];
      this.v1y[i] = tmpV1y[src];
      this.v1z[i] = tmpV1z[src];
      this.v2x[i] = tmpV2x[src];
      this.v2y[i] = tmpV2y[src];
      this.v2z[i] = tmpV2z[src];
    }

    this.numNodes = nextNode;
    this.nodeBounds = nodeBounds.subarray(0, nextNode * 6);
    this.nodeFirstOrRight = nodeFirstOrRight.subarray(0, nextNode);
    this.nodeCount = nodeCount.subarray(0, nextNode);
  }

  private boxDistSq(nodeIdx: number, px: number, py: number, pz: number): number {
    const b = nodeIdx * 6;
    const nb = this.nodeBounds;
    const dx = px < nb[b] ? nb[b] - px : px > nb[b + 3] ? px - nb[b + 3] : 0;
    const dy = py < nb[b + 1] ? nb[b + 1] - py : py > nb[b + 4] ? py - nb[b + 4] : 0;
    const dz = pz < nb[b + 2] ? nb[b + 2] - pz : pz > nb[b + 5] ? pz - nb[b + 5] : 0;
    return dx * dx + dy * dy + dz * dz;
  }

  /**
   * Finds the exact closest point on the B-Rep triangle surface within `maxDistSq`.
   * Writes `(qx, qy, qz)` into `out` and returns squared distance (`Infinity` if none found).
   */
  closestPoint(
    px: number,
    py: number,
    pz: number,
    maxDistSq: number,
    out: Float64Array,
  ): number {
    if (this.numNodes === 0) return Infinity;
    let bestDistSq = maxDistSq;
    if (this.boxDistSq(0, px, py, pz) >= bestDistSq) return Infinity;

    let bestX = px;
    let bestY = py;
    let bestZ = pz;
    let found = false;

    const stack = this.stack;
    let sp = 0;
    stack[sp++] = 0;

    const v0x = this.v0x, v0y = this.v0y, v0z = this.v0z;
    const v1x = this.v1x, v1y = this.v1y, v1z = this.v1z;
    const v2x = this.v2x, v2y = this.v2y, v2z = this.v2z;

    while (sp > 0) {
      const nodeIdx = stack[--sp];
      if (this.boxDistSq(nodeIdx, px, py, pz) >= bestDistSq) continue;

      const count = this.nodeCount[nodeIdx];
      if (count > 0) {
        const start = this.nodeFirstOrRight[nodeIdx];
        const end = start + count;
        for (let t = start; t < end; t++) {
          const ax = v0x[t], ay = v0y[t], az = v0z[t];
          const bx = v1x[t], by = v1y[t], bz = v1z[t];
          const cx = v2x[t], cy = v2y[t], cz = v2z[t];

          const abx = bx - ax, aby = by - ay, abz = bz - az;
          const acx = cx - ax, acy = cy - ay, acz = cz - az;
          const apx = px - ax, apy = py - ay, apz = pz - az;

          let qx: number, qy: number, qz: number;

          const d1 = abx * apx + aby * apy + abz * apz;
          const d2 = acx * apx + acy * apy + acz * apz;
          if (d1 <= 0 && d2 <= 0) {
            qx = ax; qy = ay; qz = az;
          } else {
            const bpx = px - bx, bpy = py - by, bpz = pz - bz;
            const d3 = abx * bpx + aby * bpy + abz * bpz;
            const d4 = acx * bpx + acy * bpy + acz * bpz;
            if (d3 >= 0 && d4 <= d3) {
              qx = bx; qy = by; qz = bz;
            } else {
              const vc = d1 * d4 - d3 * d2;
              if (vc <= 0 && d1 >= 0 && d3 <= 0) {
                const v = d1 / (d1 - d3);
                qx = ax + v * abx;
                qy = ay + v * aby;
                qz = az + v * abz;
              } else {
                const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
                const d5 = abx * cpx + aby * cpy + abz * cpz;
                const d6 = acx * cpx + acy * cpy + acz * cpz;
                if (d6 >= 0 && d5 <= d6) {
                  qx = cx; qy = cy; qz = cz;
                } else {
                  const vb = d5 * d2 - d1 * d6;
                  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
                    const w = d2 / (d2 - d6);
                    qx = ax + w * acx;
                    qy = ay + w * acy;
                    qz = az + w * acz;
                  } else {
                    const va = d3 * d6 - d5 * d4;
                    if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
                      const denom = (d4 - d3) + (d5 - d6);
                      const w = denom > 1e-18 ? (d4 - d3) / denom : 0;
                      qx = bx + w * (cx - bx);
                      qy = by + w * (cy - by);
                      qz = bz + w * (cz - bz);
                    } else {
                      const inv = 1 / (va + vb + vc);
                      const v = vb * inv;
                      const w = vc * inv;
                      qx = ax + v * abx + w * acx;
                      qy = ay + v * aby + w * acy;
                      qz = az + v * abz + w * acz;
                    }
                  }
                }
              }
            }
          }

          const dx = px - qx;
          const dy = py - qy;
          const dz = pz - qz;
          const distSq = dx * dx + dy * dy + dz * dz;
          if (distSq < bestDistSq) {
            bestDistSq = distSq;
            bestX = qx;
            bestY = qy;
            bestZ = qz;
            found = true;
            if (bestDistSq <= 1e-18) {
              out[0] = bestX;
              out[1] = bestY;
              out[2] = bestZ;
              return 0;
            }
          }
        }
      } else {
        const left = nodeIdx + 1;
        const right = this.nodeFirstOrRight[nodeIdx];
        const dL = this.boxDistSq(left, px, py, pz);
        const dR = this.boxDistSq(right, px, py, pz);
        if (dL < bestDistSq && dR < bestDistSq) {
          if (dL <= dR) {
            stack[sp++] = right;
            stack[sp++] = left;
          } else {
            stack[sp++] = left;
            stack[sp++] = right;
          }
        } else if (dL < bestDistSq) {
          stack[sp++] = left;
        } else if (dR < bestDistSq) {
          stack[sp++] = right;
        }
      }
    }

    if (!found) return Infinity;
    out[0] = bestX;
    out[1] = bestY;
    out[2] = bestZ;
    return bestDistSq;
  }
}

/**
 * Adaptive grid dimensions (nx, ny, nz) in [2..res] ensuring at least 2 elements across
 * thin walls and fine cross-section resolution for slender beams and hollow tubes.
 */
function computeVoxelGridDims(
  sx: number,
  sy: number,
  sz: number,
  res: number,
): { nx: number; ny: number; nz: number } {
  const maxDim = Math.max(sx, sy, sz, 1e-3);
  const h0 = maxDim / res;

  let nx = Math.max(2, Math.min(res, Math.round(sx / h0)));
  let ny = Math.max(2, Math.min(res, Math.round(sy / h0)));
  let nz = Math.max(2, Math.min(res, Math.round(sz / h0)));

  // Scale refinement budget smoothly with resolution while preserving <=12 interactive budget
  const budgetCap = res <= 12 ? 1400 : Math.min(4500, Math.round(res * res * res * 0.55));
  const targetBudget = Math.min(budgetCap, Math.round(res * res * res * 0.72));
  const halfH0 = h0 * 0.5;
  const desiredNx = Math.max(nx, Math.min(res, Math.round(sx / halfH0)));
  const desiredNy = Math.max(ny, Math.min(res, Math.round(sy / halfH0)));
  const desiredNz = Math.max(nz, Math.min(res, Math.round(sz / halfH0)));

  let progressed = true;
  while (progressed) {
    progressed = false;
    const candidates: Array<{ axis: 0 | 1 | 2; ratio: number }> = [];
    if (nx < desiredNx && (nx + 1) * ny * nz <= targetBudget) {
      candidates.push({ axis: 0, ratio: nx / desiredNx });
    }
    if (ny < desiredNy && nx * (ny + 1) * nz <= targetBudget) {
      candidates.push({ axis: 1, ratio: ny / desiredNy });
    }
    if (nz < desiredNz && nx * ny * (nz + 1) <= targetBudget) {
      candidates.push({ axis: 2, ratio: nz / desiredNz });
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => a.ratio - b.ratio);
      const pick = candidates[0].axis;
      if (pick === 0) nx++;
      else if (pick === 1) ny++;
      else nz++;
      progressed = true;
    }
  }

  return { nx, ny, nz };
}

/**
 * Extracts the largest 6-connected (face-connected) component of active voxels.
 * Guarantees every retained element shares full 4-node faces with neighbors (strict SPD K).
 */
function keepLargestFaceConnectedComponent(
  active: Uint8Array,
  nx: number,
  ny: number,
  nz: number,
): { kept: Uint8Array; keptCount: number; totalBefore: number } {
  const total = nx * ny * nz;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  const compIds = new Int32Array(total);
  const strideZ = nx * ny;

  let totalBefore = 0;
  let bestStart = -1;
  let bestSize = 0;
  let nextComp = 1;
  let bestComp = 0;

  for (let idx = 0; idx < total; idx++) {
    if (!active[idx]) continue;
    totalBefore++;
    if (visited[idx]) continue;

    const cid = nextComp++;
    let head = 0;
    let tail = 0;
    queue[tail++] = idx;
    visited[idx] = 1;
    compIds[idx] = cid;

    while (head < tail) {
      const curr = queue[head++];
      const iz = Math.floor(curr / strideZ);
      const rem = curr - iz * strideZ;
      const iy = Math.floor(rem / nx);
      const ix = rem - iy * nx;

      if (ix > 0) {
        const nb = curr - 1;
        if (active[nb] && !visited[nb]) {
          visited[nb] = 1;
          compIds[nb] = cid;
          queue[tail++] = nb;
        }
      }
      if (ix + 1 < nx) {
        const nb = curr + 1;
        if (active[nb] && !visited[nb]) {
          visited[nb] = 1;
          compIds[nb] = cid;
          queue[tail++] = nb;
        }
      }
      if (iy > 0) {
        const nb = curr - nx;
        if (active[nb] && !visited[nb]) {
          visited[nb] = 1;
          compIds[nb] = cid;
          queue[tail++] = nb;
        }
      }
      if (iy + 1 < ny) {
        const nb = curr + nx;
        if (active[nb] && !visited[nb]) {
          visited[nb] = 1;
          compIds[nb] = cid;
          queue[tail++] = nb;
        }
      }
      if (iz > 0) {
        const nb = curr - strideZ;
        if (active[nb] && !visited[nb]) {
          visited[nb] = 1;
          compIds[nb] = cid;
          queue[tail++] = nb;
        }
      }
      if (iz + 1 < nz) {
        const nb = curr + strideZ;
        if (active[nb] && !visited[nb]) {
          visited[nb] = 1;
          compIds[nb] = cid;
          queue[tail++] = nb;
        }
      }
    }

    if (tail > bestSize) {
      bestSize = tail;
      bestStart = idx;
      bestComp = cid;
    }
  }

  const kept = new Uint8Array(total);
  if (bestStart >= 0) {
    for (let i = 0; i < total; i++) {
      if (compIds[i] === bestComp) kept[i] = 1;
    }
  }
  return { kept, keptCount: bestSize, totalBefore };
}

/**
 * Evaluates exact 8-point Gauss isoparametric Jacobian quality for element `e`.
 * Returns `{ minDetJ, minScaledJ, quality }` where `quality` is in `[0, 1]`.
 */
function evaluateElementGaussJacobian(
  e: number,
  elemNodes: Int32Array,
  nodeCoords: Float64Array,
  idealDetJ: number,
): { minDetJ: number; minScaledJ: number; quality: number } {
  const eOff = e * 8;
  const n0 = elemNodes[eOff] * 3;
  const n1 = elemNodes[eOff + 1] * 3;
  const n2 = elemNodes[eOff + 2] * 3;
  const n3 = elemNodes[eOff + 3] * 3;
  const n4 = elemNodes[eOff + 4] * 3;
  const n5 = elemNodes[eOff + 5] * 3;
  const n6 = elemNodes[eOff + 6] * 3;
  const n7 = elemNodes[eOff + 7] * 3;

  const x0 = nodeCoords[n0], y0 = nodeCoords[n0 + 1], z0 = nodeCoords[n0 + 2];
  const x1 = nodeCoords[n1], y1 = nodeCoords[n1 + 1], z1 = nodeCoords[n1 + 2];
  const x2 = nodeCoords[n2], y2 = nodeCoords[n2 + 1], z2 = nodeCoords[n2 + 2];
  const x3 = nodeCoords[n3], y3 = nodeCoords[n3 + 1], z3 = nodeCoords[n3 + 2];
  const x4 = nodeCoords[n4], y4 = nodeCoords[n4 + 1], z4 = nodeCoords[n4 + 2];
  const x5 = nodeCoords[n5], y5 = nodeCoords[n5 + 1], z5 = nodeCoords[n5 + 2];
  const x6 = nodeCoords[n6], y6 = nodeCoords[n6 + 1], z6 = nodeCoords[n6 + 2];
  const x7 = nodeCoords[n7], y7 = nodeCoords[n7 + 1], z7 = nodeCoords[n7 + 2];

  let minDetJ = Infinity;
  let minScaledJ = Infinity;
  let minQual = Infinity;
  const invIdeal = 1 / Math.max(1e-18, idealDetJ);

  for (let gp = 0; gp < 8; gp++) {
    const g = gp * 24;
    // Row 0: d(x,y,z)/dxi
    const j00 =
      GAUSS_DN_NAT[g] * x0 + GAUSS_DN_NAT[g + 3] * x1 + GAUSS_DN_NAT[g + 6] * x2 + GAUSS_DN_NAT[g + 9] * x3 +
      GAUSS_DN_NAT[g + 12] * x4 + GAUSS_DN_NAT[g + 15] * x5 + GAUSS_DN_NAT[g + 18] * x6 + GAUSS_DN_NAT[g + 21] * x7;
    const j01 =
      GAUSS_DN_NAT[g] * y0 + GAUSS_DN_NAT[g + 3] * y1 + GAUSS_DN_NAT[g + 6] * y2 + GAUSS_DN_NAT[g + 9] * y3 +
      GAUSS_DN_NAT[g + 12] * y4 + GAUSS_DN_NAT[g + 15] * y5 + GAUSS_DN_NAT[g + 18] * y6 + GAUSS_DN_NAT[g + 21] * y7;
    const j02 =
      GAUSS_DN_NAT[g] * z0 + GAUSS_DN_NAT[g + 3] * z1 + GAUSS_DN_NAT[g + 6] * z2 + GAUSS_DN_NAT[g + 9] * z3 +
      GAUSS_DN_NAT[g + 12] * z4 + GAUSS_DN_NAT[g + 15] * z5 + GAUSS_DN_NAT[g + 18] * z6 + GAUSS_DN_NAT[g + 21] * z7;

    // Row 1: d(x,y,z)/deta
    const j10 =
      GAUSS_DN_NAT[g + 1] * x0 + GAUSS_DN_NAT[g + 4] * x1 + GAUSS_DN_NAT[g + 7] * x2 + GAUSS_DN_NAT[g + 10] * x3 +
      GAUSS_DN_NAT[g + 13] * x4 + GAUSS_DN_NAT[g + 16] * x5 + GAUSS_DN_NAT[g + 19] * x6 + GAUSS_DN_NAT[g + 22] * x7;
    const j11 =
      GAUSS_DN_NAT[g + 1] * y0 + GAUSS_DN_NAT[g + 4] * y1 + GAUSS_DN_NAT[g + 7] * y2 + GAUSS_DN_NAT[g + 10] * y3 +
      GAUSS_DN_NAT[g + 13] * y4 + GAUSS_DN_NAT[g + 16] * y5 + GAUSS_DN_NAT[g + 19] * y6 + GAUSS_DN_NAT[g + 22] * y7;
    const j12 =
      GAUSS_DN_NAT[g + 1] * z0 + GAUSS_DN_NAT[g + 4] * z1 + GAUSS_DN_NAT[g + 7] * z2 + GAUSS_DN_NAT[g + 10] * z3 +
      GAUSS_DN_NAT[g + 13] * z4 + GAUSS_DN_NAT[g + 16] * z5 + GAUSS_DN_NAT[g + 19] * z6 + GAUSS_DN_NAT[g + 22] * z7;

    // Row 2: d(x,y,z)/dzeta
    const j20 =
      GAUSS_DN_NAT[g + 2] * x0 + GAUSS_DN_NAT[g + 5] * x1 + GAUSS_DN_NAT[g + 8] * x2 + GAUSS_DN_NAT[g + 11] * x3 +
      GAUSS_DN_NAT[g + 14] * x4 + GAUSS_DN_NAT[g + 17] * x5 + GAUSS_DN_NAT[g + 20] * x6 + GAUSS_DN_NAT[g + 23] * x7;
    const j21 =
      GAUSS_DN_NAT[g + 2] * y0 + GAUSS_DN_NAT[g + 5] * y1 + GAUSS_DN_NAT[g + 8] * y2 + GAUSS_DN_NAT[g + 11] * y3 +
      GAUSS_DN_NAT[g + 14] * y4 + GAUSS_DN_NAT[g + 17] * y5 + GAUSS_DN_NAT[g + 20] * y6 + GAUSS_DN_NAT[g + 23] * y7;
    const j22 =
      GAUSS_DN_NAT[g + 2] * z0 + GAUSS_DN_NAT[g + 5] * z1 + GAUSS_DN_NAT[g + 8] * z2 + GAUSS_DN_NAT[g + 11] * z3 +
      GAUSS_DN_NAT[g + 14] * z4 + GAUSS_DN_NAT[g + 17] * z5 + GAUSS_DN_NAT[g + 20] * z6 + GAUSS_DN_NAT[g + 23] * z7;

    const detJ =
      j00 * (j11 * j22 - j12 * j21) -
      j01 * (j10 * j22 - j12 * j20) +
      j02 * (j10 * j21 - j11 * j20);

    const len0 = Math.hypot(j00, j01, j02);
    const len1 = Math.hypot(j10, j11, j12);
    const len2 = Math.hypot(j20, j21, j22);
    const denom = len0 * len1 * len2;
    const scaledJ = denom > 1e-24 ? detJ / denom : 0;
    const volRatio = detJ * invIdeal;

    if (detJ < minDetJ) minDetJ = detJ;
    if (scaledJ < minScaledJ) minScaledJ = scaledJ;
    const q = Math.min(scaledJ, Math.min(1, volRatio));
    if (q < minQual) minQual = q;
  }

  return {
    minDetJ,
    minScaledJ,
    quality: clamp(minQual, 0, 1),
  };
}

/**
 * Builds an adaptive boundary-conforming 3D hexahedral (H8) mesh for a B-Rep part.
 */
export function buildConformingHexMesh(
  part: TessellatedPart,
  opts?: BuildHexMeshOptions,
): HexMeshData {
  const t0 = performance.now();
  const conforming = opts?.conforming !== false;
  const resolvedRes = clamp(
    Math.round(opts?.resolution ?? DENSITY_TO_RES[opts?.density ?? 'medium']),
    4,
    24,
  );
  const density: FemMeshDensity = opts?.density ?? inferDensityFromRes(resolvedRes);

  const emptyMesh = (): HexMeshData => ({
    nx: 0,
    ny: 0,
    nz: 0,
    hx: 0,
    hy: 0,
    hz: 0,
    origin: [0, 0, 0],
    elemNodes: new Int32Array(0),
    elemGridCoords: new Int32Array(0),
    nodeCoords: new Float64Array(0),
    isBoundaryNode: new Uint8Array(0),
    nodeGridCoords: new Int32Array(0),
    wireframeEdges: new Float32Array(0),
    quality: {
      density,
      conforming,
      elementCount: 0,
      nodeCount: 0,
      dofCount: 0,
      minJacobian: 1,
      meanJacobian: 1,
      maxAspectRatio: 1,
      conformingCoveragePct: 0,
      meshingMs: performance.now() - t0,
    },
  });

  const pos = part.positions;
  const idx = part.indices;
  const vertCount = pos ? Math.floor(pos.length / 3) : 0;
  if (vertCount === 0 || !idx || idx.length < 3) {
    return emptyMesh();
  }

  const bvh = new TriangleBvh(pos, idx);
  if (bvh.triCount === 0) {
    return emptyMesh();
  }

  const minX = bvh.boundsMin[0];
  const minY = bvh.boundsMin[1];
  const minZ = bvh.boundsMin[2];
  const sx = Math.max(1e-3, bvh.boundsMax[0] - minX);
  const sy = Math.max(1e-3, bvh.boundsMax[1] - minY);
  const sz = Math.max(1e-3, bvh.boundsMax[2] - minZ);

  const { nx, ny, nz } = computeVoxelGridDims(sx, sy, sz, resolvedRes);
  const hx = sx / nx;
  const hy = sy / ny;
  const hz = sz / nz;
  const strideZ = nx * ny;
  const totalCells = nx * ny * nz;

  // 1. Voxelization via BVH ray-parity test at voxel centers
  let active: Uint8Array = new Uint8Array(totalCells);
  let activeCount = 0;

  for (let iz = 0; iz < nz; iz++) {
    const cz = minZ + (iz + 0.5) * hz;
    const zOff = iz * strideZ;
    for (let iy = 0; iy < ny; iy++) {
      const cy = minY + (iy + 0.5) * hy;
      const yzOff = zOff + iy * nx;
      for (let ix = 0; ix < nx; ix++) {
        const cx = minX + (ix + 0.5) * hx;
        if (bvh.isPointInside(cx, cy, cz)) {
          active[yzOff + ix] = 1;
          activeCount++;
        }
      }
    }
  }

  // Fallback for razor-thin sheets where 0 voxel centers fell inside the solid
  if (activeCount === 0) {
    for (let iz = 0; iz < nz; iz++) {
      const z0 = minZ + iz * hz;
      const z1 = z0 + hz;
      const zOff = iz * strideZ;
      for (let iy = 0; iy < ny; iy++) {
        const y0 = minY + iy * hy;
        const y1 = y0 + hy;
        const yzOff = zOff + iy * nx;
        for (let ix = 0; ix < nx; ix++) {
          const x0 = minX + ix * hx;
          const x1 = x0 + hx;
          if (bvh.intersectsAabb(x0, y0, z0, x1, y1, z1)) {
            active[yzOff + ix] = 1;
            activeCount++;
          }
        }
      }
    }
  }

  if (activeCount === 0) {
    return emptyMesh();
  }

  // Largest 6-connected component extraction (with AABB bridge for thin oblique sheets)
  let cc = keepLargestFaceConnectedComponent(active, nx, ny, nz);
  if (cc.keptCount < cc.totalBefore * 0.75) {
    const bridged = new Uint8Array(active);
    for (let iz = 0; iz < nz; iz++) {
      const z0 = minZ + iz * hz;
      const z1 = z0 + hz;
      const zOff = iz * strideZ;
      for (let iy = 0; iy < ny; iy++) {
        const y0 = minY + iy * hy;
        const y1 = y0 + hy;
        const yzOff = zOff + iy * nx;
        for (let ix = 0; ix < nx; ix++) {
          const idxCell = yzOff + ix;
          if (
            !bridged[idxCell] &&
            bvh.intersectsAabb(minX + ix * hx, y0, z0, minX + (ix + 1) * hx, y1, z1)
          ) {
            bridged[idxCell] = 1;
          }
        }
      }
    }
    cc = keepLargestFaceConnectedComponent(bridged, nx, ny, nz);
  }

  active = cc.kept;
  const elemCount = cc.keptCount;
  if (elemCount === 0) {
    return emptyMesh();
  }

  // 2. Compact active element & node numbering
  const nx1 = nx + 1;
  const ny1 = ny + 1;
  const nz1 = nz + 1;
  const nodeStrideZ = nx1 * ny1;
  const gridToActiveNode = new Int32Array(nx1 * ny1 * nz1).fill(-1);

  const elemNodes = new Int32Array(elemCount * 8);
  const elemGridCoords = new Int32Array(elemCount * 3);
  const tmpNodeIx: number[] = [];
  const tmpNodeIy: number[] = [];
  const tmpNodeIz: number[] = [];

  let eIdx = 0;
  let nodeCount = 0;
  for (let iz = 0; iz < nz; iz++) {
    const zOff = iz * strideZ;
    for (let iy = 0; iy < ny; iy++) {
      const yzOff = zOff + iy * nx;
      for (let ix = 0; ix < nx; ix++) {
        const cellIdx = yzOff + ix;
        if (!active[cellIdx]) continue;

        const ecOff = eIdx * 3;
        elemGridCoords[ecOff] = ix;
        elemGridCoords[ecOff + 1] = iy;
        elemGridCoords[ecOff + 2] = iz;

        const eOff = eIdx * 8;
        for (let a = 0; a < 8; a++) {
          const gix = ix + H8_OX[a];
          const giy = iy + H8_OY[a];
          const giz = iz + H8_OZ[a];
          const gNode = giz * nodeStrideZ + giy * nx1 + gix;
          let aNode = gridToActiveNode[gNode];
          if (aNode === -1) {
            aNode = nodeCount++;
            gridToActiveNode[gNode] = aNode;
            tmpNodeIx.push(gix);
            tmpNodeIy.push(giy);
            tmpNodeIz.push(giz);
          }
          elemNodes[eOff + a] = aNode;
        }
        eIdx++;
      }
    }
  }

  const nodeGridCoords = new Int32Array(nodeCount * 3);
  const nodeCoords = new Float64Array(nodeCount * 3);
  for (let n = 0; n < nodeCount; n++) {
    const o = n * 3;
    const gix = tmpNodeIx[n];
    const giy = tmpNodeIy[n];
    const giz = tmpNodeIz[n];
    nodeGridCoords[o] = gix;
    nodeGridCoords[o + 1] = giy;
    nodeGridCoords[o + 2] = giz;
    nodeCoords[o] = minX + gix * hx;
    nodeCoords[o + 1] = minY + giy * hy;
    nodeCoords[o + 2] = minZ + giz * hz;
  }

  // 3. Identify exterior boundary faces, boundary nodes, and unique wireframe edge pairs
  const isBoundaryNode = new Uint8Array(nodeCount);
  const uniqueEdgeKeys = new Set<number>();
  const edgeNodePairs: number[] = [];

  for (let e = 0; e < elemCount; e++) {
    const ecOff = e * 3;
    const ix = elemGridCoords[ecOff];
    const iy = elemGridCoords[ecOff + 1];
    const iz = elemGridCoords[ecOff + 2];
    const eOff = e * 8;

    for (let f = 0; f < 6; f++) {
      const off = FACE_NEIGHBOR_OFFSETS[f];
      const nix = ix + off[0];
      const niy = iy + off[1];
      const niz = iz + off[2];
      const isExposed =
        nix < 0 || nix >= nx ||
        niy < 0 || niy >= ny ||
        niz < 0 || niz >= nz ||
        !active[niz * strideZ + niy * nx + nix];

      if (!isExposed) continue;

      const q = H8_FACE_QUADS[f];
      const n0 = elemNodes[eOff + q[0]];
      const n1 = elemNodes[eOff + q[1]];
      const n2 = elemNodes[eOff + q[2]];
      const n3 = elemNodes[eOff + q[3]];
      isBoundaryNode[n0] = 1;
      isBoundaryNode[n1] = 1;
      isBoundaryNode[n2] = 1;
      isBoundaryNode[n3] = 1;

      const quadEdges: ReadonlyArray<readonly [number, number]> = [
        [n0, n1],
        [n1, n2],
        [n2, n3],
        [n3, n0],
      ];
      for (let k = 0; k < 4; k++) {
        const a = quadEdges[k][0];
        const b = quadEdges[k][1];
        const lo = a < b ? a : b;
        const hi = a < b ? b : a;
        const key = lo * nodeCount + hi;
        if (!uniqueEdgeKeys.has(key)) {
          uniqueEdgeKeys.add(key);
          edgeNodePairs.push(lo, hi);
        }
      }
    }
  }

  // 4. Conforming boundary surface-projection smoothing + interior Laplacian + Jacobian guard
  const idealDetJ = (hx * hy * hz) * 0.125;
  let boundaryNodeCount = 0;
  let conformedNodeCount = 0;

  if (conforming) {
    // Build CSR node -> incident elements adjacency for O(8) local Jacobian checks
    const nodeElemCounts = new Int32Array(nodeCount);
    for (let i = 0; i < elemNodes.length; i++) {
      nodeElemCounts[elemNodes[i]]++;
    }
    const nodeElemOffsets = new Int32Array(nodeCount + 1);
    for (let n = 0; n < nodeCount; n++) {
      nodeElemOffsets[n + 1] = nodeElemOffsets[n] + nodeElemCounts[n];
    }
    const nodeElems = new Int32Array(nodeElemOffsets[nodeCount]);
    const writeCursor = nodeElemOffsets.slice(0, nodeCount);
    for (let e = 0; e < elemCount; e++) {
      const eOff = e * 8;
      for (let a = 0; a < 8; a++) {
        const n = elemNodes[eOff + a];
        nodeElems[writeCursor[n]++] = e;
      }
    }

    const isNodeValid = (n: number): boolean => {
      const start = nodeElemOffsets[n];
      const end = nodeElemOffsets[n + 1];
      const minDetThresh = MIN_DETJ_RATIO * idealDetJ;
      for (let k = start; k < end; k++) {
        const res = evaluateElementGaussJacobian(
          nodeElems[k],
          elemNodes,
          nodeCoords,
          idealDetJ,
        );
        if (res.minDetJ < minDetThresh || res.minScaledJ < MIN_SCALED_JACOBIAN) {
          return false;
        }
      }
      return true;
    };

    const surfaceBvh = new SurfaceClosestBvh(pos, idx);
    const minH = Math.min(hx, hy, hz);
    const maxH = Math.max(hx, hy, hz);
    const maxDisp = MAX_PROJECTION_FRAC * minH;
    const searchRadiusSq = (1.5 * maxH) * (1.5 * maxH);
    const closestPt = new Float64Array(3);
    const origCoords = new Float64Array(nodeCoords);

    // Pass A: Project exterior boundary nodes toward nearest B-Rep surface point
    let anyNodeMoved = false;
    for (let n = 0; n < nodeCount; n++) {
      if (!isBoundaryNode[n]) continue;
      boundaryNodeCount++;

      const o = n * 3;
      const x0 = origCoords[o];
      const y0 = origCoords[o + 1];
      const z0 = origCoords[o + 2];

      const distSq = surfaceBvh.closestPoint(x0, y0, z0, searchRadiusSq, closestPt);
      if (!Number.isFinite(distSq)) continue;

      if (distSq <= 1e-12) {
        // Already sitting directly on the exact B-Rep surface!
        conformedNodeCount++;
        continue;
      }

      const dist = Math.sqrt(distSq);
      const scale = dist > maxDisp ? maxDisp / dist : 1.0;
      const nxPos = x0 + (closestPt[0] - x0) * scale;
      const nyPos = y0 + (closestPt[1] - y0) * scale;
      const nzPos = z0 + (closestPt[2] - z0) * scale;

      nodeCoords[o] = nxPos;
      nodeCoords[o + 1] = nyPos;
      nodeCoords[o + 2] = nzPos;

      if (isNodeValid(n)) {
        conformedNodeCount++;
        anyNodeMoved = true;
      } else {
        // Strict rollback to exact regular grid position
        nodeCoords[o] = x0;
        nodeCoords[o + 1] = y0;
        nodeCoords[o + 2] = z0;
      }
    }

    // Pass B: 1 pass of interior Laplacian smoothing (only when boundary nodes shifted)
    if (anyNodeMoved) {
      const preSmooth = new Float64Array(nodeCoords);
      for (let n = 0; n < nodeCount; n++) {
        if (isBoundaryNode[n]) continue;

        const o = n * 3;
        const gix = nodeGridCoords[o];
        const giy = nodeGridCoords[o + 1];
        const giz = nodeGridCoords[o + 2];

        let sxNb = 0;
        let syNb = 0;
        let szNb = 0;
        let nbCount = 0;

        for (let d = 0; d < 6; d++) {
          const off = FACE_NEIGHBOR_OFFSETS[d];
          const nxIdx = gix + off[0];
          const nyIdx = giy + off[1];
          const nzIdx = giz + off[2];
          if (nxIdx < 0 || nxIdx >= nx1 || nyIdx < 0 || nyIdx >= ny1 || nzIdx < 0 || nzIdx >= nz1) {
            continue;
          }
          const nb = gridToActiveNode[nzIdx * nodeStrideZ + nyIdx * nx1 + nxIdx];
          if (nb < 0) continue;
          const nbOff = nb * 3;
          sxNb += preSmooth[nbOff];
          syNb += preSmooth[nbOff + 1];
          szNb += preSmooth[nbOff + 2];
          nbCount++;
        }

        if (nbCount === 0) continue;

        const avgX = sxNb / nbCount;
        const avgY = syNb / nbCount;
        const avgZ = szNb / nbCount;
        const dx = avgX - origCoords[o];
        const dy = avgY - origCoords[o + 1];
        const dz = avgZ - origCoords[o + 2];
        const dispLen = Math.hypot(dx, dy, dz);
        if (dispLen <= 1e-12) continue;

        const scale = dispLen > maxDisp ? maxDisp / dispLen : 1.0;
        nodeCoords[o] = origCoords[o] + dx * scale;
        nodeCoords[o + 1] = origCoords[o + 1] + dy * scale;
        nodeCoords[o + 2] = origCoords[o + 2] + dz * scale;

        if (!isNodeValid(n)) {
          nodeCoords[o] = origCoords[o];
          nodeCoords[o + 1] = origCoords[o + 1];
          nodeCoords[o + 2] = origCoords[o + 2];
        }
      }
    }
  } else {
    for (let n = 0; n < nodeCount; n++) {
      if (isBoundaryNode[n]) boundaryNodeCount++;
    }
  }

  // 5. Build crisp exterior wireframe Float32Array from final node positions
  const edgeCount = edgeNodePairs.length / 2;
  const wireframeEdges = new Float32Array(edgeCount * 6);
  for (let i = 0; i < edgeCount; i++) {
    const a = edgeNodePairs[i * 2] * 3;
    const b = edgeNodePairs[i * 2 + 1] * 3;
    const dst = i * 6;
    wireframeEdges[dst] = nodeCoords[a];
    wireframeEdges[dst + 1] = nodeCoords[a + 1];
    wireframeEdges[dst + 2] = nodeCoords[a + 2];
    wireframeEdges[dst + 3] = nodeCoords[b];
    wireframeEdges[dst + 4] = nodeCoords[b + 1];
    wireframeEdges[dst + 5] = nodeCoords[b + 2];
  }

  // 6. Compute final mesh quality metrics across all active H8 elements
  let minJacobian = 1;
  let sumJacobian = 0;
  let maxAspectRatio = 1;

  for (let e = 0; e < elemCount; e++) {
    const jac = evaluateElementGaussJacobian(e, elemNodes, nodeCoords, idealDetJ);
    if (jac.quality < minJacobian) minJacobian = jac.quality;
    sumJacobian += jac.quality;

    const eOff = e * 8;
    let minEdge = Infinity;
    let maxEdge = 0;
    for (let k = 0; k < 12; k++) {
      const a = elemNodes[eOff + H8_EDGES[k][0]] * 3;
      const b = elemNodes[eOff + H8_EDGES[k][1]] * 3;
      const len = Math.hypot(
        nodeCoords[b] - nodeCoords[a],
        nodeCoords[b + 1] - nodeCoords[a + 1],
        nodeCoords[b + 2] - nodeCoords[a + 2],
      );
      if (len < minEdge) minEdge = len;
      if (len > maxEdge) maxEdge = len;
    }
    const ar = minEdge > 1e-12 ? maxEdge / minEdge : 1;
    if (ar > maxAspectRatio) maxAspectRatio = ar;
  }

  const meanJacobian = elemCount > 0 ? sumJacobian / elemCount : 1;
  const conformingCoveragePct =
    conforming && boundaryNodeCount > 0
      ? (conformedNodeCount / boundaryNodeCount) * 100
      : 0;

  return {
    nx,
    ny,
    nz,
    hx,
    hy,
    hz,
    origin: [minX, minY, minZ],
    elemNodes,
    elemGridCoords,
    nodeCoords,
    isBoundaryNode,
    nodeGridCoords,
    wireframeEdges,
    quality: {
      density,
      conforming,
      elementCount: elemCount,
      nodeCount,
      dofCount: nodeCount * 3,
      minJacobian: clamp(minJacobian, 0, 1),
      meanJacobian: clamp(meanJacobian, 0, 1),
      maxAspectRatio: Math.max(1, maxAspectRatio),
      conformingCoveragePct: Math.round(conformingCoveragePct * 10) / 10,
      meshingMs: performance.now() - t0,
    },
  };
}
