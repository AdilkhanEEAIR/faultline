// Simulated agent for dashboard development ("faultline serve --simulate").
//
// It speaks the faultd protocol in-process and invents plausible timings, so
// the UI can be worked on without a QNX target. NOTHING it reports is a
// measurement: the dashboard labels this mode clearly and it must never be
// used for a demo or a report.
import { AgentBase } from './client.ts';
import type { AgentMessage, ProbeCause } from './protocol.ts';

interface SimComponent {
  name: string;
  process: string;
  pid: number;
  path: boolean;
}

const MS = 1_000_000;

export class SimAgent extends AgentBase {
  private readonly origin = performance.now();
  private readonly components = new Map<string, SimComponent>();
  private nextPid = 4200;
  private nextFault = 1;
  private generation = 1;
  private loopStart = 0;
  private missed = 0;
  /** Periods that did not run at all (loop down). */
  private lost = 0;
  private closed = false;
  private readonly periodMs: number;

  /** `periodMs`: period of the simulated control loop. */
  constructor(periodMs = 10) {
    super();
    this.periodMs = periodMs;
  }

  private now(): number {
    return Math.round((performance.now() - this.origin) * MS) + 60_000 * MS;
  }

  private send(msg: AgentMessage): void {
    if (!this.closed) {
      this.dispatch(msg);
    }
  }

  private later(ms: number, fn: () => void): void {
    setTimeout(() => {
      if (!this.closed) {
        fn();
      }
    }, ms);
  }

  private probe(c: SimComponent, healthy: boolean, cause: ProbeCause): void {
    this.send({ type: 'probe', target: c.name, healthy, pid: healthy ? c.pid : 0, cause, t: this.now() });
  }

  /** Is this component the simulated control loop? */
  private isLoop(c: SimComponent): boolean {
    return !c.path;
  }

  protected sendLine(line: string): void {
    // Replies are asynchronous, like on a socket.
    queueMicrotask(() => this.handle(line.trim().split(/\s+/)));
  }

  private handle(argv: string[]): void {
    const [cmd = '', a = '', b = '', c = '', d = ''] = argv;
    switch (cmd) {
      case 'HELLO':
        this.send({ type: 'hello', agent: 'faultd-simulator', version: 'sim', protocol: 1, os: 'SIMULATOR', qnx: 'no target', machine: 'simulated', host: 'simulator', t: this.now() });
        break;
      case 'PING':
        this.send({ type: 'pong', t: this.now() });
        break;
      case 'UNWATCH':
        this.components.clear();
        this.send({ type: 'ok', cmd });
        break;
      case 'WATCH': {
        const comp: SimComponent = { name: a, process: b, pid: this.nextPid++, path: c === 'path' };
        this.components.set(a, comp);
        this.probe(comp, true, 'init');
        this.send({ type: 'ok', cmd, target: a });
        break;
      }
      case 'STATS': {
        const t = this.now();
        // A little invented jitter so that the timeline is not a flat line.
        if (Math.random() < 0.02) {
          this.missed += 1;
        }
        const periods = Math.floor((t - this.loopStart) / (this.periodMs * MS));
        this.send({
          type: 'stats', t, pid: 4100 + this.generation, generation: this.generation, period_us: this.periodMs * 1000,
          start_t: this.loopStart, cycles: Math.max(0, periods - this.lost), missed: this.missed, io_errors: 0, last_errno: 0,
          last_latency_us: 150 + Math.round(Math.random() * 400), max_latency_us: 900, last_cycle_t: t, last_miss_t: 0,
        });
        break;
      }
      case 'BLOCKED': {
        const on = this.components.get(a);
        const loop = [...this.components.values()].find((x) => this.isLoop(x));
        const by = on !== undefined && on.path && loop !== undefined ? [{ name: loop.name, pid: loop.pid, tid: 1, state: 'REPLY' }] : [];
        this.send({ type: 'blocked', t: this.now(), on: a, pid: on?.pid ?? 0, by });
        break;
      }
      case 'FAULT':
        this.fault(a, b, c, d);
        break;
      default:
        this.send({ type: 'error', cmd, message: 'unknown command' });
    }
  }

  private fault(kind: string, a: string, b: string, c: string): void {
    const id = this.nextFault++;
    const t = this.now();

    if (kind === 'cpu-starve') {
      const prio = Number(a);
      const ms = Number(b);
      this.send({ type: 'fault', id, kind, target: 'cpu', process: 'faultd', pid: 1, priority: prio, duration_ms: ms, cpus: 2, t });
      // Only a hog above the loop's priority (30) costs it periods.
      if (prio > 30) {
        this.missed += Math.ceil(ms / this.periodMs);
      }
      this.later(ms, () => this.send({ type: 'fault_end', id, t: this.now() }));
      return;
    }

    const comp = this.components.get(a);
    if (comp === undefined) {
      this.send({ type: 'error', cmd: 'FAULT', message: 'target process is not running' });
      return;
    }
    const oldPid = comp.pid;

    if (kind === 'kill') {
      const deathMs = 2 + Math.random() * 4;
      const recoveryMs = deathMs + 8 + Math.random() * 25;
      this.send({ type: 'fault', id, kind, target: a, process: comp.process, pid: oldPid, t });
      this.later(deathMs, () => this.probe(comp, false, 'death'));
      this.later(recoveryMs, () => {
        comp.pid = this.nextPid++;
        const now = this.now();
        if (this.isLoop(comp)) {
          this.generation += 1;
          this.loopStart = now;
          this.missed = 0;
          this.lost = 0;
        } else {
          this.missed += Math.ceil(recoveryMs / this.periodMs);
        }
        this.probe(comp, true, comp.path ? 'pathspace' : 'create');
        this.send({ type: 'recovered', id, target: a, old_pid: oldPid, pid: comp.pid, fault_t: t, death_t: t + Math.round(deathMs * MS), t: now, recovery_ns: now - t });
      });
    } else if (kind === 'hang') {
      const ms = Number(b);
      this.send({ type: 'fault', id, kind, target: a, process: comp.process, pid: oldPid, duration_ms: ms, t });
      this.probe(comp, false, 'fault');
      this.later(ms, () => {
        const release = this.now();
        this.missed += Math.ceil(ms / this.periodMs);
        this.send({ type: 'fault_end', id, t: release });
        this.later(0.3, () => {
          const now = this.now();
          this.probe(comp, true, 'release');
          this.send({ type: 'recovered', id, target: a, old_pid: oldPid, pid: oldPid, fault_t: t, release_t: release, t: now, recovery_ns: now - t });
        });
      });
    } else if (kind === 'slow-reply') {
      const delay = Number(b);
      const count = Number(c);
      this.send({ type: 'fault', id, kind, target: a, process: comp.process, pid: oldPid, delay_ms: delay, count, t });
      for (let i = 0; i < count; i += 1) {
        this.later(i * delay, () => {
          // A delayed reply costs a period only if it is longer than one.
          this.missed += Math.floor(delay / this.periodMs);
        });
      }
    } else {
      this.send({ type: 'error', cmd: 'FAULT', message: 'unknown fault' });
    }
  }

  close(): void {
    this.closed = true;
    this.markClosed(new Error('closed'));
  }
}
