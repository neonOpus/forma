import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Crosshair,
  Expand,
  Flame,
  Gauge,
  Package,
  Ruler,
  Scale,
  ShieldAlert,
} from 'lucide-react';
import {
  MATERIAL_LIST,
  type DfmFinding,
  type DfmReport,
  type MaterialId,
  type OverhangIssue,
} from '../analysis/dfm';
import type {
  AssemblyClearanceReport,
  ClearanceStatus,
  PartPairClearance,
} from '../analysis/interference';

export interface DfmPanelProps {
  report: DfmReport | null;
  clearanceReport?: AssemblyClearanceReport | null;
  materialId: MaterialId;
  onChangeMaterial: (id: MaterialId) => void;
  explodeFactor: number;
  onChangeExplodeFactor: (factor: number) => void;
  partCount: number;
  onSelectOverhangFace: (partName: string, faceIndex: number) => void;
  onInspectClearancePair?: (
    pointA: [number, number, number],
    pointB: [number, number, number],
    label: string
  ) => void;
}

function clearanceBadgeStyle(status: ClearanceStatus): { bg: string; border: string; text: string; label: string } {
  switch (status) {
    case 'collision':
      return { bg: 'rgba(244,63,94,0.14)', border: 'rgba(244,63,94,0.38)', text: '#fda4af', label: 'COLLISION' };
    case 'tight':
      return { bg: 'rgba(245,158,11,0.14)', border: 'rgba(245,158,11,0.38)', text: '#fcd34d', label: 'TIGHT' };
    case 'touching':
      return { bg: 'rgba(56,189,248,0.12)', border: 'rgba(56,189,248,0.35)', text: '#7dd3fc', label: 'MATING' };
    case 'clear':
      return { bg: 'rgba(16,185,129,0.12)', border: 'rgba(16,185,129,0.32)', text: '#6ee7b7', label: 'CLEAR' };
  }
}

function scoreColor(score: number): string {
  if (score >= 85) return '#10b981';
  if (score >= 60) return '#f59e0b';
  return '#f43f5e';
}

function fmtMass(grams: number): string {
  if (grams >= 1000) return `${(grams / 1000).toFixed(2)} kg`;
  return `${grams.toFixed(1)} g`;
}

function fmtCoord(v: number): string {
  const clean = Math.abs(v) < 0.05 ? 0 : v;
  return clean.toFixed(1);
}

export const DfmPanel: React.FC<DfmPanelProps> = ({
  report,
  clearanceReport = null,
  materialId,
  onChangeMaterial,
  explodeFactor,
  onChangeExplodeFactor,
  partCount,
  onSelectOverhangFace,
  onInspectClearancePair,
}) => {
  if (!report || report.partCount === 0) {
    return (
      <div style={{ padding: '16px 14px', color: '#8b95a8', fontSize: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, color: '#cbd5e1', fontWeight: 600 }}>
          <Gauge size={14} />
          <span>DFM &amp; Mass Analysis</span>
        </div>
        <p style={{ margin: 0, lineHeight: 1.5 }}>
          Build a 3D solid to inspect center of mass, material weight, 3D-print overhangs (&gt;45°), and build-plate fit.
        </p>
      </div>
    );
  }

  const sColor = scoreColor(report.score);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, padding: '12px 12px 18px' }}>
      {/* Manufacturability Score Banner */}
      <div
        style={{
          background: 'rgba(255,255,255,0.03)',
          border: '1px solid rgba(255,255,255,0.08)',
          borderRadius: 8,
          padding: '10px 12px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, fontWeight: 600, color: '#cbd5e1', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
            <Gauge size={13} color={sColor} />
            Manufacturability
          </span>
          <span
            className="tabular-nums"
            style={{
              fontFamily: 'JetBrains Mono, monospace',
              fontSize: 15,
              fontWeight: 700,
              color: sColor,
            }}
          >
            {report.score}/100
          </span>
        </div>
        <div style={{ height: 5, borderRadius: 99, background: 'rgba(255,255,255,0.08)', overflow: 'hidden' }}>
          <div
            style={{
              width: `${Math.max(4, Math.min(100, report.score))}%`,
              height: '100%',
              background: sColor,
              borderRadius: 99,
              transition: 'width 180ms ease',
            }}
          />
        </div>
        <div style={{ marginTop: 7, display: 'flex', justifyContent: 'space-between', fontSize: 11, color: '#94a3b8' }}>
          <span>
            Bed Fit (256³ mm):{' '}
            <strong style={{ color: report.fitsBuildPlate ? '#10b981' : '#f43f5e' }}>
              {report.fitsBuildPlate ? 'Fits' : 'Exceeds'}
            </strong>
          </span>
          <span className="tabular-nums" style={{ fontFamily: 'JetBrains Mono, monospace' }}>
            {report.overhangs.length} overhang{report.overhangs.length === 1 ? '' : 's'}
          </span>
        </div>
      </div>

      {/* Material & Physical Properties */}
      <div
        style={{
          background: 'rgba(255,255,255,0.025)',
          border: '1px solid rgba(255,255,255,0.08)',
          borderRadius: 8,
          padding: '10px 12px',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, fontWeight: 600, color: '#cbd5e1', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
            <Scale size={13} color="#4f8ef7" />
            Material &amp; Mass
          </span>
          <span style={{ fontSize: 10, color: '#64748b' }}>{report.material.processHint}</span>
        </div>

        <select
          value={materialId}
          onChange={(e) => onChangeMaterial(e.target.value as MaterialId)}
          aria-label="Engineering Material"
          style={{
            width: '100%',
            background: '#0d1017',
            color: '#e2e8f0',
            border: '1px solid rgba(255,255,255,0.12)',
            borderRadius: 6,
            padding: '6px 8px',
            fontSize: 12,
            outline: 'none',
            cursor: 'pointer',
          }}
        >
          {MATERIAL_LIST.map((mat) => (
            <option key={mat.id} value={mat.id}>
              {mat.name} ({mat.densityGCm3.toFixed(2)} g/cm³)
            </option>
          ))}
        </select>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
          <div style={{ background: '#0d1017', borderRadius: 6, padding: '7px 9px', border: '1px solid rgba(255,255,255,0.06)' }}>
            <div style={{ fontSize: 10, color: '#64748b', marginBottom: 2 }}>Est. Mass</div>
            <div className="tabular-nums" style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: 13, fontWeight: 600, color: '#f1f5f9' }}>
              {fmtMass(report.totalMassGrams)}
            </div>
          </div>
          <div style={{ background: '#0d1017', borderRadius: 6, padding: '7px 9px', border: '1px solid rgba(255,255,255,0.06)' }}>
            <div style={{ fontSize: 10, color: '#64748b', marginBottom: 2 }}>Raw Material</div>
            <div className="tabular-nums" style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: 13, fontWeight: 600, color: '#f1f5f9' }}>
              ${report.estimatedCostUsd.toFixed(2)}
            </div>
          </div>
          <div style={{ background: '#0d1017', borderRadius: 6, padding: '7px 9px', border: '1px solid rgba(255,255,255,0.06)' }}>
            <div style={{ fontSize: 10, color: '#64748b', marginBottom: 2 }}>Volume</div>
            <div className="tabular-nums" style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: 12, color: '#cbd5e1' }}>
              {report.totalVolumeCm3.toFixed(2)} cm³
            </div>
          </div>
          <div style={{ background: '#0d1017', borderRadius: 6, padding: '7px 9px', border: '1px solid rgba(255,255,255,0.06)' }}>
            <div style={{ fontSize: 10, color: '#64748b', marginBottom: 2 }}>Surface Area</div>
            <div className="tabular-nums" style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: 12, color: '#cbd5e1' }}>
              {report.totalSurfaceAreaCm2.toFixed(1)} cm²
            </div>
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            background: '#0d1017',
            borderRadius: 6,
            padding: '7px 9px',
            border: '1px solid rgba(255,255,255,0.06)',
            fontSize: 11,
          }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 5, color: '#94a3b8' }}>
            <Crosshair size={12} color="#4f8ef7" />
            Center of Mass
          </span>
          <span className="tabular-nums" style={{ fontFamily: 'JetBrains Mono, monospace', color: '#e2e8f0' }}>
            ({fmtCoord(report.centerOfMass[0])}, {fmtCoord(report.centerOfMass[1])}, {fmtCoord(report.centerOfMass[2])}) mm
          </span>
        </div>
      </div>

      {/* Assembly Exploded View Control */}
      {partCount > 1 && (
        <div
          style={{
            background: 'rgba(79,142,247,0.07)',
            border: '1px solid rgba(79,142,247,0.22)',
            borderRadius: 8,
            padding: '10px 12px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, fontWeight: 600, color: '#93c5fd', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              <Expand size={13} />
              Exploded View ({partCount} parts)
            </span>
            <span className="tabular-nums" style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: 11, color: '#bfdbfe' }}>
              {Math.round(explodeFactor * 100)}%
            </span>
          </div>
          <input
            type="range"
            min={0}
            max={1}
            step={0.02}
            value={explodeFactor}
            onChange={(e) => onChangeExplodeFactor(parseFloat(e.target.value))}
            style={{ width: '100%', accentColor: '#4f8ef7', cursor: 'pointer' }}
          />
        </div>
      )}

      {/* Assembly Clearance & Interference Checker */}
      {clearanceReport && clearanceReport.pairCount > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, fontWeight: 600, color: '#cbd5e1', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              <Ruler size={13} color="#22d3ee" />
              Assembly Clearance
            </span>
            <span className="tabular-nums" style={{ fontSize: 10.5, fontFamily: 'JetBrains Mono, monospace', color: clearanceReport.collisionCount > 0 ? '#fda4af' : '#6ee7b7' }}>
              {clearanceReport.collisionCount > 0
                ? `${clearanceReport.collisionCount} collision${clearanceReport.collisionCount > 1 ? 's' : ''}`
                : `${clearanceReport.pairCount} pair${clearanceReport.pairCount > 1 ? 's' : ''} OK`}
            </span>
          </div>
          {clearanceReport.pairs.map((pair: PartPairClearance) => {
            const st = clearanceBadgeStyle(pair.status);
            return (
              <button
                key={`${pair.partAId}::${pair.partBId}`}
                type="button"
                onClick={() =>
                  onInspectClearancePair?.(
                    pair.pointA,
                    pair.pointB,
                    `${pair.partAName} ↔ ${pair.partBName}`
                  )
                }
                title="Click to display exact 3D witness distance between these parts"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  width: '100%',
                  textAlign: 'left',
                  padding: '7px 9px',
                  borderRadius: 6,
                  background: st.bg,
                  border: `1px solid ${st.border}`,
                  color: '#f1f5f9',
                  cursor: onInspectClearancePair ? 'pointer' : 'default',
                  fontSize: 11,
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontFamily: 'JetBrains Mono, monospace', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {pair.partAName} ↔ {pair.partBName}
                  </div>
                  <div style={{ fontSize: 10, color: '#94a3b8', marginTop: 2 }}>
                    {pair.status === 'collision'
                      ? `${pair.intersectingPairs} intersecting triangles · click to inspect`
                      : `Min gap ${pair.minDistanceMm.toFixed(2)} mm · click to measure`}
                  </div>
                </div>
                <span
                  style={{
                    flexShrink: 0,
                    fontSize: 9.5,
                    fontWeight: 700,
                    fontFamily: 'JetBrains Mono, monospace',
                    color: st.text,
                    letterSpacing: '0.04em',
                  }}
                >
                  {st.label}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Overhang Faces (Clickable to highlight in 3D!) */}
      {report.overhangs.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, fontWeight: 600, color: '#f59e0b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
            <Flame size={13} />
            Overhang Faces (&gt;45°)
          </div>
          {report.overhangs.map((oh: OverhangIssue) => (
            <button
              key={`${oh.partId}-${oh.faceIndex}`}
              type="button"
              onClick={() => onSelectOverhangFace(oh.partName, oh.faceIndex)}
              title="Click to highlight this face in the 3D viewport"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                width: '100%',
                textAlign: 'left',
                padding: '7px 9px',
                borderRadius: 6,
                background: oh.severity === 'critical' ? 'rgba(244,63,94,0.10)' : 'rgba(245,158,11,0.10)',
                border: `1px solid ${oh.severity === 'critical' ? 'rgba(244,63,94,0.28)' : 'rgba(245,158,11,0.28)'}`,
                color: '#f1f5f9',
                cursor: 'pointer',
                fontSize: 11,
              }}
            >
              <div>
                <div style={{ fontFamily: 'JetBrains Mono, monospace', fontWeight: 600, color: oh.severity === 'critical' ? '#fda4af' : '#fcd34d' }}>
                  {oh.partName} · {oh.selector}
                </div>
                <div style={{ fontSize: 10, color: '#94a3b8', marginTop: 2 }}>
                  Area {oh.areaMm2.toFixed(1)} mm² · click to inspect
                </div>
              </div>
              <span className="tabular-nums" style={{ fontFamily: 'JetBrains Mono, monospace', fontWeight: 700, color: oh.severity === 'critical' ? '#f43f5e' : '#f59e0b' }}>
                {oh.maxOverhangDeg.toFixed(0)}°
              </span>
            </button>
          ))}
        </div>
      )}

      {/* DFM Checklist Findings */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, fontWeight: 600, color: '#cbd5e1', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
          <Package size={13} color="#94a3b8" />
          DFM Checks
        </div>
        {report.findings.map((finding: DfmFinding) => {
          const isPass = finding.severity === 'pass';
          const isCrit = finding.severity === 'critical';
          const Icon = isPass ? CheckCircle2 : isCrit ? ShieldAlert : AlertTriangle;
          const color = isPass ? '#10b981' : isCrit ? '#f43f5e' : '#f59e0b';
          const clickable = finding.partName !== undefined && finding.faceIndex !== undefined;

          return (
            <div
              key={finding.id}
              onClick={() => {
                if (clickable && finding.partName && finding.faceIndex !== undefined) {
                  onSelectOverhangFace(finding.partName, finding.faceIndex);
                }
              }}
              style={{
                display: 'flex',
                gap: 8,
                padding: '7px 9px',
                borderRadius: 6,
                background: 'rgba(255,255,255,0.025)',
                border: '1px solid rgba(255,255,255,0.07)',
                cursor: clickable ? 'pointer' : 'default',
              }}
            >
              <Icon size={14} color={color} style={{ flexShrink: 0, marginTop: 1 }} />
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 11, fontWeight: 600, color: '#e2e8f0' }}>{finding.title}</div>
                <div style={{ fontSize: 10.5, color: '#94a3b8', marginTop: 2, lineHeight: 1.4 }}>{finding.detail}</div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
