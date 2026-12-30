import {
  Diagnostic,
  Expr,
  FnDecl,
  Program,
  Span,
  Statement,
} from '../dsl/ast';
import { tokenize } from '../dsl/lexer';
import { parseForma } from '../dsl/parser';

export interface ImportDirective {
  /** Raw path string written inside quotes, e.g. "./bracket.forma" */
  specifier: string;
  /** Optional namespace alias from `as <alias>` */
  alias?: string;
  /** Exact source span of the import line in its owning file */
  span: Span;
  /** Original raw line text */
  rawLine: string;
}

export interface ResolveImportsResult {
  /** Single self-contained `.forma` program ready for `parseForma` & OpenCASCADE evaluation */
  bundledSource: string;
  /** Unique canonical paths of all resolved files in topological dependency order (entry last) */
  resolvedFiles: string[];
  /** Import resolution, cycle, missing-file, or dependency syntax diagnostics */
  diagnostics: Diagnostic[];
}

const FORMA_KEYWORDS = new Set([
  'param',
  'let',
  'part',
  'fn',
  'if',
  'else',
  'for',
  'in',
  'true',
  'false',
]);

const VALID_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// ---------------------------------------------------------------------------
// Path Normalization & Resolution
// ---------------------------------------------------------------------------

/**
 * Normalize a project-relative `.forma` file path into canonical POSIX form
 * without leading `./` or `/` (e.g. `./parts//shaft.forma` -> `parts/shaft.forma`).
 */
export function normalizeProjectPath(filePath: string): string {
  const unix = filePath.replace(/\\/g, '/').trim();
  const rawParts = unix.split('/');
  const resolved: string[] = [];

  for (const seg of rawParts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (resolved.length > 0 && resolved[resolved.length - 1] !== '..') {
        resolved.pop();
      } else {
        resolved.push('..');
      }
    } else {
      resolved.push(seg);
    }
  }

  return resolved.join('/');
}

function dirnamePosix(canonicalPath: string): string {
  const idx = canonicalPath.lastIndexOf('/');
  return idx === -1 ? '' : canonicalPath.slice(0, idx);
}

function basenameStem(canonicalPath: string): string {
  const idx = canonicalPath.lastIndexOf('/');
  const base = idx === -1 ? canonicalPath : canonicalPath.slice(idx + 1);
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const sanitized = stem.replace(/[^A-Za-z0-9_]/g, '_').replace(/^([0-9])/, '_$1');
  return sanitized || 'module';
}

/**
 * Resolve an import specifier from `fromFile` against a collection of normalized
 * project file paths. Supports `./`, `../`, root-relative, and optional `.forma` omission.
 */
export function resolveImportSpecifier(
  fromFile: string,
  specifier: string,
  availablePaths: Iterable<string>
): string | null {
  const availSet = availablePaths instanceof Set ? availablePaths : new Set(availablePaths);
  const raw = specifier.replace(/\\/g, '/').trim();
  if (!raw) return null;

  const fromDir = dirnamePosix(normalizeProjectPath(fromFile));
  const candidates: string[] = [];

  if (raw.startsWith('./') || raw.startsWith('../')) {
    const joined = fromDir ? `${fromDir}/${raw}` : raw;
    candidates.push(normalizeProjectPath(joined));
  } else if (raw.startsWith('/')) {
    candidates.push(normalizeProjectPath(raw));
  } else {
    if (fromDir) {
      candidates.push(normalizeProjectPath(`${fromDir}/${raw}`));
    }
    candidates.push(normalizeProjectPath(raw));
  }

  for (const cand of candidates) {
    if (availSet.has(cand)) return cand;
    if (!cand.toLowerCase().endsWith('.forma') && availSet.has(`${cand}.forma`)) {
      return `${cand}.forma`;
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Missing-File Suggestions (Levenshtein + Basename Matching)
// ---------------------------------------------------------------------------

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const prev = new Array<number>(n + 1);
  const curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= n; j++) prev[j] = curr[j];
  }
  return prev[n];
}

function suggestAvailableFiles(
  specifier: string,
  currentFile: string,
  availableFiles: string[]
): { closest: string[]; all: string[] } {
  const others = availableFiles.filter((f) => f !== currentFile).sort();
  if (others.length === 0) return { closest: [], all: [] };

  const specNorm = normalizeProjectPath(specifier).toLowerCase();
  const specBase = (specNorm.split('/').pop() ?? specNorm).replace(/\.forma$/, '');

  const scored = others.map((f) => {
    const lower = f.toLowerCase();
    const base = (lower.split('/').pop() ?? lower).replace(/\.forma$/, '');
    const dist = Math.min(levenshtein(specNorm, lower), levenshtein(specBase, base));
    const bonus = base.includes(specBase) || specBase.includes(base) ? -2 : 0;
    return { file: f, score: dist + bonus };
  });

  scored.sort((a, b) => a.score - b.score || a.file.localeCompare(b.file));
  const closest = scored
    .filter((s) => s.score <= Math.max(3, Math.floor(specBase.length * 0.6)))
    .slice(0, 3)
    .map((s) => s.file);

  return { closest, all: others.slice(0, 6) };
}

// ---------------------------------------------------------------------------
// Import Line Extraction (Comment- & String-Aware)
// ---------------------------------------------------------------------------

/**
 * Strip `/* ... *\/` and `// ...` comments from a single line while tracking
 * multi-line block comment state and respecting string literals.
 */
function stripLineComments(
  line: string,
  inBlockComment: boolean
): { code: string; inBlockComment: boolean } {
  let out = '';
  let i = 0;
  let inBlock = inBlockComment;
  let quote: string | null = null;

  while (i < line.length) {
    const ch = line[i];
    const next = i + 1 < line.length ? line[i + 1] : '';

    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false;
        out += '  ';
        i += 2;
      } else {
        out += ' ';
        i++;
      }
      continue;
    }

    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < line.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }

    if (ch === '/' && next === '/') {
      break;
    }

    if (ch === '/' && next === '*') {
      inBlock = true;
      out += '  ';
      i += 2;
      continue;
    }

    out += ch;
    i++;
  }

  return { code: out, inBlockComment: inBlock };
}

const IMPORT_STMT_RE =
  /^import\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')(?:\s+as\s+([^\s;]+))?\s*;?$/;

/**
 * Extract all `import "./file.forma"` and `import "./file.forma" as alias` lines
 * from a `.forma` source file while preserving original line numbers in `strippedSource`.
 */
export function extractFormaImports(source: string): {
  imports: ImportDirective[];
  strippedSource: string;
  diagnostics: Diagnostic[];
} {
  const imports: ImportDirective[] = [];
  const diagnostics: Diagnostic[] = [];

  const lineRegex = /([^\r\n]*)(\r?\n|$)/g;
  const outputChunks: string[] = [];
  let inBlockComment = false;
  let lineNum = 1;
  let offset = 0;

  while (offset <= source.length) {
    lineRegex.lastIndex = offset;
    const match = lineRegex.exec(source);
    if (!match) break;

    const rawLine = match[1];
    const lineEnding = match[2];
    const lineStart = offset;
    offset += rawLine.length + lineEnding.length;

    const { code, inBlockComment: nextBlock } = stripLineComments(rawLine, inBlockComment);
    inBlockComment = nextBlock;

    const trimmedStartIdx = code.search(/\S/);
    const trimmed = trimmedStartIdx === -1 ? '' : code.trim();

    if (/^import(?:\s+|(?=["']))/.test(trimmed)) {
      const col = trimmedStartIdx + 1;
      const start = lineStart + trimmedStartIdx;
      const end = start + trimmed.length;
      const span: Span = { start, end, line: lineNum, col };

      const parsed = IMPORT_STMT_RE.exec(trimmed);
      if (!parsed) {
        diagnostics.push({
          message:
            'Invalid import syntax. Expected: import "./file.forma" or import "./file.forma" as alias',
          span,
          severity: 'error',
        });
        outputChunks.push(lineEnding);
      } else {
        const specifier = parsed[1] ?? parsed[2];
        const alias = parsed[3];

        if (alias !== undefined) {
          if (!VALID_IDENT_RE.test(alias)) {
            diagnostics.push({
              message: `Invalid import alias "${alias}". Alias must be a valid identifier.`,
              span,
              severity: 'error',
            });
          } else if (FORMA_KEYWORDS.has(alias)) {
            diagnostics.push({
              message: `Invalid import alias "${alias}": cannot use reserved Forma keyword as alias.`,
              span,
              severity: 'error',
            });
          } else {
            imports.push({ specifier, alias, span, rawLine });
          }
        } else {
          imports.push({ specifier, span, rawLine });
        }

        // Preserve exact line numbering by leaving an empty line
        outputChunks.push(lineEnding);
      }
    } else {
      outputChunks.push(rawLine + lineEnding);
    }

    if (lineEnding === '') break;
    lineNum++;
  }

  return {
    imports,
    strippedSource: outputChunks.join(''),
    diagnostics,
  };
}

// ---------------------------------------------------------------------------
// AST-Exact Scope-Aware Module Rewriter
// ---------------------------------------------------------------------------

interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

function findFnNameSpan(source: string, stmt: FnDecl): Span | null {
  const slice = source.slice(stmt.span.start, stmt.span.end);
  const { tokens } = tokenize(slice);
  for (const tok of tokens) {
    if (tok.type === 'IDENT' && tok.value === stmt.name) {
      return {
        start: stmt.span.start + tok.span.start,
        end: stmt.span.start + tok.span.end,
        line: stmt.span.line,
        col: stmt.span.col,
      };
    }
  }
  return null;
}

function rewriteExprRefs(
  expr: Expr,
  renameMap: ReadonlyMap<string, string>,
  shadowed: ReadonlySet<string>,
  edits: TextEdit[]
): void {
  switch (expr.type) {
    case 'NumberLiteral':
    case 'StringLiteral':
    case 'BoolLiteral':
    case 'SelectorExpr':
      return;

    case 'IdentExpr': {
      if (!shadowed.has(expr.name)) {
        const target = renameMap.get(expr.name);
        if (target && target !== expr.name) {
          edits.push({
            start: expr.span.start,
            end: expr.span.end,
            replacement: target,
          });
        }
      }
      return;
    }

    case 'CallExpr': {
      if (!shadowed.has(expr.callee)) {
        const target = renameMap.get(expr.callee);
        if (target && target !== expr.callee) {
          edits.push({
            start: expr.calleeSpan.start,
            end: expr.calleeSpan.end,
            replacement: target,
          });
        }
      }
      // Never rename named argument keys (`arg.name`); only rewrite argument value expressions
      for (const arg of expr.args) {
        rewriteExprRefs(arg.value, renameMap, shadowed, edits);
      }
      return;
    }

    case 'PipeExpr': {
      rewriteExprRefs(expr.left, renameMap, shadowed, edits);
      rewriteExprRefs(expr.right, renameMap, shadowed, edits);
      return;
    }

    case 'MemberExpr': {
      // Never rename `.property`; only rewrite receiver expression
      rewriteExprRefs(expr.object, renameMap, shadowed, edits);
      return;
    }

    case 'ArrayExpr': {
      for (const el of expr.elements) {
        rewriteExprRefs(el, renameMap, shadowed, edits);
      }
      return;
    }

    case 'UnaryExpr': {
      rewriteExprRefs(expr.operand, renameMap, shadowed, edits);
      return;
    }

    case 'BinaryExpr': {
      rewriteExprRefs(expr.left, renameMap, shadowed, edits);
      rewriteExprRefs(expr.right, renameMap, shadowed, edits);
      return;
    }

    case 'IfExpr': {
      rewriteExprRefs(expr.condition, renameMap, shadowed, edits);
      rewriteBlockStatements(expr.consequent, renameMap, shadowed, edits);
      if (expr.alternate) {
        rewriteBlockStatements(expr.alternate, renameMap, shadowed, edits);
      }
      return;
    }

    case 'ForExpr': {
      rewriteExprRefs(expr.start, renameMap, shadowed, edits);
      rewriteExprRefs(expr.end, renameMap, shadowed, edits);
      const loopShadowed = new Set(shadowed);
      loopShadowed.add(expr.variable);
      rewriteBlockStatements(expr.body, renameMap, loopShadowed, edits);
      return;
    }

    case 'BlockExpr': {
      rewriteBlockStatements(expr.statements, renameMap, shadowed, edits);
      return;
    }
  }
}

function rewriteBlockStatements(
  stmts: Statement[],
  renameMap: ReadonlyMap<string, string>,
  parentShadowed: ReadonlySet<string>,
  edits: TextEdit[]
): void {
  const localShadowed = new Set(parentShadowed);

  for (const stmt of stmts) {
    switch (stmt.type) {
      case 'ParamDecl':
      case 'LetDecl':
      case 'PartDecl': {
        rewriteExprRefs(stmt.value, renameMap, localShadowed, edits);
        if (stmt.type === 'ParamDecl' && stmt.range) {
          rewriteExprRefs(stmt.range.min, renameMap, localShadowed, edits);
          rewriteExprRefs(stmt.range.max, renameMap, localShadowed, edits);
          if (stmt.range.step) {
            rewriteExprRefs(stmt.range.step, renameMap, localShadowed, edits);
          }
        }
        localShadowed.add(stmt.name);
        break;
      }

      case 'FnDecl': {
        const fnShadowed = new Set(localShadowed);
        fnShadowed.add(stmt.name);
        for (const p of stmt.params) {
          if (p.defaultValue) {
            rewriteExprRefs(p.defaultValue, renameMap, fnShadowed, edits);
          }
          fnShadowed.add(p.name);
        }
        rewriteBlockStatements(stmt.body, renameMap, fnShadowed, edits);
        localShadowed.add(stmt.name);
        break;
      }

      case 'ExprStmt': {
        rewriteExprRefs(stmt.expr, renameMap, localShadowed, edits);
        break;
      }
    }
  }
}

function applyTextEdits(source: string, edits: TextEdit[]): string {
  if (edits.length === 0) return source;
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let out = source;
  for (const edit of sorted) {
    out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
  }
  return out;
}

/**
 * Rewrite an imported module's source so that:
 * - Every top-level `part` declaration becomes a reusable `let` binding
 * - Every top-level `param` declaration becomes a `let` binding (stripping `[min..max]`)
 * - All top-level declarations and internal references are cleanly prefixed/rewritten via `renameMap`
 * - If the module has no `part`/`let` declarations and ends with a bare `ExprStmt`, that expression
 *   is bound to `anonymousPrimaryName`.
 */
function rewriteDependencyModule(
  strippedSource: string,
  program: Program,
  renameMap: ReadonlyMap<string, string>,
  anonymousPrimaryName: string | null
): string {
  const edits: TextEdit[] = [];
  const rootShadowed = new Set<string>();

  const lastStmt =
    program.statements.length > 0 ? program.statements[program.statements.length - 1] : null;

  for (const stmt of program.statements) {
    switch (stmt.type) {
      case 'PartDecl': {
        // Convert `part` keyword (4 chars at stmt.span.start) -> `let`
        edits.push({
          start: stmt.span.start,
          end: stmt.span.start + 4,
          replacement: 'let',
        });
        const canonName = renameMap.get(stmt.name) ?? stmt.name;
        if (canonName !== stmt.name) {
          edits.push({
            start: stmt.nameSpan.start,
            end: stmt.nameSpan.end,
            replacement: canonName,
          });
        }
        rewriteExprRefs(stmt.value, renameMap, rootShadowed, edits);
        break;
      }

      case 'ParamDecl': {
        // Convert `param` keyword (5 chars at stmt.span.start) -> `let` and strip range spec
        edits.push({
          start: stmt.span.start,
          end: stmt.span.start + 5,
          replacement: 'let',
        });
        const canonName = renameMap.get(stmt.name) ?? stmt.name;
        if (canonName !== stmt.name) {
          edits.push({
            start: stmt.nameSpan.start,
            end: stmt.nameSpan.end,
            replacement: canonName,
          });
        }
        rewriteExprRefs(stmt.value, renameMap, rootShadowed, edits);
        if (stmt.range) {
          edits.push({
            start: stmt.range.span.start,
            end: stmt.range.span.end,
            replacement: '',
          });
        }
        break;
      }

      case 'LetDecl': {
        const canonName = renameMap.get(stmt.name) ?? stmt.name;
        if (canonName !== stmt.name) {
          edits.push({
            start: stmt.nameSpan.start,
            end: stmt.nameSpan.end,
            replacement: canonName,
          });
        }
        rewriteExprRefs(stmt.value, renameMap, rootShadowed, edits);
        break;
      }

      case 'FnDecl': {
        const canonName = renameMap.get(stmt.name) ?? stmt.name;
        if (canonName !== stmt.name) {
          const fnNameSpan = findFnNameSpan(strippedSource, stmt);
          if (fnNameSpan) {
            edits.push({
              start: fnNameSpan.start,
              end: fnNameSpan.end,
              replacement: canonName,
            });
          }
        }
        const fnShadowed = new Set<string>();
        for (const p of stmt.params) {
          if (p.defaultValue) {
            rewriteExprRefs(p.defaultValue, renameMap, fnShadowed, edits);
          }
          fnShadowed.add(p.name);
        }
        rewriteBlockStatements(stmt.body, renameMap, fnShadowed, edits);
        break;
      }

      case 'ExprStmt': {
        if (anonymousPrimaryName && stmt === lastStmt) {
          edits.push({
            start: stmt.span.start,
            end: stmt.span.start,
            replacement: `let ${anonymousPrimaryName} = `,
          });
        }
        rewriteExprRefs(stmt.expr, renameMap, rootShadowed, edits);
        break;
      }
    }
  }

  return applyTextEdits(strippedSource, edits).trim();
}

// ---------------------------------------------------------------------------
// Module Graph Resolution & Bundling
// ---------------------------------------------------------------------------

interface ResolvedImportEdge {
  directive: ImportDirective;
  targetPath: string;
}

interface ParsedModule {
  path: string;
  stem: string;
  strippedSource: string;
  program: Program;
  edges: ResolvedImportEdge[];
  ownDecls: string[];
  partDecls: string[];
  letDecls: string[];
  hasAnonymousPrimaryExpr: boolean;
  canonicalPrefix: string;
  /** Alias directly claimed by entry file when canonicalPrefix === `${alias}_` */
  claimedEntryAlias?: string;
  /** Map of exported original symbol name -> canonical emitted identifier */
  exports: Map<string, string>;
  /** Canonical identifier representing the module's primary solid/part */
  primaryCanonicalName: string | null;
}

function collectTopLevelDeclInfo(program: Program): {
  ownDecls: string[];
  partDecls: string[];
  letDecls: string[];
  hasAnonymousPrimaryExpr: boolean;
} {
  const ownDecls: string[] = [];
  const seen = new Set<string>();
  const partDecls: string[] = [];
  const letDecls: string[] = [];

  for (const stmt of program.statements) {
    if (
      stmt.type === 'ParamDecl' ||
      stmt.type === 'LetDecl' ||
      stmt.type === 'PartDecl' ||
      stmt.type === 'FnDecl'
    ) {
      if (!seen.has(stmt.name)) {
        seen.add(stmt.name);
        ownDecls.push(stmt.name);
      }
      if (stmt.type === 'PartDecl') partDecls.push(stmt.name);
      if (stmt.type === 'LetDecl') letDecls.push(stmt.name);
    }
  }

  const lastStmt =
    program.statements.length > 0 ? program.statements[program.statements.length - 1] : null;
  const hasAnonymousPrimaryExpr =
    partDecls.length === 0 && letDecls.length === 0 && lastStmt?.type === 'ExprStmt';

  return { ownDecls, partDecls, letDecls, hasAnonymousPrimaryExpr };
}

function choosePrimaryOriginalName(mod: ParsedModule): string | null {
  if (mod.partDecls.length === 1) return mod.partDecls[0];
  if (mod.partDecls.length > 1) {
    const stemMatch = mod.partDecls.find((n) => n === mod.stem);
    return stemMatch ?? mod.partDecls[mod.partDecls.length - 1];
  }
  if (mod.letDecls.length > 0) {
    const stemMatch = mod.letDecls.find((n) => n === mod.stem);
    return stemMatch ?? mod.letDecls[mod.letDecls.length - 1];
  }
  return null;
}

/**
 * Resolve all transitive `.forma` imports starting from `entryFile` and bundle
 * them into a single self-contained `.forma` source file that parses cleanly with
 * `parseForma` and compiles directly in OpenCASCADE WASM.
 */
export function resolveProjectImports(
  entryFile: string,
  files: Record<string, string>
): ResolveImportsResult {
  const diagnostics: Diagnostic[] = [];
  const normalizedFiles = new Map<string, string>();

  for (const [rawPath, content] of Object.entries(files)) {
    const norm = normalizeProjectPath(rawPath);
    if (norm) {
      normalizedFiles.set(norm, content);
    }
  }

  const availableList = Array.from(normalizedFiles.keys()).sort();
  const normalizedEntry = normalizeProjectPath(entryFile);
  const entryPath = normalizedFiles.has(normalizedEntry)
    ? normalizedEntry
    : !normalizedEntry.toLowerCase().endsWith('.forma') &&
        normalizedFiles.has(`${normalizedEntry}.forma`)
      ? `${normalizedEntry}.forma`
      : null;

  if (!entryPath) {
    const availHint =
      availableList.length > 0 ? ` Available files: ${availableList.slice(0, 6).join(', ')}` : '';
    diagnostics.push({
      message: `Entry file "${entryFile}" was not found in project files.${availHint}`,
      span: { start: 0, end: 0, line: 1, col: 1 },
      severity: 'error',
    });
    return {
      bundledSource: '',
      resolvedFiles: [],
      diagnostics,
    };
  }

  const modules = new Map<string, ParsedModule>();
  const orderedDeps: string[] = [];
  const visiting: string[] = [];
  const visited = new Set<string>();

  function visit(filePath: string): void {
    visiting.push(filePath);
    const rawSource = normalizedFiles.get(filePath) ?? '';
    const { imports, strippedSource, diagnostics: importDiags } = extractFormaImports(rawSource);

    for (const d of importDiags) {
      diagnostics.push(
        filePath === entryPath
          ? d
          : { ...d, message: `[${filePath}] ${d.message}` }
      );
    }

    const edges: ResolvedImportEdge[] = [];
    const seenAliasesInFile = new Map<string, string>();

    for (const imp of imports) {
      const targetPath = resolveImportSpecifier(filePath, imp.specifier, normalizedFiles.keys());
      if (!targetPath) {
        const { closest, all } = suggestAvailableFiles(imp.specifier, filePath, availableList);
        let hint = '';
        if (closest.length > 0) {
          hint += ` Did you mean: ${closest.map((c) => `"./${c}"`).join(', ')}?`;
        }
        if (all.length > 0) {
          hint += ` Available files: ${all.join(', ')}`;
        }
        const prefix = filePath === entryPath ? '' : `[${filePath}] `;
        diagnostics.push({
          message: `${prefix}Cannot find imported file "${imp.specifier}".${hint}`,
          span: imp.span,
          severity: 'error',
        });
        continue;
      }

      if (imp.alias) {
        const existingTarget = seenAliasesInFile.get(imp.alias);
        if (existingTarget && existingTarget !== targetPath) {
          const prefix = filePath === entryPath ? '' : `[${filePath}] `;
          diagnostics.push({
            message: `${prefix}Duplicate import alias "${imp.alias}" used for both "${existingTarget}" and "${targetPath}".`,
            span: imp.span,
            severity: 'error',
          });
        } else {
          seenAliasesInFile.set(imp.alias, targetPath);
        }
      }

      const cycleIdx = visiting.indexOf(targetPath);
      if (cycleIdx !== -1) {
        const cycleChain = [...visiting.slice(cycleIdx), targetPath].join(' -> ');
        const prefix = filePath === entryPath ? '' : `[${filePath}] `;
        diagnostics.push({
          message: `${prefix}Circular import detected: ${cycleChain}`,
          span: imp.span,
          severity: 'error',
        });
        continue;
      }

      if (!visited.has(targetPath)) {
        visit(targetPath);
      }
      edges.push({ directive: imp, targetPath });
    }

    const { program, diagnostics: parseDiags } = parseForma(strippedSource);
    if (filePath !== entryPath) {
      for (const pd of parseDiags) {
        diagnostics.push({
          ...pd,
          message: `[${filePath}] ${pd.message}`,
        });
      }
    }

    const declInfo = collectTopLevelDeclInfo(program);
    modules.set(filePath, {
      path: filePath,
      stem: basenameStem(filePath),
      strippedSource,
      program,
      edges,
      ...declInfo,
      canonicalPrefix: '',
      exports: new Map(),
      primaryCanonicalName: null,
    });

    visiting.pop();
    visited.add(filePath);
    if (filePath !== entryPath) {
      orderedDeps.push(filePath);
    }
  }

  visit(entryPath);

  const entryMod = modules.get(entryPath)!;

  // Determine how entryFile imports each dependency directly
  const directEntryAliases = new Map<string, string>();
  const directEntryUnaliased = new Set<string>();
  for (const edge of entryMod.edges) {
    if (edge.directive.alias) {
      if (!directEntryAliases.has(edge.targetPath)) {
        directEntryAliases.set(edge.targetPath, edge.directive.alias);
      }
    } else {
      directEntryUnaliased.add(edge.targetPath);
    }
  }

  // Detect any declaration-name collisions among direct unaliased dependencies
  const unaliasedDeclOwners = new Map<string, string[]>();
  for (const depPath of directEntryUnaliased) {
    const dep = modules.get(depPath);
    if (!dep) continue;
    for (const name of dep.ownDecls) {
      const list = unaliasedDeclOwners.get(name) ?? [];
      list.push(depPath);
      unaliasedDeclOwners.set(name, list);
    }
  }
  const collidingUnaliased = new Set<string>();
  for (const owners of unaliasedDeclOwners.values()) {
    if (owners.length > 1) {
      for (const o of owners) collidingUnaliased.add(o);
    }
  }

  // Assign a unique canonical prefix to every dependency module in topological order
  const usedPrefixes = new Set<string>();
  const allocatePrivatePrefix = (stem: string): string => {
    let candidate = `_mod_${stem}_`;
    let n = 2;
    while (usedPrefixes.has(candidate)) {
      candidate = `_mod_${stem}_${n++}_`;
    }
    usedPrefixes.add(candidate);
    return candidate;
  };

  for (const depPath of orderedDeps) {
    const mod = modules.get(depPath)!;
    const entryAlias = directEntryAliases.get(depPath);
    const isDirectUnaliased = directEntryUnaliased.has(depPath);

    if (isDirectUnaliased && !entryAlias && !collidingUnaliased.has(depPath)) {
      mod.canonicalPrefix = '';
    } else if (entryAlias && !usedPrefixes.has(`${entryAlias}_`)) {
      mod.canonicalPrefix = `${entryAlias}_`;
      mod.claimedEntryAlias = entryAlias;
      usedPrefixes.add(mod.canonicalPrefix);
    } else {
      mod.canonicalPrefix = allocatePrivatePrefix(mod.stem);
    }
  }

  // Emit each dependency module EXACTLY ONCE in topological order
  const sections: string[] = [];
  const emittedEntryBindings = new Set<string>();

  for (const depPath of orderedDeps) {
    const mod = modules.get(depPath)!;
    const renameMap = new Map<string, string>();

    // 1. Bind imported symbols from this module's own imports
    let fallbackPrimaryFromImport: string | null = null;
    for (const edge of mod.edges) {
      const target = modules.get(edge.targetPath);
      if (!target) continue;

      if (edge.directive.alias) {
        const alias = edge.directive.alias;
        for (const [origName, canonName] of target.exports) {
          renameMap.set(`${alias}_${origName}`, canonName);
        }
        if (target.primaryCanonicalName) {
          renameMap.set(alias, target.primaryCanonicalName);
        }
      } else {
        for (const [origName, canonName] of target.exports) {
          renameMap.set(origName, canonName);
          // Re-export unaliased imports (enables barrel `.forma` files)
          mod.exports.set(origName, canonName);
        }
        if (target.primaryCanonicalName) {
          fallbackPrimaryFromImport = target.primaryCanonicalName;
        }
      }
    }

    // 2. Bind this module's own top-level declarations (shadowing any unaliased imports)
    for (const name of mod.ownDecls) {
      const canonName = `${mod.canonicalPrefix}${name}`;
      renameMap.set(name, canonName);
      mod.exports.set(name, canonName);
    }

    // 3. Determine primary canonical binding for `as <alias>` usage
    let anonymousPrimaryName: string | null = null;
    if (mod.hasAnonymousPrimaryExpr) {
      anonymousPrimaryName = `${mod.canonicalPrefix}__primary`;
      mod.primaryCanonicalName = anonymousPrimaryName;
    } else {
      const primaryOrig = choosePrimaryOriginalName(mod);
      if (primaryOrig) {
        mod.primaryCanonicalName = mod.exports.get(primaryOrig) ?? null;
      } else if (fallbackPrimaryFromImport) {
        mod.primaryCanonicalName = fallbackPrimaryFromImport;
      }
    }

    const rewritten = rewriteDependencyModule(
      mod.strippedSource,
      mod.program,
      renameMap,
      anonymousPrimaryName
    );

    const headerLabel = mod.claimedEntryAlias
      ? `// === Imported from ${depPath} (as ${mod.claimedEntryAlias}) ===`
      : `// === Imported from ${depPath} ===`;

    const lines: string[] = [headerLabel];
    if (rewritten) {
      lines.push(rewritten);
    }

    // If this module directly owns an entry alias, emit its primary alias immediately
    if (mod.claimedEntryAlias) {
      for (const [origName, canonName] of mod.exports) {
        if (canonName === `${mod.claimedEntryAlias}_${origName}`) {
          emittedEntryBindings.add(canonName);
        }
      }
      if (mod.primaryCanonicalName) {
        lines.push(`let ${mod.claimedEntryAlias} = ${mod.primaryCanonicalName}`);
        emittedEntryBindings.add(mod.claimedEntryAlias);
      }
    } else if (mod.canonicalPrefix === '') {
      for (const [origName, canonName] of mod.exports) {
        if (origName === canonName) {
          emittedEntryBindings.add(origName);
        }
      }
    }

    sections.push(lines.join('\n'));
  }

  // Emit thin alias bindings for any additional entry imports (e.g. secondary aliases,
  // diamond imports already emitted under another prefix, or prefixed unaliased imports)
  for (const edge of entryMod.edges) {
    const dep = modules.get(edge.targetPath);
    if (!dep) continue;

    const aliasLines: string[] = [];
    if (edge.directive.alias) {
      const alias = edge.directive.alias;
      for (const [origName, canonName] of dep.exports) {
        const exposed = `${alias}_${origName}`;
        if (exposed !== canonName && !emittedEntryBindings.has(exposed)) {
          aliasLines.push(`let ${exposed} = ${canonName}`);
          emittedEntryBindings.add(exposed);
        }
      }
      if (dep.primaryCanonicalName && !emittedEntryBindings.has(alias)) {
        aliasLines.push(`let ${alias} = ${dep.primaryCanonicalName}`);
        emittedEntryBindings.add(alias);
      }
      if (aliasLines.length > 0) {
        sections.push(
          [`// === Alias "${alias}" -> ${dep.path} ===`, ...aliasLines].join('\n')
        );
      }
    } else {
      for (const [origName, canonName] of dep.exports) {
        if (origName !== canonName && !emittedEntryBindings.has(origName)) {
          aliasLines.push(`let ${origName} = ${canonName}`);
          emittedEntryBindings.add(origName);
        }
      }
      if (aliasLines.length > 0) {
        sections.push(
          [`// === Bindings from ${dep.path} ===`, ...aliasLines].join('\n')
        );
      }
    }
  }

  // Emit entry file body last (preserving all `param`, `part`, comments, and formatting)
  const entryBody = entryMod.strippedSource.trim();
  if (sections.length > 0) {
    const entryLines = [`// === Entry: ${entryPath} ===`];
    if (entryBody) entryLines.push(entryBody);
    sections.push(entryLines.join('\n'));
  } else if (entryBody) {
    sections.push(entryBody);
  }

  const bundledSource = sections.length > 0 ? `${sections.join('\n\n')}\n` : '';
  const resolvedFiles = [...orderedDeps, entryPath];

  return {
    bundledSource,
    resolvedFiles,
    diagnostics,
  };
}
