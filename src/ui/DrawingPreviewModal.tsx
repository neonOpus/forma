import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  Compass,
  Download,
  Eye,
  EyeOff,
  FileText,
  Layers,
  Loader2,
  Maximize2,
  Printer,
  Scissors,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  getAnalysisClient,
  isAnalysisCancelledError,
} from '../analysis/analysisClient';
import type { DfmReport } from '../analysis/dfm';
import type {
  DrawingSheetResult,
  DrawingTheme,
} from '../export/drawingSheet';
import type { TessellatedPart } from '../kernel/types';

export interface DrawingPreviewModalProps {
  open: boolean;
  title: string;
  parts: TessellatedPart[];
  partsKey?: string;
  dfmReport: DfmReport | null;
  onClose: () => void;
}

type ZoomOption = 'fit' | 75 | 100 | 125 | 150;

const ZOOM_STEPS: readonly ZoomOption[] = ['fit', 75, 100, 125, 150];
const NUMERIC_ZOOMS: readonly (75 | 100 | 125 | 150)[] = [75, 100, 125, 150];
const BASE_SHEET_WIDTH_PX = 960;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const DrawingPreviewModal: React.FC<DrawingPreviewModalProps> = ({
  open,
  title,
  parts,
  partsKey,
  dfmReport,
  onClose,
}) => {
  const [theme, setTheme] = useState<DrawingTheme>('technical');
  const [showHiddenLines, setShowHiddenLines] = useState<boolean>(true);
  const [showSectionView, setShowSectionView] = useState<boolean>(false);
  const [sectionAxis, setSectionAxis] = useState<'X' | 'Y'>('Y');
  const [zoom, setZoom] = useState<ZoomOption>('fit');
  const [statusNotice, setStatusNotice] = useState<{
    kind: 'info' | 'warning';
    text: string;
  } | null>(null);
  const [sheet, setSheet] = useState<DrawingSheetResult | null>(null);
  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  const [genError, setGenError] = useState<string | null>(null);

  const effectivePartsKey = useMemo(() => {
    if (partsKey) return partsKey;
    return parts.length === 0
      ? 'empty'
      : parts.map((p) => `${p.id}:${p.contentHash ?? p.positions.length}`).join('|');
  }, [partsKey, parts]);

  // Generate 2D ISO drawing & BVH HLR asynchronously off the main thread via AnalysisWorker
  useEffect(() => {
    if (!open) {
      getAnalysisClient().cancel('drawingSheet');
      setIsGenerating(false);
      return;
    }

    let cancelled = false;
    setIsGenerating(true);
    setGenError(null);

    getAnalysisClient()
      .generateDrawingSheet(
        parts,
        {
          title: title || 'Forma CAD Drawing',
          dfmReport,
          theme,
          showHiddenLines,
          showSectionView,
          sectionAxis,
        },
        effectivePartsKey
      )
      .then((result) => {
        if (!cancelled) {
          setSheet(result);
          setIsGenerating(false);
        }
      })
      .catch((err) => {
        if (cancelled || isAnalysisCancelledError(err)) return;
        setGenError(err instanceof Error ? err.message : String(err));
        setIsGenerating(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    open,
    parts,
    effectivePartsKey,
    title,
    dfmReport,
    theme,
    showHiddenLines,
    showSectionView,
    sectionAxis,
  ]);

  // Auto-clear transient status notices
  useEffect(() => {
    if (!statusNotice) return;
    const timer = window.setTimeout(() => setStatusNotice(null), 3200);
    return () => window.clearTimeout(timer);
  }, [statusNotice]);

  // Capture-phase Escape handler + zoom shortcuts while modal is open
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        e.stopPropagation();
        setZoom((prev) => {
          if (prev === 'fit') return 125;
          const idx = NUMERIC_ZOOMS.indexOf(prev);
          return idx >= 0 && idx < NUMERIC_ZOOMS.length - 1
            ? NUMERIC_ZOOMS[idx + 1]
            : prev;
        });
      } else if (e.key === '-') {
        e.preventDefault();
        e.stopPropagation();
        setZoom((prev) => {
          if (prev === 'fit') return 75;
          const idx = NUMERIC_ZOOMS.indexOf(prev);
          return idx > 0 ? NUMERIC_ZOOMS[idx - 1] : prev;
        });
      } else if (e.key === '0') {
        e.preventDefault();
        e.stopPropagation();
        setZoom('fit');
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose]);

  const handleDownloadSvg = useCallback(() => {
    if (!sheet) return;
    const blob = new Blob([sheet.svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = sheet.filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatusNotice({ kind: 'info', text: `Downloaded ${sheet.filename}` });
  }, [sheet]);

  const handlePrintPdf = useCallback(() => {
    if (!sheet) return;
    const printWindow = window.open('', '_blank', 'width=1180,height=840');
    if (!printWindow) {
      setStatusNotice({
        kind: 'warning',
        text: 'Pop-up blocked — allow pop-ups to print or save as PDF.',
      });
      return;
    }

    const docTitle = escapeHtml(`${title || 'Forma Drawing'} — A4 Blueprint`);
    const bgColor = theme === 'blueprint' ? '#0b1c36' : '#ffffff';
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${docTitle}</title>
  <style>
    @page {
      size: A4 landscape;
      margin: 0;
    }
    html, body {
      margin: 0;
      padding: 0;
      width: 297mm;
      height: 210mm;
      background: ${bgColor};
      overflow: hidden;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .sheet-root {
      width: 297mm;
      height: 210mm;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .sheet-root svg {
      width: 297mm;
      height: 210mm;
      display: block;
    }
    @media screen {
      html, body {
        width: 100%;
        height: 100%;
        background: #0d1017;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .sheet-root {
        box-shadow: 0 20px 60px rgba(0, 0, 0, 0.65);
      }
    }
  </style>
</head>
<body>
  <div class="sheet-root">${sheet.svg}</div>
</body>
</html>`;

    printWindow.document.open();
    printWindow.document.write(html);
    printWindow.document.close();

    window.setTimeout(() => {
      try {
        printWindow.focus();
        printWindow.print();
      } catch {
        // Ignore if user closed the print preview window early
      }
    }, 180);
  }, [sheet, title, theme]);

  const handleStepZoom = useCallback((direction: -1 | 1) => {
    setZoom((prev) => {
      if (prev === 'fit') {
        return direction > 0 ? 125 : 75;
      }
      const idx = NUMERIC_ZOOMS.indexOf(prev);
      if (idx < 0) return 100;
      const next = Math.max(0, Math.min(NUMERIC_ZOOMS.length - 1, idx + direction));
      return NUMERIC_ZOOMS[next];
    });
  }, []);

  if (!open) return null;

  const isFit = zoom === 'fit';
  const paperWidthPx = isFit ? undefined : Math.round((BASE_SHEET_WIDTH_PX * zoom) / 100);
  const paperHeightPx = isFit ? undefined : Math.round(((BASE_SHEET_WIDTH_PX * zoom) / 100) * (210 / 297));

  return (
    <div
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 120,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 18,
        background: 'rgba(6, 9, 15, 0.78)',
        backdropFilter: 'blur(12px)',
        WebkitBackdropFilter: 'blur(12px)',
        fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif',
      }}
    >
      {/* Scoped rule so embedded A4 SVG scales crisply to its exact paper box */}
      <style>{`
        .forma-drawing-paper svg {
          width: 100%;
          height: 100%;
          display: block;
        }
      `}</style>

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="forma-drawing-modal-title"
        style={{
          width: 'min(1320px, calc(100vw - 36px))',
          height: 'min(900px, calc(100vh - 36px))',
          display: 'flex',
          flexDirection: 'column',
          borderRadius: 14,
          background: 'rgba(15, 19, 29, 0.94)',
          border: '1px solid rgba(255, 255, 255, 0.13)',
          boxShadow:
            '0 28px 80px rgba(0, 0, 0, 0.78), 0 0 0 1px rgba(79, 142, 247, 0.14)',
          overflow: 'hidden',
          color: '#e6edf7',
        }}
      >
        {/* Top Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            padding: '12px 16px',
            borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
            background: 'rgba(19, 24, 37, 0.88)',
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 11, minWidth: 0 }}>
            <span
              style={{
                width: 32,
                height: 32,
                borderRadius: 8,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                background:
                  theme === 'blueprint'
                    ? 'rgba(56, 189, 248, 0.16)'
                    : 'rgba(79, 142, 247, 0.16)',
                border:
                  theme === 'blueprint'
                    ? '1px solid rgba(56, 189, 248, 0.4)'
                    : '1px solid rgba(79, 142, 247, 0.38)',
                color: theme === 'blueprint' ? '#38bdf8' : '#60a5fa',
                flexShrink: 0,
              }}
            >
              <Compass size={16} />
            </span>

            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <h2
                  id="forma-drawing-modal-title"
                  style={{
                    margin: 0,
                    fontSize: 14,
                    fontWeight: 650,
                    color: '#f1f5f9',
                    letterSpacing: '-0.01em',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  2D Engineering Drawing
                </h2>

                {/* Auto-calculated Scale & Sheet Spec Badges */}
                <span
                  className="tabular-nums"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    padding: '2px 8px',
                    borderRadius: 999,
                    fontSize: 11,
                    fontWeight: 600,
                    fontFamily: 'JetBrains Mono, ui-monospace, monospace',
                    background: 'rgba(16, 185, 129, 0.14)',
                    border: '1px solid rgba(16, 185, 129, 0.36)',
                    color: '#6ee7b7',
                  }}
                >
                  Scale {sheet?.scaleLabel ?? '…'}
                </span>

                <span
                  className="tabular-nums"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    padding: '2px 8px',
                    borderRadius: 999,
                    fontSize: 11,
                    fontWeight: 500,
                    fontFamily: 'JetBrains Mono, ui-monospace, monospace',
                    background: 'rgba(255, 255, 255, 0.05)',
                    border: '1px solid rgba(255, 255, 255, 0.11)',
                    color: '#cbd5e1',
                  }}
                >
                  A4 Landscape · 297×210 mm
                </span>

                <span
                  className="tabular-nums"
                  title={
                    sheet?.hlrStats
                      ? `HLR: ${sheet.hlrStats.visibleEdges} visible, ${sheet.hlrStats.hiddenEdges} hidden (${sheet.hlrStats.hlrMs.toFixed(1)} ms)`
                      : 'Hidden-Line Removal'
                  }
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    padding: '2px 8px',
                    borderRadius: 999,
                    fontSize: 11,
                    fontWeight: 600,
                    fontFamily: 'JetBrains Mono, ui-monospace, monospace',
                    background: showHiddenLines
                      ? 'rgba(56, 189, 248, 0.14)'
                      : 'rgba(255, 255, 255, 0.05)',
                    border: showHiddenLines
                      ? '1px solid rgba(56, 189, 248, 0.38)'
                      : '1px solid rgba(255, 255, 255, 0.11)',
                    color: showHiddenLines ? '#7dd3fc' : '#94a3b8',
                  }}
                >
                  HLR
                  {sheet?.hlrStats
                    ? showHiddenLines
                      ? ` · ${sheet.hlrStats.hiddenEdges}H`
                      : ' · Clean'
                    : ''}
                </span>

                {showSectionView && (
                  <span
                    className="tabular-nums"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      padding: '2px 8px',
                      borderRadius: 999,
                      fontSize: 11,
                      fontWeight: 600,
                      fontFamily: 'JetBrains Mono, ui-monospace, monospace',
                      background: 'rgba(251, 191, 36, 0.14)',
                      border: '1px solid rgba(251, 191, 36, 0.4)',
                      color: '#fde68a',
                    }}
                  >
                    Section A-A ({sectionAxis})
                  </span>
                )}
              </div>

              <div
                style={{
                  marginTop: 2,
                  fontSize: 11.5,
                  color: '#94a3b8',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                <span>{title || 'Forma CAD Drawing'}</span>
                <span style={{ opacity: 0.45 }}>•</span>
                <span>
                  {parts.length} {parts.length === 1 ? 'part' : 'parts'}
                  {parts.length > 1 ? ' (BOM included)' : ''}
                </span>
                {dfmReport && (
                  <>
                    <span style={{ opacity: 0.45 }}>•</span>
                    <span>
                      {dfmReport.material.shortName} · {dfmReport.totalMassGrams.toFixed(1)} g
                    </span>
                  </>
                )}
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close drawing preview"
            title="Close (Esc)"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '5px 9px',
              borderRadius: 7,
              background: 'rgba(255, 255, 255, 0.05)',
              border: '1px solid rgba(255, 255, 255, 0.11)',
              color: '#cbd5e1',
              cursor: 'pointer',
              fontSize: 11.5,
              flexShrink: 0,
            }}
          >
            <kbd
              style={{
                padding: '1px 5px',
                borderRadius: 4,
                fontSize: 10,
                fontFamily: 'JetBrains Mono, ui-monospace, monospace',
                background: 'rgba(255, 255, 255, 0.07)',
                border: '1px solid rgba(255, 255, 255, 0.12)',
                color: '#94a3b8',
              }}
            >
              Esc
            </kbd>
            <X size={15} />
          </button>
        </div>

        {/* Interactive Controls Toolbar */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 10,
            padding: '9px 16px',
            borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
            background: 'rgba(13, 16, 24, 0.9)',
            flexShrink: 0,
          }}
        >
          {/* Left: Theme Switcher */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <div
              role="group"
              aria-label="Blueprint visual theme"
              style={{
                display: 'inline-flex',
                padding: 3,
                borderRadius: 8,
                background: 'rgba(255, 255, 255, 0.04)',
                border: '1px solid rgba(255, 255, 255, 0.1)',
                gap: 3,
              }}
            >
              <button
                type="button"
                onClick={() => setTheme('technical')}
                aria-pressed={theme === 'technical'}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '5px 10px',
                  borderRadius: 6,
                  border: 'none',
                  cursor: 'pointer',
                  fontSize: 11.5,
                  fontWeight: 600,
                  background:
                    theme === 'technical'
                      ? 'rgba(255, 255, 255, 0.94)'
                      : 'transparent',
                  color: theme === 'technical' ? '#0f172a' : '#94a3b8',
                  transition: 'all 140ms ease',
                }}
              >
                <FileText size={13} />
                <span>Print Technical</span>
              </button>

              <button
                type="button"
                onClick={() => setTheme('blueprint')}
                aria-pressed={theme === 'blueprint'}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '5px 10px',
                  borderRadius: 6,
                  border:
                    theme === 'blueprint'
                      ? '1px solid rgba(56, 189, 248, 0.45)'
                      : '1px solid transparent',
                  cursor: 'pointer',
                  fontSize: 11.5,
                  fontWeight: 600,
                  background:
                    theme === 'blueprint' ? '#0b1c36' : 'transparent',
                  color: theme === 'blueprint' ? '#e0f2fe' : '#94a3b8',
                  transition: 'all 140ms ease',
                }}
              >
                <Layers size={13} color={theme === 'blueprint' ? '#38bdf8' : undefined} />
                <span>Cyan Blueprint</span>
              </button>
            </div>

            {/* HLR Hidden Lines & Automatic Section A-A Toggles */}
            <div
              role="group"
              aria-label="HLR and Section view controls"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                padding: 3,
                borderRadius: 8,
                background: 'rgba(255, 255, 255, 0.04)',
                border: '1px solid rgba(255, 255, 255, 0.1)',
                gap: 3,
              }}
            >
              <button
                type="button"
                onClick={() => setShowHiddenLines((v) => !v)}
                aria-pressed={showHiddenLines}
                title="Toggle ISO 128 dashed hidden lines (BVH Hidden-Line Removal)"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  padding: '5px 9px',
                  borderRadius: 6,
                  border: showHiddenLines
                    ? '1px solid rgba(56, 189, 248, 0.45)'
                    : '1px solid transparent',
                  cursor: 'pointer',
                  fontSize: 11.5,
                  fontWeight: 600,
                  background: showHiddenLines
                    ? 'rgba(56, 189, 248, 0.16)'
                    : 'transparent',
                  color: showHiddenLines ? '#e0f2fe' : '#94a3b8',
                  transition: 'all 140ms ease',
                }}
              >
                {showHiddenLines ? (
                  <Eye size={13} color="#38bdf8" />
                ) : (
                  <EyeOff size={13} />
                )}
                <span>Hidden Lines (HLR)</span>
              </button>

              <button
                type="button"
                onClick={() => setShowSectionView((v) => !v)}
                aria-pressed={showSectionView}
                title="Toggle automatic hatched Section A-A view in top-right quadrant"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  padding: '5px 9px',
                  borderRadius: 6,
                  border: showSectionView
                    ? '1px solid rgba(251, 191, 36, 0.48)'
                    : '1px solid transparent',
                  cursor: 'pointer',
                  fontSize: 11.5,
                  fontWeight: 600,
                  background: showSectionView
                    ? 'rgba(251, 191, 36, 0.16)'
                    : 'transparent',
                  color: showSectionView ? '#fde68a' : '#94a3b8',
                  transition: 'all 140ms ease',
                }}
              >
                <Scissors size={13} color={showSectionView ? '#fbbf24' : undefined} />
                <span>Section A-A</span>
              </button>

              {showSectionView && (
                <div
                  role="group"
                  aria-label="Section cutting plane axis"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    marginLeft: 2,
                    padding: 2,
                    borderRadius: 6,
                    background: 'rgba(0, 0, 0, 0.28)',
                    border: '1px solid rgba(251, 191, 36, 0.28)',
                    gap: 2,
                  }}
                >
                  {(['Y', 'X'] as const).map((axisOption) => {
                    const active = sectionAxis === axisOption;
                    return (
                      <button
                        key={axisOption}
                        type="button"
                        onClick={() => setSectionAxis(axisOption)}
                        aria-pressed={active}
                        title={`Slice normal to ${axisOption} axis`}
                        style={{
                          padding: '2px 7px',
                          borderRadius: 4,
                          border: 'none',
                          cursor: 'pointer',
                          fontSize: 11,
                          fontWeight: 700,
                          fontFamily: 'JetBrains Mono, ui-monospace, monospace',
                          background: active
                            ? 'rgba(251, 191, 36, 0.28)'
                            : 'transparent',
                          color: active ? '#fef08a' : '#94a3b8',
                          transition: 'all 120ms ease',
                        }}
                      >
                        {axisOption}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Center-Left: Zoom Controls */}
            <div
              role="group"
              aria-label="Zoom controls"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                padding: 3,
                borderRadius: 8,
                background: 'rgba(255, 255, 255, 0.04)',
                border: '1px solid rgba(255, 255, 255, 0.1)',
                gap: 2,
              }}
            >
              <button
                type="button"
                onClick={() => handleStepZoom(-1)}
                title="Zoom Out (-)"
                aria-label="Zoom out"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: 26,
                  height: 26,
                  borderRadius: 5,
                  border: 'none',
                  background: 'transparent',
                  color: '#94a3b8',
                  cursor: 'pointer',
                }}
              >
                <ZoomOut size={13} />
              </button>

              {ZOOM_STEPS.map((option) => {
                const active = zoom === option;
                const label = option === 'fit' ? 'Fit' : `${option}%`;
                return (
                  <button
                    key={String(option)}
                    type="button"
                    onClick={() => setZoom(option)}
                    aria-pressed={active}
                    className="tabular-nums"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      padding: '4px 8px',
                      borderRadius: 5,
                      border: active
                        ? '1px solid rgba(79, 142, 247, 0.45)'
                        : '1px solid transparent',
                      background: active ? 'rgba(79, 142, 247, 0.18)' : 'transparent',
                      color: active ? '#e0f2fe' : '#94a3b8',
                      cursor: 'pointer',
                      fontSize: 11.5,
                      fontWeight: active ? 600 : 500,
                      fontFamily:
                        option === 'fit'
                          ? 'inherit'
                          : 'JetBrains Mono, ui-monospace, monospace',
                    }}
                  >
                    {option === 'fit' && <Maximize2 size={11} />}
                    <span>{label}</span>
                  </button>
                );
              })}

              <button
                type="button"
                onClick={() => handleStepZoom(1)}
                title="Zoom In (+)"
                aria-label="Zoom in"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: 26,
                  height: 26,
                  borderRadius: 5,
                  border: 'none',
                  background: 'transparent',
                  color: '#94a3b8',
                  cursor: 'pointer',
                }}
              >
                <ZoomIn size={13} />
              </button>
            </div>
          </div>

          {/* Right: Export & Print Actions */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              onClick={handleDownloadSvg}
              disabled={!sheet || isGenerating}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 7,
                padding: '6px 12px',
                borderRadius: 7,
                border: '1px solid rgba(255, 255, 255, 0.15)',
                background: 'rgba(255, 255, 255, 0.06)',
                color: '#f1f5f9',
                cursor: !sheet || isGenerating ? 'not-allowed' : 'pointer',
                opacity: !sheet || isGenerating ? 0.55 : 1,
                fontSize: 12,
                fontWeight: 600,
              }}
            >
              <Download size={14} />
              <span>Download .svg</span>
            </button>

            <button
              type="button"
              onClick={handlePrintPdf}
              disabled={!sheet || isGenerating}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 7,
                padding: '6px 13px',
                borderRadius: 7,
                border: '1px solid rgba(79, 142, 247, 0.55)',
                background: 'linear-gradient(180deg, #4f8ef7 0%, #3b78e7 100%)',
                color: '#ffffff',
                cursor: !sheet || isGenerating ? 'not-allowed' : 'pointer',
                opacity: !sheet || isGenerating ? 0.55 : 1,
                fontSize: 12,
                fontWeight: 600,
                boxShadow: '0 4px 14px rgba(79, 142, 247, 0.28)',
              }}
            >
              <Printer size={14} />
              <span>Print / Save PDF</span>
            </button>
          </div>
        </div>

        {/* Scrollable Drawing Preview Stage */}
        <div
          style={{
            position: 'relative',
            flex: 1,
            minHeight: 0,
            overflow: 'auto',
            padding: 22,
            display: 'flex',
            alignItems: isFit ? 'center' : 'flex-start',
            justifyContent: 'center',
            background:
              'radial-gradient(circle at 50% 35%, rgba(30, 41, 66, 0.52) 0%, rgba(8, 11, 18, 0.96) 75%)',
          }}
        >
          {isGenerating && sheet && (
            <div
              style={{
                position: 'absolute',
                top: 14,
                right: 18,
                zIndex: 10,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '4px 10px',
                borderRadius: 999,
                background: 'rgba(13, 17, 26, 0.92)',
                border: '1px solid rgba(56, 189, 248, 0.42)',
                color: '#7dd3fc',
                fontSize: 11,
                fontWeight: 600,
                backdropFilter: 'blur(10px)',
                boxShadow: '0 6px 20px rgba(0, 0, 0, 0.45)',
              }}
            >
              <Loader2 size={12} className="forma-spin" />
              <span>Updating HLR…</span>
            </div>
          )}

          {sheet ? (
            <div
              className="forma-drawing-paper"
              style={{
                width: isFit ? '100%' : `${paperWidthPx}px`,
                maxWidth: isFit
                  ? 'min(100%, calc((100vh - 205px) * 297 / 210))'
                  : undefined,
                height: isFit ? undefined : `${paperHeightPx}px`,
                aspectRatio: '297 / 210',
                flexShrink: 0,
                borderRadius: 3,
                overflow: 'hidden',
                background: theme === 'blueprint' ? '#0b1c36' : '#ffffff',
                opacity: isGenerating ? 0.72 : 1,
                boxShadow:
                  theme === 'blueprint'
                    ? '0 22px 60px rgba(0, 0, 0, 0.72), 0 0 0 1px rgba(125, 211, 252, 0.25)'
                    : '0 22px 60px rgba(0, 0, 0, 0.65), 0 0 0 1px rgba(255, 255, 255, 0.16)',
                transition: 'width 150ms ease, height 150ms ease, opacity 140ms ease',
              }}
              dangerouslySetInnerHTML={{ __html: sheet.svg }}
            />
          ) : (
            <div
              style={{
                display: 'inline-flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 10,
                padding: '22px 28px',
                borderRadius: 12,
                background: 'rgba(13, 17, 26, 0.88)',
                border: '1px solid rgba(255, 255, 255, 0.12)',
                color: genError ? '#fda4af' : '#cbd5e1',
                fontSize: 12.5,
              }}
            >
              {genError ? (
                <span>Drawing generation failed: {genError}</span>
              ) : (
                <>
                  <Loader2 size={22} color="#38bdf8" className="forma-spin" />
                  <span>Generating ISO 128 HLR Blueprint off main thread…</span>
                </>
              )}
            </div>
          )}
        </div>

        {/* Footer Info Bar */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            padding: '8px 16px',
            borderTop: '1px solid rgba(255, 255, 255, 0.08)',
            background: 'rgba(13, 16, 24, 0.92)',
            fontSize: 11,
            color: '#94a3b8',
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span>ISO 128 / ASME Y14.3 Third-Angle Projection</span>
            <span style={{ opacity: 0.4 }}>|</span>
            <span>
              {showSectionView
                ? `Top · Front · Right · Section A-A (${sectionAxis})`
                : 'Top · Front · Right · Isometric'}
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            {statusNotice ? (
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  color: statusNotice.kind === 'warning' ? '#fcd34d' : '#6ee7b7',
                  fontWeight: 500,
                }}
              >
                {statusNotice.kind === 'info' && <Check size={12} />}
                <span>{statusNotice.text}</span>
              </span>
            ) : (
              <span>
                Zoom: <strong style={{ color: '#cbd5e1' }}>+ / - / 0</strong> · Close:{' '}
                <strong style={{ color: '#cbd5e1' }}>Esc</strong>
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
