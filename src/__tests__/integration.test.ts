import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { setOC } from 'replicad';
import type { OpenCascadeInstance } from 'replicad-opencascadejs';
import opencascade from 'replicad-opencascadejs/src/replicad_single.js';
import {
  runCompileVerifyRepairLoop,
  summarizeParts,
  type VerifyCodeResult,
} from '../ai/promptBuilder';
import { analyzeDfm } from '../analysis/dfm';
import { parseForma } from '../dsl/parser';
import {
  appendPipeOperation,
  applyTranslateDelta,
  createBlankTemplate,
  extractParams,
  insertSketchResult,
  rewriteParamValue,
} from '../dsl/rewriter';
import { CAD_PRESETS } from '../examples/presets';
import { exportPartsToDXF, exportPartsToSVG } from '../export/export2d';
import { crc32, exportPartsTo3MF } from '../export/export3mf';
import {
  clearBuildCache,
  evaluateProgram,
  exportPartsToBytes,
  type EvaluateResult,
} from '../kernel/evaluator';
import { generateSketchCode } from '../sketch/sketchCodegen';
import {
  XY_GROUND_PLANE,
  createPlaneFromFace,
  type SketchSession,
} from '../types/sketch';

type OCInitFn = (options?: {
  wasmBinary?: ArrayBuffer | Uint8Array;
  locateFile?: (p: string) => string;
}) => Promise<OpenCascadeInstance>;

const TEXT_DECODER = new TextDecoder();

function cleanupRawParts(rawParts: { shape: { delete: () => void } }[]): void {
  for (const rp of rawParts) {
    try {
      rp.shape.delete();
    } catch {
      // ignore already-deleted WASM handles
    }
  }
}

function getErrorDiagnostics(res: EvaluateResult) {
  return res.diagnostics.filter((d) => d.severity === 'error');
}

function assertValidTessellatedPart(part: EvaluateResult['parts'][number], context: string): void {
  expect(part.volumeMm3, `${context}: positive volume`).toBeGreaterThan(0);
  expect(Number.isFinite(part.volumeMm3), `${context}: finite volume`).toBe(true);
  expect(part.surfaceAreaMm2, `${context}: positive surface area`).toBeGreaterThan(0);
  expect(part.positions.length, `${context}: non-empty vertices`).toBeGreaterThan(0);
  expect(part.normals.length, `${context}: normals match positions`).toBe(part.positions.length);
  expect(part.indices.length, `${context}: non-empty indices`).toBeGreaterThan(0);
  expect(part.indices.length % 3, `${context}: triangle multiple`).toBe(0);

  const triCount = part.indices.length / 3;
  expect(part.triangleFaceIds.length, `${context}: triangleFaceIds length`).toBe(triCount);
  expect(part.faces.length, `${context}: non-empty faces`).toBeGreaterThan(0);
  expect(part.edges.length, `${context}: non-empty edges`).toBeGreaterThan(0);

  expect(part.bbox.size[0], `${context}: positive bbox X`).toBeGreaterThan(0);
  expect(part.bbox.size[1], `${context}: positive bbox Y`).toBeGreaterThan(0);
  expect(part.bbox.size[2], `${context}: positive bbox Z`).toBeGreaterThan(0);
}

interface ParsedZipEntry {
  name: string;
  data: Uint8Array;
  text: string;
  crc: number;
}

function parseAndValidateStoredZip(bytes: Uint8Array): Map<string, ParsedZipEntry> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Verify PK\x03\x04 local header magic at offset 0
  expect(bytes.byteLength).toBeGreaterThanOrEqual(52);
  expect(bytes[0]).toBe(0x50); // 'P'
  expect(bytes[1]).toBe(0x4b); // 'K'
  expect(bytes[2]).toBe(0x03);
  expect(bytes[3]).toBe(0x04);
  expect(view.getUint32(0, true)).toBe(0x04034b50);

  // Verify EOCD record PK\x05\x06 at end of archive
  const eocdOffset = bytes.byteLength - 22;
  expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirSize = view.getUint32(eocdOffset + 12, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);
  expect(centralDirOffset + centralDirSize).toBe(eocdOffset);

  const entries = new Map<string, ParsedZipEntry>();
  let cdPos = centralDirOffset;

  for (let i = 0; i < totalEntries; i++) {
    expect(view.getUint32(cdPos, true)).toBe(0x02014b50); // PK\x01\x02
    const cdCrc = view.getUint32(cdPos + 16, true);
    const cdSize = view.getUint32(cdPos + 20, true);
    const cdNameLen = view.getUint16(cdPos + 28, true);
    const cdExtraLen = view.getUint16(cdPos + 30, true);
    const cdCommentLen = view.getUint16(cdPos + 32, true);
    const localOffset = view.getUint32(cdPos + 42, true);
    const name = TEXT_DECODER.decode(bytes.subarray(cdPos + 46, cdPos + 46 + cdNameLen));

    expect(view.getUint32(localOffset, true)).toBe(0x04034b50); // PK\x03\x04
    const lfCrc = view.getUint32(localOffset + 14, true);
    const lfNameLen = view.getUint16(localOffset + 26, true);
    const lfExtraLen = view.getUint16(localOffset + 28, true);
    expect(lfCrc).toBe(cdCrc);

    const dataStart = localOffset + 30 + lfNameLen + lfExtraLen;
    const data = bytes.subarray(dataStart, dataStart + cdSize);
    expect(crc32(data)).toBe(cdCrc);

    entries.set(name, {
      name,
      data,
      text: TEXT_DECODER.decode(data),
      crc: cdCrc,
    });

    cdPos += 46 + cdNameLen + cdExtraLen + cdCommentLen;
  }

  expect(cdPos).toBe(eocdOffset);
  return entries;
}

beforeAll(async () => {
  const fsSpecifier = 'node:fs';
  const fsMod = (await import(/* @vite-ignore */ fsSpecifier)) as {
    readFileSync: (url: URL) => Uint8Array;
  };
  const wasmUrl = new URL(
    '../../node_modules/replicad-opencascadejs/src/replicad_single.wasm',
    import.meta.url
  );
  const wasmBytes = fsMod.readFileSync(wasmUrl);
  const initOC = opencascade as unknown as OCInitFn;
  const OC = await initOC({
    wasmBinary: wasmBytes,
  });
  setOC(OC);
  clearBuildCache();
}, 60_000);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Forma End-to-End Integration & Parametric Stress Suite', () => {
  // =========================================================================
  // 1. Full Blank-Canvas Custom Mechanical Design Workflow
  // =========================================================================
  describe('1. Full Blank-Canvas Custom Mechanical Design Workflow', () => {
    it('completes sketch -> pocket -> resilient fillet -> counterbore hole -> gizmo translate -> DFM -> 5 exports -> STEP round-trip', async () => {
      // Step 1a: Start from blank canvas template
      let code = createBlankTemplate();
      const blankBuild = evaluateProgram(code, { useCache: false });
      try {
        expect(getErrorDiagnostics(blankBuild)).toEqual([]);
        expect(blankBuild.parts).toHaveLength(0);
      } finally {
        cleanupRawParts(blankBuild.rawParts);
      }

      // Step 1b: Interactive 2D Sketch on XY plane:
      // Custom closed L-bracket polyline ([0..60]x[0..24] U [0..24]x[24..50], area = 2064 mm²)
      // + circular boss at (60, 12) radius 10mm (protruding semicircle adds 50*pi mm²)
      // Extruded h = 12mm => analytical volume = (2064 + 50*pi) * 12 ≈ 26652.96 mm³
      const baseSketch: SketchSession = {
        active: true,
        plane: XY_GROUND_PLANE,
        tool: 'line',
        gridSnapMm: 1,
        shapes: [
          {
            id: 'l_bracket',
            kind: 'polyline',
            points: [
              [0, 0],
              [60, 0],
              [60, 24],
              [24, 24],
              [24, 50],
              [0, 50],
            ],
            closed: true,
          },
          {
            id: 'end_boss',
            kind: 'circle',
            cx: 60,
            cy: 12,
            r: 10,
          },
        ],
      };

      const baseGen = generateSketchCode(baseSketch, 'new-part', 12);
      expect(baseGen.isCut).toBe(false);
      expect(baseGen.expression).toContain('polyline(');
      expect(baseGen.expression).toContain('circle(');
      expect(baseGen.expression).toContain('extrude(h: 12mm)');

      const insertedBase = insertSketchResult(
        code,
        baseGen.expression,
        'new-part',
        baseGen.partBaseName
      );
      code = insertedBase.code;
      const partName = baseGen.partBaseName; // 'sketch_part'
      expect(code).toContain(`part ${partName} =`);

      const step1 = evaluateProgram(code, { useCache: false });
      let step1Vol = 0;
      let topFaceCentroid: [number, number, number] = [0, 0, 12];
      let topFaceNormal: [number, number, number] = [0, 0, 1];
      let topFaceIndex = 0;
      try {
        expect(getErrorDiagnostics(step1)).toEqual([]);
        expect(step1.parts).toHaveLength(1);
        const p1 = step1.parts[0];
        assertValidTessellatedPart(p1, 'step1 base sketch');
        expect(p1.name).toBe(partName);

        const expectedBaseVol = (2064 + 0.5 * Math.PI * 10 * 10) * 12;
        expect(p1.volumeMm3).toBeCloseTo(expectedBaseVol, 0);
        expect(p1.bbox.min[0]).toBeCloseTo(0, 1);
        expect(p1.bbox.max[0]).toBeCloseTo(70, 1);
        expect(p1.bbox.min[1]).toBeCloseTo(0, 1);
        expect(p1.bbox.max[1]).toBeCloseTo(50, 1);
        expect(p1.bbox.min[2]).toBeCloseTo(0, 1);
        expect(p1.bbox.max[2]).toBeCloseTo(12, 1);

        const topFace = p1.faces.find((f) => f.semantic === 'top');
        expect(topFace).toBeDefined();
        step1Vol = p1.volumeMm3;
        topFaceCentroid = [...topFace!.centroid];
        topFaceNormal = [...topFace!.normal];
        topFaceIndex = topFace!.index;
      } finally {
        cleanupRawParts(step1.rawParts);
      }

      // Step 2: Sketch a 16mm x 10mm x 4mm deep rectangular pocket on the compiled top face
      // using createPlaneFromFace(centroid, normal)
      const topPlane = createPlaneFromFace(
        topFaceCentroid,
        topFaceNormal,
        `${partName} · top`,
        partName,
        `@face(${topFaceIndex})`
      );
      expect(topPlane.normal[2]).toBeCloseTo(1, 4);
      expect(topPlane.uAxis[0]).toBeCloseTo(1, 4);

      // Position pocket center at world (38, 12, 12) -> strictly inside horizontal arm [24..60]x[0..24]
      const pocketWorldTarget: [number, number, number] = [38, 12, topFaceCentroid[2]];
      const relX = pocketWorldTarget[0] - topPlane.origin[0];
      const relY = pocketWorldTarget[1] - topPlane.origin[1];
      const relZ = pocketWorldTarget[2] - topPlane.origin[2];
      const pocketU =
        relX * topPlane.uAxis[0] + relY * topPlane.uAxis[1] + relZ * topPlane.uAxis[2];
      const pocketV =
        relX * topPlane.vAxis[0] + relY * topPlane.vAxis[1] + relZ * topPlane.vAxis[2];

      const pocketSketch: SketchSession = {
        active: true,
        plane: topPlane,
        tool: 'rect',
        gridSnapMm: 0.5,
        shapes: [
          {
            id: 'top_pocket',
            kind: 'rect',
            cx: pocketU,
            cy: pocketV,
            w: 16,
            h: 10,
          },
        ],
      };

      const pocketGen = generateSketchCode(pocketSketch, 'cut', 4);
      expect(pocketGen.isCut).toBe(true);
      expect(pocketGen.targetPartName).toBe(partName);
      expect(pocketGen.expression).toContain('extrude(h: -4mm');

      code = insertSketchResult(
        code,
        pocketGen.expression,
        'cut',
        pocketGen.partBaseName,
        pocketGen.targetPartName
      ).code;
      expect(code).toContain('|> cut(');

      const step2 = evaluateProgram(code, { useCache: false });
      let step2Vol = 0;
      let clickedEdgeMidpoint: [number, number, number] = [0, 0, 6];
      try {
        expect(getErrorDiagnostics(step2)).toEqual([]);
        expect(step2.parts).toHaveLength(1);
        const p2 = step2.parts[0];
        assertValidTessellatedPart(p2, 'step2 pocket cut');

        const expectedPocketVol = 16 * 10 * 4; // 640 mm³
        expect(p2.volumeMm3).toBeLessThan(step1Vol);
        expect(step1Vol - p2.volumeMm3).toBeCloseTo(expectedPocketVol, 0);
        step2Vol = p2.volumeMm3;

        // Locate the vertical outer corner edge at (x=0, y=0, z=0..12) to simulate clicking it
        const cornerEdge = p2.edges.find(
          (e) =>
            Math.abs(e.midpoint[0]) < 0.25 &&
            Math.abs(e.midpoint[1]) < 0.25 &&
            Math.abs(e.midpoint[2] - 6) < 0.5
        );
        expect(cornerEdge).toBeDefined();
        clickedEdgeMidpoint = [...cornerEdge!.midpoint];
      } finally {
        cleanupRawParts(step2.rawParts);
      }

      // Step 3: Simulate clicking the corner edge -> resilient fillet(edges: edge(near: [...]), r: 1.5mm)
      const [emx, emy, emz] = clickedEdgeMidpoint.map((v) => Math.round(v * 100) / 100);
      code = appendPipeOperation(
        code,
        `fillet(edges: edge(near: [${emx}mm, ${emy}mm, ${emz}mm]), r: 1.5mm)`,
        partName
      ).code;

      const step3 = evaluateProgram(code, { useCache: false });
      let step3Vol = 0;
      try {
        expect(step3.diagnostics).toEqual([]);
        expect(step3.parts).toHaveLength(1);
        const p3 = step3.parts[0];
        assertValidTessellatedPart(p3, 'step3 resilient fillet');

        const expectedFilletRemoved = (1 - Math.PI / 4) * 1.5 * 1.5 * 12;
        expect(p3.volumeMm3).toBeLessThan(step2Vol);
        expect(step2Vol - p3.volumeMm3).toBeCloseTo(expectedFilletRemoved, 0);
        step3Vol = p3.volumeMm3;

        // Verify top face still exists to click for mounting hole
        expect(p3.faces.some((f) => f.semantic === 'top')).toBe(true);
      } finally {
        cleanupRawParts(step3.rawParts);
      }

      // Step 4: Simulate clicking the top face -> counterbored M4 mounting hole at [12, 38, 12]
      code = appendPipeOperation(
        code,
        'hole(d: 4mm, at: [12mm, 38mm, 12mm], face: top, through: true, counterbore_d: 7.5mm, counterbore_depth: 2.5mm)',
        partName
      ).code;

      const step4 = evaluateProgram(code, { useCache: false });
      let step4Vol = 0;
      let bboxBeforeMove: {
        min: [number, number, number];
        max: [number, number, number];
        size: [number, number, number];
      } = { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0] };
      try {
        expect(getErrorDiagnostics(step4)).toEqual([]);
        expect(step4.parts).toHaveLength(1);
        const p4 = step4.parts[0];
        assertValidTessellatedPart(p4, 'step4 counterbored hole');

        // Volume removed: counterbore (r=3.75, depth=2.5) + through bore (r=2.0, depth=9.5)
        const expectedHoleVol =
          Math.PI * 3.75 * 3.75 * 2.5 + Math.PI * 2 * 2 * (12 - 2.5);
        expect(p4.volumeMm3).toBeLessThan(step3Vol);
        expect(step3Vol - p4.volumeMm3).toBeCloseTo(expectedHoleVol, 0);
        step4Vol = p4.volumeMm3;
        bboxBeforeMove = {
          min: [...p4.bbox.min],
          max: [...p4.bbox.max],
          size: [...p4.bbox.size],
        };
      } finally {
        cleanupRawParts(step4.rawParts);
      }

      // Step 5: Simulate dragging the 3D Move Gizmo twice: (10, 0, 5) then (5, -3, 0)
      code = applyTranslateDelta(code, partName, 10, 0, 5).code;
      code = applyTranslateDelta(code, partName, 5, -3, 0).code;

      // Must accumulate cleanly into a SINGLE translate(x: 15mm, y: -3mm, z: 5mm)
      const translateMatches = code.match(/translate\([^)]*\)/g) ?? [];
      expect(translateMatches).toHaveLength(1);
      expect(translateMatches[0]).toBe('translate(x: 15mm, y: -3mm, z: 5mm)');

      const step5 = evaluateProgram(code, { useCache: false });
      let exportedStepText = '';
      let finalVolume = 0;
      try {
        expect(getErrorDiagnostics(step5)).toEqual([]);
        expect(step5.parts).toHaveLength(1);
        const p5 = step5.parts[0];
        assertValidTessellatedPart(p5, 'step5 translated part');

        // Exact bbox shift by (+15, -3, +5) with volume preserved
        expect(p5.volumeMm3).toBeCloseTo(step4Vol, 0);
        expect(p5.bbox.min[0]).toBeCloseTo(bboxBeforeMove.min[0] + 15, 1);
        expect(p5.bbox.min[1]).toBeCloseTo(bboxBeforeMove.min[1] - 3, 1);
        expect(p5.bbox.min[2]).toBeCloseTo(bboxBeforeMove.min[2] + 5, 1);
        expect(p5.bbox.max[0]).toBeCloseTo(bboxBeforeMove.max[0] + 15, 1);
        expect(p5.bbox.max[1]).toBeCloseTo(bboxBeforeMove.max[1] - 3, 1);
        expect(p5.bbox.max[2]).toBeCloseTo(bboxBeforeMove.max[2] + 5, 1);
        expect(p5.bbox.size[0]).toBeCloseTo(bboxBeforeMove.size[0], 1);
        expect(p5.bbox.size[1]).toBeCloseTo(bboxBeforeMove.size[1], 1);
        expect(p5.bbox.size[2]).toBeCloseTo(bboxBeforeMove.size[2], 1);
        finalVolume = p5.volumeMm3;

        // Step 6: Run DFM engineering analysis in 6061-T6 Aluminum
        const dfm = analyzeDfm(step5.parts, 'al6061');
        expect(dfm.material.id).toBe('al6061');
        expect(dfm.partCount).toBe(1);
        expect(dfm.totalMassGrams).toBeGreaterThan(0);
        expect(dfm.totalMassGrams).toBeCloseTo((dfm.totalVolumeMm3 / 1000) * 2.7, 1);
        expect(dfm.estimatedCostUsd).toBeGreaterThan(0);
        expect(dfm.fitsBuildPlate).toBe(true);
        expect(dfm.score).toBeGreaterThanOrEqual(0);
        expect(dfm.score).toBeLessThanOrEqual(100);
        expect(dfm.score).toBeGreaterThan(50);

        const [cx, cy, cz] = dfm.centerOfMass;
        expect(Number.isFinite(cx)).toBe(true);
        expect(Number.isFinite(cy)).toBe(true);
        expect(Number.isFinite(cz)).toBe(true);
        expect(cx).toBeGreaterThanOrEqual(p5.bbox.min[0] - 0.1);
        expect(cx).toBeLessThanOrEqual(p5.bbox.max[0] + 0.1);
        expect(cy).toBeGreaterThanOrEqual(p5.bbox.min[1] - 0.1);
        expect(cy).toBeLessThanOrEqual(p5.bbox.max[1] + 0.1);
        expect(cz).toBeGreaterThanOrEqual(p5.bbox.min[2] - 0.1);
        expect(cz).toBeLessThanOrEqual(p5.bbox.max[2] + 0.1);

        // Step 7: Export final custom part to ALL 5 fabrication formats
        // 7a. STEP (ISO-10303-21)
        const stepExport = await exportPartsToBytes(step5.rawParts, 'step');
        expect(stepExport.filename).toBe(`${partName}.step`);
        expect(stepExport.data.byteLength).toBeGreaterThan(500);
        exportedStepText = TEXT_DECODER.decode(stepExport.data);
        expect(exportedStepText).toContain('ISO-10303-21');
        expect(exportedStepText).toContain('END-ISO-10303-21');

        // 7b. Binary STL (> 84 bytes, exact triangle payload size)
        const stlExport = await exportPartsToBytes(step5.rawParts, 'stl');
        expect(stlExport.filename).toBe(`${partName}.stl`);
        expect(stlExport.data.byteLength).toBeGreaterThan(84);
        const stlView = new DataView(
          stlExport.data.buffer,
          stlExport.data.byteOffset,
          stlExport.data.byteLength
        );
        const stlTriCount = stlView.getUint32(80, true);
        expect(stlTriCount).toBeGreaterThan(20);
        expect(stlExport.data.byteLength).toBe(84 + stlTriCount * 50);

        // 7c. 3MF (valid PK\x03\x04 ZIP + millimeter XML)
        const threeMfExport = exportPartsTo3MF(step5.parts, 'custom_bracket');
        expect(threeMfExport.filename).toBe('custom_bracket.3mf');
        const zipEntries = parseAndValidateStoredZip(threeMfExport.data);
        expect(zipEntries.has('[Content_Types].xml')).toBe(true);
        expect(zipEntries.has('_rels/.rels')).toBe(true);
        const modelXml = zipEntries.get('3D/3dmodel.model')?.text ?? '';
        expect(modelXml).toContain('unit="millimeter"');
        expect(modelXml).toContain(`<object id="2" name="${partName}"`);
        expect(modelXml).toContain('<vertices>');
        expect(modelXml).toContain('<triangles>');

        // 7d. 2D SVG (<svg with mm dimensions and projected edge lines)
        const svgExport = exportPartsToSVG(step5.parts, 'top', 'custom_bracket');
        expect(svgExport.filename).toBe('custom_bracket-top.svg');
        const svgText = TEXT_DECODER.decode(svgExport.data);
        expect(svgText).toContain('<svg');
        expect(svgText).toMatch(/width="[\d.]+mm"/);
        expect(svgText).toMatch(/height="[\d.]+mm"/);
        expect(svgText).toContain('<line ');
        expect(svgText).toContain('</svg>');

        // 7e. 2D DXF ($INSUNITS + LINE + EOF)
        const dxfExport = exportPartsToDXF(step5.parts, 'top', 'custom_bracket');
        expect(dxfExport.filename).toBe('custom_bracket-top.dxf');
        const dxfText = TEXT_DECODER.decode(dxfExport.data);
        expect(dxfText).toContain('$INSUNITS');
        expect(dxfText).toContain('\nLINE\n');
        expect(dxfText.trimEnd().endsWith('EOF')).toBe(true);
      } finally {
        cleanupRawParts(step5.rawParts);
      }

      // Step 8: Round-trip exported STEP into a brand-new .forma script via import_step("custom.step"),
      // verify bare volume matches, then cut a 6mm through-hole and verify exact volume reduction!
      const bareImport = evaluateProgram(`part imported = import_step("custom.step")`, {
        importedAssets: { 'custom.step': exportedStepText },
        useCache: false,
      });
      try {
        expect(getErrorDiagnostics(bareImport)).toEqual([]);
        expect(bareImport.parts).toHaveLength(1);
        assertValidTessellatedPart(bareImport.parts[0], 'STEP round-trip bare import');
        expect(bareImport.parts[0].volumeMm3).toBeCloseTo(finalVolume, 0);
      } finally {
        cleanupRawParts(bareImport.rawParts);
      }

      // Drill a 6mm through hole at translated solid interior point (12+15=27, 12-3=9, 12+5=17)
      const roundTripCut = evaluateProgram(
        `
        part re_machined = import_step("custom.step")
          |> hole(d: 6mm, at: [27mm, 9mm, 17mm], face: top, through: true)
        `,
        {
          importedAssets: { 'custom.step': exportedStepText },
          useCache: false,
        }
      );
      try {
        expect(getErrorDiagnostics(roundTripCut)).toEqual([]);
        expect(roundTripCut.parts).toHaveLength(1);
        assertValidTessellatedPart(roundTripCut.parts[0], 'STEP round-trip with through hole');

        const expectedThroughHoleVol = Math.PI * 3 * 3 * 12;
        expect(roundTripCut.parts[0].volumeMm3).toBeCloseTo(
          finalVolume - expectedThroughHoleVol,
          0
        );
      } finally {
        cleanupRawParts(roundTripCut.rawParts);
      }
    }, 60_000);

    it('supports sketching bosses (add) and multi-shape pockets (cut) on vertical faces via createPlaneFromFace', () => {
      let code = `part block = box(40mm, 30mm, 24mm)\n`;
      const baseVol = 40 * 30 * 24;

      const initial = evaluateProgram(code, { useCache: false });
      let frontCentroid: [number, number, number] = [0, -15, 12];
      let frontNormal: [number, number, number] = [0, -1, 0];
      try {
        expect(getErrorDiagnostics(initial)).toEqual([]);
        const frontFace = initial.parts[0].faces.find((f) => f.semantic === 'front');
        expect(frontFace).toBeDefined();
        frontCentroid = [...frontFace!.centroid];
        frontNormal = [...frontFace!.normal];
      } finally {
        cleanupRawParts(initial.rawParts);
      }

      // Sketch a circular boss (r=5mm, extruded +6mm outward) on the vertical front face (Y = -15)
      const frontPlane = createPlaneFromFace(
        frontCentroid,
        frontNormal,
        'block · front',
        'block',
        'front'
      );
      const bossSketch: SketchSession = {
        active: true,
        plane: frontPlane,
        tool: 'circle',
        gridSnapMm: 1,
        shapes: [{ id: 'front_boss', kind: 'circle', cx: -8, cy: 0, r: 5 }],
      };
      const bossGen = generateSketchCode(bossSketch, 'add', 6);
      code = insertSketchResult(
        code,
        bossGen.expression,
        'add',
        bossGen.partBaseName,
        bossGen.targetPartName
      ).code;

      const withBoss = evaluateProgram(code, { useCache: false });
      const bossVol = Math.PI * 5 * 5 * 6;
      try {
        expect(getErrorDiagnostics(withBoss)).toEqual([]);
        expect(withBoss.parts).toHaveLength(1);
        expect(withBoss.parts[0].volumeMm3).toBeCloseTo(baseVol + bossVol, 0);
        // Front face protruded from Y=-15 to Y=-21
        expect(withBoss.parts[0].bbox.min[1]).toBeCloseTo(-21, 1);
      } finally {
        cleanupRawParts(withBoss.rawParts);
      }

      // Sketch a 2-shape pocket (rect + circle) cut 5mm deep into the same front face
      const multiPocketSketch: SketchSession = {
        active: true,
        plane: frontPlane,
        tool: 'rect',
        gridSnapMm: 1,
        shapes: [
          { id: 'pocket_rect', kind: 'rect', cx: 8, cy: 4, w: 8, h: 6 },
          { id: 'pocket_circ', kind: 'circle', cx: 8, cy: -5, r: 3 },
        ],
      };
      const pocketGen = generateSketchCode(multiPocketSketch, 'cut', 5);
      code = insertSketchResult(
        code,
        pocketGen.expression,
        'cut',
        pocketGen.partBaseName,
        pocketGen.targetPartName
      ).code;

      const withPockets = evaluateProgram(code, { useCache: false });
      const pocketsVol = (8 * 6 + Math.PI * 3 * 3) * 5;
      try {
        expect(getErrorDiagnostics(withPockets)).toEqual([]);
        expect(withPockets.parts).toHaveLength(1);
        assertValidTessellatedPart(withPockets.parts[0], 'vertical face boss + multi-pocket');
        expect(withPockets.parts[0].volumeMm3).toBeCloseTo(
          baseVol + bossVol - pocketsVol,
          0
        );
      } finally {
        cleanupRawParts(withPockets.rawParts);
      }
    }, 30_000);

    it('analyzes DFM and exports multi-part assemblies cleanly across STEP, STL, 3MF, SVG, and DXF', async () => {
      const hexPreset = CAD_PRESETS.find((p) => p.id === 'hex-assembly')!;
      const res = evaluateProgram(hexPreset.code, { useCache: false });
      try {
        expect(getErrorDiagnostics(res)).toEqual([]);
        expect(res.parts).toHaveLength(2);
        expect(res.rawParts).toHaveLength(2);

        const dfm = analyzeDfm(res.parts, 'steel304');
        expect(dfm.partCount).toBe(2);
        expect(dfm.parts).toHaveLength(2);
        expect(dfm.totalMassGrams).toBeGreaterThan(0);
        expect(dfm.fitsBuildPlate).toBe(true);

        const stepBytes = await exportPartsToBytes(res.rawParts, 'step');
        expect(TEXT_DECODER.decode(stepBytes.data)).toContain('ISO-10303-21');

        const stlBytes = await exportPartsToBytes(res.rawParts, 'stl');
        expect(stlBytes.data.byteLength).toBeGreaterThan(84);

        const threeMf = exportPartsTo3MF(res.parts, 'hex_assembly');
        const zip = parseAndValidateStoredZip(threeMf.data);
        const xml = zip.get('3D/3dmodel.model')?.text ?? '';
        expect(xml).toContain('name="hex_bolt"');
        expect(xml).toContain('name="washer"');
        expect((xml.match(/<object /g) ?? []).length).toBe(2);
        expect((xml.match(/<item /g) ?? []).length).toBe(2);

        for (const view of ['top', 'front', 'right'] as const) {
          const svg = exportPartsToSVG(res.parts, view, 'hex_assembly');
          const svgText = TEXT_DECODER.decode(svg.data);
          expect(svgText).toContain('<svg');
          expect(svgText).toContain('data-name="hex_bolt"');
          expect(svgText).toContain('data-name="washer"');

          const dxf = exportPartsToDXF(res.parts, view, 'hex_assembly');
          const dxfText = TEXT_DECODER.decode(dxf.data);
          expect(dxfText).toContain('$INSUNITS');
          expect(dxfText).toContain('hex_bolt');
          expect(dxfText).toContain('washer');
          expect(dxfText.trimEnd().endsWith('EOF')).toBe(true);
        }
      } finally {
        cleanupRawParts(res.rawParts);
      }
    }, 30_000);
  });

  // =========================================================================
  // 2. Parametric Slider Stress / Fuzz Sweep Across ALL Showcase Presets
  // =========================================================================
  describe('2. Parametric Slider Stress / Fuzz Sweep Across ALL Showcase Presets', () => {
    for (const preset of CAD_PRESETS) {
      it(`sweeps first geometric param of preset "${preset.id}" (default, lower, upper) without errors`, () => {
        const { program, diagnostics: parseDiags } = parseForma(preset.code);
        expect(parseDiags.filter((d) => d.severity === 'error')).toEqual([]);

        const params = extractParams(program);
        expect(params.length).toBeGreaterThan(0);

        const targetParam = params[0];
        const span = targetParam.max - targetParam.min;
        expect(span).toBeGreaterThan(0);

        // Compute lower (~25%) and upper (~75%) sweep values, avoiding accidental equality with default
        const roundToStep = (v: number) =>
          Math.round((v - targetParam.min) / targetParam.step) * targetParam.step +
          targetParam.min;

        let lowVal = roundToStep(targetParam.min + 0.25 * span);
        if (Math.abs(lowVal - targetParam.value) < 1e-3) {
          lowVal = roundToStep(targetParam.min + 0.2 * span);
        }
        let highVal = roundToStep(targetParam.min + 0.75 * span);
        if (Math.abs(highVal - targetParam.value) < 1e-3) {
          highVal = roundToStep(targetParam.min + 0.8 * span);
        }

        expect(lowVal).toBeGreaterThanOrEqual(targetParam.min);
        expect(highVal).toBeLessThanOrEqual(targetParam.max);
        expect(highVal).toBeGreaterThan(lowVal);

        const evalTotalVolume = (src: string, label: string): number => {
          const res = evaluateProgram(src, { useCache: false });
          try {
            const errors = getErrorDiagnostics(res);
            expect(errors, `${label} errors: ${JSON.stringify(errors)}`).toEqual([]);
            expect(res.parts.length, `${label} part count`).toBeGreaterThan(0);
            let totalVol = 0;
            for (const part of res.parts) {
              assertValidTessellatedPart(part, `${label} (${part.name})`);
              totalVol += part.volumeMm3;
            }
            return totalVol;
          } finally {
            cleanupRawParts(res.rawParts);
          }
        };

        const defaultVol = evalTotalVolume(preset.code, `${preset.id} [default]`);

        const lowCode = rewriteParamValue(preset.code, targetParam.name, lowVal);
        expect(lowCode).not.toBe(preset.code);
        const lowVol = evalTotalVolume(
          lowCode,
          `${preset.id} [${targetParam.name}=${lowVal}]`
        );

        const highCode = rewriteParamValue(preset.code, targetParam.name, highVal);
        expect(highCode).not.toBe(preset.code);
        const highVol = evalTotalVolume(
          highCode,
          `${preset.id} [${targetParam.name}=${highVal}]`
        );

        // Verify geometry/volume actually changed across the parametric sweep
        expect(Math.abs(highVol - lowVol)).toBeGreaterThan(1);
        expect(
          Math.abs(lowVol - defaultVol) > 1 || Math.abs(highVol - defaultVol) > 1
        ).toBe(true);
      }, 30_000);
    }
  });

  // =========================================================================
  // 3. Real OpenCASCADE WASM + AI Compile-Verify-Repair Loop Integration
  // =========================================================================
  describe('3. Real OpenCASCADE WASM + AI Compile-Verify-Repair Loop', () => {
    function makeRealWasmVerifier() {
      const passHistory: Array<{ ok: boolean; diagnostics: string[]; volumeMm3: number }> = [];

      const verifyCode = async (candidateCode: string): Promise<VerifyCodeResult> => {
        const res = evaluateProgram(candidateCode, { useCache: false });
        try {
          const errors = getErrorDiagnostics(res);
          const diagStrings = errors.map((d) => `Line ${d.span.line}: ${d.message}`);
          const ok = errors.length === 0 && res.parts.length > 0;
          const volumeMm3 = res.parts.reduce((sum, p) => sum + p.volumeMm3, 0);
          passHistory.push({ ok, diagnostics: diagStrings, volumeMm3 });
          return {
            ok,
            diagnostics: diagStrings,
            partCount: res.parts.length,
          };
        } finally {
          cleanupRawParts(res.rawParts);
        }
      };

      return { verifyCode, passHistory };
    }

    it('recovers from a real OpenCASCADE B-Rep geometry error on Pass 1 and compiles cleanly on Pass 2', async () => {
      // Seed scene context from a real compiled starter block
      const seedCode = `param w = 30mm [20mm..60mm]\npart block = box(w, 24mm, 12mm)\n`;
      const seedEval = evaluateProgram(seedCode, { useCache: false });
      const seedSummary = summarizeParts(seedEval.parts);
      cleanupRawParts(seedEval.rawParts);

      const brokenPass1Code = `param w = 30mm [20mm..60mm]
part block = box(w, 24mm, 12mm)
  |> fillet(edges: all, r: 50mm)`;

      const fixedPass2Code = `param w = 30mm [20mm..60mm]
part block = box(w, 24mm, 12mm)
  |> fillet(edges: top, r: 2mm)`;

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            message: { content: `\`\`\`forma\n${brokenPass1Code}\n\`\`\`` },
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            message: { content: `\`\`\`forma\n${fixedPass2Code}\n\`\`\`` },
          }),
        });
      vi.stubGlobal('fetch', fetchMock);

      const { verifyCode, passHistory } = makeRealWasmVerifier();
      const phases: string[] = [];

      const loopResult = await runCompileVerifyRepairLoop({
        config: { provider: 'ollama', apiKey: '', model: 'qwen2.5-coder:7b' },
        promptInput: {
          userInstruction: 'Add a smooth fillet around the top edges of the block.',
          currentCode: seedCode,
          selection: null,
          partsSummary: seedSummary,
        },
        verifyCode,
        maxPasses: 3,
        onProgress: (ev) => phases.push(`${ev.pass}:${ev.phase}`),
      });

      expect(loopResult.ok).toBe(true);
      expect(loopResult.passesUsed).toBe(2);
      expect(loopResult.partCount).toBe(1);
      expect(loopResult.diagnostics).toEqual([]);
      expect(loopResult.code).toBe(fixedPass2Code);

      // Verify Pass 1 failed with REAL OpenCASCADE fillet diagnostic, and Pass 2 received it
      expect(passHistory).toHaveLength(2);
      expect(passHistory[0].ok).toBe(false);
      expect(passHistory[0].diagnostics.length).toBeGreaterThan(0);
      expect(passHistory[0].diagnostics[0].toLowerCase()).toContain('fillet');

      const secondCallInit = fetchMock.mock.calls[1][1] as RequestInit;
      const secondPayload = JSON.parse(String(secondCallInit.body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      const repairUserMsg = secondPayload.messages.find((m) => m.role === 'user')?.content ?? '';
      expect(repairUserMsg).toContain(passHistory[0].diagnostics[0]);

      // Verify Pass 2 compiled to a real B-Rep solid with positive volume (< unfilleted 30*24*12)
      expect(passHistory[1].ok).toBe(true);
      expect(passHistory[1].volumeMm3).toBeGreaterThan(0);
      expect(passHistory[1].volumeMm3).toBeLessThan(30 * 24 * 12);

      expect(phases).toEqual([
        '1:generating',
        '1:compiling',
        '1:failed',
        '2:repairing',
        '2:compiling',
        '2:verified',
      ]);
    }, 30_000);

    it('recovers from a real DSL syntax error on Pass 1 and compiles cleanly on Pass 2', async () => {
      const brokenSyntaxCode = `param d = 28mm [16mm..60mm]
part hub = cylinder(d: d, h: 14mm) |> 12345`;

      const repairedCode = `param d = 28mm [16mm..60mm]
part hub = cylinder(d: d, h: 14mm)
  |> hole(d: 10mm, face: top, through: true)`;

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            message: { content: `\`\`\`forma\n${brokenSyntaxCode}\n\`\`\`` },
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            message: { content: `\`\`\`forma\n${repairedCode}\n\`\`\`` },
          }),
        });
      vi.stubGlobal('fetch', fetchMock);

      const { verifyCode, passHistory } = makeRealWasmVerifier();

      const loopResult = await runCompileVerifyRepairLoop({
        config: { provider: 'ollama', apiKey: '', model: 'qwen2.5-coder:7b' },
        promptInput: {
          userInstruction: 'Create a cylindrical hub with a 10mm through bore.',
          currentCode: createBlankTemplate(),
          selection: null,
          partsSummary: [],
        },
        verifyCode,
        maxPasses: 3,
      });

      expect(loopResult.ok).toBe(true);
      expect(loopResult.passesUsed).toBe(2);
      expect(loopResult.partCount).toBe(1);
      expect(loopResult.diagnostics).toEqual([]);

      expect(passHistory).toHaveLength(2);
      expect(passHistory[0].ok).toBe(false);
      expect(passHistory[0].diagnostics.length).toBeGreaterThan(0);
      expect(passHistory[1].ok).toBe(true);

      const expectedVol = Math.PI * (14 * 14 - 5 * 5) * 14;
      expect(passHistory[1].volumeMm3).toBeCloseTo(expectedVol, 0);
    }, 30_000);

    it('stops cleanly with real compiler diagnostics when all repair passes fail', async () => {
      const persistentlyBroken = `part bad = box(10mm, 10mm, 10mm) |> fillet(edges: all, r: 999mm)`;

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          message: { content: `\`\`\`forma\n${persistentlyBroken}\n\`\`\`` },
        }),
      });
      vi.stubGlobal('fetch', fetchMock);

      const { verifyCode, passHistory } = makeRealWasmVerifier();

      const loopResult = await runCompileVerifyRepairLoop({
        config: { provider: 'ollama', apiKey: '', model: 'qwen2.5-coder:7b' },
        promptInput: {
          userInstruction: 'Fillet every edge of the 10mm cube.',
          currentCode: createBlankTemplate(),
          selection: null,
          partsSummary: [],
        },
        verifyCode,
        maxPasses: 2,
      });

      expect(loopResult.ok).toBe(false);
      expect(loopResult.passesUsed).toBe(2);
      expect(loopResult.diagnostics.length).toBeGreaterThan(0);
      expect(loopResult.diagnostics[0].toLowerCase()).toContain('fillet');
      expect(passHistory).toHaveLength(2);
      expect(passHistory.every((p) => !p.ok)).toBe(true);
    }, 30_000);
  });

  // =========================================================================
  // 4. Resilience Against Bad User Input
  // =========================================================================
  describe('4. Resilience Against Bad User Input', () => {
    it('handles empty source and comments-only source without throwing', () => {
      const benignInputs = [
        '',
        '   \n\t  \n',
        '// Single-line comment only',
        '/* Block comment\n   spanning lines */\n// Trailing comment\n',
        createBlankTemplate(),
      ];

      for (const source of benignInputs) {
        let res: EvaluateResult | undefined;
        expect(() => {
          res = evaluateProgram(source, { useCache: false });
        }).not.toThrow();

        try {
          expect(res).toBeDefined();
          expect(getErrorDiagnostics(res!)).toEqual([]);
          expect(res!.parts).toEqual([]);
          expect(res!.stats.partCount).toBe(0);
        } finally {
          if (res) cleanupRawParts(res.rawParts);
        }
      }
    });

    it('returns structured error diagnostics without throwing on malformed syntax and runtime errors', () => {
      const badInputs: Array<{ label: string; code: string }> = [
        { label: 'unclosed paren', code: 'part broken = box(20mm, 20mm' },
        { label: 'invalid pipe rhs', code: 'part broken = box(10mm, 10mm, 10mm) |> 42' },
        { label: 'unknown selector kind', code: 'part broken = box(10mm, 10mm, 10mm) |> fillet(edges: @vertex(0), r: 1mm)' },
        { label: 'garbage tokens', code: '@@@ $$$ !!!' },
        { label: 'unterminated string', code: 'part x = import_step("unterminated.step' },
        { label: 'unknown function', code: 'part x = nonexistent_primitive(10mm, 20mm)' },
        { label: 'zero box dimension', code: 'part x = box(0mm, 20mm, 10mm)' },
        { label: 'negative cylinder diameter', code: 'part x = cylinder(d: -5mm, h: 10mm)' },
      ];

      for (const { label, code } of badInputs) {
        let res: EvaluateResult | undefined;
        expect(() => {
          res = evaluateProgram(code, { useCache: false });
        }, `must not throw on: ${label}`).not.toThrow();

        try {
          expect(res).toBeDefined();
          const errors = getErrorDiagnostics(res!);
          expect(errors.length, `expected error diagnostic for: ${label}`).toBeGreaterThan(0);
          for (const err of errors) {
            expect(err.message.length).toBeGreaterThan(0);
            expect(err.span.line).toBeGreaterThanOrEqual(1);
          }
        } finally {
          if (res) cleanupRawParts(res.rawParts);
        }
      }
    });

    it('returns clean diagnostics without throwing on impossible fillet (r: 999mm) and impossible shell', () => {
      const impossibleFillet = evaluateProgram(
        `
        part cube = box(15mm, 15mm, 15mm)
          |> fillet(edges: all, r: 999mm)
        `,
        { useCache: false }
      );
      try {
        const errors = getErrorDiagnostics(impossibleFillet);
        expect(errors.length).toBeGreaterThan(0);
        expect(errors[0].message.toLowerCase()).toContain('fillet');
        expect(errors[0].span.line).toBeGreaterThanOrEqual(1);
        // Preserves fallback un-filleted solid cleanly so viewport doesn't blank out
        expect(impossibleFillet.parts).toHaveLength(1);
        expect(impossibleFillet.parts[0].volumeMm3).toBeCloseTo(15 * 15 * 15, 0);
      } finally {
        cleanupRawParts(impossibleFillet.rawParts);
      }

      const impossibleShell = evaluateProgram(
        `
        part cube = box(15mm, 15mm, 15mm)
          |> shell(thickness: 999mm, open: top)
        `,
        { useCache: false }
      );
      try {
        const errors = getErrorDiagnostics(impossibleShell);
        expect(errors.length).toBeGreaterThan(0);
        expect(errors[0].span.line).toBeGreaterThanOrEqual(1);
      } finally {
        cleanupRawParts(impossibleShell.rawParts);
      }
    });

    it('keeps DFM and 3MF/SVG/DXF exporters resilient on empty part lists', () => {
      expect(() => {
        const dfm = analyzeDfm([], 'pla');
        expect(dfm.partCount).toBe(0);
        expect(dfm.totalMassGrams).toBe(0);

        const threeMf = exportPartsTo3MF([], 'empty');
        expect(threeMf.data.byteLength).toBeGreaterThan(0);

        const svg = exportPartsToSVG([], 'top', 'empty');
        expect(TEXT_DECODER.decode(svg.data)).toContain('<svg');

        const dxf = exportPartsToDXF([], 'top', 'empty');
        expect(TEXT_DECODER.decode(dxf.data)).toContain('EOF');
      }).not.toThrow();
    });
  });
});
