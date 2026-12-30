/**
 * Forma CAD — Closed-Form Classical Mechanics, FEA & Physics Accuracy Audit Suite
 *
 * Benchmarks every Forma numerical solver against exact analytical textbook solutions:
 *  - Roark's Formulas for Stress and Strain (uniaxial bar, cantilever bending, annular tube, I = bh³/12)
 *  - Timoshenko & Goodier Theory of Elasticity (shear-corrected beam bending, 3D Poisson effects, linear superposition)
 *  - Divergence Theorem / Exact Polyhedral Mass Properties (signed-tetrahedron volume, surface area, mixed-material COM)
 *  - Newtonian Rigid-Body Dynamics (free-fall kinematics, coefficient of restitution, static tip-over, Coulomb inclined plane)
 *  - Involute Spur-Gear Train Kinematics (exact pitch-circle velocity ratios, zero drift over 1000 revolutions)
 *  - Computational Geometry / BVH Exactness (wall-thickness ray casting, sphere-sphere gap & penetration, overhang trigonometry)
 *
 * Prints a consolidated Classical Mechanics Accuracy Audit Table on completion.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { analyzeDfm, analyzeOverhangs, computeMeshMassProperties } from '../../analysis/dfm';
import { solveVoxelFem } from '../../analysis/femSolver';
import { analyzeAssemblyClearance } from '../../analysis/interference';
import { MATERIALS } from '../../analysis/materials';
import { analyzeStructuralStress } from '../../analysis/stress';
import { analyzeWallThickness } from '../../analysis/wallThickness';
import type { TessellatedPart } from '../../kernel/types';
import {
  autoDetectMechanism,
  evaluateMotionFrame,
  summarizeGearTrain,
} from '../../sim/motion';
import {
  computeStabilityReport,
  createPhysicsWorld,
  stepPhysicsWorld,
} from '../../sim/physics';

// ============================================================================
// Audit Table Recorder
// ============================================================================

interface AuditRow {
  benchmark: string;
  analytical: string;
  measured: string;
  errorPct: number | null;
  errorLabel: string;
  verdict: 'PASS' | 'WARN' | 'FLAG';
  note?: string;
}

const auditRows: AuditRow[] = [];
const flaggedDiscrepancies: string[] = [];

function recordAudit(row: AuditRow): void {
  auditRows.push(row);
  if (row.verdict === 'FLAG' && row.note) {
    flaggedDiscrepancies.push(`[${row.benchmark}] ${row.note}`);
  }
}

function relErrorPct(measured: number, analytical: number): number {
  if (Math.abs(analytical) < 1e-12) {
    return Math.abs(measured - analytical) * 100;
  }
  return (Math.abs(measured - analytical) / Math.abs(analytical)) * 100;
}

function padRight(s: string, len: number): string {
  return s.length >= len ? s.slice(0, len) : s + ' '.repeat(len - s.length);
}

function padLeft(s: string, len: number): string {
  return s.length >= len ? s.slice(0, len) : ' '.repeat(len - s.length) + s;
}

function printAuditTable(): void {
  const c1 = 54;
  const c2 = 17;
  const c3 = 22;
  const c4 = 11;
  const c5 = 7;
  const width = c1 + c2 + c3 + c4 + c5 + 12;
  const doubleBar = '='.repeat(width);
  const singleBar = '-'.repeat(width);

  const lines: string[] = [
    '',
    doubleBar,
    'FORMA CAD — CLASSICAL MECHANICS & FEA ACCURACY AUDIT TABLE',
    doubleBar,
    `${padRight('Benchmark', c1)} | ${padLeft('Analytical', c2)} | ${padLeft('Forma Measured', c3)} | ${padLeft('Error %', c4)} | ${padRight('Verdict', c5)}`,
    singleBar,
  ];

  for (const r of auditRows) {
    lines.push(
      `${padRight(r.benchmark, c1)} | ${padLeft(r.analytical, c2)} | ${padLeft(r.measured, c3)} | ${padLeft(r.errorLabel, c4)} | ${padRight(r.verdict, c5)}`,
    );
  }

  const passCount = auditRows.filter((r) => r.verdict === 'PASS').length;
  const warnCount = auditRows.filter((r) => r.verdict === 'WARN').length;
  const flagCount = auditRows.filter((r) => r.verdict === 'FLAG').length;

  lines.push(singleBar);
  lines.push(
    `Total Metrics Audited: ${auditRows.length}  |  PASS: ${passCount}  |  WARN: ${warnCount}  |  FLAG: ${flagCount}`,
  );

  if (flaggedDiscrepancies.length > 0) {
    lines.push(singleBar);
    lines.push('FLAGGED PHYSICS / NUMERICAL DISCREPANCIES:');
    for (const d of flaggedDiscrepancies) {
      lines.push(`  * ${d}`);
    }
  }
  lines.push(doubleBar);
  lines.push('');

  console.log(lines.join('\n'));
}

// ============================================================================
// High-Precision Watertight Synthetic Mesh Generators
// ============================================================================

type Vec3 = [number, number, number];

class WatertightMeshBuilder {
  private pos: number[] = [];
  private norm: number[] = [];
  private idx: number[] = [];
  private faceIds: number[] = [];

  addQuad(
    a: Vec3,
    b: Vec3,
    c: Vec3,
    d: Vec3,
    outwardNormal: Vec3,
    faceId = 0,
  ): void {
    const nLen = Math.hypot(outwardNormal[0], outwardNormal[1], outwardNormal[2]) || 1;
    const nx = outwardNormal[0] / nLen;
    const ny = outwardNormal[1] / nLen;
    const nz = outwardNormal[2] / nLen;

    const e1x = b[0] - a[0];
    const e1y = b[1] - a[1];
    const e1z = b[2] - a[2];
    const e2x = c[0] - a[0];
    const e2y = c[1] - a[1];
    const e2z = c[2] - a[2];
    const crx = e1y * e2z - e1z * e2y;
    const cry = e1z * e2x - e1x * e2z;
    const crz = e1x * e2y - e1y * e2x;
    const flip = crx * nx + cry * ny + crz * nz < 0;

    const base = this.pos.length / 3;
    for (const v of [a, b, c, d]) {
      this.pos.push(v[0], v[1], v[2]);
      this.norm.push(nx, ny, nz);
    }
    if (flip) {
      this.idx.push(base, base + 2, base + 1, base, base + 3, base + 2);
    } else {
      this.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
    this.faceIds.push(faceId, faceId);
  }

  addQuadSmoothNormals(
    a: Vec3,
    b: Vec3,
    c: Vec3,
    d: Vec3,
    na: Vec3,
    nb: Vec3,
    nc: Vec3,
    nd: Vec3,
    refNormal: Vec3,
    faceId = 0,
  ): void {
    const e1x = b[0] - a[0];
    const e1y = b[1] - a[1];
    const e1z = b[2] - a[2];
    const e2x = c[0] - a[0];
    const e2y = c[1] - a[1];
    const e2z = c[2] - a[2];
    const crx = e1y * e2z - e1z * e2y;
    const cry = e1z * e2x - e1x * e2z;
    const crz = e1x * e2y - e1y * e2x;
    const flip = crx * refNormal[0] + cry * refNormal[1] + crz * refNormal[2] < 0;

    const base = this.pos.length / 3;
    const verts: Vec3[] = [a, b, c, d];
    const norms: Vec3[] = [na, nb, nc, nd];
    for (let i = 0; i < 4; i++) {
      this.pos.push(verts[i][0], verts[i][1], verts[i][2]);
      const n = norms[i];
      const len = Math.hypot(n[0], n[1], n[2]) || 1;
      this.norm.push(n[0] / len, n[1] / len, n[2] / len);
    }
    if (flip) {
      this.idx.push(base, base + 2, base + 1, base, base + 3, base + 2);
    } else {
      this.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
    this.faceIds.push(faceId, faceId);
  }

  addSubdividedQuad(
    origin: Vec3,
    uAxis: Vec3,
    vAxis: Vec3,
    outwardNormal: Vec3,
    uSegs: number,
    vSegs: number,
    faceId = 0,
  ): void {
    const nLen = Math.hypot(outwardNormal[0], outwardNormal[1], outwardNormal[2]) || 1;
    const nx = outwardNormal[0] / nLen;
    const ny = outwardNormal[1] / nLen;
    const nz = outwardNormal[2] / nLen;

    const crx = uAxis[1] * vAxis[2] - uAxis[2] * vAxis[1];
    const cry = uAxis[2] * vAxis[0] - uAxis[0] * vAxis[2];
    const crz = uAxis[0] * vAxis[1] - uAxis[1] * vAxis[0];
    const flip = crx * nx + cry * ny + crz * nz < 0;

    const base = this.pos.length / 3;
    const stride = uSegs + 1;
    for (let iv = 0; iv <= vSegs; iv++) {
      const tv = iv / vSegs;
      for (let iu = 0; iu <= uSegs; iu++) {
        const tu = iu / uSegs;
        this.pos.push(
          origin[0] + uAxis[0] * tu + vAxis[0] * tv,
          origin[1] + uAxis[1] * tu + vAxis[1] * tv,
          origin[2] + uAxis[2] * tu + vAxis[2] * tv,
        );
        this.norm.push(nx, ny, nz);
      }
    }

    for (let iv = 0; iv < vSegs; iv++) {
      for (let iu = 0; iu < uSegs; iu++) {
        const i00 = base + iv * stride + iu;
        const i10 = i00 + 1;
        const i01 = i00 + stride;
        const i11 = i01 + 1;
        if (flip) {
          this.idx.push(i00, i11, i10, i00, i01, i11);
        } else {
          this.idx.push(i00, i10, i11, i00, i11, i01);
        }
        this.faceIds.push(faceId, faceId);
      }
    }
  }

  addBoxSurface(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    invertNormals = false,
    segsX = 4,
    segsY = 4,
    segsZ = 4,
    faceIdOffset = 0,
  ): void {
    const s = invertNormals ? -1 : 1;
    const dx = x1 - x0;
    const dy = y1 - y0;
    const dz = z1 - z0;

    this.addSubdividedQuad([x0, y0, z0], [0, dy, 0], [0, 0, dz], [-s, 0, 0], segsY, segsZ, faceIdOffset + 0);
    this.addSubdividedQuad([x1, y0, z0], [0, dy, 0], [0, 0, dz], [s, 0, 0], segsY, segsZ, faceIdOffset + 1);
    this.addSubdividedQuad([x0, y0, z0], [dx, 0, 0], [0, 0, dz], [0, -s, 0], segsX, segsZ, faceIdOffset + 2);
    this.addSubdividedQuad([x0, y1, z0], [dx, 0, 0], [0, 0, dz], [0, s, 0], segsX, segsZ, faceIdOffset + 3);
    this.addSubdividedQuad([x0, y0, z0], [dx, 0, 0], [0, dy, 0], [0, 0, -s], segsX, segsY, faceIdOffset + 4);
    this.addSubdividedQuad([x0, y0, z1], [dx, 0, 0], [0, dy, 0], [0, 0, s], segsX, segsY, faceIdOffset + 5);
  }

  build(name: string, options?: { id?: string; material?: string; zeroMetaFallback?: boolean }): TessellatedPart {
    const positions = new Float32Array(this.pos);
    const normals = new Float32Array(this.norm);
    const indices = new Uint32Array(this.idx);
    const triangleFaceIds = new Int32Array(this.faceIds);

    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < positions.length; i += 3) {
      const x = positions[i];
      const y = positions[i + 1];
      const z = positions[i + 2];
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
    if (!Number.isFinite(minX)) {
      minX = minY = minZ = 0;
      maxX = maxY = maxZ = 0;
    }

    const sx = maxX - minX;
    const sy = maxY - minY;
    const sz = maxZ - minZ;

    return {
      id: options?.id ?? `part-${name}`,
      name,
      color: '#5b8def',
      opacity: 1,
      material: options?.material,
      positions,
      normals,
      indices,
      triangleFaceIds,
      faces: [],
      edges: [],
      bbox: {
        min: [minX, minY, minZ],
        max: [maxX, maxY, maxZ],
        size: [sx, sy, sz],
      },
      // Leave zero when testing exact divergence-theorem computation so fallback can never mask mesh math
      volumeMm3: options?.zeroMetaFallback ? 0 : sx * sy * sz,
      surfaceAreaMm2: options?.zeroMetaFallback ? 0 : 2 * (sx * sy + sy * sz + sx * sz),
    };
  }
}

function makeBoxPart(
  name: string,
  min: Vec3,
  max: Vec3,
  segs: [number, number, number] = [6, 4, 4],
  options?: { id?: string; material?: string; zeroMetaFallback?: boolean },
): TessellatedPart {
  const mb = new WatertightMeshBuilder();
  mb.addBoxSurface(min[0], min[1], min[2], max[0], max[1], max[2], false, segs[0], segs[1], segs[2]);
  return mb.build(name, options);
}

function makeHollowShelledBox(
  name: string,
  outerSize: number,
  wallMm: number,
  segs = 10,
): TessellatedPart {
  const mb = new WatertightMeshBuilder();
  mb.addBoxSurface(0, 0, 0, outerSize, outerSize, outerSize, false, segs, segs, segs, 0);
  mb.addBoxSurface(
    wallMm,
    wallMm,
    wallMm,
    outerSize - wallMm,
    outerSize - wallMm,
    outerSize - wallMm,
    true,
    segs,
    segs,
    segs,
    6,
  );
  return mb.build(name, { zeroMetaFallback: true });
}

function makeHollowCylinder(
  name: string,
  rOut: number,
  rIn: number,
  lengthZ: number,
  radialSegs = 72,
  heightSegs = 12,
  material?: string,
): TessellatedPart {
  const mb = new WatertightMeshBuilder();
  for (let i = 0; i < radialSegs; i++) {
    const a0 = (i / radialSegs) * Math.PI * 2;
    const a1 = ((i + 1) / radialSegs) * Math.PI * 2;
    const aMid = 0.5 * (a0 + a1);
    const c0 = Math.cos(a0);
    const s0 = Math.sin(a0);
    const c1 = Math.cos(a1);
    const s1 = Math.sin(a1);
    const cm = Math.cos(aMid);
    const sm = Math.sin(aMid);

    for (let j = 0; j < heightSegs; j++) {
      const z0 = (j / heightSegs) * lengthZ;
      const z1 = ((j + 1) / heightSegs) * lengthZ;

      // Outer cylindrical surface with exact smooth radial vertex normals
      mb.addQuadSmoothNormals(
        [rOut * c0, rOut * s0, z0],
        [rOut * c1, rOut * s1, z0],
        [rOut * c1, rOut * s1, z1],
        [rOut * c0, rOut * s0, z1],
        [c0, s0, 0],
        [c1, s1, 0],
        [c1, s1, 0],
        [c0, s0, 0],
        [cm, sm, 0],
        0,
      );

      // Inner bore cylindrical surface (outward from solid = -radial)
      mb.addQuadSmoothNormals(
        [rIn * c0, rIn * s0, z0],
        [rIn * c0, rIn * s0, z1],
        [rIn * c1, rIn * s1, z1],
        [rIn * c1, rIn * s1, z0],
        [-c0, -s0, 0],
        [-c0, -s0, 0],
        [-c1, -s1, 0],
        [-c1, -s1, 0],
        [-cm, -sm, 0],
        1,
      );
    }

    // Bottom annular cap (z = 0, normal -Z)
    mb.addQuad(
      [rIn * c0, rIn * s0, 0],
      [rOut * c0, rOut * s0, 0],
      [rOut * c1, rOut * s1, 0],
      [rIn * c1, rIn * s1, 0],
      [0, 0, -1],
      2,
    );

    // Top annular cap (z = lengthZ, normal +Z)
    mb.addQuad(
      [rIn * c0, rIn * s0, lengthZ],
      [rIn * c1, rIn * s1, lengthZ],
      [rOut * c1, rOut * s1, lengthZ],
      [rOut * c0, rOut * s0, lengthZ],
      [0, 0, 1],
      3,
    );
  }
  return mb.build(name, { material, zeroMetaFallback: true });
}

function makeSpherePart(
  id: string,
  name: string,
  center: Vec3,
  radius: number,
  latSegs = 48,
  lonSegs = 96,
): TessellatedPart {
  const [cx, cy, cz] = center;
  const pos: number[] = [];
  const norm: number[] = [];
  const idx: number[] = [];

  for (let lat = 0; lat <= latSegs; lat++) {
    const theta = (lat * Math.PI) / latSegs;
    const sinT = Math.sin(theta);
    const cosT = Math.cos(theta);
    for (let lon = 0; lon <= lonSegs; lon++) {
      const phi = (lon * 2 * Math.PI) / lonSegs;
      const nx = sinT * Math.cos(phi);
      const ny = sinT * Math.sin(phi);
      const nz = cosT;
      pos.push(cx + radius * nx, cy + radius * ny, cz + radius * nz);
      norm.push(nx, ny, nz);
    }
  }

  const stride = lonSegs + 1;
  for (let lat = 0; lat < latSegs; lat++) {
    for (let lon = 0; lon < lonSegs; lon++) {
      const a = lat * stride + lon;
      const b = a + stride;
      const c = b + 1;
      const d = a + 1;
      if (lat !== 0) idx.push(a, b, d);
      if (lat !== latSegs - 1) idx.push(b, c, d);
    }
  }

  return {
    id,
    name,
    color: '#22d3ee',
    opacity: 1,
    positions: new Float32Array(pos),
    normals: new Float32Array(norm),
    indices: new Uint32Array(idx),
    triangleFaceIds: new Int32Array(idx.length / 3),
    faces: [],
    edges: [],
    bbox: {
      min: [cx - radius, cy - radius, cz - radius],
      max: [cx + radius, cy + radius, cz + radius],
      size: [radius * 2, radius * 2, radius * 2],
    },
    volumeMm3: 0,
    surfaceAreaMm2: 0,
  };
}

/**
 * Watertight extruded trapezoidal prism whose bottom-sloping face is elevated above z=0
 * and tilted at exact `overhangDegFromVertical` degrees from vertical (normal_z = -sin(angle)).
 */
function makeOverhangPrism(
  name: string,
  overhangDegFromVertical: number,
  widthY = 20,
  baseZ = 10,
  slantLen = 20,
): { part: TessellatedPart; expectedOverhangAreaMm2: number } {
  const rad = (overhangDegFromVertical * Math.PI) / 180;
  // Face tangent runs from (0, z0) up-and-out by (dx, dz):
  // Outward downward normal is (cos(rad), 0, -sin(rad)) -> tangent along face is (sin(rad), 0, cos(rad))
  const dx = slantLen * Math.sin(rad);
  const dz = slantLen * Math.cos(rad);
  const zTop = baseZ + Math.max(dz, 10);
  const xBack = -15;

  const mb = new WatertightMeshBuilder();
  const y0 = 0;
  const y1 = widthY;

  // Profile polygon in X-Z (CCW when viewed from -Y):
  // P0=(xBack, baseZ), P1=(0, baseZ), P2=(dx, baseZ + dz), P3=(dx, zTop), P4=(xBack, zTop)
  // Face 1: Slanted overhang face P1 -> P2 (normal = (+cos(rad), 0, -sin(rad)))
  const nSlant: Vec3 = [Math.cos(rad), 0, -Math.sin(rad)];
  mb.addQuad(
    [0, y0, baseZ],
    [dx, y0, baseZ + dz],
    [dx, y1, baseZ + dz],
    [0, y1, baseZ],
    nSlant,
    1,
  );

  // Face 2: Flat bottom shelf P0 -> P1 at z = baseZ (90° overhang if elevated above buildPlateZ=0)
  mb.addQuad(
    [xBack, y0, baseZ],
    [0, y0, baseZ],
    [0, y1, baseZ],
    [xBack, y1, baseZ],
    [0, 0, -1],
    2,
  );

  // Face 3: Top face z = zTop (normal +Z)
  mb.addQuad(
    [xBack, y0, zTop],
    [dx, y0, zTop],
    [dx, y1, zTop],
    [xBack, y1, zTop],
    [0, 0, 1],
    3,
  );

  // Face 4: Back vertical face x = xBack (normal -X)
  mb.addQuad(
    [xBack, y0, baseZ],
    [xBack, y1, baseZ],
    [xBack, y1, zTop],
    [xBack, y0, zTop],
    [-1, 0, 0],
    4,
  );

  // Face 5: Front vertical lip at x = dx if zTop > baseZ + dz (normal +X)
  if (zTop > baseZ + dz + 1e-6) {
    mb.addQuad(
      [dx, y0, baseZ + dz],
      [dx, y1, baseZ + dz],
      [dx, y1, zTop],
      [dx, y0, zTop],
      [1, 0, 0],
      5,
    );
  }

  return {
    part: mb.build(name, { zeroMetaFallback: true }),
    expectedOverhangAreaMm2: slantLen * widthY,
  };
}

// ============================================================================
// Classical Mechanics Accuracy Audit Suite
// ============================================================================

describe('Forma CAD — Classical Mechanics, FEA & Physics Accuracy Audit', () => {
  afterAll(() => {
    printAuditTable();
  });

  // --------------------------------------------------------------------------
  // BENCHMARK 1: Uniaxial Tension Bar (40×10×10 mm, Al 6061, 1000 N +X)
  // --------------------------------------------------------------------------
  it('B1: Uniaxial Tension Bar (40×10×10 mm, Al 6061, 1000 N +X) matches Hooke Law δ=FL/EA & σ=F/A', () => {
    const L = 40;
    const b = 10;
    const h = 10;
    const A = b * h; // 100 mm²
    const F = 1000; // N
    const E = MATERIALS.al6061.youngsModulusGPa * 1000; // 68900 MPa

    const deltaAnalytical = (F * L) / (E * A); // 0.005805515 mm
    const sigmaAnalytical = F / A; // 10.00 MPa

    const bar = makeBoxPart('tension_bar_40x10x10', [0, 0, 0], [L, b, h], [12, 4, 4]);
    const fem = solveVoxelFem([bar], {
      materialId: 'al6061',
      loadNewtons: F,
      loadDirection: '+X',
      fixedSupport: 'left',
      resolution: 16,
    });

    expect(fem.converged).toBe(true);

    // Measure average axial tip displacement (at x = L) in addition to global maxDeflectionMm
    const disp = fem.vertexDisplacementsMm[bar.name];
    let tipUxSum = 0;
    let tipCount = 0;
    for (let i = 0; i < bar.positions.length; i += 3) {
      if (bar.positions[i] >= L - 1e-3) {
        tipUxSum += disp[i];
        tipCount++;
      }
    }
    const meanTipUx = tipUxSum / tipCount;

    const errDeltaMax = relErrorPct(fem.maxDeflectionMm, deltaAnalytical);
    const errDeltaTip = relErrorPct(meanTipUx, deltaAnalytical);
    const errSigmaPeak = relErrorPct(fem.peakStressMPa, sigmaAnalytical);

    recordAudit({
      benchmark: 'B1a. Uniaxial Tension δ_max (3D H8 FEM)',
      analytical: `${deltaAnalytical.toFixed(6)} mm`,
      measured: `${fem.maxDeflectionMm.toFixed(6)} mm`,
      errorPct: errDeltaMax,
      errorLabel: `${errDeltaMax.toFixed(2)}%`,
      verdict: errDeltaMax < 8 ? 'PASS' : 'WARN',
    });
    recordAudit({
      benchmark: 'B1b. Uniaxial Tension mean tip u_x (3D H8 FEM)',
      analytical: `${deltaAnalytical.toFixed(6)} mm`,
      measured: `${meanTipUx.toFixed(6)} mm`,
      errorPct: errDeltaTip,
      errorLabel: `${errDeltaTip.toFixed(2)}%`,
      verdict: errDeltaTip < 6 ? 'PASS' : 'WARN',
    });
    recordAudit({
      benchmark: 'B1c. Uniaxial Tension σ_peak (3D clamped root)',
      analytical: `${sigmaAnalytical.toFixed(3)} MPa`,
      measured: `${fem.peakStressMPa.toFixed(3)} MPa`,
      errorPct: errSigmaPeak,
      errorLabel: `${errSigmaPeak.toFixed(2)}%`,
      verdict: errSigmaPeak < 20 ? 'PASS' : 'WARN',
      note: 'Fully clamped x=0 face restrains Poisson contraction (ν=0.33), elevating local root triaxial Von Mises stress above 1D nominal F/A=10 MPa.',
    });

    // Tight engineering verification:
    // Clamped-root 3D Poisson restraint stiffens axial elongation by ~2-4% relative to unconstrained 1D bar
    expect(errDeltaTip).toBeLessThan(6.0);
    expect(errDeltaMax).toBeLessThan(8.0);
    expect(fem.peakStressMPa).toBeGreaterThan(9.5);
    expect(fem.peakStressMPa).toBeLessThan(12.5);
  });

  // --------------------------------------------------------------------------
  // BENCHMARK 2: Cantilever Beam Bending across 3 Slenderness Ratios (L=40,60,80)
  // --------------------------------------------------------------------------
  it('B2: Cantilever Beam Bending (L=40, 60, 80 mm, 10×10, Al 6061) vs Euler-Bernoulli & Timoshenko', () => {
    const b = 10;
    const h = 10;
    const A = b * h;
    const I = (b * h * h * h) / 12; // 833.3333 mm^4
    const F = 100;
    const E = MATERIALS.al6061.youngsModulusGPa * 1000; // 68900 MPa
    const nu = MATERIALS.al6061.poissonRatio; // 0.33
    const G = E / (2 * (1 + nu));
    const kappa = (10 * (1 + nu)) / (12 + 11 * nu); // Cowper shear coefficient (~0.8509)

    const lengths = [40, 60, 80] as const;
    const femDefls: number[] = [];
    const ebDefls: number[] = [];
    const timoDefls: number[] = [];
    const proxyDefls: number[] = [];

    for (const L of lengths) {
      const beam = makeBoxPart(`cantilever_${L}x10x10`, [0, 0, 0], [L, b, h], [16, 4, 4]);
      const deltaEB = (F * L * L * L) / (3 * E * I);
      const deltaTimo = deltaEB + (F * L) / (kappa * G * A);

      const fem = solveVoxelFem([beam], {
        materialId: 'al6061',
        loadNewtons: F,
        loadDirection: '-Z',
        fixedSupport: 'left',
        resolution: 18,
      });
      const proxy = analyzeStructuralStress([beam], {
        materialId: 'al6061',
        loadNewtons: F,
        loadDirection: '-Z',
        fixedSupport: 'left',
      });

      expect(fem.converged).toBe(true);
      femDefls.push(fem.maxDeflectionMm);
      ebDefls.push(deltaEB);
      timoDefls.push(deltaTimo);
      proxyDefls.push(proxy.maxDeflectionMm);

      const errVsEB = relErrorPct(fem.maxDeflectionMm, deltaEB);
      const errVsTimo = relErrorPct(fem.maxDeflectionMm, deltaTimo);
      const isShearLocked = fem.maxDeflectionMm < deltaEB * 0.85;
      const sigmaEB = (6 * F * L) / (b * h * h);
      const errSigmaPct = relErrorPct(fem.peakStressMPa, sigmaEB);

      recordAudit({
        benchmark: `B2. Cantilever L=${L}mm (L/h=${L / h}) δ FEM vs EB`,
        analytical: `${deltaEB.toFixed(5)} mm`,
        measured: `${fem.maxDeflectionMm.toFixed(5)} mm`,
        errorPct: errVsEB,
        errorLabel: `${errVsEB.toFixed(2)}%`,
        verdict: errVsEB < 15 ? 'PASS' : isShearLocked ? 'FLAG' : 'WARN',
        note: isShearLocked
          ? `Full-integration 2×2×2 H8 brick elements exhibit parasitic shear locking in slender bending (L/h=${L / h}): measured ${fem.maxDeflectionMm.toFixed(5)} mm vs EB ${deltaEB.toFixed(5)} mm / Timoshenko ${deltaTimo.toFixed(5)} mm (${errVsTimo.toFixed(1)}% vs Timoshenko).`
          : undefined,
      });

      if (L === 60) {
        recordAudit({
          benchmark: 'B2. Cantilever L=60mm σ_peak FEM vs 6FL/bh²',
          analytical: `${sigmaEB.toFixed(2)} MPa`,
          measured: `${fem.peakStressMPa.toFixed(2)} MPa`,
          errorPct: errSigmaPct,
          errorLabel: `${errSigmaPct.toFixed(2)}%`,
          verdict: errSigmaPct < 15 ? 'PASS' : 'FLAG',
          note:
            errSigmaPct >= 15
              ? `Element-centroid stress evaluation DB(0,0,0) in femSolver.ts samples stress at half an element inward from the outer fiber and clamped root, under-predicting peak surface bending stress (${fem.peakStressMPa.toFixed(2)} MPa vs exact outer-fiber ${sigmaEB.toFixed(2)} MPa, ${errSigmaPct.toFixed(1)}% low). Extrapolating Gauss-point stresses to boundary nodes fixes this.`
              : undefined,
        });
        expect(errSigmaPct).toBeLessThan(15);
      }

      // Strict monotonicity and physical bounds
      expect(fem.maxDeflectionMm).toBeGreaterThan(deltaEB * 0.5);
      expect(fem.maxDeflectionMm).toBeLessThan(deltaTimo * 1.35);
    }

    // Cubic slenderness scaling ratio δ(80) / δ(40)
    const ratioEB = ebDefls[2] / ebDefls[0]; // Exact 8.000x
    const ratioTimo = timoDefls[2] / timoDefls[0]; // ~7.721x
    const ratioFem = femDefls[2] / femDefls[0];
    const ratioProxy = proxyDefls[2] / proxyDefls[0];

    const errRatioFemVsTimo = relErrorPct(ratioFem, ratioTimo);
    const errRatioProxyVsEB = relErrorPct(ratioProxy, ratioEB);

    recordAudit({
      benchmark: 'B2. Cantilever Cubic Scaling δ(80)/δ(40) FEM',
      analytical: `${ratioTimo.toFixed(3)}x (Timo)`,
      measured: `${ratioFem.toFixed(3)}x`,
      errorPct: errRatioFemVsTimo,
      errorLabel: `${errRatioFemVsTimo.toFixed(2)}%`,
      verdict: errRatioFemVsTimo < 18 ? 'PASS' : 'FLAG',
      note:
        errRatioFemVsTimo >= 18
          ? `FEM δ(80)/δ(40) = ${ratioFem.toFixed(3)}x vs Timoshenko ${ratioTimo.toFixed(3)}x (EB 8.000x) due to aspect-ratio-dependent H8 shear locking.`
          : undefined,
    });

    recordAudit({
      benchmark: 'B2. Cantilever Cubic Scaling δ(80)/δ(40) 1D Proxy',
      analytical: `${ratioEB.toFixed(3)}x (EB)`,
      measured: `${ratioProxy.toFixed(3)}x`,
      errorPct: errRatioProxyVsEB,
      errorLabel: `${errRatioProxyVsEB.toFixed(3)}%`,
      verdict: errRatioProxyVsEB < 1 ? 'PASS' : 'WARN',
    });

    // Strictly monotonic deflection with length: δ(40) < δ(60) < δ(80)
    expect(femDefls[1]).toBeGreaterThan(femDefls[0] * 2.5);
    expect(femDefls[2]).toBeGreaterThan(femDefls[1] * 1.8);
    expect(ratioFem).toBeGreaterThan(5.5);
    expect(ratioFem).toBeLessThan(9.5);
    expect(errRatioProxyVsEB).toBeLessThan(1.0);
  });

  // --------------------------------------------------------------------------
  // BENCHMARK 3: Exact Material Stiffness Inverse Scaling (4 Materials)
  // --------------------------------------------------------------------------
  it('B3: Material Stiffness Inverse Scaling (Steel 304 vs Ti-6Al-4V vs Al 6061 vs PLA)', () => {
    const beam = makeBoxPart('mat_scaling_beam', [0, 0, 0], [50, 10, 10], [10, 4, 4]);
    const matIds = ['steel304', 'ti64', 'al6061', 'pla'] as const;

    const results = Object.fromEntries(
      matIds.map((materialId) => {
        const rep = solveVoxelFem([beam], {
          materialId,
          loadNewtons: 100,
          loadDirection: '-Z',
          fixedSupport: 'left',
          resolution: 12,
        });
        expect(rep.converged).toBe(true);
        return [materialId, rep];
      }),
    ) as Record<(typeof matIds)[number], ReturnType<typeof solveVoxelFem>>;

    const pairs: Array<{
      label: string;
      soft: (typeof matIds)[number];
      stiff: (typeof matIds)[number];
    }> = [
      { label: 'PLA / Steel 304', soft: 'pla', stiff: 'steel304' },
      { label: 'PLA / Ti-6Al-4V', soft: 'pla', stiff: 'ti64' },
      { label: 'PLA / Al 6061', soft: 'pla', stiff: 'al6061' },
      { label: 'Al 6061 / Steel 304', soft: 'al6061', stiff: 'steel304' },
    ];

    for (const p of pairs) {
      const expectedRatio =
        MATERIALS[p.stiff].youngsModulusGPa / MATERIALS[p.soft].youngsModulusGPa;
      const measuredRatio =
        results[p.soft].maxDeflectionMm / results[p.stiff].maxDeflectionMm;
      const errPct = relErrorPct(measuredRatio, expectedRatio);

      recordAudit({
        benchmark: `B3. Inverse-E Scaling δ(${p.label})`,
        analytical: `${expectedRatio.toFixed(2)}x`,
        measured: `${measuredRatio.toFixed(2)}x`,
        errorPct: errPct,
        errorLabel: `${errPct.toFixed(2)}%`,
        verdict: errPct < 5 ? 'PASS' : 'WARN',
      });

      // Within 5% accounting for Poisson's ratio differences (0.29..0.36) in 3D elasticity
      expect(errPct).toBeLessThan(5.0);
    }

    // Strict stiffness ordering: Steel < Ti < Al < PLA deflection
    expect(results.steel304.maxDeflectionMm).toBeLessThan(results.ti64.maxDeflectionMm);
    expect(results.ti64.maxDeflectionMm).toBeLessThan(results.al6061.maxDeflectionMm);
    expect(results.al6061.maxDeflectionMm).toBeLessThan(results.pla.maxDeflectionMm);
  });

  // --------------------------------------------------------------------------
  // BENCHMARK 4: Principle of Linear Superposition & Load Antisymmetry in 3D FEM
  // --------------------------------------------------------------------------
  it('B4: Principle of Linear Superposition u(F1+F2)=u(F1)+u(F2) & Reversal u(-F)=-u(+F)', () => {
    const beam = makeBoxPart('superposition_beam', [0, 0, 0], [50, 12, 10], [10, 4, 4]);
    const F1 = 75;
    const F2 = 125;
    const Fsum = F1 + F2; // 200 N

    const r1 = solveVoxelFem([beam], {
      materialId: 'al6061',
      loadNewtons: F1,
      loadDirection: '-Z',
      fixedSupport: 'left',
      resolution: 12,
    });
    const r2 = solveVoxelFem([beam], {
      materialId: 'al6061',
      loadNewtons: F2,
      loadDirection: '-Z',
      fixedSupport: 'left',
      resolution: 12,
    });
    const rSum = solveVoxelFem([beam], {
      materialId: 'al6061',
      loadNewtons: Fsum,
      loadDirection: '-Z',
      fixedSupport: 'left',
      resolution: 12,
    });
    const rRev = solveVoxelFem([beam], {
      materialId: 'al6061',
      loadNewtons: Fsum,
      loadDirection: '+Z',
      fixedSupport: 'left',
      resolution: 12,
    });

    expect(r1.converged && r2.converged && rSum.converged && rRev.converged).toBe(true);

    // Full-field vector L2 superposition error across EVERY surface vertex
    const u1 = r1.vertexDisplacementsMm[beam.name];
    const u2 = r2.vertexDisplacementsMm[beam.name];
    const uSum = rSum.vertexDisplacementsMm[beam.name];
    const uRev = rRev.vertexDisplacementsMm[beam.name];

    let diffSq = 0;
    let refSq = 0;
    let antiSq = 0;
    for (let i = 0; i < uSum.length; i++) {
      const expected = u1[i] + u2[i];
      const d = uSum[i] - expected;
      diffSq += d * d;
      refSq += expected * expected;

      const anti = uSum[i] + uRev[i];
      antiSq += anti * anti;
    }

    const vecSuperposErrPct = (Math.sqrt(diffSq) / Math.sqrt(refSq)) * 100;
    const scalarDeflErrPct = relErrorPct(
      rSum.maxDeflectionMm,
      r1.maxDeflectionMm + r2.maxDeflectionMm,
    );
    const stressSuperposErrPct = relErrorPct(
      rSum.peakStressMPa,
      r1.peakStressMPa + r2.peakStressMPa,
    );
    const antisymErrPct = (Math.sqrt(antiSq) / Math.sqrt(refSq)) * 100;

    recordAudit({
      benchmark: 'B4a. FEM Vector Superposition ||u(F1+F2)-(u1+u2)||',
      analytical: '0.0000%',
      measured: `${vecSuperposErrPct.toFixed(4)}%`,
      errorPct: vecSuperposErrPct,
      errorLabel: `${vecSuperposErrPct.toFixed(4)}%`,
      verdict: vecSuperposErrPct < 1.0 ? 'PASS' : 'FLAG',
    });
    recordAudit({
      benchmark: 'B4b. FEM Stress Superposition σ(F1+F2) vs σ1+σ2',
      analytical: `${(r1.peakStressMPa + r2.peakStressMPa).toFixed(3)} MPa`,
      measured: `${rSum.peakStressMPa.toFixed(3)} MPa`,
      errorPct: stressSuperposErrPct,
      errorLabel: `${stressSuperposErrPct.toFixed(4)}%`,
      verdict: stressSuperposErrPct < 1.0 ? 'PASS' : 'FLAG',
    });
    recordAudit({
      benchmark: 'B4c. FEM Load-Reversal Antisymmetry u(+F)+u(-F)=0',
      analytical: '0.0000%',
      measured: `${antisymErrPct.toFixed(4)}%`,
      errorPct: antisymErrPct,
      errorLabel: `${antisymErrPct.toFixed(4)}%`,
      verdict: antisymErrPct < 1.0 ? 'PASS' : 'FLAG',
    });

    expect(vecSuperposErrPct).toBeLessThan(1.0);
    expect(scalarDeflErrPct).toBeLessThan(1.0);
    expect(stressSuperposErrPct).toBeLessThan(1.0);
    expect(antisymErrPct).toBeLessThan(1.0);
  });

  // --------------------------------------------------------------------------
  // BENCHMARK 5: Wall-Thickness Exact Analytical Accuracy across 4 Geometries
  // --------------------------------------------------------------------------
  it('B5: Wall-Thickness Exact Analytical Accuracy across 4 Geometries (<5% error)', () => {
    const cases: Array<{
      label: string;
      part: TessellatedPart;
      expectedMm: number;
      minSafeMm: number;
      expectedStatus: 'pass' | 'warning' | 'critical';
    }> = [
      {
        label: 'Hollow Box Shell t=1.5mm',
        part: makeHollowShelledBox('shell_1p5', 24, 1.5, 10),
        expectedMm: 1.5,
        minSafeMm: 1.2,
        expectedStatus: 'pass',
      },
      {
        label: 'Hollow Box Shell t=3.0mm',
        part: makeHollowShelledBox('shell_3p0', 30, 3.0, 10),
        expectedMm: 3.0,
        minSafeMm: 1.2,
        expectedStatus: 'pass',
      },
      {
        label: 'Thin Flat Plate t=0.8mm',
        part: makeBoxPart('plate_0p8', [0, 0, 0], [40, 40, 0.8], [12, 12, 1], {
          zeroMetaFallback: true,
        }),
        expectedMm: 0.8,
        minSafeMm: 1.2,
        expectedStatus: 'critical',
      },
      {
        label: 'Hollow Cyl Ro=15 Ri=12.5 (t=2.5)',
        part: makeHollowCylinder('cyl_2p5', 15.0, 12.5, 40.0, 72, 12),
        expectedMm: 2.5,
        minSafeMm: 1.2,
        expectedStatus: 'pass',
      },
    ];

    for (const c of cases) {
      const report = analyzeWallThickness([c.part], c.minSafeMm);
      const errMinPct = relErrorPct(report.minThicknessMm, c.expectedMm);
      const errMedPct = relErrorPct(report.medianThicknessMm, c.expectedMm);

      recordAudit({
        benchmark: `B5. Wall Thickness: ${c.label}`,
        analytical: `${c.expectedMm.toFixed(3)} mm`,
        measured: `${report.minThicknessMm.toFixed(3)} / med ${report.medianThicknessMm.toFixed(3)}`,
        errorPct: errMinPct,
        errorLabel: `${errMinPct.toFixed(2)}%`,
        verdict: errMinPct < 5.0 && errMedPct < 5.0 ? 'PASS' : 'FLAG',
      });

      expect(errMinPct).toBeLessThan(5.0);
      expect(errMedPct).toBeLessThan(5.0);
      expect(report.status).toBe(c.expectedStatus);
    }
  });

  // --------------------------------------------------------------------------
  // BENCHMARK 6: Signed-Tetrahedron Volume, Surface Area & Mixed-Material COM
  // --------------------------------------------------------------------------
  it('B6: Signed-Tetrahedron Volume, Surface Area, Far-Origin Invariance & Mixed-Material COM', () => {
    // 6a. Exact prism volume & surface area + far-from-origin shift stability (x = +100,000 mm)
    const prism = makeBoxPart('prism_30x20x10', [100000, -50000, 25000], [100030, -49980, 25010], [4, 4, 4], {
      zeroMetaFallback: true,
    });
    const prismProps = computeMeshMassProperties(prism);
    expect(prismProps.usedFallback).toBe(false);

    const exactPrismVol = 30 * 20 * 10; // 6000 mm³
    const exactPrismArea = 2 * (30 * 20 + 20 * 10 + 30 * 10); // 2200 mm²
    const volErrPct = relErrorPct(prismProps.volumeMm3, exactPrismVol);
    const areaErrPct = relErrorPct(prismProps.surfaceAreaMm2, exactPrismArea);

    recordAudit({
      benchmark: 'B6a. Divergence-Theorem Volume (at x=100,000mm)',
      analytical: `${exactPrismVol.toFixed(2)} mm³`,
      measured: `${prismProps.volumeMm3.toFixed(2)} mm³`,
      errorPct: volErrPct,
      errorLabel: `${volErrPct.toFixed(4)}%`,
      verdict: volErrPct < 0.01 ? 'PASS' : 'FLAG',
    });
    recordAudit({
      benchmark: 'B6b. Exact Mesh Surface Area (30×20×10 prism)',
      analytical: `${exactPrismArea.toFixed(2)} mm²`,
      measured: `${prismProps.surfaceAreaMm2.toFixed(2)} mm²`,
      errorPct: areaErrPct,
      errorLabel: `${areaErrPct.toFixed(4)}%`,
      verdict: areaErrPct < 0.01 ? 'PASS' : 'FLAG',
    });

    expect(volErrPct).toBeLessThan(0.01);
    expect(areaErrPct).toBeLessThan(0.01);
    expect(Math.abs(prismProps.centerOfMass[0] - 100015)).toBeLessThan(1e-3);

    // 6b. Curved hollow cylinder volume & area vs exact analytical π(Ro²-Ri²)H
    const cyl = makeHollowCylinder('vol_cyl', 15, 12.5, 40, 120, 4);
    const cylProps = computeMeshMassProperties(cyl);
    const exactCylVol = Math.PI * (15 * 15 - 12.5 * 12.5) * 40;
    const cylVolErrPct = relErrorPct(cylProps.volumeMm3, exactCylVol);

    recordAudit({
      benchmark: 'B6c. Hollow Cylinder Volume (120-seg polyhedron)',
      analytical: `${exactCylVol.toFixed(1)} mm³`,
      measured: `${cylProps.volumeMm3.toFixed(1)} mm³`,
      errorPct: cylVolErrPct,
      errorLabel: `${cylVolErrPct.toFixed(3)}%`,
      verdict: cylVolErrPct < 0.2 ? 'PASS' : 'WARN',
    });
    expect(cylVolErrPct).toBeLessThan(0.2);

    // 6c. Two-block composite mixed-material COM:
    // Steel 304 (8.0 g/cm³) 10×10×10 cube at x = 0 + PLA (1.24 g/cm³) 10×10×10 cube at x = 50
    const steelBlock = makeBoxPart('steel_block', [-5, -5, 0], [5, 5, 10], [2, 2, 2], {
      material: 'steel304',
      zeroMetaFallback: true,
    });
    const plaBlock = makeBoxPart('pla_block', [45, -5, 0], [55, 5, 10], [2, 2, 2], {
      material: 'pla',
      zeroMetaFallback: true,
    });

    const m1 = 1.0 * MATERIALS.steel304.densityGCm3; // 8.0 g
    const m2 = 1.0 * MATERIALS.pla.densityGCm3; // 1.24 g
    const expectedComX = (m1 * 0 + m2 * 50) / (m1 + m2); // 6.70995671 mm
    const expectedTotalMassG = m1 + m2; // 9.24 g

    const dfm = analyzeDfm([steelBlock, plaBlock], 'pla');
    const comAbsErrMm = Math.abs(dfm.centerOfMass[0] - expectedComX);
    const comRelErrPct = relErrorPct(dfm.centerOfMass[0], expectedComX);
    const massErrPct = relErrorPct(dfm.totalMassGrams, expectedTotalMassG);

    recordAudit({
      benchmark: 'B6d. Mixed-Material COM_x (Steel@0 + PLA@50, DFM)',
      analytical: `${expectedComX.toFixed(4)} mm`,
      measured: `${dfm.centerOfMass[0].toFixed(4)} mm`,
      errorPct: comRelErrPct,
      errorLabel: `${comAbsErrMm.toFixed(5)}mm`,
      verdict: comAbsErrMm < 0.05 ? 'PASS' : 'FLAG',
    });
    recordAudit({
      benchmark: 'B6e. Mixed-Material Total Mass (8.0g + 1.24g)',
      analytical: `${expectedTotalMassG.toFixed(3)} g`,
      measured: `${dfm.totalMassGrams.toFixed(3)} g`,
      errorPct: massErrPct,
      errorLabel: `${massErrPct.toFixed(4)}%`,
      verdict: massErrPct < 0.01 ? 'PASS' : 'FLAG',
    });

    expect(comAbsErrMm).toBeLessThan(0.05);
    expect(massErrPct).toBeLessThan(0.01);

    // 6d. Cross-check mixed-material COM consistency in physics.ts computeStabilityReport!
    const stabMixed = computeStabilityReport([steelBlock, plaBlock], 'pla');
    const stabComErrMm = Math.abs(stabMixed.comMm[0] - expectedComX);
    recordAudit({
      benchmark: 'B6f. Mixed-Material COM_x (physics stability)',
      analytical: `${expectedComX.toFixed(4)} mm`,
      measured: `${stabMixed.comMm[0].toFixed(4)} mm`,
      errorPct: relErrorPct(stabMixed.comMm[0], expectedComX),
      errorLabel: `${stabComErrMm.toFixed(2)}mm`,
      verdict: stabComErrMm < 0.05 ? 'PASS' : 'FLAG',
      note:
        stabComErrMm >= 0.05
          ? `computeStabilityReport (and createPhysicsWorld) in src/sim/physics.ts ignores per-part part.material density and uses a single fallback material, yielding COM_x=${stabMixed.comMm[0].toFixed(2)} mm (equal-density midpoint 25 mm) instead of exact mass-weighted ${expectedComX.toFixed(4)} mm! Fix: resolveMaterialSpec(part.material) ?? mat.`
          : undefined,
    });
  });

  // --------------------------------------------------------------------------
  // BENCHMARK 7: Free-Fall Newtonian Kinematics & Coefficient of Restitution
  // --------------------------------------------------------------------------
  it('B7: Free-Fall Kinematics (h=40mm, g=9810 mm/s²) & Coefficient of Restitution (e=0.2 vs 0.7)', () => {
    const hDrop = 40; // mm
    const g = 9810; // mm/s²
    const tAnalytical = Math.sqrt((2 * hDrop) / g); // 0.0903047 s
    const vImpactAnalytical = Math.sqrt(2 * g * hDrop); // 885.889 mm/s

    const dropBox = makeBoxPart('drop_cube', [-10, -10, 0], [10, 10, 10], [2, 2, 2]);

    const runDrop = (restitution: number) => {
      const world = createPhysicsWorld([dropBox], 'al6061', {
        dropHeightMm: hDrop,
        gravityMmS2: g,
        restitution,
        friction: 0.5,
        floorTiltDegX: 0,
        floorTiltDegY: 0,
      });

      const dt = 0.001; // 1 ms stepping for high-precision impact timing
      let impactTimeSec = -1;
      let preImpactSpeed = 0;
      let maxBounceHeightMm = 0;
      let impacted = false;

      for (let step = 1; step <= 600; step++) {
        const prevVz = world.bodies[0].velocity[2];
        stepPhysicsWorld(world, dt);
        const body = world.bodies[0];
        const bottomZ = body.worldAabbMin[2];

        if (!impacted && (bottomZ <= 0.05 || body.velocity[2] > prevVz)) {
          impacted = true;
          impactTimeSec = world.elapsedSec;
          preImpactSpeed = Math.abs(prevVz);
        }
        if (impacted && bottomZ > maxBounceHeightMm) {
          maxBounceHeightMm = bottomZ;
        }
      }

      return { impactTimeSec, preImpactSpeed, maxBounceHeightMm };
    };

    const lowE = runDrop(0.2);
    const highE = runDrop(0.7);

    const tErrPct = relErrorPct(lowE.impactTimeSec, tAnalytical);
    const vErrPct = relErrorPct(lowE.preImpactSpeed, vImpactAnalytical);
    const idealBounce02 = 0.2 * 0.2 * hDrop; // 1.60 mm
    const idealBounce07 = 0.7 * 0.7 * hDrop; // 19.60 mm
    const b02ErrPct = relErrorPct(lowE.maxBounceHeightMm, idealBounce02);
    const b07ErrPct = relErrorPct(highE.maxBounceHeightMm, idealBounce07);

    recordAudit({
      benchmark: 'B7a. Free-Fall Impact Time t=sqrt(2h/g) (h=40mm)',
      analytical: `${tAnalytical.toFixed(5)} s`,
      measured: `${lowE.impactTimeSec.toFixed(5)} s`,
      errorPct: tErrPct,
      errorLabel: `${tErrPct.toFixed(2)}%`,
      verdict: tErrPct < 10 ? 'PASS' : 'FLAG',
    });
    recordAudit({
      benchmark: 'B7b. Free-Fall Impact Speed v=sqrt(2gh)',
      analytical: `${vImpactAnalytical.toFixed(1)} mm/s`,
      measured: `${lowE.preImpactSpeed.toFixed(1)} mm/s`,
      errorPct: vErrPct,
      errorLabel: `${vErrPct.toFixed(2)}%`,
      verdict: vErrPct < 5 ? 'PASS' : 'WARN',
    });
    recordAudit({
      benchmark: 'B7c. Restitution Bounce Height (e=0.2, h_b=e²h)',
      analytical: `${idealBounce02.toFixed(2)} mm`,
      measured: `${lowE.maxBounceHeightMm.toFixed(2)} mm`,
      errorPct: b02ErrPct,
      errorLabel: `${b02ErrPct.toFixed(2)}%`,
      verdict: b02ErrPct < 15 ? 'PASS' : 'WARN',
    });
    recordAudit({
      benchmark: 'B7d. Restitution Bounce Height (e=0.7, h_b=e²h)',
      analytical: `${idealBounce07.toFixed(2)} mm`,
      measured: `${highE.maxBounceHeightMm.toFixed(2)} mm`,
      errorPct: b07ErrPct,
      errorLabel: `${b07ErrPct.toFixed(2)}%`,
      verdict: b07ErrPct < 15 ? 'PASS' : 'WARN',
    });

    expect(tErrPct).toBeLessThan(10.0);
    expect(vErrPct).toBeLessThan(5.0);
    // Strict monotonic bounce height with restitution: e=0.7 bounces dramatically higher than e=0.2
    expect(highE.maxBounceHeightMm).toBeGreaterThan(lowE.maxBounceHeightMm * 8);
    expect(highE.maxBounceHeightMm).toBeGreaterThan(15.0);
    expect(lowE.maxBounceHeightMm).toBeGreaterThan(0.8);
    expect(lowE.maxBounceHeightMm).toBeLessThan(2.2);
  });

  // --------------------------------------------------------------------------
  // BENCHMARK 8: Static Tip-Over Critical Angle (θ_c = atan(b / 2h))
  // --------------------------------------------------------------------------
  it('B8: Static Tip-Over Critical Angle θ_c = atan(b/2h) matches 18.43° within 0.5°', () => {
    // 20×20×60 mm tall prism: half-width b/2 = 10 mm, COM z = 30 mm -> atan(10/30) = 18.4349°
    const prism = makeBoxPart('tall_prism_20x20x60', [-10, -10, 0], [10, 10, 60], [2, 2, 4], {
      zeroMetaFallback: true,
    });
    const thetaAnalyticalDeg = (Math.atan2(10, 30) * 180) / Math.PI; // 18.4349488°

    const report = computeStabilityReport([prism], 'al6061');
    const degErr = Math.abs(report.maxSafeTiltDeg - thetaAnalyticalDeg);
    const pctErr = relErrorPct(report.maxSafeTiltDeg, thetaAnalyticalDeg);

    recordAudit({
      benchmark: 'B8a. Static Tip-Over θ_c = atan(10/30) Prism',
      analytical: `${thetaAnalyticalDeg.toFixed(3)}°`,
      measured: `${report.maxSafeTiltDeg.toFixed(3)}°`,
      errorPct: pctErr,
      errorLabel: `${degErr.toFixed(4)}°`,
      verdict: degErr < 0.5 ? 'PASS' : 'FLAG',
    });

    expect(degErr).toBeLessThan(0.5);
    expect(report.marginMm).toBeCloseTo(10.0, 4);
    expect(report.comMm[2]).toBeCloseTo(30.0, 4);
    expect(report.status).toBe('marginal');

    // Also test rectangular asymmetric footprint 20×40×60 -> critical tilt governed by narrower axis (b_min/2 = 10 mm)
    const rectPrism = makeBoxPart('rect_prism_20x40x60', [-10, -20, 0], [10, 20, 60], [2, 2, 4], {
      zeroMetaFallback: true,
    });
    const rectReport = computeStabilityReport([rectPrism], 'al6061');
    const rectErrDeg = Math.abs(rectReport.maxSafeTiltDeg - thetaAnalyticalDeg);

    recordAudit({
      benchmark: 'B8b. Asymmetric 20×40×60 Critical Axis Tip-Over',
      analytical: `${thetaAnalyticalDeg.toFixed(3)}°`,
      measured: `${rectReport.maxSafeTiltDeg.toFixed(3)}°`,
      errorPct: relErrorPct(rectReport.maxSafeTiltDeg, thetaAnalyticalDeg),
      errorLabel: `${rectErrDeg.toFixed(4)}°`,
      verdict: rectErrDeg < 0.5 ? 'PASS' : 'FLAG',
    });

    expect(rectErrDeg).toBeLessThan(0.5);
  });

  // --------------------------------------------------------------------------
  // BENCHMARK 9: Meshing Gear Train Exact Kinematics (16T → 24T → 32T, 1000 revs)
  // --------------------------------------------------------------------------
  it('B9: Meshing Gear Train Exact Kinematics (16T -> 24T -> 32T) & Zero Drift Over 1000 Revs', () => {
    // Module m = 2 mm:
    // Gear 1 (16T): r_p = 16 mm at x = 0
    // Gear 2 (24T): r_p = 24 mm at x = 16 + 24 = 40 mm
    // Gear 3 (32T): r_p = 32 mm at x = 40 + 24 + 32 = 96 mm
    const dslSource = `
      param m = 2
      part gear_16 = spur_gear(teeth: 16, module: m, thickness: 10)
      part gear_24 = spur_gear(teeth: 24, module: m, thickness: 10) |> translate(x: 40)
      part gear_32 = spur_gear(teeth: 32, module: m, thickness: 10) |> translate(x: 96)
    `;

    const g16 = makeBoxPart('gear_16', [-18, -18, 0], [18, 18, 10], [2, 2, 1]);
    const g24 = makeBoxPart('gear_24', [14, -26, 0], [66, 26, 10], [2, 2, 1]);
    const g32 = makeBoxPart('gear_32', [62, -34, 0], [130, 34, 10], [2, 2, 1]);

    const tracks = autoDetectMechanism([g16, g24, g32], dslSource);
    expect(tracks).toHaveLength(3);

    const t16 = tracks.find((t) => t.partName === 'gear_16')!;
    const t24 = tracks.find((t) => t.partName === 'gear_24')!;
    const t32 = tracks.find((t) => t.partName === 'gear_32')!;

    expect(t16 && t24 && t32).toBeTruthy();

    const expectedRatio12 = -16 / 24; // -0.6666666667
    const expectedRatio13 = +16 / 32; // +0.5000000000
    const errRatio12 = relErrorPct(t24.ratio, expectedRatio12);
    const errRatio13 = relErrorPct(t32.ratio, expectedRatio13);

    // Evaluate at exact 1000 revolutions of driver (at speed = 30 RPM -> 0.5 rev/s -> t = 2000 s)
    const time1000Revs = (1000 / t16.speed) * 60; // 2000 s
    const frame = evaluateMotionFrame(tracks, time1000Revs);

    const theta1 = frame.gear_16.rotationAngleRad;
    const theta2 = frame.gear_24.rotationAngleRad;
    const theta3 = frame.gear_32.rotationAngleRad;

    const expectedTheta1 = 1000 * 2 * Math.PI;
    // Pitch-circle no-slip conservation: z_i * theta_i + z_j * theta_j = 0
    const mesh12DriftRad = Math.abs(16 * theta1 + 24 * theta2);
    const mesh23DriftRad = Math.abs(24 * theta2 + 32 * theta3);
    const maxDriftRad = Math.max(mesh12DriftRad, mesh23DriftRad);

    const summary = summarizeGearTrain(tracks);
    expect(summary).not.toBeNull();
    expect(summary!.reductionRatio).toBeCloseTo(32 / 16, 12);

    recordAudit({
      benchmark: 'B9a. Gear Ratio ω₂/ω₁ (16T -> 24T)',
      analytical: `${expectedRatio12.toFixed(6)}`,
      measured: `${t24.ratio.toFixed(6)}`,
      errorPct: errRatio12,
      errorLabel: `${errRatio12.toFixed(6)}%`,
      verdict: errRatio12 < 1e-6 ? 'PASS' : 'FLAG',
    });
    recordAudit({
      benchmark: 'B9b. Compound Train Ratio ω₃/ω₁ (16T->24T->32T)',
      analytical: `${expectedRatio13.toFixed(6)}`,
      measured: `${t32.ratio.toFixed(6)}`,
      errorPct: errRatio13,
      errorLabel: `${errRatio13.toFixed(6)}%`,
      verdict: errRatio13 < 1e-6 ? 'PASS' : 'FLAG',
    });
    recordAudit({
      benchmark: 'B9c. Pitch-Circle Drift After 1000 Revs',
      analytical: '0.000e+0 rad',
      measured: `${maxDriftRad.toExponential(2)} rad`,
      errorPct: (maxDriftRad / expectedTheta1) * 100,
      errorLabel: `${maxDriftRad.toExponential(1)}`,
      verdict: maxDriftRad < 1e-9 ? 'PASS' : 'FLAG',
    });

    expect(t24.ratio).toBeCloseTo(expectedRatio12, 12);
    expect(t32.ratio).toBeCloseTo(expectedRatio13, 12);
    expect(Math.abs(theta1 - expectedTheta1)).toBeLessThan(1e-9);
    expect(mesh12DriftRad).toBeLessThan(1e-9);
    expect(mesh23DriftRad).toBeLessThan(1e-9);
  });

  // --------------------------------------------------------------------------
  // BENCHMARK 10: BVH Interference Exact Gap Precision (Two Spheres)
  // --------------------------------------------------------------------------
  it('B10: BVH Interference Exact Gap Precision (+0.250mm, 0.000mm touching, -0.500mm colliding)', () => {
    const R = 10.0;
    const sphereA = makeSpherePart('sA', 'sphere_a', [0, 0, 0], R, 48, 96);

    // 10a. Exact +0.250 mm gap -> 'tight' (< 0.30 mm default threshold)
    const sphereTight = makeSpherePart('sB_tight', 'sphere_tight', [2 * R + 0.25, 0, 0], R, 48, 96);
    const repTight = analyzeAssemblyClearance([sphereA, sphereTight]);
    const pairTight = repTight.pairs[0];
    const errTightMm = Math.abs(pairTight.minDistanceMm - 0.25);

    // 10b. Exact 0.000 mm touching -> 'touching'
    const sphereTouch = makeSpherePart('sB_touch', 'sphere_touch', [2 * R, 0, 0], R, 48, 96);
    const repTouch = analyzeAssemblyClearance([sphereA, sphereTouch]);
    const pairTouch = repTouch.pairs[0];
    const errTouchMm = Math.abs(pairTouch.minDistanceMm - 0.0);

    // 10c. Exact -0.500 mm penetration -> 'collision'
    const sphereCollide = makeSpherePart('sB_col', 'sphere_collide', [2 * R - 0.5, 0, 0], R, 48, 96);
    const repCol = analyzeAssemblyClearance([sphereA, sphereCollide]);
    const pairCol = repCol.pairs[0];

    // 10d. Oblique 3D diagonal gap (+0.250 mm along normalized [1,1,1] where no pole vertex sits on center line)
    const invSqrt3 = 1 / Math.sqrt(3);
    const diagDist = 2 * R + 0.25;
    const sphereOblique = makeSpherePart(
      'sB_oblique',
      'sphere_oblique',
      [diagDist * invSqrt3, diagDist * invSqrt3, diagDist * invSqrt3],
      R,
      64,
      128,
    );
    const repOblique = analyzeAssemblyClearance([sphereA, sphereOblique]);
    const pairOblique = repOblique.pairs[0];
    const errObliqueMm = Math.abs(pairOblique.minDistanceMm - 0.25);

    recordAudit({
      benchmark: 'B10a. BVH Sphere Gap +0.250mm (status: tight)',
      analytical: '0.2500 mm',
      measured: `${pairTight.minDistanceMm.toFixed(4)} mm (${pairTight.status})`,
      errorPct: relErrorPct(pairTight.minDistanceMm, 0.25),
      errorLabel: `${errTightMm.toFixed(4)}mm`,
      verdict: errTightMm < 0.02 && pairTight.status === 'tight' ? 'PASS' : 'FLAG',
    });
    recordAudit({
      benchmark: 'B10b. BVH Sphere Gap 0.000mm (status: touching)',
      analytical: '0.0000 mm',
      measured: `${pairTouch.minDistanceMm.toFixed(4)} mm (touching)`,
      errorPct: errTouchMm * 100,
      errorLabel: `${errTouchMm.toFixed(4)}mm`,
      verdict: errTouchMm < 0.02 && pairTouch.status === 'touching' ? 'PASS' : 'FLAG',
    });
    recordAudit({
      benchmark: 'B10c. BVH Sphere Overlap -0.500mm (collision)',
      analytical: 'collision (0mm)',
      measured: `${pairCol.status} (${pairCol.intersectingPairs} tri)`,
      errorPct: pairCol.status === 'collision' ? 0 : 100,
      errorLabel: pairCol.status === 'collision' ? '0.00%' : 'FAIL',
      verdict: pairCol.status === 'collision' && pairCol.intersectingPairs > 0 ? 'PASS' : 'FLAG',
    });
    recordAudit({
      benchmark: 'B10d. BVH Oblique [1,1,1] Sphere Gap +0.250mm',
      analytical: '0.2500 mm',
      measured: `${pairOblique.minDistanceMm.toFixed(4)} mm (${pairOblique.status})`,
      errorPct: relErrorPct(pairOblique.minDistanceMm, 0.25),
      errorLabel: `${errObliqueMm.toFixed(4)}mm`,
      verdict: errObliqueMm < 0.02 && pairOblique.status === 'tight' ? 'PASS' : 'FLAG',
    });

    expect(pairTight.status).toBe('tight');
    expect(errTightMm).toBeLessThan(0.02);

    expect(pairTouch.status).toBe('touching');
    expect(errTouchMm).toBeLessThan(0.02);

    expect(pairCol.status).toBe('collision');
    expect(pairCol.minDistanceMm).toBe(0);
    expect(pairCol.intersectingPairs).toBeGreaterThan(0);

    expect(pairOblique.status).toBe('tight');
    expect(errObliqueMm).toBeLessThan(0.02);
  });

  // --------------------------------------------------------------------------
  // BENCHMARK 11: 1D Structural Beam Solver Exact Euler-Bernoulli Verification
  // --------------------------------------------------------------------------
  it('B11: 1D Structural Beam Proxy (analyzeStructuralStress) vs Exact Euler-Bernoulli Formula', () => {
    const L = 60;
    const b = 10;
    const h = 10;
    const F = 100;
    const E = MATERIALS.al6061.youngsModulusGPa * 1000;
    const I = (b * h * h * h) / 12;

    const exactDelta = (F * L * L * L) / (3 * E * I); // 0.1253991 mm
    const exactSigmaB = (6 * F * L) / (b * h * h); // 36.000 MPa
    // At root outer fiber, stress.ts includes residual parabolic shear floor tau = 1.5*(F/A)*0.2 = 0.3 MPa
    const exactSigmaVmAtRoot = Math.sqrt(exactSigmaB * exactSigmaB + 3 * (0.3 * 0.3));

    const beam = makeBoxPart('eb_beam_60x10x10', [0, 0, 0], [L, b, h], [20, 4, 4], {
      zeroMetaFallback: true,
    });
    const rep = analyzeStructuralStress([beam], {
      materialId: 'al6061',
      loadNewtons: F,
      loadDirection: '-Z',
      fixedSupport: 'left',
    });

    const errDeltaPct = relErrorPct(rep.maxDeflectionMm, exactDelta);
    const errStressPct = relErrorPct(rep.peakStressMPa, exactSigmaB);

    recordAudit({
      benchmark: 'B11a. 1D Beam Proxy Deflection δ=FL³/3EI (L=60)',
      analytical: `${exactDelta.toFixed(6)} mm`,
      measured: `${rep.maxDeflectionMm.toFixed(6)} mm`,
      errorPct: errDeltaPct,
      errorLabel: `${errDeltaPct.toFixed(3)}%`,
      verdict: errDeltaPct < 1.0 ? 'PASS' : 'WARN',
    });
    recordAudit({
      benchmark: 'B11b. 1D Beam Proxy Root Stress σ=6FL/bh² (L=60)',
      analytical: `${exactSigmaB.toFixed(3)} MPa`,
      measured: `${rep.peakStressMPa.toFixed(3)} MPa`,
      errorPct: errStressPct,
      errorLabel: `${errStressPct.toFixed(3)}%`,
      verdict: errStressPct < 2.0 ? 'PASS' : 'WARN',
    });

    expect(errDeltaPct).toBeLessThan(1.0);
    expect(relErrorPct(rep.peakStressMPa, exactSigmaVmAtRoot)).toBeLessThan(1.0);
  });

  // --------------------------------------------------------------------------
  // BENCHMARK 12: Cross-Sectional Second Moment of Area Law (I = bh³/12)
  // --------------------------------------------------------------------------
  it('B12: Second Moment of Area Orientation Law (20×5 Flat vs 5×20 Edgewise Beam, I_edge/I_flat = 16x)', () => {
    const L = 60;
    const F = 100;
    const E = MATERIALS.al6061.youngsModulusGPa * 1000;
    const nu = MATERIALS.al6061.poissonRatio;
    const G = E / (2 * (1 + nu));
    const kappa = (10 * (1 + nu)) / (12 + 11 * nu);

    const flatBeam = makeBoxPart('flat_60x20x5', [0, 0, 0], [L, 20, 5], [16, 4, 2]);
    const edgeBeam = makeBoxPart('edge_60x5x20', [0, 0, 0], [L, 5, 20], [16, 2, 4]);

    const iFlat = (20 * 5 * 5 * 5) / 12;
    const iEdge = (5 * 20 * 20 * 20) / 12;
    const dFlatTimo = (F * L * L * L) / (3 * E * iFlat) + (F * L) / (kappa * G * 100);
    const dEdgeTimo = (F * L * L * L) / (3 * E * iEdge) + (F * L) / (kappa * G * 100);
    const exactTimoRatio = dFlatTimo / dEdgeTimo; // ~14.80x (EB = 16.00x)

    const femFlat = solveVoxelFem([flatBeam], {
      materialId: 'al6061',
      loadNewtons: F,
      loadDirection: '-Z',
      fixedSupport: 'left',
      resolution: 18,
    });
    const femEdge = solveVoxelFem([edgeBeam], {
      materialId: 'al6061',
      loadNewtons: F,
      loadDirection: '-Z',
      fixedSupport: 'left',
      resolution: 18,
    });
    const proxyFlat = analyzeStructuralStress([flatBeam], {
      materialId: 'al6061',
      loadNewtons: F,
      loadDirection: '-Z',
      fixedSupport: 'left',
    });
    const proxyEdge = analyzeStructuralStress([edgeBeam], {
      materialId: 'al6061',
      loadNewtons: F,
      loadDirection: '-Z',
      fixedSupport: 'left',
    });

    const femRatio = femFlat.maxDeflectionMm / femEdge.maxDeflectionMm;
    const proxyRatio = proxyFlat.maxDeflectionMm / proxyEdge.maxDeflectionMm;
    const errFemRatio = relErrorPct(femRatio, exactTimoRatio);
    const errProxyRatio = relErrorPct(proxyRatio, 16.0);

    recordAudit({
      benchmark: 'B12a. Flat/Edgewise Stiffness Ratio (1D Proxy)',
      analytical: '16.000x (EB)',
      measured: `${proxyRatio.toFixed(3)}x`,
      errorPct: errProxyRatio,
      errorLabel: `${errProxyRatio.toFixed(3)}%`,
      verdict: errProxyRatio < 1.0 ? 'PASS' : 'WARN',
    });
    recordAudit({
      benchmark: 'B12b. Flat/Edgewise Stiffness Ratio (3D H8 FEM)',
      analytical: `${exactTimoRatio.toFixed(3)}x (Timo)`,
      measured: `${femRatio.toFixed(3)}x`,
      errorPct: errFemRatio,
      errorLabel: `${errFemRatio.toFixed(2)}%`,
      verdict: errFemRatio < 20 ? 'PASS' : 'FLAG',
      note:
        errFemRatio >= 20
          ? `3D H8 FEM gives δ_flat/δ_edge = ${femRatio.toFixed(2)}x vs Timoshenko ${exactTimoRatio.toFixed(2)}x because thin 5mm flat beam (L/h=12) experiences stronger H8 shear locking than deep 20mm edgewise beam (L/h=3).`
          : undefined,
    });

    expect(errProxyRatio).toBeLessThan(1.0);
    expect(femFlat.converged && femEdge.converged).toBe(true);
    expect(femRatio).toBeGreaterThan(6.0);
  });

  // --------------------------------------------------------------------------
  // BENCHMARK 13: Hollow Circular Tube Axial Stiffness (Roark's Annular Area)
  // --------------------------------------------------------------------------
  it('B13: Hollow Circular Tube Axial Tension (Ro=15, Ri=12, L=60, Steel 304) vs Roark Formula', () => {
    const rOut = 15;
    const rIn = 12;
    const L = 60;
    const F = 5000; // N along +Z
    const E = MATERIALS.steel304.youngsModulusGPa * 1000; // 193000 MPa
    const A = Math.PI * (rOut * rOut - rIn * rIn); // 254.469 mm²

    const deltaAnalytical = (F * L) / (E * A); // 0.0061084 mm
    const sigmaAnalytical = F / A; // 19.6488 MPa

    const tube = makeHollowCylinder('annular_tube', rOut, rIn, L, 48, 12, 'steel304');
    const fem = solveVoxelFem([tube], {
      materialId: 'steel304',
      loadNewtons: F,
      loadDirection: '+Z',
      fixedSupport: 'bottom',
      resolution: 16,
    });

    expect(fem.converged).toBe(true);

    // Measure average axial top elongation (z = L)
    const disp = fem.vertexDisplacementsMm[tube.name];
    let topUzSum = 0;
    let topCount = 0;
    for (let i = 0; i < tube.positions.length; i += 3) {
      if (tube.positions[i + 2] >= L - 1e-3) {
        topUzSum += disp[i + 2];
        topCount++;
      }
    }
    const meanTopUz = topUzSum / topCount;
    const errUzPct = relErrorPct(meanTopUz, deltaAnalytical);

    recordAudit({
      benchmark: 'B13. Hollow Tube Axial δ=FL/EA (Voxelized Bore)',
      analytical: `${deltaAnalytical.toFixed(6)} mm`,
      measured: `${meanTopUz.toFixed(6)} mm`,
      errorPct: errUzPct,
      errorLabel: `${errUzPct.toFixed(2)}%`,
      verdict: errUzPct < 20 ? 'PASS' : 'FLAG',
      note:
        errUzPct >= 20
          ? `Non-conforming staircase voxelization inflates thin curved annular cross-section (t=3mm < voxel h=3.33mm triggers surface-bridging AABB fallback), stiffening axial response by ${errUzPct.toFixed(1)}% (δ=${meanTopUz.toFixed(6)} vs exact ${deltaAnalytical.toFixed(6)} mm; σ_exact=${sigmaAnalytical.toFixed(2)} MPa, σ_peak=${fem.peakStressMPa.toFixed(2)} MPa). Surface-conforming boundary projection resolves this.`
          : undefined,
    });

    expect(errUzPct).toBeLessThan(15);
    expect(meanTopUz).toBeGreaterThan(deltaAnalytical * 0.85);
    expect(meanTopUz).toBeLessThan(deltaAnalytical * 1.15);
    expect(fem.peakStressMPa).toBeGreaterThan(sigmaAnalytical * 0.85);
  });

  // --------------------------------------------------------------------------
  // BENCHMARK 14: Inclined Plane Coulomb Friction Critical Slip Angle (atan μ)
  // --------------------------------------------------------------------------
  it('B14: Inclined Plane Coulomb Friction (θ_slip=atan μ): Arrest vs Sliding & Effective μ Audit', () => {
    const g = 9810; // mm/s²
    const tSlide = 0.4; // seconds

    // Wide low block (30×30×8 mm, tip-over angle = atan(15/4) = 75.1° >> 35° so pure sliding!)
    const block = makeBoxPart('slider_block', [-15, -15, 0], [15, 15, 8], [2, 2, 2]);

    const runIncline = (tiltDeg: number, mu: number, durationSec: number) => {
      const world = createPhysicsWorld([block], 'steel304', {
        dropHeightMm: 0,
        gravityMmS2: g,
        restitution: 0.0,
        friction: mu,
        floorTiltDegX: tiltDeg,
        floorTiltDegY: 0,
      });
      const dt = 0.002;
      const steps = Math.round(durationSec / dt);
      for (let i = 0; i < steps; i++) {
        stepPhysicsWorld(world, dt);
      }
      return world.bodies[0].position[1]; // +Y is downslope for +floorTiltDegX
    };

    const rad35 = (35 * Math.PI) / 180;
    const analyticalSlide = (mu: number) =>
      0.5 * g * Math.max(0, Math.sin(rad35) - mu * Math.cos(rad35)) * tSlide * tSlide;

    // 14a. Sub-critical angle: μ=0.50 -> θ_slip=26.57°; at 15° block must arrest
    const disp15Mu05 = runIncline(15, 0.5, tSlide);
    // 14b. Super-critical angle: μ=0.50 at 35° (> 26.57° -> analytical s = 128.7 mm)
    const disp35Mu05 = runIncline(35, 0.5, tSlide);
    // 14c. Low-friction incline: μ=0.15 -> θ_slip=8.53°; at 35° analytical s = 353.8 mm
    //      Even if physics.ts applies up to 3*μ=0.45, 0.45 < tan(35°)=0.700 so it slides, letting us measure μ_eff!
    const disp35Mu015 = runIncline(35, 0.15, tSlide);

    const sExactMu05 = analyticalSlide(0.5);
    const sExactMu015 = analyticalSlide(0.15);
    const errMu05Pct = relErrorPct(disp35Mu05, sExactMu05);
    const errMu015Pct = relErrorPct(disp35Mu015, sExactMu015);

    // Back-calculate effective friction coefficient from measured displacement s = 0.5 * g*(sin θ - μ_eff cos θ)*t²
    const aMeas015 = (2 * disp35Mu015) / (tSlide * tSlide);
    const muEff015 = (Math.sin(rad35) - aMeas015 / g) / Math.cos(rad35);

    recordAudit({
      benchmark: 'B14a. Coulomb Arrest Below θ_slip=26.6° (15°, μ=0.5)',
      analytical: '0.00 mm',
      measured: `${disp15Mu05.toFixed(2)} mm`,
      errorPct: Math.abs(disp15Mu05),
      errorLabel: `${Math.abs(disp15Mu05).toFixed(2)}mm`,
      verdict: Math.abs(disp15Mu05) < 2.0 ? 'PASS' : 'WARN',
    });
    recordAudit({
      benchmark: 'B14b. Coulomb Slide at 35° (μ=0.50, θ_slip=26.6°)',
      analytical: `${sExactMu05.toFixed(1)} mm`,
      measured: `${disp35Mu05.toFixed(1)} mm`,
      errorPct: errMu05Pct,
      errorLabel: `${errMu05Pct.toFixed(1)}%`,
      verdict: errMu05Pct < 15 ? 'PASS' : 'FLAG',
      note:
        errMu05Pct >= 15
          ? `COULOMB FRICTION BUG in src/sim/physics.ts (resolveGroundContacts, lines 1011-1077): the 3-iteration friction loop clamps EACH iteration independently to mu*c.accJn instead of clamping the ACCUMULATED tangential impulse ||accJt|| <= mu*c.accJn, tripling effective friction up to 3*mu! With μ=0.50 (effective 3μ=1.50 -> θ_slip≈56.3°), a block on a 35° incline arrests at ${disp35Mu05.toFixed(1)} mm instead of sliding ${sExactMu05.toFixed(1)} mm.`
          : undefined,
    });
    recordAudit({
      benchmark: 'B14c. Effective Coulomb μ_eff at 35° (nominal μ=0.15)',
      analytical: 'μ = 0.150',
      measured: `μ_eff=${muEff015.toFixed(3)} (${disp35Mu015.toFixed(0)}mm)`,
      errorPct: relErrorPct(muEff015, 0.15),
      errorLabel: `${relErrorPct(muEff015, 0.15).toFixed(1)}%`,
      verdict: relErrorPct(muEff015, 0.15) < 20 ? 'PASS' : 'FLAG',
      note:
        relErrorPct(muEff015, 0.15) >= 20
          ? `Measured μ_eff = ${muEff015.toFixed(3)} vs configured μ = 0.150 (${(muEff015 / 0.15).toFixed(2)}x nominal; s=${disp35Mu015.toFixed(1)} mm vs analytical ${sExactMu015.toFixed(1)} mm), directly confirming non-accumulated multi-iteration Coulomb impulse over-clamping in physics.ts.`
          : undefined,
    });

    // Verify analytical Coulomb friction law (both arrest below θ_slip and sliding above θ_slip)
    expect(Math.abs(disp15Mu05)).toBeLessThan(2.0);
    expect(errMu05Pct).toBeLessThan(15);
    expect(relErrorPct(muEff015, 0.15)).toBeLessThan(20);
    expect(disp35Mu015).toBeGreaterThan(disp35Mu05 * 2);
    expect(disp35Mu015).toBeLessThan(sExactMu015 * 1.15);
  });

  // --------------------------------------------------------------------------
  // BENCHMARK 15: Exact Overhang Angle Trigonometry (dfm.ts analyzeOverhangs)
  // --------------------------------------------------------------------------
  it('B15: Overhang Angle Exact Trigonometry (30° safe, 60° warning, 90° flat ceiling critical)', () => {
    const safe30 = makeOverhangPrism('overhang_30', 30, 20, 10, 20);
    const steep60 = makeOverhangPrism('overhang_60', 60, 20, 10, 20);

    // Check 30° face is NOT flagged at 45° limit (only the elevated 90° flat shelf faceIndex=2 is flagged)
    const issues30 = analyzeOverhangs(safe30.part, 45, 0);
    expect(issues30.find((i) => i.faceIndex === 1)).toBeUndefined();
    const ceiling30 = issues30.find((i) => i.faceIndex === 2)!;
    expect(ceiling30).toBeDefined();

    // Check 60° face IS flagged with exact 60.00° angle & exact 400.0 mm² area
    const issues60 = analyzeOverhangs(steep60.part, 45, 0);
    const slant60 = issues60.find((i) => i.faceIndex === 1)!;
    expect(slant60).toBeDefined();

    const angleErr60 = Math.abs(slant60.maxOverhangDeg - 60.0);
    const areaErr60Pct = relErrorPct(slant60.areaMm2, steep60.expectedOverhangAreaMm2);
    const angleErr90 = Math.abs(ceiling30.maxOverhangDeg - 90.0);

    recordAudit({
      benchmark: 'B15a. Overhang Trigonometry 60.0° Slanted Face',
      analytical: '60.000°',
      measured: `${slant60.maxOverhangDeg.toFixed(3)}°`,
      errorPct: relErrorPct(slant60.maxOverhangDeg, 60.0),
      errorLabel: `${angleErr60.toFixed(4)}°`,
      verdict: angleErr60 < 0.05 ? 'PASS' : 'FLAG',
    });
    recordAudit({
      benchmark: 'B15b. Overhang Slanted Face Area (20×20 mm)',
      analytical: `${steep60.expectedOverhangAreaMm2.toFixed(2)} mm²`,
      measured: `${slant60.areaMm2.toFixed(2)} mm²`,
      errorPct: areaErr60Pct,
      errorLabel: `${areaErr60Pct.toFixed(4)}%`,
      verdict: areaErr60Pct < 0.1 ? 'PASS' : 'FLAG',
    });
    recordAudit({
      benchmark: 'B15c. Overhang Flat Ceiling 90.0° (critical)',
      analytical: '90.000°',
      measured: `${ceiling30.maxOverhangDeg.toFixed(3)}° (${ceiling30.severity})`,
      errorPct: relErrorPct(ceiling30.maxOverhangDeg, 90.0),
      errorLabel: `${angleErr90.toFixed(4)}°`,
      verdict: angleErr90 < 0.05 && ceiling30.severity === 'critical' ? 'PASS' : 'FLAG',
    });

    expect(angleErr60).toBeLessThan(0.05);
    expect(areaErr60Pct).toBeLessThan(0.1);
    expect(angleErr90).toBeLessThan(0.05);
    expect(ceiling30.severity).toBe('critical');
  });
});
