import { describe, expect, it } from 'vitest';
import { parseForma } from '../parser';
import {
  buildFeatureTree,
  buildRolledBackSource,
  deleteFeatureStep,
  deleteTreePart,
  type RollbackTarget,
} from '../featureTree';
import { CAD_PRESETS } from '../../examples/presets';

describe('Forma Visual Feature Tree Extractor & Editor', () => {
  it('unwinds multi-stage pipe chains in exact root-to-leaf execution order', () => {
    const src = `
param width = 54mm [40mm..80mm]
param edge_f = 1.4mm [0.4mm..3mm]

fn helper_hole(d) {
  cylinder(d: d, h: 12mm)
}

let half = width / 2
let bolts = cylinder(d: 3.4mm, h: 10mm)
  |> translate(x: half, y: half)

part bracket = box(54mm, 54mm, 8mm)
  |> fillet(edges: top, r: 1.4mm)
  |> cut(bolts)
  |> color("#5b8def")
`;

    const model = buildFeatureTree(src);

    expect(model.paramsCount).toBe(2);
    expect(model.functions).toHaveLength(1);
    expect(model.functions[0].name).toBe('helper_hole');

    // Pure scalar `let half = width / 2` is omitted; geometry `let bolts` and `part bracket` are included
    expect(model.items.map((item) => ({ kind: item.kind, name: item.name }))).toEqual([
      { kind: 'let', name: 'bolts' },
      { kind: 'part', name: 'bracket' },
    ]);

    const bracket = model.items[1];
    expect(bracket.steps.map((s) => s.op)).toEqual(['box', 'fillet', 'cut', 'color']);
    expect(bracket.steps[0].label).toBe('box(54mm, 54mm, 8mm)');
    expect(bracket.steps[0].canDelete).toBe(false);
    expect(bracket.steps[0].removableSpan).toBeUndefined();

    expect(bracket.steps[1].label).toBe('fillet(edges: top, r: 1.4mm)');
    expect(bracket.steps[1].canDelete).toBe(true);
    expect(bracket.steps[1].removableSpan).toBeDefined();

    expect(bracket.steps[2].label).toBe('cut(bolts)');
    expect(bracket.steps[2].canDelete).toBe(true);

    expect(bracket.steps[3].label).toBe('color("#5b8def")');
    expect(bracket.steps[3].canDelete).toBe(true);

    // Every step span points directly to its expression in the source
    expect(src.slice(bracket.steps[0].span.start, bracket.steps[0].span.end)).toBe(
      'box(54mm, 54mm, 8mm)'
    );
    expect(src.slice(bracket.steps[1].span.start, bracket.steps[1].span.end)).toBe(
      'fillet(edges: top, r: 1.4mm)'
    );
    expect(src.slice(bracket.steps[2].span.start, bracket.steps[2].span.end)).toBe(
      'cut(bolts)'
    );
    expect(src.slice(bracket.steps[3].span.start, bracket.steps[3].span.end)).toBe(
      'color("#5b8def")'
    );
  });

  it('deletes a middle pipe step cleanly and parses with 0 diagnostics', () => {
    const src = `// Parametric mounting block
part block = box(54mm, 54mm, 8mm)
  |> fillet(edges: vertical, r: 4mm)
  |> cut(cylinder(d: 12mm, h: 20mm))
  |> color("#5b8def")
`;

    const model = buildFeatureTree(src);
    const filletStep = model.items[0].steps[1];
    expect(filletStep.op).toBe('fillet');

    const next = deleteFeatureStep(src, filletStep);
    expect(next).toBe(`// Parametric mounting block
part block = box(54mm, 54mm, 8mm)
  |> cut(cylinder(d: 12mm, h: 20mm))
  |> color("#5b8def")
`);

    const parsed = parseForma(next);
    expect(parsed.diagnostics).toHaveLength(0);

    const nextTree = buildFeatureTree(next);
    expect(nextTree.items[0].steps.map((s) => s.op)).toEqual(['box', 'cut', 'color']);
  });

  it('deletes a trailing pipe step cleanly and parses with 0 diagnostics', () => {
    const src = `part block = box(54mm, 54mm, 8mm)
  |> fillet(edges: top, r: 1.5mm)
  |> color("#f59e0b")
`;

    const model = buildFeatureTree(src);
    const colorStep = model.items[0].steps[2];
    expect(colorStep.op).toBe('color');

    const next = deleteFeatureStep(src, colorStep);
    expect(next).toBe(`part block = box(54mm, 54mm, 8mm)
  |> fillet(edges: top, r: 1.5mm)
`);
    expect(parseForma(next).diagnostics).toHaveLength(0);

    // Delete the remaining pipe step as well, down to the bare root
    const model2 = buildFeatureTree(next);
    const next2 = deleteFeatureStep(next, model2.items[0].steps[1]);
    expect(next2).toBe(`part block = box(54mm, 54mm, 8mm)\n`);
    expect(parseForma(next2).diagnostics).toHaveLength(0);

    // Deleting the root step is a safe no-op
    const model3 = buildFeatureTree(next2);
    expect(model3.items[0].steps[0].canDelete).toBe(false);
    expect(deleteFeatureStep(next2, model3.items[0].steps[0])).toBe(next2);
  });

  it('deletes inline pipe steps and preserves comments between multiline stages', () => {
    const inlineSrc = `part pin = cylinder(d: 8mm, h: 24mm) |> chamfer(edges: top, d: 1mm) |> color("#38bdf8")\n`;
    const inlineTree = buildFeatureTree(inlineSrc);
    const afterInline = deleteFeatureStep(inlineSrc, inlineTree.items[0].steps[1]);
    expect(afterInline).toBe(`part pin = cylinder(d: 8mm, h: 24mm) |> color("#38bdf8")\n`);
    expect(parseForma(afterInline).diagnostics).toHaveLength(0);

    const commentedSrc = `part plate = box(40mm, 40mm, 6mm) // base body
  // round top edges
  |> fillet(edges: top, r: 1mm) // soften
  |> color("#10b981")
`;
    const commentedTree = buildFeatureTree(commentedSrc);
    const afterCommented = deleteFeatureStep(commentedSrc, commentedTree.items[0].steps[1]);
    expect(afterCommented).toContain('// base body');
    expect(afterCommented).toContain('// round top edges');
    expect(afterCommented).not.toContain('fillet(');
    expect(afterCommented).toContain('|> color("#10b981")');
    expect(parseForma(afterCommented).diagnostics).toHaveLength(0);
  });

  it('deletes a part cleanly while preserving sibling parts and comments', () => {
    const src = `// Assembly header comment
param w = 40mm [20mm..80mm]

// First part comment
part base = box(w, w, 10mm)
  |> fillet(edges: vertical, r: 3mm)

part spacer = cylinder(d: 16mm, h: 12mm)
  |> translate(z: 10mm)
  |> color("#f59e0b")

// Top cap comment
part cap = box(w, w, 4mm)
  |> translate(z: 22mm)
`;

    const model = buildFeatureTree(src);
    expect(model.items.map((i) => i.name)).toEqual(['base', 'spacer', 'cap']);

    // Delete middle part `spacer`
    const withoutSpacer = deleteTreePart(src, model.items[1]);
    expect(parseForma(withoutSpacer).diagnostics).toHaveLength(0);
    expect(withoutSpacer).toContain('// Assembly header comment');
    expect(withoutSpacer).toContain('// First part comment');
    expect(withoutSpacer).toContain('part base = box(w, w, 10mm)');
    expect(withoutSpacer).toContain('// Top cap comment');
    expect(withoutSpacer).toContain('part cap = box(w, w, 4mm)');
    expect(withoutSpacer).not.toContain('part spacer');
    expect(withoutSpacer).not.toContain('\n\n\n');

    // Delete last part `cap`
    const model2 = buildFeatureTree(withoutSpacer);
    expect(model2.items.map((i) => i.name)).toEqual(['base', 'cap']);
    const withoutCap = deleteTreePart(withoutSpacer, model2.items[1]);
    expect(parseForma(withoutCap).diagnostics).toHaveLength(0);
    expect(withoutCap).toContain('part base = box(w, w, 10mm)');
    expect(withoutCap).not.toContain('part cap');

    // Delete first part `base`
    const model3 = buildFeatureTree(withoutCap);
    const withoutBase = deleteTreePart(withoutCap, model3.items[0]);
    expect(parseForma(withoutBase).diagnostics).toHaveLength(0);
    expect(withoutBase).toContain('// Assembly header comment');
    expect(withoutBase).toContain('param w = 40mm [20mm..80mm]');
    expect(withoutBase).not.toContain('part base');
  });

  it('cleanly extracts and edits every built-in CAD preset with 0 diagnostics', () => {
    for (const preset of CAD_PRESETS) {
      const tree = buildFeatureTree(preset.code);
      const parts = tree.items.filter((i) => i.kind === 'part');
      expect(parts.length).toBeGreaterThan(0);

      // Every deletable step in every part must yield valid 0-diagnostic code when removed
      for (const part of parts) {
        for (const step of part.steps) {
          if (!step.canDelete) continue;
          const next = deleteFeatureStep(preset.code, step);
          const { diagnostics } = parseForma(next);
          expect(diagnostics, `${preset.id} deleting ${step.label}`).toHaveLength(0);
        }
      }
    }
  });

  it('handles empty scripts, standalone expressions, parenthesized roots, and multiline step deletion', () => {
    // Empty / comment-only source
    const emptyTree = buildFeatureTree('// Just a comment\n');
    expect(emptyTree).toEqual({ paramsCount: 0, functions: [], items: [] });

    // Standalone expression & parenthesized base expression
    const parenSrc = `(box(30mm, 30mm, 10mm)) |> fillet(edges: top, r: 2mm) |> color("#4f8ef7")\n`;
    const parenTree = buildFeatureTree(parenSrc);
    expect(parenTree.items).toHaveLength(1);
    expect(parenTree.items[0].kind).toBe('expr');
    expect(parenTree.items[0].steps.map((s) => s.op)).toEqual(['box', 'fillet', 'color']);

    const afterParenDel = deleteFeatureStep(parenSrc, parenTree.items[0].steps[1]);
    expect(afterParenDel).toBe(`(box(30mm, 30mm, 10mm)) |> color("#4f8ef7")\n`);
    expect(parseForma(afterParenDel).diagnostics).toHaveLength(0);

    // Deleting a multiline nested-pipe argument step cleanly
    const multiArgSrc = `part bolt = polygon(sides: 6, r: 10mm)
  |> extrude(8mm)
  |> union(
       cylinder(d: 10mm, h: 25mm)
         |> translate(z: -25mm)
     )
  |> color("#60a5fa")
`;
    const multiTree = buildFeatureTree(multiArgSrc);
    expect(multiTree.items[0].steps.map((s) => s.op)).toEqual([
      'polygon',
      'extrude',
      'union',
      'color',
    ]);
    const withoutUnion = deleteFeatureStep(multiArgSrc, multiTree.items[0].steps[2]);
    expect(withoutUnion).toBe(`part bolt = polygon(sides: 6, r: 10mm)
  |> extrude(8mm)
  |> color("#60a5fa")
`);
    expect(parseForma(withoutUnion).diagnostics).toHaveLength(0);
  });
});

describe('Non-Destructive Feature Tree Rollback Slicer (buildRolledBackSource)', () => {
  it('rolls motor-mount back to stepIndex 0 (root primitive) and intermediate steps with 0 diagnostics', () => {
    const motorMount = CAD_PRESETS.find((p) => p.id === 'motor-mount')!;
    expect(motorMount).toBeDefined();

    const initialTree = buildFeatureTree(motorMount.code);
    const mountPart = initialTree.items.find(
      (i) => i.kind === 'part' && i.name === 'motor_mount'
    )!;
    expect(mountPart.steps.map((s) => s.op)).toEqual([
      'ref',
      'union',
      'cut',
      'cut',
      'fillet',
      'color',
    ]);

    // Step 0: root primitive only (`plate`)
    const atRoot = buildRolledBackSource(motorMount.code, {
      partName: 'motor_mount',
      stepIndex: 0,
      stepLabel: mountPart.steps[0].label,
    });
    expect(parseForma(atRoot).diagnostics).toHaveLength(0);
    const rootTree = buildFeatureTree(atRoot);
    const rootPart = rootTree.items.find(
      (i) => i.kind === 'part' && i.name === 'motor_mount'
    )!;
    expect(rootPart.steps.map((s) => s.op)).toEqual(['ref']);
    expect(atRoot).toContain('part motor_mount = plate');
    expect(atRoot).not.toContain('union(collar)');
    expect(atRoot).not.toContain('color("#5b8def")');
    // Helper bindings & params stay untouched
    expect(atRoot).toContain('param plate_w');
    expect(atRoot).toContain('let bolts =');

    // Step 1: root + union(collar)
    const atStep1 = buildRolledBackSource(motorMount.code, {
      partName: 'motor_mount',
      stepIndex: 1,
    });
    expect(parseForma(atStep1).diagnostics).toHaveLength(0);
    const step1Part = buildFeatureTree(atStep1).items.find(
      (i) => i.kind === 'part' && i.name === 'motor_mount'
    )!;
    expect(step1Part.steps.map((s) => s.op)).toEqual(['ref', 'union']);
    expect(atStep1).toContain('|> union(collar)');
    expect(atStep1).not.toContain('|> cut(pilot_bore)');

    // Step 2: root + union(collar) + cut(pilot_bore)
    const atStep2 = buildRolledBackSource(motorMount.code, {
      partName: 'motor_mount',
      stepIndex: 2,
    });
    expect(parseForma(atStep2).diagnostics).toHaveLength(0);
    const step2Part = buildFeatureTree(atStep2).items.find(
      (i) => i.kind === 'part' && i.name === 'motor_mount'
    )!;
    expect(step2Part.steps.map((s) => s.op)).toEqual(['ref', 'union', 'cut']);
    expect(atStep2).toContain('|> cut(pilot_bore)');
    expect(atStep2).not.toContain('|> cut(bolts)');
  });

  it('returns source unchanged when rolling back to final step, unknown part, let helper, or invalid stepIndex', () => {
    const motorMount = CAD_PRESETS.find((p) => p.id === 'motor-mount')!;
    const tree = buildFeatureTree(motorMount.code);
    const mountPart = tree.items.find(
      (i) => i.kind === 'part' && i.name === 'motor_mount'
    )!;
    const lastIdx = mountPart.steps.length - 1;

    // Last step -> unchanged
    expect(
      buildRolledBackSource(motorMount.code, {
        partName: 'motor_mount',
        stepIndex: lastIdx,
      })
    ).toBe(motorMount.code);

    // Out-of-range positive stepIndex -> unchanged
    expect(
      buildRolledBackSource(motorMount.code, {
        partName: 'motor_mount',
        stepIndex: lastIdx + 5,
      })
    ).toBe(motorMount.code);

    // Negative / non-integer stepIndex -> unchanged
    expect(
      buildRolledBackSource(motorMount.code, {
        partName: 'motor_mount',
        stepIndex: -1,
      })
    ).toBe(motorMount.code);
    expect(
      buildRolledBackSource(motorMount.code, {
        partName: 'motor_mount',
        stepIndex: 1.5,
      })
    ).toBe(motorMount.code);

    // Nonexistent part name -> unchanged
    expect(
      buildRolledBackSource(motorMount.code, {
        partName: 'does_not_exist',
        stepIndex: 0,
      })
    ).toBe(motorMount.code);

    // Helper `let` binding name (not a `part`) -> unchanged
    expect(
      buildRolledBackSource(motorMount.code, {
        partName: 'bolts',
        stepIndex: 0,
      })
    ).toBe(motorMount.code);

    // Single-step part -> unchanged at step 0
    const singleStepSrc = `part cube = box(20mm, 20mm, 20mm)\n`;
    expect(
      buildRolledBackSource(singleStepSrc, { partName: 'cube', stepIndex: 0 })
    ).toBe(singleStepSrc);
  });

  it('preserves all sibling parts untouched in multi-part presets (hex-assembly, spur-gearbox, pbr-optical-housing)', () => {
    const hexAssembly = CAD_PRESETS.find((p) => p.id === 'hex-assembly')!;
    expect(hexAssembly).toBeDefined();

    // Roll back first part (`hex_bolt`) to step 1 (`polygon |> extrude`)
    const rolledBolt = buildRolledBackSource(hexAssembly.code, {
      partName: 'hex_bolt',
      stepIndex: 1,
    });
    expect(parseForma(rolledBolt).diagnostics).toHaveLength(0);

    const boltTree = buildFeatureTree(rolledBolt);
    const boltPart = boltTree.items.find((i) => i.name === 'hex_bolt')!;
    const washerPart = boltTree.items.find((i) => i.name === 'washer')!;
    expect(boltPart.steps.map((s) => s.op)).toEqual(['polygon', 'extrude']);
    // Sibling part `washer` keeps every single one of its original steps
    expect(washerPart.steps.map((s) => s.op)).toEqual([
      'cylinder',
      'cut',
      'chamfer',
      'translate',
      'color',
    ]);

    // Roll back `hex_bolt` all the way to step 0
    const boltRoot = buildRolledBackSource(hexAssembly.code, {
      partName: 'hex_bolt',
      stepIndex: 0,
    });
    expect(parseForma(boltRoot).diagnostics).toHaveLength(0);
    expect(boltRoot).toContain('part washer = cylinder(d: washer_d, h: 3.5mm)');

    // Multi-part 4-part PBR Optical Housing: roll back middle part `housing_base` to step 1
    const opticalPod = CAD_PRESETS.find((p) => p.id === 'pbr-optical-housing')!;
    const rolledPod = buildRolledBackSource(opticalPod.code, {
      partName: 'housing_base',
      stepIndex: 1,
    });
    expect(parseForma(rolledPod).diagnostics).toHaveLength(0);
    const podParts = buildFeatureTree(rolledPod).items.filter(
      (i) => i.kind === 'part'
    );
    expect(podParts.map((p) => p.name)).toEqual([
      'housing_base',
      'brass_bushing',
      'retention_ring',
      'optical_window',
    ]);
    expect(podParts[0].steps.map((s) => s.op)).toEqual(['box', 'fillet']);
    expect(podParts[1].steps.map((s) => s.op)).toEqual([
      'tube',
      'align_xy',
      'translate',
      'material',
    ]);
    expect(podParts[2].steps.map((s) => s.op)).toEqual([
      'tube',
      'align_xy',
      'sit_on',
      'material',
    ]);
    expect(podParts[3].steps.map((s) => s.op)).toEqual([
      'box',
      'fillet',
      'align_xy',
      'sit_on',
      'material',
    ]);
  });

  it('handles single-line pipes, comments, inline comments, CRLF, and parenthesized inner pipes cleanly', () => {
    // 1. Single-line pipe
    const inlineSrc = `part pin = cylinder(d: 8mm, h: 24mm) |> chamfer(edges: top, d: 1mm) |> color("#38bdf8")\npart cap = sphere(r: 6mm)\n`;
    const inlineRoot = buildRolledBackSource(inlineSrc, {
      partName: 'pin',
      stepIndex: 0,
    });
    expect(inlineRoot).toBe(`part pin = cylinder(d: 8mm, h: 24mm)\npart cap = sphere(r: 6mm)\n`);
    expect(parseForma(inlineRoot).diagnostics).toHaveLength(0);

    const inlineMid = buildRolledBackSource(inlineSrc, {
      partName: 'pin',
      stepIndex: 1,
    });
    expect(inlineMid).toBe(
      `part pin = cylinder(d: 8mm, h: 24mm) |> chamfer(edges: top, d: 1mm)\npart cap = sphere(r: 6mm)\n`
    );
    expect(parseForma(inlineMid).diagnostics).toHaveLength(0);

    // 2. Comments on root line, between stages, and inline on trailing removed step
    const commentedSrc = `// Base block
part plate = box(40mm, 40mm, 6mm) // root body
  // round edges
  |> fillet(edges: top, r: 1mm) // soften
  // paint finish
  |> color("#10b981") // green
part lid = box(40mm, 40mm, 2mm)
`;
    const commentedAt0 = buildRolledBackSource(commentedSrc, {
      partName: 'plate',
      stepIndex: 0,
    });
    expect(parseForma(commentedAt0).diagnostics).toHaveLength(0);
    expect(commentedAt0).toContain('// Base block');
    expect(commentedAt0).toContain('box(40mm, 40mm, 6mm) // root body');
    expect(commentedAt0).not.toContain('fillet(');
    expect(commentedAt0).not.toContain('color(');
    expect(commentedAt0).not.toContain('// green');
    expect(commentedAt0).toContain('part lid = box(40mm, 40mm, 2mm)');

    const commentedAt1 = buildRolledBackSource(commentedSrc, {
      partName: 'plate',
      stepIndex: 1,
    });
    expect(parseForma(commentedAt1).diagnostics).toHaveLength(0);
    expect(commentedAt1).toContain('|> fillet(edges: top, r: 1mm) // soften');
    expect(commentedAt1).not.toContain('color(');
    expect(commentedAt1).toContain('part lid = box(40mm, 40mm, 2mm)');

    // 3. CRLF line endings
    const crlfSrc =
      'part block = box(20mm, 20mm, 10mm)\r\n  |> fillet(edges: top, r: 1mm)\r\n  |> color("#4f8ef7")\r\npart peg = cylinder(d: 4mm, h: 10mm)\r\n';
    const crlfRolled = buildRolledBackSource(crlfSrc, {
      partName: 'block',
      stepIndex: 0,
    });
    expect(parseForma(crlfRolled).diagnostics).toHaveLength(0);
    expect(crlfRolled).toBe(
      'part block = box(20mm, 20mm, 10mm)\r\npart peg = cylinder(d: 4mm, h: 10mm)\r\n'
    );

    // 4. Parenthesized inner pipe: keeps closing `)` balanced
    const parenPipeSrc = `part hub = (box(30mm, 30mm, 10mm) |> fillet(edges: top, r: 2mm)) |> color("#4f8ef7")\n`;
    const parenAt0 = buildRolledBackSource(parenPipeSrc, {
      partName: 'hub',
      stepIndex: 0,
    });
    expect(parenAt0).toBe(`part hub = (box(30mm, 30mm, 10mm))\n`);
    expect(parseForma(parenAt0).diagnostics).toHaveLength(0);

    const parenAt1 = buildRolledBackSource(parenPipeSrc, {
      partName: 'hub',
      stepIndex: 1,
    });
    expect(parenAt1).toBe(`part hub = (box(30mm, 30mm, 10mm) |> fillet(edges: top, r: 2mm))\n`);
    expect(parseForma(parenAt1).diagnostics).toHaveLength(0);
  });

  it('produces 0-diagnostic rolled-back source at EVERY step of EVERY part in EVERY built-in preset', () => {
    for (const preset of CAD_PRESETS) {
      const tree = buildFeatureTree(preset.code);
      const parts = tree.items.filter((i) => i.kind === 'part');
      expect(parts.length).toBeGreaterThan(0);

      for (const part of parts) {
        for (let idx = 0; idx < part.steps.length; idx++) {
          const target: RollbackTarget = {
            partName: part.name,
            stepIndex: idx,
            stepLabel: part.steps[idx].label,
          };
          const rolled = buildRolledBackSource(preset.code, target);
          const { diagnostics } = parseForma(rolled);
          expect(
            diagnostics,
            `${preset.id} rollback ${part.name} @ step ${idx}`
          ).toHaveLength(0);

          if (idx === part.steps.length - 1) {
            expect(rolled).toBe(preset.code);
          } else {
            const nextTree = buildFeatureTree(rolled);
            const nextPart = nextTree.items.find(
              (i) => i.kind === 'part' && i.name === part.name
            )!;
            expect(
              nextPart.steps,
              `${preset.id} ${part.name} step count at rollback ${idx}`
            ).toHaveLength(idx + 1);
            expect(nextPart.steps.map((s) => s.op)).toEqual(
              part.steps.slice(0, idx + 1).map((s) => s.op)
            );
          }
        }
      }
    }
  });
});
