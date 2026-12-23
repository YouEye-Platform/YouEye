package drive

import (
	"fmt"
	"strings"
	"unicode/utf8"
)

// Drive's own words for the folders a computer shows (the pages have theirs in drive-web/messages; the two say the
// same). A person's folder names follow their language as the pages do.
var words = map[string]map[string]string{
	"home":    {"en": "Home", "ru": "Home", "es": "Home", "de": "Home", "fr": "Home"},
	"library": {"en": "Library", "ru": "Библиотека", "es": "Biblioteca", "de": "Bibliothek", "fr": "Bibliothèque"},
	"with-me": {"en": "Shared with me", "ru": "Доступные мне", "es": "Compartido conmigo", "de": "Für mich freigegeben",
		"fr": "Partagés avec moi"},
	"apps": {"en": "Apps", "ru": "Приложения", "es": "Apps", "de": "Apps", "fr": "Apps"},
}

func word(id, lang string) string { return inLanguage(words[id], lang, id) }

// inLanguage is a name in a language, else in English, else the fallback.
func inLanguage(names map[string]string, lang, fallback string) string {
	for _, l := range []string{lang, "en"} {
		if n := names[l]; n != "" {
			return n
		}
	}
	return fallback
}

// folderName is whether a name can be a folder's on every computer: what Windows refuses is refused.
func folderName(name string) bool {
	return validName(name) && printable(name, 128) && !strings.ContainsAny(name, `\:*?"<>|`) &&
		!strings.HasPrefix(name, ".") && strings.TrimSpace(name) == name && !strings.HasSuffix(name, ".")
}

// asFolderName is a name made one a folder can have.
func asFolderName(name, fallback string) string {
	name = strings.Map(func(r rune) rune {
		switch {
		case r < 0x20 || r == 0x7f || r == utf8.RuneError || strings.ContainsRune(`/\:*?"<>|`, r):
			return '-'
		}
		return r
	}, name)
	name = strings.TrimRight(strings.TrimLeft(truncateName(name, 200), ". "), ". ")
	if !folderName(name) {
		return fallback
	}
	return name
}

// numberedNames gives equal names (without case) a number, in their order: "Music", "Music (2)".
func numberedNames(names []string) []string {
	own := map[string]bool{}
	for _, n := range names {
		own[strings.ToLower(n)] = true
	}
	given := map[string]bool{}
	out := make([]string, len(names))
	for i, name := range names {
		n := name
		for k := 2; given[strings.ToLower(n)] || k > 2 && own[strings.ToLower(n)]; k++ {
			n = fmt.Sprintf("%s (%d)", name, k)
		}
		given[strings.ToLower(n)] = true
		out[i] = n
	}
	return out
}

func uniqueNodes(nodes []*node) {
	names := make([]string, len(nodes))
	for i, n := range nodes {
		names[i] = n.name
	}
	for i, n := range numberedNames(names) {
		nodes[i].name = n
	}
}
