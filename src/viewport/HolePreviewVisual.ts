import * as THREE from 'three';
import type { TessellatedPart } from '../kernel/types';
import {
  computeThroughExitDepth,
  projectPointOntoRefEdge,
  type HolePreviewState,
  type Vec3,
} from './holePlacement';

const COLOR_BORE_FILL = 0xf43f5e;
const COLOR_WIREFRAME = 0xfda4af;
const COLOR_ARROW = 0xfb7185;
const COLOR_SURFACE_WHITE = 0xffffff;
const COLOR_SURFACE_ACCENT = 0xfb7185;
const COLOR_HANDLE_DOT = 0xfef08a;
const COLOR_HANDLE_BORDER = 0x0f172a;
const COLOR_SNAP_CYAN = 0x22d3ee;
const COLOR_REF_EDGE_BLUE = 0x38bdf8;

const RENDER_ORDER_XRAY_BODY = 40;
const RENDER_ORDER_XRAY_WIRE = 41;
const RENDER_ORDER_XRAY_ARROW = 42;
const RENDER_ORDER_SURFACE_ACCENT = 44;
const RENDER_ORDER_SURFACE_PRIMARY = 45;
const RENDER_ORDER_HANDLE_DOT = 46;

const SURFACE_LIFT_MM = 0.06;
const THROUGH_EXIT_STUB_MM = 1.5;
const RADIAL_SEGMENTS = 48;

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

/**
 * Builds an axial frustum/cylinder centered on the local Z axis spanning from
 * `zNear` (radius `rNear`) down to `zFar` (radius `rFar`, where `zNear > zFar`).
 */
function createAxialFrustumGeometry(
  rNear: number,
  rFar: number,
  zNear: number,
  zFar: number,
  radialSegments = RADIAL_SEGMENTS,
  openEnded = true
): THREE.BufferGeometry {
  const height = Math.max(1e-4, Math.abs(zNear - zFar));
  const geo = new THREE.CylinderGeometry(
    Math.max(0, rNear),
    Math.max(0, rFar),
    height,
    radialSegments,
    1,
    openEnded
  );
  // CylinderGeometry spans y in [-h/2, +h/2]. Rotating +90deg around X maps +Y -> +Z and -Y -> -Z.
  geo.rotateX(Math.PI * 0.5);
  geo.translate(0, 0, (zNear + zFar) * 0.5);
  return geo;
}

function createCircleLineLoop(
  radius: number,
  z: number,
  color: number,
  opacity: number,
  renderOrder: number,
  segments = RADIAL_SEGMENTS,
  arcRadians = Math.PI * 2
): THREE.Line {
  const isFullCircle = arcRadians >= Math.PI * 2 - 1e-4;
  const count = isFullCircle ? segments : Math.max(8, Math.round((segments * arcRadians) / (Math.PI * 2)));
  const positions = new Float32Array((count + 1) * 3);
  for (let i = 0; i <= count; i++) {
    const theta = (i / count) * arcRadians;
    positions[i * 3] = Math.cos(theta) * radius;
    positions[i * 3 + 1] = Math.sin(theta) * radius;
    positions[i * 3 + 2] = z;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.computeBoundingSphere();

  const mat = new THREE.LineBasicMaterial({
    color,
    transparent: true,
    opacity,
    depthTest: false,
    depthWrite: false,
  });

  const line = new THREE.Line(geo, mat);
  line.renderOrder = renderOrder;
  line.frustumCulled = false;
  return line;
}

function createLineSegments(
  flatPositions: number[],
  color: number,
  opacity: number,
  renderOrder: number
): THREE.LineSegments {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(flatPositions, 3));
  geo.computeBoundingSphere();

  const mat = new THREE.LineBasicMaterial({
    color,
    transparent: true,
    opacity,
    depthTest: false,
    depthWrite: false,
  });

  const segs = new THREE.LineSegments(geo, mat);
  segs.renderOrder = renderOrder;
  segs.frustumCulled = false;
  return segs;
}

function createXrayMesh(
  geo: THREE.BufferGeometry,
  color: number,
  opacity: number,
  renderOrder: number,
  side: THREE.Side = THREE.DoubleSide
): THREE.Mesh {
  const mat = new THREE.MeshBasicMaterial({
    color,
    transparent: true,
    opacity,
    side,
    depthTest: false,
    depthWrite: false,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.renderOrder = renderOrder;
  mesh.frustumCulled = false;
  return mesh;
}

function disposeGroupChildren(group: THREE.Group): void {
  group.traverse((obj) => {
    if (obj === group) return;
    const renderable = obj as THREE.Mesh | THREE.Line | THREE.LineSegments;
    if (renderable.geometry) {
      renderable.geometry.dispose();
    }
    const mat = renderable.material;
    if (Array.isArray(mat)) {
      for (const m of mat) m.dispose();
    } else if (mat) {
      mat.dispose();
    }
  });
  group.clear();
}

/**
 * Dual-pass X-ray 3D hole ghost visual for interactive face-relative hole placement.
 *
 * - Pass 1 (renderOrder 40..42, depthTest: false): translucent rose-crimson stepped bore body
 *   (`simple`, `tapped`, `counterbore`, `countersink`, blind flat/drill-tip or through exit stub),
 *   bright wireframe rings + 4 stepped meridian lines, and bold inward depth arrow.
 * - Pass 2 (renderOrder 44..46, lifted +0.06mm along +normal, depthTest: false): crisp entry
 *   circles, precision crosshair, draggable grab handle (`dragHandleMesh`), concentric/center/midpoint
 *   snap indicators, and sky-blue reference-edge perpendicular dimension lines.
 */
export class HolePreviewVisual {
  public readonly root: THREE.Group;
  public readonly dragHandleMesh: THREE.Mesh;

  private readonly holeFrameGroup: THREE.Group;
  private readonly worldOverlayGroup: THREE.Group;
  private readonly dragHandleBorderMesh: THREE.Mesh;
  private disposed = false;

  constructor() {
    this.root = new THREE.Group();
    this.root.name = 'FormaHolePreviewRoot';
    this.root.visible = false;

    this.holeFrameGroup = new THREE.Group();
    this.holeFrameGroup.name = 'FormaHolePreviewFrame';
    this.root.add(this.holeFrameGroup);

    this.worldOverlayGroup = new THREE.Group();
    this.worldOverlayGroup.name = 'FormaHolePreviewWorldOverlay';
    this.root.add(this.worldOverlayGroup);

    // Persistent dark border backdrop behind central grab dot
    const borderGeo = new THREE.SphereGeometry(1, 20, 14);
    const borderMat = new THREE.MeshBasicMaterial({
      color: COLOR_HANDLE_BORDER,
      transparent: true,
      opacity: 0.95,
      depthTest: false,
      depthWrite: false,
    });
    this.dragHandleBorderMesh = new THREE.Mesh(borderGeo, borderMat);
    this.dragHandleBorderMesh.name = 'FormaHoleDragHandleBorder';
    this.dragHandleBorderMesh.renderOrder = RENDER_ORDER_SURFACE_PRIMARY;
    this.dragHandleBorderMesh.visible = false;
    this.root.add(this.dragHandleBorderMesh);

    // Persistent draggable central grab handle dot (raycast target)
    const handleGeo = new THREE.SphereGeometry(1, 20, 14);
    const handleMat = new THREE.MeshBasicMaterial({
      color: COLOR_HANDLE_DOT,
      transparent: true,
      opacity: 1.0,
      depthTest: false,
      depthWrite: false,
    });
    this.dragHandleMesh = new THREE.Mesh(handleGeo, handleMat);
    this.dragHandleMesh.name = 'FormaHoleDragHandle';
    this.dragHandleMesh.userData.holeHandle = true;
    this.dragHandleMesh.renderOrder = RENDER_ORDER_HANDLE_DOT;
    this.dragHandleMesh.visible = false;
    this.root.add(this.dragHandleMesh);
  }

  public update(
    spec: HolePreviewState | null,
    part: TessellatedPart | null,
    camera: THREE.Camera | null
  ): void {
    if (this.disposed) return;

    disposeGroupChildren(this.holeFrameGroup);
    disposeGroupChildren(this.worldOverlayGroup);

    if (!spec || !spec.active) {
      this.root.visible = false;
      this.dragHandleMesh.visible = false;
      this.dragHandleBorderMesh.visible = false;
      return;
    }

    this.root.visible = true;

    // 1. Build orthonormal hole local frame: +X = uAxis, +Y = vAxis, +Z = outward normal
    const rawN = new THREE.Vector3(...spec.normal);
    const nVec = rawN.lengthSq() > 1e-12 ? rawN.normalize() : new THREE.Vector3(0, 0, 1);
    const rawU = new THREE.Vector3(...spec.uAxis);
    let uVec = rawU.clone().addScaledVector(nVec, -rawU.dot(nVec));
    if (uVec.lengthSq() < 1e-10) {
      uVec = Math.abs(nVec.z) > 0.99 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 0, 1).cross(nVec);
    }
    uVec.normalize();
    const vVec = new THREE.Vector3().crossVectors(nVec, uVec).normalize();

    const basisMatrix = new THREE.Matrix4().makeBasis(uVec, vVec, nVec);
    const entryVec = new THREE.Vector3(...spec.entryPoint);

    this.holeFrameGroup.position.copy(entryVec);
    this.holeFrameGroup.quaternion.setFromRotationMatrix(basisMatrix);

    // 2. Resolve hole dimensions & effective depth
    const r = Math.max(0.1, spec.diameterMm * 0.5);
    const effDepth = spec.through
      ? part
        ? computeThroughExitDepth(spec.entryPoint, [nVec.x, nVec.y, nVec.z], part)
        : Math.max(1, spec.depthMm || 20)
      : Math.max(0.5, spec.depthMm || 10);

    const hasCounterbore =
      spec.style === 'counterbore' &&
      spec.counterboreD !== undefined &&
      spec.counterboreD > spec.diameterMm &&
      spec.counterboreDepth !== undefined &&
      spec.counterboreDepth > 0;

    const hasCountersink =
      spec.style === 'countersink' &&
      spec.countersinkD !== undefined &&
      spec.countersinkD > spec.diameterMm;

    const hasDrillTip =
      !spec.through &&
      spec.tipAngleDeg !== undefined &&
      Number.isFinite(spec.tipAngleDeg) &&
      spec.tipAngleDeg > 10 &&
      spec.tipAngleDeg < 179.5;

    const tipHeight = hasDrillTip
      ? r / Math.tan(THREE.MathUtils.degToRad((spec.tipAngleDeg as number) * 0.5))
      : 0;

    // Stepped radial profile vertices `[radius, z]` from entry (z=0) down to bottom/exit (z=-effDepth)
    const profilePoints: Array<[number, number]> = [];
    let rOuter = r;

    // =========================================================================
    // PASS 1: Interior X-Ray Cutout (renderOrder 40..42, depthTest: false)
    // =========================================================================
    if (hasCounterbore) {
      const rCb = (spec.counterboreD as number) * 0.5;
      const cbDepth = Math.min(spec.counterboreDepth as number, effDepth);
      rOuter = rCb;

      // Upper counterbore cylinder (0 to -cbDepth)
      this.holeFrameGroup.add(
        createXrayMesh(
          createAxialFrustumGeometry(rCb, rCb, 0, -cbDepth),
          COLOR_BORE_FILL,
          0.26,
          RENDER_ORDER_XRAY_BODY
        )
      );

      // Annular shoulder ring at z = -cbDepth
      const shoulderGeo = new THREE.RingGeometry(r, rCb, RADIAL_SEGMENTS);
      shoulderGeo.translate(0, 0, -cbDepth);
      this.holeFrameGroup.add(
        createXrayMesh(shoulderGeo, COLOR_BORE_FILL, 0.3, RENDER_ORDER_XRAY_BODY)
      );

      // Lower through/blind bore cylinder (-cbDepth to -effDepth)
      if (effDepth > cbDepth + 1e-3) {
        this.holeFrameGroup.add(
          createXrayMesh(
            createAxialFrustumGeometry(r, r, -cbDepth, -effDepth),
            COLOR_BORE_FILL,
            0.26,
            RENDER_ORDER_XRAY_BODY
          )
        );
      }

      // Wireframe rings
      this.holeFrameGroup.add(
        createCircleLineLoop(rCb, 0, COLOR_WIREFRAME, 0.78, RENDER_ORDER_XRAY_WIRE),
        createCircleLineLoop(rCb, -cbDepth, COLOR_WIREFRAME, 0.78, RENDER_ORDER_XRAY_WIRE),
        createCircleLineLoop(r, -cbDepth, COLOR_WIREFRAME, 0.78, RENDER_ORDER_XRAY_WIRE)
      );
      if (effDepth > cbDepth + 1e-3) {
        this.holeFrameGroup.add(
          createCircleLineLoop(r, -effDepth, COLOR_WIREFRAME, 0.78, RENDER_ORDER_XRAY_WIRE)
        );
      }

      profilePoints.push([rCb, 0], [rCb, -cbDepth], [r, -cbDepth]);
      if (effDepth > cbDepth + 1e-3) {
        profilePoints.push([r, -effDepth]);
      }
    } else if (hasCountersink) {
      const rCs = (spec.countersinkD as number) * 0.5;
      const angleDeg = Math.min(170, Math.max(10, spec.countersinkAngle ?? 90));
      const tanHalf = Math.tan(THREE.MathUtils.degToRad(angleDeg * 0.5));
      const rawCsDepth = (rCs - r) / Math.max(tanHalf, 1e-4);
      const csDepth = Math.min(rawCsDepth, effDepth);
      const rAtCsBottom = rawCsDepth > effDepth ? Math.max(r, rCs - effDepth * tanHalf) : r;
      rOuter = rCs;

      // Conical countersink frustum (rCs -> rAtCsBottom over csDepth)
      this.holeFrameGroup.add(
        createXrayMesh(
          createAxialFrustumGeometry(rCs, rAtCsBottom, 0, -csDepth),
          COLOR_BORE_FILL,
          0.26,
          RENDER_ORDER_XRAY_BODY
        )
      );

      // Lower bore cylinder (-csDepth to -effDepth)
      if (effDepth > csDepth + 1e-3) {
        this.holeFrameGroup.add(
          createXrayMesh(
            createAxialFrustumGeometry(r, r, -csDepth, -effDepth),
            COLOR_BORE_FILL,
            0.26,
            RENDER_ORDER_XRAY_BODY
          )
        );
      }

      // Wireframe rings
      this.holeFrameGroup.add(
        createCircleLineLoop(rCs, 0, COLOR_WIREFRAME, 0.78, RENDER_ORDER_XRAY_WIRE),
        createCircleLineLoop(rAtCsBottom, -csDepth, COLOR_WIREFRAME, 0.78, RENDER_ORDER_XRAY_WIRE)
      );
      if (effDepth > csDepth + 1e-3) {
        this.holeFrameGroup.add(
          createCircleLineLoop(r, -effDepth, COLOR_WIREFRAME, 0.78, RENDER_ORDER_XRAY_WIRE)
        );
      }

      profilePoints.push([rCs, 0], [rAtCsBottom, -csDepth]);
      if (effDepth > csDepth + 1e-3) {
        profilePoints.push([r, -effDepth]);
      }
    } else {
      // Simple or Tapped cylinder (0 to -effDepth)
      this.holeFrameGroup.add(
        createXrayMesh(
          createAxialFrustumGeometry(r, r, 0, -effDepth),
          COLOR_BORE_FILL,
          0.26,
          RENDER_ORDER_XRAY_BODY
        )
      );

      // Wireframe entry & bottom/exit rings
      this.holeFrameGroup.add(
        createCircleLineLoop(r, 0, COLOR_WIREFRAME, 0.78, RENDER_ORDER_XRAY_WIRE),
        createCircleLineLoop(r, -effDepth, COLOR_WIREFRAME, 0.78, RENDER_ORDER_XRAY_WIRE)
      );

      // Subtle thread pitch indicator rings for tapped holes
      if (spec.style === 'tapped') {
        const pitchStep = Math.max(0.8, Math.min(2.5, r * 0.65));
        const maxRings = Math.min(10, Math.floor((effDepth - pitchStep) / pitchStep));
        for (let k = 1; k <= maxRings; k++) {
          this.holeFrameGroup.add(
            createCircleLineLoop(
              r * 1.06,
              -k * pitchStep,
              COLOR_WIREFRAME,
              0.38,
              RENDER_ORDER_XRAY_WIRE,
              32
            )
          );
        }
      }

      profilePoints.push([r, 0], [r, -effDepth]);
    }

    // Bottom disk / drill cone tip (Blind) OR Exit ring + subtle exit stub (Through)
    if (spec.through) {
      // Subtle -1.5mm exit stub extending past the back face
      this.holeFrameGroup.add(
        createXrayMesh(
          createAxialFrustumGeometry(r, r, -effDepth, -(effDepth + THROUGH_EXIT_STUB_MM)),
          COLOR_BORE_FILL,
          0.16,
          RENDER_ORDER_XRAY_BODY
        )
      );
      // Bright exit ring + faint stub termination ring
      this.holeFrameGroup.add(
        createCircleLineLoop(r, -effDepth, COLOR_SURFACE_WHITE, 0.72, RENDER_ORDER_XRAY_WIRE),
        createCircleLineLoop(
          r,
          -(effDepth + THROUGH_EXIT_STUB_MM),
          COLOR_WIREFRAME,
          0.5,
          RENDER_ORDER_XRAY_WIRE
        )
      );
    } else if (hasDrillTip && tipHeight > 1e-3) {
      // Conical drill tip below blind depth
      this.holeFrameGroup.add(
        createXrayMesh(
          createAxialFrustumGeometry(r, 0, -effDepth, -(effDepth + tipHeight)),
          COLOR_BORE_FILL,
          0.28,
          RENDER_ORDER_XRAY_BODY
        )
      );
      profilePoints.push([0, -(effDepth + tipHeight)]);
    } else {
      // Flat blind bottom disk
      const bottomGeo = new THREE.CircleGeometry(r, RADIAL_SEGMENTS);
      bottomGeo.translate(0, 0, -effDepth);
      this.holeFrameGroup.add(
        createXrayMesh(bottomGeo, COLOR_BORE_FILL, 0.28, RENDER_ORDER_XRAY_BODY)
      );
    }

    // 4 longitudinal meridian lines following the exact stepped profile
    const meridianCoords: number[] = [];
    const meridianAngles = [0, Math.PI * 0.5, Math.PI, Math.PI * 1.5];
    for (const angle of meridianAngles) {
      const ca = Math.cos(angle);
      const sa = Math.sin(angle);
      for (let i = 0; i < profilePoints.length - 1; i++) {
        const [r0, z0] = profilePoints[i];
        const [r1, z1] = profilePoints[i + 1];
        meridianCoords.push(ca * r0, sa * r0, z0, ca * r1, sa * r1, z1);
      }
    }
    if (meridianCoords.length > 0) {
      this.holeFrameGroup.add(
        createLineSegments(meridianCoords, COLOR_WIREFRAME, 0.78, RENDER_ORDER_XRAY_WIRE)
      );
    }

    // Bold inward depth direction arrow along -normal (local -Z)
    const totalDepthForArrow = spec.through
      ? effDepth + THROUGH_EXIT_STUB_MM
      : effDepth + tipHeight * 0.65;
    const arrowLen = Math.max(1.2, Math.min(totalDepthForArrow * 0.92, totalDepthForArrow));
    const headLen = Math.min(arrowLen * 0.42, Math.max(1.0, Math.min(r * 0.95, 4.5)));
    const headRadius = Math.min(headLen * 0.42, Math.max(0.32, Math.min(r * 0.52, 2.0)));
    const shaftLen = Math.max(0.1, arrowLen - headLen);
    const shaftRadius = Math.max(0.08, headRadius * 0.26);

    // Arrow shaft cylinder + crisp centerline
    this.holeFrameGroup.add(
      createXrayMesh(
        createAxialFrustumGeometry(shaftRadius, shaftRadius, 0, -shaftLen, 14, false),
        COLOR_ARROW,
        0.9,
        RENDER_ORDER_XRAY_ARROW
      ),
      createLineSegments([0, 0, 0, 0, 0, -arrowLen], COLOR_ARROW, 0.95, RENDER_ORDER_XRAY_ARROW)
    );

    // Arrowhead cone pointing along -Z (wide at z = -shaftLen, tip at z = -arrowLen)
    this.holeFrameGroup.add(
      createXrayMesh(
        createAxialFrustumGeometry(headRadius, 0, -shaftLen, -arrowLen, 18, false),
        COLOR_ARROW,
        0.96,
        RENDER_ORDER_XRAY_ARROW
      )
    );

    // =========================================================================
    // PASS 2: Surface Precision Overlay (lifted +0.06mm along +normal, renderOrder 44..46)
    // =========================================================================

    // Crisp outer entry circle (#fb7185 accent + #ffffff crisp primary)
    this.holeFrameGroup.add(
      createCircleLineLoop(
        rOuter,
        SURFACE_LIFT_MM,
        COLOR_SURFACE_ACCENT,
        0.9,
        RENDER_ORDER_SURFACE_ACCENT
      ),
      createCircleLineLoop(
        rOuter,
        SURFACE_LIFT_MM + 0.01,
        COLOR_SURFACE_WHITE,
        0.96,
        RENDER_ORDER_SURFACE_PRIMARY
      )
    );

    // Inner bore circle on surface when counterbored or countersunk
    if (hasCounterbore || hasCountersink) {
      this.holeFrameGroup.add(
        createCircleLineLoop(
          r,
          SURFACE_LIFT_MM,
          COLOR_SURFACE_ACCENT,
          0.92,
          RENDER_ORDER_SURFACE_ACCENT
        )
      );
    } else if (spec.style === 'tapped') {
      // ISO 6410 300° outer thread ring cue for tapped holes
      this.holeFrameGroup.add(
        createCircleLineLoop(
          r * 1.18,
          SURFACE_LIFT_MM,
          COLOR_WIREFRAME,
          0.75,
          RENDER_ORDER_SURFACE_ACCENT,
          RADIAL_SEGMENTS,
          Math.PI * 1.65
        )
      );
    }

    // Precision crosshair extending cleanly beyond outer diameter
    const crossReach = rOuter + Math.max(2.0, rOuter * 0.45);
    this.holeFrameGroup.add(
      createLineSegments(
        [
          -crossReach, 0, SURFACE_LIFT_MM, crossReach, 0, SURFACE_LIFT_MM,
          0, -crossReach, SURFACE_LIFT_MM, 0, crossReach, SURFACE_LIFT_MM,
        ],
        COLOR_SURFACE_WHITE,
        0.72,
        RENDER_ORDER_SURFACE_ACCENT
      )
    );

    // Central draggable grab handle dot (#fef08a with dark border)
    const liftedCenter = entryVec.clone().addScaledVector(nVec, SURFACE_LIFT_MM);
    const handleRadius = this.computeHandleRadius(camera, liftedCenter, rOuter);

    this.dragHandleBorderMesh.position.copy(liftedCenter);
    this.dragHandleBorderMesh.scale.setScalar(handleRadius * 1.38);
    this.dragHandleBorderMesh.visible = true;

    this.dragHandleMesh.position.copy(liftedCenter);
    this.dragHandleMesh.scale.setScalar(handleRadius);
    this.dragHandleMesh.visible = true;
    this.dragHandleMesh.updateMatrixWorld(true);

    // Snap highlight overlays (concentric ring, face-center diamond, midpoint diamond)
    this.buildSnapOverlay(spec, uVec, vVec, nVec, rOuter, handleRadius);

    // Reference-edge perpendicular dimension lines & highlighted edge segments (#38bdf8)
    this.buildRefEdgeOverlay(spec, nVec, rOuter);

    this.root.updateMatrixWorld(true);
  }

  private computeHandleRadius(
    camera: THREE.Camera | null,
    worldPos: THREE.Vector3,
    rOuter: number
  ): number {
    const minRadius = Math.min(0.32, Math.max(0.12, rOuter * 0.22));
    const maxRadius = Math.max(2.0, Math.min(rOuter * 0.72, 5.5));
    if (!camera) {
      return Math.max(minRadius, Math.min(rOuter * 0.26, 2.0));
    }
    const worldHeight = getWorldHeightAtPoint(camera, worldPos);
    const screenTarget = worldHeight * 0.0085;
    return Math.max(minRadius, Math.min(screenTarget, maxRadius));
  }

  private buildSnapOverlay(
    spec: HolePreviewState,
    uVec: THREE.Vector3,
    vVec: THREE.Vector3,
    nVec: THREE.Vector3,
    rOuter: number,
    handleRadius: number
  ): void {
    if (
      spec.snapKind !== 'concentric' &&
      spec.snapKind !== 'face-center' &&
      spec.snapKind !== 'midpoint'
    ) {
      return;
    }

    const anchorTuple: Vec3 = spec.snapAnchor ?? spec.entryPoint;
    const anchor = new THREE.Vector3(...anchorTuple).addScaledVector(nVec, SURFACE_LIFT_MM + 0.015);

    if (spec.snapKind === 'concentric') {
      const ringRadius =
        spec.snapRadiusMm && spec.snapRadiusMm > 0.05 ? spec.snapRadiusMm : rOuter * 1.15;
      this.worldOverlayGroup.add(
        this.createWorldCircle(anchor, uVec, vVec, ringRadius, COLOR_SNAP_CYAN, 0.96, RENDER_ORDER_SURFACE_PRIMARY)
      );
      // Secondary halo ring slightly outside so concentric lock pops even when ringRadius === rOuter
      this.worldOverlayGroup.add(
        this.createWorldCircle(
          anchor,
          uVec,
          vVec,
          ringRadius + Math.max(0.25, handleRadius * 0.35),
          COLOR_SNAP_CYAN,
          0.55,
          RENDER_ORDER_SURFACE_PRIMARY
        )
      );
      return;
    }

    // Diamond glyph for 'face-center' or 'midpoint'
    const diamondRadius = Math.max(handleRadius * 2.2, Math.min(rOuter * 0.65, 4.0), 1.2);
    const pTop = anchor.clone().addScaledVector(vVec, diamondRadius);
    const pRight = anchor.clone().addScaledVector(uVec, diamondRadius);
    const pBottom = anchor.clone().addScaledVector(vVec, -diamondRadius);
    const pLeft = anchor.clone().addScaledVector(uVec, -diamondRadius);

    const diamondCoords = [
      pTop.x, pTop.y, pTop.z, pRight.x, pRight.y, pRight.z,
      pRight.x, pRight.y, pRight.z, pBottom.x, pBottom.y, pBottom.z,
      pBottom.x, pBottom.y, pBottom.z, pLeft.x, pLeft.y, pLeft.z,
      pLeft.x, pLeft.y, pLeft.z, pTop.x, pTop.y, pTop.z,
    ];
    this.worldOverlayGroup.add(
      createLineSegments(diamondCoords, COLOR_SNAP_CYAN, 0.96, RENDER_ORDER_SURFACE_PRIMARY)
    );
  }

  private createWorldCircle(
    center: THREE.Vector3,
    uVec: THREE.Vector3,
    vVec: THREE.Vector3,
    radius: number,
    color: number,
    opacity: number,
    renderOrder: number,
    segments = RADIAL_SEGMENTS
  ): THREE.Line {
    const positions = new Float32Array((segments + 1) * 3);
    for (let i = 0; i <= segments; i++) {
      const theta = (i / segments) * Math.PI * 2;
      const c = Math.cos(theta) * radius;
      const s = Math.sin(theta) * radius;
      positions[i * 3] = center.x + uVec.x * c + vVec.x * s;
      positions[i * 3 + 1] = center.y + uVec.y * c + vVec.y * s;
      positions[i * 3 + 2] = center.z + uVec.z * c + vVec.z * s;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.computeBoundingSphere();

    const mat = new THREE.LineBasicMaterial({
      color,
      transparent: true,
      opacity,
      depthTest: false,
      depthWrite: false,
    });

    const line = new THREE.Line(geo, mat);
    line.renderOrder = renderOrder;
    line.frustumCulled = false;
    return line;
  }

  private buildRefEdgeOverlay(
    spec: HolePreviewState,
    nVec: THREE.Vector3,
    rOuter: number
  ): void {
    const refEdges = spec.refEdges;
    if (!refEdges || refEdges.length === 0) return;

    const lift = SURFACE_LIFT_MM + 0.015;
    const center = new THREE.Vector3(...spec.entryPoint).addScaledVector(nVec, lift);
    const tickHalf = Math.max(0.8, Math.min(rOuter * 0.4, 2.5));

    const dimCoords: number[] = [];
    const edgeCoords: number[] = [];
    const extensionCoords: number[] = [];

    for (const refEdge of refEdges) {
      const { foot } = projectPointOntoRefEdge(spec.entryPoint, refEdge);
      const footVec = new THREE.Vector3(...foot).addScaledVector(nVec, lift);
      const dirVec = new THREE.Vector3(...refEdge.lineDir);
      if (dirVec.lengthSq() < 1e-10) continue;
      dirVec.normalize();

      // 1. Perpendicular dimension line from hole center to foot on reference edge
      dimCoords.push(center.x, center.y, center.z, footVec.x, footVec.y, footVec.z);

      // 2. Perpendicular ticks at both endpoints (parallel to edge direction)
      const cA = center.clone().addScaledVector(dirVec, -tickHalf);
      const cB = center.clone().addScaledVector(dirVec, tickHalf);
      const fA = footVec.clone().addScaledVector(dirVec, -tickHalf);
      const fB = footVec.clone().addScaledVector(dirVec, tickHalf);
      dimCoords.push(
        cA.x, cA.y, cA.z, cB.x, cB.y, cB.z,
        fA.x, fA.y, fA.z, fB.x, fB.y, fB.z
      );

      // 3. Highlighted reference edge segment
      if (refEdge.start && refEdge.end) {
        const sVec = new THREE.Vector3(...refEdge.start).addScaledVector(nVec, lift);
        const eVec = new THREE.Vector3(...refEdge.end).addScaledVector(nVec, lift);
        edgeCoords.push(sVec.x, sVec.y, sVec.z, eVec.x, eVec.y, eVec.z);

        // Extension line if perpendicular foot lies beyond the finite edge segment
        const segVec = eVec.clone().sub(sVec);
        const segLenSq = segVec.lengthSq();
        if (segLenSq > 1e-8) {
          const t = footVec.clone().sub(sVec).dot(segVec) / segLenSq;
          if (t < 0) {
            extensionCoords.push(footVec.x, footVec.y, footVec.z, sVec.x, sVec.y, sVec.z);
          } else if (t > 1) {
            extensionCoords.push(footVec.x, footVec.y, footVec.z, eVec.x, eVec.y, eVec.z);
          }
        }
      } else {
        const segHalf = Math.max(8.0, rOuter * 2.5);
        const sVec = footVec.clone().addScaledVector(dirVec, -segHalf);
        const eVec = footVec.clone().addScaledVector(dirVec, segHalf);
        edgeCoords.push(sVec.x, sVec.y, sVec.z, eVec.x, eVec.y, eVec.z);
      }
    }

    if (dimCoords.length > 0) {
      this.worldOverlayGroup.add(
        createLineSegments(dimCoords, COLOR_REF_EDGE_BLUE, 0.95, RENDER_ORDER_SURFACE_PRIMARY)
      );
    }
    if (edgeCoords.length > 0) {
      this.worldOverlayGroup.add(
        createLineSegments(edgeCoords, COLOR_REF_EDGE_BLUE, 0.98, RENDER_ORDER_SURFACE_PRIMARY)
      );
    }
    if (extensionCoords.length > 0) {
      this.worldOverlayGroup.add(
        createLineSegments(extensionCoords, COLOR_REF_EDGE_BLUE, 0.48, RENDER_ORDER_SURFACE_ACCENT)
      );
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    disposeGroupChildren(this.holeFrameGroup);
    disposeGroupChildren(this.worldOverlayGroup);

    this.dragHandleMesh.geometry.dispose();
    if (Array.isArray(this.dragHandleMesh.material)) {
      for (const m of this.dragHandleMesh.material) m.dispose();
    } else {
      this.dragHandleMesh.material.dispose();
    }

    this.dragHandleBorderMesh.geometry.dispose();
    if (Array.isArray(this.dragHandleBorderMesh.material)) {
      for (const m of this.dragHandleBorderMesh.material) m.dispose();
    } else {
      this.dragHandleBorderMesh.material.dispose();
    }

    this.root.visible = false;
    this.dragHandleMesh.visible = false;
    this.dragHandleBorderMesh.visible = false;
  }
}
