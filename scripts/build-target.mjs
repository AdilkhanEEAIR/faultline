#!/usr/bin/env node
// Builds every target-side program with qcc.
//
//   node scripts/build-target.mjs [--arch x86_64|aarch64le]
//
// Sets up the QNX toolchain environment itself (see qnx-env.mjs) and creates
// the output directory, because the Windows-hosted SDP ships a make without a
// POSIX shell and the Makefile therefore contains compiler calls only.
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exe, findSdp, qnxEnv } from './qnx-env.mjs';

const VARIANTS = {
  x86_64: 'gcc_ntox86_64',
  aarch64le: 'gcc_ntoaarch64le',
};

function parseArgs(argv) {
  const args = { arch: 'x86_64' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--arch') {
      args.arch = argv[i + 1];
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  if (!VARIANTS[args.arch]) {
    throw new Error(`Unsupported --arch ${args.arch} (expected ${Object.keys(VARIANTS).join(' | ')})`);
  }
  return args;
}

function main() {
  const { arch } = parseArgs(process.argv.slice(2));
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const targetDir = path.join(repoRoot, 'target');
  const outRel = `build/${arch}`;
  mkdirSync(path.join(targetDir, outRel), { recursive: true });

  const sdp = findSdp();
  const make = `${sdp.host}/usr/bin/${exe('make')}`;
  const result = spawnSync(
    make,
    // --no-print-directory keeps absolute host paths out of build logs.
    ['--no-print-directory', '-C', targetDir, `ARCH=${arch}`, `QCC_VARIANT=${VARIANTS[arch]}`, `OUT=${outRel}`],
    { env: qnxEnv(), stdio: 'inherit' },
  );
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 2);
  }
  console.log(`target build OK -> target/${outRel}`);
}

try {
  main();
} catch (err) {
  console.error(`build-target: ${err.message}`);
  process.exit(2);
}
