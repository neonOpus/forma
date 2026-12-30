import { describe, expect, it } from 'vitest';
import {
  addDeclarativeMate,
  buildBomRows,
  deleteMate,
  extractAssemblyModel,
  formatBomCsv,
  formatMateCall,
  setPartMaterial,
  toggleGroundPart,
  updateMateOffset,
} from '../assembly';
import { parseForma } from '../parser';
import { toggleSuppressPart } from '../rewriter';
import { analyzeDfm } from '../../analysis/dfm';
import { CAD_PRESETS } from '../../examples/presets';
import type { TessellatedPart } from '../../kernel/types';

function makeMockPart(opts: {
  id: string;
  name: string;
  size: [number, number, number];
  volumeMm3: number;
  material?: string;
  color?: string;
}): TessellatedPart {
  const [sx, sy, sz] = opts.size;
  return {
    id: opts.id,
    name: opts.name,
    color: opts.color ?? '#5b8def',
    opacity: 1,
    material: opts.material,
    positions: new Float32Array(0),
    normals: new Float32Array(0),
    indices: new Uint32Array(0),
    triangleFaceIds: new Int32Array(0),
    faces: [],
    edges: [],
    bbox: {
      min: [0, 0, 0],
      max: [sx, sy, sz],
      size: [sx, sy, sz],
    },
    volumeMm3: opts.volumeMm3,
    surfaceAreaMm2: 2 * (sx * sy + sy * sz + sz * sx),
  };
}

describe('Forma Assembly Engine (src/dsl/assembly.ts)', () => {
  describe('extractAssemblyModel', () => {
    it('extracts components, persistent mates, materials, and DOF from the PBR Optical Sensor Pod preset', () => {
      const preset = CAD_PRESETS.find((p) => p.id === 'pbr-optical-housing');
      expect(preset).toBeDefined();

      const model = extractAssemblyModel(preset!.code);
      expect(model.components.map((c) => c.name)).toEqual([
        'housing_base',
        'brass_bushing',
        'retention_ring',
        'optical_window',
      ]);
      expect(model.suppressedParts).toEqual([]);
      expect(model.groundedParts.size).toBe(0);

      const housing = model.components[0];
      expect(housing.material).toBe('al6061');
      expect(housing.dofStatus).toBe('floating');
      expect(housing.dofCount).toBe(6);
      expect(housing.constrainedAxes).toEqual([]);
      expect(housing.matesOut).toHaveLength(0);
      expect(housing.matesInCount).toBe(4); // align_xy x3 + sit_on x1

      const bushing = model.components[1];
      expect(bushing.material).toBe('brass');
      expect(bushing.dofStatus).toBe('partial');
      expect(bushing.dofCount).toBe(2);
      expect(bushing.constrainedAxes).toEqual(['X', 'Y']);
      expect(bushing.matesOut).toHaveLength(1);
      expect(bushing.matesOut[0].kind).toBe('align_xy');
      expect(bushing.matesOut[0].anchorName).toBe('housing_base');

      const ring = model.components[2];
      expect(ring.material).toBe('steel304');
      expect(ring.dofStatus).toBe('constrained');
      expect(ring.dofCount).toBe(0);
      expect(ring.constrainedAxes).toEqual(['X', 'Y', 'Z']);
      expect(ring.matesOut).toHaveLength(2);
      expect(ring.matesOut[1].kind).toBe('sit_on');
      expect(ring.matesOut[1].offsetMm).toBe(0.2);
      expect(ring.matesInCount).toBe(1);

      const windowPart = model.components[3];
      expect(windowPart.material).toBe('acrylic');
      expect(windowPart.dofStatus).toBe('constrained');
      expect(windowPart.dofCount).toBe(0);
      expect(windowPart.matesOut).toHaveLength(2);
      expect(windowPart.matesOut[1].anchorName).toBe('retention_ring');
      expect(windowPart.matesOut[1].offsetMm).toBe(0.2);

      expect(model.mates).toHaveLength(5);
    });

    it('parses all mate operations, aliases, named/positional args, units, and DOF statuses', () => {
      const src = `
// @ground base, frame // fixed datum parts
part base = box(60mm, 60mm, 10mm) |> material("aluminum")
part frame = box(80mm, 80mm, 5mm)

part on_top = box(20mm, 20mm, 10mm)
  |> mate_top(anchor: base, gap: 0.25cm)

part concentric = cylinder(d: 10mm, h: 20mm)
  |> mate_concentric(to: base, dx: 5mm, dy: -2.5mm)

part centered = box(15mm, 15mm, 15mm)
  |> mate_center(base)

part side_block = box(10mm, 10mm, 10mm)
  |> mate_flush(base, face: right, offset: 1.5mm)
  |> mate_flush(base, "front", 0.5mm)

part full_flush = box(10mm, 10mm, 10mm)
  |> mate_flush(base, right)
  |> mate_flush(base, back)
  |> mate_flush(base, bottom, clearance: 1mm)
`;

      const model = extractAssemblyModel(src);
      expect(model.groundedParts.has('base')).toBe(true);
      expect(model.groundedParts.has('frame')).toBe(true);

      const byName = new Map(model.components.map((c) => [c.name, c]));

      expect(byName.get('base')!.grounded).toBe(true);
      expect(byName.get('base')!.dofStatus).toBe('grounded');
      expect(byName.get('base')!.dofCount).toBe(0);
      expect(byName.get('base')!.constrainedAxes).toEqual(['X', 'Y', 'Z', 'Rx', 'Ry', 'Rz']);
      expect(byName.get('base')!.material).toBe('al6061');

      const onTop = byName.get('on_top')!;
      expect(onTop.dofStatus).toBe('partial');
      expect(onTop.dofCount).toBe(3);
      expect(onTop.constrainedAxes).toEqual(['Z']);
      expect(onTop.matesOut[0].kind).toBe('sit_on');
      expect(onTop.matesOut[0].anchorName).toBe('base');
      expect(onTop.matesOut[0].offsetMm).toBe(2.5); // 0.25cm -> 2.5mm

      const concentric = byName.get('concentric')!;
      expect(concentric.dofStatus).toBe('partial');
      expect(concentric.dofCount).toBe(2);
      expect(concentric.constrainedAxes).toEqual(['X', 'Y']);
      expect(concentric.matesOut[0].kind).toBe('align_xy');
      expect(concentric.matesOut[0].dxMm).toBe(5);
      expect(concentric.matesOut[0].dyMm).toBe(-2.5);

      const centered = byName.get('centered')!;
      expect(centered.dofStatus).toBe('constrained');
      expect(centered.dofCount).toBe(0);
      expect(centered.constrainedAxes).toEqual(['X', 'Y', 'Z']);
      expect(centered.matesOut[0].kind).toBe('mate_center');

      const sideBlock = byName.get('side_block')!;
      expect(sideBlock.dofStatus).toBe('partial');
      expect(sideBlock.dofCount).toBe(1);
      expect(sideBlock.constrainedAxes).toEqual(['X', 'Y']);
      expect(sideBlock.matesOut[0].face).toBe('right');
      expect(sideBlock.matesOut[0].offsetMm).toBe(1.5);
      expect(sideBlock.matesOut[1].face).toBe('front');
      expect(sideBlock.matesOut[1].offsetMm).toBe(0.5);

      const fullFlush = byName.get('full_flush')!;
      expect(fullFlush.dofStatus).toBe('constrained');
      expect(fullFlush.dofCount).toBe(0);
      expect(fullFlush.constrainedAxes).toEqual(['X', 'Y', 'Z']);
      expect(fullFlush.matesOut[2].face).toBe('bottom');
      expect(fullFlush.matesOut[2].offsetMm).toBe(1);
    });

    it('includes suppressed parts in suppressedParts and components with suppressed: true', () => {
      const baseSrc = `part base = box(40mm, 40mm, 10mm)
part lid = box(40mm, 40mm, 4mm)
  |> sit_on(base)
`;
      const { code: suppressedSrc } = toggleSuppressPart(baseSrc, 'lid');
      const model = extractAssemblyModel(suppressedSrc);

      expect(model.suppressedParts).toEqual(['lid']);
      expect(model.components).toHaveLength(2);
      expect(model.components[0]).toMatchObject({ name: 'base', suppressed: false });
      expect(model.components[1]).toMatchObject({ name: 'lid', suppressed: true });
      expect(model.mates).toHaveLength(0);
    });

    it('handles empty source cleanly', () => {
      const model = extractAssemblyModel('');
      expect(model.components).toEqual([]);
      expect(model.mates).toEqual([]);
      expect(model.suppressedParts).toEqual([]);
      expect(model.groundedParts.size).toBe(0);
    });

    it('parses every built-in CAD_PRESET cleanly without errors', () => {
      for (const preset of CAD_PRESETS) {
        const model = extractAssemblyModel(preset.code);
        expect(Array.isArray(model.components)).toBe(true);
        expect(Array.isArray(model.mates)).toBe(true);
        for (const mate of model.mates) {
          expect(mate.removableSpan.start).toBeGreaterThanOrEqual(0);
          expect(mate.removableSpan.end).toBeGreaterThan(mate.removableSpan.start);
        }
      }
    });
  });

  describe('toggleGroundPart', () => {
    it('inserts // @ground after header annotations and cleanly round-trips on unground', () => {
      const src = `// Assembly header
// @assert collisions == 0
part base = box(50mm, 50mm, 10mm)
part lid = box(50mm, 50mm, 4mm)
`;
      const grounded = toggleGroundPart(src, 'base');
      expect(grounded.grounded).toBe(true);
      expect(grounded.code).toBe(`// Assembly header
// @assert collisions == 0
// @ground base
part base = box(50mm, 50mm, 10mm)
part lid = box(50mm, 50mm, 4mm)
`);
      expect(extractAssemblyModel(grounded.code).groundedParts.has('base')).toBe(true);
      expect(parseForma(grounded.code).diagnostics).toHaveLength(0);

      const ungrounded = toggleGroundPart(grounded.code, 'base');
      expect(ungrounded.grounded).toBe(false);
      expect(ungrounded.code).toBe(src);
      expect(extractAssemblyModel(ungrounded.code).groundedParts.has('base')).toBe(false);
    });

    it('removes a single part from a comma-separated @ground line while preserving siblings', () => {
      const src = `// @ground base, frame
part base = box(50mm, 50mm, 10mm)
part frame = box(60mm, 60mm, 10mm)
`;
      const res = toggleGroundPart(src, 'base');
      expect(res.grounded).toBe(false);
      expect(res.code).toBe(`// @ground frame
part base = box(50mm, 50mm, 10mm)
part frame = box(60mm, 60mm, 10mm)
`);
      const model = extractAssemblyModel(res.code);
      expect(model.groundedParts.has('base')).toBe(false);
      expect(model.groundedParts.has('frame')).toBe(true);
    });

    it('preserves CRLF endings and inserts cleanly at line 0 when no header comments exist', () => {
      const crlfSrc = 'part base = box(50mm, 50mm, 10mm)\r\npart lid = box(40mm, 40mm, 4mm)\r\n';
      const grounded = toggleGroundPart(crlfSrc, 'base');
      expect(grounded.grounded).toBe(true);
      expect(grounded.code).toBe(
        '// @ground base\r\npart base = box(50mm, 50mm, 10mm)\r\npart lid = box(40mm, 40mm, 4mm)\r\n'
      );
      const ungrounded = toggleGroundPart(grounded.code, 'base');
      expect(ungrounded.grounded).toBe(false);
      expect(ungrounded.code).toBe(crlfSrc);
    });
  });

  describe('formatMateCall & addDeclarativeMate', () => {
    it('formats canonical DSL calls crisply for all 4 mate kinds', () => {
      expect(formatMateCall({ anchorPart: 'base', kind: 'sit_on' })).toBe('sit_on(base)');
      expect(formatMateCall({ anchorPart: 'base', kind: 'sit_on', offsetMm: 0 })).toBe(
        'sit_on(base)'
      );
      expect(formatMateCall({ anchorPart: 'base', kind: 'sit_on', offsetMm: 0.5 })).toBe(
        'sit_on(base, offset: 0.5mm)'
      );
      expect(
        formatMateCall({ anchorPart: 'housing', kind: 'mate_flush', face: 'right' })
      ).toBe('mate_flush(housing, face: right)');
      expect(
        formatMateCall({ anchorPart: 'housing', kind: 'mate_flush', face: 'right', offsetMm: 1 })
      ).toBe('mate_flush(housing, face: right, offset: 1mm)');
      expect(formatMateCall({ anchorPart: 'base', kind: 'align_xy' })).toBe('align_xy(base)');
      expect(
        formatMateCall({ anchorPart: 'base', kind: 'align_xy', dxMm: 2, dyMm: -1.5 })
      ).toBe('align_xy(base, dx: 2mm, dy: -1.5mm)');
      expect(formatMateCall({ anchorPart: 'base', kind: 'mate_center' })).toBe(
        'mate_center(base)'
      );
    });

    it('appends mate without reordering when anchor is already declared before moving part', () => {
      const src = `part base = box(50mm, 50mm, 10mm)

part lid = box(40mm, 40mm, 4mm)
`;
      const res = addDeclarativeMate(src, {
        movingPart: 'lid',
        anchorPart: 'base',
        kind: 'sit_on',
        offsetMm: 0.5,
      });

      expect(res.error).toBeUndefined();
      expect(res.reordered).toBe(false);
      expect(res.pipeCall).toBe('sit_on(base, offset: 0.5mm)');
      expect(parseForma(res.code).diagnostics).toHaveLength(0);

      const model = extractAssemblyModel(res.code);
      expect(model.mates).toHaveLength(1);
      expect(model.mates[0]).toMatchObject({
        partName: 'lid',
        anchorName: 'base',
        kind: 'sit_on',
        offsetMm: 0.5,
      });
    });

    it('auto-reorders safely when anchor is declared AFTER moving part', () => {
      const src = `param w = 40mm

part cap = box(20mm, 20mm, 5mm)
  |> color("#f59e0b")

part base = box(w, w, 10mm)
  |> material("al6061")
`;
      const res = addDeclarativeMate(src, {
        movingPart: 'cap',
        anchorPart: 'base',
        kind: 'mate_flush',
        face: 'right',
        offsetMm: 1,
      });

      expect(res.error).toBeUndefined();
      expect(res.reordered).toBe(true);
      expect(res.pipeCall).toBe('mate_flush(base, face: right, offset: 1mm)');
      expect(parseForma(res.code).diagnostics).toHaveLength(0);

      const model = extractAssemblyModel(res.code);
      expect(model.components.map((c) => c.name)).toEqual(['base', 'cap']);
      expect(model.mates).toHaveLength(1);
      expect(model.mates[0]).toMatchObject({
        partName: 'cap',
        anchorName: 'base',
        kind: 'mate_flush',
        face: 'right',
        offsetMm: 1,
      });
    });

    it('moves transitive dependents along with movingPart during auto-reorder so no broken refs occur', () => {
      const src = `part a = box(20mm, 20mm, 10mm)

part b = box(10mm, 10mm, 5mm)
  |> sit_on(a)

part c = box(50mm, 50mm, 8mm)
`;
      const res = addDeclarativeMate(src, {
        movingPart: 'a',
        anchorPart: 'c',
        kind: 'sit_on',
      });

      expect(res.error).toBeUndefined();
      expect(res.reordered).toBe(true);
      expect(parseForma(res.code).diagnostics).toHaveLength(0);

      const model = extractAssemblyModel(res.code);
      // `c` must come first, then `a` (mated onto `c`), then `b` (mated onto `a`)!
      expect(model.components.map((c) => c.name)).toEqual(['c', 'a', 'b']);
      expect(model.mates.map((m) => `${m.partName}->${m.anchorName}`)).toEqual([
        'a->c',
        'b->a',
      ]);
    });

    it('does not falsely detect cycles when a part shares a name with a built-in op or primitive', () => {
      const src = `part bearing = bearing("608")

part housing = box(40mm, 40mm, 10mm)
  |> hole(d: 22mm, at: [0mm, 0mm, 0mm])
`;
      const res = addDeclarativeMate(src, {
        movingPart: 'bearing',
        anchorPart: 'housing',
        kind: 'mate_center',
      });

      expect(res.error).toBeUndefined();
      expect(res.reordered).toBe(true);
      expect(parseForma(res.code).diagnostics).toHaveLength(0);
      expect(extractAssemblyModel(res.code).components.map((c) => c.name)).toEqual([
        'housing',
        'bearing',
      ]);
    });

    it('blocks direct and transitive circular dependencies cleanly without mutating code', () => {
      const directSrc = `part base = box(50mm, 50mm, 10mm)
part lid = box(40mm, 40mm, 4mm)
  |> sit_on(base)
`;
      const directRes = addDeclarativeMate(directSrc, {
        movingPart: 'base',
        anchorPart: 'lid',
        kind: 'align_xy',
      });
      expect(directRes.error).toMatch(/circular/i);
      expect(directRes.reordered).toBe(false);
      expect(directRes.code).toBe(directSrc);

      const chainSrc = `part a = box(50mm, 50mm, 10mm)
part b = box(40mm, 40mm, 10mm) |> sit_on(a)
part c = box(30mm, 30mm, 10mm) |> sit_on(b)
`;
      const chainRes = addDeclarativeMate(chainSrc, {
        movingPart: 'a',
        anchorPart: 'c',
        kind: 'sit_on',
      });
      expect(chainRes.error).toMatch(/circular/i);
      expect(chainRes.reordered).toBe(false);
      expect(chainRes.code).toBe(chainSrc);

      // Indirect cycle via `let` helper
      const letCycleSrc = `part a = box(40mm, 40mm, 10mm)
let shifted_a = a |> translate(x: 20mm)
part b = box(20mm, 20mm, 10mm) |> sit_on(shifted_a)
`;
      const letCycleRes = addDeclarativeMate(letCycleSrc, {
        movingPart: 'a',
        anchorPart: 'b',
        kind: 'align_xy',
      });
      expect(letCycleRes.error).toMatch(/circular/i);
      expect(letCycleRes.code).toBe(letCycleSrc);

      // Indirect cycle via user `fn`
      const fnCycleSrc = `part a = box(40mm, 40mm, 10mm)
fn make_b() {
  box(20mm, 20mm, 10mm) |> sit_on(a)
}
part b = make_b()
`;
      const fnCycleRes = addDeclarativeMate(fnCycleSrc, {
        movingPart: 'a',
        anchorPart: 'b',
        kind: 'mate_center',
      });
      expect(fnCycleRes.error).toMatch(/circular/i);
      expect(fnCycleRes.code).toBe(fnCycleSrc);
    });

    it('auto-reorders cleanly in the middle of a multi-part file with sibling parts after the anchor', () => {
      const src = `param w = 40mm

part cap = box(20mm, 20mm, 5mm)

part base = box(w, w, 10mm)

part sensor = cylinder(d: 10mm, h: 12mm)
`;
      const res = addDeclarativeMate(src, {
        movingPart: 'cap',
        anchorPart: 'base',
        kind: 'sit_on',
      });
      expect(res.error).toBeUndefined();
      expect(res.reordered).toBe(true);
      expect(parseForma(res.code).diagnostics).toHaveLength(0);
      expect(extractAssemblyModel(res.code).components.map((c) => c.name)).toEqual([
        'base',
        'cap',
        'sensor',
      ]);
      // No triple blank lines introduced
      expect(res.code).not.toContain('\n\n\n');
    });

    it('rejects self-mates and unknown part names cleanly', () => {
      const src = `part base = box(40mm, 40mm, 10mm)\n`;
      const selfRes = addDeclarativeMate(src, {
        movingPart: 'base',
        anchorPart: 'base',
        kind: 'sit_on',
      });
      expect(selfRes.error).toBeDefined();
      expect(selfRes.code).toBe(src);

      const missingRes = addDeclarativeMate(src, {
        movingPart: 'base',
        anchorPart: 'ghost',
        kind: 'sit_on',
      });
      expect(missingRes.error).toMatch(/not found/i);
      expect(missingRes.code).toBe(src);
    });
  });

  describe('updateMateOffset & deleteMate', () => {
    it('updates sit_on and mate_flush offsets and faces surgically', () => {
      const src = `part base = box(50mm, 50mm, 10mm)
part lid = box(40mm, 40mm, 4mm)
  |> align_xy(base)
  |> sit_on(base, offset: 0.2mm)
  |> material("petg")
part side = box(10mm, 10mm, 10mm)
  |> mate_flush(base, face: right, offset: 1mm)
`;
      const model1 = extractAssemblyModel(src);
      const sitOn = model1.mates.find((m) => m.kind === 'sit_on')!;
      const flush = model1.mates.find((m) => m.kind === 'mate_flush')!;

      // Update sit_on offset to 0 (omits offset arg cleanly)
      const zeroed = updateMateOffset(src, sitOn, 0);
      expect(zeroed).toContain('|> sit_on(base)\n');
      expect(parseForma(zeroed).diagnostics).toHaveLength(0);

      // Update sit_on offset to 2.5mm
      const raised = updateMateOffset(src, sitOn, 2.5);
      expect(raised).toContain('|> sit_on(base, offset: 2.5mm)\n');
      expect(parseForma(raised).diagnostics).toHaveLength(0);

      // Update mate_flush face and negative offset
      const flipped = updateMateOffset(src, flush, -0.5, 'left');
      expect(flipped).toContain('|> mate_flush(base, face: left, offset: -0.5mm)');
      expect(parseForma(flipped).diagnostics).toHaveLength(0);
    });

    it('deletes multiline and inline mate steps cleanly with 0 diagnostics', () => {
      const multilineSrc = `part base = box(50mm, 50mm, 10mm)
part lid = box(40mm, 40mm, 4mm)
  |> align_xy(base)
  |> sit_on(base, offset: 0.5mm)
  |> color("#4f8ef7")
`;
      const m1 = extractAssemblyModel(multilineSrc);
      const sitOn = m1.mates.find((m) => m.kind === 'sit_on')!;
      const afterMulti = deleteMate(multilineSrc, sitOn);
      expect(afterMulti).toBe(`part base = box(50mm, 50mm, 10mm)
part lid = box(40mm, 40mm, 4mm)
  |> align_xy(base)
  |> color("#4f8ef7")
`);
      expect(parseForma(afterMulti).diagnostics).toHaveLength(0);

      const inlineSrc = `part base = box(50mm, 50mm, 10mm)\npart lid = box(40mm, 40mm, 4mm) |> align_xy(base) |> sit_on(base)\n`;
      const m2 = extractAssemblyModel(inlineSrc);
      const align = m2.mates.find((m) => m.kind === 'align_xy')!;
      const afterInline = deleteMate(inlineSrc, align);
      expect(afterInline).toBe(
        `part base = box(50mm, 50mm, 10mm)\npart lid = box(40mm, 40mm, 4mm) |> sit_on(base)\n`
      );
      expect(parseForma(afterInline).diagnostics).toHaveLength(0);
    });
  });

  describe('setPartMaterial', () => {
    it('updates an existing material() pipe in-place or appends cleanly if absent', () => {
      const src = `part housing = box(40mm, 40mm, 10mm)
  |> fillet(edges: vertical, r: 3mm)
  |> material("pla")

part shaft = cylinder(d: 8mm, h: 30mm)
`;
      const updated = setPartMaterial(src, 'housing', 'al6061');
      expect(updated).toContain('|> material("al6061")');
      expect(updated).not.toContain('material("pla")');
      expect(parseForma(updated).diagnostics).toHaveLength(0);

      const appended = setPartMaterial(updated, 'shaft', 'steel304');
      expect(appended).toContain('part shaft = cylinder(d: 8mm, h: 30mm)\n  |> material("steel304")');
      expect(parseForma(appended).diagnostics).toHaveLength(0);

      const model = extractAssemblyModel(appended);
      expect(model.components.find((c) => c.name === 'housing')?.material).toBe('al6061');
      expect(model.components.find((c) => c.name === 'shaft')?.material).toBe('steel304');

      // Unknown part leaves source untouched
      expect(setPartMaterial(appended, 'does_not_exist', 'brass')).toBe(appended);
    });
  });

  describe('buildBomRows & formatBomCsv', () => {
    it('builds ungrouped and grouped BOM rows accurately and formats valid RFC 4180 CSV', () => {
      const parts: TessellatedPart[] = [
        makeMockPart({
          id: 'p1',
          name: 'housing_base',
          size: [50, 50, 10],
          volumeMm3: 25000, // 25 cm³
          material: 'al6061',
          color: '#d2dae6',
        }),
        makeMockPart({
          id: 'p2',
          name: 'bolt_m6_1',
          size: [10, 10, 24],
          volumeMm3: 1000, // 1 cm³
          material: 'steel304',
          color: '#aeb8c6',
        }),
        // Identical bolt rotated 90° (sorted bbox matches, same volume & material)
        makeMockPart({
          id: 'p3',
          name: 'bolt_m6_2',
          size: [24, 10, 10],
          volumeMm3: 1000,
          material: 'steel304',
          color: '#aeb8c6',
        }),
        // Same geometry as bolt but different material -> must NOT group with steel304 bolts
        makeMockPart({
          id: 'p4',
          name: 'brass_pin',
          size: [10, 10, 24],
          volumeMm3: 1000,
          material: 'brass',
          color: '#d8b45c',
        }),
      ];

      const dfm = analyzeDfm(parts, 'pla');

      const ungrouped = buildBomRows(parts, dfm, false);
      expect(ungrouped).toHaveLength(4);
      expect(ungrouped.every((r) => r.qty === 1)).toBe(true);
      expect(ungrouped[0].itemNumber).toBe(1);
      expect(ungrouped[0].materialId).toBe('al6061');
      expect(ungrouped[0].totalMassGrams).toBeCloseTo(25 * 2.7, 3);

      const grouped = buildBomRows(parts, dfm, true);
      expect(grouped).toHaveLength(3);

      const boltRow = grouped[1];
      expect(boltRow.partName).toBe('bolt_m6');
      expect(boltRow.partNames).toEqual(['bolt_m6_1', 'bolt_m6_2']);
      expect(boltRow.qty).toBe(2);
      expect(boltRow.unitMassGrams).toBeCloseTo(8.0, 3);
      expect(boltRow.totalMassGrams).toBeCloseTo(16.0, 3);
      expect(boltRow.totalCostUsd).toBeCloseTo(16.0 * 0.12, 4);

      // Works cleanly even when dfmReport is null
      const noDfm = buildBomRows(parts, null, true);
      expect(noDfm).toHaveLength(3);
      expect(noDfm[1].totalMassGrams).toBeCloseTo(16.0, 3);

      const csv = formatBomCsv(grouped);
      const csvLines = csv.trim().split('\n');
      expect(csvLines).toHaveLength(5); // header + 3 grouped items + TOTAL
      expect(csvLines[0]).toContain('Item,Part,Qty,Material');
      expect(csvLines[2]).toContain('2,bolt_m6,2,304 Stainless Steel');
      expect(csvLines[4]).toMatch(/^,TOTAL,4,/);

      // Empty BOM produces valid header-only CSV
      const emptyCsv = formatBomCsv([]);
      expect(emptyCsv.trim().split('\n')).toHaveLength(1);

      // RFC 4180 CSV escaping for commas and double quotes in part names
      const specialRow = buildBomRows(
        [
          makeMockPart({
            id: 'sp',
            name: 'bracket, "left"',
            size: [20, 10, 5],
            volumeMm3: 1000,
            material: 'pla',
          }),
        ],
        null,
        false
      );
      const escapedCsv = formatBomCsv(specialRow);
      expect(escapedCsv).toContain('"bracket, ""left"""');
    });
  });
});
