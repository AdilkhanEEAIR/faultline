# Status

Last updated: 2026-12-14 (Stage 0 complete, Stage 1 in progress).

## Verified on the target

Target used for every check below: QNX 8.0.0 x86_64 virtual machine built with
`mkqnximage`, running in VirtualBox on a Windows 11 host. Timing on a VM is
virtualized; numbers are not hard real-time figures.

| Stage | What | Evidence |
|-------|------|----------|
| 0 | `hello` cross-compiled on Windows with `qcc -Vgcc_ntox86_64` (GCC 12.2.0), copied over SSH, executed on the target | output below |

```
$ node scripts/build-target.mjs
qcc -Vgcc_ntox86_64 -std=c11 -D_QNX_SOURCE -O2 -g -Wall -Wextra -Werror -Icommon -o build/x86_64/hello hello/hello.c
target build OK -> target/build/x86_64

$ node scripts/deploy-target.mjs --target <ip> --run "/data/faultline/bin/hello; uname -a"
deployed hello -> /data/faultline/bin
FaultLine toolchain check: hello from QNX 8.0.0 (x86pc)
compiled against _NTO_VERSION=800, monotonic clock=599.632643967 s
QNX noname 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64
```

## In progress

- Stage 1 - demo system: `sensor_drv`, `actuator_drv`, `controller`, `supervisor`.

## Blocked

- Nothing.

## Next step

- Finish Stage 1 and run its acceptance check on the target (samples from
  `/dev/faultline/sensor`, zero deadline misses when idle, automatic restart
  after `slay sensor_drv`).

## Findings about this install

- The High Availability Manager is not part of this SDP / target image
  (no `ham` binary, no `<ha/ham.h>`), so FaultLine does not use or claim it.

## Only the owner can do these

- Create the public GitHub repository and push (nothing has been pushed).
- Record the demo video (under 3 minutes) and upload it to YouTube.
- Fill in and submit the Devpost page (category: Developer Tooling & Host Tools).
- Ask the organizers whether a `mkqnximage` VirtualBox VM is an accepted target.
- Check the exact requirements for the codelab bonus on the rules page.
- Confirm the commit author e-mail before the first push: this repository is
  configured locally to use a GitHub no-reply address so that no personal
  address ends up in the public history.
