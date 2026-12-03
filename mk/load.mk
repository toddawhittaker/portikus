# The load and concurrency test (SPEC.md 25.1 and 25.2; docs/CAPACITY.md).
.PHONY: load-test

N ?= 25

load-test: ## Load test N workspaces on the rehearsal VM (N=25; SWEEP=1 removes an earlier run's leftovers; LOAD_STEADY_SECONDS=900)
	@test "$(TOFU_ENV)" = rehearsal-libvirt || { echo "load-test: runs only on the rehearsal VM (TOFU_ENV=rehearsal-libvirt), never on a live server"; exit 1; }
	$(call REQUIRE_VM_IP,rehearsal-up)
	PORTIKUS_PUBLIC_HOST=$(PORTIKUS_PUBLIC_HOST) PORTIKUS_PUBLIC_PORT=$(PORTIKUS_PUBLIC_PORT) \
		PORTIKUS_REHEARSAL_VM_IP=$(REHEARSAL_VM_IP) \
		bash infra/tests/load-test.sh $(VM_IP) $(N) $(if $(SWEEP),--sweep,)
