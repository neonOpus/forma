import React, { useMemo, useState } from 'react';
import {
  Activity,
  ArrowUpDown,
  Cog,
  Pause,
  Play,
  Plus,
  RotateCcw,
  RotateCw,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import type { TessellatedPart } from '../kernel/types';
import {
  createDefaultTrack,
  evaluateMotionTrack,
  summarizeGearTrain,
  type JointKind,
  type MotionTrack,
} from '../sim/motion';

export interface MotionPanelProps {
  parts: TessellatedPart[];
  tracks: MotionTrack[];
  playing: boolean;
  timeSec: number;
  playbackRate: number;
  onChangeTracks: (tracks: MotionTrack[]) => void;
  onTogglePlay: () => void;
  onResetTime: () => void;
  onScrubTime: (timeSec: number) => void;
  onChangePlaybackRate: (rate: number) => void;
  onAutoDetect: () => void;
}

const SPEED_RATES = [0.5, 1, 2, 4] as const;
const TIMELINE_MAX_SEC = 6.0;
const MONO_FONT = 'JetBrains Mono, ui-monospace, SFMono-Regular, Menlo, monospace';

type AxisKey = 'X' | 'Y' | 'Z';

const AXIS_VECTORS: Record<AxisKey, [number, number, number]> = {
  X: [1, 0, 0],
  Y: [0, 1, 0],
  Z: [0, 0, 1],
};

function getDominantAxisKey(axis: [number, number, number]): AxisKey {
  const ax = Math.abs(axis[0]);
  const ay = Math.abs(axis[1]);
  const az = Math.abs(axis[2]);
  if (ax >= ay && ax >= az) return 'X';
  if (ay >= ax && ay >= az) return 'Y';
  return 'Z';
}

function fmtSigned(value: number, decimals = 1): string {
  const clean = Math.abs(value) < 1e-4 ? 0 : value;
  const sign = clean > 0 ? '+' : '';
  return `${sign}${clean.toFixed(decimals)}`;
}

function fmtCoord(v: number): string {
  const clean = Math.abs(v) < 0.05 ? 0 : v;
  return clean.toFixed(1);
}

export const MotionPanel: React.FC<MotionPanelProps> = ({
  parts,
  tracks,
  playing,
  timeSec,
  playbackRate,
  onChangeTracks,
  onTogglePlay,
  onResetTime,
  onScrubTime,
  onChangePlaybackRate,
  onAutoDetect,
}) => {
  const [showAddForm, setShowAddForm] = useState(false);
  const [newPartName, setNewPartName] = useState<string>('');
  const [newKind, setNewKind] = useState<JointKind>('revolute');
  const [newAxis, setNewAxis] = useState<AxisKey>('Z');
  const [newSpeed, setNewSpeed] = useState<number>(24);
  const [newAmplitude, setNewAmplitude] = useState<number>(14);

  const partColorMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of parts) {
      map.set(p.name, p.color || '#4f8ef7');
    }
    return map;
  }, [parts]);

  const gearSummary = useMemo(() => summarizeGearTrain(tracks), [tracks]);

  // Compute live driver readout (angle in deg for revolute, or stroke in mm for prismatic)
  const liveDriverReadout = useMemo(() => {
    const activeRev = tracks.find((t) => t.enabled && t.kind === 'revolute');
    if (activeRev) {
      const tf = evaluateMotionTrack(activeRev, timeSec);
      const deg = (tf.rotationAngleRad * 180) / Math.PI;
      const normalized = Math.abs(deg) < 0.05 ? 0 : deg;
      return {
        label: 'Driver Angle',
        value: `${normalized.toFixed(1)}°`,
        accent: '#4f8ef7',
      };
    }
    const activePris = tracks.find((t) => t.enabled && t.kind === 'prismatic');
    if (activePris) {
      const tf = evaluateMotionTrack(activePris, timeSec);
      const disp = Math.hypot(tf.translation[0], tf.translation[1], tf.translation[2]);
      return {
        label: 'Stroke Pos',
        value: `${disp.toFixed(2)} mm`,
        accent: '#f59e0b',
      };
    }
    return {
      label: 'Driver Angle',
      value: '0.0°',
      accent: '#64748b',
    };
  }, [tracks, timeSec]);

  const activeCount = useMemo(
    () => tracks.filter((t) => t.enabled).length,
    [tracks],
  );

  // Determine the first gear track ID so adjusting driver RPM keeps meshing gears synchronized
  const driverGearTrackId = useMemo(() => {
    const firstGear = tracks.find(
      (t) => t.kind === 'revolute' && typeof t.teeth === 'number' && t.teeth > 0,
    );
    return firstGear?.id ?? null;
  }, [tracks]);

  if (parts.length === 0) {
    return (
      <div style={{ padding: '16px 14px', color: '#8b95a8', fontSize: 12 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            marginBottom: 8,
            color: '#cbd5e1',
            fontWeight: 600,
          }}
        >
          <Activity size={14} color="#4f8ef7" />
          <span>Mechanism Motion Simulator</span>
        </div>
        <p style={{ margin: 0, lineHeight: 1.5 }}>
          Build a 3D solid or multi-part assembly to auto-detect meshing spur gear trains,
          fastener strokes, and rigid-body 60fps kinematic joints.
        </p>
      </div>
    );
  }

  const updateTrack = (id: string, patch: Partial<MotionTrack>) => {
    // If editing the driver gear's base speed, sync all linked gear-train tracks
    const isDriverSpeedChange =
      driverGearTrackId !== null &&
      id === driverGearTrackId &&
      patch.speed !== undefined &&
      gearSummary !== null;

    const next = tracks.map((t) => {
      if (t.id === id) {
        return { ...t, ...patch };
      }
      if (
        isDriverSpeedChange &&
        t.kind === 'revolute' &&
        (typeof t.teeth === 'number' || t.id.startsWith('auto-bearing-'))
      ) {
        return { ...t, speed: patch.speed as number };
      }
      return t;
    });
    onChangeTracks(next);
  };

  const removeTrack = (id: string) => {
    onChangeTracks(tracks.filter((t) => t.id !== id));
  };

  const handleOpenAddForm = () => {
    if (!newPartName || !parts.some((p) => p.name === newPartName)) {
      setNewPartName(parts[0].name);
    }
    setShowAddForm((prev) => !prev);
  };

  const handleCommitAddJoint = (e: React.FormEvent) => {
    e.preventDefault();
    const targetPart = parts.find((p) => p.name === newPartName) ?? parts[0];
    if (!targetPart) return;
    const created = createDefaultTrack(targetPart, newKind, AXIS_VECTORS[newAxis], {
      speed: newSpeed,
      amplitudeMm: newKind === 'prismatic' ? newAmplitude : 0,
    });
    onChangeTracks([...tracks, created]);
    setShowAddForm(false);
  };

  const scrubberValue =
    timeSec <= TIMELINE_MAX_SEC
      ? Math.max(0, timeSec)
      : timeSec % TIMELINE_MAX_SEC;

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        padding: '12px 12px 20px',
        color: '#e2e8f0',
      }}
    >
      {/* Transport Control Deck */}
      <div
        style={{
          background: '#131722',
          border: '1px solid rgba(255,255,255,0.08)',
          borderRadius: 9,
          padding: '11px 12px',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        {/* Top Row: Play/Pause + Reset + Live Badge */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
          <button
            type="button"
            onClick={onTogglePlay}
            aria-label={playing ? 'Pause simulation' : 'Start simulation'}
            style={{
              flex: 1,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 7,
              height: 34,
              borderRadius: 7,
              border: playing
                ? '1px solid rgba(16,185,129,0.45)'
                : '1px solid rgba(79,142,247,0.5)',
              background: playing
                ? 'linear-gradient(180deg, rgba(16,185,129,0.24) 0%, rgba(16,185,129,0.12) 100%)'
                : 'linear-gradient(180deg, rgba(79,142,247,0.28) 0%, rgba(79,142,247,0.14) 100%)',
              color: playing ? '#6ee7b7' : '#dbeafe',
              fontSize: 12,
              fontWeight: 600,
              letterSpacing: '0.01em',
              cursor: 'pointer',
              transition: 'background 140ms ease, border-color 140ms ease',
            }}
          >
            {playing ? <Pause size={14} /> : <Play size={14} />}
            <span>{playing ? 'Pause' : 'Simulate'}</span>
          </button>

          <button
            type="button"
            onClick={onResetTime}
            title="Reset simulation to 0.00s (0°)"
            aria-label="Reset simulation time"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 5,
              height: 34,
              padding: '0 10px',
              borderRadius: 7,
              border: '1px solid rgba(255,255,255,0.10)',
              background: '#0d1017',
              color: '#cbd5e1',
              fontSize: 11.5,
              fontWeight: 500,
              cursor: 'pointer',
            }}
          >
            <RotateCcw size={13} />
            <span>0°</span>
          </button>
        </div>

        {/* Speed Multiplier Pills */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <span
            style={{
              fontSize: 10.5,
              fontWeight: 600,
              color: '#64748b',
              textTransform: 'uppercase',
              letterSpacing: '0.06em',
            }}
          >
            Speed
          </span>
          <div style={{ display: 'flex', gap: 4 }}>
            {SPEED_RATES.map((rate) => {
              const active = Math.abs(playbackRate - rate) < 1e-6;
              return (
                <button
                  key={rate}
                  type="button"
                  onClick={() => onChangePlaybackRate(rate)}
                  className="tabular-nums"
                  style={{
                    minWidth: 38,
                    height: 24,
                    padding: '0 7px',
                    borderRadius: 5,
                    border: active
                      ? '1px solid rgba(79,142,247,0.55)'
                      : '1px solid rgba(255,255,255,0.08)',
                    background: active ? 'rgba(79,142,247,0.18)' : '#0d1017',
                    color: active ? '#93c5fd' : '#94a3b8',
                    fontFamily: MONO_FONT,
                    fontSize: 11,
                    fontWeight: active ? 700 : 500,
                    cursor: 'pointer',
                  }}
                >
                  {rate}×
                </button>
              );
            })}
          </div>
        </div>

        {/* Timeline Scrubber (0.0s .. 6.0s) + Live Driver Angle */}
        <div
          style={{
            background: '#0d1017',
            border: '1px solid rgba(255,255,255,0.06)',
            borderRadius: 7,
            padding: '8px 10px',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              fontSize: 11,
            }}
          >
            <span
              className="tabular-nums"
              style={{
                fontFamily: MONO_FONT,
                color: '#cbd5e1',
                fontWeight: 600,
              }}
            >
              t = {timeSec.toFixed(2)}s
            </span>
            <span
              className="tabular-nums"
              style={{
                fontFamily: MONO_FONT,
                color: liveDriverReadout.accent,
                fontWeight: 600,
              }}
              title={liveDriverReadout.label}
            >
              {liveDriverReadout.value}
            </span>
          </div>

          <input
            type="range"
            aria-label="Simulation timeline scrubber"
            min={0}
            max={TIMELINE_MAX_SEC}
            step={0.02}
            value={scrubberValue}
            onChange={(e) => {
              const v = parseFloat(e.target.value);
              if (Number.isFinite(v)) onScrubTime(v);
            }}
            style={{
              width: '100%',
              margin: 0,
              accentColor: playing ? '#10b981' : '#4f8ef7',
              cursor: 'pointer',
            }}
          />

          <div
            className="tabular-nums"
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              fontFamily: MONO_FONT,
              fontSize: 9.5,
              color: '#64748b',
            }}
          >
            <span>0.0s</span>
            <span>3.0s</span>
            <span>6.0s</span>
          </div>
        </div>
      </div>

      {/* Auto-Detect Mechanism Button */}
      <button
        type="button"
        onClick={onAutoDetect}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 7,
          width: '100%',
          height: 32,
          borderRadius: 7,
          border: '1px solid rgba(245,158,11,0.32)',
          background:
            'linear-gradient(180deg, rgba(245,158,11,0.14) 0%, rgba(245,158,11,0.06) 100%)',
          color: '#fcd34d',
          fontSize: 11.5,
          fontWeight: 600,
          cursor: 'pointer',
        }}
      >
        <Wand2 size={13} />
        <span>Auto-Detect Mechanism</span>
      </button>

      {/* Gear Ratio Summary Banner (when >= 2 gears detected) */}
      {gearSummary && (
        <div
          style={{
            background: 'rgba(79,142,247,0.08)',
            border: '1px solid rgba(79,142,247,0.28)',
            borderRadius: 8,
            padding: '9px 11px',
            display: 'flex',
            flexDirection: 'column',
            gap: 5,
          }}
        >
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
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 10.5,
                fontWeight: 700,
                color: '#93c5fd',
                textTransform: 'uppercase',
                letterSpacing: '0.05em',
              }}
            >
              <Cog size={13} color="#4f8ef7" />
              Gear Train {gearSummary.teethChain.map((t) => `${t}T`).join(' → ')}
            </span>
            <span
              className="tabular-nums"
              style={{
                fontFamily: MONO_FONT,
                fontSize: 10.5,
                fontWeight: 700,
                color: '#fcd34d',
              }}
            >
              Ratio {gearSummary.reductionRatio.toFixed(2)} : 1
            </span>
          </div>
          <div
            className="tabular-nums"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              fontFamily: MONO_FONT,
              fontSize: 11,
              color: '#cbd5e1',
            }}
          >
            <span>Input {fmtSigned(gearSummary.driverRpm, 1)} RPM</span>
            <span style={{ color: '#64748b' }}>·</span>
            <span style={{ color: '#f59e0b', fontWeight: 600 }}>
              Output {fmtSigned(gearSummary.outputRpm, 1)} RPM
            </span>
          </div>
        </div>
      )}

      {/* Track List Header + Add Joint Button */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginTop: 2,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 11,
            fontWeight: 600,
            color: '#cbd5e1',
            textTransform: 'uppercase',
            letterSpacing: '0.05em',
          }}
        >
          <Activity size={13} color="#4f8ef7" />
          <span>Joints</span>
          <span
            className="tabular-nums"
            style={{
              fontFamily: MONO_FONT,
              fontSize: 10,
              padding: '1px 6px',
              borderRadius: 99,
              background: 'rgba(255,255,255,0.07)',
              color: '#94a3b8',
            }}
          >
            {activeCount}/{tracks.length}
          </span>
        </div>

        <button
          type="button"
          onClick={handleOpenAddForm}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            height: 24,
            padding: '0 8px',
            borderRadius: 5,
            border: '1px solid rgba(255,255,255,0.12)',
            background: showAddForm ? 'rgba(79,142,247,0.18)' : '#131722',
            color: showAddForm ? '#93c5fd' : '#cbd5e1',
            fontSize: 11,
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          {showAddForm ? <X size={12} /> : <Plus size={12} />}
          <span>{showAddForm ? 'Cancel' : 'Add Joint'}</span>
        </button>
      </div>

      {/* Compact Inline "+ Add Joint" Form */}
      {showAddForm && (
        <form
          onSubmit={handleCommitAddJoint}
          style={{
            background: '#131722',
            border: '1px solid rgba(79,142,247,0.35)',
            borderRadius: 8,
            padding: '10px 11px',
            display: 'flex',
            flexDirection: 'column',
            gap: 9,
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <label
              htmlFor="motion-add-part"
              style={{ fontSize: 10, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.05em' }}
            >
              Target Part
            </label>
            <select
              id="motion-add-part"
              value={parts.some((p) => p.name === newPartName) ? newPartName : parts[0].name}
              onChange={(e) => setNewPartName(e.target.value)}
              style={{
                width: '100%',
                background: '#0d1017',
                color: '#e2e8f0',
                border: '1px solid rgba(255,255,255,0.12)',
                borderRadius: 6,
                padding: '6px 8px',
                fontSize: 11.5,
                fontFamily: MONO_FONT,
                outline: 'none',
              }}
            >
              {parts.map((p) => (
                <option key={p.id} value={p.name}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8, alignItems: 'end' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 10, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Joint Kind
              </span>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4 }}>
                {(['revolute', 'prismatic'] as const).map((kind) => {
                  const active = newKind === kind;
                  const accent = kind === 'revolute' ? '#4f8ef7' : '#f59e0b';
                  return (
                    <button
                      key={kind}
                      type="button"
                      onClick={() => {
                        setNewKind(kind);
                        setNewSpeed(kind === 'revolute' ? 24 : 20);
                      }}
                      style={{
                        height: 26,
                        borderRadius: 5,
                        border: active
                          ? `1px solid ${accent}`
                          : '1px solid rgba(255,255,255,0.09)',
                        background: active ? `${accent}22` : '#0d1017',
                        color: active ? '#f8fafc' : '#94a3b8',
                        fontSize: 11,
                        fontWeight: 600,
                        cursor: 'pointer',
                      }}
                    >
                      {kind === 'revolute' ? 'Revolute' : 'Prismatic'}
                    </button>
                  );
                })}
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 10, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Axis
              </span>
              <div style={{ display: 'flex', gap: 3 }}>
                {(['X', 'Y', 'Z'] as const).map((ax) => {
                  const active = newAxis === ax;
                  return (
                    <button
                      key={ax}
                      type="button"
                      onClick={() => setNewAxis(ax)}
                      style={{
                        width: 26,
                        height: 26,
                        borderRadius: 5,
                        border: active
                          ? '1px solid rgba(79,142,247,0.65)'
                          : '1px solid rgba(255,255,255,0.09)',
                        background: active ? 'rgba(79,142,247,0.2)' : '#0d1017',
                        color: active ? '#93c5fd' : '#94a3b8',
                        fontFamily: MONO_FONT,
                        fontSize: 11,
                        fontWeight: 700,
                        cursor: 'pointer',
                      }}
                    >
                      {ax}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: newKind === 'prismatic' ? '1fr 1fr' : '1fr',
              gap: 8,
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <label
                htmlFor="motion-add-speed"
                style={{ fontSize: 10, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.05em' }}
              >
                {newKind === 'revolute' ? 'Speed (RPM)' : 'Cycles / Min'}
              </label>
              <input
                id="motion-add-speed"
                type="number"
                step={1}
                min={newKind === 'revolute' ? -240 : 1}
                max={240}
                value={newSpeed}
                onChange={(e) => setNewSpeed(parseFloat(e.target.value) || 0)}
                className="tabular-nums"
                style={{
                  width: '100%',
                  boxSizing: 'border-box',
                  background: '#0d1017',
                  color: '#f1f5f9',
                  border: '1px solid rgba(255,255,255,0.12)',
                  borderRadius: 5,
                  padding: '5px 8px',
                  fontFamily: MONO_FONT,
                  fontSize: 11.5,
                  outline: 'none',
                }}
              />
            </div>

            {newKind === 'prismatic' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <label
                  htmlFor="motion-add-amp"
                  style={{ fontSize: 10, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.05em' }}
                >
                  Stroke (mm)
                </label>
                <input
                  id="motion-add-amp"
                  type="number"
                  step={0.5}
                  min={0.5}
                  max={200}
                  value={newAmplitude}
                  onChange={(e) => setNewAmplitude(parseFloat(e.target.value) || 0)}
                  className="tabular-nums"
                  style={{
                    width: '100%',
                    boxSizing: 'border-box',
                    background: '#0d1017',
                    color: '#f1f5f9',
                    border: '1px solid rgba(255,255,255,0.12)',
                    borderRadius: 5,
                    padding: '5px 8px',
                    fontFamily: MONO_FONT,
                    fontSize: 11.5,
                    outline: 'none',
                  }}
                />
              </div>
            )}
          </div>

          <button
            type="submit"
            style={{
              height: 29,
              borderRadius: 6,
              border: '1px solid rgba(79,142,247,0.5)',
              background: 'rgba(79,142,247,0.22)',
              color: '#dbeafe',
              fontSize: 11.5,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            Add Kinematic Joint
          </button>
        </form>
      )}

      {/* Track Cards */}
      {tracks.length === 0 ? (
        <div
          style={{
            background: '#131722',
            border: '1px dashed rgba(255,255,255,0.12)',
            borderRadius: 8,
            padding: '14px 12px',
            textAlign: 'center',
            fontSize: 11.5,
            color: '#94a3b8',
            lineHeight: 1.5,
          }}
        >
          No kinematic tracks configured yet. Click{' '}
          <strong style={{ color: '#fcd34d' }}>Auto-Detect Mechanism</strong> or{' '}
          <strong style={{ color: '#93c5fd' }}>+ Add Joint</strong>.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {tracks.map((track) => {
            const isRev = track.kind === 'revolute';
            const axisKey = getDominantAxisKey(track.axis);
            const effectiveRpm = track.speed * track.ratio;
            const partDotColor = partColorMap.get(track.partName) ?? '#4f8ef7';
            const isLinkedGearFollower =
              driverGearTrackId !== null &&
              track.id !== driverGearTrackId &&
              typeof track.teeth === 'number';

            return (
              <div
                key={track.id}
                style={{
                  background: '#131722',
                  border: track.enabled
                    ? '1px solid rgba(255,255,255,0.10)'
                    : '1px solid rgba(255,255,255,0.05)',
                  borderRadius: 8,
                  padding: '9px 10px',
                  opacity: track.enabled ? 1 : 0.58,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  transition: 'opacity 140ms ease',
                }}
              >
                {/* Card Header: Enable Checkbox + Part Name + Joint Badge + Delete */}
                <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                  <input
                    type="checkbox"
                    checked={track.enabled}
                    aria-label={`Toggle ${track.partName} motion track`}
                    onChange={(e) => updateTrack(track.id, { enabled: e.target.checked })}
                    style={{
                      accentColor: '#10b981',
                      width: 14,
                      height: 14,
                      margin: 0,
                      cursor: 'pointer',
                      flexShrink: 0,
                    }}
                  />

                  <span
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: 99,
                      background: partDotColor,
                      flexShrink: 0,
                    }}
                  />

                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 5,
                        fontFamily: MONO_FONT,
                        fontSize: 11.5,
                        fontWeight: 600,
                        color: '#f1f5f9',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {track.partName}
                      </span>
                      {typeof track.teeth === 'number' && (
                        <span
                          className="tabular-nums"
                          style={{
                            fontSize: 9.5,
                            padding: '1px 5px',
                            borderRadius: 4,
                            background: 'rgba(245,158,11,0.14)',
                            border: '1px solid rgba(245,158,11,0.3)',
                            color: '#fcd34d',
                            flexShrink: 0,
                          }}
                        >
                          {track.teeth}T
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Revolute / Prismatic Badge */}
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      padding: '2px 6px',
                      borderRadius: 4,
                      fontSize: 9.5,
                      fontWeight: 700,
                      letterSpacing: '0.04em',
                      textTransform: 'uppercase',
                      background: isRev
                        ? 'rgba(79,142,247,0.14)'
                        : 'rgba(245,158,11,0.14)',
                      border: isRev
                        ? '1px solid rgba(79,142,247,0.34)'
                        : '1px solid rgba(245,158,11,0.34)',
                      color: isRev ? '#93c5fd' : '#fcd34d',
                      flexShrink: 0,
                    }}
                  >
                    {isRev ? <RotateCw size={10} /> : <ArrowUpDown size={10} />}
                    {isRev ? 'Revolute' : 'Prismatic'}
                  </span>

                  <button
                    type="button"
                    onClick={() => removeTrack(track.id)}
                    title="Delete joint track"
                    aria-label={`Delete ${track.partName} track`}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      width: 22,
                      height: 22,
                      borderRadius: 5,
                      border: 'none',
                      background: 'transparent',
                      color: '#64748b',
                      cursor: 'pointer',
                      flexShrink: 0,
                    }}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>

                {/* Axis Pills + Ratio/Pivot Metadata Row */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <span style={{ fontSize: 10, color: '#64748b', marginRight: 2 }}>
                      Axis
                    </span>
                    {(['X', 'Y', 'Z'] as const).map((ax) => {
                      const active = axisKey === ax;
                      return (
                        <button
                          key={ax}
                          type="button"
                          onClick={() => updateTrack(track.id, { axis: AXIS_VECTORS[ax] })}
                          style={{
                            width: 23,
                            height: 21,
                            borderRadius: 4,
                            border: active
                              ? '1px solid rgba(79,142,247,0.55)'
                              : '1px solid rgba(255,255,255,0.08)',
                            background: active ? 'rgba(79,142,247,0.18)' : '#0d1017',
                            color: active ? '#93c5fd' : '#94a3b8',
                            fontFamily: MONO_FONT,
                            fontSize: 10,
                            fontWeight: 700,
                            cursor: 'pointer',
                          }}
                        >
                          {ax}
                        </button>
                      );
                    })}
                  </div>

                  {isRev ? (
                    <span
                      className="tabular-nums"
                      style={{
                        fontFamily: MONO_FONT,
                        fontSize: 10,
                        color: '#64748b',
                      }}
                      title="Pivot center (mm)"
                    >
                      @({fmtCoord(track.pivot[0])}, {fmtCoord(track.pivot[1])}, {fmtCoord(track.pivot[2])})
                    </span>
                  ) : (
                    <span
                      className="tabular-nums"
                      style={{
                        fontFamily: MONO_FONT,
                        fontSize: 10,
                        color: '#94a3b8',
                      }}
                    >
                      0 ↔ {track.amplitudeMm.toFixed(1)} mm
                    </span>
                  )}
                </div>

                {/* Primary Motion Slider */}
                {isRev ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        fontSize: 10.5,
                      }}
                    >
                      <span style={{ color: '#94a3b8' }}>
                        {isLinkedGearFollower ? 'Meshed Speed' : 'Angular Speed'}
                        {Math.abs(track.ratio - 1) > 1e-4 && (
                          <span
                            className="tabular-nums"
                            style={{
                              marginLeft: 5,
                              fontFamily: MONO_FONT,
                              fontSize: 9.5,
                              color: '#f59e0b',
                            }}
                          >
                            (×{track.ratio.toFixed(2)})
                          </span>
                        )}
                      </span>
                      <span
                        className="tabular-nums"
                        style={{
                          fontFamily: MONO_FONT,
                          fontWeight: 600,
                          color: effectiveRpm < 0 ? '#f59e0b' : '#93c5fd',
                        }}
                      >
                        {fmtSigned(effectiveRpm, 1)} RPM
                      </span>
                    </div>
                    <input
                      type="range"
                      aria-label={`${track.partName} RPM`}
                      min={-120}
                      max={120}
                      step={1}
                      value={Math.max(-120, Math.min(120, track.speed))}
                      onChange={(e) => {
                        const v = parseFloat(e.target.value);
                        if (Number.isFinite(v)) updateTrack(track.id, { speed: v });
                      }}
                      style={{
                        width: '100%',
                        margin: 0,
                        accentColor: '#4f8ef7',
                        cursor: 'pointer',
                      }}
                    />
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          fontSize: 10.5,
                        }}
                      >
                        <span style={{ color: '#94a3b8' }}>Stroke Amplitude</span>
                        <span
                          className="tabular-nums"
                          style={{
                            fontFamily: MONO_FONT,
                            fontWeight: 600,
                            color: '#fcd34d',
                          }}
                        >
                          {track.amplitudeMm.toFixed(1)} mm
                        </span>
                      </div>
                      <input
                        type="range"
                        aria-label={`${track.partName} stroke amplitude`}
                        min={1}
                        max={60}
                        step={0.5}
                        value={Math.max(1, Math.min(60, track.amplitudeMm))}
                        onChange={(e) => {
                          const v = parseFloat(e.target.value);
                          if (Number.isFinite(v)) updateTrack(track.id, { amplitudeMm: v });
                        }}
                        style={{
                          width: '100%',
                          margin: 0,
                          accentColor: '#f59e0b',
                          cursor: 'pointer',
                        }}
                      />
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          fontSize: 10.5,
                        }}
                      >
                        <span style={{ color: '#94a3b8' }}>Cycle Rate</span>
                        <span
                          className="tabular-nums"
                          style={{
                            fontFamily: MONO_FONT,
                            fontWeight: 600,
                            color: '#cbd5e1',
                          }}
                        >
                          {track.speed.toFixed(0)} cpm
                        </span>
                      </div>
                      <input
                        type="range"
                        aria-label={`${track.partName} cycle speed`}
                        min={2}
                        max={90}
                        step={1}
                        value={Math.max(2, Math.min(90, track.speed))}
                        onChange={(e) => {
                          const v = parseFloat(e.target.value);
                          if (Number.isFinite(v)) updateTrack(track.id, { speed: v });
                        }}
                        style={{
                          width: '100%',
                          margin: 0,
                          accentColor: '#10b981',
                          cursor: 'pointer',
                        }}
                      />
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
