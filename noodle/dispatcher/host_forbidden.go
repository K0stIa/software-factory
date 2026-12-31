package dispatcher

import (
	"context"
	"errors"
	"fmt"
	"os"
)

// ErrHostProcessForbidden is returned whenever an agent session attempts to run
// directly on the host instead of inside an isolated rootless Podman container.
var ErrHostProcessForbidden = errors.New("host process runtime is forbidden; use podman runtime")

// ErrBudgetExceeded is returned when the atomic budget ledger refuses a dispatch.
var ErrBudgetExceeded = errors.New("budget cap exceeded; dispatch refused")

// HostProcessForbiddenDispatcher fail-closes the legacy host "process" runtime.
type HostProcessForbiddenDispatcher struct{}

func NewHostProcessForbiddenDispatcher() *HostProcessForbiddenDispatcher {
	return &HostProcessForbiddenDispatcher{}
}

func (d *HostProcessForbiddenDispatcher) Dispatch(_ context.Context, req DispatchRequest) (Session, error) {
	return nil, fmt.Errorf("%w (requested runtime=%q, task=%q)", ErrHostProcessForbidden, req.Runtime, req.TaskKey)
}

func allowHostProcess() bool {
	return os.Getenv("SF_ALLOW_HOST_PROCESS") == "1"
}

var _ Dispatcher = (*HostProcessForbiddenDispatcher)(nil)
