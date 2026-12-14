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
