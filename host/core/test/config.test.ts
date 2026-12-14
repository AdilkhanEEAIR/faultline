import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, parseScenario, parseSystemMap } from '../src/config.ts';

const SYSTEM = `
name: demo
components:
  - name: sensor_drv
    probe: { type: path, path: /dev/faultline/sensor }
    budget_ms: 50
  - name: controller
    process: ctl
    probe: { type: process }
    budget_ms: 100
    depends_on: [sensor_drv]
    deadline: { period_ms: 10, max_missed: 5 }
`;

test('system map: parses components, defaults and dependencies', () => {
  const system = parseSystemMap(SYSTEM, 'demo.system.yaml');
  assert.equal(system.name, 'demo');
  assert.equal(system.components.length, 2);
  assert.deepEqual(system.components[0], {
    name: 'sensor_drv',
    process: 'sensor_drv', // defaults to the component name
    probe: { type: 'path', path: '/dev/faultline/sensor' },
    budget_ms: 50,
    depends_on: [],
  });
  assert.equal(system.components[1]?.process, 'ctl');
  assert.deepEqual(system.components[1]?.deadline, { period_ms: 10, max_missed: 5 });
});

test('system map: rejects bad input with the file and field in the message', () => {
  const bad = (yaml: string, pattern: RegExp): void => {
    assert.throws(() => parseSystemMap(yaml, 's.yaml'), (err: unknown) => err instanceof ConfigError && pattern.test(err.message));
  };
  bad('components: []', /s\.yaml.*non-empty list/);
  bad('components:\n  - name: a\n    probe: { type: path, path: dev/x }\n    budget_ms: 5', /absolute path/);
  bad('components:\n  - name: a\n    probe: { type: tcp }\n    budget_ms: 5', /"path" or "process"/);
  bad('components:\n  - name: a\n    probe: { type: process }', /budget_ms/);
  bad('components:\n  - name: "a b"\n    probe: { type: process }\n    budget_ms: 5', /may only contain/);
  bad(
    'components:\n  - name: a\n    probe: { type: process }\n    budget_ms: 5\n    depends_on: [ghost]',
    /unknown component "ghost"/,
  );
  bad(
    'components:\n  - name: a\n    probe: { type: process }\n    budget_ms: 5\n  - name: a\n    probe: { type: process }\n    budget_ms: 5',
    /defined twice/,
  );
});

test('scenario: a stand-alone expect step applies to the preceding fault', () => {
  const system = parseSystemMap(SYSTEM, 'demo.system.yaml');
  const scenario = parseScenario(
    `
system: demo.system.yaml
steps:
  - fault: kill
    target: sensor_drv
  - expect:
      recovered_within_ms: 40
      controller_missed_deadlines_max: 3
`,
    'kill-sensor.scenario.yaml',
    system,
  );
  assert.equal(scenario.name, 'kill-sensor');
  assert.equal(scenario.baseline_ms, 1000);
  assert.deepEqual(scenario.steps, [
    { fault: { kind: 'kill', target: 'sensor_drv' }, expect: { recovered_within_ms: 40, missed_deadlines_max: 3 } },
  ]);
});

test('scenario: expectations default to the budget and deadline of the system map', () => {
  const system = parseSystemMap(SYSTEM, 'demo.system.yaml');
  const scenario = parseScenario('system: x\nsteps:\n  - fault: kill\n    target: controller\n', 'a.yaml', system);
  assert.deepEqual(scenario.steps[0]?.expect, { recovered_within_ms: 100, missed_deadlines_max: 5 });
});

test('scenario: rejects unknown faults, unknown targets and dangling expectations', () => {
  const system = parseSystemMap(SYSTEM, 'demo.system.yaml');
  const bad = (yaml: string, pattern: RegExp): void => {
    assert.throws(() => parseScenario(yaml, 'a.yaml', system), (err: unknown) => err instanceof ConfigError && pattern.test(err.message));
  };
  bad('system: x\nsteps:\n  - fault: explode\n    target: sensor_drv', /unknown fault "explode"/);
  bad('system: x\nsteps:\n  - fault: kill\n    target: nobody', /not a component/);
  bad('system: x\nsteps:\n  - expect: { recovered_within_ms: 5 }', /must follow a fault step/);
  bad('system: x\nsteps: []', /non-empty list/);
});

test('scenario: parses the parameters of every fault kind', () => {
  const system = parseSystemMap(SYSTEM, 'demo.system.yaml');
  const scenario = parseScenario(
    `
system: x
steps:
  - { fault: hang, target: sensor_drv, duration_ms: 200 }
  - { fault: cpu-starve, priority: 33, duration_ms: 50 }
  - { fault: slow-reply, target: sensor_drv, delay_ms: 20, count: 10 }
`,
    'a.yaml',
    system,
  );
  assert.deepEqual(scenario.steps.map((s) => s.fault), [
    { kind: 'hang', target: 'sensor_drv', duration_ms: 200 },
    { kind: 'cpu-starve', target: 'cpu', priority: 33, duration_ms: 50 },
    { kind: 'slow-reply', target: 'sensor_drv', delay_ms: 20, count: 10 },
  ]);
  const bad = (yaml: string, pattern: RegExp): void => {
    assert.throws(() => parseScenario(yaml, 'a.yaml', system), (err: unknown) => err instanceof ConfigError && pattern.test(err.message));
  };
  bad('system: x\nsteps:\n  - { fault: cpu-starve, priority: 40, duration_ms: 50 }', /priority: expected an integer in 1\.\.39/);
  bad('system: x\nsteps:\n  - { fault: cpu-starve, priority: 33, duration_ms: 500 }', /duration_ms: expected an integer in 1\.\.200/);
  bad('system: x\nsteps:\n  - { fault: hang, target: sensor_drv }', /duration_ms/);
  bad('system: x\nsteps:\n  - { fault: slow-reply, target: controller, delay_ms: 5, count: 5 }', /path probe/);
});
