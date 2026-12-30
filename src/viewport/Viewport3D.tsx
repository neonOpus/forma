import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import {
  ArrowLeftRight,
  Box,
  Camera,
  Eye,
  Grid3X3,
  Layers,
  Loader2,
  Maximize2,
  Ruler,
  Scissors,
  Sparkles,
  X,
} from 'lucide-react';
import { resolveMaterialSpec } from '../analysis/materials';
import type { EdgeMeta, FaceMeta, TessellatedPart } from '../kernel/types';
import type {
  CameraPreset,
  DisplayMode,
  ExtraEdgeSelection,
  ExtraFaceSelection,
  GizmoMode,
  SelectionTarget,
} from '../types/selection';
import type { SketchPlane, SketchProjectionBridge } from '../types/sketch';
import {
  applyDisplayModeToPart,
  buildEdgeHighlightLine,
  buildFaceHighlightMesh,
  buildHitPointReticle,
  buildPartEdgesGeometry,
  buildPartMeshGeometry,
  computeCameraPoseForDirection,
  computeCameraPoseForPreset,
  computeCameraPoseForSketchPlane,
  computeOrthoFrustumForPerspective,
  computePartsBoundingBox,
  createGroundGrid,
  createPartEdgeMaterial,
  createPartMaterial,
  createSectionPlaneVisual,
  createSketchPlaneVisual,
  createStudioEnvironment,
  createStudioLights,
  disposeObject3D,
  distanceSqPointToSegment2D,
  findTangentEdgeChain,
  formatMultiEdgeSelector,
  formatMultiFaceSelector,
  getCameraWorldHeightAtPoint,
  isSameSelection,
  isSameSketchPlane,
  pickEntityAtPointer,
  projectSegmentToScreen,
  round2,
  syncOrthoFromPerspective,
  syncPerspectiveFromOrtho,
  updateShadowBounds,
  type PartRenderRecord,
  type ProjectionMode,
  type SectionAxis,
} from './sceneUtils';
import {
  TransformGizmo,
  type GizmoCommitPayload,
  type GizmoHudState,
} from './TransformGizmo';
import {
  MeasureToolVisual,
  computeMeasurement,
  type Vec3Tuple,
} from './MeasureTool';
import {
  inspectSingleEntity,
  measureEntityPair,
  type PairEntityMeasurement,
  type SingleEntityMeasurement,
} from './smartMeasure';
import { ViewCube, type ViewCubeHandle } from './ViewCube';
import { FemVisualsController } from './FemVisuals';
import { HolePreviewVisual } from './HolePreviewVisual';
import {
  extractFaceBoundaryFeatures,
  snapHolePointOnFace,
  type FaceBoundaryFeatures,
  type HoleFaceBasis,
  type HolePreviewState,
  type HoleSnapKind,
} from './holePlacement';
import type { AssemblyHighlightSpec } from '../ui/AssemblyPanel';
import type { FeaVisualSpec } from '../analysis/femTypes';
import type { PartMotionTransform } from '../sim/motion';

export type { GizmoCommitPayload, ProjectionMode };

export interface Viewport3DProps {
  parts: TessellatedPart[];
  selection: SelectionTarget | null;
  onSelect: (target: SelectionTarget | null) => void;
  isBuilding?: boolean;
  cameraCommand?: { preset: CameraPreset; seq: number } | null;
  displayModeCommand?: { mode: DisplayMode; seq: number } | null;
  projectionCommand?: { mode: ProjectionMode; seq: number } | null;
  hiddenPartNames?: ReadonlySet<string>;
  focusPartCommand?: { partName: string; seq: number } | null;
  gizmoMode?: GizmoMode;
  onGizmoCommit?: (payload: GizmoCommitPayload) => void;
  sketchPlane?: SketchPlane | null;
  onProjectionBridgeReady?: (bridge: SketchProjectionBridge | null) => void;
  measureActive?: boolean;
  measurePoints?: [Vec3Tuple | null, Vec3Tuple | null];
  onMeasurePickPoint?: (pt: Vec3Tuple) => void;
  onToggleMeasure?: () => void;
  onClearMeasure?: () => void;
  motionTransforms?: Record<string, PartMotionTransform> | null;
  stressVertexColors?: Record<string, Float32Array> | null;
  vertexDisplacementsMm?: Record<string, Float32Array> | null;
  deformationScale?: number;
  feaMeshEdges?: Record<string, Float32Array> | null;
  showFeaMesh?: boolean;
  feaVisualSpec?: FeaVisualSpec | null;
  onContextMenu?: (payload: { x: number; y: number; target: SelectionTarget | null }) => void;
  onSnapshotCaptured?: (filename: string) => void;
  holePreview?: HolePreviewState | null;
  holePickingRefEdge?: boolean;
  onHoleMovePoint?: (
    nextPoint: [number, number, number],
    snap: { kind: HoleSnapKind; label?: string; anchor?: [number, number, number]; radiusMm?: number }
  ) => void;
  onHolePickRefEdge?: (edgeIndex: number) => void;
  assemblyHighlight?: AssemblyHighlightSpec | null;
  explodeOffsets?: ReadonlyMap<string, [number, number, number]> | null;
}

interface CameraTransition {
  startPos: THREE.Vector3;
  endPos: THREE.Vector3;
  startTarget: THREE.Vector3;
  endTarget: THREE.Vector3;
  startUp: THREE.Vector3;
  endUp: THREE.Vector3;
  startHalfH: number;
  endHalfH: number;
  startTime: number;
  durationMs: number;
}

const WORLD_UP_Z = new THREE.Vector3(0, 0, 1);

// Scratch math objects for zero-GC 60fps projection bridge, hole dragging & animation loop
const _interpUp = new THREE.Vector3();
const _reticleWorldPos = new THREE.Vector3();
const _projVec = new THREE.Vector3();
const _projViewVec = new THREE.Vector3();
const _projNdc = new THREE.Vector2();
const _projRaycaster = new THREE.Raycaster();
const _projPlane = new THREE.Plane();
const _projNormal = new THREE.Vector3();
const _projOrigin = new THREE.Vector3();
const _projHit = new THREE.Vector3();
const _gizmoNdc = new THREE.Vector2();
const _gizmoProxyDir = new THREE.Vector3();
const _gizmoOrthoProxyCam = new THREE.PerspectiveCamera(38, 1, 0.1, 1_000_000);
const _holeRaycaster = new THREE.Raycaster();
const _holePlane = new THREE.Plane();
const _holeNormal = new THREE.Vector3();
const _holeOrigin = new THREE.Vector3();
const _holeHitVec = new THREE.Vector3();
const _holeHandleWorld = new THREE.Vector3();
const _holeHandleView = new THREE.Vector3();
const _holeInvMat = new THREE.Matrix4();
const _holeSegA = new THREE.Vector3();
const _holeSegB = new THREE.Vector3();
const _holeScrA = new THREE.Vector2();
const _holeScrB = new THREE.Vector2();
const _holeEntryVec = new THREE.Vector3();
const _tfAxis = new THREE.Vector3();
const _tfPivot = new THREE.Vector3();
const _tfRotPivot = new THREE.Vector3();
const _tfQuat = new THREE.Quaternion();

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if ((target as HTMLElement).isContentEditable) return true;
  if (target.closest('.cm-editor')) return true;
  return false;
}

const CAMERA_PRESET_BUTTONS: Array<{ id: CameraPreset; label: string; title: string }> = [
  { id: 'iso', label: 'Iso', title: 'Isometric View' },
  { id: 'top', label: 'Top', title: 'Top View (+Z)' },
  { id: 'front', label: 'Front', title: 'Front View (-Y)' },
  { id: 'right', label: 'Right', title: 'Right View (+X)' },
  { id: 'fit', label: 'Fit', title: 'Fit Model to Viewport' },
];

const DISPLAY_MODE_BUTTONS: Array<{
  id: DisplayMode;
  label: string;
  shortLabel: string;
  title: string;
}> = [
  { id: 'shaded-edges', label: 'Shaded+Edges', shortLabel: 'Edges', title: 'Shaded with B-Rep Edges' },
  { id: 'shaded', label: 'Shaded', shortLabel: 'Shaded', title: 'Smooth Shaded' },
  { id: 'wireframe', label: 'Wireframe', shortLabel: 'Wire', title: 'Wireframe with Subtle Fill' },
  { id: 'xray', label: 'X-Ray', shortLabel: 'X-Ray', title: 'Translucent X-Ray' },
];

function formatGeomType(raw?: string): string {
  const up = (raw ?? '').trim().toUpperCase();
  if (up === 'CYLINDRE') return 'CYLINDER';
  if (up === 'PLAN') return 'PLANE';
  if (up === 'CERCLE') return 'CIRCLE';
  if (up === 'DROITE') return 'LINE';
  if (up === 'TORE') return 'TORUS';
  return up || 'ENTITY';
}

function formatNum(val: number, decimals = 2): string {
  const rounded = Math.abs(val) < 1e-4 ? 0 : val;
  return rounded.toFixed(decimals);
}

function formatVec3(v: [number, number, number], decimals = 1): string {
  return `(${formatNum(v[0], decimals)}, ${formatNum(v[1], decimals)}, ${formatNum(v[2], decimals)})`;
}

function easeOutCubic(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

function resolvePartForSelection(
  parts: TessellatedPart[],
  target: SelectionTarget
): TessellatedPart | undefined {
  return (
    parts.find((p) => p.id === target.partId) ??
    parts.find((p) => p.name === target.partName)
  );
}

function resolveFaceForSelection(
  part: TessellatedPart,
  face: FaceMeta
): FaceMeta | undefined {
  if (part.faces[face.index]?.index === face.index) {
    return part.faces[face.index];
  }
  return part.faces.find((f) => f.index === face.index);
}

function resolveEdgeForSelection(
  part: TessellatedPart,
  edge: EdgeMeta
): EdgeMeta | undefined {
  if (part.edges[edge.index]?.index === edge.index) {
    return part.edges[edge.index];
  }
  return part.edges.find((e) => e.index === edge.index);
}

function buildPointEdgeSelector(pt: [number, number, number]): string {
  return `edge(near: [${round2(pt[0])}mm, ${round2(pt[1])}mm, ${round2(pt[2])}mm])`;
}

function buildPointFaceSelector(pt: [number, number, number]): string {
  return `face(near: [${round2(pt[0])}mm, ${round2(pt[1])}mm, ${round2(pt[2])}mm])`;
}

function isEntityInSelection(
  candidate: SelectionTarget | null,
  selection: SelectionTarget | null
): boolean {
  if (!candidate || !selection) return false;
  if (candidate.kind !== selection.kind || candidate.partId !== selection.partId) {
    return false;
  }
  if (candidate.kind === 'edge' && candidate.edge) {
    if (selection.edge?.index === candidate.edge.index) return true;
    return Boolean(
      selection.extraEdges?.some((ex) => ex.edge.index === candidate.edge!.index)
    );
  }
  if (candidate.kind === 'face' && candidate.face) {
    if (selection.face?.index === candidate.face.index) return true;
    return Boolean(
      selection.extraFaces?.some((ex) => ex.face.index === candidate.face!.index)
    );
  }
  return true;
}

function computeSectionRangeForAxis(
  bbox: THREE.Box3 | null,
  axis: SectionAxis
): { min: number; max: number; mid: number } {
  if (!bbox || bbox.isEmpty()) {
    return { min: -5, max: 60, mid: 25 };
  }
  const minVal = axis === 'X' ? bbox.min.x : axis === 'Y' ? bbox.min.y : bbox.min.z;
  const maxVal = axis === 'X' ? bbox.max.x : axis === 'Y' ? bbox.max.y : bbox.max.z;
  const span = Math.max(maxVal - minVal, 4);
  const pad = Math.max(1, span * 0.08);
  const min = Math.floor((minVal - pad) * 10) / 10;
  const max = Math.ceil((maxVal + pad) * 10) / 10;
  const mid = Math.round(((minVal + maxVal) * 0.5) * 10) / 10;
  return { min, max, mid };
}

function updateClipPlaneForAxis(
  plane: THREE.Plane,
  axis: SectionAxis,
  pos: number,
  flip: boolean
): void {
  if (axis === 'X') {
    const sign = flip ? 1 : -1;
    plane.set(new THREE.Vector3(sign, 0, 0), -sign * pos);
  } else if (axis === 'Y') {
    const sign = flip ? -1 : 1;
    plane.set(new THREE.Vector3(0, sign, 0), -sign * pos);
  } else {
    const sign = flip ? 1 : -1;
    plane.set(new THREE.Vector3(0, 0, sign), -sign * pos);
  }
}

function positionSectionGuide(
  root: THREE.Group,
  axis: SectionAxis,
  pos: number
): void {
  if (axis === 'X') {
    root.position.set(pos, 0, 0);
  } else if (axis === 'Y') {
    root.position.set(0, pos, 0);
  } else {
    root.position.set(0, 0, pos);
  }
}

const SECTION_AXES: readonly SectionAxis[] = ['X', 'Y', 'Z'];

export const Viewport3D: React.FC<Viewport3DProps> = ({
  parts,
  selection,
  onSelect,
  isBuilding = false,
  cameraCommand = null,
  displayModeCommand = null,
  projectionCommand = null,
  hiddenPartNames,
  focusPartCommand = null,
  gizmoMode = 'none',
  onGizmoCommit,
  sketchPlane = null,
  onProjectionBridgeReady,
  measureActive = false,
  measurePoints = [null, null],
  onMeasurePickPoint,
  onToggleMeasure,
  onClearMeasure,
  motionTransforms = null,
  stressVertexColors = null,
  vertexDisplacementsMm = null,
  deformationScale = 0,
  feaMeshEdges = null,
  showFeaMesh = false,
  feaVisualSpec = null,
  onContextMenu,
  onSnapshotCaptured,
  holePreview = null,
  holePickingRefEdge = false,
  onHoleMovePoint,
  onHolePickRefEdge,
  assemblyHighlight = null,
  explodeOffsets = null,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasHostRef = useRef<HTMLDivElement | null>(null);
  const viewCubeRef = useRef<ViewCubeHandle | null>(null);

  const [projectionMode, setProjectionMode] = useState<ProjectionMode>('perspective');
  const [displayMode, setDisplayMode] = useState<DisplayMode>('shaded-edges');
  const [sectionEnabled, setSectionEnabled] = useState<boolean>(false);
  const [sectionAxis, setSectionAxis] = useState<SectionAxis>('Z');
  const [sectionFlip, setSectionFlip] = useState<boolean>(false);
  const [sectionRange, setSectionRange] = useState<{ min: number; max: number }>({
    min: -5,
    max: 60,
  });
  const [sectionPos, setSectionPos] = useState<number>(25);
  const [hoveredTarget, setHoveredTarget] = useState<SelectionTarget | null>(null);
  const [isPointerHoveringEntity, setIsPointerHoveringEntity] = useState<boolean>(false);
  const [gizmoHud, setGizmoHud] = useState<GizmoHudState | null>(null);
  const [isGizmoHovered, setIsGizmoHovered] = useState<boolean>(false);
  const [isGizmoDragging, setIsGizmoDragging] = useState<boolean>(false);
  const [isHoleDragging, setIsHoleDragging] = useState<boolean>(false);
  const [isHoleHandleHovered, setIsHoleHandleHovered] = useState<boolean>(false);
  const [measureEntities, setMeasureEntities] = useState<
    [SelectionTarget | null, SelectionTarget | null]
  >([null, null]);

  // Mutable Three.js scene refs (kept out of React render cycle for 60fps performance)
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const perspCameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const orthoCameraRef = useRef<THREE.OrthographicCamera | null>(null);
  const activeCameraRef = useRef<THREE.PerspectiveCamera | THREE.OrthographicCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const keyLightRef = useRef<THREE.DirectionalLight | null>(null);
  const partsRootRef = useRef<THREE.Group | null>(null);
  const hoverRootRef = useRef<THREE.Group | null>(null);
  const selectionRootRef = useRef<THREE.Group | null>(null);
  const assemblyHighlightRootRef = useRef<THREE.Group | null>(null);
  const sectionGuideRootRef = useRef<THREE.Group | null>(null);
  const sketchPlaneRootRef = useRef<THREE.Group | null>(null);
  const gizmoRef = useRef<TransformGizmo | null>(null);
  const measureVisualRef = useRef<MeasureToolVisual | null>(null);
  const femVisualsRef = useRef<FemVisualsController | null>(null);
  const holeVisualRef = useRef<HolePreviewVisual | null>(null);
  const reticleRef = useRef<THREE.Group | null>(null);
  const projectionBridgeRef = useRef<SketchProjectionBridge | null>(null);
  const hasNotifiedBridgeRef = useRef<boolean>(false);
  const partRecordsRef = useRef<PartRenderRecord[]>([]);
  const bboxRef = useRef<THREE.Box3 | null>(null);
  const viewportSizeRef = useRef<{ width: number; height: number }>({ width: 1, height: 1 });
  const resolutionRef = useRef<THREE.Vector2>(new THREE.Vector2(1, 1));
  const clipPlaneRef = useRef<THREE.Plane>(new THREE.Plane(new THREE.Vector3(0, 0, -1), 25));
  const invalidateRef = useRef<(updateShadow?: boolean) => void>(() => {});
  const lastHoleCamWorldHRef = useRef<number>(-1);

  // Synced state refs for event handlers & on-demand render loop
  const partsRef = useRef<TessellatedPart[]>(parts);
  partsRef.current = parts;
  const selectionRef = useRef<SelectionTarget | null>(selection);
  selectionRef.current = selection;
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const projectionModeRef = useRef<ProjectionMode>(projectionMode);
  projectionModeRef.current = projectionMode;
  const hiddenPartNamesRef = useRef<ReadonlySet<string> | undefined>(hiddenPartNames);
  hiddenPartNamesRef.current = hiddenPartNames;
  const displayModeRef = useRef<DisplayMode>(displayMode);
  displayModeRef.current = displayMode;
  const sectionEnabledRef = useRef<boolean>(sectionEnabled);
  sectionEnabledRef.current = sectionEnabled;
  const sectionAxisRef = useRef<SectionAxis>(sectionAxis);
  sectionAxisRef.current = sectionAxis;
  const sectionPosRef = useRef<number>(sectionPos);
  sectionPosRef.current = sectionPos;
  const hoveredTargetRef = useRef<SelectionTarget | null>(hoveredTarget);
  hoveredTargetRef.current = hoveredTarget;
  const gizmoModeRef = useRef<GizmoMode>(gizmoMode);
  gizmoModeRef.current = gizmoMode;
  const onGizmoCommitRef = useRef(onGizmoCommit);
  onGizmoCommitRef.current = onGizmoCommit;
  const sketchPlaneRef = useRef<SketchPlane | null>(sketchPlane);
  sketchPlaneRef.current = sketchPlane;
  const onProjectionBridgeReadyRef = useRef(onProjectionBridgeReady);
  onProjectionBridgeReadyRef.current = onProjectionBridgeReady;
  const measureActiveRef = useRef<boolean>(measureActive);
  measureActiveRef.current = measureActive;
  const measurePointsRef = useRef<[Vec3Tuple | null, Vec3Tuple | null]>(measurePoints);
  measurePointsRef.current = measurePoints;
  const onMeasurePickPointRef = useRef(onMeasurePickPoint);
  onMeasurePickPointRef.current = onMeasurePickPoint;
  const onContextMenuRef = useRef(onContextMenu);
  onContextMenuRef.current = onContextMenu;
  const rightPointerDownRef = useRef<{ x: number; y: number } | null>(null);
  const holePreviewRef = useRef<HolePreviewState | null>(holePreview);
  holePreviewRef.current = holePreview;
  const holePickingRefEdgeRef = useRef<boolean>(holePickingRefEdge);
  holePickingRefEdgeRef.current = holePickingRefEdge;
  const onHoleMovePointRef = useRef(onHoleMovePoint);
  onHoleMovePointRef.current = onHoleMovePoint;
  const onHolePickRefEdgeRef = useRef(onHolePickRefEdge);
  onHolePickRefEdgeRef.current = onHolePickRefEdge;
  const assemblyHighlightRef = useRef<AssemblyHighlightSpec | null>(assemblyHighlight);
  assemblyHighlightRef.current = assemblyHighlight;
  const explodeOffsetsRef = useRef<ReadonlyMap<string, [number, number, number]> | null>(
    explodeOffsets
  );
  explodeOffsetsRef.current = explodeOffsets;
  const motionTransformsRef = useRef<Record<string, PartMotionTransform> | null>(motionTransforms);
  motionTransformsRef.current = motionTransforms;
  const holeDraggingRef = useRef<boolean>(false);
  const holeDragPointerIdRef = useRef<number | null>(null);
  const holeFeaturesCacheRef = useRef<{
    key: string;
    context: {
      part: TessellatedPart;
      face: FaceMeta;
      basis: HoleFaceBasis;
      features: FaceBoundaryFeatures;
    };
  } | null>(null);

  // Cached boundary features for active hole placement face (avoids re-extracting on drag moves)
  const holeFaceContext = useMemo(() => {
    if (!holePreview?.active) return null;
    const part =
      parts.find((p) => p.id === holePreview.partId) ??
      parts.find((p) => p.name === holePreview.partName);
    if (!part) return null;
    const face =
      part.faces[holePreview.faceIndex]?.index === holePreview.faceIndex
        ? part.faces[holePreview.faceIndex]
        : part.faces.find((f) => f.index === holePreview.faceIndex);
    if (!face) return null;

    const cacheKey = `${part.id}|${part.contentHash ?? ''}|${part.edges.length}|${face.index}|${holePreview.faceOrigin.join(',')}|${holePreview.normal.join(',')}|${holePreview.uAxis.join(',')}|${holePreview.vAxis.join(',')}`;
    if (holeFeaturesCacheRef.current?.key === cacheKey) {
      return holeFeaturesCacheRef.current.context;
    }

    const basis: HoleFaceBasis = {
      origin: holePreview.faceOrigin,
      normal: holePreview.normal,
      uAxis: holePreview.uAxis,
      vAxis: holePreview.vAxis,
    };
    const features = extractFaceBoundaryFeatures(part, face, basis);
    const context = { part, face, basis, features };
    holeFeaturesCacheRef.current = { key: cacheKey, context };
    return context;
  }, [
    holePreview?.active,
    holePreview?.partId,
    holePreview?.partName,
    holePreview?.faceIndex,
    holePreview?.faceOrigin[0],
    holePreview?.faceOrigin[1],
    holePreview?.faceOrigin[2],
    holePreview?.normal[0],
    holePreview?.normal[1],
    holePreview?.normal[2],
    holePreview?.uAxis[0],
    holePreview?.uAxis[1],
    holePreview?.uAxis[2],
    holePreview?.vAxis[0],
    holePreview?.vAxis[1],
    holePreview?.vAxis[2],
    parts,
  ]);
  const holeFaceContextRef = useRef(holeFaceContext);
  holeFaceContextRef.current = holeFaceContext;

  // Camera transition, sketch lock, & auto-fit tracking
  const hasAutoFittedRef = useRef<boolean>(false);
  const transitionRef = useRef<CameraTransition | null>(null);
  const lastCmdSeqRef = useRef<number | null>(null);
  const lastDisplayCmdSeqRef = useRef<number | null>(null);
  const lastProjCmdSeqRef = useRef<number | null>(null);
  const lastFocusCmdSeqRef = useRef<number | null>(null);
  const prevSketchPlaneRef = useRef<SketchPlane | null>(null);
  const preSketchPoseRef = useRef<{
    position: THREE.Vector3;
    target: THREE.Vector3;
    up: THREE.Vector3;
    orthoHalfH?: number;
  } | null>(null);

  // Pointer interaction refs
  const pointerDownRef = useRef<{ x: number; y: number; button: number } | null>(null);
  const isOrbitDraggingRef = useRef<boolean>(false);
  const pendingPickCoordsRef = useRef<{ clientX: number; clientY: number } | null>(null);
  const pickRafRef = useRef<number | null>(null);

  const getActiveClippingPlanes = useCallback((): THREE.Plane[] => {
    return sectionEnabledRef.current ? [clipPlaneRef.current] : [];
  }, []);

  const updateLineMaterialResolutions = useCallback((w: number, h: number) => {
    resolutionRef.current.set(Math.max(1, w), Math.max(1, h));
    const roots = [hoverRootRef.current, selectionRootRef.current];
    for (const root of roots) {
      if (!root) continue;
      root.traverse((obj) => {
        const mat = (obj as THREE.Mesh).material;
        if (mat instanceof LineMaterial) {
          mat.resolution.set(Math.max(1, w), Math.max(1, h));
        }
      });
    }
  }, []);

  const applyPartGroupTransforms = useCallback(() => {
    const records = partRecordsRef.current;
    if (!records.length) return;
    const motion = motionTransformsRef.current;
    const explode = explodeOffsetsRef.current;

    for (const rec of records) {
      const exp = explode?.get(rec.part.name);
      const ox = exp ? exp[0] : 0;
      const oy = exp ? exp[1] : 0;
      const oz = exp ? exp[2] : 0;

      const tf = motion?.[rec.part.name];
      const hasMotion =
        tf !== undefined &&
        (Math.abs(tf.rotationAngleRad) >= 1e-7 ||
          Math.abs(tf.translation[0]) >= 1e-7 ||
          Math.abs(tf.translation[1]) >= 1e-7 ||
          Math.abs(tf.translation[2]) >= 1e-7);

      if (!hasMotion) {
        rec.group.position.set(ox, oy, oz);
        rec.group.quaternion.identity();
      } else {
        _tfAxis.set(tf.rotationAxis[0], tf.rotationAxis[1], tf.rotationAxis[2]);
        if (_tfAxis.lengthSq() < 1e-9) {
          _tfAxis.set(0, 0, 1);
        } else {
          _tfAxis.normalize();
        }
        _tfQuat.setFromAxisAngle(_tfAxis, tf.rotationAngleRad);

        // Exact pivot transform composed cleanly with explode offset:
        // world(v) = R*(v - pivot) + pivot + translation + explodeOffset
        _tfPivot.set(tf.pivot[0], tf.pivot[1], tf.pivot[2]);
        _tfRotPivot.copy(_tfPivot).applyQuaternion(_tfQuat);

        rec.group.quaternion.copy(_tfQuat);
        rec.group.position.set(
          _tfPivot.x - _tfRotPivot.x + tf.translation[0] + ox,
          _tfPivot.y - _tfRotPivot.y + tf.translation[1] + oy,
          _tfPivot.z - _tfRotPivot.z + tf.translation[2] + oz
        );
      }
      rec.group.updateMatrixWorld(true);
    }
  }, []);

  const rebuildHighlightGroup = useCallback(
    (
      group: THREE.Group | null,
      target: SelectionTarget | null,
      kind: 'hover' | 'selection'
    ) => {
      if (!group) return;
      disposeObject3D(group);
      group.clear();

      if (kind === 'selection') {
        reticleRef.current = null;
      }

      // Suppress 3D face/edge selection & hover highlights while sketching on a plane
      if (sketchPlaneRef.current !== null) {
        invalidateRef.current(false);
        return;
      }
      if (!target) {
        invalidateRef.current(false);
        return;
      }

      const part = resolvePartForSelection(partsRef.current, target);
      if (!part) {
        invalidateRef.current(false);
        return;
      }
      if (hiddenPartNamesRef.current?.has(part.name)) {
        invalidateRef.current(false);
        return;
      }

      const partRecord = partRecordsRef.current.find(
        (r) => r.part.id === part.id || r.part.name === part.name
      );
      const container = new THREE.Group();
      if (partRecord) {
        container.position.copy(partRecord.group.position);
        container.quaternion.copy(partRecord.group.quaternion);
      }
      group.add(container);

      const clippingPlanes = getActiveClippingPlanes();
      const colorHex = kind === 'selection' ? 0xf59e0b : 0x38bdf8;

      if (target.kind === 'edge' && target.edge) {
        const edge = resolveEdgeForSelection(part, target.edge);
        if (!edge) {
          invalidateRef.current(false);
          return;
        }
        const linewidth = kind === 'selection' ? 5 : 4;
        const highlighted = new Set<number>([edge.index]);
        const line = buildEdgeHighlightLine(
          edge,
          colorHex,
          linewidth,
          resolutionRef.current,
          clippingPlanes
        );
        if (line) {
          container.add(line);
        }
        if (target.extraEdges && target.extraEdges.length > 0) {
          for (const extra of target.extraEdges) {
            const extraEdge = resolveEdgeForSelection(part, extra.edge);
            if (!extraEdge || highlighted.has(extraEdge.index)) continue;
            highlighted.add(extraEdge.index);
            const extraLine = buildEdgeHighlightLine(
              extraEdge,
              colorHex,
              linewidth,
              resolutionRef.current,
              clippingPlanes
            );
            if (extraLine) {
              container.add(extraLine);
            }
          }
        }
      } else if (target.kind === 'face' && target.face) {
        const face = resolveFaceForSelection(part, target.face);
        if (!face) {
          invalidateRef.current(false);
          return;
        }
        const opacity = kind === 'selection' ? 0.36 : 0.28;
        const highlightedFaces = new Set<number>([face.index]);
        const faceMesh = buildFaceHighlightMesh(
          part,
          face,
          colorHex,
          opacity,
          clippingPlanes
        );
        if (faceMesh) {
          container.add(faceMesh);
        }

        if (target.extraFaces && target.extraFaces.length > 0) {
          for (const extra of target.extraFaces) {
            const extraFace = resolveFaceForSelection(part, extra.face);
            if (!extraFace || highlightedFaces.has(extraFace.index)) continue;
            highlightedFaces.add(extraFace.index);
            const extraMesh = buildFaceHighlightMesh(
              part,
              extraFace,
              colorHex,
              opacity,
              clippingPlanes
            );
            if (extraMesh) {
              container.add(extraMesh);
            }
          }
        }

        // Sleek glowing 3D Target Reticle at the exact click point for selected faces
        // (suppressed while true-diameter interactive HolePreviewVisual is active!)
        if (kind === 'selection' && target.hitPoint && !holePreviewRef.current?.active) {
          const [hx, hy, hz] = target.hitPoint;
          const margin = 2.0;
          const withinPartBbox =
            hx >= part.bbox.min[0] - margin &&
            hx <= part.bbox.max[0] + margin &&
            hy >= part.bbox.min[1] - margin &&
            hy <= part.bbox.max[1] + margin &&
            hz >= part.bbox.min[2] - margin &&
            hz <= part.bbox.max[2] + margin;
          const planeDist =
            face.geomType.toUpperCase() === 'PLANE'
              ? Math.abs(
                  (hx - face.centroid[0]) * face.normal[0] +
                    (hy - face.centroid[1]) * face.normal[1] +
                    (hz - face.centroid[2]) * face.normal[2]
                )
              : 0;

          if (withinPartBbox && planeDist < 1.5) {
            const reticle = buildHitPointReticle(
              target.hitPoint,
              face.normal,
              clippingPlanes
            );
            const cam = activeCameraRef.current;
            if (cam) {
              const basePt = reticle.userData.baseHitPoint as THREE.Vector3;
              const baseNorm = reticle.userData.baseNormal as THREE.Vector3;
              const worldH = getCameraWorldHeightAtPoint(cam, basePt);
              const scale = THREE.MathUtils.clamp(worldH * 0.0232, 0.35, 16);
              reticle.scale.setScalar(scale);
              reticle.position
                .copy(basePt)
                .addScaledVector(baseNorm, Math.max(0.05, scale * 0.035));
            }
            container.add(reticle);
            reticleRef.current = reticle;
          }
        }
      } else if (target.kind === 'part') {
        const partGeo = partRecord ? partRecord.mesh.geometry : buildPartMeshGeometry(part);
        const partMat = new THREE.MeshBasicMaterial({
          color: 0x4f8ef7,
          transparent: true,
          opacity: kind === 'selection' ? 0.15 : 0.1,
          side: THREE.DoubleSide,
          depthTest: true,
          depthWrite: false,
          polygonOffset: true,
          polygonOffsetFactor: -2,
          polygonOffsetUnits: -2,
          clippingPlanes,
        });
        const partOverlay = new THREE.Mesh(partGeo, partMat);
        if (partRecord) {
          partOverlay.userData.sharedGeometry = true;
        }
        partOverlay.renderOrder = 3;
        container.add(partOverlay);
      }

      invalidateRef.current(false);
    },
    [getActiveClippingPlanes]
  );

  const startCameraTransition = useCallback(
    (
      endPos: THREE.Vector3,
      endTarget: THREE.Vector3,
      endUp: THREE.Vector3,
      animate = true,
      durationMs = 320,
      explicitEndHalfH?: number
    ) => {
      const camera = activeCameraRef.current;
      const persp = perspCameraRef.current;
      const ortho = orthoCameraRef.current;
      const controls = controlsRef.current;
      if (!camera || !persp || !ortho || !controls) return;

      const { width, height } = viewportSizeRef.current;
      const aspect = width / Math.max(1, height);
      const dist = Math.max(endPos.distanceTo(endTarget), 1e-2);
      const endHalfH =
        explicitEndHalfH ??
        dist * Math.tan(THREE.MathUtils.degToRad(persp.fov) * 0.5);

      persp.near = Math.max(0.05, Math.min(0.5, dist * 0.002));
      persp.far = Math.max(4000, dist * 40);
      persp.updateProjectionMatrix();

      // Clear any residual OrbitControls damping inertia before transitioning
      const prevDamp = controls.enableDamping;
      controls.enableDamping = false;
      controls.update();
      controls.enableDamping = prevDamp;

      const normalizedEndUp = endUp.clone();
      if (normalizedEndUp.lengthSq() < 1e-8) {
        normalizedEndUp.copy(WORLD_UP_Z);
      } else {
        normalizedEndUp.normalize();
      }

      const isOrtho = camera === ortho;
      const startHalfH = isOrtho
        ? Math.abs(ortho.top - ortho.bottom) / (2 * Math.max(ortho.zoom, 1e-4))
        : Math.max(camera.position.distanceTo(controls.target), 1e-2) *
          Math.tan(THREE.MathUtils.degToRad(persp.fov) * 0.5);

      if (!animate) {
        transitionRef.current = null;
        camera.position.copy(endPos);
        controls.target.copy(endTarget);
        camera.up.copy(normalizedEndUp);
        camera.lookAt(controls.target);

        if (isOrtho) {
          const depthSpan = Math.max(dist * 10, 5000);
          ortho.top = endHalfH;
          ortho.bottom = -endHalfH;
          ortho.left = -endHalfH * aspect;
          ortho.right = endHalfH * aspect;
          ortho.near = -depthSpan;
          ortho.far = depthSpan;
          ortho.zoom = 1;
          ortho.updateProjectionMatrix();
        }

        controls.enableDamping = false;
        controls.update();
        controls.enableDamping = prevDamp;
        camera.position.copy(endPos);
        camera.up.copy(normalizedEndUp);
        camera.lookAt(controls.target);
        invalidateRef.current(false);
        return;
      }

      if (isOrtho) {
        const curDist = Math.max(ortho.position.distanceTo(controls.target), 1e-2);
        const depthSpan = Math.max(curDist * 10, 5000);
        ortho.top = startHalfH;
        ortho.bottom = -startHalfH;
        ortho.left = -startHalfH * aspect;
        ortho.right = startHalfH * aspect;
        ortho.near = -depthSpan;
        ortho.far = depthSpan;
        ortho.zoom = 1;
        ortho.updateProjectionMatrix();
      }

      transitionRef.current = {
        startPos: camera.position.clone(),
        endPos: endPos.clone(),
        startTarget: controls.target.clone(),
        endTarget: endTarget.clone(),
        startUp: camera.up.clone().normalize(),
        endUp: normalizedEndUp,
        startHalfH,
        endHalfH,
        startTime: performance.now(),
        durationMs,
      };
      invalidateRef.current(false);
    },
    []
  );

  const getSketchFramingBbox = useCallback((plane: SketchPlane): THREE.Box3 | null => {
    if (plane.partName) {
      const match = partsRef.current.find((p) => p.name === plane.partName);
      if (match) {
        return computePartsBoundingBox([match]);
      }
    }
    return bboxRef.current;
  }, []);

  const transitionToDirection = useCallback(
    (
      direction: [number, number, number],
      targetBbox?: THREE.Box3 | null,
      animate = true
    ) => {
      const persp = perspCameraRef.current;
      if (!persp) return;

      const { width, height } = viewportSizeRef.current;
      const aspect = width / Math.max(1, height);
      const pose = computeCameraPoseForDirection(
        direction,
        targetBbox !== undefined ? targetBbox : bboxRef.current,
        persp.fov,
        aspect
      );
      startCameraTransition(pose.position, pose.target, WORLD_UP_Z, animate, 320);
    },
    [startCameraTransition]
  );

  const transitionToPreset = useCallback(
    (preset: CameraPreset, animate = true) => {
      const persp = perspCameraRef.current;
      if (!persp) return;

      const { width, height } = viewportSizeRef.current;
      const aspect = width / Math.max(1, height);

      // While Sketch Mode is locked, keep camera dead-on the sketch plane on Fit
      const activePlane = sketchPlaneRef.current;
      if (activePlane && preset === 'fit') {
        const sketchPose = computeCameraPoseForSketchPlane(
          activePlane,
          getSketchFramingBbox(activePlane),
          persp.fov,
          aspect
        );
        startCameraTransition(
          sketchPose.position,
          sketchPose.target,
          sketchPose.up,
          animate,
          340
        );
        return;
      }

      const pose = computeCameraPoseForPreset(
        preset,
        bboxRef.current,
        persp.fov,
        aspect
      );
      startCameraTransition(pose.position, pose.target, WORLD_UP_Z, animate, 320);
    },
    [getSketchFramingBbox, startCameraTransition]
  );

  const performPickAtClientCoords = useCallback(
    (clientX: number, clientY: number): SelectionTarget | null => {
      const host = canvasHostRef.current;
      const camera = activeCameraRef.current;
      if (!host || !camera) return null;

      const rect = host.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;

      const px = clientX - rect.left;
      const py = clientY - rect.top;
      const ndc = new THREE.Vector2(
        (px / rect.width) * 2 - 1,
        -(py / rect.height) * 2 + 1
      );

      return pickEntityAtPointer({
        ndc,
        pointerPx: { x: px, y: py },
        viewportSize: { width: rect.width, height: rect.height },
        camera,
        partRecords: partRecordsRef.current,
        displayMode: displayModeRef.current,
        clipPlane: sectionEnabledRef.current ? clipPlaneRef.current : null,
        edgeThresholdPx: 9,
        includeSmoothEdges: measureActiveRef.current,
      });
    },
    []
  );

  // Initialize Three.js Scene, Renderer, Camera (Z-Up), Lights, Grid, OrbitControls, ResizeObserver
  useEffect(() => {
    const host = canvasHostRef.current;
    if (!host) return;

    const initialW = Math.max(1, host.clientWidth);
    const initialH = Math.max(1, host.clientHeight);
    viewportSizeRef.current = { width: initialW, height: initialH };
    resolutionRef.current.set(initialW, initialH);

    // WebGL Renderer with static shadow maps (re-rendered only when geometry/transforms change!)
    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(initialW, initialH, false);
    renderer.setClearColor(0x000000, 0);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.06;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.needsUpdate = true;
    renderer.localClippingEnabled = false;
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    renderer.domElement.style.display = 'block';
    renderer.domElement.style.outline = 'none';
    host.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    // Scene + Procedural Studio Environment
    const scene = new THREE.Scene();
    const envMap = createStudioEnvironment(renderer);
    scene.environment = envMap;
    sceneRef.current = scene;

    // Cameras (CRITICAL: Mechanical CAD is Z-Up!)
    const aspect0 = initialW / initialH;
    const perspCamera = new THREE.PerspectiveCamera(38, aspect0, 0.1, 6000);
    perspCamera.up.set(0, 0, 1);
    perspCamera.position.set(110, -126, 94);
    perspCamera.lookAt(0, 0, 12);
    perspCameraRef.current = perspCamera;

    const initDist = perspCamera.position.distanceTo(new THREE.Vector3(0, 0, 12));
    const initFrustum = computeOrthoFrustumForPerspective(initDist, perspCamera.fov, aspect0);
    const orthoCamera = new THREE.OrthographicCamera(
      initFrustum.left,
      initFrustum.right,
      initFrustum.top,
      initFrustum.bottom,
      initFrustum.near,
      initFrustum.far
    );
    orthoCamera.up.set(0, 0, 1);
    orthoCamera.position.copy(perspCamera.position);
    orthoCamera.quaternion.copy(perspCamera.quaternion);
    orthoCamera.updateProjectionMatrix();
    orthoCameraRef.current = orthoCamera;

    activeCameraRef.current =
      projectionModeRef.current === 'orthographic' ? orthoCamera : perspCamera;

    // Studio Lights (Z-Up)
    const studioRig = createStudioLights();
    scene.add(studioRig.group);
    keyLightRef.current = studioRig.keyLight;

    // XY Ground Grid at Z = -0.02 + X/Y/Z Origin Axes
    const groundGrid = createGroundGrid(200, 10, 50);
    scene.add(groundGrid);

    // Dynamic Scene Containers
    const partsRoot = new THREE.Group();
    partsRoot.name = 'CADPartsRoot';
    scene.add(partsRoot);
    partsRootRef.current = partsRoot;

    const hoverRoot = new THREE.Group();
    hoverRoot.name = 'HoverHighlightRoot';
    scene.add(hoverRoot);
    hoverRootRef.current = hoverRoot;

    const selectionRoot = new THREE.Group();
    selectionRoot.name = 'SelectionHighlightRoot';
    scene.add(selectionRoot);
    selectionRootRef.current = selectionRoot;

    const assemblyHighlightRoot = new THREE.Group();
    assemblyHighlightRoot.name = 'AssemblyHighlightRoot';
    scene.add(assemblyHighlightRoot);
    assemblyHighlightRootRef.current = assemblyHighlightRoot;

    const sectionGuideRoot = new THREE.Group();
    sectionGuideRoot.name = 'SectionGuideRoot';
    sectionGuideRoot.visible = false;
    scene.add(sectionGuideRoot);
    sectionGuideRootRef.current = sectionGuideRoot;

    const sketchPlaneRoot = new THREE.Group();
    sketchPlaneRoot.name = 'SketchPlaneRoot';
    scene.add(sketchPlaneRoot);
    sketchPlaneRootRef.current = sketchPlaneRoot;

    // Interactive 3D Transform & Face Push/Pull Arrow Gizmo
    const gizmo = new TransformGizmo();
    scene.add(gizmo.root);
    gizmoRef.current = gizmo;

    // 3D Tape Measure / Clearance Calliper Overlay
    const measureVisual = new MeasureToolVisual();
    scene.add(measureVisual.root);
    measureVisualRef.current = measureVisual;

    // 3D FEA Load Vectors, Fixed Constraint Anchors & Live Hex Mesh Wireframe Overlay
    const femVisuals = new FemVisualsController();
    scene.add(femVisuals.root);
    femVisualsRef.current = femVisuals;

    // Dual-Pass X-Ray Interactive 3D Hole Placement Preview
    const holePreviewVisual = new HolePreviewVisual();
    scene.add(holePreviewVisual.root);
    holeVisualRef.current = holePreviewVisual;

    const domEl = renderer.domElement;

    // On-demand render scheduler state (zero idle GPU frames when settled!)
    let animFrameId: number | null = null;
    let needsRender = false;
    let isRendering = false;
    let controlsInteracting = false;
    let dampingGraceFrames = 0;
    let disposed = false;
    let renderCount = 0;

    const scheduleFrame = () => {
      if (disposed || animFrameId !== null) return;
      animFrameId = requestAnimationFrame(renderFrame);
    };

    const invalidate = (updateShadow = false) => {
      if (disposed) return;
      if (updateShadow) {
        renderer.shadowMap.needsUpdate = true;
      }
      needsRender = true;
      if (!isRendering) {
        scheduleFrame();
      }
    };
    invalidateRef.current = invalidate;

    const clientToNdc = (clientX: number, clientY: number): THREE.Vector2 | null => {
      const rect = host.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const px = clientX - rect.left;
      const py = clientY - rect.top;
      return _gizmoNdc.set((px / rect.width) * 2 - 1, -(py / rect.height) * 2 + 1);
    };

    const setOrthoSafeHoleRaycaster = (
      ndc: THREE.Vector2,
      cam: THREE.PerspectiveCamera | THREE.OrthographicCamera
    ) => {
      cam.updateMatrixWorld();
      _holeRaycaster.setFromCamera(ndc, cam);
      if ((cam as THREE.OrthographicCamera).isOrthographicCamera) {
        _holeRaycaster.ray.origin.addScaledVector(_holeRaycaster.ray.direction, cam.near);
      }
    };

    const getHoleTargetRecord = (hp: HolePreviewState): PartRenderRecord | undefined =>
      partRecordsRef.current.find(
        (r) => r.part.id === hp.partId || r.part.name === hp.partName
      );

    const resolveActiveHoleContext = (hp: HolePreviewState) => {
      const cached = holeFaceContextRef.current;
      if (
        cached &&
        (cached.part.id === hp.partId || cached.part.name === hp.partName) &&
        cached.face.index === hp.faceIndex
      ) {
        return cached;
      }
      const part =
        partsRef.current.find((p) => p.id === hp.partId) ??
        partsRef.current.find((p) => p.name === hp.partName);
      if (!part) return null;
      const face =
        part.faces[hp.faceIndex]?.index === hp.faceIndex
          ? part.faces[hp.faceIndex]
          : part.faces.find((f) => f.index === hp.faceIndex);
      if (!face) return null;
      const basis: HoleFaceBasis = {
        origin: hp.faceOrigin,
        normal: hp.normal,
        uAxis: hp.uAxis,
        vAxis: hp.vAxis,
      };
      const features = extractFaceBoundaryFeatures(part, face, basis);
      return { part, face, basis, features };
    };

    const isPointerOverHoleHandle = (
      clientX: number,
      clientY: number,
      ndc: THREE.Vector2,
      cam: THREE.PerspectiveCamera | THREE.OrthographicCamera
    ): boolean => {
      const hp = holePreviewRef.current;
      if (!hp?.active || !holePreviewVisual.dragHandleMesh.visible) return false;

      holePreviewVisual.root.updateMatrixWorld(true);
      setOrthoSafeHoleRaycaster(ndc, cam);
      if (_holeRaycaster.intersectObject(holePreviewVisual.dragHandleMesh, false).length > 0) {
        return true;
      }

      // Generous 14px screen-space grab halo around central yellow handle dot
      const rect = host.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const px = clientX - rect.left;
      const py = clientY - rect.top;
      holePreviewVisual.dragHandleMesh.getWorldPosition(_holeHandleWorld);
      _holeHandleView.copy(_holeHandleWorld).applyMatrix4(cam.matrixWorldInverse);
      const isOrtho = (cam as THREE.OrthographicCamera).isOrthographicCamera === true;
      const nearZ = isOrtho ? -cam.near : -(cam.near + 0.01);
      if (_holeHandleView.z > nearZ) return false;
      _holeHandleView.applyMatrix4(cam.projectionMatrix);
      const sx = (_holeHandleView.x * 0.5 + 0.5) * rect.width;
      const sy = (-_holeHandleView.y * 0.5 + 0.5) * rect.height;
      const dx = px - sx;
      const dy = py - sy;
      return dx * dx + dy * dy <= 14 * 14;
    };

    const pickNearestRefEdgeOnHoleFace = (
      clientX: number,
      clientY: number,
      maxDistPx: number
    ): number | null => {
      const hp = holePreviewRef.current;
      const cam = activeCameraRef.current;
      if (!hp?.active || !cam) return null;

      const rect = host.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const px = clientX - rect.left;
      const py = clientY - rect.top;

      const ctx = resolveActiveHoleContext(hp);
      if (!ctx || ctx.features.linearEdges.length === 0) return null;

      cam.updateMatrixWorld();
      const targetRec = getHoleTargetRecord(hp);
      const worldMat = targetRec ? targetRec.group.matrixWorld : null;

      let bestEdgeIndex: number | null = null;
      let bestDistSq = maxDistPx * maxDistPx;

      for (const linEdge of ctx.features.linearEdges) {
        _holeSegA.set(linEdge.start[0], linEdge.start[1], linEdge.start[2]);
        _holeSegB.set(linEdge.end[0], linEdge.end[1], linEdge.end[2]);
        if (worldMat) {
          _holeSegA.applyMatrix4(worldMat);
          _holeSegB.applyMatrix4(worldMat);
        }
        if (
          !projectSegmentToScreen(
            _holeSegA,
            _holeSegB,
            cam,
            rect.width,
            rect.height,
            _holeScrA,
            _holeScrB
          )
        ) {
          continue;
        }
        const { distSq } = distanceSqPointToSegment2D(
          px,
          py,
          _holeScrA.x,
          _holeScrA.y,
          _holeScrB.x,
          _holeScrB.y
        );
        if (distSq < bestDistSq) {
          bestDistSq = distSq;
          bestEdgeIndex = linEdge.edgeIndex;
        }
      }

      return bestEdgeIndex;
    };

    const computeSnappedHolePoint = (
      clientX: number,
      clientY: number,
      fineSnap: boolean
    ) => {
      const hp = holePreviewRef.current;
      const cam = activeCameraRef.current;
      if (!hp?.active || !cam) return null;

      const ndc = clientToNdc(clientX, clientY);
      if (!ndc) return null;

      setOrthoSafeHoleRaycaster(ndc, cam);

      // Transform ray into target part local space if exploded or animated
      const targetRec = getHoleTargetRecord(hp);
      if (targetRec) {
        targetRec.group.updateMatrixWorld(false);
        const pos = targetRec.group.position;
        const q = targetRec.group.quaternion;
        if (
          pos.x !== 0 || pos.y !== 0 || pos.z !== 0 ||
          q.x !== 0 || q.y !== 0 || q.z !== 0 || q.w !== 1
        ) {
          _holeInvMat.copy(targetRec.group.matrixWorld).invert();
          _holeRaycaster.ray.applyMatrix4(_holeInvMat);
        }
      }

      _holeNormal.set(hp.normal[0], hp.normal[1], hp.normal[2]);
      if (_holeNormal.lengthSq() < 1e-10) return null;
      _holeNormal.normalize();
      _holeOrigin.set(hp.faceOrigin[0], hp.faceOrigin[1], hp.faceOrigin[2]);
      _holePlane.setFromNormalAndCoplanarPoint(_holeNormal, _holeOrigin);

      const hit = _holeRaycaster.ray.intersectPlane(_holePlane, _holeHitVec);
      if (!hit) return null;

      const ctx = resolveActiveHoleContext(hp);
      const basis: HoleFaceBasis = ctx?.basis ?? {
        origin: hp.faceOrigin,
        normal: hp.normal,
        uAxis: hp.uAxis,
        vAxis: hp.vAxis,
      };
      const features: FaceBoundaryFeatures = ctx?.features ?? {
        circles: [],
        linearEdges: [],
      };

      const worldHitForScale = _holeEntryVec.copy(hit);
      if (targetRec) {
        worldHitForScale.applyMatrix4(targetRec.group.matrixWorld);
      }
      const worldH = getCameraWorldHeightAtPoint(cam, worldHitForScale);
      const pxH = Math.max(1, viewportSizeRef.current.height);
      const rawSnapRadius = THREE.MathUtils.clamp((worldH / pxH) * 14, 0.8, 12.0);
      const adaptiveRadius = fineSnap ? Math.max(0.5, rawSnapRadius * 0.4) : rawSnapRadius;

      return snapHolePointOnFace(
        [hit.x, hit.y, hit.z],
        basis,
        features,
        {
          gridStepMm: 1.0,
          fineSnap,
          snapRadiusMm: adaptiveRadius,
        }
      );
    };

    const finishHoleDrag = () => {
      if (!holeDraggingRef.current) return;
      holeDraggingRef.current = false;
      setIsHoleDragging(false);
      if (holeDragPointerIdRef.current !== null) {
        try {
          if (domEl.hasPointerCapture(holeDragPointerIdRef.current)) {
            domEl.releasePointerCapture(holeDragPointerIdRef.current);
          }
        } catch {
          // Ignore pointer capture release errors
        }
        holeDragPointerIdRef.current = null;
      }
      if (controlsRef.current) {
        controlsRef.current.enabled = true;
      }
      pointerDownRef.current = null;
      isOrbitDraggingRef.current = false;
      invalidate(false);
    };

    // Attach capture-phase pointerdown BEFORE OrbitControls so hole & gizmo drags cleanly preempt orbiting
    const handlePointerDown = (e: PointerEvent) => {
      // Disable 3D face/edge picking & gizmo interaction while Sketch Mode is active
      if (sketchPlaneRef.current !== null) {
        return;
      }

      if (e.button === 0) {
        const ndc = clientToNdc(e.clientX, e.clientY);
        const activeCam = activeCameraRef.current;

        // 1. Hole Reference-Edge Picking mode: pick nearest straight edge on active face plane
        if (holePreviewRef.current?.active && holePickingRefEdgeRef.current) {
          const pickedEdgeIdx = pickNearestRefEdgeOnHoleFace(e.clientX, e.clientY, 22);
          if (pickedEdgeIdx !== null) {
            e.stopImmediatePropagation();
            e.preventDefault();
            onHolePickRefEdgeRef.current?.(pickedEdgeIdx);
            pointerDownRef.current = null;
            isOrbitDraggingRef.current = false;
            invalidate(false);
            return;
          }
          // Missed edge on pointerdown: allow orbiting if dragged, consume short click in pointerup
          pointerDownRef.current = { x: e.clientX, y: e.clientY, button: e.button };
          isOrbitDraggingRef.current = false;
          return;
        }

        // 2. Interactive Hole Center Drag Handle (ortho-safe raycast + grab halo)
        if (
          holePreviewRef.current?.active &&
          ndc &&
          activeCam &&
          isPointerOverHoleHandle(e.clientX, e.clientY, ndc, activeCam)
        ) {
          holeDraggingRef.current = true;
          setIsHoleDragging(true);
          setIsHoleHandleHovered(true);
          if (controlsRef.current) {
            controlsRef.current.enabled = false;
          }
          try {
            domEl.setPointerCapture(e.pointerId);
            holeDragPointerIdRef.current = e.pointerId;
          } catch {
            holeDragPointerIdRef.current = null;
          }
          e.stopImmediatePropagation();
          pointerDownRef.current = null;
          isOrbitDraggingRef.current = false;
          pendingPickCoordsRef.current = null;
          if (pickRafRef.current !== null) {
            cancelAnimationFrame(pickRafRef.current);
            pickRafRef.current = null;
          }
          setHoveredTarget(null);
          setIsPointerHoveringEntity(false);
          invalidate(false);
          return;
        }

        // 3. Interactive 3D Transform / Push-Pull / Fillet / Chamfer Gizmo
        if (
          ndc &&
          activeCam &&
          gizmo.handlePointerDown(
            ndc,
            activeCam as THREE.PerspectiveCamera,
            e.shiftKey,
            selectionRootRef.current
          )
        ) {
          if (controlsRef.current) {
            controlsRef.current.enabled = false;
          }
          e.stopImmediatePropagation();
          pointerDownRef.current = null;
          isOrbitDraggingRef.current = false;
          pendingPickCoordsRef.current = null;
          if (pickRafRef.current !== null) {
            cancelAnimationFrame(pickRafRef.current);
            pickRafRef.current = null;
          }
          setHoveredTarget(null);
          setIsPointerHoveringEntity(false);
          setIsGizmoHovered(true);
          setIsGizmoDragging(true);
          setGizmoHud(gizmo.getHudState());
          invalidate(false);
          return;
        }

        pointerDownRef.current = { x: e.clientX, y: e.clientY, button: e.button };
        isOrbitDraggingRef.current = false;
      } else if (e.button === 2) {
        // Right button: quick click (< 5px) opens CAD context menu; drag pans camera
        rightPointerDownRef.current = { x: e.clientX, y: e.clientY };
        isOrbitDraggingRef.current = true;
      } else {
        // Middle drag -> orbiting or panning
        isOrbitDraggingRef.current = true;
      }
    };
    domEl.addEventListener('pointerdown', handlePointerDown, { capture: true });

    const handleNativeContextMenu = (e: MouseEvent) => {
      e.preventDefault();
    };
    domEl.addEventListener('contextmenu', handleNativeContextMenu);

    // OrbitControls with smooth damping (works seamlessly for both Perspective and Orthographic cameras)
    const controls = new OrbitControls(
      activeCameraRef.current ?? perspCamera,
      renderer.domElement
    );
    controls.enableDamping = true;
    controls.dampingFactor = 0.085;
    controls.rotateSpeed = 0.82;
    controls.panSpeed = 0.85;
    controls.zoomSpeed = 1.05;
    controls.screenSpacePanning = true;
    controls.minDistance = 4;
    controls.maxDistance = 3000;
    controls.minZoom = 0.05;
    controls.maxZoom = 120;
    controls.target.set(0, 0, 12);
    controls.update();
    controlsRef.current = controls;

    const handleControlStart = () => {
      transitionRef.current = null;
      controlsInteracting = true;
      invalidate(false);
    };
    const handleControlChange = () => {
      invalidate(false);
    };
    const handleControlEnd = () => {
      controlsInteracting = false;
      dampingGraceFrames = 2;
      invalidate(false);
    };
    const handleWheel = () => {
      dampingGraceFrames = 2;
      invalidate(false);
    };
    controls.addEventListener('start', handleControlStart);
    controls.addEventListener('change', handleControlChange);
    controls.addEventListener('end', handleControlEnd);
    domEl.addEventListener('wheel', handleWheel, { passive: true });

    // Expose live 60fps SketchProjectionBridge for SketchOverlay (accurate in both Persp & Ortho!)
    const bridge: SketchProjectionBridge = {
      worldToScreen: (pt: [number, number, number]): [number, number] | null => {
        const cam = activeCameraRef.current;
        const { width, height } = viewportSizeRef.current;
        if (!cam || width <= 0 || height <= 0) return null;

        cam.updateMatrixWorld();
        _projViewVec.set(pt[0], pt[1], pt[2]).applyMatrix4(cam.matrixWorldInverse);
        const isOrtho = (cam as THREE.OrthographicCamera).isOrthographicCamera === true;
        if (isOrtho) {
          if (_projViewVec.z > -cam.near || _projViewVec.z < -cam.far) return null;
        } else if (_projViewVec.z >= -1e-4) {
          return null;
        }

        _projVec.set(pt[0], pt[1], pt[2]).project(cam);
        if (!Number.isFinite(_projVec.x) || !Number.isFinite(_projVec.y)) return null;

        return [
          (_projVec.x * 0.5 + 0.5) * width,
          (-_projVec.y * 0.5 + 0.5) * height,
        ];
      },
      screenToPlaneUV: (
        px: number,
        py: number,
        plane: SketchPlane
      ): [number, number] | null => {
        const cam = activeCameraRef.current;
        const { width, height } = viewportSizeRef.current;
        if (!cam || width <= 0 || height <= 0) return null;

        cam.updateMatrixWorld();
        _projNdc.set((px / width) * 2 - 1, -(py / height) * 2 + 1);
        _projRaycaster.setFromCamera(_projNdc, cam);
        if ((cam as THREE.OrthographicCamera).isOrthographicCamera) {
          // Shift ray origin back to the ortho near plane so intersections work across full frustum
          _projRaycaster.ray.origin.addScaledVector(
            _projRaycaster.ray.direction,
            cam.near
          );
        }

        _projNormal.set(plane.normal[0], plane.normal[1], plane.normal[2]);
        if (_projNormal.lengthSq() < 1e-8) return null;
        _projNormal.normalize();
        _projOrigin.set(plane.origin[0], plane.origin[1], plane.origin[2]);
        _projPlane.setFromNormalAndCoplanarPoint(_projNormal, _projOrigin);

        const hit = _projRaycaster.ray.intersectPlane(_projPlane, _projHit);
        if (!hit) return null;

        const dx = hit.x - plane.origin[0];
        const dy = hit.y - plane.origin[1];
        const dz = hit.z - plane.origin[2];
        const u = dx * plane.uAxis[0] + dy * plane.uAxis[1] + dz * plane.uAxis[2];
        const v = dx * plane.vAxis[0] + dy * plane.vAxis[1] + dz * plane.vAxis[2];
        if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
        return [u, v];
      },
      getSize: () => ({
        width: viewportSizeRef.current.width,
        height: viewportSizeRef.current.height,
      }),
    };
    projectionBridgeRef.current = bridge;
    if (onProjectionBridgeReadyRef.current) {
      hasNotifiedBridgeRef.current = true;
      onProjectionBridgeReadyRef.current(bridge);
    }

    // ResizeObserver for split-pane responsiveness (keeps BOTH Persp and Ortho aspects synced)
    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.max(1, Math.floor(entry.contentRect.width));
        const h = Math.max(1, Math.floor(entry.contentRect.height));
        const aspect = w / h;
        viewportSizeRef.current = { width: w, height: h };

        perspCamera.aspect = aspect;
        perspCamera.updateProjectionMatrix();

        const orthoHalfH = Math.max(Math.abs(orthoCamera.top - orthoCamera.bottom) * 0.5, 1e-3);
        orthoCamera.left = -orthoHalfH * aspect;
        orthoCamera.right = orthoHalfH * aspect;
        orthoCamera.top = orthoHalfH;
        orthoCamera.bottom = -orthoHalfH;
        orthoCamera.updateProjectionMatrix();

        renderer.setSize(w, h, false);
        updateLineMaterialResolutions(w, h);
        invalidate(false);
      }
    });
    resizeObserver.observe(host);

    // Window-level pointer move for active hole dragging or gizmo dragging (smooth even past canvas borders)
    const handleWindowPointerMove = (e: PointerEvent) => {
      if (holeDraggingRef.current && holePreviewRef.current?.active) {
        const res = computeSnappedHolePoint(e.clientX, e.clientY, e.shiftKey);
        if (res) {
          onHoleMovePointRef.current?.(res.point, {
            kind: res.snapKind,
            label: res.snapLabel,
            anchor: res.snapAnchor,
            radiusMm: res.snapRadiusMm,
          });
          invalidate(false);
        }
        return;
      }

      if (!gizmo.isDragging()) return;
      const ndc = clientToNdc(e.clientX, e.clientY);
      const activeCam = activeCameraRef.current;
      if (!ndc || !activeCam) return;
      const hud = gizmo.handlePointerMove(
        ndc,
        activeCam as THREE.PerspectiveCamera,
        e.shiftKey
      );
      setGizmoHud(hud);
      invalidate(false);
    };

    const handlePointerMove = (e: PointerEvent) => {
      if (holeDraggingRef.current || gizmo.isDragging()) return;
      if (sketchPlaneRef.current !== null) return;

      if (pointerDownRef.current) {
        const dx = e.clientX - pointerDownRef.current.x;
        const dy = e.clientY - pointerDownRef.current.y;
        if (dx * dx + dy * dy >= 25) {
          isOrbitDraggingRef.current = true;
          if (hoveredTargetRef.current !== null) {
            setHoveredTarget(null);
            setIsPointerHoveringEntity(false);
          }
          return;
        }
      }

      if (e.buttons !== 0) {
        isOrbitDraggingRef.current = true;
        return;
      }

      const ndc = clientToNdc(e.clientX, e.clientY);
      const activeCam = activeCameraRef.current;

      // Prioritize hole center handle hover when interactive hole preview is active
      if (
        holePreviewRef.current?.active &&
        !holePickingRefEdgeRef.current &&
        ndc &&
        activeCam &&
        isPointerOverHoleHandle(e.clientX, e.clientY, ndc, activeCam)
      ) {
        setIsHoleHandleHovered(true);
        setIsGizmoHovered(false);
        pendingPickCoordsRef.current = null;
        if (pickRafRef.current !== null) {
          cancelAnimationFrame(pickRafRef.current);
          pickRafRef.current = null;
        }
        if (hoveredTargetRef.current !== null) {
          setHoveredTarget(null);
        }
        setIsPointerHoveringEntity(false);
        return;
      }
      setIsHoleHandleHovered(false);

      // Prioritize gizmo handle hover over face/edge hover picking
      if (ndc && activeCam && gizmo.handlePointerHover(ndc, activeCam as THREE.PerspectiveCamera)) {
        setIsGizmoHovered(true);
        pendingPickCoordsRef.current = null;
        if (pickRafRef.current !== null) {
          cancelAnimationFrame(pickRafRef.current);
          pickRafRef.current = null;
        }
        if (hoveredTargetRef.current !== null) {
          setHoveredTarget(null);
        }
        setIsPointerHoveringEntity(false);
        invalidate(false);
        return;
      }
      setIsGizmoHovered((prev) => {
        if (prev) invalidate(false);
        return false;
      });

      pendingPickCoordsRef.current = { clientX: e.clientX, clientY: e.clientY };
      if (pickRafRef.current === null) {
        pickRafRef.current = requestAnimationFrame(() => {
          pickRafRef.current = null;
          const coords = pendingPickCoordsRef.current;
          if (
            !coords ||
            isOrbitDraggingRef.current ||
            holeDraggingRef.current ||
            gizmo.isDragging() ||
            sketchPlaneRef.current !== null
          ) {
            return;
          }
          const hit = performPickAtClientCoords(coords.clientX, coords.clientY);
          setIsPointerHoveringEntity(hit !== null);
          if (!isSameSelection(hit, hoveredTargetRef.current)) {
            setHoveredTarget(hit);
          }
        });
      }
    };

    const finishOrCancelGizmoDrag = (cancelled: boolean) => {
      if (!gizmo.isDragging()) return;
      if (cancelled) {
        gizmo.cancelDrag();
      } else {
        const { commit } = gizmo.handlePointerUp();
        if (commit) {
          onGizmoCommitRef.current?.(commit);
        }
      }
      controls.enabled = true;
      setIsGizmoDragging(false);
      setGizmoHud(null);
      pointerDownRef.current = null;
      isOrbitDraggingRef.current = false;
      invalidate(false);
    };

    const handlePointerUp = (e: PointerEvent) => {
      if (holeDraggingRef.current) {
        finishHoleDrag();
        return;
      }

      if (gizmo.isDragging()) {
        finishOrCancelGizmoDrag(false);
        return;
      }

      // Quick right-click (< 5px move) -> CAD Context Menu right at cursor
      if (e.button === 2 && rightPointerDownRef.current) {
        const rDown = rightPointerDownRef.current;
        rightPointerDownRef.current = null;
        isOrbitDraggingRef.current = false;
        if (sketchPlaneRef.current === null) {
          const dx = e.clientX - rDown.x;
          const dy = e.clientY - rDown.y;
          if (dx * dx + dy * dy < 25) {
            const hit = performPickAtClientCoords(e.clientX, e.clientY);
            if (hit) {
              onSelectRef.current(hit);
            }
            onContextMenuRef.current?.({ x: e.clientX, y: e.clientY, target: hit });
          }
        }
        return;
      }

      const down = pointerDownRef.current;
      pointerDownRef.current = null;

      if (
        sketchPlaneRef.current === null &&
        down &&
        down.button === 0 &&
        e.button === 0
      ) {
        const dx = e.clientX - down.x;
        const dy = e.clientY - down.y;
        if (dx * dx + dy * dy < 25) {
          // While picking a Hole reference edge, keep Hole mode active and allow wider fallback click
          if (holePreviewRef.current?.active && holePickingRefEdgeRef.current) {
            const pickedEdgeIdx = pickNearestRefEdgeOnHoleFace(e.clientX, e.clientY, 36);
            if (pickedEdgeIdx !== null) {
              onHolePickRefEdgeRef.current?.(pickedEdgeIdx);
              invalidate(false);
            }
            isOrbitDraggingRef.current = false;
            return;
          }

          const hit = performPickAtClientCoords(e.clientX, e.clientY);

          // Short click on the SAME active hole face relocates the hole instead of resetting selection
          const hp = holePreviewRef.current;
          if (
            hp?.active &&
            !measureActiveRef.current &&
            hit &&
            hit.kind === 'face' &&
            (hit.partId === hp.partId || hit.partName === hp.partName) &&
            hit.face?.index === hp.faceIndex
          ) {
            const res = computeSnappedHolePoint(e.clientX, e.clientY, e.shiftKey);
            if (res) {
              onHoleMovePointRef.current?.(res.point, {
                kind: res.snapKind,
                label: res.snapLabel,
                anchor: res.snapAnchor,
                radiusMm: res.snapRadiusMm,
              });
              invalidate(false);
            }
            isOrbitDraggingRef.current = false;
            return;
          }

          if (measureActiveRef.current && onMeasurePickPointRef.current) {
            const pt = hit?.hitPoint ?? hit?.edge?.midpoint ?? hit?.face?.centroid;
            if (pt) {
              const [existingA, existingB] = measurePointsRef.current;
              setMeasureEntities((prev) =>
                !existingA || (existingA && existingB)
                  ? [hit, null]
                  : [prev[0], hit]
              );
              onMeasurePickPointRef.current([pt[0], pt[1], pt[2]]);
            }
          } else if (
            e.shiftKey &&
            hit &&
            selectionRef.current &&
            hit.partName === selectionRef.current.partName
          ) {
            const prev = selectionRef.current;
            if (prev.kind === 'edge' && hit.kind === 'edge' && hit.edge) {
              if (prev.edge && hit.edge.index === prev.edge.index) {
                isOrbitDraggingRef.current = false;
                return;
              }
              const existingExtras = prev.extraEdges ?? [];
              const existingIdx = existingExtras.findIndex(
                (ex) => ex.edge.index === hit.edge!.index
              );
              const nextExtras: ExtraEdgeSelection[] =
                existingIdx >= 0
                  ? existingExtras.filter((_, idx) => idx !== existingIdx)
                  : [
                      ...existingExtras,
                      {
                        edge: hit.edge,
                        hitPoint: hit.hitPoint ?? hit.edge.midpoint,
                        geometricSelector:
                          hit.geometricSelector ??
                          buildPointEdgeSelector(hit.hitPoint ?? hit.edge.midpoint),
                        exactSelector: hit.exactSelector ?? `@edge(${hit.edge.index})`,
                      },
                    ];

              const primaryPt = prev.hitPoint ?? prev.edge?.midpoint;
              const primarySelector =
                prev.geometricSelector &&
                !prev.geometricSelector.trim().startsWith('[') &&
                !prev.isChain
                  ? prev.geometricSelector
                  : primaryPt
                    ? buildPointEdgeSelector(primaryPt)
                    : prev.suggestedSelector;

              const combinedSelector = formatMultiEdgeSelector(primarySelector, nextExtras);
              onSelectRef.current({
                ...prev,
                isChain: false,
                extraEdges: nextExtras.length > 0 ? nextExtras : undefined,
                geometricSelector: combinedSelector,
                suggestedSelector: combinedSelector,
              });
            } else if (prev.kind === 'face' && hit.kind === 'face' && hit.face) {
              if (prev.face && hit.face.index === prev.face.index) {
                isOrbitDraggingRef.current = false;
                return;
              }
              const existingExtras = prev.extraFaces ?? [];
              const existingIdx = existingExtras.findIndex(
                (ex) => ex.face.index === hit.face!.index
              );
              const nextExtras: ExtraFaceSelection[] =
                existingIdx >= 0
                  ? existingExtras.filter((_, idx) => idx !== existingIdx)
                  : [
                      ...existingExtras,
                      {
                        face: hit.face,
                        hitPoint: hit.hitPoint ?? hit.face.centroid,
                        geometricSelector:
                          hit.geometricSelector ??
                          buildPointFaceSelector(hit.hitPoint ?? hit.face.centroid),
                        exactSelector: hit.exactSelector ?? `@face(${hit.face.index})`,
                      },
                    ];

              const primaryPt = prev.hitPoint ?? prev.face?.centroid;
              const primarySelector =
                prev.geometricSelector && !prev.geometricSelector.trim().startsWith('[')
                  ? prev.geometricSelector
                  : primaryPt
                    ? buildPointFaceSelector(primaryPt)
                    : prev.suggestedSelector;

              const combinedSelector = formatMultiFaceSelector(primarySelector, nextExtras);
              onSelectRef.current({
                ...prev,
                extraFaces: nextExtras.length > 0 ? nextExtras : undefined,
                geometricSelector: combinedSelector,
                suggestedSelector: combinedSelector,
              });
            } else {
              onSelectRef.current(hit);
            }
          } else {
            onSelectRef.current(hit);
          }
        }
      }
      isOrbitDraggingRef.current = false;
    };

    const handlePointerCancel = () => {
      if (holeDraggingRef.current) {
        finishHoleDrag();
      }
      if (gizmo.isDragging()) {
        finishOrCancelGizmoDrag(true);
      }
      pointerDownRef.current = null;
      isOrbitDraggingRef.current = false;
    };

    const handleWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && holeDraggingRef.current) {
        e.preventDefault();
        finishHoleDrag();
        return;
      }

      if (e.key === 'Escape' && gizmo.isDragging()) {
        e.preventDefault();
        finishOrCancelGizmoDrag(true);
        return;
      }

      // Keyboard shortcut 'O': toggle Orthographic / Perspective camera (outside text inputs & Sketch Mode)
      if (
        (e.key === 'o' || e.key === 'O') &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        sketchPlaneRef.current === null &&
        !isEditableKeyboardTarget(e.target) &&
        !isEditableKeyboardTarget(document.activeElement)
      ) {
        e.preventDefault();
        setProjectionMode((prev) =>
          prev === 'perspective' ? 'orthographic' : 'perspective'
        );
      }
    };

    const handleWindowBlur = () => {
      if (holeDraggingRef.current) {
        finishHoleDrag();
      }
      if (gizmo.isDragging()) {
        finishOrCancelGizmoDrag(true);
      }
    };

    const handlePointerLeave = () => {
      pendingPickCoordsRef.current = null;
      if (pickRafRef.current !== null) {
        cancelAnimationFrame(pickRafRef.current);
        pickRafRef.current = null;
      }
      if (!holeDraggingRef.current) {
        setIsHoleHandleHovered(false);
      }
      if (!gizmo.isDragging()) {
        gizmo.clearHover();
        setIsGizmoHovered(false);
        invalidate(false);
      }
      setHoveredTarget(null);
      setIsPointerHoveringEntity(false);
    };

    const handleDblClick = (e: MouseEvent) => {
      if (sketchPlaneRef.current !== null || measureActiveRef.current) return;
      if (gizmo.isDragging() || holeDraggingRef.current || holePreviewRef.current?.active) return;

      const ndc = clientToNdc(e.clientX, e.clientY);
      const activeCam = activeCameraRef.current;
      if (ndc && activeCam && gizmo.handlePointerHover(ndc, activeCam as THREE.PerspectiveCamera)) return;

      const hit = performPickAtClientCoords(e.clientX, e.clientY);
      if (hit?.kind !== 'edge' || !hit.edge) return;

      const part = resolvePartForSelection(partsRef.current, hit);
      if (!part) return;

      const chain = findTangentEdgeChain(part, hit.edge);
      if (chain.length < 2) return;

      const pt = hit.hitPoint ?? hit.edge.midpoint;
      const chainSelector = `chain(near: [${round2(pt[0])}mm, ${round2(pt[1])}mm, ${round2(pt[2])}mm])`;
      const extraEdges: ExtraEdgeSelection[] = chain
        .filter((edge) => edge.index !== hit.edge!.index)
        .map((edge) => {
          const mp: [number, number, number] = [
            round2(edge.midpoint[0]),
            round2(edge.midpoint[1]),
            round2(edge.midpoint[2]),
          ];
          return {
            edge,
            hitPoint: mp,
            geometricSelector: buildPointEdgeSelector(mp),
            exactSelector: `@edge(${edge.index})`,
          };
        });

      const chainTarget: SelectionTarget = {
        ...hit,
        isChain: true,
        extraEdges,
        suggestedSelector: chainSelector,
        geometricSelector: chainSelector,
      };
      onSelectRef.current(chainTarget);
    };

    domEl.addEventListener('pointermove', handlePointerMove);
    domEl.addEventListener('dblclick', handleDblClick);
    window.addEventListener('pointermove', handleWindowPointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    window.addEventListener('keydown', handleWindowKeyDown);
    window.addEventListener('blur', handleWindowBlur);
    domEl.addEventListener('pointerleave', handlePointerLeave);

    // Event-Driven On-Demand Render Loop (0% GPU/CPU when idle, silky 60fps during orbit/damping/transitions!)
    function renderFrame() {
      animFrameId = null;
      if (disposed) return;

      isRendering = true;
      needsRender = false;

      const activeCam = activeCameraRef.current ?? perspCamera;
      const isOrtho = activeCam === orthoCamera;
      let keepAnimating = false;

      const trans = transitionRef.current;
      if (trans) {
        const elapsed = performance.now() - trans.startTime;
        const rawT = Math.min(1, elapsed / trans.durationMs);
        const eased = easeOutCubic(rawT);
        activeCam.position.lerpVectors(trans.startPos, trans.endPos, eased);
        controls.target.lerpVectors(trans.startTarget, trans.endTarget, eased);

        _interpUp.lerpVectors(trans.startUp, trans.endUp, eased);
        if (_interpUp.lengthSq() > 1e-6) {
          activeCam.up.copy(_interpUp.normalize());
        } else {
          // Antiparallel fallback: nudge via an orthogonal axis
          _interpUp.set(1, 0, 0).cross(trans.endUp);
          if (_interpUp.lengthSq() < 1e-6) _interpUp.set(0, 1, 0);
          activeCam.up.copy(_interpUp.normalize());
        }
        activeCam.lookAt(controls.target);

        if (isOrtho) {
          const { width, height } = viewportSizeRef.current;
          const aspect = width / Math.max(1, height);
          const curHalfH = THREE.MathUtils.lerp(trans.startHalfH, trans.endHalfH, eased);
          const curDist = Math.max(activeCam.position.distanceTo(controls.target), 1e-2);
          const depthSpan = Math.max(curDist * 10, 5000);
          orthoCamera.top = curHalfH;
          orthoCamera.bottom = -curHalfH;
          orthoCamera.left = -curHalfH * aspect;
          orthoCamera.right = curHalfH * aspect;
          orthoCamera.near = -depthSpan;
          orthoCamera.far = depthSpan;
          orthoCamera.zoom = 1;
          orthoCamera.updateProjectionMatrix();
        }

        if (rawT >= 1) {
          activeCam.position.copy(trans.endPos);
          controls.target.copy(trans.endTarget);
          activeCam.up.copy(trans.endUp);
          activeCam.lookAt(controls.target);
          transitionRef.current = null;

          // Synchronize OrbitControls internal spherical state without residual inertia
          const prevDamp = controls.enableDamping;
          controls.enableDamping = false;
          controls.update();
          controls.enableDamping = prevDamp;
          activeCam.position.copy(trans.endPos);
          activeCam.up.copy(trans.endUp);
          activeCam.lookAt(controls.target);
        } else {
          keepAnimating = true;
        }
      } else {
        const controlsMoved = controls.update();
        if (controlsMoved || controlsInteracting) {
          keepAnimating = true;
        }
        if (dampingGraceFrames > 0) {
          dampingGraceFrames--;
          keepAnimating = true;
        }
      }

      // Screen-space auto-scale for 3D Transform / Push-Pull Gizmo & 3D Measure Tool
      if (isOrtho) {
        const orthoWorldH =
          Math.abs(orthoCamera.top - orthoCamera.bottom) /
          Math.max(orthoCamera.zoom, 1e-4);
        const proxyDist = 100_000;
        _gizmoProxyDir.copy(orthoCamera.position).sub(controls.target);
        if (_gizmoProxyDir.lengthSq() < 1e-8) _gizmoProxyDir.set(0, 0, 1);
        _gizmoProxyDir.normalize();
        _gizmoOrthoProxyCam.position
          .copy(controls.target)
          .addScaledVector(_gizmoProxyDir, proxyDist);
        _gizmoOrthoProxyCam.fov =
          THREE.MathUtils.radToDeg(Math.atan(orthoWorldH / (2 * proxyDist))) * 2;
        gizmo.update(_gizmoOrthoProxyCam);
      } else {
        gizmo.update(perspCamera);
      }
      measureVisual.update(activeCam);

      // Keep interactive HolePreviewVisual handle crisp when camera zoom/distance shifts
      const activeHole = holePreviewRef.current;
      if (activeHole?.active && !sketchPlaneRef.current) {
        _holeEntryVec.set(
          activeHole.entryPoint[0],
          activeHole.entryPoint[1],
          activeHole.entryPoint[2]
        );
        const targetRec = getHoleTargetRecord(activeHole);
        if (targetRec) {
          _holeEntryVec.applyMatrix4(targetRec.group.matrixWorld);
        }
        const curWorldH = getCameraWorldHeightAtPoint(activeCam, _holeEntryVec);
        const prevWorldH = lastHoleCamWorldHRef.current;
        if (
          prevWorldH <= 0 ||
          Math.abs(curWorldH - prevWorldH) / Math.max(curWorldH, 1e-3) > 0.02
        ) {
          lastHoleCamWorldHRef.current = curWorldH;
          holePreviewVisual.update(activeHole, targetRec?.part ?? null, activeCam);
          if (targetRec) {
            holePreviewVisual.root.position.copy(targetRec.group.position);
            holePreviewVisual.root.quaternion.copy(targetRec.group.quaternion);
            holePreviewVisual.root.updateMatrixWorld(true);
          }
        }
      }

      // Adaptive screen-space scale & anti-z-fighting lift for face click Target Reticle
      const reticle = reticleRef.current;
      if (reticle && reticle.parent) {
        const basePt = reticle.userData.baseHitPoint as THREE.Vector3 | undefined;
        const baseNorm = reticle.userData.baseNormal as THREE.Vector3 | undefined;
        if (basePt && baseNorm) {
          _reticleWorldPos.copy(basePt);
          reticle.parent.updateMatrixWorld(false);
          reticle.parent.localToWorld(_reticleWorldPos);
          const worldH = getCameraWorldHeightAtPoint(activeCam, _reticleWorldPos);
          const scale = THREE.MathUtils.clamp(worldH * 0.0232, 0.35, 16);
          reticle.scale.setScalar(scale);
          reticle.position
            .copy(basePt)
            .addScaledVector(baseNorm, Math.max(0.05, scale * 0.035));
        }
      }

      renderer.render(scene, activeCam);
      renderCount++;

      // Imperatively sync Interactive 3D ViewCube (zero React re-renders per frame!)
      viewCubeRef.current?.syncCamera(activeCam);

      isRendering = false;

      if (keepAnimating || needsRender) {
        scheduleFrame();
      }
    }

    // Expose lightweight debug hook for E2E & performance verification
    const debugGlobal = window as unknown as Record<string, unknown>;
    debugGlobal.__formaViewportDebug = {
      renderNow: (updateShadow = false) => {
        if (disposed) return;
        if (updateShadow) renderer.shadowMap.needsUpdate = true;
        renderFrame();
      },
      invalidate: (updateShadow = false) => invalidate(updateShadow),
      getRenderCount: () => renderCount,
      getPartRecordCount: () => partRecordsRef.current.length,
    };

    // Paint initial studio backdrop & ground grid immediately
    invalidate(true);

    return () => {
      disposed = true;
      invalidateRef.current = () => {};
      if (animFrameId !== null) {
        cancelAnimationFrame(animFrameId);
        animFrameId = null;
      }
      if (pickRafRef.current !== null) {
        cancelAnimationFrame(pickRafRef.current);
        pickRafRef.current = null;
      }
      if (debugGlobal.__formaViewportDebug) {
        delete debugGlobal.__formaViewportDebug;
      }
      resizeObserver.disconnect();
      controls.removeEventListener('start', handleControlStart);
      controls.removeEventListener('change', handleControlChange);
      controls.removeEventListener('end', handleControlEnd);
      domEl.removeEventListener('wheel', handleWheel);
      domEl.removeEventListener('pointerdown', handlePointerDown, { capture: true });
      domEl.removeEventListener('contextmenu', handleNativeContextMenu);
      domEl.removeEventListener('pointermove', handlePointerMove);
      domEl.removeEventListener('dblclick', handleDblClick);
      window.removeEventListener('pointermove', handleWindowPointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      window.removeEventListener('keydown', handleWindowKeyDown);
      window.removeEventListener('blur', handleWindowBlur);
      domEl.removeEventListener('pointerleave', handlePointerLeave);

      if (onProjectionBridgeReadyRef.current) {
        onProjectionBridgeReadyRef.current(null);
      }
      projectionBridgeRef.current = null;
      hasNotifiedBridgeRef.current = false;

      gizmo.dispose();
      measureVisual.dispose();
      measureVisualRef.current = null;
      femVisuals.dispose();
      femVisualsRef.current = null;
      holePreviewVisual.dispose();
      holeVisualRef.current = null;
      controls.dispose();
      disposeObject3D(partsRoot);
      disposeObject3D(hoverRoot);
      disposeObject3D(selectionRoot);
      disposeObject3D(assemblyHighlightRoot);
      disposeObject3D(sectionGuideRoot);
      disposeObject3D(sketchPlaneRoot);
      disposeObject3D(groundGrid);
      disposeObject3D(studioRig.group);
      envMap.dispose();
      renderer.dispose();

      if (renderer.domElement.parentNode === host) {
        host.removeChild(renderer.domElement);
      }

      rendererRef.current = null;
      sceneRef.current = null;
      perspCameraRef.current = null;
      orthoCameraRef.current = null;
      activeCameraRef.current = null;
      controlsRef.current = null;
      keyLightRef.current = null;
      partsRootRef.current = null;
      hoverRootRef.current = null;
      selectionRootRef.current = null;
      assemblyHighlightRootRef.current = null;
      sectionGuideRootRef.current = null;
      sketchPlaneRootRef.current = null;
      gizmoRef.current = null;
      reticleRef.current = null;
      partRecordsRef.current = [];
    };
  }, [performPickAtClientCoords, updateLineMaterialResolutions]);

  // Diff & Synchronize 3D Part Meshes & B-Rep Edge Lines whenever `parts` updates
  // (Reuses existing Three.js Groups, BufferGeometries, Edges, Materials & BVHs for unchanged parts!)
  useEffect(() => {
    const partsRoot = partsRootRef.current;
    if (!partsRoot) return;

    const clippingPlanes = getActiveClippingPlanes();
    const mode = displayModeRef.current;
    const castsShadow = mode === 'shaded-edges' || mode === 'shaded';

    const prevById = new Map<string, PartRenderRecord>();
    for (const rec of partRecordsRef.current) {
      prevById.set(rec.part.id, rec);
    }

    const retainedIds = new Set<string>();
    const newRecords: PartRenderRecord[] = [];
    let geometryChanged = false;

    for (const part of parts) {
      const existing = prevById.get(part.id);
      const isSameRef = existing !== undefined && existing.part === part;
      const isSameHash =
        existing !== undefined &&
        !isSameRef &&
        Boolean(part.contentHash) &&
        existing.part.contentHash === part.contentHash &&
        existing.part.positions.length === part.positions.length &&
        existing.part.indices.length === part.indices.length;

      if (existing && (isSameRef || isSameHash)) {
        retainedIds.add(part.id);
        existing.group.name = `Part_${part.name}`;
        existing.group.visible = !hiddenPartNamesRef.current?.has(part.name);
        existing.mesh.userData.partId = part.id;

        const appearanceChanged =
          !isSameRef &&
          (existing.part.color !== part.color ||
            existing.part.opacity !== part.opacity ||
            existing.part.material !== part.material);

        existing.part = part;
        if (appearanceChanged) {
          applyDisplayModeToPart(existing, mode, clippingPlanes);
          geometryChanged = true;
        }

        newRecords.push(existing);
        continue;
      }

      // Changed geometry for an existing part ID: dispose only this part's old group
      if (existing) {
        partsRoot.remove(existing.group);
        disposeObject3D(existing.group);
        retainedIds.add(part.id);
      }

      geometryChanged = true;

      const partGroup = new THREE.Group();
      partGroup.name = `Part_${part.name}`;
      partGroup.visible = !hiddenPartNamesRef.current?.has(part.name);

      const meshGeo = buildPartMeshGeometry(part);
      const meshMat = createPartMaterial(part, mode, clippingPlanes);
      const mesh = new THREE.Mesh(meshGeo, meshMat);
      mesh.castShadow = castsShadow && meshMat.opacity > 0.5;
      mesh.receiveShadow = castsShadow;
      mesh.userData.partId = part.id;
      partGroup.add(mesh);

      let edgesObj: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial> | null =
        null;
      const edgeGeo = buildPartEdgesGeometry(part);
      if (edgeGeo) {
        const edgeMat = createPartEdgeMaterial(mode, clippingPlanes);
        edgesObj = new THREE.LineSegments(edgeGeo, edgeMat);
        edgesObj.visible = mode !== 'shaded';
        edgesObj.renderOrder = 1;
        partGroup.add(edgesObj);
      }

      partsRoot.add(partGroup);
      newRecords.push({
        part,
        group: partGroup,
        mesh,
        edges: edgesObj,
      });
    }

    // Dispose any removed parts no longer present in `parts`
    for (const [oldId, oldRec] of prevById) {
      if (!retainedIds.has(oldId)) {
        partsRoot.remove(oldRec.group);
        disposeObject3D(oldRec.group);
        geometryChanged = true;
      }
    }

    partRecordsRef.current = newRecords;

    // Immediately compose active explodeOffsets & motionTransforms on all records
    applyPartGroupTransforms();

    // Update bounding box, shadow frustum, and section cut range
    const bbox = computePartsBoundingBox(parts);
    bboxRef.current = bbox;

    if (keyLightRef.current) {
      updateShadowBounds(keyLightRef.current, bbox);
    }

    const activeAxis = sectionAxisRef.current;
    if (bbox && !bbox.isEmpty()) {
      const range = computeSectionRangeForAxis(bbox, activeAxis);
      setSectionRange({ min: range.min, max: range.max });
      setSectionPos((prev) => {
        if (!sectionEnabledRef.current) {
          return range.mid;
        }
        return THREE.MathUtils.clamp(prev, range.min, range.max);
      });
    }

    // Rebuild section plane visual guide to match updated part footprint & active axis
    if (sectionGuideRootRef.current) {
      disposeObject3D(sectionGuideRootRef.current);
      sectionGuideRootRef.current.clear();
      const guide = createSectionPlaneVisual(bbox, activeAxis);
      sectionGuideRootRef.current.add(guide);
      positionSectionGuide(sectionGuideRootRef.current, activeAxis, sectionPosRef.current);
      sectionGuideRootRef.current.visible = sectionEnabledRef.current;
    }

    // Auto-fit camera ONLY on the FIRST non-empty build (preserve user orbit on slider tweaks!)
    if (parts.length > 0 && !hasAutoFittedRef.current && !sketchPlaneRef.current) {
      hasAutoFittedRef.current = true;
      transitionToPreset('iso', false);
    }

    // Reset any temporary translate/rotate preview offset on selectionRoot and re-sync highlights & gizmo
    if (selectionRootRef.current) {
      selectionRootRef.current.position.set(0, 0, 0);
      selectionRootRef.current.quaternion.identity();
    }
    rebuildHighlightGroup(selectionRootRef.current, selectionRef.current, 'selection');
    setHoveredTarget(null);
    setIsPointerHoveringEntity(false);
    rebuildHighlightGroup(hoverRootRef.current, null, 'hover');

    gizmoRef.current?.configure({
      mode: gizmoModeRef.current,
      selection: selectionRef.current,
      partRecords: newRecords,
      hidden: Boolean(sketchPlaneRef.current),
    });

    invalidateRef.current(geometryChanged || newRecords.length > 0);
  }, [parts, applyPartGroupTransforms, getActiveClippingPlanes, rebuildHighlightGroup, transitionToPreset]);

  // Notify parent if onProjectionBridgeReady callback was attached after mount
  useEffect(() => {
    if (
      onProjectionBridgeReady &&
      projectionBridgeRef.current &&
      !hasNotifiedBridgeRef.current
    ) {
      hasNotifiedBridgeRef.current = true;
      onProjectionBridgeReady(projectionBridgeRef.current);
    }
  }, [onProjectionBridgeReady]);

  // Synchronize 3D Transform / Push-Pull Gizmo with gizmoMode, selection, and sketchPlane
  useEffect(() => {
    const gizmo = gizmoRef.current;
    if (!gizmo) return;

    const isHidden = Boolean(sketchPlane);
    gizmo.configure({
      mode: gizmoMode,
      selection,
      partRecords: partRecordsRef.current,
      hidden: isHidden,
    });

    if (isHidden || gizmoMode === 'none') {
      if (controlsRef.current) {
        controlsRef.current.enabled = true;
      }
      setIsGizmoHovered(false);
      setIsGizmoDragging(false);
      setGizmoHud(null);
    }
    invalidateRef.current(false);
  }, [gizmoMode, selection, sketchPlane, parts]);

  // Zero-Rebuild GPU Part Visibility Toggle (instantly hides/shows part groups without touching OCCT!)
  useEffect(() => {
    const hidden = hiddenPartNames;
    for (const rec of partRecordsRef.current) {
      rec.group.visible = !hidden?.has(rec.part.name);
    }

    if (
      hoveredTargetRef.current &&
      hidden?.has(hoveredTargetRef.current.partName)
    ) {
      setHoveredTarget(null);
      setIsPointerHoveringEntity(false);
    }

    rebuildHighlightGroup(selectionRootRef.current, selectionRef.current, 'selection');
    const effectiveHover = isEntityInSelection(hoveredTargetRef.current, selectionRef.current)
      ? null
      : hoveredTargetRef.current;
    rebuildHighlightGroup(hoverRootRef.current, effectiveHover, 'hover');
    invalidateRef.current(true);
  }, [hiddenPartNames, parts, rebuildHighlightGroup]);

  // Seamless Live Perspective <-> Orthographic Switch (preserves EXACT apparent scale at controls.target!)
  useEffect(() => {
    const persp = perspCameraRef.current;
    const ortho = orthoCameraRef.current;
    const controls = controlsRef.current;
    if (!persp || !ortho || !controls) return;

    const targetCam = projectionMode === 'orthographic' ? ortho : persp;
    if (activeCameraRef.current === targetCam) return;

    transitionRef.current = null;

    const { width, height } = viewportSizeRef.current;
    const aspect = width / Math.max(1, height);

    const prevDamp = controls.enableDamping;
    controls.enableDamping = false;
    controls.update();

    if (projectionMode === 'orthographic') {
      syncOrthoFromPerspective(ortho, persp, controls.target, aspect);
    } else {
      syncPerspectiveFromOrtho(persp, ortho, controls.target, aspect);
    }

    const savedUp = targetCam.up.clone();
    activeCameraRef.current = targetCam;
    controls.object = targetCam;
    controls.update();
    controls.enableDamping = prevDamp;

    if (sketchPlaneRef.current !== null) {
      targetCam.up.copy(savedUp);
      targetCam.lookAt(controls.target);
      targetCam.updateMatrixWorld(true);
    }
    invalidateRef.current(false);
  }, [projectionMode]);

  // Handle Sketch-on-Face Camera Lock & Smooth Dead-On Alignment
  useEffect(() => {
    const activeCam = activeCameraRef.current;
    const persp = perspCameraRef.current;
    const ortho = orthoCameraRef.current;
    const controls = controlsRef.current;
    const prevPlane = prevSketchPlaneRef.current;

    if (isSameSketchPlane(prevPlane, sketchPlane)) {
      return;
    }

    prevSketchPlaneRef.current = sketchPlane;

    if (sketchPlane) {
      // Transitioning from 3D view -> Sketch Mode: save pre-sketch 3D pose once
      if (!prevPlane && activeCam && controls) {
        const orthoHalfH =
          activeCam === ortho && ortho
            ? Math.abs(ortho.top - ortho.bottom) / (2 * Math.max(ortho.zoom, 1e-4))
            : undefined;
        preSketchPoseRef.current = {
          position: activeCam.position.clone(),
          target: controls.target.clone(),
          up: activeCam.up.clone(),
          orthoHalfH,
        };
      }

      // Lock OrbitControls rotation so the user sketches dead-on (pan + zoom stay enabled)
      if (controls) {
        controls.enableRotate = false;
      }

      // Clear any active gizmo drag or hover/selection highlights
      if (gizmoRef.current?.isDragging()) {
        gizmoRef.current.cancelDrag();
        if (controls) controls.enabled = true;
        setIsGizmoDragging(false);
        setGizmoHud(null);
      }
      setHoveredTarget(null);
      setIsPointerHoveringEntity(false);
      rebuildHighlightGroup(hoverRootRef.current, null, 'hover');
      rebuildHighlightGroup(selectionRootRef.current, null, 'selection');

      if (persp) {
        const { width, height } = viewportSizeRef.current;
        const aspect = width / Math.max(1, height);
        const pose = computeCameraPoseForSketchPlane(
          sketchPlane,
          getSketchFramingBbox(sketchPlane),
          persp.fov,
          aspect
        );
        startCameraTransition(pose.position, pose.target, pose.up, true, 360);
      }
    } else {
      // Transitioning from Sketch Mode -> 3D view: unlock orbit & restore Z-up perspective
      if (controls) {
        controls.enableRotate = true;
      }

      rebuildHighlightGroup(selectionRootRef.current, selectionRef.current, 'selection');

      const saved = preSketchPoseRef.current;
      preSketchPoseRef.current = null;
      if (saved) {
        startCameraTransition(
          saved.position,
          saved.target,
          WORLD_UP_Z,
          true,
          360,
          saved.orthoHalfH
        );
      } else {
        transitionToPreset('iso', true);
      }
    }
  }, [
    sketchPlane,
    getSketchFramingBbox,
    rebuildHighlightGroup,
    startCameraTransition,
    transitionToPreset,
  ]);

  // Render Glowing Sketch Plane Frame (translucent blue rectangle + crisp cyan/blue U/V axes)
  useEffect(() => {
    const root = sketchPlaneRootRef.current;
    if (!root) return;

    disposeObject3D(root);
    root.clear();

    if (!sketchPlane) {
      invalidateRef.current(false);
      return;
    }

    const framingBbox = getSketchFramingBbox(sketchPlane);
    const frameVisual = createSketchPlaneVisual(sketchPlane, framingBbox);
    root.add(frameVisual);
    invalidateRef.current(false);
  }, [sketchPlane, parts, getSketchFramingBbox]);

  // Apply Display Mode changes in-place (zero camera movement, zero geometry rebuild)
  useEffect(() => {
    const clippingPlanes = getActiveClippingPlanes();
    for (const record of partRecordsRef.current) {
      applyDisplayModeToPart(record, displayMode, clippingPlanes);
    }
    invalidateRef.current(true);
  }, [displayMode, getActiveClippingPlanes]);

  // Rebuild section plane visual guide whenever active cut axis changes
  useEffect(() => {
    const root = sectionGuideRootRef.current;
    if (!root) return;
    disposeObject3D(root);
    root.clear();
    const guide = createSectionPlaneVisual(bboxRef.current, sectionAxis);
    root.add(guide);
    positionSectionGuide(root, sectionAxis, sectionPosRef.current);
    root.visible = sectionEnabledRef.current;
    invalidateRef.current(true);
  }, [sectionAxis]);

  // Sync 3-Axis Section Cut Plane toggle, axis, flip direction, & slice position
  useEffect(() => {
    const renderer = rendererRef.current;
    if (renderer) {
      renderer.localClippingEnabled = sectionEnabled;
    }

    updateClipPlaneForAxis(clipPlaneRef.current, sectionAxis, sectionPos, sectionFlip);

    const clippingPlanes = sectionEnabled ? [clipPlaneRef.current] : [];
    const mode = displayModeRef.current;
    for (const record of partRecordsRef.current) {
      record.mesh.material.clippingPlanes = clippingPlanes;
      record.mesh.material.needsUpdate = true;
      if (record.edges) {
        const edgeKind = record.mesh.userData.isDeformed ? 'deformed' : mode;
        const nextEdgeMat = createPartEdgeMaterial(edgeKind, clippingPlanes);
        if (record.edges.material !== nextEdgeMat) {
          if (!record.edges.material.userData?.pooled) {
            record.edges.material.dispose();
          }
          record.edges.material = nextEdgeMat;
        }
      }
    }

    if (sectionGuideRootRef.current) {
      positionSectionGuide(sectionGuideRootRef.current, sectionAxis, sectionPos);
      sectionGuideRootRef.current.visible = sectionEnabled;
    }

    // Keep highlights clipped to the active section plane as well
    rebuildHighlightGroup(selectionRootRef.current, selectionRef.current, 'selection');
    const hoverTarget = isEntityInSelection(hoveredTargetRef.current, selectionRef.current)
      ? null
      : hoveredTargetRef.current;
    rebuildHighlightGroup(hoverRootRef.current, hoverTarget, 'hover');
    invalidateRef.current(true);
  }, [sectionEnabled, sectionAxis, sectionFlip, sectionPos, rebuildHighlightGroup]);

  // Sync Selection & Hover Highlight Overlays
  useEffect(() => {
    rebuildHighlightGroup(selectionRootRef.current, selection, 'selection');
    const effectiveHover = isEntityInSelection(hoveredTarget, selection) ? null : hoveredTarget;
    rebuildHighlightGroup(hoverRootRef.current, effectiveHover, 'hover');
  }, [selection, hoveredTarget, rebuildHighlightGroup]);

  // Sync Dual-Pass X-Ray Interactive 3D Hole Preview & suppress old amber reticle while active
  const holePreviewActive = Boolean(holePreview?.active);
  useEffect(() => {
    const visual = holeVisualRef.current;
    if (!visual) return;

    if (!holePreview?.active || sketchPlane) {
      visual.update(null, null, activeCameraRef.current);
      visual.root.position.set(0, 0, 0);
      visual.root.quaternion.identity();
      lastHoleCamWorldHRef.current = -1;
      if (holeDraggingRef.current) {
        holeDraggingRef.current = false;
        setIsHoleDragging(false);
        if (controlsRef.current) controlsRef.current.enabled = true;
      }
      setIsHoleHandleHovered(false);
      invalidateRef.current(false);
      return;
    }

    const targetRec = partRecordsRef.current.find(
      (r) => r.part.id === holePreview.partId || r.part.name === holePreview.partName
    );
    const targetPart =
      targetRec?.part ??
      parts.find((p) => p.id === holePreview.partId || p.name === holePreview.partName) ??
      null;
    const cam = activeCameraRef.current;
    visual.update(holePreview, targetPart, cam);

    if (targetRec) {
      visual.root.position.copy(targetRec.group.position);
      visual.root.quaternion.copy(targetRec.group.quaternion);
      visual.root.updateMatrixWorld(true);
    } else {
      visual.root.position.set(0, 0, 0);
      visual.root.quaternion.identity();
    }

    if (cam) {
      _holeEntryVec.set(...holePreview.entryPoint);
      if (targetRec) _holeEntryVec.applyMatrix4(targetRec.group.matrixWorld);
      lastHoleCamWorldHRef.current = getCameraWorldHeightAtPoint(cam, _holeEntryVec);
    }

    invalidateRef.current(false);
  }, [holePreview, parts, projectionMode, explodeOffsets, motionTransforms, sketchPlane]);

  // Toggle old amber face click reticle off/on whenever Hole Preview enters/exits
  useEffect(() => {
    rebuildHighlightGroup(selectionRootRef.current, selectionRef.current, 'selection');
  }, [holePreviewActive, rebuildHighlightGroup]);

  // Sync Assembly Highlight Overlays ('collision' | 'mate' | 'clearance')
  useEffect(() => {
    const root = assemblyHighlightRootRef.current;
    if (!root) return;

    disposeObject3D(root);
    root.clear();

    if (!assemblyHighlight || sketchPlane) {
      invalidateRef.current(false);
      return;
    }

    const clippingPlanes = getActiveClippingPlanes();

    const addPartOverlay = (
      partName: string | undefined,
      colorHex: number,
      opacity: number
    ): THREE.Vector3 | null => {
      if (!partName) return null;
      const rec = partRecordsRef.current.find((r) => r.part.name === partName);
      if (!rec || !rec.group.visible) return null;

      const mat = new THREE.MeshBasicMaterial({
        color: colorHex,
        transparent: true,
        opacity,
        side: THREE.DoubleSide,
        depthTest: true,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2.2,
        polygonOffsetUnits: -2.2,
        clippingPlanes,
      });
      const mesh = new THREE.Mesh(rec.mesh.geometry, mat);
      mesh.userData.sharedGeometry = true;
      mesh.position.copy(rec.group.position);
      mesh.quaternion.copy(rec.group.quaternion);
      mesh.renderOrder = 4;
      root.add(mesh);

      const bMin = rec.part.bbox.min;
      const bMax = rec.part.bbox.max;
      const center = new THREE.Vector3(
        (bMin[0] + bMax[0]) * 0.5,
        (bMin[1] + bMax[1]) * 0.5,
        (bMin[2] + bMax[2]) * 0.5
      );
      center.applyQuaternion(rec.group.quaternion).add(rec.group.position);
      return center;
    };

    const bbox = bboxRef.current;
    let witnessRadius = 2.0;
    if (bbox && !bbox.isEmpty()) {
      const sz = new THREE.Vector3();
      bbox.getSize(sz);
      const diag = sz.length();
      witnessRadius = THREE.MathUtils.clamp(diag * 0.018, 1.0, 4.5);
    }

    if (assemblyHighlight.kind === 'collision') {
      for (const name of assemblyHighlight.partNames) {
        addPartOverlay(name, 0xf43f5e, 0.28);
      }
      if (assemblyHighlight.witnessPoint) {
        const [wx, wy, wz] = assemblyHighlight.witnessPoint;
        const sphereGeo = new THREE.SphereGeometry(witnessRadius, 24, 18);
        const sphereMat = new THREE.MeshBasicMaterial({
          color: 0xf43f5e,
          transparent: true,
          opacity: 0.96,
          depthTest: false,
          depthWrite: false,
        });
        const sphere = new THREE.Mesh(sphereGeo, sphereMat);
        sphere.position.set(wx, wy, wz);
        sphere.renderOrder = 105;
        root.add(sphere);

        const haloGeo = new THREE.SphereGeometry(witnessRadius * 1.65, 20, 14);
        const haloMat = new THREE.MeshBasicMaterial({
          color: 0xfda4af,
          transparent: true,
          opacity: 0.32,
          depthTest: false,
          depthWrite: false,
        });
        const halo = new THREE.Mesh(haloGeo, haloMat);
        halo.position.set(wx, wy, wz);
        halo.renderOrder = 104;
        root.add(halo);
      }
    } else if (assemblyHighlight.kind === 'mate') {
      const movingCenter = addPartOverlay(assemblyHighlight.partNames[0], 0xf59e0b, 0.22);
      const anchorCenter = addPartOverlay(assemblyHighlight.partNames[1], 0x4f8ef7, 0.22);

      if (movingCenter && anchorCenter) {
        const lineGeo = new THREE.BufferGeometry().setFromPoints([movingCenter, anchorCenter]);
        const dist = movingCenter.distanceTo(anchorCenter);
        const dashSize = Math.max(1.0, Math.min(4.0, dist * 0.06));
        const lineMat = new THREE.LineDashedMaterial({
          color: 0xfbbf24,
          dashSize,
          gapSize: dashSize * 0.65,
          transparent: true,
          opacity: 0.95,
          depthTest: false,
          depthWrite: false,
        });
        const dashedLine = new THREE.Line(lineGeo, lineMat);
        dashedLine.computeLineDistances();
        dashedLine.renderOrder = 104;
        root.add(dashedLine);

        const dotRadius = Math.max(0.9, witnessRadius * 0.55);
        const addEndDot = (pos: THREE.Vector3, col: number) => {
          const geo = new THREE.SphereGeometry(dotRadius, 16, 12);
          const mat = new THREE.MeshBasicMaterial({
            color: col,
            transparent: true,
            opacity: 0.95,
            depthTest: false,
            depthWrite: false,
          });
          const dot = new THREE.Mesh(geo, mat);
          dot.position.copy(pos);
          dot.renderOrder = 105;
          root.add(dot);
        };
        addEndDot(movingCenter, 0xf59e0b);
        addEndDot(anchorCenter, 0x4f8ef7);
      }
    } else if (assemblyHighlight.kind === 'clearance') {
      for (const name of assemblyHighlight.partNames) {
        addPartOverlay(name, 0x22d3ee, 0.2);
      }
      if (assemblyHighlight.witnessPoint && assemblyHighlight.witnessPointB) {
        const ptA = new THREE.Vector3(...assemblyHighlight.witnessPoint);
        const ptB = new THREE.Vector3(...assemblyHighlight.witnessPointB);
        const lineGeo = new THREE.BufferGeometry().setFromPoints([ptA, ptB]);
        const lineMat = new THREE.LineBasicMaterial({
          color: 0x22d3ee,
          transparent: true,
          opacity: 0.96,
          depthTest: false,
          depthWrite: false,
        });
        const line = new THREE.Line(lineGeo, lineMat);
        line.renderOrder = 104;
        root.add(line);

        const dotRadius = Math.max(0.9, witnessRadius * 0.55);
        for (const pt of [ptA, ptB]) {
          const geo = new THREE.SphereGeometry(dotRadius, 16, 12);
          const mat = new THREE.MeshBasicMaterial({
            color: 0x67e8f9,
            transparent: true,
            opacity: 0.96,
            depthTest: false,
            depthWrite: false,
          });
          const dot = new THREE.Mesh(geo, mat);
          dot.position.copy(pt);
          dot.renderOrder = 105;
          root.add(dot);
        }
      } else if (assemblyHighlight.witnessPoint) {
        const geo = new THREE.SphereGeometry(witnessRadius * 0.8, 18, 14);
        const mat = new THREE.MeshBasicMaterial({
          color: 0x22d3ee,
          transparent: true,
          opacity: 0.95,
          depthTest: false,
          depthWrite: false,
        });
        const dot = new THREE.Mesh(geo, mat);
        dot.position.set(...assemblyHighlight.witnessPoint);
        dot.renderOrder = 105;
        root.add(dot);
      }
    }

    invalidateRef.current(false);
  }, [
    assemblyHighlight,
    parts,
    hiddenPartNames,
    explodeOffsets,
    motionTransforms,
    sectionEnabled,
    sketchPlane,
    getActiveClippingPlanes,
  ]);

  // Handle external cameraCommand prop
  useEffect(() => {
    if (!cameraCommand) return;
    if (lastCmdSeqRef.current === cameraCommand.seq) return;
    lastCmdSeqRef.current = cameraCommand.seq;
    transitionToPreset(cameraCommand.preset, true);
  }, [cameraCommand, transitionToPreset]);

  // Handle external displayModeCommand prop
  useEffect(() => {
    if (!displayModeCommand) return;
    if (lastDisplayCmdSeqRef.current === displayModeCommand.seq) return;
    lastDisplayCmdSeqRef.current = displayModeCommand.seq;
    setDisplayMode(displayModeCommand.mode);
  }, [displayModeCommand]);

  // Handle external projectionCommand prop
  useEffect(() => {
    if (!projectionCommand) return;
    if (lastProjCmdSeqRef.current === projectionCommand.seq) return;
    lastProjCmdSeqRef.current = projectionCommand.seq;
    setProjectionMode(projectionCommand.mode);
  }, [projectionCommand]);

  // Handle external focusPartCommand prop (smoothly frames camera onto that specific part's bbox)
  useEffect(() => {
    if (!focusPartCommand) return;
    if (lastFocusCmdSeqRef.current === focusPartCommand.seq) return;
    lastFocusCmdSeqRef.current = focusPartCommand.seq;

    const part = partsRef.current.find((p) => p.name === focusPartCommand.partName);
    if (!part) return;
    const partBbox = computePartsBoundingBox([part]);
    if (!partBbox || partBbox.isEmpty()) return;

    const activePlane = sketchPlaneRef.current;
    const persp = perspCameraRef.current;
    if (activePlane && persp) {
      const { width, height } = viewportSizeRef.current;
      const aspect = width / Math.max(1, height);
      const pose = computeCameraPoseForSketchPlane(activePlane, partBbox, persp.fov, aspect);
      startCameraTransition(pose.position, pose.target, pose.up, true, 340);
      return;
    }

    const activeCam = activeCameraRef.current;
    const controls = controlsRef.current;
    let dir: [number, number, number] = [1, -1.15, 0.85];
    if (activeCam && controls) {
      const v = activeCam.position.clone().sub(controls.target);
      if (v.lengthSq() > 1e-6) {
        v.normalize();
        dir = [v.x, v.y, v.z];
      }
    }
    transitionToDirection(dir, partBbox, true);
  }, [focusPartCommand, startCameraTransition, transitionToDirection]);

  const handleToggleProjection = useCallback(() => {
    setProjectionMode((prev) =>
      prev === 'perspective' ? 'orthographic' : 'perspective'
    );
  }, []);

  const handleViewCubeDirection = useCallback(
    (direction: [number, number, number]) => {
      if (sketchPlaneRef.current !== null) return;
      transitionToDirection(direction, bboxRef.current, true);
    },
    [transitionToDirection]
  );

  const handleViewCubeHome = useCallback(() => {
    if (sketchPlaneRef.current !== null) {
      transitionToPreset('fit', true);
      return;
    }
    transitionToPreset('iso', true);
  }, [transitionToPreset]);

  // Determine which entity readout to display in the bottom-left HUD pill
  const readoutState = useMemo(() => {
    if (hoveredTarget && !isEntityInSelection(hoveredTarget, selection)) {
      return { target: hoveredTarget, status: 'hover' as const };
    }
    if (selection) {
      return { target: selection, status: 'selected' as const };
    }
    return null;
  }, [hoveredTarget, selection]);

  const handleToggleSection = useCallback(() => {
    setSectionEnabled((prev) => {
      const next = !prev;
      if (next) {
        const range = computeSectionRangeForAxis(bboxRef.current, sectionAxisRef.current);
        setSectionRange({ min: range.min, max: range.max });
        setSectionPos(range.mid);
      }
      return next;
    });
  }, []);

  const handleSelectSectionAxis = useCallback((nextAxis: SectionAxis) => {
    setSectionAxis(nextAxis);
    const range = computeSectionRangeForAxis(bboxRef.current, nextAxis);
    setSectionRange({ min: range.min, max: range.max });
    setSectionPos(range.mid);
  }, []);

  const handleCaptureSnapshot = useCallback(() => {
    const renderer = rendererRef.current;
    const scene = sceneRef.current;
    const camera = activeCameraRef.current;
    if (!renderer || !scene || !camera) return;

    const prevClearColor = new THREE.Color();
    renderer.getClearColor(prevClearColor);
    const prevClearAlpha = renderer.getClearAlpha();

    // Render synchronously onto rich studio slate backdrop for crisp PNG export
    renderer.setClearColor(0x111724, 1);
    renderer.render(scene, camera);
    const dataUrl = renderer.domElement.toDataURL('image/png');

    // Immediately restore transparent canvas backdrop for live viewport gradient
    renderer.setClearColor(prevClearColor, prevClearAlpha);
    renderer.render(scene, camera);

    const filename = 'forma-studio-snapshot.png';
    const link = document.createElement('a');
    link.href = dataUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    onSnapshotCaptured?.(filename);
  }, [onSnapshotCaptured]);

  const accentColor = readoutState?.status === 'selected' ? '#f59e0b' : '#38bdf8';

  const measurePointA = measurePoints[0];
  const measurePointB = measurePoints[1];

  // Keep Smart Measure 2.0 entity targets synced whenever measurePoints are cleared externally
  useEffect(() => {
    if (!measurePointA && !measurePointB) {
      setMeasureEntities((prev) => (prev[0] || prev[1] ? [null, null] : prev));
    }
  }, [measurePointA, measurePointB]);

  const smartMeasureA = useMemo<SingleEntityMeasurement | null>(() => {
    const target = measureEntities[0];
    if (!target) return null;
    const part = resolvePartForSelection(parts, target);
    return inspectSingleEntity(target, part);
  }, [measureEntities, parts]);

  const smartMeasureB = useMemo<SingleEntityMeasurement | null>(() => {
    const target = measureEntities[1];
    if (!target) return null;
    const part = resolvePartForSelection(parts, target);
    return inspectSingleEntity(target, part);
  }, [measureEntities, parts]);

  const smartMeasurePair = useMemo<PairEntityMeasurement | null>(() => {
    if (!measureEntities[0] || !measureEntities[1]) return null;
    return measureEntityPair(measureEntities[0], measureEntities[1], parts);
  }, [measureEntities, parts]);

  const smartHoverEntity = useMemo<SingleEntityMeasurement | null>(() => {
    if (!measureActive || !hoveredTarget || measurePointB) return null;
    const part = resolvePartForSelection(parts, hoveredTarget);
    return inspectSingleEntity(hoveredTarget, part);
  }, [measureActive, hoveredTarget, measurePointB, parts]);

  useEffect(() => {
    const visual = measureVisualRef.current;
    if (!visual) return;
    if (!measurePointA) {
      visual.clear();
    } else if (measurePointB) {
      visual.setPoints(measurePointA, measurePointB);
    } else {
      visual.setPoints(measurePointA, null);
    }

    // Highlight fitted Ø ring when inspecting a cylinder or circular edge
    const circleEntity =
      (smartMeasureB?.radiusMm && smartMeasureB?.axis ? smartMeasureB : null) ??
      (smartMeasureA?.radiusMm && smartMeasureA?.axis ? smartMeasureA : null);
    if (circleEntity && circleEntity.radiusMm && circleEntity.axis) {
      visual.setCircularHighlight(
        circleEntity.center,
        circleEntity.axis,
        circleEntity.radiusMm
      );
    } else {
      visual.clearCircularHighlight();
    }
    invalidateRef.current(false);
  }, [measurePointA, measurePointB, smartMeasureA, smartMeasureB]);

  const measureReadout = useMemo(() => {
    if (measurePointA && measurePointB) {
      return computeMeasurement(measurePointA, measurePointB);
    }
    return null;
  }, [measurePointA, measurePointB]);

  // Apply 60fps rigid-body kinematic transforms & GPU explodeOffsets directly to Three.js part groups
  // (zero CPU mesh copies, zero OCCT rebuilds!)
  useEffect(() => {
    const records = partRecordsRef.current;
    if (!records.length) return;

    applyPartGroupTransforms();

    // Keep static shadow frustum fitted when exploded outward
    if (keyLightRef.current) {
      if (explodeOffsets && explodeOffsets.size > 0) {
        const expBox = new THREE.Box3();
        const tmpMin = new THREE.Vector3();
        const tmpMax = new THREE.Vector3();
        for (const rec of records) {
          const b = rec.part.bbox;
          if (!b) continue;
          const ox = rec.group.position.x;
          const oy = rec.group.position.y;
          const oz = rec.group.position.z;
          tmpMin.set(b.min[0] + ox, b.min[1] + oy, b.min[2] + oz);
          tmpMax.set(b.max[0] + ox, b.max[1] + oy, b.max[2] + oz);
          expBox.expandByPoint(tmpMin);
          expBox.expandByPoint(tmpMax);
        }
        updateShadowBounds(keyLightRef.current, expBox.isEmpty() ? bboxRef.current : expBox);
      } else {
        updateShadowBounds(keyLightRef.current, bboxRef.current);
      }
    }

    // Re-align active selection/hover overlays with moved/exploded part groups
    if (selectionRef.current) {
      rebuildHighlightGroup(selectionRootRef.current, selectionRef.current, 'selection');
    }
    if (hoveredTargetRef.current) {
      const effectiveHover = isEntityInSelection(hoveredTargetRef.current, selectionRef.current)
        ? null
        : hoveredTargetRef.current;
      rebuildHighlightGroup(hoverRootRef.current, effectiveHover, 'hover');
    }

    invalidateRef.current(true);
  }, [motionTransforms, explodeOffsets, parts, applyPartGroupTransforms, rebuildHighlightGroup]);

  // Apply or clear real-time FEA per-vertex structural stress heatmap colors (zero geometry rebuild!)
  useEffect(() => {
    const records = partRecordsRef.current;
    if (!records.length) return;

    for (const rec of records) {
      const colors = stressVertexColors?.[rec.part.name];
      if (colors && colors.length === rec.part.positions.length) {
        rec.mesh.geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
        rec.mesh.material.vertexColors = true;
        rec.mesh.material.color.setHex(0xffffff);
        rec.mesh.material.roughness = 0.44;
        rec.mesh.material.metalness = 0.06;
        rec.mesh.material.clearcoat = 0.05;
        rec.mesh.material.needsUpdate = true;
      } else {
        if (rec.mesh.geometry.getAttribute('color')) {
          rec.mesh.geometry.deleteAttribute('color');
        }
        const spec = resolveMaterialSpec(rec.part.material);
        rec.mesh.material.vertexColors = false;
        rec.mesh.material.color.set(rec.part.color || spec?.pbr.colorHex || '#5b8def');
        if (displayModeRef.current === 'wireframe') {
          rec.mesh.material.roughness = 0.45;
          rec.mesh.material.metalness = 0.1;
          rec.mesh.material.clearcoat = 0;
          rec.mesh.material.clearcoatRoughness = 1;
          rec.mesh.material.envMapIntensity = 0.4;
        } else if (displayModeRef.current === 'xray') {
          rec.mesh.material.roughness = 0.28;
          rec.mesh.material.metalness = 0.12;
          rec.mesh.material.clearcoat = spec ? spec.pbr.clearcoat * 0.4 : 0.08;
          rec.mesh.material.clearcoatRoughness = 0.25;
          rec.mesh.material.envMapIntensity = 0.75;
        } else {
          rec.mesh.material.roughness = spec ? spec.pbr.roughness : 0.38;
          rec.mesh.material.metalness = spec ? spec.pbr.metalness : 0.15;
          rec.mesh.material.clearcoat = spec ? spec.pbr.clearcoat : 0.08;
          rec.mesh.material.clearcoatRoughness = spec ? spec.pbr.clearcoatRoughness : 0.35;
          rec.mesh.material.envMapIntensity = spec ? spec.pbr.envMapIntensity : 0.95;
        }
        rec.mesh.material.needsUpdate = true;
      }
    }
    invalidateRef.current(false);
  }, [stressVertexColors, parts]);

  // Apply real-time 3D finite-element structural deformation (zero OCCT rebuilds, zero per-frame allocations!)
  useEffect(() => {
    const records = partRecordsRef.current;
    if (!records.length) return;

    const scale = Number.isFinite(deformationScale) ? deformationScale : 0;
    const clippingPlanes = getActiveClippingPlanes();
    let anyDeformedOrRestored = false;

    for (const rec of records) {
      const basePos = rec.part.positions;
      if (basePos.length === 0) continue;

      let posAttr = rec.mesh.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
      if (!posAttr) continue;

      const disp = vertexDisplacementsMm?.[rec.part.name];
      if (disp && disp.length === basePos.length && scale > 1e-4) {
        anyDeformedOrRestored = true;
        // Detach position & normal buffers once so rec.part.positions / rec.part.normals remain pristine undeformed
        if (posAttr.array === basePos) {
          posAttr = new THREE.BufferAttribute(new Float32Array(basePos), 3);
          rec.mesh.geometry.setAttribute('position', posAttr);
        }

        let normalAttr = rec.mesh.geometry.getAttribute('normal') as
          | THREE.BufferAttribute
          | undefined;
        if (!normalAttr || normalAttr.array === rec.part.normals) {
          const clonedNormals =
            rec.part.normals.length === basePos.length
              ? new Float32Array(rec.part.normals)
              : new Float32Array(basePos.length);
          normalAttr = new THREE.BufferAttribute(clonedNormals, 3);
          rec.mesh.geometry.setAttribute('normal', normalAttr);
        }

        const arr = posAttr.array as Float32Array;
        for (let i = 0, len = basePos.length; i < len; i++) {
          arr[i] = basePos[i] + disp[i] * scale;
        }
        posAttr.needsUpdate = true;
        rec.mesh.geometry.computeVertexNormals();
        rec.mesh.geometry.computeBoundingSphere();
        rec.mesh.userData.isDeformed = true;

        // Swap to pooled faint reference edge material (never mutate shared pooled material!)
        if (rec.edges) {
          const deformedMat = createPartEdgeMaterial('deformed', clippingPlanes);
          if (rec.edges.material !== deformedMat) {
            if (!rec.edges.material.userData?.pooled) {
              rec.edges.material.dispose();
            }
            rec.edges.material = deformedMat;
          }
        }
      } else if (rec.mesh.userData.isDeformed) {
        anyDeformedOrRestored = true;
        const arr = posAttr.array as Float32Array;
        if (arr !== basePos && arr.length === basePos.length) {
          arr.set(basePos);
        }
        posAttr.needsUpdate = true;

        const normalAttr = rec.mesh.geometry.getAttribute('normal') as
          | THREE.BufferAttribute
          | undefined;
        if (
          normalAttr &&
          rec.part.normals.length === basePos.length &&
          normalAttr.array.length === rec.part.normals.length
        ) {
          if (normalAttr.array !== rec.part.normals) {
            (normalAttr.array as Float32Array).set(rec.part.normals);
          }
          normalAttr.needsUpdate = true;
        } else {
          rec.mesh.geometry.computeVertexNormals();
        }
        rec.mesh.geometry.computeBoundingSphere();
        rec.mesh.userData.isDeformed = false;

        if (rec.edges) {
          const restoredMat = createPartEdgeMaterial(displayMode, clippingPlanes);
          if (rec.edges.material !== restoredMat) {
            if (!rec.edges.material.userData?.pooled) {
              rec.edges.material.dispose();
            }
            rec.edges.material = restoredMat;
          }
        }
      }
    }

    if (anyDeformedOrRestored) {
      invalidateRef.current(true);
    }
  }, [vertexDisplacementsMm, deformationScale, parts, displayMode, getActiveClippingPlanes]);

  // Sync live 3D FEA hexahedral mesh wireframe overlay
  useEffect(() => {
    const femVisuals = femVisualsRef.current;
    if (!femVisuals) return;
    femVisuals.updateFeaMesh(feaMeshEdges, showFeaMesh);
    invalidateRef.current(false);
  }, [feaMeshEdges, showFeaMesh]);

  // Sync 3D FEA load arrows & fixed constraint anchor pins
  useEffect(() => {
    const femVisuals = femVisualsRef.current;
    if (!femVisuals) return;
    femVisuals.updateLoadsAndFixtures(parts, feaVisualSpec);
    invalidateRef.current(false);
  }, [feaVisualSpec, parts]);

  return (
    <div
      ref={containerRef}
      style={{
        position: 'relative',
        width: '100%',
        height: '100%',
        overflow: 'hidden',
        userSelect: 'none',
        background:
          'radial-gradient(ellipse at 50% 35%, #161d2b 0%, #11151d 52%, #0b0e14 100%)',
        fontFamily:
          'Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, sans-serif',
      }}
    >
      {/* WebGL Canvas Host */}
      <div
        ref={canvasHostRef}
        style={{
          position: 'absolute',
          inset: 0,
          cursor:
            isGizmoDragging || isHoleDragging
              ? 'grabbing'
              : isHoleHandleHovered
                ? 'grab'
                : holePickingRefEdge || sketchPlane || measureActive
                  ? 'crosshair'
                  : isGizmoHovered || isPointerHoveringEntity
                    ? 'pointer'
                    : 'grab',
        }}
      />

      {/* Top-Center Floating Interactive Hole Placement HUD Pill */}
      {holePreview?.active && !gizmoHud?.dragging && !sketchPlane && (
        <div
          style={{
            position: 'absolute',
            top: 14,
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 18,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 4,
            padding: '7px 14px',
            borderRadius: 12,
            background: 'rgba(11, 15, 24, 0.93)',
            backdropFilter: 'blur(14px)',
            border: holePickingRefEdge
              ? '1px solid rgba(56, 189, 248, 0.65)'
              : '1px solid rgba(244, 63, 94, 0.55)',
            boxShadow: holePickingRefEdge
              ? '0 12px 30px rgba(0, 0, 0, 0.5), 0 0 18px rgba(56, 189, 248, 0.22)'
              : '0 12px 30px rgba(0, 0, 0, 0.5), 0 0 18px rgba(244, 63, 94, 0.22)',
            color: '#f8fafc',
            fontSize: 11.5,
            pointerEvents: 'none',
            maxWidth: 'calc(100% - 32px)',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexWrap: 'wrap',
              gap: 8,
            }}
          >
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, monospace',
                fontWeight: 700,
                fontSize: 12,
                color: '#fda4af',
                letterSpacing: '0.02em',
              }}
            >
              <span
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: '50%',
                  background: '#f43f5e',
                  boxShadow: '0 0 10px #f43f5e',
                }}
              />
              HOLE Ø{round2(holePreview.diameterMm)}mm
            </span>

            <span
              style={{
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, monospace',
                fontSize: 11.5,
                color: '#e2e8f0',
                fontWeight: 600,
              }}
            >
              U {formatNum(holePreview.offsetU, 1)} · V {formatNum(holePreview.offsetV, 1)} mm
            </span>

            <span
              style={{
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, monospace',
                fontSize: 11,
                color: '#94a3b8',
              }}
            >
              X {formatNum(holePreview.entryPoint[0], 1)} · Y{' '}
              {formatNum(holePreview.entryPoint[1], 1)} · Z{' '}
              {formatNum(holePreview.entryPoint[2], 1)}
            </span>

            {holePreview.snapKind !== 'none' && (
              <span
                style={{
                  padding: '2px 7px',
                  borderRadius: 999,
                  background:
                    holePreview.snapKind === 'grid'
                      ? 'rgba(148, 163, 184, 0.16)'
                      : 'rgba(34, 211, 238, 0.18)',
                  border:
                    holePreview.snapKind === 'grid'
                      ? '1px solid rgba(148, 163, 184, 0.3)'
                      : '1px solid rgba(34, 211, 238, 0.45)',
                  color: holePreview.snapKind === 'grid' ? '#cbd5e1' : '#67e8f9',
                  fontSize: 10.5,
                  fontWeight: 700,
                }}
              >
                {holePreview.snapLabel ??
                  (holePreview.snapKind === 'concentric'
                    ? 'Concentric'
                    : holePreview.snapKind === 'face-center'
                      ? 'Face Center'
                      : holePreview.snapKind === 'midpoint'
                        ? 'Midpoint'
                        : 'Grid')}
              </span>
            )}

            {holePreview.refEdges &&
              holePreview.refEdges.length > 0 &&
              holePreview.refEdges.map((re, idx) => (
                <span
                  key={`hole-ref-${re.edgeIndex}-${idx}`}
                  style={{
                    padding: '2px 7px',
                    borderRadius: 999,
                    background: 'rgba(56, 189, 248, 0.18)',
                    border: '1px solid rgba(56, 189, 248, 0.45)',
                    color: '#7dd3fc',
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, monospace',
                    fontSize: 10.5,
                    fontWeight: 700,
                  }}
                >
                  d{idx + 1} {formatNum(re.distanceMm, 1)}mm
                </span>
              ))}
          </div>

          <div
            style={{
              fontSize: 10.5,
              fontWeight: 500,
              color: holePickingRefEdge ? '#7dd3fc' : '#94a3b8',
            }}
          >
            {holePickingRefEdge
              ? 'Click an edge on this face to add distance ref'
              : 'Drag center or click face · Shift = 0.1mm'}
          </div>
        </div>
      )}

      {/* Top-Center Live 3D Gizmo Delta Readout Pill */}
      {gizmoHud && gizmoHud.dragging && (
        <div
          style={{
            position: 'absolute',
            top: 14,
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 18,
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '7px 14px',
            borderRadius: 999,
            background: 'rgba(11, 15, 24, 0.92)',
            backdropFilter: 'blur(14px)',
            border: `1px solid ${gizmoHud.accentColor}`,
            boxShadow: `0 12px 30px rgba(0, 0, 0, 0.5), 0 0 18px ${gizmoHud.accentColor}33`,
            color: '#f8fafc',
            fontSize: 12.5,
            fontWeight: 600,
            pointerEvents: 'none',
            whiteSpace: 'nowrap',
          }}
        >
          <span
            style={{
              width: 8,
              height: 8,
              borderRadius: '50%',
              background: gizmoHud.accentColor,
              boxShadow: `0 0 10px ${gizmoHud.accentColor}`,
            }}
          />
          <span
            style={{
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, monospace',
              fontSize: 13,
              fontWeight: 700,
              letterSpacing: '0.01em',
              color: '#ffffff',
            }}
          >
            {gizmoHud.label}
          </span>
          <span
            style={{
              padding: '2px 7px',
              borderRadius: 999,
              background: gizmoHud.fineSnap
                ? 'rgba(56, 189, 248, 0.2)'
                : 'rgba(148, 163, 184, 0.14)',
              color: gizmoHud.fineSnap ? '#7dd3fc' : '#94a3b8',
              fontSize: 10.5,
              fontWeight: 600,
            }}
          >
            {gizmoHud.mode === 'rotate'
              ? gizmoHud.fineSnap
                ? '1° fine'
                : '5° · Shift 1°'
              : gizmoHud.mode === 'fillet' || gizmoHud.mode === 'chamfer'
                ? gizmoHud.fineSnap
                  ? '0.05 mm fine'
                  : '0.2 mm · Shift 0.05'
                : gizmoHud.fineSnap
                  ? '0.1 mm fine'
                  : '0.5 mm · Shift 0.1'}
          </span>
          <span style={{ fontSize: 10.5, color: '#64748b', fontWeight: 500 }}>
            Esc cancel
          </span>
        </div>
      )}

      {/* Top-Center Live Smart Measure 2.0 HUD Card */}
      {(measureActive || measureReadout || measurePointA) &&
        !gizmoHud?.dragging &&
        !holePreview?.active && (
        <div
          style={{
            position: 'absolute',
            top: 48,
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 17,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 5,
            padding: '7px 13px',
            borderRadius: 12,
            background: 'rgba(11, 15, 24, 0.93)',
            backdropFilter: 'blur(14px)',
            border: '1px solid rgba(34, 211, 238, 0.48)',
            boxShadow: '0 12px 28px rgba(0, 0, 0, 0.48)',
            color: '#e0f2fe',
            fontSize: 12,
            maxWidth: 'calc(100% - 32px)',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 9,
              flexWrap: 'wrap',
              justifyContent: 'center',
            }}
          >
            <Ruler size={13} color="#22d3ee" />
            {measureReadout ? (
              <>
                <span
                  style={{
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, monospace',
                    fontWeight: 700,
                    color: '#67e8f9',
                  }}
                >
                  Dist {formatNum(measureReadout.distanceMm, 2)} mm
                </span>
                <span
                  style={{
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, monospace',
                    fontSize: 11,
                    color: '#94a3b8',
                  }}
                >
                  ΔX {formatNum(measureReadout.dx, 1)} · ΔY {formatNum(measureReadout.dy, 1)} · ΔZ{' '}
                  {formatNum(measureReadout.dz, 1)}
                </span>
              </>
            ) : measurePointA ? (
              <span style={{ color: '#bae6fd' }}>
                Point A ({formatNum(measurePointA[0], 1)}, {formatNum(measurePointA[1], 1)},{' '}
                {formatNum(measurePointA[2], 1)}) — pick second face or edge
              </span>
            ) : (
              <span style={{ color: '#bae6fd' }}>
                Smart Measure — click any face, cylinder, or edge
              </span>
            )}
            {onClearMeasure && (
              <button
                type="button"
                onClick={() => {
                  setMeasureEntities([null, null]);
                  onClearMeasure();
                }}
                title="Clear measurement"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: 18,
                  height: 18,
                  borderRadius: 999,
                  border: 'none',
                  background: 'rgba(148, 163, 184, 0.16)',
                  color: '#cbd5e1',
                  cursor: 'pointer',
                }}
              >
                <X size={11} />
              </button>
            )}
          </div>

          {/* Smart Entity & Pair Engineering Readout Badges */}
          {(smartMeasurePair || smartMeasureA || smartHoverEntity) && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                flexWrap: 'wrap',
                justifyContent: 'center',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, monospace',
                fontSize: 11,
              }}
            >
              {smartMeasurePair && (
                <>
                  {smartMeasurePair.relation === 'parallel-planes' && (
                    <span
                      style={{
                        padding: '2px 7px',
                        borderRadius: 999,
                        background: 'rgba(16, 185, 129, 0.18)',
                        border: '1px solid rgba(52, 211, 153, 0.45)',
                        color: '#6ee7b7',
                        fontWeight: 700,
                      }}
                    >
                      Parallel Gap {formatNum(smartMeasurePair.minDistanceMm, 2)} mm
                    </span>
                  )}
                  {smartMeasurePair.relation === 'angled-planes' &&
                    smartMeasurePair.angleDeg !== undefined && (
                      <span
                        style={{
                          padding: '2px 7px',
                          borderRadius: 999,
                          background: 'rgba(245, 158, 11, 0.18)',
                          border: '1px solid rgba(251, 191, 36, 0.45)',
                          color: '#fcd34d',
                          fontWeight: 700,
                        }}
                      >
                        Face Angle {formatNum(smartMeasurePair.angleDeg, 1)}° · C-C{' '}
                        {formatNum(smartMeasurePair.centerDistanceMm, 2)} mm
                      </span>
                    )}
                  {smartMeasurePair.relation === 'coaxial-cylinders' && (
                    <span
                      style={{
                        padding: '2px 7px',
                        borderRadius: 999,
                        background: 'rgba(34, 211, 238, 0.18)',
                        border: '1px solid rgba(34, 211, 238, 0.45)',
                        color: '#67e8f9',
                        fontWeight: 700,
                      }}
                    >
                      Coaxial · ΔR {formatNum(smartMeasurePair.radialClearanceMm ?? 0, 2)} mm · C-C{' '}
                      {formatNum(smartMeasurePair.centerDistanceMm, 2)} mm
                    </span>
                  )}
                  {smartMeasurePair.relation === 'parallel-cylinders' && (
                    <span
                      style={{
                        padding: '2px 7px',
                        borderRadius: 999,
                        background: 'rgba(56, 189, 248, 0.18)',
                        border: '1px solid rgba(56, 189, 248, 0.45)',
                        color: '#7dd3fc',
                        fontWeight: 700,
                      }}
                    >
                      Axis Pitch {formatNum(smartMeasurePair.axisSpacingMm ?? 0, 2)} mm · Gap{' '}
                      {formatNum(smartMeasurePair.radialClearanceMm ?? 0, 2)} mm
                    </span>
                  )}
                  {smartMeasurePair.relation === 'cylinder-to-plane' && (
                    <span
                      style={{
                        padding: '2px 7px',
                        borderRadius: 999,
                        background: 'rgba(56, 189, 248, 0.18)',
                        border: '1px solid rgba(56, 189, 248, 0.45)',
                        color: '#7dd3fc',
                        fontWeight: 700,
                      }}
                    >
                      {smartMeasurePair.headline}
                    </span>
                  )}
                  {smartMeasurePair.relation === 'point-to-point' &&
                    smartMeasurePair.minDistanceMm > 1e-4 &&
                    Math.abs(
                      smartMeasurePair.minDistanceMm - smartMeasurePair.euclideanDistanceMm
                    ) > 0.05 && (
                      <span
                        style={{
                          padding: '2px 7px',
                          borderRadius: 999,
                          background: 'rgba(56, 189, 248, 0.16)',
                          border: '1px solid rgba(56, 189, 248, 0.35)',
                          color: '#7dd3fc',
                          fontWeight: 600,
                        }}
                      >
                        Min Dist {formatNum(smartMeasurePair.minDistanceMm, 2)} mm
                      </span>
                    )}
                </>
              )}

              {/* Single-entity engineering chips (Ø / R / Edge Length / Area) */}
              {([smartMeasureA, smartMeasureB] as Array<SingleEntityMeasurement | null>)
                .filter((ent): ent is SingleEntityMeasurement => ent !== null)
                .map((ent, idx) => (
                  <span
                    key={`smart-ent-${idx}`}
                    style={{
                      padding: '2px 7px',
                      borderRadius: 999,
                      background: 'rgba(30, 41, 59, 0.88)',
                      border: '1px solid rgba(148, 163, 184, 0.25)',
                      color: '#e2e8f0',
                      fontWeight: 600,
                    }}
                  >
                    {ent.diameterMm !== undefined && ent.radiusMm !== undefined
                      ? `Ø ${formatNum(ent.diameterMm, 2)} mm · R ${formatNum(ent.radiusMm, 2)} mm`
                      : ent.lengthMm !== undefined
                        ? `Edge L ${formatNum(ent.lengthMm, 2)} mm`
                        : ent.areaMm2 !== undefined && ent.areaMm2 > 0
                          ? `${ent.label} · ${formatNum(ent.areaMm2, 1)} mm²`
                          : ent.label}
                  </span>
                ))}

              {/* Live hover preview while in Measure mode before picking Point B */}
              {!smartMeasurePair && smartHoverEntity && (
                <span
                  style={{
                    padding: '2px 7px',
                    borderRadius: 999,
                    background: 'rgba(56, 189, 248, 0.12)',
                    border: '1px dashed rgba(56, 189, 248, 0.4)',
                    color: '#7dd3fc',
                    fontWeight: 500,
                  }}
                >
                  Hover: {smartHoverEntity.summary}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {/* Top-Left Subtle Building Status Pill */}
      {isBuilding && (
        <div
          style={{
            position: 'absolute',
            top: 12,
            left: 12,
            zIndex: 10,
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '6px 11px',
            borderRadius: 999,
            background: 'rgba(13, 18, 28, 0.84)',
            backdropFilter: 'blur(12px)',
            border: '1px solid rgba(56, 189, 248, 0.32)',
            color: '#e0f2fe',
            fontSize: 12,
            fontWeight: 500,
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.35)',
            pointerEvents: 'none',
          }}
        >
          <Loader2
            size={13}
            color="#38bdf8"
            style={{ animation: 'forma-spin 0.9s linear infinite' }}
          />
          <span>Building B-Rep…</span>
          <style>{`@keyframes forma-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }`}</style>
        </div>
      )}

      {/* Subtle Empty State Watermark */}
      {parts.length === 0 && !isBuilding && !sketchPlane && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 8,
            pointerEvents: 'none',
            color: 'rgba(148, 163, 184, 0.45)',
          }}
        >
          <Box size={28} strokeWidth={1.5} />
          <div style={{ fontSize: 13, fontWeight: 500, letterSpacing: '0.01em' }}>
            No 3D solids rendered yet
          </div>
          <div style={{ fontSize: 11, color: 'rgba(148, 163, 184, 0.34)' }}>
            Write a Forma script to generate live B-Rep geometry
          </div>
        </div>
      )}

      {/* Top-Right Floating Camera & Display HUD (Hidden during Sketch Mode to keep top bar uncluttered) */}
      {!sketchPlane && (
      <div
        style={{
          position: 'absolute',
          top: 10,
          right: 10,
          zIndex: 12,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'flex-end',
          gap: 8,
          maxWidth: 'calc(100% - 20px)',
        }}
      >
        <div
          style={{
            display: 'flex',
            flexWrap: 'nowrap',
            alignItems: 'center',
            justifyContent: 'flex-end',
            gap: 2,
            padding: '3px 4px',
            borderRadius: 9,
            background: 'rgba(13, 18, 28, 0.84)',
            backdropFilter: 'blur(14px)',
            border: '1px solid rgba(148, 163, 184, 0.16)',
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.4)',
          }}
        >
          {/* Camera View Preset Buttons */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            {CAMERA_PRESET_BUTTONS.map((btn) => (
              <button
                key={btn.id}
                type="button"
                title={btn.title}
                onClick={() => transitionToPreset(btn.id, true)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 3,
                  height: 24,
                  padding: '0 6px',
                  borderRadius: 5,
                  border: 'none',
                  background: 'transparent',
                  color: '#cbd5e1',
                  fontSize: 11,
                  fontWeight: 500,
                  cursor: 'pointer',
                  transition: 'background 120ms ease, color 120ms ease',
                  whiteSpace: 'nowrap',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = 'rgba(148, 163, 184, 0.14)';
                  e.currentTarget.style.color = '#f8fafc';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = 'transparent';
                  e.currentTarget.style.color = '#cbd5e1';
                }}
              >
                {btn.id === 'fit' && <Maximize2 size={10} />}
                {btn.label}
              </button>
            ))}

            {/* Compact Perspective / Orthographic Projection Toggle (O) */}
            <button
              type="button"
              title="Toggle Perspective / Orthographic camera projection (O)"
              aria-pressed={projectionMode === 'orthographic'}
              onClick={handleToggleProjection}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 3,
                height: 24,
                padding: '0 6px',
                borderRadius: 5,
                border:
                  projectionMode === 'orthographic'
                    ? '1px solid rgba(56, 189, 248, 0.45)'
                    : '1px solid transparent',
                background:
                  projectionMode === 'orthographic'
                    ? 'rgba(56, 189, 248, 0.18)'
                    : 'transparent',
                color: projectionMode === 'orthographic' ? '#7dd3fc' : '#cbd5e1',
                fontSize: 11,
                fontWeight: projectionMode === 'orthographic' ? 600 : 500,
                cursor: 'pointer',
                transition: 'background 120ms ease, color 120ms ease',
                whiteSpace: 'nowrap',
              }}
              onMouseEnter={(e) => {
                if (projectionMode !== 'orthographic') {
                  e.currentTarget.style.background = 'rgba(148, 163, 184, 0.14)';
                  e.currentTarget.style.color = '#f8fafc';
                }
              }}
              onMouseLeave={(e) => {
                if (projectionMode !== 'orthographic') {
                  e.currentTarget.style.background = 'transparent';
                  e.currentTarget.style.color = '#cbd5e1';
                }
              }}
            >
              {projectionMode === 'orthographic' ? 'Ortho' : 'Persp'}
            </button>
          </div>

          {/* Divider */}
          <div
            style={{
              width: 1,
              height: 14,
              background: 'rgba(148, 163, 184, 0.2)',
              margin: '0 2px',
            }}
          />

          {/* Display Mode Switcher */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            {DISPLAY_MODE_BUTTONS.map((m) => {
              const active = displayMode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  title={m.title}
                  onClick={() => setDisplayMode(m.id)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 3,
                    height: 24,
                    padding: '0 6px',
                    borderRadius: 5,
                    border: active
                      ? '1px solid rgba(56, 189, 248, 0.35)'
                      : '1px solid transparent',
                    background: active ? 'rgba(56, 189, 248, 0.16)' : 'transparent',
                    color: active ? '#7dd3fc' : '#94a3b8',
                    fontSize: 11,
                    fontWeight: active ? 600 : 500,
                    cursor: 'pointer',
                    transition: 'background 120ms ease, color 120ms ease',
                    whiteSpace: 'nowrap',
                  }}
                  onMouseEnter={(e) => {
                    if (!active) {
                      e.currentTarget.style.background = 'rgba(148, 163, 184, 0.12)';
                      e.currentTarget.style.color = '#e2e8f0';
                    }
                  }}
                  onMouseLeave={(e) => {
                    if (!active) {
                      e.currentTarget.style.background = 'transparent';
                      e.currentTarget.style.color = '#94a3b8';
                    }
                  }}
                >
                  {m.id === 'shaded-edges' && <Box size={10} />}
                  {m.id === 'shaded' && <Sparkles size={10} />}
                  {m.id === 'wireframe' && <Grid3X3 size={10} />}
                  {m.id === 'xray' && <Eye size={10} />}
                  <span>{m.shortLabel}</span>
                </button>
              );
            })}
          </div>

          {/* Divider */}
          <div
            style={{
              width: 1,
              height: 14,
              background: 'rgba(148, 163, 184, 0.2)',
              margin: '0 2px',
            }}
          />

          {/* Measure Tool Toggle */}
          {onToggleMeasure && (
            <button
              type="button"
              title="3D Tape Measure (M) — click any two points on faces or edges"
              onClick={onToggleMeasure}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                height: 24,
                padding: '0 7px',
                borderRadius: 5,
                border: measureActive
                  ? '1px solid rgba(34, 211, 238, 0.5)'
                  : '1px solid transparent',
                background: measureActive ? 'rgba(34, 211, 238, 0.2)' : 'transparent',
                color: measureActive ? '#67e8f9' : '#cbd5e1',
                fontSize: 11,
                fontWeight: measureActive ? 600 : 500,
                cursor: 'pointer',
                transition: 'background 120ms ease, color 120ms ease',
                whiteSpace: 'nowrap',
              }}
            >
              <Ruler size={11} />
              <span>Measure</span>
            </button>
          )}

          {/* Section Cut Toggle */}
          <button
            type="button"
            title="Toggle 3-Axis Section Cut Plane (X / Y / Z)"
            onClick={handleToggleSection}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              height: 24,
              padding: '0 7px',
              borderRadius: 5,
              border: sectionEnabled
                ? '1px solid rgba(56, 189, 248, 0.45)'
                : '1px solid transparent',
              background: sectionEnabled ? 'rgba(56, 189, 248, 0.2)' : 'transparent',
              color: sectionEnabled ? '#7dd3fc' : '#cbd5e1',
              fontSize: 11,
              fontWeight: sectionEnabled ? 600 : 500,
              cursor: 'pointer',
              transition: 'background 120ms ease, color 120ms ease',
              whiteSpace: 'nowrap',
            }}
          >
            <Scissors size={11} />
            <span>Section</span>
          </button>

          {/* 1-Click HD Studio PNG Snapshot */}
          <button
            type="button"
            title="Save HD Studio PNG Snapshot"
            aria-label="Save HD Studio PNG Snapshot"
            onClick={handleCaptureSnapshot}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 26,
              height: 24,
              padding: 0,
              borderRadius: 5,
              border: '1px solid transparent',
              background: 'transparent',
              color: '#cbd5e1',
              cursor: 'pointer',
              transition: 'background 120ms ease, color 120ms ease',
              flexShrink: 0,
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = 'rgba(148, 163, 184, 0.14)';
              e.currentTarget.style.color = '#f8fafc';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = 'transparent';
              e.currentTarget.style.color = '#cbd5e1';
            }}
          >
            <Camera size={12} />
          </button>
        </div>

        {/* Compact 3-Axis Section Cut Bar (X / Y / Z + Flip + Slider) */}
        {sectionEnabled && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '6px 10px',
              borderRadius: 9,
              background: 'rgba(13, 18, 28, 0.88)',
              backdropFilter: 'blur(14px)',
              border: '1px solid rgba(56, 189, 248, 0.3)',
              boxShadow: '0 10px 24px rgba(0, 0, 0, 0.4)',
              color: '#e2e8f0',
              fontSize: 11.5,
              whiteSpace: 'nowrap',
            }}
          >
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                color: '#7dd3fc',
                fontWeight: 600,
                letterSpacing: '0.02em',
              }}
            >
              <Layers size={12} />
            </span>
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 2,
                padding: 2,
                borderRadius: 6,
                background: 'rgba(30, 41, 59, 0.72)',
                border: '1px solid rgba(148, 163, 184, 0.16)',
              }}
            >
              {SECTION_AXES.map((ax) => {
                const active = sectionAxis === ax;
                return (
                  <button
                    key={ax}
                    type="button"
                    title={`Slice along ${ax} axis`}
                    onClick={() => handleSelectSectionAxis(ax)}
                    style={{
                      height: 20,
                      minWidth: 22,
                      padding: '0 6px',
                      borderRadius: 4,
                      border: active
                        ? '1px solid rgba(56, 189, 248, 0.5)'
                        : '1px solid transparent',
                      background: active ? 'rgba(56, 189, 248, 0.24)' : 'transparent',
                      color: active ? '#7dd3fc' : '#94a3b8',
                      fontSize: 10.5,
                      fontWeight: 700,
                      cursor: 'pointer',
                      transition: 'background 100ms ease, color 100ms ease',
                    }}
                  >
                    {ax}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              title="Flip kept half-space of section cut"
              onClick={() => setSectionFlip((prev) => !prev)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 3,
                height: 22,
                padding: '0 7px',
                borderRadius: 5,
                border: sectionFlip
                  ? '1px solid rgba(251, 191, 36, 0.5)'
                  : '1px solid rgba(148, 163, 184, 0.2)',
                background: sectionFlip
                  ? 'rgba(251, 191, 36, 0.18)'
                  : 'rgba(30, 41, 59, 0.65)',
                color: sectionFlip ? '#fcd34d' : '#cbd5e1',
                fontSize: 10.5,
                fontWeight: 600,
                cursor: 'pointer',
                transition: 'background 100ms ease, color 100ms ease',
              }}
            >
              <ArrowLeftRight size={10} />
              <span>Flip</span>
            </button>
            <input
              type="range"
              min={sectionRange.min}
              max={sectionRange.max}
              step={0.1}
              value={sectionPos}
              onChange={(e) => setSectionPos(parseFloat(e.target.value))}
              style={{
                width: 140,
                accentColor: '#38bdf8',
                cursor: 'ew-resize',
              }}
            />
            <span
              style={{
                minWidth: 64,
                textAlign: 'right',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, monospace',
                fontSize: 11.5,
                color: '#f8fafc',
              }}
            >
              {sectionAxis} {formatNum(sectionPos, 1)} mm
            </span>
          </div>
        )}
      </div>
      )}

      {/* Slim Top-Left Floating Hover / Selection Readout Chip (Never collides with bottom Action Pill!) */}
      {readoutState && !sketchPlane && !isBuilding && (
        <div
          style={{
            position: 'absolute',
            top: 46,
            left: 12,
            zIndex: 12,
            display: 'inline-flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 6,
            maxWidth: 'calc(100% - 24px)',
            padding: '4px 9px',
            borderRadius: 8,
            background: 'rgba(11, 15, 24, 0.84)',
            backdropFilter: 'blur(12px)',
            border: `1px solid ${
              readoutState.status === 'selected'
                ? 'rgba(245, 158, 11, 0.36)'
                : 'rgba(56, 189, 248, 0.32)'
            }`,
            boxShadow: '0 6px 18px rgba(0, 0, 0, 0.38)',
            color: '#e2e8f0',
            fontSize: 11,
            pointerEvents: 'none',
          }}
        >
          {/* Entity Kind Pill */}
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '2px 7px',
              borderRadius: 999,
              background:
                readoutState.status === 'selected'
                  ? 'rgba(245, 158, 11, 0.16)'
                  : 'rgba(56, 189, 248, 0.16)',
              color: accentColor,
              fontSize: 10.5,
              fontWeight: 700,
              letterSpacing: '0.06em',
              textTransform: 'uppercase',
            }}
          >
            <span
              style={{
                width: 6,
                height: 6,
                borderRadius: '50%',
                background: accentColor,
                boxShadow: `0 0 8px ${accentColor}`,
              }}
            />
            {readoutState.target.kind === 'edge' &&
            (readoutState.target.extraEdges?.length ?? 0) > 0
              ? readoutState.target.isChain
                ? `CHAIN · ${1 + readoutState.target.extraEdges!.length} EDGES`
                : `${1 + readoutState.target.extraEdges!.length} EDGES`
              : readoutState.target.kind === 'face' &&
                  (readoutState.target.extraFaces?.length ?? 0) > 0
                ? `${1 + readoutState.target.extraFaces!.length} FACES`
                : readoutState.target.kind}
          </span>

          {/* Part Name */}
          <span style={{ fontWeight: 600, color: '#f8fafc' }}>
            {readoutState.target.partName}
          </span>

          {/* Exact Selector Token (single entity) */}
          {readoutState.target.exactSelector &&
            !(readoutState.target.extraEdges?.length || readoutState.target.extraFaces?.length) && (
            <code
              style={{
                padding: '2px 6px',
                borderRadius: 5,
                background: 'rgba(148, 163, 184, 0.12)',
                border: '1px solid rgba(148, 163, 184, 0.18)',
                color: accentColor,
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, monospace',
                fontSize: 11.5,
                fontWeight: 600,
              }}
            >
              {readoutState.target.exactSelector}
            </code>
          )}

          {/* Optional Semantic Selector Badge */}
          {readoutState.target.semanticSelector &&
            !(readoutState.target.extraEdges?.length || readoutState.target.extraFaces?.length) && (
            <code
              style={{
                padding: '2px 6px',
                borderRadius: 5,
                background: 'rgba(16, 185, 129, 0.14)',
                border: '1px solid rgba(16, 185, 129, 0.28)',
                color: '#6ee7b7',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, monospace',
                fontSize: 11.5,
                fontWeight: 600,
              }}
            >
              {readoutState.target.semanticSelector}
            </code>
          )}

          {/* Geometry Type */}
          <span
            style={{
              padding: '2px 6px',
              borderRadius: 5,
              background: 'rgba(30, 41, 59, 0.85)',
              color: '#94a3b8',
              fontSize: 10.5,
              fontWeight: 600,
              letterSpacing: '0.05em',
              textTransform: 'uppercase',
            }}
          >
            {readoutState.target.kind === 'part'
              ? 'SOLID PART'
              : readoutState.target.kind === 'edge'
                ? readoutState.target.isChain
                  ? 'TANGENT LOOP'
                  : (readoutState.target.extraEdges?.length ?? 0) > 0
                    ? 'MULTI-EDGE'
                    : formatGeomType(readoutState.target.edge?.geomType ?? 'EDGE')
                : (readoutState.target.extraFaces?.length ?? 0) > 0
                  ? 'MULTI-FACE'
                  : formatGeomType(readoutState.target.face?.geomType ?? 'FACE')}
          </span>

          {/* Physical Measurement */}
          <span
            style={{
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, monospace',
              fontSize: 11.5,
              color: '#cbd5e1',
            }}
          >
            {readoutState.target.kind === 'edge' && readoutState.target.edge ? (
              (readoutState.target.extraEdges?.length ?? 0) > 0 ? (
                <>
                  ΣL ={' '}
                  <strong style={{ color: '#f8fafc' }}>
                    {formatNum(
                      readoutState.target.edge.length +
                        readoutState.target.extraEdges!.reduce(
                          (sum, ex) => sum + ex.edge.length,
                          0
                        ),
                      2
                    )}{' '}
                    mm
                  </strong>
                  <span style={{ color: '#64748b', margin: '0 6px' }}>·</span>
                  Shift+Click toggle
                </>
              ) : (
                <>
                  L ={' '}
                  <strong style={{ color: '#f8fafc' }}>
                    {formatNum(readoutState.target.edge.length, 2)} mm
                  </strong>
                  <span style={{ color: '#64748b', margin: '0 6px' }}>·</span>
                  Mid {formatVec3(readoutState.target.edge.midpoint, 1)} mm
                </>
              )
            ) : readoutState.target.kind === 'face' && readoutState.target.face ? (
              (readoutState.target.extraFaces?.length ?? 0) > 0 ? (
                <>
                  N {formatVec3(readoutState.target.face.normal, 2)}
                  <span style={{ color: '#64748b', margin: '0 6px' }}>·</span>
                  Shift+Click toggle
                </>
              ) : (
                <>
                  N {formatVec3(readoutState.target.face.normal, 2)}
                  <span style={{ color: '#64748b', margin: '0 6px' }}>·</span>
                  C {formatVec3(readoutState.target.face.centroid, 1)} mm
                  {readoutState.target.hitPoint && (
                    <>
                      <span style={{ color: '#64748b', margin: '0 6px' }}>·</span>
                      <span style={{ color: '#fbbf24' }}>
                        Hit {formatVec3(readoutState.target.hitPoint, 1)} mm
                      </span>
                    </>
                  )}
                </>
              )
            ) : null}
          </span>
        </div>
      )}

      {/* Bottom-Right Interactive 3D ViewCube + Home/Persp-Ortho Micro-Controls */}
      <ViewCube
        ref={viewCubeRef}
        projectionMode={projectionMode}
        onSelectDirection={handleViewCubeDirection}
        onHomeIso={handleViewCubeHome}
        onToggleProjection={handleToggleProjection}
      />
    </div>
  );
};

export default Viewport3D;
