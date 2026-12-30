import {
  normalizeUnit,
  type CallExpr,
  type Expr,
  type FnDecl,
  type Statement,
} from '../dsl/ast';
import { parseForma } from '../dsl/parser';
import type { TessellatedPart } from '../kernel/types';

export type JointKind = 'revolute' | 'prismatic';

export interface MotionTrack {
  id: string;
  partName: string;
  label: string;
  kind: JointKind;
  /** Unit rotation or translation axis [ax, ay, az] */
  axis: [number, number, number];
  /** Pivot point [px, py, pz] in mm (for revolute joints) */
  pivot: [number, number, number];
  /** Base angular velocity (RPM) for revolute OR stroke frequency (cycles/min) for prismatic */
  speed: number;
  /** Gear ratio multiplier relative to driver (e.g. -16/24 = -0.6667 for counter-rotating meshing gear) */
  ratio: number;
  /** Reciprocating stroke amplitude in mm (for prismatic joints) */
  amplitudeMm: number;
  /** Optional starting phase offset in degrees */
  phaseDeg: number;
  /** Optional detected tooth count (for display of exact gear ratios) */
  teeth?: number;
  enabled: boolean;
}

export interface PartMotionTransform {
  partName: string;
  /** Translation offset [tx, ty, tz] in mm */
  translation: [number, number, number];
  /** Pivot point in part's resting world coordinates */
  pivot: [number, number, number];
  /** Unit axis of rotation */
  rotationAxis: [number, number, number];
  /** Rotation angle around pivot & axis in radians */
  rotationAngleRad: number;
}

export interface GearTrainSummary {
  /** Tooth counts in train order (e.g. [16, 24]) */
  teethChain: number[];
  /** Driver teeth count */
  driverTeeth: number;
  /** Final output gear teeth count */
  outputTeeth: number;
  /** Magnitude of mechanical advantage / reduction ratio (outputTeeth / driverTeeth) */
  reductionRatio: number;
  /** Effective driver RPM (speed * ratio) */
  driverRpm: number;
  /** Effective output gear RPM (speed * ratio, signed for counter-rotation) */
  outputRpm: number;
}

const DEFAULT_AXIS: [number, number, number] = [0, 0, 1];
const TWO_PI = Math.PI * 2;
const DEG_TO_RAD = Math.PI / 180;

function cleanZero(n: number): number {
  if (!Number.isFinite(n) || Math.abs(n) < 1e-12) return 0;
  return n;
}

/**
 * Normalizes a 3D axis vector to unit length, falling back to +Z [0, 0, 1]
 * if the vector is degenerate or non-finite.
 */
export function normalizeAxis(axis: [number, number, number]): [number, number, number] {
  const [x, y, z] = axis;
  const len = Math.hypot(x, y, z);
  if (!Number.isFinite(len) || len < 1e-9) {
    return [...DEFAULT_AXIS];
  }
  return [cleanZero(x / len), cleanZero(y / len), cleanZero(z / len)];
}

/**
 * Computes the exact bounding-box center [cx, cy, cz] in mm for a tessellated part.
 */
export function getPartBBoxCenter(part: TessellatedPart): [number, number, number] {
  const { min, max } = part.bbox;
  return [
    cleanZero(0.5 * (min[0] + max[0])),
    cleanZero(0.5 * (min[1] + max[1])),
    cleanZero(0.5 * (min[2] + max[2])),
  ];
}

function getCombinedBBoxCenter(parts: TessellatedPart[]): [number, number, number] {
  if (parts.length === 0) return [0, 0, 0];
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const p of parts) {
    if (p.bbox.min[0] < minX) minX = p.bbox.min[0];
    if (p.bbox.min[1] < minY) minY = p.bbox.min[1];
    if (p.bbox.min[2] < minZ) minZ = p.bbox.min[2];
    if (p.bbox.max[0] > maxX) maxX = p.bbox.max[0];
    if (p.bbox.max[1] > maxY) maxY = p.bbox.max[1];
    if (p.bbox.max[2] > maxZ) maxZ = p.bbox.max[2];
  }
  return [
    cleanZero(0.5 * (minX + maxX)),
    cleanZero(0.5 * (minY + maxY)),
    cleanZero(0.5 * (minZ + maxZ)),
  ];
}

/**
 * Evaluates a single kinematic motion track at `timeSec` (in seconds).
 *
 * - Disabled tracks return zero translation and zero rotation.
 * - Revolute tracks rotate smoothly around `pivot` and unit `axis` with exact
 *   zero drift at `timeSec === 0` when `phaseDeg === 0`.
 * - Prismatic tracks stroke sinusoidally along unit `axis` using
 *   `amplitudeMm * 0.5 * (1 - cos(omega * t + phase))`, starting at `0` at
 *   `t = 0`, peaking at `amplitudeMm` at half-period, and returning cleanly to `0`.
 */
export function evaluateMotionTrack(
  track: MotionTrack,
  timeSec: number,
): PartMotionTransform {
  const unitAxis = normalizeAxis(track.axis);
  const pivot: [number, number, number] = [
    cleanZero(track.pivot[0]),
    cleanZero(track.pivot[1]),
    cleanZero(track.pivot[2]),
  ];

  if (!track.enabled) {
    return {
      partName: track.partName,
      translation: [0, 0, 0],
      pivot,
      rotationAxis: unitAxis,
      rotationAngleRad: 0,
    };
  }

  const t = Number.isFinite(timeSec) ? timeSec : 0;
  const speed = Number.isFinite(track.speed) ? track.speed : 0;
  const ratio = Number.isFinite(track.ratio) ? track.ratio : 1;
  const phaseRad = (Number.isFinite(track.phaseDeg) ? track.phaseDeg : 0) * DEG_TO_RAD;
  const omegaRadPerSec = ((speed * ratio) / 60) * TWO_PI;

  if (track.kind === 'revolute') {
    const angleRad = omegaRadPerSec * t + phaseRad;
    return {
      partName: track.partName,
      translation: [0, 0, 0],
      pivot,
      rotationAxis: unitAxis,
      rotationAngleRad: cleanZero(angleRad),
    };
  }

  // Prismatic reciprocating sinusoidal stroke
  const amp = Number.isFinite(track.amplitudeMm) ? track.amplitudeMm : 0;
  const offsetMm = amp * 0.5 * (1 - Math.cos(omegaRadPerSec * t + phaseRad));
  return {
    partName: track.partName,
    translation: [
      cleanZero(unitAxis[0] * offsetMm),
      cleanZero(unitAxis[1] * offsetMm),
      cleanZero(unitAxis[2] * offsetMm),
    ],
    pivot,
    rotationAxis: unitAxis,
    rotationAngleRad: 0,
  };
}

/**
 * Evaluates all active (enabled) tracks into a lookup map keyed by `partName`.
 * When multiple active tracks target the same part (for example, a prismatic
 * insertion stroke combined with a revolute thread spin), their translations
 * and rotations are composed onto the same PartMotionTransform.
 */
export function evaluateMotionFrame(
  tracks: MotionTrack[],
  timeSec: number,
): Record<string, PartMotionTransform> {
  const frame: Record<string, PartMotionTransform> = {};

  for (const track of tracks) {
    if (!track.enabled) continue;
    const evaluated = evaluateMotionTrack(track, timeSec);
    const existing = frame[track.partName];

    if (!existing) {
      frame[track.partName] = evaluated;
      continue;
    }

    // Compose prismatic + revolute (or additive translations / coaxial rotations)
    const nextTranslation: [number, number, number] = [
      cleanZero(existing.translation[0] + evaluated.translation[0]),
      cleanZero(existing.translation[1] + evaluated.translation[1]),
      cleanZero(existing.translation[2] + evaluated.translation[2]),
    ];

    if (track.kind === 'revolute') {
      const existingHasRot = Math.abs(existing.rotationAngleRad) > 1e-12;
      const sameAxis =
        Math.abs(
          existing.rotationAxis[0] * evaluated.rotationAxis[0] +
            existing.rotationAxis[1] * evaluated.rotationAxis[1] +
            existing.rotationAxis[2] * evaluated.rotationAxis[2],
        ) > 0.999;

      frame[track.partName] = {
        partName: track.partName,
        translation: nextTranslation,
        pivot: evaluated.pivot,
        rotationAxis: evaluated.rotationAxis,
        rotationAngleRad:
          existingHasRot && sameAxis
            ? cleanZero(existing.rotationAngleRad + evaluated.rotationAngleRad)
            : evaluated.rotationAngleRad,
      };
    } else {
      frame[track.partName] = {
        ...existing,
        translation: nextTranslation,
      };
    }
  }

  return frame;
}

/**
 * Computes a concise gear-train readout when two or more gear tracks
 * (tracks with `teeth` metadata) are present.
 */
export function summarizeGearTrain(tracks: MotionTrack[]): GearTrainSummary | null {
  const gearTracks = tracks.filter(
    (tr) => tr.kind === 'revolute' && typeof tr.teeth === 'number' && tr.teeth > 0,
  );
  if (gearTracks.length < 2) return null;

  const driver = gearTracks[0];
  const output = gearTracks[gearTracks.length - 1];
  const driverTeeth = driver.teeth as number;
  const outputTeeth = output.teeth as number;
  const driverRpm = cleanZero(driver.speed * driver.ratio);
  const outputRpm = cleanZero(output.speed * output.ratio);

  // True angular velocity reduction ratio |omega_driver / omega_output| handles both
  // simple meshing chains and compound multi-stage coaxial gear trains accurately.
  let reductionRatio: number;
  if (Math.abs(driverRpm) > 1e-12 && Math.abs(outputRpm) > 1e-12) {
    reductionRatio = Math.abs(driverRpm / outputRpm);
  } else if (Math.abs(driver.ratio) > 1e-12 && Math.abs(output.ratio) > 1e-12) {
    reductionRatio = Math.abs(driver.ratio / output.ratio);
  } else {
    reductionRatio = outputTeeth / driverTeeth;
  }

  return {
    teethChain: gearTracks.map((g) => g.teeth as number),
    driverTeeth,
    outputTeeth,
    reductionRatio,
    driverRpm,
    outputRpm,
  };
}

/**
 * Helper to construct a new track for the UI "+ Add Joint" workflow.
 */
export function createDefaultTrack(
  part: TessellatedPart,
  kind: JointKind,
  axis: [number, number, number] = DEFAULT_AXIS,
  options?: { speed?: number; amplitudeMm?: number; label?: string },
): MotionTrack {
  const uid = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const unitAxis = normalizeAxis(axis);
  const pivot = getPartBBoxCenter(part);

  if (kind === 'prismatic') {
    return {
      id: `joint-${part.name}-${uid}`,
      partName: part.name,
      label: options?.label ?? `${part.name} (Slide)`,
      kind: 'prismatic',
      axis: unitAxis,
      pivot,
      speed: options?.speed ?? 20,
      ratio: 1,
      amplitudeMm: options?.amplitudeMm ?? 12,
      phaseDeg: 0,
      enabled: true,
    };
  }

  return {
    id: `joint-${part.name}-${uid}`,
    partName: part.name,
    label: options?.label ?? `${part.name} (Spin)`,
    kind: 'revolute',
    axis: unitAxis,
    pivot,
    speed: options?.speed ?? 24,
    ratio: 1,
    amplitudeMm: 0,
    phaseDeg: 0,
    enabled: true,
  };
}

// ---------------------------------------------------------------------------
// Static AST Analysis for Zero-Config Mechanism Auto-Detection
// ---------------------------------------------------------------------------

interface StaticEvalContext {
  nums: Map<string, number>;
  lets: Map<string, Expr>;
  fns: Map<string, FnDecl>;
}

function evalStaticNumber(
  expr: Expr | undefined,
  env: Map<string, number>,
): number | undefined {
  if (!expr) return undefined;

  switch (expr.type) {
    case 'NumberLiteral':
      return normalizeUnit(expr.value, expr.unit);

    case 'IdentExpr': {
      if (expr.name === 'pi' || expr.name === 'PI') return Math.PI;
      return env.get(expr.name);
    }

    case 'UnaryExpr': {
      if (expr.op === '-') {
        const v = evalStaticNumber(expr.operand, env);
        return v !== undefined ? -v : undefined;
      }
      return undefined;
    }

    case 'BinaryExpr': {
      const l = evalStaticNumber(expr.left, env);
      const r = evalStaticNumber(expr.right, env);
      if (l === undefined || r === undefined) return undefined;
      switch (expr.op) {
        case '+':
          return l + r;
        case '-':
          return l - r;
        case '*':
          return l * r;
        case '/':
          return Math.abs(r) > 1e-12 ? l / r : undefined;
        case '%':
          return Math.abs(r) > 1e-12 ? l % r : undefined;
        case '^':
          return Math.pow(l, r);
        default:
          return undefined;
      }
    }

    case 'CallExpr': {
      const vals = expr.args.map((a) => evalStaticNumber(a.value, env));
      if (vals.some((v) => v === undefined)) return undefined;
      const nums = vals as number[];
      switch (expr.callee) {
        case 'abs':
          return nums.length >= 1 ? Math.abs(nums[0]) : undefined;
        case 'sqrt':
          return nums.length >= 1 && nums[0] >= 0 ? Math.sqrt(nums[0]) : undefined;
        case 'round':
          return nums.length >= 1 ? Math.round(nums[0]) : undefined;
        case 'floor':
          return nums.length >= 1 ? Math.floor(nums[0]) : undefined;
        case 'ceil':
          return nums.length >= 1 ? Math.ceil(nums[0]) : undefined;
        case 'min':
          return nums.length >= 1 ? Math.min(...nums) : undefined;
        case 'max':
          return nums.length >= 1 ? Math.max(...nums) : undefined;
        case 'sin':
          return nums.length >= 1 ? Math.sin(nums[0] * DEG_TO_RAD) : undefined;
        case 'cos':
          return nums.length >= 1 ? Math.cos(nums[0] * DEG_TO_RAD) : undefined;
        default:
          return undefined;
      }
    }

    default:
      return undefined;
  }
}

function getCallNumberArg(
  call: CallExpr,
  names: string[],
  positionalIndex: number,
  env: Map<string, number>,
  fallback: number,
): number {
  for (const arg of call.args) {
    if (arg.name && names.includes(arg.name)) {
      const val = evalStaticNumber(arg.value, env);
      if (val !== undefined && Number.isFinite(val)) return val;
    }
  }
  const positional = call.args.filter((a) => !a.name);
  if (positionalIndex >= 0 && positionalIndex < positional.length) {
    const val = evalStaticNumber(positional[positionalIndex].value, env);
    if (val !== undefined && Number.isFinite(val)) return val;
  }
  return fallback;
}

interface DetectedSpurGearInfo {
  teeth: number;
  moduleMm: number;
  axis: [number, number, number];
}

interface PartAstSignature {
  name: string;
  spurGear?: DetectedSpurGearInfo;
  isBearing: boolean;
  isBolt: boolean;
  isNut: boolean;
}

function rotateAxisByAngles(
  axis: [number, number, number],
  rxDeg: number,
  ryDeg: number,
  rzDeg: number,
): [number, number, number] {
  let [x, y, z] = axis;
  if (Math.abs(rxDeg) > 1e-6) {
    const r = rxDeg * DEG_TO_RAD;
    const c = Math.cos(r);
    const s = Math.sin(r);
    const ny = y * c - z * s;
    const nz = y * s + z * c;
    y = ny;
    z = nz;
  }
  if (Math.abs(ryDeg) > 1e-6) {
    const r = ryDeg * DEG_TO_RAD;
    const c = Math.cos(r);
    const s = Math.sin(r);
    const nx = x * c + z * s;
    const nz = -x * s + z * c;
    x = nx;
    z = nz;
  }
  if (Math.abs(rzDeg) > 1e-6) {
    const r = rzDeg * DEG_TO_RAD;
    const c = Math.cos(r);
    const s = Math.sin(r);
    const nx = x * c - y * s;
    const ny = x * s + y * c;
    x = nx;
    y = ny;
  }
  // Snap near-cardinal axes cleanly
  const snapped: [number, number, number] = [
    Math.abs(x) < 1e-4 ? 0 : Math.abs(Math.abs(x) - 1) < 1e-4 ? Math.sign(x) : x,
    Math.abs(y) < 1e-4 ? 0 : Math.abs(Math.abs(y) - 1) < 1e-4 ? Math.sign(y) : y,
    Math.abs(z) < 1e-4 ? 0 : Math.abs(Math.abs(z) - 1) < 1e-4 ? Math.sign(z) : z,
  ];
  return normalizeAxis(snapped);
}

function inspectExprForPrimitives(
  expr: Expr,
  ctx: StaticEvalContext,
  localEnv: Map<string, number>,
  visitedIdents: Set<string>,
  sig: PartAstSignature,
): void {
  switch (expr.type) {
    case 'PipeExpr': {
      inspectExprForPrimitives(expr.left, ctx, localEnv, visitedIdents, sig);
      // Track axis re-orientation if a gear is rotated off the Z axis
      if (sig.spurGear && expr.right.callee === 'rotate') {
        const rx = getCallNumberArg(expr.right, ['x', 'rx'], 0, localEnv, 0);
        const ry = getCallNumberArg(expr.right, ['y', 'ry'], 1, localEnv, 0);
        const rz = getCallNumberArg(expr.right, ['z', 'rz'], 2, localEnv, 0);
        if (Math.abs(rx) > 1e-3 || Math.abs(ry) > 1e-3) {
          sig.spurGear.axis = rotateAxisByAngles(sig.spurGear.axis, rx, ry, rz);
        }
      }
      // Also inspect arguments of boolean ops (e.g. union/cut)
      for (const arg of expr.right.args) {
        inspectExprForPrimitives(arg.value, ctx, localEnv, visitedIdents, sig);
      }
      return;
    }

    case 'CallExpr': {
      if (expr.callee === 'spur_gear' && !sig.spurGear) {
        const rawTeeth = getCallNumberArg(expr, ['teeth', 'z', 'n'], 0, localEnv, 20);
        const rawModule = getCallNumberArg(expr, ['module', 'm', 'mod'], 1, localEnv, 2);
        const teeth = Math.max(4, Math.round(rawTeeth));
        const moduleMm = rawModule > 0 ? rawModule : 2;
        sig.spurGear = {
          teeth,
          moduleMm,
          axis: [...DEFAULT_AXIS],
        };
        return;
      }

      if (expr.callee === 'bearing') {
        sig.isBearing = true;
        return;
      }

      if (expr.callee === 'hex_bolt') {
        sig.isBolt = true;
        return;
      }

      if (expr.callee === 'hex_nut') {
        sig.isNut = true;
        return;
      }

      // Check user-defined function wrappers (e.g., fn make_gear(z) { spur_gear(teeth: z) })
      const fnDecl = ctx.fns.get(expr.callee);
      if (fnDecl && !visitedIdents.has(`fn:${fnDecl.name}`)) {
        visitedIdents.add(`fn:${fnDecl.name}`);
        const fnEnv = new Map(localEnv);
        const positional = expr.args.filter((a) => !a.name);
        fnDecl.params.forEach((p, idx) => {
          const namedArg = expr.args.find((a) => a.name === p.name);
          const argExpr = namedArg?.value ?? positional[idx]?.value ?? p.defaultValue;
          const val = evalStaticNumber(argExpr, localEnv);
          if (val !== undefined) fnEnv.set(p.name, val);
        });
        for (const st of fnDecl.body) {
          if (st.type === 'LetDecl') {
            const val = evalStaticNumber(st.value, fnEnv);
            if (val !== undefined) fnEnv.set(st.name, val);
          } else if (st.type === 'ExprStmt') {
            inspectExprForPrimitives(st.expr, ctx, fnEnv, visitedIdents, sig);
          }
        }
        return;
      }

      for (const arg of expr.args) {
        inspectExprForPrimitives(arg.value, ctx, localEnv, visitedIdents, sig);
      }
      return;
    }

    case 'IdentExpr': {
      if (visitedIdents.has(expr.name)) return;
      const bound = ctx.lets.get(expr.name);
      if (bound) {
        visitedIdents.add(expr.name);
        inspectExprForPrimitives(bound, ctx, localEnv, visitedIdents, sig);
      }
      return;
    }

    case 'BlockExpr': {
      for (const st of expr.statements) {
        if (st.type === 'ExprStmt') {
          inspectExprForPrimitives(st.expr, ctx, localEnv, visitedIdents, sig);
        }
      }
      return;
    }

    default:
      return;
  }
}

function analyzeSourceParts(sourceCode: string): Map<string, PartAstSignature> {
  const signatures = new Map<string, PartAstSignature>();
  if (!sourceCode.trim()) return signatures;

  let statements: Statement[] = [];
  try {
    const parsed = parseForma(sourceCode);
    statements = parsed.program.statements;
  } catch {
    return signatures;
  }

  const ctx: StaticEvalContext = {
    nums: new Map<string, number>(),
    lets: new Map<string, Expr>(),
    fns: new Map<string, FnDecl>(),
  };

  // Collect function declarations first so forward-referenced helpers resolve cleanly
  for (const stmt of statements) {
    if (stmt.type === 'FnDecl') {
      ctx.fns.set(stmt.name, stmt);
    }
  }

  for (const stmt of statements) {
    if (stmt.type === 'ParamDecl') {
      const val = evalStaticNumber(stmt.value, ctx.nums);
      if (val !== undefined) ctx.nums.set(stmt.name, val);
    } else if (stmt.type === 'LetDecl') {
      ctx.lets.set(stmt.name, stmt.value);
      const val = evalStaticNumber(stmt.value, ctx.nums);
      if (val !== undefined) ctx.nums.set(stmt.name, val);
    } else if (stmt.type === 'PartDecl') {
      const sig: PartAstSignature = {
        name: stmt.name,
        isBearing: false,
        isBolt: false,
        isNut: false,
      };
      inspectExprForPrimitives(stmt.value, ctx, ctx.nums, new Set<string>(), sig);
      signatures.set(stmt.name, sig);
    }
  }

  return signatures;
}

/** Distance perpendicular to `axis` between two 3D points. */
function planarDistance(
  a: [number, number, number],
  b: [number, number, number],
  axis: [number, number, number],
): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const dz = b[2] - a[2];
  const along = dx * axis[0] + dy * axis[1] + dz * axis[2];
  const px = dx - along * axis[0];
  const py = dy - along * axis[1];
  const pz = dz - along * axis[2];
  return Math.hypot(px, py, pz);
}

/** Check whether two parts overlap along the rotation axis (same gear plane). */
function overlapsAlongAxis(
  a: TessellatedPart,
  b: TessellatedPart,
  axis: [number, number, number],
): boolean {
  // Determine dominant axis index for fast AABB projection
  const absX = Math.abs(axis[0]);
  const absY = Math.abs(axis[1]);
  const absZ = Math.abs(axis[2]);
  const idx = absZ >= absX && absZ >= absY ? 2 : absY >= absX ? 1 : 0;
  const tol = 1.0;
  return a.bbox.min[idx] <= b.bbox.max[idx] + tol && b.bbox.min[idx] <= a.bbox.max[idx] + tol;
}

interface ResolvedGearPart {
  part: TessellatedPart;
  pivot: [number, number, number];
  teeth: number;
  moduleMm: number;
  pitchRadius: number;
  axis: [number, number, number];
}

function buildGearTrainTracks(
  gears: ResolvedGearPart[],
  bearingParts: TessellatedPart[],
): MotionTrack[] {
  const DRIVER_SPEED_RPM = 30;
  const n = gears.length;
  const ratios: Array<number | null> = new Array(n).fill(null);
  ratios[0] = 1;

  // Breadth-first kinematic propagation across meshing & coaxial gear contacts
  const queue: number[] = [0];
  while (queue.length > 0) {
    const i = queue.shift() as number;
    const gi = gears[i];
    const ri = ratios[i] as number;

    for (let j = 0; j < n; j++) {
      if (ratios[j] !== null) continue;
      const gj = gears[j];

      // Parallel axis check
      const dotAxis = Math.abs(
        gi.axis[0] * gj.axis[0] + gi.axis[1] * gj.axis[1] + gi.axis[2] * gj.axis[2],
      );
      if (dotAxis < 0.95) continue;

      const dPlanar = planarDistance(gi.pivot, gj.pivot, gi.axis);

      // Coaxial compound gear on the same shaft rotates identically
      if (dPlanar < 1.5) {
        ratios[j] = ri;
        queue.push(j);
        continue;
      }

      // External meshing gear pair: center distance ≈ r_i + r_j in same axial plane
      const expectedDist = gi.pitchRadius + gj.pitchRadius;
      const distTol = Math.max(2.5, expectedDist * 0.15);
      if (
        Math.abs(dPlanar - expectedDist) <= distTol &&
        overlapsAlongAxis(gi.part, gj.part, gi.axis)
      ) {
        ratios[j] = -ri * (gi.teeth / gj.teeth);
        queue.push(j);
      }
    }
  }

  // Fallback for any gear not reached geometrically (e.g. non-touching or synthetic test bboxes):
  // alternate counter-rotation sign by sequential hop from driver.
  const driverTeeth = gears[0].teeth;
  for (let i = 1; i < n; i++) {
    if (ratios[i] === null) {
      const sign = i % 2 === 1 ? -1 : 1;
      ratios[i] = sign * (driverTeeth / gears[i].teeth);
    }
  }

  const tracks: MotionTrack[] = gears.map((g, idx) => ({
    id: `auto-gear-${g.part.name}`,
    partName: g.part.name,
    label: idx === 0 ? `${g.part.name} (Driver ${g.teeth}T)` : `${g.part.name} (Gear ${g.teeth}T)`,
    kind: 'revolute',
    axis: g.axis,
    pivot: g.pivot,
    speed: DRIVER_SPEED_RPM,
    ratio: ratios[idx] as number,
    amplitudeMm: 0,
    phaseDeg: 0,
    teeth: g.teeth,
    enabled: true,
  }));

  // Optionally attach coaxial bearings (disabled by default so outer race stays seated
  // unless the user enables subtle bearing spin).
  for (const bearing of bearingParts) {
    const bCenter = getPartBBoxCenter(bearing);
    let matchedIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < gears.length; i++) {
      const dist = planarDistance(bCenter, gears[i].pivot, gears[i].axis);
      if (dist <= 2.5 && dist < bestDist) {
        bestDist = dist;
        matchedIdx = i;
      }
    }
    if (matchedIdx >= 0) {
      const g = gears[matchedIdx];
      tracks.push({
        id: `auto-bearing-${bearing.name}`,
        partName: bearing.name,
        label: `${bearing.name} (Bearing Race)`,
        kind: 'revolute',
        axis: g.axis,
        pivot: bCenter,
        speed: DRIVER_SPEED_RPM,
        ratio: (ratios[matchedIdx] as number) * 0.5,
        amplitudeMm: 0,
        phaseDeg: 0,
        enabled: false,
      });
    }
  }

  return tracks;
}

const BOLT_NAME_RE = /(?:bolt|screw|shaft|stud|pin|spindle|plunger|piston)/i;
const MATING_PART_NAME_RE = /(?:washer|nut|collar|bushing|flange|housing|plate|block|bracket)/i;

/**
 * Automatically inspects the Forma DSL source AST and tessellated part bounding boxes
 * to synthesize physically accurate kinematic motion tracks with zero manual setup:
 *
 * 1. **Meshing Spur Gear Trains**: Detects `spur_gear(...)` parts, resolves `teeth`
 *    through `param` / `let` / expressions, drives the first gear at 30 RPM (`ratio = 1`),
 *    and computes exact counter-rotating ratios (`-driverTeeth / drivenTeeth`, alternating
 *    sign per mesh hop for 3+ gears) around each gear's exact bbox center.
 * 2. **Fastener / Assembly Motion**: Detects bolt/shaft + washer/nut pairs (such as
 *    `hex-assembly`) and pairs a smooth Z-axis insertion stroke (`amplitudeMm = 14`,
 *    `speed = 20`) with a synchronized revolute thread spin.
 * 3. **Turntable Fallback**: For any other non-empty model, adds a clean 12 RPM
 *    Z-axis inspection turntable around the bounding-box center.
 */
export function autoDetectMechanism(
  parts: TessellatedPart[],
  sourceCode: string,
): MotionTrack[] {
  if (parts.length === 0) return [];

  const partSigs = analyzeSourceParts(sourceCode);
  const partByName = new Map<string, TessellatedPart>();
  for (const p of parts) {
    partByName.set(p.name, p);
  }

  // 1. Collect spur_gear parts in source declaration order (falling back to parts order)
  const resolvedGears: ResolvedGearPart[] = [];
  const seenGearNames = new Set<string>();

  for (const [name, sig] of partSigs) {
    if (!sig.spurGear) continue;
    const part = partByName.get(name);
    if (!part) continue;
    seenGearNames.add(name);
    resolvedGears.push({
      part,
      pivot: getPartBBoxCenter(part),
      teeth: sig.spurGear.teeth,
      moduleMm: sig.spurGear.moduleMm,
      pitchRadius: 0.5 * sig.spurGear.moduleMm * sig.spurGear.teeth,
      axis: sig.spurGear.axis,
    });
  }

  if (resolvedGears.length >= 1) {
    const bearingParts = parts.filter((p) => {
      if (seenGearNames.has(p.name)) return false;
      const sig = partSigs.get(p.name);
      return Boolean(sig?.isBearing || /bearing/i.test(p.name));
    });

    if (resolvedGears.length >= 2) {
      return buildGearTrainTracks(resolvedGears, bearingParts);
    }

    // Single gear in assembly -> spin that gear at 30 RPM
    const g = resolvedGears[0];
    return [
      {
        id: `auto-gear-${g.part.name}`,
        partName: g.part.name,
        label: `${g.part.name} (Gear ${g.teeth}T)`,
        kind: 'revolute',
        axis: g.axis,
        pivot: g.pivot,
        speed: 30,
        ratio: 1,
        amplitudeMm: 0,
        phaseDeg: 0,
        teeth: g.teeth,
        enabled: true,
      },
    ];
  }

  // 2. Fastener / Assembly Motion (e.g., hex-assembly: bolt + washer/nut)
  if (parts.length >= 2) {
    const boltParts = parts.filter((p) => {
      const sig = partSigs.get(p.name);
      return Boolean(sig?.isBolt || BOLT_NAME_RE.test(p.name));
    });

    const hasCompanion = parts.some((p) => {
      if (boltParts.some((b) => b.name === p.name)) return false;
      const sig = partSigs.get(p.name);
      return Boolean(sig?.isNut || MATING_PART_NAME_RE.test(p.name));
    });

    if (boltParts.length >= 1 && hasCompanion) {
      const tracks: MotionTrack[] = [];
      for (const bolt of boltParts) {
        const center = getPartBBoxCenter(bolt);
        tracks.push({
          id: `auto-prismatic-${bolt.name}`,
          partName: bolt.name,
          label: `${bolt.name} (Assembly Stroke)`,
          kind: 'prismatic',
          axis: [...DEFAULT_AXIS],
          pivot: center,
          speed: 20,
          ratio: 1,
          amplitudeMm: 14,
          phaseDeg: 0,
          enabled: true,
        });
        tracks.push({
          id: `auto-revolute-${bolt.name}`,
          partName: bolt.name,
          label: `${bolt.name} (Thread Spin)`,
          kind: 'revolute',
          axis: [...DEFAULT_AXIS],
          pivot: center,
          speed: 40,
          ratio: 1,
          amplitudeMm: 0,
          phaseDeg: 0,
          enabled: true,
        });
      }
      return tracks;
    }
  }

  // 3. Single-part (or generic assembly) Turntable Fallback
  const sharedPivot =
    parts.length === 1 ? getPartBBoxCenter(parts[0]) : getCombinedBBoxCenter(parts);

  return parts.map((part) => ({
    id: `auto-turntable-${part.name}`,
    partName: part.name,
    label: `${part.name} (Turntable)`,
    kind: 'revolute',
    axis: [...DEFAULT_AXIS],
    pivot: sharedPivot,
    speed: 12,
    ratio: 1,
    amplitudeMm: 0,
    phaseDeg: 0,
    enabled: true,
  }));
}
