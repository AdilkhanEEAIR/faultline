import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCampaign, campaignActions, campaignPlan, runCampaign } from '../src/campaign.ts';
import { parseSystemMap } from '../src/config.ts';
import { LiveSession, type LiveEvent } from '../src/live.ts';
import { campaignToHtml } from '../src/report.ts';
import { SimAgent } from '../src/sim.ts';

const SYSTEM = parseSystemMap(
  `
name: demo
components:
  - name: sensor_drv
    probe: { type: path, path: /dev/faultline/sensor }
    budget_ms: 100
  - name: actuator_drv
    probe: { type: path, path: /dev/faultline/actuator }
    budget_ms: 100
  - name: controller
    probe: { type: process }
    budget_ms: 100
    depends_on: [sensor_drv, actuator_drv]
    deadline: { period_ms: 10, max_missed: 10 }
`,
  'demo.system.yaml',
);

test('campaign plan: kill every component, then hang every component', () => {
  assert.deepEqual(campaignPlan(SYSTEM, 150).map((f) => `${f.kind} ${f.target}`), [
    'kill sensor_drv', 'kill actuator_drv', 'kill controller',
    'hang sensor_drv', 'hang actuator_drv', 'hang controller',
  ]);
  assert.equal(campaignPlan(SYSTEM, 0).length, 3);
});

test('live session against the simulator: a kill is measured, logged and reported', async () => {
  const agent = new SimAgent();
  const session = new LiveSession(agent, SYSTEM, { mode: 'simulator', poll_ms: 20, settle_ms: 60 });
  const events: LiveEvent[] = [];
  session.subscribe((ev) => events.push(ev));
  try {
    await session.start();
    assert.deepEqual(session.snapshot().components.map((c) => [c.name, c.healthy]), [
      ['sensor_drv', true], ['actuator_drv', true], ['controller', true],
    ]);
    await new Promise((resolve) => setTimeout(resolve, 150)); // some baseline history

    const result = await session.inject(session.parseRequest({ kind: 'kill', target: 'sensor_drv' }));
    assert.equal(result.recovered, true);
    assert.ok(result.recovery_ms !== null && result.recovery_ms > 5 && result.recovery_ms < 100);
    assert.notEqual(result.new_pid, result.pid);
    assert.ok(result.deadline !== null && result.deadline.missed >= 1, 'the outage costs the loop at least one period');

    const snap = session.snapshot();
    assert.equal(snap.busy, null);
    assert.equal(snap.results.length, 1);
    assert.equal(snap.components.find((c) => c.name === 'sensor_drv')?.last_recovery_ms, result.recovery_ms);
    assert.deepEqual(snap.markers.map((m) => m.kind), ['fault', 'recovered']);
    assert.ok(snap.samples.length > 5);
    // The UI saw the component go down and come back.
    const statuses = events
      .filter((e) => e.type === 'components')
      .map((e) => e.components.find((c) => c.name === 'sensor_drv')?.status);
    assert.ok(statuses.includes('faulted'));
    assert.equal(statuses.at(-1), 'healthy');

    assert.throws(() => session.parseRequest({ kind: 'kill', target: 'nobody' }), /not a component/);
    assert.throws(() => session.parseRequest({ kind: 'cpu-starve', priority: 99, duration_ms: 10 }), /priority/);
  } finally {
    session.stop();
    agent.close();
  }
});

test('campaign against the simulator: matrix, blocked clients and summary', async () => {
  const agent = new SimAgent();
  try {
    const campaign = await runCampaign(agent, SYSTEM, { hang_ms: 60, baseline_ms: 40, settle_ms: 30, pause_ms: 10 });
    assert.equal(campaign.rows.length, 6);
    assert.deepEqual(campaign.components, ['sensor_drv', 'actuator_drv', 'controller']);
    assert.equal(campaign.summary.faults, 6);
    assert.equal(campaign.summary.recovered, 6);

    // Hanging a driver leaves its client, the control loop, blocked on it.
    const hangSensor = campaign.rows.find((r) => r.label.startsWith('hang sensor_drv'));
    assert.ok(hangSensor);
    assert.equal(hangSensor.cells.find((c) => c.component === 'sensor_drv')?.self, true);
    assert.notEqual(hangSensor.cells.find((c) => c.component === 'controller')?.impact, 'none');
    assert.equal(hangSensor.cells.find((c) => c.component === 'actuator_drv')?.impact, 'none');

    // The matrix can be rebuilt from the stored run, and renders stand-alone.
    assert.deepEqual(buildCampaign(SYSTEM, campaign.run).rows, campaign.rows);
    const html = campaignToHtml(campaign);
    assert.match(html, /Faulted component &times; affected component/);
    assert.doesNotMatch(html, /<script|<link|src=|https?:\/\//);
  } finally {
    agent.close();
  }
});

test('campaign: every failed row has a cell that says what was violated', async () => {
  // Same system, but the loop may lose only 2 periods per fault: a 60 ms hang
  // of anything the 10 ms loop needs, or of the loop itself, now fails.
  const strict = parseSystemMap(
    `
name: strict
components:
  - name: sensor_drv
    probe: { type: path, path: /dev/faultline/sensor }
    budget_ms: 100
  - name: controller
    probe: { type: process }
    budget_ms: 100
    depends_on: [sensor_drv]
    deadline: { period_ms: 10, max_missed: 2 }
`,
    'strict.system.yaml',
  );
  const agent = new SimAgent();
  try {
    const campaign = await runCampaign(agent, strict, { hang_ms: 60, baseline_ms: 40, settle_ms: 30, pause_ms: 10 });
    assert.equal(campaignActions(campaign), 'killed and then hung for 60 ms');

    // The loop is the faulted component: its own cell carries the violation.
    const hangLoop = campaign.rows.find((r) => r.label.startsWith('hang controller'));
    assert.ok(hangLoop);
    assert.equal(hangLoop.verdict, 'FAIL');
    const own = hangLoop.cells.find((c) => c.component === 'controller');
    assert.ok(own?.self);
    assert.equal(own.impact, 'major');
    assert.match(own.label, /^\d+\.\d ms, \d+ missed \(limit 2\)$/);
    assert.match(own.detail, /answered again .* deadline misses attributed to the fault \(limit 2\)/);

    // The loop is a bystander: the same wording, in its cell of that row.
    const hangDriver = campaign.rows.find((r) => r.label.startsWith('hang sensor_drv'));
    assert.match(hangDriver?.cells.find((c) => c.component === 'controller')?.label ?? '', /^\d+ missed \(limit 2\)$/);

    for (const row of campaign.rows) {
      const explained = row.cells.some((c) => c.impact === 'major' || c.impact === 'down');
      assert.equal(explained, row.verdict === 'FAIL', `row "${row.label}" (${row.verdict}) and its cells disagree`);
    }
    const html = campaignToHtml(campaign);
    assert.match(html, /Every component was killed and then hung for 60 ms in turn/);
    assert.match(html, /class="heat i-major self"[^>]*>\d+\.\d ms, \d+ missed \(limit 2\)</);
  } finally {
    agent.close();
  }
});
