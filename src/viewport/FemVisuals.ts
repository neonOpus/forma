import * as THREE from 'three';
import type {
  FeaVisualSpec,
  FemBearingLoad,
  FemFaceId,
  FemForceLoad,
  FemGravityLoad,
  FemPressureLoad,
  FemThermalLoad,
  FemTorqueLoad,
} from '../analysis/femTypes';
import type { LoadDirection } from '../analysis/stress';
import type { TessellatedPart } from '../kernel/types';
import { computePartsBoundingBox, disposeObject3D } from './sceneUtils';

const UP_Y = new THREE.Vector3(0, 1, 0);
const AXIS_X = new THREE.Vector3(1, 0, 0);

// High-craft simulation color palette (ANSYS Discovery / SolidWorks Simulation inspired)
const COLORS = {
  feaMesh: 0x38bdf8,
  fixture: 0x10b981,
  fixtureEmissive: 0x059669,
  fixtureHighlight: 0x6ee7b7,
  force: 0xf43f5e,
  forceEmissive: 0xe11d48,
  forceHighlight: 0xfda4af,
  pressure: 0xf59e0b,
  pressureEmissive: 0xd97706,
  pressureHighlight: 0xfcd34d,
  torque: 0xa855f7,
  torqueEmissive: 0x9333ea,
  torqueHighlight: 0xd8b4fe,
  bearing: 0x06b6d4,
  bearingEmissive: 0x0891b2,
  bearingHighlight: 0x67e8f9,
  gravity: 0xeab308,
  gravityEmissive: 0xca8a04,
  gravityHighlight: 0xfde047,
  thermalHot: 0xfb7185,
  thermalHotEmissive: 0xe11d48,
  thermalCold: 0x38bdf8,
  thermalColdEmissive: 0x0284c7,
} as const;

interface FaceFrame {
  face: FemFaceId;
  center: THREE.Vector3;
  normal: THREE.Vector3;
  uAxis: THREE.Vector3;
  vAxis: THREE.Vector3;
  uSpan: number;
  vSpan: number;
}

interface ArrowStyle {
  color: number;
  emissive: number;
  length: number;
  shaftRadius: number;
  headRadius: number;
  headLength: number;
  opacity?: number;
  doubleChevron?: boolean;
}

const WORLD_LOAD_DIRECTIONS: Record<LoadDirection, readonly [number, number, number]> = {
  '-Z': [0, 0, -1],
  '+Z': [0, 0, 1],
  '+X': [1, 0, 0],
  '-X': [-1, 0, 0],
  '+Y': [0, 1, 0],
  '-Y': [0, -1, 0],
};

function computeFallbackBoundingBox(parts: TessellatedPart[]): THREE.Box3 | null {
  const box = computePartsBoundingBox(parts);
  if (box && !box.isEmpty()) return box;

  const fallback = new THREE.Box3();
  const pt = new THREE.Vector3();
  let hasPoint = false;

  for (const part of parts) {
    const pos = part.positions;
    if (!pos || pos.length < 3) continue;
    for (let i = 0; i + 2 < pos.length; i += 3) {
      const x = pos[i];
      const y = pos[i + 1];
      const z = pos[i + 2];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      pt.set(x, y, z);
      fallback.expandByPoint(pt);
      hasPoint = true;
    }
  }

  return hasPoint && !fallback.isEmpty() ? fallback : null;
}

/**
 * Computes a right-handed (uAxis × vAxis = outwardNormal) coordinate frame on the
 * specified bounding-box face in Forma's Z-up CAD coordinate system.
 */
function buildFaceFrame(bbox: THREE.Box3, face: FemFaceId): FaceFrame {
  const center = bbox.getCenter(new THREE.Vector3());
  const size = bbox.getSize(new THREE.Vector3());
  const sx = Math.max(size.x, 1e-3);
  const sy = Math.max(size.y, 1e-3);
  const sz = Math.max(size.z, 1e-3);

  switch (face) {
    case 'top':
      return {
        face,
        center: new THREE.Vector3(center.x, center.y, bbox.max.z),
        normal: new THREE.Vector3(0, 0, 1),
        uAxis: new THREE.Vector3(1, 0, 0),
        vAxis: new THREE.Vector3(0, 1, 0),
        uSpan: sx,
        vSpan: sy,
      };
    case 'bottom':
      return {
        face,
        center: new THREE.Vector3(center.x, center.y, bbox.min.z),
        normal: new THREE.Vector3(0, 0, -1),
        uAxis: new THREE.Vector3(1, 0, 0),
        vAxis: new THREE.Vector3(0, -1, 0),
        uSpan: sx,
        vSpan: sy,
      };
    case 'right':
      return {
        face,
        center: new THREE.Vector3(bbox.max.x, center.y, center.z),
        normal: new THREE.Vector3(1, 0, 0),
        uAxis: new THREE.Vector3(0, 1, 0),
        vAxis: new THREE.Vector3(0, 0, 1),
        uSpan: sy,
        vSpan: sz,
      };
    case 'left':
      return {
        face,
        center: new THREE.Vector3(bbox.min.x, center.y, center.z),
        normal: new THREE.Vector3(-1, 0, 0),
        uAxis: new THREE.Vector3(0, -1, 0),
        vAxis: new THREE.Vector3(0, 0, 1),
        uSpan: sy,
        vSpan: sz,
      };
    case 'front':
      return {
        face,
        center: new THREE.Vector3(center.x, bbox.min.y, center.z),
        normal: new THREE.Vector3(0, -1, 0),
        uAxis: new THREE.Vector3(1, 0, 0),
        vAxis: new THREE.Vector3(0, 0, 1),
        uSpan: sx,
        vSpan: sz,
      };
    case 'back':
      return {
        face,
        center: new THREE.Vector3(center.x, bbox.max.y, center.z),
        normal: new THREE.Vector3(0, 1, 0),
        uAxis: new THREE.Vector3(-1, 0, 0),
        vAxis: new THREE.Vector3(0, 0, 1),
        uSpan: sx,
        vSpan: sz,
      };
  }
}

function resolveWorldDirection(dir: LoadDirection): THREE.Vector3 {
  const vec = WORLD_LOAD_DIRECTIONS[dir] ?? WORLD_LOAD_DIRECTIONS['-Z'];
  return new THREE.Vector3(vec[0], vec[1], vec[2]);
}

function resolveFaceLoadDirection(
  direction: LoadDirection | 'normal-in' | 'normal-out',
  face: FaceFrame,
): THREE.Vector3 {
  if (direction === 'normal-in') {
    return face.normal.clone().negate();
  }
  if (direction === 'normal-out') {
    return face.normal.clone();
  }
  return resolveWorldDirection(direction);
}

function quaternionFromUpY(unitDir: THREE.Vector3): THREE.Quaternion {
  const quat = new THREE.Quaternion();
  if (unitDir.y < -0.999999) {
    quat.setFromAxisAngle(AXIS_X, Math.PI);
  } else {
    quat.setFromUnitVectors(UP_Y, unitDir);
  }
  return quat;
}

function createSolidEmissiveMaterial(
  color: number,
  emissive: number,
  emissiveIntensity = 0.46,
  opacity = 0.95,
): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color,
    emissive,
    emissiveIntensity,
    roughness: 0.28,
    metalness: 0.14,
    transparent: opacity < 0.999,
    opacity,
    depthTest: true,
    depthWrite: true,
  });
}

/**
 * Builds a sleek 3D vector arrow with its tail at `tailPos` and its cone tip at
 * `tailPos + unitDir * style.length`.
 */
function createArrowFromTail(
  tailPos: THREE.Vector3,
  direction: THREE.Vector3,
  style: ArrowStyle,
): THREE.Group {
  const group = new THREE.Group();
  const unitDir = direction.clone();
  if (unitDir.lengthSq() < 1e-10) {
    unitDir.set(0, 0, -1);
  } else {
    unitDir.normalize();
  }

  const totalLen = Math.max(style.length, 0.5);
  const headLen = Math.min(style.headLength, totalLen * 0.55);
  const shaftLen = Math.max(totalLen - headLen, totalLen * 0.2);

  const mat = createSolidEmissiveMaterial(
    style.color,
    style.emissive,
    0.48,
    style.opacity ?? 0.95,
  );

  // Cylindrical shaft from y = 0 .. shaftLen
  const shaftGeo = new THREE.CylinderGeometry(
    style.shaftRadius,
    style.shaftRadius,
    shaftLen,
    14,
    1,
    false,
  );
  const shaftMesh = new THREE.Mesh(shaftGeo, mat);
  shaftMesh.position.y = shaftLen * 0.5;
  shaftMesh.renderOrder = 8;
  group.add(shaftMesh);

  // Primary conical arrowhead from y = shaftLen .. totalLen
  const headGeo = new THREE.ConeGeometry(style.headRadius, headLen, 18, 1, false);
  const headMesh = new THREE.Mesh(headGeo, mat.clone());
  headMesh.position.y = shaftLen + headLen * 0.5;
  headMesh.renderOrder = 8;
  group.add(headMesh);

  // Optional secondary chevron cone (used for thermal expansion/contraction arrows)
  if (style.doubleChevron && shaftLen > headLen * 0.7) {
    const secondHeadGeo = new THREE.ConeGeometry(
      style.headRadius * 0.84,
      headLen * 0.78,
      16,
      1,
      false,
    );
    const secondHead = new THREE.Mesh(secondHeadGeo, mat.clone());
    secondHead.position.y = Math.max(headLen * 0.45, shaftLen - headLen * 0.15);
    secondHead.renderOrder = 8;
    group.add(secondHead);
  }

  group.position.copy(tailPos);
  group.quaternion.copy(quaternionFromUpY(unitDir));
  return group;
}

/**
 * Places a 3D load arrow on a face anchor so it is ALWAYS cleanly outside the solid:
 * - Pushing into face (`dir · n < -0.15`): cone tip kisses the face, shaft extends outward.
 * - Pulling out of face (`dir · n > 0.15`): tail kisses the face, tip extends outward.
 * - Shear/tangential (`|dir · n| <= 0.15`): floats cleanly outside the face along `+n`.
 */
function createFaceAnchoredArrow(
  anchor: THREE.Vector3,
  faceNormal: THREE.Vector3,
  direction: THREE.Vector3,
  style: ArrowStyle,
  surfaceGap: number,
): THREE.Group {
  const unitDir = direction.clone().normalize();
  const dot = unitDir.dot(faceNormal);
  const tailPos = new THREE.Vector3();

  if (dot < -0.15) {
    // Pushing into face: tip lands at anchor + n * surfaceGap
    tailPos
      .copy(anchor)
      .addScaledVector(faceNormal, surfaceGap)
      .addScaledVector(unitDir, -style.length);
  } else if (dot > 0.15) {
    // Pulling away from face: tail starts at anchor + n * surfaceGap
    tailPos.copy(anchor).addScaledVector(faceNormal, surfaceGap);
  } else {
    // Tangential / shear: float cleanly outside the face centered over anchor
    const lift = Math.max(surfaceGap, style.headRadius * 1.45);
    tailPos
      .copy(anchor)
      .addScaledVector(faceNormal, lift)
      .addScaledVector(unitDir, -style.length * 0.5);
  }

  return createArrowFromTail(tailPos, unitDir, style);
}

/**
 * Builds a translucent tinted face pad + crisp perimeter border frame lying flush just outside a face.
 */
function createFacePad(
  face: FaceFrame,
  fillColor: number,
  borderColor: number,
  fillOpacity: number,
  borderOpacity: number,
  padOffset: number,
): THREE.Group {
  const group = new THREE.Group();
  const w = Math.max(face.uSpan * 0.96, 0.5);
  const h = Math.max(face.vSpan * 0.96, 0.5);

  const fillGeo = new THREE.PlaneGeometry(w, h);
  const fillMat = new THREE.MeshBasicMaterial({
    color: fillColor,
    transparent: true,
    opacity: fillOpacity,
    side: THREE.DoubleSide,
    depthTest: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const fillMesh = new THREE.Mesh(fillGeo, fillMat);
  fillMesh.renderOrder = 5;
  group.add(fillMesh);

  const hw = w * 0.5;
  const hh = h * 0.5;
  const borderPts = new Float32Array([
    -hw, -hh, 0.01,
    hw, -hh, 0.01,
    hw, hh, 0.01,
    -hw, hh, 0.01,
    -hw, -hh, 0.01,
  ]);
  const borderGeo = new THREE.BufferGeometry();
  borderGeo.setAttribute('position', new THREE.BufferAttribute(borderPts, 3));
  const borderMat = new THREE.LineBasicMaterial({
    color: borderColor,
    transparent: true,
    opacity: borderOpacity,
    depthTest: true,
    depthWrite: false,
  });
  const borderLine = new THREE.Line(borderGeo, borderMat);
  borderLine.renderOrder = 6;
  group.add(borderLine);

  const basis = new THREE.Matrix4().makeBasis(face.uAxis, face.vAxis, face.normal);
  group.quaternion.setFromRotationMatrix(basis);
  group.position.copy(face.center).addScaledVector(face.normal, padOffset);
  return group;
}

function getGridFractions(span: number, diag: number, preferThree: boolean): number[] {
  if (span < Math.max(3, diag * 0.065)) {
    return [0];
  }
  if (!preferThree && span < Math.max(14, diag * 0.24)) {
    return [-0.25, 0.25];
  }
  return [-0.32, 0, 0.32];
}

/**
 * High-craft 3D FEA Visuals Controller for Forma CAD.
 *
 * Manages three scene layers inside `this.root`:
 * 1. `feaMeshGroup`: Crisp semi-transparent 3D finite-element hexahedral mesh wireframe overlay
 * 2. `fixturesGroup`: Emerald green 3D fixed-constraint anchor pyramid arrays + clamped face pads
 * 3. `loadsGroup`: 6 distinct ANSYS/SolidWorks-grade 3D load visualizers (Force, Pressure, Torque, Bearing, Gravity, Thermal)
 */
export class FemVisualsController {
  public readonly root: THREE.Group;

  private readonly feaMeshGroup: THREE.Group;
  private readonly fixturesGroup: THREE.Group;
  private readonly loadsGroup: THREE.Group;
  private disposed = false;

  constructor() {
    this.root = new THREE.Group();
    this.root.name = 'FemVisualsRoot';

    this.feaMeshGroup = new THREE.Group();
    this.feaMeshGroup.name = 'FemFeaMeshGroup';
    this.feaMeshGroup.visible = false;

    this.fixturesGroup = new THREE.Group();
    this.fixturesGroup.name = 'FemFixturesGroup';
    this.fixturesGroup.visible = false;

    this.loadsGroup = new THREE.Group();
    this.loadsGroup.name = 'FemLoadsGroup';
    this.loadsGroup.visible = false;

    this.root.add(this.feaMeshGroup, this.fixturesGroup, this.loadsGroup);
  }

  /**
   * Updates the live 3D FEA mesh wireframe overlay (`THREE.LineSegments`) from per-part
   * segment vertex buffers `[x0, y0, z0, x1, y1, z1, ...]`. Cleanly disposes previous GPU buffers.
   */
  public updateFeaMesh(
    edgesByPart: Record<string, Float32Array> | null | undefined,
    visible: boolean,
  ): void {
    if (this.disposed) return;

    disposeObject3D(this.feaMeshGroup);
    this.feaMeshGroup.clear();
    this.feaMeshGroup.visible = Boolean(visible);

    if (!visible || !edgesByPart) return;

    for (const [partName, rawEdges] of Object.entries(edgesByPart)) {
      if (!rawEdges || rawEdges.length < 6) continue;
      const usableFloats = Math.floor(rawEdges.length / 6) * 6;
      if (usableFloats < 6) continue;

      const segmentData =
        usableFloats === rawEdges.length ? rawEdges : rawEdges.subarray(0, usableFloats);

      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(segmentData, 3));
      geometry.computeBoundingSphere();

      const material = new THREE.LineBasicMaterial({
        color: COLORS.feaMesh,
        transparent: true,
        opacity: 0.42,
        depthTest: true,
        depthWrite: false,
      });

      const lineSegments = new THREE.LineSegments(geometry, material);
      lineSegments.name = `FeaMeshWireframe_${partName}`;
      lineSegments.renderOrder = 6;
      this.feaMeshGroup.add(lineSegments);
    }
  }

  /**
   * Rebuilds all 3D fixed constraint anchor pins and enabled 3D load visualizers
   * scaled cleanly to the active assembly bounding box.
   */
  public updateLoadsAndFixtures(
    parts: TessellatedPart[],
    spec: FeaVisualSpec | null | undefined,
  ): void {
    if (this.disposed) return;

    disposeObject3D(this.fixturesGroup);
    this.fixturesGroup.clear();
    disposeObject3D(this.loadsGroup);
    this.loadsGroup.clear();

    if (!spec || !spec.active || !parts || parts.length === 0) {
      this.fixturesGroup.visible = false;
      this.loadsGroup.visible = false;
      return;
    }

    const bbox = computeFallbackBoundingBox(parts);
    if (!bbox) {
      this.fixturesGroup.visible = false;
      this.loadsGroup.visible = false;
      return;
    }

    const size = bbox.getSize(new THREE.Vector3());
    const diag = Math.max(size.length(), 1);
    const arrowLen = THREE.MathUtils.clamp(diag * 0.22, 6, 35);
    const surfaceGap = Math.max(0.12, diag * 0.0025);

    // Build Fixed Support Anchor Pins (deduplicated)
    const uniqueFixedFaces = Array.from(new Set(spec.fixedFaces ?? []));
    for (const faceId of uniqueFixedFaces) {
      const frame = buildFaceFrame(bbox, faceId);
      const fixtureVisual = this.buildFixtureFaceVisual(frame, diag, surfaceGap);
      this.fixturesGroup.add(fixtureVisual);
    }
    this.fixturesGroup.visible = this.fixturesGroup.children.length > 0;

    // Build All Enabled Load Visualizers
    const enabledLoads = (spec.loads ?? []).filter((load) => load.enabled);
    const forceCountByFace = new Map<FemFaceId, number>();

    for (const load of enabledLoads) {
      switch (load.kind) {
        case 'force': {
          const faceIdx = forceCountByFace.get(load.face) ?? 0;
          forceCountByFace.set(load.face, faceIdx + 1);
          const frame = buildFaceFrame(bbox, load.face);
          this.loadsGroup.add(
            this.buildForceLoadVisual(load, frame, diag, arrowLen, surfaceGap, faceIdx),
          );
          break;
        }
        case 'pressure': {
          const frame = buildFaceFrame(bbox, load.face);
          this.loadsGroup.add(
            this.buildPressureLoadVisual(load, frame, diag, arrowLen, surfaceGap),
          );
          break;
        }
        case 'torque': {
          const frame = buildFaceFrame(bbox, load.face);
          this.loadsGroup.add(this.buildTorqueLoadVisual(load, frame, arrowLen));
          break;
        }
        case 'bearing': {
          const frame = buildFaceFrame(bbox, load.face);
          this.loadsGroup.add(
            this.buildBearingLoadVisual(load, frame, diag, arrowLen, surfaceGap),
          );
          break;
        }
        case 'gravity': {
          this.loadsGroup.add(this.buildGravityLoadVisual(load, bbox, arrowLen));
          break;
        }
        case 'thermal': {
          const thermalVisual = this.buildThermalLoadVisual(load, bbox, diag, arrowLen);
          if (thermalVisual) {
            this.loadsGroup.add(thermalVisual);
          }
          break;
        }
      }
    }
    this.loadsGroup.visible = this.loadsGroup.children.length > 0;
  }

  /**
   * Disposes all GPU geometries and materials owned by this controller.
   */
  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    disposeObject3D(this.root);
    this.feaMeshGroup.clear();
    this.fixturesGroup.clear();
    this.loadsGroup.clear();
    this.root.clear();
    this.root.visible = false;
  }

  /**
   * Emerald green (`#10b981`) 3×3 (or 2×2 on small faces) 3D anchor pyramid array with apex
   * touching the clamped face and base pointing outward, plus a faint translucent green pad.
   */
  private buildFixtureFaceVisual(
    face: FaceFrame,
    diag: number,
    surfaceGap: number,
  ): THREE.Group {
    const group = new THREE.Group();
    group.name = `FemFixture_${face.face}`;

    // Faint translucent green clamped face pad + perimeter border
    const pad = createFacePad(
      face,
      COLORS.fixture,
      COLORS.fixtureHighlight,
      0.14,
      0.72,
      surfaceGap * 0.75,
    );
    group.add(pad);

    const uFracs = getGridFractions(face.uSpan, diag, false);
    const vFracs = getGridFractions(face.vSpan, diag, false);

    const uSpacing = uFracs.length > 1 ? (uFracs[1] - uFracs[0]) * face.uSpan : face.uSpan;
    const vSpacing = vFracs.length > 1 ? (vFracs[1] - vFracs[0]) * face.vSpan : face.vSpan;
    const minSpacing = Math.max(Math.min(uSpacing, vSpacing), 1.5);

    const pinHeight = THREE.MathUtils.clamp(diag * 0.072, 2.2, 11.5);
    const pinRadius = Math.min(pinHeight * 0.54, Math.max(0.55, minSpacing * 0.34));

    const basis = new THREE.Matrix4().makeBasis(face.uAxis, face.vAxis, face.normal);
    const faceQuat = new THREE.Quaternion().setFromRotationMatrix(basis);

    for (const uf of uFracs) {
      for (const vf of vFracs) {
        const anchor = face.center
          .clone()
          .addScaledVector(face.uAxis, uf * face.uSpan)
          .addScaledVector(face.vAxis, vf * face.vSpan)
          .addScaledVector(face.normal, surfaceGap);

        const pinGroup = new THREE.Group();
        pinGroup.position.copy(anchor);
        pinGroup.quaternion.copy(faceQuat);

        // 4-sided pyramid: rotate 45° so square base aligns with U/V, then tilt apex onto local -Z (touching face)
        const pyramidGeo = new THREE.ConeGeometry(pinRadius, pinHeight, 4, 1, false);
        pyramidGeo.rotateY(Math.PI / 4);
        pyramidGeo.rotateX(-Math.PI / 2);
        pyramidGeo.translate(0, 0, pinHeight * 0.5);

        const pyramidMat = createSolidEmissiveMaterial(
          COLORS.fixture,
          COLORS.fixtureEmissive,
          0.46,
          0.92,
        );
        const pyramidMesh = new THREE.Mesh(pyramidGeo, pyramidMat);
        pyramidMesh.renderOrder = 8;
        pinGroup.add(pyramidMesh);

        // Crisp mint-emerald edge highlight so each pyramid reads sharply against dark studio slate
        const edgeGeo = new THREE.EdgesGeometry(pyramidGeo);
        const edgeMat = new THREE.LineBasicMaterial({
          color: COLORS.fixtureHighlight,
          transparent: true,
          opacity: 0.85,
          depthTest: true,
          depthWrite: false,
        });
        const edgeLines = new THREE.LineSegments(edgeGeo, edgeMat);
        edgeLines.renderOrder = 9;
        pinGroup.add(edgeLines);

        group.add(pinGroup);
      }
    }

    return group;
  }

  /**
   * 1. Force Load (`#f43f5e`): Bold central 3D arrow + 4 corner arrows positioned on `load.face`,
   * pointing strictly along the resolved load direction.
   */
  private buildForceLoadVisual(
    load: FemForceLoad,
    face: FaceFrame,
    diag: number,
    arrowLen: number,
    surfaceGap: number,
    stackIndex: number,
  ): THREE.Group {
    const group = new THREE.Group();
    group.name = `FemLoadForce_${load.id}`;

    const dir = resolveFaceLoadDirection(load.direction, face);
    if (load.magnitudeN < 0) {
      dir.negate();
    }

    // Slight outward stagger when multiple force loads share the same face
    const extraGap = surfaceGap + stackIndex * Math.max(0.6, arrowLen * 0.06);

    // Bold central vector arrow
    const centerArrow = createFaceAnchoredArrow(
      face.center,
      face.normal,
      dir,
      {
        color: COLORS.force,
        emissive: COLORS.forceEmissive,
        length: arrowLen,
        shaftRadius: arrowLen * 0.056,
        headRadius: arrowLen * 0.138,
        headLength: arrowLen * 0.31,
        opacity: 0.96,
      },
      extraGap,
    );
    group.add(centerArrow);

    // Subtle glowing crimson anchor halo ring on the face beneath the central arrow
    const ringR = THREE.MathUtils.clamp(
      Math.min(face.uSpan, face.vSpan) * 0.12,
      arrowLen * 0.09,
      arrowLen * 0.24,
    );
    const ringGeo = new THREE.RingGeometry(ringR * 0.68, ringR, 28);
    const ringMat = new THREE.MeshBasicMaterial({
      color: COLORS.forceHighlight,
      transparent: true,
      opacity: 0.65,
      side: THREE.DoubleSide,
      depthTest: true,
      depthWrite: false,
    });
    const ringMesh = new THREE.Mesh(ringGeo, ringMat);
    const basis = new THREE.Matrix4().makeBasis(face.uAxis, face.vAxis, face.normal);
    ringMesh.quaternion.setFromRotationMatrix(basis);
    ringMesh.position.copy(face.center).addScaledVector(face.normal, surfaceGap * 0.9);
    ringMesh.renderOrder = 6;
    group.add(ringMesh);

    // 4 corner arrows (gracefully collapses to 2 flanking arrows on ultra-thin edges)
    const thinThreshold = Math.max(3, diag * 0.065);
    const uOffsets = face.uSpan < thinThreshold ? [0] : [-0.28, 0.28];
    const vOffsets = face.vSpan < thinThreshold ? [0] : [-0.28, 0.28];
    const cornerLen = arrowLen * 0.76;

    for (const uf of uOffsets) {
      for (const vf of vOffsets) {
        if (uf === 0 && vf === 0) continue;
        const cornerAnchor = face.center
          .clone()
          .addScaledVector(face.uAxis, uf * face.uSpan)
          .addScaledVector(face.vAxis, vf * face.vSpan);

        const cornerArrow = createFaceAnchoredArrow(
          cornerAnchor,
          face.normal,
          dir,
          {
            color: COLORS.force,
            emissive: COLORS.forceEmissive,
            length: cornerLen,
            shaftRadius: cornerLen * 0.048,
            headRadius: cornerLen * 0.125,
            headLength: cornerLen * 0.3,
            opacity: 0.9,
          },
          extraGap,
        );
        group.add(cornerArrow);
      }
    }

    return group;
  }

  /**
   * 2. Pressure Load (`#f59e0b`): Uniform 3×3 grid of normal-inward arrows distributed evenly
   * across `load.face` + a faint translucent amber face tint!
   */
  private buildPressureLoadVisual(
    load: FemPressureLoad,
    face: FaceFrame,
    diag: number,
    arrowLen: number,
    surfaceGap: number,
  ): THREE.Group {
    const group = new THREE.Group();
    group.name = `FemLoadPressure_${load.id}`;

    // Faint translucent amber surface pad + crisp perimeter
    const pad = createFacePad(
      face,
      COLORS.pressure,
      COLORS.pressureHighlight,
      0.16,
      0.72,
      surfaceGap * 0.8,
    );
    group.add(pad);

    // Inward normal pressure (reverses outward for negative vacuum/suction pressure)
    const dir = face.normal.clone().multiplyScalar(load.pressureMPa < 0 ? 1 : -1);

    const uFracs = getGridFractions(face.uSpan, diag, true);
    const vFracs = getGridFractions(face.vSpan, diag, true);
    const pLen = arrowLen * 0.72;

    for (const uf of uFracs) {
      for (const vf of vFracs) {
        const anchor = face.center
          .clone()
          .addScaledVector(face.uAxis, uf * face.uSpan)
          .addScaledVector(face.vAxis, vf * face.vSpan);

        const arrow = createFaceAnchoredArrow(
          anchor,
          face.normal,
          dir,
          {
            color: COLORS.pressure,
            emissive: COLORS.pressureEmissive,
            length: pLen,
            shaftRadius: pLen * 0.044,
            headRadius: pLen * 0.118,
            headLength: pLen * 0.3,
            opacity: 0.94,
          },
          surfaceGap,
        );
        group.add(arrow);
      }
    }

    return group;
  }

  /**
   * 3. Torque Load (`#a855f7`): Glowing double-headed 3D curved torsion arc (two 130° torus arc
   * segments + cone arrowheads) orbiting `load.face` around `load.axis` (`X`/`Y`/`Z`),
   * flipping arrow direction when `torqueNm < 0`.
   */
  private buildTorqueLoadVisual(
    load: FemTorqueLoad,
    face: FaceFrame,
    arrowLen: number,
  ): THREE.Group {
    const group = new THREE.Group();
    group.name = `FemLoadTorque_${load.id}`;

    // Right-handed orthonormal basis (e1, e2, axisVec) where e1 × e2 = axisVec
    let e1: THREE.Vector3;
    let e2: THREE.Vector3;
    let axisVec: THREE.Vector3;
    if (load.axis === 'X') {
      e1 = new THREE.Vector3(0, 1, 0);
      e2 = new THREE.Vector3(0, 0, 1);
      axisVec = new THREE.Vector3(1, 0, 0);
    } else if (load.axis === 'Y') {
      e1 = new THREE.Vector3(0, 0, 1);
      e2 = new THREE.Vector3(1, 0, 0);
      axisVec = new THREE.Vector3(0, 1, 0);
    } else {
      e1 = new THREE.Vector3(1, 0, 0);
      e2 = new THREE.Vector3(0, 1, 0);
      axisVec = new THREE.Vector3(0, 0, 1);
    }

    const faceRefDim = Math.min(face.uSpan, face.vSpan);
    const ringRadius = THREE.MathUtils.clamp(
      faceRefDim * 0.42,
      arrowLen * 0.42,
      arrowLen * 1.12,
    );
    const tubeRadius = THREE.MathUtils.clamp(ringRadius * 0.075, 0.25, 1.45);
    const coneRadius = tubeRadius * 2.55;
    const coneLength = Math.min(ringRadius * 0.42, coneRadius * 2.45);
    const arcRad = THREE.MathUtils.degToRad(130);
    const sign = load.torqueNm < 0 ? -1 : 1;

    // Position the ring cleanly outside `load.face` without intersecting the solid
    const axisNormalDot = Math.abs(axisVec.dot(face.normal));
    const liftDist =
      axisNormalDot > 0.5
        ? Math.max(arrowLen * 0.3, tubeRadius * 3.2)
        : ringRadius * 1.18;

    const ringGroup = new THREE.Group();
    ringGroup.position.copy(face.center).addScaledVector(face.normal, liftDist);
    const basis = new THREE.Matrix4().makeBasis(e1, e2, axisVec);
    ringGroup.quaternion.setFromRotationMatrix(basis);

    const arcStarts = [0, Math.PI];

    for (const startAngle of arcStarts) {
      // Primary glowing purple torus arc segment (130°)
      const arcGeo = new THREE.TorusGeometry(ringRadius, tubeRadius, 12, 36, arcRad);
      const arcMat = createSolidEmissiveMaterial(
        COLORS.torque,
        COLORS.torqueEmissive,
        0.58,
        0.96,
      );
      const arcMesh = new THREE.Mesh(arcGeo, arcMat);
      arcMesh.rotation.z = startAngle;
      arcMesh.renderOrder = 8;
      ringGroup.add(arcMesh);

      // Soft outer additive glow halo around the curved torsion tube
      const haloGeo = new THREE.TorusGeometry(ringRadius, tubeRadius * 1.9, 10, 32, arcRad);
      const haloMat = new THREE.MeshBasicMaterial({
        color: COLORS.torqueHighlight,
        transparent: true,
        opacity: 0.22,
        blending: THREE.AdditiveBlending,
        depthTest: true,
        depthWrite: false,
      });
      const haloMesh = new THREE.Mesh(haloGeo, haloMat);
      haloMesh.rotation.z = startAngle;
      haloMesh.renderOrder = 7;
      ringGroup.add(haloMesh);

      // Cone arrowhead at the leading end of the arc (flips when torqueNm < 0)
      const tipAngle = sign >= 0 ? startAngle + arcRad : startAngle;
      const tipPos = new THREE.Vector3(
        Math.cos(tipAngle) * ringRadius,
        Math.sin(tipAngle) * ringRadius,
        0,
      );
      // Tangent along positive right-hand rotation is (-sin θ, cos θ, 0)
      const tangent = new THREE.Vector3(
        -Math.sin(tipAngle) * sign,
        Math.cos(tipAngle) * sign,
        0,
      ).normalize();

      const coneGeo = new THREE.ConeGeometry(coneRadius, coneLength, 18, 1, false);
      const coneMat = createSolidEmissiveMaterial(
        COLORS.torque,
        COLORS.torqueEmissive,
        0.62,
        0.98,
      );
      const coneMesh = new THREE.Mesh(coneGeo, coneMat);
      coneMesh.position.copy(tipPos).addScaledVector(tangent, coneLength * 0.36);
      coneMesh.quaternion.copy(quaternionFromUpY(tangent));
      coneMesh.renderOrder = 9;
      ringGroup.add(coneMesh);
    }

    // Subtle glowing purple axis pin through the ring center showing the torsion axis
    const axisHalfLen = ringRadius * 0.42;
    const axisPts = new Float32Array([0, 0, -axisHalfLen, 0, 0, axisHalfLen]);
    const axisGeo = new THREE.BufferGeometry();
    axisGeo.setAttribute('position', new THREE.BufferAttribute(axisPts, 3));
    const axisMat = new THREE.LineBasicMaterial({
      color: COLORS.torqueHighlight,
      transparent: true,
      opacity: 0.72,
      depthTest: true,
      depthWrite: false,
    });
    const axisLine = new THREE.Line(axisGeo, axisMat);
    axisLine.renderOrder = 7;
    ringGroup.add(axisLine);

    group.add(ringGroup);
    return group;
  }

  /**
   * 4. Bearing Load (`#06b6d4`): Curved half-arc fan of 5 radial arrows scaled sinusoidally
   * (longest in center, shorter at edges) pointing along `load.direction`.
   */
  private buildBearingLoadVisual(
    load: FemBearingLoad,
    face: FaceFrame,
    diag: number,
    arrowLen: number,
    surfaceGap: number,
  ): THREE.Group {
    const group = new THREE.Group();
    group.name = `FemLoadBearing_${load.id}`;

    const dir = resolveWorldDirection(load.direction);
    if (load.magnitudeN < 0) {
      dir.negate();
    }

    // Pick a transverse unit axis `tAxis` orthogonal to `dir`, aligned with the face's widest non-collinear axis
    const uDot = Math.abs(face.uAxis.dot(dir));
    const vDot = Math.abs(face.vAxis.dot(dir));
    const candidate =
      uDot < vDot - 0.05
        ? face.uAxis.clone()
        : vDot < uDot - 0.05
          ? face.vAxis.clone()
          : face.uSpan >= face.vSpan
            ? face.uAxis.clone()
            : face.vAxis.clone();

    const tAxis = candidate.addScaledVector(dir, -candidate.dot(dir));
    if (tAxis.lengthSq() < 1e-6) {
      tAxis.set(1, 0, 0);
      if (Math.abs(tAxis.dot(dir)) > 0.9) tAxis.set(0, 1, 0);
      tAxis.addScaledVector(dir, -tAxis.dot(dir));
    }
    tAxis.normalize();

    const tSpan =
      Math.abs(tAxis.dot(face.uAxis)) >= Math.abs(tAxis.dot(face.vAxis))
        ? face.uSpan
        : face.vSpan;

    const arcRadius = THREE.MathUtils.clamp(
      tSpan * 0.36,
      arrowLen * 0.36,
      arrowLen * 0.95,
    );

    const dot = dir.dot(face.normal);
    const fanAnglesDeg = [-64, -32, 0, 32, 64];
    const ribRadius = THREE.MathUtils.clamp(arrowLen * 0.026, 0.18, 0.9);

    // Anchor frame kept cleanly outside the face in all orientations (accounting for arc rib thickness)
    const arcCenter = face.center.clone();
    if (dot < -0.15) {
      // Pushing into face: center tip & curved rib sit cleanly above face; half-arc bends outward along -dir
      arcCenter.addScaledVector(face.normal, surfaceGap + ribRadius);
    } else if (dot > 0.15) {
      // Pulling out of face: shift outward so curved arc & rib sit completely outside face
      arcCenter.addScaledVector(face.normal, surfaceGap + ribRadius + arcRadius * 0.58);
    } else {
      // Tangential to face: lift fan cleanly outside the face
      const lift = Math.max(surfaceGap + ribRadius * 2, arrowLen * 0.18, diag * 0.02);
      arcCenter.addScaledVector(face.normal, lift);
    }

    const arcCurvePts: THREE.Vector3[] = [];

    for (const deg of fanAnglesDeg) {
      const alpha = THREE.MathUtils.degToRad(deg);
      const cosA = Math.cos(alpha);
      const sinA = Math.sin(alpha);

      // Sinusoidal magnitude profile: 1.0 in center, tapering smoothly toward outer edges
      const weight = 0.25 + 0.75 * Math.max(0, cosA);
      const len = arrowLen * weight;

      // Gentle radial fan convergence centered around load.direction
      const fanBeta = alpha * 0.42;
      const radialDir = dir
        .clone()
        .multiplyScalar(Math.cos(fanBeta))
        .addScaledVector(tAxis, -Math.sin(fanBeta))
        .normalize();

      // Half-arc contact point curving smoothly behind the apex along -dir
      const contactPt = arcCenter
        .clone()
        .addScaledVector(tAxis, arcRadius * sinA)
        .addScaledVector(dir, arcRadius * (cosA - 1));
      arcCurvePts.push(contactPt);

      const tailPos =
        dot > 0.15
          ? contactPt.clone()
          : contactPt.clone().addScaledVector(radialDir, -len);

      const arrow = createArrowFromTail(tailPos, radialDir, {
        color: COLORS.bearing,
        emissive: COLORS.bearingEmissive,
        length: len,
        shaftRadius: arrowLen * (0.03 + 0.018 * weight),
        headRadius: arrowLen * (0.078 + 0.044 * weight),
        headLength: Math.min(len * 0.42, arrowLen * 0.28),
        opacity: 0.95,
      });
      group.add(arrow);
    }

    // Crisp glowing sky-cyan half-arc ribbon tying the 5 sinusoidal arrows together
    if (arcCurvePts.length >= 2) {
      const curve = new THREE.CatmullRomCurve3(arcCurvePts);
      const ribGeo = new THREE.TubeGeometry(curve, 28, ribRadius, 8, false);
      const ribMat = createSolidEmissiveMaterial(
        COLORS.bearingHighlight,
        COLORS.bearing,
        0.65,
        0.9,
      );
      const ribMesh = new THREE.Mesh(ribGeo, ribMat);
      ribMesh.renderOrder = 8;
      group.add(ribMesh);
    }

    return group;
  }

  /**
   * 5. Gravity Load (`#eab308`): Bold thick downward gravity vector offset neatly beside
   * the assembly's top-right corner pointing along `load.direction` (e.g. `-Z`).
   */
  private buildGravityLoadVisual(
    load: FemGravityLoad,
    bbox: THREE.Box3,
    arrowLen: number,
  ): THREE.Group {
    const group = new THREE.Group();
    group.name = `FemLoadGravity_${load.id}`;

    const center = bbox.getCenter(new THREE.Vector3());
    const size = bbox.getSize(new THREE.Vector3());

    const dir = resolveWorldDirection(load.direction);
    if (load.gMultiplier < 0) {
      dir.negate();
    }

    const gravLen = arrowLen * 1.18;
    const offsetX = Math.max(arrowLen * 0.68, size.x * 0.15 + 4);
    const extraXForNegX = dir.x < -0.5 ? gravLen * 0.9 : 0;

    // Anchor beside assembly top-right corner (+X, mid-Y, +Z)
    const tailPos = new THREE.Vector3(
      bbox.max.x + offsetX + extraXForNegX,
      center.y,
      bbox.max.z + (dir.z < -0.5 ? gravLen * 0.18 : 0),
    );

    const arrow = createArrowFromTail(tailPos, dir, {
      color: COLORS.gravity,
      emissive: COLORS.gravityEmissive,
      length: gravLen,
      shaftRadius: gravLen * 0.072,
      headRadius: gravLen * 0.175,
      headLength: gravLen * 0.34,
      opacity: 0.98,
    });
    group.add(arrow);

    // Classic golden CG / Gravity origin emblem (sphere + equatorial halo ring at tail)
    const sphereR = gravLen * 0.125;
    const sphereGeo = new THREE.SphereGeometry(sphereR, 18, 14);
    const sphereMat = createSolidEmissiveMaterial(
      COLORS.gravityHighlight,
      COLORS.gravityEmissive,
      0.62,
      0.98,
    );
    const sphereMesh = new THREE.Mesh(sphereGeo, sphereMat);
    sphereMesh.position.copy(tailPos);
    sphereMesh.renderOrder = 9;
    group.add(sphereMesh);

    const ringGeo = new THREE.TorusGeometry(sphereR * 1.55, sphereR * 0.22, 10, 28);
    const ringMat = new THREE.MeshBasicMaterial({
      color: COLORS.gravityHighlight,
      transparent: true,
      opacity: 0.72,
      depthTest: true,
      depthWrite: false,
    });
    const ringMesh = new THREE.Mesh(ringGeo, ringMat);
    ringMesh.position.copy(tailPos);
    ringMesh.quaternion.copy(quaternionFromUpY(dir));
    ringMesh.rotateX(Math.PI / 2);
    ringMesh.renderOrder = 8;
    group.add(ringMesh);

    return group;
  }

  /**
   * 6. Thermal Load (`#fb7185` if ΔT > 0, `#38bdf8` if ΔT < 0): Crisp translucent thermal
   * wireframe aura enveloping the model + 8 corner expansion/contraction chevron arrows.
   */
  private buildThermalLoadVisual(
    load: FemThermalLoad,
    bbox: THREE.Box3,
    diag: number,
    arrowLen: number,
  ): THREE.Group | null {
    if (!Number.isFinite(load.deltaTempC) || Math.abs(load.deltaTempC) < 1e-6) {
      return null;
    }

    const isHeating = load.deltaTempC > 0;
    const primaryColor = isHeating ? COLORS.thermalHot : COLORS.thermalCold;
    const emissiveColor = isHeating
      ? COLORS.thermalHotEmissive
      : COLORS.thermalColdEmissive;

    const group = new THREE.Group();
    group.name = `FemLoadThermal_${load.id}`;

    const center = bbox.getCenter(new THREE.Vector3());
    const size = bbox.getSize(new THREE.Vector3());
    const pad = THREE.MathUtils.clamp(diag * 0.045, 1.2, 6.0);

    const auraW = Math.max(size.x, 1) + pad * 2;
    const auraD = Math.max(size.y, 1) + pad * 2;
    const auraH = Math.max(size.z, 1) + pad * 2;

    // Translucent thermal wireframe bounding aura
    const boxGeo = new THREE.BoxGeometry(auraW, auraD, auraH);
    const wireGeo = new THREE.EdgesGeometry(boxGeo);
    const wireMat = new THREE.LineBasicMaterial({
      color: primaryColor,
      transparent: true,
      opacity: 0.68,
      depthTest: true,
      depthWrite: false,
    });
    const wireLines = new THREE.LineSegments(wireGeo, wireMat);
    wireLines.position.copy(center);
    wireLines.renderOrder = 7;
    group.add(wireLines);

    // Subtle volumetric thermal glow tint shell
    const auraMat = new THREE.MeshBasicMaterial({
      color: primaryColor,
      transparent: true,
      opacity: 0.055,
      side: THREE.BackSide,
      depthTest: true,
      depthWrite: false,
    });
    const auraMesh = new THREE.Mesh(boxGeo, auraMat);
    auraMesh.position.copy(center);
    auraMesh.renderOrder = 4;
    group.add(auraMesh);

    // 8 corner expansion (outward) or contraction (inward) double-chevron arrows
    const chevronLen = arrowLen * 0.44;
    const hx = auraW * 0.5;
    const hy = auraD * 0.5;
    const hz = auraH * 0.5;

    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        for (const sz of [-1, 1]) {
          const cornerPos = new THREE.Vector3(
            center.x + sx * hx,
            center.y + sy * hy,
            center.z + sz * hz,
          );
          const radialOut = cornerPos.clone().sub(center).normalize();
          const arrowDir = isHeating ? radialOut.clone() : radialOut.clone().negate();

          // Keep chevron arrows completely outside the aura box in both heating & cooling modes
          const tailPos = isHeating
            ? cornerPos.clone()
            : cornerPos.clone().addScaledVector(radialOut, chevronLen);

          const chevron = createArrowFromTail(tailPos, arrowDir, {
            color: primaryColor,
            emissive: emissiveColor,
            length: chevronLen,
            shaftRadius: chevronLen * 0.068,
            headRadius: chevronLen * 0.2,
            headLength: chevronLen * 0.42,
            opacity: 0.94,
            doubleChevron: true,
          });
          group.add(chevron);
        }
      }
    }

    return group;
  }
}
