/// <reference lib="webworker" />
/**
 * Forma CAD — Lightweight Pure-TypeScript Off-Main-Thread Analysis & Drawing Worker
 *
 * ZERO OpenCASCADE WASM, ZERO Three.js (<5 MB RAM, instant startup).
 * Executes CPU-intensive analysis & drawing jobs off the UI main thread:
 *  - Assembly interference / clearance (`analyzeAssemblyClearance`)
 *  - 3D Voxel/Conforming H8 FEM (`solveVoxelFem`)
 *  - 3-level FEM mesh convergence study (`runMeshConvergenceStudy`)
 *  - 3D BVH ray-cast wall thickness (`analyzeWallThickness`)
 *  - B-Rep mesh manifoldness & quality audit (`auditBRepMeshQuality`)
 *  - ISO/ASME A4 engineering drawing sheet + HLR + Section A-A (`generateDrawingSheet`)
 *
 * Maintains a bounded `partsByKey` cache so callers sync `TessellatedPart[]` once per
 * CAD build and subsequent slider/load/theme queries avoid re-cloning mesh buffers.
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

export type AnalysisTaskKind =
  | 'clearance'
  | 'fem'
  | 'femConvergence'
  | 'wallThickness'
  | 'meshQuality'
  | 'drawingSheet';

export type PartsCacheKey = string | number;

export type AnalysisWorkerRequest =
  | {
      type: 'syncParts';
      partsKey: PartsCacheKey;
      parts: TessellatedPart[];
    }
  | {
      type: 'clearParts';
      partsKey?: PartsCacheKey;
    }
  | {
      type: 'clearance';
      requestId: number;
      partsKey?: PartsCacheKey;
      parts?: TessellatedPart[];
      options?: AssemblyClearanceOptions;
    }
  | {
      type: 'fem';
      requestId: number;
      partsKey?: PartsCacheKey;
      parts?: TessellatedPart[];
      options: FemSolveOptions;
    }
  | {
      type: 'femConvergence';
      requestId: number;
      partsKey?: PartsCacheKey;
      parts?: TessellatedPart[];
      options: FemSolveOptions;
    }
  | {
      type: 'wallThickness';
      requestId: number;
      partsKey?: PartsCacheKey;
      parts?: TessellatedPart[];
      minSafeWallMm?: number;
    }
  | {
      type: 'meshQuality';
      requestId: number;
      partsKey?: PartsCacheKey;
      parts?: TessellatedPart[];
    }
  | {
      type: 'drawingSheet';
      requestId: number;
      partsKey?: PartsCacheKey;
      parts?: TessellatedPart[];
      options?: DrawingSheetOptions;
    };

export interface AnalysisResultMap {
  clearance: AssemblyClearanceReport;
  fem: FemSolveReport;
  femConvergence: FemConvergenceResult;
  wallThickness: WallThicknessReport;
  meshQuality: BRepMeshAudit;
  drawingSheet: DrawingSheetResult;
}

export type AnalysisWorkerResponse =
  | {
      type: 'result';
      kind: 'clearance';
      requestId: number;
      result: AssemblyClearanceReport;
    }
  | {
      type: 'result';
      kind: 'fem';
      requestId: number;
      result: FemSolveReport;
    }
  | {
      type: 'result';
      kind: 'femConvergence';
      requestId: number;
      result: FemConvergenceResult;
    }
  | {
      type: 'result';
      kind: 'wallThickness';
      requestId: number;
      result: WallThicknessReport;
    }
  | {
      type: 'result';
      kind: 'meshQuality';
      requestId: number;
      result: BRepMeshAudit;
    }
  | {
      type: 'result';
      kind: 'drawingSheet';
      requestId: number;
      result: DrawingSheetResult;
    }
  | {
      type: 'error';
      kind: AnalysisTaskKind;
      requestId: number;
      message: string;
    };

const PARTS_CACHE_LIMIT = 4;
const partsByKey = new Map<string, TessellatedPart[]>();

function cacheParts(partsKey: PartsCacheKey, parts: TessellatedPart[]): void {
  const key = String(partsKey);
  if (partsByKey.has(key)) {
    partsByKey.delete(key);
  }
  partsByKey.set(key, parts);
  while (partsByKey.size > PARTS_CACHE_LIMIT) {
    const oldest = partsByKey.keys().next().value;
    if (oldest === undefined) break;
    partsByKey.delete(oldest);
  }
}

function resolveParts(
  partsKey: PartsCacheKey | undefined,
  inlineParts: TessellatedPart[] | undefined,
): TessellatedPart[] {
  if (inlineParts) {
    if (partsKey !== undefined) {
      cacheParts(partsKey, inlineParts);
    }
    return inlineParts;
  }
  if (partsKey !== undefined) {
    const key = String(partsKey);
    const cached = partsByKey.get(key);
    if (cached) {
      // Refresh LRU position
      partsByKey.delete(key);
      partsByKey.set(key, cached);
      return cached;
    }
  }
  return [];
}

function collectTransferBuffers(
  records: ReadonlyArray<Record<string, Float32Array> | undefined>,
): Transferable[] {
  const seen = new Set<ArrayBuffer>();
  const transfer: Transferable[] = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec) continue;
    for (const key in rec) {
      const arr = rec[key];
      if (!arr || arr.byteLength === 0) continue;
      const buf = arr.buffer;
      if (buf instanceof ArrayBuffer && !seen.has(buf)) {
        seen.add(buf);
        transfer.push(buf);
      }
    }
  }
  return transfer;
}

const workerScope: DedicatedWorkerGlobalScope | null =
  typeof self !== 'undefined' && typeof (self as DedicatedWorkerGlobalScope).postMessage === 'function'
    ? (self as unknown as DedicatedWorkerGlobalScope)
    : null;

function postResponse(msg: AnalysisWorkerResponse, transfer?: Transferable[]): void {
  if (!workerScope) return;
  if (transfer && transfer.length > 0) {
    workerScope.postMessage(msg, transfer);
  } else {
    workerScope.postMessage(msg);
  }
}

if (workerScope) {
  workerScope.onmessage = (event: MessageEvent<AnalysisWorkerRequest>) => {
    const req = event.data;
    if (!req) return;

    if (req.type === 'syncParts') {
      cacheParts(req.partsKey, req.parts ?? []);
      return;
    }

    if (req.type === 'clearParts') {
      if (req.partsKey !== undefined) {
        partsByKey.delete(String(req.partsKey));
      } else {
        partsByKey.clear();
      }
      return;
    }

    try {
      const parts = resolveParts(req.partsKey, req.parts);

      switch (req.type) {
        case 'clearance': {
          const result = analyzeAssemblyClearance(parts, req.options);
          postResponse({
            type: 'result',
            kind: 'clearance',
            requestId: req.requestId,
            result,
          });
          return;
        }

        case 'fem': {
          const raw = solveVoxelFem(parts, req.options);
          // Clone cached wireframeEdges before transferring so worker-side HexMeshData cache stays intact!
          let clonedWireframes: Record<string, Float32Array> | undefined;
          if (raw.wireframeEdges) {
            clonedWireframes = {};
            for (const name in raw.wireframeEdges) {
              clonedWireframes[name] = raw.wireframeEdges[name].slice();
            }
          }
          const result: FemSolveReport = clonedWireframes
            ? { ...raw, wireframeEdges: clonedWireframes }
            : raw;
          const transfer = collectTransferBuffers([
            result.vertexColors,
            result.vertexDisplacementsMm,
            result.wireframeEdges,
          ]);
          postResponse(
            {
              type: 'result',
              kind: 'fem',
              requestId: req.requestId,
              result,
            },
            transfer,
          );
          return;
        }

        case 'femConvergence': {
          const result = runMeshConvergenceStudy(parts, req.options);
          postResponse({
            type: 'result',
            kind: 'femConvergence',
            requestId: req.requestId,
            result,
          });
          return;
        }

        case 'wallThickness': {
          const result = analyzeWallThickness(parts, req.minSafeWallMm);
          const transfer = collectTransferBuffers([result.vertexColors]);
          postResponse(
            {
              type: 'result',
              kind: 'wallThickness',
              requestId: req.requestId,
              result,
            },
            transfer,
          );
          return;
        }

        case 'meshQuality': {
          const result = auditBRepMeshQuality(parts);
          postResponse({
            type: 'result',
            kind: 'meshQuality',
            requestId: req.requestId,
            result,
          });
          return;
        }

        case 'drawingSheet': {
          const result = generateDrawingSheet(parts, req.options);
          const transfer: Transferable[] =
            result.data.buffer instanceof ArrayBuffer ? [result.data.buffer] : [];
          postResponse(
            {
              type: 'result',
              kind: 'drawingSheet',
              requestId: req.requestId,
              result,
            },
            transfer,
          );
          return;
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      postResponse({
        type: 'error',
        kind: req.type,
        requestId: req.requestId,
        message,
      });
    }
  };
}
