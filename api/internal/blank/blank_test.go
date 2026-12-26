package blank

import (
	"archive/zip"
	"bytes"
	"encoding/xml"
	"errors"
	"io"
	"path"
	"strings"
	"testing"
)

func reader(raw []byte) func() (io.ReadCloser, error) {
	return func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(raw)), nil }
}

// parses reads XML to its end, and gives every element and attribute to see.
func parses(t *testing.T, name string, raw []byte, see func(xml.StartElement)) {
	t.Helper()
	dec := xml.NewDecoder(bytes.NewReader(raw))
	for {
		token, err := dec.Token()
		if errors.Is(err, io.EOF) {
			return
		}
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if start, ok := token.(xml.StartElement); ok && see != nil {
			see(start)
		}
	}
}

func attr(e xml.StartElement, name string) string {
	for _, a := range e.Attr {
		if a.Name.Local == name {
			return a.Value
		}
	}
	return ""
}

func TestTheSameBytesEveryTime(t *testing.T) {
	for _, ending := range Types() {
		for language := range languages {
			one, ok := Make(ending, language)
			two, _ := Make(ending, language)
			if !ok || !bytes.Equal(one, two) {
				t.Fatalf("%s in %s: made twice, two files", ending, language)
			}
			if len(one) > 32<<10 || (len(one) == 0) != (ending == "txt") {
				t.Fatalf("%s in %s: %d bytes", ending, language, len(one))
			}
		}
	}
	if _, ok := Make("pdf", "en"); ok {
		t.Fatal("a type without a blank has one")
	}
	english, _ := Make("docx", "en")
	if other, _ := Make("docx", "pt"); !bytes.Equal(english, other) {
		t.Fatal("a language Drive does not speak is not English")
	}
}

func TestOfficeFilesAreWhole(t *testing.T) {
	for _, ending := range []string{"docx", "xlsx", "pptx"} {
		for language := range languages {
			raw, _ := Make(ending, language)
			z, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
			if err != nil {
				t.Fatalf("%s: %v", ending, err)
			}
			parts := map[string][]byte{}
			for _, f := range z.File {
				if f.Method != zip.Store || !f.Modified.IsZero() && f.Modified.Year() > 1980 {
					t.Fatalf("%s: %s is compressed or dated (%v)", ending, f.Name, f.Modified)
				}
				if f.Flags&8 != 0 || f.Modified.Month() != 1 {
					t.Fatalf("%s: %s has its size after its content (LibreOffice refuses it), or no real date (%v)", ending, f.Name, f.Modified)
				}
				r, err := f.Open()
				if err != nil {
					t.Fatal(err)
				}
				if parts[f.Name], err = io.ReadAll(r); err != nil {
					t.Fatal(err)
				}
			}
			typed := map[string]bool{}
			parses(t, "[Content_Types].xml", parts["[Content_Types].xml"], func(e xml.StartElement) {
				if e.Name.Local == "Override" {
					name := strings.TrimPrefix(attr(e, "PartName"), "/")
					if typed[name] || parts[name] == nil {
						t.Errorf("%s: a type for %s, which is not there or has two", ending, name)
					}
					typed[name] = true
				}
			})
			reached := map[string]bool{}
			for name, text := range parts {
				used, given := map[string]bool{}, map[string]bool{}
				parses(t, ending+" "+name, text, func(e xml.StartElement) {
					for _, a := range e.Attr {
						if a.Name.Space == officeNS && a.Name.Local == "id" {
							used[a.Value] = true
						}
					}
				})
				if strings.HasSuffix(name, ".rels") {
					from := path.Dir(path.Dir(name))
					parses(t, name, text, func(e xml.StartElement) {
						if e.Name.Local != "Relationship" {
							return
						}
						target := path.Join(from, attr(e, "Target"))
						if parts[target] == nil {
							t.Errorf("%s: %s leads to %s, which is not there", ending, name, target)
						}
						reached[target] = true
					})
					continue
				}
				if name != "[Content_Types].xml" && !typed[name] {
					t.Errorf("%s: no type for %s", ending, name)
				}
				if len(used) == 0 {
					continue
				}
				list := path.Join(path.Dir(name), "_rels", path.Base(name)+".rels")
				parses(t, list, parts[list], func(e xml.StartElement) { given[attr(e, "Id")] = true })
				for id := range used {
					if !given[id] {
						t.Errorf("%s: %s uses %s, which %s has not", ending, name, id, list)
					}
				}
			}
			for name := range typed {
				if !reached[name] {
					t.Errorf("%s: nothing leads to %s", ending, name)
				}
			}
			if language == "ru" && !bytes.Contains(raw, []byte("ru-RU")) && !bytes.Contains(raw, []byte("Лист1")) {
				t.Errorf("%s in Russian has nothing Russian", ending)
			}
		}
	}
}

func TestDrawings(t *testing.T) {
	for language := range languages {
		raw, _ := Make("drawio", language)
		cells := 0
		parses(t, "drawio", raw, func(e xml.StartElement) {
			if e.Name.Local == "mxCell" {
				cells++
			}
		})
		if cells != 2 {
			t.Fatalf("a diagram with %d cells", cells)
		}
	}
	raw, _ := Make("svg", "en")
	parses(t, "svg", raw, nil)
	// A DXF is pairs of lines, a number and a value; every section and table that begins ends.
	raw, _ = Make("dxf", "en")
	lines := strings.Split(strings.TrimSuffix(string(raw), "\r\n"), "\r\n")
	if len(lines)%2 != 0 {
		t.Fatalf("%d lines", len(lines))
	}
	open := []string{}
	for i := 0; i < len(lines); i += 2 {
		if strings.Trim(lines[i], "0123456789") != "" || lines[i] == "" {
			t.Fatalf("line %d: %q is no group code", i+1, lines[i])
		}
		if lines[i] != "0" {
			continue
		}
		switch lines[i+1] {
		case "SECTION", "TABLE":
			open = append(open, lines[i+1])
		case "ENDSEC", "ENDTAB":
			want := map[string]string{"ENDSEC": "SECTION", "ENDTAB": "TABLE"}[lines[i+1]]
			if len(open) == 0 || open[len(open)-1] != want {
				t.Fatalf("line %d: %s with %v open", i+2, lines[i+1], open)
			}
			open = open[:len(open)-1]
		}
	}
	if len(open) != 0 || lines[len(lines)-1] != "EOF" {
		t.Fatalf("not ended: %v", open)
	}
}

func TestIs(t *testing.T) {
	never := func() (io.ReadCloser, error) { t.Fatal("read for nothing"); return nil, nil }
	if !Is("docx", 0, never) || !Is("", 0, never) {
		t.Fatal("an empty file is somebody's")
	}
	if Is("docx", 1, never) || Is("pdf", 4000, never) {
		t.Fatal("a file of another size is a blank")
	}
	for _, ending := range Types()[1:] {
		for language := range languages {
			raw, _ := Make(ending, language)
			if !Is(strings.ToUpper(ending), int64(len(raw)), reader(raw)) {
				t.Fatalf("%s in %s is not known again", ending, language)
			}
			changed := bytes.Clone(raw)
			changed[len(changed)/2] ^= 1
			if Is(ending, int64(len(changed)), reader(changed)) {
				t.Fatalf("%s in %s with a byte changed is a blank", ending, language)
			}
		}
	}
	raw, _ := Make("svg", "en")
	if Is("svg", int64(len(raw)), func() (io.ReadCloser, error) { return nil, errors.New("gone") }) {
		t.Fatal("a file that can't be read is a blank")
	}
}
