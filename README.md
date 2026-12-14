# FaultLine

**Prove your QNX system survives a driver crash - with numbers.**

FaultLine is a fault-injection and recovery-verification tool for QNX 8.0
systems. It deliberately breaks a running QNX system, measures how it recovers
on the target's own clock, and reports whether each component met its recovery
budget. The exit code makes it usable in CI.

QNX's central promise is microkernel fault isolation: a crashed user-space
driver can be restarted without taking the system down. Teams usually *assume*
that this works for their system. FaultLine *tests* it.

> Work in progress. [docs/STATUS.md](docs/STATUS.md) lists what is verified on a
> real QNX 8.0 target today and what is still to come (dashboard, more fault
> types, campaign mode).

## What is in the box

| Part | Where | What it does |
|------|-------|--------------|
| Agent `faultd` | `target/faultd` | Runs on the QNX target, injects faults, watches component health through process-manager pulses, timestamps everything on the target. |
| Demo system | `target/demo` | Two resource managers, a 100 Hz control loop and a supervisor: something realistic to break out of the box. |
| CLI `faultline` | `host/cli`, `host/core` | Runs scenarios from the host, computes verdicts, writes JSON / HTML / JUnit reports. |
| System maps and scenarios | `examples` | YAML descriptions of a system and of the faults to inject. FaultLine works on any QNX system you describe this way. |

## Requirements

- **QNX SDP 8.0** on the host (toolchain `qcc`, GCC 12.2.0), installed in
  `~/qnx800` or pointed to by the `QNX_SDP_DIR` environment variable
- **Node.js 22.18 or newer**
- A **QNX 8.0 target** reachable over SSH as `root`, with a writable `/data`

Tested configuration: QNX 8.0.0 x86_64 virtual machine built with `mkqnximage`,
running in VirtualBox on a Windows 11 host. The tools are target-agnostic (they
talk to any QNX 8.0 target by address); other targets have not been tested yet.

## Quick start

```
npm install
npm run build

npx faultline deploy --target <target-ip>   # cross-compile with qcc, copy, start demo system + agent
npx faultline doctor --target <target-ip>   # check toolchain, target, agent, timer precision
npx faultline run examples/kill-sensor.scenario.yaml --target <target-ip>
```

The scripts set up the QNX toolchain environment themselves; there is no need
to source `qnxsdp-env` first. Output of a real run on the tested configuration:

```
FaultLine 0.1.0: scenario "kill-sensor" on system "demo"
step 1/1: kill sensor_drv
  inject kill -> sensor_drv
  PASS  recovered_within_ms: sensor_drv healthy again 21.678 ms after the fault (budget 100 ms)
  PASS  missed_deadlines_max: 4 missed in 525.158 ms, 2.1 expected from the baseline (4 in 995.275 ms): 2 attributed to the fault (max 10)

  #  fault  target      recovery  budget  excess misses  verdict
  -  -----  ----------  --------  ------  -------------  -------
  1  kill   sensor_drv  21.7 ms   100 ms  2 (of 4)       PASS

Result: PASS (1/1 steps met their budgets) on QNX 8.0.0
Reports: reports/kill-sensor.json  reports/kill-sensor.html  reports/kill-sensor.junit.xml
```

Exit codes: `0` all budgets met, `1` at least one budget violated, `2` tool error.

These numbers come from a virtual machine with coarse timers. They show that
the measurement works; they are not hard real-time figures.

## Describing your own system

```yaml
# my.system.yaml
name: my-system
components:
  - name: my_driver
    probe: { type: path, path: /dev/my_driver }   # healthy when the resource manager answers
    budget_ms: 50                                  # must be back within 50 ms
  - name: my_app
    probe: { type: process }                       # healthy when the process exists
    budget_ms: 200
    depends_on: [my_driver]
```

```yaml
# kill-driver.scenario.yaml
system: my.system.yaml
steps:
  - fault: kill
    target: my_driver
```

See [examples/](examples) for the demo system map, a template and a scenario.

## How FaultLine uses QNX

| Mechanism | File | Function |
|-----------|------|----------|
| Resource manager framework (`dispatch_create`, `iofunc_func_init`, `resmgr_attach`, `dispatch_block`) | `target/demo/sensor_drv.c`, `target/demo/actuator_drv.c` | `main`, `io_read`, `io_write`, `io_devctl` |
| Timer pulses for a periodic loop (`timer_create` + `SIGEV_PULSE_INIT`, `MsgReceivePulse`) | `target/demo/controller.c` | `main` |
| Kernel timeouts on message passing (`TimerTimeout`) | `target/demo/controller.c`, `target/faultd/probes.c` | `bound_next_call`, `eval_path` |
| Process-manager events as pulses (`procmgr_event_notify_add`, `MsgRegisterEvent`, `PROCMGR_EVENT_PROCESS_DEATH` / `_PROCESS_CREATE` / `_PATHSPACE`) | `target/demo/supervisor.c`, `target/faultd/probes.c` | `main`, `subscribe`, `monitor` |
| Pulse priorities to order events before polls | `target/faultd/probes.c` | `subscribe`, `probes_start` |
| Server identity of a connection (`ConnectServerInfo`) | `target/faultd/probes.c` | `eval_path` |
| Process filesystem (`/proc/<pid>/ctl`, `DCMD_PROC_TIDSTATUS`, `/proc/<pid>/exefile`) | `target/faultd/procs.c` | `procs_threads`, `procs_name` |
| Shared memory objects for lock-free status (`shm_open`, `/dev/shmem`) | `target/common/fl_status.c` | `fl_status_map_rw`, `fl_ctrl_snapshot` |
| Explicit scheduling of spawned children (`posix_spawnattr_setschedparam`) | `target/demo/supervisor.c` | `spawn_child` |
| Cross-toolchain `qcc -Vgcc_ntox86_64` | `target/Makefile`, `scripts/build-target.mjs` | - |

The wire protocol between the host and the agent, with a recorded session, is
in [docs/PROTOCOL.md](docs/PROTOCOL.md). Design decisions are logged in
[docs/DECISIONS.md](docs/DECISIONS.md).

## Development

```
npm run typecheck    # TypeScript, strict
npm run lint
npm test             # unit tests of the host core
node scripts/build-target.mjs    # target build only (-Wall -Wextra -Werror)
```

## Licence

Apache-2.0, see [LICENSE](LICENSE).
