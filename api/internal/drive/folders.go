package drive

import (
	"net/http"
	"path"
	"slices"
	"strings"
	"unicode/utf8"
)

// The sidebar's branches: a folder's own folders, by name alone (GET /api/files?folders=1). Nothing in them is opened or
// counted, so a branch opens at once however much there is.

type folderOnly struct {
	Name string `json:"name"`
}

// inListOrder puts names in the order of the full list.
func inListOrder(names []string) {
	slices.SortFunc(names, func(a, b string) int { return strings.Compare(strings.ToLower(a), strings.ToLower(b)) })
}

func writeFolders(w http.ResponseWriter, at string, names []string) {
	folders := make([]folderOnly, len(names))
	for i, name := range names {
		folders[i].Name = name
	}
	writeJSON(w, http.StatusOK, map[string]any{"path": at, "folders": folders})
}

// folderNames are the folders the full list (listDir, partEntries) has for the same place, in its order: the parts of a
// Library folder stand as the box names them.
func folderNames(fsys *davFS, t target) ([]string, error) {
	names := []string{}
	if t.made != nil {
		for _, part := range t.parts(fsys) {
			if _, err := part.root.root.Stat("."); err == nil {
				names = append(names, path.Base(part.root.shown))
			}
		}
		return names, nil
	}
	info, err := t.root.root.Stat(t.rel)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() || t.sole {
		return nil, errNotFound
	}
	dir, err := t.root.root.Open(t.rel)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	items, err := dir.ReadDir(-1)
	if err != nil {
		return nil, err
	}
	for _, item := range items {
		if item.IsDir() && shown(item.Name()) && utf8.ValidString(item.Name()) {
			names = append(names, item.Name())
		}
	}
	inListOrder(names)
	return names, nil
}

// appsFolders are the folders of the apps folder, or of a folder in an app's own files.
func (d *Drive) appsFolders(w http.ResponseWriter, r *http.Request, v *appView, rel string) {
	l, err := v.Listing(r.Context(), rel)
	if err != nil {
		d.fail(w, err)
		return
	}
	names := []string{}
	for _, it := range l.items {
		if it.Dir && !(rel != "" && leftBehind(it.Name)) {
			names = append(names, it.Name)
		}
	}
	inListOrder(names)
	writeFolders(w, appsDisplay(d.currentConfig(), rel), names)
}
