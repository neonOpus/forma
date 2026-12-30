import React from 'react';
import {
  Activity,
  AlertTriangle,
  Anchor,
  ArrowDown,
  ArrowDownToLine,
  Box,
  Check,
  CheckCircle2,
  CircleDot,
  Crosshair,
  Eye,
  Flame,
  Gauge,
  Grid3x3,
  Layers,
  Pause,
  Play,
  Plus,
  RotateCcw,
  RotateCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Thermometer,
  X,
  Zap,
} from 'lucide-react';
import { MATERIALS, type MaterialId } from '../analysis/dfm';
import {
  MATERIAL_CTE_PPM_PER_C,
  type BRepMeshAudit,
  type FemConvergenceResult,
  type FemFaceId,
  type FemForceLoad,
  type FemLoadItem,
  type FemLoadKind,
  type FemMeshDensity,
  type FemMeshQualityMetrics,
} from '../analysis/femTypes';
import {
  MATERIAL_MECHANICAL_PROPS,
  type FixedSupportFace,
  type LoadDirection,
  type StressAnalysisOptions,
  type StressAnalysisReport,
  type StressVerdict,
} from '../analysis/stress';
import type { TessellatedPart } from '../kernel/types';
import type { PhysicsConfig, StabilityReport } from '../sim/physics';

export type StressSolverMode = 'beam' | 'voxel-fem';

export interface FemSolverMeta {
  elementCount: number;
  nodeCount: number;
  solveMs: number;
  iterations: number;
  converged: boolean;
}

export interface WallThicknessPanelSummary {
  minSafeWallMm: number;
  minThicknessMm: number;
  medianThicknessMm: number;
  thinAreaPercent: number;
  status: 'pass' | 'warning' | 'critical';
  solveMs: number;
}

export interface PhysicsStressPanelProps {
  parts: TessellatedPart[];
  materialId: MaterialId;
  stabilityReport: StabilityReport | null;
  physicsConfig: PhysicsConfig;
  onChangePhysicsConfig: (next: PhysicsConfig) => void;
  isPhysicsPlaying: boolean;
  onPlayDrop: () => void;
  onResetPhysics: () => void;
  stressOptions: StressAnalysisOptions;
  onChangeStressOptions: (next: StressAnalysisOptions) => void;
  stressReport: StressAnalysisReport | null;
  showStressHeatmap: boolean;
  onToggleStressHeatmap: (show: boolean) => void;
  solverMode?: StressSolverMode;
  onChangeSolverMode?: (mode: StressSolverMode) => void;
  femMeta?: FemSolverMeta | null;
  deformationScale?: number;
  onChangeDeformationScale?: (scale: number) => void;
  animateDeformation?: boolean;
  onToggleAnimateDeformation?: () => void;
  showWallThickness?: boolean;
  onToggleWallThickness?: (show: boolean) => void;
  minSafeWallMm?: number;
  onChangeMinSafeWallMm?: (mm: number) => void;
  wallThicknessReport?: WallThicknessPanelSummary | null;
  // v1.1 Multi-Load, Multi-Fixture & 3D Meshing Studio optional props
  fixedFaces?: FemFaceId[];
  onChangeFixedFaces?: (faces: FemFaceId[]) => void;
  femLoads?: FemLoadItem[];
  onChangeFemLoads?: (loads: FemLoadItem[]) => void;
  selectedFaceHint?: FemFaceId | null;
  meshDensity?: FemMeshDensity;
  onChangeMeshDensity?: (d: FemMeshDensity) => void;
  conformingMesh?: boolean;
  onToggleConformingMesh?: (v: boolean) => void;
  showFeaMesh?: boolean;
  onToggleShowFeaMesh?: (v: boolean) => void;
  meshQuality?: FemMeshQualityMetrics | null;
  brepMeshAudit?: BRepMeshAudit | null;
  convergenceResult?: FemConvergenceResult | null;
  convergenceRunning?: boolean;
  onRunConvergence?: () => void | Promise<void>;
  onRunConvergenceStudy?: () => void | Promise<void>;
}

const MONO_FONT = 'JetBrains Mono, ui-monospace, SFMono-Regular, Menlo, monospace';

const SOLVER_MODE_PILLS: ReadonlyArray<{ id: StressSolverMode; label: string; title: string }> = [
  { id: 'beam', label: 'Fast Beam', title: 'Instant analytical Euler-Bernoulli / Timoshenko beam FEA' },
  { id: 'voxel-fem', label: '3D Voxel FEM', title: 'Full 3D H8 hexahedral volumetric finite-element solver with real-time bending' },
];

const WALL_THRESHOLD_PILLS: ReadonlyArray<number> = [0.8, 1.2, 2.0];

const WALL_GRADIENT_CSS =
  'linear-gradient(90deg, #ef4444 0%, #f59e0b 33%, #10b981 67%, #3b82f6 100%)';

const LOAD_DIRECTION_PILLS: ReadonlyArray<{ id: LoadDirection; label: string; title: string }> = [
  { id: '-Z', label: '-Z', title: 'Downward vertical load (-Z)' },
  { id: '+X', label: '+X', title: 'Lateral horizontal load (+X)' },
  { id: '+Y', label: '+Y', title: 'Transverse horizontal load (+Y)' },
];

const SUPPORT_FACE_PILLS: ReadonlyArray<{ id: FixedSupportFace; label: string; title: string }> = [
  { id: 'bottom', label: 'Bottom', title: 'Fixed clamp at minimum Z face' },
  { id: 'left', label: 'Left', title: 'Fixed cantilever clamp at minimum X face' },
  { id: 'back', label: 'Back', title: 'Fixed wall clamp at maximum Y face' },
];

const ALL_FIXED_FACE_PILLS: ReadonlyArray<{ id: FemFaceId; label: string; title: string }> = [
  { id: 'bottom', label: 'Bottom', title: 'Fix minimum Z face (base / floor support)' },
  { id: 'left', label: 'Left', title: 'Fix minimum X face' },
  { id: 'right', label: 'Right', title: 'Fix maximum X face' },
  { id: 'back', label: 'Back', title: 'Fix maximum Y face' },
  { id: 'front', label: 'Front', title: 'Fix minimum Y face' },
  { id: 'top', label: 'Top', title: 'Fix maximum Z face' },
];

const LOAD_FACE_OPTIONS: ReadonlyArray<{ id: FemFaceId; label: string }> = [
  { id: 'top', label: 'Top' },
  { id: 'bottom', label: 'Bottom' },
  { id: 'left', label: 'Left' },
  { id: 'right', label: 'Right' },
  { id: 'front', label: 'Front' },
  { id: 'back', label: 'Back' },
];

const FORCE_DIRECTION_OPTIONS: ReadonlyArray<{
  id: FemForceLoad['direction'];
  label: string;
}> = [
  { id: 'normal-in', label: 'Inward ⊥' },
  { id: 'normal-out', label: 'Outward ⊥' },
  { id: '-Z', label: '-Z (Down)' },
  { id: '+Z', label: '+Z (Up)' },
  { id: '+X', label: '+X (Right)' },
  { id: '-X', label: '-X (Left)' },
  { id: '+Y', label: '+Y (Back)' },
  { id: '-Y', label: '-Y (Front)' },
];

const WORLD_DIRECTION_OPTIONS: ReadonlyArray<{ id: LoadDirection; label: string }> = [
  { id: '-Z', label: '-Z (Down)' },
  { id: '+Z', label: '+Z (Up)' },
  { id: '+X', label: '+X (Right)' },
  { id: '-X', label: '-X (Left)' },
  { id: '+Y', label: '+Y (Back)' },
  { id: '-Y', label: '-Y (Front)' },
];

const TORQUE_AXES: ReadonlyArray<'X' | 'Y' | 'Z'> = ['X', 'Y', 'Z'];

const MESH_DENSITY_PILLS: ReadonlyArray<{ id: FemMeshDensity; label: string; title: string }> = [
  { id: 'coarse', label: 'Coarse', title: 'Fastest coarse H8 volumetric mesh' },
  { id: 'medium', label: 'Medium', title: 'Balanced medium H8 mesh density' },
  { id: 'fine', label: 'Fine', title: 'High-detail fine H8 volumetric mesh' },
  { id: 'ultra', label: 'Ultra', title: 'Maximum fidelity ultra-fine H8 mesh' },
];

const FEA_GRADIENT_CSS =
  'linear-gradient(90deg, rgb(20, 46, 166) 0%, rgb(15, 184, 224) 25%, rgb(31, 209, 97) 50%, rgb(250, 194, 26) 75%, rgb(240, 36, 41) 100%)';

interface LoadTheme {
  label: string;
  chipLabel: string;
  accent: string;
  text: string;
  bg: string;
  border: string;
  chipBg: string;
  chipBorder: string;
}

const LOAD_THEMES: Record<FemLoadKind, LoadTheme> = {
  force: {
    label: 'Force',
    chipLabel: 'Force',
    accent: '#f43f5e',
    text: '#fda4af',
    bg: 'rgba(244,63,94,0.10)',
    border: 'rgba(244,63,94,0.36)',
    chipBg: 'rgba(244,63,94,0.12)',
    chipBorder: 'rgba(244,63,94,0.34)',
  },
  pressure: {
    label: 'Pressure',
    chipLabel: 'Pressure',
    accent: '#f59e0b',
    text: '#fcd34d',
    bg: 'rgba(245,158,11,0.10)',
    border: 'rgba(245,158,11,0.36)',
    chipBg: 'rgba(245,158,11,0.12)',
    chipBorder: 'rgba(245,158,11,0.34)',
  },
  torque: {
    label: 'Torque',
    chipLabel: 'Torque',
    accent: '#a855f7',
    text: '#d8b4fe',
    bg: 'rgba(168,85,247,0.10)',
    border: 'rgba(168,85,247,0.38)',
    chipBg: 'rgba(168,85,247,0.12)',
    chipBorder: 'rgba(168,85,247,0.36)',
  },
  bearing: {
    label: 'Bearing',
    chipLabel: 'Bearing',
    accent: '#06b6d4',
    text: '#67e8f9',
    bg: 'rgba(6,182,212,0.10)',
    border: 'rgba(6,182,212,0.36)',
    chipBg: 'rgba(6,182,212,0.12)',
    chipBorder: 'rgba(6,182,212,0.34)',
  },
  gravity: {
    label: 'Gravity',
    chipLabel: 'Gravity',
    accent: '#eab308',
    text: '#fef08a',
    bg: 'rgba(234,179,8,0.10)',
    border: 'rgba(234,179,8,0.36)',
    chipBg: 'rgba(234,179,8,0.12)',
    chipBorder: 'rgba(234,179,8,0.34)',
  },
  thermal: {
    label: 'Thermal',
    chipLabel: 'Thermal',
    accent: '#f97316',
    text: '#fdba74',
    bg: 'rgba(249,115,22,0.10)',
    border: 'rgba(249,115,22,0.38)',
    chipBg: 'rgba(249,115,22,0.12)',
    chipBorder: 'rgba(249,115,22,0.36)',
  },
};

const ADD_LOAD_KINDS: ReadonlyArray<FemLoadKind> = [
  'force',
  'pressure',
  'torque',
  'bearing',
  'gravity',
  'thermal',
];

let loadIdSeq = 1;
function makeLoadId(kind: FemLoadKind): string {
  return `fem-${kind}-${Date.now().toString(36)}-${loadIdSeq++}`;
}

function createDefaultLoad(kind: FemLoadKind, faceHint?: FemFaceId | null): FemLoadItem {
  const id = makeLoadId(kind);
  const face: FemFaceId =
    faceHint ?? (kind === 'torque' || kind === 'bearing' ? 'right' : 'top');
  switch (kind) {
    case 'force':
      return {
        id,
        kind: 'force',
        label: 'Force Load',
        face,
        direction: 'normal-in',
        magnitudeN: 100,
        enabled: true,
      };
    case 'pressure':
      return {
        id,
        kind: 'pressure',
        label: 'Surface Pressure',
        face,
        pressureMPa: 2,
        enabled: true,
      };
    case 'torque':
      return {
        id,
        kind: 'torque',
        label: 'Torque Moment',
        face,
        axis: 'X',
        torqueNm: 15,
        enabled: true,
      };
    case 'bearing':
      return {
        id,
        kind: 'bearing',
        label: 'Bearing Load',
        face,
        direction: '-Z',
        magnitudeN: 150,
        enabled: true,
      };
    case 'gravity':
      return {
        id,
        kind: 'gravity',
        label: 'Gravity / Shock',
        gMultiplier: 1,
        direction: '-Z',
        enabled: true,
      };
    case 'thermal':
      return {
        id,
        kind: 'thermal',
        label: 'Thermal ΔT',
        deltaTempC: 60,
        enabled: true,
      };
  }
}

interface ScenarioPreset {
  id: 'cantilever' | 'crush' | 'torsion' | 'thermal' | 'gravity';
  label: string;
  title: string;
  primaryKind: FemLoadKind;
  fixedFaces: FemFaceId[];
  buildLoads: () => FemLoadItem[];
  matches: (fixed: FemFaceId[], loads: FemLoadItem[]) => boolean;
}

function sameFaceSet(a: ReadonlyArray<FemFaceId>, b: ReadonlyArray<FemFaceId>): boolean {
  if (a.length !== b.length) return false;
  return b.every((f) => a.includes(f));
}

const SCENARIO_PRESETS: ReadonlyArray<ScenarioPreset> = [
  {
    id: 'cantilever',
    label: 'Cantilever',
    title: 'Fix Left + Force -Z 150 N on Right face',
    primaryKind: 'force',
    fixedFaces: ['left'],
    buildLoads: () => [
      {
        id: makeLoadId('force'),
        kind: 'force',
        label: 'Cantilever Tip Force',
        face: 'right',
        direction: '-Z',
        magnitudeN: 150,
        enabled: true,
      },
    ],
    matches: (fixed, loads) =>
      sameFaceSet(fixed, ['left']) &&
      loads.length === 1 &&
      loads[0].enabled &&
      loads[0].kind === 'force' &&
      loads[0].face === 'right' &&
      loads[0].direction === '-Z' &&
      Math.abs(loads[0].magnitudeN - 150) < 0.5,
  },
  {
    id: 'crush',
    label: 'Crush',
    title: 'Fix Bottom + Pressure 2 MPa on Top face',
    primaryKind: 'pressure',
    fixedFaces: ['bottom'],
    buildLoads: () => [
      {
        id: makeLoadId('pressure'),
        kind: 'pressure',
        label: 'Crush Pressure',
        face: 'top',
        pressureMPa: 2,
        enabled: true,
      },
    ],
    matches: (fixed, loads) =>
      sameFaceSet(fixed, ['bottom']) &&
      loads.length === 1 &&
      loads[0].enabled &&
      loads[0].kind === 'pressure' &&
      loads[0].face === 'top' &&
      Math.abs(loads[0].pressureMPa - 2) < 0.05,
  },
  {
    id: 'torsion',
    label: 'Torsion',
    title: 'Fix Left + Torque 15 N·m around X on Right face',
    primaryKind: 'torque',
    fixedFaces: ['left'],
    buildLoads: () => [
      {
        id: makeLoadId('torque'),
        kind: 'torque',
        label: 'Shaft Torsion',
        face: 'right',
        axis: 'X',
        torqueNm: 15,
        enabled: true,
      },
    ],
    matches: (fixed, loads) =>
      sameFaceSet(fixed, ['left']) &&
      loads.length === 1 &&
      loads[0].enabled &&
      loads[0].kind === 'torque' &&
      loads[0].face === 'right' &&
      loads[0].axis === 'X' &&
      Math.abs(loads[0].torqueNm - 15) < 0.2,
  },
  {
    id: 'thermal',
    label: 'Thermal',
    title: 'Fix Left & Right + Thermal expansion +80°C',
    primaryKind: 'thermal',
    fixedFaces: ['left', 'right'],
    buildLoads: () => [
      {
        id: makeLoadId('thermal'),
        kind: 'thermal',
        label: 'Thermal Expansion',
        deltaTempC: 80,
        enabled: true,
      },
    ],
    matches: (fixed, loads) =>
      sameFaceSet(fixed, ['left', 'right']) &&
      loads.length === 1 &&
      loads[0].enabled &&
      loads[0].kind === 'thermal' &&
      Math.abs(loads[0].deltaTempC - 80) < 0.5,
  },
  {
    id: 'gravity',
    label: 'Gravity',
    title: 'Fix Bottom + Gravity 5 G downward (-Z)',
    primaryKind: 'gravity',
    fixedFaces: ['bottom'],
    buildLoads: () => [
      {
        id: makeLoadId('gravity'),
        kind: 'gravity',
        label: '5G Shock Gravity',
        gMultiplier: 5,
        direction: '-Z',
        enabled: true,
      },
    ],
    matches: (fixed, loads) =>
      sameFaceSet(fixed, ['bottom']) &&
      loads.length === 1 &&
      loads[0].enabled &&
      loads[0].kind === 'gravity' &&
      loads[0].direction === '-Z' &&
      Math.abs(loads[0].gMultiplier - 5) < 0.1,
  },
];

function LoadKindIcon({ kind, color, size = 12 }: { kind: FemLoadKind; color: string; size?: number }) {
  switch (kind) {
    case 'force':
      return <ArrowDown size={size} color={color} />;
    case 'pressure':
      return <ArrowDownToLine size={size} color={color} />;
    case 'torque':
      return <RotateCw size={size} color={color} />;
    case 'bearing':
      return <CircleDot size={size} color={color} />;
    case 'gravity':
      return <Zap size={size} color={color} />;
    case 'thermal':
      return <Thermometer size={size} color={color} />;
  }
}

function fmtLoadReadout(load: FemLoadItem): string {
  switch (load.kind) {
    case 'force':
      return `${load.magnitudeN.toFixed(0)} N`;
    case 'pressure':
      return `${load.pressureMPa.toFixed(1)} MPa`;
    case 'torque': {
      const sign = load.torqueNm > 0 ? '+' : '';
      const val = Number.isInteger(load.torqueNm)
        ? load.torqueNm.toFixed(0)
        : load.torqueNm.toFixed(1);
      return `${sign}${val} N·m`;
    }
    case 'bearing':
      return `${load.magnitudeN.toFixed(0)} N`;
    case 'gravity':
      return `${load.gMultiplier.toFixed(1)} G`;
    case 'thermal': {
      const sign = load.deltaTempC > 0 ? '+' : '';
      return `${sign}${load.deltaTempC.toFixed(0)}°C`;
    }
  }
}

function jacobianTone(minJacobian: number): { text: string; dot: string; border: string } {
  if (minJacobian >= 0.5) {
    return { text: '#6ee7b7', dot: '#10b981', border: 'rgba(16,185,129,0.34)' };
  }
  if (minJacobian >= 0.25) {
    return { text: '#fcd34d', dot: '#f59e0b', border: 'rgba(245,158,11,0.36)' };
  }
  return { text: '#fda4af', dot: '#f43f5e', border: 'rgba(244,63,94,0.40)' };
}

function fmtCount(n: number): string {
  if (!Number.isFinite(n)) return '0';
  return Math.round(n).toLocaleString('en-US');
}

function stabilityStyle(status: StabilityReport['status']): {
  bg: string;
  border: string;
  text: string;
  label: string;
} {
  switch (status) {
    case 'stable':
      return {
        bg: 'rgba(16,185,129,0.14)',
        border: 'rgba(16,185,129,0.36)',
        text: '#6ee7b7',
        label: 'STABLE',
      };
    case 'marginal':
      return {
        bg: 'rgba(245,158,11,0.14)',
        border: 'rgba(245,158,11,0.38)',
        text: '#fcd34d',
        label: 'MARGINAL',
      };
    case 'unstable':
      return {
        bg: 'rgba(244,63,94,0.15)',
        border: 'rgba(244,63,94,0.40)',
        text: '#fda4af',
        label: 'TIPS OVER',
      };
  }
}

function verdictStyle(verdict: StressVerdict): {
  bg: string;
  border: string;
  text: string;
  accent: string;
  label: string;
} {
  switch (verdict) {
    case 'safe':
      return {
        bg: 'rgba(16,185,129,0.12)',
        border: 'rgba(16,185,129,0.34)',
        text: '#6ee7b7',
        accent: '#10b981',
        label: 'SAFE',
      };
    case 'caution':
      return {
        bg: 'rgba(245,158,11,0.13)',
        border: 'rgba(245,158,11,0.38)',
        text: '#fcd34d',
        accent: '#f59e0b',
        label: 'CAUTION',
      };
    case 'failure':
      return {
        bg: 'rgba(244,63,94,0.15)',
        border: 'rgba(244,63,94,0.42)',
        text: '#fda4af',
        accent: '#f43f5e',
        label: 'YIELD FAILURE',
      };
  }
}

function fmtSignedDeg(deg: number): string {
  const clean = Math.abs(deg) < 0.05 ? 0 : deg;
  const sign = clean > 0 ? '+' : '';
  return `${sign}${clean.toFixed(0)}°`;
}

function fmtStress(mpa: number): string {
  if (!Number.isFinite(mpa)) return '0.0';
  if (mpa >= 100) return mpa.toFixed(0);
  if (mpa >= 10) return mpa.toFixed(1);
  return mpa.toFixed(2);
}

function fmtSafetyFactor(sf: number): string {
  if (!Number.isFinite(sf) || sf >= 99.9) return '>99×';
  if (sf >= 10) return `${sf.toFixed(1)}×`;
  return `${sf.toFixed(2)}×`;
}

function fmtDeflection(mm: number): string {
  if (!Number.isFinite(mm)) return '0.00';
  if (mm >= 10) return mm.toFixed(1);
  if (mm >= 0.1) return mm.toFixed(2);
  return mm.toFixed(3);
}

function wallStatusStyle(status: WallThicknessPanelSummary['status']): {
  bg: string;
  border: string;
  text: string;
  label: string;
} {
  switch (status) {
    case 'pass':
      return {
        bg: 'rgba(16,185,129,0.14)',
        border: 'rgba(16,185,129,0.36)',
        text: '#6ee7b7',
        label: 'PASS',
      };
    case 'warning':
      return {
        bg: 'rgba(245,158,11,0.14)',
        border: 'rgba(245,158,11,0.38)',
        text: '#fcd34d',
        label: 'THIN WALL',
      };
    case 'critical':
      return {
        bg: 'rgba(244,63,94,0.15)',
        border: 'rgba(244,63,94,0.42)',
        text: '#fda4af',
        label: 'CRITICAL',
      };
  }
}

function fmtThickness(mm: number): string {
  if (!Number.isFinite(mm)) return '0.00';
  if (mm >= 10) return mm.toFixed(1);
  return mm.toFixed(2);
}

const COMPACT_SELECT_STYLE: React.CSSProperties = {
  height: 22,
  borderRadius: 4,
  border: '1px solid rgba(255,255,255,0.12)',
  background: '#131722',
  color: '#e2e8f0',
  fontSize: 10,
  fontWeight: 600,
  padding: '0 4px',
  cursor: 'pointer',
  colorScheme: 'dark',
  outline: 'none',
  minWidth: 0,
};

export const PhysicsStressPanel: React.FC<PhysicsStressPanelProps> = ({
  parts,
  materialId,
  stabilityReport,
  physicsConfig,
  onChangePhysicsConfig,
  isPhysicsPlaying,
  onPlayDrop,
  onResetPhysics,
  stressOptions,
  onChangeStressOptions,
  stressReport,
  showStressHeatmap,
  onToggleStressHeatmap,
  solverMode = 'beam',
  onChangeSolverMode,
  femMeta = null,
  deformationScale = 0,
  onChangeDeformationScale,
  animateDeformation = false,
  onToggleAnimateDeformation,
  showWallThickness = false,
  onToggleWallThickness,
  minSafeWallMm = 1.2,
  onChangeMinSafeWallMm,
  wallThicknessReport = null,
  fixedFaces,
  onChangeFixedFaces,
  femLoads,
  onChangeFemLoads,
  selectedFaceHint = null,
  meshDensity,
  onChangeMeshDensity,
  conformingMesh = true,
  onToggleConformingMesh,
  showFeaMesh = false,
  onToggleShowFeaMesh,
  meshQuality = null,
  brepMeshAudit = null,
  convergenceResult = null,
  convergenceRunning = false,
  onRunConvergence,
  onRunConvergenceStudy,
}) => {
  const material = MATERIALS[materialId] ?? MATERIALS.pla;
  const mechProps = MATERIAL_MECHANICAL_PROPS[materialId] ?? MATERIAL_MECHANICAL_PROPS.pla;
  const materialCte = MATERIAL_CTE_PPM_PER_C[materialId] ?? MATERIAL_CTE_PPM_PER_C.pla;

  if (parts.length === 0) {
    return (
      <div style={{ padding: '16px 14px', color: '#8b95a8', fontSize: 12 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            marginBottom: 8,
            color: '#cbd5e1',
            fontWeight: 600,
          }}
        >
          <Zap size={14} color="#4f8ef7" />
          <span>Physics &amp; Structural Stress</span>
        </div>
        <p style={{ margin: 0, lineHeight: 1.5 }}>
          Build a 3D solid or assembly to run rigid-body drop/tilt stability simulations, live
          3D FEA multi-load stress &amp; meshing, and wall-thickness heatmaps.
        </p>
      </div>
    );
  }

  const stabBadge = stabilityReport ? stabilityStyle(stabilityReport.status) : null;
  const vStyle = stressReport ? verdictStyle(stressReport.verdict) : null;
  const wallBadge = wallThicknessReport ? wallStatusStyle(wallThicknessReport.status) : null;
  const clampedDeformScale = Number.isFinite(deformationScale)
    ? Math.max(0, Math.min(40, deformationScale))
    : 0;
  const VerdictIcon =
    stressReport?.verdict === 'safe'
      ? ShieldCheck
      : stressReport?.verdict === 'caution'
        ? AlertTriangle
        : ShieldAlert;

  const maxScaleMPa = stressReport
    ? Math.max(0.5, stressReport.maxColorScaleMPa)
    : Math.max(10, mechProps.yieldStrengthMPa);
  const yieldMPa = stressReport ? stressReport.yieldStrengthMPa : mechProps.yieldStrengthMPa;
  const yieldMarkerPct = Math.max(0, Math.min(100, (yieldMPa / maxScaleMPa) * 100));
  const yieldWithinScale = yieldMPa <= maxScaleMPa * 1.001;

  // v1.1 Studio capability detection (gated on voxel-fem so Fast Beam controls remain accessible!)
  const triggerConvergence = onRunConvergenceStudy ?? onRunConvergence;
  const isMultiFixMode = solverMode === 'voxel-fem' && onChangeFixedFaces !== undefined;
  const isMultiLoadMode =
    solverMode === 'voxel-fem' && femLoads !== undefined && onChangeFemLoads !== undefined;
  const showPresetsBar = isMultiLoadMode && isMultiFixMode;
  const showMeshingCard = Boolean(
    solverMode === 'voxel-fem' &&
      (meshDensity !== undefined ||
        onChangeMeshDensity ||
        onToggleConformingMesh ||
        onToggleShowFeaMesh ||
        meshQuality ||
        brepMeshAudit ||
        convergenceResult ||
        triggerConvergence)
  );

  const activeFixedFaces: FemFaceId[] =
    fixedFaces && fixedFaces.length > 0 ? fixedFaces : [stressOptions.fixedSupport];
  const activeLoads: FemLoadItem[] = femLoads ?? [];
  const enabledLoadCount = activeLoads.filter((l) => l.enabled).length;
  const activeMeshDensity: FemMeshDensity = meshDensity ?? meshQuality?.density ?? 'medium';

  const handleToggleFixedFace = (face: FemFaceId) => {
    if (!onChangeFixedFaces) return;
    const isAlreadyFixed = activeFixedFaces.includes(face);
    if (isAlreadyFixed) {
      if (activeFixedFaces.length <= 1) return; // Always keep at least 1 fixed face
      onChangeFixedFaces(activeFixedFaces.filter((f) => f !== face));
    } else {
      onChangeFixedFaces([...activeFixedFaces, face]);
    }
  };

  const handleFixClickedFace = () => {
    if (!onChangeFixedFaces || !selectedFaceHint) return;
    if (!activeFixedFaces.includes(selectedFaceHint)) {
      onChangeFixedFaces([...activeFixedFaces, selectedFaceHint]);
    }
  };

  const handleApplyPreset = (preset: ScenarioPreset) => {
    if (onChangeSolverMode && solverMode !== 'voxel-fem') {
      onChangeSolverMode('voxel-fem');
    }
    onChangeFixedFaces?.([...preset.fixedFaces]);
    onChangeFemLoads?.(preset.buildLoads());
    onToggleStressHeatmap(true);
  };

  const handleAddLoad = (kind: FemLoadKind, explicitFace?: FemFaceId) => {
    if (!onChangeFemLoads) return;
    const nextLoad = createDefaultLoad(kind, explicitFace ?? selectedFaceHint);
    onChangeFemLoads([...activeLoads, nextLoad]);
  };

  const handleUpdateLoad = (updated: FemLoadItem) => {
    if (!onChangeFemLoads) return;
    onChangeFemLoads(activeLoads.map((item) => (item.id === updated.id ? updated : item)));
  };

  const handleDeleteLoad = (id: string) => {
    if (!onChangeFemLoads) return;
    onChangeFemLoads(activeLoads.filter((item) => item.id !== id));
  };

  const displayElemCount = meshQuality?.elementCount ?? femMeta?.elementCount ?? null;
  const displayNodeCount = meshQuality?.nodeCount ?? femMeta?.nodeCount ?? null;
  const minJacTone = meshQuality ? jacobianTone(meshQuality.minJacobian) : null;
  const isClickedAlreadyFixed = selectedFaceHint
    ? activeFixedFaces.includes(selectedFaceHint)
    : false;

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 13,
        padding: '12px 12px 20px',
        color: '#e2e8f0',
      }}
    >
      {/* SECTION 1: Rigid-Body Drop & Stability */}
      <div
        style={{
          background: '#131722',
          border: '1px solid rgba(255,255,255,0.08)',
          borderRadius: 9,
          padding: '11px 12px',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 11,
              fontWeight: 600,
              color: '#cbd5e1',
              textTransform: 'uppercase',
              letterSpacing: '0.05em',
            }}
          >
            <ArrowDown size={13} color="#4f8ef7" />
            Rigid-Body Drop &amp; Stability
          </span>
          {stabBadge && (
            <span
              style={{
                padding: '2px 7px',
                borderRadius: 4,
                background: stabBadge.bg,
                border: `1px solid ${stabBadge.border}`,
                color: stabBadge.text,
                fontFamily: MONO_FONT,
                fontSize: 9.5,
                fontWeight: 700,
                letterSpacing: '0.04em',
              }}
            >
              {stabBadge.label}
            </span>
          )}
        </div>

        {/* Stability KPI Row */}
        {stabilityReport && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 7 }}>
              <div
                style={{
                  background: '#0d1017',
                  border: '1px solid rgba(255,255,255,0.06)',
                  borderRadius: 6,
                  padding: '6px 9px',
                }}
              >
                <div style={{ fontSize: 10, color: '#64748b', marginBottom: 2 }}>
                  Max Safe Tilt
                </div>
                <div
                  className="tabular-nums"
                  style={{
                    fontFamily: MONO_FONT,
                    fontSize: 13,
                    fontWeight: 700,
                    color: stabBadge?.text ?? '#f1f5f9',
                  }}
                >
                  {stabilityReport.maxSafeTiltDeg.toFixed(1)}°
                </div>
              </div>

              <div
                style={{
                  background: '#0d1017',
                  border: '1px solid rgba(255,255,255,0.06)',
                  borderRadius: 6,
                  padding: '6px 9px',
                }}
              >
                <div style={{ fontSize: 10, color: '#64748b', marginBottom: 2 }}>
                  COM Margin
                </div>
                <div
                  className="tabular-nums"
                  style={{
                    fontFamily: MONO_FONT,
                    fontSize: 13,
                    fontWeight: 700,
                    color: stabilityReport.marginMm <= 0 ? '#fda4af' : '#e2e8f0',
                  }}
                >
                  {stabilityReport.marginMm >= 0 ? '+' : ''}
                  {stabilityReport.marginMm.toFixed(1)} mm
                </div>
              </div>
            </div>

            <div style={{ fontSize: 10.5, color: '#94a3b8', lineHeight: 1.4 }}>
              {stabilityReport.summary}
            </div>
          </div>
        )}

        {/* Drop Height Slider */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              fontSize: 10.5,
            }}
          >
            <span style={{ color: '#94a3b8' }}>Drop Height</span>
            <span
              className="tabular-nums"
              style={{ fontFamily: MONO_FONT, fontWeight: 600, color: '#93c5fd' }}
            >
              {physicsConfig.dropHeightMm.toFixed(0)} mm
            </span>
          </div>
          <input
            type="range"
            aria-label="Drop Height (mm)"
            min={0}
            max={80}
            step={1}
            value={Math.max(0, Math.min(80, physicsConfig.dropHeightMm))}
            onChange={(e) => {
              const v = parseFloat(e.target.value);
              if (Number.isFinite(v)) {
                onChangePhysicsConfig({ ...physicsConfig, dropHeightMm: v });
              }
            }}
            style={{ width: '100%', margin: 0, accentColor: '#4f8ef7', cursor: 'pointer' }}
          />
        </div>

        {/* Floor Tilt Slider */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              fontSize: 10.5,
            }}
          >
            <span style={{ color: '#94a3b8' }}>Floor Tilt</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              {Math.abs(physicsConfig.floorTiltDegX) > 0.5 && (
                <button
                  type="button"
                  onClick={() =>
                    onChangePhysicsConfig({ ...physicsConfig, floorTiltDegX: 0 })
                  }
                  style={{
                    border: '1px solid rgba(255,255,255,0.1)',
                    background: '#0d1017',
                    color: '#94a3b8',
                    borderRadius: 4,
                    padding: '1px 5px',
                    fontSize: 9.5,
                    fontFamily: MONO_FONT,
                    cursor: 'pointer',
                  }}
                >
                  Level
                </button>
              )}
              <span
                className="tabular-nums"
                style={{
                  fontFamily: MONO_FONT,
                  fontWeight: 600,
                  color:
                    Math.abs(physicsConfig.floorTiltDegX) >
                    (stabilityReport?.maxSafeTiltDeg ?? 90)
                      ? '#fda4af'
                      : '#fcd34d',
                }}
              >
                {fmtSignedDeg(physicsConfig.floorTiltDegX)}
              </span>
            </div>
          </div>
          <input
            type="range"
            aria-label="Floor Tilt Angle (degrees)"
            min={-45}
            max={45}
            step={1}
            value={Math.max(-45, Math.min(45, physicsConfig.floorTiltDegX))}
            onChange={(e) => {
              const v = parseFloat(e.target.value);
              if (Number.isFinite(v)) {
                onChangePhysicsConfig({ ...physicsConfig, floorTiltDegX: v });
              }
            }}
            style={{ width: '100%', margin: 0, accentColor: '#f59e0b', cursor: 'pointer' }}
          />
          <div
            className="tabular-nums"
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              fontFamily: MONO_FONT,
              fontSize: 9.5,
              color: '#64748b',
            }}
          >
            <span>-45°</span>
            <span>0°</span>
            <span>+45°</span>
          </div>
        </div>

        {/* Drop / Simulate + Reset Action Row */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginTop: 2 }}>
          <button
            type="button"
            onClick={onPlayDrop}
            aria-label="Run rigid-body drop simulation"
            style={{
              flex: 1,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 7,
              height: 34,
              borderRadius: 7,
              border: isPhysicsPlaying
                ? '1px solid rgba(16,185,129,0.48)'
                : '1px solid rgba(79,142,247,0.52)',
              background: isPhysicsPlaying
                ? 'linear-gradient(180deg, rgba(16,185,129,0.24) 0%, rgba(16,185,129,0.12) 100%)'
                : 'linear-gradient(180deg, rgba(79,142,247,0.28) 0%, rgba(79,142,247,0.14) 100%)',
              color: isPhysicsPlaying ? '#6ee7b7' : '#dbeafe',
              fontSize: 12,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            {isPhysicsPlaying ? <Activity size={14} /> : <Play size={14} />}
            <span>{isPhysicsPlaying ? 'Drop / Re-Simulate' : 'Drop / Simulate'}</span>
          </button>

          <button
            type="button"
            onClick={onResetPhysics}
            title="Reset parts to resting CAD pose"
            aria-label="Reset physics simulation"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 5,
              height: 34,
              padding: '0 11px',
              borderRadius: 7,
              border: '1px solid rgba(255,255,255,0.10)',
              background: '#0d1017',
              color: '#cbd5e1',
              fontSize: 11.5,
              fontWeight: 500,
              cursor: 'pointer',
            }}
          >
            <RotateCcw size={13} />
            <span>Reset</span>
          </button>
        </div>
      </div>

      {/* SECTION 2: Structural FEA — Multi-Load & Meshing */}
      <div
        style={{
          background: '#131722',
          border: showStressHeatmap
            ? '1px solid rgba(99,102,241,0.42)'
            : '1px solid rgba(255,255,255,0.08)',
          borderRadius: 9,
          padding: '11px 12px',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          transition: 'border-color 160ms ease',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 11,
                fontWeight: 600,
                color: '#cbd5e1',
                textTransform: 'uppercase',
                letterSpacing: '0.05em',
              }}
            >
              <Flame size={13} color="#f59e0b" />
              Structural FEA
            </span>
            <span
              className="tabular-nums"
              style={{
                fontFamily: MONO_FONT,
                fontSize: 10,
                color: '#94a3b8',
                padding: '2px 6px',
                borderRadius: 4,
                background: '#0d1017',
                border: '1px solid rgba(255,255,255,0.07)',
              }}
              title={`Material yield strength: ${mechProps.yieldStrengthMPa} MPa, E = ${mechProps.youngsModulusGPa} GPa, α = ${materialCte} ppm/°C`}
            >
              {material.shortName} · σy {mechProps.yieldStrengthMPa} MPa
            </span>
          </div>

          {/* 2-Pill Solver Switcher: Fast Beam | 3D Voxel FEM */}
          <div
            role="group"
            aria-label="Structural stress solver mode"
            style={{
              display: 'grid',
              gridTemplateColumns: '1fr 1fr',
              gap: 3,
              padding: 2,
              borderRadius: 7,
              background: '#0d1017',
              border: '1px solid rgba(255,255,255,0.08)',
            }}
          >
            {SOLVER_MODE_PILLS.map((pill) => {
              const active = solverMode === pill.id;
              const isFem = pill.id === 'voxel-fem';
              return (
                <button
                  key={pill.id}
                  type="button"
                  title={pill.title}
                  aria-pressed={active}
                  disabled={!onChangeSolverMode}
                  onClick={() => onChangeSolverMode?.(pill.id)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 5,
                    height: 25,
                    borderRadius: 5,
                    border: active
                      ? isFem
                        ? '1px solid rgba(129,140,248,0.58)'
                        : '1px solid rgba(79,142,247,0.52)'
                      : '1px solid transparent',
                    background: active
                      ? isFem
                        ? 'linear-gradient(180deg, rgba(99,102,241,0.28) 0%, rgba(99,102,241,0.14) 100%)'
                        : 'linear-gradient(180deg, rgba(79,142,247,0.24) 0%, rgba(79,142,247,0.12) 100%)'
                      : 'transparent',
                    color: active ? (isFem ? '#c7d2fe' : '#93c5fd') : '#94a3b8',
                    fontSize: 10.5,
                    fontWeight: active ? 600 : 500,
                    cursor: onChangeSolverMode ? 'pointer' : 'default',
                    transition: 'all 140ms ease',
                  }}
                >
                  {isFem && <Box size={11} color={active ? '#a5b4fc' : '#64748b'} />}
                  <span>{pill.label}</span>
                </button>
              );
            })}
          </div>

          {/* 3D Voxel FEM Solver Telemetry Chip */}
          {solverMode === 'voxel-fem' && femMeta && (
            <div
              className="tabular-nums"
              title={`${femMeta.nodeCount} nodes · ${femMeta.converged ? 'Conjugate Gradient converged' : 'Iteration limit reached'}`}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 6,
                padding: '4px 8px',
                borderRadius: 5,
                background: 'rgba(99,102,241,0.09)',
                border: '1px solid rgba(129,140,248,0.24)',
                fontFamily: MONO_FONT,
                fontSize: 9.5,
                color: '#c7d2fe',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <span
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: '50%',
                    background: femMeta.converged ? '#10b981' : '#f59e0b',
                    boxShadow: femMeta.converged
                      ? '0 0 6px rgba(16,185,129,0.8)'
                      : '0 0 6px rgba(245,158,11,0.8)',
                    flexShrink: 0,
                  }}
                />
                <span>
                  {femMeta.elementCount} H8 elems · {femMeta.iterations} iters ·{' '}
                  {femMeta.solveMs.toFixed(0)}ms
                </span>
              </span>
            </div>
          )}
        </div>

        {/* Prominent 3D Stress Heatmap Toggle Button */}
        <button
          type="button"
          onClick={() => onToggleStressHeatmap(!showStressHeatmap)}
          aria-pressed={showStressHeatmap}
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            width: '100%',
            height: 36,
            padding: '0 12px',
            borderRadius: 7,
            border: showStressHeatmap
              ? '1px solid rgba(245,158,11,0.65)'
              : '1px solid rgba(99,102,241,0.38)',
            background: showStressHeatmap
              ? 'linear-gradient(90deg, rgba(99,102,241,0.30) 0%, rgba(245,158,11,0.26) 100%)'
              : 'linear-gradient(180deg, rgba(99,102,241,0.16) 0%, rgba(99,102,241,0.07) 100%)',
            boxShadow: showStressHeatmap
              ? '0 0 16px rgba(99,102,241,0.28), inset 0 0 10px rgba(245,158,11,0.12)'
              : 'none',
            color: showStressHeatmap ? '#fef3c7' : '#c7d2fe',
            fontSize: 12,
            fontWeight: 600,
            cursor: 'pointer',
            transition: 'all 160ms ease',
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <Gauge size={14} color={showStressHeatmap ? '#fbbf24' : '#818cf8'} />
            <span>Show 3D Stress Heatmap</span>
          </span>
          <span
            style={{
              fontFamily: MONO_FONT,
              fontSize: 9.5,
              fontWeight: 700,
              letterSpacing: '0.05em',
              padding: '2px 6px',
              borderRadius: 99,
              background: showStressHeatmap
                ? 'rgba(245,158,11,0.28)'
                : 'rgba(255,255,255,0.08)',
              color: showStressHeatmap ? '#fde68a' : '#94a3b8',
            }}
          >
            {showStressHeatmap ? 'ON' : 'OFF'}
          </span>
        </button>

        {/* 1-Click Simulation Scenario Presets */}
        {showPresetsBar && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 6,
              }}
            >
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  fontSize: 10,
                  fontWeight: 600,
                  color: '#94a3b8',
                  textTransform: 'uppercase',
                  letterSpacing: '0.05em',
                }}
              >
                <Sparkles size={11} color="#818cf8" />
                1-Click Scenarios
              </span>
              <span style={{ fontSize: 9.5, color: '#64748b' }}>Auto-setup</span>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              {SCENARIO_PRESETS.map((preset) => {
                const theme = LOAD_THEMES[preset.primaryKind];
                const isActive = preset.matches(activeFixedFaces, activeLoads);
                return (
                  <button
                    key={preset.id}
                    type="button"
                    title={preset.title}
                    aria-pressed={isActive}
                    onClick={() => handleApplyPreset(preset)}
                    style={{
                      flex: '1 0 auto',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 4,
                      height: 25,
                      padding: '0 8px',
                      borderRadius: 5,
                      border: isActive
                        ? `1px solid ${theme.accent}`
                        : '1px solid rgba(255,255,255,0.09)',
                      background: isActive ? theme.bg : '#0d1017',
                      boxShadow: isActive ? `0 0 10px ${theme.chipBg}` : 'none',
                      color: isActive ? theme.text : '#cbd5e1',
                      fontSize: 10.5,
                      fontWeight: isActive ? 700 : 600,
                      cursor: 'pointer',
                      transition: 'all 130ms ease',
                    }}
                  >
                    <LoadKindIcon
                      kind={preset.primaryKind}
                      color={isActive ? theme.accent : '#94a3b8'}
                      size={11}
                    />
                    <span>{preset.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Fixed Supports (Green Anchor Pins) — Multi-Select 6-Face Bar */}
        {isMultiFixMode && (
          <div
            style={{
              background: '#0d1017',
              border: '1px solid rgba(16,185,129,0.22)',
              borderRadius: 7,
              padding: '8px 9px',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 6,
                flexWrap: 'wrap',
              }}
            >
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  fontSize: 10,
                  fontWeight: 600,
                  color: '#a7f3d0',
                  textTransform: 'uppercase',
                  letterSpacing: '0.05em',
                }}
              >
                <Anchor size={11} color="#10b981" />
                Fixed Supports
                <span
                  className="tabular-nums"
                  style={{
                    fontFamily: MONO_FONT,
                    fontSize: 9,
                    fontWeight: 700,
                    padding: '1px 5px',
                    borderRadius: 99,
                    background: 'rgba(16,185,129,0.18)',
                    color: '#6ee7b7',
                  }}
                >
                  {activeFixedFaces.length}
                </span>
              </span>

              {selectedFaceHint && (
                <button
                  type="button"
                  onClick={handleFixClickedFace}
                  title={`Clamp clicked 3D face (${selectedFaceHint}) as a fixed anchor`}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    height: 20,
                    padding: '0 7px',
                    borderRadius: 99,
                    border: '1px solid rgba(16,185,129,0.65)',
                    background: isClickedAlreadyFixed
                      ? 'rgba(16,185,129,0.22)'
                      : 'linear-gradient(180deg, rgba(16,185,129,0.30) 0%, rgba(16,185,129,0.16) 100%)',
                    boxShadow: '0 0 10px rgba(16,185,129,0.28)',
                    color: '#d1fae5',
                    fontSize: 9.5,
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  <Crosshair size={10} color="#34d399" />
                  <span>
                    {isClickedAlreadyFixed
                      ? `✓ Fixed (${selectedFaceHint})`
                      : `+ Fix Clicked (${selectedFaceHint})`}
                  </span>
                </button>
              )}
            </div>

            <div
              role="group"
              aria-label="Fixed support faces"
              style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 4 }}
            >
              {ALL_FIXED_FACE_PILLS.map((pill) => {
                const active = activeFixedFaces.includes(pill.id);
                const lockedLast = active && activeFixedFaces.length <= 1;
                return (
                  <button
                    key={pill.id}
                    type="button"
                    aria-pressed={active}
                    title={
                      lockedLast
                        ? `${pill.label} fixed (at least 1 fixed face required)`
                        : pill.title
                    }
                    onClick={() => handleToggleFixedFace(pill.id)}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 5,
                      height: 25,
                      borderRadius: 5,
                      border: active
                        ? '1px solid rgba(16,185,129,0.68)'
                        : '1px solid rgba(255,255,255,0.08)',
                      background: active
                        ? 'linear-gradient(180deg, rgba(16,185,129,0.22) 0%, rgba(16,185,129,0.10) 100%)'
                        : '#131722',
                      boxShadow: active ? '0 0 10px rgba(16,185,129,0.18)' : 'none',
                      color: active ? '#6ee7b7' : '#94a3b8',
                      fontSize: 10,
                      fontWeight: active ? 700 : 500,
                      cursor: lockedLast ? 'default' : 'pointer',
                      padding: '0 4px',
                      transition: 'all 130ms ease',
                    }}
                  >
                    <span
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: '50%',
                        background: active ? '#10b981' : 'rgba(148,163,184,0.28)',
                        boxShadow: active ? '0 0 6px #10b981' : 'none',
                        flexShrink: 0,
                      }}
                    />
                    <span>{pill.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Interactive Multi-Load Stack (v1.1) OR Legacy Single-Load Controls */}
        {isMultiLoadMode ? (
          <div
            style={{
              background: '#0d1017',
              border: '1px solid rgba(255,255,255,0.07)',
              borderRadius: 7,
              padding: '8px 9px',
              display: 'flex',
              flexDirection: 'column',
              gap: 7,
            }}
          >
            {/* Header + 1-click Load Clicked Face button */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 6,
                flexWrap: 'wrap',
              }}
            >
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  fontSize: 10,
                  fontWeight: 600,
                  color: '#cbd5e1',
                  textTransform: 'uppercase',
                  letterSpacing: '0.05em',
                }}
              >
                <Flame size={11} color="#fb7185" />
                Applied Loads
                <span
                  className="tabular-nums"
                  style={{
                    fontFamily: MONO_FONT,
                    fontSize: 9,
                    fontWeight: 700,
                    padding: '1px 5px',
                    borderRadius: 99,
                    background: 'rgba(244,63,94,0.16)',
                    color: '#fda4af',
                  }}
                >
                  {enabledLoadCount}/{activeLoads.length}
                </span>
              </span>

              {selectedFaceHint && (
                <button
                  type="button"
                  onClick={() => handleAddLoad('force', selectedFaceHint)}
                  title={`Add a force load directly onto clicked 3D face (${selectedFaceHint})`}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    height: 20,
                    padding: '0 7px',
                    borderRadius: 99,
                    border: '1px solid rgba(244,63,94,0.62)',
                    background:
                      'linear-gradient(180deg, rgba(244,63,94,0.28) 0%, rgba(244,63,94,0.14) 100%)',
                    boxShadow: '0 0 10px rgba(244,63,94,0.24)',
                    color: '#ffe4e6',
                    fontSize: 9.5,
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  <Crosshair size={10} color="#fb7185" />
                  <span>+ Load Clicked ({selectedFaceHint})</span>
                </button>
              )}
            </div>

            {/* Compact "+ Add Load" 6-Type Chip Strip */}
            <div
              role="group"
              aria-label="Add structural load"
              style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 4 }}
            >
              {ADD_LOAD_KINDS.map((kind) => {
                const theme = LOAD_THEMES[kind];
                return (
                  <button
                    key={kind}
                    type="button"
                    onClick={() => handleAddLoad(kind)}
                    title={`Add ${theme.label} load`}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 3,
                      height: 24,
                      padding: '0 5px',
                      borderRadius: 5,
                      border: `1px solid ${theme.chipBorder}`,
                      background: theme.chipBg,
                      color: theme.text,
                      fontSize: 10,
                      fontWeight: 600,
                      cursor: 'pointer',
                      transition: 'all 120ms ease',
                    }}
                  >
                    <Plus size={10} color={theme.accent} strokeWidth={2.5} />
                    <span>{theme.chipLabel}</span>
                  </button>
                );
              })}
            </div>

            {/* Active Load Cards */}
            {activeLoads.length === 0 ? (
              <div
                style={{
                  padding: '9px 8px',
                  borderRadius: 6,
                  border: '1px dashed rgba(255,255,255,0.12)',
                  background: '#131722',
                  textAlign: 'center',
                  fontSize: 10.5,
                  color: '#64748b',
                }}
              >
                No loads active — pick a 1-Click Scenario or click{' '}
                <span style={{ color: '#fda4af', fontWeight: 600 }}>+ Force</span> above.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {activeLoads.map((load) => {
                  const theme = LOAD_THEMES[load.kind];
                  const isBodyLoad = load.kind === 'gravity' || load.kind === 'thermal';

                  return (
                    <div
                      key={load.id}
                      style={{
                        background: '#131722',
                        border: `1px solid ${load.enabled ? theme.border : 'rgba(255,255,255,0.07)'}`,
                        borderLeft: `3px solid ${load.enabled ? theme.accent : '#475569'}`,
                        borderRadius: 6,
                        padding: '7px 8px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                        opacity: load.enabled ? 1 : 0.56,
                        transition: 'opacity 140ms ease, border-color 140ms ease',
                      }}
                    >
                      {/* Row 1: Enable Toggle + Icon + Label + Exact Value Readout + Delete */}
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 6,
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 6,
                            minWidth: 0,
                          }}
                        >
                          <button
                            type="button"
                            role="checkbox"
                            aria-checked={load.enabled}
                            aria-label={`Toggle ${load.label}`}
                            onClick={() =>
                              handleUpdateLoad({ ...load, enabled: !load.enabled })
                            }
                            style={{
                              width: 15,
                              height: 15,
                              borderRadius: 4,
                              border: load.enabled
                                ? `1px solid ${theme.accent}`
                                : '1px solid rgba(255,255,255,0.22)',
                              background: load.enabled ? theme.accent : '#0d1017',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              padding: 0,
                              cursor: 'pointer',
                              flexShrink: 0,
                            }}
                          >
                            {load.enabled && <Check size={10} color="#090d16" strokeWidth={3} />}
                          </button>

                          <LoadKindIcon kind={load.kind} color={theme.accent} size={12} />

                          <span
                            style={{
                              fontSize: 11,
                              fontWeight: 600,
                              color: load.enabled ? '#f1f5f9' : '#94a3b8',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {load.label}
                          </span>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                          <span
                            className="tabular-nums"
                            style={{
                              fontFamily: MONO_FONT,
                              fontSize: 10.5,
                              fontWeight: 700,
                              color: theme.text,
                              padding: '1px 5px',
                              borderRadius: 4,
                              background: theme.bg,
                            }}
                          >
                            {fmtLoadReadout(load)}
                          </span>

                          <button
                            type="button"
                            aria-label={`Delete ${load.label}`}
                            title="Remove load"
                            onClick={() => handleDeleteLoad(load.id)}
                            style={{
                              width: 19,
                              height: 19,
                              borderRadius: 4,
                              border: '1px solid rgba(255,255,255,0.08)',
                              background: '#0d1017',
                              color: '#94a3b8',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              padding: 0,
                              cursor: 'pointer',
                            }}
                          >
                            <X size={11} />
                          </button>
                        </div>
                      </div>

                      {/* Row 2: Face Selector (+ Use Clicked) & Direction/Axis Selector */}
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 5,
                          flexWrap: 'wrap',
                        }}
                      >
                        {!isBodyLoad ? (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                            <span style={{ fontSize: 9.5, color: '#64748b', fontWeight: 600 }}>
                              Face
                            </span>
                            <select
                              aria-label={`${load.label} face`}
                              value={load.face}
                              onChange={(e) => {
                                const nextFace = e.target.value as FemFaceId;
                                handleUpdateLoad({ ...load, face: nextFace });
                              }}
                              style={COMPACT_SELECT_STYLE}
                            >
                              {LOAD_FACE_OPTIONS.map((opt) => (
                                <option key={opt.id} value={opt.id}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>

                            {selectedFaceHint && (
                              <button
                                type="button"
                                onClick={() =>
                                  handleUpdateLoad({ ...load, face: selectedFaceHint })
                                }
                                title={`Assign clicked 3D face (${selectedFaceHint})`}
                                style={{
                                  height: 22,
                                  padding: '0 5px',
                                  borderRadius: 4,
                                  border:
                                    load.face === selectedFaceHint
                                      ? `1px solid ${theme.accent}`
                                      : '1px solid rgba(255,255,255,0.14)',
                                  background:
                                    load.face === selectedFaceHint
                                      ? theme.bg
                                      : 'rgba(255,255,255,0.04)',
                                  color:
                                    load.face === selectedFaceHint ? theme.text : '#cbd5e1',
                                  fontSize: 9.5,
                                  fontWeight: 600,
                                  cursor: 'pointer',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                Use Clicked
                              </button>
                            )}
                          </div>
                        ) : (
                          <span
                            style={{
                              fontSize: 9.5,
                              fontFamily: MONO_FONT,
                              color: '#94a3b8',
                              padding: '2px 5px',
                              borderRadius: 4,
                              background: '#0d1017',
                              border: '1px solid rgba(255,255,255,0.06)',
                            }}
                          >
                            {load.kind === 'thermal'
                              ? `Body · Ref 20°C · α ${materialCte} ppm/°C`
                              : 'Body Load (Full Volume)'}
                          </span>
                        )}

                        {/* Direction / Axis selector per load kind */}
                        {load.kind === 'force' && (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                            <span style={{ fontSize: 9.5, color: '#64748b', fontWeight: 600 }}>
                              Dir
                            </span>
                            <select
                              aria-label={`${load.label} direction`}
                              value={load.direction}
                              onChange={(e) =>
                                handleUpdateLoad({
                                  ...load,
                                  direction: e.target.value as FemForceLoad['direction'],
                                })
                              }
                              style={COMPACT_SELECT_STYLE}
                            >
                              {FORCE_DIRECTION_OPTIONS.map((opt) => (
                                <option key={opt.id} value={opt.id}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          </div>
                        )}

                        {load.kind === 'pressure' && (
                          <span
                            style={{
                              fontSize: 9.5,
                              fontFamily: MONO_FONT,
                              color: '#fcd34d',
                            }}
                          >
                            Normal Inward ⊥
                          </span>
                        )}

                        {load.kind === 'torque' && (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
                            <span style={{ fontSize: 9.5, color: '#64748b', fontWeight: 600 }}>
                              Axis
                            </span>
                            {TORQUE_AXES.map((axis) => {
                              const active = load.axis === axis;
                              return (
                                <button
                                  key={axis}
                                  type="button"
                                  aria-pressed={active}
                                  onClick={() => handleUpdateLoad({ ...load, axis })}
                                  style={{
                                    width: 21,
                                    height: 21,
                                    borderRadius: 4,
                                    border: active
                                      ? `1px solid ${theme.accent}`
                                      : '1px solid rgba(255,255,255,0.10)',
                                    background: active ? theme.bg : '#0d1017',
                                    color: active ? theme.text : '#94a3b8',
                                    fontFamily: MONO_FONT,
                                    fontSize: 10,
                                    fontWeight: 700,
                                    padding: 0,
                                    cursor: 'pointer',
                                  }}
                                >
                                  {axis}
                                </button>
                              );
                            })}
                          </div>
                        )}

                        {(load.kind === 'bearing' || load.kind === 'gravity') && (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                            <span style={{ fontSize: 9.5, color: '#64748b', fontWeight: 600 }}>
                              Dir
                            </span>
                            <select
                              aria-label={`${load.label} direction`}
                              value={load.direction}
                              onChange={(e) =>
                                handleUpdateLoad({
                                  ...load,
                                  direction: e.target.value as LoadDirection,
                                })
                              }
                              style={COMPACT_SELECT_STYLE}
                            >
                              {WORLD_DIRECTION_OPTIONS.map((opt) => (
                                <option key={opt.id} value={opt.id}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          </div>
                        )}
                      </div>

                      {/* Row 3: Smooth Numeric Slider */}
                      {load.kind === 'force' && (
                        <input
                          type="range"
                          aria-label={`${load.label} magnitude in Newtons`}
                          min={1}
                          max={Math.max(1000, Math.ceil(load.magnitudeN))}
                          step={1}
                          value={load.magnitudeN}
                          onChange={(e) => {
                            const v = parseFloat(e.target.value);
                            if (Number.isFinite(v)) {
                              handleUpdateLoad({ ...load, magnitudeN: v });
                            }
                          }}
                          style={{
                            width: '100%',
                            margin: 0,
                            accentColor: theme.accent,
                            cursor: 'pointer',
                          }}
                        />
                      )}

                      {load.kind === 'pressure' && (
                        <input
                          type="range"
                          aria-label={`${load.label} pressure in MPa`}
                          min={0.1}
                          max={Math.max(25, Math.ceil(load.pressureMPa))}
                          step={0.1}
                          value={load.pressureMPa}
                          onChange={(e) => {
                            const v = parseFloat(e.target.value);
                            if (Number.isFinite(v)) {
                              handleUpdateLoad({ ...load, pressureMPa: v });
                            }
                          }}
                          style={{
                            width: '100%',
                            margin: 0,
                            accentColor: theme.accent,
                            cursor: 'pointer',
                          }}
                        />
                      )}

                      {load.kind === 'torque' && (
                        <input
                          type="range"
                          aria-label={`${load.label} torque in Newton-meters`}
                          min={Math.min(-100, Math.floor(load.torqueNm))}
                          max={Math.max(100, Math.ceil(load.torqueNm))}
                          step={1}
                          value={load.torqueNm}
                          onChange={(e) => {
                            const v = parseFloat(e.target.value);
                            if (Number.isFinite(v)) {
                              handleUpdateLoad({ ...load, torqueNm: v });
                            }
                          }}
                          style={{
                            width: '100%',
                            margin: 0,
                            accentColor: theme.accent,
                            cursor: 'pointer',
                          }}
                        />
                      )}

                      {load.kind === 'bearing' && (
                        <input
                          type="range"
                          aria-label={`${load.label} bearing force in Newtons`}
                          min={1}
                          max={Math.max(1000, Math.ceil(load.magnitudeN))}
                          step={1}
                          value={load.magnitudeN}
                          onChange={(e) => {
                            const v = parseFloat(e.target.value);
                            if (Number.isFinite(v)) {
                              handleUpdateLoad({ ...load, magnitudeN: v });
                            }
                          }}
                          style={{
                            width: '100%',
                            margin: 0,
                            accentColor: theme.accent,
                            cursor: 'pointer',
                          }}
                        />
                      )}

                      {load.kind === 'gravity' && (
                        <input
                          type="range"
                          aria-label={`${load.label} gravity multiplier in G`}
                          min={0.5}
                          max={Math.max(20, Math.ceil(load.gMultiplier))}
                          step={0.5}
                          value={load.gMultiplier}
                          onChange={(e) => {
                            const v = parseFloat(e.target.value);
                            if (Number.isFinite(v)) {
                              handleUpdateLoad({ ...load, gMultiplier: v });
                            }
                          }}
                          style={{
                            width: '100%',
                            margin: 0,
                            accentColor: theme.accent,
                            cursor: 'pointer',
                          }}
                        />
                      )}

                      {load.kind === 'thermal' && (
                        <input
                          type="range"
                          aria-label={`${load.label} temperature delta in Celsius`}
                          min={Math.min(-80, Math.floor(load.deltaTempC))}
                          max={Math.max(200, Math.ceil(load.deltaTempC))}
                          step={1}
                          value={load.deltaTempC}
                          onChange={(e) => {
                            const v = parseFloat(e.target.value);
                            if (Number.isFinite(v)) {
                              handleUpdateLoad({ ...load, deltaTempC: v });
                            }
                          }}
                          style={{
                            width: '100%',
                            margin: 0,
                            accentColor: theme.accent,
                            cursor: 'pointer',
                          }}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          /* Graceful Legacy Single-Load Fallback (when femLoads / onChangeFemLoads are not passed) */
          <>
            {/* Load Force Slider (1N .. 500N) */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  fontSize: 10.5,
                }}
              >
                <span style={{ color: '#94a3b8' }}>Applied Load Force</span>
                <span
                  className="tabular-nums"
                  style={{ fontFamily: MONO_FONT, fontWeight: 700, color: '#f1f5f9' }}
                >
                  {stressOptions.loadNewtons.toFixed(0)} N
                </span>
              </div>
              <input
                type="range"
                aria-label="Load Force (Newtons)"
                min={1}
                max={500}
                step={1}
                value={Math.max(1, Math.min(500, stressOptions.loadNewtons))}
                onChange={(e) => {
                  const v = parseFloat(e.target.value);
                  if (Number.isFinite(v)) {
                    onChangeStressOptions({ ...stressOptions, loadNewtons: v });
                  }
                }}
                style={{ width: '100%', margin: 0, accentColor: '#f59e0b', cursor: 'pointer' }}
              />
              <div
                className="tabular-nums"
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  fontFamily: MONO_FONT,
                  fontSize: 9.5,
                  color: '#64748b',
                }}
              >
                <span>1 N</span>
                <span>250 N</span>
                <span>500 N</span>
              </div>
            </div>

            {/* Load Direction & Fixed Support Pill Controls */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: isMultiFixMode ? '1fr' : '1fr 1fr',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span
                  style={{
                    fontSize: 10,
                    fontWeight: 600,
                    color: '#64748b',
                    textTransform: 'uppercase',
                    letterSpacing: '0.05em',
                  }}
                >
                  Load Dir
                </span>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 4 }}>
                  {LOAD_DIRECTION_PILLS.map((pill) => {
                    const active = stressOptions.loadDirection === pill.id;
                    return (
                      <button
                        key={pill.id}
                        type="button"
                        title={pill.title}
                        onClick={() =>
                          onChangeStressOptions({
                            ...stressOptions,
                            loadDirection: pill.id,
                          })
                        }
                        style={{
                          height: 25,
                          borderRadius: 5,
                          border: active
                            ? '1px solid rgba(245,158,11,0.62)'
                            : '1px solid rgba(255,255,255,0.08)',
                          background: active ? 'rgba(245,158,11,0.18)' : '#0d1017',
                          color: active ? '#fcd34d' : '#94a3b8',
                          fontFamily: MONO_FONT,
                          fontSize: 10.5,
                          fontWeight: 700,
                          cursor: 'pointer',
                        }}
                      >
                        {pill.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {!isMultiFixMode && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <span
                    style={{
                      fontSize: 10,
                      fontWeight: 600,
                      color: '#64748b',
                      textTransform: 'uppercase',
                      letterSpacing: '0.05em',
                    }}
                  >
                    Fixed Support
                  </span>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 4 }}>
                    {SUPPORT_FACE_PILLS.map((pill) => {
                      const active = stressOptions.fixedSupport === pill.id;
                      return (
                        <button
                          key={pill.id}
                          type="button"
                          title={pill.title}
                          onClick={() =>
                            onChangeStressOptions({
                              ...stressOptions,
                              fixedSupport: pill.id,
                            })
                          }
                          style={{
                            height: 25,
                            borderRadius: 5,
                            border: active
                              ? '1px solid rgba(79,142,247,0.62)'
                              : '1px solid rgba(255,255,255,0.08)',
                            background: active ? 'rgba(79,142,247,0.18)' : '#0d1017',
                            color: active ? '#93c5fd' : '#94a3b8',
                            fontSize: 10,
                            fontWeight: 600,
                            cursor: 'pointer',
                            padding: '0 2px',
                          }}
                        >
                          {pill.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </>
        )}

        {/* SECTION 2b: 3D Meshing & Quality Control Card */}
        {showMeshingCard && (
          <div
            style={{
              background: '#0d1017',
              border: showFeaMesh
                ? '1px solid rgba(34,211,238,0.40)'
                : '1px solid rgba(255,255,255,0.08)',
              borderRadius: 7,
              padding: '8px 9px',
              display: 'flex',
              flexDirection: 'column',
              gap: 7,
              transition: 'border-color 140ms ease',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  fontSize: 10,
                  fontWeight: 600,
                  color: '#a5f3fc',
                  textTransform: 'uppercase',
                  letterSpacing: '0.05em',
                }}
              >
                <Grid3x3 size={11} color="#22d3ee" />
                3D Meshing &amp; Quality
              </span>
              {meshQuality && (
                <span
                  className="tabular-nums"
                  style={{ fontFamily: MONO_FONT, fontSize: 9.5, color: '#64748b' }}
                  title={`Conforming surface coverage: ${meshQuality.conformingCoveragePct.toFixed(0)}%, Max aspect ratio: ${meshQuality.maxAspectRatio.toFixed(2)}`}
                >
                  {meshQuality.meshingMs.toFixed(0)}ms · AR {meshQuality.maxAspectRatio.toFixed(1)}
                </span>
              )}
            </div>

            {/* Mesh Density 4-Pill Bar: Coarse | Medium | Fine | Ultra */}
            <div
              role="group"
              aria-label="3D FEA mesh density"
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(4, 1fr)',
                gap: 3,
                padding: 2,
                borderRadius: 6,
                background: '#131722',
                border: '1px solid rgba(255,255,255,0.07)',
              }}
            >
              {MESH_DENSITY_PILLS.map((pill) => {
                const active = activeMeshDensity === pill.id;
                return (
                  <button
                    key={pill.id}
                    type="button"
                    title={pill.title}
                    aria-pressed={active}
                    disabled={!onChangeMeshDensity}
                    onClick={() => onChangeMeshDensity?.(pill.id)}
                    style={{
                      height: 23,
                      borderRadius: 4,
                      border: active
                        ? '1px solid rgba(34,211,238,0.58)'
                        : '1px solid transparent',
                      background: active
                        ? 'linear-gradient(180deg, rgba(6,182,212,0.26) 0%, rgba(6,182,212,0.12) 100%)'
                        : 'transparent',
                      color: active ? '#67e8f9' : '#94a3b8',
                      fontSize: 10,
                      fontWeight: active ? 700 : 500,
                      cursor: onChangeMeshDensity ? 'pointer' : 'default',
                      padding: 0,
                      transition: 'all 120ms ease',
                    }}
                  >
                    {pill.label}
                  </button>
                );
              })}
            </div>

            {/* Compact Toggle Pills: Conforming Fit + Show 3D Mesh */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 5 }}>
              <button
                type="button"
                aria-pressed={conformingMesh}
                disabled={!onToggleConformingMesh}
                title="Project boundary FEA nodes onto exact B-Rep surface geometry"
                onClick={() => onToggleConformingMesh?.(!conformingMesh)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 5,
                  height: 26,
                  borderRadius: 5,
                  border: conformingMesh
                    ? '1px solid rgba(129,140,248,0.58)'
                    : '1px solid rgba(255,255,255,0.08)',
                  background: conformingMesh ? 'rgba(99,102,241,0.18)' : '#131722',
                  color: conformingMesh ? '#c7d2fe' : '#94a3b8',
                  fontSize: 10,
                  fontWeight: 600,
                  cursor: onToggleConformingMesh ? 'pointer' : 'default',
                  padding: '0 6px',
                  transition: 'all 130ms ease',
                }}
              >
                <span
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: '50%',
                    background: conformingMesh ? '#818cf8' : 'rgba(148,163,184,0.3)',
                    boxShadow: conformingMesh ? '0 0 6px #818cf8' : 'none',
                  }}
                />
                <span>Conforming Fit</span>
              </button>

              <button
                type="button"
                aria-pressed={showFeaMesh}
                disabled={!onToggleShowFeaMesh}
                title="Toggle live cyan 3D FEA wireframe mesh overlay in viewport"
                onClick={() => onToggleShowFeaMesh?.(!showFeaMesh)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 5,
                  height: 26,
                  borderRadius: 5,
                  border: showFeaMesh
                    ? '1px solid rgba(34,211,238,0.68)'
                    : '1px solid rgba(255,255,255,0.08)',
                  background: showFeaMesh
                    ? 'linear-gradient(180deg, rgba(6,182,212,0.28) 0%, rgba(6,182,212,0.14) 100%)'
                    : '#131722',
                  boxShadow: showFeaMesh ? '0 0 12px rgba(34,211,238,0.22)' : 'none',
                  color: showFeaMesh ? '#a5f3fc' : '#94a3b8',
                  fontSize: 10,
                  fontWeight: 600,
                  cursor: onToggleShowFeaMesh ? 'pointer' : 'default',
                  padding: '0 6px',
                  transition: 'all 130ms ease',
                }}
              >
                <Eye size={11} color={showFeaMesh ? '#22d3ee' : '#64748b'} />
                <span>Show 3D Mesh</span>
              </button>
            </div>

            {/* Live Mesh Quality Telemetry Grid */}
            {(meshQuality || brepMeshAudit || femMeta) && (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 5 }}>
                <div
                  style={{
                    background: '#131722',
                    border: '1px solid rgba(255,255,255,0.06)',
                    borderRadius: 5,
                    padding: '5px 7px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 4,
                  }}
                >
                  <span style={{ fontSize: 9.5, color: '#64748b' }}>Elements</span>
                  <span
                    className="tabular-nums"
                    style={{ fontFamily: MONO_FONT, fontSize: 10.5, fontWeight: 700, color: '#e2e8f0' }}
                  >
                    {displayElemCount !== null ? fmtCount(displayElemCount) : '—'}
                  </span>
                </div>

                <div
                  style={{
                    background: '#131722',
                    border: '1px solid rgba(255,255,255,0.06)',
                    borderRadius: 5,
                    padding: '5px 7px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 4,
                  }}
                  title={meshQuality ? `${fmtCount(meshQuality.dofCount)} DOFs` : undefined}
                >
                  <span style={{ fontSize: 9.5, color: '#64748b' }}>Nodes</span>
                  <span
                    className="tabular-nums"
                    style={{ fontFamily: MONO_FONT, fontSize: 10.5, fontWeight: 700, color: '#e2e8f0' }}
                  >
                    {displayNodeCount !== null ? fmtCount(displayNodeCount) : '—'}
                  </span>
                </div>

                <div
                  style={{
                    background: '#131722',
                    border: `1px solid ${minJacTone ? minJacTone.border : 'rgba(255,255,255,0.06)'}`,
                    borderRadius: 5,
                    padding: '5px 7px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 4,
                  }}
                  title={
                    meshQuality
                      ? `Min Jacobian: ${meshQuality.minJacobian.toFixed(3)} · Mean: ${meshQuality.meanJacobian.toFixed(3)} · Fit: ${meshQuality.conformingCoveragePct.toFixed(0)}%`
                      : 'Minimum normalized hexahedral Jacobian quality [0..1]'
                  }
                >
                  <span style={{ fontSize: 9.5, color: '#64748b' }}>Min Jacobian</span>
                  <span
                    className="tabular-nums"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      fontFamily: MONO_FONT,
                      fontSize: 10.5,
                      fontWeight: 700,
                      color: minJacTone ? minJacTone.text : '#94a3b8',
                    }}
                  >
                    {minJacTone && (
                      <span
                        style={{
                          width: 5,
                          height: 5,
                          borderRadius: '50%',
                          background: minJacTone.dot,
                        }}
                      />
                    )}
                    {meshQuality ? meshQuality.minJacobian.toFixed(2) : '—'}
                  </span>
                </div>

                <div
                  style={{
                    background: '#131722',
                    border: brepMeshAudit
                      ? brepMeshAudit.watertight
                        ? '1px solid rgba(16,185,129,0.34)'
                        : '1px solid rgba(245,158,11,0.38)'
                      : '1px solid rgba(255,255,255,0.06)',
                    borderRadius: 5,
                    padding: '5px 7px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 4,
                  }}
                  title={
                    brepMeshAudit
                      ? `${fmtCount(brepMeshAudit.triangleCount)} tris · ${brepMeshAudit.openBoundaryEdges} open edges · ${brepMeshAudit.nonManifoldEdges} non-manifold · score ${brepMeshAudit.qualityScore}/100`
                      : 'B-Rep surface mesh manifold & watertightness audit'
                  }
                >
                  <span style={{ fontSize: 9.5, color: '#64748b' }}>B-Rep</span>
                  <span
                    style={{
                      fontFamily: MONO_FONT,
                      fontSize: 9.5,
                      fontWeight: 700,
                      color: brepMeshAudit
                        ? brepMeshAudit.watertight
                          ? '#6ee7b7'
                          : '#fcd34d'
                        : '#94a3b8',
                    }}
                  >
                    {brepMeshAudit
                      ? brepMeshAudit.watertight
                        ? 'Watertight ✓'
                        : 'Open'
                      : '—'}
                  </span>
                </div>
              </div>
            )}

            {/* 1-Click Convergence Check Button + Compact Result Badge */}
            {(triggerConvergence || convergenceResult) && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {triggerConvergence && (
                  <button
                    type="button"
                    disabled={convergenceRunning}
                    onClick={() => void triggerConvergence()}
                    title="Run Coarse → Medium → Fine mesh independence check off the main thread"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      width: '100%',
                      height: 27,
                      padding: '0 9px',
                      borderRadius: 5,
                      border: '1px solid rgba(99,102,241,0.38)',
                      background:
                        'linear-gradient(180deg, rgba(99,102,241,0.16) 0%, rgba(99,102,241,0.07) 100%)',
                      color: '#c7d2fe',
                      fontSize: 10.5,
                      fontWeight: 600,
                      cursor: convergenceRunning ? 'wait' : 'pointer',
                      opacity: convergenceRunning ? 0.72 : 1,
                    }}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <Activity size={11} color="#818cf8" />
                      <span>{convergenceRunning ? 'Running Convergence…' : 'Convergence Check'}</span>
                    </span>
                    <span
                      style={{
                        fontFamily: MONO_FONT,
                        fontSize: 9,
                        color: '#94a3b8',
                      }}
                    >
                      Coarse → Medium → Fine
                    </span>
                  </button>
                )}

                {convergenceResult && (
                  <div
                    className="tabular-nums"
                    title={`Δ Stress: ${convergenceResult.stressDeltaPct.toFixed(1)}% · Levels: ${convergenceResult.points.map((p) => `${p.density} (${p.elementCount})`).join(' → ')}`}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 6,
                      padding: '5px 8px',
                      borderRadius: 5,
                      background: convergenceResult.converged
                        ? 'rgba(16,185,129,0.12)'
                        : 'rgba(245,158,11,0.13)',
                      border: convergenceResult.converged
                        ? '1px solid rgba(16,185,129,0.36)'
                        : '1px solid rgba(245,158,11,0.38)',
                      fontFamily: MONO_FONT,
                      fontSize: 10,
                      fontWeight: 700,
                      color: convergenceResult.converged ? '#6ee7b7' : '#fcd34d',
                    }}
                  >
                    <span>
                      Δ Deflection {convergenceResult.deflectionDeltaPct.toFixed(1)}% ·{' '}
                      {convergenceResult.converged ? 'Converged ✓' : 'Refine Mesh'}
                    </span>
                    <span style={{ fontSize: 9, fontWeight: 500, color: '#94a3b8' }}>
                      Δσ {convergenceResult.stressDeltaPct.toFixed(1)}%
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Real-Time 3D Mesh Deformation Scale & Animate Bend Control (3D Voxel FEM) */}
        {solverMode === 'voxel-fem' && onChangeDeformationScale && (
          <div
            style={{
              background: '#0d1017',
              border:
                clampedDeformScale > 0 || animateDeformation
                  ? '1px solid rgba(129,140,248,0.34)'
                  : '1px solid rgba(255,255,255,0.06)',
              borderRadius: 7,
              padding: '8px 9px',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              transition: 'border-color 140ms ease',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 6,
                fontSize: 10.5,
              }}
            >
              <span style={{ color: '#94a3b8', fontWeight: 500 }}>Deformation Scale</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span
                  className="tabular-nums"
                  style={{
                    fontFamily: MONO_FONT,
                    fontWeight: 700,
                    color: clampedDeformScale > 0 ? '#a5b4fc' : '#64748b',
                  }}
                >
                  {clampedDeformScale.toFixed(0)}×
                </span>
                {onToggleAnimateDeformation && (
                  <button
                    type="button"
                    aria-pressed={animateDeformation}
                    title="Animate real-time 3D elastic bending"
                    onClick={onToggleAnimateDeformation}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      height: 22,
                      padding: '0 7px',
                      borderRadius: 5,
                      border: animateDeformation
                        ? '1px solid rgba(129,140,248,0.62)'
                        : '1px solid rgba(255,255,255,0.12)',
                      background: animateDeformation
                        ? 'rgba(99,102,241,0.28)'
                        : 'rgba(255,255,255,0.04)',
                      color: animateDeformation ? '#e0e7ff' : '#cbd5e1',
                      fontSize: 10,
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    {animateDeformation ? <Pause size={10} /> : <Play size={10} />}
                    <span>Animate</span>
                  </button>
                )}
              </div>
            </div>

            <input
              type="range"
              aria-label="Deformation Scale"
              min={0}
              max={40}
              step={1}
              value={clampedDeformScale}
              onChange={(e) => {
                const v = parseFloat(e.target.value);
                if (Number.isFinite(v)) {
                  onChangeDeformationScale(v);
                }
              }}
              style={{ width: '100%', margin: 0, accentColor: '#818cf8', cursor: 'pointer' }}
            />
            <div
              className="tabular-nums"
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                fontFamily: MONO_FONT,
                fontSize: 9.5,
                color: '#64748b',
              }}
            >
              <span>0×</span>
              <span>20×</span>
              <span>40×</span>
            </div>
          </div>
        )}

        {/* KPI Grid & Verdict Badge */}
        {stressReport && vStyle && (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
              <div
                style={{
                  background: '#0d1017',
                  border: '1px solid rgba(255,255,255,0.06)',
                  borderRadius: 6,
                  padding: '7px 7px',
                }}
              >
                <div style={{ fontSize: 9.5, color: '#64748b', marginBottom: 2 }}>
                  Peak Stress
                </div>
                <div
                  className="tabular-nums"
                  style={{
                    fontFamily: MONO_FONT,
                    fontSize: 12,
                    fontWeight: 700,
                    color: '#f1f5f9',
                  }}
                >
                  {fmtStress(stressReport.peakStressMPa)}
                  <span style={{ fontSize: 9.5, fontWeight: 500, color: '#94a3b8', marginLeft: 2 }}>
                    MPa
                  </span>
                </div>
              </div>

              <div
                style={{
                  background: '#0d1017',
                  border: `1px solid ${vStyle.border}`,
                  borderRadius: 6,
                  padding: '7px 7px',
                }}
              >
                <div style={{ fontSize: 9.5, color: '#64748b', marginBottom: 2 }}>
                  Safety Factor
                </div>
                <div
                  className="tabular-nums"
                  style={{
                    fontFamily: MONO_FONT,
                    fontSize: 12,
                    fontWeight: 700,
                    color: vStyle.text,
                  }}
                >
                  {fmtSafetyFactor(stressReport.minSafetyFactor)}
                </div>
              </div>

              <div
                style={{
                  background: '#0d1017',
                  border: '1px solid rgba(255,255,255,0.06)',
                  borderRadius: 6,
                  padding: '7px 7px',
                }}
              >
                <div style={{ fontSize: 9.5, color: '#64748b', marginBottom: 2 }}>
                  Deflection
                </div>
                <div
                  className="tabular-nums"
                  style={{
                    fontFamily: MONO_FONT,
                    fontSize: 12,
                    fontWeight: 700,
                    color: '#e2e8f0',
                  }}
                >
                  {fmtDeflection(stressReport.maxDeflectionMm)}
                  <span style={{ fontSize: 9.5, fontWeight: 500, color: '#94a3b8', marginLeft: 2 }}>
                    mm
                  </span>
                </div>
              </div>
            </div>

            {/* Structural Verdict Banner */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                padding: '7px 10px',
                borderRadius: 6,
                background: vStyle.bg,
                border: `1px solid ${vStyle.border}`,
              }}
            >
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 11,
                  fontWeight: 700,
                  color: vStyle.text,
                  letterSpacing: '0.03em',
                }}
              >
                <VerdictIcon size={14} color={vStyle.accent} />
                <span>{vStyle.label}</span>
              </span>
              <span
                className="tabular-nums"
                style={{
                  fontFamily: MONO_FONT,
                  fontSize: 10,
                  color: '#cbd5e1',
                }}
              >
                {stressReport.verdict === 'safe'
                  ? 'SF ≥ 2.0 target'
                  : stressReport.verdict === 'caution'
                    ? '1.2 ≤ SF < 2.0'
                    : `Exceeds σy (${yieldMPa} MPa)`}
              </span>
            </div>

            {/* FEA Rainbow Gradient Legend Bar */}
            <div
              style={{
                background: '#0d1017',
                border: '1px solid rgba(255,255,255,0.06)',
                borderRadius: 7,
                padding: '8px 9px',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  fontSize: 10,
                  color: '#94a3b8',
                }}
              >
                <span>Von Mises Stress Scale</span>
                <span
                  className="tabular-nums"
                  style={{ fontFamily: MONO_FONT, color: '#fcd34d', fontWeight: 600 }}
                >
                  Yield {yieldMPa.toFixed(0)} MPa
                </span>
              </div>

              <div style={{ position: 'relative', height: 12, display: 'flex', alignItems: 'center' }}>
                <div
                  style={{
                    width: '100%',
                    height: 8,
                    borderRadius: 99,
                    background: FEA_GRADIENT_CSS,
                    border: '1px solid rgba(255,255,255,0.12)',
                  }}
                />
                {yieldWithinScale && (
                  <div
                    title={`Material Yield Limit: ${yieldMPa} MPa`}
                    style={{
                      position: 'absolute',
                      left: `${yieldMarkerPct}%`,
                      top: 0,
                      bottom: 0,
                      width: 2,
                      transform: 'translateX(-1px)',
                      background: '#ffffff',
                      boxShadow: '0 0 4px rgba(0,0,0,0.9)',
                      borderRadius: 1,
                    }}
                  />
                )}
              </div>

              <div
                className="tabular-nums"
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  fontFamily: MONO_FONT,
                  fontSize: 9.5,
                  color: '#94a3b8',
                }}
              >
                <span>0 MPa</span>
                <span>{fmtStress(maxScaleMPa * 0.5)} MPa</span>
                <span>{fmtStress(maxScaleMPa)} MPa</span>
              </div>
            </div>

            {/* Per-part breakdown when multiple parts are present */}
            {stressReport.partSummaries.length > 1 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <div
                  style={{
                    fontSize: 10,
                    fontWeight: 600,
                    color: '#64748b',
                    textTransform: 'uppercase',
                    letterSpacing: '0.05em',
                  }}
                >
                  Per-Part Peak Stress
                </div>
                {stressReport.partSummaries.map((ps) => {
                  const pStyle = verdictStyle(ps.verdict);
                  return (
                    <div
                      key={ps.partName}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '5px 8px',
                        borderRadius: 5,
                        background: '#0d1017',
                        border: '1px solid rgba(255,255,255,0.06)',
                        fontSize: 10.5,
                      }}
                    >
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 5,
                          fontFamily: MONO_FONT,
                          color: '#e2e8f0',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        <CheckCircle2 size={11} color={pStyle.accent} style={{ flexShrink: 0 }} />
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {ps.partName}
                        </span>
                      </span>
                      <span
                        className="tabular-nums"
                        style={{
                          fontFamily: MONO_FONT,
                          color: pStyle.text,
                          fontWeight: 600,
                          flexShrink: 0,
                        }}
                      >
                        {fmtStress(ps.peakStressMPa)} MPa · {fmtSafetyFactor(ps.minSafetyFactor)}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>

      {/* SECTION 3: 3D Wall-Thickness Analyzer */}
      <div
        style={{
          background: '#131722',
          border: showWallThickness
            ? '1px solid rgba(16,185,129,0.44)'
            : '1px solid rgba(255,255,255,0.08)',
          borderRadius: 9,
          padding: '11px 12px',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          transition: 'border-color 160ms ease',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 11,
              fontWeight: 600,
              color: '#cbd5e1',
              textTransform: 'uppercase',
              letterSpacing: '0.05em',
            }}
          >
            <Layers size={13} color="#22d3ee" />
            3D Wall-Thickness Analyzer
          </span>
          {wallBadge ? (
            <span
              style={{
                padding: '2px 7px',
                borderRadius: 4,
                background: wallBadge.bg,
                border: `1px solid ${wallBadge.border}`,
                color: wallBadge.text,
                fontFamily: MONO_FONT,
                fontSize: 9.5,
                fontWeight: 700,
                letterSpacing: '0.04em',
              }}
            >
              {wallBadge.label}
            </span>
          ) : (
            <span
              className="tabular-nums"
              style={{
                fontFamily: MONO_FONT,
                fontSize: 10,
                color: '#94a3b8',
                padding: '2px 6px',
                borderRadius: 4,
                background: '#0d1017',
                border: '1px solid rgba(255,255,255,0.07)',
              }}
            >
              Min ≥ {minSafeWallMm.toFixed(1)}mm
            </span>
          )}
        </div>

        {/* Prominent Wall-Thickness Heatmap Toggle Button */}
        <button
          type="button"
          onClick={() => onToggleWallThickness?.(!showWallThickness)}
          aria-pressed={showWallThickness}
          disabled={!onToggleWallThickness}
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            width: '100%',
            height: 36,
            padding: '0 12px',
            borderRadius: 7,
            border: showWallThickness
              ? '1px solid rgba(16,185,129,0.65)'
              : '1px solid rgba(34,211,238,0.34)',
            background: showWallThickness
              ? 'linear-gradient(90deg, rgba(6,182,212,0.28) 0%, rgba(16,185,129,0.28) 100%)'
              : 'linear-gradient(180deg, rgba(6,182,212,0.14) 0%, rgba(16,185,129,0.06) 100%)',
            boxShadow: showWallThickness
              ? '0 0 16px rgba(16,185,129,0.28), inset 0 0 10px rgba(34,211,238,0.14)'
              : 'none',
            color: showWallThickness ? '#d1fae5' : '#a5f3fc',
            fontSize: 12,
            fontWeight: 600,
            cursor: onToggleWallThickness ? 'pointer' : 'default',
            transition: 'all 160ms ease',
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <Layers size={14} color={showWallThickness ? '#34d399' : '#22d3ee'} />
            <span>Show Wall-Thickness Heatmap</span>
          </span>
          <span
            style={{
              fontFamily: MONO_FONT,
              fontSize: 9.5,
              fontWeight: 700,
              letterSpacing: '0.05em',
              padding: '2px 6px',
              borderRadius: 99,
              background: showWallThickness
                ? 'rgba(16,185,129,0.28)'
                : 'rgba(255,255,255,0.08)',
              color: showWallThickness ? '#6ee7b7' : '#94a3b8',
            }}
          >
            {showWallThickness ? 'ON' : 'OFF'}
          </span>
        </button>

        {/* Compact Threshold Selector Pills */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              fontSize: 10,
            }}
          >
            <span
              style={{
                fontWeight: 600,
                color: '#64748b',
                textTransform: 'uppercase',
                letterSpacing: '0.05em',
              }}
            >
              Min Safe Wall Threshold
            </span>
            {wallThicknessReport && (
              <span
                className="tabular-nums"
                style={{ fontFamily: MONO_FONT, fontSize: 9.5, color: '#64748b' }}
              >
                {wallThicknessReport.solveMs.toFixed(0)}ms
              </span>
            )}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 5 }}>
            {WALL_THRESHOLD_PILLS.map((mm) => {
              const active = Math.abs(minSafeWallMm - mm) < 0.05;
              return (
                <button
                  key={mm}
                  type="button"
                  aria-pressed={active}
                  disabled={!onChangeMinSafeWallMm}
                  onClick={() => onChangeMinSafeWallMm?.(mm)}
                  style={{
                    height: 25,
                    borderRadius: 5,
                    border: active
                      ? '1px solid rgba(34,211,238,0.58)'
                      : '1px solid rgba(255,255,255,0.08)',
                    background: active ? 'rgba(6,182,212,0.18)' : '#0d1017',
                    color: active ? '#67e8f9' : '#94a3b8',
                    fontFamily: MONO_FONT,
                    fontSize: 10.5,
                    fontWeight: 700,
                    cursor: onChangeMinSafeWallMm ? 'pointer' : 'default',
                  }}
                >
                  {mm.toFixed(1)}mm
                </button>
              );
            })}
          </div>
        </div>

        {/* Wall-Thickness KPI Grid & 4-Stop Legend */}
        {wallThicknessReport && wallBadge && (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
              <div
                style={{
                  background: '#0d1017',
                  border: `1px solid ${wallBadge.border}`,
                  borderRadius: 6,
                  padding: '7px 7px',
                }}
              >
                <div style={{ fontSize: 9.5, color: '#64748b', marginBottom: 2 }}>
                  Min Wall
                </div>
                <div
                  className="tabular-nums"
                  style={{
                    fontFamily: MONO_FONT,
                    fontSize: 12,
                    fontWeight: 700,
                    color: wallBadge.text,
                  }}
                >
                  {fmtThickness(wallThicknessReport.minThicknessMm)}
                  <span style={{ fontSize: 9.5, fontWeight: 500, color: '#94a3b8', marginLeft: 2 }}>
                    mm
                  </span>
                </div>
              </div>

              <div
                style={{
                  background: '#0d1017',
                  border: '1px solid rgba(255,255,255,0.06)',
                  borderRadius: 6,
                  padding: '7px 7px',
                }}
              >
                <div style={{ fontSize: 9.5, color: '#64748b', marginBottom: 2 }}>
                  Median
                </div>
                <div
                  className="tabular-nums"
                  style={{
                    fontFamily: MONO_FONT,
                    fontSize: 12,
                    fontWeight: 700,
                    color: '#e2e8f0',
                  }}
                >
                  {fmtThickness(wallThicknessReport.medianThicknessMm)}
                  <span style={{ fontSize: 9.5, fontWeight: 500, color: '#94a3b8', marginLeft: 2 }}>
                    mm
                  </span>
                </div>
              </div>

              <div
                style={{
                  background: '#0d1017',
                  border: '1px solid rgba(255,255,255,0.06)',
                  borderRadius: 6,
                  padding: '7px 7px',
                }}
              >
                <div style={{ fontSize: 9.5, color: '#64748b', marginBottom: 2 }}>
                  Thin Area
                </div>
                <div
                  className="tabular-nums"
                  style={{
                    fontFamily: MONO_FONT,
                    fontSize: 12,
                    fontWeight: 700,
                    color:
                      wallThicknessReport.thinAreaPercent > 0 ? wallBadge.text : '#6ee7b7',
                  }}
                >
                  {wallThicknessReport.thinAreaPercent.toFixed(1)}
                  <span style={{ fontSize: 9.5, fontWeight: 500, color: '#94a3b8', marginLeft: 1 }}>
                    %
                  </span>
                </div>
              </div>
            </div>

            {/* 4-Stop Wall Thickness Color Legend */}
            <div
              style={{
                background: '#0d1017',
                border: '1px solid rgba(255,255,255,0.06)',
                borderRadius: 7,
                padding: '8px 9px',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  fontSize: 10,
                  color: '#94a3b8',
                }}
              >
                <span>Wall-Thickness Scale</span>
                <span
                  className="tabular-nums"
                  style={{ fontFamily: MONO_FONT, color: '#67e8f9', fontWeight: 600 }}
                >
                  Safe ≥ {wallThicknessReport.minSafeWallMm.toFixed(1)}mm
                </span>
              </div>

              <div
                style={{
                  width: '100%',
                  height: 8,
                  borderRadius: 99,
                  background: WALL_GRADIENT_CSS,
                  border: '1px solid rgba(255,255,255,0.12)',
                }}
              />

              <div
                className="tabular-nums"
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  fontFamily: MONO_FONT,
                  fontSize: 9.5,
                }}
              >
                <span style={{ color: '#fca5a5' }}>
                  &lt;{(wallThicknessReport.minSafeWallMm * 0.67).toFixed(1)}mm
                </span>
                <span style={{ color: '#fcd34d' }}>
                  {wallThicknessReport.minSafeWallMm.toFixed(1)}mm
                </span>
                <span style={{ color: '#6ee7b7' }}>
                  {(wallThicknessReport.minSafeWallMm * 1.5).toFixed(1)}mm
                </span>
                <span style={{ color: '#93c5fd' }}>
                  &gt;{(wallThicknessReport.minSafeWallMm * 2.0).toFixed(1)}mm
                </span>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
