package cmd

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"time"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
	"github.com/youeye-platform/YouEye/spine/internal/networkchange"
)

// youeye network screen lets the box's drawn screen (youeye-installer screen)
// list Wi-Fi networks and change the network: the screen only draws, Spine does
// the work. Both sides write one JSON object per line. The first line names the
// schema; a program that reads no such line takes the text prompts of network
// console instead. Both sides skip fields they don't know.
//
// The Wi-Fi password comes in on standard input and goes only into the saved
// profile: never into an answer, an error or a log.

const networkScreenSchema = "youeye.network-screen.v1"

// screenHello is the first line.
type screenHello struct {
	Schema string `json:"schema"`
	Radio  bool   `json:"radio"`
	// Changing: a change is not finished yet; its phase follows at once.
	Changing bool `json:"changing"`
}

// screenRequest is one line of the screen.
type screenRequest struct {
	// Do is scan, wifi, cable, keep or undo.
	Do string `json:"do"`
	// The network to join; with scan, the marked one, which stays in the list.
	Name     string `json:"name,omitempty"`
	Security string `json:"security,omitempty"`
	Password string `json:"password,omitempty"`
}

// screenEvent is one line of Spine after the first.
type screenEvent struct {
	// Event is networks, waiting (the first setup is looking at the network),
	// change or error (a refused request: nothing changed).
	Event string `json:"event"`
	// State is the scan's: ready, no-networks, scan-failed, blocked or no-radio.
	State    string         `json:"state,omitempty"`
	Networks []wifi.Network `json:"networks,omitempty"`
	// Phase is the change's; kept, undone and failed are its end.
	Phase   string `json:"phase,omitempty"`
	WiFi    bool   `json:"wifi,omitempty"`
	Address string `json:"address,omitempty"`
	KeepBy  string `json:"keep_by,omitempty"`
	// OldSlotNeedsCable: the other System version can't use Wi-Fi yet.
	OldSlotNeedsCable bool   `json:"old_slot_needs_cable,omitempty"`
	Code              string `json:"code,omitempty"`
	Message           string `json:"message,omitempty"`
}

func init() {
	networkCmd.AddCommand(&cobra.Command{Use: "screen", Hidden: true, Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, args []string) error {
		if os.Geteuid() != 0 {
			return errors.New("Sign in on the box and use sudo.")
		}
		return networkScreen{
			consoleChanges: boxConsoleChanges(),
			radio:          func() bool { return wifi.Supported() && wifi.Radio("").State != "no-radio" },
			scan:           wifi.Scan,
			limit:          networkChangeUnitLimit() + networkchange.KeepWindow,
		}.run(cmd.Context(), cmd.InOrStdin(), cmd.OutOrStdout())
	}})
}

type networkScreen struct {
	consoleChanges
	radio func() bool
	scan  func(context.Context) wifi.Result
	// limit is how long a change is followed; its unit ends before that.
	limit time.Duration
}

// screenSession is one run: what came in, and where answers go.
type screenSession struct {
	networkScreen
	ctx      context.Context
	requests <-chan screenRequest
	out      *json.Encoder
	list     wifi.List
}

// run serves the screen until its input closes. A change that runs then goes on
// by itself, and without Keep it goes back after its 5 minutes.
func (n networkScreen) run(ctx context.Context, in io.Reader, out io.Writer) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	s := &screenSession{networkScreen: n, ctx: ctx, requests: readScreenRequests(ctx, in), out: json.NewEncoder(out)}
	open, err := networkchange.ReadRecord(n.manager.Root)
	changing := err == nil && !networkchange.Final(open.Phase)
	if err := s.out.Encode(screenHello{Schema: networkScreenSchema, Radio: n.radio(), Changing: changing}); err != nil {
		return err
	}
	if changing {
		if closed, err := s.followChange(open.ID, func() {}); closed || err != nil {
			return err
		}
	}
	for {
		request, ok := <-s.requests
		if !ok {
			return nil
		}
		closed, err := s.answer(request)
		if closed || err != nil {
			return err
		}
	}
}

// answer does what one request asks. closed: the screen went away meanwhile.
func (s *screenSession) answer(request screenRequest) (closed bool, err error) {
	for request.Do == "scan" {
		// A choice doesn't wait for the scan that runs: it ends the scan.
		next, got, err := s.look(wifi.Network{SSID: request.Name, Security: request.Security})
		if err != nil || !got {
			return !got, err
		}
		if next == nil {
			return false, nil
		}
		request = *next
	}
	change := networkchange.Request{IPv4: networkchange.IPv4{Mode: "dhcp"}}
	switch request.Do {
	case "wifi":
		change.WiFi = &wifi.Credentials{SSID: request.Name, Security: request.Security, Password: request.Password}
	case "cable":
	case "keep", "undo":
		return false, s.refuse(&networkchange.ConflictError{Code: "nothing_pending", Message: "No network change is waiting to be kept or undone."})
	default:
		return false, s.refuse(&networkchange.ConflictError{Code: "bad_request", Message: "The box's screen asked for something this version doesn't know."})
	}
	return s.change(change)
}

// look scans once and sends the list. A request that comes in meanwhile ends
// the scan and is returned; open is false once the input closed.
func (s *screenSession) look(chosen wifi.Network) (next *screenRequest, open bool, err error) {
	ctx, cancel := context.WithCancel(s.ctx)
	defer cancel()
	found := make(chan wifi.Result, 1)
	go func() { found <- s.scan(ctx) }()
	for {
		select {
		case result := <-found:
			s.list.Merge(result, chosen)
			event := screenEvent{Event: "networks", State: result.State, Networks: s.list.Networks()}
			if result.State != "ready" {
				event.Message = wifi.Reason(result.State)
			}
			return nil, true, s.out.Encode(event)
		case request, ok := <-s.requests:
			if ok && request.Do == "scan" {
				chosen = wifi.Network{SSID: request.Name, Security: request.Security}
				continue
			}
			// The radio is free before anything else uses it.
			cancel()
			<-found
			return &request, ok, nil
		}
	}
}

// change starts a network change and follows it to its end.
func (s *screenSession) change(request networkchange.Request) (closed bool, err error) {
	ctx, cancel := context.WithCancel(s.ctx)
	defer cancel()
	type held struct {
		release func()
		err     error
	}
	lock, waiting := make(chan held, 1), make(chan struct{}, 1)
	go func() {
		release, err := s.hold(ctx, func() { waiting <- struct{}{} })
		lock <- held{release, err}
	}()
	var release func()
	for release == nil {
		select {
		case <-waiting:
			if err := s.out.Encode(screenEvent{Event: "waiting"}); err != nil {
				return false, err
			}
		case got := <-lock:
			if got.err != nil {
				return false, s.refuse(got.err)
			}
			release = got.release
		case _, ok := <-s.requests:
			if !ok {
				// Nothing has started: nothing does.
				cancel()
				if got := <-lock; got.release != nil {
					got.release()
				}
				return true, nil
			}
		}
	}
	defer release()
	select {
	case _, ok := <-s.requests:
		if !ok {
			return true, nil
		}
	default:
	}
	// From here on it goes on without the screen, which has to know that.
	if err := s.out.Encode(screenEvent{Event: "change", Phase: networkchange.PhaseApplying, WiFi: request.WiFi != nil}); err != nil {
		return false, err
	}
	record, err := s.manager.Start(request, "console")
	if err != nil {
		return false, s.refuse(err)
	}
	return s.followChange(record.ID, release)
}

// followChange reports a change to its end and takes Keep and Undo. release
// gives back what the change holds of the first setup.
func (s *screenSession) followChange(id string, release func()) (closed bool, err error) {
	ctx, cancel := context.WithCancel(s.ctx)
	defer cancel()
	records, ended := make(chan networkchange.Record), make(chan error, 1)
	go func() {
		ended <- s.follow(ctx, id, s.limit, func(record networkchange.Record) (bool, error) {
			select {
			case records <- record:
				return false, nil
			case <-ctx.Done():
				return true, ctx.Err()
			}
		})
	}()
	for {
		select {
		case record := <-records:
			if networkchange.Final(record.Phase) {
				return false, s.end(record, release)
			}
			if err := s.out.Encode(changeEvent(record)); err != nil {
				return false, err
			}
		case err := <-ended:
			return false, s.refuse(err)
		case request, ok := <-s.requests:
			if !ok {
				return true, nil
			}
			var record networkchange.Record
			var err error
			switch request.Do {
			case "keep":
				if record, err = s.manager.Keep(); err == nil {
					return false, s.end(record, release)
				}
			case "undo":
				_, err = s.manager.Undo()
			}
			// Too late for an answer: the change's own phases say the rest.
			var conflict *networkchange.ConflictError
			if err != nil && !errors.As(err, &conflict) {
				if err := s.refuse(err); err != nil {
					return false, err
				}
			}
		}
	}
}

// end reports the change's end. On a kept network the first setup goes on.
func (s *screenSession) end(record networkchange.Record, release func()) error {
	event := changeEvent(record)
	release()
	if record.Phase == networkchange.PhaseKept {
		if err := s.goOn(s.ctx); err != nil {
			event.Code, event.Message = "setup_not_started", "The network is kept, but the setup did not go on: "+err.Error()
		}
	}
	return s.out.Encode(event)
}

func changeEvent(record networkchange.Record) screenEvent {
	event := screenEvent{Event: "change", Phase: record.Phase, WiFi: record.WiFi, Address: record.NewAddress}
	switch record.Phase {
	case networkchange.PhaseWaitingKeep:
		event.KeepBy, event.OldSlotNeedsCable = record.KeepBy, record.WiFi && !record.BothSlots
	case networkchange.PhaseUndoing, networkchange.PhaseUndone, networkchange.PhaseFailed:
		event.Code, event.Message = record.ErrorCode, networkchange.Reason(record.ErrorCode)
	}
	return event
}

// refuse reports an error as a code with its sentence.
func (s *screenSession) refuse(err error) error {
	event := screenEvent{Event: "error", Code: "failed", Message: err.Error()}
	var field *networkchange.FieldError
	var conflict *networkchange.ConflictError
	switch {
	case errors.As(err, &field):
		event.Code = field.Field
	case errors.As(err, &conflict):
		event.Code = conflict.Code
	case errors.Is(err, errBeingSetUp):
		event.Code = "being_set_up"
	}
	return s.out.Encode(event)
}

// readScreenRequests reads the screen's lines until the input closes. A line
// that is no request becomes an empty one: what it held is never repeated.
func readScreenRequests(ctx context.Context, in io.Reader) <-chan screenRequest {
	requests := make(chan screenRequest)
	go func() {
		defer close(requests)
		reader := bufio.NewReaderSize(in, 4096)
		for {
			line, err := reader.ReadSlice('\n')
			if err != nil {
				clear(line)
				return
			}
			var request screenRequest
			if json.Unmarshal(line, &request) != nil {
				request = screenRequest{}
			}
			clear(line)
			select {
			case requests <- request:
			case <-ctx.Done():
				return
			}
		}
	}()
	return requests
}
