# Architecture

FaultLine has two halves: a small agent that runs **on the QNX target** and does
everything that needs to be precise (injecting, observing, timestamping), and
host tools that decide **what** to inject and what the measurements mean.

```
 Host (Windows / Linux / macOS)                    QNX 8.0 target
+-------------------------------------+           +-------------------------------------------+
| faultline CLI          (host/cli)   |           | faultd                    (target/faultd) |
|   doctor  deploy  run  campaign     |  TCP 7070 |   command thread: one client, text lines  |
|   serve: HTTP + WebSocket (127.0.0.1)| <-------> |   monitor thread: pulses from procnto     |
+-------------------------------------+ line-based|     PROCESS_DEATH / PROCESS_CREATE /      |
| core                   (host/core)  | JSON      |     PATHSPACE  + low-priority poll        |
|   AgentClient   protocol client     |           |   faults: kill, hang, cpu-starve,         |
|   runFault      one fault, verdict  |           |           slow-reply                      |
|   runScenario   scenario runner     |           +----------------+--------------------------+
|   runCampaign   blast-radius matrix |                 signals,   | fstat() probes, /proc,
|   LiveSession   state for the UI    |                 devctl     v shared-memory status
|   reports       JSON / HTML / JUnit |           +-------------------------------------------+
+-------------------------------------+           | system under test                         |
| dashboard         (host/dashboard)  |    SSH    |   bundled demo (target/demo):             |
|   React: topology, timeline, log,   | <-------> |     supervisor -> sensor_drv  (resmgr)    |
|   report, campaign heat map         |  deploy   |                -> actuator_drv (resmgr)   |
+-------------------------------------+   only    |                -> controller  (periodic)  |
                                                  |   ... or any system described by a        |
                                                  |   system map (YAML)                       |
                                                  +-------------------------------------------+
```

SSH is used only to copy and start binaries. Everything at run time goes
through the agent's TCP connection.

## Design rules

1. **Measure on the target.** Every timestamp is `CLOCK_MONOTONIC` read by the
   agent. A recovery time is a difference of two target timestamps, so network
   latency, the host's scheduler and the host's clock never enter it.
2. **Events before polling.** The agent learns about failures and recoveries
   from the QNX process manager. A slow poll (100 ms) remains as a safety net;
   it is kept out of the way of the events and, measured on the test VM,
   reported 1 of 20 driver recoveries and none of 20 process recoveries.
3. **Never disturb what you measure.** Health probes have no side effects on
   the probed driver, status is published through shared memory, and the agent
   runs at a priority chosen between the system under test and its supervisor.
4. **Every fault is bounded.** Whatever the client asks for, the agent caps it.
5. **Tool, not demo.** Nothing on the host knows the demo system. It is one
   system map among others.

## The agent (`target/faultd`)

Two threads share one process:

- The **command thread** (`main.c`) accepts one TCP client and executes its
  commands (`faults.c` for `FAULT ...`).
- The **monitor thread** (`probes.c`) blocks in `MsgReceivePulse()` on a private
  channel.

### How a recovery is measured

`probes_start()` subscribes to three process-manager events with
`procmgr_event_notify_add()`, each delivered as a pulse (the events are
registered with `MsgRegisterEvent()`, which QNX 8 requires, and made
updateable so that the pulse value carries a pid):

| Event | Why the agent wants it |
|-------|------------------------|
| `PROCMGR_EVENT_PROCESS_DEATH` | The faulted process is really gone (value: its pid). Gives the `death_t` split of a recovery. |
| `PROCMGR_EVENT_PROCESS_CREATE` | A replacement process exists (value: its pid), so a process probe can check exactly that pid instead of scanning `/proc`. |
| `PROCMGR_EVENT_PATHSPACE` | The pathname space changed: a restarted resource manager has just called `resmgr_attach()`. This is the moment a path probe becomes healthy again. |

A kill then looks like this on the target (times from a recorded run, see
[PROTOCOL.md](PROTOCOL.md)):

```
 t = 0        faultd: clock_gettime(), kill(pid, SIGKILL)          fault_t
 t = 3.9 ms   procnto: PROCESS_DEATH pulse -> faultd, supervisor   death_t
              supervisor: waitpid(), posix_spawn() replacement
 t = 15.1 ms  new driver: resmgr_attach() -> PATHSPACE pulse
              faultd: open() + fstat() answered, clock_gettime()   t  => recovery 15.1 ms
```

Polling still exists, as a safety net, and it took a measurement to keep it
from getting in the way. With the first design (every component probed every
5 ms) a run of 20 kills of `sensor_drv` on the test VM gave:

| | "down" reported by an event | "up" reported by an event |
|---|---|---|
| 5 ms poll of every component | 3 of 20 | 14 of 20 |
| current design | 15 of 20 | 19 of 20 |

The poll was winning because probing the *healthy* components kept the monitor
thread busy (one `fstat()` round trip costs milliseconds on that VM), so a
pulse often arrived while a poll was in progress. The current rules:

- **Slow poll.** The safety-net poll runs every 100 ms.
- **Pending only.** While any component is down or has a fault pending, the
  poll (and every event) looks only at those components. An event never waits
  behind probes of healthy components.
- **Pulse priorities.** Event pulses are sent at a higher priority than the
  polling pulse, and QNX delivers pulses in priority order. The polling timer
  is one-shot and re-armed after each poll, so polls cannot pile up. (Added
  after a death pulse had waited hundreds of milliseconds behind a backlog of
  polls.)
- **Ordering.** A fault is injected while holding the probe lock, so the
  `fault` line is on the wire before any event it causes, and the fault
  timestamp is taken immediately before the signal is sent.

For a process probe (the controller) the same measurement gives 20 of 20 for
both directions (`death`, `create`). The remaining "down by poll" cases of the
path probe are not late detections: the poll saw the dead connection 0.8-2.4 ms
after the kill, before procnto had reported anything. They cluster right
after the fault command arrives; a plausible but unverified explanation is
that the network packet wakes the idle virtual CPU and the overdue poll timer
fires at that moment. `node scripts/probe-causes.mjs` repeats the measurement
on any target.

### Probes

| Probe | Healthy when | Implementation (`probes.c`) |
|-------|--------------|------------------------------|
| `path` | the resource manager behind the path answers a message | `eval_path()`: keeps a descriptor open and sends `fstat()`, bounded by `TimerTimeout()` so that a stopped server becomes "unhealthy" instead of blocking the agent; `ConnectServerInfo()` tells which pid serves the path now |
| `process` | a process with the component's executable name exists | `eval_process()`: `kill(pid, 0)` while it is alive; after a death the pid from the create pulse is checked by name; a full `/proc` scan is only a fallback |

A component counts as recovered when its probe is healthy and it has either
been seen down since the fault or is now served by a different process. The
second condition catches restarts that are faster than one look of the agent.

### Faults (`faults.c`)

| Fault | Mechanism | Bound |
|-------|-----------|-------|
| `kill` | `SIGKILL` | refuses pid 1 and the agent itself |
| `hang` | `SIGSTOP`, a detached thread sends `SIGCONT` after the duration | 5 s; one hang at a time; `SIGCONT` is sent on every path |
| `cpu-starve` | one `SCHED_FIFO` thread per CPU (`ThreadCtl(_NTO_TCTL_RUNMASK)`) spinning until `ClockCycles()` reaches a deadline | 200 ms; priority below the supervisor; the end condition is the cycle counter, so a hog that starves the clock tick cannot postpone its own end |
| `slow-reply` | `devctl()` to a **test hook of the bundled demo driver** | the driver limits delay and count; other drivers reject the command |

`BLOCKED <name>` answers "who is stuck on this component right now" by reading
the thread states of the watched processes with `DCMD_PROC_TIDSTATUS`
(`procs.c`): threads that are SEND- or REPLY-blocked on the faulted pid.

## The demo system (`target/demo`)

Something realistic to break, built only from native QNX mechanisms.

- **`sensor_drv`, `actuator_drv`**: single-threaded resource managers
  (`dispatch_create`, `iofunc_func_init`, `resmgr_attach`, `dispatch_block`).
  They speak text, so `cat /dev/faultline/sensor` and
  `echo 42 > /dev/faultline/actuator` work.
- **`controller`**: a periodic loop driven by a timer pulse (`timer_create` with
  `SIGEV_PULSE_INIT`, `MsgReceivePulse`). The period is an argument
  (`controller -p <ms>`, default 10 ms); see "Choosing the period" below. Each cycle reads the sensor and writes
  the actuator. Every `read()`/`write()` is bounded with `TimerTimeout()`,
  descriptors are reopened after an error, and without a fresh sample the loop
  commands a safe value. A period in which no cycle completed is a **deadline
  miss**; the count is computed from absolute period indices, so queued timer
  pulses can neither hide nor double-count misses.
- **`supervisor`**: restarts dead components. It blocks on a
  `PROCMGR_EVENT_PROCESS_DEATH` pulse (no polling), reaps with `waitpid()`, and
  gives each child its priority explicitly through `posix_spawnattr`.

Priorities (higher wins): drivers 20, controller 30, **agent 35**, supervisor
40. The agent sits above the system it observes, so load there does not delay
its timestamps, and below the supervisor, so observing a recovery never delays
the recovery.

The controller and the supervisor publish their counters in shared memory
objects (`/dev/shmem/faultline_*`, `target/common/fl_status.c`) guarded by a
sequence counter. Publishing is a few stores and no kernel call; a synchronous
`MsgSend()` to an observer would leave the control loop REPLY-blocked on the
tool that is supposed to measure it.

### Choosing the period

A deadline miss is defined on an absolute grid of periods, so a timer that
fires late, or that loses time for good after firing late, costs periods
without any fault. Which period a target keeps was measured on the test VM
(idle, three runs of 30 s per period, the controller and `fljitter` sharing
each window):

| Period | Controller: missed periods, idle (3 runs of 30 s) | Timer alone (`fljitter`): periods without a pulse |
|--------|---------------------------------------------------|---------------------------------------------------|
| 10 ms | 20.63 %, 3.83 %, 34.33 % | 5.78 %, 3.58 %, 33.70 % |
| 20 ms | 3.75 %, 3.03 %, 4.45 % | 7.01 %, 1.13 %, 3.37 % |
| 50 ms | 0.00 %, 0.00 %, 2.13 % | 0.17 %, 0.00 %, 1.49 % |
| **100 ms** | **0.00 %, 0.00 %, 0.00 %** | 0.00 %, 0.00 %, 0.00 % |

`fljitter` counts "periods without a pulse" exactly the way the controller
counts misses, so its number is the miss rate of a loop that does no work. The
rule applied: the shortest period with less than 1 % idle misses in all three
runs. On this VM that is 100 ms, which is what `examples/demo.system.yaml`
declares; `examples/demo-100hz.system.yaml` keeps the 10 ms variant for
hardware. The period travels from the system map (`deadline.period_ms`)
through `faultline deploy` and `supervisor -P` to `controller -p`, the
controller publishes it in its status block, and every run compares the two
(`checkLoopPeriod()` in `host/core/src/runner.ts`) so that limits written for
one period are never applied to another. `faultline doctor` runs `fljitter`
at 10, 20, 50 and 100 ms and suggests the shortest period that was kept
together with every longer one.

## The host side (`host/core`)

- **System map and scenario** (`config.ts`): validated YAML. A system map lists
  components with a probe and a budget; a scenario lists faults and
  expectations.
- **`runFault()`** (`runner.ts`): injects one fault, waits for the matching
  `recovered` or `fault_end` event, and produces checks:
  `recovered_within_ms`, `components_stayed_healthy`, `missed_deadlines_max`.
- **Baseline-aware deadline verdicts.** Before each fault the runner observes
  how many periods the idle system misses, and attributes to the fault only
  the misses in excess of that rate. On a target with coarse timers (a virtual
  machine) the idle system already misses periods; raw counts would blame the
  system under test for the platform's jitter. When the control loop itself was
  restarted, its counters start from zero, so the periods between the fault
  and the first period of the new process are counted instead.
- **`runCampaign()`** (`campaign.ts`): kills and hangs every component in turn
  and builds the blast-radius matrix: the recovery of the faulted component,
  and for every other component whether it went down, was blocked on the
  faulted one, or cost the control loop deadlines.
- **`LiveSession`** (`live.ts`): the state behind the dashboard: component
  states, a ring of 100 ms control-loop samples, markers, the event log, and
  the results of faults injected from the UI.
- **Reports** (`report.ts`): JSON (complete), JUnit XML (one test case per
  check), and self-contained HTML (no script, no external resource). Reports
  never contain the target's network address.

The runner talks to an `Agent` interface. `AgentClient` implements it over TCP;
unit tests use an in-process fake; `SimAgent` (`sim.ts`) backs
`faultline serve --simulate`, a development mode that is labelled as such in
the UI because none of its numbers are measurements.

## The dashboard (`host/cli/src/serve.ts`, `host/dashboard`)

`faultline serve` holds the agent connection and serves the built React app on
`127.0.0.1` only (the page can kill processes on the target). The browser gets
a snapshot over HTTP and then incremental events over one WebSocket; fault
requests from the browser are validated against the system map before they
reach the agent.

Recoveries take milliseconds, far less than a display frame. The topology view
therefore keeps a component's worst recent state visible for 1.2 seconds. That
is presentation only; the times printed on the node, in the log and in the
reports are the measured ones.

## Limits worth knowing

- The agent must run as root: it signals and inspects other users' processes.
- A `process` probe says "the process exists". For a stopped process the agent
  knows better only because it stopped the process itself.
- `open()` on a path whose server is stopped can block; the agent keeps
  descriptors open so that this only matters for a hang injected right after a
  kill.
- Timestamps are 64-bit nanoseconds on the wire but doubles on the host, exact
  up to about 104 days of target uptime.
- The numbers in this repository come from a virtual machine with coarse
  timers (VirtualBox on a Hyper-V host), with the demo loop at a 100 ms period
  for that reason. They show that the measurement works; they are not hard
  real-time figures. See [STATUS.md](STATUS.md).
