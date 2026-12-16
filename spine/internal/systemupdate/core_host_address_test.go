package systemupdate

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestHostAddressWait(t *testing.T) {
	booted := time.Date(2026, 12, 13, 3, 0, 0, 0, time.UTC)
	run := func(start time.Duration, arrives time.Duration, ctx context.Context) (string, error, time.Duration) {
		clock := booted.Add(start)
		wait := HostAddressWait{Look: func() (string, error) {
			if arrives >= 0 && !clock.Before(booted.Add(arrives)) {
				return "192.0.2.20", nil
			}
			return "", errors.New("host address is not assigned")
		}, BootedAt: booted, Now: func() time.Time { return clock }, Sleep: func(ctx context.Context, d time.Duration) error {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			clock = clock.Add(d)
			return nil
		}}
		address, err := wait.Wait(ctx)
		return address, err, clock.Sub(booted)
	}
	// The address comes 90 s after the restart: the step waits for it.
	if address, err, at := run(20*time.Second, 90*time.Second, context.Background()); err != nil || address != "192.0.2.20" || at < 90*time.Second || at > 95*time.Second {
		t.Fatalf("late address: %q %v at %s", address, err, at)
	}
	// It never comes: the step judges 5 minutes after the boot, in words.
	_, err, at := run(20*time.Second, -1, context.Background())
	var noAddress NoHostAddressError
	if !errors.As(err, &noAddress) || noAddress.Minutes != 5 || at < HostAddressPatience || at > HostAddressPatience+5*time.Second {
		t.Fatalf("no address: %v at %s", err, at)
	}
	if minutes, ok := NoHostAddressMinutes("authenticated-health: " + err.Error() + " (assigned DNS host address unavailable)"); !ok || minutes != 5 {
		t.Fatal("the reason is not read back", minutes, ok)
	}
	// A step that runs long after the boot still waits a minute.
	_, err, at = run(20*time.Minute, -1, context.Background())
	if !errors.As(err, &noAddress) || noAddress.Minutes != 21 || at < 21*time.Minute {
		t.Fatalf("late step: %v at %s", err, at)
	}
	// An address that is there is used at once.
	if address, err, at := run(30*time.Minute, 0, context.Background()); err != nil || address == "" || at != 30*time.Minute {
		t.Fatalf("present address: %q %v at %s", address, err, at)
	}
	// A cancelled step stops waiting, and says it stopped: never "no address".
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err, at := run(10*time.Second, -1, cancelled); IsNoHostAddress(err) || !errors.Is(err, context.Canceled) || at != 10*time.Second {
		t.Fatalf("cancelled: %v at %s", err, at)
	}
	if _, ok := NoHostAddressMinutes("assigned DNS host address unavailable"); ok {
		t.Fatal("another failure read as no address")
	}
}
