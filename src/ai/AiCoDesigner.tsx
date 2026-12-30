import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardCopy,
  ClipboardPaste,
  Cpu,
  Crosshair,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  RotateCcw,
  Settings2,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wand2,
  Wrench,
  X,
} from 'lucide-react';
import { parseForma } from '../dsl/parser';
import type { TessellatedPart } from '../kernel/types';
import type { SelectionTarget } from '../types/selection';
import {
  type AiProvider,
  type AiProviderConfig,
  DEFAULT_PROVIDER_BASE_URLS,
  DEFAULT_PROVIDER_MODELS,
  OLLAMA_RECOMMENDED_MODELS,
  type VerifyCodeResult,
  buildCadPrompt,
  callAiCoDesigner,
  extractFormaCodeFromResponse,
  runCompileVerifyRepairLoop,
  summarizeParts,
} from './promptBuilder';

export type { VerifyCodeResult };

export interface AiCoDesignerProps {
  currentCode: string;
  selection: SelectionTarget | null;
  parts: TessellatedPart[];
  dfmWarnings: string[];
  onApplyCode: (newCode: string) => void;
  onVerifyCode?: (candidateCode: string) => Promise<VerifyCodeResult>;
}

type CoDesignerTab = 'byok' | 'bridge';

interface PipelineStep {
  id: string;
  label: string;
  status: 'active' | 'done' | 'warn' | 'error';
}

interface VerificationOutcome {
  ok: boolean;
  passesUsed: number;
  partCount: number;
  diagnostics: string[];
}

interface StoredAiSettings {
  provider: AiProvider;
  providers: Record<
    AiProvider,
    {
      apiKey: string;
      model: string;
      baseUrl: string;
    }
  >;
}

const STORAGE_KEY = 'forma.ai.codesigner.v1';
const MAX_VERIFY_PASSES = 3;

const PROVIDER_META: Record<
  AiProvider,
  {
    label: string;
    shortLabel: string;
    requiresKey: boolean;
    modelSuggestions: readonly string[];
    keyPlaceholder: string;
  }
> = {
  gemini: {
    label: 'Google Gemini',
    shortLabel: 'Gemini',
    requiresKey: true,
    modelSuggestions: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash'],
    keyPlaceholder: 'AIza...',
  },
  openai: {
    label: 'OpenAI-Compatible',
    shortLabel: 'OpenAI',
    requiresKey: true,
    modelSuggestions: ['gpt-4.1-mini', 'gpt-4o-mini', 'gpt-4o', 'o3-mini'],
    keyPlaceholder: 'sk-...',
  },
  ollama: {
    label: 'Local Ollama',
    shortLabel: 'Ollama',
    requiresKey: false,
    modelSuggestions: OLLAMA_RECOMMENDED_MODELS,
    keyPlaceholder: 'Not required for local Ollama',
  },
};

function createDefaultSettings(): StoredAiSettings {
  return {
    provider: 'gemini',
    providers: {
      gemini: {
        apiKey: '',
        model: DEFAULT_PROVIDER_MODELS.gemini,
        baseUrl: DEFAULT_PROVIDER_BASE_URLS.gemini,
      },
      openai: {
        apiKey: '',
        model: DEFAULT_PROVIDER_MODELS.openai,
        baseUrl: DEFAULT_PROVIDER_BASE_URLS.openai,
      },
      ollama: {
        apiKey: '',
        model: DEFAULT_PROVIDER_MODELS.ollama,
        baseUrl: DEFAULT_PROVIDER_BASE_URLS.ollama,
      },
    },
  };
}

function loadSettings(): StoredAiSettings {
  const defaults = createDefaultSettings();
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<StoredAiSettings>;
    const provider: AiProvider =
      parsed.provider === 'gemini' || parsed.provider === 'openai' || parsed.provider === 'ollama'
        ? parsed.provider
        : defaults.provider;

    return {
      provider,
      providers: {
        gemini: { ...defaults.providers.gemini, ...(parsed.providers?.gemini ?? {}) },
        openai: { ...defaults.providers.openai, ...(parsed.providers?.openai ?? {}) },
        ollama: { ...defaults.providers.ollama, ...(parsed.providers?.ollama ?? {}) },
      },
    };
  } catch {
    return defaults;
  }
}

function saveSettings(settings: StoredAiSettings): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore private-mode / quota storage errors gracefully
  }
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback
  }
  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', '');
    el.style.position = 'fixed';
    el.style.opacity = '0';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

function formatPinnedBadge(selection: SelectionTarget): {
  title: string;
  detail: string;
} {
  const exact =
    selection.exactSelector ??
    (selection.kind === 'face' && selection.face
      ? `@face(${selection.face.index})`
      : selection.kind === 'edge' && selection.edge
        ? `@edge(${selection.edge.index})`
        : null);

  if (selection.kind === 'part') {
    return {
      title: `${selection.partName} · part`,
      detail: 'Whole solid pinned as target',
    };
  }

  const primary = exact ?? selection.suggestedSelector;
  const semanticSuffix =
    selection.semanticSelector && selection.semanticSelector !== primary
      ? ` (${selection.semanticSelector})`
      : '';

  let detail = '';
  if (selection.kind === 'face' && selection.face) {
    const [cx, cy, cz] = selection.face.centroid;
    detail = `${selection.face.geomType} · center (${cx.toFixed(1)}, ${cy.toFixed(1)}, ${cz.toFixed(1)}) mm`;
  } else if (selection.kind === 'edge' && selection.edge) {
    detail = `${selection.edge.geomType} · length ${selection.edge.length.toFixed(1)} mm`;
  }

  return {
    title: `${selection.partName} · ${primary}${semanticSuffix}`,
    detail,
  };
}

interface QuickChip {
  label: string;
  buildPrompt: (sel: SelectionTarget | null) => string;
  dfmOnly?: boolean;
}

const QUICK_CHIPS: QuickChip[] = [
  {
    label: 'Add mounting holes',
    buildPrompt: (sel) =>
      sel && sel.kind === 'face'
        ? `Add 4 symmetric M3 mounting holes (d: 3.4mm) on this pinned face (${sel.exactSelector ?? sel.suggestedSelector}) with parametric bolt_d and margin.`
        : 'Add 4 symmetric M3 mounting holes (d: 3.4mm) with parametric spacing and bolt diameter.',
  },
  {
    label: 'Round sharp edges',
    buildPrompt: (sel) =>
      sel && sel.kind === 'edge'
        ? `Apply a clean parametric fillet to the pinned edge (${sel.exactSelector ?? sel.suggestedSelector}) and break remaining sharp outer corners safely.`
        : 'Add clean parametric fillets to sharp exterior edges while preserving mating surfaces.',
  },
  {
    label: 'Hollow into 2.5mm shell',
    buildPrompt: (sel) =>
      sel && sel.kind === 'face'
        ? `Hollow the part into a 2.5mm uniform wall shell opening the pinned face (${sel.exactSelector ?? sel.suggestedSelector}), with wall thickness exposed as a param.`
        : 'Hollow the main body into a 2.5mm shell open on the top face, with wall thickness exposed as a param.',
  },
  {
    label: 'Make fully parametric',
    buildPrompt: () =>
      'Refactor all hard-coded dimensions into clean top-level `param` declarations with sensible [min..max] ranges, preserving the exact geometry.',
  },
  {
    label: 'Fix DFM overhangs',
    buildPrompt: () =>
      'Modify the geometry to resolve all active DFM & manufacturability warnings (add chamfers/support angles, thicken thin walls, and improve printability/machinability) while keeping key dimensions intact.',
    dfmOnly: true,
  },
];

const FORMA_AI_STYLES = `
.forma-ai-panel {
  display: flex;
  flex-direction: column;
  background: #0f131c;
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 10px;
  color: #e6edf7;
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  font-size: 12px;
  overflow: hidden;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.38);
}

.forma-ai-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 11px;
  background: linear-gradient(180deg, rgba(26, 33, 49, 0.92) 0%, rgba(15, 19, 28, 0.96) 100%);
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  cursor: pointer;
  user-select: none;
  border-left: none;
  border-right: none;
  border-top: none;
  width: 100%;
  color: inherit;
  text-align: left;
}

.forma-ai-header:hover {
  background: linear-gradient(180deg, rgba(33, 42, 62, 0.94) 0%, rgba(18, 23, 35, 0.98) 100%);
}

.forma-ai-header-left {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.forma-ai-logo {
  width: 22px;
  height: 22px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: rgba(79, 142, 247, 0.16);
  border: 1px solid rgba(79, 142, 247, 0.38);
  color: #60a5fa;
  flex-shrink: 0;
}

.forma-ai-title {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: #f1f5f9;
}

.forma-ai-pill {
  font-size: 9.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  padding: 2px 6px;
  border-radius: 999px;
  background: rgba(79, 142, 247, 0.14);
  border: 1px solid rgba(79, 142, 247, 0.3);
  color: #93c5fd;
}

.forma-ai-header-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: #94a3b8;
  flex-shrink: 0;
}

.forma-ai-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 11px 12px;
}

/* Pinned 3D Selection Chip */
.forma-ai-pinned {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 7px 9px;
  border-radius: 7px;
  background: linear-gradient(135deg, rgba(245, 158, 11, 0.15) 0%, rgba(245, 158, 11, 0.06) 100%);
  border: 1px solid rgba(245, 158, 11, 0.45);
  box-shadow: 0 0 14px rgba(245, 158, 11, 0.14);
}

.forma-ai-pinned-row {
  display: flex;
  align-items: center;
  gap: 6px;
  color: #fbbf24;
  font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  font-weight: 600;
  min-width: 0;
}

.forma-ai-pinned-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.forma-ai-pinned-meta {
  font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10px;
  color: rgba(253, 230, 138, 0.78);
  padding-left: 18px;
}

.forma-ai-context-idle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.03);
  border: 1px dashed rgba(255, 255, 255, 0.1);
  color: #94a3b8;
  font-size: 11px;
}

.forma-ai-context-idle-left {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.forma-ai-dfm-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border-radius: 999px;
  background: rgba(245, 158, 11, 0.14);
  border: 1px solid rgba(245, 158, 11, 0.35);
  color: #fbbf24;
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 10px;
  font-weight: 600;
  flex-shrink: 0;
}

/* Mode Tabs */
.forma-ai-tabs {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  padding: 3px;
  border-radius: 7px;
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.07);
}

.forma-ai-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 6px 7px;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: #94a3b8;
  font-family: inherit;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}

.forma-ai-tab:hover {
  color: #e2e8f0;
  background: rgba(255, 255, 255, 0.04);
}

.forma-ai-tab--active {
  background: rgba(79, 142, 247, 0.18);
  border-color: rgba(79, 142, 247, 0.45);
  color: #e0eeff;
}

/* Quick Chips */
.forma-ai-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.forma-ai-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  background: rgba(255, 255, 255, 0.04);
  color: #cbd5e1;
  font-family: inherit;
  font-size: 10.5px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 0.14s ease, background-color 0.14s ease, color 0.14s ease;
}

.forma-ai-chip:hover {
  border-color: rgba(79, 142, 247, 0.5);
  background: rgba(79, 142, 247, 0.14);
  color: #ffffff;
}

.forma-ai-chip--amber {
  border-color: rgba(245, 158, 11, 0.42);
  background: rgba(245, 158, 11, 0.12);
  color: #fde68a;
}

.forma-ai-chip--amber:hover {
  border-color: rgba(245, 158, 11, 0.72);
  background: rgba(245, 158, 11, 0.22);
  color: #ffffff;
}

/* Form Elements */
.forma-ai-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 10.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: #94a3b8;
  margin-bottom: 4px;
}

.forma-ai-textarea,
.forma-ai-input,
.forma-ai-select {
  width: 100%;
  background: #090c12;
  color: #e6edf7;
  border: 1px solid rgba(255, 255, 255, 0.11);
  border-radius: 6px;
  padding: 7px 9px;
  font-family: inherit;
  font-size: 12px;
  outline: none;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.forma-ai-textarea {
  resize: vertical;
  min-height: 68px;
  line-height: 1.45;
}

.forma-ai-textarea--mono,
.forma-ai-input--mono {
  font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
}

.forma-ai-textarea:focus,
.forma-ai-input:focus,
.forma-ai-select:focus {
  border-color: #4f8ef7;
  box-shadow: 0 0 0 2px rgba(79, 142, 247, 0.18);
}

.forma-ai-input-wrap {
  position: relative;
  display: flex;
  align-items: center;
}

.forma-ai-input-wrap .forma-ai-input {
  padding-right: 30px;
}

.forma-ai-eye-btn {
  position: absolute;
  right: 6px;
  border: none;
  background: transparent;
  color: #64748b;
  cursor: pointer;
  padding: 3px;
  display: inline-flex;
}

.forma-ai-eye-btn:hover {
  color: #cbd5e1;
}

/* Provider Selector & Collapsible Config */
.forma-ai-provider-bar {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 4px;
}

.forma-ai-provider-btn {
  padding: 5px 6px;
  border-radius: 5px;
  border: 1px solid rgba(255, 255, 255, 0.09);
  background: rgba(255, 255, 255, 0.03);
  color: #94a3b8;
  font-family: inherit;
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  transition: all 0.14s ease;
}

.forma-ai-provider-btn:hover {
  color: #e2e8f0;
  border-color: rgba(255, 255, 255, 0.18);
}

.forma-ai-provider-btn--active {
  background: rgba(79, 142, 247, 0.16);
  border-color: rgba(79, 142, 247, 0.5);
  color: #93c5fd;
  font-weight: 600;
}

.forma-ai-config-card {
  border-radius: 7px;
  border: 1px solid rgba(255, 255, 255, 0.08);
  background: rgba(255, 255, 255, 0.025);
  overflow: hidden;
}

.forma-ai-config-toggle {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 9px;
  border: none;
  background: transparent;
  color: #94a3b8;
  font-family: inherit;
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
}

.forma-ai-config-toggle:hover {
  background: rgba(255, 255, 255, 0.04);
  color: #e2e8f0;
}

.forma-ai-config-toggle-left {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.forma-ai-model-tag {
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 10px;
  color: #60a5fa;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.forma-ai-config-fields {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 9px 9px;
  border-top: 1px solid rgba(255, 255, 255, 0.07);
}

.forma-ai-model-presets {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 5px;
}

.forma-ai-model-preset {
  padding: 2px 6px;
  border-radius: 4px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  background: rgba(255, 255, 255, 0.03);
  color: #94a3b8;
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 9.5px;
  cursor: pointer;
  transition: all 0.12s ease;
}

.forma-ai-model-preset:hover {
  border-color: rgba(79, 142, 247, 0.45);
  color: #e2e8f0;
}

.forma-ai-model-preset--active {
  background: rgba(79, 142, 247, 0.18);
  border-color: rgba(79, 142, 247, 0.55);
  color: #93c5fd;
  font-weight: 600;
}

.forma-ai-privacy-note {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 10px;
  color: #64748b;
  line-height: 1.35;
}

.forma-ai-ollama-hint {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 7px 8px;
  border-radius: 6px;
  background: rgba(245, 158, 11, 0.09);
  border: 1px solid rgba(245, 158, 11, 0.34);
  color: #fde68a;
  font-size: 10.5px;
  line-height: 1.4;
}

.forma-ai-ollama-hint-title {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-weight: 600;
  color: #fbbf24;
}

.forma-ai-ollama-hint code {
  display: block;
  margin-top: 2px;
  padding: 4px 6px;
  border-radius: 4px;
  background: rgba(6, 8, 13, 0.85);
  border: 1px solid rgba(255, 255, 255, 0.08);
  font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10px;
  color: #e2e8f0;
  overflow-x: auto;
  white-space: nowrap;
}

/* Compile-Verify-Repair Pipeline Progress */
.forma-ai-pipeline {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px 9px;
  border-radius: 7px;
  background: rgba(13, 18, 29, 0.9);
  border: 1px solid rgba(79, 142, 247, 0.25);
}

.forma-ai-pipeline-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 10px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: #93c5fd;
}

.forma-ai-pipeline-steps {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}

.forma-ai-step {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border-radius: 4px;
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 10px;
  border: 1px solid rgba(255, 255, 255, 0.08);
  background: rgba(255, 255, 255, 0.03);
  color: #94a3b8;
}

.forma-ai-step--active {
  border-color: rgba(79, 142, 247, 0.5);
  background: rgba(79, 142, 247, 0.16);
  color: #dbeafe;
}

.forma-ai-step--done {
  border-color: rgba(16, 185, 129, 0.4);
  background: rgba(16, 185, 129, 0.12);
  color: #6ee7b7;
}

.forma-ai-step--warn {
  border-color: rgba(245, 158, 11, 0.45);
  background: rgba(245, 158, 11, 0.14);
  color: #fde68a;
}

.forma-ai-step--error {
  border-color: rgba(244, 63, 94, 0.45);
  background: rgba(244, 63, 94, 0.14);
  color: #fda4af;
}

.forma-ai-step-arrow {
  color: #475569;
  font-size: 10px;
}

/* Action Buttons */
.forma-ai-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.forma-ai-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 7px 10px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: rgba(255, 255, 255, 0.05);
  color: #e6edf7;
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.14s ease;
}

.forma-ai-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.1);
  border-color: rgba(255, 255, 255, 0.22);
}

.forma-ai-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.forma-ai-btn--full {
  flex: 1;
}

.forma-ai-btn--primary {
  background: linear-gradient(135deg, #4f8ef7 0%, #3b7ef0 100%);
  border-color: rgba(147, 197, 253, 0.35);
  color: #ffffff;
  box-shadow: 0 2px 10px rgba(79, 142, 247, 0.28);
}

.forma-ai-btn--primary:hover:not(:disabled) {
  background: linear-gradient(135deg, #5d98f9 0%, #2563eb 100%);
  border-color: rgba(147, 197, 253, 0.55);
}

.forma-ai-btn--amber {
  background: rgba(245, 158, 11, 0.16);
  border-color: rgba(245, 158, 11, 0.45);
  color: #fde68a;
}

.forma-ai-btn--amber:hover:not(:disabled) {
  background: rgba(245, 158, 11, 0.26);
  border-color: rgba(245, 158, 11, 0.7);
  color: #ffffff;
}

.forma-ai-btn--emerald {
  background: rgba(16, 185, 129, 0.18);
  border-color: rgba(16, 185, 129, 0.45);
  color: #6ee7b7;
}

.forma-ai-btn--emerald:hover:not(:disabled) {
  background: rgba(16, 185, 129, 0.28);
  color: #ffffff;
}

/* Banners & Previews */
.forma-ai-error {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 7px 9px;
  border-radius: 6px;
  background: rgba(244, 63, 94, 0.12);
  border: 1px solid rgba(244, 63, 94, 0.35);
  color: #fda4af;
  font-size: 11px;
  line-height: 1.4;
}

.forma-ai-preview-box {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 8px 9px;
  border-radius: 7px;
  background: #0a0d14;
  border: 1px solid rgba(79, 142, 247, 0.3);
}

.forma-ai-preview-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 10.5px;
}

.forma-ai-valid-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 10px;
  font-weight: 600;
}

.forma-ai-valid-pill--ok {
  color: #34d399;
}

.forma-ai-valid-pill--warn {
  color: #fbbf24;
}

.forma-ai-diag-box {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 6px 8px;
  border-radius: 5px;
  background: rgba(245, 158, 11, 0.08);
  border: 1px solid rgba(245, 158, 11, 0.28);
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 10px;
  color: #fde68a;
  line-height: 1.4;
}

.forma-ai-code-pre {
  margin: 0;
  max-height: 160px;
  overflow: auto;
  padding: 7px 8px;
  border-radius: 5px;
  background: #06080d;
  border: 1px solid rgba(255, 255, 255, 0.07);
  font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10.5px;
  line-height: 1.5;
  color: #cbd5e1;
  white-space: pre;
}

.forma-ai-bridge-note {
  font-size: 11px;
  line-height: 1.45;
  color: #94a3b8;
  margin: 0;
}

.forma-ai-divider {
  height: 1px;
  background: rgba(255, 255, 255, 0.07);
  margin: 2px 0;
}

.forma-ai-spin {
  animation: forma-ai-spin 0.9s linear infinite;
}

@keyframes forma-ai-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
`;

export const AiCoDesigner: React.FC<AiCoDesignerProps> = ({
  currentCode,
  selection,
  parts,
  dfmWarnings,
  onApplyCode,
  onVerifyCode,
}) => {
  const [collapsed, setCollapsed] = useState(false);
  const [activeTab, setActiveTab] = useState<CoDesignerTab>('byok');

  // Shared prompt input
  const [instruction, setInstruction] = useState('');
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);

  // BYOK provider settings persisted strictly in localStorage
  const [settings, setSettings] = useState<StoredAiSettings>(() => loadSettings());
  const [configOpen, setConfigOpen] = useState<boolean>(() => {
    const initial = loadSettings();
    const active = initial.providers[initial.provider];
    return PROVIDER_META[initial.provider].requiresKey && !active.apiKey.trim();
  });
  const [showKey, setShowKey] = useState(false);

  // BYOK generation & Compile-Verify-Repair state
  const [isLoading, setIsLoading] = useState(false);
  const [statusLabel, setStatusLabel] = useState<string>('Generating .forma...');
  const [pipelineSteps, setPipelineSteps] = useState<PipelineStep[]>([]);
  const [verificationOutcome, setVerificationOutcome] = useState<VerificationOutcome | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [generatedCode, setGeneratedCode] = useState<string | null>(null);
  const [appliedBanner, setAppliedBanner] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Undo history (last code before AI apply)
  const [previousCode, setPreviousCode] = useState<string | null>(null);

  // Agent Bridge state
  const [copied, setCopied] = useState(false);
  const [inspectPrompt, setInspectPrompt] = useState(false);
  const [bridgePaste, setBridgePaste] = useState('');

  useEffect(() => {
    saveSettings(settings);
  }, [settings]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const activeProvider = settings.provider;
  const activeProviderCfg = settings.providers[activeProvider];
  const providerMeta = PROVIDER_META[activeProvider];

  const httpsOriginForOllama = useMemo(() => {
    if (activeProvider !== 'ollama') return null;
    if (typeof window === 'undefined' || window.location?.protocol !== 'https:') return null;
    const url = (activeProviderCfg.baseUrl || DEFAULT_PROVIDER_BASE_URLS.ollama).trim();
    const isLocalHttp = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(url);
    return isLocalHttp ? window.location.origin : null;
  }, [activeProvider, activeProviderCfg.baseUrl]);

  const partsSummary = useMemo(() => summarizeParts(parts), [parts]);

  const builtPrompt = useMemo(
    () =>
      buildCadPrompt({
        userInstruction: instruction,
        currentCode,
        selection,
        partsSummary,
        dfmWarnings,
      }),
    [instruction, currentCode, selection, partsSummary, dfmWarnings]
  );

  const visibleChips = useMemo(
    () => QUICK_CHIPS.filter((chip) => !chip.dfmOnly || dfmWarnings.length > 0),
    [dfmWarnings.length]
  );

  const pinnedInfo = useMemo(
    () => (selection ? formatPinnedBadge(selection) : null),
    [selection]
  );

  // Live validation of generated BYOK preview
  const generatedValidation = useMemo(() => {
    if (!generatedCode) return null;
    const { diagnostics } = parseForma(generatedCode);
    const errors = diagnostics.filter((d) => d.severity === 'error');
    const lines = generatedCode.split('\n').length;
    return { errors, lines };
  }, [generatedCode]);

  // Live extraction & validation of pasted Agent Bridge response
  const extractedBridgeCode = useMemo(
    () => extractFormaCodeFromResponse(bridgePaste),
    [bridgePaste]
  );

  const bridgeValidation = useMemo(() => {
    if (!extractedBridgeCode) return null;
    const { diagnostics } = parseForma(extractedBridgeCode);
    const errors = diagnostics.filter((d) => d.severity === 'error');
    const lines = extractedBridgeCode.split('\n').length;
    return { errors, lines };
  }, [extractedBridgeCode]);

  const updateProviderField = (field: 'apiKey' | 'model' | 'baseUrl', value: string) => {
    setSettings((prev) => ({
      ...prev,
      providers: {
        ...prev.providers,
        [prev.provider]: {
          ...prev.providers[prev.provider],
          [field]: value,
        },
      },
    }));
  };

  const handleSelectProvider = (provider: AiProvider) => {
    setSettings((prev) => ({ ...prev, provider }));
    setErrorMsg(null);
    const nextCfg = settings.providers[provider];
    if (
      provider === 'ollama' ||
      (PROVIDER_META[provider].requiresKey && !nextCfg.apiKey.trim())
    ) {
      setConfigOpen(true);
    }
  };

  const handleChipClick = (chip: QuickChip) => {
    setInstruction(chip.buildPrompt(selection));
    setErrorMsg(null);
    promptInputRef.current?.focus();
  };

  const handleGenerate = async () => {
    if (isLoading) return;
    setErrorMsg(null);
    setAppliedBanner(null);
    setVerificationOutcome(null);
    setPipelineSteps([]);

    const controller = new AbortController();
    abortRef.current = controller;
    setIsLoading(true);

    const config: AiProviderConfig = {
      provider: activeProvider,
      apiKey: activeProviderCfg.apiKey,
      model: activeProviderCfg.model,
      baseUrl: activeProviderCfg.baseUrl,
    };

    const pushStep = (step: PipelineStep) => {
      setPipelineSteps((prev) => [
        ...prev.map((s) => (s.status === 'active' ? { ...s, status: 'done' as const } : s)),
        step,
      ]);
    };

    const updateLastStep = (patch: Partial<PipelineStep>) => {
      setPipelineSteps((prev) => {
        if (prev.length === 0) return prev;
        const copy = prev.slice();
        copy[copy.length - 1] = { ...copy[copy.length - 1], ...patch };
        return copy;
      });
    };

    try {
      // Single-pass path when no B-Rep verifier callback is wired
      if (!onVerifyCode) {
        setStatusLabel('Generating .forma...');
        const result = await callAiCoDesigner(
          config,
          builtPrompt.systemPrompt,
          builtPrompt.userPrompt,
          controller.signal
        );
        setGeneratedCode(result.code);
        return;
      }

      // Automatic Compile-Verify-Repair loop (up to 3 passes)
      const outcome = await runCompileVerifyRepairLoop({
        config,
        promptInput: {
          userInstruction: instruction,
          currentCode,
          selection,
          partsSummary,
          dfmWarnings,
        },
        verifyCode: onVerifyCode,
        maxPasses: MAX_VERIFY_PASSES,
        signal: controller.signal,
        onProgress: (ev) => {
          if (ev.candidateCode) {
            setGeneratedCode(ev.candidateCode);
          }
          if (ev.phase === 'generating') {
            const label = `Pass ${ev.pass}/${ev.maxPasses}: Generating...`;
            setStatusLabel(label);
            pushStep({ id: `gen-${ev.pass}`, label, status: 'active' });
          } else if (ev.phase === 'repairing') {
            const count = Math.max(1, ev.errorCount ?? 1);
            const label = `Pass ${ev.pass}/${ev.maxPasses}: Auto-fixing ${count} kernel ${
              count === 1 ? 'error' : 'errors'
            }...`;
            setStatusLabel(label);
            pushStep({ id: `fix-${ev.pass}`, label, status: 'active' });
          } else if (ev.phase === 'compiling') {
            setStatusLabel(`Pass ${ev.pass}/${ev.maxPasses}: Compiling B-Rep...`);
            pushStep({
              id: `compile-${ev.pass}`,
              label: 'Compiling B-Rep...',
              status: 'active',
            });
          } else if (ev.phase === 'verified') {
            const pCount = ev.partCount ?? 1;
            updateLastStep({ status: 'done' });
            pushStep({
              id: `verified-${ev.pass}`,
              label: `Verified ✓ (${pCount} ${pCount === 1 ? 'part' : 'parts'})`,
              status: 'done',
            });
          } else if (ev.phase === 'failed') {
            const count = Math.max(1, ev.errorCount ?? 1);
            updateLastStep({
              label: `${count} kernel ${count === 1 ? 'error' : 'errors'}`,
              status: ev.pass < ev.maxPasses ? 'warn' : 'error',
            });
          }
        },
      });

      setGeneratedCode(outcome.code);
      setVerificationOutcome({
        ok: outcome.ok,
        passesUsed: outcome.passesUsed,
        partCount: outcome.partCount,
        diagnostics: outcome.diagnostics,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setErrorMsg('Generation cancelled.');
      } else {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
      setPipelineSteps((prev) =>
        prev.map((s) => (s.status === 'active' ? { ...s, status: 'error' } : s))
      );
    } finally {
      setIsLoading(false);
      abortRef.current = null;
    }
  };

  const handleCancel = () => {
    abortRef.current?.abort();
  };

  const handleApplyToEditor = (nextCode: string, sourceLabel: string) => {
    if (!nextCode.trim()) return;
    setPreviousCode(currentCode);
    onApplyCode(nextCode);
    setAppliedBanner(`Applied ${sourceLabel} to editor`);
  };

  const handleRevertPrevious = () => {
    if (previousCode === null) return;
    onApplyCode(previousCode);
    setPreviousCode(null);
    setAppliedBanner('Reverted to previous code');
  };

  const handleCopyContextPrompt = async () => {
    const ok = await copyToClipboard(builtPrompt.fullClipboardPrompt);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } else {
      setErrorMsg('Clipboard access blocked. Expand "Inspect prompt" to copy manually.');
      setInspectPrompt(true);
    }
  };

  const approxTokens = Math.ceil(builtPrompt.fullClipboardPrompt.length / 4);

  return (
    <section className="forma-ai-panel" aria-label="AI Co-Designer">
      <style>{FORMA_AI_STYLES}</style>

      {/* Collapsible Header */}
      <button
        type="button"
        className="forma-ai-header"
        onClick={() => setCollapsed((prev) => !prev)}
        aria-expanded={!collapsed}
      >
        <span className="forma-ai-header-left">
          <span className="forma-ai-logo">
            <Sparkles size={13} />
          </span>
          <span className="forma-ai-title">AI Co-Designer</span>
          <span className="forma-ai-pill">
            {onVerifyCode ? 'Auto-Verify' : 'Open · BYOK'}
          </span>
        </span>
        <span className="forma-ai-header-right">
          {selection && (
            <Crosshair size={12} color="#f59e0b" aria-label="Pinned 3D selection active" />
          )}
          {collapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
        </span>
      </button>

      {!collapsed && (
        <div className="forma-ai-body">
          {/* Pinned 3D Context Chip */}
          {pinnedInfo ? (
            <div className="forma-ai-pinned" role="status" aria-live="polite">
              <div className="forma-ai-pinned-row">
                <Crosshair size={12} style={{ flexShrink: 0 }} />
                <span className="forma-ai-pinned-text" title={`Pinned: ${pinnedInfo.title}`}>
                  Pinned: {pinnedInfo.title}
                </span>
              </div>
              {pinnedInfo.detail && (
                <span className="forma-ai-pinned-meta">{pinnedInfo.detail}</span>
              )}
            </div>
          ) : (
            <div className="forma-ai-context-idle">
              <span className="forma-ai-context-idle-left">
                <Crosshair size={12} />
                <span>
                  {parts.length > 0
                    ? `${parts.length} ${parts.length === 1 ? 'part' : 'parts'} grounded · click face/edge to pin`
                    : 'Click any 3D face or edge to pin target'}
                </span>
              </span>
              {dfmWarnings.length > 0 && (
                <span className="forma-ai-dfm-badge" title={dfmWarnings.join('\n')}>
                  <AlertTriangle size={10} />
                  {dfmWarnings.length} DFM
                </span>
              )}
            </div>
          )}

          {/* Mode Tabs */}
          <div className="forma-ai-tabs" role="tablist" aria-label="AI Co-Designer Mode">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'byok'}
              className={`forma-ai-tab ${activeTab === 'byok' ? 'forma-ai-tab--active' : ''}`}
              onClick={() => setActiveTab('byok')}
            >
              <Cpu size={12} />
              <span>Generate (BYOK)</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'bridge'}
              className={`forma-ai-tab ${activeTab === 'bridge' ? 'forma-ai-tab--active' : ''}`}
              onClick={() => setActiveTab('bridge')}
            >
              <Terminal size={12} />
              <span>Agent Bridge</span>
            </button>
          </div>

          {/* Quick Engineering Prompt Chips */}
          <div className="forma-ai-chips" aria-label="Quick engineering prompts">
            {visibleChips.map((chip) => (
              <button
                key={chip.label}
                type="button"
                className={`forma-ai-chip ${chip.dfmOnly ? 'forma-ai-chip--amber' : ''}`}
                onClick={() => handleChipClick(chip)}
              >
                {chip.dfmOnly ? <AlertTriangle size={10} /> : <Wand2 size={10} />}
                <span>{chip.label}</span>
              </button>
            ))}
          </div>

          {/* Shared Engineering Prompt Input */}
          <div>
            <div className="forma-ai-label">
              <span>Engineering Instruction</span>
              {instruction.trim().length > 0 && (
                <button
                  type="button"
                  onClick={() => setInstruction('')}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    color: '#64748b',
                    cursor: 'pointer',
                    fontSize: '10px',
                    padding: 0,
                  }}
                >
                  Clear
                </button>
              )}
            </div>
            <textarea
              ref={promptInputRef}
              className="forma-ai-textarea"
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && activeTab === 'byok') {
                  e.preventDefault();
                  void handleGenerate();
                }
              }}
              placeholder={
                selection
                  ? 'e.g., Add 4 M3 mounting holes around this face with 4mm edge margin...'
                  : 'e.g., Add a reinforced mounting flange with 6mm ribs and M4 bolt holes...'
              }
            />
          </div>

          {/* TAB 1: GENERATE (BYOK DIRECT API + AUTO-VERIFY-REPAIR) */}
          {activeTab === 'byok' && (
            <>
              {/* Provider Selector */}
              <div className="forma-ai-provider-bar" role="group" aria-label="AI Provider">
                {(['gemini', 'openai', 'ollama'] as AiProvider[]).map((prov) => (
                  <button
                    key={prov}
                    type="button"
                    className={`forma-ai-provider-btn ${
                      activeProvider === prov ? 'forma-ai-provider-btn--active' : ''
                    }`}
                    onClick={() => handleSelectProvider(prov)}
                  >
                    {PROVIDER_META[prov].shortLabel}
                  </button>
                ))}
              </div>

              {/* Collapsible Provider API Key & Model Settings */}
              <div className="forma-ai-config-card">
                <button
                  type="button"
                  className="forma-ai-config-toggle"
                  onClick={() => setConfigOpen((prev) => !prev)}
                  aria-expanded={configOpen}
                >
                  <span className="forma-ai-config-toggle-left">
                    <Settings2 size={12} />
                    <span>{providerMeta.label}</span>
                    <span className="forma-ai-model-tag">{activeProviderCfg.model}</span>
                  </span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                    {providerMeta.requiresKey && !activeProviderCfg.apiKey.trim() && (
                      <KeyRound size={11} color="#f59e0b" />
                    )}
                    {configOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                  </span>
                </button>

                {configOpen && (
                  <div className="forma-ai-config-fields">
                    {providerMeta.requiresKey && (
                      <div>
                        <label className="forma-ai-label" htmlFor="forma-ai-api-key">
                          <span>API Key</span>
                        </label>
                        <div className="forma-ai-input-wrap">
                          <input
                            id="forma-ai-api-key"
                            type={showKey ? 'text' : 'password'}
                            className="forma-ai-input forma-ai-input--mono"
                            value={activeProviderCfg.apiKey}
                            onChange={(e) => updateProviderField('apiKey', e.target.value)}
                            placeholder={providerMeta.keyPlaceholder}
                            autoComplete="off"
                            spellCheck={false}
                          />
                          <button
                            type="button"
                            className="forma-ai-eye-btn"
                            onClick={() => setShowKey((prev) => !prev)}
                            title={showKey ? 'Hide API key' : 'Show API key'}
                            aria-label={showKey ? 'Hide API key' : 'Show API key'}
                          >
                            {showKey ? <EyeOff size={13} /> : <Eye size={13} />}
                          </button>
                        </div>
                      </div>
                    )}

                    <div>
                      <label className="forma-ai-label" htmlFor="forma-ai-model">
                        <span>Model</span>
                        {activeProvider === 'ollama' && (
                          <span style={{ fontSize: '9.5px', color: '#60a5fa', textTransform: 'none' }}>
                            Local Open-Weights
                          </span>
                        )}
                      </label>
                      <input
                        id="forma-ai-model"
                        type="text"
                        list={`forma-ai-models-${activeProvider}`}
                        className="forma-ai-input forma-ai-input--mono"
                        value={activeProviderCfg.model}
                        onChange={(e) => updateProviderField('model', e.target.value)}
                        placeholder={DEFAULT_PROVIDER_MODELS[activeProvider]}
                      />
                      <datalist id={`forma-ai-models-${activeProvider}`}>
                        {providerMeta.modelSuggestions.map((m) => (
                          <option key={m} value={m} />
                        ))}
                      </datalist>

                      {activeProvider === 'ollama' && (
                        <div className="forma-ai-model-presets" role="group" aria-label="Ollama model presets">
                          {OLLAMA_RECOMMENDED_MODELS.map((presetModel) => (
                            <button
                              key={presetModel}
                              type="button"
                              className={`forma-ai-model-preset ${
                                activeProviderCfg.model === presetModel
                                  ? 'forma-ai-model-preset--active'
                                  : ''
                              }`}
                              onClick={() => updateProviderField('model', presetModel)}
                            >
                              {presetModel}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    <div>
                      <label className="forma-ai-label" htmlFor="forma-ai-baseurl">
                        <span>Endpoint Base URL</span>
                      </label>
                      <input
                        id="forma-ai-baseurl"
                        type="text"
                        className="forma-ai-input forma-ai-input--mono"
                        value={activeProviderCfg.baseUrl}
                        onChange={(e) => updateProviderField('baseUrl', e.target.value)}
                        placeholder={DEFAULT_PROVIDER_BASE_URLS[activeProvider]}
                      />
                    </div>

                    {httpsOriginForOllama && (
                      <div className="forma-ai-ollama-hint" role="note">
                        <span className="forma-ai-ollama-hint-title">
                          <AlertTriangle size={11} style={{ flexShrink: 0 }} />
                          <span>HTTPS → Local Ollama Setup</span>
                        </span>
                        <span>
                          Start Ollama with CORS enabled for this origin, and allow local network
                          (HTTPS → localhost) requests if prompted by Chrome/Edge/Brave:
                        </span>
                        <code>{`OLLAMA_ORIGINS="${httpsOriginForOllama}" ollama serve`}</code>
                        <span style={{ color: 'rgba(253, 230, 138, 0.8)' }}>
                          Safari blocks HTTP localhost from HTTPS — use Gemini/OpenAI or run Forma
                          locally.
                        </span>
                      </div>
                    )}

                    <div className="forma-ai-privacy-note">
                      <ShieldCheck size={12} style={{ flexShrink: 0, color: '#10b981' }} />
                      <span>
                        {activeProvider === 'ollama'
                          ? 'Runs 100% locally via Ollama with spatial grounding & auto-repair.'
                          : 'Keys stay strictly in localStorage and talk directly to your selected endpoint.'}
                      </span>
                    </div>
                  </div>
                )}
              </div>

              {/* Generate Action Row */}
              <div className="forma-ai-actions">
                <button
                  type="button"
                  className="forma-ai-btn forma-ai-btn--primary forma-ai-btn--full"
                  onClick={() => void handleGenerate()}
                  disabled={isLoading || !instruction.trim()}
                >
                  {isLoading ? (
                    <>
                      <Loader2 size={13} className="forma-ai-spin" />
                      <span>{statusLabel}</span>
                    </>
                  ) : (
                    <>
                      <Sparkles size={13} />
                      <span>
                        {onVerifyCode ? 'Generate & Verify .forma' : 'Generate .forma'}
                      </span>
                    </>
                  )}
                </button>
                {isLoading && (
                  <button
                    type="button"
                    className="forma-ai-btn"
                    onClick={handleCancel}
                    title="Cancel request"
                    aria-label="Cancel request"
                  >
                    <X size={13} />
                  </button>
                )}
              </div>

              {/* Live Compile-Verify-Repair Progress Trail */}
              {pipelineSteps.length > 0 && (
                <div className="forma-ai-pipeline" role="status" aria-live="polite">
                  <div className="forma-ai-pipeline-title">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                      <Wrench size={11} />
                      <span>Compile · Verify · Repair Loop</span>
                    </span>
                    <span style={{ fontFamily: 'JetBrains Mono, monospace', color: '#64748b' }}>
                      max {MAX_VERIFY_PASSES}×
                    </span>
                  </div>
                  <div className="forma-ai-pipeline-steps">
                    {pipelineSteps.map((step, idx) => (
                      <React.Fragment key={step.id}>
                        {idx > 0 && <span className="forma-ai-step-arrow">→</span>}
                        <span className={`forma-ai-step forma-ai-step--${step.status}`}>
                          {step.status === 'active' && (
                            <Loader2 size={10} className="forma-ai-spin" />
                          )}
                          {step.status === 'done' && <Check size={10} />}
                          {step.status === 'warn' && <AlertTriangle size={10} />}
                          {step.status === 'error' && <AlertCircle size={10} />}
                          <span>{step.label}</span>
                        </span>
                      </React.Fragment>
                    ))}
                  </div>
                </div>
              )}

              {/* Error Reporting */}
              {errorMsg && (
                <div className="forma-ai-error" role="alert">
                  <AlertCircle size={13} style={{ flexShrink: 0, marginTop: '1px' }} />
                  <span>{errorMsg}</span>
                </div>
              )}

              {/* Generated Code Preview + Apply / Revert */}
              {generatedCode && generatedValidation && (
                <div className="forma-ai-preview-box">
                  <div className="forma-ai-preview-header">
                    {verificationOutcome ? (
                      <span
                        className={`forma-ai-valid-pill ${
                          verificationOutcome.ok
                            ? 'forma-ai-valid-pill--ok'
                            : 'forma-ai-valid-pill--warn'
                        }`}
                      >
                        {verificationOutcome.ok ? (
                          <>
                            <CheckCircle2 size={12} />
                            <span>
                              B-Rep Verified ✓ · {verificationOutcome.partCount}{' '}
                              {verificationOutcome.partCount === 1 ? 'part' : 'parts'}
                              {verificationOutcome.passesUsed > 1
                                ? ` (healed pass ${verificationOutcome.passesUsed}/${MAX_VERIFY_PASSES})`
                                : ''}
                            </span>
                          </>
                        ) : (
                          <>
                            <AlertTriangle size={12} />
                            <span>
                              {verificationOutcome.diagnostics.length} unresolved{' '}
                              {verificationOutcome.diagnostics.length === 1 ? 'error' : 'errors'}{' '}
                              after {verificationOutcome.passesUsed} passes
                            </span>
                          </>
                        )}
                      </span>
                    ) : (
                      <span
                        className={`forma-ai-valid-pill ${
                          generatedValidation.errors.length === 0
                            ? 'forma-ai-valid-pill--ok'
                            : 'forma-ai-valid-pill--warn'
                        }`}
                      >
                        {generatedValidation.errors.length === 0 ? (
                          <>
                            <CheckCircle2 size={12} />
                            <span>Valid .forma · {generatedValidation.lines} lines</span>
                          </>
                        ) : (
                          <>
                            <AlertTriangle size={12} />
                            <span>
                              {generatedValidation.errors.length} syntax{' '}
                              {generatedValidation.errors.length === 1 ? 'issue' : 'issues'}
                            </span>
                          </>
                        )}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setGeneratedCode(null);
                        setVerificationOutcome(null);
                        setPipelineSteps([]);
                      }}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        color: '#64748b',
                        cursor: 'pointer',
                        padding: 0,
                      }}
                      title="Dismiss preview"
                      aria-label="Dismiss preview"
                    >
                      <X size={12} />
                    </button>
                  </div>

                  {verificationOutcome &&
                    !verificationOutcome.ok &&
                    verificationOutcome.diagnostics.length > 0 && (
                      <div className="forma-ai-diag-box">
                        {verificationOutcome.diagnostics.slice(0, 3).map((d, i) => (
                          <div key={i}>• {d}</div>
                        ))}
                      </div>
                    )}

                  <pre className="forma-ai-code-pre">{generatedCode}</pre>

                  <div className="forma-ai-actions">
                    <button
                      type="button"
                      className="forma-ai-btn forma-ai-btn--emerald forma-ai-btn--full"
                      onClick={() => handleApplyToEditor(generatedCode, 'AI draft')}
                    >
                      <Check size={13} />
                      <span>Apply to Editor</span>
                    </button>
                    {previousCode !== null && (
                      <button
                        type="button"
                        className="forma-ai-btn forma-ai-btn--amber"
                        onClick={handleRevertPrevious}
                        title="Revert editor to code before last AI apply"
                      >
                        <RotateCcw size={12} />
                        <span>Revert</span>
                      </button>
                    )}
                  </div>
                </div>
              )}
            </>
          )}

          {/* TAB 2: ZERO-KEY EXTERNAL AGENT BRIDGE */}
          {activeTab === 'bridge' && (
            <>
              <p className="forma-ai-bridge-note">
                No API key needed. Copy a precision context packet (DSL spec, spatial bounds sheet,
                current code, pinned 3D geometry &amp; DFM warnings) into Antigravity, Claude Code,
                Cursor, or ChatGPT, then paste the reply below.
              </p>

              <div className="forma-ai-actions">
                <button
                  type="button"
                  className="forma-ai-btn forma-ai-btn--primary forma-ai-btn--full"
                  onClick={() => void handleCopyContextPrompt()}
                >
                  {copied ? (
                    <>
                      <Check size={13} />
                      <span>Copied Context Prompt!</span>
                    </>
                  ) : (
                    <>
                      <ClipboardCopy size={13} />
                      <span>Copy Full Context Prompt</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  className="forma-ai-btn"
                  onClick={() => setInspectPrompt((prev) => !prev)}
                  title="Preview clipboard prompt"
                >
                  <span style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: '10px' }}>
                    ~{approxTokens}t
                  </span>
                </button>
              </div>

              {inspectPrompt && (
                <pre className="forma-ai-code-pre" style={{ maxHeight: '130px' }}>
                  {builtPrompt.fullClipboardPrompt}
                </pre>
              )}

              <div className="forma-ai-divider" />

              <div>
                <div className="forma-ai-label">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                    <ClipboardPaste size={11} />
                    <span>Paste Returned .forma Code</span>
                  </span>
                  {bridgePaste && (
                    <button
                      type="button"
                      onClick={() => setBridgePaste('')}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        color: '#64748b',
                        cursor: 'pointer',
                        fontSize: '10px',
                        padding: 0,
                      }}
                    >
                      Clear
                    </button>
                  )}
                </div>
                <textarea
                  className="forma-ai-textarea forma-ai-textarea--mono"
                  value={bridgePaste}
                  onChange={(e) => setBridgePaste(e.target.value)}
                  placeholder={'Paste raw .forma code or a full ```forma markdown response...'}
                />
              </div>

              {extractedBridgeCode && bridgeValidation && (
                <div className="forma-ai-preview-box">
                  <div className="forma-ai-preview-header">
                    <span
                      className={`forma-ai-valid-pill ${
                        bridgeValidation.errors.length === 0
                          ? 'forma-ai-valid-pill--ok'
                          : 'forma-ai-valid-pill--warn'
                      }`}
                    >
                      {bridgeValidation.errors.length === 0 ? (
                        <>
                          <CheckCircle2 size={12} />
                          <span>Ready · {bridgeValidation.lines} lines extracted</span>
                        </>
                      ) : (
                        <>
                          <AlertTriangle size={12} />
                          <span>
                            {bridgeValidation.errors.length} syntax{' '}
                            {bridgeValidation.errors.length === 1 ? 'issue' : 'issues'}:{' '}
                            {bridgeValidation.errors[0]?.message}
                          </span>
                        </>
                      )}
                    </span>
                  </div>

                  <pre className="forma-ai-code-pre" style={{ maxHeight: '120px' }}>
                    {extractedBridgeCode}
                  </pre>

                  <div className="forma-ai-actions">
                    <button
                      type="button"
                      className="forma-ai-btn forma-ai-btn--emerald forma-ai-btn--full"
                      onClick={() => handleApplyToEditor(extractedBridgeCode, 'pasted .forma code')}
                    >
                      <Check size={13} />
                      <span>Apply to Editor</span>
                    </button>
                  </div>
                </div>
              )}
            </>
          )}

          {/* Persistent Undo / Applied Confirmation Bar */}
          {(previousCode !== null || appliedBanner) && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '6px',
                padding: '6px 8px',
                borderRadius: '6px',
                background: 'rgba(255, 255, 255, 0.03)',
                border: '1px solid rgba(255, 255, 255, 0.08)',
                fontSize: '11px',
                color: '#94a3b8',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                <CheckCircle2 size={12} color="#10b981" />
                <span>{appliedBanner ?? 'Last AI edit active'}</span>
              </span>
              {previousCode !== null && (
                <button
                  type="button"
                  className="forma-ai-btn forma-ai-btn--amber"
                  style={{ padding: '4px 8px', fontSize: '10.5px' }}
                  onClick={handleRevertPrevious}
                >
                  <RotateCcw size={11} />
                  <span>Revert Previous</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
};
