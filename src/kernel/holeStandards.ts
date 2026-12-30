/**
 * Forma Engineering Fastener Hole Standards Database
 *
 * Covers:
 * - Metric ISO 273 clearance holes (close / normal / loose), ISO metric coarse tap drills,
 *   DIN 912 / ISO 4762 Socket Head Cap Screw (SHCS) counterbores, and ISO 10642 90° flat-head countersinks.
 * - Imperial ANSI UNC (ASME B18.2.8 clearance, ~75% tap drills, ASME B18.3 SHCS counterbores,
 *   and ASME B18.3 82° flat-head countersinks) converted accurately to millimeters.
 */

export type HoleStandardSystem = 'metric_iso' | 'ansi_unc';
export type HoleFitClass = 'close' | 'normal' | 'loose';
export type HoleStyle = 'simple' | 'tapped' | 'counterbore' | 'countersink';

export interface HoleStandardSpec {
  /** Canonical identifier, e.g. 'M5' or '1/4-20'. */
  readonly id: string;
  /** Short UI display label. */
  readonly label: string;
  readonly system: HoleStandardSystem;
  /** Nominal major fastener diameter in mm. */
  readonly nominalMm: number;
  /** Coarse thread pitch in mm. */
  readonly pitchMm: number;
  /** Engineering thread callout, e.g. 'M5×0.8' or '1/4-20 UNC'. */
  readonly threadCallout: string;
  /** Clearance hole diameters (mm) by fit class (ISO 273 / ASME B18.2.8). */
  readonly clearance: Readonly<Record<HoleFitClass, number>>;
  /** Recommended tapped pilot drill diameter (mm) for ~75% thread engagement. */
  readonly tapDrillMm: number;
  /** Socket Head Cap Screw counterbore spec (ISO 4762 / DIN 912 or ASME B18.3). */
  readonly counterbore: Readonly<{
    diameterMm: number;
    depthMm: number;
    standard: string;
  }>;
  /** Flat-head countersink spec (ISO 10642 90° or ASME B18.3 82°). */
  readonly countersink: Readonly<{
    diameterMm: number;
    angleDeg: number;
    standard: string;
  }>;
}

export interface HoleWizardConfig {
  /** Fastener ID from `HOLE_STANDARDS`, or `'custom'` / omitted for manual sizing. */
  standardId?: string | null;
  style: HoleStyle;
  /** Clearance fit class (applies to `simple`, `counterbore`, and `countersink`). Defaults to `'normal'`. */
  fit?: HoleFitClass;
  /** Explicit diameter override (mm). */
  diameterMm?: number;
  /** Explicit counterbore diameter override (mm). */
  counterboreD?: number;
  /** Explicit counterbore depth override (mm). */
  counterboreDepth?: number;
  /** Explicit countersink top diameter override (mm). */
  countersinkD?: number;
  /** Explicit countersink included angle override (degrees). */
  countersinkAngle?: number;
}

export interface ResolvedHoleDimensions {
  diameterMm: number;
  counterboreD?: number;
  counterboreDepth?: number;
  countersinkD?: number;
  countersinkAngle?: number;
  summary: string;
}

export interface FormatHolePipeOptions extends Partial<HoleWizardConfig> {
  /** Target face selector expression, e.g. `'top'` or `'face(near: [0mm, 0mm, 10mm])'`. */
  face: string;
  /** Optional 3D entry point `[x, y, z]` in mm. */
  at?: [number, number, number];
  /** True for through-all hole; false for blind hole using `depthMm`. Defaults to `true` when `depthMm` is omitted. */
  through?: boolean;
  /** Blind hole depth in mm (used when `through === false`). */
  depthMm?: number;
}

export const HOLE_STANDARDS: readonly HoleStandardSpec[] = [
  // -------------------------------------------------------------------------
  // Metric ISO (ISO 273 Clearance, Coarse Tap Drill, DIN 912 / ISO 4762 CBore, ISO 10642 90° CSink)
  // -------------------------------------------------------------------------
  {
    id: 'M2',
    label: 'M2',
    system: 'metric_iso',
    nominalMm: 2.0,
    pitchMm: 0.4,
    threadCallout: 'M2×0.4',
    clearance: { close: 2.2, normal: 2.4, loose: 2.6 },
    tapDrillMm: 1.6,
    counterbore: { diameterMm: 4.4, depthMm: 2.2, standard: 'DIN 912 / ISO 4762' },
    countersink: { diameterMm: 4.4, angleDeg: 90, standard: 'ISO 10642' },
  },
  {
    id: 'M2.5',
    label: 'M2.5',
    system: 'metric_iso',
    nominalMm: 2.5,
    pitchMm: 0.45,
    threadCallout: 'M2.5×0.45',
    clearance: { close: 2.7, normal: 2.9, loose: 3.1 },
    tapDrillMm: 2.05,
    counterbore: { diameterMm: 5.2, depthMm: 2.7, standard: 'DIN 912 / ISO 4762' },
    countersink: { diameterMm: 5.4, angleDeg: 90, standard: 'ISO 10642' },
  },
  {
    id: 'M3',
    label: 'M3',
    system: 'metric_iso',
    nominalMm: 3.0,
    pitchMm: 0.5,
    threadCallout: 'M3×0.5',
    clearance: { close: 3.2, normal: 3.4, loose: 3.6 },
    tapDrillMm: 2.5,
    counterbore: { diameterMm: 6.0, depthMm: 3.2, standard: 'DIN 912 / ISO 4762' },
    countersink: { diameterMm: 6.4, angleDeg: 90, standard: 'ISO 10642' },
  },
  {
    id: 'M4',
    label: 'M4',
    system: 'metric_iso',
    nominalMm: 4.0,
    pitchMm: 0.7,
    threadCallout: 'M4×0.7',
    clearance: { close: 4.3, normal: 4.5, loose: 4.8 },
    tapDrillMm: 3.3,
    counterbore: { diameterMm: 7.6, depthMm: 4.2, standard: 'DIN 912 / ISO 4762' },
    countersink: { diameterMm: 8.6, angleDeg: 90, standard: 'ISO 10642' },
  },
  {
    id: 'M5',
    label: 'M5',
    system: 'metric_iso',
    nominalMm: 5.0,
    pitchMm: 0.8,
    threadCallout: 'M5×0.8',
    clearance: { close: 5.3, normal: 5.5, loose: 5.8 },
    tapDrillMm: 4.2,
    counterbore: { diameterMm: 9.2, depthMm: 5.2, standard: 'DIN 912 / ISO 4762' },
    countersink: { diameterMm: 10.6, angleDeg: 90, standard: 'ISO 10642' },
  },
  {
    id: 'M6',
    label: 'M6',
    system: 'metric_iso',
    nominalMm: 6.0,
    pitchMm: 1.0,
    threadCallout: 'M6×1.0',
    clearance: { close: 6.4, normal: 6.6, loose: 7.0 },
    tapDrillMm: 5.0,
    counterbore: { diameterMm: 11.0, depthMm: 6.2, standard: 'DIN 912 / ISO 4762' },
    countersink: { diameterMm: 12.8, angleDeg: 90, standard: 'ISO 10642' },
  },
  {
    id: 'M8',
    label: 'M8',
    system: 'metric_iso',
    nominalMm: 8.0,
    pitchMm: 1.25,
    threadCallout: 'M8×1.25',
    clearance: { close: 8.4, normal: 9.0, loose: 10.0 },
    tapDrillMm: 6.8,
    counterbore: { diameterMm: 14.0, depthMm: 8.2, standard: 'DIN 912 / ISO 4762' },
    countersink: { diameterMm: 16.8, angleDeg: 90, standard: 'ISO 10642' },
  },
  {
    id: 'M10',
    label: 'M10',
    system: 'metric_iso',
    nominalMm: 10.0,
    pitchMm: 1.5,
    threadCallout: 'M10×1.5',
    clearance: { close: 10.5, normal: 11.0, loose: 12.0 },
    tapDrillMm: 8.5,
    counterbore: { diameterMm: 17.0, depthMm: 10.2, standard: 'DIN 912 / ISO 4762' },
    countersink: { diameterMm: 20.8, angleDeg: 90, standard: 'ISO 10642' },
  },
  {
    id: 'M12',
    label: 'M12',
    system: 'metric_iso',
    nominalMm: 12.0,
    pitchMm: 1.75,
    threadCallout: 'M12×1.75',
    clearance: { close: 13.0, normal: 13.5, loose: 14.5 },
    tapDrillMm: 10.2,
    counterbore: { diameterMm: 20.0, depthMm: 12.2, standard: 'DIN 912 / ISO 4762' },
    countersink: { diameterMm: 24.8, angleDeg: 90, standard: 'ISO 10642' },
  },
  {
    id: 'M16',
    label: 'M16',
    system: 'metric_iso',
    nominalMm: 16.0,
    pitchMm: 2.0,
    threadCallout: 'M16×2.0',
    clearance: { close: 17.0, normal: 17.5, loose: 18.5 },
    tapDrillMm: 14.0,
    counterbore: { diameterMm: 26.0, depthMm: 16.2, standard: 'DIN 912 / ISO 4762' },
    countersink: { diameterMm: 31.0, angleDeg: 90, standard: 'ISO 10642' },
  },

  // -------------------------------------------------------------------------
  // Imperial ANSI UNC (ASME B18.2.8 Clearance, 75% Tap Drill, ASME B18.3 CBore & 82° CSink)
  // -------------------------------------------------------------------------
  {
    id: '#4-40',
    label: '#4-40',
    system: 'ansi_unc',
    nominalMm: 2.84,
    pitchMm: 0.635,
    threadCallout: '#4-40 UNC',
    clearance: { close: 2.95, normal: 3.26, loose: 3.66 },
    tapDrillMm: 2.26,
    counterbore: { diameterMm: 5.56, depthMm: 3.18, standard: 'ASME B18.3' },
    countersink: { diameterMm: 6.1, angleDeg: 82, standard: 'ASME B18.3' },
  },
  {
    id: '#6-32',
    label: '#6-32',
    system: 'ansi_unc',
    nominalMm: 3.51,
    pitchMm: 0.794,
    threadCallout: '#6-32 UNC',
    clearance: { close: 3.66, normal: 3.8, loose: 4.09 },
    tapDrillMm: 2.71,
    counterbore: { diameterMm: 6.35, depthMm: 3.81, standard: 'ASME B18.3' },
    countersink: { diameterMm: 7.49, angleDeg: 82, standard: 'ASME B18.3' },
  },
  {
    id: '#8-32',
    label: '#8-32',
    system: 'ansi_unc',
    nominalMm: 4.17,
    pitchMm: 0.794,
    threadCallout: '#8-32 UNC',
    clearance: { close: 4.31, normal: 4.5, loose: 4.85 },
    tapDrillMm: 3.45,
    counterbore: { diameterMm: 7.54, depthMm: 4.57, standard: 'ASME B18.3' },
    countersink: { diameterMm: 8.89, angleDeg: 82, standard: 'ASME B18.3' },
  },
  {
    id: '#10-24',
    label: '#10-24',
    system: 'ansi_unc',
    nominalMm: 4.83,
    pitchMm: 1.058,
    threadCallout: '#10-24 UNC',
    clearance: { close: 4.98, normal: 5.11, loose: 5.41 },
    tapDrillMm: 3.8,
    counterbore: { diameterMm: 8.73, depthMm: 5.21, standard: 'ASME B18.3' },
    countersink: { diameterMm: 10.29, angleDeg: 82, standard: 'ASME B18.3' },
  },
  {
    id: '1/4-20',
    label: '1/4-20',
    system: 'ansi_unc',
    nominalMm: 6.35,
    pitchMm: 1.27,
    threadCallout: '1/4-20 UNC',
    clearance: { close: 6.53, normal: 6.76, loose: 7.14 },
    tapDrillMm: 5.11,
    counterbore: { diameterMm: 10.32, depthMm: 6.86, standard: 'ASME B18.3' },
    countersink: { diameterMm: 13.46, angleDeg: 82, standard: 'ASME B18.3' },
  },
  {
    id: '5/16-18',
    label: '5/16-18',
    system: 'ansi_unc',
    nominalMm: 7.94,
    pitchMm: 1.411,
    threadCallout: '5/16-18 UNC',
    clearance: { close: 8.2, normal: 8.43, loose: 8.84 },
    tapDrillMm: 6.53,
    counterbore: { diameterMm: 12.7, depthMm: 8.38, standard: 'ASME B18.3' },
    countersink: { diameterMm: 16.76, angleDeg: 82, standard: 'ASME B18.3' },
  },
  {
    id: '3/8-16',
    label: '3/8-16',
    system: 'ansi_unc',
    nominalMm: 9.53,
    pitchMm: 1.588,
    threadCallout: '3/8-16 UNC',
    clearance: { close: 9.8, normal: 10.08, loose: 10.49 },
    tapDrillMm: 7.94,
    counterbore: { diameterMm: 15.08, depthMm: 10.03, standard: 'ASME B18.3' },
    countersink: { diameterMm: 20.07, angleDeg: 82, standard: 'ASME B18.3' },
  },
  {
    id: '1/2-13',
    label: '1/2-13',
    system: 'ansi_unc',
    nominalMm: 12.7,
    pitchMm: 1.954,
    threadCallout: '1/2-13 UNC',
    clearance: { close: 13.1, normal: 13.49, loose: 14.29 },
    tapDrillMm: 10.72,
    counterbore: { diameterMm: 20.64, depthMm: 13.21, standard: 'ASME B18.3' },
    countersink: { diameterMm: 26.16, angleDeg: 82, standard: 'ASME B18.3' },
  },
] as const;

const HOLE_STANDARD_BY_KEY = new Map<string, HoleStandardSpec>(
  HOLE_STANDARDS.map((spec) => [spec.id.toUpperCase(), spec])
);

function roundDim(val: number): number {
  if (!Number.isFinite(val)) return 0;
  const r = Math.round(val * 100) / 100;
  return Object.is(r, -0) || Math.abs(r) < 1e-9 ? 0 : r;
}

function fmtDim(val: number): string {
  return String(roundDim(val));
}

/** Look up an ISO Metric or ANSI UNC hole standard spec by ID (case-insensitive). */
export function getHoleStandard(id: string): HoleStandardSpec | undefined {
  const normalized = id.trim().toUpperCase();
  if (!normalized || normalized === 'CUSTOM') return undefined;
  return HOLE_STANDARD_BY_KEY.get(normalized);
}

/**
 * Resolve final hole machining dimensions and engineering callout summary
 * from an ISO/ANSI standard or manual Custom configuration.
 */
export function resolveHoleDimensions(config: HoleWizardConfig): ResolvedHoleDimensions {
  const fit: HoleFitClass = config.fit ?? 'normal';
  const spec = config.standardId ? getHoleStandard(config.standardId) : undefined;

  const baseDiameter =
    config.diameterMm !== undefined && Number.isFinite(config.diameterMm) && config.diameterMm > 0
      ? roundDim(config.diameterMm)
      : spec
        ? config.style === 'tapped'
          ? spec.tapDrillMm
          : spec.clearance[fit]
        : 6;

  if (config.style === 'counterbore') {
    const rawCbD =
      config.counterboreD !== undefined && Number.isFinite(config.counterboreD) && config.counterboreD > 0
        ? roundDim(config.counterboreD)
        : spec
          ? spec.counterbore.diameterMm
          : roundDim(baseDiameter * 1.75);
    const counterboreD = rawCbD > baseDiameter ? rawCbD : roundDim(baseDiameter + 2);
    const counterboreDepth =
      config.counterboreDepth !== undefined &&
      Number.isFinite(config.counterboreDepth) &&
      config.counterboreDepth > 0
        ? roundDim(config.counterboreDepth)
        : spec
          ? spec.counterbore.depthMm
          : roundDim(Math.max(1, baseDiameter * 0.6));

    const prefix = spec ? `${spec.label} SHCS CBore` : 'Custom CBore';
    return {
      diameterMm: baseDiameter,
      counterboreD,
      counterboreDepth,
      summary: `${prefix} · Ø${fmtDim(baseDiameter)} / CB Ø${fmtDim(counterboreD)}×${fmtDim(counterboreDepth)}mm`,
    };
  }

  if (config.style === 'countersink') {
    const rawCsD =
      config.countersinkD !== undefined && Number.isFinite(config.countersinkD) && config.countersinkD > 0
        ? roundDim(config.countersinkD)
        : spec
          ? spec.countersink.diameterMm
          : roundDim(baseDiameter * 1.9);
    const countersinkD = rawCsD > baseDiameter ? rawCsD : roundDim(baseDiameter + 2);
    const countersinkAngle =
      config.countersinkAngle !== undefined &&
      Number.isFinite(config.countersinkAngle) &&
      config.countersinkAngle > 0
        ? roundDim(Math.min(170, Math.max(10, config.countersinkAngle)))
        : spec
          ? spec.countersink.angleDeg
          : 90;

    const prefix = spec ? `${spec.label} ${fmtDim(countersinkAngle)}° CSink` : 'Custom CSink';
    return {
      diameterMm: baseDiameter,
      countersinkD,
      countersinkAngle,
      summary: `${prefix} · Ø${fmtDim(baseDiameter)} / CS Ø${fmtDim(countersinkD)}×${fmtDim(countersinkAngle)}°`,
    };
  }

  if (config.style === 'tapped') {
    const prefix = spec ? `${spec.threadCallout} Tap Drill` : 'Custom Tap Drill';
    return {
      diameterMm: baseDiameter,
      summary: `${prefix} · Ø${fmtDim(baseDiameter)}mm`,
    };
  }

  const prefix = spec ? `${spec.label} Clearance (${fit})` : 'Custom Hole';
  return {
    diameterMm: baseDiameter,
    summary: `${prefix} · Ø${fmtDim(baseDiameter)}mm`,
  };
}

/**
 * Format an idiomatic `.forma` `hole(...)` pipe call supporting simple clearance,
 * tapped pilot drill, socket-head counterbore, and flat-head countersink styles.
 */
export function formatHolePipeCall(options: FormatHolePipeOptions): string {
  const style: HoleStyle =
    options.style ??
    (options.counterboreD !== undefined
      ? 'counterbore'
      : options.countersinkD !== undefined
        ? 'countersink'
        : 'simple');

  const resolved = resolveHoleDimensions({
    standardId: options.standardId,
    style,
    fit: options.fit,
    diameterMm: options.diameterMm,
    counterboreD: options.counterboreD,
    counterboreDepth: options.counterboreDepth,
    countersinkD: options.countersinkD,
    countersinkAngle: options.countersinkAngle,
  });

  const args: string[] = [
    `d: ${fmtDim(resolved.diameterMm)}mm`,
    `face: ${options.face}`,
  ];

  if (options.at) {
    const [x, y, z] = options.at;
    args.push(`at: [${fmtDim(x)}mm, ${fmtDim(y)}mm, ${fmtDim(z)}mm]`);
  }

  const isThrough = options.through ?? options.depthMm === undefined;
  if (isThrough) {
    args.push('through: true');
  } else {
    const depth = Math.max(0.5, options.depthMm ?? 10);
    args.push(`depth: ${fmtDim(depth)}mm`);
  }

  if (
    style === 'counterbore' &&
    resolved.counterboreD !== undefined &&
    resolved.counterboreDepth !== undefined
  ) {
    args.push(`counterbore_d: ${fmtDim(resolved.counterboreD)}mm`);
    args.push(`counterbore_depth: ${fmtDim(resolved.counterboreDepth)}mm`);
  } else if (
    style === 'countersink' &&
    resolved.countersinkD !== undefined &&
    resolved.countersinkAngle !== undefined
  ) {
    args.push(`countersink_d: ${fmtDim(resolved.countersinkD)}mm`);
    args.push(`countersink_angle: ${fmtDim(resolved.countersinkAngle)}`);
  }

  return `hole(${args.join(', ')})`;
}
