package systemupdate

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"time"
)

// HostAddressPatience is how long after a boot the update's health steps wait
// for the box's IPv4 address before they judge: a router that answers DHCP
// late (or a new lease) is not a failed update.
const HostAddressPatience = 5 * time.Minute

// hostAddressLateWait is the least a health step waits for an address when it
// runs later than HostAddressPatience after the boot.
const hostAddressLateWait = time.Minute

// NoHostAddressError is the box having no IPv4 address for Minutes after its
// restart. Its text is what the status and the nightly job's history show
// (NoHostAddressMinutes reads it back).
type NoHostAddressError struct{ Minutes int }

func (e NoHostAddressError) Error() string {
	return fmt.Sprintf("the box had no network address for %d minutes after its restart", e.Minutes)
}

var noHostAddressText = regexp.MustCompile(`the box had no network address for (\d+) minutes after its restart`)

// NoHostAddressMinutes says whether a step's evidence is a NoHostAddressError,
// and for how many minutes.
func NoHostAddressMinutes(evidence string) (int, bool) {
	match := noHostAddressText.FindStringSubmatch(evidence)
	if match == nil {
		return 0, false
	}
	minutes, err := strconv.Atoi(match[1])
	return minutes, err == nil
}

// HostAddressWait waits for the box's IPv4 address.
type HostAddressWait struct {
	// Look returns the address now, or an error while there is none.
	Look func() (string, error)
	// BootedAt is when the box last booted.
	BootedAt time.Time
	Now      func() time.Time
	Poll     time.Duration
	Sleep    func(context.Context, time.Duration) error
}

// Wait returns the address as soon as there is one. It waits until
// HostAddressPatience after the boot, and at least hostAddressLateWait,
// bounded by ctx; then it fails with NoHostAddressError.
func (w HostAddressWait) Wait(ctx context.Context) (string, error) {
	now := w.Now
	if now == nil {
		now = time.Now
	}
	poll := w.Poll
	if poll <= 0 {
		poll = 2 * time.Second
	}
	sleep := w.Sleep
	if sleep == nil {
		sleep = func(ctx context.Context, d time.Duration) error {
			timer := time.NewTimer(d)
			defer timer.Stop()
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-timer.C:
				return nil
			}
		}
	}
	start := now()
	deadline := w.BootedAt.Add(HostAddressPatience)
	if late := start.Add(hostAddressLateWait); deadline.Before(late) {
		deadline = late
	}
	for {
		address, err := w.Look()
		if err == nil {
			return address, nil
		}
		if err := ctx.Err(); err != nil {
			// Stopped, not out of patience: never reported as "no address".
			return "", fmt.Errorf("waiting for the box's network address: %w", err)
		}
		if !now().Before(deadline) {
			return "", w.failure(now())
		}
		if err := sleep(ctx, poll); err != nil {
			if ctx.Err() != nil {
				return "", fmt.Errorf("waiting for the box's network address: %w", ctx.Err())
			}
			return "", w.failure(now())
		}
	}
}

func (w HostAddressWait) failure(at time.Time) error {
	since := w.BootedAt
	if since.IsZero() {
		since = at
	}
	minutes := int(at.Sub(since).Round(time.Minute) / time.Minute)
	if minutes < 1 {
		minutes = 1
	}
	return NoHostAddressError{Minutes: minutes}
}

// IsNoHostAddress says whether err is (or wraps) a NoHostAddressError.
func IsNoHostAddress(err error) bool {
	var noAddress NoHostAddressError
	return errors.As(err, &noAddress)
}
