//go:build linux

package installer

import (
	"syscall"
	"time"
)

// liveLockMemory keeps every page of the installer in memory, now and later,
// so it never reads its own program from the USB stick again.
func liveLockMemory() error {
	return syscall.Mlockall(syscall.MCL_CURRENT | syscall.MCL_FUTURE)
}

// livePowerOffSystem flushes what is still buffered and powers the machine off
// with the system call itself: no systemd, no program started, no file read.
func livePowerOffSystem() error {
	synced := make(chan struct{})
	go func() {
		syscall.Sync()
		close(synced)
	}()
	select {
	case <-synced:
	case <-time.After(liveSyncTimeout):
	}
	return syscall.Reboot(syscall.LINUX_REBOOT_CMD_POWER_OFF)
}
