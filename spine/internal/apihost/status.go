package apihost

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sync"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
)

// States of the agent server as Settings → Keys and access and `youeye doctor` show them.
const (
	StateRunning  = "running"
	StateStarting = "starting"
	StateRetrying = "retrying"
	StateAbsent   = "absent"
)

// Status is the agent server's state: what the last Ensure found, the error of a failed one (Spine tries again),
// and since when.
type Status struct {
	State string    `json:"state"`
	Error string    `json:"error,omitempty"`
	Since time.Time `json:"since"`
}

// StatusPath is where Spine keeps the status for `youeye doctor` (another process); it is gone after a reboot,
// when Spine writes it again at its start.
var StatusPath = "/run/youeye/youeye-api.json"

var (
	statusMu sync.Mutex
	current  Status
)

// CurrentStatus is the agent server's status: Spine's own when its loop runs in this process, else the one it saved.
func CurrentStatus() Status {
	statusMu.Lock()
	status := current
	statusMu.Unlock()
	if status.State != "" {
		return status
	}
	if raw, err := os.ReadFile(StatusPath); err == nil && json.Unmarshal(raw, &status) == nil && status.State != "" {
		return status
	}
	return Status{State: StateStarting}
}

func setStatus(state, message string, now time.Time) {
	statusMu.Lock()
	if current.State != state || current.Error != message {
		current = Status{State: state, Error: message, Since: now}
	}
	status := current
	statusMu.Unlock()
	if raw, err := json.Marshal(status); err == nil {
		_, _ = corepart.WriteFile(StatusPath, raw)
	}
}

// Record keeps what one Ensure gave. ErrBusy and a refused admission (a System update holds the platform) are no
// fault: the state stays as it was ("starting" before the first).
func Record(outcome Outcome, err error, busy bool, now time.Time) {
	switch {
	case busy || errors.Is(err, ErrBusy):
		statusMu.Lock()
		empty := current.State == ""
		statusMu.Unlock()
		if empty {
			setStatus(StateStarting, "", now)
		}
	case err != nil:
		setStatus(StateRetrying, err.Error(), now)
	case outcome == Absent:
		setStatus(StateAbsent, "", now)
	default:
		setStatus(StateRunning, "", now)
	}
}

// Loop is Spine's keeper of youeye-api: Ensure after first, then every interval (retry after a failure), each under
// admit, which refuses while a System update, a recovery or an independent copy holds the platform. Each Ensure has
// HoldLimit (plus RestoreLimit to give the old one back), so an update asked for meanwhile can begin. It ends with ctx.
func Loop(ctx context.Context, h Host, admit func() (func(), error), isBusy func(error) bool, first, interval, retry time.Duration) {
	wait := first
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
		wait = interval
		release, err := admit()
		if err != nil {
			if isBusy(err) {
				Record("", nil, true, time.Now())
			} else {
				Record("", fmt.Errorf("could not check the platform's state: %w", err), false, time.Now())
				wait = retry
			}
			continue
		}
		run, cancel := context.WithTimeout(ctx, HoldLimit)
		outcome, err := h.Ensure(run)
		cancel()
		release()
		Record(outcome, err, false, time.Now())
		if err != nil && !errors.Is(err, ErrBusy) {
			wait = retry
		}
	}
}
