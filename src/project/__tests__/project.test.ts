import { beforeAll, describe, expect, it } from 'vitest';
import { setOC } from 'replicad';
import type { OpenCascadeInstance } from 'replicad-opencascadejs';
import opencascade from 'replicad-opencascadejs/src/replicad_single.js';
import { parseForma } from '../../dsl/parser';
import { appendPipeOperation, applyTranslateDelta } from '../../dsl/rewriter';
import { evaluateProgram } from '../../kernel/evaluator';
import type { FaceMeta, TessellatedPart } from '../../kernel/types';
import {
  type LocalFileSystemDirectoryHandle,
  type LocalFileSystemEntryHandle,
  type LocalFileSystemFileHandle,
  createLocalProjectHandle,
  isLocalFolderSupported,
  openLocalProjectFolder,
} from '../localFolderSync';
import { solveAssemblyMate } from '../mates';
import {
  extractFormaImports,
  normalizeProjectPath,
  resolveProjectImports,
} from '../multiFile';

type OCInitFn = (options?: {
  wasmBinary?: ArrayBuffer | Uint8Array;
  locateFile?: (p: string) => string;
}) => Promise<OpenCascadeInstance>;

function cleanupRawParts(rawParts: { shape: { delete: () => void } }[]): void {
  for (const rp of rawParts) {
    try {
      rp.shape.delete();
    } catch {
      // ignore
    }
  }
}

function makeSyntheticPart(opts: {
  name: string;
  min: [number, number, number];
  max: [number, number, number];
  faces?: FaceMeta[];
}): TessellatedPart {
  return {
    id: `${opts.name}_0`,
    name: opts.name,
    color: '#5b8def',
    opacity: 1,
    positions: new Float32Array(0),
    normals: new Float32Array(0),
    indices: new Uint32Array(0),
    triangleFaceIds: new Int32Array(0),
    faces: opts.faces ?? [],
    edges: [],
    bbox: {
      min: opts.min,
      max: opts.max,
      size: [
        opts.max[0] - opts.min[0],
        opts.max[1] - opts.min[1],
        opts.max[2] - opts.min[2],
      ],
    },
    volumeMm3: 100,
    surfaceAreaMm2: 100,
  };
}

// In-memory mock FileSystemDirectoryHandle for testing localFolderSync without DOM picker
class MockFileHandle implements LocalFileSystemFileHandle {
  readonly kind = 'file' as const;
  constructor(
    public readonly name: string,
    public content: string
  ) {}

  async getFile() {
    const content = this.content;
    return {
      name: this.name,
      async text() {
        return content;
      },
    };
  }

  async createWritable() {
    let buffer = '';
    return {
      write: async (data: string | ArrayBuffer | ArrayBufferView | Blob) => {
        buffer += typeof data === 'string' ? data : String(data);
      },
      close: async () => {
        this.content = buffer;
      },
    };
  }
}

class MockDirectoryHandle implements LocalFileSystemDirectoryHandle {
  readonly kind = 'directory' as const;
  readonly children = new Map<string, MockDirectoryHandle | MockFileHandle>();

  constructor(public readonly name: string) {}

  addFile(name: string, content: string): MockFileHandle {
    const fh = new MockFileHandle(name, content);
    this.children.set(name, fh);
    return fh;
  }

  addDir(name: string): MockDirectoryHandle {
    const dh = new MockDirectoryHandle(name);
    this.children.set(name, dh);
    return dh;
  }

  async getDirectoryHandle(
    name: string,
    options?: { create?: boolean }
  ): Promise<LocalFileSystemDirectoryHandle> {
    const existing = this.children.get(name);
    if (existing && existing.kind === 'directory') return existing;
    if (options?.create) {
      const created = new MockDirectoryHandle(name);
      this.children.set(name, created);
      return created;
    }
    throw new Error(`Directory not found: ${name}`);
  }

  async getFileHandle(
    name: string,
    options?: { create?: boolean }
  ): Promise<LocalFileSystemFileHandle> {
    const existing = this.children.get(name);
    if (existing && existing.kind === 'file') return existing;
    if (options?.create) {
      const created = new MockFileHandle(name, '');
      this.children.set(name, created);
      return created;
    }
    throw new Error(`File not found: ${name}`);
  }

  async *values(): AsyncIterableIterator<LocalFileSystemEntryHandle> {
    for (const child of this.children.values()) {
      yield child;
    }
  }
}

beforeAll(async () => {
  const fsSpecifier = 'node:fs';
  const fsMod = (await import(/* @vite-ignore */ fsSpecifier)) as {
    readFileSync: (url: URL) => Uint8Array;
  };
  const wasmUrl = new URL(
    '../../../node_modules/replicad-opencascadejs/src/replicad_single.wasm',
    import.meta.url
  );
  const wasmBytes = fsMod.readFileSync(wasmUrl);
  const initOC = opencascade as unknown as OCInitFn;
  const OC = await initOC({
    wasmBinary: wasmBytes,
  });
  setOC(OC);
}, 60_000);

// ---------------------------------------------------------------------------
// 1. Multi-File `.forma` Bundler & Import Resolver
// ---------------------------------------------------------------------------

describe('resolveProjectImports (Multi-File .forma Bundler)', () => {
  it('normalizes relative and Windows-style project paths cleanly', () => {
    expect(normalizeProjectPath('./parts/shaft.forma')).toBe('parts/shaft.forma');
    expect(normalizeProjectPath('parts\\sub\\../shaft.forma')).toBe('parts/shaft.forma');
    expect(normalizeProjectPath('/assembly.forma')).toBe('assembly.forma');
  });

  it('ignores imports inside line/block comments and does not confuse import_step()', () => {
    const src = `
// import "./commented_out.forma"
/*
  import "./block_commented.forma" as nope
*/
import "./shaft.forma" as shaft // trailing comment
let ext = import_step("motor.step")
part p = shaft
`;
    const extracted = extractFormaImports(src);
    expect(extracted.diagnostics).toEqual([]);
    expect(extracted.imports).toHaveLength(1);
    expect(extracted.imports[0].specifier).toBe('./shaft.forma');
    expect(extracted.imports[0].alias).toBe('shaft');
    expect(extracted.imports[0].span.line).toBe(6);
    expect(extracted.strippedSource).toContain('import_step("motor.step")');
  });

  it('bundles direct unaliased imports and converts imported parts to reusable let bindings', () => {
    const files: Record<string, string> = {
      'bracket.forma': `
param w = 40mm [20mm..100mm]
let thickness = 6mm
fn bore(r = 3mm) {
  cylinder(r: r, h: thickness + 2mm)
}
part bracket = box(w, 20mm, thickness) |> cut(bore(r: 4mm))
`,
      'assembly.forma': `
import "./bracket.forma"

part left_bracket = bracket |> translate(x: -30mm)
part right_bracket = bracket |> translate(x: 30mm)
`,
    };

    const res = resolveProjectImports('./assembly.forma', files);
    expect(res.diagnostics).toEqual([]);
    expect(res.resolvedFiles).toEqual(['bracket.forma', 'assembly.forma']);

    const parsed = parseForma(res.bundledSource);
    expect(parsed.diagnostics).toEqual([]);

    // Only entry assembly's `part` declarations should be PartDecl; imported `part bracket` became `let bracket`
    const partNames = parsed.program.statements
      .filter((s) => s.type === 'PartDecl')
      .map((s) => s.name);
    expect(partNames).toEqual(['left_bracket', 'right_bracket']);

    // Imported `param w` became `let w = 40mm` (without range syntax)
    expect(res.bundledSource).toContain('let w = 40mm');
    expect(res.bundledSource).toContain('let bracket =');
  });

  it('bundles aliased imports (as brk / as shaft), preserves named arg keys & local shadowing, and parses with 0 errors', () => {
    const files: Record<string, string> = {
      'parts/shaft.forma': `
param d = (10mm) [4mm..30mm]
let len = 50mm
fn stepped(d = 6mm, h = len) {
  let len = h * 0.5
  cylinder(r: d / 2, h: len)
}
part shaft = cylinder(r: d / 2, h: len) |> union(stepped(d: d * 1.4, h: 12mm))
`,
      'bracket.forma': `
let w = 24mm
let h = 10mm
part body = box(w: w, d: 18mm, h: h)
`,
      'assembly.forma': `
import "./parts/shaft.forma" as shaft
import "./bracket.forma" as brk

part main_shaft = shaft |> translate(z: 5mm)
part left = brk |> translate(x: -30mm)
part right = brk |> mirror(plane: "YZ") |> translate(x: 30mm)
let custom_len = shaft_len + brk_w
`,
    };

    const res = resolveProjectImports('assembly.forma', files);
    expect(res.diagnostics).toEqual([]);
    expect(res.resolvedFiles).toEqual(['parts/shaft.forma', 'bracket.forma', 'assembly.forma']);

    const parsed = parseForma(res.bundledSource);
    expect(parsed.diagnostics).toEqual([]);

    // Named argument keys (`w:`, `d:`, `h:`) must stay intact while values are prefixed!
    expect(res.bundledSource).toContain('box(w: brk_w, d: 18mm, h: brk_h)');
    // Primary aliases emitted cleanly
    expect(res.bundledSource).toContain('let brk = brk_body');
    expect(res.bundledSource).toContain('let shaft = shaft_shaft');
    // Local `let len = h * 0.5` inside `fn stepped` was shadowed and NOT prefixed to `shaft_len`
    expect(res.bundledSource).toContain('let len = h * 0.5');
    expect(res.bundledSource).toContain('cylinder(r: d / 2, h: len)');
  });

  it('resolves transitive nested imports and deduplicates diamond imports cleanly', () => {
    const files: Record<string, string> = {
      'shared/bolt.forma': `
let bolt_r = 3mm
part bolt = cylinder(r: bolt_r, h: 16mm)
`,
      'sub/left_arm.forma': `
import "../shared/bolt.forma" as b
part left_arm = box(30mm, 12mm, 6mm) |> union(b |> translate(x: 10mm))
`,
      'sub/right_arm.forma': `
import "../shared/bolt.forma" as fastener
part right_arm = box(30mm, 12mm, 6mm) |> union(fastener |> translate(x: -10mm))
`,
      'assembly.forma': `
import "./sub/left_arm.forma" as left
import "./sub/right_arm.forma" as right
import "./shared/bolt.forma" as spare_bolt

part arm_l = left |> translate(y: -20mm)
part arm_r = right |> translate(y: 20mm)
part spare = spare_bolt |> translate(z: 20mm)
`,
    };

    const res = resolveProjectImports('assembly.forma', files);
    expect(res.diagnostics).toEqual([]);
    // Diamond dependency `shared/bolt.forma` appears ONCE in resolvedFiles
    expect(res.resolvedFiles).toEqual([
      'shared/bolt.forma',
      'sub/left_arm.forma',
      'sub/right_arm.forma',
      'assembly.forma',
    ]);

    // `shared/bolt.forma` body must only be emitted ONCE in bundledSource!
    const boltHeaderCount = (res.bundledSource.match(/Imported from shared\/bolt\.forma/g) ?? [])
      .length;
    expect(boltHeaderCount).toBe(1);

    const parsed = parseForma(res.bundledSource);
    expect(parsed.diagnostics).toEqual([]);
  });

  it('detects direct and indirect circular imports with exact line numbers without infinite recursion', () => {
    const files: Record<string, string> = {
      'a.forma': `// header\nimport "./b.forma" as b\npart a = box(10mm, 10mm, 10mm)\n`,
      'b.forma': `import "./c.forma" as c\npart b = box(10mm, 10mm, 10mm)\n`,
      'c.forma': `\n\nimport "./a.forma" as a\npart c = box(10mm, 10mm, 10mm)\n`,
    };

    const res = resolveProjectImports('a.forma', files);
    const cycleErrors = res.diagnostics.filter(
      (d) => d.severity === 'error' && /circular import/i.test(d.message)
    );
    expect(cycleErrors.length).toBeGreaterThanOrEqual(1);
    expect(cycleErrors[0].message).toContain('a.forma -> b.forma -> c.forma -> a.forma');
    expect(cycleErrors[0].span.line).toBe(3);

    // Self-import cycle
    const selfRes = resolveProjectImports('self.forma', {
      'self.forma': `import "./self.forma"\npart x = box(5mm, 5mm, 5mm)\n`,
    });
    expect(selfRes.diagnostics).toHaveLength(1);
    expect(selfRes.diagnostics[0].severity).toBe('error');
    expect(selfRes.diagnostics[0].message).toMatch(/circular import/i);
    expect(selfRes.diagnostics[0].span.line).toBe(1);
  });

  it('emits clear diagnostics with suggestions for missing imported files', () => {
    const files: Record<string, string> = {
      'assembly.forma': `// entry\nimport "./braket.forma" as brk\npart p = box(10mm, 10mm, 10mm)\n`,
      'bracket.forma': `part bracket = box(20mm, 10mm, 5mm)\n`,
      'parts/shaft.forma': `part shaft = cylinder(r: 4mm, h: 30mm)\n`,
    };

    const res = resolveProjectImports('assembly.forma', files);
    expect(res.diagnostics).toHaveLength(1);
    expect(res.diagnostics[0].severity).toBe('error');
    expect(res.diagnostics[0].span.line).toBe(2);
    expect(res.diagnostics[0].message).toContain('./braket.forma');
    expect(res.diagnostics[0].message).toContain('bracket.forma');
  });

  it('deduplicates same file imported under multiple aliases and supports entry part shadowing alias', () => {
    const files: Record<string, string> = {
      'bolt.forma': `let r = 3mm\npart bolt = cylinder(r: r, h: 12mm)\n`,
      'assembly.forma': `
import "./bolt.forma" as b1
import "./bolt.forma" as b2

part b1 = b1 |> translate(x: -10mm)
part second = b2 |> translate(x: 10mm)
let total_r = b1_r + b2_r
`,
    };

    const res = resolveProjectImports('assembly.forma', files);
    expect(res.diagnostics).toEqual([]);
    expect(res.resolvedFiles).toEqual(['bolt.forma', 'assembly.forma']);
    const headerCount = (res.bundledSource.match(/Imported from bolt\.forma/g) ?? []).length;
    expect(headerCount).toBe(1);

    const parsed = parseForma(res.bundledSource);
    expect(parsed.diagnostics).toEqual([]);
  });

  it('isolates colliding unaliased helper bindings and reports invalid/duplicate import aliases', () => {
    const collidingRes = resolveProjectImports('main.forma', {
      'plate.forma': `let t = 6mm\nfn make_plate() { box(20mm, 20mm, t) }\npart plate = make_plate()\n`,
      'lid.forma': `let t = 2mm\nfn make_lid() { box(20mm, 20mm, t) }\npart lid = make_lid()\n`,
      'main.forma': `import "./plate.forma"\nimport "./lid.forma"\npart p = make_plate()\npart l = make_lid() |> translate(z: 10mm)\n`,
    });
    expect(collidingRes.diagnostics).toEqual([]);
    expect(parseForma(collidingRes.bundledSource).diagnostics).toEqual([]);

    const badAlias = resolveProjectImports('main.forma', {
      'a.forma': `part a = box(5mm, 5mm, 5mm)\n`,
      'b.forma': `part b = box(5mm, 5mm, 5mm)\n`,
      'main.forma': `import "./a.forma" as part\nimport "./a.forma" as dup\nimport "./b.forma" as dup\npart x = box(5mm, 5mm, 5mm)\n`,
    });
    expect(badAlias.diagnostics.length).toBe(2);
    expect(badAlias.diagnostics[0].message).toMatch(/reserved Forma keyword/i);
    expect(badAlias.diagnostics[0].span.line).toBe(1);
    expect(badAlias.diagnostics[1].message).toMatch(/Duplicate import alias "dup"/i);
    expect(badAlias.diagnostics[1].span.line).toBe(3);
  });

  it('supports bare geometry expression modules imported with an alias', () => {
    const res = resolveProjectImports('main.forma', {
      'cube.forma': `box(10mm, 10mm, 10mm)\n`,
      'main.forma': `import "./cube.forma" as cube\npart placed = cube |> translate(z: 5mm)\n`,
    });
    expect(res.diagnostics).toEqual([]);
    expect(parseForma(res.bundledSource).diagnostics).toEqual([]);
  });

  it('compiles bundled multi-file assembly directly in OpenCASCADE WASM', () => {
    const files: Record<string, string> = {
      'parts/pin.forma': `
let pin_r = 3mm
part pin = cylinder(r: pin_r, h: 16mm)
`,
      'bracket.forma': `
import "./parts/pin.forma" as p
param w = 24mm [10mm..60mm]
part bracket = box(w, 16mm, 6mm) |> union(p |> translate(z: 6mm))
`,
      'assembly.forma': `
import "./bracket.forma" as brk

part left = brk |> translate(x: -30mm)
part right = brk |> mirror(plane: "YZ") |> translate(x: 30mm)
`,
    };

    const bundled = resolveProjectImports('assembly.forma', files);
    expect(bundled.diagnostics).toEqual([]);

    const evalRes = evaluateProgram(bundled.bundledSource);
    try {
      const errors = evalRes.diagnostics.filter((d) => d.severity === 'error');
      expect(errors).toEqual([]);
      expect(evalRes.parts.map((p) => p.name)).toEqual(['left', 'right']);
      for (const p of evalRes.parts) {
        expect(p.volumeMm3).toBeGreaterThan(2000);
      }
      // Left part centered near x = -30, right part centered near x = +30
      const leftCenterX = (evalRes.parts[0].bbox.min[0] + evalRes.parts[0].bbox.max[0]) / 2;
      const rightCenterX = (evalRes.parts[1].bbox.min[0] + evalRes.parts[1].bbox.max[0]) / 2;
      expect(leftCenterX).toBeCloseTo(-30, 1);
      expect(rightCenterX).toBeCloseTo(30, 1);
    } finally {
      cleanupRawParts(evalRes.rawParts);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Parametric Assembly Mate Solver (`solveAssemblyMate`)
// ---------------------------------------------------------------------------

describe('solveAssemblyMate (SolidWorks Mates / Fusion Joints Solver)', () => {
  it('coincident snaps a washer bottom face flush onto a plate top face (Z = 8mm) and supports offsetMm = 2mm', () => {
    const plateTop: FaceMeta = {
      index: 0,
      triStart: 0,
      triCount: 0,
      normal: [0, 0, 1],
      centroid: [0, 0, 8],
      geomType: 'PLANE',
      semantic: 'top',
    };
    const washerBottom: FaceMeta = {
      index: 1,
      triStart: 0,
      triCount: 0,
      normal: [0, 0, -1],
      centroid: [12, -5, 15],
      geomType: 'PLANE',
      semantic: 'bottom',
    };

    const plate = makeSyntheticPart({
      name: 'plate',
      min: [-30, -20, 0],
      max: [30, 20, 8],
      faces: [plateTop],
    });
    const washer = makeSyntheticPart({
      name: 'washer',
      min: [6, -11, 15],
      max: [18, 1, 17],
      faces: [washerBottom],
    });

    // Exact flush snap (offsetMm = 0)
    const flushSol = solveAssemblyMate(washer, plate, {
      kind: 'coincident',
      movingFace: washerBottom,
      anchorFace: plateTop,
    });
    expect(flushSol.dx).toBe(0);
    expect(flushSol.dy).toBe(0);
    expect(flushSol.dz).toBe(-7);
    expect(flushSol.rxDeg).toBe(0);
    expect(flushSol.ryDeg).toBe(0);
    expect(flushSol.rzDeg).toBe(0);
    expect(flushSol.pipeSnippet).toBe('translate(z: -7mm)');

    // With 2mm standoff offset above plate top (Z = 8 + 2 = 10mm)
    const offsetSol = solveAssemblyMate(washer, plate, {
      kind: 'coincident',
      movingFace: 1,
      anchorFace: 0,
      offsetMm: 2,
    });
    expect(offsetSol.dx).toBe(0);
    expect(offsetSol.dy).toBe(0);
    expect(offsetSol.dz).toBe(-5);
    expect(offsetSol.pipeSnippet).toBe('translate(z: -5mm)');
    expect(offsetSol.summary).toContain('offset 2mm');

    // Fusion-style alignCenters: true snaps all 3 centroid coordinates
    const centeredSol = solveAssemblyMate(washer, plate, {
      kind: 'coincident',
      movingFace: washerBottom,
      anchorFace: plateTop,
      offsetMm: 2,
      alignCenters: true,
    });
    expect(centeredSol.dx).toBe(-12);
    expect(centeredSol.dy).toBe(5);
    expect(centeredSol.dz).toBe(-5);
    expect(centeredSol.pipeSnippet).toBe('translate(x: -12mm, y: 5mm, z: -5mm)');
  });

  it('coincident computes exact rotation + translation when face normals are not already aligned', () => {
    const plateTop: FaceMeta = {
      index: 0,
      triStart: 0,
      triCount: 0,
      normal: [0, 0, 1],
      centroid: [0, 0, 8],
      geomType: 'PLANE',
      semantic: 'top',
    };
    const sideFace: FaceMeta = {
      index: 2,
      triStart: 0,
      triCount: 0,
      normal: [1, 0, 0],
      centroid: [30, 10, 20],
      geomType: 'PLANE',
      semantic: 'right',
    };

    const plate = makeSyntheticPart({
      name: 'plate',
      min: [-40, -40, 0],
      max: [40, 40, 8],
      faces: [plateTop],
    });
    const bracket = makeSyntheticPart({
      name: 'bracket',
      min: [20, 0, 10],
      max: [30, 20, 30],
      faces: [sideFace],
    });

    const sol = solveAssemblyMate(bracket, plate, {
      kind: 'coincident',
      movingFace: sideFace,
      anchorFace: plateTop,
    });

    // Rotating [1,0,0] -> [0,0,-1] is Ry(+90deg): (x,y,z) -> (z, y, -x)
    expect(sol.rxDeg).toBe(0);
    expect(sol.ryDeg).toBe(90);
    expect(sol.rzDeg).toBe(0);
    // [30,10,20] rotated by Ry(90) -> [20, 10, -30]; translating by [+10, 0, +38] lands at [30, 10, 8]!
    expect(sol.dx).toBe(10);
    expect(sol.dy).toBe(0);
    expect(sol.dz).toBe(38);
    expect(sol.pipeSnippet).toBe('rotate(y: 90deg) |> translate(x: 10mm, z: 38mm)');

    const parseCheck = parseForma(`part p = box(10mm, 10mm, 10mm) |> ${sol.pipeSnippet}`);
    expect(parseCheck.diagnostics).toEqual([]);
  });

  it('concentric aligns an off-center bolt at (15, -8, 10) onto a bore at (0, 0, 8) with dx = -15, dy = 8, dz = 0', () => {
    const boreFace: FaceMeta = {
      index: 0,
      triStart: 0,
      triCount: 0,
      normal: [1, 0, 0],
      centroid: [0, 0, 8],
      geomType: 'CYLINDER',
    };
    const boltShank: FaceMeta = {
      index: 0,
      triStart: 0,
      triCount: 0,
      normal: [1, 0, 0],
      centroid: [15, -8, 10],
      geomType: 'CYLINDER',
    };

    const plate = makeSyntheticPart({
      name: 'plate',
      min: [-25, -25, 0],
      max: [25, 25, 8],
      faces: [boreFace],
    });
    const bolt = makeSyntheticPart({
      name: 'bolt',
      min: [12, -11, 2],
      max: [18, -5, 18],
      faces: [boltShank],
    });

    const sol = solveAssemblyMate(bolt, plate, {
      kind: 'concentric',
      movingFace: boltShank,
      anchorFace: boreFace,
      axis: 'Z',
    });

    expect(sol.dx).toBe(-15);
    expect(sol.dy).toBe(8);
    expect(sol.dz).toBe(0);
    expect(sol.rxDeg).toBe(0);
    expect(sol.ryDeg).toBe(0);
    expect(sol.rzDeg).toBe(0);
    expect(sol.pipeSnippet).toBe('translate(x: -15mm, y: 8mm)');

    // Also works purely on part bbox centers + explicit axis ('X' leaves dx = 0)
    const xSol = solveAssemblyMate(bolt, plate, {
      kind: 'concentric',
      axis: 'X',
    });
    expect(xSol.dx).toBe(0);
    expect(xSol.dy).toBe(8);
    expect(xSol.dz).toBe(-6);
  });

  it('center_align centers movingPart onto anchorPart along selected axes', () => {
    const anchor = makeSyntheticPart({
      name: 'base',
      min: [-20, -10, 0],
      max: [20, 30, 10], // center: (0, 10, 5)
    });
    const moving = makeSyntheticPart({
      name: 'cap',
      min: [10, -20, 20],
      max: [30, 0, 30], // center: (20, -10, 25)
    });

    const xySol = solveAssemblyMate(moving, anchor, {
      kind: 'center_align',
      axes: ['X', 'Y'],
    });
    expect(xySol.dx).toBe(-20);
    expect(xySol.dy).toBe(20);
    expect(xySol.dz).toBe(0);
    expect(xySol.pipeSnippet).toBe('translate(x: -20mm, y: 20mm)');

    const xyzSol = solveAssemblyMate(moving, anchor, {
      kind: 'center_align',
    });
    expect(xyzSol.dx).toBe(-20);
    expect(xyzSol.dy).toBe(20);
    expect(xyzSol.dz).toBe(-20);
    expect(xyzSol.pipeSnippet).toBe('translate(x: -20mm, y: 20mm, z: -20mm)');

    // Already aligned returns empty pipeSnippet
    const alignedSol = solveAssemblyMate(anchor, anchor, { kind: 'center_align' });
    expect(alignedSol.dx).toBe(0);
    expect(alignedSol.dy).toBe(0);
    expect(alignedSol.dz).toBe(0);
    expect(alignedSol.pipeSnippet).toBe('');
  });

  it('coincident supports flip: true (coplanar same-direction flush & 180deg flip) and rejects invalid face indices', () => {
    const faceA: FaceMeta = {
      index: 0,
      triStart: 0,
      triCount: 0,
      normal: [1, 0, 0],
      centroid: [20, 0, 0],
      geomType: 'PLANE',
    };
    const faceB: FaceMeta = {
      index: 0,
      triStart: 0,
      triCount: 0,
      normal: [1, 0, 0],
      centroid: [35, 10, 5],
      geomType: 'PLANE',
    };
    const partA = makeSyntheticPart({ name: 'a', min: [0, -10, -5], max: [20, 10, 5], faces: [faceA] });
    const partB = makeSyntheticPart({ name: 'b', min: [15, 0, 0], max: [35, 20, 10], faces: [faceB] });

    // flip: true -> same-direction coplanar flush (no rotation, slides dx = -15mm)
    const flushSame = solveAssemblyMate(partB, partA, {
      kind: 'coincident',
      movingFace: 0,
      anchorFace: 0,
      flip: true,
    });
    expect(flushSame.rxDeg).toBe(0);
    expect(flushSame.ryDeg).toBe(0);
    expect(flushSame.rzDeg).toBe(0);
    expect(flushSame.dx).toBe(-15);
    expect(flushSame.dy).toBe(0);
    expect(flushSame.dz).toBe(0);

    // flip: false with same normal [1,0,0] -> 180deg rotation to face opposite [-1,0,0]
    const flipped = solveAssemblyMate(partB, partA, {
      kind: 'coincident',
      movingFace: 0,
      anchorFace: 0,
      flip: false,
    });
    expect(Math.abs(flipped.ryDeg) + Math.abs(flipped.rzDeg) + Math.abs(flipped.rxDeg)).toBe(180);

    // Invalid face index throws clear error
    expect(() =>
      solveAssemblyMate(partB, partA, {
        kind: 'coincident',
        movingFace: 99,
        anchorFace: 0,
      })
    ).toThrow(/Face index 99 not found/);
  });

  it('verifies concentric + coincident mates end-to-end on real OpenCASCADE B-Rep parts', () => {
    const source = `
part plate = box(60mm, 40mm, 8mm)
  |> cut(cylinder(r: 4mm, h: 12mm) |> translate(x: 15mm, y: -8mm, z: -2mm))

part pin = cylinder(r: 3.5mm, h: 12mm) |> translate(x: -10mm, y: 12mm, z: 20mm)
`;
    const initial = evaluateProgram(source);
    let matedCode = source;
    try {
      const plate = initial.parts.find((p) => p.name === 'plate')!;
      const pin = initial.parts.find((p) => p.name === 'pin')!;

      const boreFace = plate.faces.find((f) => f.geomType.toUpperCase().includes('CYL'))!;
      const pinCylFace = pin.faces.find((f) => f.geomType.toUpperCase().includes('CYL'))!;
      const plateTop = plate.faces.find((f) => f.normal[2] > 0.99 && Math.abs(f.centroid[2] - 8) < 0.1)!;
      const pinBottom = pin.faces.find((f) => f.normal[2] < -0.99)!;

      // 1. Concentric mate WITHOUT specifying `axis` — auto-inferred from OpenCASCADE mesh!
      const concSol = solveAssemblyMate(pin, plate, {
        kind: 'concentric',
        movingFace: pinCylFace,
        anchorFace: boreFace,
      });
      expect(concSol.dx).toBeCloseTo(25, 2);
      expect(concSol.dy).toBeCloseTo(-20, 2);
      expect(concSol.dz).toBe(0);

      // 2. Coincident mate with 2mm standoff above plate top (Z = 8mm + 2mm = 10mm)
      const coincSol = solveAssemblyMate(pin, plate, {
        kind: 'coincident',
        movingFace: pinBottom,
        anchorFace: plateTop,
        offsetMm: 2,
      });
      expect(coincSol.dx).toBe(0);
      expect(coincSol.dy).toBe(0);
      expect(coincSol.dz).toBeCloseTo(-10, 2);

      // Apply both deltas to source via rewriter
      matedCode = applyTranslateDelta(matedCode, 'pin', concSol.dx, concSol.dy, concSol.dz).code;
      matedCode = applyTranslateDelta(matedCode, 'pin', coincSol.dx, coincSol.dy, coincSol.dz).code;
    } finally {
      cleanupRawParts(initial.rawParts);
    }

    const updated = evaluateProgram(matedCode);
    try {
      const errors = updated.diagnostics.filter((d) => d.severity === 'error');
      expect(errors).toEqual([]);
      const pinAfter = updated.parts.find((p) => p.name === 'pin')!;
      const cx = (pinAfter.bbox.min[0] + pinAfter.bbox.max[0]) / 2;
      const cy = (pinAfter.bbox.min[1] + pinAfter.bbox.max[1]) / 2;
      expect(cx).toBeCloseTo(15, 2);
      expect(cy).toBeCloseTo(-8, 2);
      expect(pinAfter.bbox.min[2]).toBeCloseTo(10, 2); // 8mm plate top + 2mm offset
    } finally {
      cleanupRawParts(updated.rawParts);
    }
  });

  it('verifies rotated coincident mate (rotate |> translate) end-to-end in OpenCASCADE', () => {
    const source = `
part plate = box(60mm, 40mm, 8mm)
part block = box(10mm, 20mm, 30mm) |> translate(x: 25mm, y: 10mm, z: 20mm)
`;
    const initial = evaluateProgram(source);
    let matedCode = source;
    try {
      const plate = initial.parts.find((p) => p.name === 'plate')!;
      const block = initial.parts.find((p) => p.name === 'block')!;
      const plateTop = plate.faces.find((f) => f.normal[2] > 0.99)!;
      const blockRight = block.faces.find((f) => f.normal[0] > 0.99)!;

      const sol = solveAssemblyMate(block, plate, {
        kind: 'coincident',
        movingFace: blockRight,
        anchorFace: plateTop,
      });
      expect(sol.pipeSnippet).toContain('rotate(');
      expect(sol.pipeSnippet).toContain('translate(');

      matedCode = appendPipeOperation(source, sol.pipeSnippet, 'block').code;
    } finally {
      cleanupRawParts(initial.rawParts);
    }

    const updated = evaluateProgram(matedCode);
    try {
      const errors = updated.diagnostics.filter((d) => d.severity === 'error');
      expect(errors).toEqual([]);
      const blockAfter = updated.parts.find((p) => p.name === 'block')!;
      // Former right face (+X) rotated to bottom face (-Z) sitting flush at Z = 8mm!
      expect(blockAfter.bbox.min[2]).toBeCloseTo(8, 2);
    } finally {
      cleanupRawParts(updated.rawParts);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Browser Local Folder / Git Repo Sync (`localFolderSync.ts`)
// ---------------------------------------------------------------------------

describe('localFolderSync (File System Access API Bridge)', () => {
  it('isLocalFolderSupported() and openLocalProjectFolder() degrade gracefully in Node without throwing', async () => {
    expect(() => isLocalFolderSupported()).not.toThrow();
    expect(isLocalFolderSupported()).toBe(false);
    await expect(openLocalProjectFolder()).resolves.toBeNull();
  });

  it('recursively scans .forma/.step/.stp files, ignores .git/node_modules/dist, and supports saveFile/createFile/refresh', async () => {
    const root = new MockDirectoryHandle('robot-arm-cad');
    root.addFile('assembly.forma', 'import "./parts/link.forma" as link\npart main = link\n');
    root.addFile('README.md', '# Ignored markdown');
    root.addFile('motor.STEP', 'ISO-10303-21;');

    const partsDir = root.addDir('parts');
    partsDir.addFile('link.forma', 'part link = box(40mm, 10mm, 6mm)\n');
    partsDir.addFile('bearing.stp', 'ISO-10303-21;BEARING');

    // Ignored directories must never be scanned
    root.addDir('.git').addFile('ignored.forma', 'part bad = box(1mm, 1mm, 1mm)');
    root.addDir('node_modules').addFile('pkg.forma', 'part bad = box(1mm, 1mm, 1mm)');
    root.addDir('dist').addFile('out.forma', 'part bad = box(1mm, 1mm, 1mm)');

    const project = await createLocalProjectHandle(root);
    expect(project.rootName).toBe('robot-arm-cad');
    expect(Object.keys(project.files).sort()).toEqual(['assembly.forma', 'parts/link.forma']);
    expect(Object.keys(project.stepAssets).sort()).toEqual(['motor.STEP', 'parts/bearing.stp']);

    // saveFile writes to disk and updates in-memory map
    await project.saveFile('parts/link.forma', 'part link = box(50mm, 10mm, 6mm)\n');
    expect(project.files['parts/link.forma']).toContain('50mm');

    // createFile creates nested directories and writes new `.forma` file
    await project.createFile('parts/fasteners/bolt.forma', 'part bolt = cylinder(r: 3mm, h: 12mm)\n');
    expect(project.files['parts/fasteners/bolt.forma']).toContain('cylinder');

    // External modification picked up by refresh()
    root.addFile('extra.forma', 'part extra = sphere(r: 5mm)\n');
    const refreshed = await project.refresh();
    expect(refreshed.files['extra.forma']).toContain('sphere');
    expect(project.files['extra.forma']).toContain('sphere');

    // Path traversal rejected
    await expect(project.saveFile('../escape.forma', 'nope')).rejects.toThrow(/traversal/i);
  });

  it('handles browser showDirectoryPicker feature detection and user cancellation gracefully', async () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const mockRoot = new MockDirectoryHandle('picked-repo');
    mockRoot.addFile('main.forma', 'part m = box(10mm, 10mm, 10mm)\n');

    try {
      // 1. Supported picker returning a folder handle
      (globalThis as { window?: unknown }).window = {
        isSecureContext: true,
        showDirectoryPicker: async () => mockRoot,
      };
      expect(isLocalFolderSupported()).toBe(true);
      const opened = await openLocalProjectFolder();
      expect(opened).not.toBeNull();
      expect(opened?.rootName).toBe('picked-repo');
      expect(opened?.files['main.forma']).toContain('box(10mm');

      // 2. User cancels picker (AbortError) -> resolves to null
      (globalThis as { window?: unknown }).window = {
        isSecureContext: true,
        showDirectoryPicker: async () => {
          const err = new Error('User cancelled');
          err.name = 'AbortError';
          throw err;
        },
      };
      await expect(openLocalProjectFolder()).resolves.toBeNull();
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });
});
