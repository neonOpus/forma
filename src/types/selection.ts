import { EdgeMeta, FaceMeta, SemanticDirection } from '../kernel/types';

export type SelectionKind = 'part' | 'face' | 'edge';

export interface ExtraEdgeSelection {
  edge: EdgeMeta;
  hitPoint: [number, number, number];
  geometricSelector: string;
  exactSelector: string;
}

export interface ExtraFaceSelection {
  face: FaceMeta;
  hitPoint: [number, number, number];
  geometricSelector: string;
  exactSelector: string;
}

export interface SelectionTarget {
  kind: SelectionKind;
  partId: string;
  partName: string;
  face?: FaceMeta;
  edge?: EdgeMeta;
  /** Exact 3D world-space point [x, y, z] where the user clicked on the face or edge (mm) */
  hitPoint?: [number, number, number];
  /** Preferred DSL selector token (e.g. 'top', 'vertical', 'edge(near: [27, 0, 8])') */
  suggestedSelector: string;
  /** Resilient spatial selector surviving topological rebuilds (e.g. 'edge(near: [27, 0, 8])') */
  geometricSelector?: string;
  /** Index-based selector (e.g. '@face(4)' or '@edge(12)') */
  exactSelector?: string;
  /** Optional semantic selector if detected (e.g. 'top', 'bottom', 'vertical') */
  semanticSelector?: SemanticDirection;
  /** Additional edges added via Shift+Click or double-click tangent chain */
  extraEdges?: ExtraEdgeSelection[];
  /** Additional faces added via Shift+Click */
  extraFaces?: ExtraFaceSelection[];
  /** True when double-clicking a sharp edge selected its tangent-continuous loop */
  isChain?: boolean;
}

export type DisplayMode = 'shaded-edges' | 'shaded' | 'wireframe' | 'xray';

export type CameraPreset = 'iso' | 'top' | 'front' | 'right' | 'fit';

export type GizmoMode = 'none' | 'translate' | 'rotate' | 'extrude' | 'fillet' | 'chamfer';

export type {
  HolePreviewState,
  HoleSnapKind,
  HoleCoordMode,
  HoleRefEdgeConstraint,
} from '../viewport/holePlacement';
