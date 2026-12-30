/**
 * Forma CAD — Lightweight Off-Main-Thread Analysis & Drawing Client
 *
 * Wraps `analysisWorker.ts` with:
 *  - Automatic `partsByKey` synchronization (`syncParts`) so geometry buffers are cloned
 *    to the worker once per CAD build rather than on every slider/load/theme edit.
 *  - Per-kind latest-wins cancellation & coalescing: rapid slider drags never flood the
 *    worker queue; only the newest pending request per task kind runs, and stale promises
 *    reject cleanly with `AnalysisCancelledError`.
 *  - Graceful async direct-execution fallback when `typeof Worker === 'undefined'`
 *    (Vitest, Node CLI, SSR) preserving identical API & cancellation semantics.
 */

import type { TessellatedPart } from '../kernel/types';
import {
  analyzeAssemblyClearance,
  type AssemblyClearanceOptions,
  type AssemblyClearanceReport,
} from './interference';
import {
  runMeshConvergenceStudy,
  solveVoxelFem,
  type FemSolveOptions,
  type FemSolveReport,
} from './femSolver';
import type { BRepMeshAudit, FemConvergenceResult } from './femTypes';
import { auditBRepMeshQuality } from './meshQuality';
import {
  analyzeWallThickness,
  type WallThicknessReport,
} from './wallThickness';
import {
  generateDrawingSheet,
  type DrawingSheetOptions,
  type DrawingSheetResult,
} from '../export/drawingSheet';
import type {
  AnalysisResultMap,
  AnalysisTaskKind,
  AnalysisWorkerRequest,
  AnalysisWorkerResponse,
  PartsCacheKey,
} from './analysisWorker';

export type {
  AnalysisResultMap,
  AnalysisTaskKind,
  AnalysisWorkerRequest,
  AnalysisWorkerResponse,
  PartsCacheKey,
};

export interface WallThicknessOptions {
  minSafeWallMm?: number;
}

export class AnalysisCancelledError extends Error {
  readonly cancelled = true;
  readonly kind: AnalysisTaskKind;
  readonly requestId: number;

  constructor(kind: AnalysisTaskKind, requestId: number, reason = 'superseded') {
    super(`Analysis request "${kind}" (#${requestId}) cancelled (${reason})`);
    this.name = 'AnalysisCancelledError';
    this.kind = kind;
    this.requestId = requestId;
  }
}

export function isAnalysisCancelledError(err: unknown): err is AnalysisCancelledError {
  return (
    err instanceof AnalysisCancelledError ||
    (typeof err === 'object' &&
      err !== null &&
      (err as { cancelled?: unknown }).cancelled === true)
  );
}

interface QueuedJob<K extends AnalysisTaskKind = AnalysisTaskKind> {
  kind: K;
  requestId: number;
  partsKey: string;
  parts: TessellatedPart[];
  payload: AnalysisWorkerRequest;
  resolve: (value: AnalysisResultMap[K]) => void;
  reject: (err: Error) => void;
}

const SYNCED_KEY_LIMIT = 4;

export class AnalysisClient {
  private worker: Worker | null = null;
  private nextRequestId = 1;
  private nextAutoKeyId = 1;
  private disposed = false;

  /** Tracks which partsKey versions have already been pushed into the worker cache (LRU size 4) */
  private syncedKeys = new Set<string>();
  private autoKeyByPartsRef = new WeakMap<TessellatedPart[], string>();

  /** Latest issued requestId per kind for strict latest-wins cancellation */
  private latestIdByKind = new Map<AnalysisTaskKind, number>();

  /** At most ONE job actively running in the worker (or direct microtask) at a time */
  private inFlight: QueuedJob | null = null;

  /** Per-kind coalesced pending queue (at most ONE newest waiting job per kind) */
  private queuedByKind = new Map<AnalysisTaskKind, QueuedJob>();

  constructor(options?: { disableWorker?: boolean }) {
    if (!options?.disableWorker && typeof Worker !== 'undefined') {
      try {
        const w = new Worker(new URL('./analysisWorker.ts', import.meta.url), {
          type: 'module',
        });
        w.onmessage = (event: MessageEvent<AnalysisWorkerResponse>) => {
          this.handleWorkerMessage(event.data);
        };
        w.onerror = (event: ErrorEvent) => {
          const err = new Error(event.message || 'Analysis worker error');
          this.handleWorkerError(err);
        };
        this.worker = w;
      } catch {
        // Non-browser or bundler-free environment: seamlessly fall back to async direct execution
        this.worker = null;
      }
    }
  }

  /** True when backed by a live Web Worker thread; false in Node/Vitest fallback mode. */
  get isWorkerBacked(): boolean {
    return this.worker !== null && !this.disposed;
  }

  /**
   * Push `parts` into the worker's `partsByKey` cache once for the given version key.
   * Subsequent requests referencing the same `partsKey` (or same `parts` array reference)
   * skip structured-cloning geometry buffers across the worker boundary.
   */
  syncParts(partsKey: PartsCacheKey, parts: TessellatedPart[]): void {
    if (this.disposed) return;
    const keyStr = String(partsKey);
    this.autoKeyByPartsRef.set(parts, keyStr);

    if (!this.worker) return;
    if (this.syncedKeys.has(keyStr)) {
      // Refresh LRU order
      this.syncedKeys.delete(keyStr);
      this.syncedKeys.add(keyStr);
      return;
    }

    this.worker.postMessage({
      type: 'syncParts',
      partsKey: keyStr,
      parts,
    } satisfies AnalysisWorkerRequest);

    this.syncedKeys.add(keyStr);
    while (this.syncedKeys.size > SYNCED_KEY_LIMIT) {
      const oldest = this.syncedKeys.values().next().value;
      if (oldest === undefined) break;
      this.syncedKeys.delete(oldest);
    }
  }

  /** Clear one or all cached `parts` snapshots inside the worker. */
  clearParts(partsKey?: PartsCacheKey): void {
    if (this.disposed) return;
    if (partsKey !== undefined) {
      const keyStr = String(partsKey);
      this.syncedKeys.delete(keyStr);
      this.worker?.postMessage({
        type: 'clearParts',
        partsKey: keyStr,
      } satisfies AnalysisWorkerRequest);
    } else {
      this.syncedKeys.clear();
      this.worker?.postMessage({
        type: 'clearParts',
      } satisfies AnalysisWorkerRequest);
    }
  }

  analyzeClearance(
    parts: TessellatedPart[],
    options?: AssemblyClearanceOptions,
    partsKey?: PartsCacheKey,
  ): Promise<AssemblyClearanceReport> {
    return this.enqueue('clearance', parts, partsKey, (requestId, keyStr) => ({
      type: 'clearance',
      requestId,
      partsKey: keyStr,
      options,
    }));
  }

  solveFem(
    parts: TessellatedPart[],
    options: FemSolveOptions,
    partsKey?: PartsCacheKey,
  ): Promise<FemSolveReport> {
    return this.enqueue('fem', parts, partsKey, (requestId, keyStr) => ({
      type: 'fem',
      requestId,
      partsKey: keyStr,
      options,
    }));
  }

  runFemConvergence(
    parts: TessellatedPart[],
    options: FemSolveOptions,
    partsKey?: PartsCacheKey,
  ): Promise<FemConvergenceResult> {
    return this.enqueue('femConvergence', parts, partsKey, (requestId, keyStr) => ({
      type: 'femConvergence',
      requestId,
      partsKey: keyStr,
      options,
    }));
  }

  analyzeWallThickness(
    parts: TessellatedPart[],
    options?: number | WallThicknessOptions,
    partsKey?: PartsCacheKey,
  ): Promise<WallThicknessReport> {
    const minSafeWallMm =
      typeof options === 'number' ? options : options?.minSafeWallMm;
    return this.enqueue('wallThickness', parts, partsKey, (requestId, keyStr) => ({
      type: 'wallThickness',
      requestId,
      partsKey: keyStr,
      minSafeWallMm,
    }));
  }

  auditMeshQuality(
    parts: TessellatedPart[],
    partsKey?: PartsCacheKey,
  ): Promise<BRepMeshAudit> {
    return this.enqueue('meshQuality', parts, partsKey, (requestId, keyStr) => ({
      type: 'meshQuality',
      requestId,
      partsKey: keyStr,
    }));
  }

  generateDrawingSheet(
    parts: TessellatedPart[],
    options?: DrawingSheetOptions,
    partsKey?: PartsCacheKey,
  ): Promise<DrawingSheetResult> {
    return this.enqueue('drawingSheet', parts, partsKey, (requestId, keyStr) => ({
      type: 'drawingSheet',
      requestId,
      partsKey: keyStr,
      options,
    }));
  }

  /**
   * Cancels pending/in-flight requests for a specific task kind, or all kinds when omitted.
   */
  cancel(kind?: AnalysisTaskKind): void {
    const kinds: AnalysisTaskKind[] = kind
      ? [kind]
      : ['clearance', 'fem', 'femConvergence', 'wallThickness', 'meshQuality', 'drawingSheet'];

    for (const k of kinds) {
      // Advance latest watermark so any in-flight job of this kind rejects as cancelled upon completion
      this.latestIdByKind.set(k, this.nextRequestId++);

      const queued = this.queuedByKind.get(k);
      if (queued) {
        this.queuedByKind.delete(k);
        queued.reject(new AnalysisCancelledError(k, queued.requestId, 'cancelled'));
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }

    const err = new Error('AnalysisClient disposed');
    if (this.inFlight) {
      const job = this.inFlight;
      this.inFlight = null;
      job.reject(err);
    }
    for (const job of this.queuedByKind.values()) {
      job.reject(err);
    }
    this.queuedByKind.clear();
    this.syncedKeys.clear();
  }

  private resolvePartsKey(parts: TessellatedPart[], explicitKey?: PartsCacheKey): string {
    if (explicitKey !== undefined) {
      return String(explicitKey);
    }
    const existing = this.autoKeyByPartsRef.get(parts);
    if (existing) return existing;
    const generated = `auto-${this.nextAutoKeyId++}`;
    this.autoKeyByPartsRef.set(parts, generated);
    return generated;
  }

  private enqueue<K extends AnalysisTaskKind>(
    kind: K,
    parts: TessellatedPart[],
    explicitKey: PartsCacheKey | undefined,
    buildPayload: (requestId: number, partsKey: string) => AnalysisWorkerRequest,
  ): Promise<AnalysisResultMap[K]> {
    if (this.disposed) {
      return Promise.reject(new Error('AnalysisClient has been disposed'));
    }

    const requestId = this.nextRequestId++;
    this.latestIdByKind.set(kind, requestId);

    // Supersede any queued (not-yet-dispatched) job of the same kind immediately
    const prevQueued = this.queuedByKind.get(kind);
    if (prevQueued) {
      this.queuedByKind.delete(kind);
      prevQueued.reject(new AnalysisCancelledError(kind, prevQueued.requestId, 'superseded'));
    }

    const keyStr = this.resolvePartsKey(parts, explicitKey);
    const payload = buildPayload(requestId, keyStr);

    return new Promise<AnalysisResultMap[K]>((resolve, reject) => {
      const job: QueuedJob<K> = {
        kind,
        requestId,
        partsKey: keyStr,
        parts,
        payload,
        resolve,
        reject,
      };
      this.queuedByKind.set(kind, job as unknown as QueuedJob);
      this.pumpQueue();
    });
  }

  private pumpQueue(): void {
    if (this.disposed || this.inFlight !== null || this.queuedByKind.size === 0) {
      return;
    }

    const nextEntry = this.queuedByKind.entries().next();
    if (nextEntry.done) return;
    const [kind, job] = nextEntry.value;
    this.queuedByKind.delete(kind);

    // Guard against already-superseded jobs before dispatch
    if (this.latestIdByKind.get(job.kind) !== job.requestId) {
      job.reject(new AnalysisCancelledError(job.kind, job.requestId, 'superseded'));
      this.pumpQueue();
      return;
    }

    this.inFlight = job;

    if (this.worker) {
      this.syncParts(job.partsKey, job.parts);
      this.worker.postMessage(job.payload);
      return;
    }

    // Direct async fallback (Vitest / Node / SSR) preserving exact latest-wins semantics
    queueMicrotask(() => {
      if (this.disposed) return;
      if (this.inFlight !== job) return;
      this.inFlight = null;

      if (this.latestIdByKind.get(job.kind) !== job.requestId) {
        job.reject(new AnalysisCancelledError(job.kind, job.requestId, 'superseded'));
        this.pumpQueue();
        return;
      }

      try {
        const result = this.executeDirect(job.payload, job.parts);
        if (this.latestIdByKind.get(job.kind) !== job.requestId) {
          job.reject(new AnalysisCancelledError(job.kind, job.requestId, 'superseded'));
        } else {
          job.resolve(result as never);
        }
      } catch (err) {
        job.reject(err instanceof Error ? err : new Error(String(err)));
      } finally {
        this.pumpQueue();
      }
    });
  }

  private executeDirect(
    req: AnalysisWorkerRequest,
    parts: TessellatedPart[],
  ): AnalysisResultMap[AnalysisTaskKind] {
    switch (req.type) {
      case 'clearance':
        return analyzeAssemblyClearance(parts, req.options);
      case 'fem':
        return solveVoxelFem(parts, req.options);
      case 'femConvergence':
        return runMeshConvergenceStudy(parts, req.options);
      case 'wallThickness':
        return analyzeWallThickness(parts, req.minSafeWallMm);
      case 'meshQuality':
        return auditBRepMeshQuality(parts);
      case 'drawingSheet':
        return generateDrawingSheet(parts, req.options);
      default:
        throw new Error(`Unsupported direct analysis request type: ${(req as { type: string }).type}`);
    }
  }

  private handleWorkerMessage(msg: AnalysisWorkerResponse): void {
    const job = this.inFlight;
    if (!job || job.requestId !== msg.requestId) {
      return;
    }
    this.inFlight = null;

    const isLatest = this.latestIdByKind.get(job.kind) === job.requestId;
    if (!isLatest) {
      job.reject(new AnalysisCancelledError(job.kind, job.requestId, 'superseded'));
    } else if (msg.type === 'error') {
      job.reject(new Error(msg.message));
    } else {
      job.resolve(msg.result as never);
    }

    this.pumpQueue();
  }

  private handleWorkerError(err: Error): void {
    if (this.inFlight) {
      const job = this.inFlight;
      this.inFlight = null;
      job.reject(err);
    }
    for (const job of this.queuedByKind.values()) {
      job.reject(err);
    }
    this.queuedByKind.clear();
  }
}

let sharedClient: AnalysisClient | null = null;

export function getAnalysisClient(): AnalysisClient {
  if (!sharedClient) {
    sharedClient = new AnalysisClient();
  }
  return sharedClient;
}

export function disposeAnalysisClient(): void {
  if (sharedClient) {
    sharedClient.dispose();
    sharedClient = null;
  }
}
