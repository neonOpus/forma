/// <reference types="vite/client" />
import opencascade from 'replicad-opencascadejs/src/replicad_single.js';
import opencascadeWasm from 'replicad-opencascadejs/src/replicad_single.wasm?url';
import { setOC } from 'replicad';
import type { OpenCascadeInstance } from 'replicad-opencascadejs';
import { evaluateProgram, exportPartsToBytes } from './evaluator';
import type {
  BuildResult,
  ExportResult,
  WorkerBuildPart,
  WorkerBuildResult,
  WorkerRequest,
  WorkerResponse,
} from './types';

type OCInitFn = (options?: {
  locateFile?: (path: string) => string;
}) => Promise<OpenCascadeInstance>;

const ctx: DedicatedWorkerGlobalScope = self as unknown as DedicatedWorkerGlobalScope;

let initPromise: Promise<{ kernelName: string; initMs: number }> | null = null;
/** Tracks last sent contentHash per part ID for delta build transfers */
let lastSentPartHashes = new Map<string, string>();

function post(msg: WorkerResponse, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) {
    ctx.postMessage(msg, transfer);
  } else {
    ctx.postMessage(msg);
  }
}

async function ensureInitialized(): Promise<{ kernelName: string; initMs: number }> {
  if (!initPromise) {
    initPromise = (async () => {
      const start = performance.now();
      post({ type: 'status', message: 'Loading OpenCASCADE WASM kernel...' });
      const initOC = opencascade as unknown as OCInitFn;
      const OC = await initOC({
        locateFile: () => opencascadeWasm,
      });
      setOC(OC);
      const initMs = Math.round(performance.now() - start);
      return { kernelName: 'OpenCASCADE (WASM)', initMs };
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

ctx.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;

  try {
    if (req.type === 'init') {
      const info = await ensureInitialized();
      post({ type: 'ready', kernelName: info.kernelName, initMs: info.initMs });
      return;
    }

    if (req.type === 'build') {
      await ensureInitialized();
      const evaluated = evaluateProgram(req.source, {
        importedAssets: req.importedAssets,
        lod: req.lod,
      });

      // Free raw B-Rep shapes now that tessellation is complete
      for (const rp of evaluated.rawParts) {
        try {
          rp.shape.delete();
        } catch {
          // ignore
        }
      }

      const deltaParts: WorkerBuildPart[] = [];
      const transfer: Transferable[] = [];
      const nextSentHashes = new Map<string, string>();

      for (const part of evaluated.parts) {
        const hash = part.contentHash;
        if (hash && lastSentPartHashes.get(part.id) === hash) {
          deltaParts.push({
            id: part.id,
            name: part.name,
            contentHash: hash,
            unchanged: true,
            span: part.span,
          });
          nextSentHashes.set(part.id, hash);
        } else {
          deltaParts.push(part);
          if (hash) {
            nextSentHashes.set(part.id, hash);
          }
          transfer.push(
            part.positions.buffer,
            part.normals.buffer,
            part.indices.buffer,
            part.triangleFaceIds.buffer
          );
        }
      }

      lastSentPartHashes = nextSentHashes;

      const result: WorkerBuildResult = {
        requestId: req.requestId,
        parts: deltaParts,
        diagnostics: evaluated.diagnostics,
        stats: evaluated.stats,
      };

      post({ type: 'buildResult', result }, transfer);
      return;
    }

    if (req.type === 'verifyBuild') {
      await ensureInitialized();
      const evaluated = evaluateProgram(req.source, {
        importedAssets: req.importedAssets,
        lod: req.lod,
      });

      for (const rp of evaluated.rawParts) {
        try {
          rp.shape.delete();
        } catch {
          // ignore
        }
      }

      const result: BuildResult = {
        requestId: req.verifyRequestId,
        parts: evaluated.parts,
        diagnostics: evaluated.diagnostics,
        stats: evaluated.stats,
      };

      const transfer: Transferable[] = [];
      for (const part of result.parts) {
        transfer.push(
          part.positions.buffer,
          part.normals.buffer,
          part.indices.buffer,
          part.triangleFaceIds.buffer
        );
      }

      post(
        { type: 'verifyBuildResult', verifyRequestId: req.verifyRequestId, result },
        transfer
      );
      return;
    }

    if (req.type === 'export') {
      await ensureInitialized();
      const evaluated = evaluateProgram(req.source, {
        importedAssets: req.importedAssets,
        skipTessellation: true,
      });
      try {
        const exported = await exportPartsToBytes(
          evaluated.rawParts,
          req.format,
          req.partName
        );
        const result: ExportResult = {
          requestId: req.requestId,
          format: req.format,
          filename: exported.filename,
          data: exported.data,
        };
        post({ type: 'exportResult', result }, [exported.data.buffer]);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const result: ExportResult = {
          requestId: req.requestId,
          format: req.format,
          filename: '',
          data: new Uint8Array(0),
          error: message,
        };
        post({ type: 'exportResult', result });
      } finally {
        for (const rp of evaluated.rawParts) {
          try {
            rp.shape.delete();
          } catch {
            // ignore
          }
        }
      }
      return;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const requestId = 'requestId' in req ? req.requestId : undefined;
    const verifyRequestId = 'verifyRequestId' in req ? req.verifyRequestId : undefined;
    post({ type: 'error', message, requestId, verifyRequestId });
  }
};
