import type { TessellatedPart } from '../kernel/types';
import {
  MATERIALS,
  MATERIAL_LIST,
  getMaterialSpec,
  resolveMaterialSpec,
  type MaterialId,
  type MaterialSpec,
} from './materials';

export {
  MATERIALS,
  MATERIAL_LIST,
  getMaterialSpec,
  resolveMaterialSpec,
  type MaterialId,
  type MaterialSpec,
};

export const DEFAULT_BUILD_VOLUME_MM: readonly [number, number, number] = [256, 256, 256];
const DEFAULT_MAX_OVERHANG_DEG = 45;
const DEFAULT_MIN_THIN_FEATURE_MM = 1.2;
const CRITICAL_MIN_THIN_FEATURE_MM = 0.4;
const DEFAULT_MAX_ASPECT_RATIO = 5.0;
const BUILD_PLATE_EPS_MM = 0.15;
const OVERHANG_ANGLE_EPS_DEG = 0.05;
const MIN_OVERHANG_AREA_MM2 = 0.01;

export interface MeshMassProperties {
  /** Absolute enclosed volume in mm³ */
  volumeMm3: number;
  /** Raw signed volume from divergence theorem in mm³ (0 if fallback used) */
  signedVolumeMm3: number;
  /** Surface area in mm² */
  surfaceAreaMm2: number;
  /** Center of mass [cx, cy, cz] in mm */
  centerOfMass: [number, number, number];
  /** True when the mesh was degenerate and fell back to part metadata/bbox */
  usedFallback: boolean;
}

export interface OverhangIssue {
  partId: string;
  partName: string;
  faceIndex: number;
  selector: string;
  maxOverhangDeg: number;
  areaMm2: number;
  severity: 'warning' | 'critical';
  centroid: [number, number, number];
}

export interface DfmFinding {
  id: string;
  severity: 'pass' | 'warning' | 'critical';
  title: string;
  detail: string;
  partName?: string;
  faceIndex?: number;
  selector?: string;
}

export interface PartMassReport {
  partId: string;
  partName: string;
  materialId?: MaterialId;
  materialName?: string;
  volumeMm3: number;
  volumeCm3: number;
  surfaceAreaMm2: number;
  surfaceAreaCm2: number;
  massGrams: number;
  estimatedCostUsd: number;
  centerOfMass: [number, number, number];
  bbox: {
    min: [number, number, number];
    max: [number, number, number];
    size: [number, number, number];
  };
  overhangCount: number;
  overhangAreaMm2: number;
}

/** Alias preserved for consumers referencing per-part DFM summaries. */
export type PartDfmSummary = PartMassReport;

export interface DfmOptions {
  /** Max self-supporting overhang angle in degrees from vertical (default: 45) */
  maxOverhangDeg?: number;
  /** 3D printer build envelope [X, Y, Z] in mm (default: [256, 256, 256]) */
  buildVolumeMm?: [number, number, number];
  /** Minimum recommended wall/feature thickness in mm (default: 1.2) */
  minThinFeatureMm?: number;
  /** Maximum height-to-base ratio before bed-adhesion warning (default: 5) */
  maxAspectRatio?: number;
  /** Optional explicit build-plate Z elevation in mm (defaults to each part's bbox.min[2]) */
  buildPlateZ?: number;
}

export interface DfmReport {
  material: MaterialSpec;
  partCount: number;
  totalVolumeMm3: number;
  totalVolumeCm3: number;
  totalSurfaceAreaMm2: number;
  totalSurfaceAreaCm2: number;
  totalMassGrams: number;
  estimatedCostUsd: number;
  centerOfMass: [number, number, number];
  assemblyBbox: {
    min: [number, number, number];
    max: [number, number, number];
    size: [number, number, number];
  };
  buildVolumeMm: [number, number, number];
  fitsBuildPlate: boolean;
  score: number;
  parts: PartMassReport[];
  overhangs: OverhangIssue[];
  findings: DfmFinding[];
}

function cleanZero(n: number): number {
  return Object.is(n, -0) || Math.abs(n) < 1e-12 ? 0 : n;
}

function isFiniteVec3(v: readonly [number, number, number]): boolean {
  return Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);
}

function getBboxCenter(bbox: TessellatedPart['bbox']): [number, number, number] {
  if (!bbox || !isFiniteVec3(bbox.min) || !isFiniteVec3(bbox.max)) {
    return [0, 0, 0];
  }
  return [
    cleanZero((bbox.min[0] + bbox.max[0]) * 0.5),
    cleanZero((bbox.min[1] + bbox.max[1]) * 0.5),
    cleanZero((bbox.min[2] + bbox.max[2]) * 0.5),
  ];
}

/**
 * Computes exact signed volume (mm³), surface area (mm²), and Center of Mass [cx, cy, cz]
 * from a closed triangle mesh using the divergence theorem over signed tetrahedra:
 *   V_i = (v0 · (v1 × v2)) / 6
 *   COM = Σ(V_i * (v0 + v1 + v2) / 4) / Σ(V_i)
 *
 * Vertices are shifted relative to a local reference origin to avoid floating-point
 * cancellation on meshes placed far from the world origin. Falls back cleanly to
 * `part.volumeMm3`, `part.surfaceAreaMm2`, and bounding-box center when degenerate.
 */
export function computeMeshMassProperties(part: TessellatedPart): MeshMassProperties {
  const { positions, indices } = part;
  const fallbackVol = Number.isFinite(part.volumeMm3) && part.volumeMm3 > 0 ? part.volumeMm3 : 0;
  const fallbackArea =
    Number.isFinite(part.surfaceAreaMm2) && part.surfaceAreaMm2 > 0 ? part.surfaceAreaMm2 : 0;
  const fallbackCom = getBboxCenter(part.bbox);

  if (!positions || !indices || positions.length < 9 || indices.length < 3) {
    return {
      volumeMm3: fallbackVol,
      signedVolumeMm3: 0,
      surfaceAreaMm2: fallbackArea,
      centerOfMass: fallbackCom,
      usedFallback: true,
    };
  }

  const vertCount = Math.floor(positions.length / 3);
  const triCount = Math.floor(indices.length / 3);

  // Pick first valid referenced vertex as a shift origin for numerical stability.
  let rx = 0;
  let ry = 0;
  let rz = 0;
  let foundRef = false;
  for (let t = 0; t < triCount; t++) {
    const idx = indices[t * 3];
    if (idx < vertCount) {
      const o = idx * 3;
      const x = positions[o];
      const y = positions[o + 1];
      const z = positions[o + 2];
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        rx = x;
        ry = y;
        rz = z;
        foundRef = true;
        break;
      }
    }
  }

  if (!foundRef) {
    return {
      volumeMm3: fallbackVol,
      signedVolumeMm3: 0,
      surfaceAreaMm2: fallbackArea,
      centerOfMass: fallbackCom,
      usedFallback: true,
    };
  }

  let signedVolume6 = 0; // Accumulate 6 * signedVolume to defer division
  let momentX24 = 0; // Accumulate 24 * Σ(V_i * cx_i) = Σ((6*V_i) * (ax + bx + cx))
  let momentY24 = 0;
  let momentZ24 = 0;
  let doubleArea = 0;

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (let t = 0; t < triCount; t++) {
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];
    if (i0 >= vertCount || i1 >= vertCount || i2 >= vertCount) continue;

    const o0 = i0 * 3;
    const o1 = i1 * 3;
    const o2 = i2 * 3;

    const x0 = positions[o0];
    const y0 = positions[o0 + 1];
    const z0 = positions[o0 + 2];
    const x1 = positions[o1];
    const y1 = positions[o1 + 1];
    const z1 = positions[o1 + 2];
    const x2 = positions[o2];
    const y2 = positions[o2 + 1];
    const z2 = positions[o2 + 2];

    if (
      !Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(z0) ||
      !Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(z1) ||
      !Number.isFinite(x2) || !Number.isFinite(y2) || !Number.isFinite(z2)
    ) {
      continue;
    }

    if (x0 < minX) minX = x0;
    if (y0 < minY) minY = y0;
    if (z0 < minZ) minZ = z0;
    if (x0 > maxX) maxX = x0;
    if (y0 > maxY) maxY = y0;
    if (z0 > maxZ) maxZ = z0;

    if (x1 < minX) minX = x1;
    if (y1 < minY) minY = y1;
    if (z1 < minZ) minZ = z1;
    if (x1 > maxX) maxX = x1;
    if (y1 > maxY) maxY = y1;
    if (z1 > maxZ) maxZ = z1;

    if (x2 < minX) minX = x2;
    if (y2 < minY) minY = y2;
    if (z2 < minZ) minZ = z2;
    if (x2 > maxX) maxX = x2;
    if (y2 > maxY) maxY = y2;
    if (z2 > maxZ) maxZ = z2;

    // Shifted coordinates relative to (rx, ry, rz)
    const ax = x0 - rx;
    const ay = y0 - ry;
    const az = z0 - rz;
    const bx = x1 - rx;
    const by = y1 - ry;
    const bz = z1 - rz;
    const cx = x2 - rx;
    const cy = y2 - ry;
    const cz = z2 - rz;

    // Signed tetrahedron volume * 6 = a · (b × c)
    const bcx = by * cz - bz * cy;
    const bcy = bz * cx - bx * cz;
    const bcz = bx * cy - by * cx;
    const v6 = ax * bcx + ay * bcy + az * bcz;

    signedVolume6 += v6;
    momentX24 += v6 * (ax + bx + cx);
    momentY24 += v6 * (ay + by + cy);
    momentZ24 += v6 * (az + bz + cz);

    // Triangle area * 2 = |(b - a) × (c - a)|
    const e1x = bx - ax;
    const e1y = by - ay;
    const e1z = bz - az;
    const e2x = cx - ax;
    const e2y = cy - ay;
    const e2z = cz - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    doubleArea += Math.hypot(nx, ny, nz);
  }

  const signedVolumeMm3 = signedVolume6 / 6;
  const volumeMm3 = Math.abs(signedVolumeMm3);
  const surfaceAreaMm2 = doubleArea * 0.5;

  if (!Number.isFinite(volumeMm3) || volumeMm3 < 1e-6) {
    return {
      volumeMm3: fallbackVol,
      signedVolumeMm3: 0,
      surfaceAreaMm2: surfaceAreaMm2 > 1e-6 ? surfaceAreaMm2 : fallbackArea,
      centerOfMass: fallbackCom,
      usedFallback: true,
    };
  }

  const inv4Vol6 = 1 / (4 * signedVolume6);
  const comX = rx + momentX24 * inv4Vol6;
  const comY = ry + momentY24 * inv4Vol6;
  const comZ = rz + momentZ24 * inv4Vol6;

  // For any closed solid, the center of mass must lie inside its vertex AABB.
  // An open or corrupted mesh can project COM outside the bounds; guard against that.
  const diag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
  const pad = Math.max(1e-3, diag * 1e-3);
  const comValid =
    Number.isFinite(comX) &&
    Number.isFinite(comY) &&
    Number.isFinite(comZ) &&
    comX >= minX - pad &&
    comX <= maxX + pad &&
    comY >= minY - pad &&
    comY <= maxY + pad &&
    comZ >= minZ - pad &&
    comZ <= maxZ + pad;

  if (!comValid) {
    return {
      volumeMm3: fallbackVol > 0 ? fallbackVol : volumeMm3,
      signedVolumeMm3: 0,
      surfaceAreaMm2: surfaceAreaMm2 > 1e-6 ? surfaceAreaMm2 : fallbackArea,
      centerOfMass: fallbackCom,
      usedFallback: true,
    };
  }

  return {
    volumeMm3,
    signedVolumeMm3,
    surfaceAreaMm2: surfaceAreaMm2 > 1e-6 ? surfaceAreaMm2 : fallbackArea,
    centerOfMass: [cleanZero(comX), cleanZero(comY), cleanZero(comZ)],
    usedFallback: false,
  };
}

interface FaceOverhangAccumulator {
  areaMm2: number;
  maxOverhangDeg: number;
  weightedX: number;
  weightedY: number;
  weightedZ: number;
}

/**
 * Analyzes a tessellated part for unsupported 3D-printing overhangs in Z-up CAD coordinates.
 *
 * - Vertical wall: `nz = 0` → 0° overhang from vertical (safe)
 * - 45° outward-downward face: `nz = -sin(45°) ≈ -0.7071` → 45° overhang from vertical
 * - Flat downward ceiling: `nz = -1` → 90° overhang from vertical (critical)
 * - Faces resting on the build plate (`z <= plateZ + 0.15`) are ignored.
 */
export function analyzeOverhangs(
  part: TessellatedPart,
  maxAngleDeg = DEFAULT_MAX_OVERHANG_DEG,
  buildPlateZ?: number,
): OverhangIssue[] {
  const { positions, normals, indices, triangleFaceIds } = part;
  if (!positions || !indices || positions.length < 9 || indices.length < 3) {
    return [];
  }

  const clampedMaxAngle = Math.max(0, Math.min(89.9, maxAngleDeg));
  const nzThreshold = -Math.sin(((clampedMaxAngle + OVERHANG_ANGLE_EPS_DEG) * Math.PI) / 180);

  const vertCount = Math.floor(positions.length / 3);
  const triCount = Math.floor(indices.length / 3);
  const hasVertexNormals = Boolean(normals && normals.length >= vertCount * 3);

  let plateZ: number;
  if (typeof buildPlateZ === 'number' && Number.isFinite(buildPlateZ)) {
    plateZ = buildPlateZ;
  } else if (part.bbox && Number.isFinite(part.bbox.min[2])) {
    plateZ = part.bbox.min[2];
  } else {
    let minZ = Infinity;
    for (let i = 2; i < positions.length; i += 3) {
      if (positions[i] < minZ) minZ = positions[i];
    }
    plateZ = Number.isFinite(minZ) ? minZ : 0;
  }

  const plateCutoffZ = plateZ + BUILD_PLATE_EPS_MM;
  const byFace = new Map<number, FaceOverhangAccumulator>();

  for (let t = 0; t < triCount; t++) {
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];
    if (i0 >= vertCount || i1 >= vertCount || i2 >= vertCount) continue;

    const o0 = i0 * 3;
    const o1 = i1 * 3;
    const o2 = i2 * 3;

    const x0 = positions[o0];
    const y0 = positions[o0 + 1];
    const z0 = positions[o0 + 2];
    const x1 = positions[o1];
    const y1 = positions[o1 + 1];
    const z1 = positions[o1 + 2];
    const x2 = positions[o2];
    const y2 = positions[o2 + 1];
    const z2 = positions[o2 + 2];

    const cx = (x0 + x1 + x2) / 3;
    const cy = (y0 + y1 + y2) / 3;
    const cz = (z0 + z1 + z2) / 3;

    // Ignore faces resting directly on the build plate
    if (cz <= plateCutoffZ) continue;

    const e1x = x1 - x0;
    const e1y = y1 - y0;
    const e1z = z1 - z0;
    const e2x = x2 - x0;
    const e2y = y2 - y0;
    const e2z = z2 - z0;

    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;

    const twiceArea = Math.hypot(nx, ny, nz);
    if (!Number.isFinite(twiceArea) || twiceArea <= 1e-9) continue;

    const invLen = 1 / twiceArea;
    nx *= invLen;
    ny *= invLen;
    nz *= invLen;

    // If explicit outward vertex normals are present and point opposite to the
    // triangle winding, align the geometric normal to match the authored normals.
    if (hasVertexNormals) {
      const vnx = normals[o0] + normals[o1] + normals[o2];
      const vny = normals[o0 + 1] + normals[o1 + 1] + normals[o2 + 1];
      const vnz = normals[o0 + 2] + normals[o1 + 2] + normals[o2 + 2];
      const vnLenSq = vnx * vnx + vny * vny + vnz * vnz;
      if (vnLenSq > 1e-12 && nx * vnx + ny * vny + nz * vnz < -1e-6) {
        nx = -nx;
        ny = -ny;
        nz = -nz;
      }
    }

    if (nz >= nzThreshold) continue;

    const overhangDeg = (Math.asin(Math.min(1, Math.max(0, -nz))) * 180) / Math.PI;
    const areaMm2 = twiceArea * 0.5;

    const rawFaceId =
      triangleFaceIds && t < triangleFaceIds.length ? triangleFaceIds[t] : 0;
    const faceIndex = rawFaceId >= 0 ? rawFaceId : 0;

    let acc = byFace.get(faceIndex);
    if (!acc) {
      acc = {
        areaMm2: 0,
        maxOverhangDeg: 0,
        weightedX: 0,
        weightedY: 0,
        weightedZ: 0,
      };
      byFace.set(faceIndex, acc);
    }

    acc.areaMm2 += areaMm2;
    if (overhangDeg > acc.maxOverhangDeg) {
      acc.maxOverhangDeg = overhangDeg;
    }
    acc.weightedX += cx * areaMm2;
    acc.weightedY += cy * areaMm2;
    acc.weightedZ += cz * areaMm2;
  }

  const issues: OverhangIssue[] = [];
  for (const [faceIndex, acc] of byFace.entries()) {
    if (acc.areaMm2 < MIN_OVERHANG_AREA_MM2) continue;

    const severity: 'warning' | 'critical' =
      acc.maxOverhangDeg >= 65 || (acc.maxOverhangDeg >= 55 && acc.areaMm2 >= 50)
        ? 'critical'
        : 'warning';

    issues.push({
      partId: part.id,
      partName: part.name,
      faceIndex,
      selector: `@face(${faceIndex})`,
      maxOverhangDeg: acc.maxOverhangDeg,
      areaMm2: acc.areaMm2,
      severity,
      centroid: [
        cleanZero(acc.weightedX / acc.areaMm2),
        cleanZero(acc.weightedY / acc.areaMm2),
        cleanZero(acc.weightedZ / acc.areaMm2),
      ],
    });
  }

  issues.sort((a, b) => {
    if (a.severity !== b.severity) {
      return a.severity === 'critical' ? -1 : 1;
    }
    if (Math.abs(b.areaMm2 - a.areaMm2) > 1e-6) {
      return b.areaMm2 - a.areaMm2;
    }
    return a.faceIndex - b.faceIndex;
  });

  return issues;
}

function computeAssemblyBbox(parts: TessellatedPart[]): {
  min: [number, number, number];
  max: [number, number, number];
  size: [number, number, number];
} {
  if (parts.length === 0) {
    return {
      min: [0, 0, 0],
      max: [0, 0, 0],
      size: [0, 0, 0],
    };
  }

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (const part of parts) {
    if (!part.bbox || !isFiniteVec3(part.bbox.min) || !isFiniteVec3(part.bbox.max)) {
      continue;
    }
    if (part.bbox.min[0] < minX) minX = part.bbox.min[0];
    if (part.bbox.min[1] < minY) minY = part.bbox.min[1];
    if (part.bbox.min[2] < minZ) minZ = part.bbox.min[2];
    if (part.bbox.max[0] > maxX) maxX = part.bbox.max[0];
    if (part.bbox.max[1] > maxY) maxY = part.bbox.max[1];
    if (part.bbox.max[2] > maxZ) maxZ = part.bbox.max[2];
  }

  if (!Number.isFinite(minX)) {
    return {
      min: [0, 0, 0],
      max: [0, 0, 0],
      size: [0, 0, 0],
    };
  }

  return {
    min: [cleanZero(minX), cleanZero(minY), cleanZero(minZ)],
    max: [cleanZero(maxX), cleanZero(maxY), cleanZero(maxZ)],
    size: [cleanZero(maxX - minX), cleanZero(maxY - minY), cleanZero(maxZ - minZ)],
  };
}

/**
 * Runs complete local Engineering & Design-for-Manufacturing (DFM) analysis on a set of
 * tessellated B-Rep parts: exact mass properties, center of mass, material cost,
 * 3D-print overhang detection, build-plate fit, thin-feature & aspect-ratio checks,
 * actionable findings, and a 0..100 manufacturability score.
 */
export function analyzeDfm(
  parts: TessellatedPart[],
  materialId: MaterialId = 'pla',
  options: DfmOptions = {},
): DfmReport {
  const material = MATERIALS[materialId] ?? MATERIALS.pla;
  const maxOverhangDeg = options.maxOverhangDeg ?? DEFAULT_MAX_OVERHANG_DEG;
  const buildVolumeMm: [number, number, number] = options.buildVolumeMm
    ? [options.buildVolumeMm[0], options.buildVolumeMm[1], options.buildVolumeMm[2]]
    : [DEFAULT_BUILD_VOLUME_MM[0], DEFAULT_BUILD_VOLUME_MM[1], DEFAULT_BUILD_VOLUME_MM[2]];
  const minThinFeatureMm = options.minThinFeatureMm ?? DEFAULT_MIN_THIN_FEATURE_MM;
  const maxAspectRatio = options.maxAspectRatio ?? DEFAULT_MAX_ASPECT_RATIO;

  const assemblyBbox = computeAssemblyBbox(parts);

  if (parts.length === 0) {
    return {
      material,
      partCount: 0,
      totalVolumeMm3: 0,
      totalVolumeCm3: 0,
      totalSurfaceAreaMm2: 0,
      totalSurfaceAreaCm2: 0,
      totalMassGrams: 0,
      estimatedCostUsd: 0,
      centerOfMass: [0, 0, 0],
      assemblyBbox,
      buildVolumeMm,
      fitsBuildPlate: true,
      score: 0,
      parts: [],
      overhangs: [],
      findings: [],
    };
  }

  const partReports: PartMassReport[] = [];
  const allOverhangs: OverhangIssue[] = [];
  const findings: DfmFinding[] = [];

  let totalVolumeMm3 = 0;
  let totalSurfaceAreaMm2 = 0;
  let totalMassGrams = 0;
  let totalCostUsd = 0;
  let weightedComX = 0;
  let weightedComY = 0;
  let weightedComZ = 0;
  let totalComWeight = 0;

  let thinWarningCount = 0;
  let thinCriticalCount = 0;
  let aspectRatioWarningCount = 0;

  // For multi-part assemblies without an explicit buildPlateZ, use the global assembly
  // floor (min Z across all parts) so elevated/floating upper parts aren't falsely treated
  // as resting on the build plate.
  const effectiveBuildPlateZ =
    typeof options.buildPlateZ === 'number' && Number.isFinite(options.buildPlateZ)
      ? options.buildPlateZ
      : parts.length > 1 && Number.isFinite(assemblyBbox.min[2])
        ? assemblyBbox.min[2]
        : undefined;

  for (const part of parts) {
    const partMaterial = resolveMaterialSpec(part.material) ?? material;
    const props = computeMeshMassProperties(part);
    const volumeCm3 = props.volumeMm3 / 1000;
    const surfaceAreaCm2 = props.surfaceAreaMm2 / 100;
    const massGrams = volumeCm3 * partMaterial.densityGCm3;
    const estimatedCostUsd = massGrams * partMaterial.costUsdPerGram;

    const partOverhangs = analyzeOverhangs(part, maxOverhangDeg, effectiveBuildPlateZ);
    const overhangAreaMm2 = partOverhangs.reduce((sum, issue) => sum + issue.areaMm2, 0);
    allOverhangs.push(...partOverhangs);

    totalVolumeMm3 += props.volumeMm3;
    totalSurfaceAreaMm2 += props.surfaceAreaMm2;
    totalMassGrams += massGrams;
    totalCostUsd += estimatedCostUsd;

    // Weight assembly Center of Mass by exact per-part mass (not just volume)
    // so mixed-material assemblies shift COM accurately toward denser parts.
    const weight = massGrams > 0 ? massGrams : props.volumeMm3 > 0 ? props.volumeMm3 : 0;
    if (weight > 0) {
      weightedComX += props.centerOfMass[0] * weight;
      weightedComY += props.centerOfMass[1] * weight;
      weightedComZ += props.centerOfMass[2] * weight;
      totalComWeight += weight;
    }

    const size: [number, number, number] =
      part.bbox && isFiniteVec3(part.bbox.size)
        ? [part.bbox.size[0], part.bbox.size[1], part.bbox.size[2]]
        : [0, 0, 0];

    partReports.push({
      partId: part.id,
      partName: part.name,
      materialId: partMaterial.id,
      materialName: partMaterial.name,
      volumeMm3: props.volumeMm3,
      volumeCm3,
      surfaceAreaMm2: props.surfaceAreaMm2,
      surfaceAreaCm2,
      massGrams,
      estimatedCostUsd,
      centerOfMass: props.centerOfMass,
      bbox: {
        min: part.bbox ? [...part.bbox.min] : [0, 0, 0],
        max: part.bbox ? [...part.bbox.max] : [0, 0, 0],
        size,
      },
      overhangCount: partOverhangs.length,
      overhangAreaMm2,
    });

    // Thin feature check (min dimension < 1.2 mm for FDM printing)
    const minDim = Math.min(size[0], size[1], size[2]);
    if (minDim > 0 && minDim < minThinFeatureMm) {
      const isCritical = minDim < CRITICAL_MIN_THIN_FEATURE_MM;
      if (isCritical) {
        thinCriticalCount += 1;
      } else {
        thinWarningCount += 1;
      }
      findings.push({
        id: `thin-feature-${part.id}`,
        severity: isCritical ? 'critical' : 'warning',
        title: isCritical ? 'Unprintable thin feature' : 'Ultra-thin dimension warning',
        detail: `${part.name} minimum span is ${minDim.toFixed(2)} mm (recommended >= ${minThinFeatureMm.toFixed(1)} mm for reliable FDM walls).`,
        partName: part.name,
      });
    }

    // Tall-to-base aspect ratio / bed-adhesion check
    const baseMin = Math.min(size[0], size[1]);
    if (baseMin > 1e-6 && size[2] > 10) {
      const aspectRatio = size[2] / baseMin;
      if (aspectRatio > maxAspectRatio) {
        aspectRatioWarningCount += 1;
        findings.push({
          id: `aspect-ratio-${part.id}`,
          severity: 'warning',
          title: 'High height-to-base aspect ratio',
          detail: `${part.name} has a ${aspectRatio.toFixed(1)}:1 Z-height to base ratio (limit ${maxAspectRatio.toFixed(1)}:1); add a brim or orient flat for bed adhesion.`,
          partName: part.name,
        });
      }
    }
  }

  // Sort overhangs globally: critical first, then largest area
  allOverhangs.sort((a, b) => {
    if (a.severity !== b.severity) {
      return a.severity === 'critical' ? -1 : 1;
    }
    if (Math.abs(b.areaMm2 - a.areaMm2) > 1e-6) {
      return b.areaMm2 - a.areaMm2;
    }
    return a.faceIndex - b.faceIndex;
  });

  // Build-plate fit check
  const [asmX, asmY, asmZ] = assemblyBbox.size;
  const [bedX, bedY, bedZ] = buildVolumeMm;
  const fitsBuildPlate = asmX <= bedX + 1e-6 && asmY <= bedY + 1e-6 && asmZ <= bedZ + 1e-6;

  if (!fitsBuildPlate) {
    const exceededAxes: string[] = [];
    if (asmX > bedX + 1e-6) exceededAxes.push(`X: ${asmX.toFixed(1)} > ${bedX} mm`);
    if (asmY > bedY + 1e-6) exceededAxes.push(`Y: ${asmY.toFixed(1)} > ${bedY} mm`);
    if (asmZ > bedZ + 1e-6) exceededAxes.push(`Z: ${asmZ.toFixed(1)} > ${bedZ} mm`);

    findings.unshift({
      id: 'build-plate-overflow',
      severity: 'warning',
      title: 'Exceeds printer build volume',
      detail: `Assembly (${asmX.toFixed(1)} × ${asmY.toFixed(1)} × ${asmZ.toFixed(1)} mm) overflows the ${bedX} × ${bedY} × ${bedZ} mm build plate (${exceededAxes.join(', ')}). Split into sub-parts or use a larger bed.`,
    });
  } else {
    findings.push({
      id: 'build-plate-fit',
      severity: 'pass',
      title: 'Fits build plate',
      detail: `Assembly (${asmX.toFixed(1)} × ${asmY.toFixed(1)} × ${asmZ.toFixed(1)} mm) fits within the ${bedX} × ${bedY} × ${bedZ} mm build volume.`,
    });
  }

  // Overhang findings
  if (allOverhangs.length === 0) {
    findings.push({
      id: 'overhangs-clear',
      severity: 'pass',
      title: 'No unsupported overhangs',
      detail: `All elevated downward faces stay within the ${maxOverhangDeg}° self-supporting overhang limit.`,
    });
  } else {
    for (const issue of allOverhangs) {
      findings.push({
        id: `overhang-${issue.partId}-face-${issue.faceIndex}`,
        severity: issue.severity,
        title:
          issue.severity === 'critical'
            ? `Steep overhang on ${issue.selector}`
            : `Overhang warning on ${issue.selector}`,
        detail: `${issue.partName} ${issue.selector} reaches ${issue.maxOverhangDeg.toFixed(1)}° from vertical across ${issue.areaMm2.toFixed(1)} mm² (limit ${maxOverhangDeg}°). Add chamfers, reorient, or enable supports.`,
        partName: issue.partName,
        faceIndex: issue.faceIndex,
        selector: issue.selector,
      });
    }
  }

  if (thinWarningCount === 0 && thinCriticalCount === 0) {
    findings.push({
      id: 'min-feature-pass',
      severity: 'pass',
      title: 'Minimum dimensions OK',
      detail: `All parts meet the >= ${minThinFeatureMm.toFixed(1)} mm minimum dimension threshold.`,
    });
  }

  // Order findings cleanly: critical → warning → pass
  const severityRank: Record<DfmFinding['severity'], number> = {
    critical: 0,
    warning: 1,
    pass: 2,
  };
  findings.sort((a, b) => severityRank[a.severity] - severityRank[b.severity]);

  // Manufacturability score (0..100)
  let score = 100;
  if (!fitsBuildPlate) {
    score -= 25;
  }
  const criticalOverhangs = allOverhangs.filter((o) => o.severity === 'critical').length;
  const warningOverhangs = allOverhangs.length - criticalOverhangs;
  score -= Math.min(36, criticalOverhangs * 12);
  score -= Math.min(20, warningOverhangs * 5);
  score -= Math.min(30, thinCriticalCount * 20);
  score -= Math.min(20, thinWarningCount * 10);
  score -= Math.min(16, aspectRatioWarningCount * 8);
  score = Math.max(0, Math.min(100, Math.round(score)));

  const centerOfMass: [number, number, number] =
    totalComWeight > 0
      ? [
          cleanZero(weightedComX / totalComWeight),
          cleanZero(weightedComY / totalComWeight),
          cleanZero(weightedComZ / totalComWeight),
        ]
      : getBboxCenter(assemblyBbox);

  const totalVolumeCm3 = totalVolumeMm3 / 1000;
  const totalSurfaceAreaCm2 = totalSurfaceAreaMm2 / 100;
  const estimatedCostUsd = totalCostUsd;

  return {
    material,
    partCount: parts.length,
    totalVolumeMm3,
    totalVolumeCm3,
    totalSurfaceAreaMm2,
    totalSurfaceAreaCm2,
    totalMassGrams,
    estimatedCostUsd,
    centerOfMass,
    assemblyBbox,
    buildVolumeMm,
    fitsBuildPlate,
    score,
    parts: partReports,
    overhangs: allOverhangs,
    findings,
  };
}

export type ExplodeMode = 'radial' | 'z' | 'x' | 'y';

/**
 * Computes smooth per-part explosion translation offsets `[dx, dy, dz]` in mm for
 * multi-part assemblies, scaled by `factor` in `[0, 1]`.
 *
 * - Returns `[0, 0, 0]` for single-part models or when `factor === 0`.
 * - In `'radial'` mode (default), separates spatially offset parts smoothly along their
 *   radial vector from the assembly centroid, and separates concentric parts along Z.
 * - In `'z'`, `'x'`, or `'y'` mode, separates parts cleanly along that engineering axis
 *   ordered by centroid rank.
 */
export function computeExplodedOffsets(
  parts: TessellatedPart[],
  factor: number,
  mode: ExplodeMode = 'radial',
): Record<string, [number, number, number]> {
  const result: Record<string, [number, number, number]> = {};
  if (parts.length === 0) return result;

  const t = Number.isFinite(factor) ? Math.max(0, Math.min(1, factor)) : 0;
  if (parts.length === 1 || t === 0) {
    for (const part of parts) {
      result[part.id] = [0, 0, 0];
    }
    return result;
  }

  const centroids: [number, number, number][] = parts.map((p) => getBboxCenter(p.bbox));
  const asmBbox = computeAssemblyBbox(parts);
  const asmDiag = Math.max(
    20,
    Math.hypot(asmBbox.size[0], asmBbox.size[1], asmBbox.size[2]),
  );

  // Axis-aligned engineering explode modes ('x' | 'y' | 'z') ordered by centroid rank
  if (mode === 'x' || mode === 'y' || mode === 'z') {
    const axisIdx = mode === 'x' ? 0 : mode === 'y' ? 1 : 2;
    const order = parts.map((_, idx) => idx);
    order.sort((a, b) => {
      const diff = centroids[a][axisIdx] - centroids[b][axisIdx];
      return Math.abs(diff) > 1e-6 ? diff : a - b;
    });

    const centerRank = (parts.length - 1) * 0.5;
    const axisSpan = Math.max(asmBbox.size[axisIdx], asmDiag * 0.35);
    const step = Math.max(asmDiag * 0.28, (axisSpan / parts.length) * 1.15);

    for (let rank = 0; rank < order.length; rank++) {
      const idx = order[rank];
      const part = parts[idx];
      const offset = cleanZero((rank - centerRank) * step * t);
      if (axisIdx === 0) result[part.id] = [offset, 0, 0];
      else if (axisIdx === 1) result[part.id] = [0, offset, 0];
      else result[part.id] = [0, 0, offset];
    }
    return result;
  }

  let asmCx = 0;
  let asmCy = 0;
  let asmCz = 0;
  for (const c of centroids) {
    asmCx += c[0];
    asmCy += c[1];
    asmCz += c[2];
  }
  asmCx /= parts.length;
  asmCy /= parts.length;
  asmCz /= parts.length;

  // Identify parts whose centroid coincides with the assembly centroid
  const coincidentIndices: number[] = [];
  const radialVectors: [number, number, number, number][] = [];

  for (let i = 0; i < parts.length; i++) {
    const vx = centroids[i][0] - asmCx;
    const vy = centroids[i][1] - asmCy;
    const vz = centroids[i][2] - asmCz;
    const dist = Math.hypot(vx, vy, vz);
    radialVectors.push([vx, vy, vz, dist]);
    if (dist <= 1e-4) {
      coincidentIndices.push(i);
    }
  }

  const minPush = asmDiag * 0.25;
  const radialGain = 0.8;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const [vx, vy, vz, dist] = radialVectors[i];

    if (dist > 1e-4) {
      const invDist = 1 / dist;
      const dx = (vx * radialGain + vx * invDist * minPush) * t;
      const dy = (vy * radialGain + vy * invDist * minPush) * t;
      const dz = (vz * radialGain + vz * invDist * minPush) * t;
      result[part.id] = [cleanZero(dx), cleanZero(dy), cleanZero(dz)];
    } else if (coincidentIndices.length > 1) {
      // Multiple concentric/nested parts share the assembly centroid: separate cleanly along Z
      const rank = coincidentIndices.indexOf(i);
      const slot = rank - (coincidentIndices.length - 1) * 0.5;
      const dz = slot * asmDiag * 0.4 * t;
      result[part.id] = [0, 0, cleanZero(dz)];
    } else {
      // Unique central anchor part stays stationary while surrounding parts explode radially
      result[part.id] = [0, 0, 0];
    }
  }

  return result;
}
