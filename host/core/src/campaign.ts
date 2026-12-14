// Campaign mode ("blast radius"): fault every component in turn and build a
// matrix of who recovered, how fast, and which other components were disturbed.
import type { FaultRequest, SystemMap } from './config.ts';
import type { Agent } from './protocol.ts';
import {
  TOOL_VERSION,
  checkLoopPeriod,
  defaultExpectation,
  defaultSleep,
  faultLabel,
  hasControlLoop,
  hello,
  statsMeter,
  summarize,
  watchSystem,
  runFault,
  type DeadlineMeter,
  type RunResult,
  type StepResult,
} from './runner.ts';

/** How badly one component was affected by one fault. */
export type Impact = 'none' | 'minor' | 'major' | 'down';

export interface CampaignCell {
  component: string;
  /** The cell describes the faulted component itself. */
  self: boolean;
  impact: Impact;
  /** Short text for the heat map cell. */
  label: string;
  /** Sentence for the tooltip / report. */
  detail: string;
}

export interface CampaignRow {
  step: number;
  label: string;
  fault: FaultRequest;
  verdict: 'PASS' | 'FAIL';
  cells: CampaignCell[];
}

export interface CampaignSummary {
  faults: number;
  recovered: number;
  within_budget: number;
  slowest: { label: string; recovery_ms: number } | null;
  /** Faults that disturbed at least one other component beyond its limits. */
  spreading: string[];
  /** 0..100: share of faults that stayed inside every budget. */
  resilience_score: number;
}

export interface CampaignResult {
  /** All faults of the campaign in the shape of a scenario run. */
  run: RunResult;
  components: string[];
  rows: CampaignRow[];
  summary: CampaignSummary;
}

export interface CampaignOptions {
  /** Duration of the hang injected into every component (0: kill only). */
  hang_ms?: number;
  baseline_ms?: number;
  settle_ms?: number;
  /** Pause between two faults so that the system is quiet again. */
  pause_ms?: number;
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Called after every fault (live progress). */
  onStep?: (step: StepResult, done: number, total: number) => void;
  /** Overrides the STATS-based deadline measurement (live session). */
  meter?: () => DeadlineMeter | null;
}

/** The default plan: kill every component, then hang every component. */
export function campaignPlan(system: SystemMap, hangMs = 200): FaultRequest[] {
  const kills = system.components.map((c): FaultRequest => ({ kind: 'kill', target: c.name }));
  const hangs = hangMs > 0 ? system.components.map((c): FaultRequest => ({ kind: 'hang', target: c.name, duration_ms: hangMs })) : [];
  return [...kills, ...hangs];
}

const IMPACT_ORDER: Impact[] = ['none', 'minor', 'major', 'down'];
const worse = (a: Impact, b: Impact): Impact => (IMPACT_ORDER.indexOf(b) > IMPACT_ORDER.indexOf(a) ? b : a);

/**
 * One row of the matrix. Every failed check of the step is explained by a
 * cell: the recovery check by the faulted component's own cell, the deadline
 * check by the control loop's cell, whether the loop is a bystander or the
 * faulted component itself.
 */
function cellsFor(system: SystemMap, step: StepResult): CampaignCell[] {
  const loop = system.components.find((c) => c.deadline !== undefined);
  const recovery = step.checks.find((k) => k.name === 'recovered_within_ms');
  const deadline = step.checks.find((k) => k.name === 'missed_deadlines_max');

  /** What the fault cost the control loop, for the loop's cell only. */
  const missed = (name: string): { impact: Impact; label: string; detail: string } | null => {
    if (name !== loop?.name || deadline === undefined || deadline.actual === null || deadline.actual === 0) {
      return null;
    }
    return {
      impact: deadline.pass ? 'minor' : 'major',
      label: deadline.pass ? `${deadline.actual} missed` : `${deadline.actual} missed (limit ${deadline.limit})`,
      detail: `${deadline.actual} deadline misses attributed to the fault (limit ${deadline.limit})`,
    };
  };

  return system.components.map((c): CampaignCell => {
    const lost = missed(c.name);

    if (c.name === step.target) {
      if (step.recovery_ms === null) {
        return { component: c.name, self: true, impact: 'down', label: 'not recovered', detail: recovery?.detail ?? 'did not recover' };
      }
      const late = recovery?.pass === false;
      const time = late ? `${step.recovery_ms.toFixed(1)} ms (budget ${recovery.limit} ms)` : `${step.recovery_ms.toFixed(1)} ms`;
      return {
        component: c.name,
        self: true,
        impact: worse(late ? 'major' : 'none', lost?.impact ?? 'none'),
        label: lost === null ? time : `${time}, ${lost.label}`,
        detail: [recovery?.detail, lost?.detail].filter((d) => d !== undefined && d !== '').join('; '),
      };
    }

    const notes: string[] = [];
    let impact: Impact = 'none';
    if (step.disturbed.includes(c.name)) {
      impact = worse(impact, 'down');
      notes.push('became unhealthy');
    }
    if (step.blocked.includes(c.name)) {
      impact = worse(impact, 'minor');
      notes.push(`blocked on ${step.target}`);
    }
    if (lost !== null) {
      impact = worse(impact, lost.impact);
      notes.push(lost.detail);
    }
    return {
      component: c.name,
      self: false,
      impact,
      label: lost?.label ?? (impact === 'none' ? 'ok' : impact === 'down' ? 'unhealthy' : 'blocked'),
      detail: notes.length === 0 ? 'not affected' : notes.join('; '),
    };
  });
}

/** What a campaign did, from its own rows: "killed and then hung for 500 ms". */
export function campaignActions(campaign: Pick<CampaignResult, 'rows'>): string {
  const hangs = [...new Set(campaign.rows.filter((r) => r.fault.kind === 'hang').map((r) => r.fault.duration_ms))];
  const killed = campaign.rows.some((r) => r.fault.kind === 'kill');
  const hung = hangs.length === 0 ? '' : `hung for ${hangs.join(' / ')} ms`;
  return [killed ? 'killed' : '', hung].filter((part) => part !== '').join(' and then ');
}

export function buildCampaign(system: SystemMap, run: RunResult): CampaignResult {
  const rows = run.steps.map((step): CampaignRow => ({
    step: step.index,
    label: faultLabel(step.fault),
    fault: step.fault,
    verdict: step.verdict,
    cells: cellsFor(system, step),
  }));

  const withRecovery = run.steps.filter((s) => s.recovered !== null);
  const slowest = withRecovery.reduce<StepResult | null>(
    (worst, s) => (s.recovery_ms !== null && (worst === null || s.recovery_ms > (worst.recovery_ms ?? 0)) ? s : worst),
    null,
  );
  return {
    run,
    components: system.components.map((c) => c.name),
    rows,
    summary: {
      faults: run.steps.length,
      recovered: withRecovery.filter((s) => s.recovered === true).length,
      within_budget: run.summary.passed,
      slowest: slowest === null || slowest.recovery_ms === null ? null : { label: faultLabel(slowest.fault), recovery_ms: slowest.recovery_ms },
      spreading: rows
        .filter((r) => r.cells.some((cell) => !cell.self && (cell.impact === 'major' || cell.impact === 'down')))
        .map((r) => r.label),
      resilience_score: run.steps.length === 0 ? 0 : Math.round((run.summary.passed / run.steps.length) * 100),
    },
  };
}

export async function runCampaign(agent: Agent, system: SystemMap, options: CampaignOptions = {}): Promise<CampaignResult> {
  const log = options.log ?? (() => undefined);
  const sleep = options.sleep ?? defaultSleep;
  const startedAt = new Date();
  const begin = performance.now();

  const target = await hello(agent);
  await watchSystem(agent, system);
  await checkLoopPeriod(agent, system);

  const plan = campaignPlan(system, options.hang_ms ?? 200);
  const steps: StepResult[] = [];
  for (const [index, fault] of plan.entries()) {
    log(`fault ${index + 1}/${plan.length}: ${faultLabel(fault)}`);
    const meter =
      options.meter !== undefined
        ? options.meter()
        : hasControlLoop(system)
          ? statsMeter(agent, options.baseline_ms ?? 1000, sleep)
          : null;
    const step = await runFault(agent, system, fault, defaultExpectation(system, fault), index, options.settle_ms ?? 500, meter, sleep);
    steps.push(step);
    for (const check of step.checks) {
      log(`  ${check.pass ? 'PASS' : 'FAIL'}  ${check.name}: ${check.detail}`);
    }
    options.onStep?.(step, index + 1, plan.length);
    await sleep(options.pause_ms ?? 500);
  }

  const run: RunResult = {
    tool: 'faultline',
    version: TOOL_VERSION,
    started_at: startedAt.toISOString(),
    duration_ms: Math.round(performance.now() - begin),
    scenario: `campaign-${system.name}`,
    system: system.name,
    agent: { version: target.version, protocol: target.protocol },
    target: { os: target.os, release: target.qnx, machine: target.machine, hostname: target.host },
    steps,
    ...summarize(steps),
  };
  return buildCampaign(system, run);
}
