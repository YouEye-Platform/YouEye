package supportreport

import (
	"net"
	"regexp"
	"strings"
)

// The free-text shapes that hold a secret or a person without a word the other filters look for: SSH public
// keys, pass=/pwd= values, secret options in argv, cookie values, usernames typed at a sign-in, disk serials.

var sshKeyHints = []string{"ssh-", "ecdsa-sha2-"}

// An OpenSSH public key: its type, its base64 blob and the comment that follows to the end of the line or the
// closing quote ("carol@laptop", "Carol's phone").
var sshKeyRe = regexp.MustCompile(`\b((?:sk-)?(?:ssh-(?:rsa|ed25519|dss)|ecdsa-sha2-nistp(?:256|384|521))(?:@openssh\.com)?)([ \t]+)([A-Za-z0-9+/]{32,}={0,3})([^"\n\r]*)`)

// sshKeys hashes a public key's blob (a public key names its owner as surely as a username: code hosts publish them
// per user) and its comment, keeping the key type.
func (r *Redactor) sshKeys(s string) string {
	return sshKeyRe.ReplaceAllStringFunc(s, func(m string) string {
		sub := sshKeyRe.FindStringSubmatch(m)
		r.count("ssh_key")
		out := sub[1] + sub[2] + r.Hash("ssh-key", sub[3])
		rest := sub[4]
		comment := strings.TrimSpace(rest)
		if comment == "" {
			return out + rest
		}
		lead := rest[:strings.Index(rest, comment)]
		trail := rest[len(lead)+len(comment):]
		return out + lead + r.Hash("key-comment", comment) + trail
	})
}

// valueSpan is where a secret value lies in a line: s[start:end]; quoted when it ran to a closing quote.
type valueSpan struct {
	start, end int
	quoted     bool
}

// Header names whose value is a list of cookies (Cookie: a=b; c=d): cookieValues reads it cookie by cookie.
var cookieHeaderNames = map[string]bool{"cookie": true, "cookies": true, "set-cookie": true}

// secretKVSpans finds the values of the names that say they are a secret (password=…, "client_secret": "…",
// \"passphrase\":\"…\"). A value an earlier filter removed whole stays as it is.
func secretKVSpans(s string) []valueSpan {
	var out []valueSpan
	pos := 0
	qc := &quoteCounter{s: s}
	for _, m := range secretKVRe.FindAllStringSubmatchIndex(s, -1) {
		if m[0] < pos {
			continue // inside the value before
		}
		sepStart, sepEnd := m[4], m[5]
		// A Cookie header's quoted value holds cookies and their attributes, which cookieValues reads one by one: here
		// only the first cookie goes, the value a bare Cookie: abcdef… is.
		bare := cookieHeaderNames[strings.ToLower(s[m[2]:m[3]])]
		start, end, quoted := secretValueEnd(s, sepEnd, s[sepStart:sepEnd], bare, qc)
		if end > start && !isPlaceholder(s[start:end]) {
			out = append(out, valueSpan{start, end, quoted})
			pos = end
		}
	}
	return out
}

// passKVSpans finds the values of a pass or pwd name (pass=, "adminPass":, DB_PWD=): the word must stand alone or
// follow a separator or a camelCase boundary, so bypass= and compass: stay.
func passKVSpans(s string) []valueSpan {
	var out []valueSpan
	pos := 0
	qc := &quoteCounter{s: s}
	for _, m := range passKVRe.FindAllStringSubmatchIndex(s, -1) {
		if m[4] < pos {
			continue
		}
		prefix, word := s[m[4]:m[5]], s[m[6]:m[7]]
		sepStart, sepEnd := m[8], m[9]
		start, end, quoted := secretValueEnd(s, sepEnd, s[sepStart:sepEnd], false, qc)
		value := s[start:end]
		ok := prefix == "" || strings.ContainsAny(prefix[len(prefix)-1:], "_.-") ||
			(word[0] >= 'A' && word[0] <= 'Z' && word[1] >= 'a' && prefix[len(prefix)-1] >= 'a' && prefix[len(prefix)-1] <= 'z')
		// PWD=/root in sudo's lines is a working directory.
		if !ok || value == "" || isPlaceholder(value) || (strings.EqualFold(word, "pwd") && strings.HasPrefix(value, "/")) {
			continue
		}
		out = append(out, valueSpan{start, end, quoted})
		pos = end
	}
	return out
}

// isPlaceholder says whether v is one whole <removed:…> an earlier filter left. A value that only starts with one
// (sk-… second third) still goes.
func isPlaceholder(v string) bool {
	return strings.HasPrefix(v, "<removed:") && strings.IndexByte(v, '>') == len(v)-1
}

func quotedOnly(spans []valueSpan) []valueSpan {
	out := spans[:0:0]
	for _, sp := range spans {
		if sp.quoted {
			out = append(out, sp)
		}
	}
	return out
}

// secretValueEnd returns where the value after the separator sep (s[i] on) starts and ends, and whether it was
// quoted. After an opening quote
// (sep ends in ", ' or an escaped \") the value runs to the matching closing quote, spaces included
// ("passphrase":"one two three"), or to the end of the line when the line was cut before it. A bare value
// ends at a space, a quote, a delimiter or an escaped newline or tab; a bare name= followed by an opening quote
// (a="q1" in a cookie) takes the quoted value along. bare reads a quoted value as a bare one.
func secretValueEnd(s string, i int, sep string, bare bool, qc *quoteCounter) (start, end int, quoted bool) {
	// The separator's last \\* may have taken the start of an escaped quote that opens the value ("secret":"\"a b\""):
	// it belongs to the value.
	if t := len(trailingBackslashes(sep)); t > 0 && t < len(sep) {
		sep, i = sep[:len(sep)-t], i-t
	}
	if q := sep[len(sep)-1]; !bare && (q == '"' || q == '\'') {
		k := len(trailingBackslashes(sep[:len(sep)-1]))
		closes := qc.closesText(i-1, k)
		// A value that starts with a space or a backslash (" hunter two", "\"a b\" c") after stray quotes in prose:
		// the quote reads as closing and the bare value as empty, so the quoted reading wins when a closing quote
		// follows. Only a quote followed by the text's own delimiters (",", "}, ", ) stays a closing one.
		if !closes || !endsQuotedText(s, i) {
			if end, _, found := closingQuote(s, i, q, k); !closes || found {
				return i, end, true
			}
		}
	}
	j := i
	for j < len(s) && strings.IndexByte(" \t\n\f\r\"'&,;)}]", s[j]) < 0 {
		if s[j] == '\\' && j+1 < len(s) && strings.IndexByte("nrt", s[j+1]) >= 0 {
			break
		}
		j++
	}
	// An escaped closing quote (access_token=x\") leaves its backslashes after the value.
	j -= len(trailingBackslashes(s[i:j]))
	if j > i && s[j-1] == '=' {
		k := 0
		for j+k < len(s) && s[j+k] == '\\' {
			k++
		}
		if j+k < len(s) && s[j+k] == '"' && !qc.closesText(j+k, k) {
			if _, after, found := closingQuote(s, j+k+1, '"', k); found {
				return i, after, true
			}
		}
	}
	return i, j, false
}

// endsQuotedText says whether what starts at s[i], right after a quote, is what follows the end of quoted text: the
// line's end, spaces before the line's end or a name= (logfmt), or a delimiter (, ; & ) } ]) followed by the line's
// end, a quote, a backslash, a space or another delimiter ({"msg":"api_key=","level":…}).
func endsQuotedText(s string, i int) bool {
	if i >= len(s) || s[i] == '\r' || s[i] == '\n' {
		return true
	}
	if s[i] == ' ' || s[i] == '\t' {
		// Spaces, then the line's end or the next logfmt field (msg="missing token=" path="/x").
		j := i
		for j < len(s) && (s[j] == ' ' || s[j] == '\t') {
			j++
		}
		w := j
		for w < len(s) && (isWordByte(s[w]) || s[w] == '.' || s[w] == '-') {
			w++
		}
		return j >= len(s) || s[j] == '\r' || s[j] == '\n' || (w > j && w < len(s) && s[w] == '=')
	}
	if strings.IndexByte(",;&)}]", s[i]) < 0 {
		return false
	}
	return i+1 >= len(s) || strings.IndexByte(" \t\r\n\"'\\,;&)}]", s[i+1]) >= 0
}

// isQuote says whether s[j] is a quote of its kind at the level k: behind exactly k backslashes, or, at the level
// with none, behind an even number (\\" is an escaped backslash and a quote).
func isQuote(s string, j, k int) bool {
	n := 0
	for j-n-1 >= 0 && s[j-n-1] == '\\' {
		n++
	}
	return (k == 0 && n%2 == 0) || (k > 0 && n == k)
}

// quoteCounter counts the quotes of each kind and level before a place in s, carrying on from the last place it was
// asked about, so the spans of one line cost one pass.
type quoteCounter struct {
	s    string
	seen map[[2]int][2]int // {quote, level} -> {counted up to, count}
}

// closesText says whether the quote at s[at], behind k backslashes, closes text the line quotes around the secret's
// name rather than opening its value (msg="empty token=" user=…, {"msg":"api_key=","level":…}): an odd number of
// the same quotes at the same level stand before it, and what follows it ends a value (a space, a delimiter, the
// line's end). A value right after the quote (O'Neil … secret='a b') is always opened: a stray quote in prose
// before a secret must not make its value bare.
func (qc *quoteCounter) closesText(at, k int) bool {
	s := qc.s
	if next := at + 1; next < len(s) && strings.IndexByte(" \t\r\n,;&)}]\\", s[next]) < 0 {
		return false
	}
	if qc.seen == nil {
		qc.seen = map[[2]int][2]int{}
	}
	key := [2]int{int(s[at]), k}
	st := qc.seen[key]
	if at < st[0] {
		st = [2]int{}
	}
	for j := st[0]; j < at; j++ {
		if s[j] == s[at] && isQuote(s, j, k) {
			st[1]++
		}
	}
	qc.seen[key] = [2]int{at, st[1]}
	return st[1]%2 == 1
}

// closingQuote returns where the quoted value that starts at s[i] ends (the start of its closing quote, with the k
// backslashes that escape it) and the end of the closing quote. Inside a quote with no backslash a quote behind an
// odd number of backslashes is part of the value; inside \" only another \" closes it; a shell's escaped quote between
// two single-quoted parts goes on with the value. With no closing quote on the line both are the line's end.
func closingQuote(s string, i int, q byte, k int) (end, after int, found bool) {
	for j := i; j < len(s); j++ {
		if s[j] != q {
			continue
		}
		n := 0
		for j-n-1 >= i && s[j-n-1] == '\\' {
			n++
		}
		if (k == 0 && n%2 == 0) || (k > 0 && n == k) {
			if q == '\'' && k == 0 && strings.HasPrefix(s[j+1:], `\''`) {
				j += 3 // 'it'\''s': the quote ends, an escaped quote, the quote goes on
				continue
			}
			return j - k, j + 1, true
		}
	}
	end = max(len(strings.TrimRight(s, "\r\n")), i)
	return end, end, false
}

// removeValues replaces each span's value with <removed:secret>.
func (r *Redactor) removeValues(s string, spans []valueSpan) string {
	if len(spans) == 0 {
		return s
	}
	var b strings.Builder
	last := 0
	for _, sp := range spans {
		if sp.start < last {
			continue
		}
		b.WriteString(s[last:sp.start])
		b.WriteString("<removed:secret>")
		last = sp.end
		r.count("secret_value")
	}
	b.WriteString(s[last:])
	return b.String()
}

// argvSecrets removes the value given to a secret option as the next argument (--password hunter2, -pass x); flags
// that only say there is no password (--disabled-password, --no-password) and options such as --bypass keep theirs.
func (r *Redactor) argvSecrets(s string) string {
	return argvSecretRe.ReplaceAllStringFunc(s, func(m string) string {
		sub := argvSecretRe.FindStringSubmatch(m)
		prefix := strings.ToLower(sub[3])
		if (prefix != "" && !strings.HasSuffix(prefix, "-")) || strings.HasPrefix(prefix, "no-") ||
			strings.HasPrefix(prefix, "disable") || strings.HasPrefix(prefix, "ask-") || strings.HasPrefix(sub[6], "<") {
			return m
		}
		r.count("secret_value")
		return sub[1] + sub[2] + sub[3] + sub[4] + sub[5] + "<removed:secret>"
	})
}

// Cookie attributes: what a Set-Cookie line says about a cookie, never a value of one.
var cookieAttributes = map[string]bool{"path": true, "domain": true, "expires": true, "max-age": true, "samesite": true,
	"secure": true, "httponly": true, "priority": true, "partitioned": true, "version": true, "comment": true}

func cookieNameByte(c byte) bool {
	return isWordByte(c) || c == '-' || c == '.' || c == '$'
}

// cookieValues removes the values of a Cookie or Set-Cookie header written into a line (Cookie: a=b; youeye_session=…,
// set-cookie youeye_session=…; Path=/), whatever the cookies are called; the attributes (Path=, Max-Age=) stay.
func (r *Redactor) cookieValues(s string) string {
	lower := strings.ToLower(s)
	var b strings.Builder
	last := 0
	for from := 0; ; {
		at := strings.Index(lower[from:], "cookie")
		if at < 0 {
			break
		}
		i := from + at + len("cookie")
		from = i
		// The header's name may be plural, quoted (also with escaped quotes) and followed by ':', its value a JSON
		// list (cookie: a=b, "Set-Cookie":"a=b", \"cookie\":\"a=b\", "Cookie":["a=b"], map[Cookie:[a=b]]).
		for i < len(s) && strings.IndexByte(`s"'\ `+"\t", s[i]) >= 0 {
			i++
		}
		if i < len(s) && s[i] == ':' {
			i++
		}
		list := false
		for i < len(s) && strings.IndexByte(`"'\[ `+"\t", s[i]) >= 0 {
			list = list || s[i] == '['
			i++
		}
		// Between two cookies: "; " in one header; in a list (a JSON header map, Go's map[Set-Cookie:[…]]) also the
		// quotes, backslashes and commas between its elements, up to the list's ']' or, in a line cut before it, the
		// line's end.
		sep := "; \t,"
		if list {
			sep = "; \t,\"'\\"
		}
		for i < len(s) {
			if list && s[i] == ']' {
				break
			}
			if s[i] == '<' {
				// A value an earlier filter already removed (cookie: <removed:secret>; next=…).
				k := strings.IndexByte(s[i:], '>')
				if k < 0 {
					break
				}
				i += k + 1
				for i < len(s) && strings.IndexByte(sep, s[i]) >= 0 {
					i++
				}
				continue
			}
			start := i
			for i < len(s) && cookieNameByte(s[i]) {
				i++
			}
			name := strings.ToLower(s[start:i])
			if name == "" {
				if !list || s[i] == '\n' {
					break
				}
				i++ // inside a list: a character no cookie starts with (the ':' of an Expires time)
				continue
			}
			if i >= len(s) || s[i] != '=' {
				// A word that is no cookie ends the header, but not a list: an Expires date ("Wed, 21 Oct 2026 …")
				// sits between two of its cookies.
				if !cookieAttributes[name] && !list {
					i = start // the word may name the next cookie header (Cookie: a=b; Cookie: c=d)
					break
				}
			} else {
				i++
				// A quoted value (a="q1", a=\"q1\" inside a JSON string) keeps its quotes and loses what is between.
				k := 0
				for i+k < len(s) && s[i+k] == '\\' {
					k++
				}
				// Its value runs to the matching quote at the same level, spaces and commas included (a="x y"), or to the
				// line's end when the line was cut; a quote that only closes the text around (msg="set cookie a=" …)
				// opens no value.
				quoted := i+k < len(s) && s[i+k] == '"' && !endsQuotedText(s, i+k+1)
				vs, after := i, i
				if quoted {
					vs = i + k + 1
					i, after, _ = closingQuote(s, vs, '"', k)
				} else {
					for i < len(s) && strings.IndexByte(" \t\r\n;,\"'\\]", s[i]) < 0 {
						i++
					}
					after = i
				}
				if !cookieAttributes[name] && i > vs && s[vs] != '<' {
					b.WriteString(s[last:vs])
					b.WriteString("<removed:cookie>")
					last = i
					r.count("cookie")
				}
				i = after // past the closing quote, which is no separator in one header
			}
			for i < len(s) && strings.IndexByte(sep, s[i]) >= 0 {
				i++
			}
		}
		from = max(from, i)
	}
	if last == 0 {
		return s
	}
	b.WriteString(s[last:])
	return b.String()
}

var (
	userHints       = []string{"user", "admin", "for '", "successful for", "login: ", "logname=", " by "}
	userKVHints     = []string{"user=", "username=", "user_name="}
	quotedUserHints = []string{`user "`, `user '`, `admin "`, `admin '`, `successful for "`, `login: "`, `user \`, `admin \`, `for \`, `login: \`}
	byUserTags      = []string{"[Pi-Hole] ", "[Route] ", "[Domain] ", "[Market] ", "[UI] ", "[Incus] "}
)

var (
	// PAM's user=, ruser= and logname= hold what was typed at a sign-in: hashed whether or not it is an account.
	pamUserRe = regexp.MustCompile(`\b(r?user|logname|rhost)=([^\s;,()]+)`)
	// user= and username= elsewhere ([SSO] callback: user=…): hashed unless a system word (user=root, user=youeye).
	userKVRe = regexp.MustCompile(`(?i)(^|[\s,;(\[{])(r?user|user_?name)=([^\s;,&"'()<>]+)`)
	// Control Panel lines before 0.6.21 (Successful login for user "carol", User "carol" logged out, Admin "carol",
	// SSO login successful for "carol"), the dashboard's SSO login: "carol" and login(1)'s FOR 'carol'.
	// The quotes may be escaped (a line that holds JSON or a command line: user \"carol\").
	quotedUserRe = regexp.MustCompile(`(?i)\b(user|admin|successful for|login:|for)(\s+)(\\*["'])([^"'\s<>\\]{1,64})(\\*["'])`)
	// sshd's "invalid user carol", "for user carol": the name the client sent; the Control Panel's old
	// "getUserGroups called for carol".
	phraseUserRe = regexp.MustCompile(`(?i)\b(invalid user|for user|getUserGroups called for)(\s+)([A-Za-z0-9._@-]{1,64})`)
	// Control Panel lines before 0.6.21 that end in "by <username>" ([Pi-Hole] … by carol for 30s), also inside
	// quotes.
	byUserRe = regexp.MustCompile(`^(.*\[(?:Pi-Hole|Route|Domain|Market|UI|Incus)\] .*\bby\s+)([^\s<>()"'\\]{1,64})((?:\s+for\s+\d+s)?(?:\\*["'])*\s*)$`)
)

// typedUsers hashes the usernames log lines name in shapes the known-terms pass cannot know beforehand: a name typed
// at a failed sign-in is no account, and when the platform database is down no YouEye ID account is learned.
func (r *Redactor) typedUsers(s, lower string) string {
	hash := func(v string) string {
		r.count(TermUser)
		return r.Hash(TermUser, v)
	}
	if strings.Contains(s, "pam_") {
		s = pamUserRe.ReplaceAllStringFunc(s, func(m string) string {
			sub := pamUserRe.FindStringSubmatch(m)
			if strings.HasPrefix(sub[2], "<") {
				return m
			}
			if sub[1] == "rhost" {
				// An address is left to the IP filter; a host name the client gave is hashed like one.
				if net.ParseIP(strings.Trim(sub[2], "[]")) != nil {
					return m
				}
				r.count("domain")
				return sub[1] + "=" + r.Hash(TermDomain, sub[2])
			}
			return sub[1] + "=" + hash(sub[2])
		})
	} else if containsAny(lower, userKVHints) {
		s = userKVRe.ReplaceAllStringFunc(s, func(m string) string {
			sub := userKVRe.FindStringSubmatch(m)
			v := sub[3]
			if strings.HasPrefix(v, "<") || termStoplist[strings.ToLower(v)] || isDigits(v) {
				return m
			}
			return sub[1] + sub[2] + "=" + hash(v)
		})
	}
	if containsAny(lower, quotedUserHints) || strings.Contains(s, "FOR '") {
		s = quotedUserRe.ReplaceAllStringFunc(s, func(m string) string {
			sub := quotedUserRe.FindStringSubmatch(m)
			// Bare "for" only as login(1)'s FOR 'carol': for "x" is too common a phrase.
			if sub[3] != sub[5] || (strings.EqualFold(sub[1], "for") && (sub[1] != "FOR" || sub[3] != "'")) ||
				strings.HasPrefix(sub[4], "<") || termStoplist[strings.ToLower(sub[4])] {
				return m
			}
			return sub[1] + sub[2] + sub[3] + hash(sub[4]) + sub[5]
		})
	}
	if strings.Contains(lower, "invalid user") || strings.Contains(lower, "for user") || strings.Contains(lower, "groups called for") {
		s = phraseUserRe.ReplaceAllStringFunc(s, func(m string) string {
			sub := phraseUserRe.FindStringSubmatch(m)
			if termStoplist[strings.ToLower(sub[3])] {
				return m
			}
			return sub[1] + sub[2] + hash(sub[3])
		})
	}
	if strings.Contains(s, " by ") && containsAny(s, byUserTags) {
		trail := ""
		body := s
		if n := len(body); n > 0 && body[n-1] == '\n' {
			body, trail = body[:n-1], "\n"
		}
		if sub := byUserRe.FindStringSubmatch(body); sub != nil && !termStoplist[strings.ToLower(sub[2])] {
			s = sub[1] + hash(sub[2]) + sub[3] + trail
		}
	}
	return s
}

// nextDash returns the index of the next '-' at or after from, or -1.
func nextDash(s string, from int) int {
	if from >= len(s) {
		return -1
	}
	if k := strings.IndexByte(s[from:], '-'); k >= 0 {
		return from + k
	}
	return -1
}

func isDigits(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return s != ""
}

// The /dev/disk/by-id prefixes whose names carry a disk's model and serial (zpool status shows them: YouEye makes its
// pool on a by-id path).
var diskIDPrefixes = map[string]bool{"ata": true, "nvme": true, "scsi": true, "wwn": true, "usb": true, "virtio": true,
	"mmc": true, "ieee1394": true}

func diskIDByte(c byte) bool {
	return isWordByte(c) || c == '-' || c == '.' || c == ':'
}

// diskIDs hashes the serial in /dev/disk/by-id names and keeps the model and the partition, which help a diagnosis:
// ata-Samsung_SSD_860_EVO_500GB_S3Z1NB0K123456X-part4 -> ata-Samsung_SSD_860_EVO_500GB_<serial:…>-part4. A name with
// no model (wwn-0x5002…, nvme-eui.0025…) is hashed whole after its prefix. Kernel words such as usb-storage or
// virtio-pci hold no digit and stay; by-path names (pci-0000:00:17.0-ata-1) are not by-id and stay.
func (r *Redactor) diskIDs(s string) string {
	var b strings.Builder
	last := 0
	// One pass over the dashes: each one may end a by-id prefix ("nvme-").
	for d := strings.IndexByte(s, '-'); d >= 0; {
		i := d
		for i > 0 && isWordByte(s[i-1]) {
			i--
		}
		if d-i < 3 || d-i > 8 || !diskIDPrefixes[s[i:d]] || (i > 0 && diskIDByte(s[i-1])) || i < last {
			d = nextDash(s, d+1)
			continue
		}
		prefix := s[i : d+1]
		j := i + len(prefix)
		k := j
		for k < len(s) && diskIDByte(s[k]) {
			k++
		}
		for k > j && strings.IndexByte(".:-", s[k-1]) >= 0 {
			k--
		}
		body := s[j:k]
		if p := strings.LastIndex(body, "-part"); p >= 0 && isDigits(body[p+len("-part"):]) {
			body = body[:p]
		}
		if len(body) < 6 || !strings.ContainsAny(body, "0123456789") {
			d = nextDash(s, d+1)
			continue
		}
		// The serial is the last _-separated field, before a short namespace number (nvme-…_S64ANS0T123456X_1).
		serialEnd := len(body)
		for {
			u := strings.LastIndexByte(body[:serialEnd], '_')
			if u < 0 || serialEnd-u-1 > 3 || !isDigits(body[u+1:serialEnd]) {
				break
			}
			serialEnd = u
		}
		serialStart := strings.LastIndexByte(body[:serialEnd], '_') + 1
		if serialStart >= serialEnd {
			d = nextDash(s, d+1)
			continue
		}
		b.WriteString(s[last : j+serialStart])
		b.WriteString(r.Hash("serial", body[serialStart:serialEnd]))
		last = j + serialEnd
		r.count("serial")
		d = nextDash(s, k)
	}
	if last == 0 {
		return s
	}
	b.WriteString(s[last:])
	return b.String()
}
