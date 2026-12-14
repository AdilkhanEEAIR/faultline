# Codelab: fault-test your own QNX resource manager in 15 minutes

In this codelab you write a tiny QNX resource manager, crash it on purpose on a
real QNX 8.0 target, and get a number: **how long was my driver gone?** You
will see FaultLine report a failure when nothing restarts the driver, a pass
once something does, and you will end with a check you can put into CI.

It is self-contained: every file it uses is in this repository under
[`examples/codelab/`](../examples/codelab), and every output block below was
recorded by following these exact steps on the tested configuration
(QNX 8.0.0 x86_64 virtual machine built with `mkqnximage`, VirtualBox,
Windows 11 host). Your numbers will differ.

**What you will learn**

- how a QNX resource manager registers a path and answers `read()`
- how FaultLine decides that a component is "healthy" and measures its recovery
  on the target's own clock
- why QNX's fault isolation is only half of the story: the kernel contains the
  crash, but *something* has to bring the driver back
- how to turn "it should recover" into a pass/fail check with an exit code

## 0. What you need (2 min)

| | |
|---|---|
| Host | Windows, Linux or macOS with **Node.js 22.18+** and an `ssh`/`scp` client |
| Toolchain | **QNX SDP 8.0** in `~/qnx800`, or anywhere else with `QNX_SDP_DIR` pointing to it |
| Target | A **QNX 8.0** system you can reach over SSH as `root`, with a writable `/data` (a `mkqnximage` virtual machine is fine) |

In every command below, replace `<target-ip>` with the address of your target
(for a `mkqnximage` VM: `mkqnximage --getip`). Run the commands from the
repository root. The examples use PowerShell / a POSIX shell; in **Git Bash**
prefix commands that contain a remote path such as `/data/codelab` with
`MSYS_NO_PATHCONV=1`, otherwise Git Bash rewrites the path.

## 1. Install FaultLine and put its agent on the target (3 min)

```
npm install
npm run build
npx faultline deploy --target <target-ip>
npx faultline doctor --target <target-ip>
```

`deploy` cross-compiles the agent `faultd` (and the bundled demo system) with
`qcc`, copies it to `/data/faultline` and starts it. `doctor` should end with
`Ready.` It also measures the target's timer and suggests a control-loop
period; that matters for the bundled demo system (see the README), not for the
driver you are about to write, which has no periodic loop.

The agent is the only FaultLine piece that runs on the target. It injects the
faults and takes all timestamps there, so no measurement ever includes the
network.

## 2. Write the driver (2 min)

Open [`examples/codelab/mydrv.c`](../examples/codelab/mydrv.c). It is the
smallest useful resource manager: about 80 lines that register `/dev/mydrv` and
answer `read()` with one line of text. The part that makes it a QNX driver is
this:

```c
dispatch_t *dpp = dispatch_create();                       /* a channel to receive messages on */
iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &connect_funcs,   /* default POSIX handlers ...       */
                 _RESMGR_IO_NFUNCS, &io_funcs);
io_funcs.read = io_read;                                   /* ... except read(), which is ours */
iofunc_attr_init(&attr, S_IFCHR | 0444, NULL, NULL);
resmgr_attach(dpp, &rattr, "/dev/mydrv", _FTYPE_ANY, 0,    /* take over the path               */
              &connect_funcs, &io_funcs, &attr);
for (;;) {
    ctp = dispatch_block(ctp);                             /* wait for a client message        */
    dispatch_handler(ctp);                                 /* call the matching handler        */
}
```

The driver is an ordinary process. When a client calls `open("/dev/mydrv")`,
the kernel passes a message to this process; when the process dies, the path
disappears and the clients get an error. Nothing else in the system is harmed.
That is QNX's fault isolation, and it is what we are about to test.

## 3. Build it and start it on the target (2 min)

```
node scripts/qcc.mjs -Vgcc_ntox86_64 -Wall -Wextra -o target/build/codelab/mydrv examples/codelab/mydrv.c
```

`scripts/qcc.mjs` is `qcc` with the toolchain environment already set up (no
`qnxsdp-env` needed). For an aarch64 target use `-Vgcc_ntoaarch64le`. Copy the
binary and a small helper script to the target, start the driver, and read
from it:

```
$ node scripts/target-copy.mjs --target <target-ip> --to /data/codelab target/build/codelab/mydrv examples/codelab/keepalive.sh
copied mydrv, keepalive.sh -> /data/codelab
(exit code 0)
```

```
$ node scripts/target-exec.mjs --target <target-ip> "(/data/codelab/mydrv > /dev/null 2>&1 < /dev/null &); sleep 1; cat /dev/mydrv"
hello from mydrv (pid 4005918), read #1
(exit code 0)
```

Your driver is live on QNX.

## 4. Tell FaultLine about your system (1 min)

FaultLine works on any system that is described in a *system map*. Yours has
one component ([`examples/codelab/mydrv.system.yaml`](../examples/codelab/mydrv.system.yaml)):

```yaml
name: codelab
components:
  - name: mydrv
    probe: { type: path, path: /dev/mydrv }   # healthy when the driver answers a message
    budget_ms: 200                            # it must be back within 200 ms
```

- `probe: path` means: the component is healthy when the resource manager
  behind that path answers a message. FaultLine sends it an `fstat()`, which
  the default handlers answer without touching your driver's data.
- `budget_ms` is your requirement: after a fault, the driver has to be healthy
  again within this time.

The fault to inject goes into a *scenario*
([`examples/codelab/kill-mydrv.scenario.yaml`](../examples/codelab/kill-mydrv.scenario.yaml)):

```yaml
name: kill-mydrv
system: mydrv.system.yaml
steps:
  - fault: kill
    target: mydrv
```

## 5. Crash it (1 min)

```
$ npx faultline run examples/codelab/kill-mydrv.scenario.yaml --target <target-ip>   # nothing restarts the driver yet
FaultLine 0.1.0: scenario "kill-mydrv" on system "codelab"
step 1/1: kill mydrv
  FAIL  recovered_within_ms: mydrv did not recover within 4000 ms

  #  fault  target  recovery       budget  excess misses  verdict
  -  -----  ------  -------------  ------  -------------  -------
  1  kill   mydrv   not recovered  200 ms  -              FAIL

Result: FAIL (0/1 steps met their budgets) on QNX 8.0.0
Reports: reports/kill-mydrv.json  reports/kill-mydrv.html  reports/kill-mydrv.junit.xml
(exit code 1)
```

**FAIL**, and the exit code is 1. FaultLine sent `SIGKILL` to your driver and
then waited for `/dev/mydrv` to answer again. It never did, because nothing
restarts it. The microkernel did its part (the rest of the system is fine, you
can still log in), but recovery is a property of *your* system design, and
this design has none. This is exactly the assumption FaultLine exists to test.

Open `reports/kill-mydrv.html` in a browser to see the same result as a report.

## 6. Add a supervisor and crash it again (2 min)

The helper you copied earlier,
[`examples/codelab/keepalive.sh`](../examples/codelab/keepalive.sh), is the
simplest possible supervisor: a loop that starts `mydrv` again whenever it
exits. Start it and repeat the test:

```
$ node scripts/target-exec.mjs --target <target-ip> "(sh /data/codelab/keepalive.sh > /dev/null 2>&1 < /dev/null &); sleep 1; cat /dev/mydrv"
hello from mydrv (pid 4071455), read #1
(exit code 0)
```

```
$ npx faultline run examples/codelab/kill-mydrv.scenario.yaml --target <target-ip>   # with keepalive.sh
FaultLine 0.1.0: scenario "kill-mydrv" on system "codelab"
step 1/1: kill mydrv
  PASS  recovered_within_ms: mydrv healthy again 8.671 ms after the fault (budget 200 ms)

  #  fault  target  recovery  budget  excess misses  verdict
  -  -----  ------  --------  ------  -------------  -------
  1  kill   mydrv   8.7 ms    200 ms  -              PASS

Result: PASS (1/1 steps met their budgets) on QNX 8.0.0
Reports: reports/kill-mydrv.json  reports/kill-mydrv.html  reports/kill-mydrv.junit.xml
(exit code 0)
```

**PASS**, with a number: on this run the driver was back, registered and
answering messages 8.7 ms after it was killed. Note the new pid in the `cat`
output: it is a different process.

How the number is measured: the agent takes a `CLOCK_MONOTONIC` timestamp on
the target right before it sends the signal. It has asked the QNX process
manager for pulses when a process dies and when the pathname space changes
(`procmgr_event_notify_add()`), so it does not depend on a polling loop: the
moment your restarted driver calls `resmgr_attach()`, the agent wakes up,
probes `/dev/mydrv`, and takes the second timestamp. (A slow poll, every
100 ms, remains as a safety net. In a measurement of 20 kills of a driver on
the tested configuration, 19 recoveries were reported by the pathname-space
event and 1 by the poll.)

## 7. Make it a requirement (1 min)

A budget turns the measurement into a check. Edit `budget_ms` in
`examples/codelab/mydrv.system.yaml` to something your setup cannot meet, for
example `1`, run step 6's `faultline run` command again, and it fails with
exit code 1. Set it back to a value with some margin over what you measured.

The exit code (`0` budgets met, `1` violated, `2` tool error) and
`reports/kill-mydrv.junit.xml` are what a CI system needs: add the
`faultline run` line to your pipeline and a change that slows down your
driver's start-up now breaks the build.

## 8. A different failure: the driver hangs (1 min)

A crashed driver is the easy case, because the system notices. Stop the driver
without killing it
([`examples/codelab/hang-mydrv.scenario.yaml`](../examples/codelab/hang-mydrv.scenario.yaml)
sends `SIGSTOP`, and `SIGCONT` 300 ms later):

```
$ npx faultline run examples/codelab/hang-mydrv.scenario.yaml --target <target-ip>
FaultLine 0.1.0: scenario "hang-mydrv" on system "codelab"
step 1/1: hang mydrv 300 ms
  PASS  recovered_within_ms: mydrv answered again 0.184 ms after it was released (budget 200 ms); unavailable for 302.91 ms in total

  #  fault  target  recovery  budget  excess misses  verdict
  -  -----  ------  --------  ------  -------------  -------
  1  hang   mydrv   0.2 ms    200 ms  -              PASS

Result: PASS (1/1 steps met their budgets) on QNX 8.0.0
Reports: reports/hang-mydrv.json  reports/hang-mydrv.html  reports/hang-mydrv.junit.xml
(exit code 0)
```

The driver answered again 0.2 ms after it was released, but look at the detail
line: it was unavailable for about 303 ms, and your `keepalive.sh` did nothing
about it, because the process never exited. Every client would have been
blocked for that long. If your system cannot afford that, it needs a watchdog
or timeouts in its clients (the bundled demo controller uses `TimerTimeout()`
for this, see `target/demo/controller.c`).

## 9. Watch it live (optional)

```
npx faultline serve --target <target-ip> --system examples/codelab/mydrv.system.yaml
```

A dashboard opens with your one-node topology. Click **Kill** and watch the
node go red and come back, with the measured recovery time. (The timeline
panel says that there is nothing to plot for this system: it shows a control
loop's deadlines, and `mydrv` has none. Run `faultline serve` without `--system` to see it with the
bundled demo system.)

## 10. Clean up

```
$ node scripts/target-exec.mjs --target <target-ip> "kill $(cat /data/codelab/keepalive.pid); slay -f mydrv; sleep 1; ls /dev/mydrv"
ls: /dev/mydrv: No such file or directory
(exit code 1)
```

`ls` fails because the driver is gone: that is the expected result here.

## What you did

You built a QNX resource manager, injected two kinds of faults into it on a
real target, and turned "the driver should come back" into a measured,
repeatable pass/fail check. From here:

- Add your real components to a system map (start from
  [`examples/template.system.yaml`](../examples/template.system.yaml)) and
  give each one a budget.
- Run `npx faultline campaign <your.system.yaml> --target <target-ip>` to
  fault every component in turn and see which faults spread to others.
- Read [ARCHITECTURE.md](ARCHITECTURE.md) for how the agent measures, and
  [PROTOCOL.md](PROTOCOL.md) if you want to drive it from your own tools.
