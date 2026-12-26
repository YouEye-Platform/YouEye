package installer

import (
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
	"github.com/youeye-platform/YouEye/installer/internal/boxscreen"
)

// The network page of the box's screen (N). It only draws and takes keys: the
// networks, the change and Keep are Spine's (youeye network screen), which the
// page talks to through a networkLink. Where Spine has no such command, and for
// what the page doesn't offer, the text prompts of the terminal are there.

const (
	// networkPageIdle closes the page when nobody presses a key.
	networkPageIdle = 5 * time.Minute
	// networkPageAnswer is how long Spine may take for its first line. Checking
	// the root password comes before that and takes longer when it is wrong.
	networkPageAnswer   = 3 * time.Second
	networkPagePassword = 20 * time.Second

	networkPageBack     = "The previous network is back."
	networkPageUSKeys   = "The keys count as on an English (US) keyboard."
	networkPageUnfinish = "The network setup did not finish. Press N to try again."
	wrongRootPassword   = "That is not the root password."
)

// networkRequest is one line to Spine.
type networkRequest struct {
	Do       string `json:"do"`
	Name     string `json:"name,omitempty"`
	Security string `json:"security,omitempty"`
	Password string `json:"password,omitempty"`
}

// networkAnswer is one line of Spine: the first one (Schema, Radio, Changing)
// or an event. Fields it doesn't know are skipped.
type networkAnswer struct {
	Schema   string `json:"schema"`
	Radio    bool   `json:"radio"`
	Changing bool   `json:"changing"`

	Event             string         `json:"event"`
	State             string         `json:"state"`
	Networks          []wifi.Network `json:"networks"`
	Phase             string         `json:"phase"`
	WiFi              bool           `json:"wifi"`
	Address           string         `json:"address"`
	KeepBy            time.Time      `json:"keep_by"`
	OldSlotNeedsCable bool           `json:"old_slot_needs_cable"`
	Code              string         `json:"code"`
	Message           string         `json:"message"`
}

// networkLink is a running youeye network screen.
type networkLink interface {
	// send hands over a request; it never waits.
	send(networkRequest)
	// close ends the program's input. A change that runs goes on without it.
	close()
}

// networkNews is what a link has to say, in its order.
type networkNews struct {
	link networkLink
	// root: the root password was right.
	root   bool
	answer *networkAnswer
	// ended: the program is gone.
	ended bool
}

// networkOpener starts the program; password is nil where none is asked for,
// and is emptied once it was handed over.
type networkOpener func(password []byte) (networkLink, error)

type networkStep int

const (
	// networkOpening waits for the root password's check or the first line.
	networkOpening networkStep = iota
	networkRoot
	networkList
	networkJoin
	// networkWorking is a change on its way, networkKeep one that waits.
	networkWorking
	networkKeep
)

// typedText is what a person types into a field of the page.
type typedText struct {
	letters []rune
	most    int // bytes
}

func newTypedText(most int) typedText { return typedText{letters: make([]rune, 0, most), most: most} }

func (text *typedText) String() string { return string(text.letters) }

func (text *typedText) empty() bool { return len(text.letters) == 0 }

// bytes is a copy its reader can empty again, unlike a string.
func (text *typedText) bytes() []byte {
	typed := make([]byte, 0, text.most)
	for _, letter := range text.letters {
		typed = utf8.AppendRune(typed, letter)
	}
	return typed
}

// wipe forgets what was typed.
func (text *typedText) wipe() {
	clear(text.letters[:cap(text.letters)])
	text.letters = text.letters[:0]
}

func (text *typedText) press(key boxKey) {
	switch key.name {
	case keyLetter:
		if len(string(text.letters))+utf8.RuneLen(key.letter) <= text.most {
			text.letters = append(text.letters, key.letter)
		}
	case keyBackspace:
		if last := len(text.letters) - 1; last >= 0 {
			text.letters[last] = 0
			text.letters = text.letters[:last]
		}
	}
}

// networkPage is the page while it is open.
type networkPage struct {
	// protected: the root password comes first.
	protected bool
	open      networkOpener
	link      networkLink
	step      networkStep
	// since is when the present wait for the program began.
	since    time.Time
	keyed    time.Time // the last key, or the last change of the page by itself
	accepted bool      // the root password was right, or none was asked for
	ready    bool      // the first line was read

	radio    bool
	networks []wifi.Network
	state    string // the last look's
	looking  bool
	lookNext time.Time
	// marked counts the networks, then the choices; near is the network that
	// was marked last; moved: the person has moved the mark.
	marked, near int
	moved        bool

	problem              string
	chosen               wifi.Network // of the list; empty for a hidden one
	name, password, root typedText
	onName, shown        bool

	// asked says whether this page asked for the change: "wifi" or "cable".
	asked     string
	phase     string
	address   string
	keepBy    time.Time
	needCable bool
	keep      bool // Keep is marked, not Undo

	// The page is over: with a sentence for the main page, or with the text
	// prompts instead.
	closed, terminal bool
	notice           string
	// done: the notice says that all is well.
	done bool
}

func openNetworkPage(protected bool, open networkOpener, now time.Time) *networkPage {
	page := &networkPage{protected: protected, open: open, step: networkRoot, keyed: now,
		name: newTypedText(32), password: newTypedText(63), root: newTypedText(256)}
	if !protected {
		page.begin(nil, now)
	}
	return page
}

// begin starts the program.
func (page *networkPage) begin(password []byte, now time.Time) {
	link, err := page.open(password)
	if err != nil {
		page.close("")
		page.terminal = true
		return
	}
	page.link, page.step, page.since = link, networkOpening, now
	page.accepted, page.ready = !page.protected, false
}

// close ends the page. What was typed is forgotten; a change goes on.
func (page *networkPage) close(notice string) {
	if page.link != nil {
		page.link.close()
		page.link = nil
	}
	page.name.wipe()
	page.password.wipe()
	page.root.wipe()
	page.closed, page.notice = true, notice
}

// changing says whether a change runs or waits for Keep.
func (page *networkPage) changing() bool {
	return page.step == networkWorking || page.step == networkKeep
}

func (page *networkPage) toTerminal() {
	page.close("")
	page.terminal = true
}

// tick does what is due by the clock.
func (page *networkPage) tick(now time.Time) {
	switch {
	case page.closed:
	case page.step == networkOpening:
		limit := networkPageAnswer
		if !page.accepted {
			limit = networkPagePassword
		}
		if now.Sub(page.since) >= limit {
			page.toTerminal()
		}
	case page.changing():
		// The change ends by itself; the page stays to say how.
		page.keyed = now
	case now.Sub(page.keyed) >= networkPageIdle:
		page.close("")
	case page.step == networkList && page.radio && !page.looking && !now.Before(page.lookNext):
		marked, _ := page.markedNetwork()
		page.looking = true
		page.link.send(networkRequest{Do: "scan", Name: marked.SSID, Security: marked.Security})
	}
}

// hear takes news of the program.
func (page *networkPage) hear(news networkNews, now time.Time) {
	if page.closed || news.link != page.link || page.link == nil {
		return // of a program that was let go
	}
	switch {
	case news.ended:
		page.link.close()
		page.link = nil
		switch {
		case !page.accepted:
			page.step, page.problem, page.keyed = networkRoot, wrongRootPassword, now
		case !page.ready:
			page.toTerminal()
		default:
			page.close(networkPageUnfinish)
		}
	case news.root:
		page.accepted, page.since = true, now
	case news.answer != nil && !page.ready:
		if news.answer.Schema != networkScreenSchema {
			page.toTerminal()
			return
		}
		page.accepted, page.ready, page.radio, page.keyed = true, true, news.answer.Radio, now
		page.step = networkList
		if news.answer.Changing {
			page.step = networkWorking
		}
	case news.answer != nil:
		page.answer(*news.answer, now)
	}
}

func (page *networkPage) answer(answer networkAnswer, now time.Time) {
	switch answer.Event {
	case "networks":
		page.looking, page.lookNext, page.state = false, now.Add(wifi.ScanAgain), answer.State
		page.list(answer.Networks)
	case "waiting":
		page.phase = "waiting"
	case "error":
		switch {
		case answer.Code == "nothing_pending" && !page.changing():
			// Keep or Undo came too late; the change's end is on the page.
		case page.phase == "keep" || page.phase == "undo":
			// It could not be done: the change still waits.
			page.step, page.problem = networkKeep, answer.Message
		default:
			page.failed(answer.Message, now)
		}
	case "change":
		page.phase = answer.Phase
		switch answer.Phase {
		case "waiting_keep":
			page.step, page.keep = networkKeep, false
			page.address, page.keepBy, page.needCable = answer.Address, answer.KeepBy, answer.OldSlotNeedsCable
		case "kept":
			page.done = answer.Message == ""
			page.close(valueOr(answer.Message, "The new network is kept."))
		case "undone":
			if answer.Code == "undo_requested" {
				page.done = true
				page.close(networkPageBack)
				return
			}
			page.failed(strings.TrimSpace(answer.Message+" "+networkPageBack), now)
		case "failed":
			page.failed(strings.TrimSpace(answer.Message+" "+networkPageBack), now)
		default:
			page.step, page.address = networkWorking, answer.Address
		}
	}
}

// failed goes back to where the change was asked for, with what was typed.
func (page *networkPage) failed(message string, now time.Time) {
	page.problem, page.phase, page.keyed, page.lookNext, page.looking = message, "", now, now, false
	page.step = networkList
	if page.asked == "wifi" {
		page.step, page.onName = networkJoin, false
	}
}

// The choices under the networks.
const (
	choiceHidden   = "Hidden network…"
	choiceCable    = "Network cable, automatic"
	choiceTerminal = "More in the terminal"
)

func (page *networkPage) choices() []string {
	if page.radio {
		return []string{choiceHidden, choiceCable, choiceTerminal}
	}
	return []string{choiceCable, choiceTerminal}
}

func (page *networkPage) markedNetwork() (wifi.Network, bool) {
	if page.marked < len(page.networks) {
		return page.networks[page.marked], true
	}
	return wifi.Network{}, false
}

// list takes a new list. The mark stays on what it was on; until it was moved
// it goes to the first network once there is one.
func (page *networkPage) list(networks []wifi.Network) {
	before, onNetwork := page.markedNetwork()
	choice := page.marked - len(page.networks)
	page.networks = networks
	switch {
	case !page.moved:
		page.marked = 0
	case onNetwork:
		page.marked = max(0, slices.IndexFunc(networks, before.Same))
	default:
		page.marked = len(networks) + choice
	}
	page.near = min(page.near, max(0, len(networks)-1))
	if _, on := page.markedNetwork(); on {
		page.near = page.marked
	}
}

func (page *networkPage) move(to int) {
	all := len(page.networks) + len(page.choices())
	page.marked, page.moved = (to+all)%all, true
	if network, on := page.markedNetwork(); on {
		page.near = page.marked
		if page.looking {
			// The scan that runs must not drop the network marked now.
			page.link.send(networkRequest{Do: "scan", Name: network.SSID, Security: network.Security})
		}
	}
}

// press takes one key.
func (page *networkPage) press(key boxKey, now time.Time) {
	page.keyed = now
	if key.name == keyEscape {
		page.back()
		return
	}
	switch page.step {
	case networkRoot:
		page.pressRoot(key, now)
	case networkList:
		page.pressList(key)
	case networkJoin:
		page.pressJoin(key)
	case networkKeep:
		switch key.name {
		case keyLeft, keyRight, keyUp, keyDown, keyTab, keyBackTab:
			page.keep = !page.keep
		case keyEnter:
			do := "undo"
			if page.keep {
				do = "keep"
			}
			page.link.send(networkRequest{Do: do})
			page.step, page.phase, page.problem = networkWorking, do, ""
		}
	}
}

// back is Esc: a step back, or out of the page.
func (page *networkPage) back() {
	switch page.step {
	case networkJoin:
		page.password.wipe()
		page.problem, page.asked, page.step = "", "", networkList
	case networkWorking:
		switch page.phase {
		case "waiting":
			// Nothing has started, and nothing will.
			page.close("")
		case "", "keep", "undo":
			page.close("Press N to see how the network change went.")
		default:
			page.close("The network is still changing. Press N to see how it goes.")
		}
	default:
		page.close("")
	}
}

func (page *networkPage) pressRoot(key boxKey, now time.Time) {
	switch key.name {
	case keyTab:
		page.shown = !page.shown
	case keyEnter:
		if page.root.empty() {
			page.problem = "Enter the root password."
			return
		}
		password := page.root.bytes()
		page.root.wipe()
		page.problem, page.shown = "", false
		page.begin(password, now)
	default:
		page.root.press(key)
	}
}

func (page *networkPage) pressList(key boxKey) {
	switch key.name {
	case keyUp:
		page.move(page.marked - 1)
	case keyDown:
		page.move(page.marked + 1)
	case keyTab, keyBackTab:
		// Over the rest of a long list, and back to where it was.
		if _, on := page.markedNetwork(); on {
			page.move(len(page.networks))
		} else {
			page.move(page.near)
		}
	case keyEnter:
		if network, ok := page.markedNetwork(); ok {
			page.join(network)
			return
		}
		switch page.choices()[page.marked-len(page.networks)] {
		case choiceHidden:
			page.join(wifi.Network{})
		case choiceCable:
			page.start("cable", networkRequest{Do: "cable"})
		case choiceTerminal:
			page.toTerminal()
		}
	}
}

// join opens the page for a network's password, and for its name when it is a
// hidden one.
func (page *networkPage) join(network wifi.Network) {
	page.chosen, page.onName = network, network.SSID == ""
	if network.SSID != "" {
		page.name.wipe()
	}
	page.password.wipe()
	page.step, page.problem, page.shown = networkJoin, "", false
}

// nameProblem is what is wrong with the name of a hidden network.
func (page *networkPage) nameProblem() string {
	if page.hidden() {
		if err := (wifi.Credentials{SSID: page.name.String(), Password: "any password"}).Validate(); err != nil {
			return err.Error()
		}
	}
	return ""
}

func (page *networkPage) hidden() bool { return page.chosen.SSID == "" }

func (page *networkPage) pressJoin(key boxKey) {
	switch key.name {
	case keyTab:
		page.shown = !page.shown
	case keyUp, keyDown, keyBackTab:
		page.onName = page.hidden() && !page.onName
	case keyEnter:
		if problem := page.nameProblem(); problem != "" {
			page.onName, page.problem = true, problem
			return
		}
		if page.onName && page.password.empty() {
			page.onName, page.problem = false, ""
			return
		}
		credentials := wifi.Credentials{SSID: page.chosen.SSID, Security: page.chosen.Security, Password: page.password.String()}
		if page.hidden() {
			credentials.SSID = page.name.String()
		}
		if err := credentials.Validate(); err != nil {
			page.problem = err.Error()
			return
		}
		page.start("wifi", networkRequest{Do: "wifi", Name: credentials.SSID, Security: credentials.Security, Password: credentials.Password})
	default:
		if page.onName {
			page.name.press(key)
		} else {
			page.password.press(key)
		}
	}
}

// start asks for a change.
func (page *networkPage) start(asked string, request networkRequest) {
	page.asked, page.problem, page.phase, page.address = asked, "", "", ""
	page.step = networkWorking
	page.link.send(request)
}

// page is what the screen shows.
func (page *networkPage) page(version string, now time.Time) boxscreen.Page {
	shown := boxscreen.Page{Title: "Network", Version: version, Working: true}
	key := func(name, does string) { shown.Keys = append(shown.Keys, boxscreen.Key{Key: name, Does: does}) }
	password := func(label string, text *typedText, focused bool) {
		field := boxscreen.Field{Label: label, Text: text.String(), Hidden: !page.shown, Focused: focused}
		if field.Hidden {
			field.Text = strings.Repeat("*", len(text.letters))
		}
		shown.Fields = append(shown.Fields, field)
	}
	tab := "show the password"
	if page.shown {
		tab = "hide the password"
	}
	switch page.step {
	case networkOpening:
		shown.Status, shown.Tone, shown.Heading = "One moment", boxscreen.ToneWork, "Opening the network setup"
		if !page.accepted {
			shown.Heading = "Checking the root password"
		}
		key("Esc", "close")
	case networkRoot:
		shown.Heading, shown.Problem = "Enter the root password", page.problem
		shown.Body = []string{"It protects this box's network. " + networkPageUSKeys}
		password("Root password", &page.root, true)
		key("Enter", "go on")
		key("Tab", tab)
		key("Esc", "close")
	case networkList:
		page.showList(&shown)
		key("↑ ↓", "move")
		key("Enter", "choose")
		if len(page.networks) > 0 {
			key("Tab", "other choices")
		}
		key("Esc", "close")
	case networkJoin:
		shown.Heading, shown.Body, shown.Problem = "Join "+page.chosen.SSID, []string{networkPageUSKeys}, page.problem
		if page.hidden() {
			shown.Heading = "Join a hidden network"
			shown.Fields = []boxscreen.Field{{Label: "Network name", Text: page.name.String(), Focused: page.onName}}
			key("↑ ↓", "other line")
		}
		password("Wi-Fi password", &page.password, !page.onName)
		if page.onName && page.password.empty() {
			key("Enter", "go on")
		} else {
			key("Enter", "join")
		}
		key("Tab", tab)
		key("Esc", "back")
	case networkWorking:
		page.showWork(&shown)
		key("Esc", "close")
	case networkKeep:
		shown.Heading = "The box now uses " + valueOr(page.address, "the new network")
		shown.Body = []string{"Keep the new network? Without an answer the previous one comes back in " + timeLeft(page.keepBy, now) + "."}
		if page.needCable {
			shown.Body = append(shown.Body, "Keep a network cable at hand: the box's other System version can't use Wi-Fi yet.")
		}
		if page.problem != "" {
			shown.Status, shown.Tone = page.problem, boxscreen.ToneBad
		}
		shown.Buttons, shown.Marked = []string{"Keep", "Undo"}, 1
		does := "undo"
		if page.keep {
			shown.Marked, does = 0, "keep"
		}
		key("← →", "move")
		key("Enter", does)
		key("Esc", "decide later")
	}
	return shown
}

func (page *networkPage) showList(shown *boxscreen.Page) {
	list := &boxscreen.List{Choices: page.choices(), Marked: page.marked, Near: page.near}
	shown.List, shown.Body = list, []string{"Choose how the box connects."}
	if !page.radio {
		shown.Body = []string{"The box has no Wi-Fi adapter. Connect it with a network cable."}
	} else {
		list.Empty = lookingText(page.state, len(page.networks))
	}
	if page.problem != "" {
		shown.Body, shown.Status, shown.Tone = nil, page.problem, boxscreen.ToneBad
	}
	named := map[string]int{}
	for _, network := range page.networks {
		named[network.SSID]++
	}
	for _, network := range page.networks {
		row := boxscreen.Row{Name: network.SSID, Locked: true, Signal: map[string]int{"weak": 1, "good": 2, "strong": 3}[wifiStrength(network.Signal)]}
		if named[network.SSID] > 1 {
			row.Note = network.Security
		}
		list.Rows = append(list.Rows, row)
	}
}

func (page *networkPage) showWork(shown *boxscreen.Page) {
	shown.Status, shown.Tone = "Checking the new network", boxscreen.ToneWork
	shown.Heading, shown.Body = "Changing the network", []string{"This can take a few minutes."}
	switch page.asked {
	case "wifi":
		shown.Heading = "Joining " + page.chosen.SSID
		if page.hidden() {
			shown.Heading = "Joining " + page.name.String()
		}
	case "cable":
		shown.Heading = "Connecting with the network cable"
	}
	switch page.phase {
	case "waiting":
		shown.Status = "One moment: the box is checking its connection"
		shown.Body = []string{"The change starts right after that."}
	case "moving":
		shown.Status = "The new network works"
		shown.Body = []string{"Moving the box's services to " + valueOr(page.address, "the new address") + ". This can take a few minutes."}
	case "undo", "undoing":
		shown.Status, shown.Heading = "One moment", "Putting the previous network back"
	case "keep":
		shown.Status, shown.Heading, shown.Body = "One moment", "Keeping the new network", nil
	}
}
