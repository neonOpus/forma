/**
 * Forma v0.8 — Hardware Unit Tests ("Jest for CAD")
 *
 * Parses declarative `// @assert ...` engineering constraints directly from
 * `.forma` source code and verifies them against live DFM, Assembly Clearance,
 * and FEA Structural Stress reports on every rebuild.
 */

import type { TessellatedPart } from '../kernel/types';
import { analyzeDfm, type DfmReport } from './dfm';
import type { AssemblyClearanceReport } from './interference';
import type { StressAnalysisReport } from './stress';

export type AssertionOperator = '<' | '<=' | '>' | '>=' | '==' | '!=';

export interface ParsedHardwareAssertion {
  id: string;
  line: number;
  raw: string;
  metric: string;
  metricArgs?: string[];
  operator: AssertionOperator;
  expectedValue: number | boolean;
  expectedUnit?: string;
  label?: string;
}

export interface HardwareAssertionResult {
  id: string;
  line: number;
  raw: string;
  label: string;
  operator?: AssertionOperator;
  passed: boolean;
  actualValue: number | boolean | null;
  actualFormatted: string;
  expectedFormatted: string;
  message: string;
}

export interface HardwareAssertionReport {
  total: number;
  passed: number;
  failed: number;
  allPassed: boolean;
  results: HardwareAssertionResult[];
}

export interface HardwareAssertionContext {
  parts: TessellatedPart[];
  dfmReport?: DfmReport | null;
  clearanceReport?: AssemblyClearanceReport | null;
  stressReport?: StressAnalysisReport | null;
}

interface SourceLine {
  text: string;
  ending: string;
}

const ASSERT_LINE_RE = /^\s*\/\/\s*@assert\b(.*)$/i;
const CONFIG_LINE_RE = /^\s*\/\/\s*@config\b/i;
const COMMENT_LINE_RE = /^\s*\/\//;
const LABEL_PREFIX_RE = /^\[([^\]]+)\]\s*(.+)$/;
const EXPR_RE =
  /^([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:\(([^)]*)\))?\s*(<=|>=|==|!=|<|>)\s*(.+)$/;
const SHORTHAND_BOOL_RE = /^(fits_build_plate)$/i;
const BOOL_LITERAL_RE = /^(true|false)$/i;
const NUM_WITH_UNIT_RE =
  /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*([a-zA-Z0-9³²°×%]+)?$/i;

const EQ_EPS = 1e-6;
const INEQ_EPS = 1e-9;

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
    });
  }
  return lines;
}

function joinLines(lines: SourceLine[]): string {
  return lines.map((l) => l.text + l.ending).join('');
}

function cleanFloat(n: number): number {
  if (!Number.isFinite(n) || Math.abs(n) < 1e-12) return 0;
  return Number(n.toPrecision(12));
}

function normalizeUnitValue(
  rawValue: number,
  rawUnit?: string,
): { value: number; unit?: string } {
  if (!rawUnit) {
    return { value: cleanFloat(rawValue), unit: undefined };
  }
  const u = rawUnit.trim().toLowerCase();
  switch (u) {
    // Mass → g
    case 'g':
    case 'gram':
    case 'grams':
      return { value: cleanFloat(rawValue), unit: 'g' };
    case 'mg':
      return { value: cleanFloat(rawValue * 0.001), unit: 'g' };
    case 'kg':
      return { value: cleanFloat(rawValue * 1000), unit: 'g' };
    case 'oz':
      return { value: cleanFloat(rawValue * 28.3495), unit: 'g' };
    case 'lb':
    case 'lbs':
      return { value: cleanFloat(rawValue * 453.592), unit: 'g' };

    // Length → mm
    case 'mm':
      return { value: cleanFloat(rawValue), unit: 'mm' };
    case 'cm':
      return { value: cleanFloat(rawValue * 10), unit: 'mm' };
    case 'm':
      return { value: cleanFloat(rawValue * 1000), unit: 'mm' };
    case 'in':
    case 'inch':
    case 'inches':
      return { value: cleanFloat(rawValue * 25.4), unit: 'mm' };
    case 'ft':
      return { value: cleanFloat(rawValue * 304.8), unit: 'mm' };

    // Volume → cm3 (1 cm3 = 1 cc = 1000 mm3)
    case 'mm3':
    case 'mm³':
      return { value: cleanFloat(rawValue / 1000), unit: 'cm3' };
    case 'cm3':
    case 'cm³':
    case 'cc':
      return { value: cleanFloat(rawValue), unit: 'cm3' };

    // Stress → MPa
    case 'mpa':
      return { value: cleanFloat(rawValue), unit: 'MPa' };
    case 'gpa':
      return { value: cleanFloat(rawValue * 1000), unit: 'MPa' };
    case 'kpa':
      return { value: cleanFloat(rawValue * 0.001), unit: 'MPa' };
    case 'pa':
      return { value: cleanFloat(rawValue * 1e-6), unit: 'MPa' };

    // Safety factor multiplier
    case 'x':
    case '×':
      return { value: cleanFloat(rawValue), unit: 'x' };

    // Percentage / score
    case '%':
      return { value: cleanFloat(rawValue), unit: '%' };

    default:
      return { value: cleanFloat(rawValue), unit: rawUnit.trim() };
  }
}

function parseMetricArgs(rawArgs?: string): string[] | undefined {
  if (rawArgs === undefined) return undefined;
  const parsed = rawArgs
    .split(',')
    .map((s) => s.trim().replace(/^(['"])(.*)\1$/, '$2').trim())
    .filter((s) => s.length > 0);
  return parsed.length > 0 ? parsed : undefined;
}

/**
 * Parses all declarative `// @assert ...` hardware unit test annotations
 * from `.forma` source code with automatic engineering unit normalization.
 */
export function parseHardwareAssertions(source: string): ParsedHardwareAssertion[] {
  if (!source) return [];
  const lines = splitLinesPreservingEndings(source);
  const results: ParsedHardwareAssertion[] = [];

  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i].text;
    const assertMatch = lineText.match(ASSERT_LINE_RE);
    if (!assertMatch) continue;

    const lineNumber = i + 1;
    let body = assertMatch[1].trim();
    if (!body) continue;

    let label: string | undefined;
    const labelMatch = body.match(LABEL_PREFIX_RE);
    if (labelMatch) {
      const cleanLabel = labelMatch[1].trim();
      if (cleanLabel.length > 0) label = cleanLabel;
      body = labelMatch[2].trim();
    }

    // Strip optional trailing semicolon
    body = body.replace(/;\s*$/, '').trim();
    if (!body) continue;

    // Support concise boolean shorthand: `// @assert fits_build_plate`
    const shorthandMatch = body.match(SHORTHAND_BOOL_RE);
    if (shorthandMatch) {
      results.push({
        id: `assert-L${lineNumber}-${results.length}`,
        line: lineNumber,
        raw: lineText.trim(),
        metric: shorthandMatch[1].toLowerCase(),
        operator: '==',
        expectedValue: true,
        label,
      });
      continue;
    }

    const exprMatch = body.match(EXPR_RE);
    if (!exprMatch) continue;

    const metric = exprMatch[1].toLowerCase();
    const metricArgs = parseMetricArgs(exprMatch[2]);
    const operator = exprMatch[3] as AssertionOperator;
    const rhs = exprMatch[4].trim();

    const boolMatch = rhs.match(BOOL_LITERAL_RE);
    if (boolMatch) {
      results.push({
        id: `assert-L${lineNumber}-${results.length}`,
        line: lineNumber,
        raw: lineText.trim(),
        metric,
        metricArgs,
        operator,
        expectedValue: boolMatch[1].toLowerCase() === 'true',
        label,
      });
      continue;
    }

    const numMatch = rhs.match(NUM_WITH_UNIT_RE);
    if (!numMatch) continue;

    const parsedNum = parseFloat(numMatch[1]);
    if (!Number.isFinite(parsedNum)) continue;

    const normalized = normalizeUnitValue(parsedNum, numMatch[2]);
    results.push({
      id: `assert-L${lineNumber}-${results.length}`,
      line: lineNumber,
      raw: lineText.trim(),
      metric,
      metricArgs,
      operator,
      expectedValue: normalized.value,
      expectedUnit: normalized.unit,
      label,
    });
  }

  return results;
}

function formatNumber(n: number, integerHint = false): string {
  if (!Number.isFinite(n)) return 'NaN';
  if (Math.abs(n) < 1e-9) return '0';
  if (integerHint && Math.abs(n - Math.round(n)) < 1e-6) {
    return String(Math.round(n));
  }
  const abs = Math.abs(n);
  if (Number.isInteger(n)) return String(n);
  if (abs < 0.1) return String(Number(n.toFixed(3)));
  if (abs < 100) return String(Number(n.toFixed(2)));
  return String(Number(n.toFixed(1)));
}

function formatValueWithUnit(
  val: number | boolean,
  unit?: string,
  integerHint = false,
): string {
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  const numStr = formatNumber(val, integerHint);
  if (!unit) return numStr;
  if (unit === 'x') return `${numStr}×`;
  if (unit === '%') return `${numStr}%`;
  return `${numStr} ${unit}`;
}

interface MetricResolution {
  value: number | boolean | null;
  unit?: string;
  integerHint?: boolean;
  errorMessage?: string;
}

function findDfmPart(dfm: DfmReport, targetName: string) {
  const exact = dfm.parts.find(
    (p) => p.partName === targetName || p.partId === targetName,
  );
  if (exact) return exact;
  const lower = targetName.toLowerCase();
  return dfm.parts.find(
    (p) => p.partName.toLowerCase() === lower || p.partId.toLowerCase() === lower,
  );
}

function matchesPartName(pairName: string, pairId: string, query: string): boolean {
  if (pairName === query || pairId === query) return true;
  const q = query.toLowerCase();
  return pairName.toLowerCase() === q || pairId.toLowerCase() === q;
}

function getDefaultMetricUnit(metric: string): { unit?: string; integerHint?: boolean } {
  switch (metric) {
    case 'mass':
      return { unit: 'g' };
    case 'volume':
      return { unit: 'cm3' };
    case 'bbox_x':
    case 'width':
    case 'bbox_y':
    case 'depth':
    case 'bbox_z':
    case 'height':
    case 'min_clearance':
    case 'clearance':
    case 'max_deflection':
      return { unit: 'mm' };
    case 'peak_stress':
      return { unit: 'MPa' };
    case 'safety_factor':
      return { unit: 'x' };
    case 'collisions':
    case 'overhangs':
    case 'part_count':
    case 'dfm_score':
      return { integerHint: true };
    default:
      return {};
  }
}

function resolveMetric(
  assertion: ParsedHardwareAssertion,
  ctx: HardwareAssertionContext,
  getDfm: () => DfmReport,
): MetricResolution {
  const { metric, metricArgs } = assertion;

  switch (metric) {
    case 'mass': {
      const dfm = getDfm();
      if (metricArgs && metricArgs.length > 0) {
        const target = metricArgs[0];
        const part = findDfmPart(dfm, target);
        if (!part) {
          return {
            value: null,
            unit: 'g',
            errorMessage: `Part "${target}" not found in assembly`,
          };
        }
        return { value: part.massGrams, unit: 'g' };
      }
      return { value: dfm.totalMassGrams, unit: 'g' };
    }

    case 'volume': {
      const dfm = getDfm();
      if (metricArgs && metricArgs.length > 0) {
        const target = metricArgs[0];
        const part = findDfmPart(dfm, target);
        if (!part) {
          return {
            value: null,
            unit: 'cm3',
            errorMessage: `Part "${target}" not found in assembly`,
          };
        }
        return { value: part.volumeCm3, unit: 'cm3' };
      }
      return { value: dfm.totalVolumeCm3, unit: 'cm3' };
    }

    case 'bbox_x':
    case 'width':
    case 'bbox_y':
    case 'depth':
    case 'bbox_z':
    case 'height': {
      const axis =
        metric === 'bbox_x' || metric === 'width'
          ? 0
          : metric === 'bbox_y' || metric === 'depth'
            ? 1
            : 2;
      const dfm = getDfm();
      if (metricArgs && metricArgs.length > 0) {
        const target = metricArgs[0];
        const part = findDfmPart(dfm, target);
        if (!part) {
          return {
            value: null,
            unit: 'mm',
            errorMessage: `Part "${target}" not found in assembly`,
          };
        }
        return { value: part.bbox.size[axis], unit: 'mm' };
      }
      return { value: dfm.assemblyBbox.size[axis], unit: 'mm' };
    }

    case 'collisions': {
      if (ctx.clearanceReport) {
        return { value: ctx.clearanceReport.collisionCount, integerHint: true };
      }
      if (ctx.parts.length < 2) {
        return { value: 0, integerHint: true };
      }
      return {
        value: null,
        integerHint: true,
        errorMessage: 'Assembly clearance report not available',
      };
    }

    case 'min_clearance': {
      if (!ctx.clearanceReport) {
        return {
          value: null,
          unit: 'mm',
          errorMessage: 'Assembly clearance report not available',
        };
      }
      if (ctx.clearanceReport.pairs.length === 0) {
        return {
          value: null,
          unit: 'mm',
          errorMessage: 'Requires at least 2 parts to measure min_clearance',
        };
      }
      let minDist = Infinity;
      for (const pair of ctx.clearanceReport.pairs) {
        if (pair.minDistanceMm < minDist) {
          minDist = pair.minDistanceMm;
        }
      }
      return {
        value: Number.isFinite(minDist) ? minDist : null,
        unit: 'mm',
      };
    }

    case 'clearance': {
      if (!metricArgs || metricArgs.length !== 2) {
        return {
          value: null,
          unit: 'mm',
          errorMessage: 'clearance(partA, partB) requires two part names',
        };
      }
      if (!ctx.clearanceReport) {
        return {
          value: null,
          unit: 'mm',
          errorMessage: 'Assembly clearance report not available',
        };
      }
      const [partA, partB] = metricArgs;
      const pair = ctx.clearanceReport.pairs.find(
        (p) =>
          (matchesPartName(p.partAName, p.partAId, partA) &&
            matchesPartName(p.partBName, p.partBId, partB)) ||
          (matchesPartName(p.partAName, p.partAId, partB) &&
            matchesPartName(p.partBName, p.partBId, partA)),
      );
      if (!pair) {
        return {
          value: null,
          unit: 'mm',
          errorMessage: `No clearance pair found between "${partA}" and "${partB}"`,
        };
      }
      return { value: pair.minDistanceMm, unit: 'mm' };
    }

    case 'dfm_score': {
      const dfm = getDfm();
      return { value: dfm.score, integerHint: true };
    }

    case 'overhangs': {
      const dfm = getDfm();
      return { value: dfm.overhangs.length, integerHint: true };
    }

    case 'safety_factor': {
      if (!ctx.stressReport) {
        return {
          value: null,
          unit: 'x',
          errorMessage: 'FEA stress report not available',
        };
      }
      return { value: ctx.stressReport.minSafetyFactor, unit: 'x' };
    }

    case 'peak_stress': {
      if (!ctx.stressReport) {
        return {
          value: null,
          unit: 'MPa',
          errorMessage: 'FEA stress report not available',
        };
      }
      return { value: ctx.stressReport.peakStressMPa, unit: 'MPa' };
    }

    case 'max_deflection': {
      if (!ctx.stressReport) {
        return {
          value: null,
          unit: 'mm',
          errorMessage: 'FEA stress report not available',
        };
      }
      return { value: ctx.stressReport.maxDeflectionMm, unit: 'mm' };
    }

    case 'fits_build_plate': {
      const dfm = getDfm();
      return { value: dfm.fitsBuildPlate };
    }

    case 'part_count': {
      const count =
        ctx.parts.length > 0 ? ctx.parts.length : (ctx.dfmReport?.partCount ?? 0);
      return { value: count, integerHint: true };
    }

    default:
      return {
        value: null,
        errorMessage: `Unknown hardware metric "${metric}"`,
      };
  }
}

function compareValues(
  actual: number | boolean,
  operator: AssertionOperator,
  expected: number | boolean,
): { ok: boolean; error?: string } {
  if (typeof actual === 'boolean' || typeof expected === 'boolean') {
    if (typeof actual !== 'boolean' || typeof expected !== 'boolean') {
      return {
        ok: false,
        error: `Type mismatch: cannot compare ${typeof actual} against ${typeof expected}`,
      };
    }
    if (operator === '==') return { ok: actual === expected };
    if (operator === '!=') return { ok: actual !== expected };
    return {
      ok: false,
      error: `Operator "${operator}" is not valid for boolean metrics (use == or !=)`,
    };
  }

  switch (operator) {
    case '<':
      return { ok: actual < expected - INEQ_EPS };
    case '<=':
      return { ok: actual <= expected + INEQ_EPS };
    case '>':
      return { ok: actual > expected + INEQ_EPS };
    case '>=':
      return { ok: actual >= expected - INEQ_EPS };
    case '==':
      return { ok: Math.abs(actual - expected) <= EQ_EPS };
    case '!=':
      return { ok: Math.abs(actual - expected) > EQ_EPS };
  }
}

function buildDefaultExpressionLabel(
  assertion: ParsedHardwareAssertion,
  expectedFormatted: string,
): string {
  const call =
    assertion.metricArgs && assertion.metricArgs.length > 0
      ? `${assertion.metric}(${assertion.metricArgs.join(', ')})`
      : assertion.metric;
  return `${call} ${assertion.operator} ${expectedFormatted}`;
}

/**
 * Evaluates all `// @assert` hardware unit tests in `source` against live
 * DFM, Assembly Clearance, and Structural Stress analysis reports.
 */
export function evaluateHardwareAssertions(
  source: string,
  ctx: HardwareAssertionContext,
): HardwareAssertionReport {
  const parsed = parseHardwareAssertions(source);
  if (parsed.length === 0) {
    return {
      total: 0,
      passed: 0,
      failed: 0,
      allPassed: true,
      results: [],
    };
  }

  let cachedDfm: DfmReport | null = ctx.dfmReport ?? null;
  const getDfm = (): DfmReport => {
    if (!cachedDfm) {
      cachedDfm = analyzeDfm(ctx.parts ?? []);
    }
    return cachedDfm;
  };

  const results: HardwareAssertionResult[] = [];
  let passedCount = 0;

  for (const assertion of parsed) {
    const resolved = resolveMetric(assertion, ctx, getDfm);
    const defaultMeta = getDefaultMetricUnit(assertion.metric);
    const displayUnit = resolved.unit ?? assertion.expectedUnit ?? defaultMeta.unit;
    const integerHint = Boolean(resolved.integerHint ?? defaultMeta.integerHint);

    const expectedFormatted = formatValueWithUnit(
      assertion.expectedValue,
      typeof assertion.expectedValue === 'number' ? displayUnit : undefined,
      integerHint,
    );
    const label = assertion.label ?? buildDefaultExpressionLabel(assertion, expectedFormatted);

    if (resolved.value === null) {
      const msg = resolved.errorMessage ?? `Metric "${assertion.metric}" unavailable`;
      results.push({
        id: assertion.id,
        line: assertion.line,
        raw: assertion.raw,
        label,
        operator: assertion.operator,
        passed: false,
        actualValue: null,
        actualFormatted: 'N/A',
        expectedFormatted,
        message: msg,
      });
      continue;
    }

    const actualFormatted = formatValueWithUnit(
      resolved.value,
      typeof resolved.value === 'number' ? displayUnit : undefined,
      integerHint,
    );
    const cmp = compareValues(resolved.value, assertion.operator, assertion.expectedValue);

    if (cmp.ok) {
      passedCount += 1;
    }

    const message = cmp.error
      ? cmp.error
      : cmp.ok
        ? `${actualFormatted} ${assertion.operator} ${expectedFormatted}`
        : `Measured ${actualFormatted}, expected ${assertion.operator} ${expectedFormatted}`;

    results.push({
      id: assertion.id,
      line: assertion.line,
      raw: assertion.raw,
      label,
      operator: assertion.operator,
      passed: cmp.ok,
      actualValue: resolved.value,
      actualFormatted,
      expectedFormatted,
      message,
    });
  }

  const total = results.length;
  const failed = total - passedCount;

  return {
    total,
    passed: passedCount,
    failed,
    allPassed: failed === 0,
    results,
  };
}

/**
 * Cleanly inserts a `// @assert <rule>` line near the top header block of `source`
 * (right after any existing `// @assert` or `// @config` annotations, or leading
 * header comments).
 */
export function appendHardwareAssertion(source: string, ruleLine: string): string {
  const trimmed = ruleLine.trim();
  if (!trimmed) return source;

  const formattedLine = ASSERT_LINE_RE.test(trimmed)
    ? trimmed
    : `// @assert ${trimmed}`;

  const eol = source.includes('\r\n') ? '\r\n' : '\n';

  if (source.trim().length === 0) {
    return `${formattedLine}${eol}`;
  }

  const lines = splitLinesPreservingEndings(source);

  let lastAssertIdx = -1;
  let lastConfigIdx = -1;
  let leadingCommentEnd = 0;
  let inLeadingComments = true;

  for (let i = 0; i < lines.length; i++) {
    const txt = lines[i].text;
    if (ASSERT_LINE_RE.test(txt)) {
      lastAssertIdx = i;
    } else if (CONFIG_LINE_RE.test(txt)) {
      lastConfigIdx = i;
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
  if (lastAssertIdx >= 0) {
    insertIdx = lastAssertIdx + 1;
  } else if (lastConfigIdx >= 0) {
    insertIdx = lastConfigIdx + 1;
  } else if (leadingCommentEnd > 0) {
    insertIdx = leadingCommentEnd;
  } else {
    insertIdx = 0;
  }

  // If appending right after a final line that lacked a trailing newline, ensure separation
  if (insertIdx === lines.length && lines.length > 0 && lines[lines.length - 1].ending === '') {
    lines[lines.length - 1] = { ...lines[lines.length - 1], ending: eol };
    lines.push({ text: formattedLine, ending: '' });
  } else {
    lines.splice(insertIdx, 0, { text: formattedLine, ending: eol });
  }

  return joinLines(lines);
}
