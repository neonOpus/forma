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
  findTangentEdgeChain,
  formatMultiEdgeSelector,
  formatMultiFaceSelector,
  getCameraWorldHeightAtPoint,
  isSameSelection,
  isSameSketchPlane,
  pickEntityAtPointer,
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

// Scratch math objects for zero-GC 60fps projection bridge & animation loop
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
  const sectionGuideRootRef = useRef<THREE.Group | null>(null);
  const sketchPlaneRootRef = useRef<THREE.Group | null>(null);
  const gizmoRef = useRef<TransformGizmo | null>(null);
  const measureVisualRef = useRef<MeasureToolVisual | null>(null);
  const femVisualsRef = useRef<FemVisualsController | null>(null);
  const reticleRef = useRef<THREE.Group | null>(null);
  const projectionBridgeRef = useRef<SketchProjectionBridge | null>(null);
  const hasNotifiedBridgeRef = useRef<boolean>(false);
  const partRecordsRef = useRef<PartRenderRecord[]>([]);
  const bboxRef = useRef<THREE.Box3 | null>(null);
  const viewportSizeRef = useRef<{ width: number; height: number }>({ width: 1, height: 1 });
  const resolutionRef = useRef<THREE.Vector2>(new THREE.Vector2(1, 1));
  const clipPlaneRef = useRef<THREE.Plane>(new THREE.Plane(new THREE.Vector3(0, 0, -1), 25));

  // Synced state refs for event handlers & RAF loop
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
      if (sketchPlaneRef.current !== null) return;
      if (!target) return;

      const part = resolvePartForSelection(partsRef.current, target);
      if (!part) return;
      if (hiddenPartNamesRef.current?.has(part.name)) return;

      const clippingPlanes = getActiveClippingPlanes();
      const colorHex = kind === 'selection' ? 0xf59e0b : 0x38bdf8;

      if (target.kind === 'edge' && target.edge) {
        const edge = resolveEdgeForSelection(part, target.edge);
        if (!edge) return;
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
          group.add(line);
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
              group.add(extraLine);
            }
          }
        }
      } else if (target.kind === 'face' && target.face) {
        const face = resolveFaceForSelection(part, target.face);
        if (!face) return;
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
          group.add(faceMesh);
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
              group.add(extraMesh);
            }
          }
        }

        // Sleek glowing 3D Target Reticle at the exact click point for selected faces
        if (kind === 'selection' && target.hitPoint) {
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
            group.add(reticle);
            reticleRef.current = reticle;
          }
        }
      }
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

    // WebGL Renderer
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

    const domEl = renderer.domElement;

    const clientToNdc = (clientX: number, clientY: number): THREE.Vector2 | null => {
      const rect = host.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const px = clientX - rect.left;
      const py = clientY - rect.top;
      return _gizmoNdc.set((px / rect.width) * 2 - 1, -(py / rect.height) * 2 + 1);
    };

    // Attach capture-phase pointerdown BEFORE OrbitControls so gizmo drags cleanly preempt orbiting
    const handlePointerDown = (e: PointerEvent) => {
      // Disable 3D face/edge picking & gizmo interaction while Sketch Mode is active
      if (sketchPlaneRef.current !== null) {
        return;
      }

      if (e.button === 0) {
        const ndc = clientToNdc(e.clientX, e.clientY);
        const activeCam = activeCameraRef.current;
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
    };
    controls.addEventListener('start', handleControlStart);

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
      }
    });
    resizeObserver.observe(host);

    // Window-level pointer move for active gizmo dragging (smooth even past canvas borders)
    const handleWindowPointerMove = (e: PointerEvent) => {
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
    };

    const handlePointerMove = (e: PointerEvent) => {
      if (gizmo.isDragging()) return;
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

      // Prioritize gizmo handle hover over face/edge hover picking
      const ndc = clientToNdc(e.clientX, e.clientY);
      const activeCam = activeCameraRef.current;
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
        return;
      }
      setIsGizmoHovered(false);

      pendingPickCoordsRef.current = { clientX: e.clientX, clientY: e.clientY };
      if (pickRafRef.current === null) {
        pickRafRef.current = requestAnimationFrame(() => {
          pickRafRef.current = null;
          const coords = pendingPickCoordsRef.current;
          if (
            !coords ||
            isOrbitDraggingRef.current ||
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
    };

    const handlePointerUp = (e: PointerEvent) => {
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
          const hit = performPickAtClientCoords(e.clientX, e.clientY);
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
      if (gizmo.isDragging()) {
        finishOrCancelGizmoDrag(true);
      }
      pointerDownRef.current = null;
      isOrbitDraggingRef.current = false;
    };

    const handleWindowKeyDown = (e: KeyboardEvent) => {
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
      if (!gizmo.isDragging()) {
        gizmo.clearHover();
        setIsGizmoHovered(false);
      }
      setHoveredTarget(null);
      setIsPointerHoveringEntity(false);
    };

    const handleDblClick = (e: MouseEvent) => {
      if (sketchPlaneRef.current !== null || measureActiveRef.current) return;
      if (gizmo.isDragging()) return;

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

    // Main Render Loop (always uses activeCameraRef.current for both Persp & Ortho!)
    let animFrameId = 0;
    const renderFrame = () => {
      animFrameId = requestAnimationFrame(renderFrame);

      const activeCam = activeCameraRef.current ?? perspCamera;
      const isOrtho = activeCam === orthoCamera;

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
        }
      } else {
        controls.update();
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

      // Adaptive screen-space scale & anti-z-fighting lift for face click Target Reticle
      const reticle = reticleRef.current;
      if (reticle && reticle.parent) {
        const basePt = reticle.userData.baseHitPoint as THREE.Vector3 | undefined;
        const baseNorm = reticle.userData.baseNormal as THREE.Vector3 | undefined;
        if (basePt && baseNorm) {
          _reticleWorldPos.copy(basePt);
          if (selectionRootRef.current) {
            _reticleWorldPos.add(selectionRootRef.current.position);
          }
          const worldH = getCameraWorldHeightAtPoint(activeCam, _reticleWorldPos);
          const scale = THREE.MathUtils.clamp(worldH * 0.0232, 0.35, 16);
          reticle.scale.setScalar(scale);
          reticle.position
            .copy(basePt)
            .addScaledVector(baseNorm, Math.max(0.05, scale * 0.035));
        }
      }

      renderer.render(scene, activeCam);

      // Imperatively sync Interactive 3D ViewCube (zero React re-renders per frame!)
      viewCubeRef.current?.syncCamera(activeCam);
    };
    animFrameId = requestAnimationFrame(renderFrame);

    return () => {
      cancelAnimationFrame(animFrameId);
      if (pickRafRef.current !== null) {
        cancelAnimationFrame(pickRafRef.current);
        pickRafRef.current = null;
      }
      resizeObserver.disconnect();
      controls.removeEventListener('start', handleControlStart);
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
      controls.dispose();
      disposeObject3D(partsRoot);
      disposeObject3D(hoverRoot);
      disposeObject3D(selectionRoot);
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
      sectionGuideRootRef.current = null;
      sketchPlaneRootRef.current = null;
      gizmoRef.current = null;
      reticleRef.current = null;
      partRecordsRef.current = [];
    };
  }, [performPickAtClientCoords, updateLineMaterialResolutions]);

  // Rebuild 3D Part Meshes & B-Rep Edge Lines whenever `parts` updates
  useEffect(() => {
    const partsRoot = partsRootRef.current;
    if (!partsRoot) return;

    // Cleanly dispose previous geometries & materials
    disposeObject3D(partsRoot);
    partsRoot.clear();
    partRecordsRef.current = [];

    const clippingPlanes = getActiveClippingPlanes();
    const mode = displayModeRef.current;
    const castsShadow = mode === 'shaded-edges' || mode === 'shaded';

    const newRecords: PartRenderRecord[] = [];

    for (const part of parts) {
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

    partRecordsRef.current = newRecords;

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

    // Reset any temporary translate offset on selectionRoot and re-sync highlights & gizmo
    if (selectionRootRef.current) {
      selectionRootRef.current.position.set(0, 0, 0);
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
  }, [parts, getActiveClippingPlanes, rebuildHighlightGroup, transitionToPreset]);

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

    if (!sketchPlane) return;

    const framingBbox = getSketchFramingBbox(sketchPlane);
    const frameVisual = createSketchPlaneVisual(sketchPlane, framingBbox);
    root.add(frameVisual);
  }, [sketchPlane, parts, getSketchFramingBbox]);

  // Apply Display Mode changes in-place (zero camera movement, zero geometry rebuild)
  useEffect(() => {
    const clippingPlanes = getActiveClippingPlanes();
    for (const record of partRecordsRef.current) {
      applyDisplayModeToPart(record, displayMode, clippingPlanes);
    }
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
  }, [sectionAxis]);

  // Sync 3-Axis Section Cut Plane toggle, axis, flip direction, & slice position
  useEffect(() => {
    const renderer = rendererRef.current;
    if (renderer) {
      renderer.localClippingEnabled = sectionEnabled;
    }

    updateClipPlaneForAxis(clipPlaneRef.current, sectionAxis, sectionPos, sectionFlip);

    const clippingPlanes = sectionEnabled ? [clipPlaneRef.current] : [];
    for (const record of partRecordsRef.current) {
      record.mesh.material.clippingPlanes = clippingPlanes;
      record.mesh.material.needsUpdate = true;
      if (record.edges) {
        record.edges.material.clippingPlanes = clippingPlanes;
        record.edges.material.needsUpdate = true;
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
  }, [sectionEnabled, sectionAxis, sectionFlip, sectionPos, rebuildHighlightGroup]);

  // Sync Selection & Hover Highlight Overlays
  useEffect(() => {
    rebuildHighlightGroup(selectionRootRef.current, selection, 'selection');
    const effectiveHover = isEntityInSelection(hoveredTarget, selection) ? null : hoveredTarget;
    rebuildHighlightGroup(hoverRootRef.current, effectiveHover, 'hover');
  }, [selection, hoveredTarget, rebuildHighlightGroup]);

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
  }, [measurePointA, measurePointB, smartMeasureA, smartMeasureB]);

  const measureReadout = useMemo(() => {
    if (measurePointA && measurePointB) {
      return computeMeasurement(measurePointA, measurePointB);
    }
    return null;
  }, [measurePointA, measurePointB]);

  // Apply 60fps rigid-body kinematic transforms directly to Three.js part groups (zero OCCT rebuilds!)
  useEffect(() => {
    const records = partRecordsRef.current;
    if (!records.length) return;
    const axisVec = new THREE.Vector3();
    const pivotVec = new THREE.Vector3();
    const rotatedPivot = new THREE.Vector3();
    const quat = new THREE.Quaternion();

    for (const rec of records) {
      const tf = motionTransforms?.[rec.part.name];
      if (
        !tf ||
        (Math.abs(tf.rotationAngleRad) < 1e-7 &&
          Math.abs(tf.translation[0]) < 1e-7 &&
          Math.abs(tf.translation[1]) < 1e-7 &&
          Math.abs(tf.translation[2]) < 1e-7)
      ) {
        rec.group.position.set(0, 0, 0);
        rec.group.quaternion.identity();
        continue;
      }

      axisVec.set(tf.rotationAxis[0], tf.rotationAxis[1], tf.rotationAxis[2]);
      if (axisVec.lengthSq() < 1e-9) {
        axisVec.set(0, 0, 1);
      } else {
        axisVec.normalize();
      }
      quat.setFromAxisAngle(axisVec, tf.rotationAngleRad);

      // Exact pivot transform: world(v) = R*(v - pivot) + pivot + translation
      pivotVec.set(tf.pivot[0], tf.pivot[1], tf.pivot[2]);
      rotatedPivot.copy(pivotVec).applyQuaternion(quat);

      rec.group.quaternion.copy(quat);
      rec.group.position.set(
        pivotVec.x - rotatedPivot.x + tf.translation[0],
        pivotVec.y - rotatedPivot.y + tf.translation[1],
        pivotVec.z - rotatedPivot.z + tf.translation[2]
      );
    }
  }, [motionTransforms, parts]);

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
  }, [stressVertexColors, parts]);

  // Apply real-time 3D finite-element structural deformation (zero OCCT rebuilds, zero per-frame allocations!)
  useEffect(() => {
    const records = partRecordsRef.current;
    if (!records.length) return;

    const scale = Number.isFinite(deformationScale) ? deformationScale : 0;
    const restoredEdgeOpacity =
      displayMode === 'wireframe' ? 0.92 : displayMode === 'xray' ? 0.58 : 0.88;

    for (const rec of records) {
      const basePos = rec.part.positions;
      if (basePos.length === 0) continue;

      let posAttr = rec.mesh.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
      if (!posAttr) continue;

      const disp = vertexDisplacementsMm?.[rec.part.name];
      if (disp && disp.length === basePos.length && scale > 1e-4) {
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

        // Faintly show undeformed B-Rep reference edges behind bent mesh (ANSYS / SolidWorks style)
        if (rec.edges) {
          rec.edges.material.transparent = true;
          rec.edges.material.opacity = 0.25;
          rec.edges.material.needsUpdate = true;
        }
      } else if (rec.mesh.userData.isDeformed) {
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
          rec.edges.material.opacity = restoredEdgeOpacity;
          rec.edges.material.needsUpdate = true;
        }
      }
    }
  }, [vertexDisplacementsMm, deformationScale, parts, displayMode]);

  // Sync live 3D FEA hexahedral mesh wireframe overlay
  useEffect(() => {
    const femVisuals = femVisualsRef.current;
    if (!femVisuals) return;
    femVisuals.updateFeaMesh(feaMeshEdges, showFeaMesh);
  }, [feaMeshEdges, showFeaMesh]);

  // Sync 3D FEA load arrows & fixed constraint anchor pins
  useEffect(() => {
    const femVisuals = femVisualsRef.current;
    if (!femVisuals) return;
    femVisuals.updateLoadsAndFixtures(parts, feaVisualSpec);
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
          cursor: isGizmoDragging
            ? 'grabbing'
            : isGizmoHovered
              ? 'pointer'
              : sketchPlane || measureActive
                ? 'crosshair'
                : isPointerHoveringEntity
                  ? 'pointer'
                  : 'grab',
        }}
      />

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
      {(measureActive || measureReadout || measurePointA) && !gizmoHud?.dragging && (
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
            {readoutState.target.kind === 'edge'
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
