# Status

Last updated: 2026-12-14 (Stages 0, 1 and 2 verified on the target; Stage 3 next).

## Read this first: timer precision of the test VM

The test VM runs in VirtualBox **on top of Hyper-V** (VBox.log: "VT-x is not
available", fallback to the Windows Hypervisor Platform). In that mode guest
timer interrupts are delivered coarsely, which was measured on the target with
`fljitter` (10 ms periodic pulse, priority 30, 300 samples):

```
fljitter: period_us=10000 samples=300 prio=30 clock_period_us=1000 elapsed_ms=3012
  pulse lateness_us: min=823 p50=1630 p90=12422 p99=19916 max=20147 avg=4498
  pulses later than one period: 66 of 300
```

Consequences:

- The 100 Hz demo controller misses 2-10 % of its periods **with no fault
  injected** (it varies from run to run). The Stage 1 acceptance item "zero
  misses when idle" is therefore **not met on this VM**; everything else in
  Stage 1 is met. The cause is the platform timer, not the demo code: the same
  lateness shows up in `fljitter`, which does no I/O at all.
- A thread that keeps a virtual CPU busy makes guest time nearly stop on this
  VM (a low-priority busy loop stalled SSH and the controller for minutes and
  the VM had to be restarted). The `cpu-starve` fault (Stage 5) must be designed
  and tested with very short, bounded bursts here.
- Cross-CPU wake-ups and `/proc` reads are slow on this VM too (a full scan of
  `/proc` took about 160 ms). The agent therefore reacts to process-manager
  pulses and avoids scanning; a recovery measured here (roughly 10-45 ms for a
  killed driver) is dominated by the VM, not by QNX or the demo code.
- Plan: FaultLine measures a **baseline** before each fault and reports misses
  in excess of it, and `faultline doctor` runs `fljitter` and warns when the
  target's timer is too coarse for the configured deadlines.

**Decision for the owner:** turning Hyper-V off on the Windows host (so that
VirtualBox uses VT-x directly) should give precise guest timers and clean demo
numbers. It is a host-wide setting that needs a reboot and affects WSL2 /
Docker, so it has not been touched.

## Verified on the target

Target used for every check below: QNX 8.0.0 x86_64 virtual machine built with
`mkqnximage`, running in VirtualBox on a Windows 11 host. Timing on a VM is
virtualized; numbers are not hard real-time figures.

| Stage | What | Result |
|-------|------|--------|
| 0 | `hello` cross-compiled on Windows with `qcc -Vgcc_ntox86_64` (GCC 12.2.0), copied over SSH, executed on the target | pass |
| 1 | `sensor_drv` and `actuator_drv` resource managers serve `/dev/faultline/*` | pass |
| 1 | `controller` runs its 100 Hz pulse-driven loop and publishes counters | pass |
| 1 | `supervisor` restarts a killed driver; the controller keeps running | pass (restart in 0.9-4 ms after the death pulse) |
| 1 | zero deadline misses when idle | **not met on this VM** (see above) |
| 2 | `faultd` answers `HELLO`, `PING`, `WATCH`, `LIST`, `STATS` over TCP from the Windows host | pass |
| 2 | `FAULT kill sensor_drv` from a raw TCP client returns the fault event, the unhealthy probe, the healthy probe and a measured recovery time | pass (recorded session in [PROTOCOL.md](PROTOCOL.md)) |
| 2 | probes are driven by process-manager pulses (`death`, `create`, `pathspace`), with polling only as a safety net | pass |

### Stage 0 evidence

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

### Stage 1 evidence

Started with `node scripts/deploy-target.mjs --target <ip> --start`, then on the
target (working directory `/data/faultline`):

```
$ head -3 /dev/faultline/sensor
seq=2218 value=-320 t_ns=55542943536
seq=2219 value=-310 t_ns=55543223507
seq=2220 value=-300 t_ns=55543252880
$ cat /dev/faultline/actuator
writes=2219 last=145 t_ns=55548172899
$ bin/flstat   # before
controller: pid=712732 generation=1 uptime_ms=23175
  cycles=2220 missed=103 io_errors=0 last_errno=0
  latency_us last=5367 max=13537  last_cycle_age_ms=0
  sensor_seq=2222 sensor_value=-280 command=140
supervisor: pid=696346
  sensor_drv    pid=708632   restarts=0   last_restart_us=0
  actuator_drv  pid=712731   restarts=0   last_restart_us=0
  controller    pid=712732   restarts=0   last_restart_us=0
$ slay -s KILL sensor_drv; sleep 1; bin/flstat
controller: pid=712732 generation=1 uptime_ms=24233
  cycles=2322 missed=107 io_errors=1 last_errno=9
  latency_us last=6559 max=13537  last_cycle_age_ms=6
  sensor_seq=99 sensor_value=490 command=-245
supervisor: pid=696346
  sensor_drv    pid=835613   restarts=1   last_restart_us=916
  actuator_drv  pid=712731   restarts=0   last_restart_us=0
  controller    pid=712732   restarts=0   last_restart_us=0
$ tail -1 log/supervisor.log
supervisor: [55569.897 ms] sensor_drv pid 708632 killed by signal 9; restarted as pid 835613 in 0.917 ms
$ pidin (demo processes)
     pid tid name               prio STATE          Blocked
  696346   1 supervisor          40f RECEIVE        1
  712731   1 actuator_drv        30r RECEIVE        1
  712732   1 controller          30f RECEIVE        1
  835613   1 sensor_drv          30r RECEIVE        1
```

Reading the kill: the driver died, the supervisor received the process-death
pulse and spawned a replacement 0.9 ms later, the controller saw one failed
cycle (`EBADF` on the dead connection), reopened the device and carried on with
the new driver instance (its sequence numbers restart from zero). The
`missed` counter also contains the VM's baseline misses described above.

## In progress

- Stage 3 - host CLI (`doctor`, `deploy`, `run`), reports, exit codes, unit tests.

## Blocked

- Nothing.

## Next step

- TypeScript workspace under `host/`: protocol client, scenario runner with
  baseline-aware verdicts, JSON / HTML / JUnit reports, then
  `faultline run examples/kill-sensor.scenario.yaml --target <ip>`.
- Later stages to keep in mind: a heartbeat probe for the controller (a stopped
  process still "exists"), and very short bounded bursts for `cpu-starve`.

## Findings about this install

- The High Availability Manager is not part of this SDP / target image
  (no `ham` binary, no `<ha/ham.h>`), so FaultLine does not use or claim it.
- `<sys/iofunc.h>` must be included before `<sys/dispatch.h>` in a resource
  manager, otherwise the OCB type stays `void`.
- A running executable cannot be overwritten on the target; the deploy script
  stages binaries and installs them after stopping the old processes.
- With `SIGEV_MAKE_UPDATEABLE`, `PROCMGR_EVENT_PROCESS_CREATE` pulses carry the
  pid of the new process as well.
- QNX 8 requires `MsgRegisterEvent()` for the event passed to
  `procmgr_event_notify_add()`; with `SIGEV_MAKE_UPDATEABLE` the pulse value
  carries the pid of the dead process.

## Only the owner can do these

- Decide whether to turn Hyper-V off on the host for precise VM timing (above).
- Create the public GitHub repository and push (nothing has been pushed).
- Record the demo video (under 3 minutes) and upload it to YouTube.
- Fill in and submit the Devpost page (category: Developer Tooling & Host Tools).
- Ask the organizers whether a `mkqnximage` VirtualBox VM is an accepted target.
- Check the exact requirements for the codelab bonus on the rules page.
- Confirm the commit author e-mail before the first push: this repository is
  configured locally to use a GitHub no-reply address so that no personal
  address ends up in the public history.
