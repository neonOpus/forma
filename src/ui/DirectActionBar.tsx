import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowUpDown,
  Box,
  Check,
  Circle,
  Copy,
  Crosshair,
  Cylinder,
  FlipHorizontal2,
  Hexagon,
  Link2,
  Move,
  Palette,
  Pencil,
  Radio,
  RotateCw,
  Ruler,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import type { Span } from '../dsl/ast';
import { appendPipeOperation } from '../dsl/rewriter';
import type { GizmoMode, SelectionTarget } from '../types/selection';
import type { TessellatedPart } from '../kernel/types';
import {
  HOLE_STANDARDS,
  formatHolePipeCall,
  getHoleStandard,
  resolveHoleDimensions,
  type HoleFitClass,
  type HoleStyle,
} from '../kernel/holeStandards';
import {
  computeHoleFaceBasis,
  computeThroughExitDepth,
  extractFaceBoundaryFeatures,
  faceUVToWorld,
  makeRefEdgeConstraint,
  projectPointOntoRefEdge,
  projectWorldToFaceUV,
  solvePointFromRefEdges,
  type HoleCoordMode,
  type HolePreviewState,
  type HoleRefEdgeConstraint,
  type HoleSnapKind,
} from '../viewport/holePlacement';

export type ForcedDirectActionName = 'fillet' | 'chamfer' | 'hole' | 'shell' | 'extrude';
export type ForcedDirectActionProp =
  | ForcedDirectActionName
  | { action: ForcedDirectActionName; seq: number }
  | null;

export interface ExternalHolePointEvent {
  point: [number, number, number];
  snapKind: HoleSnapKind;
  snapLabel?: string;
  snapAnchor?: [number, number, number];
  snapRadiusMm?: number;
  seq: number;
}

export interface ExternalRefEdgePickEvent {
  edgeIndex: number;
  seq: number;
}

export interface DirectActionBarProps {
  selection: SelectionTarget | null;
  allPartNames?: string[];
  parts?: TessellatedPart[];
  sourceCode?: string;
  gizmoMode?: GizmoMode;
  forcedAction?: ForcedDirectActionProp;
  cancelToolSeq?: number;
  onActiveToolChange?: (tool: string | null) => void;
  onHolePreviewChange?: (preview: HolePreviewState | null) => void;
  externalHolePoint?: ExternalHolePointEvent | null;
  externalRefEdgePick?: ExternalRefEdgePickEvent | null;
  holePickingRefEdge?: boolean;
  onToggleHolePickingRefEdge?: (picking: boolean) => void;
  onPreviewCode?: (nextCode: string) => void;
  onRevertPreviewCode?: (snapshotCode: string) => void;
  onCommitFromSnapshot?: (
    baseCode: string,
    nextCode: string,
    label: string,
    span?: Span
  ) => void;
  onClearSelection: () => void;
  onApplyPipe: (
    callee: string,
    pipeCall: string,
    partName: string,
    upsert: boolean,
    keepOpen?: boolean
  ) => void;
  onInsertPrimitive: (baseName: string, exprCode: string) => void;
  onStartSketch?: (plane: 'XY' | 'XZ' | 'YZ' | 'face') => void;
  onImportStepClick?: () => void;
  onToggleGizmo?: (mode: GizmoMode) => void;
  onDuplicatePart?: (partName: string) => void;
  onMirrorPart?: (partName: string, plane: 'XY' | 'XZ' | 'YZ', keepOriginal: boolean) => void;
  onMateParts?: (movingPart: string, anchorPart: string, kind: 'concentric' | 'coincident_top' | 'center') => void;
}

type SelectorMode = 'semantic' | 'smart' | 'exact';
type ActiveTool =
  | null
  | 'fillet'
  | 'chamfer'
  | 'extrude'
  | 'hole'
  | 'shell'
  | 'boolean'
  | 'pattern'
  | 'mirror'
  | 'mate'
  | 'color';
type BooleanOp = 'union' | 'cut' | 'intersect';
type PatternKind = 'linear' | 'polar' | 'grid';
type MateQuickKind = 'concentric' | 'coincident_top' | 'center';
type CardinalPlane = 'XY' | 'XZ' | 'YZ';

const ANODIZED_SWATCHES = [
  { name: 'Steel Blue', hex: '#5b8def' },
  { name: 'Sky', hex: '#38bdf8' },
  { name: 'Amber', hex: '#f59e0b' },
  { name: 'Emerald', hex: '#10b981' },
  { name: 'Rose', hex: '#f43f5e' },
  { name: 'Aluminum', hex: '#94a3b8' },
];

function fmtNum(val: number): string {
  const rounded = Math.round(val * 100) / 100;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

function round2(val: number): number {
  if (!Number.isFinite(val)) return 0;
  const r = Math.round(val * 100) / 100;
  return Math.abs(r) < 1e-9 ? 0 : r;
}

function unwrapForcedAction(fa?: ForcedDirectActionProp): ForcedDirectActionName | null {
  if (!fa) return null;
  return typeof fa === 'string' ? fa : fa.action;
}

const ISO_HOLE_STANDARDS = HOLE_STANDARDS.filter((s) => s.system === 'metric_iso');
const ANSI_HOLE_STANDARDS = HOLE_STANDARDS.filter((s) => s.system === 'ansi_unc');

const HOLE_STYLE_CHIPS: ReadonlyArray<{ id: HoleStyle; label: string; title: string }> = [
  { id: 'simple', label: 'Clear', title: 'Standard clearance / simple through or blind hole' },
  { id: 'tapped', label: 'Tap', title: 'Tapped pilot drill diameter (~75% thread)' },
  { id: 'counterbore', label: 'CBore', title: 'Socket-head cap screw counterbore' },
  { id: 'countersink', label: 'CSink', title: 'Flat-head conical countersink (90° ISO / 82° ANSI)' },
];

const HOLE_FIT_CHIPS: ReadonlyArray<{ id: HoleFitClass; label: string; title: string }> = [
  { id: 'close', label: 'Close', title: 'Close fit clearance (ISO 273 Fine / ASME Close)' },
  { id: 'normal', label: 'Norm', title: 'Normal fit clearance (ISO 273 Medium / ASME Normal)' },
  { id: 'loose', label: 'Loose', title: 'Loose fit clearance (ISO 273 Coarse / ASME Free)' },
];

const HOLE_COORD_MODES: ReadonlyArray<{ id: HoleCoordMode; label: string; title: string }> = [
  { id: 'uv', label: 'UV', title: 'Face-local (U, V) offset in mm from face center' },
  { id: 'world', label: 'XYZ', title: 'World (X, Y, Z) coordinates projected onto face plane' },
  { id: 'edges', label: 'Edges', title: 'Constrain perpendicular distances from up to 2 face edges' },
];

interface HolePositionState {
  key: string;
  point: [number, number, number];
  offsetU: number;
  offsetV: number;
  snapKind: HoleSnapKind;
  snapLabel?: string;
  snapAnchor?: [number, number, number];
  snapRadiusMm?: number;
}

function isPlanarFace(selection: SelectionTarget): boolean {
  if (selection.kind !== 'face') return false;
  const geom = (selection.face?.geomType ?? '').trim().toUpperCase();
  return !geom || geom.includes('PLANE') || geom === 'UNKNOWN';
}

const wrapStyle: React.CSSProperties = {
  position: 'absolute',
  bottom: 14,
  left: 'calc(50% - 26px)',
  transform: 'translateX(-50%)',
  zIndex: 24,
  display: 'flex',
  justifyContent: 'center',
  maxWidth: 'calc(100% - 110px)',
  pointerEvents: 'auto',
};

const pillStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 3,
  padding: '3px 6px',
  borderRadius: 10,
  background: 'rgba(13, 17, 26, 0.90)',
  backdropFilter: 'blur(16px)',
  WebkitBackdropFilter: 'blur(16px)',
  borderWidth: 1,
  borderStyle: 'solid',
  borderColor: 'rgba(255, 255, 255, 0.12)',
  boxShadow: '0 8px 26px rgba(0, 0, 0, 0.48)',
  color: '#e6edf7',
  fontSize: 11,
  whiteSpace: 'nowrap',
  flexWrap: 'nowrap',
  overflowX: 'auto',
  maxWidth: '100%',
};

const dividerStyle: React.CSSProperties = {
  width: 1,
  height: 16,
  background: 'rgba(255, 255, 255, 0.11)',
  margin: '0 2px',
  flexShrink: 0,
};

const miniInputStyle: React.CSSProperties = {
  width: 48,
  height: 22,
  padding: '0 5px',
  borderRadius: 5,
  border: '1px solid rgba(255,255,255,0.14)',
  background: 'rgba(8,11,18,0.85)',
  color: '#f8fafc',
  fontFamily: 'JetBrains Mono, monospace',
  fontSize: 11,
  textAlign: 'right',
  outline: 'none',
};

export const DirectActionBar: React.FC<DirectActionBarProps> = ({
  selection,
  allPartNames = [],
  parts = [],
  sourceCode,
  gizmoMode = 'none',
  forcedAction = null,
  cancelToolSeq = 0,
  onActiveToolChange,
  onHolePreviewChange,
  externalHolePoint = null,
  externalRefEdgePick = null,
  holePickingRefEdge = false,
  onToggleHolePickingRefEdge,
  onPreviewCode,
  onRevertPreviewCode,
  onCommitFromSnapshot,
  onClearSelection,
  onApplyPipe,
  onInsertPrimitive,
  onStartSketch,
  onImportStepClick,
  onToggleGizmo,
  onDuplicatePart,
  onMirrorPart,
  onMateParts,
}) => {
  const [sketchPlane, setSketchPlane] = useState<CardinalPlane>('XY');
  const [selectorMode, setSelectorMode] = useState<SelectorMode>('smart');
  // Stage 1 = null (ultra-slim non-obstructive pill); Stage 2 = active tool inline controls!
  const [activeTool, setActiveTool] = useState<ActiveTool>(null);
  const [livePreview, setLivePreview] = useState(false);
  const [liveApplied, setLiveApplied] = useState(false);

  // Live preview snapshot & rollback refs so Back / Esc / Close / switching ops never leave duplicates
  const preLiveCodeRef = useRef<string | null>(null);
  const liveAppliedRef = useRef<boolean>(false);
  const liveCalleeRef = useRef<string | null>(null);
  const sourceCodeRef = useRef<string | undefined>(sourceCode);
  sourceCodeRef.current = sourceCode;

  // Compact tool values
  const [filletRadius, setFilletRadius] = useState(1.0);
  const [variableFillet, setVariableFillet] = useState(false);
  const [filletEndRadius, setFilletEndRadius] = useState(3.0);
  const [chamferDist, setChamferDist] = useState(1.0);
  const [extrudeDistance, setExtrudeDistance] = useState(10.0);
  const [shellThickness, setShellThickness] = useState(2.0);

  const [holeStandardId, setHoleStandardId] = useState<string>('custom');
  const [holeFitClass, setHoleFitClass] = useState<HoleFitClass>('normal');
  const [holeStyle, setHoleStyle] = useState<HoleStyle>('simple');
  const [holeDiameter, setHoleDiameter] = useState(6.0);
  const [holeThrough, setHoleThrough] = useState(true);
  const [holeDepth, setHoleDepth] = useState(10.0);
  const [holeTipAngle, setHoleTipAngle] = useState<'flat' | '118'>('flat');
  const [cbDiameter, setCbDiameter] = useState(11.0);
  const [cbDepth, setCbDepth] = useState(3.5);
  const [csDiameter, setCsDiameter] = useState(11.4);
  const [csAngle, setCsAngle] = useState(90);

  // Precision Hole Placement state (UV / World XYZ / Reference Edges)
  const [holeCoordMode, setHoleCoordMode] = useState<HoleCoordMode>('uv');
  const [holePosState, setHolePosState] = useState<HolePositionState | null>(null);
  const [holeRefEdges, setHoleRefEdges] = useState<HoleRefEdgeConstraint[]>([]);

  const applyHoleWizardSelection = (
    nextStandardId: string,
    nextStyle: HoleStyle,
    nextFit: HoleFitClass = holeFitClass
  ) => {
    setHoleStandardId(nextStandardId);
    setHoleStyle(nextStyle);
    setHoleFitClass(nextFit);
    const spec = getHoleStandard(nextStandardId);
    if (spec) {
      const resolved = resolveHoleDimensions({
        standardId: spec.id,
        style: nextStyle,
        fit: nextFit,
      });
      setHoleDiameter(resolved.diameterMm);
      setCbDiameter(spec.counterbore.diameterMm);
      setCbDepth(spec.counterbore.depthMm);
      setCsDiameter(spec.countersink.diameterMm);
      setCsAngle(spec.countersink.angleDeg);
      return;
    }
    // Custom mode: keep user diameter and ensure sensible CBore/CSink defaults if toggled on
    if (nextStyle === 'counterbore' && cbDiameter <= holeDiameter) {
      setCbDiameter(Math.round(holeDiameter * 1.75 * 2) / 2);
      setCbDepth(Math.max(1, Math.round(holeDiameter * 0.6 * 2) / 2));
    } else if (nextStyle === 'countersink' && csDiameter <= holeDiameter) {
      setCsDiameter(Math.round(holeDiameter * 1.9 * 2) / 2);
    }
  };

  const holeWizardSummary = useMemo(
    () =>
      resolveHoleDimensions({
        standardId: holeStandardId,
        style: holeStyle,
        fit: holeFitClass,
        diameterMm: holeDiameter,
        counterboreD: cbDiameter,
        counterboreDepth: cbDepth,
        countersinkD: csDiameter,
        countersinkAngle: csAngle,
      }).summary,
    [
      holeStandardId,
      holeStyle,
      holeFitClass,
      holeDiameter,
      cbDiameter,
      cbDepth,
      csDiameter,
      csAngle,
    ]
  );

  const [booleanOp, setBooleanOp] = useState<BooleanOp>('cut');
  const [booleanTarget, setBooleanTarget] = useState<string>('');
  const [patternKind, setPatternKind] = useState<PatternKind>('linear');
  const [linearCount, setLinearCount] = useState(3);
  const [linearDx, setLinearDx] = useState(25);
  const [polarCount, setPolarCount] = useState(6);
  const [polarRadius, setPolarRadius] = useState(22);
  const [gridCols, setGridCols] = useState(3);
  const [gridRows, setGridRows] = useState(2);
  const [gridDx, setGridDx] = useState(20);
  const [gridDy, setGridDy] = useState(20);
  const [mirrorPlane, setMirrorPlane] = useState<CardinalPlane>('YZ');
  const [mirrorKeep, setMirrorKeep] = useState(true);
  const [mateKind, setMateKind] = useState<MateQuickKind>('concentric');

  const otherPartNames = useMemo(() => {
    if (!selection) return [];
    return allPartNames.filter((n) => n !== selection.partName);
  }, [allPartNames, selection]);

  const hasMultipleParts = otherPartNames.length > 0;

  useEffect(() => {
    if (otherPartNames.length === 0) {
      if (activeTool === 'boolean') setActiveTool(null);
      return;
    }
    if (!otherPartNames.includes(booleanTarget)) {
      setBooleanTarget(otherPartNames[0]);
    }
  }, [otherPartNames, booleanTarget, activeTool]);

  const smartSelector = useMemo(() => {
    if (!selection) return '';
    if (selection.geometricSelector) return selection.geometricSelector;
    if (selection.kind === 'edge' && selection.edge) {
      const [x, y, z] = selection.hitPoint ?? selection.edge.midpoint;
      return `edge(near: [${fmtNum(x)}mm, ${fmtNum(y)}mm, ${fmtNum(z)}mm])`;
    }
    if (selection.kind === 'face' && selection.face) {
      const [x, y, z] = selection.hitPoint ?? selection.face.centroid;
      return `face(near: [${fmtNum(x)}mm, ${fmtNum(y)}mm, ${fmtNum(z)}mm])`;
    }
    return '';
  }, [selection]);

  const exactSelector = useMemo(() => {
    if (!selection) return '';
    if (selection.exactSelector) return selection.exactSelector;
    if (selection.kind === 'edge' && selection.edge) return `@edge(${selection.edge.index})`;
    if (selection.kind === 'face' && selection.face) return `@face(${selection.face.index})`;
    return selection.suggestedSelector;
  }, [selection]);

  const selectionKey = selection
    ? `${selection.kind}:${selection.partId}:${selection.exactSelector ?? ''}:${selection.semanticSelector ?? ''}:${selection.isChain ? 'chain' : ''}:${selection.extraEdges?.length ?? 0}:${selection.extraFaces?.length ?? 0}`
    : 'none';

  const selectedPart = useMemo(() => {
    if (!selection) return null;
    return (
      parts.find((p) => p.id === selection.partId || p.name === selection.partName) ?? null
    );
  }, [parts, selection]);

  const holeFaceBasis = useMemo(() => {
    if (!selection || selection.kind !== 'face' || !selection.face) return null;
    return computeHoleFaceBasis(selection.face);
  }, [selection]);

  const holeFaceFeatures = useMemo(() => {
    if (
      !selectedPart ||
      !selection ||
      selection.kind !== 'face' ||
      !selection.face ||
      !holeFaceBasis
    ) {
      return null;
    }
    return extractFaceBoundaryFeatures(selectedPart, selection.face, holeFaceBasis);
  }, [selectedPart, selection, holeFaceBasis]);

  // Default hole position derived synchronously from the current selected face (zero stale-frame lag)
  const defaultHolePos = useMemo<HolePositionState | null>(() => {
    if (!selection || selection.kind !== 'face' || !holeFaceBasis) return null;
    if (selection.hitPoint) {
      const [rawU, rawV] = projectWorldToFaceUV(selection.hitPoint, holeFaceBasis);
      const u = round2(rawU);
      const v = round2(rawV);
      const pt = faceUVToWorld(u, v, holeFaceBasis);
      const atCenter = Math.hypot(u, v) < 0.05;
      return {
        key: selectionKey,
        point: atCenter ? holeFaceBasis.origin : pt,
        offsetU: atCenter ? 0 : u,
        offsetV: atCenter ? 0 : v,
        snapKind: atCenter ? 'face-center' : 'none',
        snapLabel: atCenter ? 'Face Center' : undefined,
        snapAnchor: atCenter ? holeFaceBasis.origin : undefined,
      };
    }
    return {
      key: selectionKey,
      point: holeFaceBasis.origin,
      offsetU: 0,
      offsetV: 0,
      snapKind: 'face-center',
      snapLabel: 'Face Center',
      snapAnchor: holeFaceBasis.origin,
    };
  }, [selection, holeFaceBasis, selectionKey]);

  const activeHolePos: HolePositionState | null =
    holePosState && holePosState.key === selectionKey ? holePosState : defaultHolePos;

  const revertLivePreviewIfNeeded = useCallback(() => {
    if (liveAppliedRef.current && preLiveCodeRef.current !== null) {
      onRevertPreviewCode?.(preLiveCodeRef.current);
    }
    preLiveCodeRef.current = null;
    liveAppliedRef.current = false;
    liveCalleeRef.current = null;
    setLiveApplied(false);
    setLivePreview(false);
  }, [onRevertPreviewCode]);

  const handleExitTool = useCallback(() => {
    revertLivePreviewIfNeeded();
    setActiveTool(null);
    onToggleHolePickingRefEdge?.(false);
    onHolePreviewChange?.(null);
  }, [revertLivePreviewIfNeeded, onToggleHolePickingRefEdge, onHolePreviewChange]);

  const handleCloseSelection = useCallback(() => {
    revertLivePreviewIfNeeded();
    setActiveTool(null);
    onToggleHolePickingRefEdge?.(false);
    onHolePreviewChange?.(null);
    onClearSelection();
  }, [revertLivePreviewIfNeeded, onToggleHolePickingRefEdge, onHolePreviewChange, onClearSelection]);

  // Report Stage-2 active tool state back to App.tsx for Esc hierarchy
  useEffect(() => {
    onActiveToolChange?.(activeTool);
  }, [activeTool, onActiveToolChange]);

  // Clear ghost preview cleanly on unmount
  useEffect(() => {
    return () => {
      onHolePreviewChange?.(null);
      onToggleHolePickingRefEdge?.(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Respond to Esc-driven cancelToolSeq from App.tsx (exits Stage 2 back to Stage 1 cleanly)
  const prevCancelSeqRef = useRef<number>(cancelToolSeq);
  useEffect(() => {
    if (cancelToolSeq !== prevCancelSeqRef.current) {
      prevCancelSeqRef.current = cancelToolSeq;
      if (activeTool !== null) {
        handleExitTool();
      }
    }
  }, [cancelToolSeq, activeTool, handleExitTool]);

  // Collapse back to the slim Stage-1 pill whenever user clicks a different face/edge/part
  useEffect(() => {
    if (liveAppliedRef.current && preLiveCodeRef.current !== null) {
      onRevertPreviewCode?.(preLiveCodeRef.current);
    }
    preLiveCodeRef.current = null;
    liveAppliedRef.current = false;
    liveCalleeRef.current = null;
    setLiveApplied(false);
    setLivePreview(false);
    setHoleRefEdges([]);
    onToggleHolePickingRefEdge?.(false);

    setActiveTool(null);
    if (!selection) {
      setHolePosState(null);
      onHolePreviewChange?.(null);
      return;
    }

    // Default to resilient Smart selector (exact clicked hitPoint) so editing targets the
    // exact face or edge the user clicked; semantic (top/front/vertical) stays 1-click away.
    if (smartSelector) {
      setSelectorMode('smart');
    } else if (selection.semanticSelector) {
      setSelectorMode('semantic');
    } else {
      setSelectorMode('exact');
    }
    setHolePosState(defaultHolePos);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionKey]);

  // Open tool strip directly when triggered via hotkey (F, K, H, E) — seq-tracked so re-trigger ALWAYS works
  // and stale forcedAction never spuriously re-opens on subsequent selection changes!
  const forcedActionKey = !forcedAction
    ? 'none'
    : typeof forcedAction === 'string'
      ? forcedAction
      : `${forcedAction.action}:${forcedAction.seq}`;
  const lastHandledForcedKeyRef = useRef<string>('none');
  useEffect(() => {
    if (forcedActionKey === 'none') {
      lastHandledForcedKeyRef.current = 'none';
      return;
    }
    const action = unwrapForcedAction(forcedAction);
    if (!action || !selection) return;
    if (forcedActionKey === lastHandledForcedKeyRef.current) return;
    lastHandledForcedKeyRef.current = forcedActionKey;

    if (liveAppliedRef.current && preLiveCodeRef.current !== null) {
      onRevertPreviewCode?.(preLiveCodeRef.current);
    }
    preLiveCodeRef.current = null;
    liveAppliedRef.current = false;
    liveCalleeRef.current = null;
    setLiveApplied(false);
    setLivePreview(false);
    setActiveTool(action);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [forcedActionKey, selectionKey]);

  // Sync external drag/click hole placement updates from Viewport3D
  const prevHolePointSeqRef = useRef<number>(externalHolePoint?.seq ?? -1);
  useEffect(() => {
    if (
      !externalHolePoint ||
      externalHolePoint.seq === prevHolePointSeqRef.current ||
      activeTool !== 'hole' ||
      !holeFaceBasis
    ) {
      return;
    }
    prevHolePointSeqRef.current = externalHolePoint.seq;

    const [rawU, rawV] = projectWorldToFaceUV(externalHolePoint.point, holeFaceBasis);
    const u = round2(rawU);
    const v = round2(rawV);
    const onPlane = faceUVToWorld(u, v, holeFaceBasis);

    setHolePosState({
      key: selectionKey,
      point: onPlane,
      offsetU: u,
      offsetV: v,
      snapKind: externalHolePoint.snapKind,
      snapLabel: externalHolePoint.snapLabel,
      snapAnchor: externalHolePoint.snapAnchor,
      snapRadiusMm: externalHolePoint.snapRadiusMm,
    });

    // Keep any displayed reference-edge distances live while dragging in 3D
    setHoleRefEdges((prev) =>
      prev.length === 0
        ? prev
        : prev.map((edge) => ({
            ...edge,
            distanceMm: round2(projectPointOntoRefEdge(onPlane, edge).signedDistanceMm),
          }))
    );
  }, [externalHolePoint, activeTool, holeFaceBasis, selectionKey]);

  // Sync reference-edge clicks from Viewport3D into up to 2 ref edge constraints
  const prevRefEdgeSeqRef = useRef<number>(externalRefEdgePick?.seq ?? -1);
  useEffect(() => {
    if (
      !externalRefEdgePick ||
      externalRefEdgePick.seq === prevRefEdgeSeqRef.current ||
      activeTool !== 'hole' ||
      !holeFaceBasis ||
      !holeFaceFeatures
    ) {
      return;
    }
    prevRefEdgeSeqRef.current = externalRefEdgePick.seq;

    const linearEdge = holeFaceFeatures.linearEdges.find(
      (e) => e.edgeIndex === externalRefEdgePick.edgeIndex
    );
    if (!linearEdge) return;

    const curPoint = activeHolePos?.point ?? holeFaceBasis.origin;
    setHoleRefEdges((prev) => {
      const existingIdx = prev.findIndex((r) => r.edgeIndex === linearEdge.edgeIndex);
      if (existingIdx >= 0) {
        const refreshed = makeRefEdgeConstraint(linearEdge, curPoint, prev[existingIdx].label);
        const copy = prev.slice();
        copy[existingIdx] = { ...refreshed, distanceMm: round2(refreshed.distanceMm) };
        return copy;
      }
      const nextSlot = prev.length >= 2 ? 1 : prev.length;
      const constraint = makeRefEdgeConstraint(
        linearEdge,
        curPoint,
        `E${nextSlot + 1} (#${linearEdge.edgeIndex})`
      );
      const rounded = { ...constraint, distanceMm: round2(constraint.distanceMm) };
      const next = prev.length >= 2 ? [prev[0], rounded] : [...prev, rounded];
      if (next.length >= 2) {
        onToggleHolePickingRefEdge?.(false);
      }
      return next;
    });
    setHoleCoordMode('edges');
  }, [
    externalRefEdgePick,
    activeTool,
    holeFaceBasis,
    holeFaceFeatures,
    activeHolePos,
    onToggleHolePickingRefEdge,
  ]);

  // Helper setters for Hole UV / World XYZ / Reference Edge edits
  const updateHoleFromUV = useCallback(
    (nextU: number, nextV: number, forceCenter = false) => {
      if (!holeFaceBasis) return;
      const u = forceCenter ? 0 : round2(nextU);
      const v = forceCenter ? 0 : round2(nextV);
      const pt = forceCenter ? holeFaceBasis.origin : faceUVToWorld(u, v, holeFaceBasis);
      const isCenter = Math.hypot(u, v) < 1e-4;
      setHolePosState({
        key: selectionKey,
        point: pt,
        offsetU: u,
        offsetV: v,
        snapKind: isCenter ? 'face-center' : 'none',
        snapLabel: isCenter ? 'Face Center' : undefined,
        snapAnchor: isCenter ? holeFaceBasis.origin : undefined,
      });
      setHoleRefEdges((prev) =>
        prev.length === 0
          ? prev
          : prev.map((edge) => ({
              ...edge,
              distanceMm: round2(projectPointOntoRefEdge(pt, edge).signedDistanceMm),
            }))
      );
    },
    [holeFaceBasis, selectionKey]
  );

  const updateHoleFromWorldAxis = useCallback(
    (axisIndex: 0 | 1 | 2, axisVal: number) => {
      if (!holeFaceBasis || !Number.isFinite(axisVal)) return;
      const cur = activeHolePos?.point ?? holeFaceBasis.origin;
      const candidate: [number, number, number] = [cur[0], cur[1], cur[2]];
      candidate[axisIndex] = axisVal;
      const [rawU, rawV] = projectWorldToFaceUV(candidate, holeFaceBasis);
      updateHoleFromUV(rawU, rawV);
    },
    [holeFaceBasis, activeHolePos, updateHoleFromUV]
  );

  const updateHoleRefEdgeDistance = useCallback(
    (edgeIdxInList: number, nextDistanceMm: number) => {
      if (!holeFaceBasis || !Number.isFinite(nextDistanceMm)) return;
      const fallbackPt = activeHolePos?.point ?? holeFaceBasis.origin;
      const nextRefs = holeRefEdges.map((r, i) =>
        i === edgeIdxInList ? { ...r, distanceMm: round2(nextDistanceMm) } : r
      );
      const solved = solvePointFromRefEdges(nextRefs, holeFaceBasis, fallbackPt);
      const [rawU, rawV] = projectWorldToFaceUV(solved, holeFaceBasis);
      setHoleRefEdges(nextRefs);
      setHolePosState({
        key: selectionKey,
        point: solved,
        offsetU: round2(rawU),
        offsetV: round2(rawV),
        snapKind: 'none',
      });
    },
    [holeFaceBasis, activeHolePos, holeRefEdges, selectionKey]
  );

  // Emit live HolePreviewState into Viewport3D whenever activeTool === 'hole' on a face
  useEffect(() => {
    if (
      activeTool !== 'hole' ||
      !selection ||
      selection.kind !== 'face' ||
      !selection.face ||
      !holeFaceBasis ||
      !activeHolePos
    ) {
      onHolePreviewChange?.(null);
      return;
    }

    const previewDepth =
      holeThrough && selectedPart
        ? computeThroughExitDepth(activeHolePos.point, holeFaceBasis.normal, selectedPart)
        : Math.max(0.5, holeDepth);

    onHolePreviewChange?.({
      active: true,
      partId: selection.partId,
      partName: selection.partName,
      faceIndex: selection.face.index,
      entryPoint: activeHolePos.point,
      normal: holeFaceBasis.normal,
      uAxis: holeFaceBasis.uAxis,
      vAxis: holeFaceBasis.vAxis,
      faceOrigin: holeFaceBasis.origin,
      offsetU: activeHolePos.offsetU,
      offsetV: activeHolePos.offsetV,
      style: holeStyle,
      diameterMm: holeDiameter,
      through: holeThrough,
      depthMm: previewDepth,
      counterboreD: holeStyle === 'counterbore' ? cbDiameter : undefined,
      counterboreDepth: holeStyle === 'counterbore' ? cbDepth : undefined,
      countersinkD: holeStyle === 'countersink' ? csDiameter : undefined,
      countersinkAngle: holeStyle === 'countersink' ? csAngle : undefined,
      tipAngleDeg: !holeThrough && holeTipAngle === '118' ? 118 : undefined,
      snapKind: activeHolePos.snapKind,
      snapLabel: activeHolePos.snapLabel,
      snapAnchor: activeHolePos.snapAnchor,
      snapRadiusMm: activeHolePos.snapRadiusMm,
      refEdges: holeRefEdges.length > 0 ? holeRefEdges : undefined,
    });
  }, [
    activeTool,
    selection,
    holeFaceBasis,
    activeHolePos,
    selectedPart,
    holeStyle,
    holeDiameter,
    holeThrough,
    holeDepth,
    cbDiameter,
    cbDepth,
    csDiameter,
    csAngle,
    holeTipAngle,
    holeRefEdges,
    onHolePreviewChange,
  ]);

  const availableModes = useMemo<SelectorMode[]>(() => {
    if (!selection || selection.kind === 'part') return [];
    const modes: SelectorMode[] = [];
    if (selection.semanticSelector) modes.push('semantic');
    if (smartSelector) modes.push('smart');
    if (exactSelector) modes.push('exact');
    return modes;
  }, [selection, smartSelector, exactSelector]);

  const cycleSelectorMode = () => {
    if (availableModes.length <= 1) return;
    const idx = availableModes.indexOf(selectorMode);
    setSelectorMode(availableModes[(idx + 1) % availableModes.length]);
  };

  const activeSelector = useMemo(() => {
    if (!selection) return '';
    if (selection.kind === 'part') return 'all';
    if (selectorMode === 'semantic' && selection.semanticSelector) {
      return selection.semanticSelector;
    }
    if (selectorMode === 'smart' && smartSelector) return smartSelector;
    return exactSelector || selection.suggestedSelector;
  }, [selection, selectorMode, smartSelector, exactSelector]);

  const shortSelectorLabel = useMemo(() => {
    if (!selection) return '';
    if (selection.kind === 'part') return selection.partName;
    if (selection.kind === 'edge' && selection.isChain) {
      const n = 1 + (selection.extraEdges?.length ?? 0);
      return `${selection.partName} · chain (${n}E)`;
    }
    if (selection.kind === 'edge' && selection.extraEdges && selection.extraEdges.length > 0) {
      return `${selection.partName} · ${1 + selection.extraEdges.length} edges`;
    }
    if (selection.kind === 'face' && selection.extraFaces && selection.extraFaces.length > 0) {
      return `${selection.partName} · ${1 + selection.extraFaces.length} faces`;
    }
    if (selectorMode === 'semantic' && selection.semanticSelector) {
      return `${selection.partName} · ${selection.semanticSelector}`;
    }
    if (selectorMode === 'smart') {
      return `${selection.partName} · ${selection.kind} (smart)`;
    }
    return `${selection.partName} · ${exactSelector}`;
  }, [selection, selectorMode, exactSelector]);

  // Compute current pipe command when in Stage 2
  const currentPipe = useMemo<{ callee: string; pipeCall: string } | null>(() => {
    if (!selection || !activeTool) return null;
    switch (activeTool) {
      case 'fillet':
        if (variableFillet) {
          return {
            callee: 'fillet',
            pipeCall: `fillet(edges: ${activeSelector}, r_start: ${fmtNum(filletRadius)}mm, r_end: ${fmtNum(filletEndRadius)}mm)`,
          };
        }
        return {
          callee: 'fillet',
          pipeCall: `fillet(edges: ${activeSelector}, r: ${fmtNum(filletRadius)}mm)`,
        };
      case 'chamfer':
        return {
          callee: 'chamfer',
          pipeCall: `chamfer(edges: ${activeSelector}, d: ${fmtNum(chamferDist)}mm)`,
        };
      case 'extrude':
        return {
          callee: 'extrude_face',
          pipeCall: `extrude_face(face: ${activeSelector}, distance: ${fmtNum(extrudeDistance)}mm)`,
        };
      case 'shell':
        return {
          callee: 'shell',
          pipeCall: `shell(thickness: ${fmtNum(shellThickness)}mm, open: ${activeSelector})`,
        };
      case 'hole': {
        const isAtFaceCenter =
          !activeHolePos || Math.hypot(activeHolePos.offsetU, activeHolePos.offsetV) < 1e-3;
        let pipeCall = formatHolePipeCall({
          standardId: holeStandardId,
          style: holeStyle,
          fit: holeFitClass,
          diameterMm: holeDiameter,
          face: activeSelector,
          at: isAtFaceCenter ? undefined : activeHolePos.point,
          through: holeThrough,
          depthMm: holeDepth,
          counterboreD: holeStyle === 'counterbore' ? cbDiameter : undefined,
          counterboreDepth: holeStyle === 'counterbore' ? cbDepth : undefined,
          countersinkD: holeStyle === 'countersink' ? csDiameter : undefined,
          countersinkAngle: holeStyle === 'countersink' ? csAngle : undefined,
        });
        if (!holeThrough && holeTipAngle === '118' && pipeCall.endsWith(')')) {
          pipeCall = `${pipeCall.slice(0, -1)}, tip_angle: 118)`;
        }
        return {
          callee: 'hole',
          pipeCall,
        };
      }
      case 'boolean':
        if (!booleanTarget) return null;
        return { callee: booleanOp, pipeCall: `${booleanOp}(${booleanTarget})` };
      case 'pattern':
        if (patternKind === 'grid') {
          return {
            callee: 'grid_pattern',
            pipeCall: `grid_pattern(cols: ${Math.max(1, Math.round(gridCols))}, rows: ${Math.max(1, Math.round(gridRows))}, dx: ${fmtNum(gridDx)}mm, dy: ${fmtNum(gridDy)}mm)`,
          };
        }
        return patternKind === 'linear'
          ? {
              callee: 'linear_pattern',
              pipeCall: `linear_pattern(count: ${Math.max(2, Math.round(linearCount))}, dx: ${fmtNum(linearDx)}mm)`,
            }
          : {
              callee: 'polar_pattern',
              pipeCall: `polar_pattern(count: ${Math.max(2, Math.round(polarCount))}, radius: ${fmtNum(polarRadius)}mm)`,
            };
      default:
        return null;
    }
  }, [
    selection,
    activeTool,
    activeSelector,
    filletRadius,
    variableFillet,
    filletEndRadius,
    chamferDist,
    extrudeDistance,
    shellThickness,
    holeStandardId,
    holeStyle,
    holeFitClass,
    holeDiameter,
    activeHolePos,
    holeThrough,
    holeDepth,
    holeTipAngle,
    cbDiameter,
    cbDepth,
    csDiameter,
    csAngle,
    booleanTarget,
    booleanOp,
    patternKind,
    linearCount,
    linearDx,
    polarCount,
    polarRadius,
    gridCols,
    gridRows,
    gridDx,
    gridDy,
  ]);

  // Live preview upsert when enabled — snapshots preLiveCodeRef so switching ops or cancelling never leaks duplicates!
  useEffect(() => {
    if (!livePreview) {
      if (liveAppliedRef.current && preLiveCodeRef.current !== null) {
        onRevertPreviewCode?.(preLiveCodeRef.current);
        preLiveCodeRef.current = null;
        liveAppliedRef.current = false;
        liveCalleeRef.current = null;
        setLiveApplied(false);
      }
      return;
    }
    if (!selection || !currentPipe) return;

    if (sourceCodeRef.current !== undefined && onPreviewCode) {
      if (preLiveCodeRef.current === null) {
        preLiveCodeRef.current = sourceCodeRef.current;
      }
      const { code: previewCode } = appendPipeOperation(
        preLiveCodeRef.current,
        currentPipe.pipeCall,
        selection.partName
      );
      onPreviewCode(previewCode);
      liveAppliedRef.current = true;
      liveCalleeRef.current = currentPipe.callee;
      if (!liveApplied) setLiveApplied(true);
      return;
    }

    const canUpsert = liveAppliedRef.current && liveCalleeRef.current === currentPipe.callee;
    onApplyPipe(currentPipe.callee, currentPipe.pipeCall, selection.partName, canUpsert, true);
    liveAppliedRef.current = true;
    liveCalleeRef.current = currentPipe.callee;
    if (!liveApplied) setLiveApplied(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [livePreview, currentPipe?.pipeCall]);

  const handleApply = () => {
    if (!selection || !currentPipe) return;
    const baseSnapshot = preLiveCodeRef.current;
    if (baseSnapshot !== null && liveAppliedRef.current && onCommitFromSnapshot) {
      const { code: finalCode, insertedSpan } = appendPipeOperation(
        baseSnapshot,
        currentPipe.pipeCall,
        selection.partName
      );
      preLiveCodeRef.current = null;
      liveAppliedRef.current = false;
      liveCalleeRef.current = null;
      setLivePreview(false);
      setLiveApplied(false);
      setActiveTool(null);
      onToggleHolePickingRefEdge?.(false);
      onHolePreviewChange?.(null);
      onCommitFromSnapshot(
        baseSnapshot,
        finalCode,
        `Applied |> ${currentPipe.pipeCall}`,
        insertedSpan
      );
      return;
    }
    const wasUpsert = liveAppliedRef.current && liveCalleeRef.current === currentPipe.callee;
    preLiveCodeRef.current = null;
    liveAppliedRef.current = false;
    liveCalleeRef.current = null;
    setLivePreview(false);
    setLiveApplied(false);
    setActiveTool(null);
    onToggleHolePickingRefEdge?.(false);
    onHolePreviewChange?.(null);
    onApplyPipe(currentPipe.callee, currentPipe.pipeCall, selection.partName, wasUpsert, false);
  };

  // =========================================================================
  // STATE 0: Nothing selected — Compact Custom Design Command Dock
  // =========================================================================
  if (!selection) {
    return (
      <div className="forma-action-bar-wrap" style={wrapStyle}>
        <div style={pillStyle}>
          {onStartSketch && (
            <>
              <button
                type="button"
                className="forma-btn forma-btn--primary forma-btn--xs"
                style={{ borderRadius: 999, padding: '4px 10px' }}
                onClick={() => onStartSketch(sketchPlane)}
                title={`Start 2D Sketch on ${sketchPlane} plane (S)`}
              >
                <Pencil size={12} />
                <span>Sketch</span>
                <kbd className="forma-kbd">S</kbd>
              </button>

              <div style={{ display: 'inline-flex', gap: 2 }}>
                {(['XY', 'XZ', 'YZ'] as CardinalPlane[]).map((p) => (
                  <button
                    key={p}
                    type="button"
                    className={`forma-btn forma-btn--xs ${sketchPlane === p ? 'forma-btn--active' : 'forma-btn--ghost'}`}
                    style={{ borderRadius: 999, padding: '2px 6px', fontSize: 10.5 }}
                    onClick={() => setSketchPlane(p)}
                    title={`Sketch on ${p} plane`}
                  >
                    {p}
                  </button>
                ))}
              </div>
              <div style={dividerStyle} />
            </>
          )}

          <button
            type="button"
            className="forma-btn forma-btn--ghost forma-btn--xs"
            style={{ borderRadius: 999 }}
            onClick={() => onInsertPrimitive('box_part', 'box(40mm, 30mm, 15mm)')}
            title="Add 40×30×15mm box"
          >
            <Box size={12} />
            <span>Box</span>
          </button>
          <button
            type="button"
            className="forma-btn forma-btn--ghost forma-btn--xs"
            style={{ borderRadius: 999 }}
            onClick={() => onInsertPrimitive('cyl_part', 'cylinder(d: 24mm, h: 30mm)')}
            title="Add Ø24×30mm cylinder"
          >
            <Cylinder size={12} />
            <span>Cyl</span>
          </button>
          <button
            type="button"
            className="forma-btn forma-btn--ghost forma-btn--xs"
            style={{ borderRadius: 999 }}
            onClick={() => onInsertPrimitive('sphere_part', 'sphere(d: 28mm) |> translate(z: 14mm)')}
            title="Add Ø28mm sphere"
          >
            <Circle size={12} />
            <span>Sphere</span>
          </button>
          <button
            type="button"
            className="forma-btn forma-btn--ghost forma-btn--xs"
            style={{ borderRadius: 999 }}
            onClick={() =>
              onInsertPrimitive('hex_part', 'polygon(sides: 6, r: 16mm) |> extrude(h: 12mm)')
            }
            title="Add extruded hex prism"
          >
            <Hexagon size={12} />
            <span>Hex</span>
          </button>

          {onImportStepClick && (
            <>
              <div style={dividerStyle} />
              <button
                type="button"
                className="forma-btn forma-btn--ghost forma-btn--xs"
                style={{ borderRadius: 999 }}
                onClick={onImportStepClick}
                title="Import external STEP CAD file (.step / .stp)"
              >
                <Upload size={12} />
                <span>STEP</span>
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  // =========================================================================
  // STAGE 1: Slim 36px Context Mini-Pill (Zero Viewport Obstruction!)
  // =========================================================================
  if (activeTool === null) {
    const isPart = selection.kind === 'part';
    const isEdge = selection.kind === 'edge';
    const isFace = selection.kind === 'face';

    return (
      <div className="forma-action-bar-wrap" style={wrapStyle}>
        <div
          style={{
            ...pillStyle,
            borderColor: isPart
              ? 'rgba(79, 142, 247, 0.36)'
              : 'rgba(245, 158, 11, 0.36)',
          }}
        >
          {/* Compact clickable selection badge (click to cycle Semantic / Smart / Exact) */}
          <button
            type="button"
            onClick={cycleSelectorMode}
            disabled={availableModes.length <= 1}
            title={
              availableModes.length > 1
                ? `Selector: ${activeSelector} (click to cycle ${availableModes.join(' / ')})`
                : `Selected: ${selection.partName}`
            }
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '3px 8px',
              borderRadius: 999,
              border: 'none',
              background: isPart ? 'rgba(79,142,247,0.16)' : 'rgba(245,158,11,0.16)',
              color: isPart ? '#93c5fd' : '#fcd34d',
              fontFamily: 'JetBrains Mono, monospace',
              fontSize: 11,
              fontWeight: 600,
              cursor: availableModes.length > 1 ? 'pointer' : 'default',
            }}
          >
            <span
              style={{
                width: 6,
                height: 6,
                borderRadius: '50%',
                background: isPart ? '#4f8ef7' : '#f59e0b',
              }}
            />
            <span>{shortSelectorLabel}</span>
          </button>

          <div style={dividerStyle} />

          {/* Edge quick tools */}
          {isEdge && (
            <>
              <button
                type="button"
                className="forma-btn forma-btn--ghost forma-btn--xs"
                style={{ borderRadius: 999 }}
                onClick={() => {
                  setActiveTool('fillet');
                  onToggleGizmo?.('fillet');
                }}
                title="Fillet edge(s) or drag the 3D cyan radius handle (F · Shift+Click more edges · Double-Click loop)"
              >
                <Sparkles size={12} />
                <span>Fillet</span>
                <kbd className="forma-kbd">F</kbd>
              </button>
              <button
                type="button"
                className="forma-btn forma-btn--ghost forma-btn--xs"
                style={{ borderRadius: 999 }}
                onClick={() => {
                  setActiveTool('chamfer');
                  onToggleGizmo?.('chamfer');
                }}
                title="Chamfer edge(s) or drag the 3D amber bevel handle (K)"
              >
                <span>Chamfer</span>
                <kbd className="forma-kbd">K</kbd>
              </button>
            </>
          )}

          {/* Face quick tools */}
          {isFace && (
            <>
              {onStartSketch && isPlanarFace(selection) && (
                <button
                  type="button"
                  className="forma-btn forma-btn--primary forma-btn--xs"
                  style={{ borderRadius: 999, padding: '3px 9px' }}
                  onClick={() => onStartSketch('face')}
                  title="Sketch 2D profile directly on this face (S)"
                >
                  <Pencil size={11} />
                  <span>Sketch</span>
                  <kbd className="forma-kbd">S</kbd>
                </button>
              )}
              <button
                type="button"
                className="forma-btn forma-btn--ghost forma-btn--xs"
                style={{ borderRadius: 999 }}
                onClick={() => setActiveTool('extrude')}
              >
                <ArrowUpDown size={11} />
                <span>Push/Pull</span>
                <kbd className="forma-kbd">E</kbd>
              </button>
              <button
                type="button"
                className="forma-btn forma-btn--ghost forma-btn--xs"
                style={{ borderRadius: 999 }}
                onClick={() => setActiveTool('hole')}
              >
                <span>Hole</span>
                <kbd className="forma-kbd">H</kbd>
              </button>
              <button
                type="button"
                className="forma-btn forma-btn--ghost forma-btn--xs"
                style={{ borderRadius: 999 }}
                onClick={() => setActiveTool('shell')}
              >
                <span>Shell</span>
              </button>
              <button
                type="button"
                className="forma-btn forma-btn--ghost forma-btn--xs"
                style={{ borderRadius: 999 }}
                onClick={() => setActiveTool('fillet')}
              >
                <span>Fillet</span>
                <kbd className="forma-kbd">F</kbd>
              </button>
              <button
                type="button"
                className="forma-btn forma-btn--ghost forma-btn--xs"
                style={{ borderRadius: 999 }}
                onClick={() => setActiveTool('chamfer')}
              >
                <span>Chamfer</span>
                <kbd className="forma-kbd">K</kbd>
              </button>
            </>
          )}

          {/* Part quick tools */}
          {isPart && (
            <>
              {onToggleGizmo && (
                <>
                  <button
                    type="button"
                    className={`forma-btn forma-btn--xs ${gizmoMode === 'translate' ? 'forma-btn--primary' : 'forma-btn--ghost'}`}
                    style={{ borderRadius: 999 }}
                    onClick={() =>
                      onToggleGizmo(gizmoMode === 'translate' ? 'none' : 'translate')
                    }
                  >
                    <Move size={11} />
                    <span>Move</span>
                    <kbd className="forma-kbd">G</kbd>
                  </button>
                  <button
                    type="button"
                    className={`forma-btn forma-btn--xs ${gizmoMode === 'rotate' ? 'forma-btn--primary' : 'forma-btn--ghost'}`}
                    style={{ borderRadius: 999 }}
                    onClick={() =>
                      onToggleGizmo(gizmoMode === 'rotate' ? 'none' : 'rotate')
                    }
                  >
                    <RotateCw size={11} />
                    <span>Rotate</span>
                    <kbd className="forma-kbd">R</kbd>
                  </button>
                </>
              )}
              {onDuplicatePart && (
                <button
                  type="button"
                  className="forma-btn forma-btn--ghost forma-btn--xs"
                  style={{ borderRadius: 999 }}
                  onClick={() => onDuplicatePart(selection.partName)}
                  title="Duplicate part (⌘D)"
                >
                  <Copy size={11} />
                  <span>Copy</span>
                  <kbd className="forma-kbd">⌘D</kbd>
                </button>
              )}
              {onMirrorPart && (
                <button
                  type="button"
                  className="forma-btn forma-btn--ghost forma-btn--xs"
                  style={{ borderRadius: 999 }}
                  onClick={() => setActiveTool('mirror')}
                  title="Mirror part across YZ / XZ / XY plane"
                >
                  <FlipHorizontal2 size={11} />
                  <span>Mirror</span>
                </button>
              )}
              {hasMultipleParts && onMateParts && (
                <button
                  type="button"
                  className="forma-btn forma-btn--ghost forma-btn--xs"
                  style={{ borderRadius: 999 }}
                  onClick={() => setActiveTool('mate')}
                  title="Snap / Mate this part onto another part"
                >
                  <Link2 size={11} />
                  <span>Mate</span>
                </button>
              )}
              {hasMultipleParts && (
                <button
                  type="button"
                  className="forma-btn forma-btn--ghost forma-btn--xs"
                  style={{ borderRadius: 999 }}
                  onClick={() => setActiveTool('boolean')}
                  title="Boolean union, cut, or intersect with another part"
                >
                  <span>Bool</span>
                </button>
              )}
              <button
                type="button"
                className="forma-btn forma-btn--ghost forma-btn--xs"
                style={{ borderRadius: 999 }}
                onClick={() => setActiveTool('pattern')}
                title="Linear, polar, or 2D grid pattern"
              >
                <span>Array</span>
              </button>
              <button
                type="button"
                className="forma-btn forma-btn--ghost forma-btn--xs"
                style={{ borderRadius: 999 }}
                onClick={() => setActiveTool('fillet')}
                title="Fillet edges (F)"
              >
                <span>Fillet</span>
              </button>
              <button
                type="button"
                className="forma-btn forma-btn--ghost forma-btn--xs"
                style={{ borderRadius: 999 }}
                onClick={() => setActiveTool('color')}
                title="Set anodized part color"
              >
                <Palette size={11} />
              </button>
            </>
          )}

          <div style={dividerStyle} />

          <button
            type="button"
            className="forma-btn forma-btn--ghost forma-btn--xs"
            style={{ borderRadius: 999, padding: '3px 5px' }}
            onClick={onClearSelection}
            title="Clear selection (Esc)"
            aria-label="Clear selection"
          >
            <X size={13} />
          </button>
        </div>
      </div>
    );
  }

  // =========================================================================
  // STAGE 2: Compact Inline Parameter Strip (Only After Choosing Tool!)
  // =========================================================================
  const showHolePrecisionRow =
    activeTool === 'hole' && selection.kind === 'face' && Boolean(holeFaceBasis && activeHolePos);

  return (
    <div
      className="forma-action-bar-wrap"
      style={{
        ...wrapStyle,
        flexDirection: 'column',
        alignItems: 'center',
        gap: 5,
      }}
    >
      {/* Row 2 (above main bar): Hole Precision Positioning Strip (UV / XYZ / Ref Edges + Snap Status) */}
      {showHolePrecisionRow && activeHolePos && (
        <div
          style={{
            ...pillStyle,
            borderColor: holePickingRefEdge
              ? 'rgba(245, 158, 11, 0.55)'
              : 'rgba(56, 189, 248, 0.36)',
            padding: '3px 8px',
            gap: 5,
          }}
        >
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
            {HOLE_COORD_MODES.map((m) => (
              <button
                key={m.id}
                type="button"
                className={`forma-btn forma-btn--xs ${holeCoordMode === m.id ? 'forma-btn--active' : 'forma-btn--ghost'}`}
                style={{ borderRadius: 999, padding: '2px 7px', fontSize: 10 }}
                onClick={() => {
                  setHoleCoordMode(m.id);
                  if (m.id !== 'edges' && holePickingRefEdge) {
                    onToggleHolePickingRefEdge?.(false);
                  }
                }}
                title={m.title}
              >
                {m.label}
              </button>
            ))}
          </div>

          <div style={dividerStyle} />

          {holeCoordMode === 'uv' && (
            <>
              <span style={{ fontSize: 10.5, color: '#38bdf8', fontFamily: 'JetBrains Mono, monospace' }}>U</span>
              <input
                type="number"
                step={0.5}
                value={activeHolePos.offsetU}
                onChange={(e) => {
                  const v = parseFloat(e.target.value);
                  if (Number.isFinite(v)) updateHoleFromUV(v, activeHolePos.offsetV);
                }}
                style={{ ...miniInputStyle, width: 52 }}
                title="Face-local U offset from face centroid (mm)"
              />
              <span style={{ fontSize: 10.5, color: '#34d399', fontFamily: 'JetBrains Mono, monospace' }}>V</span>
              <input
                type="number"
                step={0.5}
                value={activeHolePos.offsetV}
                onChange={(e) => {
                  const v = parseFloat(e.target.value);
                  if (Number.isFinite(v)) updateHoleFromUV(activeHolePos.offsetU, v);
                }}
                style={{ ...miniInputStyle, width: 52 }}
                title="Face-local V offset from face centroid (mm)"
              />
              <span style={{ fontSize: 10, color: '#64748b' }}>mm</span>
              <button
                type="button"
                className={`forma-btn forma-btn--xs ${
                  Math.hypot(activeHolePos.offsetU, activeHolePos.offsetV) < 1e-3
                    ? 'forma-btn--active'
                    : 'forma-btn--ghost'
                }`}
                style={{ borderRadius: 999, padding: '2px 7px', fontSize: 10 }}
                onClick={() => updateHoleFromUV(0, 0, true)}
                title="Reset hole center to face centroid (0, 0)"
              >
                <Crosshair size={10} />
                <span>Center</span>
              </button>
            </>
          )}

          {holeCoordMode === 'world' && (
            <>
              {(['X', 'Y', 'Z'] as const).map((axisLabel, axisIdx) => (
                <React.Fragment key={axisLabel}>
                  <span
                    style={{
                      fontSize: 10.5,
                      color: axisIdx === 0 ? '#f87171' : axisIdx === 1 ? '#4ade80' : '#60a5fa',
                      fontFamily: 'JetBrains Mono, monospace',
                    }}
                  >
                    {axisLabel}
                  </span>
                  <input
                    type="number"
                    step={0.5}
                    value={round2(activeHolePos.point[axisIdx])}
                    onChange={(e) => {
                      const v = parseFloat(e.target.value);
                      if (Number.isFinite(v)) {
                        updateHoleFromWorldAxis(axisIdx as 0 | 1 | 2, v);
                      }
                    }}
                    style={{ ...miniInputStyle, width: 50 }}
                    title={`World ${axisLabel} coordinate projected onto face plane (mm)`}
                  />
                </React.Fragment>
              ))}
              <span style={{ fontSize: 10, color: '#64748b' }}>mm</span>
            </>
          )}

          {holeCoordMode === 'edges' && (
            <>
              <button
                type="button"
                className={`forma-btn forma-btn--xs ${holePickingRefEdge ? 'forma-btn--primary' : 'forma-btn--ghost'}`}
                style={{ borderRadius: 999, padding: '2px 8px', fontSize: 10 }}
                onClick={() => onToggleHolePickingRefEdge?.(!holePickingRefEdge)}
                title={
                  holePickingRefEdge
                    ? 'Click a straight edge on this face in 3D (click again to cancel)'
                    : 'Pick up to 2 reference edges on this face in 3D'
                }
              >
                <Ruler size={10} />
                <span>{holePickingRefEdge ? 'Picking Edge…' : '+ Ref Edge'}</span>
              </button>

              {holeRefEdges.length === 0 ? (
                <span style={{ fontSize: 10, color: '#94a3b8' }}>
                  Click up to 2 face edges in 3D
                </span>
              ) : (
                <>
                  {holeRefEdges.map((edge, idx) => (
                    <React.Fragment key={edge.edgeIndex}>
                      <span
                        style={{
                          fontSize: 10.5,
                          color: '#fcd34d',
                          fontFamily: 'JetBrains Mono, monospace',
                        }}
                        title={edge.label}
                      >
                        d{idx + 1}
                      </span>
                      <input
                        type="number"
                        step={0.5}
                        value={round2(edge.distanceMm)}
                        onChange={(e) => {
                          const v = parseFloat(e.target.value);
                          if (Number.isFinite(v)) updateHoleRefEdgeDistance(idx, v);
                        }}
                        style={{ ...miniInputStyle, width: 48 }}
                        title={`Perpendicular distance from ${edge.label} (mm)`}
                      />
                    </React.Fragment>
                  ))}
                  <span style={{ fontSize: 10, color: '#64748b' }}>mm</span>
                  <button
                    type="button"
                    className="forma-btn forma-btn--ghost forma-btn--xs"
                    style={{ borderRadius: 999, padding: '2px 6px', fontSize: 10 }}
                    onClick={() => {
                      setHoleRefEdges([]);
                      onToggleHolePickingRefEdge?.(false);
                    }}
                    title="Clear all reference edges"
                  >
                    Clear
                  </button>
                </>
              )}
            </>
          )}

          <div style={dividerStyle} />

          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              padding: '2px 6px',
              borderRadius: 999,
              background:
                activeHolePos.snapKind === 'concentric'
                  ? 'rgba(16, 185, 129, 0.16)'
                  : activeHolePos.snapKind === 'face-center'
                    ? 'rgba(56, 189, 248, 0.14)'
                    : 'rgba(255, 255, 255, 0.05)',
              color:
                activeHolePos.snapKind === 'concentric'
                  ? '#6ee7b7'
                  : activeHolePos.snapKind === 'face-center'
                    ? '#7dd3fc'
                    : '#94a3b8',
              fontFamily: 'JetBrains Mono, monospace',
              fontSize: 10,
            }}
            title="Drag the 3D hole ghost directly on the face (Shift for 0.1mm fine snap)"
          >
            {activeHolePos.snapLabel || 'Drag on face'}
          </span>
        </div>
      )}

      <div
        style={{
          ...pillStyle,
          borderColor: 'rgba(79, 142, 247, 0.42)',
          padding: '4px 8px',
          gap: 5,
        }}
      >
        <button
          type="button"
          className="forma-btn forma-btn--ghost forma-btn--xs"
          style={{ borderRadius: 999, padding: '2px 5px' }}
          onClick={handleExitTool}
          title="Back to tool strip (Esc)"
        >
          <ArrowLeft size={12} />
        </button>

        <span
          style={{
            fontFamily: 'JetBrains Mono, monospace',
            fontSize: 11,
            fontWeight: 600,
            color: '#93c5fd',
            textTransform: 'capitalize',
          }}
        >
          {activeTool === 'extrude' ? 'Push/Pull' : activeTool}
        </span>

        {availableModes.length > 1 && activeTool !== 'color' && activeTool !== 'boolean' && activeTool !== 'pattern' && (
          <button
            type="button"
            onClick={cycleSelectorMode}
            title={`Target: ${activeSelector} (click to switch selector)`}
            style={{
              padding: '2px 6px',
              borderRadius: 999,
              border: '1px solid rgba(245,158,11,0.35)',
              background: 'rgba(245,158,11,0.12)',
              color: '#fcd34d',
              fontSize: 10.5,
              fontFamily: 'JetBrains Mono, monospace',
              cursor: 'pointer',
            }}
          >
            {selectorMode === 'semantic' && selection.semanticSelector
              ? selection.semanticSelector
              : selectorMode === 'smart'
                ? 'smart'
                : exactSelector}
          </button>
        )}

        <div style={dividerStyle} />

        {/* FILLET */}
        {activeTool === 'fillet' && (
          <>
            <span style={{ fontSize: 11, color: '#94a3b8' }}>{variableFillet ? 'R1' : 'R'}</span>
            <input
              type="range"
              min={0.2}
              max={15}
              step={0.2}
              value={filletRadius}
              onChange={(e) => setFilletRadius(parseFloat(e.target.value))}
              style={{ width: variableFillet ? 64 : 92, accentColor: '#4f8ef7' }}
            />
            <input
              type="number"
              step={0.2}
              min={0.1}
              max={50}
              value={filletRadius}
              onChange={(e) => setFilletRadius(Math.max(0.1, parseFloat(e.target.value) || 0.2))}
              style={miniInputStyle}
            />
            {variableFillet && (
              <>
                <span style={{ fontSize: 11, color: '#94a3b8' }}>R2</span>
                <input
                  type="number"
                  step={0.2}
                  min={0.1}
                  max={50}
                  value={filletEndRadius}
                  onChange={(e) => setFilletEndRadius(Math.max(0.1, parseFloat(e.target.value) || 0.2))}
                  style={miniInputStyle}
                />
              </>
            )}
            <span style={{ fontSize: 10.5, color: '#64748b' }}>mm</span>
            {selection.kind === 'edge' && (
              <button
                type="button"
                className={`forma-btn forma-btn--xs ${variableFillet ? 'forma-btn--primary' : 'forma-btn--ghost'}`}
                style={{ borderRadius: 999, padding: '2px 7px', fontSize: 10 }}
                onClick={() => setVariableFillet((v) => !v)}
                title="Toggle Variable-Radius Tapered Fillet (r_start → r_end)"
              >
                Var R
              </button>
            )}
          </>
        )}

        {/* CHAMFER */}
        {activeTool === 'chamfer' && (
          <>
            <span style={{ fontSize: 11, color: '#94a3b8' }}>D</span>
            <input
              type="range"
              min={0.2}
              max={15}
              step={0.2}
              value={chamferDist}
              onChange={(e) => setChamferDist(parseFloat(e.target.value))}
              style={{ width: 92, accentColor: '#4f8ef7' }}
            />
            <input
              type="number"
              step={0.2}
              min={0.1}
              max={50}
              value={chamferDist}
              onChange={(e) => setChamferDist(Math.max(0.1, parseFloat(e.target.value) || 0.2))}
              style={miniInputStyle}
            />
            <span style={{ fontSize: 10.5, color: '#64748b' }}>mm</span>
          </>
        )}

        {/* PUSH / PULL EXTRUDE */}
        {activeTool === 'extrude' && (
          <>
            {onToggleGizmo && (
              <button
                type="button"
                className={`forma-btn forma-btn--xs ${gizmoMode === 'extrude' ? 'forma-btn--primary' : 'forma-btn--ghost'}`}
                style={{ borderRadius: 999 }}
                onClick={() => onToggleGizmo(gizmoMode === 'extrude' ? 'none' : 'extrude')}
                title="Drag the 3D amber normal arrow directly on the face"
              >
                <ArrowUpDown size={11} />
                <span>3D Arrow</span>
              </button>
            )}
            <input
              type="range"
              min={-25}
              max={40}
              step={0.5}
              value={extrudeDistance}
              onChange={(e) => setExtrudeDistance(parseFloat(e.target.value))}
              style={{ width: 92, accentColor: '#f59e0b' }}
            />
            <input
              type="number"
              step={0.5}
              value={extrudeDistance}
              onChange={(e) => setExtrudeDistance(parseFloat(e.target.value) || 0)}
              style={miniInputStyle}
            />
            <span style={{ fontSize: 10.5, color: '#64748b' }}>mm</span>
          </>
        )}

        {/* SHELL */}
        {activeTool === 'shell' && (
          <>
            <span style={{ fontSize: 11, color: '#94a3b8' }}>Wall</span>
            <input
              type="range"
              min={0.5}
              max={8}
              step={0.25}
              value={shellThickness}
              onChange={(e) => setShellThickness(parseFloat(e.target.value))}
              style={{ width: 92, accentColor: '#4f8ef7' }}
            />
            <input
              type="number"
              step={0.25}
              min={0.4}
              max={20}
              value={shellThickness}
              onChange={(e) => setShellThickness(Math.max(0.4, parseFloat(e.target.value) || 1))}
              style={miniInputStyle}
            />
            <span style={{ fontSize: 10.5, color: '#64748b' }}>mm</span>
          </>
        )}

        {/* HOLE WIZARD (ISO Metric / ANSI UNC + Fit Class + Clear / Tap / CBore / CSink + Drill Tip) */}
        {activeTool === 'hole' && (
          <>
            <select
              aria-label="Fastener standard"
              value={holeStandardId}
              onChange={(e) => applyHoleWizardSelection(e.target.value, holeStyle, holeFitClass)}
              title={holeWizardSummary}
              style={{
                ...miniInputStyle,
                width: 74,
                textAlign: 'left',
                padding: '0 4px',
                cursor: 'pointer',
              }}
            >
              <option value="custom">Custom</option>
              <optgroup label="ISO Metric">
                {ISO_HOLE_STANDARDS.map((spec) => (
                  <option key={spec.id} value={spec.id}>
                    {spec.label}
                  </option>
                ))}
              </optgroup>
              <optgroup label="ANSI UNC">
                {ANSI_HOLE_STANDARDS.map((spec) => (
                  <option key={spec.id} value={spec.id}>
                    {spec.label}
                  </option>
                ))}
              </optgroup>
            </select>

            {holeStandardId !== 'custom' && holeStyle !== 'tapped' && (
              <div
                role="group"
                aria-label="Clearance fit class"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}
              >
                {HOLE_FIT_CHIPS.map((fc) => (
                  <button
                    key={fc.id}
                    type="button"
                    className={`forma-btn forma-btn--xs ${holeFitClass === fc.id ? 'forma-btn--active' : 'forma-btn--ghost'}`}
                    style={{ borderRadius: 999, padding: '2px 5px', fontSize: 10 }}
                    onClick={() => applyHoleWizardSelection(holeStandardId, holeStyle, fc.id)}
                    title={fc.title}
                  >
                    {fc.label}
                  </button>
                ))}
              </div>
            )}

            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
              {HOLE_STYLE_CHIPS.map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  className={`forma-btn forma-btn--xs ${holeStyle === chip.id ? 'forma-btn--active' : 'forma-btn--ghost'}`}
                  style={{ borderRadius: 999, padding: '2px 6px', fontSize: 10.5 }}
                  onClick={() => applyHoleWizardSelection(holeStandardId, chip.id, holeFitClass)}
                  title={chip.title}
                >
                  {chip.label}
                </button>
              ))}
            </div>

            <span style={{ fontSize: 11, color: '#94a3b8' }}>Ø</span>
            {holeStandardId === 'custom' && (
              <input
                type="range"
                min={1.5}
                max={30}
                step={0.5}
                value={holeDiameter}
                onChange={(e) => setHoleDiameter(parseFloat(e.target.value))}
                style={{ width: 58, accentColor: '#4f8ef7' }}
              />
            )}
            <input
              type="number"
              step={0.1}
              min={0.5}
              value={holeDiameter}
              onChange={(e) =>
                setHoleDiameter(Math.max(0.5, parseFloat(e.target.value) || 3))
              }
              style={{ ...miniInputStyle, width: 46 }}
              title="Hole diameter (mm)"
            />

            {holeStyle === 'counterbore' && (
              <>
                <span style={{ fontSize: 10.5, color: '#94a3b8' }}>CB</span>
                <input
                  type="number"
                  step={0.1}
                  min={1}
                  value={cbDiameter}
                  onChange={(e) =>
                    setCbDiameter(
                      Math.max(0.5, parseFloat(e.target.value) || holeDiameter + 3)
                    )
                  }
                  style={{ ...miniInputStyle, width: 44 }}
                  title="Counterbore diameter (mm)"
                />
                <span style={{ fontSize: 10, color: '#64748b' }}>×</span>
                <input
                  type="number"
                  step={0.1}
                  min={0.5}
                  value={cbDepth}
                  onChange={(e) =>
                    setCbDepth(Math.max(0.5, parseFloat(e.target.value) || 3))
                  }
                  style={{ ...miniInputStyle, width: 40 }}
                  title="Counterbore depth (mm)"
                />
              </>
            )}

            {holeStyle === 'countersink' && (
              <>
                <span style={{ fontSize: 10.5, color: '#94a3b8' }}>CS</span>
                <input
                  type="number"
                  step={0.1}
                  min={1}
                  value={csDiameter}
                  onChange={(e) =>
                    setCsDiameter(
                      Math.max(0.5, parseFloat(e.target.value) || holeDiameter + 3)
                    )
                  }
                  style={{ ...miniInputStyle, width: 44 }}
                  title="Countersink top diameter (mm)"
                />
                <input
                  type="number"
                  step={1}
                  min={10}
                  max={170}
                  value={csAngle}
                  onChange={(e) =>
                    setCsAngle(
                      Math.min(170, Math.max(10, parseFloat(e.target.value) || 90))
                    )
                  }
                  style={{ ...miniInputStyle, width: 38 }}
                  title="Countersink included angle (90° ISO / 82° ANSI)"
                />
                <span style={{ fontSize: 10.5, color: '#64748b' }}>°</span>
              </>
            )}

            <button
              type="button"
              className={`forma-btn forma-btn--xs ${holeThrough ? 'forma-btn--active' : 'forma-btn--ghost'}`}
              style={{ borderRadius: 999 }}
              onClick={() => setHoleThrough((v) => !v)}
            >
              {holeThrough ? 'Thru' : 'Blind'}
            </button>
            {!holeThrough && (
              <>
                <input
                  type="number"
                  step={0.5}
                  min={0.5}
                  value={holeDepth}
                  onChange={(e) => setHoleDepth(Math.max(0.5, parseFloat(e.target.value) || 5))}
                  style={{ ...miniInputStyle, width: 42 }}
                  title="Blind depth (mm)"
                />
                <button
                  type="button"
                  className={`forma-btn forma-btn--xs ${holeTipAngle === '118' ? 'forma-btn--active' : 'forma-btn--ghost'}`}
                  style={{ borderRadius: 999, padding: '2px 6px', fontSize: 10 }}
                  onClick={() => setHoleTipAngle((t) => (t === 'flat' ? '118' : 'flat'))}
                  title="Toggle Flat bottom vs standard 118° twist-drill conical tip"
                >
                  {holeTipAngle === '118' ? '118°' : 'Flat'}
                </button>
              </>
            )}
          </>
        )}

        {/* BOOLEAN */}
        {activeTool === 'boolean' && (
          <>
            {(['cut', 'union', 'intersect'] as BooleanOp[]).map((op) => (
              <button
                key={op}
                type="button"
                className={`forma-btn forma-btn--xs ${booleanOp === op ? 'forma-btn--active' : 'forma-btn--ghost'}`}
                style={{ borderRadius: 999, textTransform: 'capitalize' }}
                onClick={() => setBooleanOp(op)}
              >
                {op}
              </button>
            ))}
            <select
              value={booleanTarget}
              onChange={(e) => setBooleanTarget(e.target.value)}
              style={{ ...miniInputStyle, width: 110, textAlign: 'left' }}
            >
              {otherPartNames.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </>
        )}

        {/* PATTERN (Linear / Polar / 2D Grid) */}
        {activeTool === 'pattern' && (
          <>
            {(['linear', 'polar', 'grid'] as PatternKind[]).map((pk) => (
              <button
                key={pk}
                type="button"
                className={`forma-btn forma-btn--xs ${patternKind === pk ? 'forma-btn--active' : 'forma-btn--ghost'}`}
                style={{ borderRadius: 999, textTransform: 'capitalize' }}
                onClick={() => setPatternKind(pk)}
              >
                {pk}
              </button>
            ))}
            {patternKind === 'grid' ? (
              <>
                <input
                  type="number"
                  min={1}
                  max={12}
                  value={gridCols}
                  onChange={(e) => setGridCols(Math.max(1, parseInt(e.target.value, 10) || 1))}
                  style={{ ...miniInputStyle, width: 34 }}
                  title="Columns"
                />
                <span style={{ fontSize: 10.5, color: '#94a3b8' }}>×</span>
                <input
                  type="number"
                  min={1}
                  max={12}
                  value={gridRows}
                  onChange={(e) => setGridRows(Math.max(1, parseInt(e.target.value, 10) || 1))}
                  style={{ ...miniInputStyle, width: 34 }}
                  title="Rows"
                />
                <span style={{ fontSize: 10.5, color: '#94a3b8' }}>dx</span>
                <input
                  type="number"
                  step={1}
                  value={gridDx}
                  onChange={(e) => setGridDx(parseFloat(e.target.value) || 10)}
                  style={{ ...miniInputStyle, width: 42 }}
                />
                <span style={{ fontSize: 10.5, color: '#94a3b8' }}>dy</span>
                <input
                  type="number"
                  step={1}
                  value={gridDy}
                  onChange={(e) => setGridDy(parseFloat(e.target.value) || 10)}
                  style={{ ...miniInputStyle, width: 42 }}
                />
              </>
            ) : (
              <>
                <span style={{ fontSize: 10.5, color: '#94a3b8' }}>×</span>
                <input
                  type="number"
                  min={2}
                  max={36}
                  value={patternKind === 'linear' ? linearCount : polarCount}
                  onChange={(e) => {
                    const n = Math.max(2, parseInt(e.target.value, 10) || 2);
                    if (patternKind === 'linear') setLinearCount(n);
                    else setPolarCount(n);
                  }}
                  style={{ ...miniInputStyle, width: 38 }}
                />
                <span style={{ fontSize: 10.5, color: '#94a3b8' }}>
                  {patternKind === 'linear' ? 'dx' : 'R'}
                </span>
                <input
                  type="number"
                  step={1}
                  value={patternKind === 'linear' ? linearDx : polarRadius}
                  onChange={(e) => {
                    const v = parseFloat(e.target.value) || 10;
                    if (patternKind === 'linear') setLinearDx(v);
                    else setPolarRadius(v);
                  }}
                  style={miniInputStyle}
                />
              </>
            )}
          </>
        )}

        {/* MIRROR PART */}
        {activeTool === 'mirror' && onMirrorPart && (
          <>
            {(['YZ', 'XZ', 'XY'] as CardinalPlane[]).map((pl) => (
              <button
                key={pl}
                type="button"
                className={`forma-btn forma-btn--xs ${mirrorPlane === pl ? 'forma-btn--active' : 'forma-btn--ghost'}`}
                style={{ borderRadius: 999 }}
                onClick={() => setMirrorPlane(pl)}
              >
                {pl}
              </button>
            ))}
            <button
              type="button"
              className={`forma-btn forma-btn--xs ${mirrorKeep ? 'forma-btn--active' : 'forma-btn--ghost'}`}
              style={{ borderRadius: 999 }}
              onClick={() => setMirrorKeep((v) => !v)}
              title="Keep original + create mirrored sibling vs flip in-place"
            >
              {mirrorKeep ? 'Copy' : 'Flip'}
            </button>
            <button
              type="button"
              className="forma-btn forma-btn--primary forma-btn--xs"
              style={{ borderRadius: 999, padding: '3px 10px' }}
              onClick={() => {
                onMirrorPart(selection.partName, mirrorPlane, mirrorKeep);
                setActiveTool(null);
              }}
            >
              <Check size={12} />
              <span>Apply</span>
            </button>
          </>
        )}

        {/* PARAMETRIC ASSEMBLY MATE */}
        {activeTool === 'mate' && onMateParts && (
          <>
            {(
              [
                ['concentric', 'Concentric'],
                ['coincident_top', 'Flush Top'],
                ['center', 'Center'],
              ] as Array<[MateQuickKind, string]>
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                className={`forma-btn forma-btn--xs ${mateKind === k ? 'forma-btn--active' : 'forma-btn--ghost'}`}
                style={{ borderRadius: 999 }}
                onClick={() => setMateKind(k)}
              >
                {lbl}
              </button>
            ))}
            <span style={{ fontSize: 10.5, color: '#94a3b8' }}>to</span>
            <select
              value={booleanTarget}
              onChange={(e) => setBooleanTarget(e.target.value)}
              style={{ ...miniInputStyle, width: 104, textAlign: 'left' }}
            >
              {otherPartNames.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="forma-btn forma-btn--primary forma-btn--xs"
              style={{ borderRadius: 999, padding: '3px 10px' }}
              onClick={() => {
                if (booleanTarget) {
                  onMateParts(selection.partName, booleanTarget, mateKind);
                }
                setActiveTool(null);
              }}
            >
              <Check size={12} />
              <span>Snap</span>
            </button>
          </>
        )}

        {/* COLOR SWATCHES & PBR MATERIALS (1-click apply!) */}
        {activeTool === 'color' && (
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            {ANODIZED_SWATCHES.map((sw) => (
              <button
                key={sw.hex}
                type="button"
                title={`Apply ${sw.name} (${sw.hex})`}
                onClick={() => {
                  onApplyPipe('color', `color("${sw.hex}")`, selection.partName, false);
                  setActiveTool(null);
                }}
                style={{
                  width: 18,
                  height: 18,
                  borderRadius: '50%',
                  background: sw.hex,
                  border: '2px solid rgba(255,255,255,0.28)',
                  cursor: 'pointer',
                  padding: 0,
                }}
              />
            ))}
            <div style={dividerStyle} />
            {(
              [
                ['al6061', 'Al 6061'],
                ['steel304', 'Steel'],
                ['brass', 'Brass'],
                ['ti64', 'Ti'],
                ['carbon', 'Carbon'],
                ['acrylic', 'Acrylic'],
              ] as const
            ).map(([matId, lbl]) => (
              <button
                key={matId}
                type="button"
                className="forma-btn forma-btn--ghost forma-btn--xs"
                style={{ borderRadius: 999, padding: '2px 7px', fontSize: 10 }}
                title={`Apply physical PBR material: |> material("${matId}")`}
                onClick={() => {
                  onApplyPipe('material', `material("${matId}")`, selection.partName, false);
                  setActiveTool(null);
                }}
              >
                {lbl}
              </button>
            ))}
          </div>
        )}

        {/* Live toggle + Apply (for non-color / non-custom-apply tools) */}
        {activeTool !== 'color' && activeTool !== 'mirror' && activeTool !== 'mate' && currentPipe && (
          <>
            <button
              type="button"
              className={`forma-btn forma-btn--xs ${livePreview ? 'forma-btn--active' : 'forma-btn--ghost'}`}
              style={{ borderRadius: 999 }}
              onClick={() => setLivePreview((v) => !v)}
              title="Live update code & 3D mesh while dragging"
            >
              <Radio size={11} />
              <span>Live</span>
            </button>

            <button
              type="button"
              className="forma-btn forma-btn--primary forma-btn--xs"
              style={{ borderRadius: 999, padding: '3px 10px' }}
              onClick={handleApply}
              title={`Applies: |> ${currentPipe.pipeCall}`}
            >
              <Check size={12} />
              <span>Apply</span>
            </button>
          </>
        )}

        <button
          type="button"
          className="forma-btn forma-btn--ghost forma-btn--xs"
          style={{ borderRadius: 999, padding: '2px 5px' }}
          onClick={handleCloseSelection}
          title="Close (Esc)"
        >
          <X size={13} />
        </button>
      </div>
    </div>
  );
};
