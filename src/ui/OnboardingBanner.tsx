import React from 'react';
import {
  Command,
  MousePointerClick,
  PencilRuler,
  Play,
  Share2,
  Sparkles,
  X,
} from 'lucide-react';

export const ONBOARDING_STORAGE_KEY = 'forma_quickstart_dismissed_v05';

export interface OnboardingBannerProps {
  visible: boolean;
  onDismiss: () => void;
  onStartSketch: () => void;
  onRunSimulate: () => void;
  onOpenPalette: () => void;
  onCopyShareLink: () => void;
}

/**
 * Compact, non-obstructive 30-second first-run quickstart card positioned cleanly
 * in the top-left of the viewport. Dismissible in one click (persisted to localStorage)
 * so returning engineers get 100% unobstructed canvas.
 */
export const OnboardingBanner: React.FC<OnboardingBannerProps> = ({
  visible,
  onDismiss,
  onStartSketch,
  onRunSimulate,
  onOpenPalette,
  onCopyShareLink,
}) => {
  if (!visible) return null;

  return (
    <div
      style={{
        position: 'absolute',
        top: 52,
        left: 14,
        zIndex: 14,
        width: 264,
        borderRadius: 11,
        background: 'rgba(13, 18, 28, 0.88)',
        backdropFilter: 'blur(16px)',
        border: '1px solid rgba(99, 102, 241, 0.34)',
        boxShadow: '0 14px 36px rgba(0, 0, 0, 0.5)',
        padding: '10px 11px 11px',
        color: '#e2e8f0',
        fontFamily:
          'Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, sans-serif',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginBottom: 7,
        }}
      >
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 11,
            fontWeight: 700,
            letterSpacing: '0.03em',
            color: '#c7d2fe',
          }}
        >
          <Sparkles size={12} color="#818cf8" />
          30-Second Quickstart
        </span>
        <button
          type="button"
          onClick={onDismiss}
          title="Dismiss Quickstart"
          aria-label="Dismiss Quickstart"
          style={{
            border: 'none',
            background: 'transparent',
            color: '#94a3b8',
            cursor: 'pointer',
            padding: 2,
            borderRadius: 4,
            display: 'inline-flex',
            alignItems: 'center',
          }}
        >
          <X size={13} />
        </button>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
        <button
          type="button"
          onClick={onStartSketch}
          style={rowBtnStyle}
        >
          <PencilRuler size={12} color="#38bdf8" style={{ flexShrink: 0 }} />
          <span style={{ flex: 1, textAlign: 'left' }}>
            Draw 2D constrained sketch
          </span>
          <kbd style={kbdStyle}>S</kbd>
        </button>

        <div style={hintRowStyle}>
          <MousePointerClick size={12} color="#f59e0b" style={{ flexShrink: 0 }} />
          <span style={{ flex: 1 }}>
            Click face/edge to Push, Fillet or Right-Click
          </span>
        </div>

        <button
          type="button"
          onClick={onRunSimulate}
          style={rowBtnStyle}
        >
          <Play size={12} color="#10b981" style={{ flexShrink: 0 }} />
          <span style={{ flex: 1, textAlign: 'left' }}>
            Simulate gears, drop &amp; FEA stress
          </span>
        </button>

        <div style={{ display: 'flex', gap: 5, marginTop: 2 }}>
          <button
            type="button"
            onClick={onOpenPalette}
            style={{ ...chipBtnStyle, flex: 1 }}
          >
            <Command size={11} />
            <span>Commands</span>
            <kbd style={kbdStyle}>⌘K</kbd>
          </button>
          <button
            type="button"
            onClick={onCopyShareLink}
            style={{ ...chipBtnStyle, flex: 1 }}
          >
            <Share2 size={11} />
            <span>Share URL</span>
          </button>
        </div>
      </div>
    </div>
  );
};

const rowBtnStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 7,
  width: '100%',
  padding: '5px 7px',
  borderRadius: 7,
  border: '1px solid rgba(255, 255, 255, 0.08)',
  background: 'rgba(255, 255, 255, 0.035)',
  color: '#e2e8f0',
  fontSize: 11.2,
  fontWeight: 500,
  cursor: 'pointer',
};

const hintRowStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 7,
  padding: '4px 7px',
  borderRadius: 7,
  background: 'rgba(245, 158, 11, 0.06)',
  border: '1px solid rgba(245, 158, 11, 0.16)',
  color: '#cbd5e1',
  fontSize: 11,
  lineHeight: 1.35,
};

const chipBtnStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 5,
  padding: '5px 7px',
  borderRadius: 7,
  border: '1px solid rgba(99, 102, 241, 0.25)',
  background: 'rgba(99, 102, 241, 0.12)',
  color: '#e0e7ff',
  fontSize: 11,
  fontWeight: 600,
  cursor: 'pointer',
};

const kbdStyle: React.CSSProperties = {
  fontFamily: 'JetBrains Mono, ui-monospace, monospace',
  fontSize: 9.5,
  padding: '1px 4px',
  borderRadius: 4,
  background: 'rgba(15, 23, 42, 0.8)',
  border: '1px solid rgba(255, 255, 255, 0.15)',
  color: '#94a3b8',
};
