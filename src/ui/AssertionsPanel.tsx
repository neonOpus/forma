import React from 'react';
import {
  CheckCircle2,
  FlaskConical,
  Plus,
  XCircle,
} from 'lucide-react';
import {
  appendHardwareAssertion,
  type HardwareAssertionReport,
  type HardwareAssertionResult,
} from '../analysis/assertions';

export interface AssertionsPanelProps {
  source: string;
  report: HardwareAssertionReport;
  onApplyCode: (nextCode: string, toastLabel: string) => void;
}

const MONO_FONT = 'JetBrains Mono, ui-monospace, SFMono-Regular, Menlo, monospace';

interface QuickAddPreset {
  label: string;
  rule: string;
  toast: string;
}

const QUICK_ADD_PRESETS: readonly QuickAddPreset[] = [
  { label: '+ Mass < 100g', rule: 'mass < 100g', toast: 'Added assertion: mass < 100g' },
  { label: '+ 0 Collisions', rule: 'collisions == 0', toast: 'Added assertion: collisions == 0' },
  {
    label: '+ Fits Plate',
    rule: 'fits_build_plate == true',
    toast: 'Added assertion: fits_build_plate == true',
  },
  { label: '+ SF ≥ 2×', rule: 'safety_factor >= 2', toast: 'Added assertion: safety_factor >= 2' },
];

function stripAssertPrefix(raw: string): string {
  return raw.replace(/^\s*\/\/\s*@assert\s*/i, '').trim();
}

function formatComparisonReadout(result: HardwareAssertionResult): string {
  if (result.actualValue === null) {
    return result.message;
  }
  const op = result.operator ?? (result.passed ? '✓' : '≠');
  return `${result.actualFormatted} ${op} ${result.expectedFormatted}`;
}

export const AssertionsPanel: React.FC<AssertionsPanelProps> = ({
  source,
  report,
  onApplyCode,
}) => {
  const hasRules = report.total > 0;
  const allPassed = hasRules && report.allPassed;

  const badgeStyle = !hasRules
    ? {
        bg: 'rgba(148,163,184,0.12)',
        border: 'rgba(148,163,184,0.28)',
        color: '#94a3b8',
        text: '0 rules',
      }
    : allPassed
      ? {
          bg: 'rgba(16,185,129,0.14)',
          border: 'rgba(16,185,129,0.36)',
          color: '#6ee7b7',
          text: `${report.passed}/${report.total} PASS`,
        }
      : {
          bg: 'rgba(244,63,94,0.15)',
          border: 'rgba(244,63,94,0.40)',
          color: '#fda4af',
          text: `${report.failed} FAIL`,
        };

  const handleQuickAdd = (preset: QuickAddPreset) => {
    const nextCode = appendHardwareAssertion(source, preset.rule);
    if (nextCode !== source) {
      onApplyCode(nextCode, preset.toast);
    }
  };

  return (
    <div
      style={{
        background: 'rgba(255,255,255,0.025)',
        border: '1px solid rgba(255,255,255,0.08)',
        borderRadius: 8,
        padding: '10px 12px',
        display: 'flex',
        flexDirection: 'column',
        gap: 9,
      }}
    >
      {/* Header Badge */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 11,
            fontWeight: 600,
            color: '#cbd5e1',
            textTransform: 'uppercase',
            letterSpacing: '0.05em',
          }}
        >
          <FlaskConical
            size={13}
            color={!hasRules ? '#94a3b8' : allPassed ? '#10b981' : '#f43f5e'}
          />
          <span>HARDWARE TESTS</span>
        </span>

        <span
          className="tabular-nums"
          title={
            hasRules
              ? `${report.passed} passed, ${report.failed} failed out of ${report.total} assertions`
              : 'No // @assert rules in this file yet'
          }
          style={{
            fontFamily: MONO_FONT,
            fontSize: 10,
            fontWeight: 700,
            letterSpacing: '0.04em',
            padding: '2px 7px',
            borderRadius: 999,
            background: badgeStyle.bg,
            border: `1px solid ${badgeStyle.border}`,
            color: badgeStyle.color,
          }}
        >
          {badgeStyle.text}
        </span>
      </div>

      {/* Evaluated Assertions List */}
      {hasRules ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          {report.results.map((item) => {
            const exprPreview = stripAssertPrefix(item.raw);
            const showSubExpr =
              exprPreview.length > 0 &&
              exprPreview.toLowerCase() !== item.label.toLowerCase();

            return (
              <div
                key={item.id}
                title={item.raw}
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 7,
                  padding: '7px 8px',
                  borderRadius: 6,
                  background: item.passed
                    ? 'rgba(16,185,129,0.08)'
                    : 'rgba(244,63,94,0.10)',
                  border: item.passed
                    ? '1px solid rgba(16,185,129,0.24)'
                    : '1px solid rgba(244,63,94,0.32)',
                }}
              >
                {item.passed ? (
                  <CheckCircle2
                    size={13}
                    color="#10b981"
                    style={{ flexShrink: 0, marginTop: 1 }}
                  />
                ) : (
                  <XCircle
                    size={13}
                    color="#f43f5e"
                    style={{ flexShrink: 0, marginTop: 1 }}
                  />
                )}

                <div style={{ flex: 1, minWidth: 0 }}>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 6,
                    }}
                  >
                    <span
                      style={{
                        fontSize: 11,
                        fontWeight: 600,
                        color: item.passed ? '#e2e8f0' : '#fecdd3',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {item.label}
                    </span>
                    <span
                      className="tabular-nums"
                      style={{
                        flexShrink: 0,
                        fontFamily: MONO_FONT,
                        fontSize: 9.5,
                        color: '#64748b',
                      }}
                    >
                      L{item.line}
                    </span>
                  </div>

                  {showSubExpr && (
                    <div
                      style={{
                        fontFamily: MONO_FONT,
                        fontSize: 9.5,
                        color: '#64748b',
                        marginTop: 1,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {exprPreview}
                    </div>
                  )}

                  <div
                    className="tabular-nums"
                    style={{
                      fontFamily: MONO_FONT,
                      fontSize: 10.5,
                      marginTop: 3,
                      color: item.passed ? '#6ee7b7' : '#fda4af',
                      lineHeight: 1.35,
                    }}
                  >
                    {formatComparisonReadout(item)}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div
          style={{
            fontSize: 11,
            color: '#64748b',
            lineHeight: 1.45,
            background: '#0d1017',
            borderRadius: 6,
            padding: '7px 9px',
            border: '1px solid rgba(255,255,255,0.06)',
          }}
        >
          Write <code style={{ fontFamily: MONO_FONT, color: '#93c5fd' }}>// @assert</code> rules
          to continuously verify mass, clearances, build-plate fit, and safety factor.
        </div>
      )}

      {/* Quick-Add Buttons */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
        {QUICK_ADD_PRESETS.map((preset) => (
          <button
            key={preset.rule}
            type="button"
            onClick={() => handleQuickAdd(preset)}
            title={`Insert // @assert ${preset.rule}`}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 3,
              padding: '4px 7px',
              borderRadius: 5,
              border: '1px solid rgba(255,255,255,0.10)',
              background: '#0d1017',
              color: '#cbd5e1',
              fontFamily: MONO_FONT,
              fontSize: 10,
              fontWeight: 500,
              cursor: 'pointer',
              transition: 'border-color 120ms ease, color 120ms ease',
            }}
          >
            <Plus size={10} color="#4f8ef7" />
            <span>{preset.label.replace(/^\+\s*/, '')}</span>
          </button>
        ))}
      </div>
    </div>
  );
};
