---
name: lab-deploy
description: Use only when Todd asks to deploy main or an epic head to the lab VM (VM 140, https://portikus.kitestringlabs.org); covers the build, database dump, package install, workspace image, and smoke test.
---

# Deploying to the lab VM

Deploy only when Todd asks. Lab VM 140 is the development and test target
until the Franklin class starts (about the end of February 2027). Until
then, reading its database and making hand fixes there is authorized, but
still take a dump before anything destructive. Once the class starts, the
VM holds real students: stop and ask Todd before any change. Background and
rules: docs/OPERATIONS.md, "The lab VM", "Rules that hold for every lab VM
change", "Before a change: a database dump" and "Deploying".

Facts: the site is https://portikus.kitestringlabs.org, with previews on
`*.kitestringlabs.dev`, reached through a Cloudflare Tunnel. The VM is 10.20.30.30
on the Proxmox host pve1.kitestringlabs.org. The SSH user is `todd`, who has
passwordless sudo and is in `incus-admin`. From linux-dev, `ssh 10.20.30.30`
goes through pve1 by `~/.ssh/config` (ProxyJump `pve1-lab`). The database is
`sudo -u postgres psql -d portikus`, and Incus instances live in project
`portikus`.

Never run against pve1 itself: it is look-only for agents. Never run
`dpkg-reconfigure portikus`, never preseed the install answers again, and never
print the Cloudflare DNS token. The install answers are the preseed in
docs/INSTALL.md, "Behind a Cloudflare Tunnel"; keep them as they are.

The VM cannot reach linux-dev, so register LTI keysets inline, not by URL.
The VM holds Todd's own workspace. The smoke test skips its lifecycle checks
while a workspace it did not create exists; that is expected.

## Steps

1. **Confirm the commit.** `git fetch origin`, then check
   `git rev-parse origin/<branch>` is the commit Todd means. Merges land on
   GitHub, so a local branch can be far behind.
2. **Build in a separate worktree** at that commit, never in the main
   checkout: `git worktree add <path> origin/<branch>`. In it, with the
   .nvmrc Node on PATH, run `corepack pnpm install --frozen-lockfile` and
   check `git rev-parse HEAD` equals `origin/<branch>`.
3. **Record the current version:**
   `ssh todd@10.20.30.30 dpkg -s portikus | grep Version`.
4. **Dump the database first.** Use the command in docs/OPERATIONS.md
   "Before a change: a database dump", with `todd@10.20.30.30` in place of
   the address it shows. Name the file `portikus-pre-<label>-<date>.dump`,
   where the label names the change (for example `epic79`).
5. **Deploy the build** from the worktree:
   `make deploy-app VM_IP=10.20.30.30 SSH_USER=todd`. It builds the package
   and installs it, which reruns setup.
6. **Check setup.** Wait until `systemctl show portikus-setup.service -p
   ActiveState` is no longer `activating`. Then check `Result=success`
   (`systemctl show portikus-setup.service -p Result`) and that the
   `PLAY RECAP` in `sudo journalctl -u portikus-setup` ends with `failed=0`.
   Check new migrations applied and every `portikus-*` service is active
   (`systemctl list-units 'portikus-*'`). Then
   `curl -s https://portikus.kitestringlabs.org/health`. API logs are
   `sudo journalctl -u portikus-api -o cat`.
7. **Workspace image, when anything under `infra/workspace-image/` changed**
   since the commit the VM's image was built from (`git diff --stat <old>
   <new> -- infra/workspace-image/`), whether or not its VERSION moved. Run
   `make build-workspace-image VM_IP=10.20.30.30 SSH_USER=todd`. It builds
   the image on the VM and makes it the default. Keep the previous image as
   the rollback.
8. **Run the smoke test** from the worktree, until the class starts:
   `make smoke-test VM_IP=10.20.30.30 SSH_USER=todd PORTIKUS_PUBLIC_HOST=portikus.kitestringlabs.org PORTIKUS_PUBLIC_PORT=443 PORTIKUS_PREVIEW_SUFFIX=kitestringlabs.dev`.
   `make security-test` with the same variables may also run; its
   wrong-password tries can send Pushover alerts to the administrator, so
   tell Todd before running it. Name each skip in the report and treat any
   failure as real. **Once the class starts, never run either on this VM.**
9. **Clean up.** Remove the build worktree once Todd is happy with the
   deploy.

## Roll back

To a release: `sudo apt-get install --allow-downgrades portikus=<version>` on
the VM. If a development migration ran, the database has to go back with a
Proxmox snapshot rollback. Only Todd does that; snapshots are taken on pve1.
Stop and tell him.

## Report

Give Todd, in plain English:

- the version string before and after (it carries the commit);
- the setup result (`Result=success` and `failed=0`, or the failing step);
- migrations applied;
- workspace image versions: new default, rollback, any kept for a
  workspace;
- smoke counts (passed, failed, skipped) and what each skip was;
- the dump file name.
