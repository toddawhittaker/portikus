# Documented operator entry point (STACK.md section 31).
# Every target is a thin wrapper over a tool that stays usable on its own.

.PHONY: help install check docs-check typecheck lint format test test-coverage build dev clean \
       infra-check backup-scope-test bootstrap-host wait-vm infra-plan infra-apply configure-vm smoke-test security-test destroy-pilot rebuild-pilot \
       publish-vm unpublish-vm rehearsal-up rehearsal-destroy rehearsal-snapshot rehearsal-snapshot-run rehearsal-rollback rehearsal-rollback-run rehearsal-pin-host-key rehearsal-oidc-mock rehearsal-oidc-mock-remove rehearsal-oidc-mock-run rehearsal-hold rehearsal-release rehearsal-nightly-install rehearsal-preflight rehearsal-lti tofu-destroy install-test \
       build-deb install-screens screenshots model-check deploy-app build-workspace-image workspace-create workspace-destroy \
       backup-setup backup backup-install-timer backup-install-channel backup-install-key restore \
       mock-lms lti-mock-register lti-mock-unregister external-port-check \
       demo-setup demo-check demo demo-narration demo-narration-final

help: ## Show the available targets
	@grep -hE '^[a-zA-Z0-9_-]+:.*?## ' $(MAKEFILE_LIST) \
		| awk 'BEGIN {FS = ":.*?## "}; {printf "  %-12s %s\n", $$1, $$2}'

install: ## Install workspace dependencies from the lockfile
	pnpm install --frozen-lockfile

check: typecheck lint docs-check test-coverage build infra-check ## Run every repository check, including the infrastructure checks CI runs

docs-check: ## Fail on Markdown links and images that point at missing files
	python3 scripts/check-docs-links.py

typecheck: ## Type-check every package and app
	pnpm typecheck

lint: ## Lint and formatting (Biome), comment history, unused code (Knip), copied code (jscpd)
	pnpm lint

format: ## Rewrite files to the Biome format
	pnpm format

test: ## Run the Vitest unit and integration tests
	pnpm test

test-coverage: ## Run the Vitest tests with coverage and check the coverage floors
	pnpm test:coverage

build: ## Build every package and app
	pnpm build

dev: ## Run every app in watch mode
	pnpm dev

clean: ## Remove build output
	rm -rf dist apps/*/dist packages/*/dist apps/*/.tsbuild packages/*/.tsbuild coverage playwright-report test-results
	find . -name '*.tsbuildinfo' -not -path './node_modules/*' -delete

# ── Infrastructure targets (STACK.md section 31) ─────────────────

# TOFU_ENV picks the OpenTofu environment: rehearsal-libvirt, the default, is
# the throwaway rehearsal VM; dev-libvirt is the retired pilot VM (kept shut
# down), which only destroy-pilot, rebuild-pilot and publish-vm act on.
TOFU_ENV ?= rehearsal-libvirt
TOFU_DIR := infra/tofu/environments/$(TOFU_ENV)

# The rehearsal state lives outside the repository so every worktree shares it.
REHEARSAL_STATE ?= $(HOME)/.local/state/portikus/rehearsal-libvirt/terraform.tfstate
REHEARSAL_SSH_KEY ?= $(HOME)/.ssh/id_ed25519.pub
REHEARSAL_VCPUS ?= 8
REHEARSAL_MEMORY_MB ?= 8192

# tofu_attr TYPE,NAME,PATH -- one attribute of a resource, read straight from
# TOFU_READ_STATE so no `tofu init` is needed; PATH is dot-separated.
tofu_attr = $(shell python3 -c 'import functools, json, sys; a = next(r["instances"][0]["attributes"] for r in json.load(open(sys.argv[1]))["resources"] if r["type"] == sys.argv[2] and r["name"] == sys.argv[3]); print(functools.reduce(lambda v, k: v[int(k)] if k.isdigit() else v[k], sys.argv[4].split("."), a))' '$(TOFU_READ_STATE)' $(1) $(2) $(3) 2>/dev/null)

ifeq ($(TOFU_ENV),dev-libvirt)
TOFU_STATE := $(TOFU_DIR)/terraform.tfstate
TOFU_INIT_ARGS :=
# A git worktree has no state of its own; read the pilot's from the main
# checkout, the parent of the repository's common git directory. Only reads
# fall back, tofu itself still uses TOFU_STATE.
MAIN_CHECKOUT := $(abspath $(shell git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)/..)
TOFU_READ_STATE := $(firstword $(wildcard $(TOFU_STATE)) $(MAIN_CHECKOUT)/$(TOFU_STATE))
else ifeq ($(TOFU_ENV),rehearsal-libvirt)
TOFU_STATE := $(REHEARSAL_STATE)
TOFU_READ_STATE := $(REHEARSAL_STATE)
TOFU_INIT_ARGS := -backend-config=path=$(REHEARSAL_STATE)
export TF_VAR_ssh_public_key := $(shell cat $(REHEARSAL_SSH_KEY) 2>/dev/null)
export TF_VAR_vcpus := $(REHEARSAL_VCPUS)
export TF_VAR_memory_mb := $(REHEARSAL_MEMORY_MB)
# The disk never shrinks, so the default is the size it was last grown to.
rehearsal_disk_bytes := $(call tofu_attr,terraform_data,data_disk_size,triggers_replace.value)
REHEARSAL_DATA_DISK_GB ?= $(if $(rehearsal_disk_bytes),$(shell echo $$(( $(rehearsal_disk_bytes) / 1073741824 ))),100)
export TF_VAR_data_disk_size_bytes := $(shell echo $$(( $(REHEARSAL_DATA_DISK_GB) * 1073741824 )))
# Its accounts come from a restored dex.dump or the local administrator the
# play makes, never the pilot's retired users file, whose import would make
# restore.sh refuse the VM.
# An exported PORTIKUS_USERS_FILE does not override this; the command line does.
PORTIKUS_USERS_FILE := /nonexistent
# Its own LTI platforms file, trusting a mock LMS on the host's address on
# the rehearsal network, never the pilot's mock; rehearsal-up writes it.
PORTIKUS_LTI_PLATFORMS_FILE := $(dir $(REHEARSAL_STATE))lti-platforms.json
MOCK_LMS_PORT ?= 8766
MOCK_LMS_HOST ?= $(MOCK_LMS_BRIDGE_IP)
MOCK_LMS_BIND ?= 127.0.0.1 $(MOCK_LMS_BRIDGE_IP)
# Served over https, so roster sync reaches its token endpoint through the
# egress proxy's CONNECT as it reaches a real LMS (ADR 0027); the smoke test
# starts it with a certificate from the VM's Caddy root.
MOCK_LMS_SCHEME = https
else
$(error TOFU_ENV must be dev-libvirt or rehearsal-libvirt, not '$(TOFU_ENV)')
endif

# Read straight from the state file, so no `tofu init` is needed to learn it.
tofu_output = $(shell python3 -c 'import json, sys; v = json.load(open(sys.argv[1]))["outputs"][sys.argv[2]]["value"]; print(v[0] if isinstance(v, list) else v)' '$(TOFU_READ_STATE)' $(1) 2>/dev/null)
TOFU_VM_NAME = $(call tofu_attr,libvirt_domain,vm,name)

# Set when the pilot's state is only readable from the main checkout, so a
# tofu command here would start from empty state and plan a second pilot.
# A first-ever apply in the main checkout has no state either, so it is exempt.
TOFU_IN_WORKTREE := $(and $(filter-out $(TOFU_STATE),$(TOFU_READ_STATE)),$(filter-out $(MAIN_CHECKOUT),$(CURDIR)))

# First recipe line of every OpenTofu target: name the VM, refuse in a
# worktree that has no state, and never let the rehearsal environment act on
# a state file that holds a live server's VM.
TOFU_BANNER = @echo "$@: OpenTofu environment $(TOFU_ENV), state $(TOFU_STATE), VM '$(or $(TOFU_VM_NAME),<none yet>)'"; \
	test -z "$(TOFU_IN_WORKTREE)" || { echo "$@: run OpenTofu from the main checkout: this worktree has no state of its own"; exit 1; }; \
	test "$(TOFU_ENV)" = dev-libvirt || test "$(TOFU_VM_NAME)" != portikus || { echo "$@: that state holds a live server's VM, not the rehearsal VM; refusing"; exit 1; }

# Recipe line for targets that need the VM; $(call REQUIRE_VM_IP,<target>)
# names a different make target to run first than infra-apply.
REQUIRE_VM_IP = @test -n "$(VM_IP)" || { echo "$@: no VM address; run make $(or $(1),infra-apply) first or pass VM_IP=<ip>"; exit 1; }

# One lock file serves every create and destroy of the rehearsal VM, and the
# scheduled run (infra/host/rehearsal-nightly.sh) holds it for its whole run,
# so nobody adopts or destroys a VM that another run is using. The scheduled
# run sets REHEARSAL_LOCK_HELD for the makes it starts.
REHEARSAL_LOCK ?= $(HOME)/.local/state/portikus/rehearsal.lock
REHEARSAL_LOCK_WAIT ?= 900
# $(call WITH_REHEARSAL_LOCK,<command>)
WITH_REHEARSAL_LOCK = mkdir -p '$(dir $(REHEARSAL_LOCK))' && ( \
	if [ -z "$$REHEARSAL_LOCK_HELD" ]; then \
		flock -w $(REHEARSAL_LOCK_WAIT) 9 || { echo "$@: the rehearsal lock $(REHEARSAL_LOCK) is still held after $(REHEARSAL_LOCK_WAIT) seconds by another rehearsal create or destroy or by the scheduled rehearsal run; try again when it has finished"; exit 1; }; \
	fi; \
	$(1) ) 9>>'$(REHEARSAL_LOCK)'

# One make per step: goals given to one make run at once under make -j.
REHEARSAL_MAKE = $(MAKE) --no-print-directory TOFU_ENV=rehearsal-libvirt
rehearsal-up: ## Create or update the rehearsal VM and wait for it, and register its own mock LMS (REHEARSAL_VCPUS, REHEARSAL_MEMORY_MB, REHEARSAL_DATA_DISK_GB size it)
	@+$(call WITH_REHEARSAL_LOCK,$(REHEARSAL_MAKE) rehearsal-preflight && $(REHEARSAL_MAKE) infra-apply && $(REHEARSAL_MAKE) rehearsal-pin-host-key && $(REHEARSAL_MAKE) wait-vm && $(REHEARSAL_MAKE) rehearsal-lti)

# A make of its own, so the mock's address comes from the network infra-apply made.
rehearsal-lti:
	@test "$(TOFU_ENV)" = rehearsal-libvirt || { echo "rehearsal-lti: TOFU_ENV must be rehearsal-libvirt"; exit 1; }
	@test -n "$(MANAGEMENT_CIDR)" || { echo "rehearsal-lti: no rehearsal network in $(TOFU_STATE)"; exit 1; }
	$(LTI_MOCK_CLI) register --url $(MOCK_LMS_URL)

# The hold keeps the scheduled run off the kept VM while an agent uses it;
# the run ignores one older than 12 hours (docs/WORKFLOW.md, "The kept rehearsal VM").
REHEARSAL_HOLD = $(dir $(REHEARSAL_LOCK))rehearsal.hold
rehearsal-hold: ## Keep the scheduled rehearsal run off the kept rehearsal VM while you use it (WHY="<what for>"); make rehearsal-release ends it
	@test -n '$(WHY)' || { echo '$@: say what the VM is held for, e.g. make rehearsal-hold WHY="epic 86 smoke"'; exit 1; }
	@mkdir -p '$(dir $(REHEARSAL_LOCK))'
	@printf 'who: %s\nwhy: %s\nsince: %s\n' "$$(id -un)@$$(hostname)" '$(WHY)' "$$(date -Is)" >'$(REHEARSAL_HOLD)'
	@echo "$@: held until make rehearsal-release, or 12 hours"

rehearsal-release: ## End the hold make rehearsal-hold took, also after a failed run
	@rm -f '$(REHEARSAL_HOLD)'
	@echo "$@: the rehearsal VM is no longer held"

rehearsal-destroy: ## Destroy the rehearsal VM, its snapshot, disks, network and pool (never the retired pilot VM), and forget its SSH host key in ~/.ssh/known_hosts
	@$(call WITH_REHEARSAL_LOCK,$(MAKE) --no-print-directory TOFU_ENV=rehearsal-libvirt TOFU_DESTROY_CALLER=rehearsal-destroy tofu-destroy)

# Both snapshot targets act on the libvirt domain portikus-rehearsal only; the
# script fixes the name, and the sub-make fixes TOFU_ENV so VM_IP is never the pilot's.
rehearsal-snapshot: ## Snapshot the rehearsal VM after install, first sign-in and make build-workspace-image: shuts it off, snapshots both disks as "ready" (replacing the last one), starts it again
	@$(MAKE) --no-print-directory TOFU_ENV=rehearsal-libvirt rehearsal-snapshot-run

rehearsal-snapshot-run:
	@test "$(TOFU_ENV)" = rehearsal-libvirt || { echo "rehearsal-snapshot: TOFU_ENV must be rehearsal-libvirt"; exit 1; }
	@bash infra/scripts/rehearsal-snapshot.sh snapshot
	@if [ "$$(virsh -c qemu:///system domstate portikus-rehearsal)" = running ]; then $(MAKE) --no-print-directory wait-vm VM_IP=$(REHEARSAL_VM_IP); fi

rehearsal-rollback: ## Roll the rehearsal VM back to its "ready" snapshot and start it, ready for a smoke run; refuses when there is no snapshot
	@$(MAKE) --no-print-directory TOFU_ENV=rehearsal-libvirt rehearsal-rollback-run

# The snapshot's SSH host key replaces whatever the VM had since, so the one
# in ~/.ssh/known_hosts no longer matches.
rehearsal-rollback-run:
	@test "$(TOFU_ENV)" = rehearsal-libvirt || { echo "rehearsal-rollback: TOFU_ENV must be rehearsal-libvirt"; exit 1; }
	@bash infra/scripts/rehearsal-snapshot.sh rollback
	@$(MAKE) --no-print-directory rehearsal-pin-host-key
	@$(MAKE) --no-print-directory wait-vm VM_IP=$(REHEARSAL_VM_IP)

# The mock OIDC provider the smoke test's sign-in trial uses, placed on or
# taken from the rehearsal VM only: the address is the one the rehearsal
# state names, never VM_IP, and the script refuses any other.  Under the
# rehearsal lock, so it never changes the VM in the middle of the scheduled run.
rehearsal-oidc-mock: ## Put the mock OIDC provider on the rehearsal VM at https://<site>/oidc-mock, for the smoke test's sign-in trial (it reruns setup)
	@$(call WITH_REHEARSAL_LOCK,$(MAKE) --no-print-directory TOFU_ENV=rehearsal-libvirt rehearsal-oidc-mock-run OIDC_MOCK_ACTION=place)

rehearsal-oidc-mock-remove: ## Take the mock OIDC provider, its trusted root and its Caddy route off the rehearsal VM (it reruns setup)
	@$(call WITH_REHEARSAL_LOCK,$(MAKE) --no-print-directory TOFU_ENV=rehearsal-libvirt rehearsal-oidc-mock-run OIDC_MOCK_ACTION=remove)

rehearsal-oidc-mock-run:
	@test "$(TOFU_ENV)" = rehearsal-libvirt || { echo "$@: TOFU_ENV must be rehearsal-libvirt"; exit 1; }
	@test -n '$(REHEARSAL_VM_IP)' || { echo "$@: the rehearsal state names no VM address; run make rehearsal-up"; exit 1; }
	PORTIKUS_REHEARSAL_VM_IP='$(REHEARSAL_VM_IP)' PORTIKUS_SSH_USER='$(SSH_USER)' \
		bash infra/host/oidc-mock-place.sh '$(OIDC_MOCK_ACTION)' '$(REHEARSAL_VM_IP)'

# Pin the rehearsal VM's SSH host key in known_hosts, replacing the one a
# rebuild or rollback made stale, so wait-vm, Ansible and deploy-app check it
# (SPEC.md section 24.10).  The key is read over the host's own libvirt
# network, from the address the rehearsal state names, never VM_IP, so no
# other server's pin is replaced.  It waits for sshd, which a new VM starts
# only once cloud-init has made the host keys.
SSH_KNOWN_HOSTS ?= $(HOME)/.ssh/known_hosts
REHEARSAL_PIN_TRIES ?= 60
REHEARSAL_PIN_INTERVAL ?= 5
rehearsal-pin-host-key:
	@test "$(TOFU_ENV)" = rehearsal-libvirt || { echo "$@: TOFU_ENV must be rehearsal-libvirt"; exit 1; }
	@ip='$(REHEARSAL_VM_IP)'; \
	if [ -z "$$ip" ] && [ -n '$(TOFU_VM_NAME)' ]; then \
		for i in $$(seq 1 24); do ip=$$($(vm_lease_cmd)); [ -n "$$ip" ] && break; sleep 5; done; \
	fi; \
	test -n "$$ip" || { echo "$@: the rehearsal state names no VM address; run make rehearsal-up"; exit 1; }; \
	keys=; for i in $$(seq 1 $(REHEARSAL_PIN_TRIES)); do \
		keys=$$(ssh-keyscan -T 5 "$$ip" 2>/dev/null | grep -v '^#'); [ -n "$$keys" ] && break; sleep $(REHEARSAL_PIN_INTERVAL); \
	done; \
	test -n "$$keys" || { echo "$@: $$ip did not answer SSH; known_hosts is unchanged"; exit 1; }; \
	mkdir -p '$(dir $(SSH_KNOWN_HOSTS))'; touch '$(SSH_KNOWN_HOSTS)'; \
	ssh-keygen -R "$$ip" -f '$(SSH_KNOWN_HOSTS)' >/dev/null 2>&1; \
	printf '%s\n' "$$keys" >>'$(SSH_KNOWN_HOSTS)'; \
	echo "$@: pinned $$ip's SSH host key in $(SSH_KNOWN_HOSTS)"

# A user timer, not a system one: the run needs this account's SSH key, gh
# sign-in and rehearsal state. The script is copied out so a branch switch in
# this checkout never changes what runs at night.
rehearsal-nightly-install: ## Install and enable this user's nightly 02:30 rehearsal smoke and security run against each new published release (docs/WORKFLOW.md, "Scheduled rehearsal run")
	install -D -m 0755 infra/host/rehearsal-nightly.sh $(HOME)/.local/libexec/portikus/rehearsal-nightly.sh
	install -D -m 0644 -t $(HOME)/.config/systemd/user infra/host/systemd/portikus-rehearsal-nightly.service infra/host/systemd/portikus-rehearsal-nightly.timer
	systemctl --user daemon-reload
	systemctl --user enable --now portikus-rehearsal-nightly.timer
	@loginctl show-user "$$(id -un)" -p Linger | grep -qx Linger=yes \
		|| echo "rehearsal-nightly-install: lingering is off, so the timer runs only while $$(id -un) is signed in; sudo loginctl enable-linger $$(id -un) turns it on"
	systemctl --user list-timers portikus-rehearsal-nightly.timer --no-pager

# The script fixes TOFU_ENV=rehearsal-libvirt and ignores VM_IP, so it cannot reach the pilot.
install-test: ## apt install portikus on a fresh rehearsal VM from a local signed repository, claim the administrator, smoke test, upgrade, destroy it (IMAGE_JOBS=1 adds the image job rehearsal; UPGRADE_FROM_PUBLISHED=1 upgrades from the published release instead; KEEP_VM=1 keeps the VM; STANDIN=1 installs the Cloudflare Tunnel layout and smoke tests through a stand-in connector, then stops and keeps the VM)
	IMAGE_JOBS=$(IMAGE_JOBS) KEEP_VM=$(KEEP_VM) STANDIN=$(STANDIN) bash infra/tests/install-test.sh

# Refuses to start the VM when the host lacks its memory; a running VM is fine.
rehearsal-preflight:
	@test "$(TOFU_ENV)" = rehearsal-libvirt || { echo "rehearsal-preflight: TOFU_ENV must be rehearsal-libvirt"; exit 1; }
	@test -n "$(TF_VAR_ssh_public_key)" || { echo "rehearsal-preflight: no SSH public key at $(REHEARSAL_SSH_KEY); set REHEARSAL_SSH_KEY=<file>"; exit 1; }
	@mkdir -p "$(dir $(REHEARSAL_STATE))"
	@if [ "$$(virsh -c qemu:///system domstate portikus-rehearsal 2>/dev/null)" = running ]; then \
		echo "rehearsal-preflight: portikus-rehearsal is already running"; \
	else \
		avail=$$(free -m | awk '/^Mem:/ {print $$7}'); \
		if [ "$$avail" -lt $(REHEARSAL_MEMORY_MB) ]; then \
			echo "rehearsal-preflight: the host has $$avail MiB available, less than the VM's $(REHEARSAL_MEMORY_MB) MiB; lower REHEARSAL_MEMORY_MB or free memory"; exit 1; \
		fi; \
		echo "rehearsal-preflight: $$avail MiB available for a $(REHEARSAL_MEMORY_MB) MiB VM"; \
	fi

# Only rehearsal-destroy and destroy-pilot call this; each fixes TOFU_ENV
# and sets the private TOFU_DESTROY_CALLER so a direct call is refused.
# A recreated VM keeps its address (fixed MAC) but gets a new SSH host key,
# so the old one is forgotten; VM_IP is expanded before the destroy runs.
tofu-destroy:
	@test -n "$(TOFU_DESTROY_CALLER)" || { echo "tofu-destroy: use make destroy-pilot or make rehearsal-destroy"; exit 1; }
	$(TOFU_BANNER)
	cd $(TOFU_DIR) && tofu init -input=false $(TOFU_INIT_ARGS) && tofu destroy
	@ip='$(VM_IP)'; if [ -n "$$ip" ]; then ssh-keygen -R "$$ip" >/dev/null 2>&1 || true; echo "tofu-destroy: forgot $$ip's SSH host key in ~/.ssh/known_hosts"; fi

# infra/tests/run-checks.sh is the one list of checks; CI's jobs call the
# same script, one group per step.
infra-check: ## Run every infrastructure and packaging check CI runs (infra/tests/run-checks.sh)
	@for t in tofu ansible-lint ansible-galaxy shellcheck docker; do \
		command -v $$t >/dev/null || { echo "infra-check: $$t is not installed (see docs/WORKFLOW.md, Local development)"; exit 1; }; \
	done
	ansible-galaxy collection install --force -r infra/ansible/requirements.yml
	bash infra/tests/run-checks.sh

backup-scope-test: ## Check what the backup and restore scripts may touch, with fakes for ssh and Incus (no VM)
	bash infra/tests/backup-scope-test.sh

bootstrap-host: ## Install host prerequisites (KVM, libvirt, OpenTofu, Ansible, age, SOPS)
	bash infra/host/dev-libvirt/bootstrap.sh

infra-plan: ## Show what OpenTofu would change in the platform VM
	$(TOFU_BANNER)
	cd $(TOFU_DIR) && tofu init -input=false $(TOFU_INIT_ARGS) && tofu plan

infra-apply: ## Create or update the platform VM and disks (TOFU_ENV=rehearsal-libvirt for the rehearsal VM)
	$(TOFU_BANNER)
	cd $(TOFU_DIR) && tofu init -input=false $(TOFU_INIT_ARGS) && tofu apply

# The VM address comes from OpenTofu state; override with VM_IP=<ip>. The
# state has none after an apply that only started a stopped VM, so fall back
# to libvirt's DHCP lease for the domain this environment's state names.
vm_lease_cmd = virsh -q -c qemu:///system domifaddr --source lease '$(TOFU_VM_NAME)' 2>/dev/null | awk '$$3 == "ipv4" { sub("/.*", "", $$4); print $$4; exit }'
STATE_VM_IP = $(or $(call tofu_output,vm_ip),$(if $(TOFU_VM_NAME),$(shell $(vm_lease_cmd))))
VM_IP ?= $(STATE_VM_IP)
# The rehearsal VM's address as its own state names it, never VM_IP; the smoke
# test lets only that VM's Caddy root sign the https mock LMS a certificate.
REHEARSAL_VM_IP = $(if $(filter rehearsal-libvirt,$(TOFU_ENV)),$(if $(filter-out portikus,$(TOFU_VM_NAME)),$(STATE_VM_IP)))
MANAGEMENT_CIDR ?= $(call tofu_output,management_cidr)

# The host's own LAN address, taken from its default route.
HOST_IP ?= $(shell ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($$i == "src") { print $$(i + 1); exit }}')

# The account SSH and Ansible use on the VM: the one cloud-init makes on the
# libvirt VMs.  It needs passwordless sudo.
SSH_USER ?= deploy

# Non-empty when VM_IP names a host other than this state's libvirt VM.
FOREIGN_HOST = $(and $(filter command line environment,$(origin VM_IP)),$(filter-out $(call tofu_output,vm_ip),$(VM_IP)))

# The site name the VM's Caddy serves. A libvirt VM from a state here is
# named after the host's address through nip.io; any other host is named
# after its own address, as the play itself would name it.
PORTIKUS_PUBLIC_HOST ?= $(if $(FOREIGN_HOST),portikus.$(VM_IP).nip.io,portikus.$(HOST_IP).nip.io)

# The port browsers connect to.
PORTIKUS_PUBLIC_PORT ?= 443

# Workspace storage (docs/SPEC.md section 21.12). OpenTofu gives each libvirt VM
# an empty second disk for it, so erasing that disk is confirmed here.  Any
# other host must name its own.
PORTIKUS_STORAGE ?= $(if $(FOREIGN_HOST),,/dev/vdb)
PORTIKUS_STORAGE_CONFIRM ?= $(if $(FOREIGN_HOST),,true)
# none: these VMs build their image with make build-workspace-image rather
# than download a published one.
PORTIKUS_IMAGE_VERSION ?= none

# Block until the VM answers SSH and cloud-init has finished, so Ansible does
# not race the first-boot apt update. A host without cloud-init is ready once
# it answers. cloud-init status exits 2 when it finished with recoverable
# warnings, which is ready; only a failed boot (1) keeps waiting. The host
# key must already be in known_hosts (SPEC.md section 24.10): rehearsal-up and
# rehearsal-rollback pin the rehearsal VM's, and any other server's is the
# operator's to check.  A key that does not match stops the wait at once.
wait-vm: ## Wait for the platform VM to finish first boot
	@ip='$(VM_IP)'; \
	if [ -z "$$ip" ] && [ -n '$(TOFU_VM_NAME)' ]; then \
		echo "wait-vm: no address in the state; waiting for libvirt to lease one to '$(TOFU_VM_NAME)'"; \
		for i in $$(seq 1 24); do ip=$$($(vm_lease_cmd)); [ -n "$$ip" ] && break; sleep 5; done; \
	fi; \
	test -n "$$ip" || { echo "wait-vm: no VM address; run make infra-apply first or pass VM_IP=<ip>"; exit 1; }; \
	for i in $$(seq 1 60); do \
		err=$$(ssh -n -o BatchMode=yes -o ConnectTimeout=5 -o StrictHostKeyChecking=yes \
			-o LogLevel=ERROR '$(SSH_USER)'@$$ip 'command -v cloud-init >/dev/null || exit 0; cloud-init status --wait >/dev/null 2>&1; cloud-init status; rc=$$?; [ $$rc -eq 0 ] || [ $$rc -eq 2 ]' 2>&1 >/dev/null) && exit 0; \
		case "$$err" in *"Host key verification failed"*) \
			echo "wait-vm: $$ip's SSH host key is missing from known_hosts or does not match it. For the rehearsal VM, make rehearsal-pin-host-key pins it; for any other server, check its key and add it (ssh-keygen -F $$ip shows the pin)"; exit 1;; \
		esac; \
		sleep 5; \
	done; echo "wait-vm: $$ip did not become ready"; exit 1

# Ansible runs from infra/ansible, so a local package path has to be absolute.
PORTIKUS_DEB_ABS := $(if $(PORTIKUS_DEB),$(abspath $(PORTIKUS_DEB)),)

# ── Sign-in provider and accounts (docs/adr/0023, docs/adr/0031) ───
# Every site signs in through Dex.  An institution's provider is one Dex
# connector, named by PORTIKUS_DEX_UPSTREAM: ldap, entra, google or oidc.
# Dex reaches it through the egress proxy; PORTIKUS_EGRESS_EXTRA_HOSTS adds hosts.
# The retired Dex users file, kept on this machine and never copied to the VM
# except for the one-time import into Dex's storage (ADR 0028).
# The Users view manages Dex accounts now.
PORTIKUS_USERS_FILE ?= $(HOME)/.config/portikus/users.json

# The connector settings, exported as they are, so an LDAP filter's
# parentheses and the two secrets never pass through a recipe line, where
# make's echo and ps would show them.
export PORTIKUS_ENTRA_TENANT_ID PORTIKUS_ENTRA_ROLE_SOURCE PORTIKUS_GOOGLE_DOMAINS PORTIKUS_GOOGLE_ADMIN_EMAIL
export PORTIKUS_EGRESS_EXTRA_HOSTS
export PORTIKUS_DEX_UPSTREAM PORTIKUS_DEX_UPSTREAM_CLIENT_ID PORTIKUS_DEX_UPSTREAM_CLIENT_SECRET
export PORTIKUS_DEX_UPSTREAM_ISSUER PORTIKUS_OIDC_UPSTREAM_GROUPS_CLAIM PORTIKUS_OIDC_UPSTREAM_EXTRA_SCOPES
export PORTIKUS_ADMIN_EMAIL
export PORTIKUS_ALERT_PUSHOVER_USER_KEY PORTIKUS_ALERT_PUSHOVER_APP_TOKEN PORTIKUS_ALERT_WEBHOOK_URL
export PORTIKUS_LDAP_HOST PORTIKUS_LDAP_SCHEMA PORTIKUS_LDAP_BIND_DN PORTIKUS_LDAP_BIND_PASSWORD
export PORTIKUS_LDAP_USER_BASE_DN PORTIKUS_LDAP_USER_FILTER PORTIKUS_LDAP_GROUP_BASE_DN
export PORTIKUS_LDAP_ROOT_CA PORTIKUS_LDAP_IP_ALLOW

ANSIBLE_ENV = PORTIKUS_VM_IP=$(VM_IP) PORTIKUS_SSH_USER=$(SSH_USER) PORTIKUS_MANAGEMENT_CIDR=$(MANAGEMENT_CIDR) \
	PORTIKUS_STORAGE=$(PORTIKUS_STORAGE) PORTIKUS_STORAGE_CONFIRM=$(PORTIKUS_STORAGE_CONFIRM) \
	PORTIKUS_IMAGE_VERSION=$(PORTIKUS_IMAGE_VERSION) \
	PORTIKUS_VERSION=$(PORTIKUS_VERSION) PORTIKUS_DEB=$(PORTIKUS_DEB_ABS) \
	PORTIKUS_PUBLIC_HOST=$(PORTIKUS_PUBLIC_HOST) PORTIKUS_PUBLIC_PORT=$(PORTIKUS_PUBLIC_PORT) \
	PORTIKUS_USERS_FILE="$(abspath $(PORTIKUS_USERS_FILE))" \
	PORTIKUS_OIDC_SCOPES="$(PORTIKUS_OIDC_SCOPES)" \
	PORTIKUS_OIDC_STUDENT_GROUP=$(PORTIKUS_OIDC_STUDENT_GROUP) \
	PORTIKUS_OIDC_ADMIN_GROUP=$(PORTIKUS_OIDC_ADMIN_GROUP) \
	PORTIKUS_OIDC_INSTRUCTOR_GROUP=$(PORTIKUS_OIDC_INSTRUCTOR_GROUP) \
	PORTIKUS_LTI_PLATFORMS_FILE="$(abspath $(PORTIKUS_LTI_PLATFORMS_FILE))"

configure-vm: wait-vm ## Run Ansible to converge the platform VM (newest release; PORTIKUS_VERSION=<ver> rolls back, PORTIKUS_DEB=<path> installs a local build, PORTIKUS_PUBLIC_HOST=<name> names the site, PORTIKUS_PUBLIC_PORT=<port> the port it is served on, PORTIKUS_DEX_UPSTREAM=none|ldap|entra|google|oidc connects an institution's provider to Dex, PORTIKUS_USERS_FILE=<path> the users file imported once into Dex)
	cd infra/ansible && $(ANSIBLE_ENV) ansible-playbook site.yml

# ── LTI launch (ADR 0025) ───────────────────────────────────────────────────────
# The registered LMS platforms. Kept on this machine; configure-vm copies it to
# the VM, and no file means LTI is off.
PORTIKUS_LTI_PLATFORMS_FILE ?= $(HOME)/.config/portikus/lti-platforms.json
# The mock LMS runs on this host, never on the VM. Its URL must be reachable by
# the user's browser (login redirect) and by the API on the VM (keyset fetch), so
# it defaults to the host's LAN address, the same one the public site uses.
MOCK_LMS_PORT ?= 8765
MOCK_LMS_HOST ?= $(HOST_IP)
MOCK_LMS_SCHEME ?= http
MOCK_LMS_URL = $(MOCK_LMS_SCHEME)://$(MOCK_LMS_HOST):$(MOCK_LMS_PORT)
# The host's first address on the VM network, 10.100.0.1 for the retired pilot VM.
MOCK_LMS_BRIDGE_IP ?= $(or $(shell python3 -c 'import ipaddress, sys; print(next(ipaddress.ip_network(sys.argv[1]).hosts()))' '$(MANAGEMENT_CIDR)' 2>/dev/null),10.100.0.1)
MOCK_LMS_BIND ?= 127.0.0.1 $(MOCK_LMS_BRIDGE_IP) $(MOCK_LMS_HOST)
PORTIKUS_PUBLIC_URL = https://$(PORTIKUS_PUBLIC_HOST)$(if $(filter 443,$(PORTIKUS_PUBLIC_PORT)),,:$(PORTIKUS_PUBLIC_PORT))
LTI_MOCK_CLI = python3 infra/host/lti-mock-registration.py --file "$(abspath $(PORTIKUS_LTI_PLATFORMS_FILE))"

mock-lms: ## Run the mock LMS on this host in the foreground at the LAN address (MOCK_LMS_HOST, MOCK_LMS_BIND, MOCK_LMS_PORT); it is trusted only while lti-mock-register is in effect
	@test "$(TOFU_ENV)" != rehearsal-libvirt || { echo "mock-lms: the rehearsal's https mock LMS needs a certificate; make smoke-test TOFU_ENV=rehearsal-libvirt starts it"; exit 1; }
	pnpm --dir packages/mock-lms start -- --tool-url $(PORTIKUS_PUBLIC_URL) --port $(MOCK_LMS_PORT) \
		$(foreach bind,$(MOCK_LMS_BIND),--bind $(bind)) --issuer $(MOCK_LMS_URL)

# $(call LTI_MOCK_APPLY,ACTION ARGS) -- an apt-installed VM runs its own
# setup, so the registration goes into the platforms file its portikus.yaml
# names (docs/OPERATIONS.md, "LTI"); this checkout's play would rewrite that
# VM's site with this Makefile's names and its next setup would drop the mock.
# An SSH failure (255) must not read as "no portikus.yaml" and send the play.
LTI_MOCK_APPLY = @set -e; \
	rc=0; ssh -n -o BatchMode=yes -o ConnectTimeout=5 $(SSH_USER)@$(VM_IP) test -e /etc/portikus/portikus.yaml || rc=$$?; \
	case $$rc in \
	0) \
		file=$$(ssh -n -o BatchMode=yes $(SSH_USER)@$(VM_IP) "sudo sed -n 's/^portikus_lti_platforms_file: *//p' /etc/portikus/portikus.yaml"); \
		test -n "$$file" || { echo "$@: $(VM_IP) is installed with apt, and its /etc/portikus/portikus.yaml names no portikus_lti_platforms_file; add portikus_lti_platforms_file: /etc/portikus/lti-platforms.source.json there (docs/OPERATIONS.md)"; exit 1; }; \
		echo "$@: $(VM_IP) is installed with apt; changing $$file there and running its setup"; \
		ssh -o BatchMode=yes $(SSH_USER)@$(VM_IP) sudo python3 - --file "$$file" --settings /etc/portikus/portikus.yaml $(1) <infra/host/lti-mock-registration.py; \
		ssh -n -o BatchMode=yes $(SSH_USER)@$(VM_IP) 'log=$$(mktemp); sudo portikus setup >"$$log" 2>&1 || { tail -30 "$$log"; exit 1; }; rm -f "$$log"' \
			|| { echo "$@: setup failed on $(VM_IP)"; exit 1; }; \
		echo "$@: setup applied it" ;; \
	1) \
		$(LTI_MOCK_CLI) $(1); \
		cd infra/ansible && $(ANSIBLE_ENV) ansible-playbook site.yml --tags lti ;; \
	*) echo "$@: cannot reach $(SSH_USER)@$(VM_IP) over SSH (exit $$rc) to tell whether it is installed with apt; nothing was changed"; exit 1 ;; \
	esac

lti-mock-register: wait-vm ## Trust the mock LMS on the VM: add its registration to the platforms file and apply only the LTI tasks (on an apt-installed VM, its own platforms file and setup)
	$(call LTI_MOCK_APPLY,register --url $(MOCK_LMS_URL))

lti-mock-unregister: wait-vm ## Stop trusting the mock LMS: remove its registration and apply only the LTI tasks (on an apt-installed VM, its own platforms file and setup)
	$(call LTI_MOCK_APPLY,unregister)

smoke-test: ## Run infrastructure smoke tests against the VM (PORTIKUS_PUBLIC_HOST=<name> and PORTIKUS_PUBLIC_PORT=<port> if the site was configured with them; PORTIKUS_SMOKE_SIGNIN_FILE=<file> for a full Dex sign-in)
	$(REQUIRE_VM_IP)
	PORTIKUS_PUBLIC_HOST=$(PORTIKUS_PUBLIC_HOST) PORTIKUS_PUBLIC_PORT=$(PORTIKUS_PUBLIC_PORT) \
		PORTIKUS_SSH_USER=$(SSH_USER) PORTIKUS_SMOKE_SIGNIN_FILE=$(PORTIKUS_SMOKE_SIGNIN_FILE) \
		PORTIKUS_REHEARSAL_VM_IP=$(REHEARSAL_VM_IP) bash infra/tests/smoke-test.sh $(VM_IP)

# Safe on a live server: it creates and removes only its own users and two
# workspaces, and fails if anything else changed (infra/README.md, "Security test").
# SECURITY_TARGET=host runs the suite on an apt-installed host against itself
# (docs/SPEC.md section 24.1); the site name comes from /etc/portikus/api.env.
security-test: ## Run the security suite against the VM, or SECURITY_TARGET=host on the platform host itself (SWEEP=1 removes leftovers of an earlier run; PORTIKUS_SECURITY_HEAVY=1 adds heavy limit tests on an otherwise empty VM)
ifeq ($(SECURITY_TARGET),host)
	PORTIKUS_SECURITY_HEAVY=$(PORTIKUS_SECURITY_HEAVY) bash infra/tests/security-test.sh local $(if $(SWEEP),--sweep,)
else
	$(REQUIRE_VM_IP)
	PORTIKUS_PUBLIC_HOST=$(PORTIKUS_PUBLIC_HOST) PORTIKUS_PUBLIC_PORT=$(PORTIKUS_PUBLIC_PORT) \
		PORTIKUS_SSH_USER=$(SSH_USER) PORTIKUS_SECURITY_HEAVY=$(PORTIKUS_SECURITY_HEAVY) \
		bash infra/tests/security-test.sh $(VM_IP) $(if $(SWEEP),--sweep,)
endif

# Run from a machine outside the server's network (docs/SPEC.md section 24.1).
external-port-check: ## From another machine, fail if anything but SSH, HTTP and HTTPS answers on HOST=<name or address> (ALLOWED_PORTS="22 80 443" by default; nmap run as root adds UDP)
	@test -n "$(HOST)" || { echo "external-port-check: pass HOST=<name or address>"; exit 2; }
	ALLOWED_PORTS="$(or $(ALLOWED_PORTS),22 80 443)" bash scripts/external-port-check.sh $(HOST)

destroy-pilot: ## Retired pilot VM (kept shut down; TOFU_ENV=dev-libvirt): destroy it (irreversible), and forget its SSH host key in ~/.ssh/known_hosts
	@test "$(TOFU_ENV)" = dev-libvirt || { echo "destroy-pilot: acts on the retired pilot only, so pass TOFU_ENV=dev-libvirt; use make rehearsal-destroy for the rehearsal VM"; exit 1; }
	@$(MAKE) --no-print-directory TOFU_ENV=dev-libvirt TOFU_DESTROY_CALLER=destroy-pilot tofu-destroy

# Sub-makes, not prerequisites, so make -j cannot destroy the VM while the
# apply is still running.
# The retired pilot VM was apt-installed, so the rest of a rebuild is manual.
rebuild-pilot: ## Retired pilot VM (kept shut down; TOFU_ENV=dev-libvirt): destroy and recreate it, then install it by hand from docs/INSTALL.md
	@$(MAKE) --no-print-directory destroy-pilot
	@$(MAKE) --no-print-directory infra-apply
	@$(MAKE) --no-print-directory publish-vm
	@echo "rebuild-pilot: the VM is empty; install Portikus on it with apt as docs/INSTALL.md describes"

publish-vm: ## Retired pilot VM only (TOFU_ENV=dev-libvirt): forward port 8443 from the host's LAN address to it (rerun after a rebuild)
	@test "$(TOFU_ENV)" = dev-libvirt || { echo "publish-vm: only the pilot is published; port 8443 belongs to it, not to $(TOFU_ENV)"; exit 1; }
	$(REQUIRE_VM_IP)
	bash infra/host/publish-vm.sh $(VM_IP)

unpublish-vm: ## Withdraw the host port forward to the VM
	bash infra/host/publish-vm.sh --remove

# ── Backup and restore (docs/adr/0024-backups-pulled-to-host.md) ──

PORTIKUS_BACKUP_DIR ?= /var/backups/portikus
PORTIKUS_BACKUP_IDENTITY ?= $(HOME)/.config/portikus/backup-age-key.txt
PORTIKUS_BACKUP_RECIPIENTS ?= $(HOME)/.config/portikus/backup-recipients.txt
# Signs each set (ADR 0044).  Derived from the key, so it can always be made
# again; it can sign sets but not read them.
PORTIKUS_BACKUP_MAC_KEY ?= $(HOME)/.config/portikus/backup-mac-key.txt

# Makes the age key pair and the set directory once.  Backing up needs only
# the public half; the private half belongs in a password manager, and a
# restore reads it from PORTIKUS_BACKUP_IDENTITY.
backup-setup:
	@command -v age-keygen >/dev/null || { echo "backup-setup: age is not installed (make bootstrap-host)"; exit 1; }
	@if [ ! -f "$(PORTIKUS_BACKUP_IDENTITY)" ] && [ ! -s "$(PORTIKUS_BACKUP_RECIPIENTS)" ]; then \
		install -d -m 0700 "$(dir $(PORTIKUS_BACKUP_IDENTITY))"; \
		(umask 077 && age-keygen -o "$(PORTIKUS_BACKUP_IDENTITY)" 2>/dev/null); \
		echo "backup-setup: made the backup key $(PORTIKUS_BACKUP_IDENTITY). Store it in your password manager, install it for restores from the admin page with make backup-install-key KEY=$(PORTIKUS_BACKUP_IDENTITY), then delete it from your home directory."; \
	fi
	@test -s "$(PORTIKUS_BACKUP_RECIPIENTS)" || age-keygen -y "$(PORTIKUS_BACKUP_IDENTITY)" >"$(PORTIKUS_BACKUP_RECIPIENTS)"
	@test -s "$(PORTIKUS_BACKUP_MAC_KEY)" || { \
		if [ -r "$(PORTIKUS_BACKUP_IDENTITY)" ]; then from="$(PORTIKUS_BACKUP_IDENTITY)"; run=""; \
		elif sudo -n test -s /etc/portikus-backup/age-key.txt 2>/dev/null; then from=/etc/portikus-backup/age-key.txt; run="sudo -n"; \
		else echo "backup-setup: no backup key to derive the signing key from; run make backup-install-key KEY=<path to the private key>"; exit 1; fi; \
		(umask 077 && $$run python3 infra/host/portikus-backup-mac derive "$$from" >"$(PORTIKUS_BACKUP_MAC_KEY).new") \
			&& mv "$(PORTIKUS_BACKUP_MAC_KEY).new" "$(PORTIKUS_BACKUP_MAC_KEY)" \
			&& echo "backup-setup: derived the signing key $(PORTIKUS_BACKUP_MAC_KEY) from $$from" \
			|| { rm -f "$(PORTIKUS_BACKUP_MAC_KEY).new"; exit 1; }; \
	}
	@test -w "$(PORTIKUS_BACKUP_DIR)" || sudo install -d -m 0700 -o "$$(id -un)" -g "$$(id -gn)" "$(PORTIKUS_BACKUP_DIR)"

# Only reads from the VM, so it is safe on a live server.
backup: backup-setup ## Pull an encrypted backup of the VM to the host (CHECK_STATE=1 also proves workspaces and settings did not change)
	$(REQUIRE_VM_IP)
	@test -n "$(TOFU_VM_NAME)" || { echo "backup: no VM name in $(TOFU_STATE); run make infra-apply first"; exit 1; }
	@echo "backup: reading from VM '$(TOFU_VM_NAME)' at $(VM_IP)"
	PORTIKUS_BACKUP_DIR=$(PORTIKUS_BACKUP_DIR) PORTIKUS_BACKUP_RECIPIENTS=$(PORTIKUS_BACKUP_RECIPIENTS) \
		PORTIKUS_BACKUP_MAC_KEY=$(PORTIKUS_BACKUP_MAC_KEY) bash infra/$(if $(CHECK_STATE),tests/backup-check-state.sh,host/backup.sh) --vm-name "$(TOFU_VM_NAME)" $(VM_IP)

# Fills in the @...@ values of the host backup units under infra/host/systemd.
BACKUP_UNIT_SED = sed -e "s|@USER@|$$(id -un)|" -e "s|@BACKUP_DIR@|$(PORTIKUS_BACKUP_DIR)|" \
	-e "s|@RECIPIENTS@|$(abspath $(PORTIKUS_BACKUP_RECIPIENTS))|" -e "s|@MAC_KEY@|$(abspath $(PORTIKUS_BACKUP_MAC_KEY))|" \
	-e "s|@VM_IP@|$(VM_IP)|" -e "s|@VM_NAME@|$(TOFU_VM_NAME)|"

# Host backup timers are for a VM set up with configure-vm. An apt-installed
# server enables its own timer and would be backed up twice.
REFUSE_SELF_BACKUP = @rc=0; ssh -n -o BatchMode=yes -o ConnectTimeout=5 $(SSH_USER)@$(VM_IP) systemctl is-enabled --quiet portikus-backup.timer 2>/dev/null || rc=$$?; \
	case $$rc in \
	0) echo "$@: VM '$(TOFU_VM_NAME)' backs itself up: portikus-backup.timer is enabled on it, as on every apt-installed server. Host backup timers are only for a VM set up with make configure-vm (docs/OPERATIONS.md, \"Backups\"). Nothing was installed."; exit 1 ;; \
	255) echo "$@: cannot reach $(SSH_USER)@$(VM_IP) over SSH to check whether it backs itself up; nothing was installed"; exit 1 ;; \
	esac

# The nightly unit the channel reports on, when one is installed for this VM.
BACKUP_NIGHTLY ?= $(if $(shell grep -qsF -- '--vm-name $(TOFU_VM_NAME) ' /etc/systemd/system/portikus-backup.service && echo y),portikus-backup,)

# One nightly timer per host, so installing it for another VM repoints it.
# The channel target refuses a VM that backs itself up and installs the
# scripts the nightly unit runs.
backup-install-timer: backup-setup ## Install the nightly 02:30 host backup timer for a VM in TOFU_ENV set up with configure-vm; refuses an apt-installed server such as the lab VM, which backs itself up
	$(REQUIRE_VM_IP)
	@test -n "$(TOFU_VM_NAME)" || { echo "backup-install-timer: no VM name in $(TOFU_STATE); run make infra-apply first"; exit 1; }
	$(MAKE) --no-print-directory backup-install-channel BACKUP_NIGHTLY=portikus-backup
	$(BACKUP_UNIT_SED) \
		infra/host/systemd/portikus-backup.service | sudo tee /etc/systemd/system/portikus-backup.service >/dev/null
	sudo install -m 0644 infra/host/systemd/portikus-backup.timer /etc/systemd/system/portikus-backup.timer
	sudo systemctl daemon-reload
	sudo systemctl enable --now portikus-backup.timer
	systemctl list-timers portikus-backup.timer --no-pager

# The admin page's requests (docs/adr/0039-backup-channel-and-host-held-key.md).
# One channel per host, for workstation-deployed VMs only; an apt-installed
# server runs its own channel. Installing it for the rehearsal VM repoints it there.
backup-install-channel: backup-setup ## Install the host timer that runs backup requests from the admin page, for a VM in TOFU_ENV set up with configure-vm; refuses an apt-installed server such as the lab VM
	$(REQUIRE_VM_IP)
	@test -n "$(TOFU_VM_NAME)" || { echo "backup-install-channel: no VM name in $(TOFU_STATE); run make infra-apply first"; exit 1; }
	$(REFUSE_SELF_BACKUP)
	sudo install -m 0755 infra/host/backup.sh /usr/local/sbin/portikus-backup
	sudo install -m 0644 infra/host/portikus-backup-export /usr/local/sbin/portikus-backup-export
	sudo install -m 0644 infra/host/portikus-backup-mac /usr/local/sbin/portikus-backup-mac
	sudo install -m 0644 infra/host/portikus-backup-lib.sh /usr/local/sbin/portikus-backup-lib.sh
	sudo install -m 0755 infra/host/backup-channel.sh /usr/local/sbin/portikus-backup-channel
	sudo install -m 0755 infra/host/restore-copy.sh /usr/local/sbin/portikus-restore-copy
	$(BACKUP_UNIT_SED) \
		-e "s|@NIGHTLY@|$(BACKUP_NIGHTLY)|" \
		infra/host/systemd/portikus-backup-channel.service | sudo tee /etc/systemd/system/portikus-backup-channel.service >/dev/null
	sudo install -m 0644 infra/host/systemd/portikus-backup-channel.timer /etc/systemd/system/portikus-backup-channel.timer
	sudo systemctl daemon-reload
	sudo systemctl enable --now portikus-backup-channel.timer
	systemctl list-timers portikus-backup-channel.timer --no-pager

# Root-only on the host, so restores from the admin page can read the sets;
# whoever takes the host can then read every backup (ADR 0039).
backup-install-key: ## Install the private backup key root-only at /etc/portikus-backup/age-key.txt (KEY=<path>)
	@test -n "$(KEY)" && test -s "$(KEY)" || { echo "backup-install-key: KEY=<path to the private age key> is required"; exit 1; }
	@test -s "$(PORTIKUS_BACKUP_RECIPIENTS)" || { echo "backup-install-key: no recipients file at $(PORTIKUS_BACKUP_RECIPIENTS) to check the key against"; exit 1; }
	@pub=$$(age-keygen -y "$(KEY)") && grep -qxF "$$pub" "$(PORTIKUS_BACKUP_RECIPIENTS)" \
		|| { echo "backup-install-key: $(KEY) is not the key backups are encrypted to ($(PORTIKUS_BACKUP_RECIPIENTS)); nothing installed"; exit 1; }
	sudo install -d -m 0700 -o root -g root /etc/portikus-backup
	sudo install -m 0600 -o root -g root "$(KEY)" /etc/portikus-backup/age-key.txt
	(umask 077 && python3 infra/host/portikus-backup-mac derive "$(KEY)" >"$(PORTIKUS_BACKUP_MAC_KEY).new") && mv "$(PORTIKUS_BACKUP_MAC_KEY).new" "$(PORTIKUS_BACKUP_MAC_KEY)"
	@echo "backup-install-key: installed /etc/portikus-backup/age-key.txt (root, 0600). Keep your password-manager copy and delete $(KEY) if it is in your home directory."

# Replaces the target's database, so it runs only in the rehearsal environment,
# and restore.sh refuses any VM whose hostname is not the one in the state.
restore: ## Restore a backup set onto the rehearsal VM (TOFU_ENV=rehearsal-libvirt BACKUP=/var/backups/portikus/<vm name>/<timestamp>; START_CHECK=1 starts one workspace and checks it; REMOVE=1 deletes the restored data afterwards)
	$(TOFU_BANNER)
	@test "$(TOFU_ENV)" = rehearsal-libvirt || { echo "restore: runs only on the rehearsal VM (TOFU_ENV=rehearsal-libvirt), never on a live server"; exit 1; }
	@test -n "$(BACKUP)" || { echo "restore: BACKUP=<set dir> is required, e.g. $(PORTIKUS_BACKUP_DIR)/<vm name>/<timestamp>"; exit 1; }
	$(call REQUIRE_VM_IP,rehearsal-up)
	PORTIKUS_BACKUP_IDENTITY=$(PORTIKUS_BACKUP_IDENTITY) \
		bash infra/host/restore.sh $(if $(START_CHECK),--start-check,) $(if $(REMOVE),--remove,) --target-name "$(TOFU_VM_NAME)" $(VM_IP) $(BACKUP)

# ── Application deployment targets ────────────────────────────────

build-deb: ## Build the control-plane Debian package into dist/deb
	pnpm build:deb

install-screens: ## Capture the install screens in docs/INSTALL.md as PNGs under docs/images/install (needs Docker, Pillow, optipng)
	packaging/tests/capture-install-screens.sh

screenshots: ## Take the documentation images in docs/images from the end-to-end stack with demo data (needs Docker unless TEST_DATABASE_URL is set, and ImageMagick; never run in CI)
	e2e/doc-images/run.sh

# The student walk-through video (e2e/demo/STORYBOARD.md), recorded against
# the rehearsal VM. demo-setup rolls the VM back to "ready" and prepares a
# take; demo-check then runs every scene without recording and saves a
# screenshot of each in .cache/demo/shots; demo records a fresh take and
# builds .cache/demo/portikus-walkthrough.mp4 with draft narration, or the
# final voice with DEMO_NARRATION=final, which takes its clips from the
# committed ones in e2e/demo/narration/final and sends nothing to ElevenLabs
# without NARRATE_ARGS=--yes on demo-narration-final; DEMO_KEYS=0 leaves out
# the typing sound. Both hold the rehearsal VM (make
# rehearsal-release ends the hold). Each take uses a few real Claude Code
# turns on the demo token; the narration targets never touch the VM.
DEMO_NARRATION ?= draft
demo-setup: ## Roll the rehearsal VM back and prepare one take of the walk-through video (needs the demo GitHub and Claude tokens)
	$(MAKE) --no-print-directory rehearsal-hold WHY="walk-through video take"
	e2e/demo/setup-take.sh

demo-check: demo-setup ## Run the walk-through video's scenes on the rehearsal VM without recording; screenshots in .cache/demo/shots
	DEMO_RECORD=0 pnpm exec playwright test -c e2e/demo

demo: ## Record the walk-through video on the rehearsal VM and build .cache/demo/portikus-walkthrough.mp4 (DEMO_NARRATION=draft or final; needs ffmpeg)
ifeq ($(DEMO_NARRATION),final)
	NARRATION=final python3 e2e/demo/narration/narrate.py final
else
	@test -f .cache/demo/narration/draft/manifest.json || { echo "$@: no draft narration yet; run make demo-narration"; exit 1; }
endif
	$(MAKE) --no-print-directory demo-setup
	DEMO_RECORD=1 DEMO_NARRATION=$(DEMO_NARRATION) pnpm exec playwright test -c e2e/demo
	e2e/demo/build.sh .cache/demo/narration/$(DEMO_NARRATION)/manifest.json

demo-narration: ## Voice the walk-through script with the free local draft voice (e2e/demo/narration/README.md)
	python3 e2e/demo/narration/narrate.py draft

demo-narration-final: ## Voice it with ElevenLabs: shows the cost and sends nothing until NARRATE_ARGS=--yes (spends credit)
	NARRATION=final python3 e2e/demo/narration/narrate.py final $(NARRATE_ARGS)

# The paid check costs money at two providers, so it runs only with the
# owner's go-ahead; DRY_RUN=1 is free (docs/OPERATIONS.md, "The model check").
PROVIDER ?= both
MODEL_CHECK_ARGS = --provider $(PROVIDER) $(if $(TASK),--task $(TASK),)
model-check: ## Run the assistant's scripted tasks with real models on a live site named by MODEL_CHECK_URL (PROVIDER=openai|anthropic|both, TASK=<id>; key files in MODEL_CHECK_OPENAI_KEY_FILE and MODEL_CHECK_ANTHROPIC_KEY_FILE; DRY_RUN=1 runs it free against the fake model and needs TEST_DATABASE_URL like pnpm test:e2e)
ifdef DRY_RUN
	pnpm build
	MODEL_CHECK_ARGS="$(MODEL_CHECK_ARGS)" node e2e/with-run-database.mjs --config scripts/model-check/dry-run/playwright.config.ts
else
	pnpm exec tsx scripts/model-check/run.ts $(MODEL_CHECK_ARGS)
endif

# Installing the package restarts the services and runs the migrations from the
# API unit's ExecStartPre (ADR 0007).
deploy-app: ## Build the Debian package and install it on the VM
	$(REQUIRE_VM_IP)
	@set -e; \
	pnpm build:deb; \
	version="$$(cat dist/deb/VERSION)"; \
	deb="portikus_$${version}_amd64.deb"; \
	echo "Installing $$deb on $(VM_IP)"; \
	scp "dist/deb/$$deb" $(SSH_USER)@$(VM_IP):"~/"; \
	ssh -n $(SSH_USER)@$(VM_IP) "status=0; sudo apt-get install -y --reinstall --allow-downgrades ./$$deb || status=\$$?; rm -f ./$$deb; exit \$$status"

# ── Workspace image and lifecycle targets ─────────────────────────

# The image job builds the recipe the installed package ships, so a recipe
# that differs from the checkout's is refused rather than built stale.
build-workspace-image: ## Build the workspace image on the VM with the image job and make it the default (after make deploy-app)
	$(REQUIRE_VM_IP)
	@here="$$(cd infra/workspace-image && sha256sum portikus.yaml VERSION)"; \
	there="$$(ssh -n $(SSH_USER)@$(VM_IP) 'cd /usr/share/portikus/workspace-image && sha256sum portikus.yaml VERSION')"; \
	test "$$here" = "$$there" || { echo "build-workspace-image: the package on $(VM_IP) ships a different image recipe from this checkout; run make deploy-app first"; exit 1; }
	ssh -n $(SSH_USER)@$(VM_IP) sudo install -d -o $(SSH_USER) -g $(SSH_USER) -m 0755 /var/lib/portikus/incus
	rsync -av --delete infra/incus/ $(SSH_USER)@$(VM_IP):/var/lib/portikus/incus/
	ssh -n $(SSH_USER)@$(VM_IP) sudo /usr/lib/portikus/image-job local-build

workspace-create: ## Create a test workspace (NAME=<name>)
	@test -n "$(NAME)" || { echo "workspace-create: NAME is required, e.g. make workspace-create NAME=alice"; exit 1; }
	$(REQUIRE_VM_IP)
	ssh -n $(SSH_USER)@$(VM_IP) bash /var/lib/portikus/incus/workspace.sh create $(NAME)

workspace-destroy: ## Destroy a test workspace (NAME=<name>)
	@test -n "$(NAME)" || { echo "workspace-destroy: NAME is required, e.g. make workspace-destroy NAME=alice"; exit 1; }
	$(REQUIRE_VM_IP)
	ssh -n $(SSH_USER)@$(VM_IP) bash /var/lib/portikus/incus/workspace.sh destroy $(NAME)

# Fragments that add targets of their own (load test, rebuild exercise).
-include mk/*.mk
