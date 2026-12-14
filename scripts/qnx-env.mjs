// Locates the QNX Software Development Platform on the host and builds the
// environment the cross-toolchain needs, so nobody has to source
// qnxsdp-env.{bat,sh} before running the FaultLine build scripts.
//
// Lookup order for the SDP root:
//   1. QNX_SDP_DIR            explicit override for this project
//   2. QNX_HOST + QNX_TARGET  an already sourced qnxsdp-env
//   3. ~/qnx800               default install location of QNX SDP 8.0
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const HOST_DIRS = {
  win32: 'host/win64/x86_64',
  linux: 'host/linux/x86_64',
  darwin: 'host/darwin/x86_64',
};

const toPosix = (p) => p.replace(/\\/g, '/');

function sdpRootFrom(dir) {
  const hostRel = HOST_DIRS[process.platform];
  if (!hostRel) {
    throw new Error(`Unsupported host platform: ${process.platform}`);
  }
  const root = toPosix(path.resolve(dir));
  const host = `${root}/${hostRel}`;
  const target = `${root}/target/qnx`;
  if (!existsSync(host) || !existsSync(target)) {
    return null;
  }
  return { root, host, target };
}

/** Returns { root, host, target } or throws with instructions. */
export function findSdp() {
  if (process.env.QNX_SDP_DIR) {
    const sdp = sdpRootFrom(process.env.QNX_SDP_DIR);
    if (!sdp) {
      throw new Error('QNX_SDP_DIR is set but does not look like a QNX SDP 8.0 root.');
    }
    return sdp;
  }
  if (process.env.QNX_HOST && process.env.QNX_TARGET) {
    return {
      root: toPosix(process.env.QNX_BASE ?? path.resolve(process.env.QNX_TARGET, '../..')),
      host: toPosix(process.env.QNX_HOST),
      target: toPosix(process.env.QNX_TARGET),
    };
  }
  const sdp = sdpRootFrom(path.join(homedir(), 'qnx800'));
  if (!sdp) {
    throw new Error(
      'QNX SDP 8.0 not found. Install it to ~/qnx800 or set QNX_SDP_DIR to its root directory.',
    );
  }
  return sdp;
}

/** Environment for spawning qcc / make, equivalent to sourcing qnxsdp-env. */
export function qnxEnv(baseEnv = process.env) {
  const sdp = findSdp();
  const config = baseEnv.QNX_CONFIGURATION ?? path.join(homedir(), '.qnx');
  // Windows keeps the search path under "Path"; reuse whichever key exists so
  // the child does not end up with two conflicting variables.
  const pathKey = Object.keys(baseEnv).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const toolDirs = [`${sdp.host}/usr/bin`, `${sdp.root}/host/common/bin`];
  return {
    ...baseEnv,
    QNX_BASE: sdp.root,
    QNX_HOST: sdp.host,
    QNX_TARGET: sdp.target,
    QNX_CONFIGURATION: config,
    QNX_CONFIGURATION_EXCLUSIVE: baseEnv.QNX_CONFIGURATION_EXCLUSIVE ?? config,
    MAKEFLAGS: `-I${sdp.target}/usr/include`,
    [pathKey]: [...toolDirs, baseEnv[pathKey] ?? ''].join(path.delimiter),
  };
}

export const exe = (name) => (process.platform === 'win32' ? `${name}.exe` : name);
