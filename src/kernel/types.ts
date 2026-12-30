import { Diagnostic, Span } from '../dsl/ast';

export type SemanticDirection =
  | 'top'
  | 'bottom'
  | 'front'
  | 'back'
  | 'left'
  | 'right'
  | 'vertical'
  | 'horizontal';

export interface FaceMeta {
  index: number;
  /** Triangle range in the mesh index buffer (start triangle, count of triangles) */
  triStart: number;
  triCount: number;
  normal: [number, number, number];
  centroid: [number, number, number];
  geomType: string;
  semantic?: SemanticDirection;
}

export interface EdgeMeta {
  index: number;
  /** Flat xyz polyline points [x0, y0, z0, x1, y1, z1, ...] */
  points: number[];
  midpoint: [number, number, number];
  length: number;
  geomType: string;
  semantic?: SemanticDirection;
  /** Sharpness classification: only 'sharp' edges are filletable/chamferable */
  edgeKind?: 'sharp' | 'smooth' | 'seam';
  /** Dihedral angle (degrees) between adjacent faces at edge midpoint */
  dihedralDeg?: number;
}

export interface TessellatedPart {
  id: string;
  name: string;
  color: string;
  opacity: number;
  /** Optional physical engineering material ID (e.g. 'al6061', 'steel304', 'acrylic') */
  material?: string;
  /** Deterministic content hash for O(1) delta transfer and Viewport3D diffing */
  contentHash?: string;
  /** Flat Float32Array positions [x,y,z,...] */
  positions: Float32Array;
  /** Flat Float32Array normals [nx,ny,nz,...] */
  normals: Float32Array;
  /** Triangle indices */
  indices: Uint32Array;
  /** Per-triangle face index (parallel to indices.length / 3) */
  triangleFaceIds: Int32Array;
  faces: FaceMeta[];
  edges: EdgeMeta[];
  bbox: {
    min: [number, number, number];
    max: [number, number, number];
    size: [number, number, number];
  };
  volumeMm3: number;
  surfaceAreaMm2: number;
  span?: Span;
}

export interface UnchangedPartStub {
  id: string;
  name: string;
  contentHash: string;
  unchanged: true;
  span?: Span;
}

export type WorkerBuildPart = TessellatedPart | UnchangedPartStub;

export type EvaluateLod = 'draft' | 'fine';

export interface BuildStats {
  parseMs: number;
  evalMs: number;
  tessellateMs: number;
  totalMs: number;
  partCount: number;
  faceCount: number;
  edgeCount: number;
  triangleCount: number;
  cacheHits: number;
}

export interface EvaluateOptions {
  /** Map of imported CAD asset filenames (e.g. "bracket.step") to UTF-8 STEP text */
  importedAssets?: Record<string, string>;
  /** Enable/disable incremental build caching (defaults to true) */
  useCache?: boolean;
  /** Tessellation level of detail ('draft' for fast interactive scrubbing, 'fine' default) */
  lod?: EvaluateLod;
  /** Skip mesh tessellation (e.g. for STEP/STL export where only raw B-Rep shapes are needed) */
  skipTessellation?: boolean;
}

export interface BuildResult {
  requestId: number;
  parts: TessellatedPart[];
  diagnostics: Diagnostic[];
  stats: BuildStats;
  /** True when a queued build was coalesced/superseded by a newer build before running */
  superseded?: boolean;
}

export interface WorkerBuildResult {
  requestId: number;
  parts: WorkerBuildPart[];
  diagnostics: Diagnostic[];
  stats: BuildStats;
}

export type ExportFormat = 'step' | 'stl';

export interface ExportResult {
  requestId: number;
  format: ExportFormat;
  filename: string;
  data: Uint8Array;
  error?: string;
}

export type WorkerRequest =
  | { type: 'init' }
  | {
      type: 'build';
      requestId: number;
      source: string;
      importedAssets?: Record<string, string>;
      lod?: EvaluateLod;
    }
  | {
      type: 'verifyBuild';
      verifyRequestId: number;
      source: string;
      importedAssets?: Record<string, string>;
      lod?: EvaluateLod;
    }
  | {
      type: 'export';
      requestId: number;
      source: string;
      format: ExportFormat;
      partName?: string;
      importedAssets?: Record<string, string>;
    };

export type WorkerResponse =
  | { type: 'ready'; kernelName: string; initMs: number }
  | { type: 'status'; message: string }
  | { type: 'buildResult'; result: WorkerBuildResult }
  | { type: 'verifyBuildResult'; verifyRequestId: number; result: BuildResult }
  | { type: 'exportResult'; result: ExportResult }
  | { type: 'error'; message: string; requestId?: number; verifyRequestId?: number };
