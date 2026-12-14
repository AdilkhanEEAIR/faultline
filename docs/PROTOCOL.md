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
| `STATS` | `stats` | Counters of the control loop and of the supervisor (read from their shared-memory status blocks). |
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
{"type":"probe","target":"sensor_drv","healthy":false,"pid":0,"cause":"poll","t":685319253995}
```

`cause` says what made the agent look: `init` (the `WATCH` itself), `death`,
`create` and `pathspace` (pulses from the QNX process manager:
`PROCMGR_EVENT_PROCESS_DEATH`, `PROCMGR_EVENT_PROCESS_CREATE`,
`PROCMGR_EVENT_PATHSPACE`), or `poll` (the periodic safety net).

`recovered` - a component hit by a fault is healthy again.

```json
{"type":"recovered","id":1,"target":"sensor_drv","old_pid":2510850,"pid":2539541,"fault_t":685317711050,"death_t":685324014466,"t":685339896338,"recovery_ns":22185288}
```

- `recovery_ns = t - fault_t`: from the instant before the fault was injected to
  the instant the probe was healthy again.
- `death_t` (when present) is the time the process manager reported the death
  of the old process; it splits the recovery into "fault to process gone" and
  "process gone to service restored".

`fault_end` - the active part of a timed fault is over (`SIGCONT` was sent,
or the CPU hogs have finished).

```json
{"type":"fault_end","id":1,"t":3179838236553}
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
(VirtualBox on a Windows host). The numbers are from a VM with coarse timers;
they illustrate the protocol and are not hard real-time figures.

```
> HELLO
< {"type":"hello","agent":"faultd","version":"0.1.0","protocol":1,"os":"QNX","qnx":"8.0.0","machine":"x86pc","host":"noname","t":684862528420}
> WATCH sensor_drv sensor_drv path /dev/faultline/sensor
< {"type":"probe","target":"sensor_drv","healthy":true,"pid":2510850,"cause":"init","t":685013859473}
< {"type":"ok","cmd":"WATCH","target":"sensor_drv"}
> WATCH controller controller process
< {"type":"probe","target":"controller","healthy":true,"pid":2514973,"cause":"init","t":685182070734}
< {"type":"ok","cmd":"WATCH","target":"controller"}
> FAULT kill sensor_drv
< {"type":"fault","id":1,"kind":"kill","target":"sensor_drv","process":"sensor_drv","pid":2510850,"t":685317711050}
< {"type":"probe","target":"sensor_drv","healthy":false,"pid":0,"cause":"poll","t":685319253995}
< {"type":"probe","target":"sensor_drv","healthy":true,"pid":2539541,"cause":"pathspace","t":685339896338}
< {"type":"recovered","id":1,"target":"sensor_drv","old_pid":2510850,"pid":2539541,"fault_t":685317711050,"death_t":685324014466,"t":685339896338,"recovery_ns":22185288}
> FAULT kill controller
< {"type":"fault","id":2,"kind":"kill","target":"controller","process":"controller","pid":2514973,"t":686065917083}
< {"type":"probe","target":"controller","healthy":false,"pid":0,"cause":"death","t":686073865562}
< {"type":"probe","target":"controller","healthy":true,"pid":2543618,"cause":"create","t":686093273826}
< {"type":"recovered","id":2,"target":"controller","old_pid":2514973,"pid":2543618,"fault_t":686065917083,"death_t":686073865562,"t":686093273826,"recovery_ns":27356743}
> FAULT kill nosuchproc
< {"type":"error","cmd":"FAULT","message":"target process is not running"}
```

Reading the first fault: the driver was killed at `fault_t`; 6.3 ms later the
process manager reported it dead; the supervisor spawned a replacement; and
22.2 ms after the fault the new driver had attached `/dev/faultline/sensor`
again and answered the agent's probe (`cause: pathspace` - the agent looked
because the pathname space changed, not because a timer expired).

You can reproduce the session with the bundled raw client:

```
node scripts/agent-console.mjs --target <target-ip> HELLO "WATCH sensor_drv sensor_drv path /dev/faultline/sensor" "FAULT kill sensor_drv"
```

## Example session: timed faults

Recorded the same way as above (one run, pasted verbatim, replies to `PING`
left out).

```
> WATCH sensor_drv sensor_drv path /dev/faultline/sensor
< {"type":"probe","target":"sensor_drv","healthy":true,"pid":4337685,"cause":"init","t":3179181973965}
< {"type":"ok","cmd":"WATCH","target":"sensor_drv"}
> WATCH controller controller process
< {"type":"probe","target":"controller","healthy":true,"pid":4345885,"cause":"init","t":3179337235068}
< {"type":"ok","cmd":"WATCH","target":"controller"}
> FAULT hang sensor_drv 200
< {"type":"fault","id":1,"kind":"hang","target":"sensor_drv","process":"sensor_drv","pid":4337685,"duration_ms":200,"t":3179633617354}
< {"type":"probe","target":"sensor_drv","healthy":false,"pid":4337685,"cause":"fault","t":3179633617354}
> BLOCKED sensor_drv
< {"type":"blocked","t":3179780168714,"on":"sensor_drv","pid":4337685,"by":[{"name":"controller","pid":4345885,"tid":1,"state":"REPLY"}]}
< {"type":"fault_end","id":1,"t":3179838236553}
< {"type":"probe","target":"sensor_drv","healthy":true,"pid":4337685,"cause":"release","t":3179838830825}
< {"type":"recovered","id":1,"target":"sensor_drv","old_pid":4337685,"pid":4337685,"fault_t":3179633617354,"release_t":3179838236553,"t":3179838830825,"recovery_ns":205213471}
> FAULT cpu-starve 33 20
< {"type":"fault","id":2,"kind":"cpu-starve","target":"cpu","process":"faultd","pid":4329498,"priority":33,"duration_ms":20,"cpus":2,"t":3180380166121}
< {"type":"fault_end","id":2,"t":3180404581348}
> FAULT slow-reply sensor_drv 20 5
< {"type":"fault","id":3,"kind":"slow-reply","target":"sensor_drv","process":"sensor_drv","pid":4337685,"delay_ms":20,"count":5,"t":3180835740421}
```

During the 200 ms hang the control loop was REPLY-blocked on the stopped
driver (`blocked`); the driver answered again 0.6 ms after it was released
(`t - release_t`), 205 ms after the fault in total.
