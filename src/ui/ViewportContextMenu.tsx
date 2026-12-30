import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowUpDown,
  Box,
  CircleDot,
  Cog,
  Copy,
  Cylinder,
  Eye,
  EyeOff,
  FlipHorizontal2,
  Maximize2,
  Move,
  Pencil,
  RotateCw,
  Ruler,
  Search,
  Sparkles,
  SquareDashed,
} from 'lucide-react';
import type { SelectionTarget } from '../types/selection';

export interface ContextMenuState {
  x: number;
  y: number;
  target: SelectionTarget | null;
}

export interface ViewportContextMenuProps {
  menu: ContextMenuState | null;
  onClose: () => void;
  onSketchFace: () => void;
  onSketchXY: () => void;
  onPushPull: () => void;
  onHole: () => void;
  onShell: () => void;
  onFillet: () => void;
  onChamfer: () => void;
  onMovePart: (partName: string) => void;
  onRotatePart?: (partName: string) => void;
  onDuplicatePart?: (partName: string) => void;
  onMirrorPart?: (partName: string, plane: 'XY' | 'XZ' | 'YZ') => void;
  onSuppressPart?: (partName: string) => void;
  onAskAi: () => void;
  onInsertPrimitive: (baseName: string, exprCode: string) => void;
  onToggleMeasure: () => void;
  onFitView: () => void;
  onToggleXray: () => void;
  onOpenCommandPalette: () => void;
}

interface MenuEntry {
  id: string;
  label: string;
  shortcut?: string;
  icon: React.ReactNode;
  accent?: 'primary' | 'amber' | 'default';
  onClick: () => void;
}

function isPlanar(target: SelectionTarget | null): boolean {
  if (!target || target.kind !== 'face') return false;
  const g = (target.face?.geomType ?? '').trim().toUpperCase();
  return !g || g.includes('PLANE') || g === 'UNKNOWN';
}

export const ViewportContextMenu: React.FC<ViewportContextMenuProps> = ({
  menu,
  onClose,
  onSketchFace,
  onSketchXY,
  onPushPull,
  onHole,
  onShell,
  onFillet,
  onChamfer,
  onMovePart,
  onRotatePart,
  onDuplicatePart,
  onMirrorPart,
  onSuppressPart,
  onAskAi,
  onInsertPrimitive,
  onToggleMeasure,
  onFitView,
  onToggleXray,
  onOpenCommandPalette,
}) => {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  useLayoutEffect(() => {
    if (!menu) return;
    const el = menuRef.current;
    const w = el ? el.offsetWidth : 228;
    const h = el ? el.offsetHeight : 280;
    const pad = 10;
    const left = Math.min(Math.max(pad, menu.x), Math.max(pad, window.innerWidth - w - pad));
    const top = Math.min(Math.max(pad, menu.y), Math.max(pad, window.innerHeight - h - pad));
    setPos({ left, top });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const handleDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('mousedown', handleDown, true);
    window.addEventListener('keydown', handleKey, true);
    return () => {
      window.removeEventListener('mousedown', handleDown, true);
      window.removeEventListener('keydown', handleKey, true);
    };
  }, [menu, onClose]);

  if (!menu) return null;

  const target = menu.target;
  const sections: MenuEntry[][] = [];

  if (target?.kind === 'face') {
    const primary: MenuEntry[] = [];
    if (isPlanar(target)) {
      primary.push({
        id: 'sketch-face',
        label: 'Sketch on Face',
        shortcut: 'S',
        icon: <Pencil size={13} />,
        accent: 'primary',
        onClick: onSketchFace,
      });
    }
    primary.push(
      {
        id: 'push-pull',
        label: 'Push / Pull Face',
        shortcut: 'E',
        icon: <ArrowUpDown size={13} />,
        onClick: onPushPull,
      },
      {
        id: 'hole-here',
        label: 'Hole / Counterbore Here',
        shortcut: 'H',
        icon: <CircleDot size={13} />,
        onClick: onHole,
      },
      {
        id: 'shell-face',
        label: 'Shell (Open This Face)',
        icon: <SquareDashed size={13} />,
        onClick: onShell,
      },
      {
        id: 'fillet-face',
        label: 'Fillet Face Edges',
        shortcut: 'F',
        icon: <Sparkles size={13} />,
        onClick: onFillet,
      },
      {
        id: 'chamfer-face',
        label: 'Chamfer Face Edges',
        shortcut: 'K',
        icon: <Sparkles size={13} />,
        onClick: onChamfer,
      }
    );
    sections.push(primary);
    sections.push([
      {
        id: 'move-part',
        label: `Move ${target.partName} (3D)`,
        shortcut: 'G',
        icon: <Move size={13} />,
        onClick: () => onMovePart(target.partName),
      },
      ...(onRotatePart
        ? [
            {
              id: 'rotate-part',
              label: `Rotate ${target.partName} (3D)`,
              shortcut: 'R',
              icon: <RotateCw size={13} />,
              onClick: () => onRotatePart(target.partName),
            },
          ]
        : []),
      ...(onDuplicatePart
        ? [
            {
              id: 'dup-part',
              label: `Duplicate ${target.partName}`,
              shortcut: '⌘D',
              icon: <Copy size={13} />,
              onClick: () => onDuplicatePart(target.partName),
            },
          ]
        : []),
      ...(onMirrorPart
        ? [
            {
              id: 'mirror-part',
              label: `Mirror ${target.partName} (YZ)`,
              icon: <FlipHorizontal2 size={13} />,
              onClick: () => onMirrorPart(target.partName, 'YZ'),
            },
          ]
        : []),
      ...(onSuppressPart
        ? [
            {
              id: 'suppress-part',
              label: `Suppress ${target.partName}`,
              icon: <EyeOff size={13} />,
              onClick: () => onSuppressPart(target.partName),
            },
          ]
        : []),
      {
        id: 'ask-ai',
        label: 'Ask AI About This Face…',
        icon: <Sparkles size={13} />,
        accent: 'amber',
        onClick: onAskAi,
      },
    ]);
  } else if (target?.kind === 'edge') {
    sections.push([
      {
        id: 'fillet-edge',
        label: 'Fillet Edge',
        shortcut: 'F',
        icon: <Sparkles size={13} />,
        accent: 'primary',
        onClick: onFillet,
      },
      {
        id: 'chamfer-edge',
        label: 'Chamfer Edge',
        shortcut: 'K',
        icon: <Sparkles size={13} />,
        onClick: onChamfer,
      },
    ]);
    sections.push([
      {
        id: 'move-part',
        label: `Move ${target.partName} (3D)`,
        shortcut: 'G',
        icon: <Move size={13} />,
        onClick: () => onMovePart(target.partName),
      },
      ...(onRotatePart
        ? [
            {
              id: 'rotate-part',
              label: `Rotate ${target.partName} (3D)`,
              shortcut: 'R',
              icon: <RotateCw size={13} />,
              onClick: () => onRotatePart(target.partName),
            },
          ]
        : []),
      ...(onDuplicatePart
        ? [
            {
              id: 'dup-part',
              label: `Duplicate ${target.partName}`,
              shortcut: '⌘D',
              icon: <Copy size={13} />,
              onClick: () => onDuplicatePart(target.partName),
            },
          ]
        : []),
      ...(onMirrorPart
        ? [
            {
              id: 'mirror-part',
              label: `Mirror ${target.partName} (YZ)`,
              icon: <FlipHorizontal2 size={13} />,
              onClick: () => onMirrorPart(target.partName, 'YZ'),
            },
          ]
        : []),
      ...(onSuppressPart
        ? [
            {
              id: 'suppress-part',
              label: `Suppress ${target.partName}`,
              icon: <EyeOff size={13} />,
              onClick: () => onSuppressPart(target.partName),
            },
          ]
        : []),
      {
        id: 'ask-ai',
        label: 'Ask AI About This Edge…',
        icon: <Sparkles size={13} />,
        accent: 'amber',
        onClick: onAskAi,
      },
    ]);
  } else {
    sections.push([
      {
        id: 'sketch-xy',
        label: 'New 2D Sketch (XY)',
        shortcut: 'S',
        icon: <Pencil size={13} />,
        accent: 'primary',
        onClick: onSketchXY,
      },
      {
        id: 'add-box',
        label: 'Add Box (40×30×15mm)',
        icon: <Box size={13} />,
        onClick: () => onInsertPrimitive('box_part', 'box(40mm, 30mm, 15mm)'),
      },
      {
        id: 'add-cyl',
        label: 'Add Cylinder (Ø24×30mm)',
        icon: <Cylinder size={13} />,
        onClick: () => onInsertPrimitive('cyl_part', 'cylinder(d: 24mm, h: 30mm)'),
      },
      {
        id: 'add-gear',
        label: 'Add Involute Spur Gear',
        icon: <Cog size={13} />,
        onClick: () =>
          onInsertPrimitive(
            'spur_gear',
            'spur_gear(teeth: 20, module: 2mm, thickness: 8mm, bore_d: 8mm) |> color("#4f8ef7")'
          ),
      },
    ]);
    sections.push([
      {
        id: 'measure',
        label: '3D Tape Measure',
        shortcut: 'M',
        icon: <Ruler size={13} />,
        onClick: onToggleMeasure,
      },
      {
        id: 'fit',
        label: 'Fit to View',
        shortcut: 'Space',
        icon: <Maximize2 size={13} />,
        onClick: onFitView,
      },
      {
        id: 'xray',
        label: 'Toggle X-Ray Mode',
        shortcut: 'X',
        icon: <Eye size={13} />,
        onClick: onToggleXray,
      },
      {
        id: 'palette',
        label: 'Command Palette…',
        shortcut: '⌘K',
        icon: <Search size={13} />,
        onClick: onOpenCommandPalette,
      },
    ]);
  }

  const headerText = target
    ? `${target.partName} · ${target.semanticSelector ?? target.exactSelector ?? target.kind}`
    : 'Viewport';

  return (
    <div
      ref={menuRef}
      role="menu"
      onContextMenu={(e) => e.preventDefault()}
      style={{
        position: 'fixed',
        left: pos.left,
        top: pos.top,
        zIndex: 120,
        minWidth: 224,
        padding: 5,
        borderRadius: 10,
        background: 'rgba(13, 17, 26, 0.96)',
        backdropFilter: 'blur(18px)',
        WebkitBackdropFilter: 'blur(18px)',
        border: '1px solid rgba(255, 255, 255, 0.14)',
        boxShadow: '0 16px 40px rgba(0, 0, 0, 0.62)',
        color: '#e6edf7',
        fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, sans-serif',
      }}
    >
      <div
        style={{
          padding: '4px 8px 6px',
          fontSize: 10.5,
          fontFamily: 'JetBrains Mono, monospace',
          fontWeight: 600,
          color: target ? '#fcd34d' : '#64748b',
          borderBottom: '1px solid rgba(255,255,255,0.07)',
          marginBottom: 4,
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
      >
        {headerText}
      </div>

      {sections.map((group, gi) => (
        <React.Fragment key={gi}>
          {gi > 0 && (
            <div
              style={{
                height: 1,
                background: 'rgba(255, 255, 255, 0.08)',
                margin: '4px 4px',
              }}
            />
          )}
          {group.map((entry) => (
            <button
              key={entry.id}
              type="button"
              role="menuitem"
              onClick={() => {
                onClose();
                entry.onClick();
              }}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                width: '100%',
                padding: '6px 8px',
                border: 'none',
                borderRadius: 6,
                background: 'transparent',
                color:
                  entry.accent === 'primary'
                    ? '#93c5fd'
                    : entry.accent === 'amber'
                      ? '#fcd34d'
                      : '#e2e8f0',
                fontSize: 12,
                fontWeight: entry.accent === 'primary' ? 600 : 500,
                cursor: 'pointer',
                textAlign: 'left',
                transition: 'background 100ms ease',
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.background = 'rgba(79, 142, 247, 0.16)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = 'transparent';
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <span style={{ opacity: 0.85, display: 'inline-flex' }}>{entry.icon}</span>
                <span>{entry.label}</span>
              </span>
              {entry.shortcut && <kbd className="forma-kbd">{entry.shortcut}</kbd>}
            </button>
          ))}
        </React.Fragment>
      ))}
    </div>
  );
};
