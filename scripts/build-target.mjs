#!/usr/bin/env node
// Builds every target-side program with qcc.
//
//   node scripts/build-target.mjs [--arch x86_64|aarch64le]
//   node scripts/build-target.mjs --check     only verify that the toolchain works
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
  const args = { arch: 'x86_64', check: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--check') {
      args.check = true;
    } else if (argv[i] === '--arch') {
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

/** Asks qcc for its target list and checks that the wanted variant is there. */
function checkToolchain(arch) {
  const sdp = findSdp();
  const result = spawnSync(`${sdp.host}/usr/bin/${exe('qcc')}`, ['-V'], { env: qnxEnv(), encoding: 'utf8' });
  if (result.error) {
    throw result.error;
  }
  const listing = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const line = listing.split(/\r?\n/).find((l) => l.trim().split(/\s+/)[0]?.endsWith(`,${VARIANTS[arch]}`));
  if (!line) {
    throw new Error(`qcc has no ${VARIANTS[arch]} target; is the QNX SDP 8.0 installation complete?`);
  }
  const version = line.trim().split(',')[0];
  console.log(`QNX SDP found, qcc GCC ${version}, variant ${VARIANTS[arch]}`);
}

function main() {
  const { arch, check } = parseArgs(process.argv.slice(2));
  if (check) {
    checkToolchain(arch);
    return;
  }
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
