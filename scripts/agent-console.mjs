#!/usr/bin/env node
// Minimal raw TCP client for the faultd agent: sends protocol lines and prints
// everything the agent answers. Useful for checking a target by hand.
//
//   node scripts/agent-console.mjs --target <ip> [--port 7070] [--wait <ms>] "<line>" ["<line>" ...]
//
// Each line is sent 150 ms after the previous one; the connection stays open
// for --wait ms (default 1000) after the last line to collect events.
import net from 'node:net';

function parseArgs(argv) {
  const args = { target: process.env.FAULTLINE_TARGET, port: 7070, wait: 1000, lines: [] };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--target') args.target = argv[++i];
    else if (argv[i] === '--port') args.port = Number(argv[++i]);
    else if (argv[i] === '--wait') args.wait = Number(argv[++i]);
    else args.lines.push(argv[i]);
  }
  if (!args.target) {
    throw new Error('Target address missing: pass --target <ip> or set FAULTLINE_TARGET.');
  }
  if (args.lines.length === 0) {
    throw new Error('Nothing to send. Example: agent-console.mjs --target <ip> HELLO');
  }
  return args;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const socket = net.createConnection({ host: args.target, port: args.port });
  socket.setNoDelay(true);
  socket.setEncoding('utf8');

  let pending = '';
  socket.on('data', (chunk) => {
    pending += chunk;
    let nl;
    while ((nl = pending.indexOf('\n')) !== -1) {
      console.log(`< ${pending.slice(0, nl)}`);
      pending = pending.slice(nl + 1);
    }
  });

  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  for (const line of args.lines) {
    console.log(`> ${line}`);
    socket.write(`${line}\n`);
    await sleep(150);
  }
  await sleep(args.wait);
  socket.end();
}

main().catch((err) => {
  console.error(`agent-console: ${err.message}`);
  process.exit(2);
});
