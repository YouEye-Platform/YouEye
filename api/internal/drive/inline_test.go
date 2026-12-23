package drive

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInlineFiles(t *testing.T) {
	d, c, sub := webDrive(t)
	person := c.People[0].ID
	b := signIn(t, d, sub, person)
	const text = "text/plain; charset=utf-8"
	for ext, mime := range map[string]string{
		"MP4": "video/mp4", "m4v": "video/mp4", "mov": "video/quicktime", "webm": "video/webm",
		"mp3": "audio/mpeg", "m4a": "audio/mp4", "aac": "audio/aac", "flac": "audio/flac",
		"ogg": "audio/ogg", "oga": "audio/ogg", "opus": "audio/ogg", "wav": "audio/wav",
		"txt": text, "md": text, "log": text, "csv": text,
		"html": "", "svg": "", "xml": "",
	} {
		name := "clip." + ext
		if err := os.WriteFile(filepath.Join(HomePath(person), name), []byte("0123456789"), 0600); err != nil {
			t.Fatal(err)
		}
		kind := "inline"
		if mime == "" {
			kind, mime = "attachment", "application/octet-stream"
		}
		target := "/api/download?inline=1&path=/home/" + name
		resp := b.do("GET", target, nil)
		h := resp.Header()
		if resp.Code != 200 || h.Get("Content-Type") != mime || !strings.HasPrefix(h.Get("Content-Disposition"), kind+";") ||
			h.Get("X-Content-Type-Options") != "nosniff" || !strings.Contains(h.Get("Content-Security-Policy"), "sandbox") {
			t.Errorf("%s: %d %v", name, resp.Code, h)
		}
		if ext == "MP4" {
			part := b.do("GET", target, nil, "Range", "bytes=2-5")
			if part.Code != http.StatusPartialContent || part.Body.String() != "2345" || part.Header().Get("Content-Range") != "bytes 2-5/10" {
				t.Errorf("seek: %d %v %q", part.Code, part.Header(), part.Body)
			}
		}
	}
}
