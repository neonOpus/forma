import { describe, expect, it } from 'vitest';
import { normalizeUnit } from '../ast';
import { parseForma } from '../parser';
import {
  appendPipeOperation,
  appendPrimitivePart,
  applyRotateDelta,
  applyTranslateDelta,
  createBlankTemplate,
  duplicatePart,
  extractParams,
  insertSketchResult,
  listSuppressedParts,
  mirrorPart,
  rewriteParamValue,
  toggleSuppressPart,
  upsertTrailingPipe,
} from '../rewriter';

describe('Forma DSL Parser & Lexer', () => {
  it('parses parameters with units and ranges', () => {
    const src = `
      param width = 80mm [40mm..160mm, step: 2mm]
      param thickness = 0.5in [0.1in..2in]
      param angle = 45deg
    `;
    const { program, diagnostics } = parseForma(src);
    expect(diagnostics).toHaveLength(0);
    expect(program.statements).toHaveLength(3);

    const params = extractParams(program);
    expect(params).toHaveLength(3);
    expect(params[0]).toMatchObject({ name: 'width', value: 80, min: 40, max: 160, step: 2, unit: 'mm' });
    expect(params[1].value).toBeCloseTo(12.7, 3);
    expect(params[1].unit).toBe('in');
    expect(params[2]).toMatchObject({ name: 'angle', value: 45, unit: 'deg' });
  });

  it('parses multiline pipe chains and topological selectors', () => {
    const src = `
      part bracket = box(60mm, 40mm, 12mm)
        |> fillet(edges: vertical, r: 4mm)
        |> fillet(edges: @edge(3), r: 1.5mm)
        |> shell(thickness: 2mm, open: @face(5))
    `;
    const { program, diagnostics } = parseForma(src);
    expect(diagnostics).toHaveLength(0);
    expect(program.statements).toHaveLength(1);
    const stmt = program.statements[0];
    expect(stmt.type).toBe('PartDecl');
    if (stmt.type === 'PartDecl') {
      expect(stmt.value.type).toBe('PipeExpr');
    }
  });

  it('parses functions, loops, and math expressions with correct precedence', () => {
    const src = `
      fn hole_at(x, y, d = 6mm) {
        cylinder(d: d, h: 20mm) |> translate(x: x, y: y)
      }
      let ring = for i in 0..6 {
        let a = i * 60deg
        hole_at(cos(a) * 20mm, sin(a) * 20mm)
      }
    `;
    const { program, diagnostics } = parseForma(src);
    expect(diagnostics).toHaveLength(0);
    expect(program.statements).toHaveLength(2);
  });

  it('normalizes physical units accurately', () => {
    expect(normalizeUnit(10, 'mm')).toBe(10);
    expect(normalizeUnit(2.5, 'cm')).toBe(25);
    expect(normalizeUnit(1, 'in')).toBeCloseTo(25.4, 5);
    expect(normalizeUnit(Math.PI, 'rad')).toBeCloseTo(180, 5);
  });

  it('lexes scientific notation literals with and without units cleanly', () => {
    const src = `
      param eps = 1e-3mm [1e-4mm..1e-1mm]
      let big = 2.5e+2
      let huge = 1E4
      let tiny = .5e-2in
    `;
    const { program, diagnostics } = parseForma(src);
    expect(diagnostics).toHaveLength(0);
    expect(program.statements).toHaveLength(4);
    const params = extractParams(program);
    expect(params[0].value).toBeCloseTo(0.001, 6);
    expect(params[0].min).toBeCloseTo(0.0001, 6);
    expect(params[0].max).toBeCloseTo(0.1, 6);

    const s1 = program.statements[1];
    const s2 = program.statements[2];
    const s3 = program.statements[3];
    if (s1.type === 'LetDecl' && s1.value.type === 'NumberLiteral') {
      expect(s1.value.value).toBe(250);
    }
    if (s2.type === 'LetDecl' && s2.value.type === 'NumberLiteral') {
      expect(s2.value.value).toBe(10000);
    }
    if (s3.type === 'LetDecl' && s3.value.type === 'NumberLiteral') {
      expect(s3.value.value).toBeCloseTo(0.005, 6);
      expect(s3.value.unit).toBe('in');
    }
  });

  it('parses else if (...) chains, expanded parenthesized spans, and top-level import directives', () => {
    const src = `
      import "./shared/bolt.forma"
      import "./parts/bracket.forma" as brk
      let size = (20mm + 10mm)
      let choice = if size > 40mm {
        box(40mm, 40mm, 10mm)
      } else if size > 20mm {
        box(30mm, 30mm, 10mm)
      } else {
        box(20mm, 20mm, 10mm)
      }
      part p = (box(size, size, 10mm))
    `;
    const { program, diagnostics } = parseForma(src);
    expect(diagnostics).toHaveLength(0);
    expect(program.statements).toHaveLength(3);

    const sizeDecl = program.statements[0];
    expect(sizeDecl.type).toBe('LetDecl');
    if (sizeDecl.type === 'LetDecl') {
      expect(src.slice(sizeDecl.value.span.start, sizeDecl.value.span.end)).toBe('(20mm + 10mm)');
    }

    const choiceDecl = program.statements[1];
    expect(choiceDecl.type).toBe('LetDecl');
    if (choiceDecl.type === 'LetDecl') {
      expect(choiceDecl.value.type).toBe('IfExpr');
      if (choiceDecl.value.type === 'IfExpr') {
        expect(choiceDecl.value.alternate).toHaveLength(1);
        const nested = choiceDecl.value.alternate![0];
        expect(nested.type).toBe('ExprStmt');
        if (nested.type === 'ExprStmt') {
          expect(nested.expr.type).toBe('IfExpr');
        }
      }
    }

    const partDecl = program.statements[2];
    if (partDecl.type === 'PartDecl') {
      expect(src.slice(partDecl.value.span.start, partDecl.value.span.end)).toBe(
        '(box(size, size, 10mm))'
      );
    }
  });
});

describe('Forma Bidirectional Code Rewriter', () => {
  it('rewrites param values surgically while preserving comments and units', () => {
    const src = `// My bracket\nparam width = 2in [1in..5in] // width in inches\npart b = box(width, 40mm, 10mm)\n`;
    const updated = rewriteParamValue(src, 'width', 76.2); // 3 inches
    expect(updated).toContain('param width = 3in [1in..5in] // width in inches');
    expect(updated).toContain('// My bracket');
  });

  it('appends pipe operations to the named target part', () => {
    const src = `part housing = box(50mm, 50mm, 20mm)\npart lid = box(50mm, 50mm, 4mm) |> translate(z: 22mm)\n`;
    const { code } = appendPipeOperation(src, 'fillet(edges: @edge(2), r: 3mm)', 'housing');
    expect(code).toContain('part housing = box(50mm, 50mm, 20mm)\n  |> fillet(edges: @edge(2), r: 3mm)\npart lid =');
  });

  it('upserts trailing pipe in-place during live dragging', () => {
    const src = `part p = box(40mm, 40mm, 20mm)\n  |> fillet(edges: top, r: 2mm)\n`;
    const updated = upsertTrailingPipe(src, 'fillet', 'fillet(edges: top, r: 4.5mm)', 'p');
    expect(updated).toBe(`part p = box(40mm, 40mm, 20mm)\n  |> fillet(edges: top, r: 4.5mm)\n`);
  });

  it('appends new uniquely named primitive parts and avoids suppressed part name collisions', () => {
    const src = `part box_part = box(20mm, 20mm, 20mm)\n`;
    const updated = appendPrimitivePart(src, 'box_part', 'box(30mm, 30mm, 10mm)');
    expect(updated).toContain('part box_part_2 = box(30mm, 30mm, 10mm)');

    const suppressed = toggleSuppressPart(updated, 'box_part_2');
    const updated2 = appendPrimitivePart(suppressed.code, 'box_part', 'box(15mm, 15mm, 15mm)');
    expect(updated2).toContain('part box_part_3 = box(15mm, 15mm, 15mm)');
    expect(parseForma(updated2).diagnostics).toHaveLength(0);
  });

  it('appends a clean translate pipe with applyTranslateDelta and omits zero axes', () => {
    const src = `part housing = box(50mm, 50mm, 20mm)\npart lid = box(50mm, 50mm, 4mm)\n`;
    const { code, insertedSpan } = applyTranslateDelta(src, 'housing', 12.5, 0, 5);
    expect(code).toBe(
      `part housing = box(50mm, 50mm, 20mm)\n  |> translate(x: 12.5mm, z: 5mm)\npart lid = box(50mm, 50mm, 4mm)\n`
    );
    expect(code.slice(insertedSpan.start, insertedSpan.end)).toBe('\n  |> translate(x: 12.5mm, z: 5mm)');
    expect(parseForma(code).diagnostics).toHaveLength(0);
  });

  it('accumulates repeated applyTranslateDelta calls into an existing trailing translate in-place', () => {
    const src = `part bracket = box(40mm, 40mm, 10mm)\n  |> translate(x: 10mm, z: 2mm)\n`;
    const step1 = applyTranslateDelta(src, 'bracket', 2.5, 0, 3);
    expect(step1.code).toBe(
      `part bracket = box(40mm, 40mm, 10mm)\n  |> translate(x: 12.5mm, z: 5mm)\n`
    );
    expect(step1.code.slice(step1.insertedSpan.start, step1.insertedSpan.end)).toBe(
      'translate(x: 12.5mm, z: 5mm)'
    );

    // Second drag adds Y and cancels X back to 0 (X should be omitted, no stacked pipes)
    const step2 = applyTranslateDelta(step1.code, 'bracket', -12.5, -4.25, 1.5);
    expect(step2.code).toBe(
      `part bracket = box(40mm, 40mm, 10mm)\n  |> translate(y: -4.25mm, z: 6.5mm)\n`
    );
    expect(step2.code.match(/translate\(/g)).toHaveLength(1);
    expect(parseForma(step2.code).diagnostics).toHaveLength(0);

    // Cancelling all remaining axes removes the trailing translate cleanly
    const step3 = applyTranslateDelta(step2.code, 'bracket', 0, 4.25, -6.5);
    expect(step3.code).toBe(`part bracket = box(40mm, 40mm, 10mm)\n`);
    expect(parseForma(step3.code).diagnostics).toHaveLength(0);
  });

  it('preserves parametric trailing translate pipes by appending a delta pipe instead of overwriting', () => {
    const src = `param lift = 10mm\npart cap = box(30mm, 30mm, 5mm)\n  |> translate(z: lift)\n`;
    const { code } = applyTranslateDelta(src, 'cap', 5, 0, 0);
    expect(code).toBe(
      `param lift = 10mm\npart cap = box(30mm, 30mm, 5mm)\n  |> translate(z: lift)\n  |> translate(x: 5mm)\n`
    );
    expect(parseForma(code).diagnostics).toHaveLength(0);
  });

  it('inserts sketch results for new-part, add (union), and cut modes cleanly', () => {
    const baseSrc = `part sketch = box(40mm, 40mm, 10mm)\npart body = box(60mm, 40mm, 12mm)\n`;
    const profileExpr = `polyline([[0mm, 0mm], [20mm, 0mm], [20mm, 15mm], [0mm, 15mm]], corner_r: 2mm) |> extrude(h: 8mm, plane: XY)`;

    // 1. new-part mode (auto-deduplicates part name and returns exact insertedSpan)
    const newPart = insertSketchResult(baseSrc, profileExpr, 'new-part', 'sketch');
    expect(newPart.code).toContain(`part sketch_2 = ${profileExpr}\n`);
    expect(newPart.code.slice(newPart.insertedSpan.start, newPart.insertedSpan.end)).toBe(
      `part sketch_2 = ${profileExpr}`
    );
    expect(parseForma(newPart.code).diagnostics).toHaveLength(0);

    // 2. add mode (unions onto named target part)
    const addExpr = `rect(14mm, 14mm, r: 2mm) |> extrude(h: 6mm, origin: [0mm, 0mm, 12mm], normal: [0, 0, 1], u_axis: [1, 0, 0])`;
    const added = insertSketchResult(baseSrc, addExpr, 'add', 'boss', 'body');
    expect(added.code).toContain(`part body = box(60mm, 40mm, 12mm)\n  |> union(${addExpr})`);
    expect(added.code.slice(added.insertedSpan.start, added.insertedSpan.end)).toBe(
      `\n  |> union(${addExpr})`
    );
    expect(parseForma(added.code).diagnostics).toHaveLength(0);

    // 3. cut mode (cuts from named target part)
    const cutExpr = `circle(d: 10mm, x: 5mm, y: 0mm) |> extrude(h: -6mm, origin: [0mm, 0mm, 12mm], normal: [0, 0, 1], u_axis: [1, 0, 0])`;
    const cut = insertSketchResult(baseSrc, cutExpr, 'cut', 'pocket', 'body');
    expect(cut.code).toContain(`part body = box(60mm, 40mm, 12mm)\n  |> cut(${cutExpr})`);
    expect(cut.code.slice(cut.insertedSpan.start, cut.insertedSpan.end)).toBe(
      `\n  |> cut(${cutExpr})`
    );
    expect(parseForma(cut.code).diagnostics).toHaveLength(0);
  });

  it('provides a blank template that parses cleanly with 0 diagnostics', () => {
    const blank = createBlankTemplate();
    expect(blank).toContain('Forma — Blank Custom Design');
    expect(blank).toContain('Press S to Sketch');
    const { program, diagnostics } = parseForma(blank);
    expect(diagnostics).toHaveLength(0);
    expect(program.statements).toHaveLength(0);

    const withSketch = insertSketchResult(
      blank,
      'rect(30mm, 20mm) |> extrude(h: 10mm, plane: XY)',
      'new-part',
      'sketch'
    );
    expect(parseForma(withSketch.code).diagnostics).toHaveLength(0);
    expect(withSketch.code).toContain('part sketch = rect(30mm, 20mm) |> extrude(h: 10mm, plane: XY)');
  });
});

describe('Forma Quick Part Ops (Duplicate, Mirror, Rotate, Suppress)', () => {
  it('duplicates a part as a parametrically linked copy with unique names and offsets', () => {
    const src = `part bracket = box(40mm, 20mm, 10mm)\n  |> fillet(edges: vertical, r: 2mm)\n`;

    // 1. Custom 3D offset (zero Y axis omitted)
    const dup1 = duplicatePart(src, 'bracket', [50, 0, 12.5]);
    expect(dup1.newPartName).toBe('bracket_copy');
    expect(dup1.code).toContain('part bracket_copy = bracket |> translate(x: 50mm, z: 12.5mm)');
    expect(dup1.code.slice(dup1.insertedSpan.start, dup1.insertedSpan.end)).toBe(
      'part bracket_copy = bracket |> translate(x: 50mm, z: 12.5mm)'
    );
    expect(parseForma(dup1.code).diagnostics).toHaveLength(0);

    // 2. Second duplicate auto-increments to bracket_copy_2 with default offset
    const dup2 = duplicatePart(dup1.code, 'bracket');
    expect(dup2.newPartName).toBe('bracket_copy_2');
    expect(dup2.code).toContain('part bracket_copy_2 = bracket |> translate(x: 20mm)');
    expect(parseForma(dup2.code).diagnostics).toHaveLength(0);

    // 3. Zero offset [0, 0, 0] clones the original expression cleanly
    const dupZero = duplicatePart(dup2.code, 'bracket', [0, 0, 0]);
    expect(dupZero.newPartName).toBe('bracket_copy_3');
    expect(dupZero.code).toContain(
      'part bracket_copy_3 = box(40mm, 20mm, 10mm)\n  |> fillet(edges: vertical, r: 2mm)'
    );
    expect(parseForma(dupZero.code).diagnostics).toHaveLength(0);

    // 4. Unknown part name is a clean no-op
    const missing = duplicatePart(src, 'nonexistent');
    expect(missing.code).toBe(src);
    expect(missing.newPartName).toBe('');
  });

  it('mirrors a part both with keepOriginal=true (linked copy) and keepOriginal=false (in-place)', () => {
    const src = `part wing = box(60mm, 20mm, 6mm)\n  |> translate(x: 35mm)\npart hub = cylinder(d: 20mm, h: 10mm)\n`;

    // keepOriginal = true (default): appends parametrically linked mirrored copy
    const mirrored = mirrorPart(src, 'wing', 'YZ');
    expect(mirrored.newPartName).toBe('wing_mirror');
    expect(mirrored.code).toContain('part wing_mirror = wing |> mirror(plane: "YZ")');
    expect(mirrored.code.slice(mirrored.insertedSpan.start, mirrored.insertedSpan.end)).toBe(
      'part wing_mirror = wing |> mirror(plane: "YZ")'
    );
    expect(parseForma(mirrored.code).diagnostics).toHaveLength(0);

    // Second mirrored copy deduplicates cleanly
    const mirrored2 = mirrorPart(mirrored.code, 'wing', 'XZ', true);
    expect(mirrored2.newPartName).toBe('wing_mirror_2');
    expect(mirrored2.code).toContain('part wing_mirror_2 = wing |> mirror(plane: "XZ")');
    expect(parseForma(mirrored2.code).diagnostics).toHaveLength(0);

    // keepOriginal = false: appends |> mirror(plane: "XY") directly onto target part
    const inPlace = mirrorPart(src, 'wing', 'XY', false);
    expect(inPlace.newPartName).toBeUndefined();
    expect(inPlace.code).toBe(
      `part wing = box(60mm, 20mm, 6mm)\n  |> translate(x: 35mm)\n  |> mirror(plane: "XY")\npart hub = cylinder(d: 20mm, h: 10mm)\n`
    );
    expect(inPlace.code.slice(inPlace.insertedSpan.start, inPlace.insertedSpan.end)).toBe(
      '\n  |> mirror(plane: "XY")'
    );
    expect(parseForma(inPlace.code).diagnostics).toHaveLength(0);
  });

  it('appends, composes via SO(3) matrices, and mod-360 cancels rotations with applyRotateDelta', () => {
    const src = `part arm = box(50mm, 12mm, 8mm)\npart base = cylinder(d: 30mm, h: 6mm)\n`;

    // 1. Append clean rotate pipe (omitting zero axes)
    const step1 = applyRotateDelta(src, 'arm', 0, 0, 90);
    expect(step1.code).toBe(
      `part arm = box(50mm, 12mm, 8mm)\n  |> rotate(z: 90deg)\npart base = cylinder(d: 30mm, h: 6mm)\n`
    );
    expect(step1.code.slice(step1.insertedSpan.start, step1.insertedSpan.end)).toBe(
      '\n  |> rotate(z: 90deg)'
    );
    expect(parseForma(step1.code).diagnostics).toHaveLength(0);

    // 2. Compose Rx(90) * Rz(90) in-place (exact SO(3) composition === Ry(-90) * Rx(90), NOT naive Rz(90)*Rx(90)!)
    const step2 = applyRotateDelta(step1.code, 'arm', 90, 0, 0);
    expect(step2.code).toBe(
      `part arm = box(50mm, 12mm, 8mm)\n  |> rotate(x: 90deg, y: -90deg)\npart base = cylinder(d: 30mm, h: 6mm)\n`
    );
    expect(step2.code.match(/rotate\(/g)).toHaveLength(1);
    expect(parseForma(step2.code).diagnostics).toHaveLength(0);

    // 3. Unwind in exact reverse order (Rx(-90) then Rz(-90)) -> R_new = I -> removes pipe cleanly!
    const unwind1 = applyRotateDelta(step2.code, 'arm', -90, 0, 0);
    expect(unwind1.code).toBe(step1.code);
    const step3 = applyRotateDelta(unwind1.code, 'arm', 0, 0, -90);
    expect(step3.code).toBe(src);
    expect(parseForma(step3.code).diagnostics).toHaveLength(0);

    // 4. Accumulates single-positional and angle/axis static rotates
    const posSrc = `part pin = cylinder(d: 6mm, h: 20mm)\n  |> rotate(90deg)\n`;
    const posUpdated = applyRotateDelta(posSrc, 'pin', 0, 0, 270);
    expect(posUpdated.code).toBe(`part pin = cylinder(d: 6mm, h: 20mm)\n`);

    const axisSrc = `part pin = cylinder(d: 6mm, h: 20mm)\n  |> rotate(angle: 45deg, axis: "X")\n`;
    const axisUpdated = applyRotateDelta(axisSrc, 'pin', 45, 0, 0);
    expect(axisUpdated.code).toBe(`part pin = cylinder(d: 6mm, h: 20mm)\n  |> rotate(x: 90deg)\n`);
    expect(parseForma(axisUpdated.code).diagnostics).toHaveLength(0);

    // 5. Preserves parametric trailing rotate by appending a delta pipe instead of clobbering
    const paramSrc = `param twist = 30deg\npart vane = box(20mm, 4mm, 10mm)\n  |> rotate(z: twist)\n`;
    const paramUpdated = applyRotateDelta(paramSrc, 'vane', 0, 0, 90);
    expect(paramUpdated.code).toBe(
      `param twist = 30deg\npart vane = box(20mm, 4mm, 10mm)\n  |> rotate(z: twist)\n  |> rotate(z: 90deg)\n`
    );
    expect(parseForma(paramUpdated.code).diagnostics).toHaveLength(0);
  });

  it('suppresses and unsuppresses multi-line parts with byte-for-byte restoration', () => {
    const original = [
      '// Assembly with two parts',
      'param w = 40mm [20mm..80mm]',
      '',
      'part bracket = box(w, 30mm, 10mm) // primary body',
      '  |> fillet(edges: vertical, r: 3mm)',
      '  |> translate(z: 5mm)',
      '',
      'part bracket_copy = box(20mm, 20mm, 5mm)',
      '  |> translate(x: 60mm)',
      '',
    ].join('\n');

    expect(listSuppressedParts(original)).toEqual([]);

    // 1. Suppress `bracket`
    const suppressed = toggleSuppressPart(original, 'bracket');
    expect(suppressed.suppressed).toBe(true);
    expect(suppressed.code).toContain('// @suppressed:bracket part bracket = box(w, 30mm, 10mm) // primary body');
    expect(suppressed.code).toContain('// @suppressed:bracket   |> fillet(edges: vertical, r: 3mm)');
    expect(suppressed.code).toContain('// @suppressed:bracket   |> translate(z: 5mm)');
    // Sibling part with shared prefix is completely untouched
    expect(suppressed.code).toContain('\npart bracket_copy = box(20mm, 20mm, 5mm)\n');
    expect(listSuppressedParts(suppressed.code)).toEqual(['bracket']);

    // Suppressed code parses cleanly with 0 diagnostics and only 1 active PartDecl
    const parsedSuppressed = parseForma(suppressed.code);
    expect(parsedSuppressed.diagnostics).toHaveLength(0);
    const activePartNames = parsedSuppressed.program.statements
      .filter((s) => s.type === 'PartDecl')
      .map((s) => s.name);
    expect(activePartNames).toEqual(['bracket_copy']);

    // 2. Also suppress `bracket_copy`
    const bothSuppressed = toggleSuppressPart(suppressed.code, 'bracket_copy');
    expect(bothSuppressed.suppressed).toBe(true);
    expect(listSuppressedParts(bothSuppressed.code)).toEqual(['bracket', 'bracket_copy']);
    expect(parseForma(bothSuppressed.code).diagnostics).toHaveLength(0);

    // 3. Unsuppress `bracket` only — `bracket_copy` stays suppressed!
    const onlyCopySuppressed = toggleSuppressPart(bothSuppressed.code, 'bracket');
    expect(onlyCopySuppressed.suppressed).toBe(false);
    expect(listSuppressedParts(onlyCopySuppressed.code)).toEqual(['bracket_copy']);

    // 4. Unsuppress `bracket_copy` — restores EXACT original source byte-for-byte!
    const restored = toggleSuppressPart(onlyCopySuppressed.code, 'bracket_copy');
    expect(restored.suppressed).toBe(false);
    expect(listSuppressedParts(restored.code)).toEqual([]);
    expect(restored.code).toBe(original);
    expect(parseForma(restored.code).diagnostics).toHaveLength(0);
  });

  it('avoids name collision with suppressed parts when duplicating', () => {
    const src = `part peg = cylinder(d: 8mm, h: 20mm)\npart peg_copy = peg |> translate(x: 20mm)\n`;
    const suppressed = toggleSuppressPart(src, 'peg_copy');
    const dup = duplicatePart(suppressed.code, 'peg', [30, 0, 0]);
    expect(dup.newPartName).toBe('peg_copy_2');
    expect(parseForma(dup.code).diagnostics).toHaveLength(0);
  });
});

describe('applyRotateDelta (3D Rotate Gizmo DSL Rewriter)', () => {
  it('appends |> rotate(z: 45deg) on a fresh part and omits zero axes', () => {
    const src = `part bracket = box(40mm, 20mm, 10mm)\n`;
    const { code, insertedSpan } = applyRotateDelta(src, 'bracket', 0, 0, 45);
    expect(code).toBe(`part bracket = box(40mm, 20mm, 10mm)\n  |> rotate(z: 45deg)\n`);
    expect(code.slice(insertedSpan.start, insertedSpan.end)).toBe('\n  |> rotate(z: 45deg)');
    expect(parseForma(code).diagnostics).toHaveLength(0);
  });

  it('composes repeated single-axis and multi-axis rotations via SO(3) matrices without stacking pipes', () => {
    const src = `part housing = box(60mm, 40mm, 20mm)\n  |> rotate(z: 45)\n`;
    const step1 = applyRotateDelta(src, 'housing', 0, 0, 30);
    expect(step1.code).toBe(`part housing = box(60mm, 40mm, 20mm)\n  |> rotate(z: 75deg)\n`);
    expect(step1.code.match(/rotate\(/g)).toHaveLength(1);

    // Apply Rz(-15.5) * Rx(30) on top of Rz(75) in-place (exact matrix composition)
    const step2 = applyRotateDelta(step1.code, 'housing', 30, 0, -15.5);
    expect(step2.code.match(/rotate\(/g)).toHaveLength(1);
    expect(parseForma(step2.code).diagnostics).toHaveLength(0);

    // Applying exact reverse sequence (Rz(+15.5), then Rx(-30), then Rz(-75)) returns cleanly to identity
    const inv1 = applyRotateDelta(step2.code, 'housing', 0, 0, 15.5);
    const inv2 = applyRotateDelta(inv1.code, 'housing', -30, 0, 0);
    expect(inv2.code).toBe(`part housing = box(60mm, 40mm, 20mm)\n  |> rotate(z: 75deg)\n`);
    const inv3 = applyRotateDelta(inv2.code, 'housing', 0, 0, -75);
    expect(inv3.code).toBe(`part housing = box(60mm, 40mm, 20mm)\n`);
  });

  it('normalizes accumulated rotation angles cleanly into (-180, 180]', () => {
    const src = `part dial = cylinder(d: 30mm, h: 8mm)\n  |> rotate(z: 135deg)\n`;
    // 135 + 90 = 225 -> -135
    const wrappedPos = applyRotateDelta(src, 'dial', 0, 0, 90);
    expect(wrappedPos.code).toBe(`part dial = cylinder(d: 30mm, h: 8mm)\n  |> rotate(z: -135deg)\n`);

    // -135 - 45 = -180 -> +180 (strictly in (-180, 180])
    const wrappedNeg180 = applyRotateDelta(wrappedPos.code, 'dial', 0, 0, -45);
    expect(wrappedNeg180.code).toBe(`part dial = cylinder(d: 30mm, h: 8mm)\n  |> rotate(z: 180deg)\n`);

    // 270deg on X -> -90deg; -270deg on Y -> 90deg
    const wrappedMulti = applyRotateDelta(
      `part cube = box(10mm, 10mm, 10mm)\n`,
      'cube',
      270,
      -270,
      0
    );
    expect(wrappedMulti.code).toBe(
      `part cube = box(10mm, 10mm, 10mm)\n  |> rotate(x: -90deg, y: 90deg)\n`
    );
    expect(parseForma(wrappedMulti.code).diagnostics).toHaveLength(0);
  });

  it('removes the trailing |> rotate(...) pipe cleanly when rotations cancel back to identity', () => {
    const src = `part flange = box(30mm, 30mm, 6mm)\n  |> fillet(edges: vertical, r: 2mm)\n  |> rotate(x: 30deg, z: -45deg)\n`;
    // R_old = Rz(-45) * Rx(30) -> undo Rz(-45) first, then undo Rx(30) -> R_new = I!
    const step1 = applyRotateDelta(src, 'flange', 0, 0, 45);
    expect(step1.code).toBe(
      `part flange = box(30mm, 30mm, 6mm)\n  |> fillet(edges: vertical, r: 2mm)\n  |> rotate(x: 30deg)\n`
    );
    const cancelled = applyRotateDelta(step1.code, 'flange', -30, 0, 0);
    expect(cancelled.code).toBe(
      `part flange = box(30mm, 30mm, 6mm)\n  |> fillet(edges: vertical, r: 2mm)\n`
    );
    expect(cancelled.code).not.toContain('rotate(');
    expect(parseForma(cancelled.code).diagnostics).toHaveLength(0);
  });

  it('emits and preserves origin: [px, py, pz] when rotating around an off-origin pivot', () => {
    const src = `part arm = box(20mm, 20mm, 10mm)\n  |> translate(x: 50mm, y: -10mm)\n`;
    const r1 = applyRotateDelta(src, 'arm', 0, 0, 45, [50, -10, 5]);
    expect(r1.code).toBe(
      `part arm = box(20mm, 20mm, 10mm)\n  |> translate(x: 50mm, y: -10mm)\n  |> rotate(z: 45deg, origin: [50mm, -10mm, 5mm])\n`
    );
    expect(parseForma(r1.code).diagnostics).toHaveLength(0);

    // Second rotation around the same pivot merges cleanly in-place
    const r2 = applyRotateDelta(r1.code, 'arm', 0, 0, 45, [50, -10, 5]);
    expect(r2.code).toBe(
      `part arm = box(20mm, 20mm, 10mm)\n  |> translate(x: 50mm, y: -10mm)\n  |> rotate(z: 90deg, origin: [50mm, -10mm, 5mm])\n`
    );
    expect(r2.code.match(/rotate\(/g)).toHaveLength(1);

    // Rotation around a different pivot appends a separate rotate stage instead of corrupting pivot
    const r3 = applyRotateDelta(r2.code, 'arm', 90, 0, 0, [0, 20, 5]);
    expect(r3.code.match(/rotate\(/g)).toHaveLength(2);
    expect(r3.code).toContain('rotate(x: 90deg, origin: [0mm, 20mm, 5mm])');
    expect(parseForma(r3.code).diagnostics).toHaveLength(0);

    // Near-origin pivot (|pivot| <= 0.05mm) omits origin: cleanly
    const originRot = applyRotateDelta(`part box1 = box(10mm, 10mm, 10mm)\n`, 'box1', 0, 0, 30, [0.01, -0.02, 0]);
    expect(originRot.code).toBe(`part box1 = box(10mm, 10mm, 10mm)\n  |> rotate(z: 30deg)\n`);
  });

  it('treats near-zero rotation deltas (< 1e-4) as clean no-ops', () => {
    const src = `part plate = box(40mm, 40mm, 4mm)\n`;
    const noop = applyRotateDelta(src, 'plate', 0.00001, -0.00002, 0);
    expect(noop.code).toBe(src);
  });
});
