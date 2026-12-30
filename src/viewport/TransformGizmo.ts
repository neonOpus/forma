import * as THREE from 'three';
import type { EdgeMeta, FaceMeta, TessellatedPart } from '../kernel/types';
import type { GizmoMode, SelectionTarget } from '../types/selection';
import {
  disposeObject3D,
  formatMultiEdgeSelector,
  round2,
  type PartRenderRecord,
} from './sceneUtils';

export type GizmoAxis = 'x' | 'y' | 'z' | 'normal' | 'edgeHandle';

export interface GizmoCommitPayload {
  kind: 'translate' | 'rotate' | 'extrude' | 'fillet' | 'chamfer';
  partName: string;
  delta?: [number, number, number];
  rotationDeg?: [number, number, number];
  pivotOrigin?: [number, number, number];
  distanceMm?: number;
  radiusMm?: number;
  faceSelector?: string;
  edgeSelector?: string;
}

export interface GizmoHudState {
  dragging: boolean;
  hoveredAxis: GizmoAxis | null;
  mode: GizmoMode;
  axis: GizmoAxis | null;
  label: string;
  deltaMm: number;
  deltaDeg?: number;
  fineSnap: boolean;
  partName: string;
  accentColor: string;
}

export interface TransformGizmoConfigureParams {
  mode: GizmoMode;
  selection: SelectionTarget | null;
  partRecords: PartRenderRecord[];
  hidden?: boolean;
}

interface AxisVisuals {
  axis: GizmoAxis;
  group: THREE.Group;
  hitMesh: THREE.Mesh;
  materials: THREE.MeshBasicMaterial[];
  lineMaterials?: THREE.LineBasicMaterial[];
  baseColor: number;
  hoverColor: number;
  cssColor: string;
  dir: THREE.Vector3;
}

interface RotateSweepVisuals {
  group: THREE.Group;
  sectorGeo: THREE.BufferGeometry;
  sectorPositions: Float32Array;
  sectorMat: THREE.MeshBasicMaterial;
  sectorMesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  startArmMat: THREE.LineBasicMaterial;
  startArm: THREE.Line<THREE.BufferGeometry, THREE.LineBasicMaterial>;
  currArmGeo: THREE.BufferGeometry;
  currArmMat: THREE.LineBasicMaterial;
  currArm: THREE.Line<THREE.BufferGeometry, THREE.LineBasicMaterial>;
}

interface ExtrudeGhostState {
  group: THREE.Group;
  capMesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  capOutline: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial>;
  wallMesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  wallGeo: THREE.BufferGeometry;
  wallPositions: Float32Array;
  sideLinesGeo: THREE.BufferGeometry;
  sideLinesPositions: Float32Array;
  sideLines: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial>;
  boundarySegs: Float32Array; // [ax, ay, az, bx, by, bz, ...]
}

interface EdgeRibbonGhostState {
  group: THREE.Group;
  tubeMesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  tubeGeo: THREE.BufferGeometry;
  tubePositions: Float32Array;
  tubeCenters: Float32Array;
  tubeOffsets: Float32Array;
  railLines: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial>;
  railGeo: THREE.BufferGeometry;
  railPositions: Float32Array;
  railCenters: Float32Array;
  railOffsets: Float32Array;
}

interface ActiveDragState {
  mode: 'translate' | 'rotate' | 'extrude' | 'fillet' | 'chamfer';
  axis: GizmoAxis;
  axisDir: THREE.Vector3;
  dragOrigin: THREE.Vector3;
  dragStartT: number;
  lastValidT: number;
  snappedDelta: number;
  fineSnap: boolean;
  partRecord: PartRenderRecord;
  baseGroupPos: THREE.Vector3;
  baseGroupQuat: THREE.Quaternion;
  selectionRoot: THREE.Group | null;
  baseSelectionPos: THREE.Vector3;
  baseSelectionQuat: THREE.Quaternion;
  baseAnchorPos: THREE.Vector3;
  face?: FaceMeta;
  faceSelector?: string;
  edgeSelector?: string;
  accentColor: string;
  // Rotate-mode plane & angle tracking
  rotPlane?: THREE.Plane;
  rotUAxis?: THREE.Vector3;
  rotVAxis?: THREE.Vector3;
  lastWrappedRad?: number;
  accumulatedRad?: number;
  useScreenTangent?: boolean;
  startNdc?: THREE.Vector2;
  screenTan2D?: THREE.Vector2;
  ringNdcRadius?: number;
}

const AXIS_COLORS = {
  x: { base: 0xf43f5e, hover: 0xfda4af, css: '#f43f5e' },
  y: { base: 0x10b981, hover: 0x6ee7b7, css: '#10b981' },
  z: { base: 0x4f8ef7, hover: 0x93c5fd, css: '#4f8ef7' },
  normal: { base: 0xf59e0b, hover: 0xfde68a, css: '#f59e0b' },
  edgeHandle: { base: 0x38bdf8, hover: 0x7dd3fc, css: '#38bdf8' },
} as const;

const EDGE_HANDLE_PALETTES = {
  fillet: {
    base: 0x38bdf8,
    hover: 0x7dd3fc,
    glow: 0x0284c7,
    rail: 0xbae6fd,
    css: '#38bdf8',
  },
  chamfer: {
    base: 0xf59e0b,
    hover: 0xfde68a,
    glow: 0xd97706,
    rail: 0xfef3c7,
    css: '#f59e0b',
  },
} as const;

const ROTATE_RING_RADIUS = 0.85;
const ROTATE_RING_TUBE = 0.024;
const ROTATE_HIT_TUBE = 0.11;
const ROTATE_SWEEP_SEGMENTS = 64;

const _raycaster = new THREE.Raycaster();
const _w0 = new THREE.Vector3();
const _upZ = new THREE.Vector3(0, 0, 1);
const _upY = new THREE.Vector3(0, 1, 0);
const _quatTmp = new THREE.Quaternion();
const _deltaVec = new THREE.Vector3();
const _hitPt = new THREE.Vector3();
const _tmpVecA = new THREE.Vector3();
const _tmpVecB = new THREE.Vector3();
const _tmpMat4 = new THREE.Matrix4();
const _triTmp = new THREE.Triangle();
const _triClosest = new THREE.Vector3();
const _edgePtA = new THREE.Vector3();
const _edgePtB = new THREE.Vector3();

type GizmoCamera = THREE.PerspectiveCamera | THREE.OrthographicCamera;

function isOrthographicCamera(camera: GizmoCamera): camera is THREE.OrthographicCamera {
  return (
    camera instanceof THREE.OrthographicCamera ||
    (camera as unknown as { isOrthographicCamera?: boolean }).isOrthographicCamera === true
  );
}

/**
 * Configures `raycaster` from NDC and camera, shifting the ray origin to the
 * orthographic near plane when using an OrthographicCamera so picking, plane
 * intersection, and axis projection work reliably across the full frustum.
 */
function setRaycasterFromCamera(
  raycaster: THREE.Raycaster,
  ndc: THREE.Vector2,
  camera: GizmoCamera
): void {
  raycaster.setFromCamera(ndc, camera);
  if (isOrthographicCamera(camera)) {
    raycaster.ray.origin.addScaledVector(raycaster.ray.direction, camera.near);
  }
}

/**
 * Computes the normalized bisector `(n1 + n2).normalize()` of the two adjacent face
 * normals meeting along `edge` at local point `anchorLocal`. Returns `null` if fewer
 * than 2 adjacent faces are found or their normals cancel (degenerate 180° edge).
 */
function computeEdgeAdjacentFaceBisector(
  part: TessellatedPart,
  edge: EdgeMeta,
  anchorLocal: [number, number, number]
): THREE.Vector3 | null {
  const triCount = Math.floor(part.indices.length / 3);
  if (triCount === 0 || part.triangleFaceIds.length !== triCount) {
    return null;
  }

  const anchor = new THREE.Vector3(anchorLocal[0], anchorLocal[1], anchorLocal[2]);

  // Compute local edge tangent from the edge polyline segment closest to anchor
  let edgeTangent: THREE.Vector3 | null = null;
  const ePts = edge.points;
  const eCount = Math.floor(ePts.length / 3);
  if (eCount >= 2) {
    let bestSegDistSq = Infinity;
    const segVec = new THREE.Vector3();
    const toAnchor = new THREE.Vector3();
    const bestTan = new THREE.Vector3();
    for (let i = 0; i < eCount - 1; i++) {
      _edgePtA.set(ePts[i * 3], ePts[i * 3 + 1], ePts[i * 3 + 2]);
      _edgePtB.set(ePts[(i + 1) * 3], ePts[(i + 1) * 3 + 1], ePts[(i + 1) * 3 + 2]);
      segVec.subVectors(_edgePtB, _edgePtA);
      const segLenSq = segVec.lengthSq();
      if (segLenSq < 1e-10) continue;
      toAnchor.subVectors(anchor, _edgePtA);
      const t = THREE.MathUtils.clamp(toAnchor.dot(segVec) / segLenSq, 0, 1);
      const px = _edgePtA.x + segVec.x * t;
      const py = _edgePtA.y + segVec.y * t;
      const pz = _edgePtA.z + segVec.z * t;
      const dSq =
        (anchor.x - px) * (anchor.x - px) +
        (anchor.y - py) * (anchor.y - py) +
        (anchor.z - pz) * (anchor.z - pz);
      if (dSq < bestSegDistSq) {
        bestSegDistSq = dSq;
        bestTan.copy(segVec).normalize();
      }
    }
    if (bestSegDistSq < Infinity && bestTan.lengthSq() > 0.5) {
      edgeTangent = bestTan;
    }
  }

  const pos = part.positions;
  const nrm = part.normals;
  const idx = part.indices;
  const hasVertNormals = nrm.length === pos.length && nrm.length > 0;
  const ax = anchor.x;
  const ay = anchor.y;
  const az = anchor.z;
  const pad = Math.max(2.0, Math.min(25.0, edge.length * 0.25));

  const closestByFace = new Map<number, { distSq: number; triIdx: number }>();

  for (let t = 0; t < triCount; t++) {
    const faceId = part.triangleFaceIds[t];
    if (faceId < 0) continue;

    const i0 = idx[t * 3] * 3;
    const i1 = idx[t * 3 + 1] * 3;
    const i2 = idx[t * 3 + 2] * 3;

    const x0 = pos[i0];
    const y0 = pos[i0 + 1];
    const z0 = pos[i0 + 2];
    const x1 = pos[i1];
    const y1 = pos[i1 + 1];
    const z1 = pos[i1 + 2];
    const x2 = pos[i2];
    const y2 = pos[i2 + 1];
    const z2 = pos[i2 + 2];

    // Fast triangle AABB reject around anchor point
    if (
      ax < Math.min(x0, x1, x2) - pad ||
      ax > Math.max(x0, x1, x2) + pad ||
      ay < Math.min(y0, y1, y2) - pad ||
      ay > Math.max(y0, y1, y2) + pad ||
      az < Math.min(z0, z1, z2) - pad ||
      az > Math.max(z0, z1, z2) + pad
    ) {
      continue;
    }

    _triTmp.a.set(x0, y0, z0);
    _triTmp.b.set(x1, y1, z1);
    _triTmp.c.set(x2, y2, z2);
    _triTmp.closestPointToPoint(anchor, _triClosest);
    const distSq = _triClosest.distanceToSquared(anchor);

    const prev = closestByFace.get(faceId);
    if (!prev || distSq < prev.distSq) {
      closestByFace.set(faceId, { distSq, triIdx: t });
    }
  }

  if (closestByFace.size < 2) return null;

  let minDistSq = Infinity;
  for (const entry of closestByFace.values()) {
    if (entry.distSq < minDistSq) minDistSq = entry.distSq;
  }

  // Only consider faces actually touching the edge near anchor (allowing chordal tessellation slack)
  const touchThresholdSq = Math.max(0.35 * 0.35, minDistSq * 9 + 0.04);

  const candidates: Array<{
    faceId: number;
    distSq: number;
    normal: THREE.Vector3;
    tangentAlign: number;
  }> = [];

  for (const [faceId, { distSq, triIdx }] of closestByFace.entries()) {
    if (distSq > touchThresholdSq) continue;

    const faceMeta =
      part.faces[faceId]?.index === faceId
        ? part.faces[faceId]
        : part.faces.find((f) => f.index === faceId);

    let faceNormal: THREE.Vector3 | null = null;
    const geom = (faceMeta?.geomType ?? '').toUpperCase();
    if (faceMeta && (geom === 'PLANE' || geom === 'PLAN')) {
      const fn = new THREE.Vector3(faceMeta.normal[0], faceMeta.normal[1], faceMeta.normal[2]);
      if (fn.lengthSq() > 1e-8) {
        faceNormal = fn.normalize();
      }
    }

    if (!faceNormal) {
      const i0 = idx[triIdx * 3] * 3;
      const i1 = idx[triIdx * 3 + 1] * 3;
      const i2 = idx[triIdx * 3 + 2] * 3;
      if (hasVertNormals) {
        const vn = new THREE.Vector3(
          nrm[i0] + nrm[i1] + nrm[i2],
          nrm[i0 + 1] + nrm[i1 + 1] + nrm[i2 + 1],
          nrm[i0 + 2] + nrm[i1 + 2] + nrm[i2 + 2]
        );
        if (vn.lengthSq() > 1e-8) {
          faceNormal = vn.normalize();
        }
      }
      if (!faceNormal) {
        _edgePtA.set(pos[i1] - pos[i0], pos[i1 + 1] - pos[i0 + 1], pos[i1 + 2] - pos[i0 + 2]);
        _edgePtB.set(pos[i2] - pos[i0], pos[i2 + 1] - pos[i0 + 1], pos[i2 + 2] - pos[i0 + 2]);
        const gn = new THREE.Vector3().crossVectors(_edgePtA, _edgePtB);
        if (gn.lengthSq() > 1e-10) {
          faceNormal = gn.normalize();
        } else if (faceMeta) {
          const fn = new THREE.Vector3(faceMeta.normal[0], faceMeta.normal[1], faceMeta.normal[2]);
          if (fn.lengthSq() > 1e-8) faceNormal = fn.normalize();
        }
      }
    }

    if (!faceNormal) continue;
    const tangentAlign = edgeTangent ? Math.abs(faceNormal.dot(edgeTangent)) : 0;
    candidates.push({ faceId, distSq, normal: faceNormal, tangentAlign });
  }

  if (candidates.length < 2) return null;

  // Prefer faces perpendicular to the edge tangent (avoids corner end-caps stealing the bisector)
  candidates.sort((a, b) => {
    const alignDiff = a.tangentAlign - b.tangentAlign;
    if (Math.abs(alignDiff) > 0.15) return alignDiff;
    return a.distSq - b.distSq;
  });

  const bisector = candidates[0].normal.clone().add(candidates[1].normal);
  if (bisector.lengthSq() < 1e-4) {
    return null;
  }
  return bisector.normalize();
}

function formatSignedMm(val: number): string {
  const clean = Math.abs(val) < 1e-6 ? 0 : val;
  const sign = clean >= 0 ? '+' : '';
  return `${sign}${clean.toFixed(1)} mm`;
}

function formatSignedDeg(val: number): string {
  const clean = Math.abs(val) < 1e-6 ? 0 : val;
  const sign = clean >= 0 ? '+' : '';
  return `${sign}${clean.toFixed(1)}°`;
}

function formatEdgeRadiusMm(val: number, fineSnap: boolean): string {
  const clean = Math.abs(val) < 1e-6 ? 0 : val;
  const hasHundredths = Math.abs(clean * 10 - Math.round(clean * 10)) > 1e-4;
  return fineSnap || hasHundredths ? clean.toFixed(2) : clean.toFixed(1);
}

function computePerpUnitVector(axisDir: THREE.Vector3): THREE.Vector3 {
  const ref = Math.abs(axisDir.z) < 0.9 ? _upZ : _upY;
  return new THREE.Vector3().crossVectors(axisDir, ref).normalize();
}

function quantKey(x: number, y: number, z: number): string {
  return `${Math.round(x * 2000)},${Math.round(y * 2000)},${Math.round(z * 2000)}`;
}

/**
 * Computes the closest parameter `t` along world line `L(t) = origin + t * axisDir`
 * to a camera ray `R(s) = ray.origin + s * ray.direction`.
 * Returns `null` when the ray is nearly parallel to the axis or intersects behind the camera.
 */
function projectRayOntoAxis(
  ray: THREE.Ray,
  origin: THREE.Vector3,
  axisDir: THREE.Vector3,
  isOrtho = false
): number | null {
  const rd = ray.direction;
  _w0.copy(origin).sub(ray.origin);

  const b = axisDir.dot(rd);
  const denom = 1 - b * b;
  if (denom < 1e-4) {
    return null;
  }

  const d = axisDir.dot(_w0);
  const e = rd.dot(_w0);
  const t = (b * e - d) / denom;
  const s = e + b * t;

  // Reject projections behind the camera near plane (ortho rays span the entire frustum)
  if (!isOrtho && s < 0.05) {
    return null;
  }

  return t;
}

/**
 * Extracts all triangles belonging to `face` and computes exact boundary loop segments
 * (outer perimeter + inner holes) for the live 3D Push/Pull translucent ghost preview.
 */
function buildExtrudeGhost(
  part: TessellatedPart,
  face: FaceMeta
): ExtrudeGhostState | null {
  const triCountTotal = Math.floor(part.indices.length / 3);
  const matchingTris: number[] = [];

  if (part.triangleFaceIds.length === triCountTotal) {
    for (let t = 0; t < triCountTotal; t++) {
      if (part.triangleFaceIds[t] === face.index) {
        matchingTris.push(t);
      }
    }
  }

  if (matchingTris.length === 0 && face.triCount > 0) {
    const end = Math.min(triCountTotal, face.triStart + face.triCount);
    for (let t = Math.max(0, face.triStart); t < end; t++) {
      matchingTris.push(t);
    }
  }

  if (matchingTris.length === 0) return null;

  const capPositions = new Float32Array(matchingTris.length * 9);
  const edgeMap = new Map<
    string,
    { count: number; ax: number; ay: number; az: number; bx: number; by: number; bz: number }
  >();

  let ptr = 0;
  for (let i = 0; i < matchingTris.length; i++) {
    const tri = matchingTris[i];
    const i0 = part.indices[tri * 3] * 3;
    const i1 = part.indices[tri * 3 + 1] * 3;
    const i2 = part.indices[tri * 3 + 2] * 3;

    const p0x = part.positions[i0];
    const p0y = part.positions[i0 + 1];
    const p0z = part.positions[i0 + 2];
    const p1x = part.positions[i1];
    const p1y = part.positions[i1 + 1];
    const p1z = part.positions[i1 + 2];
    const p2x = part.positions[i2];
    const p2y = part.positions[i2 + 1];
    const p2z = part.positions[i2 + 2];

    capPositions[ptr++] = p0x;
    capPositions[ptr++] = p0y;
    capPositions[ptr++] = p0z;
    capPositions[ptr++] = p1x;
    capPositions[ptr++] = p1y;
    capPositions[ptr++] = p1z;
    capPositions[ptr++] = p2x;
    capPositions[ptr++] = p2y;
    capPositions[ptr++] = p2z;

    const k0 = quantKey(p0x, p0y, p0z);
    const k1 = quantKey(p1x, p1y, p1z);
    const k2 = quantKey(p2x, p2y, p2z);

    const pairs: Array<[string, string, number, number, number, number, number, number]> = [
      [k0, k1, p0x, p0y, p0z, p1x, p1y, p1z],
      [k1, k2, p1x, p1y, p1z, p2x, p2y, p2z],
      [k2, k0, p2x, p2y, p2z, p0x, p0y, p0z],
    ];

    for (const [ka, kb, ax, ay, az, bx, by, bz] of pairs) {
      if (ka === kb) continue;
      const key = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
      const existing = edgeMap.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        edgeMap.set(key, { count: 1, ax, ay, az, bx, by, bz });
      }
    }
  }

  const boundaryList: number[] = [];
  for (const entry of edgeMap.values()) {
    if (entry.count === 1) {
      boundaryList.push(entry.ax, entry.ay, entry.az, entry.bx, entry.by, entry.bz);
    }
  }

  const boundarySegs = new Float32Array(boundaryList);
  const segCount = Math.floor(boundarySegs.length / 6);

  const group = new THREE.Group();
  group.name = 'ExtrudeGhostPreview';
  group.visible = false;

  // Shifted translucent cap
  const capGeo = new THREE.BufferGeometry();
  capGeo.setAttribute('position', new THREE.BufferAttribute(capPositions, 3));
  capGeo.computeVertexNormals();
  const capMat = new THREE.MeshBasicMaterial({
    color: 0xf59e0b,
    transparent: true,
    opacity: 0.3,
    side: THREE.DoubleSide,
    depthTest: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const capMesh = new THREE.Mesh(capGeo, capMat);
  capMesh.renderOrder = 10;
  capMesh.frustumCulled = false;
  group.add(capMesh);

  // Shifted bright perimeter outline of cap
  const outlineGeo = new THREE.BufferGeometry();
  outlineGeo.setAttribute('position', new THREE.BufferAttribute(boundarySegs.slice(), 3));
  const outlineMat = new THREE.LineBasicMaterial({
    color: 0xfbbf24,
    transparent: true,
    opacity: 0.96,
    depthTest: true,
    depthWrite: false,
  });
  const capOutline = new THREE.LineSegments(outlineGeo, outlineMat);
  capOutline.renderOrder = 12;
  capOutline.frustumCulled = false;
  group.add(capOutline);

  // Extruded translucent side walls (2 triangles = 6 verts = 18 floats per boundary segment)
  const wallPositions = new Float32Array(segCount * 18);
  const wallGeo = new THREE.BufferGeometry();
  wallGeo.setAttribute('position', new THREE.BufferAttribute(wallPositions, 3));
  const wallMat = new THREE.MeshBasicMaterial({
    color: 0xf59e0b,
    transparent: true,
    opacity: 0.2,
    side: THREE.DoubleSide,
    depthTest: true,
    depthWrite: false,
  });
  const wallMesh = new THREE.Mesh(wallGeo, wallMat);
  wallMesh.renderOrder = 9;
  wallMesh.frustumCulled = false;
  group.add(wallMesh);

  // Corner/side extrusion wireframe struts (sparse subtle lines at sharp corners or every segment)
  const stride = Math.max(1, Math.floor(segCount / 24));
  const strutCount = Math.ceil(segCount / stride);
  const sideLinesPositions = new Float32Array(strutCount * 6);
  const sideLinesGeo = new THREE.BufferGeometry();
  sideLinesGeo.setAttribute('position', new THREE.BufferAttribute(sideLinesPositions, 3));
  const sideLinesMat = new THREE.LineBasicMaterial({
    color: 0xfbbf24,
    transparent: true,
    opacity: 0.55,
    depthTest: true,
    depthWrite: false,
  });
  const sideLines = new THREE.LineSegments(sideLinesGeo, sideLinesMat);
  sideLines.renderOrder = 11;
  sideLines.frustumCulled = false;
  group.add(sideLines);

  return {
    group,
    capMesh,
    capOutline,
    wallMesh,
    wallGeo,
    wallPositions,
    sideLinesGeo,
    sideLinesPositions,
    sideLines,
    boundarySegs,
  };
}

/**
 * Builds a live translucent 3D cylindrical/beveled ribbon preview along every selected edge
 * polyline whose radius updates in O(V) in-place as the user drags the Fillet or Chamfer bead.
 */
function buildEdgeRibbonGhost(
  edges: EdgeMeta[],
  mode: 'fillet' | 'chamfer'
): EdgeRibbonGhostState | null {
  if (edges.length === 0) return null;

  const isChamfer = mode === 'chamfer';
  const palette = isChamfer ? EDGE_HANDLE_PALETTES.chamfer : EDGE_HANDLE_PALETTES.fillet;
  const radialSegs = isChamfer ? 4 : 14;
  const phaseOffset = isChamfer ? Math.PI / 4 : 0;

  interface CleanedPolyline {
    pts: THREE.Vector3[];
    closed: boolean;
  }

  const polylines: CleanedPolyline[] = [];
  for (const edge of edges) {
    const raw = edge.points;
    const rawCount = Math.floor(raw.length / 3);
    if (rawCount < 2) continue;

    const pts: THREE.Vector3[] = [];
    for (let i = 0; i < rawCount; i++) {
      const x = raw[i * 3];
      const y = raw[i * 3 + 1];
      const z = raw[i * 3 + 2];
      if (pts.length === 0) {
        pts.push(new THREE.Vector3(x, y, z));
      } else {
        const prev = pts[pts.length - 1];
        const dx = x - prev.x;
        const dy = y - prev.y;
        const dz = z - prev.z;
        if (dx * dx + dy * dy + dz * dz > 1e-8) {
          pts.push(new THREE.Vector3(x, y, z));
        }
      }
    }

    if (pts.length < 2) continue;
    const closed =
      pts.length >= 3 && pts[0].distanceToSquared(pts[pts.length - 1]) < 0.05 * 0.05;
    polylines.push({ pts, closed });
  }

  if (polylines.length === 0) return null;

  let totalVerts = 0;
  let totalIndices = 0;
  let totalRailVerts = 0;
  const railIndices = [
    0,
    Math.floor(radialSegs / 4),
    Math.floor(radialSegs / 2),
    Math.floor((radialSegs * 3) / 4),
  ];

  for (const pl of polylines) {
    const n = pl.pts.length;
    totalVerts += n * radialSegs + (pl.closed ? 0 : 2);
    totalIndices += (n - 1) * radialSegs * 6 + (pl.closed ? 0 : radialSegs * 6);
    totalRailVerts += railIndices.length * (n - 1) * 2;
  }

  const tubeCenters = new Float32Array(totalVerts * 3);
  const tubeOffsets = new Float32Array(totalVerts * 3);
  const tubePositions = new Float32Array(totalVerts * 3);
  const indices = new Uint32Array(totalIndices);

  const railCenters = new Float32Array(totalRailVerts * 3);
  const railOffsets = new Float32Array(totalRailVerts * 3);
  const railPositions = new Float32Array(totalRailVerts * 3);

  const cosTable = new Float32Array(radialSegs);
  const sinTable = new Float32Array(radialSegs);
  for (let j = 0; j < radialSegs; j++) {
    const theta = (j / radialSegs) * Math.PI * 2 + phaseOffset;
    cosTable[j] = Math.cos(theta);
    sinTable[j] = Math.sin(theta);
  }

  let vCursor = 0;
  let iCursor = 0;
  let rCursor = 0;

  const segTangents: THREE.Vector3[] = [];
  const vertTangents: THREE.Vector3[] = [];
  const normals: THREE.Vector3[] = [];
  const binormals: THREE.Vector3[] = [];

  for (const pl of polylines) {
    const { pts, closed } = pl;
    const n = pts.length;

    segTangents.length = n - 1;
    for (let i = 0; i < n - 1; i++) {
      segTangents[i] = new THREE.Vector3().subVectors(pts[i + 1], pts[i]).normalize();
    }

    vertTangents.length = n;
    for (let i = 0; i < n; i++) {
      if (i === 0) {
        if (closed) {
          const sum = new THREE.Vector3().addVectors(segTangents[0], segTangents[n - 2]);
          vertTangents[i] = sum.lengthSq() > 1e-6 ? sum.normalize() : segTangents[0].clone();
        } else {
          vertTangents[i] = segTangents[0].clone();
        }
      } else if (i === n - 1) {
        vertTangents[i] = closed ? vertTangents[0].clone() : segTangents[n - 2].clone();
      } else {
        const sum = new THREE.Vector3().addVectors(segTangents[i - 1], segTangents[i]);
        vertTangents[i] = sum.lengthSq() > 1e-6 ? sum.normalize() : segTangents[i].clone();
      }
    }

    // Parallel-transport smooth ring frames along the polyline
    normals.length = n;
    binormals.length = n;
    normals[0] = computePerpUnitVector(vertTangents[0]);
    binormals[0] = new THREE.Vector3().crossVectors(vertTangents[0], normals[0]).normalize();

    for (let i = 1; i < n; i++) {
      const vt = vertTangents[i];
      const prevN = normals[i - 1];
      const proj = prevN.clone().addScaledVector(vt, -prevN.dot(vt));
      const nextN = proj.lengthSq() > 1e-6 ? proj.normalize() : computePerpUnitVector(vt);
      normals[i] = nextN;
      binormals[i] = new THREE.Vector3().crossVectors(vt, nextN).normalize();
    }

    const baseVert = vCursor;
    for (let i = 0; i < n; i++) {
      const p = pts[i];
      const ni = normals[i];
      const bi = binormals[i];
      for (let j = 0; j < radialSegs; j++) {
        const c = cosTable[j];
        const s = sinTable[j];
        const o3 = vCursor * 3;
        tubeCenters[o3] = p.x;
        tubeCenters[o3 + 1] = p.y;
        tubeCenters[o3 + 2] = p.z;
        tubeOffsets[o3] = c * ni.x + s * bi.x;
        tubeOffsets[o3 + 1] = c * ni.y + s * bi.y;
        tubeOffsets[o3 + 2] = c * ni.z + s * bi.z;
        vCursor++;
      }
    }

    // Side quads between adjacent rings
    for (let i = 0; i < n - 1; i++) {
      const ringA = baseVert + i * radialSegs;
      const ringB = baseVert + (i + 1) * radialSegs;
      for (let j = 0; j < radialSegs; j++) {
        const jNext = (j + 1) % radialSegs;
        const a0 = ringA + j;
        const a1 = ringA + jNext;
        const b0 = ringB + j;
        const b1 = ringB + jNext;

        indices[iCursor++] = a0;
        indices[iCursor++] = b0;
        indices[iCursor++] = b1;

        indices[iCursor++] = a0;
        indices[iCursor++] = b1;
        indices[iCursor++] = a1;
      }
    }

    // Flat end caps for open edges
    if (!closed) {
      const startCenterIdx = vCursor;
      const pStart = pts[0];
      tubeCenters[startCenterIdx * 3] = pStart.x;
      tubeCenters[startCenterIdx * 3 + 1] = pStart.y;
      tubeCenters[startCenterIdx * 3 + 2] = pStart.z;
      vCursor++;

      const endCenterIdx = vCursor;
      const pEnd = pts[n - 1];
      tubeCenters[endCenterIdx * 3] = pEnd.x;
      tubeCenters[endCenterIdx * 3 + 1] = pEnd.y;
      tubeCenters[endCenterIdx * 3 + 2] = pEnd.z;
      vCursor++;

      const firstRing = baseVert;
      const lastRing = baseVert + (n - 1) * radialSegs;
      for (let j = 0; j < radialSegs; j++) {
        const jNext = (j + 1) % radialSegs;
        indices[iCursor++] = startCenterIdx;
        indices[iCursor++] = firstRing + jNext;
        indices[iCursor++] = firstRing + j;

        indices[iCursor++] = endCenterIdx;
        indices[iCursor++] = lastRing + j;
        indices[iCursor++] = lastRing + jNext;
      }
    }

    // Longitudinal silhouette guide rails
    for (const rj of railIndices) {
      for (let i = 0; i < n - 1; i++) {
        const va = (baseVert + i * radialSegs + rj) * 3;
        const vb = (baseVert + (i + 1) * radialSegs + rj) * 3;

        railCenters[rCursor] = tubeCenters[va];
        railCenters[rCursor + 1] = tubeCenters[va + 1];
        railCenters[rCursor + 2] = tubeCenters[va + 2];
        railOffsets[rCursor] = tubeOffsets[va];
        railOffsets[rCursor + 1] = tubeOffsets[va + 1];
        railOffsets[rCursor + 2] = tubeOffsets[va + 2];
        rCursor += 3;

        railCenters[rCursor] = tubeCenters[vb];
        railCenters[rCursor + 1] = tubeCenters[vb + 1];
        railCenters[rCursor + 2] = tubeCenters[vb + 2];
        railOffsets[rCursor] = tubeOffsets[vb];
        railOffsets[rCursor + 1] = tubeOffsets[vb + 1];
        railOffsets[rCursor + 2] = tubeOffsets[vb + 2];
        rCursor += 3;
      }
    }
  }

  const group = new THREE.Group();
  group.name = 'EdgeRibbonGhostPreview';
  group.visible = false;

  const tubeGeo = new THREE.BufferGeometry();
  tubeGeo.setAttribute('position', new THREE.BufferAttribute(tubePositions, 3));
  tubeGeo.setIndex(new THREE.BufferAttribute(indices, 1));
  const tubeMat = new THREE.MeshBasicMaterial({
    color: palette.base,
    transparent: true,
    opacity: isChamfer ? 0.34 : 0.3,
    side: THREE.DoubleSide,
    depthTest: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const tubeMesh = new THREE.Mesh(tubeGeo, tubeMat);
  tubeMesh.renderOrder = 10;
  tubeMesh.frustumCulled = false;
  group.add(tubeMesh);

  const railGeo = new THREE.BufferGeometry();
  railGeo.setAttribute('position', new THREE.BufferAttribute(railPositions, 3));
  const railMat = new THREE.LineBasicMaterial({
    color: palette.rail,
    transparent: true,
    opacity: 0.85,
    depthTest: true,
    depthWrite: false,
  });
  const railLines = new THREE.LineSegments(railGeo, railMat);
  railLines.renderOrder = 12;
  railLines.frustumCulled = false;
  group.add(railLines);

  return {
    group,
    tubeMesh,
    tubeGeo,
    tubePositions,
    tubeCenters,
    tubeOffsets,
    railLines,
    railGeo,
    railPositions,
    railCenters,
    railOffsets,
  };
}

/**
 * Clean, zero-dependency Three.js 3D Transform (Move & Rotate) & Face Push/Pull Arrow Gizmo.
 *
 * - `translate` mode (Part Move — G): 3 crisp RGB arrow shafts + cones anchored at
 *   the selected part's bounding-box center, screen-size scaled at 60fps.
 * - `rotate` mode (Part Rotate — R): 3 crisp RGB torus rings (X/Y/Z) with degree ticks,
 *   live angle sweep preview, and 5°/1° Shift snapping pivoting around part center.
 * - `extrude` mode (Face Push/Pull — E): single glowing amber bi-directional normal arrow
 *   anchored at `selection.face.centroid` with live 3D translucent extrusion ghost preview.
 */
export class TransformGizmo {
  public readonly root: THREE.Group;

  private readonly arrowsAnchor: THREE.Group;
  private readonly translateGroup: THREE.Group;
  private readonly rotateGroup: THREE.Group;
  private readonly extrudeGroup: THREE.Group;
  private readonly edgeHandleGroup: THREE.Group;
  private readonly guideLine: THREE.Line<THREE.BufferGeometry, THREE.LineBasicMaterial>;
  private readonly ghostRoot: THREE.Group;

  private readonly translateAxes: AxisVisuals[] = [];
  private readonly rotateAxes: AxisVisuals[] = [];
  private readonly rotateSweep: RotateSweepVisuals;
  private readonly extrudeAxisVisual: AxisVisuals;
  private readonly edgeHandleVisual: AxisVisuals;
  private readonly edgeHandleHitMeshes: THREE.Mesh[] = [];

  private mode: GizmoMode = 'none';
  private hidden = false;
  private targetPartRecord: PartRenderRecord | null = null;
  private targetFace: FaceMeta | null = null;
  private targetFaceSelector: string | null = null;
  private targetEdgeSelector: string | null = null;
  private targetPreviewEdges: EdgeMeta[] = [];
  private baseAnchor = new THREE.Vector3();
  private extrudeNormal = new THREE.Vector3(0, 0, 1);
  private edgePullDir = new THREE.Vector3(0, 0, 1);

  private hoveredAxis: GizmoAxis | null = null;
  private activeDrag: ActiveDragState | null = null;
  private activeGhost: ExtrudeGhostState | null = null;
  private activeEdgeGhost: EdgeRibbonGhostState | null = null;
  private pendingRotatedPartRecord: PartRenderRecord | null = null;
  private pendingSelectionReset: THREE.Group | null = null;

  constructor() {
    this.root = new THREE.Group();
    this.root.name = 'FormaTransformGizmoRoot';
    this.root.visible = false;

    // World-space containers for guide rail & extrude ghost (never screen-scaled)
    this.ghostRoot = new THREE.Group();
    this.ghostRoot.name = 'GizmoExtrudeGhostRoot';
    this.root.add(this.ghostRoot);

    const guideGeo = new THREE.BufferGeometry();
    guideGeo.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([0, 0, 0, 0, 0, 0], 3)
    );
    const guideMat = new THREE.LineBasicMaterial({
      color: 0xf59e0b,
      transparent: true,
      opacity: 0.45,
      depthTest: false,
      depthWrite: false,
    });
    this.guideLine = new THREE.Line(guideGeo, guideMat);
    this.guideLine.visible = false;
    this.guideLine.frustumCulled = false;
    this.guideLine.renderOrder = 45;
    this.root.add(this.guideLine);

    // Anchor group positioned at part center / face centroid and auto-scaled to screen size
    this.arrowsAnchor = new THREE.Group();
    this.arrowsAnchor.name = 'GizmoArrowsAnchor';
    this.root.add(this.arrowsAnchor);

    // --- 1. Translate 3-Axis RGB Gizmo ---
    this.translateGroup = new THREE.Group();
    this.translateGroup.name = 'TranslateGizmoGroup';
    this.arrowsAnchor.add(this.translateGroup);

    // Center hub sphere
    const hubGeo = new THREE.SphereGeometry(0.085, 20, 16);
    const hubMat = new THREE.MeshBasicMaterial({
      color: 0xe2e8f0,
      transparent: true,
      opacity: 0.94,
      depthTest: false,
      depthWrite: false,
    });
    const hubMesh = new THREE.Mesh(hubGeo, hubMat);
    hubMesh.renderOrder = 54;
    this.translateGroup.add(hubMesh);

    const hubCoreGeo = new THREE.SphereGeometry(0.045, 16, 12);
    const hubCoreMat = new THREE.MeshBasicMaterial({
      color: 0x0f172a,
      depthTest: false,
      depthWrite: false,
    });
    const hubCore = new THREE.Mesh(hubCoreGeo, hubCoreMat);
    hubCore.renderOrder = 55;
    this.translateGroup.add(hubCore);

    this.translateAxes.push(
      this.createTranslateAxis('x', new THREE.Vector3(1, 0, 0), AXIS_COLORS.x),
      this.createTranslateAxis('y', new THREE.Vector3(0, 1, 0), AXIS_COLORS.y),
      this.createTranslateAxis('z', new THREE.Vector3(0, 0, 1), AXIS_COLORS.z)
    );
    for (const ax of this.translateAxes) {
      this.translateGroup.add(ax.group);
    }

    // --- 2. Rotate 3-Axis RGB Torus Ring Gizmo ---
    this.rotateGroup = new THREE.Group();
    this.rotateGroup.name = 'RotateGizmoGroup';
    this.rotateGroup.visible = false;
    this.arrowsAnchor.add(this.rotateGroup);

    // Subtle center anchor sphere matching translate hub aesthetic
    const rotHubGeo = new THREE.SphereGeometry(0.075, 20, 16);
    const rotHubMat = new THREE.MeshBasicMaterial({
      color: 0xe2e8f0,
      transparent: true,
      opacity: 0.92,
      depthTest: false,
      depthWrite: false,
    });
    const rotHub = new THREE.Mesh(rotHubGeo, rotHubMat);
    rotHub.renderOrder = 54;
    this.rotateGroup.add(rotHub);

    const rotCoreGeo = new THREE.SphereGeometry(0.04, 16, 12);
    const rotCoreMat = new THREE.MeshBasicMaterial({
      color: 0x0f172a,
      depthTest: false,
      depthWrite: false,
    });
    const rotCore = new THREE.Mesh(rotCoreGeo, rotCoreMat);
    rotCore.renderOrder = 55;
    this.rotateGroup.add(rotCore);

    this.rotateAxes.push(
      this.createRotateAxis('x', new THREE.Vector3(1, 0, 0), AXIS_COLORS.x),
      this.createRotateAxis('y', new THREE.Vector3(0, 1, 0), AXIS_COLORS.y),
      this.createRotateAxis('z', new THREE.Vector3(0, 0, 1), AXIS_COLORS.z)
    );
    for (const ax of this.rotateAxes) {
      this.rotateGroup.add(ax.group);
    }

    this.rotateSweep = this.createRotateSweepVisual();
    this.rotateGroup.add(this.rotateSweep.group);

    // --- 3. Extrude Bi-Directional Face Normal Gizmo ---
    this.extrudeGroup = new THREE.Group();
    this.extrudeGroup.name = 'ExtrudeGizmoGroup';
    this.arrowsAnchor.add(this.extrudeGroup);

    this.extrudeAxisVisual = this.createExtrudeNormalArrow();
    this.extrudeGroup.add(this.extrudeAxisVisual.group);

    // --- 4. Interactive Edge Fillet / Chamfer Outward Bead Drag Handle ---
    this.edgeHandleGroup = new THREE.Group();
    this.edgeHandleGroup.name = 'EdgeHandleGizmoGroup';
    this.edgeHandleGroup.visible = false;
    this.arrowsAnchor.add(this.edgeHandleGroup);

    this.edgeHandleVisual = this.createEdgeHandleVisual();
    this.edgeHandleGroup.add(this.edgeHandleVisual.group);
  }

  private createRotateAxis(
    axis: 'x' | 'y' | 'z',
    dir: THREE.Vector3,
    palette: { base: number; hover: number; css: string }
  ): AxisVisuals {
    const group = new THREE.Group();
    group.name = `RotateAxis_${axis.toUpperCase()}`;

    // TorusGeometry defaults to the XY plane with normal +Z; rotate +Z -> dir
    const quat = new THREE.Quaternion().setFromUnitVectors(_upZ, dir);
    group.quaternion.copy(quat);

    const ringMat = new THREE.MeshBasicMaterial({
      color: palette.base,
      transparent: true,
      opacity: 0.94,
      depthTest: false,
      depthWrite: false,
    });

    const ringGeo = new THREE.TorusGeometry(ROTATE_RING_RADIUS, ROTATE_RING_TUBE, 16, 64);
    const ringMesh = new THREE.Mesh(ringGeo, ringMat);
    ringMesh.renderOrder = 51;
    group.add(ringMesh);

    // Subtle 15° degree tick marks around the inside of each ring (longer at 90° cardinals)
    const tickCount = 24;
    const tickVerts = new Float32Array(tickCount * 6);
    for (let i = 0; i < tickCount; i++) {
      const a = (i / tickCount) * Math.PI * 2;
      const isCardinal = i % 6 === 0;
      const rInner = ROTATE_RING_RADIUS - (isCardinal ? 0.085 : 0.045);
      const rOuter = ROTATE_RING_RADIUS - 0.015;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const ptr = i * 6;
      tickVerts[ptr] = ca * rInner;
      tickVerts[ptr + 1] = sa * rInner;
      tickVerts[ptr + 2] = 0;
      tickVerts[ptr + 3] = ca * rOuter;
      tickVerts[ptr + 4] = sa * rOuter;
      tickVerts[ptr + 5] = 0;
    }
    const tickGeo = new THREE.BufferGeometry();
    tickGeo.setAttribute('position', new THREE.BufferAttribute(tickVerts, 3));
    const tickMat = new THREE.LineBasicMaterial({
      color: palette.base,
      transparent: true,
      opacity: 0.42,
      depthTest: false,
      depthWrite: false,
    });
    const tickLines = new THREE.LineSegments(tickGeo, tickMat);
    tickLines.renderOrder = 50;
    group.add(tickLines);

    // Generous invisible torus hit collider for effortless mouse hovering & grabbing
    const hitGeo = new THREE.TorusGeometry(ROTATE_RING_RADIUS, ROTATE_HIT_TUBE, 12, 48);
    const hitMat = new THREE.MeshBasicMaterial({
      transparent: true,
      opacity: 0,
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
    });
    const hitMesh = new THREE.Mesh(hitGeo, hitMat);
    hitMesh.userData.gizmoAxis = axis;
    hitMesh.renderOrder = 53;
    group.add(hitMesh);

    return {
      axis,
      group,
      hitMesh,
      materials: [ringMat],
      lineMaterials: [tickMat],
      baseColor: palette.base,
      hoverColor: palette.hover,
      cssColor: palette.css,
      dir: dir.clone(),
    };
  }

  private createRotateSweepVisual(): RotateSweepVisuals {
    const group = new THREE.Group();
    group.name = 'RotateSweepPreview';
    group.visible = false;

    const sectorPositions = new Float32Array(ROTATE_SWEEP_SEGMENTS * 9);
    const sectorGeo = new THREE.BufferGeometry();
    sectorGeo.setAttribute('position', new THREE.BufferAttribute(sectorPositions, 3));
    sectorGeo.setDrawRange(0, 0);
    const sectorMat = new THREE.MeshBasicMaterial({
      color: 0x4f8ef7,
      transparent: true,
      opacity: 0.22,
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
    });
    const sectorMesh = new THREE.Mesh(sectorGeo, sectorMat);
    sectorMesh.renderOrder = 49;
    sectorMesh.frustumCulled = false;
    group.add(sectorMesh);

    // Start reference radial needle along local +X
    const startArmGeo = new THREE.BufferGeometry();
    startArmGeo.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([0.08, 0, 0, ROTATE_RING_RADIUS + 0.06, 0, 0], 3)
    );
    const startArmMat = new THREE.LineBasicMaterial({
      color: 0xe2e8f0,
      transparent: true,
      opacity: 0.68,
      depthTest: false,
      depthWrite: false,
    });
    const startArm = new THREE.Line(startArmGeo, startArmMat);
    startArm.renderOrder = 52;
    startArm.frustumCulled = false;
    group.add(startArm);

    // Live rotated angle radial needle
    const currArmGeo = new THREE.BufferGeometry();
    currArmGeo.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([0.08, 0, 0, ROTATE_RING_RADIUS + 0.1, 0, 0], 3)
    );
    const currArmMat = new THREE.LineBasicMaterial({
      color: 0x4f8ef7,
      transparent: true,
      opacity: 0.98,
      depthTest: false,
      depthWrite: false,
    });
    const currArm = new THREE.Line(currArmGeo, currArmMat);
    currArm.renderOrder = 53;
    currArm.frustumCulled = false;
    group.add(currArm);

    return {
      group,
      sectorGeo,
      sectorPositions,
      sectorMat,
      sectorMesh,
      startArmMat,
      startArm,
      currArmGeo,
      currArmMat,
      currArm,
    };
  }

  private updateRotateSweep(angleRad: number, colorHex: number): void {
    const sw = this.rotateSweep;
    sw.sectorMat.color.setHex(colorHex);
    sw.currArmMat.color.setHex(colorHex);

    const armLen = ROTATE_RING_RADIUS + 0.1;
    const armAttr = sw.currArmGeo.getAttribute('position') as THREE.BufferAttribute;
    const cEnd = Math.cos(angleRad);
    const sEnd = Math.sin(angleRad);
    armAttr.setXYZ(0, cEnd * 0.08, sEnd * 0.08, 0);
    armAttr.setXYZ(1, cEnd * armLen, sEnd * armLen, 0);
    armAttr.needsUpdate = true;

    if (Math.abs(angleRad) < 1e-4) {
      sw.sectorGeo.setDrawRange(0, 0);
      sw.sectorMesh.visible = false;
      return;
    }

    const clampedRad = THREE.MathUtils.clamp(angleRad, -Math.PI * 2, Math.PI * 2);
    const steps = Math.max(
      1,
      Math.min(
        ROTATE_SWEEP_SEGMENTS,
        Math.ceil((Math.abs(clampedRad) / (Math.PI * 2)) * ROTATE_SWEEP_SEGMENTS)
      )
    );
    const pos = sw.sectorPositions;
    const r = ROTATE_RING_RADIUS - 0.015;
    let ptr = 0;
    for (let i = 0; i < steps; i++) {
      const a0 = (i / steps) * clampedRad;
      const a1 = ((i + 1) / steps) * clampedRad;
      pos[ptr++] = 0;
      pos[ptr++] = 0;
      pos[ptr++] = 0;
      pos[ptr++] = Math.cos(a0) * r;
      pos[ptr++] = Math.sin(a0) * r;
      pos[ptr++] = 0;
      pos[ptr++] = Math.cos(a1) * r;
      pos[ptr++] = Math.sin(a1) * r;
      pos[ptr++] = 0;
    }
    (sw.sectorGeo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    sw.sectorGeo.setDrawRange(0, steps * 3);
    sw.sectorMesh.visible = true;
  }

  private createTranslateAxis(
    axis: 'x' | 'y' | 'z',
    dir: THREE.Vector3,
    palette: { base: number; hover: number; css: string }
  ): AxisVisuals {
    const group = new THREE.Group();
    group.name = `TranslateAxis_${axis.toUpperCase()}`;

    const quat = new THREE.Quaternion().setFromUnitVectors(_upY, dir);
    group.quaternion.copy(quat);

    const shaftMat = new THREE.MeshBasicMaterial({
      color: palette.base,
      transparent: true,
      opacity: 0.95,
      depthTest: false,
      depthWrite: false,
    });

    const coneMat = new THREE.MeshBasicMaterial({
      color: palette.base,
      transparent: true,
      opacity: 0.98,
      depthTest: false,
      depthWrite: false,
    });

    // Crisp shaft along local +Y from 0.08 to 0.84
    const shaftLen = 0.76;
    const shaftGeo = new THREE.CylinderGeometry(0.024, 0.024, shaftLen, 16);
    const shaft = new THREE.Mesh(shaftGeo, shaftMat);
    shaft.position.y = 0.08 + shaftLen * 0.5;
    shaft.renderOrder = 51;
    group.add(shaft);

    // Crisp cone arrowhead from 0.84 to 1.09
    const coneHeight = 0.25;
    const coneGeo = new THREE.ConeGeometry(0.074, coneHeight, 24);
    const cone = new THREE.Mesh(coneGeo, coneMat);
    cone.position.y = 0.84 + coneHeight * 0.5;
    cone.renderOrder = 52;
    group.add(cone);

    // Subtle collar ring at base of cone for high-craft metallic contrast
    const collarGeo = new THREE.CylinderGeometry(0.044, 0.044, 0.025, 16);
    const collar = new THREE.Mesh(collarGeo, shaftMat);
    collar.position.y = 0.835;
    collar.renderOrder = 52;
    group.add(collar);

    // Invisible generous hit collider cylinder for effortless grabbing
    const hitGeo = new THREE.CylinderGeometry(0.115, 0.115, 1.12, 12);
    const hitMat = new THREE.MeshBasicMaterial({
      transparent: true,
      opacity: 0,
      depthTest: false,
      depthWrite: false,
    });
    const hitMesh = new THREE.Mesh(hitGeo, hitMat);
    hitMesh.position.y = 0.58;
    hitMesh.userData.gizmoAxis = axis;
    hitMesh.renderOrder = 53;
    group.add(hitMesh);

    return {
      axis,
      group,
      hitMesh,
      materials: [shaftMat, coneMat],
      baseColor: palette.base,
      hoverColor: palette.hover,
      cssColor: palette.css,
      dir: dir.clone(),
    };
  }

  private createExtrudeNormalArrow(): AxisVisuals {
    const group = new THREE.Group();
    group.name = 'ExtrudeNormalArrow';

    const primaryMat = new THREE.MeshBasicMaterial({
      color: AXIS_COLORS.normal.base,
      transparent: true,
      opacity: 0.96,
      depthTest: false,
      depthWrite: false,
    });

    const secondaryMat = new THREE.MeshBasicMaterial({
      color: 0xd97706,
      transparent: true,
      opacity: 0.78,
      depthTest: false,
      depthWrite: false,
    });

    const ringMat = new THREE.MeshBasicMaterial({
      color: 0xfbbf24,
      transparent: true,
      opacity: 0.92,
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
    });

    // Anchor disk ring sitting flush at face centroid (local XY plane, +Z = face normal)
    const ringGeo = new THREE.RingGeometry(0.065, 0.115, 32);
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.renderOrder = 51;
    group.add(ring);

    const dotGeo = new THREE.CircleGeometry(0.042, 20);
    const dot = new THREE.Mesh(dotGeo, primaryMat);
    dot.renderOrder = 52;
    group.add(dot);

    // Primary outward pull arrow along +Z
    const outShaftLen = 0.74;
    const outShaftGeo = new THREE.CylinderGeometry(0.028, 0.028, outShaftLen, 16);
    outShaftGeo.rotateX(Math.PI / 2);
    const outShaft = new THREE.Mesh(outShaftGeo, primaryMat);
    outShaft.position.z = 0.06 + outShaftLen * 0.5;
    outShaft.renderOrder = 52;
    group.add(outShaft);

    const outConeH = 0.28;
    const outConeGeo = new THREE.ConeGeometry(0.084, outConeH, 24);
    outConeGeo.rotateX(Math.PI / 2);
    const outCone = new THREE.Mesh(outConeGeo, primaryMat);
    outCone.position.z = 0.8 + outConeH * 0.5;
    outCone.renderOrder = 53;
    group.add(outCone);

    // Secondary inward push arrow along -Z (clearly bi-directional)
    const inShaftLen = 0.36;
    const inShaftGeo = new THREE.CylinderGeometry(0.022, 0.022, inShaftLen, 16);
    inShaftGeo.rotateX(Math.PI / 2);
    const inShaft = new THREE.Mesh(inShaftGeo, secondaryMat);
    inShaft.position.z = -(0.06 + inShaftLen * 0.5);
    inShaft.renderOrder = 51;
    group.add(inShaft);

    const inConeH = 0.2;
    const inConeGeo = new THREE.ConeGeometry(0.064, inConeH, 24);
    inConeGeo.rotateX(-Math.PI / 2);
    const inCone = new THREE.Mesh(inConeGeo, secondaryMat);
    inCone.position.z = -(0.42 + inConeH * 0.5);
    inCone.renderOrder = 52;
    group.add(inCone);

    // Invisible generous hit collider spanning both directions (-0.66 to +1.14)
    const hitGeo = new THREE.CylinderGeometry(0.14, 0.14, 1.82, 12);
    hitGeo.rotateX(Math.PI / 2);
    const hitMat = new THREE.MeshBasicMaterial({
      transparent: true,
      opacity: 0,
      depthTest: false,
      depthWrite: false,
    });
    const hitMesh = new THREE.Mesh(hitGeo, hitMat);
    hitMesh.position.z = 0.24;
    hitMesh.userData.gizmoAxis = 'normal';
    hitMesh.renderOrder = 54;
    group.add(hitMesh);

    return {
      axis: 'normal',
      group,
      hitMesh,
      materials: [primaryMat, secondaryMat, ringMat],
      baseColor: AXIS_COLORS.normal.base,
      hoverColor: AXIS_COLORS.normal.hover,
      cssColor: AXIS_COLORS.normal.css,
      dir: new THREE.Vector3(0, 0, 1),
    };
  }

  private createEdgeHandleVisual(): AxisVisuals {
    const group = new THREE.Group();
    group.name = 'EdgeFilletChamferHandle';

    const palette = EDGE_HANDLE_PALETTES.fillet;

    const beadMat = new THREE.MeshBasicMaterial({
      color: palette.base,
      transparent: true,
      opacity: 0.98,
      depthTest: false,
      depthWrite: false,
    });

    const stemMat = new THREE.MeshBasicMaterial({
      color: palette.base,
      transparent: true,
      opacity: 0.9,
      depthTest: false,
      depthWrite: false,
    });

    const glowMat = new THREE.MeshBasicMaterial({
      color: palette.glow,
      transparent: true,
      opacity: 0.28,
      depthTest: false,
      depthWrite: false,
    });

    const chevronMat = new THREE.MeshBasicMaterial({
      color: palette.hover,
      transparent: true,
      opacity: 0.96,
      depthTest: false,
      depthWrite: false,
    });

    const coreMat = new THREE.MeshBasicMaterial({
      color: 0xf8fafc,
      transparent: true,
      opacity: 0.92,
      depthTest: false,
      depthWrite: false,
    });

    // Subtle edge anchor ring at local origin (0, 0, 0)
    const ringGeo = new THREE.RingGeometry(0.045, 0.075, 24);
    const ringMat = new THREE.MeshBasicMaterial({
      color: palette.base,
      transparent: true,
      opacity: 0.85,
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
    });
    const anchorRing = new THREE.Mesh(ringGeo, ringMat);
    anchorRing.renderOrder = 51;
    group.add(anchorRing);

    // Sleek outward stem along +Z
    const stemLen = 0.56;
    const stemGeo = new THREE.CylinderGeometry(0.022, 0.022, stemLen, 16);
    stemGeo.rotateX(Math.PI / 2);
    const stem = new THREE.Mesh(stemGeo, stemMat);
    stem.position.z = 0.04 + stemLen * 0.5;
    stem.renderOrder = 51;
    group.add(stem);

    // Glowing bead sphere (radius 0.12) + outer halo + crisp inner core
    const beadZ = 0.64;
    const beadGeo = new THREE.SphereGeometry(0.12, 24, 18);
    const bead = new THREE.Mesh(beadGeo, beadMat);
    bead.position.z = beadZ;
    bead.renderOrder = 53;
    group.add(bead);

    const glowGeo = new THREE.SphereGeometry(0.175, 20, 16);
    const glow = new THREE.Mesh(glowGeo, glowMat);
    glow.position.z = beadZ;
    glow.renderOrder = 52;
    group.add(glow);

    const coreGeo = new THREE.SphereGeometry(0.048, 16, 12);
    const core = new THREE.Mesh(coreGeo, coreMat);
    core.position.z = beadZ;
    core.renderOrder = 54;
    group.add(core);

    // Small chevron tip along +Z ahead of the bead
    const chevHeight = 0.17;
    const chevGeo = new THREE.ConeGeometry(0.068, chevHeight, 20);
    chevGeo.rotateX(Math.PI / 2);
    const chevron = new THREE.Mesh(chevGeo, chevronMat);
    chevron.position.z = 0.8 + chevHeight * 0.5;
    chevron.renderOrder = 53;
    group.add(chevron);

    // Generous invisible hit cylinder + bead hit sphere for effortless grabbing
    const hitCylGeo = new THREE.CylinderGeometry(0.18, 0.18, 1.08, 14);
    hitCylGeo.rotateX(Math.PI / 2);
    const hitCylMat = new THREE.MeshBasicMaterial({
      transparent: true,
      opacity: 0,
      depthTest: false,
      depthWrite: false,
    });
    const hitCyl = new THREE.Mesh(hitCylGeo, hitCylMat);
    hitCyl.position.z = 0.54;
    hitCyl.userData.gizmoAxis = 'edgeHandle';
    hitCyl.renderOrder = 55;
    group.add(hitCyl);

    const hitSphereGeo = new THREE.SphereGeometry(0.24, 14, 12);
    const hitSphereMat = new THREE.MeshBasicMaterial({
      transparent: true,
      opacity: 0,
      depthTest: false,
      depthWrite: false,
    });
    const hitSphere = new THREE.Mesh(hitSphereGeo, hitSphereMat);
    hitSphere.position.z = beadZ;
    hitSphere.userData.gizmoAxis = 'edgeHandle';
    hitSphere.renderOrder = 55;
    group.add(hitSphere);

    this.edgeHandleHitMeshes.push(hitSphere, hitCyl);

    return {
      axis: 'edgeHandle',
      group,
      hitMesh: hitSphere,
      materials: [beadMat, stemMat, glowMat, chevronMat, ringMat],
      baseColor: palette.base,
      hoverColor: palette.hover,
      cssColor: palette.css,
      dir: new THREE.Vector3(0, 0, 1),
    };
  }

  /**
   * Synchronizes the gizmo's mode, anchor, and orientation with current selection & parts.
   */
  public configure(params: TransformGizmoConfigureParams): void {
    const { mode, selection, partRecords, hidden = false } = params;

    // Never tear down a live drag mid-flight unless explicitly hidden or mode disabled
    if (this.activeDrag) {
      if (hidden || mode === 'none' || mode !== this.activeDrag.mode) {
        this.cancelDrag();
      } else {
        return;
      }
    }

    // Reset any temporary rotate preview quaternion on selectionRoot once WASM has rebuilt
    if (
      this.pendingSelectionReset &&
      (!this.pendingRotatedPartRecord ||
        !partRecords.includes(this.pendingRotatedPartRecord))
    ) {
      this.pendingSelectionReset.position.set(0, 0, 0);
      this.pendingSelectionReset.quaternion.identity();
      this.pendingSelectionReset = null;
      this.pendingRotatedPartRecord = null;
    }

    this.mode = mode;
    this.hidden = hidden;
    this.targetPartRecord = null;
    this.targetFace = null;
    this.targetFaceSelector = null;
    this.targetEdgeSelector = null;
    this.targetPreviewEdges = [];

    if (hidden || mode === 'none' || partRecords.length === 0) {
      this.root.visible = false;
      this.hoveredAxis = null;
      return;
    }

    // Resolve target PartRenderRecord
    let record: PartRenderRecord | undefined;
    if (selection) {
      record =
        partRecords.find((r) => r.part.id === selection.partId) ??
        partRecords.find((r) => r.part.name === selection.partName);
    } else if ((mode === 'translate' || mode === 'rotate') && partRecords.length === 1) {
      record = partRecords[0];
    }

    if (!record) {
      this.root.visible = false;
      this.hoveredAxis = null;
      return;
    }

    if (mode === 'translate' || mode === 'rotate') {
      const { min, max } = record.part.bbox;
      _tmpVecA
        .set(
          (min[0] + max[0]) * 0.5,
          (min[1] + max[1]) * 0.5,
          (min[2] + max[2]) * 0.5
        )
        .applyQuaternion(record.group.quaternion)
        .add(record.group.position);

      this.targetPartRecord = record;
      this.baseAnchor.copy(_tmpVecA);
      this.arrowsAnchor.position.copy(this.baseAnchor);

      this.translateGroup.visible = mode === 'translate';
      this.rotateGroup.visible = mode === 'rotate';
      this.extrudeGroup.visible = false;
      this.edgeHandleGroup.visible = false;
      this.rotateSweep.group.visible = false;
      this.root.visible = true;
      this.applyVisualHighlight();
      return;
    }

    if (mode === 'extrude') {
      if (!selection || selection.kind !== 'face' || !selection.face) {
        this.root.visible = false;
        this.hoveredAxis = null;
        return;
      }

      const freshFace =
        record.part.faces[selection.face.index]?.index === selection.face.index
          ? record.part.faces[selection.face.index]
          : record.part.faces.find((f) => f.index === selection.face!.index) ??
            selection.face;

      const normal = new THREE.Vector3(
        freshFace.normal[0],
        freshFace.normal[1],
        freshFace.normal[2]
      );
      if (normal.lengthSq() < 1e-8) {
        normal.set(0, 0, 1);
      } else {
        normal.normalize();
      }

      this.targetPartRecord = record;
      this.targetFace = freshFace;
      this.targetFaceSelector =
        selection.geometricSelector ||
        selection.exactSelector ||
        selection.suggestedSelector ||
        `@face(${freshFace.index})`;
      this.extrudeNormal.copy(normal);
      this.extrudeAxisVisual.dir.copy(normal);

      const anchorPt = selection.hitPoint ?? freshFace.centroid;
      this.baseAnchor.set(
        anchorPt[0] + record.group.position.x,
        anchorPt[1] + record.group.position.y,
        anchorPt[2] + record.group.position.z
      );
      this.arrowsAnchor.position.copy(this.baseAnchor);

      _quatTmp.setFromUnitVectors(_upZ, normal);
      this.extrudeGroup.quaternion.copy(_quatTmp);

      this.translateGroup.visible = false;
      this.rotateGroup.visible = false;
      this.extrudeGroup.visible = true;
      this.edgeHandleGroup.visible = false;
      this.root.visible = true;
      this.applyVisualHighlight();
      return;
    }

    if (mode === 'fillet' || mode === 'chamfer') {
      if (!selection || selection.kind !== 'edge' || !selection.edge) {
        this.root.visible = false;
        this.hoveredAxis = null;
        return;
      }

      const freshEdge =
        record.part.edges[selection.edge.index]?.index === selection.edge.index
          ? record.part.edges[selection.edge.index]
          : record.part.edges.find((e) => e.index === selection.edge!.index) ??
            selection.edge;

      const anchorPt = selection.hitPoint ?? freshEdge.midpoint;
      this.baseAnchor
        .set(anchorPt[0], anchorPt[1], anchorPt[2])
        .applyQuaternion(record.group.quaternion)
        .add(record.group.position);
      this.arrowsAnchor.position.copy(this.baseAnchor);

      // Prefer normalized bisector of adjacent face normals (n1 + n2).normalize()
      // so internal bores, concave pockets, and fillets pull cleanly outward into open space;
      // fall back to (edgeAnchor - partBboxCenter) when normals cancel or are unavailable.
      let outward = computeEdgeAdjacentFaceBisector(record.part, freshEdge, anchorPt);
      if (outward) {
        outward.applyQuaternion(record.group.quaternion).normalize();
      } else {
        const { min, max } = record.part.bbox;
        _tmpVecA
          .set(
            (min[0] + max[0]) * 0.5,
            (min[1] + max[1]) * 0.5,
            (min[2] + max[2]) * 0.5
          )
          .applyQuaternion(record.group.quaternion)
          .add(record.group.position);

        outward = new THREE.Vector3().subVectors(this.baseAnchor, _tmpVecA);
        if (outward.lengthSq() < 1e-6) {
          outward.set(0, 0, 1);
        } else {
          outward.normalize();
        }
      }

      this.targetPartRecord = record;
      this.targetEdgeSelector = selection.isChain
        ? selection.suggestedSelector
        : formatMultiEdgeSelector(
            selection.geometricSelector || selection.suggestedSelector,
            selection.extraEdges
          );

      const previewEdges: EdgeMeta[] = [freshEdge];
      if (selection.extraEdges && selection.extraEdges.length > 0) {
        const seen = new Set<number>([freshEdge.index]);
        for (const extra of selection.extraEdges) {
          const resolved =
            record.part.edges[extra.edge.index]?.index === extra.edge.index
              ? record.part.edges[extra.edge.index]
              : record.part.edges.find((e) => e.index === extra.edge.index) ?? extra.edge;
          if (!seen.has(resolved.index)) {
            seen.add(resolved.index);
            previewEdges.push(resolved);
          }
        }
      }
      this.targetPreviewEdges = previewEdges;

      const palette =
        mode === 'chamfer' ? EDGE_HANDLE_PALETTES.chamfer : EDGE_HANDLE_PALETTES.fillet;
      this.edgeHandleVisual.baseColor = palette.base;
      this.edgeHandleVisual.hoverColor = palette.hover;
      this.edgeHandleVisual.cssColor = palette.css;

      this.edgePullDir.copy(outward);
      this.edgeHandleVisual.dir.copy(outward);
      _quatTmp.setFromUnitVectors(_upZ, outward);
      this.edgeHandleGroup.quaternion.copy(_quatTmp);

      this.translateGroup.visible = false;
      this.rotateGroup.visible = false;
      this.extrudeGroup.visible = false;
      this.edgeHandleGroup.visible = true;
      this.root.visible = true;
      this.applyVisualHighlight();
      return;
    }

    this.root.visible = false;
  }

  /**
   * Scales arrow shafts & cones cleanly in screen space so they stay crisp & easy to grab
   * regardless of zoom level. Called every frame in Viewport3D's render loop.
   */
  public update(camera: GizmoCamera): void {
    if (!this.root.visible) return;

    let worldHeightAtAnchor: number;
    if (isOrthographicCamera(camera)) {
      worldHeightAtAnchor =
        Math.abs(camera.top - camera.bottom) / Math.max(camera.zoom, 1e-4);
    } else {
      const dist = camera.position.distanceTo(this.arrowsAnchor.position);
      const vFovRad = THREE.MathUtils.degToRad(camera.fov);
      worldHeightAtAnchor = 2 * dist * Math.tan(vFovRad * 0.5);
    }
    const scale = THREE.MathUtils.clamp(worldHeightAtAnchor * 0.135, 0.15, 2500);
    this.arrowsAnchor.scale.setScalar(scale);
  }

  public isDragging(): boolean {
    return this.activeDrag !== null;
  }

  public isHovered(): boolean {
    return this.hoveredAxis !== null;
  }

  public getHudState(): GizmoHudState | null {
    if (this.activeDrag) {
      const drag = this.activeDrag;

      if (drag.mode === 'rotate') {
        const formattedDeg = formatSignedDeg(drag.snappedDelta);
        return {
          dragging: true,
          hoveredAxis: drag.axis,
          mode: drag.mode,
          axis: drag.axis,
          label: `Rotate ${drag.axis.toUpperCase()}: ${formattedDeg}`,
          deltaMm: 0,
          deltaDeg: drag.snappedDelta,
          fineSnap: drag.fineSnap,
          partName: drag.partRecord.part.name,
          accentColor: drag.accentColor,
        };
      }

      if (drag.mode === 'fillet' || drag.mode === 'chamfer') {
        const formattedR = formatEdgeRadiusMm(drag.snappedDelta, drag.fineSnap);
        const label =
          drag.mode === 'fillet'
            ? `Fillet R: ${formattedR} mm`
            : `Chamfer D: ${formattedR} mm`;
        return {
          dragging: true,
          hoveredAxis: drag.axis,
          mode: drag.mode,
          axis: drag.axis,
          label,
          deltaMm: drag.snappedDelta,
          fineSnap: drag.fineSnap,
          partName: drag.partRecord.part.name,
          accentColor: drag.mode === 'fillet' ? '#38bdf8' : '#f59e0b',
        };
      }

      const formatted = formatSignedMm(drag.snappedDelta);
      const label =
        drag.mode === 'translate'
          ? `Δ${drag.axis.toUpperCase()}: ${formatted}`
          : `Push/Pull: ${formatted}`;

      const accentColor =
        drag.mode === 'extrude' && drag.snappedDelta < 0
          ? '#f43f5e'
          : drag.accentColor;

      return {
        dragging: true,
        hoveredAxis: drag.axis,
        mode: drag.mode,
        axis: drag.axis,
        label,
        deltaMm: drag.snappedDelta,
        fineSnap: drag.fineSnap,
        partName: drag.partRecord.part.name,
        accentColor,
      };
    }

    return null;
  }

  private getActiveHitMeshes(): THREE.Mesh[] {
    if (!this.root.visible || this.hidden) return [];
    if (this.mode === 'translate' && this.translateGroup.visible) {
      return this.translateAxes.map((a) => a.hitMesh);
    }
    if (this.mode === 'rotate' && this.rotateGroup.visible) {
      return this.rotateAxes.map((a) => a.hitMesh);
    }
    if (this.mode === 'extrude' && this.extrudeGroup.visible) {
      return [this.extrudeAxisVisual.hitMesh];
    }
    if ((this.mode === 'fillet' || this.mode === 'chamfer') && this.edgeHandleGroup.visible) {
      return this.edgeHandleHitMeshes;
    }
    return [];
  }

  private raycastGizmoAxis(
    ndc: THREE.Vector2,
    camera: GizmoCamera
  ): GizmoAxis | null {
    const hitMeshes = this.getActiveHitMeshes();
    if (hitMeshes.length === 0) return null;

    // Ensure world matrices reflect latest screen-space scaling before raycast
    this.root.updateMatrixWorld(true);
    setRaycasterFromCamera(_raycaster, ndc, camera);
    const hits = _raycaster.intersectObjects(hitMeshes, false);
    if (hits.length === 0) return null;

    const axis = hits[0].object.userData.gizmoAxis as GizmoAxis | undefined;
    return axis ?? null;
  }

  public handlePointerHover(
    ndc: THREE.Vector2,
    camera: GizmoCamera
  ): boolean {
    if (this.activeDrag) return true;
    const hitAxis = this.raycastGizmoAxis(ndc, camera);
    if (hitAxis !== this.hoveredAxis) {
      this.hoveredAxis = hitAxis;
      this.applyVisualHighlight();
    }
    return hitAxis !== null;
  }

  public clearHover(): void {
    if (this.hoveredAxis !== null) {
      this.hoveredAxis = null;
      this.applyVisualHighlight();
    }
  }

  public handlePointerDown(
    ndc: THREE.Vector2,
    camera: GizmoCamera,
    shiftKey: boolean,
    selectionRoot: THREE.Group | null = null
  ): boolean {
    if (!this.root.visible || this.hidden || !this.targetPartRecord) return false;
    if (
      this.mode !== 'translate' &&
      this.mode !== 'rotate' &&
      this.mode !== 'extrude' &&
      this.mode !== 'fillet' &&
      this.mode !== 'chamfer'
    ) {
      return false;
    }

    const hitAxis = this.raycastGizmoAxis(ndc, camera);
    if (!hitAxis) return false;

    const axisDir =
      hitAxis === 'x'
        ? new THREE.Vector3(1, 0, 0)
        : hitAxis === 'y'
          ? new THREE.Vector3(0, 1, 0)
          : hitAxis === 'z'
            ? new THREE.Vector3(0, 0, 1)
            : hitAxis === 'edgeHandle'
              ? this.edgePullDir.clone().normalize()
              : this.extrudeNormal.clone().normalize();

    const dragOrigin = this.arrowsAnchor.position.clone();
    const isOrtho = isOrthographicCamera(camera);
    setRaycasterFromCamera(_raycaster, ndc, camera);
    const palette =
      hitAxis === 'edgeHandle'
        ? this.mode === 'chamfer'
          ? EDGE_HANDLE_PALETTES.chamfer
          : EDGE_HANDLE_PALETTES.fillet
        : AXIS_COLORS[hitAxis];

    const dragState: ActiveDragState = {
      mode: this.mode,
      axis: hitAxis,
      axisDir,
      dragOrigin,
      dragStartT: 0,
      lastValidT: 0,
      snappedDelta: 0,
      fineSnap: shiftKey,
      partRecord: this.targetPartRecord,
      baseGroupPos: this.targetPartRecord.group.position.clone(),
      baseGroupQuat: this.targetPartRecord.group.quaternion.clone(),
      selectionRoot,
      baseSelectionPos: selectionRoot ? selectionRoot.position.clone() : new THREE.Vector3(),
      baseSelectionQuat: selectionRoot
        ? selectionRoot.quaternion.clone()
        : new THREE.Quaternion(),
      baseAnchorPos: dragOrigin.clone(),
      face: this.targetFace ?? undefined,
      faceSelector: this.targetFaceSelector ?? undefined,
      edgeSelector: this.targetEdgeSelector ?? undefined,
      accentColor: palette.css,
    };

    if (this.mode === 'rotate') {
      const rotPlane = new THREE.Plane().setFromNormalAndCoplanarPoint(axisDir, dragOrigin);
      const camToOrigin = isOrtho
        ? camera.getWorldDirection(_tmpVecA).normalize()
        : _tmpVecA.copy(dragOrigin).sub(camera.position);
      if (!isOrtho) {
        if (camToOrigin.lengthSq() < 1e-8) {
          camera.getWorldDirection(camToOrigin);
        }
        camToOrigin.normalize();
      }
      const viewDot = Math.abs(camToOrigin.dot(axisDir));
      const rayDot = Math.abs(_raycaster.ray.direction.dot(axisDir));

      let useScreenTangent = viewDot < 0.08 || rayDot < 0.08;
      let uAxis: THREE.Vector3 | null = null;

      if (!useScreenTangent) {
        const hit = _raycaster.ray.intersectPlane(rotPlane, _hitPt);
        if (hit) {
          const radial = _tmpVecB.copy(hit).sub(dragOrigin);
          if (radial.lengthSq() > 1e-6) {
            uAxis = radial.clone().normalize();
          } else {
            uAxis = computePerpUnitVector(axisDir);
          }
        } else {
          useScreenTangent = true;
        }
      }

      if (useScreenTangent || !uAxis) {
        useScreenTangent = true;
        // Project camera-facing direction onto the rotation plane for sweep origin
        const toCam = _tmpVecB.copy(camToOrigin).negate();
        toCam.addScaledVector(axisDir, -toCam.dot(axisDir));
        uAxis = toCam.lengthSq() > 1e-6 ? toCam.clone().normalize() : computePerpUnitVector(axisDir);

        // Front-of-ring positive right-hand rotation tangent: camToOrigin × axisDir
        const frontTangent = new THREE.Vector3().crossVectors(camToOrigin, axisDir);
        if (frontTangent.lengthSq() < 1e-8) {
          frontTangent.copy(computePerpUnitVector(axisDir));
        } else {
          frontTangent.normalize();
        }

        camera.updateMatrixWorld();
        const ringWorldRadius = ROTATE_RING_RADIUS * this.arrowsAnchor.scale.x;
        const p0 = dragOrigin.clone().project(camera);
        const p1 = dragOrigin
          .clone()
          .addScaledVector(frontTangent, Math.max(ringWorldRadius, 1e-3))
          .project(camera);
        const tan2D = new THREE.Vector2(p1.x - p0.x, p1.y - p0.y);
        const tanLen = tan2D.length();
        if (tanLen > 1e-4) {
          tan2D.divideScalar(tanLen);
          dragState.ringNdcRadius = THREE.MathUtils.clamp(tanLen, 0.05, 0.85);
        } else {
          tan2D.set(1, 0);
          dragState.ringNdcRadius = 0.25;
        }
        dragState.screenTan2D = tan2D;
        dragState.startNdc = ndc.clone();
      }

      const vAxis = new THREE.Vector3().crossVectors(axisDir, uAxis).normalize();
      dragState.rotPlane = rotPlane;
      dragState.rotUAxis = uAxis;
      dragState.rotVAxis = vAxis;
      dragState.lastWrappedRad = 0;
      dragState.accumulatedRad = 0;
      dragState.useScreenTangent = useScreenTangent;

      // Orient the live sweep preview group to the exact drag start basis [uAxis, vAxis, axisDir]
      _tmpMat4.makeBasis(uAxis, vAxis, axisDir);
      this.rotateSweep.group.quaternion.setFromRotationMatrix(_tmpMat4);
      this.updateRotateSweep(0, palette.base);
      this.rotateSweep.group.visible = true;
    } else {
      const startT = projectRayOntoAxis(_raycaster.ray, dragOrigin, axisDir, isOrtho) ?? 0;
      dragState.dragStartT = startT;
      dragState.lastValidT = startT;
    }

    this.hoveredAxis = hitAxis;
    this.activeDrag = dragState;

    // Show subtle axis guide rail
    this.updateGuideLine(dragOrigin, axisDir, palette.base);
    this.guideLine.visible = true;

    // Build live 3D translucent preview ghost (Push/Pull face or Fillet/Chamfer edge ribbon)
    this.clearGhost();
    if (this.mode === 'extrude' && this.targetFace) {
      const ghost = buildExtrudeGhost(this.targetPartRecord.part, this.targetFace);
      if (ghost) {
        ghost.group.position.copy(this.targetPartRecord.group.position);
        this.ghostRoot.add(ghost.group);
        this.activeGhost = ghost;
      }
    } else if (
      (this.mode === 'fillet' || this.mode === 'chamfer') &&
      this.targetPreviewEdges.length > 0
    ) {
      const edgeGhost = buildEdgeRibbonGhost(this.targetPreviewEdges, this.mode);
      if (edgeGhost) {
        edgeGhost.group.position.copy(this.targetPartRecord.group.position);
        edgeGhost.group.quaternion.copy(this.targetPartRecord.group.quaternion);
        this.ghostRoot.add(edgeGhost.group);
        this.activeEdgeGhost = edgeGhost;
      }
    }

    this.applyVisualHighlight();
    return true;
  }

  public handlePointerMove(
    ndc: THREE.Vector2,
    camera: GizmoCamera,
    shiftKey: boolean
  ): GizmoHudState | null {
    const drag = this.activeDrag;
    if (!drag) return null;

    const isOrtho = isOrthographicCamera(camera);

    if (drag.mode === 'rotate') {
      let rawRad = drag.accumulatedRad ?? 0;

      if (drag.useScreenTangent && drag.startNdc && drag.screenTan2D) {
        const dx = ndc.x - drag.startNdc.x;
        const dy = ndc.y - drag.startNdc.y;
        const projNdc = dx * drag.screenTan2D.x + dy * drag.screenTan2D.y;
        rawRad = projNdc / (drag.ringNdcRadius ?? 0.25);
        drag.accumulatedRad = rawRad;
      } else if (drag.rotPlane && drag.rotUAxis && drag.rotVAxis) {
        setRaycasterFromCamera(_raycaster, ndc, camera);
        if (Math.abs(_raycaster.ray.direction.dot(drag.axisDir)) >= 0.05) {
          const hit = _raycaster.ray.intersectPlane(drag.rotPlane, _hitPt);
          if (hit) {
            const radial = _tmpVecA.copy(hit).sub(drag.dragOrigin);
            if (radial.lengthSq() > 1e-6) {
              const xComp = radial.dot(drag.rotUAxis);
              const yComp = radial.dot(drag.rotVAxis);
              const currRad = Math.atan2(yComp, xComp);
              const prevRad = drag.lastWrappedRad ?? 0;
              let stepRad = currRad - prevRad;
              while (stepRad > Math.PI) stepRad -= Math.PI * 2;
              while (stepRad < -Math.PI) stepRad += Math.PI * 2;
              rawRad = (drag.accumulatedRad ?? 0) + stepRad;
              drag.accumulatedRad = rawRad;
              drag.lastWrappedRad = currRad;
            }
          }
        }
      }

      const rawDeg = THREE.MathUtils.radToDeg(rawRad);
      const stepDeg = shiftKey ? 1 : 5;
      const snappedDeg = round2(Math.round(rawDeg / stepDeg) * stepDeg);
      const snappedRad = THREE.MathUtils.degToRad(snappedDeg);

      drag.snappedDelta = snappedDeg;
      drag.fineSnap = shiftKey;

      // Rigid-body rotation preview pivoting strictly around dragOrigin (part bbox center)
      _quatTmp.setFromAxisAngle(drag.axisDir, snappedRad);

      drag.partRecord.group.quaternion.copy(_quatTmp).multiply(drag.baseGroupQuat);
      drag.partRecord.group.position
        .copy(drag.baseGroupPos)
        .sub(drag.dragOrigin)
        .applyQuaternion(_quatTmp)
        .add(drag.dragOrigin);

      if (drag.selectionRoot) {
        drag.selectionRoot.quaternion.copy(_quatTmp).multiply(drag.baseSelectionQuat);
        drag.selectionRoot.position
          .copy(drag.baseSelectionPos)
          .sub(drag.dragOrigin)
          .applyQuaternion(_quatTmp)
          .add(drag.dragOrigin);
      }

      this.updateRotateSweep(snappedRad, AXIS_COLORS[drag.axis].base);
      return this.getHudState();
    }

    setRaycasterFromCamera(_raycaster, ndc, camera);
    const t = projectRayOntoAxis(_raycaster.ray, drag.dragOrigin, drag.axisDir, isOrtho);
    if (t !== null) {
      drag.lastValidT = t;
    }

    const rawDelta = drag.lastValidT - drag.dragStartT;

    if (drag.mode === 'fillet' || drag.mode === 'chamfer') {
      const step = shiftKey ? 0.05 : 0.2;
      let radiusMm = 0;
      if (rawDelta > 0.05) {
        const snapped = round2(Math.round(rawDelta / step) * step);
        radiusMm = THREE.MathUtils.clamp(round2(snapped), 0.2, 20);
      }
      drag.snappedDelta = radiusMm;
      drag.fineSnap = shiftKey;

      _deltaVec.copy(drag.axisDir).multiplyScalar(radiusMm);
      this.arrowsAnchor.position.copy(drag.baseAnchorPos).add(_deltaVec);
      this.updateEdgeRibbonGhost(radiusMm);
      return this.getHudState();
    }

    const step = shiftKey ? 0.1 : 0.5;
    const snapped = round2(Math.round(rawDelta / step) * step);

    drag.snappedDelta = snapped;
    drag.fineSnap = shiftKey;

    _deltaVec.copy(drag.axisDir).multiplyScalar(snapped);

    if (drag.mode === 'translate') {
      drag.partRecord.group.position.copy(drag.baseGroupPos).add(_deltaVec);
      if (drag.selectionRoot) {
        drag.selectionRoot.position.copy(drag.baseSelectionPos).add(_deltaVec);
      }
      this.arrowsAnchor.position.copy(drag.baseAnchorPos).add(_deltaVec);
    } else if (drag.mode === 'extrude') {
      // Slide arrow tip along the face normal right with the extruded cap
      this.arrowsAnchor.position.copy(drag.baseAnchorPos).add(_deltaVec);
      this.updateExtrudeGhost(drag.axisDir, snapped);
    }

    return this.getHudState();
  }

  public handlePointerUp(): { commit: GizmoCommitPayload | null } {
    const drag = this.activeDrag;
    if (!drag) return { commit: null };

    const deltaVal = round2(drag.snappedDelta);
    let commit: GizmoCommitPayload | null = null;

    if (Math.abs(deltaVal) > 1e-4) {
      if (drag.mode === 'translate') {
        const dx = drag.axis === 'x' ? deltaVal : 0;
        const dy = drag.axis === 'y' ? deltaVal : 0;
        const dz = drag.axis === 'z' ? deltaVal : 0;
        commit = {
          kind: 'translate',
          partName: drag.partRecord.part.name,
          delta: [dx, dy, dz],
        };
        // Update baseAnchor so gizmo stays seated on the shifted part until WASM rebuilds
        this.baseAnchor.copy(this.arrowsAnchor.position);
      } else if (drag.mode === 'rotate') {
        const rx = drag.axis === 'x' ? deltaVal : 0;
        const ry = drag.axis === 'y' ? deltaVal : 0;
        const rz = drag.axis === 'z' ? deltaVal : 0;
        commit = {
          kind: 'rotate',
          partName: drag.partRecord.part.name,
          rotationDeg: [rx, ry, rz],
          pivotOrigin: [
            round2(drag.dragOrigin.x),
            round2(drag.dragOrigin.y),
            round2(drag.dragOrigin.z),
          ],
        };
        // Hold preview smoothly while WASM rebuilds, then reset selectionRoot in configure()
        this.pendingRotatedPartRecord = drag.partRecord;
        this.pendingSelectionReset = drag.selectionRoot;
      } else if (drag.mode === 'fillet' || drag.mode === 'chamfer') {
        if (deltaVal >= 0.2 && drag.edgeSelector) {
          commit = {
            kind: drag.mode,
            partName: drag.partRecord.part.name,
            edgeSelector: drag.edgeSelector,
            radiusMm: deltaVal,
          };
        }
        // Return handle cleanly to the edge anchor while WASM rebuilds
        this.arrowsAnchor.position.copy(drag.baseAnchorPos);
      } else {
        commit = {
          kind: 'extrude',
          partName: drag.partRecord.part.name,
          faceSelector: drag.faceSelector,
          distanceMm: deltaVal,
        };
        // Return arrow to face centroid cleanly while WASM rebuilds the extruded solid
        this.arrowsAnchor.position.copy(drag.baseAnchorPos);
      }
    } else {
      // Zero-delta click: snap back to exact base position & orientation
      drag.partRecord.group.position.copy(drag.baseGroupPos);
      drag.partRecord.group.quaternion.copy(drag.baseGroupQuat);
      if (drag.selectionRoot) {
        drag.selectionRoot.position.copy(drag.baseSelectionPos);
        drag.selectionRoot.quaternion.copy(drag.baseSelectionQuat);
      }
      this.arrowsAnchor.position.copy(drag.baseAnchorPos);
    }

    this.activeDrag = null;
    this.guideLine.visible = false;
    this.rotateSweep.group.visible = false;
    this.clearGhost();
    this.applyVisualHighlight();

    return { commit };
  }

  public cancelDrag(): void {
    const drag = this.activeDrag;
    if (!drag) return;

    drag.partRecord.group.position.copy(drag.baseGroupPos);
    drag.partRecord.group.quaternion.copy(drag.baseGroupQuat);
    if (drag.selectionRoot) {
      drag.selectionRoot.position.copy(drag.baseSelectionPos);
      drag.selectionRoot.quaternion.copy(drag.baseSelectionQuat);
    }
    this.arrowsAnchor.position.copy(drag.baseAnchorPos);

    this.activeDrag = null;
    this.guideLine.visible = false;
    this.rotateSweep.group.visible = false;
    this.clearGhost();
    this.applyVisualHighlight();
  }

  private updateGuideLine(
    origin: THREE.Vector3,
    axisDir: THREE.Vector3,
    colorHex: number
  ): void {
    const extent = 1200;
    const posAttr = this.guideLine.geometry.getAttribute(
      'position'
    ) as THREE.BufferAttribute;
    posAttr.setXYZ(
      0,
      origin.x - axisDir.x * extent,
      origin.y - axisDir.y * extent,
      origin.z - axisDir.z * extent
    );
    posAttr.setXYZ(
      1,
      origin.x + axisDir.x * extent,
      origin.y + axisDir.y * extent,
      origin.z + axisDir.z * extent
    );
    posAttr.needsUpdate = true;
    this.guideLine.material.color.setHex(colorHex);
  }

  private updateExtrudeGhost(normal: THREE.Vector3, distanceMm: number): void {
    const ghost = this.activeGhost;
    if (!ghost) return;

    if (Math.abs(distanceMm) < 1e-4) {
      ghost.group.visible = false;
      return;
    }

    ghost.group.visible = true;

    const isNegative = distanceMm < 0;
    const fillHex = isNegative ? 0xf43f5e : 0xf59e0b;
    const edgeHex = isNegative ? 0xfb7185 : 0xfbbf24;

    ghost.capMesh.material.color.setHex(fillHex);
    ghost.wallMesh.material.color.setHex(fillHex);
    ghost.capOutline.material.color.setHex(edgeHex);
    ghost.sideLines.material.color.setHex(edgeHex);
    this.guideLine.material.color.setHex(fillHex);

    const ox = normal.x * distanceMm;
    const oy = normal.y * distanceMm;
    const oz = normal.z * distanceMm;

    // Shift cap & cap outline with O(1) transform
    ghost.capMesh.position.set(ox, oy, oz);
    ghost.capOutline.position.set(ox, oy, oz);

    // Update extruded boundary side-wall quads in-place
    const segs = ghost.boundarySegs;
    const segCount = Math.floor(segs.length / 6);
    const wPos = ghost.wallPositions;

    let wPtr = 0;
    for (let i = 0; i < segCount; i++) {
      const si = i * 6;
      const ax = segs[si];
      const ay = segs[si + 1];
      const az = segs[si + 2];
      const bx = segs[si + 3];
      const by = segs[si + 4];
      const bz = segs[si + 5];

      const a2x = ax + ox;
      const a2y = ay + oy;
      const a2z = az + oz;
      const b2x = bx + ox;
      const b2y = by + oy;
      const b2z = bz + oz;

      // Tri 1: a -> b -> b2
      wPos[wPtr++] = ax;
      wPos[wPtr++] = ay;
      wPos[wPtr++] = az;
      wPos[wPtr++] = bx;
      wPos[wPtr++] = by;
      wPos[wPtr++] = bz;
      wPos[wPtr++] = b2x;
      wPos[wPtr++] = b2y;
      wPos[wPtr++] = b2z;

      // Tri 2: a -> b2 -> a2
      wPos[wPtr++] = ax;
      wPos[wPtr++] = ay;
      wPos[wPtr++] = az;
      wPos[wPtr++] = b2x;
      wPos[wPtr++] = b2y;
      wPos[wPtr++] = b2z;
      wPos[wPtr++] = a2x;
      wPos[wPtr++] = a2y;
      wPos[wPtr++] = a2z;
    }

    (ghost.wallGeo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;

    // Update sparse vertical extrusion edge struts
    const stride = Math.max(1, Math.floor(segCount / 24));
    const sPos = ghost.sideLinesPositions;
    let sPtr = 0;
    for (let i = 0; i < segCount && sPtr + 5 < sPos.length; i += stride) {
      const si = i * 6;
      const ax = segs[si];
      const ay = segs[si + 1];
      const az = segs[si + 2];
      sPos[sPtr++] = ax;
      sPos[sPtr++] = ay;
      sPos[sPtr++] = az;
      sPos[sPtr++] = ax + ox;
      sPos[sPtr++] = ay + oy;
      sPos[sPtr++] = az + oz;
    }
    (ghost.sideLinesGeo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
  }

  private updateEdgeRibbonGhost(radiusMm: number): void {
    const ghost = this.activeEdgeGhost;
    if (!ghost) return;

    if (radiusMm < 0.05) {
      ghost.group.visible = false;
      return;
    }

    ghost.group.visible = true;

    const tPos = ghost.tubePositions;
    const tCtr = ghost.tubeCenters;
    const tOff = ghost.tubeOffsets;
    for (let i = 0; i < tPos.length; i++) {
      tPos[i] = tCtr[i] + tOff[i] * radiusMm;
    }
    (ghost.tubeGeo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;

    const rPos = ghost.railPositions;
    const rCtr = ghost.railCenters;
    const rOff = ghost.railOffsets;
    for (let i = 0; i < rPos.length; i++) {
      rPos[i] = rCtr[i] + rOff[i] * radiusMm;
    }
    (ghost.railGeo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
  }

  private clearGhost(): void {
    if (this.activeGhost) {
      disposeObject3D(this.activeGhost.group);
      this.activeGhost = null;
    }
    if (this.activeEdgeGhost) {
      disposeObject3D(this.activeEdgeGhost.group);
      this.activeEdgeGhost = null;
    }
    this.ghostRoot.clear();
  }

  private applyVisualHighlight(): void {
    const draggingAxis = this.activeDrag?.axis ?? null;
    const focusAxis = draggingAxis ?? this.hoveredAxis;

    // Translate 3-axis visuals
    for (const ax of this.translateAxes) {
      const isFocused = focusAxis === ax.axis;
      const isDimmed = draggingAxis !== null && draggingAxis !== ax.axis;

      for (const mat of ax.materials) {
        mat.color.setHex(isFocused ? ax.hoverColor : ax.baseColor);
        mat.opacity = isDimmed ? 0.28 : isFocused ? 1.0 : 0.94;
      }
      ax.group.scale.setScalar(isFocused ? 1.08 : 1.0);
    }

    // Rotate 3-axis ring visuals
    for (const ax of this.rotateAxes) {
      const isFocused = focusAxis === ax.axis;
      const isDimmed = draggingAxis !== null && draggingAxis !== ax.axis;

      for (const mat of ax.materials) {
        mat.color.setHex(isFocused ? ax.hoverColor : ax.baseColor);
        mat.opacity = isDimmed ? 0.22 : isFocused ? 1.0 : 0.94;
      }
      if (ax.lineMaterials) {
        for (const lmat of ax.lineMaterials) {
          lmat.color.setHex(isFocused ? ax.hoverColor : ax.baseColor);
          lmat.opacity = isDimmed ? 0.14 : isFocused ? 0.85 : 0.42;
        }
      }
      ax.group.scale.setScalar(isFocused ? 1.04 : 1.0);
    }

    // Extrude normal arrow visuals
    const isExtFocused = focusAxis === 'normal';
    const [primaryMat, secondaryMat, ringMat] = this.extrudeAxisVisual.materials;
    primaryMat.color.setHex(
      isExtFocused ? this.extrudeAxisVisual.hoverColor : this.extrudeAxisVisual.baseColor
    );
    primaryMat.opacity = isExtFocused ? 1.0 : 0.96;
    secondaryMat.color.setHex(isExtFocused ? 0xfbbf24 : 0xd97706);
    secondaryMat.opacity = isExtFocused ? 0.92 : 0.78;
    ringMat.color.setHex(isExtFocused ? 0xfef3c7 : 0xfbbf24);
    this.extrudeAxisVisual.group.scale.setScalar(isExtFocused ? 1.08 : 1.0);

    // Edge Fillet / Chamfer drag bead handle visuals
    const isEdgeFocused = focusAxis === 'edgeHandle';
    const edgePalette =
      this.mode === 'chamfer' ? EDGE_HANDLE_PALETTES.chamfer : EDGE_HANDLE_PALETTES.fillet;
    const [beadMat, stemMat, glowMat, chevronMat, anchorRingMat] =
      this.edgeHandleVisual.materials;
    beadMat.color.setHex(isEdgeFocused ? edgePalette.hover : edgePalette.base);
    beadMat.opacity = isEdgeFocused ? 1.0 : 0.96;
    stemMat.color.setHex(isEdgeFocused ? edgePalette.hover : edgePalette.base);
    stemMat.opacity = isEdgeFocused ? 1.0 : 0.88;
    glowMat.color.setHex(isEdgeFocused ? edgePalette.base : edgePalette.glow);
    glowMat.opacity = isEdgeFocused ? 0.44 : 0.26;
    chevronMat.color.setHex(isEdgeFocused ? edgePalette.rail : edgePalette.hover);
    chevronMat.opacity = isEdgeFocused ? 1.0 : 0.94;
    anchorRingMat.color.setHex(isEdgeFocused ? edgePalette.hover : edgePalette.base);
    this.edgeHandleVisual.group.scale.setScalar(isEdgeFocused ? 1.1 : 1.0);
  }

  public dispose(): void {
    this.cancelDrag();
    this.clearGhost();
    this.pendingSelectionReset = null;
    this.pendingRotatedPartRecord = null;
    disposeObject3D(this.root);
    this.root.clear();
  }
}
