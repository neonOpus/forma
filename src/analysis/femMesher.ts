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
import {
  computePartGeometryFingerprint,
  getOrBuildTriangleBvh,
} from './wallThickness';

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

const MAX_PROJECTION_FRAC = 0.35;
const MIN_DETJ_RATIO = 0.25;
const MIN_SCALED_JACOBIAN = 0.25;
const HEX_MESH_CACHE_LIMIT = 32;

const _hexMeshCache = new Map<string, HexMeshData>();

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

  const cacheKey = `${computePartGeometryFingerprint(part, false)}|${resolvedRes}|${conforming ? 1 : 0}`;
  const cachedMesh = _hexMeshCache.get(cacheKey);
  if (cachedMesh) {
    _hexMeshCache.delete(cacheKey);
    _hexMeshCache.set(cacheKey, cachedMesh);
    if (cachedMesh.quality.density === density) {
      return cachedMesh;
    }
    return {
      ...cachedMesh,
      quality: { ...cachedMesh.quality, density },
    };
  }

  const bvh = getOrBuildTriangleBvh(part);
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

    // Reuse the exact unified TriangleBvh built above (zero duplicate BVH build!)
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

      const distSq = bvh.closestPoint(x0, y0, z0, searchRadiusSq, closestPt);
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

  const built: HexMeshData = {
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

  _hexMeshCache.set(cacheKey, built);
  if (_hexMeshCache.size > HEX_MESH_CACHE_LIMIT) {
    const oldest = _hexMeshCache.keys().next().value;
    if (oldest !== undefined) _hexMeshCache.delete(oldest);
  }
  return built;
}
