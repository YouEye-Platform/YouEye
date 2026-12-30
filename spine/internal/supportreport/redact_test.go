package supportreport

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func testRedactor() *Redactor {
	r := newRedactorWithSalt([]byte("test-salt-0123456789abcdef012345"))
	r.AddTerm(TermUser, "alice")
	r.AddTerm(TermUser, "bob.smith")
	r.AddTerm(TermEmail, "alice@family.example")
	r.AddTerm(TermName, "Alice Liddell")
	r.AddTerm(TermDomain, "home.example")
	r.AddTerm(TermDomain, "brave-otter.youeye.me")
	r.AddTerm(TermName, "Dev") // a surname that is also a word: never hashed alone
	return r
}

// The personal data and secrets a box's logs and records hold today, each in the shapes it
// appears in. None of the needles may survive redaction.
var corpus = []struct {
	text    string
	needles []string
}{
	{`[Login] Successful login for alice from 192.168.1.23`, []string{"alice", "192.168.1.23"}},
	{`[Login] Failed login for user "bob.smith" from 203.0.113.77 (attempt 3)`, []string{"bob.smith", "203.0.113.77"}},
	{`[SSO] callback: user=alice email=alice@family.example`, []string{"alice", "alice@family.example"}},
	{`[Incus] DELETE /1.0/instances/app-nextcloud by alice`, []string{"alice"}},
	{`[Domain] changed domain to home.example; control.home.example now answers`, []string{"home.example"}},
	{`[Names] lease brave-otter.youeye.me renewed`, []string{"brave-otter"}},
	{`dns record nextcloud.home.example -> 192.168.1.40`, []string{"home.example", "192.168.1.40"}},
	{`[Market] source https://alice:hunter2@git.home.example/markets.git added by alice`, []string{"hunter2", "alice", "home.example"}},
	{`upstream body: {"access_token":"ya29.a0AfH6SMBxyz","refresh_token":"1//0gLzAbc"}`, []string{"ya29.a0AfH6SMBxyz", "1//0gLzAbc"}},
	{`Authorization: Bearer abcdefghijklmnop0123456789`, []string{"abcdefghijklmnop0123456789"}},
	{`HQ key hqk_4f2c9a7d1e3b5a6c8d0e2f4a`, []string{"hqk_4f2c9a7d1e3b5a6c8d0e2f4a"}},
	{`github token ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ012345`, []string{"ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ012345"}},
	{`id_token eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2lnbmF0dXJl`, []string{"eyJhbGciOiJSUzI1NiJ9", "eyJzdWIiOiJhbGljZSJ9", "c2lnbmF0dXJl"}},
	{`GET /auth/callback?code=4/0AY0e-g7xyz&state=s3cr3tState`, []string{"4/0AY0e-g7xyz", "s3cr3tState"}},
	// A notification token: in the path of an address, encoded in another one, as a query value, a header and a password.
	{`POST http://10.88.0.1:3001/api/apps/v1/notify/webhook/yena_Zk3v9Qw1xR7tB2nM5pL8sD4fG6hJ0aC-eUyIoPqRsTu?to=ben 200`, []string{"Zk3v9Qw1xR7tB2nM5pL8sD4fG6hJ0aC-eUyIoPqRsTu"}},
	{`GET /api/apps/v1/notify/apprise/yena_Zk3v9Qw1xR7tB2nM5pL8sD4fG6hJ0aC-eUyIoPqRsTu/status urls=json%3A%2F%2F10.88.0.1%2Fwebhook%2Fyenp_-k3v9Qw1xR7tB2nM5pL8sD4fG6hJ0aCeUyIoPqRsTu`, []string{"Zk3v9Qw1xR7tB2nM5pL8sD4fG6hJ0aC-eUyIoPqRsTu", "k3v9Qw1xR7tB2nM5pL8sD4fG6hJ0aCeUyIoPqRsTu"}},
	{`POST /api/apps/v1/notify/gotify/message?token=yena_Zk3v9Qw1xR7tB2nM5pL8sD4fG6hJ0aC-eUyIoPqRsTu X-Gotify-Key: yena_Zk3v9Qw1xR7tB2nM5pL8sD4fG6hJ0aC-eUyIoPqRsTu`, []string{"Zk3v9Qw1xR7tB2nM5pL8sD4fG6hJ0aC-eUyIoPqRsTu"}},
	{`Authorization: Bearer yenp_-k3v9Qw1xR7tB2nM5pL8sD4fG6hJ0aCeUyIoPqRsTu ntfy://:yena_Zk3v9Qw1xR7tB2nM5pL8sD4fG6hJ0aC-eUyIoPqRsTu@10.88.0.1/x`, []string{"k3v9Qw1xR7tB2nM5pL8sD4fG6hJ0aCeUyIoPqRsTu", "Zk3v9Qw1xR7tB2nM5pL8sD4fG6hJ0aC-eUyIoPqRsTu"}},
	{`password=CorrectHorse9 token=t0k3nValue secret: shh-its-secret`, []string{"CorrectHorse9", "t0k3nValue", "shh-its-secret"}},
	{`"password": "Tr0ub4dor&3", "client_secret": "cs_live_123456"`, []string{"Tr0ub4dor&3", "cs_live_123456"}},
	{"-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----", []string{"MIIEvQIBADANBgkqhkiG9w0BAQEFAASC"}},
	{"-----BEGIN CERTIFICATE-----\nMIIDdzCCAl+gAwIBAgIEAgAAuTANBgkq\n-----END CERTIFICATE-----", []string{"MIIDdzCCAl+gAwIBAgIEAgAAuTANBgkq"}},
	{`postgres://youeye:pgPassw0rd@10.23.221.5:5432/youeye`, []string{"pgPassw0rd", "10.23.221.5"}},
	{`link/ether 52:54:00:ab:cd:ef brd ff:ff:ff:ff:ff:ff`, []string{"52:54:00:ab:cd:ef"}},
	{`inet6 2a02:810d:4b3f:e100:5054:ff:feab:cdef/64 scope global`, []string{"2a02:810d:4b3f:e100:5054:ff:feab:cdef"}},
	{`inet6 fe80::5054:ff:feab:cdef/64 scope link`, []string{"fe80::5054:ff:feab:cdef"}},
	{`Mail from Alice Liddell <alice@family.example> to someone@elsewhere.example`, []string{"Alice Liddell", "alice@family.example", "someone@elsewhere.example"}},
	{`resolving mybox.duckdns.org failed`, []string{"mybox.duckdns.org"}},
	{`Basic YWxpY2U6aHVudGVyMg==`, []string{"YWxpY2U6aHVudGVyMg=="}},
	{`cookie: youeye_session=abcdef0123456789abcdef`, []string{"abcdef0123456789abcdef"}},
	{`ALICE logged in`, []string{"ALICE"}},
	{`carrier-grade 100.64.12.34 seen`, []string{"100.64.12.34"}},
	{`ipv4.dhcp.ranges: 10.23.221.100-10.23.221.254`, []string{"10.23.221.100", "10.23.221.254"}},
	{`listen [fe80::1]:8080 and 2001:db8::5`, []string{"fe80::1", "2001:db8::5"}},
	// Disk serials in /dev/disk/by-id names.
	{`	  ata-Samsung_SSD_860_EVO_500GB_S3Z1NB0K123456X-part4  ONLINE       0     0     0`, []string{"S3Z1NB0K123456X"}},
	{`	  nvme-Samsung_SSD_980_1TB_S64ANS0T123456X_1-part4  ONLINE`, []string{"S64ANS0T123456X"}},
	{`creating pool on /dev/disk/by-id/nvme-eui.0025388b91b2c1a2-part4`, []string{"0025388b91b2c1a2"}},
	{`vdev wwn-0x5002538e40a1b2c3-part1 and scsi-SATA_WDC_WD40EFRX-68N_WD-WCC7K1234567`, []string{"5002538e40a1b2c3", "WCC7K1234567"}},
	{`usb-SanDisk_Cruzer_Blade_4C530001234567891234-0:0-part1 is busy`, []string{"4C530001234567891234"}},
	// A name typed at a failed sign-in, known account or not.
	{`pamtester[812]: pam_unix(login:auth): authentication failure; logname= uid=0 euid=0 tty= ruser=dave rhost=carol-laptop  user=nobody`, []string{"nobody", "dave", "carol-laptop"}},
	{`pam_unix(login:auth): check pass; user unknown; user=Mallory.Typed`, []string{"Mallory.Typed"}},
	{`sshd[90]: Failed password for invalid user erin from 192.168.1.9 port 50122 ssh2`, []string{"erin"}},
	{`login[77]: FAILED LOGIN (1) on '/dev/tty1' FOR 'frank', Authentication failure`, []string{"frank"}},
	// Control Panel lines from before 0.6.21 when the platform database is down and no account is learned.
	{`Successful login for user "carol" from IP 192.168.1.23`, []string{"carol"}},
	{`Failed login attempt for user "carol2" from a local or unknown address`, []string{"carol2"}},
	{`SSO login successful for "grace" (admin: true)`, []string{"grace"}},
	{`User "heidi" logged out`, []string{"heidi"}},
	{`sh -c "echo \"Successful login for user \\\"carolx\\\" from\""; {"msg":"User \"heidi2\" logged out"}`, []string{"carolx", "heidi2"}},
	{`[rate-limit] Admin "ivan" reset this Control Panel process's attempt limits (3 entries cleared)`, []string{"ivan"}},
	{`[Pi-Hole] DNS record added: nas.lan → 192.168.1.50 by judy`, []string{"judy"}},
	{`[Pi-Hole] disabled by mike for 30s`, []string{"mike"}},
	{`sh -c "echo \"[Pi-Hole] disabled by mike2 for 30s\""`, []string{"mike2"}},
	{`[SSO] callback: user=oscar`, []string{"oscar"}},
	{`youeye-ui node[2000]: SSO login: "peggy"`, []string{"peggy"}},
	{`[Incus] DELETE /1.0/instances/app-x by quentin`, []string{"quentin"}},
	{`getUserGroups called for rupert - use groups from login result`, []string{"rupert"}},
	// Every cookie value.
	{`set-cookie youeye_session=Zm9vYmFyYmF6cXV4; Path=/; HttpOnly`, []string{"Zm9vYmFyYmF6cXV4"}},
	{`Cookie: theme=dark; youeye_session=c2Vzc2lvbnZhbHVl; csrf=abcdef123`, []string{"c2Vzc2lvbnZhbHVl", "abcdef123", "dark"}},
	{`GET / connect.sid=s%3Aabcdefgh12345 PHPSESSID=0123456789abcdef`, []string{"abcdefgh12345", "0123456789abcdef"}},
	// Cookies behind escaped quotes and in a JSON header map or Go's %v of one.
	{`upstream said "{\"cookie\":\"theme=dark; csrf=abcdef123\"}"`, []string{"dark", "abcdef123"}},
	{`{"headers":{"Cookie":["theme=dark; csrf=abcdef124"]}}`, []string{"dark", "abcdef124"}},
	{`header map[Cookie:[theme=dark; csrf=abcdef125]]`, []string{"dark", "abcdef125"}},
	// A list of two or more cookies (json.Marshal of an http.Header), plain and escaped, with an Expires date.
	{`"Set-Cookie":["youeye_session=s3ss10nv4l; Path=/","csrf=y12345; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/","theme=d4rkm0de"]`, []string{"s3ss10nv4l", "y12345", "d4rkm0de"}},
	{`{\"Set-Cookie\":[\"a=b1234\",\"c=d5678\"]}`, []string{"b1234", "d5678"}},
	{`"Cookie":["a=b1235","c=d5679"]`, []string{"b1235", "d5679"}},
	{`map[Set-Cookie:[a=b1236; Expires=Wed, 21 Oct 2026 07:28:00 GMT c=d5680; Path=/]]`, []string{"b1236", "d5680"}},
	// Secret keys in JSON written into a line, and argv.
	{`{"pass":"hunter22","adminPass":"Adm1nPass","pwd":"pw0rd","accessKey":"AKIAEXAMPLE1","encryptionKey":"ek-123456","signingKey":"sk_sign_99"}`, []string{"hunter22", "Adm1nPass", "pw0rd", "AKIAEXAMPLE1", "ek-123456", "sk_sign_99"}},
	{`DB_PASS=s3cretdb MYSQL_PWD=r00tpw`, []string{"s3cretdb", "r00tpw"}},
	// JSON with escaped quotes inside a line (a %q-quoted body).
	{`upstream said "{\"access_token\":\"ya29.escaped1\",\"adminPass\":\"AdmEsc4pe\"}"`, []string{"ya29.escaped1", "AdmEsc4pe"}},
	{`password=abc\def4 pass=ghi\jkl5`, []string{"def4", "jkl5"}},
	// Escaped text: an escape's letter is not part of the address or the name after it.
	{`"detail":"STREAM x\n192.168.10.83   DGRAM\n\talice logged in\r\nfe80::5054:ff:feab:cdef"`, []string{"192.168.10.83", "alice", "fe80::5054"}},
	{`exec: mariadb-admin --user=root --password hunter33 status`, []string{"hunter33"}},
	{`restic --access-key AKIA2EXAMPLE --repo /x`, []string{"AKIA2EXAMPLE"}},
	// SSH keys: the comment without a TLD, and the key itself (code hosts publish keys per user).
	{`authorized ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl carol@laptop`, []string{"carol@laptop", "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl"}},
	{`"key":"sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAIEX Carol's phone"`, []string{"Carol", "AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAIEX"}},
	// Household and newer TLDs.
	{`resolving carol-laptop.fritz.box and carol.example.ai, peer.example.gg, x.example.so, y.example.to, nas.home.box`, []string{"carol-laptop", "carol.example", "peer.example", "x.example", "y.example", "nas.home"}},
	// IPv4-mapped IPv6 is one address.
	{`client ::ffff:192.168.1.23 connected`, []string{"192.168.1.23", "ffff"}},
	// A quoted secret keeps none of its words, also escaped, cut or holding an escape.
	{`password: "correct horse battery"`, []string{"correct", "horse", "battery"}},
	{`"passphrase":"one two three"`, []string{"one", "two", "three"}},
	{`upstream said "{\"passphrase\":\"one2 two2 three2\"}"`, []string{"one2", "two2", "three2"}},
	{`{"adminPass":"open sesame now","client_secret":"say \"hi there\" ok"}`, []string{"open", "sesame", "now", "hi", "there", "ok"}},
	{`{\"passphrase\":\"one3\ttwo3\"}`, []string{"one3", "two3"}},
	{`secret='alpha beta' password: "cut horse`, []string{"alpha", "beta", "cut", "horse"}},
	// A value that starts with a token another filter removes still goes whole; names that only contain "cookie".
	{`{"passphrase":"sk-abcdefghij1234 second3 third3"}`, []string{"second3", "third3"}},
	{`{"password":"ghp_abcdefghijkl1234\n192.168.1.5 rest4"}`, []string{"192.168.1.5", "rest4"}},
	{`{"cookie_secret":"one5 two5 three5"} COOKIE_SECRET="alpha5 beta5"`, []string{"one5", "two5", "three5", "alpha5", "beta5"}},
	{`password='ab6'\''cd6 ef6' next`, []string{"ab6", "cd6", "ef6"}},
	// Stray quotes in prose before a secret never make its quoted value bare.
	{`can't load: secret='a7 b7 c7'; O'Neil api_key='k7 k8'`, []string{"a7", "b7", "c7", "k7", "k8"}},
	{`{"msg":"can't"} password='a8 b8 c8'`, []string{"a8", "b8", "c8"}},
	{`monitor 27" screen password="a9 b9 c9"; cmd='say "hi' token="d9 e9"`, []string{"a9", "b9", "c9", "d9", "e9"}},
	{`msg="unterminated password="a10 b10 c10"`, []string{"a10", "b10", "c10"}},
	// …also when the value starts with a space, a backslash or an escaped quote.
	{`can't load: secret=' a11 b11'; 27" screen password=" hunter11 two11"`, []string{"a11", "b11", "hunter11", "two11"}},
	{`5" disk {"secret":"\"a12 b12\" c12"} it's: token=',abc12 def12'`, []string{"a12", "b12", "c12", "abc12", "def12"}},
	{`5\" disk \"secret\":\" a13 b13\" O'Neil api_key='\x41bc13 def13'`, []string{"a13", "b13", "x41bc13", "def13"}},
	// Cookie values behind escaped quotes, in a list cut before its ']', and quoted values.
	{`"Set-Cookie":["a=\"q1\"","c=d2"]`, []string{"q1", "d2"}},
	{`"Set-Cookie":["a=b1237","c=d5681"`, []string{"b1237", "d5681"}},
	{`"Set-Cookie":["c=d2b","a=\"q1b\""]`, []string{"d2b", "q1b"}},
	{`{\"Cookie\":\"a=\\\"q1c\\\"; b=x2c\"}`, []string{"q1c", "x2c"}},
	{`Cookie: b=x2d; a="q1d"; c=x3d`, []string{"x2d", "q1d", "x3d"}},
}

func TestRedactorCorpusLeavesNoPersonalDataOrSecrets(t *testing.T) {
	r := testRedactor()
	for _, c := range corpus {
		got := r.Text(c.text)
		for _, needle := range c.needles {
			if strings.Contains(strings.ToLower(got), strings.ToLower(needle)) {
				t.Errorf("redaction left %q in\n  in:  %s\n  out: %s", needle, c.text, got)
			}
		}
	}
}

func TestRedactorKeepsWhatDiagnosisNeeds(t *testing.T) {
	r := testRedactor()
	keep := []string{
		`youeye.service: Main process exited, code=exited, status=1/FAILURE`,
		`core-update stage failed: manifest sha256 4753723d55fcd22ce8092ba208be2a4275481c8cc66dd7ee2c21786653d354d6 mismatch`,
		`release 0.6.21-dev.3 from https://releases.youeye.me/stable/index.json`,
		`pulling ghcr.io/linuxserver/sonarr:4.0.15`,
		`listen tcp 127.0.0.1:3000: bind: address already in use`,
		`progress.json written, console.log rotated, youeye-control.service restarted`,
		`zpool default ONLINE 12.3G used`,
		`at 2026-11-27T03:29:04Z after 12:01:45`,
		`/dev/sda4 6102624 1312988 23% /`,
		`[market] official: accepted https://market.youeye.me/ at sequence 1795540`,
		// What the new filters must leave alone.
		`usb-storage 1-1:1.0: USB Mass Storage device detected; virtio-pci 0000:00:05.0: enabling device`,
		`/dev/disk/by-path/pci-0000:00:17.0-ata-1 nvme-cli 2.4`,
		`pam_unix(sudo:session): session opened for user root(uid=0) by (uid=0)`,
		`sudo: TTY=pts/0 ; PWD=/root ; USER=root ; COMMAND=/usr/bin/ls`,
		`adduser --disabled-password --gecos "" svc; bypass=1 compass: north`,
		`no session cookie; redirect to /login?next=/settings`,
		`dlopen(/usr/lib/x86_64-linux-gnu/security/pam_unix.so) and libpam.so ok`,
		`search fritz.box`,
		`listening on ::ffff:127.0.0.1 and 0.0.0.0`,
		`postgres: user=youeye database=youeye`,
		// An empty secret or cookie list says only that it is empty.
		`"Set-Cookie":[] "password":"" token: ''`,
		// A quote after a secret's name that closes the text around it opens no value.
		`msg="empty token=" status=1 level=error`,
		`{"msg":"missing api_key=","level":"error","code":"E1"}`,
		`{\"msg\":\"missing api_key=\",\"level\":\"error\"}`,
		`level=error msg="missing token=" path="/x" code=500`,
		`level=error msg="bad api_key=" err="denied" status=403`,
	}
	for _, line := range keep {
		if got := r.Text(line); got != line {
			t.Errorf("redaction changed a line it should keep\n  in:  %s\n  out: %s", line, got)
		}
	}
}

func TestRedactorTokensAreStableWithinAReportAndSaltedAcross(t *testing.T) {
	a := testRedactor()
	one := a.Text("login for alice")
	two := a.Text("alice signed out")
	tokA := strings.TrimPrefix(one, "login for ")
	if !strings.HasPrefix(tokA, "<user:") || !strings.HasPrefix(two, tokA) {
		t.Fatalf("same user should get the same token within a report: %q vs %q", one, two)
	}
	b := newRedactorWithSalt([]byte("another-salt-0123456789abcdef012"))
	b.AddTerm(TermUser, "alice")
	if got := b.Text("login for alice"); got == one {
		t.Fatalf("a different salt must give a different token: %q", got)
	}
	if strings.Contains(a.Hash(TermUser, "alice"), "alice") {
		t.Fatal("hash leaks the value")
	}
}

func TestRedactorIPClasses(t *testing.T) {
	r := testRedactor()
	cases := map[string]string{
		"192.168.1.5": "<ip-private:", "10.0.0.1": "<ip-private:", "8.8.4.4": "<ip-public:",
		"169.254.1.1": "<ip-link-local:", "100.64.0.9": "<ip-cgnat:", "fd00::1": "<ip-private:",
	}
	for in, prefix := range cases {
		if got := r.Text("addr " + in); !strings.HasPrefix(got, "addr "+prefix) {
			t.Errorf("%s -> %s, want prefix %s", in, got, prefix)
		}
	}
	for _, keep := range []string{"127.0.0.1", "::1", "0.0.0.0"} {
		if got := r.Text("addr " + keep); got != "addr "+keep {
			t.Errorf("%s should stay, got %s", keep, got)
		}
	}
}

// Removing cookie values keeps the line's own shape: JSON stays JSON, a Go map keeps its brackets.
func TestRedactorCookiesKeepTheShape(t *testing.T) {
	r := testRedactor()
	cases := map[string]string{
		`{"headers":{"Cookie":["theme=dark; csrf=abcdef124"]}}`:                                `{"headers":{"Cookie":["<removed:secret>; csrf=<removed:cookie>"]}}`,
		`header map[Cookie:[theme=dark; csrf=abcdef125]]`:                                      `header map[Cookie:[<removed:secret>; csrf=<removed:cookie>]]`,
		`upstream said "{\"cookie\":\"theme=dark; csrf=abcdef123\"}"`:                          `upstream said "{\"cookie\":\"<removed:secret>; csrf=<removed:cookie>\"}"`,
		`"Set-Cookie":["a=b1234","c=d5678"],"Host":"x"`:                                        `"Set-Cookie":["<removed:secret>","c=<removed:cookie>"],"Host":"x"`,
		`{\"Set-Cookie\":[\"a=b1234\",\"c=d5678\"]}`:                                           `{\"Set-Cookie\":[\"<removed:secret>\",\"c=<removed:cookie>\"]}`,
		`"Set-Cookie":["csrf=y12345; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/","t=d4rk"]`: `"Set-Cookie":["<removed:secret>; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/","t=<removed:cookie>"]`,
		`{"Cookie":"a=b1234","Host":"x=y"}`:                                                    `{"Cookie":"<removed:secret>","Host":"x=y"}`,
		`"Set-Cookie":["a=\"q1\"","c=d2"]`:                                                     `"Set-Cookie":["<removed:secret>","c=<removed:cookie>"]`,
		`"Set-Cookie":["a=b1234","c=d5678"`:                                                    `"Set-Cookie":["<removed:secret>","c=<removed:cookie>"`,
		`"Set-Cookie":[]`:                                                                      `"Set-Cookie":[]`,
		`"Set-Cookie":["c=d2","a=\"q1\""]`:                                                     `"Set-Cookie":["<removed:secret>","a=\"<removed:cookie>\""]`,
		`Cookie: b=x2; a="q1"; c=x3`:                                                           `Cookie: <removed:secret>; a="<removed:cookie>"; c=<removed:cookie>`,
		`map[Set-Cookie:[a=b1236; Path=/ c=d5680`:                                              `map[Set-Cookie:[<removed:secret>; Path=/ c=<removed:cookie>`,
		// A quoted cookie value with a space or a comma goes whole (Python's http.cookies writes a="x y").
		`Cookie: b=x; a="q1 q2"; c=x3`:                             `Cookie: <removed:secret>; a="<removed:cookie>"; c=<removed:cookie>`,
		`Cookie: b=x; a="q1, q2"; c=x3`:                            `Cookie: <removed:secret>; a="<removed:cookie>"; c=<removed:cookie>`,
		`"Set-Cookie":["c=d2","a=\"q1 q2\""]`:                      `"Set-Cookie":["<removed:secret>","a=\"<removed:cookie>\""]`,
		`{\"Cookie\":\"b=x; a=\\\"q1 q2\\\"\"}`:                    `{\"Cookie\":\"<removed:secret>; a=\\\"<removed:cookie>\\\"\"}`,
		`"Set-Cookie":["c=d2","a=\"q1 q2\"; Path=/","e=f5"]`:       `"Set-Cookie":["<removed:secret>","a=\"<removed:cookie>\"; Path=/","e=<removed:cookie>"]`,
		`Set-Cookie: s=v1; a="q1 q2"; Path=/; Max-Age=3600`:        `Set-Cookie: <removed:secret>; a="<removed:cookie>"; Path=/; Max-Age=3600`,
		`Cookie: b=x; a="cut q2`:                                   `Cookie: <removed:secret>; a="<removed:cookie>`,
		`map[Cookie:[b=x; a="q1 q2"; c=x3]]`:                       `map[Cookie:[<removed:secret>; a="<removed:cookie>"; c=<removed:cookie>]]`,
		"Cookie: s=x; a=\"q1 q2\"; Cookie: s=y; a=\"q3 q4\"; c=x5": `Cookie: <removed:secret>; a="<removed:cookie>"; Cookie: <removed:secret>; a="<removed:cookie>"; c=<removed:cookie>`,
		`level=info msg="set cookie a=" path=/x code=1`:            `level=info msg="set cookie a=" path=/x code=1`,
	}
	for in, want := range cases {
		if got := r.Text(in); got != want {
			t.Errorf("\n  in:   %s\n  got:  %s\n  want: %s", in, got, want)
		}
	}
}

// A quoted secret value goes whole, to its matching closing quote, and the line around it stays.
func TestRedactorQuotedSecretValues(t *testing.T) {
	r := testRedactor()
	cases := map[string]string{
		`password: "correct horse battery"`:                          `password: "<removed:secret>"`,
		`"passphrase":"one two three"`:                               `"passphrase":"<removed:secret>"`,
		`{\"passphrase\":\"one two three\",\"next\":\"v\"}`:          `{\"passphrase\":\"<removed:secret>\",\"next\":\"v\"}`,
		`"password":"say \"hi there\" ok","next":"v"`:                `"password":"<removed:secret>","next":"v"`,
		`"password":"a\\","host":"192.168.1.5"`:                      `"password":"<removed:secret>","host":"<ip-private:26790301>"`,
		`"adminPass":"open sesame now", "bypass":"a b"`:              `"adminPass":"<removed:secret>", "bypass":"a b"`,
		`secret='a b c' next`:                                        `secret='<removed:secret>' next`,
		`{\"passphrase\":\"one\ttwo\",\"host\":\"a\n192.168.1.5\"}`:  `{\"passphrase\":\"<removed:secret>\",\"host\":\"a\n<ip-private:26790301>\"}`,
		"password: \"cut horse\n":                                    "password: \"<removed:secret>\n",
		`password=abc\n192.168.1.5 token: "Bearer abcdefghijklmn" x`: `password=<removed:secret>\n<ip-private:26790301> token: "<removed:secret>" x`,
		`{"msg":"api_key=YWJjZA==","next":"keep me"}`:                `{"msg":"api_key=<removed:secret>","next":"keep me"}`,
		`{\"msg\":\"api_key=YWJjZA==\",\"next\":\"keep me\"}`:        `{\"msg\":\"api_key=<removed:secret>\",\"next\":\"keep me\"}`,
		`{"a":"b\n","token":"c d"}`:                                  `{"a":"b\n","token":"<removed:secret>"}`,
		`password='ab'\''cd ef' next`:                                `password='<removed:secret>' next`,
		`{"passphrase":"sk-abcdefghij1234 second third"}`:            `{"passphrase":"<removed:secret>"}`,
		`{"secret":"\"a b\" c"}`:                                     `{"secret":"<removed:secret>"}`,
	}
	for in, want := range cases {
		if got := r.Text(in); got != want {
			t.Errorf("\n  in:   %s\n  got:  %s\n  want: %s", in, got, want)
		}
	}
}

// The mapped and plain forms of one IPv4 address get one token of the IPv4 class.
func TestRedactorIPv4MappedIsOneAddress(t *testing.T) {
	r := testRedactor()
	mapped, plain := r.Text("a ::ffff:192.168.1.23 b"), r.Text("a 192.168.1.23 b")
	if mapped != plain || !strings.Contains(plain, "<ip-private:") {
		t.Fatalf("mapped %q, plain %q", mapped, plain)
	}
}

// A disk serial hashes to the same token in a by-id name as in a JSON serial field, and the model stays.
func TestRedactorDiskSerialMatchesTheSerialField(t *testing.T) {
	r := testRedactor()
	text := r.Text("ata-Samsung_SSD_860_EVO_500GB_S3Z1NB0K123456X-part4")
	field := r.JSON(map[string]any{"serial": "S3Z1NB0K123456X"}).(map[string]any)["serial"].(string)
	if text != "ata-Samsung_SSD_860_EVO_500GB_"+field+"-part4" {
		t.Fatalf("text %q, field %q", text, field)
	}
}

func TestRedactorJSONFieldsByName(t *testing.T) {
	r := newRedactorWithSalt([]byte("json-salt-0123456789abcdef012345"))
	raw := `{
	  "accounts": [{"username": "carol", "admin": true, "password_hash": "$y$j9T$abc", "uid": 2001, "has_password": true}],
	  "root_password_hash": "$y$j9T$def",
	  "domain": "carol-house.example",
	  "site_name": "Carol's Box",
	  "names": {"fqdn": "quiet-fox.youeye.me", "privateKeyPem": "-----BEGIN EC PRIVATE KEY-----\nAAAA\n-----END EC PRIVATE KEY-----"},
	  "target_serial": "WD-WX12345678",
	  "note": "carol changed the domain to carol-house.example from 192.168.0.7",
	  "status": "healthy", "count": 3, "token_type": "Bearer", "password_ssh": true,
	  "install": {"pass": "hunter22", "adminPass": "Adm1nPass", "pwd": "pw0rd", "DB_PWD": "dbpw0rd", "accessKey": "AKIAEXAMPLE1",
	    "encryptionKey": "ek-123456", "signingKey": "sign-123456", "bypass": "cache", "compass": "north"}
	}`
	v, err := decodeJSON([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	r.Learn(v)
	out, _ := json.Marshal(r.JSON(v))
	s := string(out)
	for _, needle := range []string{"carol", "$y$j9T", "carol-house", "Carol's Box", "quiet-fox", "AAAA", "WD-WX12345678", "192.168.0.7",
		"hunter22", "Adm1nPass", "pw0rd", "dbpw0rd", "AKIAEXAMPLE1", "ek-123456", "sign-123456"} {
		if strings.Contains(strings.ToLower(s), strings.ToLower(needle)) {
			t.Errorf("JSON redaction left %q: %s", needle, s)
		}
	}
	for _, keep := range []string{`"bypass":"cache"`, `"compass":"north"`, `"status":"healthy"`, `"count":3`, `"admin":true`, `"uid":2001`, `"has_password":true`, `"password_ssh":true`} {
		if !strings.Contains(s, keep) {
			t.Errorf("JSON redaction lost %s: %s", keep, s)
		}
	}
}

func TestRedactorCountsWhatItRemoved(t *testing.T) {
	r := testRedactor()
	r.Text("alice from 192.168.1.2 password=x1y2z3")
	c := r.Counts()
	if c[TermUser] != 1 || c["ip_private"] != 1 || c["secret_value"] != 1 {
		t.Fatalf("counts = %v", c)
	}
	if r.TermCounts()[TermUser] != 2 {
		t.Fatalf("term counts = %v", r.TermCounts())
	}
}

// One long line full of secrets (a JSON dump on one line) is redacted in one pass, not one rescan per secret: the
// quotes before each value are counted as the line is read.
func TestRedactorLongSecretLineIsLinear(t *testing.T) {
	r := testRedactor()
	for _, unit := range []string{`{"token":"abcd","x":"y"},`, `{\"token\":\"abcd\",\"x\":\"y\"},`, `Cookie: s=x; a="abcd q2"; `, `"Set-Cookie":["s=x","a=\"abcd q2\"", `} {
		line := strings.Repeat(unit, (1<<20)/len(unit))
		start := time.Now()
		out := r.Text(line)
		if took := time.Since(start); took > 8*time.Second {
			t.Errorf("a %d-byte line took %v", len(line), took)
		}
		if strings.Contains(out, "abcd") {
			t.Errorf("a token value is left in the long line")
		}
	}
}

// A value that holds another "=" is removed whole, and the scan goes on after it (it once cut the line out of range).
func TestRedactorCodeValueHoldingAnEquals(t *testing.T) {
	r := NewRedactor()
	for _, line := range []string{"GET /cb?state=code=abcdefghij 200", "sid=sid=abcdefghi", "session=a=b=c=d=e=f=g=h=i next=1"} {
		got := r.Text(line)
		for _, secret := range []string{"abcdefghij", "abcdefghi", "a=b=c=d"} {
			if strings.Contains(got, secret) {
				t.Errorf("%q: %q is still there in %q", line, secret, got)
			}
		}
	}
}

// Offsets found in the lowered line are the line's own, also after letters whose lower case is longer (İ).
func TestRedactorNameValuesAfterLettersThatLowerLonger(t *testing.T) {
	r := NewRedactor()
	for _, line := range []string{
		strings.Repeat("İ", 20) + " state=abcdefghijklmnopqrstuvwxyz",
		"İİİİ code=abcdefghijklmnop",
		"İİİİ Cookie: youeye_session=abcdefghijklmnop",
	} {
		got := r.Text(line)
		if strings.Contains(got, "abcdefghijklmnop") || !utf8.ValidString(got) || !strings.HasPrefix(got, "İİİİ") {
			t.Errorf("%q became %q", line, got)
		}
	}
}
