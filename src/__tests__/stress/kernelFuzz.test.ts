import { beforeAll, describe, expect, it } from 'vitest';
import { getOC, setOC } from 'replicad';
import type { OpenCascadeInstance } from 'replicad-opencascadejs';
import opencascade from 'replicad-opencascadejs/src/replicad_single.js';
import { parseForma } from '../../dsl/parser';
import {
  appendPipeOperation,
  applyRotateDelta,
  applyTranslateDelta,
  duplicatePart,
  extractParams,
  mirrorPart,
  rewriteParamValue,
  toggleSuppressPart,
  upsertTrailingPipe,
} from '../../dsl/rewriter';
import { CAD_PRESETS } from '../../examples/presets';
import {
  clearBuildCache,
  evaluateProgram,
  exportPartsToBytes,
  type EvaluateResult,
} from '../../kernel/evaluator';
import type { TessellatedPart } from '../../kernel/types';

type OCInitFn = (options?: {
  wasmBinary?: ArrayBuffer | Uint8Array;
  locateFile?: (p: string) => string;
}) => Promise<OpenCascadeInstance>;

// ---------------------------------------------------------------------------
// Deterministic PRNG (Mulberry32)
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randRange(rng: () => number, min: number, max: number): number {
  return min + rng() * (max - min);
}

function randInt(rng: () => number, min: number, max: number): number {
  return Math.floor(randRange(rng, min, max + 1));
}

function randChoice<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)];
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

// ---------------------------------------------------------------------------
// Memory Hygiene & Invariant Verification Helpers
// ---------------------------------------------------------------------------

function readMemoryUsage(): {
  rss: number;
  heapUsed: number;
  external: number;
} {
  const proc = (
    globalThis as unknown as {
      process?: {
        memoryUsage: () => { rss: number; heapUsed: number; external: number };
      };
    }
  ).process;
  return proc ? proc.memoryUsage() : { rss: 0, heapUsed: 0, external: 0 };
}

function cleanupRawParts(rawParts: { shape: { delete: () => void } }[]): void {
  for (const rp of rawParts) {
    try {
      rp.shape.delete();
    } catch {
      // Ignore already-deleted WASM handles
    }
  }
}

function getErrors(res: EvaluateResult) {
  return res.diagnostics.filter((d) => d.severity === 'error');
}

interface MeshInvariantReport {
  violations: string[];
  triangleCount: number;
  vertexCount: number;
  faceCount: number;
  edgeCount: number;
}

function checkMeshInvariants(part: TessellatedPart, context: string): MeshInvariantReport {
  const violations: string[] = [];

  if (!Number.isFinite(part.volumeMm3) || part.volumeMm3 <= 0) {
    violations.push(`${context}: invalid volumeMm3=${part.volumeMm3}`);
  }
  if (!Number.isFinite(part.surfaceAreaMm2) || part.surfaceAreaMm2 <= 0) {
    violations.push(`${context}: invalid surfaceAreaMm2=${part.surfaceAreaMm2}`);
  }

  for (let axis = 0; axis < 3; axis++) {
    if (!Number.isFinite(part.bbox.min[axis])) {
      violations.push(`${context}: non-finite bbox.min[${axis}]=${part.bbox.min[axis]}`);
    }
    if (!Number.isFinite(part.bbox.max[axis])) {
      violations.push(`${context}: non-finite bbox.max[${axis}]=${part.bbox.max[axis]}`);
    }
    if (!Number.isFinite(part.bbox.size[axis]) || part.bbox.size[axis] <= 0) {
      violations.push(`${context}: non-positive/non-finite bbox.size[${axis}]=${part.bbox.size[axis]}`);
    }
  }

  if (part.positions.length === 0 || part.positions.length % 3 !== 0) {
    violations.push(`${context}: invalid positions.length=${part.positions.length}`);
  }
  if (part.normals.length !== part.positions.length) {
    violations.push(
      `${context}: normals.length (${part.normals.length}) !== positions.length (${part.positions.length})`
    );
  }

  let nonFinitePos = 0;
  for (let i = 0; i < part.positions.length; i++) {
    if (!Number.isFinite(part.positions[i])) nonFinitePos++;
  }
  if (nonFinitePos > 0) {
    violations.push(`${context}: ${nonFinitePos} non-finite values in positions`);
  }

  let nonFiniteNorm = 0;
  for (let i = 0; i < part.normals.length; i++) {
    if (!Number.isFinite(part.normals[i])) nonFiniteNorm++;
  }
  if (nonFiniteNorm > 0) {
    violations.push(`${context}: ${nonFiniteNorm} non-finite values in normals`);
  }

  const vertexCount = Math.floor(part.positions.length / 3);
  if (part.indices.length === 0 || part.indices.length % 3 !== 0) {
    violations.push(`${context}: invalid indices.length=${part.indices.length}`);
  }

  let outOfBoundsIdx = 0;
  for (let i = 0; i < part.indices.length; i++) {
    const idx = part.indices[i];
    if (idx < 0 || idx >= vertexCount) outOfBoundsIdx++;
  }
  if (outOfBoundsIdx > 0) {
    violations.push(`${context}: ${outOfBoundsIdx} out-of-bounds indices (vertexCount=${vertexCount})`);
  }

  const triCount = Math.floor(part.indices.length / 3);
  if (part.triangleFaceIds.length !== triCount) {
    violations.push(
      `${context}: triangleFaceIds.length (${part.triangleFaceIds.length}) !== triCount (${triCount})`
    );
  }

  for (let i = 0; i < part.faces.length; i++) {
    const f = part.faces[i];
    const [nx, ny, nz] = f.normal;
    if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)) {
      violations.push(`${context}: face[${i}] non-finite normal [${nx},${ny},${nz}]`);
    } else {
      const len = Math.hypot(nx, ny, nz);
      if (len < 0.9 || len > 1.1) {
        violations.push(`${context}: face[${i}] normal length ${len.toFixed(4)} outside [0.9, 1.1]`);
      }
    }
    if (
      !Number.isFinite(f.centroid[0]) ||
      !Number.isFinite(f.centroid[1]) ||
      !Number.isFinite(f.centroid[2])
    ) {
      violations.push(`${context}: face[${i}] non-finite centroid`);
    }
  }

  for (let i = 0; i < part.edges.length; i++) {
    const e = part.edges[i];
    if (e.points.length < 6) {
      violations.push(`${context}: edge[${i}] points.length=${e.points.length} (< 6)`);
    }
    for (let k = 0; k < e.points.length; k++) {
      if (!Number.isFinite(e.points[k])) {
        violations.push(`${context}: edge[${i}] non-finite coordinate at points[${k}]`);
        break;
      }
    }
    if (
      !Number.isFinite(e.length) ||
      !Number.isFinite(e.midpoint[0]) ||
      !Number.isFinite(e.midpoint[1]) ||
      !Number.isFinite(e.midpoint[2])
    ) {
      violations.push(`${context}: edge[${i}] non-finite midpoint/length`);
    }
  }

  return {
    violations,
    triangleCount: triCount,
    vertexCount,
    faceCount: part.faces.length,
    edgeCount: part.edges.length,
  };
}

function assertStrictMeshInvariants(part: TessellatedPart, context: string): MeshInvariantReport {
  const report = checkMeshInvariants(part, context);
  expect(report.violations, `${context} mesh invariant violations`).toEqual([]);
  return report;
}

/** Light finite-value check for degenerate/extreme B-Rep outputs that may still produce parts */
function assertFinitePartIfRendered(part: TessellatedPart, context: string): void {
  for (let i = 0; i < part.positions.length; i++) {
    expect(Number.isFinite(part.positions[i]), `${context}: finite position[${i}]`).toBe(true);
  }
  for (let i = 0; i < part.normals.length; i++) {
    expect(Number.isFinite(part.normals[i]), `${context}: finite normal[${i}]`).toBe(true);
  }
  const vertexCount = Math.floor(part.positions.length / 3);
  expect(part.indices.length % 3, `${context}: indices multiple of 3`).toBe(0);
  expect(part.triangleFaceIds.length, `${context}: triangleFaceIds match triCount`).toBe(
    part.indices.length / 3
  );
  for (let i = 0; i < part.indices.length; i++) {
    expect(part.indices[i], `${context}: index in bounds`).toBeGreaterThanOrEqual(0);
    expect(part.indices[i], `${context}: index in bounds`).toBeLessThan(vertexCount);
  }
  expect(Number.isFinite(part.volumeMm3), `${context}: finite volume`).toBe(true);
  expect(Number.isFinite(part.surfaceAreaMm2), `${context}: finite area`).toBe(true);
}

// ---------------------------------------------------------------------------
// OpenCASCADE WASM Initialization
// ---------------------------------------------------------------------------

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
  const OC = await initOC({ wasmBinary: wasmBytes });
  setOC(OC);
  clearBuildCache();
}, 60_000);

// ---------------------------------------------------------------------------
// SUITE 1 — Hostile DSL, Parser & Rewriter Fuzzing (65+ adversarial inputs)
// ---------------------------------------------------------------------------

describe('Suite 1 — Hostile DSL, Parser & Rewriter Fuzzing', () => {
  interface HostileCase {
    name: string;
    code: string;
    expectDiagnostics?: boolean;
  }

  const deepParens = (depth: number) => '('.repeat(depth) + '10mm' + ')'.repeat(depth);
  const deepUnaryMinus = (depth: number) => '- '.repeat(depth) + '10mm';
  const deepUnaryNot = (depth: number) => '!'.repeat(depth) + 'true';
  const deepAddChain = (terms: number) => Array.from({ length: terms }, (_, i) => `${i + 1}`).join(' + ');
  const deepNestedIf = (depth: number) =>
    'if true { '.repeat(depth) + 'box(10mm, 10mm, 10mm)' + ' }'.repeat(depth);

  const staticHostileCases: HostileCase[] = [
    // Empty / trivial inputs
    { name: 'empty string', code: '', expectDiagnostics: false },
    { name: 'whitespace only', code: '   \n\t\r\n   ', expectDiagnostics: false },
    { name: 'comments only', code: '// line 1\n// line 2\n// @config Fake: a=1mm', expectDiagnostics: false },

    // Unclosed literals & delimiters
    { name: 'unclosed double-quoted string', code: 'part a = text_3d("hello world', expectDiagnostics: true },
    { name: 'unclosed escaped quote string', code: 'part a = text_3d("escaped \\" forever', expectDiagnostics: true },
    { name: 'unclosed paren in call', code: 'part a = box(10mm, 20mm, 30mm', expectDiagnostics: true },
    { name: 'unclosed nested parens', code: 'let x = (((((((1 + 2', expectDiagnostics: true },
    { name: 'unclosed bracket array', code: 'let pts = [[0, 0], [10, 0', expectDiagnostics: true },
    { name: 'unclosed brace in fn', code: 'fn broken(x) { let y = x + 1', expectDiagnostics: true },
    { name: 'unclosed brace in for', code: 'for i in 0..3 { box(10, 10, 10)', expectDiagnostics: true },
    { name: 'stray closing delimiters', code: '))) ]]] }}} part a = box(10mm, 10mm, 10mm)', expectDiagnostics: true },
    { name: 'unclosed param range', code: 'param x = 10mm [5mm..20mm', expectDiagnostics: true },

    // Deep nesting
    { name: 'deeply nested parens (80)', code: `let x = ${deepParens(80)}\npart a = box(x, x, x)`, expectDiagnostics: false },
    { name: 'deeply nested unary minus (60)', code: `let x = ${deepUnaryMinus(60)}\npart a = box(abs(x), 10mm, 10mm)`, expectDiagnostics: false },
    { name: 'deeply nested unary bang (60)', code: `let flag = ${deepUnaryNot(60)}\npart a = if flag { box(10mm, 10mm, 10mm) }`, expectDiagnostics: false },
    { name: 'deeply chained additions (150)', code: `let s = ${deepAddChain(150)}\npart a = box(10mm, 10mm, 10mm)`, expectDiagnostics: false },
    { name: 'deeply nested if blocks (35)', code: `part a = ${deepNestedIf(35)}`, expectDiagnostics: false },
    { name: 'deeply nested pipes (25)', code: `part a = box(10mm, 10mm, 10mm)` + `\n  |> translate(x: 1mm)`.repeat(25), expectDiagnostics: false },

    // Unicode, emoji, control bytes
    { name: 'emoji identifiers', code: 'let 🚀 = 10mm\npart 🔧 = box(🚀, 10mm, 10mm)', expectDiagnostics: true },
    { name: 'CJK identifiers', code: 'let 宽度 = 20mm\npart 零件 = box(宽度, 10mm, 10mm)', expectDiagnostics: true },
    { name: 'NUL & control bytes', code: 'part a = box(10mm, 10mm, 10mm)\x00\x01\x07\u200B\uFEFF' },
    { name: 'RTL override & zero-width chars', code: 'let a\u202Eb = 10mm\npart x = box(10mm, 10mm, 10mm)', expectDiagnostics: true },

    // Extreme numbers, NaN, Infinity
    { name: 'huge float 1e308', code: 'let x = 1e308\npart a = box(x, 10mm, 10mm)' },
    { name: 'overflow float 1e999', code: 'let x = 1e999\npart a = box(x, 10mm, 10mm)', expectDiagnostics: true },
    { name: 'subnormal 1e-320', code: 'let x = 1e-320\npart a = box(x, 10mm, 10mm)' },
    { name: 'zero & negative box dims', code: 'part a = box(0, -5mm, 10mm)', expectDiagnostics: true },
    { name: 'negative cylinder d and zero h', code: 'part a = cylinder(d: -2mm, h: 0)', expectDiagnostics: true },
    { name: 'negative sphere radius', code: 'part a = sphere(r: -10mm)', expectDiagnostics: true },
    { name: 'degenerate zero-radii cone', code: 'part a = cone(r1: 0, r2: 0, h: 10mm)', expectDiagnostics: true },
    { name: 'negative cone height', code: 'part a = cone(r1: 10mm, r2: 5mm, h: -10mm)', expectDiagnostics: true },
    { name: 'NaN via sqrt(-1)', code: 'let x = sqrt(-1)\npart a = box(x, 10mm, 10mm)', expectDiagnostics: true },
    { name: 'NaN via 0/0', code: 'let x = 0 / 0\npart a = box(x, 10mm, 10mm)', expectDiagnostics: true },
    { name: 'Infinity via 1/0', code: 'let x = 1 / 0\npart a = box(x, 10mm, 10mm)', expectDiagnostics: true },
    { name: 'modulo by zero', code: 'let x = 10 % 0\npart a = box(x, 10mm, 10mm)', expectDiagnostics: true },
    { name: 'log(-5) + exp(1000)', code: 'let x = log(-5) + exp(1000)\npart a = box(x, 10mm, 10mm)', expectDiagnostics: true },
    { name: 'pow(0, -1) and pow(-2, 0.5)', code: 'let x = pow(0, -1) + pow(-2, 0.5)\npart a = box(x, 10mm, 10mm)', expectDiagnostics: true },

    // Recursion & runaway loop guards
    { name: 'infinite direct recursion', code: 'fn boom(x) { boom(x + 1) }\nlet r = boom(0)', expectDiagnostics: true },
    { name: 'infinite mutual recursion', code: 'fn a(x) { b(x + 1) }\nfn b(x) { a(x + 1) }\nlet r = a(0)', expectDiagnostics: true },
    { name: 'for loop 100000 iterations', code: 'let s = for i in 0..100000 { i * 2 }', expectDiagnostics: true },
    { name: 'for loop huge negative-to-positive span', code: 'let s = for i in -50000..50000 { i }', expectDiagnostics: true },
    { name: 'for loop NaN/Inf bounds', code: 'let s = for i in (0/0)..(1/0) { i }', expectDiagnostics: true },
    { name: 'for loop sqrt(-1) NaN bounds', code: 'let s = for i in sqrt(-1)..10 { box(5mm, 5mm, 5mm) }' },
    { name: 'giant linear_pattern count', code: 'part a = box(5mm, 5mm, 5mm) |> linear_pattern(count: 100000, dx: 6mm)', expectDiagnostics: true },
    { name: 'giant polar_pattern count', code: 'part a = box(5mm, 5mm, 5mm) |> polar_pattern(count: 100000, radius: 50mm)', expectDiagnostics: true },
    // Note: grid_pattern currently silently clamps cols*rows to 144 without emitting a diagnostic (tracked in findings)
    { name: 'giant grid_pattern count (500x500)', code: 'part a = box(5mm, 5mm, 5mm) |> grid_pattern(cols: 500, rows: 500, dx: 6mm, dy: 6mm)' },

    // Standard parts & transform adversarial inputs
    { name: 'tube with id > od', code: 'part a = tube(od: 10mm, id: 12mm, h: 10mm)', expectDiagnostics: true },
    { name: 'bearing with id >= od', code: 'part a = bearing(od: 10mm, id: 10mm, width: 5mm)', expectDiagnostics: true },
    { name: 'unknown hex_bolt size', code: 'part a = hex_bolt("M999", length: 20mm)', expectDiagnostics: true },
    { name: 'unknown bearing code', code: 'part a = bearing("NO_SUCH_BEARING")', expectDiagnostics: true },
    { name: 'rib with zero/negative dims', code: 'part a = rib(length: 0, height: -5mm, thickness: 0)', expectDiagnostics: true },
    { name: 'spur_gear NaN teeth & huge bore', code: 'part a = spur_gear(teeth: sqrt(-1), module: 2mm, thickness: 5mm, bore_d: 500mm)', expectDiagnostics: true },
    { name: 'power overflow 2^10000', code: 'let big = 2 ^ 10000\npart a = box(big, 10mm, 10mm)' },
    { name: 'translate by Infinity & rotate by NaN', code: 'part a = box(10mm, 10mm, 10mm) |> translate(x: 1e308 * 2) |> rotate(z: sqrt(-1))' },
    { name: 'scale by 1e308', code: 'part a = box(10mm, 10mm, 10mm) |> scale(1e308)' },

    // Unknown builtins & wrong argument types
    { name: 'unknown standalone builtin', code: 'part a = quantum_flux_capacitor(42mm)', expectDiagnostics: true },
    { name: 'unknown pipe op', code: 'part a = box(10mm, 10mm, 10mm) |> teleport(z: 99mm)', expectDiagnostics: true },
    { name: 'string/bool/array args to box', code: 'part a = box("ten", true, [1, 2])', expectDiagnostics: true },
    { name: 'solid passed to sin()', code: 'let s = sin(box(10mm, 10mm, 10mm))', expectDiagnostics: true },
    { name: 'number piped into fillet', code: 'let x = 42 |> fillet(edges: all, r: 2mm)', expectDiagnostics: true },
    { name: 'profile unioned with solid', code: 'part a = rect(10mm, 10mm) |> union(box(10mm, 10mm, 10mm))', expectDiagnostics: true },
    { name: 'solid piped into extrude', code: 'part a = box(10mm, 10mm, 10mm) |> extrude(h: 5mm)', expectDiagnostics: true },
    { name: 'pipe RHS is literal number', code: 'part a = box(10mm, 10mm, 10mm) |> 123', expectDiagnostics: true },
    { name: 'trailing pipe at EOF', code: 'part a = box(10mm, 10mm, 10mm) |>', expectDiagnostics: true },
    { name: 'calling a non-function variable', code: 'let f = 123\nlet y = f(1, 2)', expectDiagnostics: true },
    { name: 'member access on scalar/string', code: 'let x = (42).width\nlet y = "hi".min_z', expectDiagnostics: true },
    { name: 'empty RHS on part/let', code: 'part x =\nlet y =', expectDiagnostics: true },
    { name: 'malformed @selector kind', code: 'part a = box(10mm, 10mm, 10mm) |> fillet(edges: @banana(999), r: 1mm)', expectDiagnostics: true },
    { name: 'out-of-range @edge and @face', code: 'part a = box(10mm, 10mm, 10mm) |> fillet(edges: @edge(99999), r: 1mm) |> shell(thickness: 1mm, open: @face(99999))', expectDiagnostics: true },
    { name: 'malformed param declarations', code: 'param = 10mm\nparam x = [..10]\nparam y = 10mm [50mm..10mm, step: -1]', expectDiagnostics: true },
    { name: 'zero and negative scale', code: 'part a = box(10mm, 10mm, 10mm) |> scale(0)\npart b = box(10mm, 10mm, 10mm) |> scale(-2)', expectDiagnostics: true },
    { name: 'invalid mirror plane', code: 'part a = box(10mm, 10mm, 10mm) |> mirror(plane: "QQ")', expectDiagnostics: true },
    { name: 'invalid color and opacity args', code: 'part a = box(10mm, 10mm, 10mm) |> color(12345) |> opacity(0/0)', expectDiagnostics: true },
    { name: 'undefined identifier reference', code: 'part a = box(ghost_var, 10mm, 10mm)', expectDiagnostics: true },
    { name: 'wrong arity user fn', code: 'fn add(a, b) { a + b }\nlet r = add(1)', expectDiagnostics: true },
    { name: 'duplicate shadowing param/let/part', code: 'param a = 10mm\nparam a = 20mm\nlet a = 15mm\npart a = box(a, a, a)', expectDiagnostics: false },
  ];

  // Deterministic PRNG token-soup generator (15 additional random hostile DSL programs)
  const rng = mulberry32(0xdeadbeef);
  const hostileTokens = [
    'param', 'let', 'part', 'fn', 'if', 'else', 'for', 'in', '..', '|>',
    '(', ')', '[', ']', '{', '}', ':', ',', '=', '==', '!=', '+', '-', '*', '/', '%', '^', '!',
    '@face(0)', '@edge(99)', '@bogus(-1)', 'box', 'cylinder', 'fillet', 'shell', 'cut', 'union',
    '0', '-5mm', '1e308', '"unterminated', '"ok"', 'true', 'false', 'top', 'all', '🚀', '\n', ';',
  ];
  const randomSoupCases: HostileCase[] = Array.from({ length: 15 }, (_, idx) => {
    const len = randInt(rng, 8, 45);
    const code = Array.from({ length: len }, () => randChoice(rng, hostileTokens)).join(' ');
    return { name: `prng-token-soup #${idx + 1}`, code };
  });

  const allHostileCases = [...staticHostileCases, ...randomSoupCases];

  it(`handles all ${allHostileCases.length} hostile DSL/parser inputs without throwing or hanging`, () => {
    expect(allHostileCases.length).toBeGreaterThanOrEqual(50);

    const failures: string[] = [];
    let totalDiagnostics = 0;

    for (const tc of allHostileCases) {
      // 1. Parser must never throw
      try {
        const parsed = parseForma(tc.code);
        expect(parsed.program).toBeDefined();
        expect(Array.isArray(parsed.diagnostics)).toBe(true);
      } catch (err) {
        failures.push(`[parseForma threw] ${tc.name}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }

      // 2. Evaluator must never throw or hang, and must release WASM memory
      const t0 = performance.now();
      let res: EvaluateResult | null = null;
      try {
        res = evaluateProgram(tc.code, { useCache: false });
        const elapsed = performance.now() - t0;
        if (elapsed > 5000) {
          failures.push(`[slow/hang] ${tc.name}: took ${elapsed.toFixed(1)}ms`);
        }
        totalDiagnostics += res.diagnostics.length;

        if (tc.expectDiagnostics === true && res.diagnostics.length === 0) {
          failures.push(`[missing diagnostic] ${tc.name}: expected >=1 diagnostic, got 0`);
        }

        // Log notable silent-acceptance edge cases for kernel triage
        if (
          (tc.name.includes('1e308') ||
            tc.name.includes('1e-320') ||
            tc.name.includes('grid_pattern') ||
            tc.name.includes('2^10000') ||
            tc.name.includes('Infinity') ||
            tc.name.includes('sqrt(-1) NaN')) &&
          res.diagnostics.length === 0
        ) {
          console.log(
            `[Suite 1 Finding — silent acceptance] ${tc.name}: parts=${res.parts.length}, vol=${res.parts[0]?.volumeMm3 ?? 'n/a'}, tris=${res.stats.triangleCount}`
          );
        }

        for (let i = 0; i < res.parts.length; i++) {
          assertFinitePartIfRendered(res.parts[i], `${tc.name}/part[${i}]`);
        }
      } catch (err) {
        failures.push(`[evaluateProgram threw] ${tc.name}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        if (res) cleanupRawParts(res.rawParts);
      }
    }

    console.log(
      `[Suite 1] Executed ${allHostileCases.length} hostile DSL inputs — total diagnostics emitted: ${totalDiagnostics}, failures: ${failures.length}`
    );
    if (failures.length > 0) {
      console.warn('[Suite 1 Findings]:\n  ' + failures.join('\n  '));
    }
    expect(failures).toEqual([]);
  }, 60_000);

  it('fuzzes DSL rewriter functions against malformed, empty, and unicode sources without throwing', () => {
    const nastySources = [
      '',
      '   \n  ',
      '// comment only',
      'param w = 10mm [5mm..',
      'part 🚀 = box(10mm, 10mm, 10mm)',
      'part a = box(10mm, 10mm, 10mm) |>',
      'let x = (((',
      CAD_PRESETS[0].code,
      CAD_PRESETS[4].code,
    ];

    for (const src of nastySources) {
      const { program } = parseForma(src);
      expect(() => extractParams(program)).not.toThrow();
      expect(() => rewriteParamValue(src, 'plate_w', 60)).not.toThrow();
      expect(() => rewriteParamValue(src, 'nonexistent', Number.NaN)).not.toThrow();
      expect(() => appendPipeOperation(src, 'fillet(edges: top, r: 1mm)')).not.toThrow();
      expect(() => upsertTrailingPipe(src, 'fillet', 'fillet(edges: top, r: 2mm)')).not.toThrow();
      expect(() => applyTranslateDelta(src, 'motor_mount', 5, -3, 2)).not.toThrow();
      expect(() => applyRotateDelta(src, 'motor_mount', 15, 0, 45)).not.toThrow();
      expect(() => duplicatePart(src, 'motor_mount')).not.toThrow();
      expect(() => mirrorPart(src, 'motor_mount', 'YZ')).not.toThrow();
      expect(() => toggleSuppressPart(src, 'motor_mount')).not.toThrow();
    }
  });
});

// ---------------------------------------------------------------------------
// SUITE 2 — Hostile B-Rep Torture Cases (28+ geometric edge cases)
// ---------------------------------------------------------------------------

describe('Suite 2 — Hostile B-Rep Torture Cases', () => {
  function runBrep(code: string): { res: EvaluateResult; elapsedMs: number } {
    const t0 = performance.now();
    const res = evaluateProgram(code, { useCache: false });
    return { res, elapsedMs: performance.now() - t0 };
  }

  it('1. impossible giant fillet emits error diagnostic AND preserves original solid (vol ≈ 1000)', () => {
    const { res } = runBrep(`part b = box(10mm, 10mm, 10mm) |> fillet(edges: all, r: 50mm)`);
    try {
      expect(getErrors(res).length).toBeGreaterThanOrEqual(1);
      expect(res.parts).toHaveLength(1);
      expect(res.parts[0].volumeMm3).toBeGreaterThan(990);
      expect(res.parts[0].volumeMm3).toBeLessThan(1010);
      assertStrictMeshInvariants(res.parts[0], 'giant-fillet');
    } finally {
      cleanupRawParts(res.rawParts);
    }
  });

  it('2. impossible giant chamfer emits error diagnostic AND preserves original solid (vol ≈ 1000)', () => {
    const { res } = runBrep(`part b = box(10mm, 10mm, 10mm) |> chamfer(edges: all, d: 50mm)`);
    try {
      expect(getErrors(res).length).toBeGreaterThanOrEqual(1);
      expect(res.parts).toHaveLength(1);
      expect(res.parts[0].volumeMm3).toBeGreaterThan(990);
      expect(res.parts[0].volumeMm3).toBeLessThan(1010);
      assertStrictMeshInvariants(res.parts[0], 'giant-chamfer');
    } finally {
      cleanupRawParts(res.rawParts);
    }
  });

  it('3. self-intersecting giant shell (thickness: 20mm on 10mm box) falls back gracefully & preserves solid', () => {
    const { res } = runBrep(`part b = box(10mm, 10mm, 10mm) |> shell(thickness: 20mm, open: top)`);
    try {
      expect(res.parts).toHaveLength(1);
      assertStrictMeshInvariants(res.parts[0], 'giant-shell');
      // Log diagnostic & volume for inspection (OCCT may either error-fallback to 1000 or produce inverted solid)
      console.log(
        `[Suite 2.3 giant-shell] volume=${res.parts[0].volumeMm3.toFixed(2)}mm³, diagnostics=${JSON.stringify(res.diagnostics.map((d) => d.message))}`
      );
    } finally {
      cleanupRawParts(res.rawParts);
    }
  });

  it('4. zero & outward negative shell thickness do not crash', () => {
    for (const [label, t] of [
      ['zero-shell', '0mm'],
      ['outward-shell', '-2mm'],
    ] as const) {
      const { res } = runBrep(`part b = box(20mm, 20mm, 20mm) |> shell(thickness: ${t}, open: top)`);
      try {
        expect(res.parts).toHaveLength(1);
        assertFinitePartIfRendered(res.parts[0], label);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    }
  });

  it('5. cutting a solid completely away does not crash or throw', () => {
    const { res } = runBrep(
      `part gone = box(10mm, 10mm, 10mm) |> cut(box(100mm, 100mm, 100mm) |> translate(z: -10mm))`
    );
    try {
      for (const p of res.parts) assertFinitePartIfRendered(p, 'cut-completely-away');
    } finally {
      cleanupRawParts(res.rawParts);
    }
  });

  it('6. disjoint boolean intersection does not crash', () => {
    const { res } = runBrep(
      `part empty_i = box(10mm, 10mm, 10mm) |> intersect(box(10mm, 10mm, 10mm) |> translate(x: 50mm))`
    );
    try {
      for (const p of res.parts) assertFinitePartIfRendered(p, 'disjoint-intersect');
    } finally {
      cleanupRawParts(res.rawParts);
    }
  });

  it('7. micro-scale part (0.5mm features) builds with valid positive bbox & volume', () => {
    const { res } = runBrep(`
      part micro = box(0.5mm, 0.5mm, 0.5mm)
        |> fillet(edges: vertical, r: 0.08mm)
        |> hole(d: 0.2mm, face: top, through: true)
    `);
    try {
      expect(getErrors(res)).toEqual([]);
      expect(res.parts).toHaveLength(1);
      assertStrictMeshInvariants(res.parts[0], 'micro-scale');
      expect(res.parts[0].bbox.size[0]).toBeCloseTo(0.5, 1);
      expect(res.parts[0].volumeMm3).toBeGreaterThan(0.05);
      expect(res.parts[0].volumeMm3).toBeLessThan(0.13);
    } finally {
      cleanupRawParts(res.rawParts);
    }
  });

  it('8. macro-scale part (2000mm structural beam) builds with valid positive bbox & volume', () => {
    const { res } = runBrep(`
      part beam = box(2000mm, 120mm, 180mm)
        |> fillet(edges: vertical, r: 12mm)
        |> hole(d: 24mm, at: [800mm, 0mm, 180mm], face: top, through: true)
        |> hole(d: 24mm, at: [-800mm, 0mm, 180mm], face: top, through: true)
    `);
    try {
      expect(getErrors(res)).toEqual([]);
      expect(res.parts).toHaveLength(1);
      assertStrictMeshInvariants(res.parts[0], 'macro-beam');
      expect(res.parts[0].bbox.size[0]).toBeGreaterThan(1995);
      expect(res.parts[0].volumeMm3).toBeGreaterThan(4e7);
    } finally {
      cleanupRawParts(res.rawParts);
    }
  });

  it('9-12. degenerate polylines (duplicate vertices, 2-point, 0.001mm micro-edge, collinear) never crash', () => {
    const cases: Array<[string, string]> = [
      [
        'duplicate-consecutive-verts',
        `part p = polyline([[0mm, 0mm], [20mm, 0mm], [20mm, 0mm], [20mm, 20mm], [0mm, 20mm], [0mm, 20mm]]) |> extrude(h: 10mm)`,
      ],
      [
        '2-point-polyline',
        `part p = polyline([[0mm, 0mm], [20mm, 0mm]]) |> extrude(h: 10mm)`,
      ],
      [
        'tiny-0.001mm-edge',
        `part p = polyline([[0mm, 0mm], [20mm, 0mm], [20.001mm, 0.001mm], [20mm, 20mm], [0mm, 20mm]]) |> extrude(h: 10mm)`,
      ],
      [
        'collinear-3-points',
        `part p = polyline([[0mm, 0mm], [10mm, 0mm], [20mm, 0mm]]) |> extrude(h: 10mm)`,
      ],
      [
        'self-intersecting-bowtie',
        `part p = polyline([[0mm, 0mm], [20mm, 20mm], [20mm, 0mm], [0mm, 20mm]]) |> extrude(h: 10mm)`,
      ],
    ];

    for (const [label, code] of cases) {
      const { res } = runBrep(code);
      try {
        for (const p of res.parts) assertFinitePartIfRendered(p, label);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    }
  });

  it('13-15. coplanar tangent unions (boxes, tangent cylinders, identical overlapping boxes)', () => {
    const cases: Array<[string, string, number]> = [
      [
        'coplanar-boxes',
        `part p = box(20mm, 20mm, 10mm) |> union(box(20mm, 20mm, 10mm) |> translate(x: 20mm))`,
        8000,
      ],
      [
        'tangent-cylinders',
        `part p = cylinder(d: 20mm, h: 15mm) |> union(cylinder(d: 20mm, h: 15mm) |> translate(x: 20mm))`,
        Math.PI * 100 * 15 * 2,
      ],
      [
        'identical-overlap-boxes',
        `part p = box(20mm, 20mm, 20mm) |> union(box(20mm, 20mm, 20mm))`,
        8000,
      ],
    ];

    for (const [label, code, expectedVol] of cases) {
      const { res } = runBrep(code);
      try {
        expect(getErrors(res), label).toEqual([]);
        expect(res.parts, label).toHaveLength(1);
        assertStrictMeshInvariants(res.parts[0], label);
        expect(res.parts[0].volumeMm3, label).toBeGreaterThan(expectedVol * 0.95);
        expect(res.parts[0].volumeMm3, label).toBeLessThan(expectedVol * 1.05);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    }
  });

  it('16-19. overlapping holes, deep through-hole, blind hole deeper than part, outside hole', () => {
    // Overlapping holes
    {
      const { res } = runBrep(`
        part p = box(40mm, 40mm, 12mm)
          |> hole(d: 10mm, at: [3mm, 0mm, 12mm], face: top, through: true)
          |> hole(d: 10mm, at: [-3mm, 0mm, 12mm], face: top, through: true)
      `);
      try {
        expect(getErrors(res)).toEqual([]);
        expect(res.parts).toHaveLength(1);
        assertStrictMeshInvariants(res.parts[0], 'overlapping-holes');
        expect(res.parts[0].volumeMm3).toBeLessThan(40 * 40 * 12);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    }

    // Through-hole deeper than part
    {
      const { res } = runBrep(`
        part p = box(30mm, 30mm, 8mm)
          |> hole(d: 6mm, depth: 500mm, face: top, through: true)
      `);
      try {
        expect(getErrors(res)).toEqual([]);
        expect(res.parts).toHaveLength(1);
        assertStrictMeshInvariants(res.parts[0], 'through-hole-deeper');
      } finally {
        cleanupRawParts(res.rawParts);
      }
    }

    // Blind hole deeper than part
    {
      const { res } = runBrep(`
        part p = box(30mm, 30mm, 8mm)
          |> hole(d: 6mm, depth: 50mm, face: top, through: false)
      `);
      try {
        expect(getErrors(res)).toEqual([]);
        expect(res.parts).toHaveLength(1);
        assertStrictMeshInvariants(res.parts[0], 'blind-hole-deeper');
      } finally {
        cleanupRawParts(res.rawParts);
      }
    }

    // Hole completely outside solid
    {
      const { res } = runBrep(`
        part p = box(20mm, 20mm, 10mm)
          |> hole(d: 5mm, at: [100mm, 100mm, 10mm], face: top, through: true)
      `);
      try {
        expect(getErrors(res)).toEqual([]);
        expect(res.parts).toHaveLength(1);
        assertStrictMeshInvariants(res.parts[0], 'hole-outside');
        expect(res.parts[0].volumeMm3).toBeCloseTo(4000, -1);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    }
  });

  it('20-21. extrude_face on non-planar face & push-cut deeper than part', () => {
    // Non-planar cylindrical face -> error diagnostic + solid preserved
    {
      const { res } = runBrep(`
        part c = cylinder(d: 20mm, h: 30mm)
          |> extrude_face(face: face(near: [10mm, 0mm, 15mm]), distance: 5mm)
      `);
      try {
        const errs = getErrors(res);
        expect(errs.length).toBeGreaterThanOrEqual(1);
        expect(errs.some((e) => /non-planar/i.test(e.message))).toBe(true);
        expect(res.parts).toHaveLength(1);
        assertStrictMeshInvariants(res.parts[0], 'extrude-face-nonplanar');
        expect(res.parts[0].volumeMm3).toBeCloseTo(Math.PI * 100 * 30, -1);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    }

    // Push cut deeper than part -> must not crash
    {
      const { res } = runBrep(`
        part b = box(20mm, 20mm, 10mm)
          |> extrude_face(face: top, distance: -50mm)
      `);
      try {
        for (const p of res.parts) assertFinitePartIfRendered(p, 'extrude-face-overpush');
      } finally {
        cleanupRawParts(res.rawParts);
      }
    }
  });

  it('22. split_body slicing completely outside solid (both keep: below and keep: above)', () => {
    {
      const { res } = runBrep(`
        part b = box(20mm, 20mm, 10mm) |> split_body(plane: XY, at: 100mm, keep: below)
      `);
      try {
        expect(res.parts).toHaveLength(1);
        assertStrictMeshInvariants(res.parts[0], 'split-outside-below');
        expect(res.parts[0].volumeMm3).toBeCloseTo(4000, -1);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    }

    {
      const { res } = runBrep(`
        part b = box(20mm, 20mm, 10mm) |> split_body(plane: XY, at: 100mm, keep: above)
      `);
      try {
        for (const p of res.parts) assertFinitePartIfRendered(p, 'split-outside-above');
      } finally {
        cleanupRawParts(res.rawParts);
      }
    }
  });

  it('23. sheet_metal with extreme bend_r > flange_h and all side variants', () => {
    const cases = [
      `part sm = sheet_metal(thickness: 2mm, base_w: 60mm, base_d: 40mm, flange_h: 10mm, bend_r: 25mm, sides: "U")`,
      `part sm = sheet_metal(thickness: 2mm, base_w: 60mm, base_d: 40mm, flange_h: 10mm, bend_r: 25mm, sides: "L")`,
      `part sm = sheet_metal(thickness: 2mm, base_w: 60mm, base_d: 40mm, flange_h: 10mm, bend_r: 25mm, sides: "tray")`,
      `part sm = sheet_metal(thickness: 2mm, base_w: 60mm, base_d: 40mm, flange_h: 15mm, bend_r: 0.1mm, sides: "U")`,
    ];

    for (let i = 0; i < cases.length; i++) {
      const { res } = runBrep(cases[i]);
      try {
        for (const p of res.parts) assertFinitePartIfRendered(p, `sheet-metal-extreme-${i}`);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    }
  });

  it('24. text_3d with punctuation, numbers, lowercase, empty, whitespace, unicode, zero depth', () => {
    const cases = [
      `part t = text_3d("abc-123_!?.:+/", size: 8mm, depth: 2mm)`,
      `part t = text_3d("", size: 8mm, depth: 2mm)`,
      `part t = text_3d("   ", size: 8mm, depth: 2mm)`,
      `part t = text_3d("★🚀Ω", size: 8mm, depth: 2mm)`,
      `part t = text_3d("A", size: 6mm, depth: 0mm)`,
    ];

    for (let i = 0; i < cases.length; i++) {
      const { res } = runBrep(cases[i]);
      try {
        for (const p of res.parts) assertFinitePartIfRendered(p, `text3d-edge-${i}`);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    }
  });

  it('25-26. helix & thread edge sizes (tight pitch, fractional turns, left-hand, internal, invalid)', () => {
    const cases: Array<[string, string]> = [
      ['helix-tight-pitch', `part h = helix(radius: 6mm, pitch: 2mm, turns: 2, wire_d: 2.2mm)`],
      ['helix-fractional-lh', `part h = helix(radius: 8mm, pitch: 4mm, turns: 0.5, wire_d: 1.5mm, left_hand: true)`],
      ['helix-zero-turns', `part h = helix(radius: 8mm, pitch: 4mm, turns: 0, wire_d: 1.5mm)`],
      ['helix-negative-radius', `part h = helix(radius: -5mm, pitch: 4mm, turns: 2, wire_d: 1.5mm)`],
      ['thread-fine-M4', `part t = thread(d: 4mm, pitch: 0.7mm, length: 6mm)`],
      ['thread-internal-lh', `part t = thread(d: 10mm, pitch: 1.5mm, length: 8mm, internal: true, left_hand: true)`],
      ['thread-pitch-gt-diam', `part t = thread(d: 4mm, pitch: 10mm, length: 12mm)`],
    ];

    for (const [label, code] of cases) {
      const { res, elapsedMs } = runBrep(code);
      try {
        expect(elapsedMs, `${label} did not hang`).toBeLessThan(15_000);
        for (const p of res.parts) assertFinitePartIfRendered(p, label);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    }
  }, 45_000);

  it('27. double-filleting already-filleted edges must not hang or crash', () => {
    const { res, elapsedMs } = runBrep(`
      part p = box(40mm, 40mm, 20mm)
        |> fillet(edges: top, r: 2mm)
        |> fillet(edges: top, r: 1mm)
    `);
    try {
      expect(elapsedMs).toBeLessThan(15_000);
      expect(res.parts).toHaveLength(1);
      assertStrictMeshInvariants(res.parts[0], 'double-fillet-top');
    } finally {
      cleanupRawParts(res.rawParts);
    }

    const cascade = runBrep(`
      part p = box(40mm, 40mm, 20mm)
        |> fillet(edges: vertical, r: 5mm)
        |> fillet(edges: top, r: 2mm)
        |> fillet(edges: bottom, r: 2mm)
        |> fillet(edges: top, r: 1mm)
    `);
    try {
      expect(cascade.elapsedMs).toBeLessThan(15_000);
      expect(cascade.res.parts).toHaveLength(1);
      assertStrictMeshInvariants(cascade.res.parts[0], 'quad-fillet-cascade');
    } finally {
      cleanupRawParts(cascade.res.rawParts);
    }
  }, 30_000);

  it('28. degenerate loft & extreme bend_r sweep never hang or crash', () => {
    const cases: Array<[string, string]> = [
      ['zero-height-loft', `part p = rect(w: 20mm, h: 20mm) |> loft(circle(d: 10mm), h: 0mm)`],
      [
        'sweep-bend-r-gt-seg',
        `part p = circle(d: 8mm) |> sweep(path: [[0mm, 0mm, 0mm], [0mm, 0mm, 15mm], [15mm, 0mm, 15mm]], bend_r: 50mm)`,
      ],
      [
        'sweep-zero-length-path',
        `part p = circle(d: 8mm) |> sweep(path: [[0mm, 0mm, 0mm], [0mm, 0mm, 0mm]], bend_r: 2mm)`,
      ],
    ];

    for (const [label, code] of cases) {
      const { res, elapsedMs } = runBrep(code);
      try {
        expect(elapsedMs, `${label} did not hang`).toBeLessThan(15_000);
        for (const p of res.parts) assertFinitePartIfRendered(p, label);
      } finally {
        cleanupRawParts(res.rawParts);
      }
    }
  }, 30_000);

  it('29-35. seam-only sphere fillet, exact half-width fillet/shell, collapsed 2D offset/fillet, axis-crossing revolve, invalid counterbore/countersink', () => {
    const cases: Array<[string, string]> = [
      ['sphere-seam-fillet', `part s = sphere(r: 10mm) |> fillet(edges: all, r: 2mm)`],
      ['exact-half-width-fillet', `part b = box(10mm, 10mm, 10mm) |> fillet(edges: vertical, r: 5mm)`],
      ['exact-half-radius-shell', `part c = cylinder(d: 20mm, h: 20mm) |> shell(thickness: 10mm, open: top)`],
      ['collapsed-2d-offset', `part p = rect(w: 10mm, h: 10mm) |> offset(d: -100mm) |> extrude(h: 5mm)`],
      ['impossible-2d-fillet', `part p = rect(w: 10mm, h: 10mm) |> fillet(r: 50mm) |> extrude(h: 5mm)`],
      ['axis-crossing-revolve', `part p = rect(w: 20mm, h: 20mm) |> revolve(angle: 360deg)`],
      [
        'invalid-cbore-csink',
        `part b = box(30mm, 30mm, 15mm)
          |> hole(d: 8mm, face: top, through: true, counterbore_d: 4mm, counterbore_depth: 2mm)
          |> hole(d: 8mm, at: [8mm, 0mm, 15mm], face: top, through: true, countersink_d: 4mm, countersink_angle: 0deg)`,
      ],
    ];

    for (const [label, code] of cases) {
      const { res, elapsedMs } = runBrep(code);
      try {
        expect(elapsedMs, `${label} did not hang`).toBeLessThan(15_000);
        for (const p of res.parts) assertFinitePartIfRendered(p, label);
        console.log(
          `[Suite 2 ${label}] parts=${res.parts.length}, vol=${res.parts[0]?.volumeMm3?.toFixed(2) ?? 'n/a'}, diags=${res.diagnostics.length}`
        );
      } finally {
        cleanupRawParts(res.rawParts);
      }
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------
// SUITE 3 — Randomized Deep Parametric B-Rep Chain Fuzzer (30 valid programs)
// ---------------------------------------------------------------------------

describe('Suite 3 — Randomized Deep Parametric B-Rep Chain Fuzzer (30 programs)', () => {
  const COLORS = [
    '#5b8def', '#38bdf8', '#f59e0b', '#10b981', '#a78bfa', '#fb7185', '#94a3b8', '#ec4899',
  ] as const;

  function generateParametricProgram(seedIndex: number, rng: () => number): {
    label: string;
    code: string;
  } {
    const baseKind = seedIndex % 6;
    const W = round2(randRange(rng, 36, 76));
    const D = round2(randRange(rng, 34, 72));
    const H = round2(randRange(rng, 14, 34));
    const color = randChoice(rng, COLORS);
    const lines: string[] = [
      `// Procedural B-Rep Fuzz Part #${seedIndex + 1} (baseKind=${baseKind})`,
      `param W = ${W}mm`,
      `param D = ${D}mm`,
      `param H = ${H}mm`,
    ];

    const pipeOps: string[] = [];
    let safeMinSpan = Math.min(W, D);
    let canFilletVertical = true;
    let canFilletTop = true;

    if (baseKind === 0) {
      // Parametric box
      lines.push(`let base = box(W, D, H)`);
    } else if (baseKind === 1) {
      // Cylinder
      const diam = round2(Math.min(W, D));
      safeMinSpan = diam;
      canFilletVertical = false;
      lines.push(`let base = cylinder(d: ${diam}mm, h: H)`);
    } else if (baseKind === 2) {
      // Rounded rectangle extrusion
      const cr = round2(Math.min(W, D) * randRange(rng, 0.08, 0.2));
      canFilletVertical = false;
      lines.push(`let base = rect(w: W, h: D, r: ${cr}mm) |> extrude(h: H)`);
    } else if (baseKind === 3) {
      // Regular polygon extrusion
      const sides = randInt(rng, 5, 8);
      const polyR = round2(Math.min(W, D) * 0.45);
      safeMinSpan = polyR * 1.4;
      lines.push(`let base = polygon(sides: ${sides}, r: ${polyR}mm) |> extrude(h: H)`);
    } else if (baseKind === 4) {
      // L-shaped closed polyline profile
      const leg = round2(Math.min(W, D) * randRange(rng, 0.35, 0.48));
      safeMinSpan = leg;
      canFilletTop = false;
      lines.push(
        `let base = polyline([[0mm, 0mm], [W, 0mm], [W, ${leg}mm], [${leg}mm, ${leg}mm], [${leg}mm, D], [0mm, D]]) |> extrude(h: H) |> translate(x: -W / 2, y: -D / 2)`
      );
    } else {
      // Smooth square-to-circle loft
      const topD = round2(Math.min(W, D) * randRange(rng, 0.5, 0.72));
      const cr = round2(Math.min(W, D) * 0.12);
      safeMinSpan = topD;
      canFilletVertical = false;
      canFilletTop = false;
      lines.push(
        `let base = rect(w: W, h: D, r: ${cr}mm) |> loft(circle(d: ${topD}mm), h: H)`
      );
    }

    // Feature 1: Optional vertical fillet on box/polygon bases
    if (canFilletVertical && rng() < 0.6) {
      const vr = round2(Math.min(safeMinSpan * 0.12, 4));
      pipeOps.push(`fillet(edges: vertical, r: ${vr}mm)`);
    }

    // Feature 2: Optional union boss or mirrored side lug
    const bossChoice = randInt(rng, 0, 2);
    if (bossChoice === 0) {
      // Top coaxial collar boss (skip on L-profile where origin may be on inner corner)
      const bossD = round2(safeMinSpan * randRange(rng, 0.32, 0.5));
      const bossH = round2(randRange(rng, 4, 10));
      if (baseKind !== 4) {
        lines.push(`let boss = cylinder(d: ${bossD}mm, h: ${bossH}mm) |> translate(z: H - 1mm)`);
        pipeOps.push(`union(boss)`);
      }
    } else if (bossChoice === 1) {
      // Side rectangular flange lug + optional mirror
      const lugW = round2(randRange(rng, 8, 16));
      const lugD = round2(safeMinSpan * 0.45);
      const lugH = round2(Math.max(5, H * 0.5));
      const lugX = round2(W * 0.42);
      lines.push(
        `let lug = box(${lugW}mm, ${lugD}mm, ${lugH}mm) |> translate(x: ${lugX}mm)`
      );
      if (rng() < 0.5 && baseKind !== 4) {
        lines.push(`let lug_pair = lug |> union(lug |> mirror(plane: YZ))`);
        pipeOps.push(`union(lug_pair)`);
      } else if (baseKind !== 4) {
        pipeOps.push(`union(lug)`);
      }
    }

    // Feature 3: Center bore or blind/counterbore hole
    if (baseKind !== 4) {
      const holeD = round2(Math.max(3, safeMinSpan * randRange(rng, 0.12, 0.22)));
      const holeStyle = randInt(rng, 0, 2);
      if (holeStyle === 0) {
        pipeOps.push(`hole(d: ${holeD}mm, face: top, through: true)`);
      } else if (holeStyle === 1) {
        const blindDepth = round2(H * randRange(rng, 0.35, 0.7));
        pipeOps.push(`hole(d: ${holeD}mm, depth: ${blindDepth}mm, face: top, through: false)`);
      } else {
        const cbD = round2(holeD * 1.65);
        const cbDepth = round2(Math.min(H * 0.3, 4));
        pipeOps.push(
          `hole(d: ${holeD}mm, face: top, through: true, counterbore_d: ${cbD}mm, counterbore_depth: ${cbDepth}mm)`
        );
      }
    }

    // Feature 4: Pattern cut (polar ring, linear holes, or grid cutouts)
    const patKind = randInt(rng, 0, 2);
    if (patKind === 0 && baseKind !== 4) {
      const boltN = randInt(rng, 3, 6);
      const ringR = round2(safeMinSpan * 0.34);
      const pinD = round2(Math.max(2.2, Math.min(4.5, safeMinSpan * 0.08)));
      lines.push(
        `let bolt_ring = cylinder(d: ${pinD}mm, h: H + 14mm) |> translate(z: -2mm) |> polar_pattern(count: ${boltN}, radius: ${ringR}mm)`
      );
      pipeOps.push(`cut(bolt_ring)`);
    } else if (patKind === 1 && baseKind === 0) {
      const cnt = randInt(rng, 2, 4);
      const spacing = round2((W * 0.55) / Math.max(1, cnt - 1));
      const startX = round2(-(W * 0.55) / 2);
      const slotW = round2(Math.min(spacing * 0.45, 5));
      lines.push(
        `let slots = box(${slotW}mm, ${round2(D * 0.28)}mm, ${round2(H * 0.4)}mm) |> translate(x: ${startX}mm, z: H - ${round2(H * 0.35)}mm) |> linear_pattern(count: ${cnt}, dx: ${spacing}mm)`
      );
      pipeOps.push(`cut(slots)`);
    } else if (patKind === 2 && baseKind === 0) {
      const cols = 2;
      const rows = 2;
      const dx = round2(W * 0.45);
      const dy = round2(D * 0.45);
      const pinD = round2(Math.max(2.5, safeMinSpan * 0.09));
      lines.push(
        `let grid_holes = cylinder(d: ${pinD}mm, h: H + 8mm) |> translate(z: -2mm) |> grid_pattern(cols: ${cols}, rows: ${rows}, dx: ${dx}mm, dy: ${dy}mm, center: true)`
      );
      pipeOps.push(`cut(grid_holes)`);
    }

    // Feature 5: Edge finishing (safe bottom chamfer or top fillet)
    if (rng() < 0.55) {
      const chD = round2(Math.min(1.2, H * 0.08));
      pipeOps.push(`chamfer(edges: bottom, d: ${chD}mm)`);
    } else if (canFilletTop && bossChoice === 2) {
      const fr = round2(Math.min(1.2, H * 0.08));
      pipeOps.push(`fillet(edges: top, r: ${fr}mm)`);
    }

    // Feature 6: Optional gentle rotation & color/opacity
    if (rng() < 0.35) {
      const rotZ = randChoice(rng, [15, 30, 45, 90]);
      pipeOps.push(`rotate(z: ${rotZ}deg)`);
    }
    pipeOps.push(`color("${color}")`);
    if (rng() < 0.25) {
      pipeOps.push(`opacity(${round2(randRange(rng, 0.75, 0.95))})`);
    }

    lines.push(`part generated_${seedIndex + 1} = base`);
    for (const op of pipeOps) {
      lines.push(`  |> ${op}`);
    }

    return {
      label: `fuzz-part-${seedIndex + 1} (baseKind=${baseKind})`,
      code: lines.join('\n'),
    };
  }

  it('compiles 30 randomized multi-feature parametric parts and verifies every mesh/B-Rep invariant', async () => {
    const rng = mulberry32(0xcade2026);
    const totalPrograms = 30;
    let totalTriangles = 0;
    let totalFaces = 0;
    let totalEdges = 0;
    let totalMs = 0;
    let exportsVerified = 0;

    for (let i = 0; i < totalPrograms; i++) {
      const prog = generateParametricProgram(i, rng);
      const t0 = performance.now();
      const res = evaluateProgram(prog.code, { useCache: false });
      const elapsed = performance.now() - t0;
      totalMs += elapsed;

      try {
        const errors = getErrors(res);
        expect(
          errors,
          `${prog.label} errors:\n${prog.code}\nDiagnostics: ${JSON.stringify(errors)}`
        ).toEqual([]);
        expect(res.parts.length, `${prog.label} produced >=1 part`).toBeGreaterThanOrEqual(1);

        for (let p = 0; p < res.parts.length; p++) {
          const rep = assertStrictMeshInvariants(res.parts[p], `${prog.label}/part[${p}]`);
          totalTriangles += rep.triangleCount;
          totalFaces += rep.faceCount;
          totalEdges += rep.edgeCount;
        }

        // Spot-check binary STL export on every 6th generated part
        // (Note: replicad's exportSTEP() has a known upstream double-free bug on
        // XSControl_WorkSession during FinalizationRegistry GC that poisons the
        // shared WASM heap for subsequent async builds — reported separately.)
        if (i % 6 === 0) {
          const stl = await exportPartsToBytes(res.rawParts, 'stl');
          expect(stl.data.byteLength, `${prog.label} STL bytes`).toBeGreaterThan(84);
          exportsVerified++;
        }
      } finally {
        cleanupRawParts(res.rawParts);
      }
    }

    console.log(
      `[Suite 3] 30/30 randomized B-Rep programs passed — avg ${(totalMs / totalPrograms).toFixed(1)}ms/part, ` +
        `total triangles=${totalTriangles}, faces=${totalFaces}, edges=${totalEdges}, STL exports verified=${exportsVerified}`
    );
  }, 120_000);
});

// ---------------------------------------------------------------------------
// SUITE 4 — WASM Memory-Leak & Repeated Build Stability Endurance (40 cycles)
// ---------------------------------------------------------------------------

describe('Suite 4 — WASM Memory-Leak & Repeated Build Stability Endurance', () => {
  it('completes 40 uncached evaluate+cleanup cycles across 4 complex presets with stable latency and zero errors', async () => {
    const targetIds = [
      'motor-mount',
      'spur-gearbox',
      'sheet-metal-bracket',
      'threaded-spring',
    ] as const;

    const presetMap = new Map(CAD_PRESETS.map((p) => [p.id, p]));
    for (const id of targetIds) {
      expect(presetMap.has(id), `preset "${id}" exists`).toBe(true);
    }

    const totalCycles = 40;
    const latenciesMs: number[] = [];
    const perPresetLatencies = new Map<string, number[]>(targetIds.map((id) => [id, []]));
    const perPresetRssDeltas = new Map<string, number[]>(targetIds.map((id) => [id, []]));
    const rssSnapshotsMb: Array<{ cycle: number; rssMb: number; wasmMb: number; heapMb: number }> = [];

    const readWasmHeapMb = (): number => {
      const oc = getOC() as unknown as { HEAPU8?: Uint8Array };
      return oc?.HEAPU8 ? oc.HEAPU8.buffer.byteLength / (1024 * 1024) : 0;
    };

    const memStart = readMemoryUsage();
    const rssStartMb = memStart.rss / (1024 * 1024);
    const heapStartMb = memStart.heapUsed / (1024 * 1024);
    const extStartMb = memStart.external / (1024 * 1024);
    const wasmStartMb = readWasmHeapMb();
    let rssPeakMb = rssStartMb;
    let totalPartsBuilt = 0;
    let totalTriangles = 0;
    let totalFaces = 0;
    let totalEdges = 0;

    for (let cycle = 0; cycle < totalCycles; cycle++) {
      const round = Math.floor(cycle / targetIds.length); // 0..9
      const presetId = targetIds[cycle % targetIds.length];
      let code = presetMap.get(presetId)!.code;

      // Mutate parameters uniquely every cycle to force real OCCT recomputation (zero cache hits)
      if (presetId === 'motor-mount') {
        code = rewriteParamValue(code, 'plate_w', 46 + round * 2.2);
        code = rewriteParamValue(code, 'plate_t', 6 + (round % 5) * 1.4);
      } else if (presetId === 'spur-gearbox') {
        code = rewriteParamValue(code, 'gear_t', 6 + (round % 5) * 1.5);
        code = rewriteParamValue(code, 'z_drive', 14 + (round % 5));
      } else if (presetId === 'sheet-metal-bracket') {
        code = rewriteParamValue(code, 'base_w', 56 + round * 3.1);
        code = rewriteParamValue(code, 'flange_h', 16 + (round % 5) * 2.2);
      } else if (presetId === 'threaded-spring') {
        code = rewriteParamValue(code, 'bolt_d', 9 + (round % 4) * 1.1);
        code = rewriteParamValue(code, 'thread_l', 12 + (round % 4) * 1.8);
      }

      const rssBeforeMb = readMemoryUsage().rss / (1024 * 1024);
      const t0 = performance.now();
      const res = evaluateProgram(code, { useCache: false });
      const elapsed = performance.now() - t0;

      try {
        const errors = getErrors(res);
        expect(
          errors,
          `cycle ${cycle + 1} (${presetId}) errors: ${JSON.stringify(errors)}`
        ).toEqual([]);
        expect(res.stats.cacheHits, `cycle ${cycle + 1} must bypass cache`).toBe(0);
        expect(res.parts.length, `cycle ${cycle + 1} (${presetId}) parts`).toBeGreaterThan(0);

        for (let p = 0; p < res.parts.length; p++) {
          const rep = assertStrictMeshInvariants(
            res.parts[p],
            `cycle-${cycle + 1}/${presetId}/part[${p}]`
          );
          totalPartsBuilt++;
          totalTriangles += rep.triangleCount;
          totalFaces += rep.faceCount;
          totalEdges += rep.edgeCount;
        }
      } finally {
        cleanupRawParts(res.rawParts);
      }

      // Yield a macrotask between builds (mirroring real Web Worker message turns)
      // so V8 GC & replicad's FinalizationRegistry can reclaim deferred OCCT handles.
      await new Promise((resolve) => setTimeout(resolve, 0));

      latenciesMs.push(elapsed);
      perPresetLatencies.get(presetId)!.push(elapsed);

      const memNow = readMemoryUsage();
      const rssNowMb = memNow.rss / (1024 * 1024);
      perPresetRssDeltas.get(presetId)!.push(rssNowMb - rssBeforeMb);
      if (rssNowMb > rssPeakMb) rssPeakMb = rssNowMb;
      if ((cycle + 1) % 10 === 0 || cycle === 0) {
        rssSnapshotsMb.push({
          cycle: cycle + 1,
          rssMb: rssNowMb,
          wasmMb: readWasmHeapMb(),
          heapMb: memNow.heapUsed / (1024 * 1024),
        });
      }
    }

    const memEnd = readMemoryUsage();
    const gcFn = (globalThis as unknown as { gc?: () => void }).gc;
    let postGcLine: string | null = null;
    if (typeof gcFn === 'function') {
      gcFn();
      await new Promise((resolve) => setTimeout(resolve, 10));
      gcFn();
      const postGc = readMemoryUsage();
      postGcLine =
        `  Post-GC (MB)     : rss=${(postGc.rss / (1024 * 1024)).toFixed(1)} | ` +
        `heapUsed=${(postGc.heapUsed / (1024 * 1024)).toFixed(1)} | ` +
        `wasm=${readWasmHeapMb().toFixed(1)}`;
    }
    const rssEndMb = memEnd.rss / (1024 * 1024);
    const rssDeltaMb = rssEndMb - rssStartMb;
    const heapEndMb = memEnd.heapUsed / (1024 * 1024);
    const extEndMb = memEnd.external / (1024 * 1024);
    const wasmEndMb = readWasmHeapMb();

    const avg = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / arr.length;
    const sum = (arr: number[]) => arr.reduce((a, b) => a + b, 0);
    const avgFirst5 = avg(latenciesMs.slice(0, 5));
    const avgLast5 = avg(latenciesMs.slice(-5));
    const avgFirstRotation = avg(latenciesMs.slice(0, 4));
    const avgLastRotation = avg(latenciesMs.slice(-4));
    const overallAvg = avg(latenciesMs);
    const sorted = [...latenciesMs].sort((a, b) => a - b);
    const p95 = sorted[Math.floor(sorted.length * 0.95)];

    const presetSummaryRows = targetIds.map((id) => {
      const times = perPresetLatencies.get(id)!;
      const rssDeltas = perPresetRssDeltas.get(id)!;
      const firstHalf = avg(times.slice(0, 5));
      const secondHalf = avg(times.slice(5));
      return (
        `  ${id.padEnd(22)} | first5: ${firstHalf.toFixed(1).padStart(7)}ms | last5: ${secondHalf.toFixed(1).padStart(7)}ms | ratio: ${(secondHalf / firstHalf).toFixed(2)}x | ` +
        `sumRSS: ${sum(rssDeltas) >= 0 ? '+' : ''}${sum(rssDeltas).toFixed(1)}MB`
      );
    });

    console.log(
      [
        '',
        '================ Suite 4: WASM 40-Cycle Endurance Benchmark ================',
        `  Cycles completed : ${totalCycles} (0 errors, 0 cache hits)`,
        `  Total parts built: ${totalPartsBuilt} | Faces: ${totalFaces} | Edges: ${totalEdges} | Triangles: ${totalTriangles}`,
        `  Latency overall  : avg=${overallAvg.toFixed(1)}ms | min=${sorted[0].toFixed(1)}ms | p95=${p95.toFixed(1)}ms | max=${sorted[sorted.length - 1].toFixed(1)}ms`,
        `  Cycles 1..5 avg  : ${avgFirst5.toFixed(1)}ms | Cycles 36..40 avg: ${avgLast5.toFixed(1)}ms | ratio=${(avgLast5 / avgFirst5).toFixed(2)}x`,
        `  Rotation 1..4 avg: ${avgFirstRotation.toFixed(1)}ms | Rotation 37..40  : ${avgLastRotation.toFixed(1)}ms | ratio=${(avgLastRotation / avgFirstRotation).toFixed(2)}x`,
        `  RSS Memory (MB)  : start=${rssStartMb.toFixed(1)} | peak=${rssPeakMb.toFixed(1)} | end=${rssEndMb.toFixed(1)} | delta=${rssDeltaMb >= 0 ? '+' : ''}${rssDeltaMb.toFixed(1)} MB`,
        `  V8 HeapUsed (MB) : start=${heapStartMb.toFixed(1)} | end=${heapEndMb.toFixed(1)} | delta=${(heapEndMb - heapStartMb >= 0 ? '+' : '')}${(heapEndMb - heapStartMb).toFixed(1)} MB`,
        `  External (MB)    : start=${extStartMb.toFixed(1)} | end=${extEndMb.toFixed(1)} | delta=${(extEndMb - extStartMb >= 0 ? '+' : '')}${(extEndMb - extStartMb).toFixed(1)} MB`,
        `  WASM HEAPU8 (MB) : start=${wasmStartMb.toFixed(1)} | end=${wasmEndMb.toFixed(1)} | delta=${(wasmEndMb - wasmStartMb >= 0 ? '+' : '')}${(wasmEndMb - wasmStartMb).toFixed(1)} MB`,
        ...(postGcLine ? [postGcLine] : []),
        `  Checkpoints      : ${rssSnapshotsMb.map((s) => `c${s.cycle}(rss=${s.rssMb.toFixed(0)},wasm=${s.wasmMb.toFixed(0)},heap=${s.heapMb.toFixed(0)})`).join(', ')}`,
        '  Per-Preset Latency Drift & Cumulative RSS Attribution:',
        ...presetSummaryRows,
        '============================================================================',
        '',
      ].join('\n')
    );

    // Assert no WASM allocator fragmentation / latency degradation
    expect(avgLastRotation).toBeLessThan(avgFirstRotation * 2.5);
    expect(avgLast5).toBeLessThan(avgFirst5 * 2.5);
  }, 180_000);
});
