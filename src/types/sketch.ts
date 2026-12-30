export type SketchTool =
  | 'select'
  | 'line'
  | 'rect'
  | 'circle'
  | 'slot'
  | 'polygon'
  | 'spline'
  | 'arc';

export interface SketchPlane {
  /** World-space origin [x, y, z] in mm */
  origin: [number, number, number];
  /** Unit normal vector [nx, ny, nz] */
  normal: [number, number, number];
  /** Unit local X (U) axis on the plane */
  uAxis: [number, number, number];
  /** Unit local Y (V) axis on the plane */
  vAxis: [number, number, number];
  /** Human-readable label e.g. 'XY Plane' or 'motor_mount · top' */
  label: string;
  /** Cardinal plane shorthand if aligned with XY/XZ/YZ at origin */
  cardinal?: 'XY' | 'XZ' | 'YZ';
  /** Optional host part name when sketching on an existing 3D face */
  partName?: string;
  /** Optional host face selector */
  faceSelector?: string;
}

export type SketchShape =
  | {
      id: string;
      kind: 'rect';
      /** Center (u, v) on the sketch plane in mm */
      cx: number;
      cy: number;
      w: number;
      h: number;
      cornerR?: number;
      construction?: boolean;
    }
  | {
      id: string;
      kind: 'circle';
      cx: number;
      cy: number;
      r: number;
      construction?: boolean;
    }
  | {
      id: string;
      kind: 'slot';
      cx: number;
      cy: number;
      length: number;
      width: number;
      construction?: boolean;
    }
  | {
      id: string;
      kind: 'polyline';
      /** Closed polygon vertices [[u0, v0], [u1, v1], ...] in mm */
      points: [number, number][];
      closed: boolean;
      cornerR?: number;
      construction?: boolean;
    }
  | {
      id: string;
      kind: 'polygon';
      cx: number;
      cy: number;
      r: number;
      sides: number;
      rotationDeg?: number;
      construction?: boolean;
    }
  | {
      id: string;
      kind: 'spline';
      points: [number, number][];
      closed: boolean;
      construction?: boolean;
    }
  | {
      id: string;
      kind: 'arc';
      start: [number, number];
      mid: [number, number];
      end: [number, number];
      construction?: boolean;
    };

export type SketchFinishOp = 'new-part' | 'add' | 'cut' | 'revolve';

export interface SketchReferenceImage {
  dataUrl: string;
  name: string;
  /** Real-world width & height in mm on the sketch plane (centered at offsetU, offsetV) */
  widthMm: number;
  heightMm: number;
  offsetU: number;
  offsetV: number;
  opacity: number;
}

export interface SketchSession {
  active: boolean;
  plane: SketchPlane;
  tool: SketchTool;
  shapes: SketchShape[];
  gridSnapMm: number;
  referenceImage?: SketchReferenceImage | null;
}

export interface SketchProjectionBridge {
  /** Project a 3D world point [x, y, z] to viewport pixel [px, py] (null if behind camera) */
  worldToScreen: (pt: [number, number, number]) => [number, number] | null;
  /** Intersect viewport pixel [px, py] with a SketchPlane, returning local [u, v] in mm */
  screenToPlaneUV: (px: number, py: number, plane: SketchPlane) => [number, number] | null;
  /** Viewport dimensions in CSS pixels */
  getSize: () => { width: number; height: number };
}

export function planeUVToWorld(plane: SketchPlane, u: number, v: number): [number, number, number] {
  return [
    plane.origin[0] + plane.uAxis[0] * u + plane.vAxis[0] * v,
    plane.origin[1] + plane.uAxis[1] * u + plane.vAxis[1] * v,
    plane.origin[2] + plane.uAxis[2] * u + plane.vAxis[2] * v,
  ];
}

export const XY_GROUND_PLANE: SketchPlane = {
  origin: [0, 0, 0],
  normal: [0, 0, 1],
  uAxis: [1, 0, 0],
  vAxis: [0, 1, 0],
  label: 'XY Ground Plane (Z = 0)',
  cardinal: 'XY',
};

export const XZ_FRONT_PLANE: SketchPlane = {
  origin: [0, 0, 0],
  normal: [0, -1, 0],
  uAxis: [1, 0, 0],
  vAxis: [0, 0, 1],
  label: 'XZ Front Plane (Y = 0)',
  cardinal: 'XZ',
};

export const YZ_RIGHT_PLANE: SketchPlane = {
  origin: [0, 0, 0],
  normal: [1, 0, 0],
  uAxis: [0, 1, 0],
  vAxis: [0, 0, 1],
  label: 'YZ Right Plane (X = 0)',
  cardinal: 'YZ',
};

/** Compute an orthonormal SketchPlane basis from any planar face's centroid & normal. */
export function createPlaneFromFace(
  origin: [number, number, number],
  normal: [number, number, number],
  label: string,
  partName?: string,
  faceSelector?: string
): SketchPlane {
  const nLen = Math.hypot(normal[0], normal[1], normal[2]) || 1;
  const nx = normal[0] / nLen;
  const ny = normal[1] / nLen;
  const nz = normal[2] / nLen;

  // Choose stable reference vector not parallel to normal and build an exact orthonormal basis
  const cleanZero = (v: number): number => (Math.abs(v) < 1e-12 ? 0 : v);
  let ux: number;
  let uy: number;
  let uz: number;
  if (Math.abs(nz) > 0.9) {
    // Near-horizontal or gently sloped face: seed u with ±X, then Gram-Schmidt orthogonalize against normal
    const sx = nz >= 0 ? 1 : -1;
    const dot = sx * nx;
    ux = sx - dot * nx;
    uy = -dot * ny;
    uz = -dot * nz;
    const uLen = Math.hypot(ux, uy, uz) || 1;
    ux /= uLen;
    uy /= uLen;
    uz /= uLen;
  } else {
    // Vertical or angled face: u = normalize([0,0,1] × n) -> front face n=(0,-1,0) gets u=+X, v=+Z
    const ref: [number, number, number] = [0, 0, 1];
    ux = ref[1] * nz - ref[2] * ny;
    uy = ref[2] * nx - ref[0] * nz;
    uz = ref[0] * ny - ref[1] * nx;
    const uLen = Math.hypot(ux, uy, uz) || 1;
    ux /= uLen;
    uy /= uLen;
    uz /= uLen;
  }

  // vAxis = normalize(normal × uAxis) (strictly right-handed: u × v = normal)
  const vx = ny * uz - nz * uy;
  const vy = nz * ux - nx * uz;
  const vz = nx * uy - ny * ux;
  const vLen = Math.hypot(vx, vy, vz) || 1;

  const isOriginZero =
    Math.abs(origin[0]) < 1e-4 && Math.abs(origin[1]) < 1e-4 && Math.abs(origin[2]) < 1e-4;
  let cardinal: 'XY' | 'XZ' | 'YZ' | undefined;
  if (isOriginZero) {
    if (nz > 0.99) cardinal = 'XY';
    else if (ny < -0.99) cardinal = 'XZ';
    else if (nx > 0.99) cardinal = 'YZ';
  }

  return {
    origin,
    normal: [cleanZero(nx), cleanZero(ny), cleanZero(nz)],
    uAxis: [cleanZero(ux), cleanZero(uy), cleanZero(uz)],
    vAxis: [cleanZero(vx / vLen), cleanZero(vy / vLen), cleanZero(vz / vLen)],
    label,
    cardinal,
    partName,
    faceSelector,
  };
}
