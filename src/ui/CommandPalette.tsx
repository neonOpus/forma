import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  Command,
  CornerDownLeft,
  Cpu,
  Download,
  Eye,
  Layers,
  Search,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';

export interface CommandItem {
  id: string;
  title: string;
  subtitle?: string;
  category:
    | 'Design'
    | 'Standard Parts'
    | 'Primitives'
    | 'View'
    | 'Export'
    | 'Presets'
    | 'AI & Tools';
  shortcut?: string;
  keywords?: string[];
  run: () => void;
}

export interface CommandPaletteProps {
  open: boolean;
  commands: CommandItem[];
  onClose: () => void;
}

type CategoryKey = CommandItem['category'];

const CATEGORY_ORDER: CategoryKey[] = [
  'Design',
  'Primitives',
  'Standard Parts',
  'View',
  'Presets',
  'Export',
  'AI & Tools',
];

const CATEGORY_META: Record<
  CategoryKey,
  { color: string; bg: string; icon: React.ReactNode }
> = {
  Design: {
    color: '#f59e0b',
    bg: 'rgba(245, 158, 11, 0.14)',
    icon: <Sparkles size={13} />,
  },
  'Standard Parts': {
    color: '#fbbf24',
    bg: 'rgba(251, 191, 36, 0.14)',
    icon: <Wrench size={13} />,
  },
  Primitives: {
    color: '#4f8ef7',
    bg: 'rgba(79, 142, 247, 0.15)',
    icon: <Box size={13} />,
  },
  View: {
    color: '#22d3ee',
    bg: 'rgba(34, 211, 238, 0.14)',
    icon: <Eye size={13} />,
  },
  Export: {
    color: '#10b981',
    bg: 'rgba(16, 185, 129, 0.14)',
    icon: <Download size={13} />,
  },
  Presets: {
    color: '#a78bfa',
    bg: 'rgba(167, 139, 250, 0.15)',
    icon: <Layers size={13} />,
  },
  'AI & Tools': {
    color: '#38bdf8',
    bg: 'rgba(56, 189, 248, 0.15)',
    icon: <Cpu size={13} />,
  },
};

const STYLE_ELEMENT_ID = 'forma-command-palette-styles';

const COMMAND_PALETTE_CSS = `
@keyframes forma-cp-fade {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes forma-cp-pop {
  from {
    opacity: 0;
    transform: translateY(-10px) scale(0.975);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

.forma-cp-backdrop {
  position: fixed;
  inset: 0;
  z-index: 9990;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding-top: min(14vh, 112px);
  padding-left: 16px;
  padding-right: 16px;
  background: rgba(5, 8, 15, 0.66);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  animation: forma-cp-fade 120ms ease-out;
}

.forma-cp-modal {
  width: min(620px, 100%);
  max-height: min(72vh, 560px);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 14px;
  background: linear-gradient(180deg, rgba(21, 27, 40, 0.96), rgba(13, 16, 23, 0.98));
  border: 1px solid rgba(255, 255, 255, 0.13);
  box-shadow:
    0 28px 84px rgba(0, 0, 0, 0.72),
    0 0 0 1px rgba(79, 142, 247, 0.16),
    inset 0 1px 0 rgba(255, 255, 255, 0.08);
  color: var(--text-primary, #e6edf7);
  font-family: var(--font-ui, 'Inter', -apple-system, BlinkMacSystemFont, sans-serif);
  animation: forma-cp-pop 145ms cubic-bezier(0.16, 1, 0.3, 1);
}

.forma-cp-search-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 13px 15px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.09);
  background: rgba(19, 23, 34, 0.55);
  flex-shrink: 0;
}

.forma-cp-search-icon {
  color: #4f8ef7;
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
}

.forma-cp-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: #f1f5f9;
  font-family: inherit;
  font-size: 14.5px;
  font-weight: 450;
  caret-color: #4f8ef7;
}

.forma-cp-input::placeholder {
  color: #64748b;
}

.forma-cp-clear-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  border: none;
  background: rgba(255, 255, 255, 0.06);
  color: #94a3b8;
  cursor: pointer;
  padding: 0;
  transition: background 110ms ease, color 110ms ease;
}

.forma-cp-clear-btn:hover {
  background: rgba(255, 255, 255, 0.12);
  color: #f1f5f9;
}

.forma-cp-esc-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: none;
  background: transparent;
  padding: 0;
  cursor: pointer;
  color: #94a3b8;
}

.forma-cp-results {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 8px 8px 10px;
}

.forma-cp-group {
  margin-bottom: 8px;
}

.forma-cp-group:last-child {
  margin-bottom: 0;
}

.forma-cp-group-header {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px 4px;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.07em;
  text-transform: uppercase;
  color: #8294b0;
}

.forma-cp-group-count {
  margin-left: auto;
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-size: 10px;
  font-weight: 600;
  color: #55657e;
  font-variant-numeric: tabular-nums;
}

.forma-cp-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 11px;
  padding: 8px 10px;
  border-radius: 9px;
  border: 1px solid transparent;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
  position: relative;
  transition: background 90ms ease, border-color 90ms ease;
}

.forma-cp-item--active {
  background: linear-gradient(90deg, rgba(79, 142, 247, 0.18), rgba(79, 142, 247, 0.08));
  border-color: rgba(79, 142, 247, 0.38);
}

.forma-cp-item--active::before {
  content: '';
  position: absolute;
  left: 2px;
  top: 7px;
  bottom: 7px;
  width: 3px;
  border-radius: 99px;
  background: #4f8ef7;
}

.forma-cp-item-icon {
  width: 28px;
  height: 28px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  border: 1px solid rgba(255, 255, 255, 0.08);
}

.forma-cp-item-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.forma-cp-item-title {
  font-size: 13px;
  font-weight: 500;
  color: #e6edf7;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.forma-cp-item--active .forma-cp-item-title {
  color: #ffffff;
}

.forma-cp-highlight {
  color: #7ab3ff;
  font-weight: 700;
  background: rgba(79, 142, 247, 0.16);
  border-radius: 2px;
}

.forma-cp-item-subtitle {
  font-size: 11.5px;
  color: #8294b0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.forma-cp-item-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.forma-cp-shortcuts {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}

.forma-cp-kbd {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 21px;
  height: 20px;
  padding: 0 5.5px;
  border-radius: 5px;
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1;
  color: #cbd5e1;
  background: linear-gradient(180deg, rgba(38, 47, 68, 0.92), rgba(24, 30, 45, 0.96));
  border: 1px solid rgba(255, 255, 255, 0.14);
  box-shadow: 0 1.5px 0 rgba(0, 0, 0, 0.55), inset 0 1px 0 rgba(255, 255, 255, 0.08);
}

.forma-cp-item--active .forma-cp-kbd {
  border-color: rgba(79, 142, 247, 0.45);
  color: #eef5ff;
}

.forma-cp-enter-hint {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: 5px;
  background: rgba(79, 142, 247, 0.22);
  color: #8ab8ff;
}

.forma-cp-empty {
  padding: 36px 20px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  color: #8294b0;
}

.forma-cp-empty-title {
  font-size: 13.5px;
  font-weight: 600;
  color: #cbd5e1;
}

.forma-cp-empty-btn {
  margin-top: 4px;
  border: 1px solid rgba(79, 142, 247, 0.4);
  background: rgba(79, 142, 247, 0.14);
  color: #8ab8ff;
  border-radius: 7px;
  padding: 5px 12px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.forma-cp-empty-btn:hover {
  background: rgba(79, 142, 247, 0.24);
}

.forma-cp-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 14px;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
  background: rgba(13, 16, 23, 0.78);
  font-size: 11px;
  color: #64748b;
  flex-shrink: 0;
}

.forma-cp-footer-hints {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.forma-cp-hint {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.forma-cp-brand {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: #7c8da8;
  font-weight: 500;
}
`;

function ensureStylesInjected() {
  if (typeof document === 'undefined') return;
  if (document.getElementById(STYLE_ELEMENT_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ELEMENT_ID;
  style.textContent = COMMAND_PALETTE_CSS;
  document.head.appendChild(style);
}

interface FieldMatch {
  score: number;
  indices: number[];
}

function isWordBoundary(text: string, idx: number): boolean {
  if (idx === 0) return true;
  const prev = text[idx - 1];
  return prev === ' ' || prev === '-' || prev === '_' || prev === '/' || prev === ':';
}

/**
 * Score a single query term against a target string using prefix, word-boundary,
 * contiguous substring, and ordered fuzzy subsequence scoring.
 */
function scoreTermAgainstText(term: string, text: string): FieldMatch | null {
  if (!term) return { score: 0, indices: [] };
  const lower = text.toLowerCase();

  // 1. Exact / prefix / contiguous substring match
  const subIdx = lower.indexOf(term);
  if (subIdx !== -1) {
    const indices: number[] = [];
    for (let i = 0; i < term.length; i++) {
      indices.push(subIdx + i);
    }
    let score = 85;
    if (lower === term) score = 160;
    else if (subIdx === 0) score = 135;
    else if (isWordBoundary(lower, subIdx)) score = 112;
    // Slight preference for shorter, tighter matches
    score += Math.max(0, 14 - Math.floor(subIdx / 2));
    return { score, indices };
  }

  // 2. Ordered fuzzy subsequence match
  let ti = 0;
  let score = 0;
  let consecutive = 0;
  let lastMatch = -2;
  const indices: number[] = [];

  for (let i = 0; i < lower.length && ti < term.length; i++) {
    if (lower[i] === term[ti]) {
      indices.push(i);
      let pts = 8;
      if (i === lastMatch + 1) {
        consecutive++;
        pts += 12 + consecutive * 4;
      } else {
        consecutive = 0;
        if (lastMatch >= 0) {
          pts -= Math.min(6, Math.floor((i - lastMatch - 1) / 3));
        }
      }
      if (isWordBoundary(lower, i)) {
        pts += 14;
      }
      score += pts;
      lastMatch = i;
      ti++;
    }
  }

  if (ti < term.length) return null;
  // Compactness bonus
  const spread = indices[indices.length - 1] - indices[0] + 1;
  const densityBonus = Math.round((term.length / Math.max(1, spread)) * 18);
  return { score: Math.max(10, score + densityBonus), indices };
}

interface ScoredCommand {
  command: CommandItem;
  score: number;
  titleIndices: Set<number>;
}

function scoreCommand(command: CommandItem, rawQuery: string): ScoredCommand | null {
  const trimmed = rawQuery.trim().toLowerCase();
  if (!trimmed) {
    return { command, score: 0, titleIndices: new Set() };
  }

  const terms = trimmed.split(/\s+/).filter(Boolean);
  let totalScore = 0;
  const titleIndices = new Set<number>();

  for (const term of terms) {
    const titleMatch = scoreTermAgainstText(term, command.title);
    const subtitleMatch = command.subtitle
      ? scoreTermAgainstText(term, command.subtitle)
      : null;
    const categoryMatch = scoreTermAgainstText(term, command.category);

    let bestKeywordScore = 0;
    if (command.keywords) {
      for (const kw of command.keywords) {
        const kwMatch = scoreTermAgainstText(term, kw);
        if (kwMatch && kwMatch.score > bestKeywordScore) {
          bestKeywordScore = kwMatch.score;
        }
      }
    }

    const candidates: number[] = [];
    if (titleMatch) {
      candidates.push(titleMatch.score * 1.45);
      for (const idx of titleMatch.indices) titleIndices.add(idx);
    }
    if (bestKeywordScore > 0) {
      candidates.push(bestKeywordScore * 1.05);
    }
    if (categoryMatch) {
      candidates.push(categoryMatch.score * 0.85);
    }
    if (subtitleMatch) {
      candidates.push(subtitleMatch.score * 0.72);
    }

    if (candidates.length === 0) {
      return null;
    }

    totalScore += Math.max(...candidates);
  }

  // Bonus if the entire multi-word query matches title directly
  if (terms.length > 1) {
    const fullTitle = scoreTermAgainstText(trimmed, command.title);
    if (fullTitle) {
      totalScore += fullTitle.score * 0.5;
      for (const idx of fullTitle.indices) titleIndices.add(idx);
    }
  }

  return { command, score: totalScore, titleIndices };
}

function parseShortcutKeys(shortcut: string): string[] {
  const trimmed = shortcut.trim();
  if (!trimmed) return [];
  if (trimmed.includes('+') && trimmed !== '+') {
    return trimmed
      .split('+')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (/\s+/.test(trimmed)) {
    return trimmed.split(/\s+/).filter(Boolean);
  }
  // Split leading macOS modifier glyphs like "⌘⇧Z" or "⌘K"
  const modMatch = trimmed.match(/^([⌘⇧⌥⌃]+)(.+)$/);
  if (modMatch) {
    return [...Array.from(modMatch[1]), modMatch[2]];
  }
  return [trimmed];
}

function renderHighlightedTitle(title: string, indices: Set<number>): React.ReactNode {
  if (indices.size === 0) return title;
  const nodes: React.ReactNode[] = [];
  let buf = '';
  let bufMatched = false;

  for (let i = 0; i < title.length; i++) {
    const matched = indices.has(i);
    if (i === 0) {
      buf = title[i];
      bufMatched = matched;
    } else if (matched === bufMatched) {
      buf += title[i];
    } else {
      nodes.push(
        bufMatched ? (
          <mark key={`m-${i}`} className="forma-cp-highlight">
            {buf}
          </mark>
        ) : (
          <React.Fragment key={`t-${i}`}>{buf}</React.Fragment>
        )
      );
      buf = title[i];
      bufMatched = matched;
    }
  }

  if (buf.length > 0) {
    nodes.push(
      bufMatched ? (
        <mark key="m-end" className="forma-cp-highlight">
          {buf}
        </mark>
      ) : (
        <React.Fragment key="t-end">{buf}</React.Fragment>
      )
    );
  }

  return nodes;
}

interface CommandGroup {
  category: CategoryKey;
  items: ScoredCommand[];
  topScore: number;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  commands,
  onClose,
}) => {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const lastPointerPos = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    ensureStylesInjected();
  }, []);

  // Reset search & focus input whenever modal opens
  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
    lastPointerPos.current = null;
    const raf = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [open]);

  const { groups, flatItems } = useMemo(() => {
    const hasQuery = query.trim().length > 0;
    const bucket = new Map<CategoryKey, ScoredCommand[]>();

    for (const cmd of commands) {
      const scored = scoreCommand(cmd, query);
      if (!scored) continue;
      const list = bucket.get(cmd.category) ?? [];
      list.push(scored);
      bucket.set(cmd.category, list);
    }

    const builtGroups: CommandGroup[] = [];
    for (const [category, items] of bucket.entries()) {
      if (hasQuery) {
        items.sort((a, b) => b.score - a.score);
      }
      const topScore = items.reduce((max, s) => Math.max(max, s.score), 0);
      builtGroups.push({ category, items, topScore });
    }

    builtGroups.sort((a, b) => {
      if (hasQuery && b.topScore !== a.topScore) {
        return b.topScore - a.topScore;
      }
      const ai = CATEGORY_ORDER.indexOf(a.category);
      const bi = CATEGORY_ORDER.indexOf(b.category);
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    });

    const flat: ScoredCommand[] = [];
    for (const g of builtGroups) {
      for (const item of g.items) {
        flat.push(item);
      }
    }

    return { groups: builtGroups, flatItems: flat };
  }, [commands, query]);

  // Reset active highlight to first result when query changes
  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  // Clamp active index if commands list shrinks while open
  useEffect(() => {
    if (flatItems.length === 0) {
      setActiveIndex(0);
    } else if (activeIndex >= flatItems.length) {
      setActiveIndex(flatItems.length - 1);
    }
  }, [flatItems.length, activeIndex]);

  // Keep active row scrolled into view when navigating via keyboard
  useEffect(() => {
    if (!open) return;
    const el = itemRefs.current.get(activeIndex);
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open]);

  const executeItem = useCallback(
    (item: CommandItem) => {
      onClose();
      item.run();
    },
    [onClose]
  );

  // Capture Escape & navigation keys cleanly while palette is open
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        if (flatItems.length > 0) {
          setActiveIndex((idx) => (idx + 1) % flatItems.length);
        }
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        if (flatItems.length > 0) {
          setActiveIndex((idx) => (idx - 1 + flatItems.length) % flatItems.length);
        }
        return;
      }
      if (e.key === 'Enter') {
        const target = e.target;
        if (
          target instanceof HTMLButtonElement &&
          (target.classList.contains('forma-cp-clear-btn') ||
            target.classList.contains('forma-cp-empty-btn') ||
            target.classList.contains('forma-cp-esc-btn'))
        ) {
          return;
        }
        const chosen = flatItems[activeIndex];
        if (chosen) {
          e.preventDefault();
          e.stopPropagation();
          executeItem(chosen.command);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, flatItems, activeIndex, onClose, executeItem]);

  if (!open) return null;

  let runningIdx = 0;

  return (
    <div
      className="forma-cp-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="forma-cp-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Command Palette"
      >
        <div className="forma-cp-search-bar">
          <span className="forma-cp-search-icon" aria-hidden="true">
            <Search size={16} />
          </span>

          <input
            ref={inputRef}
            type="text"
            className="forma-cp-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search CAD commands, primitives, bolts, views, presets..."
            aria-label="Search commands"
            aria-autocomplete="list"
            aria-controls="forma-cp-listbox"
            aria-activedescendant={
              flatItems[activeIndex]
                ? `forma-cp-option-${flatItems[activeIndex].command.id}`
                : undefined
            }
            autoComplete="off"
            spellCheck={false}
          />

          {query.length > 0 && (
            <button
              type="button"
              className="forma-cp-clear-btn"
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
              aria-label="Clear search"
              title="Clear search"
            >
              <X size={13} />
            </button>
          )}

          <button
            type="button"
            className="forma-cp-esc-btn"
            onClick={onClose}
            aria-label="Close command palette"
            title="Close (Esc)"
          >
            <kbd className="forma-cp-kbd">Esc</kbd>
          </button>
        </div>

        <div
          id="forma-cp-listbox"
          className="forma-cp-results"
          role="listbox"
          aria-label="Available commands"
        >
          {groups.length === 0 ? (
            <div className="forma-cp-empty">
              <Search size={22} color="#4f8ef7" />
              <div className="forma-cp-empty-title">
                No commands match &ldquo;{query.trim()}&rdquo;
              </div>
              <div>Try searching for box, fillet, bolt, STL, top view, or sketch.</div>
              {query.length > 0 && (
                <button
                  type="button"
                  className="forma-cp-empty-btn"
                  onClick={() => {
                    setQuery('');
                    inputRef.current?.focus();
                  }}
                >
                  Clear search
                </button>
              )}
            </div>
          ) : (
            groups.map((group) => {
              const meta = CATEGORY_META[group.category];
              return (
                <div key={group.category} className="forma-cp-group" role="group" aria-label={group.category}>
                  <div className="forma-cp-group-header">
                    <span style={{ color: meta.color, display: 'inline-flex' }}>
                      {meta.icon}
                    </span>
                    <span>{group.category}</span>
                    <span className="forma-cp-group-count">{group.items.length}</span>
                  </div>

                  {group.items.map((scored) => {
                    const itemIndex = runningIdx++;
                    const isActive = itemIndex === activeIndex;
                    const { command, titleIndices } = scored;
                    const keys = command.shortcut
                      ? parseShortcutKeys(command.shortcut)
                      : [];

                    return (
                      <button
                        key={command.id}
                        id={`forma-cp-option-${command.id}`}
                        ref={(el) => {
                          if (el) itemRefs.current.set(itemIndex, el);
                          else itemRefs.current.delete(itemIndex);
                        }}
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        className={`forma-cp-item ${isActive ? 'forma-cp-item--active' : ''}`}
                        onMouseMove={(e) => {
                          const prev = lastPointerPos.current;
                          if (prev && prev.x === e.clientX && prev.y === e.clientY) return;
                          lastPointerPos.current = { x: e.clientX, y: e.clientY };
                          if (activeIndex !== itemIndex) {
                            setActiveIndex(itemIndex);
                          }
                        }}
                        onClick={() => executeItem(command)}
                      >
                        <span
                          className="forma-cp-item-icon"
                          style={{
                            color: meta.color,
                            backgroundColor: meta.bg,
                            borderColor: `${meta.color}36`,
                          }}
                        >
                          {meta.icon}
                        </span>

                        <span className="forma-cp-item-body">
                          <span className="forma-cp-item-title">
                            {renderHighlightedTitle(command.title, titleIndices)}
                          </span>
                          {command.subtitle && (
                            <span className="forma-cp-item-subtitle">
                              {command.subtitle}
                            </span>
                          )}
                        </span>

                        <span className="forma-cp-item-right">
                          {keys.length > 0 && (
                            <span className="forma-cp-shortcuts">
                              {keys.map((k, ki) => (
                                <kbd key={`${command.id}-k-${ki}`} className="forma-cp-kbd">
                                  {k}
                                </kbd>
                              ))}
                            </span>
                          )}
                          {isActive && (
                            <span className="forma-cp-enter-hint" aria-hidden="true">
                              <CornerDownLeft size={11} />
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              );
            })
          )}
        </div>

        <div className="forma-cp-footer">
          <div className="forma-cp-footer-hints">
            <span className="forma-cp-hint">
              <kbd className="forma-cp-kbd">↑</kbd>
              <kbd className="forma-cp-kbd">↓</kbd>
              <span>Navigate</span>
            </span>
            <span className="forma-cp-hint">
              <kbd className="forma-cp-kbd">↵</kbd>
              <span>Run</span>
            </span>
            <span className="forma-cp-hint">
              <kbd className="forma-cp-kbd">Esc</kbd>
              <span>Close</span>
            </span>
          </div>

          <span className="forma-cp-brand">
            <Command size={12} color="#4f8ef7" />
            <span>
              {flatItems.length} {flatItems.length === 1 ? 'command' : 'commands'}
            </span>
          </span>
        </div>
      </div>
    </div>
  );
};
