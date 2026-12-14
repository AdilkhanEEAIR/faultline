# Status

Last updated: 2026-12-15 (after the event-path review). **All stages (0-7) are
built and verified on the target. The repository is in a submittable state.** What is left can only be
done by the owner (see the end of this file).

## Summary

| Stage | Content | State |
|-------|---------|-------|
| 0 | Skeleton, toolchain, `hello` on the target | done, verified |
| 1 | Demo system: two resource managers, 100 Hz controller, supervisor | done, verified (one acceptance item not met on this VM, see below) |
| 2 | Agent `faultd`, wire protocol, event-driven probes | done, verified |
| 3 | CLI `doctor` / `deploy` / `run`, JSON + HTML + JUnit reports, exit codes | done, verified |
| 4 | Dashboard: `serve`, topology, live states, Kill, event log, timeline, report view, simulator mode | done, verified |
| 5 | Faults `hang`, `cpu-starve`, `slow-reply` | done, verified |
| 6 | Campaign / blast radius: engine, matrix, heat map, resilience summary | done, verified |
| 7 | README, ARCHITECTURE, codelab, video script, Devpost text | done; README and codelab followed start to finish on this machine |

Quality gates at the last commit: target build with `-Wall -Wextra -Werror`
clean; `npm run typecheck`, `npm run lint`, `npm test` (15 tests) pass.

## Review of 2026-12-15: does the agent really work from events?

The first dashboard screenshot showed every probe change as "seen by poll"
while three documents said that the agent does not poll. Measured with the new
`scripts/probe-causes.mjs` (20 kills, the `cause` of the first "down" and the
first "up" probe event of each):

| Agent | Component | "down" by an event | "up" by an event |
|-------|-----------|--------------------|------------------|
| before (5 ms poll of every component) | `sensor_drv` (path probe) | 3 of 20 | 14 of 20 |
| after | `sensor_drv` (path probe) | 15 of 20 | 19 of 20 |
| after | `controller` (process probe) | 20 of 20 | 20 of 20 |

- **Cause:** the monitor thread probed every healthy component every 5 ms, and
  one probe round trip costs milliseconds on this VM, so pulses usually
  arrived while a poll was running, and the poll reached the faulted component
  first.
- **Fix** (`target/faultd/probes.c`): the safety-net poll runs every 100 ms;
  while any component is down or has a fault pending, polls and events look
  only at those components; a 5 ms re-check remains only while a newly created
  process cannot be identified by name yet.
- **What is left:** 5 of 20 "down" and 1 of 20 "up" detections of the driver
  still come from the poll. The "down" ones are early, not late (0.8-2.4 ms
  after the kill, before procnto reports anything). They cluster right after
  the fault command arrives; a plausible explanation, **not verified**, is
  that the network packet wakes the idle virtual CPU and the overdue poll
  timer fires at that moment.
- **Documents:** README, ARCHITECTURE, PROTOCOL, codelab, video script and
  Devpost text no longer say that the agent does not poll; they say that it is
  event-driven with a 100 ms safety-net poll and quote the measured shares.
  Both recorded sessions in PROTOCOL.md and the screenshot
  `docs/img/dashboard-live.png` were taken again with the new agent.
- The median recovery of the 20 driver kills was about the same before and
  after (35.8 ms and 36.3 ms), so the change fixes how detections are made and
  what the documents may claim; it did not make this VM's numbers smaller.

Summary lines of the three runs (the per-kill lines are omitted):

```
$ node scripts/probe-causes.mjs --target <ip> --count 20          # before the fix
"down" detections: 3 of 20 by process-manager events, 17 by poll  {"poll":17,"pathspace":3}
"up" detections:   14 of 20 by process-manager events, 6 by poll  {"poll":6,"pathspace":14}
recovery_ms: min 13.9  median 35.8  max 49.1

$ node scripts/probe-causes.mjs --target <ip> --count 20          # after the fix
"down" detections: 15 of 20 by process-manager events, 5 by poll  {"pathspace":15,"poll":5}
"up" detections:   19 of 20 by process-manager events, 1 by poll  {"pathspace":19,"poll":1}
recovery_ms: min 12.7  median 36.3  max 56.1

$ node scripts/probe-causes.mjs --target <ip> --count 20 --component controller
"down" detections: 20 of 20 by process-manager events, 0 by poll  {"death":20}
"up" detections:   20 of 20 by process-manager events, 0 by poll  {"create":20}
recovery_ms: min 11.2  median 16.2  max 21.6
```

### `all-faults` re-run after the limit change

```
$ npx faultline run examples/all-faults.scenario.yaml --target <ip>
FaultLine 0.1.0: scenario "all-faults" on system "demo"
step 1/5: kill sensor_drv
  PASS  recovered_within_ms: sensor_drv healthy again 44.829 ms after the fault (budget 100 ms)
  PASS  missed_deadlines_max: 15 missed in 549.147 ms, 16 expected from the baseline (29 in 997.827 ms): 0 attributed to the fault (max 15)
step 2/5: kill controller
  PASS  recovered_within_ms: controller healthy again 21.096 ms after the fault (budget 100 ms)
  PASS  missed_deadlines_max: 22 missed in 524.123 ms, 10.5 expected from the baseline (20 in 996.194 ms): 11 attributed to the fault (max 25)
step 3/5: hang actuator_drv 200 ms
  PASS  recovered_within_ms: actuator_drv answered again 0.442 ms after it was released (budget 100 ms); unavailable for 220.853 ms in total
  PASS  missed_deadlines_max: 31 missed in 725.273 ms, 26.2 expected from the baseline (36 in 995.851 ms): 5 attributed to the fault (max 40)
step 4/5: slow-reply sensor_drv 10 x 20 ms
  PASS  components_stayed_healthy: no watched component became unhealthy
  PASS  missed_deadlines_max: 42 missed in 706.543 ms, 30.5 expected from the baseline (43 in 996.997 ms): 12 attributed to the fault (max 30)
step 5/5: cpu-starve prio 33 100 ms
  PASS  components_stayed_healthy: no watched component became unhealthy
  PASS  missed_deadlines_max: 23 missed in 605.851 ms, 14 expected from the baseline (23 in 996.442 ms): 9 attributed to the fault (max 25)

  #  fault       target        recovery  budget  excess misses  verdict
  -  ----------  ------------  --------  ------  -------------  -------
  1  kill        sensor_drv    44.8 ms   100 ms  0 (of 15)      PASS
  2  kill        controller    21.1 ms   100 ms  11 (of 22)     PASS
  3  hang        actuator_drv  0.4 ms    100 ms  5 (of 31)      PASS
  4  slow-reply  sensor_drv    -         -       12 (of 42)     PASS
  5  cpu-starve  cpu           -         -       9 (of 23)      PASS

Result: PASS (5/5 steps met their budgets) on QNX 8.0.0
Reports: reports/all-faults.json  reports/all-faults.html  reports/all-faults.junit.xml
(exit code 0)
```

All five steps passed in this run. It was taken in a noisy phase of the VM
(the baseline alone was 20-43 missed periods per second), so a different run
can still fail a deadline check; the earlier recorded run failed step 2.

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

The owner decided to keep this VM as it is (Hyper-V stays on). Consequences,
all of them visible in the recorded outputs below:

- The 100 Hz demo controller misses periods **with no fault injected**. The
  rate comes in phases: between about 2 % and, in bad phases, 40 % of the
  periods. In bad phases a 10 ms timer fired on average every 11 to 15 ms (five
  `fljitter` runs on 2026-12-15), which points at the 15.6 ms default timer
  step of a Windows host (an
  inference from the numbers, not something that was traced). A separate host
  process requesting a 1 ms timer resolution for the duration of a measurement
  made no difference (tried once, 2026-12-15), so there is no known way to
  get a quiet phase on demand without changing the host setup. The Stage 1 acceptance item "zero misses when idle" is therefore
  **not met on this VM**. The cause is the platform timer, not the demo code:
  the same lateness shows up in `fljitter`, which does no I/O at all.
- Recovery times of the same fault vary: a killed driver was back after 5 ms
  to 61 ms in different runs. The demo budgets are 100 ms for that reason.
- Deadline verdicts can flip in a bad phase. FaultLine measures a baseline
  before each fault and only counts the excess, and the demo limit is 15
  periods, but a FAIL on `missed_deadlines_max` on this VM is not always the
  system's fault. `faultline doctor` reports the timer precision.
- A thread that keeps a virtual CPU busy without bound makes guest time nearly
  stop (an early experiment stalled the VM for minutes; it had to be
  restarted). `cpu-starve` is therefore ended by the CPU cycle counter and
  capped at 200 ms; runs of 10, 20, 50 and 100 ms completed normally.
- For the video: record a take in a quiet phase (run `faultline doctor` first;
  "0 of 200 more than one period late" is a good sign), and say that the
  target is a virtual machine.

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
| 3 | `faultline deploy --target <ip>` builds with `qcc`, copies over SSH, starts the demo system and the agent | pass |
| 3 | `faultline doctor --target <ip>` checks Node, toolchain, SSH, agent, control-loop status and timer precision | pass (warns about this VM's timers, as it should) |
| 3 | `faultline run examples/kill-sensor.scenario.yaml --target <ip>` prints PASS/FAIL with real numbers and writes JSON, HTML and JUnit reports | pass |
| 3 | exit codes: 0 (budgets met), 1 (scenario with a 1 ms budget), 2 (agent unreachable) | pass, all three observed |
| 3 | host quality gates: `npm run typecheck`, `npm run lint`, `npm test` | pass (15 tests at the last commit) |
| 4 | `faultline serve --target <ip>`: clicking **Kill** in the browser kills the process on the target; the node changes state and returns to healthy; the timeline shows the fault and recovery markers with the measured time | pass (screenshot `docs/img/dashboard-live.png` is from that session) |
| 4 | event log with target timestamps, report view with PASS/FAIL per check, HTML/JSON/JUnit export from the dashboard | pass |
| 4 | `faultline serve --simulate` (development mode, labelled in the UI) | pass |
| 5 | `hang`: driver stopped for 200 ms, answers 0.2 ms after release, control loop loses 20-34 periods, `BLOCKED` shows the controller REPLY-blocked on the driver | pass |
| 5 | `cpu-starve`: hogs on both CPUs at priority 33; `fault_end` after the requested time; excess misses measured | pass (the effect of short bursts is close to the VM's noise) |
| 5 | `slow-reply`: 10 replies delayed by 20 ms cost the loop about 16 periods | pass |
| 6 | `faultline campaign examples/demo.system.yaml --target <ip>` completes unattended (6 faults) and writes JSON, HTML, JUnit | pass |
| 6 | the dashboard shows the heat map from that run (`serve --campaign reports/campaign-demo.json`) | pass (screenshot `docs/img/dashboard-campaign.png`) |
| 2 | share of probe changes reported by process-manager events, 20 kills each (`scripts/probe-causes.mjs`) | driver: down 15/20, up 19/20; controller: 20/20 and 20/20 (see the review section) |
| 5 | `examples/all-faults.scenario.yaml` (every fault type in one run), re-run after the limit change | pass: 5 of 5 steps, exit code 0 |
| 7 | fresh `git clone`, then only the README quick start: `npm install`, `npm run build`, `deploy`, `doctor`, `run` | pass: PASS report, exit code 0 |
| 7 | codelab followed start to finish with the driver in `examples/codelab` (build with `qcc`, FAIL without a supervisor, PASS with `keepalive.sh`, hang, dashboard, clean-up) | pass; its output blocks are the recorded ones |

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

### Stage 3 evidence

Recorded when Stage 3 was finished (the runner printed an extra `inject` line
then, and the demo deadline limit was 10; it is 15 now).

```
$ npx faultline doctor --target <ip>
[ ok ] Node.js: 24.22.3
[ ok ] QNX toolchain: QNX SDP found, qcc GCC 12.2.0, variant gcc_ntox86_64
[ ok ] Target over SSH: QNX 8.0.0
[ ok ] Agent: faultd 0.1.0, protocol 1, QNX 8.0.0 (x86pc)
[ ok ] Control loop status: 436 cycles, period 10 ms
[warn] Target timer precision: 10 ms timer pulses arrive p50 89760 us / p99 99651 us / max 109234 us late; 190 of 200 more than one period late. Expect baseline deadline misses and inflated recovery times (typical for a virtual machine).

Ready.

$ npx faultline run examples/kill-sensor.scenario.yaml --target <ip>
FaultLine 0.1.0: scenario "kill-sensor" on system "demo"
step 1/1: kill sensor_drv
  inject kill -> sensor_drv
  PASS  recovered_within_ms: sensor_drv healthy again 21.678 ms after the fault (budget 100 ms)
  PASS  missed_deadlines_max: 4 missed in 525.158 ms, 2.1 expected from the baseline (4 in 995.275 ms): 2 attributed to the fault (max 10)
  ...
Result: PASS (1/1 steps met their budgets) on QNX 8.0.0
```

Recovery times of a killed driver observed so far on this VM: 5 ms to 61 ms
(the spread is the VM, see the top of this file). The demo budgets are 100 ms
for that reason.

### Stage 5 evidence (check lines of three scenario runs)

```
$ npx faultline run examples/hang-sensor.scenario.yaml --target <ip>
step 1/1: hang sensor_drv 200 ms
  PASS  recovered_within_ms: sensor_drv answered again 0.172 ms after it was released (budget 100 ms); unavailable for 211.897 ms in total
  PASS  missed_deadlines_max: 36 missed in 715.039 ms, 7.9 expected from the baseline (11 in 996.39 ms): 28 attributed to the fault (max 30)

$ npx faultline run examples/cpu-starve.scenario.yaml --target <ip>
step 1/1: cpu-starve prio 33 100 ms
  PASS  components_stayed_healthy: no watched component became unhealthy
  PASS  missed_deadlines_max: 14 missed in 612.455 ms, 9.8 expected from the baseline (16 in 995.764 ms): 4 attributed to the fault (max 25)

$ npx faultline run examples/slow-sensor.scenario.yaml --target <ip>
step 1/1: slow-reply sensor_drv 10 x 20 ms
  PASS  components_stayed_healthy: no watched component became unhealthy
  PASS  missed_deadlines_max: 21 missed in 712.735 ms, 5 expected from the baseline (7 in 997.591 ms): 16 attributed to the fault (max 30)
```

(The hang scenario's limit was 30 in that run and is 40 now.) A recorded agent
session with all three faults is in [PROTOCOL.md](PROTOCOL.md).

### Stage 6 evidence

```
$ npx faultline campaign examples/demo.system.yaml --target <ip>
FaultLine 0.1.0: blast-radius campaign on system "demo"
fault 1/6: kill sensor_drv
  PASS  recovered_within_ms: sensor_drv healthy again 35.213 ms after the fault (budget 100 ms)
  PASS  missed_deadlines_max: 24 missed in 538.462 ms, 27.5 expected from the baseline (51 in 996.791 ms): 0 attributed to the fault (max 15)
fault 2/6: kill actuator_drv
  PASS  recovered_within_ms: actuator_drv healthy again 39.625 ms after the fault (budget 100 ms)
  PASS  missed_deadlines_max: 19 missed in 542.575 ms, 26.1 expected from the baseline (48 in 996.101 ms): 0 attributed to the fault (max 15)
fault 3/6: kill controller
  PASS  recovered_within_ms: controller healthy again 23.686 ms after the fault (budget 100 ms)
  PASS  missed_deadlines_max: 3 missed in 524.003 ms, 25.2 expected from the baseline (48 in 996.828 ms): 0 attributed to the fault (max 15)
fault 4/6: hang sensor_drv 200 ms
  PASS  recovered_within_ms: sensor_drv answered again 0.281 ms after it was released (budget 100 ms); unavailable for 204.095 ms in total
  FAIL  missed_deadlines_max: 34 missed in 713.598 ms, 0 expected from the baseline (0 in 995.953 ms): 34 attributed to the fault (max 15)
fault 5/6: hang actuator_drv 200 ms
  PASS  recovered_within_ms: actuator_drv answered again 0.131 ms after it was released (budget 100 ms); unavailable for 201.403 ms in total
  FAIL  missed_deadlines_max: 39 missed in 704.211 ms, 19.1 expected from the baseline (27 in 996.638 ms): 20 attributed to the fault (max 15)
fault 6/6: hang controller 200 ms
  PASS  recovered_within_ms: controller answered again 0.22 ms after it was released (budget 100 ms); unavailable for 222.132 ms in total
  PASS  missed_deadlines_max: 28 missed in 726.6 ms, 16 expected from the baseline (22 in 996.244 ms): 12 attributed to the fault (max 15)

  fault                     sensor_drv  actuator_drv  controller  verdict
  ------------------------  ----------  ------------  ----------  -------
  kill sensor_drv           [35.2 ms]   ok            ok          PASS
  kill actuator_drv         ok          [39.6 ms]     ok          PASS
  kill controller           ok          ok            [23.7 ms]   PASS
  hang sensor_drv 200 ms    [0.3 ms]    ok            34 missed   FAIL
  hang actuator_drv 200 ms  ok          [0.1 ms]      20 missed   FAIL
  hang controller 200 ms    ok          ok            [0.2 ms]    PASS
  [..] = the faulted component itself (time measured against its budget)

Resilience score: 67% (4/6 faults inside every budget), slowest recovery 39.6 ms (kill actuator_drv)
Reports: reports/campaign-demo.json  reports/campaign-demo.html  reports/campaign-demo.junit.xml
```

The two FAIL rows are a genuine property of the demo system, not a tool
problem: a hung driver is never restarted (it did not die), and the control
loop is REPLY-blocked on it for the whole hang. The exit code of this campaign
is 1, as it should be.

### Stage 7 evidence (fresh clone, README quick start only)

```
$ npx faultline doctor --target <ip>
[ ok ] Node.js: 24.22.3
[ ok ] QNX toolchain: QNX SDP found, qcc GCC 12.2.0, variant gcc_ntox86_64
[ ok ] Target over SSH: QNX 8.0.0
[ ok ] Agent: faultd 0.1.0, protocol 1, QNX 8.0.0 (x86pc)
[ ok ] Control loop status: 691 cycles, period 10 ms
[warn] Target timer precision: 10 ms timer pulses arrive p50 1385 us / p99 5053 us / max 6418 us late; 0 of 200 more than one period late. Expect baseline deadline misses and inflated recovery times (typical for a virtual machine).

Ready.

$ npx faultline run examples/kill-sensor.scenario.yaml --target <ip>
FaultLine 0.1.0: scenario "kill-sensor" on system "demo"
step 1/1: kill sensor_drv
  PASS  recovered_within_ms: sensor_drv healthy again 15.246 ms after the fault (budget 100 ms)
  PASS  missed_deadlines_max: 5 missed in 520.747 ms, 2.6 expected from the baseline (5 in 996.283 ms): 2 attributed to the fault (max 15)
Result: PASS (1/1 steps met their budgets) on QNX 8.0.0
```

(The wording of the timer warning for the "0 late" case was shortened after
this run.)

## In progress

- Nothing.

## Blocked

- Nothing.

## Known weak spots (honest list)

- Deadline verdicts depend on the VM's phase. `all-faults.scenario.yaml`
  failed one of five steps in its first recorded run and passed all five in
  the re-run above; neither is guaranteed for the next run.
- The screenshot `docs/img/dashboard-live.png` was taken in a bad phase: its
  timeline shows about 30 % of the periods missed with no fault. It is what the
  target did at that moment.
- The explanation for the remaining "seen by poll" detections is a hypothesis.
- The effect of `cpu-starve` at 50-100 ms is of the same size as the VM's
  baseline noise, so it is measured but not impressive on this target.
- A hang of a plain process is "detected" only because the agent knows it
  stopped the process; an independent heartbeat probe is listed as future work.
- The first dashboard click in the embedded test browser was lost once while
  the viewport was being emulated; it worked on every other attempt and from a
  normal browser session. Rehearse the clicks before recording.
- The dashboard was checked at 1920x1080 and at a narrow width; no other sizes.
- Not tested: QEMU on Ubuntu, aarch64, physical hardware (the README says so).

## Next step

- Owner actions below.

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

- **Create the public GitHub repository and push.** Nothing has been pushed.
  Commits are authored with the GitHub no-reply address, as confirmed. Check
  that GitHub shows "Apache-2.0" in the About section after the push.
- **Record the demo video** (under 3 minutes) following
  [video-script.md](video-script.md) and upload it to YouTube (public,
  English, no third-party trademarks, no unlicensed music).
- **Fill in and submit the Devpost page** with [devpost.md](devpost.md)
  (category: Developer Tooling & Host Tools). Replace the three URL
  placeholders.
- **Codelab bonus:** check the exact requirements on the rules page. The
  codelab is `docs/codelab.md`; its URL will be the GitHub URL of that file
  unless the rules ask for another format.
- Ask the organizers whether a `mkqnximage` VirtualBox VM is an accepted
  target (the README states exactly what was tested).
- Local-only leak guard: `.git/hooks/pre-commit` rejects personal paths,
  addresses and private files. It is not part of the repository; keep it if
  you commit by hand.
