import {
  CallArg,
  CallExpr,
  Expr,
  FnDecl,
  LetDecl,
  PartDecl,
  PipeExpr,
  Span,
  Statement,
  normalizeUnit,
} from './ast';
import { buildFeatureTree } from './featureTree';
import { parseForma } from './parser';
import {
  appendPipeOperation,
  listSuppressedParts,
  replaceSpan,
} from './rewriter';
import type { DfmReport } from '../analysis/dfm';
import {
  getMaterialSpec,
  resolveMaterialSpec,
  type MaterialId,
} from '../analysis/materials';
import type { TessellatedPart } from '../kernel/types';

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export type MateOpKind = 'sit_on' | 'align_xy' | 'mate_center' | 'mate_flush';

export type MateFace = 'top' | 'bottom' | 'left' | 'right' | 'front' | 'back';

export type ExplodeMode = 'radial' | 'z' | 'x' | 'y';

export interface ParsedMate {
  id: string;
  partName: string;
  anchorName: string;
  kind: MateOpKind;
  face?: MateFace;
  offsetMm?: number;
  dxMm?: number;
  dyMm?: number;
  rawCall: string;
  span: Span;
  removableSpan: Span;
}

export type DofStatus = 'grounded' | 'constrained' | 'partial' | 'floating';

export interface AssemblyComponentInfo {
  name: string;
  line: number;
  span: Span;
  suppressed: boolean;
  grounded: boolean;
  material?: string;
  dofStatus: DofStatus;
  dofCount: number;
  constrainedAxes: string[];
  matesOut: ParsedMate[];
  matesInCount: number;
}

export interface AssemblyModel {
  components: AssemblyComponentInfo[];
  mates: ParsedMate[];
  groundedParts: Set<string>;
  suppressedParts: string[];
}

export interface AddMateSpec {
  movingPart: string;
  anchorPart: string;
  kind: MateOpKind;
  face?: MateFace;
  offsetMm?: number;
  dxMm?: number;
  dyMm?: number;
}

export interface AddMateResult {
  code: string;
  reordered: boolean;
  pipeCall: string;
  error?: string;
}

export interface BomRow {
  itemNumber: number;
  partName: string;
  partNames: string[];
  qty: number;
  materialId: MaterialId;
  materialName: string;
  materialShortName: string;
  sizeMm: [number, number, number];
  dimsFormatted: string;
  volumeCm3: number;
  unitMassGrams: number;
  totalMassGrams: number;
  unitCostUsd: number;
  totalCostUsd: number;
  color: string;
}

// ---------------------------------------------------------------------------
// Constants & Line Helpers
// ---------------------------------------------------------------------------

const VALID_MATE_FACES = new Set<MateFace>([
  'top',
  'bottom',
  'left',
  'right',
  'front',
  'back',
]);

const ANCHOR_ARG_NAMES = ['anchor', 'on', 'target', 'to', 'ref'];
const FACE_ARG_NAMES = ['face', 'side', 'dir', 'direction'];
const SIT_ON_OFFSET_ARG_NAMES = ['offset', 'gap', 'clearance', 'dz', 'z'];
const FLUSH_OFFSET_ARG_NAMES = ['offset', 'gap', 'clearance'];
const MATERIAL_ARG_NAMES = ['material', 'mat', 'id', 'name', 'm'];

const GROUND_LINE_RE =
  /^([ \t]*\/\/\s*@ground\s+)([a-zA-Z_][a-zA-Z0-9_]*(?:\s*,\s*[a-zA-Z_][a-zA-Z0-9_]*)*)([ \t]*(?:\/\/.*)?)$/i;
const ASSERT_LINE_RE = /^\s*\/\/\s*@assert\b/i;
const CONFIG_LINE_RE = /^\s*\/\/\s*@config\b/i;
const COMMENT_LINE_RE = /^\s*\/\//;
const SUPPRESSED_LINE_RE = /^\s*\/\/ @suppressed:([a-zA-Z_][a-zA-Z0-9_]*)(?: |$)/;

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

function joinLines(lines: SourceLine[]): string {
  return lines.map((l) => l.text + l.ending).join('');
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

function cleanMm(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 1000) / 1000;
  return Math.abs(rounded) < 1e-4 ? 0 : rounded;
}

// ---------------------------------------------------------------------------
// AST Expression & Pipe Helpers
// ---------------------------------------------------------------------------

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

function evalStaticNumber(expr: Expr): number | null {
  switch (expr.type) {
    case 'NumberLiteral':
      return normalizeUnit(expr.value, expr.unit);
    case 'UnaryExpr': {
      if (expr.op !== '-') return null;
      const inner = evalStaticNumber(expr.operand);
      return inner === null ? null : -inner;
    }
    case 'BinaryExpr': {
      const l = evalStaticNumber(expr.left);
      const r = evalStaticNumber(expr.right);
      if (l === null || r === null) return null;
      switch (expr.op) {
        case '+':
          return l + r;
        case '-':
          return l - r;
        case '*':
          return l * r;
        case '/':
          return Math.abs(r) > 1e-12 ? l / r : null;
        default:
          return null;
      }
    }
    default:
      return null;
  }
}

function extractKeywordOrString(expr: Expr): string | null {
  if (expr.type === 'StringLiteral') return expr.value;
  if (expr.type === 'IdentExpr') return expr.name;
  return null;
}

function extractAnchorIdentifier(expr: Expr, source: string): string | null {
  if (expr.type === 'IdentExpr') return expr.name;
  if (expr.type === 'MemberExpr') {
    const obj = extractAnchorIdentifier(expr.object, source);
    return obj ? `${obj}.${expr.property}` : null;
  }
  if (expr.type === 'StringLiteral') return expr.value.trim() || null;
  const raw = source.slice(expr.span.start, expr.span.end).trim();
  return raw.length > 0 ? raw : null;
}

function findNamedOrPositionalArg(
  args: CallArg[],
  names: readonly string[],
  positionalIndex: number
): CallArg | undefined {
  for (const arg of args) {
    if (arg.name && names.includes(arg.name)) {
      return arg;
    }
  }
  if (positionalIndex < 0) return undefined;
  let pos = 0;
  for (const arg of args) {
    if (arg.name === undefined) {
      if (pos === positionalIndex) return arg;
      pos++;
    }
  }
  return undefined;
}

function hasAnyNamedArg(args: CallArg[], names: readonly string[]): boolean {
  return args.some((a) => a.name !== undefined && names.includes(a.name));
}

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

function computeRemovableSpan(source: string, pipe: PipeExpr): Span {
  const leftEnd = pipe.left.span.end;
  const rightStart = pipe.right.span.start;
  const rightEnd = pipe.right.span.end;

  if (leftEnd < 0 || rightStart < leftEnd || rightEnd > source.length) {
    return pipe.right.span;
  }

  const gap = source.slice(leftEnd, rightStart);
  const pipeIdx = findPipeOperatorInGap(gap);
  if (pipeIdx === -1) return pipe.right.span;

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
    const rest = source.slice(rightEnd);
    const trailingLineMatch = rest.match(/^[ \t]*(?:\/\/[^\r\n]*)?(?=\r?\n|$)/);
    if (trailingLineMatch) {
      removeEnd += trailingLineMatch[0].length;
    }
  }

  const { line, col } = offsetToLineCol(source, removeStart);
  return { start: removeStart, end: removeEnd, line, col };
}

function normalizeMateKind(callee: string): MateOpKind | null {
  switch (callee) {
    case 'sit_on':
    case 'mate_top':
      return 'sit_on';
    case 'align_xy':
    case 'mate_concentric':
      return 'align_xy';
    case 'mate_center':
      return 'mate_center';
    case 'mate_flush':
      return 'mate_flush';
    default:
      return null;
  }
}

function parseMatePipeCall(
  source: string,
  partName: string,
  pipe: PipeExpr,
  stepIdx: number,
  treeRemovableByStart: Map<number, Span>
): ParsedMate | null {
  const call = pipe.right;
  const kind = normalizeMateKind(call.callee);
  if (!kind) return null;

  const hasNamedAnchor = hasAnyNamedArg(call.args, ANCHOR_ARG_NAMES);
  const anchorArg = findNamedOrPositionalArg(call.args, ANCHOR_ARG_NAMES, 0);
  if (!anchorArg) return null;

  const anchorName = extractAnchorIdentifier(anchorArg.value, source);
  if (!anchorName) return null;

  let face: MateFace | undefined;
  let offsetMm: number | undefined;
  let dxMm: number | undefined;
  let dyMm: number | undefined;

  if (kind === 'sit_on') {
    const offsetPos = hasNamedAnchor ? 0 : 1;
    const offsetArg = findNamedOrPositionalArg(call.args, SIT_ON_OFFSET_ARG_NAMES, offsetPos);
    if (offsetArg) {
      const val = evalStaticNumber(offsetArg.value);
      if (val !== null) offsetMm = cleanMm(val);
    }
  } else if (kind === 'align_xy') {
    const dxArg = findNamedOrPositionalArg(call.args, ['dx', 'x'], -1);
    const dyArg = findNamedOrPositionalArg(call.args, ['dy', 'y'], -1);
    if (dxArg) {
      const val = evalStaticNumber(dxArg.value);
      if (val !== null) dxMm = cleanMm(val);
    }
    if (dyArg) {
      const val = evalStaticNumber(dyArg.value);
      if (val !== null) dyMm = cleanMm(val);
    }
  } else if (kind === 'mate_flush') {
    const hasNamedFace = hasAnyNamedArg(call.args, FACE_ARG_NAMES);
    const facePos = hasNamedAnchor ? 0 : 1;
    const faceArg = findNamedOrPositionalArg(call.args, FACE_ARG_NAMES, facePos);
    const rawFace = faceArg ? extractKeywordOrString(faceArg.value)?.trim().toLowerCase() : null;
    face =
      rawFace && VALID_MATE_FACES.has(rawFace as MateFace)
        ? (rawFace as MateFace)
        : 'top';

    const offsetPos = (hasNamedAnchor ? 0 : 1) + (hasNamedFace ? 0 : 1);
    const offsetArg = findNamedOrPositionalArg(call.args, FLUSH_OFFSET_ARG_NAMES, offsetPos);
    if (offsetArg) {
      const val = evalStaticNumber(offsetArg.value);
      if (val !== null) offsetMm = cleanMm(val);
    }
  }

  const removableSpan =
    treeRemovableByStart.get(call.span.start) ?? computeRemovableSpan(source, pipe);

  return {
    id: `mate:${partName}:${stepIdx}:${kind}:${call.span.start}`,
    partName,
    anchorName,
    kind,
    face,
    offsetMm,
    dxMm,
    dyMm,
    rawCall: source.slice(call.span.start, call.span.end),
    span: call.span,
    removableSpan,
  };
}

function extractMaterialFromPipes(pipes: PipeExpr[]): string | undefined {
  let found: string | undefined;
  for (const pipe of pipes) {
    if (pipe.right.callee !== 'material') continue;
    const arg = findNamedOrPositionalArg(pipe.right.args, MATERIAL_ARG_NAMES, 0);
    if (!arg) continue;
    const raw = extractKeywordOrString(arg.value)?.trim();
    if (!raw) continue;
    const spec = resolveMaterialSpec(raw);
    found = spec ? spec.id : raw;
  }
  return found;
}

// ---------------------------------------------------------------------------
// Grounding Annotation Parsing & Toggling
// ---------------------------------------------------------------------------

function extractGroundedParts(source: string): Set<string> {
  const grounded = new Set<string>();
  const lines = splitLinesPreservingEndings(source);
  for (const line of lines) {
    const match = line.text.match(GROUND_LINE_RE);
    if (!match) continue;
    const names = match[2]
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    for (const name of names) {
      grounded.add(name);
    }
  }
  return grounded;
}

/**
 * Toggle a declarative `// @ground <partName>` annotation cleanly in `.forma` source code.
 */
export function toggleGroundPart(
  source: string,
  partName: string
): { code: string; grounded: boolean } {
  const target = partName.trim();
  if (!target) {
    return { code: source, grounded: false };
  }

  const lines = splitLinesPreservingEndings(source);
  const eol = source.includes('\r\n') ? '\r\n' : '\n';

  // First check if `target` is already grounded on any line and remove it cleanly.
  let removed = false;
  const remainingLines: SourceLine[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = line.text.match(GROUND_LINE_RE);
    if (!match) {
      remainingLines.push(line);
      continue;
    }

    const prefix = match[1];
    const rawNames = match[2]
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const trailing = match[3] ?? '';

    if (!rawNames.includes(target)) {
      remainingLines.push(line);
      continue;
    }

    removed = true;
    const filtered = rawNames.filter((n) => n !== target);
    if (filtered.length > 0) {
      remainingLines.push({
        ...line,
        text: `${prefix}${filtered.join(', ')}${trailing}`,
      });
    } else if (i === lines.length - 1 && line.ending === '' && remainingLines.length > 0) {
      // Removing a trailing line that lacked a final newline: avoid introducing a stray blank line
      const prev = remainingLines[remainingLines.length - 1];
      remainingLines[remainingLines.length - 1] = { ...prev, ending: '' };
    }
  }

  if (removed) {
    return {
      code: joinLines(remainingLines),
      grounded: false,
    };
  }

  // Not yet grounded: insert `// @ground <partName>` cleanly in the top annotation block.
  const annotationText = `// @ground ${target}`;

  if (source.trim().length === 0) {
    return {
      code: `${annotationText}${eol}`,
      grounded: true,
    };
  }

  let lastGroundIdx = -1;
  let lastMetaIdx = -1;
  let leadingCommentEnd = 0;
  let inLeadingComments = true;

  for (let i = 0; i < lines.length; i++) {
    const txt = lines[i].text;
    if (GROUND_LINE_RE.test(txt)) {
      lastGroundIdx = i;
    } else if (ASSERT_LINE_RE.test(txt) || CONFIG_LINE_RE.test(txt)) {
      lastMetaIdx = i;
    }

    if (inLeadingComments) {
      if (COMMENT_LINE_RE.test(txt)) {
        leadingCommentEnd = i + 1;
      } else {
        inLeadingComments = false;
      }
    }
  }

  let insertIdx: number;
  if (lastGroundIdx >= 0) {
    insertIdx = lastGroundIdx + 1;
  } else if (lastMetaIdx >= 0) {
    insertIdx = lastMetaIdx + 1;
  } else if (leadingCommentEnd > 0) {
    insertIdx = leadingCommentEnd;
  } else {
    insertIdx = 0;
  }

  if (insertIdx === lines.length && lines.length > 0 && lines[lines.length - 1].ending === '') {
    lines[lines.length - 1] = { ...lines[lines.length - 1], ending: eol };
    lines.push({ text: annotationText, ending: '', start: 0, end: 0 });
  } else {
    lines.splice(insertIdx, 0, { text: annotationText, ending: eol, start: 0, end: 0 });
  }

  return {
    code: joinLines(lines),
    grounded: true,
  };
}

// ---------------------------------------------------------------------------
// DOF Analysis & Assembly Model Extraction
// ---------------------------------------------------------------------------

function computePartDof(
  grounded: boolean,
  matesOut: ParsedMate[]
): { dofStatus: DofStatus; dofCount: number; constrainedAxes: string[] } {
  if (grounded) {
    return {
      dofStatus: 'grounded',
      dofCount: 0,
      constrainedAxes: ['X', 'Y', 'Z', 'Rx', 'Ry', 'Rz'],
    };
  }

  let lockX = false;
  let lockY = false;
  let lockZ = false;
  let hasFlushPlane = false;
  let hasAlignXY = false;

  for (const mate of matesOut) {
    switch (mate.kind) {
      case 'sit_on':
        lockZ = true;
        hasFlushPlane = true;
        break;
      case 'align_xy':
        lockX = true;
        lockY = true;
        hasAlignXY = true;
        break;
      case 'mate_center':
        lockX = true;
        lockY = true;
        lockZ = true;
        break;
      case 'mate_flush': {
        hasFlushPlane = true;
        const face = mate.face ?? 'top';
        if (face === 'top' || face === 'bottom') lockZ = true;
        else if (face === 'left' || face === 'right') lockX = true;
        else if (face === 'front' || face === 'back') lockY = true;
        break;
      }
    }
  }

  const constrainedAxes: string[] = [];
  if (lockX) constrainedAxes.push('X');
  if (lockY) constrainedAxes.push('Y');
  if (lockZ) constrainedAxes.push('Z');

  if (constrainedAxes.length === 0) {
    return {
      dofStatus: 'floating',
      dofCount: 6,
      constrainedAxes,
    };
  }

  if (lockX && lockY && lockZ) {
    return {
      dofStatus: 'constrained',
      dofCount: 0,
      constrainedAxes,
    };
  }

  // Partial constraint kinematics:
  // - Single planar mate (1 translational axis): locks 1 translation + 2 tilts -> 3 DOF remaining
  // - Concentric XY mate only (2 translational axes): locks X, Y + 2 tilts -> 2 DOF remaining (Z slide + Rz spin)
  // - Two orthogonal planar flush mates (2 translational axes): locks 2 translations + all 3 rotations -> 1 DOF remaining
  let dofCount: number;
  if (constrainedAxes.length === 1) {
    dofCount = 3;
  } else {
    dofCount = hasAlignXY && !hasFlushPlane ? 2 : 1;
  }

  return {
    dofStatus: 'partial',
    dofCount,
    constrainedAxes,
  };
}

function findSuppressedPartSpans(source: string): Map<string, { line: number; span: Span }> {
  const lines = splitLinesPreservingEndings(source);
  const map = new Map<string, { line: number; span: Span }>();

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].text.match(SUPPRESSED_LINE_RE);
    if (!m) continue;
    const name = m[1];
    const existing = map.get(name);
    if (!existing) {
      map.set(name, {
        line: i + 1,
        span: {
          start: lines[i].start,
          end: lines[i].end,
          line: i + 1,
          col: 1,
        },
      });
    } else {
      existing.span = {
        ...existing.span,
        end: lines[i].end,
      };
    }
  }

  return map;
}

/**
 * Extract the complete declarative Assembly Model from a `.forma` script:
 * active + suppressed components, grounding annotations, persistent pipe mates,
 * material assignments, and per-part Degrees-of-Freedom (DOF) status.
 */
export function extractAssemblyModel(source: string): AssemblyModel {
  const { program } = parseForma(source);
  const tree = buildFeatureTree(source);
  const groundedParts = extractGroundedParts(source);
  const suppressedParts = listSuppressedParts(source);
  const suppressedSpans = findSuppressedPartSpans(source);

  // Index feature tree removableSpans by step start offset for exact pipe removal boundaries
  const treeRemovableByStart = new Map<number, Span>();
  for (const item of tree.items) {
    for (const step of item.steps) {
      if (step.removableSpan) {
        treeRemovableByStart.set(step.span.start, step.removableSpan);
      }
    }
  }

  const allMates: ParsedMate[] = [];
  const components: AssemblyComponentInfo[] = [];
  const activeNames = new Set<string>();

  for (const stmt of program.statements) {
    if (stmt.type !== 'PartDecl') continue;

    activeNames.add(stmt.name);
    const { pipes } = unwindPipe(stmt.value);
    const matesOut: ParsedMate[] = [];

    pipes.forEach((pipe, idx) => {
      const parsed = parseMatePipeCall(
        source,
        stmt.name,
        pipe,
        idx + 1,
        treeRemovableByStart
      );
      if (parsed) {
        matesOut.push(parsed);
        allMates.push(parsed);
      }
    });

    const grounded = groundedParts.has(stmt.name);
    const material = extractMaterialFromPipes(pipes);
    const { dofStatus, dofCount, constrainedAxes } = computePartDof(grounded, matesOut);

    components.push({
      name: stmt.name,
      line: stmt.span.line,
      span: stmt.span,
      suppressed: false,
      grounded,
      material,
      dofStatus,
      dofCount,
      constrainedAxes,
      matesOut,
      matesInCount: 0,
    });
  }

  // Include suppressed parts as suppressed components so UI & tooling see the complete assembly
  for (const name of suppressedParts) {
    if (activeNames.has(name)) continue;
    const loc = suppressedSpans.get(name) ?? {
      line: 1,
      span: { start: 0, end: 0, line: 1, col: 1 },
    };
    const grounded = groundedParts.has(name);
    const { dofStatus, dofCount, constrainedAxes } = computePartDof(grounded, []);
    components.push({
      name,
      line: loc.line,
      span: loc.span,
      suppressed: true,
      grounded,
      dofStatus,
      dofCount,
      constrainedAxes,
      matesOut: [],
      matesInCount: 0,
    });
  }

  // Keep components ordered by source position
  components.sort((a, b) => a.span.start - b.span.start);

  // Tally incoming mate anchor references per component
  const incomingCounts = new Map<string, number>();
  for (const mate of allMates) {
    incomingCounts.set(mate.anchorName, (incomingCounts.get(mate.anchorName) ?? 0) + 1);
  }
  for (const comp of components) {
    comp.matesInCount = incomingCounts.get(comp.name) ?? 0;
  }

  return {
    components,
    mates: allMates,
    groundedParts,
    suppressedParts,
  };
}

// ---------------------------------------------------------------------------
// Declarative Mate Formatting, Safe Auto-Reordering & Editing
// ---------------------------------------------------------------------------

/**
 * Format a clean canonical `.forma` mate pipe call (without leading `|> `).
 */
export function formatMateCall(spec: {
  anchorPart: string;
  kind: MateOpKind;
  face?: MateFace;
  offsetMm?: number;
  dxMm?: number;
  dyMm?: number;
}): string {
  const anchor = spec.anchorPart.trim();
  const offset = cleanMm(spec.offsetMm);

  switch (spec.kind) {
    case 'sit_on':
      return offset !== 0 ? `sit_on(${anchor}, offset: ${offset}mm)` : `sit_on(${anchor})`;

    case 'mate_flush': {
      const face: MateFace = spec.face ?? 'top';
      return offset !== 0
        ? `mate_flush(${anchor}, face: ${face}, offset: ${offset}mm)`
        : `mate_flush(${anchor}, face: ${face})`;
    }

    case 'align_xy': {
      const dx = cleanMm(spec.dxMm);
      const dy = cleanMm(spec.dyMm);
      const args: string[] = [anchor];
      if (dx !== 0) args.push(`dx: ${dx}mm`);
      if (dy !== 0) args.push(`dy: ${dy}mm`);
      return `align_xy(${args.join(', ')})`;
    }

    case 'mate_center':
      return `mate_center(${anchor})`;
  }
}

function collectExprIdents(
  expr: Expr,
  out: Set<string>,
  shadowed: ReadonlySet<string>,
  definedFnNames: ReadonlySet<string>
): void {
  switch (expr.type) {
    case 'IdentExpr':
      if (!shadowed.has(expr.name)) {
        out.add(expr.name);
      }
      return;
    case 'UnaryExpr':
      collectExprIdents(expr.operand, out, shadowed, definedFnNames);
      return;
    case 'BinaryExpr':
      collectExprIdents(expr.left, out, shadowed, definedFnNames);
      collectExprIdents(expr.right, out, shadowed, definedFnNames);
      return;
    case 'MemberExpr':
      collectExprIdents(expr.object, out, shadowed, definedFnNames);
      return;
    case 'ArrayExpr':
      for (const el of expr.elements) {
        collectExprIdents(el, out, shadowed, definedFnNames);
      }
      return;
    case 'CallExpr':
      if (definedFnNames.has(expr.callee) && !shadowed.has(expr.callee)) {
        out.add(expr.callee);
      }
      for (const arg of expr.args) {
        collectExprIdents(arg.value, out, shadowed, definedFnNames);
      }
      return;
    case 'PipeExpr':
      collectExprIdents(expr.left, out, shadowed, definedFnNames);
      collectExprIdents(expr.right, out, shadowed, definedFnNames);
      return;
    case 'IfExpr':
      collectExprIdents(expr.condition, out, shadowed, definedFnNames);
      collectStatementsIdents(expr.consequent, out, shadowed, definedFnNames);
      if (expr.alternate) {
        collectStatementsIdents(expr.alternate, out, shadowed, definedFnNames);
      }
      return;
    case 'ForExpr': {
      collectExprIdents(expr.start, out, shadowed, definedFnNames);
      collectExprIdents(expr.end, out, shadowed, definedFnNames);
      const nextShadow = new Set(shadowed);
      nextShadow.add(expr.variable);
      collectStatementsIdents(expr.body, out, nextShadow, definedFnNames);
      return;
    }
    case 'BlockExpr':
      collectStatementsIdents(expr.statements, out, shadowed, definedFnNames);
      return;
    default:
      return;
  }
}

function collectStatementsIdents(
  statements: Statement[],
  out: Set<string>,
  shadowed: ReadonlySet<string>,
  definedFnNames: ReadonlySet<string>
): void {
  const localShadow = new Set(shadowed);
  for (const stmt of statements) {
    switch (stmt.type) {
      case 'ParamDecl':
      case 'LetDecl':
      case 'PartDecl':
        collectExprIdents(stmt.value, out, localShadow, definedFnNames);
        localShadow.add(stmt.name);
        break;
      case 'FnDecl': {
        const fnShadow = new Set(localShadow);
        for (const p of stmt.params) {
          if (p.defaultValue) {
            collectExprIdents(p.defaultValue, out, fnShadow, definedFnNames);
          }
          fnShadow.add(p.name);
        }
        collectStatementsIdents(stmt.body, out, fnShadow, definedFnNames);
        localShadow.add(stmt.name);
        break;
      }
      case 'ExprStmt':
        collectExprIdents(stmt.expr, out, localShadow, definedFnNames);
        break;
    }
  }
}

function getStatementDirectRefs(
  stmt: Statement,
  definedFnNames: ReadonlySet<string>
): Set<string> {
  const refs = new Set<string>();
  const empty = new Set<string>();
  switch (stmt.type) {
    case 'ParamDecl':
    case 'LetDecl':
    case 'PartDecl':
      collectExprIdents(stmt.value, refs, empty, definedFnNames);
      break;
    case 'FnDecl': {
      const fnShadow = new Set<string>(stmt.params.map((p) => p.name));
      for (const p of stmt.params) {
        if (p.defaultValue) collectExprIdents(p.defaultValue, refs, empty, definedFnNames);
      }
      collectStatementsIdents(stmt.body, refs, fnShadow, definedFnNames);
      break;
    }
    case 'ExprStmt':
      collectExprIdents(stmt.expr, refs, empty, definedFnNames);
      break;
  }
  return refs;
}

function buildDependencyGraph(
  statements: Statement[],
  definedFnNames: ReadonlySet<string>
): Map<string, Set<string>> {
  const deps = new Map<string, Set<string>>();
  for (const stmt of statements) {
    if (
      stmt.type === 'PartDecl' ||
      stmt.type === 'LetDecl' ||
      stmt.type === 'ParamDecl' ||
      stmt.type === 'FnDecl'
    ) {
      deps.set(stmt.name, getStatementDirectRefs(stmt, definedFnNames));
    }
  }
  return deps;
}

function hasTransitiveDependency(
  graph: Map<string, Set<string>>,
  fromName: string,
  targetName: string
): boolean {
  const visited = new Set<string>();
  const stack: string[] = [fromName];

  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);

    const neighbors = graph.get(cur);
    if (!neighbors) continue;
    for (const next of neighbors) {
      if (next === targetName) return true;
      if (!visited.has(next)) {
        stack.push(next);
      }
    }
  }
  return false;
}

function findLineIndexForOffset(lines: SourceLine[], offset: number): number {
  const clamped = Math.max(0, offset);
  for (let i = 0; i < lines.length; i++) {
    const lineEndIncl = lines[i].end + lines[i].ending.length;
    if (clamped < lineEndIncl || i === lines.length - 1) {
      return i;
    }
  }
  return Math.max(0, lines.length - 1);
}

function reorderStatementsAfterAnchor(
  source: string,
  statements: Statement[],
  moveIndices: number[],
  anchorIdx: number
): string {
  const lines = splitLinesPreservingEndings(source);
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const moveSet = new Set<number>(moveIndices);

  const stmtLineRange = (stmt: Statement): { startLine: number; endLine: number } => {
    const startLine = findLineIndexForOffset(lines, stmt.span.start);
    const endOffset = Math.max(stmt.span.start, stmt.span.end - 1);
    const endLine = findLineIndexForOffset(lines, endOffset);
    return { startLine, endLine };
  };

  // Verify every moved statement owns its lines exclusively (no semicolon-shared lines)
  const movedRanges = moveIndices.map((idx) => stmtLineRange(statements[idx]));
  const anchorRange = stmtLineRange(statements[anchorIdx]);

  let linesAreExclusive = true;
  for (let sIdx = 0; sIdx < statements.length; sIdx++) {
    if (moveSet.has(sIdx)) continue;
    const r = stmtLineRange(statements[sIdx]);
    for (const mr of movedRanges) {
      if (r.startLine <= mr.endLine && r.endLine >= mr.startLine) {
        linesAreExclusive = false;
        break;
      }
    }
    if (!linesAreExclusive) break;
  }

  if (!linesAreExclusive) {
    // Fallback for semicolon-separated inline declarations
    const movedSnippets = moveIndices.map((idx) =>
      source.slice(statements[idx].span.start, statements[idx].span.end).trim()
    );
    const anchorEnd = statements[anchorIdx].span.end;
    const beforeAnchor = source.slice(0, anchorEnd);
    const afterAnchor = source.slice(anchorEnd);

    // Strip moved statements right-to-left from `beforeAnchor`
    let cleanedBefore = beforeAnchor;
    for (let k = moveIndices.length - 1; k >= 0; k--) {
      const stmt = statements[moveIndices[k]];
      let rStart = stmt.span.start;
      let rEnd = stmt.span.end;
      const semiAfter = cleanedBefore.slice(rEnd).match(/^[ \t]*;[ \t]*/);
      if (semiAfter) {
        rEnd += semiAfter[0].length;
      } else {
        const semiBefore = cleanedBefore.slice(0, rStart).match(/[ \t]*;[ \t]*$/);
        if (semiBefore) {
          rStart -= semiBefore[0].length;
        }
      }
      cleanedBefore = cleanedBefore.slice(0, rStart) + cleanedBefore.slice(rEnd);
    }

    const insertion = `${eol}${eol}${movedSnippets.join(`${eol}${eol}`)}`;
    return cleanedBefore + insertion + afterAnchor;
  }

  // Extract each moved statement block's lines
  const movedBlocks: SourceLine[][] = movedRanges.map(({ startLine, endLine }) =>
    lines.slice(startLine, endLine + 1).map((l) => ({
      ...l,
      ending: eol,
    }))
  );

  // Mark moved line indices for removal
  const removedLineIndices = new Set<number>();
  for (const { startLine, endLine } of movedRanges) {
    for (let li = startLine; li <= endLine; li++) {
      removedLineIndices.add(li);
    }
  }

  // Also absorb a single adjacent blank line left orphaned by each removed block
  for (const { startLine, endLine } of movedRanges) {
    const prevBlank =
      startLine > 0 &&
      !removedLineIndices.has(startLine - 1) &&
      lines[startLine - 1].text.trim() === '';
    const nextBlank =
      endLine + 1 < lines.length &&
      !removedLineIndices.has(endLine + 1) &&
      lines[endLine + 1].text.trim() === '';

    if (nextBlank && (startLine === 0 || prevBlank)) {
      removedLineIndices.add(endLine + 1);
    } else if (prevBlank && endLine === lines.length - 1) {
      removedLineIndices.add(startLine - 1);
    }
  }

  // Rebuild lines without removed indices while tracking where anchorRange.endLine lands
  const keptLines: SourceLine[] = [];
  let newAnchorEndLine = -1;

  for (let i = 0; i < lines.length; i++) {
    if (removedLineIndices.has(i)) continue;
    keptLines.push({ ...lines[i] });
    if (i === anchorRange.endLine) {
      newAnchorEndLine = keptLines.length - 1;
    }
  }

  if (newAnchorEndLine === -1) {
    newAnchorEndLine = keptLines.length - 1;
  }

  // Ensure the anchor's ending line terminates with a newline before inserting moved blocks
  if (newAnchorEndLine >= 0 && keptLines[newAnchorEndLine].ending === '') {
    keptLines[newAnchorEndLine] = {
      ...keptLines[newAnchorEndLine],
      ending: eol,
    };
  }

  // Build inserted lines: blank separator + moved blocks separated by blank lines
  const insertPayload: SourceLine[] = [{ text: '', ending: eol, start: 0, end: 0 }];
  movedBlocks.forEach((block, bIdx) => {
    if (bIdx > 0) {
      insertPayload.push({ text: '', ending: eol, start: 0, end: 0 });
    }
    insertPayload.push(...block);
  });

  // Avoid double blank lines immediately after the inserted payload
  const insertAt = newAnchorEndLine + 1;
  if (insertAt < keptLines.length && keptLines[insertAt].text.trim() !== '') {
    insertPayload.push({ text: '', ending: eol, start: 0, end: 0 });
  }

  keptLines.splice(insertAt, 0, ...insertPayload);
  return joinLines(keptLines);
}

/**
 * Add a declarative parametric mate (`sit_on`, `align_xy`, `mate_center`, or `mate_flush`)
 * onto `spec.movingPart` referencing `spec.anchorPart`.
 *
 * If `anchorPart` is declared *after* `movingPart`, verifies acyclicity first;
 * if acyclic, safely reorders `movingPart` (and any intermediate statements that depend
 * on `movingPart`) immediately after `anchorPart` before appending the mate pipe.
 */
export function addDeclarativeMate(source: string, spec: AddMateSpec): AddMateResult {
  const movingPart = spec.movingPart.trim();
  const anchorPart = spec.anchorPart.trim();
  const pipeCall = formatMateCall({
    anchorPart,
    kind: spec.kind,
    face: spec.face,
    offsetMm: spec.offsetMm,
    dxMm: spec.dxMm,
    dyMm: spec.dyMm,
  });

  if (!movingPart || !anchorPart) {
    return {
      code: source,
      reordered: false,
      pipeCall,
      error: 'Both moving part and anchor part must be specified.',
    };
  }

  if (movingPart === anchorPart) {
    return {
      code: source,
      reordered: false,
      pipeCall,
      error: `Cannot mate "${movingPart}" to itself.`,
    };
  }

  const { program } = parseForma(source);
  const stmts = program.statements;

  const findDeclIdx = (name: string): number => {
    const partIdx = stmts.findIndex((s) => s.type === 'PartDecl' && s.name === name);
    if (partIdx !== -1) return partIdx;
    return stmts.findIndex((s) => s.type === 'LetDecl' && s.name === name);
  };

  const movingIdx = findDeclIdx(movingPart);
  if (movingIdx === -1) {
    return {
      code: source,
      reordered: false,
      pipeCall,
      error: `Part "${movingPart}" not found in source.`,
    };
  }

  const anchorIdx = findDeclIdx(anchorPart);
  if (anchorIdx === -1) {
    return {
      code: source,
      reordered: false,
      pipeCall,
      error: `Anchor part "${anchorPart}" not found in source.`,
    };
  }

  // Case 1: Anchor already declared before moving part — append directly.
  if (anchorIdx < movingIdx) {
    const { code } = appendPipeOperation(source, pipeCall, movingPart);
    return {
      code,
      reordered: false,
      pipeCall,
    };
  }

  // Case 2: Anchor declared AFTER moving part — verify no circular dependency.
  const definedFnNames = new Set<string>(
    stmts.filter((s): s is FnDecl => s.type === 'FnDecl').map((s) => s.name)
  );
  const depGraph = buildDependencyGraph(stmts, definedFnNames);
  if (hasTransitiveDependency(depGraph, anchorPart, movingPart)) {
    return {
      code: source,
      reordered: false,
      pipeCall,
      error: `Circular dependency: "${anchorPart}" already depends on "${movingPart}".`,
    };
  }

  // Collect movingPart plus any intermediate statements between movingIdx and anchorIdx
  // that transitively depend on movingPart so topological order stays 100% valid.
  const moveIndices: number[] = [movingIdx];
  const movedNames = new Set<string>([movingPart]);

  for (let i = movingIdx + 1; i < anchorIdx; i++) {
    const stmt = stmts[i];
    const refs = getStatementDirectRefs(stmt, definedFnNames);
    let dependsOnMoved = false;
    for (const ref of refs) {
      if (movedNames.has(ref)) {
        dependsOnMoved = true;
        break;
      }
    }
    if (dependsOnMoved) {
      moveIndices.push(i);
      if (
        stmt.type === 'PartDecl' ||
        stmt.type === 'LetDecl' ||
        stmt.type === 'ParamDecl' ||
        stmt.type === 'FnDecl'
      ) {
        movedNames.add(stmt.name);
      }
    }
  }

  const reorderedSource = reorderStatementsAfterAnchor(source, stmts, moveIndices, anchorIdx);
  const { code } = appendPipeOperation(reorderedSource, pipeCall, movingPart);

  return {
    code,
    reordered: true,
    pipeCall,
  };
}

/**
 * Surgically update the offset (and optional face for `mate_flush`) of an existing mate call.
 */
export function updateMateOffset(
  source: string,
  mate: ParsedMate,
  nextOffsetMm: number,
  nextFace?: MateFace
): string {
  const { start, end } = mate.span;
  if (start < 0 || end < start || end > source.length) {
    return source;
  }

  const nextCall =
    mate.kind === 'align_xy'
      ? formatMateCall({
          anchorPart: mate.anchorName,
          kind: 'align_xy',
          dxMm: nextOffsetMm,
          dyMm: mate.dyMm,
        })
      : formatMateCall({
          anchorPart: mate.anchorName,
          kind: mate.kind,
          face: mate.kind === 'mate_flush' ? (nextFace ?? mate.face ?? 'top') : undefined,
          offsetMm: nextOffsetMm,
        });

  return replaceSpan(source, mate.span, nextCall);
}

/**
 * Surgically delete a parsed mate pipe stage from `.forma` source code.
 */
export function deleteMate(source: string, mate: ParsedMate): string {
  const { start, end } = mate.removableSpan;
  if (start < 0 || end < start || end > source.length) {
    return source;
  }
  return source.slice(0, start) + source.slice(end);
}

/**
 * Update an existing `|> material(...)` pipe on `partName`, or append it cleanly if absent.
 */
export function setPartMaterial(
  source: string,
  partName: string,
  materialId: MaterialId
): string {
  const { program } = parseForma(source);
  const target =
    program.statements.find(
      (s): s is PartDecl => s.type === 'PartDecl' && s.name === partName
    ) ??
    program.statements.find(
      (s): s is LetDecl => s.type === 'LetDecl' && s.name === partName
    );

  if (!target) {
    return source;
  }

  const { pipes } = unwindPipe(target.value);
  let lastMaterialCall: CallExpr | null = null;
  for (const pipe of pipes) {
    if (pipe.right.callee === 'material') {
      lastMaterialCall = pipe.right;
    }
  }

  const replacement = `material("${materialId}")`;
  if (lastMaterialCall) {
    return replaceSpan(source, lastMaterialCall.span, replacement);
  }

  return appendPipeOperation(source, replacement, partName).code;
}

// ---------------------------------------------------------------------------
// Bill of Materials (BOM) Builder & CSV Formatter
// ---------------------------------------------------------------------------

function fmtCompactDim(mm: number): string {
  if (!Number.isFinite(mm) || Math.abs(mm) < 0.05) return '0';
  const rounded = Math.round(mm * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function formatDimsCompact(sizeMm: [number, number, number]): string {
  return `${fmtCompactDim(sizeMm[0])}×${fmtCompactDim(sizeMm[1])}×${fmtCompactDim(sizeMm[2])}`;
}

function stripCopySuffix(name: string): string {
  return name.replace(/(?:_(?:copy|mirror)(?:_\d+)?|_\d+)$/i, '');
}

function deriveGroupPartName(partNames: string[]): string {
  if (partNames.length <= 1) return partNames[0] ?? 'part';
  const baseStem = stripCopySuffix(partNames[0]);
  if (baseStem.length > 0 && partNames.every((n) => stripCopySuffix(n) === baseStem)) {
    return baseStem;
  }
  return partNames[0];
}

function computeIdenticalPartKey(
  materialId: MaterialId,
  sizeMm: [number, number, number],
  volumeCm3: number
): string {
  const sortedDims = [...sizeMm]
    .map((d) => Math.round((Number.isFinite(d) ? d : 0) * 10))
    .sort((a, b) => a - b);
  const volKey = Math.round((Number.isFinite(volumeCm3) ? volumeCm3 : 0) * 100);
  return `${materialId}|${sortedDims[0]}x${sortedDims[1]}x${sortedDims[2]}|v${volKey}`;
}

/**
 * Build structured Bill of Materials (BOM) rows from tessellated parts and optional DFM report.
 * When `groupIdentical` is true, geometrically & materially identical parts are grouped with `qty > 1`.
 */
export function buildBomRows(
  parts: TessellatedPart[],
  dfmReport: DfmReport | null,
  groupIdentical: boolean
): BomRow[] {
  if (parts.length === 0) return [];

  const fallbackMatId: MaterialId = dfmReport?.material.id ?? 'pla';

  const rawEntries = parts.map((part) => {
    const dfmPart =
      dfmReport?.parts.find((p) => p.partId === part.id) ??
      dfmReport?.parts.find((p) => p.partName === part.name);

    const matSpec = getMaterialSpec(dfmPart?.materialId ?? part.material, fallbackMatId);
    const sizeMm: [number, number, number] = dfmPart
      ? [dfmPart.bbox.size[0], dfmPart.bbox.size[1], dfmPart.bbox.size[2]]
      : part.bbox
        ? [part.bbox.size[0], part.bbox.size[1], part.bbox.size[2]]
        : [0, 0, 0];

    const volumeCm3 = dfmPart
      ? dfmPart.volumeCm3
      : Math.max(0, (Number.isFinite(part.volumeMm3) ? part.volumeMm3 : 0) / 1000);
    const unitMassGrams = dfmPart ? dfmPart.massGrams : volumeCm3 * matSpec.densityGCm3;
    const unitCostUsd = dfmPart
      ? dfmPart.estimatedCostUsd
      : unitMassGrams * matSpec.costUsdPerGram;

    return {
      partName: part.name,
      materialId: matSpec.id,
      materialName: matSpec.name,
      materialShortName: matSpec.shortName,
      sizeMm,
      volumeCm3,
      unitMassGrams,
      unitCostUsd,
      color: part.color || matSpec.pbr.colorHex,
    };
  });

  if (!groupIdentical) {
    return rawEntries.map((entry, idx) => ({
      itemNumber: idx + 1,
      partName: entry.partName,
      partNames: [entry.partName],
      qty: 1,
      materialId: entry.materialId,
      materialName: entry.materialName,
      materialShortName: entry.materialShortName,
      sizeMm: entry.sizeMm,
      dimsFormatted: formatDimsCompact(entry.sizeMm),
      volumeCm3: entry.volumeCm3,
      unitMassGrams: entry.unitMassGrams,
      totalMassGrams: entry.unitMassGrams,
      unitCostUsd: entry.unitCostUsd,
      totalCostUsd: entry.unitCostUsd,
      color: entry.color,
    }));
  }

  interface GroupBucket {
    entries: typeof rawEntries;
  }

  const buckets = new Map<string, GroupBucket>();
  const bucketOrder: string[] = [];

  for (const entry of rawEntries) {
    const key = computeIdenticalPartKey(entry.materialId, entry.sizeMm, entry.volumeCm3);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { entries: [] };
      buckets.set(key, bucket);
      bucketOrder.push(key);
    }
    bucket.entries.push(entry);
  }

  return bucketOrder.map((key, idx) => {
    const { entries } = buckets.get(key)!;
    const first = entries[0];
    const partNames = entries.map((e) => e.partName);
    const qty = entries.length;
    const totalMassGrams = entries.reduce((sum, e) => sum + e.unitMassGrams, 0);
    const totalCostUsd = entries.reduce((sum, e) => sum + e.unitCostUsd, 0);

    return {
      itemNumber: idx + 1,
      partName: deriveGroupPartName(partNames),
      partNames,
      qty,
      materialId: first.materialId,
      materialName: first.materialName,
      materialShortName: first.materialShortName,
      sizeMm: first.sizeMm,
      dimsFormatted: formatDimsCompact(first.sizeMm),
      volumeCm3: first.volumeCm3,
      unitMassGrams: first.unitMassGrams,
      totalMassGrams,
      unitCostUsd: first.unitCostUsd,
      totalCostUsd,
      color: first.color,
    };
  });
}

function escapeCsvCell(value: string | number): string {
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Format Bill of Materials rows into RFC 4180 CSV text with summary totals.
 */
export function formatBomCsv(rows: BomRow[]): string {
  const header = [
    'Item',
    'Part',
    'Qty',
    'Material',
    'Width (mm)',
    'Depth (mm)',
    'Height (mm)',
    'Volume (cm3)',
    'Unit Mass (g)',
    'Total Mass (g)',
    'Unit Cost (USD)',
    'Total Cost (USD)',
  ];

  const lines: string[] = [header.map(escapeCsvCell).join(',')];

  let totalQty = 0;
  let totalVolumeCm3 = 0;
  let totalMassGrams = 0;
  let totalCostUsd = 0;

  for (const row of rows) {
    totalQty += row.qty;
    totalVolumeCm3 += row.volumeCm3 * row.qty;
    totalMassGrams += row.totalMassGrams;
    totalCostUsd += row.totalCostUsd;

    lines.push(
      [
        row.itemNumber,
        row.partName,
        row.qty,
        row.materialName,
        row.sizeMm[0].toFixed(2),
        row.sizeMm[1].toFixed(2),
        row.sizeMm[2].toFixed(2),
        row.volumeCm3.toFixed(2),
        row.unitMassGrams.toFixed(2),
        row.totalMassGrams.toFixed(2),
        row.unitCostUsd.toFixed(2),
        row.totalCostUsd.toFixed(2),
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }

  if (rows.length > 0) {
    lines.push(
      [
        '',
        'TOTAL',
        totalQty,
        '',
        '',
        '',
        '',
        totalVolumeCm3.toFixed(2),
        '',
        totalMassGrams.toFixed(2),
        '',
        totalCostUsd.toFixed(2),
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }

  return `${lines.join('\n')}\n`;
}
