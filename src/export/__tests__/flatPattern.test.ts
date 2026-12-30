import { describe, expect, it } from 'vitest';
import { CAD_PRESETS } from '../../examples/presets';
import { computeSheetMetalFlatPattern } from '../../kernel/proOps';
import {
  computeFlatPatternGeometry,
  detectSheetMetalParts,
  exportFlatPatternDXF,
  exportFlatPatternSVG,
} from '../flatPattern';

interface ParsedDxfEntity {
  type: string;
  layer?: string;
  linetype?: string;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  text?: string;
}

function parseDxfEntities(dxf: string): ParsedDxfEntity[] {
  const lines = dxf.trim().split(/\r?\n/);
  const entities: ParsedDxfEntity[] = [];
  let inEntities = false;
  let current: ParsedDxfEntity | null = null;

  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = Number(lines[i].trim());
    const val = lines[i + 1].trim();

    if (code === 0 && val === 'SECTION') {
      const nextCode = Number(lines[i + 2]?.trim());
      const nextVal = lines[i + 3]?.trim();
      if (nextCode === 2 && nextVal === 'ENTITIES') {
        inEntities = true;
        i += 2;
      }
      continue;
    }

    if (inEntities && code === 0 && val === 'ENDSEC') {
      if (current) entities.push(current);
      current = null;
      inEntities = false;
      continue;
    }

    if (!inEntities) continue;

    if (code === 0) {
      if (current) entities.push(current);
      current = { type: val };
      continue;
    }

    if (!current) continue;
    if (code === 8) current.layer = val;
    else if (code === 6) current.linetype = val;
    else if (code === 10) current.x1 = Number(val);
    else if (code === 20) current.y1 = Number(val);
    else if (code === 11) current.x2 = Number(val);
    else if (code === 21) current.y2 = Number(val);
    else if (code === 1) current.text = val;
  }

  return entities;
}

describe('Sheet-Metal Flat Pattern Detection & Fabrication Export', () => {
  it('detects sheet_metal() inside the built-in sheet-metal-bracket preset with exact params', () => {
    const preset = CAD_PRESETS.find((p) => p.id === 'sheet-metal-bracket');
    expect(preset).toBeDefined();

    const detected = detectSheetMetalParts(preset!.code);
    expect(detected).toHaveLength(1);
    expect(detected[0].partName).toBe('bracket');

    const fp = detected[0].flatPattern;
    const expected = computeSheetMetalFlatPattern(2, 68, 44, 18, 3, 'U', 0.42);
    expect(fp.sides).toBe('U');
    expect(fp.thicknessMm).toBe(2);
    expect(fp.baseWidthMm).toBe(68);
    expect(fp.baseDepthMm).toBe(44);
    expect(fp.flangeHeightMm).toBe(18);
    expect(fp.bendRadiusMm).toBe(3);
    expect(fp.bendAllowanceMm).toBeCloseTo(expected.bendAllowanceMm, 6);
    expect(fp.bendDeductionMm).toBeCloseTo(expected.bendDeductionMm, 6);
    expect(fp.flatWidthMm).toBeCloseTo(expected.flatWidthMm, 6);
    expect(fp.flatDepthMm).toBeCloseTo(44, 6);
  });

  it('evaluates param arithmetic & let expressions when detecting sheet_metal() parts', () => {
    const src = `
      param t = 1.5mm
      param w = 80mm
      param d = 60mm
      let h = 10mm + 6mm
      let r = t * 2
      part cover_tray = sheet_metal(thickness: t, base_w: w, base_d: d, flange_h: h, bend_r: r, sides: "tray")
      part side_clip = sheet_metal(thickness: 2mm, base_w: 50mm, base_d: 30mm, flange_h: 14mm, sides: "L")
    `;
    const detected = detectSheetMetalParts(src);
    expect(detected).toHaveLength(2);
    expect(detected[0].partName).toBe('cover_tray');
    expect(detected[0].flatPattern.sides).toBe('tray');
    expect(detected[0].flatPattern.flangeHeightMm).toBe(16);
    expect(detected[0].flatPattern.bendRadiusMm).toBe(3);
    expect(detected[0].flatPattern.bendCount).toBe(4);

    expect(detected[1].partName).toBe('side_clip');
    expect(detected[1].flatPattern.sides).toBe('L');
    expect(detected[1].flatPattern.bendCount).toBe(1);
  });

  it('returns an empty array for non-sheet-metal designs and detects standalone let declarations', () => {
    expect(detectSheetMetalParts(`part b = box(40mm, 40mm, 10mm)\n`)).toEqual([]);

    const letOnly = `let channel = sheet_metal(thickness: 2mm, base_w: 60mm, base_d: 40mm, flange_h: 20mm, sides: "U")\n`;
    const detected = detectSheetMetalParts(letOnly);
    expect(detected).toHaveLength(1);
    expect(detected[0].partName).toBe('channel');
    expect(detected[0].flatPattern.bendRadiusMm).toBe(3); // default thickness * 1.5
  });

  it('computes exact L-bracket 4-vertex rectangle and 1 vertical bend centerline', () => {
    const fp = computeSheetMetalFlatPattern(2, 60, 40, 18, 3, 'L', 0.42);
    const drawing = computeFlatPatternGeometry(fp);

    expect(drawing.outlineLoops).toHaveLength(1);
    expect(drawing.outlineLoops[0]).toHaveLength(4);
    expect(drawing.boundsMm.width).toBeCloseTo(fp.flatWidthMm, 6);
    expect(drawing.boundsMm.height).toBeCloseTo(40, 6);

    expect(drawing.bendLines).toHaveLength(1);
    const bend = drawing.bendLines[0];
    const expectedBendX = -fp.flatWidthMm / 2 + (fp.flangeHeightMm - fp.bendDeductionMm / 2);
    expect(bend.start[0]).toBeCloseTo(expectedBendX, 6);
    expect(bend.end[0]).toBeCloseTo(expectedBendX, 6);
    expect(bend.start[1]).toBeCloseTo(-20, 6);
    expect(bend.end[1]).toBeCloseTo(20, 6);
    expect(bend.angleDeg).toBe(90);
    expect(bend.direction).toBe('UP');
    expect(bend.radiusMm).toBe(3);
  });

  it('computes exact U-channel 4-vertex rectangle and 2 symmetric vertical bend centerlines', () => {
    const fp = computeSheetMetalFlatPattern(2, 68, 44, 18, 3, 'U', 0.42);
    const drawing = computeFlatPatternGeometry(fp);

    expect(drawing.outlineLoops).toHaveLength(1);
    expect(drawing.outlineLoops[0]).toHaveLength(4);
    expect(drawing.bendLines).toHaveLength(2);

    const expectedOffsetX = fp.flatWidthMm / 2 - (fp.flangeHeightMm - fp.bendDeductionMm / 2);
    expect(drawing.bendLines[0].start[0]).toBeCloseTo(-expectedOffsetX, 6);
    expect(drawing.bendLines[0].end[0]).toBeCloseTo(-expectedOffsetX, 6);
    expect(drawing.bendLines[1].start[0]).toBeCloseTo(expectedOffsetX, 6);
    expect(drawing.bendLines[1].end[0]).toBeCloseTo(expectedOffsetX, 6);
    expect(drawing.bendLines[0].start[1]).toBeCloseTo(-22, 6);
    expect(drawing.bendLines[0].end[1]).toBeCloseTo(22, 6);
  });

  it('computes an exact 12-vertex cross-shaped press-brake polygon with 4 bend lines for tray', () => {
    const fp = computeSheetMetalFlatPattern(1.5, 80, 60, 16, 2.25, 'tray', 0.42);
    const drawing = computeFlatPatternGeometry(fp);

    expect(drawing.outlineLoops).toHaveLength(1);
    const cross = drawing.outlineLoops[0];
    expect(cross).toHaveLength(12);

    // Check bounding box matches exact unfolded flatWidthMm × flatDepthMm
    const xs = cross.map(([x]) => x);
    const ys = cross.map(([, y]) => y);
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(fp.flatWidthMm, 6);
    expect(Math.max(...ys) - Math.min(...ys)).toBeCloseTo(fp.flatDepthMm, 6);

    // Verify exact cross area via shoelace formula = flatW*flatD - 4 * flangeLeg^2
    let twiceArea = 0;
    for (let i = 0; i < cross.length; i++) {
      const [x1, y1] = cross[i];
      const [x2, y2] = cross[(i + 1) % cross.length];
      twiceArea += x1 * y2 - x2 * y1;
    }
    const flangeLeg = fp.flangeHeightMm - fp.bendDeductionMm / 2;
    const expectedCrossArea = fp.flatWidthMm * fp.flatDepthMm - 4 * flangeLeg * flangeLeg;
    expect(twiceArea / 2).toBeCloseTo(expectedCrossArea, 5);

    // Verify 4 bend lines (2 vertical + 2 horizontal bounding the base floor)
    expect(drawing.bendLines).toHaveLength(4);
    const verticalBends = drawing.bendLines.filter(
      (b) => Math.abs(b.start[0] - b.end[0]) < 1e-6
    );
    const horizontalBends = drawing.bendLines.filter(
      (b) => Math.abs(b.start[1] - b.end[1]) < 1e-6
    );
    expect(verticalBends).toHaveLength(2);
    expect(horizontalBends).toHaveLength(2);

    const xInner = fp.flatWidthMm / 2 - flangeLeg;
    const yInner = fp.flatDepthMm / 2 - flangeLeg;
    expect(Math.abs(verticalBends[0].start[0])).toBeCloseTo(xInner, 6);
    expect(Math.abs(horizontalBends[0].start[1])).toBeCloseTo(yInner, 6);
  });

  it('exports a valid 1:1 mm engineering SVG with cut outline, dashed bends, labels, and title block', () => {
    const fp = computeSheetMetalFlatPattern(2, 68, 44, 18, 3, 'U', 0.42);
    const { filename, svg } = exportFlatPatternSVG(fp, 'bracket');

    expect(filename).toBe('bracket-flat-pattern.svg');
    expect(svg).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(svg).toMatch(/<svg[^>]+width="[0-9.]+mm"\s+height="[0-9.]+mm"\s+viewBox="0 0 [0-9.]+ [0-9.]+"/);
    expect(svg).toContain('id="cut-outline"');
    expect(svg).toContain('stroke="#0f172a"');
    expect(svg).toContain('id="bend-lines"');
    expect(svg).toContain('stroke="#d97706"');
    expect(svg).toContain('stroke-dasharray="4 2.5"');
    expect(svg).toContain('UP 90° R=3mm');
    expect(svg).toContain('K=0.42');
    expect(svg).toContain(`BA=${fp.bendAllowanceMm.toFixed(2)}mm`);
    expect(svg).toContain(`BD=${fp.bendDeductionMm.toFixed(2)}mm`);
    expect(svg).toContain('t=2mm');
    expect(svg).toContain(`${fp.flatWidthMm.toFixed(2)} mm`);
    expect(svg).toContain('44 mm');
    expect(svg).toContain('</svg>');

    // Exactly 2 dashed bend <line> elements for U-channel
    const bendLinesMatch = svg.match(/<g id="bend-lines"[\s\S]*?<\/g>/);
    expect(bendLinesMatch).not.toBeNull();
    expect(bendLinesMatch![0].match(/<line /g)).toHaveLength(2);
  });

  it('exports a 1:1 mm SVG for tray containing all 4 dashed bend lines and 12-vertex cross path', () => {
    const fp = computeSheetMetalFlatPattern(1.5, 80, 60, 16, 2.25, 'tray', 0.42);
    const { filename, svg } = exportFlatPatternSVG(fp, 'enclosure_tray');

    expect(filename).toBe('enclosure_tray-flat-pattern.svg');
    const bendLinesMatch = svg.match(/<g id="bend-lines"[\s\S]*?<\/g>/);
    expect(bendLinesMatch).not.toBeNull();
    expect(bendLinesMatch![0].match(/<line /g)).toHaveLength(4);

    // Cut outline path should have 1 M command + 11 L commands = 12 vertices
    const cutMatch = svg.match(/<g id="cut-outline"[\s\S]*?<path d="([^"]+)"/);
    expect(cutMatch).not.toBeNull();
    const pathData = cutMatch![1];
    expect(pathData.match(/\bM\b/g)).toHaveLength(1);
    expect(pathData.match(/\bL\b/g)).toHaveLength(11);
    expect(pathData.trim().endsWith('Z')).toBe(true);
  });

  it('exports valid AutoCAD R12 ASCII DXF with $INSUNITS=4 and CUT_OUTLINE, BEND_LINES, ANNOTATIONS layers', () => {
    const fp = computeSheetMetalFlatPattern(2, 68, 44, 18, 3, 'U', 0.42);
    const { filename, dxf } = exportFlatPatternDXF(fp, 'bracket');

    expect(filename).toBe('bracket-flat-pattern.dxf');
    expect(dxf).toContain('SECTION\n2\nHEADER');
    expect(dxf).toContain('$ACADVER\n1\nAC1009');
    expect(dxf).toContain('$INSUNITS\n70\n4');
    expect(dxf).toContain('SECTION\n2\nTABLES');
    expect(dxf).toContain('2\nCUT_OUTLINE\n70\n0\n62\n7\n6\nCONTINUOUS');
    expect(dxf).toContain('2\nBEND_LINES\n70\n0\n62\n2\n6\nDASHED');
    expect(dxf).toContain('2\nANNOTATIONS\n70\n0\n62\n3\n6\nCONTINUOUS');
    expect(dxf.trimEnd().endsWith('0\nEOF')).toBe(true);

    const entities = parseDxfEntities(dxf);
    const cutLines = entities.filter((e) => e.type === 'LINE' && e.layer === 'CUT_OUTLINE');
    const bendLines = entities.filter((e) => e.type === 'LINE' && e.layer === 'BEND_LINES');
    const annotations = entities.filter((e) => e.type === 'TEXT' && e.layer === 'ANNOTATIONS');

    // U-channel: 4 rectangle perimeter edges, 2 bend centerlines, 2 bend texts + 1 summary text
    expect(cutLines).toHaveLength(4);
    expect(bendLines).toHaveLength(2);
    expect(annotations).toHaveLength(3);
    expect(bendLines.every((b) => b.linetype === 'DASHED')).toBe(true);
    expect(annotations.some((a) => a.text?.includes('UP 90 DEG R=3mm'))).toBe(true);
    expect(annotations.some((a) => a.text?.includes('BLANK:'))).toBe(true);
  });

  it('exports exact 12 CUT_OUTLINE LINE entities and 4 BEND_LINES LINE entities in tray DXF', () => {
    const fp = computeSheetMetalFlatPattern(1.5, 80, 60, 16, 2.25, 'tray', 0.42);
    const { dxf } = exportFlatPatternDXF(fp, 'tray_housing');

    const entities = parseDxfEntities(dxf);
    const cutLines = entities.filter((e) => e.type === 'LINE' && e.layer === 'CUT_OUTLINE');
    const bendLines = entities.filter((e) => e.type === 'LINE' && e.layer === 'BEND_LINES');
    const annotations = entities.filter((e) => e.type === 'TEXT' && e.layer === 'ANNOTATIONS');

    expect(cutLines).toHaveLength(12);
    expect(bendLines).toHaveLength(4);
    expect(annotations).toHaveLength(5); // 4 bend labels + 1 blank summary

    // Verify all DXF coordinates span exact unfolded dimensions
    const allX = cutLines.flatMap((l) => [l.x1!, l.x2!]);
    const allY = cutLines.flatMap((l) => [l.y1!, l.y2!]);
    expect(Math.max(...allX) - Math.min(...allX)).toBeCloseTo(fp.flatWidthMm, 4);
    expect(Math.max(...allY) - Math.min(...allY)).toBeCloseTo(fp.flatDepthMm, 4);
  });

  it('supports L-bracket DXF export with 4 CUT_OUTLINE segments and 1 BEND_LINES segment', () => {
    const fp = computeSheetMetalFlatPattern(2, 60, 40, 18, 3, 'L', 0.42);
    const { dxf } = exportFlatPatternDXF(fp, 'l_bracket');

    const entities = parseDxfEntities(dxf);
    const cutLines = entities.filter((e) => e.type === 'LINE' && e.layer === 'CUT_OUTLINE');
    const bendLines = entities.filter((e) => e.type === 'LINE' && e.layer === 'BEND_LINES');

    expect(cutLines).toHaveLength(4);
    expect(bendLines).toHaveLength(1);

    const expectedBendX = -fp.flatWidthMm / 2 + (fp.flangeHeightMm - fp.bendDeductionMm / 2);
    expect(bendLines[0].x1).toBeCloseTo(expectedBendX, 4);
    expect(bendLines[0].x2).toBeCloseTo(expectedBendX, 4);
  });
});
