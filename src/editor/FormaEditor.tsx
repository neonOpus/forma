import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Annotation,
  EditorState,
  RangeSetBuilder,
  StateEffect,
  StateField,
  Transaction,
} from '@codemirror/state';
import {
  Decoration,
  DecorationSet,
  EditorView,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from '@codemirror/commands';
import {
  HighlightStyle,
  StreamLanguage,
  bracketMatching,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language';
import { tags } from '@lezer/highlight';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import type { Diagnostic, Span } from '../dsl/ast';

export interface FormaEditorProps {
  value: string;
  onChange: (nextCode: string) => void;
  diagnostics: Diagnostic[];
  highlightSpan?: Span | null;
}

const KEYWORDS = new Set([
  'param',
  'let',
  'part',
  'fn',
  'if',
  'else',
  'for',
  'in',
  'return',
  'import',
  'as',
]);

const BOOLEANS = new Set(['true', 'false']);

const SEMANTIC_SELECTORS = new Set([
  'top',
  'bottom',
  'front',
  'back',
  'left',
  'right',
  'vertical',
  'horizontal',
  'all',
]);

const CAD_BUILTINS = new Set([
  'box',
  'cylinder',
  'sphere',
  'cone',
  'rect',
  'circle',
  'polygon',
  'slot',
  'polyline',
  'profile',
  'on_plane',
  'extrude',
  'extrude_face',
  'revolve',
  'loft',
  'sweep',
  'fillet',
  'chamfer',
  'shell',
  'hole',
  'union',
  'cut',
  'intersect',
  'translate',
  'rotate',
  'mirror',
  'scale',
  'linear_pattern',
  'polar_pattern',
  'color',
  'opacity',
  'material',
  'sit_on',
  'mate_top',
  'align_xy',
  'mate_concentric',
  'mate_center',
  'mate_flush',
  'edge',
  'face',
  'edges',
  'chain',
  'import_step',
  'spur_gear',
  'hex_bolt',
  'hex_nut',
  'bearing',
  'nema_mount_holes',
  'tube',
  'washer',
  'rib',
  'grid_pattern',
  'text_3d',
  'text_emboss',
  'helix',
  'thread',
  'split_body',
  'sheet_metal',
  'draft',
  'snap_hook',
  'enclosure_lip',
]);

interface FormaStreamState {
  inBlockComment: boolean;
  afterNumber: boolean;
}

const formaLanguage = StreamLanguage.define<FormaStreamState>({
  name: 'forma',
  startState: () => ({
    inBlockComment: false,
    afterNumber: false,
  }),
  copyState: (s) => ({
    inBlockComment: s.inBlockComment,
    afterNumber: s.afterNumber,
  }),
  token(stream, state) {
    // Continue multi-line block comment
    if (state.inBlockComment) {
      state.afterNumber = false;
      const endIdx = stream.string.indexOf('*/', stream.pos);
      if (endIdx === -1) {
        stream.skipToEnd();
      } else {
        stream.pos = endIdx + 2;
        state.inBlockComment = false;
      }
      return 'comment';
    }

    // Unit immediately attached to a numeric literal (e.g., 12.5mm, 0.5in, 45deg, 2cm)
    if (state.afterNumber) {
      state.afterNumber = false;
      if (stream.match(/^(?:mm|cm|in|ft|deg|rad|m)(?![a-zA-Z0-9_])/)) {
        return 'type';
      }
    }

    if (stream.eatSpace()) {
      return null;
    }

    // Line comments
    if (stream.match('//')) {
      stream.skipToEnd();
      return 'comment';
    }

    // Block comments
    if (stream.match('/*')) {
      const endIdx = stream.string.indexOf('*/', stream.pos);
      if (endIdx === -1) {
        state.inBlockComment = true;
        stream.skipToEnd();
      } else {
        stream.pos = endIdx + 2;
      }
      return 'comment';
    }

    // Strings ("..." or '...')
    const ch = stream.peek();
    if (ch === '"' || ch === "'") {
      const quote = stream.next();
      let escaped = false;
      while (!stream.eol()) {
        const c = stream.next();
        if (escaped) {
          escaped = false;
        } else if (c === '\\') {
          escaped = true;
        } else if (c === quote) {
          break;
        }
      }
      return 'string';
    }

    // Pipe operator |>
    if (stream.match('|>')) {
      return 'meta';
    }

    // Range operator ..
    if (stream.match('..')) {
      return 'punctuation';
    }

    // Topological indexed selectors: @face(0), @edge(12)
    if (stream.match(/^@(?:face|edge)\(\s*\d+\s*\)/)) {
      return 'atom';
    }
    if (stream.match(/^@[a-zA-Z_][a-zA-Z0-9_]*/)) {
      return 'atom';
    }

    // Numbers
    if (stream.match(/^\d+(?:\.\d+)?/)) {
      state.afterNumber = true;
      return 'number';
    }

    // Multi-char operators
    if (stream.match(/^(?:==|!=|<=|>=|&&|\|\|)/)) {
      return 'operator';
    }

    // Identifiers, keywords, builtins, semantic selectors, named arg keys
    if (stream.match(/^[a-zA-Z_][a-zA-Z0-9_]*/)) {
      const word = stream.current();
      if (KEYWORDS.has(word)) return 'keyword';
      if (BOOLEANS.has(word)) return 'bool';
      if (SEMANTIC_SELECTORS.has(word)) return 'atom';
      if (CAD_BUILTINS.has(word)) return 'builtin';
      // Named argument label (e.g., edges:, r:, thickness:, d:)
      if (stream.peek() === ':') return 'property';
      return 'variable';
    }

    // Brackets & delimiters
    if (stream.match(/^[()[\]{}]/)) {
      return 'bracket';
    }

    if (stream.match(/^[:,;]/)) {
      return 'punctuation';
    }

    // Single-char operators
    if (stream.match(/^[+\-*/%^=<>!.]/)) {
      return 'operator';
    }

    stream.next();
    return null;
  },
});

const formaHighlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: '#c084fc', fontWeight: '600' },
  { tag: tags.meta, color: '#22d3ee', fontWeight: '700' }, // |> pipe operator
  { tag: tags.standard(tags.variableName), color: '#60a5fa', fontWeight: '500' }, // CAD builtins
  { tag: tags.atom, color: '#f59e0b', fontWeight: '600' }, // @face(0), @edge(12), top, vertical
  { tag: tags.number, color: '#fbbf24' },
  { tag: tags.typeName, color: '#38bdf8', fontWeight: '500' }, // mm, in, deg, cm
  { tag: tags.bool, color: '#fb923c', fontWeight: '600' },
  { tag: tags.string, color: '#34d399' },
  { tag: tags.comment, color: '#5c6b82', fontStyle: 'italic' },
  { tag: tags.propertyName, color: '#93c5fd' }, // named args: edges:, r:, d:
  { tag: tags.variableName, color: '#e2e8f0' },
  { tag: tags.operator, color: '#94a3b8' },
  { tag: tags.punctuation, color: '#64748b' },
  { tag: tags.bracket, color: '#94a3b8' },
]);

const formaEditorTheme = EditorView.theme(
  {
    '&': {
      height: '100%',
      backgroundColor: '#0d1017',
      color: '#e6edf7',
      fontSize: '12.5px',
      fontFamily: "var(--font-mono, 'JetBrains Mono', monospace)",
    },
    '.cm-scroller': {
      overflow: 'auto',
      lineHeight: '1.62',
      fontFamily: "var(--font-mono, 'JetBrains Mono', monospace)",
    },
    '.cm-content': {
      caretColor: '#4f8ef7',
      padding: '10px 0 32px 0',
    },
    '.cm-cursor, .cm-dropCursor': {
      borderLeftColor: '#4f8ef7',
      borderLeftWidth: '2px',
    },
    '.cm-gutters': {
      backgroundColor: '#0d1017',
      color: '#475569',
      borderRight: '1px solid rgba(255, 255, 255, 0.06)',
      minWidth: '42px',
      userSelect: 'none',
    },
    '.cm-lineNumbers .cm-gutterElement': {
      padding: '0 10px 0 8px',
      fontSize: '11px',
      fontVariantNumeric: 'tabular-nums',
    },
    '.cm-activeLine': {
      backgroundColor: 'rgba(79, 142, 247, 0.06)',
    },
    '.cm-activeLineGutter': {
      backgroundColor: 'rgba(79, 142, 247, 0.09)',
      color: '#94a3b8',
    },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
      backgroundColor: 'rgba(79, 142, 247, 0.28)',
    },
    '.cm-matchingBracket': {
      backgroundColor: 'rgba(79, 142, 247, 0.25)',
      outline: '1px solid rgba(79, 142, 247, 0.6)',
      borderRadius: '2px',
      color: '#ffffff !important',
    },
    '.cm-forma-error': {
      textDecoration: 'underline wavy #f43f5e',
      textUnderlineOffset: '3px',
      backgroundColor: 'rgba(244, 63, 94, 0.14)',
      borderRadius: '2px',
    },
    '.cm-forma-warning': {
      textDecoration: 'underline wavy #f59e0b',
      textUnderlineOffset: '3px',
      backgroundColor: 'rgba(245, 158, 11, 0.12)',
      borderRadius: '2px',
    },
    '.cm-forma-highlight': {
      backgroundColor: 'rgba(245, 158, 11, 0.22)',
      outline: '1px solid rgba(245, 158, 11, 0.5)',
      borderRadius: '2px',
    },
  },
  { dark: true }
);

const externalSyncAnnotation = Annotation.define<boolean>();

const setDiagnosticsEffect = StateEffect.define<Diagnostic[]>();
const setHighlightSpanEffect = StateEffect.define<Span | null>();

const diagnosticsField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decos, tr) {
    decos = decos.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setDiagnosticsEffect)) {
        const docLen = tr.state.doc.length;
        const marks: { from: number; to: number; severity: 'error' | 'warning' }[] = [];
        for (const diag of effect.value) {
          let from = Math.max(0, Math.min(diag.span.start, docLen));
          let to = Math.max(from, Math.min(diag.span.end, docLen));
          if (from === to && docLen > 0) {
            const line = tr.state.doc.lineAt(from);
            to = Math.min(line.to, from + 1);
            if (from === to && from > line.from) {
              from = from - 1;
            }
          }
          if (to > from) {
            marks.push({ from, to, severity: diag.severity });
          }
        }
        marks.sort((a, b) => a.from - b.from || a.to - b.to);
        const builder = new RangeSetBuilder<Decoration>();
        for (const m of marks) {
          builder.add(
            m.from,
            m.to,
            Decoration.mark({
              class: m.severity === 'error' ? 'cm-forma-error' : 'cm-forma-warning',
            })
          );
        }
        return builder.finish();
      }
    }
    return decos;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const highlightSpanField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decos, tr) {
    decos = decos.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setHighlightSpanEffect)) {
        const span = effect.value;
        if (!span) return Decoration.none;
        const docLen = tr.state.doc.length;
        const from = Math.max(0, Math.min(span.start, docLen));
        const to = Math.max(from, Math.min(span.end, docLen));
        if (to <= from) return Decoration.none;
        const builder = new RangeSetBuilder<Decoration>();
        builder.add(from, to, Decoration.mark({ class: 'cm-forma-highlight' }));
        return builder.finish();
      }
    }
    return decos;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** Compute minimal single-range diff between oldText and newText to preserve cursor & scroll. */
function computeMinimalChange(
  oldText: string,
  newText: string
): { from: number; to: number; insert: string } | null {
  if (oldText === newText) return null;
  let start = 0;
  const minLen = Math.min(oldText.length, newText.length);
  while (start < minLen && oldText.charCodeAt(start) === newText.charCodeAt(start)) {
    start++;
  }
  let oldEnd = oldText.length;
  let newEnd = newText.length;
  while (
    oldEnd > start &&
    newEnd > start &&
    oldText.charCodeAt(oldEnd - 1) === newText.charCodeAt(newEnd - 1)
  ) {
    oldEnd--;
    newEnd--;
  }
  return {
    from: start,
    to: oldEnd,
    insert: newText.slice(start, newEnd),
  };
}

export const FormaEditor: React.FC<FormaEditorProps> = ({
  value,
  onChange,
  diagnostics,
  highlightSpan = null,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const [cursorPos, setCursorPos] = useState<{ line: number; col: number }>({
    line: 1,
    col: 1,
  });
  const [diagExpanded, setDiagExpanded] = useState(true);

  // Mount CodeMirror 6 instance once
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        history(),
        drawSelection(),
        dropCursor(),
        EditorState.allowMultipleSelections.of(true),
        indentOnInput(),
        bracketMatching(),
        highlightActiveLine(),
        keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
        formaLanguage,
        syntaxHighlighting(formaHighlightStyle),
        formaEditorTheme,
        diagnosticsField,
        highlightSpanField,
        EditorView.updateListener.of((update) => {
          if (update.selectionSet || update.docChanged) {
            const head = update.state.selection.main.head;
            const lineInfo = update.state.doc.lineAt(head);
            setCursorPos({
              line: lineInfo.number,
              col: head - lineInfo.from + 1,
            });
          }
          if (update.docChanged) {
            const isExternal = update.transactions.some((tr) =>
              tr.annotation(externalSyncAnnotation)
            );
            if (!isExternal) {
              onChangeRef.current(update.state.doc.toString());
            }
          }
        }),
      ],
    });

    const view = new EditorView({
      state,
      parent: host,
    });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Surgical external value sync — preserves cursor, selection, and scroll position
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    const diff = computeMinimalChange(current, value);
    if (!diff) return;

    const scrollTop = view.scrollDOM.scrollTop;
    const scrollLeft = view.scrollDOM.scrollLeft;

    view.dispatch({
      changes: diff,
      annotations: [
        externalSyncAnnotation.of(true),
        Transaction.addToHistory.of(false),
      ],
    });

    // Restore scroll coordinates in case a line wrap shifted slightly
    view.scrollDOM.scrollTop = scrollTop;
    view.scrollDOM.scrollLeft = scrollLeft;
  }, [value]);

  // Sync diagnostic underlines
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: setDiagnosticsEffect.of(diagnostics),
    });
    if (diagnostics.length > 0) {
      setDiagExpanded(true);
    }
  }, [diagnostics]);

  // Sync highlighted span
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: setHighlightSpanEffect.of(highlightSpan ?? null),
    });
    if (highlightSpan) {
      const docLen = view.state.doc.length;
      const pos = Math.max(0, Math.min(highlightSpan.start, docLen));
      view.dispatch({
        effects: EditorView.scrollIntoView(pos, { y: 'nearest' }),
      });
    }
  }, [highlightSpan]);

  const jumpToDiagnostic = useCallback((diag: Diagnostic) => {
    const view = viewRef.current;
    if (!view) return;
    const doc = view.state.doc;
    let pos: number;
    if (diag.span.start >= 0 && diag.span.start <= doc.length) {
      pos = diag.span.start;
    } else {
      const safeLine = Math.max(1, Math.min(diag.span.line, doc.lines));
      const lineInfo = doc.line(safeLine);
      pos = Math.min(lineInfo.to, lineInfo.from + Math.max(0, diag.span.col - 1));
    }
    const endPos = Math.max(pos, Math.min(diag.span.end, doc.length));
    view.dispatch({
      selection: { anchor: pos, head: endPos > pos ? endPos : pos },
      effects: EditorView.scrollIntoView(pos, { y: 'center' }),
    });
    view.focus();
  }, []);

  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const warningCount = diagnostics.filter((d) => d.severity === 'warning').length;

  return (
    <div className="forma-editor-root">
      <div className="forma-editor-cm-host" ref={hostRef} />

      {diagnostics.length > 0 && (
        <div className="forma-editor-diagnostics">
          <button
            type="button"
            className="forma-diag-header"
            onClick={() => setDiagExpanded((prev) => !prev)}
          >
            <span className="forma-diag-summary">
              {errorCount > 0 && (
                <span className="forma-diag-badge forma-diag-badge--error">
                  <AlertCircle size={12} />
                  <span className="tabular-nums">
                    {errorCount} {errorCount === 1 ? 'Error' : 'Errors'}
                  </span>
                </span>
              )}
              {warningCount > 0 && (
                <span className="forma-diag-badge forma-diag-badge--warning">
                  <AlertTriangle size={12} />
                  <span className="tabular-nums">
                    {warningCount} {warningCount === 1 ? 'Warning' : 'Warnings'}
                  </span>
                </span>
              )}
            </span>
            <span className="forma-diag-chevron">
              {diagExpanded ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
            </span>
          </button>

          {diagExpanded && (
            <div className="forma-diag-list" role="list">
              {diagnostics.map((diag, idx) => (
                <button
                  key={`${diag.span.line}-${diag.span.col}-${idx}`}
                  type="button"
                  role="listitem"
                  className={`forma-diag-item forma-diag-item--${diag.severity}`}
                  onClick={() => jumpToDiagnostic(diag)}
                  title="Jump to location"
                >
                  <span className="forma-diag-icon">
                    {diag.severity === 'error' ? (
                      <AlertCircle size={12} />
                    ) : (
                      <AlertTriangle size={12} />
                    )}
                  </span>
                  <span className="forma-diag-msg">{diag.message}</span>
                  <span className="forma-diag-loc tabular-nums">
                    Ln {diag.span.line}, Col {diag.span.col}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="forma-editor-footer">
        <span className="forma-editor-footer-status">
          {errorCount === 0 ? (
            <>
              <CheckCircle2 size={12} className="forma-icon-emerald" />
              <span>Forma DSL</span>
            </>
          ) : (
            <>
              <AlertCircle size={12} className="forma-icon-rose" />
              <span>Syntax / Eval issue</span>
            </>
          )}
        </span>
        <span className="forma-editor-cursor tabular-nums">
          Ln {cursorPos.line}, Col {cursorPos.col}
        </span>
      </div>
    </div>
  );
};
