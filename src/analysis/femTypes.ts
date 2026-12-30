/**
 * Forma v1.1 — Shared Types for Multi-Load 3D FEA, Conforming Meshing & 3D Load Visuals
 */

import type { MaterialId } from './materials';
import type { LoadDirection, StressVerdict } from './stress';

export type FemFaceId = 'top' | 'bottom' | 'left' | 'right' | 'front' | 'back';

export type FemMeshDensity = 'coarse' | 'medium' | 'fine' | 'ultra';

export type FemLoadKind =
  | 'force'
  | 'pressure'
  | 'torque'
  | 'bearing'
  | 'gravity'
  | 'thermal';

export interface FemForceLoad {
  id: string;
  kind: 'force';
  label: string;
  face: FemFaceId;
  /** 'normal-in' pushes into face, 'normal-out' pulls out, or explicit world axis */
  direction: LoadDirection | 'normal-in' | 'normal-out';
  magnitudeN: number;
  enabled: boolean;
}

export interface FemPressureLoad {
  id: string;
  kind: 'pressure';
  label: string;
  face: FemFaceId;
  /** Uniform inward normal pressure in MPa (N/mm²) */
  pressureMPa: number;
  enabled: boolean;
}

export interface FemTorqueLoad {
  id: string;
  kind: 'torque';
  label: string;
  face: FemFaceId;
  /** Axis about which torsion moment acts */
  axis: 'X' | 'Y' | 'Z';
  /** Torque magnitude in N·m (positive = right-hand rule around +axis) */
  torqueNm: number;
  enabled: boolean;
}

export interface FemBearingLoad {
  id: string;
  kind: 'bearing';
  label: string;
  face: FemFaceId;
  /** Radial direction along which shaft presses into bearing bore/face */
  direction: LoadDirection;
  magnitudeN: number;
  enabled: boolean;
}

export interface FemGravityLoad {
  id: string;
  kind: 'gravity';
  label: string;
  /** Multiples of Earth gravity g = 9.81 m/s² (e.g. 1.0 = 1G, 5.0 = 5G shock) */
  gMultiplier: number;
  direction: LoadDirection;
  enabled: boolean;
}

export interface FemThermalLoad {
  id: string;
  kind: 'thermal';
  label: string;
  /** Temperature change ΔT in °C relative to stress-free reference (20°C) */
  deltaTempC: number;
  enabled: boolean;
}

export type FemLoadItem =
  | FemForceLoad
  | FemPressureLoad
  | FemTorqueLoad
  | FemBearingLoad
  | FemGravityLoad
  | FemThermalLoad;

export interface FemMeshQualityMetrics {
  density: FemMeshDensity;
  conforming: boolean;
  elementCount: number;
  nodeCount: number;
  dofCount: number;
  /** Minimum normalized element Jacobian quality in [0, 1] (1 = ideal cube) */
  minJacobian: number;
  /** Mean normalized element Jacobian quality in [0, 1] */
  meanJacobian: number;
  /** Maximum element aspect ratio (1.0 = ideal cube) */
  maxAspectRatio: number;
  /** Percentage of boundary nodes projected cleanly onto B-Rep surface */
  conformingCoveragePct: number;
  meshingMs: number;
}

export interface FemConvergencePoint {
  density: FemMeshDensity;
  elementCount: number;
  peakStressMPa: number;
  maxDeflectionMm: number;
  solveMs: number;
}

export interface FemConvergenceResult {
  points: FemConvergencePoint[];
  /** Relative deflection difference (%) between finest two levels */
  deflectionDeltaPct: number;
  /** Relative stress difference (%) between finest two levels */
  stressDeltaPct: number;
  converged: boolean;
}

export interface BRepMeshAudit {
  partCount: number;
  triangleCount: number;
  vertexCount: number;
  /** Edges shared by only 1 triangle (0 = closed watertight) */
  openBoundaryEdges: number;
  /** Edges shared by > 2 triangles (0 = clean 2-manifold) */
  nonManifoldEdges: number;
  watertight: boolean;
  /** Worst triangle aspect ratio (1.0 = equilateral) */
  maxAspectRatio: number;
  /** Smallest interior triangle angle in degrees */
  minAngleDeg: number;
  /** Percentage of triangles with minAngle < 10° */
  sliverPercent: number;
  qualityScore: number;
}

export interface FeaVisualSpec {
  fixedFaces: FemFaceId[];
  loads: FemLoadItem[];
  /** Optional custom world-space anchor points from clicked faces */
  active: boolean;
}

export interface MultiLoadFemOptions {
  materialId: MaterialId;
  /** Backward-compatible single-load shortcuts (used when `loads` is omitted) */
  loadNewtons?: number;
  loadDirection?: LoadDirection;
  fixedSupport?: FemFaceId;
  /** Full v1.1 multi-fixture & multi-load boundary conditions */
  fixedFaces?: FemFaceId[];
  loads?: FemLoadItem[];
  /** Mesh quality controls */
  density?: FemMeshDensity;
  conforming?: boolean;
  /** Explicit resolution override (6..22) */
  resolution?: number;
}

export interface MultiLoadSummaryMeta {
  elementCount: number;
  nodeCount: number;
  solveMs: number;
  iterations: number;
  converged: boolean;
  meshQuality?: FemMeshQualityMetrics;
  verdict: StressVerdict;
}

/** Material thermal expansion coefficients α (10^-6 / °C) for thermal stress */
export const MATERIAL_CTE_PPM_PER_C: Record<MaterialId, number> = {
  pla: 68.0,
  petg: 60.0,
  abs: 90.0,
  al6061: 23.1,
  steel304: 17.3,
  ti64: 8.6,
  brass: 20.5,
  copper: 16.5,
  carbon: 2.0,
  acrylic: 70.0,
};
