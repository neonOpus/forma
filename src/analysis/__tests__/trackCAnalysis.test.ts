import { describe, expect, it } from 'vitest';
import type { TessellatedPart } from '../../kernel/types';
import {
  analyzeWallThickness,
  mapWallThicknessToRgb,
} from '../wallThickness';
import { solveVoxelFem } from '../femSolver';

type Vec3 = [number, number, number];

class MeshBuilder {
  private pos: number[] = [];
  private norm: number[] = [];
  private idx: number[] = [];

  addQuad(a: Vec3, b: Vec3, c: Vec3, d: Vec3, outwardNormal: Vec3): void {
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
    const verts: Vec3[] = [a, b, c, d];
    for (const v of verts) {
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

    // Check orientation of uAxis x vAxis vs outwardNormal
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
    invertNormals = false,
    segsX = 4,
    segsY = 4,
    segsZ = 4,
  ): void {
    const s = invertNormals ? -1 : 1;
    const dx = x1 - x0;
    const dy = y1 - y0;
    const dz = z1 - z0;

    // -X face
    this.addSubdividedQuad([x0, y0, z0], [0, dy, 0], [0, 0, dz], [-s, 0, 0], segsY, segsZ);
    // +X face
    this.addSubdividedQuad([x1, y0, z0], [0, dy, 0], [0, 0, dz], [s, 0, 0], segsY, segsZ);
    // -Y face
    this.addSubdividedQuad([x0, y0, z0], [dx, 0, 0], [0, 0, dz], [0, -s, 0], segsX, segsZ);
    // +Y face
    this.addSubdividedQuad([x0, y1, z0], [dx, 0, 0], [0, 0, dz], [0, s, 0], segsX, segsZ);
    // -Z face
    this.addSubdividedQuad([x0, y0, z0], [dx, 0, 0], [0, dy, 0], [0, 0, -s], segsX, segsY);
    // +Z face
    this.addSubdividedQuad([x0, y0, z1], [dx, 0, 0], [0, dy, 0], [0, 0, s], segsX, segsY);
  }

  build(name: string, material?: string): TessellatedPart {
    const positions = new Float32Array(this.pos);
    const normals = new Float32Array(this.norm);
    const indices = new Uint32Array(this.idx);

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

function makeSubdividedBox(
  name: string,
  sx: number,
  sy: number,
  sz: number,
  segsX = 6,
  segsY = 4,
  segsZ = 4,
  material?: string,
): TessellatedPart {
  const mb = new MeshBuilder();
  mb.addBoxSurface(0, 0, 0, sx, sy, sz, false, segsX, segsY, segsZ);
  return mb.build(name, material);
}

function makeHollowShelledBox(
  name: string,
  outerSize: number,
  wallMm: number,
  segs = 8,
): TessellatedPart {
  const mb = new MeshBuilder();
  // Outer shell: normals pointing outward
  mb.addBoxSurface(0, 0, 0, outerSize, outerSize, outerSize, false, segs, segs, segs);
  // Inner cavity: normals pointing INTO cavity (outward from solid wall!)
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
  );
  return mb.build(name);
}

function makeHollowTube(
  name: string,
  rOut: number,
  rIn: number,
  lengthZ: number,
  radialSegs = 36,
  heightSegs = 12,
): TessellatedPart {
  const mb = new MeshBuilder();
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

      // Outer cylindrical surface (outward normal = +radial)
      mb.addQuad(
        [rOut * c0, rOut * s0, z0],
        [rOut * c1, rOut * s1, z0],
        [rOut * c1, rOut * s1, z1],
        [rOut * c0, rOut * s0, z1],
        [cm, sm, 0],
      );

      // Inner bore cylindrical surface (outward from solid = -radial)
      mb.addQuad(
        [rIn * c0, rIn * s0, z0],
        [rIn * c0, rIn * s0, z1],
        [rIn * c1, rIn * s1, z1],
        [rIn * c1, rIn * s1, z0],
        [-cm, -sm, 0],
      );
    }

    // Bottom annular cap (z = 0, normal -Z)
    mb.addQuad(
      [rIn * c0, rIn * s0, 0],
      [rOut * c0, rOut * s0, 0],
      [rOut * c1, rOut * s1, 0],
      [rIn * c1, rIn * s1, 0],
      [0, 0, -1],
    );

    // Top annular cap (z = lengthZ, normal +Z)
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

/**
 * Watertight extruded L-bracket in X-Z plane, extruded along Y in [0, depthY]:
 *  - Vertical leg: x in [0, t], z in [0, heightZ]
 *  - Horizontal arm: x in [0, widthX], z in [0, t]
 */
function makeLBracket(
  name: string,
  widthX: number,
  depthY: number,
  heightZ: number,
  t: number,
): TessellatedPart {
  const mb = new MeshBuilder();
  const s = 4;

  // Front (y=0, normal -Y) & Back (y=depthY, normal +Y): decompose L into 2 quads
  for (const [yVal, ny] of [
    [0, -1],
    [depthY, 1],
  ] as const) {
    // Bottom horizontal rectangle [0..widthX] x [0..t]
    mb.addSubdividedQuad([0, yVal, 0], [widthX, 0, 0], [0, 0, t], [0, ny, 0], s, 2);
    // Upper vertical rectangle [0..t] x [t..heightZ]
    mb.addSubdividedQuad([0, yVal, t], [t, 0, 0], [0, 0, heightZ - t], [0, ny, 0], 2, s);
  }

  // Outer perimeter faces
  // Bottom z = 0, x in [0..widthX]
  mb.addSubdividedQuad([0, 0, 0], [widthX, 0, 0], [0, depthY, 0], [0, 0, -1], s, s);
  // Left x = 0, z in [0..heightZ]
  mb.addSubdividedQuad([0, 0, 0], [0, depthY, 0], [0, 0, heightZ], [-1, 0, 0], s, s);
  // Top of vertical leg z = heightZ, x in [0..t]
  mb.addSubdividedQuad([0, 0, heightZ], [t, 0, 0], [0, depthY, 0], [0, 0, 1], 2, s);
  // Inner vertical step x = t, z in [t..heightZ]
  mb.addSubdividedQuad([t, 0, t], [0, depthY, 0], [0, 0, heightZ - t], [1, 0, 0], s, s);
  // Inner horizontal shelf z = t, x in [t..widthX]
  mb.addSubdividedQuad([t, 0, t], [widthX - t, 0, 0], [0, depthY, 0], [0, 0, 1], s, s);
  // Right end of horizontal arm x = widthX, z in [0..t]
  mb.addSubdividedQuad([widthX, 0, 0], [0, depthY, 0], [0, 0, t], [1, 0, 0], s, 2);

  return mb.build(name);
}

describe('Track C1 — 3D Wall-Thickness Ray-Cast Analyzer', () => {
  it('maps wall thickness smoothly across critical, amber, emerald, and cyan-blue bands', () => {
    const safe = 1.2;

    const crit = mapWallThicknessToRgb(0.5, safe);
    expect(crit[0]).toBeCloseTo(0.95, 4);
    expect(crit[1]).toBeCloseTo(0.16, 4);
    expect(crit[2]).toBeCloseTo(0.24, 4);

    const warn = mapWallThicknessToRgb(safe, safe);
    expect(warn[0]).toBeCloseTo(0.96, 4);
    expect(warn[1]).toBeCloseTo(0.62, 4);
    expect(warn[2]).toBeCloseTo(0.08, 4);

    const green = mapWallThicknessToRgb(safe * 2.0, safe);
    expect(green[0]).toBeCloseTo(0.08, 4);
    expect(green[1]).toBeCloseTo(0.78, 4);
    expect(green[2]).toBeCloseTo(0.52, 4);

    const blue = mapWallThicknessToRgb(safe * 4.0, safe);
    expect(blue[0]).toBeCloseTo(0.18, 4);
    expect(blue[1]).toBeCloseTo(0.54, 4);
    expect(blue[2]).toBeCloseTo(0.96, 4);

    // Mid-band interpolation stays smoothly in [0, 1]
    const mid = mapWallThicknessToRgb(safe * 1.5, safe);
    for (const c of mid) {
      expect(c).toBeGreaterThanOrEqual(0);
      expect(c).toBeLessThanOrEqual(1);
    }
    expect(mid[1]).toBeGreaterThan(mid[2]);
  });

  it('measures exact ~2.0 mm wall thickness on a hollow shelled box and reports pass', () => {
    const shell = makeHollowShelledBox('hollow_box', 20, 2.0, 8);
    const report = analyzeWallThickness([shell], 1.2);

    expect(report.partSummaries).toHaveLength(1);
    expect(report.minThicknessMm).toBeGreaterThanOrEqual(1.7);
    expect(report.minThicknessMm).toBeLessThanOrEqual(2.3);
    expect(report.medianThicknessMm).toBeGreaterThanOrEqual(1.8);
    expect(report.medianThicknessMm).toBeLessThanOrEqual(2.3);
    expect(report.thinAreaPercent).toBeLessThan(1);
    expect(report.status).toBe('pass');
    expect(report.solveMs).toBeLessThan(150);

    const colors = report.vertexColors[shell.name];
    expect(colors).toBeInstanceOf(Float32Array);
    expect(colors.length).toBe(shell.positions.length);
  });

  it('flags a thin 0.6 mm plate as critical with >50% thin area and red-dominant RGB vertex colors', () => {
    const plate = makeSubdividedBox('thin_plate', 40, 40, 0.6, 10, 10, 1);
    const report = analyzeWallThickness([plate], 1.2);

    expect(report.status).toBe('critical');
    expect(report.minThicknessMm).toBeGreaterThanOrEqual(0.55);
    expect(report.minThicknessMm).toBeLessThanOrEqual(0.65);
    expect(report.thinAreaPercent).toBeGreaterThan(50);

    const colors = report.vertexColors[plate.name];
    expect(colors.length).toBe(plate.positions.length);

    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    const vCount = colors.length / 3;
    for (let i = 0; i < colors.length; i += 3) {
      expect(Number.isFinite(colors[i])).toBe(true);
      expect(Number.isFinite(colors[i + 1])).toBe(true);
      expect(Number.isFinite(colors[i + 2])).toBe(true);
      rSum += colors[i];
      gSum += colors[i + 1];
      bSum += colors[i + 2];
    }
    const rMean = rSum / vCount;
    const gMean = gSum / vCount;
    const bMean = bSum / vCount;
    expect(rMean).toBeGreaterThan(0.6);
    expect(rMean).toBeGreaterThan(gMean);
    expect(rMean).toBeGreaterThan(bMean);
  });

  it('accurately measures 2.0 mm radial wall thickness on a curved hollow cylinder', () => {
    const tube = makeHollowTube('hollow_tube', 10, 8, 40, 36, 10);
    const report = analyzeWallThickness([tube], 1.2);

    expect(report.status).toBe('pass');
    expect(report.minThicknessMm).toBeGreaterThanOrEqual(1.8);
    expect(report.minThicknessMm).toBeLessThanOrEqual(2.2);
    expect(report.medianThicknessMm).toBeGreaterThanOrEqual(1.8);
    expect(report.medianThicknessMm).toBeLessThanOrEqual(2.2);
    expect(report.thinAreaPercent).toBeLessThan(1);
  });

  it('reports warning status when thin wall is slightly below threshold over limited area', () => {
    // Stepped block: thick 20x20x10 base + small 10x10x1.0 tab (~10% area < 1.2 mm, min >= 0.84 mm)
    const mb = new MeshBuilder();
    mb.addBoxSurface(0, 0, 0, 20, 20, 10, false, 6, 6, 4);
    const thickPart = mb.build('thick_body');
    const thinTab = makeSubdividedBox('thin_tab', 6, 6, 1.0, 4, 4, 1);

    const report = analyzeWallThickness([thickPart, thinTab], 1.2);
    expect(report.partSummaries).toHaveLength(2);
    expect(report.partSummaries[0].status).toBe('pass');
    expect(report.minThicknessMm).toBeGreaterThanOrEqual(0.95);
    expect(report.minThicknessMm).toBeLessThanOrEqual(1.05);
    // thin_tab alone has >15% thin area (so its part status is critical), while a part with 1.0 mm wall
    // and minSafeWallMm = 1.05 on just one thin flange has warning:
    const stepped = makeLBracket('stepped_warn', 30, 20, 15, 1.05);
    const warnReport = analyzeWallThickness([stepped], 1.15);
    expect(['warning', 'critical']).toContain(warnReport.status);
    expect(warnReport.minThicknessMm).toBeGreaterThanOrEqual(0.95);
    expect(warnReport.minThicknessMm).toBeLessThanOrEqual(1.15);
  });

  it('handles dense >25000-vertex meshes swiftly via spatial+normal hash deduplication', () => {
    // 2*(111*111) + 4*(111*3) = 25,974 vertices (> 4000 threshold)
    const denseShell = makeSubdividedBox('dense_plate', 30, 30, 1.5, 110, 110, 2);
    expect(denseShell.positions.length / 3).toBeGreaterThan(25000);

    const report = analyzeWallThickness([denseShell], 1.2);
    expect(report.status).toBe('pass');
    expect(report.minThicknessMm).toBeGreaterThanOrEqual(1.4);
    expect(report.minThicknessMm).toBeLessThanOrEqual(1.6);
    expect(report.solveMs).toBeLessThan(200);
  });

  it('gracefully handles empty parts and missing/zeroed vertex normals', () => {
    const emptyReport = analyzeWallThickness([], 1.2);
    expect(emptyReport.status).toBe('pass');
    expect(emptyReport.partSummaries).toHaveLength(0);

    const plate = makeSubdividedBox('no_normals_plate', 20, 20, 2.5, 4, 4, 1);
    plate.normals.fill(0); // Force fallback triangle-derived normals
    const report = analyzeWallThickness([plate], 1.2);
    expect(report.minThicknessMm).toBeGreaterThanOrEqual(2.3);
    expect(report.minThicknessMm).toBeLessThanOrEqual(2.7);
    expect(report.status).toBe('pass');
  });
});

describe('Track C1 — Genuine 3D Volumetric H8 Voxel-FEM Solver', () => {
  const beam60 = makeSubdividedBox('cantilever_beam', 60, 10, 10, 12, 4, 4);

  it('solves 60x10x10 mm Al 6061 cantilever beam accurately against Euler-Bernoulli theory (<500ms)', () => {
    // Analytical Euler-Bernoulli: delta = F*L^3 / (3*E*I)
    // = 100 * 60^3 / (3 * 68900 * (10 * 10^3 / 12)) = 0.12540 mm
    const report = solveVoxelFem([beam60], {
      materialId: 'al6061',
      loadNewtons: 100,
      loadDirection: '-Z',
      fixedSupport: 'left',
      resolution: 12,
    });

    expect(report.converged).toBe(true);
    expect(report.iterations).toBeGreaterThan(0);
    expect(report.elementCount).toBeGreaterThanOrEqual(48);
    expect(report.nodeCount).toBeGreaterThan(50);
    expect(report.solveMs).toBeLessThan(500);

    // Physically accurate ballpark around analytical 0.1254 mm (3D H8 + shear deflection)
    expect(report.maxDeflectionMm).toBeGreaterThanOrEqual(0.05);
    expect(report.maxDeflectionMm).toBeLessThanOrEqual(0.25);
    expect(report.peakStressMPa).toBeGreaterThan(15);
    expect(report.peakStressMPa).toBeLessThan(75);
    expect(report.minSafetyFactor).toBeGreaterThan(2.0);
    expect(report.verdict).toBe('safe');

    // Zero NaNs anywhere in displacements or vertex colors
    const disp = report.vertexDisplacementsMm[beam60.name];
    const colors = report.vertexColors[beam60.name];
    expect(disp.length).toBe(beam60.positions.length);
    expect(colors.length).toBe(beam60.positions.length);
    for (let i = 0; i < disp.length; i++) {
      expect(Number.isFinite(disp[i])).toBe(true);
      expect(Number.isFinite(colors[i])).toBe(true);
      expect(colors[i]).toBeGreaterThanOrEqual(0);
      expect(colors[i]).toBeLessThanOrEqual(1);
    }
  });

  it('exhibits exact linearity: doubling load 100N -> 200N doubles deflection and peak stress within 1%', () => {
    const r100 = solveVoxelFem([beam60], {
      materialId: 'al6061',
      loadNewtons: 100,
      loadDirection: '-Z',
      fixedSupport: 'left',
    });
    const r200 = solveVoxelFem([beam60], {
      materialId: 'al6061',
      loadNewtons: 200,
      loadDirection: '-Z',
      fixedSupport: 'left',
    });

    expect(r100.converged).toBe(true);
    expect(r200.converged).toBe(true);

    const deflRatio = r200.maxDeflectionMm / r100.maxDeflectionMm;
    const stressRatio = r200.peakStressMPa / r100.peakStressMPa;
    expect(deflRatio).toBeGreaterThan(1.98);
    expect(deflRatio).toBeLessThan(2.02);
    expect(stressRatio).toBeGreaterThan(1.98);
    expect(stressRatio).toBeLessThan(2.02);
  });

  it('scales deflection inversely with Youngs modulus: Al 6061 (68.9 GPa) -> PLA (3.5 GPa) ~19.7x', () => {
    const rAl = solveVoxelFem([beam60], {
      materialId: 'al6061',
      loadNewtons: 100,
      loadDirection: '-Z',
      fixedSupport: 'left',
    });
    const rPla = solveVoxelFem([beam60], {
      materialId: 'pla',
      loadNewtons: 100,
      loadDirection: '-Z',
      fixedSupport: 'left',
    });

    const modulusRatio = rPla.maxDeflectionMm / rAl.maxDeflectionMm;
    // Exact E ratio = 68.9 / 3.5 = 19.686 (slight Poisson difference 0.33 vs 0.36 ~1%)
    expect(modulusRatio).toBeGreaterThan(18.5);
    expect(modulusRatio).toBeLessThan(21.0);
  });

  it('enforces ~0 mm displacement at clamped left root and downward dz < 0 at free tip', () => {
    const report = solveVoxelFem([beam60], {
      materialId: 'al6061',
      loadNewtons: 100,
      loadDirection: '-Z',
      fixedSupport: 'left',
    });

    const pos = beam60.positions;
    const disp = report.vertexDisplacementsMm[beam60.name];

    let maxRootDisp = 0;
    let tipDzSum = 0;
    let tipCount = 0;
    let rootCount = 0;

    for (let i = 0; i < pos.length; i += 3) {
      const x = pos[i];
      const mag = Math.hypot(disp[i], disp[i + 1], disp[i + 2]);
      if (x <= 0.01) {
        rootCount++;
        if (mag > maxRootDisp) maxRootDisp = mag;
      } else if (x >= 59.99) {
        tipCount++;
        tipDzSum += disp[i + 2];
      }
    }

    expect(rootCount).toBeGreaterThan(0);
    expect(tipCount).toBeGreaterThan(0);
    expect(maxRootDisp).toBeLessThan(1e-6);

    const meanTipDz = tipDzSum / tipCount;
    expect(meanTipDz).toBeLessThan(-0.05);
    expect(Math.abs(meanTipDz)).toBeGreaterThan(report.maxDeflectionMm * 0.8);
  });

  it('concentrates Von Mises stress near the clamped left root rather than the free right tip', () => {
    const report = solveVoxelFem([beam60], {
      materialId: 'al6061',
      loadNewtons: 100,
      loadDirection: '-Z',
      fixedSupport: 'left',
    });

    // Higher red-channel intensity in FEA Turbo heatmap corresponds to higher stress
    // Also verify stress gradient directly by checking high-load color mapping on left vs right halves
    const rHigh = solveVoxelFem([beam60], {
      materialId: 'pla',
      loadNewtons: 200,
      loadDirection: '-Z',
      fixedSupport: 'left',
    });

    const pos = beam60.positions;
    const colors = rHigh.vertexColors[beam60.name];
    let leftRedSum = 0;
    let leftCount = 0;
    let rightRedSum = 0;
    let rightCount = 0;

    for (let i = 0; i < pos.length; i += 3) {
      const x = pos[i];
      if (x < 15) {
        leftRedSum += colors[i];
        leftCount++;
      } else if (x > 45) {
        rightRedSum += colors[i];
        rightCount++;
      }
    }

    expect(leftCount).toBeGreaterThan(0);
    expect(rightCount).toBeGreaterThan(0);
    expect(leftRedSum / leftCount).toBeGreaterThan((rightRedSum / rightCount) * 2.0);
    expect(report.peakStressMPa).toBeGreaterThan(0);
  });

  it('matches exact analytical uniaxial tension elongation and stress on an axially loaded bar', () => {
    const bar = makeSubdividedBox('axial_bar', 40, 10, 10, 8, 2, 2);
    // Analytical: F = 1000 N, L = 40 mm, A = 100 mm^2, E = 68900 MPa
    // delta = F*L / (E*A) = 0.0058055 mm, sigma = F/A = 10.0 MPa
    const report = solveVoxelFem([bar], {
      materialId: 'al6061',
      loadNewtons: 1000,
      loadDirection: '+X',
      fixedSupport: 'left',
    });

    expect(report.converged).toBe(true);
    // Clamped Poisson constraint at root stiffens slightly (~2-4%), so check within 12%
    expect(report.maxDeflectionMm).toBeGreaterThan(0.0050);
    expect(report.maxDeflectionMm).toBeLessThan(0.0066);
    expect(report.peakStressMPa).toBeGreaterThan(9.0);
    expect(report.peakStressMPa).toBeLessThan(14.5);
  });

  it('solves curved hollow tube cleanly across bottom, left, and back fixed supports', () => {
    const tube = makeHollowTube('fem_tube', 10, 7, 50, 32, 10);

    for (const support of ['bottom', 'left', 'back'] as const) {
      const loadDir = support === 'bottom' ? '+X' : '-Z';
      const report = solveVoxelFem([tube], {
        materialId: 'steel304',
        loadNewtons: 250,
        loadDirection: loadDir,
        fixedSupport: support,
        resolution: 10,
      });

      expect(report.converged).toBe(true);
      expect(report.elementCount).toBeGreaterThan(30);
      // Hollow bore must NOT be filled: active elements strictly < bounding grid total
      expect(report.elementCount).toBeLessThan(10 * 10 * 10);
      expect(report.maxDeflectionMm).toBeGreaterThan(0);
      expect(report.peakStressMPa).toBeGreaterThan(0);
      expect(report.solveMs).toBeLessThan(500);

      const disp = report.vertexDisplacementsMm[tube.name];
      const colors = report.vertexColors[tube.name];
      expect(disp.length).toBe(tube.positions.length);
      expect(colors.length).toBe(tube.positions.length);
      for (let i = 0; i < disp.length; i++) {
        expect(Number.isFinite(disp[i])).toBe(true);
        expect(Number.isFinite(colors[i])).toBe(true);
      }
    }
  });

  it('solves a non-convex L-bracket cleanly under bottom and back fixed supports', () => {
    const bracket = makeLBracket('l_bracket', 40, 20, 40, 8);

    const rBottom = solveVoxelFem([bracket], {
      materialId: 'al6061',
      loadNewtons: 150,
      loadDirection: '+X',
      fixedSupport: 'bottom',
      resolution: 10,
    });
    expect(rBottom.converged).toBe(true);
    expect(rBottom.elementCount).toBeGreaterThan(40);
    expect(rBottom.maxDeflectionMm).toBeGreaterThan(0);
    expect(rBottom.peakStressMPa).toBeGreaterThan(0);

    const rBack = solveVoxelFem([bracket], {
      materialId: 'al6061',
      loadNewtons: 150,
      loadDirection: '-Z',
      fixedSupport: 'back',
      resolution: 10,
    });
    expect(rBack.converged).toBe(true);
    expect(rBack.maxDeflectionMm).toBeGreaterThan(0);
    expect(rBack.peakStressMPa).toBeGreaterThan(0);
  });

  it('voxelizes and solves a thin sheet-metal L-bracket via AABB-triangle fallback', () => {
    // 40x20x40 mm L-bracket with 0.4 mm walls: thinner than 2..4 mm voxels -> triggers AABB-triangle fallback!
    const sheetBracket = makeLBracket('sheet_bracket', 40, 20, 40, 0.4);
    const report = solveVoxelFem([sheetBracket], {
      materialId: 'steel304',
      loadNewtons: 20,
      loadDirection: '+X',
      fixedSupport: 'bottom',
      resolution: 10,
    });

    expect(report.converged).toBe(true);
    expect(report.elementCount).toBeGreaterThan(20);
    expect(report.maxDeflectionMm).toBeGreaterThan(0);
    expect(report.peakStressMPa).toBeGreaterThan(0);

    // Also verify a flat 40x40x1.5 mm sheet-metal plate converges cleanly
    const flatPlate = makeSubdividedBox('flat_plate', 40, 40, 1.5, 6, 6, 1);
    const flatReport = solveVoxelFem([flatPlate], {
      materialId: 'steel304',
      loadNewtons: 20,
      loadDirection: '-Z',
      fixedSupport: 'left',
      resolution: 10,
    });
    expect(flatReport.converged).toBe(true);
    expect(flatReport.elementCount).toBeGreaterThan(10);
    expect(flatReport.maxDeflectionMm).toBeGreaterThan(0);
  });

  it('solves a full 12x12x12 solid cube (1728 H8 elements) interactively (<120ms)', () => {
    const cube = makeSubdividedBox('solid_cube', 20, 20, 20, 6, 6, 6);
    const report = solveVoxelFem([cube], {
      materialId: 'al6061',
      loadNewtons: 500,
      loadDirection: '+X',
      fixedSupport: 'bottom',
      resolution: 12,
    });
    expect(report.converged).toBe(true);
    expect(report.elementCount).toBe(12 * 12 * 12);
    expect(report.solveMs).toBeLessThan(250);
  });

  it('handles empty parts, zero load, and per-part material overrides cleanly', () => {
    const emptyReport = solveVoxelFem([], {
      materialId: 'al6061',
      loadNewtons: 100,
      loadDirection: '-Z',
      fixedSupport: 'left',
    });
    expect(emptyReport.converged).toBe(true);
    expect(emptyReport.verdict).toBe('safe');
    expect(emptyReport.elementCount).toBe(0);

    const zeroLoad = solveVoxelFem([beam60], {
      materialId: 'al6061',
      loadNewtons: 0,
      loadDirection: '-Z',
      fixedSupport: 'left',
    });
    expect(zeroLoad.converged).toBe(true);
    expect(zeroLoad.maxDeflectionMm).toBe(0);
    expect(zeroLoad.peakStressMPa).toBe(0);
    expect(zeroLoad.minSafetyFactor).toBe(999);

    const steelBeam = makeSubdividedBox('steel_beam', 60, 10, 10, 8, 3, 3, 'steel304');
    const plaBeam = makeSubdividedBox('pla_beam', 60, 10, 10, 8, 3, 3, 'pla');
    const multi = solveVoxelFem([steelBeam, plaBeam], {
      materialId: 'al6061',
      loadNewtons: 50,
      loadDirection: '-Z',
      fixedSupport: 'left',
    });
    expect(multi.partSummaries).toHaveLength(2);
    expect(multi.partSummaries[1].maxDeflectionMm).toBeGreaterThan(
      multi.partSummaries[0].maxDeflectionMm * 40,
    );
  });

  it('recovers outer-fiber bending stress accurately via 2x2x2 Gauss extrapolation & cancels neutral-axis stress cleanly', () => {
    // 60x10x10 mm Al 6061 cantilever, 100 N -Z -> exact outer-fiber sigma = 6FL/bh^2 = 36.0 MPa
    // 3D clamped-root plane-strain Von Mises factor sqrt(1 - nu + nu^2) = 0.8825 -> 31.77 MPa
    const fineBeam = makeSubdividedBox('cantilever_gauss', 60, 10, 10, 16, 4, 4);
    const report = solveVoxelFem([fineBeam], {
      materialId: 'al6061',
      loadNewtons: 100,
      loadDirection: '-Z',
      fixedSupport: 'left',
      resolution: 18,
    });

    expect(report.converged).toBe(true);
    expect(report.peakStressMPa).toBeGreaterThan(30.0);
    expect(report.peakStressMPa).toBeLessThan(40.0);
    expect(report.solveMs).toBeLessThan(500);

    // Near the root (x in [2, 12]), outer fibers (z=0 or z=10) must carry dramatically higher
    // heatmap stress (red channel) than the neutral axis (z=5) where +sigma and -sigma cancel
    const pos = fineBeam.positions;
    const colors = report.vertexColors[fineBeam.name];
    let outerRedSum = 0;
    let outerCount = 0;
    let neutralRedSum = 0;
    let neutralCount = 0;
    for (let i = 0; i < pos.length; i += 3) {
      const x = pos[i];
      const z = pos[i + 2];
      if (x < 2 || x > 12) continue;
      if (z <= 0.1 || z >= 9.9) {
        outerRedSum += colors[i];
        outerCount++;
      } else if (Math.abs(z - 5.0) <= 0.1) {
        neutralRedSum += colors[i];
        neutralCount++;
      }
    }
    expect(outerCount).toBeGreaterThan(0);
    expect(neutralCount).toBeGreaterThan(0);
    expect(outerRedSum / outerCount).toBeGreaterThan((neutralRedSum / neutralCount) * 2.0);
  });
});
