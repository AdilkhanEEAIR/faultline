# FaultLine

**Prove your QNX system survives a driver crash - with numbers.**

FaultLine is a fault-injection and recovery-verification tool for QNX 8.0
systems. It deliberately breaks a running QNX system, measures how it recovers
on the target's own clock, and reports whether each component met its recovery
budget.

> Work in progress. See [docs/STATUS.md](docs/STATUS.md) for what is verified on
> a real QNX 8.0 target today.

## Requirements

- QNX SDP 8.0 (toolchain `qcc`, GCC 12.2.0) on the host, installed in `~/qnx800`
  or pointed to by `QNX_SDP_DIR`
- Node.js 22 or newer
- A QNX 8.0 target reachable over SSH as `root` (tested: x86_64 virtual machine
  built with `mkqnximage`, VirtualBox, Windows 11 host)

## Build and run the toolchain check

```
node scripts/build-target.mjs
node scripts/deploy-target.mjs --target <target-ip> --run "/data/faultline/bin/hello"
```

The scripts set up the QNX toolchain environment themselves; there is no need to
source `qnxsdp-env` first.

## Licence

Apache-2.0, see [LICENSE](LICENSE).
