import React, { useEffect } from 'react';
import { Box, Command, Eye, Keyboard, PenTool, X } from 'lucide-react';

export interface HotkeyOverlayProps {
  open: boolean;
  onClose: () => void;
}

interface ShortcutRow {
  keys: string[];
  /** Join character between keycaps: '+' for chords, '/' for alternatives */
  join?: '+' | '/';
  label: string;
}

interface ShortcutGroup {
  id: string;
  title: string;
  accent: 'amber' | 'blue' | 'cyan' | 'emerald';
  icon: React.ReactNode;
  items: ShortcutRow[];
}

const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    id: 'modeling',
    title: 'Design & Modeling',
    accent: 'amber',
    icon: <Box size={13} />,
    items: [
      { keys: ['S'], label: 'Sketch on Face / Plane' },
      { keys: ['E'], label: 'Push / Pull Extrude' },
      { keys: ['F'], label: 'Fillet Selected Edge / Face' },
      { keys: ['K'], label: 'Chamfer Selected Edge / Face' },
      { keys: ['H'], label: 'Hole / Counterbore' },
      { keys: ['G'], label: '3D Move Gizmo' },
      { keys: ['R'], label: '3D Rotate Gizmo' },
      { keys: ['M'], label: '3D Tape Measure' },
    ],
  },
  {
    id: 'sketch',
    title: '2D Sketch Tools',
    accent: 'blue',
    icon: <PenTool size={13} />,
    items: [
      { keys: ['L'], label: 'Line / Polyline' },
      { keys: ['R'], label: 'Rectangle' },
      { keys: ['C'], label: 'Circle' },
      { keys: ['O'], label: 'Slot' },
      { keys: ['P'], label: 'Polygon' },
      { keys: ['B'], label: 'Smooth Spline' },
      { keys: ['A'], label: '3-Point Arc' },
      { keys: ['Enter'], label: 'Finish & Extrude' },
      { keys: ['Backspace'], label: 'Undo Segment' },
    ],
  },
  {
    id: 'viewport',
    title: 'Viewport & Camera',
    accent: 'cyan',
    icon: <Eye size={13} />,
    items: [
      { keys: ['1'], label: 'Top View' },
      { keys: ['2'], label: 'Front View' },
      { keys: ['3'], label: 'Right View' },
      { keys: ['0'], label: 'Isometric View' },
      { keys: ['Space', '⇧F'], join: '/', label: 'Fit All' },
      { keys: ['X'], label: 'Toggle X-Ray' },
      { keys: ['Left Drag'], label: 'Orbit' },
      { keys: ['Right Drag'], label: 'Pan' },
      { keys: ['Scroll'], label: 'Zoom' },
    ],
  },
  {
    id: 'general',
    title: 'General',
    accent: 'emerald',
    icon: <Command size={13} />,
    items: [
      { keys: ['⌘/Ctrl', 'K'], join: '+', label: 'Command Palette' },
      { keys: ['⌘/Ctrl', 'D'], join: '+', label: 'Duplicate Selected Part' },
      { keys: ['⌘/Ctrl', 'Z'], join: '+', label: 'Undo' },
      { keys: ['⌘/Ctrl', '⇧', 'Z'], join: '+', label: 'Redo' },
      { keys: ['Esc'], label: 'Cancel / Deselect' },
      { keys: ['?'], label: 'Toggle Shortcuts' },
    ],
  },
];

export const HotkeyOverlay: React.FC<HotkeyOverlayProps> = ({ open, onClose }) => {
  // Capture Escape when modal is open so closing help doesn't also clear 3D selection/sketch
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="forma-hotkey-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
      role="presentation"
    >
      <div
        className="forma-hotkey-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="forma-hotkey-title"
      >
        <div className="forma-hotkey-header">
          <div className="forma-hotkey-title-group">
            <span className="forma-hotkey-icon">
              <Keyboard size={16} />
            </span>
            <div>
              <h2 id="forma-hotkey-title" className="forma-hotkey-title">
                Keyboard Shortcuts
              </h2>
              <p className="forma-hotkey-subtitle">
                Fusion 360, Onshape &amp; Blender muscle memory — paused automatically while typing code
              </p>
            </div>
          </div>

          <button
            type="button"
            className="forma-hotkey-close"
            onClick={onClose}
            aria-label="Close keyboard shortcuts"
            title="Close (Esc)"
          >
            <kbd className="forma-kbd">Esc</kbd>
            <X size={15} />
          </button>
        </div>

        <div className="forma-hotkey-grid">
          {SHORTCUT_GROUPS.map((group) => (
            <section key={group.id} className="forma-hotkey-group">
              <h3
                className={`forma-hotkey-group-title forma-hotkey-group-title--${group.accent}`}
              >
                <span className="forma-hotkey-group-icon">{group.icon}</span>
                <span>{group.title}</span>
              </h3>

              <ul className="forma-hotkey-list">
                {group.items.map((item) => (
                  <li key={item.label} className="forma-hotkey-row">
                    <span className="forma-hotkey-desc">{item.label}</span>
                    <span className="forma-hotkey-keys">
                      {item.keys.map((keycap, idx) => (
                        <React.Fragment key={`${item.label}-${keycap}-${idx}`}>
                          {idx > 0 && (
                            <span className="forma-hotkey-join">
                              {item.join ?? '+'}
                            </span>
                          )}
                          <kbd className="forma-kbd forma-kbd--modal">{keycap}</kbd>
                        </React.Fragment>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>

        <div className="forma-hotkey-footer">
          <span>
            Tip: Click any 3D face or edge to reveal live contextual sliders, or press{' '}
            <kbd className="forma-kbd">S</kbd> to sketch directly on a plane.
          </span>
          <span>
            Press <kbd className="forma-kbd">?</kbd> anytime to toggle
          </span>
        </div>
      </div>
    </div>
  );
};
