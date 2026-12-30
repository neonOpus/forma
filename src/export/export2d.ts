import type { TessellatedPart } from '../kernel/types';

export type ProjectionView = 'top' | 'front' | 'right';

export interface ProjectedSegment2D {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface ProjectedPart2D {
  id: string;
  name: string;
  color: string;
  segments: ProjectedSegment2D[];
}

export interface ProjectionBounds2D {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

export interface ProjectionResult2D {
  view: ProjectionView;
  parts: ProjectedPart2D[];
  bbox: ProjectionBounds2D;
  totalSegments: number;
}

export interface SvgExportOptions {
  /** Include subtle overall width × height dimension callouts (default: true) */
  includeAnnotations?: boolean;
  /** Physical margin around geometry in mm (defaults to adaptive 10–25mm when annotated, 5mm otherwise) */
  marginMm?: number;
  /** Geometry stroke width in mm (default: 0.25) */
  strokeWidthMm?: number;
}

export interface Export2DResult {
  filename: string;
  data: Uint8Array;
}

const TEXT_ENCODER = new TextEncoder();

/** 0.01 mm deduplication tolerance -> 100 units per mm */
const DEDUP_TOLERANCE_MM = 0.01;
const DEDUP_SCALE = 1 / DEDUP_TOLERANCE_MM;

/**
 * Project a 3D CAD point (Z-up, millimeters) into 2D orthographic coordinates (u, v)
 * where +u points right and +v points up.
 */
function projectPoint(x: number, y: number, z: number, view: ProjectionView): [number, number] {
  switch (view) {
    case 'top':
      return [x, y];
    case 'front':
      return [x, z];
    case 'right':
      return [y, z];
  }
}

function quantize(v: number): number {
  const q = Math.round(v * DEDUP_SCALE);
  return q === 0 ? 0 : q;
}

/**
 * Build a direction-independent canonical segment key at 0.01 mm tolerance.
 * Returns null for zero-length / degenerate projected segments (such as vertical edges in top view).
 */
function makeCanonicalSegmentKey(x1: number, y1: number, x2: number, y2: number): string | null {
  const qx1 = quantize(x1);
  const qy1 = quantize(y1);
  const qx2 = quantize(x2);
  const qy2 = quantize(y2);

  if (qx1 === qx2 && qy1 === qy2) {
    return null;
  }

  // Canonicalize direction so (a -> b) and (b -> a) produce the exact same key
  if (qx1 < qx2 || (qx1 === qx2 && qy1 <= qy2)) {
    return `${qx1},${qy1}|${qx2},${qy2}`;
  }
  return `${qx2},${qy2}|${qx1},${qy1}`;
}

/**
 * Project B-Rep edges (`EdgeMeta.points`) of all parts into a 1:1 millimeter 2D orthographic view,
 * removing zero-length projected edges and deduplicating overlapping segments within 0.01 mm.
 */
export function projectParts2D(
  parts: TessellatedPart[],
  view: ProjectionView = 'top'
): ProjectionResult2D {
  const seenSegments = new Set<string>();
  const projectedParts: ProjectedPart2D[] = [];

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let totalSegments = 0;

  for (let pIdx = 0; pIdx < parts.length; pIdx++) {
    const part = parts[pIdx];
    if (!part) continue;

    const segments: ProjectedSegment2D[] = [];
    const edges = Array.isArray(part.edges) ? part.edges : [];

    for (const edge of edges) {
      if (!edge || edge.edgeKind === 'seam' || !Array.isArray(edge.points) || edge.points.length < 6) {
        continue;
      }
      const pts = edge.points;
      const pointCount = Math.floor(pts.length / 3);

      for (let i = 0; i < pointCount - 1; i++) {
        const ax = pts[i * 3];
        const ay = pts[i * 3 + 1];
        const az = pts[i * 3 + 2];
        const bx = pts[(i + 1) * 3];
        const by = pts[(i + 1) * 3 + 1];
        const bz = pts[(i + 1) * 3 + 2];

        if (
          !Number.isFinite(ax) ||
          !Number.isFinite(ay) ||
          !Number.isFinite(az) ||
          !Number.isFinite(bx) ||
          !Number.isFinite(by) ||
          !Number.isFinite(bz)
        ) {
          continue;
        }

        const [x1, y1] = projectPoint(ax, ay, az, view);
        const [x2, y2] = projectPoint(bx, by, bz, view);

        const key = makeCanonicalSegmentKey(x1, y1, x2, y2);
        if (!key || seenSegments.has(key)) {
          continue;
        }

        seenSegments.add(key);
        segments.push({ x1, y1, x2, y2 });
        totalSegments++;

        if (x1 < minX) minX = x1;
        if (x2 < minX) minX = x2;
        if (y1 < minY) minY = y1;
        if (y2 < minY) minY = y2;
        if (x1 > maxX) maxX = x1;
        if (x2 > maxX) maxX = x2;
        if (y1 > maxY) maxY = y1;
        if (y2 > maxY) maxY = y2;
      }
    }

    const fallbackName = `Part ${pIdx + 1}`;
    const name = (part.name ?? '').trim() || (part.id ?? '').trim() || fallbackName;
    const id = (part.id ?? '').trim() || `part_${pIdx + 1}`;

    projectedParts.push({
      id,
      name,
      color: part.color || '#000000',
      segments,
    });
  }

  const hasGeometry = totalSegments > 0 && Number.isFinite(minX) && Number.isFinite(minY);
  const bbox: ProjectionBounds2D = hasGeometry
    ? {
        minX,
        minY,
        maxX,
        maxY,
        width: maxX - minX,
        height: maxY - minY,
      }
    : {
        minX: 0,
        minY: 0,
        maxX: 0,
        maxY: 0,
        width: 0,
        height: 0,
      };

  return {
    view,
    parts: projectedParts,
    bbox,
    totalSegments,
  };
}

function formatNumber(n: number, decimals = 4): string {
  if (!Number.isFinite(n)) return '0';
  const fixed = n.toFixed(decimals);
  const trimmed = fixed.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
  return trimmed === '-0' || trimmed === '' ? '0' : trimmed;
}

function formatDimension(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const fixed = n.toFixed(2);
  const trimmed = fixed.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
  return trimmed === '-0' || trimmed === '' ? '0' : trimmed;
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

function sanitizeXmlId(raw: string, fallbackIndex: number): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || String(fallbackIndex + 1);
}

function viewLabel(view: ProjectionView): string {
  switch (view) {
    case 'top':
      return 'TOP (XY)';
    case 'front':
      return 'FRONT (XZ)';
    case 'right':
      return 'RIGHT (YZ)';
  }
}

function normalize2dFilename(
  baseFilename: string | undefined,
  view: ProjectionView,
  ext: 'svg' | 'dxf'
): string {
  const raw = (baseFilename ?? '').trim() || 'forma-model';
  const safe = raw.replace(/[/\\:*?"<>|]/g, '_');
  const suffixRe = new RegExp(`\\.${ext}$`, 'i');
  if (suffixRe.test(safe)) {
    return safe;
  }
  return `${safe}-${view}.${ext}`;
}

/**
 * Export a 1:1 physical millimeter 2D orthographic SVG projection of B-Rep edges,
 * suitable for laser cutting, CNC routing, and 2D engineering review.
 */
export function exportPartsToSVG(
  parts: TessellatedPart[],
  view: ProjectionView = 'top',
  baseFilename?: string,
  options: SvgExportOptions = {}
): Export2DResult {
  const projection = projectParts2D(parts, view);
  const { bbox, totalSegments } = projection;

  const includeAnnotations = options.includeAnnotations ?? true;
  const strokeWidth =
    typeof options.strokeWidthMm === 'number' &&
    Number.isFinite(options.strokeWidthMm) &&
    options.strokeWidthMm > 0
      ? options.strokeWidthMm
      : 0.25;

  const maxDim = Math.max(bbox.width, bbox.height);
  const defaultMargin = includeAnnotations
    ? Math.max(10, Math.round(Math.min(25, Math.max(10, maxDim * 0.15)) * 100) / 100)
    : 5;
  const margin =
    typeof options.marginMm === 'number' &&
    Number.isFinite(options.marginMm) &&
    options.marginMm >= 0
      ? options.marginMm
      : defaultMargin;

  const canvasWidth = bbox.width + margin * 2;
  const canvasHeight = bbox.height + margin * 2;
  const safeCanvasWidth = canvasWidth > 0 ? canvasWidth : 20;
  const safeCanvasHeight = canvasHeight > 0 ? canvasHeight : 20;

  const wStr = formatNumber(safeCanvasWidth);
  const hStr = formatNumber(safeCanvasHeight);
  const partWStr = formatDimension(bbox.width);
  const partHStr = formatDimension(bbox.height);
  const label = viewLabel(view);
  const titleBase = (baseFilename ?? 'forma-model').trim() || 'forma-model';

  // Map 2D CAD coordinates (u, v) to SVG (x, y) with Y flipped so +v (+Y or +Z) points UP
  const toSvgX = (u: number): number => u - bbox.minX + margin;
  const toSvgY = (v: number): number => bbox.maxY - v + margin;

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<!-- Generated by Forma CAD | View: ${label} | Scale: 1:1 mm | Overall: ${partWStr} x ${partHStr} mm | Parts: ${projection.parts.length} | Edges: ${totalSegments} -->`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${wStr}mm" height="${hStr}mm" viewBox="0 0 ${wStr} ${hStr}">`,
    `  <title>${escapeXml(`${titleBase} - ${label} (${partWStr} × ${partHStr} mm)`)}</title>`,
    `  <desc>1:1 millimeter orthographic ${label} projection (${partWStr} mm × ${partHStr} mm, ${totalSegments} deduplicated edge segments)</desc>`,
  ];

  const usedGroupIds = new Set<string>();
  const strokeWidthStr = formatNumber(strokeWidth);

  for (let i = 0; i < projection.parts.length; i++) {
    const part = projection.parts[i];
    if (part.segments.length === 0) continue;

    let groupId = `part_${sanitizeXmlId(part.id || part.name, i)}`;
    if (usedGroupIds.has(groupId)) {
      let suffix = 2;
      while (usedGroupIds.has(`${groupId}_${suffix}`)) suffix++;
      groupId = `${groupId}_${suffix}`;
    }
    usedGroupIds.add(groupId);

    lines.push(
      `  <g id="${groupId}" data-name="${escapeXml(part.name)}" data-color="${escapeXml(part.color)}" fill="none" stroke="#000000" stroke-width="${strokeWidthStr}" stroke-linecap="round" stroke-linejoin="round">`
    );
    for (const seg of part.segments) {
      const x1 = formatNumber(toSvgX(seg.x1));
      const y1 = formatNumber(toSvgY(seg.y1));
      const x2 = formatNumber(toSvgX(seg.x2));
      const y2 = formatNumber(toSvgY(seg.y2));
      lines.push(`    <line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`);
    }
    lines.push('  </g>');
  }

  // Optional subtle overall width × height dimension annotations using <path> + <text>
  // so geometry <line> elements remain strictly the projected B-Rep edges.
  if (includeAnnotations && totalSegments > 0) {
    const left = margin;
    const right = margin + bbox.width;
    const top = margin;
    const bottom = margin + bbox.height;
    const offset = Math.max(3, Math.min(8, margin * 0.4));
    const tick = Math.max(0.8, Math.min(2, offset * 0.35));
    const fontSize = Math.max(2.2, Math.min(4.5, margin * 0.25));
    const dimStroke = formatNumber(Math.min(0.18, strokeWidth * 0.7));
    const fontSizeStr = formatNumber(fontSize, 2);

    lines.push(
      `  <g id="dimensions" fill="#64748B" stroke="#64748B" stroke-width="${dimStroke}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="${fontSizeStr}">`
    );

    // Subtle view label in top-left margin
    lines.push(
      `    <text x="${formatNumber(left)}" y="${formatNumber(Math.max(fontSize + 1, top - offset * 0.6))}" stroke="none">${escapeXml(`${label} · 1:1 mm`)}</text>`
    );

    // Horizontal overall width dimension along bottom
    if (bbox.width > DEDUP_TOLERANCE_MM) {
      const dimY = bottom + offset;
      const extStart = bottom + offset * 0.25;
      const extEnd = dimY + tick;
      const midX = (left + right) / 2;
      const textY = dimY + fontSize * 1.15;

      const dWidth = [
        `M ${formatNumber(left)} ${formatNumber(extStart)} L ${formatNumber(left)} ${formatNumber(extEnd)}`,
        `M ${formatNumber(right)} ${formatNumber(extStart)} L ${formatNumber(right)} ${formatNumber(extEnd)}`,
        `M ${formatNumber(left)} ${formatNumber(dimY)} L ${formatNumber(right)} ${formatNumber(dimY)}`,
      ].join(' ');
      lines.push(`    <path d="${dWidth}" fill="none"/>`);
      lines.push(
        `    <text x="${formatNumber(midX)}" y="${formatNumber(textY)}" text-anchor="middle" stroke="none">${partWStr} mm</text>`
      );
    }

    // Vertical overall height dimension along right
    if (bbox.height > DEDUP_TOLERANCE_MM) {
      const dimX = right + offset;
      const extStart = right + offset * 0.25;
      const extEnd = dimX + tick;
      const midY = (top + bottom) / 2;
      const textX = dimX + fontSize * 1.15;

      const dHeight = [
        `M ${formatNumber(extStart)} ${formatNumber(top)} L ${formatNumber(extEnd)} ${formatNumber(top)}`,
        `M ${formatNumber(extStart)} ${formatNumber(bottom)} L ${formatNumber(extEnd)} ${formatNumber(bottom)}`,
        `M ${formatNumber(dimX)} ${formatNumber(top)} L ${formatNumber(dimX)} ${formatNumber(bottom)}`,
      ].join(' ');
      lines.push(`    <path d="${dHeight}" fill="none"/>`);
      lines.push(
        `    <text x="${formatNumber(textX)}" y="${formatNumber(midY)}" text-anchor="middle" stroke="none" transform="rotate(-90 ${formatNumber(textX)} ${formatNumber(midY)})">${partHStr} mm</text>`
      );
    }

    lines.push('  </g>');
  }

  lines.push('</svg>');
  lines.push('');

  return {
    filename: normalize2dFilename(baseFilename, view, 'svg'),
    data: TEXT_ENCODER.encode(lines.join('\n')),
  };
}

/** Standard AutoCAD Color Index (ACI) reference palette for DXF layers */
const ACI_PALETTE: Array<{ aci: number; r: number; g: number; b: number }> = [
  { aci: 1, r: 255, g: 0, b: 0 }, // Red
  { aci: 2, r: 255, g: 255, b: 0 }, // Yellow
  { aci: 3, r: 0, g: 255, b: 0 }, // Green
  { aci: 4, r: 0, g: 255, b: 255 }, // Cyan
  { aci: 5, r: 0, g: 0, b: 255 }, // Blue
  { aci: 6, r: 255, g: 0, b: 255 }, // Magenta
  { aci: 7, r: 255, g: 255, b: 255 }, // White/Black
  { aci: 8, r: 128, g: 128, b: 128 }, // Dark gray
  { aci: 9, r: 192, g: 192, b: 192 }, // Light gray
  { aci: 30, r: 255, g: 127, b: 0 }, // Orange
];

function parseHexRgb(color: string | undefined): [number, number, number] | null {
  if (!color) return null;
  const trimmed = color.trim();
  const hexMatch = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(trimmed);
  if (hexMatch) {
    const h = hexMatch[1];
    if (h.length === 3) {
      return [
        parseInt(h[0] + h[0], 16),
        parseInt(h[1] + h[1], 16),
        parseInt(h[2] + h[2], 16),
      ];
    }
    return [
      parseInt(h.slice(0, 2), 16),
      parseInt(h.slice(2, 4), 16),
      parseInt(h.slice(4, 6), 16),
    ];
  }
  const rgbMatch = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)/i.exec(trimmed);
  if (rgbMatch) {
    return [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])];
  }
  return null;
}

function colorToAci(color: string | undefined): number {
  const rgb = parseHexRgb(color);
  if (!rgb) return 7;
  const [r, g, b] = rgb;

  let bestAci = 7;
  let bestDist = Infinity;
  for (const entry of ACI_PALETTE) {
    const dr = r - entry.r;
    const dg = g - entry.g;
    const db = b - entry.b;
    const dist = dr * dr + dg * dg + db * db;
    if (dist < bestDist) {
      bestDist = dist;
      bestAci = entry.aci;
    }
  }
  return bestAci;
}

/**
 * Sanitize a part name into an AutoCAD R12/2000-compliant DXF layer name
 * (ASCII alphanumeric + underscore/hyphen, max 31 characters).
 */
function sanitizeDxfLayerName(name: string, fallbackIndex: number): string {
  const cleaned = name
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 31);
  if (!cleaned || cleaned === '0') {
    return `PART_${fallbackIndex + 1}`;
  }
  return cleaned;
}

function formatDxfFloat(n: number): string {
  if (!Number.isFinite(n)) return '0.0';
  const fixed = n.toFixed(6);
  const trimmed = fixed.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '.0');
  return trimmed === '-0.0' || trimmed === '-0' ? '0.0' : trimmed;
}

/**
 * Export a 1:1 millimeter ASCII AutoCAD R12/2000-compatible DXF projection of B-Rep edges
 * with `$INSUNITS = 4` (millimeters), per-part layers, and deduplicated `LINE` entities.
 */
export function exportPartsToDXF(
  parts: TessellatedPart[],
  view: ProjectionView = 'top',
  baseFilename?: string
): Export2DResult {
  const projection = projectParts2D(parts, view);
  const { bbox } = projection;

  // Assign unique, valid DXF layer names per part
  const usedLayers = new Set<string>(['0']);
  const partLayers: Array<{
    layerName: string;
    aci: number;
    segments: ProjectedSegment2D[];
  }> = [];

  for (let i = 0; i < projection.parts.length; i++) {
    const part = projection.parts[i];
    const baseLayer = sanitizeDxfLayerName(part.name || part.id, i);
    let layerName = baseLayer;
    let suffix = 2;
    while (usedLayers.has(layerName.toUpperCase())) {
      const tag = `_${suffix++}`;
      layerName = `${baseLayer.slice(0, 31 - tag.length)}${tag}`;
    }
    usedLayers.add(layerName.toUpperCase());

    partLayers.push({
      layerName,
      aci: colorToAci(part.color),
      segments: part.segments,
    });
  }

  const out: string[] = [];
  const pair = (code: number, value: string | number) => {
    out.push(String(code), String(value));
  };

  // --- HEADER SECTION ---
  pair(0, 'SECTION');
  pair(2, 'HEADER');
  pair(9, '$ACADVER');
  pair(1, 'AC1009'); // AutoCAD R12 — universally supported without handle/OBJECTS boilerplate
  pair(9, '$INSUNITS');
  pair(70, 4); // 4 = Millimeters
  pair(9, '$MEASUREMENT');
  pair(70, 1); // 1 = Metric
  pair(9, '$EXTMIN');
  pair(10, formatDxfFloat(bbox.minX));
  pair(20, formatDxfFloat(bbox.minY));
  pair(30, '0.0');
  pair(9, '$EXTMAX');
  pair(10, formatDxfFloat(bbox.maxX));
  pair(20, formatDxfFloat(bbox.maxY));
  pair(30, '0.0');
  pair(0, 'ENDSEC');

  // --- TABLES SECTION (LTYPE + LAYER) ---
  pair(0, 'SECTION');
  pair(2, 'TABLES');

  // LTYPE table
  pair(0, 'TABLE');
  pair(2, 'LTYPE');
  pair(70, 1);
  pair(0, 'LTYPE');
  pair(2, 'CONTINUOUS');
  pair(70, 0);
  pair(3, 'Solid line');
  pair(72, 65);
  pair(73, 0);
  pair(40, '0.0');
  pair(0, 'ENDTAB');

  // LAYER table (default layer "0" + one layer per part)
  pair(0, 'TABLE');
  pair(2, 'LAYER');
  pair(70, 1 + partLayers.length);

  pair(0, 'LAYER');
  pair(2, '0');
  pair(70, 0);
  pair(62, 7);
  pair(6, 'CONTINUOUS');

  for (const pl of partLayers) {
    pair(0, 'LAYER');
    pair(2, pl.layerName);
    pair(70, 0);
    pair(62, pl.aci);
    pair(6, 'CONTINUOUS');
  }
  pair(0, 'ENDTAB');
  pair(0, 'ENDSEC');

  // --- ENTITIES SECTION ---
  pair(0, 'SECTION');
  pair(2, 'ENTITIES');

  for (const pl of partLayers) {
    for (const seg of pl.segments) {
      pair(0, 'LINE');
      pair(8, pl.layerName);
      pair(10, formatDxfFloat(seg.x1));
      pair(20, formatDxfFloat(seg.y1));
      pair(30, '0.0');
      pair(11, formatDxfFloat(seg.x2));
      pair(21, formatDxfFloat(seg.y2));
      pair(31, '0.0');
    }
  }

  pair(0, 'ENDSEC');
  pair(0, 'EOF');

  return {
    filename: normalize2dFilename(baseFilename, view, 'dxf'),
    data: TEXT_ENCODER.encode(`${out.join('\n')}\n`),
  };
}
