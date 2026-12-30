import type { FaceMeta, TessellatedPart } from '../kernel/types';

export type MateAxis = 'X' | 'Y' | 'Z';

export type FaceRef = FaceMeta | number;

export interface CoincidentMateSpec {
  kind: 'coincident';
  /** Face on movingPart (FaceMeta or face index in movingPart.faces) */
  movingFace: FaceRef;
  /** Face on anchorPart (FaceMeta or face index in anchorPart.faces) */
  anchorFace: FaceRef;
  /**
   * When false (default): anti-aligned face-to-face contact (`n_moving' = -n_anchor`),
   * e.g. washer bottom (-Z) sitting flush on plate top (+Z).
   * When true: same-direction coplanar flush (`n_moving' = +n_anchor`).
   */
  flip?: boolean;
  /**
   * Optional signed standoff offset along `anchorFace`'s outward normal in mm (default 0).
   * Positive offsetMm separates `movingFace` away from `anchorFace` along `+n_anchor`.
   */
  offsetMm?: number;
  /**
   * When false (default, SolidWorks plane-to-plane mate): translates strictly along `n_anchor`
   * (preserving tangential alignment such as prior concentric mates).
   * When true (Fusion planar joint): snaps `movingFace.centroid` directly onto
   * `anchorFace.centroid + offsetMm * n_anchor` in all 3 axes.
   */
  alignCenters?: boolean;
}

export interface ConcentricMateSpec {
  kind: 'concentric';
  /** Optional cylindrical/circular face on movingPart (defaults to movingPart bbox center) */
  movingFace?: FaceRef;
  /** Optional cylindrical/circular face on anchorPart (defaults to anchorPart bbox center) */
  anchorFace?: FaceRef;
  /**
   * Optional explicit cylinder axis ('X' | 'Y' | 'Z').
   * When omitted, automatically inferred from cylindrical/planar face geometry (default 'Z').
   */
  axis?: MateAxis;
  /**
   * Optional flip flag when aligning two non-parallel cylindrical axes:
   * false/undefined aligns with the closer direction (±anchorAxis); true forces opposite direction.
   */
  flip?: boolean;
}

export interface CenterAlignMateSpec {
  kind: 'center_align';
  /** Axes along which to align movingPart's bbox center onto anchorPart's bbox center (default ['X', 'Y', 'Z']) */
  axes?: MateAxis[];
}

export type MateSpec = CoincidentMateSpec | ConcentricMateSpec | CenterAlignMateSpec;

export interface MateSolution {
  dx: number;
  dy: number;
  dz: number;
  rxDeg: number;
  ryDeg: number;
  rzDeg: number;
  /** Ready-to-pipe `.forma` transform snippet, e.g. `translate(x: 40mm, z: 6mm)` or `rotate(x: 90deg) |> translate(...)` */
  pipeSnippet: string;
  /** Concise human-readable description of the computed mate transform */
  summary: string;
}

// ---------------------------------------------------------------------------
// 3D Vector & Extrinsic XYZ Rotation Math (matching Forma's opRotate exactly)
// ---------------------------------------------------------------------------

type Vec3 = [number, number, number];
type Mat3 = [
  [number, number, number],
  [number, number, number],
  [number, number, number],
];

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

function cleanNumber(value: number, eps = 1e-4): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 1000) / 1000;
  return Math.abs(rounded) < eps ? 0 : rounded;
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

function sub3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function add3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function scale3(v: Vec3, s: number): Vec3 {
  return [v[0] * s, v[1] * s, v[2] * s];
}

function norm3(v: Vec3): number {
  return Math.hypot(v[0], v[1], v[2]);
}

function normalize3(v: Vec3, fallback: Vec3 = [0, 0, 1]): Vec3 {
  const len = norm3(v);
  if (len < 1e-12) return fallback;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function axisToVec(axis: MateAxis): Vec3 {
  switch (axis) {
    case 'X':
      return [1, 0, 0];
    case 'Y':
      return [0, 1, 0];
    case 'Z':
      return [0, 0, 1];
  }
}

function mat3MulVec(m: Mat3, v: Vec3): Vec3 {
  return [
    m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
    m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
    m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
  ];
}

/**
 * Build the exact 3x3 rotation matrix applied by Forma's `rotate(x: rxDeg, y: ryDeg, z: rzDeg)`:
 * Rx(rx) first, then Ry(ry), then Rz(rz) around the world origin `[0, 0, 0]`,
 * i.e. `R = Rz(rz) * Ry(ry) * Rx(rx)`.
 */
function buildFormaRotationMatrix(rxDeg: number, ryDeg: number, rzDeg: number): Mat3 {
  const ax = rxDeg * DEG2RAD;
  const ay = ryDeg * DEG2RAD;
  const az = rzDeg * DEG2RAD;

  const cx = Math.cos(ax);
  const sx = Math.sin(ax);
  const cy = Math.cos(ay);
  const sy = Math.sin(ay);
  const cz = Math.cos(az);
  const sz = Math.sin(az);

  return [
    [cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx],
    [sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx],
    [-sy, cy * sx, cy * cx],
  ];
}

/** Build Rodrigues rotation matrix for unit axis `k` and angle `rad`. */
function rodriguesMatrix(k: Vec3, rad: number): Mat3 {
  const [kx, ky, kz] = normalize3(k);
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const t = 1 - c;

  return [
    [t * kx * kx + c, t * kx * ky - s * kz, t * kx * kz + s * ky],
    [t * kx * ky + s * kz, t * ky * ky + c, t * ky * kz - s * kx],
    [t * kx * kz - s * ky, t * ky * kz + s * kx, t * kz * kz + c],
  ];
}

/**
 * Decompose an SO(3) rotation matrix into Forma extrinsic XYZ Euler degrees
 * matching `R = Rz(rz) * Ry(ry) * Rx(rx)`.
 */
function decomposeFormaEulerDeg(m: Mat3): { rxDeg: number; ryDeg: number; rzDeg: number } {
  const sinY = clamp(-m[2][0], -1, 1);
  const ry = Math.asin(sinY);
  const cosY = Math.cos(ry);

  let rx: number;
  let rz: number;

  if (Math.abs(cosY) > 1e-6) {
    rx = Math.atan2(m[2][1], m[2][2]);
    rz = Math.atan2(m[1][0], m[0][0]);
  } else if (sinY > 0) {
    // ry = +90deg -> sin(rx - rz) = m[0][1], cos(rx - rz) = m[1][1]
    rz = 0;
    rx = Math.atan2(m[0][1], m[1][1]);
  } else {
    // ry = -90deg -> -sin(rx + rz) = m[0][1], cos(rx + rz) = m[1][1]
    rz = 0;
    rx = Math.atan2(-m[0][1], m[1][1]);
  }

  let rxDeg = cleanNumber(rx * RAD2DEG);
  let ryDeg = cleanNumber(ry * RAD2DEG);
  let rzDeg = cleanNumber(rz * RAD2DEG);

  // Canonicalize Rz(±180) * Rx(±180) === Ry(180) into a clean single-axis rotation
  if (Math.abs(Math.abs(rxDeg) - 180) < 1e-4 && ryDeg === 0 && Math.abs(Math.abs(rzDeg) - 180) < 1e-4) {
    rxDeg = 0;
    ryDeg = 180;
    rzDeg = 0;
  }

  return { rxDeg, ryDeg, rzDeg };
}

/**
 * Compute minimal rotation aligning unit vector `from` onto unit vector `to`,
 * expressed as Forma's `(rxDeg, ryDeg, rzDeg)` and corresponding exact matrix.
 */
function computeAlignRotation(
  from: Vec3,
  to: Vec3
): { rxDeg: number; ryDeg: number; rzDeg: number; matrix: Mat3 } {
  const u = normalize3(from);
  const v = normalize3(to);
  const d = clamp(dot3(u, v), -1, 1);

  if (d > 1 - 1e-6) {
    return {
      rxDeg: 0,
      ryDeg: 0,
      rzDeg: 0,
      matrix: [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
    };
  }

  let rotMat: Mat3;
  if (d < -1 + 1e-6) {
    // 180-degree flip: prefer a clean cardinal axis perpendicular to u
    let perp: Vec3;
    if (Math.abs(u[0]) < 0.9) {
      perp = normalize3(cross3(u, [1, 0, 0]));
    } else {
      perp = normalize3(cross3(u, [0, 1, 0]));
    }
    // Snap perp to exact cardinal axis if virtually aligned (e.g. [0,0,±1] -> rotate(x: 180deg))
    if (Math.abs(u[0]) < 1e-6) perp = [1, 0, 0];
    else if (Math.abs(u[1]) < 1e-6) perp = [0, 1, 0];
    else if (Math.abs(u[2]) < 1e-6) perp = [0, 0, 1];
    rotMat = rodriguesMatrix(perp, Math.PI);
  } else {
    const axis = normalize3(cross3(u, v));
    const angle = Math.acos(d);
    rotMat = rodriguesMatrix(axis, angle);
  }

  const { rxDeg, ryDeg, rzDeg } = decomposeFormaEulerDeg(rotMat);
  const exactMat = buildFormaRotationMatrix(rxDeg, ryDeg, rzDeg);
  return { rxDeg, ryDeg, rzDeg, matrix: exactMat };
}

// ---------------------------------------------------------------------------
// Face & Cylinder Geometry Helpers
// ---------------------------------------------------------------------------

function resolveFace(part: TessellatedPart, ref: FaceRef): FaceMeta {
  if (typeof ref === 'number') {
    const found = part.faces.find((f) => f.index === ref) ?? part.faces[ref];
    if (!found) {
      throw new Error(
        `Face index ${ref} not found on part "${part.name}" (${part.faces.length} faces available).`
      );
    }
    return found;
  }
  return ref;
}

function getBBoxCenter(part: TessellatedPart): Vec3 {
  const { min, max } = part.bbox;
  return [
    (min[0] + max[0]) * 0.5,
    (min[1] + max[1]) * 0.5,
    (min[2] + max[2]) * 0.5,
  ];
}

function snapToCardinalIfClose(v: Vec3, cosTol = 1e-4): Vec3 {
  const u = normalize3(v);
  const cardinals: Vec3[] = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
  ];
  for (const c of cardinals) {
    if (dot3(u, c) > 1 - cosTol) {
      return c;
    }
  }
  return u;
}

/**
 * Infer the axis direction of a cylindrical/conical face from its tessellated
 * triangle normals (all normals on a cylinder are perpendicular to its axis).
 * Returns null if mesh normals are unavailable or degenerate.
 */
function inferCylinderAxisFromMesh(part: TessellatedPart, face: FaceMeta): Vec3 | null {
  if (
    face.triCount < 2 ||
    part.indices.length < (face.triStart + face.triCount) * 3 ||
    part.normals.length < 3
  ) {
    return null;
  }

  // Collect representative unit normals across this face's triangles
  const samples: Vec3[] = [];
  const step = Math.max(1, Math.floor(face.triCount / 24));
  for (let t = face.triStart; t < face.triStart + face.triCount; t += step) {
    const idx = part.indices[t * 3];
    const base = idx * 3;
    if (base + 2 >= part.normals.length) continue;
    const n: Vec3 = [part.normals[base], part.normals[base + 1], part.normals[base + 2]];
    const len = norm3(n);
    if (len > 1e-6) {
      samples.push([n[0] / len, n[1] / len, n[2] / len]);
    }
  }

  if (samples.length < 2) return null;

  let acc: Vec3 = [0, 0, 0];
  let refDir: Vec3 | null = null;
  let maxCrossLen = 0;

  for (let i = 0; i < samples.length; i++) {
    for (let j = i + 1; j < samples.length; j++) {
      const c = cross3(samples[i], samples[j]);
      const len = norm3(c);
      if (len < 0.05) continue;
      if (len > maxCrossLen) maxCrossLen = len;
      const dir: Vec3 = [c[0] / len, c[1] / len, c[2] / len];
      if (!refDir) {
        refDir = dir;
        acc = scale3(dir, len);
      } else {
        const sign = dot3(dir, refDir) >= 0 ? 1 : -1;
        acc = add3(acc, scale3(dir, sign * len));
      }
    }
  }

  if (maxCrossLen < 0.05 || norm3(acc) < 1e-6) return null;

  // Canonicalize axis sign so dominant component is positive
  let axis = snapToCardinalIfClose(acc);
  const absX = Math.abs(axis[0]);
  const absY = Math.abs(axis[1]);
  const absZ = Math.abs(axis[2]);
  if (
    (absZ >= absX && absZ >= absY && axis[2] < 0) ||
    (absY >= absX && absY > absZ && axis[1] < 0) ||
    (absX > absY && absX > absZ && axis[0] < 0)
  ) {
    axis = scale3(axis, -1);
  }
  return axis;
}

function inferFaceAxis(part: TessellatedPart, face: FaceMeta): Vec3 {
  const gt = face.geomType.toUpperCase();
  if (gt.includes('CYL') || gt.includes('CONE') || gt.includes('TOR')) {
    const meshAxis = inferCylinderAxisFromMesh(part, face);
    if (meshAxis) return meshAxis;
  }
  if (gt === 'PLANE' || gt === 'PLAN') {
    return snapToCardinalIfClose(face.normal);
  }
  // Fallback for synthetic FaceMeta fixtures without triangle buffers
  if (face.semantic === 'top' || face.semantic === 'bottom') return [0, 0, 1];
  if (face.semantic === 'front' || face.semantic === 'back') return [0, 1, 0];
  if (face.semantic === 'left' || face.semantic === 'right') return [1, 0, 0];
  if (norm3(face.normal) > 1e-6) return snapToCardinalIfClose(face.normal);
  return [0, 0, 1];
}

// ---------------------------------------------------------------------------
// Pipe Code Formatting
// ---------------------------------------------------------------------------

function formatPipeSnippet(
  dx: number,
  dy: number,
  dz: number,
  rxDeg: number,
  ryDeg: number,
  rzDeg: number
): string {
  const rParts: string[] = [];
  if (rxDeg !== 0) rParts.push(`x: ${rxDeg}deg`);
  if (ryDeg !== 0) rParts.push(`y: ${ryDeg}deg`);
  if (rzDeg !== 0) rParts.push(`z: ${rzDeg}deg`);

  const tParts: string[] = [];
  if (dx !== 0) tParts.push(`x: ${dx}mm`);
  if (dy !== 0) tParts.push(`y: ${dy}mm`);
  if (dz !== 0) tParts.push(`z: ${dz}mm`);

  const stages: string[] = [];
  if (rParts.length > 0) stages.push(`rotate(${rParts.join(', ')})`);
  if (tParts.length > 0) stages.push(`translate(${tParts.join(', ')})`);

  return stages.join(' |> ');
}

function formatTransformSummary(
  dx: number,
  dy: number,
  dz: number,
  rxDeg: number,
  ryDeg: number,
  rzDeg: number
): string {
  const bits: string[] = [];
  if (rxDeg !== 0) bits.push(`Rx ${rxDeg}°`);
  if (ryDeg !== 0) bits.push(`Ry ${ryDeg}°`);
  if (rzDeg !== 0) bits.push(`Rz ${rzDeg}°`);
  if (dx !== 0) bits.push(`Δx ${dx}mm`);
  if (dy !== 0) bits.push(`Δy ${dy}mm`);
  if (dz !== 0) bits.push(`Δz ${dz}mm`);
  return bits.length > 0 ? bits.join(', ') : 'already aligned';
}

// ---------------------------------------------------------------------------
// Mate Solvers
// ---------------------------------------------------------------------------

function solveCoincident(
  movingPart: TessellatedPart,
  anchorPart: TessellatedPart,
  spec: CoincidentMateSpec
): MateSolution {
  const mFace = resolveFace(movingPart, spec.movingFace);
  const aFace = resolveFace(anchorPart, spec.anchorFace);

  const nMoving = normalize3(mFace.normal);
  const nAnchor = normalize3(aFace.normal);
  const flip = Boolean(spec.flip);
  const offsetMm = spec.offsetMm ?? 0;

  // Anti-aligned by default (face-to-face contact); aligned when flipped (coplanar flush)
  const targetNormal: Vec3 = flip ? nAnchor : scale3(nAnchor, -1);
  const { rxDeg, ryDeg, rzDeg, matrix } = computeAlignRotation(nMoving, targetNormal);

  const cMoving: Vec3 = [mFace.centroid[0], mFace.centroid[1], mFace.centroid[2]];
  const cAnchor: Vec3 = [aFace.centroid[0], aFace.centroid[1], aFace.centroid[2]];
  const targetPlanePoint = add3(cAnchor, scale3(nAnchor, offsetMm));

  // Position of movingFace centroid after Forma's `rotate(...)` around world origin [0, 0, 0]
  const rotatedMovingCentroid = mat3MulVec(matrix, cMoving);

  let delta: Vec3;
  if (spec.alignCenters) {
    // Full 3D face-centroid-to-face-centroid snap
    delta = sub3(targetPlanePoint, rotatedMovingCentroid);
  } else {
    // SolidWorks plane-to-plane coincident:
    // Pivot movingFace around its own centroid (cMoving - rotatedMovingCentroid),
    // then slide strictly along nAnchor to sit flush on targetPlanePoint.
    const pivotCompensation = sub3(cMoving, rotatedMovingCentroid);
    const normalGap = dot3(sub3(targetPlanePoint, cMoving), nAnchor);
    const normalSlide = scale3(nAnchor, normalGap);
    delta = add3(pivotCompensation, normalSlide);
  }

  const dx = cleanNumber(delta[0]);
  const dy = cleanNumber(delta[1]);
  const dz = cleanNumber(delta[2]);
  const pipeSnippet = formatPipeSnippet(dx, dy, dz, rxDeg, ryDeg, rzDeg);
  const modeLabel = flip ? 'flush (aligned)' : 'face-to-face';
  const offsetNote = offsetMm !== 0 ? `, offset ${cleanNumber(offsetMm)}mm` : '';
  const summary = `Coincident (${modeLabel}${offsetNote}): "${movingPart.name}" face #${mFace.index} -> "${anchorPart.name}" face #${aFace.index} (${formatTransformSummary(dx, dy, dz, rxDeg, ryDeg, rzDeg)})`;

  return { dx, dy, dz, rxDeg, ryDeg, rzDeg, pipeSnippet, summary };
}

function solveConcentric(
  movingPart: TessellatedPart,
  anchorPart: TessellatedPart,
  spec: ConcentricMateSpec
): MateSolution {
  const mFace = spec.movingFace !== undefined ? resolveFace(movingPart, spec.movingFace) : null;
  const aFace = spec.anchorFace !== undefined ? resolveFace(anchorPart, spec.anchorFace) : null;

  const pMoving: Vec3 = mFace
    ? [mFace.centroid[0], mFace.centroid[1], mFace.centroid[2]]
    : getBBoxCenter(movingPart);
  const pAnchor: Vec3 = aFace
    ? [aFace.centroid[0], aFace.centroid[1], aFace.centroid[2]]
    : getBBoxCenter(anchorPart);

  let movingAxis: Vec3;
  let anchorAxis: Vec3;

  if (spec.axis) {
    const fixed = axisToVec(spec.axis);
    movingAxis = fixed;
    anchorAxis = fixed;
  } else if (mFace && aFace) {
    movingAxis = inferFaceAxis(movingPart, mFace);
    anchorAxis = inferFaceAxis(anchorPart, aFace);
  } else if (aFace) {
    anchorAxis = inferFaceAxis(anchorPart, aFace);
    movingAxis = anchorAxis;
  } else if (mFace) {
    movingAxis = inferFaceAxis(movingPart, mFace);
    anchorAxis = movingAxis;
  } else {
    movingAxis = [0, 0, 1];
    anchorAxis = [0, 0, 1];
  }

  // Pick closer axis polarity unless `flip` is explicitly requested
  const sameDot = dot3(movingAxis, anchorAxis);
  let targetAxis: Vec3;
  if (spec.flip === true) {
    targetAxis = scale3(anchorAxis, -1);
  } else if (spec.flip === false) {
    targetAxis = anchorAxis;
  } else {
    targetAxis = sameDot >= 0 ? anchorAxis : scale3(anchorAxis, -1);
  }

  const { rxDeg, ryDeg, rzDeg, matrix } = computeAlignRotation(movingAxis, targetAxis);

  // Pivot compensation around pMoving, then radial projection perpendicular to anchorAxis
  const rotatedMovingPoint = mat3MulVec(matrix, pMoving);
  const pivotCompensation = sub3(pMoving, rotatedMovingPoint);

  const rawDiff = sub3(pAnchor, pMoving);
  const axialComponent = scale3(anchorAxis, dot3(rawDiff, anchorAxis));
  const radialDiff = sub3(rawDiff, axialComponent);

  const delta = add3(pivotCompensation, radialDiff);

  const dx = cleanNumber(delta[0]);
  const dy = cleanNumber(delta[1]);
  const dz = cleanNumber(delta[2]);
  const pipeSnippet = formatPipeSnippet(dx, dy, dz, rxDeg, ryDeg, rzDeg);

  const axisLabel =
    spec.axis ??
    (Math.abs(anchorAxis[2]) > 0.99
      ? 'Z'
      : Math.abs(anchorAxis[1]) > 0.99
        ? 'Y'
        : Math.abs(anchorAxis[0]) > 0.99
          ? 'X'
          : 'custom');

  const summary = `Concentric (${axisLabel}-axis): "${movingPart.name}" -> "${anchorPart.name}" (${formatTransformSummary(dx, dy, dz, rxDeg, ryDeg, rzDeg)})`;

  return { dx, dy, dz, rxDeg, ryDeg, rzDeg, pipeSnippet, summary };
}

function solveCenterAlign(
  movingPart: TessellatedPart,
  anchorPart: TessellatedPart,
  spec: CenterAlignMateSpec
): MateSolution {
  const mCenter = getBBoxCenter(movingPart);
  const aCenter = getBBoxCenter(anchorPart);
  const axes: MateAxis[] =
    spec.axes && spec.axes.length > 0 ? spec.axes : ['X', 'Y', 'Z'];

  const axisSet = new Set<MateAxis>(axes);
  const dx = axisSet.has('X') ? cleanNumber(aCenter[0] - mCenter[0]) : 0;
  const dy = axisSet.has('Y') ? cleanNumber(aCenter[1] - mCenter[1]) : 0;
  const dz = axisSet.has('Z') ? cleanNumber(aCenter[2] - mCenter[2]) : 0;
  const rxDeg = 0;
  const ryDeg = 0;
  const rzDeg = 0;

  const pipeSnippet = formatPipeSnippet(dx, dy, dz, rxDeg, ryDeg, rzDeg);
  const axesLabel = (['X', 'Y', 'Z'] as const).filter((a) => axisSet.has(a)).join(', ');
  const summary = `Center-align (${axesLabel}): "${movingPart.name}" -> "${anchorPart.name}" (${formatTransformSummary(dx, dy, dz, rxDeg, ryDeg, rzDeg)})`;

  return { dx, dy, dz, rxDeg, ryDeg, rzDeg, pipeSnippet, summary };
}

/**
 * Solve a parametric assembly mate (`coincident`, `concentric`, or `center_align`)
 * between `movingPart` and `anchorPart`, returning exact translation/rotation deltas
 * and a clean `.forma` pipe snippet ready to apply to the moving part.
 */
export function solveAssemblyMate(
  movingPart: TessellatedPart,
  anchorPart: TessellatedPart,
  spec: MateSpec
): MateSolution {
  switch (spec.kind) {
    case 'coincident':
      return solveCoincident(movingPart, anchorPart, spec);
    case 'concentric':
      return solveConcentric(movingPart, anchorPart, spec);
    case 'center_align':
      return solveCenterAlign(movingPart, anchorPart, spec);
  }
}
