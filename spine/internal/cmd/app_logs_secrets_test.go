package cmd

import (
	"strings"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/supportreport"
)

func TestRedactAppLogSecrets(t *testing.T) {
	for _, line := range []string{
		"A temporary password is provided for this session: Ab12Cd34",
		"WebUI administrator password was not set. A temporary password is: Xy9Wv8Ut",
		"Your API key is 0123456789abcdef0123",
		"Recovery key: QWER-TYUI-OPAS",
		"GET /callback?code=4f2a9c81d3&state=xyz",
		"set session=8f3e2a1b9c7d; path=/",
		"sid: a1b2c3d4e5f6",
		"login with key=ZXCVBNMASDF",
		"one-time code: 482913",
		"Initial admin password was generated: Ab12Cd34Ef",
		"Your password is now Ab12Cd34Ef",
		"password:Ab12Cd34Ef",
		"Recovery key: QWER-TYUI-OPAS (keep it)",
		"Temporary password: kxqzpmwrt",
		"Your one-time code is KXQZPM",
		"Initial password: Qwertzuiop",
		"token=" + strings.Repeat("k", 40),
		"API token: eyJhbGciOiJIUzI1NiJ9." + strings.Repeat("eyJzdWIiOiIxMjM0NTY3ODkwIn0", 10),
		"password: " + strings.Repeat("é", 60) + "Ab12Cd34",
		"setup token is token-abc123def",
		"Your new password is now set to kxqzpmwrt",
		"Your password was reset to the value kxqzpmwrt",
		"Admin password set to Ab12Cd34",
		"Admin password has been set to Ab12Cd34Ef",
		"Log in with password Ab12Cd34Ef",
		"Generated a new password Ab12Cd34Ef for admin",
		"Password for admin - kxqzpmwrt",
		"token Ab12Cd34Ef is expired",
		"Invalid password 'Ab12Cd34' for user bob",
		"Your verification code is 482913",
		"Your login code is KXQZPM",
		"Encryption key is Ab12Cd34Ef",
		"Your license key is Ab12Cd34Ef",
		`msg="Generated password Ab12Cd34Ef" level=info`,
		"recovery key is QWER-TYUI-OPAS",
	} {
		got := redactAppLogSecrets(line)
		if !strings.Contains(got, "<removed:secret>") {
			t.Errorf("%q kept its secret: %q", line, got)
		}
		for _, secret := range []string{"Ab12Cd34", "Xy9Wv8Ut", "0123456789abcdef0123", "QWER-TYUI-OPAS", "4f2a9c81d3", "8f3e2a1b9c7d", "a1b2c3d4e5f6", "ZXCVBNMASDF", "482913", "Ab12Cd34Ef", "kxqzpmwrt", "KXQZPM", "Qwertzuiop", strings.Repeat("k", 40), "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "abc123def"} {
			if strings.Contains(got, secret) {
				t.Errorf("%q: %q is still there in %q", line, secret, got)
			}
		}
	}
	// Ordinary lines stay as they were.
	for _, line := range []string{
		"Server started on port 8080",
		"database system is ready to accept connections",
		"password reset requested",
		"monkey=banana", // a key that only ends in key
		"code=200 took 12ms",
		"Token refresh failed: refused",
		"Received sig: SIGTERM",
		"Error code: ECONNREFUSED",
		"auth: enabled",
		"The password was changed by the admin",
		"Spinning up 3 workers",
		`level=info msg="token refreshed" time="2026-12-21T10:00:00Z" user_id=42`,
		`level=info msg="token refreshed" duration=12ms`,
		"Token was refreshed",
		"Password was changed successfully",
		"Token is expired, requesting a new one",
		"Token validation failed: signature mismatch",
		"API key is not found in environment",
		"token is ready",
		"api key missing: set OPENAI_API_KEY in settings",
		"Token endpoint: https://auth.example.com/oauth/token",
		"Pin: Docker image pinned to v1.2.3",
		"INFO token cache: hit ratio 0.93 (n=1200)",
		"Secret is mounted at /run/secrets/db",
		"Token expires at: 2026-12-21T10:00:00Z",
		"token is valid until 2026-12-22",
		"Recovery key was saved to the drive",
		"Loaded secrets from secrets.json",
		"The JavaScript token parser started",
		"Token endpoint: localhost:8080",
		"token expired at 1734775200",
		"DB_PASSWORD not set",
		"OPENAI_API_KEY is missing",
		"SECRET_KEY_BASE=",
		"TOKEN_TTL=3600s",
		"PASSWORD_MIN_LENGTH=12",
		"KEY_FILE=/etc/app/key.pem",
		"export PATH /usr/local/bin",
		"API_KEY: OPENAI_API_KEY",
		"credentials saved",
		"MONKEY_BUSINESS=bananas",
		"PASS: TestDatabaseMigrations",
		"--- PASS: TestFoo (0.00s)",
		"KEY: user_profile_cache",
		"TOKEN_CACHE_DIR=cache",
		"TOKEN_TYPE=Bearer",
		"PASSWORD_ALGORITHM=bcrypt",
		"PASSWORD_POLICY=strict",
		"using PASSWORD_HASHER argon2id",
		"Loaded KEY_ID=AKIAEXAMPLE",
		"Invalid credentials",
		"invalid credentials, try again",
		"KEYBOARD_LAYOUT=dvorak",
		"Credentials are stored in the vault",
		`DB_PASSWORD="not set"`,
		`"SMTP_PASSWORD":null,"SMTP_HOST":"mail.example.org"`,
		"PASSWORD hint shown",
		"export PASS all",
	} {
		if got := redactAppLogSecrets(line); got != line {
			t.Errorf("%q changed to %q", line, got)
		}
	}
	// What is left of a line around a secret still reads.
	if got, want := redactAppLogSecrets("Token refresh failed: refused; token is \"Zq81Kp0aTr\". Retrying"),
		"Token refresh failed: refused; token is \"<removed:secret>\". Retrying"; got != want {
		t.Errorf("got %q, want %q", got, want)
	}
	for line, want := range map[string]string{
		"line one\npassword: Ab12Cd34\nline three":                     "line one\npassword: <removed:secret>\nline three",
		`{"password":"hunter2abc","user":"bob","msg":"created"}`:       `{"password":"<removed:secret>","user":"bob","msg":"created"}`,
		"password=abcdef user=bob":                                     "password=<removed:secret> user=bob",
		"A temporary password is provided for this session: Ab12Cd34":  "A temporary password is provided for this session: <removed:secret>",
		"Initial admin password was generated: Ab12Cd34Ef (change it)": "Initial admin password was generated: <removed:secret> (change it)",
		"recovery key is ABCD EFGH IJKL MNOP":                          "recovery key is <removed:secret> <removed:secret> <removed:secret> <removed:secret>",
		"passphrase: correct horse battery staple":                     "passphrase: <removed:secret> <removed:secret> <removed:secret> <removed:secret>",
		"Recovery key: QWER-TYUI-OPAS (keep it)":                       "Recovery key: <removed:secret> (keep it)",
		"The PIN is 482":                                               "The PIN is <removed:secret>",
		"Passphrase: not set":                                          "Passphrase: not set",
		// Credentials printed as a pair, and a secret in a variable whose name says so.
		"credentials admin:Sup3rS3cret!":                                          "credentials <removed:secret>!",
		"export SECRET_KEY_BASE kxqzpmwrtvbn":                                     "export SECRET_KEY_BASE <removed:secret>",
		"SECRET_KEY_BASE=kxqzpmwrtvbn":                                            "SECRET_KEY_BASE=<removed:secret>",
		"DB_PASSWORD: hunter22":                                                   "DB_PASSWORD: <removed:secret>",
		`ENV APP_TOKEN "kxqzpmwrtvbn"`:                                            `ENV APP_TOKEN "<removed:secret>"`,
		"INFO SECRET_KEY_BASE=kxqzpmwrtvbn":                                       "INFO SECRET_KEY_BASE=<removed:secret>",
		"ERROR DB_PASSWORD Ab12Cd34Ef rejected":                                   "ERROR DB_PASSWORD <removed:secret> rejected",
		`DB_PASSWORD="correct horse battery staple" next=1`:                       `DB_PASSWORD="<removed:secret>" next=1`,
		"SECRET_KEY_BASE: Bearer abcdef0123456789 sent":                           "SECRET_KEY_BASE: <removed:secret> sent",
		"DB_PASSWORD=ab;cdef12345":                                                "DB_PASSWORD=<removed:secret>",
		`{"DB_PASSWORD":"hunter2222","user":"bob"}`:                               `{"DB_PASSWORD":"<removed:secret>","user":"bob"}`,
		"AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCY.":                     "AWS_SECRET_ACCESS_KEY=<removed:secret>.",
		"service credential ye_app_v1_" + strings.Repeat("Ab3-_", 8) + "Ab3 sent": "service credential <removed:secret> sent",
		"using API_KEY Ab12Cd34Ef":                                                "using API_KEY <removed:secret>",
		// Letters of more than one byte stay whole; a kept value still has its own names read; escaped quotes.
		"DB_PASSWORD=Åsecret123x":                                  "DB_PASSWORD=<removed:secret>",
		"DB_PASSWORD=voilàsecret123 next":                          "DB_PASSWORD=<removed:secret> next",
		"CACHE_KEY=redis://cache:6379,SESSION_SECRET=abcdef123456": "CACHE_KEY=redis://cache:6379,SESSION_SECRET=<removed:secret>",
		"DB_PASSWORD=/run/secrets/db:API_TOKEN=abc123def456":       "DB_PASSWORD=/run/secrets/db:API_TOKEN=<removed:secret>",
		"DB_PASSWORD=/run/secrets/db,API_TOKEN=abc123def456":       "DB_PASSWORD=/run/secrets/db,API_TOKEN=<removed:secret>",
		"DB_PASSWORD missing,API_TOKEN=kxqzpmwrtvbnxyz":            "DB_PASSWORD missing,API_TOKEN=<removed:secret>",
		"DB_PASSWORD=hunter22,DB_USER=admin":                       "DB_PASSWORD=<removed:secret>,DB_USER=admin",
		`{"DB_PASSWORD":"ab\"cdef123456"}`:                         `{"DB_PASSWORD":"<removed:secret>"}`,
		`DB_PASSWORD="hunter22\"x99" next`:                         `DB_PASSWORD="<removed:secret>" next`,
		`{\"DB_PASSWORD\":\"hunter22\"}`:                           `{\"DB_PASSWORD\":\"<removed:secret>\"}`,
		`msg="{\"SMTP_PASSWORD\": \"xyzabc123\"}"`:                 `msg="{\"SMTP_PASSWORD\": \"<removed:secret>\"}"`,
		"export PASSWORD kxqzpmwrtvbn":                             "export PASSWORD <removed:secret>",
		"export SECRET kxqzpmwrtvbn":                               "export SECRET <removed:secret>",
		"API_TOKEN: Bearer\tabcdef123456":                          "API_TOKEN: <removed:secret>",
		"DB_PASSWORD=ab,c=defgh1234":                               "DB_PASSWORD=<removed:secret>",
		"DB_PASSWORD=a&b=hunter22":                                 "DB_PASSWORD=<removed:secret>",
		"DB_PASSWORD=Xy9kq2,z=Q2abc":                               "DB_PASSWORD=<removed:secret>",
		"DB_PASSWORD=ab,CD=x1234567":                               "DB_PASSWORD=<removed:secret>",
		`{\"DB_PASSWORD\":\"hun\\\"ter22\"}`:                       `{\"DB_PASSWORD\":\"<removed:secret>\"}`,
		`DB_PASSWORD='it\'s secret22' next`:                        `DB_PASSWORD='<removed:secret>' next`,
		"DB_PASSWORD=s3cr3t!!":                                     "DB_PASSWORD=<removed:secret>",
	} {
		if got := redactAppLogSecrets(line); got != want {
			t.Errorf("%q: got %q, want %q", line, got, want)
		}
	}
}

// Ordinary lines keep their words through both passes.
func TestRedactAppLogSecretsKeepsOrdinaryLinesAfterTheReportRedactor(t *testing.T) {
	redactor := supportreport.NewRedactor()
	for _, line := range []string{
		"token lifetime is 3600",
		"Recovery key was saved to the drive",
		"Passphrase was not set",
		"Error code: 1045",
		"mysql error code: 2002, retrying",
		"RSA key: 4096 bits",
		"Recovery codes: none left, generate new ones",
		"Backup codes: printed to /data/codes.txt",
	} {
		if got := redactAppLogSecrets(redactor.Text(line)); got != line {
			t.Errorf("%q changed to %q", line, got)
		}
	}
}

// The two passes together, as app_logs_api runs them: the first pass's markers stay as they are, and the second
// still finds the secret next to them.
func TestRedactAppLogSecretsAfterTheReportRedactor(t *testing.T) {
	redactor := supportreport.NewRedactor()
	for line, want := range map[string]string{
		"password: Ab12Cd34":                             "password: <removed:secret>",
		"Temporary password: kxqzpmwrt":                  "Temporary password: <removed:secret>",
		"password: hunter2 for 10.1.2.3":                 "password: <removed:secret> for ",
		"password: hunter2;Ab12Cd34":                     "password: <removed:secret>;<removed:secret>",
		`password: "abc"Ab12Cd34`:                        `password: "<removed:secret>`,
		"Passphrase: correct horse battery staple":       "Passphrase: <removed:secret> <removed:secret> <removed:secret> <removed:secret>",
		"passphrase is correct horse battery staple":     "passphrase is <removed:secret> <removed:secret> <removed:secret> <removed:secret>",
		"code: 123456":                                   "code: <removed:secret>",
		"key: 48291357":                                  "key: <removed:secret>",
		"The admin password is kxqzpmwrt, keep it safe":  "The admin password is <removed:secret>, keep it safe",
		"Password is 'kxqz pmwrt'":                       "Password is '<removed:secret> <removed:secret>'",
		"pin=1234,user=bob":                              "pin=<removed:secret>,user=",
		"passcode=4821;user=bob":                         "passcode=<removed:secret>;user=",
		"Your PIN is 4821,user=bob":                      "Your PIN is <removed:secret>,user=",
		"recovery key is ABCD-EFGH,user=bob":             "recovery key is <removed:secret>,user=",
		"recovery codes: 1234-5678 2345-6789 3456-7890":  "recovery codes: <removed:secret> <removed:secret> <removed:secret>",
		"Backup codes: abcd-efgh ijkl-mnop":              "Backup codes: <removed:secret> <removed:secret>",
		"Log in with password admin123":                  "Log in with password <removed:secret>",
		"Generated a new password Welcome2024 for admin": "Generated a new password <removed:secret> for admin",
		"Invalid password 'hunter2' for user bob":        "Invalid password '<removed:secret>' for user ",
		"session: abcdef123456":                          "session: <removed:secret>",
		"ticket: ST123456":                               "ticket: <removed:secret>",
		"Activate with license key ABCD-1234-EFGH-5678":  "Activate with license key <removed:secret>",
		"key: ABCD-1234-EFGH":                            "key: <removed:secret>",
		"Passphrase: failed to decrypt volume data":      "Passphrase: <removed:secret> to decrypt volume data",
		"Invalid password 'Ab12Cd34' for user bob":       "Invalid password '<removed:secret>' for user ",
		"Default credentials: admin / Xk9fP2mQr7":        "Default credentials: <removed:secret> / <removed:secret>",
		"credentials admin:Sup3rS3cret!":                 "credentials <removed:secret>!",
		"export SECRET_KEY_BASE kxqzpmwrtvbn":            "export SECRET_KEY_BASE <removed:secret>",
	} {
		got := redactAppLogSecrets(redactor.Text(line))
		if !strings.HasPrefix(got, want) {
			t.Errorf("%q: got %q, want it to start with %q", line, got, want)
		}
		if strings.Contains(got, "<<") || strings.Contains(got, ">>") {
			t.Errorf("%q: a marker was redacted again: %q", line, got)
		}
	}
}

// A long line of keywords costs about its length, not its length times its keywords.
func TestRedactAppLogSecretsLongLine(t *testing.T) {
	line := strings.Repeat("token ", 20000) + "password: Ab12Cd34"
	start := time.Now()
	got := redactAppLogSecrets(line)
	if took := time.Since(start); took > 2*time.Second {
		t.Errorf("a %d-byte line took %s", len(line), took)
	}
	if strings.Contains(got, "Ab12Cd34") {
		t.Errorf("the secret at the end of a long line stayed")
	}
}

// After the report redactor took a password's start for the value, the env pass removes the rest of it; the whole
// line is compared.
func TestRedactAppLogSecretsRemovesWhatTheReportRedactorLeft(t *testing.T) {
	redactor := supportreport.NewRedactor()
	for line, want := range map[string]string{
		"DB_PASSWORD=ab,c=defgh1234":        "DB_PASSWORD=<removed:secret>",
		"DB_PASSWORD=hunter22,DB_USER=memo": "DB_PASSWORD=<removed:secret>,DB_USER=memo",
		"API_KEY=hunter22 then":             "API_KEY=<removed:secret> then",
	} {
		if got := redactAppLogSecrets(redactor.Text(line)); got != want {
			t.Errorf("%q: got %q, want %q", line, got, want)
		}
	}
}
