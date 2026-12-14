#!/usr/bin/env node
// Runs qcc with the QNX toolchain environment set up, so that a single source
// file can be cross-compiled without sourcing qnxsdp-env first.
//
//   node scripts/qcc.mjs -Vgcc_ntox86_64 -Wall -o target/build/codelab/mydrv examples/codelab/mydrv.c
//
// The directory of the -o output is created if it does not exist.
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { exe, findSdp, qnxEnv } from './qnx-env.mjs';

try {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    throw new Error('usage: qcc.mjs <qcc arguments>');
  }
  const out = args.indexOf('-o');
  if (out !== -1 && args[out + 1] !== undefined) {
    mkdirSync(path.dirname(args[out + 1]), { recursive: true });
  }
  const result = spawnSync(`${findSdp().host}/usr/bin/${exe('qcc')}`, args, { env: qnxEnv(), stdio: 'inherit' });
  if (result.error) {
    throw result.error;
  }
  process.exit(result.status ?? 2);
} catch (err) {
  console.error(`qcc: ${err.message}`);
  process.exit(2);
}
