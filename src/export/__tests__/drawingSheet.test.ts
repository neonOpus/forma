import { describe, expect, it } from 'vitest';
import { analyzeDfm } from '../../analysis/dfm';
import type { EdgeMeta, TessellatedPart } from '../../kernel/types';
import { generateDrawingSheet, type DrawingTheme } from '../drawingSheet';
import { classifyProjectedEdgesHlr, slicePartsForSectionView } from '../hlr';

const TEXT_DECODER = new TextDecoder();

/**
 * Helper to create a valid closed TessellatedPart representing an axis-aligned box
 * [x0, x1] × [y0, y1] × [z0, z1] with 8 vertices, 12 outward triangles, and all 12 B-Rep edges.
 */
function makeBoxPart(
  id: string,
  name: string,
  min: [number, number, number],
  max: [number, number, number],
  color = '#3b82f6',
  material?: string
): TessellatedPart {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  const w = x1 - x0;
  const d = y1 - y0;
  const h = z1 - z0;

  const positions = new Float32Array([
    x0, y0, z0, // 0
    x1, y0, z0, // 1
    x1, y1, z0, // 2
    x0, y1, z0, // 3
    x0, y0, z1, // 4
    x1, y0, z1, // 5
    x1, y1, z1, // 6
    x0, y1, z1, // 7
  ]);

  const normals = new Float32Array(positions.length);

  const indices = new Uint32Array([
    0, 3, 2, 0, 2, 1, // Bottom (-Z)
    4, 5, 6, 4, 6, 7, // Top (+Z)
    0, 1, 5, 0, 5, 4, // Front (-Y)
    2, 3, 7, 2, 7, 6, // Back (+Y)
    0, 4, 7, 0, 7, 3, // Left (-X)
    1, 2, 6, 1, 6, 5, // Right (+X)
  ]);

  const triangleFaceIds = new Int32Array([0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5]);

  const makeEdge = (
    index: number,
    a: [number, number, number],
    b: [number, number, number]
  ): EdgeMeta => ({
    index,
    points: [a[0], a[1], a[2], b[0], b[1], b[2]],
    midpoint: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2],
    length: Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]),
    geomType: 'LINE',
  });

  const edges: EdgeMeta[] = [
    // Bottom loop (z = z0)
    makeEdge(0, [x0, y0, z0], [x1, y0, z0]),
    makeEdge(1, [x1, y0, z0], [x1, y1, z0]),
    makeEdge(2, [x1, y1, z0], [x0, y1, z0]),
    makeEdge(3, [x0, y1, z0], [x0, y0, z0]),
    // Top loop (z = z1, reversed direction to also verify deduplication)
    makeEdge(4, [x1, y0, z1], [x0, y0, z1]),
    makeEdge(5, [x1, y1, z1], [x1, y0, z1]),
    makeEdge(6, [x0, y1, z1], [x1, y1, z1]),
    makeEdge(7, [x0, y0, z1], [x0, y1, z1]),
    // Vertical pillars
    makeEdge(8, [x0, y0, z0], [x0, y0, z1]),
    makeEdge(9, [x1, y0, z0], [x1, y0, z1]),
    makeEdge(10, [x1, y1, z0], [x1, y1, z1]),
    makeEdge(11, [x0, y1, z0], [x0, y1, z1]),
  ];

  return {
    id,
    name,
    color,
    opacity: 1,
    material,
    positions,
    normals,
    indices,
    triangleFaceIds,
    faces: [],
    edges,
    bbox: {
      min: [x0, y0, z0],
      max: [x1, y1, z1],
      size: [w, d, h],
    },
    volumeMm3: w * d * h,
    surfaceAreaMm2: 2 * (w * d + w * h + d * h),
  };
}

/**
 * Lightweight strict XML well-formedness validator verifying balanced element tags,
 * clean XML declaration, no raw unescaped `&` entities, and no nested comment hyphens.
 */
function assertWellFormedXml(xml: string): void {
  expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);

  // Strip XML declaration and comments first (ensuring comments don't contain illegal '--')
  const withoutDecl = xml.replace(/^<\?xml[^?]*\?>/, '');
  const comments = withoutDecl.match(/<!--[\s\S]*?-->/g) ?? [];
  for (const c of comments) {
    const inner = c.slice(4, -3);
    expect(inner.includes('--')).toBe(false);
  }
  const body = withoutDecl.replace(/<!--[\s\S]*?-->/g, '');

  // Ensure every '&' starts a valid XML entity reference
  const ampMatches = body.match(/&[^;\s]+;?/g) ?? [];
  for (const ref of ampMatches) {
    expect(/^&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);$/.test(ref)).toBe(true);
  }

  // Validate tag open/close stack balance
  const stack: string[] = [];
  const tagRe = /<\/?([a-zA-Z_][\w:.-]*)([^>]*?)(\/?)>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(body)) !== null) {
    const full = match[0];
    const tagName = match[1];
    const isClosing = full.startsWith('</');
    const isSelfClosing = match[3] === '/';

    if (isClosing) {
      const popped = stack.pop();
      expect(popped).toBe(tagName);
    } else if (!isSelfClosing) {
      stack.push(tagName);
    }
  }
  expect(stack).toEqual([]);
}

/**
 * Extract bounding box of geometry `<line>` elements inside a specific `<g id="...">` view group
 * (excluding its `<g id="dims-...">` dimension subgroup).
 */
function extractViewGeometryBounds(
  svg: string,
  viewGroupId: string
): { minX: number; maxX: number; minY: number; maxY: number; lineCount: number } {
  const startMarker = `<g id="${viewGroupId}">`;
  const startIdx = svg.indexOf(startMarker);
  expect(startIdx).toBeGreaterThan(-1);

  // Find matching closing </g> using nesting depth
  let depth = 0;
  let pos = startIdx;
  let endIdx = -1;
  const gTagRe = /<\/?g\b[^>]*>/g;
  gTagRe.lastIndex = startIdx;
  let m: RegExpExecArray | null;
  while ((m = gTagRe.exec(svg)) !== null) {
    if (m[0].startsWith('</g')) {
      depth--;
      if (depth === 0) {
        endIdx = m.index + m[0].length;
        break;
      }
    } else if (!m[0].endsWith('/>')) {
      depth++;
    }
    pos = m.index;
  }
  expect(endIdx).toBeGreaterThan(pos);

  let section = svg.slice(startIdx, endIdx);
  // Strip dimension subgroup so only projected part edges are measured
  section = section.replace(/<g id="dims-[^"]+">[\s\S]*?<\/g>/g, '');
  section = section.replace(/<g id="iso-triad">[\s\S]*?<\/g>/g, '');

  const lineRe = /<line x1="([^"]+)" y1="([^"]+)" x2="([^"]+)" y2="([^"]+)"\/>/g;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let lineCount = 0;

  let lm: RegExpExecArray | null;
  while ((lm = lineRe.exec(section)) !== null) {
    const x1 = Number(lm[1]);
    const y1 = Number(lm[2]);
    const x2 = Number(lm[3]);
    const y2 = Number(lm[4]);
    minX = Math.min(minX, x1, x2);
    maxX = Math.max(maxX, x1, x2);
    minY = Math.min(minY, y1, y2);
    maxY = Math.max(maxY, y1, y2);
    lineCount++;
  }

  return { minX, maxX, minY, maxY, lineCount };
}

describe('generateDrawingSheet — ISO / ASME Multi-View A4 Engineering Blueprint', () => {
  it('generates well-formed A4 landscape (297mm × 210mm) SVG across both technical and blueprint themes', () => {
    const bracket = makeBoxPart('part_bracket', 'Mounting Bracket', [0, 0, 0], [80, 50, 30]);
    const themes: DrawingTheme[] = ['technical', 'blueprint'];

    for (const theme of themes) {
      const result = generateDrawingSheet([bracket], {
        title: 'Mounting Bracket',
        theme,
        dateStr: '2026-12-28',
        documentNumber: 'FORMA-104',
      });

      assertWellFormedXml(result.svg);
      expect(result.filename).toBe('mounting-bracket-drawing.svg');
      expect(result.data).toBeInstanceOf(Uint8Array);
      expect(TEXT_DECODER.decode(result.data)).toBe(result.svg);

      // Physical A4 Landscape dimensions & viewBox
      expect(result.svg).toContain('width="297mm"');
      expect(result.svg).toContain('height="210mm"');
      expect(result.svg).toContain('viewBox="0 0 297 210"');

      // Precision outer (8mm) & inner (11mm) borders + ISO grid zone labels A..D and 1..6
      expect(result.svg).toContain('x="8" y="8" width="281" height="194"');
      expect(result.svg).toContain('x="11" y="11" width="275" height="188"');
      for (const letter of ['A', 'B', 'C', 'D']) {
        expect(result.svg).toContain(`>${letter}</text>`);
      }
      for (const num of ['1', '2', '3', '4', '5', '6']) {
        expect(result.svg).toContain(`>${num}</text>`);
      }

      // All 4 classic views present
      expect(result.svg).toContain('>TOP VIEW</text>');
      expect(result.svg).toContain('>FRONT VIEW</text>');
      expect(result.svg).toContain('>RIGHT VIEW</text>');
      expect(result.svg).toContain('>ISOMETRIC VIEW</text>');

      // Title block essentials
      expect(result.svg).toContain('Mounting Bracket');
      expect(result.svg).toContain('FORMA-104');
      expect(result.svg).toContain('MILLIMETERS');
      expect(result.svg).toContain('THIRD ANGLE');
      expect(result.svg).toContain('id="third-angle-symbol"');
      expect(result.svg).toContain('2026-12-28');
      expect(result.svg).toContain('Generated locally by Forma B-Rep CAD');

      // Single-part drawing omits BOM table
      expect(result.svg).not.toContain('id="bom-table"');

      // Theme-specific visual palette tokens
      if (theme === 'technical') {
        expect(result.svg).toContain('fill="#ffffff"');
        expect(result.svg).toContain('stroke="#0f172a"');
        expect(result.svg).toContain('stroke="#334155"');
        expect(result.svg).not.toContain('id="blueprint-grid"');
      } else {
        expect(result.svg).toContain('fill="#0b1c36"');
        expect(result.svg).toContain('stroke="#e0f2fe"');
        expect(result.svg).toContain('#fbbf24');
        expect(result.svg).toContain('id="blueprint-grid"');
      }
    }
  });

  it('enforces exact third-angle orthographic alignment and bbox dimension callouts (W, D, H)', () => {
    const part = makeBoxPart('part_block', 'Precision Block', [10, -25, 5], [90, 25, 35]);
    // W = 80, D = 50, H = 30
    const result = generateDrawingSheet([part], { title: 'Precision Block' });

    expect(result.scaleLabel).toBe('1:1');
    expect(result.scaleFactor).toBe(1);

    // Overall envelope & dimension labels matching exact W, D, H
    expect(result.svg).toContain('80 × 50 × 30 mm');
    expect(result.svg).toContain('>80 mm</text>');
    expect(result.svg).toContain('>50 mm</text>');
    expect(result.svg).toContain('>30 mm</text>');

    // Verify projected geometry bounds in all 4 views
    const top = extractViewGeometryBounds(result.svg, 'view-top');
    const front = extractViewGeometryBounds(result.svg, 'view-front');
    const right = extractViewGeometryBounds(result.svg, 'view-right');
    const iso = extractViewGeometryBounds(result.svg, 'view-isometric');

    // Box projects to 4 deduplicated outer edges in each orthographic view, and 12 in isometric
    expect(top.lineCount).toBe(4);
    expect(front.lineCount).toBe(4);
    expect(right.lineCount).toBe(4);
    expect(iso.lineCount).toBe(12);

    // True Third-Angle vertical alignment: TOP VIEW and FRONT VIEW share exact X bounds
    expect(top.minX).toBeCloseTo(front.minX, 2);
    expect(top.maxX).toBeCloseTo(front.maxX, 2);
    expect(top.maxX - top.minX).toBeCloseTo(80 * result.scaleFactor, 2);
    expect(top.maxY - top.minY).toBeCloseTo(50 * result.scaleFactor, 2);

    // True Third-Angle horizontal alignment: FRONT VIEW and RIGHT VIEW share exact Z (SVG Y) bounds
    expect(front.minY).toBeCloseTo(right.minY, 2);
    expect(front.maxY).toBeCloseTo(right.maxY, 2);
    expect(front.maxY - front.minY).toBeCloseTo(30 * result.scaleFactor, 2);
    expect(right.maxX - right.minX).toBeCloseTo(50 * result.scaleFactor, 2);

    // TOP VIEW sits strictly above FRONT VIEW; RIGHT VIEW sits strictly right of FRONT VIEW and above Title Block (y=161)
    expect(top.maxY).toBeLessThan(front.minY);
    expect(right.minX).toBeGreaterThan(front.maxX);
    expect(right.maxY).toBeLessThan(161);
  });

  it('auto-selects clean standard engineering scales (5:1, 2:1, 1:1, 1:2, 1:5, 1:10, 1:20)', () => {
    const cases: Array<{ size: [number, number, number]; expectedLabel: string; expectedFactor: number }> = [
      { size: [12, 8, 6], expectedLabel: '5:1', expectedFactor: 5 },
      { size: [30, 20, 15], expectedLabel: '2:1', expectedFactor: 2 },
      { size: [80, 50, 30], expectedLabel: '1:1', expectedFactor: 1 },
      { size: [200, 100, 60], expectedLabel: '1:2', expectedFactor: 0.5 },
      { size: [400, 200, 100], expectedLabel: '1:5', expectedFactor: 0.2 },
      { size: [800, 400, 250], expectedLabel: '1:10', expectedFactor: 0.1 },
      { size: [1800, 900, 500], expectedLabel: '1:20', expectedFactor: 0.05 },
    ];

    for (const tc of cases) {
      const part = makeBoxPart('p', 'Scaled Part', [0, 0, 0], tc.size);
      const res = generateDrawingSheet([part]);
      expect(res.scaleLabel).toBe(tc.expectedLabel);
      expect(res.scaleFactor).toBe(tc.expectedFactor);
      expect(res.svg).toContain(`>${tc.expectedLabel}</text>`);
    }
  });

  it('populates Title Block with material, estimated mass, volume, and surface area from DfmReport', () => {
    const part = makeBoxPart('part_plate', 'CNC Flange', [0, 0, 0], [100, 60, 20]);
    const dfmReport = analyzeDfm([part], 'al6061');
    // Volume = 120 cm³, Al 6061 density = 2.7 g/cm³ => 324.0 g, Surface Area = 184.0 cm²

    const result = generateDrawingSheet([part], {
      title: 'CNC Flange',
      dfmReport,
      theme: 'blueprint',
    });

    assertWellFormedXml(result.svg);
    expect(result.svg).toContain('6061-T6 Aluminum');
    expect(result.svg).toContain('324.0 g');
    expect(result.svg).toContain('120.0 cm³');
    expect(result.svg).toContain('184.0 cm²');
    expect(result.svg).toContain(`DFM SCORE: ${dfmReport.score}/100`);
  });

  it('renders a Bill of Materials (BOM) table above the Title Block for multi-part assemblies', () => {
    const base = makeBoxPart('base', 'Base Housing', [0, 0, 0], [80, 50, 20], '#3b82f6');
    const lid = makeBoxPart('lid', 'Top Cover', [0, 0, 20], [80, 50, 30], '#10b981');
    const pin = makeBoxPart('pin', 'Alignment Pin', [35, 20, 30], [45, 30, 42], '#f59e0b');
    const parts = [base, lid, pin];
    const dfmReport = analyzeDfm(parts, 'pla');

    for (const theme of ['technical', 'blueprint'] as DrawingTheme[]) {
      const result = generateDrawingSheet(parts, {
        title: 'Enclosure Assembly',
        dfmReport,
        theme,
      });

      assertWellFormedXml(result.svg);
      expect(result.svg).toContain('id="bom-table"');
      expect(result.svg).toContain('BILL OF MATERIALS (3 PARTS)');
      expect(result.svg).toContain('Base Housing');
      expect(result.svg).toContain('Top Cover');
      expect(result.svg).toContain('Alignment Pin');

      // Envelope & individual volumes appear in BOM rows
      expect(result.svg).toContain('80×50×20');
      expect(result.svg).toContain('80×50×10');
      expect(result.svg).toContain('10×10×12');
      expect(result.svg).toContain('80.00');
      expect(result.svg).toContain('40.00');
      expect(result.svg).toContain('1.20');

      // Assembly overall envelope: 80 × 50 × 42 mm
      expect(result.svg).toContain('80 × 50 × 42 mm');
      expect(result.svg).toContain('PLA Plastic');

      // Ensure RIGHT VIEW stays strictly above the BOM table (3 parts BOM top = 161 - (4.2 + 3.8 + 3*3.6) = 142.2)
      const right = extractViewGeometryBounds(result.svg, 'view-right');
      expect(right.maxY).toBeLessThan(142.2);
    }
  });

  it('caps large assembly BOM cleanly with overflow summary and escapes XML special characters', () => {
    const parts: TessellatedPart[] = [];
    for (let i = 0; i < 19; i++) {
      parts.push(
        makeBoxPart(
          `p_${i}`,
          `Link <${i + 1}> & "Pin"`,
          [i * 12, 0, 0],
          [i * 12 + 10, 20, 15]
        )
      );
    }

    const result = generateDrawingSheet(parts, {
      title: 'Actuator <Rev A> & "Linkage"',
      documentNumber: 'DOC-A&B',
    });

    assertWellFormedXml(result.svg);
    expect(result.svg).toContain('BILL OF MATERIALS (19 PARTS)');
    expect(result.svg).toContain('+ 3 additional parts in assembly');
    expect(result.svg).toContain('&lt;Rev A&gt; &amp; &quot;Linkage&quot;');
    expect(result.svg).toContain('DOC-A&amp;B');
  });

  it('handles empty parts array gracefully without throwing', () => {
    const result = generateDrawingSheet([], { title: 'Empty Workspace' });

    assertWellFormedXml(result.svg);
    expect(result.scaleLabel).toBe('1:1');
    expect(result.scaleFactor).toBe(1);
    expect(result.filename).toBe('empty-workspace-drawing.svg');
    expect(result.svg).toContain('width="297mm"');
    expect(result.svg).toContain('height="210mm"');
    expect(result.svg).toContain('>TOP VIEW</text>');
    expect(result.svg).toContain('>FRONT VIEW</text>');
    expect(result.svg).toContain('>RIGHT VIEW</text>');
    expect(result.svg).toContain('>ISOMETRIC VIEW</text>');
    expect(result.svg).toContain('NO SOLID GEOMETRY');
    expect(result.svg).not.toContain('id="bom-table"');
    expect(result.svg).not.toContain('class="iso-balloons"');
  });

  it('omits ISO assembly balloons cleanly on single-part drawings', () => {
    const single = makeBoxPart('only', 'Single Bracket', [0, 0, 0], [60, 40, 20], '#3b82f6', 'al6061');
    for (const theme of ['technical', 'blueprint'] as DrawingTheme[]) {
      const result = generateDrawingSheet([single], { title: 'Single Bracket', theme });
      assertWellFormedXml(result.svg);
      expect(result.svg).not.toContain('class="iso-balloons"');
      expect(result.svg).not.toContain('class="iso-balloon"');
      expect(result.svg).not.toContain('id="bom-table"');
      // Title block automatically picks up single part's engineering material when no DfmReport is supplied
      expect(result.svg).toContain('6061-T6 Aluminum');
    }
  });

  it('renders ISO 6433 auto-balloon callouts (1..N) with leader lines inside A4 bounds on multi-part assemblies', () => {
    const housing = makeBoxPart('housing', 'Motor Housing', [0, 0, 0], [80, 50, 22], '#d2dae6', 'al6061');
    const shaft = makeBoxPart('shaft', 'Drive Shaft', [32, 17, 22], [48, 33, 52], '#aeb8c6', 'steel304');
    const cover = makeBoxPart('cover', 'Optical Lid', [5, 5, 52], [75, 45, 58], '#cbeafe', 'acrylic');
    const parts = [housing, shaft, cover];

    for (const theme of ['technical', 'blueprint'] as DrawingTheme[]) {
      const result = generateDrawingSheet(parts, {
        title: 'Gearbox Subassembly',
        theme,
      });

      assertWellFormedXml(result.svg);
      expect(result.svg).toContain('class="iso-balloons"');

      // Extract the <g id="iso-balloons" class="iso-balloons"> block
      const balloonGroupMatch = result.svg.match(
        /<g id="iso-balloons" class="iso-balloons">([\s\S]*?)<\/g>\s*<g id="iso-triad">/
      );
      expect(balloonGroupMatch).not.toBeNull();
      const balloonSvg = balloonGroupMatch![1];

      // Verify exact item callouts 1, 2, 3 matching BOM rows
      const itemBlocks = [...balloonSvg.matchAll(/<g class="iso-balloon" data-item="(\d+)">([\s\S]*?)<\/g>/g)];
      expect(itemBlocks).toHaveLength(3);
      expect(itemBlocks.map((m) => Number(m[1]))).toEqual([1, 2, 3]);

      const centers: Array<{ x: number; y: number }> = [];

      for (const [, itemNumStr, inner] of itemBlocks) {
        // Leader line (0.22mm stroke)
        const lineMatch = inner.match(
          /<line x1="([^"]+)" y1="([^"]+)" x2="([^"]+)" y2="([^"]+)"[^>]*stroke-width="0\.22"/
        );
        expect(lineMatch).not.toBeNull();
        const [lx1, ly1, lx2, ly2] = lineMatch!.slice(1).map(Number);
        for (const x of [lx1, lx2]) {
          expect(x).toBeGreaterThanOrEqual(0);
          expect(x).toBeLessThanOrEqual(297);
        }
        for (const y of [ly1, ly2]) {
          expect(y).toBeGreaterThanOrEqual(0);
          expect(y).toBeLessThanOrEqual(210);
        }

        // Anchor dot r=0.65 at part center
        expect(inner).toContain('r="0.65"');

        // Balloon circle r=2.6 strictly inside A4 sheet bounds (including full radius)
        const circleMatch = inner.match(/<circle cx="([^"]+)" cy="([^"]+)" r="2\.6"/);
        expect(circleMatch).not.toBeNull();
        const bx = Number(circleMatch![1]);
        const by = Number(circleMatch![2]);
        expect(bx - 2.6).toBeGreaterThan(0);
        expect(bx + 2.6).toBeLessThan(297);
        expect(by - 2.6).toBeGreaterThan(0);
        expect(by + 2.6).toBeLessThan(210);
        centers.push({ x: bx, y: by });

        // Centered bold item number text matches data-item
        expect(inner).toContain(`>${itemNumStr}</text>`);
      }

      // Collision avoidance: no two balloons overlap (center distance >= 2 * 2.6 = 5.2mm)
      for (let i = 0; i < centers.length; i++) {
        for (let j = i + 1; j < centers.length; j++) {
          const dist = Math.hypot(centers[i].x - centers[j].x, centers[i].y - centers[j].y);
          expect(dist).toBeGreaterThanOrEqual(5.2);
        }
      }
    }
  });

  it('displays resolved material shortNames in BOM table and handles mixed-material assemblies cleanly', () => {
    const base = makeBoxPart('p1', 'Frame', [0, 0, 0], [90, 60, 12], '#252c38', 'carbon');
    const bushing = makeBoxPart('p2', 'Bushing', [35, 20, 12], [55, 40, 26], '#d8b45c', 'brass');
    const plate = makeBoxPart('p3', 'Heatsink', [10, 10, 26], [80, 50, 34], '#d47c57', 'copper');
    const windowPart = makeBoxPart('p4', 'Lens', [20, 15, 34], [70, 45, 38], '#cbeafe', 'acrylic');

    const result = generateDrawingSheet([base, bushing, plate, windowPart], {
      title: 'Optical Gimbal',
    });

    assertWellFormedXml(result.svg);
    expect(result.svg).toContain('id="bom-table"');
    expect(result.svg).toContain('>MATL</text>');
    expect(result.svg).toContain('>Carbon</text>');
    expect(result.svg).toContain('>Brass</text>');
    expect(result.svg).toContain('>Copper</text>');
    expect(result.svg).toContain('>Acrylic</text>');
    expect(result.svg).toContain('MIXED (SEE BOM)');
  });

  it('keeps collision-avoided balloons non-overlapping and in-bounds for tightly clustered 6-part assemblies', () => {
    // 6 concentric stacked parts whose 3D centers project very close together
    const parts: TessellatedPart[] = [];
    for (let i = 0; i < 6; i++) {
      parts.push(
        makeBoxPart(
          `stack_${i}`,
          `Ring ${i + 1}`,
          [20, 20, i * 6],
          [60, 60, (i + 1) * 6],
          '#64748b',
          i % 2 === 0 ? 'al6061' : 'ti64'
        )
      );
    }

    const result = generateDrawingSheet(parts, { title: 'Stacked Bearing Cartridge' });
    assertWellFormedXml(result.svg);

    const balloonCircles = [
      ...result.svg.matchAll(/<g class="iso-balloon" data-item="(\d+)">[\s\S]*?<circle cx="([^"]+)" cy="([^"]+)" r="2\.6"/g),
    ];
    expect(balloonCircles).toHaveLength(6);
    expect(balloonCircles.map((m) => Number(m[1]))).toEqual([1, 2, 3, 4, 5, 6]);

    const coords = balloonCircles.map((m) => ({ x: Number(m[2]), y: Number(m[3]) }));
    for (const c of coords) {
      expect(c.x - 2.6).toBeGreaterThanOrEqual(0);
      expect(c.x + 2.6).toBeLessThanOrEqual(297);
      expect(c.y - 2.6).toBeGreaterThanOrEqual(0);
      expect(c.y + 2.6).toBeLessThanOrEqual(210);
    }
    for (let i = 0; i < coords.length; i++) {
      for (let j = i + 1; j < coords.length; j++) {
        const dist = Math.hypot(coords[i].x - coords[j].x, coords[i].y - coords[j].y);
        expect(dist).toBeGreaterThanOrEqual(5.2);
      }
    }
  });
});

/**
 * Helper to create a watertight hollow box (outer shell [0,80]x[0,50]x[0,30] with closed
 * interior cavity [15,65]x[10,40]x[5,25]) to exercise HLR occlusion and Section A-A hatching.
 */
function makeHollowBoxPart(
  id: string,
  name: string,
  outerMin: [number, number, number],
  outerMax: [number, number, number],
  innerMin: [number, number, number],
  innerMax: [number, number, number]
): TessellatedPart {
  const outer = makeBoxPart(`${id}_o`, name, outerMin, outerMax);
  const inner = makeBoxPart(`${id}_i`, name, innerMin, innerMax);

  const positions = new Float32Array(outer.positions.length + inner.positions.length);
  positions.set(outer.positions, 0);
  positions.set(inner.positions, outer.positions.length);

  const normals = new Float32Array(positions.length);

  // Flip inner triangle winding so the inner cavity faces inward (solid wall between outer and inner)
  const vOff = outer.positions.length / 3;
  const indices = new Uint32Array(outer.indices.length + inner.indices.length);
  indices.set(outer.indices, 0);
  for (let i = 0; i < inner.indices.length; i += 3) {
    indices[outer.indices.length + i] = inner.indices[i] + vOff;
    indices[outer.indices.length + i + 1] = inner.indices[i + 2] + vOff;
    indices[outer.indices.length + i + 2] = inner.indices[i + 1] + vOff;
  }

  const triangleFaceIds = new Int32Array(indices.length / 3);
  const edges: EdgeMeta[] = [
    ...outer.edges,
    ...inner.edges.map((e, idx) => ({ ...e, index: outer.edges.length + idx })),
  ];

  return {
    ...outer,
    id,
    name,
    positions,
    normals,
    indices,
    triangleFaceIds,
    edges,
    volumeMm3: Math.max(0, outer.volumeMm3 - inner.volumeMm3),
    surfaceAreaMm2: outer.surfaceAreaMm2 + inner.surfaceAreaMm2,
  };
}

/**
 * Helper to create a densely tessellated box part with `subdiv × subdiv × 2` triangles per face
 * (total `12 * subdiv^2` triangles) for HLR BVH performance benchmarking.
 */
function makeDenseBoxPart(
  id: string,
  name: string,
  min: [number, number, number],
  max: [number, number, number],
  subdiv: number
): TessellatedPart {
  const base = makeBoxPart(id, name, min, max);
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  const posList: number[] = [];
  const idxList: number[] = [];

  const addGridFace = (
    origin: [number, number, number],
    uVec: [number, number, number],
    vVec: [number, number, number]
  ) => {
    const startVert = posList.length / 3;
    const cols = subdiv + 1;
    for (let j = 0; j <= subdiv; j++) {
      const tv = j / subdiv;
      for (let i = 0; i <= subdiv; i++) {
        const tu = i / subdiv;
        posList.push(
          origin[0] + uVec[0] * tu + vVec[0] * tv,
          origin[1] + uVec[1] * tu + vVec[1] * tv,
          origin[2] + uVec[2] * tu + vVec[2] * tv
        );
      }
    }
    for (let j = 0; j < subdiv; j++) {
      for (let i = 0; i < subdiv; i++) {
        const a = startVert + j * cols + i;
        const b = a + 1;
        const c = a + cols + 1;
        const d = a + cols;
        idxList.push(a, b, c, a, c, d);
      }
    }
  };

  const dx = x1 - x0;
  const dy = y1 - y0;
  const dz = z1 - z0;
  addGridFace([x0, y0, z1], [dx, 0, 0], [0, dy, 0]); // Top (+Z)
  addGridFace([x0, y1, z0], [dx, 0, 0], [0, -dy, 0]); // Bottom (-Z)
  addGridFace([x0, y0, z0], [dx, 0, 0], [0, 0, dz]); // Front (-Y)
  addGridFace([x1, y1, z0], [-dx, 0, 0], [0, 0, dz]); // Back (+Y)
  addGridFace([x1, y0, z0], [0, dy, 0], [0, 0, dz]); // Right (+X)
  addGridFace([x0, y1, z0], [0, -dy, 0], [0, 0, dz]); // Left (-X)

  const positions = new Float32Array(posList);
  const normals = new Float32Array(posList.length);
  const indices = new Uint32Array(idxList);
  const triangleFaceIds = new Int32Array(idxList.length / 3);

  return {
    ...base,
    positions,
    normals,
    indices,
    triangleFaceIds,
  };
}

describe('True Hidden-Line Removal (HLR) & Automatic Section-Cut View A-A', () => {
  it('classifies visible and hidden edges on a hollow housing and renders ISO dashed hidden layer', () => {
    const housing = makeHollowBoxPart(
      'hollow_mount',
      'Hollow Motor Mount',
      [0, 0, 0],
      [80, 50, 30],
      [15, 10, 5],
      [65, 40, 25]
    );

    // Direct HLR verification on all 4 views
    for (const view of ['top', 'front', 'right', 'iso'] as const) {
      const hlr = classifyProjectedEdgesHlr([housing], view);
      expect(hlr.stats.visibleCount, `${view}: visible edges > 0`).toBeGreaterThan(0);
      expect(hlr.stats.hiddenCount, `${view}: hidden cavity edges > 0`).toBeGreaterThan(0);
      expect(hlr.stats.totalSegments).toBe(hlr.stats.visibleCount + hlr.stats.hiddenCount);
    }

    // Ortho views of hollow box should have 4 visible outer edges + 4 hidden inner cavity edges
    const frontHlr = classifyProjectedEdgesHlr([housing], 'front');
    expect(frontHlr.stats.visibleCount).toBe(4);
    expect(frontHlr.stats.hiddenCount).toBe(4);

    // Drawing sheet renders hidden layer underneath visible layer across both themes
    for (const theme of ['technical', 'blueprint'] as DrawingTheme[]) {
      const sheet = generateDrawingSheet([housing], {
        title: 'Hollow Motor Mount',
        theme,
        showHiddenLines: true,
      });

      assertWellFormedXml(sheet.svg);
      expect(sheet.svg).toContain('id="layer-hidden-edges"');
      expect(sheet.svg).toContain('id="layer-visible-edges"');
      expect(sheet.svg).toContain('stroke-dasharray="1.6 1.1"');
      expect(sheet.svg).toContain('stroke-opacity="0.55"');
      expect(sheet.svg).toContain('stroke-width="0.18"');
      expect(sheet.hlrStats?.hiddenEdges).toBeGreaterThan(0);
      expect(sheet.hlrStats?.visibleEdges).toBeGreaterThan(0);

      // Verify hidden edges layer is painted strictly BEFORE visible edges layer in view-front
      const frontIdx = sheet.svg.indexOf('<g id="view-front">');
      const hiddenIdx = sheet.svg.indexOf('id="layer-hidden-edges"', frontIdx);
      const visibleIdx = sheet.svg.indexOf('id="layer-visible-edges"', frontIdx);
      expect(hiddenIdx).toBeGreaterThan(frontIdx);
      expect(visibleIdx).toBeGreaterThan(hiddenIdx);
    }
  });

  it('splits partially occluded edges cleanly at visibility transitions', () => {
    // Front occluder plate [20, 60] x [0, 10] x [0, 30] sits in front of a wider back bar [0, 80] x [20, 30] x [10, 20]
    const frontPlate = makeBoxPart('front_plate', 'Front Plate', [20, 0, 0], [60, 10, 30]);
    const backBar = makeBoxPart('back_bar', 'Back Bar', [0, 20, 10], [80, 30, 20]);

    const frontHlr = classifyProjectedEdgesHlr([frontPlate, backBar], 'front');
    expect(frontHlr.stats.visibleCount).toBeGreaterThan(0);
    expect(frontHlr.stats.hiddenCount).toBeGreaterThan(0);

    // Back bar top edge (z=20, x=0..80) should split into hidden middle segment [20..60] and visible side wings [0..20], [60..80]
    const hiddenTopEdge = frontHlr.hidden.find(
      (s) => Math.abs(s.y1 - 20) < 0.05 && Math.abs(s.y2 - 20) < 0.05
    );
    expect(hiddenTopEdge).toBeDefined();
    expect(Math.min(hiddenTopEdge!.x1, hiddenTopEdge!.x2)).toBeCloseTo(20, 0);
    expect(Math.max(hiddenTopEdge!.x1, hiddenTopEdge!.x2)).toBeCloseTo(60, 0);
  });

  it('omits hidden-edge layer cleanly when showHiddenLines is false', () => {
    const housing = makeHollowBoxPart(
      'hollow_clean',
      'Clean Housing',
      [0, 0, 0],
      [80, 50, 30],
      [15, 10, 5],
      [65, 40, 25]
    );

    const sheet = generateDrawingSheet([housing], {
      title: 'Clean Housing',
      showHiddenLines: false,
    });

    assertWellFormedXml(sheet.svg);
    expect(sheet.svg).not.toContain('id="layer-hidden-edges"');
    expect(sheet.svg).not.toContain('stroke-dasharray="1.6 1.1"');
    expect(sheet.svg).toContain('id="layer-visible-edges"');

    // Front view should contain ONLY the 4 visible outer edges when hidden lines are omitted
    const front = extractViewGeometryBounds(sheet.svg, 'view-front');
    expect(front.lineCount).toBe(4);
  });

  it('renders SECTION A-A with cutting plane markers and 45° hatching leaving interior cavities unhatched', () => {
    const housing = makeHollowBoxPart(
      'hollow_sec',
      'Sectioned Housing',
      [0, 0, 0],
      [80, 50, 30],
      [15, 10, 5],
      [65, 40, 25]
    );

    // 1. Direct slicer mathematical verification on Y-axis section (y = 25)
    const sliceY = slicePartsForSectionView([housing], {
      axis: 'Y',
      cutCoord: 25,
      hatchSpacingMm: 3,
    });
    expect(sliceY.cutOutline.length).toBeGreaterThanOrEqual(8);
    expect(sliceY.hatchSegments.length).toBeGreaterThan(10);

    // Every single hatch segment midpoint must lie inside solid outer walls [0,80]x[0,30]
    // AND strictly OUTSIDE the interior cavity (15,65)x(5,25)!
    for (const h of sliceY.hatchSegments) {
      const mx = 0.5 * (h.x1 + h.x2);
      const mz = 0.5 * (h.y1 + h.y2);
      expect(mx).toBeGreaterThanOrEqual(-0.05);
      expect(mx).toBeLessThanOrEqual(80.05);
      expect(mz).toBeGreaterThanOrEqual(-0.05);
      expect(mz).toBeLessThanOrEqual(30.05);

      const strictlyInsideCavity = mx > 15.1 && mx < 64.9 && mz > 5.1 && mz < 24.9;
      expect(
        strictlyInsideCavity,
        `Hatch midpoint (${mx.toFixed(2)}, ${mz.toFixed(2)}) leaked into hollow cavity!`
      ).toBe(false);

      // Verify 45° slope (|dx| ≈ |dy|)
      const dx = Math.abs(h.x2 - h.x1);
      const dz = Math.abs(h.y2 - h.y1);
      expect(Math.abs(dx - dz)).toBeLessThan(0.05);
    }

    // 2. Full A4 drawing SVG verification for both Y and X section axes & both themes
    for (const axis of ['Y', 'X'] as const) {
      for (const theme of ['technical', 'blueprint'] as DrawingTheme[]) {
        const sheet = generateDrawingSheet([housing], {
          title: 'Sectioned Housing',
          theme,
          showSectionView: true,
          sectionAxis: axis,
        });

        assertWellFormedXml(sheet.svg);
        expect(sheet.svg).toContain('id="view-section-aa"');
        expect(sheet.svg).toContain('>SECTION A-A</text>');
        expect(sheet.svg).toContain('id="cutting-plane-aa"');
        expect(sheet.svg).toContain('>A</text>');
        expect(sheet.svg).toContain('id="layer-section-hatch"');
        expect(sheet.svg).toContain('id="layer-section-outline"');
        expect(sheet.svg).not.toContain('id="view-isometric"');
        expect(sheet.sectionStats?.axis).toBe(axis);
        expect(sheet.sectionStats?.hatchLines).toBeGreaterThan(5);

        // Ensure all rendered <line> coordinates in section view & cutting plane stay within A4 bounds
        for (const lm of sheet.svg.matchAll(
          /<line\s+x1="([^"]+)"\s+y1="([^"]+)"\s+x2="([^"]+)"\s+y2="([^"]+)"/g
        )) {
          const [x1, y1, x2, y2] = lm.slice(1).map(Number);
          expect(x1).toBeGreaterThanOrEqual(0);
          expect(x1).toBeLessThanOrEqual(297);
          expect(x2).toBeGreaterThanOrEqual(0);
          expect(x2).toBeLessThanOrEqual(297);
          expect(y1).toBeGreaterThanOrEqual(0);
          expect(y1).toBeLessThanOrEqual(210);
          expect(y2).toBeGreaterThanOrEqual(0);
          expect(y2).toBeLessThanOrEqual(210);
        }
      }
    }
  });

  it('alternates +45° and -45° cross-hatching across multi-part assemblies in Section A-A', () => {
    const base = makeBoxPart('base', 'Lower Block', [0, 0, 0], [80, 50, 18]);
    const cap = makeBoxPart('cap', 'Upper Cap', [10, 5, 18], [70, 45, 34]);

    const sheet = generateDrawingSheet([base, cap], {
      title: 'Two-Part Clamp',
      showSectionView: true,
      sectionAxis: 'Y',
    });

    assertWellFormedXml(sheet.svg);
    expect(sheet.svg).toContain('id="layer-section-hatch"');
    expect(sheet.svg).toContain('data-hatch-angle="45"');
    expect(sheet.svg).toContain('data-hatch-angle="-45"');
  });

  it('completes BVH-accelerated HLR and section slicing rapidly (< 150ms) on a 10,000+ triangle assembly', () => {
    // 5 densely tessellated parts × 12 * 13^2 = 10,140 triangles total
    const parts: TessellatedPart[] = [];
    for (let i = 0; i < 5; i++) {
      parts.push(
        makeDenseBoxPart(
          `dense_${i}`,
          `Machined Plate ${i + 1}`,
          [i * 14, i * 6, i * 8],
          [i * 14 + 34, i * 6 + 30, i * 8 + 14],
          13
        )
      );
    }

    const totalTris = parts.reduce((sum, p) => sum + p.indices.length / 3, 0);
    expect(totalTris).toBeGreaterThanOrEqual(10_000);

    // Warm JIT once on a single call, then measure steady-state single-view HLR + full sheet
    const singleHlr = classifyProjectedEdgesHlr(parts, 'iso');
    expect(singleHlr.stats.visibleCount).toBeGreaterThan(0);
    expect(singleHlr.stats.hiddenCount).toBeGreaterThan(0);
    expect(singleHlr.stats.hlrMs).toBeLessThan(150);

    const t0 = performance.now();
    const sheet = generateDrawingSheet(parts, {
      title: '10K Triangle Assembly',
      showHiddenLines: true,
      showSectionView: true,
    });
    const elapsedMs = performance.now() - t0;

    assertWellFormedXml(sheet.svg);
    expect(sheet.sectionStats?.hatchLines).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(150);
  });
});
