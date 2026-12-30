import {
  CompoundSketch,
  Drawing,
  Edge,
  Face,
  Plane,
  Shape3D,
  Sketch,
  Sketches,
  cast,
  draw,
  drawPolysides,
  getOC,
  makeCompound,
  makeCylinder,
  makeLine,
  makeSphere,
  makeThreePointArc,
  measureVolume,
} from 'replicad';

const DEG2RAD = Math.PI / 180;
const SQRT3 = Math.sqrt(3);

// ---------------------------------------------------------------------------
// Engineering Standard Tables (ISO 4017, ISO 4032, Ball Bearings, NEMA)
// ---------------------------------------------------------------------------

export interface IsoHexBoltSpec {
  /** Nominal thread / shank diameter d (mm) */
  d: number;
  /** Across-flats head width s (mm) */
  s: number;
  /** Head height k (mm) */
  k: number;
}

/** ISO 4017 metric hexagon head bolt dimensions (mm). */
export const ISO_HEX_BOLT_SPECS: Record<string, IsoHexBoltSpec> = {
  M2: { d: 2.0, s: 4.0, k: 1.4 },
  'M2.5': { d: 2.5, s: 5.0, k: 1.7 },
  M3: { d: 3.0, s: 5.5, k: 2.0 },
  M4: { d: 4.0, s: 7.0, k: 2.8 },
  M5: { d: 5.0, s: 8.0, k: 3.5 },
  M6: { d: 6.0, s: 10.0, k: 4.0 },
  M8: { d: 8.0, s: 13.0, k: 5.3 },
  M10: { d: 10.0, s: 16.0, k: 6.4 },
  M12: { d: 12.0, s: 18.0, k: 7.5 },
};

export interface IsoHexNutSpec {
  /** Nominal bore diameter d (mm) */
  d: number;
  /** Across-flats width s (mm) */
  s: number;
  /** Standard Style 1 nut thickness m (mm) */
  m: number;
}

/** ISO 4032 metric hexagon nut dimensions (mm). */
export const ISO_HEX_NUT_SPECS: Record<string, IsoHexNutSpec> = {
  M2: { d: 2.0, s: 4.0, m: 1.6 },
  'M2.5': { d: 2.5, s: 5.0, m: 2.0 },
  M3: { d: 3.0, s: 5.5, m: 2.4 },
  M4: { d: 4.0, s: 7.0, m: 3.2 },
  M5: { d: 5.0, s: 8.0, m: 4.7 },
  M6: { d: 6.0, s: 10.0, m: 5.2 },
  M8: { d: 8.0, s: 13.0, m: 6.8 },
  M10: { d: 10.0, s: 16.0, m: 8.4 },
  M12: { d: 12.0, s: 18.0, m: 10.8 },
};

export interface BearingSpec {
  /** Outer diameter (mm) */
  od: number;
  /** Inner bore diameter (mm) */
  id: number;
  /** Axial width (mm) */
  width: number;
}

/** Common miniature & robotics deep-groove ball bearing dimensions (mm). */
export const BEARING_SPECS: Record<string, BearingSpec> = {
  '608': { od: 22, id: 8, width: 7 },
  '625': { od: 16, id: 5, width: 5 },
  '624': { od: 13, id: 4, width: 5 },
  '623': { od: 10, id: 3, width: 4 },
  '6000': { od: 26, id: 10, width: 8 },
  '6001': { od: 28, id: 12, width: 8 },
  '6800': { od: 19, id: 10, width: 5 },
  MR105: { od: 10, id: 5, width: 4 },
};

export interface NemaMountSpec {
  /** Square corner-to-corner bolt hole spacing (mm) */
  spacing: number;
  /** Central pilot boss bore diameter (mm) */
  pilotD: number;
  /** Mounting bolt clearance hole diameter (mm) */
  boltD: number;
}

/** Standard NEMA stepper motor mounting flange dimensions (mm). */
export const NEMA_MOUNT_SPECS: Record<string, NemaMountSpec> = {
  NEMA14: { spacing: 26.0, pilotD: 22.0, boltD: 3.0 },
  NEMA17: { spacing: 31.0, pilotD: 22.5, boltD: 3.4 },
  NEMA23: { spacing: 47.14, pilotD: 38.5, boltD: 5.4 },
};

// ---------------------------------------------------------------------------
// Option Interfaces
// ---------------------------------------------------------------------------

export interface SpurGearOptions {
  teeth?: number;
  module?: number;
  thickness?: number;
  boreD?: number;
  pressureAngle?: number;
}

export interface HexBoltOptions {
  size?: string;
  length?: number;
  /** If true, shank extends along +Z instead of default -Z (flush on Z = 0). */
  shankUp?: boolean;
}

export interface HexNutOptions {
  size?: string;
  thickness?: number;
}

export interface BearingOptions {
  code?: string;
  od?: number;
  id?: number;
  width?: number;
}

export interface NemaMountHolesOptions {
  size?: string;
  depth?: number;
}

export interface TubeOptions {
  od: number;
  id: number;
  h: number;
  center?: boolean;
}

export interface RibOptions {
  length: number;
  height: number;
  thickness: number;
}

export interface SweepOptions {
  bendRadius?: number;
  transition?: 'round' | 'right' | 'transformed';
}

// ---------------------------------------------------------------------------
// Internal Geometry & Memory Hygiene Helpers
// ---------------------------------------------------------------------------

function safeDelete(obj: unknown): void {
  if (!obj || typeof obj !== 'object') return;
  try {
    (obj as { delete?: () => void }).delete?.();
  } catch {
    // Already deleted or owned by OCCT scope
  }
}

function safeBoolean(op: 'fuse' | 'cut' | 'intersect', a: Shape3D, b: Shape3D): Shape3D {
  const oc = getOC();
  const runOp = (simplify: boolean): Shape3D => {
    const progress = new oc.Message_ProgressRange_1();
    const builder =
      op === 'fuse'
        ? new oc.BRepAlgoAPI_Fuse_3(a.wrapped, b.wrapped, progress)
        : op === 'cut'
          ? new oc.BRepAlgoAPI_Cut_3(a.wrapped, b.wrapped, progress)
          : new oc.BRepAlgoAPI_Common_3(a.wrapped, b.wrapped, progress);
    try {
      builder.Build(progress);
      if (simplify) {
        builder.SimplifyResult(true, true, 1e-3);
      }
      return cast(builder.Shape()) as Shape3D;
    } finally {
      safeDelete(builder);
      safeDelete(progress);
    }
  };
  try {
    return runOp(true);
  } catch {
    return runOp(false);
  }
}

function normalizeVec3(v: [number, number, number]): [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len < 1e-12) return [0, 0, 1];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function cross3(
  a: [number, number, number],
  b: [number, number, number]
): [number, number, number] {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function dot3(a: [number, number, number], b: [number, number, number]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function computeOrthonormalBasis(
  rawNormal: [number, number, number],
  hintU?: [number, number, number]
): {
  normal: [number, number, number];
  uAxis: [number, number, number];
  vAxis: [number, number, number];
} {
  const normal = normalizeVec3(rawNormal);
  let uAxis: [number, number, number] | null = null;

  if (hintU) {
    const d = dot3(hintU, normal);
    const ortho: [number, number, number] = [
      hintU[0] - d * normal[0],
      hintU[1] - d * normal[1],
      hintU[2] - d * normal[2],
    ];
    if (Math.hypot(ortho[0], ortho[1], ortho[2]) > 1e-8) {
      uAxis = normalizeVec3(ortho);
    }
  }

  if (!uAxis) {
    if (Math.abs(normal[2]) > 0.999999) {
      uAxis = [1, 0, 0];
    } else {
      uAxis = normalizeVec3(cross3([0, 0, 1], normal));
    }
  }

  const vAxis = normalizeVec3(cross3(normal, uAxis));
  return { normal, uAxis, vAxis };
}

function normalizeLookupKey(raw: string): string {
  return raw.trim().toUpperCase().replace(/[\s_-]+/g, '');
}

function isValidSolidWithVolume(shape: Shape3D | null | undefined): boolean {
  if (!shape) return false;
  try {
    if (shape.isNull) return false;
    const vol = measureVolume(shape);
    if (!Number.isFinite(vol) || Math.abs(vol) <= 1e-4) return false;
    const faces = shape.faces;
    const hasFaces = faces.length > 0;
    for (const f of faces) safeDelete(f);
    if (!hasFaces) return false;

    const oc = getOC();
    const analyzer = new oc.BRepCheck_Analyzer(shape.wrapped, true, false);
    try {
      return analyzer.IsValid_2();
    } finally {
      safeDelete(analyzer);
    }
  } catch {
    return false;
  }
}

/**
 * Builds an analytically accurate ISO chamfered hexagon prism (z ∈ [0, height])
 * with across-flats width `s` along X and across-corners `2*s/sqrt(3)` along Y.
 * Intersects the hex prism with a revolved 30° conical crown so corners exhibit
 * the exact hyperbolic bevel of ISO 4017 bolt heads and ISO 4032 hex nuts.
 */
function makeChamferedHexPrism(
  acrossFlats: number,
  height: number,
  chamferBottom: boolean
): Shape3D {
  const rIn = acrossFlats / 2;
  const rOut = acrossFlats / SQRT3;
  // Slightly inset crown radius (0.96 * rIn) matches ISO washer-crown chamfer
  // and avoids zero-angle tangency slivers against the 6 flat faces.
  const rCrown = rIn * 0.96;
  const rPad = rOut * 1.08;
  const tan30 = Math.tan(30 * DEG2RAD);
  const maxDrop = chamferBottom ? height * 0.38 : height * 0.6;
  const drop = Math.min((rPad - rCrown) * tan30, maxDrop);

  const hexDrawing = drawPolysides(rOut, 6);
  const hexSketch = hexDrawing.sketchOnPlane('XY') as Sketch;
  const hexPrism = hexSketch.extrude(height) as Shape3D;
  safeDelete(hexSketch);
  safeDelete(hexDrawing);

  const crownPen = chamferBottom
    ? draw([0, 0])
        .lineTo([rCrown, 0])
        .lineTo([rPad, drop])
        .lineTo([rPad, height - drop])
        .lineTo([rCrown, height])
        .lineTo([0, height])
        .close()
    : draw([0, 0])
        .lineTo([rPad, 0])
        .lineTo([rPad, height - drop])
        .lineTo([rCrown, height])
        .lineTo([0, height])
        .close();

  const crownSketch = crownPen.sketchOnPlane('XZ') as Sketch;
  const crownSolid = crownSketch.revolve([0, 0, 1]);
  safeDelete(crownSketch);
  safeDelete(crownPen);

  try {
    return safeBoolean('intersect', hexPrism, crownSolid);
  } finally {
    safeDelete(hexPrism);
    safeDelete(crownSolid);
  }
}

// ---------------------------------------------------------------------------
// 1. Involute Spur Gear
// ---------------------------------------------------------------------------

/**
 * Generates an analytical involute spur gear resting on Z = 0, centered in XY.
 * Pitch diameter D = teeth * module, outer diameter OD = (teeth + 2) * module.
 */
export function makeSpurGear(opts: SpurGearOptions = {}): Shape3D {
  const teeth = Math.min(120, Math.max(6, Math.round(opts.teeth ?? 20)));
  const mod = Math.max(0.4, opts.module ?? 2);
  const thickness = Math.max(0.5, opts.thickness ?? 8);
  const boreD = Math.max(0, opts.boreD ?? 6);
  const pressureAngleDeg = Math.min(35, Math.max(10, opts.pressureAngle ?? 20));

  const alpha = pressureAngleDeg * DEG2RAD;
  const rp = (teeth * mod) / 2;
  const addendum = mod;
  const dedendum = 1.25 * mod;
  const rb = rp * Math.cos(alpha);
  const ro = rp + addendum;

  const minRootForBore = boreD > 0 ? boreD / 2 + 1.5 : Math.max(0.2 * rp, 0.25);
  const rr = Math.max(rp - dedendum, minRootForBore);

  if (boreD > 0 && boreD / 2 >= rr - 0.1) {
    throw new Error(
      `spur_gear(): bore_d (${boreD}mm) is too large for root diameter (${(2 * rr).toFixed(2)}mm)`
    );
  }
  if (rr >= ro - 0.05 * mod) {
    throw new Error(
      `spur_gear(): bore_d (${boreD}mm) leaves insufficient tooth height for teeth=${teeth}, module=${mod}mm`
    );
  }

  const invAlpha = Math.tan(alpha) - alpha;
  const pitchStep = (2 * Math.PI) / teeth;
  // Half-tooth angular thickness at pitch circle = pi / (2 * teeth)
  const halfToothPitch = Math.PI / (2 * teeth);
  // Half-tooth angular thickness at base circle
  const halfToothBase = halfToothPitch + invAlpha;

  // Involute starts at max(root circle, base circle)
  const rStart = Math.max(rr, rb);
  const phiStart = rStart > rb ? Math.acos(Math.min(1, rb / rStart)) : 0;

  // Guard against pointed teeth when teeth is very small & pressure angle is large
  let phiTip = Math.acos(Math.min(1, rb / ro));
  const invTipRaw = Math.tan(phiTip) - phiTip;
  let rTip = ro;
  if (invTipRaw >= halfToothBase - 1e-4) {
    // Binary search for max phi where inv(phi) <= halfToothBase - 1e-4
    const targetInv = Math.max(1e-4, halfToothBase - 1e-4);
    let lo = phiStart;
    let hi = phiTip;
    for (let iter = 0; iter < 24; iter++) {
      const mid = 0.5 * (lo + hi);
      if (Math.tan(mid) - mid > targetInv) hi = mid;
      else lo = mid;
    }
    phiTip = lo;
    rTip = rb / Math.cos(phiTip);
  }

  const invStart = Math.tan(phiStart) - phiStart;
  const invTip = Math.tan(phiTip) - phiTip;
  const halfToothAtStart = halfToothBase - invStart;
  const halfToothAtTip = halfToothBase - invTip;
  const maxRootHalf = Math.PI / teeth - 1e-3;
  const rootHalfAngle = Math.min(halfToothAtStart, maxRootHalf);

  const flankSteps = 5; // 6 samples per involute flank -> crisp & fast
  const rawPts: [number, number][] = [];

  const pushPolar = (r: number, theta: number): void => {
    const pt: [number, number] = [r * Math.cos(theta), r * Math.sin(theta)];
    if (rawPts.length > 0) {
      const prev = rawPts[rawPts.length - 1];
      if (Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) < 1e-5) return;
    }
    rawPts.push(pt);
  };

  for (let i = 0; i < teeth; i++) {
    const thetaC = i * pitchStep;

    // 1. Root drop below base circle (if root radius < base radius)
    if (rr < rb - 1e-5) {
      pushPolar(rr, thetaC - rootHalfAngle);
    }

    // 2. Right involute flank ascending from rStart to rTip
    for (let k = 0; k <= flankSteps; k++) {
      const u = k / flankSteps;
      const phi = phiStart + u * (phiTip - phiStart);
      const r = k === flankSteps ? rTip : rb / Math.cos(phi);
      const invPhi = Math.tan(phi) - phi;
      const theta = thetaC - halfToothBase + invPhi;
      pushPolar(r, theta);
    }

    // 3. Tooth tip center point at exact outer radius (ensures exact OD along cardinal axes)
    if (halfToothAtTip > 1e-4) {
      pushPolar(rTip, thetaC);
    }

    // 4. Left involute flank descending from rTip to rStart
    for (let k = flankSteps; k >= 0; k--) {
      const u = k / flankSteps;
      const phi = phiStart + u * (phiTip - phiStart);
      const r = k === flankSteps ? rTip : rb / Math.cos(phi);
      const invPhi = Math.tan(phi) - phi;
      const theta = thetaC + halfToothBase - invPhi;
      pushPolar(r, theta);
    }

    // 5. Root drop below base circle on left side
    if (rr < rb - 1e-5) {
      pushPolar(rr, thetaC + rootHalfAngle);
    }

    // 6. Midpoint on root circle between this tooth and the next tooth
    const rootSpaceHalf = Math.PI / teeth - rootHalfAngle;
    if (rootSpaceHalf > 1e-4) {
      pushPolar(rr, thetaC + Math.PI / teeth);
    }
  }

  // Drop duplicate closing point if coincident with first point
  if (rawPts.length >= 2) {
    const first = rawPts[0];
    const last = rawPts[rawPts.length - 1];
    if (Math.hypot(last[0] - first[0], last[1] - first[1]) < 1e-5) {
      rawPts.pop();
    }
  }

  // Fast direct OCCT B-Rep polygon wire + optional inner circular bore wire + single MakePrism:
  // eliminates replicad draw()/sketchOnPlane() GCWithScope leaks AND avoids 3D boolean cut!
  const oc = getOC();
  const wireBuilder = new oc.BRepBuilderAPI_MakeWire_1();
  const nPts = rawPts.length;
  const ocPts: Array<InstanceType<typeof oc.gp_Pnt_3>> = new Array(nPts);
  let outerWire: ReturnType<typeof wireBuilder.Wire> | null = null;
  let faceBuilder: InstanceType<typeof oc.BRepBuilderAPI_MakeFace_15> | null = null;
  let gearFace: ReturnType<InstanceType<typeof oc.BRepBuilderAPI_MakeFace_15>['Face']> | null = null;
  let extrudeVec: InstanceType<typeof oc.gp_Vec_4> | null = null;
  let prismBuilder: InstanceType<typeof oc.BRepPrimAPI_MakePrism_1> | null = null;

  // Optional inner bore wire handles (deleted in finally)
  let boreOrigin: InstanceType<typeof oc.gp_Pnt_3> | null = null;
  let boreDir: InstanceType<typeof oc.gp_Dir_4> | null = null;
  let boreAx2: InstanceType<typeof oc.gp_Ax2_3> | null = null;
  let boreCirc: InstanceType<typeof oc.gp_Circ_2> | null = null;
  let boreEdgeBuilder: InstanceType<typeof oc.BRepBuilderAPI_MakeEdge_8> | null = null;
  let boreEdge: ReturnType<InstanceType<typeof oc.BRepBuilderAPI_MakeEdge_8>['Edge']> | null = null;
  let boreWireBuilder: InstanceType<typeof oc.BRepBuilderAPI_MakeWire_2> | null = null;
  let boreWire: ReturnType<InstanceType<typeof oc.BRepBuilderAPI_MakeWire_2>['Wire']> | null = null;

  try {
    for (let i = 0; i < nPts; i++) {
      ocPts[i] = new oc.gp_Pnt_3(rawPts[i][0], rawPts[i][1], 0);
    }
    for (let i = 0; i < nPts; i++) {
      const p0 = ocPts[i];
      const p1 = ocPts[(i + 1) % nPts];
      const edgeMaker = new oc.BRepBuilderAPI_MakeEdge_3(p0, p1);
      try {
        if (edgeMaker.IsDone()) {
          const edge = edgeMaker.Edge();
          try {
            wireBuilder.Add_1(edge);
          } finally {
            safeDelete(edge);
          }
        }
      } finally {
        safeDelete(edgeMaker);
      }
    }

    if (wireBuilder.IsDone()) {
      outerWire = wireBuilder.Wire();
      faceBuilder = new oc.BRepBuilderAPI_MakeFace_15(outerWire, true);
      if (boreD > 0) {
        boreOrigin = new oc.gp_Pnt_3(0, 0, 0);
        boreDir = new oc.gp_Dir_4(0, 0, 1);
        boreAx2 = new oc.gp_Ax2_3(boreOrigin, boreDir);
        boreCirc = new oc.gp_Circ_2(boreAx2, boreD * 0.5);
        boreEdgeBuilder = new oc.BRepBuilderAPI_MakeEdge_8(boreCirc);
        boreEdge = boreEdgeBuilder.Edge();
        boreWireBuilder = new oc.BRepBuilderAPI_MakeWire_2(boreEdge);
        boreWire = boreWireBuilder.Wire();
        // Reverse inner circular wire to CW so it defines a through-bore hole on the +Z planar face
        boreWire.Reverse();
        faceBuilder.Add(boreWire);
      }
      if (faceBuilder.IsDone()) {
        gearFace = faceBuilder.Face();
        extrudeVec = new oc.gp_Vec_4(0, 0, thickness);
        prismBuilder = new oc.BRepPrimAPI_MakePrism_1(gearFace, extrudeVec, false, true);
        if (prismBuilder.IsDone()) {
          const directGear = cast(prismBuilder.Shape()) as Shape3D;
          if (directGear && !directGear.isNull) {
            return directGear;
          }
          safeDelete(directGear);
        }
      }
    }
  } catch {
    // Fall through to replicad draw/extrude fallback below
  } finally {
    safeDelete(prismBuilder);
    safeDelete(extrudeVec);
    safeDelete(gearFace);
    safeDelete(faceBuilder);
    safeDelete(boreWire);
    safeDelete(boreWireBuilder);
    safeDelete(boreEdge);
    safeDelete(boreEdgeBuilder);
    safeDelete(boreCirc);
    safeDelete(boreAx2);
    safeDelete(boreDir);
    safeDelete(boreOrigin);
    safeDelete(outerWire);
    for (let i = 0; i < ocPts.length; i++) safeDelete(ocPts[i]);
    safeDelete(wireBuilder);
  }

  // Fallback path if direct OCCT wire/prism ever declines
  let pen = draw(rawPts[0]);
  for (let i = 1; i < rawPts.length; i++) {
    pen = pen.lineTo(rawPts[i]);
  }
  const gearDrawing = pen.close();
  const sketch = gearDrawing.sketchOnPlane('XY') as Sketch;
  let body: Shape3D;
  try {
    body = sketch.extrude(thickness) as Shape3D;
  } finally {
    safeDelete(sketch);
    safeDelete(gearDrawing);
  }

  if (boreD <= 0) {
    return body;
  }

  const boreCutter = makeCylinder(boreD / 2, thickness + 2, [0, 0, -1], [0, 0, 1]);
  try {
    return safeBoolean('cut', body, boreCutter);
  } finally {
    safeDelete(body);
    safeDelete(boreCutter);
  }
}

// ---------------------------------------------------------------------------
// 2. ISO 4017 Metric Hex Bolt
// ---------------------------------------------------------------------------

/**
 * Generates an ISO 4017 metric hex bolt with chamfered hex head crown and
 * chamfered shank tip. Head sits on Z ∈ [0, k] and shank extends along -Z
 * (Z ∈ [-length, 0]) so placing the bolt on a top face sits flush.
 */
export function makeHexBolt(opts: HexBoltOptions = {}): Shape3D {
  const rawSize = opts.size ?? 'M5';
  const key = normalizeLookupKey(rawSize);
  const spec = ISO_HEX_BOLT_SPECS[key];
  if (!spec) {
    throw new Error(
      `Unknown ISO 4017 hex_bolt size "${rawSize}". Supported sizes: ${Object.keys(ISO_HEX_BOLT_SPECS).join(', ')}`
    );
  }

  const length = Math.max(1.0, opts.length ?? 20);
  const head = makeChamferedHexPrism(spec.s, spec.k, false);

  const rShank = spec.d / 2;
  const tipChamfer = Math.min(0.15 * spec.d, 0.25 * length, 1.0);
  const overlap = Math.min(spec.k * 0.5, 1.0);

  const shankPen = draw([0, -length])
    .lineTo([Math.max(1e-3, rShank - tipChamfer), -length])
    .lineTo([rShank, -length + tipChamfer])
    .lineTo([rShank, overlap])
    .lineTo([0, overlap])
    .close();
  const shankSketch = shankPen.sketchOnPlane('XZ') as Sketch;
  let shank: Shape3D;
  try {
    shank = shankSketch.revolve([0, 0, 1]);
  } finally {
    safeDelete(shankSketch);
    safeDelete(shankPen);
  }

  let bolt: Shape3D;
  try {
    bolt = safeBoolean('fuse', head, shank);
  } finally {
    safeDelete(head);
    safeDelete(shank);
  }

  if (opts.shankUp) {
    const flipped = bolt.rotate(180, [0, 0, 0], [1, 0, 0]);
    return flipped;
  }
  return bolt;
}

// ---------------------------------------------------------------------------
// 3. ISO 4032 Metric Hex Nut
// ---------------------------------------------------------------------------

/**
 * Generates an ISO 4032 metric hex nut resting on Z = 0 with chamfered
 * top & bottom hex crowns and central clearance bore.
 */
export function makeHexNut(opts: HexNutOptions = {}): Shape3D {
  const rawSize = opts.size ?? 'M5';
  const key = normalizeLookupKey(rawSize);
  const spec = ISO_HEX_NUT_SPECS[key];
  if (!spec) {
    throw new Error(
      `Unknown ISO 4032 hex_nut size "${rawSize}". Supported sizes: ${Object.keys(ISO_HEX_NUT_SPECS).join(', ')}`
    );
  }

  const thickness = Math.max(0.5, opts.thickness ?? spec.m);
  const hexBody = makeChamferedHexPrism(spec.s, thickness, true);
  const boreCutter = makeCylinder(spec.d / 2, thickness + 2, [0, 0, -1], [0, 0, 1]);

  try {
    return safeBoolean('cut', hexBody, boreCutter);
  } finally {
    safeDelete(hexBody);
    safeDelete(boreCutter);
  }
}

// ---------------------------------------------------------------------------
// 4. Deep-Groove Ball Bearing
// ---------------------------------------------------------------------------

/**
 * Generates a deep-groove shielded ball bearing resting on Z = 0, centered in XY,
 * with distinct outer/inner races and recessed top & bottom dust-shield grooves.
 */
export function makeBearing(opts: BearingOptions = {}): Shape3D {
  let base: BearingSpec | undefined;

  if (opts.code !== undefined) {
    const key = normalizeLookupKey(opts.code);
    base = BEARING_SPECS[key];
    if (!base) {
      throw new Error(
        `Unknown bearing code "${opts.code}". Supported codes: ${Object.keys(BEARING_SPECS).join(', ')} (or pass custom od, id, width)`
      );
    }
  } else if (opts.od === undefined && opts.id === undefined && opts.width === undefined) {
    base = BEARING_SPECS['608'];
  }

  const od = opts.od ?? base?.od;
  const id = opts.id ?? base?.id;
  const width = opts.width ?? base?.width;

  if (od === undefined || id === undefined || width === undefined) {
    throw new Error(
      'bearing() requires a standard code (e.g. "608", "MR105") or all three custom dimensions (od, id, width)'
    );
  }
  if (od <= 0 || id <= 0 || width <= 0) {
    throw new Error('bearing() dimensions (od, id, width) must all be positive');
  }
  if (id >= od) {
    throw new Error(`bearing() inner diameter id (${id}mm) must be strictly less than od (${od}mm)`);
  }

  const rOut = od / 2;
  const rIn = id / 2;
  const dr = rOut - rIn;

  const raceW = dr * 0.27;
  const rShieldIn = rIn + raceW;
  const rShieldOut = rOut - raceW;
  const recess = Math.min(width * 0.16, dr * 0.22);
  const ch = Math.min(raceW * 0.18, width * 0.08, 0.4);

  const useRecess = rShieldOut - rShieldIn > 0.15 && recess > 0.05 && width - 2 * recess > 0.2;
  const useChamfer = ch >= 0.02 && raceW > ch * 2.2 && width > ch * 4;

  let profile: Drawing;
  if (useRecess && useChamfer) {
    profile = draw([rIn + ch, 0])
      .lineTo([rShieldIn, 0])
      .lineTo([rShieldIn, recess])
      .lineTo([rShieldOut, recess])
      .lineTo([rShieldOut, 0])
      .lineTo([rOut - ch, 0])
      .lineTo([rOut, ch])
      .lineTo([rOut, width - ch])
      .lineTo([rOut - ch, width])
      .lineTo([rShieldOut, width])
      .lineTo([rShieldOut, width - recess])
      .lineTo([rShieldIn, width - recess])
      .lineTo([rShieldIn, width])
      .lineTo([rIn + ch, width])
      .lineTo([rIn, width - ch])
      .lineTo([rIn, ch])
      .close();
  } else if (useRecess) {
    profile = draw([rIn, 0])
      .lineTo([rShieldIn, 0])
      .lineTo([rShieldIn, recess])
      .lineTo([rShieldOut, recess])
      .lineTo([rShieldOut, 0])
      .lineTo([rOut, 0])
      .lineTo([rOut, width])
      .lineTo([rShieldOut, width])
      .lineTo([rShieldOut, width - recess])
      .lineTo([rShieldIn, width - recess])
      .lineTo([rShieldIn, width])
      .lineTo([rIn, width])
      .close();
  } else {
    profile = draw([rIn, 0])
      .lineTo([rOut, 0])
      .lineTo([rOut, width])
      .lineTo([rIn, width])
      .close();
  }

  const sketch = profile.sketchOnPlane('XZ') as Sketch;
  try {
    return sketch.revolve([0, 0, 1]);
  } finally {
    safeDelete(sketch);
    safeDelete(profile);
  }
}

// ---------------------------------------------------------------------------
// 5. NEMA Stepper Motor Mount Hole Pattern Tool
// ---------------------------------------------------------------------------

/**
 * Generates a 5-cylinder cutout tool (4 corner mounting bolts + central pilot bore)
 * extending from z = -1mm to z = depth + 1mm for clean boolean `cut(...)` into plates.
 */
export function makeNemaMountHoles(opts: NemaMountHolesOptions = {}): Shape3D {
  const rawSize = opts.size ?? 'NEMA17';
  const key = normalizeLookupKey(rawSize);
  const spec = NEMA_MOUNT_SPECS[key];
  if (!spec) {
    throw new Error(
      `Unknown NEMA size "${rawSize}". Supported sizes: ${Object.keys(NEMA_MOUNT_SPECS).join(', ')}`
    );
  }

  const depth = Math.max(0.5, opts.depth ?? 12);
  const totalH = depth + 2;
  const half = spec.spacing / 2;
  const pilotR = spec.pilotD / 2;
  const boltR = spec.boltD / 2;

  const pilot = makeCylinder(pilotR, totalH, [0, 0, -1], [0, 0, 1]);
  const bolts: Shape3D[] = [
    makeCylinder(boltR, totalH, [-half, -half, -1], [0, 0, 1]),
    makeCylinder(boltR, totalH, [half, -half, -1], [0, 0, 1]),
    makeCylinder(boltR, totalH, [half, half, -1], [0, 0, 1]),
    makeCylinder(boltR, totalH, [-half, half, -1], [0, 0, 1]),
  ];

  const allCylinders: Shape3D[] = [pilot, ...bolts];
  try {
    return makeCompound(allCylinders.map((c) => c.clone())) as Shape3D;
  } finally {
    for (const c of allCylinders) safeDelete(c);
  }
}

// ---------------------------------------------------------------------------
// 6. Hollow Tube / Washer
// ---------------------------------------------------------------------------

/**
 * Generates a hollow cylinder (tube / spacer / washer) resting on Z = 0, centered in XY.
 */
export function makeTube(opts: TubeOptions): Shape3D {
  const { od, id, h, center = false } = opts;
  if (!Number.isFinite(od) || od <= 0) {
    throw new Error('tube(): outer diameter "od" must be positive');
  }
  if (!Number.isFinite(id) || id < 0) {
    throw new Error('tube(): inner diameter "id" must be non-negative');
  }
  if (id >= od) {
    throw new Error(`tube(): inner diameter id (${id}mm) must be strictly less than od (${od}mm)`);
  }
  if (!Number.isFinite(h) || h <= 0) {
    throw new Error('tube(): height "h" must be positive');
  }

  const outer = makeCylinder(od / 2, h);
  let shape: Shape3D;
  if (id <= 1e-6) {
    shape = outer;
  } else {
    const inner = makeCylinder(id / 2, h + 2, [0, 0, -1], [0, 0, 1]);
    try {
      shape = safeBoolean('cut', outer, inner);
    } finally {
      safeDelete(outer);
      safeDelete(inner);
    }
  }

  if (center) {
    return shape.translate(0, 0, -h / 2);
  }
  return shape;
}

// ---------------------------------------------------------------------------
// 7. Structural Gusset Rib
// ---------------------------------------------------------------------------

/**
 * Generates a right-triangle structural gusset rib centered on Y (`thickness`),
 * extending `length` along +X and `height` along +Z, resting on Z = 0.
 */
export function makeRib(opts: RibOptions): Shape3D {
  const { length, height, thickness } = opts;
  if (!Number.isFinite(length) || length <= 0) {
    throw new Error('rib(): "length" must be positive');
  }
  if (!Number.isFinite(height) || height <= 0) {
    throw new Error('rib(): "height" must be positive');
  }
  if (!Number.isFinite(thickness) || thickness <= 0) {
    throw new Error('rib(): "thickness" must be positive');
  }

  // Plane origin at y = +thickness/2, xDir = +X, normal = -Y -> yDir = normal x xDir = +Z.
  // Extruding by +thickness sweeps along -Y from y = +thickness/2 to y = -thickness/2.
  const plane = new Plane([0, thickness / 2, 0], [1, 0, 0], [0, -1, 0]);
  const tri = draw([0, 0]).lineTo([length, 0]).lineTo([0, height]).close();
  let sketch: Sketch | null = null;
  try {
    sketch = tri.sketchOnPlane(plane) as Sketch;
    return sketch.extrude(thickness) as Shape3D;
  } finally {
    safeDelete(sketch);
    safeDelete(tri);
    safeDelete(plane);
  }
}

// ---------------------------------------------------------------------------
// 8. 3D Multi-Segment Profile Sweep
// ---------------------------------------------------------------------------

function buildSpineEdges(
  pts: [number, number, number][],
  bendRadius: number
): Edge[] {
  const edges: Edge[] = [];
  if (pts.length === 2 || bendRadius <= 1e-6) {
    for (let i = 0; i < pts.length - 1; i++) {
      edges.push(makeLine(pts[i], pts[i + 1]));
    }
    return edges;
  }

  let cursor: [number, number, number] = pts[0];
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1];
    const corner = pts[i];
    const next = pts[i + 1];

    const vIn: [number, number, number] = [
      prev[0] - corner[0],
      prev[1] - corner[1],
      prev[2] - corner[2],
    ];
    const vOut: [number, number, number] = [
      next[0] - corner[0],
      next[1] - corner[1],
      next[2] - corner[2],
    ];
    const lenIn = Math.hypot(vIn[0], vIn[1], vIn[2]);
    const lenOut = Math.hypot(vOut[0], vOut[1], vOut[2]);
    const uIn = normalizeVec3(vIn);
    const uOut = normalizeVec3(vOut);
    const cosTheta = Math.max(-1, Math.min(1, dot3(uIn, uOut)));
    const theta = Math.acos(cosTheta);

    if (theta > Math.PI - 1e-3 || theta < 1e-2) {
      // Nearly straight or folded back: keep sharp vertex
      if (Math.hypot(corner[0] - cursor[0], corner[1] - cursor[1], corner[2] - cursor[2]) > 1e-6) {
        edges.push(makeLine(cursor, corner));
      }
      cursor = corner;
      continue;
    }

    const halfTheta = theta / 2;
    const rawSetback = bendRadius / Math.tan(halfTheta);
    const maxSetback = Math.min(lenIn, lenOut) * 0.45;
    const setback = Math.min(rawSetback, maxSetback);
    const rEff = setback * Math.tan(halfTheta);

    const a: [number, number, number] = [
      corner[0] + uIn[0] * setback,
      corner[1] + uIn[1] * setback,
      corner[2] + uIn[2] * setback,
    ];
    const b: [number, number, number] = [
      corner[0] + uOut[0] * setback,
      corner[1] + uOut[1] * setback,
      corner[2] + uOut[2] * setback,
    ];
    const bis = normalizeVec3([uIn[0] + uOut[0], uIn[1] + uOut[1], uIn[2] + uOut[2]]);
    const distCenter = rEff / Math.sin(halfTheta);
    const center: [number, number, number] = [
      corner[0] + bis[0] * distCenter,
      corner[1] + bis[1] * distCenter,
      corner[2] + bis[2] * distCenter,
    ];
    const mid: [number, number, number] = [
      center[0] - bis[0] * rEff,
      center[1] - bis[1] * rEff,
      center[2] - bis[2] * rEff,
    ];

    if (Math.hypot(a[0] - cursor[0], a[1] - cursor[1], a[2] - cursor[2]) > 1e-6) {
      edges.push(makeLine(cursor, a));
    }
    edges.push(makeThreePointArc(a, mid, b));
    cursor = b;
  }

  const last = pts[pts.length - 1];
  if (Math.hypot(last[0] - cursor[0], last[1] - cursor[1], last[2] - cursor[2]) > 1e-6) {
    edges.push(makeLine(cursor, last));
  }
  return edges;
}

function tryPipeShellSweep(
  profileSketch: Sketch,
  spineEdges: Edge[],
  transition: 'round' | 'right' | 'transformed'
): Shape3D | null {
  const oc = getOC();
  const wireBuilder = new oc.BRepBuilderAPI_MakeWire_1();
  let spineWire: ReturnType<typeof wireBuilder.Wire> | null = null;
  let pipeBuilder: InstanceType<typeof oc.BRepOffsetAPI_MakePipeShell> | null = null;
  const progress = new oc.Message_ProgressRange_1();

  try {
    for (const edge of spineEdges) {
      wireBuilder.Add_1(edge.wrapped);
    }
    if (!wireBuilder.IsDone()) return null;
    spineWire = wireBuilder.Wire();

    pipeBuilder = new oc.BRepOffsetAPI_MakePipeShell(spineWire);
    const modeMap = {
      round: oc.BRepBuilderAPI_TransitionMode.BRepBuilderAPI_RoundCorner,
      right: oc.BRepBuilderAPI_TransitionMode.BRepBuilderAPI_RightCorner,
      transformed: oc.BRepBuilderAPI_TransitionMode.BRepBuilderAPI_Transformed,
    };
    pipeBuilder.SetTransitionMode(
      modeMap[transition] as unknown as Parameters<typeof pipeBuilder.SetTransitionMode>[0]
    );
    pipeBuilder.Add_1(profileSketch.wire.wrapped, false, true);
    pipeBuilder.Build(progress);
    if (!pipeBuilder.IsDone()) return null;

    const solidOk = pipeBuilder.MakeSolid();
    if (!solidOk) return null;

    const raw = pipeBuilder.Shape();
    const casted = cast(raw);
    if (!casted || typeof (casted as Shape3D).mesh !== 'function') {
      safeDelete(casted);
      return null;
    }
    const shape = casted as Shape3D;
    if (!isValidSolidWithVolume(shape)) {
      safeDelete(shape);
      return null;
    }
    return shape;
  } catch {
    return null;
  } finally {
    safeDelete(progress);
    safeDelete(pipeBuilder);
    safeDelete(spineWire);
    safeDelete(wireBuilder);
  }
}

function tryMakePipeFaceSweep(profileFace: Face, spineEdges: Edge[]): Shape3D | null {
  const oc = getOC();
  const wireBuilder = new oc.BRepBuilderAPI_MakeWire_1();
  let spineWire: ReturnType<typeof wireBuilder.Wire> | null = null;
  let pipeBuilder: InstanceType<typeof oc.BRepOffsetAPI_MakePipe_1> | null = null;
  const progress = new oc.Message_ProgressRange_1();

  try {
    for (const edge of spineEdges) {
      wireBuilder.Add_1(edge.wrapped);
    }
    if (!wireBuilder.IsDone()) return null;
    spineWire = wireBuilder.Wire();

    pipeBuilder = new oc.BRepOffsetAPI_MakePipe_1(spineWire, profileFace.wrapped);
    pipeBuilder.Build(progress);
    if (!pipeBuilder.IsDone()) return null;

    const casted = cast(pipeBuilder.Shape());
    if (!casted || typeof (casted as Shape3D).mesh !== 'function') {
      safeDelete(casted);
      return null;
    }
    const shape = casted as Shape3D;
    if (!isValidSolidWithVolume(shape)) {
      safeDelete(shape);
      return null;
    }
    return shape;
  } catch {
    return null;
  } finally {
    safeDelete(progress);
    safeDelete(pipeBuilder);
    safeDelete(spineWire);
    safeDelete(wireBuilder);
  }
}

function sweepSingleSketchAlongEdges(
  sketch: Sketch,
  spineEdges: Edge[],
  preferredTransition: 'round' | 'right' | 'transformed'
): Shape3D | null {
  const transitions: Array<'round' | 'right' | 'transformed'> = [
    preferredTransition,
    preferredTransition === 'round' ? 'right' : 'round',
    'transformed',
  ];
  const seen = new Set<string>();
  for (const mode of transitions) {
    if (seen.has(mode)) continue;
    seen.add(mode);
    const res = tryPipeShellSweep(sketch, spineEdges, mode);
    if (res) return res;
  }

  // Secondary OCCT attempt: BRepOffsetAPI_MakePipe on face
  const face = sketch.face();
  try {
    return tryMakePipeFaceSweep(face, spineEdges);
  } finally {
    safeDelete(face);
  }
}

function fallbackSegmentedSweep(
  profile: Drawing,
  pts: [number, number, number][]
): Shape3D {
  const bb2d = profile.boundingBox;
  const cx2 = (bb2d.bounds[0][0] + bb2d.bounds[1][0]) * 0.5;
  const cy2 = (bb2d.bounds[0][1] + bb2d.bounds[1][1]) * 0.5;
  const elbowR = Math.max(bb2d.width, bb2d.height) * 0.5;
  safeDelete(bb2d);

  const pieces: Shape3D[] = [];
  let prevU: [number, number, number] | undefined;

  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const dir: [number, number, number] = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const len = Math.hypot(dir[0], dir[1], dir[2]);
    if (len < 1e-6) continue;

    const { normal, uAxis, vAxis } = computeOrthonormalBasis(dir, prevU);
    prevU = uAxis;

    const segPlane = new Plane(a, uAxis, normal);
    let sk: Sketch | CompoundSketch | Sketches | null = null;
    try {
      sk = profile.clone().sketchOnPlane(segPlane) as Sketch | CompoundSketch | Sketches;
      const segSolid = sk.extrude(len) as Shape3D;
      pieces.push(segSolid);
    } finally {
      safeDelete(sk);
      safeDelete(segPlane);
    }

    // Smooth spherical elbow joint at interior corners
    if (i < pts.length - 2 && elbowR > 1e-4) {
      const offsetCenter: [number, number, number] = [
        b[0] + uAxis[0] * cx2 + vAxis[0] * cy2,
        b[1] + uAxis[1] * cx2 + vAxis[1] * cy2,
        b[2] + uAxis[2] * cx2 + vAxis[2] * cy2,
      ];
      const sphere = makeSphere(elbowR).translate(
        offsetCenter[0],
        offsetCenter[1],
        offsetCenter[2]
      );
      pieces.push(sphere);
    }
  }

  if (pieces.length === 0) {
    throw new Error('sweep(): path had zero total length');
  }
  if (pieces.length === 1) {
    return pieces[0];
  }

  // Batch-fuse all segments in a single OCCT boolean pass with sequential fallback
  const oc = getOC();
  const argsList = new oc.TopTools_ListOfShape_1();
  const toolsList = new oc.TopTools_ListOfShape_1();
  const progress = new oc.Message_ProgressRange_1();
  const fuser = new oc.BRepAlgoAPI_Fuse_1();
  try {
    argsList.Append_1(pieces[0].wrapped);
    for (let i = 1; i < pieces.length; i++) {
      toolsList.Append_1(pieces[i].wrapped);
    }
    fuser.SetArguments(argsList);
    fuser.SetTools(toolsList);
    fuser.SetFuzzyValue(1e-3);
    fuser.Build(progress);
    if (fuser.IsDone()) {
      const fused = cast(fuser.Shape()) as Shape3D;
      if (fused && !fused.isNull) {
        for (const piece of pieces) safeDelete(piece);
        return fused;
      }
      safeDelete(fused);
    }
  } catch {
    // Fall through to sequential fuse
  } finally {
    safeDelete(fuser);
    safeDelete(progress);
    safeDelete(toolsList);
    safeDelete(argsList);
  }

  let acc = pieces[0];
  for (let i = 1; i < pieces.length; i++) {
    const piece = pieces[i];
    try {
      const fused = safeBoolean('fuse', acc, piece);
      safeDelete(acc);
      safeDelete(piece);
      acc = fused;
    } catch {
      const comp = makeCompound([acc.clone(), piece.clone()]) as Shape3D;
      safeDelete(acc);
      safeDelete(piece);
      acc = comp;
    }
  }
  return acc;
}

/**
 * Sweeps a 2D `Drawing` profile (solid or hollow) along a 3D multi-segment path.
 * Uses OCCT `BRepBuilderAPI_MakeWire` + `BRepOffsetAPI_MakePipeShell` / `BRepOffsetAPI_MakePipe`,
 * with automatic segment extrusion + spherical elbow fallback so sharp 3D polylines never fail.
 */
export function makeSweep(
  profile: Drawing,
  pathPoints: [number, number, number][],
  opts: SweepOptions = {}
): Shape3D {
  if (!Array.isArray(pathPoints) || pathPoints.length < 2) {
    throw new Error('sweep(): path must contain at least 2 3D [x, y, z] points');
  }

  const pts: [number, number, number][] = [];
  for (const p of pathPoints) {
    if (pts.length > 0) {
      const prev = pts[pts.length - 1];
      if (Math.hypot(p[0] - prev[0], p[1] - prev[1], p[2] - prev[2]) < 1e-6) {
        continue;
      }
    }
    pts.push(p);
  }
  if (pts.length < 2) {
    throw new Error('sweep(): path must contain at least 2 distinct 3D points');
  }

  const bendRadius = Math.max(0, opts.bendRadius ?? 0);
  const preferredTransition = opts.transition ?? 'round';

  const startTangent = normalizeVec3([
    pts[1][0] - pts[0][0],
    pts[1][1] - pts[0][1],
    pts[1][2] - pts[0][2],
  ]);
  const { normal, uAxis } = computeOrthonormalBasis(startTangent);

  const spineEdges = buildSpineEdges(pts, bendRadius);
  const startPlane = new Plane(pts[0], uAxis, normal);

  try {
    const sketched = profile.clone().sketchOnPlane(startPlane);

    if (sketched instanceof Sketch) {
      try {
        const swept = sweepSingleSketchAlongEdges(sketched, spineEdges, preferredTransition);
        if (swept) return swept;
      } finally {
        safeDelete(sketched);
      }
    } else if (sketched instanceof CompoundSketch) {
      // Hollow profile sweep (e.g. circle(d: 12mm) |> cut(circle(d: 8mm)) |> sweep(...))
      try {
        const outerSwept = sweepSingleSketchAlongEdges(
          sketched.outerSketch,
          spineEdges,
          preferredTransition
        );
        if (outerSwept) {
          let acc = outerSwept;
          let allHolesOk = true;
          for (const inner of sketched.innerSketches) {
            const innerSwept = sweepSingleSketchAlongEdges(inner, spineEdges, preferredTransition);
            if (!innerSwept) {
              allHolesOk = false;
              break;
            }
            const next = safeBoolean('cut', acc, innerSwept);
            safeDelete(acc);
            safeDelete(innerSwept);
            acc = next;
          }
          if (allHolesOk && isValidSolidWithVolume(acc)) {
            return acc;
          }
          safeDelete(acc);
        }
      } finally {
        safeDelete(sketched);
      }
    }
  } finally {
    safeDelete(startPlane);
    for (const e of spineEdges) safeDelete(e);
  }

  // Bulletproof fallback for tight/sharp 3D polylines where OCCT pipe self-intersects
  return fallbackSegmentedSweep(profile, pts);
}
