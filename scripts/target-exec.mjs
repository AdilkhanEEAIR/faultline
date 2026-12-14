#!/usr/bin/env node
// Runs one shell command on the target over SSH, in the FaultLine directory.
//
//   node scripts/target-exec.mjs --target <ip> [--user root] "<command>"
import { spawnSync } from 'node:child_process';
import { REMOTE_DIR, requireTarget, sshOptions } from './ssh.mjs';

function main() {
  const argv = process.argv.slice(2);
  let target;
  let user = 'root';
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--target') target = argv[++i];
    else if (argv[i] === '--user') user = argv[++i];
    else rest.push(argv[i]);
  }
  if (rest.length !== 1) {
    throw new Error('Usage: target-exec.mjs --target <ip> "<command>"');
  }
  const dest = `${user}@${requireTarget(target)}`;
  const result = spawnSync('ssh', [...sshOptions(), dest, `cd ${REMOTE_DIR} 2>/dev/null; ${rest[0]}`], {
    stdio: 'inherit',
  });
  if (result.error) {
    throw result.error;
  }
  process.exit(result.status ?? 2);
}

try {
  main();
} catch (err) {
  console.error(`target-exec: ${err.message}`);
  process.exit(2);
}
