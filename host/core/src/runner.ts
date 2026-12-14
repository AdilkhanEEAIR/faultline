// Scenario runner: injects the faults of a scenario one by one and decides,
// from target-side measurements only, whether each expectation was met.
import type { ComponentSpec, FaultKind, FaultStep, Scenario, SystemMap } from './config.ts';
import {
  PROTOCOL_VERSION,
  type Agent,
  type AgentMessage,
  type HelloMsg,
  type ProbeMsg,
  type RecoveredMsg,
  type StatsMsg,
} from './protocol.ts';

export const TOOL_VERSION = '0.1.0';

/** Thrown when a run cannot produce a verdict (tool error, exit code 2). */
export class RunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunError';
  }
}

export interface Check {
  name: string;
  pass: boolean;
  /** Measured value, or null when there was nothing to measure. */
  actual: number | null;
  limit: number;
  unit: string;
  detail: string;
}

export interface DeadlineResult {
  period_ms: number;
  /** Observation before the fault: how many periods the idle system misses. */
  baseline_window_ms: number;
  baseline_missed: number;
  /** Observation from just before the fault until the end of the settle time. */
  window_ms: number;
  missed: number;
  /** Misses the baseline rate alone would explain over `window_ms`. */
  expected_from_baseline: number;
  /** Misses attributed to the fault: max(0, missed - expected_from_baseline). */
  excess: number;
  /** The control loop process itself was restarted during the window. */
  loop_restarted: boolean;
}

export interface TimelineEvent {
  /** Milliseconds relative to the fault (target clock). */
  t_ms: number;
  type: 'fault' | 'probe' | 'recovered';
  target: string;
  healthy?: boolean;
  cause?: string;
  pid?: number;
}

export interface StepResult {
  index: number;
  kind: FaultKind;
  target: string;
  process: string;
  pid: number;
  budget_ms: number;
  recovered: boolean;
  /** Fault injected -> component healthy again. */
  recovery_ms: number | null;
  /** Fault injected -> process manager reported the old process dead. */
  death_ms: number | null;
  new_pid: number | null;
  deadline: DeadlineResult | null;
  checks: Check[];
  verdict: 'PASS' | 'FAIL';
  events: TimelineEvent[];
}

export interface RunResult {
  tool: 'faultline';
  version: string;
  /** Host wall-clock time the run started (ISO 8601). */
  started_at: string;
  duration_ms: number;
  scenario: string;
  system: string;
  agent: { version: string; protocol: number };
  target: { os: string; release: string; machine: string; hostname: string };
  steps: StepResult[];
  verdict: 'PASS' | 'FAIL';
  summary: { steps: number; passed: number; failed: number };
}

export interface RunOptions {
  /** Progress lines for the console. */
  log?: (line: string) => void;
  /** Replaceable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const ms = (ns: number): number => Math.round(ns / 1e3) / 1e3;

function watchCommand(c: ComponentSpec): string {
  return c.probe.type === 'path'
    ? `WATCH ${c.name} ${c.process} path ${c.probe.path}`
    : `WATCH ${c.name} ${c.process} process`;
}

/** Introduces the agent to the system map; fails unless everything is healthy. */
export async function watchSystem(agent: Agent, system: SystemMap): Promise<void> {
  await agent.request('UNWATCH', 'ok');
  for (const component of system.components) {
    let initial: ProbeMsg | undefined;
    const unsubscribe = agent.onMessage((msg) => {
      if (msg.type === 'probe' && msg.target === component.name && initial === undefined) {
        initial = msg;
      }
    });
    try {
      await agent.request(watchCommand(component), 'ok');
    } finally {
      unsubscribe();
    }
    if (initial === undefined || !initial.healthy) {
      throw new RunError(
        `component "${component.name}" is not healthy before the run; start the system first`,
      );
    }
  }
}

export async function hello(agent: Agent): Promise<HelloMsg> {
  const msg = await agent.request('HELLO', 'hello');
  if (msg.protocol !== PROTOCOL_VERSION) {
    throw new RunError(
      `agent speaks protocol ${msg.protocol}, this tool speaks ${PROTOCOL_VERSION}; redeploy the agent`,
    );
  }
  return msg;
}

/** Deadline misses between two STATS samples, robust to a restart of the loop. */
export function missedBetween(before: StatsMsg, after: StatsMsg, faultT: number): { missed: number; restarted: boolean } {
  if (after.generation === before.generation) {
    return { missed: Math.max(0, after.missed - before.missed), restarted: false };
  }
  // The loop process was replaced and its counters started from zero. Every
  // period between the fault and the first period of the new process was
  // missed, plus whatever the new process has missed since.
  const periodNs = after.period_us * 1000;
  const down = Math.max(0, Math.floor((after.start_t - faultT) / periodNs));
  return { missed: down + after.missed, restarted: true };
}

function isRecovered(id: number) {
  return (msg: AgentMessage): msg is RecoveredMsg => msg.type === 'recovered' && msg.id === id;
}

async function runStep(
  agent: Agent,
  system: SystemMap,
  scenario: Scenario,
  step: FaultStep,
  index: number,
  opts: Required<RunOptions>,
): Promise<StepResult> {
  const component = system.components.find((c) => c.name === step.target);
  if (component === undefined) {
    throw new RunError(`step ${index + 1}: unknown component "${step.target}"`);
  }
  const loop = system.components.find((c) => c.deadline !== undefined);
  const checkDeadlines = loop !== undefined && step.expect.missed_deadlines_max !== undefined;

  // Baseline: what the system misses with no fault injected.
  let baseline: { first: StatsMsg; last: StatsMsg } | null = null;
  if (checkDeadlines) {
    const first = await agent.request('STATS', 'stats');
    await opts.sleep(scenario.baseline_ms);
    baseline = { first, last: await agent.request('STATS', 'stats') };
  }

  const events: TimelineEvent[] = [];
  let faultT = 0;
  const buffered: AgentMessage[] = [];
  const unsubscribe = agent.onMessage((msg) => {
    if (msg.type === 'probe' || msg.type === 'recovered') {
      buffered.push(msg);
    }
  });

  try {
    opts.log(`  inject ${step.fault} -> ${step.target}`);
    // Generous upper bound: the verdict needs the real recovery time even when
    // it is far over budget.
    const waitMs = Math.max(step.expect.recovered_within_ms * 20, 3000);
    const fault = await agent.request(`FAULT ${step.fault} ${step.target}`, 'fault');
    faultT = fault.t;
    events.push({ t_ms: 0, type: 'fault', target: step.target, pid: fault.pid });

    let recovered: RecoveredMsg | null = buffered.find(isRecovered(fault.id)) ?? null;
    if (recovered === null) {
      try {
        recovered = await agent.waitFor(isRecovered(fault.id), waitMs);
      } catch (err) {
        if (!(err instanceof Error) || !err.message.startsWith('timed out')) {
          throw err;
        }
      }
    }

    await opts.sleep(scenario.settle_ms);

    let deadline: DeadlineResult | null = null;
    if (baseline !== null && loop?.deadline !== undefined) {
      const after = await agent.request('STATS', 'stats');
      const baseWindowNs = baseline.last.t - baseline.first.t;
      const base = missedBetween(baseline.first, baseline.last, baseline.first.t);
      const windowNs = after.t - baseline.last.t;
      const during = missedBetween(baseline.last, after, faultT);
      const expected = baseWindowNs > 0 ? (base.missed * windowNs) / baseWindowNs : 0;
      deadline = {
        period_ms: after.period_us / 1000,
        baseline_window_ms: ms(baseWindowNs),
        baseline_missed: base.missed,
        window_ms: ms(windowNs),
        missed: during.missed,
        expected_from_baseline: Math.round(expected * 10) / 10,
        excess: Math.max(0, Math.round(during.missed - expected)),
        loop_restarted: during.restarted,
      };
    }

    for (const msg of buffered) {
      if (msg.type === 'probe') {
        events.push({
          t_ms: ms(msg.t - faultT),
          type: 'probe',
          target: msg.target,
          healthy: msg.healthy,
          cause: msg.cause,
          pid: msg.pid,
        });
      } else if (msg.type === 'recovered') {
        events.push({ t_ms: ms(msg.t - faultT), type: 'recovered', target: msg.target, pid: msg.pid });
      }
    }
    events.sort((a, b) => a.t_ms - b.t_ms);

    const recoveryMs = recovered === null ? null : ms(recovered.recovery_ns);
    const checks: Check[] = [
      {
        name: 'recovered_within_ms',
        pass: recoveryMs !== null && recoveryMs <= step.expect.recovered_within_ms,
        actual: recoveryMs,
        limit: step.expect.recovered_within_ms,
        unit: 'ms',
        detail:
          recoveryMs === null
            ? `${step.target} did not recover within ${waitMs} ms`
            : `${step.target} healthy again ${recoveryMs} ms after the fault (budget ${step.expect.recovered_within_ms} ms)`,
      },
    ];
    if (deadline !== null && step.expect.missed_deadlines_max !== undefined) {
      checks.push({
        name: 'missed_deadlines_max',
        pass: deadline.excess <= step.expect.missed_deadlines_max,
        actual: deadline.excess,
        limit: step.expect.missed_deadlines_max,
        unit: 'periods',
        detail:
          `${deadline.missed} missed in ${deadline.window_ms} ms, ` +
          `${deadline.expected_from_baseline} expected from the baseline ` +
          `(${deadline.baseline_missed} in ${deadline.baseline_window_ms} ms): ` +
          `${deadline.excess} attributed to the fault (max ${step.expect.missed_deadlines_max})`,
      });
    }

    return {
      index,
      kind: step.fault,
      target: step.target,
      process: fault.process,
      pid: fault.pid,
      budget_ms: component.budget_ms,
      recovered: recovered !== null,
      recovery_ms: recoveryMs,
      death_ms: recovered?.death_t === undefined ? null : ms(recovered.death_t - recovered.fault_t),
      new_pid: recovered?.pid ?? null,
      deadline,
      checks,
      verdict: checks.every((c) => c.pass) ? 'PASS' : 'FAIL',
      events,
    };
  } finally {
    unsubscribe();
  }
}

export async function runScenario(
  agent: Agent,
  system: SystemMap,
  scenario: Scenario,
  options: RunOptions = {},
): Promise<RunResult> {
  const opts: Required<RunOptions> = {
    log: options.log ?? (() => undefined),
    sleep: options.sleep ?? defaultSleep,
  };
  const startedAt = new Date();
  const begin = performance.now();

  const target = await hello(agent);
  await watchSystem(agent, system);

  const steps: StepResult[] = [];
  try {
    for (const [index, step] of scenario.steps.entries()) {
      opts.log(`step ${index + 1}/${scenario.steps.length}: ${step.fault} ${step.target}`);
      const result = await runStep(agent, system, scenario, step, index, opts);
      steps.push(result);
      for (const check of result.checks) {
        opts.log(`  ${check.pass ? 'PASS' : 'FAIL'}  ${check.name}: ${check.detail}`);
      }
    }
  } finally {
    // Best effort: the connection may already be gone.
    await agent.request('UNWATCH', 'ok').catch(() => undefined);
  }

  const passed = steps.filter((s) => s.verdict === 'PASS').length;
  return {
    tool: 'faultline',
    version: TOOL_VERSION,
    started_at: startedAt.toISOString(),
    duration_ms: Math.round(performance.now() - begin),
    scenario: scenario.name,
    system: system.name,
    agent: { version: target.version, protocol: target.protocol },
    target: { os: target.os, release: target.qnx, machine: target.machine, hostname: target.host },
    steps,
    verdict: passed === steps.length ? 'PASS' : 'FAIL',
    summary: { steps: steps.length, passed, failed: steps.length - passed },
  };
}
