package drive

import (
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"slices"
	"strconv"
	"strings"

	"golang.org/x/text/unicode/norm"
)

// webdavSource is an app that serves the person's files over WebDAV (Nextcloud): listed with PROPFIND, read with GET
// (and Range), and with write: true changed with PUT, MKCOL, MOVE, COPY and DELETE (the app's own trash keeps what is
// deleted). Names are the app's own; one Drive shows differently (made safe, or two that differ only in case) is
// found again through its folder's listing, by the name Drive shows or by its own.
type webdavSource struct {
	view *appView
	app  AppFolders
	decl webdavDecl
}

const propfindBody = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/>` +
	`<d:getcontentlength/><d:getlastmodified/><d:getcontenttype/></d:prop></d:propfind>`

type davResponse struct {
	Href     string        `xml:"href"`
	Propstat []davPropstat `xml:"propstat"`
}

type davPropstat struct {
	Prop struct {
		ResourceType struct {
			Collection *struct{} `xml:"collection"`
		} `xml:"resourcetype"`
		Length   string `xml:"getcontentlength"`
		Modified string `xml:"getlastmodified"`
		Type     string `xml:"getcontenttype"`
	} `xml:"prop"`
	Status string `xml:"status"`
}

// davResponses hands each item of a multistatus answer to each, as it is read; false from it ends the reading: a folder
// may have far more items than Drive shows. An answer is whole at the root's end, whatever comes after it. cut is one
// longer than Drive reads (maxAppJSON): each had the items before that.
func davResponses(body io.Reader, each func(davResponse) bool) (cut bool, err error) {
	limited := &io.LimitedReader{R: body, N: maxAppJSON}
	dec := xml.NewDecoder(limited)
	inside := false
	failed := func(err error) (bool, error) {
		if inside && limited.N <= 0 {
			return true, nil
		}
		return false, err
	}
	for {
		token, err := dec.Token()
		if err != nil {
			return failed(err)
		}
		if _, ok := token.(xml.EndElement); ok { // (Each item is read to its own end.)
			return false, nil
		}
		start, ok := token.(xml.StartElement)
		switch {
		case !ok:
		case !inside:
			if start.Name.Local != "multistatus" {
				return false, fmt.Errorf("a %s, not a multistatus", start.Name.Local)
			}
			inside = true
		case start.Name.Local == "response":
			var r davResponse
			if err := dec.DecodeElement(&r, &start); err != nil {
				return failed(err)
			}
			if !each(r) {
				return false, nil
			}
		default:
			if err := dec.Skip(); err != nil {
				return failed(err)
			}
		}
	}
}

// root is the declared path, without a trailing "/".
func (w *webdavSource) root() string { return strings.TrimSuffix(w.decl.Path, "/") }

// real is the path on the app of a place inner (as Drive names it), encoded: each name found in its folder's listing.
func (w *webdavSource) real(ctx context.Context, inner string) (string, error) {
	out := w.root()
	if inner == "" {
		return out, nil
	}
	dir := ""
	for _, name := range strings.Split(inner, "/") {
		l, err := w.list(ctx, dir)
		if err != nil {
			return "", err
		}
		it, ok := findReal(l.items, name)
		if !ok {
			return "", errNotFound
		}
		out += "/" + url.PathEscape(it.ref)
		dir = path.Join(dir, name)
	}
	return out, nil
}

// realNew is the path of a name in a folder to write or move to: the app's own name of a file already listed under
// that name (Drive may show a name the app does not have: "note" for "note.", "report (2).docx"), else the name as given.
func (w *webdavSource) realNew(ctx context.Context, inner string) (string, error) {
	dir, name := path.Split(inner)
	dir = strings.TrimSuffix(dir, "/")
	parent, err := w.real(ctx, dir)
	if err != nil {
		return "", err
	}
	if l, err := w.list(ctx, dir); err == nil {
		if it, ok := findReal(l.items, name); ok {
			return parent + "/" + url.PathEscape(it.ref), nil
		}
	}
	return parent + "/" + url.PathEscape(name), nil
}

func (w *webdavSource) list(ctx context.Context, inner string) (appList, error) {
	return w.view.s.listed(ctx, w.view.person.ID, w.app.ID, "dav\x00"+inner, func(ctx context.Context) (appList, error) {
		if inner != "" {
			if it, err := w.stat(ctx, inner); err != nil {
				return appList{}, err
			} else if !it.Dir {
				return appList{}, errNotFound
			}
		}
		dirPath, err := w.real(ctx, inner)
		if err != nil {
			return appList{}, err
		}
		return w.propfind(ctx, inner, dirPath)
	})
}

func (w *webdavSource) propfind(ctx context.Context, inner, dirPath string) (appList, error) {
	body, length, _ := func() (func() (io.Reader, error), int64, error) {
		return func() (io.Reader, error) { return strings.NewReader(propfindBody), nil }, int64(len(propfindBody)), nil
	}()
	resp, _, err := w.view.s.call(ctx, w.view.door, w.view.person, w.app, appCall{method: "PROPFIND", path: dirPath + "/",
		refusal: true, body: body, length: length,
		header: http.Header{"Depth": {"1"}, "Content-Type": {"application/xml; charset=utf-8"}}})
	if err != nil {
		return appList{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusMultiStatus {
		err := statusError(resp)
		drain(resp)
		if err == nil {
			err = &apiError{http.StatusBadGateway, "app_failed"}
		}
		return appList{}, err
	}
	self, _ := url.PathUnescape(dirPath)
	self = strings.TrimSuffix(self, "/")
	// The folder as the app names it, for its page there.
	root, _ := url.PathUnescape(w.root())
	folder := "/" + strings.Trim(strings.TrimPrefix(self, root), "/")
	// Listings stay in memory, many thousands of items of them: a folder's files share its page's address, and a name
	// keeps no whole path with it.
	page := ""
	if w.decl.Open != "" {
		page = fillPath(w.decl.Open, "", folder)
	}
	var items []appItem
	more, known, unread := false, false, false
	cut, err := davResponses(resp.Body, func(r davResponse) bool {
		u, err := url.Parse(r.Href)
		if err != nil {
			unread = true
			return true
		}
		p := strings.TrimSuffix(u.Path, "/")
		if p == self { // (self is "" for a root of "/")
			// (With an error for the folder itself, it says nothing of what is in it.)
			known = known || slices.ContainsFunc(r.Propstat, func(ps davPropstat) bool { return strings.Contains(ps.Status, " 2") })
			return true
		}
		if strings.TrimSuffix(path.Dir(p), "/") != self {
			return true
		}
		known = true
		name := strings.Clone(path.Base(p))
		it := appItem{ref: name, Name: name, Write: w.decl.Write}
		ok := false
		for _, ps := range r.Propstat {
			if !strings.Contains(ps.Status, " 200") {
				continue
			}
			ok = true
			if ps.Prop.ResourceType.Collection != nil {
				it.Dir = true
			}
			if n, err := strconv.ParseInt(strings.TrimSpace(ps.Prop.Length), 10, 64); err == nil && n >= 0 {
				it.Size = n
			}
			if t := parseTime(strings.TrimSpace(ps.Prop.Modified)); !t.IsZero() {
				it.Modified = t
			}
			if ps.Prop.Type != "" {
				it.Type = ps.Prop.Type
			}
		}
		if !ok {
			unread = true
			return true
		}
		if len(items) >= itemsMax {
			more = true
			return false
		}
		if it.Dir {
			it.Size = 0
		}
		if w.decl.Open != "" {
			it.Open = page
			if it.Dir {
				it.Open = fillPath(w.decl.Open, "", path.Join(folder, name))
			}
		}
		items = append(items, it)
		return true
	})
	// (An answer about other places, about none, or only of items that can't be read doesn't say that this folder is
	// empty: an empty one can be removed.)
	if err != nil || !known || unread && len(items) == 0 {
		return appList{}, &apiError{http.StatusBadGateway, "app_failed"}
	}
	more = more || cut
	w.view.s.nameItems(w.namesKey(inner), items, func(a, b string) bool { return a < b }, fileNames)
	sortItems(items)
	return appList{items: items, more: more, unread: unread}, nil
}

func (w *webdavSource) stat(ctx context.Context, inner string) (appItem, error) {
	parent, name := path.Split(inner)
	l, err := w.list(ctx, strings.TrimSuffix(parent, "/"))
	if err != nil {
		return appItem{}, err
	}
	it, ok := findReal(l.items, name)
	if !ok {
		return appItem{}, errNotFound
	}
	return it, nil
}

func (w *webdavSource) open(ctx context.Context, inner string, offset int64) (io.ReadCloser, appItem, error) {
	it, err := w.stat(ctx, inner)
	if err != nil {
		return nil, appItem{}, err
	}
	if it.Dir {
		return nil, appItem{}, errNotFound
	}
	p, err := w.real(ctx, inner)
	if err != nil {
		return nil, appItem{}, err
	}
	return openRange(ctx, w.view, w.app, p, it, offset)
}

func (w *webdavSource) thumbnail(context.Context, string) (*http.Response, error) {
	return nil, errNotFound
}

// putTries is how many free names a send tries: one may be taken in the app after Drive read the folder.
const putTries = 5

func (w *webdavSource) put(ctx context.Context, dir, name string, src io.ReaderAt, size int64, o putOptions) (string, error) {
	if !o.free {
		return name, w.putAs(ctx, dir, name, src, size, o)
	}
	if o.again != "" {
		// An earlier send of this file ended without an answer: when the app has it, it is there; else it goes under the
		// same name again, so whatever the app still makes of the first one is never a second file.
		if there, err := w.landed(ctx, dir, o.again, size); err != nil {
			return "", err
		} else if there {
			return o.again, nil
		}
		err := w.putAs(ctx, dir, o.again, src, size, o)
		if errors.Is(err, errExists) {
			if there, lerr := w.landed(ctx, dir, o.again, size); lerr != nil {
				return "", lerr
			} else if there {
				return o.again, nil
			}
		} else {
			return o.again, err
		}
	}
	var err error
	for range putTries {
		l, lerr := w.list(ctx, dir)
		if lerr != nil {
			return "", lerr
		}
		free := freeAppName(l.items, name)
		if err = w.putAs(ctx, dir, free, src, size, o); !errors.Is(err, errExists) {
			return free, err
		}
		// Someone made one of that name since the folder was read: look again.
		w.view.s.forgetApp(w.view.person.ID, w.app.ID)
	}
	return "", err
}

// putAs sends a file under name; free: only when the app has none of that name (errExists).
func (w *webdavSource) putAs(ctx context.Context, dir, name string, src io.ReaderAt, size int64, o putOptions) error {
	p, err := w.realNew(ctx, path.Join(dir, name))
	if err != nil {
		return err
	}
	header := http.Header{"Content-Type": {"application/octet-stream"}}
	if !o.modified.IsZero() {
		// Nextcloud keeps the file's own time from this (other servers leave it).
		header.Set("X-OC-Mtime", strconv.FormatInt(o.modified.Unix(), 10))
	}
	if o.free || o.fresh {
		// Never over a file someone made in between.
		header.Set("If-None-Match", "*")
	}
	if o.free && o.naming != nil {
		o.naming(name)
	}
	err = w.view.s.upload(ctx, w.view, w.app, appCall{method: http.MethodPut, path: p, upload: true, dav: true, header: header, length: size,
		body: func() (io.Reader, error) { return io.NewSectionReader(src, 0, size), nil }})
	var unsure *unsureError
	if (o.free || o.fresh) && errors.As(err, &unsure) {
		if there, lerr := w.landed(ctx, dir, name, size); lerr == nil && there {
			return nil
		}
	}
	return err
}

// landed looks in the app now for a file of that name and size.
func (w *webdavSource) landed(ctx context.Context, dir, name string, size int64) (bool, error) {
	w.view.s.forgetApp(w.view.person.ID, w.app.ID)
	l, err := w.list(ctx, dir)
	if err != nil {
		return false, err
	}
	it, ok := findReal(l.items, name)
	return ok && !it.Dir && it.Size == size, nil
}

// freeAppName is name, or name with a number before its extension, whichever the folder does not have (in either case,
// and however its accents are written: findReal).
func freeAppName(items []appItem, name string) string {
	key := func(n string) string { return strings.ToLower(norm.NFC.String(n)) }
	taken := make(map[string]bool, len(items))
	for _, it := range items {
		taken[key(it.Name)], taken[key(it.ref)] = true, true
	}
	has := func(n string) bool { return taken[key(n)] }
	if !has(name) {
		return name
	}
	stem, ext := nameParts(name)
	for i := 2; ; i++ {
		candidate := truncateName(stem, 255-len(ext)-12) + " (" + strconv.Itoa(i) + ")" + ext
		if !has(candidate) {
			return candidate
		}
	}
}

func (w *webdavSource) mkdir(ctx context.Context, inner string) error {
	p, err := w.realNew(ctx, inner)
	if err != nil {
		return err
	}
	resp, _, err := w.view.s.call(ctx, w.view.door, w.view.person, w.app, appCall{method: "MKCOL", path: p + "/"})
	if err != nil {
		return err
	}
	defer drain(resp)
	if resp.StatusCode == http.StatusMethodNotAllowed {
		return errExists
	}
	return newItemError(resp)
}

// newItemError is statusError for a WebDAV request that makes an item somewhere: a 409 says that the folder it was to
// go into isn't there.
func newItemError(resp *http.Response) error {
	if resp.StatusCode == http.StatusConflict {
		return errNotFound
	}
	return statusError(resp)
}

// move moves or copies inside the app, never over something there (Overwrite: F) unless over is set: then a file at
// to is replaced in the app in one step (never a folder).
func (w *webdavSource) move(ctx context.Context, from, to string, copy, over bool) error {
	src, err := w.real(ctx, from)
	if err != nil {
		return err
	}
	dst, err := w.realNew(ctx, to)
	if err != nil {
		return err
	}
	it, err := w.stat(ctx, from)
	if err != nil {
		return err
	}
	if src == dst && !copy {
		return w.moveToOwnName(ctx, to, it)
	}
	overwrite := "F"
	if it.Dir {
		src, dst = src+"/", dst+"/"
		if strings.HasPrefix(dst, src) {
			return errIntoItself
		}
	} else if over {
		if there, err := w.stat(ctx, to); err == nil && !there.Dir {
			overwrite = "T"
		}
	}
	method := "MOVE"
	if copy {
		method = "COPY"
	}
	key, err := w.view.s.door.key(ctx, w.view.door, w.app.ID, w.view.person.ID, true)
	if err != nil {
		return err
	}
	dest := *key.base
	destination := dest.String() + dst
	resp, _, err := w.view.s.call(ctx, w.view.door, w.view.person, w.app, appCall{method: method, path: src,
		header: http.Header{"Destination": {destination}, "Overwrite": {overwrite}, "Depth": {"infinity"}}})
	if err != nil {
		return err
	}
	defer drain(resp)
	return newItemError(resp)
}

// moveToOwnName is a move to the name the item has in the app already: nothing changes there. An item shown with a number
// ("scan (2).pdf", which is "scan.pdf" there) loses it, unless another one is shown by that name. (A name Drive can't
// show stays as it is: "note." is shown as "note".)
func (w *webdavSource) moveToOwnName(ctx context.Context, to string, it appItem) error {
	dir, name := path.Split(to)
	if n := norm.NFC.String(name); n != norm.NFC.String(it.ref) || n == it.Name {
		return nil
	}
	dir = strings.TrimSuffix(dir, "/")
	l, err := w.list(ctx, dir)
	if err != nil {
		return err
	}
	// (As Drive would show it.)
	shown := strings.ToLower(safeAppName(name, name, true))
	for _, other := range l.items {
		if other.ref != it.ref && strings.ToLower(other.Name) == shown {
			return errExists
		}
	}
	w.view.s.ownName(w.namesKey(dir), it.ref)
	return nil
}

// namesKey is a folder's key in the names given (nameItems).
func (w *webdavSource) namesKey(inner string) string {
	return listKey(w.view.person.ID, w.app.ID, "dav\x00"+inner)
}

func (w *webdavSource) remove(ctx context.Context, inner string) error {
	it, err := w.stat(ctx, inner)
	if err != nil {
		return err
	}
	p, err := w.real(ctx, inner)
	if err != nil {
		return err
	}
	if it.Dir {
		p += "/"
	}
	resp, _, err := w.view.s.call(ctx, w.view.door, w.view.person, w.app, appCall{method: http.MethodDelete, path: p})
	if err != nil {
		return err
	}
	defer drain(resp)
	return statusError(resp)
}
