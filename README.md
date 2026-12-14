# FaultLine

**Prove your QNX system survives a driver crash - with numbers.**

FaultLine is a fault-injection and recovery-verification tool for QNX 8.0
systems. It deliberately breaks a running QNX system, measures how it recovers
on the target's own clock, and reports whether each component met its recovery
budget. One exit code makes the result usable in CI.

![FaultLine dashboard after killing one driver and hanging another on a QNX 8.0 target](docs/img/dashboard-live.png)

QNX's central promise is microkernel fault isolation: a crashed user-space
driver can be restarted without taking the system down. Teams usually *assume*
that this works for their system. FaultLine *tests* it, and puts a number and a
pass/fail verdict on it. Functional-safety practice (ISO 26262, IEC 61508)
recommends fault-injection testing; FaultLine makes it automated and repeatable
on QNX.

## What it does

- **Injects faults** into a live QNX system through a small agent on the
  target: `kill` (SIGKILL), `hang` (SIGSTOP ... SIGCONT), `cpu-starve` (bounded
  high-priority CPU hog), and `slow-reply` (a test hook of the bundled demo
  driver).
- **Measures recovery on the target.** The agent takes a monotonic timestamp
  right before the fault and another the moment the component answers again.
  It is woken by QNX process-manager pulses (process death, process creation,
  pathname-space change); a slow poll remains only as a safety net. Measured
  on the test VM over 20 kills, 19 driver recoveries and 20 of 20 process
  recoveries were timestamped at the event.
- **Checks budgets.** Every component declares a recovery budget in
  milliseconds; a control loop declares how many deadlines it may miss. The
  verdict is PASS or FAIL per check.
- **Maps the blast radius.** Campaign mode faults every component in turn and
  shows which *other* components were disturbed.
- **Works on your system.** A YAML *system map* describes any QNX system
  (components, health probes, budgets). The bundled demo system is just one
  example.
- **Reports** as JSON, JUnit XML and a self-contained HTML page, and shows
  everything live in a web dashboard.

![Blast-radius heat map of the demo system](docs/img/dashboard-campaign.png)

*A campaign on the demo system with 500 ms hangs
(`faultline campaign examples/demo.system.yaml --hang-ms 500`): every kill is
recovered within budget and costs the control loop at most one period, but a component
that hangs for 500 ms costs it 4 periods against a limit of 2 (5 in another
recorded run), because nothing detects a hang. Each failing row has a red cell
that names what was exceeded. With the default 200 ms hangs the same system stays
inside every limit (1-2 periods per hang).*

## Requirements

| | |
|---|---|
| **QNX version** | QNX OS 8.0 (QNX SDP 8.0, "QNX Everywhere" non-commercial licence is fine) |
| **Toolchain** | `qcc` from the SDP (GCC 12.2.0), variant `gcc_ntox86_64` (or `gcc_ntoaarch64le`). The SDP is found in `~/qnx800` or through the `QNX_SDP_DIR` environment variable |
| **Target** | any QNX 8.0 system reachable over SSH as `root` with a writable `/data`: hardware, or a virtual machine built with `mkqnximage` (QEMU, VirtualBox, VMware) |
| **Host** | Windows, Linux or macOS with Node.js 22.18 or newer and an `ssh`/`scp` client |

### Tested configuration

Everything in this repository was built and run on: **QNX 8.0.0 x86_64 virtual
machine built with `mkqnximage --type=vbox`, VirtualBox 7.2, Windows 11 host,
QNX SDP 8.0 hosted on Windows**. [docs/STATUS.md](docs/STATUS.md) lists each
check with its recorded output.

Supported by design, **not tested here**: a QEMU image built with
`mkqnximage --type=qemu` on an Ubuntu host (same steps, same commands: the
tools only need the target's address), aarch64 targets
(`node scripts/build-target.mjs --arch aarch64le`), and physical hardware.

## Quick start

```
npm install
npm run build

npx faultline deploy --target <target-ip>
npx faultline doctor --target <target-ip>
npx faultline run examples/kill-sensor.scenario.yaml --target <target-ip>
```

`<target-ip>` is the address of your QNX target (for a `mkqnximage` VM:
`mkqnximage --getip`). You can also set `FAULTLINE_TARGET` instead of passing
`--target`.

- `deploy` cross-compiles the target programs with `qcc`, copies them to
  `/data/faultline` over SSH, and starts the demo system and the agent. The
  scripts set up the QNX toolchain environment themselves; there is no need to
  source `qnxsdp-env` first.
- `doctor` checks Node, the toolchain, SSH and the agent, measures the timer
  precision of the target and suggests a control-loop period it can keep.
- `run` executes a scenario. Output of a real run on the tested configuration:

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

Then open the dashboard and click **Kill**:

```
npx faultline serve --target <target-ip>
```

The Report tab collects the verdict of every fault injected in the session and
exports it as HTML, JSON or JUnit XML:

![Report tab of the dashboard](docs/img/dashboard-report.png)

## Commands

| Command | What it does |
|---------|--------------|
| `faultline doctor --target <ip>` | Checks the toolchain, the target and the agent; measures the target's timer at 10, 20, 50 and 100 ms and suggests the shortest control-loop period it keeps. |
| `faultline deploy --target <ip>` | Builds with `qcc`, copies over SSH, (re)starts the demo system and the agent. The demo control loop runs with the period of the system map (`--system <file>`, default `examples/demo.system.yaml`). |
| `faultline run <scenario.yaml> --target <ip>` | Runs a scenario; prints verdicts; writes JSON, HTML and JUnit reports to `reports/`. |
| `faultline campaign <system.yaml> --target <ip>` | Kills and hangs every component in turn; prints the blast-radius matrix; writes reports. |
| `faultline serve --target <ip>` | Starts the dashboard on `http://127.0.0.1:8080/`. `--system <file>` shows your own system, `--campaign <file>` loads a campaign result. |

`faultline --help` lists every option.

## Faults

| Fault | In a scenario | What happens on the target |
|-------|---------------|----------------------------|
| `kill` | `fault: kill`, `target` | `SIGKILL`. Verdict: healthy again within the budget. |
| `hang` | `fault: hang`, `target`, `duration_ms` | `SIGSTOP`, then `SIGCONT`. Verdict: answering again within the budget after release; the report also shows the total outage and who was blocked on the component. |
| `cpu-starve` | `fault: cpu-starve`, `priority`, `duration_ms` | Busy threads on every CPU at the given priority. Capped at 200 ms and always below the supervisor. Verdict: no component went down, deadline misses within the limit. |
| `slow-reply` | `fault: slow-reply`, `target`, `delay_ms`, `count` | The driver delays its next replies. **This uses a test hook of the bundled demo driver** (`FL_DCMD_SENSOR_SLOW_REPLY` in `target/common/fl_common.h`); it is not a QNX facility, and a driver without the hook rejects it. |

Example scenarios for each are in [examples/](examples).

## The control-loop period

The demo controller is a periodic loop: one timer pulse, one sensor read, one
actuator write per period. A period in which no cycle completed is a deadline
miss. How short a period a target can keep depends on its timers, so the period
is a setting, not a constant:

- `controller -p <ms>` on the target (default 10 ms, i.e. 100 Hz);
- `deadline.period_ms` in the system map, which `faultline deploy` hands to
  the controller. A run refuses a target whose loop runs at another period
  than the system map declares.

`examples/demo.system.yaml` uses **100 ms**, because that is the shortest
period the test virtual machine keeps. Measured there, idle, no fault injected:

| Period | Controller: missed periods, idle (3 runs of 30 s) | Timer alone (`fljitter`): periods without a pulse |
|--------|---------------------------------------------------|---------------------------------------------------|
| 10 ms | 20.63 %, 3.83 %, 34.33 % | 5.78 %, 3.58 %, 33.70 % |
| 20 ms | 3.75 %, 3.03 %, 4.45 % | 7.01 %, 1.13 %, 3.37 % |
| 50 ms | 0.00 %, 0.00 %, 2.13 % | 0.17 %, 0.00 %, 1.49 % |
| **100 ms** | **0.00 %, 0.00 %, 0.00 %** | 0.00 %, 0.00 %, 0.00 % |

`examples/demo-100hz.system.yaml` is the same system at 10 ms, for hardware or
any target with precise timers:

```
npx faultline doctor --system examples/demo-100hz.system.yaml --target <target-ip>
npx faultline deploy --system examples/demo-100hz.system.yaml --target <target-ip>
npx faultline run examples/kill-sensor-100hz.scenario.yaml --target <target-ip>
```

`faultline doctor` repeats the timer measurement (5 s per period by default,
`--timer-seconds 30` for a longer one) and tells you which period to use:

```
[ ok ] Target timer precision: suggested control-loop period: 50 ms or longer; system "demo" declares 100 ms: ok
          10 ms timer: 373 of 854 periods without a pulse (43.68 %), drift 3541 ms
          20 ms timer: 49 of 279 periods without a pulse (17.56 %), drift 599 ms
          50 ms timer: 0 of 100 periods without a pulse (0.00 %), drift 1 ms   <- shortest period kept
         100 ms timer: 0 of 50 periods without a pulse (0.00 %), drift 5 ms
         (5 s per period. Timer quality of a virtual machine changes over time: repeat, or use --timer-seconds 30.)
```

(That 5 s sample was kinder to 50 ms than the 30 s runs in the table, which is
why the demo uses 100 ms.)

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

The codelab walks through this with a driver you build yourself:
**[Fault-test your own QNX resource manager in 15 minutes](docs/codelab.md)**.

## How FaultLine uses QNX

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

More detail: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (how a recovery is
measured, with a timeline), [docs/PROTOCOL.md](docs/PROTOCOL.md) (the agent's
wire protocol with recorded sessions), [docs/DECISIONS.md](docs/DECISIONS.md)
(why things are the way they are).

## Repository layout

```
target/   C sources for the QNX target (qcc): faultd agent, demo system, tools
host/     TypeScript: core (runner, reports), cli (faultline), dashboard (React)
scripts/  build, deploy and helper scripts (plain Node, no dependencies)
examples/ system maps, scenarios, and the codelab driver
docs/     architecture, protocol, codelab, decisions, status
```

## Development

```
npm run typecheck                  # TypeScript, strict
npm run lint
npm test                           # unit tests of the host core
node scripts/build-target.mjs      # target build only
npx faultline serve --simulate     # dashboard without a target (development mode)
```

`--simulate` replaces the target with a built-in simulator that invents its
numbers. It exists so that the UI can be worked on without a QNX system; the
dashboard labels it clearly, and nothing it shows is a measurement.

## Limitations

- **The numbers here come from a virtual machine.** The test VM runs in
  VirtualBox on a Hyper-V host, where guest timers are coarse: a 10 ms loop
  misses 4-34 % of its periods with no fault injected (table above), which is
  why the bundled demo runs its loop at 100 ms there. Recovery times of the
  same fault range from 5 ms to 80 ms between runs. FaultLine reports deadline
  misses relative to a baseline measured before each fault, and
  `faultline doctor` measures the timer and suggests a period, but none of the
  figures in this repository are hard real-time figures. The 10 ms variant of
  the demo has only been run on this VM, where it is noisy; it has not been
  run on hardware.
- The agent needs root on the target.
- A `process` probe only knows that a process exists; use a `path` probe for
  anything that serves a path.
- `slow-reply` needs a driver that implements the test hook (the demo sensor
  driver does).
- The High Availability Manager (HAM) is not part of the SDP installation this
  was built with, so FaultLine brings its own minimal supervisor for the demo
  and does not use HAM.
- One client at a time talks to the agent.

## Licence

Apache-2.0, see [LICENSE](LICENSE).
