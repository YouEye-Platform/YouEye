package supportreport

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"testing"
	"time"
)

func untar(t *testing.T, data []byte) map[string][]byte {
	t.Helper()
	gz, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	tr := tar.NewReader(gz)
	out := map[string][]byte{}
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(tr)
		out[strings.TrimPrefix(hdr.Name, "youeye-report/")] = b
	}
	return out
}

func static(data string) func(context.Context) ([]byte, error) {
	return func(context.Context) ([]byte, error) { return []byte(data), nil }
}

func TestBuildWritesManifestRedactionAndRedactedFiles(t *testing.T) {
	sections := []Section{
		{Path: "system/version.json", Title: "versions", Kind: KindJSON, Collect: static(`{"version":"0.6.21","domain":"house.example"}`)},
		{Path: "logs/spine.txt", Title: "Spine log", Kind: KindText, KeepTail: true, Collect: static("login for dave from 192.168.4.4 at control.house.example\n")},
		{Path: "broken.json", Title: "fails", Kind: KindJSON, Collect: func(context.Context) ([]byte, error) {
			return nil, errors.New("open /var/lib/x: permission denied for dave")
		}},
	}
	rep, err := Build(context.Background(), sections, Options{
		Generator: "test", SpineVersion: "0.6.21",
		Teach: func(_ context.Context, r *Redactor) { r.AddTerm(TermUser, "dave") },
	})
	if err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	if err := rep.WriteTarGz(&buf); err != nil {
		t.Fatal(err)
	}
	files := untar(t, buf.Bytes())
	for _, name := range []string{"README.txt", "manifest.json", "redaction.json", "system/version.json", "logs/spine.txt", "broken.json"} {
		if _, ok := files[name]; !ok {
			t.Fatalf("missing %s in %v", name, keys(files))
		}
	}
	var m Manifest
	if err := json.Unmarshal(files["manifest.json"], &m); err != nil || m.Schema != Schema || len(m.Files) != 3 {
		t.Fatalf("manifest = %+v, %v", m, err)
	}
	if m.Files[2].Error == "" || strings.Contains(m.Files[2].Error, "dave") {
		t.Fatalf("a failing section is noted, redacted: %+v", m.Files[2])
	}
	all := string(bytes.Join([][]byte{files["system/version.json"], files["logs/spine.txt"], files["broken.json"], files["manifest.json"]}, nil))
	for _, needle := range []string{"dave", "house.example", "192.168.4.4"} {
		if strings.Contains(all, needle) {
			t.Errorf("report leaks %q:\n%s", needle, all)
		}
	}
	if !strings.Contains(string(files["logs/spine.txt"]), "control.<domain:") {
		t.Errorf("a subdomain keeps its service label: %s", files["logs/spine.txt"])
	}
	var red Redaction
	if err := json.Unmarshal(files["redaction.json"], &red); err != nil || red.Replaced[TermUser] == 0 || red.Replaced["ip_private"] == 0 {
		t.Fatalf("redaction.json = %s", files["redaction.json"])
	}
	if strings.Contains(string(files["redaction.json"]), "dave") {
		t.Fatal("redaction.json names a removed value")
	}
}

func TestBuildCapsEachSectionAndMarksTheCut(t *testing.T) {
	var log strings.Builder
	for i := 0; i < 5000; i++ {
		log.WriteString("line ")
		log.WriteString(strings.Repeat("x", 40))
		log.WriteString("\n")
	}
	log.WriteString("NEWEST LINE\n")
	big := `{"items":["` + strings.Repeat("y", 50000) + `"]}`
	rep, err := Build(context.Background(), []Section{
		{Path: "logs/tail.txt", Kind: KindText, KeepTail: true, Cap: 10000, Collect: static(log.String())},
		{Path: "logs/head.txt", Kind: KindText, Cap: 10000, Collect: static("OLDEST LINE\n" + log.String())},
		{Path: "big.json", Kind: KindJSON, Cap: 4000, Collect: static(big)},
	}, Options{})
	if err != nil {
		t.Fatal(err)
	}
	for i, f := range rep.Files {
		info := rep.Manifest.Files[i]
		if int64(len(f.Data)) > 10000 || !info.Truncated || info.Bytes != int64(len(f.Data)) {
			t.Errorf("%s: %d bytes, info %+v", f.Path, len(f.Data), info)
		}
	}
	tail, head := string(rep.Files[0].Data), string(rep.Files[1].Data)
	if !strings.HasPrefix(tail, "[… ") || !strings.Contains(tail, "cut here by the report's size cap") || !strings.HasSuffix(tail, "NEWEST LINE\n") {
		t.Errorf("tail cut keeps the newest lines under a mark: %q…", tail[:80])
	}
	if !strings.HasPrefix(head, "OLDEST LINE\n") || !strings.Contains(head, "cut here by the report's size cap") {
		t.Errorf("head cut keeps the beginning and marks the end")
	}
	var v map[string]any
	if err := json.Unmarshal(rep.Files[2].Data, &v); err != nil || v["truncated"] != true {
		t.Errorf("a cut JSON file stays JSON and says so: %v %s", err, rep.Files[2].Data[:100])
	}
	if !rep.Manifest.Truncated {
		t.Error("manifest says the report was cut")
	}
}

func TestBuildTotalCapHolds(t *testing.T) {
	chunk := strings.Repeat("z", 900_000)
	var sections []Section
	for i := 0; i < 40; i++ {
		sections = append(sections, Section{Path: "s" + string(rune('a'+i%26)) + string(rune('a'+i/26)) + ".txt", Kind: KindText, Cap: 1 << 20, Collect: static(chunk)})
	}
	rep, err := Build(context.Background(), sections, Options{TotalCap: DefaultTotalCap})
	if err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	if err := rep.WriteTarGz(&buf); err != nil {
		t.Fatal(err)
	}
	if rep.Manifest.TotalBytes > DefaultTotalCap {
		t.Fatalf("content %d bytes is over the cap", rep.Manifest.TotalBytes)
	}
	if buf.Len() > int(DefaultTotalCap) {
		t.Fatalf("archive %d bytes is over the cap", buf.Len())
	}
	last := rep.Manifest.Files[len(rep.Manifest.Files)-1]
	if !last.Truncated {
		t.Fatalf("the sections past the cap are marked cut: %+v", last)
	}
}

func TestBuildTimesOutASlowSection(t *testing.T) {
	rep, err := Build(context.Background(), []Section{{
		Path: "slow.txt", Kind: KindText,
		Collect: func(ctx context.Context) ([]byte, error) { <-ctx.Done(); return []byte("partial"), ctx.Err() },
	}}, Options{SectionTimeout: 50 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	if rep.Manifest.Files[0].Error == "" || !strings.Contains(string(rep.Files[0].Data), "partial") {
		t.Fatalf("slow section: %+v %q", rep.Manifest.Files[0], rep.Files[0].Data)
	}
}

func TestBuildRefusesRepeatedPaths(t *testing.T) {
	_, err := Build(context.Background(), []Section{{Path: "a.txt", Collect: static("")}, {Path: "a.txt", Collect: static("")}}, Options{})
	if err == nil {
		t.Fatal("repeated paths must be refused")
	}
}

func TestPreviewShowsTheStartOfEachFile(t *testing.T) {
	rep, _ := Build(context.Background(), []Section{
		{Path: "a.txt", Kind: KindText, Collect: static(strings.Repeat("line\n", 1000))},
	}, Options{})
	p := rep.Preview(100)
	if len(p.Files) != 1 || len(p.Files[0].Preview) > 100 || !p.Files[0].PreviewTruncated || p.Files[0].Path != "a.txt" {
		t.Fatalf("preview = %+v", p.Files)
	}
}

func TestLimitBufferKeepsTheTail(t *testing.T) {
	b := &limitBuffer{limit: 5, keepTail: true}
	b.Write([]byte("abc"))
	b.Write([]byte("defgh"))
	if got := b.Bytes(); string(got) != "defgh" || b.dropped != 3 {
		t.Fatalf("%q %d", got, b.dropped)
	}
	// Small writes past twice the limit: the newest five bytes, every byte counted once.
	s := &limitBuffer{limit: 5, keepTail: true}
	for _, c := range "abcdefghijklmnopq" {
		s.Write([]byte{byte(c), byte(c)})
	}
	if got := s.Bytes(); string(got) != "oppqq" || s.dropped != 34-5 {
		t.Fatalf("%q %d", got, s.dropped)
	}
	h := &limitBuffer{limit: 5}
	h.Write([]byte("abc"))
	h.Write([]byte("defgh"))
	if string(h.buf) != "abcde" || h.dropped != 3 {
		t.Fatalf("%q %d", h.buf, h.dropped)
	}
}

// A big journal through a log section's 12 MB tail: 60 MB in exec's 32 KB writes must take well under a
// second (copying the whole tail per write took 4 s) and keep the newest lines.
func TestLimitBufferTailIsFastOnABigJournal(t *testing.T) {
	const limit = 12 << 20
	b := &limitBuffer{limit: limit, keepTail: true}
	chunk := make([]byte, 32<<10)
	var total int64
	start := time.Now()
	for n := 0; total < 60<<20; n++ {
		line := fmt.Sprintf("line %09d\n", n)
		for i := 0; i+len(line) <= len(chunk); i += len(line) {
			copy(chunk[i:], line)
		}
		b.Write(chunk)
		total += int64(len(chunk))
	}
	b.Write([]byte("the newest line\n"))
	total += int64(len("the newest line\n"))
	got := b.Bytes()
	elapsed := time.Since(start)
	if len(got) != limit || int64(len(got))+b.dropped != total {
		t.Fatalf("kept %d, dropped %d, wrote %d", len(got), b.dropped, total)
	}
	if !bytes.HasSuffix(got, []byte("the newest line\n")) {
		t.Fatalf("the tail lost the newest line: %q", got[len(got)-64:])
	}
	if elapsed > 500*time.Millisecond {
		t.Fatalf("60 MB through the tail took %v", elapsed)
	}
}

func keys(m map[string][]byte) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	return out
}
