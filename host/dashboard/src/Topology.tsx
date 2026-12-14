// Topology view: components as nodes, dependencies as edges, live state colours
// and the fault controls of each component.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ComponentStatus, FaultRequest, LiveComponent } from '@faultline/core';

const NODE_W = 300;
const NODE_H = 172;
const COL_GAP = 150;
const ROW_GAP = 28;

const STATUS_TEXT: Record<ComponentStatus, string> = {
  healthy: 'healthy',
  faulted: 'faulted',
  recovering: 'recovering',
  disturbed: 'disturbed',
};

const SEVERITY: Record<ComponentStatus, number> = { healthy: 0, disturbed: 1, recovering: 2, faulted: 3 };

/** How long a non-healthy state stays on screen at least. */
const HOLD_MS = 1200;

/**
 * Recoveries take milliseconds; nobody could see a node turn red and green
 * again. The view therefore keeps the worst recent state visible for HOLD_MS.
 * This is presentation only: the measured times shown on the node are exact.
 */
function useHeldStatus(components: LiveComponent[]): Record<string, ComponentStatus> {
  const held = useRef(new Map<string, { status: ComponentStatus; until: number }>());
  const [, tick] = useState(0);
  const now = Date.now();

  for (const c of components) {
    const current = held.current.get(c.name);
    if (c.status !== 'healthy' && (current === undefined || current.until < now || SEVERITY[c.status] >= SEVERITY[current.status])) {
      held.current.set(c.name, { status: c.status, until: now + HOLD_MS });
    }
  }
  const shown: Record<string, ComponentStatus> = {};
  let pending = false;
  for (const c of components) {
    const h = held.current.get(c.name);
    const active = h !== undefined && h.until > now;
    shown[c.name] = active && SEVERITY[h.status] > SEVERITY[c.status] ? h.status : c.status;
    pending ||= active;
  }
  useEffect(() => {
    if (!pending) {
      return undefined;
    }
    const timer = setTimeout(() => tick((n) => n + 1), 150);
    return () => clearTimeout(timer);
  });
  return shown;
}

interface Placed {
  component: LiveComponent;
  x: number;
  y: number;
}

/** Dependents on the left, the components they depend on to the right. */
function layout(components: LiveComponent[]): { nodes: Placed[]; width: number; height: number } {
  const byName = new Map(components.map((c) => [c.name, c]));
  const depth = new Map<string, number>();
  const depthOf = (name: string, seen: Set<string>): number => {
    const known = depth.get(name);
    if (known !== undefined) {
      return known;
    }
    if (seen.has(name)) {
      return 0; // dependency cycle: do not recurse forever
    }
    seen.add(name);
    const deps = byName.get(name)?.depends_on ?? [];
    const d = deps.length === 0 ? 0 : 1 + Math.max(...deps.map((dep) => depthOf(dep, seen)));
    depth.set(name, d);
    return d;
  };
  components.forEach((c) => depthOf(c.name, new Set()));
  const maxDepth = Math.max(0, ...depth.values());

  const columns: LiveComponent[][] = Array.from({ length: maxDepth + 1 }, () => []);
  for (const c of components) {
    columns[maxDepth - (depth.get(c.name) ?? 0)]?.push(c);
  }
  const rows = Math.max(1, ...columns.map((col) => col.length));
  const height = rows * NODE_H + (rows - 1) * ROW_GAP;
  const nodes: Placed[] = [];
  columns.forEach((col, ci) => {
    const colHeight = col.length * NODE_H + (col.length - 1) * ROW_GAP;
    col.forEach((component, ri) => {
      nodes.push({ component, x: ci * (NODE_W + COL_GAP), y: (height - colHeight) / 2 + ri * (NODE_H + ROW_GAP) });
    });
  });
  return { nodes, width: columns.length * NODE_W + (columns.length - 1) * COL_GAP, height };
}

interface Props {
  components: LiveComponent[];
  /** Period of the control loop, as reported by the target. */
  periodMs: number | null;
  busy: boolean;
  onInject: (fault: FaultRequest) => void;
}

export function Topology({ components, periodMs, busy, onInject }: Props) {
  const shown = useHeldStatus(components);
  const { nodes, width, height } = useMemo(() => layout(components), [components]);
  const position = new Map(nodes.map((n) => [n.component.name, n]));

  return (
    <div className="topology" style={{ width, height }}>
      <svg className="edges" width={width} height={height} aria-hidden="true">
        <defs>
          <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">
            <path d="M0 0 L10 5 L0 10 z" className="edge-head" />
          </marker>
        </defs>
        {nodes.flatMap((n) =>
          n.component.depends_on.map((dep) => {
            const to = position.get(dep);
            if (to === undefined) {
              return null;
            }
            const x1 = n.x + NODE_W;
            const y1 = n.y + NODE_H / 2;
            const x2 = to.x - 4;
            const y2 = to.y + NODE_H / 2;
            const mid = (x1 + x2) / 2;
            const hot = shown[dep] !== 'healthy' || shown[n.component.name] !== 'healthy';
            return (
              <path
                key={`${n.component.name}-${dep}`}
                d={`M${x1} ${y1} C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}`}
                className={`edge${hot ? ' hot' : ''}`}
                markerEnd="url(#arrow)"
              />
            );
          }),
        )}
      </svg>
      {nodes.map(({ component: c, x, y }) => {
        const status = shown[c.name] ?? c.status;
        return (
          <div key={c.name} className={`node ${status}`} style={{ left: x, top: y, width: NODE_W, height: NODE_H }}>
            <div className="node-head">
              <span className="dot" />
              <span className="node-name">{c.name}</span>
              <span className="node-status">{STATUS_TEXT[status]}</span>
            </div>
            <div className="node-meta">
              {c.probe.type === 'path' ? <>resource manager &middot; <code>{c.probe.path}</code></> : <>process{c.control_loop ? `, control loop${periodMs === null ? '' : ` (${periodMs} ms period)`}` : ''}</>}
            </div>
            <div className="node-meta">
              pid <code>{c.pid || '—'}</code> &middot; budget <b>{c.budget_ms} ms</b>
            </div>
            <div className="node-last">
              {c.last_recovery_ms === null ? (
                <span className="muted">{c.faults === 0 ? 'no fault injected yet' : 'last fault: no outage measured'}</span>
              ) : (
                <>
                  last recovery <b className="mono">{c.last_recovery_ms.toFixed(1)} ms</b>
                  {c.last_verdict !== null && <span className={`pill ${c.last_verdict === 'PASS' ? 'pass' : 'fail'}`}>{c.last_verdict}</span>}
                </>
              )}
            </div>
            <div className="node-actions">
              <button className="btn danger" disabled={busy} onClick={() => onInject({ kind: 'kill', target: c.name })}>
                Kill
              </button>
              <button className="btn" disabled={busy} onClick={() => onInject({ kind: 'hang', target: c.name, duration_ms: 200 })}>
                Hang 200 ms
              </button>
              {c.probe.type === 'path' && (
                <button
                  className="btn"
                  disabled={busy}
                  title="Test hook of the demo sensor driver: delay the next replies"
                  onClick={() => onInject({ kind: 'slow-reply', target: c.name, delay_ms: 150, count: 4 })}
                >
                  Slow replies
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
