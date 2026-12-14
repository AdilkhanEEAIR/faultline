// Fault execution and scenario runner: injects faults one by one and decides,
// from target-side measurements only, whether each expectation was met.
import type { ComponentSpec, Expectation, FaultKind, FaultRequest, Scenario, SystemMap } from './config.ts';
import {
  PROTOCOL_VERSION,
  type Agent,
  type AgentMessage,
  type FaultEndMsg,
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
  type: 'fault' | 'fault_end' | 'probe' | 'recovered';
  target: string;
  healthy?: boolean;
  cause?: string;
  pid?: number;
}

export interface StepResult {
  index: number;
  fault: FaultRequest;
  kind: FaultKind;
  target: string;
  process: string;
  pid: number;
  /** Recovery budget of the target component; null for system-wide faults. */
  budget_ms: number | null;
  /** null for faults that do not take a component down (cpu-starve, slow-reply). */
  recovered: boolean | null;
  /** What the budget is compared with. kill: fault -> healthy. hang: release -> healthy. */
  recovery_ms: number | null;
  /** Fault injected -> component healthy again, whatever the fault. */
  outage_ms: number | null;
  /** Fault injected -> process manager reported the old process dead (kill). */
  death_ms: number | null;
  new_pid: number | null;
  /** Components seen SEND/REPLY-blocked on the target while it hung. */
  blocked: string[];
  /** Other components that reported unhealthy during the fault. */
  disturbed: string[];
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

/**
 * Source of deadline measurements around one fault. The scenario runner takes
 * explicit STATS samples; the live session answers from its sample history.
 */
export interface DeadlineMeter {
  /** Called before the fault; may take time to observe a baseline. */
  begin(): Promise<void>;
  /** Called after the settle time; `faultT` is the target time of the fault. */
  end(faultT: number): Promise<DeadlineResult | null>;
}

export const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
export const nsToMs = (ns: number): number => Math.round(ns / 1e3) / 1e3;

export function faultLabel(f: FaultRequest): string {
  switch (f.kind) {
    case 'hang':
      return `hang ${f.target} ${f.duration_ms} ms`;
    case 'cpu-starve':
      return `cpu-starve prio ${f.priority} ${f.duration_ms} ms`;
    case 'slow-reply':
      return `slow-reply ${f.target} ${f.count} x ${f.delay_ms} ms`;
    default:
      return `kill ${f.target}`;
  }
}

/** The wire command for a fault. */
export function faultCommand(f: FaultRequest): string {
  switch (f.kind) {
    case 'hang':
      return `FAULT hang ${f.target} ${f.duration_ms}`;
    case 'cpu-starve':
      return `FAULT cpu-starve ${f.priority} ${f.duration_ms}`;
    case 'slow-reply':
      return `FAULT slow-reply ${f.target} ${f.delay_ms} ${f.count}`;
    default:
      return `FAULT kill ${f.target}`;
  }
}

function watchCommand(c: ComponentSpec): string {
  return c.probe.type === 'path'
    ? `WATCH ${c.name} ${c.process} path ${c.probe.path}`
    : `WATCH ${c.name} ${c.process} process`;
}

/** Introduces the agent to the system map; fails unless everything is healthy. */
export async function watchSystem(agent: Agent, system: SystemMap): Promise<ProbeMsg[]> {
  await agent.request('UNWATCH', 'ok');
  const initial: ProbeMsg[] = [];
  for (const component of system.components) {
    let first: ProbeMsg | undefined;
    const unsubscribe = agent.onMessage((msg) => {
      if (msg.type === 'probe' && msg.target === component.name && first === undefined) {
        first = msg;
      }
    });
    try {
      await agent.request(watchCommand(component), 'ok');
    } finally {
      unsubscribe();
    }
    if (first === undefined || !first.healthy) {
      throw new RunError(
        `component "${component.name}" is not healthy before the run; start the system first`,
      );
    }
    initial.push(first);
  }
  return initial;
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

/** Control-loop period declared by the system map, or null if it has no loop. */
export function loopPeriodMs(system: SystemMap): number | null {
  return system.components.find((c) => c.deadline !== undefined)?.deadline?.period_ms ?? null;
}

/**
 * The deadline limits of a system map only mean something for the period they
 * were written for, so a run refuses a target whose loop runs at another one.
 */
export async function checkLoopPeriod(agent: Agent, system: SystemMap): Promise<void> {
  const declared = loopPeriodMs(system);
  if (declared === null) {
    return;
  }
  const stats = await agent.request('STATS', 'stats').catch((err: unknown) => {
    throw new RunError(
      `system "${system.name}" declares a control loop, but the target reports none (${err instanceof Error ? err.message : String(err)})`,
    );
  });
  const actual = stats.period_us / 1000;
  if (Math.abs(actual - declared) > 0.0005) {
    throw new RunError(
      `the control loop on the target runs with a period of ${actual} ms, but system "${system.name}" declares ${declared} ms; ` +
        'deploy with this system map ("faultline deploy --system <file>") or correct its deadline.period_ms',
    );
  }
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

/** Combines a baseline and a fault window into a deadline verdict input. */
export function deadlineResult(
  periodMs: number,
  baselineWindowNs: number,
  baselineMissed: number,
  windowNs: number,
  missed: number,
  restarted: boolean,
): DeadlineResult {
  const expected = baselineWindowNs > 0 ? (baselineMissed * windowNs) / baselineWindowNs : 0;
  return {
    period_ms: periodMs,
    baseline_window_ms: nsToMs(baselineWindowNs),
    baseline_missed: baselineMissed,
    window_ms: nsToMs(windowNs),
    missed,
    expected_from_baseline: Math.round(expected * 10) / 10,
    excess: Math.max(0, Math.round(missed - expected)),
    loop_restarted: restarted,
  };
}

/** Deadline meter that takes explicit STATS samples around the fault. */
export function statsMeter(agent: Agent, baselineMs: number, sleep: (ms: number) => Promise<void>): DeadlineMeter {
  let first: StatsMsg | null = null;
  let last: StatsMsg | null = null;
  return {
    async begin() {
      first = await agent.request('STATS', 'stats');
      await sleep(baselineMs);
      last = await agent.request('STATS', 'stats');
    },
    async end(faultT) {
      if (first === null || last === null) {
        return null;
      }
      const after = await agent.request('STATS', 'stats');
      const base = missedBetween(first, last, first.t);
      const during = missedBetween(last, after, faultT);
      return deadlineResult(
        after.period_us / 1000,
        last.t - first.t,
        base.missed,
        after.t - last.t,
        during.missed,
        during.restarted,
      );
    },
  };
}

const isTimeout = (err: unknown): boolean => err instanceof Error && err.message.startsWith('timed out');

/**
 * Injects one fault, waits until its effect is over, and evaluates it.
 * `meter` is null when the system has no control loop to observe.
 */
export async function runFault(
  agent: Agent,
  system: SystemMap,
  fault: FaultRequest,
  expect: Expectation,
  index: number,
  settleMs: number,
  meter: DeadlineMeter | null,
  sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<StepResult> {
  const component = system.components.find((c) => c.name === fault.target);
  const takesDown = fault.kind === 'kill' || fault.kind === 'hang';

  if (meter !== null) {
    await meter.begin();
  }

  const buffered: AgentMessage[] = [];
  const unsubscribe = agent.onMessage((msg) => {
    if (msg.type === 'probe' || msg.type === 'recovered' || msg.type === 'fault_end') {
      buffered.push(msg);
    }
  });

  try {
    const injected = await agent.request(faultCommand(fault), 'fault');
    const isRecovered = (msg: AgentMessage): msg is RecoveredMsg => msg.type === 'recovered' && msg.id === injected.id;
    const isEnd = (msg: AgentMessage): msg is FaultEndMsg => msg.type === 'fault_end' && msg.id === injected.id;
    const activeMs = fault.kind === 'slow-reply' ? (fault.delay_ms ?? 0) * (fault.count ?? 0) : (fault.duration_ms ?? 0);
    // Generous upper bound: the verdict needs the real recovery time even when
    // it is far over budget.
    const waitMs = activeMs + Math.max(expect.recovered_within_ms * 20, 3000);

    // While a component hangs, ask who is blocked on it.
    let blocked: string[] = [];
    if (fault.kind === 'hang') {
      await sleep(Math.min(activeMs / 2, 100));
      const reply = await agent.request(`BLOCKED ${fault.target}`, 'blocked').catch(() => null);
      blocked = [...new Set(reply?.by.map((b) => b.name) ?? [])];
    }

    let recovered: RecoveredMsg | null = null;
    if (takesDown) {
      recovered = buffered.find(isRecovered) ?? null;
      if (recovered === null) {
        recovered = await agent.waitFor(isRecovered, waitMs).catch((err: unknown) => {
          if (isTimeout(err)) {
            return null;
          }
          throw err;
        });
      }
    } else if (fault.kind === 'cpu-starve') {
      if (buffered.find(isEnd) === undefined) {
        await agent.waitFor(isEnd, waitMs).catch(() => null);
      }
    } else {
      // slow-reply: the agent cannot see when the driver has used up its
      // delayed replies; wait for the longest it can take.
      await sleep(activeMs);
    }

    await sleep(settleMs);
    const deadline = meter === null ? null : await meter.end(injected.t);

    const events: TimelineEvent[] = [{ t_ms: 0, type: 'fault', target: fault.target, pid: injected.pid }];
    for (const msg of buffered) {
      if (msg.type === 'probe') {
        events.push({ t_ms: nsToMs(msg.t - injected.t), type: 'probe', target: msg.target, healthy: msg.healthy, cause: msg.cause, pid: msg.pid });
      } else if (msg.type === 'recovered' && msg.id === injected.id) {
        events.push({ t_ms: nsToMs(msg.t - injected.t), type: 'recovered', target: msg.target, pid: msg.pid });
      } else if (msg.type === 'fault_end' && msg.id === injected.id) {
        events.push({ t_ms: nsToMs(msg.t - injected.t), type: 'fault_end', target: fault.target });
      }
    }
    events.sort((a, b) => a.t_ms - b.t_ms);
    const disturbed = [
      ...new Set(events.filter((e) => e.type === 'probe' && e.healthy === false && e.target !== fault.target && e.t_ms >= 0).map((e) => e.target)),
    ];

    const outageMs = recovered === null ? null : nsToMs(recovered.recovery_ns);
    // A hang is over when the process is released; the budget covers what
    // happens after that.
    const recoveryMs =
      recovered === null ? null : fault.kind === 'hang' && recovered.release_t !== undefined ? nsToMs(recovered.t - recovered.release_t) : outageMs;

    const checks: Check[] = [];
    if (takesDown) {
      const limit = expect.recovered_within_ms;
      checks.push({
        name: 'recovered_within_ms',
        pass: recoveryMs !== null && recoveryMs <= limit,
        actual: recoveryMs,
        limit,
        unit: 'ms',
        detail:
          recoveryMs === null
            ? `${fault.target} did not recover within ${waitMs} ms`
            : fault.kind === 'hang'
              ? `${fault.target} answered again ${recoveryMs} ms after it was released (budget ${limit} ms); unavailable for ${outageMs} ms in total`
              : `${fault.target} healthy again ${recoveryMs} ms after the fault (budget ${limit} ms)`,
      });
    } else {
      checks.push({
        name: 'components_stayed_healthy',
        pass: disturbed.length === 0,
        actual: disturbed.length,
        limit: 0,
        unit: 'components',
        detail: disturbed.length === 0 ? 'no watched component became unhealthy' : `became unhealthy: ${disturbed.join(', ')}`,
      });
    }
    if (deadline !== null && expect.missed_deadlines_max !== undefined) {
      checks.push({
        name: 'missed_deadlines_max',
        pass: deadline.excess <= expect.missed_deadlines_max,
        actual: deadline.excess,
        limit: expect.missed_deadlines_max,
        unit: 'periods',
        detail:
          `${deadline.missed} missed in ${deadline.window_ms} ms, ` +
          `${deadline.expected_from_baseline} expected from the baseline ` +
          `(${deadline.baseline_missed} in ${deadline.baseline_window_ms} ms): ` +
          `${deadline.excess} attributed to the fault (max ${expect.missed_deadlines_max})`,
      });
    }

    return {
      index,
      fault,
      kind: fault.kind,
      target: fault.target,
      process: injected.process,
      pid: injected.pid,
      budget_ms: component?.budget_ms ?? null,
      recovered: takesDown ? recovered !== null : null,
      recovery_ms: recoveryMs,
      outage_ms: outageMs,
      death_ms: recovered?.death_t === undefined ? null : nsToMs(recovered.death_t - recovered.fault_t),
      new_pid: recovered?.pid ?? null,
      blocked,
      disturbed,
      deadline,
      checks,
      verdict: checks.every((c) => c.pass) ? 'PASS' : 'FAIL',
      events,
    };
  } finally {
    unsubscribe();
  }
}

/** Default expectations of a fault, taken from the system map. */
export function defaultExpectation(system: SystemMap, fault: FaultRequest): Expectation {
  const component = system.components.find((c) => c.name === fault.target);
  const loop = system.components.find((c) => c.deadline !== undefined);
  const expect: Expectation = { recovered_within_ms: component?.budget_ms ?? 1 };
  if (loop?.deadline !== undefined) {
    expect.missed_deadlines_max = loop.deadline.max_missed;
  }
  return expect;
}

export function hasControlLoop(system: SystemMap): boolean {
  return system.components.some((c) => c.deadline !== undefined);
}

export function summarize(steps: StepResult[]): { verdict: 'PASS' | 'FAIL'; summary: RunResult['summary'] } {
  const passed = steps.filter((s) => s.verdict === 'PASS').length;
  return {
    verdict: passed === steps.length ? 'PASS' : 'FAIL',
    summary: { steps: steps.length, passed, failed: steps.length - passed },
  };
}

export async function runScenario(
  agent: Agent,
  system: SystemMap,
  scenario: Scenario,
  options: RunOptions = {},
): Promise<RunResult> {
  const log = options.log ?? (() => undefined);
  const sleep = options.sleep ?? defaultSleep;
  const startedAt = new Date();
  const begin = performance.now();

  const target = await hello(agent);
  await watchSystem(agent, system);
  await checkLoopPeriod(agent, system);

  const steps: StepResult[] = [];
  try {
    for (const [index, step] of scenario.steps.entries()) {
      log(`step ${index + 1}/${scenario.steps.length}: ${faultLabel(step.fault)}`);
      const meter =
        hasControlLoop(system) && step.expect.missed_deadlines_max !== undefined
          ? statsMeter(agent, scenario.baseline_ms, sleep)
          : null;
      const result = await runFault(agent, system, step.fault, step.expect, index, scenario.settle_ms, meter, sleep);
      steps.push(result);
      for (const check of result.checks) {
        log(`  ${check.pass ? 'PASS' : 'FAIL'}  ${check.name}: ${check.detail}`);
      }
    }
  } finally {
    // Best effort: the connection may already be gone.
    await agent.request('UNWATCH', 'ok').catch(() => undefined);
  }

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
    ...summarize(steps),
  };
}
