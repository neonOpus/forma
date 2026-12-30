import React, { useEffect, useState } from 'react';
import { Plus, SlidersHorizontal } from 'lucide-react';
import { normalizeUnit, type UnitKind } from '../dsl/ast';
import type { ParamInfo } from '../dsl/rewriter';

export interface ParameterPanelProps {
  params: ParamInfo[];
  onChangeParam: (name: string, valueMm: number) => void;
  onAddParam?: () => void;
}

/** Convert canonical value (mm / deg / unitless) back to the param's display unit. */
function fromCanonical(canonical: number, unit: UnitKind): number {
  switch (unit) {
    case 'cm':
      return canonical / 10;
    case 'm':
      return canonical / 1000;
    case 'in':
      return canonical / 25.4;
    case 'ft':
      return canonical / 304.8;
    case 'rad':
      return (canonical * Math.PI) / 180;
    default:
      return canonical;
  }
}

function formatDisplayNumber(val: number): string {
  const rounded = Math.round(val * 1000) / 1000;
  return Number.isFinite(rounded) ? String(rounded) : '0';
}

interface ParamRowProps {
  param: ParamInfo;
  onChangeParam: (name: string, valueMm: number) => void;
}

const ParamRow: React.FC<ParamRowProps> = ({ param, onChangeParam }) => {
  const displayVal = fromCanonical(param.value, param.unit);
  const displayMin = fromCanonical(param.min, param.unit);
  const displayMax = fromCanonical(param.max, param.unit);

  const [draft, setDraft] = useState<string>(() => formatDisplayNumber(displayVal));
  const [isEditing, setIsEditing] = useState(false);

  useEffect(() => {
    if (!isEditing) {
      setDraft(formatDisplayNumber(fromCanonical(param.value, param.unit)));
    }
  }, [param.value, param.unit, isEditing]);

  const span = param.max - param.min;
  const pct =
    span > 0
      ? Math.max(0, Math.min(100, ((param.value - param.min) / span) * 100))
      : 0;

  const commitDraft = (rawText: string) => {
    const parsed = parseFloat(rawText);
    if (!Number.isNaN(parsed) && Number.isFinite(parsed)) {
      const canonical = normalizeUnit(parsed, param.unit);
      onChangeParam(param.name, canonical);
    } else {
      setDraft(formatDisplayNumber(displayVal));
    }
  };

  return (
    <div className="forma-param-row">
      <div className="forma-param-row-top">
        <label className="forma-param-name" htmlFor={`param-slider-${param.name}`}>
          {param.name}
        </label>
        <div className="forma-param-input-wrap">
          <input
            type="text"
            inputMode="decimal"
            className="forma-param-input tabular-nums"
            value={draft}
            aria-label={`${param.name} value`}
            onFocus={(e) => {
              setIsEditing(true);
              e.currentTarget.select();
            }}
            onChange={(e) => {
              const next = e.target.value;
              setDraft(next);
              const parsed = parseFloat(next);
              if (
                next.trim() !== '' &&
                !next.endsWith('.') &&
                !next.endsWith('-') &&
                !Number.isNaN(parsed) &&
                Number.isFinite(parsed)
              ) {
                onChangeParam(param.name, normalizeUnit(parsed, param.unit));
              }
            }}
            onBlur={() => {
              setIsEditing(false);
              commitDraft(draft);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                setIsEditing(false);
                commitDraft(draft);
                e.currentTarget.blur();
              } else if (e.key === 'Escape') {
                setIsEditing(false);
                setDraft(formatDisplayNumber(displayVal));
                e.currentTarget.blur();
              }
            }}
          />
          {param.unit && <span className="forma-param-unit">{param.unit}</span>}
        </div>
      </div>

      <div className="forma-param-slider-wrap">
        <input
          id={`param-slider-${param.name}`}
          type="range"
          className="forma-slider"
          min={param.min}
          max={param.max}
          step={param.step}
          value={Math.max(param.min, Math.min(param.max, param.value))}
          style={{ '--slider-pct': `${pct}%` } as React.CSSProperties}
          onChange={(e) => {
            const nextCanonical = parseFloat(e.target.value);
            if (Number.isFinite(nextCanonical)) {
              onChangeParam(param.name, nextCanonical);
            }
          }}
        />
      </div>

      <div className="forma-param-bounds tabular-nums">
        <span>
          {formatDisplayNumber(displayMin)}
          {param.unit ?? ''}
        </span>
        <span>
          {formatDisplayNumber(displayMax)}
          {param.unit ?? ''}
        </span>
      </div>
    </div>
  );
};

export const ParameterPanel: React.FC<ParameterPanelProps> = ({
  params,
  onChangeParam,
  onAddParam,
}) => {
  return (
    <div className="forma-param-panel">
      <div className="forma-param-header">
        <div className="forma-section-title">
          <SlidersHorizontal size={13} />
          <span>Parameters</span>
          <span className="forma-count-pill tabular-nums">{params.length}</span>
        </div>
        {onAddParam && (
          <button
            type="button"
            className="forma-btn forma-btn--ghost forma-btn--xs"
            onClick={onAddParam}
            title="Insert new parameter declaration"
          >
            <Plus size={12} />
            <span>Add Param</span>
          </button>
        )}
      </div>

      {params.length === 0 ? (
        <div className="forma-param-empty">
          <div className="forma-param-empty-title">No parametric controls yet</div>
          <p className="forma-param-empty-desc">
            Declare live sliders directly in your Forma code using{' '}
            <code>param</code> with optional bounds:
          </p>
          <pre className="forma-param-empty-code">
            <code>param width = 60mm [20mm..120mm]</code>
          </pre>
        </div>
      ) : (
        <div className="forma-param-list">
          {params.map((p) => (
            <ParamRow key={p.name} param={p} onChangeParam={onChangeParam} />
          ))}
        </div>
      )}
    </div>
  );
};
