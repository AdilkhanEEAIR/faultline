#!/usr/bin/env node
// Copies files to a directory on the target over SSH (created if missing) and
// makes them executable.
//
//   node scripts/target-copy.mjs --target <ip> --to /data/codelab <file> [<file> ...]
import path from 'node:path';
import { requireTarget, run, sshOptions } from './ssh.mjs';

try {
  const argv = process.argv.slice(2);
  let target;
  let to;
  let user = 'root';
  const files = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--target') target = argv[++i];
    else if (argv[i] === '--to') to = argv[++i];
    else if (argv[i] === '--user') user = argv[++i];
    else files.push(argv[i]);
  }
  if (!to || !to.startsWith('/') || files.length === 0) {
    throw new Error('usage: target-copy.mjs --target <ip> --to <absolute remote dir> <file> [<file> ...]');
  }
  const dest = `${user}@${requireTarget(target)}`;
  const opts = sshOptions();
  run('ssh', [...opts, dest, `mkdir -p ${to}`]);
  // Relative local paths: scp would read a Windows drive letter as a host name.
  run('scp', [...opts, '-q', ...files.map((f) => path.relative(process.cwd(), path.resolve(f))), `${dest}:${to}/`]);
  run('ssh', [...opts, dest, `chmod 755 ${files.map((f) => `${to}/${path.basename(f)}`).join(' ')}`]);
  console.log(`copied ${files.map((f) => path.basename(f)).join(', ')} -> ${to}`);
} catch (err) {
  console.error(`target-copy: ${err.message}`);
  process.exit(2);
}
