import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  Box,
  Boxes,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleSlash,
  Code2,
  Copy,
  Crosshair,
  Download,
  Expand,
  Eye,
  EyeOff,
  FileCode2,
  FileUp,
  FolderOpen,
  Link2,
  Maximize2,
  Minus,
  Move,
  PenTool,
  Pin,
  PinOff,
  Plus,
  Rotate3d,
  Ruler,
  ShieldAlert,
  Table2,
  Trash2,
  X,
} from 'lucide-react';
import { appendHardwareAssertion } from '../analysis/assertions';
import {
  MATERIAL_LIST,
  getMaterialSpec,
  type DfmReport,
  type MaterialId,
} from '../analysis/dfm';
import type {
  AssemblyClearanceReport,
  ClearanceStatus,
  PartPairClearance,
} from '../analysis/interference';
import type { Span } from '../dsl/ast';
import {
  addDeclarativeMate,
  buildBomRows,
  deleteMate,
  extractAssemblyModel,
  formatBomCsv,
  formatMateCall,
  setPartMaterial,
  toggleGroundPart,
  updateMateOffset,
  type AssemblyComponentInfo,
  type BomRow,
  type DofStatus,
  type ExplodeMode,
  type MateFace,
  type MateOpKind,
  type ParsedMate,
} from '../dsl/assembly';
import { buildFeatureTree, deleteTreePart } from '../dsl/featureTree';
import {
  appendPrimitivePart,
  duplicatePart,
  toggleSuppressPart,
} from '../dsl/rewriter';
import type { TessellatedPart } from '../kernel/types';

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export interface AssemblyHighlightSpec {
  partNames: string[];
  kind: 'collision' | 'clearance' | 'mate';
  witnessPoint?: [number, number, number];
  witnessPointB?: [number, number, number];
}

export interface AssemblyPanelProps {
  source: string;
  parts: TessellatedPart[];
  dfmReport: DfmReport | null;
  clearanceReport: AssemblyClearanceReport | null;
  selectedPartName?: string | null;
  hiddenPartNames?: ReadonlySet<string>;
  explodeFactor: number;
  onChangeExplodeFactor: (factor: number) => void;
  explodeMode?: ExplodeMode;
  onChangeExplodeMode?: (mode: ExplodeMode) => void;
  clearanceThresholdMm?: number;
  onChangeClearanceThresholdMm?: (thresholdMm: number) => void;
  isMotionPlaying?: boolean;
  onStopMotion?: () => void;
  activeHighlight?: AssemblyHighlightSpec | null;
  onHighlightAssembly?: (spec: AssemblyHighlightSpec | null) => void;
  onApplyCode: (nextCode: string, toastLabel: string, highlightSpan?: Span) => void;
  onFocusSpan?: (span: Span) => void;
  onSelectPartName?: (name: string) => void;
  onToggleHidePart?: (partName: string) => void;
  onIsolatePart?: (partName: string) => void;
  onShowAllParts?: () => void;
  onFocusPart?: (partName: string) => void;
  onActivateGizmo?: (partName: string, mode: 'translate' | 'rotate') => void;
  onInsertPrimitive?: (baseName: string, exprCode: string) => void;
  onImportStepClick?: () => void;
  importedStepNames?: string[];
  onRemoveStepAsset?: (name: string) => void;
  onOpenLocalFolder?: () => void;
  localFolderName?: string | null;
  projectFormaFiles?: string[];
  activeProjectFile?: string | null;
  onSelectProjectFile?: (relPath: string) => void;
  onOpenDrawingSheet?: () => void;
  onExportBomCsv?: (csv: string, filename: string) => void;
}

// ---------------------------------------------------------------------------
// Constants & Formatting Helpers
// ---------------------------------------------------------------------------

const MONO_FONT = "var(--font-mono, 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace)";

interface QuickInsertEntry {
  id: string;
  label: string;
  hint: string;
  baseName: string;
  exprCode: string;
}

const QUICK_INSERT_ITEMS: readonly QuickInsertEntry[] = [
  {
    id: 'box',
    label: 'Box',
    hint: '40×30×15 mm',
    baseName: 'box_part',
    exprCode: 'box(40mm, 30mm, 15mm)',
  },
  {
    id: 'cylinder',
    label: 'Cylinder',
    hint: 'Ø24×30 mm',
    baseName: 'cyl_part',
    exprCode: 'cylinder(d: 24mm, h: 30mm)',
  },
  {
    id: 'spur_gear',
    label: 'Spur Gear',
    hint: '20T · m2 · Ø8 bore',
    baseName: 'spur_gear',
    exprCode: 'spur_gear(teeth: 20, module: 2mm, thickness: 8mm, bore_d: 8mm) |> color("#4f8ef7")',
  },
  {
    id: 'bearing_608',
    label: '608 Bearing',
    hint: '22×8×7 mm',
    baseName: 'bearing_608',
    exprCode: 'bearing("608") |> color("#94a3b8")',
  },
  {
    id: 'bolt_m6',
    label: 'M6 Bolt',
    hint: 'ISO 4017 · 24 mm',
    baseName: 'bolt_m6',
    exprCode: 'hex_bolt("M6", length: 24mm) |> color("#60a5fa")',
  },
  {
    id: 'nut_m6',
    label: 'M6 Nut',
    hint: 'ISO 4032',
    baseName: 'nut_m6',
    exprCode: 'hex_nut("M6") |> color("#fbbf24")',
  },
  {
    id: 'tube',
    label: 'Tube',
    hint: 'OD20 / ID14 × 30 mm',
    baseName: 'tube_part',
    exprCode: 'tube(od: 20mm, id: 14mm, h: 30mm) |> color("#38bdf8")',
  },
];

const MATE_KIND_OPTIONS: readonly { kind: MateOpKind; label: string; title: string }[] = [
  { kind: 'sit_on', label: 'Sit On', title: 'Rest bottom face flush on anchor top (+Z)' },
  { kind: 'mate_flush', label: 'Flush', title: 'Mate flush to any face (top/bottom/left/right/front/back)' },
  { kind: 'align_xy', label: 'Align XY', title: 'Concentric XY center alignment' },
  { kind: 'mate_center', label: 'Center', title: '3D bounding-box center alignment (X, Y, Z)' },
];

const MATE_FACE_OPTIONS: readonly { face: MateFace; label: string }[] = [
  { face: 'top', label: 'Top' },
  { face: 'bottom', label: 'Bot' },
  { face: 'left', label: 'Left' },
  { face: 'right', label: 'Right' },
  { face: 'front', label: 'Front' },
  { face: 'back', label: 'Back' },
];

const EXPLODE_MODE_OPTIONS: readonly { mode: ExplodeMode; label: string }[] = [
  { mode: 'radial', label: 'Radial' },
  { mode: 'z', label: 'Z-Stack' },
  { mode: 'x', label: 'X-Axis' },
  { mode: 'y', label: 'Y-Axis' },
];

function fmtMass(grams: number): string {
  if (!Number.isFinite(grams) || grams < 0.05) return '0.0 g';
  if (grams >= 1000) return `${(grams / 1000).toFixed(2)} kg`;
  return `${grams.toFixed(1)} g`;
}

function fmtDim1(mm: number): string {
  if (!Number.isFinite(mm) || Math.abs(mm) < 0.05) return '0';
  const r = Math.round(mm * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

function fmtMateKindLabel(mate: ParsedMate): string {
  switch (mate.kind) {
    case 'sit_on':
      return 'Sit On';
    case 'align_xy':
      return 'Align XY';
    case 'mate_center':
      return 'Center';
    case 'mate_flush':
      return `Flush ${mate.face ?? 'top'}`;
  }
}

function dofBadgeStyle(
  status: DofStatus,
  dofCount: number
): { label: string; bg: string; border: string; color: string } {
  switch (status) {
    case 'grounded':
      return {
        label: 'Pinned 0 DOF',
        bg: 'rgba(79, 142, 247, 0.15)',
        border: 'rgba(79, 142, 247, 0.4)',
        color: '#93c5fd',
      };
    case 'constrained':
      return {
        label: 'Mated',
        bg: 'rgba(16, 185, 129, 0.14)',
        border: 'rgba(16, 185, 129, 0.36)',
        color: '#6ee7b7',
      };
    case 'partial':
      return {
        label: `Partial (${dofCount})`,
        bg: 'rgba(245, 158, 11, 0.14)',
        border: 'rgba(245, 158, 11, 0.36)',
        color: '#fcd34d',
      };
    case 'floating':
      return {
        label: '6 DOF',
        bg: 'rgba(148, 163, 184, 0.10)',
        border: 'rgba(148, 163, 184, 0.24)',
        color: '#94a3b8',
      };
  }
}

function clearanceBadgeStyle(status: ClearanceStatus): {
  bg: string;
  border: string;
  text: string;
  label: string;
} {
  switch (status) {
    case 'collision':
      return {
        bg: 'rgba(244, 63, 94, 0.14)',
        border: 'rgba(244, 63, 94, 0.4)',
        text: '#fda4af',
        label: 'COLLISION',
      };
    case 'tight':
      return {
        bg: 'rgba(245, 158, 11, 0.13)',
        border: 'rgba(245, 158, 11, 0.38)',
        text: '#fcd34d',
        label: 'TIGHT',
      };
    case 'touching':
      return {
        bg: 'rgba(56, 189, 248, 0.12)',
        border: 'rgba(56, 189, 248, 0.34)',
        text: '#7dd3fc',
        label: 'MATING',
      };
    case 'clear':
      return {
        bg: 'rgba(16, 185, 129, 0.10)',
        border: 'rgba(16, 185, 129, 0.3)',
        text: '#6ee7b7',
        label: 'CLEAR',
      };
  }
}

function effectivePairStatus(
  pair: PartPairClearance,
  thresholdMm: number
): ClearanceStatus {
  if (pair.status === 'collision' || pair.status === 'touching') {
    return pair.status;
  }
  return pair.minDistanceMm < thresholdMm ? 'tight' : 'clear';
}

function triggerCsvDownload(csv: string, filename: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function isHighlightMatching(
  active: AssemblyHighlightSpec | null | undefined,
  kind: AssemblyHighlightSpec['kind'],
  a: string,
  b: string
): boolean {
  if (!active || active.kind !== kind || active.partNames.length < 2) return false;
  return (
    (active.partNames[0] === a && active.partNames[1] === b) ||
    (active.partNames[0] === b && active.partNames[1] === a)
  );
}

// ---------------------------------------------------------------------------
// Compact Collapsible Section Shell
// ---------------------------------------------------------------------------

interface SectionCardProps {
  title: string;
  icon: React.ReactNode;
  badge?: React.ReactNode;
  open: boolean;
  onToggle: () => void;
  rightSlot?: React.ReactNode;
  children: React.ReactNode;
}

const SectionCard: React.FC<SectionCardProps> = ({
  title,
  icon,
  badge,
  open,
  onToggle,
  rightSlot,
  children,
}) => (
  <section
    style={{
      borderBottom: '1px solid var(--border-hairline, rgba(255,255,255,0.08))',
      background: 'rgba(13, 16, 23, 0.25)',
    }}
  >
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 6,
        padding: '7px 10px',
        background: open ? 'rgba(255,255,255,0.025)' : 'transparent',
      }}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        style={{
          flex: 1,
          minWidth: 0,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          border: 'none',
          background: 'transparent',
          color: '#cbd5e1',
          fontSize: 10.5,
          fontWeight: 700,
          letterSpacing: '0.06em',
          textTransform: 'uppercase',
          cursor: 'pointer',
          padding: 0,
          textAlign: 'left',
        }}
      >
        <span style={{ color: '#64748b', display: 'inline-flex', flexShrink: 0 }}>
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </span>
        <span style={{ display: 'inline-flex', flexShrink: 0 }}>{icon}</span>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {title}
        </span>
        {badge}
      </button>
      {rightSlot}
    </div>
    {open && <div style={{ padding: '6px 10px 10px' }}>{children}</div>}
  </section>
);

// ---------------------------------------------------------------------------
// Main Assembly Workbench Sidebar Component
// ---------------------------------------------------------------------------

export const AssemblyPanel: React.FC<AssemblyPanelProps> = ({
  source,
  parts,
  dfmReport,
  clearanceReport,
  selectedPartName = null,
  hiddenPartNames,
  explodeFactor,
  onChangeExplodeFactor,
  explodeMode: controlledExplodeMode,
  onChangeExplodeMode,
  clearanceThresholdMm: controlledThresholdMm,
  onChangeClearanceThresholdMm,
  isMotionPlaying = false,
  onStopMotion,
  activeHighlight = null,
  onHighlightAssembly,
  onApplyCode,
  onFocusSpan,
  onSelectPartName,
  onToggleHidePart,
  onIsolatePart,
  onShowAllParts,
  onFocusPart,
  onActivateGizmo,
  onInsertPrimitive,
  onImportStepClick,
  importedStepNames = [],
  onRemoveStepAsset,
  onOpenLocalFolder,
  localFolderName = null,
  projectFormaFiles = [],
  activeProjectFile = null,
  onSelectProjectFile,
  onOpenDrawingSheet,
  onExportBomCsv,
}) => {
  // Parsed declarative assembly model
  const model = useMemo(() => extractAssemblyModel(source), [source]);
  const featureTree = useMemo(() => buildFeatureTree(source), [source]);

  const partByName = useMemo(() => {
    const map = new Map<string, TessellatedPart>();
    for (const p of parts) {
      map.set(p.name, p);
    }
    return map;
  }, [parts]);

  const dfmPartByName = useMemo(() => {
    const map = new Map<string, NonNullable<DfmReport['parts']>[number]>();
    if (dfmReport) {
      for (const p of dfmReport.parts) {
        map.set(p.partName, p);
      }
    }
    return map;
  }, [dfmReport]);

  const activeComponents = useMemo(
    () => model.components.filter((c) => !c.suppressed),
    [model.components]
  );

  const activePartNames = useMemo(
    () => activeComponents.map((c) => c.name),
    [activeComponents]
  );

  // Section collapse state
  const [sectionsOpen, setSectionsOpen] = useState({
    components: true,
    mates: true,
    interference: true,
    explodeBom: true,
  });

  // Insert dropdown state
  const [insertMenuOpen, setInsertMenuOpen] = useState(false);
  const insertMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!insertMenuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (insertMenuRef.current && !insertMenuRef.current.contains(e.target as Node)) {
        setInsertMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', handlePointerDown);
    return () => window.removeEventListener('mousedown', handlePointerDown);
  }, [insertMenuOpen]);

  // Expanded component detail rows
  const [expandedParts, setExpandedParts] = useState<Record<string, boolean>>({});

  // Mate Builder state
  const [movingPart, setMovingPart] = useState<string>('');
  const [anchorPart, setAnchorPart] = useState<string>('');
  const [mateKind, setMateKind] = useState<MateOpKind>('sit_on');
  const [mateFace, setMateFace] = useState<MateFace>('right');
  const [mateOffsetText, setMateOffsetText] = useState<string>('0');
  const [mateDxText, setMateDxText] = useState<string>('0');
  const [mateDyText, setMateDyText] = useState<string>('0');
  const [mateError, setMateError] = useState<string | null>(null);

  // Sync Mate Builder selections when parts or selectedPartName change
  useEffect(() => {
    if (activePartNames.length === 0) {
      setMovingPart('');
      setAnchorPart('');
      return;
    }

    const pickDefaultAnchor = (exclude: string): string => {
      const groundedOther = activeComponents.find(
        (c) => c.grounded && c.name !== exclude
      )?.name;
      if (groundedOther) return groundedOther;
      return activePartNames.find((n) => n !== exclude) ?? '';
    };

    if (selectedPartName && activePartNames.includes(selectedPartName)) {
      setMovingPart(selectedPartName);
      setAnchorPart((prev) =>
        prev && prev !== selectedPartName && activePartNames.includes(prev)
          ? prev
          : pickDefaultAnchor(selectedPartName)
      );
      return;
    }

    setMovingPart((prev) => {
      const nextMoving =
        prev && activePartNames.includes(prev)
          ? prev
          : activePartNames[activePartNames.length - 1];
      setAnchorPart((prevAnchor) =>
        prevAnchor && prevAnchor !== nextMoving && activePartNames.includes(prevAnchor)
          ? prevAnchor
          : pickDefaultAnchor(nextMoving)
      );
      return nextMoving;
    });
  }, [activeComponents, activePartNames, selectedPartName]);

  // Interference filter & threshold state (supports controlled or local)
  const [localThresholdMm, setLocalThresholdMm] = useState<number>(0.3);
  const effectiveThresholdMm = controlledThresholdMm ?? localThresholdMm;
  const [clearanceFilter, setClearanceFilter] = useState<ClearanceStatus | 'all'>('all');

  const handleThresholdChange = (val: number) => {
    const safe = Number.isFinite(val) ? Math.max(0.05, Math.min(20, Math.round(val * 100) / 100)) : 0.3;
    setLocalThresholdMm(safe);
    onChangeClearanceThresholdMm?.(safe);
  };

  // Explode mode (supports controlled or local)
  const [localExplodeMode, setLocalExplodeMode] = useState<ExplodeMode>('radial');
  const effectiveExplodeMode = controlledExplodeMode ?? localExplodeMode;
  const handleExplodeModeChange = (mode: ExplodeMode) => {
    setLocalExplodeMode(mode);
    onChangeExplodeMode?.(mode);
  };

  // BOM grouping toggle
  const [groupIdentical, setGroupIdentical] = useState<boolean>(true);
  const bomRows = useMemo(
    () => buildBomRows(parts, dfmReport, groupIdentical),
    [parts, dfmReport, groupIdentical]
  );

  // Computed clearance statistics respecting effectiveThresholdMm
  const clearanceSummary = useMemo(() => {
    const pairs = clearanceReport?.pairs ?? [];
    let collisions = 0;
    let tight = 0;
    let mating = 0;
    let clear = 0;
    const enriched = pairs.map((pair) => {
      const status = effectivePairStatus(pair, effectiveThresholdMm);
      if (status === 'collision') collisions++;
      else if (status === 'tight') tight++;
      else if (status === 'touching') mating++;
      else clear++;
      return { pair, status };
    });
    return { collisions, tight, mating, clear, total: pairs.length, enriched };
  }, [clearanceReport, effectiveThresholdMm]);

  const hiddenCount = hiddenPartNames?.size ?? 0;

  // Derived mate builder preview & reorder indicator
  const parsedOffsetMm = useMemo(() => {
    const n = parseFloat(mateOffsetText);
    return Number.isFinite(n) ? n : 0;
  }, [mateOffsetText]);

  const parsedDxMm = useMemo(() => {
    const n = parseFloat(mateDxText);
    return Number.isFinite(n) ? n : 0;
  }, [mateDxText]);

  const parsedDyMm = useMemo(() => {
    const n = parseFloat(mateDyText);
    return Number.isFinite(n) ? n : 0;
  }, [mateDyText]);

  const matePreviewCall = useMemo(() => {
    if (!anchorPart) return '';
    return formatMateCall({
      anchorPart,
      kind: mateKind,
      face: mateKind === 'mate_flush' ? mateFace : undefined,
      offsetMm: mateKind === 'sit_on' || mateKind === 'mate_flush' ? parsedOffsetMm : undefined,
      dxMm: mateKind === 'align_xy' ? parsedDxMm : undefined,
      dyMm: mateKind === 'align_xy' ? parsedDyMm : undefined,
    });
  }, [anchorPart, mateKind, mateFace, parsedOffsetMm, parsedDxMm, parsedDyMm]);

  const willAutoReorder = useMemo(() => {
    if (!movingPart || !anchorPart || movingPart === anchorPart) return false;
    const mIdx = activePartNames.indexOf(movingPart);
    const aIdx = activePartNames.indexOf(anchorPart);
    return mIdx !== -1 && aIdx !== -1 && aIdx > mIdx;
  }, [activePartNames, movingPart, anchorPart]);

  // Handlers
  const handleQuickInsert = (item: QuickInsertEntry) => {
    setInsertMenuOpen(false);
    if (onInsertPrimitive) {
      onInsertPrimitive(item.baseName, item.exprCode);
    } else {
      const nextCode = appendPrimitivePart(source, item.baseName, item.exprCode);
      onApplyCode(nextCode, `Inserted ${item.label}`);
    }
  };

  const handleToggleGround = (partName: string) => {
    const res = toggleGroundPart(source, partName);
    onApplyCode(
      res.code,
      res.grounded ? `Pinned ${partName} (0 DOF)` : `Unpinned ${partName}`
    );
  };

  const handleToggleSuppress = (partName: string) => {
    const res = toggleSuppressPart(source, partName);
    onApplyCode(
      res.code,
      res.suppressed ? `Suppressed ${partName}` : `Restored ${partName}`
    );
  };

  const handleDuplicate = (partName: string) => {
    const res = duplicatePart(source, partName, [30, 0, 0]);
    if (res.code !== source) {
      onApplyCode(res.code, `Duplicated ${partName} → ${res.newPartName}`, res.insertedSpan);
    }
  };

  const handleDeletePart = (comp: AssemblyComponentInfo) => {
    const treeItem = featureTree.items.find(
      (it) => it.kind === 'part' && it.name === comp.name
    );
    if (!treeItem) return;
    const nextCode = deleteTreePart(source, treeItem);
    if (nextCode !== source) {
      onApplyCode(nextCode, `Deleted part ${comp.name}`);
    }
  };

  const handleChangePartMaterial = (partName: string, materialId: MaterialId) => {
    const nextCode = setPartMaterial(source, partName, materialId);
    if (nextCode !== source) {
      const spec = getMaterialSpec(materialId);
      onApplyCode(nextCode, `${partName} → ${spec.shortName}`);
    }
  };

  const handleSwapMateParts = () => {
    setMateError(null);
    setMovingPart(anchorPart);
    setAnchorPart(movingPart);
  };

  const handleAddMate = () => {
    setMateError(null);
    if (!movingPart || !anchorPart) {
      setMateError('Select both a moving part and an anchor part.');
      return;
    }
    const res = addDeclarativeMate(source, {
      movingPart,
      anchorPart,
      kind: mateKind,
      face: mateKind === 'mate_flush' ? mateFace : undefined,
      offsetMm: mateKind === 'sit_on' || mateKind === 'mate_flush' ? parsedOffsetMm : undefined,
      dxMm: mateKind === 'align_xy' ? parsedDxMm : undefined,
      dyMm: mateKind === 'align_xy' ? parsedDyMm : undefined,
    });
    if (res.error) {
      setMateError(res.error);
      return;
    }
    const toast = res.reordered
      ? `Mated ${movingPart} |> ${res.pipeCall} (auto-reordered)`
      : `Mated ${movingPart} |> ${res.pipeCall}`;
    onApplyCode(res.code, toast);
    onHighlightAssembly?.({
      partNames: [movingPart, anchorPart],
      kind: 'mate',
    });
  };

  const handleUpdateMateOffset = (mate: ParsedMate, nextOffsetMm: number) => {
    const clamped = Math.round(nextOffsetMm * 1000) / 1000;
    const nextCode = updateMateOffset(source, mate, clamped);
    if (nextCode !== source) {
      onApplyCode(nextCode, `Updated ${mate.partName} mate offset → ${clamped}mm`);
    }
  };

  const handleDeleteMate = (mate: ParsedMate) => {
    const nextCode = deleteMate(source, mate);
    if (nextCode !== source) {
      onApplyCode(nextCode, `Removed ${mate.kind}(${mate.anchorName}) from ${mate.partName}`);
    }
  };

  const handleAddAssertion = (rule: string, toastLabel: string) => {
    const nextCode = appendHardwareAssertion(source, rule);
    if (nextCode !== source) {
      onApplyCode(nextCode, toastLabel);
    }
  };

  const handleExportBomCsv = () => {
    const csv = formatBomCsv(bomRows);
    const filename = 'forma-bom.csv';
    if (onExportBomCsv) {
      onExportBomCsv(csv, filename);
    } else {
      triggerCsvDownload(csv, filename);
    }
  };

  const toggleSection = (key: keyof typeof sectionsOpen) => {
    setSectionsOpen((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const toggleExpandPart = (name: string) => {
    setExpandedParts((prev) => ({ ...prev, [name]: !prev[name] }));
  };

  // Totals for BOM footer
  const bomTotals = useMemo(() => {
    let totalQty = 0;
    let totalMass = 0;
    let totalCost = 0;
    for (const row of bomRows) {
      totalQty += row.qty;
      totalMass += row.totalMassGrams;
      totalCost += row.totalCostUsd;
    }
    return { totalQty, totalMass, totalCost };
  }, [bomRows]);

  const totalMassGrams = dfmReport?.totalMassGrams ?? bomTotals.totalMass;

  // Filtered clearance pairs
  const visibleClearancePairs = useMemo(() => {
    if (clearanceFilter === 'all') return clearanceSummary.enriched;
    return clearanceSummary.enriched.filter((item) => item.status === clearanceFilter);
  }, [clearanceSummary.enriched, clearanceFilter]);

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        background: 'var(--bg-surface, #131722)',
        color: 'var(--text-primary, #e6edf7)',
        fontSize: 12,
        userSelect: 'none',
      }}
      aria-label="Assembly Workbench"
    >
      {/* =================================================================== */}
      {/* Section 1: Header Summary Strip                                     */}
      {/* =================================================================== */}
      <div
        style={{
          flexShrink: 0,
          padding: '8px 10px',
          borderBottom: '1px solid var(--border-hairline, rgba(255,255,255,0.08))',
          background: 'linear-gradient(180deg, rgba(26,32,48,0.65), rgba(19,23,34,0.35))',
          display: 'flex',
          flexDirection: 'column',
          gap: 7,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 6,
          }}
        >
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <Boxes size={14} color="#4f8ef7" style={{ flexShrink: 0 }} />
            <span
              style={{
                fontSize: 11,
                fontWeight: 700,
                letterSpacing: '0.06em',
                textTransform: 'uppercase',
                color: '#cbd5e1',
              }}
            >
              Assembly
            </span>
            <span
              className="tabular-nums"
              style={{
                fontFamily: MONO_FONT,
                fontSize: 10,
                color: '#93c5fd',
                background: 'rgba(79,142,247,0.14)',
                border: '1px solid rgba(79,142,247,0.32)',
                borderRadius: 999,
                padding: '1px 6px',
              }}
            >
              {parts.length} {parts.length === 1 ? 'part' : 'parts'}
            </span>
          </div>

          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5, position: 'relative' }} ref={insertMenuRef}>
            {hiddenCount > 0 && onShowAllParts && (
              <button
                type="button"
                className="forma-btn forma-btn--xs"
                onClick={onShowAllParts}
                title={`Show ${hiddenCount} hidden part${hiddenCount > 1 ? 's' : ''}`}
                style={{
                  background: 'rgba(56,189,248,0.14)',
                  borderColor: 'rgba(56,189,248,0.38)',
                  color: '#bae6fd',
                  padding: '3px 7px',
                  fontSize: 10.5,
                }}
              >
                <Eye size={11} />
                <span>Show All</span>
              </button>
            )}

            <button
              type="button"
              className="forma-btn forma-btn--primary forma-btn--xs"
              onClick={() => setInsertMenuOpen((o) => !o)}
              aria-expanded={insertMenuOpen}
              aria-haspopup="menu"
              style={{ padding: '3px 8px', fontSize: 10.5 }}
            >
              <Plus size={11} />
              <span>Insert</span>
              <ChevronDown size={10} />
            </button>

            {insertMenuOpen && (
              <div
                role="menu"
                style={{
                  position: 'absolute',
                  top: 'calc(100% + 5px)',
                  right: 0,
                  width: 215,
                  zIndex: 60,
                  background: 'rgba(15, 19, 29, 0.98)',
                  border: '1px solid rgba(255,255,255,0.15)',
                  borderRadius: 8,
                  padding: 4,
                  boxShadow: '0 14px 36px rgba(0,0,0,0.6)',
                  backdropFilter: 'blur(12px)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 1,
                }}
              >
                <div
                  style={{
                    fontSize: 9.5,
                    fontWeight: 700,
                    letterSpacing: '0.06em',
                    textTransform: 'uppercase',
                    color: '#64748b',
                    padding: '4px 7px 3px',
                  }}
                >
                  Primitives &amp; Standard Parts
                </div>
                {QUICK_INSERT_ITEMS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitem"
                    onClick={() => handleQuickInsert(item)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      width: '100%',
                      padding: '5px 8px',
                      border: 'none',
                      borderRadius: 5,
                      background: 'transparent',
                      color: '#e2e8f0',
                      fontSize: 11.5,
                      cursor: 'pointer',
                      textAlign: 'left',
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.background = 'rgba(79,142,247,0.16)';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.background = 'transparent';
                    }}
                  >
                    <span style={{ fontWeight: 500 }}>{item.label}</span>
                    <span
                      style={{
                        fontFamily: MONO_FONT,
                        fontSize: 9.5,
                        color: '#64748b',
                      }}
                    >
                      {item.hint}
                    </span>
                  </button>
                ))}

                {(onImportStepClick || onOpenLocalFolder) && (
                  <div
                    style={{
                      height: 1,
                      background: 'rgba(255,255,255,0.08)',
                      margin: '4px 4px',
                    }}
                  />
                )}

                {onImportStepClick && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setInsertMenuOpen(false);
                      onImportStepClick();
                    }}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 7,
                      width: '100%',
                      padding: '5px 8px',
                      border: 'none',
                      borderRadius: 5,
                      background: 'transparent',
                      color: '#93c5fd',
                      fontSize: 11.5,
                      fontWeight: 500,
                      cursor: 'pointer',
                      textAlign: 'left',
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.background = 'rgba(79,142,247,0.16)';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.background = 'transparent';
                    }}
                  >
                    <FileUp size={12} />
                    <span>Import .step File…</span>
                  </button>
                )}

                {onOpenLocalFolder && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setInsertMenuOpen(false);
                      onOpenLocalFolder();
                    }}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 7,
                      width: '100%',
                      padding: '5px 8px',
                      border: 'none',
                      borderRadius: 5,
                      background: 'transparent',
                      color: '#cbd5e1',
                      fontSize: 11.5,
                      fontWeight: 500,
                      cursor: 'pointer',
                      textAlign: 'left',
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.background = 'rgba(255,255,255,0.08)';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.background = 'transparent';
                    }}
                  >
                    <FolderOpen size={12} />
                    <span>Open .forma Folder…</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Metrics Strip: Mates · Collisions · Total Mass */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 5,
          }}
        >
          <span
            className="tabular-nums"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              fontFamily: MONO_FONT,
              fontSize: 10,
              padding: '2px 7px',
              borderRadius: 999,
              background: 'rgba(255,255,255,0.04)',
              border: '1px solid rgba(255,255,255,0.09)',
              color: '#cbd5e1',
            }}
          >
            <Link2 size={10} color="#4f8ef7" />
            {model.mates.length} {model.mates.length === 1 ? 'mate' : 'mates'}
          </span>

          <button
            type="button"
            className="tabular-nums"
            onClick={() => {
              setSectionsOpen((prev) => ({ ...prev, interference: true }));
              if (clearanceSummary.collisions > 0) {
                setClearanceFilter('collision');
              }
            }}
            title="View interference & clearance checks"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              fontFamily: MONO_FONT,
              fontSize: 10,
              fontWeight: 600,
              padding: '2px 7px',
              borderRadius: 999,
              cursor: 'pointer',
              background:
                clearanceSummary.collisions > 0
                  ? 'rgba(244,63,94,0.16)'
                  : 'rgba(16,185,129,0.12)',
              border: `1px solid ${
                clearanceSummary.collisions > 0
                  ? 'rgba(244,63,94,0.42)'
                  : 'rgba(16,185,129,0.32)'
              }`,
              color: clearanceSummary.collisions > 0 ? '#fda4af' : '#6ee7b7',
            }}
          >
            {clearanceSummary.collisions > 0 ? (
              <ShieldAlert size={10} />
            ) : (
              <CheckCircle2 size={10} />
            )}
            <span>
              {clearanceSummary.collisions}{' '}
              {clearanceSummary.collisions === 1 ? 'collision' : 'collisions'}
            </span>
          </button>

          <span
            className="tabular-nums"
            style={{
              marginLeft: 'auto',
              fontFamily: MONO_FONT,
              fontSize: 10.5,
              fontWeight: 600,
              color: '#e2e8f0',
            }}
            title="Total estimated assembly mass"
          >
            {fmtMass(totalMassGrams)}
          </span>
        </div>
      </div>

      {/* Scrollable Workbench Body */}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
        {/* ================================================================= */}
        {/* Section 2: Components Browser                                     */}
        {/* ================================================================= */}
        <SectionCard
          title="Components"
          icon={<Box size={12} color="#4f8ef7" />}
          badge={
            <span
              className="tabular-nums"
              style={{
                fontFamily: MONO_FONT,
                fontSize: 9.5,
                color: '#94a3b8',
                background: 'rgba(255,255,255,0.06)',
                borderRadius: 999,
                padding: '1px 5px',
              }}
            >
              {activeComponents.length}
            </span>
          }
          open={sectionsOpen.components}
          onToggle={() => toggleSection('components')}
        >
          {activeComponents.length === 0 && model.suppressedParts.length === 0 ? (
            <div
              style={{
                padding: '10px 8px',
                borderRadius: 6,
                background: '#0d1017',
                border: '1px solid rgba(255,255,255,0.06)',
                color: '#64748b',
                fontSize: 11,
                lineHeight: 1.45,
              }}
            >
              No named <code style={{ fontFamily: MONO_FONT, color: '#93c5fd' }}>part</code>{' '}
              declarations yet. Click <strong>+ Insert</strong> above to add assembly components.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {activeComponents.map((comp) => {
                const livePart = partByName.get(comp.name);
                const dfmPart = dfmPartByName.get(comp.name);
                const isSelected = selectedPartName === comp.name;
                const isHidden = Boolean(hiddenPartNames?.has(comp.name));
                const isExpanded = Boolean(expandedParts[comp.name]);
                const dof = dofBadgeStyle(comp.dofStatus, comp.dofCount);
                const resolvedMat = getMaterialSpec(
                  comp.material ?? livePart?.material ?? dfmPart?.materialId,
                  dfmReport?.material.id ?? 'pla'
                );
                const swatchColor = livePart?.color || resolvedMat.pbr.colorHex;
                const dims = dfmPart?.bbox.size ?? livePart?.bbox.size ?? [0, 0, 0];
                const partMass =
                  dfmPart?.massGrams ??
                  ((livePart?.volumeMm3 ?? 0) / 1000) * resolvedMat.densityGCm3;

                return (
                  <div
                    key={comp.name}
                    style={{
                      borderRadius: 7,
                      border: `1px solid ${
                        isSelected
                          ? 'rgba(79,142,247,0.52)'
                          : isHidden
                            ? 'rgba(148,163,184,0.22)'
                            : 'rgba(255,255,255,0.08)'
                      }`,
                      borderStyle: isHidden ? 'dashed' : 'solid',
                      background: isSelected
                        ? 'linear-gradient(180deg, rgba(79,142,247,0.12), rgba(13,16,23,0.75))'
                        : 'rgba(13,16,23,0.68)',
                      opacity: isHidden ? 0.62 : 1,
                      overflow: 'hidden',
                    }}
                  >
                    {/* Main Component Row */}
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 5,
                        padding: '5px 6px 4px',
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => toggleExpandPart(comp.name)}
                        title={isExpanded ? 'Collapse details' : 'Expand material, mass & transform'}
                        aria-expanded={isExpanded}
                        style={{
                          width: 18,
                          height: 18,
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          border: 'none',
                          borderRadius: 4,
                          background: 'transparent',
                          color: '#64748b',
                          cursor: 'pointer',
                          padding: 0,
                          flexShrink: 0,
                        }}
                      >
                        {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          onSelectPartName?.(comp.name);
                          onFocusSpan?.(comp.span);
                        }}
                        title={`Select ${comp.name} (Line ${comp.line})`}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          border: 'none',
                          background: 'transparent',
                          color: '#e6edf7',
                          cursor: 'pointer',
                          padding: 0,
                          textAlign: 'left',
                        }}
                      >
                        <span
                          style={{
                            width: 8,
                            height: 8,
                            borderRadius: 2.5,
                            backgroundColor: swatchColor,
                            boxShadow: '0 0 0 1px rgba(255,255,255,0.22)',
                            flexShrink: 0,
                          }}
                        />
                        <span
                          style={{
                            fontFamily: MONO_FONT,
                            fontSize: 11.5,
                            fontWeight: 600,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {comp.name}
                        </span>
                      </button>

                      <span
                        title={
                          comp.constrainedAxes.length > 0
                            ? `${comp.dofCount} DOF · Locked: ${comp.constrainedAxes.join(', ')}`
                            : '6 DOF · Unconstrained (floating)'
                        }
                        style={{
                          flexShrink: 0,
                          fontFamily: MONO_FONT,
                          fontSize: 9.5,
                          fontWeight: 600,
                          padding: '1px 5px',
                          borderRadius: 999,
                          background: dof.bg,
                          border: `1px solid ${dof.border}`,
                          color: dof.color,
                        }}
                      >
                        {dof.label}
                      </span>
                    </div>

                    {/* Compact Quick Icon Actions Bar */}
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 4,
                        padding: '2px 7px 5px 26px',
                      }}
                    >
                      <span
                        className="tabular-nums"
                        style={{
                          fontFamily: MONO_FONT,
                          fontSize: 9.5,
                          color: '#64748b',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {resolvedMat.shortName} · L{comp.line}
                      </span>

                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                        <button
                          type="button"
                          onClick={() => handleToggleGround(comp.name)}
                          title={comp.grounded ? `Unpin ${comp.name}` : `Ground / Pin ${comp.name} (0 DOF)`}
                          aria-label={comp.grounded ? `Unpin ${comp.name}` : `Pin ${comp.name}`}
                          aria-pressed={comp.grounded}
                          style={{
                            width: 20,
                            height: 20,
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            borderRadius: 4,
                            border: `1px solid ${comp.grounded ? 'rgba(79,142,247,0.45)' : 'transparent'}`,
                            background: comp.grounded ? 'rgba(79,142,247,0.16)' : 'transparent',
                            color: comp.grounded ? '#93c5fd' : '#64748b',
                            cursor: 'pointer',
                            padding: 0,
                          }}
                        >
                          {comp.grounded ? <Pin size={11} /> : <PinOff size={11} />}
                        </button>

                        {onToggleHidePart && (
                          <button
                            type="button"
                            onClick={() => onToggleHidePart(comp.name)}
                            title={isHidden ? `Show ${comp.name}` : `Hide ${comp.name}`}
                            aria-label={isHidden ? `Show ${comp.name}` : `Hide ${comp.name}`}
                            aria-pressed={isHidden}
                            style={{
                              width: 20,
                              height: 20,
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              borderRadius: 4,
                              border: `1px solid ${isHidden ? 'rgba(245,158,11,0.4)' : 'transparent'}`,
                              background: isHidden ? 'rgba(245,158,11,0.15)' : 'transparent',
                              color: isHidden ? '#fcd34d' : '#94a3b8',
                              cursor: 'pointer',
                              padding: 0,
                            }}
                          >
                            {isHidden ? <EyeOff size={11} /> : <Eye size={11} />}
                          </button>
                        )}

                        {onIsolatePart && (
                          <button
                            type="button"
                            onClick={() => onIsolatePart(comp.name)}
                            title={`Isolate ${comp.name}`}
                            aria-label={`Isolate ${comp.name}`}
                            style={{
                              width: 20,
                              height: 20,
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              borderRadius: 4,
                              border: '1px solid transparent',
                              background: 'transparent',
                              color: '#94a3b8',
                              cursor: 'pointer',
                              padding: 0,
                            }}
                          >
                            <Maximize2 size={11} />
                          </button>
                        )}

                        {onFocusPart && (
                          <button
                            type="button"
                            onClick={() => onFocusPart(comp.name)}
                            title={`Focus camera on ${comp.name}`}
                            aria-label={`Focus ${comp.name}`}
                            style={{
                              width: 20,
                              height: 20,
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              borderRadius: 4,
                              border: '1px solid transparent',
                              background: 'transparent',
                              color: '#94a3b8',
                              cursor: 'pointer',
                              padding: 0,
                            }}
                          >
                            <Crosshair size={11} />
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => handleToggleSuppress(comp.name)}
                          title={`Suppress ${comp.name} (exclude from build)`}
                          aria-label={`Suppress ${comp.name}`}
                          style={{
                            width: 20,
                            height: 20,
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            borderRadius: 4,
                            border: '1px solid transparent',
                            background: 'transparent',
                            color: '#94a3b8',
                            cursor: 'pointer',
                            padding: 0,
                          }}
                        >
                          <CircleSlash size={11} />
                        </button>

                        <button
                          type="button"
                          onClick={() => handleDuplicate(comp.name)}
                          title={`Duplicate ${comp.name}`}
                          aria-label={`Duplicate ${comp.name}`}
                          style={{
                            width: 20,
                            height: 20,
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            borderRadius: 4,
                            border: '1px solid transparent',
                            background: 'transparent',
                            color: '#94a3b8',
                            cursor: 'pointer',
                            padding: 0,
                          }}
                        >
                          <Copy size={11} />
                        </button>

                        <button
                          type="button"
                          onClick={() => handleDeletePart(comp)}
                          title={`Delete ${comp.name}`}
                          aria-label={`Delete ${comp.name}`}
                          style={{
                            width: 20,
                            height: 20,
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            borderRadius: 4,
                            border: '1px solid transparent',
                            background: 'transparent',
                            color: '#f87171',
                            cursor: 'pointer',
                            padding: 0,
                          }}
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                    </div>

                    {/* Expandable Detail Row: Material · Mass & Dims · Move (G) & Rotate (R) */}
                    {isExpanded && (
                      <div
                        style={{
                          padding: '7px 8px 8px',
                          borderTop: '1px solid rgba(255,255,255,0.06)',
                          background: 'rgba(10,13,20,0.65)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 6,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span style={{ fontSize: 10, color: '#64748b', width: 48, flexShrink: 0 }}>
                            Material
                          </span>
                          <select
                            value={resolvedMat.id}
                            onChange={(e) =>
                              handleChangePartMaterial(comp.name, e.target.value as MaterialId)
                            }
                            aria-label={`Material for ${comp.name}`}
                            style={{
                              flex: 1,
                              minWidth: 0,
                              background: '#0d1017',
                              color: '#e2e8f0',
                              border: '1px solid rgba(255,255,255,0.12)',
                              borderRadius: 5,
                              padding: '3px 6px',
                              fontSize: 11,
                              outline: 'none',
                              cursor: 'pointer',
                            }}
                          >
                            {MATERIAL_LIST.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.name} ({m.densityGCm3.toFixed(2)} g/cm³)
                              </option>
                            ))}
                          </select>
                        </div>

                        <div
                          className="tabular-nums"
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            fontFamily: MONO_FONT,
                            fontSize: 10.5,
                            color: '#94a3b8',
                            background: 'rgba(255,255,255,0.03)',
                            borderRadius: 5,
                            padding: '4px 7px',
                          }}
                        >
                          <span>
                            {fmtDim1(dims[0])}×{fmtDim1(dims[1])}×{fmtDim1(dims[2])} mm
                          </span>
                          <span style={{ color: '#e2e8f0', fontWeight: 600 }}>
                            {fmtMass(partMass)}
                          </span>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                          <button
                            type="button"
                            className="forma-btn forma-btn--xs"
                            style={{ flex: 1, fontSize: 10.5 }}
                            onClick={() => {
                              onSelectPartName?.(comp.name);
                              onActivateGizmo?.(comp.name, 'translate');
                            }}
                            title={`Activate 3D Move Gizmo on ${comp.name} (Shortcut: G)`}
                          >
                            <Move size={11} color="#4f8ef7" />
                            <span>Move (G)</span>
                          </button>
                          <button
                            type="button"
                            className="forma-btn forma-btn--xs"
                            style={{ flex: 1, fontSize: 10.5 }}
                            onClick={() => {
                              onSelectPartName?.(comp.name);
                              onActivateGizmo?.(comp.name, 'rotate');
                            }}
                            title={`Activate 3D Rotate Gizmo on ${comp.name} (Shortcut: R)`}
                          >
                            <Rotate3d size={11} color="#f59e0b" />
                            <span>Rotate (R)</span>
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}

              {/* Suppressed Parts Restore List */}
              {model.suppressedParts.length > 0 && (
                <div style={{ marginTop: 4, display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div
                    style={{
                      fontSize: 9.5,
                      fontWeight: 700,
                      textTransform: 'uppercase',
                      letterSpacing: '0.06em',
                      color: '#64748b',
                    }}
                  >
                    Suppressed ({model.suppressedParts.length})
                  </div>
                  {model.suppressedParts.map((name) => (
                    <div
                      key={name}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 6,
                        padding: '4px 7px',
                        borderRadius: 6,
                        border: '1px dashed rgba(255,255,255,0.12)',
                        background: 'rgba(255,255,255,0.02)',
                        fontFamily: MONO_FONT,
                        fontSize: 11,
                        color: '#64748b',
                      }}
                    >
                      <span
                        style={{
                          textDecoration: 'line-through',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {name}
                      </span>
                      <button
                        type="button"
                        className="forma-btn forma-btn--xs"
                        onClick={() => handleToggleSuppress(name)}
                        style={{ fontSize: 10, color: '#93c5fd', padding: '2px 6px' }}
                      >
                        Restore
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Imported STEP & Repo .forma Chip Bar */}
          {(importedStepNames.length > 0 || projectFormaFiles.length > 0 || localFolderName) && (
            <div
              style={{
                marginTop: 7,
                paddingTop: 6,
                borderTop: '1px solid rgba(255,255,255,0.06)',
                display: 'flex',
                flexDirection: 'column',
                gap: 5,
              }}
            >
              <div
                style={{
                  fontSize: 9.5,
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  letterSpacing: '0.06em',
                  color: '#64748b',
                }}
              >
                {localFolderName ? `Repo: ${localFolderName}` : 'Linked Assets'}
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                {importedStepNames.map((stepName) => (
                  <span
                    key={`step:${stepName}`}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      padding: '2px 6px',
                      borderRadius: 5,
                      background: 'rgba(79,142,247,0.12)',
                      border: '1px solid rgba(79,142,247,0.32)',
                      color: '#93c5fd',
                      fontFamily: MONO_FONT,
                      fontSize: 10,
                      maxWidth: '100%',
                    }}
                    title={`Imported STEP asset: ${stepName}`}
                  >
                    <FileUp size={10} style={{ flexShrink: 0 }} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {stepName}
                    </span>
                    {onRemoveStepAsset && (
                      <button
                        type="button"
                        onClick={() => onRemoveStepAsset(stepName)}
                        title={`Remove ${stepName}`}
                        style={{
                          border: 'none',
                          background: 'transparent',
                          color: '#93c5fd',
                          cursor: 'pointer',
                          padding: 0,
                          display: 'inline-flex',
                        }}
                      >
                        <X size={10} />
                      </button>
                    )}
                  </span>
                ))}

                {projectFormaFiles.map((relPath) => {
                  const isActive = relPath === activeProjectFile;
                  return (
                    <button
                      key={`forma:${relPath}`}
                      type="button"
                      onClick={() => onSelectProjectFile?.(relPath)}
                      title={`Open ${relPath}`}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        padding: '2px 6px',
                        borderRadius: 5,
                        background: isActive
                          ? 'rgba(16,185,129,0.16)'
                          : 'rgba(255,255,255,0.04)',
                        border: `1px solid ${
                          isActive
                            ? 'rgba(16,185,129,0.42)'
                            : 'rgba(255,255,255,0.1)'
                        }`,
                        color: isActive ? '#6ee7b7' : '#cbd5e1',
                        fontFamily: MONO_FONT,
                        fontSize: 10,
                        cursor: onSelectProjectFile ? 'pointer' : 'default',
                      }}
                    >
                      <FileCode2 size={10} style={{ flexShrink: 0 }} />
                      <span>{relPath}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </SectionCard>

        {/* ================================================================= */}
        {/* Section 3: Mates (Builder + Active Mates)                         */}
        {/* ================================================================= */}
        <SectionCard
          title="Mates"
          icon={<Link2 size={12} color="#22d3ee" />}
          badge={
            <span
              className="tabular-nums"
              style={{
                fontFamily: MONO_FONT,
                fontSize: 9.5,
                color: '#7dd3fc',
                background: 'rgba(34,211,238,0.12)',
                borderRadius: 999,
                padding: '1px 5px',
              }}
            >
              {model.mates.length}
            </span>
          }
          open={sectionsOpen.mates}
          onToggle={() => toggleSection('mates')}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
            {/* Compact Mate Builder Card */}
            <div
              style={{
                background: '#0d1017',
                border: '1px solid rgba(255,255,255,0.08)',
                borderRadius: 7,
                padding: '8px 8px',
                display: 'flex',
                flexDirection: 'column',
                gap: 7,
              }}
            >
              {activePartNames.length < 2 ? (
                <div style={{ fontSize: 11, color: '#64748b', lineHeight: 1.45 }}>
                  Add at least 2 named parts to build persistent parametric mates.
                </div>
              ) : (
                <>
                  {/* Moving <-> Anchor Pickers */}
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr', gap: 4, alignItems: 'end' }}>
                    <label style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
                      <span style={{ fontSize: 9.5, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                        Moving
                      </span>
                      <select
                        value={movingPart}
                        onChange={(e) => {
                          setMateError(null);
                          setMovingPart(e.target.value);
                        }}
                        aria-label="Moving Part"
                        style={{
                          width: '100%',
                          background: '#131722',
                          color: '#e2e8f0',
                          border: '1px solid rgba(255,255,255,0.12)',
                          borderRadius: 5,
                          padding: '4px 5px',
                          fontSize: 11,
                          fontFamily: MONO_FONT,
                          outline: 'none',
                        }}
                      >
                        {activePartNames.map((name) => (
                          <option key={name} value={name}>
                            {name}
                          </option>
                        ))}
                      </select>
                    </label>

                    <button
                      type="button"
                      className="forma-btn forma-btn--ghost forma-btn--xs"
                      onClick={handleSwapMateParts}
                      title="Swap Moving and Anchor parts"
                      aria-label="Swap Moving and Anchor parts"
                      style={{ height: 26, width: 26, padding: 0 }}
                    >
                      <ArrowLeftRight size={12} />
                    </button>

                    <label style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
                      <span style={{ fontSize: 9.5, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                        Anchor
                      </span>
                      <select
                        value={anchorPart}
                        onChange={(e) => {
                          setMateError(null);
                          setAnchorPart(e.target.value);
                        }}
                        aria-label="Anchor Part"
                        style={{
                          width: '100%',
                          background: '#131722',
                          color: '#e2e8f0',
                          border: '1px solid rgba(255,255,255,0.12)',
                          borderRadius: 5,
                          padding: '4px 5px',
                          fontSize: 11,
                          fontFamily: MONO_FONT,
                          outline: 'none',
                        }}
                      >
                        {activePartNames.map((name) => (
                          <option key={name} value={name}>
                            {name}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  {/* Mate Type Pills */}
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 3 }}>
                    {MATE_KIND_OPTIONS.map((opt) => {
                      const active = mateKind === opt.kind;
                      return (
                        <button
                          key={opt.kind}
                          type="button"
                          onClick={() => {
                            setMateError(null);
                            setMateKind(opt.kind);
                          }}
                          title={opt.title}
                          style={{
                            padding: '4px 4px',
                            borderRadius: 5,
                            border: `1px solid ${
                              active ? 'rgba(79,142,247,0.55)' : 'rgba(255,255,255,0.08)'
                            }`,
                            background: active
                              ? 'rgba(79,142,247,0.18)'
                              : 'rgba(255,255,255,0.03)',
                            color: active ? '#bfdbfe' : '#94a3b8',
                            fontSize: 10,
                            fontWeight: 600,
                            cursor: 'pointer',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>

                  {/* Face Selector (only for Flush) */}
                  {mateKind === 'mate_flush' && (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(6, 1fr)', gap: 3 }}>
                      {MATE_FACE_OPTIONS.map((opt) => {
                        const active = mateFace === opt.face;
                        return (
                          <button
                            key={opt.face}
                            type="button"
                            onClick={() => setMateFace(opt.face)}
                            style={{
                              padding: '3px 2px',
                              borderRadius: 4,
                              border: `1px solid ${
                                active ? 'rgba(34,211,238,0.5)' : 'rgba(255,255,255,0.08)'
                              }`,
                              background: active
                                ? 'rgba(34,211,238,0.16)'
                                : 'rgba(255,255,255,0.025)',
                              color: active ? '#a5f3fc' : '#94a3b8',
                              fontSize: 9.5,
                              fontWeight: 600,
                              cursor: 'pointer',
                            }}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {/* Offset / dX dY Controls */}
                  {(mateKind === 'sit_on' || mateKind === 'mate_flush') && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span style={{ fontSize: 10.5, color: '#94a3b8', flexShrink: 0 }}>
                        Offset (mm)
                      </span>
                      <input
                        type="number"
                        step={0.5}
                        value={mateOffsetText}
                        onChange={(e) => setMateOffsetText(e.target.value)}
                        aria-label="Mate Offset in mm"
                        style={{
                          flex: 1,
                          minWidth: 0,
                          background: '#131722',
                          color: '#e2e8f0',
                          border: '1px solid rgba(255,255,255,0.12)',
                          borderRadius: 5,
                          padding: '3px 6px',
                          fontFamily: MONO_FONT,
                          fontSize: 11,
                          outline: 'none',
                        }}
                      />
                    </div>
                  )}

                  {mateKind === 'align_xy' && (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        <span style={{ fontSize: 10, color: '#94a3b8' }}>dX</span>
                        <input
                          type="number"
                          step={0.5}
                          value={mateDxText}
                          onChange={(e) => setMateDxText(e.target.value)}
                          aria-label="Align XY dX offset in mm"
                          style={{
                            width: '100%',
                            background: '#131722',
                            color: '#e2e8f0',
                            border: '1px solid rgba(255,255,255,0.12)',
                            borderRadius: 5,
                            padding: '3px 5px',
                            fontFamily: MONO_FONT,
                            fontSize: 11,
                            outline: 'none',
                          }}
                        />
                      </label>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        <span style={{ fontSize: 10, color: '#94a3b8' }}>dY</span>
                        <input
                          type="number"
                          step={0.5}
                          value={mateDyText}
                          onChange={(e) => setMateDyText(e.target.value)}
                          aria-label="Align XY dY offset in mm"
                          style={{
                            width: '100%',
                            background: '#131722',
                            color: '#e2e8f0',
                            border: '1px solid rgba(255,255,255,0.12)',
                            borderRadius: 5,
                            padding: '3px 5px',
                            fontFamily: MONO_FONT,
                            fontSize: 11,
                            outline: 'none',
                          }}
                        />
                      </label>
                    </div>
                  )}

                  {/* Live DSL Preview + Reorder Hint + Submit */}
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 6,
                      padding: '4px 7px',
                      borderRadius: 5,
                      background: 'rgba(79,142,247,0.08)',
                      border: '1px solid rgba(79,142,247,0.2)',
                      fontFamily: MONO_FONT,
                      fontSize: 10,
                      color: '#93c5fd',
                      overflow: 'hidden',
                    }}
                    title="Live .forma DSL preview"
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {movingPart} |&gt; {matePreviewCall}
                    </span>
                    {willAutoReorder && (
                      <span
                        style={{
                          flexShrink: 0,
                          fontSize: 9,
                          color: '#fcd34d',
                          background: 'rgba(245,158,11,0.14)',
                          borderRadius: 4,
                          padding: '1px 4px',
                        }}
                        title={`${anchorPart} is declared after ${movingPart}; Forma will safely reorder ${movingPart} after ${anchorPart}`}
                      >
                        auto-order
                      </span>
                    )}
                  </div>

                  {mateError && (
                    <div
                      role="alert"
                      style={{
                        fontSize: 10.5,
                        color: '#fda4af',
                        background: 'rgba(244,63,94,0.12)',
                        border: '1px solid rgba(244,63,94,0.34)',
                        borderRadius: 5,
                        padding: '4px 7px',
                        lineHeight: 1.35,
                      }}
                    >
                      {mateError}
                    </div>
                  )}

                  <button
                    type="button"
                    className="forma-btn forma-btn--primary forma-btn--xs"
                    disabled={!movingPart || !anchorPart || movingPart === anchorPart}
                    onClick={handleAddMate}
                    style={{ width: '100%', padding: '5px 8px', fontSize: 11 }}
                  >
                    <Link2 size={11} />
                    <span>Add Mate</span>
                  </button>
                </>
              )}
            </div>

            {/* Active Mates List */}
            {model.mates.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {model.mates.map((mate) => {
                  const isHighlighted = isHighlightMatching(
                    activeHighlight,
                    'mate',
                    mate.partName,
                    mate.anchorName
                  );
                  const supportsOffset =
                    mate.kind === 'sit_on' || mate.kind === 'mate_flush';
                  const currentOffset = mate.offsetMm ?? 0;

                  return (
                    <div
                      key={mate.id}
                      style={{
                        borderRadius: 6,
                        border: `1px solid ${
                          isHighlighted
                            ? 'rgba(34,211,238,0.55)'
                            : 'rgba(255,255,255,0.08)'
                        }`,
                        background: isHighlighted
                          ? 'rgba(34,211,238,0.10)'
                          : 'rgba(13,16,23,0.6)',
                        padding: '6px 7px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 5,
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 4,
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            if (isHighlighted) {
                              onHighlightAssembly?.(null);
                            } else {
                              onHighlightAssembly?.({
                                partNames: [mate.partName, mate.anchorName],
                                kind: 'mate',
                              });
                            }
                          }}
                          title="Click to highlight mated parts in 3D"
                          style={{
                            flex: 1,
                            minWidth: 0,
                            border: 'none',
                            background: 'transparent',
                            color: '#e6edf7',
                            padding: 0,
                            textAlign: 'left',
                            cursor: 'pointer',
                            fontFamily: MONO_FONT,
                            fontSize: 10.5,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          <strong style={{ color: '#e2e8f0' }}>{mate.partName}</strong>
                          <span style={{ color: '#64748b' }}> → </span>
                          <span style={{ color: '#93c5fd' }}>{mate.anchorName}</span>
                          <span style={{ color: '#64748b' }}> · </span>
                          <span style={{ color: '#7dd3fc' }}>{fmtMateKindLabel(mate)}</span>
                          {supportsOffset && currentOffset !== 0 && (
                            <span style={{ color: '#fcd34d' }}>
                              {' '}
                              ({currentOffset > 0 ? '+' : ''}
                              {currentOffset}mm)
                            </span>
                          )}
                        </button>

                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2, flexShrink: 0 }}>
                          {onFocusSpan && (
                            <button
                              type="button"
                              onClick={() => onFocusSpan(mate.span)}
                              title={`Jump to line ${mate.span.line}`}
                              aria-label={`Jump to ${mate.partName} mate line ${mate.span.line}`}
                              style={{
                                width: 20,
                                height: 20,
                                display: 'inline-flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                border: 'none',
                                borderRadius: 4,
                                background: 'transparent',
                                color: '#94a3b8',
                                cursor: 'pointer',
                                padding: 0,
                              }}
                            >
                              <Code2 size={11} />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleDeleteMate(mate)}
                            title={`Delete ${mate.rawCall}`}
                            aria-label={`Delete mate ${mate.rawCall}`}
                            style={{
                              width: 20,
                              height: 20,
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              border: 'none',
                              borderRadius: 4,
                              background: 'transparent',
                              color: '#f87171',
                              cursor: 'pointer',
                              padding: 0,
                            }}
                          >
                            <Trash2 size={11} />
                          </button>
                        </div>
                      </div>

                      {supportsOffset && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                          <span style={{ fontSize: 9.5, color: '#64748b' }}>Offset</span>
                          <button
                            type="button"
                            className="forma-btn forma-btn--xs"
                            onClick={() => handleUpdateMateOffset(mate, currentOffset - 0.5)}
                            title="Decrease offset by 0.5 mm"
                            aria-label={`Decrease offset for ${mate.partName}`}
                            style={{ width: 20, height: 20, padding: 0 }}
                          >
                            <Minus size={10} />
                          </button>
                          <input
                            type="number"
                            step={0.5}
                            value={currentOffset}
                            onChange={(e) => {
                              const nextVal = parseFloat(e.target.value);
                              if (Number.isFinite(nextVal)) {
                                handleUpdateMateOffset(mate, nextVal);
                              }
                            }}
                            aria-label={`Offset in mm for ${mate.partName}`}
                            className="tabular-nums"
                            style={{
                              width: 58,
                              background: '#131722',
                              color: '#e2e8f0',
                              border: '1px solid rgba(255,255,255,0.12)',
                              borderRadius: 4,
                              padding: '2px 4px',
                              fontFamily: MONO_FONT,
                              fontSize: 10.5,
                              textAlign: 'center',
                              outline: 'none',
                            }}
                          />
                          <button
                            type="button"
                            className="forma-btn forma-btn--xs"
                            onClick={() => handleUpdateMateOffset(mate, currentOffset + 0.5)}
                            title="Increase offset by 0.5 mm"
                            aria-label={`Increase offset for ${mate.partName}`}
                            style={{ width: 20, height: 20, padding: 0 }}
                          >
                            <Plus size={10} />
                          </button>
                          <span style={{ fontSize: 9.5, fontFamily: MONO_FONT, color: '#64748b' }}>
                            mm
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </SectionCard>

        {/* ================================================================= */}
        {/* Section 4: Interference & Clearance Matrix                        */}
        {/* ================================================================= */}
        <SectionCard
          title="Interference & Clearance"
          icon={<Ruler size={12} color={clearanceSummary.collisions > 0 ? '#f43f5e' : '#10b981'} />}
          badge={
            <span
              className="tabular-nums"
              style={{
                fontFamily: MONO_FONT,
                fontSize: 9.5,
                color: clearanceSummary.collisions > 0 ? '#fda4af' : '#94a3b8',
                background:
                  clearanceSummary.collisions > 0
                    ? 'rgba(244,63,94,0.16)'
                    : 'rgba(255,255,255,0.06)',
                borderRadius: 999,
                padding: '1px 5px',
              }}
            >
              {clearanceSummary.total}
            </span>
          }
          open={sectionsOpen.interference}
          onToggle={() => toggleSection('interference')}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
            {/* Summary Pills */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 4 }}>
              {(
                [
                  {
                    status: 'collision' as const,
                    label: 'Coll.',
                    count: clearanceSummary.collisions,
                    color: '#fda4af',
                    bg: 'rgba(244,63,94,0.13)',
                    border: 'rgba(244,63,94,0.38)',
                  },
                  {
                    status: 'tight' as const,
                    label: 'Tight',
                    count: clearanceSummary.tight,
                    color: '#fcd34d',
                    bg: 'rgba(245,158,11,0.13)',
                    border: 'rgba(245,158,11,0.36)',
                  },
                  {
                    status: 'touching' as const,
                    label: 'Mating',
                    count: clearanceSummary.mating,
                    color: '#7dd3fc',
                    bg: 'rgba(56,189,248,0.12)',
                    border: 'rgba(56,189,248,0.34)',
                  },
                  {
                    status: 'clear' as const,
                    label: 'Clear',
                    count: clearanceSummary.clear,
                    color: '#6ee7b7',
                    bg: 'rgba(16,185,129,0.11)',
                    border: 'rgba(16,185,129,0.32)',
                  },
                ]
              ).map((pill) => {
                const active = clearanceFilter === pill.status;
                return (
                  <button
                    key={pill.status}
                    type="button"
                    onClick={() =>
                      setClearanceFilter((prev) => (prev === pill.status ? 'all' : pill.status))
                    }
                    title={`Filter by ${pill.label} pairs (click again for all)`}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      padding: '4px 3px',
                      borderRadius: 6,
                      border: `1px solid ${active ? pill.color : pill.border}`,
                      background: pill.bg,
                      cursor: 'pointer',
                      boxShadow: active ? `0 0 0 1px ${pill.color}` : 'none',
                    }}
                  >
                    <span
                      className="tabular-nums"
                      style={{
                        fontFamily: MONO_FONT,
                        fontSize: 12,
                        fontWeight: 700,
                        color: pill.color,
                      }}
                    >
                      {pill.count}
                    </span>
                    <span style={{ fontSize: 9, color: '#cbd5e1', fontWeight: 600 }}>
                      {pill.label}
                    </span>
                  </button>
                );
              })}
            </div>

            {/* Threshold Control + 1-Click @assert collisions == 0 */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 6,
                background: '#0d1017',
                border: '1px solid rgba(255,255,255,0.07)',
                borderRadius: 6,
                padding: '5px 7px',
              }}
            >
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 10.5, color: '#94a3b8' }}>
                <span>Min gap</span>
                <input
                  type="number"
                  min={0.05}
                  max={20}
                  step={0.1}
                  value={effectiveThresholdMm}
                  onChange={(e) => handleThresholdChange(parseFloat(e.target.value))}
                  aria-label="Tight clearance threshold in mm"
                  className="tabular-nums"
                  style={{
                    width: 48,
                    background: '#131722',
                    color: '#e2e8f0',
                    border: '1px solid rgba(255,255,255,0.12)',
                    borderRadius: 4,
                    padding: '2px 4px',
                    fontFamily: MONO_FONT,
                    fontSize: 10.5,
                    textAlign: 'center',
                    outline: 'none',
                  }}
                />
                <span style={{ fontFamily: MONO_FONT, fontSize: 10, color: '#64748b' }}>mm</span>
              </label>

              <button
                type="button"
                className="forma-btn forma-btn--xs"
                onClick={() =>
                  handleAddAssertion('collisions == 0', 'Added assertion: collisions == 0')
                }
                title="Insert // @assert collisions == 0 into .forma code"
                style={{ fontFamily: MONO_FONT, fontSize: 9.5, padding: '2px 6px' }}
              >
                <Plus size={10} color="#4f8ef7" />
                <span>@assert collisions == 0</span>
              </button>
            </div>

            {/* Pair Matrix List */}
            {clearanceSummary.total === 0 ? (
              <div
                style={{
                  fontSize: 11,
                  color: '#64748b',
                  padding: '8px',
                  borderRadius: 6,
                  background: '#0d1017',
                  border: '1px solid rgba(255,255,255,0.06)',
                }}
              >
                Requires at least 2 active solids to compute exact B-Rep triangle interference &amp;
                minimum clearances.
              </div>
            ) : visibleClearancePairs.length === 0 ? (
              <div style={{ fontSize: 11, color: '#64748b', textAlign: 'center', padding: '6px 0' }}>
                No pairs match this filter.{' '}
                <button
                  type="button"
                  onClick={() => setClearanceFilter('all')}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    color: '#93c5fd',
                    cursor: 'pointer',
                    textDecoration: 'underline',
                    fontSize: 11,
                  }}
                >
                  Show all
                </button>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {visibleClearancePairs.map(({ pair, status }) => {
                  const badge = clearanceBadgeStyle(status);
                  const highlightKind = status === 'collision' ? 'collision' : 'clearance';
                  const isHighlighted = isHighlightMatching(
                    activeHighlight,
                    highlightKind,
                    pair.partAName,
                    pair.partBName
                  );
                  const assertThreshold = Math.max(0.1, Number(effectiveThresholdMm.toFixed(2)));
                  const assertRule = `clearance(${pair.partAName}, ${pair.partBName}) >= ${assertThreshold}mm`;

                  return (
                    <div
                      key={`${pair.partAId}::${pair.partBId}`}
                      style={{
                        borderRadius: 6,
                        background: badge.bg,
                        border: `1px solid ${isHighlighted ? badge.text : badge.border}`,
                        boxShadow: isHighlighted ? `0 0 0 1px ${badge.text}` : 'none',
                        padding: '6px 7px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 4,
                      }}
                    >
                      <button
                        type="button"
                        onClick={() =>
                          onHighlightAssembly?.({
                            partNames: [pair.partAName, pair.partBName],
                            kind: highlightKind,
                            witnessPoint: pair.pointA,
                            witnessPointB: pair.pointB,
                          })
                        }
                        title="Click to highlight pair & 3D witness distance in viewport"
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 6,
                          width: '100%',
                          border: 'none',
                          background: 'transparent',
                          color: '#f1f5f9',
                          padding: 0,
                          cursor: 'pointer',
                          textAlign: 'left',
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div
                            style={{
                              fontFamily: MONO_FONT,
                              fontSize: 10.5,
                              fontWeight: 600,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {pair.partAName} ↔ {pair.partBName}
                          </div>
                          <div
                            className="tabular-nums"
                            style={{ fontSize: 10, color: '#94a3b8', marginTop: 1 }}
                          >
                            {status === 'collision'
                              ? `${pair.intersectingPairs} intersecting tris`
                              : `Gap ${pair.minDistanceMm.toFixed(2)} mm`}
                          </div>
                        </div>

                        <span
                          style={{
                            flexShrink: 0,
                            fontFamily: MONO_FONT,
                            fontSize: 9,
                            fontWeight: 700,
                            letterSpacing: '0.04em',
                            color: badge.text,
                          }}
                        >
                          {badge.label}
                        </span>
                      </button>

                      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                        <button
                          type="button"
                          onClick={() =>
                            handleAddAssertion(assertRule, `Added assertion: ${assertRule}`)
                          }
                          title={`Insert // @assert ${assertRule}`}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 3,
                            padding: '2px 6px',
                            borderRadius: 4,
                            border: '1px solid rgba(255,255,255,0.12)',
                            background: 'rgba(13,16,23,0.72)',
                            color: '#cbd5e1',
                            fontFamily: MONO_FONT,
                            fontSize: 9.5,
                            cursor: 'pointer',
                          }}
                        >
                          <Plus size={9} color="#4f8ef7" />
                          <span>
                            @assert clearance ≥ {assertThreshold}mm
                          </span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </SectionCard>

        {/* ================================================================= */}
        {/* Section 5: Exploded View & Bill of Materials (BOM)                */}
        {/* ================================================================= */}
        <SectionCard
          title="Exploded View & BOM"
          icon={<Table2 size={12} color="#a78bfa" />}
          badge={
            <span
              className="tabular-nums"
              style={{
                fontFamily: MONO_FONT,
                fontSize: 9.5,
                color: '#cbd5e1',
                background: 'rgba(255,255,255,0.06)',
                borderRadius: 999,
                padding: '1px 5px',
              }}
            >
              {bomRows.length}
            </span>
          }
          open={sectionsOpen.explodeBom}
          onToggle={() => toggleSection('explodeBom')}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {/* Exploded View Card */}
            <div
              style={{
                background: 'rgba(79,142,247,0.06)',
                border: '1px solid rgba(79,142,247,0.22)',
                borderRadius: 7,
                padding: '8px 9px',
                display: 'flex',
                flexDirection: 'column',
                gap: 7,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    fontSize: 10.5,
                    fontWeight: 600,
                    color: '#93c5fd',
                    textTransform: 'uppercase',
                    letterSpacing: '0.05em',
                  }}
                >
                  <Expand size={12} />
                  Exploded View
                </span>
                <span
                  className="tabular-nums"
                  style={{ fontFamily: MONO_FONT, fontSize: 11, fontWeight: 700, color: '#bfdbfe' }}
                >
                  {Math.round(explodeFactor * 100)}%
                </span>
              </div>

              {isMotionPlaying && (
                <div
                  role="status"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 6,
                    padding: '5px 7px',
                    borderRadius: 5,
                    background: 'rgba(245,158,11,0.14)',
                    border: '1px solid rgba(245,158,11,0.38)',
                    color: '#fde68a',
                    fontSize: 10.5,
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                    Motion active — pause to explode
                  </span>
                  {onStopMotion && (
                    <button
                      type="button"
                      className="forma-btn forma-btn--xs"
                      onClick={onStopMotion}
                      style={{
                        borderColor: 'rgba(245,158,11,0.5)',
                        color: '#fef3c7',
                        fontSize: 9.5,
                        padding: '2px 6px',
                      }}
                    >
                      Pause
                    </button>
                  )}
                </div>
              )}

              {/* Mode Pills */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 3 }}>
                {EXPLODE_MODE_OPTIONS.map((opt) => {
                  const active = effectiveExplodeMode === opt.mode;
                  return (
                    <button
                      key={opt.mode}
                      type="button"
                      disabled={isMotionPlaying || parts.length <= 1}
                      onClick={() => handleExplodeModeChange(opt.mode)}
                      style={{
                        padding: '3px 4px',
                        borderRadius: 4,
                        border: `1px solid ${
                          active ? 'rgba(79,142,247,0.55)' : 'rgba(255,255,255,0.09)'
                        }`,
                        background: active
                          ? 'rgba(79,142,247,0.22)'
                          : 'rgba(13,16,23,0.65)',
                        color: active ? '#e0f2fe' : '#94a3b8',
                        fontSize: 10,
                        fontWeight: 600,
                        cursor: isMotionPlaying || parts.length <= 1 ? 'not-allowed' : 'pointer',
                        opacity: isMotionPlaying || parts.length <= 1 ? 0.45 : 1,
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>

              <input
                type="range"
                min={0}
                max={1}
                step={0.02}
                disabled={isMotionPlaying || parts.length <= 1}
                value={explodeFactor}
                onChange={(e) => onChangeExplodeFactor(parseFloat(e.target.value))}
                aria-label="Exploded View Factor"
                style={{
                  width: '100%',
                  accentColor: '#4f8ef7',
                  cursor: isMotionPlaying || parts.length <= 1 ? 'not-allowed' : 'pointer',
                  margin: 0,
                }}
              />

              {/* Quick 0% / 50% / 100% Presets */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 4 }}>
                {[0, 0.5, 1].map((preset) => {
                  const isCurrent = Math.abs(explodeFactor - preset) < 0.015;
                  return (
                    <button
                      key={preset}
                      type="button"
                      disabled={isMotionPlaying || parts.length <= 1}
                      className={`forma-btn forma-btn--xs ${isCurrent ? 'forma-btn--active' : ''}`}
                      onClick={() => onChangeExplodeFactor(preset)}
                      style={{ fontFamily: MONO_FONT, fontSize: 10 }}
                    >
                      {Math.round(preset * 100)}%
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Interactive Bill of Materials (BOM) */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 6,
                  flexWrap: 'wrap',
                }}
              >
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    fontSize: 10.5,
                    color: '#cbd5e1',
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={groupIdentical}
                    onChange={(e) => setGroupIdentical(e.target.checked)}
                    style={{ accentColor: '#4f8ef7', cursor: 'pointer', margin: 0 }}
                  />
                  <span>Group identical</span>
                </label>

                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <button
                    type="button"
                    className="forma-btn forma-btn--xs"
                    disabled={bomRows.length === 0}
                    onClick={handleExportBomCsv}
                    title="Export Bill of Materials as CSV"
                    style={{ fontSize: 10, padding: '3px 6px' }}
                  >
                    <Download size={10} />
                    <span>Export CSV</span>
                  </button>

                  {onOpenDrawingSheet && (
                    <button
                      type="button"
                      className="forma-btn forma-btn--xs"
                      disabled={parts.length === 0}
                      onClick={onOpenDrawingSheet}
                      title="Open 2D ISO Multi-View Engineering Blueprint"
                      style={{ fontSize: 10, padding: '3px 6px' }}
                    >
                      <PenTool size={10} />
                      <span>2D Blueprint</span>
                    </button>
                  )}
                </div>
              </div>

              {bomRows.length === 0 ? (
                <div
                  style={{
                    fontSize: 11,
                    color: '#64748b',
                    padding: '8px',
                    borderRadius: 6,
                    background: '#0d1017',
                    border: '1px solid rgba(255,255,255,0.06)',
                  }}
                >
                  Build solids to generate a live Bill of Materials.
                </div>
              ) : (
                <div
                  style={{
                    overflowX: 'auto',
                    borderRadius: 6,
                    border: '1px solid rgba(255,255,255,0.08)',
                    background: '#0d1017',
                  }}
                >
                  <table
                    style={{
                      width: '100%',
                      borderCollapse: 'collapse',
                      fontSize: 10,
                      fontFamily: MONO_FONT,
                    }}
                  >
                    <thead>
                      <tr
                        style={{
                          background: 'rgba(255,255,255,0.04)',
                          color: '#94a3b8',
                          textAlign: 'left',
                          borderBottom: '1px solid rgba(255,255,255,0.08)',
                        }}
                      >
                        <th style={{ padding: '4px 4px', fontWeight: 600 }}>#</th>
                        <th style={{ padding: '4px 4px', fontWeight: 600 }}>Part</th>
                        {groupIdentical && (
                          <th style={{ padding: '4px 4px', fontWeight: 600, textAlign: 'right' }}>
                            Qty
                          </th>
                        )}
                        <th style={{ padding: '4px 4px', fontWeight: 600 }}>Matl</th>
                        <th style={{ padding: '4px 4px', fontWeight: 600 }}>Dims</th>
                        <th style={{ padding: '4px 4px', fontWeight: 600, textAlign: 'right' }}>
                          Mass
                        </th>
                        <th style={{ padding: '4px 4px', fontWeight: 600, textAlign: 'right' }}>
                          Cost
                        </th>
                      </tr>
                    </thead>
                    <tbody className="tabular-nums">
                      {bomRows.map((row: BomRow) => {
                        const rowSelected =
                          selectedPartName != null && row.partNames.includes(selectedPartName);
                        return (
                          <tr
                            key={`${row.itemNumber}-${row.partName}`}
                            onClick={() => {
                              onSelectPartName?.(row.partNames[0]);
                              if (row.partNames.length > 1) {
                                onHighlightAssembly?.({
                                  partNames: row.partNames,
                                  kind: 'mate',
                                });
                              }
                            }}
                            title={
                              row.partNames.length > 1
                                ? `Grouped parts: ${row.partNames.join(', ')}`
                                : `${row.partName} · ${row.materialName}`
                            }
                            style={{
                              borderBottom: '1px solid rgba(255,255,255,0.05)',
                              background: rowSelected ? 'rgba(79,142,247,0.14)' : 'transparent',
                              cursor: 'pointer',
                              color: '#e2e8f0',
                            }}
                          >
                            <td style={{ padding: '4px 4px', color: '#64748b' }}>
                              {row.itemNumber}
                            </td>
                            <td
                              style={{
                                padding: '4px 4px',
                                maxWidth: 74,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              <span
                                style={{
                                  display: 'inline-block',
                                  width: 6,
                                  height: 6,
                                  borderRadius: 2,
                                  backgroundColor: row.color,
                                  marginRight: 4,
                                  verticalAlign: 'middle',
                                }}
                              />
                              {row.partName}
                            </td>
                            {groupIdentical && (
                              <td style={{ padding: '4px 4px', textAlign: 'right', color: '#93c5fd', fontWeight: 700 }}>
                                {row.qty}
                              </td>
                            )}
                            <td style={{ padding: '4px 4px', color: '#94a3b8', whiteSpace: 'nowrap' }}>
                              {row.materialShortName}
                            </td>
                            <td style={{ padding: '4px 4px', color: '#94a3b8', whiteSpace: 'nowrap' }}>
                              {row.dimsFormatted}
                            </td>
                            <td style={{ padding: '4px 4px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                              {row.totalMassGrams.toFixed(1)}g
                            </td>
                            <td style={{ padding: '4px 4px', textAlign: 'right', color: '#6ee7b7', whiteSpace: 'nowrap' }}>
                              ${row.totalCostUsd.toFixed(2)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot className="tabular-nums">
                      <tr
                        style={{
                          background: 'rgba(255,255,255,0.04)',
                          borderTop: '1px solid rgba(255,255,255,0.1)',
                          color: '#f8fafc',
                          fontWeight: 700,
                        }}
                      >
                        <td style={{ padding: '5px 4px' }} colSpan={2}>
                          Total
                        </td>
                        {groupIdentical && (
                          <td style={{ padding: '5px 4px', textAlign: 'right', color: '#93c5fd' }}>
                            {bomTotals.totalQty}
                          </td>
                        )}
                        <td style={{ padding: '5px 4px' }} colSpan={2} />
                        <td style={{ padding: '5px 4px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                          {fmtMass(bomTotals.totalMass)}
                        </td>
                        <td style={{ padding: '5px 4px', textAlign: 'right', color: '#6ee7b7', whiteSpace: 'nowrap' }}>
                          ${bomTotals.totalCost.toFixed(2)}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              )}
            </div>
          </div>
        </SectionCard>
      </div>
    </div>
  );
};
