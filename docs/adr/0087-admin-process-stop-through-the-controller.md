# 0087. An administrator's process stop goes through the controller and is judged on the host

- **Status**: Accepted (Epic 91). Amends ADR 0009's trust note; replaces ADR 0037's stop through the agent and its Epic 38 protected set.
- **Date**: 2026-12-08
- **References**: SPEC.md sections 20.1, 23.5 and 24.11; ADRs 0006, 0009, 0022, 0037; issues #2444, #2646

## Context

The workspace agent runs as `student`, who has passwordless sudo, so any student process can read the agent's token or take tcp/7400 (#2444). An administrator's stop went through that listener, and the worker took the agent's protected set from it, so the student's own code answered both. The API must still never hold the controller's token (ADRs 0006, 0022, 0037).

## Decision

Todd ruled option A of #2646 on 2026-12-08. **Stop** writes a `workspace_process_stops` row (pid, start ticks, SIGTERM or SIGKILL) and waits up to 18.7 s: the 3 s start window, the controller's 12 s deadline, 1.5 s more for the worker to hear its answer, one 0.2 s poll tick and 2 s of margin, so a stop the host carried out is never reported as unanswered. The worker waits longer than the controller does, so the controller's deadline always passes first and its answer to an abandoned stop reaches the worker instead of a timeout. A worker loop, once a second, locks each pending row and calls the controller's `POST /instances/:name/processes/:pid/signal`, addressed by the instance name in the database. A request older than 3 s is answered `failed` and never sent, so a stop the administrator was told failed cannot happen later.

The controller finds the process on the host, as the list does (ADR 0037): the instance's cgroup tree, `NSpid` at the workspace's level, start ticks, uid through the idmap. Absent is `not_found`, other start ticks `changed`. It is `protected` when it is PID 1, any uid but 1000, the oldest process of `portikus-workspace-agent.service` or `portikus-terminals.service`, or a child of one of those by the host's parent PID (attach clients and pane shells). The list marks rows with the same rule, and the worker no longer asks the agent.

Otherwise the controller runs `/usr/bin/kill -s TERM|KILL -- <pid>` (procps, the only `kill` in the Debian image) through `incus exec` as uid 1000. The student can replace that binary, so the exec's exit status and output are ignored. The controller then reads the host's `/proc/<host pid>/stat` for up to 5 s (SIGTERM) or 1 s (SIGKILL): gone, reused or a zombie is `exited`, still there is `running`, and an exec Incus could not run with the process still there is `failed`. If the worker's budget ends while the signal has been sent, the controller still answers with what the host shows then, so the stop is recorded. The audit row is `{pid, signal, exited, source: "host"}`, and the student is told only of a host-observed exit. A stop that failed, or that nothing answered, may still have sent a signal, so it is audited with `result` `error` or `no_answer` and `exited` false or null.

## Consequences

- No answer the control plane records about a stop comes from code the student controls. A hostile listener on tcp/7400 changes nothing.
- The student's own stop, terminals, files and previews still use the agent as an untrusted service. ADR 0009 rejected exec for terminals on latency, which still holds.
- The start-time health check (SPEC.md 6.3) stays a network probe of `/health`. It asks whether the browser's traffic can reach the agent, which only a probe answers, and a forged answer marks only the student's own workspace ready.
- A student with sudo can still protect a program: run it as root, start it from tmux, or move it into a platform unit after restarting that unit. The administrator then stops the whole workspace, as before.
- A stop costs one exec (50 to 150 ms) and up to 5 s of host reads.
- The host check and the in-container `kill` are two steps, so the process ID can be reused between them. The exec runs as uid 1000, so a reused ID can only reach another of the student's own processes: self-harm only, never the platform's or another student's. No fix exists that does not trust student code, so the race is accepted.
