package drive

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func sidebarOf(t *testing.T, b *browser) sidebarOrder {
	t.Helper()
	code, me := b.json("GET", "/api/me", nil)
	if code != 200 {
		t.Fatal(code)
	}
	list := func(v any) []string {
		out := []string{}
		for _, name := range v.([]any) { // (never null)
			out = append(out, name.(string))
		}
		return out
	}
	got := me["sidebar"].(map[string]any)
	return sidebarOrder{Entries: list(got["entries"]), Library: list(got["library"])}
}

func TestSidebarOrder(t *testing.T) {
	d, c, sub := webDrive(t)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	usual := sidebarOrder{Entries: []string{}, Library: []string{}}
	hers := sidebarOrder{Entries: []string{"library", "home", "an entry this Drive does not know"}, Library: []string{"music", "movies"}}
	his := sidebarOrder{Entries: []string{"trash"}, Library: []string{}}
	set := func(b *browser, order any, want int) {
		t.Helper()
		if code, out := b.json("PUT", "/api/sidebar", order); code != want {
			t.Fatalf("%v: %d %v", order, code, out)
		}
	}
	is := func(b *browser, want sidebarOrder) {
		t.Helper()
		if got := sidebarOf(t, b); !reflect.DeepEqual(got, want) {
			t.Fatalf("%+v, not %+v", got, want)
		}
	}
	is(anna, usual)
	set(anna, usual, 204)
	if _, err := os.Stat(filepath.Join(d.StateDir, "sidebar.json")); err == nil {
		t.Fatal("the usual order is written down")
	}
	set(anna, hers, 204)
	set(bob, his, 204)
	is(anna, hers)
	is(bob, his)
	file := filepath.Join(d.StateDir, "sidebar.json")
	if info, err := os.Stat(file); err != nil || info.Mode().Perm() != 0o600 || !strings.Contains(readFile(t, file), `"youeye.drive.sidebar.v1"`) {
		t.Fatalf("the file: %v %v", info, err)
	}
	again := func() {
		t.Helper()
		d.sidebar = sidebarStore{} // (Drive starts again)
		apply(t, d, c)
	}
	again()
	is(anna, hers)
	is(bob, his)
	for _, bad := range []any{
		map[string]any{"entries": []string{"home", "home"}},
		map[string]any{"entries": []string{""}},
		map[string]any{"library": []string{strings.Repeat("x", sidebarName+1)}},
		map[string]any{"library": make([]string, sidebarMax+1)},
	} {
		set(anna, bad, 400)
	}
	if rec := anna.do("PUT", "/api/sidebar", strings.NewReader(`{}`), "X-Drive-CSRF", ""); rec.Code != 403 {
		t.Fatalf("without the page's word: %d", rec.Code)
	}
	is(anna, hers)
	set(bob, map[string]any{}, 204) // (the usual order again)
	is(bob, usual)
	if strings.Contains(readFile(t, file), bobID) {
		t.Fatal("the usual order is kept")
	}
	set(bob, his, 204)

	// Someone deleted for good leaves nothing; someone still kept does; a config nobody is in deletes nothing.
	whole := *c
	c = &Config{Schema: ConfigSchema, People: whole.People[:1], Keep: []string{bobID}, Web: whole.Web}
	apply(t, d, c)
	if !strings.Contains(readFile(t, file), bobID) {
		t.Fatal("gone before the person is")
	}
	c.Keep = nil
	apply(t, d, c)
	if strings.Contains(readFile(t, file), bobID) {
		t.Fatal("still there")
	}
	c = &whole
	apply(t, d, c)
	is(anna, hers)

	// A file that makes no sense is the usual order, and the next change is kept.
	for _, broken := range []string{"{", `{"schema":"another","people":{}}`, `{"schema":"youeye.drive.sidebar.v1","people":{"` + annaID + `":{"entries":["a","a"]}}}`} {
		if err := os.WriteFile(file, []byte(broken), 0o600); err != nil {
			t.Fatal(err)
		}
		again()
		is(anna, usual)
		set(anna, hers, 204)
		again()
		is(anna, hers)
	}
}
