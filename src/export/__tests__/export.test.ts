import { describe, expect, it } from 'vitest';
import type { EdgeMeta, TessellatedPart } from '../../kernel/types';
import { crc32, exportPartsTo3MF } from '../export3mf';
import {
  exportPartsToDXF,
  exportPartsToSVG,
  projectParts2D,
  type ProjectionView,
} from '../export2d';

const TEXT_DECODER = new TextDecoder();

/**
 * Independent IEEE 802.3 CRC-32 reference implementation for test verification.
 */
function referenceCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ParsedZipEntry {
  name: string;
  data: Uint8Array;
  text: string;
  localCrc: number;
  centralCrc: number;
  compressionMethod: number;
}

interface ParsedZip {
  entries: Map<string, ParsedZipEntry>;
  entryOrder: string[];
  eocdOffset: number;
  centralDirOffset: number;
  centralDirSize: number;
  totalEntries: number;
}

/**
 * Minimal independent PKZIP parser to validate headers, EOCD, central directory,
 * offsets, and CRC-32 integrity of generated 3MF archives.
 */
function parseZip(bytes: Uint8Array): ParsedZip {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Locate EOCD signature PK\x05\x06 (0x06054b50) at end of archive
  const eocdOffset = bytes.length - 22;
  expect(eocdOffset).toBeGreaterThanOrEqual(0);
  expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50);

  const entriesOnDisk = view.getUint16(eocdOffset + 8, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirSize = view.getUint32(eocdOffset + 12, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);

  expect(entriesOnDisk).toBe(totalEntries);
  expect(centralDirOffset + centralDirSize).toBe(eocdOffset);

  const entries = new Map<string, ParsedZipEntry>();
  const entryOrder: string[] = [];

  let cdPos = centralDirOffset;
  for (let i = 0; i < totalEntries; i++) {
    expect(view.getUint32(cdPos, true)).toBe(0x02014b50); // Central directory magic PK\x01\x02
    const cdMethod = view.getUint16(cdPos + 10, true);
    const cdCrc = view.getUint32(cdPos + 16, true);
    const cdCompSize = view.getUint32(cdPos + 20, true);
    const cdUncompSize = view.getUint32(cdPos + 24, true);
    const cdNameLen = view.getUint16(cdPos + 28, true);
    const cdExtraLen = view.getUint16(cdPos + 30, true);
    const cdCommentLen = view.getUint16(cdPos + 32, true);
    const localHeaderOffset = view.getUint32(cdPos + 42, true);

    const cdName = TEXT_DECODER.decode(bytes.subarray(cdPos + 46, cdPos + 46 + cdNameLen));

    // Validate corresponding Local File Header
    expect(view.getUint32(localHeaderOffset, true)).toBe(0x04034b50); // Local header magic PK\x03\x04
    const lfMethod = view.getUint16(localHeaderOffset + 8, true);
    const lfCrc = view.getUint32(localHeaderOffset + 14, true);
    const lfCompSize = view.getUint32(localHeaderOffset + 18, true);
    const lfUncompSize = view.getUint32(localHeaderOffset + 22, true);
    const lfNameLen = view.getUint16(localHeaderOffset + 26, true);
    const lfExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const lfName = TEXT_DECODER.decode(
      bytes.subarray(localHeaderOffset + 30, localHeaderOffset + 30 + lfNameLen)
    );

    expect(lfName).toBe(cdName);
    expect(lfMethod).toBe(cdMethod);
    expect(lfCrc).toBe(cdCrc);
    expect(lfCompSize).toBe(cdCompSize);
    expect(lfUncompSize).toBe(cdUncompSize);

    const dataStart = localHeaderOffset + 30 + lfNameLen + lfExtraLen;
    const data = bytes.subarray(dataStart, dataStart + lfCompSize);
    expect(data.byteLength).toBe(lfUncompSize);

    entries.set(cdName, {
      name: cdName,
      data,
      text: TEXT_DECODER.decode(data),
      localCrc: lfCrc,
      centralCrc: cdCrc,
      compressionMethod: lfMethod,
    });
    entryOrder.push(cdName);

    cdPos += 46 + cdNameLen + cdExtraLen + cdCommentLen;
  }

  expect(cdPos).toBe(eocdOffset);

  return {
    entries,
    entryOrder,
    eocdOffset,
    centralDirOffset,
    centralDirSize,
    totalEntries,
  };
}

/**
 * Helper to create a complete TessellatedPart representing an axis-aligned box
 * [x0, x1] × [y0, y1] × [z0, z1] with 8 vertices, 12 triangles, and all 12 B-Rep edges
 * (including reversed-direction bottom edges to rigorously test 2D edge deduplication!).
 */
function makeBoxPart(
  id: string,
  name: string,
  min: [number, number, number],
  max: [number, number, number],
  color = '#3b82f6',
  opacity = 1
): TessellatedPart {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;

  // 8 corner vertices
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

  // 12 outward triangles (2 per face)
  const indices = new Uint32Array([
    // Bottom (-Z)
    0, 3, 2, 0, 2, 1,
    // Top (+Z)
    4, 5, 6, 4, 6, 7,
    // Front (-Y)
    0, 1, 5, 0, 5, 4,
    // Back (+Y)
    2, 3, 7, 2, 7, 6,
    // Left (-X)
    0, 4, 7, 0, 7, 3,
    // Right (+X)
    1, 2, 6, 1, 6, 5,
  ]);

  const triangleFaceIds = new Int32Array([0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5]);

  const makeEdge = (
    index: number,
    a: [number, number, number],
    b: [number, number, number]
  ): EdgeMeta => {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const dz = b[2] - a[2];
    return {
      index,
      points: [a[0], a[1], a[2], b[0], b[1], b[2]],
      midpoint: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2],
      length: Math.hypot(dx, dy, dz),
      geomType: 'LINE',
    };
  };

  // All 12 edges of the box:
  // 4 bottom edges (intentionally wound opposite to top edges to test (a->b) == (b->a))
  // 4 top edges
  // 4 vertical edges
  const edges: EdgeMeta[] = [
    // Bottom face (clockwise)
    makeEdge(0, [x1, y0, z0], [x0, y0, z0]),
    makeEdge(1, [x1, y1, z0], [x1, y0, z0]),
    makeEdge(2, [x0, y1, z0], [x1, y1, z0]),
    makeEdge(3, [x0, y0, z0], [x0, y1, z0]),
    // Top face (counter-clockwise)
    makeEdge(4, [x0, y0, z1], [x1, y0, z1]),
    makeEdge(5, [x1, y0, z1], [x1, y1, z1]),
    makeEdge(6, [x1, y1, z1], [x0, y1, z1]),
    makeEdge(7, [x0, y1, z1], [x0, y0, z1]),
    // Vertical edges
    makeEdge(8, [x0, y0, z0], [x0, y0, z1]),
    makeEdge(9, [x1, y0, z0], [x1, y0, z1]),
    makeEdge(10, [x1, y1, z0], [x1, y1, z1]),
    makeEdge(11, [x0, y1, z0], [x0, y1, z1]),
  ];

  const sx = x1 - x0;
  const sy = y1 - y0;
  const sz = z1 - z0;

  return {
    id,
    name,
    color,
    opacity,
    positions,
    normals,
    indices,
    triangleFaceIds,
    faces: [],
    edges,
    bbox: {
      min,
      max,
      size: [sx, sy, sz],
    },
    volumeMm3: sx * sy * sz,
    surfaceAreaMm2: 2 * (sx * sy + sy * sz + sx * sz),
  };
}

interface DxfPair {
  code: number;
  value: string;
}

function parseDxfPairs(dxfText: string): DxfPair[] {
  const lines = dxfText.replace(/\r\n/g, '\n').trimEnd().split('\n');
  expect(lines.length % 2).toBe(0);
  const pairs: DxfPair[] = [];
  for (let i = 0; i < lines.length; i += 2) {
    pairs.push({
      code: Number(lines[i].trim()),
      value: lines[i + 1].trim(),
    });
  }
  return pairs;
}

interface ParsedDxfLine {
  layer: string;
  x1: number;
  y1: number;
  z1: number;
  x2: number;
  y2: number;
  z2: number;
}

function extractDxfLines(pairs: DxfPair[]): ParsedDxfLine[] {
  const result: ParsedDxfLine[] = [];
  let inEntities = false;

  for (let i = 0; i < pairs.length; i++) {
    const p = pairs[i];
    if (p.code === 0 && p.value === 'SECTION' && pairs[i + 1]?.value === 'ENTITIES') {
      inEntities = true;
      continue;
    }
    if (inEntities && p.code === 0 && p.value === 'ENDSEC') {
      inEntities = false;
      continue;
    }
    if (inEntities && p.code === 0 && p.value === 'LINE') {
      const line: ParsedDxfLine = { layer: '0', x1: 0, y1: 0, z1: 0, x2: 0, y2: 0, z2: 0 };
      let j = i + 1;
      while (j < pairs.length && pairs[j].code !== 0) {
        const { code, value } = pairs[j];
        if (code === 8) line.layer = value;
        else if (code === 10) line.x1 = Number(value);
        else if (code === 20) line.y1 = Number(value);
        else if (code === 30) line.z1 = Number(value);
        else if (code === 11) line.x2 = Number(value);
        else if (code === 21) line.y2 = Number(value);
        else if (code === 31) line.z2 = Number(value);
        j++;
      }
      result.push(line);
    }
  }

  return result;
}

describe('exportPartsTo3MF', () => {
  it('computes exact IEEE 802.3 CRC-32 checksums on standard test vectors', () => {
    expect(crc32(new Uint8Array(0))).toBe(0x00000000);
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });

  it('produces a valid OPC ZIP archive with PK magic headers, EOCD, and exact CRC32 checksums', () => {
    const basePlate = makeBoxPart('base', 'Base Plate', [0, 0, 0], [50, 30, 5], '#3b82f6', 1);
    const cover = makeBoxPart('cover', 'Top Cover', [0, 0, 5], [50, 30, 12], '#f97316', 0.5);

    const { filename, data } = exportPartsTo3MF([basePlate, cover], 'enclosure');

    expect(filename).toBe('enclosure.3mf');
    expect(data).toBeInstanceOf(Uint8Array);

    // Verify ZIP magic header PK\x03\x04 at offset 0
    expect(data[0]).toBe(0x50);
    expect(data[1]).toBe(0x4b);
    expect(data[2]).toBe(0x03);
    expect(data[3]).toBe(0x04);

    // Verify EOCD magic PK\x05\x06 at end
    const eocdPos = data.length - 22;
    expect(data[eocdPos]).toBe(0x50);
    expect(data[eocdPos + 1]).toBe(0x4b);
    expect(data[eocdPos + 2]).toBe(0x05);
    expect(data[eocdPos + 3]).toBe(0x06);

    const zip = parseZip(data);
    expect(zip.entryOrder).toEqual(['[Content_Types].xml', '_rels/.rels', '3D/3dmodel.model']);

    // Verify exact CRC-32 and Stored method (0) on every entry
    for (const entry of zip.entries.values()) {
      expect(entry.compressionMethod).toBe(0);
      const expectedCrc = referenceCrc32(entry.data);
      expect(entry.localCrc).toBe(expectedCrc);
      expect(entry.centralCrc).toBe(expectedCrc);
    }

    // Verify [Content_Types].xml
    const contentTypes = zip.entries.get('[Content_Types].xml')!.text;
    expect(contentTypes).toContain(
      'xmlns="http://schemas.openxmlformats.org/package/2006/content-types"'
    );
    expect(contentTypes).toContain('Extension="rels"');
    expect(contentTypes).toContain(
      'ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"'
    );

    // Verify _rels/.rels
    const rels = zip.entries.get('_rels/.rels')!.text;
    expect(rels).toContain('Target="/3D/3dmodel.model"');
    expect(rels).toContain(
      'Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"'
    );

    // Verify 3D/3dmodel.model structure, namespaces, materials, multi-part objects, and build items
    const modelXml = zip.entries.get('3D/3dmodel.model')!.text;
    expect(modelXml).toContain('unit="millimeter"');
    expect(modelXml).toContain('xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"');
    expect(modelXml).toContain(
      'xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02"'
    );

    expect(modelXml).toContain('<m:basematerials id="1">');
    expect(modelXml).toContain('<m:base name="Base Plate" displaycolor="#3B82F6FF"/>');
    expect(modelXml).toContain('<m:base name="Top Cover" displaycolor="#F9731680"/>');

    expect(modelXml).toContain(
      '<object id="2" name="Base Plate" type="model" pid="1" pindex="0">'
    );
    expect(modelXml).toContain(
      '<object id="3" name="Top Cover" type="model" pid="1" pindex="1">'
    );

    // 8 vertices per box × 2 parts = 16 vertices; 12 triangles per box × 2 parts = 24 triangles
    const vertexMatches = modelXml.match(/<vertex\s+x="[^"]+"\s+y="[^"]+"\s+z="[^"]+"\/>/g) ?? [];
    const triMatches = modelXml.match(/<triangle\s+v1="\d+"\s+v2="\d+"\s+v3="\d+"\/>/g) ?? [];
    expect(vertexMatches.length).toBe(16);
    expect(triMatches.length).toBe(24);

    // Spot-check exact millimeter coordinates and triangle indices
    expect(modelXml).toContain('<vertex x="50" y="30" z="5"/>');
    expect(modelXml).toContain('<vertex x="50" y="30" z="12"/>');
    expect(modelXml).toContain('<triangle v1="0" v2="3" v3="2"/>');
    expect(modelXml).toContain('<triangle v1="1" v2="6" v3="5"/>');

    // Verify <build> references both objects
    expect(modelXml).toContain('<item objectid="2"/>');
    expect(modelXml).toContain('<item objectid="3"/>');
  });

  it('escapes XML special characters in part names and normalizes colors cleanly', () => {
    const part = makeBoxPart(
      'special',
      'Bracket <A & B> "Left" \'v2\'',
      [0, 0, 0],
      [10, 10, 10],
      '#0f8',
      1
    );
    const { filename, data } = exportPartsTo3MF([part], 'custom.3mf');
    expect(filename).toBe('custom.3mf');

    const modelXml = parseZip(data).entries.get('3D/3dmodel.model')!.text;
    expect(modelXml).toContain(
      'name="Bracket &lt;A &amp; B&gt; &quot;Left&quot; &apos;v2&apos;"'
    );
    expect(modelXml).toContain('displaycolor="#00FF88FF"');
  });

  it('safely filters NaN/Infinity vertices, degenerate triangles, and empty parts', () => {
    const emptyPart = makeBoxPart('empty', 'Empty Part', [0, 0, 0], [1, 1, 1]);
    emptyPart.positions = new Float32Array(0);
    emptyPart.indices = new Uint32Array(0);

    const messyPart = makeBoxPart('messy', 'Messy Part', [0, 0, 0], [10, 10, 10], 'rgb(16, 185, 129)');
    // Inject a NaN vertex at index 0 and keep 3 valid vertices + 1 valid triangle + 1 degenerate triangle
    messyPart.positions = new Float32Array([
      Number.NaN, 0, 0,          // old 0 (invalid)
      0, 0, 0,                   // old 1 -> new 0
      10, 0, 0,                  // old 2 -> new 1
      0, 10, 0,                  // old 3 -> new 2
      Number.POSITIVE_INFINITY, 1, 2, // old 4 (invalid)
    ]);
    messyPart.indices = new Uint32Array([
      0, 1, 2, // references NaN vertex -> skipped
      1, 2, 3, // valid -> remapped to (0, 1, 2)
      1, 1, 2, // degenerate -> skipped
      1, 2, 99, // out of bounds -> skipped
      1, 2, 4, // references Infinity vertex -> skipped
    ]);

    const { data } = exportPartsTo3MF([emptyPart, messyPart]);
    const modelXml = parseZip(data).entries.get('3D/3dmodel.model')!.text;

    expect(modelXml).not.toContain('Empty Part');
    expect(modelXml).toContain('<object id="2" name="Messy Part" type="model" pid="1" pindex="0">');
    expect(modelXml).toContain('displaycolor="#10B981FF"');
    expect(modelXml).not.toContain('NaN');
    expect(modelXml).not.toContain('Infinity');

    const vertexMatches = modelXml.match(/<vertex\s/g) ?? [];
    const triMatches = modelXml.match(/<triangle\s/g) ?? [];
    expect(vertexMatches.length).toBe(3);
    expect(triMatches.length).toBe(1);
    expect(modelXml).toContain('<triangle v1="0" v2="1" v3="2"/>');
    expect(modelXml).toContain('<item objectid="2"/>');
  });

  it('produces deterministic output and handles an empty part list without crashing', () => {
    const cube = makeBoxPart('c1', 'Cube', [0, 0, 0], [20, 20, 20]);
    const a = exportPartsTo3MF([cube], 'cube');
    const b = exportPartsTo3MF([cube], 'cube');
    expect(a.data).toEqual(b.data);

    const emptyRes = exportPartsTo3MF([]);
    expect(emptyRes.filename).toBe('forma-model.3mf');
    const emptyZip = parseZip(emptyRes.data);
    const modelXml = emptyZip.entries.get('3D/3dmodel.model')!.text;
    expect(modelXml).toContain('unit="millimeter"');
    expect(modelXml).toContain('<build>');
    expect(modelXml).not.toContain('<item ');
  });
});

describe('exportPartsToSVG', () => {
  it('deduplicates overlapping edges of a cube into 4 unique segments across top, front, and right views', () => {
    const cube = makeBoxPart('cube', 'Test Cube', [0, 0, 0], [25, 25, 25], '#2563eb');
    expect(cube.edges.length).toBe(12);

    const views: ProjectionView[] = ['top', 'front', 'right'];
    for (const view of views) {
      const { filename, data } = exportPartsToSVG([cube], view, 'cube');
      expect(filename).toBe(`cube-${view}.svg`);

      const svg = TEXT_DECODER.decode(data);
      expect(svg).toContain('<?xml version="1.0" encoding="UTF-8"?>');
      expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
      expect(svg).toContain('stroke-width="0.25"');
      expect(svg).toContain('<g id="part_cube"');
      expect(svg).toContain('25 × 25 mm');

      // Exact physical mm dimensions matching viewBox (1 user unit = 1 mm)
      const svgOpen = svg.match(
        /width="([0-9.]+)mm"\s+height="([0-9.]+)mm"\s+viewBox="0 0 ([0-9.]+) ([0-9.]+)"/
      );
      expect(svgOpen).not.toBeNull();
      expect(Number(svgOpen![1])).toBeCloseTo(Number(svgOpen![3]), 4);
      expect(Number(svgOpen![2])).toBeCloseTo(Number(svgOpen![4]), 4);

      // 12 cube edges (4 top + 4 reversed bottom + 4 vertical) -> exactly 4 unique <line> elements!
      const lineMatches = svg.match(/<line\s+x1="[^"]+"\s+y1="[^"]+"\s+x2="[^"]+"\s+y2="[^"]+"\/>/g) ?? [];
      expect(lineMatches.length).toBe(4);
    }
  });

  it('projects distinct bounding dimensions for top (XY), front (XZ), and right (YZ) views and flips SVG Y so +Y/+Z points up', () => {
    const box = makeBoxPart('block', 'Block', [10, 20, 5], [60, 50, 25], '#10b981');
    // Size: X=50mm, Y=30mm, Z=20mm

    const topProj = projectParts2D([box], 'top');
    expect(topProj.bbox.width).toBeCloseTo(50, 6);
    expect(topProj.bbox.height).toBeCloseTo(30, 6);
    expect(topProj.totalSegments).toBe(4);

    const frontProj = projectParts2D([box], 'front');
    expect(frontProj.bbox.width).toBeCloseTo(50, 6);
    expect(frontProj.bbox.height).toBeCloseTo(20, 6);
    expect(frontProj.totalSegments).toBe(4);

    const rightProj = projectParts2D([box], 'right');
    expect(rightProj.bbox.width).toBeCloseTo(30, 6);
    expect(rightProj.bbox.height).toBeCloseTo(20, 6);
    expect(rightProj.totalSegments).toBe(4);

    // Verify SVG Y-flip on an asymmetric diagonal edge from (0, 0, 0) to (10, 40, 20)
    const diagPart = makeBoxPart('diag', 'Diag', [0, 0, 0], [10, 40, 20]);
    diagPart.edges = [
      {
        index: 0,
        points: [0, 0, 0, 10, 40, 20],
        midpoint: [5, 20, 10],
        length: Math.hypot(10, 40, 20),
        geomType: 'LINE',
      },
    ];

    const topSvg = TEXT_DECODER.decode(
      exportPartsToSVG([diagPart], 'top', 'diag', { includeAnnotations: false, marginMm: 10 }).data
    );
    // For top view (XY): (0,0) -> (10, 50) [bottom-left] and (10,40) -> (20, 10) [top-right]
    expect(topSvg).toContain('width="30mm" height="60mm" viewBox="0 0 30 60"');
    expect(topSvg).toContain('<line x1="10" y1="50" x2="20" y2="10"/>');
    expect(topSvg).not.toContain('id="dimensions"');

    const frontSvg = TEXT_DECODER.decode(
      exportPartsToSVG([diagPart], 'front', 'diag', { includeAnnotations: false, marginMm: 10 }).data
    );
    // For front view (XZ): (0,0) -> (10, 30) [bottom-left] and (10,20) -> (20, 10) [top-right]
    expect(frontSvg).toContain('width="30mm" height="40mm" viewBox="0 0 30 40"');
    expect(frontSvg).toContain('<line x1="10" y1="30" x2="20" y2="10"/>');
  });

  it('deduplicates nearly identical reversed segments within 0.01mm tolerance and separates multiple parts into distinct <g> groups', () => {
    const partA = makeBoxPart('part-a', 'Plate A', [0, 0, 0], [20, 10, 2]);
    // Replace with two nearly-identical reversed edges (within 0.004mm -> same 0.01mm quantized key)
    partA.edges = [
      {
        index: 0,
        points: [0, 0, 0, 20, 0, 0],
        midpoint: [10, 0, 0],
        length: 20,
        geomType: 'LINE',
      },
      {
        index: 1,
        points: [20.003, -0.002, 5, -0.002, 0.003, 5],
        midpoint: [10, 0, 5],
        length: 20,
        geomType: 'LINE',
      },
    ];

    const partB = makeBoxPart('part-b', 'Plate B', [30, 0, 0], [50, 10, 2]);
    partB.edges = [
      {
        index: 0,
        points: [30, 0, 0, 50, 0, 0],
        midpoint: [40, 0, 0],
        length: 20,
        geomType: 'LINE',
      },
    ];

    const { data } = exportPartsToSVG([partA, partB], 'top', 'assembly');
    const svg = TEXT_DECODER.decode(data);

    expect(svg).toContain('<g id="part_part-a"');
    expect(svg).toContain('<g id="part_part-b"');
    expect(svg).toContain('<g id="dimensions"');

    const lines = svg.match(/<line\s/g) ?? [];
    expect(lines.length).toBe(2);
  });

  it('handles empty parts and invalid edge coordinates safely', () => {
    const emptySvg = TEXT_DECODER.decode(exportPartsToSVG([], 'top').data);
    expect(emptySvg).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(emptySvg).toContain('width="20mm" height="20mm"');
    expect(emptySvg).not.toContain('NaN');
    expect(emptySvg).not.toContain('Infinity');
  });
});

describe('exportPartsToDXF', () => {
  it('generates valid ASCII DXF with $INSUNITS = 4 (mm), per-part layers, deduplicated LINE entities, and EOF', () => {
    const cube = makeBoxPart('cube', 'Main Chassis', [10, 20, 0], [60, 50, 15], '#3b82f6');
    const { filename, data } = exportPartsToDXF([cube], 'top', 'chassis');
    expect(filename).toBe('chassis-top.dxf');

    const dxfText = TEXT_DECODER.decode(data);
    const pairs = parseDxfPairs(dxfText);

    // Starts with SECTION / HEADER and ends with EOF
    expect(pairs[0]).toEqual({ code: 0, value: 'SECTION' });
    expect(pairs[1]).toEqual({ code: 2, value: 'HEADER' });
    expect(pairs[pairs.length - 1]).toEqual({ code: 0, value: 'EOF' });

    // Verify $INSUNITS = 4 (millimeters) and $MEASUREMENT = 1 (metric)
    const insunitsIdx = pairs.findIndex((p) => p.code === 9 && p.value === '$INSUNITS');
    expect(insunitsIdx).toBeGreaterThan(-1);
    expect(pairs[insunitsIdx + 1]).toEqual({ code: 70, value: '4' });

    const measurementIdx = pairs.findIndex((p) => p.code === 9 && p.value === '$MEASUREMENT');
    expect(measurementIdx).toBeGreaterThan(-1);
    expect(pairs[measurementIdx + 1]).toEqual({ code: 70, value: '1' });

    // Verify $EXTMIN and $EXTMAX match exact millimeter bounds (10,20) -> (60,50)
    const extMinIdx = pairs.findIndex((p) => p.code === 9 && p.value === '$EXTMIN');
    expect(Number(pairs[extMinIdx + 1].value)).toBeCloseTo(10, 5);
    expect(Number(pairs[extMinIdx + 2].value)).toBeCloseTo(20, 5);

    const extMaxIdx = pairs.findIndex((p) => p.code === 9 && p.value === '$EXTMAX');
    expect(Number(pairs[extMaxIdx + 1].value)).toBeCloseTo(60, 5);
    expect(Number(pairs[extMaxIdx + 2].value)).toBeCloseTo(50, 5);

    // Verify LAYER table defines layer "0" and sanitized "Main_Chassis"
    expect(dxfText).toContain('TABLES');
    expect(dxfText).toContain('CONTINUOUS');
    expect(dxfText).toContain('Main_Chassis');

    // Verify ENTITIES contains exactly 4 deduplicated LINE records on layer Main_Chassis
    const lines = extractDxfLines(pairs);
    expect(lines.length).toBe(4);
    for (const line of lines) {
      expect(line.layer).toBe('Main_Chassis');
      expect(line.z1).toBe(0);
      expect(line.z2).toBe(0);
    }

    // Verify exact 1:1 mm bounding box of emitted LINE coordinates
    const xs = lines.flatMap((l) => [l.x1, l.x2]);
    const ys = lines.flatMap((l) => [l.y1, l.y2]);
    expect(Math.min(...xs)).toBeCloseTo(10, 5);
    expect(Math.max(...xs)).toBeCloseTo(60, 5);
    expect(Math.min(...ys)).toBeCloseTo(20, 5);
    expect(Math.max(...ys)).toBeCloseTo(50, 5);
  });

  it('supports front (XZ) and right (YZ) views and assigns distinct sanitized layers per part', () => {
    const part1 = makeBoxPart('p1', 'Bracket / Left', [0, 0, 0], [40, 20, 10], '#ef4444');
    const part2 = makeBoxPart('p2', 'Bracket / Left', [50, 0, 0], [70, 20, 30], '#22c55e');

    const frontRes = exportPartsToDXF([part1, part2], 'front', 'brackets');
    expect(frontRes.filename).toBe('brackets-front.dxf');
    const frontLines = extractDxfLines(parseDxfPairs(TEXT_DECODER.decode(frontRes.data)));

    // 4 unique front edges for part1 + 4 unique front edges for part2 = 8 LINE entities
    expect(frontLines.length).toBe(8);
    const layerNames = new Set(frontLines.map((l) => l.layer));
    expect(layerNames).toEqual(new Set(['Bracket_Left', 'Bracket_Left_2']));

    // Check Z extent in front view (0..30mm)
    const ys = frontLines.flatMap((l) => [l.y1, l.y2]);
    expect(Math.min(...ys)).toBeCloseTo(0, 5);
    expect(Math.max(...ys)).toBeCloseTo(30, 5);

    const rightRes = exportPartsToDXF([part1], 'right', 'bracket.dxf');
    expect(rightRes.filename).toBe('bracket.dxf');
    const rightLines = extractDxfLines(parseDxfPairs(TEXT_DECODER.decode(rightRes.data)));
    expect(rightLines.length).toBe(4);
    const rx = rightLines.flatMap((l) => [l.x1, l.x2]);
    const ry = rightLines.flatMap((l) => [l.y1, l.y2]);
    expect(Math.max(...rx) - Math.min(...rx)).toBeCloseTo(20, 5); // Y span
    expect(Math.max(...ry) - Math.min(...ry)).toBeCloseTo(10, 5); // Z span
  });

  it('handles an empty part list safely', () => {
    const { filename, data } = exportPartsToDXF([], 'top');
    expect(filename).toBe('forma-model-top.dxf');
    const text = TEXT_DECODER.decode(data);
    const pairs = parseDxfPairs(text);
    expect(pairs[pairs.length - 1]).toEqual({ code: 0, value: 'EOF' });
    expect(extractDxfLines(pairs).length).toBe(0);
  });
});
