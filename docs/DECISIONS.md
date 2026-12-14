# Decisions

One line of reasoning per decision, newest last.

| # | Decision | Why |
|---|----------|-----|
| 1 | Build and deploy scripts are plain Node (`scripts/*.mjs`), no dependencies. | Node is already required for the host CLI; one script works from PowerShell, cmd and POSIX shells, and it can set the QNX toolchain environment itself instead of asking the user to source `qnxsdp-env`. |
| 2 | The SDP is located through `QNX_SDP_DIR`, then an already sourced `QNX_HOST`/`QNX_TARGET`, then the default `~/qnx800`. | No machine-specific path ever has to be written into the repository. |
| 3 | The Makefile contains compiler invocations only; the Node wrapper creates the output directory. | The `make` shipped with the Windows-hosted SDP has no POSIX shell or `mkdir` behind it, so shell recipes are not portable across hosts. |
| 4 | Target code is compiled with `-std=c11 -D_QNX_SOURCE -Wall -Wextra -Werror`. | Strict C11 hides QNX extensions unless `_QNX_SOURCE` is defined; warnings are errors so the target build never degrades silently. |
| 5 | The target address is passed with `--target` or `FAULTLINE_TARGET` and is never stored in the repository. | The target gets its address from DHCP and it is environment-specific information. |
| 6 | SSH host keys of targets are kept in a project-local, git-ignored `.faultline/known_hosts` with `StrictHostKeyChecking=accept-new`. | A rebuilt target image gets new host keys; this keeps the user's own `known_hosts` untouched and makes first-time deploys non-interactive. |
| 7 | `ssh`/`scp` are always called with `-o MACs=hmac-sha2-256`. | The Windows OpenSSH client fails against the QNX 8.0 `sshd` with "Corrupted MAC on input" on its default MAC negotiation. |
| 8 | No High Availability Manager mode. | Neither the `ham` binary on the target image nor `<ha/ham.h>` in the SDP is present in this install, so FaultLine ships its own supervisor and does not claim HAM support. |
| 9 | Maintainer working notes and anything machine-specific are git-ignored; a local pre-commit hook rejects personal paths and addresses. | The repository is public; it must contain sources and documentation only. |
| 10 | The controller publishes its counters through a shared memory object (`/dev/shmem/faultline_controller`, seqlock) instead of sending them to the agent with `MsgSend()`. | Publishing must never block the 100 Hz loop: a synchronous send would leave the controller REPLY-blocked on the observer, so a slow or dead agent could cause the very deadline misses it is supposed to measure. Shared memory costs a few stores and no kernel call. |
| 11 | The demo drivers speak text (`seq=.. value=..`, `42\n`). | `cat` and `echo` work on them, which makes the demo system inspectable from a shell and keeps the codelab simple; parsing one short line per cycle is negligible at 100 Hz. |
| 12 | The demo drivers are single-threaded resource managers. | A stalled handler then stalls every client, which is the failure mode the `hang` and `slow-reply` faults are meant to expose. |
| 13 | A period is a deadline miss when no cycle completed inside it (loop still blocked, cycle finished late, or sensor/actuator I/O failed). | One definition covers driver death, hangs and CPU starvation, and it is computed from absolute period indices so queued timer pulses cannot hide or double-count misses. |
| 14 | The controller bounds every `read()`/`write()` with `TimerTimeout()` and commands the safe value 0 without a fresh sample. | A driver that stops receiving then costs one missed period per period instead of blocking the loop for good; this is how a real QNX control loop protects itself. |
| 15 | The supervisor detects death with a `PROCMGR_EVENT_PROCESS_DEATH` pulse and reaps with `waitpid()`; it runs at priority 40, above the controller (30) and the drivers (20). | Event-driven detection has no polling latency, and recovery must not be starved by the components being recovered. Children get their priority explicitly through `posix_spawnattr` so they do not inherit the supervisor's. |
| 16 | A child that dies within 200 ms of its start is restarted after a 200 ms delay. | A crash-looping component must not monopolise the CPU at the supervisor's priority. |
| 17 | Deadline misses will be reported relative to a baseline measured before each fault, and `fljitter` ships as a target tool. | The test VM (VirtualBox on Hyper-V) delivers timer interrupts up to ~20 ms late, so the idle system already misses periods; reporting raw counts would blame the system under test for the platform's jitter. |
