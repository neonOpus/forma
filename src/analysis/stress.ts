import { computeMeshMassProperties } from './dfm';
import {
  MATERIALS,
  getMaterialSpec,
  resolveMaterialSpec,
  type MaterialId,
} from './materials';
import type { TessellatedPart } from '../kernel/types';

export interface MaterialMechanicalProps {
  /** Tensile / Von Mises yield strength in MPa (N/mm²) */
  yieldStrengthMPa: number;
  /** Young's elastic modulus in GPa */
  youngsModulusGPa: number;
  /** Poisson's ratio */
  poissonRatio: number;
}

export const MATERIAL_MECHANICAL_PROPS: Record<MaterialId, MaterialMechanicalProps> = (
  Object.keys(MATERIALS) as MaterialId[]
).reduce(
  (acc, id) => {
    const spec = MATERIALS[id];
    acc[id] = {
      yieldStrengthMPa: spec.yieldStrengthMPa,
      youngsModulusGPa: spec.youngsModulusGPa,
      poissonRatio: spec.poissonRatio,
    };
    return acc;
  },
  {} as Record<MaterialId, MaterialMechanicalProps>,
);

export type LoadDirection = '-Z' | '+Z' | '+X' | '-X' | '+Y' | '-Y';

export type FixedSupportFace = 'bottom' | 'left' | 'back';

export type StressVerdict = 'safe' | 'caution' | 'failure';

export interface StressAnalysisOptions {
  materialId: MaterialId;
  loadNewtons: number;
  loadDirection: LoadDirection;
  fixedSupport: FixedSupportFace;
}

export interface PartStressSummary {
  partName: string;
  materialId?: MaterialId;
  yieldStrengthMPa?: number;
  peakStressMPa: number;
  meanStressMPa: number;
  minSafetyFactor: number;
  maxDeflectionMm: number;
  verdict: StressVerdict;
}

export interface StressAnalysisReport {
  materialId: MaterialId;
  yieldStrengthMPa: number;
  loadNewtons: number;
  loadDirection: LoadDirection;
  fixedSupport: FixedSupportFace;
  peakStressMPa: number;
  minSafetyFactor: number;
  maxDeflectionMm: number;
  verdict: StressVerdict;
  partSummaries: PartStressSummary[];
  vertexColors: Record<string, Float32Array>;
  maxColorScaleMPa: number;
}

type Vec3 = [number, number, number];

const NUM_SLICES = 20;

const LOAD_VECTORS: Record<LoadDirection, Vec3> = {
  '-Z': [0, 0, -1],
  '+Z': [0, 0, 1],
  '+X': [1, 0, 0],
  '-X': [-1, 0, 0],
  '+Y': [0, 1, 0],
  '-Y': [0, -1, 0],
};

// Classic smooth FEA Jet/Turbo palette stops in [0, 1] RGB
const FEA_COLOR_STOPS: ReadonlyArray<{ t: number; rgb: [number, number, number] }> = [
  { t: 0.0, rgb: [0.08, 0.18, 0.65] }, // Deep navy/blue
  { t: 0.25, rgb: [0.06, 0.72, 0.88] }, // Cyan
  { t: 0.5, rgb: [0.12, 0.82, 0.38] }, // Emerald green
  { t: 0.75, rgb: [0.98, 0.76, 0.1] }, // Amber yellow
  { t: 1.0, rgb: [0.94, 0.14, 0.16] }, // Crimson red
];

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function normalize3(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (!Number.isFinite(len) || len < 1e-12) return [0, 0, 1];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function classifyVerdict(minSafetyFactor: number): StressVerdict {
  if (minSafetyFactor >= 2.0) return 'safe';
  if (minSafetyFactor >= 1.2) return 'caution';
  return 'failure';
}

/**
 * Maps a normalized stress scalar in `[0, 1]` to a classic FEA rainbow RGB triple
 * (`[r, g, b]` in `[0, 1]`): deep blue → cyan → emerald green → amber → crimson red.
 */
export function mapStressToRgb(normalized01: number): [number, number, number] {
  const t = clamp01(normalized01);
  for (let i = 0; i < FEA_COLOR_STOPS.length - 1; i++) {
    const a = FEA_COLOR_STOPS[i];
    const b = FEA_COLOR_STOPS[i + 1];
    if (t <= b.t || i === FEA_COLOR_STOPS.length - 2) {
      const span = b.t - a.t;
      const u = span > 1e-9 ? clamp01((t - a.t) / span) : 0;
      return [
        clamp01(a.rgb[0] + (b.rgb[0] - a.rgb[0]) * u),
        clamp01(a.rgb[1] + (b.rgb[1] - a.rgb[1]) * u),
        clamp01(a.rgb[2] + (b.rgb[2] - a.rgb[2]) * u),
      ];
    }
  }
  const last = FEA_COLOR_STOPS[FEA_COLOR_STOPS.length - 1].rgb;
  return [last[0], last[1], last[2]];
}

interface SpanBasis {
  /** Unit axis from fixed root toward free tip */
  spanAxis: Vec3;
  /** Bending depth unit axis (aligned with transverse load if any) */
  depthAxis: Vec3;
  /** Transverse width unit axis orthogonal to spanAxis & depthAxis */
  widthAxis: Vec3;
  /** Origin point on fixed root plane */
  origin: Vec3;
  /** Total span length along spanAxis (mm) */
  spanLength: number;
  /** Global depth span along depthAxis (mm) */
  globalDepth: number;
  /** Global width span along widthAxis (mm) */
  globalWidth: number;
  /** Global midpoint coordinate along depthAxis */
  globalDepthCenter: number;
  /** Axial force component magnitude (N) */
  fAxial: number;
  /** Transverse (bending + shear) force magnitude (N) */
  fPerp: number;
}

function buildPartSpanBasis(
  part: TessellatedPart,
  fixedSupport: FixedSupportFace,
  loadDirection: LoadDirection,
  loadNewtons: number,
): SpanBasis {
  // Compute reliable tight bounds from vertices (fallback to part.bbox)
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  const pos = part.positions;
  if (pos && pos.length >= 3) {
    for (let i = 0; i + 2 < pos.length; i += 3) {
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

  if (!Number.isFinite(minX)) {
    minX = part.bbox?.min[0] ?? 0;
    minY = part.bbox?.min[1] ?? 0;
    minZ = part.bbox?.min[2] ?? 0;
    maxX = part.bbox?.max[0] ?? 10;
    maxY = part.bbox?.max[1] ?? 10;
    maxZ = part.bbox?.max[2] ?? 10;
  }

  const midX = 0.5 * (minX + maxX);
  const midY = 0.5 * (minY + maxY);
  const midZ = 0.5 * (minZ + maxZ);

  let spanAxis: Vec3;
  let origin: Vec3;
  let spanLength: number;

  if (fixedSupport === 'bottom') {
    spanAxis = [0, 0, 1];
    origin = [midX, midY, minZ];
    spanLength = Math.max(0.5, maxZ - minZ);
  } else if (fixedSupport === 'left') {
    spanAxis = [1, 0, 0];
    origin = [minX, midY, midZ];
    spanLength = Math.max(0.5, maxX - minX);
  } else {
    // 'back': Y from maxY (fixed back wall) to minY (free front tip)
    spanAxis = [0, -1, 0];
    origin = [midX, maxY, midZ];
    spanLength = Math.max(0.5, maxY - minY);
  }

  const loadDir = LOAD_VECTORS[loadDirection] ?? LOAD_VECTORS['-Z'];
  const f = Math.max(0, Number.isFinite(loadNewtons) ? loadNewtons : 0);
  const projLoad = dot3(loadDir, spanAxis);
  const fAxial = Math.abs(f * projLoad);

  const perpVec: Vec3 = [
    loadDir[0] - projLoad * spanAxis[0],
    loadDir[1] - projLoad * spanAxis[1],
    loadDir[2] - projLoad * spanAxis[2],
  ];
  const perpMag = Math.hypot(perpVec[0], perpVec[1], perpVec[2]);
  const fPerp = f * perpMag;

  let depthAxis: Vec3;
  if (perpMag > 1e-6) {
    depthAxis = [perpVec[0] / perpMag, perpVec[1] / perpMag, perpVec[2] / perpMag];
  } else {
    // Purely axial load: pick an orthogonal principal axis as bending depth axis
    depthAxis = Math.abs(spanAxis[2]) > 0.9 ? [1, 0, 0] : [0, 0, 1];
  }
  const widthAxis = normalize3(cross3(spanAxis, depthAxis));

  // Project bounding box dimensions onto depthAxis and widthAxis
  const dx = Math.max(0.5, maxX - minX);
  const dy = Math.max(0.5, maxY - minY);
  const dz = Math.max(0.5, maxZ - minZ);
  const globalDepth = Math.max(
    0.5,
    Math.abs(depthAxis[0]) * dx + Math.abs(depthAxis[1]) * dy + Math.abs(depthAxis[2]) * dz,
  );
  const globalWidth = Math.max(
    0.5,
    Math.abs(widthAxis[0]) * dx + Math.abs(widthAxis[1]) * dy + Math.abs(widthAxis[2]) * dz,
  );
  const globalDepthCenter = dot3([midX, midY, midZ], depthAxis);

  return {
    spanAxis,
    depthAxis,
    widthAxis,
    origin,
    spanLength,
    globalDepth,
    globalWidth,
    globalDepthCenter,
    fAxial,
    fPerp,
  };
}

interface SliceProfile {
  areaEff: number;
  inertiaEff: number;
  depthEff: number;
  depthCenter: number;
  kt: number;
}

interface PartStressComputation {
  summary: PartStressSummary;
  vertexStresses: Float32Array;
}

function computePartStress(
  part: TessellatedPart,
  opts: StressAnalysisOptions,
  yieldStrengthMPa: number,
  youngsModulusMPa: number,
  materialId?: MaterialId,
): PartStressComputation {
  const basis = buildPartSpanBasis(
    part,
    opts.fixedSupport,
    opts.loadDirection,
    opts.loadNewtons,
  );

  const pos = part.positions;
  const vertCount = pos ? Math.floor(pos.length / 3) : 0;

  // Estimate solid fill factor from true mesh volume vs outer bounding prism volume
  const meshProps = computeMeshMassProperties(part);
  const prismVol = Math.max(1e-3, basis.spanLength * basis.globalDepth * basis.globalWidth);
  const fillFactor =
    meshProps.volumeMm3 > 1e-3
      ? clamp(meshProps.volumeMm3 / prismVol, 0.12, 1.0)
      : 1.0;

  // Slice buckets along the span axis [0 .. spanLength]
  const uMin = new Float64Array(NUM_SLICES).fill(Infinity);
  const uMax = new Float64Array(NUM_SLICES).fill(-Infinity);
  const vMin = new Float64Array(NUM_SLICES).fill(Infinity);
  const vMax = new Float64Array(NUM_SLICES).fill(-Infinity);
  const uSum = new Float64Array(NUM_SLICES);
  const counts = new Int32Array(NUM_SLICES);

  const vertS = new Float64Array(vertCount);
  const vertU = new Float64Array(vertCount);

  for (let i = 0; i < vertCount; i++) {
    const o = i * 3;
    const x = pos[o];
    const y = pos[o + 1];
    const z = pos[o + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;

    const relX = x - basis.origin[0];
    const relY = y - basis.origin[1];
    const relZ = z - basis.origin[2];

    const s = clamp(
      relX * basis.spanAxis[0] + relY * basis.spanAxis[1] + relZ * basis.spanAxis[2],
      0,
      basis.spanLength,
    );
    const u = x * basis.depthAxis[0] + y * basis.depthAxis[1] + z * basis.depthAxis[2];
    const v = x * basis.widthAxis[0] + y * basis.widthAxis[1] + z * basis.widthAxis[2];

    vertS[i] = s;
    vertU[i] = u;

    const sliceIdx = Math.min(
      NUM_SLICES - 1,
      Math.max(0, Math.floor((s / basis.spanLength) * NUM_SLICES)),
    );
    if (u < uMin[sliceIdx]) uMin[sliceIdx] = u;
    if (u > uMax[sliceIdx]) uMax[sliceIdx] = u;
    if (v < vMin[sliceIdx]) vMin[sliceIdx] = v;
    if (v > vMax[sliceIdx]) vMax[sliceIdx] = v;
    uSum[sliceIdx] += u;
    counts[sliceIdx] += 1;
  }

  // Resolve slice dimensions (interpolating across empty slices for coarse meshes)
  const rawDepth = new Float64Array(NUM_SLICES);
  const rawWidth = new Float64Array(NUM_SLICES);
  const rawCenterU = new Float64Array(NUM_SLICES);
  const validSlice = new Uint8Array(NUM_SLICES);

  for (let k = 0; k < NUM_SLICES; k++) {
    if (counts[k] >= 2) {
      const h = uMax[k] - uMin[k];
      const b = vMax[k] - vMin[k];
      if (h > 1e-4 || b > 1e-4) {
        rawDepth[k] = h > 1e-4 ? h : basis.globalDepth;
        rawWidth[k] = b > 1e-4 ? b : basis.globalWidth;
        rawCenterU[k] = 0.5 * (uMin[k] + uMax[k]);
        validSlice[k] = 1;
      }
    }
  }

  for (let k = 0; k < NUM_SLICES; k++) {
    if (validSlice[k]) continue;

    let left = k - 1;
    while (left >= 0 && !validSlice[left]) left--;
    let right = k + 1;
    while (right < NUM_SLICES && !validSlice[right]) right++;

    if (left >= 0 && right < NUM_SLICES) {
      const t = (k - left) / (right - left);
      rawDepth[k] = rawDepth[left] + (rawDepth[right] - rawDepth[left]) * t;
      rawWidth[k] = rawWidth[left] + (rawWidth[right] - rawWidth[left]) * t;
      rawCenterU[k] = rawCenterU[left] + (rawCenterU[right] - rawCenterU[left]) * t;
    } else if (left >= 0) {
      rawDepth[k] = rawDepth[left];
      rawWidth[k] = rawWidth[left];
      rawCenterU[k] = rawCenterU[left];
    } else if (right < NUM_SLICES) {
      rawDepth[k] = rawDepth[right];
      rawWidth[k] = rawWidth[right];
      rawCenterU[k] = rawCenterU[right];
    } else {
      rawDepth[k] = basis.globalDepth;
      rawWidth[k] = basis.globalWidth;
      rawCenterU[k] = basis.globalDepthCenter;
    }
  }

  // Guard minimum section bounds so hollow/thin geometries concentrate stress without NaN
  const minDepth = Math.max(0.5, basis.globalDepth * 0.08);
  const minWidth = Math.max(0.5, basis.globalWidth * 0.08);
  const areaFloor = Math.max(0.25, minWidth * minDepth * 0.5);
  const inertiaFloor = Math.max(0.05, (minWidth * minDepth * minDepth * minDepth) / 24);
  const inertiaFill = Math.pow(fillFactor, 0.75);

  const sliceAreas = new Float64Array(NUM_SLICES);
  const sliceInertias = new Float64Array(NUM_SLICES);

  for (let k = 0; k < NUM_SLICES; k++) {
    const h = Math.max(minDepth, rawDepth[k]);
    const b = Math.max(minWidth, rawWidth[k]);
    sliceAreas[k] = Math.max(areaFloor, b * h * fillFactor);
    sliceInertias[k] = Math.max(inertiaFloor, ((b * h * h * h) / 12) * inertiaFill);
  }

  // Median slice area for smooth stress concentration detection at notches / cutouts
  const sortedAreas = Array.from(sliceAreas).sort((a, b) => a - b);
  const medianArea = sortedAreas[Math.floor(NUM_SLICES / 2)] || areaFloor;

  const profiles: SliceProfile[] = new Array(NUM_SLICES);
  for (let k = 0; k < NUM_SLICES; k++) {
    const aCurr = sliceAreas[k];
    const aPrev = sliceAreas[Math.max(0, k - 1)];
    const aNext = sliceAreas[Math.min(NUM_SLICES - 1, k + 1)];
    const areaDrop = Math.max(0, medianArea / aCurr - 1.0);
    const transitionGrad = Math.abs(aNext - aPrev) / Math.max(areaFloor, 2 * aCurr);
    const kt = 1.0 + Math.min(1.25, areaDrop * 0.65 + Math.min(0.6, transitionGrad * 0.45));

    profiles[k] = {
      areaEff: aCurr,
      inertiaEff: sliceInertias[k],
      depthEff: Math.max(minDepth, rawDepth[k]),
      depthCenter: rawCenterU[k],
      kt,
    };
  }

  // Eccentricity for offset axial loads (e.g. overhanging top compressed along Z)
  const rootCenterU = profiles[0].depthCenter;
  const tipCenterU = profiles[NUM_SLICES - 1].depthCenter;
  const axialEccentricity = Math.abs(tipCenterU - rootCenterU);

  // Per-vertex Von Mises stress proxy (in MPa = N/mm²)
  const vertexStresses = new Float32Array(vertCount);
  let peakStressMPa = 0;
  let sumStressMPa = 0;

  for (let i = 0; i < vertCount; i++) {
    const s = vertS[i];
    const u = vertU[i];

    // Smoothly interpolate slice properties along span coordinate
    const fIdx = clamp((s / basis.spanLength) * (NUM_SLICES - 1), 0, NUM_SLICES - 1);
    const i0 = Math.floor(fIdx);
    const i1 = Math.min(NUM_SLICES - 1, i0 + 1);
    const frac = fIdx - i0;

    const p0 = profiles[i0];
    const p1 = profiles[i1];
    const areaEff = p0.areaEff + (p1.areaEff - p0.areaEff) * frac;
    const inertiaEff = p0.inertiaEff + (p1.inertiaEff - p0.inertiaEff) * frac;
    const depthEff = p0.depthEff + (p1.depthEff - p0.depthEff) * frac;
    const depthCenter = p0.depthCenter + (p1.depthCenter - p0.depthCenter) * frac;
    const kt = p0.kt + (p1.kt - p0.kt) * frac;

    const leverArm = Math.max(0, basis.spanLength - s);
    const momentTrans = basis.fPerp * leverArm;
    const momentEcc =
      basis.fAxial * axialEccentricity * (1 - 0.5 * (s / basis.spanLength));
    const totalMoment = momentTrans + momentEcc;

    const cLocal = Math.abs(u - depthCenter);
    const sigmaBending = (totalMoment * cLocal) / inertiaEff;
    const sigmaAxial = basis.fAxial / areaEff;

    // Parabolic transverse shear distribution (peaks at neutral axis)
    const cRatio = clamp(cLocal / Math.max(0.25, 0.5 * depthEff), 0, 1);
    const tauShear =
      1.5 * (basis.fPerp / areaEff) * Math.max(0.2, 1 - cRatio * cRatio);

    const sigmaNormal = kt * (sigmaBending + sigmaAxial);
    const tauEff = kt * tauShear;
    const sigmaVm = Math.sqrt(sigmaNormal * sigmaNormal + 3 * tauEff * tauEff);

    const cleanStress = Number.isFinite(sigmaVm) ? sigmaVm : 0;
    vertexStresses[i] = cleanStress;
    sumStressMPa += cleanStress;
    if (cleanStress > peakStressMPa) peakStressMPa = cleanStress;
  }

  // Fallback closed-form beam evaluation when a mock part has zero mesh vertices
  if (vertCount === 0) {
    const pRoot = profiles[0];
    const cMax = 0.5 * pRoot.depthEff;
    const sigmaB = (basis.fPerp * basis.spanLength * cMax) / pRoot.inertiaEff;
    const sigmaA = basis.fAxial / pRoot.areaEff;
    const tau = (1.5 * basis.fPerp) / pRoot.areaEff;
    peakStressMPa = Math.sqrt((sigmaB + sigmaA) ** 2 + 3 * tau ** 2);
  }

  const meanStressMPa = vertCount > 0 ? sumStressMPa / vertCount : peakStressMPa;

  // Harmonic mean compliance across slices accurately weights thin/notched regions
  let invISum = 0;
  let invASum = 0;
  for (let k = 0; k < NUM_SLICES; k++) {
    invISum += 1 / profiles[k].inertiaEff;
    invASum += 1 / profiles[k].areaEff;
  }
  const iHarm = NUM_SLICES / Math.max(1e-12, invISum);
  const aHarm = NUM_SLICES / Math.max(1e-12, invASum);

  const L = basis.spanLength;
  const maxDeflectionMm =
    (basis.fPerp * L * L * L) / (3 * youngsModulusMPa * iHarm) +
    (basis.fAxial * L) / (youngsModulusMPa * aHarm);

  const minSafetyFactor =
    peakStressMPa > 1e-9 ? yieldStrengthMPa / peakStressMPa : 999;

  return {
    summary: {
      partName: part.name,
      materialId,
      yieldStrengthMPa,
      peakStressMPa: Number.isFinite(peakStressMPa) ? peakStressMPa : 0,
      meanStressMPa: Number.isFinite(meanStressMPa) ? meanStressMPa : 0,
      minSafetyFactor: Number.isFinite(minSafetyFactor) ? minSafetyFactor : 999,
      maxDeflectionMm: Number.isFinite(maxDeflectionMm) ? maxDeflectionMm : 0,
      verdict: classifyVerdict(minSafetyFactor),
    },
    vertexStresses,
  };
}

/**
 * Runs an interactive cantilever / axial structural FEA stress proxy across all
 * tessellated parts and generates per-vertex RGB heatmap buffers for 3D rendering.
 * Supports per-part physical material overrides via `part.material`.
 */
export function analyzeStructuralStress(
  parts: TessellatedPart[],
  opts: StressAnalysisOptions,
): StressAnalysisReport {
  const fallbackMat = getMaterialSpec(opts.materialId, 'pla');
  const yieldStrengthMPa = fallbackMat.yieldStrengthMPa;
  const loadNewtons = Math.max(0, Number.isFinite(opts.loadNewtons) ? opts.loadNewtons : 0);

  const normalizedOpts: StressAnalysisOptions = {
    materialId: fallbackMat.id,
    loadNewtons,
    loadDirection: opts.loadDirection,
    fixedSupport: opts.fixedSupport,
  };

  if (!parts || parts.length === 0) {
    return {
      materialId: normalizedOpts.materialId,
      yieldStrengthMPa,
      loadNewtons,
      loadDirection: normalizedOpts.loadDirection,
      fixedSupport: normalizedOpts.fixedSupport,
      peakStressMPa: 0,
      minSafetyFactor: 999,
      maxDeflectionMm: 0,
      verdict: 'safe',
      partSummaries: [],
      vertexColors: {},
      maxColorScaleMPa: Math.max(yieldStrengthMPa * 0.25, 0.5),
    };
  }

  const results: Array<{ part: TessellatedPart; comp: PartStressComputation }> = parts.map(
    (part) => {
      const partMat = resolveMaterialSpec(part.material) ?? fallbackMat;
      return {
        part,
        comp: computePartStress(
          part,
          normalizedOpts,
          partMat.yieldStrengthMPa,
          partMat.youngsModulusGPa * 1000,
          partMat.id,
        ),
      };
    },
  );

  let peakStressMPa = 0;
  let minSafetyFactor = Infinity;
  let maxDeflectionMm = 0;

  for (const { comp } of results) {
    if (comp.summary.peakStressMPa > peakStressMPa) {
      peakStressMPa = comp.summary.peakStressMPa;
    }
    if (comp.summary.minSafetyFactor < minSafetyFactor) {
      minSafetyFactor = comp.summary.minSafetyFactor;
    }
    if (comp.summary.maxDeflectionMm > maxDeflectionMm) {
      maxDeflectionMm = comp.summary.maxDeflectionMm;
    }
  }

  if (!Number.isFinite(minSafetyFactor)) {
    minSafetyFactor = 999;
  }

  // Auto-range FEA colormap (SolidWorks Simulation / ANSYS style) from 0 -> peakStressMPa
  const maxColorScaleMPa = Math.max(peakStressMPa, 0.05);
  const invScale = 1 / maxColorScaleMPa;

  const vertexColors: Record<string, Float32Array> = {};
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
  }

  return {
    materialId: normalizedOpts.materialId,
    yieldStrengthMPa,
    loadNewtons,
    loadDirection: normalizedOpts.loadDirection,
    fixedSupport: normalizedOpts.fixedSupport,
    peakStressMPa,
    minSafetyFactor,
    maxDeflectionMm,
    verdict: classifyVerdict(minSafetyFactor),
    partSummaries: results.map((r) => r.comp.summary),
    vertexColors,
    maxColorScaleMPa,
  };
}
