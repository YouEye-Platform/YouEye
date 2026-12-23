package drive

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"io/fs"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestNewPasswordShape(t *testing.T) {
	seen := map[string]bool{}
	shape := regexp.MustCompile(`^[a-hj-km-np-z2-9]{5}(-[a-hj-km-np-z2-9]{5}){3}$`)
	for i := 0; i < 200; i++ {
		p, err := NewPassword()
		if err != nil {
			t.Fatal(err)
		}
		if !shape.MatchString(p) || seen[p] {
			t.Fatalf("password %q has the wrong shape or repeats", p)
		}
		seen[p] = true
	}
}

func TestNTHashKnownValue(t *testing.T) {
	// The NT hash of "password", as every SMB implementation computes it.
	if got := NTHash("password"); got != "8846F7EAEE8FB117AD06BDD830B7586C" {
		t.Fatalf("NTHash(password) = %s", got)
	}
}

func TestPasswordHashChecks(t *testing.T) {
	hash, err := HashPassword("abcde-fghjk")
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := CheckPassword(hash, "abcde-fghjk"); !ok || err != nil {
		t.Fatalf("right password refused: %v", err)
	}
	if ok, _ := CheckPassword(hash, "abcde-fghjj"); ok {
		t.Fatal("wrong password accepted")
	}
	for _, bad := range []string{"", "$argon2i$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA",
		"$argon2id$v=19$m=999999999,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA"} {
		if _, err := CheckPassword(bad, "x"); err == nil {
			t.Fatalf("hash %q accepted", bad)
		}
	}
}

func testConfig() *Config {
	return &Config{Schema: ConfigSchema,
		People: []Person{
			{ID: "11111111-1111-4111-8111-111111111111", Username: "anna", Name: "Anna", UID: 20001, Home: true},
			{ID: "22222222-2222-4222-8222-222222222222", Username: "bob.k", Name: "Bob: K", UID: 20002, Home: true},
		},
		Shared: []SharedFolder{
			{Group: "media", Members: []string{"11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"}},
			{Group: "home", Members: []string{"11111111-1111-4111-8111-111111111111"}},
		},
		Apps: []AppFolders{{ID: "jellyfin", Name: "Jellyfin", Folders: []string{"media"}}},
	}
}

func TestConfigValidate(t *testing.T) {
	if err := testConfig().Validate(); err != nil {
		t.Fatal(err)
	}
	cases := map[string]func(c *Config){
		"schema":          func(c *Config) { c.Schema = "youeye.drive.config.v2" },
		"id with slash":   func(c *Config) { c.People[0].ID = "../x" },
		"uid low":         func(c *Config) { c.People[0].UID = 1000 },
		"uid twice":       func(c *Config) { c.People[1].UID = 20001 },
		"username":        func(c *Config) { c.People[0].Username = "Anna~2" },
		"group":           func(c *Config) { c.Shared[0].Group = "../etc" },
		"member unknown":  func(c *Config) { c.Shared[0].Members = []string{"33333333"} },
		"app folder":      func(c *Config) { c.Apps[0].Folders = []string{"photos"} },
		"name newline":    func(c *Config) { c.People[0].Name = "a\nb" },
		"group twice":     func(c *Config) { c.Shared[1].Group = "media" },
		"username twice":  func(c *Config) { c.People[1].Username = "anna" },
		"person id twice": func(c *Config) { c.People[1].ID = c.People[0].ID },
	}
	for name, change := range cases {
		c := testConfig()
		change(c)
		if err := c.Validate(); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// TestControlPanelConfigReads reads config.json as the Control Panel writes it (control-panel/src/lib/drive/config.ts,
// its spec's first case): YouEye ID ids, a folder no one may use yet, an app, people kept.
func TestControlPanelConfigReads(t *testing.T) {
	dir := t.TempDir()
	raw := `{
  "schema": "youeye.drive.config.v1",
  "people": [
    { "id": "10000000-0000-4000-8000-000000000001", "username": "anna", "name": "Anna Smith", "uid": 20000, "home": true }
  ],
  "shared": [
    { "group": "books", "members": [] },
    { "group": "media", "members": ["10000000-0000-4000-8000-000000000001"] }
  ],
  "apps": [ { "id": "jellyfin", "name": "Jellyfin", "folders": ["media"] } ],
  "keep": ["10000000-0000-4000-8000-000000000002", "10000000-0000-4000-8000-000000000003"]
}
`
	path := filepath.Join(dir, "config.json")
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	c, err := ReadConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(c.People) != 1 || len(c.Shared) != 2 || len(c.Keep) != 2 || len(c.Apps) != 1 || len(c.SharedFor(c.People[0].ID)) != 1 {
		t.Fatalf("read %+v", c)
	}
}

func TestStoreAddListRevoke(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "devices.json")
	s, err := OpenStore(path)
	if err != nil {
		t.Fatal(err)
	}
	c := testConfig()
	anna, bob := c.People[0], c.People[1]
	d1, p1, err := s.Add(anna, "  Anna's MacBook ")
	if err != nil {
		t.Fatal(err)
	}
	if d1.Name != "Anna's MacBook" || d1.Login != "anna~1" || d1.NTHash != NTHash(p1) {
		t.Fatalf("device %+v", d1)
	}
	d2, _, _ := s.Add(bob, "Phone")
	if d2.Login != "bob.k~2" {
		t.Fatalf("second login %s", d2.Login)
	}
	if _, _, err := s.Add(anna, ""); err == nil {
		t.Fatal("empty name accepted")
	}
	raw, _ := os.ReadFile(path)
	if bytes.Contains(raw, []byte(p1)) {
		t.Fatal("the password itself was stored")
	}
	if info, _ := os.Stat(path); info.Mode().Perm() != 0o600 {
		t.Fatalf("store mode %v", info.Mode())
	}
	// A reopened store keeps counting: a revoked login's number is never given again.
	if _, err := s.Revoke(anna.ID, d1.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Revoke(anna.ID, d2.ID); err != ErrNoDevice {
		t.Fatalf("revoking another person's device: %v", err)
	}
	s2, err := OpenStore(path)
	if err != nil {
		t.Fatal(err)
	}
	d3, _, _ := s2.Add(anna, "Laptop")
	if d3.Login != "anna~3" {
		t.Fatalf("login after reopen %s", d3.Login)
	}
	if got := s2.List(anna.ID); len(got) != 1 || got[0].ID != d3.ID {
		t.Fatalf("list %+v", got)
	}
	removed, err := s2.Revoke(bob.ID, "")
	if err != nil || len(removed) != 1 {
		t.Fatalf("revoke all: %v %v", removed, err)
	}
}

func TestStoreLimit(t *testing.T) {
	s, _ := OpenStore(filepath.Join(t.TempDir(), "devices.json"))
	p := testConfig().People[0]
	for i := 0; i < MaxDevicesPerPerson; i++ {
		if _, _, err := s.Add(p, "d"); err != nil {
			t.Fatal(err)
		}
	}
	if _, _, err := s.Add(p, "one more"); err != ErrTooManyDevices {
		t.Fatalf("limit: %v", err)
	}
}

func TestRenderSamba(t *testing.T) {
	c := testConfig()
	devices := []Device{
		{ID: "a", PersonID: c.People[0].ID, Name: "Mac", Login: "anna~1", NTHash: NTHash("x"), CreatedAt: time.Unix(1700000000, 0)},
		{ID: "b", PersonID: c.People[1].ID, Name: "PC, office", Login: "bob.k~2", NTHash: NTHash("y")},
		{ID: "c", PersonID: "99999999-removed", Name: "Old", Login: "gone~3", NTHash: NTHash("z")},
	}
	paths := SambaPaths{Run: "/run/x", State: "/var/x", Passdb: "/run/x/smbpasswd", Port: 445,
		Views: "/run/x/views", Free: "/run/x/free", Share: "smith-home", OldShare: "Дом", Apps: "/drive/apps"}
	conf := RenderSmbConf(c, devices, paths)
	for _, want := range []string{"server min protocol = SMB3_00", "server signing = mandatory", "disable netbios = yes",
		"map to guest = never", "smb ports = 445", "inherit acls = no", "follow symlinks = no", "wide links = no",
		"passdb backend = smbpasswd:/run/x/smbpasswd"} {
		if !strings.Contains(conf, want) {
			t.Errorf("smb.conf lacks %q", want)
		}
	}
	if strings.Contains(conf, "gone~3") {
		t.Error("a removed person's device is in smb.conf")
	}
	// One share, named after the box; what computers used before stays, unlisted. No share per household folder.
	sections := smbSections(conf)
	if got := slices.Sorted(maps.Keys(sections)); !slices.Equal(got, []string{"apps", "global", "home", "smith-home", "Дом"}) {
		t.Fatalf("shares %q", got)
	}
	for name, section := range sections {
		if name == "global" {
			continue
		}
		if hidden := strings.Contains(section, "browseable = no"); hidden != (name != "smith-home") {
			t.Errorf("[%s] hidden: %v", name, hidden)
		}
	}
	for _, name := range []string{"smith-home", "Дом"} {
		for _, want := range []string{"path = /run/x/views/%U", "inherit permissions = yes", "map archive = no", "dfree command = /run/x/free",
			"read only = no", `valid users = "anna~1" "bob.k~2"`} {
			if !strings.Contains(sections[name], want) {
				t.Errorf("[%s] lacks %q", name, want)
			}
		}
	}
	if !strings.Contains(sections["home"], "path = %H") || !strings.Contains(sections["apps"], "path = /drive/apps/%U") {
		t.Errorf("the older shares: %s %s", sections["home"], sections["apps"])
	}
	// Where the views can't be mounted, the Home alone is offered, and listed.
	bare := paths
	bare.Views, bare.Apps = "", ""
	if got := smbSections(RenderSmbConf(c, devices, bare)); len(got) != 2 || strings.Contains(got["home"], "browseable") {
		t.Errorf("without views: %q", got)
	}
	pdb := RenderSmbpasswd(c, devices)
	if !strings.Contains(pdb, "anna~1:20001:"+strings.Repeat("X", 32)+":"+NTHash("x")+":[U          ]:LCT-6553F100:") {
		t.Errorf("smbpasswd: %s", pdb)
	}
	if strings.Contains(pdb, "gone~3") {
		t.Error("a removed person's device is in smbpasswd")
	}
	base := "root:x:0:0:root:/root:/sbin/nologin\nnonroot:x:65532:65532:nonroot:/home/nonroot:/sbin/nologin\nold~1:x:20005:20005:x:/drive/home/x:/usr/sbin/nologin\nhousehold:x:1000:1000::/:/x\n"
	passwd := RenderPasswd(base, c, devices)
	if strings.Count(passwd, "household:") != 1 || strings.Contains(passwd, "old~1") || !strings.HasPrefix(passwd, "root:x:0:0") {
		t.Errorf("passwd: %s", passwd)
	}
	if !strings.Contains(passwd, "bob.k~2:x:20002:20002:PC  office:/drive/home/22222222-2222-4222-8222-222222222222:/usr/sbin/nologin") {
		t.Errorf("passwd device line: %s", passwd)
	}
	group := RenderGroup("root:x:0:\nhousehold:x:1000:\n", c, devices)
	if group != "root:x:0:\nhousehold:x:1000:anna~1,bob.k~2\ndrive-20001:x:20001:\ndrive-20002:x:20002:\n" {
		t.Errorf("group: %q", group)
	}
	// No one: valid users names nobody, never empty (which would let everyone in).
	empty := RenderSmbConf(&Config{Schema: ConfigSchema}, nil, paths)
	if strings.Count(empty, "valid users = nobody-at-all") != 4 {
		t.Error("a share of nobody's lets everyone in")
	}
}

// smbSections are an smb.conf's sections by name.
func smbSections(conf string) map[string]string {
	out := map[string]string{}
	for _, part := range strings.Split("\n"+conf, "\n[")[1:] {
		name, body, _ := strings.Cut(part, "]")
		out[name] = body
	}
	return out
}

func TestParseSMBStatus(t *testing.T) {
	raw := []byte(`{"timestamp":"x","sessions":{"3":{"session_id":"3","server_id":{"pid":"4242","task_id":"0"},"uid":20001,"username":"anna~1"},
		"4":{"server_id":{"pid":77},"uid":"20002","username":"bob.k~2"},"5":{"server_id":{"pid":"1"},"uid":20003},
		"6":{"server_id":{"pid":"88"}}}}`)
	got, err := ParseSMBStatus(raw)
	if err != nil {
		t.Fatal(err)
	}
	found := map[int]int{}
	for _, s := range got {
		found[s.PID] = s.UID
	}
	if found[4242] != 20001 || found[77] != 20002 || len(found) != 2 {
		t.Fatalf("sessions %v", found)
	}
}

// A line as smbd 4.22 writes it with `debug syslog format = always`.
const okLine = `2026-12-20T15:20:29.214693+00:00 box smbd[33379]: Auth: [SMB2,(null)] user [WORKGROUP]\[anna~6] at ` +
	`[Sun, 20 Dec 2026 15:20:29.214677 UTC] with [NTLMv2] status [NT_STATUS_OK] workstation [LAPTOP] remote host ` +
	`[ipv4:10.0.0.5:35310] became [YOUEYE-DRIVE]\[anna~6] [S-1-5-21-1-2-3-41002]. local host [ipv4:10.0.0.20:445] `

func TestParseAuthLine(t *testing.T) {
	pid, login, ok := ParseAuthLine(okLine)
	if !ok || pid != 33379 || login != "anna~6" {
		t.Fatalf("got %d %q %v", pid, login, ok)
	}
	// Typed in another case: the same device (Samba matched it case-insensitively).
	typed := strings.Replace(okLine, `user [WORKGROUP]\[anna~6]`, `user [WORKGROUP]\[Anna~6]`, 1)
	if typed == okLine {
		t.Fatal("the test line has no user field to change")
	}
	if _, login, ok := ParseAuthLine(typed); !ok || login != "anna~6" {
		t.Fatalf("Anna~6: %q %v", login, ok)
	}
	bad := map[string]string{
		"wrong password":  strings.Replace(okLine, "NT_STATUS_OK", "NT_STATUS_WRONG_PASSWORD", 1),
		"another account": strings.Replace(okLine, `[YOUEYE-DRIVE]\[anna~6]`, `[YOUEYE-DRIVE]\[bob~2]`, 1),
		// A client that puts a whole fake line in its workstation name.
		"forged in a field": strings.Replace(strings.Replace(okLine, "NT_STATUS_OK", "NT_STATUS_WRONG_PASSWORD", 1),
			"[LAPTOP]", `[x] status [NT_STATUS_OK] workstation [x] remote host [x] became [Y]\[anna~6]`, 1),
		"not smbd":     strings.Replace(okLine, "smbd[", "nmbd[", 1),
		"pid one":      strings.Replace(okLine, "smbd[33379]", "smbd[1]", 1),
		"not a device": strings.ReplaceAll(okLine, "anna~6", "anna"),
	}
	for name, line := range bad {
		if _, _, ok := ParseAuthLine(line); ok {
			t.Errorf("%s: read as a sign-in", name)
		}
	}
}

func TestSessionEnds(t *testing.T) {
	anna, bob := SMBSession{UID: 20001, PID: 10}, SMBSession{UID: 20002, PID: 11}
	revoke := sessionEnds{Devices: map[int]map[string]bool{20001: {"anna~1": true}}}
	cases := []struct {
		name   string
		e      sessionEnds
		s      SMBSession
		logins []string
		ends   bool
	}{
		{"the revoked device", revoke, anna, []string{"anna~1"}, true},
		{"another device of the same person", revoke, anna, []string{"anna~2"}, false},
		{"a device Drive can't tell", revoke, anna, nil, true},
		{"a pid seen for someone else before", revoke, anna, []string{"bob~3"}, true},
		{"another person", revoke, bob, nil, false},
		{"a removed person", sessionEnds{People: map[int]bool{20002: true}}, bob, []string{"bob~3"}, true},
	}
	for _, c := range cases {
		if got := c.e.ends(c.s, c.logins); got != c.ends {
			t.Errorf("%s: ends %v, want %v", c.name, got, c.ends)
		}
	}
}

// Connections that could not be ended, as Samba could not say which there are, are ended at the next try.
func TestSessionEndsAgain(t *testing.T) {
	d, c, _ := testDrive(t)
	d.proc = testProcesses()
	d.SmbstatusPath = filepath.Join(t.TempDir(), "smbstatus")
	says := func(script string) {
		t.Helper()
		if err := os.WriteFile(d.SmbstatusPath, []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	says("exit 1")
	c.People[1].Home = false
	raw, _ := json.Marshal(c)
	if err := os.WriteFile(filepath.Join(d.StateDir, "config.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	uid := c.People[1].UID
	if err := d.Reload(); err == nil || !d.toEnd.People[uid] {
		t.Fatalf("not listed: %v, to end %v", err, d.toEnd)
	}
	if err := d.Reload(); err == nil || !d.toEnd.People[uid] {
		t.Fatalf("not listed again: %v, to end %v", err, d.toEnd)
	}
	says(`echo '{"sessions":{}}'`)
	if err := d.Reload(); err != nil || !d.toEnd.empty() {
		t.Fatalf("listed: %v, to end %v", err, d.toEnd)
	}
}

func TestLostAccess(t *testing.T) {
	before := &Config{Schema: ConfigSchema,
		People: []Person{{ID: "a", Username: "anna", UID: 20001, Home: true}, {ID: "b", Username: "bob", UID: 20002, Home: true},
			{ID: "c", Username: "cleo", UID: 20003, Home: true}, {ID: "d", Username: "dan", UID: 20004, Home: true}},
		Shared: []SharedFolder{{Group: "media", Members: []string{"a", "b", "c", "d"}}}}
	after := &Config{Schema: ConfigSchema,
		People: []Person{{ID: "a", Username: "anna", UID: 20001, Home: true}, {ID: "b", Username: "bob", UID: 20002, Home: false},
			{ID: "c", Username: "cleo", UID: 20003, Home: true}},
		Shared: []SharedFolder{{Group: "media", Members: []string{"a", "b"}}, {Group: "docs", Members: []string{"a"}}}}
	got := lostAccess(before, after).People
	want := map[int]bool{20002: true, 20003: true, 20004: true}
	if len(got) != len(want) {
		t.Fatalf("lost access %v, want %v", got, want)
	}
	for uid := range want {
		if !got[uid] {
			t.Errorf("uid %d keeps its connections", uid)
		}
	}
}

// testDrive is a Drive on temporary folders, without Samba running.
func testDrive(t *testing.T) (*Drive, *Config, string) {
	t.Helper()
	root := t.TempDir()
	MountRoot = filepath.Join(root, "drive")
	t.Cleanup(func() { MountRoot = "/drive" })
	c := testConfig()
	for _, p := range c.People {
		if err := os.MkdirAll(HomePath(p.ID), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, s := range c.Shared {
		if err := os.MkdirAll(SharedPath(s.Group), 0o777); err != nil {
			t.Fatal(err)
		}
	}
	state := filepath.Join(root, "state")
	etc := filepath.Join(root, "etc")
	for _, dir := range []string{state, etc} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	_ = os.WriteFile(filepath.Join(etc, "passwd"), []byte("root:x:0:0:root:/root:/sbin/nologin\n"), 0o644)
	_ = os.WriteFile(filepath.Join(etc, "group"), []byte("root:x:0:\n"), 0o644)
	raw, _ := json.Marshal(c)
	if err := os.WriteFile(filepath.Join(state, "config.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(state, "control-token"), []byte(strings.Repeat("t", 40)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	store, err := OpenStore(filepath.Join(state, "devices.json"))
	if err != nil {
		t.Fatal(err)
	}
	d := &Drive{StateDir: state, store: store, log: discardLogger(), shares: openShares(filepath.Join(state, "shares.json"), discardLogger()),
		Samba: SambaPaths{Conf: filepath.Join(root, "run", "smb.conf"), Passdb: filepath.Join(root, "run", "smbpasswd"),
			Passwd: filepath.Join(etc, "passwd"), Group: filepath.Join(etc, "group"),
			State: filepath.Join(state, "samba"), Run: filepath.Join(root, "run", "samba"), Port: 4455}}
	if os.Geteuid() != 0 {
		t.Skip("Drive sets owners on files: run as root")
	}
	if err := d.Reload(); err != nil {
		t.Fatal(err)
	}
	return d, c, root
}

func control(t *testing.T, h http.Handler, method, path, body string) (int, map[string]any) {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+strings.Repeat("t", 40))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func TestControlAPIAndWebDAV(t *testing.T) {
	d, c, _ := testDrive(t)
	h := d.controlHandler()
	anna, bob := c.People[0], c.People[1]

	// No token, a wrong token: refused.
	req := httptest.NewRequest("GET", "/internal/v1/status", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("no token: %d", rec.Code)
	}
	req.Header.Set("Authorization", "Bearer "+strings.Repeat("u", 40))
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("wrong token: %d", rec.Code)
	}

	code, out := control(t, h, "POST", "/internal/v1/people/"+anna.ID+"/devices", `{"name":"Anna's MacBook"}`)
	if code != http.StatusCreated {
		t.Fatalf("add: %d %v", code, out)
	}
	password := out["password"].(string)
	device := out["device"].(map[string]any)
	login := device["login"].(string)
	if _, leaked := device["ntHash"]; leaked {
		t.Fatal("the API answered with a hash")
	}
	if code, _ := control(t, h, "POST", "/internal/v1/people/nobody/devices", `{"name":"x"}`); code != http.StatusNotFound {
		t.Fatalf("add for someone not in the config: %d", code)
	}
	pdb, _ := os.ReadFile(d.Samba.Passdb)
	if !strings.Contains(string(pdb), login+":20001:") {
		t.Fatalf("smbpasswd after add: %s", pdb)
	}
	code, out = control(t, h, "GET", "/internal/v1/people/"+anna.ID+"/devices", "")
	if code != 200 || len(out["devices"].([]any)) != 1 {
		t.Fatalf("list: %d %v", code, out)
	}

	dav := http.HandlerFunc(d.serveDAV)
	do := func(method, path, user, pass, body string, headers ...string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		if user != "" {
			req.SetBasicAuth(user, pass)
		}
		for i := 0; i+1 < len(headers); i += 2 {
			req.Header.Set(headers[i], headers[i+1])
		}
		rec := httptest.NewRecorder()
		dav.ServeHTTP(rec, req)
		return rec
	}
	if rec := do("PROPFIND", "/dav/", "", "", "", "Depth", "1"); rec.Code != http.StatusUnauthorized {
		t.Fatalf("no sign-in: %d", rec.Code)
	}
	if rec := do("PUT", "/dav/home/notes.txt", login, password, "hello"); rec.Code != http.StatusCreated {
		t.Fatalf("PUT home: %d %s", rec.Code, rec.Body)
	}
	info, err := os.Stat(filepath.Join(HomePath(anna.ID), "notes.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if uid, gid := owner(info); uid != anna.UID || gid != anna.UID {
		t.Fatalf("home file owner %d:%d", uid, gid)
	}
	if rec := do("GET", "/dav/home/notes.txt", login, password, ""); rec.Code != 200 || rec.Body.String() != "hello" {
		t.Fatalf("GET home: %d %q", rec.Code, rec.Body)
	}
	if rec := do("MKCOL", "/dav/media/films", login, password, ""); rec.Code != http.StatusCreated {
		t.Fatalf("MKCOL media: %d", rec.Code)
	}
	if rec := do("PUT", "/dav/media/films/a.mkv", login, password, "film"); rec.Code != http.StatusCreated {
		t.Fatalf("PUT media: %d", rec.Code)
	}
	info, _ = os.Stat(filepath.Join(SharedPath("media"), "films", "a.mkv"))
	if uid, gid := owner(info); uid != HouseholdUID || gid != HouseholdGID {
		t.Fatalf("shared file owner %d:%d", uid, gid)
	}
	if info.Mode().Perm()&0o020 == 0 {
		t.Fatalf("shared file is not open to the household group: %v", info.Mode())
	}
	// A move between Home and a shared folder is refused before anything is deleted (the client copies instead); a
	// move inside one works; a move onto a top folder is refused and deletes nothing.
	if rec := do("PUT", "/dav/media/notes.txt", login, password, "theirs"); rec.Code != http.StatusCreated {
		t.Fatalf("PUT media notes: %d", rec.Code)
	}
	if rec := do("MOVE", "/dav/home/notes.txt", login, password, "", "Destination", "http://example.com/dav/media/notes.txt",
		"Overwrite", "T"); rec.Code != http.StatusBadGateway {
		t.Fatalf("MOVE across folders: %d", rec.Code)
	}
	if raw, _ := os.ReadFile(filepath.Join(SharedPath("media"), "notes.txt")); string(raw) != "theirs" {
		t.Fatalf("the destination of a refused move changed: %q", raw)
	}
	if rec := do("MOVE", "/dav/media/films", login, password, "", "Destination", "/dav/home", "Overwrite", "T"); rec.Code != http.StatusForbidden {
		t.Fatalf("MOVE onto Home itself: %d", rec.Code)
	}
	if rec := do("GET", "/dav/home/notes.txt", login, password, ""); rec.Code != 200 {
		t.Fatalf("Home lost a file to a refused move: %d", rec.Code)
	}
	if rec := do("MOVE", "/dav/home/notes.txt", login, password, "", "Destination", "/dav/home/moved.txt"); rec.Code != http.StatusCreated {
		t.Fatalf("MOVE inside Home: %d %s", rec.Code, rec.Body)
	}
	if rec := do("MOVE", "/dav/home/moved.txt", login, password, "", "Destination", "/dav/home/notes.txt"); rec.Code != http.StatusCreated {
		t.Fatalf("MOVE back: %d", rec.Code)
	}
	// A copy or move onto the source itself, written another way, is refused and deletes nothing (the handler would
	// remove the destination, which is the source, before copying).
	if rec := do("MKCOL", "/dav/home/photos", login, password, ""); rec.Code != http.StatusCreated {
		t.Fatalf("MKCOL photos: %d", rec.Code)
	}
	if rec := do("PUT", "/dav/home/photos/a.jpg", login, password, "jpeg"); rec.Code != http.StatusCreated {
		t.Fatalf("PUT photo: %d", rec.Code)
	}
	for _, tc := range [][3]string{
		{"COPY", "/dav/home/photos", "/dav/home/photos/"},
		{"COPY", "/dav/home/photos/", "/dav/home/photos"},
		{"COPY", "/dav/home/photos", "/dav/home/./photos"},
		{"MOVE", "/dav/home/photos", "/dav/home/photos/"},
		{"COPY", "/dav/media/films", "/dav/media/films/"},
	} {
		code := do(tc[0], tc[1], login, password, "", "Destination", tc[2]).Code
		if rec := do("GET", "/dav/home/photos/a.jpg", login, password, ""); rec.Code != 200 || rec.Body.String() != "jpeg" {
			t.Fatalf("%s %s → %s lost the photo (answer %d)", tc[0], tc[1], tc[2], code)
		}
		if rec := do("GET", "/dav/media/films/a.mkv", login, password, ""); rec.Code != 200 {
			t.Fatalf("%s %s → %s lost the film (answer %d)", tc[0], tc[1], tc[2], code)
		}
		if code != http.StatusForbidden {
			t.Fatalf("%s %s → %s: %d", tc[0], tc[1], tc[2], code)
		}
	}
	// The top lists Home and the Library, which has the shared folders; it can't be written; names can't leave a root.
	rec = do("PROPFIND", "/dav/", login, password, "", "Depth", "1")
	if rec.Code != http.StatusMultiStatus || !strings.Contains(rec.Body.String(), "/dav/Home/") ||
		!strings.Contains(rec.Body.String(), "/dav/Library/") || strings.Contains(rec.Body.String(), "media") ||
		strings.Contains(rec.Body.String(), "/dav/home") {
		t.Fatalf("PROPFIND top: %d %s", rec.Code, rec.Body)
	}
	rec = do("PROPFIND", "/dav/Library/", login, password, "", "Depth", "1")
	if rec.Code != http.StatusMultiStatus || !strings.Contains(rec.Body.String(), "/dav/Library/media/") ||
		!strings.Contains(rec.Body.String(), "/dav/Library/home/") {
		t.Fatalf("PROPFIND the Library: %d %s", rec.Code, rec.Body)
	}
	for _, home := range []string{"/dav/home/", "/dav/HOME/", "/dav/Home/"} {
		if rec := do("PROPFIND", home, login, password, "", "Depth", "1"); rec.Code != http.StatusMultiStatus || !strings.Contains(rec.Body.String(), "photos") {
			t.Fatalf("PROPFIND %s: %d", home, rec.Code)
		}
	}
	if rec := do("PUT", "/dav/top.txt", login, password, "x"); rec.Code < 400 {
		t.Fatalf("PUT at the top: %d", rec.Code)
	}
	if rec := do("DELETE", "/dav/home", login, password, ""); rec.Code < 400 {
		t.Fatalf("DELETE home itself: %d", rec.Code)
	}
	if err := os.Symlink("/etc", filepath.Join(HomePath(anna.ID), "etc")); err != nil {
		t.Fatal(err)
	}
	if rec := do("GET", "/dav/home/etc/passwd", login, password, ""); rec.Code == 200 {
		t.Fatal("a link out of the Home was followed")
	}
	if rec := do("GET", "/dav/home/../../etc/passwd", login, password, ""); rec.Code == 200 {
		t.Fatal("a name with .. reached outside")
	}

	// Bob signs in with his own device: he sees his Home, not Anna's, and not the folder only Anna is a member of.
	_, out = control(t, h, "POST", "/internal/v1/people/"+bob.ID+"/devices", `{"name":"PC"}`)
	bobLogin, bobPass := out["device"].(map[string]any)["login"].(string), out["password"].(string)
	if rec := do("GET", "/dav/home/notes.txt", bobLogin, bobPass, ""); rec.Code != http.StatusNotFound {
		t.Fatalf("Bob reads Anna's file: %d", rec.Code)
	}
	if rec := do("PROPFIND", "/dav/home_shared/", bobLogin, bobPass, "", "Depth", "0"); rec.Code != http.StatusNotFound {
		t.Fatalf("Bob sees a folder he is not a member of: %d", rec.Code)
	}
	if rec := do("GET", "/dav/home/notes.txt", login, bobPass, ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("Anna's login with Bob's password: %d", rec.Code)
	}

	// Samba can't be written: the revoke fails and changes nothing (the device stays, so it can be revoked again).
	passdb := d.Samba.Passdb
	d.Samba.Passdb = filepath.Join(t.TempDir(), "missing", "smbpasswd")
	if code, _ := control(t, h, "DELETE", "/internal/v1/people/"+anna.ID+"/devices/"+device["id"].(string), ""); code != http.StatusInternalServerError {
		t.Fatalf("revoke with Samba unwritable: %d", code)
	}
	d.Samba.Passdb = passdb
	if len(d.store.List(anna.ID)) != 1 {
		t.Fatal("a revoke that failed to reach Samba removed the device")
	}
	// Revoked: refused at once, even with the password cached.
	if code, _ := control(t, h, "DELETE", "/internal/v1/people/"+anna.ID+"/devices/"+device["id"].(string), ""); code != 200 {
		t.Fatalf("revoke: %d", code)
	}
	if rec := do("GET", "/dav/home/notes.txt", login, password, ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("revoked device: %d", rec.Code)
	}
	pdb, _ = os.ReadFile(d.Samba.Passdb)
	if strings.Contains(string(pdb), login+":") {
		t.Fatal("revoked login still in smbpasswd")
	}

	// Bob removed from the config: his device signs in nowhere, and is kept in the store.
	c.People = c.People[:1]
	c.Shared[0].Members = []string{anna.ID}
	c.Keep = []string{bob.ID}
	raw, _ := json.Marshal(c)
	_ = os.WriteFile(filepath.Join(d.StateDir, "config.json"), raw, 0o600)
	if code, out := control(t, h, "POST", "/internal/v1/reload", ""); code != 200 {
		t.Fatalf("reload: %d %v", code, out)
	}
	if rec := do("GET", "/dav/home/", bobLogin, bobPass, ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("removed person's device: %d", rec.Code)
	}
	if len(d.store.List(bob.ID)) != 1 {
		t.Fatal("a removed person's devices were dropped before the removal finished")
	}
	passwd, _ := os.ReadFile(d.Samba.Passwd)
	if strings.Contains(string(passwd), bobLogin) {
		t.Fatal("removed person's login still in passwd")
	}
	// A config Drive can't apply is refused, and the last one stays.
	_ = os.WriteFile(filepath.Join(d.StateDir, "config.json"), []byte(`{"schema":"youeye.drive.config.v1","people":[{"id":"../x","username":"x","uid":1}]}`), 0o600)
	if code, _ := control(t, h, "POST", "/internal/v1/reload", ""); code != http.StatusUnprocessableEntity {
		t.Fatalf("bad config: %d", code)
	}
	if _, ok := d.currentConfig().Person(anna.ID); !ok {
		t.Fatal("a refused config replaced the last good one")
	}
	_, _ = io.Copy(io.Discard, rec.Body)
}

func TestHomeTopIsThePersonsAlone(t *testing.T) {
	_, c, _ := testDrive(t)
	info, err := os.Stat(HomePath(c.People[0].ID))
	if err != nil {
		t.Fatal(err)
	}
	if uid, _ := owner(info); uid != c.People[0].UID || info.Mode().Perm() != 0o700 {
		t.Fatalf("home top %d %v", uid, info.Mode())
	}
}

func TestProcessesOutput(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	p := testProcesses()
	out, err := p.Output(ctx, 5*time.Second, "/bin/sh", "-c", "echo hello")
	if err != nil || strings.TrimSpace(string(out)) != "hello" {
		t.Fatalf("output %q %v", out, err)
	}
	if _, err := p.Output(ctx, 5*time.Second, "/bin/sh", "-c", "exit 3"); err == nil {
		t.Fatal("a failed command reported success")
	}
	if _, err := p.Output(ctx, 200*time.Millisecond, "/bin/sh", "-c", "sleep 5"); err == nil {
		t.Fatal("a command past its time was not stopped")
	}
}

func TestReloadForgetsPeopleGoneForGood(t *testing.T) {
	d, c, _ := testDrive(t)
	anna, bob := c.People[0], c.People[1]
	if _, _, err := d.store.Add(anna, "Laptop"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := d.store.Add(bob, "Phone"); err != nil {
		t.Fatal(err)
	}
	write := func(c *Config) {
		raw, _ := json.Marshal(c)
		if err := os.WriteFile(filepath.Join(d.StateDir, "config.json"), raw, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := d.Reload(); err != nil {
			t.Fatal(err)
		}
	}
	// Bob removed (restorable): out of People, in Keep: his device stays, but signs in nowhere.
	kept := testConfig()
	kept.People = kept.People[:1]
	kept.Shared = []SharedFolder{{Group: "media", Members: []string{anna.ID}}}
	kept.Apps = nil
	kept.Keep = []string{bob.ID}
	write(kept)
	if len(d.store.List(bob.ID)) != 1 {
		t.Fatal("a kept person's device password was deleted")
	}
	pdb, _ := os.ReadFile(d.Samba.Passdb)
	if strings.Contains(string(pdb), "bob.k~") {
		t.Fatalf("a kept person's device still signs in to Samba: %s", pdb)
	}
	// A config with no one in it deletes nothing.
	write(&Config{Schema: ConfigSchema})
	if len(d.store.List(anna.ID)) != 1 || len(d.store.List(bob.ID)) != 1 {
		t.Fatal("an empty config deleted device passwords")
	}
	// Bob gone for good while the store can't be written: his device password is out all the same, and the config is
	// applied (the reload does not fail); it is saved at the next write.
	kept.Keep = nil
	storePath := d.store.path
	d.store.path = filepath.Join(t.TempDir(), "missing", "devices.json")
	write(kept)
	if len(d.store.List(bob.ID)) != 0 || len(d.store.List(anna.ID)) != 1 {
		t.Fatalf("after Bob is gone: bob %d, anna %d", len(d.store.List(bob.ID)), len(d.store.List(anna.ID)))
	}
	if cur := d.currentConfig(); cur == nil || len(cur.People) != 1 {
		t.Fatal("the config was not applied while the store could not be written")
	}
	d.store.path = storePath
	d.store.Flush()
	if reopened, _ := OpenStore(storePath); len(reopened.List(bob.ID)) != 0 {
		t.Fatal("the unsaved removal of Bob's device was not saved by the next write")
	}
	// Keep naming someone also in People is refused.
	bad := testConfig()
	bad.Keep = []string{anna.ID}
	if err := bad.Validate(); err == nil {
		t.Fatal("a person both in People and Keep accepted")
	}
}

func TestCopyMoveRefused(t *testing.T) {
	f := &davFS{roots: map[string]davRoot{}, dav: &node{made: true}}
	for _, key := range []string{"home", "media", "home_shared", "films"} {
		dir := t.TempDir()
		for _, name := range []string{"a", "a.txt", "x"} {
			_ = os.WriteFile(filepath.Join(dir, name), nil, 0o600)
		}
		root, err := os.OpenRoot(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer root.Close()
		f.roots[key] = davRoot{root: root, key: key, volume: dir}
		f.dav.add(&node{name: key, key: key})
	}
	for _, tc := range []struct {
		src, dst string
		want     int
	}{
		{"/dav/home/a/b", "/dav/home/a", http.StatusForbidden},
		{"/dav/home/a", "/dav/home/a/b", http.StatusForbidden},
		{"/dav/home/a", "/dav/home/ab", 0},
		{"/dav/home/gone", "/dav/home/a.txt", http.StatusNotFound},
		{"/dav/nowhere/a", "/dav/home/a.txt", http.StatusNotFound},
		{"/dav/home/a", "/dav/nowhere/a", http.StatusForbidden},
		{"/dav/home/a.txt", "/dav/home/b/a.txt", 0},
		{"/dav/home/a.txt", "https://box.example/dav/home/c.txt", 0},
		{"/dav/home/a.txt", "/dav/media/a.txt", http.StatusBadGateway},
		{"/dav/media/x", "/dav/home_shared/x", http.StatusBadGateway},
		{"/dav/media/x", "/dav/media", http.StatusForbidden},
		{"/dav/media", "/dav/films/media", http.StatusForbidden},
		{"/dav/home/../media/x", "/dav/home/x", http.StatusBadGateway},
		{"/dav/home/x", "/dav/", http.StatusForbidden},
		{"/dav/home/x", "", 0},
		{"/dav/home/x", "/elsewhere/x", 0},
		{"/dav/home/a", "/dav/home/a/", http.StatusForbidden},
		{"/dav/home/a", "/dav/home/./a", http.StatusForbidden},
	} {
		req := httptest.NewRequest("MOVE", "/", nil)
		req.URL.Path = tc.src
		if tc.dst != "" {
			req.Header.Set("Destination", tc.dst)
		}
		if got := f.copyMoveRefused(req); got != tc.want {
			t.Errorf("MOVE %s → %s: %d, want %d", tc.src, tc.dst, got, tc.want)
		}
	}
	for _, tc := range []struct {
		src, dst string
		want     int
	}{
		{"/dav/home/a.txt", "/dav/media/a.txt", 0},
		{"/dav/home", "/dav/media/home-copy", 0},
		{"/dav/home/a/b", "/dav/home/a", http.StatusForbidden},
		{"/dav/home/a", "/dav/home/a/b", http.StatusForbidden},
		{"/dav/home/a", "/dav/home", http.StatusForbidden},
		{"/dav/home/a", "/dav/home/c", 0},
		{"/dav/", "/dav/home/x", http.StatusForbidden},
		{"/dav/home/photos", "/dav/home/photos/", http.StatusForbidden},
		{"/dav/home/photos/", "/dav/home/photos", http.StatusForbidden},
		{"/dav/media/x", "/dav/media//x", http.StatusForbidden},
	} {
		req := httptest.NewRequest("COPY", "/", nil)
		req.URL.Path = tc.src
		req.Header.Set("Destination", tc.dst)
		if got := f.copyMoveRefused(req); got != tc.want {
			t.Errorf("COPY %s → %s: %d, want %d", tc.src, tc.dst, got, tc.want)
		}
	}
}

func TestWriteSambaFollowsTheImage(t *testing.T) {
	dir := t.TempDir()
	paths := SambaPaths{Conf: filepath.Join(dir, "smb.conf"), Passdb: filepath.Join(dir, "smbpasswd"),
		Passwd: filepath.Join(dir, "passwd"), Group: filepath.Join(dir, "group"),
		State: filepath.Join(dir, "state"), Run: filepath.Join(dir, "run"), Port: 445}
	c := testConfig()
	devices := []Device{{ID: "a", PersonID: c.People[0].ID, Name: "Mac", Login: "anna~1", NTHash: NTHash("x")}}
	image := "root:x:0:0:root:/root:/sbin/nologin\n"
	if err := os.WriteFile(paths.Passwd, []byte(image), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(paths.Group, []byte("root:x:0:\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := WriteSamba(paths, c, devices); err != nil {
			t.Fatal(err)
		}
	}
	passwd, _ := os.ReadFile(paths.Passwd)
	if strings.Count(string(passwd), "household:") != 1 || strings.Count(string(passwd), "anna~1:") != 1 {
		t.Fatalf("Drive's lines stacked: %s", passwd)
	}
	// The container is replaced with a newer image, which has a user the old one didn't.
	if err := os.WriteFile(paths.Passwd, []byte(image+"nonroot:x:65532:65532::/home/nonroot:/sbin/nologin\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := WriteSamba(paths, c, devices); err != nil {
		t.Fatal(err)
	}
	passwd, _ = os.ReadFile(paths.Passwd)
	if !strings.Contains(string(passwd), "nonroot:x:65532") || strings.Count(string(passwd), "household:") != 1 {
		t.Fatalf("the new image's own lines were lost: %s", passwd)
	}
	group, _ := os.ReadFile(paths.Group)
	if strings.Count(string(group), "drive-20001:") != 1 {
		t.Fatalf("group: %s", group)
	}
}

// A revoke whose store write fails still keeps the device out: WebDAV refuses it, a later Samba write leaves it out,
// and the save is retried (by the same revoke again, or by the next write).
func TestRevokeNotSavedStaysRevoked(t *testing.T) {
	d, c, _ := testDrive(t)
	h := d.controlHandler()
	anna := c.People[0]
	var devices [2]map[string]any
	for i := range devices {
		code, out := control(t, h, "POST", "/internal/v1/people/"+anna.ID+"/devices", `{"name":"Device"}`)
		if code != http.StatusCreated {
			t.Fatalf("add: %d", code)
		}
		devices[i] = out
	}
	login := devices[0]["device"].(map[string]any)["login"].(string)
	password := devices[0]["password"].(string)
	id := devices[0]["device"].(map[string]any)["id"].(string)
	storePath := d.store.path
	d.store.path = filepath.Join(t.TempDir(), "missing", "devices.json")

	if code, _ := control(t, h, "DELETE", "/internal/v1/people/"+anna.ID+"/devices/"+id, ""); code != http.StatusInternalServerError {
		t.Fatalf("revoke with the store unwritable: %d", code)
	}
	if _, _, ok := d.signIn(context.Background(), login, password); ok {
		t.Fatal("WebDAV still signs in a revoked device whose removal was not saved")
	}
	// The other device signs in over WebDAV with its login typed in another case.
	if _, _, ok := d.signIn(context.Background(), strings.ToUpper(devices[1]["device"].(map[string]any)["login"].(string)[:1])+
		devices[1]["device"].(map[string]any)["login"].(string)[1:], devices[1]["password"].(string)); !ok {
		t.Fatal("a login typed in another case is refused over WebDAV")
	}
	if err := d.applyDevices(); err != nil {
		t.Fatal(err)
	}
	if pdb, _ := os.ReadFile(d.Samba.Passdb); strings.Contains(string(pdb), login+":") {
		t.Fatal("the next Samba write put the revoked login back")
	}
	if len(d.store.List(anna.ID)) != 1 {
		t.Fatalf("list after an unsaved revoke: %d", len(d.store.List(anna.ID)))
	}
	// The same revoke again, with the disk back: saved now.
	d.store.path = storePath
	if code, out := control(t, h, "DELETE", "/internal/v1/people/"+anna.ID+"/devices/"+id, ""); code != 200 {
		t.Fatalf("revoke again: %d %v", code, out)
	}
	reopened, err := OpenStore(storePath)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := reopened.ByLogin(login); ok {
		t.Fatal("the retried revoke was not saved")
	}
	if code, _ := control(t, h, "DELETE", "/internal/v1/people/"+anna.ID+"/devices/"+id, ""); code != http.StatusNotFound {
		t.Fatalf("revoke of a saved removal: %d", code)
	}

	// Unsaved again, then Flush (the session loop) saves it.
	other := devices[1]["device"].(map[string]any)
	d.store.path = filepath.Join(t.TempDir(), "missing", "devices.json")
	if code, _ := control(t, h, "DELETE", "/internal/v1/people/"+anna.ID+"/devices/"+other["id"].(string), ""); code != http.StatusInternalServerError {
		t.Fatalf("second unsaved revoke: %d", code)
	}
	d.store.path = storePath
	d.store.Flush()
	reopened, _ = OpenStore(storePath)
	if _, ok := reopened.ByLogin(other["login"].(string)); ok {
		t.Fatal("Flush did not save the unsaved revoke")
	}

	// Unsaved again, then a reload that forgets no one saves it all the same.
	code, out := control(t, h, "POST", "/internal/v1/people/"+anna.ID+"/devices", `{"name":"Third"}`)
	if code != http.StatusCreated {
		t.Fatalf("add: %d", code)
	}
	third := out["device"].(map[string]any)
	d.store.path = filepath.Join(t.TempDir(), "missing", "devices.json")
	if code, _ := control(t, h, "DELETE", "/internal/v1/people/"+anna.ID+"/devices/"+third["id"].(string), ""); code != http.StatusInternalServerError {
		t.Fatalf("third unsaved revoke: %d", code)
	}
	// A reload while the store still can't be written applies the config all the same.
	if err := d.Reload(); err != nil {
		t.Fatalf("a reload failed on an unsaved revoke: %v", err)
	}
	d.store.path = storePath
	if err := d.Reload(); err != nil {
		t.Fatal(err)
	}
	reopened, _ = OpenStore(storePath)
	if _, ok := reopened.ByLogin(third["login"].(string)); ok {
		t.Fatal("the reload did not save the unsaved revoke")
	}
}

// A file that can't be given to the new uid (a damaged one) is passed over: the rest of the Home is the person's,
// and Reload still applies the config for everyone.
func TestReloadReownsAHomeWithADamagedFile(t *testing.T) {
	d, c, _ := testDrive(t)
	anna := c.People[0]
	home := HomePath(anna.ID)
	const old = 20007
	for _, name := range []string{"bad.bin", "good.txt"} {
		if err := os.WriteFile(filepath.Join(home, name), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{".", "bad.bin", "good.txt"} {
		if err := os.Lchown(filepath.Join(home, name), old, old); err != nil {
			t.Fatal(err)
		}
	}
	previous := lchownInHome
	lchownInHome = func(root *os.Root, name string, uid, gid int) error {
		if name == "bad.bin" {
			return syscall.EIO
		}
		return previous(root, name, uid, gid)
	}
	defer func() { lchownInHome = previous }()
	if err := d.Reload(); err != nil {
		t.Fatalf("one damaged file failed the reload for everyone: %v", err)
	}
	for name, want := range map[string]int{".": anna.UID, "good.txt": anna.UID, "bad.bin": old} {
		info, err := os.Lstat(filepath.Join(home, name))
		if err != nil {
			t.Fatal(err)
		}
		if uid, _ := owner(info); uid != want {
			t.Errorf("%s: uid %d, want %d", name, uid, want)
		}
	}
}

// failingDirFS lists every folder but one.
type failingDirFS struct {
	fs.FS
	fail string
}

func (f failingDirFS) ReadDir(name string) ([]fs.DirEntry, error) {
	if name == f.fail {
		return nil, syscall.EIO
	}
	return fs.ReadDir(f.FS, name)
}

// A Home that can't be listed at all keeps its top as it is (its old owner's), so the next reload tries again.
func TestReloadRetriesAHomeThatCantBeListed(t *testing.T) {
	d, c, _ := testDrive(t)
	anna := c.People[0]
	home := HomePath(anna.ID)
	const old = 20007
	if err := os.WriteFile(filepath.Join(home, "a.txt"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{".", "a.txt"} {
		if err := os.Lchown(filepath.Join(home, name), old, old); err != nil {
			t.Fatal(err)
		}
	}
	previous := homeFS
	homeFS = func(root *os.Root) fs.FS { return failingDirFS{root.FS(), "."} }
	if err := d.Reload(); err != nil {
		t.Fatal(err)
	}
	if info, _ := os.Lstat(home); func() int { u, _ := owner(info); return u }() != old {
		t.Fatal("the top of a Home that could not be listed was given away: it would never be tried again")
	}
	homeFS = previous
	if err := d.Reload(); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{".", "a.txt"} {
		info, _ := os.Lstat(filepath.Join(home, name))
		if uid, _ := owner(info); uid != anna.UID {
			t.Errorf("%s after the retry: uid %d", name, uid)
		}
	}
}

// A Home restored under another uid (the backup's) gets its files given to the person's uid at the next reload; a
// file of someone else, and whatever a link points to outside the Home, stay as they are.
func TestReloadReownsARestoredHome(t *testing.T) {
	d, c, _ := testDrive(t)
	anna := c.People[0]
	home := HomePath(anna.ID)
	const old = 20007
	outside := filepath.Join(t.TempDir(), "outside")
	if err := os.WriteFile(outside, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(outside, old, old); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, "photos", "2026"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"photos/2026/a.jpg", "notes.txt", "household.txt"} {
		if err := os.WriteFile(filepath.Join(home, name), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(outside, filepath.Join(home, "link")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{".", "photos", "photos/2026", "photos/2026/a.jpg", "notes.txt", "link"} {
		if err := os.Lchown(filepath.Join(home, name), old, old); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Chown(filepath.Join(home, "household.txt"), HouseholdUID, HouseholdGID); err != nil {
		t.Fatal(err)
	}
	if err := d.Reload(); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{".", "photos", "photos/2026", "photos/2026/a.jpg", "notes.txt", "link"} {
		info, err := os.Lstat(filepath.Join(home, name))
		if err != nil {
			t.Fatal(err)
		}
		if uid, gid := owner(info); uid != anna.UID || gid != anna.UID {
			t.Errorf("%s: %d:%d, want %d", name, uid, gid, anna.UID)
		}
	}
	info, _ := os.Lstat(filepath.Join(home, "household.txt"))
	if uid, gid := owner(info); uid != HouseholdUID || gid != HouseholdGID {
		t.Errorf("someone else's file changed owner: %d:%d", uid, gid)
	}
	info, _ = os.Stat(outside)
	if uid, _ := owner(info); uid != old {
		t.Errorf("a file outside the Home changed owner through a link: %d", uid)
	}
}
