// SSH helpers shared by the deploy and exec scripts.
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Installation directory on the target (/data is the writable area). */
export const REMOTE_DIR = '/data/faultline';

/** Options shared by ssh and scp. */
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

/** Runs a command and throws unless it exits with status 0. */
export function run(cmd, args) {
  const result = spawnSync(cmd, args, { stdio: 'inherit' });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${cmd} exited with status ${result.status}`);
  }
}

/** The target address always comes from the caller, never from the repository. */
export function requireTarget(value) {
  const target = value ?? process.env.FAULTLINE_TARGET;
  if (!target) {
    throw new Error('Target address missing: pass --target <ip> or set FAULTLINE_TARGET.');
  }
  return target;
}
