import * as THREE from 'three';
import { Line2 } from 'three/examples/jsm/lines/Line2.js';
import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import type { EdgeMeta, FaceMeta, TessellatedPart } from '../kernel/types';
import { resolveMaterialSpec } from '../analysis/materials';
import { getOrBuildTriangleBvh, type TriangleBvh } from '../analysis/wallThickness';
import type {
  CameraPreset,
  DisplayMode,
  ExtraEdgeSelection,
  ExtraFaceSelection,
  SelectionTarget,
} from '../types/selection';
import type { SketchPlane } from '../types/sketch';

export type SectionAxis = 'X' | 'Y' | 'Z';

export type ProjectionMode = 'perspective' | 'orthographic';

export interface OrthoFrustumSpec {
  left: number;
  right: number;
  top: number;
  bottom: number;
  near: number;
  far: number;
  halfH: number;
}

export interface PartRenderRecord {
  part: TessellatedPart;
  group: THREE.Group;
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshPhysicalMaterial>;
  edges: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial> | null;
  /** Lazily-built BVH for O(log T) raycasting and edge-occlusion checks */
  bvh?: TriangleBvh;
  /** Cached local-space AABB for fast world-AABB & screen-space picking culls */
  localBox?: THREE.Box3;
}

export interface StudioRig {
  group: THREE.Group;
  keyLight: THREE.DirectionalLight;
}

export interface CameraPose {
  position: THREE.Vector3;
  target: THREE.Vector3;
}

export interface SketchCameraPose {
  position: THREE.Vector3;
  target: THREE.Vector3;
  up: THREE.Vector3;
}

/**
 * Rounds a coordinate/measurement to 2 decimal places while eliminating `-0`.
 */
export function round2(val: number): number {
  const rounded = Math.round(val * 100) / 100;
  return Math.abs(rounded) < 1e-9 ? 0 : rounded;
}

/**
 * Generates a lightweight procedural studio environment map oriented for Z-up
 * mechanical CAD so metallic/satin fillets, chamfers, and bores get clean specular roll-off.
 */
export function createStudioEnvironment(renderer: THREE.WebGLRenderer): THREE.Texture {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(0x0f141e);

  const softboxConfigs: Array<{
    pos: [number, number, number];
    lookAt: [number, number, number];
    scale: [number, number, number];
    color: number;
  }> = [
    // Overhead warm-white studio softbox (+Z)
    { pos: [0, 0, 12], lookAt: [0, 0, 0], scale: [14, 14, 1], color: 0xffffff },
    // Front-right key studio panel
    { pos: [10, -10, 6], lookAt: [0, 0, 0], scale: [10, 8, 1], color: 0xfff7ed },
    // Back-left cool rim panel
    { pos: [-11, 10, 5], lookAt: [0, 0, 0], scale: [10, 7, 1], color: 0x93c5fd },
    // Crisp high-contrast side studio light strips for cylindrical/fillet metallic highlights
    { pos: [12, 6, 3], lookAt: [0, 0, 0], scale: [3.2, 11, 1], color: 0xe2e8f0 },
    { pos: [-12, -5, 4], lookAt: [0, 0, 0], scale: [3.5, 10, 1], color: 0xbae6fd },
    // Subtle lower bounce strip
    { pos: [0, -10, -6], lookAt: [0, 0, 0], scale: [14, 4, 1], color: 0x334155 },
  ];

  const planeGeo = new THREE.PlaneGeometry(1, 1);
  const materials: THREE.Material[] = [];

  for (const cfg of softboxConfigs) {
    const mat = new THREE.MeshBasicMaterial({ color: cfg.color, side: THREE.DoubleSide });
    materials.push(mat);
    const panel = new THREE.Mesh(planeGeo, mat);
    panel.position.set(...cfg.pos);
    panel.scale.set(...cfg.scale);
    panel.lookAt(...cfg.lookAt);
    envScene.add(panel);
  }

  const renderTarget = pmrem.fromScene(envScene, 0.04);

  planeGeo.dispose();
  for (const mat of materials) mat.dispose();
  pmrem.dispose();

  return renderTarget.texture;
}

/**
 * 3-point + hemisphere studio lighting configured specifically for a Z-up CAD scene.
 */
export function createStudioLights(): StudioRig {
  const group = new THREE.Group();
  group.name = 'StudioLights';

  // Hemisphere light oriented along +Z (sky) and -Z (ground)
  const hemi = new THREE.HemisphereLight(0xe2e8f0, 0x1e293b, 0.9);
  hemi.position.set(0, 0, 1);
  group.add(hemi);

  // Primary key light (front-right-top) with subtle soft shadow
  const keyLight = new THREE.DirectionalLight(0xfffaf3, 1.85);
  keyLight.position.set(140, -160, 220);
  keyLight.castShadow = true;
  keyLight.shadow.mapSize.set(2048, 2048);
  keyLight.shadow.bias = -0.0004;
  keyLight.shadow.normalBias = 0.05;
  keyLight.shadow.camera.near = 10;
  keyLight.shadow.camera.far = 900;
  const d = 140;
  keyLight.shadow.camera.left = -d;
  keyLight.shadow.camera.right = d;
  keyLight.shadow.camera.top = d;
  keyLight.shadow.camera.bottom = -d;
  group.add(keyLight);
  group.add(keyLight.target);

  // Cool rim light (back-left-top) to accentuate silhouettes & chamfers
  const rimLight = new THREE.DirectionalLight(0x7dd3fc, 0.85);
  rimLight.position.set(-150, 140, 120);
  group.add(rimLight);

  // Subtle fill light (front-left-bottom) so undersides never crush to black
  const fillLight = new THREE.DirectionalLight(0xcbd5e1, 0.52);
  fillLight.position.set(-110, -90, -50);
  group.add(fillLight);

  // Low ambient base
  const ambient = new THREE.AmbientLight(0x94a3b8, 0.18);
  group.add(ambient);

  return { group, keyLight };
}

/**
 * Keeps the key light shadow frustum tightly fitted around the active CAD parts.
 */
export function updateShadowBounds(keyLight: THREE.DirectionalLight, bbox: THREE.Box3 | null): void {
  const center = new THREE.Vector3(0, 0, 0);
  let radius = 80;

  if (bbox && !bbox.isEmpty()) {
    const sphere = new THREE.Sphere();
    bbox.getBoundingSphere(sphere);
    center.copy(sphere.center);
    radius = Math.max(sphere.radius, 25);
  }

  const lightDir = new THREE.Vector3(0.62, -0.72, 1.0).normalize();
  const dist = radius * 3.2;
  keyLight.position.copy(center).addScaledVector(lightDir, dist);
  keyLight.target.position.copy(center);
  keyLight.target.updateMatrixWorld();

  const half = radius * 1.45;
  const cam = keyLight.shadow.camera;
  cam.left = -half;
  cam.right = half;
  cam.top = half;
  cam.bottom = -half;
  cam.near = Math.max(1, dist - radius * 2.4);
  cam.far = dist + radius * 3.0;
  cam.updateProjectionMatrix();
}

/**
 * Builds a clean dual-scale XY ground grid (Z = -0.02 to prevent z-fighting with Z=0 bottom faces),
 * subtle X/Y/Z origin axes, and a soft studio shadow catcher plane.
 */
export function createGroundGrid(
  halfExtent = 200,
  minorStep = 10,
  majorStep = 50
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'GroundGridXY';

  const zOffset = -0.02;
  const minorPositions: number[] = [];
  const majorPositions: number[] = [];

  for (let v = -halfExtent; v <= halfExtent; v += minorStep) {
    // Skip origin lines (drawn by axis lines)
    if (v === 0) continue;
    const isMajor = v % majorStep === 0;
    const target = isMajor ? majorPositions : minorPositions;

    // Parallel to X
    target.push(-halfExtent, v, zOffset, halfExtent, v, zOffset);
    // Parallel to Y
    target.push(v, -halfExtent, zOffset, v, halfExtent, zOffset);
  }

  const minorGeo = new THREE.BufferGeometry();
  minorGeo.setAttribute('position', new THREE.Float32BufferAttribute(minorPositions, 3));
  const minorMat = new THREE.LineBasicMaterial({
    color: 0x1e293b,
    transparent: true,
    opacity: 0.55,
    depthWrite: false,
  });
  const minorLines = new THREE.LineSegments(minorGeo, minorMat);
  minorLines.renderOrder = -2;
  group.add(minorLines);

  const majorGeo = new THREE.BufferGeometry();
  majorGeo.setAttribute('position', new THREE.Float32BufferAttribute(majorPositions, 3));
  const majorMat = new THREE.LineBasicMaterial({
    color: 0x334155,
    transparent: true,
    opacity: 0.82,
    depthWrite: false,
  });
  const majorLines = new THREE.LineSegments(majorGeo, majorMat);
  majorLines.renderOrder = -1;
  group.add(majorLines);

  // Origin axes: +X red, +Y green, subtle +Z blue; negative X/Y in muted slate
  const axisZ = -0.015;
  const addAxis = (
    from: [number, number, number],
    to: [number, number, number],
    color: number,
    opacity: number
  ) => {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([...from, ...to], 3));
    const mat = new THREE.LineBasicMaterial({
      color,
      transparent: true,
      opacity,
      depthWrite: false,
    });
    const line = new THREE.Line(geo, mat);
    line.renderOrder = -1;
    group.add(line);
  };

  // Negative X & Y subtle extensions
  addAxis([-halfExtent, 0, axisZ], [0, 0, axisZ], 0x7f1d1d, 0.45);
  addAxis([0, -halfExtent, axisZ], [0, 0, axisZ], 0x14532d, 0.45);

  // Positive X (red), Y (green), Z (blue)
  addAxis([0, 0, axisZ], [halfExtent, 0, axisZ], 0xef4444, 0.78);
  addAxis([0, 0, axisZ], [0, halfExtent, axisZ], 0x22c55e, 0.78);
  addAxis([0, 0, 0], [0, 0, 32], 0x3b82f6, 0.72);

  // Soft shadow receiver plane on XY just beneath the grid
  const shadowGeo = new THREE.PlaneGeometry(halfExtent * 2.2, halfExtent * 2.2);
  const shadowMat = new THREE.ShadowMaterial({
    color: 0x020617,
    opacity: 0.28,
    depthWrite: false,
  });
  const shadowPlane = new THREE.Mesh(shadowGeo, shadowMat);
  shadowPlane.position.z = -0.04;
  shadowPlane.receiveShadow = true;
  shadowPlane.renderOrder = -3;
  group.add(shadowPlane);

  return group;
}

/**
 * Builds a subtle glowing visual guide frame for the active X, Y, or Z section-cut plane,
 * oriented along YZ (for X cut), XZ (for Y cut), or XY (for Z cut) sized to the assembly bbox.
 */
export function createSectionPlaneVisual(
  bbox: THREE.Box3 | null,
  axis: SectionAxis = 'Z'
): THREE.Group {
  const group = new THREE.Group();
  group.name = `SectionPlaneGuide_${axis}`;

  let sx = 110;
  let sy = 110;
  let sz = 110;
  let cx = 0;
  let cy = 0;
  let cz = 0;

  if (bbox && !bbox.isEmpty()) {
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    bbox.getSize(size);
    bbox.getCenter(center);
    sx = size.x;
    sy = size.y;
    sz = size.z;
    cx = center.x;
    cy = center.y;
    cz = center.z;
  }

  const spanX = Math.max(sx * 1.45, 40);
  const spanY = Math.max(sy * 1.45, 40);
  const spanZ = Math.max(sz * 1.45, 40);

  const fillMat = new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.06,
    side: THREE.DoubleSide,
    depthWrite: false,
  });

  let fill: THREE.Mesh;
  let borderPts: number[];

  if (axis === 'X') {
    // YZ plane at x = 0: rotate PlaneGeometry(spanZ, spanY) by +90° around Y so local X->-Z, Y->Y
    const fillGeo = new THREE.PlaneGeometry(spanZ, spanY);
    fill = new THREE.Mesh(fillGeo, fillMat);
    fill.rotation.y = Math.PI / 2;
    fill.position.set(0, cy, cz);

    const hy = spanY * 0.5;
    const hz = spanZ * 0.5;
    borderPts = [
      0, cy - hy, cz - hz,
      0, cy + hy, cz - hz,
      0, cy + hy, cz + hz,
      0, cy - hy, cz + hz,
      0, cy - hy, cz - hz,
    ];
  } else if (axis === 'Y') {
    // XZ plane at y = 0: rotate PlaneGeometry(spanX, spanZ) by +90° around X so local X->X, Y->Z
    const fillGeo = new THREE.PlaneGeometry(spanX, spanZ);
    fill = new THREE.Mesh(fillGeo, fillMat);
    fill.rotation.x = Math.PI / 2;
    fill.position.set(cx, 0, cz);

    const hx = spanX * 0.5;
    const hz = spanZ * 0.5;
    borderPts = [
      cx - hx, 0, cz - hz,
      cx + hx, 0, cz - hz,
      cx + hx, 0, cz + hz,
      cx - hx, 0, cz + hz,
      cx - hx, 0, cz - hz,
    ];
  } else {
    // XY plane at z = 0
    const fillGeo = new THREE.PlaneGeometry(spanX, spanY);
    fill = new THREE.Mesh(fillGeo, fillMat);
    fill.position.set(cx, cy, 0);

    const hx = spanX * 0.5;
    const hy = spanY * 0.5;
    borderPts = [
      cx - hx, cy - hy, 0,
      cx + hx, cy - hy, 0,
      cx + hx, cy + hy, 0,
      cx - hx, cy + hy, 0,
      cx - hx, cy - hy, 0,
    ];
  }

  group.add(fill);

  const borderGeo = new THREE.BufferGeometry();
  borderGeo.setAttribute('position', new THREE.Float32BufferAttribute(borderPts, 3));
  const borderMat = new THREE.LineBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.6,
    depthWrite: false,
  });
  const border = new THREE.Line(borderGeo, borderMat);
  group.add(border);

  return group;
}

/**
 * Builds a Three.js BufferGeometry from a TessellatedPart's triangle arrays.
 */
export function buildPartMeshGeometry(part: TessellatedPart): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();

  if (part.positions.length > 0) {
    geometry.setAttribute('position', new THREE.BufferAttribute(part.positions, 3));
  }

  if (part.indices.length > 0) {
    geometry.setIndex(new THREE.BufferAttribute(part.indices, 1));
  }

  if (part.normals.length === part.positions.length && part.normals.length > 0) {
    geometry.setAttribute('normal', new THREE.BufferAttribute(part.normals, 3));
  } else if (part.positions.length > 0) {
    geometry.computeVertexNormals();
  }

  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();

  return geometry;
}

/**
 * Merges all B-Rep edge polylines for a part into a single LineSegments BufferGeometry.
 */
export function buildPartEdgesGeometry(part: TessellatedPart): THREE.BufferGeometry | null {
  let segmentFloats = 0;
  for (const edge of part.edges) {
    // Hide cylindrical/conical topological seam lines just like SolidWorks & Fusion 360
    if (edge.edgeKind === 'seam') continue;
    const vertexCount = Math.floor(edge.points.length / 3);
    if (vertexCount >= 2) {
      segmentFloats += (vertexCount - 1) * 6;
    }
  }

  if (segmentFloats === 0) return null;

  const positions = new Float32Array(segmentFloats);
  let offset = 0;

  for (const edge of part.edges) {
    if (edge.edgeKind === 'seam') continue;
    const pts = edge.points;
    const vertexCount = Math.floor(pts.length / 3);
    for (let i = 0; i < vertexCount - 1; i++) {
      const a = i * 3;
      const b = (i + 1) * 3;
      positions[offset++] = pts[a];
      positions[offset++] = pts[a + 1];
      positions[offset++] = pts[a + 2];
      positions[offset++] = pts[b];
      positions[offset++] = pts[b + 1];
      positions[offset++] = pts[b + 2];
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.computeBoundingSphere();
  return geometry;
}

export type EdgeMaterialKind = DisplayMode | 'sharp' | 'smooth' | 'deformed';

const _unclippedEdgeMatPool = new Map<string, THREE.LineBasicMaterial>();
const _clippedEdgeMatPool = new WeakMap<THREE.Plane, Map<string, THREE.LineBasicMaterial>>();

function normalizeEdgeMaterialKey(mode: EdgeMaterialKind): 'sharp' | 'smooth' | 'wireframe' | 'xray' | 'deformed' {
  if (mode === 'wireframe' || mode === 'xray' || mode === 'smooth' || mode === 'deformed') {
    return mode;
  }
  return 'sharp';
}

function buildPooledEdgeMaterial(
  key: 'sharp' | 'smooth' | 'wireframe' | 'xray' | 'deformed',
  clippingPlanes: THREE.Plane[]
): THREE.LineBasicMaterial {
  let mat: THREE.LineBasicMaterial;
  if (key === 'wireframe') {
    mat = new THREE.LineBasicMaterial({
      color: 0x93c5fd,
      transparent: true,
      opacity: 0.92,
      clippingPlanes,
    });
  } else if (key === 'xray') {
    mat = new THREE.LineBasicMaterial({
      color: 0x7dd3fc,
      transparent: true,
      opacity: 0.58,
      depthWrite: false,
      clippingPlanes,
    });
  } else if (key === 'smooth') {
    mat = new THREE.LineBasicMaterial({
      color: 0x475569,
      transparent: true,
      opacity: 0.45,
      depthWrite: false,
      clippingPlanes,
    });
  } else if (key === 'deformed') {
    mat = new THREE.LineBasicMaterial({
      color: 0x0b1019,
      transparent: true,
      opacity: 0.25,
      depthWrite: false,
      clippingPlanes,
    });
  } else {
    mat = new THREE.LineBasicMaterial({
      color: 0x0b1019,
      transparent: true,
      opacity: 0.88,
      clippingPlanes,
    });
  }
  mat.userData.pooled = true;
  return mat;
}

/**
 * Configures a MeshPhysicalMaterial in place for a part's engineering material specification,
 * active DisplayMode, and section clipping planes without recreating GPU shader programs unnecessarily.
 */
function configurePartMaterialInPlace(
  mat: THREE.MeshPhysicalMaterial,
  part: TessellatedPart,
  mode: DisplayMode,
  clippingPlanes: THREE.Plane[],
  preserveVertexColors = false
): void {
  const spec = resolveMaterialSpec(part.material);
  const rawOpacity = Number.isFinite(part.opacity)
    ? THREE.MathUtils.clamp(part.opacity, 0.05, 1)
    : 1;
  const effectiveOpacity = spec
    ? THREE.MathUtils.clamp(Math.min(rawOpacity, spec.pbr.opacity), 0.05, 1)
    : rawOpacity;

  const prevTransparent = mat.transparent;
  const prevVertexColors = mat.vertexColors;
  const prevClipCount = mat.clippingPlanes ? mat.clippingPlanes.length : 0;
  const prevClipShadows = mat.clipShadows;

  mat.side = THREE.DoubleSide;
  mat.polygonOffset = true;
  mat.clippingPlanes = clippingPlanes;

  if (mode === 'wireframe') {
    mat.color.set(part.color || spec?.pbr.colorHex || '#64748b');
    mat.roughness = 0.45;
    mat.metalness = 0.1;
    mat.clearcoat = 0;
    mat.clearcoatRoughness = 1;
    mat.envMapIntensity = 0.4;
    mat.reflectivity = 0.5;
    mat.ior = 1.5;
    mat.transparent = true;
    mat.opacity = 0.12;
    mat.depthWrite = false;
    mat.polygonOffsetFactor = 1.5;
    mat.polygonOffsetUnits = 1.5;
    mat.clipShadows = false;
  } else if (mode === 'xray') {
    mat.color.set(part.color || spec?.pbr.colorHex || '#64748b');
    mat.roughness = 0.28;
    mat.metalness = 0.12;
    mat.clearcoat = spec ? spec.pbr.clearcoat * 0.4 : 0.08;
    mat.clearcoatRoughness = 0.25;
    mat.envMapIntensity = 0.75;
    mat.reflectivity = 0.5;
    mat.ior = 1.5;
    mat.transparent = true;
    mat.opacity = Math.min(0.32, effectiveOpacity);
    mat.depthWrite = false;
    mat.polygonOffsetFactor = 1.2;
    mat.polygonOffsetUnits = 1.2;
    mat.clipShadows = false;
  } else {
    const isTranslucent = effectiveOpacity < 0.99;
    const isGlass = spec?.category === 'glass';
    mat.color.set(part.color || spec?.pbr.colorHex || '#64748b');
    mat.metalness = spec ? spec.pbr.metalness : 0.15;
    mat.roughness = spec ? spec.pbr.roughness : 0.38;
    mat.clearcoat = spec ? spec.pbr.clearcoat : 0.08;
    mat.clearcoatRoughness = spec ? spec.pbr.clearcoatRoughness : 0.35;
    mat.envMapIntensity = spec ? spec.pbr.envMapIntensity : 0.95;
    mat.reflectivity = isGlass ? 0.95 : 0.5;
    mat.ior = isGlass ? 1.49 : 1.5;
    mat.transparent = isTranslucent;
    mat.opacity = effectiveOpacity;
    mat.depthWrite = !isTranslucent;
    mat.polygonOffsetFactor = 1.2;
    mat.polygonOffsetUnits = 1.5;
    mat.clipShadows = true;
  }

  if (preserveVertexColors) {
    mat.vertexColors = true;
    mat.color.setHex(0xffffff);
    mat.roughness = 0.44;
    mat.metalness = 0.06;
    mat.clearcoat = 0.05;
  } else {
    mat.vertexColors = false;
  }

  if (
    prevTransparent !== mat.transparent ||
    prevVertexColors !== mat.vertexColors ||
    prevClipCount !== clippingPlanes.length ||
    prevClipShadows !== mat.clipShadows
  ) {
    mat.needsUpdate = true;
  }
}

/**
 * Creates a KeyShot-grade PBR MeshPhysicalMaterial configured for the part's engineering
 * material specification (when assigned), active DisplayMode, and section clipping plane.
 */
export function createPartMaterial(
  part: TessellatedPart,
  mode: DisplayMode,
  clippingPlanes: THREE.Plane[]
): THREE.MeshPhysicalMaterial {
  const mat = new THREE.MeshPhysicalMaterial();
  configurePartMaterialInPlace(mat, part, mode, clippingPlanes, false);
  return mat;
}

/**
 * Returns a shared pooled B-Rep edge line material (`userData.pooled = true`) for the active
 * DisplayMode / edge kind and clipping plane, avoiding dozens of duplicate LineBasicMaterials.
 */
export function createPartEdgeMaterial(
  mode: EdgeMaterialKind,
  clippingPlanes: THREE.Plane[]
): THREE.LineBasicMaterial {
  const key = normalizeEdgeMaterialKey(mode);
  if (clippingPlanes.length === 0) {
    let pooled = _unclippedEdgeMatPool.get(key);
    if (!pooled) {
      pooled = buildPooledEdgeMaterial(key, []);
      _unclippedEdgeMatPool.set(key, pooled);
    }
    return pooled;
  }

  if (clippingPlanes.length === 1) {
    const plane = clippingPlanes[0];
    let planeMap = _clippedEdgeMatPool.get(plane);
    if (!planeMap) {
      planeMap = new Map<string, THREE.LineBasicMaterial>();
      _clippedEdgeMatPool.set(plane, planeMap);
    }
    let pooled = planeMap.get(key);
    if (!pooled) {
      pooled = buildPooledEdgeMaterial(key, [plane]);
      planeMap.set(key, pooled);
    }
    return pooled;
  }

  // Fallback for multi-plane custom clipping (rare)
  const mat = buildPooledEdgeMaterial(key, clippingPlanes);
  mat.userData.pooled = false;
  return mat;
}

/**
 * Updates an existing part record's materials in-place when display mode or clipping changes,
 * preserving physical PBR properties cleanly and reusing pooled edge materials with zero churn.
 */
export function applyDisplayModeToPart(
  record: PartRenderRecord,
  mode: DisplayMode,
  clippingPlanes: THREE.Plane[]
): void {
  const mat = record.mesh.material;
  const hadVertexColors =
    mat.vertexColors && Boolean(record.mesh.geometry.getAttribute('color'));

  configurePartMaterialInPlace(mat, record.part, mode, clippingPlanes, hadVertexColors);

  const castsShadow = mode === 'shaded-edges' || mode === 'shaded';
  record.mesh.castShadow = castsShadow && mat.opacity > 0.5;
  record.mesh.receiveShadow = castsShadow;

  if (record.edges) {
    const edgeKind: EdgeMaterialKind = record.mesh.userData.isDeformed ? 'deformed' : mode;
    const nextEdgeMat = createPartEdgeMaterial(edgeKind, clippingPlanes);
    if (record.edges.material !== nextEdgeMat) {
      if (!record.edges.material.userData?.pooled) {
        record.edges.material.dispose();
      }
      record.edges.material = nextEdgeMat;
    }
    record.edges.visible = mode !== 'shaded';
  }
}

/**
 * Builds a zero-z-fighting luminous overlay mesh for all triangles belonging to a specific B-Rep Face.
 * Uses `face.triStart` and `face.triCount` directly when available (O(face.triCount) instead of scanning the entire solid).
 */
export function buildFaceHighlightMesh(
  part: TessellatedPart,
  face: FaceMeta,
  colorHex: number,
  opacity: number,
  clippingPlanes: THREE.Plane[]
): THREE.Mesh | null {
  const triCountTotal = Math.floor(part.indices.length / 3);
  const matchingTris: number[] = [];
  const hasFaceIds = part.triangleFaceIds.length === triCountTotal;

  if (face.triCount > 0) {
    const start = Math.max(0, face.triStart ?? 0);
    const end = Math.min(triCountTotal, start + face.triCount);
    for (let t = start; t < end; t++) {
      if (!hasFaceIds || part.triangleFaceIds[t] === face.index) {
        matchingTris.push(t);
      }
    }
    // Defensive fallback if triangleFaceIds did not match within [start, end)
    if (matchingTris.length === 0 && hasFaceIds) {
      for (let t = 0; t < triCountTotal; t++) {
        if (part.triangleFaceIds[t] === face.index) {
          matchingTris.push(t);
        }
      }
    }
    if (matchingTris.length === 0) {
      for (let t = start; t < end; t++) {
        matchingTris.push(t);
      }
    }
  } else if (hasFaceIds) {
    for (let t = 0; t < triCountTotal; t++) {
      if (part.triangleFaceIds[t] === face.index) {
        matchingTris.push(t);
      }
    }
  }

  if (matchingTris.length === 0) return null;

  const outPositions = new Float32Array(matchingTris.length * 9);
  const outNormals = new Float32Array(matchingTris.length * 9);
  const hasNormals = part.normals.length === part.positions.length;

  let ptr = 0;
  for (let i = 0; i < matchingTris.length; i++) {
    const tri = matchingTris[i];
    const i0 = part.indices[tri * 3];
    const i1 = part.indices[tri * 3 + 1];
    const i2 = part.indices[tri * 3 + 2];

    const indices3 = [i0, i1, i2];
    for (let k = 0; k < 3; k++) {
      const vi = indices3[k] * 3;
      outPositions[ptr] = part.positions[vi];
      outPositions[ptr + 1] = part.positions[vi + 1];
      outPositions[ptr + 2] = part.positions[vi + 2];

      if (hasNormals) {
        outNormals[ptr] = part.normals[vi];
        outNormals[ptr + 1] = part.normals[vi + 1];
        outNormals[ptr + 2] = part.normals[vi + 2];
      }
      ptr += 3;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(outPositions, 3));
  if (hasNormals) {
    geometry.setAttribute('normal', new THREE.BufferAttribute(outNormals, 3));
  } else {
    geometry.computeVertexNormals();
  }

  const material = new THREE.MeshBasicMaterial({
    color: colorHex,
    transparent: true,
    opacity,
    side: THREE.DoubleSide,
    depthTest: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2.5,
    polygonOffsetUnits: -2.5,
    clippingPlanes,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.renderOrder = 3;
  return mesh;
}

/**
 * Builds a thick screen-space luminous highlight line (Line2) for a specific B-Rep Edge.
 */
export function buildEdgeHighlightLine(
  edge: EdgeMeta,
  colorHex: number,
  linewidth: number,
  resolution: THREE.Vector2,
  clippingPlanes: THREE.Plane[]
): Line2 | null {
  if (edge.points.length < 6) return null;

  const geometry = new LineGeometry();
  geometry.setPositions(edge.points);

  const material = new LineMaterial({
    color: colorHex,
    linewidth,
    worldUnits: false,
    resolution: resolution.clone(),
    transparent: true,
    opacity: 0.98,
    depthTest: true,
    depthWrite: false,
    clippingPlanes,
  });

  const line = new Line2(geometry, material);
  line.computeLineDistances();
  line.renderOrder = 6;
  return line;
}

/**
 * Computes combined world-space bounding box across all TessellatedParts.
 */
export function computePartsBoundingBox(parts: TessellatedPart[]): THREE.Box3 | null {
  if (parts.length === 0) return null;

  const box = new THREE.Box3();
  const minVec = new THREE.Vector3();
  const maxVec = new THREE.Vector3();
  let hasAny = false;

  for (const part of parts) {
    if (!part.bbox) continue;
    const [minX, minY, minZ] = part.bbox.min;
    const [maxX, maxY, maxZ] = part.bbox.max;
    if (
      !Number.isFinite(minX) ||
      !Number.isFinite(minY) ||
      !Number.isFinite(minZ) ||
      !Number.isFinite(maxX) ||
      !Number.isFinite(maxY) ||
      !Number.isFinite(maxZ)
    ) {
      continue;
    }
    minVec.set(minX, minY, minZ);
    maxVec.set(maxX, maxY, maxZ);
    box.expandByPoint(minVec);
    box.expandByPoint(maxVec);
    hasAny = true;
  }

  return hasAny ? box : null;
}

/**
 * Computes exact OrthographicCamera frustum bounds matching a PerspectiveCamera's apparent
 * vertical scale at `dist` from `controls.target`.
 */
export function computeOrthoFrustumForPerspective(
  dist: number,
  fovDeg: number,
  aspect: number
): OrthoFrustumSpec {
  const safeDist = Math.max(Number.isFinite(dist) ? dist : 100, 1e-3);
  const safeAspect = Math.max(Number.isFinite(aspect) ? aspect : 1, 1e-3);
  const halfH = safeDist * Math.tan(THREE.MathUtils.degToRad(fovDeg) * 0.5);
  const depthSpan = Math.max(safeDist * 10, 5000);
  return {
    left: -halfH * safeAspect,
    right: halfH * safeAspect,
    top: halfH,
    bottom: -halfH,
    near: -depthSpan,
    far: depthSpan,
    halfH,
  };
}

/**
 * Computes exact PerspectiveCamera distance from `controls.target` matching an
 * OrthographicCamera's apparent vertical scale (accounting for `ortho.zoom`).
 */
export function computePerspectiveDistanceForOrtho(
  orthoTop: number,
  orthoBottom: number,
  orthoZoom: number,
  fovDeg: number
): number {
  const visibleHeight = Math.abs(orthoTop - orthoBottom) / Math.max(orthoZoom, 1e-5);
  const halfTan = Math.tan(THREE.MathUtils.degToRad(fovDeg) * 0.5);
  return Math.max(visibleHeight / (2 * Math.max(halfTan, 1e-5)), 1e-2);
}

/**
 * Copies pose and exact apparent scale from a PerspectiveCamera onto an OrthographicCamera
 * with zero visual jump at `target`.
 */
export function syncOrthoFromPerspective(
  ortho: THREE.OrthographicCamera,
  persp: THREE.PerspectiveCamera,
  target: THREE.Vector3,
  aspect: number
): void {
  const dist = Math.max(persp.position.distanceTo(target), 1e-2);
  const frustum = computeOrthoFrustumForPerspective(dist, persp.fov, aspect);
  ortho.left = frustum.left;
  ortho.right = frustum.right;
  ortho.top = frustum.top;
  ortho.bottom = frustum.bottom;
  ortho.near = frustum.near;
  ortho.far = frustum.far;
  ortho.zoom = 1;
  ortho.position.copy(persp.position);
  ortho.quaternion.copy(persp.quaternion);
  ortho.up.copy(persp.up);
  ortho.updateProjectionMatrix();
  ortho.updateMatrixWorld(true);
}

/**
 * Copies pose and exact apparent scale from an OrthographicCamera back onto a PerspectiveCamera
 * along the current view direction from `target` with zero visual jump.
 */
export function syncPerspectiveFromOrtho(
  persp: THREE.PerspectiveCamera,
  ortho: THREE.OrthographicCamera,
  target: THREE.Vector3,
  aspect: number
): void {
  const dist = computePerspectiveDistanceForOrtho(
    ortho.top,
    ortho.bottom,
    ortho.zoom,
    persp.fov
  );
  const viewDir = ortho.position.clone().sub(target);
  if (viewDir.lengthSq() < 1e-8) {
    viewDir.set(0, 0, 1).applyQuaternion(ortho.quaternion);
  }
  viewDir.normalize();

  persp.aspect = Math.max(aspect, 1e-3);
  persp.position.copy(target).addScaledVector(viewDir, dist);
  persp.up.copy(ortho.up);
  if (persp.up.lengthSq() < 1e-8) {
    persp.up.set(0, 0, 1);
  } else {
    persp.up.normalize();
  }
  persp.near = Math.max(0.05, Math.min(0.5, dist * 0.002));
  persp.far = Math.max(4000, dist * 40);
  persp.lookAt(target);
  persp.updateProjectionMatrix();
  persp.updateMatrixWorld(true);
}

/**
 * Returns the visible world-space height (in mm) at `point` for either a PerspectiveCamera
 * or an OrthographicCamera (used for consistent screen-space gizmo/reticle/measure sizing).
 */
export function getCameraWorldHeightAtPoint(
  camera: THREE.Camera,
  point: THREE.Vector3
): number {
  if ((camera as THREE.PerspectiveCamera).isPerspectiveCamera) {
    const persp = camera as THREE.PerspectiveCamera;
    const dist = Math.max(persp.position.distanceTo(point), 1e-3);
    return 2 * dist * Math.tan(THREE.MathUtils.degToRad(persp.fov) * 0.5);
  }
  if ((camera as THREE.OrthographicCamera).isOrthographicCamera) {
    const ortho = camera as THREE.OrthographicCamera;
    return Math.abs(ortho.top - ortho.bottom) / Math.max(ortho.zoom, 1e-4);
  }
  return Math.max(camera.position.distanceTo(point), 1);
}

/**
 * Computes Z-up CAD camera pose viewing a bounding box along any arbitrary 3D direction
 * (e.g. ViewCube faces, edges, corners, or part focus framing).
 */
export function computeCameraPoseForDirection(
  direction: [number, number, number],
  bbox: THREE.Box3 | null,
  fovDeg: number,
  aspect: number
): CameraPose {
  const target = new THREE.Vector3(0, 0, 12);
  let radius = 45;

  if (bbox && !bbox.isEmpty()) {
    const sphere = new THREE.Sphere();
    bbox.getBoundingSphere(sphere);
    target.copy(sphere.center);
    radius = Math.max(sphere.radius, 8);
  }

  const dir = new THREE.Vector3(direction[0], direction[1], direction[2]);
  if (dir.lengthSq() < 1e-8) {
    dir.set(1, -1.15, 0.85);
  }
  // Tiny -Y bias on pure ±Z polar views avoids gimbal lock with Z-up and keeps +X right
  if (Math.hypot(dir.x, dir.y) < 1e-4) {
    dir.set(0, -0.0008, dir.z >= 0 ? 1 : -1);
  }
  dir.normalize();

  const vFovRad = THREE.MathUtils.degToRad(fovDeg);
  const hFovRad = 2 * Math.atan(Math.tan(vFovRad / 2) * Math.max(aspect, 0.25));
  const limitingHalfFov = Math.min(vFovRad, hFovRad) * 0.5;

  const distance = (radius / Math.sin(limitingHalfFov)) * 1.32;
  const position = target.clone().addScaledVector(dir, distance);

  return { position, target };
}

/**
 * Computes Z-up CAD camera pose for standard orthographic-style presets and isometric fit.
 */
export function computeCameraPoseForPreset(
  preset: CameraPreset,
  bbox: THREE.Box3 | null,
  fovDeg: number,
  aspect: number
): CameraPose {
  let direction: [number, number, number];
  switch (preset) {
    case 'top':
      direction = [0, -0.0008, 1];
      break;
    case 'front':
      direction = [0, -1, 0];
      break;
    case 'right':
      direction = [1, 0, 0];
      break;
    case 'iso':
    case 'fit':
    default:
      direction = [1, -1.15, 0.85];
      break;
  }
  return computeCameraPoseForDirection(direction, bbox, fovDeg, aspect);
}

/**
 * Clips a 3D line segment against a Three.js plane (retains side where distanceToPoint >= 0).
 * Returns false if fully clipped away.
 */
function clipSegmentAgainstPlane(
  a: THREE.Vector3,
  b: THREE.Vector3,
  plane: THREE.Plane
): boolean {
  const da = plane.distanceToPoint(a);
  const db = plane.distanceToPoint(b);
  const eps = -1e-4;

  if (da < eps && db < eps) return false;
  if (da >= eps && db >= eps) return true;

  const denom = da - db;
  if (Math.abs(denom) < 1e-8) return da >= eps;
  const t = THREE.MathUtils.clamp(da / denom, 0, 1);

  if (da < eps) {
    a.lerp(b, t);
  } else {
    b.lerp(a, 1 - t);
  }
  return true;
}

/**
 * Projects a 3D segment (a, b) into viewport pixel coordinates, safely clipping against camera near plane
 * for both PerspectiveCamera and OrthographicCamera.
 */
export function projectSegmentToScreen(
  a: THREE.Vector3,
  b: THREE.Vector3,
  camera: THREE.PerspectiveCamera | THREE.OrthographicCamera,
  width: number,
  height: number,
  outA: THREE.Vector2,
  outB: THREE.Vector2
): boolean {
  const viewMat = camera.matrixWorldInverse;
  const va = _vA.copy(a).applyMatrix4(viewMat);
  const vb = _vB.copy(b).applyMatrix4(viewMat);
  const isOrtho = (camera as THREE.OrthographicCamera).isOrthographicCamera === true;
  const nearZ = isOrtho ? -camera.near : -(camera.near + 0.01);

  if (va.z > nearZ && vb.z > nearZ) return false;

  if (va.z > nearZ) {
    const t = (nearZ - va.z) / (vb.z - va.z);
    va.lerp(vb, t);
  } else if (vb.z > nearZ) {
    const t = (nearZ - vb.z) / (va.z - vb.z);
    vb.lerp(va, t);
  }

  va.applyMatrix4(camera.projectionMatrix);
  vb.applyMatrix4(camera.projectionMatrix);

  outA.set((va.x * 0.5 + 0.5) * width, (-va.y * 0.5 + 0.5) * height);
  outB.set((vb.x * 0.5 + 0.5) * width, (-vb.y * 0.5 + 0.5) * height);
  return true;
}

/**
 * Returns closest point on 3D segment [a, b] to ray, and squared distance in 2D pixels from pointer.
 */
export function distanceSqPointToSegment2D(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): { distSq: number; t: number } {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) {
    const ox = px - ax;
    const oy = py - ay;
    return { distSq: ox * ox + oy * oy, t: 0 };
  }
  const t = THREE.MathUtils.clamp(((px - ax) * dx + (py - ay) * dy) / lenSq, 0, 1);
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  const ox = px - cx;
  const oy = py - cy;
  return { distSq: ox * ox + oy * oy, t };
}

// Reusable scratch vectors to avoid GC pressure during pointermove picking
const _segA = new THREE.Vector3();
const _segB = new THREE.Vector3();
const _vA = new THREE.Vector3();
const _vB = new THREE.Vector3();
const _scrA = new THREE.Vector2();
const _scrB = new THREE.Vector2();
const _ptOnRay = new THREE.Vector3();
const _ptOnSeg = new THREE.Vector3();
const _occDir = new THREE.Vector3();
const _occOrigin = new THREE.Vector3();
const _camForward = new THREE.Vector3();
const _raycaster = new THREE.Raycaster();
const _occRaycaster = new THREE.Raycaster();
const _occRay = new THREE.Ray();
const _occBoxHit = new THREE.Vector3();
const _invWorldMat = new THREE.Matrix4();
const _viewWorldMat = new THREE.Matrix4();
const _localRayOrigin = new THREE.Vector3();
const _localRayEnd = new THREE.Vector3();
const _localRayDir = new THREE.Vector3();
const _cornerVec = new THREE.Vector3();
const _clipRange: [number, number] = [0, Infinity];

const _bvhByPart = new WeakMap<TessellatedPart, TriangleBvh>();
const _edgeLocalBboxCache = new WeakMap<EdgeMeta, Float32Array>();

function isIdentityMatrix4(m: THREE.Matrix4): boolean {
  const e = m.elements;
  return (
    e[12] === 0 && e[13] === 0 && e[14] === 0 &&
    e[0] === 1 && e[5] === 1 && e[10] === 1 && e[15] === 1 &&
    e[1] === 0 && e[2] === 0 && e[3] === 0 &&
    e[4] === 0 && e[6] === 0 && e[7] === 0 &&
    e[8] === 0 && e[9] === 0 && e[11] === 0
  );
}

function getPartLocalBox(record: PartRenderRecord): THREE.Box3 {
  if (record.mesh.userData.isDeformed) {
    const geo = record.mesh.geometry;
    geo.computeBoundingBox();
    if (geo.boundingBox) {
      return geo.boundingBox;
    }
  }
  if (record.localBox) return record.localBox;
  const box = new THREE.Box3();
  const b = record.part.bbox;
  if (
    b &&
    Number.isFinite(b.min[0]) && Number.isFinite(b.min[1]) && Number.isFinite(b.min[2]) &&
    Number.isFinite(b.max[0]) && Number.isFinite(b.max[1]) && Number.isFinite(b.max[2])
  ) {
    box.min.set(b.min[0], b.min[1], b.min[2]);
    box.max.set(b.max[0], b.max[1], b.max[2]);
  } else {
    const geo = record.mesh.geometry;
    if (!geo.boundingBox) geo.computeBoundingBox();
    if (geo.boundingBox) {
      box.copy(geo.boundingBox);
    }
  }
  record.localBox = box;
  return box;
}

function getPartBvh(record: PartRenderRecord): TriangleBvh {
  if (record.bvh) return record.bvh;
  let bvh = _bvhByPart.get(record.part);
  if (!bvh) {
    bvh = getOrBuildTriangleBvh(record.part);
    _bvhByPart.set(record.part, bvh);
  }
  record.bvh = bvh;
  return bvh;
}

function getEdgeLocalBbox(edge: EdgeMeta): Float32Array | null {
  let cached = _edgeLocalBboxCache.get(edge);
  if (cached) return cached;
  const pts = edge.points;
  const vertCount = Math.floor(pts.length / 3);
  if (vertCount < 2) return null;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < vertCount; i++) {
    const o = i * 3;
    const x = pts[o];
    const y = pts[o + 1];
    const z = pts[o + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  cached = new Float32Array([minX, minY, minZ, maxX, maxY, maxZ]);
  _edgeLocalBboxCache.set(edge, cached);
  return cached;
}

/**
 * Tests whether a local-space 3D AABB `[minX..maxZ]` transformed by `viewWorldMat`
 * (`camera.matrixWorldInverse * object.matrixWorld`) projects to a 2D NDC bounding box
 * that overlaps `[ndcX ± marginNdcX, ndcY ± marginNdcY]`.
 * Conservatively returns `true` if a perspective box straddles the near clipping plane.
 */
function localAabbOverlapsPointerNdc(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
  viewWorldMat: THREE.Matrix4,
  camera: THREE.PerspectiveCamera | THREE.OrthographicCamera,
  isOrtho: boolean,
  ndcX: number,
  ndcY: number,
  marginNdcX: number,
  marginNdcY: number
): boolean {
  const nearZ = isOrtho ? -camera.near : -(camera.near + 0.01);
  const farZ = -camera.far;
  const projMat = camera.projectionMatrix;

  let projMinX = Infinity;
  let projMaxX = -Infinity;
  let projMinY = Infinity;
  let projMaxY = -Infinity;
  let behindNearCount = 0;
  let beyondFarCount = 0;

  for (let i = 0; i < 8; i++) {
    _cornerVec.set(
      (i & 1) ? maxX : minX,
      (i & 2) ? maxY : minY,
      (i & 4) ? maxZ : minZ
    );
    _cornerVec.applyMatrix4(viewWorldMat);

    if (_cornerVec.z > nearZ) {
      behindNearCount++;
      if (!isOrtho) continue;
    }
    if (isOrtho && _cornerVec.z < farZ) {
      beyondFarCount++;
    }

    _cornerVec.applyMatrix4(projMat);
    if (_cornerVec.x < projMinX) projMinX = _cornerVec.x;
    if (_cornerVec.x > projMaxX) projMaxX = _cornerVec.x;
    if (_cornerVec.y < projMinY) projMinY = _cornerVec.y;
    if (_cornerVec.y > projMaxY) projMaxY = _cornerVec.y;
  }

  if (behindNearCount === 8) return false;
  if (isOrtho && beyondFarCount === 8) return false;
  if (!isOrtho && behindNearCount > 0) return true;

  return !(
    projMaxX < ndcX - marginNdcX ||
    projMinX > ndcX + marginNdcX ||
    projMaxY < ndcY - marginNdcY ||
    projMinY > ndcY + marginNdcY
  );
}

/**
 * Clamps ray interval `[tMin, tMax]` to the kept half-space of `clipPlane`
 * (`distanceToPoint(P) >= -1e-3`). Returns `false` if completely clipped away.
 */
function clipRayInterval(
  origin: THREE.Vector3,
  dir: THREE.Vector3,
  clipPlane: THREE.Plane | null,
  tMin: number,
  tMax: number,
  outRange: [number, number]
): boolean {
  let lo = tMin;
  let hi = tMax;
  if (clipPlane) {
    const eps = 1e-3;
    const d0 = clipPlane.distanceToPoint(origin);
    const nd = clipPlane.normal.dot(dir);
    if (Math.abs(nd) < 1e-12) {
      if (d0 < -eps) return false;
    } else {
      const tPlane = (-eps - d0) / nd;
      if (nd > 0) {
        if (tPlane > lo) lo = tPlane;
      } else {
        if (tPlane < hi) hi = tPlane;
      }
    }
  }
  if (lo > hi) return false;
  outRange[0] = lo;
  outRange[1] = hi;
  return true;
}

/**
 * O(log T) BVH raycast against a part in world space, honoring non-identity `matrixWorld`
 * and optional section `clipPlane`. Returns closest valid hit distance or `Infinity`.
 */
function raycastPartBvhWorld(
  record: PartRenderRecord,
  isIdentity: boolean,
  worldOrigin: THREE.Vector3,
  worldDir: THREE.Vector3,
  tMinWorld: number,
  tMaxWorld: number,
  clipPlane: THREE.Plane | null
): number {
  if (!clipRayInterval(worldOrigin, worldDir, clipPlane, tMinWorld, tMaxWorld, _clipRange)) {
    return Infinity;
  }
  const bvh = getPartBvh(record);
  if (bvh.triCount === 0) return Infinity;

  if (isIdentity) {
    const tLo = _clipRange[0] > 0 ? _clipRange[0] - 1e-5 : -1e-6;
    const hit = bvh.raycastWall(
      worldOrigin.x,
      worldOrigin.y,
      worldOrigin.z,
      worldDir.x,
      worldDir.y,
      worldDir.z,
      tLo,
      _clipRange[1]
    );
    return hit.anyT;
  }

  _invWorldMat.copy(record.mesh.matrixWorld).invert();
  _localRayOrigin.copy(worldOrigin).applyMatrix4(_invWorldMat);
  _localRayEnd.copy(worldOrigin).add(worldDir).applyMatrix4(_invWorldMat);
  _localRayDir.copy(_localRayEnd).sub(_localRayOrigin);
  const dirScale = _localRayDir.length();
  if (dirScale < 1e-12) return Infinity;
  _localRayDir.divideScalar(dirScale);

  const tLoLocal = _clipRange[0] > 0 ? _clipRange[0] * dirScale - 1e-5 : -1e-6;
  const tHiLocal = Number.isFinite(_clipRange[1]) ? _clipRange[1] * dirScale : Infinity;

  const hit = bvh.raycastWall(
    _localRayOrigin.x,
    _localRayOrigin.y,
    _localRayOrigin.z,
    _localRayDir.x,
    _localRayDir.y,
    _localRayDir.z,
    tLoLocal,
    tHiLocal
  );
  return hit.anyT < Infinity ? hit.anyT / dirScale : Infinity;
}

export interface PickParams {
  ndc: THREE.Vector2;
  pointerPx: { x: number; y: number };
  viewportSize: { width: number; height: number };
  camera: THREE.PerspectiveCamera | THREE.OrthographicCamera;
  partRecords: PartRenderRecord[];
  displayMode: DisplayMode;
  clipPlane: THREE.Plane | null;
  edgeThresholdPx?: number;
  /** Allow picking smooth G1 tangent edges (e.g. cylinder/fillet boundaries in Measure mode) */
  includeSmoothEdges?: boolean;
  /** Alias for includeSmoothEdges when invoked from Measure mode */
  measureMode?: boolean;
}

/**
 * Performs BVH-accelerated, world-matrix-accurate CAD bidirectional picking in both Perspective
 * and Orthographic projection:
 * 0. Skips GPU-hidden parts (`!record.group.visible`) and applies fast world-AABB & 2D screen-space culls.
 * 1. Edge picking priority within ~9px screen distance (transforming edges by `group.matrixWorld`),
 *    with O(log T) BVH ray-occlusion testing so hidden back edges are ignored.
 * 2. Face picking fallback via BVH-pruned closest mesh hit -> `part.triangleFaceIds[faceIndex]` -> `FaceMeta`.
 */
export function pickEntityAtPointer(params: PickParams): SelectionTarget | null {
  const {
    ndc,
    pointerPx,
    viewportSize,
    camera,
    partRecords,
    displayMode,
    clipPlane,
    edgeThresholdPx = 9,
    includeSmoothEdges = false,
    measureMode = false,
  } = params;

  if (partRecords.length === 0 || viewportSize.width <= 0 || viewportSize.height <= 0) {
    return null;
  }

  interface PreparedRecord {
    record: PartRenderRecord;
    localBox: THREE.Box3;
    worldBox: THREE.Box3;
    isIdentity: boolean;
    isDeformed: boolean;
  }

  const preparedRecords: PreparedRecord[] = [];
  for (let i = 0; i < partRecords.length; i++) {
    const r = partRecords[i];
    if (!r.group.visible || !r.mesh.visible) continue;
    r.group.updateMatrixWorld(false);
    const localBox = getPartLocalBox(r);
    const isIdentity = isIdentityMatrix4(r.group.matrixWorld) && isIdentityMatrix4(r.mesh.matrixWorld);
    const worldBox = isIdentity
      ? localBox
      : new THREE.Box3().copy(localBox).applyMatrix4(r.mesh.matrixWorld);
    preparedRecords.push({
      record: r,
      localBox,
      worldBox,
      isIdentity,
      isDeformed: Boolean(r.mesh.userData.isDeformed),
    });
  }

  if (preparedRecords.length === 0) {
    return null;
  }

  const isOrtho = (camera as THREE.OrthographicCamera).isOrthographicCamera === true;
  camera.updateMatrixWorld();
  _camForward.set(0, 0, -1).applyQuaternion(camera.quaternion).normalize();

  // Step 1: Ray-AABB + BVH-accelerated Mesh Picking (resolves only the single winning part in Three.js)
  _raycaster.near = 0;
  _raycaster.far = Infinity;
  _raycaster.setFromCamera(ndc, camera);
  if (isOrtho) {
    // Shift ray origin to the ortho near plane so geometry behind camera.position but inside frustum is still pickable
    _raycaster.ray.origin.addScaledVector(_raycaster.ray.direction, camera.near);
  }

  interface MeshRayCandidate {
    prep: PreparedRecord;
    bvhDist: number;
  }

  const meshCandidates: MeshRayCandidate[] = [];
  let bestBvhDist = Infinity;

  for (let i = 0; i < preparedRecords.length; i++) {
    const prep = preparedRecords[i];
    if (!prep.worldBox.isEmpty() && !_raycaster.ray.intersectsBox(prep.worldBox)) {
      continue;
    }

    if (prep.isDeformed) {
      meshCandidates.push({ prep, bvhDist: 0 });
      continue;
    }

    const hitDist = raycastPartBvhWorld(
      prep.record,
      prep.isIdentity,
      _raycaster.ray.origin,
      _raycaster.ray.direction,
      0,
      bestBvhDist < Infinity ? bestBvhDist + 1e-3 : Infinity,
      clipPlane
    );
    if (hitDist < Infinity) {
      if (hitDist < bestBvhDist) {
        bestBvhDist = hitDist;
      }
      meshCandidates.push({ prep, bvhDist: hitDist });
    }
  }

  if (meshCandidates.length > 1) {
    meshCandidates.sort((a, b) => a.bvhDist - b.bvhDist);
  }

  let closestMeshHit: THREE.Intersection<THREE.Object3D> | null = null;
  let closestHitPart: TessellatedPart | null = null;

  for (let i = 0; i < meshCandidates.length; i++) {
    const cand = meshCandidates[i];
    if (closestMeshHit && cand.bvhDist > closestMeshHit.distance + 1e-3) {
      break;
    }
    const hits = _raycaster.intersectObject(cand.prep.record.mesh, false);
    for (let hIdx = 0; hIdx < hits.length; hIdx++) {
      const h = hits[hIdx];
      if (clipPlane && clipPlane.distanceToPoint(h.point) < -1e-3) {
        continue;
      }
      if (!closestMeshHit || h.distance < closestMeshHit.distance) {
        closestMeshHit = h;
        closestHitPart = cand.prep.record.part;
      }
      break;
    }
  }

  const allowPickThrough = displayMode === 'wireframe' || displayMode === 'xray';
  const allowSmoothEdges = Boolean(includeSmoothEdges || measureMode);

  // Step 2: Screen-space Edge Picking with 2D BBox Culling & World-Matrix Transforms
  const thresholdSq = edgeThresholdPx * edgeThresholdPx;
  const marginNdcX = (edgeThresholdPx / viewportSize.width) * 2 + 1e-4;
  const marginNdcY = (edgeThresholdPx / viewportSize.height) * 2 + 1e-4;

  interface EdgeCandidate {
    part: TessellatedPart;
    edge: EdgeMeta;
    distSqPx: number;
    worldDist: number;
    worldPoint: THREE.Vector3;
  }

  const edgeCandidates: EdgeCandidate[] = [];

  for (let rIdx = 0; rIdx < preparedRecords.length; rIdx++) {
    const prep = preparedRecords[rIdx];
    const { record, localBox, isIdentity } = prep;
    const part = record.part;
    if (part.edges.length === 0) continue;

    const viewWorldMat = isIdentity
      ? camera.matrixWorldInverse
      : _viewWorldMat.multiplyMatrices(camera.matrixWorldInverse, record.group.matrixWorld);

    // Part-level 2D screen-space bounding-box cull
    if (
      !localBox.isEmpty() &&
      !localAabbOverlapsPointerNdc(
        localBox.min.x,
        localBox.min.y,
        localBox.min.z,
        localBox.max.x,
        localBox.max.y,
        localBox.max.z,
        viewWorldMat,
        camera,
        isOrtho,
        ndc.x,
        ndc.y,
        marginNdcX,
        marginNdcY
      )
    ) {
      continue;
    }

    const worldMat = record.group.matrixWorld;

    for (let eIdx = 0; eIdx < part.edges.length; eIdx++) {
      const edge = part.edges[eIdx];
      // Never pick invisible cylindrical seams; only pick G1 smooth edges in Measure / includeSmoothEdges mode
      if (edge.edgeKind === 'seam') continue;
      if (edge.edgeKind === 'smooth' && !allowSmoothEdges) continue;
      const pts = edge.points;
      const vertCount = Math.floor(pts.length / 3);
      if (vertCount < 2) continue;

      // Per-edge 2D screen-space bounding-box cull before iterating segments
      if (vertCount >= 3) {
        const eb = getEdgeLocalBbox(edge);
        if (
          eb &&
          !localAabbOverlapsPointerNdc(
            eb[0],
            eb[1],
            eb[2],
            eb[3],
            eb[4],
            eb[5],
            viewWorldMat,
            camera,
            isOrtho,
            ndc.x,
            ndc.y,
            marginNdcX,
            marginNdcY
          )
        ) {
          continue;
        }
      }

      let bestSegDistSq = Infinity;
      let bestSegWorldPt: THREE.Vector3 | null = null;
      let bestSegWorldDist = Infinity;

      for (let i = 0; i < vertCount - 1; i++) {
        const ia = i * 3;
        const ib = (i + 1) * 3;
        _segA.set(pts[ia], pts[ia + 1], pts[ia + 2]);
        _segB.set(pts[ib], pts[ib + 1], pts[ib + 2]);

        if (!isIdentity) {
          _segA.applyMatrix4(worldMat);
          _segB.applyMatrix4(worldMat);
        }

        if (clipPlane && !clipSegmentAgainstPlane(_segA, _segB, clipPlane)) {
          continue;
        }

        if (
          !projectSegmentToScreen(
            _segA,
            _segB,
            camera,
            viewportSize.width,
            viewportSize.height,
            _scrA,
            _scrB
          )
        ) {
          continue;
        }

        // Fast 2D pixel AABB rejection for single segments
        const segMinX = _scrA.x < _scrB.x ? _scrA.x : _scrB.x;
        const segMaxX = _scrA.x > _scrB.x ? _scrA.x : _scrB.x;
        if (pointerPx.x < segMinX - edgeThresholdPx || pointerPx.x > segMaxX + edgeThresholdPx) {
          continue;
        }
        const segMinY = _scrA.y < _scrB.y ? _scrA.y : _scrB.y;
        const segMaxY = _scrA.y > _scrB.y ? _scrA.y : _scrB.y;
        if (pointerPx.y < segMinY - edgeThresholdPx || pointerPx.y > segMaxY + edgeThresholdPx) {
          continue;
        }

        const { distSq } = distanceSqPointToSegment2D(
          pointerPx.x,
          pointerPx.y,
          _scrA.x,
          _scrA.y,
          _scrB.x,
          _scrB.y
        );

        if (distSq <= thresholdSq && distSq < bestSegDistSq) {
          _raycaster.ray.distanceSqToSegment(_segA, _segB, _ptOnRay, _ptOnSeg);
          const worldDist = isOrtho
            ? _occDir.copy(_ptOnSeg).sub(camera.position).dot(_camForward)
            : camera.position.distanceTo(_ptOnSeg);
          bestSegDistSq = distSq;
          bestSegWorldDist = worldDist;
          if (!bestSegWorldPt) bestSegWorldPt = new THREE.Vector3();
          bestSegWorldPt.copy(_ptOnSeg);
        }
      }

      if (bestSegWorldPt !== null) {
        edgeCandidates.push({
          part,
          edge,
          distSqPx: bestSegDistSq,
          worldDist: bestSegWorldDist,
          worldPoint: bestSegWorldPt,
        });
      }
    }
  }

  if (edgeCandidates.length > 0) {
    // Sort by closeness to camera first if depth differs significantly, otherwise by pixel distance
    edgeCandidates.sort((a, b) => {
      const distDiff = Math.abs(a.distSqPx - b.distSqPx);
      if (distDiff > 9) return a.distSqPx - b.distSqPx;
      return a.worldDist - b.worldDist;
    });

    for (const cand of edgeCandidates) {
      if (!allowPickThrough) {
        let targetDist = 0;
        let occMinT = 0;
        if (isOrtho) {
          // Exact parallel orthographic occlusion ray from near plane along camera forward
          const depthAlongView = _occDir
            .copy(cand.worldPoint)
            .sub(camera.position)
            .dot(_camForward);
          targetDist = depthAlongView - camera.near;
          if (targetDist < 1e-4) continue;
          _occOrigin.copy(cand.worldPoint).addScaledVector(_camForward, -targetDist);
          _occRay.set(_occOrigin, _camForward);
          occMinT = 0;
        } else {
          // Exact perspective occlusion ray from camera position toward candidate edge point
          _occDir.copy(cand.worldPoint).sub(camera.position);
          targetDist = _occDir.length();
          if (targetDist < 1e-5) continue;
          _occDir.divideScalar(targetDist);
          _occRay.set(camera.position, _occDir);
          occMinT = camera.near;
        }

        const tol = isOrtho ? 0.5 : Math.max(0.45, targetDist * 0.012);
        const maxOccDist = targetDist - tol;
        let isOccluded = false;

        if (maxOccDist > occMinT) {
          for (let i = 0; i < preparedRecords.length; i++) {
            const prep = preparedRecords[i];
            if (!prep.worldBox.isEmpty()) {
              const boxHit = _occRay.intersectBox(prep.worldBox, _occBoxHit);
              if (!boxHit) continue;
              if (_occRay.origin.distanceTo(boxHit) >= maxOccDist) continue;
            }

            if (prep.isDeformed) {
              _occRaycaster.set(_occRay.origin, _occRay.direction);
              _occRaycaster.near = occMinT;
              _occRaycaster.far = maxOccDist;
              const occHits = _occRaycaster.intersectObject(prep.record.mesh, false);
              for (let hIdx = 0; hIdx < occHits.length; hIdx++) {
                const h = occHits[hIdx];
                if (clipPlane && clipPlane.distanceToPoint(h.point) < -1e-3) continue;
                if (h.distance < maxOccDist) {
                  isOccluded = true;
                  break;
                }
              }
            } else {
              const hitDist = raycastPartBvhWorld(
                prep.record,
                prep.isIdentity,
                _occRay.origin,
                _occRay.direction,
                occMinT,
                maxOccDist,
                clipPlane
              );
              if (hitDist < maxOccDist) {
                isOccluded = true;
              }
            }

            if (isOccluded) break;
          }
        }

        if (isOccluded) {
          continue;
        }
      }

      const hitPoint: [number, number, number] = [
        round2(cand.worldPoint.x),
        round2(cand.worldPoint.y),
        round2(cand.worldPoint.z),
      ];
      const exactSelector = `@edge(${cand.edge.index})`;
      const geometricSelector =
        'edge(near: [' +
        hitPoint[0] +
        'mm, ' +
        hitPoint[1] +
        'mm, ' +
        hitPoint[2] +
        'mm])';
      return {
        kind: 'edge',
        partId: cand.part.id,
        partName: cand.part.name,
        edge: cand.edge,
        hitPoint,
        exactSelector,
        geometricSelector,
        semanticSelector: cand.edge.semantic,
        suggestedSelector: geometricSelector,
      };
    }
  }

  // Step 3: Face Picking Fallback
  if (closestMeshHit && closestMeshHit.faceIndex != null && closestHitPart) {
    const part = closestHitPart;
    const faceId = part.triangleFaceIds[closestMeshHit.faceIndex];
    let faceMeta: FaceMeta | undefined;
    if (faceId !== undefined && faceId >= 0) {
      if (part.faces[faceId]?.index === faceId) {
        faceMeta = part.faces[faceId];
      } else {
        faceMeta = part.faces.find((f) => f.index === faceId);
      }
    }

    if (faceMeta) {
      const p = closestMeshHit.point;
      const hitPoint: [number, number, number] = [
        round2(p.x),
        round2(p.y),
        round2(p.z),
      ];
      const exactSelector = `@face(${faceMeta.index})`;
      // Always anchor face(near: ...) at the exact clicked hitPoint on the surface
      // (face centroids often float in empty space inside holes or L-brackets!)
      const geometricSelector =
        'face(near: [' +
        hitPoint[0] +
        'mm, ' +
        hitPoint[1] +
        'mm, ' +
        hitPoint[2] +
        'mm])';
      return {
        kind: 'face',
        partId: part.id,
        partName: part.name,
        face: faceMeta,
        hitPoint,
        exactSelector,
        geometricSelector,
        semanticSelector: faceMeta.semantic,
        suggestedSelector: geometricSelector,
      };
    }
  }

  return null;
}

/**
 * Recursively disposes geometries, materials, and attached textures of a Three.js object subtree.
 * Preserves shared pooled materials (`mat.userData.pooled === true`) and borrowed geometries
 * (`obj.userData.sharedGeometry === true`).
 */
export function disposeObject3D(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const meshLike = obj as THREE.Mesh;
    if (meshLike.geometry && !meshLike.userData?.sharedGeometry) {
      meshLike.geometry.dispose();
    }
    if (meshLike.material) {
      const mats = Array.isArray(meshLike.material) ? meshLike.material : [meshLike.material];
      for (const mat of mats) {
        if (mat.userData?.pooled) continue;
        for (const value of Object.values(mat)) {
          if (value instanceof THREE.Texture) {
            value.dispose();
          }
        }
        mat.dispose();
      }
    }
  });
}

/**
 * Checks if two SelectionTargets refer to the exact same entity (including multi-select sets).
 */
export function isSameSelection(
  a: SelectionTarget | null,
  b: SelectionTarget | null
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind || a.partId !== b.partId) return false;
  if (Boolean(a.isChain) !== Boolean(b.isChain)) return false;
  if (a.kind === 'face') {
    if (a.face?.index !== b.face?.index) return false;
    const ea = a.extraFaces ?? [];
    const eb = b.extraFaces ?? [];
    if (ea.length !== eb.length) return false;
    for (let i = 0; i < ea.length; i++) {
      if (ea[i].face.index !== eb[i].face.index) return false;
    }
    return true;
  }
  if (a.kind === 'edge') {
    if (a.edge?.index !== b.edge?.index) return false;
    const ea = a.extraEdges ?? [];
    const eb = b.extraEdges ?? [];
    if (ea.length !== eb.length) return false;
    for (let i = 0; i < ea.length; i++) {
      if (ea[i].edge.index !== eb[i].edge.index) return false;
    }
    return true;
  }
  return true;
}

interface SharpEdgeKinematics {
  edge: EdgeMeta;
  p0: THREE.Vector3;
  p1: THREE.Vector3;
  /** Unit tangent entering the edge from p0 (along first non-degenerate polyline segment) */
  t0: THREE.Vector3;
  /** Unit tangent exiting the edge at p1 (along last non-degenerate polyline segment) */
  t1: THREE.Vector3;
}

function extractSharpEdgeKinematics(edge: EdgeMeta): SharpEdgeKinematics | null {
  const pts = edge.points;
  const vertCount = Math.floor(pts.length / 3);
  if (vertCount < 2) return null;

  const p0 = new THREE.Vector3(pts[0], pts[1], pts[2]);
  const lastBase = (vertCount - 1) * 3;
  const p1 = new THREE.Vector3(pts[lastBase], pts[lastBase + 1], pts[lastBase + 2]);

  const t0 = new THREE.Vector3();
  let foundStart = false;
  for (let i = 1; i < vertCount; i++) {
    const idx = i * 3;
    t0.set(pts[idx] - p0.x, pts[idx + 1] - p0.y, pts[idx + 2] - p0.z);
    if (t0.lengthSq() > 1e-10) {
      t0.normalize();
      foundStart = true;
      break;
    }
  }
  if (!foundStart) return null;

  const t1 = new THREE.Vector3();
  let foundEnd = false;
  for (let i = vertCount - 2; i >= 0; i--) {
    const idx = i * 3;
    t1.set(p1.x - pts[idx], p1.y - pts[idx + 1], p1.z - pts[idx + 2]);
    if (t1.lengthSq() > 1e-10) {
      t1.normalize();
      foundEnd = true;
      break;
    }
  }
  if (!foundEnd) return null;

  return { edge, p0, p1, t0, t1 };
}

/**
 * Traverses sharp edges on `part` via BFS starting from `seedEdge`, chaining adjacent sharp edges
 * whose endpoints match within 0.15 mm and whose aligned tangents satisfy dot >= 0.94 (~20°).
 * Always returns at least `[seedEdge]`.
 */
export function findTangentEdgeChain(
  part: TessellatedPart,
  seedEdge: EdgeMeta
): EdgeMeta[] {
  if (seedEdge.edgeKind === 'seam' || seedEdge.edgeKind === 'smooth') {
    return [seedEdge];
  }

  const sharpList: SharpEdgeKinematics[] = [];
  let seedKin: SharpEdgeKinematics | null = null;

  for (const edge of part.edges) {
    if (edge.edgeKind === 'seam' || edge.edgeKind === 'smooth') continue;
    const kin = extractSharpEdgeKinematics(edge);
    if (!kin) continue;
    sharpList.push(kin);
    if (edge.index === seedEdge.index) {
      seedKin = kin;
    }
  }

  if (!seedKin) {
    return [seedEdge];
  }

  const ENDPOINT_TOL_SQ = 0.15 * 0.15;
  const MIN_TANGENT_DOT = 0.94;

  const visited = new Set<number>([seedKin.edge.index]);
  const queue: SharpEdgeKinematics[] = [seedKin];
  const result: EdgeMeta[] = [seedKin.edge];

  const canConnectTangent = (a: SharpEdgeKinematics, b: SharpEdgeKinematics): boolean => {
    // 1. a.p1 (exiting along +a.t1) -> b.p0 (entering along +b.t0)
    if (a.p1.distanceToSquared(b.p0) <= ENDPOINT_TOL_SQ && a.t1.dot(b.t0) >= MIN_TANGENT_DOT) {
      return true;
    }
    // 2. a.p1 (exiting along +a.t1) -> b.p1 (entering backwards along -b.t1)
    if (a.p1.distanceToSquared(b.p1) <= ENDPOINT_TOL_SQ && -a.t1.dot(b.t1) >= MIN_TANGENT_DOT) {
      return true;
    }
    // 3. a.p0 (exiting backwards along -a.t0) -> b.p1 (entering backwards along -b.t1)
    if (a.p0.distanceToSquared(b.p1) <= ENDPOINT_TOL_SQ && a.t0.dot(b.t1) >= MIN_TANGENT_DOT) {
      return true;
    }
    // 4. a.p0 (exiting backwards along -a.t0) -> b.p0 (entering forwards along +b.t0)
    if (a.p0.distanceToSquared(b.p0) <= ENDPOINT_TOL_SQ && -a.t0.dot(b.t0) >= MIN_TANGENT_DOT) {
      return true;
    }
    return false;
  };

  let head = 0;
  while (head < queue.length) {
    const curr = queue[head++];
    for (const candidate of sharpList) {
      if (visited.has(candidate.edge.index)) continue;
      if (canConnectTangent(curr, candidate)) {
        visited.add(candidate.edge.index);
        queue.push(candidate);
        result.push(candidate.edge);
      }
    }
  }

  return result;
}

/**
 * Formats a primary edge selector and optional Shift+Click extras into a Forma DSL selector array.
 */
export function formatMultiEdgeSelector(
  primary: string,
  extras?: ExtraEdgeSelection[]
): string {
  if (!extras || extras.length === 0) return primary;
  const trimmed = primary.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed;
  }
  return `[${[primary, ...extras.map((e) => e.geometricSelector)].join(', ')}]`;
}

/**
 * Formats a primary face selector and optional Shift+Click extras into a Forma DSL selector array.
 */
export function formatMultiFaceSelector(
  primary: string,
  extras?: ExtraFaceSelection[]
): string {
  if (!extras || extras.length === 0) return primary;
  const trimmed = primary.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed;
  }
  return `[${[primary, ...extras.map((f) => f.geometricSelector)].join(', ')}]`;
}

/**
 * Renders the bottom-right 3D Z-up orientation triad onto a crisp high-DPI canvas.
 */
export function drawOrientationTriad(
  canvas: HTMLCanvasElement,
  camera: THREE.Camera
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cssSize = 84;
  const targetPx = Math.round(cssSize * dpr);
  if (canvas.width !== targetPx || canvas.height !== targetPx) {
    canvas.width = targetPx;
    canvas.height = targetPx;
  }

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssSize, cssSize);

  const cx = cssSize / 2;
  const cy = cssSize / 2;
  const armLen = 26;

  // Subtle circular glass ring
  ctx.beginPath();
  ctx.arc(cx, cy, 37, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(13, 18, 28, 0.72)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
  ctx.lineWidth = 1;
  ctx.stroke();

  // Extract camera inverse rotation (world axes in camera space)
  const invQuat = camera.quaternion.clone().invert();

  const axes = [
    { label: 'X', vec: new THREE.Vector3(1, 0, 0), color: '#f87171', negColor: 'rgba(248, 113, 113, 0.35)' },
    { label: 'Y', vec: new THREE.Vector3(0, 1, 0), color: '#4ade80', negColor: 'rgba(74, 222, 128, 0.35)' },
    { label: 'Z', vec: new THREE.Vector3(0, 0, 1), color: '#60a5fa', negColor: 'rgba(96, 165, 250, 0.35)' },
  ];

  interface DrawItem {
    depth: number;
    x: number;
    y: number;
    label?: string;
    color: string;
    isPositive: boolean;
  }

  const items: DrawItem[] = [];
  for (const ax of axes) {
    const v = ax.vec.clone().applyQuaternion(invQuat);
    // Positive end
    items.push({
      depth: v.z,
      x: cx + v.x * armLen,
      y: cy - v.y * armLen,
      label: ax.label,
      color: ax.color,
      isPositive: true,
    });
    // Negative subtle nub
    items.push({
      depth: -v.z,
      x: cx - v.x * (armLen * 0.72),
      y: cy + v.y * (armLen * 0.72),
      color: ax.negColor,
      isPositive: false,
    });
  }

  // Painter's algorithm: farthest first (-Z in camera space is farther)
  items.sort((a, b) => a.depth - b.depth);

  for (const item of items) {
    if (item.isPositive) {
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(item.x, item.y);
      ctx.strokeStyle = item.color;
      ctx.lineWidth = 2.2;
      ctx.lineCap = 'round';
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(item.x, item.y, 7.5, 0, Math.PI * 2);
      ctx.fillStyle = item.color;
      ctx.fill();

      ctx.fillStyle = '#090d14';
      ctx.font = '700 9.5px ui-sans-serif, system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(item.label ?? '', item.x, item.y + 0.5);
    } else {
      ctx.beginPath();
      ctx.arc(item.x, item.y, 3.2, 0, Math.PI * 2);
      ctx.fillStyle = item.color;
      ctx.fill();
    }
  }

  // Center pivot dot
  ctx.beginPath();
  ctx.arc(cx, cy, 2.2, 0, Math.PI * 2);
  ctx.fillStyle = '#94a3b8';
  ctx.fill();

  ctx.restore();
}

/**
 * Builds a sleek concentric amber 3D Target Reticle anchored at a face click point (`hitPoint`)
 * and aligned flush to `face.normal`. Scaled dynamically per-frame in Viewport3D so it remains
 * crisp and readable at any zoom level.
 */
export function buildHitPointReticle(
  hitPoint: [number, number, number],
  normal: [number, number, number],
  clippingPlanes: THREE.Plane[]
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'HitPointTargetReticle';

  const normVec = new THREE.Vector3(normal[0], normal[1], normal[2]);
  if (normVec.lengthSq() < 1e-8) {
    normVec.set(0, 0, 1);
  } else {
    normVec.normalize();
  }

  const basePoint = new THREE.Vector3(hitPoint[0], hitPoint[1], hitPoint[2]);

  // Align local +Z to face normal
  const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), normVec);
  group.quaternion.copy(quat);
  group.position.copy(basePoint).addScaledVector(normVec, 0.08);

  group.userData.isHitReticle = true;
  group.userData.baseHitPoint = basePoint;
  group.userData.baseNormal = normVec;

  const sharedMatFlags = {
    transparent: true,
    side: THREE.DoubleSide,
    depthTest: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4,
    clippingPlanes,
  } as const;

  // Soft outer glow halo
  const haloGeo = new THREE.RingGeometry(0.98, 1.48, 40);
  const haloMat = new THREE.MeshBasicMaterial({
    ...sharedMatFlags,
    color: 0xf59e0b,
    opacity: 0.22,
  });
  const halo = new THREE.Mesh(haloGeo, haloMat);
  halo.renderOrder = 7;
  group.add(halo);

  // Primary crisp amber outer ring
  const outerGeo = new THREE.RingGeometry(0.78, 1.0, 44);
  const outerMat = new THREE.MeshBasicMaterial({
    ...sharedMatFlags,
    color: 0xf59e0b,
    opacity: 0.96,
  });
  const outerRing = new THREE.Mesh(outerGeo, outerMat);
  outerRing.renderOrder = 8;
  group.add(outerRing);

  // Secondary concentric inner ring
  const innerGeo = new THREE.RingGeometry(0.4, 0.5, 36);
  const innerMat = new THREE.MeshBasicMaterial({
    ...sharedMatFlags,
    color: 0xfbbf24,
    opacity: 0.78,
  });
  const innerRing = new THREE.Mesh(innerGeo, innerMat);
  innerRing.renderOrder = 8;
  group.add(innerRing);

  // Luminous center drill point dot
  const dotGeo = new THREE.CircleGeometry(0.18, 24);
  const dotMat = new THREE.MeshBasicMaterial({
    ...sharedMatFlags,
    color: 0xfef3c7,
    opacity: 0.98,
  });
  const dot = new THREE.Mesh(dotGeo, dotMat);
  dot.renderOrder = 9;
  group.add(dot);

  // Four precision crosshair ticks extending slightly past the outer ring
  const tickPts = [
    1.08, 0, 0, 1.48, 0, 0,
    -1.08, 0, 0, -1.48, 0, 0,
    0, 1.08, 0, 0, 1.48, 0,
    0, -1.08, 0, 0, -1.48, 0,
  ];
  const tickGeo = new THREE.BufferGeometry();
  tickGeo.setAttribute('position', new THREE.Float32BufferAttribute(tickPts, 3));
  const tickMat = new THREE.LineBasicMaterial({
    color: 0xfbbf24,
    transparent: true,
    opacity: 0.88,
    depthTest: true,
    depthWrite: false,
    clippingPlanes,
  });
  const ticks = new THREE.LineSegments(tickGeo, tickMat);
  ticks.renderOrder = 9;
  group.add(ticks);

  return group;
}

/**
 * Builds a clean glowing Sketch Plane Frame (translucent subtle blue rectangle,
 * subtle local 10mm grid, crisp corner brackets, and cyan/blue U/V axis lines centered at origin).
 */
export function createSketchPlaneVisual(
  plane: SketchPlane,
  bbox: THREE.Box3 | null
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'SketchPlaneVisual';

  let halfExtent = 60;
  if (bbox && !bbox.isEmpty()) {
    const size = new THREE.Vector3();
    bbox.getSize(size);
    const maxDim = Math.max(size.x, size.y, size.z);
    halfExtent = THREE.MathUtils.clamp(Math.ceil((maxDim * 0.85) / 10) * 10, 50, 220);
  }

  const fullSize = halfExtent * 2;

  // Translucent blue plane fill
  const fillGeo = new THREE.PlaneGeometry(fullSize, fullSize);
  const fillMat = new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.065,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const fillMesh = new THREE.Mesh(fillGeo, fillMat);
  fillMesh.renderOrder = 4;
  group.add(fillMesh);

  // Subtle local 10mm / 50mm sketch grid
  const minorPts: number[] = [];
  const majorPts: number[] = [];
  const step = halfExtent > 140 ? 20 : 10;
  const majorStep = 50;

  for (let t = -halfExtent + step; t <= halfExtent - step; t += step) {
    if (Math.abs(t) < 1e-4) continue;
    const isMajor = Math.abs(t % majorStep) < 1e-4;
    const arr = isMajor ? majorPts : minorPts;
    arr.push(-halfExtent, t, 0, halfExtent, t, 0);
    arr.push(t, -halfExtent, 0, t, halfExtent, 0);
  }

  if (minorPts.length > 0) {
    const minorGeo = new THREE.BufferGeometry();
    minorGeo.setAttribute('position', new THREE.Float32BufferAttribute(minorPts, 3));
    const minorMat = new THREE.LineBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.13,
      depthWrite: false,
    });
    const minorGrid = new THREE.LineSegments(minorGeo, minorMat);
    minorGrid.renderOrder = 4;
    group.add(minorGrid);
  }

  if (majorPts.length > 0) {
    const majorGeo = new THREE.BufferGeometry();
    majorGeo.setAttribute('position', new THREE.Float32BufferAttribute(majorPts, 3));
    const majorMat = new THREE.LineBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.25,
      depthWrite: false,
    });
    const majorGrid = new THREE.LineSegments(majorGeo, majorMat);
    majorGrid.renderOrder = 4;
    group.add(majorGrid);
  }

  // Glowing perimeter border frame
  const h = halfExtent;
  const borderPts = [
    -h, -h, 0,
    h, -h, 0,
    h, h, 0,
    -h, h, 0,
    -h, -h, 0,
  ];
  const borderGeo = new THREE.BufferGeometry();
  borderGeo.setAttribute('position', new THREE.Float32BufferAttribute(borderPts, 3));
  const borderMat = new THREE.LineBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.72,
    depthWrite: false,
  });
  const border = new THREE.Line(borderGeo, borderMat);
  border.renderOrder = 5;
  group.add(border);

  // Bright cyan corner L-brackets
  const cLen = Math.min(14, halfExtent * 0.18);
  const cornerPts = [
    // bottom-left
    -h, -h, 0.01, -h + cLen, -h, 0.01,
    -h, -h, 0.01, -h, -h + cLen, 0.01,
    // bottom-right
    h, -h, 0.01, h - cLen, -h, 0.01,
    h, -h, 0.01, h, -h + cLen, 0.01,
    // top-right
    h, h, 0.01, h - cLen, h, 0.01,
    h, h, 0.01, h, h - cLen, 0.01,
    // top-left
    -h, h, 0.01, -h + cLen, h, 0.01,
    -h, h, 0.01, -h, h - cLen, 0.01,
  ];
  const cornerGeo = new THREE.BufferGeometry();
  cornerGeo.setAttribute('position', new THREE.Float32BufferAttribute(cornerPts, 3));
  const cornerMat = new THREE.LineBasicMaterial({
    color: 0x7dd3fc,
    transparent: true,
    opacity: 0.95,
    depthWrite: false,
  });
  const corners = new THREE.LineSegments(cornerGeo, cornerMat);
  corners.renderOrder = 6;
  group.add(corners);

  // Crisp U & V axis lines centered at origin
  const addLine = (
    from: [number, number, number],
    to: [number, number, number],
    color: number,
    opacity: number
  ) => {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([...from, ...to], 3));
    const mat = new THREE.LineBasicMaterial({
      color,
      transparent: true,
      opacity,
      depthWrite: false,
    });
    const line = new THREE.Line(geo, mat);
    line.renderOrder = 6;
    group.add(line);
  };

  // -U and +U (cyan)
  addLine([-h, 0, 0.015], [0, 0, 0.015], 0x0284c7, 0.38);
  addLine([0, 0, 0.015], [h, 0, 0.015], 0x22d3ee, 0.94);

  // -V and +V (electric blue)
  addLine([0, -h, 0.015], [0, 0, 0.015], 0x2563eb, 0.38);
  addLine([0, 0, 0.015], [0, h, 0.015], 0x60a5fa, 0.94);

  // Subtle arrowheads on +U and +V ends
  const arrowSize = Math.max(2.2, halfExtent * 0.04);
  addLine([h, 0, 0.02], [h - arrowSize, arrowSize * 0.55, 0.02], 0x22d3ee, 0.95);
  addLine([h, 0, 0.02], [h - arrowSize, -arrowSize * 0.55, 0.02], 0x22d3ee, 0.95);
  addLine([0, h, 0.02], [arrowSize * 0.55, h - arrowSize, 0.02], 0x60a5fa, 0.95);
  addLine([0, h, 0.02], [-arrowSize * 0.55, h - arrowSize, 0.02], 0x60a5fa, 0.95);

  // Glowing origin target ring + dot
  const originR = Math.max(1.2, halfExtent * 0.024);
  const ringGeo = new THREE.RingGeometry(originR * 0.72, originR, 32);
  const ringMat = new THREE.MeshBasicMaterial({
    color: 0x7dd3fc,
    transparent: true,
    opacity: 0.92,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const originRing = new THREE.Mesh(ringGeo, ringMat);
  originRing.position.z = 0.02;
  originRing.renderOrder = 7;
  group.add(originRing);

  const dotGeo = new THREE.CircleGeometry(originR * 0.3, 20);
  const dotMat = new THREE.MeshBasicMaterial({
    color: 0xe0f2fe,
    transparent: true,
    opacity: 0.98,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const originDot = new THREE.Mesh(dotGeo, dotMat);
  originDot.position.z = 0.025;
  originDot.renderOrder = 7;
  group.add(originDot);

  // Orient local (X, Y, Z) -> world (uAxis, vAxis, normal) and lift slightly off host face
  const uVec = new THREE.Vector3(...plane.uAxis).normalize();
  const vVec = new THREE.Vector3(...plane.vAxis).normalize();
  const nVec = new THREE.Vector3(...plane.normal).normalize();
  const basis = new THREE.Matrix4().makeBasis(uVec, vVec, nVec);
  group.quaternion.setFromRotationMatrix(basis);
  group.position.set(
    plane.origin[0] + nVec.x * 0.03,
    plane.origin[1] + nVec.y * 0.03,
    plane.origin[2] + nVec.z * 0.03
  );

  return group;
}

/**
 * Computes a dead-on orthographic-like camera pose looking straight down `-plane.normal`
 * at `plane.origin`, with camera `up` cleanly aligned to `plane.vAxis` (+U right, +V up).
 */
export function computeCameraPoseForSketchPlane(
  plane: SketchPlane,
  bbox: THREE.Box3 | null,
  fovDeg: number,
  aspect: number
): SketchCameraPose {
  const target = new THREE.Vector3(...plane.origin);
  const normal = new THREE.Vector3(...plane.normal);
  if (normal.lengthSq() < 1e-8) {
    normal.set(0, 0, 1);
  } else {
    normal.normalize();
  }

  const up = new THREE.Vector3(...plane.vAxis);
  if (up.lengthSq() < 1e-8) {
    up.set(0, 1, 0);
  } else {
    up.normalize();
  }

  let radius = 48;
  if (bbox && !bbox.isEmpty()) {
    const sphere = new THREE.Sphere();
    bbox.getBoundingSphere(sphere);
    radius = Math.max(sphere.radius, 30);
  }

  const vFovRad = THREE.MathUtils.degToRad(fovDeg);
  const hFovRad = 2 * Math.atan(Math.tan(vFovRad / 2) * Math.max(aspect, 0.25));
  const limitingHalfFov = Math.min(vFovRad, hFovRad) * 0.5;

  const distance = (radius / Math.sin(limitingHalfFov)) * 1.42;
  const position = target.clone().addScaledVector(normal, distance);

  return { position, target, up };
}

/**
 * Compares two SketchPlanes geometrically so identical plane props do not restart camera animation.
 */
export function isSameSketchPlane(
  a: SketchPlane | null,
  b: SketchPlane | null
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const eps = 1e-4;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(a.origin[i] - b.origin[i]) > eps) return false;
    if (Math.abs(a.normal[i] - b.normal[i]) > eps) return false;
    if (Math.abs(a.uAxis[i] - b.uAxis[i]) > eps) return false;
    if (Math.abs(a.vAxis[i] - b.vAxis[i]) > eps) return false;
  }
  return true;
}
