import { FORMA_LANGUAGE_SPEC } from '../ai/promptBuilder';
import { MATERIAL_LIST, type MaterialId } from '../analysis/dfm';
import type { Diagnostic } from '../dsl/ast';
import { CAD_PRESETS } from '../examples/presets';
import type { ProjectionView } from '../export/export2d';
import { extractFormaImports, resolveProjectImports } from '../project/multiFile';
import {
  compileAndExportBatch,
  compileAndInspectForma,
  getNodeFs,
  getNodePath,
  getNodeProcess,
  isMainModule,
  isValidMaterialId,
  isValidProjectionView,
  loadReferencedStepAssets,
  type ExportTargetRequest,
  type FormaExportFormat,
  type FormaInspectionReport,
} from './nodeKernel';

export const FORMA_CLI_VERSION = '1.0.0';

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

function defaultCliIO(): CliIO {
  const proc = getNodeProcess();
  return {
    stdout: (text: string) => {
      proc.stdout.write(text);
    },
    stderr: (text: string) => {
      proc.stderr.write(text);
    },
  };
}

function formatUsage(): string {
  const materialIds = MATERIAL_LIST.map((m) => m.id).join('|');
  return [
    `Forma CAD CLI v${FORMA_CLI_VERSION} — Parametric B-Rep Hardware CI/CD & Fabrication Tool`,
    '',
    'Usage:',
    `  forma check <file.forma> [--material ${materialIds}] [--json]`,
    '  forma export <file.forma> [--step out.step] [--stl out.stl] [--3mf out.3mf] [--svg out.svg] [--dxf out.dxf] [--view top|front|right]',
    '  forma presets [--json]',
    '  forma spec',
    '  forma --help',
    '',
    'Commands:',
    '  check     Compile <file.forma> in OpenCASCADE WASM, run DFM, clearance, FEA & // @assert checks.',
    '            Exits 0 when 0 error diagnostics, >= 1 part, and all // @assert rules pass; exits 1 otherwise (CI-ready).',
    '  export    Compile <file.forma> and write STEP, STL, 3MF, 1:1 SVG, and/or DXF to disk.',
    '  presets   List all built-in showcase presets (id, name, subtitle).',
    '  spec      Print the complete Forma CAD DSL specification (ideal for piping to LLMs).',
    '',
    'Notes:',
    '  • External STEP files referenced via import_step("...") are auto-loaded from the',
    '    same directory as <file.forma>.',
    '',
  ].join('\n');
}

function fmtNum(n: number, decimals = 2): string {
  if (!Number.isFinite(n)) return '0';
  return n.toFixed(decimals);
}

function fmtVec3(v: readonly [number, number, number], decimals = 2): string {
  return `[${fmtNum(v[0], decimals)}, ${fmtNum(v[1], decimals)}, ${fmtNum(v[2], decimals)}]`;
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatHumanCheckReport(fileLabel: string, report: FormaInspectionReport): string {
  const lines: string[] = [];
  const statusTag = report.ok ? 'PASS' : 'FAIL';
  lines.push(
    `Forma Check [${statusTag}] ${fileLabel} (${report.stats.totalMs.toFixed(1)} ms)`
  );
  lines.push('─'.repeat(72));

  if (report.parts.length > 0) {
    lines.push(`Parts (${report.parts.length}):`);
    for (const part of report.parts) {
      const [w, d, h] = part.bbox.size;
      lines.push(
        `  • ${part.name}: ${fmtNum(w, 1)} × ${fmtNum(d, 1)} × ${fmtNum(h, 1)} mm | ` +
          `${fmtNum(part.volumeCm3, 2)} cm³ | ${fmtNum(part.massGrams, 2)} g | ` +
          `${part.faceCount} faces, ${part.edgeCount} edges`
      );
    }

    const [aw, ad, ah] = report.dfm.assemblyBbox.size;
    const plateStatus = report.dfm.fitsBuildPlate ? 'fits build plate' : 'EXCEEDS build plate';
    lines.push('');
    lines.push('Engineering & DFM Summary:');
    lines.push(
      `  BBox:            ${fmtNum(aw, 1)} × ${fmtNum(ad, 1)} × ${fmtNum(ah, 1)} mm (${plateStatus})`
    );
    lines.push(`  Volume:          ${fmtNum(report.dfm.totalVolumeCm3, 2)} cm³`);
    lines.push(
      `  Mass:            ${fmtNum(report.dfm.totalMassGrams, 2)} g (${report.dfm.material.name}, est. $${fmtNum(report.dfm.estimatedCostUsd, 2)})`
    );
    lines.push(`  Center of Mass:  ${fmtVec3(report.dfm.centerOfMass, 2)} mm`);
    lines.push(`  DFM Score:       ${report.dfm.score}/100`);

    const criticalOverhangs = report.dfm.overhangs.filter((o) => o.severity === 'critical').length;
    const overhangSummary =
      report.dfm.overhangs.length === 0
        ? '0 unsupported overhangs'
        : `${report.dfm.overhangs.length} faces (${criticalOverhangs} critical)`;
    lines.push(`  Overhangs:       ${overhangSummary}`);

    if (report.parts.length > 1) {
      lines.push(
        `  Clearance:       ${report.clearance.collisionCount} collisions, ` +
          `${report.clearance.tightCount} tight, ${report.clearance.touchingCount} touching ` +
          `(${report.clearance.pairCount} pairs)`
      );
      const collisions = report.clearance.pairs.filter((p) => p.status === 'collision');
      for (const pair of collisions) {
        lines.push(
          `    ! COLLISION: ${pair.partAName} <-> ${pair.partBName} ` +
            `(${pair.intersectingPairs} intersecting pairs at ${fmtVec3(pair.pointA, 1)} mm)`
        );
      }
    } else {
      lines.push('  Clearance:       n/a (single part)');
    }
  } else {
    lines.push('Parts: 0 (no solid geometry emitted)');
  }

  if (report.assertions && report.assertions.total > 0) {
    lines.push('');
    lines.push(
      `Hardware Assertions (${report.assertions.passed}/${report.assertions.total} passed):`
    );
    for (const rule of report.assertions.results) {
      const icon = rule.passed ? '✓' : '✗';
      lines.push(`  ${icon} L${rule.line} ${rule.label} — ${rule.message}`);
    }
  }

  lines.push('');
  lines.push(
    `Diagnostics: ${report.errorCount} error(s), ${report.warningCount} warning(s)`
  );
  for (const diag of report.diagnostics) {
    const tag = diag.severity === 'error' ? 'ERROR' : 'WARN ';
    lines.push(`  [${tag}] line ${diag.span.line}:${diag.span.col} — ${diag.message}`);
  }

  return `${lines.join('\n')}\n`;
}

async function loadAndResolveCliSource(
  resolvedEntryFile: string
): Promise<{ bundledSource: string; diagnostics: Diagnostic[]; baseDir: string }> {
  const [fs, path] = await Promise.all([getNodeFs(), getNodePath()]);
  const entryDir = path.dirname(resolvedEntryFile);
  const entrySource = fs.readFileSync(resolvedEntryFile, 'utf8');
  const { imports: initialImports } = extractFormaImports(entrySource);
  if (initialImports.length === 0) {
    return { bundledSource: entrySource, diagnostics: [], baseDir: entryDir };
  }

  // Recursively discover referenced .forma files relative to the entry directory
  const filesMap: Record<string, string> = {};
  const visited = new Set<string>();
  const queue: string[] = [resolvedEntryFile];

  const toRelKey = (absPath: string): string =>
    path.relative(entryDir, absPath).replace(/\\/g, '/');

  while (queue.length > 0) {
    const currAbs = queue.shift()!;
    if (visited.has(currAbs)) continue;
    visited.add(currAbs);
    if (!fs.existsSync(currAbs)) continue;

    const src = currAbs === resolvedEntryFile ? entrySource : fs.readFileSync(currAbs, 'utf8');
    filesMap[toRelKey(currAbs)] = src;

    const { imports } = extractFormaImports(src);
    const currDir = path.dirname(currAbs);
    for (const imp of imports) {
      const rawSpec = imp.specifier.trim();
      const cand1 = path.resolve(currDir, rawSpec);
      const cand2 = rawSpec.toLowerCase().endsWith('.forma') ? cand1 : `${cand1}.forma`;
      if (fs.existsSync(cand1)) {
        queue.push(cand1);
      } else if (fs.existsSync(cand2)) {
        queue.push(cand2);
      }
    }
  }

  const entryKey = toRelKey(resolvedEntryFile);
  const resolved = resolveProjectImports(entryKey, filesMap);
  return {
    bundledSource: resolved.bundledSource,
    diagnostics: resolved.diagnostics,
    baseDir: entryDir,
  };
}

function readFlagValue(
  argv: string[],
  index: number,
  flagName: string
): { value: string; nextIndex: number } | { error: string } {
  const token = argv[index];
  const eqIdx = token.indexOf('=');
  if (eqIdx !== -1) {
    const val = token.slice(eqIdx + 1);
    if (!val) return { error: `Flag ${flagName} requires a value.` };
    return { value: val, nextIndex: index };
  }
  const next = argv[index + 1];
  if (!next || next.startsWith('-')) {
    return { error: `Flag ${flagName} requires a value.` };
  }
  return { value: next, nextIndex: index + 1 };
}

async function handleCheckCommand(args: string[], io: CliIO): Promise<number> {
  let fileArg: string | null = null;
  let material: MaterialId = 'pla';
  let jsonOutput = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--json') {
      jsonOutput = true;
    } else if (token === '--material' || token.startsWith('--material=')) {
      const parsed = readFlagValue(args, i, '--material');
      if ('error' in parsed) {
        io.stderr(`Error: ${parsed.error}\n`);
        return 1;
      }
      if (!isValidMaterialId(parsed.value)) {
        const valid = MATERIAL_LIST.map((m) => m.id).join(', ');
        io.stderr(`Error: Unknown material "${parsed.value}". Supported: ${valid}\n`);
        return 1;
      }
      material = parsed.value;
      i = parsed.nextIndex;
    } else if (token === '--help' || token === '-h') {
      io.stdout(formatUsage());
      return 0;
    } else if (token.startsWith('-')) {
      io.stderr(`Error: Unknown option "${token}" for check command.\n`);
      return 1;
    } else if (!fileArg) {
      fileArg = token;
    } else {
      io.stderr(`Error: Unexpected extra argument "${token}".\n`);
      return 1;
    }
  }

  if (!fileArg) {
    io.stderr('Error: Missing <file.forma> argument.\nUsage: forma check <file.forma> [--material pla] [--json]\n');
    return 1;
  }

  const [fs, path] = await Promise.all([getNodeFs(), getNodePath()]);
  const resolvedFile = path.resolve(fileArg);

  if (!fs.existsSync(resolvedFile)) {
    const msg = `File not found: ${resolvedFile}`;
    if (jsonOutput) {
      io.stdout(`${JSON.stringify({ ok: false, file: resolvedFile, error: msg }, null, 2)}\n`);
    } else {
      io.stderr(`Error: ${msg}\n`);
    }
    return 1;
  }

  const { bundledSource, diagnostics: importDiags, baseDir } =
    await loadAndResolveCliSource(resolvedFile);
  const { assets } = await loadReferencedStepAssets(bundledSource, baseDir);
  const report = await compileAndInspectForma(bundledSource, {
    material,
    importedAssets: Object.keys(assets).length > 0 ? assets : undefined,
  });

  if (importDiags.length > 0) {
    const importErrors = importDiags.filter((d) => d.severity === 'error').length;
    const importWarnings = importDiags.filter((d) => d.severity === 'warning').length;
    report.diagnostics = [...importDiags, ...report.diagnostics];
    report.errorCount += importErrors;
    report.warningCount += importWarnings;
    if (importErrors > 0) report.ok = false;
  }

  if (jsonOutput) {
    io.stdout(`${JSON.stringify({ file: resolvedFile, ...report }, null, 2)}\n`);
  } else {
    io.stdout(formatHumanCheckReport(fileArg, report));
  }

  return report.ok ? 0 : 1;
}

async function handleExportCommand(args: string[], io: CliIO): Promise<number> {
  let fileArg: string | null = null;
  let view: ProjectionView = 'top';
  let partName: string | undefined;
  const outputMap: Array<{ format: FormaExportFormat; outputPath: string }> = [];

  const formatFlags: Record<string, FormaExportFormat> = {
    '--step': 'step',
    '--stl': 'stl',
    '--3mf': '3mf',
    '--svg': 'svg',
    '--dxf': 'dxf',
  };

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--help' || token === '-h') {
      io.stdout(formatUsage());
      return 0;
    }

    const flagKey = token.includes('=') ? token.slice(0, token.indexOf('=')) : token;
    if (flagKey in formatFlags) {
      const parsed = readFlagValue(args, i, flagKey);
      if ('error' in parsed) {
        io.stderr(`Error: ${parsed.error}\n`);
        return 1;
      }
      outputMap.push({ format: formatFlags[flagKey], outputPath: parsed.value });
      i = parsed.nextIndex;
    } else if (flagKey === '--view') {
      const parsed = readFlagValue(args, i, '--view');
      if ('error' in parsed) {
        io.stderr(`Error: ${parsed.error}\n`);
        return 1;
      }
      if (!isValidProjectionView(parsed.value)) {
        io.stderr(`Error: Unknown view "${parsed.value}". Supported: top, front, right\n`);
        return 1;
      }
      view = parsed.value;
      i = parsed.nextIndex;
    } else if (flagKey === '--part') {
      const parsed = readFlagValue(args, i, '--part');
      if ('error' in parsed) {
        io.stderr(`Error: ${parsed.error}\n`);
        return 1;
      }
      partName = parsed.value;
      i = parsed.nextIndex;
    } else if (token.startsWith('-')) {
      io.stderr(`Error: Unknown option "${token}" for export command.\n`);
      return 1;
    } else if (!fileArg) {
      fileArg = token;
    } else {
      io.stderr(`Error: Unexpected extra argument "${token}".\n`);
      return 1;
    }
  }

  if (!fileArg) {
    io.stderr(
      'Error: Missing <file.forma> argument.\n' +
        'Usage: forma export <file.forma> [--step out.step] [--stl out.stl] [--3mf out.3mf] [--svg out.svg] [--dxf out.dxf] [--view top|front|right]\n'
    );
    return 1;
  }

  if (outputMap.length === 0) {
    io.stderr(
      'Error: Specify at least one output format flag (--step, --stl, --3mf, --svg, --dxf).\n'
    );
    return 1;
  }

  const [fs, path] = await Promise.all([getNodeFs(), getNodePath()]);
  const resolvedFile = path.resolve(fileArg);

  if (!fs.existsSync(resolvedFile)) {
    io.stderr(`Error: File not found: ${resolvedFile}\n`);
    return 1;
  }

  const { bundledSource, diagnostics: importDiags, baseDir } =
    await loadAndResolveCliSource(resolvedFile);
  const importErrors = importDiags.filter((d) => d.severity === 'error');
  if (importErrors.length > 0) {
    io.stderr(`Error: Import resolution failed for "${fileArg}":\n`);
    for (const diag of importErrors) {
      io.stderr(`  [ERROR] line ${diag.span.line}:${diag.span.col} — ${diag.message}\n`);
    }
    return 1;
  }
  const { assets } = await loadReferencedStepAssets(bundledSource, baseDir);
  const baseName = path.basename(resolvedFile, path.extname(resolvedFile));

  const targets: ExportTargetRequest[] = outputMap.map((entry) => ({
    format: entry.format,
    view: entry.format === 'svg' || entry.format === 'dxf' ? view : undefined,
    baseFilename: baseName,
    partName,
  }));

  let batch;
  try {
    batch = await compileAndExportBatch(bundledSource, targets, {
      importedAssets: Object.keys(assets).length > 0 ? assets : undefined,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr(`Error: Export failed — ${msg}\n`);
    return 1;
  }

  if (!batch.ok) {
    io.stderr(`Error: Failed to compile "${fileArg}" (${batch.errorCount} error(s), ${batch.partCount} part(s)):\n`);
    for (const diag of batch.diagnostics) {
      const tag = diag.severity === 'error' ? 'ERROR' : 'WARN ';
      io.stderr(`  [${tag}] line ${diag.span.line}:${diag.span.col} — ${diag.message}\n`);
    }
    return 1;
  }

  for (let i = 0; i < outputMap.length; i++) {
    const req = outputMap[i];
    const artifact = batch.artifacts[i];
    const resolvedOut = path.resolve(req.outputPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, artifact.data);

    const viewTag = artifact.view ? ` (${artifact.view} view)` : '';
    io.stdout(
      `Exported ${req.format.toUpperCase()}${viewTag} → ${resolvedOut} (${fmtBytes(artifact.data.byteLength)}, ${batch.partCount} part(s))\n`
    );
  }

  return 0;
}

function handlePresetsCommand(args: string[], io: CliIO): number {
  const jsonOutput = args.includes('--json');
  if (jsonOutput) {
    const list = CAD_PRESETS.map((p) => ({
      id: p.id,
      name: p.name,
      subtitle: p.subtitle,
    }));
    io.stdout(`${JSON.stringify({ count: list.length, presets: list }, null, 2)}\n`);
    return 0;
  }

  const maxIdLen = Math.max(...CAD_PRESETS.map((p) => p.id.length), 8);
  const maxNameLen = Math.max(...CAD_PRESETS.map((p) => p.name.length), 12);

  const lines: string[] = [
    `Built-in Forma CAD Presets (${CAD_PRESETS.length}):`,
    '',
  ];
  for (const preset of CAD_PRESETS) {
    lines.push(
      `  ${preset.id.padEnd(maxIdLen + 2)}${preset.name.padEnd(maxNameLen + 2)}${preset.subtitle}`
    );
  }
  lines.push('');
  io.stdout(lines.join('\n'));
  return 0;
}

/**
 * Main CLI entry point. Returns a POSIX exit code (0 = success, 1 = failure).
 */
export async function runCli(argv: string[], ioOverride?: Partial<CliIO>): Promise<number> {
  const defaults = defaultCliIO();
  const io: CliIO = {
    stdout: ioOverride?.stdout ?? defaults.stdout,
    stderr: ioOverride?.stderr ?? defaults.stderr,
  };

  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    io.stdout(formatUsage());
    return 0;
  }

  if (argv[0] === '--version' || argv[0] === '-v') {
    io.stdout(`forma ${FORMA_CLI_VERSION}\n`);
    return 0;
  }

  const [command, ...rest] = argv;

  try {
    switch (command) {
      case 'check':
        return await handleCheckCommand(rest, io);
      case 'export':
        return await handleExportCommand(rest, io);
      case 'presets':
        return handlePresetsCommand(rest, io);
      case 'spec':
        io.stdout(`${FORMA_LANGUAGE_SPEC}\n`);
        return 0;
      default:
        io.stderr(`Error: Unknown command "${command}".\n\n${formatUsage()}`);
        return 1;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr(`Fatal error: ${msg}\n`);
    return 1;
  }
}

// Self-invoke only when executed directly as a CLI binary
void isMainModule(import.meta.url).then(async (isMain) => {
  if (!isMain) return;
  const proc = getNodeProcess();
  const code = await runCli(proc.argv.slice(2));
  proc.exitCode = code;
});
