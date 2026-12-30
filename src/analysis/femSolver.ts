import {
  getMaterialSpec,
  resolveMaterialSpec,
  type MaterialId,
  type MaterialSpec,
} from './materials';
import {
  mapStressToRgb,
  type FixedSupportFace,
  type LoadDirection,
  type StressVerdict,
} from './stress';
import {
  MATERIAL_CTE_PPM_PER_C,
  type FemConvergencePoint,
  type FemConvergenceResult,
  type FemFaceId,
  type FemLoadItem,
  type FemMeshDensity,
  type FemMeshQualityMetrics,
  type MultiLoadFemOptions,
} from './femTypes';
import {
  buildConformingHexMesh,
  DENSITY_TO_RES,
  GAUSS_1D,
  H8_ETA,
  H8_XI,
  H8_ZETA,
  type HexMeshData,
} from './femMesher';
import { computeMeshMassProperties } from './dfm';
import {
  computePartGeometryFingerprint,
  getOrBuildTriangleBvh,
} from './wallThickness';
import type { TessellatedPart } from '../kernel/types';

export interface FemSolveOptions extends MultiLoadFemOptions {
  materialId: MaterialId;
  loadNewtons?: number;
  loadDirection?: LoadDirection;
  fixedSupport?: FemFaceId;
  /** v1.1 Multi-fixture support: fixes any combination of the 6 bounding faces simultaneously */
  fixedFaces?: FemFaceId[];
  /** v1.1 Multi-load boundary conditions superposed onto the global nodal force vector */
  loads?: FemLoadItem[];
  /** Mesh density preset ('coarse' | 'medium' | 'fine' | 'ultra') */
  density?: FemMeshDensity;
  /** Enable boundary-conforming surface projection smoothing (default true) */
  conforming?: boolean;
  /** Target grid subdivisions along longest dimension (6..22) */
  resolution?: number;
}

export interface PartFemSummary {
  partName: string;
  elementCount: number;
  nodeCount: number;
  iterations: number;
  converged: boolean;
  peakStressMPa: number;
  /** True volume-weighted mean Von Mises stress across active elements (MPa) */
  meanStressMPa: number;
  maxDeflectionMm: number;
  minSafetyFactor: number;
  verdict: StressVerdict;
}

export interface FemSolveReport {
  materialId: MaterialId;
  yieldStrengthMPa: number;
  loadNewtons: number;
  loadDirection: LoadDirection;
  fixedSupport: FixedSupportFace;
  /** Exact un-projected fixed boundary faces applied during the solve */
  fixedFaces?: FemFaceId[];
  peakStressMPa: number;
  /** True volume-weighted mean Von Mises stress across all parts (MPa) */
  meanStressMPa?: number;
  maxDeflectionMm: number;
  minSafetyFactor: number;
  verdict: StressVerdict;
  elementCount: number;
  nodeCount: number;
  iterations: number;
  converged: boolean;
  solveMs: number;
  maxColorScaleMPa: number;
  partSummaries: PartFemSummary[];
  /** Per-part FEA Von Mises RGB vertex colors (Float32Array of length positions.length) */
  vertexColors: Record<string, Float32Array>;
  /** Per-part raw surface nodal displacement vectors [dx0, dy0, dz0, ...] in mm (length positions.length) */
  vertexDisplacementsMm: Record<string, Float32Array>;
  /** v1.1 Aggregated 3D hexahedral mesh quality metrics */
  meshQuality?: FemMeshQualityMetrics;
  /** v1.1 Per-part exterior FEA mesh wireframe segments [ax,ay,az,bx,by,bz,...] */
  wireframeEdges?: Record<string, Float32Array>;
  /** v1.1 Count of enabled loads applied during this solve */
  activeLoadCount?: number;
}

const LOAD_VECTORS: Record<LoadDirection, readonly [number, number, number]> = {
  '-Z': [0, 0, -1],
  '+Z': [0, 0, 1],
  '+X': [1, 0, 0],
  '-X': [-1, 0, 0],
  '+Y': [0, 1, 0],
  '-Y': [0, -1, 0],
};

const FACE_OUTWARD_NORMALS: Record<FemFaceId, readonly [number, number, number]> = {
  left: [-1, 0, 0],
  right: [1, 0, 0],
  front: [0, -1, 0],
  back: [0, 1, 0],
  bottom: [0, 0, -1],
  top: [0, 0, 1],
};

const OPPOSITE_FACE: Record<FemFaceId, FemFaceId> = {
  left: 'right',
  right: 'left',
  front: 'back',
  back: 'front',
  bottom: 'top',
  top: 'bottom',
};

const FACE_LOCAL_QUADS: Record<FemFaceId, readonly [number, number, number, number]> = {
  left: [0, 4, 7, 3],
  right: [1, 2, 6, 5],
  front: [0, 1, 5, 4],
  back: [3, 7, 6, 2],
  bottom: [0, 3, 2, 1],
  top: [4, 5, 6, 7],
};

const FACE_NEIGHBOR_DELTA: Record<FemFaceId, readonly [number, number, number]> = {
  left: [-1, 0, 0],
  right: [1, 0, 0],
  front: [0, -1, 0],
  back: [0, 1, 0],
  bottom: [0, 0, -1],
  top: [0, 0, 1],
};

const AXIS_VECTORS: Record<'X' | 'Y' | 'Z', readonly [number, number, number]> = {
  X: [1, 0, 0],
  Y: [0, 1, 0],
  Z: [0, 0, 1],
};

// Precomputed natural derivatives dN/d(xi,eta,zeta) at 8 Gauss points (8 * 24)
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

const SQRT3 = Math.sqrt(3);

// Exact Hinton-Campbell (1974) trilinear extrapolation weights from the 8 Barlow/Gauss points
// (±1/√3, ±1/√3, ±1/√3) to the 8 element corner nodes (±1, ±1, ±1).
// Layout: a * 8 + gp. Satisfies sum_gp W[a][gp] === 1 identically and reproduces any
// constant, linear bending, or bilinear shear-moment stress field to machine precision.
const GAUSS_TO_CORNER_W = (() => {
  const arr = new Float64Array(8 * 8);
  for (let a = 0; a < 8; a++) {
    const xia = H8_XI[a];
    const etaa = H8_ETA[a];
    const zetaa = H8_ZETA[a];
    let gp = 0;
    for (let gx = 0; gx < 2; gx++) {
      const wx = 1 + SQRT3 * xia * (gx === 0 ? -1 : 1);
      for (let gy = 0; gy < 2; gy++) {
        const wy = 1 + SQRT3 * etaa * (gy === 0 ? -1 : 1);
        for (let gz = 0; gz < 2; gz++) {
          const wz = 1 + SQRT3 * zetaa * (gz === 0 ? -1 : 1);
          arr[a * 8 + gp] = 0.125 * wx * wy * wz;
          gp++;
        }
      }
    }
  }
  return arr;
})();

// Precomputed H8 trilinear shape functions N_a(xi, eta, zeta) at 3x3x3 uniform sub-cell
// centers ({-2/3, 0, +2/3}^3) for Finite Cell Method (FCM) cut-cell solid-fraction integration.
const FCM_SUB_1D: readonly [number, number, number] = [-2 / 3, 0, 2 / 3];
const FCM_SUB_N = (() => {
  const arr = new Float64Array(27 * 8);
  let p = 0;
  for (let sx = 0; sx < 3; sx++) {
    const xi = FCM_SUB_1D[sx];
    for (let sy = 0; sy < 3; sy++) {
      const eta = FCM_SUB_1D[sy];
      for (let sz = 0; sz < 3; sz++) {
        const zeta = FCM_SUB_1D[sz];
        const pOff = p * 8;
        for (let a = 0; a < 8; a++) {
          arr[pOff + a] =
            0.125 * (1 + H8_XI[a] * xi) * (1 + H8_ETA[a] * eta) * (1 + H8_ZETA[a] * zeta);
        }
        p++;
      }
    }
  }
  return arr;
})();
const FCM_MIN_SOLID_FRAC = 0.05;

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function classifyVerdict(minSafetyFactor: number): StressVerdict {
  if (minSafetyFactor >= 2.0) return 'safe';
  if (minSafetyFactor >= 1.2) return 'caution';
  return 'failure';
}

function toLegacyFixedSupport(faces: FemFaceId[]): FixedSupportFace {
  // Prefer any face already representable in the 3-face legacy enum without lossy projection
  for (let i = 0; i < faces.length; i++) {
    const f = faces[i];
    if (f === 'left' || f === 'bottom' || f === 'back') return f;
  }
  const face = faces[0] ?? 'bottom';
  if (face === 'right') return 'left';
  if (face === 'front') return 'back';
  return 'bottom';
}

function inferDensityFromRes(res: number): FemMeshDensity {
  if (res <= 8) return 'coarse';
  if (res <= 12) return 'medium';
  if (res <= 16) return 'fine';
  return 'ultra';
}

function computeLameParams(youngsModulusMPa: number, poissonRatio: number) {
  const nu = clamp(poissonRatio, 0.0, 0.45);
  const c = youngsModulusMPa / ((1 + nu) * (1 - 2 * nu));
  const l2m = c * (1 - nu);
  const lam = c * nu;
  const mu = youngsModulusMPa / (2 * (1 + nu));
  return { l2m, lam, mu, nu };
}

/**
 * Accumulates 24x24 H8 stiffness contribution at a single Gauss point using
 * exact closed-form sparse isotropic Lamé 3x3 nodal blocks (zero wasted mults).
 */
function accumulateH8StiffnessBlock(
  ke: Float64Array,
  keBaseOffset: number,
  gradX: Float64Array,
  gradY: Float64Array,
  gradZ: Float64Array,
  l2m: number,
  lam: number,
  mu: number,
  detJ: number,
): void {
  for (let a = 0; a < 8; a++) {
    const gxa = gradX[a];
    const gya = gradY[a];
    const gza = gradZ[a];
    const r0 = a * 3;

    for (let b = a; b < 8; b++) {
      const gxb = gradX[b];
      const gyb = gradY[b];
      const gzb = gradZ[b];
      const c0 = b * 3;

      const kxx = (l2m * gxa * gxb + mu * (gya * gyb + gza * gzb)) * detJ;
      const kxy = (lam * gxa * gyb + mu * gya * gxb) * detJ;
      const kxz = (lam * gxa * gzb + mu * gza * gxb) * detJ;
      const kyx = (lam * gya * gxb + mu * gxa * gyb) * detJ;
      const kyy = (l2m * gya * gyb + mu * (gxa * gxb + gza * gzb)) * detJ;
      const kyz = (lam * gya * gzb + mu * gza * gyb) * detJ;
      const kzx = (lam * gza * gxb + mu * gxa * gzb) * detJ;
      const kzy = (lam * gza * gyb + mu * gya * gzb) * detJ;
      const kzz = (l2m * gza * gzb + mu * (gxa * gxb + gya * gyb)) * detJ;

      const row0 = keBaseOffset + r0 * 24 + c0;
      const row1 = row0 + 24;
      const row2 = row1 + 24;
      ke[row0] += kxx;
      ke[row0 + 1] += kxy;
      ke[row0 + 2] += kxz;
      ke[row1] += kyx;
      ke[row1 + 1] += kyy;
      ke[row1 + 2] += kyz;
      ke[row2] += kzx;
      ke[row2 + 1] += kzy;
      ke[row2 + 2] += kzz;

      if (a !== b) {
        const tRow0 = keBaseOffset + c0 * 24 + r0;
        const tRow1 = tRow0 + 24;
        const tRow2 = tRow1 + 24;
        ke[tRow0] += kxx;
        ke[tRow0 + 1] += kyx;
        ke[tRow0 + 2] += kzx;
        ke[tRow1] += kxy;
        ke[tRow1 + 1] += kyy;
        ke[tRow1 + 2] += kzy;
        ke[tRow2] += kxz;
        ke[tRow2 + 1] += kyz;
        ke[tRow2 + 2] += kzz;
      }
    }
  }
}

/**
 * Builds the exact 24x24 stiffness matrix for an axis-aligned regular H8 brick.
 */
function buildRegularH8Ke(
  kePool: Float64Array,
  hx: number,
  hy: number,
  hz: number,
  l2m: number,
  lam: number,
  mu: number,
): void {
  const gradX = new Float64Array(8);
  const gradY = new Float64Array(8);
  const gradZ = new Float64Array(8);
  const detJ = hx * hy * hz * 0.125;
  const invHalfHx = 2 / hx;
  const invHalfHy = 2 / hy;
  const invHalfHz = 2 / hz;

  for (let gp = 0; gp < 8; gp++) {
    const g = gp * 24;
    for (let a = 0; a < 8; a++) {
      const o = g + a * 3;
      gradX[a] = GAUSS_DN_NAT[o] * invHalfHx;
      gradY[a] = GAUSS_DN_NAT[o + 1] * invHalfHy;
      gradZ[a] = GAUSS_DN_NAT[o + 2] * invHalfHz;
    }
    accumulateH8StiffnessBlock(kePool, 0, gradX, gradY, gradZ, l2m, lam, mu, detJ);
  }
}

/**
 * Builds the exact general isoparametric 24x24 stiffness matrix Ke, exact volume,
 * and optional thermal load vector contribution for a conforming hex element `e`.
 */
function buildConformingH8Element(
  e: number,
  elemNodes: Int32Array,
  nodeCoords: Float64Array,
  kePool: Float64Array,
  keBaseOffset: number,
  l2m: number,
  lam: number,
  mu: number,
  sigmaTh: number,
  fThermal: Float64Array | null,
  gradX: Float64Array,
  gradY: Float64Array,
  gradZ: Float64Array,
  solidFrac = 1.0,
): number {
  const eOff = e * 8;
  const ex = new Float64Array(8);
  const ey = new Float64Array(8);
  const ez = new Float64Array(8);
  for (let a = 0; a < 8; a++) {
    const o = elemNodes[eOff + a] * 3;
    ex[a] = nodeCoords[o];
    ey[a] = nodeCoords[o + 1];
    ez[a] = nodeCoords[o + 2];
  }

  let vol = 0;

  for (let gp = 0; gp < 8; gp++) {
    const g = gp * 24;
    let j00 = 0, j01 = 0, j02 = 0;
    let j10 = 0, j11 = 0, j12 = 0;
    let j20 = 0, j21 = 0, j22 = 0;

    for (let a = 0; a < 8; a++) {
      const o = g + a * 3;
      const dXi = GAUSS_DN_NAT[o];
      const dEta = GAUSS_DN_NAT[o + 1];
      const dZeta = GAUSS_DN_NAT[o + 2];
      const xa = ex[a], ya = ey[a], za = ez[a];
      j00 += dXi * xa; j01 += dXi * ya; j02 += dXi * za;
      j10 += dEta * xa; j11 += dEta * ya; j12 += dEta * za;
      j20 += dZeta * xa; j21 += dZeta * ya; j22 += dZeta * za;
    }

    const c00 = j11 * j22 - j12 * j21;
    const c01 = j12 * j20 - j10 * j22;
    const c02 = j10 * j21 - j11 * j20;
    const c10 = j02 * j21 - j01 * j22;
    const c11 = j00 * j22 - j02 * j20;
    const c12 = j01 * j20 - j00 * j21;
    const c20 = j01 * j12 - j02 * j11;
    const c21 = j02 * j10 - j00 * j12;
    const c22 = j00 * j11 - j01 * j10;

    const detJ = j00 * c00 + j01 * c01 + j02 * c02;
    if (detJ <= 1e-18) continue;
    const effDetJ = detJ * solidFrac;
    vol += effDetJ;

    const invDet = 1 / detJ;
    const i00 = c00 * invDet, i01 = c10 * invDet, i02 = c20 * invDet;
    const i10 = c01 * invDet, i11 = c11 * invDet, i12 = c21 * invDet;
    const i20 = c02 * invDet, i21 = c12 * invDet, i22 = c22 * invDet;

    for (let a = 0; a < 8; a++) {
      const o = g + a * 3;
      const dXi = GAUSS_DN_NAT[o];
      const dEta = GAUSS_DN_NAT[o + 1];
      const dZeta = GAUSS_DN_NAT[o + 2];
      const gx = i00 * dXi + i01 * dEta + i02 * dZeta;
      const gy = i10 * dXi + i11 * dEta + i12 * dZeta;
      const gz = i20 * dXi + i21 * dEta + i22 * dZeta;
      gradX[a] = gx;
      gradY[a] = gy;
      gradZ[a] = gz;

      if (fThermal && sigmaTh !== 0) {
        const d = elemNodes[eOff + a] * 3;
        const w = sigmaTh * effDetJ;
        fThermal[d] += gx * w;
        fThermal[d + 1] += gy * w;
        fThermal[d + 2] += gz * w;
      }
    }

    accumulateH8StiffnessBlock(kePool, keBaseOffset, gradX, gradY, gradZ, l2m, lam, mu, effDetJ);
  }

  return vol;
}

/**
 * Evaluates shape function spatial gradients at element center (0, 0, 0)
 * for general conforming H8 stress recovery.
 */
function evalCenterGradConforming(
  e: number,
  elemNodes: Int32Array,
  nodeCoords: Float64Array,
  gradX: Float64Array,
  gradY: Float64Array,
  gradZ: Float64Array,
): boolean {
  const eOff = e * 8;
  let j00 = 0, j01 = 0, j02 = 0;
  let j10 = 0, j11 = 0, j12 = 0;
  let j20 = 0, j21 = 0, j22 = 0;

  for (let a = 0; a < 8; a++) {
    const o = elemNodes[eOff + a] * 3;
    const xa = nodeCoords[o];
    const ya = nodeCoords[o + 1];
    const za = nodeCoords[o + 2];
    const dXi = 0.125 * H8_XI[a];
    const dEta = 0.125 * H8_ETA[a];
    const dZeta = 0.125 * H8_ZETA[a];
    j00 += dXi * xa; j01 += dXi * ya; j02 += dXi * za;
    j10 += dEta * xa; j11 += dEta * ya; j12 += dEta * za;
    j20 += dZeta * xa; j21 += dZeta * ya; j22 += dZeta * za;
  }

  const c00 = j11 * j22 - j12 * j21;
  const c01 = j12 * j20 - j10 * j22;
  const c02 = j10 * j21 - j11 * j20;
  const c10 = j02 * j21 - j01 * j22;
  const c11 = j00 * j22 - j02 * j20;
  const c12 = j01 * j20 - j00 * j21;
  const c20 = j01 * j12 - j02 * j11;
  const c21 = j02 * j10 - j00 * j12;
  const c22 = j00 * j11 - j01 * j10;

  const detJ = j00 * c00 + j01 * c01 + j02 * c02;
  if (detJ <= 1e-18) return false;

  const invDet = 1 / detJ;
  const i00 = c00 * invDet, i01 = c10 * invDet, i02 = c20 * invDet;
  const i10 = c01 * invDet, i11 = c11 * invDet, i12 = c21 * invDet;
  const i20 = c02 * invDet, i21 = c12 * invDet, i22 = c22 * invDet;

  for (let a = 0; a < 8; a++) {
    const dXi = 0.125 * H8_XI[a];
    const dEta = 0.125 * H8_ETA[a];
    const dZeta = 0.125 * H8_ZETA[a];
    gradX[a] = i00 * dXi + i01 * dEta + i02 * dZeta;
    gradY[a] = i10 * dXi + i11 * dEta + i12 * dZeta;
    gradZ[a] = i20 * dXi + i21 * dEta + i22 * dZeta;
  }
  return true;
}

/**
 * Computes exact quad area from 4 cyclic vertex indices in `nodeCoords`.
 */
function quadAreaFromCoords(
  n0: number,
  n1: number,
  n2: number,
  n3: number,
  nodeCoords: Float64Array,
): number {
  const o0 = n0 * 3;
  const o1 = n1 * 3;
  const o2 = n2 * 3;
  const o3 = n3 * 3;

  const x0 = nodeCoords[o0], y0 = nodeCoords[o0 + 1], z0 = nodeCoords[o0 + 2];
  const e1x = nodeCoords[o1] - x0, e1y = nodeCoords[o1 + 1] - y0, e1z = nodeCoords[o1 + 2] - z0;
  const e2x = nodeCoords[o2] - x0, e2y = nodeCoords[o2 + 1] - y0, e2z = nodeCoords[o2 + 2] - z0;
  const e3x = nodeCoords[o3] - x0, e3y = nodeCoords[o3 + 1] - y0, e3z = nodeCoords[o3 + 2] - z0;

  const c1x = e1y * e2z - e1z * e2y;
  const c1y = e1z * e2x - e1x * e2z;
  const c1z = e1x * e2y - e1y * e2x;

  const c2x = e2y * e3z - e2z * e3y;
  const c2y = e2z * e3x - e2x * e3z;
  const c2z = e2x * e3y - e2y * e3x;

  return 0.5 * (Math.hypot(c1x, c1y, c1z) + Math.hypot(c2x, c2y, c2z));
}

interface FaceSelection {
  nodes: number[];
  nodeArea: Float64Array;
  totalArea: number;
}

/**
 * Matrix-free Element-by-Element 3x3 Block-Jacobi Preconditioned Conjugate Gradient
 * supporting arbitrary per-DOF Dirichlet constraints (both full 3-DOF clamps and
 * sliding-normal thermal roller BCs).
 */
function solveBlockJacobiPcg(
  elemCount: number,
  nodeCount: number,
  elemNodes: Int32Array,
  kePool: Float64Array,
  elemKeOffset: Int32Array,
  blockK: Float64Array,
  fixedDofMask: Uint8Array,
  rhs: Float64Array,
  tolRel: number,
  maxIter: number,
): { u: Float64Array; iterations: number; converged: boolean } {
  const dofCount = nodeCount * 3;
  const u = new Float64Array(dofCount);

  const f = new Float64Array(rhs);
  const fixedDofIndices: number[] = [];
  for (let d = 0; d < dofCount; d++) {
    if (fixedDofMask[d]) {
      f[d] = 0;
      fixedDofIndices.push(d);
    }
  }
  const fixedDofs = Int32Array.from(fixedDofIndices);

  let fNormSq = 0;
  for (let i = 0; i < dofCount; i++) {
    fNormSq += f[i] * f[i];
  }
  if (fNormSq <= 1e-30) {
    return { u, iterations: 0, converged: true };
  }

  // Invert each node's free 3x3 symmetric diagonal sub-block analytically
  const invBlockK = new Float64Array(nodeCount * 6);
  for (let n = 0; n < nodeCount; n++) {
    const d0 = n * 3;
    const fx = fixedDofMask[d0] !== 0;
    const fy = fixedDofMask[d0 + 1] !== 0;
    const fz = fixedDofMask[d0 + 2] !== 0;
    if (fx && fy && fz) continue;

    const bOff = n * 6;
    const a00 = fx ? 1 : blockK[bOff];
    const a01 = fx || fy ? 0 : blockK[bOff + 1];
    const a02 = fx || fz ? 0 : blockK[bOff + 2];
    const a11 = fy ? 1 : blockK[bOff + 3];
    const a12 = fy || fz ? 0 : blockK[bOff + 4];
    const a22 = fz ? 1 : blockK[bOff + 5];

    const c00 = a11 * a22 - a12 * a12;
    const c01 = a02 * a12 - a01 * a22;
    const c02 = a01 * a12 - a02 * a11;
    const c11 = a00 * a22 - a02 * a02;
    const c12 = a01 * a02 - a00 * a12;
    const c22 = a00 * a11 - a01 * a01;
    const det = a00 * c00 + a01 * c01 + a02 * c02;

    if (det > 1e-18 * a00 * a11 * a22 && det > 1e-30) {
      const invDet = 1 / det;
      invBlockK[bOff] = fx ? 0 : c00 * invDet;
      invBlockK[bOff + 1] = fx || fy ? 0 : c01 * invDet;
      invBlockK[bOff + 2] = fx || fz ? 0 : c02 * invDet;
      invBlockK[bOff + 3] = fy ? 0 : c11 * invDet;
      invBlockK[bOff + 4] = fy || fz ? 0 : c12 * invDet;
      invBlockK[bOff + 5] = fz ? 0 : c22 * invDet;
    } else {
      invBlockK[bOff] = !fx && a00 > 1e-18 ? 1 / a00 : 0;
      invBlockK[bOff + 3] = !fy && a11 > 1e-18 ? 1 / a11 : 0;
      invBlockK[bOff + 5] = !fz && a22 > 1e-18 ? 1 / a22 : 0;
    }
  }

  const applyPrecond = (src: Float64Array, dst: Float64Array): number => {
    let dot = 0;
    for (let n = 0; n < nodeCount; n++) {
      const d = n * 3;
      const b = n * 6;
      const r0 = src[d];
      const r1 = src[d + 1];
      const r2 = src[d + 2];
      const m00 = invBlockK[b];
      const m01 = invBlockK[b + 1];
      const m02 = invBlockK[b + 2];
      const m11 = invBlockK[b + 3];
      const m12 = invBlockK[b + 4];
      const m22 = invBlockK[b + 5];
      const z0 = m00 * r0 + m01 * r1 + m02 * r2;
      const z1 = m01 * r0 + m11 * r1 + m12 * r2;
      const z2 = m02 * r0 + m12 * r1 + m22 * r2;
      dst[d] = z0;
      dst[d + 1] = z1;
      dst[d + 2] = z2;
      dot += r0 * z0 + r1 * z1 + r2 * z2;
    }
    return dot;
  };

  const applyK = (x: Float64Array, y: Float64Array): void => {
    y.fill(0);
    for (let e = 0; e < elemCount; e++) {
      const eOff = e * 8;
      const keBase = elemKeOffset[e];

      const d0 = elemNodes[eOff] * 3;
      const d1 = elemNodes[eOff + 1] * 3;
      const d2 = elemNodes[eOff + 2] * 3;
      const d3 = elemNodes[eOff + 3] * 3;
      const d4 = elemNodes[eOff + 4] * 3;
      const d5 = elemNodes[eOff + 5] * 3;
      const d6 = elemNodes[eOff + 6] * 3;
      const d7 = elemNodes[eOff + 7] * 3;

      const u0 = x[d0], u1 = x[d0 + 1], u2 = x[d0 + 2];
      const u3 = x[d1], u4 = x[d1 + 1], u5 = x[d1 + 2];
      const u6 = x[d2], u7 = x[d2 + 1], u8 = x[d2 + 2];
      const u9 = x[d3], u10 = x[d3 + 1], u11 = x[d3 + 2];
      const u12 = x[d4], u13 = x[d4 + 1], u14 = x[d4 + 2];
      const u15 = x[d5], u16 = x[d5 + 1], u17 = x[d5 + 2];
      const u18 = x[d6], u19 = x[d6 + 1], u20 = x[d6 + 2];
      const u21 = x[d7], u22 = x[d7 + 1], u23 = x[d7 + 2];

      for (let a = 0; a < 8; a++) {
        const dst = elemNodes[eOff + a] * 3;
        let rOff = keBase + a * 72;

        y[dst] +=
          kePool[rOff] * u0 + kePool[rOff + 1] * u1 + kePool[rOff + 2] * u2 + kePool[rOff + 3] * u3 +
          kePool[rOff + 4] * u4 + kePool[rOff + 5] * u5 + kePool[rOff + 6] * u6 + kePool[rOff + 7] * u7 +
          kePool[rOff + 8] * u8 + kePool[rOff + 9] * u9 + kePool[rOff + 10] * u10 + kePool[rOff + 11] * u11 +
          kePool[rOff + 12] * u12 + kePool[rOff + 13] * u13 + kePool[rOff + 14] * u14 + kePool[rOff + 15] * u15 +
          kePool[rOff + 16] * u16 + kePool[rOff + 17] * u17 + kePool[rOff + 18] * u18 + kePool[rOff + 19] * u19 +
          kePool[rOff + 20] * u20 + kePool[rOff + 21] * u21 + kePool[rOff + 22] * u22 + kePool[rOff + 23] * u23;

        rOff += 24;
        y[dst + 1] +=
          kePool[rOff] * u0 + kePool[rOff + 1] * u1 + kePool[rOff + 2] * u2 + kePool[rOff + 3] * u3 +
          kePool[rOff + 4] * u4 + kePool[rOff + 5] * u5 + kePool[rOff + 6] * u6 + kePool[rOff + 7] * u7 +
          kePool[rOff + 8] * u8 + kePool[rOff + 9] * u9 + kePool[rOff + 10] * u10 + kePool[rOff + 11] * u11 +
          kePool[rOff + 12] * u12 + kePool[rOff + 13] * u13 + kePool[rOff + 14] * u14 + kePool[rOff + 15] * u15 +
          kePool[rOff + 16] * u16 + kePool[rOff + 17] * u17 + kePool[rOff + 18] * u18 + kePool[rOff + 19] * u19 +
          kePool[rOff + 20] * u20 + kePool[rOff + 21] * u21 + kePool[rOff + 22] * u22 + kePool[rOff + 23] * u23;

        rOff += 24;
        y[dst + 2] +=
          kePool[rOff] * u0 + kePool[rOff + 1] * u1 + kePool[rOff + 2] * u2 + kePool[rOff + 3] * u3 +
          kePool[rOff + 4] * u4 + kePool[rOff + 5] * u5 + kePool[rOff + 6] * u6 + kePool[rOff + 7] * u7 +
          kePool[rOff + 8] * u8 + kePool[rOff + 9] * u9 + kePool[rOff + 10] * u10 + kePool[rOff + 11] * u11 +
          kePool[rOff + 12] * u12 + kePool[rOff + 13] * u13 + kePool[rOff + 14] * u14 + kePool[rOff + 15] * u15 +
          kePool[rOff + 16] * u16 + kePool[rOff + 17] * u17 + kePool[rOff + 18] * u18 + kePool[rOff + 19] * u19 +
          kePool[rOff + 20] * u20 + kePool[rOff + 21] * u21 + kePool[rOff + 22] * u22 + kePool[rOff + 23] * u23;
      }
    }
    for (let i = 0; i < fixedDofs.length; i++) {
      y[fixedDofs[i]] = 0;
    }
  };

  const r = new Float64Array(f);
  const z = new Float64Array(dofCount);
  const p = new Float64Array(dofCount);
  const Ap = new Float64Array(dofCount);

  let rzOld = applyPrecond(r, z);
  p.set(z);

  const tolSq = tolRel * tolRel * fNormSq;
  let iterations = 0;
  let converged = false;

  for (let iter = 1; iter <= maxIter; iter++) {
    iterations = iter;
    applyK(p, Ap);

    let pAp = 0;
    for (let i = 0; i < dofCount; i++) {
      pAp += p[i] * Ap[i];
    }
    if (!Number.isFinite(pAp) || pAp <= 1e-30) {
      let remSq = 0;
      for (let i = 0; i < dofCount; i++) remSq += r[i] * r[i];
      converged = remSq <= tolSq;
      break;
    }

    const alpha = rzOld / pAp;
    let rNormSq = 0;
    for (let i = 0; i < dofCount; i++) {
      u[i] += alpha * p[i];
      const ri = r[i] - alpha * Ap[i];
      r[i] = ri;
      rNormSq += ri * ri;
    }

    if (rNormSq <= tolSq) {
      converged = true;
      break;
    }

    const rzNew = applyPrecond(r, z);
    if (!Number.isFinite(rzNew) || rzOld <= 1e-30) {
      break;
    }

    const beta = rzNew / rzOld;
    for (let i = 0; i < dofCount; i++) {
      p[i] = z[i] + beta * p[i];
    }
    rzOld = rzNew;
  }

  for (let i = 0; i < fixedDofs.length; i++) {
    u[fixedDofs[i]] = 0;
  }
  for (let i = 0; i < dofCount; i++) {
    if (!Number.isFinite(u[i])) u[i] = 0;
  }

  return { u, iterations, converged };
}

/**
 * Builds minimal sliding-normal thermal roller Dirichlet DOF constraints for
 * thermoelastic solves: blocks face-normal expansion on every fixed face (so opposing
 * fixed faces like `left` + `right` develop exact `-E * alpha * dT` compressive stress)
 * while removing only the 3 remaining rigid-body modes without introducing spurious
 * transverse weld-pinch stress on statically determinate single-support heated bars.
 */
function buildThermalFixedDofMask(
  fixedFaces: FemFaceId[],
  faceNodesMap: Record<FemFaceId, number[]>,
  nodeCoords: Float64Array,
  nodeGridCoords: Int32Array,
  nodeCount: number,
): Uint8Array {
  const mask = new Uint8Array(nodeCount * 3);
  let hasX = false;
  let hasY = false;
  let hasZ = false;

  for (let i = 0; i < fixedFaces.length; i++) {
    const face = fixedFaces[i];
    const nodes = faceNodesMap[face];
    const axis = face === 'left' || face === 'right' ? 0 : face === 'front' || face === 'back' ? 1 : 2;
    if (axis === 0) hasX = true;
    else if (axis === 1) hasY = true;
    else hasZ = true;

    for (let k = 0; k < nodes.length; k++) {
      mask[nodes[k] * 3 + axis] = 1;
    }
  }

  const primaryNodes = faceNodesMap[fixedFaces[0]] ?? [];
  if (primaryNodes.length === 0) return mask;

  // Find centroid node on primary fixed face
  let cx = 0, cy = 0, cz = 0;
  for (let k = 0; k < primaryNodes.length; k++) {
    const o = primaryNodes[k] * 3;
    cx += nodeCoords[o];
    cy += nodeCoords[o + 1];
    cz += nodeCoords[o + 2];
  }
  cx /= primaryNodes.length;
  cy /= primaryNodes.length;
  cz /= primaryNodes.length;

  let centerNode = primaryNodes[0];
  let bestCenterDistSq = Infinity;
  for (let k = 0; k < primaryNodes.length; k++) {
    const n = primaryNodes[k];
    const o = n * 3;
    const dSq =
      (nodeCoords[o] - cx) * (nodeCoords[o] - cx) +
      (nodeCoords[o + 1] - cy) * (nodeCoords[o + 1] - cy) +
      (nodeCoords[o + 2] - cz) * (nodeCoords[o + 2] - cz);
    if (dSq < bestCenterDistSq) {
      bestCenterDistSq = dSq;
      centerNode = n;
    }
  }

  const constrainedCount = (hasX ? 1 : 0) + (hasY ? 1 : 0) + (hasZ ? 1 : 0);
  if (constrainedCount === 3) {
    return mask;
  }

  if (constrainedCount === 2) {
    // Only 1 translational rigid-body mode remains along the unconstrained axis
    const freeAxis = !hasX ? 0 : !hasY ? 1 : 2;
    mask[centerNode * 3 + freeAxis] = 1;
    return mask;
  }

  // constrainedCount === 1: 2 in-plane translations + 1 in-plane rotation remain free.
  // Pin centerNode on both tangential axes (a1, a2) and pick a second node sharing
  // centerNode's grid coordinate along a2 (zero free thermal delta along a2!) to lock rotation.
  const freeA1 = hasX ? 1 : 0;
  const freeA2 = hasZ ? 1 : 2;
  mask[centerNode * 3 + freeA1] = 1;
  mask[centerNode * 3 + freeA2] = 1;

  const cGridA2 = nodeGridCoords[centerNode * 3 + freeA2];
  const cCoordA1 = nodeCoords[centerNode * 3 + freeA1];
  const cCoordA2 = nodeCoords[centerNode * 3 + freeA2];

  let rotNode = -1;
  let bestSameLineSpan = -1;
  for (let k = 0; k < primaryNodes.length; k++) {
    const n = primaryNodes[k];
    if (n === centerNode) continue;
    if (nodeGridCoords[n * 3 + freeA2] === cGridA2) {
      const span = Math.abs(nodeCoords[n * 3 + freeA1] - cCoordA1);
      if (span > bestSameLineSpan) {
        bestSameLineSpan = span;
        rotNode = n;
      }
    }
  }

  if (rotNode >= 0 && bestSameLineSpan > 1e-6) {
    mask[rotNode * 3 + freeA2] = 1;
    return mask;
  }

  // Fallback: pick node sharing centerNode's grid coordinate along a1 and lock a1
  const cGridA1 = nodeGridCoords[centerNode * 3 + freeA1];
  let rotNodeAlt = -1;
  let bestAltSpan = -1;
  for (let k = 0; k < primaryNodes.length; k++) {
    const n = primaryNodes[k];
    if (n === centerNode) continue;
    if (nodeGridCoords[n * 3 + freeA1] === cGridA1) {
      const span = Math.abs(nodeCoords[n * 3 + freeA2] - cCoordA2);
      if (span > bestAltSpan) {
        bestAltSpan = span;
        rotNodeAlt = n;
      }
    }
  }
  if (rotNodeAlt >= 0 && bestAltSpan > 1e-6) {
    mask[rotNodeAlt * 3 + freeA1] = 1;
    return mask;
  }

  // Final fallback for irregular single-row boundary: farthest node in a1
  let fallbackNode = -1;
  let maxSpan = 0;
  for (let k = 0; k < primaryNodes.length; k++) {
    const n = primaryNodes[k];
    if (n === centerNode) continue;
    const span = Math.abs(nodeCoords[n * 3 + freeA1] - cCoordA1);
    if (span > maxSpan) {
      maxSpan = span;
      fallbackNode = n;
    }
  }
  if (fallbackNode >= 0) {
    mask[fallbackNode * 3 + freeA2] = 1;
  }

  return mask;
}

interface CachedFemTopology {
  mesh: HexMeshData;
  cellToActiveElem: Int32Array;
  elemIsConforming: Uint8Array;
  conformingElemCount: number;
  elemSolidFrac: Float64Array | null;
  faceNodesMap: Record<FemFaceId, number[]>;
  faceSelectionCache: Map<FemFaceId, FaceSelection>;
}

interface CachedFemStiffness {
  kePool: Float64Array;
  elemKeOffset: Int32Array;
  elemVolume: Float64Array;
  blockK: Float64Array;
}

const FEM_CACHE_LIMIT = 32;
const _femTopoCache = new Map<string, CachedFemTopology>();
const _femStiffCache = new Map<string, CachedFemStiffness>();

function lruGet<V>(map: Map<string, V>, key: string): V | undefined {
  const val = map.get(key);
  if (val !== undefined) {
    map.delete(key);
    map.set(key, val);
  }
  return val;
}

function lruSet<V>(map: Map<string, V>, key: string, val: V, limit: number): void {
  map.set(key, val);
  if (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function getOrBuildFemTopology(
  part: TessellatedPart,
  partKey: string,
  density: FemMeshDensity | undefined,
  resolution: number | undefined,
  conforming: boolean,
): { topoKey: string; topo: CachedFemTopology } {
  const resolvedRes = clamp(
    Math.round(resolution ?? DENSITY_TO_RES[density ?? 'medium']),
    4,
    24,
  );
  const topoKey = `${partKey}|${resolvedRes}|${conforming ? 1 : 0}`;
  const cached = lruGet(_femTopoCache, topoKey);
  if (cached) {
    const reqDensity = density ?? inferDensityFromRes(resolvedRes);
    if (cached.mesh.quality.density !== reqDensity) {
      return {
        topoKey,
        topo: {
          ...cached,
          mesh: { ...cached.mesh, quality: { ...cached.mesh.quality, density: reqDensity } },
        },
      };
    }
    return { topoKey, topo: cached };
  }

  const mesh = buildConformingHexMesh(part, { density, resolution, conforming });
  const elemCount = mesh.quality.elementCount;
  const nodeCount = mesh.quality.nodeCount;

  if (elemCount === 0 || nodeCount === 0) {
    const emptyTopo: CachedFemTopology = {
      mesh,
      cellToActiveElem: new Int32Array(0),
      elemIsConforming: new Uint8Array(0),
      conformingElemCount: 0,
      elemSolidFrac: null,
      faceNodesMap: { left: [], right: [], front: [], back: [], bottom: [], top: [] },
      faceSelectionCache: new Map(),
    };
    return { topoKey, topo: emptyTopo };
  }

  const { nx, ny, nz, hx, hy, hz, origin, elemNodes, elemGridCoords, nodeCoords, nodeGridCoords } = mesh;
  const minX = origin[0];
  const minY = origin[1];
  const minZ = origin[2];
  const strideZ = nx * ny;

  // Rebuild fast cell -> active element lookup for neighbor & interpolation queries
  const cellToActiveElem = new Int32Array(nx * ny * nz).fill(-1);
  for (let e = 0; e < elemCount; e++) {
    const ec = e * 3;
    cellToActiveElem[elemGridCoords[ec + 2] * strideZ + elemGridCoords[ec + 1] * nx + elemGridCoords[ec]] = e;
  }

  // 1. Classify regular vs conforming elements (only boundary elements whose nodes shifted need custom Ke)
  const nodeMoved = new Uint8Array(nodeCount);
  for (let n = 0; n < nodeCount; n++) {
    const o = n * 3;
    const rx = minX + nodeGridCoords[o] * hx;
    const ry = minY + nodeGridCoords[o + 1] * hy;
    const rz = minZ + nodeGridCoords[o + 2] * hz;
    if (
      Math.abs(nodeCoords[o] - rx) > 1e-9 ||
      Math.abs(nodeCoords[o + 1] - ry) > 1e-9 ||
      Math.abs(nodeCoords[o + 2] - rz) > 1e-9
    ) {
      nodeMoved[n] = 1;
    }
  }

  const elemIsConforming = new Uint8Array(elemCount);
  let conformingElemCount = 0;
  for (let e = 0; e < elemCount; e++) {
    const eOff = e * 8;
    for (let a = 0; a < 8; a++) {
      if (nodeMoved[elemNodes[eOff + a]]) {
        elemIsConforming[e] = 1;
        conformingElemCount++;
        break;
      }
    }
  }

  // 1b. Finite Cell Method (FCM) cut-cell solid-fraction integration for curved/hollow boundaries
  //     Reuses the exact unified TriangleBvh built in femMesher (zero extra BVH build!).
  const regularVol = hx * hy * hz;
  const massProps = computeMeshMassProperties(part);
  const hasValidBrepVol = !massProps.usedFallback && massProps.volumeMm3 > 1e-6;
  const approxHexVol = elemCount * regularVol;
  const needsFcm =
    hasValidBrepVol &&
    (conformingElemCount > 0 ||
      Math.abs(approxHexVol - massProps.volumeMm3) / massProps.volumeMm3 > 0.03);

  let elemSolidFrac: Float64Array | null = null;
  if (needsFcm) {
    const bvh = getOrBuildTriangleBvh(part);
    if (bvh.triCount > 0) {
      const rawFrac = new Float64Array(elemCount);
      const isBoundaryNode = mesh.isBoundaryNode;
      const ex = new Float64Array(8);
      const ey = new Float64Array(8);
      const ez = new Float64Array(8);
      let estSolidVol = 0;
      let hasPartialCut = false;

      for (let e = 0; e < elemCount; e++) {
        const eOff = e * 8;
        let isBnd = false;
        for (let a = 0; a < 8; a++) {
          if (isBoundaryNode[elemNodes[eOff + a]]) {
            isBnd = true;
            break;
          }
        }
        if (!isBnd) {
          rawFrac[e] = 1.0;
          estSolidVol += regularVol;
          continue;
        }

        for (let a = 0; a < 8; a++) {
          const o = elemNodes[eOff + a] * 3;
          ex[a] = nodeCoords[o];
          ey[a] = nodeCoords[o + 1];
          ez[a] = nodeCoords[o + 2];
        }

        let inside = 0;
        for (let p = 0; p < 27; p++) {
          const pOff = p * 8;
          const px =
            FCM_SUB_N[pOff] * ex[0] + FCM_SUB_N[pOff + 1] * ex[1] + FCM_SUB_N[pOff + 2] * ex[2] + FCM_SUB_N[pOff + 3] * ex[3] +
            FCM_SUB_N[pOff + 4] * ex[4] + FCM_SUB_N[pOff + 5] * ex[5] + FCM_SUB_N[pOff + 6] * ex[6] + FCM_SUB_N[pOff + 7] * ex[7];
          const py =
            FCM_SUB_N[pOff] * ey[0] + FCM_SUB_N[pOff + 1] * ey[1] + FCM_SUB_N[pOff + 2] * ey[2] + FCM_SUB_N[pOff + 3] * ey[3] +
            FCM_SUB_N[pOff + 4] * ey[4] + FCM_SUB_N[pOff + 5] * ey[5] + FCM_SUB_N[pOff + 6] * ey[6] + FCM_SUB_N[pOff + 7] * ey[7];
          const pz =
            FCM_SUB_N[pOff] * ez[0] + FCM_SUB_N[pOff + 1] * ez[1] + FCM_SUB_N[pOff + 2] * ez[2] + FCM_SUB_N[pOff + 3] * ez[3] +
            FCM_SUB_N[pOff + 4] * ez[4] + FCM_SUB_N[pOff + 5] * ez[5] + FCM_SUB_N[pOff + 6] * ez[6] + FCM_SUB_N[pOff + 7] * ez[7];
          if (bvh.isPointInside(px, py, pz)) inside++;
        }

        const frac = inside / 27;
        rawFrac[e] = frac;
        estSolidVol += frac * regularVol;
        if (frac < 1.0 - 1e-6) hasPartialCut = true;
      }

      if (hasPartialCut && estSolidVol >= 0.25 * massProps.volumeMm3) {
        elemSolidFrac = new Float64Array(elemCount);
        for (let e = 0; e < elemCount; e++) {
          elemSolidFrac[e] = rawFrac[e] < FCM_MIN_SOLID_FRAC ? FCM_MIN_SOLID_FRAC : rawFrac[e];
        }
      }
    }
  }

  // 4. Identify bounding face node sets
  let minNodeIx = nx + 1, maxNodeIx = -1;
  let minNodeIy = ny + 1, maxNodeIy = -1;
  let minNodeIz = nz + 1, maxNodeIz = -1;

  for (let n = 0; n < nodeCount; n++) {
    const o = n * 3;
    const ix = nodeGridCoords[o];
    const iy = nodeGridCoords[o + 1];
    const iz = nodeGridCoords[o + 2];
    if (ix < minNodeIx) minNodeIx = ix;
    if (ix > maxNodeIx) maxNodeIx = ix;
    if (iy < minNodeIy) minNodeIy = iy;
    if (iy > maxNodeIy) maxNodeIy = iy;
    if (iz < minNodeIz) minNodeIz = iz;
    if (iz > maxNodeIz) maxNodeIz = iz;
  }

  const faceNodesMap: Record<FemFaceId, number[]> = {
    left: [],
    right: [],
    front: [],
    back: [],
    bottom: [],
    top: [],
  };

  for (let n = 0; n < nodeCount; n++) {
    const o = n * 3;
    const ix = nodeGridCoords[o];
    const iy = nodeGridCoords[o + 1];
    const iz = nodeGridCoords[o + 2];
    if (ix === minNodeIx) faceNodesMap.left.push(n);
    if (ix === maxNodeIx) faceNodesMap.right.push(n);
    if (iy === minNodeIy) faceNodesMap.front.push(n);
    if (iy === maxNodeIy) faceNodesMap.back.push(n);
    if (iz === minNodeIz) faceNodesMap.bottom.push(n);
    if (iz === maxNodeIz) faceNodesMap.top.push(n);
  }

  const topo: CachedFemTopology = {
    mesh,
    cellToActiveElem,
    elemIsConforming,
    conformingElemCount,
    elemSolidFrac,
    faceNodesMap,
    faceSelectionCache: new Map(),
  };
  lruSet(_femTopoCache, topoKey, topo, FEM_CACHE_LIMIT);
  return { topoKey, topo };
}

function getOrBuildFemStiffness(
  topoKey: string,
  topo: CachedFemTopology,
  youngsModulusMPa: number,
  poissonRatio: number,
  l2m: number,
  lam: number,
  mu: number,
): CachedFemStiffness {
  const stiffKey = `${topoKey}|${youngsModulusMPa}|${poissonRatio}`;
  const cached = lruGet(_femStiffCache, stiffKey);
  if (cached) return cached;

  const { mesh, elemIsConforming, conformingElemCount, elemSolidFrac } = topo;
  const { hx, hy, hz, elemNodes, nodeCoords } = mesh;
  const elemCount = mesh.quality.elementCount;
  const nodeCount = mesh.quality.nodeCount;
  const regularVol = hx * hy * hz;

  let customKeCount = conformingElemCount;
  if (elemSolidFrac) {
    for (let e = 0; e < elemCount; e++) {
      if (!elemIsConforming[e] && elemSolidFrac[e] < 1.0 - 1e-9) {
        customKeCount++;
      }
    }
  }

  const kePool = new Float64Array((1 + customKeCount) * 576);
  const elemKeOffset = new Int32Array(elemCount);
  const elemVolume = new Float64Array(elemCount);

  buildRegularH8Ke(kePool, hx, hy, hz, l2m, lam, mu);

  const gradX = new Float64Array(8);
  const gradY = new Float64Array(8);
  const gradZ = new Float64Array(8);

  let nextSlot = 1;
  for (let e = 0; e < elemCount; e++) {
    const sf = elemSolidFrac ? elemSolidFrac[e] : 1.0;
    if (elemIsConforming[e]) {
      const baseOff = nextSlot * 576;
      nextSlot++;
      elemKeOffset[e] = baseOff;
      const vol = buildConformingH8Element(
        e,
        elemNodes,
        nodeCoords,
        kePool,
        baseOff,
        l2m,
        lam,
        mu,
        0,
        null,
        gradX,
        gradY,
        gradZ,
        sf,
      );
      elemVolume[e] = vol > 1e-18 ? vol : regularVol * sf;
    } else if (sf < 1.0 - 1e-9) {
      const baseOff = nextSlot * 576;
      nextSlot++;
      elemKeOffset[e] = baseOff;
      for (let k = 0; k < 576; k++) {
        kePool[baseOff + k] = kePool[k] * sf;
      }
      elemVolume[e] = regularVol * sf;
    } else {
      elemKeOffset[e] = 0;
      elemVolume[e] = regularVol;
    }
  }

  // Assemble global 3x3 nodal diagonal stiffness blocks ONCE (cached alongside Ke pool)
  const blockK = new Float64Array(nodeCount * 6);
  const regBlocks = new Float64Array(8 * 6);
  for (let a = 0; a < 8; a++) {
    const r0 = a * 3;
    const bOff = a * 6;
    regBlocks[bOff] = kePool[r0 * 24 + r0];
    regBlocks[bOff + 1] = kePool[r0 * 24 + r0 + 1];
    regBlocks[bOff + 2] = kePool[r0 * 24 + r0 + 2];
    regBlocks[bOff + 3] = kePool[(r0 + 1) * 24 + r0 + 1];
    regBlocks[bOff + 4] = kePool[(r0 + 1) * 24 + r0 + 2];
    regBlocks[bOff + 5] = kePool[(r0 + 2) * 24 + r0 + 2];
  }

  for (let e = 0; e < elemCount; e++) {
    const eOff = e * 8;
    const keBase = elemKeOffset[e];
    if (keBase === 0) {
      for (let a = 0; a < 8; a++) {
        const nbOff = elemNodes[eOff + a] * 6;
        const kbOff = a * 6;
        blockK[nbOff] += regBlocks[kbOff];
        blockK[nbOff + 1] += regBlocks[kbOff + 1];
        blockK[nbOff + 2] += regBlocks[kbOff + 2];
        blockK[nbOff + 3] += regBlocks[kbOff + 3];
        blockK[nbOff + 4] += regBlocks[kbOff + 4];
        blockK[nbOff + 5] += regBlocks[kbOff + 5];
      }
    } else {
      for (let a = 0; a < 8; a++) {
        const nbOff = elemNodes[eOff + a] * 6;
        const r0 = a * 3;
        blockK[nbOff] += kePool[keBase + r0 * 24 + r0];
        blockK[nbOff + 1] += kePool[keBase + r0 * 24 + r0 + 1];
        blockK[nbOff + 2] += kePool[keBase + r0 * 24 + r0 + 2];
        blockK[nbOff + 3] += kePool[keBase + (r0 + 1) * 24 + r0 + 1];
        blockK[nbOff + 4] += kePool[keBase + (r0 + 1) * 24 + r0 + 2];
        blockK[nbOff + 5] += kePool[keBase + (r0 + 2) * 24 + r0 + 2];
      }
    }
  }

  const stiff: CachedFemStiffness = { kePool, elemKeOffset, elemVolume, blockK };
  lruSet(_femStiffCache, stiffKey, stiff, FEM_CACHE_LIMIT);
  return stiff;
}

function assembleThermalLoadVector(
  topo: CachedFemTopology,
  sigmaTh: number,
): Float64Array {
  const { mesh, elemIsConforming, elemSolidFrac } = topo;
  const { hx, hy, hz, elemNodes, nodeCoords } = mesh;
  const elemCount = mesh.quality.elementCount;
  const dofCount = mesh.quality.nodeCount * 3;
  const fThermal = new Float64Array(dofCount);

  const fThRegX = 0.25 * hy * hz * sigmaTh;
  const fThRegY = 0.25 * hx * hz * sigmaTh;
  const fThRegZ = 0.25 * hx * hy * sigmaTh;

  const ex = new Float64Array(8);
  const ey = new Float64Array(8);
  const ez = new Float64Array(8);

  for (let e = 0; e < elemCount; e++) {
    const sf = elemSolidFrac ? elemSolidFrac[e] : 1.0;
    const eOff = e * 8;
    if (!elemIsConforming[e]) {
      const fx = fThRegX * sf;
      const fy = fThRegY * sf;
      const fz = fThRegZ * sf;
      for (let a = 0; a < 8; a++) {
        const d = elemNodes[eOff + a] * 3;
        fThermal[d] += H8_XI[a] * fx;
        fThermal[d + 1] += H8_ETA[a] * fy;
        fThermal[d + 2] += H8_ZETA[a] * fz;
      }
      continue;
    }

    for (let a = 0; a < 8; a++) {
      const o = elemNodes[eOff + a] * 3;
      ex[a] = nodeCoords[o];
      ey[a] = nodeCoords[o + 1];
      ez[a] = nodeCoords[o + 2];
    }

    for (let gp = 0; gp < 8; gp++) {
      const g = gp * 24;
      let j00 = 0, j01 = 0, j02 = 0;
      let j10 = 0, j11 = 0, j12 = 0;
      let j20 = 0, j21 = 0, j22 = 0;

      for (let a = 0; a < 8; a++) {
        const o = g + a * 3;
        const dXi = GAUSS_DN_NAT[o];
        const dEta = GAUSS_DN_NAT[o + 1];
        const dZeta = GAUSS_DN_NAT[o + 2];
        const xa = ex[a], ya = ey[a], za = ez[a];
        j00 += dXi * xa; j01 += dXi * ya; j02 += dXi * za;
        j10 += dEta * xa; j11 += dEta * ya; j12 += dEta * za;
        j20 += dZeta * xa; j21 += dZeta * ya; j22 += dZeta * za;
      }

      const c00 = j11 * j22 - j12 * j21;
      const c01 = j12 * j20 - j10 * j22;
      const c02 = j10 * j21 - j11 * j20;
      const c10 = j02 * j21 - j01 * j22;
      const c11 = j00 * j22 - j02 * j20;
      const c12 = j01 * j20 - j00 * j21;
      const c20 = j01 * j12 - j02 * j11;
      const c21 = j02 * j10 - j00 * j12;
      const c22 = j00 * j11 - j01 * j10;

      const detJ = j00 * c00 + j01 * c01 + j02 * c02;
      if (detJ <= 1e-18) continue;

      const invDet = 1 / detJ;
      const i00 = c00 * invDet, i01 = c10 * invDet, i02 = c20 * invDet;
      const i10 = c01 * invDet, i11 = c11 * invDet, i12 = c21 * invDet;
      const i20 = c02 * invDet, i21 = c12 * invDet, i22 = c22 * invDet;
      const w = sigmaTh * detJ * sf;

      for (let a = 0; a < 8; a++) {
        const o = g + a * 3;
        const dXi = GAUSS_DN_NAT[o];
        const dEta = GAUSS_DN_NAT[o + 1];
        const dZeta = GAUSS_DN_NAT[o + 2];
        const d = elemNodes[eOff + a] * 3;
        fThermal[d] += (i00 * dXi + i01 * dEta + i02 * dZeta) * w;
        fThermal[d + 1] += (i10 * dXi + i11 * dEta + i12 * dZeta) * w;
        fThermal[d + 2] += (i20 * dXi + i21 * dEta + i22 * dZeta) * w;
      }
    }
  }

  return fThermal;
}

interface PartFemComputation {
  summary: PartFemSummary;
  vertexStresses: Float32Array;
  vertexDisplacements: Float32Array;
  mesh: HexMeshData;
  appliedLoadNewtons: number;
  solidVolumeMm3: number;
}

function solveSinglePartFem(
  part: TessellatedPart,
  fixedFaces: FemFaceId[],
  activeLoads: FemLoadItem[],
  isLegacySingleLoad: boolean,
  partMat: MaterialSpec,
  density: FemMeshDensity | undefined,
  resolution: number | undefined,
  conforming: boolean,
): PartFemComputation {
  const pos = part.positions;
  const idx = part.indices;
  const posLen = pos ? pos.length : 0;
  const vertCount = Math.floor(posLen / 3);
  const vertexStresses = new Float32Array(vertCount);
  const vertexDisplacements = new Float32Array(posLen);

  const partKey = computePartGeometryFingerprint(part, false);
  const { topoKey, topo } = getOrBuildFemTopology(
    part,
    partKey,
    density,
    resolution,
    conforming,
  );
  const mesh = topo.mesh;
  const elemCount = mesh.quality.elementCount;
  const nodeCount = mesh.quality.nodeCount;

  if (vertCount === 0 || !idx || idx.length < 3 || elemCount === 0 || nodeCount === 0) {
    return {
      summary: {
        partName: part.name,
        elementCount: 0,
        nodeCount: 0,
        iterations: 0,
        converged: true,
        peakStressMPa: 0,
        meanStressMPa: 0,
        maxDeflectionMm: 0,
        minSafetyFactor: 999,
        verdict: 'safe',
      },
      vertexStresses,
      vertexDisplacements,
      mesh,
      appliedLoadNewtons: 0,
      solidVolumeMm3: 0,
    };
  }

  const { nx, ny, nz, hx, hy, hz, origin, elemNodes, elemGridCoords, nodeCoords, nodeGridCoords } = mesh;
  const minX = origin[0];
  const minY = origin[1];
  const minZ = origin[2];
  const strideZ = nx * ny;
  const dofCount = nodeCount * 3;
  const { cellToActiveElem, elemIsConforming, elemSolidFrac, faceNodesMap, faceSelectionCache } = topo;

  // 2. Material constitutive properties & thermal expansion coefficient
  const youngsModulusMPa = partMat.youngsModulusGPa * 1000;
  const { l2m, lam, mu } = computeLameParams(youngsModulusMPa, partMat.poissonRatio);

  let totalDeltaTempC = 0;
  for (let i = 0; i < activeLoads.length; i++) {
    const l = activeLoads[i];
    if (l.kind === 'thermal' && Number.isFinite(l.deltaTempC)) {
      totalDeltaTempC += l.deltaTempC;
    }
  }
  const hasThermal = Math.abs(totalDeltaTempC) > 1e-9;
  const alpha = (MATERIAL_CTE_PPM_PER_C[partMat.id] ?? 23.1) * 1e-6;
  const epsTh = alpha * totalDeltaTempC;
  const sigmaTh = (3 * lam + 2 * mu) * epsTh;

  // 3. Retrieve cached stiffness pool, volumes & 3x3 block-Jacobi preconditioner blocks
  const { kePool, elemKeOffset, elemVolume, blockK } = getOrBuildFemStiffness(
    topoKey,
    topo,
    youngsModulusMPa,
    partMat.poissonRatio,
    l2m,
    lam,
    mu,
  );
  const fThermal = hasThermal ? assembleThermalLoadVector(topo, sigmaTh) : null;
  const gradX = new Float64Array(8);
  const gradY = new Float64Array(8);
  const gradZ = new Float64Array(8);

  const getFaceSelection = (face: FemFaceId): FaceSelection => {
    const cached = faceSelectionCache.get(face);
    if (cached) return cached;

    const nodes = faceNodesMap[face];
    const inFace = new Uint8Array(nodeCount);
    for (let i = 0; i < nodes.length; i++) inFace[nodes[i]] = 1;

    const localQuad = FACE_LOCAL_QUADS[face];
    const delta = FACE_NEIGHBOR_DELTA[face];
    const nodeArea = new Float64Array(nodeCount);
    let totalArea = 0;

    for (let e = 0; e < elemCount; e++) {
      const ec = e * 3;
      const nix = elemGridCoords[ec] + delta[0];
      const niy = elemGridCoords[ec + 1] + delta[1];
      const niz = elemGridCoords[ec + 2] + delta[2];
      const exposed =
        nix < 0 || nix >= nx ||
        niy < 0 || niy >= ny ||
        niz < 0 || niz >= nz ||
        cellToActiveElem[niz * strideZ + niy * nx + nix] < 0;
      if (!exposed) continue;

      const eOff = e * 8;
      const n0 = elemNodes[eOff + localQuad[0]];
      const n1 = elemNodes[eOff + localQuad[1]];
      const n2 = elemNodes[eOff + localQuad[2]];
      const n3 = elemNodes[eOff + localQuad[3]];
      if (inFace[n0] && inFace[n1] && inFace[n2] && inFace[n3]) {
        const area =
          quadAreaFromCoords(n0, n1, n2, n3, nodeCoords) *
          (elemSolidFrac ? elemSolidFrac[e] : 1.0);
        const quarter = 0.25 * area;
        nodeArea[n0] += quarter;
        nodeArea[n1] += quarter;
        nodeArea[n2] += quarter;
        nodeArea[n3] += quarter;
        totalArea += area;
      }
    }

    const sel: FaceSelection = { nodes, nodeArea, totalArea };
    faceSelectionCache.set(face, sel);
    return sel;
  };

  // 5. Full fixed-support Dirichlet DOF mask for mechanical loads (supports any combination of 6 faces)
  const fixedNode = new Uint8Array(nodeCount);
  const mechFixedMask = new Uint8Array(dofCount);
  for (let i = 0; i < fixedFaces.length; i++) {
    const fNodes = faceNodesMap[fixedFaces[i]];
    for (let k = 0; k < fNodes.length; k++) {
      const n = fNodes[k];
      fixedNode[n] = 1;
      const d = n * 3;
      mechFixedMask[d] = 1;
      mechFixedMask[d + 1] = 1;
      mechFixedMask[d + 2] = 1;
    }
  }

  // 6. Superpose all mechanical loads (force, pressure, torque, bearing, gravity) onto fMech
  const fMech = new Float64Array(dofCount);
  let appliedLoadNewtons = 0;

  for (let lIdx = 0; lIdx < activeLoads.length; lIdx++) {
    const load = activeLoads[lIdx];

    if (load.kind === 'force') {
      const mag = Number.isFinite(load.magnitudeN) ? load.magnitudeN : 0;
      if (Math.abs(mag) <= 1e-12) continue;

      let dir: readonly [number, number, number];
      if (load.direction === 'normal-out') {
        dir = FACE_OUTWARD_NORMALS[load.face];
      } else if (load.direction === 'normal-in') {
        const out = FACE_OUTWARD_NORMALS[load.face];
        dir = [-out[0], -out[1], -out[2]];
      } else {
        dir = LOAD_VECTORS[load.direction] ?? LOAD_VECTORS['-Z'];
      }

      const sel = getFaceSelection(load.face);
      let targetNodes = sel.nodes;

      // Legacy fallback: if target face collided with fixed support, pick farthest free layer
      if (isLegacySingleLoad && targetNodes.every((n) => fixedNode[n])) {
        const refFace = fixedFaces[0];
        const axis = refFace === 'left' || refFace === 'right' ? 0 : refFace === 'front' || refFace === 'back' ? 1 : 2;
        const pickMin = refFace === 'right' || refFace === 'back' || refFace === 'top';
        let extreme = pickMin ? Infinity : -Infinity;
        for (let n = 0; n < nodeCount; n++) {
          if (fixedNode[n]) continue;
          const c = nodeGridCoords[n * 3 + axis];
          if (pickMin ? c < extreme : c > extreme) extreme = c;
        }
        const fallbackNodes: number[] = [];
        for (let n = 0; n < nodeCount; n++) {
          if (!fixedNode[n] && nodeGridCoords[n * 3 + axis] === extreme) {
            fallbackNodes.push(n);
          }
        }
        targetNodes = fallbackNodes;
      }

      if (targetNodes.length === 0) continue;
      appliedLoadNewtons += Math.abs(mag);

      if (targetNodes === sel.nodes && sel.totalArea > 1e-12) {
        const scale = mag / sel.totalArea;
        const fx = scale * dir[0];
        const fy = scale * dir[1];
        const fz = scale * dir[2];
        for (let i = 0; i < targetNodes.length; i++) {
          const n = targetNodes[i];
          const w = sel.nodeArea[n];
          if (w <= 0) continue;
          const d = n * 3;
          fMech[d] += fx * w;
          fMech[d + 1] += fy * w;
          fMech[d + 2] += fz * w;
        }
      } else {
        const perNode = mag / targetNodes.length;
        const fx = perNode * dir[0];
        const fy = perNode * dir[1];
        const fz = perNode * dir[2];
        for (let i = 0; i < targetNodes.length; i++) {
          const d = targetNodes[i] * 3;
          fMech[d] += fx;
          fMech[d + 1] += fy;
          fMech[d + 2] += fz;
        }
      }
    } else if (load.kind === 'pressure') {
      const pMPa = Number.isFinite(load.pressureMPa) ? load.pressureMPa : 0;
      if (Math.abs(pMPa) <= 1e-12) continue;

      const sel = getFaceSelection(load.face);
      if (sel.nodes.length === 0) continue;

      const out = FACE_OUTWARD_NORMALS[load.face];
      const inX = -out[0];
      const inY = -out[1];
      const inZ = -out[2];

      if (sel.totalArea > 1e-12) {
        appliedLoadNewtons += Math.abs(pMPa * sel.totalArea);
        for (let i = 0; i < sel.nodes.length; i++) {
          const n = sel.nodes[i];
          const aTrib = sel.nodeArea[n];
          if (aTrib <= 0) continue;
          const fMag = pMPa * aTrib;
          const d = n * 3;
          fMech[d] += fMag * inX;
          fMech[d + 1] += fMag * inY;
          fMech[d + 2] += fMag * inZ;
        }
      } else {
        const patchArea =
          load.face === 'left' || load.face === 'right'
            ? hy * hz
            : load.face === 'front' || load.face === 'back'
              ? hx * hz
              : hx * hy;
        const totalF = pMPa * patchArea * sel.nodes.length;
        appliedLoadNewtons += Math.abs(totalF);
        const perNode = totalF / sel.nodes.length;
        for (let i = 0; i < sel.nodes.length; i++) {
          const d = sel.nodes[i] * 3;
          fMech[d] += perNode * inX;
          fMech[d + 1] += perNode * inY;
          fMech[d + 2] += perNode * inZ;
        }
      }
    } else if (load.kind === 'torque') {
      const torqueNm = Number.isFinite(load.torqueNm) ? load.torqueNm : 0;
      if (Math.abs(torqueNm) <= 1e-12) continue;

      const sel = getFaceSelection(load.face);
      const nodes = sel.nodes;
      if (nodes.length < 2) continue;

      const tNmm = torqueNm * 1000;
      const axisHat = AXIS_VECTORS[load.axis] ?? AXIS_VECTORS.Z;
      const ax = axisHat[0];
      const ay = axisHat[1];
      const az = axisHat[2];

      let cx = 0, cy = 0, cz = 0;
      const useAreaWeights = sel.totalArea > 1e-12;
      if (useAreaWeights) {
        let areaSum = 0;
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          const w = sel.nodeArea[n];
          if (w <= 0) continue;
          const o = n * 3;
          cx += nodeCoords[o] * w;
          cy += nodeCoords[o + 1] * w;
          cz += nodeCoords[o + 2] * w;
          areaSum += w;
        }
        if (areaSum > 1e-12) {
          cx /= areaSum;
          cy /= areaSum;
          cz /= areaSum;
        }
      } else {
        for (let i = 0; i < nodes.length; i++) {
          const o = nodes[i] * 3;
          cx += nodeCoords[o];
          cy += nodeCoords[o + 1];
          cz += nodeCoords[o + 2];
        }
        cx /= nodes.length;
        cy /= nodes.length;
        cz /= nodes.length;
      }

      const rxArr = new Float64Array(nodes.length);
      const ryArr = new Float64Array(nodes.length);
      const rzArr = new Float64Array(nodes.length);
      const wArr = new Float64Array(nodes.length);
      let polarSum = 0;

      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        const o = n * 3;
        const w = useAreaWeights ? sel.nodeArea[n] : 1.0;
        if (w <= 0) continue;
        const dx = nodeCoords[o] - cx;
        const dy = nodeCoords[o + 1] - cy;
        const dz = nodeCoords[o + 2] - cz;
        const proj = dx * ax + dy * ay + dz * az;
        const rx = dx - proj * ax;
        const ry = dy - proj * ay;
        const rz = dz - proj * az;
        rxArr[i] = rx;
        ryArr[i] = ry;
        rzArr[i] = rz;
        wArr[i] = w;
        polarSum += w * (rx * rx + ry * ry + rz * rz);
      }

      if (polarSum <= 1e-12) continue;
      const scale = tNmm / polarSum;
      let sumTangentialN = 0;

      for (let i = 0; i < nodes.length; i++) {
        const w = wArr[i];
        if (w <= 0) continue;
        const rx = rxArr[i];
        const ry = ryArr[i];
        const rz = rzArr[i];
        // Consistent tangential force: F_i = (T_Nmm / polarSum) * A_i * (axisHat x r_i)
        const tx = ay * rz - az * ry;
        const ty = az * rx - ax * rz;
        const tz = ax * ry - ay * rx;
        const s = scale * w;
        const fx = s * tx;
        const fy = s * ty;
        const fz = s * tz;
        const d = nodes[i] * 3;
        fMech[d] += fx;
        fMech[d + 1] += fy;
        fMech[d + 2] += fz;
        sumTangentialN += Math.hypot(fx, fy, fz);
      }
      appliedLoadNewtons += sumTangentialN;
    } else if (load.kind === 'bearing') {
      const mag = Number.isFinite(load.magnitudeN) ? load.magnitudeN : 0;
      if (Math.abs(mag) <= 1e-12) continue;

      const sel = getFaceSelection(load.face);
      const nodes = sel.nodes;
      if (nodes.length === 0) continue;

      const dir = LOAD_VECTORS[load.direction] ?? LOAD_VECTORS['-Z'];
      const dxDir = dir[0];
      const dyDir = dir[1];
      const dzDir = dir[2];

      const useAreaWeights = sel.totalArea > 1e-12;
      let cx = 0, cy = 0, cz = 0;
      if (useAreaWeights) {
        let areaSum = 0;
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          const aTrib = sel.nodeArea[n];
          if (aTrib <= 0) continue;
          const o = n * 3;
          cx += nodeCoords[o] * aTrib;
          cy += nodeCoords[o + 1] * aTrib;
          cz += nodeCoords[o + 2] * aTrib;
          areaSum += aTrib;
        }
        if (areaSum > 1e-12) {
          cx /= areaSum;
          cy /= areaSum;
          cz /= areaSum;
        }
      } else {
        for (let i = 0; i < nodes.length; i++) {
          const o = nodes[i] * 3;
          cx += nodeCoords[o];
          cy += nodeCoords[o + 1];
          cz += nodeCoords[o + 2];
        }
        cx /= nodes.length;
        cy /= nodes.length;
        cz /= nodes.length;
      }

      const weights = new Float64Array(nodes.length);
      let weightSum = 0;
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        const aTrib = useAreaWeights ? sel.nodeArea[n] : 1.0;
        if (aTrib <= 0) continue;
        const o = n * 3;
        const vx = nodeCoords[o] - cx;
        const vy = nodeCoords[o + 1] - cy;
        const vz = nodeCoords[o + 2] - cz;
        const r = Math.hypot(vx, vy, vz);
        if (r > 1e-9) {
          const cosTheta = (vx * dxDir + vy * dyDir + vz * dzDir) / r;
          if (cosTheta > 0) {
            const w = cosTheta * aTrib;
            weights[i] = w;
            weightSum += w;
          }
        }
      }

      appliedLoadNewtons += Math.abs(mag);

      if (weightSum > 1e-12) {
        const invSum = mag / weightSum;
        for (let i = 0; i < nodes.length; i++) {
          const w = weights[i];
          if (w <= 0) continue;
          const fMag = w * invSum;
          const d = nodes[i] * 3;
          fMech[d] += fMag * dxDir;
          fMech[d + 1] += fMag * dyDir;
          fMech[d + 2] += fMag * dzDir;
        }
      } else {
        // Fallback if bearing direction is strictly orthogonal to a flat face
        const perNode = mag / nodes.length;
        for (let i = 0; i < nodes.length; i++) {
          const d = nodes[i] * 3;
          fMech[d] += perNode * dxDir;
          fMech[d + 1] += perNode * dyDir;
          fMech[d + 2] += perNode * dzDir;
        }
      }
    } else if (load.kind === 'gravity') {
      const gMult = Number.isFinite(load.gMultiplier) ? load.gMultiplier : 0;
      if (Math.abs(gMult) <= 1e-12) continue;

      const dir = LOAD_VECTORS[load.direction] ?? LOAD_VECTORS['-Z'];
      const accelFactor = partMat.densityGCm3 * 1e-6 * 9.81 * gMult;
      let totalWeight = 0;

      for (let e = 0; e < elemCount; e++) {
        const weightN = accelFactor * elemVolume[e];
        totalWeight += Math.abs(weightN);
        const perNode = weightN * 0.125;
        const fx = perNode * dir[0];
        const fy = perNode * dir[1];
        const fz = perNode * dir[2];
        const eOff = e * 8;
        for (let a = 0; a < 8; a++) {
          const d = elemNodes[eOff + a] * 3;
          fMech[d] += fx;
          fMech[d + 1] += fy;
          fMech[d + 2] += fz;
        }
      }
      appliedLoadNewtons += totalWeight;
    }
  }

  // 8. Solve linear elasticity system(s) via Block-Jacobi PCG & superpose u = u_mech + u_thermal
  // Condition number of 3D elasticity grows as O(h^-2) ~ O(elemCount^(2/3)), so PCG iteration
  // budget scales UPWARD with sqrt(elemCount) while exiting immediately on relative residual tol.
  const maxIterMech = Math.min(2500, Math.max(800, Math.round(600 + Math.sqrt(elemCount) * 35)));
  const maxIterThermal = Math.min(3000, Math.max(1000, Math.round(800 + Math.sqrt(elemCount) * 45)));

  let hasMechLoad = false;
  for (let i = 0; i < dofCount; i++) {
    if (!mechFixedMask[i] && Math.abs(fMech[i]) > 1e-18) {
      hasMechLoad = true;
      break;
    }
  }

  const u = new Float64Array(dofCount);
  let iterations = 0;
  let converged = true;

  if (hasMechLoad) {
    const resMech = solveBlockJacobiPcg(
      elemCount,
      nodeCount,
      elemNodes,
      kePool,
      elemKeOffset,
      blockK,
      mechFixedMask,
      fMech,
      1e-4,
      maxIterMech,
    );
    u.set(resMech.u);
    iterations += resMech.iterations;
    if (!resMech.converged) converged = false;
  }

  if (hasThermal && fThermal) {
    const thermalFixedMask = buildThermalFixedDofMask(
      fixedFaces,
      faceNodesMap,
      nodeCoords,
      nodeGridCoords,
      nodeCount,
    );
    const resTh = solveBlockJacobiPcg(
      elemCount,
      nodeCount,
      elemNodes,
      kePool,
      elemKeOffset,
      blockK,
      thermalFixedMask,
      fThermal,
      1e-5,
      maxIterThermal,
    );
    for (let i = 0; i < dofCount; i++) {
      u[i] += resTh.u[i];
    }
    iterations += resTh.iterations;
    if (!resTh.converged) converged = false;
  }

  // 9. Superconvergent 2x2x2 Barlow/Gauss-Point -> 8-Corner-Node Stress Extrapolation
  //    (Hinton-Campbell nodal tensor patch recovery with exact thermoelastic subtraction)
  const nodeSxx = new Float64Array(nodeCount);
  const nodeSyy = new Float64Array(nodeCount);
  const nodeSzz = new Float64Array(nodeCount);
  const nodeTxy = new Float64Array(nodeCount);
  const nodeTyz = new Float64Array(nodeCount);
  const nodeTzx = new Float64Array(nodeCount);
  const nodeStressWeight = new Float64Array(nodeCount);
  const nodeHasSolidElem = elemSolidFrac ? new Uint8Array(nodeCount) : null;

  // Precompute 8x8 Gauss-point spatial gradients ONCE for regular (non-distorted) H8 bricks
  const invHalfHx = 2 / hx;
  const invHalfHy = 2 / hy;
  const invHalfHz = 2 / hz;
  const regGaussGradX = new Float64Array(64);
  const regGaussGradY = new Float64Array(64);
  const regGaussGradZ = new Float64Array(64);
  for (let gp = 0; gp < 8; gp++) {
    const gNat = gp * 24;
    const gOut = gp * 8;
    for (let a = 0; a < 8; a++) {
      const o = gNat + a * 3;
      regGaussGradX[gOut + a] = GAUSS_DN_NAT[o] * invHalfHx;
      regGaussGradY[gOut + a] = GAUSS_DN_NAT[o + 1] * invHalfHy;
      regGaussGradZ[gOut + a] = GAUSS_DN_NAT[o + 2] * invHalfHz;
    }
  }

  const elemUx = new Float64Array(8);
  const elemUy = new Float64Array(8);
  const elemUz = new Float64Array(8);
  const elemCx = new Float64Array(8);
  const elemCy = new Float64Array(8);
  const elemCz = new Float64Array(8);
  const gpSxx = new Float64Array(8);
  const gpSyy = new Float64Array(8);
  const gpSzz = new Float64Array(8);
  const gpTxy = new Float64Array(8);
  const gpTyz = new Float64Array(8);
  const gpTzx = new Float64Array(8);

  const twoMu = 2 * mu;
  let vmVolSum = 0;
  let solidVolSum = 0;
  let fallbackVmVolSum = 0;
  let fallbackVolSum = 0;

  for (let e = 0; e < elemCount; e++) {
    const eOff = e * 8;
    for (let a = 0; a < 8; a++) {
      const d = elemNodes[eOff + a] * 3;
      elemUx[a] = u[d];
      elemUy[a] = u[d + 1];
      elemUz[a] = u[d + 2];
    }

    if (!elemIsConforming[e]) {
      for (let gp = 0; gp < 8; gp++) {
        const gOut = gp * 8;
        let ex = 0, ey = 0, ez = 0;
        let gxy = 0, gyz = 0, gzx = 0;
        for (let a = 0; a < 8; a++) {
          const ux = elemUx[a];
          const uy = elemUy[a];
          const uz = elemUz[a];
          const gx = regGaussGradX[gOut + a];
          const gy = regGaussGradY[gOut + a];
          const gz = regGaussGradZ[gOut + a];
          ex += gx * ux;
          ey += gy * uy;
          ez += gz * uz;
          gxy += gy * ux + gx * uy;
          gyz += gz * uy + gy * uz;
          gzx += gx * uz + gz * ux;
        }
        const emx = ex - epsTh;
        const emy = ey - epsTh;
        const emz = ez - epsTh;
        const tr = emx + emy + emz;
        gpSxx[gp] = twoMu * emx + lam * tr;
        gpSyy[gp] = twoMu * emy + lam * tr;
        gpSzz[gp] = twoMu * emz + lam * tr;
        gpTxy[gp] = mu * gxy;
        gpTyz[gp] = mu * gyz;
        gpTzx[gp] = mu * gzx;
      }
    } else {
      for (let a = 0; a < 8; a++) {
        const o = elemNodes[eOff + a] * 3;
        elemCx[a] = nodeCoords[o];
        elemCy[a] = nodeCoords[o + 1];
        elemCz[a] = nodeCoords[o + 2];
      }

      for (let gp = 0; gp < 8; gp++) {
        const gNat = gp * 24;
        let j00 = 0, j01 = 0, j02 = 0;
        let j10 = 0, j11 = 0, j12 = 0;
        let j20 = 0, j21 = 0, j22 = 0;

        for (let a = 0; a < 8; a++) {
          const o = gNat + a * 3;
          const dXi = GAUSS_DN_NAT[o];
          const dEta = GAUSS_DN_NAT[o + 1];
          const dZeta = GAUSS_DN_NAT[o + 2];
          const xa = elemCx[a], ya = elemCy[a], za = elemCz[a];
          j00 += dXi * xa; j01 += dXi * ya; j02 += dXi * za;
          j10 += dEta * xa; j11 += dEta * ya; j12 += dEta * za;
          j20 += dZeta * xa; j21 += dZeta * ya; j22 += dZeta * za;
        }

        const c00 = j11 * j22 - j12 * j21;
        const c01 = j12 * j20 - j10 * j22;
        const c02 = j10 * j21 - j11 * j20;
        const c10 = j02 * j21 - j01 * j22;
        const c11 = j00 * j22 - j02 * j20;
        const c12 = j01 * j20 - j00 * j21;
        const c20 = j01 * j12 - j02 * j11;
        const c21 = j02 * j10 - j00 * j12;
        const c22 = j00 * j11 - j01 * j10;

        const detJ = j00 * c00 + j01 * c01 + j02 * c02;
        if (detJ > 1e-12) {
          const invDet = 1 / detJ;
          const i00 = c00 * invDet, i01 = c10 * invDet, i02 = c20 * invDet;
          const i10 = c01 * invDet, i11 = c11 * invDet, i12 = c21 * invDet;
          const i20 = c02 * invDet, i21 = c12 * invDet, i22 = c22 * invDet;
          for (let a = 0; a < 8; a++) {
            const o = gNat + a * 3;
            const dXi = GAUSS_DN_NAT[o];
            const dEta = GAUSS_DN_NAT[o + 1];
            const dZeta = GAUSS_DN_NAT[o + 2];
            gradX[a] = i00 * dXi + i01 * dEta + i02 * dZeta;
            gradY[a] = i10 * dXi + i11 * dEta + i12 * dZeta;
            gradZ[a] = i20 * dXi + i21 * dEta + i22 * dZeta;
          }
        } else if (!evalCenterGradConforming(e, elemNodes, nodeCoords, gradX, gradY, gradZ)) {
          const gOut = gp * 8;
          for (let a = 0; a < 8; a++) {
            gradX[a] = regGaussGradX[gOut + a];
            gradY[a] = regGaussGradY[gOut + a];
            gradZ[a] = regGaussGradZ[gOut + a];
          }
        }

        let ex = 0, ey = 0, ez = 0;
        let gxy = 0, gyz = 0, gzx = 0;
        for (let a = 0; a < 8; a++) {
          const ux = elemUx[a];
          const uy = elemUy[a];
          const uz = elemUz[a];
          const gx = gradX[a];
          const gy = gradY[a];
          const gz = gradZ[a];
          ex += gx * ux;
          ey += gy * uy;
          ez += gz * uz;
          gxy += gy * ux + gx * uy;
          gyz += gz * uy + gy * uz;
          gzx += gx * uz + gz * ux;
        }
        const emx = ex - epsTh;
        const emy = ey - epsTh;
        const emz = ez - epsTh;
        const tr = emx + emy + emz;
        gpSxx[gp] = twoMu * emx + lam * tr;
        gpSyy[gp] = twoMu * emy + lam * tr;
        gpSzz[gp] = twoMu * emz + lam * tr;
        gpTxy[gp] = mu * gxy;
        gpTyz[gp] = mu * gyz;
        gpTzx[gp] = mu * gzx;
      }
    }

    // Extrapolate 6 Cauchy stress components from the 8 Gauss points to the 8 corner nodes
    // and accumulate true volumetric element mean Von Mises stress.
    const elemW = elemSolidFrac ? elemSolidFrac[e] : 1.0;
    const isPhysSolidElem = !elemSolidFrac || elemW > FCM_MIN_SOLID_FRAC + 1e-6;
    let gpVmSum = 0;
    for (let gp = 0; gp < 8; gp++) {
      const sxx = gpSxx[gp];
      const syy = gpSyy[gp];
      const szz = gpSzz[gp];
      const txy = gpTxy[gp];
      const tyz = gpTyz[gp];
      const tzx = gpTzx[gp];
      const d1 = sxx - syy;
      const d2 = syy - szz;
      const d3 = szz - sxx;
      const vmGp = Math.sqrt(
        0.5 * (d1 * d1 + d2 * d2 + d3 * d3 + 6 * (txy * txy + tyz * tyz + tzx * tzx)),
      );
      if (Number.isFinite(vmGp)) gpVmSum += vmGp;
    }
    const elemMeanVm = gpVmSum * 0.125;
    const eVol = elemVolume[e] > 0 ? elemVolume[e] : 1e-9;
    fallbackVmVolSum += elemMeanVm * eVol;
    fallbackVolSum += eVol;
    if (isPhysSolidElem) {
      vmVolSum += elemMeanVm * eVol;
      solidVolSum += eVol;
    }

    for (let a = 0; a < 8; a++) {
      const n = elemNodes[eOff + a];
      const wOff = a * 8;
      let nsxx = 0, nsyy = 0, nszz = 0;
      let ntxy = 0, ntyz = 0, ntzx = 0;
      for (let gp = 0; gp < 8; gp++) {
        const w = GAUSS_TO_CORNER_W[wOff + gp];
        nsxx += w * gpSxx[gp];
        nsyy += w * gpSyy[gp];
        nszz += w * gpSzz[gp];
        ntxy += w * gpTxy[gp];
        ntyz += w * gpTyz[gp];
        ntzx += w * gpTzx[gp];
      }
      nodeSxx[n] += elemW * nsxx;
      nodeSyy[n] += elemW * nsyy;
      nodeSzz[n] += elemW * nszz;
      nodeTxy[n] += elemW * ntxy;
      nodeTyz[n] += elemW * ntyz;
      nodeTzx[n] += elemW * ntzx;
      nodeStressWeight[n] += elemW;
      if (nodeHasSolidElem && isPhysSolidElem) {
        nodeHasSolidElem[n] = 1;
      }
    }
  }

  // Compute nodal Von Mises stress directly from the patch-averaged nodal stress tensor
  const nodeVm = new Float64Array(nodeCount);
  let peakStressMPa = 0;
  let fallbackPeakStressMPa = 0;
  for (let n = 0; n < nodeCount; n++) {
    const wSum = nodeStressWeight[n];
    if (wSum <= 0) continue;
    const invW = 1 / wSum;
    const sxx = nodeSxx[n] * invW;
    const syy = nodeSyy[n] * invW;
    const szz = nodeSzz[n] * invW;
    const txy = nodeTxy[n] * invW;
    const tyz = nodeTyz[n] * invW;
    const tzx = nodeTzx[n] * invW;
    const d1 = sxx - syy;
    const d2 = syy - szz;
    const d3 = szz - sxx;
    const vmRaw = Math.sqrt(
      0.5 * (d1 * d1 + d2 * d2 + d3 * d3 + 6 * (txy * txy + tyz * tyz + tzx * tzx)),
    );
    const vm = Number.isFinite(vmRaw) ? vmRaw : 0;
    nodeVm[n] = vm;
    if (vm > fallbackPeakStressMPa) fallbackPeakStressMPa = vm;
    if ((!nodeHasSolidElem || nodeHasSolidElem[n]) && vm > peakStressMPa) {
      peakStressMPa = vm;
    }
  }
  if (peakStressMPa <= 0) {
    peakStressMPa = fallbackPeakStressMPa;
  }

  let maxDeflectionMm = 0;
  for (let n = 0; n < nodeCount; n++) {
    const d = n * 3;
    const mag = Math.hypot(u[d], u[d + 1], u[d + 2]);
    if (Number.isFinite(mag) && mag > maxDeflectionMm) {
      maxDeflectionMm = mag;
    }
  }

  // 10. Trilinearly interpolate displacements and Von Mises stresses to every surface vertex
  const invHx = 1 / hx;
  const invHy = 1 / hy;
  const invHz = 1 / hz;

  const findNearestActiveElem = (
    fx: number,
    fy: number,
    fz: number,
    cx: number,
    cy: number,
    cz: number,
  ): number => {
    for (let rad = 1; rad <= 2; rad++) {
      let bestElem = -1;
      let bestDistSq = Infinity;
      const x0 = Math.max(0, cx - rad);
      const x1 = Math.min(nx - 1, cx + rad);
      const y0 = Math.max(0, cy - rad);
      const y1 = Math.min(ny - 1, cy + rad);
      const z0 = Math.max(0, cz - rad);
      const z1 = Math.min(nz - 1, cz + rad);

      for (let gz = z0; gz <= z1; gz++) {
        const zOff = gz * strideZ;
        const dz = fz - (gz + 0.5);
        for (let gy = y0; gy <= y1; gy++) {
          const yzOff = zOff + gy * nx;
          const dy = fy - (gy + 0.5);
          for (let gx = x0; gx <= x1; gx++) {
            const e = cellToActiveElem[yzOff + gx];
            if (e < 0) continue;
            const dx = fx - (gx + 0.5);
            const distSq = dx * dx + dy * dy + dz * dz;
            if (distSq < bestDistSq) {
              bestDistSq = distSq;
              bestElem = e;
            }
          }
        }
      }
      if (bestElem >= 0) return bestElem;
    }

    let bestElem = 0;
    let bestDistSq = Infinity;
    for (let e = 0; e < elemCount; e++) {
      const ec = e * 3;
      const dx = fx - (elemGridCoords[ec] + 0.5);
      const dy = fy - (elemGridCoords[ec + 1] + 0.5);
      const dz = fz - (elemGridCoords[ec + 2] + 0.5);
      const distSq = dx * dx + dy * dy + dz * dz;
      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        bestElem = e;
      }
    }
    return bestElem;
  };

  for (let v = 0; v < vertCount; v++) {
    const o = v * 3;
    const vx = pos[o];
    const vy = pos[o + 1];
    const vz = pos[o + 2];
    if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)) continue;

    const fx = (vx - minX) * invHx;
    const fy = (vy - minY) * invHy;
    const fz = (vz - minZ) * invHz;

    const cx = Math.min(nx - 1, Math.max(0, Math.floor(fx)));
    const cy = Math.min(ny - 1, Math.max(0, Math.floor(fy)));
    const cz = Math.min(nz - 1, Math.max(0, Math.floor(fz)));

    let e = cellToActiveElem[cz * strideZ + cy * nx + cx];
    if (e < 0) {
      e = findNearestActiveElem(fx, fy, fz, cx, cy, cz);
    }

    const ec = e * 3;
    const tx = clamp(fx - elemGridCoords[ec], 0, 1);
    const ty = clamp(fy - elemGridCoords[ec + 1], 0, 1);
    const tz = clamp(fz - elemGridCoords[ec + 2], 0, 1);
    const omx = 1 - tx;
    const omy = 1 - ty;
    const omz = 1 - tz;

    const w0 = omx * omy * omz;
    const w1 = tx * omy * omz;
    const w2 = tx * ty * omz;
    const w3 = omx * ty * omz;
    const w4 = omx * omy * tz;
    const w5 = tx * omy * tz;
    const w6 = tx * ty * tz;
    const w7 = omx * ty * tz;

    const eOff = e * 8;
    const n0 = elemNodes[eOff];
    const n1 = elemNodes[eOff + 1];
    const n2 = elemNodes[eOff + 2];
    const n3 = elemNodes[eOff + 3];
    const n4 = elemNodes[eOff + 4];
    const n5 = elemNodes[eOff + 5];
    const n6 = elemNodes[eOff + 6];
    const n7 = elemNodes[eOff + 7];

    const dx =
      w0 * u[n0 * 3] + w1 * u[n1 * 3] + w2 * u[n2 * 3] + w3 * u[n3 * 3] +
      w4 * u[n4 * 3] + w5 * u[n5 * 3] + w6 * u[n6 * 3] + w7 * u[n7 * 3];
    const dy =
      w0 * u[n0 * 3 + 1] + w1 * u[n1 * 3 + 1] + w2 * u[n2 * 3 + 1] + w3 * u[n3 * 3 + 1] +
      w4 * u[n4 * 3 + 1] + w5 * u[n5 * 3 + 1] + w6 * u[n6 * 3 + 1] + w7 * u[n7 * 3 + 1];
    const dz =
      w0 * u[n0 * 3 + 2] + w1 * u[n1 * 3 + 2] + w2 * u[n2 * 3 + 2] + w3 * u[n3 * 3 + 2] +
      w4 * u[n4 * 3 + 2] + w5 * u[n5 * 3 + 2] + w6 * u[n6 * 3 + 2] + w7 * u[n7 * 3 + 2];

    const vm =
      w0 * nodeVm[n0] + w1 * nodeVm[n1] + w2 * nodeVm[n2] + w3 * nodeVm[n3] +
      w4 * nodeVm[n4] + w5 * nodeVm[n5] + w6 * nodeVm[n6] + w7 * nodeVm[n7];

    vertexDisplacements[o] = Number.isFinite(dx) ? dx : 0;
    vertexDisplacements[o + 1] = Number.isFinite(dy) ? dy : 0;
    vertexDisplacements[o + 2] = Number.isFinite(dz) ? dz : 0;
    vertexStresses[v] = Number.isFinite(vm) ? vm : 0;
  }

  const meanStressRaw =
    solidVolSum > 1e-18
      ? vmVolSum / solidVolSum
      : fallbackVolSum > 1e-18
        ? fallbackVmVolSum / fallbackVolSum
        : 0;
  const meanStressMPa = Number.isFinite(meanStressRaw) ? meanStressRaw : 0;

  const yieldStrengthMPa = partMat.yieldStrengthMPa;
  const minSafetyFactor = peakStressMPa > 1e-9 ? yieldStrengthMPa / peakStressMPa : 999;

  return {
    summary: {
      partName: part.name,
      elementCount: elemCount,
      nodeCount,
      iterations,
      converged,
      peakStressMPa: Number.isFinite(peakStressMPa) ? peakStressMPa : 0,
      meanStressMPa,
      maxDeflectionMm: Number.isFinite(maxDeflectionMm) ? maxDeflectionMm : 0,
      minSafetyFactor: Number.isFinite(minSafetyFactor) ? minSafetyFactor : 999,
      verdict: classifyVerdict(minSafetyFactor),
    },
    vertexStresses,
    vertexDisplacements,
    mesh,
    appliedLoadNewtons,
    solidVolumeMm3: solidVolSum > 1e-18 ? solidVolSum : fallbackVolSum,
  };
}

/**
 * Genuine 3D volumetric linear-elastic & thermoelastic Finite Element Solver
 * supporting conforming H8 hexahedral meshing, multi-face fixtures, and all 6
 * industrial load types (force, pressure, torque, bearing, gravity, thermal).
 */
export function solveVoxelFem(
  parts: TessellatedPart[],
  opts: FemSolveOptions,
): FemSolveReport {
  const t0 = performance.now();
  const fallbackMat = getMaterialSpec(opts.materialId, 'pla');
  const yieldStrengthMPa = fallbackMat.yieldStrengthMPa;

  // Resolve multi-fixture supports (deduplicated)
  const rawFixed: FemFaceId[] =
    opts.fixedFaces && opts.fixedFaces.length > 0
      ? opts.fixedFaces
      : [opts.fixedSupport ?? 'bottom'];
  const fixedFaces = Array.from(new Set(rawFixed));
  const legacyFixedSupport = toLegacyFixedSupport(fixedFaces);
  const legacyLoadDirection: LoadDirection = opts.loadDirection ?? '-Z';

  // Resolve mesh density, resolution override, and conforming mode
  const conforming = opts.conforming !== false;
  const resolvedRes =
    opts.resolution !== undefined
      ? clamp(Math.round(opts.resolution), 6, 22)
      : DENSITY_TO_RES[opts.density ?? 'medium'];
  const resolvedDensity: FemMeshDensity = opts.density ?? inferDensityFromRes(resolvedRes);

  // Resolve active loads (v1.1 multi-load array OR backward-compatible single force load)
  const isLegacySingleLoad = opts.loads === undefined;
  let activeLoads: FemLoadItem[];
  let legacyLoadNewtons: number;

  if (opts.loads !== undefined) {
    activeLoads = opts.loads.filter((l) => l.enabled);
    legacyLoadNewtons = Math.max(0, Number.isFinite(opts.loadNewtons) ? opts.loadNewtons! : 0);
  } else {
    legacyLoadNewtons = Math.max(0, Number.isFinite(opts.loadNewtons) ? opts.loadNewtons! : 0);
    if (legacyLoadNewtons > 0) {
      activeLoads = [
        {
          id: 'legacy-force',
          kind: 'force',
          label: 'Applied Force',
          face: OPPOSITE_FACE[fixedFaces[0]],
          direction: legacyLoadDirection,
          magnitudeN: legacyLoadNewtons,
          enabled: true,
        },
      ];
    } else {
      activeLoads = [];
    }
  }

  const activeLoadCount = activeLoads.length;

  const emptyMeshQuality: FemMeshQualityMetrics = {
    density: resolvedDensity,
    conforming,
    elementCount: 0,
    nodeCount: 0,
    dofCount: 0,
    minJacobian: 1,
    meanJacobian: 1,
    maxAspectRatio: 1,
    conformingCoveragePct: 0,
    meshingMs: 0,
  };

  if (!parts || parts.length === 0) {
    return {
      materialId: fallbackMat.id,
      yieldStrengthMPa,
      loadNewtons: legacyLoadNewtons,
      loadDirection: legacyLoadDirection,
      fixedSupport: legacyFixedSupport,
      fixedFaces,
      peakStressMPa: 0,
      meanStressMPa: 0,
      maxDeflectionMm: 0,
      minSafetyFactor: 999,
      verdict: 'safe',
      elementCount: 0,
      nodeCount: 0,
      iterations: 0,
      converged: true,
      solveMs: performance.now() - t0,
      maxColorScaleMPa: Math.max(yieldStrengthMPa * 0.25, 0.5),
      partSummaries: [],
      vertexColors: {},
      vertexDisplacementsMm: {},
      meshQuality: emptyMeshQuality,
      wireframeEdges: {},
      activeLoadCount,
    };
  }

  const results = parts.map((part) => {
    const partMat = resolveMaterialSpec(part.material) ?? fallbackMat;
    return {
      part,
      comp: solveSinglePartFem(
        part,
        fixedFaces,
        activeLoads,
        isLegacySingleLoad,
        partMat,
        resolvedDensity,
        resolvedRes,
        conforming,
      ),
    };
  });

  let peakStressMPa = 0;
  let weightedMeanStressSum = 0;
  let totalSolidVolSum = 0;
  let maxDeflectionMm = 0;
  let minSafetyFactor = Infinity;
  let elementCount = 0;
  let nodeCount = 0;
  let iterations = 0;
  let converged = true;
  let totalAppliedN = 0;

  // Aggregated mesh quality metrics
  let aggMinJacobian = 1;
  let aggWeightedJacSum = 0;
  let aggMaxAspectRatio = 1;
  let aggCoverageSum = 0;
  let aggCoverageParts = 0;
  let aggMeshingMs = 0;

  for (const { comp } of results) {
    const s = comp.summary;
    const mq = comp.mesh.quality;
    if (s.peakStressMPa > peakStressMPa) peakStressMPa = s.peakStressMPa;
    if (comp.solidVolumeMm3 > 0) {
      weightedMeanStressSum += s.meanStressMPa * comp.solidVolumeMm3;
      totalSolidVolSum += comp.solidVolumeMm3;
    }
    if (s.maxDeflectionMm > maxDeflectionMm) maxDeflectionMm = s.maxDeflectionMm;
    if (s.minSafetyFactor < minSafetyFactor) minSafetyFactor = s.minSafetyFactor;
    elementCount += s.elementCount;
    nodeCount += s.nodeCount;
    iterations += s.iterations;
    totalAppliedN += comp.appliedLoadNewtons;
    if (!s.converged) converged = false;

    aggMeshingMs += mq.meshingMs;
    if (mq.elementCount > 0) {
      if (mq.minJacobian < aggMinJacobian) aggMinJacobian = mq.minJacobian;
      aggWeightedJacSum += mq.meanJacobian * mq.elementCount;
      if (mq.maxAspectRatio > aggMaxAspectRatio) aggMaxAspectRatio = mq.maxAspectRatio;
      aggCoverageSum += mq.conformingCoveragePct;
      aggCoverageParts++;
    }
  }

  if (!Number.isFinite(minSafetyFactor)) {
    minSafetyFactor = 999;
  }

  const maxColorScaleMPa = Math.max(peakStressMPa, 0.05);
  const invScale = 1 / maxColorScaleMPa;

  const vertexColors: Record<string, Float32Array> = {};
  const vertexDisplacementsMm: Record<string, Float32Array> = {};
  const wireframeEdges: Record<string, Float32Array> = {};

  for (const { part, comp } of results) {
    const posLen = part.positions ? part.positions.length : 0;
    const colors = new Float32Array(posLen);
    const stresses = comp.vertexStresses;
    const vCount = Math.min(stresses.length, Math.floor(posLen / 3));

    for (let i = 0; i < vCount; i++) {
      const [r, g, b] = mapStressToRgb(stresses[i] * invScale);
      const o = i * 3;
      colors[o] = r;
      colors[o + 1] = g;
      colors[o + 2] = b;
    }

    vertexColors[part.name] = colors;
    vertexDisplacementsMm[part.name] = comp.vertexDisplacements;
    wireframeEdges[part.name] = comp.mesh.wireframeEdges;
  }

  const meshQuality: FemMeshQualityMetrics = {
    density: resolvedDensity,
    conforming,
    elementCount,
    nodeCount,
    dofCount: nodeCount * 3,
    minJacobian: elementCount > 0 ? aggMinJacobian : 1,
    meanJacobian: elementCount > 0 ? aggWeightedJacSum / elementCount : 1,
    maxAspectRatio: elementCount > 0 ? aggMaxAspectRatio : 1,
    conformingCoveragePct:
      aggCoverageParts > 0 ? Math.round((aggCoverageSum / aggCoverageParts) * 10) / 10 : 0,
    meshingMs: aggMeshingMs,
  };

  const reportLoadNewtons =
    opts.loadNewtons !== undefined ? legacyLoadNewtons : totalAppliedN;

  const reportMeanStressMPa =
    totalSolidVolSum > 1e-18 ? weightedMeanStressSum / totalSolidVolSum : 0;

  return {
    materialId: fallbackMat.id,
    yieldStrengthMPa,
    loadNewtons: reportLoadNewtons,
    loadDirection: legacyLoadDirection,
    fixedSupport: legacyFixedSupport,
    fixedFaces,
    peakStressMPa,
    meanStressMPa: Number.isFinite(reportMeanStressMPa) ? reportMeanStressMPa : 0,
    maxDeflectionMm,
    minSafetyFactor,
    verdict: classifyVerdict(minSafetyFactor),
    elementCount,
    nodeCount,
    iterations,
    converged,
    solveMs: performance.now() - t0,
    maxColorScaleMPa,
    partSummaries: results.map((r) => r.comp.summary),
    vertexColors,
    vertexDisplacementsMm,
    meshQuality,
    wireframeEdges,
    activeLoadCount,
  };
}

/**
 * Runs a 3-level h-refinement mesh convergence study ('coarse' -> 'medium' -> 'fine')
 * and reports relative deflection & stress deltas between the finest two meshes.
 */
export function runMeshConvergenceStudy(
  parts: TessellatedPart[],
  opts: FemSolveOptions,
): FemConvergenceResult {
  const levels: readonly FemMeshDensity[] = ['coarse', 'medium', 'fine'];
  const points: FemConvergencePoint[] = [];

  for (let i = 0; i < levels.length; i++) {
    const density = levels[i];
    const report = solveVoxelFem(parts, {
      ...opts,
      density,
      resolution: undefined,
    });
    points.push({
      density,
      elementCount: report.elementCount,
      peakStressMPa: report.peakStressMPa,
      maxDeflectionMm: report.maxDeflectionMm,
      solveMs: report.solveMs,
    });
  }

  const pMed = points[1];
  const pFine = points[2];

  let deflectionDeltaPct = 0;
  if (pFine.maxDeflectionMm > 1e-12) {
    deflectionDeltaPct =
      (Math.abs(pFine.maxDeflectionMm - pMed.maxDeflectionMm) / pFine.maxDeflectionMm) * 100;
  } else if (pMed.maxDeflectionMm > 1e-12) {
    deflectionDeltaPct = 100;
  }

  let stressDeltaPct = 0;
  if (pFine.peakStressMPa > 1e-12) {
    stressDeltaPct =
      (Math.abs(pFine.peakStressMPa - pMed.peakStressMPa) / pFine.peakStressMPa) * 100;
  } else if (pMed.peakStressMPa > 1e-12) {
    stressDeltaPct = 100;
  }

  const converged = Number.isFinite(deflectionDeltaPct) && deflectionDeltaPct < 12;

  return {
    points,
    deflectionDeltaPct: Number.isFinite(deflectionDeltaPct) ? deflectionDeltaPct : 0,
    stressDeltaPct: Number.isFinite(stressDeltaPct) ? stressDeltaPct : 0,
    converged,
  };
}
