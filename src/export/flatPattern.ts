import { CallExpr, Expr, normalizeUnit } from '../dsl/ast';
import { parseForma } from '../dsl/parser';
import {
  computeSheetMetalFlatPattern,
  type SheetMetalFlatPattern,
  type SheetMetalSides,
} from '../kernel/proOps';

export type { SheetMetalFlatPattern, SheetMetalSides };

export interface DetectedSheetMetalPart {
  partName: string;
  flatPattern: SheetMetalFlatPattern;
}

export interface FlatPatternBendLine {
  start: [number, number];
  end: [number, number];
  angleDeg: number;
  direction: 'UP' | 'DOWN';
  radiusMm: number;
}

export interface FlatPatternDrawing {
  outlineLoops: Array<Array<[number, number]>>;
  bendLines: FlatPatternBendLine[];
  boundsMm: { width: number; height: number };
  flatPattern: SheetMetalFlatPattern;
}

// ---------------------------------------------------------------------------
// Static Expression Evaluation for param / let / sheet_metal(...) Detection
// ---------------------------------------------------------------------------

interface StaticEvalEnv {
  numbers: Map<string, number>;
  strings: Map<string, string>;
}

const MATH_CONSTANTS: Record<string, number> = {
  PI: Math.PI,
  pi: Math.PI,
  TAU: Math.PI * 2,
  tau: Math.PI * 2,
  E: Math.E,
};

function evalStaticNumericExpr(expr: Expr, env: StaticEvalEnv): number | null {
  switch (expr.type) {
    case 'NumberLiteral':
      return normalizeUnit(expr.value, expr.unit);
    case 'IdentExpr': {
      if (env.numbers.has(expr.name)) {
        return env.numbers.get(expr.name)!;
      }
      if (expr.name in MATH_CONSTANTS) {
        return MATH_CONSTANTS[expr.name];
      }
      return null;
    }
    case 'UnaryExpr': {
      if (expr.op !== '-') return null;
      const v = evalStaticNumericExpr(expr.operand, env);
      return v === null ? null : -v;
    }
    case 'BinaryExpr': {
      const l = evalStaticNumericExpr(expr.left, env);
      const r = evalStaticNumericExpr(expr.right, env);
      if (l === null || r === null) return null;
      let res: number;
      switch (expr.op) {
        case '+':
          res = l + r;
          break;
        case '-':
          res = l - r;
          break;
        case '*':
          res = l * r;
          break;
        case '/':
          if (Math.abs(r) < 1e-12) return null;
          res = l / r;
          break;
        case '%':
          if (Math.abs(r) < 1e-12) return null;
          res = l % r;
          break;
        case '^':
          res = Math.pow(l, r);
          break;
        default:
          return null;
      }
      return Number.isFinite(res) ? res : null;
    }
    case 'CallExpr': {
      const vals: number[] = [];
      for (const a of expr.args) {
        const v = evalStaticNumericExpr(a.value, env);
        if (v === null) return null;
        vals.push(v);
      }
      if (vals.length === 0) return null;
      let res: number;
      switch (expr.callee) {
        case 'abs':
          res = Math.abs(vals[0]);
          break;
        case 'sqrt':
          if (vals[0] < 0) return null;
          res = Math.sqrt(vals[0]);
          break;
        case 'round':
          res = Math.round(vals[0]);
          break;
        case 'floor':
          res = Math.floor(vals[0]);
          break;
        case 'ceil':
          res = Math.ceil(vals[0]);
          break;
        case 'min':
          res = Math.min(...vals);
          break;
        case 'max':
          res = Math.max(...vals);
          break;
        case 'sin':
          res = Math.sin((vals[0] * Math.PI) / 180);
          break;
        case 'cos':
          res = Math.cos((vals[0] * Math.PI) / 180);
          break;
        case 'tan':
          res = Math.tan((vals[0] * Math.PI) / 180);
          break;
        default:
          return null;
      }
      return Number.isFinite(res) ? res : null;
    }
    default:
      return null;
  }
}

function evalStaticStringExpr(expr: Expr, env: StaticEvalEnv): string | null {
  if (expr.type === 'StringLiteral') return expr.value;
  if (expr.type === 'IdentExpr') {
    if (env.strings.has(expr.name)) {
      return env.strings.get(expr.name)!;
    }
    return expr.name;
  }
  return null;
}

function findSheetMetalCallInExpr(expr: Expr): CallExpr | null {
  switch (expr.type) {
    case 'CallExpr': {
      if (expr.callee === 'sheet_metal') return expr;
      for (const arg of expr.args) {
        const found = findSheetMetalCallInExpr(arg.value);
        if (found) return found;
      }
      return null;
    }
    case 'PipeExpr': {
      const fromLeft = findSheetMetalCallInExpr(expr.left);
      if (fromLeft) return fromLeft;
      return findSheetMetalCallInExpr(expr.right);
    }
    case 'BlockExpr': {
      for (const stmt of expr.statements) {
        if (stmt.type === 'ExprStmt') {
          const found = findSheetMetalCallInExpr(stmt.expr);
          if (found) return found;
        } else if (stmt.type === 'LetDecl' || stmt.type === 'PartDecl') {
          const found = findSheetMetalCallInExpr(stmt.value);
          if (found) return found;
        }
      }
      return null;
    }
    default:
      return null;
  }
}

/** Find the root identifier at the head of a pipe chain (e.g., `chassis |> cut(vents)` -> `'chassis'`). */
function findPipeRootIdent(expr: Expr): string | null {
  let cur: Expr = expr;
  while (cur.type === 'PipeExpr') {
    cur = cur.left;
  }
  return cur.type === 'IdentExpr' ? cur.name : null;
}

function extractFlatPatternFromCall(
  call: CallExpr,
  env: StaticEvalEnv
): SheetMetalFlatPattern | null {
  const named = new Map<string, Expr>();
  const positional: Expr[] = [];
  for (const arg of call.args) {
    if (arg.name !== undefined) {
      named.set(arg.name, arg.value);
    } else {
      positional.push(arg.value);
    }
  }

  const getNamedExpr = (keys: string[]): Expr | undefined => {
    for (const k of keys) {
      if (named.has(k)) return named.get(k);
    }
    return undefined;
  };

  const getNum = (keys: string[], posIdx: number, fallback: number): number => {
    const namedExpr = getNamedExpr(keys);
    if (namedExpr) {
      const v = evalStaticNumericExpr(namedExpr, env);
      return v ?? fallback;
    }
    if (posIdx >= 0 && posIdx < positional.length) {
      const v = evalStaticNumericExpr(positional[posIdx], env);
      if (v !== null) return v;
    }
    return fallback;
  };

  const hasNamedT = Boolean(getNamedExpr(['thickness', 't', 'gauge']));
  const thickness = getNum(['thickness', 't', 'gauge'], 0, 1.5);
  const p1 = hasNamedT ? 0 : 1;

  const hasNamedW = Boolean(getNamedExpr(['base_w', 'w', 'width']));
  const baseW = getNum(['base_w', 'w', 'width'], p1, 60);
  const p2 = p1 + (hasNamedW ? 0 : 1);

  const hasNamedD = Boolean(getNamedExpr(['base_d', 'd', 'depth', 'length', 'l']));
  const baseD = getNum(['base_d', 'd', 'depth', 'length', 'l'], p2, 40);
  const p3 = p2 + (hasNamedD ? 0 : 1);

  const hasNamedH = Boolean(getNamedExpr(['flange_h', 'h', 'height', 'flange']));
  const flangeH = getNum(['flange_h', 'h', 'height', 'flange'], p3, 15);
  const p4 = p3 + (hasNamedH ? 0 : 1);

  const namedBendR = getNamedExpr(['bend_r', 'r', 'radius', 'inner_r']);
  let bendR = thickness * 1.5;
  let p5 = p4;
  if (namedBendR) {
    const evaluated = evalStaticNumericExpr(namedBendR, env);
    if (evaluated !== null) bendR = evaluated;
  } else if (p4 < positional.length) {
    const evaluated = evalStaticNumericExpr(positional[p4], env);
    if (evaluated !== null) {
      bendR = evaluated;
      p5 = p4 + 1;
    }
  }

  const namedSides = getNamedExpr(['sides', 'type', 'profile', 'style', 'shape']);
  const sidesExpr = namedSides ?? (p5 < positional.length ? positional[p5] : undefined);
  const rawSides = sidesExpr ? evalStaticStringExpr(sidesExpr, env) ?? 'U' : 'U';

  const kFactorExpr = getNamedExpr(['k_factor', 'kFactor', 'k']);
  const kFactor = kFactorExpr ? evalStaticNumericExpr(kFactorExpr, env) ?? 0.42 : 0.42;

  try {
    return computeSheetMetalFlatPattern(
      thickness,
      baseW,
      baseD,
      flangeH,
      bendR,
      rawSides,
      kFactor
    );
  } catch {
    return null;
  }
}

/**
 * Parses a `.forma` source file, evaluates `param` and numeric/string `let` declarations,
 * detects all `sheet_metal(...)` definitions across `let` and `part` statements, and
 * computes their exact K-factor flat-pattern specifications.
 */
export function detectSheetMetalParts(source: string): DetectedSheetMetalPart[] {
  const { program } = parseForma(source);
  const env: StaticEvalEnv = {
    numbers: new Map(),
    strings: new Map(),
  };

  // Track sheet_metal flat patterns bound to `let` variables so downstream `part`
  // declarations referencing them inherit the exact flat pattern under the part's name.
  const letSheetMetal = new Map<string, SheetMetalFlatPattern>();
  const referencedLets = new Set<string>();
  const results: DetectedSheetMetalPart[] = [];

  for (const stmt of program.statements) {
    if (stmt.type === 'ParamDecl') {
      const numVal = evalStaticNumericExpr(stmt.value, env);
      if (numVal !== null) {
        env.numbers.set(stmt.name, numVal);
      } else if (stmt.value.type === 'StringLiteral') {
        env.strings.set(stmt.name, stmt.value.value);
      }
      continue;
    }

    if (stmt.type === 'LetDecl') {
      const numVal = evalStaticNumericExpr(stmt.value, env);
      if (numVal !== null) {
        env.numbers.set(stmt.name, numVal);
        continue;
      }
      if (stmt.value.type === 'StringLiteral') {
        env.strings.set(stmt.name, stmt.value.value);
        continue;
      }

      const call = findSheetMetalCallInExpr(stmt.value);
      if (call) {
        const fp = extractFlatPatternFromCall(call, env);
        if (fp) {
          letSheetMetal.set(stmt.name, fp);
        }
      } else {
        // Propagate chained let bindings (e.g., `let modified = chassis |> cut(vents)`)
        const rootIdent = findPipeRootIdent(stmt.value);
        if (rootIdent && letSheetMetal.has(rootIdent)) {
          letSheetMetal.set(stmt.name, letSheetMetal.get(rootIdent)!);
          referencedLets.add(rootIdent);
        }
      }
      continue;
    }

    if (stmt.type === 'PartDecl') {
      const directCall = findSheetMetalCallInExpr(stmt.value);
      if (directCall) {
        const fp = extractFlatPatternFromCall(directCall, env);
        if (fp) {
          results.push({ partName: stmt.name, flatPattern: fp });
        }
        continue;
      }

      const rootIdent = findPipeRootIdent(stmt.value);
      if (rootIdent && letSheetMetal.has(rootIdent)) {
        referencedLets.add(rootIdent);
        results.push({
          partName: stmt.name,
          flatPattern: letSheetMetal.get(rootIdent)!,
        });
      }
      continue;
    }

    if (stmt.type === 'ExprStmt') {
      const call = findSheetMetalCallInExpr(stmt.expr);
      if (call) {
        const fp = extractFlatPatternFromCall(call, env);
        if (fp) {
          results.push({ partName: 'sheet_metal', flatPattern: fp });
        }
      }
    }
  }

  // Include any standalone `let x = sheet_metal(...)` not consumed by a `part` declaration
  for (const [letName, fp] of letSheetMetal.entries()) {
    if (!referencedLets.has(letName)) {
      results.push({ partName: letName, flatPattern: fp });
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// 2D Unfolded Flat-Pattern Geometry (Centered at (0, 0), 1:1 mm)
// ---------------------------------------------------------------------------

/**
 * Computes exact 2D unfolded sheet-metal perimeter polygon(s) and press-brake
 * bend centerlines in millimeters centered at `(0, 0)`:
 * - `'L'`: rectangular blank `[flatWidthMm × flatDepthMm]` with 1 vertical bend line.
 * - `'U'`: rectangular blank `[flatWidthMm × flatDepthMm]` with 2 symmetric vertical bend lines.
 * - `'tray'`: authentic 12-vertex cross-shaped press-brake blank with 4 square corner
 *   notches (`flangeLeg × flangeLeg`) removed and 4 interior bend lines bounding the base.
 */
export function computeFlatPatternGeometry(fp: SheetMetalFlatPattern): FlatPatternDrawing {
  const width = fp.flatWidthMm;
  const height = fp.flatDepthMm;
  const halfW = width * 0.5;
  const halfH = height * 0.5;

  // Unfolded flange leg from outer blank edge to bend centerline = (flange_h - OSSB) + BA/2 = flange_h - BD/2
  const rawFlangeLeg = fp.flangeHeightMm - fp.bendDeductionMm * 0.5;

  if (fp.sides === 'L') {
    const flangeLeg = Math.max(0.01, Math.min(rawFlangeLeg, width - 0.01));
    const bendX = -halfW + flangeLeg;

    const rectLoop: Array<[number, number]> = [
      [-halfW, -halfH],
      [halfW, -halfH],
      [halfW, halfH],
      [-halfW, halfH],
    ];

    return {
      outlineLoops: [rectLoop],
      bendLines: [
        {
          start: [bendX, -halfH],
          end: [bendX, halfH],
          angleDeg: 90,
          direction: 'UP',
          radiusMm: fp.bendRadiusMm,
        },
      ],
      boundsMm: { width, height },
      flatPattern: fp,
    };
  }

  if (fp.sides === 'U') {
    const flangeLeg = Math.max(0.01, Math.min(rawFlangeLeg, halfW - 0.01));
    const bendOffsetX = halfW - flangeLeg;

    const rectLoop: Array<[number, number]> = [
      [-halfW, -halfH],
      [halfW, -halfH],
      [halfW, halfH],
      [-halfW, halfH],
    ];

    return {
      outlineLoops: [rectLoop],
      bendLines: [
        {
          start: [-bendOffsetX, -halfH],
          end: [-bendOffsetX, halfH],
          angleDeg: 90,
          direction: 'UP',
          radiusMm: fp.bendRadiusMm,
        },
        {
          start: [bendOffsetX, -halfH],
          end: [bendOffsetX, halfH],
          angleDeg: 90,
          direction: 'UP',
          radiusMm: fp.bendRadiusMm,
        },
      ],
      boundsMm: { width, height },
      flatPattern: fp,
    };
  }

  // 'tray': 4-flange cross-shaped unfolded press-brake blank with 4 corner cutouts
  const flangeLeg = Math.max(0.01, Math.min(rawFlangeLeg, halfW - 0.01, halfH - 0.01));
  const xInner = halfW - flangeLeg;
  const yInner = halfH - flangeLeg;

  // Exact 12-vertex CCW cross polygon (notches of size flangeLeg × flangeLeg removed at all 4 corners)
  const crossLoop: Array<[number, number]> = [
    [-xInner, -halfH],
    [xInner, -halfH],
    [xInner, -yInner],
    [halfW, -yInner],
    [halfW, yInner],
    [xInner, yInner],
    [xInner, halfH],
    [-xInner, halfH],
    [-xInner, yInner],
    [-halfW, yInner],
    [-halfW, -yInner],
    [-xInner, -yInner],
  ];

  const bendLines: FlatPatternBendLine[] = [
    // Left vertical bend
    {
      start: [-xInner, -yInner],
      end: [-xInner, yInner],
      angleDeg: 90,
      direction: 'UP',
      radiusMm: fp.bendRadiusMm,
    },
    // Right vertical bend
    {
      start: [xInner, -yInner],
      end: [xInner, yInner],
      angleDeg: 90,
      direction: 'UP',
      radiusMm: fp.bendRadiusMm,
    },
    // Bottom horizontal bend
    {
      start: [-xInner, -yInner],
      end: [xInner, -yInner],
      angleDeg: 90,
      direction: 'UP',
      radiusMm: fp.bendRadiusMm,
    },
    // Top horizontal bend
    {
      start: [-xInner, yInner],
      end: [xInner, yInner],
      angleDeg: 90,
      direction: 'UP',
      radiusMm: fp.bendRadiusMm,
    },
  ];

  return {
    outlineLoops: [crossLoop],
    bendLines,
    boundsMm: { width, height },
    flatPattern: fp,
  };
}

// ---------------------------------------------------------------------------
// Formatting & Filename Helpers
// ---------------------------------------------------------------------------

function fmtSvgNum(n: number, decimals = 4): string {
  if (!Number.isFinite(n)) return '0';
  const fixed = n.toFixed(decimals);
  const trimmed = fixed.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
  return trimmed === '-0' || trimmed === '' ? '0' : trimmed;
}

function fmtDim(n: number, decimals = 2): string {
  if (!Number.isFinite(n)) return '0';
  const fixed = n.toFixed(decimals);
  const trimmed = fixed.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
  return trimmed === '-0' || trimmed === '' ? '0' : trimmed;
}

function fmtDxfFloat(n: number): string {
  if (!Number.isFinite(n)) return '0.0';
  const fixed = n.toFixed(6);
  const trimmed = fixed.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '.0');
  return trimmed === '-0.0' || trimmed === '-0' ? '0.0' : trimmed;
}

function escapeXml(value: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
  return cleaned
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function normalizeFlatFilename(partName: string | undefined, ext: 'svg' | 'dxf'): string {
  const raw = (partName ?? '').trim() || 'sheet-metal';
  const safe = raw.replace(/[/\\:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '') || 'sheet-metal';
  const suffixRe = new RegExp(`\\.${ext}$`, 'i');
  if (suffixRe.test(safe)) return safe;
  return `${safe}-flat-pattern.${ext}`;
}

function sidesDisplayName(sides: SheetMetalSides): string {
  if (sides === 'L') return 'L-Bracket (1 Bend)';
  if (sides === 'U') return 'U-Channel (2 Bends)';
  return '4-Flange Tray (4 Bends)';
}

// ---------------------------------------------------------------------------
// 1:1 mm Engineering Flat-Pattern SVG Exporter
// ---------------------------------------------------------------------------

/**
 * Exports a fabrication-ready 1:1 millimeter engineering SVG blueprint with
 * laser-cut outer perimeter (`#0f172a`), dashed press-brake bend lines (`#d97706`),
 * `UP 90° R=...` bend labels, overall flat blank dimensions, and a compact K-factor title block.
 */
export function exportFlatPatternSVG(
  fp: SheetMetalFlatPattern,
  partName = 'sheet-metal'
): { filename: string; svg: string } {
  const drawing = computeFlatPatternGeometry(fp);
  const { width, height } = drawing.boundsMm;
  const maxDim = Math.max(width, height, 20);

  const marginLeft = Math.max(12, Math.min(22, maxDim * 0.14));
  const marginRight = Math.max(18, Math.min(28, maxDim * 0.2));
  const marginTop = Math.max(12, Math.min(20, maxDim * 0.14));
  const titleBlockH = Math.max(11, Math.min(16, maxDim * 0.13));
  const marginBottom = Math.max(16, Math.min(24, maxDim * 0.18)) + titleBlockH + 4;

  const canvasW = width + marginLeft + marginRight;
  const canvasH = height + marginTop + marginBottom;

  const wStr = fmtSvgNum(canvasW);
  const hStr = fmtSvgNum(canvasH);

  const toSvgX = (x: number): number => x + width * 0.5 + marginLeft;
  const toSvgY = (y: number): number => height * 0.5 - y + marginTop;

  const flatWStr = fmtDim(fp.flatWidthMm);
  const flatDStr = fmtDim(fp.flatDepthMm);
  const kStr = fmtDim(fp.kFactor, 2);
  const baStr = fmtDim(fp.bendAllowanceMm, 2);
  const bdStr = fmtDim(fp.bendDeductionMm, 2);
  const tStr = fmtDim(fp.thicknessMm, 2);
  const rStr = fmtDim(fp.bendRadiusMm, 2);
  const cleanName = (partName ?? '').trim() || 'sheet-metal';

  const dimFontSize = Math.max(2.6, Math.min(4.2, maxDim * 0.038));
  const bendFontSize = Math.max(2.2, Math.min(3.5, Math.min(width, height) * 0.055));
  const titleFontSize = Math.max(2.4, Math.min(3.6, titleBlockH * 0.26));

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<!-- Generated by Forma CAD | Sheet-Metal Flat Pattern | Scale: 1:1 mm | Blank: ${flatWStr} x ${flatDStr} mm | K=${kStr} BA=${baStr}mm BD=${bdStr}mm t=${tStr}mm -->`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${wStr}mm" height="${hStr}mm" viewBox="0 0 ${wStr} ${hStr}">`,
    `  <title>${escapeXml(`${cleanName} Flat Pattern (${flatWStr} × ${flatDStr} mm)`)}</title>`,
    `  <desc>1:1 mm sheet-metal flat pattern for ${escapeXml(cleanName)} (${sidesDisplayName(fp.sides)}, K=${kStr}, BA=${baStr}mm, BD=${bdStr}mm, t=${tStr}mm)</desc>`,
    `  <rect x="0" y="0" width="${wStr}" height="${hStr}" fill="#ffffff"/>`,
  ];

  // Subtle sheet fill behind cut lines for immediate blueprint clarity
  lines.push('  <g id="blank-fill" fill="#f8fafc" stroke="none">');
  for (const loop of drawing.outlineLoops) {
    if (loop.length < 3) continue;
    const d =
      loop
        .map(
          ([x, y], idx) =>
            `${idx === 0 ? 'M' : 'L'} ${fmtSvgNum(toSvgX(x))} ${fmtSvgNum(toSvgY(y))}`
        )
        .join(' ') + ' Z';
    lines.push(`    <path d="${d}"/>`);
  }
  lines.push('  </g>');

  // Laser-cut outer perimeter path (exact 1:1 mm)
  lines.push(
    '  <g id="cut-outline" fill="none" stroke="#0f172a" stroke-width="0.35" stroke-linejoin="miter" stroke-linecap="square">'
  );
  for (const loop of drawing.outlineLoops) {
    if (loop.length < 3) continue;
    const d =
      loop
        .map(
          ([x, y], idx) =>
            `${idx === 0 ? 'M' : 'L'} ${fmtSvgNum(toSvgX(x))} ${fmtSvgNum(toSvgY(y))}`
        )
        .join(' ') + ' Z';
    lines.push(`    <path d="${d}"/>`);
  }
  lines.push('  </g>');

  // Press-brake dashed bend centerlines
  lines.push(
    '  <g id="bend-lines" fill="none" stroke="#d97706" stroke-width="0.3" stroke-dasharray="4 2.5">'
  );
  for (const bend of drawing.bendLines) {
    lines.push(
      `    <line x1="${fmtSvgNum(toSvgX(bend.start[0]))}" y1="${fmtSvgNum(toSvgY(bend.start[1]))}" x2="${fmtSvgNum(toSvgX(bend.end[0]))}" y2="${fmtSvgNum(toSvgY(bend.end[1]))}"/>`
    );
  }
  lines.push('  </g>');

  // Bend callout labels (UP 90° R=...)
  lines.push(
    `  <g id="bend-labels" fill="#b45309" stroke="none" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="${fmtSvgNum(bendFontSize, 2)}" font-weight="600">`
  );
  for (const bend of drawing.bendLines) {
    const mx = (bend.start[0] + bend.end[0]) * 0.5;
    const my = (bend.start[1] + bend.end[1]) * 0.5;
    const sx = toSvgX(mx);
    const sy = toSvgY(my);
    const isVertical = Math.abs(bend.end[0] - bend.start[0]) < Math.abs(bend.end[1] - bend.start[1]);
    const labelText = `${bend.direction} ${fmtDim(bend.angleDeg, 0)}° R=${fmtDim(bend.radiusMm, 2)}mm`;

    if (isVertical) {
      // Offset label slightly toward interior (towards x = 0)
      const offsetX = mx <= 0 ? bendFontSize * 0.85 : -bendFontSize * 0.85;
      const lx = sx + offsetX;
      lines.push(
        `    <text x="${fmtSvgNum(lx)}" y="${fmtSvgNum(sy)}" text-anchor="middle" dominant-baseline="central" transform="rotate(-90 ${fmtSvgNum(lx)} ${fmtSvgNum(sy)})">${escapeXml(labelText)}</text>`
      );
    } else {
      // Horizontal bend line: offset label slightly toward interior (towards y = 0)
      const offsetY = my >= 0 ? bendFontSize * 1.15 : -bendFontSize * 0.65;
      const ly = sy + offsetY;
      lines.push(
        `    <text x="${fmtSvgNum(sx)}" y="${fmtSvgNum(ly)}" text-anchor="middle">${escapeXml(labelText)}</text>`
      );
    }
  }
  lines.push('  </g>');

  // Overall width × height engineering dimension callouts
  const left = marginLeft;
  const right = marginLeft + width;
  const top = marginTop;
  const bottom = marginTop + height;
  const dimGap = Math.max(4.5, Math.min(9, marginRight * 0.35));
  const tick = Math.max(1, Math.min(2.2, dimGap * 0.32));

  lines.push(
    `  <g id="dimensions" fill="#475569" stroke="#64748b" stroke-width="0.2" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="${fmtSvgNum(dimFontSize, 2)}">`
  );
  // Top header stamp
  lines.push(
    `    <text x="${fmtSvgNum(left)}" y="${fmtSvgNum(Math.max(dimFontSize + 1.5, top - dimGap * 0.55))}" stroke="none" font-weight="600">${escapeXml(`FLAT PATTERN · 1:1 mm · ${cleanName}`)}</text>`
  );

  // Horizontal overall blank width dimension along bottom
  const dimY = bottom + dimGap;
  const extY0 = bottom + dimGap * 0.22;
  const extY1 = dimY + tick;
  const midX = (left + right) * 0.5;
  const dWidth = [
    `M ${fmtSvgNum(left)} ${fmtSvgNum(extY0)} L ${fmtSvgNum(left)} ${fmtSvgNum(extY1)}`,
    `M ${fmtSvgNum(right)} ${fmtSvgNum(extY0)} L ${fmtSvgNum(right)} ${fmtSvgNum(extY1)}`,
    `M ${fmtSvgNum(left)} ${fmtSvgNum(dimY)} L ${fmtSvgNum(right)} ${fmtSvgNum(dimY)}`,
  ].join(' ');
  lines.push(`    <path d="${dWidth}" fill="none"/>`);
  lines.push(
    `    <text x="${fmtSvgNum(midX)}" y="${fmtSvgNum(dimY + dimFontSize * 1.15)}" text-anchor="middle" stroke="none">${flatWStr} mm</text>`
  );

  // Vertical overall blank depth dimension along right
  const dimX = right + dimGap;
  const extX0 = right + dimGap * 0.22;
  const extX1 = dimX + tick;
  const midY = (top + bottom) * 0.5;
  const dHeight = [
    `M ${fmtSvgNum(extX0)} ${fmtSvgNum(top)} L ${fmtSvgNum(extX1)} ${fmtSvgNum(top)}`,
    `M ${fmtSvgNum(extX0)} ${fmtSvgNum(bottom)} L ${fmtSvgNum(extX1)} ${fmtSvgNum(bottom)}`,
    `M ${fmtSvgNum(dimX)} ${fmtSvgNum(top)} L ${fmtSvgNum(dimX)} ${fmtSvgNum(bottom)}`,
  ].join(' ');
  lines.push(`    <path d="${dHeight}" fill="none"/>`);
  lines.push(
    `    <text x="${fmtSvgNum(dimX + dimFontSize * 1.15)}" y="${fmtSvgNum(midY)}" text-anchor="middle" stroke="none" transform="rotate(-90 ${fmtSvgNum(dimX + dimFontSize * 1.15)} ${fmtSvgNum(midY)})">${flatDStr} mm</text>`
  );
  lines.push('  </g>');

  // Compact fabrication title block at bottom
  const tbX = Math.max(4, marginLeft * 0.4);
  const tbW = canvasW - tbX * 2;
  const tbY = canvasH - titleBlockH - 3;
  const specsLine = `K=${kStr} · BA=${baStr}mm · BD=${bdStr}mm · t=${tStr}mm · R=${rStr}mm`;
  const summaryLine = `${cleanName} · ${sidesDisplayName(fp.sides)} · Blank ${flatWStr} × ${flatDStr} mm`;

  lines.push(
    `  <g id="title-block" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">`
  );
  lines.push(
    `    <rect x="${fmtSvgNum(tbX)}" y="${fmtSvgNum(tbY)}" width="${fmtSvgNum(tbW)}" height="${fmtSvgNum(titleBlockH)}" rx="0.8" fill="#f8fafc" stroke="#cbd5e1" stroke-width="0.25"/>`
  );
  lines.push(
    `    <text x="${fmtSvgNum(tbX + 2.5)}" y="${fmtSvgNum(tbY + titleBlockH * 0.38)}" fill="#0f172a" font-size="${fmtSvgNum(titleFontSize, 2)}" font-weight="700">${escapeXml(summaryLine)}</text>`
  );
  lines.push(
    `    <text x="${fmtSvgNum(tbX + 2.5)}" y="${fmtSvgNum(tbY + titleBlockH * 0.78)}" fill="#475569" font-size="${fmtSvgNum(titleFontSize * 0.9, 2)}">${escapeXml(specsLine)}</text>`
  );
  lines.push('  </g>');

  lines.push('</svg>');
  lines.push('');

  return {
    filename: normalizeFlatFilename(partName, 'svg'),
    svg: lines.join('\n'),
  };
}

// ---------------------------------------------------------------------------
// 1:1 mm AutoCAD R12 ASCII DXF Fabrication Exporter
// ---------------------------------------------------------------------------

/**
 * Exports a valid AutoCAD R12 ASCII DXF (`AC1009`, `$INSUNITS = 4` millimeters)
 * with dedicated fabrication layers:
 * - `CUT_OUTLINE` (ACI 7 white, `CONTINUOUS`) — perimeter `LINE` segments
 * - `BEND_LINES` (ACI 2 yellow, `DASHED`) — press-brake bend centerline `LINE` segments
 * - `ANNOTATIONS` (ACI 3 green, `CONTINUOUS`) — `TEXT` bend & blank-size callouts
 */
export function exportFlatPatternDXF(
  fp: SheetMetalFlatPattern,
  partName = 'sheet-metal'
): { filename: string; dxf: string } {
  const drawing = computeFlatPatternGeometry(fp);
  const { width, height } = drawing.boundsMm;
  const halfW = width * 0.5;
  const halfH = height * 0.5;
  const maxDim = Math.max(width, height, 20);
  const textHeight = Math.max(2.2, Math.min(4.0, maxDim * 0.036));
  const cleanName = (partName ?? '').trim() || 'sheet-metal';

  const out: string[] = [];
  const pair = (code: number, value: string | number) => {
    out.push(String(code), String(value));
  };

  // --- HEADER SECTION ---
  pair(0, 'SECTION');
  pair(2, 'HEADER');
  pair(9, '$ACADVER');
  pair(1, 'AC1009'); // AutoCAD R12
  pair(9, '$INSUNITS');
  pair(70, 4); // 4 = Millimeters
  pair(9, '$MEASUREMENT');
  pair(70, 1); // 1 = Metric
  pair(9, '$EXTMIN');
  pair(10, fmtDxfFloat(-halfW));
  pair(20, fmtDxfFloat(-halfH - textHeight * 3));
  pair(30, '0.0');
  pair(9, '$EXTMAX');
  pair(10, fmtDxfFloat(halfW));
  pair(20, fmtDxfFloat(halfH));
  pair(30, '0.0');
  pair(0, 'ENDSEC');

  // --- TABLES SECTION (LTYPE + LAYER) ---
  pair(0, 'SECTION');
  pair(2, 'TABLES');

  // LTYPE table: CONTINUOUS + DASHED
  pair(0, 'TABLE');
  pair(2, 'LTYPE');
  pair(70, 2);

  pair(0, 'LTYPE');
  pair(2, 'CONTINUOUS');
  pair(70, 0);
  pair(3, 'Solid line');
  pair(72, 65);
  pair(73, 0);
  pair(40, '0.0');

  pair(0, 'LTYPE');
  pair(2, 'DASHED');
  pair(70, 0);
  pair(3, 'Dashed __ __ __');
  pair(72, 65);
  pair(73, 2);
  pair(40, '6.5');
  pair(49, '4.0');
  pair(49, '-2.5');
  pair(0, 'ENDTAB');

  // LAYER table: 0 + CUT_OUTLINE + BEND_LINES + ANNOTATIONS
  pair(0, 'TABLE');
  pair(2, 'LAYER');
  pair(70, 4);

  pair(0, 'LAYER');
  pair(2, '0');
  pair(70, 0);
  pair(62, 7);
  pair(6, 'CONTINUOUS');

  pair(0, 'LAYER');
  pair(2, 'CUT_OUTLINE');
  pair(70, 0);
  pair(62, 7); // White
  pair(6, 'CONTINUOUS');

  pair(0, 'LAYER');
  pair(2, 'BEND_LINES');
  pair(70, 0);
  pair(62, 2); // Yellow
  pair(6, 'DASHED');

  pair(0, 'LAYER');
  pair(2, 'ANNOTATIONS');
  pair(70, 0);
  pair(62, 3); // Green
  pair(6, 'CONTINUOUS');

  pair(0, 'ENDTAB');
  pair(0, 'ENDSEC');

  // --- ENTITIES SECTION ---
  pair(0, 'SECTION');
  pair(2, 'ENTITIES');

  // 1. CUT_OUTLINE perimeter LINE entities
  for (const loop of drawing.outlineLoops) {
    const n = loop.length;
    if (n < 2) continue;
    for (let i = 0; i < n; i++) {
      const [x1, y1] = loop[i];
      const [x2, y2] = loop[(i + 1) % n];
      pair(0, 'LINE');
      pair(8, 'CUT_OUTLINE');
      pair(10, fmtDxfFloat(x1));
      pair(20, fmtDxfFloat(y1));
      pair(30, '0.0');
      pair(11, fmtDxfFloat(x2));
      pair(21, fmtDxfFloat(y2));
      pair(31, '0.0');
    }
  }

  // 2. BEND_LINES centerline LINE entities
  for (const bend of drawing.bendLines) {
    pair(0, 'LINE');
    pair(8, 'BEND_LINES');
    pair(6, 'DASHED');
    pair(10, fmtDxfFloat(bend.start[0]));
    pair(20, fmtDxfFloat(bend.start[1]));
    pair(30, '0.0');
    pair(11, fmtDxfFloat(bend.end[0]));
    pair(21, fmtDxfFloat(bend.end[1]));
    pair(31, '0.0');
  }

  // 3. ANNOTATIONS TEXT entities (bend callouts + overall blank specs)
  const bendTextH = Math.max(1.8, textHeight * 0.82);
  for (const bend of drawing.bendLines) {
    const mx = (bend.start[0] + bend.end[0]) * 0.5;
    const my = (bend.start[1] + bend.end[1]) * 0.5;
    const isVertical = Math.abs(bend.end[0] - bend.start[0]) < Math.abs(bend.end[1] - bend.start[1]);
    const tx = isVertical ? mx + (mx <= 0 ? bendTextH * 0.9 : -bendTextH * 0.9) : mx;
    const ty = isVertical ? my : my + (my >= 0 ? -bendTextH * 1.1 : bendTextH * 0.6);
    const label = `${bend.direction} ${fmtDim(bend.angleDeg, 0)} DEG R=${fmtDim(bend.radiusMm, 2)}mm`;

    pair(0, 'TEXT');
    pair(8, 'ANNOTATIONS');
    pair(10, fmtDxfFloat(tx));
    pair(20, fmtDxfFloat(ty));
    pair(30, '0.0');
    pair(40, fmtDxfFloat(bendTextH));
    pair(1, label);
    pair(50, isVertical ? '90.0' : '0.0');
  }

  const summaryText = `${cleanName} BLANK: ${fmtDim(fp.flatWidthMm)} x ${fmtDim(fp.flatDepthMm)} mm | t=${fmtDim(fp.thicknessMm)}mm K=${fmtDim(fp.kFactor)} BA=${fmtDim(fp.bendAllowanceMm)}mm BD=${fmtDim(fp.bendDeductionMm)}mm`;
  pair(0, 'TEXT');
  pair(8, 'ANNOTATIONS');
  pair(10, fmtDxfFloat(-halfW));
  pair(20, fmtDxfFloat(-halfH - textHeight * 2.2));
  pair(30, '0.0');
  pair(40, fmtDxfFloat(textHeight));
  pair(1, summaryText);
  pair(50, '0.0');

  pair(0, 'ENDSEC');
  pair(0, 'EOF');

  return {
    filename: normalizeFlatFilename(partName, 'dxf'),
    dxf: `${out.join('\n')}\n`,
  };
}
