import {
  CallExpr,
  Expr,
  LetDecl,
  NumberLiteral,
  ParamDecl,
  PartDecl,
  Program,
  Span,
  Statement,
  UnitKind,
  formatUnitValue,
  normalizeUnit,
} from './ast';
import { parseForma } from './parser';

export interface ParamInfo {
  name: string;
  value: number;
  unit: NumberLiteral['unit'];
  min: number;
  max: number;
  step: number;
  valueSpan: Span;
}

/** Extract interactive parameters from parsed AST for the Studio parameter panel. */
export function extractParams(program: Program): ParamInfo[] {
  const params: ParamInfo[] = [];

  for (const stmt of program.statements) {
    if (stmt.type !== 'ParamDecl') continue;
    const val = evalStaticNumber(stmt.value);
    if (val === null) continue;

    const unit = getExprUnit(stmt.value);
    const defaultMin = val > 0 ? Math.max(0.5, Math.round(val * 0.25 * 10) / 10) : val - 50;
    const defaultMax = val > 0 ? Math.round(val * 2.5 * 10) / 10 : val + 50;

    const min = stmt.range ? evalStaticNumber(stmt.range.min) ?? defaultMin : defaultMin;
    const max = stmt.range ? evalStaticNumber(stmt.range.max) ?? defaultMax : defaultMax;
    const step = stmt.range?.step
      ? evalStaticNumber(stmt.range.step) ?? inferStep(min, max)
      : inferStep(min, max);

    params.push({
      name: stmt.name,
      value: val,
      unit,
      min,
      max,
      step,
      valueSpan: stmt.value.span,
    });
  }

  return params;
}

function inferStep(min: number, max: number): number {
  const span = Math.abs(max - min);
  if (span <= 5) return 0.1;
  if (span <= 30) return 0.5;
  return 1;
}

function getExprUnit(expr: Expr): UnitKind {
  if (expr.type === 'NumberLiteral') return expr.unit;
  if (expr.type === 'UnaryExpr' && expr.op === '-') return getExprUnit(expr.operand);
  return 'mm';
}

function evalStaticNumber(expr: Expr): number | null {
  if (expr.type === 'NumberLiteral') {
    return normalizeUnit(expr.value, expr.unit);
  }
  if (expr.type === 'UnaryExpr' && expr.op === '-') {
    const inner = evalStaticNumber(expr.operand);
    return inner === null ? null : -inner;
  }
  return null;
}

/** Surgically replace a source span without disturbing surrounding comments or formatting. */
export function replaceSpan(source: string, span: Span, replacement: string): string {
  return source.slice(0, span.start) + replacement + source.slice(span.end);
}

/** Update a `param` value cleanly in source code, preserving its original unit. */
export function rewriteParamValue(source: string, paramName: string, newValueMm: number): string {
  const { program } = parseForma(source);
  const decl = program.statements.find(
    (s): s is ParamDecl => s.type === 'ParamDecl' && s.name === paramName
  );
  if (!decl) return source;

  const unit = getExprUnit(decl.value);
  const formatted = formatUnitValue(newValueMm, unit);
  return replaceSpan(source, decl.value.span, formatted);
}

/** Find the target statement (either a named `part`, or the last solid-producing binding/expr). */
function findTargetStatement(program: Program, partName?: string): Statement | null {
  if (partName) {
    const exactPart = program.statements.find(
      (s): s is PartDecl => s.type === 'PartDecl' && s.name === partName
    );
    if (exactPart) return exactPart;

    const exactLet = program.statements.find(
      (s) => s.type === 'LetDecl' && s.name === partName
    );
    if (exactLet) return exactLet;
  }

  const parts = program.statements.filter((s) => s.type === 'PartDecl');
  if (parts.length > 0) return parts[parts.length - 1];

  for (let i = program.statements.length - 1; i >= 0; i--) {
    const s = program.statements[i];
    if (s.type === 'LetDecl' || s.type === 'ExprStmt') return s;
  }
  return null;
}

/**
 * Append a pipe operation (e.g., `|> fillet(edges: @edge(4), r: 2mm)`)
 * onto a target part or the final solid expression in the file.
 */
export function appendPipeOperation(
  source: string,
  pipeCall: string,
  partName?: string
): { code: string; insertedSpan: Span } {
  const { program } = parseForma(source);
  const target = findTargetStatement(program, partName);

  if (!target) {
    const addition = `\npart model = box(40mm, 40mm, 20mm)\n  |> ${pipeCall}\n`;
    const start = source.length;
    return {
      code: source + addition,
      insertedSpan: { start, end: start + addition.length, line: 1, col: 1 },
    };
  }

  const targetExpr =
    target.type === 'PartDecl' || target.type === 'LetDecl'
      ? target.value
      : target.type === 'ExprStmt'
        ? target.expr
        : null;

  if (!targetExpr) {
    return { code: source, insertedSpan: target.span };
  }

  const insertAt = targetExpr.span.end;
  const insertion = `\n  |> ${pipeCall}`;
  const code = source.slice(0, insertAt) + insertion + source.slice(insertAt);

  return {
    code,
    insertedSpan: {
      start: insertAt,
      end: insertAt + insertion.length,
      line: targetExpr.span.line + 1,
      col: 3,
    },
  };
}

/**
 * Insert a new part or primitive statement cleanly at the end of the program.
 */
export function appendPrimitivePart(
  source: string,
  baseName: string,
  exprCode: string
): string {
  const { program } = parseForma(source);
  const existingNames = new Set(
    program.statements
      .filter((s): s is PartDecl => s.type === 'PartDecl' || s.type === 'LetDecl')
      .map((s) => s.name)
  );

  let name = baseName;
  let n = 2;
  while (existingNames.has(name)) {
    name = `${baseName}_${n++}`;
  }

  const trimmed = source.trimEnd();
  const sep = trimmed.length > 0 ? '\n\n' : '';
  return `${trimmed}${sep}part ${name} = ${exprCode}\n`;
}

/**
 * Update the last pipe operation if it matches the given callee (used during live
 * direct-manipulation dragging so dragging a fillet/extrude slider updates in-place
 * instead of stacking duplicate pipes!).
 */
export function upsertTrailingPipe(
  source: string,
  callee: string,
  pipeCall: string,
  partName?: string
): string {
  const { program } = parseForma(source);
  const target = findTargetStatement(program, partName);
  if (!target) {
    return appendPipeOperation(source, pipeCall, partName).code;
  }

  const expr =
    target.type === 'PartDecl' || target.type === 'LetDecl'
      ? target.value
      : target.type === 'ExprStmt'
        ? target.expr
        : null;

  if (expr && expr.type === 'PipeExpr' && expr.right.callee === callee) {
    return replaceSpan(source, expr.right.span, pipeCall);
  }

  return appendPipeOperation(source, pipeCall, partName).code;
}

function cleanMm(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 1000) / 1000;
  return Math.abs(rounded) < 1e-4 ? 0 : rounded;
}

function formatTranslateCall(x: number, y: number, z: number): string | null {
  const rx = cleanMm(x);
  const ry = cleanMm(y);
  const rz = cleanMm(z);
  const parts: string[] = [];
  if (rx !== 0) parts.push(`x: ${rx}mm`);
  if (ry !== 0) parts.push(`y: ${ry}mm`);
  if (rz !== 0) parts.push(`z: ${rz}mm`);
  if (parts.length === 0) return null;
  return `translate(${parts.join(', ')})`;
}

function extractStaticTranslateArgs(call: CallExpr): [number, number, number] | null {
  let x = 0;
  let y = 0;
  let z = 0;
  let posIndex = 0;

  for (const arg of call.args) {
    const val = evalStaticNumber(arg.value);
    if (val === null) return null;

    if (arg.name !== undefined) {
      if (arg.name === 'x') x = val;
      else if (arg.name === 'y') y = val;
      else if (arg.name === 'z') z = val;
      else return null;
    } else {
      if (posIndex === 0) x = val;
      else if (posIndex === 1) y = val;
      else if (posIndex === 2) z = val;
      else return null;
      posIndex++;
    }
  }

  return [x, y, z];
}

function offsetToLineCol(source: string, offset: number): { line: number; col: number } {
  let line = 1;
  let lastNl = -1;
  const limit = Math.max(0, Math.min(offset, source.length));
  for (let i = 0; i < limit; i++) {
    if (source.charCodeAt(i) === 10) {
      line++;
      lastNl = i;
    }
  }
  return { line, col: limit - lastNl };
}

function getStatementExpr(stmt: Statement): Expr | null {
  if (stmt.type === 'PartDecl' || stmt.type === 'LetDecl') return stmt.value;
  if (stmt.type === 'ExprStmt') return stmt.expr;
  return null;
}

function makeUniquePartName(
  program: Program,
  baseName: string,
  extraTakenNames: Iterable<string> = []
): string {
  const existingNames = new Set(
    program.statements
      .filter((s): s is PartDecl | LetDecl => s.type === 'PartDecl' || s.type === 'LetDecl')
      .map((s) => s.name)
  );
  for (const name of extraTakenNames) {
    existingNames.add(name);
  }
  const cleanBase = baseName.trim() || 'part';
  let name = cleanBase;
  let n = 2;
  while (existingNames.has(name)) {
    name = `${cleanBase}_${n++}`;
  }
  return name;
}

function findNamedPartOrLet(program: Program, partName: string): PartDecl | LetDecl | null {
  const exactPart = program.statements.find(
    (s): s is PartDecl => s.type === 'PartDecl' && s.name === partName
  );
  if (exactPart) return exactPart;

  const exactLet = program.statements.find(
    (s): s is LetDecl => s.type === 'LetDecl' && s.name === partName
  );
  return exactLet ?? null;
}

function cleanDeg(value: number): number {
  if (!Number.isFinite(value)) return 0;
  // Normalize cleanly into (-180, 180]
  let norm = ((value % 360) + 360) % 360;
  if (norm > 180 + 1e-4) norm -= 360;
  if (Math.abs(norm) < 1e-4 || Math.abs(Math.abs(norm) - 360) < 1e-4) return 0;
  const rounded = Math.round(norm * 1000) / 1000;
  if (Math.abs(rounded) < 1e-4 || Math.abs(Math.abs(rounded) - 360) < 1e-4) return 0;
  if (rounded === -180) return 180;
  return rounded === 0 ? 0 : rounded;
}

function formatRotateCall(x: number, y: number, z: number): string | null {
  const rx = cleanDeg(x);
  const ry = cleanDeg(y);
  const rz = cleanDeg(z);
  const parts: string[] = [];
  if (rx !== 0) parts.push(`x: ${rx}deg`);
  if (ry !== 0) parts.push(`y: ${ry}deg`);
  if (rz !== 0) parts.push(`z: ${rz}deg`);
  if (parts.length === 0) return null;
  return `rotate(${parts.join(', ')})`;
}

function extractStaticAxisName(expr: Expr): 'X' | 'Y' | 'Z' | null {
  let raw: string | null = null;
  if (expr.type === 'StringLiteral') raw = expr.value;
  else if (expr.type === 'IdentExpr') raw = expr.name;
  if (!raw) return null;
  const upper = raw.trim().toUpperCase();
  if (upper === 'X' || upper === 'Y' || upper === 'Z') return upper;
  return null;
}

function extractStaticRotateArgs(call: CallExpr): [number, number, number] | null {
  if (call.args.length === 0) return [0, 0, 0];

  const hasAngleArg = call.args.some((a) => a.name === 'angle' || a.name === 'a');
  const hasAxisArg = call.args.some((a) => a.name === 'axis');
  if (hasAngleArg || hasAxisArg) {
    let angle = 0;
    let axis: 'X' | 'Y' | 'Z' = 'Z';
    let posIndex = 0;

    for (const arg of call.args) {
      if (arg.name === 'angle' || arg.name === 'a') {
        const val = evalStaticNumber(arg.value);
        if (val === null) return null;
        angle = val;
      } else if (arg.name === 'axis') {
        const ax = extractStaticAxisName(arg.value);
        if (!ax) return null;
        axis = ax;
      } else if (arg.name === undefined) {
        if (posIndex === 0) {
          const val = evalStaticNumber(arg.value);
          if (val === null) return null;
          angle = val;
        } else {
          return null;
        }
        posIndex++;
      } else {
        return null;
      }
    }

    if (axis === 'X') return [angle, 0, 0];
    if (axis === 'Y') return [0, angle, 0];
    return [0, 0, angle];
  }

  const hasNamed = call.args.some((a) => a.name !== undefined);
  if (!hasNamed && call.args.length === 1) {
    // Single positional angle rotates around Z axis (matches kernel opRotate)
    const val = evalStaticNumber(call.args[0].value);
    if (val === null) return null;
    return [0, 0, val];
  }

  let x = 0;
  let y = 0;
  let z = 0;
  let posIndex = 0;

  for (const arg of call.args) {
    const val = evalStaticNumber(arg.value);
    if (val === null) return null;

    if (arg.name !== undefined) {
      if (arg.name === 'x') x = val;
      else if (arg.name === 'y') y = val;
      else if (arg.name === 'z') z = val;
      else return null;
    } else {
      if (posIndex === 0) x = val;
      else if (posIndex === 1) y = val;
      else if (posIndex === 2) z = val;
      else return null;
      posIndex++;
    }
  }

  return [x, y, z];
}

interface SourceLine {
  text: string;
  ending: string;
  start: number;
  end: number;
}

function splitLinesPreservingEndings(source: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let i = 0;
  const len = source.length;
  while (i < len) {
    const lineStart = i;
    while (i < len && source.charCodeAt(i) !== 10 && source.charCodeAt(i) !== 13) {
      i++;
    }
    const lineEnd = i;
    let ending = '';
    if (i < len) {
      if (source.charCodeAt(i) === 13 && i + 1 < len && source.charCodeAt(i + 1) === 10) {
        ending = '\r\n';
        i += 2;
      } else {
        ending = source[i];
        i += 1;
      }
    }
    lines.push({
      text: source.slice(lineStart, lineEnd),
      ending,
      start: lineStart,
      end: lineEnd,
    });
  }
  return lines;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function appendPartDeclaration(
  source: string,
  decl: string
): { code: string; insertedSpan: Span } {
  const trimmed = source.trimEnd();
  const sep = trimmed.length > 0 ? '\n\n' : '';
  const start = trimmed.length + sep.length;
  const code = `${trimmed}${sep}${decl}\n`;
  const { line, col } = offsetToLineCol(code, start);
  return {
    code,
    insertedSpan: {
      start,
      end: start + decl.length,
      line,
      col,
    },
  };
}

/**
 * Apply an incremental `(dx, dy, dz)` translation delta (in mm) onto a target part
 * (used when dragging the 3D Move Gizmo). If the target part already ends in a
 * `|> translate(...)` pipe with static numeric arguments, accumulates `(old + delta)`
 * cleanly in-place (omitting zero axes) instead of stacking duplicate pipes.
 */
export function applyTranslateDelta(
  source: string,
  partName: string,
  dx: number,
  dy: number,
  dz: number
): { code: string; insertedSpan: Span } {
  const { program } = parseForma(source);
  const target = findTargetStatement(program, partName);
  const expr = target ? getStatementExpr(target) : null;

  if (expr && expr.type === 'PipeExpr' && expr.right.callee === 'translate') {
    const existing = extractStaticTranslateArgs(expr.right);
    if (existing) {
      const [oldX, oldY, oldZ] = existing;
      const updatedCall = formatTranslateCall(oldX + dx, oldY + dy, oldZ + dz);

      if (!updatedCall) {
        const gap = source.slice(expr.left.span.end, expr.right.span.start);
        const pipeMatch = gap.match(/(?:\r?\n[ \t]*|[ \t]*)\|>\s*$/);
        const removeStart = pipeMatch
          ? expr.right.span.start - pipeMatch[0].length
          : expr.left.span.end;
        const code = source.slice(0, removeStart) + source.slice(expr.right.span.end);
        const { line, col } = offsetToLineCol(code, removeStart);
        return {
          code,
          insertedSpan: { start: removeStart, end: removeStart, line, col },
        };
      }

      const code = replaceSpan(source, expr.right.span, updatedCall);
      return {
        code,
        insertedSpan: {
          start: expr.right.span.start,
          end: expr.right.span.start + updatedCall.length,
          line: expr.right.span.line,
          col: expr.right.span.col,
        },
      };
    }
  }

  const call = formatTranslateCall(dx, dy, dz);
  if (!call) {
    const pos = expr ? expr.span.end : source.length;
    const { line, col } = offsetToLineCol(source, pos);
    return {
      code: source,
      insertedSpan: { start: pos, end: pos, line, col },
    };
  }

  return appendPipeOperation(source, call, partName);
}

/**
 * Insert the extruded 3D result of a 2D sketch into `.forma` source code:
 * - `'new-part'`: appends a uniquely named `part <name> = <exprCode>`
 * - `'add'`: appends `|> union(<exprCode>)` onto `targetPartName` when present
 * - `'cut'`: appends `|> cut(<exprCode>)` onto `targetPartName` when present
 */
export function insertSketchResult(
  source: string,
  exprCode: string,
  mode: 'new-part' | 'add' | 'cut',
  partBaseName: string,
  targetPartName?: string
): { code: string; insertedSpan: Span } {
  const { program } = parseForma(source);
  const cleanExpr = exprCode.trim();

  if ((mode === 'add' || mode === 'cut') && targetPartName) {
    const hasTarget = program.statements.some(
      (s) => (s.type === 'PartDecl' || s.type === 'LetDecl') && s.name === targetPartName
    );
    if (hasTarget) {
      const op = mode === 'add' ? 'union' : 'cut';
      return appendPipeOperation(source, `${op}(${cleanExpr})`, targetPartName);
    }
  }

  const name = makeUniquePartName(program, partBaseName || 'sketch');
  const trimmed = source.trimEnd();
  const sep = trimmed.length > 0 ? '\n\n' : '';
  const decl = `part ${name} = ${cleanExpr}`;
  const start = trimmed.length + sep.length;
  const code = `${trimmed}${sep}${decl}\n`;
  const { line, col } = offsetToLineCol(code, start);

  return {
    code,
    insertedSpan: {
      start,
      end: start + decl.length,
      line,
      col,
    },
  };
}

/**
 * Duplicate a named part cleanly as a parametrically linked copy
 * (`part <name>_copy = <name> |> translate(...)`), or clone its expression
 * directly when `offsetMm` is `[0, 0, 0]`.
 */
export function duplicatePart(
  source: string,
  partName: string,
  offsetMm: [number, number, number] = [20, 0, 0]
): { code: string; newPartName: string; insertedSpan: Span } {
  const { program } = parseForma(source);
  const target = findNamedPartOrLet(program, partName);
  if (!target) {
    const pos = source.length;
    const { line, col } = offsetToLineCol(source, pos);
    return {
      code: source,
      newPartName: '',
      insertedSpan: { start: pos, end: pos, line, col },
    };
  }

  const newPartName = makeUniquePartName(
    program,
    `${partName}_copy`,
    listSuppressedParts(source)
  );
  const translateCall = formatTranslateCall(offsetMm[0], offsetMm[1], offsetMm[2]);
  const decl = translateCall
    ? `part ${newPartName} = ${partName} |> ${translateCall}`
    : `part ${newPartName} = ${source.slice(target.value.span.start, target.value.span.end).trim()}`;

  const { code, insertedSpan } = appendPartDeclaration(source, decl);
  return { code, newPartName, insertedSpan };
}

/**
 * Mirror a named part across the `XY`, `XZ`, or `YZ` plane.
 * - `keepOriginal === true` (default): appends a parametrically linked mirrored copy
 *   `part <name>_mirror = <name> |> mirror(plane: "<plane>")`.
 * - `keepOriginal === false`: appends `|> mirror(plane: "<plane>")` directly onto `partName`.
 */
export function mirrorPart(
  source: string,
  partName: string,
  plane: 'XY' | 'XZ' | 'YZ',
  keepOriginal = true
): { code: string; newPartName?: string; insertedSpan: Span } {
  const { program } = parseForma(source);
  const target = findNamedPartOrLet(program, partName);
  if (!target) {
    const pos = source.length;
    const { line, col } = offsetToLineCol(source, pos);
    return {
      code: source,
      insertedSpan: { start: pos, end: pos, line, col },
    };
  }

  if (!keepOriginal) {
    return appendPipeOperation(source, `mirror(plane: "${plane}")`, partName);
  }

  const newPartName = makeUniquePartName(
    program,
    `${partName}_mirror`,
    listSuppressedParts(source)
  );
  const decl = `part ${newPartName} = ${partName} |> mirror(plane: "${plane}")`;
  const { code, insertedSpan } = appendPartDeclaration(source, decl);
  return { code, newPartName, insertedSpan };
}

/**
 * Apply an incremental `(rxDeg, ryDeg, rzDeg)` rotation delta (in degrees) onto a target part.
 * If the target part already ends in a static `|> rotate(...)` pipe, accumulates
 * `(old + delta)` cleanly in-place (removing the pipe if all axes sum to `0deg` mod 360);
 * otherwise appends a clean `|> rotate(...)` pipe.
 */
export function applyRotateDelta(
  source: string,
  partName: string,
  rxDeg: number,
  ryDeg: number,
  rzDeg: number
): { code: string; insertedSpan: Span } {
  const { program } = parseForma(source);
  const target = findTargetStatement(program, partName);
  const expr = target ? getStatementExpr(target) : null;

  if (expr && expr.type === 'PipeExpr' && expr.right.callee === 'rotate') {
    const existing = extractStaticRotateArgs(expr.right);
    if (existing) {
      const [oldX, oldY, oldZ] = existing;
      const updatedCall = formatRotateCall(oldX + rxDeg, oldY + ryDeg, oldZ + rzDeg);

      if (!updatedCall) {
        const gap = source.slice(expr.left.span.end, expr.right.span.start);
        const pipeMatch = gap.match(/(?:\r?\n[ \t]*|[ \t]*)\|>\s*$/);
        const removeStart = pipeMatch
          ? expr.right.span.start - pipeMatch[0].length
          : expr.left.span.end;
        const code = source.slice(0, removeStart) + source.slice(expr.right.span.end);
        const { line, col } = offsetToLineCol(code, removeStart);
        return {
          code,
          insertedSpan: { start: removeStart, end: removeStart, line, col },
        };
      }

      const code = replaceSpan(source, expr.right.span, updatedCall);
      return {
        code,
        insertedSpan: {
          start: expr.right.span.start,
          end: expr.right.span.start + updatedCall.length,
          line: expr.right.span.line,
          col: expr.right.span.col,
        },
      };
    }
  }

  const call = formatRotateCall(rxDeg, ryDeg, rzDeg);
  if (!call) {
    const pos = expr ? expr.span.end : source.length;
    const { line, col } = offsetToLineCol(source, pos);
    return {
      code: source,
      insertedSpan: { start: pos, end: pos, line, col },
    };
  }

  return appendPipeOperation(source, call, partName);
}

/** List all currently suppressed part names in source appearance order. */
export function listSuppressedParts(source: string): string[] {
  const lines = splitLinesPreservingEndings(source);
  const seen = new Set<string>();
  const names: string[] = [];
  const pattern = /^\s*\/\/ @suppressed:([a-zA-Z_][a-zA-Z0-9_]*)(?: |$)/;

  for (const line of lines) {
    const m = line.text.match(pattern);
    if (m && !seen.has(m[1])) {
      seen.add(m[1]);
      names.push(m[1]);
    }
  }
  return names;
}

/**
 * Toggle SolidWorks-style suppression of a `part <partName> = ...` declaration.
 * Suppressing prefixes every line of the part with `// @suppressed:<name> `;
 * unsuppressing strips that exact prefix to restore the original code byte-for-byte.
 */
export function toggleSuppressPart(
  source: string,
  partName: string
): { code: string; suppressed: boolean } {
  const lines = splitLinesPreservingEndings(source);
  const exactPrefix = `// @suppressed:${partName} `;
  const bareMarker = `// @suppressed:${partName}`;
  const indentedPattern = new RegExp(`^([ \\t]*)${escapeRegExp(bareMarker)}(?: |$)`);

  // Check if any line is currently suppressed for this exact part name
  const hasSuppressed = lines.some(
    (l) =>
      l.text.startsWith(exactPrefix) ||
      l.text === bareMarker ||
      indentedPattern.test(l.text)
  );

  if (hasSuppressed) {
    const nextLines = lines.map((l) => {
      if (l.text.startsWith(exactPrefix)) {
        return { ...l, text: l.text.slice(exactPrefix.length) };
      }
      if (l.text === bareMarker) {
        return { ...l, text: '' };
      }
      if (indentedPattern.test(l.text)) {
        return { ...l, text: l.text.replace(indentedPattern, '$1') };
      }
      return l;
    });
    return {
      code: nextLines.map((l) => l.text + l.ending).join(''),
      suppressed: false,
    };
  }

  const { program } = parseForma(source);
  const decl = program.statements.find(
    (s): s is PartDecl => s.type === 'PartDecl' && s.name === partName
  );
  if (!decl) {
    return { code: source, suppressed: false };
  }

  const spanStart = decl.span.start;
  const spanLastChar = Math.max(spanStart, decl.span.end - 1);

  const nextLines = lines.map((l) => {
    const lineCoversEnd = l.end + l.ending.length;
    const overlaps = l.start <= spanLastChar && lineCoversEnd > spanStart;
    if (!overlaps) return l;
    return { ...l, text: `${exactPrefix}${l.text}` };
  });

  return {
    code: nextLines.map((l) => l.text + l.ending).join(''),
    suppressed: true,
  };
}

/**
 * Returns a clean, minimal blank-canvas `.forma` starter comment.
 */
export function createBlankTemplate(): string {
  return (
    '// Forma — Blank Custom Design\n' +
    '// Press S to Sketch on XY plane, click + Box/Cylinder below, or write .forma code.\n'
  );
}
