// Event log, report table and campaign heat map.
import type { CampaignResult, LiveLogEntry, StepResult } from '@faultline/core';

const seconds = (ms: number): string => (ms / 1000).toFixed(3);

function describe(step: StepResult): string {
  const f = step.fault;
  switch (f.kind) {
    case 'hang':
      return `${f.target} for ${f.duration_ms} ms`;
    case 'cpu-starve':
      return `priority ${f.priority} for ${f.duration_ms} ms`;
    case 'slow-reply':
      return `${f.target}, ${f.count} replies +${f.delay_ms} ms`;
    default:
      return f.target;
  }
}

export function EventLog({ entries }: { entries: LiveLogEntry[] }) {
  if (entries.length === 0) {
    return <div className="empty">No events yet.</div>;
  }
  return (
    <ol className="log">
      {[...entries].reverse().map((e, i) => (
        <li key={`${e.t_ms}-${i}`} className={e.level}>
          <time title="Target CLOCK_MONOTONIC, seconds">{seconds(e.t_ms)}</time>
          <span className="log-target">{e.target}</span>
          <span className="log-text">{e.text}</span>
        </li>
      ))}
    </ol>
  );
}

export function Results({ results }: { results: StepResult[] }) {
  const passed = results.filter((r) => r.verdict === 'PASS').length;
  const recoveries = results.map((r) => r.recovery_ms).filter((v): v is number => v !== null);
  const slowest = recoveries.length === 0 ? null : Math.max(...recoveries);
  return (
    <div className="report">
      <div className="cards">
        <div className="card stat"><span>Faults injected</span><b>{results.length}</b><i>in this session</i></div>
        <div className="card stat"><span>Budgets met</span><b>{passed}</b><i>of {results.length}</i></div>
        <div className="card stat"><span>Budgets violated</span><b className={results.length - passed > 0 ? 'bad' : ''}>{results.length - passed}</b><i>recovery or deadline limit exceeded</i></div>
        <div className="card stat"><span>Slowest recovery</span><b>{slowest === null ? '—' : slowest.toFixed(1)}<small> ms</small></b><i>measured on the target clock</i></div>
      </div>
      <div className="card">
        <div className="card-head">
          <h2>Faults and verdicts</h2>
          <div className="links">
            <a className="btn" href="/api/report.html" target="_blank" rel="noreferrer">Open HTML report</a>
            <a className="btn" href="/api/report.json">JSON</a>
            <a className="btn" href="/api/report.junit.xml">JUnit XML</a>
          </div>
        </div>
        {results.length === 0 ? (
          <div className="empty">Inject a fault on the Live tab; its verdict appears here.</div>
        ) : (
          <table className="table">
            <thead>
              <tr><th>#</th><th>Fault</th><th>Target</th><th>Recovery</th><th>Budget</th><th>Excess deadline misses</th><th>Checks</th><th>Verdict</th></tr>
            </thead>
            <tbody>
              {results.map((r) => {
                const limit = r.checks.find((c) => c.name === 'recovered_within_ms')?.limit;
                return (
                  <tr key={r.index}>
                    <td className="mono">{r.index + 1}</td>
                    <td><b className="accent">{r.kind}</b></td>
                    <td>{describe(r)}</td>
                    <td className="mono">{r.recovered === null ? '—' : r.recovery_ms === null ? 'not recovered' : `${r.recovery_ms.toFixed(1)} ms`}</td>
                    <td className="mono">{limit === undefined ? '—' : `${limit} ms`}</td>
                    <td className="mono">{r.deadline === null ? '—' : `${r.deadline.excess} (of ${r.deadline.missed})`}</td>
                    <td>
                      {r.checks.map((c) => (
                        <div key={c.name} className="check" title={c.detail}>
                          <span className={`pill ${c.pass ? 'pass' : 'fail'}`}>{c.pass ? 'PASS' : 'FAIL'}</span> <code>{c.name}</code>
                        </div>
                      ))}
                    </td>
                    <td><span className={`pill big ${r.verdict === 'PASS' ? 'pass' : 'fail'}`}>{r.verdict}</span></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

interface CampaignProps {
  campaign: CampaignResult | null;
  busy: string | null;
  /** Starts a campaign with hangs of the given length. */
  onRun: (hangMs: number) => void;
}

const DEFAULT_HANG_MS = 200;

/** Hang durations of the campaign that is shown, taken from its own rows. */
function hangDurations(campaign: CampaignResult): number[] {
  return [...new Set(campaign.rows.flatMap((r) => (r.fault.kind === 'hang' && r.fault.duration_ms !== undefined ? [r.fault.duration_ms] : [])))];
}

export function Campaign({ campaign, busy, onRun }: CampaignProps) {
  const running = busy !== null && busy.startsWith('campaign');
  const shownHangs = campaign === null ? [] : hangDurations(campaign);
  // "Run again" repeats what is on screen; a first run uses the default.
  const nextHangMs = shownHangs[0] ?? DEFAULT_HANG_MS;
  const killed = campaign?.rows.some((r) => r.fault.kind === 'kill') ?? false;
  return (
    <div className="report">
      <div className="card">
        <div className="card-head">
          <div>
            <h2>Blast radius</h2>
            <p className="muted">
              {campaign === null || running ? (
                <>
                  Kills and then hangs ({nextHangMs} ms) every component in turn, and records who recovered, how fast,
                  and which other components were disturbed.
                </>
              ) : (
                <>
                  Every component was {killed ? 'killed' : ''}
                  {killed && shownHangs.length > 0 ? ' and then ' : ''}
                  {shownHangs.length > 0 ? `hung for ${shownHangs.join(' / ')} ms` : ''} in turn. The matrix records who
                  recovered, how fast, and which other components were disturbed; a row fails when a cell exceeds a
                  limit, and that cell says which one.
                </>
              )}
            </p>
          </div>
          <div className="links">
            {campaign !== null && !running && (
              <>
                <a className="btn" href="/api/campaign.html" target="_blank" rel="noreferrer">Open HTML report</a>
                <a className="btn" href="/api/campaign.json">JSON</a>
              </>
            )}
            <button
              className="btn primary"
              disabled={busy !== null}
              title={`Kill, then hang for ${nextHangMs} ms, every component in turn`}
              onClick={() => onRun(nextHangMs)}
            >
              {running ? busy : campaign === null ? 'Run campaign' : `Run again (${nextHangMs} ms hangs)`}
            </button>
          </div>
        </div>
      </div>

      {campaign === null ? (
        <div className="card empty">{running ? 'The first fault is being injected…' : 'No campaign has been run yet.'}</div>
      ) : (
        <>
          <div className="cards">
            <div className="card stat"><span>Resilience score</span><b>{campaign.summary.resilience_score}<small> %</small></b><i>faults inside every budget</i></div>
            <div className="card stat"><span>Recovered</span><b>{campaign.summary.recovered}</b><i>of {campaign.summary.faults} faults</i></div>
            <div className="card stat">
              <span>Slowest recovery</span>
              <b>{campaign.summary.slowest === null ? '—' : campaign.summary.slowest.recovery_ms.toFixed(1)}<small> ms</small></b>
              <i>{campaign.summary.slowest?.label ?? 'nothing measured yet'}</i>
            </div>
            <div className="card stat">
              <span>Faults that spread</span>
              <b className={campaign.summary.spreading.length > 0 ? 'bad' : ''}>{campaign.summary.spreading.length}</b>
              <i>{campaign.summary.spreading.length === 0 ? 'none beyond its limits' : campaign.summary.spreading.join(', ')}</i>
            </div>
          </div>
          <div className="card">
            <div className="card-head"><h2>Faulted component &times; affected component</h2></div>
            <table className="matrix">
              <thead>
                <tr>
                  <th>Fault</th>
                  {campaign.components.map((c) => <th key={c}>{c}</th>)}
                  <th>Verdict</th>
                </tr>
              </thead>
              <tbody>
                {campaign.rows.map((row) => (
                  <tr key={row.step}>
                    <th className="rowhead">{row.label}</th>
                    {row.cells.map((cell) => (
                      <td key={cell.component}>
                        <div className={`heat i-${cell.impact}${cell.self ? ' self' : ''}`} title={cell.detail}>{cell.label}</div>
                      </td>
                    ))}
                    <td><span className={`pill ${row.verdict === 'PASS' ? 'pass' : 'fail'}`}>{row.verdict}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="legend">
              <span><i className="heat i-none">ok</i> no effect / within budget</span>
              <span><i className="heat i-minor">&nbsp;</i> disturbed within limits</span>
              <span><i className="heat i-major">&nbsp;</i> limit exceeded</span>
              <span><i className="heat i-down">&nbsp;</i> unhealthy</span>
              <span><i className="heat i-none self">ms</i> outlined: the faulted component itself, with its recovery time against its budget</span>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
