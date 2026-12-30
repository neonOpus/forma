import type {
  BuildResult,
  ExportFormat,
  ExportResult,
  WorkerRequest,
  WorkerResponse,
} from './types';

interface PendingRequest<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
}

export class KernelClient {
  private worker: Worker;
  private nextRequestId = 1;
  private latestBuildId = 0;
  private readyPromise: Promise<{ kernelName: string; initMs: number }> | null = null;
  private resolveReady: ((info: { kernelName: string; initMs: number }) => void) | null = null;
  private rejectReady: ((err: Error) => void) | null = null;
  private pendingBuilds = new Map<number, PendingRequest<BuildResult>>();
  private pendingExports = new Map<number, PendingRequest<ExportResult>>();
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

  build(source: string, importedAssets?: Record<string, string>): Promise<BuildResult> {
    if (this.disposed) {
      return Promise.reject(new Error('KernelClient has been disposed'));
    }
    const requestId = this.nextRequestId++;
    this.latestBuildId = requestId;
    const assets = this.snapshotAssets(importedAssets);

    return new Promise<BuildResult>((resolve, reject) => {
      this.pendingBuilds.set(requestId, { resolve, reject });
      this.send({ type: 'build', requestId, source, importedAssets: assets });
    });
  }

  /** Returns true if the given BuildResult corresponds to the most recent build request. */
  isLatestBuild(result: BuildResult): boolean {
    return result.requestId === this.latestBuildId;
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
    this.statusListeners.clear();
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
        const pending = this.pendingBuilds.get(msg.result.requestId);
        if (pending) {
          this.pendingBuilds.delete(msg.result.requestId);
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
        if (msg.requestId !== undefined) {
          const b = this.pendingBuilds.get(msg.requestId);
          if (b) {
            this.pendingBuilds.delete(msg.requestId);
            b.reject(err);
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
    for (const p of this.pendingBuilds.values()) p.reject(err);
    this.pendingBuilds.clear();
    for (const p of this.pendingExports.values()) p.reject(err);
    this.pendingExports.clear();
  }
}
