import { beforeAll, describe, expect, it } from 'vitest';
import { setOC } from 'replicad';
import type { OpenCascadeInstance } from 'replicad-opencascadejs';
import opencascade from 'replicad-opencascadejs/src/replicad_single.js';
import { analyzeDfm, computeMeshMassProperties } from '../../analysis/dfm';
import { analyzeAssemblyClearance } from '../../analysis/interference';
import { analyzeStructuralStress } from '../../analysis/stress';
import { generateDrawingSheet } from '../../export/drawingSheet';
import { exportPartsToDXF, exportPartsToSVG } from '../../export/export2d';
import { crc32, exportPartsTo3MF } from '../../export/export3mf';
import {
  detectSheetMetalParts,
  exportFlatPatternDXF,
  exportFlatPatternSVG,
} from '../../export/flatPattern';
import { FormaBuildCache, clearBuildCache } from '../../kernel/cache';
import { evaluateProgram } from '../../kernel/evaluator';
import type { EdgeMeta, FaceMeta, TessellatedPart } from '../../kernel/types';
import { resolveProjectImports } from '../../project/multiFile';
import { decodeFormaTokenToCode, encodeFormaCodeToToken } from '../../project/shareLink';
import { evaluateMotionFrame, type MotionTrack } from '../../sim/motion';
import {
  createPhysicsWorld,
  getPhysicsMotionTransforms,
  stepPhysicsWorld,
} from '../../sim/physics';
import { solveSketchConstraints, type SketchConstraint } from '../../sketch/constraintSolver';
import type { SketchShape } from '../../types/sketch';

type OCInitFn = (options?: {
  wasmBinary?: ArrayBuffer | Uint8Array;
  locateFile?: (p: string) => string;
}) => Promise<OpenCascadeInstance>;

const TEXT_DECODER = new TextDecoder();

// ============================================================================
// Fast Procedural Watertight Synthetic CAD Mesh Generators
// ============================================================================

type SyntheticPartOptions =
  | {
      kind: 'box';
      id: string;
      name: string;
      center: [number, number, number];
      size: [number, number, number];
      segments?: [number, number, number];
      color?: string;
      opacity?: number;
    }
  | {
      kind: 'sphere';
      id: string;
      name: string;
      center: [number, number, number];
      radius: number;
      latSegs?: number;
      lonSegs?: number;
      color?: string;
      opacity?: number;
    };

function buildBoxEdges(
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
): EdgeMeta[] {
  const segs: Array<[[number, number, number], [number, number, number]]> = [
    // Bottom face edges
    [[x0, y0, z0], [x1, y0, z0]],
    [[x1, y0, z0], [x1, y1, z0]],
    [[x1, y1, z0], [x0, y1, z0]],
    [[x0, y1, z0], [x0, y0, z0]],
    // Top face edges
    [[x0, y0, z1], [x1, y0, z1]],
    [[x1, y0, z1], [x1, y1, z1]],
    [[x1, y1, z1], [x0, y1, z1]],
    [[x0, y1, z1], [x0, y0, z1]],
    // Vertical edges
    [[x0, y0, z0], [x0, y0, z1]],
    [[x1, y0, z0], [x1, y0, z1]],
    [[x1, y1, z0], [x1, y1, z1]],
    [[x0, y1, z0], [x0, y1, z1]],
  ];

  return segs.map(([a, b], index) => ({
    index,
    points: [a[0], a[1], a[2], b[0], b[1], b[2]],
    midpoint: [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, (a[2] + b[2]) * 0.5],
    length: Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]),
    geomType: 'LINE',
    edgeKind: 'sharp',
    dihedralDeg: 90,
  }));
}

/**
 * Generates a closed, outward-wound, watertight TessellatedPart (either a subdivided
 * box or a high-poly UV sphere) with exact B-Rep FaceMeta, EdgeMeta, and bounding box.
 */
function makeSyntheticSphereOrBoxPart(opts: SyntheticPartOptions): TessellatedPart {
  const color = opts.color ?? '#5b8def';
  const opacity = opts.opacity ?? 1;

  if (opts.kind === 'box') {
    const [cx, cy, cz] = opts.center;
    const [sx, sy, sz] = opts.size;
    const [nx, ny, nz] = opts.segments ?? [4, 4, 3];

    const x0 = cx - sx * 0.5;
    const x1 = cx + sx * 0.5;
    const y0 = cy - sy * 0.5;
    const y1 = cy + sy * 0.5;
    const z0 = cz - sz * 0.5;
    const z1 = cz + sz * 0.5;

    const faceDefs: Array<{
      nu: number;
      nv: number;
      origin: [number, number, number];
      uVec: [number, number, number];
      vVec: [number, number, number];
      normal: [number, number, number];
      centroid: [number, number, number];
      semantic: FaceMeta['semantic'];
    }> = [
      {
        // Top (+Z): u=+X, v=+Y -> u x v = +Z
        nu: nx,
        nv: ny,
        origin: [x0, y0, z1],
        uVec: [sx, 0, 0],
        vVec: [0, sy, 0],
        normal: [0, 0, 1],
        centroid: [cx, cy, z1],
        semantic: 'top',
      },
      {
        // Bottom (-Z): u=+X, v=-Y -> u x v = -Z
        nu: nx,
        nv: ny,
        origin: [x0, y1, z0],
        uVec: [sx, 0, 0],
        vVec: [0, -sy, 0],
        normal: [0, 0, -1],
        centroid: [cx, cy, z0],
        semantic: 'bottom',
      },
      {
        // Front (-Y): u=+X, v=+Z -> u x v = -Y
        nu: nx,
        nv: nz,
        origin: [x0, y0, z0],
        uVec: [sx, 0, 0],
        vVec: [0, 0, sz],
        normal: [0, -1, 0],
        centroid: [cx, y0, cz],
        semantic: 'front',
      },
      {
        // Back (+Y): u=-X, v=+Z -> u x v = +Y
        nu: nx,
        nv: nz,
        origin: [x1, y1, z0],
        uVec: [-sx, 0, 0],
        vVec: [0, 0, sz],
        normal: [0, 1, 0],
        centroid: [cx, y1, cz],
        semantic: 'back',
      },
      {
        // Right (+X): u=+Y, v=+Z -> u x v = +X
        nu: ny,
        nv: nz,
        origin: [x1, y0, z0],
        uVec: [0, sy, 0],
        vVec: [0, 0, sz],
        normal: [1, 0, 0],
        centroid: [x1, cy, cz],
        semantic: 'right',
      },
      {
        // Left (-X): u=-Y, v=+Z -> u x v = -X
        nu: ny,
        nv: nz,
        origin: [x0, y1, z0],
        uVec: [0, -sy, 0],
        vVec: [0, 0, sz],
        normal: [-1, 0, 0],
        centroid: [x0, cy, cz],
        semantic: 'left',
      },
    ];

    let totalVerts = 0;
    let totalTris = 0;
    for (const f of faceDefs) {
      totalVerts += (f.nu + 1) * (f.nv + 1);
      totalTris += 2 * f.nu * f.nv;
    }

    const positions = new Float32Array(totalVerts * 3);
    const normals = new Float32Array(totalVerts * 3);
    const indices = new Uint32Array(totalTris * 3);
    const triangleFaceIds = new Int32Array(totalTris);
    const faces: FaceMeta[] = [];

    let vCursor = 0;
    let tCursor = 0;

    for (let fIdx = 0; fIdx < faceDefs.length; fIdx++) {
      const f = faceDefs[fIdx];
      const baseV = vCursor;
      const triStart = tCursor;
      const cols = f.nu + 1;

      for (let iv = 0; iv <= f.nv; iv++) {
        const tv = iv / f.nv;
        for (let iu = 0; iu <= f.nu; iu++) {
          const tu = iu / f.nu;
          const o = vCursor * 3;
          positions[o] = f.origin[0] + f.uVec[0] * tu + f.vVec[0] * tv;
          positions[o + 1] = f.origin[1] + f.uVec[1] * tu + f.vVec[1] * tv;
          positions[o + 2] = f.origin[2] + f.uVec[2] * tu + f.vVec[2] * tv;
          normals[o] = f.normal[0];
          normals[o + 1] = f.normal[1];
          normals[o + 2] = f.normal[2];
          vCursor++;
        }
      }

      for (let iv = 0; iv < f.nv; iv++) {
        for (let iu = 0; iu < f.nu; iu++) {
          const p00 = baseV + iv * cols + iu;
          const p10 = p00 + 1;
          const p01 = p00 + cols;
          const p11 = p01 + 1;

          const iOff1 = tCursor * 3;
          indices[iOff1] = p00;
          indices[iOff1 + 1] = p10;
          indices[iOff1 + 2] = p11;
          triangleFaceIds[tCursor] = fIdx;
          tCursor++;

          const iOff2 = tCursor * 3;
          indices[iOff2] = p00;
          indices[iOff2 + 1] = p11;
          indices[iOff2 + 2] = p01;
          triangleFaceIds[tCursor] = fIdx;
          tCursor++;
        }
      }

      faces.push({
        index: fIdx,
        triStart,
        triCount: tCursor - triStart,
        normal: f.normal,
        centroid: f.centroid,
        geomType: 'PLANE',
        semantic: f.semantic,
      });
    }

    return {
      id: opts.id,
      name: opts.name,
      color,
      opacity,
      positions,
      normals,
      indices,
      triangleFaceIds,
      faces,
      edges: buildBoxEdges(x0, y0, z0, x1, y1, z1),
      bbox: {
        min: [x0, y0, z0],
        max: [x1, y1, z1],
        size: [sx, sy, sz],
      },
      volumeMm3: sx * sy * sz,
      surfaceAreaMm2: 2 * (sx * sy + sy * sz + sz * sx),
    };
  }

  // UV Sphere (watertight closed mesh with exact outward normals)
  const [cx, cy, cz] = opts.center;
  const r = opts.radius;
  const L = Math.max(4, opts.latSegs ?? 230);
  const M = Math.max(6, opts.lonSegs ?? 230);

  const vertCount = 2 + (L - 1) * M;
  const triCount = 2 * M * (L - 1);

  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const indices = new Uint32Array(triCount * 3);
  const triangleFaceIds = new Int32Array(triCount);

  // Vertex 0: North pole (+Z), Vertex 1: South pole (-Z)
  positions[0] = cx;
  positions[1] = cy;
  positions[2] = cz + r;
  normals[0] = 0;
  normals[1] = 0;
  normals[2] = 1;

  positions[3] = cx;
  positions[4] = cy;
  positions[5] = cz - r;
  normals[3] = 0;
  normals[4] = 0;
  normals[5] = -1;

  const cosTheta = new Float64Array(M);
  const sinTheta = new Float64Array(M);
  for (let j = 0; j < M; j++) {
    const theta = (j / M) * Math.PI * 2;
    cosTheta[j] = Math.cos(theta);
    sinTheta[j] = Math.sin(theta);
  }

  let vIdx = 2;
  for (let i = 1; i < L; i++) {
    const phi = (i / L) * Math.PI;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    for (let j = 0; j < M; j++) {
      const nx = sinPhi * cosTheta[j];
      const ny = sinPhi * sinTheta[j];
      const nz = cosPhi;
      const o = vIdx * 3;
      positions[o] = cx + r * nx;
      positions[o + 1] = cy + r * ny;
      positions[o + 2] = cz + r * nz;
      normals[o] = nx;
      normals[o + 1] = ny;
      normals[o + 2] = nz;
      vIdx++;
    }
  }

  const ringV = (ring: number, lon: number) => 2 + (ring - 1) * M + (lon % M);
  const equatorRing = Math.floor(L / 2);
  let tCursor = 0;

  // North cap (face 0: upper hemisphere)
  for (let j = 0; j < M; j++) {
    const o = tCursor * 3;
    indices[o] = 0;
    indices[o + 1] = ringV(1, j);
    indices[o + 2] = ringV(1, j + 1);
    triangleFaceIds[tCursor] = 0;
    tCursor++;
  }

  // Middle latitude bands
  for (let i = 1; i < L - 1; i++) {
    const fId = i < equatorRing ? 0 : 1;
    for (let j = 0; j < M; j++) {
      const v00 = ringV(i, j);
      const v10 = ringV(i + 1, j);
      const v11 = ringV(i + 1, j + 1);
      const v01 = ringV(i, j + 1);

      const o1 = tCursor * 3;
      indices[o1] = v00;
      indices[o1 + 1] = v10;
      indices[o1 + 2] = v11;
      triangleFaceIds[tCursor] = fId;
      tCursor++;

      const o2 = tCursor * 3;
      indices[o2] = v00;
      indices[o2 + 1] = v11;
      indices[o2 + 2] = v01;
      triangleFaceIds[tCursor] = fId;
      tCursor++;
    }
  }

  // South cap (face 1: lower hemisphere)
  for (let j = 0; j < M; j++) {
    const o = tCursor * 3;
    indices[o] = ringV(L - 1, j);
    indices[o + 1] = 1;
    indices[o + 2] = ringV(L - 1, j + 1);
    triangleFaceIds[tCursor] = 1;
    tCursor++;
  }

  const upperTris = M + (equatorRing - 1) * M * 2;
  const faces: FaceMeta[] = [
    {
      index: 0,
      triStart: 0,
      triCount: upperTris,
      normal: [0, 0, 1],
      centroid: [cx, cy, cz + r * 0.5],
      geomType: 'SPHERE',
      semantic: 'top',
    },
    {
      index: 1,
      triStart: upperTris,
      triCount: triCount - upperTris,
      normal: [0, 0, -1],
      centroid: [cx, cy, cz - r * 0.5],
      geomType: 'SPHERE',
      semantic: 'bottom',
    },
  ];

  // 3 great-circle reference edges (equator + 2 meridians)
  const edgePts = (fn: (a: number) => [number, number, number]): number[] => {
    const pts: number[] = [];
    const steps = 32;
    for (let k = 0; k <= steps; k++) {
      const a = (k / steps) * Math.PI * 2;
      const p = fn(a);
      pts.push(p[0], p[1], p[2]);
    }
    return pts;
  };
  const edges: EdgeMeta[] = [
    {
      index: 0,
      points: edgePts((a) => [cx + r * Math.cos(a), cy + r * Math.sin(a), cz]),
      midpoint: [cx + r, cy, cz],
      length: 2 * Math.PI * r,
      geomType: 'CIRCLE',
      edgeKind: 'smooth',
    },
    {
      index: 1,
      points: edgePts((a) => [cx + r * Math.cos(a), cy, cz + r * Math.sin(a)]),
      midpoint: [cx, cy, cz + r],
      length: 2 * Math.PI * r,
      geomType: 'CIRCLE',
      edgeKind: 'smooth',
    },
  ];

  return {
    id: opts.id,
    name: opts.name,
    color,
    opacity,
    positions,
    normals,
    indices,
    triangleFaceIds,
    faces,
    edges,
    bbox: {
      min: [cx - r, cy - r, cz - r],
      max: [cx + r, cy + r, cz + r],
      size: [2 * r, 2 * r, 2 * r],
    },
    volumeMm3: (4 / 3) * Math.PI * r * r * r,
    surfaceAreaMm2: 4 * Math.PI * r * r,
  };
}

/**
 * Generates a closed, watertight genus-1 hollow rectangular cantilever box-beam
 * with EXACTLY `ringCount * perimeterVerts` vertices and `2 * ringCount * perimeterVerts`
 * triangles (for 500 x 60 => exactly 30,000 vertices and 60,000 triangles).
 */
function makeHighPolyHollowBeamPart(options: {
  id: string;
  name: string;
  lengthX: number;
  widthY: number;
  heightZ: number;
  wallMm: number;
  outerSteps?: number;
  capSteps?: number;
  sideSteps?: number;
}): TessellatedPart {
  const { id, name, lengthX, widthY, heightZ, wallMm } = options;
  const outerSteps = options.outerSteps ?? 240;
  const capSteps = options.capSteps ?? 10;
  const sideSteps = options.sideSteps ?? 15;

  const M = outerSteps * 2 + capSteps * 2; // 500 rings
  const P = sideSteps * 4; // 60 vertices per cross-section ring
  const vertCount = M * P; // 30,000 vertices
  const triCount = 2 * M * P; // 60,000 triangles

  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const indices = new Uint32Array(triCount * 3);
  const triangleFaceIds = new Int32Array(triCount);

  const outerHalfY = widthY * 0.5;
  const outerHalfZ = heightZ * 0.5;
  const innerHalfY = outerHalfY - wallMm;
  const innerHalfZ = outerHalfZ - wallMm;
  const cz = outerHalfZ;

  // Build M longitudinal cross-section profile specs (outer -> right cap -> inner -> left cap)
  const ringX = new Float64Array(M);
  const ringHY = new Float64Array(M);
  const ringHZ = new Float64Array(M);
  const ringFaceZone = new Int32Array(M); // 0=outer, 1=right cap, 2=inner, 3=left cap

  let rIdx = 0;
  for (let k = 0; k < outerSteps; k++, rIdx++) {
    const t = k / outerSteps;
    ringX[rIdx] = t * lengthX;
    ringHY[rIdx] = outerHalfY;
    ringHZ[rIdx] = outerHalfZ;
    ringFaceZone[rIdx] = 0;
  }
  for (let k = 0; k < capSteps; k++, rIdx++) {
    const t = k / capSteps;
    ringX[rIdx] = lengthX;
    ringHY[rIdx] = outerHalfY + (innerHalfY - outerHalfY) * t;
    ringHZ[rIdx] = outerHalfZ + (innerHalfZ - outerHalfZ) * t;
    ringFaceZone[rIdx] = 1;
  }
  for (let k = 0; k < outerSteps; k++, rIdx++) {
    const t = k / outerSteps;
    ringX[rIdx] = lengthX * (1 - t);
    ringHY[rIdx] = innerHalfY;
    ringHZ[rIdx] = innerHalfZ;
    ringFaceZone[rIdx] = 2;
  }
  for (let k = 0; k < capSteps; k++, rIdx++) {
    const t = k / capSteps;
    ringX[rIdx] = 0;
    ringHY[rIdx] = innerHalfY + (outerHalfY - innerHalfY) * t;
    ringHZ[rIdx] = innerHalfZ + (outerHalfZ - innerHalfZ) * t;
    ringFaceZone[rIdx] = 3;
  }

  // Normalized rectangle perimeter coordinates (u, v) in [-1, +1] going CCW viewed from +X
  const perimU = new Float64Array(P);
  const perimV = new Float64Array(P);
  const perimNY = new Float64Array(P);
  const perimNZ = new Float64Array(P);

  let pIdx = 0;
  // Bottom (-Z): u goes -1 -> +1, v = -1
  for (let k = 0; k < sideSteps; k++, pIdx++) {
    perimU[pIdx] = -1 + (2 * k) / sideSteps;
    perimV[pIdx] = -1;
    perimNY[pIdx] = 0;
    perimNZ[pIdx] = -1;
  }
  // Right (+Y): u = +1, v goes -1 -> +1
  for (let k = 0; k < sideSteps; k++, pIdx++) {
    perimU[pIdx] = 1;
    perimV[pIdx] = -1 + (2 * k) / sideSteps;
    perimNY[pIdx] = 1;
    perimNZ[pIdx] = 0;
  }
  // Top (+Z): u goes +1 -> -1, v = +1
  for (let k = 0; k < sideSteps; k++, pIdx++) {
    perimU[pIdx] = 1 - (2 * k) / sideSteps;
    perimV[pIdx] = 1;
    perimNY[pIdx] = 0;
    perimNZ[pIdx] = 1;
  }
  // Left (-Y): u = -1, v goes +1 -> -1
  for (let k = 0; k < sideSteps; k++, pIdx++) {
    perimU[pIdx] = -1;
    perimV[pIdx] = 1 - (2 * k) / sideSteps;
    perimNY[pIdx] = -1;
    perimNZ[pIdx] = 0;
  }

  for (let i = 0; i < M; i++) {
    const x = ringX[i];
    const hy = ringHY[i];
    const hz = ringHZ[i];
    const zone = ringFaceZone[i];
    for (let j = 0; j < P; j++) {
      const o = (i * P + j) * 3;
      positions[o] = x;
      positions[o + 1] = perimU[j] * hy;
      positions[o + 2] = cz + perimV[j] * hz;

      if (zone === 0) {
        normals[o] = 0;
        normals[o + 1] = perimNY[j];
        normals[o + 2] = perimNZ[j];
      } else if (zone === 1) {
        normals[o] = 1;
        normals[o + 1] = 0;
        normals[o + 2] = 0;
      } else if (zone === 2) {
        normals[o] = 0;
        normals[o + 1] = -perimNY[j];
        normals[o + 2] = -perimNZ[j];
      } else {
        normals[o] = -1;
        normals[o + 1] = 0;
        normals[o + 2] = 0;
      }
    }
  }

  let tCursor = 0;
  for (let i = 0; i < M; i++) {
    const iNext = (i + 1) % M;
    const fId = ringFaceZone[i];
    for (let j = 0; j < P; j++) {
      const jNext = (j + 1) % P;
      const v00 = i * P + j;
      const v10 = iNext * P + j;
      const v11 = iNext * P + jNext;
      const v01 = i * P + jNext;

      // Outward CCW: e_perim x e_ring = outward normal -> (v00, v01, v11) & (v00, v11, v10)
      const o1 = tCursor * 3;
      indices[o1] = v00;
      indices[o1 + 1] = v01;
      indices[o1 + 2] = v11;
      triangleFaceIds[tCursor] = fId;
      tCursor++;

      const o2 = tCursor * 3;
      indices[o2] = v00;
      indices[o2 + 1] = v11;
      indices[o2 + 2] = v10;
      triangleFaceIds[tCursor] = fId;
      tCursor++;
    }
  }

  const outerArea = widthY * heightZ;
  const innerArea = (widthY - 2 * wallMm) * (heightZ - 2 * wallMm);
  const volumeMm3 = lengthX * (outerArea - innerArea);
  const surfaceAreaMm2 =
    2 * lengthX * (widthY + heightZ + (widthY - 2 * wallMm) + (heightZ - 2 * wallMm)) +
    2 * (outerArea - innerArea);

  const faces: FaceMeta[] = [
    {
      index: 0,
      triStart: 0,
      triCount: 2 * outerSteps * P,
      normal: [0, 0, 1],
      centroid: [lengthX * 0.5, 0, heightZ],
      geomType: 'PLANE',
      semantic: 'top',
    },
    {
      index: 1,
      triStart: 2 * outerSteps * P,
      triCount: 2 * capSteps * P,
      normal: [1, 0, 0],
      centroid: [lengthX, 0, cz],
      geomType: 'PLANE',
      semantic: 'right',
    },
    {
      index: 2,
      triStart: 2 * (outerSteps + capSteps) * P,
      triCount: 2 * outerSteps * P,
      normal: [0, 0, -1],
      centroid: [lengthX * 0.5, 0, cz],
      geomType: 'PLANE',
    },
    {
      index: 3,
      triStart: 2 * (2 * outerSteps + capSteps) * P,
      triCount: 2 * capSteps * P,
      normal: [-1, 0, 0],
      centroid: [0, 0, cz],
      geomType: 'PLANE',
      semantic: 'left',
    },
  ];

  return {
    id,
    name,
    color: '#38bdf8',
    opacity: 1,
    positions,
    normals,
    indices,
    triangleFaceIds,
    faces,
    edges: buildBoxEdges(0, -outerHalfY, 0, lengthX, outerHalfY, heightZ),
    bbox: {
      min: [0, -outerHalfY, 0],
      max: [lengthX, outerHalfY, heightZ],
      size: [lengthX, widthY, heightZ],
    },
    volumeMm3,
    surfaceAreaMm2,
  };
}

interface ParsedZipEntry {
  name: string;
  data: Uint8Array;
  text: string;
  crc: number;
}

function validateStoredZip(bytes: Uint8Array): Map<string, ParsedZipEntry> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(bytes.byteLength).toBeGreaterThanOrEqual(52);
  expect(view.getUint32(0, true)).toBe(0x04034b50); // PK\x03\x04

  const eocdOffset = bytes.byteLength - 22;
  expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50); // PK\x05\x06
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

    expect(view.getUint32(localOffset, true)).toBe(0x04034b50);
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

function cleanupRawParts(rawParts: { shape: { delete: () => void } }[]): void {
  for (const rp of rawParts) {
    try {
      rp.shape.delete();
    } catch {
      // ignore already-deleted WASM handles
    }
  }
}

beforeAll(async () => {
  const fsSpecifier = 'node:fs';
  const fsMod = (await import(/* @vite-ignore */ fsSpecifier)) as {
    readFileSync: (url: URL) => Uint8Array;
  };
  const wasmUrl = new URL(
    '../../../node_modules/replicad-opencascadejs/src/replicad_single.wasm',
    import.meta.url,
  );
  const wasmBytes = fsMod.readFileSync(wasmUrl);
  const initOC = opencascade as unknown as OCInitFn;
  const OC = await initOC({ wasmBinary: wasmBytes });
  setOC(OC);
  clearBuildCache();
}, 60_000);

// ============================================================================
// Industrial-Scale Performance & 60fps Stress Benchmark Suite
// ============================================================================

describe('Forma Industrial-Scale Stress & 60fps Performance Benchmark Suite', () => {
  // --------------------------------------------------------------------------
  // Benchmark 1 — 50-Part Mega-Assembly Interference/Clearance (1,225 Pairs)
  // --------------------------------------------------------------------------
  it('Benchmark 1: 50-part mega-assembly clearance (1,225 pairs, 8,160 tris) detects exact collisions & tight gaps in < 500 ms', () => {
    const parts: TessellatedPart[] = [];
    const expectedCollisions = new Set<string>();
    const expectedTights = new Set<string>();

    const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

    // 5 x 5 x 2 grid = 50 slots spaced 45 mm apart; each cube is 10 x 10 x 10 mm
    // Subdivisions [3, 3, 5] => 4 * (9 + 15 + 15) = 156 triangles/part => 7,800 total triangles
    const cubeSize = 10;
    const pitch = 45;
    const centers: Array<[number, number, number]> = [];
    for (let gz = 0; gz < 2; gz++) {
      for (let gy = 0; gy < 5; gy++) {
        for (let gx = 0; gx < 5; gx++) {
          centers.push([gx * pitch, gy * pitch, gz * pitch + cubeSize * 0.5]);
        }
      }
    }

    // 5 intentional colliding pairs (parts 0-1, 2-3, 4-5, 6-7, 8-9): 2.0 mm overlap along +X
    for (let k = 0; k < 5; k++) {
      const iA = k * 2;
      const iB = k * 2 + 1;
      const [ax, ay, az] = centers[iA];
      centers[iB] = [ax + (cubeSize - 2.0), ay, az]; // 8.0 mm center-to-center => 2.0 mm penetration
      expectedCollisions.add(pairKey(`part_${iA}`, `part_${iB}`));
    }

    // 5 intentional tight-clearance pairs (parts 10-11, 12-13, 14-15, 16-17, 18-19): 0.15 mm gap along +X
    for (let k = 0; k < 5; k++) {
      const iA = 10 + k * 2;
      const iB = 10 + k * 2 + 1;
      const [ax, ay, az] = centers[iA];
      centers[iB] = [ax + (cubeSize + 0.15), ay, az]; // 10.15 mm center-to-center => 0.15 mm tight gap
      expectedTights.add(pairKey(`part_${iA}`, `part_${iB}`));
    }

    // Remaining 30 parts stay isolated on their 45 mm grid (clear of every other part by >= 24.85 mm)
    // Use subdivided boxes for the 10 colliding + 10 tight parts (exact planar clearance gaps)
    // and curved UV spheres (168 tris each) for the 30 isolated parts to stress curved-surface BVH traversal!
    let totalTriangles = 0;
    for (let i = 0; i < 50; i++) {
      const part =
        i < 20
          ? makeSyntheticSphereOrBoxPart({
              kind: 'box',
              id: `part_${i}`,
              name: `part_${i}`,
              center: centers[i],
              size: [cubeSize, cubeSize, cubeSize],
              segments: [3, 3, 5], // 156 tris
              color: i < 10 ? '#ef4444' : '#f59e0b',
            })
          : makeSyntheticSphereOrBoxPart({
              kind: 'sphere',
              id: `part_${i}`,
              name: `part_${i}`,
              center: centers[i],
              radius: cubeSize * 0.5,
              latSegs: 8,
              lonSegs: 12, // 168 tris
              color: '#38bdf8',
            });
      totalTriangles += part.indices.length / 3;
      parts.push(part);
    }

    expect(parts).toHaveLength(50);
    expect(totalTriangles).toBeGreaterThanOrEqual(7_500);

    const t0 = performance.now();
    const report = analyzeAssemblyClearance(parts, { tightClearanceMm: 0.3 });
    const elapsedMs = performance.now() - t0;

    console.log(
      `[BENCH 1] 50-Part Interference/Clearance: ${report.pairCount} pairs, ${totalTriangles} tris -> ${elapsedMs.toFixed(2)} ms (${(report.pairCount / (elapsedMs / 1000)).toFixed(0)} pairs/s)`,
    );

    expect(report.pairCount).toBe(1_225);
    expect(report.collisionCount).toBe(5);
    expect(report.tightCount).toBe(5);
    expect(report.touchingCount).toBe(0);

    const detectedCollisions = new Set(
      report.pairs
        .filter((p) => p.status === 'collision')
        .map((p) => pairKey(p.partAId, p.partBId)),
    );
    const detectedTights = new Set(
      report.pairs
        .filter((p) => p.status === 'tight')
        .map((p) => pairKey(p.partAId, p.partBId)),
    );

    for (const k of expectedCollisions) {
      expect(detectedCollisions.has(k), `missing collision pair ${k}`).toBe(true);
    }
    for (const k of expectedTights) {
      expect(detectedTights.has(k), `missing tight pair ${k}`).toBe(true);
    }

    // Verify exact tight clearance distance measurement (0.15 mm)
    for (const tightPair of report.pairs.filter((p) => p.status === 'tight')) {
      expect(tightPair.minDistanceMm).toBeCloseTo(0.15, 2);
    }

    expect(elapsedMs).toBeLessThan(500);
  });

  // --------------------------------------------------------------------------
  // Benchmark 2 — High-Poly 100,000-Triangle Mesh DFM, Mass & Overhang Scan
  // --------------------------------------------------------------------------
  it('Benchmark 2: 100,000+ triangle high-poly mesh DFM, mass & overhang scan achieves <1% volume error in < 400 ms', () => {
    const radius = 32; // mm
    const analyticalVolume = (4 / 3) * Math.PI * radius * radius * radius;
    const analyticalArea = 4 * Math.PI * radius * radius;

    // 230 x 230 UV sphere => 52,672 vertices (158,016 floats) & 105,340 watertight triangles
    const highPolyPart = makeSyntheticSphereOrBoxPart({
      kind: 'sphere',
      id: 'hi_poly_sphere',
      name: 'hi_poly_sphere',
      center: [0, 0, radius], // Resting tangent to build plate Z = 0, lower hemisphere triggers overhang scan
      radius,
      latSegs: 230,
      lonSegs: 230,
      color: '#94a3b8',
    });

    const triCount = highPolyPart.indices.length / 3;
    expect(triCount).toBeGreaterThanOrEqual(100_000);
    expect(highPolyPart.positions.length).toBeGreaterThanOrEqual(150_000);

    const t0 = performance.now();
    const report = analyzeDfm([highPolyPart], 'al6061');
    const elapsedMs = performance.now() - t0;

    const relVolErrPct = (Math.abs(report.totalVolumeMm3 - analyticalVolume) / analyticalVolume) * 100;
    const relAreaErrPct =
      (Math.abs(report.totalSurfaceAreaMm2 - analyticalArea) / analyticalArea) * 100;

    console.log(
      `[BENCH 2] High-Poly DFM/Mass/Overhang: ${triCount.toLocaleString()} tris (${highPolyPart.positions.length.toLocaleString()} pos floats) -> ${elapsedMs.toFixed(2)} ms | volErr=${relVolErrPct.toFixed(4)}%, areaErr=${relAreaErrPct.toFixed(4)}%, overhangs=${report.overhangs.length}`,
    );

    expect(report.partCount).toBe(1);
    expect(report.material.id).toBe('al6061');
    expect(relVolErrPct).toBeLessThan(1.0);
    expect(relAreaErrPct).toBeLessThan(1.0);
    expect(report.totalMassGrams).toBeCloseTo((report.totalVolumeMm3 / 1000) * 2.7, 2);
    expect(report.centerOfMass[0]).toBeCloseTo(0, 2);
    expect(report.centerOfMass[1]).toBeCloseTo(0, 2);
    expect(report.centerOfMass[2]).toBeCloseTo(radius, 2);
    // Lower hemisphere of sphere has >45 deg unsupported overhangs above build plate
    // Analytical spherical zone from z=0.15mm to z=R*(1-sin(45°)) => 2*pi*R*h ≈ 1,854 mm²
    expect(report.overhangs.length).toBeGreaterThan(0);
    const totalOverhangArea = report.overhangs.reduce((sum, o) => sum + o.areaMm2, 0);
    const expectedOverhangArea = 2 * Math.PI * radius * (radius * (1 - Math.SQRT1_2) - 0.15);
    expect(Math.abs(totalOverhangArea - expectedOverhangArea) / expectedOverhangArea).toBeLessThan(
      0.03,
    );
    expect(elapsedMs).toBeLessThan(400);
  });

  // --------------------------------------------------------------------------
  // Benchmark 3 — 60fps Motion & Rigid-Body Physics Frame-Budget Stress
  // --------------------------------------------------------------------------
  it('Benchmark 3: 60fps kinematics (30 tracks x 120 frames < 1.0 ms/frame) & rigid-body physics (20 bodies x 180 frames < 8.0 ms/frame)', () => {
    // --- Part A: 30 Simultaneous Revolute & Prismatic Kinematic Tracks (120 frames @ 60fps) ---
    const tracks: MotionTrack[] = [];
    for (let i = 0; i < 30; i++) {
      const isRevolute = i % 2 === 0;
      const axis: [number, number, number] =
        i % 3 === 0 ? [0, 0, 1] : i % 3 === 1 ? [1, 0, 0] : [0, 1, 0];
      tracks.push({
        id: `track_${i}`,
        partName: `moving_part_${i}`,
        label: isRevolute ? `Rotor ${i}` : `Actuator ${i}`,
        kind: isRevolute ? 'revolute' : 'prismatic',
        axis,
        pivot: [i * 15, (i % 5) * 12, 10],
        speed: 20 + (i % 7) * 8,
        ratio: isRevolute ? (i % 4 === 0 ? 1 : -16 / 24) : 1,
        amplitudeMm: isRevolute ? 0 : 12 + (i % 5) * 4,
        phaseDeg: (i * 18) % 360,
        enabled: true,
      });
    }

    const motionFrames = 120;
    const tMotion0 = performance.now();
    let checksum = 0;
    for (let f = 0; f < motionFrames; f++) {
      const timeSec = f / 60;
      const frame = evaluateMotionFrame(tracks, timeSec);
      const keys = Object.keys(frame);
      if (f === 0 || f === motionFrames - 1) {
        expect(keys).toHaveLength(30);
      }
      for (let i = 0; i < 30; i++) {
        const tf = frame[`moving_part_${i}`];
        checksum += tf.rotationAngleRad + tf.translation[0] + tf.translation[1] + tf.translation[2];
      }
    }
    const motionTotalMs = performance.now() - tMotion0;
    const motionAvgMs = motionTotalMs / motionFrames;

    expect(Number.isFinite(checksum)).toBe(true);
    expect(Math.abs(checksum)).toBeGreaterThan(0);

    // --- Part B: 20-Part Rigid-Body Drop, Bounce & Collision World (180 frames @ 60fps) ---
    // 10 standalone ground-drop boxes (verify clean bouncing + sleep settling) +
    // 5 stacked offset pairs = 10 colliding/tumbling boxes (stress pairwise collision + torque solver)
    const physicsParts: TessellatedPart[] = [];
    for (let i = 0; i < 10; i++) {
      const col = i % 5;
      const row = Math.floor(i / 5);
      physicsParts.push(
        makeSyntheticSphereOrBoxPart({
          kind: 'box',
          id: `rb_solo_${i}`,
          name: `rb_solo_${i}`,
          center: [col * 28, row * 28, 7],
          size: [14, 14, 14],
          segments: [2, 2, 2],
          color: '#5b8def',
        }),
      );
    }
    for (let k = 0; k < 5; k++) {
      // Base box + offset upper box in a separate spatial band (Y = 70 mm)
      physicsParts.push(
        makeSyntheticSphereOrBoxPart({
          kind: 'box',
          id: `rb_stack_base_${k}`,
          name: `rb_stack_base_${k}`,
          center: [k * 32, 70, 7],
          size: [14, 14, 14],
          segments: [2, 2, 2],
          color: '#10b981',
        }),
      );
      physicsParts.push(
        makeSyntheticSphereOrBoxPart({
          kind: 'box',
          id: `rb_stack_top_${k}`,
          name: `rb_stack_top_${k}`,
          center: [k * 32 + 2.5, 71.5, 29],
          size: [14, 14, 14],
          segments: [2, 2, 2],
          color: '#f59e0b',
        }),
      );
    }

    const world = createPhysicsWorld(physicsParts, 'al6061', {
      dropHeightMm: 30,
      gravityMmS2: 9810,
      restitution: 0.42,
      friction: 0.5,
    });

    const physicsFrames = 180;
    const dt = 1 / 60;
    let maxStepMs = 0;
    let lowestZObserved = Infinity;
    let lastTransforms = getPhysicsMotionTransforms(world);

    const tPhys0 = performance.now();
    for (let f = 0; f < physicsFrames; f++) {
      const sf0 = performance.now();
      stepPhysicsWorld(world, dt);
      lastTransforms = getPhysicsMotionTransforms(world);
      const sfMs = performance.now() - sf0;
      if (sfMs > maxStepMs) maxStepMs = sfMs;

      for (const b of world.bodies) {
        if (b.worldAabbMin[2] < lowestZObserved) {
          lowestZObserved = b.worldAabbMin[2];
        }
      }
    }
    const physTotalMs = performance.now() - tPhys0;
    const physAvgMs = physTotalMs / physicsFrames;
    const settledCount = world.bodies.filter((b) => b.sleeping).length;

    console.log(
      `[BENCH 3a] Motion (30 tracks x 120 frames): total=${motionTotalMs.toFixed(2)} ms | avg=${motionAvgMs.toFixed(4)} ms/frame (${(1000 / Math.max(motionAvgMs, 1e-4)).toFixed(0)} FPS equiv)`,
    );
    console.log(
      `[BENCH 3b] Rigid-Body Physics (20 bodies x 180 frames): total=${physTotalMs.toFixed(2)} ms | avg=${physAvgMs.toFixed(3)} ms/frame | max=${maxStepMs.toFixed(3)} ms | minZ=${lowestZObserved.toFixed(3)} mm | settled=${settledCount}/20`,
    );

    expect(motionAvgMs).toBeLessThan(1.0);
    expect(physAvgMs).toBeLessThan(8.0);
    expect(Object.keys(lastTransforms)).toHaveLength(20);

    // Zero NaNs, unit quaternions, and every body stays above floor Z >= -2 mm
    for (const body of world.bodies) {
      for (let a = 0; a < 3; a++) {
        expect(Number.isFinite(body.position[a])).toBe(true);
        expect(Number.isFinite(body.velocity[a])).toBe(true);
        expect(Number.isFinite(body.angularVelocity[a])).toBe(true);
      }
      const qNorm = Math.hypot(
        body.quaternion[0],
        body.quaternion[1],
        body.quaternion[2],
        body.quaternion[3],
      );
      expect(qNorm).toBeCloseTo(1.0, 4);
      expect(body.worldAabbMin[2]).toBeGreaterThanOrEqual(-2.0);
      expect(body.position[2]).toBeGreaterThanOrEqual(-2.0);
    }
    expect(lowestZObserved).toBeGreaterThanOrEqual(-2.0);
  });

  // --------------------------------------------------------------------------
  // Benchmark 4 — High-Poly Structural FEA Stress Heatmap (30,000 Vertices)
  // --------------------------------------------------------------------------
  it('Benchmark 4: 30,000-vertex (60,000-triangle) cantilever beam FEA stress heatmap completes in < 250 ms', () => {
    const hiResBeam = makeHighPolyHollowBeamPart({
      id: 'hires_cantilever_beam',
      name: 'hires_cantilever_beam',
      lengthX: 120,
      widthY: 24,
      heightZ: 18,
      wallMm: 3,
      outerSteps: 240,
      capSteps: 10,
      sideSteps: 15,
    });

    const vertCount = hiResBeam.positions.length / 3;
    const triCount = hiResBeam.indices.length / 3;
    expect(vertCount).toBe(30_000);
    expect(triCount).toBe(60_000);

    // Confirm synthetic hollow beam is watertight with exact analytical volume
    const massCheck = computeMeshMassProperties(hiResBeam);
    expect(massCheck.usedFallback).toBe(false);
    expect(massCheck.volumeMm3).toBeCloseTo(hiResBeam.volumeMm3, 0);

    const t0 = performance.now();
    const stressReport = analyzeStructuralStress([hiResBeam], {
      materialId: 'al6061',
      loadNewtons: 450,
      loadDirection: '-Z',
      fixedSupport: 'left',
    });
    const elapsedMs = performance.now() - t0;

    const colors = stressReport.vertexColors[hiResBeam.name];
    expect(colors).toBeInstanceOf(Float32Array);
    expect(colors.length).toBe(90_000);

    let minRgb = Infinity;
    let maxRgb = -Infinity;
    for (let i = 0; i < colors.length; i++) {
      const c = colors[i];
      expect(Number.isFinite(c)).toBe(true);
      if (c < minRgb) minRgb = c;
      if (c > maxRgb) maxRgb = c;
    }

    console.log(
      `[BENCH 4] Structural FEA Heatmap (30,000 verts / 60,000 tris): ${elapsedMs.toFixed(2)} ms | peakStress=${stressReport.peakStressMPa.toFixed(2)} MPa | deflection=${stressReport.maxDeflectionMm.toFixed(4)} mm | SF=${stressReport.minSafetyFactor.toFixed(2)} (${stressReport.verdict})`,
    );

    // Verify cantilever root (x ≈ 0, high bending stress -> warm/red) vs free tip (x ≈ L -> cool/blue)
    let rootRedSum = 0;
    let rootCount = 0;
    let tipRedSum = 0;
    let tipCount = 0;
    for (let v = 0; v < vertCount; v++) {
      const x = hiResBeam.positions[v * 3];
      const rCol = colors[v * 3];
      if (x <= 5) {
        rootRedSum += rCol;
        rootCount++;
      } else if (x >= 115) {
        tipRedSum += rCol;
        tipCount++;
      }
    }
    expect(rootCount).toBeGreaterThan(0);
    expect(tipCount).toBeGreaterThan(0);
    expect(rootRedSum / rootCount).toBeGreaterThan(tipRedSum / tipCount);

    expect(minRgb).toBeGreaterThanOrEqual(0);
    expect(maxRgb).toBeLessThanOrEqual(1);
    expect(Number.isFinite(stressReport.peakStressMPa)).toBe(true);
    expect(stressReport.peakStressMPa).toBeGreaterThan(0);
    expect(Number.isFinite(stressReport.maxDeflectionMm)).toBe(true);
    expect(stressReport.maxDeflectionMm).toBeGreaterThan(0);
    expect(Number.isFinite(stressReport.minSafetyFactor)).toBe(true);
    expect(stressReport.minSafetyFactor).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(250);
  });

  // --------------------------------------------------------------------------
  // Benchmark 5 — Extreme 2D Constraint Solver Stress (16 Shapes, 38 Coupled Constraints)
  // --------------------------------------------------------------------------
  it('Benchmark 5: 16-shape (rect+circle+polyline+slot) 38-constraint coupled LM solve converges < 0.05 mm in < 100 ms', () => {
    // 16 perturbed shapes covering all 4 SketchShape kinds: 4 rects, 5 circles, 4 polylines, 3 slots
    const shapes: SketchShape[] = [
      // 4 Rectangles
      { id: 'r1', kind: 'rect', cx: 2.4, cy: -1.8, w: 75.5, h: 47.2 },
      { id: 'r2', kind: 'rect', cx: 58.0, cy: 3.1, w: 21.3, h: 18.4 },
      { id: 'r3', kind: 'rect', cx: -55.0, cy: -2.2, w: 26.2, h: 14.5 },
      { id: 'r4', kind: 'rect', cx: 2.8, cy: 42.5, w: 31.0, h: 14.0 },
      // 5 Circles
      { id: 'c1', kind: 'circle', cx: 3.6, cy: -2.5, r: 9.4 },
      { id: 'c2', kind: 'circle', cx: -2.7, cy: 3.3, r: 19.6 },
      { id: 'c3', kind: 'circle', cx: 54.8, cy: 5.2, r: 5.4 },
      { id: 'c4', kind: 'circle', cx: -51.7, cy: -4.1, r: 3.7 },
      { id: 'c5', kind: 'circle', cx: 6.1, cy: 44.3, r: 5.9 },
      // 4 Polylines (perturbed away from orthogonal/aligned targets)
      {
        id: 'p1',
        kind: 'polyline',
        points: [
          [41.8, -26.4],
          [58.5, -23.1],
          [56.0, -6.8],
          [41.0, -8.9],
        ],
        closed: false,
      },
      {
        id: 'p2',
        kind: 'polyline',
        points: [
          [-41.5, 23.2],
          [-14.2, 26.8],
          [-16.9, 43.4],
        ],
        closed: false,
      },
      {
        id: 'p3',
        kind: 'polyline',
        points: [
          [12.0, -32.0],
          [34.2, -36.1],
          [38.1, -17.5],
        ],
        closed: false,
      },
      {
        id: 'p4',
        kind: 'polyline',
        points: [
          [-32.0, -34.0],
          [-9.5, -30.8],
          [-11.8, -13.2],
        ],
        closed: false,
      },
      // 3 Slots
      { id: 's1', kind: 'slot', cx: 2.7, cy: -1.9, length: 27.6, width: 7.1 },
      { id: 's2', kind: 'slot', cx: 4.5, cy: 40.2, length: 17.8, width: 6.4 },
      { id: 's3', kind: 'slot', cx: -35.0, cy: 40.0, length: 22.4, width: 5.9 },
    ];

    // 38 coupled independent constraints spanning EVERY constraint kind:
    // fix_origin, horizontal, vertical, equal, concentric, coincident, distance, radius, parallel, perpendicular
    const constraints: SketchConstraint[] = [
      // Core housing r1 + concentric bore c1 + boss c2 + slot s1
      { id: 'k01', kind: 'fix_origin', shapeId: 'r1' },
      { id: 'k02', kind: 'distance', shapeId: 'r1', axis: 'w', valueMm: 80 },
      { id: 'k03', kind: 'distance', shapeId: 'r1', axis: 'h', valueMm: 50 },
      { id: 'k04', kind: 'concentric', shapeAId: 'c1', shapeBId: 'r1' },
      { id: 'k05', kind: 'radius', shapeId: 'c1', valueMm: 12 },
      { id: 'k06', kind: 'concentric', shapeAId: 'c2', shapeBId: 'c1' },
      { id: 'k07', kind: 'radius', shapeId: 'c2', valueMm: 18 },
      { id: 'k08', kind: 'concentric', shapeAId: 's1', shapeBId: 'c1' },
      { id: 'k09', kind: 'distance', shapeId: 's1', axis: 'w', valueMm: 30 },
      { id: 'k10', kind: 'radius', shapeId: 's1', valueMm: 4 },
      // Mounting pads r2, r3 + concentric bolt holes c3, c4, c5
      { id: 'k11', kind: 'distance', shapeId: 'r3', axis: 'w', valueMm: 24 },
      { id: 'k12', kind: 'distance', shapeId: 'r3', axis: 'h', valueMm: 16 },
      { id: 'k13', kind: 'equal', shapeAId: 'r2', shapeBId: 'r3' },
      { id: 'k14', kind: 'concentric', shapeAId: 'c3', shapeBId: 'r2' },
      { id: 'k15', kind: 'concentric', shapeAId: 'c4', shapeBId: 'r3' },
      { id: 'k16', kind: 'radius', shapeId: 'c4', valueMm: 4.5 },
      { id: 'k17', kind: 'equal', shapeAId: 'c3', shapeBId: 'c4' },
      { id: 'k18', kind: 'concentric', shapeAId: 'c5', shapeBId: 'r4' },
      { id: 'k19', kind: 'equal', shapeAId: 'c5', shapeBId: 'c4' },
      // Top slide slots s2, s3
      { id: 'k20', kind: 'concentric', shapeAId: 's2', shapeBId: 'r4' },
      { id: 'k21', kind: 'distance', shapeId: 's3', axis: 'w', valueMm: 20 },
      { id: 'k22', kind: 'radius', shapeId: 's3', valueMm: 3.5 },
      { id: 'k23', kind: 'equal', shapeAId: 's2', shapeBId: 's3' },
      // Polyline p1 coupled to r1 corner 1 (+40, -25)
      { id: 'k24', kind: 'coincident', shapeAId: 'p1', vertexA: 0, shapeBId: 'r1', vertexB: 1 },
      { id: 'k25', kind: 'horizontal', shapeId: 'p1', segIndex: 0 },
      { id: 'k26', kind: 'distance', shapeId: 'p1', segIndex: 0, valueMm: 20 },
      { id: 'k27', kind: 'vertical', shapeId: 'p1', segIndex: 1 },
      { id: 'k28', kind: 'parallel', shapeAId: 'p1', segA: 2, shapeBId: 'p1', segB: 0 },
      // Polyline p2 coupled to r1 corner 3 (-40, +25) and equal length to p1 seg 0
      { id: 'k29', kind: 'coincident', shapeAId: 'p2', vertexA: 0, shapeBId: 'r1', vertexB: 3 },
      { id: 'k30', kind: 'horizontal', shapeId: 'p2', segIndex: 0 },
      { id: 'k31', kind: 'perpendicular', shapeAId: 'p2', segA: 1, shapeBId: 'p2', segB: 0 },
      { id: 'k32', kind: 'equal', shapeAId: 'p2', segA: 1, shapeBId: 'p1', segB: 0 },
      // Coupled strut pair p3 <-> p4 (parallel, perpendicular, equal, horizontal, vertical, distance)
      { id: 'k33', kind: 'horizontal', shapeId: 'p4', segIndex: 0 },
      { id: 'k34', kind: 'vertical', shapeId: 'p4', segIndex: 1 },
      { id: 'k35', kind: 'parallel', shapeAId: 'p3', segA: 0, shapeBId: 'p4', segB: 0 },
      { id: 'k36', kind: 'perpendicular', shapeAId: 'p3', segA: 1, shapeBId: 'p3', segB: 0 },
      { id: 'k37', kind: 'distance', shapeId: 'p3', segIndex: 0, valueMm: 25 },
      { id: 'k38', kind: 'equal', shapeAId: 'p3', segA: 1, shapeBId: 'p4', segB: 1 },
    ];

    expect(shapes).toHaveLength(16);
    expect(constraints.length).toBeGreaterThanOrEqual(24);

    const t0 = performance.now();
    const res = solveSketchConstraints(shapes, constraints, {
      maxIterations: 60,
      tolerance: 1e-4,
    });
    const elapsedMs = performance.now() - t0;

    console.log(
      `[BENCH 5] 2D Constraint Solver (16 shapes, ${constraints.length} coupled constraints): ${elapsedMs.toFixed(2)} ms | iters=${res.iterations} | maxResidual=${res.maxResidual.toExponential(3)} | dof=${res.dof} | status=${res.status}`,
    );

    expect(res.converged).toBe(true);
    expect(res.maxResidual).toBeLessThan(0.05);
    expect(res.violatedIds).toHaveLength(0);
    expect(elapsedMs).toBeLessThan(100);

    // Spot-check geometric convergence on coupled shapes
    const byId = new Map(res.shapes.map((s) => [s.id, s]));
    const r1 = byId.get('r1')!;
    const r2 = byId.get('r2')!;
    const c1 = byId.get('c1')!;
    const c5 = byId.get('c5')!;
    const s2 = byId.get('s2')!;
    const p1 = byId.get('p1')!;
    if (r1.kind === 'rect') {
      expect(r1.cx).toBeCloseTo(0, 3);
      expect(r1.cy).toBeCloseTo(0, 3);
      expect(r1.w).toBeCloseTo(80, 3);
      expect(r1.h).toBeCloseTo(50, 3);
    }
    if (r2.kind === 'rect') {
      expect(r2.w).toBeCloseTo(24, 3);
      expect(r2.h).toBeCloseTo(16, 3);
    }
    if (c1.kind === 'circle') {
      expect(c1.cx).toBeCloseTo(0, 3);
      expect(c1.cy).toBeCloseTo(0, 3);
      expect(c1.r).toBeCloseTo(12, 3);
    }
    if (c5.kind === 'circle') {
      expect(c5.r).toBeCloseTo(4.5, 3);
    }
    if (s2.kind === 'slot') {
      expect(s2.length).toBeCloseTo(20, 3);
      expect(s2.width).toBeCloseTo(7, 3);
    }
    if (p1.kind === 'polyline') {
      expect(p1.points[0][0]).toBeCloseTo(40, 3);
      expect(p1.points[0][1]).toBeCloseTo(-25, 3);
      expect(p1.points[1][1]).toBeCloseTo(p1.points[0][1], 3);
      expect(Math.hypot(p1.points[1][0] - p1.points[0][0], p1.points[1][1] - p1.points[0][1])).toBeCloseTo(
        20,
        3,
      );
    }
  });

  // --------------------------------------------------------------------------
  // Benchmark 6 — Mega-Assembly Multi-Format Export Pipeline (20-Part Assembly)
  // --------------------------------------------------------------------------
  it('Benchmark 6: 20-part multi-format batch export (3MF + SVG + DXF + A4 ISO Blueprint + BOM + 500-line share link + multi-file + flat-pattern) completes in < 800 ms', async () => {
    const palette = ['#5b8def', '#38bdf8', '#f59e0b', '#10b981', '#a78bfa', '#fb7185'];
    const parts: TessellatedPart[] = [];
    for (let i = 0; i < 20; i++) {
      const col = i % 5;
      const row = Math.floor(i / 5);
      parts.push(
        makeSyntheticSphereOrBoxPart({
          kind: 'box',
          id: `asm_part_${i + 1}`,
          name: `Module_${String(i + 1).padStart(2, '0')}`,
          center: [col * 28, row * 24, 6 + (i % 3) * 4],
          size: [18 + (i % 4) * 2, 14 + (i % 3) * 2, 10 + (i % 5) * 2],
          segments: [6, 5, 5], // 340 tris/part => 6,800 tris across 20 parts
          color: palette[i % palette.length],
        }),
      );
    }

    // Build a realistic 500+ line multi-module .forma project & sheet-metal source
    const projectFiles: Record<string, string> = {};
    const mainLines: string[] = [
      '// Forma Industrial 20-Module Parametric Mega-Assembly (500+ lines)',
      'param global_scale = 1.0 [0.5..2.0]',
      'param wall_t       = 2.0mm [1.2mm..4mm]',
      'param bolt_d       = 4.2mm [3mm..8mm]',
    ];
    for (let m = 1; m <= 5; m++) {
      mainLines.push(`import "./sub/module_${m}.forma" as mod${m}`);
      const subLines = [
        `// Sub-assembly module ${m}`,
        `param m${m}_w = ${30 + m * 4}mm`,
        `param m${m}_h = ${12 + m * 2}mm`,
        `fn helper_rib_${m}(len, thick) { box(len, thick, 8mm) }`,
        `part sub_body_${m} = box(m${m}_w, 24mm, m${m}_h) |> fillet(edges: vertical, r: 2mm)`,
      ];
      projectFiles[`sub/module_${m}.forma`] = subLines.join('\n');
    }
    mainLines.push(
      'let tray_blank = sheet_metal(thickness: 2mm, base_w: 80mm, base_d: 50mm, flange_h: 18mm, sides: "tray")',
      'part sheet_chassis = tray_blank |> color("#38bdf8")',
    );
    // Pad out with realistic parametric part definitions to exceed 500 lines
    for (let i = 1; i <= 125; i++) {
      mainLines.push(`// Feature block #${i}: structural rib and fastener boss station`);
      mainLines.push(`let station_x_${i} = ${(i * 12.5).toFixed(1)}mm * global_scale`);
      mainLines.push(`let station_y_${i} = ${((i % 8) * 14).toFixed(1)}mm`);
      mainLines.push(
        `let boss_${i} = cylinder(d: bolt_d + 4mm, h: 8mm) |> translate(x: station_x_${i}, y: station_y_${i})`,
      );
    }
    const largeFormaSource = mainLines.join('\n');
    projectFiles['main.forma'] = largeFormaSource;
    expect(largeFormaSource.split('\n').length).toBeGreaterThanOrEqual(500);

    const dfmReport = analyzeDfm(parts, 'al6061');

    const tBatch0 = performance.now();

    const t3mf0 = performance.now();
    const res3mf = exportPartsTo3MF(parts, 'mega-assembly-20');
    const ms3mf = performance.now() - t3mf0;

    const tSvg0 = performance.now();
    const resSvg = exportPartsToSVG(parts, 'top', 'mega-assembly-20');
    const msSvg = performance.now() - tSvg0;

    const tDxf0 = performance.now();
    const resDxf = exportPartsToDXF(parts, 'top', 'mega-assembly-20');
    const msDxf = performance.now() - tDxf0;

    const tSheet0 = performance.now();
    const resSheet = generateDrawingSheet(parts, {
      title: 'Mega Assembly 20-Part',
      theme: 'blueprint',
      dfmReport,
      dateStr: '2026-12-29',
      documentNumber: 'FORMA-MEGA-020',
    });
    const msSheet = performance.now() - tSheet0;

    const tShare0 = performance.now();
    const shareToken = await encodeFormaCodeToToken(largeFormaSource);
    const decodedSource = await decodeFormaTokenToCode(shareToken);
    const msShare = performance.now() - tShare0;

    const tMulti0 = performance.now();
    const resolvedProject = resolveProjectImports('main.forma', projectFiles);
    const detectedSheetMetal = detectSheetMetalParts(largeFormaSource);
    const flatSvg = exportFlatPatternSVG(detectedSheetMetal[0].flatPattern, detectedSheetMetal[0].partName);
    const flatDxf = exportFlatPatternDXF(detectedSheetMetal[0].flatPattern, detectedSheetMetal[0].partName);
    const msExtras = performance.now() - tMulti0;

    const totalBatchMs = performance.now() - tBatch0;

    console.log(
      `[BENCH 6] 20-Part Export Pipeline: total=${totalBatchMs.toFixed(2)} ms | 3MF=${ms3mf.toFixed(2)}ms (${(res3mf.data.byteLength / 1024).toFixed(1)}KB) | SVG=${msSvg.toFixed(2)}ms | DXF=${msDxf.toFixed(2)}ms | DrawingSheet=${msSheet.toFixed(2)}ms | ShareLink=${msShare.toFixed(2)}ms (${largeFormaSource.length}B->${shareToken.length}B) | MultiFile+FlatPattern=${msExtras.toFixed(2)}ms`,
    );

    // 1. Validate 3MF OPC ZIP & XML
    expect(res3mf.filename).toBe('mega-assembly-20.3mf');
    const zipEntries = validateStoredZip(res3mf.data);
    expect(zipEntries.has('[Content_Types].xml')).toBe(true);
    expect(zipEntries.has('_rels/.rels')).toBe(true);
    expect(zipEntries.has('3D/3dmodel.model')).toBe(true);
    const modelXml = zipEntries.get('3D/3dmodel.model')!.text;
    expect(modelXml).toContain('<model unit="millimeter"');
    expect((modelXml.match(/<object /g) ?? []).length).toBe(20);
    expect((modelXml.match(/<item /g) ?? []).length).toBe(20);

    // 2. Validate 2D SVG
    const svgText = TEXT_DECODER.decode(resSvg.data);
    expect(svgText).toContain('<?xml version="1.0"');
    expect(svgText).toContain('<svg ');
    expect(svgText).toContain('</svg>');
    expect((svgText.match(/<line /g) ?? []).length).toBeGreaterThanOrEqual(80);

    // 3. Validate 2D DXF
    const dxfText = TEXT_DECODER.decode(resDxf.data);
    expect(dxfText).toContain('AC1009');
    expect(dxfText).toContain('$INSUNITS');
    expect(dxfText).toContain('ENTITIES');
    expect(dxfText).toContain('\nLINE\n');
    expect(dxfText.trim().endsWith('EOF')).toBe(true);

    // 4. Validate A4 ISO Blueprint Drawing Sheet + BOM
    expect(resSheet.svg).toContain('width="297mm" height="210mm"');
    expect(resSheet.svg).toContain('id="view-top"');
    expect(resSheet.svg).toContain('id="view-front"');
    expect(resSheet.svg).toContain('id="view-right"');
    expect(resSheet.svg).toContain('id="view-isometric"');
    expect(resSheet.svg).toContain('BILL OF MATERIALS');
    expect(resSheet.svg).toContain('FORMA-MEGA-020');

    // 5. Validate ShareLink round-trip
    expect(shareToken.length).toBeGreaterThan(20);
    expect(decodedSource).toBe(largeFormaSource);

    // 6. Validate multi-file import resolution & flat pattern exports
    expect(resolvedProject.diagnostics.filter((d) => d.severity === 'error')).toHaveLength(0);
    expect(resolvedProject.resolvedFiles).toHaveLength(6);
    expect(detectedSheetMetal.length).toBeGreaterThanOrEqual(1);
    expect(flatSvg.svg).toContain('<svg ');
    expect(flatDxf.dxf).toContain('CUT_OUTLINE');
    expect(flatDxf.dxf).toContain('BEND_LINES');

    expect(totalBatchMs).toBeLessThan(800);
  });

  // --------------------------------------------------------------------------
  // Benchmark 7 — Real OpenCASCADE WASM Incremental Build Cache Speedup
  // --------------------------------------------------------------------------
  it('Benchmark 7: Real OCCT WASM 6-part mechanical assembly hot incremental rebuild hits cache and runs strictly faster than cold build', () => {
    const buildAssemblyCode = (filletRadiusMm: number) => `
// 6-Part Mechanical Assembly: Spur Gear + 2 Bearings + 2 Bolts + Mounting Plate
param plate_fillet = ${filletRadiusMm}mm [0.5mm..3.5mm]

part drive_gear = spur_gear(teeth: 20, module: 2mm, thickness: 8mm, bore_d: 8mm)
  |> translate(z: 10mm)
  |> color("#4f8ef7")

part bearing_main = bearing("608")
  |> translate(z: 0mm)
  |> color("#94a3b8")

part bearing_idler = bearing("625")
  |> translate(x: 34mm, z: 0mm)
  |> color("#cbd5e1")

part bolt_m5 = hex_bolt("M5", length: 16mm)
  |> translate(x: -24mm, y: 18mm, z: 8mm)
  |> color("#60a5fa")

part bolt_m6 = hex_bolt("M6", length: 18mm)
  |> translate(x: -24mm, y: -18mm, z: 8mm)
  |> color("#38bdf8")

part mounting_plate = box(86mm, 54mm, 8mm)
  |> translate(x: 12mm)
  |> cut(cylinder(d: 22.2mm, h: 12mm) |> translate(z: -2mm))
  |> cut(cylinder(d: 16.2mm, h: 12mm) |> translate(x: 34mm, z: -2mm))
  |> fillet(edges: vertical, r: 6mm)
  |> fillet(edges: top, r: plate_fillet)
  |> color("#475569")
`;

    const cache = new FormaBuildCache();
    let coldRes: ReturnType<typeof evaluateProgram> | null = null;
    let hotRes: ReturnType<typeof evaluateProgram> | null = null;

    try {
      const tCold0 = performance.now();
      coldRes = evaluateProgram(buildAssemblyCode(1.0), { useCache: true, cache });
      const coldWallMs = performance.now() - tCold0;

      const coldErrors = coldRes.diagnostics.filter((d) => d.severity === 'error');
      expect(coldErrors).toEqual([]);
      expect(coldRes.parts).toHaveLength(6);

      const tHot0 = performance.now();
      hotRes = evaluateProgram(buildAssemblyCode(1.8), { useCache: true, cache });
      const hotWallMs = performance.now() - tHot0;

      const hotErrors = hotRes.diagnostics.filter((d) => d.severity === 'error');
      expect(hotErrors).toEqual([]);
      expect(hotRes.parts).toHaveLength(6);

      const coldPlate = coldRes.parts.find((p) => p.name === 'mounting_plate')!;
      const hotPlate = hotRes.parts.find((p) => p.name === 'mounting_plate')!;
      expect(coldPlate).toBeDefined();
      expect(hotPlate).toBeDefined();
      // Larger fillet removes slightly more corner volume from mounting_plate
      expect(hotPlate.volumeMm3).toBeLessThan(coldPlate.volumeMm3);

      // Unchanged upstream parts retain identical volume
      const coldGear = coldRes.parts.find((p) => p.name === 'drive_gear')!;
      const hotGear = hotRes.parts.find((p) => p.name === 'drive_gear')!;
      expect(hotGear.volumeMm3).toBeCloseTo(coldGear.volumeMm3, 2);

      const speedup = coldWallMs / Math.max(hotWallMs, 0.01);

      console.log(
        `[BENCH 7] OCCT WASM Incremental Cache (6-part mech assembly, ${coldRes.stats.triangleCount} tris): cold=${coldWallMs.toFixed(1)} ms (eval=${coldRes.stats.evalMs}ms, tess=${coldRes.stats.tessellateMs}ms, hits=${coldRes.stats.cacheHits}) -> hot=${hotWallMs.toFixed(1)} ms (eval=${hotRes.stats.evalMs}ms, tess=${hotRes.stats.tessellateMs}ms, hits=${hotRes.stats.cacheHits}) | speedup=${speedup.toFixed(2)}x`,
      );

      expect(hotRes.stats.cacheHits).toBeGreaterThan(0);
      expect(hotWallMs).toBeLessThan(coldWallMs);
      expect(hotRes.stats.totalMs).toBeLessThan(coldRes.stats.totalMs);
    } finally {
      if (coldRes) cleanupRawParts(coldRes.rawParts);
      if (hotRes) cleanupRawParts(hotRes.rawParts);
      cache.clear();
    }
  }, 60_000);
});
