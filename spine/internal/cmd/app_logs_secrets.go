package cmd

import (
	"regexp"
	"strings"
	"unicode"
)

// App logs go to an agent's model, so they get a second pass beyond the diagnostics report's redactor: secrets an
// app prints in words ("A temporary password is provided for this session: Ab12Cd34", "your API key is now …") and
// short session or code values (session=, sid=, key=, code=, otp=), which the report's name=value shapes do not
// name.
//
// In words: a keyword (password, token, recovery key, a login code …) opens a clause that runs to the end of the
// line, a sentence's or a JSON field's end, a bracket, the next name=value or the next keyword (400 bytes at most).
// In it:
//   - a token that looks like a secret goes: letters with digits, a number of 16 digits or more, letters whose case
//     changes inside; never an address, a path, a version, a time, a number with its unit, a marker of the first
//     pass or a NAME_LIKE_THIS;
//   - after a PIN or a code's keyword, a number of 3 or more digits goes;
//   - when the keyword is followed by ":", "=", "is" or "was", a value of one word goes unless it is a plain word
//     ("refused", "enabled", "expired"), a quoted value goes whole, and so does the value of a passphrase, a
//     recovery or setup key or recovery codes, up to a comma, unless it starts as a sentence ("was saved", "failed");
//   - the clause's last word goes after "is", "was", "be", "now", "value", a dash, "set to" or a word ending in ":"
//     or "=" ("Your new password is now set to kxqzpmwrt"), unless it is a plain word.
//
// A line keeps its other words, so it still reads. Letters-only secrets elsewhere in a sentence ("log in with
// password kxqzpmwrt") cannot be told from words and stay: this pass narrows what an app prints, it is not a proof.
var (
	proseKeywordRe = regexp.MustCompile(`(?i)\b(passwords?|passwd|passphrase|passcode|pass code|pins?|tokens?|secrets?|otp|credentials?|creds|` +
		`(?:api|access|recovery|setup|encryption|license|licence|private|secret|signing|master|admin|root|account|device|activation|product|registration)[ _-]?keys?|` +
		`(?:verification|login|log[ -]in|sign[ -]in|security|confirmation|one[ -]time|auth|authentication|access|recovery|backup|reset|invite|invitation|pairing|setup|2fa|mfa|totp) codes?)\b`)
	// The keywords whose value is a number to type in.
	pinKeywordRe = regexp.MustCompile(`(?i)^(pins?|passcode|pass code|otp|.* codes?)$`)
	// The keywords whose whole value is the secret (a phrase or groups of letters).
	wholeKeywordRe = regexp.MustCompile(`(?i)^(passphrase|(recovery|setup)[ _-]?keys?|(recovery|backup) codes?)$`)
	// A trigger right after the keyword: ":" or "=" (inside JSON quotes too), "is" or "was".
	directRe = regexp.MustCompile(`^\s*["']?\s*(?:[:=]|(?i:is|was)\b:?)\s*`)
	// Where a clause ends: a JSON field's end, the next name=value, a bracket, or a sentence's end.
	clauseEndRe = regexp.MustCompile(`"\s*,|,\s*"|\s[A-Za-z_][A-Za-z0-9_.-]*=|\s[(\[]|[.;!?](?:\s|$)`)
	// name=value: any value of 6 or more characters; name: value only when the value looks like a secret or is a number
	// of 6 digits or more (a one-time code; "Error code: 1045" and "RSA key: 4096" stay).
	shortSecretKVRe = regexp.MustCompile(`(?i)(^|[^A-Za-z0-9_])(session|session_?id|sid|sess|key|apikey|auth|code|otp|nonce|signature|sig|ticket)(\s*)([=:])(\s*["']?)([^\s"'&,;<>)\]]{4,})`)
	// A marker the first pass left (<removed:secret>, <user:1a2b3c>, <ip:…>).
	markerRe = regexp.MustCompile(`<[a-z][a-z_-]*:[^<>\s]*>`)
	// Tokens that are never a secret.
	notSecretRe = regexp.MustCompile(`(?i)^(?:` +
		`[a-z][a-z0-9+.-]*://.*|[/~.]{1,2}/.*|/.*|[a-z][a-z0-9.-]*:\d{1,5}|` + // an address, a host and port or a path
		`v?\d+(?:\.\d+)+(?:[-+][0-9a-z.]+)?|` + // a version
		`\d{4}-\d{2}-\d{2}.*|\d{1,2}:\d{2}(?::\d{2})?.*|` + // a date or a time
		`\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h|d|b|kb|kib|mb|mib|gb|gib|%|x)|\d+\.\d+` + // a number with its unit, a decimal
		`)$`)
	envNameRe = regexp.MustCompile(`^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$`)
	// A variable whose name says it holds a secret (SECRET_KEY_BASE, DB_PASSWORD, AWS_SECRET_ACCESS_KEY): a
	// NAME_LIKE_THIS that ends in the secret's word, or in it and _BASE or _VALUE (never TOKEN_TYPE, KEY_ID or a bare
	// PASS), then ":" or "=" (a JSON name's closing quote between), or a space where the line sets it.
	envSecretRe = regexp.MustCompile(`(^|[^A-Za-z0-9_])((?:export|set|setenv|env|ENV)\s+)?` +
		`((?:[A-Z0-9]+_)*(?:SECRETS?|PASSWORD|PASSWD|PASS|PWD|TOKEN|KEY|APIKEY|CREDENTIALS|CREDS|PASSPHRASE|PIN|SALT|PEPPER)(?:_BASE|_VALUE)?)` +
		`(\\?["']?\s*[=:]\s*|\s+)`)
	// The names that hold a secret on their own (PASSWORD=, export SECRET …), set with "=" or by export, set or env;
	// a bare KEY, PIN or PASS is a word of a sentence ("PIN: 4821", "PASS: all tests").
	envBareNames = map[string]bool{"SECRET": true, "SECRETS": true, "PASSWORD": true, "PASSWD": true, "TOKEN": true,
		"APIKEY": true, "CREDENTIALS": true, "PASSPHRASE": true}
	// Where an unquoted value ends before the line's next field: a NAME_LIKE_THIS set with "=" (",DB_USER=admin") or a
	// quoted JSON name (`,"SMTP_HOST":`); a lower-case ",c=" may be part of a password.
	envNextFieldRe = regexp.MustCompile(`^[,;&]\s*(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*\s*=|\\?["'][A-Za-z_][A-Za-z0-9_.-]*\\?["']\s*:)`)
	// A service credential YouEye made for an app.
	appCredentialRe = regexp.MustCompile(`ye_app_v1_[A-Za-z0-9_-]{43}`)
)

const removedSecret = "<removed:secret>"

// plainWords are words a value may be without being taken for a secret.
var plainWords = map[string]bool{}

// sentenceWords start a sentence after a passphrase's or a recovery key's keyword ("Recovery key was saved …",
// "Passphrase: failed to decrypt"), not the passphrase itself.
var sentenceWords = map[string]bool{}

func init() {
	for _, word := range strings.Fields(`a an the this that these your its my our their his her to of for in on at by from with
		and or not no now still being been be has have had will would must should can cannot could may
		set unset reset changed updated generated provided created saved stored configured required missing
		invalid valid incorrect wrong expired expiring expires refused rejected denied accepted failed failure empty none null nil
		true false yes ok okay enabled disabled on off too short long weak strong length correct shown hidden
		sent given used needed until when after before since only also just new old same unknown unchanged
		ready refreshed rotated revoked renewed loaded found present absent active inactive pending done success
		successful successfully error mismatch matched verified unverified applied removed deleted cleared
		initialized supported unsupported allowed forbidden unauthorized authorized granted issued received
		optional good bad fine available unavailable here there below above please see check try again`) {
		plainWords[word] = true
	}
	for _, word := range strings.Fields(`not no now set unset reset saved stored changed updated required missing invalid valid
		incorrect wrong expired empty too being been shown hidden rotated revoked loaded accepted rejected refused used
		sent created generated written printed copied removed deleted ok a an the in on at for to from failed none error
		cannot could unable`) {
		sentenceWords[word] = true
	}
}

func redactAppLogSecrets(text string) string {
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		lines[i] = appCredentialRe.ReplaceAllString(redactEnvSecrets(redactShortSecrets(redactProseSecrets(line))), removedSecret)
	}
	return strings.Join(lines, "\n")
}

// keywords finds the keywords of a line that are words of their own (not part of "token-abc", "/oauth/token",
// "token.json" or a first pass's marker such as <removed:secret>), in one pass over the line.
func keywords(line string) [][]int {
	markers := markerRe.FindAllStringIndex(line, -1)
	var out [][]int
	m := 0
	for _, at := range proseKeywordRe.FindAllStringIndex(line, -1) {
		start, end := at[0], at[1]
		for m < len(markers) && markers[m][1] <= start {
			m++
		}
		inMarker := m < len(markers) && start >= markers[m][0]
		before := start > 0 && strings.ContainsRune("-_/.", rune(line[start-1]))
		after := end < len(line) && strings.ContainsRune("-_/.", rune(line[end])) && end+1 < len(line) && line[end+1] != ' '
		if !before && !after && !inMarker {
			out = append(out, at)
		}
	}
	return out
}

// clauseReach is the most a keyword's clause takes: a value lies close to its keyword, and a long line costs no
// more than its length.
const clauseReach = 400

func redactProseSecrets(line string) string {
	found := keywords(line)
	if len(found) == 0 {
		return line
	}
	var out strings.Builder
	pos := 0
	for k, at := range found {
		if at[0] < pos {
			continue
		}
		keyword := line[at[0]:at[1]]
		out.WriteString(line[pos:at[1]])
		end := min(len(line), at[1]+clauseReach)
		if k+1 < len(found) && found[k+1][0] < end {
			end = found[k+1][0]
		}
		if stop := clauseEndRe.FindStringIndex(line[at[1]:end]); stop != nil {
			end = at[1] + stop[0]
		}
		clause := line[at[1]:end]
		pos = end
		direct := ""
		if m := directRe.FindString(clause); m != "" {
			direct, clause = m, clause[len(m):]
		}
		out.WriteString(direct)
		out.WriteString(redactClause(clause, keyword, direct != ""))
	}
	out.WriteString(line[pos:])
	return out.String()
}

type clauseToken struct {
	space, lead, core, trail string
}

func (t clauseToken) text() string { return t.space + t.lead + t.core + t.trail }

// separator: what splits a clause's words: spaces, and a comma or a semicolon (pin=1234,user=bob).
func separator(r rune) bool { return unicode.IsSpace(r) || r == ',' || r == ';' }

func splitClause(text string) (tokens []clauseToken, tail string) {
	for {
		start := strings.IndexFunc(text, func(r rune) bool { return !separator(r) })
		if start < 0 {
			return tokens, text
		}
		token := clauseToken{space: text[:start]}
		text = text[start:]
		end := strings.IndexFunc(text, separator)
		if end < 0 {
			end = len(text)
		}
		word := text[:end]
		text = text[end:]
		core := strings.TrimLeft(word, "\"'`([{")
		token.lead = word[:len(word)-len(core)]
		token.core = strings.TrimRight(core, "\"'`)]},;:=.!?")
		token.trail = core[len(token.core):]
		tokens = append(tokens, token)
	}
}

// redactClause applies the rules of the file's comment to one keyword's clause; direct: the keyword was followed by
// a trigger, so the clause is its value.
func redactClause(clause, keyword string, direct bool) string {
	tokens, tail := splitClause(clause)
	remove := make([]bool, len(tokens))
	pin := pinKeywordRe.MatchString(keyword)
	for i, token := range tokens {
		switch {
		case keptAsIs(token.core):
		case looksSecret(token.core):
			remove[i] = true
		case pin && len(token.core) >= 3 && strings.Trim(token.core, "0123456789") == "":
			remove[i] = true
		}
	}
	if value := valueTokens(tokens); direct && len(value) > 0 {
		quoted := strings.ContainsAny(value[0].lead, "\"'`")
		// The first pass may have taken the value's first word already: the next one tells a sentence.
		first := value[0]
		if markerRe.MatchString(first.core) && len(value) > 1 {
			first = value[1]
		}
		switch {
		case (quoted || wholeKeywordRe.MatchString(keyword)) && !allPlain(value) &&
			(quoted || !sentenceWords[strings.ToLower(first.core)]):
			for i, token := range value {
				remove[i] = !keptAsIs(token.core) || remove[i]
			}
		case len(value) == 1 && secretWord(value[0].core):
			remove[0] = true
		}
	}
	if last := len(tokens) - 1; last >= 0 && secretWord(tokens[last].core) && !allDigits(tokens[last].core) && valueBefore(tokens, last) {
		remove[last] = true
	}
	var out strings.Builder
	for i, token := range tokens {
		if remove[i] {
			token.core = removedSecret
		}
		out.WriteString(token.text())
	}
	out.WriteString(tail)
	return out.String()
}

// valueTokens: the value at the start of a clause: a quoted one to its closing quote, else its words up to a comma
// or a semicolon ("kxqzpmwrt, keep it safe").
func valueTokens(tokens []clauseToken) []clauseToken {
	if len(tokens) == 0 {
		return nil
	}
	if quote := strings.IndexAny(tokens[0].lead, "\"'`"); quote >= 0 {
		q := tokens[0].lead[quote : quote+1]
		for i, token := range tokens {
			if strings.Contains(token.trail, q) {
				return tokens[:i+1]
			}
		}
		return tokens
	}
	for i := 1; i < len(tokens); i++ {
		if strings.ContainsAny(tokens[i].space, ",;") {
			return tokens[:i]
		}
	}
	return tokens
}

func allDigits(core string) bool { return core != "" && strings.Trim(core, "0123456789") == "" }

// valueBefore: the word before tokens[i] says a value follows ("is", "now", "set to", "session:").
func valueBefore(tokens []clauseToken, i int) bool {
	if i == 0 {
		return false
	}
	before := tokens[i-1]
	if strings.HasSuffix(before.trail, ":") || strings.HasSuffix(before.trail, "=") {
		return true
	}
	switch word := strings.ToLower(before.core); word {
	case "is", "was", "be", "now", "value", "-", "–", "—":
		return true
	case "to":
		if i >= 2 {
			switch strings.ToLower(tokens[i-2].core) {
			case "set", "reset", "changed", "updated", "generated":
				return true
			}
		}
	}
	return false
}

// keptAsIs: a marker, an address, a path, a version, a time, a number with its unit or a NAME_LIKE_THIS.
func keptAsIs(core string) bool {
	return core == "" || markerRe.MatchString(core) || notSecretRe.MatchString(core) || envNameRe.MatchString(core)
}

// secretWord: a word of 4 or more characters that may be a secret where it stands as the value.
func secretWord(core string) bool {
	return len(core) >= 4 && !keptAsIs(core) && !plainWords[strings.ToLower(core)]
}

func allPlain(tokens []clauseToken) bool {
	for _, token := range tokens {
		if token.core != "" && !plainWords[strings.ToLower(token.core)] {
			return false
		}
	}
	return true
}

// looksSecret: 4 or more characters with letters and digits (a code, a mixed key), a number of 16 or more digits,
// or letters whose case changes inside more than once ("xYzAbcDe"); never a plain word, "JavaScript" or "macOS".
func looksSecret(token string) bool {
	if len(token) < 4 || keptAsIs(token) {
		return false
	}
	// name=value inside a word: the value decides (n=1200).
	if eq := strings.IndexByte(token, '='); eq > 0 && eq < len(token)-1 {
		return looksSecret(token[eq+1:])
	}
	var digits, letters, rises int
	prevLower := false
	for _, r := range token {
		switch {
		case r >= '0' && r <= '9':
			digits++
			prevLower = false
		case r >= 'a' && r <= 'z':
			letters++
			prevLower = true
		case r >= 'A' && r <= 'Z':
			letters++
			if prevLower {
				rises++
			}
			prevLower = false
		default:
			prevLower = false
		}
	}
	switch {
	case digits > 0 && letters > 0:
		return true
	case digits >= 16 && letters == 0:
		return true
	case rises >= 2:
		return true
	}
	return false
}

func redactShortSecrets(line string) string {
	return shortSecretKVRe.ReplaceAllStringFunc(line, func(match string) string {
		parts := shortSecretKVRe.FindStringSubmatch(match)
		value := parts[6]
		if markerRe.MatchString(value) {
			return match
		}
		if parts[4] == "=" && len(value) < 6 {
			return match
		}
		if parts[4] == ":" && !looksSecret(value) && !(allDigits(value) && len(value) >= 6) {
			return match
		}
		return parts[1] + parts[2] + parts[3] + parts[4] + parts[5] + removedSecret
	})
}

// redactEnvSecrets removes the value of a variable whose name says it holds a secret ("export SECRET_KEY_BASE
// kxqzpmwrtvbn", "DB_PASSWORD=hunter22", `"DB_PASSWORD":"hunter22"`, `{\"DB_PASSWORD\":\"hunter22\"}`). A quoted
// value goes whole, to its closing quote (an escaped quote inside does not close it); an unquoted one to the next
// space or the line's next field (",DB_USER=admin"; after "Bearer", "Basic" or "Token" the next word too). A value
// is kept when it is a marker, plain words ("DB_PASSWORD not set", `"not set"`), another NAME_LIKE_THIS, an
// address, a path, a version, a number with its unit or of fewer than 6 digits; after a bare space it goes only
// where the line sets the variable (export, set, env) or the value looks like a secret. A kept value is still read
// for the names inside it ("CACHE_URL=redis://cache,SESSION_SECRET=…").
func redactEnvSecrets(line string) string {
	found := envSecretRe.FindAllStringSubmatchIndex(line, -1)
	if len(found) == 0 {
		return line
	}
	var out strings.Builder
	pos := 0
	for _, at := range found {
		if at[0] < pos {
			continue
		}
		name, separator := line[at[6]:at[7]], line[at[8]:at[9]]
		setting := at[4] >= 0
		if !strings.Contains(name, "_") && !(envBareNames[name] && (setting || strings.Contains(separator, "="))) {
			continue
		}
		bare := strings.TrimSpace(separator) == ""
		start, end, quoted := envValue(line, at[1])
		value := line[start:end]
		short := !quoted && (len(value) < 4 || (allDigits(value) && len(value) < 6))
		if short && end < len(line) && !asciiSpace(line[end]) {
			// Cut short at what looks like the next field ("ab,CD=x1234"): the run to the space decides.
			whole := end
			for whole < len(line) && !asciiSpace(line[whole]) {
				whole++
			}
			end, value, short = whole, line[start:whole], false
		}
		keep := len(value) == 0 || envKeptAsIs(value) || short || (!quoted && plainWords[strings.ToLower(value)]) ||
			(quoted && allPlainWords(value))
		if !keep && bare && !setting && !looksSecret(value) {
			keep = true
		}
		if keep {
			out.WriteString(line[pos:at[1]])
			pos = at[1]
			continue
		}
		out.WriteString(line[pos:start])
		out.WriteString(removedSecret)
		pos = end
	}
	out.WriteString(line[pos:])
	return out.String()
}

// envKeptAsIs: a value that is no secret of its own (an address, a path, another NAME_LIKE_THIS), or that the first
// pass already removed whole. What the first pass left beside its marker ("<removed:secret>,c=defgh1234", where it
// took a password's start for the value) is the rest of the secret and goes too.
func envKeptAsIs(value string) bool {
	if notSecretRe.MatchString(value) || envNameRe.MatchString(value) {
		return true
	}
	if markerRe.MatchString(value) {
		return strings.Trim(markerRe.ReplaceAllString(value, ""), ".,;:!?)]}'\"") == ""
	}
	return false
}

// allPlainWords: a quoted value of plain words only ("not set", "none").
func allPlainWords(value string) bool {
	words := strings.Fields(value)
	for _, word := range words {
		if !plainWords[strings.ToLower(strings.Trim(word, ".,;:!?"))] {
			return false
		}
	}
	return len(words) > 0
}

// backslashesBefore: how many backslashes stand right before line[at], back to from at most.
func backslashesBefore(line string, at, from int) int {
	n := 0
	for j := at - 1; j >= from && line[j] == '\\'; j-- {
		n++
	}
	return n
}

// asciiSpace: a space between words. Only ASCII: the bytes of a letter such as "à" (C3 A0) are not spaces.
func asciiSpace(b byte) bool {
	return b == ' ' || b == '\t' || b == '\r' || b == '\n' || b == '\f' || b == '\v'
}

// envValue: where the value that starts at from lies: inside its quotes (`"…"`, `'…'`, or `\"…\"` inside a JSON
// string), else to the next space or the line's next field (and the word after an authorization scheme), less the
// punctuation that ends a sentence.
func envValue(line string, from int) (start, end int, quoted bool) {
	if strings.HasPrefix(line[from:], `\"`) {
		// Inside a JSON string the closing quote is \" (one backslash, or five after an escaped backslash); \\\" is a
		// quote inside the value.
		for i := from + 2; i < len(line); i++ {
			if line[i] == '"' && backslashesBefore(line, i, from+2)%4 == 1 {
				return from + 2, i - 1, true
			}
		}
		return from + 2, len(line), true
	}
	if from < len(line) && (line[from] == '"' || line[from] == '\'') {
		quote := line[from]
		for i := from + 1; i < len(line); i++ {
			if line[i] != quote {
				continue
			}
			// An escaped quote (\" or \', as JSON, JavaScript and Python print them) does not close the value.
			if backslashesBefore(line, i, from+1)%2 == 1 {
				continue
			}
			return from + 1, i, true
		}
		return from + 1, len(line), true
	}
	word := func(at int) int {
		for at < len(line) && !asciiSpace(line[at]) && !(strings.IndexByte(",;&", line[at]) >= 0 && envNextFieldRe.MatchString(line[at:])) {
			at++
		}
		return at
	}
	end = word(from)
	switch strings.ToLower(line[from:end]) {
	case "bearer", "basic", "token":
		next := end
		for next < len(line) && (line[next] == ' ' || line[next] == '\t') {
			next++
		}
		if next > end && next < len(line) {
			end = word(next)
		}
	}
	for end > from && strings.ContainsRune(".,;:)]}", rune(line[end-1])) {
		end--
	}
	return from, end, false
}
