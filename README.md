# FaultLine

FaultLine injects faults into a running QNX 8.0 system (kill, hang, CPU
starvation, slow driver replies), measures on the target's own clock how long
each component takes to recover, and exits non-zero when a component misses its
recovery budget.

![FaultLine dashboard after killing one driver and hanging another on a QNX 8.0 target](docs/img/dashboard-live.png)

## Quick start

Needed on the host: QNX SDP 8.0 (in `~/qnx800`, or anywhere with `QNX_SDP_DIR`
pointing to it), Node.js 22.18 or newer, `ssh` and `scp`. Needed as a target: a
QNX 8.0 system reachable over SSH as `root` (a `mkqnximage` virtual machine is enough), with a writable `/data`.

```
git clone https://github.com/AdilkhanEEAIR/faultline.git
cd faultline
npm install
npm run build

npx faultline deploy --target <target-ip>
npx faultline doctor --target <target-ip>
npx faultline run examples/kill-sensor.scenario.yaml --target <target-ip>
npx faultline serve --target <target-ip>
```

`<target-ip>` is the address of the target (for a `mkqnximage` VM:
`mkqnximage --getip`); `FAULTLINE_TARGET` can be set instead of `--target`.
`deploy` cross-compiles the target programs with `qcc`, copies them to
`/data/faultline` and starts them. `run` kills the demo sensor driver and
checks its recovery. Recorded on the tested configuration:

```
FaultLine 0.1.0: scenario "kill-sensor" on system "demo"
step 1/1: kill sensor_drv
  PASS  recovered_within_ms: sensor_drv healthy again 40.93 ms after the fault (budget 100 ms)
  PASS  missed_deadlines_max: 1 missed in 547.013 ms, 0 expected from the baseline (0 in 995.961 ms): 1 attributed to the fault (max 2)

  #  fault  target      recovery  budget  excess misses  verdict
  -  -----  ----------  --------  ------  -------------  -------
  1  kill   sensor_drv  40.9 ms   100 ms  1 (of 1)       PASS

Result: PASS (1/1 steps met their budgets) on QNX 8.0.0
Reports: reports/kill-sensor.json  reports/kill-sensor.html  reports/kill-sensor.junit.xml
```

Exit codes: `0` all budgets met, `1` at least one violated, `2` tool error.
`serve` opens the dashboard shown above on `http://127.0.0.1:8080/`.

## QNX version, target, toolchain

| | |
|---|---|
| QNX version | QNX OS 8.0.0, built with QNX SDP 8.0 (the non-commercial licence is sufficient) |
| Target | QNX OS 8.0 virtual machine, x86_64, built with QNX's own image tool `mkqnximage`. No physical hardware is needed. Tested with `mkqnximage --type=vbox` (VirtualBox 7.2, Windows 11 host). `mkqnximage --type=qemu` builds the same system for QEMU on a Linux host; that image has not been run here |
| Toolchain | `qcc -Vgcc_ntox86_64` (GCC 12.2.0), C11, `-Wall -Wextra -Werror`, no third-party C code |
| Build | Target: `node scripts/build-target.mjs` (drives `target/Makefile`; sets up the SDP environment itself, `qnxsdp-env` need not be sourced). Host: `npm run build` |
| Run | `faultline deploy` installs to `/data/faultline/bin` and starts `supervisor` (demo system) and `faultd` (agent, TCP port 7070) as root. Everything else runs on the host through the `faultline` CLI |
| Not tested | aarch64 (`node scripts/build-target.mjs --arch aarch64le`), physical hardware. The tools only need the target's address, but neither has been run |

FaultLine was developed and measured entirely on a virtual target. The VM runs the real QNX 8.0 kernel and the real target binaries: faults are injected into live QNX processes, and recovery is timed on the guest's own `CLOCK_MONOTONIC`. Nothing here is simulated, except the dashboard's `--simulate` development mode, which is labelled as such.

[docs/STATUS.md](docs/STATUS.md) lists every recorded run with its result.

## How FaultLine uses QNX

The agent and the demo system are written against native QNX interfaces.

| QNX mechanism | File | Function | What to look at |
|---------------|------|----------|-----------------|
| Process-manager events as pulses: `procmgr_event_notify_add()`, `MsgRegisterEvent()`, `PROCMGR_EVENT_PROCESS_DEATH` / `_PROCESS_CREATE` / `_PATHSPACE` | `target/faultd/probes.c` | `subscribe`, `probes_start`, `monitor` | `"cause":"death"`, `"pathspace"`, `"create"` in the agent's `probe` events |
| Pulse priorities to order events before the safety-net poll; one-shot re-armed timer | `target/faultd/probes.c` | `subscribe`, `arm_poll`, `monitor` | `node scripts/probe-causes.mjs --target <ip>`: share of detections made by events |
| Kernel timeouts on message passing: `TimerTimeout()` | `target/faultd/probes.c`, `target/demo/controller.c` | `eval_path`, `bound_next_call` | a hung driver turns "unhealthy" instead of blocking the agent or the loop |
| Server identity of a connection: `ConnectServerInfo()` | `target/faultd/probes.c` | `eval_path` | the new `pid` in `probe` / `recovered` events |
| Process filesystem: `/proc/<pid>/ctl` with `DCMD_PROC_TIDSTATUS`, `/proc/<pid>/exefile` | `target/faultd/procs.c` | `procs_threads`, `procs_name` | `LIST` and `BLOCKED` replies (thread states, blocked-on pid) |
| Per-CPU threads with `ThreadCtl(_NTO_TCTL_RUNMASK)`, bounded by `ClockCycles()` | `target/faultd/faults.c` | `hog_main`, `fault_cpu_starve` | `fault` / `fault_end` events of `cpu-starve` |
| Resource manager framework: `dispatch_create`, `iofunc_func_init`, `resmgr_attach`, `dispatch_block`, custom `devctl` | `target/demo/sensor_drv.c`, `target/demo/actuator_drv.c`, `examples/codelab/mydrv.c` | `main`, `io_read`, `io_write`, `io_devctl` | `cat /dev/faultline/sensor` on the target |
| Timer pulses for a periodic loop: `timer_create()` + `SIGEV_PULSE_INIT`, `MsgReceivePulse()` | `target/demo/controller.c` | `main` | `bin/flstat` on the target: cycles, misses, latency |
| Death notification and restart: `PROCMGR_EVENT_PROCESS_DEATH` pulse, `waitpid()`, `posix_spawnattr_setschedparam()` | `target/demo/supervisor.c` | `main`, `reap_and_restart`, `spawn_child` | `log/supervisor.log` on the target: "restarted as pid ... in ... ms" |
| Shared memory objects for lock-free status: `shm_open()`, `/dev/shmem` | `target/common/fl_status.c` | `fl_status_map_rw`, `fl_ctrl_snapshot` | `STATS` reply of the agent |
| Timer precision of the platform | `target/tools/fljitter.c` | `main` | `faultline doctor`: "Target timer precision" |
| Cross toolchain: `qcc -Vgcc_ntox86_64`, `-Wall -Wextra -Werror` | `target/Makefile`, `scripts/build-target.mjs`, `scripts/qnx-env.mjs` | - | `faultline deploy` output |

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) has the timeline of one measured
recovery; [docs/PROTOCOL.md](docs/PROTOCOL.md) has recorded sessions with the
agent.

## How a run works

A small agent, `faultd`, runs on the target. Before a fault it reads
`CLOCK_MONOTONIC`, then sends the signal. It has subscribed to process-manager
pulses for process death, process creation and pathname-space changes, so it
is woken when the restarted component is back, probes it, and reads the clock
again. The difference is the recovery time; the network is not part of it. A
100 ms poll remains as a safety net. Over 20 kills on the tested VM, 19 driver
recoveries and 20 of 20 process recoveries were timestamped at the event.

A system map (YAML) lists the components, how to probe each one, and its
recovery budget. A scenario lists the faults. Each fault ends in checks:

| Fault | Scenario fields | On the target | Checks |
|-------|-----------------|---------------|--------|
| `kill` | `target` | `SIGKILL` | healthy again within the budget; deadline misses within the limit |
| `hang` | `target`, `duration_ms` | `SIGSTOP`, then `SIGCONT` | answering again within the budget after release; deadline misses within the limit. The report also gives the total outage and who was blocked on the component |
| `cpu-starve` | `priority`, `duration_ms` | busy threads on every CPU, at most 200 ms, always below the supervisor's priority | no component went down; deadline misses within the limit |
| `slow-reply` | `target`, `delay_ms`, `count` | the driver delays its next replies | no component went down; deadline misses within the limit |

`slow-reply` is a test hook of the bundled demo driver
(`FL_DCMD_SENSOR_SLOW_REPLY` in `target/common/fl_common.h`). It is not a QNX
facility, and a driver without the hook rejects it.

Deadline misses are counted for a component that declares a `deadline` (the
demo controller). The runner observes the idle miss rate before each fault and
attributes to the fault only the misses above it.

## Commands

| Command | Purpose |
|---------|---------|
| `faultline deploy --target <ip>` | Build with `qcc`, copy over SSH, (re)start the demo system and the agent. `--system <file>` selects the system map whose control-loop period is used |
| `faultline doctor --target <ip>` | Check the toolchain, SSH and the agent; measure the target's timer at 10, 20, 50 and 100 ms and suggest a control-loop period |
| `faultline run <scenario.yaml> --target <ip>` | Run a scenario, print the verdicts, write JSON, HTML and JUnit reports to `reports/` |
| `faultline campaign <system.yaml> --target <ip>` | Kill and then hang every component in turn, print the blast-radius matrix, write reports. `--hang-ms <n>` sets the hang length (default 200) |
| `faultline serve --target <ip>` | Dashboard on `127.0.0.1:8080`. `--system <file>` shows another system, `--campaign <file>` loads a campaign result |

`faultline --help` lists every option. Example scenarios for each fault are in
[examples/](examples).

## Campaign

![Blast-radius matrix of the demo system](docs/img/dashboard-campaign.png)

Recorded with `faultline campaign examples/demo.system.yaml --hang-ms 500`.
Every kill is recovered within budget and costs the control loop at most one
period. A component that hangs for 500 ms costs it 4 periods against a limit of
2 (5 in another recorded run): nothing in the demo system detects a hang. With
the default 200 ms hangs the same system stays inside every limit (1-2 periods
per hang). A failing row has a red cell that names the limit it exceeded.

The Report tab of the dashboard lists the faults of the session and exports
them as HTML, JSON or JUnit XML:

![Report tab of the dashboard](docs/img/dashboard-report.png)

## The control-loop period

The demo controller is a periodic loop: one timer pulse, one sensor read, one
actuator write per period. A period in which no cycle completed is a deadline
miss. The period is set with `controller -p <ms>` (default 10 ms) and comes from
`deadline.period_ms` in the system map, which `faultline deploy` hands to the
controller. A run refuses a target whose loop runs at another period than the
system map declares.

`examples/demo.system.yaml` uses 100 ms, the shortest period the test VM keeps.
Measured there with no fault injected, three runs of 30 s per period:

| Period | Controller: missed periods | Timer alone (`fljitter`): periods without a pulse |
|--------|----------------------------|---------------------------------------------------|
| 10 ms | 20.63 %, 3.83 %, 34.33 % | 5.78 %, 3.58 %, 33.70 % |
| 20 ms | 3.75 %, 3.03 %, 4.45 % | 7.01 %, 1.13 %, 3.37 % |
| 50 ms | 0.00 %, 0.00 %, 2.13 % | 0.17 %, 0.00 %, 1.49 % |
| 100 ms | 0.00 %, 0.00 %, 0.00 % | 0.00 %, 0.00 %, 0.00 % |

`examples/demo-100hz.system.yaml` is the same system at 10 ms, for hardware:

```
npx faultline deploy --system examples/demo-100hz.system.yaml --target <target-ip>
npx faultline run examples/kill-sensor-100hz.scenario.yaml --target <target-ip>
```

`faultline doctor` repeats the timer measurement, 5 s per period by default:

```
[ ok ] Target timer precision: suggested control-loop period: 50 ms or longer; system "demo" declares 100 ms: ok
          10 ms timer: 373 of 854 periods without a pulse (43.68 %), drift 3541 ms
          20 ms timer: 49 of 279 periods without a pulse (17.56 %), drift 599 ms
          50 ms timer: 0 of 100 periods without a pulse (0.00 %), drift 1 ms   <- shortest period kept
         100 ms timer: 0 of 50 periods without a pulse (0.00 %), drift 5 ms
         (5 s per period. Timer quality of a virtual machine changes over time: repeat, or use --timer-seconds 30.)
```

That 5 s sample was kinder to 50 ms than the 30 s runs in the table;
`--timer-seconds 30` gives the longer measurement.

## Your own system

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

[docs/codelab.md](docs/codelab.md) goes through this with a resource manager
written from scratch: build it with `qcc`, watch the run fail because nothing
restarts it, add a supervisor, get a passing run with a number.

## Documentation

| File | Content |
|------|---------|
| [docs/codelab.md](docs/codelab.md) | Tutorial: fault-test your own resource manager |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Agent, demo system, host tools; how a recovery is measured |
| [docs/PROTOCOL.md](docs/PROTOCOL.md) | Wire protocol of the agent, with recorded sessions |
| [docs/STATUS.md](docs/STATUS.md) | Tested configuration, recorded runs, known limitations |
| [docs/DECISIONS.md](docs/DECISIONS.md) | Engineering decisions and the measurements behind them |

## Development

```
npm run typecheck                  # TypeScript, strict
npm run lint
npm test                           # unit tests of the host core
node scripts/build-target.mjs      # target build, needs the QNX SDP
npx faultline serve --simulate     # dashboard without a target
```

CI (GitHub Actions) runs typecheck, lint and the host unit tests. The target
build is not part of CI because it needs the QNX SDP.

`--simulate` replaces the target with an in-process simulator that invents its
numbers, so that the UI can be worked on without a QNX system. The dashboard
labels that mode, and nothing it shows is a measurement.

```
target/    C sources for the QNX target: faultd agent, demo system, tools
host/      TypeScript: core (runner, reports), cli (faultline), dashboard (React)
scripts/   build, deploy and helper scripts (plain Node, no dependencies)
examples/  system maps, scenarios, the codelab driver
docs/      documentation
```

## Limitations

- Every number in this repository comes from a virtual machine: VirtualBox on a
  Hyper-V host, where guest timers are coarse. A 10 ms loop misses 4-34 % of
  its periods there with no fault injected, so the demo runs its loop at
  100 ms. Recovery times of the same fault range from 5 ms to 80 ms between
  runs. None of the figures are hard real-time figures.
- The 10 ms variant of the demo has only been run on that VM.
- The agent needs root on the target, and serves one client at a time.
- A `process` probe only knows that a process exists. A hang of a plain
  process is reported because the agent stopped the process itself, not
  because something detected it.
- `slow-reply` needs a driver that implements the test hook.
- The High Availability Manager is not part of the SDP installation this was
  built with; the demo brings its own supervisor and FaultLine does not use
  HAM.

## Licence

Apache-2.0, see [LICENSE](LICENSE).
