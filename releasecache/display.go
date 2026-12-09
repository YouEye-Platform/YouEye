package releasecache

import (
	"regexp"
	"strings"
)

// Release versions on screen (0.Y.Z numbering, from 0.7): Y is the normal
// release and Z a patch, so a box shows "0.7" for 0.7.0 and "0.7.1" for a
// patch. Dev, alpha and beta builds add their label and counter ("0.7 Beta 2").
// Documents, indexes, tags, logs and support details keep the full name
// (0.7.0-beta.2): a two-part "0.7" is never a release version. The vectors
// ("display") in testdata/release-order.json are shared with the Control
// Panel's displayRelease (control-panel/src/lib/version.ts).

var displayLabels = map[string]string{"dev": "Dev", "alpha": "Alpha", "beta": "Beta"}

// DisplayVersion is what a screen or a short CLI line shows for version: X.Y
// when Z is 0, else X.Y.Z, then "Dev N", "Alpha N" or "Beta N" for a build of
// those channels. Any other label, and anything that is not a release version,
// is returned as it is.
func DisplayVersion(version string) string {
	if !ValidCoreVersion(version) {
		return version
	}
	m := coreVersionPattern.FindStringSubmatch(version)
	label, counter := m[4], m[5]
	word, known := displayLabels[label]
	if label != "" && !known {
		return version
	}
	shown := m[1] + "." + m[2]
	if m[3] != "0" {
		shown += "." + m[3]
	}
	if label != "" {
		shown += " " + word + " " + counter
	}
	return shown
}

var versionInText = regexp.MustCompile(`[0-9]+\.[0-9]+\.[0-9]+(?:-[a-z][a-z0-9-]*\.[0-9]+)?`)

// DisplayVersionsIn is text with each release version in it shown as
// DisplayVersion shows it ("Running (0.7.0)" → "Running (0.7)", "from
// 0.7.0-dev.5" → "from 0.7 Dev 5"). Only for text about YouEye's own
// releases: other software's versions (Incus 6.0.0) are not in its numbering.
// A version inside a longer dotted value (an address, 1.2.3.4) is left alone.
func DisplayVersionsIn(text string) string {
	var out strings.Builder
	last := 0
	for _, at := range versionInText.FindAllStringIndex(text, -1) {
		start, end := at[0], at[1]
		if start > 0 && wordOrDot(text[start-1]) {
			continue
		}
		if end < len(text) && (alnum(text[end]) || text[end] == '-' || (text[end] == '.' && end+1 < len(text) && alnum(text[end+1]))) {
			continue
		}
		if version := text[start:end]; ValidCoreVersion(version) {
			out.WriteString(text[last:start])
			out.WriteString(DisplayVersion(version))
			last = end
		}
	}
	out.WriteString(text[last:])
	return out.String()
}

func alnum(c byte) bool {
	return c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}

func wordOrDot(c byte) bool { return alnum(c) || c == '.' || c == '-' }
