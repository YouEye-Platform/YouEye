package drive

import (
	"encoding/json"
	"errors"
	"os"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

// The one SMB share is named after the box, so a computer shows "smith-home", not a word everyone's box has.

// defaultShare is its name when the box has none that can be a share's.
const defaultShare = "Drive"

// shareNameMax is the longest share name Windows takes, in characters.
const shareNameMax = 80

// boxShareName is the box's name as a share: letters of any script (with their marks), digits, "-" and "_"; what is
// between them is one "-". "Drive" when nothing is left, or when the name is one SMB or Drive keeps.
func boxShareName(name string) string {
	var b strings.Builder
	gap := false
	n := 0
	for _, r := range boxName(name) {
		if r == utf8.RuneError || !unicode.IsLetter(r) && !unicode.IsMark(r) && !unicode.IsDigit(r) && r != '-' && r != '_' {
			// An apostrophe is no gap ("Anna's" is "Annas").
			gap = gap || r != '\'' && r != '’'
			continue
		}
		if gap && n > 0 {
			b.WriteByte('-')
			n++
		}
		gap = false
		if n >= shareNameMax {
			break
		}
		b.WriteRune(r)
		n++
	}
	share := strings.Trim(b.String(), "-_")
	if share == "" || reservedShare(share) {
		return defaultShare
	}
	return share
}

// reservedShare is a name that is SMB's own or one of Drive's other shares, in any case.
func reservedShare(name string) bool {
	name = strings.ToLower(name)
	if name == "pipe" || name == "mailslot" {
		return true // (Windows' own)
	}
	return shareName(name) != name || name == AppsRoot || name == AppsRootTaken
}

// shareNames are the box's share now, and the one it had before the box was renamed: a computer that connected under
// the old name goes on (the share is there, unlisted).
type shareNames struct {
	Schema   string `json:"schema"`
	Name     string `json:"name"`
	Previous string `json:"previous,omitempty"`
}

const shareNamesSchema = "youeye.drive.share.v1"

// readShareNames reads the names kept beside the device store; none when there are none or they can't be read.
func readShareNames(file string) shareNames {
	var s shareNames
	f, err := os.OpenFile(file, os.O_RDONLY|unix.O_NOFOLLOW, 0)
	if err != nil {
		return s
	}
	defer f.Close()
	if json.NewDecoder(f).Decode(&s) != nil || s.Schema != shareNamesSchema || s.Name != boxShareName(s.Name) ||
		s.Previous != "" && s.Previous != boxShareName(s.Previous) {
		return shareNames{}
	}
	return s
}

// boxShares is the share's names for a config: the box's, and the one before. A config without the pages' part does not
// say the box's name (its domain is being changed, say): the share keeps the one it has.
func boxShares(file string, c *Config) (shareNames, error) {
	s := readShareNames(file)
	name := s.Name
	if c.Web != nil || name == "" {
		name = defaultShare
		if c.Web != nil {
			name = boxShareName(c.Web.SiteName)
		}
	}
	if s.Name == name {
		return s, nil
	}
	next := shareNames{Schema: shareNamesSchema, Name: name, Previous: s.Name}
	// (Samba takes a name in any case: one that differs only in that is no other name.)
	if strings.EqualFold(next.Previous, name) {
		next.Previous = s.Previous
	}
	if strings.EqualFold(next.Previous, name) {
		next.Previous = ""
	}
	raw, err := json.Marshal(next)
	if err != nil {
		return next, err
	}
	if err := writeFileSync(file, append(raw, '\n'), 0o600); err != nil {
		return next, errors.Join(errors.New("the share's name could not be kept"), err)
	}
	return next, nil
}

// shareName is the SMB share a computer connects to: the box's, or the Home alone while the views can't be mounted.
func (d *Drive) shareName() string {
	if s := d.share.Load(); s != nil && *s != "" {
		return *s
	}
	return "home"
}
