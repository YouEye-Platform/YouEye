package installer

import (
	"strings"
	"testing"
	"time"
)

var boxKeyNames = map[boxKeyName]string{keyUp: "up", keyDown: "down", keyLeft: "left", keyRight: "right", keyTab: "tab",
	keyBackTab: "backtab", keyEnter: "enter", keyEscape: "esc", keyBackspace: "back"}

func boxKeyText(keys []boxKey) string {
	var names []string
	for _, key := range keys {
		if key.name == keyLetter {
			names = append(names, string(key.letter))
		} else {
			names = append(names, "<"+boxKeyNames[key.name]+">")
		}
	}
	return strings.Join(names, "")
}

// Every key, whole and cut at every byte into two reads.
func TestBoxScreenReadsKeys(t *testing.T) {
	for typed, want := range map[string]string{
		"\x1b[A\x1b[B\x1b[C\x1b[D": "<up><down><right><left>",
		"\x1bOA\x1bOB":             "<up><down>",
		"\t\x1b[Z\r\n\x7f\b":       "<tab><backtab><enter><enter><back><back>",
		"nS 1":                     "nS 1",
		"Gärten Дом 我 €":           "Gärten Дом 我 €",
		"\x1b\x1b[A":               "<esc><up>",
		// F1, F5, F6, Delete, Home, Alt+x, Ctrl+C, Ctrl+Up: nothing, and
		// nothing of them is typed.
		"a\x1b[[A\x1b[[E\x1b[17~\x1b[3~\x1b[1~\x1bx\x03\x1b[1;5Ab": "ab",
		"a pasted p4ss|word\r": "a pasted p4ss|word<enter>",
		"\xff\xfe":             "",
	} {
		now := time.Unix(0, 0)
		for cut := range len(typed) {
			var keys boxKeys
			got := keys.read(typed[:cut], now)
			got = append(got, keys.read(typed[cut:], now.Add(boxKeyLate/2))...)
			if boxKeyText(got) != want || keys.waiting() {
				t.Errorf("%q cut at %d: %s, want %s (rest %q)", typed, cut, boxKeyText(got), want, keys.rest)
			}
		}
	}
}

// Esc by itself has no end: it counts once nothing follows.
func TestBoxScreenReadsEscape(t *testing.T) {
	now := time.Unix(0, 0)
	var keys boxKeys
	if got := keys.read("\x1b", now); len(got) != 0 || !keys.waiting() {
		t.Fatalf("too early: %s", boxKeyText(got))
	}
	if got := keys.late(now.Add(boxKeyLate / 2)); len(got) != 0 {
		t.Fatalf("too early: %s", boxKeyText(got))
	}
	if got := keys.late(now.Add(boxKeyLate)); boxKeyText(got) != "<esc>" || keys.waiting() {
		t.Fatalf("Esc: %s", boxKeyText(got))
	}
	// The next key comes late and is read before anyone looked.
	keys.read("\x1b", now)
	if got := keys.read("[A", now.Add(time.Second)); boxKeyText(got) != "<esc>[A" {
		t.Fatalf("Esc, then letters: %s", boxKeyText(got))
	}
	// A cut-off key is no Esc.
	keys = boxKeys{}
	keys.read("\x1b[", now)
	if got := keys.late(now.Add(time.Second)); len(got) != 0 || keys.waiting() {
		t.Fatalf("half a key: %s", boxKeyText(got))
	}
}
