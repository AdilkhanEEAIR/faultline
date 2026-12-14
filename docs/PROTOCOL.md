# faultd wire protocol (revision 1)

`faultd` is the FaultLine agent that runs on the QNX target. It listens on TCP
port **7070** and serves one client at a time.

- Transport: TCP, UTF-8, one message per line (`\n`).
- Client to agent: plain-text commands, arguments separated by spaces.
- Agent to client: single-line JSON objects. Every object has a `type`.
- Replies answer a command; **events** (`probe`, `recovered`) arrive at any time.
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
| `FAULT kill <name>` | `fault` | `SIGKILL` the watched component `<name>`, or the process with that name. |
| `QUIT` | - | Close the connection. |

Anything else is answered with `{"type":"error","cmd":"...","message":"..."}`.

## Events

`probe` - the health of a watched component changed.

```json
{"type":"probe","target":"sensor_drv","healthy":false,"pid":0,"cause":"poll","t":624284169036}
```

`cause` says what made the agent look: `init` (the `WATCH` itself), `death`,
`create` and `pathspace` (pulses from the QNX process manager:
`PROCMGR_EVENT_PROCESS_DEATH`, `PROCMGR_EVENT_PROCESS_CREATE`,
`PROCMGR_EVENT_PATHSPACE`), or `poll` (the periodic safety net).

`recovered` - a component hit by a fault is healthy again.

```json
{"type":"recovered","id":1,"target":"sensor_drv","old_pid":2076693,"pid":2293762,
 "fault_t":624282607587,"death_t":624287151670,"t":624308472730,"recovery_ns":25865143}
```

- `recovery_ns = t - fault_t`: from the instant before the fault was injected to
  the instant the probe was healthy again.
- `death_t` (when present) is the time the process manager reported the death
  of the old process; it splits the recovery into "fault to process gone" and
  "process gone to service restored".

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
< {"type":"hello","agent":"faultd","version":"0.1.0","protocol":1,"os":"QNX","qnx":"8.0.0","machine":"x86pc","host":"noname","t":425879706038}
> WATCH sensor_drv sensor_drv path /dev/faultline/sensor
< {"type":"probe","target":"sensor_drv","healthy":true,"pid":2076693,"cause":"init","t":624130511543}
< {"type":"ok","cmd":"WATCH","target":"sensor_drv"}
> WATCH controller controller process
< {"type":"probe","target":"controller","healthy":true,"pid":2072599,"cause":"init","t":624232269686}
< {"type":"ok","cmd":"WATCH","target":"controller"}
> FAULT kill sensor_drv
< {"type":"fault","id":1,"kind":"kill","target":"sensor_drv","process":"sensor_drv","pid":2076693,"t":624282607587}
< {"type":"probe","target":"sensor_drv","healthy":false,"pid":0,"cause":"poll","t":624284169036}
< {"type":"probe","target":"sensor_drv","healthy":true,"pid":2293762,"cause":"pathspace","t":624308472730}
< {"type":"recovered","id":1,"target":"sensor_drv","old_pid":2076693,"pid":2293762,"fault_t":624282607587,"death_t":624287151670,"t":624308472730,"recovery_ns":25865143}
> FAULT kill controller
< {"type":"fault","id":2,"kind":"kill","target":"controller","process":"controller","pid":2072599,"t":625033570049}
< {"type":"probe","target":"controller","healthy":false,"pid":0,"cause":"death","t":625034347680}
< {"type":"probe","target":"controller","healthy":true,"pid":2301973,"cause":"create","t":625043206317}
< {"type":"recovered","id":2,"target":"controller","old_pid":2072599,"pid":2301973,"fault_t":625033570049,"death_t":625034347680,"t":625043206317,"recovery_ns":9636268}
> FAULT kill nosuchproc
< {"type":"error","cmd":"FAULT","message":"target process is not running"}
```

Reading the first fault: the driver was killed at `fault_t`; 4.5 ms later the
process manager reported it dead; the supervisor spawned a replacement; and
25.9 ms after the fault the new driver had attached `/dev/faultline/sensor`
again and answered the agent's probe (`cause: pathspace` - the agent looked
because the pathname space changed, not because a timer expired).

You can reproduce the session with the bundled raw client:

```
node scripts/agent-console.mjs --target <target-ip> HELLO "WATCH sensor_drv sensor_drv path /dev/faultline/sensor" "FAULT kill sensor_drv"
```
