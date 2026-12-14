// Report writers: JSON (machine-readable, complete), JUnit XML (CI systems)
// and a self-contained HTML page (humans).
import { campaignActions, type CampaignResult } from './campaign.ts';
import { faultLabel, type RunResult, type StepResult } from './runner.ts';

export function toJson(run: RunResult): string {
  return `${JSON.stringify(run, null, 2)}\n`;
}

function xml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** One test case per check, grouped in one suite per run. */
export function toJUnit(run: RunResult): string {
  const cases = run.steps.flatMap((step) =>
    step.checks.map((check) => {
      const classname = `${run.scenario}.step${step.index + 1}_${step.kind}_${step.target}`;
      const time = ((step.outage_ms ?? 0) / 1000).toFixed(6);
      const open = `    <testcase classname="${xml(classname)}" name="${xml(check.name)}" time="${time}"`;
      if (check.pass) {
        return `${open}>\n      <system-out>${xml(check.detail)}</system-out>\n    </testcase>`;
      }
      const actual = check.actual === null ? 'no measurement' : `${check.actual} ${check.unit}`;
      return (
        `${open}>\n` +
        `      <failure message="${xml(`${check.name}: ${actual}, limit ${check.limit} ${check.unit}`)}">` +
        `${xml(check.detail)}</failure>\n    </testcase>`
      );
    }),
  );
  const tests = cases.length;
  const failures = run.steps.reduce((n, s) => n + s.checks.filter((c) => !c.pass).length, 0);
  const seconds = (run.duration_ms / 1000).toFixed(3);

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="faultline" tests="${tests}" failures="${failures}" time="${seconds}">`,
    `  <testsuite name="${xml(run.scenario)}" tests="${tests}" failures="${failures}" errors="0" skipped="0" time="${seconds}" timestamp="${xml(run.started_at)}">`,
    '    <properties>',
    `      <property name="system" value="${xml(run.system)}"/>`,
    `      <property name="target.os" value="${xml(`${run.target.os} ${run.target.release}`)}"/>`,
    `      <property name="target.machine" value="${xml(run.target.machine)}"/>`,
    `      <property name="agent.version" value="${xml(run.agent.version)}"/>`,
    '    </properties>',
    ...cases,
    '  </testsuite>',
    '</testsuites>',
    '',
  ].join('\n');
}

const fmt = (value: number | null, digits = 1): string => (value === null ? 'n/a' : value.toFixed(digits));

const IMPACT_CLASS = { none: 'i-none', minor: 'i-minor', major: 'i-major', down: 'i-down' } as const;

/** Horizontal recovery bar: fault -> process gone -> healthy, against the budget. */
function recoveryBar(step: StepResult): string {
  if (step.recovered === null) {
    return '';
  }
  const limit = step.checks.find((c) => c.name === 'recovered_within_ms')?.limit ?? step.budget_ms ?? 0;
  const recovery = step.recovery_ms;
  const scale = Math.max(limit, recovery ?? limit) * 1.2;
  const width = 640;
  const x = (valueMs: number): number => Math.round((valueMs / scale) * width * 10) / 10;
  const death = step.death_ms !== null && recovery !== null ? Math.min(step.death_ms, recovery) : null;

  const parts: string[] = [`<rect x="0" y="14" width="${width}" height="20" rx="4" class="bar-bg"/>`];
  if (recovery !== null) {
    if (death !== null) {
      parts.push(`<rect x="0" y="14" width="${x(death)}" height="20" rx="4" class="bar-down"/>`);
      parts.push(`<rect x="${x(death)}" y="14" width="${Math.max(x(recovery) - x(death), 1)}" height="20" class="bar-restore"/>`);
    } else {
      parts.push(`<rect x="0" y="14" width="${x(recovery)}" height="20" rx="4" class="bar-restore"/>`);
    }
    parts.push(`<line x1="${x(recovery)}" y1="8" x2="${x(recovery)}" y2="40" class="mark-ok"/>`);
    parts.push(`<text x="${Math.min(x(recovery) + 6, width - 90)}" y="56" class="t-ok">healthy ${fmt(recovery)} ms</text>`);
  } else {
    parts.push(`<rect x="0" y="14" width="${width}" height="20" rx="4" class="bar-down"/>`);
    parts.push(`<text x="8" y="56" class="t-fail">not recovered</text>`);
  }
  parts.push(`<line x1="${x(limit)}" y1="4" x2="${x(limit)}" y2="44" class="mark-budget"/>`);
  parts.push(`<text x="${Math.min(x(limit) + 6, width - 110)}" y="10" class="t-budget">budget ${limit} ms</text>`);
  return `<svg viewBox="0 0 ${width} 62" class="bar" role="img" aria-label="Recovery time against budget">${parts.join('')}</svg>`;
}

function stepHtml(step: StepResult): string {
  const checks = step.checks
    .map(
      (c) => `<tr>
        <td><span class="pill ${c.pass ? 'pass' : 'fail'}">${c.pass ? 'PASS' : 'FAIL'}</span></td>
        <td class="mono">${xml(c.name)}</td>
        <td class="num">${c.actual === null ? 'n/a' : `${c.actual} ${xml(c.unit)}`}</td>
        <td class="num">&le; ${c.limit} ${xml(c.unit)}</td>
        <td class="muted">${xml(c.detail)}</td>
      </tr>`,
    )
    .join('');

  const events = step.events
    .map((e) => {
      const what =
        e.type === 'fault'
          ? `fault injected (pid ${e.pid ?? '?'})`
          : e.type === 'recovered'
            ? `recovered (pid ${e.pid ?? '?'})`
            : e.type === 'fault_end'
            ? 'fault released'
            : `${e.healthy ? 'healthy' : 'unhealthy'}${e.cause ? ` &middot; seen by ${xml(e.cause)}` : ''}`;
      const cls = e.type === 'fault' ? 'ev-fault' : e.healthy === false ? 'ev-down' : 'ev-up';
      return `<tr class="${cls}"><td class="num">${e.t_ms >= 0 ? '+' : ''}${e.t_ms.toFixed(3)} ms</td><td class="mono">${xml(e.target)}</td><td>${what}</td></tr>`;
    })
    .join('');

  const d = step.deadline;
  const deadline =
    d === null
      ? ''
      : `<div class="facts">
          <div><span>Deadline misses in window</span><b>${d.missed}</b><i>${fmt(d.window_ms, 0)} ms observed</i></div>
          <div><span>Expected from baseline</span><b>${d.expected_from_baseline}</b><i>${d.baseline_missed} in ${fmt(d.baseline_window_ms, 0)} ms before the fault</i></div>
          <div><span>Attributed to the fault</span><b>${d.excess}</b><i>${d.loop_restarted ? 'control loop was restarted' : `period ${d.period_ms} ms`}</i></div>
        </div>`;

  return `<section class="card">
    <header>
      <div><span class="step-no">Step ${step.index + 1}</span><h2><span class="kind">${xml(step.kind)}</span> ${xml(faultLabel(step.fault).slice(step.kind.length + 1))}</h2></div>
      <span class="pill big ${step.verdict === 'PASS' ? 'pass' : 'fail'}">${step.verdict}</span>
    </header>
    <div class="facts">
      <div><span>Recovery time</span><b>${fmt(step.recovery_ms)}<small> ms</small></b><i>${step.kind === 'hang' ? 'released &rarr; answering again' : step.recovered === null ? 'this fault takes no component down' : 'fault &rarr; healthy again'}</i></div>
      <div><span>${step.kind === 'kill' ? 'Process gone after' : 'Unavailable for'}</span><b>${fmt(step.kind === 'kill' ? step.death_ms : step.outage_ms)}<small> ms</small></b><i>${step.kind === 'kill' ? 'fault &rarr; death reported' : 'fault &rarr; healthy again'}</i></div>
      <div><span>Process</span><b class="mono small">${xml(step.process)}</b><i>${step.blocked.length > 0 ? `blocked on it: ${xml(step.blocked.join(', '))}` : `pid ${step.pid} &rarr; ${step.new_pid ?? 'n/a'}`}</i></div>
    </div>
    ${recoveryBar(step)}
    ${deadline}
    <table class="checks"><thead><tr><th></th><th>Check</th><th>Measured</th><th>Limit</th><th>Detail</th></tr></thead><tbody>${checks}</tbody></table>
    <details><summary>Event log (${step.events.length} events, target clock)</summary>
      <table class="events"><tbody>${events}</tbody></table>
    </details>
  </section>`;
}

const STYLE = `
:root{--bg:#0b0f17;--panel:#121826;--line:#1f2a3a;--text:#e6edf5;--muted:#8fa0b5;--accent:#38bdf8;--pass:#34d399;--fail:#f87171;--warn:#fbbf24}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:980px;margin:0 auto;padding:40px 24px 64px}
h1{font-size:28px;margin:0 0 4px;letter-spacing:-.01em}
h2{font-size:20px;margin:2px 0 0}
.brand{color:var(--accent);font-weight:600;letter-spacing:.14em;text-transform:uppercase;font-size:12px}
.top{display:flex;justify-content:space-between;align-items:flex-end;gap:24px;margin-bottom:28px;flex-wrap:wrap}
.meta{color:var(--muted);font-size:13px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:22px 24px;margin:18px 0}
.card header{display:flex;justify-content:space-between;align-items:center;margin-bottom:16px}
.step-no{color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.1em}
.kind{color:var(--accent)}
.pill{display:inline-block;padding:2px 10px;border-radius:999px;font-size:12px;font-weight:700;letter-spacing:.06em}
.pill.big{font-size:14px;padding:5px 16px}
.pill.pass{background:rgba(52,211,153,.14);color:var(--pass);border:1px solid rgba(52,211,153,.4)}
.pill.fail{background:rgba(248,113,113,.14);color:var(--fail);border:1px solid rgba(248,113,113,.4)}
.facts{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin:12px 0}
.facts>div{border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.facts span{display:block;color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.08em}
.facts b{display:block;font-size:24px;font-variant-numeric:tabular-nums;margin-top:2px}
.facts b.small{font-size:16px;padding:6px 0}
.facts small{font-size:14px;color:var(--muted);font-weight:400}
.facts i{display:block;color:var(--muted);font-size:12px;font-style:normal}
.summary{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}
.bar{width:100%;height:auto;margin:6px 0 2px}
.bar-bg{fill:#0e1420;stroke:var(--line)}.bar-down{fill:var(--fail);opacity:.85}.bar-restore{fill:var(--warn);opacity:.85}
.mark-ok{stroke:var(--pass);stroke-width:2}.mark-budget{stroke:var(--accent);stroke-width:2;stroke-dasharray:4 3}
.bar text{font:12px ui-monospace,Consolas,monospace}.t-ok{fill:var(--pass)}.t-fail{fill:var(--fail)}.t-budget{fill:var(--accent)}
table{width:100%;border-collapse:collapse;margin-top:10px;font-size:14px}
th{text-align:left;color:var(--muted);font-weight:500;font-size:12px;text-transform:uppercase;letter-spacing:.08em;padding:6px 8px;border-bottom:1px solid var(--line)}
td{padding:8px;border-bottom:1px solid var(--line);vertical-align:top}
.mono,.num{font-family:ui-monospace,Consolas,monospace;font-size:13px}.num{white-space:nowrap;font-variant-numeric:tabular-nums}
.muted{color:var(--muted)}
details{margin-top:12px}summary{cursor:pointer;color:var(--muted);font-size:13px}
.events td{border-bottom:1px solid #18202e;padding:5px 8px}.ev-fault td{color:var(--fail)}.ev-down td:last-child{color:var(--warn)}.ev-up td:last-child{color:var(--pass)}
footer{color:var(--muted);font-size:12px;margin-top:28px;border-top:1px solid var(--line);padding-top:14px}
.matrix th,.matrix td{text-align:center}.matrix .rowhead{text-align:left;text-transform:none;letter-spacing:0;font-size:14px;color:var(--text);white-space:nowrap}
.heat{font-family:ui-monospace,Consolas,monospace;font-size:13px;border-radius:6px;padding:8px 10px}
.i-none{background:rgba(52,211,153,.10);color:var(--pass)}.i-minor{background:rgba(251,191,36,.16);color:var(--warn)}.i-major{background:rgba(248,113,113,.22);color:var(--fail)}.i-down{background:rgba(248,113,113,.45);color:#fff}
.heat.self{outline:1px solid var(--accent);outline-offset:-3px}
.legend{font-size:12px;margin-top:14px}.legend .heat{padding:2px 8px;margin-right:4px}
@media(max-width:720px){.facts,.summary{grid-template-columns:1fr 1fr}}
`;

function page(title: string, verdict: string, body: string, run: RunResult): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>FaultLine report - ${xml(title)} - ${verdict}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${body}
  <footer>
    Generated by FaultLine ${xml(run.version)} (agent ${xml(run.agent.version)}, protocol ${run.agent.protocol}).
    Every time in this report is a difference of CLOCK_MONOTONIC timestamps taken on the target,
    so network and host latency are not part of any measurement. Deadline misses are reported
    relative to a baseline observed immediately before each fault.
  </footer>
</main>
</body>
</html>
`;
}

function heading(run: RunResult, brand: string): string {
  return `<div class="top">
    <div>
      <div class="brand">FaultLine &middot; ${brand}</div>
      <h1>${xml(run.scenario)}</h1>
      <div class="meta">System <b>${xml(run.system)}</b> &middot; target ${xml(run.target.os)} ${xml(run.target.release)} (${xml(run.target.machine)}) &middot; ${xml(run.started_at)}</div>
    </div>
    <span class="pill big ${run.verdict === 'PASS' ? 'pass' : 'fail'}">${run.verdict}</span>
  </div>`;
}

export function toHtml(run: RunResult): string {
  const worst = run.steps.reduce<number | null>(
    (max, s) => (s.recovery_ms === null ? max : Math.max(max ?? 0, s.recovery_ms)),
    null,
  );
  const body = `  ${heading(run, 'recovery report')}
  <div class="facts summary">
    <div><span>Faults injected</span><b>${run.summary.steps}</b><i>one per step</i></div>
    <div><span>Budgets met</span><b>${run.summary.passed}</b><i>of ${run.summary.steps}</i></div>
    <div><span>Budgets violated</span><b>${run.summary.failed}</b><i>${run.summary.failed === 0 ? 'none' : 'see below'}</i></div>
    <div><span>Slowest recovery</span><b>${fmt(worst)}<small> ms</small></b><i>measured against the budget</i></div>
  </div>
  ${run.steps.map(stepHtml).join('\n')}`;
  return page(run.scenario, run.verdict, body, run);
}

/** Campaign report: the blast-radius heat map, then every fault in detail. */
export function campaignToHtml(campaign: CampaignResult): string {
  const { run, summary } = campaign;
  const head = campaign.components.map((c) => `<th>${xml(c)}</th>`).join('');
  const rows = campaign.rows
    .map((row) => {
      const cells = row.cells
        .map((cell) => `<td class="heat ${IMPACT_CLASS[cell.impact]}${cell.self ? ' self' : ''}" title="${xml(cell.detail)}">${xml(cell.label)}</td>`)
        .join('');
      return `<tr><th class="rowhead"><span class="pill ${row.verdict === 'PASS' ? 'pass' : 'fail'}">${row.verdict}</span> ${xml(row.label)}</th>${cells}</tr>`;
    })
    .join('');
  const body = `  ${heading(run, 'blast-radius campaign')}
  <div class="facts summary">
    <div><span>Resilience score</span><b>${summary.resilience_score}<small> %</small></b><i>faults inside every budget</i></div>
    <div><span>Recovered</span><b>${summary.recovered}</b><i>of ${summary.faults} faults</i></div>
    <div><span>Slowest recovery</span><b>${fmt(summary.slowest?.recovery_ms ?? null)}<small> ms</small></b><i>${xml(summary.slowest?.label ?? 'n/a')}</i></div>
    <div><span>Faults that spread</span><b>${summary.spreading.length}</b><i>${summary.spreading.length === 0 ? 'none beyond its limits' : xml(summary.spreading.join(', '))}</i></div>
  </div>
  <section class="card">
    <header><div><span class="step-no">Blast radius</span><h2>Faulted component &times; affected component</h2></div></header>
    <p class="muted">Every component was ${xml(campaignActions(campaign))} in turn. A row fails when a cell exceeds a limit; that cell says which one.</p>
    <table class="matrix"><thead><tr><th>Fault</th>${head}</tr></thead><tbody>${rows}</tbody></table>
    <p class="muted legend"><span class="heat i-none">no effect / within budget</span> <span class="heat i-minor">disturbed within limits</span> <span class="heat i-major">limit exceeded</span> <span class="heat i-down">unhealthy</span> &middot; outlined cells are the faulted component itself, with its recovery time against its budget</p>
  </section>
  ${run.steps.map(stepHtml).join('\n')}`;
  return page(run.scenario, run.verdict, body, run);
}
