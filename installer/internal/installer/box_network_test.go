package installer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
)

const (
	testWiFiPassword = "correct horse battery"
	testRootPassword = "staple é 9"
)

// fakeSpine stands in for youeye network screen: a test says what it answers.
type fakeSpine struct {
	test      *boxScreenTest
	link      *fakeLink
	passwords []string // it was started with; "-" for none
	fails     bool
}

type fakeLink struct {
	asked  []networkRequest
	closed bool
}

func (link *fakeLink) send(request networkRequest) { link.asked = append(link.asked, request) }
func (link *fakeLink) close()                      { link.closed = true }

func (test *boxScreenTest) spine() *fakeSpine {
	spine := &fakeSpine{test: test}
	test.screen.openNetwork = func(password []byte) (networkLink, error) {
		if spine.fails {
			return nil, errors.New("no such file")
		}
		typed := "-"
		if password != nil {
			typed = string(password)
		}
		spine.passwords, spine.link = append(spine.passwords, typed), &fakeLink{}
		return spine.link, nil
	}
	return spine
}

func (test *boxScreenTest) keys(text string) consoleAction {
	test.Helper()
	action := test.screen.key(text)
	if more := test.screen.networkTime(); more != consoleNothing {
		action = more
	}
	test.tick()
	return action
}

// escape presses Esc, which counts once nothing follows it.
func (test *boxScreenTest) escape() {
	test.Helper()
	test.keys("\x1b")
	test.later(boxKeyLate)
}

func (test *boxScreenTest) later(by time.Duration) consoleAction {
	test.Helper()
	test.clock.now = test.clock.now.Add(by)
	action := test.screen.networkTime()
	test.tick()
	return action
}

func (spine *fakeSpine) hear(news networkNews) consoleAction {
	spine.test.Helper()
	news.link = spine.link
	action := spine.test.screen.heard(news)
	if more := spine.test.screen.networkTime(); more != consoleNothing {
		action = more
	}
	spine.test.tick()
	return action
}

func (spine *fakeSpine) says(line string) consoleAction {
	spine.test.Helper()
	var answer networkAnswer
	if err := json.Unmarshal([]byte(line), &answer); err != nil {
		spine.test.Fatal(err)
	}
	return spine.hear(networkNews{answer: &answer})
}

func (spine *fakeSpine) root() { spine.test.Helper(); spine.hear(networkNews{root: true}) }

func (spine *fakeSpine) hello(changing bool) {
	spine.test.Helper()
	line := `{"schema":"youeye.network-screen.v1","radio":true,"changing":false}`
	if changing {
		line = `{"schema":"youeye.network-screen.v1","radio":true,"changing":true}`
	}
	spine.says(line)
}

func (spine *fakeSpine) networks(names ...string) {
	spine.test.Helper()
	answer := networkAnswer{Event: "networks", State: "ready"}
	for _, name := range names {
		answer.Networks = append(answer.Networks, wifi.Network{SSID: name, Security: "WPA2", Signal: -50})
	}
	if len(names) == 0 {
		answer.State = "no-networks"
	}
	spine.hear(networkNews{answer: &answer})
}

func (spine *fakeSpine) keep() {
	spine.test.Helper()
	spine.says(`{"event":"change","phase":"waiting_keep","wifi":true,"address":"192.0.2.77","keep_by":"` +
		spine.test.clock.now.Add(5*time.Minute).Format(time.RFC3339) + `"}`)
}

// last is the last request that is not a scan.
func (spine *fakeSpine) last() networkRequest {
	for _, request := range slices.Backward(spine.link.asked) {
		if request.Do != "scan" {
			return request
		}
	}
	return networkRequest{}
}

// shows checks the page on the screen.
func (test *boxScreenTest) shows(wants ...string) {
	test.Helper()
	page := test.screen.page
	text := pageText(page) + "\n" + page.Problem + "\n" + strings.Join(page.Buttons, "\n")
	for _, field := range page.Fields {
		text += "\n" + field.Label + "=" + field.Text + "\n"
	}
	if page.List != nil {
		text += "\n" + page.List.Empty + "\n" + strings.Join(page.List.Choices, "\n")
		for _, row := range page.List.Rows {
			text += "\n" + row.Name + " " + row.Note
		}
	}
	for _, want := range wants {
		if !strings.Contains(text, want) {
			test.Fatalf("%q is missing in %q", want, text)
		}
	}
	test.display.intact(test.T)
	if folder := os.Getenv("BOX_NETWORK_PICTURES"); folder != "" {
		name := strings.NewReplacer("/", "-", " ", "-", "…", "").Replace(test.Name() + "-" + wants[0])
		file, err := os.Create(filepath.Join(folder, name+".png"))
		if err != nil {
			test.Fatal(err)
		}
		defer file.Close()
		if err := png.Encode(file, test.display.shown); err != nil {
			test.Fatal(err)
		}
	}
}

func (test *boxScreenTest) marked() string {
	list := test.screen.page.List
	if list == nil {
		return ""
	}
	if list.Marked < len(list.Rows) {
		return list.Rows[list.Marked].Name
	}
	return list.Choices[list.Marked-len(list.Rows)]
}

// freeNetwork is a box without its administrator, with N pressed.
func freeNetwork(t *testing.T) (*boxScreenTest, *fakeSpine) {
	t.Helper()
	test := startBoxScreen(t)
	snapshot := boxReady()
	snapshot.ConsoleUnclaimed = true
	test.state(snapshot)
	test.screen.answer(true)
	spine := test.spine()
	test.keys("n")
	test.shows("Opening the network setup")
	return test, spine
}

func openedNetwork(t *testing.T) (*boxScreenTest, *fakeSpine) {
	t.Helper()
	test, spine := freeNetwork(t)
	spine.hello(false)
	spine.networks("Mill", "Garden")
	return test, spine
}

func TestBoxNetworkJoinsAndKeeps(t *testing.T) {
	test, spine := freeNetwork(t)
	spine.hello(false)
	test.shows("Choose how the box connects.", "Looking for networks…", choiceHidden, choiceCable, choiceTerminal)
	if len(spine.link.asked) != 1 || spine.link.asked[0].Do != "scan" {
		t.Fatalf("no scan: %+v", spine.link.asked)
	}
	spine.networks("Mill", "Garden")
	if test.marked() != "Mill" {
		t.Fatalf("%q is marked", test.marked())
	}
	// The next scan comes ten seconds after the last one ended, and the marked
	// network is the one that stays.
	test.keys("\x1b[B")
	test.later(9 * time.Second)
	if len(spine.link.asked) != 1 {
		t.Fatal("a scan too early")
	}
	test.later(time.Second)
	if len(spine.link.asked) != 2 || spine.link.asked[1].Name != "Garden" {
		t.Fatalf("the second scan: %+v", spine.link.asked)
	}
	// A mark that moves during a scan is the network that stays.
	test.keys("\x1b[A")
	if last := spine.link.asked[len(spine.link.asked)-1]; last.Do != "scan" || last.Name != "Mill" {
		t.Fatalf("%+v", last)
	}
	test.keys("\x1b[B")
	spine.networks("Attic", "Mill", "Garden")
	if test.marked() != "Garden" {
		t.Fatalf("the mark moved to %q", test.marked())
	}
	test.keys("\r")
	test.shows("Join Garden", "English (US)", "Wi-Fi password=")
	// Letters are letters here, also those of the main page; a pasted line
	// comes in one piece.
	test.keys("nsNS")
	test.keys("\x7f\x7f\x7f\x7f" + testWiFiPassword)
	test.shows("Wi-Fi password="+strings.Repeat("*", len(testWiFiPassword)), "show the password")
	test.keys("\t")
	test.shows("Wi-Fi password="+testWiFiPassword, "hide the password")
	scans := len(spine.link.asked)
	test.later(30 * time.Second)
	if len(spine.link.asked) != scans {
		t.Fatal("it scans behind the password's page")
	}
	test.keys("\r")
	if got := spine.last(); got != (networkRequest{Do: "wifi", Name: "Garden", Security: "WPA2", Password: testWiFiPassword}) {
		t.Fatalf("%+v", got)
	}
	test.shows("Joining Garden")
	spine.says(`{"event":"waiting"}`)
	test.shows("the box is checking its connection")
	spine.says(`{"event":"change","phase":"checking","wifi":true}`)
	test.shows("Checking the new network")
	spine.says(`{"event":"change","phase":"moving","wifi":true,"address":"192.0.2.77"}`)
	test.shows("Moving the box's services to 192.0.2.77")
	spine.keep()
	test.shows("The box now uses 192.0.2.77", "comes back in 5:00", "Keep", "Undo")
	test.later(61 * time.Second)
	test.shows("comes back in 3:59")
	if test.screen.page.Marked != 1 {
		t.Fatal("Enter must undo until the choice is moved")
	}
	test.keys("\x1b[D")
	test.keys("\r")
	if spine.last().Do != "keep" {
		t.Fatalf("%+v", spine.last())
	}
	test.shows("Keeping the new network")
	link := spine.link
	spine.says(`{"event":"change","phase":"kept","wifi":true}`)
	test.shows("The new network is kept.")
	if test.screen.network != nil || !link.closed {
		t.Fatal("the page stays")
	}
	// Late news of a page that is gone.
	spine.says(`{"event":"change","phase":"checking"}`)
	test.shows("The new network is kept.")
}

func TestBoxNetworkCableAndUndo(t *testing.T) {
	test, spine := openedNetwork(t)
	test.keys("\t") // from the networks to the choices
	if test.marked() != choiceHidden {
		t.Fatalf("%q is marked", test.marked())
	}
	test.keys("\x1b[B\r")
	if got := spine.last(); got != (networkRequest{Do: "cable"}) {
		t.Fatalf("%+v", got)
	}
	test.shows("Connecting with the network cable")
	spine.keep()
	test.keys("\r") // the finger that is still on Enter
	if spine.last().Do != "undo" {
		t.Fatalf("%+v", spine.last())
	}
	spine.says(`{"event":"change","phase":"undoing","code":"undo_requested","message":"The change was undone on request."}`)
	test.shows("Putting the previous network back")
	spine.says(`{"event":"change","phase":"undone","code":"undo_requested","message":"The change was undone on request."}`)
	test.shows(networkPageBack)
	if test.screen.network != nil {
		t.Fatal("the page stays")
	}
}

func TestBoxNetworkHiddenAndWrongPassword(t *testing.T) {
	test, spine := openedNetwork(t)
	test.keys("\t\r")
	test.shows("Join a hidden network", "Network name=", "other line")
	test.keys("\r")
	if !test.screen.network.onName || test.screen.page.Problem == "" {
		t.Fatal("an empty name was taken")
	}
	test.keys("Café")
	test.keys("\r") // to the password
	test.keys("short\r")
	test.shows("Network name=Café", "Wi-Fi password=*****", "8")
	if spine.last().Do != "" {
		t.Fatal("a password that can't be right was sent")
	}
	test.keys("er one\r")
	if got := spine.last(); got.Name != "Café" || got.Password != "shorter one" {
		t.Fatalf("%+v", got)
	}
	spine.says(`{"event":"change","phase":"checking","wifi":true}`)
	spine.says(`{"event":"change","phase":"failed","code":"wifi_failed","message":"Could not join Wi-Fi."}`)
	test.shows("Join a hidden network", "Network name=Café", "Wi-Fi password=***********", "Could not join Wi-Fi. "+networkPageBack)
	// An error before a change says why, and nothing was put back.
	test.keys("\r")
	spine.says(`{"event":"error","code":"busy","message":"The box is updating."}`)
	test.shows("Network name=Café", "The box is updating.")
	// Esc forgets the password.
	test.escape()
	if test.screen.page.List == nil || !test.screen.network.password.empty() {
		t.Fatal("Esc didn't go back to the list")
	}
	// A cable that failed leads to the list, with the reason.
	test.keys("\x1b[B\r")
	spine.says(`{"event":"change","phase":"undone","code":"not_kept","message":"Nobody pressed Keep within 5 minutes."}`)
	test.shows("Nobody pressed Keep within 5 minutes. "+networkPageBack, choiceCable)
}

func TestBoxNetworkWithoutRadio(t *testing.T) {
	test, spine := freeNetwork(t)
	spine.says(`{"schema":"youeye.network-screen.v1","radio":false,"changing":false,"later":{"field":1}}`)
	test.shows("no Wi-Fi adapter", choiceCable, choiceTerminal)
	test.later(time.Minute)
	if len(spine.link.asked) != 0 || slices.Contains(test.screen.page.List.Choices, choiceHidden) {
		t.Fatal("Wi-Fi without a radio")
	}
	test.keys("\r")
	if spine.last().Do != "cable" {
		t.Fatal("the cable is the first choice")
	}
}

// Esc on every page: a step back, or out; and Spine's program goes with it.
func TestBoxNetworkEscape(t *testing.T) {
	for name, to := range map[string]func(*boxScreenTest, *fakeSpine){
		"opening": func(*boxScreenTest, *fakeSpine) {},
		"list":    func(_ *boxScreenTest, spine *fakeSpine) { spine.hello(false) },
		"waiting": func(test *boxScreenTest, spine *fakeSpine) {
			spine.hello(false)
			test.keys("\x1b[B\r")
			spine.says(`{"event":"waiting"}`)
		},
		"working": func(test *boxScreenTest, spine *fakeSpine) {
			spine.hello(false)
			test.keys("\x1b[B\r")
			spine.says(`{"event":"change","phase":"checking"}`)
		},
		"keep": func(_ *boxScreenTest, spine *fakeSpine) { spine.hello(true); spine.keep() },
	} {
		t.Run(name, func(t *testing.T) {
			test, spine := freeNetwork(t)
			to(test, spine)
			asked := spine.last()
			test.escape()
			if test.screen.network != nil || !spine.link.closed || !test.showsMain() {
				t.Fatal("the page stays")
			}
			if spine.last() != asked {
				t.Fatalf("Esc decided something: %+v", spine.last())
			}
			if stillChanging := strings.Contains(test.screen.notice, "still changing"); stillChanging != (name == "working") {
				t.Fatalf("it says %q", test.screen.notice)
			}
		})
	}
	test, spine := openedNetwork(t)
	test.keys("\r")
	test.shows("Join Mill")
	test.escape()
	test.shows("Choose how the box connects.")
	if spine.link.closed {
		t.Fatal("back to the list needs the program")
	}
}

// A change that waits when the page opens is what the page shows.
func TestBoxNetworkOpensOnAWaitingChange(t *testing.T) {
	test, spine := freeNetwork(t)
	spine.hello(true)
	spine.keep()
	test.shows("The box now uses 192.0.2.77")
	test.keys("\t\r")
	if spine.last().Do != "keep" {
		t.Fatalf("%+v", spine.last())
	}
	spine.says(`{"event":"change","phase":"kept","code":"setup_not_started","message":"The network is kept, but the setup did not go on: busy"}`)
	test.shows("the setup did not go on: busy")
	if test.screen.plain {
		t.Fatal("a problem looks like good news")
	}
}

func TestBoxNetworkClosesByItself(t *testing.T) {
	test, spine := openedNetwork(t)
	test.keys("\r" + testWiFiPassword)
	typed := test.screen.network.password.letters
	quick := test.screen.console.snapshot
	quick.ScreenOffAfter = 1
	test.state(quick)
	test.pass(networkPageIdle - 2*time.Second)
	if test.screen.networkTime(); test.screen.network == nil || test.console.blanked {
		t.Fatal("closed or off too early")
	}
	test.later(3 * time.Second)
	if test.screen.network != nil || !spine.link.closed {
		t.Fatal("still open after five minutes")
	}
	if string(typed) != strings.Repeat("\x00", len(testWiFiPassword)) {
		t.Fatalf("the password is still there: %q", string(typed))
	}
	// Not while a change runs or waits; then five minutes from its end.
	test.keys("n")
	spine.hello(false)
	test.keys("\x1b[B\r")
	for range 10 {
		test.later(time.Minute)
	}
	spine.keep()
	for range 10 {
		test.later(time.Minute)
	}
	spine.says(`{"event":"change","phase":"undone","code":"not_kept","message":"Nobody pressed Keep within 5 minutes."}`)
	test.shows("Nobody pressed Keep")
	test.later(networkPageIdle - time.Second)
	if test.screen.network == nil {
		t.Fatal("closed too early")
	}
	test.later(time.Second)
	if test.screen.network != nil {
		t.Fatal("still open")
	}
}

func TestBoxNetworkRootPassword(t *testing.T) {
	test := startBoxScreen(t)
	protected := boxReady()
	protected.ConsoleRootPassword = true
	test.state(protected)
	test.screen.answer(true)
	spine := test.spine()
	test.keys("n")
	test.shows("Enter the root password", "Root password=", "English (US)")
	if len(spine.passwords) != 0 {
		t.Fatal("something started without the password")
	}
	test.keys("\r")
	test.shows("Enter the root password.")
	test.keys("wrong\r")
	test.shows("Checking the root password")
	test.later(10 * time.Second) // su's own delay
	spine.hear(networkNews{ended: true})
	test.shows(wrongRootPassword, "Root password=\n")
	test.keys(testRootPassword + "\r")
	if !slices.Equal(spine.passwords, []string{"wrong", testRootPassword}) || !test.screen.network.root.empty() {
		t.Fatalf("%q", spine.passwords)
	}
	spine.root()
	spine.hello(false)
	test.shows("Choose how the box connects.")
	test.keys("\t\x1b[B\r")
	spine.keep()
	test.keys("\r")
	spine.says(`{"event":"change","phase":"undone","code":"undo_requested"}`)
	if test.shows(networkPageBack); !test.screen.page.Plain {
		t.Fatal("good news looks like a warning")
	}
	test.keys("n")
	test.shows("Enter the root password", "Root password=\n")
	test.escape()
	if test.screen.network != nil || len(spine.passwords) != 2 {
		t.Fatal("Esc on the password")
	}
}

// Someone who opened the page before the box had an administrator can't go on
// with it afterwards.
func TestBoxNetworkClosesWithTheClaim(t *testing.T) {
	test, spine := openedNetwork(t)
	claimed := boxReady()
	claimed.ConsoleRootPassword = true
	test.state(claimed)
	if test.screen.network != nil || !spine.link.closed {
		t.Fatal("the page stays open without a password")
	}
	test.keys("n")
	test.shows("Enter the root password")

	// During a change it stays, for Keep or Undo; it ends with the change.
	test, spine = openedNetwork(t)
	test.keys("\r" + testWiFiPassword + "\r")
	spine.keep()
	test.state(claimed)
	test.shows("The box now uses 192.0.2.77")
	link := spine.link
	spine.says(`{"event":"change","phase":"undone","code":"not_kept","message":"Nobody pressed Keep within 5 minutes."}`)
	if test.screen.network != nil || !link.closed {
		t.Fatal("the page stays open after the change")
	}
	test.shows("Nobody pressed Keep within 5 minutes.")
}

// Keep or Undo that could not be done leaves the question on the page.
func TestBoxNetworkKeepFails(t *testing.T) {
	test, spine := openedNetwork(t)
	test.keys("\t\x1b[B\r")
	spine.keep()
	test.keys("\t\r")
	spine.says(`{"event":"error","code":"failed","message":"No space left on the box."}`)
	test.shows("No space left on the box.", "Keep", "Undo")
	test.keys("\r")
	if spine.last().Do != "keep" {
		t.Fatalf("%+v", spine.last())
	}
	spine.says(`{"event":"change","phase":"undone","code":"not_kept","message":"Nobody pressed Keep within 5 minutes."}`)
	spine.says(`{"event":"error","code":"nothing_pending","message":"No network change is waiting."}`)
	test.shows("Nobody pressed Keep within 5 minutes. " + networkPageBack)
}

// Whatever Spine is, N leads somewhere: the text prompts where the page can't.
func TestBoxNetworkFallsBackToTheTerminal(t *testing.T) {
	check := func(name string, test *boxScreenTest, action, want consoleAction) {
		t.Helper()
		if action != want || test.screen.network != nil || !test.screen.console.running {
			t.Errorf("%s: %v, still open %v", name, action, test.screen.network != nil)
		}
	}
	test, spine := freeNetwork(t)
	check("help and the end", test, spine.hear(networkNews{ended: true}), consoleNetworkFree)
	test, spine = freeNetwork(t)
	check("another schema", test, spine.says(`{"schema":"youeye.network-screen.v2","radio":true}`), consoleNetworkFree)
	test, _ = freeNetwork(t)
	if test.later(networkPageAnswer-time.Millisecond) != consoleNothing {
		t.Error("it gave up too early")
	}
	check("nothing", test, test.later(time.Millisecond), consoleNetworkFree)

	test = startBoxScreen(t)
	protected := boxReady()
	protected.ConsoleRootPassword = true
	test.state(protected)
	test.screen.answer(true)
	spine = test.spine()
	test.keys("n")
	test.keys(testRootPassword + "\r")
	spine.root()
	check("help after the password", test, spine.hear(networkNews{ended: true}), consoleNetworkWithPassword)
	test.screen.finished(nil)
	spine.fails = true
	test.keys("n")
	check("su can't start", test, test.keys("x\r"), consoleNetworkWithPassword)

	// Once it has answered, its end is no reason for the terminal.
	test, spine = openedNetwork(t)
	if spine.hear(networkNews{ended: true}) != consoleNothing {
		t.Error("the terminal after the page worked")
	}
	test.shows(networkPageUnfinish)
}

// The list stays usable while it changes.
func TestBoxNetworkMark(t *testing.T) {
	test, spine := openedNetwork(t)
	test.keys("\x1b[A")
	if test.marked() != choiceTerminal {
		t.Fatalf("up from the first: %q", test.marked())
	}
	spine.networks("Mill", "Garden", "Attic")
	if test.marked() != choiceTerminal {
		t.Fatalf("new networks moved the mark to %q", test.marked())
	}
	test.keys("\x1b[B\x1b[B\t")
	if test.marked() != choiceHidden {
		t.Fatal(test.marked())
	}
	test.keys("\t")
	if test.marked() != "Garden" {
		t.Fatalf("back to %q", test.marked())
	}
	spine.networks("Mill")
	if test.marked() != "Mill" {
		t.Fatal(test.marked())
	}
	spine.networks()
	test.keys("\t\t\x1b[B")
	if test.marked() == "" {
		t.Fatal("nothing is marked")
	}
	spine.hear(networkNews{answer: &networkAnswer{Event: "networks", State: "ready", Networks: []wifi.Network{
		{SSID: "Mill", Security: "WPA2"}, {SSID: "Mill", Security: "WPA3"}, {SSID: "Garden", Security: "WPA2"}}}})
	rows := test.screen.page.List.Rows
	if rows[0].Note != "WPA2" || rows[1].Note != "WPA3" || rows[2].Note != "" {
		t.Fatalf("%+v", rows)
	}
}

func TestTypedText(t *testing.T) {
	text := newTypedText(4)
	for _, letter := range "aéxy" {
		text.press(boxKey{letter: letter})
	}
	if text.String() != "aéx" || string(text.bytes()) != "aéx" {
		t.Fatalf("%q", text.String())
	}
	text.press(boxKey{name: keyBackspace})
	letters := text.letters[:cap(text.letters)]
	if text.String() != "aé" || letters[2] != 0 {
		t.Fatal("a letter that was taken back stays")
	}
	text.wipe()
	if letters[0] != 0 || letters[1] != 0 || !text.empty() {
		t.Fatal("it is not wiped")
	}
}

// The program as a process: a shell stands in for su and for Spine.
func startStandIn(t *testing.T, script string, password []byte) (*networkProgram, chan networkNews, *bytes.Buffer) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	news, journal := make(chan networkNews), &bytes.Buffer{}
	command := exec.Command("/bin/sh", "-c", script)
	command.Stderr = journal
	program, err := runNetworkProgram(ctx, command, news, password)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { program.close(); cancel(); <-program.ended })
	return program, news, journal
}

func nextNews(t *testing.T, news chan networkNews) networkNews {
	t.Helper()
	select {
	case next := <-news:
		return next
	case <-time.After(5 * time.Second):
		t.Fatal("no news")
		return networkNews{}
	}
}

func TestNetworkProgram(t *testing.T) {
	password := []byte(testRootPassword)
	program, news, journal := startStandIn(t, `printf 'Password: ' >&2; read -r typed; [ "$typed" = "`+testRootPassword+`" ] || exit 1
echo Last login: today; echo `+networkRootMark+`; echo '{"schema":"youeye.network-screen.v1","radio":true,"new":[1]}'
while read -r line; do printf '{"event":"error","message":"%s"}\n' "$(printf %s "$line" | tr -dc a-z)"; done; echo '{"event":"waiting"}'`, password)
	if !bytes.Equal(password, make([]byte, len(password))) {
		t.Fatalf("the password is still there: %q", password)
	}
	if next := nextNews(t, news); !next.root || next.link != networkLink(program) {
		t.Fatalf("%+v", next)
	}
	if next := nextNews(t, news); next.answer == nil || next.answer.Schema != networkScreenSchema || !next.answer.Radio {
		t.Fatalf("%+v", next)
	}
	program.send(networkRequest{Do: "cable"})
	if next := nextNews(t, news); next.answer == nil || next.answer.Message != "docable" {
		t.Fatalf("%+v", next)
	}
	// What was sent before the close still arrives.
	program.send(networkRequest{Do: "undo"})
	program.close()
	program.send(networkRequest{Do: "keep"})
	program.close()
	if next := nextNews(t, news); next.answer == nil || next.answer.Message != "doundo" {
		t.Fatalf("%+v", next)
	}
	if next := nextNews(t, news); next.answer == nil || next.answer.Event != "waiting" {
		t.Fatalf("%+v", next)
	}
	if next := nextNews(t, news); !next.ended {
		t.Fatalf("%+v", next)
	}
	if strings.Contains(journal.String(), testRootPassword) {
		t.Fatal("the journal holds the password")
	}

	_, news, _ = startStandIn(t, `read -r typed; [ "$typed" = right ] && echo `+networkRootMark, []byte("wrong"))
	if next := nextNews(t, news); !next.ended {
		t.Fatalf("a wrong password: %+v", next)
	}
	_, news, _ = startStandIn(t, `printf 'Manage the network\n\nUsage:\n  youeye network [command]\n'`, nil)
	if next := nextNews(t, news); !next.ended {
		t.Fatalf("a Spine that prints its help: %+v", next)
	}
}

// A program that doesn't end with its input is ended.
func TestNetworkProgramStuck(t *testing.T) {
	program, news, _ := startStandIn(t, `trap '' TERM; while :; do sleep 0.05; done`, nil)
	program.ends = 50 * time.Millisecond
	program.close()
	if next := nextNews(t, news); !next.ended {
		t.Fatalf("%+v", next)
	}
}

func TestNetworkScreenCommand(t *testing.T) {
	command, err := networkScreenAsRoot()
	if err != nil {
		t.Skip(err)
	}
	if command.Path != "/bin/su" || command.SysProcAttr.Credential.Uid == 0 {
		t.Fatalf("%v as %d", command.Args, command.SysProcAttr.Credential.Uid)
	}
	if want := "echo youeye-root; exec /usr/local/bin/youeye network screen"; command.Args[len(command.Args)-1] != want {
		t.Fatalf("%q", command.Args)
	}
}
