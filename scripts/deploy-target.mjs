#!/usr/bin/env node
// Copies the built target binaries to a QNX 8.0 target over SSH and optionally
// runs a command there.
//
//   node scripts/deploy-target.mjs --target <ip> [--arch x86_64] [--start] [--period <ms>] [--run "<command>"]
//
// --start (re)starts the demo system and the agent: it stops a running
// supervisor (which takes its components down with it) and a running faultd,
// then launches new ones in the background.
//
// The target address always comes from --target or FAULTLINE_TARGET: targets
// usually get their address from DHCP, so it is never stored in the repository.
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { REMOTE_DIR, repoRoot, requireTarget, run, sshOptions } from './ssh.mjs';

function parseArgs(argv) {
  const args = {
    arch: 'x86_64',
    target: undefined,
    user: 'root',
    run: null,
    start: false,
    period: null,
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
    else if (key === '--period') args.period = value;
    else throw new Error(`Unknown argument: ${key}`);
    i += 1;
  }
  if (args.period !== null && !/^[1-9][0-9]{0,2}$/.test(args.period)) {
    throw new Error('--period must be a whole number of milliseconds, 1..999');
  }
  args.target = requireTarget(args.target);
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
      `(bin/supervisor${args.period === null ? '' : ` -P ${args.period}`} > log/supervisor.log 2>&1 < /dev/null &)`,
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
