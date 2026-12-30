import { FORMA_LANGUAGE_SPEC } from '../ai/promptBuilder';
import { MATERIAL_LIST, type MaterialId } from '../analysis/dfm';
import { CAD_PRESETS } from '../examples/presets';
import type { ProjectionView } from '../export/export2d';
import {
  compileAndExportBatch,
  compileAndInspectForma,
  getNodeFs,
  getNodePath,
  getNodeProcess,
  getNodeReadline,
  isMainModule,
  isValidExportFormat,
  isValidMaterialId,
  isValidProjectionView,
  type FormaExportFormat,
} from './nodeKernel';

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 & Model Context Protocol (MCP 2024-11-05) Types
// ---------------------------------------------------------------------------

export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const MCP_SERVER_INFO = {
  name: 'forma-cad-mcp',
  version: '0.4.0',
} as const;

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcError;
}

export interface McpTextContent {
  type: 'text';
  text: string;
}

export interface McpToolCallResult {
  content: McpTextContent[];
  isError?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const JSONRPC_PARSE_ERROR = -32700;
const JSONRPC_INVALID_REQUEST = -32600;
const JSONRPC_METHOD_NOT_FOUND = -32601;
const JSONRPC_INVALID_PARAMS = -32602;
const JSONRPC_INTERNAL_ERROR = -32603;

const MATERIAL_ENUM = MATERIAL_LIST.map((m) => m.id);

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'forma_language_spec',
    description:
      'Returns the complete Forma CAD DSL reference (v0.3/v0.4) including primitives, 2D profiles, pipe operations, standard hardware library, resilient geometric selectors, and engineering best practices.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'forma_compile_and_analyze',
    description:
      'Compiles parametric .forma CAD source code in the real OpenCASCADE B-Rep WASM kernel and returns exact diagnostics, per-part bounding boxes (min/max/size), face/edge/triangle counts, semantic face grounding, exact mass/volume/Center-of-Mass/overhangs/DFM score, and multi-part assembly collision & clearance analysis.',
    inputSchema: {
      type: 'object',
      properties: {
        source: {
          type: 'string',
          description: 'Forma CAD DSL source code (.forma) to compile and analyze.',
        },
        material: {
          type: 'string',
          enum: MATERIAL_ENUM,
          description:
            'Material preset for mass, cost, and DFM calculation (default: "pla").',
        },
        stepFiles: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description:
            'Optional map of STEP filenames (e.g. "bracket.step") to UTF-8 STEP file text for import_step().',
        },
      },
      required: ['source'],
      additionalProperties: false,
    },
  },
  {
    name: 'forma_export',
    description:
      'Compiles .forma CAD source code in the real OpenCASCADE B-Rep WASM kernel and writes a fabrication-ready CAD file (STEP, STL, 3MF, 1:1 SVG, or AutoCAD DXF) directly to outputPath on disk.',
    inputSchema: {
      type: 'object',
      properties: {
        source: {
          type: 'string',
          description: 'Forma CAD DSL source code (.forma) to compile and export.',
        },
        format: {
          type: 'string',
          enum: ['step', 'stl', '3mf', 'svg', 'dxf'],
          description: 'Target CAD or fabrication output format.',
        },
        outputPath: {
          type: 'string',
          description: 'Destination file path on disk where the exported bytes will be written.',
        },
        view: {
          type: 'string',
          enum: ['top', 'front', 'right'],
          description:
            'Orthographic projection view for "svg" and "dxf" exports (default: "top").',
        },
        stepFiles: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description:
            'Optional map of STEP filenames to UTF-8 STEP file text for import_step().',
        },
      },
      required: ['source', 'format', 'outputPath'],
      additionalProperties: false,
    },
  },
  {
    name: 'forma_list_presets',
    description:
      'Lists all built-in Forma CAD showcase presets (id, name, subtitle), optionally including their complete .forma source code.',
    inputSchema: {
      type: 'object',
      properties: {
        includeCode: {
          type: 'boolean',
          description:
            'When true, includes the full .forma source code for every preset (default: false).',
        },
      },
      additionalProperties: false,
    },
  },
];

// ---------------------------------------------------------------------------
// Response Helpers & Argument Validation
// ---------------------------------------------------------------------------

function okResponse(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function errResponse(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown
): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data !== undefined ? { code, message, data } : { code, message },
  };
}

function toolText(text: string, isError = false): McpToolCallResult {
  return isError
    ? { content: [{ type: 'text', text }], isError: true }
    : { content: [{ type: 'text', text }] };
}

function toolJson(payload: unknown, isError = false): McpToolCallResult {
  return toolText(JSON.stringify(payload, null, 2), isError);
}

function parseStepFilesArg(raw: unknown): Record<string, string> | undefined | { error: string } {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: '"stepFiles" must be an object mapping filename strings to STEP UTF-8 strings.' };
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== 'string') {
      return { error: `stepFiles["${k}"] must be a string.` };
    }
    out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// MCP Tool Execution
// ---------------------------------------------------------------------------

async function executeMcpTool(
  toolName: string,
  args: Record<string, unknown>
): Promise<McpToolCallResult | { invalidTool: string }> {
  switch (toolName) {
    case 'forma_language_spec': {
      return toolText(FORMA_LANGUAGE_SPEC);
    }

    case 'forma_list_presets': {
      const includeCode = args.includeCode === true;
      const presets = CAD_PRESETS.map((p) =>
        includeCode
          ? { id: p.id, name: p.name, subtitle: p.subtitle, code: p.code }
          : { id: p.id, name: p.name, subtitle: p.subtitle }
      );
      return toolJson({ count: presets.length, presets });
    }

    case 'forma_compile_and_analyze': {
      if (typeof args.source !== 'string') {
        return toolJson({ ok: false, error: 'Missing required string argument "source".' }, true);
      }

      let material: MaterialId = 'pla';
      if (args.material !== undefined) {
        if (typeof args.material !== 'string' || !isValidMaterialId(args.material)) {
          return toolJson(
            {
              ok: false,
              error: `Invalid material "${String(args.material)}". Supported: ${MATERIAL_ENUM.join(', ')}`,
            },
            true
          );
        }
        material = args.material;
      }

      const stepFiles = parseStepFilesArg(args.stepFiles);
      if (stepFiles && 'error' in stepFiles) {
        return toolJson({ ok: false, error: stepFiles.error }, true);
      }

      const report = await compileAndInspectForma(args.source, {
        material,
        importedAssets: stepFiles,
      });

      return toolJson(report, false);
    }

    case 'forma_export': {
      if (typeof args.source !== 'string') {
        return toolJson({ ok: false, error: 'Missing required string argument "source".' }, true);
      }

      if (typeof args.format !== 'string' || !isValidExportFormat(args.format)) {
        return toolJson(
          {
            ok: false,
            error: `Invalid format "${String(args.format)}". Supported: step, stl, 3mf, svg, dxf`,
          },
          true
        );
      }
      const format: FormaExportFormat = args.format;

      if (typeof args.outputPath !== 'string' || args.outputPath.trim().length === 0) {
        return toolJson(
          { ok: false, error: 'Missing required non-empty string argument "outputPath".' },
          true
        );
      }

      let view: ProjectionView = 'top';
      if (args.view !== undefined) {
        if (typeof args.view !== 'string' || !isValidProjectionView(args.view)) {
          return toolJson(
            {
              ok: false,
              error: `Invalid view "${String(args.view)}". Supported: top, front, right`,
            },
            true
          );
        }
        view = args.view;
      }

      const stepFiles = parseStepFilesArg(args.stepFiles);
      if (stepFiles && 'error' in stepFiles) {
        return toolJson({ ok: false, error: stepFiles.error }, true);
      }

      const [fs, path] = await Promise.all([getNodeFs(), getNodePath()]);
      const resolvedOut = path.resolve(args.outputPath);
      const baseName = path.basename(resolvedOut, path.extname(resolvedOut)) || 'forma-model';

      const batch = await compileAndExportBatch(
        args.source,
        [
          {
            format,
            view: format === 'svg' || format === 'dxf' ? view : undefined,
            baseFilename: baseName,
          },
        ],
        { importedAssets: stepFiles }
      );

      if (!batch.ok || batch.artifacts.length === 0) {
        return toolJson(
          {
            ok: false,
            error:
              batch.errorCount > 0
                ? `Compilation failed with ${batch.errorCount} error(s).`
                : 'Program produced no solid parts to export.',
            diagnostics: batch.diagnostics,
          },
          true
        );
      }

      const artifact = batch.artifacts[0];
      fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
      fs.writeFileSync(resolvedOut, artifact.data);

      return toolJson({
        ok: true,
        format,
        outputPath: resolvedOut,
        bytes: artifact.data.byteLength,
        partCount: batch.partCount,
        ...(artifact.view ? { view: artifact.view } : {}),
      });
    }

    default:
      return { invalidTool: toolName };
  }
}

// ---------------------------------------------------------------------------
// Core JSON-RPC 2.0 MCP Dispatcher (Directly Unit-Testable)
// ---------------------------------------------------------------------------

/**
 * Handles a single JSON-RPC 2.0 MCP message and returns a JSON-RPC response,
 * or `null` for notifications (such as `notifications/initialized`) which must
 * not elicit a reply.
 */
export async function handleMcpMessage(
  msg: JsonRpcRequest
): Promise<JsonRpcResponse | null> {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    const id = msg && typeof msg === 'object' && 'id' in msg ? (msg.id ?? null) : null;
    return errResponse(id, JSONRPC_INVALID_REQUEST, 'Invalid JSON-RPC 2.0 request.');
  }

  // Notifications have no `id` (or use the `notifications/*` namespace) and receive no response
  if (msg.method === 'notifications/initialized' || msg.method.startsWith('notifications/')) {
    return null;
  }

  const isNotification = msg.id === undefined;
  const id: JsonRpcId = msg.id ?? null;

  try {
    switch (msg.method) {
      case 'initialize': {
        if (isNotification) return null;
        return okResponse(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: MCP_SERVER_INFO,
        });
      }

      case 'ping': {
        if (isNotification) return null;
        return okResponse(id, {});
      }

      case 'tools/list': {
        if (isNotification) return null;
        return okResponse(id, { tools: MCP_TOOLS });
      }

      case 'tools/call': {
        if (isNotification) return null;
        const params = msg.params;
        if (!params || typeof params !== 'object' || typeof params.name !== 'string') {
          return errResponse(id, JSONRPC_INVALID_PARAMS, 'tools/call requires params.name.');
        }

        const rawArgs = params.arguments;
        if (rawArgs !== undefined && (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))) {
          return errResponse(id, JSONRPC_INVALID_PARAMS, 'tools/call params.arguments must be an object.');
        }

        const toolResult = await executeMcpTool(
          params.name,
          (rawArgs as Record<string, unknown> | undefined) ?? {}
        );

        if ('invalidTool' in toolResult) {
          return errResponse(id, JSONRPC_INVALID_PARAMS, `Unknown tool: ${toolResult.invalidTool}`);
        }

        return okResponse(id, toolResult);
      }

      default: {
        if (isNotification) return null;
        return errResponse(id, JSONRPC_METHOD_NOT_FOUND, `Method not found: ${msg.method}`);
      }
    }
  } catch (err) {
    if (isNotification) return null;
    const message = err instanceof Error ? err.message : String(err);
    return errResponse(id, JSONRPC_INTERNAL_ERROR, message);
  }
}

// ---------------------------------------------------------------------------
// Stdio JSON-RPC 2.0 Transport (100% Pure stdout JSON-RPC, Logs to stderr Only)
// ---------------------------------------------------------------------------

/**
 * Starts the newline-delimited JSON-RPC 2.0 MCP server on stdin/stdout.
 * All diagnostics and lifecycle logs go strictly to stderr so stdout carries
 * only valid JSON-RPC frames.
 */
export async function startStdioMcpServer(): Promise<void> {
  const proc = getNodeProcess();
  const readline = await getNodeReadline();

  const logErr = (msg: string): void => {
    proc.stderr.write(`[forma-mcp] ${msg}\n`);
  };

  const writeResponse = (response: JsonRpcResponse): void => {
    proc.stdout.write(`${JSON.stringify(response)}\n`);
  };

  logErr(`Started ${MCP_SERVER_INFO.name} v${MCP_SERVER_INFO.version} (MCP ${MCP_PROTOCOL_VERSION})`);

  const rl = readline.createInterface({
    input: proc.stdin,
    crlfDelay: Infinity,
    terminal: false,
  });

  // Process incoming messages strictly in arrival order
  let queue: Promise<void> = Promise.resolve();

  rl.on('line', (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) return;

    queue = queue.then(async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        logErr(`JSON parse error: ${reason}`);
        writeResponse(errResponse(null, JSONRPC_PARSE_ERROR, `Parse error: ${reason}`));
        return;
      }

      try {
        const response = await handleMcpMessage(parsed as JsonRpcRequest);
        if (response !== null) {
          writeResponse(response);
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        logErr(`Unhandled error: ${reason}`);
        const id =
          parsed && typeof parsed === 'object' && 'id' in parsed
            ? ((parsed as { id?: JsonRpcId }).id ?? null)
            : null;
        writeResponse(errResponse(id, JSONRPC_INTERNAL_ERROR, reason));
      }
    });
  });

  rl.on('close', () => {
    void queue.finally(() => {
      logErr('stdin closed; shutting down.');
    });
  });
}

// Self-invoke only when launched directly as the MCP stdio server binary
void isMainModule(import.meta.url).then(async (isMain) => {
  if (!isMain) return;
  await startStdioMcpServer();
});
