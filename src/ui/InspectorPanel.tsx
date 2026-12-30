import React from 'react';
import {
  Activity,
  Box,
  Cpu,
  Download,
  FileCode2,
  FileUp,
  FolderOpen,
  Layers,
  Loader2,
  Package,
  PenTool,
  Save,
  Trash2,
  Zap,
} from 'lucide-react';
import type { BuildStats, ExportFormat, TessellatedPart } from '../kernel/types';
import type { ProjectionView } from '../export/export2d';
import type { DetectedSheetMetalPart } from '../export/flatPattern';

export interface InspectorPanelProps {
  parts: TessellatedPart[];
  stats: BuildStats | null;
  kernelName: string;
  selectedPartId: string | null;
  onSelectPart: (part: TessellatedPart) => void;
  onExport: (format: ExportFormat) => void;
  onExport3mf?: () => void;
  onExport2d?: (format: 'svg' | 'dxf', view: ProjectionView) => void;
  sheetMetalParts?: DetectedSheetMetalPart[];
  onExportFlatPattern?: (part: DetectedSheetMetalPart, format: 'svg' | 'dxf') => void;
  onOpenDrawingSheet?: () => void;
  isExporting: boolean;
  onSaveFile: () => void;
  onOpenFile: () => void;
  onOpenLocalFolder?: () => void;
  localFolderName?: string | null;
  importedStepNames?: string[];
  onImportStepClick?: () => void;
  onRemoveStepAsset?: (name: string) => void;
}

function formatDim(val: number): string {
  return Number.isFinite(val) ? val.toFixed(1) : '0.0';
}

function formatVolumeCm3(mm3: number): string {
  if (!Number.isFinite(mm3) || mm3 <= 0) return '0.00';
  const cm3 = mm3 / 1000;
  return cm3 >= 100 ? cm3.toFixed(1) : cm3.toFixed(2);
}

function formatAreaCm2(mm2: number): string {
  if (!Number.isFinite(mm2) || mm2 <= 0) return '0.00';
  const cm2 = mm2 / 100;
  return cm2 >= 100 ? cm2.toFixed(1) : cm2.toFixed(2);
}

function formatMs(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  return ms < 10 ? `${ms.toFixed(1)}ms` : `${Math.round(ms)}ms`;
}

export const InspectorPanel: React.FC<InspectorPanelProps> = ({
  parts,
  stats,
  kernelName,
  selectedPartId,
  onSelectPart,
  onExport,
  onExport3mf,
  onExport2d,
  sheetMetalParts = [],
  onExportFlatPattern,
  onOpenDrawingSheet,
  isExporting,
  onSaveFile,
  onOpenFile,
  onOpenLocalFolder,
  localFolderName = null,
  importedStepNames = [],
  onImportStepClick,
  onRemoveStepAsset,
}) => {
  const hasGeometry = parts.length > 0;

  return (
    <div className="forma-inspector">
      {/* Section 1: Parts List */}
      <section className="forma-inspector-section">
        <div className="forma-section-header">
          <div className="forma-section-title">
            <Layers size={13} />
            <span>Parts</span>
            <span className="forma-count-pill tabular-nums">{parts.length}</span>
          </div>
        </div>

        {parts.length === 0 ? (
          <div className="forma-inspector-empty">
            <Box size={18} className="forma-inspector-empty-icon" />
            <span>No solid parts yet — press S to Sketch or add a primitive</span>
          </div>
        ) : (
          <div className="forma-part-list" role="list">
            {parts.map((part) => {
              const isSelected = part.id === selectedPartId;
              const [sx, sy, sz] = part.bbox.size;
              return (
                <button
                  key={part.id}
                  type="button"
                  role="listitem"
                  className={`forma-part-card ${isSelected ? 'forma-part-card--selected' : ''}`}
                  onClick={() => onSelectPart(part)}
                >
                  <div className="forma-part-card-head">
                    <span
                      className="forma-part-swatch"
                      style={{ backgroundColor: part.color || '#5b8def' }}
                    />
                    <span className="forma-part-name">{part.name}</span>
                    <span className="forma-part-topo tabular-nums">
                      {part.faces.length}F · {part.edges.length}E
                    </span>
                  </div>
                  <div className="forma-part-metrics tabular-nums">
                    <span className="forma-part-metric">
                      {formatDim(sx)} × {formatDim(sy)} × {formatDim(sz)} mm
                    </span>
                    <span className="forma-part-metric-sub">
                      {formatVolumeCm3(part.volumeMm3)} cm³ · {formatAreaCm2(part.surfaceAreaMm2)} cm²
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* Section 1b: Imported STEP Assets */}
      {(importedStepNames.length > 0 || onImportStepClick) && (
        <section className="forma-inspector-section">
          <div className="forma-section-header">
            <div className="forma-section-title">
              <FileUp size={13} />
              <span>STEP Assets</span>
              <span className="forma-count-pill tabular-nums">{importedStepNames.length}</span>
            </div>
            {onImportStepClick && (
              <button
                type="button"
                className="forma-btn forma-btn--ghost forma-btn--xs"
                onClick={onImportStepClick}
              >
                + Import
              </button>
            )}
          </div>
          {importedStepNames.length === 0 ? (
            <div style={{ fontSize: 11, color: '#64748b', lineHeight: 1.45 }}>
              Drop a <code style={{ fontFamily: 'JetBrains Mono, monospace', color: '#94a3b8' }}>.step</code> file or click Import to design enclosures &amp; mounts around existing CAD parts.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              {importedStepNames.map((name) => (
                <div
                  key={name}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '5px 8px',
                    borderRadius: 6,
                    background: 'rgba(255,255,255,0.03)',
                    border: '1px solid rgba(255,255,255,0.08)',
                    fontSize: 11,
                    fontFamily: 'JetBrains Mono, monospace',
                    color: '#cbd5e1',
                  }}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {name}
                  </span>
                  {onRemoveStepAsset && (
                    <button
                      type="button"
                      className="forma-btn forma-btn--ghost forma-btn--xs"
                      onClick={() => onRemoveStepAsset(name)}
                      title={`Remove ${name}`}
                    >
                      <Trash2 size={11} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Section 2: Build Telemetry */}
      <section className="forma-inspector-section">
        <div className="forma-section-header">
          <div className="forma-section-title">
            <Activity size={13} />
            <span>Build Telemetry</span>
          </div>
          {stats && stats.cacheHits > 0 && (
            <span
              className="tabular-nums"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 3,
                fontSize: 10,
                fontFamily: 'JetBrains Mono, monospace',
                color: '#10b981',
                background: 'rgba(16,185,129,0.12)',
                border: '1px solid rgba(16,185,129,0.3)',
                borderRadius: 99,
                padding: '1px 6px',
              }}
              title="Upstream OpenCASCADE solids served from incremental cache"
            >
              <Zap size={10} />
              {stats.cacheHits} cached
            </span>
          )}
        </div>

        <div className="forma-telemetry-card">
          <div className="forma-telemetry-kernel">
            <Cpu size={12} />
            <span>{kernelName || 'OpenCASCADE (WASM)'}</span>
          </div>

          <div className="forma-timing-grid tabular-nums">
            <div className="forma-timing-cell">
              <span className="forma-timing-label">Parse</span>
              <span className="forma-timing-val">
                {stats ? formatMs(stats.parseMs) : '—'}
              </span>
            </div>
            <div className="forma-timing-cell">
              <span className="forma-timing-label">Eval</span>
              <span className="forma-timing-val">
                {stats ? formatMs(stats.evalMs) : '—'}
              </span>
            </div>
            <div className="forma-timing-cell">
              <span className="forma-timing-label">Mesh</span>
              <span className="forma-timing-val">
                {stats ? formatMs(stats.tessellateMs) : '—'}
              </span>
            </div>
            <div className="forma-timing-cell forma-timing-cell--total">
              <span className="forma-timing-label">Total</span>
              <span className="forma-timing-val">
                {stats ? formatMs(stats.totalMs) : '—'}
              </span>
            </div>
          </div>

          <div className="forma-mesh-stats tabular-nums">
            <div className="forma-mesh-stat">
              <span className="forma-mesh-label">Triangles</span>
              <span className="forma-mesh-val">
                {stats ? stats.triangleCount.toLocaleString() : '0'}
              </span>
            </div>
            <div className="forma-mesh-stat">
              <span className="forma-mesh-label">Faces</span>
              <span className="forma-mesh-val">
                {stats ? stats.faceCount.toLocaleString() : '0'}
              </span>
            </div>
            <div className="forma-mesh-stat">
              <span className="forma-mesh-label">Edges</span>
              <span className="forma-mesh-val">
                {stats ? stats.edgeCount.toLocaleString() : '0'}
              </span>
            </div>
          </div>
        </div>
      </section>

      {/* Section 3: Fabrication Export & Project Files */}
      <section className="forma-inspector-section forma-inspector-section--export">
        <div className="forma-section-header">
          <div className="forma-section-title">
            <Download size={13} />
            <span>Fabrication Export</span>
          </div>
        </div>

        <div className="forma-export-grid">
          <button
            type="button"
            className="forma-export-btn forma-export-btn--primary"
            disabled={isExporting || !hasGeometry}
            onClick={() => onExport('step')}
          >
            {isExporting ? <Loader2 size={14} className="forma-spin" /> : <Download size={14} />}
            <span className="forma-export-btn-text">
              <span className="forma-export-btn-title">Export STEP (.step)</span>
              <span className="forma-export-btn-sub">Exact B-Rep CAD interchange</span>
            </span>
          </button>

          {onExport3mf && (
            <button
              type="button"
              className="forma-export-btn"
              disabled={isExporting || !hasGeometry}
              onClick={onExport3mf}
            >
              <Package size={14} />
              <span className="forma-export-btn-text">
                <span className="forma-export-btn-title">Export 3MF (.3mf)</span>
                <span className="forma-export-btn-sub">Multi-part + colors (Bambu / Prusa)</span>
              </span>
            </button>
          )}

          <button
            type="button"
            className="forma-export-btn"
            disabled={isExporting || !hasGeometry}
            onClick={() => onExport('stl')}
          >
            {isExporting ? <Loader2 size={14} className="forma-spin" /> : <Box size={14} />}
            <span className="forma-export-btn-text">
              <span className="forma-export-btn-title">Export STL (.stl)</span>
              <span className="forma-export-btn-sub">Binary watertight mesh</span>
            </span>
          </button>

          {onOpenDrawingSheet && (
            <button
              type="button"
              className="forma-export-btn"
              disabled={!hasGeometry}
              onClick={onOpenDrawingSheet}
              title="Preview & print A4 ISO third-angle multi-view engineering blueprint (SVG / PDF)"
            >
              <PenTool size={14} />
              <span className="forma-export-btn-text">
                <span className="forma-export-btn-title">2D Blueprint Sheet (A4)</span>
                <span className="forma-export-btn-sub">Top / Front / Right / Iso + BOM + PDF</span>
              </span>
            </button>
          )}

          {onExport2d && (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
              <button
                type="button"
                className="forma-file-btn"
                disabled={!hasGeometry}
                onClick={() => onExport2d('svg', 'top')}
                title="1:1 mm Top View 2D SVG for laser cutting"
              >
                <PenTool size={12} />
                <span>2D SVG (Top)</span>
              </button>
              <button
                type="button"
                className="forma-file-btn"
                disabled={!hasGeometry}
                onClick={() => onExport2d('dxf', 'top')}
                title="1:1 mm Top View AutoCAD DXF for laser / CNC"
              >
                <PenTool size={12} />
                <span>2D DXF (Top)</span>
              </button>
            </div>
          )}

          {sheetMetalParts.length > 0 && onExportFlatPattern && (
            <div
              style={{
                borderRadius: 8,
                padding: '8px 9px',
                background: 'rgba(245, 158, 11, 0.08)',
                border: '1px solid rgba(245, 158, 11, 0.28)',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11, fontWeight: 600, color: '#fcd34d' }}>
                <span>Sheet-Metal Flat Pattern</span>
                <span className="tabular-nums" style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: 10 }}>
                  K={sheetMetalParts[0].flatPattern.kFactor}
                </span>
              </div>
              {sheetMetalParts.map((sm) => (
                <div key={sm.partName} style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                  <div className="tabular-nums" style={{ fontSize: 10.5, color: '#cbd5e1', fontFamily: 'JetBrains Mono, monospace' }}>
                    {sm.partName}: {sm.flatPattern.flatWidthMm.toFixed(1)} × {sm.flatPattern.flatDepthMm.toFixed(1)} mm · {sm.flatPattern.bendCount} bends
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                    <button
                      type="button"
                      className="forma-file-btn"
                      onClick={() => onExportFlatPattern(sm, 'svg')}
                      title="Unfolded 1:1 mm flat pattern SVG with dashed bend lines"
                    >
                      <PenTool size={11} />
                      <span>Flat SVG</span>
                    </button>
                    <button
                      type="button"
                      className="forma-file-btn"
                      onClick={() => onExportFlatPattern(sm, 'dxf')}
                      title="Unfolded 1:1 mm press-brake DXF (CUT_OUTLINE + BEND_LINES)"
                    >
                      <PenTool size={11} />
                      <span>Flat DXF</span>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="forma-file-row">
          <button
            type="button"
            className="forma-file-btn"
            onClick={onSaveFile}
            title="Save Forma source file (.forma)"
          >
            <Save size={13} />
            <span>Save .forma</span>
          </button>
          <button
            type="button"
            className="forma-file-btn"
            onClick={onOpenFile}
            title="Open local Forma source file (.forma)"
          >
            <FolderOpen size={13} />
            <span>Open .forma</span>
          </button>
        </div>

        {onOpenLocalFolder && (
          <button
            type="button"
            className="forma-file-btn"
            style={{ width: '100%', marginTop: 6 }}
            onClick={onOpenLocalFolder}
            title="Connect a local Git folder to edit multi-file .forma assemblies and STEP assets on disk"
          >
            <FolderOpen size={13} />
            <span>
              {localFolderName ? `Folder: ${localFolderName} (Switch)` : 'Open Local Repo Folder (Git)'}
            </span>
          </button>
        )}

        <div className="forma-local-note">
          <FileCode2 size={11} />
          <span>100% local-first · B-Rep runs in browser WASM</span>
        </div>
      </section>
    </div>
  );
};
