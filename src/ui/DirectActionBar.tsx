import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowUpDown,
  Box,
  Check,
  Circle,
  Copy,
  Cylinder,
  FlipHorizontal2,
  Hexagon,
  Link2,
  Move,
  Palette,
  Pencil,
  Radio,
  RotateCw,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import type { GizmoMode, SelectionTarget } from '../types/selection';
import {
  HOLE_STANDARDS,
  formatHolePipeCall,
  getHoleStandard,
  resolveHoleDimensions,
  type HoleStyle,
} from '../kernel/holeStandards';

export interface DirectActionBarProps {
  selection: SelectionTarget | null;
  allPartNames?: string[];
  gizmoMode?: GizmoMode;
  forcedAction?: 'fillet' | 'chamfer' | 'hole' | 'shell' | 'extrude' | null;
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

const ISO_HOLE_STANDARDS = HOLE_STANDARDS.filter((s) => s.system === 'metric_iso');
const ANSI_HOLE_STANDARDS = HOLE_STANDARDS.filter((s) => s.system === 'ansi_unc');

const HOLE_STYLE_CHIPS: ReadonlyArray<{ id: HoleStyle; label: string; title: string }> = [
  { id: 'simple', label: 'Clear', title: 'Standard clearance / simple through or blind hole' },
  { id: 'tapped', label: 'Tap', title: 'Tapped pilot drill diameter (~75% thread)' },
  { id: 'counterbore', label: 'CBore', title: 'Socket-head cap screw counterbore' },
  { id: 'countersink', label: 'CSink', title: 'Flat-head conical countersink (90° ISO / 82° ANSI)' },
];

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
  gizmoMode = 'none',
  forcedAction = null,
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

  // Compact tool values
  const [filletRadius, setFilletRadius] = useState(1.0);
  const [variableFillet, setVariableFillet] = useState(false);
  const [filletEndRadius, setFilletEndRadius] = useState(3.0);
  const [chamferDist, setChamferDist] = useState(1.0);
  const [extrudeDistance, setExtrudeDistance] = useState(10.0);
  const [shellThickness, setShellThickness] = useState(2.0);

  const [holeStandardId, setHoleStandardId] = useState<string>('custom');
  const [holeStyle, setHoleStyle] = useState<HoleStyle>('simple');
  const [holeDiameter, setHoleDiameter] = useState(6.0);
  const [holeAtClick, setHoleAtClick] = useState(true);
  const [holeThrough, setHoleThrough] = useState(true);
  const [holeDepth, setHoleDepth] = useState(10.0);
  const [cbDiameter, setCbDiameter] = useState(11.0);
  const [cbDepth, setCbDepth] = useState(3.5);
  const [csDiameter, setCsDiameter] = useState(11.4);
  const [csAngle, setCsAngle] = useState(90);

  const applyHoleWizardSelection = (nextStandardId: string, nextStyle: HoleStyle) => {
    setHoleStandardId(nextStandardId);
    setHoleStyle(nextStyle);
    const spec = getHoleStandard(nextStandardId);
    if (spec) {
      const resolved = resolveHoleDimensions({ standardId: spec.id, style: nextStyle });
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
        diameterMm: holeDiameter,
        counterboreD: cbDiameter,
        counterboreDepth: cbDepth,
        countersinkD: csDiameter,
        countersinkAngle: csAngle,
      }).summary,
    [holeStandardId, holeStyle, holeDiameter, cbDiameter, cbDepth, csDiameter, csAngle]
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

  // Collapse back to the slim Stage-1 pill whenever user clicks a different face/edge/part
  useEffect(() => {
    setLiveApplied(false);
    setLivePreview(false);
    setActiveTool(forcedAction ?? null);
    if (!selection) return;

    // Default to resilient Smart selector (exact clicked hitPoint) so editing targets the
    // exact face or edge the user clicked; semantic (top/front/vertical) stays 1-click away.
    if (smartSelector) {
      setSelectorMode('smart');
    } else if (selection.semanticSelector) {
      setSelectorMode('semantic');
    } else {
      setSelectorMode('exact');
    }
    setHoleAtClick(Boolean(selection.hitPoint));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionKey]);

  // Open tool strip directly when triggered via hotkey (F, K, H, E)
  useEffect(() => {
    if (!forcedAction || !selection) return;
    setLiveApplied(false);
    setActiveTool(forcedAction);
  }, [forcedAction, selection]);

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
      case 'hole':
        return {
          callee: 'hole',
          pipeCall: formatHolePipeCall({
            standardId: holeStandardId,
            style: holeStyle,
            diameterMm: holeDiameter,
            face: activeSelector,
            at: holeAtClick ? selection.hitPoint : undefined,
            through: holeThrough,
            depthMm: holeDepth,
            counterboreD: holeStyle === 'counterbore' ? cbDiameter : undefined,
            counterboreDepth: holeStyle === 'counterbore' ? cbDepth : undefined,
            countersinkD: holeStyle === 'countersink' ? csDiameter : undefined,
            countersinkAngle: holeStyle === 'countersink' ? csAngle : undefined,
          }),
        };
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
    holeDiameter,
    holeAtClick,
    holeThrough,
    holeDepth,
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

  // Live preview upsert when enabled (keepOpen = true keeps Stage 2 slider open while scrubbing)
  useEffect(() => {
    if (!livePreview || !selection || !currentPipe) return;
    onApplyPipe(currentPipe.callee, currentPipe.pipeCall, selection.partName, liveApplied, true);
    if (!liveApplied) setLiveApplied(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [livePreview, currentPipe?.pipeCall]);

  const handleApply = () => {
    if (!selection || !currentPipe) return;
    onApplyPipe(currentPipe.callee, currentPipe.pipeCall, selection.partName, liveApplied, false);
    setLivePreview(false);
    setLiveApplied(false);
    setActiveTool(null);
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
  // STAGE 2: Compact Single-Row Inline Parameter Strip (Only After Choosing Tool!)
  // =========================================================================
    return (
      <div className="forma-action-bar-wrap" style={wrapStyle}>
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
          onClick={() => {
            setLivePreview(false);
            setActiveTool(null);
          }}
          title="Back to tool strip"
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

        {/* HOLE WIZARD (ISO Metric / ANSI UNC + Clear / Tap / CBore / CSink) */}
        {activeTool === 'hole' && (
          <>
            <select
              aria-label="Fastener standard"
              value={holeStandardId}
              onChange={(e) => applyHoleWizardSelection(e.target.value, holeStyle)}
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

            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
              {HOLE_STYLE_CHIPS.map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  className={`forma-btn forma-btn--xs ${holeStyle === chip.id ? 'forma-btn--active' : 'forma-btn--ghost'}`}
                  style={{ borderRadius: 999, padding: '2px 6px', fontSize: 10.5 }}
                  onClick={() => applyHoleWizardSelection(holeStandardId, chip.id)}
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

            {selection.hitPoint && (
              <button
                type="button"
                className={`forma-btn forma-btn--xs ${holeAtClick ? 'forma-btn--active' : 'forma-btn--ghost'}`}
                style={{ borderRadius: 999 }}
                onClick={() => setHoleAtClick((v) => !v)}
                title="Place at clicked point vs face center"
              >
                {holeAtClick ? 'At Click' : 'Center'}
              </button>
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
              <input
                type="number"
                step={0.5}
                min={0.5}
                value={holeDepth}
                onChange={(e) => setHoleDepth(Math.max(0.5, parseFloat(e.target.value) || 5))}
                style={{ ...miniInputStyle, width: 42 }}
                title="Blind depth (mm)"
              />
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
          onClick={onClearSelection}
          title="Close (Esc)"
        >
          <X size={13} />
        </button>
      </div>
    </div>
  );
};
