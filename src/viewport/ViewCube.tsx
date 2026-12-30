import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import * as THREE from 'three';
import { Compass, Home } from 'lucide-react';
import type { ProjectionMode } from './sceneUtils';

export interface ViewCubeHandle {
  /** Imperatively syncs the ViewCube canvas to the active Three.js camera (zero React re-renders!) */
  syncCamera: (camera: THREE.Camera) => void;
}

export interface ViewCubeProps {
  projectionMode: ProjectionMode;
  onSelectDirection: (direction: [number, number, number], label: string) => void;
  onHomeIso: () => void;
  onToggleProjection: () => void;
}

interface CubeFaceSpec {
  id: 'TOP' | 'BOTTOM' | 'FRONT' | 'BACK' | 'RIGHT' | 'LEFT';
  label: string;
  normal: [number, number, number];
  uAxis: [number, number, number];
  vAxis: [number, number, number];
}

interface ProjectedFace {
  spec: CubeFaceSpec;
  cx: number;
  cy: number;
  ux: number;
  uy: number;
  vx: number;
  vy: number;
  nz: number;
  shade: number;
}

interface HitZone {
  /** Canonical direction key like "1,-1,1" */
  key: string;
  direction: [number, number, number];
  label: string;
  kind: 'face' | 'edge' | 'corner';
}

const CUBE_CSS_SIZE = 82;
const CUBE_HALF_SCALE = 21.5;
const ZONE_CENTER_LIMIT = 0.58;

// Z-up Mechanical CAD cube faces (each satisfies uAxis × vAxis = normal)
const CUBE_FACES: readonly CubeFaceSpec[] = [
  { id: 'TOP', label: 'TOP', normal: [0, 0, 1], uAxis: [1, 0, 0], vAxis: [0, 1, 0] },
  { id: 'BOTTOM', label: 'BOT', normal: [0, 0, -1], uAxis: [1, 0, 0], vAxis: [0, -1, 0] },
  { id: 'FRONT', label: 'FRONT', normal: [0, -1, 0], uAxis: [1, 0, 0], vAxis: [0, 0, 1] },
  { id: 'BACK', label: 'BACK', normal: [0, 1, 0], uAxis: [-1, 0, 0], vAxis: [0, 0, 1] },
  { id: 'RIGHT', label: 'RIGHT', normal: [1, 0, 0], uAxis: [0, 1, 0], vAxis: [0, 0, 1] },
  { id: 'LEFT', label: 'LEFT', normal: [-1, 0, 0], uAxis: [0, -1, 0], vAxis: [0, 0, 1] },
];

// Reusable scratch objects (zero per-frame allocations)
const _invQuat = new THREE.Quaternion();
const _vNormal = new THREE.Vector3();
const _vU = new THREE.Vector3();
const _vV = new THREE.Vector3();
const _vAxis = new THREE.Vector3();
const _vOrigin = new THREE.Vector3();

function directionKey(sx: number, sy: number, sz: number): string {
  return `${sx},${sy},${sz}`;
}

export function formatViewCubeLabel(sx: number, sy: number, sz: number): string {
  const parts: string[] = [];
  if (sz > 0) parts.push('Top');
  else if (sz < 0) parts.push('Bottom');
  if (sy < 0) parts.push('Front');
  else if (sy > 0) parts.push('Back');
  if (sx > 0) parts.push('Right');
  else if (sx < 0) parts.push('Left');
  return parts.join('-') || 'Iso';
}

function classifyFaceUV(spec: CubeFaceSpec, u: number, v: number): HitZone {
  const su = Math.abs(u) > ZONE_CENTER_LIMIT ? (u > 0 ? 1 : -1) : 0;
  const sv = Math.abs(v) > ZONE_CENTER_LIMIT ? (v > 0 ? 1 : -1) : 0;

  const sx = Math.round(spec.normal[0] + su * spec.uAxis[0] + sv * spec.vAxis[0]);
  const sy = Math.round(spec.normal[1] + su * spec.uAxis[1] + sv * spec.vAxis[1]);
  const sz = Math.round(spec.normal[2] + su * spec.uAxis[2] + sv * spec.vAxis[2]);

  const nonZero = (sx !== 0 ? 1 : 0) + (sy !== 0 ? 1 : 0) + (sz !== 0 ? 1 : 0);
  const kind: HitZone['kind'] =
    nonZero === 1 ? 'face' : nonZero === 2 ? 'edge' : 'corner';

  return {
    key: directionKey(sx, sy, sz),
    direction: [sx, sy, sz],
    label: formatViewCubeLabel(sx, sy, sz),
    kind,
  };
}

function projectFaces(invQuat: THREE.Quaternion): ProjectedFace[] {
  const center = CUBE_CSS_SIZE * 0.5;
  const visible: ProjectedFace[] = [];

  for (const spec of CUBE_FACES) {
    _vNormal.set(spec.normal[0], spec.normal[1], spec.normal[2]).applyQuaternion(invQuat);
    if (_vNormal.z <= 0.015) continue;

    _vU.set(spec.uAxis[0], spec.uAxis[1], spec.uAxis[2]).applyQuaternion(invQuat);
    _vV.set(spec.vAxis[0], spec.vAxis[1], spec.vAxis[2]).applyQuaternion(invQuat);

    // Subtle upper-front-right directional shading in camera space
    const lightDot =
      _vNormal.x * 0.34 + _vNormal.y * 0.48 + _vNormal.z * 0.81;
    const shade = THREE.MathUtils.clamp((lightDot + 0.35) / 1.35, 0, 1);

    visible.push({
      spec,
      cx: center + _vNormal.x * CUBE_HALF_SCALE,
      cy: center - _vNormal.y * CUBE_HALF_SCALE,
      ux: _vU.x * CUBE_HALF_SCALE,
      uy: -_vU.y * CUBE_HALF_SCALE,
      vx: _vV.x * CUBE_HALF_SCALE,
      vy: -_vV.y * CUBE_HALF_SCALE,
      nz: _vNormal.z,
      shade,
    });
  }

  visible.sort((a, b) => a.nz - b.nz);
  return visible;
}

function traceFaceSubQuad(
  ctx: CanvasRenderingContext2D,
  f: ProjectedFace,
  u0: number,
  u1: number,
  v0: number,
  v1: number
): void {
  const x0 = f.cx + u0 * f.ux + v0 * f.vx;
  const y0 = f.cy + u0 * f.uy + v0 * f.vy;
  const x1 = f.cx + u1 * f.ux + v0 * f.vx;
  const y1 = f.cy + u1 * f.uy + v0 * f.vy;
  const x2 = f.cx + u1 * f.ux + v1 * f.vx;
  const y2 = f.cy + u1 * f.uy + v1 * f.vy;
  const x3 = f.cx + u0 * f.ux + v1 * f.vx;
  const y3 = f.cy + u0 * f.uy + v1 * f.vy;

  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.lineTo(x3, y3);
  ctx.closePath();
}

function drawViewCubeCanvas(
  canvas: HTMLCanvasElement,
  cameraQuat: THREE.Quaternion,
  hoveredKey: string | null
): void {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const targetPx = Math.round(CUBE_CSS_SIZE * dpr);
  if (canvas.width !== targetPx || canvas.height !== targetPx) {
    canvas.width = targetPx;
    canvas.height = targetPx;
  }

  _invQuat.copy(cameraQuat).invert();
  const visibleFaces = projectFaces(_invQuat);

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, CUBE_CSS_SIZE, CUBE_CSS_SIZE);

  const mid = CUBE_CSS_SIZE * 0.5;

  // Subtle dark-studio circular halo behind cube
  ctx.beginPath();
  ctx.arc(mid, mid, 38.5, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(11, 16, 26, 0.72)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
  ctx.lineWidth = 1;
  ctx.stroke();

  // Subtle N / S / E / W ground compass ring ticks for depth cues
  const compassOrigin = _vOrigin.set(0, 0, -1.18).applyQuaternion(_invQuat);
  const ringAlpha = THREE.MathUtils.clamp(0.14 + Math.abs(compassOrigin.z) * 0.1, 0.1, 0.24);
  ctx.strokeStyle = `rgba(100, 116, 139, ${ringAlpha.toFixed(2)})`;
  ctx.lineWidth = 0.8;

  // Prepare the 3×3 sub-zone bounds on each face
  const m = ZONE_CENTER_LIMIT;
  const subBounds: Array<[number, number, number, number, number, number]> = [
    [-1, -m, -1, -m, -1, -1],
    [-m, m, -1, -m, 0, -1],
    [m, 1, -1, -m, 1, -1],
    [-1, -m, -m, m, -1, 0],
    [-m, m, -m, m, 0, 0],
    [m, 1, -m, m, 1, 0],
    [-1, -m, m, 1, -1, 1],
    [-m, m, m, 1, 0, 1],
    [m, 1, m, 1, 1, 1],
  ];

  // Draw visible cube faces (painter's order, back-to-front)
  for (const f of visibleFaces) {
    const faceKey = directionKey(
      f.spec.normal[0],
      f.spec.normal[1],
      f.spec.normal[2]
    );
    const isWholeFaceHovered = hoveredKey === faceKey;

    // Base sculptural matte graphite fill
    const r = Math.round(24 + f.shade * 22);
    const g = Math.round(33 + f.shade * 26);
    const b = Math.round(49 + f.shade * 32);

    traceFaceSubQuad(ctx, f, -1, 1, -1, 1);
    ctx.fillStyle = isWholeFaceHovered
      ? 'rgba(56, 189, 248, 0.30)'
      : `rgb(${r}, ${g}, ${b})`;
    ctx.fill();

    // Subtle inner chamfer guide border on each face
    traceFaceSubQuad(ctx, f, -m, m, -m, m);
    ctx.strokeStyle = isWholeFaceHovered
      ? 'rgba(125, 211, 252, 0.35)'
      : 'rgba(148, 163, 184, 0.11)';
    ctx.lineWidth = 0.7;
    ctx.stroke();

    // If an edge or corner zone touching this face is hovered, highlight its exact beveled strip/patch
    if (hoveredKey && !isWholeFaceHovered) {
      for (const [u0, u1, v0, v1, su, sv] of subBounds) {
        if (su === 0 && sv === 0) continue;
        const sx = Math.round(
          f.spec.normal[0] + su * f.spec.uAxis[0] + sv * f.spec.vAxis[0]
        );
        const sy = Math.round(
          f.spec.normal[1] + su * f.spec.uAxis[1] + sv * f.spec.vAxis[1]
        );
        const sz = Math.round(
          f.spec.normal[2] + su * f.spec.uAxis[2] + sv * f.spec.vAxis[2]
        );
        if (directionKey(sx, sy, sz) === hoveredKey) {
          traceFaceSubQuad(ctx, f, u0, u1, v0, v1);
          ctx.fillStyle = 'rgba(56, 189, 248, 0.52)';
          ctx.fill();
          ctx.strokeStyle = 'rgba(125, 211, 252, 0.92)';
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }
    }

    // Crisp face perimeter edge
    traceFaceSubQuad(ctx, f, -1, 1, -1, 1);
    ctx.strokeStyle = isWholeFaceHovered
      ? 'rgba(56, 189, 248, 0.95)'
      : 'rgba(148, 163, 184, 0.42)';
    ctx.lineWidth = isWholeFaceHovered ? 1.35 : 0.95;
    ctx.lineJoin = 'round';
    ctx.stroke();

    // 3D affine-warped face label (fades smoothly at grazing angles)
    const textAlpha = THREE.MathUtils.clamp((f.nz - 0.16) / 0.28, 0, 1);
    if (textAlpha > 0.02) {
      const refSpan = 20;
      ctx.save();
      ctx.transform(
        f.ux / refSpan,
        f.uy / refSpan,
        -f.vx / refSpan,
        -f.vy / refSpan,
        f.cx,
        f.cy
      );
      ctx.fillStyle = isWholeFaceHovered
        ? `rgba(240, 249, 255, ${textAlpha.toFixed(2)})`
        : `rgba(226, 232, 240, ${(textAlpha * 0.92).toFixed(2)})`;
      ctx.font = '700 10.5px Inter, ui-sans-serif, system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(f.spec.label, 0, 0.5);
      ctx.restore();
    }
  }

  // Crisp color-coded X (rose) / Y (emerald) / Z (blue) reference triad anchored at (-1.12, -1.12, -1.12)
  const anchorCorner = _vOrigin.set(-1.14, -1.14, -1.14).applyQuaternion(_invQuat);
  const ox = mid + anchorCorner.x * CUBE_HALF_SCALE;
  const oy = mid - anchorCorner.y * CUBE_HALF_SCALE;

  const axisSpecs: Array<{
    label: string;
    vec: [number, number, number];
    color: string;
  }> = [
    { label: 'X', vec: [1, 0, 0], color: '#f87171' },
    { label: 'Y', vec: [0, 1, 0], color: '#4ade80' },
    { label: 'Z', vec: [0, 0, 1], color: '#60a5fa' },
  ];

  const axisArm = 16;
  const projectedAxes = axisSpecs.map((ax) => {
    _vAxis.set(ax.vec[0], ax.vec[1], ax.vec[2]).applyQuaternion(_invQuat);
    return {
      label: ax.label,
      color: ax.color,
      depth: _vAxis.z,
      ex: ox + _vAxis.x * axisArm,
      ey: oy - _vAxis.y * axisArm,
      lx: ox + _vAxis.x * (axisArm + 5.2),
      ly: oy - _vAxis.y * (axisArm + 5.2),
    };
  });
  projectedAxes.sort((a, b) => a.depth - b.depth);

  for (const ax of projectedAxes) {
    ctx.beginPath();
    ctx.moveTo(ox, oy);
    ctx.lineTo(ax.ex, ax.ey);
    ctx.strokeStyle = ax.color;
    ctx.lineWidth = 1.85;
    ctx.lineCap = 'round';
    ctx.stroke();

    ctx.fillStyle = ax.color;
    ctx.font = '700 8px ui-sans-serif, system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(ax.label, ax.lx, ax.ly);
  }

  ctx.beginPath();
  ctx.arc(ox, oy, 2.0, 0, Math.PI * 2);
  ctx.fillStyle = '#cbd5e1';
  ctx.fill();

  ctx.restore();
}

function hitTestViewCube(
  px: number,
  py: number,
  cameraQuat: THREE.Quaternion
): HitZone | null {
  _invQuat.copy(cameraQuat).invert();
  const visibleFaces = projectFaces(_invQuat);

  // Test frontmost face first
  for (let i = visibleFaces.length - 1; i >= 0; i--) {
    const f = visibleFaces[i];
    const det = f.ux * f.vy - f.uy * f.vx;
    if (Math.abs(det) < 1e-4) continue;

    const dx = px - f.cx;
    const dy = py - f.cy;
    const u = (dx * f.vy - dy * f.vx) / det;
    const v = (f.ux * dy - f.uy * dx) / det;

    if (Math.abs(u) <= 1.04 && Math.abs(v) <= 1.04) {
      return classifyFaceUV(
        f.spec,
        THREE.MathUtils.clamp(u, -1, 1),
        THREE.MathUtils.clamp(v, -1, 1)
      );
    }
  }
  return null;
}

export const ViewCube = forwardRef<ViewCubeHandle, ViewCubeProps>(
  ({ projectionMode, onSelectDirection, onHomeIso, onToggleProjection }, ref) => {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const lastQuatRef = useRef<THREE.Quaternion>(new THREE.Quaternion());
    const hasDrawnRef = useRef<boolean>(false);
    const hoveredZoneRef = useRef<HitZone | null>(null);
    const [hoveredLabel, setHoveredLabel] = useState<string | null>(null);

    const redraw = useCallback(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      drawViewCubeCanvas(canvas, lastQuatRef.current, hoveredZoneRef.current?.key ?? null);
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        syncCamera: (camera: THREE.Camera) => {
          const q = camera.quaternion;
          const prev = lastQuatRef.current;
          const dot = Math.abs(
            q.x * prev.x + q.y * prev.y + q.z * prev.z + q.w * prev.w
          );
          if (!hasDrawnRef.current || dot < 0.9999995) {
            hasDrawnRef.current = true;
            prev.copy(q);
            const canvas = canvasRef.current;
            if (canvas) {
              drawViewCubeCanvas(canvas, prev, hoveredZoneRef.current?.key ?? null);
            }
          }
        },
      }),
      []
    );

    useEffect(() => {
      if (hasDrawnRef.current) {
        redraw();
      }
    }, [redraw]);

    const handlePointerMove = useCallback(
      (e: React.PointerEvent<HTMLCanvasElement>) => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;

        const px = ((e.clientX - rect.left) / rect.width) * CUBE_CSS_SIZE;
        const py = ((e.clientY - rect.top) / rect.height) * CUBE_CSS_SIZE;
        const zone = hitTestViewCube(px, py, lastQuatRef.current);

        if ((zone?.key ?? null) !== (hoveredZoneRef.current?.key ?? null)) {
          hoveredZoneRef.current = zone;
          setHoveredLabel(zone?.label ?? null);
          redraw();
        }
      },
      [redraw]
    );

    const handlePointerLeave = useCallback(() => {
      if (hoveredZoneRef.current !== null) {
        hoveredZoneRef.current = null;
        setHoveredLabel(null);
        redraw();
      }
    }, [redraw]);

    const handleClick = useCallback(
      (e: React.MouseEvent<HTMLCanvasElement>) => {
        const canvas = canvasRef.current;
        if (!canvas) {
          onHomeIso();
          return;
        }
        const rect = canvas.getBoundingClientRect();
        const px = ((e.clientX - rect.left) / Math.max(1, rect.width)) * CUBE_CSS_SIZE;
        const py = ((e.clientY - rect.top) / Math.max(1, rect.height)) * CUBE_CSS_SIZE;
        const zone = hitTestViewCube(px, py, lastQuatRef.current);
        if (zone) {
          onSelectDirection(zone.direction, zone.label);
        } else {
          onHomeIso();
        }
      },
      [onHomeIso, onSelectDirection]
    );

    const isOrtho = projectionMode === 'orthographic';

    return (
      <div
        data-sketch-ui="true"
        style={{
          position: 'absolute',
          bottom: 12,
          right: 12,
          zIndex: 12,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 3,
        }}
      >
        {/* Compact Home (Iso) + Persp/Ortho micro-controls right above the cube */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 4,
          }}
        >
          <button
            type="button"
            onClick={onHomeIso}
            title="Home Isometric View"
            aria-label="Home Isometric View"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 22,
              height: 19,
              padding: 0,
              borderRadius: 5,
              border: '1px solid rgba(148, 163, 184, 0.22)',
              background: 'rgba(13, 18, 28, 0.84)',
              backdropFilter: 'blur(10px)',
              color: '#cbd5e1',
              cursor: 'pointer',
              transition: 'background 120ms ease, color 120ms ease, border-color 120ms ease',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = 'rgba(56, 189, 248, 0.18)';
              e.currentTarget.style.borderColor = 'rgba(56, 189, 248, 0.5)';
              e.currentTarget.style.color = '#f8fafc';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = 'rgba(13, 18, 28, 0.84)';
              e.currentTarget.style.borderColor = 'rgba(148, 163, 184, 0.22)';
              e.currentTarget.style.color = '#cbd5e1';
            }}
          >
            <Home size={10} />
          </button>

          <button
            type="button"
            onClick={onToggleProjection}
            title="Toggle Perspective / Orthographic camera (O)"
            aria-label={`Projection mode: ${isOrtho ? 'Orthographic' : 'Perspective'}. Click or press O to toggle.`}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              height: 19,
              padding: '0 6px',
              borderRadius: 5,
              border: isOrtho
                ? '1px solid rgba(56, 189, 248, 0.55)'
                : '1px solid rgba(148, 163, 184, 0.22)',
              background: isOrtho
                ? 'rgba(56, 189, 248, 0.22)'
                : 'rgba(13, 18, 28, 0.84)',
              backdropFilter: 'blur(10px)',
              color: isOrtho ? '#7dd3fc' : '#cbd5e1',
              fontSize: 9.5,
              fontWeight: 700,
              letterSpacing: '0.04em',
              cursor: 'pointer',
              transition: 'background 120ms ease, color 120ms ease, border-color 120ms ease',
            }}
          >
            {isOrtho ? 'ORTHO' : 'PERSP'}
          </button>
        </div>

        {/* 82×82 Interactive 3D ViewCube Canvas (keeps X / Y / Z title for E2E camera restore check) */}
        <div style={{ position: 'relative', width: CUBE_CSS_SIZE, height: CUBE_CSS_SIZE }}>
          <canvas
            ref={canvasRef}
            onPointerMove={handlePointerMove}
            onPointerLeave={handlePointerLeave}
            onClick={handleClick}
            title="Interactive 3D ViewCube (X / Y / Z) — click faces, edges, or corners to align camera"
            style={{
              width: CUBE_CSS_SIZE,
              height: CUBE_CSS_SIZE,
              cursor: hoveredLabel ? 'pointer' : 'default',
              display: 'block',
            }}
          />
          {hoveredLabel && (
            <div
              style={{
                position: 'absolute',
                left: '50%',
                bottom: 2,
                transform: 'translateX(-50%)',
                padding: '1px 5px',
                borderRadius: 4,
                background: 'rgba(9, 13, 22, 0.92)',
                border: '1px solid rgba(56, 189, 248, 0.45)',
                color: '#7dd3fc',
                fontSize: 8.5,
                fontWeight: 700,
                letterSpacing: '0.04em',
                textTransform: 'uppercase',
                whiteSpace: 'nowrap',
                pointerEvents: 'none',
              }}
            >
              {hoveredLabel}
            </div>
          )}
        </div>

        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            fontSize: 10,
            fontWeight: 600,
            letterSpacing: '0.06em',
            color: 'rgba(148, 163, 184, 0.65)',
            textTransform: 'uppercase',
            pointerEvents: 'none',
          }}
        >
          <Compass size={10} />
          Z-Up · mm
        </span>
      </div>
    );
  }
);

ViewCube.displayName = 'ViewCube';
