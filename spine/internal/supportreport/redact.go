// Package supportreport builds the diagnostics report a user downloads and sends to YouEye: a bounded
// .tar.gz of versions, update and install records, boot steps, disk, Incus and network state, and log excerpts,
// with personal data and secrets removed before anything is written.
package supportreport

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"net"
	"regexp"
	"sort"
	"strings"
	"sync"
)

// Term kinds: values the redactor knows by name (from the box's own config and accounts) and replaces with a stable
// salted hash wherever they appear.
const (
	TermUser   = "user"
	TermEmail  = "email"
	TermDomain = "domain"
	TermName   = "name"
)

// Redactor removes personal data and secrets from text and JSON. One Redactor serves one report: its salt is random,
// lives only in memory and is never written, so the same username hashes to the same token across the report's files
// but cannot be looked up or matched across reports.
type Redactor struct {
	salt []byte

	mu     sync.Mutex
	terms  map[string]string // lower-case value -> kind
	counts map[string]int
	re     *regexp.Regexp // the known terms, longest first; rebuilt when terms change
	dirty  bool
}

// NewRedactor returns a Redactor with a fresh random salt.
func NewRedactor() *Redactor {
	salt := make([]byte, 32)
	if _, err := rand.Read(salt); err != nil {
		panic("supportreport: no randomness for the report salt: " + err.Error())
	}
	return newRedactorWithSalt(salt)
}

func newRedactorWithSalt(salt []byte) *Redactor {
	return &Redactor{salt: salt, terms: map[string]string{}, counts: map[string]int{}}
}

// Words that are never treated as personal even when an account or label carries them: hashing them would make every
// log line unreadable and they identify nobody.
var termStoplist = map[string]bool{}

func init() {
	for _, w := range strings.Fields(`root admin administrator youeye nobody system user users control ui id dns
		localhost youeye.local dev sys proc run var etc lib bin usr opt tmp home boot data state log logs app apps api
		web www mail docker incus caddy postgres pihole pointer guest default local host server box`) {
		termStoplist[w] = true
	}
}

// AddTerm teaches the redactor a value to hash wherever it appears (a username, an email, the box's domain, a Names
// address, a person's name). Values shorter than three characters and stoplisted words are ignored.
func (r *Redactor) AddTerm(kind, value string) {
	v := strings.ToLower(strings.TrimSpace(value))
	// A person's single name ("Dev", "Lee") is too common a word to hash everywhere; their full name still is.
	if len(v) < 3 || (kind == TermName && len(v) < 4) || termStoplist[v] {
		return
	}
	if kind == TermDomain {
		v = strings.Trim(v, ".")
		if allowedHost(v) {
			return
		}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, ok := r.terms[v]; !ok {
		r.terms[v] = kind
		r.dirty = true
	}
}

// TermCounts says how many distinct values of each kind the redactor knows (never the values).
func (r *Redactor) TermCounts() map[string]int {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := map[string]int{}
	for _, kind := range r.terms {
		out[kind]++
	}
	return out
}

// Counts says how many replacements of each kind were made so far.
func (r *Redactor) Counts() map[string]int {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make(map[string]int, len(r.counts))
	for k, v := range r.counts {
		out[k] = v
	}
	return out
}

func (r *Redactor) count(kind string) {
	r.mu.Lock()
	r.counts[kind]++
	r.mu.Unlock()
}

// Hash returns the stable token for a value of a kind inside this report, e.g. "<user:3f9a01c2>".
func (r *Redactor) Hash(kind, value string) string {
	mac := hmac.New(sha256.New, r.salt)
	mac.Write([]byte(kind))
	mac.Write([]byte{0})
	mac.Write([]byte(strings.ToLower(strings.TrimSpace(value))))
	return "<" + kind + ":" + hex.EncodeToString(mac.Sum(nil))[:8] + ">"
}

var (
	pemRe    = regexp.MustCompile(`-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)`)
	jwtRe    = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*`)
	bearerRe = regexp.MustCompile(`(?i)\b(bearer|basic)(\s+)[A-Za-z0-9._~+/=-]{8,}`)
	// Known token shapes: our HQ keys, GitHub, GitLab, Slack and OpenAI-style keys.
	tokenPrefixRe = regexp.MustCompile(`\b(?:hqk|ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[abprs]|sk)[_-][A-Za-z0-9_-]{8,}`)
	// An app's or a person's notification token, which is part of an address (…/notify/webhook/yena_…): found wherever it
	// stands, also after an encoded slash (%2Fyena_…).
	notifyTokenRe = regexp.MustCompile(`yen[ap]_[A-Za-z0-9_-]{8,}`)
	// name=value and "name": "value" where the name says it is a secret: the name and the separator (with the value's
	// opening quote); secretValueEnd reads the value.
	secretKVRe = regexp.MustCompile(`(?i)([A-Za-z0-9_.-]*(?:token|password|passwd|passphrase|secret|api[_-]?key|access[_-]?key|encryption[_-]?key|signing[_-]?key|credential|cookie|authorization|private[_-]?key)s?)(\\*"?\\*'?\s*[=:]\s*\[?\s*\\*"?\\*'?)`)
	// pass=, adminPass:, DB_PWD= (but not bypass= or compass:): checked in passKVSpans.
	passKVRe = regexp.MustCompile(`(^|[^A-Za-z0-9_.-])([A-Za-z0-9_.-]*?)(pass|Pass|PASS|pwd|Pwd|PWD)(\\*"?\\*'?\s*[=:]\s*\[?\s*\\*"?\\*'?)`)
	// --password hunter2, -pass x: a secret option followed by its value as the next argument.
	argvSecretRe = regexp.MustCompile(`(?i)(^|\s)(--?)([a-z0-9-]*?)(password|passwd|passphrase|secret|token|api-?key|access-?key|pass|pwd)(\s+)([^\s-][^\s]*)`)
	// user:password@ in URLs.
	urlCredRe = regexp.MustCompile(`(?i)\b([a-z][a-z0-9+.-]*://)([^/\s:@]+):([^/\s@]+)@`)
	emailRe   = regexp.MustCompile(`(?i)\b[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,24}\b`)
	macRe     = regexp.MustCompile(`(?i)\b[0-9a-f]{2}(?::[0-9a-f]{2}){5}\b`)
)

// Common public and household top-level domains (.box for routers' home networks). Not every TLD: names of files a
// box logs (.json, .log, .service, .sh, .py, .md) must not look like hosts, and .so counts only for three labels or
// more (carol.example.so, not libpam.so).
var topLevelDomains = map[string]bool{}

func init() {
	for _, tld := range strings.Fields(`com net org io me de ru uk fr nl eu app dev cloud online site xyz info biz us ca au
		ch at be es it pl se no fi dk cz sk ua by kz lv lt ee jp cn kr br mx ar tr gr pt ro hu ie nz za il sg hk tw vn th
		ph ae co tv cc ws wtf space tech email host link page blog club top lan home internal local test example arpa
		in eu family house network name pro shop store box ai gg to so`) {
		topLevelDomains[tld] = true
	}
}

func publicSuffix(host string) bool {
	i := strings.LastIndexByte(host, '.')
	if i < 0 || i == len(host)-1 {
		return false
	}
	tld := strings.ToLower(host[i+1:])
	if tld == "so" && strings.Count(host, ".") < 2 {
		return false
	}
	return topLevelDomains[tld]
}

// Public service hosts that identify nobody and that a report needs to show (where updates and images come from).
var allowedHosts = map[string]bool{
	"youeye.me": true, "www.youeye.me": true, "releases.youeye.me": true, "youeye.local": true,
	"github.com": true, "api.github.com": true, "codeload.github.com": true, "objects.githubusercontent.com": true,
	"raw.githubusercontent.com": true, "ghcr.io": true, "pkg-containers.githubusercontent.com": true,
	"docker.io": true, "registry-1.docker.io": true, "auth.docker.io": true, "index.docker.io": true,
	"production.cloudflare.docker.com": true, "quay.io": true, "gcr.io": true, "lscr.io": true,
	"deb.debian.org": true, "security.debian.org": true, "images.linuxcontainers.org": true,
	"letsencrypt.org": true, "acme-v02.api.letsencrypt.org": true, "acme-staging-v02.api.letsencrypt.org": true,
	"dv.acme-v02.api.pki.goog": true, "pki.goog": true, "pool.ntp.org": true, "debian.pool.ntp.org": true,
	"time.cloudflare.com": true, "cloudflare-dns.com": true, "one.one.one.one": true, "dns.google": true,
	"in-addr.arpa": true, "ip6.arpa": true, "nextcloud.com": true, "npmjs.org": true, "registry.npmjs.org": true,
	"market.youeye.me": true, "names.youeye.me": true, "release-assets.githubusercontent.com": true,
	"pkgs.zabbly.com": true, "deb.nodesource.com": true, "fritz.box": true, "openssh.com": true,
}

func allowedHost(host string) bool {
	h := strings.ToLower(strings.Trim(host, "."))
	if allowedHosts[h] {
		return true
	}
	return strings.HasSuffix(h, ".in-addr.arpa") || strings.HasSuffix(h, ".ip6.arpa") || strings.HasSuffix(h, ".incus")
}

func (r *Redactor) termPattern() *regexp.Regexp {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.dirty && r.re != nil {
		return r.re
	}
	r.dirty = false
	if len(r.terms) == 0 {
		r.re = nil
		return nil
	}
	values := make([]string, 0, len(r.terms))
	for v := range r.terms {
		values = append(values, v)
	}
	sort.Slice(values, func(i, j int) bool {
		if len(values[i]) != len(values[j]) {
			return len(values[i]) > len(values[j])
		}
		return values[i] < values[j]
	})
	parts := make([]string, len(values))
	for i, v := range values {
		parts[i] = regexp.QuoteMeta(v)
	}
	// Whole words only: "tester" hides "tester" and "tester's", never "testers" or "attester". A domain also hides
	// its subdomains' suffix: "control.box.example" keeps "control." and hashes "box.example".
	r.re = regexp.MustCompile(`(?i)(^|[^A-Za-z0-9_-])(` + strings.Join(parts, "|") + `)($|[^A-Za-z0-9_-])`)
	return r.re
}

func (r *Redactor) termKind(value string) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.terms[strings.ToLower(value)]
}

// Text redacts free text: secrets first (whole blocks and tokens), then credentials in URLs, emails, known terms,
// host names, MAC and IP addresses. It works line by line and runs a filter only on lines that hold what the filter
// looks for, so a report's logs redact at tens of MB/s.
func (r *Redactor) Text(s string) string {
	if s == "" {
		return s
	}
	if strings.Contains(s, "-----BEGIN ") {
		s = pemRe.ReplaceAllStringFunc(s, func(string) string { r.count("pem_block"); return "<removed:pem>" })
	}
	terms := r.termList()
	var b strings.Builder
	b.Grow(len(s) + len(s)/16)
	for len(s) > 0 {
		line := s
		if i := strings.IndexByte(s, '\n'); i >= 0 {
			line, s = s[:i+1], s[i+1:]
		} else {
			s = ""
		}
		b.WriteString(r.escapedLine(line, terms))
	}
	return b.String()
}

// escapedLine redacts a line that holds escaped text (JSON or a quoted command: "…\n192.168.1.5\ttester") piece by
// piece between its \n, \r and \t escapes, so the letter of an escape is never read as the start of an address or a
// name.
//
// A quoted secret value is never cut: it goes first, on the whole line ("passphrase":"one\ttwo", and the quotes before
// it say whether a quote opens a value or closes the text around it).
func (r *Redactor) escapedLine(line string, terms []string) string {
	if strings.IndexByte(line, '\\') < 0 {
		return r.line(line, terms)
	}
	if lower := strings.ToLower(line); containsAny(lower, secretHints) {
		line = r.removeValues(line, quotedOnly(secretKVSpans(line)))
	}
	if lower := strings.ToLower(line); strings.Contains(lower, "pass") || strings.Contains(lower, "pwd") {
		line = r.removeValues(line, quotedOnly(passKVSpans(line)))
	}
	var b strings.Builder
	start := 0
	for i := 0; i+1 < len(line); i++ {
		if line[i] != '\\' {
			continue
		}
		if c := line[i+1]; c == 'n' || c == 'r' || c == 't' {
			b.WriteString(r.line(line[start:i], terms))
			b.WriteString(line[i : i+2])
			start = i + 2
		}
		i++ // an escaped backslash (\\n) is not an escape of n
	}
	b.WriteString(r.line(line[start:], terms))
	return b.String()
}

// "key" stands for api_key, accessKey, private-key, …: a shorter list is a faster prefilter.
var secretHints = []string{"token", "passw", "passphrase", "secret", "key", "credential", "cookie", "authorization"}
var codeHints = []string{"code=", "state=", "nonce=", "code_verifier=", "sid=", "session"}
var argvHints = []string{"pass", "pwd", "secret", "token", "key"}
var tokenHints = []string{"hqk_", "hqk-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "glpat-", "xox", "sk-", "sk_"}

func trailingBackslashes(v string) string {
	return v[len(strings.TrimRight(v, `\`)):]
}

func containsAny(s string, subs []string) bool {
	for _, sub := range subs {
		if strings.Contains(s, sub) {
			return true
		}
	}
	return false
}

func (r *Redactor) line(s string, terms []string) string {
	lower := strings.ToLower(s)
	if containsAny(s, sshKeyHints) {
		// Before the token shapes: "sk-ssh-ed25519@openssh.com" would look like an "sk-" key.
		s = r.sshKeys(s)
	}
	if strings.Contains(s, "eyJ") {
		s = jwtRe.ReplaceAllStringFunc(s, func(string) string { r.count("jwt"); return "<removed:jwt>" })
	}
	if strings.Contains(lower, "bearer") || strings.Contains(lower, "basic") {
		s = bearerRe.ReplaceAllStringFunc(s, func(m string) string {
			sub := bearerRe.FindStringSubmatch(m)
			r.count("bearer")
			return sub[1] + sub[2] + "<removed:token>"
		})
	}
	if containsAny(lower, tokenHints) {
		s = tokenPrefixRe.ReplaceAllStringFunc(s, func(m string) string {
			if strings.HasPrefix(m, "sk-ssh-") || strings.HasPrefix(m, "sk-ecdsa-") {
				return m // a security-key SSH key type (sk-ssh-ed25519@openssh.com), not an sk- token
			}
			r.count("token")
			return "<removed:token>"
		})
	}
	if strings.Contains(s, "yena_") || strings.Contains(s, "yenp_") {
		s = notifyTokenRe.ReplaceAllStringFunc(s, func(string) string { r.count("token"); return "<removed:token>" })
	}
	if strings.Contains(s, "://") && strings.Contains(s, "@") {
		s = urlCredRe.ReplaceAllStringFunc(s, func(m string) string {
			sub := urlCredRe.FindStringSubmatch(m)
			r.count("url_credentials")
			return sub[1] + "<removed:credentials>@"
		})
	}
	if containsAny(lower, secretHints) {
		s = r.removeValues(s, secretKVSpans(s))
	}
	if strings.Contains(lower, "pass") || strings.Contains(lower, "pwd") {
		s = r.removeValues(s, passKVSpans(s))
	}
	if strings.IndexByte(s, '-') >= 0 && containsAny(lower, argvHints) {
		s = r.argvSecrets(s)
	}
	if strings.Contains(lower, "cookie") {
		s = r.cookieValues(s)
	}
	if containsAny(lower, codeHints) {
		s = r.codeValues(s)
	}
	if containsAny(lower, userHints) {
		s = r.typedUsers(s, lower)
	}
	s = r.diskIDs(s)
	if strings.IndexByte(s, '@') >= 0 {
		s = emailRe.ReplaceAllStringFunc(s, func(m string) string {
			if strings.HasSuffix(strings.ToLower(m), "@openssh.com") {
				return m // an SSH key type or extension name (sk-ssh-ed25519@openssh.com)
			}
			r.count("email")
			return r.Hash(TermEmail, m)
		})
	}
	if len(terms) > 0 && containsAny(strings.ToLower(s), terms) {
		re := r.termPattern()
		replace := func(m string) string {
			sub := re.FindStringSubmatch(m)
			kind := r.termKind(sub[2])
			if kind == "" {
				return m
			}
			r.count(kind)
			return sub[1] + r.Hash(kind, sub[2]) + sub[3]
		}
		// Two adjacent terms share a separator; the second pass catches the second.
		s = re.ReplaceAllStringFunc(re.ReplaceAllStringFunc(s, replace), replace)
	}
	if strings.IndexByte(s, '.') >= 0 {
		s = r.hostsAndIPv4(s)
	}
	if strings.Count(s, ":") >= 2 {
		s = r.macsAndIPv6(s)
	}
	return s
}

// codeValues removes OAuth codes, states and session ids given as name=value (8 characters or more: systemd's
// code=exited stays).
func (r *Redactor) codeValues(s string) string {
	lower := asciiLower(s)
	var b strings.Builder
	last := 0
	for i := 0; i < len(lower); {
		k := strings.IndexByte(lower[i:], '=')
		if k < 0 {
			break
		}
		eq := i + k
		start := eq
		for start > 0 && (isWordByte(lower[start-1])) {
			start--
		}
		name := lower[start:eq]
		end := eq + 1
		for end < len(s) && !strings.ContainsRune(" \t\r\n&\"',;", rune(s[end])) {
			end++
		}
		if codeName(name) && end-eq-1 >= 8 && !strings.HasPrefix(s[eq+1:], "<") {
			b.WriteString(s[last : eq+1])
			b.WriteString("<removed:code>")
			last = end
			r.count("url_code")
			// Go on after the value: an "=" inside it (state=code=…) is part of what was removed.
			i = end
			continue
		}
		i = eq + 1
	}
	if last == 0 {
		return s
	}
	b.WriteString(s[last:])
	return b.String()
}

var codeNames = map[string]bool{"code": true, "state": true, "nonce": true, "code_verifier": true, "sid": true, "session": true}

// codeName says whether a name=value name holds a code or a session id: the OAuth names, and any cookie-style name
// that says "session" or ends in "sid" (youeye_session, connect.sid, PHPSESSID, jsessionid).
func codeName(name string) bool {
	return codeNames[name] || strings.Contains(name, "session") || strings.HasSuffix(name, "sid")
}

// asciiLower lowers A–Z only, so its byte offsets are the line's own (strings.ToLower changes the length of some
// letters, such as İ, and an offset found in it would cut the line elsewhere).
func asciiLower(s string) string {
	b := []byte(s)
	for i, c := range b {
		if c >= 'A' && c <= 'Z' {
			b[i] = c + 'a' - 'A'
		}
	}
	return string(b)
}

func isWordByte(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_'
}

func hexColonRune(c byte) bool {
	return c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F' || c == ':' || c == '.'
}

// macsAndIPv6 scans runs of hex digits, colons and dots: six colon-separated pairs are a MAC address, a run that
// parses as an IPv6 address is one. Times (03:29:04) do not parse and stay.
func (r *Redactor) macsAndIPv6(s string) string {
	var b strings.Builder
	last := 0
	for i := 0; i < len(s); {
		if !hexColonRune(s[i]) || (i > 0 && isWordByte(s[i-1])) {
			i++
			continue
		}
		j := i
		for j < len(s) && hexColonRune(s[j]) {
			j++
		}
		if j < len(s) && isWordByte(s[j]) {
			// Part of a longer word (a hash, a name): not an address. A zone ("%eth0") is not a word byte and stays.
			i = j
			continue
		}
		run := strings.TrimRight(s[i:j], ".:")
		end := i + len(run)
		repl := ""
		switch {
		case strings.Count(run, ":") < 2:
		case macRe.MatchString(run) && len(run) == 17:
			r.count("mac")
			repl = r.Hash("mac", run)
		case net.ParseIP(run) != nil && strings.Contains(run, ":"):
			if out := r.ip(run); out != run {
				repl = out
			}
		}
		if repl != "" {
			b.WriteString(s[last:i])
			b.WriteString(repl)
			last = end
		}
		i = j
	}
	if last == 0 {
		return s
	}
	b.WriteString(s[last:])
	return b.String()
}

func hostRune(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '.' || c == '-' || c == '_'
}

// hostsAndIPv4 scans runs of host characters: a run of four numbers is an IPv4 address, a run that ends in a known
// top-level domain is a host name. One scan instead of two regular expressions.
func (r *Redactor) hostsAndIPv4(s string) string {
	var b strings.Builder
	last := 0
	for i := 0; i < len(s); {
		if !hostRune(s[i]) {
			i++
			continue
		}
		j := i
		for j < len(s) && hostRune(s[j]) {
			j++
		}
		// The run is s[i:j]; trim the dots and dashes that end sentences or start options.
		a, z := i, j
		for a < z && (s[a] == '.' || s[a] == '-') {
			a++
		}
		for z > a && (s[z-1] == '.' || s[z-1] == '-') {
			z--
		}
		run := s[a:z]
		if repl, ok := r.hostOrIPv4(run); ok {
			// An IPv4-mapped IPv6 address (::ffff:192.168.1.23) is one address: the prefix goes with it.
			if a-len("::ffff:") >= last && strings.EqualFold(s[a-len("::ffff:"):a], "::ffff:") && strings.HasPrefix(repl, "<ip-") {
				a -= len("::ffff:")
			}
			b.WriteString(s[last:a])
			b.WriteString(repl)
			last = z
		}
		i = j
	}
	if last == 0 {
		return s
	}
	b.WriteString(s[last:])
	return b.String()
}

func (r *Redactor) hostOrIPv4(run string) (string, bool) {
	if strings.IndexByte(run, '.') < 0 {
		return "", false
	}
	if out, ok := r.hostOrIPv4Whole(run); ok {
		return out, true
	}
	// "10.0.0.100-10.0.0.254", "ip_10.0.0.1": addresses joined by dashes or underscores.
	if !strings.ContainsAny(run, "-_") {
		return "", false
	}
	pieces := strings.FieldsFunc(run, func(c rune) bool { return c == '-' || c == '_' })
	changed := false
	out := run
	for _, p := range pieces {
		if strings.Count(p, ".") == 3 && isDigitsAndDots(p) {
			if repl, ok := r.hostOrIPv4Whole(p); ok {
				out = strings.Replace(out, p, repl, 1)
				changed = true
			}
		}
	}
	return out, changed
}

func (r *Redactor) hostOrIPv4Whole(run string) (string, bool) {
	if strings.IndexByte(run, '_') >= 0 {
		return "", false
	}
	if strings.Count(run, ".") == 3 && isDigitsAndDots(run) {
		if ip := net.ParseIP(run); ip != nil && ip.To4() != nil {
			out := r.ip(run)
			return out, out != run
		}
		return "", false
	}
	if !publicSuffix(run) || allowedHost(run) {
		return "", false
	}
	for _, label := range strings.Split(run, ".") {
		if label == "" || label[0] == '-' || label[len(label)-1] == '-' {
			return "", false
		}
	}
	r.count("domain")
	return r.Hash(TermDomain, run), true
}

func isDigitsAndDots(s string) bool {
	for i := 0; i < len(s); i++ {
		if (s[i] < '0' || s[i] > '9') && s[i] != '.' {
			return false
		}
	}
	return true
}

// termList returns the known terms (lower case) for the per-line prefilter.
func (r *Redactor) termList() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]string, 0, len(r.terms))
	for v := range r.terms {
		out = append(out, v)
	}
	return out
}

// ip keeps loopback and unspecified addresses (they say nothing about the household) and replaces every other
// address by its class and a stable hash, so "the same private address" can still be followed through the report.
func (r *Redactor) ip(m string) string {
	ip := net.ParseIP(m)
	if ip == nil {
		return m
	}
	if ip.IsLoopback() || ip.IsUnspecified() {
		return m
	}
	class := "public"
	switch {
	case ip.IsPrivate():
		class = "private"
	case ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast():
		class = "link-local"
	case ip.IsMulticast():
		class = "multicast"
	case ip4InCGNAT(ip):
		class = "cgnat"
	}
	r.count("ip_" + strings.ReplaceAll(class, "-", "_"))
	h := r.Hash("ip", ip.String())
	// "<ip:1a2b3c4d>" -> "<ip-private:1a2b3c4d>"
	return "<ip-" + class + h[len("<ip"):]
}

func ip4InCGNAT(ip net.IP) bool {
	v4 := ip.To4()
	return v4 != nil && v4[0] == 100 && v4[1]&0xc0 == 64
}

// Keys whose values are secrets: removed whole, whatever they hold.
var secretKeyRe = regexp.MustCompile(`(?i)(password|passwd|passphrase|secret|token|private_?key|privatekeypem|csr_?pem|csrpem|cookie|authorization|credential|api_?key|access_?key|encryption_?key|signing_?key|_hash$|^hash$|salt|seed_?phrase|recovery_?key|keypem|certpem|pem$)`)

// Keys that are a secret only as a whole word of the key (pass, adminPass, DB_PWD; not bypass or compass), matched
// on the key's snake_case and lower-case forms.
var secretWordKeyRe = regexp.MustCompile(`(^|_)(pass|pwd)$`)

// Keys whose values identify a person or the household: hashed and learned as terms, so the same value is also
// hidden wherever it appears in free text.
var identityKeys = map[string]string{
	"username": TermUser, "user": TermUser, "user_name": TermUser, "login": TermUser, "owner": TermUser,
	"preferred_username": TermUser, "actor": TermUser, "by": TermUser, "requested_by": TermUser,
	"email": TermEmail, "mail": TermEmail, "email_address": TermEmail,
	"name_full": TermName, "first_name": TermName, "last_name": TermName, "firstname": TermName, "lastname": TermName,
	"full_name": TermName, "display_name": TermName, "displayname": TermName, "given_name": TermName,
	"family_name": TermName, "site_name": TermName, "identity_name": TermName,
	"domain": TermDomain, "fqdn": TermDomain, "hostname": TermDomain, "host": TermDomain, "server_name": TermDomain,
	"public_url": TermDomain, "app_url": TermDomain, "origin": TermDomain, "canonical_origin": TermDomain,
	"names_name": TermDomain, "target_serial": "serial", "serial": "serial", "serial_number": "serial",
	"wwn": "serial", "machine_id": "machine", "hostid": "machine",
}

// snake turns a JSON key into its snake_case lower-case form (firstName, canonical-origin -> first_name,
// canonical_origin) to look it up in identityKeys.
func snake(k string) string {
	var b strings.Builder
	for i, c := range k {
		if c >= 'A' && c <= 'Z' {
			if i > 0 {
				b.WriteByte('_')
			}
			b.WriteRune(c + ('a' - 'A'))
			continue
		}
		b.WriteRune(c)
	}
	return strings.NewReplacer("-", "_", " ", "_").Replace(b.String())
}

// IdentityKind says whether a JSON key holds a person's or the household's identity, and of which kind.
func IdentityKind(key string) string {
	return identityKeys[snake(key)]
}

// SecretKey says whether a JSON key holds a secret.
func SecretKey(key string) bool {
	return secretKeyRe.MatchString(key) || secretWordKeyRe.MatchString(snake(key)) ||
		secretWordKeyRe.MatchString(strings.ToLower(strings.NewReplacer("-", "_", " ", "_").Replace(key)))
}

// Learn walks a decoded JSON value and teaches the redactor every identity value it holds, without changing it.
// Run it over all of a report's JSON before redacting anything, so a username first met in one file is hidden in all.
func (r *Redactor) Learn(v any) {
	switch t := v.(type) {
	case map[string]any:
		for k, val := range t {
			if kind := IdentityKind(k); kind != "" {
				if s, ok := val.(string); ok {
					r.learnValue(kind, s)
				}
			}
			r.Learn(val)
		}
	case []any:
		for _, val := range t {
			r.Learn(val)
		}
	}
}

func (r *Redactor) learnValue(kind, s string) {
	switch kind {
	case TermUser, TermEmail, TermName:
		r.AddTerm(kind, s)
	case TermDomain:
		if host := hostOf(s); strings.Contains(host, ".") {
			r.AddTerm(TermDomain, host)
		}
	}
}

// hostOf returns the host of a URL or a bare host name ("https://a.example:8443/x" -> "a.example").
func hostOf(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.Index(s, "://"); i >= 0 {
		s = s[i+3:]
	}
	if i := strings.IndexAny(s, "/?#"); i >= 0 {
		s = s[:i]
	}
	if i := strings.LastIndexByte(s, '@'); i >= 0 {
		s = s[i+1:]
	}
	if h, _, err := net.SplitHostPort(s); err == nil {
		s = h
	}
	if net.ParseIP(strings.Trim(s, "[]")) != nil {
		return ""
	}
	return strings.ToLower(strings.Trim(s, "."))
}

// JSON returns a redacted copy of a decoded JSON value: secret keys lose their values, identity keys are hashed,
// every other string goes through Text. Numbers, booleans and null pass unchanged.
func (r *Redactor) JSON(v any) any {
	switch t := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(t))
		for k, val := range t {
			switch {
			case SecretKey(k) && val != nil && !isEmptyValue(val) && !isBoolOrNumber(val):
				r.count("secret_field")
				out[k] = "<removed:secret>"
			case IdentityKind(k) != "" && isString(val):
				out[k] = r.identityValue(IdentityKind(k), val.(string))
			default:
				out[k] = r.JSON(val)
			}
		}
		return out
	case []any:
		out := make([]any, len(t))
		for i, val := range t {
			out[i] = r.JSON(val)
		}
		return out
	case string:
		return r.Text(t)
	default:
		return v
	}
}

func (r *Redactor) identityValue(kind, s string) string {
	if strings.TrimSpace(s) == "" {
		return s
	}
	switch kind {
	case TermDomain:
		host := hostOf(s)
		if host == "" || !strings.Contains(host, ".") || allowedHost(host) || termStoplist[host] {
			return r.Text(s)
		}
		r.count("domain")
		return r.Text(strings.Replace(s, host, r.Hash(TermDomain, host), 1))
	case "serial", "machine":
		r.count(kind)
		return r.Hash(kind, s)
	default:
		if termStoplist[strings.ToLower(strings.TrimSpace(s))] {
			return s
		}
		r.count(kind)
		return r.Hash(kind, s)
	}
}

func isString(v any) bool { _, ok := v.(string); return ok }

func isBoolOrNumber(v any) bool {
	switch v.(type) {
	case bool, float64, int, int64:
		return true
	}
	return false
}

func isEmptyValue(v any) bool {
	switch t := v.(type) {
	case string:
		return t == ""
	case []any:
		return len(t) == 0
	case map[string]any:
		return len(t) == 0
	}
	return false
}
