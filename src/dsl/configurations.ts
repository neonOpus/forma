import {
  ParamDecl,
  UnitKind,
  formatUnitValue,
  normalizeUnit,
} from './ast';
import { parseForma } from './parser';
import { extractParams, rewriteParamValue } from './rewriter';

export interface ConfigPreset {
  name: string;
  overrides: Record<string, string>;
  /** 1-indexed line number in the `.forma` source file. */
  line: number;
}

interface SourceLine {
  text: string;
  ending: string;
}

const CONFIG_LINE_RE = /^\s*\/\/\s*@config\s+([^:\r\n]+?)\s*:\s*(.*)$/;
const OVERRIDE_ENTRY_RE = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*(.+)$/;
const NUMERIC_VALUE_RE = /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*(mm|cm|m|in|ft|deg|rad)?\s*$/i;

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

function parseConfigValue(raw: string): { value: number; unit: UnitKind } | null {
  const match = raw.match(NUMERIC_VALUE_RE);
  if (!match) return null;
  const value = parseFloat(match[1]);
  if (!Number.isFinite(value)) return null;
  const unit = (match[2]?.toLowerCase() as UnitKind) ?? null;
  return { value, unit };
}

function sanitizeConfigName(name: string): string {
  return name.replace(/[:\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Extract all declarative `// @config <Name>: param=val, ...` Design Table
 * configurations from a `.forma` source file.
 */
export function extractConfigurations(source: string): ConfigPreset[] {
  const lines = splitLinesPreservingEndings(source);
  const presets: ConfigPreset[] = [];

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].text.match(CONFIG_LINE_RE);
    if (!match) continue;

    const name = match[1].trim();
    if (!name) continue;

    const body = match[2].trim();
    const overrides: Record<string, string> = {};

    if (body.length > 0) {
      for (const rawPart of body.split(',')) {
        const entry = rawPart.trim();
        if (!entry) continue;
        const kv = entry.match(OVERRIDE_ENTRY_RE);
        if (!kv) continue;
        const key = kv[1];
        const val = kv[2].trim();
        if (val.length > 0) {
          overrides[key] = val;
        }
      }
    }

    presets.push({
      name,
      overrides,
      line: i + 1,
    });
  }

  return presets;
}

/**
 * Apply a named configuration by surgically rewriting every listed `param`
 * via `rewriteParamValue` (preserving ranges, original units, and comments).
 */
export function applyConfiguration(source: string, configName: string): string {
  const targetName = configName.trim();
  if (!targetName) return source;

  const configs = extractConfigurations(source);
  const preset = configs.find((c) => c.name === targetName);
  if (!preset) return source;

  const { program } = parseForma(source);
  const paramMap = new Map(extractParams(program).map((p) => [p.name, p]));

  let nextSource = source;
  for (const [paramName, rawVal] of Object.entries(preset.overrides)) {
    const param = paramMap.get(paramName);
    if (!param) continue;

    const parsed = parseConfigValue(rawVal);
    if (!parsed) continue;

    const effectiveUnit = parsed.unit !== null ? parsed.unit : param.unit;
    const canonical = normalizeUnit(parsed.value, effectiveUnit);
    nextSource = rewriteParamValue(nextSource, paramName, canonical);
  }

  return nextSource;
}

/**
 * Snapshot all current `param` values in `source` into a new or updated
 * `// @config <configName>: ...` line right above the first `param` declaration.
 */
export function saveCurrentAsConfiguration(source: string, configName: string): string {
  const cleanName = sanitizeConfigName(configName);
  if (!cleanName) return source;

  const { program } = parseForma(source);
  const params = extractParams(program);
  if (params.length === 0) return source;

  const entries = params.map((p) => `${p.name}=${formatUnitValue(p.value, p.unit)}`);
  const configLine = `// @config ${cleanName}: ${entries.join(', ')}`;

  const lines = splitLinesPreservingEndings(source);
  const configs = extractConfigurations(source);

  // Update existing configuration in-place if name already exists
  const existing = configs.find((c) => c.name === cleanName);
  if (existing && existing.line >= 1 && existing.line <= lines.length) {
    lines[existing.line - 1] = {
      ...lines[existing.line - 1],
      text: configLine,
    };
    return joinLines(lines);
  }

  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const firstParam = program.statements.find(
    (s): s is ParamDecl => s.type === 'ParamDecl'
  );
  const firstParamLineIdx = firstParam ? firstParam.span.line - 1 : 0;

  // Group new @config line cleanly with any existing @config block above the first param,
  // or directly above the first param declaration if none exist yet.
  const configsBeforeFirstParam = configs.filter((c) => c.line - 1 <= firstParamLineIdx);
  const insertIdx =
    configsBeforeFirstParam.length > 0
      ? configsBeforeFirstParam[configsBeforeFirstParam.length - 1].line
      : firstParamLineIdx;

  const clampedIdx = Math.max(0, Math.min(insertIdx, lines.length));
  lines.splice(clampedIdx, 0, { text: configLine, ending: eol });
  return joinLines(lines);
}

/**
 * Cleanly remove the `// @config <configName>: ...` annotation line from `source`.
 */
export function deleteConfiguration(source: string, configName: string): string {
  const targetName = configName.trim();
  if (!targetName) return source;

  const configs = extractConfigurations(source).filter((c) => c.name === targetName);
  if (configs.length === 0) return source;

  const linesToRemove = new Set(configs.map((c) => c.line - 1));
  const lines = splitLinesPreservingEndings(source);
  const kept: SourceLine[] = [];

  for (let i = 0; i < lines.length; i++) {
    if (linesToRemove.has(i)) {
      // If removing the very last line (which had no trailing newline) and a previous line
      // was kept, trim the previous line's trailing newline only if there are no more lines.
      if (i === lines.length - 1 && lines[i].ending === '' && kept.length > 0) {
        kept[kept.length - 1] = { ...kept[kept.length - 1], ending: '' };
      }
      continue;
    }
    kept.push(lines[i]);
  }

  return joinLines(kept);
}

/**
 * Detect whether the current `param` values in `source` match a saved configuration.
 * Returns the matching configuration name (preferring the most specific match when
 * multiple configurations match), or `null` if current values are custom.
 */
export function detectActiveConfiguration(source: string): string | null {
  const configs = extractConfigurations(source);
  if (configs.length === 0) return null;

  const { program } = parseForma(source);
  const paramMap = new Map(extractParams(program).map((p) => [p.name, p]));
  if (paramMap.size === 0) return null;

  let bestName: string | null = null;
  let bestOverrideCount = 0;

  for (const preset of configs) {
    const entries = Object.entries(preset.overrides);
    if (entries.length === 0) continue;

    let allMatch = true;
    for (const [paramName, rawVal] of entries) {
      const param = paramMap.get(paramName);
      if (!param) {
        allMatch = false;
        break;
      }

      const parsed = parseConfigValue(rawVal);
      if (!parsed) {
        allMatch = false;
        break;
      }

      const effectiveUnit = parsed.unit !== null ? parsed.unit : param.unit;
      const expectedCanonical = normalizeUnit(parsed.value, effectiveUnit);
      const matches =
        Math.abs(param.value - expectedCanonical) <= 1e-3 ||
        formatUnitValue(param.value, param.unit) ===
          formatUnitValue(expectedCanonical, param.unit);

      if (!matches) {
        allMatch = false;
        break;
      }
    }

    if (allMatch && entries.length > bestOverrideCount) {
      bestName = preset.name;
      bestOverrideCount = entries.length;
    }
  }

  return bestName;
}
