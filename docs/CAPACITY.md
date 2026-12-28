# Capacity: load test method and results

This note records how Portikus behaves with many students working at once, and what size the server for a class needs. It serves SPEC.md section 25.2 (at least 25 concurrently active workspaces) and the latency targets in section 25.1, including those for code help (section 13.6). The brief is docs/archive/epics/EPIC-12B.md, task B4.

## Summary

- **Target:** 25 active workspaces (SPEC.md section 25.2).
- **Smallest server that holds the class:** 8 vCPUs and 16 GiB of RAM, with a 200 GiB data disk (20 GiB of RAM for 25 Agentic students with code help). Because a real coding agent uses more memory than the load test's stand-in, docs/OPERATIONS.md, "Host hardware for a class of about 24", recommends 24 to 32 GiB and 12 or more vCPUs. The retired pilot VM, where the first runs were made, had 4 vCPUs and 8 GiB, which cannot hold 25. The lab VM has 32 GiB ("Twenty-four students on 16 cores and 32 GB", below).
- **If students run end-to-end test suites, size for CPU first.** The load test leaves those out. Measured on 16 vCPUs, about 8 suites at once is the practical limit. For a class of 24 to 30, plan on 32 vCPUs and 64 GiB. See "End-to-end test suites and CPU" below.
- **Once workspaces are running, the target is met with a wide margin.** At 25 and at 40 workspaces, every steady-state latency was far inside its limit, and nothing failed.
- **Code help (the language servers) answers fast but costs memory.** On a 16 GiB VM with 25 students, completions came back at a p95 of 124 ms for Python and 54 ms for TypeScript, far inside the 1 second target. But with a coding agent running for each student, free memory fell to 945 MiB, below the 2 GiB the target asks for. The three servers add about 240 MiB per student. The target is stated by course profile (SPEC.md section 8.7): a 16 GiB server holds 25 students in a Traditional course, which has no coding agent, and about 23 in an Agentic course; 25 Agentic students need 20 GiB. See "Code help on a 16 GiB VM" below.
- **An 8 GiB server, the retired pilot's size, cannot hold a full class with code help on.** At about 550 MiB per student with code help, 8 GiB holds about nine students with the 2 GiB reserve. An administrator can untick languages under Student tools on the Settings tab, which shows the memory each one costs and how many students the server holds.
- **Starting many workspaces at once is much better, but still just over the target.** The first run found that the worker started workspaces one at a time, so the last of 25 waited over a minute (start p95 77 seconds). The worker now starts up to six at once (PR #464). The rerun on 2026-09-23 measured a start p95 of 12.6 seconds against the 10 second target, and a p50 of 8.9 seconds. See "Rerun after parallel starts" below.

## Method

`make load-test TOFU_ENV=rehearsal-libvirt N=25` runs `infra/tests/load-test.sh`, which creates N workspaces. The last of them turns abusive in the final phase, so N is the class size plus one: to size a run for 25 students beside an abusive workspace, use N=26. N must be at least 2 (one abusive workspace and one student beside it).

It:

1. Refuses to start on the retired pilot VM, while Ansible is converging the VM, while a restore or rebuild is running against it, or when the VM lacks memory or thin-pool space for N workspaces (the capacity preflight).
2. Creates N student users directly in the database, each with a session. This is the same approach as the security suite. The users sit under their own issuer, `urn:portikus:loadtest`, so they can never collide with real accounts.
3. Copies the driver (`infra/tests/load/*.mjs`) to the VM and runs it there with the VM's own Node. The driver talks to the VM's Caddy on loopback, so every request goes through the real edge, and preview hosts never resolve to a live site.
4. Deletes, on any exit, the users it recorded, the workspaces they own, and those workspaces' Incus instances and volumes. Nothing else is touched. `SWEEP=1` removes the leftovers of a run that was killed outright.

The driver has four phases:

- **Create.** It creates all N workspaces at the same moment, as a class does on its first day, and waits for each to finish provisioning.
- **Start.** It opens the workspaces spread evenly over 48 seconds, the way a browser does: a presence socket, then a terminal. A start is timed from opening the socket until a terminal can be made. That is SPEC.md's "ready for browser connection". Each simulated student then:
  - opens the terminal socket;
  - creates a project and opens its file-watch socket;
  - starts a stand-in coding agent (a process holding 150 MB resident) and a small web server;
  - gets a preview grant and a preview session;
  - writes a Python file and a TypeScript file, and opens three language-server sockets through the API: pyright and TypeScript's native server for the two files, and ruff beside the Python file, as the editor keeps it for Format.
- **Steady.** For 15 minutes, every 5 seconds, each student:
  - types into the terminal and times the echo;
  - writes a new file and times the file event on the watch socket;
  - reads Git status after that event;
  - loads its preview through the preview gateway;
  - edits the last line of each code file, alternating between a line with an error and one without, then times a completion after a dot and the new diagnostics.

  Each student also makes a recovery point every 5 minutes. The driver checks `/health` every 2 seconds.
- **Noisy neighbour** (SPEC.md section 25.2). It runs after the steady phase, for 10 minutes by default (`LOAD_NOISY_SECONDS`; 0 skips it). The last workspace, one of the N, stops behaving like a student: it floods its own sockets, files, disk and messages within its quotas, and writes about 3 GiB of data, which the capacity preflight counts. Meanwhile 200 slow anonymous connections (`LOAD_SLOW_CLIENTS`) hold the edge. The other N-1 students keep working, and each one, every 15 seconds (`LOAD_PROBE_SECONDS`), signs in, saves a file and opens a terminal. Each of the three must finish within 5 seconds, the API's memory must stay at or below 75 percent of its limit, and after the abuse stops and a 30-second drain, no more than 1 MiB may still be queued in the API's sockets. A breach fails the run (and the nightly rehearsal). The nightly run uses N=5: four students and the abusive workspace.

It samples the VM every 15 seconds from `/proc` and the cgroup tree. That gives memory and CPU for each workspace, each control-plane service, and the whole VM, and the resident memory of each language server, found by its command line inside the workspace's cgroup. The thin-pool footprint is the pool's growth over the run.

What it does not simulate: a real coding agent's CPU and network use, dependency installs, builds, and inner Docker containers. Those vary by course and are covered by the headroom in the recommendation.

## Results

Rehearsal VM `portikus-rehearsal`, 12 vCPUs and 24 GiB, package `portikus 0.1.361+g5ef379c`, 2026-09-23. All times are in milliseconds unless stated.

| Measure (limit) | N=25, 15 min steady | N=40, 5 min steady |
|---|---|---|
| Start p95 (10 000) | **76 643, fails** | **131 418, fails** |
| Start p50 | 39 056 | 65 710 |
| Keystroke echo p95 (150) | 4 | 3 |
| File event p95 (1 000) | 166 | 161 |
| Git refresh p95 (2 000) | 16 | 14 |
| `/health` worst (2 000) | 23 | 4 |
| Preview request p95 | 6 | 5 |
| File save (PUT) p95 | 16 | 11 |
| Recovery point p95 | 71 | 28 |
| Failed operations (0) | 0 of about 18 600 | 0 of about 9 900 |
| Workspaces active | 25 of 25 | 40 of 40 |
| Provisioning, slowest | 34 s (5 at a time) | 281 s (40 at once) |
| VM memory in use at steady | 9.3 GiB | 13.4 GiB |
| VM CPU busy at steady | 8.8% of 12 vCPUs | 12.3% of 12 vCPUs |
| Highest 1-minute load | 6.8 (during starts) | 5.2 |
| Memory pressure | none | 0.12% at most |

The file event time includes the agent's deliberate 150 ms batching window (`FS_EVENT_BATCH_MS`).

The N=25 run created its workspaces five at a time. The N=40 run created all 40 at the same moment, and every one provisioned without error.

### Rerun after parallel starts (task B5)

Rerun on 2026-09-23 on a freshly rebuilt rehearsal VM (12 vCPUs, 24 GiB), package `portikus 0.1.367+gc543a49`, which includes the worker's parallel starts and creates (PR #464). Same command and settings as the first N=25 run: `make load-test TOFU_ENV=rehearsal-libvirt N=25`, 48 second start ramp, 15 minutes steady. The only difference is that all 25 workspaces were now created at the same moment, not five at a time.

| Measure (limit) | First run (0.1.361) | Rerun (0.1.367) |
|---|---|---|
| Start p50 | 39 056 | 8 926 |
| Start p95 (10 000) | **76 643, fails** | **12 629, fails** |
| Start max | not recorded | 12 717 |
| Keystroke echo p95 (150) | 4 | 3 |
| File event p95 (1 000) | 166 | 162 |
| Git refresh p95 (2 000) | 16 | 13 |
| `/health` worst (2 000) | 23 | 19 |
| Failed operations (0) | 0 | 0 of about 30 000 |
| Workspaces active | 25 of 25 | 25 of 25 |
| Provisioning, slowest | 34 s (5 at a time) | 99 s (25 at once; p50 57 s) |
| VM memory available, lowest | not recorded | 14.4 GiB of 23.5 GiB |
| VM CPU busy at steady | 8.8% | 7.7% |
| Highest 1-minute load | 6.8 | 3.8 |

The whole run took 19 minutes 20 seconds, including the preflight and the cleanup. Every other criterion passed with the same wide margin as before. The start p95 is now within about 2.6 seconds of its target. With starts running side by side, a single start took 8.9 seconds at the median, against about 4.5 seconds for one start alone in the first run, so the starts slow each other down even though none waits in a queue. Closing the last gap would need more starts at once or faster single starts. That is code outside `infra/`, and it is recorded as an open item in `docs/STATUS.md`.

### Code help on a 16 GiB VM

Run on 2026-10-21 on a fresh rehearsal VM with 8 vCPUs and 16 GiB, installed with `apt` from package `portikus 0.1.1267+g6275ef55` (the code-help branch). The command was `make load-test TOFU_ENV=rehearsal-libvirt N=25` with `PORTIKUS_PUBLIC_HOST=rehearsal.portikus.thewhittakers.org` and `LOAD_MIB_PER_WORKSPACE=500`, because the preflight's default of 700 MiB per workspace refuses 25 workspaces on 16 GiB. Same 48 second ramp and 15 minutes steady as before. Each of the 25 students also had code help open, as described under "Method".

| Measure (limit) | N=25, 15 min steady |
|---|---|
| Completion p95, Python (1 000) | 124 (p50 22, max 526) |
| Completion p95, TypeScript (1 000) | 54 (p50 12, max 185) |
| Edit to new diagnostics p95, Python | 363 (p50 275) |
| Edit to new diagnostics p95, TypeScript | 51 (p50 11) |
| Language servers ready after the socket opens, p95 | Python 279, TypeScript 62, ruff 53 |
| **VM memory available, lowest (2 048 MiB)** | **945 MiB, fails** |
| Memory pressure, highest | 26.4% |
| Start p95 (10 000) | 6 962 |
| Keystroke echo p95 (150) | 112 |
| File event p95 (1 000) | 517 |
| Git refresh p95 (2 000) | 227 |
| `/health` worst (2 000) | 98 |
| Failed operations (0) | 0 of about 40 000 |
| Workspaces active | 25 of 25 |
| VM CPU busy at steady | 36.5% of 8 vCPUs |
| Highest 1-minute load | 16.2 |

Resident memory of each language server, per student, over the steady phase:

| Server | Mean | Highest |
|---|---|---|
| pyright (Python) | 167 MiB | 250 MiB |
| TypeScript's native server | 57 MiB | 66 MiB |
| ruff (Format) | 18 MiB | 41 MiB |
| All three | 241 MiB | 322 MiB |

Each workspace's cgroup held 559 MiB on average, 500 MiB of it anonymous memory the kernel cannot reclaim, against about 340 MiB without code help (see "Cost per workspace"). Of the 500 MiB, the stand-in coding agent holds 150 and the language servers about 240. The VM had 14.6 GiB available before the run, 1.8 GiB once all 25 were running, and 945 MiB at the lowest near the end of the steady phase. Memory pressure appeared, and the keystroke echo p95 crept from 11 ms to 112 ms over the 15 minutes, still inside its limit. Nothing failed.

What this means:

- **Completions are far inside the target.** The 1 second p95 holds with a wide margin, even with the VM short of memory.
- **The 2 GiB reserve is not met at 25 Agentic students on 16 GiB.** The run used about 550 MiB per student. With 2 GiB kept free, 16 GiB holds about 23 such students in an Agentic course. For 25 Agentic students the VM needs 20 GiB, which also leaves room for real agents, which use more than the stand-in.
- **A Traditional course fits 25 students on 16 GiB.** The stand-in's 150 MiB across 25 students is 3.7 GiB, so a class that uses code help but runs no agent (a Traditional course, SPEC.md section 8.7, which hides the agent launchers) keeps about 4.6 GiB free. That figure is calculated from the measured per-student figures, not measured.
- **The levers, if 16 GiB must hold 25 with agents:** start ruff only when a student formats, lower the servers' memory caps (today 1 GiB each, far above what they used, so this changes little), or untick languages on the Settings tab (Python costs the most).

**An 8 GiB VM, the retired pilot's size, cannot hold a full class with code help on.** It has about 7 GiB available for workspaces. At 550 MiB per student with code help and a coding agent, it holds about nine students with the 2 GiB reserve, and about 16 with no language ticked for code help.

### Estimate on the Settings page

The Student tools section of the Settings tab estimates the memory each student needs with the ticked languages, and how many students the server holds. It reads the server's total memory from the Health data. These are its figures, in MiB. A unit test (`packages/contracts/src/capacity.test.ts`) reads this table and fails if `capacity.ts` in the same folder differs.

| Figure | MiB | How it was worked out |
|---|---|---|
| Python, per student | 185 | pyright 167 plus ruff 18, the means in the table above |
| TypeScript and JavaScript, per student | 57 | TypeScript's native server, the mean above |
| Traditional workspace without code help | 160 | 550 per student in the run, less 240 for the servers and 150 for the stand-in agent, which a Traditional course does not run |
| Agentic workspace without code help | 310 | 550 per student in the run, less 240 for the servers |
| Platform | 1434 | 16 GiB less the 14.6 GiB available before the run (16 384 less 14 950) |
| Reserve kept free | 2048 | the 2 GiB target |

Students on a server = (total memory - platform - reserve) / memory per student, rounded down. On 16 GiB with both languages ticked, that is 32 Traditional or 23 Agentic students. The figure is a worst case: it assumes every ticked language is open for every student at once, and it counts memory only.

Two things make it a little conservative. The 310 for an Agentic workspace comes from this 16 GiB run, while "Cost per workspace" below gives about 340 from the 24 GiB run, so the two runs differ by about 30 MiB. And the platform figure was taken against a nominal 16 GiB, while the Health data reports the kernel's MemTotal, which is a little smaller, so the count can be about one student low. A real coding agent can use more than the stand-in, which pulls the other way.

## Cost per workspace

Measured with the stand-in agent, steady activity:

- **Memory:** about 340 MiB that the VM cannot reclaim (8.4 GiB for 25, 12.2 GiB for 40). The workspace cgroup shows about 580 MiB, but part of that is page cache the kernel gives back under pressure. Of the 340 MiB, the stand-in accounts for 150.
- **CPU:** 0.03 of a core on average.
- **Disk:** 1.1 GiB of the thin pool for a new workspace that has been started once. Student files come on top.
- **Code help:** about 240 MiB more per student with a Python and a TypeScript file open (see "Code help on a 16 GiB VM").
- **Control plane:** Incus grows by about 700 MiB and the API by about 130 MiB at 25 workspaces. Caddy, PostgreSQL, the worker and the controller together stay under 300 MiB.
- **Open preview connections:** the gateway limit is 2,048 open preview connections, but each workspace below 32 is never refused, so the total can exceed 2,048 by up to 32 for each workspace with open connections (SPEC.md section 24.7, ADR 0088). At about 80 KB per connection that is about 2.5 MB per such workspace: about 80 MB for a class of 25, and about 256 MB for 100 workspaces, against the API's 1 GB memory cap. The full gateway of 2,048 connections is about 165 MB in the API. On the rehearsal VM, 512 open streams on one workspace added 44 MiB to the API and 115 MiB to Caddy (2026-12-10), so a full gateway of four such workspaces is about 460 MiB in Caddy, against its 1 GB cap.

## The size a class server needs

For 25 active workspaces:

- **Memory: 16 GiB.** The run used 9.3 GiB with a 150 MB stand-in. A real agent CLI, a dev server and an inner Docker container can double a workspace's memory. 16 GiB keeps about 6.5 GiB free for that. At 8 GiB, a server fills at about 19 stand-in workspaces, and sooner with real agents.
- **CPU: 8 vCPUs.** Steady use was about one core in total. The peak is a build: each workspace may use 2 cores (`limits.cpu.allowance`), so 8 vCPUs let three students build at full speed at the same time while the control plane stays responsive.
- **Data disk: 200 GiB.** The thin pool is 90% of the disk, and the nightly backup needs up to about 30 GiB of it (see "Backups in the thin pool" below). On a 100 GiB disk that leaves about 70 GiB, or about 60 started workspaces at 1.1 GiB each before any student data. SPEC.md section 25.2 targets 100 provisioned workspaces. On a 200 GiB disk the pool is about 180 GiB: 110 GiB for 100 workspaces, 30 GiB for the backup, and about 40 GiB for student files.

With code help on, 16 GiB is not enough for 25 students in an Agentic course: the run at 8 vCPUs and 16 GiB above kept only 945 MiB free. A class of 25 Agentic students needs 20 GiB. A Traditional class of 25 fits in 16 GiB.

The rehearsal VM at 12 vCPUs and 24 GiB was measured directly. The 8 vCPU and 16 GiB figure without code help is worked out from those measurements and has not been run. A confirming run is `make rehearsal-up REHEARSAL_VCPUS=8 REHEARSAL_MEMORY_MB=16384`, then `make load-test TOFU_ENV=rehearsal-libvirt N=25`, when nothing else is using the rehearsal VM.

The lab VM is built and sized by the lab on pve1 (docs/deployments/kitestring-lab-answers.md, section 2), not by this repository's tooling.

## Twenty-four students on 16 cores and 32 GB

The Kitestring lab asked whether a server with 16 cores and 32 GB of memory holds a class of 24 (docs/deployments/kitestring-lab.md, section 3). It does, by this document's own figures. This is worked out from the measurements above, not measured on a server of that size: the nearest runs are 25 students on 8 vCPUs and 16 GiB, and on 12 vCPUs and 24 GiB. The server here is larger than both. The lab's VM has 32 GiB (32 768 MiB), which is assumed below.

**Memory.** The estimate table gives, per Agentic student with Python and TypeScript code help on, 310 + 185 + 57 = 552 MiB. For 24 students that is 13 248 MiB. Add the platform's 1 434 MiB and the 2 048 MiB reserve:

| | MiB |
|---|---|
| Platform | 1 434 |
| 24 Agentic students, both languages | 13 248 |
| Reserve kept free | 2 048 |
| Total needed | 16 730 (16.3 GiB) |
| Memory of the lab's VM | 32 768 |
| Left over | 16 038 (15.7 GiB) |

The Settings page's estimate for this server is (32 768 − 1 434 − 2 048) / 552, which is 53 Agentic students, or 72 in a Traditional course (402 MiB each). The page reads the kernel's total memory, which is a little under 32 GiB, so its count can be one student lower.

A stand-in coding agent is lighter than a real one. If every student's real agent, dev server and Docker container doubled the workspace to 1 104 MiB, 24 students need 1 434 + 26 496 + 2 048 = 29 978 MiB. That still fits in 32 768 MiB, with about 2.7 GiB to spare, and the same arithmetic holds 26 students. So 32 GiB is enough for 24 even in the doubled case, but not with much room beyond it. 24 GiB would not be.

**CPU.** The 25-student runs used between 8% and 37% of their vCPUs at steady state, and the 8 vCPU run (with code help) had a start p95 of 6 962 ms against the 10 000 ms target. Each workspace may use 2 cores while building, so by the same rule that lets three students build at full speed on 8 vCPUs, 16 cores let about seven. The platform's slice weight keeps the site responsive when the cores are all busy ("When the VM is busy").

**Student storage.** The lab's disk for student files is 500 GB, which is about 465 GiB. The thin pool is 90% of the disk, so about 419 GiB. Of that, 24 started workspaces take about 26 GiB (1.1 GiB each) and the backup's staging volume 30 GiB, leaving about 363 GiB for student files, or about 15 GiB per student. The default home quota is 25 GiB. So the disk holds 24 students unless more than about 14 of them fill their whole quota. The pool warns the administrator at 70% full and refuses new workspaces at 90% ("When the storage pool fills"). The 500 GB is under half of the 1 000 GiB that docs/INSTALL.md suggests for 24, so watch the Health tab during the first weeks.

## End-to-end test suites and CPU

The load test leaves out browser tests, builds and installs. In a course where students run end-to-end tests, those decide the size of the server, so they were measured separately. This section is the full record of that benchmark, so it need not be run again to answer a sizing question.

### How many students this supports

**For a class of 24 to 30, give the VM 32 vCPUs and 64 GiB.** The benchmark below measured the present VM. Everything in this subsection is worked out from it, not measured. It assumes that:

- the CPU change in "Why a workspace gets four visible CPUs" below is in place;
- the host runs at full clock speed ("The host's clock speed" below);
- the data disk keeps up, which is the least certain part;
- a suite may take up to twice as long as it does alone (about 30 minutes instead of 15).

What matters is how many students run a whole suite at the same moment:

| vCPUs | Suites at once, up to 1.5 times as long | Up to 2 times as long | Class size if a third test at once | If half do | If all do |
|---|---|---|---|---|---|
| 16 (today) | 7 to 8 | 11 to 12 | 33 to 36 | 22 to 24 | 11 to 12 |
| 32 | 12 to 15 | 17 to 22 | 51 to 66 | 34 to 44 | 17 to 22 |
| 40 | 14 to 18 | 20 to 26 | 60 to 78 | 40 to 52 | 20 to 26 |

The class sizes are the "up to 2 times" column divided by the share testing. Memory is a second limit, and the smaller of the two applies. This table uses the cautious 1 104 MiB per student from "Twenty-four students on 16 cores and 32 GB", 1.6 GiB more for each student who is testing (the measured peak of program memory per suite), and 4 GiB for the platform and the reserve:

| VM memory | A third testing | Half testing | All testing |
|---|---|---|---|
| 32 GiB (today) | 17 | 14 | 10 |
| 48 GiB | 27 | 23 | 16 |
| 64 GiB | 37 | 31 | 22 |
| 96 GiB | 57 | 48 | 34 |

Putting the two together:

| VM | Class it supports, a third to half testing at once | Limited by |
|---|---|---|
| 16 vCPUs, 32 GiB (today) | 14 to 17 | memory |
| 16 vCPUs, 64 GiB | 22 to 36 | CPU at half; about even at a third |
| **32 vCPUs, 64 GiB** | **31 to 37** | memory |
| 40 vCPUs, 96 GiB | 40 to 57 | CPU at half, memory at a third |

- The recommendation of 24 to 30 leaves a margin below the 31 to 37 worked out, because the disk was already busy.
- For all 24 to test at the same moment, plan on 40 vCPUs and 80 GiB. That is at the edge of what one host of this kind does.
- The memory figures are cautious. The benchmark itself held 16 suites in 32 GiB with 6 GB free, but with no coding agents, language servers or Docker containers running.
- The host (`pve1`) has 24 cores and 48 threads. Two threads on one core do less than two cores, and other VMs share them, so more than about 40 vCPUs gains little. Beyond that, add a second compute server (docs/MULTI-SERVER-PLAN.md).

### The benchmark

Run on the lab VM on 2026-12-26 and 27, package `0.1.2529+g4847c9ed5`: 16 vCPUs, 32 GB, on `pve1`, an HPE ProLiant DL380 Gen9 with two Xeon E5-2670 v3 processors (24 cores, 48 threads). Student storage is on a pool of spinning disks.

- **Workspaces.** Temporary containers from the real workspace image, with the real limits: `limits.cpu: 2`, 4 GiB, 2,000 processes and 50 MB/s of disk. They ran in their own Incus project, all starting a suite at the same moment.
- **Suite.** 314 browser tests from 157 files of Foreman, a Go web application, at commit `0ae3834d`. They are a fixed random sample of tests that took 3.5 seconds or less. Playwright 1.64.1, 2 workers, no retries, 30 seconds allowed per test.
- **Watching.** A sampler read CPU, memory, disk and pressure figures every second, and requested `/health`, the sign-in page and its script every second.

| Suites at once | 1 | 4 | 8 | 16 | 24 (stopped at 38 min) |
|---|---|---|---|---|---|
| Median run time (min) | 14.9 | 18.7 | 22.6 | 42.3 | none finished |
| Slowest run (min) | 14.9 | 18.7 | 33.7 | 42.6 | none finished |
| Median slowdown | 1.0 | 1.26 | 1.52 | 2.85 | about 5.1 (same tests compared) |
| Tests passed | 314 | 1 252 | 2 495 | 4 944 | 1 693 |
| Tests failed | 0 (see below) | 4 (0.3%) | 17 (0.7%) | 80 (1.6%) | 1 249 (42%) |
| Failures that were timeouts | 0 | 2 | 11 | 54 | 1 219 |
| VM CPU busy | 17% | 49% | 79% | 99% | 94% |
| CPU pressure (some) | 45% | 49% | 58% | 92% | 84% |
| Memory pressure (some) | 0% | 0% | 0% | 1% | 27% |
| I/O pressure (some) | 6% | 13% | 19% | 23% | 56% |
| Lowest available memory (GB) | 27.6 | 22.4 | 16.2 | 6.1 | 2.2 |
| Data disk busy | 34% | 80% | 94% | 94% | 89% |
| Data disk write wait (ms) | 5.5 | 6.5 | 8.5 | 9.1 | 8.6 |
| CPU used, share of 2 CPUs | 93% | 88% | 84% | 47% | 29% |
| CPU seconds per suite, median | 1 655 | 1 984 | 2 261 | 2 375 | not finished |
| `/health` p50 / p95 / worst (ms) | 23 / 38 / 44 | 24 / 41 / 541 | 27 / 47 / 75 | 42 / 101 / 369 | 41 / 86 / 413 |

- **About 8 suites at once is the practical limit of the VM as it was.** At 16 the limit is CPU. At 24 memory runs short too: programs are pushed out and read back from disk, and tests fail in large numbers. A student would take those failures for faults in their own code.
- **The site stayed fast.** No request failed at any level.
- **The disk was already busy at 4 and 8 suites**, while CPUs were spare. More vCPUs alone may therefore gain less than the estimates say.
- **Program memory** peaked at about 1.6 GiB per suite at every finished level. Nothing was killed for lack of memory at the levels up to 16.
- **The resource guard** (ADR 0032) throttles a workspace that averages over 80% CPU for 30 minutes. One suite ends sooner, but suites run back to back on a quiet server would trip it.

What the benchmark does not cover:

- Each level ran once, so the variation between runs is unknown.
- Tests longer than 3.5 seconds, about a third of those that passed, were left out. A whole suite could time out more often.
- One more test failed at the first level because of a race in the test itself. It was dropped from the later levels and from the table.
- Compiling, installing packages, Docker and network traffic were not included, nor were signed-in pages of Portikus or its database.
- Two of the 24 containers in the last level saved no results.
- Foreman refuses to work in a workspace's 1 GB `/tmp`, so `TMPDIR` pointed at the home volume.

### Why a workspace gets four visible CPUs

`limits.cpu: 2` on its own does not mean "two CPUs' worth of time". Incus ties the container to two particular CPUs, and picks them by how many containers each CPU has, not by how busy it is. In the 8-suite level, two containers were tied to the same pair and took about 33.5 and 33.7 minutes while the other six took about 22.5. With 24 workspaces open on 16 CPUs, about three share each pair, so two students testing can collide while other CPUs sit idle.

The chosen fix (Todd, 2026-12-27) keeps the limit at 2 CPUs' worth of time but lets a workspace use any of 4 CPUs: `limits.cpu: 4` with `limits.cpu.allowance: 200ms/100ms`. Rejected:

- **Leaving it.** No work, but the collisions stay.
- **A time limit with every CPU visible.** It shares best, but programs size themselves by the CPUs they see. Sixteen build or test workers in a 4 GiB workspace could run it out of memory. Playwright starts one worker for every two visible CPUs, so four gives the 2 workers measured here.

The change was tested on the rehearsal VM (8 vCPUs) on 2026-12-27, with nine containers of which two or three ran a fixed amount of work that takes about 25 seconds alone:

| Busy containers | Shape | Rounds | Median | Worst | Rounds slowed by a collision |
|---|---|---|---|---|---|
| 2 | old | 8 | 25.0 s | 26.1 s | 0 |
| 2 | new | 8 | 26.9 s | 27.9 s | 0 |
| 3 | old | 10 | 25.6 s | 50.1 s | 2 |
| 3 | new | 10 | 26.3 s | 38.0 s | 2 |

Those rounds are too few to give a rate, so 14 old and 13 new CPU assignments were also recorded, and every possible choice of busy containers was worked out from them:

| Busy containers | Old shape, share held back | New shape, share held back |
|---|---|---|
| 2 | 17%, up to 2 times slower | none |
| 3 | 48%, up to 3 times slower | 17%, up to 1.5 times slower |

- **Collisions are fewer and milder, not gone.** Incus kept putting the containers into the same groups of 4 CPUs, so three busy workspaces in one group share 4 CPUs while another group may be idle.
- **It costs 1 to 2 seconds in 25** when there is no collision.
- **It does not raise the ceiling** when every CPU is busy, as at 16 suites.
- Inside a workspace, `nproc` and Node's `os.cpus()` say 4, but Node's `os.availableParallelism()` says 2, because it takes the time limit into account.

### The host's clock speed

Every figure here was taken at full clock speed. On 2026-12-27 the host's own counters (APERF and MPERF) showed, under a short load in the VM:

| Busy threads | Clock | Processor power, each of the two |
|---|---|---|
| 1 | 2.95 to 3.07 GHz | 30 to 49 W |
| 8 | 2.73 to 2.75 GHz | 54 to 60 W |
| 16 | 2.60 GHz, this processor's all-core limit | 71 to 75 W of 120 W |

The Linux governor was `performance` on all 48 threads, turbo was on, and there had been no thermal throttling since the boot on 2026-11-24.

The server's management controller (iLO) shows **Static Low Power Mode**, which is wanted while the server is in an office, because it keeps the fans quiet. It was not in force; it probably waits for a host reboot. Once it is, expect about 1.2 GHz under load, which means less than half this capacity: about 3 to 4 suites at once on 16 vCPUs, each taking more than twice as long (estimated). Before the class starts:

1. Set the iLO Power Regulator to OS Control Mode, keep Turbo Boost enabled in the BIOS, and reboot the host.
2. Check the clock under load again. Only then compare any new measurement with this section.

## Backups on a local disk

Backups always go to `/var/backups/portikus/local/` on the server. They can go to a disk of their own by mounting that disk at that path before the install (docs/INSTALL.md, "Behind a Cloudflare Tunnel"). Three things to plan for:

- **Size.** Each nightly set holds the database and every workspace's home and recovery points, so a set is about the size of the students' files. The server keeps the 14 newest complete sets. A 500 GB disk (465 GiB) therefore holds 14 sets while the students' files total up to about 30 GiB. This is worked out, not measured: the first weeks of real data will show the true set size. A run needs free space of at least the newest complete set's size plus a fifth. When the disk is too full, the run is refused with "not enough free space", and the Backups tab shows it (docs/adr/0039-backup-channel-and-host-held-key.md). If the sets are larger than that, add a bigger backup disk, or copy sets elsewhere and delete older ones on the Backups tab.
- **A disk beside the student files is not a second copy.** When the backup disk is on the same storage as the student-files disk, the backups protect against a mistake and the loss of the VM, not against losing that storage or its host. For that, use the off-site copy (docs/INSTALL.md, "Backups: copying them off the server").
- **The disk must be mounted before the install,** or the backups land on the system disk until it is.

## Limits observed

1. **Starts and provisioning ran one at a time (fixed in part).** Before PR #464, in `apps/worker/src/reconcile.ts`, each sweep walks the workspaces to provision and then those to start with `for ... await`. The controller log shows one "instance started" about every 4.5 seconds, in strict sequence. So:
   - a student waits about 4.5 seconds for each start queued ahead of theirs, so the 10 second target holds only when at most one other start is waiting;
   - the worker can start at most about 13 workspaces a minute, whatever the VM's size;
   - the first-day creation of a class takes about 7 seconds per workspace (281 seconds for 40).

   The fix, a bounded number of starts and creates in parallel in the worker, landed in PR #464, which also retries a create when the controller is briefly unreachable. The rerun above measured it: start p95 12.6 seconds, down from 77, and 25 creates at once finished in 99 seconds.
2. **A controller restart during a create leaves the workspace in `error`.** On 2026-09-23 at 04:00:30, a `configure-vm` restarted `portikus-controller` while the worker was creating a workspace. The worker recorded `workspace.provision_failed` with `INCUS_UNAVAILABLE: Controller is unreachable`, and the instance was left created but stopped. It was not a concurrency failure: the two creates before it succeeded, and the 40-at-once run had none. The worker retries starts in `error`, but not creates, so an operator has to deal with such a workspace. Run `configure-vm` when no workspace is being created.
3. **Memory is the first resource limit.** Up to 40 workspaces on 24 GiB, no latency moved, and memory pressure barely registered. Memory ran out before CPU did. "When memory runs out" below says what protects the platform when it does.

## When memory runs out

Each workspace may use 4 GB (`workspace_memory_limit` in `infra/ansible/site.yml`), and a small VM may have only 8 GiB. So a few busy workspaces together can use up the VM's memory. The VM has no swap. When that happens, the Linux kernel's out-of-memory killer ends one process to free memory. It picks the process with the highest "OOM score", which is mostly its memory use plus an adjustment the service sets.

**What is in place.** PostgreSQL, portikus-api, portikus-worker, portikus-controller, portikus-dex and Caddy all start with `OOMScoreAdjust=-900`. That makes the kernel pick any workspace process before them. The Portikus units set it in `packaging/systemd`. Dex's unit is written by the `dex` role. PostgreSQL and Caddy get a systemd drop-in from their Ansible roles. Debian's PostgreSQL unit already sets -900; the drop-in keeps it if the packaging ever changes. PostgreSQL's worker processes stay at 0, as upstream recommends, so a runaway query can be killed without taking the server down. The security suite checks every one of these units on each run.

**Each protected service also has a memory cap.** A negative adjustment alone would be dangerous for a service that takes requests from the network. If a leak or a flood of requests made it grow, the kernel would kill every student's workspace before it. Dex is the clear case: its storage is in memory, and today every plain request to its sign-in page stores an auth request for ten minutes. So each service gets a systemd `MemoryMax`. When a service reaches its cap, the kernel kills that service alone, inside its own control group, and systemd restarts it after 5 seconds.

| Service | Measured on the rehearsal VM | `MemoryMax` |
|---|---|---|
| portikus-api | about 110 MiB idle, about 240 MiB at 25 workspaces | 1G |
| portikus-worker | about 100 MiB | 512M |
| portikus-controller | about 75 MiB | 512M |
| portikus-dex | about 30 MiB | 256M |
| Caddy | about 80 MiB | 1G |
| PostgreSQL | about 25 MiB for the main process | none |

Each cap is at least four times the busiest measurement, so normal load never reaches it. The API and Caddy get the most room because they carry every student's traffic, including file uploads and downloads. PostgreSQL has no cap: its own settings (`shared_buffers`, `work_mem`, and the connection limit) bound it, only the API and the worker connect to it, and a cap would turn a busy moment into a database restart. The sign-in throttle (#398, `docs/OPERATIONS.md`, "The sign-in throttle") limits what reaches Dex. The cap only makes sure a flood costs a Dex restart, which ends in-progress sign-ins, rather than the VM.

**What was not done, and why.**

- **No cap on all workspaces together (a `MemoryHigh` or `MemoryMax` on a shared parent).** Incus puts each container in its own top-level control group (`/sys/fs/cgroup/lxc.payload.<name>`), so there is no shared parent to set a limit on. Making one would mean overriding the control group paths Incus manages, which is fragile across Incus upgrades. Incus's own total, `limits.memory` on the project, is a different thing: it refuses to start a workspace once the per-workspace limits add up past the total. With 4 GB each that would have allowed only one workspace on the retired pilot VM. The per-workspace `limits.memory` stays the limit, and the OOM adjustment decides who goes when the VM as a whole runs out.
- **The Incus daemon is not protected.** A workspace's processes are started by Incus and inherit its adjustment, so protecting Incus would protect every workspace process too, which defeats the point.

**Rehearsal results, 2026-09-23.** Rehearsal VM, 12 vCPUs and 24 GiB. `PORTIKUS_SECURITY_HEAVY=1 make security-test TOFU_ENV=rehearsal-libvirt`, with no other workspace on the VM. The heavy test makes workspace `a` allocate 4 326 MiB, 512 MiB past its limit, while a loop asks `/health` and workspace `b`'s agent every half second.

| | Before (package 0.1.361+g5ef379c) | After (package 0.1.366+gd72d501) |
|---|---|---|
| OOM adjustment, PostgreSQL | -900 (Debian's own) | -900 |
| OOM adjustment, API, worker, controller, Dex, Caddy | 0 | -900 |
| Kernel OOM score, PostgreSQL | 68 | 68 |
| Kernel OOM score, API, worker, controller, Dex, Caddy | 667 to 669 | 68 to 70 |
| Allocation past the limit in `a` | killed | killed |
| Kills counted in `a`'s own control group | 0, then 1 | 0, then 1 |
| PostgreSQL and API main processes | unchanged | unchanged |
| `/health` and `b`'s agent during the allocation | every sample within 2 s | every sample within 2 s |
| Memory caps on the services | none | as in the table above |
| Throwaway service with Dex's settings, 512 MiB | not tested | killed at its 256M cap |
| Suite result | 179 passed, 6 failed | 192 passed, 0 failed |

Before, the five platform services' adjustment checks failed, as expected. The sixth failure was the `#408` marker, which reported `XPASS` because the rehearsal VM signs in through Dex; the suite has since learned which provider it faces. The after run is on the Epic 12b head with this change, and it passed every check.

With the caps in place, the security suite also checks that each service except PostgreSQL has a cap. The heavy tests start a throwaway service with Dex's settings (an adjustment of -900 and a 256M cap) that allocates 512 MiB. The kernel kills it at its cap, and systemd reports `oom-kill`.

What this shows: a workspace that allocates past its own limit is stopped inside its own control group, and nothing else notices, with or without the adjustment. The adjustment matters when the VM as a whole runs out, which happens when several workspaces each stay under 4 GB. There, the kernel ranks by OOM score, and the platform's scores dropped from about 668 to about 70, below any workspace process with real memory use. A VM-wide out-of-memory event was not forced on the shared rehearsal VM.

## When a service crashes

Every platform service restarts on its own after a crash or a kill: the API, the worker, the controller, Dex, Caddy and PostgreSQL 5 seconds after it stops, and the egress proxy (Squid) after 2 seconds. Each has `Restart=on-failure`. The Portikus units set it in `packaging/systemd`, Dex's unit is written by the `dex` role, Squid's drop-in by the `egress_proxy` role, and Caddy and PostgreSQL get it in the same drop-ins that set their out-of-memory adjustment. A clean stop, such as `systemctl stop`, is not restarted. With a 5-second delay, systemd's default start limit (5 starts in 10 seconds) can never trip, so a service that keeps crashing keeps being retried rather than being left down for good.

There are no systemd watchdogs. A process that is still running but stuck would not be restarted. Adding them needs each service to report its health to systemd, and nothing so far suggests the services get stuck.

The heavy security tests (`PORTIKUS_SECURITY_HEAVY=1`) kill Caddy and PostgreSQL with `SIGKILL`. The site must answer again within 15 seconds of Caddy's kill, and the API must read the database again within 30 seconds of PostgreSQL's, without anyone restarting a unit.

## When the VM is busy

Linux shares a busy CPU among sibling control groups by their CPU weight. Every platform service (the API, the worker, the controller, Caddy, PostgreSQL, Dex and the Incus daemon) runs in `system.slice`, and each workspace is its own `lxc.payload.*` group beside it. By default each has a weight of 100, so the whole platform counts as one busy workspace. The `base` role gives `system.slice` a weight of 1000, so when the CPUs are full the platform gets about ten times the share of any one busy workspace. A workspace still uses every CPU it is given when the platform is idle; the weight only matters when they compete.

Memory works in a similar way. `MemoryLow` asks the kernel to reclaim a group's memory, such as its cached database pages, only after it has reclaimed from groups without protection. PostgreSQL and the API each have `MemoryLow=256M`. A unit's protection only counts up to what its parent is given, so `system.slice` has `MemoryLow=512M` and PostgreSQL's own slice, `system-postgresql.slice`, has 256M. The out-of-memory order is unchanged (see "When memory runs out").

Disk is not weighted. Weights for disk I/O only take effect with the BFQ disk scheduler, which the VM's virtual disks do not use. PostgreSQL and the journal are on the root disk, and workspaces are on the data disk, so they do not compete for the same device inside the VM. The workspace profile sets no `limits.cpu.priority` either; the slice weight alone gives the platform its priority.

Workspaces do share the data disk with each other, so each workspace volume has a throughput limit instead: 50 MB/s of reads and 50 MB/s of writes on the root disk and on the home, Docker and recovery volumes (`workspace_disk_io_limit` in `infra/ansible/site.yml`). The profile sets it on the root disk, and the controller sets it on the three volumes it creates and brings older workspaces up to the current value at their next start. Incus writes it into the workspace's cgroup `io.max` for each volume's own LVM thin device, which works on the LVM pool when the instance starts; Incus refuses to change a custom volume's limit while the workspace runs. A changed value reaches the root disk of every workspace at the next `make configure-vm`, and the other volumes at each workspace's next start.

The value was measured on the rehearsal VM (8 vCPUs, the thin pool on a 100 GB virtual disk) on 2026-12-11, with two workspaces. One ran `fio` for 5 minutes with direct I/O on its root disk and home volume, each with a 4 KiB random read and write job (queue depth 32) and a 1 MiB sequential read and write job (queue depth 8). The other, every 2 seconds, signed in, saved a file, opened a terminal and echoed in it (the load test's peer probes), and wrote 1 MiB synchronously to its home volume from the terminal (`dd` with `oflag=direct,dsync`). Times in milliseconds, median and highest:

| Peer action | No load | Load, no limit | Load, 50 MB/s limit |
|---|---|---|---|
| Sign-in | 8, 27 | 4, 180 | 4, 11 |
| Save a file | 12, 39 | 6, 189 | 6, 122 |
| Open a terminal and echo | 126, 192 | 421, 2015 | 65, 2154 |
| 1 MiB synchronous write | 122, 325 | 2212, 5926 (7 of 64 over 5 s) | 100, 1787 (none over 5 s) |
| Abusive workspace's total throughput | | about 980 MiB/s, 4,900 IOPS | about 170 MiB/s, 1,000 IOPS |

The limited run is the deployed controller and profile: both workspaces got the limit on all four volumes when they were created. Without a limit, the API's own actions stayed within 5 seconds, but a neighbour's disk work slowed about twentyfold and passed 5 seconds. With the limit, the neighbour's synchronous write stayed under 2 seconds and every action within 5 seconds. Opening a terminal peaked at about 2 seconds with and without the limit, so its worst case comes from something other than disk throughput. 50 MB/s is twice the workspace's 200 Mbit/s download cap, so a download, a `docker pull` or an `npm install` is still limited by the network rather than the disk.

The heavy security tests check this. Workspaces `a` and `b` each fill their CPUs and write to disk for 45 seconds, while `/health` through the edge and a terminal echo in `b` must each answer within one second. This contends the platform only when the two workspaces' CPUs cover the whole VM, as on the retired pilot VM's 4 vCPUs.

## Network bandwidth

Each workspace's network interface has two separate caps (SPEC.md section 19.4, docs/adr/0089-network-usage-guard-and-shaping.md): 10 Mbit/s up, about 1.25 MB/s, and 200 Mbit/s down, about 25 MB/s. Upload is the scarce direction on a school's line: the same uplink carries every student's terminal, so a few workspaces uploading at full speed can starve them, while 10 Mbit/s still serves a git push, an npm publish or a student's own preview. Download stays at 200 Mbit/s so Docker image pulls and package installs stay comfortable. No single workspace can fill the VM's uplink.

The site values are the **Upload** and **Download** boxes of the **Workspace limits** section of the Settings tab, and the worker's limits sync writes them to every running workspace within a minute, without a restart. They replace the old `workspace_network_limit` in `infra/ansible/site.yml`, which was one value for both directions and was applied by `make configure-vm`. The profile's `workspace_network_upload_limit` and `workspace_network_download_limit` still exist in `site.yml`, but only as the starting values a new instance has before its first sync. They must stay at 10 and 200 Mbit/s: a workspace whose caps equal the profile's keeps no network device of its own and follows the profile, so changing them later would quietly override the Settings value for those workspaces. Change the caps on the Settings tab, never in Ansible.

An administrator can give one workspace different caps, from 1 to 10,000 Mbit/s each, in its Limits dialog (SPEC.md section 19.4): **Upload** and **Download** are separate, and clearing one goes back to the site's value. The workspace gets its own copy of the profile's `eth0` with the new limits; a workspace with its own cap keeps it when the site value changes. Each cap counts everything that crosses the workspace's interface in that direction, including cached Docker pulls from the pull cache on the VM and a preview the student shares, because Incus limits an interface, not a destination; at 200 Mbit/s a cached pull is still quick. The student's Monitor shows the caps in effect ("Network: up to U Mbit/s up, D Mbit/s down"), and the admin Users tab shows them in the Network column's hover. `infra/tests/bandwidth.sh` measures the caps on the rehearsal VM: a download through Squid, a cached pull and an upload, a live change, clearing it, and a restart. Download holds at the cap second by second. Upload may burst above it, because Incus applies the limit with a policer and the test measures the figure on the sending side, before the policer drops packets, so the test judges upload within 15% of the cap on average and 35% at its peak, and download within 10% and 25%.

**The network guard.** A workspace that keeps its network busy is slowed, one direction at a time (SPEC.md section 19.4). Each direction is averaged over 15 minutes. Above 5 Mbit/s up the upload is held to 2 Mbit/s, and above 100 Mbit/s down the download is held to 10 Mbit/s. The slowdown lifts after a quiet period, when the workspace stops, or by an administrator. A 15-minute average at 100 Mbit/s does not trip on ordinary Docker pulls, though pulls through the pull cache count toward it.

**Traffic shaping.** The per-workspace caps do not bound what all workspaces upload together. Two optional answers of `portikus setup`, both off by default, put a budget on the uplink: one for every workspace's upload together, shared fairly between workspaces, and one for the tunnel's traffic (docs/INSTALL.md, "Traffic shaping", says how to choose them). Neither is part of a class server's sizing until the line is known: choose them from the uplink's real upload speed, together a little under it, and set them again when the line changes. A student's preview is served by Caddy and so is outside the workspace upload budget, but each workspace is still held to its own upload cap while it serves one. The 30 Mbit/s line at the Kitestring lab shows why: three workspaces uploading at their 10 Mbit/s cap fill it.

The connection-tracking table (262,144 entries) and the DNS and DHCP service on the workspace bridge are still shared by all workspaces. There is no sign of pressure on the connection table, so it has no per-workspace limit. DNS to the VM's resolver does: each workspace may send 100 DNS packets a second (burst 500) and hold 4 DNS-over-TCP connections, in every egress mode (SPEC.md 24.2), so one workspace cannot take the resolver's shared slots from the rest.

## When the storage pool fills

Workspace volumes are thin: each promises more space than it uses, and together they promise several times the pool's real size. The pool can therefore fill even though no single workspace is over its quota. The pool has two parts that can fill: the data itself, and the metadata, the pool's own record of which blocks belong to which volume. Either one full stops all writes.

- **A full pool fails writes at once.** The `lvm` role sets the pool to `--errorwhenfull y`. With LVM's default, a full pool holds every write for about 60 seconds before failing it, which freezes every running workspace at the same moment and can hang Incus operations, and with them the worker. Now the program that writes gets "No space left on device" straight away, and the platform keeps working.
- **Metadata use is measured.** Incus reports only data use, and the controller runs without the privileges `lvs` needs. So a root timer, `portikus-thinpool-status.timer`, writes both figures to `/run/portikus-thinpool.json` every minute, as `{"observedAt": ..., "dataPercent": ..., "metadataPercent": ...}`. The controller treats a missing file, or one more than five minutes old, as "unknown".
- **70% warns the administrator.** The pool's fill is the larger of data and metadata use. From 70% the Health tab shows a warning, and every administrator gets a notification without having to open the tab.
- **90% refuses new workspaces.** From 90% the controller refuses to create a workspace, and the student sees that there is no room right now. Starting, stopping and rebuilding existing workspaces still work. The refused workspace is created once space is freed.

The smoke test reads back the pool's full behaviour, the timer and the status file on every run.

## Backups in the thin pool

The nightly backup (docs/adr/0024-backups-pulled-to-host.md) uses the same thin pool as the workspaces, `workspace-data`:

- **The staging volume, `portikus-backups`, 30 GiB to start.** Incus writes each export there as a file before the host pulls it. It holds one volume's export at a time, and the file is deleted afterwards. Incus mounts its volumes with `discard`, so the freed space goes back to the pool. It starts at a default home (25 GiB) plus the recovery quota (3 GiB) plus 2 GiB for tar and gzip. Before each export, `portikus-backup-export` grows it to that volume's size plus 2 GiB when it is smaller, so a home an administrator has raised toward the 1024 GiB maximum still fits. It never shrinks. It is thin, so its size costs nothing until an export is written; at its peak, an export uses about the size of the files in the volume being exported.
- **A snapshot and a thin copy of each volume being exported.** Both share the volume's blocks, so they cost almost nothing when made. They grow only by what the running workspace writes during that volume's export. Both are deleted before the next volume starts.
- **Thin pool metadata.** Each snapshot and copy adds a little. On the rehearsal VM the metadata was 12% used, so there is plenty of room.

So a backup needs free pool space for the largest volume's files, one volume at a time, plus what workspaces write while it runs. With default quotas that is at most about 30 GiB, and the sizing above keeps 30 GiB for it. A home raised above the default quota needs its own extra room. The security suite and the load test both refuse to start when the pool is short of space. The pool growth in the `lvm` role does not change any of this: the backup volume lives inside the pool, and growing the pool gives it more room like everything else.

## Resizing a libvirt VM

The pilot VM is retired (2026-11-30) and kept shut down. The lab VM is sized on pve1. The rehearsal VM is sized with `REHEARSAL_VCPUS`, `REHEARSAL_MEMORY_MB` and `REHEARSAL_DATA_DISK_GB` on `make rehearsal-up`. When its data disk grows, the next `make configure-vm TOFU_ENV=rehearsal-libvirt` grows the thin pool: the `lvm` role grows the physical volume, then the thin pool's metadata and data, so the pool is again 90% of the disk.

OpenTofu refuses to shrink the disk, and the `lvm` role refuses to grow anything if the volume group sits on another device or holds anything but the thin pool. It never shrinks.

On the rehearsal VM, growing from 100 GiB to 150 GiB with `make rehearsal-up REHEARSAL_DATA_DISK_GB=150`, then `make configure-vm TOFU_ENV=rehearsal-libvirt`, gave:

| | Before | After |
|---|---|---|
| Disk seen by the VM | 100 GiB | 150 GiB, no reboot |
| Physical volume | 25 599 extents | 38 399 extents |
| Thin pool data | 89.8 GiB | 134.7 GiB |
| Thin pool metadata, and its spare | 92 MiB each | 136 MiB each |
| Left free in the volume group | 10 GiB | 15 GiB (10%) |
| Incus's total for the pool | 89.82 GiB | 134.73 GiB |

A second `configure-vm` changed nothing. The shrink refusal and both `lvm` refusals were tested on the rehearsal VM, and each left the disk and the volume group as they were.
