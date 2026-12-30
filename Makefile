# Every check runs inside the sf-factory container.
COMPOSE := podman compose -f compose.yaml
RUN := $(COMPOSE) exec -T factory

.PHONY: image up down check check-0 check-4 prove-4 check-5 prove-5 check-6 prove-6

image:
	$(COMPOSE) build

up: image
	$(COMPOSE) up -d

down:
	$(COMPOSE) down

check-0:
	$(RUN) sh layers/0-base/check.sh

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

check: check-0 check-4 check-5 check-6
