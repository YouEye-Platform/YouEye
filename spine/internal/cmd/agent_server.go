package cmd

import (
	"context"
	"errors"
	"syscall"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/apihost"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
)

// keepAgentServer keeps youeye-api (the box's API for AI agents) running from youeye-id's image: a minute after
// Spine starts (the containers are up by then), then every minute, five minutes after a failure. Never inside a
// System update: the platform's ordinary admission refuses then, and youeye-api follows once the update committed.
func keepAgentServer() {
	barrier := systemupdate.CoreLifecycleBarrier{Root: systemupdate.CoreAppLifecycleRoot}
	busy := func(err error) bool {
		return errors.Is(err, systemupdate.ErrCoreLifecycleHeld) || errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN)
	}
	apihost.Loop(context.Background(), apihost.Native(), barrier.AdmitOrdinary, busy, time.Minute, time.Minute, 5*time.Minute)
}
