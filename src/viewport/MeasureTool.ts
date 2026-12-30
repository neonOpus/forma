import * as THREE from 'three';

export type Vec3Tuple = [number, number, number];

export interface MeasurementReadout {
  pointA: Vec3Tuple;
  pointB: Vec3Tuple;
  /** Exact Euclidean 3D distance between pointA and pointB in mm */
  distanceMm: number;
  /** Signed X component delta (pointB[0] - pointA[0]) in mm */
  dx: number;
  /** Signed Y component delta (pointB[1] - pointA[1]) in mm */
  dy: number;
  /** Signed Z component delta (pointB[2] - pointA[2]) in mm */
  dz: number;
  /** 3D midpoint between pointA and pointB in mm */
  midpoint: Vec3Tuple;
}

const CYAN_PRIMARY = 0x22d3ee;
const CYAN_GLOW = 0x67e8f9;
const CYAN_CORE = 0xecfeff;
const DELTA_X_ROSE = 0xf43f5e;
const DELTA_Y_EMERALD = 0x10b981;
const DELTA_Z_BLUE = 0x4f8ef7;

const AXIS_GUIDE_EPS_MM = 1e-3;
const DIRECT_LINE_RENDER_ORDER = 100;
const AXIS_GUIDE_RENDER_ORDER = 98;
const ANCHOR_RENDER_ORDER = 102;

const _upY = new THREE.Vector3(0, 1, 0);
const _axisX = new THREE.Vector3(1, 0, 0);
const _vecA = new THREE.Vector3();
const _vecB = new THREE.Vector3();
const _vecDir = new THREE.Vector3();
const _vecMid = new THREE.Vector3();
const _quat = new THREE.Quaternion();

function cleanZero(v: number): number {
  return Math.abs(v) < 1e-12 ? 0 : v;
}

/**
 * Pure measurement math helper returning exact Euclidean distance, signed axis deltas,
 * and 3D midpoint between two world-space coordinates in millimeters.
 */
export function computeMeasurement(a: Vec3Tuple, b: Vec3Tuple): MeasurementReadout {
  const dx = cleanZero(b[0] - a[0]);
  const dy = cleanZero(b[1] - a[1]);
  const dz = cleanZero(b[2] - a[2]);
  const distanceMm = cleanZero(Math.hypot(dx, dy, dz));

  return {
    pointA: [cleanZero(a[0]), cleanZero(a[1]), cleanZero(a[2])],
    pointB: [cleanZero(b[0]), cleanZero(b[1]), cleanZero(b[2])],
    distanceMm,
    dx,
    dy,
    dz,
    midpoint: [
      cleanZero((a[0] + b[0]) * 0.5),
      cleanZero((a[1] + b[1]) * 0.5),
      cleanZero((a[2] + b[2]) * 0.5),
    ],
  };
}

function getWorldHeightAtPoint(camera: THREE.Camera, point: THREE.Vector3): number {
  if ((camera as THREE.PerspectiveCamera).isPerspectiveCamera) {
    const persp = camera as THREE.PerspectiveCamera;
    const dist = Math.max(camera.position.distanceTo(point), 1e-3);
    const vFovRad = THREE.MathUtils.degToRad(persp.fov);
    return 2 * dist * Math.tan(vFovRad * 0.5);
  }
  if ((camera as THREE.OrthographicCamera).isOrthographicCamera) {
    const ortho = camera as THREE.OrthographicCamera;
    return Math.abs(ortho.top - ortho.bottom) / Math.max(ortho.zoom, 1e-4);
  }
  return Math.max(camera.position.distanceTo(point), 1);
}

interface AnchorVisual {
  group: THREE.Group;
}

interface DashedGuideVisual {
  line: THREE.Line<THREE.BufferGeometry, THREE.LineDashedMaterial>;
  geometry: THREE.BufferGeometry;
  material: THREE.LineDashedMaterial;
}

/**
 * Tactile 3D CAD Calliper / Tape Measure overlay visual (zero external dependencies beyond `three`).
 *
 * Renders:
 * - Glowing cyan anchor spheres (`#22d3ee`) at `pointA` (and `pointB` once set), auto-scaled to camera distance
 * - Always-on-top solid glowing cyan direct-distance line `pointA -> pointB` (`depthTest: false`, `renderOrder: 100`)
 * - Subtle dashed X/Y/Z axis component guides (`ΔX` rose, `ΔY` emerald, `ΔZ` blue) forming a neat
 *   3D right-angle delta cage whenever points differ along multiple axes
 */
export class MeasureToolVisual {
  public readonly root: THREE.Group;

  private readonly anchorA: AnchorVisual;
  private readonly anchorB: AnchorVisual;
  private readonly elbow1Mesh: THREE.Mesh<THREE.SphereGeometry, THREE.MeshBasicMaterial>;
  private readonly elbow2Mesh: THREE.Mesh<THREE.SphereGeometry, THREE.MeshBasicMaterial>;

  private readonly directLine: THREE.Line<THREE.BufferGeometry, THREE.LineBasicMaterial>;
  private readonly directBeam: THREE.Mesh<THREE.CylinderGeometry, THREE.MeshBasicMaterial>;
  private readonly directHalo: THREE.Mesh<THREE.CylinderGeometry, THREE.MeshBasicMaterial>;

  private readonly guideX: DashedGuideVisual;
  private readonly guideY: DashedGuideVisual;
  private readonly guideZ: DashedGuideVisual;

  private readonly circleGroup: THREE.Group;
  private readonly circleRing: THREE.LineLoop<THREE.BufferGeometry, THREE.LineBasicMaterial>;
  private readonly circleDiameterLine: THREE.Line<THREE.BufferGeometry, THREE.LineBasicMaterial>;
  private hasCircularHighlight = false;

  private readonly sharedSphereGeo: THREE.SphereGeometry;
  private readonly sharedCylinderGeo: THREE.CylinderGeometry;

  private pointA: Vec3Tuple | null = null;
  private pointB: Vec3Tuple | null = null;
  private currentReadout: MeasurementReadout | null = null;
  private currentDistanceMm = 0;
  private userVisible = true;
  private disposed = false;

  constructor() {
    this.root = new THREE.Group();
    this.root.name = 'FormaMeasureToolRoot';
    this.root.visible = false;

    this.sharedSphereGeo = new THREE.SphereGeometry(1, 20, 16);
    this.sharedCylinderGeo = new THREE.CylinderGeometry(1, 1, 1, 12, 1, false);

    this.anchorA = this.createAnchorVisual('MeasureAnchorA');
    this.anchorB = this.createAnchorVisual('MeasureAnchorB');
    this.root.add(this.anchorA.group, this.anchorB.group);

    // Subtle elbow nodes for the 3D right-angle delta projection cage
    const elbowMat = new THREE.MeshBasicMaterial({
      color: 0xe2e8f0,
      transparent: true,
      opacity: 0.72,
      depthTest: false,
      depthWrite: false,
    });
    this.elbow1Mesh = new THREE.Mesh(this.sharedSphereGeo, elbowMat);
    this.elbow1Mesh.name = 'MeasureDeltaElbow1';
    this.elbow1Mesh.renderOrder = AXIS_GUIDE_RENDER_ORDER + 1;
    this.elbow1Mesh.visible = false;

    this.elbow2Mesh = new THREE.Mesh(this.sharedSphereGeo, elbowMat.clone());
    this.elbow2Mesh.name = 'MeasureDeltaElbow2';
    this.elbow2Mesh.renderOrder = AXIS_GUIDE_RENDER_ORDER + 1;
    this.elbow2Mesh.visible = false;
    this.root.add(this.elbow1Mesh, this.elbow2Mesh);

    // Crisp razor-sharp direct distance line (always visible on top)
    const directLineGeo = new THREE.BufferGeometry();
    directLineGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0, 0, 0], 3));
    const directLineMat = new THREE.LineBasicMaterial({
      color: CYAN_PRIMARY,
      transparent: true,
      opacity: 0.98,
      depthTest: false,
      depthWrite: false,
    });
    this.directLine = new THREE.Line(directLineGeo, directLineMat);
    this.directLine.name = 'MeasureDirectLine';
    this.directLine.renderOrder = DIRECT_LINE_RENDER_ORDER;
    this.directLine.frustumCulled = false;
    this.directLine.visible = false;

    // Tactile slender glowing cylinder beam + outer soft halo (gives crisp weight on 1px WebGL platforms)
    const beamMat = new THREE.MeshBasicMaterial({
      color: CYAN_PRIMARY,
      transparent: true,
      opacity: 0.9,
      depthTest: false,
      depthWrite: false,
    });
    this.directBeam = new THREE.Mesh(this.sharedCylinderGeo, beamMat);
    this.directBeam.name = 'MeasureDirectBeam';
    this.directBeam.renderOrder = DIRECT_LINE_RENDER_ORDER;
    this.directBeam.frustumCulled = false;
    this.directBeam.visible = false;

    const haloMat = new THREE.MeshBasicMaterial({
      color: CYAN_GLOW,
      transparent: true,
      opacity: 0.22,
      blending: THREE.AdditiveBlending,
      depthTest: false,
      depthWrite: false,
    });
    this.directHalo = new THREE.Mesh(this.sharedCylinderGeo, haloMat);
    this.directHalo.name = 'MeasureDirectBeamHalo';
    this.directHalo.renderOrder = DIRECT_LINE_RENDER_ORDER - 1;
    this.directHalo.frustumCulled = false;
    this.directHalo.visible = false;

    this.root.add(this.directHalo, this.directBeam, this.directLine);

    // Subtle dashed axis component projection guides (ΔX rose, ΔY emerald, ΔZ blue)
    this.guideX = this.createDashedGuide('MeasureGuideDeltaX', DELTA_X_ROSE);
    this.guideY = this.createDashedGuide('MeasureGuideDeltaY', DELTA_Y_EMERALD);
    this.guideZ = this.createDashedGuide('MeasureGuideDeltaZ', DELTA_Z_BLUE);
    this.root.add(this.guideX.line, this.guideY.line, this.guideZ.line);

    // Smart Measure 2.0 circular / cylindrical Ø highlight ring + diameter chord
    this.circleGroup = new THREE.Group();
    this.circleGroup.name = 'MeasureSmartCircleHighlight';
    this.circleGroup.visible = false;

    const ringSegs = 64;
    const ringPts = new Float32Array(ringSegs * 3);
    for (let i = 0; i < ringSegs; i++) {
      const a = (i / ringSegs) * Math.PI * 2;
      ringPts[i * 3] = Math.cos(a);
      ringPts[i * 3 + 1] = Math.sin(a);
      ringPts[i * 3 + 2] = 0;
    }
    const ringGeo = new THREE.BufferGeometry();
    ringGeo.setAttribute('position', new THREE.BufferAttribute(ringPts, 3));
    const ringMat = new THREE.LineBasicMaterial({
      color: CYAN_GLOW,
      transparent: true,
      opacity: 0.94,
      depthTest: false,
      depthWrite: false,
    });
    this.circleRing = new THREE.LineLoop(ringGeo, ringMat);
    this.circleRing.name = 'MeasureCircleRing';
    this.circleRing.renderOrder = DIRECT_LINE_RENDER_ORDER;
    this.circleRing.frustumCulled = false;

    const diamGeo = new THREE.BufferGeometry();
    diamGeo.setAttribute('position', new THREE.Float32BufferAttribute([-1, 0, 0, 1, 0, 0], 3));
    const diamMat = new THREE.LineBasicMaterial({
      color: CYAN_PRIMARY,
      transparent: true,
      opacity: 0.78,
      depthTest: false,
      depthWrite: false,
    });
    this.circleDiameterLine = new THREE.Line(diamGeo, diamMat);
    this.circleDiameterLine.name = 'MeasureCircleDiameter';
    this.circleDiameterLine.renderOrder = DIRECT_LINE_RENDER_ORDER;
    this.circleDiameterLine.frustumCulled = false;

    this.circleGroup.add(this.circleRing, this.circleDiameterLine);
    this.root.add(this.circleGroup);
  }

  /** Alias for `root` for convenience when attaching to a Three.js Scene. */
  public get group(): THREE.Group {
    return this.root;
  }

  /**
   * Sets both endpoints (or only `pointA` while picking the second point) and updates all visuals.
   * Returns the computed `MeasurementReadout` when both endpoints are set, or `null` otherwise.
   */
  public setPoints(pointA: Vec3Tuple | null, pointB: Vec3Tuple | null = null): MeasurementReadout | null {
    if (this.disposed) return null;
    this.pointA = pointA ? [cleanZero(pointA[0]), cleanZero(pointA[1]), cleanZero(pointA[2])] : null;
    this.pointB = pointB ? [cleanZero(pointB[0]), cleanZero(pointB[1]), cleanZero(pointB[2])] : null;
    this.rebuildVisuals();
    return this.currentReadout;
  }

  /** Sets or clears the first measurement anchor `pointA`. */
  public setPointA(pointA: Vec3Tuple | null): void {
    this.setPoints(pointA, this.pointB);
  }

  /** Sets or clears the second measurement anchor `pointB` and returns the readout if both points are set. */
  public setPointB(pointB: Vec3Tuple | null): MeasurementReadout | null {
    return this.setPoints(this.pointA, pointB);
  }

  /** Shows a glowing cyan 3D circle & diameter calliper ring for cylindrical faces or circular edges. */
  public setCircularHighlight(
    center: Vec3Tuple,
    axis: Vec3Tuple,
    radiusMm: number
  ): void {
    if (this.disposed || !Number.isFinite(radiusMm) || radiusMm <= 1e-4) {
      this.clearCircularHighlight();
      return;
    }
    _vecDir.set(axis[0], axis[1], axis[2]);
    if (_vecDir.lengthSq() < 1e-10) {
      _vecDir.set(0, 0, 1);
    } else {
      _vecDir.normalize();
    }
    _vecA.set(0, 0, 1);
    if (_vecDir.z < -0.999999) {
      _quat.setFromAxisAngle(_axisX, Math.PI);
    } else {
      _quat.setFromUnitVectors(_vecA, _vecDir);
    }
    this.circleGroup.position.set(center[0], center[1], center[2]);
    this.circleGroup.quaternion.copy(_quat);
    this.circleGroup.scale.setScalar(radiusMm);
    this.circleGroup.visible = true;
    this.hasCircularHighlight = true;
    this.root.visible = this.userVisible;
  }

  /** Clears any active circular / cylindrical Ø highlight ring. */
  public clearCircularHighlight(): void {
    this.hasCircularHighlight = false;
    this.circleGroup.visible = false;
    this.root.visible =
      this.userVisible && (this.pointA !== null || this.pointB !== null);
  }

  /** Clears both endpoints, circular highlight, and hides the measurement overlay. */
  public clear(): void {
    this.hasCircularHighlight = false;
    this.circleGroup.visible = false;
    this.setPoints(null, null);
  }

  /** Controls overall visibility without discarding the active measurement endpoints. */
  public setVisible(visible: boolean): void {
    this.userVisible = visible;
    this.root.visible =
      visible &&
      (this.pointA !== null || this.pointB !== null || this.hasCircularHighlight);
  }

  /** Returns the current measurement readout if both `pointA` and `pointB` are set. */
  public getReadout(): MeasurementReadout | null {
    return this.currentReadout;
  }

  /** Returns copies of the active endpoints. */
  public getPoints(): { pointA: Vec3Tuple | null; pointB: Vec3Tuple | null } {
    return {
      pointA: this.pointA ? [...this.pointA] as Vec3Tuple : null,
      pointB: this.pointB ? [...this.pointB] as Vec3Tuple : null,
    };
  }

  /**
   * Auto-scales anchor spheres, direct-distance beam thickness, elbow nodes, and dashed guide
   * dash/gap proportions neatly to camera distance. Call once per frame in the render loop.
   */
  public update(camera: THREE.Camera): void {
    if (this.disposed || !this.root.visible) return;

    let refHeight = 0;

    if (this.anchorA.group.visible) {
      const hA = getWorldHeightAtPoint(camera, this.anchorA.group.position);
      const rA = THREE.MathUtils.clamp(hA * 0.0082, 0.04, 500);
      this.anchorA.group.scale.setScalar(rA);
      refHeight = hA;
    }

    if (this.anchorB.group.visible) {
      const hB = getWorldHeightAtPoint(camera, this.anchorB.group.position);
      const rB = THREE.MathUtils.clamp(hB * 0.0082, 0.04, 500);
      this.anchorB.group.scale.setScalar(rB);
      refHeight = refHeight > 0 ? 0.5 * (refHeight + hB) : hB;
    }

    if (this.currentReadout && this.currentDistanceMm > 1e-6) {
      _vecMid.set(
        this.currentReadout.midpoint[0],
        this.currentReadout.midpoint[1],
        this.currentReadout.midpoint[2],
      );
      const hMid = getWorldHeightAtPoint(camera, _vecMid);
      const beamRadius = THREE.MathUtils.clamp(hMid * 0.0021, 0.012, 160);
      const haloRadius = beamRadius * 2.5;

      this.directBeam.scale.set(beamRadius, this.currentDistanceMm, beamRadius);
      this.directHalo.scale.set(haloRadius, this.currentDistanceMm, haloRadius);

      const elbowRadius = THREE.MathUtils.clamp(hMid * 0.0036, 0.02, 220);
      if (this.elbow1Mesh.visible) this.elbow1Mesh.scale.setScalar(elbowRadius);
      if (this.elbow2Mesh.visible) this.elbow2Mesh.scale.setScalar(elbowRadius);

      // Keep dashed guide cadence crisp regardless of zoom level
      const dashSize = THREE.MathUtils.clamp(hMid * 0.014, 0.06, 1200);
      const gapSize = dashSize * 0.65;
      this.updateGuideDashScale(this.guideX, dashSize, gapSize);
      this.updateGuideDashScale(this.guideY, dashSize, gapSize);
      this.updateGuideDashScale(this.guideZ, dashSize, gapSize);
    } else if (refHeight > 0) {
      const elbowRadius = THREE.MathUtils.clamp(refHeight * 0.0036, 0.02, 220);
      if (this.elbow1Mesh.visible) this.elbow1Mesh.scale.setScalar(elbowRadius);
      if (this.elbow2Mesh.visible) this.elbow2Mesh.scale.setScalar(elbowRadius);
    }
  }

  /** Releases all GPU geometries and materials owned by this visual. Safe to call repeatedly. */
  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();

    this.root.traverse((obj) => {
      const renderable = obj as THREE.Object3D & {
        geometry?: THREE.BufferGeometry;
        material?: THREE.Material | THREE.Material[];
      };
      if (renderable.geometry) geometries.add(renderable.geometry);
      if (renderable.material) {
        if (Array.isArray(renderable.material)) {
          for (const mat of renderable.material) materials.add(mat);
        } else {
          materials.add(renderable.material);
        }
      }
    });

    geometries.add(this.sharedSphereGeo);
    geometries.add(this.sharedCylinderGeo);

    for (const geo of geometries) geo.dispose();
    for (const mat of materials) mat.dispose();

    this.root.clear();
    this.root.visible = false;
    this.pointA = null;
    this.pointB = null;
    this.currentReadout = null;
  }

  private createAnchorVisual(name: string): AnchorVisual {
    const group = new THREE.Group();
    group.name = name;
    group.visible = false;

    const haloMat = new THREE.MeshBasicMaterial({
      color: CYAN_GLOW,
      transparent: true,
      opacity: 0.26,
      blending: THREE.AdditiveBlending,
      depthTest: false,
      depthWrite: false,
    });
    const halo = new THREE.Mesh(this.sharedSphereGeo, haloMat);
    halo.scale.setScalar(1.85);
    halo.renderOrder = ANCHOR_RENDER_ORDER - 1;

    const bodyMat = new THREE.MeshBasicMaterial({
      color: CYAN_PRIMARY,
      transparent: true,
      opacity: 0.96,
      depthTest: false,
      depthWrite: false,
    });
    const body = new THREE.Mesh(this.sharedSphereGeo, bodyMat);
    body.renderOrder = ANCHOR_RENDER_ORDER;

    const coreMat = new THREE.MeshBasicMaterial({
      color: CYAN_CORE,
      transparent: true,
      opacity: 0.95,
      depthTest: false,
      depthWrite: false,
    });
    const core = new THREE.Mesh(this.sharedSphereGeo, coreMat);
    core.scale.setScalar(0.42);
    core.renderOrder = ANCHOR_RENDER_ORDER + 1;

    group.add(halo, body, core);
    return { group };
  }

  private createDashedGuide(name: string, colorHex: number): DashedGuideVisual {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0, 0, 0], 3));

    const material = new THREE.LineDashedMaterial({
      color: colorHex,
      dashSize: 1.0,
      gapSize: 0.65,
      transparent: true,
      opacity: 0.72,
      depthTest: false,
      depthWrite: false,
    });

    const line = new THREE.Line(geometry, material);
    line.name = name;
    line.renderOrder = AXIS_GUIDE_RENDER_ORDER;
    line.frustumCulled = false;
    line.visible = false;

    return { line, geometry, material };
  }

  private updateGuideDashScale(guide: DashedGuideVisual, dashSize: number, gapSize: number): void {
    if (!guide.line.visible) return;
    if (
      Math.abs(guide.material.dashSize - dashSize) > 1e-4 ||
      Math.abs(guide.material.gapSize - gapSize) > 1e-4
    ) {
      guide.material.dashSize = dashSize;
      guide.material.gapSize = gapSize;
    }
  }

  private setSegmentGeometry(
    geometry: THREE.BufferGeometry,
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
  ): void {
    const pos = geometry.getAttribute('position') as THREE.BufferAttribute;
    pos.setXYZ(0, ax, ay, az);
    pos.setXYZ(1, bx, by, bz);
    pos.needsUpdate = true;
    geometry.computeBoundingSphere();
  }

  private rebuildVisuals(): void {
    const hasA = this.pointA !== null;
    const hasB = this.pointB !== null;

    this.root.visible =
      this.userVisible && (hasA || hasB || this.hasCircularHighlight);

    if (hasA && this.pointA) {
      this.anchorA.group.position.set(this.pointA[0], this.pointA[1], this.pointA[2]);
      this.anchorA.group.visible = true;
    } else {
      this.anchorA.group.visible = false;
    }

    if (hasB && this.pointB) {
      this.anchorB.group.position.set(this.pointB[0], this.pointB[1], this.pointB[2]);
      this.anchorB.group.visible = true;
    } else {
      this.anchorB.group.visible = false;
    }

    if (!hasA || !hasB || !this.pointA || !this.pointB) {
      this.currentReadout = null;
      this.currentDistanceMm = 0;
      this.directLine.visible = false;
      this.directBeam.visible = false;
      this.directHalo.visible = false;
      this.guideX.line.visible = false;
      this.guideY.line.visible = false;
      this.guideZ.line.visible = false;
      this.elbow1Mesh.visible = false;
      this.elbow2Mesh.visible = false;
      // Reasonable default anchor radius prior to first update(camera)
      if (hasA) this.anchorA.group.scale.setScalar(0.6);
      if (hasB) this.anchorB.group.scale.setScalar(0.6);
      return;
    }

    const readout = computeMeasurement(this.pointA, this.pointB);
    this.currentReadout = readout;
    this.currentDistanceMm = readout.distanceMm;

    const [ax, ay, az] = readout.pointA;
    const [bx, by, bz] = readout.pointB;

    // Direct cyan line + glowing beam
    if (readout.distanceMm > 1e-6) {
      this.setSegmentGeometry(this.directLine.geometry, ax, ay, az, bx, by, bz);
      this.directLine.visible = true;

      _vecA.set(ax, ay, az);
      _vecB.set(bx, by, bz);
      _vecDir.subVectors(_vecB, _vecA).divideScalar(readout.distanceMm);
      _vecMid.set(readout.midpoint[0], readout.midpoint[1], readout.midpoint[2]);

      // Align cylinder (+Y local axis) along pointA -> pointB
      if (_vecDir.y < -0.999999) {
        _quat.setFromAxisAngle(_axisX, Math.PI);
      } else {
        _quat.setFromUnitVectors(_upY, _vecDir);
      }

      const defaultAnchorR = THREE.MathUtils.clamp(readout.distanceMm * 0.02, 0.15, 2.0);
      const defaultBeamR = defaultAnchorR * 0.25;
      this.anchorA.group.scale.setScalar(defaultAnchorR);
      this.anchorB.group.scale.setScalar(defaultAnchorR);

      this.directBeam.position.copy(_vecMid);
      this.directBeam.quaternion.copy(_quat);
      this.directBeam.scale.set(defaultBeamR, readout.distanceMm, defaultBeamR);
      this.directBeam.visible = true;

      this.directHalo.position.copy(_vecMid);
      this.directHalo.quaternion.copy(_quat);
      this.directHalo.scale.set(defaultBeamR * 2.5, readout.distanceMm, defaultBeamR * 2.5);
      this.directHalo.visible = true;
    } else {
      this.directLine.visible = false;
      this.directBeam.visible = false;
      this.directHalo.visible = false;
    }

    // 3D right-angle delta projection cage when points differ along 2 or 3 axes:
    //   A (ax, ay, az) --ΔX--> C1 (bx, ay, az) --ΔY--> C2 (bx, by, az) --ΔZ--> B (bx, by, bz)
    const hasDx = Math.abs(readout.dx) > AXIS_GUIDE_EPS_MM;
    const hasDy = Math.abs(readout.dy) > AXIS_GUIDE_EPS_MM;
    const hasDz = Math.abs(readout.dz) > AXIS_GUIDE_EPS_MM;
    const activeAxes = (hasDx ? 1 : 0) + (hasDy ? 1 : 0) + (hasDz ? 1 : 0);

    if (activeAxes >= 2) {
      const defaultDash = THREE.MathUtils.clamp(readout.distanceMm * 0.04, 0.2, 5.0);
      const defaultGap = defaultDash * 0.65;
      const defaultElbowR = THREE.MathUtils.clamp(readout.distanceMm * 0.009, 0.08, 1.0);

      if (hasDx) {
        this.setSegmentGeometry(this.guideX.geometry, ax, ay, az, bx, ay, az);
        this.guideX.material.dashSize = defaultDash;
        this.guideX.material.gapSize = defaultGap;
        this.guideX.line.computeLineDistances();
        this.guideX.line.visible = true;
      } else {
        this.guideX.line.visible = false;
      }

      if (hasDy) {
        this.setSegmentGeometry(this.guideY.geometry, bx, ay, az, bx, by, az);
        this.guideY.material.dashSize = defaultDash;
        this.guideY.material.gapSize = defaultGap;
        this.guideY.line.computeLineDistances();
        this.guideY.line.visible = true;
      } else {
        this.guideY.line.visible = false;
      }

      if (hasDz) {
        this.setSegmentGeometry(this.guideZ.geometry, bx, by, az, bx, by, bz);
        this.guideZ.material.dashSize = defaultDash;
        this.guideZ.material.gapSize = defaultGap;
        this.guideZ.line.computeLineDistances();
        this.guideZ.line.visible = true;
      } else {
        this.guideZ.line.visible = false;
      }

      // Show right-angle corner dots where two active guide axes meet
      if (hasDx && (hasDy || hasDz)) {
        this.elbow1Mesh.position.set(bx, ay, az);
        this.elbow1Mesh.scale.setScalar(defaultElbowR);
        this.elbow1Mesh.visible = true;
      } else {
        this.elbow1Mesh.visible = false;
      }

      if (hasDy && hasDz) {
        this.elbow2Mesh.position.set(bx, by, az);
        this.elbow2Mesh.scale.setScalar(defaultElbowR);
        this.elbow2Mesh.visible = true;
      } else {
        this.elbow2Mesh.visible = false;
      }
    } else {
      this.guideX.line.visible = false;
      this.guideY.line.visible = false;
      this.guideZ.line.visible = false;
      this.elbow1Mesh.visible = false;
      this.elbow2Mesh.visible = false;
    }
  }
}
