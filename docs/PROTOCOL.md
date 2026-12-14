# faultd wire protocol (revision 1)

`faultd` is the FaultLine agent that runs on the QNX target. It listens on TCP
port **7070** and serves one client at a time.

- Transport: TCP, UTF-8, one message per line (`\n`).
- Client to agent: plain-text commands, arguments separated by spaces.
- Agent to client: single-line JSON objects. Every object has a `type`.
- Replies answer a command; **events** (`probe`, `recovered`, `fault_end`) arrive at any time.
- Every `t` is `CLOCK_MONOTONIC` in nanoseconds, read **on the target**. Recovery
  times are differences of target timestamps, so network and host latency never
  enter a measurement.
- Watches belong to the connection: when the client disconnects they are dropped.

## Commands

| Command | Reply | Meaning |
|---------|-------|---------|
| `HELLO` | `hello` | Agent version, protocol revision, OS release, machine. |
| `PING` | `pong` | Current target time. |
| `WATCH <name> <process> path <path>` | `probe`, then `ok` | Watch a resource manager: healthy when the server behind `<path>` answers a message. |
| `WATCH <name> <process> process` | `probe`, then `ok` | Watch a plain process: healthy when a process named `<process>` exists. |
| `UNWATCH` | `ok` | Forget all watched components. |
| `LIST` | `procs` | Every process with its threads: priority, state, and for blocked threads the server pid / channel they are blocked on. |
| `STATS` | `stats` | Counters of the control loop and of the supervisor (read from their shared-memory status blocks). `period_us` is the period the loop actually runs at; the host tools compare it with `deadline.period_ms` of the system map and refuse to run on a mismatch. |
| `BLOCKED <name>` | `blocked` | Which watched components have a thread SEND- or REPLY-blocked on `<name>` right now. |
| `FAULT kill <name>` | `fault` | `SIGKILL` the watched component `<name>`, or the process with that name. |
| `FAULT hang <name> <ms>` | `fault` | `SIGSTOP` the component, `SIGCONT` after `<ms>` (1..5000). One hang at a time. |
| `FAULT cpu-starve <prio> <ms>` | `fault` | Busy threads at priority `<prio>` (1..39, always below the supervisor) on every CPU for `<ms>` (1..200). The end is taken from the CPU cycle counter, not from a timer. |
| `FAULT slow-reply <name> <ms> <count>` | `fault` | Asks the driver behind the component's path to delay its next `<count>` replies by `<ms>`. This is a **test hook of the bundled demo driver** (a `devctl` it implements for this purpose); other drivers reject it. |
| `QUIT` | - | Close the connection. |

Anything else is answered with `{"type":"error","cmd":"...","message":"..."}`.

## Events

`probe` - the health of a watched component changed.

```json
{"type":"probe","target":"sensor_drv","healthy":false,"pid":0,"cause":"poll","t":5305249190713}
```

`cause` says what made the agent look: `init` (the `WATCH` itself), `death`,
`create` and `pathspace` (pulses from the QNX process manager:
`PROCMGR_EVENT_PROCESS_DEATH`, `PROCMGR_EVENT_PROCESS_CREATE`,
`PROCMGR_EVENT_PATHSPACE`), `fault` / `release` (the agent stopped or released
the component itself), or `poll` (the safety net: every 100 ms, and only for
components in trouble while a fault is in progress).

How often each path fires was measured on the test VM with
`node scripts/probe-causes.mjs --target <target-ip>` (20 kills each):

| Component (probe) | "down" reported by an event | "up" reported by an event |
|-------------------|-----------------------------|---------------------------|
| `sensor_drv` (path) | 15 of 20 (`pathspace`), 5 by `poll` | 19 of 20 (`pathspace`), 1 by `poll` |
| `controller` (process) | 20 of 20 (`death`) | 20 of 20 (`create`) |

The recovery time is defined by the "up" timestamp. A "down" reported by the
poll is not a late one: in those runs the poll noticed the dead connection
0.8-2.4 ms after the kill, before the process manager had reported anything.

`recovered` - a component hit by a fault is healthy again.

```json
{"type":"recovered","id":41,"target":"sensor_drv","old_pid":5492759,"pid":5578754,"fault_t":5305247885594,"death_t":5305251775190,"t":5305262968848,"recovery_ns":15083254}
```

- `recovery_ns = t - fault_t`: from the instant before the fault was injected to
  the instant the probe was healthy again.
- `death_t` (when present) is the time the process manager reported the death
  of the old process; it splits the recovery into "fault to process gone" and
  "process gone to service restored".

`fault_end` - the active part of a timed fault is over (`SIGCONT` was sent,
or the CPU hogs have finished).

```json
{"type":"fault_end","id":43,"t":5309492353655}
```

For a hang, the following `recovered` event carries `release_t`, so the time
from release to "answering again" can be told apart from the total outage. A
component the agent has stopped itself reports `healthy:false` with
`cause: fault` immediately and `cause: release` when it is back.

A component counts as recovered when its probe is healthy **and** it has either
been seen unhealthy since the fault or is now served by a different process
than the one that was hit. The second condition matters for fast restarts: a
supervisor can replace a driver between two looks of the agent.

## Example session

Recorded against the bundled demo system on a QNX 8.0.0 x86_64 virtual machine
(VirtualBox on a Windows host). Both sessions in this file were recorded while
the demo control loop still ran at its 10 ms default; the protocol is the same
at any period, and none of the lines shown depends on it. The numbers are from a VM with coarse timers;
they illustrate the protocol and are not hard real-time figures.

```
> HELLO
< {"type":"hello","agent":"faultd","version":"0.1.0","protocol":1,"os":"QNX","qnx":"8.0.0","machine":"x86pc","host":"noname","t":5304648327947}
> WATCH sensor_drv sensor_drv path /dev/faultline/sensor
< {"type":"probe","target":"sensor_drv","healthy":true,"pid":5492759,"cause":"init","t":5304803420467}
< {"type":"ok","cmd":"WATCH","target":"sensor_drv"}
> WATCH controller controller process
< {"type":"probe","target":"controller","healthy":true,"pid":5574677,"cause":"init","t":5305145132350}
< {"type":"ok","cmd":"WATCH","target":"controller"}
> FAULT kill sensor_drv
< {"type":"fault","id":41,"kind":"kill","target":"sensor_drv","process":"sensor_drv","pid":5492759,"t":5305247885594}
< {"type":"probe","target":"sensor_drv","healthy":false,"pid":0,"cause":"poll","t":5305249190713}
< {"type":"probe","target":"sensor_drv","healthy":true,"pid":5578754,"cause":"pathspace","t":5305262968848}
< {"type":"recovered","id":41,"target":"sensor_drv","old_pid":5492759,"pid":5578754,"fault_t":5305247885594,"death_t":5305251775190,"t":5305262968848,"recovery_ns":15083254}
> FAULT kill controller
< {"type":"fault","id":42,"kind":"kill","target":"controller","process":"controller","pid":5574677,"t":5306000092025}
< {"type":"probe","target":"controller","healthy":false,"pid":0,"cause":"death","t":5306005534078}
< {"type":"probe","target":"controller","healthy":true,"pid":5582871,"cause":"create","t":5306029683336}
< {"type":"recovered","id":42,"target":"controller","old_pid":5574677,"pid":5582871,"fault_t":5306000092025,"death_t":5306005534078,"t":5306029683336,"recovery_ns":29591311}
> FAULT kill nosuchproc
< {"type":"error","cmd":"FAULT","message":"target process is not running"}
```

Reading the first fault: the driver was killed at `fault_t`. 1.3 ms later the
agent's safety-net poll found the driver's connection dead (`cause: poll`); 3.9 ms
after the fault the process manager reported the process gone (`death_t`); the
supervisor spawned a replacement; and 15.1 ms after the fault the new driver had
attached `/dev/faultline/sensor` again and answered the agent's probe
(`cause: pathspace`: the agent looked because the pathname space changed, not
because a timer expired). The controller, a plain process, was reported down
by the death pulse and up by the create pulse.

You can reproduce the session with the bundled raw client:

```
node scripts/agent-console.mjs --target <target-ip> HELLO "WATCH sensor_drv sensor_drv path /dev/faultline/sensor" "FAULT kill sensor_drv"
```

## Example session: timed faults

Recorded the same way as above (one run, pasted verbatim, replies to `PING`
left out).

```
> WATCH sensor_drv sensor_drv path /dev/faultline/sensor
< {"type":"probe","target":"sensor_drv","healthy":true,"pid":5578754,"cause":"init","t":5308830416492}
< {"type":"ok","cmd":"WATCH","target":"sensor_drv"}
> WATCH controller controller process
< {"type":"probe","target":"controller","healthy":true,"pid":5582871,"cause":"init","t":5309173976929}
< {"type":"ok","cmd":"WATCH","target":"controller"}
> FAULT hang sensor_drv 200
< {"type":"fault","id":43,"kind":"hang","target":"sensor_drv","process":"sensor_drv","pid":5578754,"duration_ms":200,"t":5309281171769}
< {"type":"probe","target":"sensor_drv","healthy":false,"pid":5578754,"cause":"fault","t":5309281171769}
> BLOCKED sensor_drv
< {"type":"blocked","t":5309429206150,"on":"sensor_drv","pid":5578754,"by":[{"name":"controller","pid":5582871,"tid":1,"state":"REPLY"}]}
< {"type":"fault_end","id":43,"t":5309492353655}
< {"type":"probe","target":"sensor_drv","healthy":true,"pid":5578754,"cause":"release","t":5309492666254}
< {"type":"recovered","id":43,"target":"sensor_drv","old_pid":5578754,"pid":5578754,"fault_t":5309281171769,"release_t":5309492353655,"t":5309492666254,"recovery_ns":211494485}
> FAULT cpu-starve 33 20
< {"type":"fault","id":44,"kind":"cpu-starve","target":"cpu","process":"faultd","pid":5373979,"priority":33,"duration_ms":20,"cpus":2,"t":5310029671770}
< {"type":"fault_end","id":44,"t":5310055033149}
> FAULT slow-reply sensor_drv 20 5
< {"type":"fault","id":45,"kind":"slow-reply","target":"sensor_drv","process":"sensor_drv","pid":5578754,"delay_ms":20,"count":5,"t":5310479648623}
```

During the 200 ms hang the control loop was REPLY-blocked on the stopped
driver (`blocked`); the driver answered again 0.3 ms after it was released
(`t - release_t`), 211 ms after the fault in total.
