import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowUpFromLine,
  Box,
  ChevronDown,
  ChevronRight,
  CircleDot,
  CircleSlash,
  Code2,
  Combine,
  Copy,
  Crosshair,
  Eye,
  EyeOff,
  FlipHorizontal2,
  GitBranch,
  Grid2x2,
  History,
  Layers,
  Link2,
  Maximize2,
  Move,
  Palette,
  Repeat,
  Rotate3d,
  Scissors,
  Shapes,
  Sparkles,
  SquareDashed,
  Trash2,
  Wrench,
} from 'lucide-react';
import type { Span } from '../dsl/ast';
import {
  buildFeatureTree,
  deleteFeatureStep,
  deleteTreePart,
  type FeatureStep,
  type FeatureTreePart,
  type RollbackTarget,
} from '../dsl/featureTree';
import {
  duplicatePart,
  listSuppressedParts,
  toggleSuppressPart,
} from '../dsl/rewriter';

export type { RollbackTarget };

export interface FeatureTreeProps {
  source: string;
  selectedPartName?: string | null;
  onFocusSpan: (span: Span) => void;
  onDeleteStep: (nextCode: string, label: string) => void;
  onSelectPartName?: (name: string) => void;
  hiddenPartNames?: ReadonlySet<string>;
  onToggleHidePart?: (partName: string) => void;
  onIsolatePart?: (partName: string) => void;
  onShowAllParts?: () => void;
  onFocusPart?: (partName: string) => void;
  rollbackTarget?: RollbackTarget | null;
  onChangeRollback?: (target: RollbackTarget | null) => void;
}

const STYLE_ELEMENT_ID = 'forma-feature-tree-styles';

const FEATURE_TREE_CSS = `
.forma-ft {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--bg-surface, #131722);
  color: var(--text-primary, #e6edf7);
  font-family: var(--font-ui, 'Inter', -apple-system, BlinkMacSystemFont, sans-serif);
  font-size: 12px;
  user-select: none;
}

.forma-ft-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px 9px;
  border-bottom: 1px solid var(--border-hairline, rgba(255, 255, 255, 0.08));
  background: linear-gradient(180deg, rgba(26, 32, 48, 0.55), rgba(19, 23, 34, 0.2));
  flex-shrink: 0;
}

.forma-ft-title-group {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.forma-ft-title {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: #cbd5e1;
}

.forma-ft-count-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 17px;
  padding: 0 5px;
  border-radius: 999px;
  background: rgba(79, 142, 247, 0.14);
  border: 1px solid rgba(79, 142, 247, 0.3);
  color: #8ab8ff;
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.forma-ft-header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.forma-ft-meta-pill {
  font-size: 10px;
  color: var(--text-muted, #64748b);
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-variant-numeric: tabular-nums;
}

.forma-ft-micro-btn {
  border: 1px solid rgba(255, 255, 255, 0.09);
  background: rgba(255, 255, 255, 0.03);
  color: #94a3b8;
  border-radius: 5px;
  padding: 2px 6px;
  font-size: 10px;
  font-weight: 500;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
}

.forma-ft-micro-btn:hover {
  background: rgba(255, 255, 255, 0.08);
  color: #e6edf7;
  border-color: rgba(255, 255, 255, 0.16);
}

.forma-ft-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 8px 8px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.forma-ft-section {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.forma-ft-section-toggle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 4px 6px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: #94a3b8;
  cursor: pointer;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  transition: background 120ms ease, color 120ms ease;
}

.forma-ft-section-toggle:hover {
  background: rgba(255, 255, 255, 0.04);
  color: #cbd5e1;
}

.forma-ft-section-left {
  display: flex;
  align-items: center;
  gap: 5px;
}

.forma-ft-section-badge {
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-size: 10px;
  font-weight: 600;
  color: #64748b;
  background: rgba(255, 255, 255, 0.05);
  border-radius: 999px;
  padding: 1px 6px;
  font-variant-numeric: tabular-nums;
}

.forma-ft-part-card {
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.07);
  background: rgba(13, 16, 23, 0.65);
  overflow: hidden;
  transition: border-color 140ms ease, background 140ms ease, box-shadow 140ms ease;
}

.forma-ft-part-card--selected {
  border-color: rgba(79, 142, 247, 0.5);
  background: linear-gradient(180deg, rgba(79, 142, 247, 0.1), rgba(13, 16, 23, 0.78));
  box-shadow: 0 0 0 1px rgba(79, 142, 247, 0.18), 0 6px 18px rgba(0, 0, 0, 0.25);
}

.forma-ft-part-card--helper {
  background: rgba(13, 16, 23, 0.42);
  border-color: rgba(255, 255, 255, 0.055);
}

.forma-ft-part-card--hidden {
  opacity: 0.54;
  border-style: dashed;
  border-color: rgba(148, 163, 184, 0.22);
}

.forma-ft-part-card--hidden:hover {
  opacity: 0.86;
}

.forma-ft-part-card--hidden .forma-ft-part-name {
  color: #94a3b8;
}

.forma-ft-part-card--rollback {
  border-color: rgba(245, 158, 11, 0.48);
  box-shadow: 0 0 0 1px rgba(245, 158, 11, 0.16);
}

.forma-ft-part-head {
  position: relative;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 6px 4px 4px;
  min-height: 30px;
  transition: background 120ms ease;
}

.forma-ft-part-head:hover {
  background: rgba(255, 255, 255, 0.045);
}

.forma-ft-chevron-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  flex-shrink: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: #64748b;
  cursor: pointer;
  padding: 0;
  transition: background 120ms ease, color 120ms ease;
}

.forma-ft-chevron-btn:hover {
  background: rgba(255, 255, 255, 0.08);
  color: #e6edf7;
}

.forma-ft-part-main-btn {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  border: none;
  background: transparent;
  color: inherit;
  text-align: left;
  padding: 2px 2px;
  cursor: pointer;
  font: inherit;
}

.forma-ft-part-swatch {
  width: 8px;
  height: 8px;
  border-radius: 2.5px;
  flex-shrink: 0;
  box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.22);
}

.forma-ft-kind-tag {
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-size: 9.5px;
  font-weight: 600;
  text-transform: lowercase;
  padding: 1px 4px;
  border-radius: 4px;
  flex-shrink: 0;
}

.forma-ft-kind-tag--part {
  color: #8ab8ff;
  background: rgba(79, 142, 247, 0.14);
}

.forma-ft-kind-tag--let {
  color: #f5b942;
  background: rgba(245, 158, 11, 0.13);
}

.forma-ft-kind-tag--expr {
  color: #94a3b8;
  background: rgba(148, 163, 184, 0.12);
}

.forma-ft-part-name {
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-size: 12px;
  font-weight: 600;
  color: #e6edf7;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.forma-ft-step-count {
  margin-left: auto;
  flex-shrink: 0;
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-size: 10px;
  color: #64748b;
  font-variant-numeric: tabular-nums;
}

.forma-ft-line-badge {
  flex-shrink: 0;
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-size: 10px;
  line-height: 1;
  color: #64748b;
  background: rgba(255, 255, 255, 0.045);
  border: 1px solid rgba(255, 255, 255, 0.06);
  border-radius: 4px;
  padding: 2px 4px;
  font-variant-numeric: tabular-nums;
}

.forma-ft-trash-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  flex-shrink: 0;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: #64748b;
  cursor: pointer;
  padding: 0;
  opacity: 0;
  pointer-events: none;
  transition: opacity 110ms ease, background 120ms ease, color 120ms ease, border-color 120ms ease;
}

.forma-ft-part-head:hover .forma-ft-trash-btn,
.forma-ft-part-head:focus-within .forma-ft-trash-btn,
.forma-ft-step-row:hover .forma-ft-trash-btn,
.forma-ft-step-row:focus-within .forma-ft-trash-btn {
  opacity: 1;
  pointer-events: auto;
}

.forma-ft-trash-btn:hover {
  background: rgba(244, 63, 94, 0.16);
  border-color: rgba(244, 63, 94, 0.42);
  color: #fb7185;
}

.forma-ft-part-hover-actions {
  position: absolute;
  right: 6px;
  top: 50%;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px 3px;
  border-radius: 6px;
  background: rgba(15, 19, 30, 0.96);
  border: 1px solid rgba(255, 255, 255, 0.09);
  box-shadow: -10px 0 14px rgba(13, 16, 23, 0.92);
  opacity: 0;
  pointer-events: none;
  transition: opacity 110ms ease;
  z-index: 2;
}

.forma-ft-part-hover-actions--with-eye {
  right: 30px;
}

.forma-ft-part-head:hover .forma-ft-part-hover-actions,
.forma-ft-part-head:focus-within .forma-ft-part-hover-actions {
  opacity: 1;
  pointer-events: auto;
}

.forma-ft-part-head:hover .forma-ft-line-badge,
.forma-ft-part-head:focus-within .forma-ft-line-badge {
  opacity: 0;
}

.forma-ft-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 21px;
  height: 21px;
  flex-shrink: 0;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: #94a3b8;
  cursor: pointer;
  padding: 0;
  transition: background 120ms ease, color 120ms ease, border-color 120ms ease, opacity 120ms ease;
}

.forma-ft-icon-btn:hover {
  background: rgba(255, 255, 255, 0.09);
  border-color: rgba(255, 255, 255, 0.14);
  color: #e6edf7;
}

.forma-ft-icon-btn--accent:hover,
.forma-ft-icon-btn--active {
  background: rgba(79, 142, 247, 0.16);
  border-color: rgba(79, 142, 247, 0.42);
  color: #93c5fd;
}

.forma-ft-icon-btn--danger:hover {
  background: rgba(244, 63, 94, 0.16);
  border-color: rgba(244, 63, 94, 0.42);
  color: #fb7185;
}

.forma-ft-eye-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  flex-shrink: 0;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: #94a3b8;
  cursor: pointer;
  padding: 0;
  opacity: 0.42;
  transition: opacity 110ms ease, background 120ms ease, color 120ms ease, border-color 120ms ease;
}

.forma-ft-part-head:hover .forma-ft-eye-btn,
.forma-ft-part-head:focus-within .forma-ft-eye-btn {
  opacity: 0.95;
}

.forma-ft-eye-btn:hover {
  opacity: 1;
  background: rgba(79, 142, 247, 0.14);
  border-color: rgba(79, 142, 247, 0.35);
  color: #93c5fd;
}

.forma-ft-eye-btn--hidden {
  opacity: 1;
  color: #fbbf24;
  background: rgba(245, 158, 11, 0.13);
  border-color: rgba(245, 158, 11, 0.32);
}

.forma-ft-eye-btn--hidden:hover {
  background: rgba(245, 158, 11, 0.22);
  border-color: rgba(245, 158, 11, 0.5);
  color: #fde68a;
}

.forma-ft-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  font-size: 11px;
  flex-shrink: 0;
}

.forma-ft-banner--hidden {
  background: linear-gradient(90deg, rgba(56, 189, 248, 0.12), rgba(79, 142, 247, 0.08));
  border-bottom: 1px solid rgba(56, 189, 248, 0.24);
  color: #bae6fd;
}

.forma-ft-banner--rollback {
  background: linear-gradient(90deg, rgba(245, 158, 11, 0.17), rgba(217, 119, 6, 0.08));
  border-bottom: 1px solid rgba(245, 158, 11, 0.38);
  color: #fde68a;
}

.forma-ft-banner-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.forma-ft-banner-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  line-height: 1.3;
}

.forma-ft-banner-text strong {
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-weight: 600;
  color: #fffbeb;
}

.forma-ft-banner-btn {
  flex-shrink: 0;
  border-radius: 5px;
  padding: 2px 7px;
  font-size: 10px;
  font-weight: 600;
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
}

.forma-ft-banner-btn--blue {
  border: 1px solid rgba(56, 189, 248, 0.38);
  background: rgba(56, 189, 248, 0.15);
  color: #e0f2fe;
}

.forma-ft-banner-btn--blue:hover {
  background: rgba(56, 189, 248, 0.28);
  border-color: rgba(56, 189, 248, 0.6);
  color: #ffffff;
}

.forma-ft-banner-btn--amber {
  border: 1px solid rgba(245, 158, 11, 0.45);
  background: rgba(245, 158, 11, 0.18);
  color: #fef3c7;
}

.forma-ft-banner-btn--amber:hover {
  background: rgba(245, 158, 11, 0.32);
  border-color: rgba(251, 191, 36, 0.72);
  color: #ffffff;
}

.forma-ft-rollback-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 5px;
  border-radius: 999px;
  background: rgba(245, 158, 11, 0.16);
  border: 1px solid rgba(245, 158, 11, 0.4);
  color: #fbbf24;
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-size: 9.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.forma-ft-step-row--rolled-out {
  opacity: 0.38;
}

.forma-ft-step-row--rolled-out:hover {
  opacity: 0.74;
}

.forma-ft-step-row--rolled-out .forma-ft-step-label {
  text-decoration: line-through;
  color: #94a3b8;
}

.forma-ft-step-rollback-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 21px;
  height: 21px;
  flex-shrink: 0;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: #94a3b8;
  cursor: pointer;
  padding: 0;
  transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
}

.forma-ft-step-rollback-btn:hover {
  background: rgba(245, 158, 11, 0.16);
  border-color: rgba(245, 158, 11, 0.45);
  color: #fbbf24;
}

.forma-ft-step-rollback-btn--active {
  color: #fbbf24;
  background: rgba(245, 158, 11, 0.15);
  border-color: rgba(245, 158, 11, 0.42);
}

.forma-ft-rollback-bar {
  position: relative;
  z-index: 2;
  margin: 4px 0 5px -8px;
  padding: 5px 6px 4px;
  border-radius: 6px;
  background: linear-gradient(180deg, rgba(245, 158, 11, 0.16), rgba(245, 158, 11, 0.06));
  border: 1px solid rgba(245, 158, 11, 0.42);
  box-shadow: 0 0 12px rgba(245, 158, 11, 0.18), inset 0 2px 0 #f59e0b;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.forma-ft-rollback-bar-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  color: #fde68a;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.02em;
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.forma-ft-rollback-bar-controls {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
}

.forma-ft-rollback-ctrl-btn {
  border: 1px solid rgba(245, 158, 11, 0.38);
  background: rgba(13, 16, 23, 0.72);
  color: #fde68a;
  border-radius: 4px;
  padding: 1px 5px;
  font-size: 9.5px;
  font-weight: 600;
  cursor: pointer;
  line-height: 1.4;
  transition: background 110ms ease, border-color 110ms ease, color 110ms ease;
}

.forma-ft-rollback-ctrl-btn:hover:not(:disabled) {
  background: rgba(245, 158, 11, 0.28);
  border-color: rgba(251, 191, 36, 0.7);
  color: #ffffff;
}

.forma-ft-rollback-ctrl-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.forma-ft-rollback-end-handle {
  position: relative;
  z-index: 2;
  margin: 4px 0 0 -8px;
  padding: 2px 6px;
  border: none;
  background: transparent;
  width: calc(100% + 8px);
  display: flex;
  align-items: center;
  gap: 6px;
  color: rgba(245, 158, 11, 0.55);
  font-size: 9.5px;
  font-weight: 600;
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  cursor: pointer;
  opacity: 0.55;
  transition: opacity 130ms ease, color 130ms ease;
}

.forma-ft-rollback-end-handle::before,
.forma-ft-rollback-end-handle::after {
  content: '';
  flex: 1;
  height: 1.5px;
  border-radius: 999px;
  background: linear-gradient(90deg, rgba(245, 158, 11, 0.15), rgba(245, 158, 11, 0.55));
}

.forma-ft-rollback-end-handle::after {
  background: linear-gradient(90deg, rgba(245, 158, 11, 0.55), rgba(245, 158, 11, 0.15));
}

.forma-ft-rollback-end-handle:hover {
  opacity: 1;
  color: #fbbf24;
}

.forma-ft-steps {
  position: relative;
  padding: 2px 6px 7px 14px;
  border-top: 1px solid rgba(255, 255, 255, 0.05);
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.forma-ft-steps::before {
  content: '';
  position: absolute;
  left: 19px;
  top: 9px;
  bottom: 13px;
  width: 1px;
  background: linear-gradient(
    180deg,
    rgba(79, 142, 247, 0.35),
    rgba(255, 255, 255, 0.1) 50%,
    rgba(245, 158, 11, 0.25)
  );
}

.forma-ft-step-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 4px;
  border-radius: 6px;
  padding: 2px 4px 2px 2px;
  transition: background 110ms ease;
}

.forma-ft-step-row:hover {
  background: rgba(79, 142, 247, 0.1);
}

.forma-ft-step-row:hover .forma-ft-line-badge,
.forma-ft-step-row:focus-within .forma-ft-line-badge,
.forma-ft-step-row--boundary .forma-ft-line-badge {
  opacity: 0;
}

.forma-ft-step-actions {
  position: absolute;
  right: 4px;
  top: 50%;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 1px 2px;
  border-radius: 5px;
  background: rgba(15, 19, 30, 0.94);
  border: 1px solid rgba(255, 255, 255, 0.08);
  box-shadow: -8px 0 12px rgba(13, 16, 23, 0.88);
  opacity: 0;
  pointer-events: none;
  transition: opacity 110ms ease;
  z-index: 2;
}

.forma-ft-step-row:hover .forma-ft-step-actions,
.forma-ft-step-row:focus-within .forma-ft-step-actions {
  opacity: 1;
  pointer-events: auto;
}

.forma-ft-step-actions--pinned {
  opacity: 1;
  pointer-events: auto;
}

.forma-ft-step-btn {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 7px;
  border: none;
  background: transparent;
  color: inherit;
  padding: 3px 2px;
  text-align: left;
  cursor: pointer;
  font: inherit;
}

.forma-ft-step-icon {
  position: relative;
  z-index: 1;
  width: 19px;
  height: 19px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  background: #131722;
  border: 1px solid rgba(255, 255, 255, 0.08);
}

.forma-ft-step-label {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-size: 11px;
  color: #d7e2f2;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.forma-ft-step-label--root {
  color: #eef4ff;
  font-weight: 500;
}

.forma-ft-color-dot {
  width: 9px;
  height: 9px;
  border-radius: 999px;
  flex-shrink: 0;
  border: 1px solid rgba(255, 255, 255, 0.35);
}

.forma-ft-fn-row {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.06);
  background: rgba(13, 16, 23, 0.48);
  color: #cbd5e1;
  cursor: pointer;
  text-align: left;
  transition: background 110ms ease, border-color 110ms ease;
}

.forma-ft-fn-row:hover {
  background: rgba(79, 142, 247, 0.1);
  border-color: rgba(79, 142, 247, 0.3);
}

.forma-ft-fn-name {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-size: 11.5px;
  color: #e2e8f0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.forma-ft-empty {
  margin: 8px 4px;
  padding: 18px 14px;
  border-radius: 10px;
  border: 1px dashed rgba(255, 255, 255, 0.12);
  background: rgba(13, 16, 23, 0.55);
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 7px;
  color: #94a3b8;
}

.forma-ft-empty-title {
  font-size: 12.5px;
  font-weight: 600;
  color: #e6edf7;
}

.forma-ft-empty-desc {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.5;
  color: #8b9bb4;
}

.forma-ft-empty code {
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-size: 10.5px;
  color: #8ab8ff;
  background: rgba(79, 142, 247, 0.12);
  padding: 1px 5px;
  border-radius: 4px;
}

.forma-ft-empty kbd {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 17px;
  padding: 0 4px;
  border-radius: 4px;
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-size: 10px;
  font-weight: 600;
  color: #cbd5e1;
  background: rgba(255, 255, 255, 0.08);
  border: 1px solid rgba(255, 255, 255, 0.14);
}
`;

function ensureStylesInjected() {
  if (typeof document === 'undefined') return;
  const existing = document.getElementById(STYLE_ELEMENT_ID);
  if (existing) {
    if (existing.textContent !== FEATURE_TREE_CSS) {
      existing.textContent = FEATURE_TREE_CSS;
    }
    return;
  }
  const style = document.createElement('style');
  style.id = STYLE_ELEMENT_ID;
  style.textContent = FEATURE_TREE_CSS;
  document.head.appendChild(style);
}

function extractColorFromStep(step: FeatureStep): string | null {
  if (step.op !== 'color' && step.op !== 'material') return null;
  const match = step.label.match(/["']([^"']+)["']/);
  if (!match) return null;
  const raw = match[1].trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(raw) || /^(?:rgb|hsl)a?\(/.test(raw)) {
    return raw;
  }
  return null;
}

function extractPartColor(item: FeatureTreePart): string | null {
  for (let i = item.steps.length - 1; i >= 0; i--) {
    const c = extractColorFromStep(item.steps[i]);
    if (c) return c;
  }
  return null;
}

interface StepVisual {
  icon: React.ReactNode;
  color: string;
  bg: string;
}

function getStepVisual(op: string): StepVisual {
  switch (op) {
    case 'box':
    case 'cylinder':
    case 'sphere':
    case 'cone':
    case 'torus':
    case 'wedge':
    case 'rect':
    case 'circle':
    case 'polygon':
    case 'slot':
    case 'polyline':
    case 'sketch':
      return {
        icon: <Box size={11} />,
        color: '#4f8ef7',
        bg: 'rgba(79, 142, 247, 0.14)',
      };
    case 'cut':
    case 'diff':
    case 'subtract':
      return {
        icon: <Scissors size={11} />,
        color: '#fb7185',
        bg: 'rgba(244, 63, 94, 0.14)',
      };
    case 'union':
    case 'add':
    case 'fuse':
      return {
        icon: <Layers size={11} />,
        color: '#34d399',
        bg: 'rgba(16, 185, 129, 0.14)',
      };
    case 'intersect':
    case 'common':
      return {
        icon: <Combine size={11} />,
        color: '#22d3ee',
        bg: 'rgba(34, 211, 238, 0.14)',
      };
    case 'fillet':
    case 'chamfer':
    case 'draft':
      return {
        icon: <Sparkles size={11} />,
        color: '#f59e0b',
        bg: 'rgba(245, 158, 11, 0.15)',
      };
    case 'shell':
    case 'offset':
    case 'thicken':
      return {
        icon: <SquareDashed size={11} />,
        color: '#a78bfa',
        bg: 'rgba(167, 139, 250, 0.15)',
      };
    case 'extrude':
    case 'loft':
    case 'sweep':
    case 'revolve':
      return {
        icon: <ArrowUpFromLine size={11} />,
        color: '#38bdf8',
        bg: 'rgba(56, 189, 248, 0.15)',
      };
    case 'hole':
    case 'counterbore':
    case 'countersink':
      return {
        icon: <CircleDot size={11} />,
        color: '#f43f5e',
        bg: 'rgba(244, 63, 94, 0.14)',
      };
    case 'color':
    case 'material':
      return {
        icon: <Palette size={11} />,
        color: '#c084fc',
        bg: 'rgba(192, 132, 252, 0.15)',
      };
    case 'translate':
    case 'move':
      return {
        icon: <Move size={11} />,
        color: '#22d3ee',
        bg: 'rgba(34, 211, 238, 0.14)',
      };
    case 'rotate':
      return {
        icon: <Rotate3d size={11} />,
        color: '#22d3ee',
        bg: 'rgba(34, 211, 238, 0.14)',
      };
    case 'mirror':
      return {
        icon: <FlipHorizontal2 size={11} />,
        color: '#22d3ee',
        bg: 'rgba(34, 211, 238, 0.14)',
      };
    case 'linear_pattern':
    case 'polar_pattern':
      return {
        icon: <Grid2x2 size={11} />,
        color: '#10b981',
        bg: 'rgba(16, 185, 129, 0.14)',
      };
    case 'for':
      return {
        icon: <Repeat size={11} />,
        color: '#10b981',
        bg: 'rgba(16, 185, 129, 0.14)',
      };
    case 'sit_on':
    case 'mate_top':
    case 'align_xy':
    case 'mate_concentric':
    case 'mate_center':
    case 'mate_flush':
      return {
        icon: <Link2 size={11} />,
        color: '#38bdf8',
        bg: 'rgba(56, 189, 248, 0.14)',
      };
    case 'ref':
      return {
        icon: <Link2 size={11} />,
        color: '#94a3b8',
        bg: 'rgba(148, 163, 184, 0.12)',
      };
    case 'bolt':
    case 'hex_bolt':
    case 'nut':
    case 'washer':
    case 'bearing':
    case 'gear':
    case 'screw':
    case 'import_step':
      return {
        icon: <Wrench size={11} />,
        color: '#fbbf24',
        bg: 'rgba(251, 191, 36, 0.14)',
      };
    default:
      return {
        icon: <Shapes size={11} />,
        color: '#94a3b8',
        bg: 'rgba(148, 163, 184, 0.12)',
      };
  }
}

export const FeatureTree: React.FC<FeatureTreeProps> = ({
  source,
  selectedPartName,
  onFocusSpan,
  onDeleteStep,
  onSelectPartName,
  hiddenPartNames,
  onToggleHidePart,
  onIsolatePart,
  onShowAllParts,
  onFocusPart,
  rollbackTarget,
  onChangeRollback,
}) => {
  useEffect(() => {
    ensureStylesInjected();
  }, []);

  const model = useMemo(() => buildFeatureTree(source), [source]);

  const partItems = useMemo(
    () => model.items.filter((item) => item.kind === 'part' || item.kind === 'expr'),
    [model.items]
  );
  const helperItems = useMemo(
    () => model.items.filter((item) => item.kind === 'let'),
    [model.items]
  );

  const activeRollbackItem = useMemo(() => {
    if (!rollbackTarget) return null;
    return (
      partItems.find(
        (it) => it.kind === 'part' && it.name === rollbackTarget.partName
      ) ??
      partItems.find(
        (it) => it.kind === 'expr' && it.name === rollbackTarget.partName
      ) ??
      null
    );
  }, [partItems, rollbackTarget]);

  const hiddenCount = hiddenPartNames ? hiddenPartNames.size : 0;

  // Track explicitly toggled item states by stable key (`kind:name`)
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});
  const [helpersOpen, setHelpersOpen] = useState(true);
  const [functionsOpen, setFunctionsOpen] = useState(true);

  const isItemExpanded = (item: FeatureTreePart): boolean => {
    const key = `${item.kind}:${item.name}`;
    if (key in expandedOverrides) return expandedOverrides[key];
    // Parts are expanded by default; helper geometry is compact by default unless no parts exist
    return item.kind !== 'let' || partItems.length === 0;
  };

  const toggleItem = (item: FeatureTreePart) => {
    const key = `${item.kind}:${item.name}`;
    const current = isItemExpanded(item);
    setExpandedOverrides((prev) => ({ ...prev, [key]: !current }));
  };

  const allPartsExpanded =
    partItems.length > 0 && partItems.every((item) => isItemExpanded(item));

  const toggleAllParts = () => {
    const nextState = !allPartsExpanded;
    setExpandedOverrides((prev) => {
      const next = { ...prev };
      for (const item of partItems) {
        next[`${item.kind}:${item.name}`] = nextState;
      }
      return next;
    });
  };

  const handleDeleteStep = (step: FeatureStep) => {
    const nextCode = deleteFeatureStep(source, step);
    if (nextCode !== source) {
      onDeleteStep(nextCode, step.label);
    }
  };

  const handleDeletePart = (item: FeatureTreePart) => {
    const nextCode = deleteTreePart(source, item);
    if (nextCode !== source) {
      const prefix = item.kind === 'expr' ? '' : `${item.kind} `;
      onDeleteStep(nextCode, `${prefix}${item.name}`);
    }
  };

  const renderTreeItem = (item: FeatureTreePart) => {
    const expanded = isItemExpanded(item);
    const isScenePart = item.kind === 'part' || item.kind === 'expr';
    const isSelected = Boolean(
      selectedPartName && item.kind === 'part' && item.name === selectedPartName
    );
    const isHidden = Boolean(isScenePart && hiddenPartNames?.has(item.name));
    const isIsolated = Boolean(
      isScenePart &&
        partItems.length > 1 &&
        hiddenPartNames &&
        !hiddenPartNames.has(item.name) &&
        partItems.every(
          (other) => other.name === item.name || hiddenPartNames.has(other.name)
        )
    );
    const partColor = extractPartColor(item);

    const canRollback = Boolean(
      onChangeRollback && isScenePart && item.steps.length > 1
    );
    const isPartRolledBack = Boolean(
      activeRollbackItem &&
        activeRollbackItem.id === item.id &&
        rollbackTarget &&
        rollbackTarget.stepIndex >= 0 &&
        rollbackTarget.stepIndex < item.steps.length - 1
    );
    const activeRollbackIndex = isPartRolledBack
      ? Math.max(0, Math.min(rollbackTarget!.stepIndex, item.steps.length - 1))
      : item.steps.length - 1;

    const setStepRollback = (stepIdx: number) => {
      if (!onChangeRollback) return;
      if (stepIdx >= item.steps.length - 1) {
        onChangeRollback(null);
        return;
      }
      const clamped = Math.max(0, stepIdx);
      onChangeRollback({
        partName: item.name,
        stepIndex: clamped,
        stepLabel: item.steps[clamped]?.label,
      });
    };

    const showEyeControl = Boolean(isScenePart && onToggleHidePart);

    return (
      <div
        key={item.id}
        className={`forma-ft-part-card ${isSelected ? 'forma-ft-part-card--selected' : ''} ${
          item.kind === 'let' ? 'forma-ft-part-card--helper' : ''
        } ${isHidden ? 'forma-ft-part-card--hidden' : ''} ${
          isPartRolledBack ? 'forma-ft-part-card--rollback' : ''
        }`}
      >
        <div className="forma-ft-part-head">
          <button
            type="button"
            className="forma-ft-chevron-btn"
            onClick={() => toggleItem(item)}
            aria-label={expanded ? `Collapse ${item.name}` : `Expand ${item.name}`}
            aria-expanded={expanded}
          >
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>

          <button
            type="button"
            className="forma-ft-part-main-btn"
            onClick={() => {
              if (item.kind === 'part') {
                onSelectPartName?.(item.name);
              }
              onFocusSpan(item.span);
            }}
            title={`Jump to ${item.kind} ${item.name} (Line ${item.span.line})`}
          >
            {partColor && (
              <span
                className="forma-ft-part-swatch"
                style={{ backgroundColor: partColor }}
              />
            )}
            <span className={`forma-ft-kind-tag forma-ft-kind-tag--${item.kind}`}>
              {item.kind}
            </span>
            <span className="forma-ft-part-name">{item.name}</span>
            {isPartRolledBack ? (
              <span
                className="forma-ft-rollback-pill"
                title={`Rolled back to step ${activeRollbackIndex + 1} of ${item.steps.length}`}
              >
                <History size={9.5} />
                {activeRollbackIndex + 1}/{item.steps.length}
              </span>
            ) : (
              <span className="forma-ft-step-count" title={`${item.steps.length} feature steps`}>
                {item.steps.length}
              </span>
            )}
          </button>

          <span className="forma-ft-line-badge" title={`Line ${item.span.line}`}>
            L{item.span.line}
          </span>

          <div
            className={`forma-ft-part-hover-actions ${
              showEyeControl ? 'forma-ft-part-hover-actions--with-eye' : ''
            }`}
          >
            {isScenePart && onIsolatePart && partItems.length > 1 && (
              <button
                type="button"
                className={`forma-ft-icon-btn forma-ft-icon-btn--accent ${
                  isIsolated ? 'forma-ft-icon-btn--active' : ''
                }`}
                onClick={(e) => {
                  e.stopPropagation();
                  onIsolatePart(item.name);
                }}
                title={
                  isIsolated
                    ? `Isolated: ${item.name} (all other parts hidden)`
                    : `Isolate ${item.name} (hide all others)`
                }
                aria-label={`Isolate ${item.name}`}
                aria-pressed={isIsolated}
              >
                <Crosshair size={11.5} />
              </button>
            )}

            {isScenePart && onFocusPart && (
              <button
                type="button"
                className="forma-ft-icon-btn forma-ft-icon-btn--accent"
                onClick={(e) => {
                  e.stopPropagation();
                  onFocusPart(item.name);
                }}
                title={`Focus & zoom to ${item.name} in 3D`}
                aria-label={`Focus ${item.name}`}
              >
                <Maximize2 size={11} />
              </button>
            )}

            {item.kind === 'part' && (
              <button
                type="button"
                className="forma-ft-icon-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  const res = duplicatePart(source, item.name);
                  onDeleteStep(res.code, `duplicated ${item.name} -> ${res.newPartName}`);
                }}
                title={`Duplicate ${item.name} (⌘D)`}
                aria-label={`Duplicate ${item.name}`}
              >
                <Copy size={11.5} />
              </button>
            )}

            {item.kind === 'part' && (
              <button
                type="button"
                className="forma-ft-icon-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  const res = toggleSuppressPart(source, item.name);
                  onDeleteStep(res.code, `suppressed ${item.name}`);
                }}
                title={`Suppress ${item.name} (comment out in code without deleting)`}
                aria-label={`Suppress ${item.name}`}
              >
                <CircleSlash size={11.5} />
              </button>
            )}

            <button
              type="button"
              className="forma-ft-icon-btn forma-ft-icon-btn--danger"
              onClick={(e) => {
                e.stopPropagation();
                handleDeletePart(item);
              }}
              title={`Delete ${item.kind} ${item.name}`}
              aria-label={`Delete ${item.kind} ${item.name}`}
            >
              <Trash2 size={11.5} />
            </button>
          </div>

          {showEyeControl && (
            <button
              type="button"
              className={`forma-ft-eye-btn ${isHidden ? 'forma-ft-eye-btn--hidden' : ''}`}
              onClick={(e) => {
                e.stopPropagation();
                onToggleHidePart!(item.name);
              }}
              title={isHidden ? 'Show part' : 'Hide part (GPU instant)'}
              aria-label={isHidden ? `Show ${item.name}` : `Hide ${item.name}`}
              aria-pressed={isHidden}
            >
              {isHidden ? <EyeOff size={12} /> : <Eye size={12} />}
            </button>
          )}
        </div>

        {expanded && item.steps.length > 0 && (
          <div className="forma-ft-steps" role="list">
            {item.steps.map((step, idx) => {
              const visual = getStepVisual(step.op);
              const swatch = extractColorFromStep(step);
              const isRolledOut = isPartRolledBack && idx > activeRollbackIndex;
              const isBoundaryStep = isPartRolledBack && idx === activeRollbackIndex;
              const isFinalStep = idx === item.steps.length - 1;
              const showStepRollbackBtn =
                canRollback && (!isFinalStep || isPartRolledBack);

              return (
                <React.Fragment key={step.id}>
                  <div
                    className={`forma-ft-step-row ${
                      isRolledOut ? 'forma-ft-step-row--rolled-out' : ''
                    } ${isBoundaryStep ? 'forma-ft-step-row--boundary' : ''}`}
                    role="listitem"
                  >
                    <button
                      type="button"
                      className="forma-ft-step-btn"
                      onClick={() => {
                        if (item.kind === 'part') {
                          onSelectPartName?.(item.name);
                        }
                        onFocusSpan(step.span);
                      }}
                      title={`${step.label} — click to jump to Line ${step.span.line}`}
                    >
                      <span
                        className="forma-ft-step-icon"
                        style={{
                          color: visual.color,
                          backgroundColor: visual.bg,
                          borderColor: `${visual.color}38`,
                        }}
                      >
                        {visual.icon}
                      </span>

                      <span
                        className={`forma-ft-step-label ${
                          idx === 0 ? 'forma-ft-step-label--root' : ''
                        }`}
                      >
                        {step.label}
                      </span>

                      {swatch && (
                        <span
                          className="forma-ft-color-dot"
                          style={{ backgroundColor: swatch }}
                        />
                      )}
                    </button>

                    <span className="forma-ft-line-badge">L{step.span.line}</span>

                    {(showStepRollbackBtn || step.canDelete) && (
                      <div
                        className={`forma-ft-step-actions ${
                          isBoundaryStep ? 'forma-ft-step-actions--pinned' : ''
                        }`}
                      >
                        {showStepRollbackBtn && (
                          <button
                            type="button"
                            className={`forma-ft-step-rollback-btn ${
                              isBoundaryStep ? 'forma-ft-step-rollback-btn--active' : ''
                            }`}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (isBoundaryStep || isFinalStep) {
                                onChangeRollback?.(null);
                              } else {
                                setStepRollback(idx);
                              }
                            }}
                            title={
                              isBoundaryStep
                                ? 'Active rollback point — click to roll back to end'
                                : isFinalStep
                                  ? 'Roll forward to final feature'
                                  : `Rollback to after step ${idx + 1}/${item.steps.length}: ${step.label}`
                            }
                            aria-label={
                              isBoundaryStep
                                ? `Exit rollback at ${step.label}`
                                : isFinalStep
                                  ? `Roll to end of ${item.name}`
                                  : `Rollback ${item.name} to ${step.label}`
                            }
                            aria-pressed={isBoundaryStep}
                          >
                            <History size={11} />
                          </button>
                        )}

                        {step.canDelete && (
                          <button
                            type="button"
                            className="forma-ft-icon-btn forma-ft-icon-btn--danger"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDeleteStep(step);
                            }}
                            title={`Delete step: ${step.label}`}
                            aria-label={`Delete ${step.label}`}
                          >
                            <Trash2 size={11.5} />
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {isBoundaryStep && (
                    <div
                      className="forma-ft-rollback-bar"
                      role="region"
                      aria-label={`Rollback bar after step ${activeRollbackIndex + 1} of ${item.steps.length}`}
                    >
                      <span
                        className="forma-ft-rollback-bar-label"
                        title={`Rollback Bar (after step ${activeRollbackIndex + 1}/${item.steps.length})`}
                      >
                        <History size={10.5} />
                        <span>
                          Rollback ({activeRollbackIndex + 1}/{item.steps.length})
                        </span>
                      </span>
                      <div className="forma-ft-rollback-bar-controls">
                        <button
                          type="button"
                          className="forma-ft-rollback-ctrl-btn"
                          disabled={activeRollbackIndex <= 0}
                          onClick={(e) => {
                            e.stopPropagation();
                            setStepRollback(activeRollbackIndex - 1);
                          }}
                          title="Step backward to previous feature"
                        >
                          Prev
                        </button>
                        <button
                          type="button"
                          className="forma-ft-rollback-ctrl-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            setStepRollback(activeRollbackIndex + 1);
                          }}
                          title="Step forward to next feature"
                        >
                          Next
                        </button>
                        <button
                          type="button"
                          className="forma-ft-rollback-ctrl-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            onChangeRollback?.(null);
                          }}
                          title="Roll to end (restore all features)"
                        >
                          End
                        </button>
                      </div>
                    </div>
                  )}
                </React.Fragment>
              );
            })}

            {canRollback && !isPartRolledBack && (
              <button
                type="button"
                className="forma-ft-rollback-end-handle"
                onClick={(e) => {
                  e.stopPropagation();
                  setStepRollback(item.steps.length - 2);
                }}
                title={`Roll back ${item.name} one step to preview parametric history`}
              >
                <History size={10} />
                <span>Roll back</span>
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  const suppressedParts = useMemo(() => listSuppressedParts(source), [source]);

  const isEmpty =
    partItems.length === 0 &&
    helperItems.length === 0 &&
    model.functions.length === 0 &&
    suppressedParts.length === 0;

  return (
    <div className="forma-ft" aria-label="Feature History Tree">
      <div className="forma-ft-header">
        <div className="forma-ft-title-group">
          <GitBranch size={13} color="#4f8ef7" />
          <span className="forma-ft-title">Feature Tree</span>
          <span className="forma-ft-count-pill">{partItems.length}</span>
        </div>

        <div className="forma-ft-header-actions">
          {model.paramsCount > 0 && (
            <span className="forma-ft-meta-pill" title="Parametric variables in script">
              {model.paramsCount}p
            </span>
          )}
          {partItems.length > 0 && (
            <button
              type="button"
              className="forma-ft-micro-btn"
              onClick={toggleAllParts}
              title={allPartsExpanded ? 'Collapse all parts' : 'Expand all parts'}
            >
              {allPartsExpanded ? 'Collapse' : 'Expand'}
            </button>
          )}
        </div>
      </div>

      {hiddenCount > 0 && (
        <div
          className="forma-ft-banner forma-ft-banner--hidden"
          role="status"
          aria-live="polite"
        >
          <div className="forma-ft-banner-left">
            <EyeOff size={12} color="#38bdf8" style={{ flexShrink: 0 }} />
            <span className="forma-ft-banner-text">
              {hiddenCount} {hiddenCount === 1 ? 'part' : 'parts'} hidden
            </span>
          </div>
          {onShowAllParts && (
            <button
              type="button"
              className="forma-ft-banner-btn forma-ft-banner-btn--blue"
              onClick={onShowAllParts}
              title="Make all hidden parts visible in 3D"
            >
              Show All
            </button>
          )}
        </div>
      )}

      {rollbackTarget && (
        <div
          className="forma-ft-banner forma-ft-banner--rollback"
          role="status"
          aria-live="polite"
          title="Non-destructive history preview — your .forma source code is untouched"
        >
          <div className="forma-ft-banner-left">
            <History size={12} color="#fbbf24" style={{ flexShrink: 0 }} />
            <span className="forma-ft-banner-text">
              History Preview: <strong>{rollbackTarget.partName}</strong> @ step{' '}
              {activeRollbackItem
                ? `${Math.max(0, Math.min(rollbackTarget.stepIndex, activeRollbackItem.steps.length - 1)) + 1}/${activeRollbackItem.steps.length}`
                : rollbackTarget.stepIndex + 1}
            </span>
          </div>
          {onChangeRollback && (
            <button
              type="button"
              className="forma-ft-banner-btn forma-ft-banner-btn--amber"
              onClick={() => onChangeRollback(null)}
              title="Exit history preview and restore full feature pipeline"
            >
              Roll to End
            </button>
          )}
        </div>
      )}

      <div className="forma-ft-scroll">
        {isEmpty ? (
          <div className="forma-ft-empty">
            <Box size={20} color="#4f8ef7" />
            <div className="forma-ft-empty-title">No feature history yet</div>
            <p className="forma-ft-empty-desc">
              Add a primitive, press <kbd>S</kbd> to sketch, or write a pipeline like{' '}
              <code>part body = box(40mm, 40mm, 12mm)</code>.
            </p>
          </div>
        ) : (
          <>
            {partItems.length > 0 && (
              <section className="forma-ft-section" aria-label="Parts">
                {partItems.map((item) => renderTreeItem(item))}
              </section>
            )}

            {suppressedParts.length > 0 && (
              <section className="forma-ft-section" aria-label="Suppressed Parts">
                <div
                  style={{
                    fontSize: 10,
                    fontWeight: 600,
                    textTransform: 'uppercase',
                    letterSpacing: '0.06em',
                    color: '#64748b',
                    padding: '4px 4px 2px',
                  }}
                >
                  Suppressed ({suppressedParts.length})
                </div>
                {suppressedParts.map((name) => (
                  <div
                    key={name}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '5px 8px',
                      borderRadius: 6,
                      background: 'rgba(255,255,255,0.02)',
                      border: '1px dashed rgba(255,255,255,0.1)',
                      color: '#64748b',
                      fontSize: 11.5,
                      fontFamily: 'JetBrains Mono, monospace',
                    }}
                  >
                    <span style={{ textDecoration: 'line-through' }}>{name}</span>
                    <button
                      type="button"
                      className="forma-ft-micro-btn"
                      onClick={() => {
                        const res = toggleSuppressPart(source, name);
                        onDeleteStep(res.code, `restored ${name}`);
                      }}
                      title={`Unsuppress ${name}`}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: '#93c5fd' }}
                    >
                      <Eye size={11} />
                      <span>Restore</span>
                    </button>
                  </div>
                ))}
              </section>
            )}

            {helperItems.length > 0 && (
              <section className="forma-ft-section" aria-label="Helper Geometry">
                <button
                  type="button"
                  className="forma-ft-section-toggle"
                  onClick={() => setHelpersOpen((o) => !o)}
                  aria-expanded={helpersOpen}
                >
                  <span className="forma-ft-section-left">
                    {helpersOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    <span>Helper Geometry</span>
                  </span>
                  <span className="forma-ft-section-badge">{helperItems.length}</span>
                </button>
                {helpersOpen && helperItems.map((item) => renderTreeItem(item))}
              </section>
            )}

            {model.functions.length > 0 && (
              <section className="forma-ft-section" aria-label="Functions">
                <button
                  type="button"
                  className="forma-ft-section-toggle"
                  onClick={() => setFunctionsOpen((o) => !o)}
                  aria-expanded={functionsOpen}
                >
                  <span className="forma-ft-section-left">
                    {functionsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    <span>Functions</span>
                  </span>
                  <span className="forma-ft-section-badge">{model.functions.length}</span>
                </button>
                {functionsOpen &&
                  model.functions.map((fn) => (
                    <button
                      key={`fn:${fn.name}:${fn.span.start}`}
                      type="button"
                      className="forma-ft-fn-row"
                      onClick={() => onFocusSpan(fn.span)}
                      title={`Jump to fn ${fn.name} (Line ${fn.span.line})`}
                    >
                      <Code2 size={12} color="#f59e0b" />
                      <span className="forma-ft-fn-name">fn {fn.name}()</span>
                      <span className="forma-ft-line-badge">L{fn.span.line}</span>
                    </button>
                  ))}
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
};
