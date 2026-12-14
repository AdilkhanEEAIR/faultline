# Devpost submission text

Category: **Developer Tooling & Host Tools**.
Paste the sections below into the matching Devpost fields. Replace
`<repository-url>`, `<video-url>` and `<codelab-url>` first.

---

## Tagline

Prove your QNX system survives a driver crash - with numbers.

## Inspiration

Everybody who has worked with QNX knows the pitch: drivers are ordinary
processes, the microkernel isolates them, so a crashed driver can be restarted
and the system carries on. It is true, and it is the reason QNX sits in cars
and medical devices.

But "can be restarted" is a property of the kernel. "Is restarted, fast enough,
without dragging anything else down" is a property of *your* system: of your
supervisor, your start-up code, your clients' error handling. Most teams assume
that part. Safety standards (ISO 26262, IEC 61508) recommend testing it with
fault injection, and in practice that is a hand-written script and a stopwatch.

We wanted the missing tool: break the running system on purpose, measure the
recovery on the target's own clock, compare it with a budget, and return an
exit code.

## What it does

FaultLine is a fault-injection and recovery-verification tool for QNX 8.0.

- A small agent on the target, `faultd`, injects faults: **kill** a process,
  **hang** it (stop and continue), **starve the CPUs** with a bounded
  high-priority hog, or make a driver **reply slowly** (a test hook of the
  bundled demo driver).
- It measures how long the component was gone, with timestamps taken on the
  target, and how many deadlines a control loop lost because of the fault.
- Every component has a **recovery budget**. The verdict is PASS or FAIL, and
  the CLI exits with 0 or 1, so the check runs in CI. Reports come as JSON,
  JUnit XML and a self-contained HTML page.
- **Campaign mode** faults every component in turn and draws the *blast
  radius*: which fault disturbed which other component.
- A **web dashboard** shows the live topology with a Kill button on every
  node, a timeline of the control loop with fault and recovery markers, the
  event log with target timestamps, the campaign heat map and the report.
- It works on **any QNX system** described in a small YAML system map
  (components, health probes, budgets). A bundled demo system (two resource
  managers, a periodic control loop, a supervisor) gives it something realistic
  to break out of the box.

On our demo system the campaign makes the blast radius plain: every kill is
recovered inside its budget (11 to 80 ms in the recorded runs) and costs the
control loop at most one period, but a component that hangs for 500 ms costs
it 4 to 5 periods against a limit of 2, because nothing detects a hang. A
200 ms hang stays inside the limit. Those are numbers about the system's
design, produced by the tool.

## How we built it

**Target side: C11, built with `qcc`, no third-party code.** The agent has two
threads. One serves a line-based TCP protocol. The other blocks in
`MsgReceivePulse()` and is woken by the QNX process manager.

**Host side: TypeScript on Node.** A core library (protocol client, scenario
runner, campaign engine, reports), a CLI, and a React dashboard served by the
CLI over HTTP and a WebSocket.

Everything was verified on a real QNX 8.0.0 target (an x86_64 virtual machine
built with `mkqnximage`), not on a mock. The repository records the output of
each check in `docs/STATUS.md`.

## How it uses QNX

The interesting part of FaultLine is *how it knows*, and that is QNX all the
way down. Reviewers can start with these files:

- **`target/faultd/probes.c`** - `subscribe()`, `monitor()`. The agent does not
  depend on a polling loop to find failures. It registers for process-manager events with
  `procmgr_event_notify_add()` (the sigevents are registered with
  `MsgRegisterEvent()` as QNX 8 requires) and receives them as pulses:
  `PROCMGR_EVENT_PROCESS_DEATH` (the faulted process is really gone),
  `PROCMGR_EVENT_PROCESS_CREATE` (its replacement exists) and
  `PROCMGR_EVENT_PATHSPACE` (a restarted resource manager has just attached its
  path). The second timestamp of a recovery is taken right at that pulse. In
  the agent's output this is visible as `"cause":"death"`, `"pathspace"` or
  `"create"` on every `probe` event.
- **Pulse priorities** (`subscribe()`, `arm_poll()`): event pulses outrank the
  safety-net polling pulse (100 ms), and QNX delivers pulses in priority order,
  so an event never waits behind polls. Measured over 20 kills each on our
  target: 19 of 20 driver recoveries and 20 of 20 process recoveries were
  timestamped at the event; the poll caught the remaining one.
- **`eval_path()`** in the same file: the health probe is an `fstat()` on a
  descriptor kept open, bounded with `TimerTimeout()`, so a stopped driver
  turns "unhealthy" instead of blocking the agent; `ConnectServerInfo()` tells
  which process serves the path now.
- **`target/faultd/procs.c`** - `procs_threads()`: thread states through
  `/proc/<pid>/ctl` and `DCMD_PROC_TIDSTATUS`. The `BLOCKED` command uses it to
  report which components are SEND- or REPLY-blocked on a hung driver.
- **`target/faultd/faults.c`** - `fault_cpu_starve()`, `hog_main()`: one
  `SCHED_FIFO` thread per CPU pinned with `ThreadCtl(_NTO_TCTL_RUNMASK)`,
  ended by `ClockCycles()` rather than a timer, always below the supervisor's
  priority.
- **`target/demo/`**: the system under test is native QNX too. Two resource
  managers (`sensor_drv.c`, `actuator_drv.c`: `resmgr_attach()`,
  `dispatch_block()`, a custom `devctl`), a control loop driven by timer pulses
  that bounds every I/O call with `TimerTimeout()` (`controller.c`), and a
  supervisor that restarts children on a process-death pulse and sets their
  priorities with `posix_spawnattr` (`supervisor.c`).
- **`target/common/fl_status.c`**: counters are published through shared
  memory objects, because a synchronous `MsgSend()` to the observer would leave
  the control loop REPLY-blocked on the tool that measures it.

Output to look at: `docs/PROTOCOL.md` contains recorded sessions with the
agent; `docs/STATUS.md` contains the recorded output of every acceptance
check; `docs/img/` contains dashboard screenshots from a real run.

Why a real-time foundation fits: the question FaultLine answers ("is the
service back within N milliseconds?") only has a meaningful answer on an OS
with fault isolation, deterministic scheduling and priorities that mean
something. QNX also *tells* us what happened, through process-manager events
and thread states, which is what makes event-driven measurement possible.

## Challenges we ran into

- **The measuring tool was the slowest part.** In an early version a full scan
  of `/proc` blocked the agent for about 160 ms on our target, and polling
  pulses piled up in front of the death pulse. We rebuilt the monitor around
  events, pulse priorities and a one-shot polling timer. Later we counted how
  detections were actually made and found the poll still winning most of the
  time (17 of 20 failures, 6 of 20 recoveries), because probing healthy
  components kept the monitor busy; slowing the poll to 100 ms and restricting
  it to the components in trouble fixed that.
- **Our test target has coarse timers.** The VM runs under a host hypervisor
  that delivers guest timer interrupts late. At the 10 ms period we started
  with, the idle control loop missed between 4 % and 34 % of its periods. We
  measured the controller and the bare timer at 10, 20, 50 and 100 ms (three
  runs of 30 s each) and made the period a setting: the system map declares
  it, `faultline deploy` applies it, every run checks it, and
  `faultline doctor` measures the target's timer and suggests the shortest
  period it keeps. On our VM that is 100 ms (0 % idle misses in all three
  runs); the 10 ms variant ships for hardware. FaultLine still measures a
  baseline before every fault and reports only the misses in excess of it.
- **A CPU hog can starve the clock that is supposed to stop it.** An
  unbounded busy loop in an early experiment stalled the whole guest for
  minutes. The `cpu-starve` fault is therefore ended by the CPU cycle counter
  instead of a timer, and capped at 200 ms.
- **QNX 8 details** that cost time: events must be registered with
  `MsgRegisterEvent()`, `<sys/iofunc.h>` has to be included before
  `<sys/dispatch.h>`, a running executable cannot be overwritten on deploy.

## Accomplishments that we're proud of

- Recovery times taken at the process-manager event instead of at a polling
  tick: 19 of 20 for a driver, 20 of 20 for a process, in our own measurement
  (`scripts/probe-causes.mjs`).
- A tool that found a real weakness in its own demo system.
- Honest numbers: every figure in the repository comes from a recorded run on
  a real QNX 8.0 target, and the documentation says it is a virtual machine.
- A codelab that takes a reader from an empty file to a fault-tested driver.

## What we learned

Fault isolation is necessary and not sufficient: the kernel contains the
crash, the system design decides whether anybody notices and how long recovery
takes. And a hang is a much nastier failure than a crash, because nothing
dies.

## What's next for FaultLine

- More faults: memory pressure, message loss on a named channel, a path that
  is attached but answers with errors.
- A heartbeat probe (a component is healthy when its status block keeps
  moving), so that hangs are detected for plain processes too.
- An optional mode on top of the QNX High Availability Manager.
- Runs on hardware and on QEMU images, with published reference numbers.
- A ready-made CI recipe.

## Built with

QNX OS 8.0, QNX SDP 8.0 (`qcc`), C11, TypeScript, Node.js, React, Vite.

## Links

- Repository: `<repository-url>`
- Demo video: `<video-url>`
- Codelab: `<codelab-url>` (the file `docs/codelab.md` in the repository)
