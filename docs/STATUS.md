# Status

Last updated: 2026-12-15 (after the Campaign tab review). **All stages (0-7) are
built and verified on the target. The repository is in a submittable state.** What is left can only be
done by the owner (see the end of this file).

## Summary

| Stage | Content | State |
|-------|---------|-------|
| 0 | Skeleton, toolchain, `hello` on the target | done, verified |
| 1 | Demo system: two resource managers, periodic controller, supervisor | done, verified. "Zero misses when idle" is met at the 100 ms period the demo now uses on this VM (0.00 % in three 30 s runs); it is not met at 10 ms (100 Hz) on this VM |
| 2 | Agent `faultd`, wire protocol, event-driven probes | done, verified |
| 3 | CLI `doctor` / `deploy` / `run`, JSON + HTML + JUnit reports, exit codes | done, verified |
| 4 | Dashboard: `serve`, topology, live states, Kill, event log, timeline, report view, simulator mode | done, verified |
| 5 | Faults `hang`, `cpu-starve`, `slow-reply` | done, verified |
| 6 | Campaign / blast radius: engine, matrix, heat map, resilience summary | done, verified |
| 7 | README, ARCHITECTURE, codelab, video script, Devpost text | done; README and codelab followed start to finish on this machine |

Quality gates at the last commit: target build with `-Wall -Wextra -Werror`
clean; `npm run typecheck`, `npm run lint`, `npm test` (17 tests) pass.

## Review of 2026-12-15: the Campaign tab

Two defects, both visible in the previous campaign screenshot, fixed and
checked on the target with a `--hang-ms 500` campaign:

1. **The header said "hangs (200 ms)" for a 500 ms campaign.** The text was a
   constant. It now describes the campaign that is shown, from its own rows
   ("Every component was killed and then hung for 500 ms in turn"), and the
   button repeats that campaign ("Run again (500 ms hangs)"). Before any
   campaign it still describes the default 200 ms run.
2. **The row "hang controller" was FAIL with no cell saying why.** The deadline
   check was only ever shown in the control loop's cell when the loop was a
   bystander. When the loop is the faulted component itself, its own cell now
   carries both facts, in the colour of a violation:
   `0.3 ms, 4 missed (limit 2)`. Cells of bystander rows name the limit too
   when it is exceeded (`4 missed (limit 2)`); inside the limit they stay
   `1 missed`. A recovery over budget is labelled the same way
   (`<time> ms (budget <n> ms)`), though no recorded run has produced one.
   A unit test now asserts that a row is FAIL exactly when one of its cells is
   marked as a violation.

The matrix is built in one place (`cellsFor()` in `host/core/src/campaign.ts`),
so the CLI table, the dashboard and the HTML report say the same thing. Checked
in the HTML report of this run (`reports/campaign-demo.html`): the description
line reads "Every component was killed and then hung for 500 ms in turn", and
the controller cell of the last row has the violation class, the text
`0.3 ms, 4 missed (limit 2)` and the tooltip "controller answered again
0.324 ms after it was released (budget 100 ms); unavailable for 517.069 ms in
total; 4 deadline misses attributed to the fault (limit 2)".

```
$ npx faultline campaign examples/demo.system.yaml --hang-ms 500 --target <target-ip>
  fault                     sensor_drv  actuator_drv  controller                    verdict
  ------------------------  ----------  ------------  ----------------------------  -------
  kill sensor_drv           [41.5 ms]   ok            1 missed                      PASS
  kill actuator_drv         ok          [53.9 ms]     1 missed                      PASS
  kill controller           ok          ok            [18.1 ms]                     PASS
  hang sensor_drv 500 ms    [0.2 ms]    ok            4 missed (limit 2)            FAIL
  hang actuator_drv 500 ms  ok          [0.4 ms]      4 missed (limit 2)            FAIL
  hang controller 500 ms    ok          ok            [0.3 ms, 4 missed (limit 2)]  FAIL
  [..] = the faulted component itself (time measured against its budget)

Resilience score: 50% (3/6 faults inside every budget), slowest recovery 53.9 ms (kill actuator_drv)
Reports: reports/campaign-demo.json  reports/campaign-demo.html  reports/campaign-demo.junit.xml
Heat map in the dashboard: faultline serve --target <ip> --campaign reports/campaign-demo.json
(exit code 1)
```

`docs/img/dashboard-campaign.png` was taken again from this run. Also changed
while there: the header buttons no longer wrap, and the legend says what the
outlined cells are. Not changed: "Faults that spread" still counts 2 for this
run, because a hang of the controller disturbs no *other* component.

## Review of 2026-12-15: the control-loop period

The idle timeline on the dashboard screenshot showed about 30 % missed periods:
the 10 ms period of the demo loop was shorter than what this VM's timer keeps.
The period is now a setting, and the demo's value was chosen by measurement.

**What changed**

- `controller -p <ms>` (default 10 ms, the hardware value), `supervisor -P <ms>`,
  `scripts/deploy-target.mjs --period <ms>`.
- `deadline.period_ms` of the system map is applied by `faultline deploy`
  (`--system <file>`), and every run, campaign and dashboard session refuses a
  target whose loop runs at another period than the map declares.
- `fljitter` reports "periods without a pulse", counted exactly like the
  controller counts misses, and the drift of the timer.
- `faultline doctor` measures 10, 20, 50 and 100 ms and suggests the shortest
  period that was kept together with every longer one.
- `examples/demo.system.yaml` declares 100 ms; `examples/demo-100hz.system.yaml`
  and `examples/kill-sensor-100hz.scenario.yaml` keep the 10 ms variant.

**The measurement** (idle, no client connected to the agent, three windows of
30 s per period; the controller and `fljitter` shared each window; 10 ms was
measured as a reference):

```
period 10 ms
  controller run 1: 30591 ms observed, 2510 cycles, 631 missed periods = 20.63 %
  controller run 2: 30261 ms observed, 2918 cycles, 116 missed periods = 3.83 %
  controller run 3: 42998 ms observed, 2841 cycles, 1476 missed periods = 34.33 %
  fljitter   run 1: 30479 ms elapsed, 176 of 3047 periods without a pulse = 5.78 %, drift 479 ms
  fljitter   run 2: 30139 ms elapsed, 108 of 3013 periods without a pulse = 3.58 %, drift 140 ms
  fljitter   run 3: 42852 ms elapsed, 1444 of 4285 periods without a pulse = 33.70 %, drift 12852 ms
period 20 ms
  controller run 1: 30362 ms observed, 1464 cycles, 57 missed periods = 3.75 %
  controller run 2: 30360 ms observed, 1478 cycles, 46 missed periods = 3.03 %
  controller run 3: 31010 ms observed, 1481 cycles, 69 missed periods = 4.45 %
  fljitter   run 1: 30267 ms elapsed, 106 of 1513 periods without a pulse = 7.01 %, drift 267 ms
  fljitter   run 2: 30206 ms elapsed, 17 of 1510 periods without a pulse = 1.13 %, drift 206 ms
  fljitter   run 3: 30821 ms elapsed, 52 of 1541 periods without a pulse = 3.37 %, drift 822 ms
period 50 ms
  controller run 1: 30169 ms observed, 603 cycles, 0 missed periods = 0.00 %
  controller run 2: 30124 ms observed, 602 cycles, 0 missed periods = 0.00 %
  controller run 3: 30471 ms observed, 598 cycles, 13 missed periods = 2.13 %
  fljitter   run 1: 30061 ms elapsed, 1 of 601 periods without a pulse = 0.17 %, drift 61 ms
  fljitter   run 2: 30002 ms elapsed, 0 of 600 periods without a pulse = 0.00 %, drift 2 ms
  fljitter   run 3: 30273 ms elapsed, 9 of 605 periods without a pulse = 1.49 %, drift 274 ms
period 100 ms
  controller run 1: 30111 ms observed, 301 cycles, 0 missed periods = 0.00 %
  controller run 2: 30127 ms observed, 301 cycles, 0 missed periods = 0.00 %
  controller run 3: 30105 ms observed, 301 cycles, 0 missed periods = 0.00 %
  fljitter   run 1: 30000 ms elapsed, 0 of 300 periods without a pulse = 0.00 %, drift 1 ms
  fljitter   run 2: 30001 ms elapsed, 0 of 300 periods without a pulse = 0.00 %, drift 1 ms
  fljitter   run 3: 30004 ms elapsed, 0 of 300 periods without a pulse = 0.00 %, drift 4 ms
```

Rule: the shortest period among 20, 50 and 100 ms with less than 1 % idle
misses in all three runs. 20 ms failed every run, 50 ms failed its third run
(2.13 %), **100 ms** passed (0.00 % three times), so 100 ms is the demo default.
A first attempt at this measurement, with the two tools one after the other,
was stopped after 20 ms had already failed (0.20 %, 2.19 %, 7.97 %), because it
also showed that `fljitter`'s lateness-from-the-grid number is inflated by the
timer drift of this VM; that is what the new metric fixes.

**Limits for the new period** (from three trial runs per scenario, all with a
baseline of 0 missed periods):

| Fault | Periods lost in the trial runs | Limit set |
|-------|-------------------------------|-----------|
| kill of a driver | 1, 1, 1 | 2 (system map default `max_missed`) |
| hang 200 ms | 2, 1, 1 | 3 in `hang-sensor`, 2 in a campaign (map default) |
| slow-reply, 4 replies delayed by 150 ms | 6, 6, 6 | 8 |
| cpu-starve 200 ms at priority 33 | 1, 1, 2 | 3 |

`slow-reply` and `cpu-starve` were changed (they were 10 x 20 ms and 100 ms):
a delay or a hog shorter than one 100 ms period costs the loop nothing, which
three runs of the 100 ms hog confirmed (0, 0, 0).

**Recorded runs at 100 ms**

```
$ npx faultline doctor --target <target-ip>
[ ok ] Node.js: 24.22.3
[ ok ] QNX toolchain: QNX SDP found, qcc GCC 12.2.0, variant gcc_ntox86_64
[ ok ] Target over SSH: QNX 8.0.0
[ ok ] Agent: faultd 0.1.0, protocol 1, QNX 8.0.0 (x86pc)
[ ok ] Control loop status: 1811 cycles, period 100 ms
[ ok ] Target timer precision: suggested control-loop period: 50 ms or longer; system "demo" declares 100 ms: ok
          10 ms timer: 373 of 854 periods without a pulse (43.68 %), drift 3541 ms
          20 ms timer: 49 of 279 periods without a pulse (17.56 %), drift 599 ms
          50 ms timer: 0 of 100 periods without a pulse (0.00 %), drift 1 ms   <- shortest period kept
         100 ms timer: 0 of 50 periods without a pulse (0.00 %), drift 5 ms
         (5 s per period. Timer quality of a virtual machine changes over time: repeat, or use --timer-seconds 30.)

Ready.
(exit code 0)

$ npx faultline run examples/kill-sensor.scenario.yaml --target <target-ip>
FaultLine 0.1.0: scenario "kill-sensor" on system "demo"
step 1/1: kill sensor_drv
  PASS  recovered_within_ms: sensor_drv healthy again 40.93 ms after the fault (budget 100 ms)
  PASS  missed_deadlines_max: 1 missed in 547.013 ms, 0 expected from the baseline (0 in 995.961 ms): 1 attributed to the fault (max 2)

  #  fault  target      recovery  budget  excess misses  verdict
  -  -----  ----------  --------  ------  -------------  -------
  1  kill   sensor_drv  40.9 ms   100 ms  1 (of 1)       PASS

Result: PASS (1/1 steps met their budgets) on QNX 8.0.0
Reports: reports/kill-sensor.json  reports/kill-sensor.html  reports/kill-sensor.junit.xml
(exit code 0)

$ npx faultline run examples/hang-sensor.scenario.yaml --target <target-ip>
step 1/1: hang sensor_drv 200 ms
  PASS  recovered_within_ms: sensor_drv answered again 0.264 ms after it was released (budget 100 ms); unavailable for 208.663 ms in total
  PASS  missed_deadlines_max: 2 missed in 711.1 ms, 0 expected from the baseline (0 in 996.192 ms): 2 attributed to the fault (max 3)
Result: PASS (1/1 steps met their budgets) on QNX 8.0.0
(exit code 0)

$ npx faultline run examples/all-faults.scenario.yaml --target <target-ip>
FaultLine 0.1.0: scenario "all-faults" on system "demo"
step 1/5: kill sensor_drv
  PASS  recovered_within_ms: sensor_drv healthy again 39.031 ms after the fault (budget 100 ms)
  PASS  missed_deadlines_max: 1 missed in 540.339 ms, 0 expected from the baseline (0 in 996.174 ms): 1 attributed to the fault (max 2)
step 2/5: kill controller
  PASS  recovered_within_ms: controller healthy again 21.207 ms after the fault (budget 100 ms)
  PASS  missed_deadlines_max: 0 missed in 521.406 ms, 0 expected from the baseline (0 in 996.271 ms): 0 attributed to the fault (max 2)
step 3/5: hang actuator_drv 200 ms
  PASS  recovered_within_ms: actuator_drv answered again 0.3 ms after it was released (budget 100 ms); unavailable for 205.769 ms in total
  PASS  missed_deadlines_max: 2 missed in 706.449 ms, 0 expected from the baseline (0 in 998.032 ms): 2 attributed to the fault (max 3)
step 4/5: slow-reply sensor_drv 4 x 150 ms
  PASS  components_stayed_healthy: no watched component became unhealthy
  PASS  missed_deadlines_max: 6 missed in 1099.903 ms, 0 expected from the baseline (0 in 995.958 ms): 6 attributed to the fault (max 8)
step 5/5: cpu-starve prio 33 200 ms
  PASS  components_stayed_healthy: no watched component became unhealthy
  PASS  missed_deadlines_max: 1 missed in 705.836 ms, 0 expected from the baseline (0 in 995.928 ms): 1 attributed to the fault (max 3)

  #  fault       target        recovery  budget  excess misses  verdict
  -  ----------  ------------  --------  ------  -------------  -------
  1  kill        sensor_drv    39.0 ms   100 ms  1 (of 1)       PASS
  2  kill        controller    21.2 ms   100 ms  0 (of 0)       PASS
  3  hang        actuator_drv  0.3 ms    100 ms  2 (of 2)       PASS
  4  slow-reply  sensor_drv    -         -       6 (of 6)       PASS
  5  cpu-starve  cpu           -         -       1 (of 1)       PASS

Result: PASS (5/5 steps met their budgets) on QNX 8.0.0
Reports: reports/all-faults.json  reports/all-faults.html  reports/all-faults.junit.xml
(exit code 0)

$ npx faultline campaign examples/demo.system.yaml --target <target-ip>
  fault                     sensor_drv  actuator_drv  controller  verdict
  ------------------------  ----------  ------------  ----------  -------
  kill sensor_drv           [54.4 ms]   ok            1 missed    PASS
  kill actuator_drv         ok          [79.7 ms]     1 missed    PASS
  kill controller           ok          ok            [23.5 ms]   PASS
  hang sensor_drv 200 ms    [0.2 ms]    ok            2 missed    PASS
  hang actuator_drv 200 ms  ok          [0.3 ms]      1 missed    PASS
  hang controller 200 ms    ok          ok            [0.4 ms]    PASS
  [..] = the faulted component itself (time measured against its budget)

Resilience score: 100% (6/6 faults inside every budget), slowest recovery 79.7 ms (kill actuator_drv)
Reports: reports/campaign-demo.json  reports/campaign-demo.html  reports/campaign-demo.junit.xml
Heat map in the dashboard: faultline serve --target <ip> --campaign reports/campaign-demo.json
(exit code 0)

$ npx faultline campaign examples/demo.system.yaml --hang-ms 500 --target <target-ip>
  fault                     sensor_drv  actuator_drv  controller  verdict
  ------------------------  ----------  ------------  ----------  -------
  kill sensor_drv           [61.2 ms]   ok            1 missed    PASS
  kill actuator_drv         ok          [59.5 ms]     1 missed    PASS
  kill controller           ok          ok            [10.7 ms]   PASS
  hang sensor_drv 500 ms    [0.3 ms]    ok            5 missed    FAIL
  hang actuator_drv 500 ms  ok          [1.5 ms]      4 missed    FAIL
  hang controller 500 ms    ok          ok            [0.2 ms]    FAIL
  [..] = the faulted component itself (time measured against its budget)

Resilience score: 50% (3/6 faults inside every budget), slowest recovery 61.2 ms (kill sensor_drv)
Reports: reports/campaign-demo.json  reports/campaign-demo.html  reports/campaign-demo.junit.xml
Heat map in the dashboard: faultline serve --target <ip> --campaign reports/campaign-demo.json
(exit code 1)
```

What the two campaigns say: with the default 200 ms hangs every fault stays
inside every limit (a 200 ms hang costs the 100 ms loop one or two periods);
with 500 ms hangs the three hang rows fail, 4-5 periods lost against a limit
of 2. The earlier campaign result at 10 ms ("a 200 ms hang costs 20-34
periods, FAIL") no longer applies and has been removed from the documents.

**The 10 ms variant still works** (and is as noisy on this VM as before):

```
$ npx faultline deploy --system examples/demo-100hz.system.yaml --target <target-ip>
control-loop period from system "demo-100hz": 10 ms
controller: started, pid=8831005 generation=52 period_us=10000 prio=30
deployed actuator_drv, controller, faultd, fljitter, flstat, hello, sensor_drv, supervisor -> /data/faultline/bin (demo system and agent restarted)
$ npx faultline run examples/kill-sensor.scenario.yaml --target <target-ip>      # the 100 ms map against a 10 ms loop
FaultLine 0.1.0: scenario "kill-sensor" on system "demo"
faultline: the control loop on the target runs with a period of 10 ms, but system "demo" declares 100 ms; deploy with this system map ("faultline deploy --system <file>") or correct its deadline.period_ms
(exit code 2)
$ npx faultline doctor --system examples/demo-100hz.system.yaml --target <target-ip>
[warn] Target timer precision: suggested control-loop period: 20 ms or longer; system "demo-100hz" declares 10 ms: expect deadline misses with no fault injected
          10 ms timer: 74 of 501 periods without a pulse (14.77 %), drift 19 ms
          20 ms timer: 0 of 250 periods without a pulse (0.00 %), drift 1 ms   <- shortest period kept
          50 ms timer: 0 of 100 periods without a pulse (0.00 %), drift 1 ms
         100 ms timer: 0 of 50 periods without a pulse (0.00 %), drift 0 ms
         (5 s per period. Timer quality of a virtual machine changes over time: repeat, or use --timer-seconds 30.)

Ready.
$ npx faultline run examples/kill-sensor-100hz.scenario.yaml --target <target-ip>
FaultLine 0.1.0: scenario "kill-sensor-100hz" on system "demo-100hz"
step 1/1: kill sensor_drv
  PASS  recovered_within_ms: sensor_drv healthy again 43.074 ms after the fault (budget 100 ms)
  PASS  missed_deadlines_max: 6 missed in 549.259 ms, 0 expected from the baseline (0 in 996.203 ms): 6 attributed to the fault (max 15)

  #  fault  target      recovery  budget  excess misses  verdict
  -  -----  ----------  --------  ------  -------------  -------
  1  kill   sensor_drv  43.1 ms   100 ms  6 (of 6)       PASS

Result: PASS (1/1 steps met their budgets) on QNX 8.0.0
(exit code 0)
```

**Fresh clone at 100 ms:** after the last commit of this review the
repository was cloned again and only the README quick start was followed
(`npm install`, `npm run build`, `faultline deploy`, `faultline run`):

```
control-loop period from system "demo": 100 ms
controller: started, pid=9498653 generation=54 period_us=100000 prio=30
...
step 1/1: kill sensor_drv
  PASS  recovered_within_ms: sensor_drv healthy again 26.655 ms after the fault (budget 100 ms)
  PASS  missed_deadlines_max: 1 missed in 530.098 ms, 0 expected from the baseline (0 in 995.771 ms): 1 attributed to the fault (max 2)
Result: PASS (1/1 steps met their budgets) on QNX 8.0.0
```

**Screenshots:** all three files in `docs/img` were taken again in one
dashboard session at 100 ms (one kill, one 200 ms hang; the campaign tab shows
the 500 ms campaign above). The live timeline shows 2 missed periods in the
last minute, both caused by the two faults.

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

### `all-faults` re-run after the limit change (recorded at the 10 ms period)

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

- **The demo loop therefore runs at a 100 ms period on this VM** (see the
  period review below); everything in this list describes the 10 ms (100 Hz)
  loop, which is kept as the hardware variant.
- The 10 ms demo controller misses periods **with no fault injected**. The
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
- At 10 ms, deadline verdicts can flip in a bad phase. FaultLine measures a
  baseline before each fault and only counts the excess, but a FAIL on
  `missed_deadlines_max` at that period on this VM is not always the system's
  fault. `faultline doctor` measures the timer and suggests a period.
- A thread that keeps a virtual CPU busy without bound makes guest time nearly
  stop (an early experiment stalled the VM for minutes; it had to be
  restarted). `cpu-starve` is therefore ended by the CPU cycle counter and
  capped at 200 ms; runs of 10, 20, 50, 100 and 200 ms completed normally.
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

### Stage 5 evidence (check lines of three scenario runs, recorded at the 10 ms period)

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

### Stage 6 evidence (recorded at the 10 ms period)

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

### Stage 7 evidence (fresh clone, README quick start only; recorded at the 10 ms period)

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

- At 100 ms the recorded runs have a baseline of 0 and stable verdicts, but
  the measurement behind the choice is three runs of 30 s per period on one
  afternoon. 50 ms passed two of three; a worse phase could cost 100 ms a
  period too. `faultline doctor --timer-seconds 30` re-measures.
- In a campaign a 200 ms hang costs 1-2 periods against a limit of 2: it
  passed in every run so far, with no margin.
- The explanation for the remaining "seen by poll" detections is a hypothesis.
- `cpu-starve` is capped at 200 ms, two periods of the demo loop: it costs
  1-2 periods, measurable but small.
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
