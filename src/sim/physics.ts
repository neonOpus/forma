import {
  MATERIALS,
  computeMeshMassProperties,
  resolveMaterialSpec,
  type MaterialId,
} from '../analysis/dfm';
import type { TessellatedPart } from '../kernel/types';
import type { PartMotionTransform } from './motion';

export interface PhysicsConfig {
  /** Initial drop clearance height in mm */
  dropHeightMm: number;
  /** Gravitational acceleration magnitude in mm/s² (Earth = 9810) */
  gravityMmS2: number;
  /** Coefficient of restitution [0..0.98] */
  restitution: number;
  /** Coulomb kinetic/static friction coefficient [0..2] */
  friction: number;
  /** Effective floor tilt angle about world X axis in degrees */
  floorTiltDegX: number;
  /** Effective floor tilt angle about world Y axis in degrees */
  floorTiltDegY: number;
}

export const DEFAULT_PHYSICS_CONFIG: PhysicsConfig = {
  dropHeightMm: 28,
  gravityMmS2: 9810,
  restitution: 0.35,
  friction: 0.55,
  floorTiltDegX: 0,
  floorTiltDegY: 0,
};

export interface StabilityReport {
  status: 'stable' | 'marginal' | 'unstable';
  comMm: [number, number, number];
  supportCenterMm: [number, number, number];
  /** Signed distance in mm from projected COM to support hull edge (+ inside, - outside) */
  marginMm: number;
  /** Max floor tilt angle in degrees before COM overhangs support polygon */
  maxSafeTiltDeg: number;
  supportVertexCount: number;
  summary: string;
}

export interface RigidBodyState {
  partId: string;
  partName: string;
  /** Mass in kg */
  massKg: number;
  /** Inverse mass in 1/kg */
  invMass: number;
  /** Resting center of mass in original CAD world coordinates (mm) */
  restCom: [number, number, number];
  /** Live center of mass position in world coordinates (mm) */
  position: [number, number, number];
  /** Live linear velocity in mm/s */
  velocity: [number, number, number];
  /** Live unit orientation quaternion [x, y, z, w] */
  quaternion: [number, number, number, number];
  /** Live angular velocity in world coordinates (rad/s) */
  angularVelocity: [number, number, number];
  /** Local principal inertia diagonal [Ix, Iy, Iz] in kg·mm² */
  localInertia: [number, number, number];
  /** Inverse local principal inertia diagonal */
  invLocalInertia: [number, number, number];
  /** Sampled body-local collision points relative to restCom (max 64 points) */
  localPoints: Array<[number, number, number]>;
  /** Live world-space AABB min [x, y, z] */
  worldAabbMin: [number, number, number];
  /** Live world-space AABB max [x, y, z] */
  worldAabbMax: [number, number, number];
  /** Resting minimum Z coordinate in original CAD space */
  restMinZ: number;
  /** Sleep state for jitter-free settling */
  sleeping: boolean;
  /** Accumulated quiet time in seconds */
  sleepTimer: number;
}

export interface PhysicsWorld {
  config: PhysicsConfig;
  materialId: MaterialId;
  bodies: RigidBodyState[];
  elapsedSec: number;
  stepCount: number;
  /** Tracks last floor tilt used so live tilt adjustments automatically wake resting bodies */
  lastFloorTiltDegX: number;
  lastFloorTiltDegY: number;
}

type Vec2 = [number, number];
type Vec3 = [number, number, number];
type Quat = [number, number, number, number];

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const MAX_SAMPLE_POINTS = 64;
const SUBSTEPS = 4;
const MAX_DT_SEC = 0.05;
const GROUND_SOLVER_ITERS = 6;
const RESTITUTION_VEL_THRESHOLD = 45; // mm/s below which bounces damp out cleanly
const SLEEP_LIN_SPEED = 3.5; // mm/s
const SLEEP_ANG_SPEED = 0.06; // rad/s
const SLEEP_TIME_SEC = 0.35;

// 26 cardinal + edge-diagonal + corner-diagonal directions for extremal vertex sampling
const EXTREME_DIRS: readonly Vec3[] = (() => {
  const dirs: Vec3[] = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        const len = Math.hypot(dx, dy, dz);
        dirs.push([dx / len, dy / len, dz / len]);
      }
    }
  }
  return dirs;
})();

function cleanZero(n: number): number {
  return !Number.isFinite(n) || Math.abs(n) < 1e-12 ? 0 : n;
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function sanitizeConfig(partial?: Partial<PhysicsConfig>): PhysicsConfig {
  const src = { ...DEFAULT_PHYSICS_CONFIG, ...partial };
  return {
    dropHeightMm: clamp(src.dropHeightMm, 0, 500),
    gravityMmS2: clamp(src.gravityMmS2, 0, 50000),
    restitution: clamp(src.restitution, 0, 0.95),
    friction: clamp(src.friction, 0, 2.0),
    floorTiltDegX: clamp(src.floorTiltDegX, -75, 75),
    floorTiltDegY: clamp(src.floorTiltDegY, -75, 75),
  };
}

// ---------------------------------------------------------------------------
// 2D Convex Hull (Monotone Chain) & Signed Distance for Ground Stability
// ---------------------------------------------------------------------------

function cross2D(o: Vec2, a: Vec2, b: Vec2): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

function computeConvexHull2D(points: Vec2[]): Vec2[] {
  if (points.length === 0) return [];
  const sorted = points
    .filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))
    .slice()
    .sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));

  if (sorted.length === 0) return [];

  // Deduplicate near-coincident points
  const unique: Vec2[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = unique[unique.length - 1];
    const curr = sorted[i];
    if (Math.hypot(curr[0] - prev[0], curr[1] - prev[1]) > 1e-5) {
      unique.push(curr);
    }
  }

  if (unique.length < 3) return unique;

  const lower: Vec2[] = [];
  for (const p of unique) {
    while (lower.length >= 2 && cross2D(lower[lower.length - 2], lower[lower.length - 1], p) <= 1e-9) {
      lower.pop();
    }
    lower.push(p);
  }

  const upper: Vec2[] = [];
  for (let i = unique.length - 1; i >= 0; i--) {
    const p = unique[i];
    while (upper.length >= 2 && cross2D(upper[upper.length - 2], upper[upper.length - 1], p) <= 1e-9) {
      upper.pop();
    }
    upper.push(p);
  }

  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function polygonArea2D(hull: Vec2[]): number {
  let area2 = 0;
  const n = hull.length;
  for (let i = 0; i < n; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % n];
    area2 += a[0] * b[1] - b[0] * a[1];
  }
  return area2 * 0.5;
}

function polygonCentroid2D(hull: Vec2[]): Vec2 {
  const n = hull.length;
  if (n === 0) return [0, 0];
  const area = polygonArea2D(hull);
  if (Math.abs(area) < 1e-9) {
    let sx = 0;
    let sy = 0;
    for (const p of hull) {
      sx += p[0];
      sy += p[1];
    }
    return [sx / n, sy / n];
  }
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < n; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % n];
    const cross = a[0] * b[1] - b[0] * a[1];
    cx += (a[0] + b[0]) * cross;
    cy += (a[1] + b[1]) * cross;
  }
  const factor = 1 / (6 * area);
  return [cx * factor, cy * factor];
}

function distPointToSegment2D(p: Vec2, a: Vec2, b: Vec2): number {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const lenSq = abx * abx + aby * aby;
  if (lenSq < 1e-12) {
    return Math.hypot(p[0] - a[0], p[1] - a[1]);
  }
  const t = clamp(((p[0] - a[0]) * abx + (p[1] - a[1]) * aby) / lenSq, 0, 1);
  const cx = a[0] + t * abx;
  const cy = a[1] + t * aby;
  return Math.hypot(p[0] - cx, p[1] - cy);
}

/**
 * Computes exact signed Euclidean distance from 2D point `p` to the boundary of
 * a CCW convex polygon `hull`. Positive = strictly inside, 0 = on edge, negative = outside.
 */
function signedDistanceToConvexHull2D(p: Vec2, hull: Vec2[]): number {
  const n = hull.length;
  if (n < 3) return 0;

  let inside = true;
  let minInsideDist = Infinity;
  let minOutsideDist = Infinity;

  for (let i = 0; i < n; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % n];
    const ex = b[0] - a[0];
    const ey = b[1] - a[1];
    const edgeLen = Math.hypot(ex, ey);
    if (edgeLen < 1e-12) continue;

    // CCW inward unit normal = (-ey, ex) / edgeLen
    const inDist = ((p[0] - a[0]) * -ey + (p[1] - a[1]) * ex) / edgeLen;
    if (inDist < -1e-9) {
      inside = false;
    }
    if (inDist < minInsideDist) {
      minInsideDist = inDist;
    }

    const segDist = distPointToSegment2D(p, a, b);
    if (segDist < minOutsideDist) {
      minOutsideDist = segDist;
    }
  }

  return inside ? Math.max(0, minInsideDist) : -minOutsideDist;
}

function getPartExtentsZ(part: TessellatedPart): [number, number] {
  const pos = part.positions;
  if (pos && pos.length >= 3) {
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 2; i < pos.length; i += 3) {
      const z = pos[i];
      if (!Number.isFinite(z)) continue;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    if (Number.isFinite(minZ) && Number.isFinite(maxZ)) {
      return [minZ, maxZ];
    }
  }
  if (part.bbox && Number.isFinite(part.bbox.min[2]) && Number.isFinite(part.bbox.max[2])) {
    return [part.bbox.min[2], part.bbox.max[2]];
  }
  return [0, 0];
}

function makeBboxFootprint(parts: TessellatedPart[], zCutoff: number): Vec2[] {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  // Prefer parts touching the ground plane cutoff
  for (const part of parts) {
    const [pMinZ] = getPartExtentsZ(part);
    if (pMinZ <= zCutoff && part.bbox) {
      if (part.bbox.min[0] < minX) minX = part.bbox.min[0];
      if (part.bbox.min[1] < minY) minY = part.bbox.min[1];
      if (part.bbox.max[0] > maxX) maxX = part.bbox.max[0];
      if (part.bbox.max[1] > maxY) maxY = part.bbox.max[1];
    }
  }

  // Fallback to overall assembly bbox if no individual part matched
  if (!Number.isFinite(minX)) {
    for (const part of parts) {
      if (!part.bbox) continue;
      if (part.bbox.min[0] < minX) minX = part.bbox.min[0];
      if (part.bbox.min[1] < minY) minY = part.bbox.min[1];
      if (part.bbox.max[0] > maxX) maxX = part.bbox.max[0];
      if (part.bbox.max[1] > maxY) maxY = part.bbox.max[1];
    }
  }

  if (!Number.isFinite(minX)) {
    return [
      [-0.5, -0.5],
      [0.5, -0.5],
      [0.5, 0.5],
      [-0.5, 0.5],
    ];
  }

  const dx = Math.max(1e-3, maxX - minX);
  const dy = Math.max(1e-3, maxY - minY);
  const x0 = minX;
  const x1 = minX + dx;
  const y0 = minY;
  const y1 = minY + dy;

  return [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
  ];
}

/**
 * Computes static tip-over stability for a single part or multi-part assembly by
 * projecting exact combined Center of Mass onto the 2D ground-contact convex hull.
 */
export function computeStabilityReport(
  parts: TessellatedPart[],
  materialId: MaterialId = 'pla',
): StabilityReport {
  if (!parts || parts.length === 0) {
    return {
      status: 'stable',
      comMm: [0, 0, 0],
      supportCenterMm: [0, 0, 0],
      marginMm: 0,
      maxSafeTiltDeg: 0,
      supportVertexCount: 0,
      summary: 'Build a solid part to evaluate tip-over stability.',
    };
  }

  const mat = MATERIALS[materialId] ?? MATERIALS.pla;

  let totalMass = 0;
  let weightedComX = 0;
  let weightedComY = 0;
  let weightedComZ = 0;
  let globalMinZ = Infinity;
  let globalMaxZ = -Infinity;

  for (const part of parts) {
    const [pMinZ, pMaxZ] = getPartExtentsZ(part);
    if (pMinZ < globalMinZ) globalMinZ = pMinZ;
    if (pMaxZ > globalMaxZ) globalMaxZ = pMaxZ;

    const props = computeMeshMassProperties(part);
    const bboxVol = part.bbox
      ? Math.max(0, part.bbox.size[0] * part.bbox.size[1] * part.bbox.size[2])
      : 0;
    const volMm3 = props.volumeMm3 > 1e-6 ? props.volumeMm3 : Math.max(1e-3, bboxVol);
    const partMat = resolveMaterialSpec(part.material) ?? mat;
    const massGrams = (volMm3 / 1000) * partMat.densityGCm3;

    totalMass += massGrams;
    weightedComX += props.centerOfMass[0] * massGrams;
    weightedComY += props.centerOfMass[1] * massGrams;
    weightedComZ += props.centerOfMass[2] * massGrams;
  }

  if (!Number.isFinite(globalMinZ)) {
    globalMinZ = 0;
    globalMaxZ = 0;
  }

  const comMm: Vec3 =
    totalMass > 0
      ? [
          cleanZero(weightedComX / totalMass),
          cleanZero(weightedComY / totalMass),
          cleanZero(weightedComZ / totalMass),
        ]
      : [0, 0, cleanZero(globalMinZ)];

  const zSpan = Math.max(0, globalMaxZ - globalMinZ);
  const zTol = Math.max(1.5, zSpan * 0.03);
  const zCutoff = globalMinZ + zTol;

  // Gather 2D ground contact points across all part vertices within zTol of globalMinZ
  const rawSupportPts: Vec2[] = [];
  for (const part of parts) {
    const pos = part.positions;
    if (!pos || pos.length < 3) continue;
    for (let i = 0; i + 2 < pos.length; i += 3) {
      const x = pos[i];
      const y = pos[i + 1];
      const z = pos[i + 2];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      if (z <= zCutoff) {
        rawSupportPts.push([x, y]);
      }
    }
  }

  // Deduplicate contact points to get clean support vertex count & convex hull
  const seenKeys = new Set<string>();
  const uniqueSupportPts: Vec2[] = [];
  for (const pt of rawSupportPts) {
    const key = `${Math.round(pt[0] * 1000)},${Math.round(pt[1] * 1000)}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      uniqueSupportPts.push(pt);
    }
  }

  let hull = computeConvexHull2D(uniqueSupportPts);
  let supportVertexCount = uniqueSupportPts.length;

  // Fallback to bbox footprint if fewer than 3 non-collinear contact vertices
  if (hull.length < 3 || Math.abs(polygonArea2D(hull)) < 1e-5) {
    hull = makeBboxFootprint(parts, zCutoff);
    supportVertexCount = hull.length;
  }

  const [scx, scy] = polygonCentroid2D(hull);
  const supportCenterMm: Vec3 = [cleanZero(scx), cleanZero(scy), cleanZero(globalMinZ)];

  const marginMm = cleanZero(signedDistanceToConvexHull2D([comMm[0], comMm[1]], hull));
  const comHeight = Math.max(0.5, comMm[2] - globalMinZ);
  const maxSafeTiltDeg =
    marginMm <= 0 ? 0 : cleanZero(Math.atan2(marginMm, comHeight) * RAD_TO_DEG);

  let status: StabilityReport['status'];
  if (marginMm <= 0 || maxSafeTiltDeg < 10) {
    status = 'unstable';
  } else if (maxSafeTiltDeg < 25) {
    status = 'marginal';
  } else {
    status = 'stable';
  }

  let summary: string;
  if (marginMm <= 0) {
    summary = `COM overhangs base footprint by ${Math.abs(marginMm).toFixed(1)} mm — part will tip over.`;
  } else if (status === 'unstable') {
    summary = `Narrow stance (${marginMm.toFixed(1)} mm margin, tips past ${maxSafeTiltDeg.toFixed(1)}°) — likely to topple.`;
  } else if (status === 'marginal') {
    summary = `Marginal balance (${marginMm.toFixed(1)} mm margin, safe to ${maxSafeTiltDeg.toFixed(1)}°) — widen base or lower COM.`;
  } else {
    summary = `Stable footprint (${marginMm.toFixed(1)} mm COM margin, safe up to ${maxSafeTiltDeg.toFixed(1)}° tilt).`;
  }

  return {
    status,
    comMm,
    supportCenterMm,
    marginMm,
    maxSafeTiltDeg,
    supportVertexCount,
    summary,
  };
}

// ---------------------------------------------------------------------------
// Quaternion & 3x3 Rotation Helpers (zero Three.js dependency, pure fast math)
// ---------------------------------------------------------------------------

function normalizeQuat(q: Quat): Quat {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!Number.isFinite(len) || len < 1e-12) {
    return [0, 0, 0, 1];
  }
  const inv = 1 / len;
  return [q[0] * inv, q[1] * inv, q[2] * inv, q[3] * inv];
}

function mulQuat(a: Quat, b: Quat): Quat {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

/**
 * Integrates quaternion `q` by world-space angular velocity `omega` over `dt`
 * using exact exponential map (unit-preserving for arbitrary speeds).
 */
function integrateQuaternion(q: Quat, omega: Vec3, dt: number): Quat {
  const speed = Math.hypot(omega[0], omega[1], omega[2]);
  const angle = speed * dt;
  if (!Number.isFinite(angle) || angle < 1e-10) {
    return q;
  }
  const half = angle * 0.5;
  const s = Math.sin(half) / speed;
  const dq: Quat = [omega[0] * s, omega[1] * s, omega[2] * s, Math.cos(half)];
  return normalizeQuat(mulQuat(dq, q));
}

/**
 * Builds row-major 3x3 rotation matrix [m00..m22] from unit quaternion [x, y, z, w].
 */
function quatToMat3(q: Quat): [
  number, number, number,
  number, number, number,
  number, number, number,
] {
  const [x, y, z, w] = q;
  const xx = x * x;
  const yy = y * y;
  const zz = z * z;
  const xy = x * y;
  const xz = x * z;
  const yz = y * z;
  const wx = w * x;
  const wy = w * y;
  const wz = w * z;

  return [
    1 - 2 * (yy + zz), 2 * (xy - wz),     2 * (xz + wy),
    2 * (xy + wz),     1 - 2 * (xx + zz), 2 * (yz - wx),
    2 * (xz - wy),     2 * (yz + wx),     1 - 2 * (xx + yy),
  ];
}

/**
 * Computes world-space inverse inertia tensor I_world^-1 = R * diag(invI) * R^T
 * as symmetric 3x3 matrix [i00, i01, i02, i11, i12, i22].
 */
function computeWorldInvInertia(
  m: readonly [number, number, number, number, number, number, number, number, number],
  invI: Vec3,
): [number, number, number, number, number, number] {
  const [ix, iy, iz] = invI;
  const a00 = m[0] * ix;
  const a01 = m[1] * iy;
  const a02 = m[2] * iz;
  const a10 = m[3] * ix;
  const a11 = m[4] * iy;
  const a12 = m[5] * iz;
  const a20 = m[6] * ix;
  const a21 = m[7] * iy;
  const a22 = m[8] * iz;

  return [
    a00 * m[0] + a01 * m[1] + a02 * m[2],
    a00 * m[3] + a01 * m[4] + a02 * m[5],
    a00 * m[6] + a01 * m[7] + a02 * m[8],
    a10 * m[3] + a11 * m[4] + a12 * m[5],
    a10 * m[6] + a11 * m[7] + a12 * m[8],
    a20 * m[6] + a21 * m[7] + a22 * m[8],
  ];
}

function mulSym3Vec3(
  s: readonly [number, number, number, number, number, number],
  vx: number,
  vy: number,
  vz: number,
): Vec3 {
  return [
    s[0] * vx + s[1] * vy + s[2] * vz,
    s[1] * vx + s[3] * vy + s[4] * vz,
    s[2] * vx + s[4] * vy + s[5] * vz,
  ];
}

function computeGravityVector(config: PhysicsConfig): Vec3 {
  const g = config.gravityMmS2;
  const rx = config.floorTiltDegX * DEG_TO_RAD;
  const ry = config.floorTiltDegY * DEG_TO_RAD;
  const cosX = Math.cos(rx);
  const sinX = Math.sin(rx);
  const cosY = Math.cos(ry);
  const sinY = Math.sin(ry);

  // Rotate [0, 0, -g] by Rx(floorTiltDegX) then Ry(floorTiltDegY)
  // After Rx: [0, g * sinX, -g * cosX]
  // After Ry: [-g * cosX * sinY, g * sinX, -g * cosX * cosY]
  return [
    cleanZero(-g * cosX * sinY),
    cleanZero(g * sinX),
    cleanZero(-g * cosX * cosY),
  ];
}

// ---------------------------------------------------------------------------
// Collision Vertex Sampling (up to 64 geometrically representative vertices)
// ---------------------------------------------------------------------------

function sampleCollisionPoints(
  part: TessellatedPart,
  restCom: Vec3,
): Array<[number, number, number]> {
  const pos = part.positions;
  const vertCount = pos ? Math.floor(pos.length / 3) : 0;

  if (vertCount < 4) {
    // Fallback to the 8 corners of the part's bounding box
    const min = part.bbox?.min ?? [restCom[0] - 5, restCom[1] - 5, restCom[2] - 5];
    const max = part.bbox?.max ?? [restCom[0] + 5, restCom[1] + 5, restCom[2] + 5];
    const pts: Vec3[] = [];
    for (const x of [min[0], max[0]]) {
      for (const y of [min[1], max[1]]) {
        for (const z of [min[2], max[2]]) {
          pts.push([x - restCom[0], y - restCom[1], z - restCom[2]]);
        }
      }
    }
    return pts;
  }

  const [pMinZ, pMaxZ] = getPartExtentsZ(part);
  const zSpan = Math.max(0, pMaxZ - pMinZ);
  const zLayerTol = Math.max(0.8, zSpan * 0.03);

  const selected: Vec3[] = [];
  const seenKeys = new Set<string>();

  const tryAdd = (x: number, y: number, z: number): boolean => {
    if (selected.length >= MAX_SAMPLE_POINTS) return false;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
    const key = `${Math.round(x * 200)},${Math.round(y * 200)},${Math.round(z * 200)}`;
    if (seenKeys.has(key)) return false;
    seenKeys.add(key);
    selected.push([x - restCom[0], y - restCom[1], z - restCom[2]]);
    return true;
  };

  // 1. Prioritize exact 2D convex hull of the bottom contact layer so ground stability matches reality
  const bottomPts: Array<{ x: number; y: number; z: number }> = [];
  const topPts: Array<{ x: number; y: number; z: number }> = [];
  for (let i = 0; i < vertCount; i++) {
    const o = i * 3;
    const x = pos[o];
    const y = pos[o + 1];
    const z = pos[o + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    if (z <= pMinZ + zLayerTol) {
      bottomPts.push({ x, y, z });
    } else if (z >= pMaxZ - zLayerTol) {
      topPts.push({ x, y, z });
    }
  }

  const addLayerHull = (layer: Array<{ x: number; y: number; z: number }>, cap: number) => {
    if (layer.length === 0) return;
    const hull2d = computeConvexHull2D(layer.map((p) => [p.x, p.y]));
    const step = Math.max(1, Math.ceil(hull2d.length / cap));
    for (let h = 0; h < hull2d.length; h += step) {
      const [hx, hy] = hull2d[h];
      // Find matching vertex with lowest/exact z
      let bestZ = layer[0].z;
      let bestDist = Infinity;
      for (const lp of layer) {
        const d = (lp.x - hx) * (lp.x - hx) + (lp.y - hy) * (lp.y - hy);
        if (d < bestDist) {
          bestDist = d;
          bestZ = lp.z;
          if (d < 1e-8) break;
        }
      }
      tryAdd(hx, hy, bestZ);
    }
  };

  addLayerHull(bottomPts, 18);
  addLayerHull(topPts, 12);

  // 2. Capture extremal vertices along all 26 3D directions (corners, ridges, cantilevers)
  const bestDot = new Float64Array(EXTREME_DIRS.length).fill(-Infinity);
  const bestIdx = new Int32Array(EXTREME_DIRS.length).fill(-1);

  for (let i = 0; i < vertCount; i++) {
    const o = i * 3;
    const x = pos[o];
    const y = pos[o + 1];
    const z = pos[o + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    for (let d = 0; d < EXTREME_DIRS.length; d++) {
      const dir = EXTREME_DIRS[d];
      const dot = x * dir[0] + y * dir[1] + z * dir[2];
      if (dot > bestDot[d]) {
        bestDot[d] = dot;
        bestIdx[d] = i;
      }
    }
  }

  for (let d = 0; d < EXTREME_DIRS.length && selected.length < MAX_SAMPLE_POINTS; d++) {
    const idx = bestIdx[d];
    if (idx >= 0) {
      const o = idx * 3;
      tryAdd(pos[o], pos[o + 1], pos[o + 2]);
    }
  }

  // 3. Fill remaining budget up to 64 with evenly strided mesh vertices
  if (selected.length < MAX_SAMPLE_POINTS) {
    const remaining = MAX_SAMPLE_POINTS - selected.length;
    const stride = Math.max(1, Math.floor(vertCount / (remaining * 2)));
    for (let i = 0; i < vertCount && selected.length < MAX_SAMPLE_POINTS; i += stride) {
      const o = i * 3;
      tryAdd(pos[o], pos[o + 1], pos[o + 2]);
    }
  }

  return selected;
}

function updateBodyWorldAabb(body: RigidBodyState): void {
  const m = quatToMat3(body.quaternion);
  const [px, py, pz] = body.position;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (const pt of body.localPoints) {
    const lx = pt[0];
    const ly = pt[1];
    const lz = pt[2];
    const wx = px + m[0] * lx + m[1] * ly + m[2] * lz;
    const wy = py + m[3] * lx + m[4] * ly + m[5] * lz;
    const wz = pz + m[6] * lx + m[7] * ly + m[8] * lz;
    if (wx < minX) minX = wx;
    if (wy < minY) minY = wy;
    if (wz < minZ) minZ = wz;
    if (wx > maxX) maxX = wx;
    if (wy > maxY) maxY = wy;
    if (wz > maxZ) maxZ = wz;
  }

  if (!Number.isFinite(minX)) {
    body.worldAabbMin = [px, py, pz];
    body.worldAabbMax = [px, py, pz];
    return;
  }

  body.worldAabbMin = [minX, minY, minZ];
  body.worldAabbMax = [maxX, maxY, maxZ];
}

// ---------------------------------------------------------------------------
// Rigid-Body World Creation & Real-Time Stepping
// ---------------------------------------------------------------------------

/**
 * Initializes a rigid-body drop & tilt physics world for the active CAD parts.
 */
export function createPhysicsWorld(
  parts: TessellatedPart[],
  materialId: MaterialId = 'pla',
  config?: Partial<PhysicsConfig>,
): PhysicsWorld {
  const cfg = sanitizeConfig(config);
  const mat = MATERIALS[materialId] ?? MATERIALS.pla;

  let globalMinZ = Infinity;
  for (const part of parts) {
    const [pMinZ] = getPartExtentsZ(part);
    if (pMinZ < globalMinZ) globalMinZ = pMinZ;
  }
  if (!Number.isFinite(globalMinZ)) globalMinZ = 0;

  // Lift assembly by dropHeightMm above its resting Z, or shift so lowest vertex starts at Z = dropHeightMm if minZ < 0
  const liftZ = globalMinZ < 0 ? cfg.dropHeightMm - globalMinZ : cfg.dropHeightMm;

  const bodies: RigidBodyState[] = parts.map((part) => {
    const props = computeMeshMassProperties(part);
    const [pMinZ] = getPartExtentsZ(part);
    const dx = Math.max(1, part.bbox?.size[0] ?? 10);
    const dy = Math.max(1, part.bbox?.size[1] ?? 10);
    const dz = Math.max(1, part.bbox?.size[2] ?? 10);

    const volMm3 = props.volumeMm3 > 1e-3 ? props.volumeMm3 : Math.max(1, dx * dy * dz);
    const partMat = resolveMaterialSpec(part.material) ?? mat;
    const massKg = Math.max(1e-4, ((volMm3 / 1000) * partMat.densityGCm3) / 1000);

    const minI = massKg * 0.25;
    const Ix = Math.max(minI, (massKg / 12) * (dy * dy + dz * dz));
    const Iy = Math.max(minI, (massKg / 12) * (dx * dx + dz * dz));
    const Iz = Math.max(minI, (massKg / 12) * (dx * dx + dy * dy));

    const restCom: Vec3 = [
      cleanZero(props.centerOfMass[0]),
      cleanZero(props.centerOfMass[1]),
      cleanZero(props.centerOfMass[2]),
    ];

    const localPoints = sampleCollisionPoints(part, restCom);

    const body: RigidBodyState = {
      partId: part.id,
      partName: part.name,
      massKg,
      invMass: 1 / massKg,
      restCom,
      position: [restCom[0], restCom[1], restCom[2] + liftZ],
      velocity: [0, 0, 0],
      quaternion: [0, 0, 0, 1],
      angularVelocity: [0, 0, 0],
      localInertia: [Ix, Iy, Iz],
      invLocalInertia: [1 / Ix, 1 / Iy, 1 / Iz],
      localPoints,
      worldAabbMin: [0, 0, 0],
      worldAabbMax: [0, 0, 0],
      restMinZ: pMinZ,
      sleeping: false,
      sleepTimer: 0,
    };

    updateBodyWorldAabb(body);
    return body;
  });

  return {
    config: cfg,
    materialId,
    bodies,
    elapsedSec: 0,
    stepCount: 0,
    lastFloorTiltDegX: cfg.floorTiltDegX,
    lastFloorTiltDegY: cfg.floorTiltDegY,
  };
}

interface GroundContact {
  rx: number;
  ry: number;
  rz: number;
  pen: number;
  targetVn: number;
  accJn: number;
}

/**
 * Resolves all Z <= 0 floor contacts on a single rigid body with simultaneous
 * normal + Coulomb friction impulses and exact angular torque (r × J).
 */
function resolveGroundContacts(body: RigidBodyState, cfg: PhysicsConfig): boolean {
  const m = quatToMat3(body.quaternion);
  const invIWorld = computeWorldInvInertia(m, body.invLocalInertia);
  const [px, py, pz] = body.position;

  const contacts: GroundContact[] = [];
  let maxPen = 0;

  for (const pt of body.localPoints) {
    const lx = pt[0];
    const ly = pt[1];
    const lz = pt[2];
    const rx = m[0] * lx + m[1] * ly + m[2] * lz;
    const ry = m[3] * lx + m[4] * ly + m[5] * lz;
    const rz = m[6] * lx + m[7] * ly + m[8] * lz;
    const wz = pz + rz;

    if (wz <= 0) {
      const pen = -wz;
      if (pen > maxPen) maxPen = pen;
      // Initial normal velocity at contact point: v_z + (omega × r)_z
      const vn0 =
        body.velocity[2] +
        (body.angularVelocity[0] * ry - body.angularVelocity[1] * rx);
      const targetVn = vn0 < -RESTITUTION_VEL_THRESHOLD ? -cfg.restitution * vn0 : 0;
      contacts.push({ rx, ry, rz, pen, targetVn, accJn: 0 });
    }
  }

  if (contacts.length === 0) {
    return false;
  }

  const invMass = body.invMass;
  const nContacts = contacts.length;

  // Normal impulse solver using simultaneous Jacobi + exact energy line search.
  // Preserves exact symmetry for flat drops while delivering true torque for tipping!
  const trialDjn = new Float64Array(nContacts);
  const errVn = new Float64Array(nContacts);

  for (let iter = 0; iter < GROUND_SOLVER_ITERS; iter++) {
    let sumJ = 0;
    let sumTx = 0;
    let sumTy = 0;
    let sumTz = 0;
    let activeCount = 0;

    for (let k = 0; k < nContacts; k++) {
      const c = contacts[k];
      const vn =
        body.velocity[2] +
        (body.angularVelocity[0] * c.ry - body.angularVelocity[1] * c.rx);
      const err = c.targetVn - vn;
      errVn[k] = err;

      // r × n for n = (0, 0, 1) is (ry, -rx, 0)
      const [ix, iy] = mulSym3Vec3(invIWorld, c.ry, -c.rx, 0);
      // ((I^-1 (r × n)) × r) · n = ix * ry - iy * rx
      const angTerm = ix * c.ry - iy * c.rx;
      const effK = invMass + Math.max(0, angTerm);
      if (effK <= 1e-12) {
        trialDjn[k] = 0;
        continue;
      }

      let djn = err / effK;
      const nextAcc = Math.max(0, c.accJn + djn);
      djn = nextAcc - c.accJn;
      trialDjn[k] = djn;

      if (Math.abs(djn) > 1e-10) {
        activeCount++;
        sumJ += djn;
        sumTx += c.ry * djn;
        sumTy += -c.rx * djn;
      }
    }

    if (activeCount === 0) break;

    const dvz = sumJ * invMass;
    const [dwx, dwy] = mulSym3Vec3(invIWorld, sumTx, sumTy, sumTz);

    let numer = 0;
    let denom = 0;
    for (let k = 0; k < nContacts; k++) {
      const djn = trialDjn[k];
      if (Math.abs(djn) <= 1e-10) continue;
      const c = contacts[k];
      const dvnPred = dvz + (dwx * c.ry - dwy * c.rx);
      numer += djn * errVn[k];
      denom += djn * dvnPred;
    }

    const alpha = denom > 1e-12 ? clamp(numer / denom, 0, 1) : 1 / nContacts;
    if (alpha <= 1e-9) break;

    for (let k = 0; k < nContacts; k++) {
      contacts[k].accJn = Math.max(0, contacts[k].accJn + alpha * trialDjn[k]);
    }

    body.velocity[2] += alpha * dvz;
    body.angularVelocity[0] += alpha * dwx;
    body.angularVelocity[1] += alpha * dwy;
  }

  // Coulomb tangential friction solver with angular coupling (r × J_t)
  const mu = cfg.friction;
  if (mu > 1e-6) {
    const accJtx = new Float64Array(nContacts);
    const accJty = new Float64Array(nContacts);
    const trialJtx = new Float64Array(nContacts);
    const trialJty = new Float64Array(nContacts);
    const errVtx = new Float64Array(nContacts);
    const errVty = new Float64Array(nContacts);

    for (let fIter = 0; fIter < 3; fIter++) {
      let sumJx = 0;
      let sumJy = 0;
      let sumTx = 0;
      let sumTy = 0;
      let sumTz = 0;
      let activeF = 0;

      for (let k = 0; k < nContacts; k++) {
        const c = contacts[k];
        if (c.accJn <= 1e-10) {
          trialJtx[k] = 0;
          trialJty[k] = 0;
          continue;
        }

        // Contact point tangential velocity in XY plane
        const vtx =
          body.velocity[0] +
          (body.angularVelocity[1] * c.rz - body.angularVelocity[2] * c.ry);
        const vty =
          body.velocity[1] +
          (body.angularVelocity[2] * c.rx - body.angularVelocity[0] * c.rz);
        const vtSpeed = Math.hypot(vtx, vty);
        if (vtSpeed < 1e-6) {
          trialJtx[k] = 0;
          trialJty[k] = 0;
          continue;
        }

        const tx = -vtx / vtSpeed;
        const ty = -vty / vtSpeed;

        // r × t where t = (tx, ty, 0): (-rz * ty, rz * tx, rx * ty - ry * tx)
        const rxtX = -c.rz * ty;
        const rxtY = c.rz * tx;
        const rxtZ = c.rx * ty - c.ry * tx;
        const [ix, iy, iz] = mulSym3Vec3(invIWorld, rxtX, rxtY, rxtZ);
        // ((I^-1 (r × t)) × r) · t = (iy * rz - iz * ry)*tx + (iz * rx - ix * rz)*ty
        const angK =
          (iy * c.rz - iz * c.ry) * tx + (iz * c.rx - ix * c.rz) * ty;
        const effKt = invMass + Math.max(0, angK);
        if (effKt <= 1e-12) {
          trialJtx[k] = 0;
          trialJty[k] = 0;
          continue;
        }

        const djMag = vtSpeed / effKt;
        const djx = tx * djMag;
        const djy = ty * djMag;
        const candX = accJtx[k] + djx;
        const candY = accJty[k] + djy;
        const maxJt = mu * c.accJn;
        const candMag = Math.hypot(candX, candY);
        let clampedX = candX;
        let clampedY = candY;
        if (candMag > maxJt && candMag > 1e-12) {
          const scale = maxJt / candMag;
          clampedX *= scale;
          clampedY *= scale;
        }

        const jx = clampedX - accJtx[k];
        const jy = clampedY - accJty[k];
        if (Math.abs(jx) + Math.abs(jy) <= 1e-10) {
          trialJtx[k] = 0;
          trialJty[k] = 0;
          continue;
        }

        trialJtx[k] = jx;
        trialJty[k] = jy;
        errVtx[k] = -vtx;
        errVty[k] = -vty;
        activeF++;

        sumJx += jx;
        sumJy += jy;
        sumTx += -c.rz * jy;
        sumTy += c.rz * jx;
        sumTz += c.rx * jy - c.ry * jx;
      }

      if (activeF === 0) break;

      const dvx = sumJx * invMass;
      const dvy = sumJy * invMass;
      const [dwx, dwy, dwz] = mulSym3Vec3(invIWorld, sumTx, sumTy, sumTz);

      let numer = 0;
      let denom = 0;
      for (let k = 0; k < nContacts; k++) {
        const jx = trialJtx[k];
        const jy = trialJty[k];
        if (Math.abs(jx) + Math.abs(jy) <= 1e-10) continue;
        const c = contacts[k];
        const dvpx = dvx + (dwy * c.rz - dwz * c.ry);
        const dvpy = dvy + (dwz * c.rx - dwx * c.rz);
        numer += jx * errVtx[k] + jy * errVty[k];
        denom += jx * dvpx + jy * dvpy;
      }

      const alpha = denom > 1e-12 ? clamp(numer / denom, 0, 1) : 1 / nContacts;
      if (alpha <= 1e-9) break;

      for (let k = 0; k < nContacts; k++) {
        accJtx[k] += alpha * trialJtx[k];
        accJty[k] += alpha * trialJty[k];
      }

      body.velocity[0] += alpha * dvx;
      body.velocity[1] += alpha * dvy;
      body.angularVelocity[0] += alpha * dwx;
      body.angularVelocity[1] += alpha * dwy;
      body.angularVelocity[2] += alpha * dwz;
    }
  }

  // Hard floor projection: prevent any vertex from tunneling below Z = 0
  if (maxPen > 0) {
    body.position[2] = pz + maxPen;
  }

  return true;
}

/**
 * Clamps any penetrating vertex back onto Z = 0 after pairwise separation.
 */
function clampBodyAboveFloor(body: RigidBodyState): void {
  updateBodyWorldAabb(body);
  if (body.worldAabbMin[2] < 0) {
    const lift = -body.worldAabbMin[2];
    body.position[2] += lift;
    body.worldAabbMin[2] += lift;
    body.worldAabbMax[2] += lift;
    if (body.velocity[2] < 0) {
      body.velocity[2] = 0;
    }
  }
}

/**
 * Resolves part-to-part AABB overlaps via impulse + positional separation so
 * multi-part and stacked assemblies collide and rest cleanly on each other.
 */
function resolvePairwiseAabbCollisions(world: PhysicsWorld): void {
  const bodies = world.bodies;
  const n = bodies.length;
  if (n < 2) return;

  const cfg = world.config;

  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const a = bodies[i];
        const b = bodies[j];
        if (a.sleeping && b.sleeping) continue;

        const ox = Math.min(a.worldAabbMax[0], b.worldAabbMax[0]) - Math.max(a.worldAabbMin[0], b.worldAabbMin[0]);
        if (ox <= 0) continue;
        const oy = Math.min(a.worldAabbMax[1], b.worldAabbMax[1]) - Math.max(a.worldAabbMin[1], b.worldAabbMin[1]);
        if (oy <= 0) continue;
        const oz = Math.min(a.worldAabbMax[2], b.worldAabbMax[2]) - Math.max(a.worldAabbMin[2], b.worldAabbMin[2]);
        if (oz <= 0) continue;

        // Wake resting partner when hit by a moving body
        const relSpeedSq =
          (b.velocity[0] - a.velocity[0]) ** 2 +
          (b.velocity[1] - a.velocity[1]) ** 2 +
          (b.velocity[2] - a.velocity[2]) ** 2;
        if (relSpeedSq > 16) {
          a.sleeping = false;
          a.sleepTimer = 0;
          b.sleeping = false;
          b.sleepTimer = 0;
        }

        // Choose minimum-penetration separating axis; normal points from A toward B
        let axis = 2;
        let overlap = oz;
        if (ox < overlap) {
          overlap = ox;
          axis = 0;
        }
        if (oy < overlap) {
          overlap = oy;
          axis = 1;
        }

        const centerA = 0.5 * (a.worldAabbMin[axis] + a.worldAabbMax[axis]);
        const centerB = 0.5 * (b.worldAabbMin[axis] + b.worldAabbMax[axis]);
        const sign = centerB >= centerA ? 1 : -1;

        // Treat a floor-supported lower body as immovable along downward Z contact so
        // stacked assemblies settle cleanly to sleep instead of micro-jittering.
        const floorPinnedA = axis === 2 && sign > 0 && a.worldAabbMin[2] <= 0.1;
        const floorPinnedB = axis === 2 && sign < 0 && b.worldAabbMin[2] <= 0.1;
        const effInvMassA = floorPinnedA ? 0 : a.invMass;
        const effInvMassB = floorPinnedB ? 0 : b.invMass;
        const effInvMassSum = effInvMassA + effInvMassB;
        if (effInvMassSum <= 1e-12) continue;

        const vn = (b.velocity[axis] - a.velocity[axis]) * sign;
        if (vn < 0) {
          const e = vn < -RESTITUTION_VEL_THRESHOLD ? cfg.restitution * 0.6 : 0;
          const jn = (-(1 + e) * vn) / effInvMassSum;

          a.velocity[axis] -= jn * effInvMassA * sign;
          b.velocity[axis] += jn * effInvMassB * sign;

          // Tangential friction along the two non-normal axes
          if (cfg.friction > 1e-6) {
            const t1 = (axis + 1) % 3;
            const t2 = (axis + 2) % 3;
            const rvt1 = b.velocity[t1] - a.velocity[t1];
            const rvt2 = b.velocity[t2] - a.velocity[t2];
            const rvtMag = Math.hypot(rvt1, rvt2);
            if (rvtMag > 1e-5) {
              const jt = Math.min(rvtMag / effInvMassSum, cfg.friction * jn);
              const fx = (rvt1 / rvtMag) * jt;
              const fy = (rvt2 / rvtMag) * jt;
              a.velocity[t1] += fx * effInvMassA;
              a.velocity[t2] += fy * effInvMassA;
              b.velocity[t1] -= fx * effInvMassB;
              b.velocity[t2] -= fy * effInvMassB;
            }
          }
        }

        // Positional separation using effective floor-pinned inverse masses
        const shareA = effInvMassA / effInvMassSum;
        const shareB = effInvMassB / effInvMassSum;

        a.position[axis] -= sign * overlap * shareA;
        b.position[axis] += sign * overlap * shareB;

        clampBodyAboveFloor(a);
        clampBodyAboveFloor(b);
      }
    }
  }
}

/**
 * Advances the rigid-body simulation by `dtSec` seconds using sub-stepped
 * symplectic integration, multi-point ground contact impulses, Coulomb friction,
 * torque-driven tip-over, and pairwise AABB collision resolution.
 */
export function stepPhysicsWorld(world: PhysicsWorld, dtSec: number): void {
  if (!world || world.bodies.length === 0) return;
  if (!Number.isFinite(dtSec) || dtSec <= 0) return;

  const clampedDt = Math.min(MAX_DT_SEC, dtSec);
  const subDt = clampedDt / SUBSTEPS;
  const cfg = world.config;

  // Wake sleeping bodies if floor tilt changed interactively
  if (
    Math.abs(cfg.floorTiltDegX - world.lastFloorTiltDegX) > 1e-4 ||
    Math.abs(cfg.floorTiltDegY - world.lastFloorTiltDegY) > 1e-4
  ) {
    world.lastFloorTiltDegX = cfg.floorTiltDegX;
    world.lastFloorTiltDegY = cfg.floorTiltDegY;
    for (const body of world.bodies) {
      body.sleeping = false;
      body.sleepTimer = 0;
    }
  }

  const gVec = computeGravityVector(cfg);
  const linDamp = Math.exp(-0.22 * subDt);
  const angDamp = Math.exp(-0.75 * subDt);

  for (let sub = 0; sub < SUBSTEPS; sub++) {
    const bodyTouchedGround = new Uint8Array(world.bodies.length);

    for (let i = 0; i < world.bodies.length; i++) {
      const body = world.bodies[i];
      if (body.sleeping) continue;

      // Apply gravity & gentle air damping
      body.velocity[0] = (body.velocity[0] + gVec[0] * subDt) * linDamp;
      body.velocity[1] = (body.velocity[1] + gVec[1] * subDt) * linDamp;
      body.velocity[2] = (body.velocity[2] + gVec[2] * subDt) * linDamp;

      body.angularVelocity[0] *= angDamp;
      body.angularVelocity[1] *= angDamp;
      body.angularVelocity[2] *= angDamp;

      // Clamp extreme angular velocity for absolute numerical stability
      const angSpeed = Math.hypot(
        body.angularVelocity[0],
        body.angularVelocity[1],
        body.angularVelocity[2],
      );
      const maxAngSpeed = 40; // rad/s
      if (angSpeed > maxAngSpeed) {
        const s = maxAngSpeed / angSpeed;
        body.angularVelocity[0] *= s;
        body.angularVelocity[1] *= s;
        body.angularVelocity[2] *= s;
      }

      // Integrate pose
      body.position[0] += body.velocity[0] * subDt;
      body.position[1] += body.velocity[1] * subDt;
      body.position[2] += body.velocity[2] * subDt;
      body.quaternion = integrateQuaternion(body.quaternion, body.angularVelocity, subDt);

      // Ground plane contact detection & impulse response
      const hitFloor = resolveGroundContacts(body, cfg);
      if (hitFloor) {
        bodyTouchedGround[i] = 1;
      }
      updateBodyWorldAabb(body);
    }

    // Multi-part collision separation
    resolvePairwiseAabbCollisions(world);

    // Update sleep timers & guard finite state
    for (let i = 0; i < world.bodies.length; i++) {
      const body = world.bodies[i];
      if (body.sleeping) continue;

      // Guard against any numerical anomaly
      for (let a = 0; a < 3; a++) {
        if (!Number.isFinite(body.position[a])) body.position[a] = body.restCom[a];
        if (!Number.isFinite(body.velocity[a])) body.velocity[a] = 0;
        if (!Number.isFinite(body.angularVelocity[a])) body.angularVelocity[a] = 0;
      }

      const linSpeed = Math.hypot(body.velocity[0], body.velocity[1], body.velocity[2]);
      const angSpeed = Math.hypot(
        body.angularVelocity[0],
        body.angularVelocity[1],
        body.angularVelocity[2],
      );

      // Check if supported either by floor or resting tightly on another body
      let supported = bodyTouchedGround[i] === 1 || body.worldAabbMin[2] <= 0.35;
      if (!supported) {
        for (let j = 0; j < world.bodies.length; j++) {
          if (i === j) continue;
          const other = world.bodies[j];
          const overlapXY =
            body.worldAabbMin[0] <= other.worldAabbMax[0] &&
            body.worldAabbMax[0] >= other.worldAabbMin[0] &&
            body.worldAabbMin[1] <= other.worldAabbMax[1] &&
            body.worldAabbMax[1] >= other.worldAabbMin[1];
          if (
            overlapXY &&
            Math.abs(body.worldAabbMin[2] - other.worldAabbMax[2]) <= 0.5
          ) {
            supported = true;
            break;
          }
        }
      }

      if (supported && linSpeed < SLEEP_LIN_SPEED && angSpeed < SLEEP_ANG_SPEED) {
        body.sleepTimer += subDt;
        if (body.sleepTimer >= SLEEP_TIME_SEC) {
          body.sleeping = true;
          body.velocity = [0, 0, 0];
          body.angularVelocity = [0, 0, 0];
        }
      } else {
        body.sleepTimer = 0;
      }
    }
  }

  world.elapsedSec += clampedDt;
  world.stepCount += 1;
}

/**
 * Converts live rigid-body poses into `Viewport3D`'s `PartMotionTransform` map
 * around each part's resting center of mass pivot.
 */
export function getPhysicsMotionTransforms(
  world: PhysicsWorld,
): Record<string, PartMotionTransform> {
  const transforms: Record<string, PartMotionTransform> = {};
  if (!world) return transforms;

  for (const body of world.bodies) {
    let [qx, qy, qz, qw] = normalizeQuat(body.quaternion);
    // Use canonical hemisphere qw >= 0 so extracted angle is always shortest path [0, pi]
    if (qw < 0) {
      qx = -qx;
      qy = -qy;
      qz = -qz;
      qw = -qw;
    }

    const wClamped = clamp(qw, -1, 1);
    const angle = 2 * Math.acos(wClamped);
    const sinHalf = Math.sqrt(Math.max(0, 1 - wClamped * wClamped));

    let rotationAxis: Vec3;
    let rotationAngleRad: number;

    if (sinHalf < 1e-6 || !Number.isFinite(angle)) {
      rotationAxis = [0, 0, 1];
      rotationAngleRad = 0;
    } else {
      const invS = 1 / sinHalf;
      const ax = qx * invS;
      const ay = qy * invS;
      const az = qz * invS;
      const aLen = Math.hypot(ax, ay, az);
      rotationAxis =
        aLen > 1e-9
          ? [cleanZero(ax / aLen), cleanZero(ay / aLen), cleanZero(az / aLen)]
          : [0, 0, 1];
      rotationAngleRad = cleanZero(angle);
    }

    transforms[body.partName] = {
      partName: body.partName,
      translation: [
        cleanZero(body.position[0] - body.restCom[0]),
        cleanZero(body.position[1] - body.restCom[1]),
        cleanZero(body.position[2] - body.restCom[2]),
      ],
      pivot: [
        cleanZero(body.restCom[0]),
        cleanZero(body.restCom[1]),
        cleanZero(body.restCom[2]),
      ],
      rotationAxis,
      rotationAngleRad,
    };
  }

  return transforms;
}

/**
 * Returns true when every rigid body in the simulation has come to rest.
 */
export function isPhysicsWorldSettled(world: PhysicsWorld): boolean {
  if (!world || world.bodies.length === 0) return true;
  return world.bodies.every((b) => b.sleeping);
}
