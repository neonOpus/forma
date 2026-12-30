import { describe, expect, it } from 'vitest';
import { parseForma } from '../../dsl/parser';
import {
  HOLE_STANDARDS,
  formatHolePipeCall,
  getHoleStandard,
  resolveHoleDimensions,
} from '../holeStandards';

function expectHolePipeParsesCleanly(holePipe: string): void {
  const source = `part plate = box(80mm, 60mm, 16mm) |> ${holePipe}`;
  const { diagnostics } = parseForma(source);
  expect(diagnostics, `Diagnostics for:\n${source}`).toHaveLength(0);
}

describe('holeStandards — ISO Metric & ANSI UNC engineering database', () => {
  it('contains all required ISO Metric and ANSI UNC fastener specifications', () => {
    const metricIds = ['M2', 'M2.5', 'M3', 'M4', 'M5', 'M6', 'M8', 'M10', 'M12', 'M16'];
    const ansiIds = ['#4-40', '#6-32', '#8-32', '#10-24', '1/4-20', '5/16-18', '3/8-16', '1/2-13'];

    for (const id of metricIds) {
      const spec = getHoleStandard(id);
      expect(spec, `Missing metric spec ${id}`).toBeDefined();
      expect(spec?.system).toBe('metric_iso');
      expect(spec?.countersink.angleDeg).toBe(90);
    }

    for (const id of ansiIds) {
      const spec = getHoleStandard(id);
      expect(spec, `Missing ANSI UNC spec ${id}`).toBeDefined();
      expect(spec?.system).toBe('ansi_unc');
      expect(spec?.countersink.angleDeg).toBe(82);
    }

    expect(HOLE_STANDARDS.length).toBe(metricIds.length + ansiIds.length);
  });

  it('matches exact ISO 273 clearance, coarse tap drill, DIN 912 CBore, and ISO 10642 CSink specs', () => {
    const m3 = getHoleStandard('M3')!;
    expect(m3.clearance).toEqual({ close: 3.2, normal: 3.4, loose: 3.6 });
    expect(m3.pitchMm).toBe(0.5);
    expect(m3.tapDrillMm).toBe(2.5);
    expect(m3.counterbore.diameterMm).toBe(6.0);
    expect(m3.counterbore.depthMm).toBe(3.2);
    expect(m3.countersink.diameterMm).toBe(6.4);
    expect(m3.countersink.angleDeg).toBe(90);

    const m4 = getHoleStandard('M4')!;
    expect(m4.clearance).toEqual({ close: 4.3, normal: 4.5, loose: 4.8 });
    expect(m4.tapDrillMm).toBe(3.3);
    expect(m4.counterbore.diameterMm).toBe(7.6);
    expect(m4.counterbore.depthMm).toBe(4.2);
    expect(m4.countersink.diameterMm).toBe(8.6);

    const m5 = getHoleStandard('M5')!;
    expect(m5.clearance).toEqual({ close: 5.3, normal: 5.5, loose: 5.8 });
    expect(m5.tapDrillMm).toBe(4.2);
    expect(m5.counterbore.diameterMm).toBe(9.2);
    expect(m5.counterbore.depthMm).toBe(5.2);
    expect(m5.countersink.diameterMm).toBe(10.6);

    const m6 = getHoleStandard('M6')!;
    expect(m6.clearance).toEqual({ close: 6.4, normal: 6.6, loose: 7.0 });
    expect(m6.tapDrillMm).toBe(5.0);
    expect(m6.counterbore.diameterMm).toBe(11.0);
    expect(m6.counterbore.depthMm).toBe(6.2);
    expect(m6.countersink.diameterMm).toBe(12.8);

    const m8 = getHoleStandard('M8')!;
    expect(m8.clearance).toEqual({ close: 8.4, normal: 9.0, loose: 10.0 });
    expect(m8.tapDrillMm).toBe(6.8);
    expect(m8.counterbore.diameterMm).toBe(14.0);
    expect(m8.counterbore.depthMm).toBe(8.2);
    expect(m8.countersink.diameterMm).toBe(16.8);

    const m10 = getHoleStandard('M10')!;
    expect(m10.clearance).toEqual({ close: 10.5, normal: 11.0, loose: 12.0 });
    expect(m10.tapDrillMm).toBe(8.5);
    expect(m10.counterbore.diameterMm).toBe(17.0);
    expect(m10.counterbore.depthMm).toBe(10.2);
    expect(m10.countersink.diameterMm).toBe(20.8);

    expect(getHoleStandard('M12')?.tapDrillMm).toBe(10.2);
    expect(getHoleStandard('M16')?.tapDrillMm).toBe(14.0);
  });

  it('satisfies engineering monotonicity invariants across every ISO & ANSI standard', () => {
    for (const spec of HOLE_STANDARDS) {
      expect(spec.pitchMm).toBeGreaterThan(0);
      expect(spec.tapDrillMm).toBeGreaterThan(0);
      expect(spec.tapDrillMm).toBeLessThan(spec.nominalMm);
      expect(spec.nominalMm).toBeLessThan(spec.clearance.close);
      expect(spec.clearance.close).toBeLessThan(spec.clearance.normal);
      expect(spec.clearance.normal).toBeLessThan(spec.clearance.loose);
      expect(spec.counterbore.diameterMm).toBeGreaterThan(spec.clearance.loose);
      expect(spec.counterbore.depthMm).toBeGreaterThan(0);
      expect(spec.countersink.diameterMm).toBeGreaterThan(spec.clearance.loose);
    }
  });

  it('performs case-insensitive lookup and returns undefined for custom / unknown IDs', () => {
    expect(getHoleStandard('m5')?.id).toBe('M5');
    expect(getHoleStandard('  1/4-20 ')?.id).toBe('1/4-20');
    expect(getHoleStandard('custom')).toBeUndefined();
    expect(getHoleStandard('unknown-bolt')).toBeUndefined();
  });

  it('resolves clearance, tapped, counterbore, countersink, and custom dimensions accurately', () => {
    const m5Close = resolveHoleDimensions({ standardId: 'M5', style: 'simple', fit: 'close' });
    expect(m5Close.diameterMm).toBe(5.3);
    expect(m5Close.counterboreD).toBeUndefined();
    expect(m5Close.countersinkD).toBeUndefined();

    const m5Tap = resolveHoleDimensions({ standardId: 'M5', style: 'tapped' });
    expect(m5Tap.diameterMm).toBe(4.2);
    expect(m5Tap.summary).toContain('M5×0.8');

    const m5Cb = resolveHoleDimensions({ standardId: 'M5', style: 'counterbore' });
    expect(m5Cb.diameterMm).toBe(5.5);
    expect(m5Cb.counterboreD).toBe(9.2);
    expect(m5Cb.counterboreDepth).toBe(5.2);
    expect(m5Cb.countersinkD).toBeUndefined();

    const m5Cs = resolveHoleDimensions({ standardId: 'M5', style: 'countersink' });
    expect(m5Cs.diameterMm).toBe(5.5);
    expect(m5Cs.countersinkD).toBe(10.6);
    expect(m5Cs.countersinkAngle).toBe(90);
    expect(m5Cs.counterboreD).toBeUndefined();

    const q20Cs = resolveHoleDimensions({ standardId: '1/4-20', style: 'countersink' });
    expect(q20Cs.diameterMm).toBeCloseTo(6.76, 2);
    expect(q20Cs.countersinkD).toBeCloseTo(13.46, 2);
    expect(q20Cs.countersinkAngle).toBe(82);

    const customOverride = resolveHoleDimensions({
      standardId: 'M5',
      style: 'counterbore',
      diameterMm: 5.8,
      counterboreD: 10.0,
      counterboreDepth: 6.0,
    });
    expect(customOverride.diameterMm).toBe(5.8);
    expect(customOverride.counterboreD).toBe(10.0);
    expect(customOverride.counterboreDepth).toBe(6.0);
  });

  it('formats valid .forma hole(...) pipe calls that parse cleanly with zero diagnostics', () => {
    const calls = [
      formatHolePipeCall({
        standardId: 'M5',
        style: 'simple',
        face: 'top',
        through: true,
      }),
      formatHolePipeCall({
        standardId: 'M4',
        style: 'tapped',
        face: 'top',
        at: [12, -8, 16],
        through: false,
        depthMm: 10,
      }),
      formatHolePipeCall({
        standardId: 'M5',
        style: 'counterbore',
        face: 'face(near: [0mm, 0mm, 16mm])',
        at: [10, 10, 16],
        through: true,
      }),
      formatHolePipeCall({
        standardId: 'M5',
        style: 'countersink',
        face: 'top',
        through: true,
      }),
      formatHolePipeCall({
        standardId: '1/4-20',
        style: 'countersink',
        face: 'top',
        at: [-15, 0, 16],
        through: false,
        depthMm: 12,
      }),
      formatHolePipeCall({
        standardId: 'custom',
        style: 'counterbore',
        diameterMm: 7.5,
        counterboreD: 13.5,
        counterboreDepth: 4.5,
        face: 'top',
        through: true,
      }),
    ];

    expect(calls[0]).toBe('hole(d: 5.5mm, face: top, through: true)');
    expect(calls[1]).toBe('hole(d: 3.3mm, face: top, at: [12mm, -8mm, 16mm], depth: 10mm)');
    expect(calls[2]).toBe(
      'hole(d: 5.5mm, face: face(near: [0mm, 0mm, 16mm]), at: [10mm, 10mm, 16mm], through: true, counterbore_d: 9.2mm, counterbore_depth: 5.2mm)'
    );
    expect(calls[3]).toBe(
      'hole(d: 5.5mm, face: top, through: true, countersink_d: 10.6mm, countersink_angle: 90)'
    );
    expect(calls[4]).toBe(
      'hole(d: 6.76mm, face: top, at: [-15mm, 0mm, 16mm], depth: 12mm, countersink_d: 13.46mm, countersink_angle: 82)'
    );
    expect(calls[5]).toBe(
      'hole(d: 7.5mm, face: top, through: true, counterbore_d: 13.5mm, counterbore_depth: 4.5mm)'
    );

    for (const call of calls) {
      expectHolePipeParsesCleanly(call);
    }
  });
});
