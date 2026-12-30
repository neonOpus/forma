import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  Download,
  FilePlus2,
  FileSpreadsheet,
  Flame,
  Gauge,
  GitBranch,
  HelpCircle,
  Layers,
  PencilRuler,
  Play,
  Redo2,
  RotateCcw,
  Search,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Square,
  Undo2,
} from 'lucide-react';
import { AiCoDesigner, type VerifyCodeResult } from './ai/AiCoDesigner';
import {
  analyzeDfm,
  computeExplodedOffsets,
  type MaterialId,
} from './analysis/dfm';
import { analyzeAssemblyClearance } from './analysis/interference';
import { evaluateHardwareAssertions } from './analysis/assertions';
import { runMeshConvergenceStudy, solveVoxelFem } from './analysis/femSolver';
import type {
  FeaVisualSpec,
  FemConvergenceResult,
  FemFaceId,
  FemLoadItem,
  FemMeshDensity,
} from './analysis/femTypes';
import { auditBRepMeshQuality } from './analysis/meshQuality';
import {
  analyzeStructuralStress,
  type StressAnalysisOptions,
} from './analysis/stress';
import { analyzeWallThickness } from './analysis/wallThickness';
import type { Diagnostic, Span } from './dsl/ast';
import { buildRolledBackSource, type RollbackTarget } from './dsl/featureTree';
import { parseForma } from './dsl/parser';
import {
  appendPipeOperation,
  appendPrimitivePart,
  applyRotateDelta,
  applyTranslateDelta,
  createBlankTemplate,
  duplicatePart,
  extractParams,
  insertSketchResult,
  mirrorPart,
  rewriteParamValue,
  toggleSuppressPart,
  upsertTrailingPipe,
} from './dsl/rewriter';
import { FormaEditor } from './editor/FormaEditor';
import { CAD_PRESETS } from './examples/presets';
import { exportPartsToDXF, exportPartsToSVG, type ProjectionView } from './export/export2d';
import { exportPartsTo3MF } from './export/export3mf';
import {
  detectSheetMetalParts,
  exportFlatPatternDXF,
  exportFlatPatternSVG,
  type DetectedSheetMetalPart,
} from './export/flatPattern';
import { useCadHotkeys } from './hooks/useHotkeys';
import { KernelClient } from './kernel/client';
import type { BuildStats, ExportFormat, TessellatedPart } from './kernel/types';
import { generateSketchCode } from './sketch/sketchCodegen';
import { SketchOverlay } from './sketch/SketchOverlay';
import type { CameraPreset, DisplayMode, GizmoMode, SelectionTarget } from './types/selection';
import {
  XZ_FRONT_PLANE,
  XY_GROUND_PLANE,
  YZ_RIGHT_PLANE,
  createPlaneFromFace,
  type SketchFinishOp,
  type SketchPlane,
  type SketchProjectionBridge,
  type SketchSession,
  type SketchTool,
} from './types/sketch';
import {
  isLocalFolderSupported,
  openLocalProjectFolder,
  type LocalProjectHandle,
} from './project/localFolderSync';
import { solveAssemblyMate } from './project/mates';
import { resolveProjectImports } from './project/multiFile';
import { buildShareUrl, parseShareHash } from './project/shareLink';
import {
  autoDetectMechanism,
  evaluateMotionFrame,
  type MotionTrack,
  type PartMotionTransform,
} from './sim/motion';
import {
  computeStabilityReport,
  createPhysicsWorld,
  DEFAULT_PHYSICS_CONFIG,
  getPhysicsMotionTransforms,
  isPhysicsWorldSettled,
  stepPhysicsWorld,
  type PhysicsConfig,
  type PhysicsWorld,
} from './sim/physics';
import { AssertionsPanel } from './ui/AssertionsPanel';
import { CommandPalette, type CommandItem } from './ui/CommandPalette';
import { ConfigurationsPanel } from './ui/ConfigurationsPanel';
import { DirectActionBar } from './ui/DirectActionBar';
import { DfmPanel } from './ui/DfmPanel';
import { DrawingPreviewModal } from './ui/DrawingPreviewModal';
import { FeatureTree } from './ui/FeatureTree';
import { HotkeyOverlay } from './ui/HotkeyOverlay';
import { InspectorPanel } from './ui/InspectorPanel';
import { MotionPanel } from './ui/MotionPanel';
import {
  OnboardingBanner,
  ONBOARDING_STORAGE_KEY,
} from './ui/OnboardingBanner';
import { ParameterPanel } from './ui/ParameterPanel';
import {
  PhysicsStressPanel,
  type StressSolverMode,
} from './ui/PhysicsStressPanel';
import {
  ViewportContextMenu,
  type ContextMenuState,
} from './ui/ViewportContextMenu';
import type { Vec3Tuple } from './viewport/MeasureTool';
import { Viewport3D, type GizmoCommitPayload } from './viewport/Viewport3D';

type SidebarTab = 'params' | 'tree' | 'dfm' | 'ai' | 'inspect';
type ForcedDirectAction = 'fillet' | 'chamfer' | 'hole' | 'shell' | 'extrude' | null;

const STORAGE_CODE_KEY = 'forma.studio.code.v1';
const STORAGE_PRESET_KEY = 'forma.studio.preset.v1';

const IDLE_SKETCH_SESSION: SketchSession = {
  active: false,
  plane: XY_GROUND_PLANE,
  tool: 'rect',
  shapes: [],
  gridSnapMm: 2,
};

function applyExplodedOffsets(
  parts: TessellatedPart[],
  factor: number
): TessellatedPart[] {
  if (factor <= 0.001 || parts.length <= 1) return parts;
  const offsets = computeExplodedOffsets(parts, factor);

  return parts.map((part) => {
    const off = offsets[part.id];
    if (!off || (off[0] === 0 && off[1] === 0 && off[2] === 0)) return part;
    const [dx, dy, dz] = off;

    const positions = new Float32Array(part.positions.length);
    for (let i = 0; i < part.positions.length; i += 3) {
      positions[i] = part.positions[i] + dx;
      positions[i + 1] = part.positions[i + 1] + dy;
      positions[i + 2] = part.positions[i + 2] + dz;
    }

    const faces = part.faces.map((f) => ({
      ...f,
      centroid: [
        f.centroid[0] + dx,
        f.centroid[1] + dy,
        f.centroid[2] + dz,
      ] as [number, number, number],
    }));

    const edges = part.edges.map((e) => {
      const pts = new Array<number>(e.points.length);
      for (let i = 0; i < e.points.length; i += 3) {
        pts[i] = e.points[i] + dx;
        pts[i + 1] = e.points[i + 1] + dy;
        pts[i + 2] = e.points[i + 2] + dz;
      }
      return {
        ...e,
        points: pts,
        midpoint: [
          e.midpoint[0] + dx,
          e.midpoint[1] + dy,
          e.midpoint[2] + dz,
        ] as [number, number, number],
      };
    });

    return {
      ...part,
      positions,
      faces,
      edges,
      bbox: {
        min: [part.bbox.min[0] + dx, part.bbox.min[1] + dy, part.bbox.min[2] + dz],
        max: [part.bbox.max[0] + dx, part.bbox.max[1] + dy, part.bbox.max[2] + dz],
        size: part.bbox.size,
      },
    };
  });
}

function triggerBinaryDownload(bytes: Uint8Array, filename: string, mimeType: string): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const DEFAULT_FEM_LOADS: FemLoadItem[] = [
  {
    id: 'default-cantilever-force',
    kind: 'force',
    label: 'Tip Bending Force',
    face: 'right',
    direction: '-Z',
    magnitudeN: 150,
    enabled: true,
  },
];

function mapSelectionToFemFace(selection: SelectionTarget | null): FemFaceId | null {
  if (!selection || selection.kind !== 'face' || !selection.face) return null;
  const sem = selection.face.semantic;
  if (
    sem === 'top' ||
    sem === 'bottom' ||
    sem === 'left' ||
    sem === 'right' ||
    sem === 'front' ||
    sem === 'back'
  ) {
    return sem;
  }
  const [nx, ny, nz] = selection.face.normal;
  const ax = Math.abs(nx);
  const ay = Math.abs(ny);
  const az = Math.abs(nz);
  if (az >= ax && az >= ay) return nz >= 0 ? 'top' : 'bottom';
  if (ax >= ay && ax >= az) return nx >= 0 ? 'right' : 'left';
  return ny >= 0 ? 'back' : 'front';
}

function sanitizeIdent(filename: string): string {
  const stem = filename.replace(/\.[^.]+$/, '');
  const cleaned = stem.replace(/[^a-zA-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase();
  if (!cleaned) return 'imported_part';
  return /^[0-9]/.test(cleaned) ? `part_${cleaned}` : cleaned;
}

export const App: React.FC = () => {
  const [activePresetId, setActivePresetId] = useState<string>(() => {
    try {
      return localStorage.getItem(STORAGE_PRESET_KEY) || CAD_PRESETS[0].id;
    } catch {
      return CAD_PRESETS[0].id;
    }
  });

  const [code, setCode] = useState<string>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_CODE_KEY);
      if (saved && saved.trim().length > 0) return saved;
    } catch {
      // ignore storage errors
    }
    return CAD_PRESETS[0].code;
  });

  const [undoStack, setUndoStack] = useState<string[]>([]);
  const [redoStack, setRedoStack] = useState<string[]>([]);
  const codeRef = useRef<string>(code);
  codeRef.current = code;
  const undoStackRef = useRef<string[]>(undoStack);
  undoStackRef.current = undoStack;
  const redoStackRef = useRef<string[]>(redoStack);
  redoStackRef.current = redoStack;
  const [parts, setParts] = useState<TessellatedPart[]>([]);
  const [diagnostics, setDiagnostics] = useState<Diagnostic[]>([]);
  const [stats, setStats] = useState<BuildStats | null>(null);
  const [kernelName, setKernelName] = useState<string>('OpenCASCADE (WASM)');
  const [kernelReady, setKernelReady] = useState<boolean>(false);
  const [kernelStatusText, setKernelStatusText] = useState<string>('Initializing OpenCASCADE WASM…');
  const [isBuilding, setIsBuilding] = useState<boolean>(true);
  const [isExporting, setIsExporting] = useState<boolean>(false);

  const [selection, setSelection] = useState<SelectionTarget | null>(null);
  const [gizmoMode, setGizmoMode] = useState<GizmoMode>('none');
  const [forcedAction, setForcedAction] = useState<ForcedDirectAction>(null);
  const [highlightSpan, setHighlightSpan] = useState<Span | null>(null);

  const [sketchSession, setSketchSession] = useState<SketchSession>(IDLE_SKETCH_SESSION);
  const [sketchProjection, setSketchProjection] = useState<SketchProjectionBridge | null>(null);

  const [measureActive, setMeasureActive] = useState<boolean>(false);
  const [measurePoints, setMeasurePoints] = useState<[Vec3Tuple | null, Vec3Tuple | null]>([
    null,
    null,
  ]);

  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('params');
  const [simSubTab, setSimSubTab] = useState<'dfm' | 'motion' | 'physics'>('dfm');
  const [materialId, setMaterialId] = useState<MaterialId>('pla');
  const [explodeFactor, setExplodeFactor] = useState<number>(0);

  // 60fps Mechanism & Gear Motion Simulator state
  const [motionTracks, setMotionTracks] = useState<MotionTrack[]>([]);
  const [motionPlaying, setMotionPlaying] = useState<boolean>(false);
  const [motionTimeSec, setMotionTimeSec] = useState<number>(0);
  const [motionPlaybackRate, setMotionPlaybackRate] = useState<number>(1);
  const motionCustomizedRef = useRef<boolean>(false);

  // Wave 2B: Rigid-Body Drop/Tilt Physics + Structural FEA Stress Heatmap state
  const [physicsConfig, setPhysicsConfig] = useState<PhysicsConfig>(DEFAULT_PHYSICS_CONFIG);
  const [physicsPlaying, setPhysicsPlaying] = useState<boolean>(false);
  const [physicsTransforms, setPhysicsTransforms] = useState<Record<string, PartMotionTransform> | null>(null);
  const physicsWorldRef = useRef<PhysicsWorld | null>(null);
  const [stressOptions, setStressOptions] = useState<StressAnalysisOptions>({
    materialId: 'pla',
    loadNewtons: 150,
    loadDirection: '-Z',
    fixedSupport: 'left',
  });
  const [showStressHeatmap, setShowStressHeatmap] = useState<boolean>(false);
  const [solverMode, setSolverMode] = useState<StressSolverMode>('voxel-fem');
  const [deformationScale, setDeformationScale] = useState<number>(1);
  const [animateDeformation, setAnimateDeformation] = useState<boolean>(false);
  const [animDeformPhase, setAnimDeformPhase] = useState<number>(1);
  const [showWallThickness, setShowWallThickness] = useState<boolean>(false);
  const [minSafeWallMm, setMinSafeWallMm] = useState<number>(1.2);
  // v1.1 Multi-Load Force Engine & Conforming 3D Meshing Studio state
  const [fixedFaces, setFixedFaces] = useState<FemFaceId[]>(['left']);
  const [femLoads, setFemLoads] = useState<FemLoadItem[]>(DEFAULT_FEM_LOADS);
  const [meshDensity, setMeshDensity] = useState<FemMeshDensity>('medium');
  const [conformingMesh, setConformingMesh] = useState<boolean>(true);
  const [showFeaMesh, setShowFeaMesh] = useState<boolean>(false);
  const [convergenceResult, setConvergenceResult] = useState<FemConvergenceResult | null>(null);

  // Step 3: Dismissible 30-second first-run quickstart card
  const [showOnboarding, setShowOnboarding] = useState<boolean>(() => {
    try {
      if (typeof window !== 'undefined' && window.location.search.includes('notour=1')) {
        return false;
      }
      return localStorage.getItem(ONBOARDING_STORAGE_KEY) !== '1';
    } catch {
      return false;
    }
  });

  const [drawingOpen, setDrawingOpen] = useState<boolean>(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [localProject, setLocalProject] = useState<LocalProjectHandle | null>(null);
  const [activeProjectFile, setActiveProjectFile] = useState<string | null>(null);

  const [cameraCommand, setCameraCommand] = useState<{ preset: CameraPreset; seq: number } | null>(null);
  const [focusPartCommand, setFocusPartCommand] = useState<{ partName: string; seq: number } | null>(null);
  const [hiddenPartNames, setHiddenPartNames] = useState<Set<string>>(() => new Set());
  const [rollbackTarget, setRollbackTarget] = useState<RollbackTarget | null>(null);
  const [displayModeCommand, setDisplayModeCommand] = useState<{ mode: DisplayMode; seq: number } | null>(null);
  const [isXray, setIsXray] = useState<boolean>(false);

  const [hotkeyModalOpen, setHotkeyModalOpen] = useState<boolean>(false);
  const [paletteOpen, setPaletteOpen] = useState<boolean>(false);
  const [importedStepNames, setImportedStepNames] = useState<string[]>([]);
  const [assetVersion, setAssetVersion] = useState<number>(0);
  const [isDragOver, setIsDragOver] = useState<boolean>(false);

  const [editorWidth, setEditorWidth] = useState<number>(410);
  const [isResizing, setIsResizing] = useState<boolean>(false);
  const [toast, setToast] = useState<{ text: string; kind: 'info' | 'warn' | 'error' } | null>(null);
  const directActionPendingRef = useRef<boolean>(false);

  const kernelRef = useRef<KernelClient | null>(null);
  const buildTimerRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const stepInputRef = useRef<HTMLInputElement | null>(null);
  const fastDebounceRef = useRef<boolean>(false);

  const showToast = useCallback((text: string, kind: 'info' | 'warn' | 'error' = 'info') => {
    setToast({ text, kind });
    window.setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev));
    }, kind === 'info' ? 3000 : 4800);
  }, []);

  // Parse params synchronously for snappy slider panel
  const params = useMemo(() => {
    const { program } = parseForma(code);
    return extractParams(program);
  }, [code]);

  const allPartNames = useMemo(() => parts.map((p) => p.name), [parts]);

  // Persist code locally & auto-exit feature rollback preview if user edits source
  const prevCodeForRollbackRef = useRef<string>(code);
  useEffect(() => {
    if (prevCodeForRollbackRef.current !== code) {
      prevCodeForRollbackRef.current = code;
      setRollbackTarget(null);
    }
    try {
      localStorage.setItem(STORAGE_CODE_KEY, code);
      localStorage.setItem(STORAGE_PRESET_KEY, activePresetId);
    } catch {
      // ignore storage errors
    }
  }, [code, activePresetId]);

  // Reset incompatible gizmo & forcedAction only when selection itself changes
  useEffect(() => {
    setForcedAction(null);
    if (!selection) {
      setGizmoMode('none');
      return;
    }
    setGizmoMode((prev) => {
      if (selection.kind === 'edge') {
        return prev === 'fillet' || prev === 'chamfer' ? prev : 'none';
      }
      if (selection.kind === 'face') {
        return prev === 'extrude' ? prev : 'none';
      }
      if (selection.kind === 'part') {
        return prev === 'translate' || prev === 'rotate' ? prev : 'none';
      }
      return 'none';
    });
  }, [selection]);

  // Boot OpenCASCADE WASM Worker once
  useEffect(() => {
    const client = new KernelClient();
    kernelRef.current = client;

    const unsub = client.onStatus((msg) => {
      setKernelStatusText(msg);
    });

    client
      .init()
      .then((info) => {
        setKernelName(info.kernelName);
        setKernelReady(true);
        setKernelStatusText(`Ready (${Math.round(info.initMs)}ms)`);
      })
      .catch((err) => {
        setKernelStatusText(`Kernel init failed: ${err instanceof Error ? err.message : String(err)}`);
        setIsBuilding(false);
      });

    return () => {
      unsub();
      client.dispose();
      kernelRef.current = null;
    };
  }, []);

  // Trigger debounced kernel builds when code or imported STEP assets change
  useEffect(() => {
    if (!kernelReady || !kernelRef.current) return;

    if (buildTimerRef.current !== null) {
      window.clearTimeout(buildTimerRef.current);
    }

    const delayMs = fastDebounceRef.current ? 55 : 190;
    fastDebounceRef.current = false;

    buildTimerRef.current = window.setTimeout(() => {
      const client = kernelRef.current;
      if (!client) return;
      setIsBuilding(true);

      // Resolve multi-file `import "./part.forma"` when editing inside a local repo folder
      let sourceToBuild = code;
      let importDiags: Diagnostic[] = [];
      if (localProject && activeProjectFile) {
        const mergedFiles = { ...localProject.files, [activeProjectFile]: code };
        const resolved = resolveProjectImports(activeProjectFile, mergedFiles);
        sourceToBuild = resolved.bundledSource;
        importDiags = resolved.diagnostics;
      }

      // Non-destructive SolidWorks-style Feature Rollback Bar preview (code in editor untouched!)
      if (rollbackTarget) {
        sourceToBuild = buildRolledBackSource(sourceToBuild, rollbackTarget);
      }

      client
        .build(sourceToBuild)
        .then((result) => {
          if (!client.isLatestBuild(result)) return;
          const allDiags = [...importDiags, ...result.diagnostics];
          setParts(result.parts);
          setDiagnostics(allDiags);
          setStats(result.stats);
          setIsBuilding(false);

          if (directActionPendingRef.current) {
            directActionPendingRef.current = false;
            const errDiag = allDiags.find((d) => d.severity === 'error');
            const warnDiag = allDiags.find((d) => d.severity === 'warning');
            if (errDiag) {
              showToast(`⚠ ${errDiag.message}`, 'error');
            } else if (warnDiag) {
              showToast(`⚠ ${warnDiag.message}`, 'warn');
            }
          }
        })
        .catch((err) => {
          setDiagnostics([
            {
              message: err instanceof Error ? err.message : String(err),
              span: { start: 0, end: 0, line: 1, col: 1 },
              severity: 'error',
            },
          ]);
          setIsBuilding(false);
        });
    }, delayMs);

    return () => {
      if (buildTimerRef.current !== null) {
        window.clearTimeout(buildTimerRef.current);
      }
    };
  }, [code, kernelReady, assetVersion, localProject, activeProjectFile, rollbackTarget, showToast]);

  // Engineering DFM report + Assembly Clearance report computed reactively
  const dfmReport = useMemo(() => {
    if (parts.length === 0) return null;
    return analyzeDfm(parts, materialId);
  }, [parts, materialId]);

  const clearanceReport = useMemo(() => {
    if (parts.length <= 1) return null;
    return analyzeAssemblyClearance(parts);
  }, [parts]);

  const dfmWarnings = useMemo(() => {
    const list: string[] = [];
    if (dfmReport) {
      for (const f of dfmReport.findings) {
        if (f.severity !== 'pass') {
          list.push(`${f.title}: ${f.detail}`);
        }
      }
    }
    if (clearanceReport) {
      for (const p of clearanceReport.pairs) {
        if (p.status === 'collision') {
          list.push(
            `Assembly collision: ${p.partAName} intersects ${p.partBName} (${p.intersectingPairs} intersecting triangles)`
          );
        } else if (p.status === 'tight') {
          list.push(
            `Tight assembly clearance: ${p.partAName} ↔ ${p.partBName} gap is only ${p.minDistanceMm.toFixed(2)}mm`
          );
        }
      }
    }
    return list;
  }, [dfmReport, clearanceReport]);

  // Apply exploded view offsets cleanly for viewport rendering
  const viewportParts = useMemo(
    () => applyExplodedOffsets(parts, explodeFactor),
    [parts, explodeFactor]
  );

  // Auto-detect mechanisms (gear trains, fastener strokes, turntable) when parts rebuild unless user customized tracks
  useEffect(() => {
    if (parts.length === 0) {
      setMotionTracks([]);
      setMotionPlaying(false);
      setMotionTimeSec(0);
      return;
    }
    if (!motionCustomizedRef.current) {
      setMotionTracks(autoDetectMechanism(parts, code));
    }
  }, [parts, code]);

  // 60fps rigid-body kinematic animation clock (runs purely on GPU transforms, zero OCCT rebuilds!)
  useEffect(() => {
    if (!motionPlaying) return;
    let rafId = 0;
    let lastTs = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.1, (now - lastTs) / 1000);
      lastTs = now;
      setMotionTimeSec((t) => t + dt * motionPlaybackRate);
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [motionPlaying, motionPlaybackRate]);

  const motionTransforms = useMemo(() => {
    if (motionTracks.length === 0 || (!motionPlaying && Math.abs(motionTimeSec) < 1e-6)) {
      return null;
    }
    return evaluateMotionFrame(motionTracks, motionTimeSec);
  }, [motionTracks, motionPlaying, motionTimeSec]);

  // Keep structural FEA material synchronized with DFM material selection
  useEffect(() => {
    setStressOptions((prev) =>
      prev.materialId === materialId ? prev : { ...prev, materialId }
    );
  }, [materialId]);

  // Load URL-shared model (`#code=...`) on initial mount or hash change
  useEffect(() => {
    const loadFromHash = async () => {
      if (typeof window === 'undefined' || !window.location.hash) return;
      const decoded = await parseShareHash(window.location.hash);
      if (decoded && decoded.trim().length > 0) {
        setCode(decoded);
        setActivePresetId('shared-model');
        showToast('Loaded shared Forma CAD model from URL');
      }
    };
    void loadFromHash();
    const onHash = () => {
      void loadFromHash();
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [showToast]);

  // Compute static Tip-Over Stability Report & Structural FEA Stress Report
  const stabilityReport = useMemo(
    () => (parts.length > 0 ? computeStabilityReport(parts, materialId) : null),
    [parts, materialId]
  );

  const stressReport = useMemo(
    () => (parts.length > 0 ? analyzeStructuralStress(parts, stressOptions) : null),
    [parts, stressOptions]
  );

  const physicsTabOpen = sidebarTab === 'dfm' && simSubTab === 'physics';

  const selectedFaceHint = useMemo<FemFaceId | null>(
    () => mapSelectionToFemFace(selection),
    [selection]
  );

  const femSolveOptions = useMemo(
    () => ({
      ...stressOptions,
      fixedFaces,
      loads: femLoads,
      density: meshDensity,
      conforming: conformingMesh,
    }),
    [stressOptions, fixedFaces, femLoads, meshDensity, conformingMesh]
  );

  // Clear stale mesh convergence study whenever geometry, loads, fixtures, or material change
  useEffect(() => {
    setConvergenceResult(null);
  }, [parts, fixedFaces, femLoads, materialId, conformingMesh]);

  const femReport = useMemo(() => {
    if (parts.length === 0) return null;
    if (solverMode !== 'voxel-fem') return null;
    if (!showStressHeatmap && !showFeaMesh && !physicsTabOpen) return null;
    return solveVoxelFem(parts, femSolveOptions);
  }, [parts, solverMode, showStressHeatmap, showFeaMesh, physicsTabOpen, femSolveOptions]);

  const brepMeshAudit = useMemo(() => {
    if (parts.length === 0 || !physicsTabOpen) return null;
    return auditBRepMeshQuality(parts);
  }, [parts, physicsTabOpen]);

  const feaVisualSpec = useMemo<FeaVisualSpec | null>(() => {
    if (parts.length === 0) return null;
    if (!physicsTabOpen && !showStressHeatmap && !showFeaMesh) return null;
    if (solverMode !== 'voxel-fem' && !showStressHeatmap && !showFeaMesh) return null;
    return {
      fixedFaces,
      loads: femLoads,
      active: true,
    };
  }, [parts.length, physicsTabOpen, showStressHeatmap, showFeaMesh, solverMode, fixedFaces, femLoads]);

  const handleRunConvergence = useCallback(() => {
    if (parts.length === 0) return;
    setSolverMode('voxel-fem');
    setShowWallThickness(false);
    setShowStressHeatmap(true);
    const res = runMeshConvergenceStudy(parts, femSolveOptions);
    setConvergenceResult(res);
    showToast(
      res.converged
        ? `Mesh converged (Δδ ${res.deflectionDeltaPct.toFixed(1)}%, Δσ ${res.stressDeltaPct.toFixed(1)}%)`
        : `Mesh convergence delta: Δδ ${res.deflectionDeltaPct.toFixed(1)}% — consider Fine/Ultra mesh`
    );
  }, [parts, femSolveOptions, showToast]);

  const wallThicknessReport = useMemo(() => {
    if (parts.length === 0) return null;
    if (!showWallThickness && !physicsTabOpen) return null;
    return analyzeWallThickness(parts, minSafeWallMm);
  }, [parts, showWallThickness, physicsTabOpen, minSafeWallMm]);

  // Smooth 60fps bending animation loop when Animate Bend is enabled in 3D Voxel-FEM mode
  useEffect(() => {
    if (!animateDeformation || !showStressHeatmap || solverMode !== 'voxel-fem') {
      setAnimDeformPhase(1);
      return;
    }
    let rafId = 0;
    const t0 = performance.now();
    const tick = (now: number) => {
      const elapsed = (now - t0) / 1000;
      setAnimDeformPhase(0.5 - 0.5 * Math.cos(elapsed * Math.PI * 1.4));
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [animateDeformation, showStressHeatmap, solverMode]);

  const activeStressReport = useMemo(() => {
    if (solverMode === 'voxel-fem' && femReport) {
      return {
        materialId: femReport.materialId,
        yieldStrengthMPa: femReport.yieldStrengthMPa,
        loadNewtons: femReport.loadNewtons,
        loadDirection: femReport.loadDirection,
        fixedSupport: femReport.fixedSupport,
        peakStressMPa: femReport.peakStressMPa,
        minSafetyFactor: femReport.minSafetyFactor,
        maxDeflectionMm: femReport.maxDeflectionMm,
        verdict: femReport.verdict,
        maxColorScaleMPa: femReport.maxColorScaleMPa,
        vertexColors: femReport.vertexColors,
        partSummaries: femReport.partSummaries.map((ps) => ({
          partName: ps.partName,
          peakStressMPa: ps.peakStressMPa,
          meanStressMPa: ps.peakStressMPa * 0.45,
          minSafetyFactor: ps.minSafetyFactor,
          maxDeflectionMm: ps.maxDeflectionMm,
          verdict: ps.verdict,
        })),
      };
    }
    return stressReport;
  }, [solverMode, femReport, stressReport]);

  const assertionsReport = useMemo(
    () =>
      evaluateHardwareAssertions(code, {
        parts,
        dfmReport,
        clearanceReport,
        stressReport: activeStressReport,
      }),
    [code, parts, dfmReport, clearanceReport, activeStressReport]
  );

  const sheetMetalParts = useMemo<DetectedSheetMetalPart[]>(
    () => detectSheetMetalParts(code),
    [code]
  );

  // Reset physics cleanly whenever underlying B-Rep parts rebuild
  useEffect(() => {
    physicsWorldRef.current = null;
    setPhysicsPlaying(false);
    setPhysicsTransforms(null);
  }, [parts]);

  // 60fps Rigid-Body Drop & Tilt Physics Loop
  useEffect(() => {
    if (!physicsPlaying) return;
    let rafId = 0;
    let lastTs = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;
      const world = physicsWorldRef.current;
      if (!world) {
        setPhysicsPlaying(false);
        return;
      }
      stepPhysicsWorld(world, dt);
      setPhysicsTransforms(getPhysicsMotionTransforms(world));
      if (isPhysicsWorldSettled(world)) {
        setPhysicsPlaying(false);
        return;
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [physicsPlaying]);

  const handlePlayDropPhysics = useCallback(() => {
    if (parts.length === 0) return;
    setMotionPlaying(false);
    setMotionTimeSec(0);
    setExplodeFactor(0);
    setGizmoMode('none');
    const world = createPhysicsWorld(parts, materialId, physicsConfig);
    physicsWorldRef.current = world;
    setPhysicsTransforms(getPhysicsMotionTransforms(world));
    setPhysicsPlaying(true);
    showToast(`Dropping ${parts.length} part${parts.length === 1 ? '' : 's'} from ${physicsConfig.dropHeightMm}mm`);
  }, [materialId, parts, physicsConfig, showToast]);

  const handleResetPhysics = useCallback(() => {
    physicsWorldRef.current = null;
    setPhysicsPlaying(false);
    setPhysicsTransforms(null);
  }, []);

  const handleDismissOnboarding = useCallback(() => {
    setShowOnboarding(false);
    try {
      localStorage.setItem(ONBOARDING_STORAGE_KEY, '1');
    } catch {
      // ignore storage errors
    }
  }, []);

  const handleCopyShareLink = useCallback(async () => {
    try {
      const url = await buildShareUrl(code);
      if (typeof window !== 'undefined' && window.history?.replaceState) {
        const hashIdx = url.indexOf('#');
        if (hashIdx !== -1) {
          window.history.replaceState(null, '', url.slice(hashIdx));
        }
      }
      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(url);
          showToast(`Shareable CAD URL copied (${url.length} chars)`);
          return;
        } catch {
          // Clipboard permission may be unavailable in non-secure/headless contexts
        }
      }
      showToast('Updated URL hash — copy from address bar to share');
    } catch {
      showToast('Could not generate share link', 'error');
    }
  }, [code, showToast]);

  const handleExportFlatPattern = useCallback(
    (sm: DetectedSheetMetalPart, format: 'svg' | 'dxf') => {
      if (format === 'svg') {
        const { filename, svg } = exportFlatPatternSVG(sm.flatPattern, sm.partName);
        triggerBinaryDownload(new TextEncoder().encode(svg), filename, 'image/svg+xml');
        showToast(`Exported 1:1 mm sheet-metal ${filename}`);
      } else {
        const { filename, dxf } = exportFlatPatternDXF(sm.flatPattern, sm.partName);
        triggerBinaryDownload(new TextEncoder().encode(dxf), filename, 'application/dxf');
        showToast(`Exported press-brake ${filename}`);
      }
    },
    [showToast]
  );

  const activeMotionTransforms = physicsTransforms ?? motionTransforms;
  const activeStressVertexColors =
    showWallThickness && wallThicknessReport
      ? wallThicknessReport.vertexColors
      : showStressHeatmap && activeStressReport
        ? activeStressReport.vertexColors
        : null;
  const activeVertexDisplacements =
    showStressHeatmap && !showWallThickness && solverMode === 'voxel-fem' && femReport
      ? femReport.vertexDisplacementsMm
      : null;
  const effectiveDeformationScale = activeVertexDisplacements
    ? deformationScale * (animateDeformation ? animDeformPhase : 1)
    : 0;

  const handleAutoDetectMotion = useCallback(() => {
    motionCustomizedRef.current = false;
    const detected = autoDetectMechanism(parts, code);
    setMotionTracks(detected);
    setMotionTimeSec(0);
    showToast(`Detected ${detected.length} mechanism joint${detected.length === 1 ? '' : 's'}`);
  }, [code, parts, showToast]);

  const handleChangeMotionTracks = useCallback((next: MotionTrack[]) => {
    motionCustomizedRef.current = true;
    setMotionTracks(next);
  }, []);

  const handleToggleMotionPlay = useCallback(() => {
    setMotionPlaying((prev) => {
      const next = !prev;
      if (next) {
        setExplodeFactor(0);
        setGizmoMode('none');
      }
      return next;
    });
  }, []);

  // Push undo snapshot before discrete mutations (pure, React 18 StrictMode-safe)
  const commitCodeWithUndo = useCallback((nextCode: string, span?: Span | null) => {
    const prev = codeRef.current;
    if (prev === nextCode) return;
    codeRef.current = nextCode;
    setCode(nextCode);
    setUndoStack((hist) => [...hist.slice(-39), prev]);
    setRedoStack([]);
    if (span) {
      setHighlightSpan(span);
      window.setTimeout(() => setHighlightSpan(null), 1800);
    }
  }, []);

  const handleUndo = useCallback(() => {
    const hist = undoStackRef.current;
    if (hist.length === 0) return;
    const previous = hist[hist.length - 1];
    const curr = codeRef.current;
    codeRef.current = previous;
    setUndoStack(hist.slice(0, -1));
    setRedoStack((r) => [...r.slice(-39), curr]);
    setCode(previous);
    showToast('Undo');
  }, [showToast]);

  const handleRedo = useCallback(() => {
    const hist = redoStackRef.current;
    if (hist.length === 0) return;
    const next = hist[hist.length - 1];
    const curr = codeRef.current;
    codeRef.current = next;
    setRedoStack(hist.slice(0, -1));
    setUndoStack((u) => [...u.slice(-39), curr]);
    setCode(next);
    showToast('Redo');
  }, [showToast]);

  // Slider drag -> surgical param rewrite
  const handleChangeParam = useCallback((name: string, valueMm: number) => {
    fastDebounceRef.current = true;
    setCode((prev) => rewriteParamValue(prev, name, valueMm));
  }, []);

  // Add new parameter cleanly
  const handleAddParam = useCallback(() => {
    const existing = new Set(params.map((p) => p.name));
    let idx = 1;
    let name = 'size';
    while (existing.has(name)) {
      name = `size_${++idx}`;
    }
    const line = `param ${name} = 20mm [5mm..100mm]\n`;
    commitCodeWithUndo(line + code);
    showToast(`Added param ${name}`);
  }, [code, commitCodeWithUndo, params, showToast]);

  // Bidirectional 3D Direct Manipulation -> clean pipe rewrite
  const handleApplyPipe = useCallback(
    (
      callee: string,
      pipeCall: string,
      partName: string,
      upsert: boolean,
      keepOpen = false
    ) => {
      fastDebounceRef.current = upsert || keepOpen;
      directActionPendingRef.current = true;
      if (upsert) {
        setCode((prev) => upsertTrailingPipe(prev, callee, pipeCall, partName));
        if (!keepOpen) {
          setSelection(null);
          setGizmoMode('none');
          showToast(`Applied |> ${pipeCall}`);
        }
      } else {
        const { code: nextCode, insertedSpan } = appendPipeOperation(code, pipeCall, partName);
        commitCodeWithUndo(nextCode, insertedSpan);
        if (!keepOpen) {
          setSelection(null);
          setGizmoMode('none');
          showToast(`Applied |> ${pipeCall}`);
        }
      }
    },
    [code, commitCodeWithUndo, showToast]
  );

  // 3D Transform / Push-Pull Gizmo Commit -> surgical .forma rewrite!
  const handleGizmoCommit = useCallback(
    (payload: GizmoCommitPayload) => {
      directActionPendingRef.current = true;
      if (payload.kind === 'translate' && payload.delta) {
        const [dx, dy, dz] = payload.delta;
        if (Math.abs(dx) < 1e-3 && Math.abs(dy) < 1e-3 && Math.abs(dz) < 1e-3) return;
        const { code: nextCode, insertedSpan } = applyTranslateDelta(
          code,
          payload.partName,
          dx,
          dy,
          dz
        );
        commitCodeWithUndo(nextCode, insertedSpan);
        showToast(`Moved ${payload.partName} (Δ ${dx.toFixed(1)}, ${dy.toFixed(1)}, ${dz.toFixed(1)} mm)`);
      } else if (payload.kind === 'rotate' && payload.rotationDeg) {
        const [rx, ry, rz] = payload.rotationDeg;
        if (Math.abs(rx) < 1e-3 && Math.abs(ry) < 1e-3 && Math.abs(rz) < 1e-3) return;
        const { code: nextCode, insertedSpan } = applyRotateDelta(
          code,
          payload.partName,
          rx,
          ry,
          rz
        );
        commitCodeWithUndo(nextCode, insertedSpan);
        const rotDesc = [
          Math.abs(rx) >= 0.05 ? `X ${rx > 0 ? '+' : ''}${rx.toFixed(0)}°` : '',
          Math.abs(ry) >= 0.05 ? `Y ${ry > 0 ? '+' : ''}${ry.toFixed(0)}°` : '',
          Math.abs(rz) >= 0.05 ? `Z ${rz > 0 ? '+' : ''}${rz.toFixed(0)}°` : '',
        ]
          .filter(Boolean)
          .join(' ');
        showToast(`Rotated ${payload.partName} (${rotDesc})`);
      } else if (payload.kind === 'extrude' && payload.distanceMm !== undefined && payload.faceSelector) {
        const dist = Math.round(payload.distanceMm * 100) / 100;
        if (Math.abs(dist) < 0.05) return;
        const pipeCall = `extrude_face(face: ${payload.faceSelector}, distance: ${dist}mm)`;
        const { code: nextCode, insertedSpan } = appendPipeOperation(code, pipeCall, payload.partName);
        commitCodeWithUndo(nextCode, insertedSpan);
        setSelection(null);
        setGizmoMode('none');
        showToast(`Push/Pull ${dist > 0 ? '+' : ''}${dist}mm`);
      } else if (
        (payload.kind === 'fillet' || payload.kind === 'chamfer') &&
        payload.radiusMm !== undefined &&
        payload.edgeSelector
      ) {
        const val = Math.round(payload.radiusMm * 100) / 100;
        if (val < 0.1) return;
        const pipeCall =
          payload.kind === 'fillet'
            ? `fillet(edges: ${payload.edgeSelector}, r: ${val}mm)`
            : `chamfer(edges: ${payload.edgeSelector}, d: ${val}mm)`;
        const { code: nextCode, insertedSpan } = appendPipeOperation(code, pipeCall, payload.partName);
        commitCodeWithUndo(nextCode, insertedSpan);
        setSelection(null);
        setGizmoMode('none');
        showToast(`${payload.kind === 'fillet' ? 'Filleted' : 'Chamfered'} ${val}mm`);
      }
    },
    [code, commitCodeWithUndo, showToast]
  );

  // Quick Add Primitive / Stdlib Part
  const handleInsertPrimitive = useCallback(
    (baseName: string, exprCode: string) => {
      const nextCode = appendPrimitivePart(code, baseName, exprCode);
      commitCodeWithUndo(nextCode);
      showToast(`Added part ${baseName}`);
    },
    [code, commitCodeWithUndo, showToast]
  );

  // Wave 2A Quick Part Ops: Duplicate (⌘D), Mirror, Suppress, Mate, Local Git Folder
  const handleDuplicatePart = useCallback(
    (partName: string) => {
      const res = duplicatePart(code, partName, [30, 0, 0]);
      commitCodeWithUndo(res.code, res.insertedSpan);
      showToast(`Duplicated ${partName} → ${res.newPartName}`);
    },
    [code, commitCodeWithUndo, showToast]
  );

  const handleMirrorPart = useCallback(
    (partName: string, plane: 'XY' | 'XZ' | 'YZ', keepOriginal = true) => {
      const res = mirrorPart(code, partName, plane, keepOriginal);
      commitCodeWithUndo(res.code, res.insertedSpan);
      showToast(
        res.newPartName
          ? `Mirrored ${partName} → ${res.newPartName} (${plane})`
          : `Flipped ${partName} across ${plane}`
      );
    },
    [code, commitCodeWithUndo, showToast]
  );

  const handleSuppressPart = useCallback(
    (partName: string) => {
      const res = toggleSuppressPart(code, partName);
      commitCodeWithUndo(res.code);
      setSelection(null);
      showToast(res.suppressed ? `Suppressed ${partName}` : `Restored ${partName}`);
    },
    [code, commitCodeWithUndo, showToast]
  );

  const handleMateParts = useCallback(
    (
      movingName: string,
      anchorName: string,
      kind: 'concentric' | 'coincident_top' | 'center'
    ) => {
      const movingIdx = parts.findIndex((p) => p.name === movingName);
      const anchorIdx = parts.findIndex((p) => p.name === anchorName);
      if (movingIdx === -1 || anchorIdx === -1) return;

      // Prefer declarative persistent parametric mates whenever anchor is declared before moving part!
      if (anchorIdx < movingIdx) {
        const pipeCall =
          kind === 'concentric'
            ? `align_xy(${anchorName})`
            : kind === 'coincident_top'
              ? `sit_on(${anchorName})`
              : `mate_center(${anchorName})`;
        const { code: nextCode, insertedSpan } = appendPipeOperation(code, pipeCall, movingName);
        commitCodeWithUndo(nextCode, insertedSpan);
        showToast(`Persistent mate: ${movingName} |> ${pipeCall}`);
        return;
      }

      const moving = parts[movingIdx];
      const anchor = parts[anchorIdx];

      let sol;
      if (kind === 'concentric') {
        sol = solveAssemblyMate(moving, anchor, { kind: 'concentric', axis: 'Z' });
      } else if (kind === 'coincident_top') {
        const movingBottom =
          moving.faces.find((f) => f.semantic === 'bottom') ??
          moving.faces.reduce((best, f) => (f.normal[2] < best.normal[2] ? f : best), moving.faces[0]);
        const anchorTop =
          anchor.faces.find((f) => f.semantic === 'top') ??
          anchor.faces.reduce((best, f) => (f.normal[2] > best.normal[2] ? f : best), anchor.faces[0]);
        if (!movingBottom || !anchorTop) return;
        sol = solveAssemblyMate(moving, anchor, {
          kind: 'coincident',
          movingFace: movingBottom,
          anchorFace: anchorTop,
        });
      } else {
        sol = solveAssemblyMate(moving, anchor, { kind: 'center_align', axes: ['X', 'Y', 'Z'] });
      }

      const { code: nextCode, insertedSpan } = applyTranslateDelta(
        code,
        movingName,
        sol.dx,
        sol.dy,
        sol.dz
      );
      commitCodeWithUndo(nextCode, insertedSpan);
      showToast(`Mated: ${sol.summary}`);
    },
    [code, commitCodeWithUndo, parts, showToast]
  );

  const handleOpenLocalFolder = useCallback(async () => {
    if (!isLocalFolderSupported()) {
      showToast('Local folder sync requires Chromium/Chrome File System Access API', 'warn');
      return;
    }
    try {
      const handle = await openLocalProjectFolder();
      if (!handle) return;
      setLocalProject(handle);
      // Load any STEP files discovered in the folder straight into OpenCASCADE worker
      const client = kernelRef.current;
      if (client) {
        for (const [name, stepText] of Object.entries(handle.stepAssets)) {
          client.setImportedAsset(name, stepText);
        }
        setImportedStepNames(Object.keys(client.getImportedAssets()));
        setAssetVersion((v) => v + 1);
      }
      const formaPaths = Object.keys(handle.files).sort();
      if (formaPaths.length > 0) {
        const entry = formaPaths[0];
        setActiveProjectFile(entry);
        setActivePresetId(sanitizeIdent(entry));
        commitCodeWithUndo(handle.files[entry]);
        showToast(`Opened repo "${handle.rootName}" (${formaPaths.length} .forma files)`);
      } else {
        showToast(`Opened folder "${handle.rootName}" (no .forma files found yet)`, 'warn');
      }
    } catch (err) {
      showToast(`Folder sync failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  }, [commitCodeWithUndo, showToast]);

  // 3D Measure Tool point picking
  const handleToggleMeasure = useCallback(() => {
    setMeasureActive((prev) => {
      const next = !prev;
      if (next) {
        setGizmoMode('none');
        setMeasurePoints([null, null]);
        showToast('Measure mode — click any two points in 3D');
      } else {
        setMeasurePoints([null, null]);
      }
      return next;
    });
  }, [showToast]);

  const handleMeasurePickPoint = useCallback((pt: Vec3Tuple) => {
    setMeasurePoints(([a, b]) => {
      if (!a || (a && b)) {
        return [pt, null];
      }
      return [a, pt];
    });
  }, []);

  const handleClearMeasure = useCallback(() => {
    setMeasurePoints([null, null]);
    setMeasureActive(false);
  }, []);

  const handleInspectClearancePair = useCallback(
    (pointA: Vec3Tuple, pointB: Vec3Tuple, label: string) => {
      setExplodeFactor(0);
      setMeasurePoints([pointA, pointB]);
      showToast(`Inspecting clearance: ${label}`);
    },
    [showToast]
  );

  // Start Interactive 2D Sketch-on-Face or Cardinal Plane
  const handleStartSketch = useCallback(
    (target: 'XY' | 'XZ' | 'YZ' | 'face') => {
      let plane: SketchPlane = XY_GROUND_PLANE;
      if (target === 'XZ') {
        plane = XZ_FRONT_PLANE;
      } else if (target === 'YZ') {
        plane = YZ_RIGHT_PLANE;
      } else if (target === 'face' && selection?.kind === 'face' && selection.face) {
        const faceSel =
          selection.semanticSelector ??
          selection.geometricSelector ??
          selection.exactSelector ??
          `@face(${selection.face.index})`;
        plane = createPlaneFromFace(
          selection.face.centroid,
          selection.face.normal,
          `${selection.partName} · ${selection.semanticSelector ?? `@face(${selection.face.index})`}`,
          selection.partName,
          faceSel
        );
      }

      setGizmoMode('none');
      setMeasureActive(false);
      setSelection(null);
      setExplodeFactor(0);
      setSketchSession({
        active: true,
        plane,
        tool: 'rect',
        shapes: [],
        gridSnapMm: 2,
      });
      showToast(`Sketching on ${plane.label}`);
    },
    [selection, showToast]
  );

  const handleFinishSketch = useCallback(
    (op: SketchFinishOp, heightMm: number, extra?: { revolveAngleDeg?: number }) => {
      const generated = generateSketchCode(sketchSession, op, heightMm, extra);
      if (!generated.expression) {
        showToast('Draw at least one closed non-construction profile first');
        return;
      }
      const insertMode: 'new-part' | 'add' | 'cut' = op === 'revolve' ? 'new-part' : op;
      const { code: nextCode, insertedSpan } = insertSketchResult(
        code,
        generated.expression,
        insertMode,
        generated.partBaseName,
        generated.targetPartName
      );
      commitCodeWithUndo(nextCode, insertedSpan);
      setSketchSession(IDLE_SKETCH_SESSION);
      showToast(
        op === 'revolve'
          ? `Revolved sketch (${extra?.revolveAngleDeg ?? 360}°)`
          : op === 'cut'
            ? `Cut pocket (${heightMm}mm)`
            : op === 'add'
              ? `Extruded & joined (+${heightMm}mm)`
              : `Extruded new part (${heightMm}mm)`
      );
    },
    [code, commitCodeWithUndo, showToast, sketchSession]
  );

  const handleCancelSketch = useCallback(() => {
    setSketchSession(IDLE_SKETCH_SESSION);
    showToast('Exited sketch mode');
  }, [showToast]);

  // New Blank Custom Design
  const handleNewBlank = useCallback(() => {
    setLocalProject(null);
    setActiveProjectFile(null);
    setHiddenPartNames(new Set());
    setRollbackTarget(null);
    setActivePresetId('custom-blank');
    setSelection(null);
    setGizmoMode('none');
    setMeasureActive(false);
    setMeasurePoints([null, null]);
    setExplodeFactor(0);
    setSketchSession(IDLE_SKETCH_SESSION);
    commitCodeWithUndo(createBlankTemplate());
    setCameraCommand((prev) => ({ preset: 'iso', seq: (prev?.seq ?? 0) + 1 }));
    showToast('Blank canvas ready — press S to Sketch or ⌘K for parts');
  }, [commitCodeWithUndo, showToast]);

  // Load a showcase preset
  const handleSelectPreset = useCallback(
    (presetId: string) => {
      if (presetId === 'custom-blank') {
        handleNewBlank();
        return;
      }
      const preset = CAD_PRESETS.find((p) => p.id === presetId);
      if (!preset) return;
      setLocalProject(null);
      setActiveProjectFile(null);
      setHiddenPartNames(new Set());
      setRollbackTarget(null);
      setActivePresetId(preset.id);
      setSelection(null);
      setGizmoMode('none');
      setMeasureActive(false);
      setMeasurePoints([null, null]);
      setExplodeFactor(0);
      setMotionPlaying(false);
      setMotionTimeSec(0);
      motionCustomizedRef.current = false;
      setSketchSession(IDLE_SKETCH_SESSION);
      commitCodeWithUndo(preset.code);
      setCameraCommand((prev) => ({ preset: 'fit', seq: (prev?.seq ?? 0) + 1 }));
    },
    [commitCodeWithUndo, handleNewBlank]
  );

  const handleResetPreset = useCallback(() => {
    const preset = CAD_PRESETS.find((p) => p.id === activePresetId);
    if (!preset) {
      handleNewBlank();
      return;
    }
    setSelection(null);
    setGizmoMode('none');
    setMeasurePoints([null, null]);
    setExplodeFactor(0);
    setSketchSession(IDLE_SKETCH_SESSION);
    commitCodeWithUndo(preset.code);
    showToast(`Reset "${preset.name}"`);
  }, [activePresetId, commitCodeWithUndo, handleNewBlank, showToast]);

  // Select a part from Inspector or FeatureTree
  const handleSelectPart = useCallback((part: TessellatedPart) => {
    setSelection({
      kind: 'part',
      partId: part.id,
      partName: part.name,
      suggestedSelector: 'all',
    });
  }, []);

  const handleSelectPartByName = useCallback(
    (name: string) => {
      const part = parts.find((p) => p.name === name);
      if (part) handleSelectPart(part);
    },
    [handleSelectPart, parts]
  );

  const handleFocusSpan = useCallback((span: Span) => {
    setHighlightSpan({ ...span });
  }, []);

  // Zero-rebuild GPU Part Hide / Show / Isolate / Focus handlers
  const handleToggleHidePart = useCallback(
    (partName: string) => {
      setHiddenPartNames((prev) => {
        const next = new Set(prev);
        if (next.has(partName)) {
          next.delete(partName);
          showToast(`Shown ${partName}`);
        } else {
          next.add(partName);
          showToast(`Hidden ${partName}`);
        }
        return next;
      });
      setSelection((prev) => (prev?.partName === partName ? null : prev));
    },
    [showToast]
  );

  const handleIsolatePart = useCallback(
    (partName: string) => {
      const others = parts.map((p) => p.name).filter((n) => n !== partName);
      if (others.length === 0) return;
      setHiddenPartNames((prev) => {
        const alreadyIsolated =
          !prev.has(partName) && others.every((other) => prev.has(other));
        if (alreadyIsolated) {
          showToast('Showing all parts');
          return new Set();
        }
        showToast(`Isolated ${partName}`);
        return new Set(others);
      });
      setFocusPartCommand((c) => ({ partName, seq: (c?.seq ?? 0) + 1 }));
    },
    [parts, showToast]
  );

  const handleShowAllParts = useCallback(() => {
    setHiddenPartNames(new Set());
    showToast('Showing all parts');
  }, [showToast]);

  const handleFocusPart = useCallback(
    (partName: string) => {
      setHiddenPartNames((prev) => {
        if (!prev.has(partName)) return prev;
        const next = new Set(prev);
        next.delete(partName);
        return next;
      });
      handleSelectPartByName(partName);
      setFocusPartCommand((c) => ({ partName, seq: (c?.seq ?? 0) + 1 }));
    },
    [handleSelectPartByName]
  );

  const handleChangeRollback = useCallback(
    (next: RollbackTarget | null) => {
      setRollbackTarget(next);
      if (next) {
        showToast(`History preview: ${next.partName} @ step ${next.stepIndex + 1}`);
      } else {
        showToast('Rolled forward to latest feature');
      }
    },
    [showToast]
  );

  // Click a DFM overhang warning -> select & highlight that exact @face(n) in 3D!
  const handleSelectOverhangFace = useCallback(
    (partName: string, faceIndex: number) => {
      const part = viewportParts.find((p) => p.name === partName);
      if (!part) return;
      const face = part.faces.find((f) => f.index === faceIndex);
      if (!face) return;
      const cx = Math.round(face.centroid[0] * 100) / 100;
      const cy = Math.round(face.centroid[1] * 100) / 100;
      const cz = Math.round(face.centroid[2] * 100) / 100;
      const geoSel = `face(near: [${cx}mm, ${cy}mm, ${cz}mm])`;
      setSelection({
        kind: 'face',
        partId: part.id,
        partName: part.name,
        face,
        hitPoint: face.centroid,
        exactSelector: `@face(${face.index})`,
        geometricSelector: geoSel,
        semanticSelector: face.semantic,
        suggestedSelector: face.semantic ?? geoSel,
      });
    },
    [viewportParts]
  );

  // Import local .step / .stp file directly into OpenCASCADE WASM worker
  const ingestStepFile = useCallback(
    async (file: File) => {
      const client = kernelRef.current;
      if (!client) return;
      const text = await file.text();
      const safeName = file.name.trim();
      client.setImportedAsset(safeName, text);
      setImportedStepNames(Object.keys(client.getImportedAssets()));
      setAssetVersion((v) => v + 1);

      const basePartName = sanitizeIdent(safeName);
      const nextCode = appendPrimitivePart(code, basePartName, `import_step("${safeName}")`);
      commitCodeWithUndo(nextCode);
      setCameraCommand((prev) => ({ preset: 'fit', seq: (prev?.seq ?? 0) + 1 }));
      showToast(`Imported STEP: ${safeName}`);
    },
    [code, commitCodeWithUndo, showToast]
  );

  const handleImportStepClick = useCallback(() => {
    stepInputRef.current?.click();
  }, []);

  const handleStepFileChosen = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;
      void ingestStepFile(file);
      e.target.value = '';
    },
    [ingestStepFile]
  );

  const handleRemoveStepAsset = useCallback(
    (name: string) => {
      const client = kernelRef.current;
      if (!client) return;
      client.removeImportedAsset(name);
      setImportedStepNames(Object.keys(client.getImportedAssets()));
      setAssetVersion((v) => v + 1);
      showToast(`Removed STEP asset ${name}`);
    },
    [showToast]
  );

  // Real OpenCASCADE STEP / STL export
  const handleExport = useCallback(
    async (format: ExportFormat) => {
      const client = kernelRef.current;
      if (!client || isExporting) return;
      setIsExporting(true);
      try {
        let sourceToExport = code;
        if (localProject && activeProjectFile) {
          const mergedFiles = { ...localProject.files, [activeProjectFile]: code };
          const resolved = resolveProjectImports(activeProjectFile, mergedFiles);
          sourceToExport = resolved.bundledSource;
        }
        const res = await client.exportModel(sourceToExport, format);
        if (res.error) {
          showToast(`Export error: ${res.error}`);
        } else {
          const mime = format === 'step' ? 'application/step' : 'model/stl';
          triggerBinaryDownload(res.data, res.filename, mime);
          showToast(`Exported ${res.filename} (${(res.data.byteLength / 1024).toFixed(1)} KB)`);
        }
      } catch (err) {
        showToast(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setIsExporting(false);
      }
    },
    [activeProjectFile, code, isExporting, localProject, showToast]
  );

  // Multi-part 3MF export (Bambu Studio / PrusaSlicer / OrcaSlicer)
  const handleExport3mf = useCallback(() => {
    if (parts.length === 0) return;
    const { filename, data } = exportPartsTo3MF(parts, activePresetId || 'forma-model');
    triggerBinaryDownload(data, filename, 'model/3mf');
    showToast(`Exported ${filename} (${(data.byteLength / 1024).toFixed(1)} KB)`);
  }, [activePresetId, parts, showToast]);

  // 1:1 mm 2D SVG / DXF Laser & CNC projection export
  const handleExport2d = useCallback(
    (format: 'svg' | 'dxf', view: ProjectionView) => {
      if (parts.length === 0) return;
      if (format === 'svg') {
        const { filename, data } = exportPartsToSVG(parts, view, activePresetId || 'forma-model');
        triggerBinaryDownload(data, filename, 'image/svg+xml');
        showToast(`Exported 1:1 mm ${filename}`);
      } else {
        const { filename, data } = exportPartsToDXF(parts, view, activePresetId || 'forma-model');
        triggerBinaryDownload(data, filename, 'application/dxf');
        showToast(`Exported 1:1 mm ${filename}`);
      }
    },
    [activePresetId, parts, showToast]
  );

  // Save / Open local .forma files (writes directly to disk when a local Git folder is connected!)
  const handleSaveFile = useCallback(() => {
    if (localProject && activeProjectFile) {
      void localProject
        .saveFile(activeProjectFile, code)
        .then(() => {
          localProject.files[activeProjectFile] = code;
          showToast(`Saved ${activeProjectFile} to ${localProject.rootName}/`);
        })
        .catch((err) => {
          showToast(`Save failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
        });
      return;
    }
    const filename = `${activePresetId || 'model'}.forma`;
    const bytes = new TextEncoder().encode(code);
    triggerBinaryDownload(bytes, filename, 'text/plain;charset=utf-8');
    showToast(`Saved ${filename}`);
  }, [activePresetId, activeProjectFile, code, localProject, showToast]);

  const handleOpenFile = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleFileChosen = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;
      file.text().then((text) => {
        setLocalProject(null);
        setActiveProjectFile(null);
        setActivePresetId(sanitizeIdent(file.name));
        commitCodeWithUndo(text);
        setSelection(null);
        setCameraCommand((prev) => ({ preset: 'fit', seq: (prev?.seq ?? 0) + 1 }));
        showToast(`Opened ${file.name}`);
      });
      e.target.value = '';
    },
    [commitCodeWithUndo, showToast]
  );

  // Global drag-and-drop support for .step/.stp and .forma files
  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragOver(false);
      const file = e.dataTransfer.files?.[0];
      if (!file) return;
      const lower = file.name.toLowerCase();
      if (lower.endsWith('.step') || lower.endsWith('.stp')) {
        void ingestStepFile(file);
      } else if (lower.endsWith('.forma') || lower.endsWith('.txt')) {
        file.text().then((text) => {
          setLocalProject(null);
          setActiveProjectFile(null);
          setActivePresetId(sanitizeIdent(file.name));
          commitCodeWithUndo(text);
          setSelection(null);
          showToast(`Loaded ${file.name}`);
        });
      }
    },
    [commitCodeWithUndo, ingestStepFile, showToast]
  );

  // Wire local OpenCASCADE kernel directly into AI Co-Designer's 3-pass Compile-Verify-Repair loop!
  const handleVerifyAiCode = useCallback(
    async (candidateCode: string): Promise<VerifyCodeResult> => {
      let sourceToVerify = candidateCode;
      let importErrors: string[] = [];
      if (localProject && activeProjectFile) {
        const mergedFiles = { ...localProject.files, [activeProjectFile]: candidateCode };
        const resolved = resolveProjectImports(activeProjectFile, mergedFiles);
        sourceToVerify = resolved.bundledSource;
        importErrors = resolved.diagnostics
          .filter((d) => d.severity === 'error')
          .map((d) => `Line ${d.span.line}: ${d.message}`);
      }

      const { diagnostics: parseDiags } = parseForma(sourceToVerify);
      const parseErrors = parseDiags.filter((d) => d.severity === 'error');
      if (importErrors.length > 0 || parseErrors.length > 0) {
        return {
          ok: false,
          diagnostics: [
            ...importErrors,
            ...parseErrors.map((d) => `Line ${d.span.line}: ${d.message}`),
          ],
          partCount: 0,
        };
      }

      const client = kernelRef.current;
      if (!client) {
        return { ok: true, diagnostics: [], partCount: 0 };
      }

      const res = await client.build(sourceToVerify);
      const errors = res.diagnostics.filter((d) => d.severity === 'error');
      return {
        ok: errors.length === 0 && res.parts.length > 0,
        diagnostics: errors.map((d) => `Line ${d.span.line}: ${d.message}`),
        partCount: res.parts.length,
      };
    },
    [activeProjectFile, localProject]
  );

  // Build Command Palette (⌘K) Catalog
  const commands = useMemo<CommandItem[]>(() => {
    const items: CommandItem[] = [
      // Design
      {
        id: 'new-blank',
        title: 'New Blank Custom Design',
        subtitle: 'Clear editor and start on XY origin plane',
        category: 'Design',
        keywords: ['blank', 'empty', 'clear', 'custom', 'start'],
        run: handleNewBlank,
      },
      {
        id: 'sketch-xy',
        title: 'New 2D Sketch on XY Ground Plane',
        subtitle: 'Draw lines, rectangles, circles, or slots and extrude',
        category: 'Design',
        shortcut: 'S',
        keywords: ['draw', '2d', 'profile', 'polyline'],
        run: () => handleStartSketch('XY'),
      },
      {
        id: 'sketch-xz',
        title: 'New 2D Sketch on XZ Front Plane',
        subtitle: 'Sketch vertical profile on Y = 0 plane',
        category: 'Design',
        keywords: ['draw', 'front', 'vertical'],
        run: () => handleStartSketch('XZ'),
      },
      {
        id: 'sketch-yz',
        title: 'New 2D Sketch on YZ Right Plane',
        subtitle: 'Sketch side profile on X = 0 plane',
        category: 'Design',
        keywords: ['draw', 'side', 'right'],
        run: () => handleStartSketch('YZ'),
      },
      {
        id: 'import-step',
        title: 'Import STEP File (.step / .stp)',
        subtitle: 'Load an existing CAD part into OpenCASCADE WASM',
        category: 'Design',
        keywords: ['import', 'step', 'stp', 'external', 'pcb', 'motor'],
        run: handleImportStepClick,
      },
      {
        id: 'measure-tool',
        title: measureActive ? 'Exit 3D Tape Measure' : '3D Tape Measure (Point-to-Point)',
        subtitle: 'Measure exact Euclidean distance and ΔX/ΔY/ΔZ in mm',
        category: 'Design',
        shortcut: 'M',
        keywords: ['ruler', 'distance', 'caliper', 'dimension'],
        run: handleToggleMeasure,
      },
      // Standard Mechanical Hardware Library
      {
        id: 'std-gear',
        title: 'Insert Involute Spur Gear (20T, M2)',
        subtitle: 'spur_gear(teeth: 20, module: 2mm, thickness: 8mm, bore_d: 8mm)',
        category: 'Standard Parts',
        keywords: ['gear', 'cog', 'involute', 'teeth', 'gearbox'],
        run: () =>
          handleInsertPrimitive(
            'spur_gear',
            'spur_gear(teeth: 20, module: 2mm, thickness: 8mm, bore_d: 8mm) |> color("#4f8ef7")'
          ),
      },
      {
        id: 'std-bearing-608',
        title: 'Insert 608 Ball Bearing (22×8×7mm)',
        subtitle: 'bearing("608") with recessed raceway grooves',
        category: 'Standard Parts',
        keywords: ['bearing', '608', 'skateboard', 'roller'],
        run: () => handleInsertPrimitive('bearing_608', 'bearing("608") |> color("#94a3b8")'),
      },
      {
        id: 'std-bolt-m6',
        title: 'Insert ISO M6 Hex Bolt (24mm)',
        subtitle: 'hex_bolt("M6", length: 24mm)',
        category: 'Standard Parts',
        keywords: ['bolt', 'screw', 'fastener', 'm6', 'hex', 'iso'],
        run: () => handleInsertPrimitive('bolt_m6', 'hex_bolt("M6", length: 24mm) |> color("#60a5fa")'),
      },
      {
        id: 'std-nut-m6',
        title: 'Insert ISO M6 Hex Nut',
        subtitle: 'hex_nut("M6")',
        category: 'Standard Parts',
        keywords: ['nut', 'fastener', 'm6', 'hex', 'iso'],
        run: () => handleInsertPrimitive('nut_m6', 'hex_nut("M6") |> color("#fbbf24")'),
      },
      {
        id: 'std-tube',
        title: 'Insert Hollow Tube / Bushing (20×14×30mm)',
        subtitle: 'tube(od: 20mm, id: 14mm, h: 30mm)',
        category: 'Standard Parts',
        keywords: ['pipe', 'tube', 'bushing', 'spacer', 'ring'],
        run: () => handleInsertPrimitive('tube_part', 'tube(od: 20mm, id: 14mm, h: 30mm) |> color("#38bdf8")'),
      },
      {
        id: 'std-rib',
        title: 'Insert Structural Gusset Rib (25×20×4mm)',
        subtitle: 'rib(length: 25mm, height: 20mm, thickness: 4mm)',
        category: 'Standard Parts',
        keywords: ['rib', 'gusset', 'brace', 'bracket'],
        run: () => handleInsertPrimitive('gusset_rib', 'rib(length: 25mm, height: 20mm, thickness: 4mm) |> color("#10b981")'),
      },
      {
        id: 'std-sweep',
        title: 'Insert 3D Swept Elbow Pipe',
        subtitle: 'circle(d: 10mm) |> sweep(path: [...], bend_r: 8mm)',
        category: 'Standard Parts',
        keywords: ['sweep', 'pipe', 'elbow', 'tubular', 'handle', 'path'],
        run: () =>
          handleInsertPrimitive(
            'swept_pipe',
            'circle(d: 10mm) |> sweep(path: [[0mm, 0mm, 0mm], [0mm, 0mm, 28mm], [36mm, 0mm, 28mm]], bend_r: 8mm) |> color("#ec4899")'
          ),
      },
      {
        id: 'std-thread',
        title: 'Insert ISO M10 Helical Screw Thread',
        subtitle: 'thread(d: 10mm, pitch: 1.5mm, length: 16mm)',
        category: 'Standard Parts',
        keywords: ['thread', 'screw', 'helix', 'iso', 'm10', 'fastener'],
        run: () =>
          handleInsertPrimitive(
            'iso_thread',
            'thread(d: 10mm, pitch: 1.5mm, length: 16mm) |> color("#60a5fa")'
          ),
      },
      {
        id: 'std-helix',
        title: 'Insert 3D Helical Compression Spring',
        subtitle: 'helix(radius: 10mm, pitch: 4mm, turns: 3.5, wire_d: 2mm)',
        category: 'Standard Parts',
        keywords: ['spring', 'coil', 'helix', 'spiral'],
        run: () =>
          handleInsertPrimitive(
            'coil_spring',
            'helix(radius: 10mm, pitch: 4mm, turns: 3.5, wire_d: 2mm) |> color("#f59e0b")'
          ),
      },
      {
        id: 'std-sheet-metal',
        title: 'Insert Bent Sheet-Metal U-Channel',
        subtitle: 'sheet_metal(thickness: 2mm, base_w: 60mm, base_d: 40mm, flange_h: 20mm, sides: "U")',
        category: 'Standard Parts',
        keywords: ['sheet', 'metal', 'bend', 'flange', 'channel', 'tray', 'bracket'],
        run: () =>
          handleInsertPrimitive(
            'sheet_bracket',
            'sheet_metal(thickness: 2mm, base_w: 60mm, base_d: 40mm, flange_h: 20mm, sides: "U") |> color("#38bdf8")'
          ),
      },
      {
        id: 'std-text3d',
        title: 'Insert 3D Emboss / Engrave Text ("FORMA")',
        subtitle: 'text_3d("FORMA", size: 8mm, depth: 2mm)',
        category: 'Standard Parts',
        keywords: ['text', 'emboss', 'engrave', 'label', 'font', 'logo'],
        run: () =>
          handleInsertPrimitive(
            'label_text',
            'text_3d("FORMA", size: 8mm, depth: 2mm) |> color("#f59e0b")'
          ),
      },
      {
        id: 'open-local-folder',
        title: 'Open Local Git Repo Folder (Multi-File .forma)',
        subtitle: 'Edit & resolve import "./part.forma" directly on disk',
        category: 'Design',
        keywords: ['folder', 'git', 'repo', 'multi-file', 'import', 'project'],
        run: () => void handleOpenLocalFolder(),
      },
      // Primitives
      {
        id: 'prim-box',
        title: 'Insert Box (40×30×15mm)',
        category: 'Primitives',
        keywords: ['cube', 'block', 'rectangle'],
        run: () => handleInsertPrimitive('box_part', 'box(40mm, 30mm, 15mm)'),
      },
      {
        id: 'prim-cyl',
        title: 'Insert Cylinder (Ø24×30mm)',
        category: 'Primitives',
        keywords: ['rod', 'shaft', 'post'],
        run: () => handleInsertPrimitive('cyl_part', 'cylinder(d: 24mm, h: 30mm)'),
      },
      {
        id: 'prim-loft',
        title: 'Insert Square-to-Round Loft',
        subtitle: 'rect(36mm, 36mm, r: 4mm) |> loft(circle(d: 20mm), h: 32mm)',
        category: 'Primitives',
        keywords: ['loft', 'transition', 'nozzle', 'duct'],
        run: () =>
          handleInsertPrimitive(
            'loft_part',
            'rect(w: 36mm, h: 36mm, r: 4mm) |> loft(circle(d: 20mm), h: 32mm) |> color("#38bdf8")'
          ),
      },
      // View
      {
        id: 'view-fit',
        title: 'Fit Model to Viewport',
        category: 'View',
        shortcut: 'Space',
        run: () => setCameraCommand((c) => ({ preset: 'fit', seq: (c?.seq ?? 0) + 1 })),
      },
      {
        id: 'view-iso',
        title: 'Camera: Isometric View',
        category: 'View',
        shortcut: '0',
        run: () => setCameraCommand((c) => ({ preset: 'iso', seq: (c?.seq ?? 0) + 1 })),
      },
      {
        id: 'view-top',
        title: 'Camera: Top View (+Z)',
        category: 'View',
        shortcut: '1',
        run: () => setCameraCommand((c) => ({ preset: 'top', seq: (c?.seq ?? 0) + 1 })),
      },
      {
        id: 'view-xray',
        title: isXray ? 'Disable X-Ray Mode' : 'Toggle X-Ray Translucent Mode',
        category: 'View',
        shortcut: 'X',
        run: () => {
          setIsXray((prev) => {
            const next = !prev;
            setDisplayModeCommand((c) => ({
              mode: next ? 'xray' : 'shaded-edges',
              seq: (c?.seq ?? 0) + 1,
            }));
            return next;
          });
        },
      },
      // Export
      {
        id: 'exp-step',
        title: 'Export Exact B-Rep STEP (.step)',
        subtitle: 'ISO-10303-21 for SolidWorks, Fusion 360, CNC shops',
        category: 'Export',
        keywords: ['cad', 'cnc', 'step', 'stp'],
        run: () => void handleExport('step'),
      },
      {
        id: 'exp-3mf',
        title: 'Export Multi-Part 3MF (.3mf)',
        subtitle: 'Preserves part names, colors & mm scale for Bambu/PrusaSlicer',
        category: 'Export',
        keywords: ['3d print', 'bambu', 'prusa', 'slicer', '3mf'],
        run: handleExport3mf,
      },
      {
        id: 'exp-stl',
        title: 'Export Binary STL (.stl)',
        category: 'Export',
        keywords: ['3d print', 'mesh', 'stl'],
        run: () => void handleExport('stl'),
      },
      {
        id: 'exp-blueprint',
        title: 'Open 2D Engineering Blueprint Sheet (A4 / PDF)',
        subtitle: 'ISO third-angle Top / Front / Right / Iso views + dimensions + BOM',
        category: 'Export',
        keywords: ['drawing', 'blueprint', 'pdf', 'sheet', 'iso', 'techdraw', 'print'],
        run: () => setDrawingOpen(true),
      },
      {
        id: 'exp-svg',
        title: 'Export 1:1 mm 2D SVG (Top View)',
        subtitle: 'Deduplicated B-Rep edges for laser cutting',
        category: 'Export',
        keywords: ['laser', '2d', 'svg', 'drawing'],
        run: () => handleExport2d('svg', 'top'),
      },
      {
        id: 'exp-dxf',
        title: 'Export 1:1 mm 2D AutoCAD DXF (Top View)',
        subtitle: 'Millimeter LINE entities for LightBurn / CNC routing',
        category: 'Export',
        keywords: ['laser', 'cnc', '2d', 'dxf', 'autocad'],
        run: () => handleExport2d('dxf', 'top'),
      },
      // AI & Tools
      {
        id: 'tab-ai',
        title: 'Open AI Co-Designer (Ollama / Gemini / OpenAI / Bridge)',
        subtitle: '3-pass Compile-Verify-Repair loop with Spatial Grounding',
        category: 'AI & Tools',
        keywords: ['ai', 'llm', 'ollama', 'gemini', 'chat', 'generate'],
        run: () => setSidebarTab('ai'),
      },
      {
        id: 'tab-tree',
        title: 'Open Visual Feature Tree',
        subtitle: 'Inspect & delete parametric pipeline steps',
        category: 'AI & Tools',
        keywords: ['history', 'tree', 'features', 'solidworks'],
        run: () => setSidebarTab('tree'),
      },
      {
        id: 'tab-motion',
        title: motionPlaying ? 'Pause Mechanism Motion Simulation' : 'Simulate Mechanism / Gear Motion (60fps)',
        subtitle: 'Auto-detect meshing gears, bolts & revolute/prismatic joints',
        category: 'AI & Tools',
        keywords: ['motion', 'simulate', 'animate', 'gear', 'spin', 'joint', 'physics', 'try'],
        run: () => {
          setSidebarTab('dfm');
          setSimSubTab('motion');
          handleToggleMotionPlay();
        },
      },
      {
        id: 'tab-dfm',
        title: 'Open DFM, Mass & Assembly Clearance Analyzer',
        subtitle: 'Overhangs, center of mass, materials, exploded view',
        category: 'AI & Tools',
        keywords: ['dfm', 'mass', 'weight', 'overhang', 'collision', 'clearance', 'explode'],
        run: () => {
          setSidebarTab('dfm');
          setSimSubTab('dfm');
        },
      },
      {
        id: 'physics-drop-test',
        title: 'Run Rigid-Body Gravity Drop & Stability Test',
        subtitle: 'Drop assembly onto Z=0 floor with bounce, friction & tip-over check',
        category: 'AI & Tools',
        keywords: ['physics', 'drop', 'gravity', 'stability', 'tip', 'bounce', 'simulate'],
        run: () => {
          setSidebarTab('dfm');
          setSimSubTab('physics');
          handlePlayDropPhysics();
        },
      },
      {
        id: 'toggle-stress-heatmap',
        title: showStressHeatmap
          ? 'Hide 3D Structural Stress Heatmap (FEA / Voxel FEM)'
          : 'Show 3D Structural Stress Heatmap (3D Voxel FEM)',
        subtitle: 'Genuine 3D H8 finite-element Von Mises stress & exaggerated deflection',
        category: 'AI & Tools',
        keywords: ['stress', 'fea', 'fem', 'voxel', 'heatmap', 'load', 'deflection', 'safety', 'strength'],
        run: () => {
          setSidebarTab('dfm');
          setSimSubTab('physics');
          setShowWallThickness(false);
          setShowStressHeatmap((s) => !s);
        },
      },
      {
        id: 'toggle-wall-thickness',
        title: showWallThickness
          ? 'Hide 3D Wall-Thickness Heatmap'
          : 'Show 3D Wall-Thickness Heatmap',
        subtitle: 'Ray-cast local wall thickness check highlighting thin walls (<1.2mm) in red',
        category: 'AI & Tools',
        keywords: ['wall', 'thickness', 'thin', 'shell', 'print', 'mold', 'heatmap'],
        run: () => {
          setSidebarTab('dfm');
          setSimSubTab('physics');
          setShowStressHeatmap(false);
          setShowWallThickness((w) => !w);
        },
      },
      {
        id: 'std-snap-hook',
        title: 'Insert Snap-Fit Cantilever Hook',
        subtitle: 'snap_hook(width: 8mm, length: 18mm, thickness: 2.2mm, hook_depth: 2mm)',
        category: 'Standard Parts',
        keywords: ['snap', 'hook', 'clip', 'latch', 'plastic', 'enclosure'],
        run: () =>
          handleInsertPrimitive(
            'snap_clip',
            'snap_hook(width: 8mm, length: 18mm, thickness: 2.2mm, hook_depth: 2mm) |> material("petg")'
          ),
      },
      {
        id: 'std-enclosure-lip',
        title: 'Insert Interlocking Enclosure Lip',
        subtitle: 'enclosure_lip(w: 70mm, d: 46mm, wall: 2.5mm, lip_h: 3mm, clearance: 0.2mm)',
        category: 'Standard Parts',
        keywords: ['enclosure', 'lip', 'groove', 'case', 'mold', 'plastic'],
        run: () =>
          handleInsertPrimitive(
            'case_lip',
            'enclosure_lip(w: 70mm, d: 46mm, wall: 2.5mm, lip_h: 3mm, corner_r: 5mm, clearance: 0.2mm) |> material("abs")'
          ),
      },
      {
        id: 'rotate-gizmo-3d',
        title: 'Toggle 3D Rotate Gizmo (RGB Rings)',
        subtitle: 'Drag X/Y/Z rotation rings (5° snap / Shift 1°) to rewrite rotate(...)',
        category: 'Design',
        shortcut: 'R',
        keywords: ['rotate', 'turn', 'angle', 'gizmo', 'spin'],
        run: () => {
          if (parts.length === 0) return;
          const targetPart =
            (selection ? parts.find((p) => p.name === selection.partName) : null) ?? parts[0];
          setSelection({
            kind: 'part',
            partId: targetPart.id,
            partName: targetPart.name,
            suggestedSelector: 'all',
          });
          setGizmoMode((m) => (m === 'rotate' ? 'none' : 'rotate'));
        },
      },
      {
        id: 'copy-share-url',
        title: 'Copy Shareable URL Link (#code=...)',
        subtitle: 'Zero-backend compressed link encoding this entire parametric .forma model',
        category: 'Export',
        keywords: ['share', 'url', 'link', 'send', 'copy'],
        run: () => {
          void handleCopyShareLink();
        },
      },
      {
        id: 'show-quickstart',
        title: 'Show 30-Second Quickstart Guide',
        category: 'AI & Tools',
        keywords: ['tour', 'help', 'onboarding', 'quickstart', 'guide'],
        run: () => setShowOnboarding(true),
      },
      ...(sheetMetalParts.length > 0
        ? [
            {
              id: 'export-flat-dxf',
              title: `Export Sheet-Metal Flat Pattern DXF (${sheetMetalParts[0].partName})`,
              subtitle: `1:1 mm unfolded blank (${sheetMetalParts[0].flatPattern.flatWidthMm.toFixed(1)}×${sheetMetalParts[0].flatPattern.flatDepthMm.toFixed(1)}mm) with dashed bend lines`,
              category: 'Export' as const,
              keywords: ['sheet', 'metal', 'flat', 'pattern', 'unfold', 'bend', 'dxf'],
              run: () => handleExportFlatPattern(sheetMetalParts[0], 'dxf'),
            },
            {
              id: 'export-flat-svg',
              title: `Export Sheet-Metal Flat Pattern SVG (${sheetMetalParts[0].partName})`,
              subtitle: `1:1 mm laser/press-brake blueprint (${sheetMetalParts[0].flatPattern.bendCount} bends)`,
              category: 'Export' as const,
              keywords: ['sheet', 'metal', 'flat', 'pattern', 'unfold', 'bend', 'svg'],
              run: () => handleExportFlatPattern(sheetMetalParts[0], 'svg'),
            },
          ]
        : []),
      {
        id: 'open-hotkeys',
        title: 'Show Keyboard Shortcuts Cheatsheet',
        category: 'AI & Tools',
        shortcut: '?',
        run: () => setHotkeyModalOpen(true),
      },
    ];

    // Add all showcase presets dynamically
    for (const preset of CAD_PRESETS) {
      items.push({
        id: `preset-${preset.id}`,
        title: `Load Preset: ${preset.name}`,
        subtitle: preset.subtitle,
        category: 'Presets',
        keywords: ['example', 'template', preset.id],
        run: () => handleSelectPreset(preset.id),
      });
    }

    return items;
  }, [
    handleCopyShareLink,
    handleExport,
    handleExport2d,
    handleExport3mf,
    handleExportFlatPattern,
    handleImportStepClick,
    handleInsertPrimitive,
    handleNewBlank,
    handleOpenLocalFolder,
    handlePlayDropPhysics,
    handleSelectPreset,
    handleStartSketch,
    handleToggleMeasure,
    handleToggleMotionPlay,
    isXray,
    measureActive,
    motionPlaying,
    parts,
    selection,
    sheetMetalParts,
    showStressHeatmap,
    showWallThickness,
  ]);

  // Global Ergonomic CAD Hotkeys
  useCadHotkeys({
    isSketching: sketchSession.active,
    onToggleCommandPalette: () => setPaletteOpen((o) => !o),
    onDuplicate: () => {
      const targetName = selection?.partName ?? parts[0]?.name;
      if (targetName) handleDuplicatePart(targetName);
    },
    onToggleMeasure: handleToggleMeasure,
    onStartSketch: () => {
      if (sketchSession.active) return;
      handleStartSketch(selection?.kind === 'face' ? 'face' : 'XY');
    },
    onExtrude: () => {
      if (sketchSession.active) return;
      if (selection?.kind === 'face') {
        setForcedAction('extrude');
        setGizmoMode((m) => (m === 'extrude' ? 'none' : 'extrude'));
      }
    },
    onFillet: () => {
      if (selection) {
        setForcedAction('fillet');
        if (selection.kind === 'edge') setGizmoMode('fillet');
      }
    },
    onChamfer: () => {
      if (selection) {
        setForcedAction('chamfer');
        if (selection.kind === 'edge') setGizmoMode('chamfer');
      }
    },
    onHole: () => {
      if (selection?.kind === 'face') setForcedAction('hole');
    },
    onToggleMoveGizmo: () => {
      if (sketchSession.active) return;
      if (selection?.kind === 'part') {
        setGizmoMode((m) => (m === 'translate' ? 'none' : 'translate'));
      } else if (parts.length > 0) {
        const targetPart =
          (selection ? parts.find((p) => p.name === selection.partName) : null) ?? parts[0];
        setSelection({
          kind: 'part',
          partId: targetPart.id,
          partName: targetPart.name,
          suggestedSelector: 'all',
        });
        setGizmoMode('translate');
      }
    },
    onToggleRotateGizmo: () => {
      if (sketchSession.active) return;
      if (selection?.kind === 'part') {
        setGizmoMode((m) => (m === 'rotate' ? 'none' : 'rotate'));
      } else if (parts.length > 0) {
        const targetPart =
          (selection ? parts.find((p) => p.name === selection.partName) : null) ?? parts[0];
        setSelection({
          kind: 'part',
          partId: targetPart.id,
          partName: targetPart.name,
          suggestedSelector: 'all',
        });
        setGizmoMode('rotate');
      }
    },
    onSetSketchTool: (tool: SketchTool) => {
      if (!sketchSession.active) return;
      setSketchSession((prev) => ({ ...prev, tool }));
    },
    onCameraView: (preset) => {
      setCameraCommand((prev) => ({ preset, seq: (prev?.seq ?? 0) + 1 }));
    },
    onFitCamera: () => {
      setCameraCommand((prev) => ({ preset: 'fit', seq: (prev?.seq ?? 0) + 1 }));
    },
    onToggleXray: () => {
      setIsXray((prev) => {
        const next = !prev;
        setDisplayModeCommand((c) => ({
          mode: next ? 'xray' : 'shaded-edges',
          seq: (c?.seq ?? 0) + 1,
        }));
        return next;
      });
    },
    onUndo: handleUndo,
    onRedo: handleRedo,
    onSave: handleSaveFile,
    onToggleHelp: () => setHotkeyModalOpen((o) => !o),
    onEscape: () => {
      if (contextMenu) {
        setContextMenu(null);
      } else if (drawingOpen) {
        setDrawingOpen(false);
      } else if (paletteOpen) {
        setPaletteOpen(false);
      } else if (hotkeyModalOpen) {
        setHotkeyModalOpen(false);
      } else if (sketchSession.active) {
        handleCancelSketch();
      } else if (measureActive || measurePoints[0]) {
        handleClearMeasure();
      } else if (gizmoMode !== 'none') {
        setGizmoMode('none');
      } else if (selection) {
        setSelection(null);
      } else if (rollbackTarget) {
        setRollbackTarget(null);
        showToast('Rolled forward to latest feature');
      }
    },
  });

  // Draggable split-pane resizer
  const startResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setIsResizing(true);
    const onMove = (ev: MouseEvent) => {
      const clamped = Math.max(280, Math.min(window.innerWidth - 520, ev.clientX));
      setEditorWidth(clamped);
    };
    const onUp = () => {
      setIsResizing(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, []);

  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const statusKind = !kernelReady || isBuilding ? 'building' : errorCount > 0 ? 'error' : 'ready';
  const statusLabel = !kernelReady
    ? 'Loading WASM…'
    : isBuilding
      ? 'Building…'
      : errorCount > 0
        ? `${errorCount} Error${errorCount > 1 ? 's' : ''}`
        : `OCCT · ${Math.round(stats?.totalMs ?? 0)}ms`;

  return (
    <div
      className="forma-app"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragOver(true);
      }}
      onDragLeave={() => setIsDragOver(false)}
      onDrop={handleDrop}
    >
      {/* Hidden file inputs for .forma & .step files */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".forma,.txt"
        onChange={handleFileChosen}
        style={{ display: 'none' }}
      />
      <input
        ref={stepInputRef}
        type="file"
        accept=".step,.stp,.STEP,.STP"
        onChange={handleStepFileChosen}
        style={{ display: 'none' }}
      />

      {/* Top Studio Header Bar */}
      <header className="forma-header">
        <div className="forma-brand">
          <div className="forma-logo">
            <Box size={16} strokeWidth={2.3} />
          </div>
          <span className="forma-title">Forma</span>
          <span className="forma-badge">v1.2</span>
        </div>

        <div className="forma-header-center">
          <button
            type="button"
            className="forma-btn forma-btn--ghost forma-btn--xs"
            onClick={handleNewBlank}
            title="Start a blank custom CAD design"
          >
            <FilePlus2 size={13} />
            <span>New</span>
          </button>

          <button
            type="button"
            className={`forma-btn forma-btn--xs ${sketchSession.active ? 'forma-btn--primary' : 'forma-btn--ghost'}`}
            onClick={() =>
              sketchSession.active
                ? handleCancelSketch()
                : handleStartSketch(selection?.kind === 'face' ? 'face' : 'XY')
            }
            title="Sketch on selected face or XY ground plane (S)"
          >
            <PencilRuler size={13} />
            <span>Sketch</span>
            <kbd className="forma-kbd">S</kbd>
          </button>

          <button
            type="button"
            className="forma-btn forma-btn--ghost forma-btn--xs"
            onClick={() => setPaletteOpen(true)}
            title="Command Palette — search parts, gears, bearings, tools & exports (⌘K / Ctrl+K)"
          >
            <Search size={12} />
            <kbd className="forma-kbd">⌘K</kbd>
          </button>

          <select
            className="forma-preset-select"
            value={activePresetId}
            onChange={(e) => handleSelectPreset(e.target.value)}
            aria-label="Design Preset"
          >
            <option value="custom-blank">Blank Custom Canvas</option>
            {CAD_PRESETS.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {preset.name}
              </option>
            ))}
          </select>

          <button
            type="button"
            className="forma-btn forma-btn--ghost forma-btn--xs"
            onClick={handleResetPreset}
            title="Reset current design"
          >
            <RotateCcw size={13} />
          </button>

          <button
            type="button"
            className="forma-btn forma-btn--ghost forma-btn--xs"
            onClick={handleUndo}
            disabled={undoStack.length === 0}
            title="Undo (⌘/Ctrl+Z)"
          >
            <Undo2 size={13} />
          </button>

          <button
            type="button"
            className="forma-btn forma-btn--ghost forma-btn--xs"
            onClick={handleRedo}
            disabled={redoStack.length === 0}
            title="Redo (⌘/Ctrl+Shift+Z)"
          >
            <Redo2 size={13} />
          </button>
        </div>

        <div className="forma-header-right">
          <div className={`forma-status-pill forma-status-pill--${statusKind}`}>
            <span className="forma-status-dot" />
            <span className="tabular-nums">{statusLabel}</span>
          </div>

          <button
            type="button"
            className={`forma-btn forma-btn--xs ${motionPlaying ? 'forma-btn--primary' : 'forma-btn--ghost'}`}
            onClick={() => {
              setSidebarTab('dfm');
              setSimSubTab('motion');
              handleToggleMotionPlay();
            }}
            disabled={parts.length === 0}
            title={motionPlaying ? 'Pause 60fps mechanism simulation' : 'Simulate mechanism & meshing gear motion'}
          >
            {motionPlaying ? <Square size={12} /> : <Play size={12} />}
            <span>{motionPlaying ? 'Stop' : 'Simulate'}</span>
          </button>

          <button
            type="button"
            className="forma-btn forma-btn--ghost forma-btn--xs"
            onClick={() => setDrawingOpen(true)}
            disabled={parts.length === 0}
            title="Preview & print A4 ISO 2D Engineering Blueprint (SVG / PDF)"
          >
            <FileSpreadsheet size={13} />
            <span>Blueprint</span>
          </button>

          <button
            type="button"
            className={`forma-btn forma-btn--xs ${sidebarTab === 'ai' ? 'forma-btn--primary' : 'forma-btn--ghost'}`}
            onClick={() => setSidebarTab(sidebarTab === 'ai' ? 'params' : 'ai')}
            title="Open AI Co-Designer (BYOK Gemini / OpenAI / Local Ollama + Agent Bridge)"
          >
            <Sparkles size={13} />
            <span>AI</span>
          </button>

          <button
            type="button"
            className="forma-btn forma-btn--ghost forma-btn--xs"
            onClick={() => handleExport('step')}
            disabled={isExporting || parts.length === 0}
            title="Export exact B-Rep STEP file (.step)"
          >
            <Download size={13} />
            <span>STEP</span>
          </button>

          <button
            type="button"
            className="forma-btn forma-btn--primary forma-btn--xs"
            onClick={handleExport3mf}
            disabled={isExporting || parts.length === 0}
            title="Export multi-part 3MF with colors for Bambu/PrusaSlicer (.3mf)"
          >
            <Download size={13} />
            <span>3MF</span>
          </button>

          <button
            type="button"
            className="forma-btn forma-btn--ghost forma-btn--xs"
            onClick={() => void handleCopyShareLink()}
            title="Copy zero-backend shareable URL link (#code=...)"
            aria-label="Share CAD URL"
          >
            <Share2 size={13} />
          </button>

          <button
            type="button"
            className="forma-btn forma-btn--ghost forma-btn--xs"
            onClick={() => setHotkeyModalOpen(true)}
            title="Keyboard shortcuts (?)"
            aria-label="Keyboard shortcuts"
          >
            <HelpCircle size={14} />
          </button>
        </div>
      </header>

      {/* Main 3-Pane CAD Workstation */}
      <main className="forma-workspace">
        {/* Left Pane: .forma Parametric Code Editor */}
        <section className="forma-editor-pane" style={{ width: editorWidth, flexShrink: 0 }}>
          <div className="forma-pane-header">
            {localProject && Object.keys(localProject.files).length > 0 ? (
              <select
                value={activeProjectFile ?? ''}
                onChange={(e) => {
                  const nextFile = e.target.value;
                  if (activeProjectFile) {
                    localProject.files[activeProjectFile] = code;
                  }
                  setActiveProjectFile(nextFile);
                  setCode(localProject.files[nextFile] ?? '');
                }}
                style={{
                  background: 'rgba(255,255,255,0.06)',
                  color: '#93c5fd',
                  border: '1px solid rgba(79,142,247,0.35)',
                  borderRadius: 5,
                  padding: '2px 6px',
                  fontSize: 11,
                  fontFamily: 'JetBrains Mono, monospace',
                  maxWidth: 230,
                }}
                title={`Local folder: ${localProject.rootName}/`}
              >
                {Object.keys(localProject.files)
                  .sort()
                  .map((rel) => (
                    <option key={rel} value={rel}>
                      {localProject.rootName}/{rel}
                    </option>
                  ))}
              </select>
            ) : (
              <span className="forma-pane-title">{activePresetId}.forma</span>
            )}
            <span className="tabular-nums" style={{ fontSize: 11, color: '#64748b', fontFamily: 'JetBrains Mono, monospace' }}>
              {code.split('\n').length} lines
            </span>
          </div>
          <FormaEditor
            value={code}
            onChange={setCode}
            diagnostics={diagnostics}
            highlightSpan={highlightSpan}
          />
        </section>

        {/* Draggable Split Resizer */}
        <div
          className={`forma-resizer ${isResizing ? 'forma-resizer--active' : ''}`}
          onMouseDown={startResize}
          role="separator"
          aria-orientation="vertical"
          title="Drag to resize editor"
        />

        {/* Center Pane: Interactive 3D B-Rep Viewport + 2D Sketch Overlay + Direct Manipulation Bar */}
        <section className="forma-viewport-pane">
          <Viewport3D
            parts={viewportParts}
            selection={selection}
            onSelect={setSelection}
            isBuilding={!kernelReady || isBuilding}
            cameraCommand={cameraCommand}
            displayModeCommand={displayModeCommand}
            gizmoMode={gizmoMode}
            onGizmoCommit={handleGizmoCommit}
            sketchPlane={sketchSession.active ? sketchSession.plane : null}
            onProjectionBridgeReady={setSketchProjection}
            measureActive={measureActive}
            measurePoints={measurePoints}
            onMeasurePickPoint={handleMeasurePickPoint}
            onToggleMeasure={handleToggleMeasure}
            onClearMeasure={handleClearMeasure}
            motionTransforms={activeMotionTransforms}
            stressVertexColors={activeStressVertexColors}
            vertexDisplacementsMm={activeVertexDisplacements}
            deformationScale={effectiveDeformationScale}
            feaMeshEdges={femReport?.wireframeEdges ?? null}
            showFeaMesh={showFeaMesh}
            feaVisualSpec={feaVisualSpec}
            hiddenPartNames={hiddenPartNames}
            focusPartCommand={focusPartCommand}
            onSnapshotCaptured={(filename) => showToast(`Saved HD Studio PNG: ${filename}`)}
            onContextMenu={(payload) => setContextMenu(payload)}
          />

          <OnboardingBanner
            visible={
              showOnboarding &&
              !sketchSession.active &&
              !selection &&
              !drawingOpen &&
              !paletteOpen &&
              !hotkeyModalOpen
            }
            onDismiss={handleDismissOnboarding}
            onStartSketch={() => {
              handleDismissOnboarding();
              handleStartSketch('XY');
            }}
            onRunSimulate={() => {
              handleDismissOnboarding();
              setSidebarTab('dfm');
              setSimSubTab('physics');
              setShowStressHeatmap(true);
            }}
            onOpenPalette={() => {
              handleDismissOnboarding();
              setPaletteOpen(true);
            }}
            onCopyShareLink={() => {
              void handleCopyShareLink();
            }}
          />

          {sketchSession.active ? (
            <SketchOverlay
              session={sketchSession}
              projection={sketchProjection}
              onChangeSession={setSketchSession}
              onFinishSketch={handleFinishSketch}
              onCancelSketch={handleCancelSketch}
            />
          ) : (
            <DirectActionBar
              selection={selection}
              allPartNames={allPartNames}
              gizmoMode={gizmoMode}
              forcedAction={forcedAction}
              onClearSelection={() => {
                setSelection(null);
                setGizmoMode('none');
              }}
              onApplyPipe={handleApplyPipe}
              onInsertPrimitive={handleInsertPrimitive}
              onStartSketch={handleStartSketch}
              onImportStepClick={handleImportStepClick}
              onToggleGizmo={setGizmoMode}
              onDuplicatePart={handleDuplicatePart}
              onMirrorPart={handleMirrorPart}
              onMateParts={handleMateParts}
            />
          )}

          {toast && (
            <div
              style={{
                position: 'absolute',
                bottom: 60,
                left: '50%',
                transform: 'translateX(-50%)',
                zIndex: 45,
                maxWidth: 'calc(100% - 40px)',
                background:
                  toast.kind === 'error'
                    ? 'rgba(42, 14, 22, 0.95)'
                    : toast.kind === 'warn'
                      ? 'rgba(42, 28, 12, 0.95)'
                      : 'rgba(15, 19, 28, 0.94)',
                border: `1px solid ${
                  toast.kind === 'error'
                    ? 'rgba(244, 63, 94, 0.6)'
                    : toast.kind === 'warn'
                      ? 'rgba(245, 158, 11, 0.55)'
                      : 'rgba(79, 142, 247, 0.45)'
                }`,
                color:
                  toast.kind === 'error'
                    ? '#fecdd3'
                    : toast.kind === 'warn'
                      ? '#fde68a'
                      : '#e2e8f0',
                padding: '5px 12px',
                borderRadius: 999,
                fontSize: 11.5,
                fontFamily: 'JetBrains Mono, monospace',
                backdropFilter: 'blur(12px)',
                boxShadow: '0 8px 24px rgba(0,0,0,0.45)',
                pointerEvents: 'none',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {toast.text}
            </div>
          )}

          {isDragOver && (
            <div
              style={{
                position: 'absolute',
                inset: 12,
                zIndex: 50,
                borderRadius: 12,
                border: '2px dashed #4f8ef7',
                background: 'rgba(15, 23, 42, 0.84)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexDirection: 'column',
                gap: 8,
                color: '#e2e8f0',
                pointerEvents: 'none',
              }}
            >
              <Download size={28} color="#4f8ef7" />
              <div style={{ fontSize: 14, fontWeight: 600 }}>Drop .step or .forma file to import</div>
            </div>
          )}
        </section>

        {/* Right Sidebar: Params / Tree / DFM / AI Co-Designer / Inspector */}
        <aside
          className="forma-sidebar"
          style={{ width: sidebarTab === 'ai' ? 352 : 304, flexShrink: 0, transition: 'width 160ms ease' }}
        >
          <div className="forma-sidebar-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={sidebarTab === 'params'}
              className={`forma-sidebar-tab ${sidebarTab === 'params' ? 'forma-sidebar-tab--active' : ''}`}
              onClick={() => setSidebarTab('params')}
              title="Parametric Sliders"
            >
              <SlidersHorizontal size={12} />
              <span>Params</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sidebarTab === 'tree'}
              className={`forma-sidebar-tab ${sidebarTab === 'tree' ? 'forma-sidebar-tab--active' : ''}`}
              onClick={() => setSidebarTab('tree')}
              title="Visual Feature History Tree"
            >
              <GitBranch size={12} />
              <span>Tree</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sidebarTab === 'dfm'}
              className={`forma-sidebar-tab ${sidebarTab === 'dfm' ? 'forma-sidebar-tab--active' : ''}`}
              onClick={() => setSidebarTab('dfm')}
              title="Simulate Motion, DFM, Mass, Overhangs & Assembly Clearance"
            >
              <Gauge size={12} />
              <span>Sim</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sidebarTab === 'ai'}
              className={`forma-sidebar-tab ${sidebarTab === 'ai' ? 'forma-sidebar-tab--active' : ''}`}
              onClick={() => setSidebarTab('ai')}
              title="AI Co-Designer (Local Ollama / Gemini / OpenAI / Agent Bridge)"
            >
              <Sparkles size={12} />
              <span>AI</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sidebarTab === 'inspect'}
              className={`forma-sidebar-tab ${sidebarTab === 'inspect' ? 'forma-sidebar-tab--active' : ''}`}
              onClick={() => setSidebarTab('inspect')}
              title="Parts Inspector, Telemetry & Exports"
            >
              <Layers size={12} />
              <span>Export</span>
            </button>
          </div>

          <div className="forma-sidebar-content">
            {sidebarTab === 'params' && (
              <>
                <ConfigurationsPanel
                  source={code}
                  onApplyCode={(nextCode, label) => {
                    commitCodeWithUndo(nextCode);
                    showToast(label);
                  }}
                />
                <ParameterPanel
                  params={params}
                  onChangeParam={handleChangeParam}
                  onAddParam={handleAddParam}
                />
              </>
            )}

            {sidebarTab === 'tree' && (
              <FeatureTree
                source={code}
                selectedPartName={selection?.partName ?? null}
                onFocusSpan={handleFocusSpan}
                onDeleteStep={(nextCode, label) => {
                  commitCodeWithUndo(nextCode);
                  const isActionLabel =
                    label.startsWith('duplicated ') ||
                    label.startsWith('suppressed ') ||
                    label.startsWith('restored ');
                  showToast(
                    isActionLabel
                      ? `${label.charAt(0).toUpperCase()}${label.slice(1)}`
                      : `Removed ${label}`
                  );
                }}
                onSelectPartName={handleSelectPartByName}
                hiddenPartNames={hiddenPartNames}
                onToggleHidePart={handleToggleHidePart}
                onIsolatePart={handleIsolatePart}
                onShowAllParts={handleShowAllParts}
                onFocusPart={handleFocusPart}
                rollbackTarget={rollbackTarget}
                onChangeRollback={handleChangeRollback}
              />
            )}

            {sidebarTab === 'dfm' && (
              <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '1fr 1fr 1fr',
                    gap: 4,
                    padding: '8px 10px 4px',
                    borderBottom: '1px solid rgba(255,255,255,0.06)',
                  }}
                >
                  <button
                    type="button"
                    className={`forma-btn forma-btn--xs ${simSubTab === 'dfm' ? 'forma-btn--primary' : 'forma-btn--ghost'}`}
                    onClick={() => setSimSubTab('dfm')}
                  >
                    <Gauge size={11} />
                    <span>DFM</span>
                  </button>
                  <button
                    type="button"
                    className={`forma-btn forma-btn--xs ${simSubTab === 'motion' ? 'forma-btn--primary' : 'forma-btn--ghost'}`}
                    onClick={() => setSimSubTab('motion')}
                  >
                    <Play size={11} />
                    <span>Motion</span>
                  </button>
                  <button
                    type="button"
                    className={`forma-btn forma-btn--xs ${simSubTab === 'physics' ? 'forma-btn--primary' : 'forma-btn--ghost'}`}
                    onClick={() => setSimSubTab('physics')}
                  >
                    <Flame size={11} />
                    <span>Physics</span>
                  </button>
                </div>
                {simSubTab === 'dfm' ? (
                  <>
                    <AssertionsPanel
                      source={code}
                      report={assertionsReport}
                      onApplyCode={(nextCode, label) => {
                        commitCodeWithUndo(nextCode);
                        showToast(label);
                      }}
                    />
                    <DfmPanel
                      report={dfmReport}
                      clearanceReport={clearanceReport}
                      materialId={materialId}
                      onChangeMaterial={setMaterialId}
                      explodeFactor={explodeFactor}
                      onChangeExplodeFactor={setExplodeFactor}
                      partCount={parts.length}
                      onSelectOverhangFace={handleSelectOverhangFace}
                      onInspectClearancePair={handleInspectClearancePair}
                    />
                  </>
                ) : simSubTab === 'motion' ? (
                  <MotionPanel
                    parts={parts}
                    tracks={motionTracks}
                    playing={motionPlaying}
                    timeSec={motionTimeSec}
                    playbackRate={motionPlaybackRate}
                    onChangeTracks={handleChangeMotionTracks}
                    onTogglePlay={handleToggleMotionPlay}
                    onResetTime={() => {
                      setMotionPlaying(false);
                      setMotionTimeSec(0);
                    }}
                    onScrubTime={(t) => {
                      setMotionPlaying(false);
                      setMotionTimeSec(t);
                    }}
                    onChangePlaybackRate={setMotionPlaybackRate}
                    onAutoDetect={handleAutoDetectMotion}
                  />
                ) : (
                  <PhysicsStressPanel
                    parts={parts}
                    materialId={materialId}
                    stabilityReport={stabilityReport}
                    physicsConfig={physicsConfig}
                    onChangePhysicsConfig={setPhysicsConfig}
                    isPhysicsPlaying={physicsPlaying}
                    onPlayDrop={handlePlayDropPhysics}
                    onResetPhysics={handleResetPhysics}
                    stressOptions={stressOptions}
                    onChangeStressOptions={(next) => {
                      setStressOptions(next);
                      setShowWallThickness(false);
                      setShowStressHeatmap(true);
                    }}
                    stressReport={activeStressReport}
                    showStressHeatmap={showStressHeatmap}
                    onToggleStressHeatmap={(show) => {
                      if (show) setShowWallThickness(false);
                      setShowStressHeatmap(show);
                    }}
                    solverMode={solverMode}
                    onChangeSolverMode={(mode) => {
                      setSolverMode(mode);
                      setShowWallThickness(false);
                      setShowStressHeatmap(true);
                    }}
                    femMeta={
                      femReport
                        ? {
                            elementCount: femReport.elementCount,
                            nodeCount: femReport.nodeCount,
                            solveMs: femReport.solveMs,
                            iterations: femReport.iterations,
                            converged: femReport.converged,
                          }
                        : null
                    }
                    deformationScale={deformationScale}
                    onChangeDeformationScale={(scale) => {
                      setDeformationScale(scale);
                      if (scale > 0) {
                        setShowWallThickness(false);
                        setShowStressHeatmap(true);
                      }
                    }}
                    animateDeformation={animateDeformation}
                    onToggleAnimateDeformation={() => {
                      setAnimateDeformation((a) => {
                        const next = !a;
                        if (next) {
                          setShowWallThickness(false);
                          setShowStressHeatmap(true);
                          if (deformationScale <= 0) setDeformationScale(5);
                        }
                        return next;
                      });
                    }}
                    showWallThickness={showWallThickness}
                    onToggleWallThickness={(show) => {
                      if (show) setShowStressHeatmap(false);
                      setShowWallThickness(show);
                    }}
                    minSafeWallMm={minSafeWallMm}
                    onChangeMinSafeWallMm={(mm) => {
                      setMinSafeWallMm(mm);
                      setShowStressHeatmap(false);
                      setShowWallThickness(true);
                    }}
                    wallThicknessReport={wallThicknessReport}
                    fixedFaces={fixedFaces}
                    onChangeFixedFaces={(nextFaces) => {
                      setFixedFaces(nextFaces);
                      setSolverMode('voxel-fem');
                      setShowWallThickness(false);
                      setShowStressHeatmap(true);
                    }}
                    femLoads={femLoads}
                    onChangeFemLoads={(nextLoads) => {
                      setFemLoads(nextLoads);
                      setSolverMode('voxel-fem');
                      setShowWallThickness(false);
                      setShowStressHeatmap(true);
                    }}
                    selectedFaceHint={selectedFaceHint}
                    meshDensity={meshDensity}
                    onChangeMeshDensity={(d) => {
                      setMeshDensity(d);
                      setSolverMode('voxel-fem');
                      setShowWallThickness(false);
                      setShowStressHeatmap(true);
                    }}
                    conformingMesh={conformingMesh}
                    onToggleConformingMesh={(v) => {
                      setConformingMesh(v);
                      setSolverMode('voxel-fem');
                      setShowWallThickness(false);
                      setShowStressHeatmap(true);
                    }}
                    showFeaMesh={showFeaMesh}
                    onToggleShowFeaMesh={(v) => {
                      setShowFeaMesh(v);
                      if (v) setSolverMode('voxel-fem');
                    }}
                    meshQuality={femReport?.meshQuality ?? null}
                    brepMeshAudit={brepMeshAudit}
                    convergenceResult={convergenceResult}
                    onRunConvergence={handleRunConvergence}
                  />
                )}
              </div>
            )}

            {sidebarTab === 'ai' && (
              <AiCoDesigner
                currentCode={code}
                selection={selection}
                parts={parts}
                dfmWarnings={dfmWarnings}
                onApplyCode={(nextCode) => {
                  commitCodeWithUndo(nextCode);
                  showToast('Applied AI-verified .forma code');
                }}
                onVerifyCode={handleVerifyAiCode}
              />
            )}

            {sidebarTab === 'inspect' && (
              <InspectorPanel
                parts={parts}
                stats={stats}
                kernelName={kernelName}
                selectedPartId={selection?.partId ?? null}
                onSelectPart={handleSelectPart}
                onExport={handleExport}
                onExport3mf={handleExport3mf}
                onExport2d={handleExport2d}
                sheetMetalParts={sheetMetalParts}
                onExportFlatPattern={handleExportFlatPattern}
                onOpenDrawingSheet={() => setDrawingOpen(true)}
                isExporting={isExporting}
                onSaveFile={handleSaveFile}
                onOpenFile={handleOpenFile}
                onOpenLocalFolder={handleOpenLocalFolder}
                localFolderName={localProject?.rootName ?? null}
                importedStepNames={importedStepNames}
                onImportStepClick={handleImportStepClick}
                onRemoveStepAsset={handleRemoveStepAsset}
              />
            )}
          </div>
        </aside>
      </main>

      {/* CAD Right-Click Context Menu */}
      <ViewportContextMenu
        menu={contextMenu}
        onClose={() => setContextMenu(null)}
        onSketchFace={() => handleStartSketch('face')}
        onSketchXY={() => handleStartSketch('XY')}
        onPushPull={() => {
          setForcedAction('extrude');
          setGizmoMode('extrude');
        }}
        onHole={() => setForcedAction('hole')}
        onShell={() => setForcedAction('shell')}
        onFillet={() => setForcedAction('fillet')}
        onChamfer={() => setForcedAction('chamfer')}
        onMovePart={(partName) => {
          handleSelectPartByName(partName);
          setGizmoMode('translate');
        }}
        onRotatePart={(partName) => {
          handleSelectPartByName(partName);
          setGizmoMode('rotate');
        }}
        onDuplicatePart={handleDuplicatePart}
        onMirrorPart={(partName, plane) => handleMirrorPart(partName, plane, true)}
        onSuppressPart={handleSuppressPart}
        onAskAi={() => setSidebarTab('ai')}
        onInsertPrimitive={handleInsertPrimitive}
        onToggleMeasure={handleToggleMeasure}
        onFitView={() => setCameraCommand((c) => ({ preset: 'fit', seq: (c?.seq ?? 0) + 1 }))}
        onToggleXray={() => {
          setIsXray((prev) => {
            const next = !prev;
            setDisplayModeCommand((c) => ({
              mode: next ? 'xray' : 'shaded-edges',
              seq: (c?.seq ?? 0) + 1,
            }));
            return next;
          });
        }}
        onOpenCommandPalette={() => setPaletteOpen(true)}
      />

      {/* ISO A4 Multi-View 2D Engineering Blueprint Modal */}
      <DrawingPreviewModal
        open={drawingOpen}
        title={
          CAD_PRESETS.find((p) => p.id === activePresetId)?.name ??
          (activePresetId === 'custom-blank' ? 'Custom Design' : activePresetId)
        }
        parts={parts}
        dfmReport={dfmReport}
        onClose={() => setDrawingOpen(false)}
      />

      {/* Fuzzy Command Palette (⌘K / Ctrl+K) */}
      <CommandPalette
        open={paletteOpen}
        commands={commands}
        onClose={() => setPaletteOpen(false)}
      />

      {/* Keyboard Shortcuts Cheatsheet Modal (?) */}
      <HotkeyOverlay open={hotkeyModalOpen} onClose={() => setHotkeyModalOpen(false)} />
    </div>
  );
};

export default App;
