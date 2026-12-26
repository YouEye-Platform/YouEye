package drive

import (
	"errors"
	"io"
	"io/fs"
	"net/http"
	"path"
	"slices"
	"strings"

	"github.com/youeye-platform/YouEye/api/internal/blank"
)

// New documents: a person makes an empty file of a type in one of their folders, and the pages open it in the app that
// writes that type. Saved over, an empty file leaves nothing in the trash: there was nothing in it.

// textMax is the largest file Drive's own text editor opens, and textTypes are what it opens (previewKind's text).
const textMax = 1 << 20

var textTypes = []string{"txt", "md", "log", "csv"}

// documentName is a new file's name with its type's ending: the ending is put back when the person took it off. A text
// file may have any text ending.
func documentName(name, kind string) string {
	ending := fileType(name)
	if ending == kind || kind == "txt" && slices.Contains(textTypes, ending) {
		return name
	}
	return strings.TrimRight(name, ".") + "." + kind
}

// handleDocument makes an empty file of a type in a folder. It is there whole or not at all, and never in the place of
// something else.
func (d *Drive) handleDocument(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Folder string `json:"folder"`
		Name   string `json:"name"`
		Type   string `json:"type"`
	}
	if !decodeBody(w, r, &body) {
		return
	}
	c := d.currentConfig()
	p := personOf(r).person
	raw, ok := blank.Make(body.Type, pageLanguage(p, c.Web))
	if !ok {
		d.fail(w, errBadRequest)
		return
	}
	if _, _, ok, err := d.appsPlace(r, body.Folder); ok {
		if err == nil {
			err = errForbidden // (an app makes its own files)
		}
		d.fail(w, err)
		return
	}
	name := documentName(body.Name, body.Type)
	if !validName(body.Name) || !validName(name) {
		d.fail(w, errBadName)
		return
	}
	fsys, _ := d.openFor(r)
	defer fsys.Close()
	t, err := resolveChange(fsys, strings.TrimSuffix(body.Folder, "/")+"/"+name)
	if err == nil && t.top() {
		err = errTop
	}
	if err == nil {
		err = t.root.fault(newFile(t.root, t.rel, raw))
	}
	if err != nil {
		d.fail(w, err)
		return
	}
	fsys.touched(t.root, t.rel)
	writeJSON(w, http.StatusCreated, map[string]string{"path": t.display()})
}

// newFile puts a whole file at a free name, with its folder's owner and mode: errExists for one that is taken.
func newFile(r davRoot, rel string, content []byte) error {
	if exists(r, rel) {
		return errExists
	}
	if info, err := r.root.Stat(path.Dir(rel)); err != nil {
		return err
	} else if !info.IsDir() {
		return errNotFound
	}
	if err := ensureInternal(r, uploadsDir); err != nil {
		return err
	}
	part := path.Join(uploadsDir, newID()+".part")
	defer func() { _ = r.box().Remove(part) }()
	if err := writePart(r.inBox(), part, strings.NewReader(string(content))); err != nil {
		return err
	}
	err := linkFromBox(r, part, rel)
	if errors.Is(err, fs.ErrExist) {
		return errExists
	}
	return err
}

// stillBlank is whether an open file holds nothing of anyone's: it is empty, or as Drive made it.
func stillBlank(t target, info fs.FileInfo) bool {
	return blank.Is(fileType(t.rel), info.Size(), func() (io.ReadCloser, error) { return t.root.open(t.rel) })
}
