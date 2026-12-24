package drive

import (
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// share shares a page path and returns the share's id.
func share(t *testing.T, b *browser, path, everyone string, people map[string]string) string {
	t.Helper()
	code, out := b.json("POST", "/api/shares", map[string]any{"path": path, "everyone": everyone, "people": people})
	if code != 200 {
		t.Fatalf("share %s: %d %v", path, code, out)
	}
	return out["id"].(string)
}

// sharesOf is a person's GET /api/shares: their own shares and those with them, by name.
func sharesOf(t *testing.T, b *browser) (mine, with map[string]map[string]any) {
	t.Helper()
	code, out := b.json("GET", "/api/shares", nil)
	if code != 200 {
		t.Fatalf("shares: %d %v", code, out)
	}
	byName := func(key string) map[string]map[string]any {
		all := map[string]map[string]any{}
		for _, s := range out[key].([]any) {
			all[s.(map[string]any)["name"].(string)] = s.(map[string]any)
		}
		return all
	}
	return byName("mine"), byName("with_me")
}

func markOf(file string) string {
	buf := make([]byte, 64)
	n, err := unix.Lgetxattr(file, shareMark, buf)
	if err != nil {
		return ""
	}
	return string(buf[:n])
}

// searchNow lets the next request look through the Homes again.
func searchNow(d *Drive) {
	d.shares.mu.Lock()
	clear(d.shares.walks)
	d.shares.mu.Unlock()
}

func state(t *testing.T, b *browser, name string) string {
	t.Helper()
	mine, _ := sharesOf(t, b)
	s, ok := mine[name]
	if !ok {
		return "none"
	}
	return s["state"].(string)
}

func TestShareMakeChangeStop(t *testing.T) {
	d, _, sub := webDrive(t)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	home := HomePath(annaID)
	put(t, home+"/Trip/day 1.txt", "one")
	put(t, home+"/Budget.ods", "sheet")

	trip := share(t, anna, "/home/Trip", "", map[string]string{bobID: "view"})
	if markOf(home+"/Trip") != trip {
		t.Fatalf("the mark is %q, want %q", markOf(home+"/Trip"), trip)
	}
	budget := share(t, anna, "/home/Budget.ods", "edit", nil)
	mine, with := sharesOf(t, anna)
	if len(mine) != 2 || len(with) != 0 || mine["Trip"]["kind"] != "folder" || mine["Trip"]["state"] != "served" ||
		mine["Budget.ods"]["everyone"] != "edit" || mine["Budget.ods"]["path"] != "/home/Budget.ods" {
		t.Fatalf("Anna's shares: %v, with her %v", mine, with)
	}
	people := mine["Trip"]["people"].([]any)
	if len(people) != 1 || people[0].(map[string]any)["id"] != bobID || people[0].(map[string]any)["level"] != "view" {
		t.Fatalf("who has Trip: %v", people)
	}
	mine, with = sharesOf(t, bob)
	if len(mine) != 0 || len(with) != 2 || with["Trip"]["level"] != "view" || with["Budget.ods"]["level"] != "edit" ||
		with["Trip"]["path"] != "/with-me/"+trip+"/Trip" || with["Trip"]["items"] != 1.0 || with["Budget.ods"]["size"] != 5.0 ||
		with["Trip"]["owner"].(map[string]any)["id"] != annaID {
		t.Fatalf("Bob's: %v, with him %v", mine, with)
	}

	// Sharing it again changes the share it has; the higher of Everyone's level and a person's own counts.
	if again := share(t, anna, "/home/Trip", "view", map[string]string{bobID: "edit"}); again != trip {
		t.Fatalf("shared again as %s, want %s", again, trip)
	}
	if _, with = sharesOf(t, bob); with["Trip"]["level"] != "edit" {
		t.Fatalf("Bob's level: %v", with["Trip"]["level"])
	}
	share(t, anna, "/home/Trip", "edit", map[string]string{bobID: "view"})
	if _, with = sharesOf(t, bob); with["Trip"]["level"] != "edit" {
		t.Fatalf("Everyone may edit, and Bob has %v", with["Trip"]["level"])
	}
	share(t, anna, "/home/Budget.ods", "none", map[string]string{bobID: "view"})
	if _, with = sharesOf(t, bob); with["Budget.ods"]["level"] != "view" {
		t.Fatalf("Bob's level after Everyone's went: %v", with["Budget.ods"]["level"])
	}

	// Only its owner ends it, and the mark goes with it.
	if code, _ := bob.json("DELETE", "/api/shares/"+trip, nil); code != 404 {
		t.Fatalf("Bob ended Anna's share: %d", code)
	}
	if code, _ := anna.json("DELETE", "/api/shares/"+trip, nil); code != 204 {
		t.Fatalf("stop: %d", code)
	}
	if _, with = sharesOf(t, bob); with["Trip"] != nil || markOf(home+"/Trip") != "" {
		t.Fatalf("after the stop Bob has %v, the mark is %q", with["Trip"], markOf(home+"/Trip"))
	}
	if code, _ := anna.json("DELETE", "/api/shares/"+trip, nil); code != 404 {
		t.Fatalf("stopped twice: %d", code)
	}

	// They are on disk, for Drive's next start.
	again := openShares(filepath.Join(d.StateDir, "shares.json"), discardLogger())
	if got := again.of(annaID); len(got) != 1 || got[0].ID != budget {
		t.Fatalf("on disk: %v", got)
	}
	if info, err := os.Stat(filepath.Join(d.StateDir, "shares.json")); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("shares.json: %v %v", info, err)
	}
}

func TestShareRefusals(t *testing.T) {
	d, _, sub := webDrive(t)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	home := HomePath(annaID)
	put(t, home+"/a.txt", "a")
	put(t, home+"/.youeye-drive/trash/x", "x")
	put(t, SharedPath("media")+"/film.mkv", "film")
	if err := os.Symlink("a.txt", home+"/link"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(".", home+"/here"); err != nil {
		t.Fatal(err)
	}
	if err := unix.Mkfifo(home+"/pipe", 0o600); err != nil {
		t.Fatal(err)
	}
	view := map[string]string{bobID: "view"}
	for _, tc := range []struct {
		name, path, everyone string
		people               map[string]string
		code                 int
		error                string
	}{
		{"the Home itself", "/home", "view", nil, 403, "top"},
		{"Drive's own folder", "/home/.youeye-drive", "", view, 404, "not_found"},
		{"in Drive's own folder", "/home/.youeye-drive/trash/x", "", view, 404, "not_found"},
		{"the Library", "/media/film.mkv", "", view, 403, "forbidden"},
		{"an app's folder", "/apps/x", "", view, 0, ""},
		{"a link", "/home/link", "", view, 400, "link"},
		{"through a link", "/home/here/a.txt", "", view, 400, "link"},
		{"a pipe", "/home/pipe", "", view, 403, "forbidden"},
		{"nothing", "/home/b.txt", "", view, 404, "not_found"},
		{"no one", "/home/a.txt", "", nil, 400, "no_one"},
		{"no one, said twice", "/home/a.txt", "none", map[string]string{bobID: "none"}, 400, "no_one"},
		{"a stranger", "/home/a.txt", "", map[string]string{"33333333-3333-4333-8333-333333333333": "view"}, 400, "no_person"},
		{"oneself", "/home/a.txt", "", map[string]string{annaID: "view"}, 400, "bad_request"},
		{"a level there is not", "/home/a.txt", "", map[string]string{bobID: "own"}, 400, "bad_request"},
		{"a level there is not for everyone", "/home/a.txt", "own", nil, 400, "bad_request"},
	} {
		code, out := anna.json("POST", "/api/shares", map[string]any{"path": tc.path, "everyone": tc.everyone, "people": tc.people})
		if tc.code == 0 && code >= 400 {
			continue
		}
		if code != tc.code || out["error"] != tc.error {
			t.Errorf("%s: %d %v, want %d %s", tc.name, code, out, tc.code, tc.error)
		}
	}
	if len(d.shares.of(annaID)) != 0 || markOf(home+"/a.txt") != "" {
		t.Fatalf("a refused share left something: %v, mark %q", d.shares.of(annaID), markOf(home+"/a.txt"))
	}
	// Without the page's token nothing is shared.
	token := anna.csrf
	anna.csrf = "forged"
	if code, _ := anna.json("POST", "/api/shares", map[string]any{"path": "/home/a.txt", "everyone": "view"}); code != 403 {
		t.Fatalf("a forged request: %d", code)
	}
	anna.csrf = token

	// 500 shares are the most; one that has a share still changes.
	id := share(t, anna, "/home/a.txt", "view", nil)
	if err := d.shares.change(func(all []Share) []Share {
		for i := range sharesMax - 1 {
			all = append(all, Share{ID: newID(), Owner: annaID, Path: fmt.Sprintf("gone/%d", i), Kind: "file", Everyone: "view"})
		}
		return all
	}); err != nil {
		t.Fatal(err)
	}
	put(t, home+"/b.txt", "b")
	if code, out := anna.json("POST", "/api/shares", map[string]any{"path": "/home/b.txt", "everyone": "view"}); code != 409 || out["error"] != "too_many_shares" {
		t.Fatalf("one too many: %d %v", code, out)
	}
	if again := share(t, anna, "/home/a.txt", "edit", nil); again != id {
		t.Fatalf("changing one of 500 made %s", again)
	}
	put(t, HomePath(bobID)+"/c.txt", "c")
	share(t, bob, "/home/c.txt", "view", nil) // (each person's own limit)
}

func TestShareFollowsItsItem(t *testing.T) {
	d, _, sub := webDrive(t)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	home := HomePath(annaID)
	put(t, home+"/Trip/a.txt", "a")
	put(t, home+"/Papers/tax.pdf", "tax")
	trip := share(t, anna, "/home/Trip", "view", nil)
	share(t, anna, "/home/Papers/tax.pdf", "view", nil)
	at := func(name string) any { mine, _ := sharesOf(t, anna); return mine[name]["path"] }
	served := func(name string) bool { _, with := sharesOf(t, bob); return with[name] != nil }

	// Drive's own Rename and Move are followed at once, and take along what is shared inside.
	if code, out := anna.json("POST", "/api/rename", map[string]string{"path": "/home/Papers", "name": "Documents"}); code != 200 {
		t.Fatalf("rename: %d %v", code, out)
	}
	if at("tax.pdf") != "/home/Documents/tax.pdf" {
		t.Fatalf("after a rename above it: %v", at("tax.pdf"))
	}
	if code, out := anna.json("POST", "/api/move", map[string]any{"paths": []string{"/home/Trip"}, "to": "/home/Documents"}); code != 200 {
		t.Fatalf("move: %d %v", code, out)
	}
	if at("Trip") != "/home/Documents/Trip" || !served("Trip") {
		t.Fatalf("after a move: %v", at("Trip"))
	}
	dav := davAs(t, d, annaID)
	if rec := dav("MOVE", "/dav/Home/Documents/Trip", "", "Destination", "http://example.com/dav/Home/Trip"); rec.Code != 201 {
		t.Fatalf("a computer's move: %d", rec.Code)
	}
	if len(d.shares.walks) != 0 || at("Trip") != "/home/Trip" {
		t.Fatalf("a move over WebDAV was not followed: %v (%d searches)", at("Trip"), len(d.shares.walks))
	}

	// One made outside Drive's sight is found by the mark, at most every shareWalkEvery.
	if err := os.Rename(home+"/Trip", home+"/Documents/Italy"); err != nil {
		t.Fatal(err)
	}
	if state(t, anna, "Italy") != "served" || at("Italy") != "/home/Documents/Italy" || !served("Italy") {
		t.Fatalf("after a rename over SMB: %v", d.shares.of(annaID))
	}
	if err := os.Rename(home+"/Documents/Italy", home+"/Italy 2"); err != nil {
		t.Fatal(err)
	}
	if state(t, anna, "Italy") != "not_found" || served("Italy") {
		t.Fatalf("a second search came at once: %v", d.shares.of(annaID))
	}
	searchNow(d)
	if state(t, anna, "Italy 2") != "served" {
		t.Fatalf("not found by the next search: %v", d.shares.of(annaID))
	}

	// Something new under the old name is not shared, whatever it is called.
	if err := os.Rename(home+"/Italy 2", filepath.Join(filepath.Dir(MountRoot), "away")); err != nil {
		t.Fatal(err)
	}
	put(t, home+"/Italy 2/private.txt", "private")
	searchNow(d)
	mine, _ := sharesOf(t, anna)
	if mine["Italy 2"]["state"] != "not_found" || mine["Italy 2"]["replaced"] != true || served("Italy 2") || markOf(home+"/Italy 2") != "" {
		t.Fatalf("a new folder under the old name: %v", mine["Italy 2"])
	}
	// Shared with the same people again (the page then stops the old one): it has a mark of its own, and Bob sees it.
	private := share(t, anna, "/home/Italy 2", "view", nil)
	if private == trip || markOf(home+"/Italy 2") != private || !served("Italy 2") {
		t.Fatalf("the new folder shared as %s: %v", private, d.shares.of(annaID))
	}
	if rec := anna.do("DELETE", "/api/shares/"+private, nil); rec.Code >= 300 || served("Italy 2") {
		t.Fatalf("stop: %d", rec.Code)
	}
	if err := os.RemoveAll(home + "/Italy 2"); err != nil {
		t.Fatal(err)
	}
	if mine, _ = sharesOf(t, anna); mine["Italy 2"]["state"] != "not_found" || mine["Italy 2"]["replaced"] != nil {
		t.Fatalf("a deleted one: %v", mine["Italy 2"])
	}
	if err := os.Rename(filepath.Join(filepath.Dir(MountRoot), "away"), home+"/Italy 2"); err != nil {
		t.Fatal(err)
	}

	// A copy without the mark is not served; with it, nobody can say which was shared, so neither is.
	put(t, home+"/Italy 2 copy/a.txt", "a")
	if state(t, anna, "Italy 2") != "served" {
		t.Fatal("a copy took the share away")
	}
	if err := unix.Setxattr(home+"/Italy 2 copy", shareMark, []byte(trip), 0); err != nil {
		t.Fatal(err)
	}
	d.shares.follow(annaID, time.Now(), findMarks(home))
	if state(t, anna, "Italy 2") != "twice" || served("Italy 2") {
		t.Fatalf("two with one mark: %v", d.shares.of(annaID))
	}
	// Shared again, the one picked has a share of its own, and the old one goes.
	again := share(t, anna, "/home/Italy 2", "view", nil)
	if all := d.shares.of(annaID); again == trip || len(all) != 2 || state(t, anna, "Italy 2") != "served" {
		t.Fatalf("shared again as %s: %v", again, all)
	}
	// A copy that kept the mark, shared by itself, leaves the first one's share where it is.
	if err := unix.Setxattr(home+"/Italy 2 copy", shareMark, []byte(again), 0); err != nil {
		t.Fatal(err)
	}
	if other := share(t, anna, "/home/Italy 2 copy", "view", nil); other == again || state(t, anna, "Italy 2") != "served" ||
		state(t, anna, "Italy 2 copy") != "served" {
		t.Fatalf("a shared copy: %v", d.shares.of(annaID))
	}
	// Drive's own copies and what goes to the trash carry no share along.
	if code, out := anna.json("POST", "/api/copy", map[string]any{"paths": []string{"/home/Italy 2"}, "to": "/home/Documents"}); code != 200 {
		t.Fatalf("copy: %d %v", code, out)
	}
	if markOf(home+"/Documents/Italy 2") != "" {
		t.Fatal("Drive's copy carries the mark")
	}
	if code, out := anna.json("POST", "/api/delete", map[string]any{"paths": []string{"/home/Italy 2"}}); code != 200 || results(out)[0] != "" {
		t.Fatalf("delete: %d %v", code, out)
	}
	searchNow(d)
	if state(t, anna, "Italy 2") != "not_found" || served("Italy 2") {
		t.Fatal("a deleted folder is still shared")
	}
}

func TestShareWalkEnds(t *testing.T) {
	d, _, sub := webDrive(t)
	anna := signIn(t, d, sub, annaID)
	home := HomePath(annaID)
	for i := range 30 {
		put(t, fmt.Sprintf("%s/a/%02d/x.txt", home, i), "x")
	}
	put(t, home+"/z/found.txt", "z")
	share(t, anna, "/home/z/found.txt", "view", nil)
	before := shareWalkMax
	defer func() { shareWalkMax = before }()
	shareWalkMax = 20
	if err := os.Rename(home+"/z/found.txt", home+"/z/moved.txt"); err != nil {
		t.Fatal(err)
	}
	if state(t, anna, "found.txt") != "not_found" {
		t.Fatalf("the search went past its end: %v", d.shares.of(annaID))
	}
	// A link in the Home is not followed, and Drive's own folder is not looked in.
	shareWalkMax = before
	outside := t.TempDir()
	put(t, outside+"/other.txt", "x")
	id := d.shares.of(annaID)[0].ID
	if err := os.Symlink(outside, home+"/out"); err != nil {
		t.Fatal(err)
	}
	put(t, home+"/.youeye-drive/trash/y/item", "y")
	for _, f := range []string{outside + "/other.txt", home + "/.youeye-drive/trash/y/item"} {
		if err := unix.Setxattr(f, shareMark, []byte(id), 0); err != nil {
			t.Fatal(err)
		}
	}
	if found := findMarks(home)[id]; !slices.Equal(found, []string{"z/moved.txt"}) {
		t.Fatalf("found %v", found)
	}
}

func TestSharesAtConfigRead(t *testing.T) {
	d, c, sub := webDrive(t)
	c.Shared, c.Apps = nil, nil // (their members are people here)
	anna, bob := signIn(t, d, sub, annaID), signIn(t, d, sub, bobID)
	put(t, HomePath(annaID)+"/a.txt", "a")
	put(t, HomePath(annaID)+"/b.txt", "b")
	put(t, HomePath(bobID)+"/bob.txt", "b")
	share(t, anna, "/home/a.txt", "view", map[string]string{bobID: "edit"})
	share(t, anna, "/home/b.txt", "", map[string]string{bobID: "view"})
	share(t, bob, "/home/bob.txt", "view", nil)

	names := func() (out []string) {
		for _, s := range d.shares.list(func(Share) bool { return true }) {
			out = append(out, fmt.Sprintf("%s %v", s.Path, slices.Collect(maps.Keys(s.People))))
		}
		slices.Sort(out)
		return out
	}
	all := names()
	people := c.People
	// Someone being removed, who may come back: their shares stay, and are with no one.
	c.People, c.Keep = people[:1], []string{bobID}
	applyConfig(t, d, c)
	if got := names(); !slices.Equal(got, all) {
		t.Fatalf("someone being removed: %v", got)
	}
	if _, with := sharesOf(t, anna); len(with) != 0 {
		t.Fatalf("Anna still has %v", with)
	}
	// No one at all (a box not set up yet, or people nobody could read) drops nothing.
	c.People, c.Keep = nil, nil
	applyConfig(t, d, c)
	if got := names(); !slices.Equal(got, all) {
		t.Fatalf("a config with no one: %v", got)
	}
	// Gone for good: their shares go, they go from others', and one left without anyone goes too.
	c.People = people[:1]
	applyConfig(t, d, c)
	if got := names(); !slices.Equal(got, []string{"a.txt []"}) {
		t.Fatalf("someone gone for good: %v", got)
	}
	// Someone added later is one of everyone.
	c.People = people
	applyConfig(t, d, c)
	if _, with := sharesOf(t, bob); with["a.txt"]["level"] != "view" || len(with) != 1 {
		t.Fatalf("someone new has %v", with)
	}

	// Storage that is away: shown as that, on both sides.
	away := false
	c.People[0].HomeAvailable = &away
	applyConfig(t, d, c)
	if _, with := sharesOf(t, bob); with["a.txt"]["state"] != "unavailable" {
		t.Fatalf("the owner's storage is away: %v", with)
	}
	if state(t, anna, "a.txt") != "unavailable" {
		t.Fatalf("and for the owner: %v", state(t, anna, "a.txt"))
	}
	if code, out := anna.json("POST", "/api/shares", map[string]any{"path": "/home/b.txt", "everyone": "view"}); code != 503 {
		t.Fatalf("a share from a Home that is away: %d %v", code, out)
	}
}

func TestSharesFileUnreadable(t *testing.T) {
	file := filepath.Join(t.TempDir(), "shares.json")
	good, _ := json.Marshal(sharesFile{Schema: sharesSchema, Shares: []Share{
		{ID: strings.Repeat("a", 24), Owner: annaID, Path: "a", Kind: "file", Everyone: "view", Created: time.Now()},
		{ID: strings.Repeat("b", 24), Owner: annaID, Path: "../b", Kind: "file", Everyone: "view"},
		{ID: "c", Owner: annaID, Path: "c", Kind: "file", Everyone: "view"},
		{ID: strings.Repeat("d", 24), Owner: annaID, Path: ".youeye-drive/trash", Kind: "folder", Everyone: "view"},
		{ID: strings.Repeat("e", 24), Owner: annaID, Path: "e", Kind: "file", Everyone: "own"},
		{ID: strings.Repeat("f", 24), Owner: annaID, Path: "f", Kind: "file", Everyone: "none", People: map[string]string{bobID: "all"}},
	}})
	for name, content := range map[string]string{"good": string(good), "cut": string(good[:40]), "newer": `{"schema":"youeye.drive.shares.v9","shares":[]}`} {
		put(t, file, content)
		_ = os.Remove(file + ".unreadable")
		s := openShares(file, discardLogger())
		if name == "good" {
			if got := s.of(annaID); len(got) != 1 || got[0].Path != "a" {
				t.Fatalf("kept %v", got)
			}
			continue
		}
		if raw, err := os.ReadFile(file + ".unreadable"); len(s.of(annaID)) != 0 || err != nil || string(raw) != content {
			t.Fatalf("%s: not put aside: %v", name, err)
		}
	}
	// A link in its place is not followed.
	target := filepath.Join(t.TempDir(), "other.json")
	put(t, target, string(good))
	_ = os.Remove(file)
	if err := os.Symlink(target, file); err != nil {
		t.Fatal(err)
	}
	if s := openShares(file, discardLogger()); len(s.of(annaID)) != 0 {
		t.Fatal("a link was followed")
	}
}

// A change of a share leaves someone on it who can't use Drive now and may come back.
func TestShareKeepsWhoIsAway(t *testing.T) {
	d, c, sub := webDrive(t)
	anna := signIn(t, d, sub, annaID)
	put(t, HomePath(annaID)+"/Trip/a.txt", "a")
	id := share(t, anna, "/home/Trip", "", map[string]string{bobID: "edit"})
	all := c.People
	for i := range c.Shared {
		c.Shared[i].Members = []string{annaID}
	}
	c.Apps = nil
	c.People, c.Keep = all[:1], []string{bobID}
	applyConfig(t, d, c)
	share(t, anna, "/home/Trip", "view", nil)
	if got, _ := d.shares.get(id); got.People[bobID] != "edit" || got.Everyone != "view" {
		t.Fatalf("while he is away: %v", got)
	}
	c.People, c.Keep = all, nil
	applyConfig(t, d, c)
	share(t, anna, "/home/Trip", "view", nil)
	if got, _ := d.shares.get(id); len(got.People) != 0 {
		t.Fatalf("taken off once he is back: %v", got)
	}
}

// A shared item keeps its name among its owner's others, whatever else is shared or stops being shared.
func TestSharedNamesStay(t *testing.T) {
	d, _, _, anna, id, _, bob, _ := sharedDoc(t)
	home := HomePath(annaID)
	first := func() string { return bob("GET", at(fromAnna+"Budget.docx"), "").Body.String() }
	put(t, home+"/Other/budget.docx", "the other")
	var second string
	for range 12 { // (ids are random: an order by them would show)
		second = share(t, anna, "/home/Other/budget.docx", "edit", nil)
		if got := davList(t, bob, fromAnna); !slices.Equal(got, []string{"Budget.docx", "budget (2).docx"}) || first() != "old" {
			t.Fatalf("%v, the first is %q", got, first())
		}
		anna.json("DELETE", "/api/shares/"+second, nil)
	}
	second = share(t, anna, "/home/Other/budget.docx", "edit", nil)
	d.shares = openShares(filepath.Join(d.StateDir, "shares.json"), discardLogger())
	if got := davList(t, bob, fromAnna); !slices.Equal(got, []string{"Budget.docx", "budget (2).docx"}) {
		t.Fatalf("after a restart: %v", got)
	}
	anna.json("DELETE", "/api/shares/"+id, nil)
	if got := davList(t, bob, fromAnna); !slices.Equal(got, []string{"budget (2).docx"}) {
		t.Fatalf("after the first's Stop sharing: %v", got)
	}
	// Another name of the item is another name of the share, and one whose name is taken by a number gets its own.
	anna.json("POST", "/api/rename", map[string]string{"path": "/home/Other/budget.docx", "name": "Plan.docx"})
	share(t, anna, "/home/Papers/Budget.docx", "edit", nil)
	put(t, home+"/Third/Plan.docx", "x")
	put(t, home+"/Fourth/plan (2).docx", "x")
	share(t, anna, "/home/Third/Plan.docx", "view", nil)
	share(t, anna, "/home/Fourth/plan (2).docx", "view", nil)
	if got := davList(t, bob, fromAnna); !slices.Equal(got, []string{"Budget.docx", "Plan (2).docx", "Plan.docx", "plan (2) (2).docx"}) {
		t.Fatalf("after a rename: %v", got)
	}
}

// The name of a share that ended goes to no other item for a day: a program may have the document open that was there.
func TestEndedNameIsHeld(t *testing.T) {
	d, _, _, anna, id, doc, bob, _ := sharedDoc(t)
	other := HomePath(annaID) + "/C/Budget.docx"
	put(t, other, "C")
	anna.json("DELETE", "/api/shares/"+id, nil)
	c := share(t, anna, "/home/C/Budget.docx", "edit", nil)
	bob("PUT", at(fromAnna+"Budget.docx"), "A's text")
	if read(t, other) != "C" || !slices.Contains(davList(t, bob, fromAnna), "Budget (2).docx") {
		t.Fatalf("%q, %v", read(t, other), davList(t, bob, fromAnna))
	}
	bob.step(t, fromAnna, "DELETE", "Budget.docx", "")
	anna.json("DELETE", "/api/shares/"+c, nil)
	// After a restart too; the item itself has its name back at once, and after the day another may have it.
	d.shares = openShares(filepath.Join(d.StateDir, "shares.json"), discardLogger())
	share(t, anna, "/home/C/Budget.docx", "edit", nil)
	if got := davList(t, bob, fromAnna); !slices.Equal(got, []string{"Budget (2).docx"}) {
		t.Fatalf("after a restart: %v", got)
	}
	id = share(t, anna, "/home/Papers/Budget.docx", "edit", nil)
	if got := davList(t, bob, fromAnna); !slices.Equal(got, []string{"Budget (2).docx", "Budget.docx"}) || bob("GET", at(fromAnna+"Budget.docx"), "").Body.String() != read(t, doc) {
		t.Fatalf("shared again: %v", got)
	}
	anna.json("DELETE", "/api/shares/"+id, nil)
	for i := range d.shares.ended {
		d.shares.ended[i].At = time.Now().Add(-endedKeep - time.Minute)
	}
	put(t, HomePath(annaID)+"/D/Budget.docx", "D")
	share(t, anna, "/home/D/Budget.docx", "edit", nil)
	if got := bob("GET", at(fromAnna+"Budget.docx"), "").Body.String(); got != "D" {
		t.Fatalf("after a day: %q", got)
	}
}

// A name a share had goes to no other item, also not to one in its old place, and never stands in the share's own way.
func TestEndedNameIsTheShares(t *testing.T) {
	_, _, _, anna, _, doc, bob, _ := sharedDoc(t)
	rename := func(at, name string) {
		t.Helper()
		if code, out := anna.json("POST", "/api/rename", map[string]string{"path": "/home/" + at, "name": name}); code != 200 {
			t.Fatal(code, out)
		}
	}
	names := func(want ...string) {
		t.Helper()
		if got := davList(t, bob, fromAnna); !slices.Equal(got, want) {
			t.Fatalf("%q, not %q", got, want)
		}
	}
	rename("Papers/Budget.docx", "budget.docx")
	names("budget.docx")
	rename("Papers/budget.docx", "Old.docx")
	rename("Papers", "Work")
	rename("Work/Old.docx", "Budget.docx")
	names("Budget.docx")
	rename("Work/Budget.docx", "Budget 2025.docx")
	other := HomePath(annaID) + "/Work/Budget.docx"
	put(t, other, "another")
	share(t, anna, "/home/Work/Budget.docx", "edit", nil)
	names("Budget (2).docx", "Budget 2025.docx")
	bob("PUT", at(fromAnna+"Budget.docx"), "text of the old one")
	if read(t, other) != "another" {
		t.Fatalf("%q", read(t, other))
	}
	_ = doc
}

// Nor does it go to a document that was shared all along and is moved to where the other one was.
func TestEndedNameIsNotAnothersShare(t *testing.T) {
	_, _, _, anna, id, doc, bob, _ := sharedDoc(t)
	put(t, path.Dir(doc)+"/Draft.docx", "draft")
	share(t, anna, "/home/Papers/Draft.docx", "edit", nil)
	if code, out := anna.json("DELETE", "/api/shares/"+id, nil); code != 204 {
		t.Fatal(code, out)
	}
	for _, m := range [][2]string{{"Budget.docx", "Old.docx"}, {"Draft.docx", "Budget.docx"}} {
		if code, out := anna.json("POST", "/api/rename", map[string]string{"path": "/home/Papers/" + m[0], "name": m[1]}); code != 200 {
			t.Fatal(code, out)
		}
	}
	if got := davList(t, bob, fromAnna); !slices.Equal(got, []string{"Budget (2).docx"}) {
		t.Fatalf("%q", got)
	}
	bob("PUT", at(fromAnna+"Budget.docx"), "text of the old one")
	if read(t, doc) != "draft" {
		t.Fatalf("%q", read(t, doc))
	}
}

// People of one name keep their folders apart, whoever of them shares.
func TestOwnersOfOneName(t *testing.T) {
	d, c, sub := webDrive(t)
	const other = "00000000-0000-4000-8000-000000000001" // (before Anna in any order)
	c.People = append(c.People, Person{ID: other, Username: "anna2", Name: "Anna", UID: 20003, Home: true})
	if err := os.MkdirAll(HomePath(other), 0o755); err != nil {
		t.Fatal(err)
	}
	applyConfig(t, d, c)
	put(t, HomePath(annaID)+"/a.txt", "a")
	put(t, HomePath(other)+"/b.txt", "b")
	bob := davAs(t, d, bobID)
	share(t, signIn(t, d, sub, annaID), "/home/a.txt", "view", nil)
	before := davList(t, bob, "/dav/Für mich freigegeben")
	share(t, signIn(t, d, sub, other), "/home/b.txt", "view", nil)
	after := davList(t, bob, "/dav/Für mich freigegeben")
	if len(before) != 1 || len(after) != 2 || !slices.Contains(after, before[0]) ||
		bob("GET", at("/dav/Für mich freigegeben/"+before[0]+"/a.txt"), "").Body.String() != "a" {
		t.Fatalf("%q, then %q", before, after)
	}
}

// What a search found is looked at again before it counts: Drive may have renamed the item meanwhile.
func TestSearchMeetsARename(t *testing.T) {
	d, _, sub := webDrive(t)
	anna := signIn(t, d, sub, annaID)
	home := HomePath(annaID)
	put(t, home+"/Trip/a.txt", "a")
	id := share(t, anna, "/home/Trip", "view", nil)
	found := findMarks(home)
	anna.json("POST", "/api/rename", map[string]string{"path": "/home/Trip", "name": "Italy"})
	d.shares.follow(annaID, time.Now(), found)
	if s, _ := d.shares.get(id); s.Path != "Italy" {
		t.Fatalf("the share went back to %q", s.Path)
	}
	// Met at both names by one search, it is still one item.
	d.shares.follow(annaID, time.Now(), map[string][]string{id: {"Trip", "Italy"}})
	if s, _ := d.shares.get(id); s.Path != "Italy" || s.Twice {
		t.Fatalf("met twice: %v", s)
	}
}

// A name no share can have leaves the record as it was, so it is not lost at the next start.
func TestShareUnderAnImpossibleName(t *testing.T) {
	d, _, _, anna, id, _, _, _ := sharedDoc(t)
	var mine davDo = davAs(t, d, annaID)
	mine.step(t, "/dav/Home/Papers/", "MOVE", "Budget.docx", "Bud\x01get.docx")
	d.shares = openShares(filepath.Join(d.StateDir, "shares.json"), discardLogger())
	if s, ok := d.shares.get(id); !ok || s.Path != "Papers/Budget.docx" || state(t, anna, "Budget.docx") != "not_found" {
		t.Fatalf("%v %v", ok, s)
	}
	mine.step(t, "/dav/Home/Papers/", "MOVE", "Bud\x01get.docx", "Budget.docx")
	if state(t, anna, "Budget.docx") != "served" {
		t.Fatalf("back under a name: %s", state(t, anna, "Budget.docx"))
	}
}

// A slow Home holds up its own owner's shares only.
func TestShareLocksAreTheOwners(t *testing.T) {
	d, _, _, _, _, _, _, _ := sharedDoc(t)
	defer d.shares.lock(annaID)()
	done := make(chan struct{})
	go func() { d.shares.lock(bobID)(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("one owner's lock holds another's")
	}
}

// The owner's own program saves over WebDAV by a rename onto the document, and someone in a shared folder over one
// shared by itself: it stays shared.
func TestOwnSaveKeepsTheShare(t *testing.T) {
	d, _, _, anna, id, doc, bob, _ := sharedDoc(t)
	var mine davDo = davAs(t, d, annaID)
	mine.step(t, "/dav/Home/Papers/", "PUT", "n.tmp", "newer")
	mine.step(t, "/dav/Home/Papers/", "MOVE", "n.tmp", "Budget.docx")
	if read(t, doc) != "newer" || markOf(doc) != id || state(t, anna, "Budget.docx") != "served" {
		t.Fatalf("the owner's save: %q, mark %q", read(t, doc), markOf(doc))
	}
	share(t, anna, "/home/Papers", "edit", nil)
	bob.step(t, fromAnna+"Papers/", "PUT", "n.tmp", "newest")
	bob.step(t, fromAnna+"Papers/", "MOVE", "n.tmp", "Budget.docx")
	if read(t, doc) != "newest" || markOf(doc) != id {
		t.Fatalf("an editor's save: %q, mark %q", read(t, doc), markOf(doc))
	}
	// A file that is shared itself stays its own share, and a new file at a name Stop sharing freed is not shared.
	put(t, path.Dir(doc)+"/Two.docx", "two")
	two := share(t, anna, "/home/Papers/Two.docx", "view", nil)
	mine.step(t, "/dav/Home/Papers/", "MOVE", "Two.docx", "Budget.docx")
	if markOf(doc) != two {
		t.Fatalf("one share over another: %q", markOf(doc))
	}
	anna.json("DELETE", "/api/shares/"+two, nil)
	anna.json("DELETE", "/api/shares/"+id, nil)
	mine.step(t, "/dav/Home/Papers/", "PUT", "n.tmp", "private")
	mine.step(t, "/dav/Home/Papers/", "MOVE", "n.tmp", "Budget.docx")
	if markOf(doc) != "" {
		t.Fatalf("shared again: %q", markOf(doc))
	}
}
