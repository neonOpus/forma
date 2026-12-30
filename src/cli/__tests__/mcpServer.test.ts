import { afterEach, describe, expect, it } from 'vitest';
import { CAD_PRESETS } from '../../examples/presets';
import { runCli } from '../formaCli';
import {
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_INFO,
  handleMcpMessage,
  type JsonRpcResponse,
  type McpToolCallResult,
} from '../mcpServer';
import {
  getNodeFs,
  getNodeOs,
  getNodePath,
  type FormaInspectionReport,
} from '../nodeKernel';

const createdTempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const [fs, os, path] = await Promise.all([getNodeFs(), getNodeOs(), getNodePath()]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdTempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (createdTempDirs.length === 0) return;
  const fs = await getNodeFs();
  while (createdTempDirs.length > 0) {
    const dir = createdTempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

function extractToolText(res: JsonRpcResponse | null): { text: string; isError: boolean } {
  expect(res).not.toBeNull();
  expect(res!.error).toBeUndefined();
  const result = res!.result as McpToolCallResult;
  expect(Array.isArray(result.content)).toBe(true);
  expect(result.content.length).toBeGreaterThan(0);
  expect(result.content[0].type).toBe('text');
  return {
    text: result.content[0].text,
    isError: result.isError === true,
  };
}

describe('Forma MCP Server (JSON-RPC 2.0 / 2024-11-05)', () => {
  it('handles initialize, notifications/initialized, ping, and tools/list with all 4 tools', async () => {
    const initRes = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'vitest', version: '1.0.0' },
      },
    });

    expect(initRes).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: MCP_SERVER_INFO,
      },
    });

    const notifRes = await handleMcpMessage({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(notifRes).toBeNull();

    const pingRes = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'ping',
    });
    expect(pingRes).toEqual({
      jsonrpc: '2.0',
      id: 2,
      result: {},
    });

    const listRes = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/list',
    });

    expect(listRes).not.toBeNull();
    expect(listRes!.error).toBeUndefined();
    const { tools } = listRes!.result as {
      tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
    };
    expect(tools).toHaveLength(4);
    expect(tools.map((t) => t.name)).toEqual([
      'forma_language_spec',
      'forma_compile_and_analyze',
      'forma_export',
      'forma_list_presets',
    ]);
    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(10);
      expect(tool.inputSchema.type).toBe('object');
    }
  });

  it('returns the complete Forma CAD DSL specification via forma_language_spec', async () => {
    const res = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'forma_language_spec',
        arguments: {},
      },
    });

    const { text, isError } = extractToolText(res);
    expect(isError).toBe(false);
    expect(text).toContain('Forma CAD DSL Reference');
    expect(text).toContain('box(w, d, h)');
    expect(text).toContain('spur_gear(');
    expect(text).toContain('import_step(');
  });

  it('lists showcase presets with and without source code via forma_list_presets', async () => {
    const resSummary = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'forma_list_presets', arguments: {} },
    });
    const summaryPayload = JSON.parse(extractToolText(resSummary).text) as {
      count: number;
      presets: Array<{ id: string; name: string; subtitle: string; code?: string }>;
    };
    expect(summaryPayload.count).toBe(CAD_PRESETS.length);
    expect(summaryPayload.presets[0].code).toBeUndefined();

    const resFull = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'forma_list_presets', arguments: { includeCode: true } },
    });
    const fullPayload = JSON.parse(extractToolText(resFull).text) as {
      count: number;
      presets: Array<{ id: string; code?: string }>;
    };
    expect(fullPayload.count).toBe(CAD_PRESETS.length);
    expect(fullPayload.presets[0].code).toContain('part ');
  });

  it(
    'compiles a real parametric .forma part via forma_compile_and_analyze with exact bbox, volume, DFM score, and 0 errors',
    async () => {
      const source = `
param w = 40mm [20mm..100mm]
param d = 30mm [15mm..80mm]
param h = 10mm [4mm..30mm]

part block = box(w, d, h)
  |> hole(d: 6mm, face: top, at: [0mm, 0mm, h], through: true)
  |> color("#5b8def")
`;
      const res = await handleMcpMessage({
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: {
          name: 'forma_compile_and_analyze',
          arguments: { source, material: 'al6061' },
        },
      });

      const { text, isError } = extractToolText(res);
      expect(isError).toBe(false);

      const report = JSON.parse(text) as FormaInspectionReport;
      expect(report.ok).toBe(true);
      expect(report.errorCount).toBe(0);
      expect(report.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(report.parts).toHaveLength(1);

      const part = report.parts[0];
      expect(part.name).toBe('block');
      expect(part.bbox.size[0]).toBeCloseTo(40, 1);
      expect(part.bbox.size[1]).toBeCloseTo(30, 1);
      expect(part.bbox.size[2]).toBeCloseTo(10, 1);

      // Expected volume: 40*30*10 - pi*3^2*10 ≈ 12000 - 282.74 = 11717.26 mm³
      expect(part.volumeMm3).toBeGreaterThan(11_500);
      expect(part.volumeMm3).toBeLessThan(12_000);
      expect(part.faceCount).toBeGreaterThanOrEqual(7);
      expect(part.edgeCount).toBeGreaterThan(0);

      expect(report.dfm.material.id).toBe('al6061');
      expect(report.dfm.totalMassGrams).toBeGreaterThan(30);
      expect(report.dfm.score).toBeGreaterThanOrEqual(80);
      expect(report.dfm.fitsBuildPlate).toBe(true);
      expect(report.clearance.collisionCount).toBe(0);
    },
    60_000
  );

  it(
    'reports collisionCount > 0 for a multi-part colliding assembly',
    async () => {
      const collidingSource = `
part body_a = box(20mm, 20mm, 20mm)
  |> color("#5b8def")

part body_b = box(20mm, 20mm, 20mm)
  |> translate(x: 10mm)
  |> color("#f59e0b")
`;
      const res = await handleMcpMessage({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: 'forma_compile_and_analyze',
          arguments: { source: collidingSource },
        },
      });

      const { text, isError } = extractToolText(res);
      expect(isError).toBe(false);

      const report = JSON.parse(text) as FormaInspectionReport;
      expect(report.ok).toBe(true);
      expect(report.parts).toHaveLength(2);
      expect(report.clearance.pairCount).toBe(1);
      expect(report.clearance.collisionCount).toBeGreaterThan(0);
      expect(report.clearance.pairs[0].status).toBe('collision');
    },
    60_000
  );

  it(
    'returns clean diagnostics (ok: false) without crashing on invalid syntax',
    async () => {
      const badSource = `
part broken = box(20mm, , 10mm) |> unknown_op(foo: 5mm)
`;
      const res = await handleMcpMessage({
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: {
          name: 'forma_compile_and_analyze',
          arguments: { source: badSource },
        },
      });

      const { text, isError } = extractToolText(res);
      expect(isError).toBe(false);

      const report = JSON.parse(text) as FormaInspectionReport;
      expect(report.ok).toBe(false);
      expect(report.errorCount).toBeGreaterThan(0);
      expect(report.diagnostics.length).toBeGreaterThan(0);
    },
    60_000
  );

  it(
    'exports real STEP and 3MF files to os.tmpdir() via forma_export with valid non-empty bytes',
    async () => {
      const [fs, path] = await Promise.all([getNodeFs(), getNodePath()]);
      const tmpDir = await makeTempDir('forma-mcp-export-');
      const stepPath = path.join(tmpDir, 'bracket.step');
      const threeMfPath = path.join(tmpDir, 'bracket.3mf');
      const svgPath = path.join(tmpDir, 'bracket.svg');

      const source = `
part bracket = box(30mm, 20mm, 8mm)
  |> fillet(edges: vertical, r: 2mm)
  |> color("#38bdf8")
`;

      // STEP export
      const stepRes = await handleMcpMessage({
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: {
          name: 'forma_export',
          arguments: { source, format: 'step', outputPath: stepPath },
        },
      });
      const stepOut = extractToolText(stepRes);
      expect(stepOut.isError).toBe(false);
      const stepMeta = JSON.parse(stepOut.text) as { ok: boolean; bytes: number; format: string };
      expect(stepMeta.ok).toBe(true);
      expect(stepMeta.format).toBe('step');
      expect(stepMeta.bytes).toBeGreaterThan(200);
      expect(fs.existsSync(stepPath)).toBe(true);
      const stepText = fs.readFileSync(stepPath, 'utf8');
      expect(stepText).toContain('ISO-10303-21');

      // 3MF export
      const mfRes = await handleMcpMessage({
        jsonrpc: '2.0',
        id: 31,
        method: 'tools/call',
        params: {
          name: 'forma_export',
          arguments: { source, format: '3mf', outputPath: threeMfPath },
        },
      });
      const mfOut = extractToolText(mfRes);
      expect(mfOut.isError).toBe(false);
      const mfMeta = JSON.parse(mfOut.text) as { ok: boolean; bytes: number; format: string };
      expect(mfMeta.ok).toBe(true);
      expect(mfMeta.format).toBe('3mf');
      expect(mfMeta.bytes).toBeGreaterThan(200);
      expect(fs.existsSync(threeMfPath)).toBe(true);
      const mfBytes = fs.readFileSync(threeMfPath);
      // ZIP local file header magic: PK\x03\x04
      expect(mfBytes[0]).toBe(0x50);
      expect(mfBytes[1]).toBe(0x4b);
      expect(mfBytes[2]).toBe(0x03);
      expect(mfBytes[3]).toBe(0x04);

      // SVG export
      const svgRes = await handleMcpMessage({
        jsonrpc: '2.0',
        id: 32,
        method: 'tools/call',
        params: {
          name: 'forma_export',
          arguments: { source, format: 'svg', outputPath: svgPath, view: 'top' },
        },
      });
      const svgOut = extractToolText(svgRes);
      expect(svgOut.isError).toBe(false);
      expect(fs.readFileSync(svgPath, 'utf8')).toContain('<svg');
    },
    60_000
  );
});

describe('Forma CLI (runCli)', () => {
  it('supports presets, spec, and --help commands', async () => {
    let out = '';
    const codePresets = await runCli(['presets'], { stdout: (s) => (out += s), stderr: () => {} });
    expect(codePresets).toBe(0);
    expect(out).toContain('motor-mount');
    expect(out).toContain('spur-gearbox');

    let specOut = '';
    const codeSpec = await runCli(['spec'], { stdout: (s) => (specOut += s), stderr: () => {} });
    expect(codeSpec).toBe(0);
    expect(specOut).toContain('Forma CAD DSL Reference');

    let helpOut = '';
    const codeHelp = await runCli(['--help'], { stdout: (s) => (helpOut += s), stderr: () => {} });
    expect(codeHelp).toBe(0);
    expect(helpOut).toContain('forma check');
    expect(helpOut).toContain('forma export');
  });

  it(
    'runs check (--json and human) and export end-to-end including auto-loading import_step assets',
    async () => {
      const [fs, path] = await Promise.all([getNodeFs(), getNodePath()]);
      const tmpDir = await makeTempDir('forma-cli-test-');

      // 1. Export a base part to STEP in tmpDir
      const baseFormaPath = path.join(tmpDir, 'base.forma');
      const baseStepPath = path.join(tmpDir, 'base.step');
      const baseDxfPath = path.join(tmpDir, 'base.dxf');
      fs.writeFileSync(
        baseFormaPath,
        'part base = box(24mm, 24mm, 10mm) |> color("#5b8def")\n'
      );

      let exportOut = '';
      let exportErr = '';
      const exportCode = await runCli(
        ['export', baseFormaPath, '--step', baseStepPath, '--dxf', baseDxfPath, '--view', 'top'],
        { stdout: (s) => (exportOut += s), stderr: (s) => (exportErr += s) }
      );
      expect(exportErr).toBe('');
      expect(exportCode).toBe(0);
      expect(exportOut).toContain('STEP');
      expect(exportOut).toContain('DXF');
      expect(fs.existsSync(baseStepPath)).toBe(true);
      expect(fs.readFileSync(baseDxfPath, 'utf8')).toContain('ENTITIES');

      // 2. Check a second .forma file that calls import_step("base.step") from the same directory!
      const derivedFormaPath = path.join(tmpDir, 'derived.forma');
      fs.writeFileSync(
        derivedFormaPath,
        'part machined = import_step("base.step") |> hole(d: 6mm, face: top, at: [0mm, 0mm, 10mm], through: true)\n'
      );

      let checkJsonOut = '';
      let checkJsonErr = '';
      const checkCode = await runCli(
        ['check', derivedFormaPath, '--material', 'steel304', '--json'],
        { stdout: (s) => (checkJsonOut += s), stderr: (s) => (checkJsonErr += s) }
      );
      expect(checkJsonErr).toBe('');
      expect(checkCode).toBe(0);

      const parsed = JSON.parse(checkJsonOut) as FormaInspectionReport & { file: string };
      expect(parsed.ok).toBe(true);
      expect(parsed.parts).toHaveLength(1);
      expect(parsed.dfm.material.id).toBe('steel304');
      expect(parsed.parts[0].volumeMm3).toBeGreaterThan(5_000);

      // 3. Invalid .forma file exits with code 1
      const brokenPath = path.join(tmpDir, 'broken.forma');
      fs.writeFileSync(brokenPath, 'part bad = box(10mm, , 5mm)\n');
      const failCode = await runCli(['check', brokenPath], {
        stdout: () => {},
        stderr: () => {},
      });
      expect(failCode).toBe(1);
    },
    60_000
  );
});
