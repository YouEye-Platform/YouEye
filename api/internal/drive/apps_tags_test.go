package drive

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"
)

// A document list shows when the app refuses its tag names (a role that may list documents but not tags): the
// documents come without tags, the key is not reported as refused, and the tags come back once the app gives them.
func TestAppsTagNamesOptional(t *testing.T) {
	d, c, f, _ := appsDrive(t)
	ctx := context.Background()
	s := d.appsService()
	var logged bytes.Buffer
	s.log = slog.New(slog.NewTextHandler(&logged, nil))
	now := time.Now()
	s.now = func() time.Time { return now }
	bob := s.appsFor(c, c.People[1])
	docsOf := func() []appItem {
		t.Helper()
		items, err := bob.List(ctx, "Docs/All documents")
		if err != nil || strings.Join(names(items), ",") != "invoice (2).pdf,invoice.pdf,letter.pdf" {
			t.Fatalf("bob's documents: %v %v", names(items), err)
		}
		return items
	}
	tagsOf := func(items []appItem) string {
		var out []string
		for _, it := range items {
			out = append(out, it.Name+"="+strings.Join(it.Tags, "+"))
		}
		return strings.Join(out, ",")
	}
	k := bobID + "/docs"
	later := func() {
		// Past the listing's time: the documents and the tags are fetched again.
		now = now.Add(listKeep + time.Second)
	}

	for _, status := range []int{http.StatusForbidden, http.StatusUnauthorized, http.StatusNotFound} {
		f.mu.Lock()
		f.tagsStatus, f.tagCalls = status, 0
		refusals := f.refusals[k]
		f.mu.Unlock()
		later()
		items := docsOf()
		if got := tagsOf(items); got != "invoice (2).pdf=,invoice.pdf=,letter.pdf=" {
			t.Fatalf("tags %d: no tags wanted, never the ids: %s", status, got)
		}
		f.mu.Lock()
		if f.refusals[k] != refusals || f.tagCalls != 1 {
			t.Fatalf("tags %d: %d refusals told, %d tag calls", status, f.refusals[k]-refusals, f.tagCalls)
		}
		f.mu.Unlock()
		// Another folder's listing within the time does not ask for the tags again.
		s.mu.Lock()
		s.dropList(listKey(bobID, "docs", "All documents\x00\x00files"))
		s.mu.Unlock()
		docsOf()
		f.mu.Lock()
		if f.tagCalls != 1 {
			t.Fatalf("tags %d: the failure not kept (%d calls)", status, f.tagCalls)
		}
		f.mu.Unlock()
	}

	// An app failing its tag list: the documents without tags, one log line without the key.
	logged.Reset()
	f.mu.Lock()
	f.tagsStatus = http.StatusInternalServerError
	f.mu.Unlock()
	later()
	if got := tagsOf(docsOf()); got != "invoice (2).pdf=,invoice.pdf=,letter.pdf=" {
		t.Fatalf("tags 500: %s", got)
	}
	if n := strings.Count(logged.String(), "tag names could not be read"); n != 1 {
		t.Fatalf("%d log lines: %s", n, logged.String())
	}
	if strings.Contains(logged.String(), "key-docs") || strings.Contains(logged.String(), "Token") {
		t.Fatalf("the key in the log: %s", logged.String())
	}

	// The app gives the tags again: within the failure's time still none (the documents are asked for again, a
	// listing without tags is not kept), and the names as soon as the failure's time is over.
	f.mu.Lock()
	f.tagsStatus, f.tagCalls = 0, 0
	f.mu.Unlock()
	now = now.Add(listKeep / 2)
	s.mu.Lock()
	s.dropList(listKey(bobID, "docs", "All documents\x00\x00files"))
	s.mu.Unlock()
	if got := tagsOf(docsOf()); got != "invoice (2).pdf=,invoice.pdf=,letter.pdf=" {
		t.Fatalf("tags within the failure's time: %s", got)
	}
	now = now.Add(listKeep/2 + time.Second)
	if got := tagsOf(docsOf()); got != "invoice (2).pdf=Bills+2026,invoice.pdf=Bills,letter.pdf=" {
		t.Fatalf("tags back once the failure's time is over: %s", got)
	}
	f.mu.Lock()
	if f.tagCalls != 1 {
		t.Fatalf("%d tag calls after the failure's time", f.tagCalls)
	}
	f.mu.Unlock()

	// A caller gone during the tag lookup: an error, and neither the list nor a failure is kept.
	cctx, cancel := context.WithCancel(ctx)
	f.mu.Lock()
	f.onTags = func(r *http.Request) {
		cancel()
		<-r.Context().Done()
	}
	f.mu.Unlock()
	later()
	if _, err := bob.List(cctx, "Docs/All documents"); err == nil {
		t.Fatal("a cancelled listing gave a list")
	}
	f.mu.Lock()
	f.onTags = nil
	f.mu.Unlock()
	if got := tagsOf(docsOf()); got != "invoice (2).pdf=Bills+2026,invoice.pdf=Bills,letter.pdf=" {
		t.Fatalf("after a cancelled listing: %s", got)
	}

	// The document list itself refused: the refused key is told to the door, and the list fails as before.
	f.mu.Lock()
	f.docsStatus = http.StatusForbidden
	refusals := f.refusals[k]
	f.mu.Unlock()
	later()
	if _, err := bob.List(ctx, "Docs/All documents"); err != errForbidden {
		t.Fatalf("documents 403: %v", err)
	}
	f.mu.Lock()
	if f.refusals[k] != refusals+1 {
		t.Fatalf("documents 403: %d refusals told", f.refusals[k]-refusals)
	}
	f.mu.Unlock()
}

// An id tag_names does not name is left out, never shown as a number.
func TestTagsOfUnnamedIDs(t *testing.T) {
	v := map[string]any{"tags": []any{json.Number("1"), json.Number("9"), "x"}}
	if got := strings.Join(tagsOf(v, "tags", map[string]string{"1": "Bills"}), ","); got != "Bills" {
		t.Fatalf("named: %q", got)
	}
	if got := strings.Join(tagsOf(v, "tags", nil), ","); got != "1,9,x" {
		t.Fatalf("names in the list itself: %q", got)
	}
}
