// Messages of the faultd wire protocol, revision 1 (see docs/PROTOCOL.md).
//
// Every `t` is CLOCK_MONOTONIC in nanoseconds read on the target. A double
// holds integers exactly up to 2^53 ns, i.e. about 104 days of target uptime.

export const PROTOCOL_VERSION = 1;
export const DEFAULT_AGENT_PORT = 7070;

export interface HelloMsg {
  type: 'hello';
  agent: string;
  version: string;
  protocol: number;
  os: string;
  qnx: string;
  machine: string;
  host: string;
  t: number;
}

export interface PongMsg {
  type: 'pong';
  t: number;
}

export interface OkMsg {
  type: 'ok';
  cmd: string;
  target?: string;
}

export interface ErrorMsg {
  type: 'error';
  cmd: string;
  message: string;
}

export type ProbeCause = 'init' | 'death' | 'create' | 'pathspace' | 'poll' | 'fault' | 'release';

export interface ProbeMsg {
  type: 'probe';
  target: string;
  healthy: boolean;
  pid: number;
  cause: ProbeCause;
  t: number;
}

export interface FaultMsg {
  type: 'fault';
  id: number;
  kind: string;
  target: string;
  process: string;
  pid: number;
  /** hang, cpu-starve */
  duration_ms?: number;
  /** cpu-starve */
  priority?: number;
  cpus?: number;
  /** slow-reply */
  delay_ms?: number;
  count?: number;
  t: number;
}

/** The active part of a timed fault (hang, cpu-starve) is over. */
export interface FaultEndMsg {
  type: 'fault_end';
  id: number;
  t: number;
}

/** Watched components with a thread SEND- or REPLY-blocked on `on`. */
export interface BlockedMsg {
  type: 'blocked';
  t: number;
  on: string;
  pid: number;
  by: { name: string; pid: number; tid: number; state: string }[];
}

export interface RecoveredMsg {
  type: 'recovered';
  id: number;
  target: string;
  old_pid: number;
  pid: number;
  fault_t: number;
  /** When the process manager reported the death of the old process. */
  death_t?: number;
  /** Hang: when the process was allowed to run again. */
  release_t?: number;
  t: number;
  recovery_ns: number;
}

export interface SupervisorChild {
  name: string;
  pid: number;
  restarts: number;
  last_restart_us: number;
}

export interface StatsMsg {
  type: 'stats';
  t: number;
  pid: number;
  /** Incremented every time the control loop process starts. */
  generation: number;
  period_us: number;
  /** Monotonic time of the first period of this generation. */
  start_t: number;
  cycles: number;
  missed: number;
  io_errors: number;
  last_errno: number;
  last_latency_us: number;
  max_latency_us: number;
  last_cycle_t: number;
  last_miss_t: number;
  supervisor?: { pid: number; children: SupervisorChild[] };
}

export interface ThreadInfo {
  tid: number;
  prio: number;
  state: string;
  /** Server pid this thread is SEND- or REPLY-blocked on. */
  on_pid?: number;
  chid?: number;
}

export interface ProcInfo {
  pid: number;
  name: string;
  threads: ThreadInfo[];
}

export interface ProcsMsg {
  type: 'procs';
  t: number;
  procs: ProcInfo[];
}

export type AgentMessage =
  | HelloMsg
  | PongMsg
  | OkMsg
  | ErrorMsg
  | ProbeMsg
  | FaultMsg
  | FaultEndMsg
  | BlockedMsg
  | RecoveredMsg
  | StatsMsg
  | ProcsMsg;

export type MessageOf<T extends AgentMessage['type']> = Extract<AgentMessage, { type: T }>;

/** Thrown when the agent answers a command with an `error` message. */
export class AgentError extends Error {
  readonly cmd: string;

  constructor(cmd: string, message: string) {
    super(`agent rejected ${cmd || 'command'}: ${message}`);
    this.name = 'AgentError';
    this.cmd = cmd;
  }
}

/**
 * What the scenario runner needs from an agent connection. The TCP client
 * implements it; tests and the simulator provide in-process implementations.
 */
export interface Agent {
  /** Sends one command and resolves with the first reply of type `type`. */
  request<T extends AgentMessage['type']>(
    line: string,
    type: T,
    timeoutMs?: number,
  ): Promise<MessageOf<T>>;
  /** Resolves with the first future message accepted by `accept`. */
  waitFor<M extends AgentMessage>(
    accept: (msg: AgentMessage) => msg is M,
    timeoutMs: number,
  ): Promise<M>;
  /** Subscribes to every incoming message; returns the unsubscribe function. */
  onMessage(listener: (msg: AgentMessage) => void): () => void;
  close(): void;
}

/** Parses one protocol line; returns null for anything that is not a message. */
export function parseMessage(line: string): AgentMessage | null {
  const text = line.trim();
  if (text === '') {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || typeof (value as { type?: unknown }).type !== 'string') {
    return null;
  }
  return value as AgentMessage;
}
