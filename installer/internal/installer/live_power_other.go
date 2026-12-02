//go:build !linux

package installer

import "errors"

func liveLockMemory() error { return errors.New("memory locking needs Linux") }

func livePowerOffSystem() error { return errors.New("direct power-off needs Linux") }
