import { useEffect, useRef } from 'react';
import type { CameraPreset } from '../types/selection';
import type { SketchTool } from '../types/sketch';

export type CardinalCameraView = Exclude<CameraPreset, 'fit'>;

export interface CadHotkeyHandlers {
  /** Whether the 2D sketcher overlay is currently active */
  isSketching?: boolean;
  /** Master enable flag (defaults to true) */
  enabled?: boolean;
  /** S: Sketch on selected flat face, or XY plane if none selected */
  onStartSketch?: () => void;
  /** E: Push/Pull selected face, or finish & extrude active sketch */
  onExtrude?: () => void;
  /** F: Activate fillet on selected edge/face/part */
  onFillet?: () => void;
  /** K: Activate chamfer on selected edge/face/part */
  onChamfer?: () => void;
  /** H: Activate hole / counterbore tool on selected face */
  onHole?: () => void;
  /** G: Toggle 3D Move gizmo on selected part */
  onToggleMoveGizmo?: () => void;
  /** R (when not sketching): Toggle 3D Rotate gizmo on selected part */
  onToggleRotateGizmo?: () => void;
  /** L / R / C / O (while sketching): Switch 2D sketch tool */
  onSetSketchTool?: (tool: SketchTool) => void;
  /** 1 / 2 / 3 / 0 (when not sketching): Top / Front / Right / Iso camera */
  onCameraView?: (view: CardinalCameraView) => void;
  /** Space or Shift+F: Fit camera to scene */
  onFitCamera?: () => void;
  /** X: Toggle X-Ray viewport display mode */
  onToggleXray?: () => void;
  /** Cmd/Ctrl + Z (when not in editor/input): Undo */
  onUndo?: () => void;
  /** Cmd/Ctrl + Shift + Z or Ctrl + Y (when not in editor/input): Redo */
  onRedo?: () => void;
  /** Cmd/Ctrl + S: Save .forma file (works even inside editor) */
  onSave?: () => void;
  /** Cmd/Ctrl + K: Toggle Command Palette (works even inside editor) */
  onToggleCommandPalette?: () => void;
  /** Cmd/Ctrl + D: Duplicate selected part (outside editor) */
  onDuplicate?: () => void;
  /** M: Toggle 3D Tape Measure tool */
  onToggleMeasure?: () => void;
  /** ?: Toggle keyboard shortcut overlay */
  onToggleHelp?: () => void;
  /** Esc: Close help modal -> cancel sketch -> exit gizmo -> clear selection */
  onEscape?: () => void;
}

const NON_TEXT_INPUT_TYPES = new Set([
  'range',
  'button',
  'submit',
  'reset',
  'checkbox',
  'radio',
  'color',
  'file',
]);

/**
 * Returns true when keyboard events originate inside a text-editable surface
 * (CodeMirror `.cm-editor`, `<textarea>`, `<select>`, `contentEditable`, or text `<input>`).
 * Range sliders are excluded so dragging a parameter slider does not block CAD letter hotkeys.
 */
export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof Element)) {
    return false;
  }

  if (target.closest('.cm-editor')) {
    return true;
  }

  if (target instanceof HTMLElement && target.isContentEditable) {
    return true;
  }

  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }

  if (tag === 'INPUT') {
    const inputType = ((target as HTMLInputElement).type || 'text').toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(inputType);
  }

  return false;
}

function isInteractiveControlForSpace(target: EventTarget | null): boolean {
  if (!target || !(target instanceof Element)) return false;
  const tag = target.tagName;
  return (
    tag === 'BUTTON' ||
    tag === 'A' ||
    tag === 'SUMMARY' ||
    tag === 'INPUT' ||
    tag === 'SELECT' ||
    tag === 'TEXTAREA' ||
    Boolean(target.closest('button, a, [role="button"], [role="tab"]'))
  );
}

/**
 * Ergonomic CAD workstation hotkeys matching Fusion 360, Onshape & Blender muscle memory.
 * Automatically ignores bare-letter shortcuts whenever the user is typing in CodeMirror or inputs.
 */
export function useCadHotkeys(handlers: CadHotkeyHandlers): void {
  const handlersRef = useRef<CadHotkeyHandlers>(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const h = handlersRef.current;
      if (h.enabled === false) return;
      if (e.defaultPrevented || e.isComposing) return;

      const key = e.key;
      const lower = key.toLowerCase();
      const mod = e.metaKey || e.ctrlKey;

      // Handle Escape (close modal -> exit gizmo -> clear selection).
      // While sketching, defer Escape to SketchOverlay so it cancels only the
      // active draft / dimension input / calibration before cancelling the sketch.
      if (key === 'Escape' && !mod && !e.altKey) {
        if (h.isSketching) {
          return;
        }
        if (h.onEscape) {
          h.onEscape();
        }
        return;
      }

      // Optional Cmd/Ctrl+S save shortcut (works even while editing code)
      if (mod && !e.altKey && !e.shiftKey && lower === 's') {
        if (h.onSave) {
          e.preventDefault();
          h.onSave();
        }
        return;
      }

      // Cmd/Ctrl+K Command Palette (works even while editing code)
      if (mod && !e.altKey && !e.shiftKey && lower === 'k') {
        if (h.onToggleCommandPalette) {
          e.preventDefault();
          h.onToggleCommandPalette();
        }
        return;
      }

      // Skip all remaining hotkeys if user is typing in CodeMirror, input, textarea, or select
      if (isEditableEventTarget(e.target)) {
        return;
      }

      // Undo / Redo outside editor
      if (mod && !e.altKey && lower === 'z') {
        if (e.shiftKey) {
          if (h.onRedo) {
            e.preventDefault();
            h.onRedo();
          }
        } else if (h.onUndo) {
          e.preventDefault();
          h.onUndo();
        }
        return;
      }

      if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && lower === 'y') {
        if (h.onRedo) {
          e.preventDefault();
          h.onRedo();
        }
        return;
      }

      // Cmd/Ctrl + D -> Duplicate selected part (outside editor)
      if (mod && !e.altKey && !e.shiftKey && lower === 'd') {
        if (h.onDuplicate) {
          e.preventDefault();
          h.onDuplicate();
        }
        return;
      }

      // Ignore any other modifier combinations (Cmd+C, Cmd+R, Cmd+F, Alt+..., etc.)
      if (mod || e.altKey) {
        return;
      }

      // Avoid key-repeat flicker on toggles & modal triggers
      if (e.repeat) {
        return;
      }

      // `?` toggles keyboard shortcuts overlay (Shift+/ on most layouts)
      if (key === '?') {
        if (h.onToggleHelp) {
          e.preventDefault();
          h.onToggleHelp();
        }
        return;
      }

      // Shift+F -> Fit Camera
      if (e.shiftKey && lower === 'f') {
        if (h.onFitCamera) {
          e.preventDefault();
          h.onFitCamera();
        }
        return;
      }

      // Ignore other Shift+key combos
      if (e.shiftKey) {
        return;
      }

      // Space -> Fit Camera (unless focused on an interactive button/control)
      if (e.code === 'Space' || key === ' ') {
        if (!isInteractiveControlForSpace(e.target) && h.onFitCamera) {
          e.preventDefault();
          h.onFitCamera();
        }
        return;
      }

      // X -> Toggle X-Ray (disabled while sketching so X toggles Construction Geometry in SketchOverlay)
      if (lower === 'x') {
        if (h.isSketching) {
          return;
        }
        if (h.onToggleXray) {
          e.preventDefault();
          h.onToggleXray();
        }
        return;
      }

      // E -> Push/Pull Extrude on selected face, OR Finish & Extrude while sketching
      if (lower === 'e') {
        if (h.onExtrude) {
          e.preventDefault();
          h.onExtrude();
        }
        return;
      }

      // Sketch-mode 2D drawing tools: L / R / C / O / P / B / A
      if (h.isSketching) {
        if (lower === 'l' && h.onSetSketchTool) {
          e.preventDefault();
          h.onSetSketchTool('line');
        } else if (lower === 'r' && h.onSetSketchTool) {
          e.preventDefault();
          h.onSetSketchTool('rect');
        } else if (lower === 'c' && h.onSetSketchTool) {
          e.preventDefault();
          h.onSetSketchTool('circle');
        } else if (lower === 'o' && h.onSetSketchTool) {
          e.preventDefault();
          h.onSetSketchTool('slot');
        } else if (lower === 'p' && h.onSetSketchTool) {
          e.preventDefault();
          h.onSetSketchTool('polygon');
        } else if (lower === 'b' && h.onSetSketchTool) {
          e.preventDefault();
          h.onSetSketchTool('spline');
        } else if (lower === 'a' && h.onSetSketchTool) {
          e.preventDefault();
          h.onSetSketchTool('arc');
        }
        return;
      }

      // 3D Design & Modeling hotkeys (when not sketching)
      switch (lower) {
        case 's':
          if (h.onStartSketch) {
            e.preventDefault();
            h.onStartSketch();
          }
          return;
        case 'f':
          if (h.onFillet) {
            e.preventDefault();
            h.onFillet();
          }
          return;
        case 'k':
          if (h.onChamfer) {
            e.preventDefault();
            h.onChamfer();
          }
          return;
        case 'h':
          if (h.onHole) {
            e.preventDefault();
            h.onHole();
          }
          return;
        case 'g':
          if (h.onToggleMoveGizmo) {
            e.preventDefault();
            h.onToggleMoveGizmo();
          }
          return;
        case 'r':
          if (h.onToggleRotateGizmo) {
            e.preventDefault();
            h.onToggleRotateGizmo();
          }
          return;
        case 'm':
          if (h.onToggleMeasure) {
            e.preventDefault();
            h.onToggleMeasure();
          }
          return;
        case '1':
          if (h.onCameraView) {
            e.preventDefault();
            h.onCameraView('top');
          }
          return;
        case '2':
          if (h.onCameraView) {
            e.preventDefault();
            h.onCameraView('front');
          }
          return;
        case '3':
          if (h.onCameraView) {
            e.preventDefault();
            h.onCameraView('right');
          }
          return;
        case '0':
          if (h.onCameraView) {
            e.preventDefault();
            h.onCameraView('iso');
          }
          return;
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
