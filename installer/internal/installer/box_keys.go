package installer

import (
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// boxKey is one key on the box's screen: a letter, or one of the names below.
type boxKey struct {
	name   boxKeyName
	letter rune // with keyLetter
}

type boxKeyName int

const (
	keyLetter boxKeyName = iota
	keyUp
	keyDown
	keyLeft
	keyRight
	keyTab
	keyBackTab
	keyEnter
	keyEscape
	keyBackspace
)

// boxKeyLate is how long the rest of a key's bytes may take: a key like an
// arrow is several bytes, and they may arrive in two reads. An Esc that nothing
// follows is the Esc key.
const boxKeyLate = 100 * time.Millisecond

// boxKeys makes keys of what the terminal sends.
type boxKeys struct {
	rest  string // the beginning of a key
	since time.Time
}

// read takes what was read and returns the keys that are complete.
func (keys *boxKeys) read(text string, now time.Time) []boxKey {
	complete := keys.late(now)
	keys.rest, keys.since = keys.rest+text, now
	for keys.rest != "" {
		key, length := nextBoxKey(keys.rest)
		if length == 0 {
			break
		}
		keys.rest = keys.rest[length:]
		if key != nil {
			complete = append(complete, *key)
		}
	}
	return complete
}

// late gives up waiting for the rest of a key.
func (keys *boxKeys) late(now time.Time) []boxKey {
	if keys.rest == "" || now.Sub(keys.since) < boxKeyLate {
		return nil
	}
	alone := keys.rest == "\x1b"
	keys.rest = ""
	if alone {
		return []boxKey{{name: keyEscape}}
	}
	return nil
}

func (keys *boxKeys) waiting() bool { return keys.rest != "" }

// nextBoxKey reads one key from the beginning of text: its length is 0 when
// the rest is missing, and key nil for one that means nothing here.
func nextBoxKey(text string) (key *boxKey, length int) {
	named := func(name boxKeyName, length int) (*boxKey, int) { return &boxKey{name: name}, length }
	switch text[0] {
	case '\r', '\n':
		return named(keyEnter, 1)
	case '\t':
		return named(keyTab, 1)
	case 0x7f, '\b':
		return named(keyBackspace, 1)
	case 0x1b:
		return nextBoxSequence(text)
	}
	if !utf8.FullRuneInString(text) {
		return nil, 0
	}
	letter, length := utf8.DecodeRuneInString(text)
	if letter == utf8.RuneError || !unicode.IsPrint(letter) {
		return nil, length
	}
	return &boxKey{letter: letter}, length
}

func nextBoxSequence(text string) (*boxKey, int) {
	arrows := map[byte]boxKeyName{'A': keyUp, 'B': keyDown, 'C': keyRight, 'D': keyLeft, 'Z': keyBackTab}
	if len(text) == 1 {
		return nil, 0
	}
	switch text[1] {
	case 0x1b:
		// Two keys: this Esc, and what follows.
		return &boxKey{name: keyEscape}, 1
	case 'O':
		if len(text) == 2 {
			return nil, 0
		}
		if name, ok := arrows[text[2]]; ok {
			return &boxKey{name: name}, 3
		}
		return nil, 3
	case '[':
		if strings.HasPrefix(text, "\x1b[[") {
			// F1 to F5 on a Linux console.
			if len(text) == 3 {
				return nil, 0
			}
			return nil, 4
		}
		for index := 2; index < len(text); index++ {
			if end := text[index]; end >= 0x40 && end <= 0x7e {
				if name, ok := arrows[end]; ok && index == 2 {
					return &boxKey{name: name}, 3
				}
				return nil, index + 1
			}
		}
		return nil, 0
	}
	// Alt with a key.
	_, length := utf8.DecodeRuneInString(text[1:])
	return nil, 1 + length
}
