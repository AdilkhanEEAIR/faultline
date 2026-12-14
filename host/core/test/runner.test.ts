import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentBase } from '../src/client.ts';
import { parseScenario, parseSystemMap } from '../src/config.ts';
import type { AgentMessage, StatsMsg } from '../src/protocol.ts';
import { toHtml, toJUnit, toJson } from '../src/report.ts';
import { RunError, missedBetween, runScenario } from '../src/runner.ts';

const SYSTEM = parseSystemMap(
  `
name: demo
components:
  - name: sensor_drv
    probe: { type: path, path: /dev/faultline/sensor }
    budget_ms: 50
  - name: controller
    probe: { type: process }
    budget_ms: 100
    deadline: { period_ms: 10, max_missed: 5 }
`,
  'demo.system.yaml',
);

const SCENARIO = parseScenario('system: x\nsteps:\n  - fault: kill\n    target: sensor_drv\n', 'kill-sensor.scenario.yaml', SYSTEM);

const stats = (over: Partial<StatsMsg>): StatsMsg => ({
  type: 'stats', t: 0, pid: 30, generation: 1, period_us: 10000, start_t: 0, cycles: 0, missed: 0,
  io_errors: 0, last_errno: 0, last_latency_us: 100, max_latency_us: 200, last_cycle_t: 0, last_miss_t: 0,
  ...over,
});

/** In-process agent that answers from a script, with a controllable recovery time. */
class FakeAgent extends AgentBase {
  readonly sent: string[] = [];
  private statsCalls = 0;
  private readonly opts: { recoveryNs: number | null; missedDuringFault: number; unhealthy?: string; protocol?: number; periodUs?: number };

  constructor(opts: { recoveryNs: number | null; missedDuringFault: number; unhealthy?: string; protocol?: number; periodUs?: number }) {
    super();
    this.opts = opts;
  }

  private reply(...msgs: AgentMessage[]): void {
    queueMicrotask(() => msgs.forEach((m) => this.dispatch(m)));
  }

  protected sendLine(line: string): void {
    this.sent.push(line);
    const [cmd, a, b] = line.split(' ');
    if (cmd === 'HELLO') {
      this.reply({ type: 'hello', agent: 'faultd', version: '0.1.0', protocol: this.opts.protocol ?? 1, os: 'QNX', qnx: '8.0.0', machine: 'x86pc', host: 'test', t: 1 });
    } else if (cmd === 'UNWATCH') {
      this.reply({ type: 'ok', cmd: 'UNWATCH' });
    } else if (cmd === 'WATCH') {
      this.reply(
        { type: 'probe', target: a ?? '', healthy: a !== this.opts.unhealthy, pid: 10, cause: 'init', t: 5 },
        { type: 'ok', cmd: 'WATCH', target: a ?? '' },
      );
    } else if (cmd === 'STATS') {
      // Call 1 is the period check before the run. Calls 2 and 3 frame a 1 s
      // baseline with 2 misses; call 4 is 0.5 s after the fault.
      const samples = [
        stats({ t: 900_000_000, missed: 10, period_us: this.opts.periodUs ?? 10000 }),
        stats({ t: 1_000_000_000, missed: 10 }),
        stats({ t: 2_000_000_000, missed: 12 }),
        stats({ t: 2_500_000_000, missed: 12 + 1 + this.opts.missedDuringFault }),
      ];
      this.reply(samples[Math.min(this.statsCalls++, 3)] as StatsMsg);
    } else if (cmd === 'FAULT') {
      const faultT = 2_000_100_000;
      const msgs: AgentMessage[] = [
        { type: 'fault', id: 7, kind: a ?? '', target: b ?? '', process: b ?? '', pid: 10, t: faultT },
        { type: 'probe', target: b ?? '', healthy: false, pid: 0, cause: 'death', t: faultT + 3_000_000 },
      ];
      if (this.opts.recoveryNs !== null) {
        const t = faultT + this.opts.recoveryNs;
        msgs.push(
          { type: 'probe', target: b ?? '', healthy: true, pid: 11, cause: 'pathspace', t },
          { type: 'recovered', id: 7, target: b ?? '', old_pid: 10, pid: 11, fault_t: faultT, death_t: faultT + 3_000_000, t, recovery_ns: this.opts.recoveryNs },
        );
      }
      this.reply(...msgs);
    }
  }

  close(): void {
    this.markClosed(new Error('closed'));
  }
}

const noSleep = (): Promise<void> => Promise.resolve();

test('runner: a recovery inside the budget passes, with baseline-corrected deadline misses', async () => {
  const agent = new FakeAgent({ recoveryNs: 20_000_000, missedDuringFault: 3 });
  const run = await runScenario(agent, SYSTEM, SCENARIO, { sleep: noSleep });

  assert.equal(run.verdict, 'PASS');
  assert.deepEqual(run.summary, { steps: 1, passed: 1, failed: 0 });
  const step = run.steps[0];
  assert.ok(step);
  assert.equal(step.recovery_ms, 20);
  assert.equal(step.death_ms, 3);
  assert.equal(step.new_pid, 11);
  // 4 missed in 0.5 s, of which the baseline (2 per second) explains 1.
  assert.deepEqual(
    { missed: step.deadline?.missed, expected: step.deadline?.expected_from_baseline, excess: step.deadline?.excess },
    { missed: 4, expected: 1, excess: 3 },
  );
  assert.deepEqual(step.events.map((e) => [e.type, e.t_ms]), [['fault', 0], ['probe', 3], ['probe', 20], ['recovered', 20]]);
  assert.deepEqual(agent.sent.slice(0, 4), [
    'HELLO',
    'UNWATCH',
    'WATCH sensor_drv sensor_drv path /dev/faultline/sensor',
    'WATCH controller controller process',
  ]);
  assert.equal(agent.sent.at(-1), 'UNWATCH');
});

test('runner: a recovery over budget fails the step and the run', async () => {
  const run = await runScenario(new FakeAgent({ recoveryNs: 80_000_000, missedDuringFault: 0 }), SYSTEM, SCENARIO, { sleep: noSleep });
  assert.equal(run.verdict, 'FAIL');
  assert.deepEqual(run.steps[0]?.checks.map((c) => [c.name, c.pass]), [
    ['recovered_within_ms', false],
    ['missed_deadlines_max', true],
  ]);
});

test('runner: too many deadline misses fail even when the recovery is fast', async () => {
  const run = await runScenario(new FakeAgent({ recoveryNs: 10_000_000, missedDuringFault: 40 }), SYSTEM, SCENARIO, { sleep: noSleep });
  assert.equal(run.verdict, 'FAIL');
  assert.equal(run.steps[0]?.checks[1]?.actual, 40);
});

test('runner: refuses to start when a component is unhealthy or the protocol differs', async () => {
  await assert.rejects(
    runScenario(new FakeAgent({ recoveryNs: 1, missedDuringFault: 0, unhealthy: 'controller' }), SYSTEM, SCENARIO, { sleep: noSleep }),
    (err: unknown) => err instanceof RunError && /"controller" is not healthy/.test(err.message),
  );
  await assert.rejects(
    runScenario(new FakeAgent({ recoveryNs: 1, missedDuringFault: 0, protocol: 2 }), SYSTEM, SCENARIO, { sleep: noSleep }),
    (err: unknown) => err instanceof RunError && /protocol 2/.test(err.message),
  );
});

test('runner: refuses a target whose control loop runs at another period than the system map says', async () => {
  await assert.rejects(
    runScenario(new FakeAgent({ recoveryNs: 1, missedDuringFault: 0, periodUs: 50000 }), SYSTEM, SCENARIO, { sleep: noSleep }),
    (err: unknown) => err instanceof RunError && /period of 50 ms, but system "demo" declares 10 ms/.test(err.message),
  );
});

test('missedBetween: counts downtime when the control loop itself was restarted', () => {
  const before = stats({ generation: 1, missed: 100, t: 1_000_000_000 });
  assert.deepEqual(missedBetween(before, stats({ generation: 1, missed: 104 }), 0), { missed: 4, restarted: false });
  // Fault at t=1.0 s, the new loop started 35 ms later and has missed 2 since.
  const after = stats({ generation: 2, missed: 2, start_t: 1_035_000_000 });
  assert.deepEqual(missedBetween(before, after, 1_000_000_000), { missed: 5, restarted: true });
});

test('reports: JSON round-trips, JUnit lists failures, HTML is self-contained', async () => {
  const run = await runScenario(new FakeAgent({ recoveryNs: 80_000_000, missedDuringFault: 0 }), SYSTEM, SCENARIO, { sleep: noSleep });

  assert.deepEqual(JSON.parse(toJson(run)), JSON.parse(JSON.stringify(run)));

  const junit = toJUnit(run);
  assert.match(junit, /<testsuites name="faultline" tests="2" failures="1"/);
  assert.match(junit, /<testcase classname="kill-sensor\.step1_kill_sensor_drv" name="recovered_within_ms"/);
  assert.match(junit, /<failure message="recovered_within_ms: 80 ms, limit 50 ms">/);

  const html = toHtml(run);
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /FAIL/);
  assert.match(html, /budget 50 ms/);
  assert.doesNotMatch(html, /<script|<link|src=|https?:\/\//, 'the report must not load anything');
});
