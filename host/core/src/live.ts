// Live session: keeps one agent connection open, mirrors the state of the
// watched system, and lets a UI inject faults and run campaigns. The dashboard
// server forwards its events to the browser.
import { parseFault, type FaultRequest, type ProbeSpec, type SystemMap } from './config.ts';
import { buildCampaign, runCampaign, type CampaignResult } from './campaign.ts';
import type { Agent, AgentMessage, HelloMsg, StatsMsg } from './protocol.ts';
import {
  TOOL_VERSION,
  RunError,
  checkLoopPeriod,
  defaultExpectation,
  defaultSleep,
  deadlineResult,
  faultLabel,
  hasControlLoop,
  hello,
  missedBetween,
  nsToMs,
  runFault,
  summarize,
  watchSystem,
  type DeadlineMeter,
  type RunResult,
  type StepResult,
} from './runner.ts';

export type ComponentStatus = 'healthy' | 'faulted' | 'recovering' | 'disturbed';

export interface LiveComponent {
  name: string;
  process: string;
  probe: ProbeSpec;
  budget_ms: number;
  depends_on: string[];
  /** This component is the control loop whose deadlines are observed. */
  control_loop: boolean;
  pid: number;
  healthy: boolean;
  status: ComponentStatus;
  last_recovery_ms: number | null;
  last_verdict: 'PASS' | 'FAIL' | null;
  faults: number;
}

/** One STATS poll, as deltas since the previous poll. */
export interface LiveSample {
  /** Target monotonic time in ms. */
  t_ms: number;
  cycles: number;
  missed: number;
  latency_us: number;
}

export interface LiveMarker {
  t_ms: number;
  kind: 'fault' | 'recovered' | 'end';
  label: string;
}

export interface LiveLogEntry {
  t_ms: number;
  level: 'fault' | 'down' | 'up' | 'pass' | 'fail' | 'info';
  target: string;
  text: string;
}

export interface LiveSnapshot {
  mode: 'target' | 'simulator';
  tool_version: string;
  system: string;
  target: { os: string; release: string; machine: string; hostname: string };
  agent: { version: string; protocol: number };
  period_ms: number | null;
  components: LiveComponent[];
  samples: LiveSample[];
  markers: LiveMarker[];
  log: LiveLogEntry[];
  /** Results of the faults injected in this session, oldest first. */
  results: StepResult[];
  campaign: CampaignResult | null;
  /** Text describing the operation in progress, or null when idle. */
  busy: string | null;
}

export type LiveEvent =
  | { type: 'snapshot'; snapshot: LiveSnapshot }
  | { type: 'sample'; sample: LiveSample }
  | { type: 'components'; components: LiveComponent[] }
  | { type: 'log'; entries: LiveLogEntry[] }
  | { type: 'marker'; marker: LiveMarker }
  | { type: 'result'; result: StepResult }
  | { type: 'campaign'; campaign: CampaignResult | null }
  | { type: 'busy'; busy: string | null };

const MAX_SAMPLES = 1200;
const MAX_LOG = 400;
const MAX_MARKERS = 100;
/** History used as the deadline baseline of a fault injected from the UI. */
const BASELINE_MS = 3000;

export interface LiveOptions {
  mode: 'target' | 'simulator';
  poll_ms?: number;
  settle_ms?: number;
  sleep?: (ms: number) => Promise<void>;
}

export class LiveSession {
  private readonly agent: Agent;
  private readonly system: SystemMap;
  private readonly opts: Required<LiveOptions>;
  private readonly listeners = new Set<(ev: LiveEvent) => void>();
  private readonly components: LiveComponent[];
  private samples: LiveSample[] = [];
  private markers: LiveMarker[] = [];
  private log: LiveLogEntry[] = [];
  private readonly results: StepResult[] = [];
  private campaign: CampaignResult | null = null;
  private busy: string | null = null;
  private target: HelloMsg | null = null;
  private lastStats: StatsMsg | null = null;
  private lastFaultT = 0;
  private activeTarget: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private unsubscribe: (() => void) | null = null;

  constructor(agent: Agent, system: SystemMap, options: LiveOptions) {
    this.agent = agent;
    this.system = system;
    this.opts = {
      mode: options.mode,
      poll_ms: options.poll_ms ?? 100,
      settle_ms: options.settle_ms ?? 500,
      sleep: options.sleep ?? defaultSleep,
    };
    this.components = system.components.map((c) => ({
      name: c.name,
      process: c.process,
      probe: c.probe,
      budget_ms: c.budget_ms,
      depends_on: c.depends_on,
      control_loop: c.deadline !== undefined,
      pid: 0,
      healthy: false,
      status: 'healthy',
      last_recovery_ms: null,
      last_verdict: null,
      faults: 0,
    }));
  }

  async start(): Promise<void> {
    this.target = await hello(this.agent);
    const initial = await watchSystem(this.agent, this.system);
    await checkLoopPeriod(this.agent, this.system);
    for (const probe of initial) {
      const c = this.component(probe.target);
      if (c !== undefined) {
        c.pid = probe.pid;
        c.healthy = probe.healthy;
      }
    }
    this.unsubscribe = this.agent.onMessage((msg) => this.onAgentMessage(msg));
    this.addLog({ t_ms: nsToMs(this.target.t), level: 'info', target: '', text: `watching ${this.components.length} components of "${this.system.name}"` });
    if (hasControlLoop(this.system)) {
      this.timer = setInterval(() => void this.poll(), this.opts.poll_ms);
    }
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
    }
    this.unsubscribe?.();
  }

  subscribe(listener: (ev: LiveEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  snapshot(): LiveSnapshot {
    const t = this.target;
    return {
      mode: this.opts.mode,
      tool_version: TOOL_VERSION,
      system: this.system.name,
      target: { os: t?.os ?? '', release: t?.qnx ?? '', machine: t?.machine ?? '', hostname: t?.host ?? '' },
      agent: { version: t?.version ?? '', protocol: t?.protocol ?? 0 },
      period_ms: this.lastStats === null ? null : this.lastStats.period_us / 1000,
      components: this.components,
      samples: this.samples,
      markers: this.markers,
      log: this.log,
      results: this.results,
      campaign: this.campaign,
      busy: this.busy,
    };
  }

  /** Shows the result of a campaign that was run elsewhere (CLI). */
  loadCampaign(campaign: CampaignResult): void {
    this.campaign = campaign;
    this.emit({ type: 'campaign', campaign });
  }

  /** Validates an untrusted fault description (from the browser). */
  parseRequest(raw: unknown): FaultRequest {
    if (typeof raw !== 'object' || raw === null) {
      throw new RunError('fault request must be an object');
    }
    return parseFault(raw as Record<string, unknown>, 'request', this.system);
  }

  /** Injects one fault and resolves with its evaluated result. */
  async inject(fault: FaultRequest): Promise<StepResult> {
    this.begin(faultLabel(fault));
    try {
      const result = await this.execute(fault, this.results.length);
      this.results.push(result);
      this.emit({ type: 'result', result });
      return result;
    } finally {
      this.end();
    }
  }

  /** Faults every component in turn and publishes the blast-radius matrix. */
  async runCampaign(hangMs = 200): Promise<CampaignResult> {
    this.begin('campaign');
    try {
      this.campaign = null;
      this.emit({ type: 'campaign', campaign: null });
      const steps: StepResult[] = [];
      const result = await runCampaign(this.agent, this.system, {
        hang_ms: hangMs,
        settle_ms: this.opts.settle_ms,
        sleep: this.opts.sleep,
        meter: () => this.meter(),
        // Each fault needs BASELINE_MS of quiet history before it.
        pause_ms: BASELINE_MS,
        onStep: (step, done, total) => {
          steps.push(step);
          this.finishStep(step);
          this.setBusy(`campaign ${done}/${total}`);
          // Publish the matrix as it grows.
          this.emit({ type: 'campaign', campaign: buildCampaign(this.system, this.partialRun(steps)) });
        },
        log: (line) => {
          const m = /^fault (\d+)\/(\d+): (.*)$/.exec(line);
          if (m !== null) {
            this.setBusy(`campaign ${m[1]}/${m[2]}: ${m[3]}`);
          }
        },
      });
      this.campaign = result;
      this.emit({ type: 'campaign', campaign: result });
      return result;
    } finally {
      this.end();
    }
  }

  // ------------------------------------------------------------ internals

  private partialRun(steps: StepResult[]): RunResult {
    const t = this.target;
    return {
      tool: 'faultline',
      version: TOOL_VERSION,
      started_at: new Date().toISOString(),
      duration_ms: 0,
      scenario: `campaign-${this.system.name}`,
      system: this.system.name,
      agent: { version: t?.version ?? '', protocol: t?.protocol ?? 0 },
      target: { os: t?.os ?? '', release: t?.qnx ?? '', machine: t?.machine ?? '', hostname: t?.host ?? '' },
      steps,
      ...summarize(steps),
    };
  }

  private begin(what: string): void {
    if (this.busy !== null) {
      throw new RunError(`busy: ${this.busy}`);
    }
    this.setBusy(what);
  }

  private end(): void {
    this.activeTarget = null;
    for (const c of this.components) {
      c.status = c.healthy ? 'healthy' : 'recovering';
    }
    this.emitComponents();
    this.setBusy(null);
  }

  private setBusy(busy: string | null): void {
    this.busy = busy;
    this.emit({ type: 'busy', busy });
  }

  private async execute(fault: FaultRequest, index: number): Promise<StepResult> {
    const step = await runFault(
      this.agent,
      this.system,
      fault,
      defaultExpectation(this.system, fault),
      index,
      this.opts.settle_ms,
      this.meter(),
      this.opts.sleep,
    );
    this.finishStep(step);
    return step;
  }

  /** Book-keeping after a fault has been evaluated. */
  private finishStep(step: StepResult): void {
    const c = this.component(step.target);
    if (c !== undefined) {
      c.faults += 1;
      c.last_recovery_ms = step.recovery_ms;
      c.last_verdict = step.verdict;
    }
    for (const check of step.checks) {
      this.addLog({
        t_ms: nsToMs(this.lastFaultT),
        level: check.pass ? 'pass' : 'fail',
        target: step.target,
        text: `${check.pass ? 'PASS' : 'FAIL'} ${check.name}: ${check.detail}`,
      });
    }
    this.emitComponents();
  }

  /** Deadline meter backed by the polled sample history. */
  private meter(): DeadlineMeter | null {
    if (!hasControlLoop(this.system)) {
      return null;
    }
    return {
      begin: async () => undefined,
      end: async (faultT) => {
        await this.poll();
        const faultMs = nsToMs(faultT);
        const before = this.samples.filter((s) => s.t_ms <= faultMs && s.t_ms > faultMs - BASELINE_MS);
        const after = this.samples.filter((s) => s.t_ms > faultMs);
        const first = before[0];
        const last = after.at(-1);
        if (first === undefined || last === undefined || this.lastStats === null) {
          return null;
        }
        const sum = (list: LiveSample[]): number => list.reduce((n, s) => n + s.missed, 0);
        return deadlineResult(
          this.lastStats.period_us / 1000,
          (faultMs - first.t_ms) * 1e6,
          sum(before.slice(1)),
          (last.t_ms - faultMs) * 1e6,
          sum(after),
          false,
        );
      },
    };
  }

  private async poll(): Promise<void> {
    if (this.polling) {
      return;
    }
    this.polling = true;
    try {
      const stats = await this.agent.request('STATS', 'stats', 2000);
      const prev = this.lastStats;
      this.lastStats = stats;
      if (prev === null) {
        return;
      }
      const delta = missedBetween(prev, stats, this.lastFaultT);
      const sample: LiveSample = {
        t_ms: nsToMs(stats.t),
        cycles: stats.generation === prev.generation ? Math.max(0, stats.cycles - prev.cycles) : stats.cycles,
        missed: delta.missed,
        latency_us: stats.last_latency_us,
      };
      this.samples.push(sample);
      if (this.samples.length > MAX_SAMPLES) {
        this.samples = this.samples.slice(-MAX_SAMPLES);
      }
      this.emit({ type: 'sample', sample });

      // The control loop is "disturbed" when it loses periods to somebody
      // else's fault.
      const loop = this.components.find((c) => c.control_loop);
      if (loop !== undefined && this.activeTarget !== null && this.activeTarget !== loop.name && sample.missed > 0 && loop.status === 'healthy') {
        loop.status = 'disturbed';
        this.emitComponents();
      }
    } catch {
      // A missed poll only leaves a gap in the timeline.
    } finally {
      this.polling = false;
    }
  }

  private onAgentMessage(msg: AgentMessage): void {
    if (msg.type === 'fault') {
      this.lastFaultT = msg.t;
      this.activeTarget = msg.target;
      const c = this.component(msg.target);
      if (c !== undefined) {
        c.status = 'faulted';
      }
      const label = `${msg.kind} ${msg.target}`;
      this.addMarker({ t_ms: nsToMs(msg.t), kind: 'fault', label });
      this.addLog({ t_ms: nsToMs(msg.t), level: 'fault', target: msg.target, text: `fault injected: ${label}${msg.duration_ms === undefined ? '' : ` for ${msg.duration_ms} ms`} (pid ${msg.pid})` });
      this.emitComponents();
    } else if (msg.type === 'probe') {
      const c = this.component(msg.target);
      if (c === undefined) {
        return;
      }
      c.healthy = msg.healthy;
      if (msg.pid > 0) {
        c.pid = msg.pid;
      }
      if (msg.healthy) {
        c.status = 'healthy';
      } else {
        // The faulted component stays "faulted" until it answers again; any
        // other component that goes down was dragged along.
        c.status = this.activeTarget === c.name ? 'faulted' : 'disturbed';
      }
      this.addLog({
        t_ms: nsToMs(msg.t),
        level: msg.healthy ? 'up' : 'down',
        target: msg.target,
        text: `${msg.healthy ? 'healthy' : 'unhealthy'} (seen by ${msg.cause}${msg.pid > 0 ? `, pid ${msg.pid}` : ''})`,
      });
      this.emitComponents();
    } else if (msg.type === 'recovered') {
      const outage = nsToMs(msg.recovery_ns);
      this.addMarker({ t_ms: nsToMs(msg.t), kind: 'recovered', label: `${msg.target} back after ${outage.toFixed(1)} ms` });
      this.addLog({ t_ms: nsToMs(msg.t), level: 'up', target: msg.target, text: `recovered ${outage.toFixed(3)} ms after the fault` });
    } else if (msg.type === 'fault_end') {
      this.addMarker({ t_ms: nsToMs(msg.t), kind: 'end', label: 'fault released' });
      // A released hang is no longer being faulted; it now has to come back.
      const c = this.activeTarget === null ? undefined : this.component(this.activeTarget);
      if (c !== undefined && !c.healthy) {
        c.status = 'recovering';
        this.emitComponents();
      }
    }
  }

  private component(name: string): LiveComponent | undefined {
    return this.components.find((c) => c.name === name);
  }

  private addLog(entry: LiveLogEntry): void {
    this.log.push(entry);
    if (this.log.length > MAX_LOG) {
      this.log = this.log.slice(-MAX_LOG);
    }
    this.emit({ type: 'log', entries: [entry] });
  }

  private addMarker(marker: LiveMarker): void {
    this.markers.push(marker);
    if (this.markers.length > MAX_MARKERS) {
      this.markers = this.markers.slice(-MAX_MARKERS);
    }
    this.emit({ type: 'marker', marker });
  }

  /** Listeners get copies: the session keeps mutating its own objects. */
  private emitComponents(): void {
    this.emit({ type: 'components', components: this.components.map((c) => ({ ...c })) });
  }

  private emit(ev: LiveEvent): void {
    for (const listener of [...this.listeners]) {
      listener(ev);
    }
  }
}
