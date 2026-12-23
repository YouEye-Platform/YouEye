package drive

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// testChild is what this test program does as a child (Drive's container has no other programs to use).
func testChild(what string) {
	switch what {
	case "sleep":
		time.Sleep(10 * time.Minute)
	case "files": // the files it was given
		entries, _ := os.ReadDir("/proc/self/fd")
		for _, e := range entries {
			if to, err := os.Readlink("/proc/self/fd/" + e.Name()); err == nil {
				fmt.Println(to)
			}
		}
	case "starts-a-child": // stands in for Drive: starts a long child as smbd is started, says its pid and waits
		pid, _, err := NewProcesses().Start("/proc/self/exe", []string{"drive", "sleep"}, os.Stderr, os.Stderr, os.Environ())
		if err != nil {
			os.Exit(1)
		}
		fmt.Println(pid)
		select {}
	default:
		os.Exit(1)
	}
	os.Exit(0)
}

func alive(pid int) bool {
	raw, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return false
	}
	_, state, _ := strings.Cut(string(raw), ") ")
	return !strings.HasPrefix(state, "Z") && !strings.HasPrefix(state, "X")
}

// The container ends when its last process does: a child that outlives a killed Drive (smbd did) keeps it running
// without Drive, and nothing starts it again.
func TestChildrenEndWithDrive(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	pid, done, err := testProcesses().Start("/proc/self/exe", []string{"drive", "starts-a-child"}, w, os.Stderr, os.Environ())
	w.Close()
	if err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 64)
	n, err := r.Read(buf)
	child, atoiErr := strconv.Atoi(strings.TrimSpace(string(buf[:n])))
	if err != nil || atoiErr != nil {
		_ = syscall.Kill(pid, syscall.SIGKILL)
		t.Fatalf("no child: %q %v", buf[:n], err)
	}
	t.Cleanup(func() { _ = syscall.Kill(child, syscall.SIGKILL) })
	if !alive(child) {
		t.Fatal("the child ended while Drive ran")
	}
	_ = syscall.Kill(pid, syscall.SIGKILL)
	<-done
	for end := time.Now().Add(5 * time.Second); alive(child); time.Sleep(20 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("the child outlives Drive")
		}
	}
}

// The decoder a thumbnail worker started ends with the worker: a stuck one had no other limit once Drive was killed.
func TestChildrenOfAWorkerEndWithIt(t *testing.T) {
	dir := t.TempDir()
	marker := filepath.Join(dir, "started")
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	t.Setenv("MARKER", marker)
	if err := os.WriteFile(filepath.Join(dir, "heif-thumbnailer"), []byte("#!/bin/sh\necho $$ > \"$MARKER.new\"\nmv \"$MARKER.new\" \"$MARKER\"\nexec sleep 20\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	header := atom("meta", number(0)+atom("iprp", atom("ipco", atom("ispe", number(0)+number(640)+number(480)))))
	if err := os.WriteFile(filepath.Join(dir, "source"), []byte(header), 0o600); err != nil {
		t.Fatal(err)
	}
	src, err := os.Open(filepath.Join(dir, "source"))
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	out, err := os.Create(filepath.Join(dir, "output"))
	if err != nil {
		t.Fatal(err)
	}
	defer out.Close()
	pid, done, err := testProcesses().start("/proc/self/exe", []string{"drive", "thumbnail", ".heic", "s"}, src, out, os.Stderr, os.Environ(), true)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = syscall.Kill(-pid, syscall.SIGKILL) })
	decoder := 0
	for end := time.Now().Add(10 * time.Second); decoder == 0; time.Sleep(20 * time.Millisecond) {
		raw, _ := os.ReadFile(marker)
		decoder, _ = strconv.Atoi(strings.TrimSpace(string(raw)))
		if time.Now().After(end) {
			t.Fatal("the decoder did not start")
		}
	}
	_ = syscall.Kill(pid, syscall.SIGKILL)
	<-done
	for end := time.Now().Add(5 * time.Second); alive(decoder); time.Sleep(20 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("the decoder outlives the worker")
		}
	}
}

// A child lives on whatever the threads of Drive do meanwhile (Linux ends it with the thread that started it).
func TestChildrenOutliveTheThreadThatStartedThem(t *testing.T) {
	pid, done, err := testProcesses().Start("/proc/self/exe", []string{"drive", "sleep"}, os.Stderr, os.Stderr, os.Environ())
	if err != nil {
		t.Fatal(err)
	}
	// Goroutines that never unlock their threads take them along when they end: more at once than there are threads.
	var all, together sync.WaitGroup
	for range 64 {
		all.Add(1)
		together.Add(1)
		go func() {
			defer all.Done()
			runtime.LockOSThread()
			together.Done()
			together.Wait()
		}()
	}
	all.Wait()
	select {
	case status := <-done:
		t.Fatalf("the child ended with the thread: %v", status)
	case <-time.After(500 * time.Millisecond):
	}
	_ = syscall.Kill(pid, syscall.SIGKILL)
	<-done
}

// openWithout opens a file as go-fuse opens /dev/fuse: without close-on-exec.
func openWithout(t *testing.T, name string) int {
	t.Helper()
	fd, err := syscall.Open(name, syscall.O_RDWR|syscall.O_CREAT, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = syscall.Close(fd) })
	return fd
}

func childHolds(t *testing.T, name string) bool {
	t.Helper()
	out, err := testProcesses().Output(context.Background(), 10*time.Second, "/proc/self/exe", "drive", "files")
	if err != nil {
		t.Fatal(err)
	}
	return slices.Contains(strings.Split(string(out), "\n"), name)
}

// A mount ends when the last holder of its device does: with a copy in smbd, a computer's request to a killed Drive
// waited for an answer for ever, in a process that can't be killed, and the container could not be stopped.
func TestTheMountsDeviceIsNotPassedOn(t *testing.T) {
	device, other := filepath.Join(t.TempDir(), "device"), filepath.Join(t.TempDir(), "other")
	openWithout(t, other)
	if err := notPassedOn(device, func() error { openWithout(t, device); return nil }); err != nil {
		t.Fatal(err)
	}
	if childHolds(t, device) {
		t.Fatal("a child holds the device")
	}
	if !childHolds(t, other) {
		t.Fatal("(the check itself: a child sees what is passed on)")
	}
}

// The same with a real mount, where there is /dev/fuse.
func TestFuseDeviceIsNotPassedOn(t *testing.T) {
	if _, err := os.Stat("/dev/fuse"); err != nil || os.Geteuid() != 0 {
		t.Skip("no /dev/fuse here (or not root)")
	}
	d, _, _, _, _ := appsDevices(t)
	m, err := d.mountApps(filepath.Join(t.TempDir(), "apps"))
	if err != nil {
		t.Skipf("FUSE can't be mounted here: %v", err)
	}
	t.Cleanup(m.stop)
	if childHolds(t, "/dev/fuse") {
		t.Fatal("a child holds /dev/fuse")
	}
}
