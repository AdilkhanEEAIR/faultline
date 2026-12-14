// System maps and scenarios (YAML).
//
// A system map describes any QNX system to FaultLine: its components, how to
// tell that each one is healthy, and how fast each one must recover. A
// scenario is a list of faults to inject into a mapped system, with the
// expectations to verify after each one.
import { parse as parseYaml } from 'yaml';

/** Thrown for anything wrong in a user-supplied file; the message names the file and field. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export type ProbeSpec = { type: 'path'; path: string } | { type: 'process' };

export interface DeadlineSpec {
  period_ms: number;
  /** Deadline misses tolerated per fault, in excess of the measured baseline. */
  max_missed: number;
}

export interface ComponentSpec {
  name: string;
  /** Executable name of the process that implements the component. */
  process: string;
  probe: ProbeSpec;
  /** Recovery budget: the component must be healthy again within this time. */
  budget_ms: number;
  /** Components this one needs (drawn as edges in the topology view). */
  depends_on: string[];
  deadline?: DeadlineSpec;
}

export interface SystemMap {
  name: string;
  components: ComponentSpec[];
}

export const FAULT_KINDS = ['kill', 'hang', 'cpu-starve', 'slow-reply'] as const;
export type FaultKind = (typeof FAULT_KINDS)[number];

/** Pseudo-target of faults that hit the whole system instead of a component. */
export const CPU_TARGET = 'cpu';

/**
 * One fault to inject.
 *   kill        target
 *   hang        target, duration_ms          (SIGSTOP ... SIGCONT)
 *   cpu-starve  priority, duration_ms        (target is "cpu")
 *   slow-reply  target, delay_ms, count      (demo driver test hook)
 */
export interface FaultRequest {
  kind: FaultKind;
  target: string;
  duration_ms?: number;
  priority?: number;
  delay_ms?: number;
  count?: number;
}

export interface Expectation {
  /** kill: fault -> healthy. hang: release -> healthy. Unused for the others. */
  recovered_within_ms: number;
  /** Deadline misses tolerated in excess of the baseline; undefined: not checked. */
  missed_deadlines_max?: number;
}

export interface FaultStep {
  fault: FaultRequest;
  expect: Expectation;
}

export interface Scenario {
  name: string;
  /** Path of the system map, relative to the scenario file. */
  system: string;
  /** How long deadline misses are observed before each fault. */
  baseline_ms: number;
  /** How long the system is observed after it recovered. */
  settle_ms: number;
  steps: FaultStep[];
}

type Dict = Record<string, unknown>;

function isDict(value: unknown): value is Dict {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function load(text: string, source: string): Dict {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (err) {
    throw new ConfigError(`${source}: invalid YAML: ${(err as Error).message}`);
  }
  if (!isDict(doc)) {
    throw new ConfigError(`${source}: expected a mapping at the top level`);
  }
  return doc;
}

function str(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigError(`${where}: expected a non-empty string`);
  }
  return value;
}

function num(value: unknown, where: string, min: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
    throw new ConfigError(`${where}: expected a number >= ${min}`);
  }
  return value;
}

/** Names travel in the space-separated wire protocol and in file names. */
function ident(value: unknown, where: string): string {
  const text = str(value, where);
  if (!/^[A-Za-z0-9_.-]+$/.test(text)) {
    throw new ConfigError(`${where}: "${text}" may only contain letters, digits, "_", "." and "-"`);
  }
  return text;
}

function parseProbe(value: unknown, where: string): ProbeSpec {
  if (!isDict(value)) {
    throw new ConfigError(`${where}: expected a mapping with "type"`);
  }
  if (value.type === 'process') {
    return { type: 'process' };
  }
  if (value.type === 'path') {
    const path = str(value.path, `${where}.path`);
    if (!path.startsWith('/') || /\s/.test(path)) {
      throw new ConfigError(`${where}.path: expected an absolute path without spaces`);
    }
    return { type: 'path', path };
  }
  throw new ConfigError(`${where}.type: expected "path" or "process"`);
}

export function parseSystemMap(text: string, source: string): SystemMap {
  const doc = load(text, source);
  if (!Array.isArray(doc.components) || doc.components.length === 0) {
    throw new ConfigError(`${source}: "components" must be a non-empty list`);
  }

  const components = doc.components.map((raw: unknown, i): ComponentSpec => {
    const where = `${source}: components[${i}]`;
    if (!isDict(raw)) {
      throw new ConfigError(`${where}: expected a mapping`);
    }
    const name = ident(raw.name, `${where}.name`);
    const component: ComponentSpec = {
      name,
      process: raw.process === undefined ? name : ident(raw.process, `${where}.process`),
      probe: parseProbe(raw.probe, `${where}.probe`),
      budget_ms: num(raw.budget_ms, `${where}.budget_ms`, 1),
      depends_on: [],
    };
    if (raw.depends_on !== undefined) {
      if (!Array.isArray(raw.depends_on)) {
        throw new ConfigError(`${where}.depends_on: expected a list of component names`);
      }
      component.depends_on = raw.depends_on.map((d: unknown, j) => ident(d, `${where}.depends_on[${j}]`));
    }
    if (raw.deadline !== undefined) {
      if (!isDict(raw.deadline)) {
        throw new ConfigError(`${where}.deadline: expected a mapping`);
      }
      component.deadline = {
        period_ms: num(raw.deadline.period_ms, `${where}.deadline.period_ms`, 0.001),
        max_missed: num(raw.deadline.max_missed, `${where}.deadline.max_missed`, 0),
      };
    }
    return component;
  });

  const names = new Set<string>();
  for (const c of components) {
    if (names.has(c.name)) {
      throw new ConfigError(`${source}: component "${c.name}" is defined twice`);
    }
    names.add(c.name);
  }
  for (const c of components) {
    for (const dep of c.depends_on) {
      if (!names.has(dep)) {
        throw new ConfigError(`${source}: "${c.name}" depends on unknown component "${dep}"`);
      }
    }
  }

  return {
    name: doc.name === undefined ? source.replace(/^.*[\\/]/, '') : str(doc.name, `${source}: name`),
    components,
  };
}

function parseExpectation(raw: unknown, where: string, budgetMs: number, system: SystemMap): Expectation {
  if (raw !== undefined && !isDict(raw)) {
    throw new ConfigError(`${where}: expected a mapping`);
  }
  const src: Dict = raw ?? {};
  const expect: Expectation = {
    recovered_within_ms:
      src.recovered_within_ms === undefined
        ? budgetMs
        : num(src.recovered_within_ms, `${where}.recovered_within_ms`, 1),
  };
  // `controller_missed_deadlines_max` is accepted as a readable alias.
  const missed = src.missed_deadlines_max ?? src.controller_missed_deadlines_max;
  const loop = system.components.find((c) => c.deadline !== undefined);
  if (missed !== undefined) {
    expect.missed_deadlines_max = num(missed, `${where}.missed_deadlines_max`, 0);
  } else if (loop?.deadline !== undefined) {
    expect.missed_deadlines_max = loop.deadline.max_missed;
  }
  return expect;
}

/** Validates one fault description (scenario step or dashboard request). */
export function parseFault(raw: Dict, where: string, system: SystemMap): FaultRequest {
  const kind = str(raw.fault ?? raw.kind, `${where}.fault`);
  if (!(FAULT_KINDS as readonly string[]).includes(kind)) {
    throw new ConfigError(`${where}.fault: unknown fault "${kind}" (supported: ${FAULT_KINDS.join(', ')})`);
  }
  const int = (value: unknown, field: string, min: number, max: number): number => {
    const n = num(value, `${where}.${field}`, min);
    if (!Number.isInteger(n) || n > max) {
      throw new ConfigError(`${where}.${field}: expected an integer in ${min}..${max}`);
    }
    return n;
  };

  if (kind === 'cpu-starve') {
    return {
      kind,
      target: CPU_TARGET,
      priority: int(raw.priority, 'priority', 1, 39),
      duration_ms: int(raw.duration_ms, 'duration_ms', 1, 200),
    };
  }
  const target = ident(raw.target, `${where}.target`);
  const component = system.components.find((c) => c.name === target);
  if (component === undefined) {
    throw new ConfigError(`${where}.target: "${target}" is not a component of system "${system.name}"`);
  }
  if (kind === 'hang') {
    return { kind, target, duration_ms: int(raw.duration_ms, 'duration_ms', 1, 5000) };
  }
  if (kind === 'slow-reply') {
    if (component.probe.type !== 'path') {
      throw new ConfigError(`${where}.target: slow-reply needs a component with a path probe`);
    }
    return {
      kind,
      target,
      delay_ms: int(raw.delay_ms, 'delay_ms', 1, 1000),
      count: int(raw.count, 'count', 1, 1000),
    };
  }
  return { kind: 'kill', target };
}

/** Parses a scenario; `system` must be the already loaded map it refers to. */
export function parseScenario(text: string, source: string, system: SystemMap): Scenario {
  const doc = load(text, source);
  if (!Array.isArray(doc.steps) || doc.steps.length === 0) {
    throw new ConfigError(`${source}: "steps" must be a non-empty list`);
  }

  const steps: FaultStep[] = [];
  const pending: { where: string; raw: Dict; expect?: unknown }[] = [];
  doc.steps.forEach((raw: unknown, i) => {
    const where = `${source}: steps[${i}]`;
    if (!isDict(raw)) {
      throw new ConfigError(`${where}: expected a mapping`);
    }
    if (raw.fault !== undefined) {
      pending.push({ where, raw, expect: raw.expect });
    } else if (raw.expect !== undefined) {
      // A stand-alone `expect` step applies to the fault before it.
      const last = pending.at(-1);
      if (last === undefined || last.expect !== undefined) {
        throw new ConfigError(`${where}: "expect" must follow a fault step that has no expectations yet`);
      }
      last.expect = raw.expect;
    } else {
      throw new ConfigError(`${where}: expected "fault" or "expect"`);
    }
  });

  for (const { where, raw, expect } of pending) {
    const fault = parseFault(raw, where, system);
    const component = system.components.find((c) => c.name === fault.target);
    steps.push({
      fault,
      // System-wide faults have no component budget; the value is unused for them.
      expect: parseExpectation(expect, `${where}.expect`, component?.budget_ms ?? 1, system),
    });
  }

  return {
    name: doc.name === undefined ? source.replace(/^.*[\\/]/, '').replace(/\.scenario\.ya?ml$|\.ya?ml$/, '') : str(doc.name, `${source}: name`),
    system: str(doc.system, `${source}: system`),
    baseline_ms: doc.baseline_ms === undefined ? 1000 : num(doc.baseline_ms, `${source}: baseline_ms`, 100),
    settle_ms: doc.settle_ms === undefined ? 500 : num(doc.settle_ms, `${source}: settle_ms`, 0),
    steps,
  };
}

/** Reads the `system:` reference of a scenario without validating the rest. */
export function scenarioSystemPath(text: string, source: string): string {
  return str(load(text, source).system, `${source}: system`);
}
