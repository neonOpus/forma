import { describe, expect, it } from 'vitest';
import type { TessellatedPart } from '../../kernel/types';
import { auditBRepMeshQuality } from '../meshQuality';
import { buildConformingHexMesh, DENSITY_TO_RES } from '../femMesher';
import { runMeshConvergenceStudy, solveVoxelFem } from '../femSolver';
import { MATERIAL_CTE_PPM_PER_C, type FemLoadItem } from '../femTypes';

type Vec3 = [number, number, number];

class TestMeshBuilder {
  private pos: number[] = [];
  private norm: number[] = [];
  private idx: number[] = [];

  addTriangle(a: Vec3, b: Vec3, c: Vec3, normal?: Vec3): void {
    const e1x = b[0] - a[0], e1y = b[1] - a[1], e1z = b[2] - a[2];
    const e2x = c[0] - a[0], e2y = c[1] - a[1], e2z = c[2] - a[2];
    const crx = e1y * e2z - e1z * e2y;
    const cry = e1z * e2x - e1x * e2z;
    const crz = e1x * e2y - e1y * e2x;
    const crLen = Math.hypot(crx, cry, crz) || 1;
    const nx = normal ? normal[0] : crx / crLen;
    const ny = normal ? normal[1] : cry / crLen;
    const nz = normal ? normal[2] : crz / crLen;

    const base = this.pos.length / 3;
    for (const v of [a, b, c]) {
      this.pos.push(v[0], v[1], v[2]);
      this.norm.push(nx, ny, nz);
    }
    this.idx.push(base, base + 1, base + 2);
  }

  addQuad(a: Vec3, b: Vec3, c: Vec3, d: Vec3, outwardNormal: Vec3): void {
    const nLen = Math.hypot(outwardNormal[0], outwardNormal[1], outwardNormal[2]) || 1;
    const nx = outwardNormal[0] / nLen;
    const ny = outwardNormal[1] / nLen;
    const nz = outwardNormal[2] / nLen;

    const e1x = b[0] - a[0], e1y = b[1] - a[1], e1z = b[2] - a[2];
    const e2x = c[0] - a[0], e2y = c[1] - a[1], e2z = c[2] - a[2];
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
  }

  addSubdividedQuad(
    origin: Vec3,
    uAxis: Vec3,
    vAxis: Vec3,
    outwardNormal: Vec3,
    uSegs: number,
    vSegs: number,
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
    segsX = 4,
    segsY = 4,
    segsZ = 4,
    skipFace?: 'top' | 'bottom' | 'left' | 'right' | 'front' | 'back',
  ): void {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const dz = z1 - z0;

    if (skipFace !== 'left') {
      this.addSubdividedQuad([x0, y0, z0], [0, dy, 0], [0, 0, dz], [-1, 0, 0], segsY, segsZ);
    }
    if (skipFace !== 'right') {
      this.addSubdividedQuad([x1, y0, z0], [0, dy, 0], [0, 0, dz], [1, 0, 0], segsY, segsZ);
    }
    if (skipFace !== 'front') {
      this.addSubdividedQuad([x0, y0, z0], [dx, 0, 0], [0, 0, dz], [0, -1, 0], segsX, segsZ);
    }
    if (skipFace !== 'back') {
      this.addSubdividedQuad([x0, y1, z0], [dx, 0, 0], [0, 0, dz], [0, 1, 0], segsX, segsZ);
    }
    if (skipFace !== 'bottom') {
      this.addSubdividedQuad([x0, y0, z0], [dx, 0, 0], [0, dy, 0], [0, 0, -1], segsX, segsY);
    }
    if (skipFace !== 'top') {
      this.addSubdividedQuad([x0, y0, z1], [dx, 0, 0], [0, dy, 0], [0, 0, 1], segsX, segsY);
    }
  }

  build(name: string, material?: string): TessellatedPart {
    const positions = new Float32Array(this.pos);
    const normals = new Float32Array(this.norm);
    const indices = new Uint32Array(this.idx);

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < positions.length; i += 3) {
      const x = positions[i], y = positions[i + 1], z = positions[i + 2];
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

    const triCount = Math.floor(indices.length / 3);
    return {
      id: `part-${name}`,
      name,
      color: '#cccccc',
      opacity: 1,
      material,
      positions,
      normals,
      indices,
      triangleFaceIds: new Int32Array(triCount),
      faces: [],
      edges: [],
      bbox: {
        min: [minX, minY, minZ],
        max: [maxX, maxY, maxZ],
        size: [maxX - minX, maxY - minY, maxZ - minZ],
      },
      volumeMm3: (maxX - minX) * (maxY - minY) * (maxZ - minZ),
      surfaceAreaMm2: 0,
    };
  }
}

function makeBox(
  name: string,
  sx: number,
  sy: number,
  sz: number,
  segsX = 4,
  segsY = 4,
  segsZ = 4,
  material?: string,
  skipFace?: 'top' | 'bottom' | 'left' | 'right' | 'front' | 'back',
): TessellatedPart {
  const mb = new TestMeshBuilder();
  mb.addBoxSurface(0, 0, 0, sx, sy, sz, segsX, segsY, segsZ, skipFace);
  return mb.build(name, material);
}

function makeSolidCylinder(
  name: string,
  radius: number,
  lengthZ: number,
  radialSegs = 32,
  heightSegs = 10,
): TessellatedPart {
  const mb = new TestMeshBuilder();
  for (let i = 0; i < radialSegs; i++) {
    const a0 = (i / radialSegs) * Math.PI * 2;
    const a1 = ((i + 1) / radialSegs) * Math.PI * 2;
    const aMid = 0.5 * (a0 + a1);
    const c0 = Math.cos(a0), s0 = Math.sin(a0);
    const c1 = Math.cos(a1), s1 = Math.sin(a1);
    const cm = Math.cos(aMid), sm = Math.sin(aMid);

    for (let j = 0; j < heightSegs; j++) {
      const z0 = (j / heightSegs) * lengthZ;
      const z1 = ((j + 1) / heightSegs) * lengthZ;
      mb.addQuad(
        [radius * c0, radius * s0, z0],
        [radius * c1, radius * s1, z0],
        [radius * c1, radius * s1, z1],
        [radius * c0, radius * s0, z1],
        [cm, sm, 0],
      );
    }

    // Bottom cap (z = 0, outward -Z)
    mb.addTriangle(
      [0, 0, 0],
      [radius * c1, radius * s1, 0],
      [radius * c0, radius * s0, 0],
      [0, 0, -1],
    );
    // Top cap (z = lengthZ, outward +Z)
    mb.addTriangle(
      [0, 0, lengthZ],
      [radius * c0, radius * s0, lengthZ],
      [radius * c1, radius * s1, lengthZ],
      [0, 0, 1],
    );
  }
  return mb.build(name);
}

function makeHollowCylinder(
  name: string,
  rOut: number,
  rIn: number,
  lengthZ: number,
  radialSegs = 32,
  heightSegs = 10,
): TessellatedPart {
  const mb = new TestMeshBuilder();
  for (let i = 0; i < radialSegs; i++) {
    const a0 = (i / radialSegs) * Math.PI * 2;
    const a1 = ((i + 1) / radialSegs) * Math.PI * 2;
    const aMid = 0.5 * (a0 + a1);
    const c0 = Math.cos(a0), s0 = Math.sin(a0);
    const c1 = Math.cos(a1), s1 = Math.sin(a1);
    const cm = Math.cos(aMid), sm = Math.sin(aMid);

    for (let j = 0; j < heightSegs; j++) {
      const z0 = (j / heightSegs) * lengthZ;
      const z1 = ((j + 1) / heightSegs) * lengthZ;

      mb.addQuad(
        [rOut * c0, rOut * s0, z0],
        [rOut * c1, rOut * s1, z0],
        [rOut * c1, rOut * s1, z1],
        [rOut * c0, rOut * s0, z1],
        [cm, sm, 0],
      );
      mb.addQuad(
        [rIn * c0, rIn * s0, z0],
        [rIn * c0, rIn * s0, z1],
        [rIn * c1, rIn * s1, z1],
        [rIn * c1, rIn * s1, z0],
        [-cm, -sm, 0],
      );
    }

    mb.addQuad(
      [rIn * c0, rIn * s0, 0],
      [rOut * c0, rOut * s0, 0],
      [rOut * c1, rOut * s1, 0],
      [rIn * c1, rIn * s1, 0],
      [0, 0, -1],
    );
    mb.addQuad(
      [rIn * c0, rIn * s0, lengthZ],
      [rIn * c1, rIn * s1, lengthZ],
      [rOut * c1, rOut * s1, lengthZ],
      [rOut * c0, rOut * s0, lengthZ],
      [0, 0, 1],
    );
  }
  return mb.build(name);
}

describe('B-Rep Mesh Quality & Manifold Auditor (auditBRepMeshQuality)', () => {
  it('audits a closed watertight box across split face groups with 0 open & 0 non-manifold edges', () => {
    const box = makeBox('closed_box', 20, 20, 20, 4, 4, 4);
    const audit = auditBRepMeshQuality([box]);

    expect(audit.partCount).toBe(1);
    expect(audit.triangleCount).toBe(6 * 4 * 4 * 2);
    expect(audit.vertexCount).toBeGreaterThan(0);
    expect(audit.openBoundaryEdges).toBe(0);
    expect(audit.nonManifoldEdges).toBe(0);
    expect(audit.watertight).toBe(true);
    expect(audit.minAngleDeg).toBeCloseTo(45, 1);
    expect(audit.maxAspectRatio).toBeCloseTo((1 + Math.SQRT2) / Math.sqrt(3), 2);
    expect(audit.sliverPercent).toBe(0);
    expect(audit.qualityScore).toBe(100);
  });

  it('detects open boundary edges when a face is deleted from a box', () => {
    const openBox = makeBox('open_box', 20, 20, 20, 4, 4, 4, undefined, 'top');
    const audit = auditBRepMeshQuality([openBox]);

    expect(audit.watertight).toBe(false);
    expect(audit.openBoundaryEdges).toBe(16); // 4 sides * 4 segments around missing top perimeter
    expect(audit.nonManifoldEdges).toBe(0);
    expect(audit.qualityScore).toBeLessThan(90);
  });

  it('detects non-manifold T-junction edges and sliver triangles (<10 deg)', () => {
    const mb = new TestMeshBuilder();
    mb.addBoxSurface(0, 0, 0, 10, 10, 10, 1, 1, 1);
    // Add a 3rd fin triangle attached to edge (0,0,0)-(10,0,0) -> non-manifold edge!
    // Make it a sharp sliver triangle (< 5 deg apex)
    mb.addTriangle([0, 0, 0], [10, 0, 0], [5, -0.3, 0]);
    const badPart = mb.build('non_manifold_sliver');
    const audit = auditBRepMeshQuality([badPart]);

    expect(audit.watertight).toBe(false);
    expect(audit.nonManifoldEdges).toBeGreaterThanOrEqual(1);
    expect(audit.openBoundaryEdges).toBeGreaterThanOrEqual(2);
    expect(audit.minAngleDeg).toBeLessThan(10);
    expect(audit.sliverPercent).toBeGreaterThan(0);
    expect(audit.qualityScore).toBeLessThan(70);
  });

  it('audits a dense >50,000-triangle watertight mesh rapidly (< 50 ms)', () => {
    // 6 faces * 66 * 66 * 2 = 52,272 triangles
    const denseCube = makeBox('dense_52k', 40, 40, 40, 66, 66, 66);
    expect(denseCube.indices.length / 3).toBeGreaterThan(50000);

    const t0 = performance.now();
    const audit = auditBRepMeshQuality([denseCube]);
    const elapsedMs = performance.now() - t0;

    expect(audit.watertight).toBe(true);
    expect(audit.openBoundaryEdges).toBe(0);
    expect(audit.nonManifoldEdges).toBe(0);
    expect(audit.triangleCount).toBe(52272);
    expect(elapsedMs).toBeLessThan(50);
  });

  it('handles empty part arrays gracefully without NaNs', () => {
    const audit = auditBRepMeshQuality([]);
    expect(audit.partCount).toBe(0);
    expect(audit.triangleCount).toBe(0);
    expect(audit.watertight).toBe(false);
    expect(audit.qualityScore).toBe(0);
  });
});

describe('Adaptive Boundary-Conforming 3D Hexahedral (H8) Mesher (buildConformingHexMesh)', () => {
  const beam = makeBox('beam', 60, 10, 10, 8, 3, 3);
  const cylinder = makeSolidCylinder('cyl', 10, 40, 32, 10);

  it('refines element count monotonically across coarse < medium < fine < ultra', () => {
    expect(DENSITY_TO_RES).toEqual({ coarse: 8, medium: 12, fine: 16, ultra: 20 });

    const mCoarse = buildConformingHexMesh(beam, { density: 'coarse' });
    const mMedium = buildConformingHexMesh(beam, { density: 'medium' });
    const mFine = buildConformingHexMesh(beam, { density: 'fine' });
    const mUltra = buildConformingHexMesh(beam, { density: 'ultra' });

    expect(mCoarse.quality.elementCount).toBeGreaterThan(0);
    expect(mCoarse.quality.elementCount).toBeLessThan(mMedium.quality.elementCount);
    expect(mMedium.quality.elementCount).toBeLessThan(mFine.quality.elementCount);
    expect(mFine.quality.elementCount).toBeLessThan(mUltra.quality.elementCount);

    for (const m of [mCoarse, mMedium, mFine, mUltra]) {
      expect(m.quality.minJacobian).toBeGreaterThan(0.2);
      expect(m.quality.meanJacobian).toBeGreaterThan(0.2);
      expect(m.quality.dofCount).toBe(m.quality.nodeCount * 3);
      expect(m.wireframeEdges.length).toBeGreaterThan(0);
      expect(m.wireframeEdges.length % 6).toBe(0);
    }
  });

  it('projects curved cylinder boundary nodes smoothly toward true B-Rep surface with minJacobian > 0.2', () => {
    const regularMesh = buildConformingHexMesh(cylinder, {
      density: 'medium',
      conforming: false,
    });
    const conformingMesh = buildConformingHexMesh(cylinder, {
      density: 'medium',
      conforming: true,
    });

    expect(conformingMesh.quality.elementCount).toBe(regularMesh.quality.elementCount);
    expect(conformingMesh.quality.conforming).toBe(true);
    expect(conformingMesh.quality.minJacobian).toBeGreaterThan(0.2);
    expect(conformingMesh.quality.meanJacobian).toBeGreaterThan(0.5);
    expect(conformingMesh.quality.conformingCoveragePct).toBeGreaterThan(50);

    // Measure mean radial error on side-wall boundary nodes (0.5 < z < 39.5) vs true radius R = 10
    const meanRadialError = (m: typeof regularMesh): number => {
      let errSum = 0;
      let count = 0;
      const nCount = m.quality.nodeCount;
      for (let n = 0; n < nCount; n++) {
        if (!m.isBoundaryNode[n]) continue;
        const x = m.nodeCoords[n * 3];
        const y = m.nodeCoords[n * 3 + 1];
        const z = m.nodeCoords[n * 3 + 2];
        if (z <= 0.5 || z >= 39.5) continue;
        errSum += Math.abs(Math.hypot(x, y) - 10);
        count++;
      }
      return count > 0 ? errSum / count : Infinity;
    };

    expect(meanRadialError(conformingMesh)).toBeLessThan(meanRadialError(regularMesh));

    // Wireframe segments must be valid and strictly finite
    expect(conformingMesh.wireframeEdges.length).toBeGreaterThan(100);
    for (let i = 0; i < conformingMesh.wireframeEdges.length; i++) {
      expect(Number.isFinite(conformingMesh.wireframeEdges[i])).toBe(true);
    }
  });

  it('preserves strictly positive Jacobian (> 0.2) on thin sheets and curved hollow cylinders', () => {
    const thinSheet = makeBox('thin_sheet', 40, 40, 0.5, 6, 6, 1);
    const hollowTube = makeHollowCylinder('hollow_cyl', 10, 7, 40, 32, 10);

    const mThin = buildConformingHexMesh(thinSheet, { density: 'medium', conforming: true });
    const mTube = buildConformingHexMesh(hollowTube, { density: 'medium', conforming: true });

    expect(mThin.quality.elementCount).toBeGreaterThan(10);
    expect(mThin.quality.minJacobian).toBeGreaterThan(0.2);

    expect(mTube.quality.elementCount).toBeGreaterThan(40);
    expect(mTube.quality.minJacobian).toBeGreaterThan(0.2);
    expect(mTube.wireframeEdges.length).toBeGreaterThan(0);
  });
});

describe('Multi-Load 3D Voxel-FEM Engine — All 6 Industrial Load Types', () => {
  const bar60 = makeBox('bar_60x10x10', 60, 10, 10, 12, 4, 4);

  it('Load 1 (force): resolves normal-in and normal-out directions oppositely', () => {
    const rIn = solveVoxelFem([bar60], {
      materialId: 'al6061',
      fixedFaces: ['left'],
      loads: [
        {
          id: 'f-in',
          kind: 'force',
          label: 'Compress',
          face: 'right',
          direction: 'normal-in',
          magnitudeN: 1000,
          enabled: true,
        },
      ],
    });
    const rOut = solveVoxelFem([bar60], {
      materialId: 'al6061',
      fixedFaces: ['left'],
      loads: [
        {
          id: 'f-out',
          kind: 'force',
          label: 'Tension',
          face: 'right',
          direction: 'normal-out',
          magnitudeN: 1000,
          enabled: true,
        },
      ],
    });

    expect(rIn.converged).toBe(true);
    expect(rOut.converged).toBe(true);
    expect(rIn.activeLoadCount).toBe(1);

    const pos = bar60.positions;
    const dIn = rIn.vertexDisplacementsMm[bar60.name];
    const dOut = rOut.vertexDisplacementsMm[bar60.name];

    let sumInDx = 0, sumOutDx = 0, nRight = 0;
    for (let i = 0; i < pos.length; i += 3) {
      if (pos[i] >= 59.99) {
        sumInDx += dIn[i];
        sumOutDx += dOut[i];
        nRight++;
      }
    }
    expect(nRight).toBeGreaterThan(0);
    expect(sumInDx / nRight).toBeLessThan(-0.005); // Compression (-X)
    expect(sumOutDx / nRight).toBeGreaterThan(0.005); // Tension (+X)
    expect(Math.abs(sumInDx + sumOutDx) / nRight).toBeLessThan(1e-5);
  });

  it('Load 2 (pressure): 10 MPa on 10x10 mm face equals 1000 N normal-in force exactly', () => {
    const rPressure = solveVoxelFem([bar60], {
      materialId: 'al6061',
      fixedFaces: ['left'],
      loads: [
        {
          id: 'p1',
          kind: 'pressure',
          label: '10 MPa Compression',
          face: 'right',
          pressureMPa: 10,
          enabled: true,
        },
      ],
    });

    const rForce = solveVoxelFem([bar60], {
      materialId: 'al6061',
      fixedFaces: ['left'],
      loads: [
        {
          id: 'f1',
          kind: 'force',
          label: '1000 N Compression',
          face: 'right',
          direction: 'normal-in',
          magnitudeN: 1000,
          enabled: true,
        },
      ],
    });

    expect(rPressure.converged).toBe(true);
    expect(rForce.converged).toBe(true);
    // Exact equivalence: 10 MPa * (10 mm * 10 mm) = 1000 N
    expect(rPressure.loadNewtons).toBeCloseTo(1000, 1);
    expect(rPressure.maxDeflectionMm).toBeCloseTo(rForce.maxDeflectionMm, 5);
    expect(rPressure.peakStressMPa).toBeCloseTo(rForce.peakStressMPa, 4);
  });

  it('Load 3 (torque): 10 N·m around X on square shaft produces twisting shear with opposite corner displacements', () => {
    const shaft = makeBox('shaft_40x10x10', 40, 10, 10, 8, 4, 4);
    const report = solveVoxelFem([shaft], {
      materialId: 'al6061',
      fixedFaces: ['left'],
      loads: [
        {
          id: 't1',
          kind: 'torque',
          label: '10 Nm Twist',
          face: 'right',
          axis: 'X',
          torqueNm: 10,
          enabled: true,
        },
      ],
    });

    expect(report.converged).toBe(true);
    expect(report.peakStressMPa).toBeGreaterThan(20);
    expect(report.maxDeflectionMm).toBeGreaterThan(0.01);

    const pos = shaft.positions;
    const disp = report.vertexDisplacementsMm[shaft.name];

    // Right-hand rule around +X at x = 40 (centroid y=5, z=5):
    // Top-right corner (y=10, z=10): r=(0,+5,+5) -> X x r = (0, -5, +5) => dy < 0, dz > 0
    // Bottom-left corner (y=0, z=0): r=(0,-5,-5) -> X x r = (0, +5, -5) => dy > 0, dz < 0
    let topRightDy = 0, topRightDz = 0, topRightN = 0;
    let botLeftDy = 0, botLeftDz = 0, botLeftN = 0;

    for (let i = 0; i < pos.length; i += 3) {
      const x = pos[i], y = pos[i + 1], z = pos[i + 2];
      if (x < 39.99) continue;
      if (y > 9.9 && z > 9.9) {
        topRightDy += disp[i + 1];
        topRightDz += disp[i + 2];
        topRightN++;
      } else if (y < 0.1 && z < 0.1) {
        botLeftDy += disp[i + 1];
        botLeftDz += disp[i + 2];
        botLeftN++;
      }
    }

    expect(topRightN).toBeGreaterThan(0);
    expect(botLeftN).toBeGreaterThan(0);
    expect(topRightDy / topRightN).toBeLessThan(-0.005);
    expect(topRightDz / topRightN).toBeGreaterThan(0.005);
    expect(botLeftDy / botLeftN).toBeGreaterThan(0.005);
    expect(botLeftDz / botLeftN).toBeLessThan(-0.005);
  });

  it('Load 4 (bearing): produces non-zero asymmetric half-arc radial loading & linear scaling', () => {
    const r200 = solveVoxelFem([bar60], {
      materialId: 'al6061',
      fixedFaces: ['left'],
      loads: [
        {
          id: 'b1',
          kind: 'bearing',
          label: 'Bearing 200N',
          face: 'right',
          direction: '-Z',
          magnitudeN: 200,
          enabled: true,
        },
      ],
    });
    const r400 = solveVoxelFem([bar60], {
      materialId: 'al6061',
      fixedFaces: ['left'],
      loads: [
        {
          id: 'b2',
          kind: 'bearing',
          label: 'Bearing 400N',
          face: 'right',
          direction: '-Z',
          magnitudeN: 400,
          enabled: true,
        },
      ],
    });

    expect(r200.converged).toBe(true);
    expect(r200.peakStressMPa).toBeGreaterThan(20);
    expect(r200.maxDeflectionMm).toBeGreaterThan(0.1);
    expect(r400.maxDeflectionMm / r200.maxDeflectionMm).toBeCloseTo(2.0, 2);
    expect(r400.peakStressMPa / r200.peakStressMPa).toBeCloseTo(2.0, 2);

    // Loaded bottom edge (z = 0) at x = 60 deflects strictly more downward than unloaded top edge (z = 10)
    const pos = bar60.positions;
    const disp = r200.vertexDisplacementsMm[bar60.name];
    let botDz = 0, botN = 0, topDz = 0, topN = 0;
    for (let i = 0; i < pos.length; i += 3) {
      if (pos[i] < 59.99) continue;
      if (pos[i + 2] <= 0.01) {
        botDz += disp[i + 2];
        botN++;
      } else if (pos[i + 2] >= 9.99) {
        topDz += disp[i + 2];
        topN++;
      }
    }
    expect(Math.abs(botDz / botN)).toBeGreaterThan(Math.abs(topDz / topN));
  });

  it('Load 5 (gravity): self-weight scales linearly with gMultiplier and reflects material density & specific stiffness', () => {
    const gravity10G: FemLoadItem[] = [
      {
        id: 'g10',
        kind: 'gravity',
        label: '10G Shock',
        gMultiplier: 10,
        direction: '-Z',
        enabled: true,
      },
    ];
    const gravity1G: FemLoadItem[] = [
      {
        id: 'g1',
        kind: 'gravity',
        label: '1G Gravity',
        gMultiplier: 1,
        direction: '-Z',
        enabled: true,
      },
    ];

    const rSteel10G = solveVoxelFem([bar60], {
      materialId: 'steel304',
      fixedFaces: ['left'],
      loads: gravity10G,
    });
    const rSteel1G = solveVoxelFem([bar60], {
      materialId: 'steel304',
      fixedFaces: ['left'],
      loads: gravity1G,
    });
    const rPla10G = solveVoxelFem([bar60], {
      materialId: 'pla',
      fixedFaces: ['left'],
      loads: gravity10G,
    });
    const rCarbon10G = solveVoxelFem([bar60], {
      materialId: 'carbon',
      fixedFaces: ['left'],
      loads: gravity10G,
    });
    const rAl10G = solveVoxelFem([bar60], {
      materialId: 'al6061',
      fixedFaces: ['left'],
      loads: gravity10G,
    });

    expect(rSteel10G.converged).toBe(true);
    expect(rPla10G.converged).toBe(true);

    // Exact 10x linear scaling with gMultiplier
    expect(rSteel10G.maxDeflectionMm / rSteel1G.maxDeflectionMm).toBeCloseTo(10, 1);
    expect(rSteel10G.peakStressMPa / rSteel1G.peakStressMPa).toBeCloseTo(10, 1);

    // Exact density scaling of body weight & self-weight stress: Steel (8.0) / PLA (1.24) = 6.45x
    expect(rSteel10G.loadNewtons / rPla10G.loadNewtons).toBeCloseTo(8.0 / 1.24, 2);
    expect(rSteel10G.peakStressMPa / rPla10G.peakStressMPa).toBeGreaterThan(5.8);
    expect(rSteel10G.peakStressMPa / rPla10G.peakStressMPa).toBeLessThan(7.2);

    // Specific stiffness (rho / E) controls gravitational sag:
    // Steel (8.0/193 = 0.04145) > Al 6061 (2.7/68.9 = 0.03919) > Carbon (1.55/70 = 0.02214)
    expect(rSteel10G.maxDeflectionMm).toBeGreaterThan(rAl10G.maxDeflectionMm);
    expect(rSteel10G.maxDeflectionMm).toBeGreaterThan(rCarbon10G.maxDeflectionMm * 1.5);
    // Flexible PLA (1.24/3.5 = 0.3543) sags strictly more than stiff Steel under its own weight
    expect(rPla10G.maxDeflectionMm / rSteel10G.maxDeflectionMm).toBeGreaterThan(7.5);
  });

  it('Load 6 (thermal): free cantilever expands by exact alpha*L*dT with <2 MPa stress; doubly-clamped bar develops >100 MPa stress', () => {
    const thermal100C: FemLoadItem[] = [
      {
        id: 'th1',
        kind: 'thermal',
        label: '+100C Heating',
        deltaTempC: 100,
        enabled: true,
      },
    ];

    // Expected Al 6061 free expansion: L * alpha * dT = 60 * 23.1e-6 * 100 = 0.1386 mm
    const expectedExpansionMm = 60 * MATERIAL_CTE_PPM_PER_C.al6061 * 1e-6 * 100;
    // Expected Al 6061 constrained axial stress: E * alpha * dT = 68900 * 23.1e-6 * 100 = 159.159 MPa
    const expectedConstrainedMPa = 68900 * MATERIAL_CTE_PPM_PER_C.al6061 * 1e-6 * 100;

    const rFree = solveVoxelFem([bar60], {
      materialId: 'al6061',
      fixedFaces: ['left'],
      loads: thermal100C,
    });
    const rClamped = solveVoxelFem([bar60], {
      materialId: 'al6061',
      fixedFaces: ['left', 'right'],
      loads: thermal100C,
    });

    expect(rFree.converged).toBe(true);
    expect(rClamped.converged).toBe(true);

    // Check exact axial expansion at right end (x = 60) of free bar
    const pos = bar60.positions;
    const dispFree = rFree.vertexDisplacementsMm[bar60.name];
    let tipDxSum = 0;
    let tipCount = 0;
    for (let i = 0; i < pos.length; i += 3) {
      if (pos[i] >= 59.99) {
        tipDxSum += dispFree[i];
        tipCount++;
      }
    }
    const meanTipDx = tipDxSum / tipCount;
    expect(meanTipDx).toBeCloseTo(expectedExpansionMm, 3);
    expect(rFree.maxDeflectionMm).toBeGreaterThan(expectedExpansionMm * 0.98);
    expect(rFree.maxDeflectionMm).toBeLessThan(expectedExpansionMm * 1.03);
    // Free unconstrained bar must have near-zero thermal stress (< 2 MPa)
    expect(rFree.peakStressMPa).toBeLessThan(2.0);

    // Doubly-clamped bar must block axial expansion and develop exact -E*alpha*dT stress (> 100 MPa)
    expect(rClamped.peakStressMPa).toBeGreaterThan(100);
    expect(rClamped.peakStressMPa).toBeCloseTo(expectedConstrainedMPa, 0);

    // Cooling (-100C) on free bar contracts axially by exact -alpha*L*dT with near-zero stress
    const rCoolFree = solveVoxelFem([bar60], {
      materialId: 'al6061',
      fixedFaces: ['left'],
      loads: [
        {
          id: 'th-cool',
          kind: 'thermal',
          label: '-100C Cooling',
          deltaTempC: -100,
          enabled: true,
        },
      ],
    });
    const dispCool = rCoolFree.vertexDisplacementsMm[bar60.name];
    let coolTipDxSum = 0;
    let coolTipCount = 0;
    for (let i = 0; i < pos.length; i += 3) {
      if (pos[i] >= 59.99) {
        coolTipDxSum += dispCool[i];
        coolTipCount++;
      }
    }
    expect(coolTipDxSum / coolTipCount).toBeCloseTo(-expectedExpansionMm, 3);
    expect(rCoolFree.peakStressMPa).toBeLessThan(2.0);
  });

  it('supports multiple simultaneous fixed faces and reduces deflection when doubly supported', () => {
    const topLoad: FemLoadItem[] = [
      {
        id: 'p-top',
        kind: 'pressure',
        label: 'Top 2 MPa',
        face: 'top',
        pressureMPa: 2.0,
        enabled: true,
      },
    ];

    const rCantilever = solveVoxelFem([bar60], {
      materialId: 'al6061',
      fixedFaces: ['left'],
      loads: topLoad,
    });
    const rDoublyFixed = solveVoxelFem([bar60], {
      materialId: 'al6061',
      fixedFaces: ['left', 'right'],
      loads: topLoad,
    });

    expect(rCantilever.converged).toBe(true);
    expect(rDoublyFixed.converged).toBe(true);
    // Fixing both ends drastically stiffens the beam compared to cantilever
    expect(rDoublyFixed.maxDeflectionMm).toBeLessThan(rCantilever.maxDeflectionMm * 0.15);
  });

  it('superposes all 6 load types together cleanly and respects enabled/disabled flags', () => {
    const allLoads: FemLoadItem[] = [
      { id: 'l1', kind: 'force', label: 'Tip Force', face: 'right', direction: '-Z', magnitudeN: 100, enabled: true },
      { id: 'l2', kind: 'pressure', label: 'Top Pressure', face: 'top', pressureMPa: 0.5, enabled: true },
      { id: 'l3', kind: 'torque', label: 'Twist', face: 'right', axis: 'X', torqueNm: 2, enabled: true },
      { id: 'l4', kind: 'bearing', label: 'Bearing', face: 'right', direction: '+Y', magnitudeN: 50, enabled: true },
      { id: 'l5', kind: 'gravity', label: 'Gravity', gMultiplier: 1, direction: '-Z', enabled: true },
      { id: 'l6', kind: 'thermal', label: 'Thermal', deltaTempC: 40, enabled: true },
      { id: 'l7', kind: 'force', label: 'Disabled Huge Load', face: 'right', direction: '-Z', magnitudeN: 999999, enabled: false },
    ];

    const combined = solveVoxelFem([bar60], {
      materialId: 'al6061',
      fixedFaces: ['left'],
      loads: allLoads,
      density: 'medium',
      conforming: true,
    });

    expect(combined.converged).toBe(true);
    expect(combined.activeLoadCount).toBe(6);
    expect(combined.peakStressMPa).toBeGreaterThan(10);
    expect(combined.peakStressMPa).toBeLessThan(5000); // Disabled 999,999N load was ignored!
    expect(combined.meshQuality).toBeDefined();
    expect(combined.meshQuality!.minJacobian).toBeGreaterThan(0.2);
    expect(combined.wireframeEdges?.[bar60.name]?.length).toBeGreaterThan(0);

    // Exact linear superposition verification: u(force + gravity) === u(force) + u(gravity)
    const rA = solveVoxelFem([bar60], {
      materialId: 'al6061',
      fixedFaces: ['left'],
      loads: [allLoads[0]],
    });
    const rB = solveVoxelFem([bar60], {
      materialId: 'al6061',
      fixedFaces: ['left'],
      loads: [allLoads[4]],
    });
    const rAB = solveVoxelFem([bar60], {
      materialId: 'al6061',
      fixedFaces: ['left'],
      loads: [allLoads[0], allLoads[4]],
    });
    expect(rAB.maxDeflectionMm).toBeCloseTo(rA.maxDeflectionMm + rB.maxDeflectionMm, 4);
  });

  it('solves multi-load conforming FEA on a curved hollow cylinder cleanly', () => {
    const hollow = makeHollowCylinder('tube_multi', 10, 7, 45, 32, 10);
    const report = solveVoxelFem([hollow], {
      materialId: 'steel304',
      fixedFaces: ['bottom'],
      density: 'medium',
      conforming: true,
      loads: [
        { id: 't', kind: 'torque', label: 'Torsion', face: 'top', axis: 'Z', torqueNm: 15, enabled: true },
        { id: 'p', kind: 'pressure', label: 'Axial Pressure', face: 'top', pressureMPa: 5, enabled: true },
        { id: 'th', kind: 'thermal', label: '+50C', deltaTempC: 50, enabled: true },
      ],
    });

    expect(report.converged).toBe(true);
    expect(report.activeLoadCount).toBe(3);
    expect(report.meshQuality!.minJacobian).toBeGreaterThan(0.2);
    expect(report.peakStressMPa).toBeGreaterThan(5);
    expect(report.maxDeflectionMm).toBeGreaterThan(0.01);
    expect(report.wireframeEdges?.[hollow.name]?.length).toBeGreaterThan(100);
  });

  it('recovers Roark annular axial stiffness & stress on hollow bore tubes via cut-cell FCM and preserves exact free thermal expansion', () => {
    const rOut = 15;
    const rIn = 12;
    const L = 60;
    const F = 5000;
    const E = 193000; // Steel 304 (MPa)
    const A = Math.PI * (rOut * rOut - rIn * rIn); // 254.469 mm^2
    const exactDelta = (F * L) / (E * A); // 0.006108 mm
    const exactSigma = F / A; // 19.65 MPa

    const tube = makeHollowCylinder('roark_tube', rOut, rIn, L, 48, 12);

    const fineRep = solveVoxelFem([tube], {
      materialId: 'steel304',
      fixedFaces: ['bottom'],
      loadNewtons: F,
      loadDirection: '+Z',
      resolution: 16,
    });
    expect(fineRep.converged).toBe(true);
    expect(fineRep.solveMs).toBeLessThan(400);

    const disp = fineRep.vertexDisplacementsMm[tube.name];
    let topUzSum = 0;
    let topCount = 0;
    for (let i = 0; i < tube.positions.length; i += 3) {
      if (tube.positions[i + 2] >= L - 1e-3) {
        topUzSum += disp[i + 2];
        topCount++;
      }
    }
    const meanTopUz = topUzSum / topCount;
    const errPct = (Math.abs(meanTopUz - exactDelta) / exactDelta) * 100;
    expect(errPct).toBeLessThan(5.0);
    expect(fineRep.peakStressMPa).toBeGreaterThan(exactSigma * 0.85);
    expect(fineRep.peakStressMPa).toBeLessThan(exactSigma * 1.45);

    // Medium density (res=12) also retains high annular stiffness accuracy
    const medRep = solveVoxelFem([tube], {
      materialId: 'steel304',
      fixedFaces: ['bottom'],
      loadNewtons: F,
      loadDirection: '+Z',
      density: 'medium',
    });
    expect(medRep.converged).toBe(true);
    const medDisp = medRep.vertexDisplacementsMm[tube.name];
    let medTopSum = 0;
    let medTopN = 0;
    for (let i = 0; i < tube.positions.length; i += 3) {
      if (tube.positions[i + 2] >= L - 1e-3) {
        medTopSum += medDisp[i + 2];
        medTopN++;
      }
    }
    const medErrPct = (Math.abs(medTopSum / medTopN - exactDelta) / exactDelta) * 100;
    expect(medErrPct).toBeLessThan(12.0);

    // Exact thermoelastic consistency on curved hollow tube: free +100C heating expands by
    // exact alpha*L*dT with near-zero stress (< 2 MPa) under both FCM scaling & Gauss extrapolation
    const expectedExpMm = L * MATERIAL_CTE_PPM_PER_C.steel304 * 1e-6 * 100;
    const thRep = solveVoxelFem([tube], {
      materialId: 'steel304',
      fixedFaces: ['bottom'],
      density: 'medium',
      loads: [
        {
          id: 'th-tube',
          kind: 'thermal',
          label: '+100C Free Tube',
          deltaTempC: 100,
          enabled: true,
        },
      ],
    });
    expect(thRep.converged).toBe(true);
    const thDisp = thRep.vertexDisplacementsMm[tube.name];
    let thTopSum = 0;
    let thTopN = 0;
    for (let i = 0; i < tube.positions.length; i += 3) {
      if (tube.positions[i + 2] >= L - 1e-3) {
        thTopSum += thDisp[i + 2];
        thTopN++;
      }
    }
    expect(thTopSum / thTopN).toBeCloseTo(expectedExpMm, 3);
    expect(thRep.peakStressMPa).toBeLessThan(2.0);
  });
});

describe('Mesh Convergence Study (runMeshConvergenceStudy)', () => {
  it('runs coarse -> medium -> fine refinement with monotonically increasing elements and finite convergence deltas', () => {
    const beam = makeBox('conv_beam', 60, 10, 10, 12, 4, 4);
    const result = runMeshConvergenceStudy([beam], {
      materialId: 'al6061',
      fixedFaces: ['left'],
      loads: [
        {
          id: 'tip',
          kind: 'force',
          label: '100N Tip',
          face: 'right',
          direction: '-Z',
          magnitudeN: 100,
          enabled: true,
        },
      ],
    });

    expect(result.points).toHaveLength(3);
    expect(result.points.map((p) => p.density)).toEqual(['coarse', 'medium', 'fine']);
    expect(result.points[0].elementCount).toBeLessThan(result.points[1].elementCount);
    expect(result.points[1].elementCount).toBeLessThan(result.points[2].elementCount);

    for (const pt of result.points) {
      expect(pt.maxDeflectionMm).toBeGreaterThan(0.05);
      expect(pt.peakStressMPa).toBeGreaterThan(10);
      expect(pt.solveMs).toBeGreaterThanOrEqual(0);
    }

    expect(Number.isFinite(result.deflectionDeltaPct)).toBe(true);
    expect(Number.isFinite(result.stressDeltaPct)).toBe(true);
    expect(result.deflectionDeltaPct).toBeGreaterThanOrEqual(0);
    expect(result.stressDeltaPct).toBeGreaterThanOrEqual(0);
    expect(result.deflectionDeltaPct).toBeLessThan(12);
    expect(result.converged).toBe(true);
  });
});
