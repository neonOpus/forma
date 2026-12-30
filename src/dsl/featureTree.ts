import { CallArg, CallExpr, Expr, PipeExpr, Span, Statement } from './ast';
import { parseForma } from './parser';

export interface FeatureStep {
  id: string;
  label: string;         // e.g. 'box(54mm, 54mm, 8mm)', 'fillet(top, 1.4mm)', 'cut(bolts)'
  op: string;            // callee name e.g. 'box', 'fillet', 'cut', 'shell', 'extrude'
  span: Span;            // exact span of this step in source
  /** Exact span to remove (including leading `\n  |> `) when deleting a pipe step! */
  removableSpan?: Span;
  canDelete: boolean;
}

export interface FeatureTreePart {
  id: string;
  kind: 'part' | 'let' | 'expr';
  name: string;
  span: Span;
  steps: FeatureStep[];  // ordered root-to-leaf pipeline stages!
}

export interface FeatureTreeModel {
  paramsCount: number;
  functions: { name: string; span: Span }[];
  items: FeatureTreePart[];
}

export interface RollbackTarget {
  partName: string;
  /** 0-indexed step index within that part's pipeline (0 = root primitive, N-1 = final feature) */
  stepIndex: number;
  /** Human-readable label of the active rollback step */
  stepLabel?: string;
}

const SCALAR_MATH_FNS = new Set([
  'sin',
  'cos',
  'tan',
  'asin',
  'acos',
  'atan',
  'atan2',
  'sqrt',
  'abs',
  'min',
  'max',
  'floor',
  'ceil',
  'round',
  'pow',
  'clamp',
  'log',
  'exp',
  'sign',
  'deg',
  'rad',
]);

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

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function formatCallArg(arg: CallArg, depth: number): string {
  const val = formatExprCompact(arg.value, depth + 1);
  return arg.name ? `${arg.name}: ${val}` : val;
}

function formatCallCompact(call: CallExpr, depth: number): string {
  if (call.args.length === 0) return `${call.callee}()`;
  const formattedArgs = call.args.map((arg) => formatCallArg(arg, depth));
  const full = `${call.callee}(${formattedArgs.join(', ')})`;
  const maxLen = depth === 0 ? 58 : 30;
  if (full.length <= maxLen) return full;

  // Progressively include as many arguments as fit cleanly
  let built = `${call.callee}(`;
  for (let i = 0; i < formattedArgs.length; i++) {
    const piece = (i > 0 ? ', ' : '') + formattedArgs[i];
    if (built.length + piece.length + 3 > maxLen) {
      if (i === 0) {
        const room = Math.max(6, maxLen - built.length - 2);
        return `${built}${truncateText(formattedArgs[0], room)})`;
      }
      return `${built}, …)`;
    }
    built += piece;
  }
  return `${built})`;
}

function formatExprCompact(expr: Expr, depth = 0): string {
  switch (expr.type) {
    case 'NumberLiteral':
      return expr.raw;
    case 'StringLiteral':
      return `"${expr.value}"`;
    case 'BoolLiteral':
      return expr.value ? 'true' : 'false';
    case 'IdentExpr':
      return expr.name;
    case 'SelectorExpr':
      return `@${expr.kind}(${expr.index})`;
    case 'UnaryExpr':
      return `${expr.op}${formatExprCompact(expr.operand, depth + 1)}`;
    case 'BinaryExpr':
      return `${formatExprCompact(expr.left, depth + 1)} ${expr.op} ${formatExprCompact(expr.right, depth + 1)}`;
    case 'MemberExpr':
      return `${formatExprCompact(expr.object, depth + 1)}.${expr.property}`;
    case 'ArrayExpr': {
      if (expr.elements.length === 0) return '[]';
      const allPointPairs =
        expr.elements.length > 2 &&
        expr.elements.every((el) => el.type === 'ArrayExpr' && el.elements.length === 2);
      if (allPointPairs) {
        return `[${expr.elements.length} pts]`;
      }
      if (expr.elements.length <= 3 && depth <= 2) {
        return `[${expr.elements.map((el) => formatExprCompact(el, depth + 1)).join(', ')}]`;
      }
      return `[${expr.elements.length} items]`;
    }
    case 'CallExpr':
      return formatCallCompact(expr, depth);
    case 'PipeExpr': {
      const { root, pipes } = unwindPipe(expr);
      const rootStr = formatExprCompact(root, depth + 1);
      if (pipes.length === 0) return rootStr;
      return truncateText(`${rootStr} |> ${pipes[0].right.callee}(…)`, depth === 0 ? 58 : 30);
    }
    case 'ForExpr':
      return `for ${expr.variable} in ${formatExprCompact(expr.start, depth + 1)}..${formatExprCompact(expr.end, depth + 1)}`;
    case 'IfExpr':
      return `if ${truncateText(formatExprCompact(expr.condition, depth + 1), 32)}`;
    case 'BlockExpr':
      return `{ ${expr.statements.length} stmts }`;
  }
}

function getExprOp(expr: Expr): string {
  switch (expr.type) {
    case 'CallExpr':
      return expr.callee;
    case 'IdentExpr':
      return 'ref';
    case 'ForExpr':
      return 'for';
    case 'IfExpr':
      return 'if';
    case 'BlockExpr':
      return 'block';
    default:
      return 'expr';
  }
}

function isGeometryLikeExpr(expr: Expr): boolean {
  switch (expr.type) {
    case 'PipeExpr':
    case 'ForExpr':
    case 'IfExpr':
    case 'BlockExpr':
    case 'IdentExpr':
      return true;
    case 'CallExpr':
      return !SCALAR_MATH_FNS.has(expr.callee);
    default:
      return false;
  }
}

function unwindPipe(expr: Expr): { root: Expr; pipes: PipeExpr[] } {
  const pipes: PipeExpr[] = [];
  let cur: Expr = expr;
  while (cur.type === 'PipeExpr') {
    pipes.push(cur);
    cur = cur.left;
  }
  pipes.reverse();
  return { root: cur, pipes };
}

/**
 * Find the offset of `|>` inside the source gap between `pipe.left.span.end`
 * and `pipe.right.span.start`, ignoring any line (`//`) or block comments.
 */
function findPipeOperatorInGap(gap: string): number {
  let i = 0;
  const len = gap.length;
  while (i < len) {
    const ch = gap[i];
    const next = i + 1 < len ? gap[i + 1] : '';

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && gap[i] !== '\n') i++;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < len && !(gap[i] === '*' && gap[i + 1] === '/')) i++;
      i = Math.min(len, i + 2);
      continue;
    }

    if (ch === '|' && next === '>') {
      return i;
    }

    i++;
  }
  return -1;
}

/**
 * Compute the exact removable span for a piped stage (`|> callee(...)`),
 * including its leading newline/indentation (for multiline pipes) or leading
 * horizontal space (for inline pipes), while preserving comments on previous lines.
 */
function computeRemovableSpan(source: string, pipe: PipeExpr): Span | undefined {
  const leftEnd = pipe.left.span.end;
  const rightStart = pipe.right.span.start;
  const rightEnd = pipe.right.span.end;

  if (leftEnd < 0 || rightStart < leftEnd || rightEnd > source.length) {
    return undefined;
  }

  const gap = source.slice(leftEnd, rightStart);
  const pipeIdx = findPipeOperatorInGap(gap);
  if (pipeIdx === -1) return undefined;

  const beforePipe = gap.slice(0, pipeIdx);
  let removeStart = leftEnd + pipeIdx;
  let startedAtNewline = false;

  const nlMatch = beforePipe.match(/\r?\n[ \t]*$/);
  if (nlMatch) {
    removeStart -= nlMatch[0].length;
    startedAtNewline = true;
  } else {
    const wsMatch = beforePipe.match(/[ \t]+$/);
    if (wsMatch) {
      removeStart -= wsMatch[0].length;
    }
  }

  let removeEnd = rightEnd;
  if (startedAtNewline) {
    // If this piped step sits alone on its line (with optional trailing spaces or inline comment),
    // also remove that trailing content so no orphaned comment attaches to the previous stage.
    const rest = source.slice(rightEnd);
    const trailingLineMatch = rest.match(/^[ \t]*(?:\/\/[^\r\n]*)?(?=\r?\n|$)/);
    if (trailingLineMatch) {
      removeEnd += trailingLineMatch[0].length;
    }
  }

  const { line, col } = offsetToLineCol(source, removeStart);
  return { start: removeStart, end: removeEnd, line, col };
}

function buildStepsForExpr(source: string, expr: Expr, partId: string): FeatureStep[] {
  const { root, pipes } = unwindPipe(expr);
  const steps: FeatureStep[] = [];

  const rootOp = getExprOp(root);
  steps.push({
    id: `${partId}:step:0:${rootOp}:${root.span.start}`,
    label: formatExprCompact(root, 0),
    op: rootOp,
    span: root.span,
    canDelete: false,
  });

  pipes.forEach((pipe, idx) => {
    const call = pipe.right;
    const removableSpan = computeRemovableSpan(source, pipe);
    steps.push({
      id: `${partId}:step:${idx + 1}:${call.callee}:${call.span.start}`,
      label: formatExprCompact(call, 0),
      op: call.callee,
      span: call.span,
      removableSpan,
      canDelete: removableSpan !== undefined,
    });
  });

  return steps;
}

function resolveExprStmtName(expr: Expr, exprIndex: number): string {
  const { root } = unwindPipe(expr);
  const op = getExprOp(root);
  if (op !== 'expr' && op !== 'ref') {
    return exprIndex === 1 ? op : `${op}_${exprIndex}`;
  }
  return exprIndex === 1 ? 'solid' : `solid_${exprIndex}`;
}

/**
 * Parse a `.forma` script and extract a SolidWorks/Onshape-style Feature History Tree
 * with ordered root-to-leaf pipeline steps and surgical removal spans.
 */
export function buildFeatureTree(source: string): FeatureTreeModel {
  const { program } = parseForma(source);

  let paramsCount = 0;
  const functions: { name: string; span: Span }[] = [];
  const items: FeatureTreePart[] = [];
  let exprCounter = 0;

  program.statements.forEach((stmt: Statement, stmtIdx: number) => {
    switch (stmt.type) {
      case 'ParamDecl': {
        paramsCount++;
        break;
      }
      case 'FnDecl': {
        functions.push({ name: stmt.name, span: stmt.span });
        break;
      }
      case 'PartDecl': {
        const id = `part:${stmt.name}:${stmtIdx}`;
        items.push({
          id,
          kind: 'part',
          name: stmt.name,
          span: stmt.span,
          steps: buildStepsForExpr(source, stmt.value, id),
        });
        break;
      }
      case 'LetDecl': {
        if (!isGeometryLikeExpr(stmt.value)) break;
        const id = `let:${stmt.name}:${stmtIdx}`;
        items.push({
          id,
          kind: 'let',
          name: stmt.name,
          span: stmt.span,
          steps: buildStepsForExpr(source, stmt.value, id),
        });
        break;
      }
      case 'ExprStmt': {
        if (!isGeometryLikeExpr(stmt.expr)) break;
        exprCounter++;
        const name = resolveExprStmtName(stmt.expr, exprCounter);
        const id = `expr:${name}:${stmtIdx}`;
        items.push({
          id,
          kind: 'expr',
          name,
          span: stmt.span,
          steps: buildStepsForExpr(source, stmt.expr, id),
        });
        break;
      }
    }
  });

  return {
    paramsCount,
    functions,
    items,
  };
}

/**
 * Surgically delete a single piped feature step from `.forma` source code
 * without disturbing surrounding pipeline stages, sibling parts, or comments.
 */
export function deleteFeatureStep(source: string, step: FeatureStep): string {
  if (!step.canDelete || !step.removableSpan) {
    return source;
  }
  const { start, end } = step.removableSpan;
  if (start < 0 || end < start || end > source.length) {
    return source;
  }
  return source.slice(0, start) + source.slice(end);
}

/**
 * Surgically delete an entire `part`, helper `let`, or standalone geometry expression
 * from `.forma` source code while preserving sibling parts, comments, and clean spacing.
 */
export function deleteTreePart(source: string, item: FeatureTreePart): string {
  const { start, end } = item.span;
  if (start < 0 || end < start || end > source.length) {
    return source;
  }

  // Locate the line start preceding `start`
  let lineStart = start;
  while (lineStart > 0 && source[lineStart - 1] !== '\n') {
    lineStart--;
  }
  const prefixOnStartLine = source.slice(lineStart, start);
  const ownsStartOfLine = /^[ \t]*$/.test(prefixOnStartLine);

  // Inspect remainder of the ending line
  const afterEnd = source.slice(end);
  const endLineMatch = afterEnd.match(/^[ \t]*(?:;[ \t]*)?(?:\/\/[^\r\n]*)?(\r?\n|$)/);
  const ownsEndOfLine = endLineMatch !== null;

  if (!ownsStartOfLine || !ownsEndOfLine) {
    // Inline / semicolon-separated statement on a shared line: remove only the statement
    let removeStart = start;
    let removeEnd = end;
    const semiAfter = source.slice(removeEnd).match(/^[ \t]*;[ \t]*/);
    if (semiAfter) {
      removeEnd += semiAfter[0].length;
    } else {
      const semiBefore = source.slice(lineStart, removeStart).match(/[ \t]*;[ \t]*$/);
      if (semiBefore) {
        removeStart -= semiBefore[0].length;
      }
    }
    return source.slice(0, removeStart) + source.slice(removeEnd);
  }

  let removeStart = lineStart;
  const removeEnd = end + endLineMatch[0].length;

  // If the statement is at EOF without a trailing newline and has a preceding newline, consume it
  if (endLineMatch[1] === '' && removeStart > 0 && source[removeStart - 1] === '\n') {
    removeStart -= 1;
    if (removeStart > 0 && source[removeStart - 1] === '\r') {
      removeStart -= 1;
    }
  }

  let before = source.slice(0, removeStart);
  let after = source.slice(removeEnd);

  // Collapse excess blank lines created at the splice boundary without disturbing other code
  if (before.length === 0) {
    after = after.replace(/^\r?\n/, '');
  } else if (after.length === 0) {
    before = before.replace(/(?:\r?\n){2,}$/, '\n');
  } else if (/(?:\r?\n){2}$/.test(before) && /^\r?\n/.test(after)) {
    after = after.replace(/^\r?\n/, '');
  }

  return before + after;
}

/**
 * Check whether a source gap contains only whitespace and comments (`//` or `/* ... *\/`).
 */
function isWhitespaceOrCommentsOnly(gap: string): boolean {
  let i = 0;
  const len = gap.length;
  while (i < len) {
    const ch = gap[i];
    const next = i + 1 < len ? gap[i + 1] : '';

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && gap[i] !== '\n') i++;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < len && !(gap[i] === '*' && gap[i + 1] === '/')) i++;
      i = Math.min(len, i + 2);
      continue;
    }

    return false;
  }
  return true;
}

/**
 * Non-destructively slice trailing pipe operations after `target.stepIndex` for
 * the named part so the CAD kernel can preview an earlier point in parametric
 * history while leaving the user's real source code and all sibling parts intact.
 */
export function buildRolledBackSource(source: string, target: RollbackTarget): string {
  const model = buildFeatureTree(source);

  const item =
    model.items.find((it) => it.kind === 'part' && it.name === target.partName) ??
    model.items.find((it) => it.kind === 'expr' && it.name === target.partName);

  if (!item) return source;
  if (!Number.isInteger(target.stepIndex) || target.stepIndex < 0) return source;
  if (target.stepIndex >= item.steps.length - 1) return source;

  const firstRemoved = item.steps[target.stepIndex + 1];
  const lastRemoved = item.steps[item.steps.length - 1];
  if (!firstRemoved?.removableSpan) return source;

  // Verify no structural tokens (such as `)` closing a parenthesized inner pipe)
  // sit in the gaps between removed steps before doing a single contiguous slice.
  let canContiguousSlice = true;
  for (let i = target.stepIndex + 1; i < item.steps.length - 1; i++) {
    const curEnd = item.steps[i].span.end;
    const nextStart = item.steps[i + 1].removableSpan?.start;
    if (nextStart === undefined || nextStart < curEnd) {
      canContiguousSlice = false;
      break;
    }
    if (!isWhitespaceOrCommentsOnly(source.slice(curEnd, nextStart))) {
      canContiguousSlice = false;
      break;
    }
  }

  if (canContiguousSlice) {
    const sliceStart = firstRemoved.removableSpan.start;
    const sliceEnd = lastRemoved.removableSpan?.end ?? lastRemoved.span.end;
    if (sliceStart < 0 || sliceEnd < sliceStart || sliceEnd > source.length) {
      return source;
    }
    return source.slice(0, sliceStart) + source.slice(sliceEnd);
  }

  // Fallback for parenthesized inner pipes like `(box(...) |> fillet(...)) |> color(...)`:
  // remove each trailing piped step individually right-to-left so closing `)` stays intact.
  let result = source;
  for (let i = item.steps.length - 1; i > target.stepIndex; i--) {
    const span = item.steps[i].removableSpan;
    if (!span || span.start < 0 || span.end < span.start || span.end > result.length) {
      return source;
    }
    result = result.slice(0, span.start) + result.slice(span.end);
  }
  return result;
}
