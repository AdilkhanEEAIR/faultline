#!/usr/bin/env node
// Copies the built target binaries to a QNX 8.0 target over SSH and optionally
// runs a command there.
//
//   node scripts/deploy-target.mjs --target <ip> [--arch x86_64] [--start] [--run "<command>"]
//
// --start (re)starts the demo system and the agent: it stops a running
// supervisor (which takes its components down with it) and a running faultd,
// then launches new ones in the background.
//
// The target address always comes from --target or FAULTLINE_TARGET: targets
// usually get their address from DHCP, so it is never stored in the repository.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REMOTE_DIR = '/data/faultline';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** SSH options shared by ssh and scp. */
export function sshOptions() {
  // Host keys of throw-away targets live in a project-local, git-ignored file:
  // a rebuilt image gets new keys, and the user's own known_hosts stays untouched.
  const stateDir = path.join(repoRoot, '.faultline');
  mkdirSync(stateDir, { recursive: true });
  return [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=10',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', `UserKnownHostsFile=${path.join(stateDir, 'known_hosts')}`,
    // The Windows OpenSSH client fails against the QNX sshd with
    // "Corrupted MAC on input" when it negotiates an ETM/UMAC MAC.
    '-o', 'MACs=hmac-sha2-256',
    '-o', 'LogLevel=ERROR',
  ];
}

function run(cmd, args) {
  const result = spawnSync(cmd, args, { stdio: 'inherit' });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${cmd} exited with status ${result.status}`);
  }
}

function parseArgs(argv) {
  const args = {
    arch: 'x86_64',
    target: process.env.FAULTLINE_TARGET,
    user: 'root',
    run: null,
    start: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === '--start') {
      args.start = true;
      continue;
    }
    const value = argv[i + 1];
    if (key === '--target') args.target = value;
    else if (key === '--arch') args.arch = value;
    else if (key === '--user') args.user = value;
    else if (key === '--run') args.run = value;
    else throw new Error(`Unknown argument: ${key}`);
    i += 1;
  }
  if (!args.target) {
    throw new Error('Target address missing: pass --target <ip> or set FAULTLINE_TARGET.');
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = path.join(repoRoot, 'target', 'build', args.arch);
  if (!existsSync(outDir)) {
    throw new Error('No build output found. Run `node scripts/build-target.mjs` first.');
  }
  const binaries = readdirSync(outDir).filter((f) => !f.includes('.'));
  if (binaries.length === 0) {
    throw new Error('Build output directory is empty.');
  }

  const dest = `${args.user}@${args.target}`;
  const opts = sshOptions();
  const remoteBin = `${REMOTE_DIR}/bin`;
  const remoteStage = `${REMOTE_DIR}/stage`;
  run('ssh', [...opts, dest, `mkdir -p ${remoteBin} ${remoteStage} ${REMOTE_DIR}/log`]);
  // Relative local paths: scp would read a Windows drive letter as a host name.
  const relOut = path.relative(process.cwd(), outDir) || '.';
  run('scp', [...opts, '-q', ...binaries.map((b) => path.join(relOut, b)), `${dest}:${remoteStage}/`]);

  // A running executable cannot be overwritten on the target, so binaries are
  // staged first and installed only after the old processes are gone.
  const install = [
    `cd ${REMOTE_DIR}`,
    `cp ${binaries.map((b) => `stage/${b}`).join(' ')} bin/ || { echo "install failed: stop the running components first (--start does it)"; exit 1; }`,
    `chmod 755 ${binaries.map((b) => `bin/${b}`).join(' ')}`,
  ];
  if (args.start) {
    // Stopping the supervisor takes its components down with it.
    install.splice(1, 0, 'slay -f supervisor faultd >/dev/null 2>&1; sleep 1');
    // The subshells detach the daemons from the SSH session; without the
    // redirections sshd would keep the session open for as long as they run.
    install.push(
      '(bin/supervisor > log/supervisor.log 2>&1 < /dev/null &)',
      '(bin/faultd > log/faultd.log 2>&1 < /dev/null &)',
      'sleep 1',
      'cat log/supervisor.log log/faultd.log',
    );
  }
  run('ssh', [...opts, dest, install.join('; ')]);
  console.log(`deployed ${binaries.join(', ')} -> ${remoteBin}${args.start ? ' (demo system and agent restarted)' : ''}`);

  if (args.run) {
    run('ssh', [...opts, dest, args.run]);
  }
}

try {
  main();
} catch (err) {
  console.error(`deploy-target: ${err.message}`);
  process.exit(2);
}
