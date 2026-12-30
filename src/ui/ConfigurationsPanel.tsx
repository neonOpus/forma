import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Layers, Plus, X } from 'lucide-react';
import {
  applyConfiguration,
  deleteConfiguration,
  detectActiveConfiguration,
  extractConfigurations,
  saveCurrentAsConfiguration,
} from '../dsl/configurations';
import { parseForma } from '../dsl/parser';
import { extractParams } from '../dsl/rewriter';

export interface ConfigurationsPanelProps {
  source: string;
  onApplyCode: (nextCode: string, label: string) => void;
}

export const ConfigurationsPanel: React.FC<ConfigurationsPanelProps> = ({
  source,
  onApplyCode,
}) => {
  const configs = useMemo(() => extractConfigurations(source), [source]);
  const activeConfig = useMemo(() => detectActiveConfiguration(source), [source]);
  const paramCount = useMemo(
    () => extractParams(parseForma(source).program).length,
    [source]
  );

  const [isAdding, setIsAdding] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [hoveredPill, setHoveredPill] = useState<string | null>(null);
  const [hoveredDelete, setHoveredDelete] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (isAdding) {
      inputRef.current?.focus();
    }
  }, [isAdding]);

  const trimmedDraft = draftName.trim();
  const isUpdatingExisting =
    trimmedDraft.length > 0 && configs.some((c) => c.name === trimmedDraft);

  const handleSelectConfig = (configName: string) => {
    const nextCode = applyConfiguration(source, configName);
    if (nextCode !== source) {
      onApplyCode(nextCode, `Apply configuration "${configName}"`);
    }
  };

  const handleDeleteConfig = (configName: string) => {
    const nextCode = deleteConfiguration(source, configName);
    if (nextCode !== source) {
      onApplyCode(nextCode, `Delete configuration "${configName}"`);
    }
    if (hoveredPill === configName) setHoveredPill(null);
    if (hoveredDelete === configName) setHoveredDelete(null);
  };

  const handleCommitVariant = () => {
    const name = draftName.trim();
    if (!name || paramCount === 0) return;
    const nextCode = saveCurrentAsConfiguration(source, name);
    if (nextCode !== source) {
      onApplyCode(
        nextCode,
        isUpdatingExisting
          ? `Update configuration "${name}"`
          : `Save configuration "${name}"`
      );
    }
    setDraftName('');
    setIsAdding(false);
  };

  const handleCancelAdd = () => {
    setDraftName('');
    setIsAdding(false);
  };

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '10px 12px',
        borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
        background: 'rgba(19, 23, 34, 0.55)',
      }}
    >
      {/* Header Row */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
        }}
      >
        <div
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 11,
            fontWeight: 600,
            letterSpacing: '0.04em',
            textTransform: 'uppercase',
            color: '#94a3b8',
          }}
        >
          <Layers size={12} color="#4f8ef7" />
          <span>Configurations</span>
          <span
            className="tabular-nums"
            style={{
              fontFamily: 'var(--font-mono, JetBrains Mono, monospace)',
              fontSize: 10,
              fontWeight: 600,
              padding: '1px 6px',
              borderRadius: 999,
              background: '#1a2030',
              border: '1px solid rgba(255, 255, 255, 0.08)',
              color: '#94a3b8',
            }}
          >
            {configs.length}
          </span>
        </div>

        <button
          type="button"
          disabled={paramCount === 0}
          onClick={() => {
            if (isAdding) {
              handleCancelAdd();
            } else {
              setIsAdding(true);
            }
          }}
          title={
            paramCount === 0
              ? 'Declare at least one param to save a configuration'
              : 'Snapshot current parameter values as a named configuration'
          }
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            height: 22,
            padding: '0 8px',
            borderRadius: 5,
            border: isAdding
              ? '1px solid rgba(79, 142, 247, 0.45)'
              : '1px solid rgba(255, 255, 255, 0.09)',
            background: isAdding ? 'rgba(79, 142, 247, 0.16)' : 'rgba(255, 255, 255, 0.03)',
            color: paramCount === 0 ? '#475569' : isAdding ? '#93c5fd' : '#cbd5e1',
            fontSize: 11,
            fontWeight: 500,
            cursor: paramCount === 0 ? 'not-allowed' : 'pointer',
            transition: 'all 120ms ease',
            opacity: paramCount === 0 ? 0.55 : 1,
          }}
        >
          <Plus size={11} />
          <span>Save Variant</span>
        </button>
      </div>

      {/* Inline + Save Variant Form */}
      {isAdding && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
          }}
        >
          <input
            ref={inputRef}
            type="text"
            value={draftName}
            placeholder="Variant name (e.g. HeavyDuty)"
            aria-label="New configuration name"
            onChange={(e) => setDraftName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleCommitVariant();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                handleCancelAdd();
              }
            }}
            style={{
              flex: 1,
              minWidth: 0,
              height: 26,
              padding: '0 8px',
              borderRadius: 6,
              border: '1px solid rgba(79, 142, 247, 0.5)',
              background: '#0d1017',
              color: '#e6edf7',
              fontSize: 12,
              outline: 'none',
              fontFamily: 'var(--font-ui, Inter, sans-serif)',
            }}
          />
          <button
            type="button"
            disabled={!trimmedDraft}
            onClick={handleCommitVariant}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              height: 26,
              padding: '0 9px',
              borderRadius: 6,
              border: '1px solid rgba(79, 142, 247, 0.65)',
              background: trimmedDraft ? '#4f8ef7' : 'rgba(79, 142, 247, 0.22)',
              color: trimmedDraft ? '#0b101b' : '#64748b',
              fontSize: 11,
              fontWeight: 600,
              cursor: trimmedDraft ? 'pointer' : 'not-allowed',
              whiteSpace: 'nowrap',
            }}
          >
            <Check size={12} />
            <span>{isUpdatingExisting ? 'Update' : 'Save'}</span>
          </button>
          <button
            type="button"
            onClick={handleCancelAdd}
            aria-label="Cancel saving configuration"
            title="Cancel"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 24,
              height: 26,
              padding: 0,
              borderRadius: 6,
              border: '1px solid rgba(255, 255, 255, 0.08)',
              background: '#1a2030',
              color: '#94a3b8',
              cursor: 'pointer',
            }}
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* Configuration Pills Strip */}
      {configs.length > 0 ? (
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 6,
          }}
        >
          {configs.map((cfg) => {
            const isActive = activeConfig === cfg.name;
            const isHovered = hoveredPill === cfg.name;
            const isDelHovered = hoveredDelete === cfg.name;
            const summary = Object.entries(cfg.overrides)
              .map(([k, v]) => `${k}=${v}`)
              .join(', ');

            return (
              <div
                key={`${cfg.name}-${cfg.line}`}
                role="group"
                aria-label={`Configuration ${cfg.name}`}
                onMouseEnter={() => setHoveredPill(cfg.name)}
                onMouseLeave={() => {
                  setHoveredPill((prev) => (prev === cfg.name ? null : prev));
                  setHoveredDelete((prev) => (prev === cfg.name ? null : prev));
                }}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  maxWidth: '100%',
                  borderRadius: 999,
                  background: isActive
                    ? 'rgba(79, 142, 247, 0.18)'
                    : isHovered
                      ? '#21293d'
                      : '#1a2030',
                  border: isActive
                    ? '1px solid #4f8ef7'
                    : isHovered
                      ? '1px solid rgba(255, 255, 255, 0.18)'
                      : '1px solid rgba(255, 255, 255, 0.08)',
                  boxShadow: isActive ? '0 0 0 1px rgba(79, 142, 247, 0.25)' : 'none',
                  transition: 'background 120ms ease, border-color 120ms ease',
                }}
              >
                <button
                  type="button"
                  onClick={() => handleSelectConfig(cfg.name)}
                  title={summary ? `${cfg.name}: ${summary}` : cfg.name}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    height: 24,
                    padding: isHovered ? '0 4px 0 9px' : '0 10px',
                    border: 'none',
                    background: 'transparent',
                    color: isActive ? '#ffffff' : isHovered ? '#e6edf7' : '#cbd5e1',
                    fontSize: 11.5,
                    fontWeight: isActive ? 600 : 500,
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    maxWidth: 165,
                    transition: 'padding 100ms ease',
                  }}
                >
                  {isActive && (
                    <span
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: '50%',
                        background: '#4f8ef7',
                        flexShrink: 0,
                      }}
                    />
                  )}
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {cfg.name}
                  </span>
                </button>

                {isHovered && (
                  <button
                    type="button"
                    aria-label={`Delete configuration ${cfg.name}`}
                    title={`Delete "${cfg.name}"`}
                    onMouseEnter={() => setHoveredDelete(cfg.name)}
                    onMouseLeave={() =>
                      setHoveredDelete((prev) => (prev === cfg.name ? null : prev))
                    }
                    onClick={(e) => {
                      e.stopPropagation();
                      handleDeleteConfig(cfg.name);
                    }}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      width: 18,
                      height: 18,
                      marginRight: 3,
                      padding: 0,
                      border: 'none',
                      borderRadius: '50%',
                      background: isDelHovered
                        ? 'rgba(244, 63, 94, 0.22)'
                        : 'transparent',
                      color: isDelHovered ? '#fda4af' : '#94a3b8',
                      cursor: 'pointer',
                      flexShrink: 0,
                    }}
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        !isAdding && (
          <div
            style={{
              fontSize: 11,
              color: '#64748b',
              lineHeight: 1.4,
            }}
          >
            {paramCount > 0
              ? 'Save parameter snapshots as switchable variants (// @config).'
              : 'Add param declarations to create switchable design variants.'}
          </div>
        )
      )}
    </div>
  );
};
