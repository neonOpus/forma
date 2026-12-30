import type {
  BuildResult,
  BuildStats,
  EvaluateLod,
  ExportFormat,
  ExportResult,
  TessellatedPart,
  WorkerBuildPart,
  WorkerRequest,
  WorkerResponse,
} from './types';

interface PendingRequest<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
}

interface QueuedBuildEntry extends PendingRequest<BuildResult> {
  requestId: number;
  source: string;
  importedAssets?: Record<string, string>;
  lod?: EvaluateLod;
}

const EMPTY_STATS: BuildStats = {
  parseMs: 0,
  evalMs: 0,
  tessellateMs: 0,
  totalMs: 0,
  partCount: 0,
  faceCount: 0,
  edgeCount: 0,
  triangleCount: 0,
  cacheHits: 0,
};

function isUnchangedStub(part: WorkerBuildPart): part is Extract<WorkerBuildPart, { unchanged: true }> {
  return 'unchanged' in part && part.unchanged === true;
}

export class KernelClient {
  private worker: Worker;
  private nextRequestId = 1;
  private nextVerifyRequestId = 1;
  private latestBuildId = 0;
  private readyPromise: Promise<{ kernelName: string; initMs: number }> | null = null;
  private resolveReady: ((info: { kernelName: string; initMs: number }) => void) | null = null;
  private rejectReady: ((err: Error) => void) | null = null;
  /** At most 1 active build in flight in the worker */
  private inFlightBuild: (PendingRequest<BuildResult> & { requestId: number }) | null = null;
  /** At most 1 pending latest-wins build slot waiting behind inFlightBuild */
  private queuedBuild: QueuedBuildEntry | null = null;
  /** Isolated verification RPCs (never affect latestBuildId or viewport delta state) */
  private pendingVerifyBuilds = new Map<number, PendingRequest<BuildResult>>();
  private pendingExports = new Map<number, PendingRequest<ExportResult>>();
  /** Client-side part cache preserving referential equality (===) across delta transfers */
  private lastPartCache = new Map<string, TessellatedPart>();
  private statusListeners = new Set<(message: string) => void>();
  private importedAssets = new Map<string, string>();
  private disposed = false;

  constructor() {
    this.worker = new Worker(new URL('./worker.ts', import.meta.url), {
      type: 'module',
    });
    this.worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      this.handleMessage(event.data);
    };
    this.worker.onerror = (event: ErrorEvent) => {
      const err = new Error(event.message || 'CAD kernel worker error');
      this.rejectAll(err);
    };
  }

  /** Register or update an imported STEP asset (filename -> STEP UTF-8 text) for `import_step(name)`. */
  setImportedAsset(name: string, stepText: string): void {
    this.importedAssets.set(name, stepText);
  }

  /** Remove a previously registered STEP asset. */
  removeImportedAsset(name: string): void {
    this.importedAssets.delete(name);
  }

  /** Get a snapshot of all currently loaded STEP assets. */
  getImportedAssets(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.importedAssets.entries()) {
      out[k] = v;
    }
    return out;
  }

  /** Clear all registered STEP assets. */
  clearImportedAssets(): void {
    this.importedAssets.clear();
  }

  private snapshotAssets(extraAssets?: Record<string, string>): Record<string, string> | undefined {
    if (this.importedAssets.size === 0 && !extraAssets) return undefined;
    const merged: Record<string, string> = {};
    for (const [k, v] of this.importedAssets.entries()) {
      merged[k] = v;
    }
    if (extraAssets) {
      for (const [k, v] of Object.entries(extraAssets)) {
        merged[k] = v;
      }
    }
    return Object.keys(merged).length > 0 ? merged : undefined;
  }

  onStatus(listener: (message: string) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  init(): Promise<{ kernelName: string; initMs: number }> {
    if (this.disposed) {
      return Promise.reject(new Error('KernelClient has been disposed'));
    }
    if (!this.readyPromise) {
      this.readyPromise = new Promise((resolve, reject) => {
        this.resolveReady = resolve;
        this.rejectReady = reject;
      });
      this.send({ type: 'init' });
    }
    return this.readyPromise;
  }

  /**
   * Primary viewport build with 1-slot latest-wins queue coalescing:
   * at most 1 build runs in the worker and at most 1 latest build waits behind it.
   * Intermediate superseded requests resolve cleanly with `superseded: true` so
   * `isLatestBuild(result)` is false and callers never see spurious errors.
   */
  build(
    source: string,
    importedAssets?: Record<string, string>,
    options?: { lod?: EvaluateLod }
  ): Promise<BuildResult> {
    if (this.disposed) {
      return Promise.reject(new Error('KernelClient has been disposed'));
    }
    const requestId = this.nextRequestId++;
    this.latestBuildId = requestId;
    const assets = this.snapshotAssets(importedAssets);
    const lod = options?.lod;

    return new Promise<BuildResult>((resolve, reject) => {
      if (!this.inFlightBuild) {
        this.inFlightBuild = { requestId, resolve, reject };
        this.send({ type: 'build', requestId, source, importedAssets: assets, lod });
        return;
      }

      // Coalesce into the single pending slot, superseding any earlier queued request
      if (this.queuedBuild) {
        const prev = this.queuedBuild;
        prev.resolve({
          requestId: prev.requestId,
          parts: [],
          diagnostics: [],
          stats: { ...EMPTY_STATS },
          superseded: true,
        });
      }
      this.queuedBuild = { requestId, source, importedAssets: assets, lod, resolve, reject };
    });
  }

  /**
   * Isolated verification build RPC (e.g. for AI compile checks).
   * Uses an independent request counter and NEVER modifies `latestBuildId`,
   * the viewport build queue, or delta-transfer cache state.
   */
  verifyBuild(
    source: string,
    importedAssets?: Record<string, string>,
    options?: { lod?: EvaluateLod }
  ): Promise<BuildResult> {
    if (this.disposed) {
      return Promise.reject(new Error('KernelClient has been disposed'));
    }
    const verifyRequestId = this.nextVerifyRequestId++;
    const assets = this.snapshotAssets(importedAssets);
    return new Promise<BuildResult>((resolve, reject) => {
      this.pendingVerifyBuilds.set(verifyRequestId, { resolve, reject });
      this.send({
        type: 'verifyBuild',
        verifyRequestId,
        source,
        importedAssets: assets,
        lod: options?.lod,
      });
    });
  }

  /** Returns true if the given BuildResult corresponds to the most recent build request. */
  isLatestBuild(result: BuildResult): boolean {
    return !result.superseded && result.requestId === this.latestBuildId;
  }

  exportModel(
    source: string,
    format: ExportFormat,
    partName?: string,
    importedAssets?: Record<string, string>
  ): Promise<ExportResult> {
    if (this.disposed) {
      return Promise.reject(new Error('KernelClient has been disposed'));
    }
    const requestId = this.nextRequestId++;
    const assets = this.snapshotAssets(importedAssets);
    return new Promise<ExportResult>((resolve, reject) => {
      this.pendingExports.set(requestId, { resolve, reject });
      this.send({ type: 'export', requestId, source, format, partName, importedAssets: assets });
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.worker.terminate();
    this.rejectAll(new Error('KernelClient disposed'));
    this.lastPartCache.clear();
    this.statusListeners.clear();
  }

  private flushQueuedBuild(): void {
    if (this.disposed || this.inFlightBuild || !this.queuedBuild) return;
    const next = this.queuedBuild;
    this.queuedBuild = null;
    this.inFlightBuild = {
      requestId: next.requestId,
      resolve: next.resolve,
      reject: next.reject,
    };
    this.send({
      type: 'build',
      requestId: next.requestId,
      source: next.source,
      importedAssets: next.importedAssets,
      lod: next.lod,
    });
  }

  private send(req: WorkerRequest): void {
    this.worker.postMessage(req);
  }

  private handleMessage(msg: WorkerResponse): void {
    switch (msg.type) {
      case 'ready': {
        this.resolveReady?.({ kernelName: msg.kernelName, initMs: msg.initMs });
        this.resolveReady = null;
        this.rejectReady = null;
        break;
      }
      case 'status': {
        for (const listener of this.statusListeners) {
          listener(msg.message);
        }
        break;
      }
      case 'buildResult': {
        const rehydratedParts: TessellatedPart[] = [];
        const nextCache = new Map<string, TessellatedPart>();
        for (const item of msg.result.parts) {
          if (isUnchangedStub(item)) {
            const cached = this.lastPartCache.get(item.id);
            if (cached) {
              rehydratedParts.push(cached);
              nextCache.set(item.id, cached);
            }
          } else {
            rehydratedParts.push(item);
            nextCache.set(item.id, item);
          }
        }
        this.lastPartCache = nextCache;

        const hydratedResult: BuildResult = {
          requestId: msg.result.requestId,
          parts: rehydratedParts,
          diagnostics: msg.result.diagnostics,
          stats: msg.result.stats,
        };

        const inflight = this.inFlightBuild;
        if (inflight && inflight.requestId === msg.result.requestId) {
          this.inFlightBuild = null;
          inflight.resolve(hydratedResult);
          this.flushQueuedBuild();
        }
        break;
      }
      case 'verifyBuildResult': {
        const pending = this.pendingVerifyBuilds.get(msg.verifyRequestId);
        if (pending) {
          this.pendingVerifyBuilds.delete(msg.verifyRequestId);
          pending.resolve(msg.result);
        }
        break;
      }
      case 'exportResult': {
        const pending = this.pendingExports.get(msg.result.requestId);
        if (pending) {
          this.pendingExports.delete(msg.result.requestId);
          if (msg.result.error) {
            pending.reject(new Error(msg.result.error));
          } else {
            pending.resolve(msg.result);
          }
        }
        break;
      }
      case 'error': {
        const err = new Error(msg.message);
        if (msg.verifyRequestId !== undefined) {
          const v = this.pendingVerifyBuilds.get(msg.verifyRequestId);
          if (v) {
            this.pendingVerifyBuilds.delete(msg.verifyRequestId);
            v.reject(err);
            return;
          }
        }
        if (msg.requestId !== undefined) {
          if (this.inFlightBuild && this.inFlightBuild.requestId === msg.requestId) {
            const inflight = this.inFlightBuild;
            this.inFlightBuild = null;
            inflight.reject(err);
            this.flushQueuedBuild();
            return;
          }
          const e = this.pendingExports.get(msg.requestId);
          if (e) {
            this.pendingExports.delete(msg.requestId);
            e.reject(err);
            return;
          }
        }
        if (this.rejectReady) {
          this.rejectReady(err);
          this.resolveReady = null;
          this.rejectReady = null;
          this.readyPromise = null;
        }
        break;
      }
    }
  }

  private rejectAll(err: Error): void {
    if (this.rejectReady) {
      this.rejectReady(err);
      this.resolveReady = null;
      this.rejectReady = null;
      this.readyPromise = null;
    }
    if (this.inFlightBuild) {
      const inflight = this.inFlightBuild;
      this.inFlightBuild = null;
      inflight.reject(err);
    }
    if (this.queuedBuild) {
      const queued = this.queuedBuild;
      this.queuedBuild = null;
      queued.reject(err);
    }
    for (const p of this.pendingVerifyBuilds.values()) p.reject(err);
    this.pendingVerifyBuilds.clear();
    for (const p of this.pendingExports.values()) p.reject(err);
    this.pendingExports.clear();
  }
}
