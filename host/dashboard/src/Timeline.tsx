// Timeline of the control loop: cycle latency (line) and deadline misses
// (bars) over the last minute, with fault and recovery markers.
import type { LiveMarker, LiveSample } from '@faultline/core';

const W = 1200;
const H = 250;
const PAD = { left: 52, right: 16, top: 46, bottom: 26 };
const WINDOW_MS = 60_000;

interface Props {
  samples: LiveSample[];
  markers: LiveMarker[];
  periodMs: number | null;
  /** The system map names a control loop (a component with `deadline`). */
  hasLoop: boolean;
}

export function Timeline({ samples, markers, periodMs, hasLoop }: Props) {
  const last = samples.at(-1);
  if (!hasLoop) {
    return (
      <div className="empty">
        This system map has no control loop (no component with a <code>deadline</code>), so there are no deadlines to plot.
      </div>
    );
  }
  if (last === undefined) {
    return <div className="empty">Waiting for control-loop statistics from the target&hellip;</div>;
  }
  const t1 = last.t_ms;
  const t0 = t1 - WINDOW_MS;
  const visible = samples.filter((s) => s.t_ms >= t0);
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const x = (t: number): number => PAD.left + ((t - t0) / WINDOW_MS) * plotW;

  // Latency axis: fitted to what was observed, but never tighter than a
  // quarter of the period, so that a healthy loop still sits low.
  const periodUs = (periodMs ?? 10) * 1000;
  const latMax = Math.max(periodUs / 4, ...visible.map((s) => s.latency_us)) * 1.2;
  const deadlineOnScale = periodMs !== null && periodUs <= latMax;
  const yLat = (us: number): number => PAD.top + plotH - (us / latMax) * plotH;
  const missMax = Math.max(5, ...visible.map((s) => s.missed));
  const barH = (n: number): number => (n / missMax) * plotH;

  const line = visible.map((s, i) => `${i === 0 ? 'M' : 'L'}${x(s.t_ms).toFixed(1)} ${yLat(s.latency_us).toFixed(1)}`).join(' ');
  const totalMissed = visible.reduce((n, s) => n + s.missed, 0);
  const shownMarkers = markers.filter((m) => m.t_ms >= t0);
  const ticks = [0, 10, 20, 30, 40, 50, 60];

  return (
    <div className="timeline">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Control loop latency and deadline misses over the last 60 seconds">
        {[0, 0.5, 1].map((f) => (
          <g key={f}>
            <line x1={PAD.left} x2={W - PAD.right} y1={PAD.top + plotH * (1 - f)} y2={PAD.top + plotH * (1 - f)} className="grid" />
            <text x={PAD.left - 8} y={PAD.top + plotH * (1 - f) + 4} className="axis" textAnchor="end">
              {((latMax * f) / 1000).toFixed(1)} ms
            </text>
          </g>
        ))}
        {ticks.map((s) => (
          <text key={s} x={x(t1 - s * 1000)} y={H - 6} className="axis" textAnchor="middle">
            {s === 0 ? 'now' : `-${s} s`}
          </text>
        ))}
        {deadlineOnScale && (
          <line x1={PAD.left} x2={W - PAD.right} y1={yLat(periodUs)} y2={yLat(periodUs)} className="deadline" />
        )}
        {visible.map((s) =>
          s.missed > 0 ? (
            <rect key={s.t_ms} x={x(s.t_ms) - 1.5} y={PAD.top + plotH - barH(s.missed)} width={3} height={barH(s.missed)} className="miss" />
          ) : null,
        )}
        <path d={line} className="latency" />
        {shownMarkers.map((m, i) => {
          // Labels of the same kind alternate between two rows, so that two
          // faults close together stay readable. Fault labels sit above the
          // plot, recovery labels just inside it; both left of their line.
          const row = shownMarkers.slice(0, i).filter((o) => o.kind === m.kind).length % 2;
          const y = m.kind === 'fault' ? 14 + row * 14 : PAD.top + 12 + row * 14;
          return (
            <g key={`${m.t_ms}-${i}`} className={`marker ${m.kind}`}>
              <line x1={x(m.t_ms)} x2={x(m.t_ms)} y1={PAD.top - 6} y2={PAD.top + plotH} />
              {m.kind !== 'end' && (
                <text x={x(m.t_ms) - 5} y={y} textAnchor="end">
                  {m.label}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <div className="legend">
        <span><i className="sw latency" /> cycle latency (period start &rarr; cycle done)</span>
        <span><i className="sw miss" /> deadline misses per sample &middot; <b>{totalMissed}</b> in the last minute</span>
        {periodMs !== null && (
          <span>
            <i className="sw deadline" /> deadline: {periodMs} ms period{deadlineOnScale ? '' : ' (above this scale)'}
          </span>
        )}
        <span><i className="sw fault" /> fault &nbsp; <i className="sw recovered" /> recovered</span>
      </div>
    </div>
  );
}
