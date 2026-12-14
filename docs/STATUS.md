# Verification status

What was run on the QNX 8.0 target, with which result. The target is a virtual
machine running the real QNX 8.0 kernel and the real target binaries; no
physical hardware was used. Output blocks are
pasted from the runs; `<target-ip>` replaces the address.

## Tested configuration

| | |
|---|---|
| Target | QNX OS 8.0.0 virtual machine, x86_64, 2 virtual CPUs, built with QNX's own image tool `mkqnximage` (`--type=vbox`) |
| Hypervisor | VirtualBox 7.2 on a Windows 11 host with Hyper-V active (VirtualBox runs on the Windows Hypervisor Platform; guest timers are coarse, see below) |
| Toolchain | QNX SDP 8.0 hosted on Windows, `qcc -Vgcc_ntox86_64`, GCC 12.2.0 |
| Host tools | Node.js 24.22.3 |
| Demo control loop | 100 ms period (`examples/demo.system.yaml`), unless a row says 10 ms |

Not tested: aarch64 and physical hardware. `mkqnximage --type=qemu` builds the
same system for QEMU on a Linux host; that image has not been run here.

## Recorded runs

| Check | Result |
|-------|--------|
| Target build, `-Wall -Wextra -Werror` | clean |
| Host: `npm run typecheck`, `npm run lint`, `npm test` | pass, 17 tests |
| `hello` built with `qcc` on the host, run on the target | prints `QNX 8.0.0`, `_NTO_VERSION=800` |
| `faultline deploy`, `faultline doctor` | pass; `doctor` output below |
| `run examples/kill-sensor.scenario.yaml` | PASS, exit 0: recovered in 40.93 ms (budget 100 ms), 1 period lost (limit 2). Output below |
| `run examples/hang-sensor.scenario.yaml` | PASS: answering 0.264 ms after release, unavailable 208.663 ms, 2 periods lost (limit 3) |
| `run examples/all-faults.scenario.yaml` | PASS 5/5: kill driver 39.031 ms, kill controller 21.207 ms, hang 200 ms 2 periods, slow-reply 4 x 150 ms 6 periods (limit 8), cpu-starve 200 ms 1 period (limit 3) |
| `campaign examples/demo.system.yaml` (200 ms hangs) | 6/6 inside every budget, exit 0; slowest recovery 79.7 ms; each fault costs the loop 0-2 periods |
| `campaign ... --hang-ms 500` | 3/6, exit 1: the three hang rows lose 4 periods against a limit of 2. Matrix below |
| Exit codes | 0 (pass), 1 (scenario with a 1 ms budget; campaign above), 2 (agent unreachable; loop period differs from the system map) |
| 10 ms variant (`demo-100hz.system.yaml`) | deploys and runs: `kill-sensor-100hz` PASS, 43.074 ms, 6 periods lost (limit 15). `doctor` warns that this VM does not keep 10 ms |
| Dashboard (`faultline serve`) | Kill and Hang from the browser act on the target; states, timeline markers, event log, report and campaign tabs checked at 1920x1080. Screenshots in `docs/img` are from those sessions |
| Codelab, start to finish | driver built with `qcc`; FAIL (exit 1) with nothing restarting it; PASS in 8.671 ms with `keepalive.sh`; hang: answering 0.184 ms after release, unavailable 302.91 ms |
| Fresh clone, README quick start only | PASS: 26.655 ms, 1 period lost |

### How detections are made (20 kills per component)

`node scripts/probe-causes.mjs` counts whether the first "down" and the first
"up" report of each kill came from a process-manager event or from the
safety-net poll.

```
$ node scripts/probe-causes.mjs --target <target-ip> --count 20
"down" detections: 15 of 20 by process-manager events, 5 by poll  {"pathspace":15,"poll":5}
"up" detections:   19 of 20 by process-manager events, 1 by poll  {"pathspace":19,"poll":1}
recovery_ms: min 12.7  median 36.3  max 56.1

$ node scripts/probe-causes.mjs --target <target-ip> --count 20 --component controller
"down" detections: 20 of 20 by process-manager events, 0 by poll  {"death":20}
"up" detections:   20 of 20 by process-manager events, 0 by poll  {"create":20}
recovery_ms: min 11.2  median 16.2  max 21.6
```

The "down" reports that came from the poll were early, not late: 0.8-2.4 ms
after the kill, before the process manager had reported anything. They cluster
right after the fault command arrives. A plausible explanation, not verified,
is that the network packet wakes the idle virtual CPU and the overdue poll
timer fires at that moment.

### Idle deadline misses by period

No fault injected, no client connected to the agent, three windows of 30 s per
period. The controller and `fljitter` shared each window. 100 ms is the
shortest period with less than 1 % misses in all three runs, which is why the
demo uses it.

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

### doctor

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
```

### kill-sensor

```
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
```

### Campaign with 500 ms hangs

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

## Known limitations

- The numbers above are from a virtual machine with coarse timers and are not
  hard real-time figures. The same kill recovered in 5 ms to 80 ms in different
  runs.
- The choice of 100 ms rests on three runs of 30 s per period on one day. 50 ms
  passed two of three; the 5 s sample `doctor` takes can come out in favour of
  50 ms, as in the block above.
- At 10 ms the idle miss rate on this VM varies between 4 % and 34 %, so
  deadline verdicts at that period depend on when the run happens.
- In a default campaign a 200 ms hang costs 1-2 periods against a limit of 2:
  it has passed in every run, with no margin.
- `cpu-starve` is capped at 200 ms, two periods of the demo loop; it costs 1-2
  periods. An unbounded busy loop stalls this VM for minutes, which is why the
  hog ends on the CPU cycle counter and the cap is low.
- A hang of a plain process is reported because the agent stopped it itself.
  Nothing in the demo system detects a hang; a heartbeat probe is not
  implemented.
- `open()` on a path whose server is stopped can block the agent's probe; it
  keeps descriptors open, so this only matters for a hang injected right after
  a kill.
- A separate host process requesting a 1 ms timer resolution did not improve
  the guest's timers (tried once). There is no known way to get precise timers
  on this VM without changing the host setup.
- The High Availability Manager is not part of this SDP installation (no `ham`
  binary on the target image, no `<ha/ham.h>`), so it is not used.
