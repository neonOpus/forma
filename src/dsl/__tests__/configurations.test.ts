import { describe, expect, it } from 'vitest';
import {
  applyConfiguration,
  deleteConfiguration,
  detectActiveConfiguration,
  extractConfigurations,
  saveCurrentAsConfiguration,
} from '../configurations';
import { parseForma } from '../parser';
import { extractParams, rewriteParamValue } from '../rewriter';

const MOTOR_MOUNT_WITH_CONFIGS = `// Forma — Parametric NEMA-17 Stepper Motor Mount
// @config Compact: plate_w=42mm, plate_t=6mm, pilot_d=18mm
// @config HeavyDuty: plate_w=72mm, plate_t=14mm, pilot_d=28mm

param plate_w   = 54mm   [42mm..80mm] // outer width
param plate_t   = 8mm    [4mm..18mm]
param pilot_d   = 23mm   [16mm..32mm]
param corner_r  = 5mm    [1mm..12mm]

part motor_mount = box(plate_w, plate_w, plate_t)
  |> fillet(edges: vertical, r: corner_r)
  |> cut(cylinder(d: pilot_d, h: plate_t + 4mm))
`;

describe('Forma Design Table Configurations (// @config)', () => {
  it('extracts declarative @config presets with overrides and 1-indexed line numbers', () => {
    const configs = extractConfigurations(MOTOR_MOUNT_WITH_CONFIGS);
    expect(configs).toEqual([
      {
        name: 'Compact',
        overrides: {
          plate_w: '42mm',
          plate_t: '6mm',
          pilot_d: '18mm',
        },
        line: 2,
      },
      {
        name: 'HeavyDuty',
        overrides: {
          plate_w: '72mm',
          plate_t: '14mm',
          pilot_d: '28mm',
        },
        line: 3,
      },
    ]);
  });

  it('applies configurations surgically while preserving ranges, units, and comments', () => {
    const compact = applyConfiguration(MOTOR_MOUNT_WITH_CONFIGS, 'Compact');
    expect(parseForma(compact).diagnostics).toHaveLength(0);
    expect(compact).toContain('param plate_w   = 42mm   [42mm..80mm] // outer width');
    expect(compact).toContain('param plate_t   = 6mm    [4mm..18mm]');
    expect(compact).toContain('param pilot_d   = 18mm   [16mm..32mm]');
    // Unlisted parameter stays untouched
    expect(compact).toContain('param corner_r  = 5mm    [1mm..12mm]');
    // Header comments and config annotations remain intact
    expect(compact).toContain('// @config Compact: plate_w=42mm, plate_t=6mm, pilot_d=18mm');
    expect(compact).toContain('// @config HeavyDuty: plate_w=72mm, plate_t=14mm, pilot_d=28mm');

    const heavy = applyConfiguration(compact, 'HeavyDuty');
    expect(parseForma(heavy).diagnostics).toHaveLength(0);
    const params = extractParams(parseForma(heavy).program);
    const byName = Object.fromEntries(params.map((p) => [p.name, p.value]));
    expect(byName).toMatchObject({
      plate_w: 72,
      plate_t: 14,
      pilot_d: 28,
      corner_r: 5,
    });

    // Applying a nonexistent configuration is a safe no-op
    expect(applyConfiguration(heavy, 'DoesNotExist')).toBe(heavy);
  });

  it('handles mixed units (in, deg, unitless, negative) accurately across apply and detect', () => {
    const src = `// Imperial Flange
// @config Small: width=2in, angle=30deg, holes=4, offset=-5mm
// @config MetricOverride: width=76.2mm, angle=45deg, holes=6, offset=-10mm

param width  = 1.5in [1in..6in]
param angle  = 15deg [0deg..90deg]
param holes  = 4     [2..12]
param offset = -2mm  [-20mm..20mm]

part plate = box(width, width, 10mm) |> rotate(z: angle) |> translate(x: offset)
`;

    expect(detectActiveConfiguration(src)).toBeNull();

    const small = applyConfiguration(src, 'Small');
    expect(parseForma(small).diagnostics).toHaveLength(0);
    expect(small).toContain('param width  = 2in [1in..6in]');
    expect(small).toContain('param angle  = 30deg [0deg..90deg]');
    expect(small).toContain('param holes  = 4     [2..12]');
    expect(small).toContain('param offset = -5mm  [-20mm..20mm]');
    expect(detectActiveConfiguration(small)).toBe('Small');

    // Metric override converts cleanly into the param's original inch unit (76.2mm === 3in)
    const metric = applyConfiguration(small, 'MetricOverride');
    expect(parseForma(metric).diagnostics).toHaveLength(0);
    expect(metric).toContain('param width  = 3in [1in..6in]');
    expect(metric).toContain('param angle  = 45deg [0deg..90deg]');
    expect(metric).toContain('param holes  = 6     [2..12]');
    expect(metric).toContain('param offset = -10mm  [-20mm..20mm]');
    expect(detectActiveConfiguration(metric)).toBe('MetricOverride');
  });

  it('snapshots current params into a new @config line right above the first param and updates in-place', () => {
    const cleanSrc = `// Clean bracket design

param plate_w = 54mm [42mm..80mm]
param plate_t = 8mm [4mm..18mm]

part bracket = box(plate_w, plate_w, plate_t)
`;

    // 1. Save first variant directly above first param
    const withDefault = saveCurrentAsConfiguration(cleanSrc, 'Standard');
    expect(parseForma(withDefault).diagnostics).toHaveLength(0);
    expect(withDefault).toBe(`// Clean bracket design

// @config Standard: plate_w=54mm, plate_t=8mm
param plate_w = 54mm [42mm..80mm]
param plate_t = 8mm [4mm..18mm]

part bracket = box(plate_w, plate_w, plate_t)
`);
    expect(detectActiveConfiguration(withDefault)).toBe('Standard');

    // 2. Edit params and save second variant cleanly grouped right above first param
    let modified = rewriteParamValue(withDefault, 'plate_w', 76);
    modified = rewriteParamValue(modified, 'plate_t', 14);
    expect(detectActiveConfiguration(modified)).toBeNull();

    const withHeavy = saveCurrentAsConfiguration(modified, 'Heavy Duty');
    expect(parseForma(withHeavy).diagnostics).toHaveLength(0);
    expect(withHeavy).toBe(`// Clean bracket design

// @config Standard: plate_w=54mm, plate_t=8mm
// @config Heavy Duty: plate_w=76mm, plate_t=14mm
param plate_w = 76mm [42mm..80mm]
param plate_t = 14mm [4mm..18mm]

part bracket = box(plate_w, plate_w, plate_t)
`);
    expect(detectActiveConfiguration(withHeavy)).toBe('Heavy Duty');

    // 3. Updating an existing variant replaces it in-place (no duplicate lines)
    const tweaked = rewriteParamValue(withHeavy, 'plate_t', 16);
    const updatedHeavy = saveCurrentAsConfiguration(tweaked, 'Heavy Duty');
    expect(parseForma(updatedHeavy).diagnostics).toHaveLength(0);
    const configs = extractConfigurations(updatedHeavy);
    expect(configs).toHaveLength(2);
    expect(configs[1].overrides).toEqual({ plate_w: '76mm', plate_t: '16mm' });
    expect(detectActiveConfiguration(updatedHeavy)).toBe('Heavy Duty');

    // 4. Switch back to Standard in 1 click
    const backToStd = applyConfiguration(updatedHeavy, 'Standard');
    expect(parseForma(backToStd).diagnostics).toHaveLength(0);
    expect(detectActiveConfiguration(backToStd)).toBe('Standard');
  });

  it('cleanly deletes configurations with byte-for-byte round-trip restoration', () => {
    const original = `// Enclosure
param w = 60mm [30mm..120mm]
param h = 25mm [10mm..60mm]
part box_body = box(w, w, h)
`;

    const saved = saveCurrentAsConfiguration(original, 'TempVariant');
    expect(extractConfigurations(saved)).toHaveLength(1);
    expect(parseForma(saved).diagnostics).toHaveLength(0);

    const deleted = deleteConfiguration(saved, 'TempVariant');
    expect(deleted).toBe(original);
    expect(extractConfigurations(deleted)).toHaveLength(0);
    expect(parseForma(deleted).diagnostics).toHaveLength(0);

    // Deleting one config from a multi-config file preserves all others
    const withoutCompact = deleteConfiguration(MOTOR_MOUNT_WITH_CONFIGS, 'Compact');
    expect(extractConfigurations(withoutCompact).map((c) => c.name)).toEqual(['HeavyDuty']);
    expect(parseForma(withoutCompact).diagnostics).toHaveLength(0);

    // Deleting a nonexistent config is a no-op
    expect(deleteConfiguration(withoutCompact, 'Missing')).toBe(withoutCompact);
  });

  it('detects active configuration accurately including partial configs and specificity tie-breaking', () => {
    expect(detectActiveConfiguration(MOTOR_MOUNT_WITH_CONFIGS)).toBeNull();

    const compact = applyConfiguration(MOTOR_MOUNT_WITH_CONFIGS, 'Compact');
    expect(detectActiveConfiguration(compact)).toBe('Compact');

    // Changing one overridden param makes active config null
    const drifted = rewriteParamValue(compact, 'pilot_d', 20);
    expect(detectActiveConfiguration(drifted)).toBeNull();

    // Changing an UNLISTED param keeps Compact active
    const cornerChanged = rewriteParamValue(compact, 'corner_r', 8);
    expect(detectActiveConfiguration(cornerChanged)).toBe('Compact');

    // Most specific matching configuration wins when a subset also matches
    const layered = `// @config Base: w=40mm
// @config BaseTall: w=40mm, h=80mm
param w = 40mm
param h = 80mm
part p = box(w, w, h)
`;
    expect(detectActiveConfiguration(layered)).toBe('BaseTall');
    const shortBase = rewriteParamValue(layered, 'h', 20);
    expect(detectActiveConfiguration(shortBase)).toBe('Base');
  });
});
