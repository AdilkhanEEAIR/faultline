# Demo video script (target length 2:45, hard limit 3:00)

Recorded at 1920x1080 against the real QNX 8.0 target. **Never record
`--simulate`.** No music unless it is licensed; no third-party logos or product
names on screen beyond what the tools print themselves (close other windows,
hide the taskbar and browser bookmarks).

## Before recording

1. Start the target and check it: `npx faultline deploy --target <target-ip>`,
   then `npx faultline doctor --target <target-ip>`.
2. Run the campaign once so that the heat map is ready, with 500 ms hangs so
   that the hang rows show what a long hang does:
   `npx faultline campaign examples/demo.system.yaml --hang-ms 500 --target <target-ip>`.
   (With the default 200 ms hangs every row passes: a 200 ms hang costs the
   100 ms loop one or two periods, inside its limit of two.)
3. Start the dashboard with that result:
   `npx faultline serve --target <target-ip> --campaign reports/campaign-demo.json`.
4. Open a terminal with a large font next to (or behind) the browser, with an
   SSH session to the target in a second tab: `cd /data/faultline`.
5. Let the dashboard run for a minute so that the timeline is filled.
6. Do one silent rehearsal of every click. If the target's address would be
   visible in a terminal, use `FAULTLINE_TARGET` instead of `--target` and
   clear the screen first.

The numbers you say must be the numbers on screen. The lines below use
placeholders such as *(read the number)*; do not say a number from this script.

## Shots

| # | Time | On screen | Narration |
|---|------|-----------|-----------|
| 1 | 0:00-0:10 | Dashboard, Live tab. Mouse moves to `sensor_drv`, clicks **Kill**. The node turns red, the edge to the controller pulses, the node turns green again, "last recovery ... ms PASS" appears. | "This is a QNX 8 system running a periodic control loop. I just killed its sensor driver. *(beat)* It is already back: *(read the number)* milliseconds, measured on the target." |
| 2 | 0:10-0:30 | Title card (plain dark slide): **FaultLine - prove your QNX system survives a driver crash, with numbers.** Then back to the dashboard, slowly hovering the three nodes. | "QNX promises fault isolation: a driver is just a process, so a crashed driver can be restarted without taking the system down. Most teams assume that this works for their system. FaultLine tests it. It breaks a running QNX system on purpose, measures the recovery, and checks it against a budget." |
| 3 | 0:30-0:55 | Timeline panel: point at the red fault marker and the green recovery marker. Then the event log: the lines "fault injected", "unhealthy", "healthy (seen by pathspace ...)", "recovered". | "Every timestamp is taken on the target by a small agent, so the network is never part of the measurement. And the agent is driven by events, not by a polling loop: it asks the QNX process manager for a pulse when a process dies and when the pathname space changes. The moment the restarted driver attaches its path again, the agent wakes up, probes it, and stops the clock." |
| 4 | 0:55-1:15 | Terminal, SSH tab: `cat log/supervisor.log | tail -3`, then `bin/flstat`. Highlight "restarted as pid ... in ... ms" and the cycle / missed counters. | "On the target, the demo system is plain QNX: two resource managers, a control loop driven by timer pulses, and a supervisor that gets a process-death pulse and respawns the driver. Here is its own log of the kill you just saw." |
| 5 | 1:15-1:40 | Dashboard: click **Hang 200 ms** on `sensor_drv`. Node red, controller turns violet "disturbed", misses appear on the timeline. Then the Report tab: the hang row. | "A crash is the easy case. Here I stop the driver without killing it. Nothing restarts it, because it never died, and the control loop is stuck behind it for as long as it hangs: *(read the number)* missed deadlines for two hundred milliseconds. FaultLine also injects CPU starvation and slow replies." |
| 6 | 1:40-2:05 | Campaign tab: the heat map. Move down the rows: three green kill rows, then the red cells of the hang rows. Point at the resilience score. | "Campaign mode does this to every component in turn and draws the blast radius: which fault disturbed which other component. This system survives every kill inside its budget, at the price of one control period. A component that hangs for half a second costs the loop *(read the numbers)* periods, more than it is allowed, and nothing in the system notices. That is a real finding about this design, and the tool measured it." |
| 7 | 2:05-2:30 | Terminal: `npx faultline run examples/kill-sensor.scenario.yaml` (with `FAULTLINE_TARGET` set). The PASS lines and the summary table scroll by. Then `echo $LASTEXITCODE` (or `echo $?`), then open `reports/kill-sensor.html`. | "The same check runs from the command line. A scenario is a few lines of YAML, the result is an exit code and a JUnit file, so a change that makes recovery slower fails the build. And there is a report for humans." |
| 8 | 2:30-2:45 | Editor showing `examples/template.system.yaml`, then the title card again with the repository URL (github.com/AdilkhanEEAIR/faultline). | "FaultLine is not tied to this demo. Describe your own system in a system map, components, probes, budgets, and point it at your target. The codelab takes fifteen minutes. FaultLine: open source, built for QNX 8." |

## Honesty notes for the narration

- Do not call the demo loop "100 Hz". On the test VM it runs with a 100 ms
  period (ten cycles per second), chosen by measurement; the 10 ms variant is
  for hardware and is noisy on this VM. If you want to mention it, shot 4 is
  the place: `bin/flstat` shows the period's effect in the cycle counter, and
  `faultline doctor` prints the timer measurement and the suggested period.
- The buttons on the nodes are **Kill**, **Hang 200 ms** and **Slow replies**
  (4 replies delayed by 150 ms); the button above the topology is
  **Starve CPU 200 ms**.
- Say "virtual machine" if you mention the setup: the target is a QNX 8.0 VM,
  and its timing is not hard real-time. One sentence is enough, for example in
  shot 3: "This target is a virtual machine, so the absolute numbers are
  larger and noisier than on hardware."
- The red state of a node is held on screen for about a second so that it can
  be seen; the recovery time shown on the node is the measured one. Do not say
  that the node "was red for that long".
- Do not say that the agent "never polls". It keeps a slow safety-net poll
  (100 ms). Measured over 20 kills on the test VM, 19 driver recoveries were
  reported by the pathname-space event and 1 by the poll; the event log on
  screen shows which one it was ("seen by pathspace" / "seen by poll").
- `slow-reply` is a test hook of the demo driver, not a QNX feature. If you
  show it, say so.
- If a run on camera produces a FAIL you did not plan, either explain it
  (baseline jitter of the VM is the usual reason) or record the shot again. Do
  not cut the output to hide it.
