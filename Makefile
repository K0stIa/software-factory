# Every check runs inside the sf-factory, sf-agent, or sf-math container.
# The default target only lists targets, so a bare `make` runs nothing.
.PHONY: help
help:
	@echo "targets: check check-project prove-sensitivity image up down ... (see Makefile)"

COMPOSE := podman compose -f compose.yaml
RUN := $(COMPOSE) exec -T factory
RUN_AGENT := podman run --rm --network sf --userns keep-id --user 1000:1000 -v $(CURDIR):/work:Z -w /work localhost/sf-agent:local

.PHONY: prove-sensitivity
prove-sensitivity:
	node layers/6-proof/prove-test-sensitivity.mjs

.PHONY: check-project
.PHONY: prove-launch
prove-launch:
	node layers/2-agents/project/prove-launch.mjs

.PHONY: image image-agent image-math up down sync-auth check check-0 check-1 prove-1 check-2 prove-2 demo-2 check-3 prove-3 check-4 prove-4 check-5 prove-5 check-6 prove-6 break-6 check-7 prove-7 check-models

image:
	$(COMPOSE) build

image-agent: image
	sh layers/2-agents/build-agent-image.sh

image-math:
	podman build -f Containerfile.math -t localhost/sf-math:local .

up: image
	$(COMPOSE) up -d

down:
	$(COMPOSE) down

sync-auth:
	sh layers/2-agents/sync-auth.sh

check-0:
	$(RUN) sh layers/0-base/check.sh

check-1:
	$(RUN_AGENT) sh layers/1-intent/check.sh

prove-1:
	$(RUN_AGENT) sh layers/1-intent/prove.sh

GO_BIN := $(shell if [ -x "$HOME/.local/go/bin/go" ]; then echo "$HOME/.local/go/bin/go"; else echo go; fi)

build-noodle:
	mkdir -p bin noodle/ui/dist/client && ([ -f noodle/ui/dist/client/index.html ] || touch noodle/ui/dist/client/.keep) && (cd noodle && $(GO_BIN) build -o ../bin/noodle .)

check-2: build-noodle
	sh layers/2-agents/check.sh

prove-2:
	sh layers/2-agents/prove.sh

.PHONY: prove-2-fast
prove-2-fast:
	sh layers/2-agents/prove.sh --fast

demo-2:
	node layers/2-agents/noodle-run.mjs --mode demo --out evidence/layer2-demo

check-3:
	$(RUN) sh layers/3-signals/check.sh

prove-3:
	$(RUN) sh layers/3-signals/prove.sh

check-4:
	$(RUN) sh layers/4-codebase/check.sh

prove-4:
	$(RUN) sh layers/4-codebase/prove.sh

check-5:
	$(RUN) sh layers/5-cleanup/check.sh

prove-5:
	$(RUN) sh layers/5-cleanup/prove.sh

check-6:
	$(RUN) sh layers/6-proof/check.sh

prove-6:
	$(RUN) sh layers/6-proof/prove.sh

check-7:
	sh layers/7-math/check.sh

prove-7:
	sh layers/7-math/prove.sh

check-models:
	$(RUN_AGENT) sh layers/2-agents/check-models.sh

break-6:
	$(RUN_AGENT) node layers/6-proof/break-it.mjs

check-project:
	$(RUN) npm test
	$(RUN) node layers/2-agents/project/prove-brief.mjs
	$(RUN) node layers/2-agents/project/prove-launch.mjs
	$(RUN) node layers/6-proof/prove-pr-report.mjs
	# On the host: the factory image has no ps, and Stryker needs it, so in the container its vitest cases fall back and fail.
	node layers/6-proof/prove-test-sensitivity.mjs
	$(RUN) node layers/2-agents/prove-ledger-hardening.mjs

check: check-0 check-1 check-2 check-3 check-4 check-5 check-6 check-7 check-project
