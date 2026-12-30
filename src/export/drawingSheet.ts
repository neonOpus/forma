import type { DfmReport } from '../analysis/dfm';
import { resolveMaterialSpec } from '../analysis/materials';
import type { TessellatedPart } from '../kernel/types';
import {
  classifyProjectedEdgesHlr,
  slicePartsForSectionView,
  type HlrProjectionResult,
  type SectionSliceResult,
} from './hlr';

export type DrawingTheme = 'technical' | 'blueprint';

export interface DrawingSheetOptions {
  title?: string;
  dfmReport?: DfmReport | null;
  theme?: DrawingTheme;
  dateStr?: string;
  documentNumber?: string;
  /** Render ISO 128 thin dashed hidden edges via HLR (default: true) */
  showHiddenLines?: boolean;
  /** Replace Isometric quadrant with hatched Section A-A + cutting plane line on Top View (default: false) */
  showSectionView?: boolean;
  /** Cutting plane normal axis when showSectionView is true (default: 'Y' for Front Section A-A) */
  sectionAxis?: 'X' | 'Y';
}

export interface DrawingSheetResult {
  filename: string;
  svg: string;
  data: Uint8Array;
  scaleLabel: string;
  scaleFactor: number;
  hlrStats?: {
    visibleEdges: number;
    hiddenEdges: number;
    hlrMs: number;
  };
  sectionStats?: {
    axis: 'X' | 'Y';
    cutCoord: number;
    hatchLines: number;
    cutSegments: number;
  };
}

const TEXT_ENCODER = new TextEncoder();

// Physical A4 Landscape sheet dimensions (mm)
const SHEET_W = 297;
const SHEET_H = 210;
const OUTER_MARGIN = 8;
const INNER_MARGIN = 11;

const INNER_LEFT = INNER_MARGIN;
const INNER_TOP = INNER_MARGIN;
const INNER_RIGHT = SHEET_W - INNER_MARGIN; // 286
const INNER_BOTTOM = SHEET_H - INNER_MARGIN; // 199
const INNER_W = INNER_RIGHT - INNER_LEFT; // 275
const INNER_H = INNER_BOTTOM - INNER_TOP; // 188

// Engineering Title Block geometry (bottom-right, flush with inner frame)
const TITLE_W = 114;
const TITLE_H = 38;
const TITLE_LEFT = INNER_RIGHT - TITLE_W; // 172
const TITLE_TOP = INNER_BOTTOM - TITLE_H; // 161

// Bottom-left Engineering Notes strip (flush with inner frame, left of title block)
const NOTES_H = 20;
const NOTES_TOP = INNER_BOTTOM - NOTES_H; // 179

// BOM table constants (stacked neatly directly above Title Block when parts.length > 1)
const BOM_MAX_VISIBLE_ROWS = 16;
const BOM_COMPACT_THRESHOLD = 6;
const BOM_BANNER_H = 4.2;
const BOM_COL_HEADER_H = 3.8;
const BOM_ROW_H = 3.6;
const BOM_MAX_HEIGHT_MM = 52.0;

// Quadrant horizontal column bounds inside inner frame
const LEFT_COL_LEFT = INNER_LEFT + 3; // 14
const LEFT_COL_RIGHT = 158; // width = 144
const RIGHT_COL_LEFT = 164;
const RIGHT_COL_RIGHT = INNER_RIGHT - 3; // 283, width = 119

// Padding inside orthographic view cells to guarantee clean room for labels & dimension lines
const TOP_PAD_TOP = 14;
const TOP_PAD_BOTTOM = 4;
const FRONT_PAD_TOP = 6.5;
const FRONT_PAD_BOTTOM = 11.5;
const LEFT_COL_PAD_LEFT = 14;
const LEFT_COL_PAD_RIGHT = 6;
const RIGHT_COL_PAD_LEFT = 6;
const RIGHT_COL_PAD_RIGHT = 14;

const ROW_GAP = 4;
const MIN_TOP_ROW_H = 48;
const MIN_BOTTOM_ROW_H = 36;

// Isometric projection constants (azimuth 45 deg, elevation arctan(1 / sqrt(2)) = 35.26438968 deg)
const ISO_COS_AZ = Math.SQRT1_2; // cos(45°)
const ISO_INV_SQRT6 = 1 / Math.sqrt(6); // sin(45°) * sin(35.264°)
const ISO_COS_EL = Math.sqrt(2 / 3); // cos(35.264°)

interface StandardScale {
  label: string;
  factor: number;
}

const STANDARD_SCALES: readonly StandardScale[] = [
  { label: '5:1', factor: 5 },
  { label: '2:1', factor: 2 },
  { label: '1:1', factor: 1 },
  { label: '1:2', factor: 0.5 },
  { label: '1:5', factor: 0.2 },
  { label: '1:10', factor: 0.1 },
  { label: '1:20', factor: 0.05 },
];

const FALLBACK_SCALES: readonly StandardScale[] = [
  { label: '1:50', factor: 0.02 },
  { label: '1:100', factor: 0.01 },
  { label: '1:200', factor: 0.005 },
  { label: '1:500', factor: 0.002 },
];

interface ThemePalette {
  paperBg: string;
  outerBorder: string;
  innerBorder: string;
  zoneText: string;
  zoneTick: string;
  quadrantRule: string;
  geometryStroke: string;
  geometryWidth: number;
  hatchStroke: string;
  cuttingPlane: string;
  dimLine: string;
  dimText: string;
  dimPillBg: string;
  viewTitle: string;
  viewSubtitle: string;
  blockBorder: string;
  blockRule: string;
  blockHeaderBg: string;
  blockLabel: string;
  blockValue: string;
  blockAccent: string;
  notesBorder: string;
  notesText: string;
  hasGrid: boolean;
  gridMinor: string;
  gridMajor: string;
  axisX: string;
  axisY: string;
  axisZ: string;
}

const THEME_PALETTES: Record<DrawingTheme, ThemePalette> = {
  technical: {
    paperBg: '#ffffff',
    outerBorder: '#0f172a',
    innerBorder: '#0f172a',
    zoneText: '#475569',
    zoneTick: '#64748b',
    quadrantRule: '#e2e8f0',
    geometryStroke: '#0f172a',
    geometryWidth: 0.34,
    hatchStroke: '#334155',
    cuttingPlane: '#1e40af',
    dimLine: '#334155',
    dimText: '#0f172a',
    dimPillBg: '#ffffff',
    viewTitle: '#0f172a',
    viewSubtitle: '#64748b',
    blockBorder: '#0f172a',
    blockRule: '#334155',
    blockHeaderBg: '#f1f5f9',
    blockLabel: '#475569',
    blockValue: '#0f172a',
    blockAccent: '#1e40af',
    notesBorder: '#cbd5e1',
    notesText: '#475569',
    hasGrid: false,
    gridMinor: 'none',
    gridMajor: 'none',
    axisX: '#dc2626',
    axisY: '#16a34a',
    axisZ: '#2563eb',
  },
  blueprint: {
    paperBg: '#0b1c36',
    outerBorder: '#7dd3fc',
    innerBorder: '#bae6fd',
    zoneText: '#7dd3fc',
    zoneTick: '#38bdf8',
    quadrantRule: '#1e3a5f',
    geometryStroke: '#e0f2fe',
    geometryWidth: 0.36,
    hatchStroke: '#7dd3fc',
    cuttingPlane: '#fbbf24',
    dimLine: '#fbbf24',
    dimText: '#fbbf24',
    dimPillBg: '#0b1c36',
    viewTitle: '#e0f2fe',
    viewSubtitle: '#7dd3fc',
    blockBorder: '#bae6fd',
    blockRule: '#38bdf8',
    blockHeaderBg: '#10284a',
    blockLabel: '#7dd3fc',
    blockValue: '#f0f9ff',
    blockAccent: '#fbbf24',
    notesBorder: '#1e3a5f',
    notesText: '#93c5fd',
    hasGrid: true,
    gridMinor: '#122b4f',
    gridMajor: '#1b3e70',
    axisX: '#f87171',
    axisY: '#4ade80',
    axisZ: '#38bdf8',
  },
};

const FONT_SANS = 'Inter, -apple-system, BlinkMacSystemFont, Segoe UI, Helvetica, Arial, sans-serif';
const FONT_MONO = 'JetBrains Mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

interface AssemblyBounds3D {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  width: number;
  depth: number;
  height: number;
  valid: boolean;
}

function fmt(n: number, decimals = 3): string {
  if (!Number.isFinite(n)) return '0';
  const fixed = n.toFixed(decimals);
  const trimmed = fixed.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
  return trimmed === '-0' || trimmed === '' ? '0' : trimmed;
}

function fmtDim(n: number): string {
  if (!Number.isFinite(n) || Math.abs(n) < 1e-6) return '0';
  const fixed = n.toFixed(2);
  const trimmed = fixed.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
  return trimmed === '-0' || trimmed === '' ? '0' : trimmed;
}

function fmtMetric(n: number, decimals = 1): string {
  if (!Number.isFinite(n) || Math.abs(n) < 1e-6) return (0).toFixed(decimals);
  return n.toFixed(decimals);
}

function fmtMass(grams: number): string {
  if (!Number.isFinite(grams) || grams <= 0) return '0.0 g';
  if (grams < 10) return `${grams.toFixed(2)} g`;
  return `${grams.toFixed(1)} g`;
}

function escapeXml(value: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
  return cleaned
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function truncateText(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxChars - 1))}…`;
}

function normalizeDrawingFilename(title: string): string {
  const safe = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const base = safe || 'forma-drawing';
  return `${base}-drawing.svg`;
}

function computeAssemblyBounds(
  parts: TessellatedPart[],
  topHlr: HlrProjectionResult,
  frontHlr: HlrProjectionResult,
  rightHlr: HlrProjectionResult
): AssemblyBounds3D {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (const part of parts) {
    if (!part?.bbox) continue;
    const { min, max } = part.bbox;
    if (
      min &&
      max &&
      Number.isFinite(min[0]) &&
      Number.isFinite(min[1]) &&
      Number.isFinite(min[2]) &&
      Number.isFinite(max[0]) &&
      Number.isFinite(max[1]) &&
      Number.isFinite(max[2])
    ) {
      if (min[0] < minX) minX = min[0];
      if (min[1] < minY) minY = min[1];
      if (min[2] < minZ) minZ = min[2];
      if (max[0] > maxX) maxX = max[0];
      if (max[1] > maxY) maxY = max[1];
      if (max[2] > maxZ) maxZ = max[2];
    }
  }

  // Fallback to projected edge extents if any axis was missing from part.bbox
  if (!Number.isFinite(minX) || !Number.isFinite(maxX)) {
    if (topHlr.stats.totalSegments > 0) {
      minX = topHlr.minX;
      maxX = topHlr.maxX;
      minY = topHlr.minY;
      maxY = topHlr.maxY;
    }
    if (frontHlr.stats.totalSegments > 0) {
      minZ = frontHlr.minY;
      maxZ = frontHlr.maxY;
      if (!Number.isFinite(minX)) {
        minX = frontHlr.minX;
        maxX = frontHlr.maxX;
      }
    }
    if (rightHlr.stats.totalSegments > 0 && !Number.isFinite(minY)) {
      minY = rightHlr.minX;
      maxY = rightHlr.maxX;
    }
  }

  const valid =
    Number.isFinite(minX) &&
    Number.isFinite(minY) &&
    Number.isFinite(minZ) &&
    Number.isFinite(maxX) &&
    Number.isFinite(maxY) &&
    Number.isFinite(maxZ) &&
    (maxX > minX || maxY > minY || maxZ > minZ);

  if (!valid) {
    return {
      minX: 0,
      minY: 0,
      minZ: 0,
      maxX: 0,
      maxY: 0,
      maxZ: 0,
      width: 0,
      depth: 0,
      height: 0,
      valid: false,
    };
  }

  return {
    minX,
    minY,
    minZ,
    maxX,
    maxY,
    maxZ,
    width: Math.max(0, maxX - minX),
    depth: Math.max(0, maxY - minY),
    height: Math.max(0, maxZ - minZ),
    valid: true,
  };
}

/**
 * True isometric axonometric projection (azimuth 45°, elevation 35.26438968°)
 * looking from front-right-top (+X, -Y, +Z) so Front (-Y), Right (+X), and Top (+Z)
 * faces match the third-angle orthographic views.
 */
function projectIsoPoint(x: number, y: number, z: number): [number, number] {
  const u = (x + y) * ISO_COS_AZ;
  const v = (-x + y) * ISO_INV_SQRT6 + z * ISO_COS_EL;
  return [u, v];
}

interface BomLayout {
  visibleRows: number;
  hasOverflow: boolean;
  bannerH: number;
  colHeaderH: number;
  rowH: number;
  totalHeight: number;
  compact: boolean;
}

function computeBomLayout(partCount: number): BomLayout {
  if (partCount <= 1) {
    return {
      visibleRows: 0,
      hasOverflow: false,
      bannerH: 0,
      colHeaderH: 0,
      rowH: 0,
      totalHeight: 0,
      compact: false,
    };
  }
  const visibleRows = Math.min(partCount, BOM_MAX_VISIBLE_ROWS);
  const hasOverflow = partCount > BOM_MAX_VISIBLE_ROWS;
  const rowCount = visibleRows + (hasOverflow ? 1 : 0);

  if (partCount <= BOM_COMPACT_THRESHOLD) {
    return {
      visibleRows,
      hasOverflow,
      bannerH: BOM_BANNER_H,
      colHeaderH: BOM_COL_HEADER_H,
      rowH: BOM_ROW_H,
      totalHeight: BOM_BANNER_H + BOM_COL_HEADER_H + rowCount * BOM_ROW_H,
      compact: false,
    };
  }

  // Dynamic compact row height above 6 rows so up to 16 parts fit cleanly above Title Block
  // without ever crowding the Top / Right orthographic view bands.
  const bannerH = 3.6;
  const colHeaderH = 3.2;
  const maxBodyH = Math.max(12, BOM_MAX_HEIGHT_MM - bannerH - colHeaderH);
  const rowH = Math.min(3.2, Math.max(2.35, maxBodyH / rowCount));
  return {
    visibleRows,
    hasOverflow,
    bannerH,
    colHeaderH,
    rowH,
    totalHeight: bannerH + colHeaderH + rowCount * rowH,
    compact: true,
  };
}

function selectEngineeringScale(
  widthMm: number,
  depthMm: number,
  heightMm: number,
  maxLeftW: number,
  maxRightW: number,
  totalRowSpaceH: number
): StandardScale {
  if (widthMm <= 0 && depthMm <= 0 && heightMm <= 0) {
    return { label: '1:1', factor: 1 };
  }

  const fits = (s: number): boolean => {
    const wScaled = widthMm * s;
    const dScaled = depthMm * s;
    const hScaled = heightMm * s;
    if (wScaled > maxLeftW + 1e-6) return false;
    if (dScaled > maxRightW + 1e-6) return false;
    const needTopH = Math.max(MIN_TOP_ROW_H, dScaled + TOP_PAD_TOP + TOP_PAD_BOTTOM);
    const needBotH = Math.max(MIN_BOTTOM_ROW_H, hScaled + FRONT_PAD_TOP + FRONT_PAD_BOTTOM);
    return needTopH + needBotH <= totalRowSpaceH + 1e-6;
  };

  for (const candidate of STANDARD_SCALES) {
    if (fits(candidate.factor)) {
      return candidate;
    }
  }
  for (const candidate of FALLBACK_SCALES) {
    if (fits(candidate.factor)) {
      return candidate;
    }
  }

  // Extreme macro geometry fallback: compute exact largest fit ratio
  const maxVertGeom = Math.max(
    10,
    totalRowSpaceH - (TOP_PAD_TOP + TOP_PAD_BOTTOM + FRONT_PAD_TOP + FRONT_PAD_BOTTOM)
  );
  const candidates: number[] = [];
  if (widthMm > 0) candidates.push(maxLeftW / widthMm);
  if (depthMm > 0) candidates.push(maxRightW / depthMm);
  if (depthMm + heightMm > 0) candidates.push(maxVertGeom / (depthMm + heightMm));
  const rawScale = candidates.length > 0 ? Math.min(...candidates) : 1;
  const denom = Math.max(1, Math.ceil(1 / Math.max(rawScale, 1e-5)));
  return { label: `1:${denom}`, factor: 1 / denom };
}

/**
 * Draw a horizontal CAD dimension callout with extension lines, sharp 3:1 filled arrowheads,
 * and centered tabular-nums millimeter label.
 */
function renderHorizontalDimension(
  x1: number,
  x2: number,
  anchorY: number,
  side: 'above' | 'below',
  valueMm: number,
  palette: ThemePalette
): string {
  const left = Math.min(x1, x2);
  const right = Math.max(x1, x2);
  const span = right - left;
  if (valueMm <= 1e-4 || span <= 0.1) return '';

  const dir = side === 'above' ? -1 : 1;
  const gap = 1.2;
  const offset = 5.4;
  const overshoot = 1.5;
  const arrowLen = 2.2;
  const arrowHalfW = 0.6;

  const dimY = anchorY + dir * offset;
  const extStartY = anchorY + dir * gap;
  const extEndY = dimY + dir * overshoot;

  const label = `${fmtDim(valueMm)} mm`;
  const fontSize = 2.35;
  const estTextW = label.length * fontSize * 0.64;
  const textPad = 1.4;
  const midX = (left + right) * 0.5;
  const fitsInside = span >= estTextW + arrowLen * 2 + textPad * 2 + 1.5;

  const out: string[] = [];
  // Extension lines
  out.push(
    `    <line x1="${fmt(left)}" y1="${fmt(extStartY)}" x2="${fmt(left)}" y2="${fmt(extEndY)}" stroke="${palette.dimLine}" stroke-width="0.18"/>`,
    `    <line x1="${fmt(right)}" y1="${fmt(extStartY)}" x2="${fmt(right)}" y2="${fmt(extEndY)}" stroke="${palette.dimLine}" stroke-width="0.18"/>`
  );

  if (fitsInside) {
    // Split dimension line around centered label
    const gapLeft = midX - estTextW * 0.5 - textPad;
    const gapRight = midX + estTextW * 0.5 + textPad;
    out.push(
      `    <line x1="${fmt(left + arrowLen * 0.6)}" y1="${fmt(dimY)}" x2="${fmt(gapLeft)}" y2="${fmt(dimY)}" stroke="${palette.dimLine}" stroke-width="0.2"/>`,
      `    <line x1="${fmt(gapRight)}" y1="${fmt(dimY)}" x2="${fmt(right - arrowLen * 0.6)}" y2="${fmt(dimY)}" stroke="${palette.dimLine}" stroke-width="0.2"/>`,
      // Left arrowhead pointing left to `left`
      `    <polygon points="${fmt(left)},${fmt(dimY)} ${fmt(left + arrowLen)},${fmt(dimY - arrowHalfW)} ${fmt(left + arrowLen)},${fmt(dimY + arrowHalfW)}" fill="${palette.dimLine}"/>`,
      // Right arrowhead pointing right to `right`
      `    <polygon points="${fmt(right)},${fmt(dimY)} ${fmt(right - arrowLen)},${fmt(dimY - arrowHalfW)} ${fmt(right - arrowLen)},${fmt(dimY + arrowHalfW)}" fill="${palette.dimLine}"/>`,
      `    <text x="${fmt(midX)}" y="${fmt(dimY + fontSize * 0.34)}" text-anchor="middle" fill="${palette.dimText}" font-family="${FONT_MONO}" font-size="${fmt(fontSize, 2)}" font-weight="600">${escapeXml(label)}</text>`
    );
  } else {
    // Narrow feature: external inward-pointing arrows and cleanly offset text
    const tail = 3.2;
    const textY = side === 'above' ? dimY - 1.4 : dimY + fontSize + 1.0;
    out.push(
      `    <line x1="${fmt(left - tail)}" y1="${fmt(dimY)}" x2="${fmt(right + tail)}" y2="${fmt(dimY)}" stroke="${palette.dimLine}" stroke-width="0.2"/>`,
      `    <polygon points="${fmt(left)},${fmt(dimY)} ${fmt(left - arrowLen)},${fmt(dimY - arrowHalfW)} ${fmt(left - arrowLen)},${fmt(dimY + arrowHalfW)}" fill="${palette.dimLine}"/>`,
      `    <polygon points="${fmt(right)},${fmt(dimY)} ${fmt(right + arrowLen)},${fmt(dimY - arrowHalfW)} ${fmt(right + arrowLen)},${fmt(dimY + arrowHalfW)}" fill="${palette.dimLine}"/>`,
      `    <text x="${fmt(midX)}" y="${fmt(textY)}" text-anchor="middle" fill="${palette.dimText}" font-family="${FONT_MONO}" font-size="${fmt(fontSize, 2)}" font-weight="600">${escapeXml(label)}</text>`
    );
  }

  return out.join('\n');
}

/**
 * Draw a vertical CAD dimension callout with extension lines, sharp 3:1 filled arrowheads,
 * and centered rotated tabular-nums millimeter label.
 */
function renderVerticalDimension(
  y1: number,
  y2: number,
  anchorX: number,
  side: 'left' | 'right',
  valueMm: number,
  palette: ThemePalette
): string {
  const top = Math.min(y1, y2);
  const bottom = Math.max(y1, y2);
  const span = bottom - top;
  if (valueMm <= 1e-4 || span <= 0.1) return '';

  const dir = side === 'left' ? -1 : 1;
  const gap = 1.2;
  const offset = 5.6;
  const overshoot = 1.5;
  const arrowLen = 2.2;
  const arrowHalfW = 0.6;

  const dimX = anchorX + dir * offset;
  const extStartX = anchorX + dir * gap;
  const extEndX = dimX + dir * overshoot;

  const label = `${fmtDim(valueMm)} mm`;
  const fontSize = 2.35;
  const estTextW = label.length * fontSize * 0.64;
  const textPad = 1.4;
  const midY = (top + bottom) * 0.5;
  const fitsInside = span >= estTextW + arrowLen * 2 + textPad * 2 + 1.5;

  const out: string[] = [];
  // Extension lines
  out.push(
    `    <line x1="${fmt(extStartX)}" y1="${fmt(top)}" x2="${fmt(extEndX)}" y2="${fmt(top)}" stroke="${palette.dimLine}" stroke-width="0.18"/>`,
    `    <line x1="${fmt(extStartX)}" y1="${fmt(bottom)}" x2="${fmt(extEndX)}" y2="${fmt(bottom)}" stroke="${palette.dimLine}" stroke-width="0.18"/>`
  );

  if (fitsInside) {
    const gapTop = midY - estTextW * 0.5 - textPad;
    const gapBottom = midY + estTextW * 0.5 + textPad;
    out.push(
      `    <line x1="${fmt(dimX)}" y1="${fmt(top + arrowLen * 0.6)}" x2="${fmt(dimX)}" y2="${fmt(gapTop)}" stroke="${palette.dimLine}" stroke-width="0.2"/>`,
      `    <line x1="${fmt(dimX)}" y1="${fmt(gapBottom)}" x2="${fmt(dimX)}" y2="${fmt(bottom - arrowLen * 0.6)}" stroke="${palette.dimLine}" stroke-width="0.2"/>`,
      // Top arrowhead pointing up
      `    <polygon points="${fmt(dimX)},${fmt(top)} ${fmt(dimX - arrowHalfW)},${fmt(top + arrowLen)} ${fmt(dimX + arrowHalfW)},${fmt(top + arrowLen)}" fill="${palette.dimLine}"/>`,
      // Bottom arrowhead pointing down
      `    <polygon points="${fmt(dimX)},${fmt(bottom)} ${fmt(dimX - arrowHalfW)},${fmt(bottom - arrowLen)} ${fmt(dimX + arrowHalfW)},${fmt(bottom - arrowLen)}" fill="${palette.dimLine}"/>`,
      `    <text x="${fmt(dimX)}" y="${fmt(midY)}" text-anchor="middle" dominant-baseline="central" fill="${palette.dimText}" font-family="${FONT_MONO}" font-size="${fmt(fontSize, 2)}" font-weight="600" transform="rotate(-90 ${fmt(dimX)} ${fmt(midY)})">${escapeXml(label)}</text>`
    );
  } else {
    const tail = 3.2;
    const textX = side === 'left' ? dimX - 2.3 : dimX + 2.3;
    out.push(
      `    <line x1="${fmt(dimX)}" y1="${fmt(top - tail)}" x2="${fmt(dimX)}" y2="${fmt(bottom + tail)}" stroke="${palette.dimLine}" stroke-width="0.2"/>`,
      `    <polygon points="${fmt(dimX)},${fmt(top)} ${fmt(dimX - arrowHalfW)},${fmt(top - arrowLen)} ${fmt(dimX + arrowHalfW)},${fmt(top - arrowLen)}" fill="${palette.dimLine}"/>`,
      `    <polygon points="${fmt(dimX)},${fmt(bottom)} ${fmt(dimX - arrowHalfW)},${fmt(bottom + arrowLen)} ${fmt(dimX + arrowHalfW)},${fmt(bottom + arrowLen)}" fill="${palette.dimLine}"/>`,
      `    <text x="${fmt(textX)}" y="${fmt(midY)}" text-anchor="middle" dominant-baseline="central" fill="${palette.dimText}" font-family="${FONT_MONO}" font-size="${fmt(fontSize, 2)}" font-weight="600" transform="rotate(-90 ${fmt(textX)} ${fmt(midY)})">${escapeXml(label)}</text>`
    );
  }

  return out.join('\n');
}

/**
 * Render the ISO 5457 precision engineering border (8mm outer, 11mm inner)
 * with grid zone letters (A..D), numbers (1..6), divider ticks, and centering marks.
 */
function renderSheetFrame(palette: ThemePalette): string {
  const out: string[] = ['  <g id="sheet-frame">'];

  // Outer border (8mm margin)
  out.push(
    `    <rect x="${OUTER_MARGIN}" y="${OUTER_MARGIN}" width="${SHEET_W - OUTER_MARGIN * 2}" height="${SHEET_H - OUTER_MARGIN * 2}" fill="none" stroke="${palette.outerBorder}" stroke-width="0.26"/>`
  );

  // Blueprint grid inside inner frame if blueprint theme
  if (palette.hasGrid) {
    out.push(
      `    <rect x="${INNER_LEFT}" y="${INNER_TOP}" width="${INNER_W}" height="${INNER_H}" fill="url(#blueprint-grid)" stroke="none"/>`
    );
  }

  // Inner engineering border (11mm margin)
  out.push(
    `    <rect x="${INNER_LEFT}" y="${INNER_TOP}" width="${INNER_W}" height="${INNER_H}" fill="none" stroke="${palette.innerBorder}" stroke-width="0.48"/>`
  );

  // ISO horizontal zone numbers 1..6 along top & bottom margins
  const colCount = 6;
  const colW = INNER_W / colCount;
  for (let i = 0; i < colCount; i++) {
    const cx = INNER_LEFT + (i + 0.5) * colW;
    const label = String(i + 1);
    out.push(
      `    <text x="${fmt(cx)}" y="${fmt(OUTER_MARGIN + 2.25)}" text-anchor="middle" fill="${palette.zoneText}" font-family="${FONT_MONO}" font-size="2.1" font-weight="600">${label}</text>`,
      `    <text x="${fmt(cx)}" y="${fmt(INNER_BOTTOM + 2.25)}" text-anchor="middle" fill="${palette.zoneText}" font-family="${FONT_MONO}" font-size="2.1" font-weight="600">${label}</text>`
    );
    if (i > 0) {
      const tx = INNER_LEFT + i * colW;
      out.push(
        `    <line x1="${fmt(tx)}" y1="${OUTER_MARGIN}" x2="${fmt(tx)}" y2="${INNER_TOP}" stroke="${palette.zoneTick}" stroke-width="0.22"/>`,
        `    <line x1="${fmt(tx)}" y1="${INNER_BOTTOM}" x2="${fmt(tx)}" y2="${SHEET_H - OUTER_MARGIN}" stroke="${palette.zoneTick}" stroke-width="0.22"/>`
      );
    }
  }

  // ISO vertical zone letters A..D along left & right margins
  const rowLetters = ['A', 'B', 'C', 'D'];
  const rowH = INNER_H / rowLetters.length;
  for (let i = 0; i < rowLetters.length; i++) {
    const cy = INNER_TOP + (i + 0.5) * rowH;
    const letter = rowLetters[i];
    out.push(
      `    <text x="${fmt(OUTER_MARGIN + 1.5)}" y="${fmt(cy + 0.75)}" text-anchor="middle" fill="${palette.zoneText}" font-family="${FONT_MONO}" font-size="2.1" font-weight="600">${letter}</text>`,
      `    <text x="${fmt(INNER_RIGHT + 1.5)}" y="${fmt(cy + 0.75)}" text-anchor="middle" fill="${palette.zoneText}" font-family="${FONT_MONO}" font-size="2.1" font-weight="600">${letter}</text>`
    );
    if (i > 0) {
      const ty = INNER_TOP + i * rowH;
      out.push(
        `    <line x1="${OUTER_MARGIN}" y1="${fmt(ty)}" x2="${INNER_LEFT}" y2="${fmt(ty)}" stroke="${palette.zoneTick}" stroke-width="0.22"/>`,
        `    <line x1="${INNER_RIGHT}" y1="${fmt(ty)}" x2="${SHEET_W - OUTER_MARGIN}" y2="${fmt(ty)}" stroke="${palette.zoneTick}" stroke-width="0.22"/>`
      );
    }
  }

  // ISO 5457 centering fiducial marks at sheet midpoints
  const midX = SHEET_W * 0.5;
  const midY = SHEET_H * 0.5;
  out.push(
    `    <line x1="${fmt(midX)}" y1="${INNER_TOP}" x2="${fmt(midX)}" y2="${INNER_TOP + 2.4}" stroke="${palette.innerBorder}" stroke-width="0.35"/>`,
    `    <line x1="${fmt(midX)}" y1="${INNER_BOTTOM}" x2="${fmt(midX)}" y2="${INNER_BOTTOM - 2.4}" stroke="${palette.innerBorder}" stroke-width="0.35"/>`,
    `    <line x1="${INNER_LEFT}" y1="${fmt(midY)}" x2="${INNER_LEFT + 2.4}" y2="${fmt(midY)}" stroke="${palette.innerBorder}" stroke-width="0.35"/>`,
    `    <line x1="${INNER_RIGHT}" y1="${fmt(midY)}" x2="${INNER_RIGHT - 2.4}" y2="${fmt(midY)}" stroke="${palette.innerBorder}" stroke-width="0.35"/>`
  );

  out.push('  </g>');
  return out.join('\n');
}

/**
 * Render an authentic ISO 128 / ASME Y14.3 Third-Angle projection symbol:
 * concentric circles on the left, truncated cone with smaller end facing left on the right,
 * plus crisp thin dash-dot centerlines.
 */
function renderThirdAngleSymbol(x: number, y: number, palette: ThemePalette): string {
  const cx = x + 3.2;
  const cy = y;
  const outerR = 2.3;
  const innerR = 1.15;
  const coneLeft = x + 8.0;
  const coneRight = x + 14.2;

  return [
    `    <g id="third-angle-symbol" fill="none" stroke="${palette.blockValue}" stroke-width="0.24">`,
    // Centerlines (dash-dot)
    `      <line x1="${fmt(cx - outerR - 1.1)}" y1="${fmt(cy)}" x2="${fmt(coneRight + 1.1)}" y2="${fmt(cy)}" stroke="${palette.blockLabel}" stroke-width="0.14" stroke-dasharray="2.2 0.7 0.4 0.7"/>`,
    `      <line x1="${fmt(cx)}" y1="${fmt(cy - outerR - 0.9)}" x2="${fmt(cx)}" y2="${fmt(cy + outerR + 0.9)}" stroke="${palette.blockLabel}" stroke-width="0.14" stroke-dasharray="1.8 0.6 0.4 0.6"/>`,
    // End view (concentric circles on left = third-angle)
    `      <circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(outerR)}"/>`,
    `      <circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(innerR)}"/>`,
    // Truncated cone on right (smaller diameter facing the circles on left)
    `      <polygon points="${fmt(coneLeft)},${fmt(cy - innerR)} ${fmt(coneRight)},${fmt(cy - outerR)} ${fmt(coneRight)},${fmt(cy + outerR)} ${fmt(coneLeft)},${fmt(cy + innerR)}"/>`,
    '    </g>',
  ].join('\n');
}

/**
 * Render a compact 3D XYZ isometric orientation triad in the Isometric quadrant corner.
 */
function renderIsoTriad(cx: number, cy: number, palette: ThemePalette): string {
  const len = 5.4;
  // Unit projections for +X, +Y, +Z in our exact isometric basis (SVG Y flipped)
  const xEndX = cx + ISO_COS_AZ * len;
  const xEndY = cy + ISO_INV_SQRT6 * len;
  const yEndX = cx + ISO_COS_AZ * len;
  const yEndY = cy - ISO_INV_SQRT6 * len;
  const zEndX = cx;
  const zEndY = cy - ISO_COS_EL * len;

  return [
    '    <g id="iso-triad">',
    `      <line x1="${fmt(cx)}" y1="${fmt(cy)}" x2="${fmt(xEndX)}" y2="${fmt(xEndY)}" stroke="${palette.axisX}" stroke-width="0.28"/>`,
    `      <line x1="${fmt(cx)}" y1="${fmt(cy)}" x2="${fmt(yEndX)}" y2="${fmt(yEndY)}" stroke="${palette.axisY}" stroke-width="0.28"/>`,
    `      <line x1="${fmt(cx)}" y1="${fmt(cy)}" x2="${fmt(zEndX)}" y2="${fmt(zEndY)}" stroke="${palette.axisZ}" stroke-width="0.28"/>`,
    `      <circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="0.45" fill="${palette.viewSubtitle}"/>`,
    `      <text x="${fmt(xEndX + 1.0)}" y="${fmt(xEndY + 0.8)}" fill="${palette.axisX}" font-family="${FONT_MONO}" font-size="1.9" font-weight="700">X</text>`,
    `      <text x="${fmt(yEndX + 1.0)}" y="${fmt(yEndY + 0.4)}" fill="${palette.axisY}" font-family="${FONT_MONO}" font-size="1.9" font-weight="700">Y</text>`,
    `      <text x="${fmt(zEndX)}" y="${fmt(zEndY - 0.9)}" text-anchor="middle" fill="${palette.axisZ}" font-family="${FONT_MONO}" font-size="1.9" font-weight="700">Z</text>`,
    '    </g>',
  ].join('\n');
}

function renderTitleBlock(params: {
  title: string;
  documentNumber: string;
  scaleLabel: string;
  envelopeText: string;
  volumeText: string;
  surfaceAreaText: string;
  materialText: string;
  massText: string;
  dateStr: string;
  palette: ThemePalette;
}): string {
  const {
    title,
    documentNumber,
    scaleLabel,
    envelopeText,
    volumeText,
    surfaceAreaText,
    materialText,
    massText,
    dateStr,
    palette,
  } = params;

  const x0 = TITLE_LEFT; // 172
  const x1 = INNER_RIGHT; // 286
  const y0 = TITLE_TOP; // 161

  // Row y-coordinates (total 38mm: 9.5 + 8.5 + 8.0 + 8.0 + 4.0)
  const r1 = y0 + 9.5; // 170.5
  const r2 = r1 + 8.5; // 179.0
  const r3 = r2 + 8.0; // 187.0
  const r4 = r3 + 8.0; // 195.0 (footer spans r4..INNER_BOTTOM = 199.0)

  // Column splits
  const r1Col = x0 + 78; // 250 (Title | Doc No.)
  const r2Col1 = x0 + 23; // 195 (Scale)
  const r2Col2 = x0 + 53; // 225 (Units | Projection)
  const r3Col1 = x0 + 52; // 224 (Envelope)
  const r3Col2 = x0 + 83; // 255 (Volume | Surface Area)
  const r4Col1 = x0 + 50; // 222 (Material)
  const r4Col2 = x0 + 83; // 255 (Mass | Date)

  const out: string[] = ['  <g id="title-block">'];

  // Background fill so blueprint grid doesn't bleed into title block
  out.push(
    `    <rect x="${x0}" y="${y0}" width="${TITLE_W}" height="${TITLE_H}" fill="${palette.paperBg}" stroke="${palette.blockBorder}" stroke-width="0.45"/>`,
    // Subtle header highlight for Title row & footer bar
    `    <rect x="${x0}" y="${y0}" width="${TITLE_W}" height="9.5" fill="${palette.blockHeaderBg}" stroke="none"/>`,
    `    <rect x="${x0}" y="${fmt(r4)}" width="${TITLE_W}" height="4.0" fill="${palette.blockHeaderBg}" stroke="none"/>`,
    // Re-stroke crisp outer frame over tinted bands
    `    <rect x="${x0}" y="${y0}" width="${TITLE_W}" height="${TITLE_H}" fill="none" stroke="${palette.blockBorder}" stroke-width="0.45"/>`
  );

  // Horizontal row rules
  for (const ry of [r1, r2, r3, r4]) {
    out.push(
      `    <line x1="${x0}" y1="${fmt(ry)}" x2="${x1}" y2="${fmt(ry)}" stroke="${palette.blockRule}" stroke-width="0.26"/>`
    );
  }

  // Vertical column rules
  out.push(
    `    <line x1="${r1Col}" y1="${y0}" x2="${r1Col}" y2="${fmt(r1)}" stroke="${palette.blockRule}" stroke-width="0.24"/>`,
    `    <line x1="${r2Col1}" y1="${fmt(r1)}" x2="${r2Col1}" y2="${fmt(r2)}" stroke="${palette.blockRule}" stroke-width="0.24"/>`,
    `    <line x1="${r2Col2}" y1="${fmt(r1)}" x2="${r2Col2}" y2="${fmt(r2)}" stroke="${palette.blockRule}" stroke-width="0.24"/>`,
    `    <line x1="${r3Col1}" y1="${fmt(r2)}" x2="${r3Col1}" y2="${fmt(r3)}" stroke="${palette.blockRule}" stroke-width="0.24"/>`,
    `    <line x1="${r3Col2}" y1="${fmt(r2)}" x2="${r3Col2}" y2="${fmt(r3)}" stroke="${palette.blockRule}" stroke-width="0.24"/>`,
    `    <line x1="${r4Col1}" y1="${fmt(r3)}" x2="${r4Col1}" y2="${fmt(r4)}" stroke="${palette.blockRule}" stroke-width="0.24"/>`,
    `    <line x1="${r4Col2}" y1="${fmt(r3)}" x2="${r4Col2}" y2="${fmt(r4)}" stroke="${palette.blockRule}" stroke-width="0.24"/>`
  );

  const fieldLabel = (x: number, y: number, text: string) =>
    `    <text x="${fmt(x)}" y="${fmt(y)}" fill="${palette.blockLabel}" font-family="${FONT_SANS}" font-size="1.55" font-weight="700" letter-spacing="0.08em">${escapeXml(text)}</text>`;

  // Row 1: Title & Document ID
  out.push(
    fieldLabel(x0 + 2, y0 + 2.4, 'DRAWING TITLE'),
    `    <text x="${fmt(x0 + 2)}" y="${fmt(y0 + 7.2)}" fill="${palette.blockValue}" font-family="${FONT_SANS}" font-size="3.3" font-weight="700">${escapeXml(truncateText(title, 34))}</text>`,
    fieldLabel(r1Col + 2, y0 + 2.4, 'DOCUMENT NO.'),
    `    <text x="${fmt(r1Col + 2)}" y="${fmt(y0 + 7.0)}" fill="${palette.blockAccent}" font-family="${FONT_MONO}" font-size="2.55" font-weight="700">${escapeXml(truncateText(documentNumber, 16))}</text>`
  );

  // Row 2: Scale, Units, Projection + Third-Angle Symbol
  out.push(
    fieldLabel(x0 + 2, r1 + 2.3, 'SCALE'),
    `    <text x="${fmt(x0 + 2)}" y="${fmt(r1 + 6.4)}" fill="${palette.blockValue}" font-family="${FONT_MONO}" font-size="2.75" font-weight="700">${escapeXml(scaleLabel)}</text>`,
    fieldLabel(r2Col1 + 2, r1 + 2.3, 'UNITS'),
    `    <text x="${fmt(r2Col1 + 2)}" y="${fmt(r1 + 6.3)}" fill="${palette.blockValue}" font-family="${FONT_MONO}" font-size="2.2" font-weight="600">MILLIMETERS</text>`,
    fieldLabel(r2Col2 + 2, r1 + 2.3, 'PROJECTION'),
    `    <text x="${fmt(r2Col2 + 2)}" y="${fmt(r1 + 6.3)}" fill="${palette.blockValue}" font-family="${FONT_MONO}" font-size="2.1" font-weight="600">THIRD ANGLE</text>`,
    renderThirdAngleSymbol(x1 - 17.5, r1 + 4.4, palette)
  );

  // Row 3: Overall Envelope, Volume, Surface Area
  out.push(
    fieldLabel(x0 + 2, r2 + 2.2, 'OVERALL ENVELOPE (W × D × H)'),
    `    <text x="${fmt(x0 + 2)}" y="${fmt(r2 + 6.0)}" fill="${palette.blockValue}" font-family="${FONT_MONO}" font-size="2.25" font-weight="600">${escapeXml(envelopeText)}</text>`,
    fieldLabel(r3Col1 + 2, r2 + 2.2, 'VOLUME'),
    `    <text x="${fmt(r3Col1 + 2)}" y="${fmt(r2 + 6.0)}" fill="${palette.blockValue}" font-family="${FONT_MONO}" font-size="2.25" font-weight="600">${escapeXml(volumeText)}</text>`,
    fieldLabel(r3Col2 + 2, r2 + 2.2, 'SURFACE AREA'),
    `    <text x="${fmt(r3Col2 + 2)}" y="${fmt(r2 + 6.0)}" fill="${palette.blockValue}" font-family="${FONT_MONO}" font-size="2.25" font-weight="600">${escapeXml(surfaceAreaText)}</text>`
  );

  // Row 4: Material, Estimated Mass, Date
  out.push(
    fieldLabel(x0 + 2, r3 + 2.2, 'MATERIAL'),
    `    <text x="${fmt(x0 + 2)}" y="${fmt(r3 + 6.0)}" fill="${palette.blockValue}" font-family="${FONT_SANS}" font-size="2.25" font-weight="600">${escapeXml(truncateText(materialText, 26))}</text>`,
    fieldLabel(r4Col1 + 2, r3 + 2.2, 'EST. MASS'),
    `    <text x="${fmt(r4Col1 + 2)}" y="${fmt(r3 + 6.0)}" fill="${palette.blockValue}" font-family="${FONT_MONO}" font-size="2.25" font-weight="600">${escapeXml(massText)}</text>`,
    fieldLabel(r4Col2 + 2, r3 + 2.2, 'DATE'),
    `    <text x="${fmt(r4Col2 + 2)}" y="${fmt(r3 + 6.0)}" fill="${palette.blockValue}" font-family="${FONT_MONO}" font-size="2.2" font-weight="600">${escapeXml(truncateText(dateStr, 14))}</text>`
  );

  // Row 5: Footer bar
  out.push(
    `    <text x="${fmt(x0 + 2)}" y="${fmt(r4 + 2.75)}" fill="${palette.blockLabel}" font-family="${FONT_SANS}" font-size="1.75" font-weight="600">Generated locally by Forma B-Rep CAD</text>`,
    `    <text x="${fmt(x1 - 2)}" y="${fmt(r4 + 2.75)}" text-anchor="end" fill="${palette.blockLabel}" font-family="${FONT_MONO}" font-size="1.7" font-weight="600">SHEET 1 OF 1 · A4</text>`
  );

  out.push('  </g>');
  return out.join('\n');
}

/**
 * Render ISO 6433 Auto-Balloon Assembly Callouts (1, 2, 3...) on the Isometric view
 * matching exact BOM ITEM numbers, positioned cleanly outside the isometric wireframe
 * with iterative collision avoidance and strict clamping inside the iso quadrant.
 */
function renderIsoBalloons(params: {
  parts: TessellatedPart[];
  mapIsoX: (u: number) => number;
  mapIsoY: (v: number) => number;
  isoLeftX: number;
  isoTopY: number;
  isoScaledW: number;
  isoScaledH: number;
  topRowTop: number;
  topRowBottom: number;
  triadCx: number;
  triadCy: number;
  palette: ThemePalette;
}): string {
  const {
    parts,
    mapIsoX,
    mapIsoY,
    isoLeftX,
    isoTopY,
    isoScaledW,
    isoScaledH,
    topRowTop,
    topRowBottom,
    triadCx,
    triadCy,
    palette,
  } = params;

  if (parts.length <= 1) return '';

  const visibleCount = Math.min(parts.length, BOM_MAX_VISIBLE_ROWS);
  const BALLOON_R = visibleCount <= BOM_COMPACT_THRESHOLD ? 2.6 : visibleCount <= 10 ? 2.2 : 1.9;
  const ANCHOR_DOT_R = visibleCount <= BOM_COMPACT_THRESHOLD ? 0.65 : 0.55;
  const CLEARANCE_MARGIN = BALLOON_R + (visibleCount <= BOM_COMPACT_THRESHOLD ? 3.0 : 2.2);
  const MIN_BALLOON_SEP = BALLOON_R * 2 + (visibleCount <= BOM_COMPACT_THRESHOLD ? 1.5 : 0.9);
  const BALLOON_FONT = visibleCount <= BOM_COMPACT_THRESHOLD ? 2.45 : visibleCount <= 10 ? 2.05 : 1.8;

  // Strict clamping box inside the Isometric quadrant (and well inside A4 0..297 x 0..210)
  const minBx = RIGHT_COL_LEFT + BALLOON_R + 1.0;
  const maxBx = RIGHT_COL_RIGHT - BALLOON_R - 1.0;
  const minBy = topRowTop + 6.2 + BALLOON_R;
  const maxBy = topRowBottom - BALLOON_R - 1.0;

  const geomMinX = isoLeftX;
  const geomMaxX = isoLeftX + isoScaledW;
  const geomMinY = isoTopY;
  const geomMaxY = isoTopY + isoScaledH;
  const geomCx = (geomMinX + geomMaxX) * 0.5;
  const geomCy = (geomMinY + geomMaxY) * 0.5;

  const padMinX = geomMinX - CLEARANCE_MARGIN;
  const padMaxX = geomMaxX + CLEARANCE_MARGIN;
  const padMinY = geomMinY - CLEARANCE_MARGIN;
  const padMaxY = geomMaxY + CLEARANCE_MARGIN;

  const clampVal = (v: number, lo: number, hi: number): number =>
    lo <= hi ? Math.max(lo, Math.min(hi, v)) : (lo + hi) * 0.5;

  interface BalloonItem {
    itemNum: number;
    px: number;
    py: number;
    bx: number;
    by: number;
  }

  const balloons: BalloonItem[] = [];

  for (let i = 0; i < visibleCount; i++) {
    const part = parts[i];
    let px: number;
    let py: number;

    const min = part.bbox?.min;
    const max = part.bbox?.max;
    if (
      min &&
      max &&
      Number.isFinite(min[0]) &&
      Number.isFinite(min[1]) &&
      Number.isFinite(min[2]) &&
      Number.isFinite(max[0]) &&
      Number.isFinite(max[1]) &&
      Number.isFinite(max[2])
    ) {
      const cx = (min[0] + max[0]) * 0.5;
      const cy = (min[1] + max[1]) * 0.5;
      const cz = (min[2] + max[2]) * 0.5;
      const [u, v] = projectIsoPoint(cx, cy, cz);
      px = mapIsoX(u);
      py = mapIsoY(v);
    } else {
      let su = 0;
      let sv = 0;
      let count = 0;
      const edges = Array.isArray(part.edges) ? part.edges : [];
      for (const edge of edges) {
        if (!edge || !Array.isArray(edge.points)) continue;
        const pts = edge.points;
        for (let k = 0; k + 2 < pts.length; k += 3) {
          const [u, v] = projectIsoPoint(pts[k], pts[k + 1], pts[k + 2]);
          if (Number.isFinite(u) && Number.isFinite(v)) {
            su += u;
            sv += v;
            count++;
          }
        }
      }
      if (count > 0) {
        px = mapIsoX(su / count);
        py = mapIsoY(sv / count);
      } else {
        px = geomCx;
        py = geomCy;
      }
    }

    // Outward radial direction from isometric geometry center
    let dx = px - geomCx;
    let dy = py - geomCy;
    const radialLen = Math.hypot(dx, dy);
    let ux: number;
    let uy: number;

    if (radialLen > 0.4) {
      ux = dx / radialLen;
      uy = dy / radialLen;
    } else {
      // Deterministic clean fan angle when a part sits near the assembly centroid
      const angle = -Math.PI * 0.72 + i * ((Math.PI * 2) / Math.max(visibleCount, 3));
      ux = Math.cos(angle);
      uy = Math.sin(angle);
    }

    // Ray exit from (px, py) to the padded geometry bounding box perimeter
    const tx =
      ux > 1e-6
        ? (padMaxX - px) / ux
        : ux < -1e-6
          ? (padMinX - px) / ux
          : Infinity;
    const ty =
      uy > 1e-6
        ? (padMaxY - py) / uy
        : uy < -1e-6
          ? (padMinY - py) / uy
          : Infinity;
    const rawT = Math.min(tx, ty);
    const tExit = Number.isFinite(rawT)
      ? Math.max(BALLOON_R + 2.8, rawT)
      : BALLOON_R + 4.5;

    let bx = clampVal(px + ux * tExit, minBx, maxBx);
    let by = clampVal(py + uy * tExit, minBy, maxBy);

    // Keep clear of the compact XYZ iso triad in the bottom-right corner
    if (bx > triadCx - 9.5 && by > triadCy - 8.5) {
      by = clampVal(triadCy - 9.5, minBy, maxBy);
    }

    balloons.push({ itemNum: i + 1, px, py, bx, by });
  }

  // Iterative collision-avoidance nudging so no two balloons ever overlap
  const maxIters = visibleCount <= BOM_COMPACT_THRESHOLD ? 28 : 44;
  for (let iter = 0; iter < maxIters; iter++) {
    let moved = false;
    for (let a = 0; a < balloons.length; a++) {
      for (let b = a + 1; b < balloons.length; b++) {
        const ba = balloons[a];
        const bb = balloons[b];
        const ddx = bb.bx - ba.bx;
        const ddy = bb.by - ba.by;
        const dist = Math.hypot(ddx, ddy);
        if (dist < MIN_BALLOON_SEP) {
          let nx: number;
          let ny: number;
          if (dist > 1e-4) {
            nx = ddx / dist;
            ny = ddy / dist;
          } else {
            // Deterministic tangent separation when two candidates coincide
            const ang = ((a + b) * 1.15) % (Math.PI * 2);
            nx = Math.cos(ang);
            ny = Math.sin(ang);
          }
          const push = (MIN_BALLOON_SEP - dist) * 0.55;
          ba.bx = clampVal(ba.bx - nx * push, minBx, maxBx);
          ba.by = clampVal(ba.by - ny * push, minBy, maxBy);
          bb.bx = clampVal(bb.bx + nx * push, minBx, maxBx);
          bb.by = clampVal(bb.by + ny * push, minBy, maxBy);
          moved = true;
        }
      }
    }

    // Keep balloons clear of the triad corner after pairwise pushes
    for (const bl of balloons) {
      if (bl.bx > triadCx - 9.5 && bl.by > triadCy - 8.5) {
        bl.by = clampVal(triadCy - 9.5, minBy, maxBy);
      }
    }

    if (!moved) break;
  }

  const out: string[] = ['    <g id="iso-balloons" class="iso-balloons">'];
  for (const bl of balloons) {
    const vx = bl.px - bl.bx;
    const vy = bl.py - bl.by;
    const vLen = Math.hypot(vx, vy);
    const lx1 = vLen > BALLOON_R + 0.1 ? bl.bx + (vx / vLen) * BALLOON_R : bl.bx;
    const ly1 = vLen > BALLOON_R + 0.1 ? bl.by + (vy / vLen) * BALLOON_R : bl.by;

    out.push(
      `      <g class="iso-balloon" data-item="${bl.itemNum}">`,
      `        <line x1="${fmt(lx1)}" y1="${fmt(ly1)}" x2="${fmt(bl.px)}" y2="${fmt(bl.py)}" stroke="${palette.dimLine}" stroke-width="0.22"/>`,
      `        <circle cx="${fmt(bl.px)}" cy="${fmt(bl.py)}" r="${fmt(ANCHOR_DOT_R, 2)}" fill="${palette.dimLine}"/>`,
      `        <circle cx="${fmt(bl.bx)}" cy="${fmt(bl.by)}" r="${fmt(BALLOON_R, 2)}" fill="${palette.paperBg}" stroke="${palette.blockBorder}" stroke-width="0.32"/>`,
      `        <text x="${fmt(bl.bx)}" y="${fmt(bl.by + BALLOON_FONT * 0.35)}" text-anchor="middle" fill="${palette.blockValue}" font-family="${FONT_MONO}" font-size="${fmt(BALLOON_FONT, 2)}" font-weight="700">${bl.itemNum}</text>`,
      '      </g>'
    );
  }
  out.push('    </g>');
  return out.join('\n');
}

function renderBomTable(
  parts: TessellatedPart[],
  dfmReport: DfmReport | null | undefined,
  bomLayout: BomLayout,
  palette: ThemePalette
): string {
  const bomHeight = bomLayout.totalHeight;
  if (parts.length <= 1 || bomHeight <= 0) return '';

  const { visibleRows: visibleCount, hasOverflow, bannerH, colHeaderH, rowH, compact } = bomLayout;
  const x0 = TITLE_LEFT;
  const x1 = INNER_RIGHT;
  const y0 = TITLE_TOP - bomHeight;

  const colItemR = x0 + 9; // 181 (9mm)
  const colNameR = x0 + 45; // 217 (36mm)
  const colMatlR = x0 + 63; // 235 (18mm)
  const colEnvR = x0 + 94; // 266 (31mm)
  // Volume: 266..286 (20mm)

  // Map partId -> volumeCm3 from dfmReport when available
  const dfmVolByPartId = new Map<string, number>();
  if (dfmReport?.parts) {
    for (const pr of dfmReport.parts) {
      dfmVolByPartId.set(pr.partId, pr.volumeCm3);
    }
  }

  const bannerFont = compact ? 1.75 : 1.9;
  const hdrFont = compact ? 1.38 : 1.5;
  const rowFontItem = compact ? Math.min(1.65, rowH * 0.56) : 1.85;
  const rowFontName = compact ? Math.min(1.6, rowH * 0.55) : 1.8;
  const rowFontMatl = compact ? Math.min(1.48, rowH * 0.52) : 1.65;
  const rowFontEnv = compact ? Math.min(1.52, rowH * 0.52) : 1.7;
  const rowFontVol = compact ? Math.min(1.55, rowH * 0.54) : 1.75;
  const rowTextOffset = compact ? rowH * 0.72 : 2.55;

  const out: string[] = ['  <g id="bom-table">'];

  // Background + banner + column header strip
  out.push(
    `    <rect x="${x0}" y="${fmt(y0)}" width="${TITLE_W}" height="${fmt(bomHeight)}" fill="${palette.paperBg}" stroke="${palette.blockBorder}" stroke-width="0.38"/>`,
    `    <rect x="${x0}" y="${fmt(y0)}" width="${TITLE_W}" height="${fmt(bannerH + colHeaderH)}" fill="${palette.blockHeaderBg}" stroke="none"/>`,
    `    <rect x="${x0}" y="${fmt(y0)}" width="${TITLE_W}" height="${fmt(bomHeight)}" fill="none" stroke="${palette.blockBorder}" stroke-width="0.38"/>`,
    // Banner title
    `    <text x="${fmt(x0 + 2)}" y="${fmt(y0 + bannerH * 0.7)}" fill="${palette.blockValue}" font-family="${FONT_SANS}" font-size="${fmt(bannerFont, 2)}" font-weight="700" letter-spacing="0.08em">BILL OF MATERIALS (${parts.length} PARTS)</text>`,
    `    <line x1="${x0}" y1="${fmt(y0 + bannerH)}" x2="${x1}" y2="${fmt(y0 + bannerH)}" stroke="${palette.blockRule}" stroke-width="0.22"/>`
  );

  // Column headers
  const hdrBaseY = y0 + bannerH + colHeaderH * 0.7;
  const rowsTopY = y0 + bannerH + colHeaderH;
  out.push(
    `    <text x="${fmt((x0 + colItemR) * 0.5)}" y="${fmt(hdrBaseY)}" text-anchor="middle" fill="${palette.blockLabel}" font-family="${FONT_SANS}" font-size="${fmt(hdrFont, 2)}" font-weight="700">ITEM</text>`,
    `    <text x="${fmt(colItemR + 1.5)}" y="${fmt(hdrBaseY)}" fill="${palette.blockLabel}" font-family="${FONT_SANS}" font-size="${fmt(hdrFont, 2)}" font-weight="700">PART NAME</text>`,
    `    <text x="${fmt((colNameR + colMatlR) * 0.5)}" y="${fmt(hdrBaseY)}" text-anchor="middle" fill="${palette.blockLabel}" font-family="${FONT_SANS}" font-size="${fmt(hdrFont, 2)}" font-weight="700">MATL</text>`,
    `    <text x="${fmt(colEnvR - 1.5)}" y="${fmt(hdrBaseY)}" text-anchor="end" fill="${palette.blockLabel}" font-family="${FONT_SANS}" font-size="${fmt(hdrFont, 2)}" font-weight="700">ENVELOPE (mm)</text>`,
    `    <text x="${fmt(x1 - 1.5)}" y="${fmt(hdrBaseY)}" text-anchor="end" fill="${palette.blockLabel}" font-family="${FONT_SANS}" font-size="${fmt(hdrFont, 2)}" font-weight="700">VOL (cm³)</text>`,
    `    <line x1="${x0}" y1="${fmt(rowsTopY)}" x2="${x1}" y2="${fmt(rowsTopY)}" stroke="${palette.blockRule}" stroke-width="0.24"/>`
  );

  const dividersBottomY = hasOverflow ? rowsTopY + visibleCount * rowH : TITLE_TOP;

  // Column dividers from column header down to bottom of visible BOM rows
  for (const cx of [colItemR, colNameR, colMatlR, colEnvR]) {
    out.push(
      `    <line x1="${fmt(cx)}" y1="${fmt(y0 + bannerH)}" x2="${fmt(cx)}" y2="${fmt(dividersBottomY)}" stroke="${palette.blockRule}" stroke-width="0.18"/>`
    );
  }

  for (let i = 0; i < visibleCount; i++) {
    const part = parts[i];
    const rowTop = rowsTopY + i * rowH;
    const textY = rowTop + rowTextOffset;
    const partName = (part.name ?? '').trim() || (part.id ?? '').trim() || `Part ${i + 1}`;
    const matlShort = resolveMaterialSpec(part.material)?.shortName ?? '—';
    const size = part.bbox?.size ?? [0, 0, 0];
    const envStr = `${fmtDim(size[0])}×${fmtDim(size[1])}×${fmtDim(size[2])}`;
    const volCm3 = dfmVolByPartId.has(part.id)
      ? dfmVolByPartId.get(part.id)!
      : (Number.isFinite(part.volumeMm3) ? part.volumeMm3 : 0) / 1000;
    const volStr = volCm3 >= 100 ? fmtMetric(volCm3, 1) : fmtMetric(volCm3, 2);

    out.push(
      `    <text x="${fmt((x0 + colItemR) * 0.5)}" y="${fmt(textY)}" text-anchor="middle" fill="${palette.blockValue}" font-family="${FONT_MONO}" font-size="${fmt(rowFontItem, 2)}" font-weight="600">${i + 1}</text>`,
      `    <text x="${fmt(colItemR + 1.5)}" y="${fmt(textY)}" fill="${palette.blockValue}" font-family="${FONT_SANS}" font-size="${fmt(rowFontName, 2)}">${escapeXml(truncateText(partName, compact ? 23 : 21))}</text>`,
      `    <text x="${fmt((colNameR + colMatlR) * 0.5)}" y="${fmt(textY)}" text-anchor="middle" fill="${palette.blockLabel}" font-family="${FONT_MONO}" font-size="${fmt(rowFontMatl, 2)}" font-weight="600">${escapeXml(truncateText(matlShort, 10))}</text>`,
      `    <text x="${fmt(colEnvR - 1.5)}" y="${fmt(textY)}" text-anchor="end" fill="${palette.blockValue}" font-family="${FONT_MONO}" font-size="${fmt(rowFontEnv, 2)}">${escapeXml(envStr)}</text>`,
      `    <text x="${fmt(x1 - 1.5)}" y="${fmt(textY)}" text-anchor="end" fill="${palette.blockValue}" font-family="${FONT_MONO}" font-size="${fmt(rowFontVol, 2)}">${escapeXml(volStr)}</text>`
    );

    if (i < visibleCount - 1 || hasOverflow) {
      out.push(
        `    <line x1="${x0}" y1="${fmt(rowTop + rowH)}" x2="${x1}" y2="${fmt(rowTop + rowH)}" stroke="${palette.blockRule}" stroke-width="0.14" stroke-opacity="0.65"/>`
      );
    }
  }

  if (hasOverflow) {
    const remaining = parts.length - visibleCount;
    const overflowY = rowsTopY + visibleCount * rowH + rowTextOffset;
    out.push(
      `    <text x="${fmt(x0 + 2.5)}" y="${fmt(overflowY)}" fill="${palette.blockLabel}" font-family="${FONT_SANS}" font-size="${fmt(rowFontName, 2)}" font-style="italic">+ ${remaining} additional part${remaining === 1 ? '' : 's'} in assembly</text>`
    );
  }

  out.push('  </g>');
  return out.join('\n');
}

function renderNotesBlock(params: {
  partCount: number;
  envelopeText: string;
  dfmReport?: DfmReport | null;
  palette: ThemePalette;
}): string {
  const { partCount, envelopeText, dfmReport, palette } = params;
  const x0 = INNER_LEFT;
  const w = TITLE_LEFT - INNER_LEFT; // 161mm
  const y0 = NOTES_TOP; // 179

  const note3Parts = [
    `3. PARTS: ${partCount}`,
    `ENVELOPE: ${envelopeText}`,
  ];
  if (dfmReport && dfmReport.partCount > 0) {
    const [cx, cy, cz] = dfmReport.centerOfMass;
    note3Parts.push(`DFM SCORE: ${dfmReport.score}/100`);
    note3Parts.push(`COM: (${fmtMetric(cx, 1)}, ${fmtMetric(cy, 1)}, ${fmtMetric(cz, 1)}) mm`);
  }

  return [
    '  <g id="engineering-notes">',
    `    <rect x="${x0}" y="${y0}" width="${w}" height="${NOTES_H}" fill="${palette.paperBg}" stroke="${palette.notesBorder}" stroke-width="0.24"/>`,
    `    <text x="${x0 + 3}" y="${y0 + 4.0}" fill="${palette.viewTitle}" font-family="${FONT_SANS}" font-size="1.85" font-weight="700" letter-spacing="0.06em">NOTES (UNLESS OTHERWISE SPECIFIED):</text>`,
    `    <text x="${x0 + 3}" y="${y0 + 8.1}" fill="${palette.notesText}" font-family="${FONT_MONO}" font-size="1.75">1. DIMENSIONS ARE IN MILLIMETERS. THIRD-ANGLE PROJECTION PER ISO 128 / ASME Y14.3.</text>`,
    `    <text x="${x0 + 3}" y="${y0 + 11.9}" fill="${palette.notesText}" font-family="${FONT_MONO}" font-size="1.75">2. LINEAR TOLERANCES: ±0.10 mm  |  ANGULAR TOLERANCE: ±0.5°  |  BREAK SHARP EDGES 0.2 mm.</text>`,
    `    <text x="${x0 + 3}" y="${y0 + 15.7}" fill="${palette.notesText}" font-family="${FONT_MONO}" font-size="1.75">${escapeXml(note3Parts.join('  |  '))}</text>`,
    '  </g>',
  ].join('\n');
}

function renderHlrViewLines(
  hlr: HlrProjectionResult,
  mapX: (u: number) => number,
  mapY: (v: number) => number,
  palette: ThemePalette,
  showHiddenLines: boolean
): string {
  const out: string[] = [];
  const sw = fmt(palette.geometryWidth, 2);

  // 1. ISO 128 thin dashed hidden lines rendered underneath solid visible edges
  if (showHiddenLines && hlr.hidden.length > 0) {
    out.push(
      `    <g id="layer-hidden-edges" data-view="${hlr.view}" fill="none" stroke="${palette.geometryStroke}" stroke-width="0.18" stroke-opacity="0.55" stroke-dasharray="1.6 1.1" stroke-linecap="round" stroke-linejoin="round">`
    );
    for (let i = 0; i < hlr.hidden.length; i++) {
      const seg = hlr.hidden[i];
      out.push(
        `      <line x1="${fmt(mapX(seg.x1))}" y1="${fmt(mapY(seg.y1))}" x2="${fmt(mapX(seg.x2))}" y2="${fmt(mapY(seg.y2))}"/>`
      );
    }
    out.push('    </g>');
  }

  // 2. Crisp solid visible edges on top
  if (hlr.visible.length > 0) {
    out.push(
      `    <g id="layer-visible-edges" data-view="${hlr.view}" fill="none" stroke="${palette.geometryStroke}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">`
    );
    for (let i = 0; i < hlr.visible.length; i++) {
      const seg = hlr.visible[i];
      out.push(
        `      <line x1="${fmt(mapX(seg.x1))}" y1="${fmt(mapY(seg.y1))}" x2="${fmt(mapX(seg.x2))}" y2="${fmt(mapY(seg.y2))}"/>`
      );
    }
    out.push('    </g>');
  }

  return out.join('\n');
}

/**
 * Render an ISO 128 cutting-plane indicator (A — thick end ticks + sight arrows — dashed centerline — A)
 * directly across the TOP VIEW when Section A-A is active.
 */
function renderCuttingPlaneOnTopView(params: {
  sectionAxis: 'X' | 'Y';
  cutCoord: number;
  orthoLeftX: number;
  topViewTopY: number;
  scaledW: number;
  scaledD: number;
  topRowTop: number;
  topRowBottom: number;
  mapTopX: (x: number) => number;
  mapTopY: (y: number) => number;
  palette: ThemePalette;
}): string {
  const {
    sectionAxis,
    cutCoord,
    orthoLeftX,
    topViewTopY,
    scaledW,
    scaledD,
    topRowTop,
    topRowBottom,
    mapTopX,
    mapTopY,
    palette,
  } = params;

  const color = palette.cuttingPlane;
  const arrowLen = 2.4;
  const arrowHalfW = 0.85;
  const out: string[] = ['    <g id="cutting-plane-aa">'];

  if (sectionAxis === 'Y') {
    const cutY = Math.max(topRowTop + 6.5, Math.min(topRowBottom - 1.8, mapTopY(cutCoord)));
    const x1 = Math.max(LEFT_COL_LEFT + 1.5, orthoLeftX - 3.0);
    const x2 = Math.min(LEFT_COL_RIGHT - 1.5, orthoLeftX + scaledW + 3.0);
    const barLen = Math.min(3.4, Math.max(1.6, (x2 - x1) * 0.16));
    const tipY = Math.max(topRowTop + 5.2, cutY - 5.2);
    const labelY = Math.max(topRowTop + 4.1, tipY - 1.0);

    out.push(
      // Long-dash-short-dash ISO cutting centerline
      `      <line x1="${fmt(x1)}" y1="${fmt(cutY)}" x2="${fmt(x2)}" y2="${fmt(cutY)}" stroke="${color}" stroke-width="0.26" stroke-dasharray="4.5 1.2 1.0 1.2"/>`,
      // Thick ISO 128 end ticks
      `      <line x1="${fmt(x1)}" y1="${fmt(cutY)}" x2="${fmt(x1 + barLen)}" y2="${fmt(cutY)}" stroke="${color}" stroke-width="0.65" stroke-linecap="square"/>`,
      `      <line x1="${fmt(x2 - barLen)}" y1="${fmt(cutY)}" x2="${fmt(x2)}" y2="${fmt(cutY)}" stroke="${color}" stroke-width="0.65" stroke-linecap="square"/>`,
      // Left sight arrow pointing UP (+Y kept back half)
      `      <line x1="${fmt(x1)}" y1="${fmt(cutY)}" x2="${fmt(x1)}" y2="${fmt(tipY + arrowLen * 0.55)}" stroke="${color}" stroke-width="0.34"/>`,
      `      <polygon points="${fmt(x1)},${fmt(tipY)} ${fmt(x1 - arrowHalfW)},${fmt(tipY + arrowLen)} ${fmt(x1 + arrowHalfW)},${fmt(tipY + arrowLen)}" fill="${color}"/>`,
      // Right sight arrow pointing UP (+Y kept back half)
      `      <line x1="${fmt(x2)}" y1="${fmt(cutY)}" x2="${fmt(x2)}" y2="${fmt(tipY + arrowLen * 0.55)}" stroke="${color}" stroke-width="0.34"/>`,
      `      <polygon points="${fmt(x2)},${fmt(tipY)} ${fmt(x2 - arrowHalfW)},${fmt(tipY + arrowLen)} ${fmt(x2 + arrowHalfW)},${fmt(tipY + arrowLen)}" fill="${color}"/>`,
      // Bold section callout letters A — A
      `      <text x="${fmt(x1)}" y="${fmt(labelY)}" text-anchor="middle" fill="${color}" font-family="${FONT_MONO}" font-size="2.65" font-weight="700">A</text>`,
      `      <text x="${fmt(x2)}" y="${fmt(labelY)}" text-anchor="middle" fill="${color}" font-family="${FONT_MONO}" font-size="2.65" font-weight="700">A</text>`
    );
  } else {
    const cutX = Math.max(LEFT_COL_LEFT + 2.0, Math.min(LEFT_COL_RIGHT - 7.5, mapTopX(cutCoord)));
    const y1 = Math.max(topRowTop + 5.2, topViewTopY - 3.0);
    const y2 = Math.min(topRowBottom - 1.5, topViewTopY + scaledD + 3.0);
    const barLen = Math.min(3.4, Math.max(1.6, (y2 - y1) * 0.16));
    const tipX = Math.min(LEFT_COL_RIGHT - 4.2, cutX + 5.2);
    const labelX = Math.min(LEFT_COL_RIGHT - 1.6, tipX + 2.1);

    out.push(
      // Long-dash-short-dash ISO cutting centerline
      `      <line x1="${fmt(cutX)}" y1="${fmt(y1)}" x2="${fmt(cutX)}" y2="${fmt(y2)}" stroke="${color}" stroke-width="0.26" stroke-dasharray="4.5 1.2 1.0 1.2"/>`,
      // Thick ISO 128 end ticks
      `      <line x1="${fmt(cutX)}" y1="${fmt(y1)}" x2="${fmt(cutX)}" y2="${fmt(y1 + barLen)}" stroke="${color}" stroke-width="0.65" stroke-linecap="square"/>`,
      `      <line x1="${fmt(cutX)}" y1="${fmt(y2 - barLen)}" x2="${fmt(cutX)}" y2="${fmt(y2)}" stroke="${color}" stroke-width="0.65" stroke-linecap="square"/>`,
      // Top sight arrow pointing RIGHT (+X kept back half)
      `      <line x1="${fmt(cutX)}" y1="${fmt(y1)}" x2="${fmt(tipX - arrowLen * 0.55)}" y2="${fmt(y1)}" stroke="${color}" stroke-width="0.34"/>`,
      `      <polygon points="${fmt(tipX)},${fmt(y1)} ${fmt(tipX - arrowLen)},${fmt(y1 - arrowHalfW)} ${fmt(tipX - arrowLen)},${fmt(y1 + arrowHalfW)}" fill="${color}"/>`,
      // Bottom sight arrow pointing RIGHT (+X kept back half)
      `      <line x1="${fmt(cutX)}" y1="${fmt(y2)}" x2="${fmt(tipX - arrowLen * 0.55)}" y2="${fmt(y2)}" stroke="${color}" stroke-width="0.34"/>`,
      `      <polygon points="${fmt(tipX)},${fmt(y2)} ${fmt(tipX - arrowLen)},${fmt(y2 - arrowHalfW)} ${fmt(tipX - arrowLen)},${fmt(y2 + arrowHalfW)}" fill="${color}"/>`,
      // Bold section callout letters A — A
      `      <text x="${fmt(labelX)}" y="${fmt(y1 + 0.9)}" text-anchor="middle" fill="${color}" font-family="${FONT_MONO}" font-size="2.65" font-weight="700">A</text>`,
      `      <text x="${fmt(labelX)}" y="${fmt(y2 + 0.9)}" text-anchor="middle" fill="${color}" font-family="${FONT_MONO}" font-size="2.65" font-weight="700">A</text>`
    );
  }

  out.push('    </g>');
  return out.join('\n');
}

/**
 * Render SECTION A-A layers in the top-right quadrant:
 * 1. Projected visible background edges behind the cutting plane
 * 2. Crisp alternating ±45° ANSI/ISO cross-hatching inside solid walls (`id="layer-section-hatch"`)
 * 3. Bold continuous section cut outline on top (`id="layer-section-outline"`)
 */
function renderSectionGeometry(
  slice: SectionSliceResult,
  mapX: (u: number) => number,
  mapY: (v: number) => number,
  palette: ThemePalette
): string {
  const out: string[] = [];

  // 1. Background projected geometry behind the cutting plane
  if (slice.backgroundEdges.length > 0) {
    out.push(
      `    <g id="layer-section-background" fill="none" stroke="${palette.geometryStroke}" stroke-width="0.24" stroke-opacity="0.78" stroke-linecap="round" stroke-linejoin="round">`
    );
    for (let i = 0; i < slice.backgroundEdges.length; i++) {
      const seg = slice.backgroundEdges[i];
      out.push(
        `      <line x1="${fmt(mapX(seg.x1))}" y1="${fmt(mapY(seg.y1))}" x2="${fmt(mapX(seg.x2))}" y2="${fmt(mapY(seg.y2))}"/>`
      );
    }
    out.push('    </g>');
  }

  // 2. ANSI/ISO ±45° cross-hatching (alternating per part)
  if (slice.hatchSegments.length > 0) {
    out.push(
      `    <g id="layer-section-hatch" fill="none" stroke="${palette.hatchStroke}" stroke-width="0.16" stroke-opacity="0.75" stroke-linecap="butt">`
    );
    for (const partSlice of slice.parts) {
      if (partSlice.hatchSegments.length === 0) continue;
      out.push(
        `      <g data-part="${escapeXml(partSlice.name)}" data-hatch-angle="${partSlice.hatchAngleDeg}">`
      );
      for (let i = 0; i < partSlice.hatchSegments.length; i++) {
        const seg = partSlice.hatchSegments[i];
        out.push(
          `        <line x1="${fmt(mapX(seg.x1))}" y1="${fmt(mapY(seg.y1))}" x2="${fmt(mapX(seg.x2))}" y2="${fmt(mapY(seg.y2))}"/>`
        );
      }
      out.push('      </g>');
    }
    out.push('    </g>');
  }

  // 3. Bold continuous cut outlines on top
  if (slice.cutOutline.length > 0) {
    const cutStrokeW = fmt(Math.max(0.46, palette.geometryWidth + 0.12), 2);
    out.push(
      `    <g id="layer-section-outline" fill="none" stroke="${palette.geometryStroke}" stroke-width="${cutStrokeW}" stroke-linecap="round" stroke-linejoin="round">`
    );
    for (let i = 0; i < slice.cutOutline.length; i++) {
      const seg = slice.cutOutline[i];
      out.push(
        `      <line x1="${fmt(mapX(seg.x1))}" y1="${fmt(mapY(seg.y1))}" x2="${fmt(mapX(seg.x2))}" y2="${fmt(mapY(seg.y2))}"/>`
      );
    }
    out.push('    </g>');
  }

  return out.join('\n');
}

/**
 * Generate a publication-grade ISO / ASME A4 Landscape (297mm × 210mm) Multi-View
 * Engineering Drawing Sheet in SVG directly from B-Rep `TessellatedPart[]` and optional `DfmReport`.
 */
export function generateDrawingSheet(
  parts: TessellatedPart[],
  options: DrawingSheetOptions = {}
): DrawingSheetResult {
  const safeParts = Array.isArray(parts) ? parts.filter(Boolean) : [];
  const theme: DrawingTheme = options.theme === 'blueprint' ? 'blueprint' : 'technical';
  const palette = THEME_PALETTES[theme];
  const showHiddenLines = options.showHiddenLines ?? true;
  const showSectionView = options.showSectionView ?? false;
  const sectionAxis: 'X' | 'Y' = options.sectionAxis === 'X' ? 'X' : 'Y';

  const defaultTitle =
    safeParts.length === 1 && safeParts[0].name?.trim()
      ? safeParts[0].name.trim()
      : safeParts.length > 1
        ? 'Forma Assembly'
        : 'Forma CAD Drawing';
  const title = (options.title ?? '').trim() || defaultTitle;
  const documentNumber = (options.documentNumber ?? '').trim() || 'FORMA-001';
  const dateStr = (options.dateStr ?? '').trim() || new Date().toISOString().slice(0, 10);
  const dfmReport = options.dfmReport ?? null;

  // 1. Run BVH-accelerated HLR across all 3 orthographic views + Isometric (when active)
  const topHlr = classifyProjectedEdgesHlr(safeParts, 'top');
  const frontHlr = classifyProjectedEdgesHlr(safeParts, 'front');
  const rightHlr = classifyProjectedEdgesHlr(safeParts, 'right');
  const isoHlr = showSectionView ? null : classifyProjectedEdgesHlr(safeParts, 'iso');

  const bounds = computeAssemblyBounds(safeParts, topHlr, frontHlr, rightHlr);
  const W = bounds.width;
  const D = bounds.depth;
  const H = bounds.height;

  // 2. Compute layout bands cleanly above Title Block and (optional) BOM Table
  const bomLayout = computeBomLayout(safeParts.length);
  const bomHeight = bomLayout.totalHeight;
  const usableTopY = INNER_TOP + 3; // 14
  const usableBottomY = (bomHeight > 0 ? TITLE_TOP - bomHeight : TITLE_TOP) - 3;
  const totalRowSpaceH = Math.max(MIN_TOP_ROW_H + MIN_BOTTOM_ROW_H, usableBottomY - usableTopY - ROW_GAP);

  const maxLeftDrawW = LEFT_COL_RIGHT - LEFT_COL_LEFT - LEFT_COL_PAD_LEFT - LEFT_COL_PAD_RIGHT; // 124
  const maxRightDrawW = RIGHT_COL_RIGHT - RIGHT_COL_LEFT - RIGHT_COL_PAD_LEFT - RIGHT_COL_PAD_RIGHT; // 99

  // 3. Auto-select largest clean standard engineering scale
  const chosenScale = selectEngineeringScale(W, D, H, maxLeftDrawW, maxRightDrawW, totalRowSpaceH);
  const s = chosenScale.factor;

  // 4. Split vertical rows with exact third-angle alignment between Top/Front and Front/Right
  const minTopRow = Math.max(MIN_TOP_ROW_H, D * s + TOP_PAD_TOP + TOP_PAD_BOTTOM);
  const minBottomRow = Math.max(MIN_BOTTOM_ROW_H, H * s + FRONT_PAD_TOP + FRONT_PAD_BOTTOM);
  const surplusH = Math.max(0, totalRowSpaceH - (minTopRow + minBottomRow));

  const topRowTop = usableTopY;
  const topRowH = minTopRow + surplusH * 0.55;
  const topRowBottom = topRowTop + topRowH;

  const bottomRowTop = topRowBottom + ROW_GAP;
  const bottomRowH = Math.max(MIN_BOTTOM_ROW_H, usableBottomY - bottomRowTop);

  // Exact shared third-angle orthographic origins:
  // - TOP & FRONT share `orthoLeftX` (X-axis aligned vertically)
  // - FRONT & RIGHT share `orthoFrontTopY` (Z-axis aligned horizontally)
  const leftDrawAreaLeft = LEFT_COL_LEFT + LEFT_COL_PAD_LEFT;
  const orthoLeftX = leftDrawAreaLeft + Math.max(0, (maxLeftDrawW - W * s) * 0.5);

  const topDrawAreaTop = topRowTop + TOP_PAD_TOP;
  const topDrawAreaH = Math.max(1, topRowH - TOP_PAD_TOP - TOP_PAD_BOTTOM);
  const topViewTopY = topDrawAreaTop + Math.max(0, (topDrawAreaH - D * s) * 0.5);

  const frontDrawAreaTop = bottomRowTop + FRONT_PAD_TOP;
  const frontDrawAreaH = Math.max(1, bottomRowH - FRONT_PAD_TOP - FRONT_PAD_BOTTOM);
  const orthoFrontTopY = frontDrawAreaTop + Math.max(0, (frontDrawAreaH - H * s) * 0.5);

  const rightDrawAreaLeft = RIGHT_COL_LEFT + RIGHT_COL_PAD_LEFT;
  const rightViewLeftX = rightDrawAreaLeft + Math.max(0, (maxRightDrawW - D * s) * 0.5);

  // Top-right quadrant: either Isometric View (default) or Automatic Section A-A
  const hasBalloons = !showSectionView && safeParts.length > 1;
  const isoPadTop = hasBalloons ? 12.5 : 7.5;
  const isoPadBottom = hasBalloons ? 9.0 : 4.5;
  const isoPadSide = hasBalloons ? 12 : 6;
  const isoAvailW = RIGHT_COL_RIGHT - RIGHT_COL_LEFT - isoPadSide * 2;
  const isoAvailH = Math.max(10, topRowH - isoPadTop - isoPadBottom);

  let isoScale = s;
  let isoScaleNote = `SCALE ${chosenScale.label}`;
  if (isoHlr && (isoHlr.width > 1e-6 || isoHlr.height > 1e-6)) {
    const fitW = isoHlr.width > 1e-6 ? isoAvailW / isoHlr.width : Infinity;
    const fitH = isoHlr.height > 1e-6 ? isoAvailH / isoHlr.height : Infinity;
    const maxIsoFit = Math.min(fitW, fitH);
    const matchesOrthoComfortably =
      s <= maxIsoFit * 0.96 &&
      (isoHlr.width * s >= isoAvailW * 0.28 || isoHlr.height * s >= isoAvailH * 0.28);
    if (matchesOrthoComfortably) {
      isoScale = s;
      isoScaleNote = `SCALE ${chosenScale.label}`;
    } else {
      isoScale = maxIsoFit * 0.9;
      isoScaleNote = 'NTS · AUTO-FIT';
    }
  }
  const isoScaledW = isoHlr ? isoHlr.width * isoScale : 0;
  const isoScaledH = isoHlr ? isoHlr.height * isoScale : 0;
  const isoLeftX = RIGHT_COL_LEFT + isoPadSide + Math.max(0, (isoAvailW - isoScaledW) * 0.5);
  const isoTopY = topRowTop + isoPadTop + Math.max(0, (isoAvailH - isoScaledH) * 0.5);

  // Automatic Cross-Section A-A computation when enabled
  let sectionSlice: SectionSliceResult | null = null;
  let secScale = s;
  let secScaleNote = `SCALE ${chosenScale.label}`;
  let secLeftX = RIGHT_COL_LEFT + 7;
  let secTopY = topRowTop + 10;

  if (showSectionView && bounds.valid) {
    const secPadTop = 9.5;
    const secPadBottom = 5.0;
    const secPadSide = 7.0;
    const secAvailW = RIGHT_COL_RIGHT - RIGHT_COL_LEFT - secPadSide * 2;
    const secAvailH = Math.max(10, topRowH - secPadTop - secPadBottom);

    const cutCoord =
      sectionAxis === 'Y'
        ? 0.5 * (bounds.minY + bounds.maxY)
        : 0.5 * (bounds.minX + bounds.maxX);

    // Estimate section scale first so hatch lines always print at crisp ~2.0 mm physical spacing on A4
    const estSecW = sectionAxis === 'Y' ? W : D;
    const estSecH = H;
    if (estSecW > 1e-6 || estSecH > 1e-6) {
      const fitW = estSecW > 1e-6 ? secAvailW / estSecW : Infinity;
      const fitH = estSecH > 1e-6 ? secAvailH / estSecH : Infinity;
      const maxFit = Math.min(fitW, fitH);
      if (s <= maxFit * 0.96) {
        secScale = s;
        secScaleNote = `SCALE ${chosenScale.label}`;
      } else {
        secScale = maxFit * 0.92;
        secScaleNote = 'NTS · AUTO-FIT';
      }
    }

    const hatchSpacingMm = Math.max(0.4, 2.0 / Math.max(secScale, 1e-4));
    sectionSlice = slicePartsForSectionView(safeParts, {
      axis: sectionAxis,
      cutCoord,
      hatchSpacingMm,
    });

    if (sectionSlice.width > 1e-6 || sectionSlice.height > 1e-6) {
      const fitW = sectionSlice.width > 1e-6 ? secAvailW / sectionSlice.width : Infinity;
      const fitH = sectionSlice.height > 1e-6 ? secAvailH / sectionSlice.height : Infinity;
      const maxFit = Math.min(fitW, fitH);
      if (secScale > maxFit * 0.98) {
        secScale = maxFit * 0.94;
        secScaleNote = 'NTS · AUTO-FIT';
      }
    }

    const secScaledW = sectionSlice.width * secScale;
    const secScaledH = sectionSlice.height * secScale;
    secLeftX = RIGHT_COL_LEFT + secPadSide + Math.max(0, (secAvailW - secScaledW) * 0.5);
    secTopY = topRowTop + secPadTop + Math.max(0, (secAvailH - secScaledH) * 0.5);
  }

  // 5. Title Block physical metrics (prefer DfmReport when supplied)
  const fallbackVolMm3 = safeParts.reduce(
    (sum, p) => sum + (Number.isFinite(p.volumeMm3) && p.volumeMm3 > 0 ? p.volumeMm3 : 0),
    0
  );
  const fallbackAreaMm2 = safeParts.reduce(
    (sum, p) => sum + (Number.isFinite(p.surfaceAreaMm2) && p.surfaceAreaMm2 > 0 ? p.surfaceAreaMm2 : 0),
    0
  );

  const totalVolumeCm3 =
    dfmReport && dfmReport.totalVolumeCm3 > 0 ? dfmReport.totalVolumeCm3 : fallbackVolMm3 / 1000;
  const totalAreaCm2 =
    dfmReport && dfmReport.totalSurfaceAreaCm2 > 0
      ? dfmReport.totalSurfaceAreaCm2
      : fallbackAreaMm2 / 100;

  const envelopeText = bounds.valid
    ? `${fmtDim(W)} × ${fmtDim(D)} × ${fmtDim(H)} mm`
    : '0 × 0 × 0 mm';
  const volumeText = `${totalVolumeCm3 >= 100 ? fmtMetric(totalVolumeCm3, 1) : fmtMetric(totalVolumeCm3, 2)} cm³`;
  const surfaceAreaText = `${totalAreaCm2 >= 100 ? fmtMetric(totalAreaCm2, 1) : fmtMetric(totalAreaCm2, 2)} cm²`;
  const resolvedPartMaterials = new Set<string>();
  const effectiveMaterials = new Set<string>();
  for (const p of safeParts) {
    const spec = resolveMaterialSpec(p.material);
    if (spec) {
      resolvedPartMaterials.add(spec.name);
      effectiveMaterials.add(spec.name);
    } else if (dfmReport?.material?.name) {
      effectiveMaterials.add(dfmReport.material.name);
    }
  }
  if (dfmReport?.parts) {
    for (const pr of dfmReport.parts) {
      if (pr.materialName) effectiveMaterials.add(pr.materialName);
    }
  }
  const materialText =
    resolvedPartMaterials.size > 1 || effectiveMaterials.size > 1
      ? 'MIXED (SEE BOM)'
      : resolvedPartMaterials.size === 1
        ? Array.from(resolvedPartMaterials)[0]
        : dfmReport?.material?.name ?? 'UNSPECIFIED';
  const massText =
    dfmReport && dfmReport.partCount > 0 ? fmtMass(dfmReport.totalMassGrams) : '—';

  // 6. Assemble publication-grade A4 SVG document
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<!-- Forma CAD Engineering Drawing | A4 Landscape 297x210mm | Scale ${chosenScale.label} | Third-Angle Projection -->`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${SHEET_W}mm" height="${SHEET_H}mm" viewBox="0 0 ${SHEET_W} ${SHEET_H}">`,
    `  <title>${escapeXml(`${title} - Engineering Drawing (${chosenScale.label})`)}</title>`,
    `  <desc>${escapeXml(`ISO/ASME Third-Angle A4 Engineering Drawing for ${title} (${envelopeText}, Scale ${chosenScale.label})`)}</desc>`,
  ];

  // Optional blueprint grid <defs>
  if (palette.hasGrid) {
    lines.push(
      '  <defs>',
      '    <pattern id="blueprint-grid-minor" width="5" height="5" patternUnits="userSpaceOnUse">',
      `      <path d="M 5 0 L 0 0 0 5" fill="none" stroke="${palette.gridMinor}" stroke-width="0.11"/>`,
      '    </pattern>',
      '    <pattern id="blueprint-grid" width="25" height="25" patternUnits="userSpaceOnUse">',
      '      <rect width="25" height="25" fill="url(#blueprint-grid-minor)"/>',
      `      <path d="M 25 0 L 0 0 0 25" fill="none" stroke="${palette.gridMajor}" stroke-width="0.2"/>`,
      '    </pattern>',
      '  </defs>'
    );
  }

  // Full sheet paper background
  lines.push(
    `  <rect id="sheet-background" x="0" y="0" width="${SHEET_W}" height="${SHEET_H}" fill="${palette.paperBg}"/>`
  );

  // ISO 5457 frame & zone markings
  lines.push(renderSheetFrame(palette));

  // Subtle quadrant layout dividers
  const dividerX = (LEFT_COL_RIGHT + RIGHT_COL_LEFT) * 0.5; // 161
  const dividerY = topRowBottom + ROW_GAP * 0.5;
  lines.push(
    '  <g id="quadrant-guides">',
    `    <line x1="${fmt(dividerX)}" y1="${INNER_TOP + 2}" x2="${fmt(dividerX)}" y2="${fmt(usableBottomY)}" stroke="${palette.quadrantRule}" stroke-width="0.18" stroke-dasharray="2.5 2"/>`,
    `    <line x1="${INNER_LEFT + 2}" y1="${fmt(dividerY)}" x2="${INNER_RIGHT - 2}" y2="${fmt(dividerY)}" stroke="${palette.quadrantRule}" stroke-width="0.18" stroke-dasharray="2.5 2"/>`,
    '  </g>'
  );

  // --- QUADRANT 1: TOP VIEW (XY) ---
  lines.push(
    '  <g id="view-top">',
    `    <text x="${LEFT_COL_LEFT}" y="${fmt(topRowTop + 2.8)}" fill="${palette.viewTitle}" font-family="${FONT_SANS}" font-size="2.5" font-weight="700" letter-spacing="0.08em">TOP VIEW</text>`,
    `    <text x="${LEFT_COL_LEFT + 19.5}" y="${fmt(topRowTop + 2.8)}" fill="${palette.viewSubtitle}" font-family="${FONT_MONO}" font-size="2.0">XY · ${escapeXml(chosenScale.label)}</text>`
  );
  if (bounds.valid && topHlr.stats.totalSegments > 0) {
    const mapTopX = (x: number) => orthoLeftX + (x - bounds.minX) * s;
    const mapTopY = (y: number) => topViewTopY + (bounds.maxY - y) * s;
    lines.push(renderHlrViewLines(topHlr, mapTopX, mapTopY, palette, showHiddenLines));
    if (showSectionView && sectionSlice) {
      lines.push(
        renderCuttingPlaneOnTopView({
          sectionAxis,
          cutCoord: sectionSlice.cutCoord,
          orthoLeftX,
          topViewTopY,
          scaledW: W * s,
          scaledD: D * s,
          topRowTop,
          topRowBottom,
          mapTopX,
          mapTopY,
          palette,
        })
      );
    }
    // W (horizontal above) & D (vertical left)
    lines.push(
      '    <g id="dims-top">',
      renderHorizontalDimension(orthoLeftX, orthoLeftX + W * s, topViewTopY, 'above', W, palette),
      renderVerticalDimension(topViewTopY, topViewTopY + D * s, orthoLeftX, 'left', D, palette),
      '    </g>'
    );
  }
  lines.push('  </g>');

  // --- QUADRANT 2: FRONT VIEW (XZ) — vertically aligned under TOP VIEW ---
  lines.push(
    '  <g id="view-front">',
    `    <text x="${LEFT_COL_LEFT}" y="${fmt(bottomRowTop + 2.8)}" fill="${palette.viewTitle}" font-family="${FONT_SANS}" font-size="2.5" font-weight="700" letter-spacing="0.08em">FRONT VIEW</text>`,
    `    <text x="${LEFT_COL_LEFT + 23.5}" y="${fmt(bottomRowTop + 2.8)}" fill="${palette.viewSubtitle}" font-family="${FONT_MONO}" font-size="2.0">XZ · ${escapeXml(chosenScale.label)}</text>`
  );
  if (bounds.valid && frontHlr.stats.totalSegments > 0) {
    const mapFrontX = (x: number) => orthoLeftX + (x - bounds.minX) * s;
    const mapFrontY = (z: number) => orthoFrontTopY + (bounds.maxZ - z) * s;
    lines.push(renderHlrViewLines(frontHlr, mapFrontX, mapFrontY, palette, showHiddenLines));
    // W (horizontal below) & H (vertical left)
    lines.push(
      '    <g id="dims-front">',
      renderHorizontalDimension(
        orthoLeftX,
        orthoLeftX + W * s,
        orthoFrontTopY + H * s,
        'below',
        W,
        palette
      ),
      renderVerticalDimension(
        orthoFrontTopY,
        orthoFrontTopY + H * s,
        orthoLeftX,
        'left',
        H,
        palette
      ),
      '    </g>'
    );
  }
  lines.push('  </g>');

  // --- QUADRANT 3: RIGHT VIEW (YZ) — horizontally aligned with FRONT VIEW, above Title Block / BOM ---
  lines.push(
    '  <g id="view-right">',
    `    <text x="${RIGHT_COL_LEFT}" y="${fmt(bottomRowTop + 2.8)}" fill="${palette.viewTitle}" font-family="${FONT_SANS}" font-size="2.5" font-weight="700" letter-spacing="0.08em">RIGHT VIEW</text>`,
    `    <text x="${RIGHT_COL_LEFT + 22.8}" y="${fmt(bottomRowTop + 2.8)}" fill="${palette.viewSubtitle}" font-family="${FONT_MONO}" font-size="2.0">YZ · ${escapeXml(chosenScale.label)}</text>`
  );
  if (bounds.valid && rightHlr.stats.totalSegments > 0) {
    const mapRightX = (y: number) => rightViewLeftX + (y - bounds.minY) * s;
    const mapRightY = (z: number) => orthoFrontTopY + (bounds.maxZ - z) * s;
    lines.push(renderHlrViewLines(rightHlr, mapRightX, mapRightY, palette, showHiddenLines));
    // D (horizontal below) & H (vertical right)
    lines.push(
      '    <g id="dims-right">',
      renderHorizontalDimension(
        rightViewLeftX,
        rightViewLeftX + D * s,
        orthoFrontTopY + H * s,
        'below',
        D,
        palette
      ),
      renderVerticalDimension(
        orthoFrontTopY,
        orthoFrontTopY + H * s,
        rightViewLeftX + D * s,
        'right',
        H,
        palette
      ),
      '    </g>'
    );
  }
  lines.push('  </g>');

  // --- QUADRANT 4: ISOMETRIC VIEW (3D) or AUTOMATIC SECTION A-A ---
  if (showSectionView) {
    const planeLabel = sectionSlice
      ? `${sectionAxis} = ${fmtDim(sectionSlice.cutCoord)} mm · ${secScaleNote}`
      : `${sectionAxis}-PLANE · ${secScaleNote}`;
    lines.push(
      '  <g id="view-section-aa">',
      `    <text x="${RIGHT_COL_LEFT}" y="${fmt(topRowTop + 2.8)}" fill="${palette.viewTitle}" font-family="${FONT_SANS}" font-size="2.5" font-weight="700" letter-spacing="0.08em">SECTION A-A</text>`,
      `    <text x="${RIGHT_COL_LEFT + 25.0}" y="${fmt(topRowTop + 2.8)}" fill="${palette.viewSubtitle}" font-family="${FONT_MONO}" font-size="2.0">${escapeXml(planeLabel)}</text>`
    );
    if (
      bounds.valid &&
      sectionSlice &&
      (sectionSlice.cutOutline.length > 0 || sectionSlice.backgroundEdges.length > 0)
    ) {
      const mapSecX = (u: number) => secLeftX + (u - sectionSlice.minX) * secScale;
      const mapSecY = (v: number) => secTopY + (sectionSlice.maxY - v) * secScale;
      lines.push(renderSectionGeometry(sectionSlice, mapSecX, mapSecY, palette));
    }
    lines.push('  </g>');
  } else {
    const triadCx = RIGHT_COL_RIGHT - 9.5;
    const triadCy = topRowBottom - 4.2;
    lines.push(
      '  <g id="view-isometric">',
      `    <text x="${RIGHT_COL_LEFT}" y="${fmt(topRowTop + 2.8)}" fill="${palette.viewTitle}" font-family="${FONT_SANS}" font-size="2.5" font-weight="700" letter-spacing="0.08em">ISOMETRIC VIEW</text>`,
      `    <text x="${RIGHT_COL_LEFT + 30.5}" y="${fmt(topRowTop + 2.8)}" fill="${palette.viewSubtitle}" font-family="${FONT_MONO}" font-size="2.0">3D · ${escapeXml(isoScaleNote)}</text>`
    );
    if (bounds.valid && isoHlr && isoHlr.stats.totalSegments > 0) {
      const mapIsoX = (u: number) => isoLeftX + (u - isoHlr.minX) * isoScale;
      const mapIsoY = (v: number) => isoTopY + (isoHlr.maxY - v) * isoScale;
      lines.push(renderHlrViewLines(isoHlr, mapIsoX, mapIsoY, palette, showHiddenLines));
      if (safeParts.length > 1) {
        lines.push(
          renderIsoBalloons({
            parts: safeParts,
            mapIsoX,
            mapIsoY,
            isoLeftX,
            isoTopY,
            isoScaledW,
            isoScaledH,
            topRowTop,
            topRowBottom,
            triadCx,
            triadCy,
            palette,
          })
        );
      }
    }
    lines.push(renderIsoTriad(triadCx, triadCy, palette));
    lines.push('  </g>');
  }

  // Graceful empty-state notice when no parts/geometry are present
  const hasIsoGeom = isoHlr ? isoHlr.stats.totalSegments > 0 : false;
  if (!bounds.valid || (topHlr.stats.totalSegments === 0 && !hasIsoGeom)) {
    lines.push(
      '  <g id="empty-state">',
      `    <text x="${fmt((INNER_LEFT + INNER_RIGHT) * 0.5)}" y="${fmt(dividerY - 2)}" text-anchor="middle" fill="${palette.viewSubtitle}" font-family="${FONT_MONO}" font-size="3.2" font-weight="600">NO SOLID GEOMETRY — BUILD A PART TO POPULATE ORTHOGRAPHIC VIEWS</text>`,
      '  </g>'
    );
  }

  // Bottom-left Engineering Notes strip
  lines.push(
    renderNotesBlock({
      partCount: safeParts.length,
      envelopeText,
      dfmReport,
      palette,
    })
  );

  // Bill of Materials (BOM) table above Title Block when parts.length > 1
  if (safeParts.length > 1) {
    lines.push(renderBomTable(safeParts, dfmReport, bomLayout, palette));
  }

  // Engineering Title Block (bottom-right)
  lines.push(
    renderTitleBlock({
      title,
      documentNumber,
      scaleLabel: chosenScale.label,
      envelopeText,
      volumeText,
      surfaceAreaText,
      materialText,
      massText,
      dateStr,
      palette,
    })
  );

  lines.push('</svg>');
  lines.push('');

  const svg = lines.join('\n');
  const hlrViews = isoHlr ? [topHlr, frontHlr, rightHlr, isoHlr] : [topHlr, frontHlr, rightHlr];
  const visibleEdges = hlrViews.reduce((acc, v) => acc + v.stats.visibleCount, 0);
  const hiddenEdges = hlrViews.reduce((acc, v) => acc + v.stats.hiddenCount, 0);
  const hlrMs = hlrViews.reduce((acc, v) => acc + v.stats.hlrMs, 0);

  return {
    filename: normalizeDrawingFilename(title),
    svg,
    data: TEXT_ENCODER.encode(svg),
    scaleLabel: chosenScale.label,
    scaleFactor: chosenScale.factor,
    hlrStats: {
      visibleEdges,
      hiddenEdges,
      hlrMs,
    },
    ...(sectionSlice
      ? {
          sectionStats: {
            axis: sectionAxis,
            cutCoord: sectionSlice.cutCoord,
            hatchLines: sectionSlice.hatchSegments.length,
            cutSegments: sectionSlice.cutOutline.length,
          },
        }
      : {}),
  };
}
