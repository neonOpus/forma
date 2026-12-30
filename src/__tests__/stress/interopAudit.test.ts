import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getOC, measureVolume } from 'replicad';
import { analyzeDfm } from '../../analysis/dfm';
import { handleMcpMessage, MCP_PROTOCOL_VERSION, MCP_SERVER_INFO, MCP_TOOLS } from '../../cli/mcpServer';
import { ensureNodeKernel, freeRawParts, getNodeFs, getNodeOs, getNodePath } from '../../cli/nodeKernel';
import { CAD_PRESETS, type CadPreset } from '../../examples/presets';
import { generateDrawingSheet, type DrawingTheme } from '../../export/drawingSheet';
import { exportPartsToDXF, exportPartsToSVG, projectParts2D, type ProjectionView } from '../../export/export2d';
import { crc32, exportPartsTo3MF } from '../../export/export3mf';
import {
  computeFlatPatternGeometry,
  detectSheetMetalParts,
  exportFlatPatternDXF,
  exportFlatPatternSVG,
} from '../../export/flatPattern';
import { clearBuildCache, evaluateProgram, exportPartsToBytes, type EvaluateResult } from '../../kernel/evaluator';
import { resolveProjectImports } from '../../project/multiFile';

const TEXT_DECODER = new TextDecoder();

// ============================================================================
// Shared Preset Build Cache & Scorecard Telemetry
// ============================================================================

interface CompiledPresetEntry {
  preset: CadPreset;
  result: EvaluateResult;
  occtVolumeMm3: number;
  brepValid: boolean;
  invalidBrepParts: string[];
  buildMs: number;
}

interface StepRoundTripMetric {
  presetId: string;
  partCount: number;
  brepValid: boolean;
  stepBytes: number;
  origVolMm3: number;
  reimportVolMm3: number | null;
  volDeltaPct: number | null;
  bboxMaxErrMm: number | null;
  status: 'PASS' | 'FAIL' | 'IMPORT_ERR';
  note?: string;
}

interface StlAuditMetric {
  presetId: string;
  partCount: number;
  brepValid: boolean;
  bytes: number;
  triCount: number;
  occtVolMm3: number;
  stlSignedVolMm3: number;
  volDeltaPct: number;
  openHalfEdges: number;
  nonManifoldEdges: number;
  degenerateTris: number;
  invertedNormals: number;
  status: 'PASS' | 'FAIL';
}

interface ThreeMfAuditMetric {
  presetId: string;
  partCount: number;
  bytes: number;
  objectCount: number;
  vertexCount: number;
  triangleCount: number;
  allCrcValid: boolean;
}

interface DrawingAuditMetric {
  presetId: string;
  partCount: number;
  theme: DrawingTheme;
  scaleLabel: string;
  svgBytes: number;
  hasBom: boolean;
  balloonCount: number;
  outOfBoundsCoords: number;
}

const compiledPresets = new Map<string, CompiledPresetEntry>();

const scorecard = {
  stepRoundTrip: [] as StepRoundTripMetric[],
  stlAudit: [] as StlAuditMetric[],
  threeMfAudit: [] as ThreeMfAuditMetric[],
  svg2dChecked: 0,
  dxf2dChecked: 0,
  flatPatternsChecked: 0,
  drawingAudit: [] as DrawingAuditMetric[],
  multiFileChecks: 0,
  mcpChecks: 0,
};

const MULTI_PART_PRESET_IDS = [
  'hex-assembly',
  'spur-gearbox',
  'threaded-spring',
  'pbr-optical-housing',
  'molded-snap-case',
] as const;

const STEP_REQUIRED_PRESET_IDS = [
  'motor-mount',
  'electronics-enclosure',
  'sheet-metal-bracket',
  'pbr-optical-housing',
  'molded-snap-case',
] as const;

const STL_REPRESENTATIVE_PRESET_IDS = [
  'motor-mount',
  'heatsink',
  'spur-gearbox',
  'sheet-metal-bracket',
  'molded-snap-case',
] as const;

// ============================================================================
// Pure-JS Binary Parsers & Validators (STEP, STL, 3MF ZIP, SVG, DXF)
// ============================================================================

/** Matches standalone NaN / Infinity / undefined tokens without matching words like INFORMATION or FINITE */
const INVALID_NUMERIC_TEXT_RE = /(?:^|[\s,=(:"'\[])([+-]?(?:NaN|Infinity)|undefined)(?:$|[\s,)=:;"'\]/<>])/i;

function hasInvalidNumericToken(text: string): boolean {
  return INVALID_NUMERIC_TEXT_RE.test(text);
}

interface ParsedBinaryStl {
  headerText: string;
  triCount: number;
  byteLength: number;
  nonFiniteFloatCount: number;
  signedVolumeMm3: number;
  degenerateTriCount: number;
  invertedNormalCount: number;
  openHalfEdges: number;
  nonManifoldEdges: number;
  totalUniqueUndirectedEdges: number;
  bboxMin: [number, number, number];
  bboxMax: [number, number, number];
}

function parseAndAuditBinaryStl(bytes: Uint8Array): ParsedBinaryStl {
  if (bytes.byteLength < 84) {
    throw new Error(`Binary STL too small: ${bytes.byteLength} bytes`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerText = TEXT_DECODER.decode(bytes.subarray(0, 80)).replace(/\0+$/, '').trim();
  const triCount = view.getUint32(80, true);
  const expectedByteLength = 84 + 50 * triCount;
  if (bytes.byteLength !== expectedByteLength) {
    throw new Error(
      `Binary STL byte length mismatch: got ${bytes.byteLength}, expected ${expectedByteLength} for ${triCount} triangles`
    );
  }

  let nonFiniteFloatCount = 0;
  let signedVol6 = 0;
  let degenerateTriCount = 0;
  let invertedNormalCount = 0;

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  // Quantize float32 vertices to 0.0001 mm (0.1 um) to snap float32 boundary vertices without merging tiny features
  const VERT_QUANT = 10000;
  const vertexIds = new Map<string, number>();
  let nextVertId = 0;

  const internVertex = (x: number, y: number, z: number): number => {
    const qx = Math.round(x * VERT_QUANT) || 0;
    const qy = Math.round(y * VERT_QUANT) || 0;
    const qz = Math.round(z * VERT_QUANT) || 0;
    const key = `${qx},${qy},${qz}`;
    let id = vertexIds.get(key);
    if (id === undefined) {
      id = nextVertId++;
      vertexIds.set(key, id);
    }
    return id;
  };

  // Track directed half-edge counts: key = "minId:maxId" -> [fwdCount (min->max), revCount (max->min)]
  const edgePairCounts = new Map<string, [number, number]>();
  const addHalfEdge = (a: number, b: number) => {
    if (a === b) return;
    if (a < b) {
      const k = `${a}:${b}`;
      let pair = edgePairCounts.get(k);
      if (!pair) {
        pair = [0, 0];
        edgePairCounts.set(k, pair);
      }
      pair[0]++;
    } else {
      const k = `${b}:${a}`;
      let pair = edgePairCounts.get(k);
      if (!pair) {
        pair = [0, 0];
        edgePairCounts.set(k, pair);
      }
      pair[1]++;
    }
  };

  for (let t = 0; t < triCount; t++) {
    const o = 84 + t * 50;
    const nx = view.getFloat32(o + 0, true);
    const ny = view.getFloat32(o + 4, true);
    const nz = view.getFloat32(o + 8, true);

    const x0 = view.getFloat32(o + 12, true);
    const y0 = view.getFloat32(o + 16, true);
    const z0 = view.getFloat32(o + 20, true);

    const x1 = view.getFloat32(o + 24, true);
    const y1 = view.getFloat32(o + 28, true);
    const z1 = view.getFloat32(o + 32, true);

    const x2 = view.getFloat32(o + 36, true);
    const y2 = view.getFloat32(o + 40, true);
    const z2 = view.getFloat32(o + 44, true);

    const vals = [nx, ny, nz, x0, y0, z0, x1, y1, z1, x2, y2, z2];
    let allFinite = true;
    for (const v of vals) {
      if (!Number.isFinite(v)) {
        nonFiniteFloatCount++;
        allFinite = false;
      }
    }
    if (!allFinite) continue;

    if (x0 < minX) minX = x0;
    if (x1 < minX) minX = x1;
    if (x2 < minX) minX = x2;
    if (y0 < minY) minY = y0;
    if (y1 < minY) minY = y1;
    if (y2 < minY) minY = y2;
    if (z0 < minZ) minZ = z0;
    if (z1 < minZ) minZ = z1;
    if (z2 < minZ) minZ = z2;

    if (x0 > maxX) maxX = x0;
    if (x1 > maxX) maxX = x1;
    if (x2 > maxX) maxX = x2;
    if (y0 > maxY) maxY = y0;
    if (y1 > maxY) maxY = y1;
    if (y2 > maxY) maxY = y2;
    if (z0 > maxZ) maxZ = z0;
    if (z1 > maxZ) maxZ = z1;
    if (z2 > maxZ) maxZ = z2;

    // Signed tetrahedron 6*V = v0 . (v1 x v2)
    const cx = y1 * z2 - z1 * y2;
    const cy = z1 * x2 - x1 * z2;
    const cz = x1 * y2 - y1 * x2;
    signedVol6 += x0 * cx + y0 * cy + z0 * cz;

    // Cross product of edges for face normal & winding agreement check
    const e1x = x1 - x0;
    const e1y = y1 - y0;
    const e1z = z1 - z0;
    const e2x = x2 - x0;
    const e2y = y2 - y0;
    const e2z = z2 - z0;
    const fx = e1y * e2z - e1z * e2y;
    const fy = e1z * e2x - e1x * e2z;
    const fz = e1x * e2y - e1y * e2x;
    const area2 = Math.hypot(fx, fy, fz);

    const nLen = Math.hypot(nx, ny, nz);
    if (area2 > 1e-8 && nLen > 1e-6) {
      const dot = fx * nx + fy * ny + fz * nz;
      if (dot < -1e-6 * area2 * nLen) {
        invertedNormalCount++;
      }
    }

    const id0 = internVertex(x0, y0, z0);
    const id1 = internVertex(x1, y1, z1);
    const id2 = internVertex(x2, y2, z2);

    if (id0 === id1 || id1 === id2 || id2 === id0) {
      degenerateTriCount++;
      continue;
    }

    addHalfEdge(id0, id1);
    addHalfEdge(id1, id2);
    addHalfEdge(id2, id0);
  }

  let openHalfEdges = 0;
  let nonManifoldEdges = 0;
  for (const [fwd, rev] of edgePairCounts.values()) {
    if (fwd !== rev) {
      openHalfEdges += Math.abs(fwd - rev);
    }
    if (fwd > 1 || rev > 1) {
      nonManifoldEdges++;
    }
  }

  return {
    headerText,
    triCount,
    byteLength: bytes.byteLength,
    nonFiniteFloatCount,
    signedVolumeMm3: signedVol6 / 6,
    degenerateTriCount,
    invertedNormalCount,
    openHalfEdges,
    nonManifoldEdges,
    totalUniqueUndirectedEdges: edgePairCounts.size,
    bboxMin: [minX, minY, minZ],
    bboxMax: [maxX, maxY, maxZ],
  };
}

interface ParsedZipEntry {
  name: string;
  data: Uint8Array;
  text: string;
  crc: number;
  localHeaderOffset: number;
}

function parseAndAuditZipArchive(bytes: Uint8Array): Map<string, ParsedZipEntry> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  expect(bytes.byteLength, 'ZIP minimum size').toBeGreaterThanOrEqual(52);
  expect(view.getUint32(0, true), 'ZIP first local header signature PK\\x03\\x04').toBe(0x04034b50);

  // Locate End of Central Directory (no archive comment => last 22 bytes)
  const eocdOffset = bytes.byteLength - 22;
  expect(view.getUint32(eocdOffset, true), 'ZIP EOCD signature PK\\x05\\x06').toBe(0x06054b50);

  const diskEntries = view.getUint16(eocdOffset + 8, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirSize = view.getUint32(eocdOffset + 12, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);
  const commentLen = view.getUint16(eocdOffset + 20, true);

  expect(diskEntries).toBe(totalEntries);
  expect(totalEntries).toBeGreaterThanOrEqual(3);
  expect(commentLen).toBe(0);
  expect(centralDirOffset + centralDirSize).toBe(eocdOffset);

  const entries = new Map<string, ParsedZipEntry>();
  let cdPos = centralDirOffset;

  for (let i = 0; i < totalEntries; i++) {
    expect(view.getUint32(cdPos, true), `CD header #${i} signature PK\\x01\\x02`).toBe(0x02014b50);
    const cdMethod = view.getUint16(cdPos + 10, true);
    const cdCrc = view.getUint32(cdPos + 16, true);
    const cdCompSize = view.getUint32(cdPos + 20, true);
    const cdUncompSize = view.getUint32(cdPos + 24, true);
    const cdNameLen = view.getUint16(cdPos + 28, true);
    const cdExtraLen = view.getUint16(cdPos + 30, true);
    const cdCommentLen = view.getUint16(cdPos + 32, true);
    const localOffset = view.getUint32(cdPos + 42, true);
    const name = TEXT_DECODER.decode(bytes.subarray(cdPos + 46, cdPos + 46 + cdNameLen));

    expect(cdMethod, `${name}: Stored compression method 0`).toBe(0);
    expect(cdCompSize, `${name}: stored compSize === uncompSize`).toBe(cdUncompSize);

    // Cross-verify Local File Header
    expect(view.getUint32(localOffset, true), `${name}: Local header PK\\x03\\x04`).toBe(0x04034b50);
    const lfMethod = view.getUint16(localOffset + 8, true);
    const lfCrc = view.getUint32(localOffset + 14, true);
    const lfCompSize = view.getUint32(localOffset + 18, true);
    const lfUncompSize = view.getUint32(localOffset + 22, true);
    const lfNameLen = view.getUint16(localOffset + 26, true);
    const lfExtraLen = view.getUint16(localOffset + 28, true);
    const lfName = TEXT_DECODER.decode(bytes.subarray(localOffset + 30, localOffset + 30 + lfNameLen));

    expect(lfName).toBe(name);
    expect(lfMethod).toBe(0);
    expect(lfCrc).toBe(cdCrc);
    expect(lfCompSize).toBe(cdCompSize);
    expect(lfUncompSize).toBe(cdUncompSize);

    const dataStart = localOffset + 30 + lfNameLen + lfExtraLen;
    const data = bytes.subarray(dataStart, dataStart + cdCompSize);
    const computedCrc = crc32(data);
    expect(computedCrc, `${name}: non-zero CRC32`).not.toBe(0);
    expect(computedCrc, `${name}: CRC32 checksum matches header`).toBe(cdCrc);

    entries.set(name, {
      name,
      data,
      text: TEXT_DECODER.decode(data),
      crc: cdCrc,
      localHeaderOffset: localOffset,
    });

    cdPos += 46 + cdNameLen + cdExtraLen + cdCommentLen;
  }

  expect(cdPos).toBe(eocdOffset);
  return entries;
}

function shoelacePolygonArea(pts: ReadonlyArray<[number, number]>): number {
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    sum += x1 * y2 - x2 * y1;
  }
  return Math.abs(sum) * 0.5;
}

function parseDxfPairs(dxfText: string): Array<{ code: number; value: string }> {
  const lines = dxfText.replace(/\r\n/g, '\n').trimEnd().split('\n');
  expect(lines.length % 2, 'DXF must contain an even number of group-code/value lines').toBe(0);
  const pairs: Array<{ code: number; value: string }> = [];
  for (let i = 0; i < lines.length; i += 2) {
    const code = Number(lines[i].trim());
    expect(Number.isInteger(code), `DXF group code on line ${i + 1} must be an integer`).toBe(true);
    pairs.push({ code, value: lines[i + 1].trim() });
  }
  return pairs;
}

function countBalancedTag(svg: string, tag: string): { open: number; close: number } {
  const openRe = new RegExp(`<${tag}(?:\\s[^>]*)?>`, 'g');
  const selfClosingRe = new RegExp(`<${tag}(?:\\s[^>]*)?/>`, 'g');
  const closeRe = new RegExp(`</${tag}>`, 'g');
  const totalOpenMatches = (svg.match(openRe) ?? []).length;
  const selfClosingMatches = (svg.match(selfClosingRe) ?? []).length;
  const closeMatches = (svg.match(closeRe) ?? []).length;
  return { open: totalOpenMatches - selfClosingMatches, close: closeMatches };
}

function computeCombinedAssemblyBBox(parts: EvaluateResult['parts']): {
  min: [number, number, number];
  max: [number, number, number];
  size: [number, number, number];
} {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const p of parts) {
    if (p.bbox.min[0] < minX) minX = p.bbox.min[0];
    if (p.bbox.min[1] < minY) minY = p.bbox.min[1];
    if (p.bbox.min[2] < minZ) minZ = p.bbox.min[2];
    if (p.bbox.max[0] > maxX) maxX = p.bbox.max[0];
    if (p.bbox.max[1] > maxY) maxY = p.bbox.max[1];
    if (p.bbox.max[2] > maxZ) maxZ = p.bbox.max[2];
  }
  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    size: [maxX - minX, maxY - minY, maxZ - minZ],
  };
}

// ============================================================================
// Global OpenCASCADE WASM Setup & 13-Preset Compilation
// ============================================================================

beforeAll(async () => {
  await ensureNodeKernel();
  clearBuildCache();
  const oc = getOC();

  expect(CAD_PRESETS.length, 'Forma v1.0 should expose all 13 showcase presets').toBe(13);

  for (const preset of CAD_PRESETS) {
    const t0 = performance.now();
    const result = evaluateProgram(preset.code, { useCache: false });
    const buildMs = performance.now() - t0;

    const errors = result.diagnostics.filter((d) => d.severity === 'error');
    expect(errors, `Preset "${preset.id}" must compile with 0 errors`).toEqual([]);
    expect(result.parts.length, `Preset "${preset.id}" must produce >= 1 part`).toBeGreaterThan(0);

    let occtVolumeMm3 = 0;
    const invalidBrepParts: string[] = [];
    for (const rp of result.rawParts) {
      const vol = Math.abs(measureVolume(rp.shape));
      expect(Number.isFinite(vol) && vol > 0, `${preset.id}/${rp.name}: positive OCCT volume`).toBe(true);
      occtVolumeMm3 += vol;

      const checker = new oc.BRepCheck_Analyzer(rp.shape.wrapped, true, false);
      const valid = checker.IsValid_2();
      checker.delete();
      if (!valid) invalidBrepParts.push(rp.name);
    }

    compiledPresets.set(preset.id, {
      preset,
      result,
      occtVolumeMm3,
      brepValid: invalidBrepParts.length === 0,
      invalidBrepParts,
      buildMs,
    });
  }
}, 120_000);

afterAll(() => {
  const stepPassed = scorecard.stepRoundTrip.filter((m) => m.status === 'PASS').length;
  const stepLines = scorecard.stepRoundTrip.map((m) => {
    const rtVolStr = m.reimportVolMm3 !== null ? m.reimportVolMm3.toFixed(1).padStart(9) : '  CRASHED';
    const errStr = m.volDeltaPct !== null ? `${m.volDeltaPct.toFixed(4).padStart(7)}%` : '     N/A';
    const bboxStr = m.bboxMaxErrMm !== null ? `${m.bboxMaxErrMm.toFixed(3)}mm` : '    N/A';
    return (
      `  ${m.presetId.padEnd(23)} | ${String(m.partCount).padStart(2)}p | brep=${m.brepValid ? 'OK  ' : 'FAIL'} | ` +
      `${(m.stepBytes / 1024).toFixed(1).padStart(7)} KB | orig=${m.origVolMm3.toFixed(1).padStart(9)} | ` +
      `rt=${rtVolStr} | err=${errStr} | bbox=${bboxStr} | ${m.status}`
    );
  });

  const stlPassed = scorecard.stlAudit.filter((m) => m.status === 'PASS').length;
  const stlLines = scorecard.stlAudit.map(
    (m) =>
      `  ${m.presetId.padEnd(23)} | ${String(m.triCount).padStart(6)} tris | ${(m.bytes / 1024).toFixed(1).padStart(7)} KB | ` +
      `volErr=${m.volDeltaPct.toFixed(3).padStart(6)}% | openHE=${String(m.openHalfEdges).padStart(4)} | ` +
      `nonManif=${String(m.nonManifoldEdges).padStart(3)} | deg=${String(m.degenerateTris).padStart(3)} | ` +
      `invN=${m.invertedNormals} | ${m.status}`
  );

  const total3mfBytes = scorecard.threeMfAudit.reduce((s, m) => s + m.bytes, 0);
  const total3mfObjects = scorecard.threeMfAudit.reduce((s, m) => s + m.objectCount, 0);
  const total3mfTris = scorecard.threeMfAudit.reduce((s, m) => s + m.triangleCount, 0);

  const drawingBoms = scorecard.drawingAudit.filter((d) => d.hasBom).length;
  const drawingTotalBalloons = scorecard.drawingAudit.reduce((s, d) => s + d.balloonCount, 0);
  const drawingMaxOob = scorecard.drawingAudit.reduce((mx, d) => Math.max(mx, d.outOfBoundsCoords), 0);

  console.log(
    [
      '',
      '==============================================================================================================',
      '                   FORMA CAD v1.0 — INTEROP & FABRICATION VERIFICATION SCORECARD                              ',
      '==============================================================================================================',
      `  [Suite 1] STEP ISO-10303-21 Round-Trip (${stepPassed}/${scorecard.stepRoundTrip.length} PASS, <=1.0% vol tolerance):`,
      ...stepLines,
      '--------------------------------------------------------------------------------------------------------------',
      `  [Suite 2] Binary STL Watertight Manifold & Winding Audit (${stlPassed}/${scorecard.stlAudit.length} PASS, <=2.0% vol & 0 openHE):`,
      ...stlLines,
      '--------------------------------------------------------------------------------------------------------------',
      `  [Suite 3] 3MF OPC ZIP & XML Integrity : ${scorecard.threeMfAudit.length}/13 PASS | ${total3mfObjects} objects | ${total3mfTris} tris | ${(total3mfBytes / 1024).toFixed(1)} KB | 100% CRC32 OK`,
      `  [Suite 4] 2D Fab (SVG/DXF/FlatPattern): ${scorecard.svg2dChecked} SVGs + ${scorecard.dxf2dChecked} DXFs (top/front/right) | ${scorecard.flatPatternsChecked} sheet-metal blanks verified`,
      `  [Suite 5] ISO 5457/6433 A4 Blueprints : ${scorecard.drawingAudit.length}/26 PASS (tech+blue) | ${drawingBoms} BOMs | ${drawingTotalBalloons} ISO balloons | maxOOB=${drawingMaxOob}`,
      `  [Suite 6] Multi-File Import Resolver  : ${scorecard.multiFileChecks} stress suites PASS (5-deep, diamond, missing, 2/3/self cycles, alias checks)`,
      `  [Suite 7] Stdio MCP Server Protocol   : ${scorecard.mcpChecks} protocol/tool/isolation checks PASS (pbr-optical-housing 4p + 3/3 asserts)`,
      '==============================================================================================================',
      '',
    ].join('\n')
  );

  for (const entry of compiledPresets.values()) {
    freeRawParts(entry.result.rawParts);
  }
  compiledPresets.clear();
  clearBuildCache();
});

// ============================================================================
// Suite 1 — Real STEP Round-Trip Fidelity Across All 13 Presets
// ============================================================================

describe('Suite 1 — Real STEP Round-Trip Fidelity Across Complex Presets', () => {
  it('verifies all 5 required complex presets are included in the STEP round-trip audit', () => {
    for (const id of STEP_REQUIRED_PRESET_IDS) {
      expect(compiledPresets.has(id), `Required preset "${id}" must be compiled`).toBe(true);
    }
  });

  for (const preset of CAD_PRESETS) {
    it(`round-trips "${preset.id}" through ISO-10303-21 STEP export -> import_step() within 1.0% volume`, async () => {
      const entry = compiledPresets.get(preset.id);
      expect(entry, `Compiled preset "${preset.id}" must exist`).toBeDefined();
      const { result: orig, occtVolumeMm3, brepValid } = entry!;

      const stepOut = await exportPartsToBytes(orig.rawParts, 'step');
      expect(stepOut.filename).toMatch(/\.step$/i);
      expect(stepOut.data.byteLength).toBeGreaterThan(200);

      const stepText = TEXT_DECODER.decode(stepOut.data);
      const trimmed = stepText.trim();

      // Verify strict ISO-10303-21 structure and zero NaN/Infinity
      expect(trimmed.startsWith('ISO-10303-21;'), `${preset.id}: STEP header`).toBe(true);
      expect(trimmed.endsWith('END-ISO-10303-21;'), `${preset.id}: STEP footer`).toBe(true);
      expect(stepText).toContain('HEADER;');
      expect(stepText).toContain('DATA;');
      expect(stepText).toContain('ENDSEC;');
      expect(hasInvalidNumericToken(stepText), `${preset.id}: zero NaN/Infinity in STEP`).toBe(false);

      // Re-import into real OpenCASCADE via import_step("roundtrip.step")
      const reimportCode = `part reimported = import_step("roundtrip.step")`;
      const reimport = evaluateProgram(reimportCode, {
        importedAssets: { 'roundtrip.step': stepText },
        useCache: false,
      });

      try {
        const reimportErrors = reimport.diagnostics.filter((d) => d.severity === 'error');
        if (reimportErrors.length > 0 || reimport.rawParts.length === 0) {
          scorecard.stepRoundTrip.push({
            presetId: preset.id,
            partCount: orig.parts.length,
            brepValid,
            stepBytes: stepOut.data.byteLength,
            origVolMm3: occtVolumeMm3,
            reimportVolMm3: null,
            volDeltaPct: null,
            bboxMaxErrMm: null,
            status: 'IMPORT_ERR',
            note: reimportErrors.map((d) => d.message).join('; '),
          });
        }

        expect(reimportErrors, `${preset.id}: zero errors on STEP re-import`).toEqual([]);
        expect(reimport.parts.length, `${preset.id}: re-imported solid exists`).toBe(1);
        expect(reimport.rawParts.length).toBe(1);

        const rtShape = reimport.rawParts[0].shape;
        const rtVolMm3 = Math.abs(measureVolume(rtShape));
        expect(Number.isFinite(rtVolMm3) && rtVolMm3 > 0).toBe(true);

        const volDeltaPct = (Math.abs(rtVolMm3 - occtVolumeMm3) / occtVolumeMm3) * 100;

        // Also compare assembly bounding box extents
        const origBBox = computeCombinedAssemblyBBox(orig.parts);
        const rtBBox = reimport.parts[0].bbox;
        const bboxMaxErrMm = Math.max(
          Math.abs(rtBBox.size[0] - origBBox.size[0]),
          Math.abs(rtBBox.size[1] - origBBox.size[1]),
          Math.abs(rtBBox.size[2] - origBBox.size[2])
        );

        const passed = volDeltaPct <= 1.0 && bboxMaxErrMm <= 0.5;
        scorecard.stepRoundTrip.push({
          presetId: preset.id,
          partCount: orig.parts.length,
          brepValid,
          stepBytes: stepOut.data.byteLength,
          origVolMm3: occtVolumeMm3,
          reimportVolMm3: rtVolMm3,
          volDeltaPct,
          bboxMaxErrMm,
          status: passed ? 'PASS' : 'FAIL',
        });

        expect(
          volDeltaPct,
          `${preset.id}: STEP round-trip volume error ${volDeltaPct.toFixed(4)}% exceeds 1.0%`
        ).toBeLessThanOrEqual(1.0);
        expect(
          bboxMaxErrMm,
          `${preset.id}: STEP round-trip bbox error ${bboxMaxErrMm.toFixed(3)}mm exceeds 0.5mm`
        ).toBeLessThanOrEqual(0.5);
      } finally {
        freeRawParts(reimport.rawParts);
      }
    }, 30_000);
  }
});

// ============================================================================
// Suite 2 — Binary STL Watertight Manifold & Winding Audit Across ALL 13 Presets
// ============================================================================

describe('Suite 2 — Binary STL Watertight Manifold & Winding Audit Across ALL 13 Presets', () => {
  it('verifies representative presets list is covered in the 13-preset STL manifold sweep', () => {
    for (const id of STL_REPRESENTATIVE_PRESET_IDS) {
      expect(compiledPresets.has(id), `Representative preset "${id}" must be present`).toBe(true);
    }
  });

  for (const preset of CAD_PRESETS) {
    it(`audits binary STL structure, winding volume (<=2%), and half-edge manifoldness for "${preset.id}"`, async () => {
      const entry = compiledPresets.get(preset.id)!;
      const stlOut = await exportPartsToBytes(entry.result.rawParts, 'stl');

      expect(stlOut.filename).toMatch(/\.stl$/i);
      const parsed = parseAndAuditBinaryStl(stlOut.data);

      // Exact binary STL size === 84 + 50 * triCount
      expect(parsed.triCount, `${preset.id}: non-zero triangle count`).toBeGreaterThan(0);
      expect(parsed.byteLength, `${preset.id}: exact STL byte length`).toBe(84 + 50 * parsed.triCount);

      // Zero NaN/Infinity vertices or normals
      expect(parsed.nonFiniteFloatCount, `${preset.id}: zero NaN/Infinity floats`).toBe(0);

      // Positive signed tetrahedron volume (proves outward CCW winding)
      expect(
        parsed.signedVolumeMm3,
        `${preset.id}: positive signed volume (outward winding)`
      ).toBeGreaterThan(0);

      // Match OpenCASCADE measureVolume within 2.0%
      const volDeltaPct =
        (Math.abs(parsed.signedVolumeMm3 - entry.occtVolumeMm3) / entry.occtVolumeMm3) * 100;

      const stlPassed =
        volDeltaPct <= 2.0 && parsed.openHalfEdges === 0 && parsed.invertedNormalCount === 0;

      scorecard.stlAudit.push({
        presetId: preset.id,
        partCount: entry.result.parts.length,
        brepValid: entry.brepValid,
        bytes: parsed.byteLength,
        triCount: parsed.triCount,
        occtVolMm3: entry.occtVolumeMm3,
        stlSignedVolMm3: parsed.signedVolumeMm3,
        volDeltaPct,
        openHalfEdges: parsed.openHalfEdges,
        nonManifoldEdges: parsed.nonManifoldEdges,
        degenerateTris: parsed.degenerateTriCount,
        invertedNormals: parsed.invertedNormalCount,
        status: stlPassed ? 'PASS' : 'FAIL',
      });

      expect(
        volDeltaPct,
        `${preset.id}: STL signed volume (${parsed.signedVolumeMm3.toFixed(2)}) vs OCCT (${entry.occtVolumeMm3.toFixed(2)}) delta ${volDeltaPct.toFixed(3)}% > 2.0%`
      ).toBeLessThanOrEqual(2.0);

      // Half-edge manifold closedness audit (every edge matched by opposite half-edge => 0 open half-edges)
      expect(
        parsed.openHalfEdges,
        `${preset.id}: binary STL has ${parsed.openHalfEdges} unmatched open half-edges (not watertight)`
      ).toBe(0);

      // Stored triangle normals agree with triangle vertex winding
      expect(
        parsed.invertedNormalCount,
        `${preset.id}: stored normals disagree with vertex winding on ${parsed.invertedNormalCount} tris`
      ).toBe(0);
    }, 30_000);
  }
});

// ============================================================================
// Suite 3 — 3MF Archive & XML Integrity Across ALL 13 Presets
// ============================================================================

describe('Suite 3 — 3MF Archive & XML Integrity Across ALL 13 Presets', () => {
  for (const preset of CAD_PRESETS) {
    it(`exports valid OPC ZIP, CRC32, and millimeter XML 3MF for "${preset.id}"`, () => {
      const entry = compiledPresets.get(preset.id)!;
      const parts = entry.result.parts;
      const out = exportPartsTo3MF(parts, preset.id);

      expect(out.filename).toBe(`${preset.id}.3mf`);
      expect(out.data.byteLength).toBeGreaterThan(200);

      // Full PKZip local header + Central Directory + EOCD + CRC32 audit
      const entries = parseAndAuditZipArchive(out.data);
      expect(entries.has('[Content_Types].xml')).toBe(true);
      expect(entries.has('_rels/.rels')).toBe(true);
      expect(entries.has('3D/3dmodel.model')).toBe(true);

      const contentTypes = entries.get('[Content_Types].xml')!.text;
      expect(contentTypes).toContain('Extension="rels"');
      expect(contentTypes).toContain('Extension="model"');
      expect(contentTypes).toContain('3dmanufacturing-3dmodel+xml');

      const rels = entries.get('_rels/.rels')!.text;
      expect(rels).toContain('Target="/3D/3dmodel.model"');

      const modelXml = entries.get('3D/3dmodel.model')!.text;
      expect(modelXml).toContain('<model unit="millimeter"');
      expect(modelXml).toContain('</model>');
      expect(hasInvalidNumericToken(modelXml), `${preset.id}: zero NaN/Infinity in 3MF XML`).toBe(false);

      // Exact object count === parts.length, build item count === parts.length, basematerials === parts.length
      const objectMatches = [...modelXml.matchAll(/<object\s+id="(\d+)"[^>]*type="model"[^>]*>/g)];
      const buildItemMatches = [...modelXml.matchAll(/<item\s+objectid="(\d+)"\s*\/>/g)];
      const baseMatMatches = [
        ...modelXml.matchAll(/<m:base\s+name="[^"]*"\s+displaycolor="(#[0-9A-F]{8})"\s*\/>/g),
      ];

      expect(objectMatches.length, `${preset.id}: 3MF <object> count === parts.length`).toBe(parts.length);
      expect(buildItemMatches.length, `${preset.id}: 3MF <item> count === parts.length`).toBe(parts.length);
      expect(baseMatMatches.length, `${preset.id}: 3MF <m:base> count === parts.length`).toBe(parts.length);

      // Verify every build item references a declared object ID
      const objectIds = new Set(objectMatches.map((m) => m[1]));
      for (const itemMatch of buildItemMatches) {
        expect(objectIds.has(itemMatch[1]), `${preset.id}: build item references valid object`).toBe(true);
      }

      // Per-object vertex & triangle index bounds validation
      const objectBlocks = [...modelXml.matchAll(/<object\s+id="\d+"[\s\S]*?<\/object>/g)];
      expect(objectBlocks.length).toBe(parts.length);

      let totalVerts = 0;
      let totalTris = 0;
      for (const block of objectBlocks) {
        const xml = block[0];
        const vertMatches = [...xml.matchAll(/<vertex\s+x="([^"]+)"\s+y="([^"]+)"\s+z="([^"]+)"\s*\/>/g)];
        const triMatches = [...xml.matchAll(/<triangle\s+v1="(\d+)"\s+v2="(\d+)"\s+v3="(\d+)"\s*\/>/g)];

        const vCount = vertMatches.length;
        expect(vCount, `${preset.id}: object vertex count >= 3`).toBeGreaterThanOrEqual(3);
        expect(triMatches.length, `${preset.id}: object triangle count >= 1`).toBeGreaterThanOrEqual(1);

        for (const vm of vertMatches) {
          expect(Number.isFinite(Number(vm[1]))).toBe(true);
          expect(Number.isFinite(Number(vm[2]))).toBe(true);
          expect(Number.isFinite(Number(vm[3]))).toBe(true);
        }

        for (const tm of triMatches) {
          const v1 = Number(tm[1]);
          const v2 = Number(tm[2]);
          const v3 = Number(tm[3]);
          expect(v1).toBeGreaterThanOrEqual(0);
          expect(v1).toBeLessThan(vCount);
          expect(v2).toBeGreaterThanOrEqual(0);
          expect(v2).toBeLessThan(vCount);
          expect(v3).toBeGreaterThanOrEqual(0);
          expect(v3).toBeLessThan(vCount);
          expect(v1 !== v2 && v2 !== v3 && v1 !== v3, `${preset.id}: distinct triangle vertices`).toBe(true);
        }

        totalVerts += vCount;
        totalTris += triMatches.length;
      }

      scorecard.threeMfAudit.push({
        presetId: preset.id,
        partCount: parts.length,
        bytes: out.data.byteLength,
        objectCount: objectMatches.length,
        vertexCount: totalVerts,
        triangleCount: totalTris,
        allCrcValid: true,
      });
    });
  }
});

// ============================================================================
// Suite 4 — 1:1 mm SVG, AutoCAD R12 DXF & Sheet-Metal Flat Pattern Audit
// ============================================================================

describe('Suite 4 — 1:1 mm SVG, AutoCAD R12 DXF & Sheet-Metal Flat Pattern Fabrication Audit', () => {
  const views: ProjectionView[] = ['top', 'front', 'right'];

  it('exports valid 1:1 mm SVG and AutoCAD R12 DXF across all 13 presets on top, front, and right views', () => {
    for (const preset of CAD_PRESETS) {
      const entry = compiledPresets.get(preset.id)!;
      const parts = entry.result.parts;

      for (const view of views) {
        const proj = projectParts2D(parts, view);
        expect(proj.totalSegments, `${preset.id} (${view}): non-zero projected segments`).toBeGreaterThan(0);

        // --- 1:1 mm SVG ---
        const svgOut = exportPartsToSVG(parts, view, preset.id);
        expect(svgOut.filename).toBe(`${preset.id}-${view}.svg`);
        const svgText = TEXT_DECODER.decode(svgOut.data);

        expect(svgText).toContain('<?xml version="1.0" encoding="UTF-8"?>');
        expect(hasInvalidNumericToken(svgText), `${preset.id} (${view}) SVG: zero NaN/Infinity`).toBe(false);

        const svgTagMatch = /<svg[^>]*width="([0-9.]+)mm"\s+height="([0-9.]+)mm"\s+viewBox="0 0 ([0-9.]+) ([0-9.]+)"/.exec(
          svgText
        );
        expect(svgTagMatch, `${preset.id} (${view}) SVG: exact mm width/height & viewBox`).not.toBeNull();
        expect(svgTagMatch![1], `${preset.id} (${view}) SVG: 1:1 width === viewBox width`).toBe(svgTagMatch![3]);
        expect(svgTagMatch![2], `${preset.id} (${view}) SVG: 1:1 height === viewBox height`).toBe(svgTagMatch![4]);

        const canvasW = Number(svgTagMatch![1]);
        const canvasH = Number(svgTagMatch![2]);
        expect(canvasW).toBeGreaterThanOrEqual(proj.bbox.width - 1e-3);
        expect(canvasH).toBeGreaterThanOrEqual(proj.bbox.height - 1e-3);

        const lineCount = (svgText.match(/<line\s+x1="/g) ?? []).length;
        expect(lineCount, `${preset.id} (${view}) SVG: projected line count`).toBe(proj.totalSegments);

        const svgBal = countBalancedTag(svgText, 'svg');
        expect(svgBal.open).toBe(1);
        expect(svgBal.close).toBe(1);
        scorecard.svg2dChecked++;

        // --- AutoCAD R12 DXF ---
        const dxfOut = exportPartsToDXF(parts, view, preset.id);
        expect(dxfOut.filename).toBe(`${preset.id}-${view}.dxf`);
        const dxfText = TEXT_DECODER.decode(dxfOut.data);

        expect(hasInvalidNumericToken(dxfText), `${preset.id} (${view}) DXF: zero NaN/Infinity`).toBe(false);
        const pairs = parseDxfPairs(dxfText);

        const findHeaderVar = (varName: string): { code: number; value: string } | undefined => {
          const idx = pairs.findIndex((p) => p.code === 9 && p.value === varName);
          return idx >= 0 ? pairs[idx + 1] : undefined;
        };

        expect(findHeaderVar('$ACADVER')?.value, `${preset.id} (${view}) DXF: AC1009`).toBe('AC1009');
        expect(findHeaderVar('$INSUNITS'), `${preset.id} (${view}) DXF: $INSUNITS=4 (mm)`).toEqual({
          code: 70,
          value: '4',
        });
        expect(findHeaderVar('$MEASUREMENT'), `${preset.id} (${view}) DXF: metric`).toEqual({
          code: 70,
          value: '1',
        });

        const lastPair = pairs[pairs.length - 1];
        expect(lastPair, `${preset.id} (${view}) DXF: ends with 0/EOF`).toEqual({ code: 0, value: 'EOF' });

        // Validate every DXF LINE entity has finite coordinates
        let dxfLineEntities = 0;
        for (let i = 0; i < pairs.length; i++) {
          if (pairs[i].code === 0 && pairs[i].value === 'LINE') {
            dxfLineEntities++;
            for (let k = i + 1; k < pairs.length && pairs[k].code !== 0; k++) {
              if ([10, 20, 30, 11, 21, 31].includes(pairs[k].code)) {
                expect(Number.isFinite(Number(pairs[k].value))).toBe(true);
              }
            }
          }
        }
        expect(dxfLineEntities, `${preset.id} (${view}) DXF: LINE count matches segments`).toBe(
          proj.totalSegments
        );
        scorecard.dxf2dChecked++;
      }
    }
  });

  it('audits sheet-metal flat-pattern detection, exact K-factor blank area, SVG & DXF layers on sheet-metal-bracket + L/U/tray', () => {
    const smPreset = CAD_PRESETS.find((p) => p.id === 'sheet-metal-bracket')!;
    expect(smPreset).toBeDefined();

    const cases: Array<{
      label: string;
      source: string;
      expectedPartName: string;
      expectedSides: 'L' | 'U' | 'tray';
      thickness: number;
      baseW: number;
      baseD: number;
      flangeH: number;
      bendR: number;
      kFactor: number;
      expectedBends: number;
      expectedCutVertices: number;
    }> = [
      {
        label: 'preset:sheet-metal-bracket',
        source: smPreset.code,
        expectedPartName: 'bracket',
        expectedSides: 'U',
        thickness: 2,
        baseW: 68,
        baseD: 44,
        flangeH: 18,
        bendR: 3, // default thickness * 1.5
        kFactor: 0.42,
        expectedBends: 2,
        expectedCutVertices: 4,
      },
      {
        label: 'synthetic:L-clip',
        source: `
param t = 1.5mm
param w = 50mm
param d = 30mm
param h = 20mm
part l_clip = sheet_metal(thickness: t, base_w: w, base_d: d, flange_h: h, bend_r: 2mm, sides: "L", k_factor: 0.38)
`,
        expectedPartName: 'l_clip',
        expectedSides: 'L',
        thickness: 1.5,
        baseW: 50,
        baseD: 30,
        flangeH: 20,
        bendR: 2,
        kFactor: 0.38,
        expectedBends: 1,
        expectedCutVertices: 4,
      },
      {
        label: 'synthetic:U-channel',
        source: `
param t = 2.5mm
let w = 80mm
let d = 52mm
part u_channel = sheet_metal(thickness: t, base_w: w, base_d: d, flange_h: 25mm, bend_r: 3.5mm, sides: "U", k_factor: 0.44)
`,
        expectedPartName: 'u_channel',
        expectedSides: 'U',
        thickness: 2.5,
        baseW: 80,
        baseD: 52,
        flangeH: 25,
        bendR: 3.5,
        kFactor: 0.44,
        expectedBends: 2,
        expectedCutVertices: 4,
      },
      {
        label: 'synthetic:tray-chassis',
        source: `
param t = 2mm
param w = 100mm
param d = 70mm
param h = 16mm
let raw_tray = sheet_metal(thickness: t, base_w: w, base_d: d, flange_h: h, bend_r: 3mm, sides: "tray", k_factor: 0.42)
part electronics_tray = raw_tray |> color("#38bdf8")
`,
        expectedPartName: 'electronics_tray',
        expectedSides: 'tray',
        thickness: 2,
        baseW: 100,
        baseD: 70,
        flangeH: 16,
        bendR: 3,
        kFactor: 0.42,
        expectedBends: 4,
        expectedCutVertices: 12,
      },
    ];

    for (const tc of cases) {
      const detected = detectSheetMetalParts(tc.source);
      expect(detected.length, `${tc.label}: detected 1 sheet-metal part`).toBe(1);

      const { partName, flatPattern: fp } = detected[0];
      expect(partName, `${tc.label}: part name`).toBe(tc.expectedPartName);
      expect(fp.sides, `${tc.label}: sides`).toBe(tc.expectedSides);
      expect(fp.bendCount, `${tc.label}: bendCount`).toBe(tc.expectedBends);

      // Analytical K-factor flat pattern verification
      const ossb = tc.bendR + tc.thickness;
      const ba = (Math.PI / 2) * (tc.bendR + tc.kFactor * tc.thickness);
      const bd = 2 * ossb - ba;
      const bendsX = tc.expectedSides === 'L' ? 1 : 2;
      const bendsY = tc.expectedSides === 'tray' ? 2 : 0;
      const expectedFlatW = tc.baseW + bendsX * tc.flangeH - bendsX * bd;
      const expectedFlatD = tc.baseD + bendsY * tc.flangeH - bendsY * bd;
      const expectedBlankArea = expectedFlatW * expectedFlatD;

      expect(fp.bendAllowanceMm).toBeCloseTo(ba, 6);
      expect(fp.outsideSetbackMm).toBeCloseTo(ossb, 6);
      expect(fp.bendDeductionMm).toBeCloseTo(bd, 6);
      expect(fp.flatWidthMm).toBeCloseTo(expectedFlatW, 6);
      expect(fp.flatDepthMm).toBeCloseTo(expectedFlatD, 6);
      expect(fp.blankAreaMm2, `${tc.label}: exact bounding blank area`).toBeCloseTo(expectedBlankArea, 4);

      // Verify 2D unfolded geometry polygon & exact net shoelace cut area
      const geom = computeFlatPatternGeometry(fp);
      expect(geom.outlineLoops).toHaveLength(1);
      expect(geom.outlineLoops[0]).toHaveLength(tc.expectedCutVertices);
      expect(geom.bendLines).toHaveLength(tc.expectedBends);

      const netCutArea = shoelacePolygonArea(geom.outlineLoops[0]);
      if (tc.expectedSides === 'tray') {
        const flangeLeg = tc.flangeH - bd * 0.5;
        const expectedTrayNetArea = expectedBlankArea - 4 * flangeLeg * flangeLeg;
        expect(netCutArea, `${tc.label}: exact 12-vertex cross net cut area`).toBeCloseTo(
          expectedTrayNetArea,
          4
        );
      } else {
        expect(netCutArea, `${tc.label}: exact rectangular net cut area`).toBeCloseTo(
          expectedBlankArea,
          4
        );
      }

      // --- Flat Pattern SVG ---
      const flatSvg = exportFlatPatternSVG(fp, partName);
      expect(flatSvg.filename).toMatch(/-flat-pattern\.svg$/i);
      expect(hasInvalidNumericToken(flatSvg.svg), `${tc.label} flat SVG: zero NaN/Infinity`).toBe(false);
      expect(flatSvg.svg).toContain('id="cut-outline"');
      expect(flatSvg.svg).toContain('id="bend-lines"');
      expect(flatSvg.svg).toContain('id="bend-labels"');
      expect(flatSvg.svg).toContain('id="title-block"');

      const svgDimMatch = /<svg[^>]*width="([0-9.]+)mm"\s+height="([0-9.]+)mm"\s+viewBox="0 0 ([0-9.]+) ([0-9.]+)"/.exec(
        flatSvg.svg
      );
      expect(svgDimMatch, `${tc.label} flat SVG: 1:1 mm canvas`).not.toBeNull();
      expect(svgDimMatch![1]).toBe(svgDimMatch![3]);
      expect(svgDimMatch![2]).toBe(svgDimMatch![4]);

      const bendLinesGroup = /<g id="bend-lines"[\s\S]*?<\/g>/.exec(flatSvg.svg)?.[0] ?? '';
      const svgBendCount = (bendLinesGroup.match(/<line\s+/g) ?? []).length;
      expect(svgBendCount, `${tc.label} flat SVG: bend line count`).toBe(tc.expectedBends);

      // --- Flat Pattern DXF ---
      const flatDxf = exportFlatPatternDXF(fp, partName);
      expect(flatDxf.filename).toMatch(/-flat-pattern\.dxf$/i);
      expect(hasInvalidNumericToken(flatDxf.dxf), `${tc.label} flat DXF: zero NaN/Infinity`).toBe(false);

      const pairs = parseDxfPairs(flatDxf.dxf);
      expect(pairs.some((p) => p.code === 1 && p.value === 'AC1009')).toBe(true);
      const insIdx = pairs.findIndex((p) => p.code === 9 && p.value === '$INSUNITS');
      expect(insIdx).toBeGreaterThan(-1);
      expect(pairs[insIdx + 1]).toEqual({ code: 70, value: '4' });
      expect(pairs[pairs.length - 1]).toEqual({ code: 0, value: 'EOF' });

      // Count LINE entities specifically on CUT_OUTLINE and BEND_LINES layers
      let cutOutlineLines = 0;
      let bendLayerLines = 0;
      let annotationTexts = 0;
      for (let i = 0; i < pairs.length - 1; i++) {
        if (pairs[i].code === 0 && pairs[i].value === 'LINE' && pairs[i + 1].code === 8) {
          if (pairs[i + 1].value === 'CUT_OUTLINE') cutOutlineLines++;
          if (pairs[i + 1].value === 'BEND_LINES') bendLayerLines++;
        }
        if (pairs[i].code === 0 && pairs[i].value === 'TEXT' && pairs[i + 1].code === 8) {
          if (pairs[i + 1].value === 'ANNOTATIONS') annotationTexts++;
        }
      }

      expect(flatDxf.dxf).toContain('CUT_OUTLINE');
      expect(flatDxf.dxf).toContain('BEND_LINES');
      expect(flatDxf.dxf).toContain('ANNOTATIONS');
      expect(cutOutlineLines, `${tc.label} flat DXF: CUT_OUTLINE segments`).toBe(tc.expectedCutVertices);
      expect(bendLayerLines, `${tc.label} flat DXF: BEND_LINES segments`).toBe(tc.expectedBends);
      expect(annotationTexts, `${tc.label} flat DXF: ANNOTATIONS text entities`).toBe(tc.expectedBends + 1);

      scorecard.flatPatternsChecked++;
    }
  });
});

// ============================================================================
// Suite 5 — ISO 5457 / ISO 6433 A4 Blueprint SVG Audit Across ALL 13 Presets
// ============================================================================

describe('Suite 5 — ISO 5457 / ISO 6433 A4 Blueprint SVG Audit Across ALL 13 Presets (Both Themes)', () => {
  const themes: DrawingTheme[] = ['technical', 'blueprint'];
  const multiPartSet = new Set<string>(MULTI_PART_PRESET_IDS);

  for (const preset of CAD_PRESETS) {
    for (const theme of themes) {
      it(`generates valid A4 "${theme}" blueprint SVG with BOM & ISO balloons for "${preset.id}"`, () => {
        const entry = compiledPresets.get(preset.id)!;
        const parts = entry.result.parts;
        const dfmReport = analyzeDfm(parts, 'pla');

        const sheet = generateDrawingSheet(parts, {
          title: preset.name,
          theme,
          dfmReport,
          dateStr: '2026-12-29',
          documentNumber: `FORMA-${preset.id.toUpperCase().slice(0, 10)}`,
        });

        const { svg } = sheet;

        // 1. Exact A4 landscape sheet dimensions & XML header
        expect(svg).toContain('<?xml version="1.0" encoding="UTF-8"?>');
        expect(svg).toContain('width="297mm" height="210mm" viewBox="0 0 297 210"');
        expect(sheet.scaleFactor).toBeGreaterThan(0);
        expect(sheet.scaleLabel).toMatch(/^\d+:\d+$/);
        expect(sheet.data.byteLength).toBeGreaterThan(1000);

        // 2. Zero NaN / undefined / Infinity anywhere in SVG markup
        expect(
          hasInvalidNumericToken(svg),
          `${preset.id} (${theme}): found NaN/undefined/Infinity in drawing SVG`
        ).toBe(false);

        // 3. Valid balanced <svg> and <g> tags
        const svgBal = countBalancedTag(svg, 'svg');
        expect(svgBal.open, `${preset.id} (${theme}): 1 <svg> open`).toBe(1);
        expect(svgBal.close, `${preset.id} (${theme}): 1 </svg> close`).toBe(1);

        const gBal = countBalancedTag(svg, 'g');
        expect(gBal.open, `${preset.id} (${theme}): balanced <g> tags`).toBe(gBal.close);
        expect(gBal.open).toBeGreaterThan(8);

        // 4. Required ISO 5457 engineering layout components
        expect(svg).toContain('id="sheet-frame"');
        expect(svg).toContain('id="view-top"');
        expect(svg).toContain('id="view-front"');
        expect(svg).toContain('id="view-right"');
        expect(svg).toContain('id="view-isometric"');
        expect(svg).toContain('id="third-angle-symbol"');
        expect(svg).toContain('id="iso-triad"');
        expect(svg).toContain('id="engineering-notes"');
        expect(svg).toContain('id="title-block"');

        if (theme === 'blueprint') {
          expect(svg).toContain('id="blueprint-grid"');
        }

        // 5. Verify all <line> and <circle> geometry coordinates lie within A4 [0..297] x [0..210]
        let outOfBoundsCoords = 0;
        for (const lm of svg.matchAll(/<line\s+x1="([^"]+)"\s+y1="([^"]+)"\s+x2="([^"]+)"\s+y2="([^"]+)"/g)) {
          const x1 = Number(lm[1]);
          const y1 = Number(lm[2]);
          const x2 = Number(lm[3]);
          const y2 = Number(lm[4]);
          if (
            !Number.isFinite(x1) ||
            !Number.isFinite(y1) ||
            !Number.isFinite(x2) ||
            !Number.isFinite(y2) ||
            x1 < -0.5 ||
            x1 > 297.5 ||
            x2 < -0.5 ||
            x2 > 297.5 ||
            y1 < -0.5 ||
            y1 > 210.5 ||
            y2 < -0.5 ||
            y2 > 210.5
          ) {
            outOfBoundsCoords++;
          }
        }
        for (const cm of svg.matchAll(/<circle\s+cx="([^"]+)"\s+cy="([^"]+)"\s+r="([^"]+)"/g)) {
          const cx = Number(cm[1]);
          const cy = Number(cm[2]);
          const r = Number(cm[3]);
          if (
            !Number.isFinite(cx) ||
            !Number.isFinite(cy) ||
            !Number.isFinite(r) ||
            cx - r < -0.5 ||
            cx + r > 297.5 ||
            cy - r < -0.5 ||
            cy + r > 210.5
          ) {
            outOfBoundsCoords++;
          }
        }
        expect(outOfBoundsCoords, `${preset.id} (${theme}): SVG geometry coordinates inside A4 bounds`).toBe(0);

        // 6. BOM & ISO 6433 Auto-Balloons check
        const isMultiPart = parts.length > 1;
        if (multiPartSet.has(preset.id)) {
          expect(isMultiPart, `${preset.id} must be a multi-part preset`).toBe(true);
        }

        const hasBom = svg.includes('id="bom-table"') && svg.includes('BILL OF MATERIALS');
        const hasBalloons = svg.includes('id="iso-balloons"');
        const balloonItems = [...svg.matchAll(/<g class="iso-balloon" data-item="(\d+)">/g)];

        if (isMultiPart) {
          expect(hasBom, `${preset.id} (${theme}): BOM table required on multi-part assembly`).toBe(true);
          expect(svg).toContain(`BILL OF MATERIALS (${parts.length} PARTS)`);
          expect(
            hasBalloons,
            `${preset.id} (${theme}): ISO 6433 Auto-Balloons (iso-balloons) required on multi-part assembly`
          ).toBe(true);
          expect(
            balloonItems.length,
            `${preset.id} (${theme}): exact balloon count matches parts.length`
          ).toBe(Math.min(parts.length, 6));

          // Verify sequential item numbers 1..N and non-overlapping balloon circles
          const balloonCenters: Array<{ item: number; cx: number; cy: number }> = [];
          const balloonBlock = /<g id="iso-balloons"[\s\S]*?<\/g>\n\s*<\/g>/.exec(svg)?.[0] ?? svg;
          for (let idx = 0; idx < balloonItems.length; idx++) {
            expect(Number(balloonItems[idx][1])).toBe(idx + 1);
          }
          for (const cm of balloonBlock.matchAll(
            /<g class="iso-balloon" data-item="(\d+)">[\s\S]*?<circle cx="([^"]+)" cy="([^"]+)" r="2\.6"/g
          )) {
            const cx = Number(cm[2]);
            const cy = Number(cm[3]);
            expect(cx).toBeGreaterThanOrEqual(0);
            expect(cx).toBeLessThanOrEqual(297);
            expect(cy).toBeGreaterThanOrEqual(0);
            expect(cy).toBeLessThanOrEqual(210);
            balloonCenters.push({ item: Number(cm[1]), cx, cy });
          }
          expect(balloonCenters.length).toBe(balloonItems.length);
          for (let a = 0; a < balloonCenters.length; a++) {
            for (let b = a + 1; b < balloonCenters.length; b++) {
              const dist = Math.hypot(
                balloonCenters[a].cx - balloonCenters[b].cx,
                balloonCenters[a].cy - balloonCenters[b].cy
              );
              expect(
                dist,
                `${preset.id} (${theme}): balloons #${balloonCenters[a].item} & #${balloonCenters[b].item} overlap (dist=${dist.toFixed(2)}mm)`
              ).toBeGreaterThanOrEqual(5.0);
            }
          }
        } else {
          expect(hasBom, `${preset.id} (${theme}): single-part sheet omits BOM`).toBe(false);
          expect(hasBalloons, `${preset.id} (${theme}): single-part sheet omits balloons`).toBe(false);
        }

        scorecard.drawingAudit.push({
          presetId: preset.id,
          partCount: parts.length,
          theme,
          scaleLabel: sheet.scaleLabel,
          svgBytes: sheet.data.byteLength,
          hasBom,
          balloonCount: balloonItems.length,
          outOfBoundsCoords,
        });
      });
    }
  }
});

// ============================================================================
// Suite 6 — Multi-File `import` Resolver Stress & Cycle Safety
// ============================================================================

describe('Suite 6 — Multi-File import Resolver Stress & Cycle Safety', () => {
  it('resolves a 5-level deep nested import chain and compiles exact OpenCASCADE geometry', () => {
    const files: Record<string, string> = {
      'lib/l5_constants.forma': `
let base_unit = 10mm
fn scaled_unit(k) {
  base_unit * k
}
`,
      'lib/l4_profile.forma': `
import "./l5_constants.forma"
let pad_w = scaled_unit(4)
let pad_h = scaled_unit(2)
`,
      'lib/l3_plate.forma': `
import "./l4_profile.forma"
part core_plate = box(pad_w, pad_h, base_unit)
`,
      'lib/l2_boss.forma': `
import "./l3_plate.forma" as plate_mod
part plate_with_boss = plate_mod
  |> union(box(10mm, 10mm, 10mm) |> translate(z: 10mm))
`,
      'sub/l1_assembly.forma': `
import "../lib/l2_boss.forma" as sub_mod
part stage1 = sub_mod |> translate(x: 5mm)
`,
      'main.forma': `
import "./sub/l1_assembly.forma" as nested
part final_bracket = nested |> color("#38bdf8")
`,
    };

    const resolved = resolveProjectImports('main.forma', files);
    const errors = resolved.diagnostics.filter((d) => d.severity === 'error');
    expect(errors).toEqual([]);
    expect(resolved.resolvedFiles).toEqual([
      'lib/l5_constants.forma',
      'lib/l4_profile.forma',
      'lib/l3_plate.forma',
      'lib/l2_boss.forma',
      'sub/l1_assembly.forma',
      'main.forma',
    ]);

    // Compile the 5-level bundled output in real OpenCASCADE WASM!
    // Volume = box(40, 20, 10) + box(10, 10, 10) = 8000 + 1000 = 9000 mm³
    const evalRes = evaluateProgram(resolved.bundledSource, { useCache: false });
    try {
      expect(evalRes.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(evalRes.parts).toHaveLength(1);
      expect(evalRes.parts[0].name).toBe('final_bracket');
      expect(evalRes.parts[0].volumeMm3).toBeCloseTo(9000, 0);
    } finally {
      freeRawParts(evalRes.rawParts);
    }
    scorecard.multiFileChecks++;
  });

  it('resolves diamond shared imports (A -> B & C -> D) emitting D exactly once and compiling cleanly', () => {
    const files: Record<string, string> = {
      'shared/hub.forma': `
param hub_s = 12mm [8mm..20mm]
part hub = box(hub_s, hub_s, hub_s)
`,
      'parts/left_arm.forma': `
import "../shared/hub.forma" as d_left
part arm_l = d_left |> translate(x: -20mm)
`,
      'parts/right_arm.forma': `
import "../shared/hub.forma" as d_right
part arm_r = d_right |> translate(x: 20mm)
`,
      'main.forma': `
import "./parts/left_arm.forma" as left
import "./parts/right_arm.forma" as right
import "./shared/hub.forma" as center_hub

part left_part = left |> color("#60a5fa")
part right_part = right |> color("#f59e0b")
part center_part = center_hub |> color("#10b981")
`,
    };

    const resolved = resolveProjectImports('main.forma', files);
    const errors = resolved.diagnostics.filter((d) => d.severity === 'error');
    expect(errors).toEqual([]);

    // D ("shared/hub.forma") must appear exactly once in topological resolvedFiles
    const hubOccurrences = resolved.resolvedFiles.filter((f) => f === 'shared/hub.forma');
    expect(hubOccurrences).toHaveLength(1);
    expect(resolved.resolvedFiles).toHaveLength(4);
    expect(resolved.resolvedFiles[0]).toBe('shared/hub.forma');
    expect(resolved.resolvedFiles[resolved.resolvedFiles.length - 1]).toBe('main.forma');

    // D's body section must be emitted exactly once in bundledSource
    const hubSectionHeaders = resolved.bundledSource.match(/\/\/ === Imported from shared\/hub\.forma/g) ?? [];
    expect(hubSectionHeaders).toHaveLength(1);

    // Compile diamond assembly in real OpenCASCADE WASM: 3 cubes of 12³ = 1728 mm³ each
    const evalRes = evaluateProgram(resolved.bundledSource, { useCache: false });
    try {
      expect(evalRes.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(evalRes.parts).toHaveLength(3);
      for (const p of evalRes.parts) {
        expect(p.volumeMm3).toBeCloseTo(1728, 0);
      }
    } finally {
      freeRawParts(evalRes.rawParts);
    }
    scorecard.multiFileChecks++;
  });

  it('reports clean diagnostics for missing files, duplicate aliases, and reserved keyword aliases without throwing', () => {
    const files: Record<string, string> = {
      'bracket.forma': `part b = box(20mm, 20mm, 5mm)`,
      'collar.forma': `part c = cylinder(d: 14mm, h: 6mm)`,
      'main.forma': `
import "./brakcet.forma" as brk
import "./totally_missing.forma"
part root = box(10mm, 10mm, 10mm)
`,
    };

    const resolved = resolveProjectImports('main.forma', files);
    const errors = resolved.diagnostics.filter((d) => d.severity === 'error');
    expect(errors.length).toBe(2);
    expect(errors[0].message).toContain('Cannot find imported file "./brakcet.forma"');
    expect(errors[0].message).toContain('bracket.forma');
    expect(errors[1].message).toContain('Cannot find imported file "./totally_missing.forma"');

    // Missing entry file also produces clean diagnostic
    const missingEntry = resolveProjectImports('does_not_exist.forma', files);
    expect(missingEntry.diagnostics.filter((d) => d.severity === 'error').length).toBe(1);
    expect(missingEntry.diagnostics[0].message).toContain('was not found');

    // Duplicate alias & reserved keyword alias diagnostics
    const badAliases = resolveProjectImports('bad.forma', {
      'bracket.forma': files['bracket.forma'],
      'collar.forma': files['collar.forma'],
      'bad.forma': `
import "./bracket.forma" as dup
import "./collar.forma" as dup
import "./bracket.forma" as part
part root = box(10mm, 10mm, 10mm)
`,
    });
    const aliasErrs = badAliases.diagnostics.filter((d) => d.severity === 'error');
    expect(aliasErrs.some((d) => d.message.includes('Duplicate import alias'))).toBe(true);
    expect(aliasErrs.some((d) => d.message.includes('reserved Forma keyword'))).toBe(true);
    scorecard.multiFileChecks++;
  });

  it('detects 2-node (A -> B -> A), 3-node (A -> B -> C -> A), and self-import cycles cleanly without infinite recursion', () => {
    // 1. Direct 2-cycle A -> B -> A
    const twoCycle = resolveProjectImports('a.forma', {
      'a.forma': `import "./b.forma" as b\npart pa = box(10mm, 10mm, 10mm)`,
      'b.forma': `import "./a.forma" as a\npart pb = box(10mm, 10mm, 10mm)`,
    });
    const twoErrors = twoCycle.diagnostics.filter((d) => d.severity === 'error');
    expect(twoErrors.some((d) => d.message.includes('Circular import detected'))).toBe(true);
    expect(twoErrors.some((d) => d.message.includes('a.forma -> b.forma -> a.forma'))).toBe(true);

    // 2. Indirect 3-cycle A -> B -> C -> A
    const threeCycle = resolveProjectImports('a.forma', {
      'a.forma': `import "./b.forma"\npart pa = box(10mm, 10mm, 10mm)`,
      'b.forma': `import "./c.forma"\npart pb = box(10mm, 10mm, 10mm)`,
      'c.forma': `import "./a.forma"\npart pc = box(10mm, 10mm, 10mm)`,
    });
    const threeErrors = threeCycle.diagnostics.filter((d) => d.severity === 'error');
    expect(threeErrors.some((d) => d.message.includes('Circular import detected'))).toBe(true);
    expect(threeErrors.some((d) => d.message.includes('a.forma -> b.forma -> c.forma -> a.forma'))).toBe(true);

    // 3. Self-import A -> A
    const selfCycle = resolveProjectImports('a.forma', {
      'a.forma': `import "./a.forma"\npart pa = box(10mm, 10mm, 10mm)`,
    });
    const selfErrors = selfCycle.diagnostics.filter((d) => d.severity === 'error');
    expect(selfErrors.some((d) => d.message.includes('Circular import detected'))).toBe(true);
    expect(selfErrors.some((d) => d.message.includes('a.forma -> a.forma'))).toBe(true);

    // 4. Commented-out imports must be ignored (no false cycle / missing file)
    const commented = resolveProjectImports('a.forma', {
      'a.forma': `
// import "./ghost.forma"
/* import "./a.forma" */
part ok = box(10mm, 10mm, 10mm)
`,
    });
    expect(commented.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    scorecard.multiFileChecks++;
  });
});

// ============================================================================
// Suite 7 — Stdio MCP Server Protocol Torture
// ============================================================================

describe('Suite 7 — Stdio MCP Server Protocol Torture', () => {
  it('validates MCP handshake, notifications, unknown method (-32601), malformed JSON-RPC args, and unknown tool name', async () => {
    // 1. Handshake: initialize
    const initRes = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: MCP_PROTOCOL_VERSION, clientInfo: { name: 'audit', version: '1.0' } },
    });
    expect(initRes).not.toBeNull();
    expect(initRes!.error).toBeUndefined();
    expect(initRes!.id).toBe(1);
    const initPayload = initRes!.result as {
      protocolVersion: string;
      serverInfo: { name: string; version: string };
      capabilities: { tools: Record<string, unknown> };
    };
    expect(initPayload.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    expect(initPayload.serverInfo).toEqual(MCP_SERVER_INFO);
    expect(initPayload.capabilities.tools).toBeDefined();

    // 2. Notification must return null (no JSON-RPC reply)
    const notifRes = await handleMcpMessage({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(notifRes).toBeNull();

    // 3. Ping & tools/list
    const pingRes = await handleMcpMessage({ jsonrpc: '2.0', id: 'ping-1', method: 'ping' });
    expect(pingRes).toEqual({ jsonrpc: '2.0', id: 'ping-1', result: {} });

    const listRes = await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const listPayload = listRes!.result as { tools: typeof MCP_TOOLS };
    expect(listPayload.tools.map((t) => t.name)).toEqual([
      'forma_language_spec',
      'forma_compile_and_analyze',
      'forma_export',
      'forma_list_presets',
    ]);

    // 4. Unknown method -> exact JSON-RPC -32601
    const unknownMethod = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'resources/nonexistent_method',
    });
    expect(unknownMethod).toEqual({
      jsonrpc: '2.0',
      id: 3,
      error: {
        code: -32601,
        message: 'Method not found: resources/nonexistent_method',
      },
    });

    // 5. Malformed JSON-RPC envelope -> -32600
    const badEnvelope = await handleMcpMessage({
      jsonrpc: '1.0' as '2.0',
      id: 4,
      method: 'ping',
    });
    expect(badEnvelope!.error?.code).toBe(-32600);

    // 6. Malformed tools/call params (missing name & array arguments) -> -32602
    const missingName = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {},
    });
    expect(missingName!.error?.code).toBe(-32602);

    const arrayArgs = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'forma_list_presets', arguments: ['bad'] as unknown as Record<string, unknown> },
    });
    expect(arrayArgs!.error?.code).toBe(-32602);

    // 7. Unknown tool name -> -32602
    const unknownTool = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'forma_warp_drive', arguments: {} },
    });
    expect(unknownTool!.error?.code).toBe(-32602);
    expect(unknownTool!.error?.message).toContain('Unknown tool: forma_warp_drive');

    // 8. Tool-level malformed arguments return clean isError: true payloads
    const missingSource = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'forma_compile_and_analyze', arguments: {} },
    });
    const missingSourceResult = missingSource!.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(missingSourceResult.isError).toBe(true);
    expect(JSON.parse(missingSourceResult.content[0].text).ok).toBe(false);

    const badMaterial = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'forma_compile_and_analyze',
        arguments: { source: 'part b = box(10mm, 10mm, 10mm)', material: 'vibranium' },
      },
    });
    const badMatResult = badMaterial!.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(badMatResult.isError).toBe(true);
    expect(badMatResult.content[0].text).toContain('Invalid material');

    const badStepFiles = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'forma_compile_and_analyze',
        arguments: { source: 'part b = box(10mm, 10mm, 10mm)', stepFiles: ['invalid'] },
      },
    });
    const badStepResult = badStepFiles!.result as { isError?: boolean };
    expect(badStepResult.isError).toBe(true);

    const badExportFmt = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'forma_export',
        arguments: { source: 'part b = box(10mm, 10mm, 10mm)', format: 'iges', outputPath: '/tmp/out.iges' },
      },
    });
    expect((badExportFmt!.result as { isError?: boolean }).isError).toBe(true);

    scorecard.mcpChecks += 8;
  });

  it('executes forma_compile_and_analyze on pbr-optical-housing verifying assertions + parts.length === 4', async () => {
    const pbrPreset = CAD_PRESETS.find((p) => p.id === 'pbr-optical-housing')!;
    expect(pbrPreset).toBeDefined();

    const res = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 100,
      method: 'tools/call',
      params: {
        name: 'forma_compile_and_analyze',
        arguments: {
          source: pbrPreset.code,
          material: 'al6061',
        },
      },
    });

    expect(res).not.toBeNull();
    expect(res!.error).toBeUndefined();

    const toolResult = res!.result as { isError?: boolean; content: Array<{ type: string; text: string }> };
    expect(toolResult.isError).toBeFalsy();
    expect(toolResult.content).toHaveLength(1);
    expect(toolResult.content[0].type).toBe('text');

    const report = JSON.parse(toolResult.content[0].text);
    expect(report.ok).toBe(true);
    expect(report.errorCount).toBe(0);
    expect(report.parts).toHaveLength(4);
    expect(report.parts.map((p: { name: string }) => p.name)).toEqual([
      'housing_base',
      'brass_bushing',
      'retention_ring',
      'optical_window',
    ]);
    expect(report.parts.map((p: { material?: string }) => p.material)).toEqual([
      'al6061',
      'brass',
      'steel304',
      'acrylic',
    ]);

    // Verify all 3 declarative hardware @assert checks passed!
    expect(report.assertions).toBeDefined();
    expect(report.assertions.total).toBe(3);
    expect(report.assertions.passed).toBe(3);
    expect(report.assertions.failed).toBe(0);
    expect(report.assertions.allPassed).toBe(true);
    expect(report.clearance.collisionCount).toBe(0);
    expect(report.dfm.score).toBeGreaterThan(0);

    scorecard.mcpChecks += 1;
  }, 30_000);

  it('runs sequential multi-tool calls (list -> spec -> analyze -> error -> STEP isolation -> disk export) with zero state leaks', async () => {
    // Call 1: forma_list_presets
    const presetsRes = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 201,
      method: 'tools/call',
      params: { name: 'forma_list_presets', arguments: { includeCode: false } },
    });
    const presetsPayload = JSON.parse(
      (presetsRes!.result as { content: Array<{ text: string }> }).content[0].text
    );
    expect(presetsPayload.count).toBe(13);
    expect(presetsPayload.presets[0].code).toBeUndefined();

    // Call 2: forma_language_spec
    const specRes = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 202,
      method: 'tools/call',
      params: { name: 'forma_language_spec', arguments: {} },
    });
    const specText = (specRes!.result as { content: Array<{ text: string }> }).content[0].text;
    expect(specText.length).toBeGreaterThan(500);

    // Call 3: Compile motor-mount with pla
    const motorPreset = CAD_PRESETS.find((p) => p.id === 'motor-mount')!;
    const motorRes = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 203,
      method: 'tools/call',
      params: {
        name: 'forma_compile_and_analyze',
        arguments: { source: motorPreset.code, material: 'pla' },
      },
    });
    const motorReport = JSON.parse(
      (motorRes!.result as { content: Array<{ text: string }> }).content[0].text
    );
    expect(motorReport.ok).toBe(true);
    expect(motorReport.parts).toHaveLength(1);
    expect(motorReport.assertions.allPassed).toBe(true);

    // Call 4: Deliberate syntax/runtime failure must not poison subsequent calls
    const brokenRes = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 204,
      method: 'tools/call',
      params: {
        name: 'forma_compile_and_analyze',
        arguments: { source: 'part oops = unknown_builtin_xyz(10mm)' },
      },
    });
    const brokenReport = JSON.parse(
      (brokenRes!.result as { content: Array<{ text: string }> }).content[0].text
    );
    expect(brokenReport.ok).toBe(false);
    expect(brokenReport.errorCount).toBeGreaterThan(0);

    // Call 5 & 6: STEP asset isolation — pass stepFiles on call 5, omit on call 6 -> must NOT leak!
    const motorEntry = compiledPresets.get('motor-mount')!;
    const stepBytes = await exportPartsToBytes(motorEntry.result.rawParts, 'step');
    const stepText = TEXT_DECODER.decode(stepBytes.data);

    const withStepRes = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 205,
      method: 'tools/call',
      params: {
        name: 'forma_compile_and_analyze',
        arguments: {
          source: 'part imp = import_step("ephemeral_secret.step")',
          stepFiles: { 'ephemeral_secret.step': stepText },
        },
      },
    });
    const withStepReport = JSON.parse(
      (withStepRes!.result as { content: Array<{ text: string }> }).content[0].text
    );
    expect(withStepReport.ok).toBe(true);
    expect(withStepReport.parts).toHaveLength(1);

    const withoutStepRes = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 206,
      method: 'tools/call',
      params: {
        name: 'forma_compile_and_analyze',
        arguments: {
          source: 'part imp = import_step("ephemeral_secret.step")',
        },
      },
    });
    const withoutStepReport = JSON.parse(
      (withoutStepRes!.result as { content: Array<{ text: string }> }).content[0].text
    );
    expect(withoutStepReport.ok).toBe(false);
    expect(withoutStepReport.errorCount).toBeGreaterThan(0);

    // Call 7: forma_export writes real binary 3MF to temporary disk path & cleans up cleanly
    const [fs, path, os] = await Promise.all([getNodeFs(), getNodePath(), getNodeOs()]);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forma-mcp-audit-'));
    try {
      const outPath = path.join(tmpDir, 'audit_cube.3mf');
      const exportRes = await handleMcpMessage({
        jsonrpc: '2.0',
        id: 207,
        method: 'tools/call',
        params: {
          name: 'forma_export',
          arguments: {
            source: 'part cube = box(20mm, 20mm, 20mm) |> color("#10b981")',
            format: '3mf',
            outputPath: outPath,
          },
        },
      });
      const exportTool = exportRes!.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(exportTool.isError).toBeFalsy();
      const exportJson = JSON.parse(exportTool.content[0].text);
      expect(exportJson.ok).toBe(true);
      expect(exportJson.format).toBe('3mf');
      expect(exportJson.partCount).toBe(1);
      expect(fs.existsSync(outPath)).toBe(true);

      const diskBytes = fs.readFileSync(outPath);
      expect(diskBytes.byteLength).toBe(exportJson.bytes);
      const zipEntries = parseAndAuditZipArchive(diskBytes);
      expect(zipEntries.has('3D/3dmodel.model')).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Call 8: Confirm pbr-optical-housing still compiles cleanly after all prior calls
    const pbrPreset = CAD_PRESETS.find((p) => p.id === 'pbr-optical-housing')!;
    const finalRes = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 208,
      method: 'tools/call',
      params: {
        name: 'forma_compile_and_analyze',
        arguments: { source: pbrPreset.code },
      },
    });
    const finalReport = JSON.parse(
      (finalRes!.result as { content: Array<{ text: string }> }).content[0].text
    );
    expect(finalReport.ok).toBe(true);
    expect(finalReport.parts).toHaveLength(4);
    expect(finalReport.assertions.allPassed).toBe(true);

    scorecard.mcpChecks += 8;
  }, 45_000);
});
