#!/usr/bin/env node
// Measures HOW the agent notices failures and recoveries on a target: through
// process-manager pulses (death / create / pathspace) or through its
// safety-net poll. It kills one component of the bundled demo system N times
// and tallies the `cause` of the probe events that reported "down" and "up".
//
//   node scripts/probe-causes.mjs --target <ip> [--count 20] [--component sensor_drv] [--port 7070]
//
// Needs the demo system and the agent running (faultline deploy).
import net from 'node:net';

const WATCHES = [
  'WATCH sensor_drv sensor_drv path /dev/faultline/sensor',
  'WATCH actuator_drv actuator_drv path /dev/faultline/actuator',
  'WATCH controller controller process',
];
const EVENT_CAUSES = new Set(['death', 'create', 'pathspace']);

function parseArgs(argv) {
  const args = { target: process.env.FAULTLINE_TARGET, port: 7070, count: 20, component: 'sensor_drv' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--target') args.target = argv[++i];
    else if (argv[i] === '--port') args.port = Number(argv[++i]);
    else if (argv[i] === '--count') args.count = Number(argv[++i]);
    else if (argv[i] === '--component') args.component = argv[++i];
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  if (!args.target) {
    throw new Error('Target address missing: pass --target <ip> or set FAULTLINE_TARGET.');
  }
  if (!WATCHES.some((w) => w.split(' ')[1] === args.component)) {
    throw new Error(`--component must be one of the demo components`);
  }
  return args;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const socket = net.createConnection({ host: args.target, port: args.port });
  socket.setNoDelay(true);
  socket.setEncoding('utf8');

  const messages = [];
  let waiter = null;
  let pending = '';
  socket.on('data', (chunk) => {
    pending += chunk;
    let nl;
    while ((nl = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      try {
        messages.push(JSON.parse(line));
      } catch {
        // not a protocol line
      }
      waiter?.();
    }
  });
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });

  /** Resolves with the first message from index `from` on that `accept`s. */
  const waitFor = async (from, accept, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = messages.slice(from).find(accept);
      if (hit) return hit;
      if (Date.now() > deadline) throw new Error('timed out waiting for the agent');
      await new Promise((resolve) => {
        waiter = resolve;
        setTimeout(resolve, 50);
      });
    }
  };

  for (const watch of WATCHES) {
    const from = messages.length;
    socket.write(`${watch}\n`);
    await waitFor(from, (m) => m.type === 'ok' || m.type === 'error', 5000);
  }

  const down = {};
  const up = {};
  const recoveries = [];
  for (let i = 0; i < args.count; i += 1) {
    await sleep(600); // let the system settle between faults
    const from = messages.length;
    socket.write(`FAULT kill ${args.component}\n`);
    const fault = await waitFor(from, (m) => m.type === 'fault' || m.type === 'error', 5000);
    if (fault.type === 'error') {
      throw new Error(`agent: ${fault.message}`);
    }
    const recovered = await waitFor(from, (m) => m.type === 'recovered' && m.id === fault.id, 10000);
    const probes = messages.slice(from).filter((m) => m.type === 'probe' && m.target === args.component);
    const firstDown = probes.find((p) => !p.healthy);
    const firstUp = probes.find((p) => p.healthy);
    const d = firstDown?.cause ?? 'none';
    const u = firstUp?.cause ?? 'none';
    down[d] = (down[d] ?? 0) + 1;
    up[u] = (up[u] ?? 0) + 1;
    recoveries.push(recovered.recovery_ns / 1e6);
    console.log(
      `${String(i + 1).padStart(2)}  down seen by ${d.padEnd(9)} +${firstDown ? ((firstDown.t - fault.t) / 1e6).toFixed(3) : '?'} ms` +
        `   up seen by ${u.padEnd(9)} +${(recovered.recovery_ns / 1e6).toFixed(3)} ms`,
    );
  }
  socket.end();

  const share = (tally) => {
    const events = Object.entries(tally).reduce((n, [cause, count]) => n + (EVENT_CAUSES.has(cause) ? count : 0), 0);
    return `${events} of ${args.count} by process-manager events, ${args.count - events} by poll  ${JSON.stringify(tally)}`;
  };
  recoveries.sort((a, b) => a - b);
  console.log(`\n"down" detections: ${share(down)}`);
  console.log(`"up" detections:   ${share(up)}`);
  console.log(
    `recovery_ms: min ${recoveries[0].toFixed(1)}  median ${recoveries[Math.floor(recoveries.length / 2)].toFixed(1)}  max ${recoveries.at(-1).toFixed(1)}`,
  );
}

main().catch((err) => {
  console.error(`probe-causes: ${err.message}`);
  process.exit(2);
});
