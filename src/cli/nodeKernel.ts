import { setOC } from 'replicad';
import type { OpenCascadeInstance } from 'replicad-opencascadejs';
import opencascade from 'replicad-opencascadejs/src/replicad_single.js';
import { summarizeParts, type PartSummary, type SemanticFaceSummary } from '../ai/promptBuilder';
import {
  evaluateHardwareAssertions,
  type HardwareAssertionReport,
} from '../analysis/assertions';
import {
  MATERIALS,
  analyzeDfm,
  type DfmReport,
  type MaterialId,
} from '../analysis/dfm';
import {
  analyzeAssemblyClearance,
  type AssemblyClearanceReport,
} from '../analysis/interference';
import { analyzeStructuralStress } from '../analysis/stress';
import type { Diagnostic, Expr, Statement } from '../dsl/ast';
import { parseForma } from '../dsl/parser';
import {
  exportPartsToDXF,
  exportPartsToSVG,
  type ProjectionView,
} from '../export/export2d';
import { exportPartsTo3MF } from '../export/export3mf';
import { evaluateProgram, exportPartsToBytes } from '../kernel/evaluator';
import type { BuildStats } from '../kernel/types';

// ---------------------------------------------------------------------------
// Minimal Typed Node.js Runtime Helpers (zero @types/node requirement)
// ---------------------------------------------------------------------------

export interface NodeFs {
  existsSync(path: string): boolean;
  readFileSync(path: string): Uint8Array;
  readFileSync(path: string, encoding: 'utf8' | 'utf-8'): string;
  writeFileSync(path: string, data: Uint8Array | string): void;
  mkdirSync(path: string, options?: { recursive?: boolean }): void;
  realpathSync(path: string): string;
  mkdtempSync(prefix: string): string;
  rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  statSync(path: string): { size: number; isFile(): boolean };
}

export interface NodePath {
  resolve(...paths: string[]): string;
  join(...paths: string[]): string;
  relative(from: string, to: string): string;
  dirname(p: string): string;
  basename(p: string, suffix?: string): string;
  extname(p: string): string;
  isAbsolute(p: string): boolean;
}

export interface NodeUrl {
  fileURLToPath(url: string | URL): string;
  pathToFileURL(path: string): URL;
}

export interface NodeRequire {
  resolve(id: string): string;
}

export interface NodeModule {
  createRequire(filename: string | URL): NodeRequire;
}

export interface NodeOs {
  tmpdir(): string;
}

export interface NodeReadableStream {
  setEncoding?(encoding: string): void;
  on?(event: string, listener: (...args: unknown[]) => void): void;
}

export interface NodeWritableStream {
  write(chunk: string | Uint8Array): boolean;
}

export interface NodeReadlineInterface {
  on(event: 'line', listener: (line: string) => void): this;
  on(event: 'close', listener: () => void): this;
  close(): void;
}

export interface NodeReadline {
  createInterface(options: {
    input: NodeReadableStream;
    crlfDelay?: number;
    terminal?: boolean;
  }): NodeReadlineInterface;
}

export interface NodeProcess {
  argv: string[];
  env: Record<string, string | undefined>;
  exitCode?: number;
  cwd(): string;
  stdin: NodeReadableStream;
  stdout: NodeWritableStream;
  stderr: NodeWritableStream;
}

let cachedFs: NodeFs | null = null;
let cachedPath: NodePath | null = null;
let cachedUrl: NodeUrl | null = null;
let cachedModule: NodeModule | null = null;
let cachedOs: NodeOs | null = null;
let cachedReadline: NodeReadline | null = null;

export function getNodeProcess(): NodeProcess {
  const proc = (globalThis as unknown as { process?: NodeProcess }).process;
  if (!proc) {
    throw new Error('Forma CLI/MCP requires a Node.js runtime environment.');
  }
  return proc;
}

export async function getNodeFs(): Promise<NodeFs> {
  if (!cachedFs) {
    const spec = 'node:fs';
    cachedFs = (await import(/* @vite-ignore */ spec)) as NodeFs;
  }
  return cachedFs;
}

export async function getNodePath(): Promise<NodePath> {
  if (!cachedPath) {
    const spec = 'node:path';
    cachedPath = (await import(/* @vite-ignore */ spec)) as NodePath;
  }
  return cachedPath;
}

export async function getNodeUrl(): Promise<NodeUrl> {
  if (!cachedUrl) {
    const spec = 'node:url';
    cachedUrl = (await import(/* @vite-ignore */ spec)) as NodeUrl;
  }
  return cachedUrl;
}

export async function getNodeModule(): Promise<NodeModule> {
  if (!cachedModule) {
    const spec = 'node:module';
    cachedModule = (await import(/* @vite-ignore */ spec)) as NodeModule;
  }
  return cachedModule;
}

export async function getNodeOs(): Promise<NodeOs> {
  if (!cachedOs) {
    const spec = 'node:os';
    cachedOs = (await import(/* @vite-ignore */ spec)) as NodeOs;
  }
  return cachedOs;
}

export async function getNodeReadline(): Promise<NodeReadline> {
  if (!cachedReadline) {
    const spec = 'node:readline';
    cachedReadline = (await import(/* @vite-ignore */ spec)) as NodeReadline;
  }
  return cachedReadline;
}

/**
 * Reliable check for whether the calling ESM module was launched directly as the CLI entrypoint
 * (supports symlinks and prevents self-execution when imported by tests or library callers).
 */
export async function isMainModule(moduleUrl: string): Promise<boolean> {
  const proc = (globalThis as unknown as { process?: NodeProcess }).process;
  const entryArg = proc?.argv?.[1];
  if (!entryArg) return false;

  const [fs, path, url] = await Promise.all([getNodeFs(), getNodePath(), getNodeUrl()]);
  const selfPath = url.fileURLToPath(moduleUrl);
  const resolvedEntry = path.resolve(entryArg);
  if (resolvedEntry === selfPath) return true;
  try {
    return fs.realpathSync(resolvedEntry) === fs.realpathSync(selfPath);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Singleton Node.js OpenCASCADE WASM Kernel Initializer
// ---------------------------------------------------------------------------

type OCInitFn = (options?: {
  wasmBinary?: ArrayBuffer | Uint8Array;
  locateFile?: (p: string) => string;
  print?: (text: string) => void;
  printErr?: (text: string) => void;
}) => Promise<OpenCascadeInstance>;

const WASM_SUBPATH = 'replicad-opencascadejs/src/replicad_single.wasm';

let initializedOC: OpenCascadeInstance | null = null;
let kernelInitPromise: Promise<OpenCascadeInstance> | null = null;

async function resolveWasmPath(): Promise<string> {
  const [fs, path, url, mod] = await Promise.all([
    getNodeFs(),
    getNodePath(),
    getNodeUrl(),
    getNodeModule(),
  ]);
  const proc = getNodeProcess();

  const candidates: string[] = [];

  // 1. Primary: createRequire(import.meta.url).resolve(...)
  try {
    const req = mod.createRequire(import.meta.url);
    candidates.push(req.resolve(WASM_SUBPATH));
  } catch {
    // try fallbacks
  }

  // 2. Fallback: createRequire anchored at process.cwd()
  try {
    const cwdAnchor = url.pathToFileURL(path.resolve(proc.cwd(), 'package.json')).href;
    const req = mod.createRequire(cwdAnchor);
    candidates.push(req.resolve(WASM_SUBPATH));
  } catch {
    // try fallbacks
  }

  // 3. Fallback: walk up from this module's directory checking node_modules/
  try {
    let dir = path.dirname(url.fileURLToPath(import.meta.url));
    for (let depth = 0; depth < 6; depth++) {
      candidates.push(path.join(dir, 'node_modules', WASM_SUBPATH));
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // ignore
  }

  // 4. Fallback: explicit cwd/node_modules/replicad-opencascadejs/src/replicad_single.wasm
  candidates.push(path.resolve(proc.cwd(), 'node_modules', WASM_SUBPATH));

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `Could not locate OpenCASCADE WASM binary (${WASM_SUBPATH}). Checked: ${candidates.join(', ')}`
  );
}

/**
 * Lazily boots the real OpenCASCADE B-Rep WASM kernel once per Node.js process
 * and registers it with Replicad via `setOC(OC)`. Safe to call concurrently.
 */
export async function ensureNodeKernel(): Promise<OpenCascadeInstance> {
  if (initializedOC) return initializedOC;
  if (kernelInitPromise) return kernelInitPromise;

  kernelInitPromise = (async () => {
    const [fs, path, mod] = await Promise.all([
      getNodeFs(),
      getNodePath(),
      getNodeModule(),
    ]);
    const proc = getNodeProcess();
    const wasmPath = await resolveWasmPath();
    const wasmDir = path.dirname(wasmPath);
    const wasmBinary = fs.readFileSync(wasmPath);

    // Emscripten's replicad_single.js expects CommonJS globals (__dirname, __filename, require)
    // when ENVIRONMENT_IS_NODE is true, which are absent in native Node.js ESM bundles.
    const g = globalThis as Record<string, unknown>;
    if (typeof g.__dirname === 'undefined') {
      g.__dirname = wasmDir;
    }
    if (typeof g.__filename === 'undefined') {
      g.__filename = wasmPath;
    }
    if (typeof g.require === 'undefined') {
      g.require = mod.createRequire(import.meta.url);
    }

    const rawFactory = opencascade as unknown as OCInitFn | { default?: OCInitFn };
    const initOC: OCInitFn =
      typeof rawFactory === 'function'
        ? rawFactory
        : (rawFactory.default as OCInitFn);

    if (typeof initOC !== 'function') {
      throw new Error('Failed to load OpenCASCADE WASM initializer from replicad-opencascadejs.');
    }

    const debugOcct = proc.env.FORMA_DEBUG_OCCT === '1';

    // Route all Emscripten/OCCT output away from stdout so stdio MCP JSON-RPC stays pure.
    const OC = await initOC({
      wasmBinary,
      locateFile: (file: string) => path.join(wasmDir, file),
      print: (text: string) => {
        if (debugOcct) {
          proc.stderr.write(`[occt] ${text}\n`);
        }
      },
      printErr: (text: string) => {
        if (debugOcct) {
          proc.stderr.write(`[occt:err] ${text}\n`);
        }
      },
    });

    setOC(OC);
    initializedOC = OC;
    return OC;
  })();

  try {
    return await kernelInitPromise;
  } catch (err) {
    kernelInitPromise = null;
    throw err;
  }
}

/**
 * Safely disposes OpenCASCADE B-Rep shape handles returned in `EvaluateResult.rawParts`.
 */
export function freeRawParts(
  rawParts: ReadonlyArray<{ shape: { delete: () => void } }>
): void {
  for (const rp of rawParts) {
    try {
      rp.shape.delete();
    } catch {
      // ignore double-free / invalid handle errors
    }
  }
}

// ---------------------------------------------------------------------------
// STEP Asset Discovery for `import_step("...")`
// ---------------------------------------------------------------------------

/**
 * Parses a `.forma` program and extracts every unique filename referenced in `import_step("...")`.
 */
export function extractReferencedStepFiles(source: string): string[] {
  const { program } = parseForma(source);
  const refs = new Set<string>();

  const visitExpr = (expr: Expr): void => {
    switch (expr.type) {
      case 'NumberLiteral':
      case 'StringLiteral':
      case 'BoolLiteral':
      case 'IdentExpr':
      case 'SelectorExpr':
        return;
      case 'ArrayExpr':
        for (const el of expr.elements) visitExpr(el);
        return;
      case 'UnaryExpr':
        visitExpr(expr.operand);
        return;
      case 'BinaryExpr':
        visitExpr(expr.left);
        visitExpr(expr.right);
        return;
      case 'PipeExpr':
        visitExpr(expr.left);
        visitExpr(expr.right);
        return;
      case 'MemberExpr':
        visitExpr(expr.object);
        return;
      case 'CallExpr':
        if (expr.callee === 'import_step') {
          const targetArg =
            expr.args.find((a) => a.name === 'name' || a.name === 'file' || a.name === 'path') ??
            expr.args[0];
          if (targetArg && targetArg.value.type === 'StringLiteral') {
            const trimmed = targetArg.value.value.trim();
            if (trimmed.length > 0) refs.add(trimmed);
          }
        }
        for (const arg of expr.args) visitExpr(arg.value);
        return;
      case 'IfExpr':
        visitExpr(expr.condition);
        visitStmts(expr.consequent);
        if (expr.alternate) visitStmts(expr.alternate);
        return;
      case 'ForExpr':
        visitExpr(expr.start);
        visitExpr(expr.end);
        visitStmts(expr.body);
        return;
      case 'BlockExpr':
        visitStmts(expr.statements);
        return;
    }
  };

  const visitStmts = (stmts: Statement[]): void => {
    for (const stmt of stmts) {
      switch (stmt.type) {
        case 'ParamDecl':
        case 'LetDecl':
        case 'PartDecl':
          visitExpr(stmt.value);
          break;
        case 'FnDecl':
          for (const p of stmt.params) {
            if (p.defaultValue) visitExpr(p.defaultValue);
          }
          visitStmts(stmt.body);
          break;
        case 'ExprStmt':
          visitExpr(stmt.expr);
          break;
      }
    }
  };

  visitStmts(program.statements);
  return [...refs];
}

/**
 * Automatically loads `.step` / `.stp` files referenced via `import_step("...")`
 * relative to `baseDir` (typically the directory containing the `.forma` file).
 */
export async function loadReferencedStepAssets(
  source: string,
  baseDir: string
): Promise<{ assets: Record<string, string>; loadedFiles: string[]; missingFiles: string[] }> {
  const refs = extractReferencedStepFiles(source);
  const assets: Record<string, string> = {};
  const loadedFiles: string[] = [];
  const missingFiles: string[] = [];

  if (refs.length === 0) {
    return { assets, loadedFiles, missingFiles };
  }

  const [fs, path] = await Promise.all([getNodeFs(), getNodePath()]);

  for (const ref of refs) {
    const resolved = path.isAbsolute(ref) ? ref : path.resolve(baseDir, ref);
    if (fs.existsSync(resolved)) {
      const content = fs.readFileSync(resolved, 'utf8');
      assets[ref] = content;
      const base = path.basename(ref);
      if (!(base in assets)) {
        assets[base] = content;
      }
      loadedFiles.push(resolved);
    } else {
      missingFiles.push(ref);
    }
  }

  return { assets, loadedFiles, missingFiles };
}

// ---------------------------------------------------------------------------
// Compile + Inspect Pipeline (JSON-Safe, Frees WASM Handles Cleanly)
// ---------------------------------------------------------------------------

export interface CompileAndInspectOptions {
  material?: MaterialId;
  importedAssets?: Record<string, string>;
  useCache?: boolean;
  tightClearanceMm?: number;
  buildVolumeMm?: [number, number, number];
  maxOverhangDeg?: number;
}

export interface InspectedPartSummary {
  id: string;
  name: string;
  color: string;
  opacity: number;
  material?: string;
  bbox: {
    min: [number, number, number];
    max: [number, number, number];
    size: [number, number, number];
  };
  volumeMm3: number;
  volumeCm3: number;
  surfaceAreaMm2: number;
  surfaceAreaCm2: number;
  massGrams: number;
  estimatedCostUsd: number;
  centerOfMass: [number, number, number];
  faceCount: number;
  edgeCount: number;
  triangleCount: number;
  overhangCount: number;
  overhangAreaMm2: number;
  semanticFaces?: SemanticFaceSummary[];
}

export interface FormaInspectionReport {
  ok: boolean;
  diagnostics: Diagnostic[];
  errorCount: number;
  warningCount: number;
  stats: BuildStats;
  parts: InspectedPartSummary[];
  spatialGrounding: PartSummary[];
  dfm: DfmReport;
  clearance: AssemblyClearanceReport;
  assertions: HardwareAssertionReport;
}

export function isValidMaterialId(value: string): value is MaterialId {
  return Object.prototype.hasOwnProperty.call(MATERIALS, value);
}

/**
 * Compiles `.forma` source in real OpenCASCADE WASM, computes full DFM,
 * Assembly Clearance, and Spatial Grounding reports, frees all OpenCASCADE
 * B-Rep handles cleanly, and returns a 100% JSON-safe structured summary.
 */
export async function compileAndInspectForma(
  source: string,
  opts?: CompileAndInspectOptions
): Promise<FormaInspectionReport> {
  await ensureNodeKernel();

  const materialId: MaterialId =
    opts?.material && isValidMaterialId(opts.material) ? opts.material : 'pla';

  const evalResult = evaluateProgram(source, {
    importedAssets: opts?.importedAssets,
    useCache: opts?.useCache,
  });

  try {
    const errorCount = evalResult.diagnostics.filter((d) => d.severity === 'error').length;
    const warningCount = evalResult.diagnostics.filter((d) => d.severity === 'warning').length;

    const dfm = analyzeDfm(evalResult.parts, materialId, {
      buildVolumeMm: opts?.buildVolumeMm,
      maxOverhangDeg: opts?.maxOverhangDeg,
    });

    const clearance = analyzeAssemblyClearance(evalResult.parts, {
      tightClearanceMm: opts?.tightClearanceMm,
    });

    const stressReport = analyzeStructuralStress(evalResult.parts, {
      materialId,
      loadNewtons: 100,
      loadDirection: '-Z',
      fixedSupport: 'left',
    });

    const assertions = evaluateHardwareAssertions(source, {
      parts: evalResult.parts,
      dfmReport: dfm,
      clearanceReport: clearance,
      stressReport,
    });

    const ok = errorCount === 0 && evalResult.parts.length > 0 && assertions.allPassed;

    const spatialGrounding = summarizeParts(evalResult.parts);

    const dfmByPartId = new Map(dfm.parts.map((p) => [p.partId, p]));

    const parts: InspectedPartSummary[] = evalResult.parts.map((part, idx) => {
      const dfmPart = dfmByPartId.get(part.id);
      const grounding = spatialGrounding[idx];
      const volumeMm3 = dfmPart?.volumeMm3 ?? part.volumeMm3;
      const surfaceAreaMm2 = dfmPart?.surfaceAreaMm2 ?? part.surfaceAreaMm2;

      return {
        id: part.id,
        name: part.name,
        color: part.color,
        opacity: part.opacity,
        ...(part.material !== undefined ? { material: part.material } : {}),
        bbox: {
          min: [...part.bbox.min] as [number, number, number],
          max: [...part.bbox.max] as [number, number, number],
          size: [...part.bbox.size] as [number, number, number],
        },
        volumeMm3,
        volumeCm3: dfmPart?.volumeCm3 ?? volumeMm3 / 1000,
        surfaceAreaMm2,
        surfaceAreaCm2: dfmPart?.surfaceAreaCm2 ?? surfaceAreaMm2 / 100,
        massGrams: dfmPart?.massGrams ?? 0,
        estimatedCostUsd: dfmPart?.estimatedCostUsd ?? 0,
        centerOfMass: dfmPart
          ? ([...dfmPart.centerOfMass] as [number, number, number])
          : [
              (part.bbox.min[0] + part.bbox.max[0]) * 0.5,
              (part.bbox.min[1] + part.bbox.max[1]) * 0.5,
              (part.bbox.min[2] + part.bbox.max[2]) * 0.5,
            ],
        faceCount: part.faces.length,
        edgeCount: part.edges.length,
        triangleCount: Math.floor(part.indices.length / 3),
        overhangCount: dfmPart?.overhangCount ?? 0,
        overhangAreaMm2: dfmPart?.overhangAreaMm2 ?? 0,
        semanticFaces: grounding?.semanticFaces,
      };
    });

    return {
      ok,
      diagnostics: evalResult.diagnostics,
      errorCount,
      warningCount,
      stats: evalResult.stats,
      parts,
      spatialGrounding,
      dfm,
      clearance,
      assertions,
    };
  } finally {
    freeRawParts(evalResult.rawParts);
  }
}

// ---------------------------------------------------------------------------
// Compile + Export Pipeline (STEP / STL / 3MF / SVG / DXF)
// ---------------------------------------------------------------------------

export type FormaExportFormat = 'step' | 'stl' | '3mf' | 'svg' | 'dxf';

export interface ExportTargetRequest {
  format: FormaExportFormat;
  view?: ProjectionView;
  baseFilename?: string;
  partName?: string;
}

export interface ExportedArtifact {
  format: FormaExportFormat;
  filename: string;
  data: Uint8Array;
  view?: ProjectionView;
}

export interface CompileAndExportBatchResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  errorCount: number;
  partCount: number;
  artifacts: ExportedArtifact[];
}

export function isValidExportFormat(value: string): value is FormaExportFormat {
  return value === 'step' || value === 'stl' || value === '3mf' || value === 'svg' || value === 'dxf';
}

export function isValidProjectionView(value: string): value is ProjectionView {
  return value === 'top' || value === 'front' || value === 'right';
}

/**
 * Compiles `.forma` source once in OpenCASCADE WASM, generates every requested
 * fabrication artifact (STEP, STL, 3MF, SVG, DXF), and frees all WASM handles cleanly.
 */
export async function compileAndExportBatch(
  source: string,
  targets: ExportTargetRequest[],
  opts?: { importedAssets?: Record<string, string>; useCache?: boolean }
): Promise<CompileAndExportBatchResult> {
  await ensureNodeKernel();

  const evalResult = evaluateProgram(source, {
    importedAssets: opts?.importedAssets,
    useCache: opts?.useCache,
  });

  try {
    const errorCount = evalResult.diagnostics.filter((d) => d.severity === 'error').length;
    if (errorCount > 0 || evalResult.parts.length === 0) {
      return {
        ok: false,
        diagnostics: evalResult.diagnostics,
        errorCount,
        partCount: evalResult.parts.length,
        artifacts: [],
      };
    }

    const artifacts: ExportedArtifact[] = [];

    for (const target of targets) {
      if (target.format === 'step' || target.format === 'stl') {
        const res = await exportPartsToBytes(
          evalResult.rawParts,
          target.format,
          target.partName
        );
        artifacts.push({
          format: target.format,
          filename: res.filename,
          data: res.data,
        });
      } else if (target.format === '3mf') {
        const res = exportPartsTo3MF(evalResult.parts, target.baseFilename);
        artifacts.push({
          format: '3mf',
          filename: res.filename,
          data: res.data,
        });
      } else if (target.format === 'svg') {
        const view: ProjectionView = target.view ?? 'top';
        const res = exportPartsToSVG(evalResult.parts, view, target.baseFilename);
        artifacts.push({
          format: 'svg',
          filename: res.filename,
          data: res.data,
          view,
        });
      } else if (target.format === 'dxf') {
        const view: ProjectionView = target.view ?? 'top';
        const res = exportPartsToDXF(evalResult.parts, view, target.baseFilename);
        artifacts.push({
          format: 'dxf',
          filename: res.filename,
          data: res.data,
          view,
        });
      }
    }

    return {
      ok: true,
      diagnostics: evalResult.diagnostics,
      errorCount: 0,
      partCount: evalResult.parts.length,
      artifacts,
    };
  } finally {
    freeRawParts(evalResult.rawParts);
  }
}
