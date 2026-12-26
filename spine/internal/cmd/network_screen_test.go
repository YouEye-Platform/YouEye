package cmd

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
	"github.com/youeye-platform/YouEye/spine/internal/networkchange"
)

const screenTestPassword = "corr3ct-horse"

// screenBox is a box with a fake radio and network, the real change manager
// and the first setup's folder.
type screenBox struct {
	t        *testing.T
	screen   networkScreen
	mu       sync.Mutex
	retries  int
	retryErr error
	scanned  []wifi.Result
	scans    int
	// step stands in for the check of the new setting.
	step func() error

	in     *io.PipeWriter
	events chan screenEvent
	hello  screenHello
	done   chan error
	raw    bytes.Buffer
}

func newScreenBox(t *testing.T, installed bool) *screenBox {
	t.Helper()
	dir := t.TempDir()
	b := &screenBox{t: t, step: func() error { return nil }}
	root := filepath.Join(dir, "bootstrap")
	firstDeploy := filepath.Join(dir, "first-deploy")
	for _, path := range []string{root, firstDeploy} {
		if err := os.MkdirAll(path, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	profile := []byte(`{"schema":"youeye.network-profile.v1","id":"primary","kind":"ethernet","ipv4":{"mode":"dhcp"}}`)
	if err := os.WriteFile(filepath.Join(root, "network-profile.json"), profile, 0o600); err != nil {
		t.Fatal(err)
	}
	if installed {
		if err := os.WriteFile(filepath.Join(firstDeploy, "complete"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	units, stop := context.WithCancel(context.Background())
	var running sync.WaitGroup
	t.Cleanup(func() { stop(); running.Wait() })
	m := &networkchange.Manager{
		Root: root, NetworkFile: filepath.Join(dir, "20-youeye.network"), Poll: time.Millisecond,
		NewWiFi: func(c wifi.Credentials) (wifi.Profile, error) {
			return wifi.Profile{Schema: "youeye.wifi.v1", MAC: "02:00:00:00:00:19", Credentials: c}, c.Validate()
		},
		NetworkStep: func(context.Context) error {
			b.mu.Lock()
			step := b.step
			b.mu.Unlock()
			return step()
		},
		Migrate:     func(context.Context) error { return nil },
		Address:     func() string { return "192.0.2.77" },
		UnitRunning: func() bool { return true },
	}
	m.Launch = func(id string) error {
		running.Add(1)
		go func() { defer running.Done(); _ = m.Run(units, id) }()
		return nil
	}
	b.screen = networkScreen{
		consoleChanges: consoleChanges{manager: m, firstDeploy: firstDeploy, lockWait: 5 * time.Second, poll: time.Millisecond,
			retry: func(context.Context) error { b.mu.Lock(); defer b.mu.Unlock(); b.retries++; return b.retryErr }},
		radio: func() bool { return true },
		scan: func(context.Context) wifi.Result {
			b.mu.Lock()
			defer b.mu.Unlock()
			b.scans++
			if len(b.scanned) == 0 {
				return wifi.Result{State: "no-networks"}
			}
			next := b.scanned[0]
			b.scanned = b.scanned[1:]
			return next
		},
		limit: 10 * time.Second,
	}
	return b
}

// open starts the command and reads its first line.
func (b *screenBox) open() *screenBox {
	b.t.Helper()
	in, write := io.Pipe()
	read, out := io.Pipe()
	b.in, b.events, b.done = write, make(chan screenEvent, 64), make(chan error, 1)
	go func() { b.done <- b.screen.run(context.Background(), in, out); out.Close() }()
	lines := bufio.NewScanner(io.TeeReader(read, &b.raw))
	if !lines.Scan() {
		b.t.Fatal("no first line")
	}
	b.hello = screenHello{}
	if err := json.Unmarshal(lines.Bytes(), &b.hello); err != nil || b.hello.Schema != networkScreenSchema {
		b.t.Fatalf("first line %q: %v", lines.Text(), err)
	}
	go func() {
		defer close(b.events)
		for lines.Scan() {
			var event screenEvent
			if json.Unmarshal(lines.Bytes(), &event) != nil {
				event = screenEvent{Event: "not JSON: " + lines.Text()}
			}
			b.events <- event
		}
	}()
	b.t.Cleanup(func() { write.Close() })
	return b
}

func (b *screenBox) send(line string) {
	b.t.Helper()
	if _, err := io.WriteString(b.in, line+"\n"); err != nil {
		b.t.Fatal(err)
	}
}

func (b *screenBox) join(password string) {
	b.send(`{"do":"wifi","name":"Example Home","security":"WPA2","password":"` + password + `"}`)
}

// next is the next event that is not a passing phase of the change.
func (b *screenBox) next() screenEvent {
	b.t.Helper()
	for {
		select {
		case event, ok := <-b.events:
			if !ok {
				b.t.Fatal("the command ended")
			}
			switch event.Phase {
			case networkchange.PhaseApplying, networkchange.PhaseChecking, networkchange.PhaseMoving, networkchange.PhaseUndoing:
				continue
			}
			return event
		case <-time.After(5 * time.Second):
			b.t.Fatal("no event")
		}
	}
}

func (b *screenBox) want(event, phaseOrCode string) screenEvent {
	b.t.Helper()
	got := b.next()
	if got.Event != event || (got.Phase != phaseOrCode && got.Code != phaseOrCode) {
		b.t.Fatalf("got %+v, want %s %s", got, event, phaseOrCode)
	}
	return got
}

// close closes the input and waits for the command's end.
func (b *screenBox) close() {
	b.t.Helper()
	b.in.Close()
	select {
	case err := <-b.done:
		if err != nil {
			b.t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		b.t.Fatal("the command did not end with its input")
	}
	for range b.events { // until the last line was read
	}
}

func (b *screenBox) phase() string {
	record, err := networkchange.ReadRecord(b.screen.manager.Root)
	if errors.Is(err, os.ErrNotExist) {
		return ""
	}
	if err != nil {
		b.t.Fatal(err)
	}
	return record.Phase
}

func (b *screenBox) waitPhase(want string) {
	b.t.Helper()
	for end := time.Now().Add(5 * time.Second); b.phase() != want; time.Sleep(time.Millisecond) {
		if time.Now().After(end) {
			b.t.Fatalf("phase %q, want %q", b.phase(), want)
		}
	}
}

func (b *screenBox) onWiFi() bool {
	_, err := os.Stat(filepath.Join(b.screen.manager.Root, wifi.ProfileName))
	return err == nil
}

// lockFree says another program can take the first setup's lock.
func (b *screenBox) lockFree() bool {
	b.t.Helper()
	file, err := os.OpenFile(filepath.Join(b.screen.firstDeploy, "lock"), os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		b.t.Fatal(err)
	}
	defer file.Close()
	return syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) == nil
}

func (b *screenBox) noPassword() {
	b.t.Helper()
	if strings.Contains(b.raw.String(), screenTestPassword) {
		b.t.Fatalf("the output holds the password: %s", b.raw.String())
	}
}

func network(name string) wifi.Network {
	return wifi.Network{SSID: name, Security: "WPA2", Signal: -50}
}

// The list follows the one rule: a row stays where it is, a new one comes
// below, and a scan that found nothing changes nothing.
func TestNetworkScreenLists(t *testing.T) {
	b := newScreenBox(t, true)
	b.scanned = []wifi.Result{
		{State: "ready", Networks: []wifi.Network{network("One"), network("Two")}},
		{State: "ready", Networks: []wifi.Network{network("Three"), network("Two"), network("One")}},
		{State: "scan-failed"},
	}
	b.open()
	if !b.hello.Radio || b.hello.Changing {
		t.Fatalf("%+v", b.hello)
	}
	for _, want := range []struct{ state, names string }{{"ready", "One Two"}, {"ready", "One Two Three"}, {"scan-failed", "One Two Three"}} {
		b.send(`{"do":"scan"}`)
		got := b.next()
		var names []string
		for _, n := range got.Networks {
			names = append(names, n.SSID)
		}
		if got.Event != "networks" || got.State != want.state || strings.Join(names, " ") != want.names {
			t.Fatalf("%+v, want %+v", got, want)
		}
		if (got.Message == "") != (want.state == "ready") {
			t.Fatalf("message %q for %s", got.Message, got.State)
		}
	}
	b.close()
}

func TestNetworkScreenJoinsAndKeeps(t *testing.T) {
	for _, installed := range []bool{true, false} {
		b := newScreenBox(t, installed).open()
		b.join(screenTestPassword)
		waiting := b.want("change", networkchange.PhaseWaitingKeep)
		if waiting.Address != "192.0.2.77" || !waiting.WiFi || !waiting.OldSlotNeedsCable {
			t.Fatalf("%+v", waiting)
		}
		if keepBy, err := time.Parse(time.RFC3339, waiting.KeepBy); err != nil || time.Until(keepBy) > networkchange.KeepWindow || time.Until(keepBy) < networkchange.KeepWindow-time.Minute {
			t.Fatalf("keep by %q: %v", waiting.KeepBy, err)
		}
		if b.retries != 0 || !installed && b.lockFree() {
			t.Fatal("the first setup went on before Keep")
		}
		b.send(`{"do":"keep"}`)
		if kept := b.want("change", networkchange.PhaseKept); kept.Message != "" {
			t.Fatalf("%+v", kept)
		}
		if want := map[bool]int{true: 0, false: 1}[installed]; b.retries != want {
			t.Fatalf("installed %v: the setup was started %d times", installed, b.retries)
		}
		if !b.lockFree() || !b.onWiFi() {
			t.Fatal("the lock is held or the Wi-Fi was not kept")
		}
		b.close()
		b.noPassword()
	}
}

func TestNetworkScreenKeptButSetupDidNotGoOn(t *testing.T) {
	b := newScreenBox(t, false)
	b.retryErr = errors.New("no answer")
	b.open()
	b.send(`{"do":"cable"}`)
	b.want("change", networkchange.PhaseWaitingKeep)
	b.send(`{"do":"keep"}`)
	if kept := b.next(); kept.Phase != networkchange.PhaseKept || kept.Code != "setup_not_started" || kept.Message == "" {
		t.Fatalf("%+v", kept)
	}
	b.close()
}

func TestNetworkScreenUndoes(t *testing.T) {
	b := newScreenBox(t, false).open()
	b.join(screenTestPassword)
	b.want("change", networkchange.PhaseWaitingKeep)
	b.send(`{"do":"undo"}`)
	b.want("change", networkchange.PhaseUndone)
	if b.onWiFi() || b.retries != 0 || !b.lockFree() {
		t.Fatal("the change was not undone")
	}
	// The page goes on: another choice works.
	b.send(`{"do":"cable"}`)
	b.want("change", networkchange.PhaseWaitingKeep)
	b.send(`{"do":"undo"}`)
	b.want("change", networkchange.PhaseUndone)
	b.close()
	b.noPassword()
}

// A wrong password, one that no Wi-Fi can have, and a line that is no request:
// each is said without repeating what was typed, and the page goes on.
func TestNetworkScreenRefusals(t *testing.T) {
	b := newScreenBox(t, true)
	b.step = func() error {
		if !b.onWiFi() {
			return nil // the previous setting works
		}
		return errors.Join(errors.New("exit status 1"), os.WriteFile(filepath.Join(b.screen.manager.Root, "wifi-status.json"), []byte(`{"error_code":"wifi_failed"}`), 0o600))
	}
	b.open()
	b.join(screenTestPassword)
	if failed := b.want("change", networkchange.PhaseFailed); failed.Code != "wifi_failed" || !strings.Contains(failed.Message, "password") {
		t.Fatalf("%+v", failed)
	}
	b.join("short")
	if refused := b.want("error", "wifi"); refused.Message != "Enter a Wi-Fi password of 8 to 63 bytes." {
		t.Fatalf("%+v", refused)
	}
	b.send(`{"do":"wifi","password":"` + screenTestPassword)
	b.want("error", "bad_request")
	b.send(screenTestPassword)
	b.want("error", "bad_request")
	b.send(`{"do":"keep"}`)
	b.want("error", "nothing_pending")
	b.send(`{"do":"later"}`)
	b.want("error", "bad_request")
	b.close()
	b.noPassword()
	if b.phase() != networkchange.PhaseFailed || b.onWiFi() {
		t.Fatal("the failed Wi-Fi stayed")
	}
}

// While the first setup looks at the network the choice waits; while it
// installs things the choice is refused.
func TestNetworkScreenWaitsForTheFirstSetup(t *testing.T) {
	b := newScreenBox(t, false)
	lock, err := os.OpenFile(filepath.Join(b.screen.firstDeploy, "lock"), os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	hold := func(how int) {
		if err := syscall.Flock(int(lock.Fd()), how); err != nil {
			t.Fatal(err)
		}
	}
	hold(syscall.LOCK_EX)
	b.open()
	b.send(`{"do":"cable"}`)
	b.want("waiting", "")
	if b.phase() != "" {
		t.Fatal("the change started without the lock")
	}
	hold(syscall.LOCK_UN)
	// The screen hears that it began before anything has changed.
	if began := <-b.events; began.Phase != networkchange.PhaseApplying {
		t.Fatalf("%+v", began)
	}
	b.want("change", networkchange.PhaseWaitingKeep)
	b.send(`{"do":"undo"}`)
	b.want("change", networkchange.PhaseUndone)

	hold(syscall.LOCK_EX)
	progress := `{"state":"running","stage":"apps"}`
	if err := os.WriteFile(filepath.Join(b.screen.firstDeploy, "progress.json"), []byte(progress), 0o600); err != nil {
		t.Fatal(err)
	}
	b.send(`{"do":"cable"}`)
	if refused := b.want("error", "being_set_up"); refused.Message != errBeingSetUp.Error() {
		t.Fatalf("%+v", refused)
	}
	b.close()
}

// The input that closes decides nothing: a choice that still waits never
// starts, and one that started goes on without the page.
func TestNetworkScreenInputCloses(t *testing.T) {
	t.Run("while it scans", func(t *testing.T) {
		b := newScreenBox(t, true)
		ended := false
		b.screen.scan = func(ctx context.Context) wifi.Result {
			<-ctx.Done()
			ended = true
			return wifi.Result{State: "scan-failed"}
		}
		b.open()
		b.send(`{"do":"scan"}`)
		b.close()
		if !ended {
			t.Fatal("the scan went on")
		}
	})
	t.Run("while the first setup has the network", func(t *testing.T) {
		b := newScreenBox(t, false)
		lock, _ := os.OpenFile(filepath.Join(b.screen.firstDeploy, "lock"), os.O_RDWR|os.O_CREATE, 0o600)
		defer lock.Close()
		_ = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX)
		b.open()
		b.join(screenTestPassword)
		b.want("waiting", "")
		b.close()
		if b.phase() != "" || b.onWiFi() {
			t.Fatal("a change started after the page closed")
		}
	})
	t.Run("while the setting is checked", func(t *testing.T) {
		b := newScreenBox(t, false)
		check := make(chan struct{})
		b.step = func() error { <-check; return nil }
		b.open()
		b.join(screenTestPassword)
		b.waitPhase(networkchange.PhaseChecking)
		b.close()
		if !b.lockFree() {
			t.Fatal("the lock outlived the command")
		}
		close(check)
		b.waitPhase(networkchange.PhaseWaitingKeep)
		if b.retries != 0 {
			t.Fatal("the setup went on without Keep")
		}
		// The next page takes the change over, and Keep lets the setup go on.
		b.open()
		if !b.hello.Changing {
			t.Fatalf("%+v", b.hello)
		}
		b.want("change", networkchange.PhaseWaitingKeep)
		b.send(`{"do":"keep"}`)
		b.want("change", networkchange.PhaseKept)
		if b.retries != 1 {
			t.Fatal("the setup did not go on")
		}
		b.close()
		b.noPassword()
	})
	t.Run("while it waits for Keep", func(t *testing.T) {
		b := newScreenBox(t, true)
		var mu sync.Mutex
		var ahead time.Duration
		b.screen.manager.Now = func() time.Time { mu.Lock(); defer mu.Unlock(); return time.Now().Add(ahead) }
		b.open()
		b.join(screenTestPassword)
		b.want("change", networkchange.PhaseWaitingKeep)
		b.close()
		time.Sleep(20 * time.Millisecond)
		if b.phase() != networkchange.PhaseWaitingKeep {
			t.Fatalf("closing the page decided: %s", b.phase())
		}
		mu.Lock()
		ahead = networkchange.KeepWindow
		mu.Unlock()
		b.waitPhase(networkchange.PhaseUndone)
		if b.onWiFi() {
			t.Fatal("the Wi-Fi stayed without Keep")
		}
	})
}

// No scan runs while the network changes, and a choice made during a scan ends
// the scan first: the radio does one thing at a time.
func TestNetworkScreenScansOnlyWithoutAChange(t *testing.T) {
	b := newScreenBox(t, true)
	scanning, busy := make(chan struct{}, 8), false
	b.screen.scan = func(ctx context.Context) wifi.Result {
		busy = true
		scanning <- struct{}{}
		<-ctx.Done()
		busy = false
		return wifi.Result{State: "scan-failed"}
	}
	b.step = func() error {
		if busy {
			t.Error("the change ran during a scan")
		}
		return nil
	}
	b.open()
	b.send(`{"do":"scan"}`)
	<-scanning
	b.join(screenTestPassword)
	b.want("change", networkchange.PhaseWaitingKeep)
	b.send(`{"do":"scan"}`)
	b.send(`{"do":"undo"}`)
	b.want("change", networkchange.PhaseUndone)
	if len(scanning) != 0 {
		t.Fatal("it scanned while the network changed")
	}
	b.close()
}

// The command is for the box's screen, not for people.
func TestNetworkScreenIsHidden(t *testing.T) {
	command, _, err := rootCmd.Find([]string{"network", "screen"})
	if err != nil || command.Name() != "screen" || !command.Hidden {
		t.Fatalf("%v %v", command.Name(), err)
	}
}

// The text prompts share the parts of the drawn screen and say what they
// always said.
func TestNetworkConsoleChange(t *testing.T) {
	b := newScreenBox(t, false)
	before := boxConsoleChanges
	boxConsoleChanges = func() consoleChanges { return b.screen.consoleChanges }
	t.Cleanup(func() { boxConsoleChanges = before })
	run := func(req networkchange.Request) (string, error) {
		var said bytes.Buffer
		command := &cobra.Command{}
		command.SetOut(&said)
		command.SetContext(context.Background())
		err := startConsoleChange(command, req)
		return said.String(), err
	}
	cable := networkchange.Request{IPv4: networkchange.IPv4{Mode: "dhcp"}}

	lock, err := os.OpenFile(filepath.Join(b.screen.firstDeploy, "lock"), os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	held := int(lock.Fd())
	if err := syscall.Flock(held, syscall.LOCK_EX); err != nil {
		t.Fatal(err)
	}
	time.AfterFunc(300*time.Millisecond, func() { _ = syscall.Flock(held, syscall.LOCK_UN) })
	said, err := run(cable)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"One moment: the box is checking its connection…\n", "The box now uses address 192.0.2.77.\n", "unless you run youeye network keep"} {
		if !strings.Contains(said, want) {
			t.Fatalf("%q is missing in %q", want, said)
		}
	}
	if b.retries != 0 || !b.lockFree() {
		t.Fatal("the setup went on without Keep, or its lock is held")
	}
	if _, err := b.screen.manager.Undo(); err != nil {
		t.Fatal(err)
	}
	b.waitPhase(networkchange.PhaseUndone)

	b.mu.Lock()
	b.step = func() error {
		if !b.onWiFi() {
			return nil
		}
		return errors.Join(errors.New("exit status 1"), os.WriteFile(filepath.Join(b.screen.manager.Root, "wifi-status.json"), []byte(`{"error_code":"wifi_failed"}`), 0o600))
	}
	b.mu.Unlock()
	said, err = run(networkchange.Request{WiFi: &wifi.Credentials{SSID: "Example Home", Password: screenTestPassword}, IPv4: cable.IPv4})
	if err == nil || !strings.HasPrefix(err.Error(), "failed, the previous setting is back: Could not join Wi-Fi.") {
		t.Fatalf("%v", err)
	}
	if strings.Contains(said+err.Error(), screenTestPassword) {
		t.Fatal("the password was repeated")
	}
}
