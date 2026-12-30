import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MATERIALS } from '../../analysis/materials';
import { FORMA_CLI_VERSION, runCli } from '../../cli/formaCli';
import {
  ensureNodeKernel,
  getNodeFs,
  getNodeOs,
  getNodePath,
  type FormaInspectionReport,
} from '../../cli/nodeKernel';
import { FormaBuildCache, evaluateProgram } from '../evaluator';

function cleanupRawParts(rawParts: { shape: { delete: () => void } }[]): void {
  for (const rp of rawParts) {
    try {
      rp.shape.delete();
    } catch {
      // ignore
    }
  }
}

const createdTempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const [fs, os, path] = await Promise.all([getNodeFs(), getNodeOs(), getNodePath()]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdTempDirs.push(dir);
  return dir;
}

beforeAll(async () => {
  await ensureNodeKernel();
}, 60_000);

afterEach(async () => {
  if (createdTempDirs.length === 0) return;
  const fs = await getNodeFs();
  while (createdTempDirs.length > 0) {
    const dir = createdTempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

describe('Track B: Kernel material(...) Pipe Operation', () => {
  it('propagates material("al6061") PBR color, opacity, and material id onto TessellatedPart and across cache hits', () => {
    const cache = new FormaBuildCache();
    const source = `
part housing = box(40mm, 30mm, 12mm)
  |> material("al6061")
  |> fillet(edges: vertical, r: 3mm)
  |> hole(d: 6mm, face: top, through: true)
`;
    const first = evaluateProgram(source, { cache });
    try {
      expect(first.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(first.parts).toHaveLength(1);
      const part = first.parts[0];
      expect(part.material).toBe('al6061');
      expect(part.color).toBe(MATERIALS.al6061.pbr.colorHex);
      expect(part.opacity).toBe(1);
    } finally {
      cleanupRawParts(first.rawParts);
    }

    // Second build hits both solid & mesh caches and must still preserve material metadata!
    const second = evaluateProgram(source, { cache });
    try {
      expect(second.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(second.stats.cacheHits).toBeGreaterThan(0);
      expect(second.parts).toHaveLength(1);
      expect(second.parts[0].material).toBe('al6061');
      expect(second.parts[0].color).toBe(MATERIALS.al6061.pbr.colorHex);
      expect(second.parts[0].opacity).toBe(1);
    } finally {
      cleanupRawParts(second.rawParts);
      cache.clear();
    }
  });

  it('sets crystal-clear translucent opacity for material("acrylic") and supports custom anodized color/opacity overrides', () => {
    const source = `
part window = box(50mm, 40mm, 4mm)
  |> material("acrylic")

part anodized_al = box(30mm, 30mm, 8mm)
  |> material("al6061")
  |> color("#e11d48")
  |> translate(x: 60mm)

part pre_colored = box(20mm, 20mm, 6mm)
  |> color("#10b981")
  |> opacity(0.75)
  |> material("acrylic")
  |> translate(x: 110mm)
`;
    const res = evaluateProgram(source, { useCache: false });
    try {
      expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(res.parts).toHaveLength(3);

      const [win, anodized, preColored] = res.parts;
      expect(win.material).toBe('acrylic');
      expect(win.color).toBe(MATERIALS.acrylic.pbr.colorHex);
      expect(win.opacity).toBeCloseTo(MATERIALS.acrylic.pbr.opacity, 3);
      expect(win.opacity).toBeLessThan(0.5);

      expect(anodized.material).toBe('al6061');
      expect(anodized.color).toBe('#e11d48');
      expect(anodized.opacity).toBe(1);

      expect(preColored.material).toBe('acrylic');
      expect(preColored.color).toBe('#10b981');
      expect(preColored.opacity).toBeCloseTo(0.75, 3);
    } finally {
      cleanupRawParts(res.rawParts);
    }
  });

  it('accepts unquoted keyword identifiers like material(brass), aliases, and warns cleanly on unknown materials', () => {
    const source = `
part bushing = cylinder(r: 10mm, h: 12mm) |> material(brass)
part shaft = cylinder(r: 4mm, h: 20mm) |> material("stainless") |> translate(x: 30mm)
part mystery = box(10mm, 10mm, 10mm) |> material("unobtanium") |> translate(x: 60mm)
`;
    const res = evaluateProgram(source, { useCache: false });
    try {
      const errors = res.diagnostics.filter((d) => d.severity === 'error');
      const warnings = res.diagnostics.filter((d) => d.severity === 'warning');
      expect(errors).toEqual([]);
      expect(warnings.length).toBeGreaterThanOrEqual(1);
      expect(warnings[0].message).toContain('unobtanium');
      expect(warnings[0].message).toContain('al6061');

      expect(res.parts).toHaveLength(3);
      expect(res.parts[0].material).toBe('brass');
      expect(res.parts[0].color).toBe(MATERIALS.brass.pbr.colorHex);
      expect(res.parts[1].material).toBe('steel304');
      expect(res.parts[1].color).toBe(MATERIALS.steel304.pbr.colorHex);
      expect(res.parts[2].material).toBeUndefined();
    } finally {
      cleanupRawParts(res.rawParts);
    }
  });

  it('preserves material through union, cut, translate, and extrude_face operations', () => {
    const source = `
part body = box(30mm, 30mm, 10mm)
  |> material("ti64")
  |> union(box(12mm, 12mm, 16mm))
  |> cut(cylinder(r: 4mm, h: 20mm))
  |> extrude_face(face: top, distance: 2mm)
`;
    const res = evaluateProgram(source, { useCache: false });
    try {
      expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(res.parts).toHaveLength(1);
      expect(res.parts[0].material).toBe('ti64');
      expect(res.parts[0].color).toBe(MATERIALS.ti64.pbr.colorHex);
    } finally {
      cleanupRawParts(res.rawParts);
    }
  });
});

describe('Track B: Persistent Parametric Assembly Mates', () => {
  it('keeps cap flush on top and XY-aligned to plate with ZERO drift when plate_t changes from 8mm to 18mm', () => {
    const cache = new FormaBuildCache();
    const makeSource = (plateT: number) => `
param plate_t = ${plateT}mm

part plate = box(50mm, 40mm, plate_t)
  |> translate(x: 17mm, y: -9mm, z: 0mm)
  |> material("al6061")

part cap = box(20mm, 16mm, 6mm)
  |> translate(x: -45mm, y: 30mm, z: -20mm)
  |> align_xy(plate)
  |> sit_on(plate)
  |> material("brass")
`;

    // Build 1: plate_t = 8mm
    const b1 = evaluateProgram(makeSource(8), { cache });
    try {
      expect(b1.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(b1.parts).toHaveLength(2);
      const [plate, cap] = b1.parts;

      expect(plate.bbox.max[2]).toBeCloseTo(8.0, 3);
      expect(cap.bbox.min[2]).toBeCloseTo(8.0, 3);
      expect(cap.bbox.max[2]).toBeCloseTo(14.0, 3);

      const plateCx = (plate.bbox.min[0] + plate.bbox.max[0]) * 0.5;
      const plateCy = (plate.bbox.min[1] + plate.bbox.max[1]) * 0.5;
      const capCx = (cap.bbox.min[0] + cap.bbox.max[0]) * 0.5;
      const capCy = (cap.bbox.min[1] + cap.bbox.max[1]) * 0.5;
      expect(Math.abs(capCx - plateCx)).toBeLessThan(0.001);
      expect(Math.abs(capCy - plateCy)).toBeLessThan(0.001);
    } finally {
      cleanupRawParts(b1.rawParts);
    }

    // Build 2 (same cache): plate_t = 18mm -> cap automatically moves to z = 18.0mm!
    const b2 = evaluateProgram(makeSource(18), { cache });
    try {
      expect(b2.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(b2.parts).toHaveLength(2);
      const [plate, cap] = b2.parts;

      expect(plate.bbox.max[2]).toBeCloseTo(18.0, 3);
      expect(cap.bbox.min[2]).toBeCloseTo(18.0, 3);
      expect(cap.bbox.max[2]).toBeCloseTo(24.0, 3);

      const plateCx = (plate.bbox.min[0] + plate.bbox.max[0]) * 0.5;
      const plateCy = (plate.bbox.min[1] + plate.bbox.max[1]) * 0.5;
      const capCx = (cap.bbox.min[0] + cap.bbox.max[0]) * 0.5;
      const capCy = (cap.bbox.min[1] + cap.bbox.max[1]) * 0.5;
      expect(Math.abs(capCx - plateCx)).toBeLessThan(0.001);
      expect(Math.abs(capCy - plateCy)).toBeLessThan(0.001);
      expect(cap.material).toBe('brass');
    } finally {
      cleanupRawParts(b2.rawParts);
      cache.clear();
    }
  });

  it('supports sit_on offset, mate_top alias, mate_concentric alias, and mate_center', () => {
    const source = `
part anchor = box(30mm, 20mm, 10mm)
  |> translate(x: 12mm, y: -8mm, z: 5mm)

part spaced_top = box(10mm, 10mm, 4mm)
  |> mate_concentric(anchor)
  |> mate_top(anchor, offset: 2.5mm)

part centered = box(6mm, 6mm, 6mm)
  |> translate(x: -50mm, y: 40mm, z: 100mm)
  |> mate_center(anchor)
`;
    const res = evaluateProgram(source, { useCache: false });
    try {
      expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(res.parts).toHaveLength(3);
      const [anchor, spacedTop, centered] = res.parts;

      const anchorCx = (anchor.bbox.min[0] + anchor.bbox.max[0]) * 0.5;
      const anchorCy = (anchor.bbox.min[1] + anchor.bbox.max[1]) * 0.5;
      const anchorCz = (anchor.bbox.min[2] + anchor.bbox.max[2]) * 0.5;

      // mate_top with offset: 2.5mm -> anchor.max_z (15) + 2.5 = 17.5
      expect(spacedTop.bbox.min[2]).toBeCloseTo(17.5, 3);
      expect((spacedTop.bbox.min[0] + spacedTop.bbox.max[0]) * 0.5).toBeCloseTo(anchorCx, 3);
      expect((spacedTop.bbox.min[1] + spacedTop.bbox.max[1]) * 0.5).toBeCloseTo(anchorCy, 3);

      // mate_center aligns X, Y, AND Z centers
      expect((centered.bbox.min[0] + centered.bbox.max[0]) * 0.5).toBeCloseTo(anchorCx, 3);
      expect((centered.bbox.min[1] + centered.bbox.max[1]) * 0.5).toBeCloseTo(anchorCy, 3);
      expect((centered.bbox.min[2] + centered.bbox.max[2]) * 0.5).toBeCloseTo(anchorCz, 3);
    } finally {
      cleanupRawParts(res.rawParts);
    }
  });

  it('mate_flush places subjects accurately on all 6 faces (top, bottom, right, left, back, front) with offset', () => {
    const source = `
part anchor = box(20mm, 16mm, 12mm)
  |> translate(x: 5mm, y: -3mm, z: 4mm)

part on_right  = box(6mm, 6mm, 6mm) |> mate_flush(anchor, face: right,  offset: 2mm)
part on_left   = box(6mm, 6mm, 6mm) |> mate_flush(anchor, face: left,   offset: 1.5mm)
part on_back   = box(6mm, 6mm, 6mm) |> mate_flush(anchor, face: back,   offset: 3mm)
part on_front  = box(6mm, 6mm, 6mm) |> mate_flush(anchor, face: front,  offset: 2.5mm)
part on_top    = box(6mm, 6mm, 6mm) |> mate_flush(anchor, face: top,    offset: 1mm)
part on_bottom = box(6mm, 6mm, 6mm) |> mate_flush(anchor, face: bottom, offset: 4mm)
`;
    const res = evaluateProgram(source, { useCache: false });
    try {
      expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(res.parts).toHaveLength(7);
      const [anchor, right, left, back, front, top, bottom] = res.parts;

      // right: subject.min_x === anchor.max_x + 2.0
      expect(right.bbox.min[0]).toBeCloseTo(anchor.bbox.max[0] + 2.0, 3);
      // left: subject.max_x === anchor.min_x - 1.5
      expect(left.bbox.max[0]).toBeCloseTo(anchor.bbox.min[0] - 1.5, 3);
      // back: subject.min_y === anchor.max_y + 3.0
      expect(back.bbox.min[1]).toBeCloseTo(anchor.bbox.max[1] + 3.0, 3);
      // front: subject.max_y === anchor.min_y - 2.5
      expect(front.bbox.max[1]).toBeCloseTo(anchor.bbox.min[1] - 2.5, 3);
      // top: subject.min_z === anchor.max_z + 1.0
      expect(top.bbox.min[2]).toBeCloseTo(anchor.bbox.max[2] + 1.0, 3);
      // bottom: subject.max_z === anchor.min_z - 4.0
      expect(bottom.bbox.max[2]).toBeCloseTo(anchor.bbox.min[2] - 4.0, 3);
    } finally {
      cleanupRawParts(res.rawParts);
    }
  });

  it('allows part declarations to serve as direct mate anchors in subsequent parts (e.g. hex_nut on base_plate)', () => {
    const source = `
param base_h = 10mm

part base_plate = box(40mm, 40mm, base_h)
  |> translate(x: 15mm, y: 20mm)
  |> material("al6061")

part top_nut = hex_nut("M6")
  |> align_xy(base_plate)
  |> sit_on(base_plate)
  |> material("steel304")
`;
    const res = evaluateProgram(source, { useCache: false });
    try {
      expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(res.parts).toHaveLength(2);
      const [basePlate, topNut] = res.parts;

      expect(topNut.bbox.min[2]).toBeCloseTo(basePlate.bbox.max[2], 3);
      expect(topNut.bbox.min[2]).toBeCloseTo(10.0, 3);

      const plateCx = (basePlate.bbox.min[0] + basePlate.bbox.max[0]) * 0.5;
      const plateCy = (basePlate.bbox.min[1] + basePlate.bbox.max[1]) * 0.5;
      const nutCx = (topNut.bbox.min[0] + topNut.bbox.max[0]) * 0.5;
      const nutCy = (topNut.bbox.min[1] + topNut.bbox.max[1]) * 0.5;
      expect(Math.abs(nutCx - plateCx)).toBeLessThan(0.01);
      expect(Math.abs(nutCy - plateCy)).toBeLessThan(0.01);
      expect(basePlate.material).toBe('al6061');
      expect(topNut.material).toBe('steel304');
    } finally {
      cleanupRawParts(res.rawParts);
    }
  });

  it('propagates transitive multi-part mate chains automatically when root parameters change', () => {
    const buildStack = (baseH: number, riserH: number) => `
param base_h = ${baseH}mm
param riser_h = ${riserH}mm

part base = box(40mm, 40mm, base_h)
part riser = cylinder(r: 12mm, h: riser_h) |> align_xy(base) |> sit_on(base)
part lid = box(24mm, 24mm, 4mm) |> align_xy(riser) |> sit_on(riser)
`;
    const r1 = evaluateProgram(buildStack(6, 10), { useCache: false });
    try {
      expect(r1.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(r1.parts[1].bbox.min[2]).toBeCloseTo(6.0, 3);
      expect(r1.parts[2].bbox.min[2]).toBeCloseTo(16.0, 3);
    } finally {
      cleanupRawParts(r1.rawParts);
    }

    const r2 = evaluateProgram(buildStack(14, 22), { useCache: false });
    try {
      expect(r2.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(r2.parts[1].bbox.min[2]).toBeCloseTo(14.0, 3);
      expect(r2.parts[2].bbox.min[2]).toBeCloseTo(36.0, 3);
    } finally {
      cleanupRawParts(r2.rawParts);
    }
  });
});

describe('Track B: CLI Hardware Assertions CI Gate (forma check)', () => {
  it('reports FORMA_CLI_VERSION 1.0.0 via --version', async () => {
    expect(FORMA_CLI_VERSION).toBe('1.0.0');
    let out = '';
    const code = await runCli(['--version'], { stdout: (s) => (out += s), stderr: () => {} });
    expect(code).toBe(0);
    expect(out.trim()).toBe('forma 1.0.0');
  });

  it('exits 0 when all // @assert rules pass and prints Hardware Assertions block in human & JSON reports', async () => {
    const [fs, path] = await Promise.all([getNodeFs(), getNodePath()]);
    const tmpDir = await makeTempDir('forma-ci-pass-');
    const formaPath = path.join(tmpDir, 'mated_assembly.forma');

    const source = `
// @assert [Zero Collisions] collisions == 0
// @assert [Fits Plate] fits_build_plate == true
// @assert [Under 200g] mass < 200g
// @assert [Safe Under 100N] safety_factor >= 1.5
// @assert [Two Parts] part_count == 2

part base_plate = box(40mm, 40mm, 8mm)
  |> material("al6061")

part acrylic_lid = box(36mm, 36mm, 4mm)
  |> align_xy(base_plate)
  |> sit_on(base_plate, offset: 0.5mm)
  |> material("acrylic")
`;
    fs.writeFileSync(formaPath, source);

    // Human-readable check
    let humanOut = '';
    let humanErr = '';
    const humanCode = await runCli(['check', formaPath], {
      stdout: (s) => (humanOut += s),
      stderr: (s) => (humanErr += s),
    });
    expect(humanErr).toBe('');
    expect(humanCode).toBe(0);
    expect(humanOut).toContain('Forma Check [PASS]');
    expect(humanOut).toContain('Hardware Assertions (5/5 passed):');
    expect(humanOut).toContain('✓');
    expect(humanOut).not.toContain('✗');

    // JSON check
    let jsonOut = '';
    let jsonErr = '';
    const jsonCode = await runCli(['check', formaPath, '--json'], {
      stdout: (s) => (jsonOut += s),
      stderr: (s) => (jsonErr += s),
    });
    expect(jsonErr).toBe('');
    expect(jsonCode).toBe(0);

    const parsed = JSON.parse(jsonOut) as FormaInspectionReport & { file: string };
    expect(parsed.ok).toBe(true);
    expect(parsed.assertions.total).toBe(5);
    expect(parsed.assertions.passed).toBe(5);
    expect(parsed.assertions.failed).toBe(0);
    expect(parsed.assertions.allPassed).toBe(true);
    expect(parsed.parts[0].material).toBe('al6061');
    expect(parsed.parts[1].material).toBe('acrylic');
  }, 60_000);

  it('exits 1 in CI when any // @assert rule fails (e.g. // @assert mass < 1g) despite 0 compile errors', async () => {
    const [fs, path] = await Promise.all([getNodeFs(), getNodePath()]);
    const tmpDir = await makeTempDir('forma-ci-fail-');
    const formaPath = path.join(tmpDir, 'overweight.forma');

    const source = `
// @assert [Fits Build Plate] fits_build_plate == true
// @assert [Impossible Weight Budget] mass < 1g

part block = box(30mm, 30mm, 15mm)
  |> material("al6061")
`;
    fs.writeFileSync(formaPath, source);

    // Human-readable check -> must report FAIL and exit 1
    let humanOut = '';
    let humanErr = '';
    const humanCode = await runCli(['check', formaPath], {
      stdout: (s) => (humanOut += s),
      stderr: (s) => (humanErr += s),
    });
    expect(humanErr).toBe('');
    expect(humanCode).toBe(1);
    expect(humanOut).toContain('Forma Check [FAIL]');
    expect(humanOut).toContain('Hardware Assertions (1/2 passed):');
    expect(humanOut).toContain('✓');
    expect(humanOut).toContain('✗');
    expect(humanOut).toContain('Impossible Weight Budget');

    // JSON check -> ok: false, errorCount: 0, assertions.allPassed: false, exit 1
    let jsonOut = '';
    const jsonCode = await runCli(['check', formaPath, '--json'], {
      stdout: (s) => (jsonOut += s),
      stderr: () => {},
    });
    expect(jsonCode).toBe(1);

    const parsed = JSON.parse(jsonOut) as FormaInspectionReport & { file: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.errorCount).toBe(0);
    expect(parsed.parts).toHaveLength(1);
    expect(parsed.assertions.total).toBe(2);
    expect(parsed.assertions.passed).toBe(1);
    expect(parsed.assertions.failed).toBe(1);
    expect(parsed.assertions.allPassed).toBe(false);
    expect(parsed.assertions.results[1].passed).toBe(false);
  }, 60_000);
});
