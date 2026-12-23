package api

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLANAnnounce(t *testing.T) {
	old := announcePath
	defer func() { announcePath = old }()
	announcePath = filepath.Join(t.TempDir(), "state")
	for _, in := range []string{`{}`, `{"smb":false,"time_machine":"Time Machine"}`, `{"smb":true,"time_machine":"bad"}`, `{"smb":true}{}`, `{"smb":true,"time_machine":null}`} {
		w := httptest.NewRecorder()
		new(Server).handleLANAnnounce(w, httptest.NewRequest("PUT", "/", strings.NewReader(in)))
		if strings.Contains(in, "null") {
			data, err := os.ReadFile(announcePath)
			if w.Code != 200 || err != nil || string(data) != `{"smb":true}` {
				t.Fatal(w.Code, string(data), err)
			}
		} else if w.Code != 400 {
			t.Fatal(in, w.Code)
		}
	}
}
