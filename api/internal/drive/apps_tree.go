package drive

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

// treeSource is an app with a JSON API only (Immich, Paperless-ngx): its declared top folders, each a list of files,
// or a folder per item of another list (an album, a tag) with that item's files in it. Files are downloaded from the
// app; a folder with `upload` takes new files, and a list with `delete` lets its files be deleted (into the app's own
// trash where it has one). Nothing is moved or renamed.
type treeSource struct {
	view *appView
	app  AppFolders
	decl []treeDecl
}

// maxListPages is how many pages of one list Drive reads at most (with itemsMax, a list that never ends ends).
const maxListPages = 1000

func (t *treeSource) entry(name string) (treeDecl, bool) {
	for _, e := range t.decl {
		if e.Folder == name {
			return e, true
		}
	}
	return treeDecl{}, false
}

// where is a place in the tree: its top folder, the each item it is in (if any) and the file's name (if any).
type treePlace struct {
	entry    treeDecl
	folderID string
	file     string
	// folder is true for a folder (the top one, or an each item's).
	folder bool
	// items is true for the top folder of an each entry (its folders are listed).
	items bool
}

func (t *treeSource) place(ctx context.Context, inner string) (treePlace, error) {
	parts := strings.Split(inner, "/")
	e, ok := t.entry(parts[0])
	if !ok {
		return treePlace{}, errNotFound
	}
	p := treePlace{entry: e}
	switch {
	case len(parts) == 1:
		p.folder, p.items = true, e.Each != nil
	case e.Each == nil && len(parts) == 2:
		p.file = parts[1]
	case e.Each != nil && (len(parts) == 2 || len(parts) == 3):
		folders, err := t.folders(ctx, e)
		if err != nil {
			return treePlace{}, err
		}
		f, ok := findShown(folders.items, parts[1])
		if !ok {
			return treePlace{}, errNotFound
		}
		p.folderID = f.ref
		if len(parts) == 2 {
			p.folder = true
		} else {
			p.file = parts[2]
		}
	default:
		return treePlace{}, errNotFound
	}
	return p, nil
}

func (t *treeSource) list(ctx context.Context, inner string) (appList, error) {
	if inner == "" {
		out := make([]appItem, 0, len(t.decl))
		for _, e := range t.decl {
			out = append(out, appItem{Name: e.Folder, Dir: true, ref: e.Folder, Write: e.Upload != nil})
		}
		return appList{items: out}, nil
	}
	p, err := t.place(ctx, inner)
	if err != nil {
		return appList{}, err
	}
	if !p.folder {
		return appList{}, errNotFound
	}
	if p.items {
		return t.folders(ctx, p.entry)
	}
	return t.files(ctx, p.entry, p.folderID)
}

// folders are an each entry's folders.
func (t *treeSource) folders(ctx context.Context, e treeDecl) (appList, error) {
	inner := e.Folder + "\x00"
	return t.view.s.listed(ctx, t.view.person.ID, t.app.ID, inner, func(ctx context.Context) (appList, error) {
		raw, more, err := t.fetch(ctx, *e.Each, "")
		if err != nil {
			return appList{}, err
		}
		items := make([]appItem, 0, len(raw))
		for _, r := range raw {
			items = append(items, appItem{Name: r.name, Dir: true, ref: r.id, Modified: pickTime(r.v, e.Each.Changed),
				Open: fillPath(e.Each.Open, r.id, "")})
		}
		t.view.s.nameItems(listKey(t.view.person.ID, t.app.ID, inner), items, idLess, titled)
		sortItems(items)
		return appList{items: items, more: more}, nil
	})
}

// files are a files list (in an each item's folder: folderID is its id).
func (t *treeSource) files(ctx context.Context, e treeDecl, folderID string) (appList, error) {
	inner := e.Folder + "\x00" + folderID + "\x00files"
	return t.view.s.listed(ctx, t.view.person.ID, t.app.ID, inner, func(ctx context.Context) (appList, error) {
		l := e.Files
		raw, more, err := t.fetch(ctx, l, folderID)
		if err != nil {
			return appList{}, err
		}
		// Tag names are optional: when the app does not give them (a role that may list documents but not tags), the
		// documents are listed without tags, never with the raw ids. Such a listing is kept only as long as the
		// failure is (tagNames), so the tags come back as soon as that expires.
		var tagNames map[string]string
		var until time.Time
		withTags := l.Tags != ""
		if withTags && l.TagNames != nil {
			var kept time.Time
			tagNames, kept, withTags = t.tagNames(ctx, *l.TagNames)
			if !withTags {
				if ctx.Err() != nil {
					// Everyone who waited has gone during the tag lookup: no list, nothing kept.
					return appList{}, ctx.Err()
				}
				until = kept
			}
		}
		items := make([]appItem, 0, len(raw))
		for _, r := range raw {
			it := appItem{Name: r.name, ref: r.id, Size: -1, Modified: pickTime(r.v, l.Changed), Taken: pickTime(r.v, l.Taken),
				Title: pickText(r.v, l.Title), Type: pickText(r.v, l.Type), Thumb: l.Thumbnail != "",
				Open: fillPath(l.Open, r.id, ""), Write: l.Delete != nil}
			if n, ok := pickInt(r.v, l.Size); ok {
				it.Size = n
			}
			if withTags {
				it.Tags = tagsOf(r.v, l.Tags, tagNames)
			}
			if it.dated = !it.Modified.IsZero(); !it.dated {
				it.Modified = it.Taken
			}
			items = append(items, it)
		}
		t.view.s.nameItems(listKey(t.view.person.ID, t.app.ID, inner), items, idLess, titled)
		sortItems(items)
		out := appList{items: items, more: more, until: until}
		if l.Stat != nil {
			out.size = func(ctx context.Context, ref string) (int64, bool) { return t.size(ctx, *l.Stat, ref) }
		}
		return out, nil
	})
}

// size asks the app for one file's size.
func (t *treeSource) size(ctx context.Context, stat statDecl, ref string) (int64, bool) {
	// (No refusal: the key has just read the list, so a 403 is about this file.)
	resp, _, err := t.view.s.call(ctx, t.view.door, t.view.person, t.app,
		appCall{method: http.MethodGet, path: fillPath(stat.Path, ref, "")})
	if err != nil {
		return 0, false
	}
	body, err := readJSON(resp)
	if err != nil {
		return 0, false
	}
	return pickInt(body, stat.Size)
}

// tagLookupFailed marks a kept tag list the app did not give (no item id holds a NUL).
const tagLookupFailed = "\x00failed"

// tagNames are a tag_names list's names by id, and false when the app did not give them. A failure is kept as long as
// a listing (listKeep), so the tags come back once the app gives them; it is never told to the door as a refused key.
func (t *treeSource) tagNames(ctx context.Context, l listDecl) (names map[string]string, until time.Time, ok bool) {
	kept, err := t.view.s.listed(ctx, t.view.person.ID, t.app.ID, "\x00tags\x00"+l.Path, func(ctx context.Context) (appList, error) {
		raw, _, err := t.fetchList(ctx, l, "", true)
		if err != nil {
			if ctx.Err() != nil {
				// The caller has gone: nothing is learnt about the app.
				return appList{}, err
			}
			t.view.s.log.Info("an app's tag names could not be read; its documents are listed without tags",
				"app", t.app.ID, "error", describe(err))
			return appList{items: []appItem{{ref: tagLookupFailed}}}, nil
		}
		out := make([]appItem, 0, len(raw))
		for _, r := range raw {
			out = append(out, appItem{Name: r.name, ref: r.id})
		}
		return appList{items: out}, nil
	})
	items := kept.items
	if err != nil {
		return nil, t.view.s.now(), false // (a listing made without them is not kept)
	}
	if len(items) == 1 && items[0].ref == tagLookupFailed {
		return nil, kept.until, false
	}
	names = make(map[string]string, len(items))
	for _, it := range items {
		names[it.ref] = it.Name
	}
	return names, kept.until, true
}

// tagsOf is an item's tags by name: a list of names, or of ids named by tag_names.
func tagsOf(v any, field string, names map[string]string) []string {
	x, ok := pick(v, field)
	list, isList := x.([]any)
	if !ok || !isList {
		return nil
	}
	var out []string
	for _, t := range list {
		s, ok := text(t)
		if !ok {
			continue
		}
		if names != nil {
			// Ids are named by tag_names; an id it does not name is left out, never shown as a number.
			name, ok := names[s]
			if !ok {
				continue
			}
			s = name
		}
		if s = strings.TrimSpace(s); s != "" && len(out) < 50 {
			out = append(out, truncateName(s, 100))
		}
	}
	return out
}

type rawItem struct {
	id, name string
	v        any
}

// fetch reads a whole list, page after page: by its next field (only its path and query are used, on the app
// itself) or by a page number; at most itemsMax items (more: the app has others). A page with no items, or the same
// items again, ends it.
func (t *treeSource) fetch(ctx context.Context, l listDecl, folderID string) (items []rawItem, more bool, err error) {
	return t.fetchList(ctx, l, folderID, false)
}

// fetchList is fetch; an optional list's 401 and 403 are its own failure, not a refused key (appCall.optional).
func (t *treeSource) fetchList(ctx context.Context, l listDecl, folderID string, optional bool) (items []rawItem, more bool, err error) {
	method := l.Method
	if method == "" {
		method = http.MethodGet
	}
	page := 1
	if l.Page != nil && l.Page.Start != nil {
		page = *l.Page.Start
	}
	basePath := fillPath(l.Path, folderID, "")
	nextPath := ""
	var out []rawItem
	seen := map[string]bool{}
	last := ""
	pages := 0
	for ; pages < maxListPages; pages++ {
		call := appCall{method: method, refusal: true, optional: optional, header: http.Header{"Accept": {"application/json"}}}
		extra := url.Values{}
		if l.Page != nil && l.Page.In != "body" {
			extra.Set(l.Page.Param, strconv.Itoa(page))
		}
		call.path = withQuery(basePath, fillQuery(l.Query, folderID, extra))
		if nextPath != "" {
			call.path = nextPath
		}
		if method == http.MethodPost {
			body := fillBody(l.Body, folderID)
			if l.Page != nil && l.Page.In == "body" {
				body[l.Page.Param] = page
			}
			var err error
			if call.body, call.length, err = jsonBody(body); err != nil {
				return nil, false, err
			}
			call.header.Set("Content-Type", "application/json")
		}
		resp, _, err := t.view.s.call(ctx, t.view.door, t.view.person, t.app, call)
		if err != nil {
			return nil, false, err
		}
		v, err := readJSON(resp)
		if err != nil {
			return nil, false, err
		}
		x, _ := pick(v, l.Items)
		list, ok := x.([]any)
		if !ok {
			if pages == 0 {
				return nil, false, &apiError{http.StatusBadGateway, "app_failed"}
			}
			break
		}
		if len(list) == 0 {
			break
		}
		var sig strings.Builder
		for _, item := range list {
			id := pickText(item, l.ID)
			sig.WriteString(id + "\x00")
			if !validItemID(id) || seen[id] {
				continue
			}
			if len(out) >= itemsMax {
				return out, true, nil
			}
			seen[id] = true
			out = append(out, rawItem{id: id, name: pickText(item, l.Name), v: item})
		}
		if sig.String() == last {
			// The app ignores the page asked for: the same page again ends the list.
			break
		}
		last = sig.String()
		switch {
		case l.Next != "":
			n := pickText(v, l.Next)
			if n == "" {
				return out, false, nil
			}
			next, ok := samePathQuery(n)
			if !ok {
				return out, false, nil
			}
			nextPath = next
		case l.Page != nil:
			page++
		default:
			return out, false, nil
		}
	}
	return out, pages == maxListPages, nil
}

// samePathQuery is a next page's address as a path and query on the app (an app behind its own web address writes
// that address; Drive asks the app itself). Anything not a path on the app is no next page.
func samePathQuery(next string) (string, bool) {
	u, err := url.Parse(next)
	if err != nil || u.Opaque != "" || u.User != nil {
		return "", false
	}
	p := u.EscapedPath()
	if !appPath(p) && !appPath(u.Path) {
		return "", false
	}
	return withQuery(p, u.RawQuery), true
}

func (t *treeSource) stat(ctx context.Context, inner string) (appItem, error) {
	if !strings.Contains(inner, "/") {
		for _, it := range t.listTop() {
			if it.Name == inner {
				return it, nil
			}
		}
		return appItem{}, errNotFound
	}
	parent, name := path.Split(inner)
	l, err := t.list(ctx, strings.TrimSuffix(parent, "/"))
	if err != nil {
		return appItem{}, err
	}
	it, ok := findShown(l.items, name)
	if !ok {
		return appItem{}, errNotFound
	}
	return it, nil
}

func (t *treeSource) listTop() []appItem {
	l, _ := t.list(context.Background(), "")
	return l.items
}

// file is a file of the tree and its list. Its size may not be known yet: no one file waits for all the others' sizes.
func (t *treeSource) file(ctx context.Context, inner string) (appItem, treePlace, error) {
	p, err := t.place(ctx, inner)
	if err != nil {
		return appItem{}, treePlace{}, err
	}
	if p.file == "" {
		return appItem{}, treePlace{}, errNotFound
	}
	files, err := t.files(noSizes(ctx), p.entry, p.folderID)
	if err != nil {
		return appItem{}, treePlace{}, err
	}
	it, ok := findShown(files.items, p.file)
	if !ok {
		return appItem{}, treePlace{}, errNotFound
	}
	return it, p, nil
}

func (t *treeSource) open(ctx context.Context, inner string, offset int64) (io.ReadCloser, appItem, error) {
	it, p, err := t.file(ctx, inner)
	if err != nil {
		return nil, appItem{}, err
	}
	l := p.entry.Files
	from := withQuery(fillPath(l.Download, it.ref, ""), fillQuery(l.DownloadQuery, it.ref, nil))
	if it.Size >= 0 || l.Stat == nil {
		return openRange(ctx, t.view, t.app, from, it, offset)
	}
	// Still to be told for the folder: asked now for this file, whose download may not tell it.
	gen, sized := t.view.gen(t.app), it
	if size, ok := t.size(ctx, *l.Stat, it.ref); ok {
		sized.Size = size
	}
	body, opened, err := openRange(ctx, t.view, t.app, from, sized, offset)
	if err == nil {
		// (Learnt for the listing, which has no size of it.)
		t.view.learnSize(t.app, it, gen, opened.Size)
	}
	return body, opened, err
}

// openRange downloads from offset: with a Range when it is not the start (an app that sends the whole file anyway
// has its first bytes skipped). The answer's own size is the file's (told), whatever the app's list said: a file changed
// in the app since it was listed is read whole, and the listing it contradicts is dropped.
func openRange(ctx context.Context, v *appView, a AppFolders, p string, it appItem, offset int64) (io.ReadCloser, appItem, error) {
	call := appCall{method: http.MethodGet, path: p, stream: true, refusal: true, header: http.Header{}}
	if offset > 0 {
		call.header.Set("Range", "bytes="+strconv.FormatInt(offset, 10)+"-")
	}
	gen := v.gen(a)
	resp, _, err := v.s.call(ctx, v.door, v.person, a, call)
	if err != nil {
		return nil, appItem{}, err
	}
	body, size := resp.Body, int64(-1)
	empty := func() {
		drain(resp)
		body = io.NopCloser(strings.NewReader(""))
	}
	switch {
	case resp.StatusCode == http.StatusRequestedRangeNotSatisfiable:
		if total, ok := rangeTotal(resp.Header.Get("Content-Range")); ok {
			size = total
		}
		empty()
	case resp.StatusCode == http.StatusPartialContent && offset > 0:
		if total, ok := rangeTotal(resp.Header.Get("Content-Range")); ok {
			size = total
		}
	case resp.StatusCode == http.StatusOK:
		// The whole file, whatever was asked: its length is the file's size.
		size = resp.ContentLength
		if size >= 0 && offset >= size {
			resp.Body.Close()
			body = io.NopCloser(strings.NewReader(""))
		} else if offset > 0 {
			if _, err := io.CopyN(io.Discard, resp.Body, offset); err != nil {
				resp.Body.Close()
				return nil, appItem{}, &apiError{http.StatusBadGateway, "app_failed"}
			}
		}
	default:
		err := statusError(resp)
		drain(resp)
		if err == nil {
			err = &apiError{http.StatusBadGateway, "app_failed"}
		}
		return nil, appItem{}, err
	}
	if size >= 0 {
		v.learnSize(a, it, gen, size)
		it.Size, it.told = size, true
	} else if it.unmarked = len(resp.TransferEncoding) == 0; it.unmarked && it.Size >= 0 {
		// Nothing tells where this download ends but the connection's end: one that ends before the size listed was cut
		// off (or the file changed since), and is never given as a whole file.
		body = &unmarkedBody{ReadCloser: body, left: it.Size - offset, short: func() { v.dropListing(a, it) }}
	}
	return body, it, nil
}

// unmarkedBody is a download that says neither its length nor its end: an end before left bytes is an error.
type unmarkedBody struct {
	io.ReadCloser
	left  int64
	short func()
}

func (b *unmarkedBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	b.left -= int64(n)
	if err == io.EOF && b.left > 0 {
		b.short()
		return n, errStreamCut
	}
	return n, err
}

// rangeTotal is the size a "bytes a-b/total" Content-Range tells.
func rangeTotal(h string) (int64, bool) {
	_, total, ok := strings.Cut(h, "/")
	if !ok || !strings.HasPrefix(h, "bytes ") {
		return 0, false
	}
	n, err := strconv.ParseInt(total, 10, 64)
	return n, err == nil && n >= 0
}

func (t *treeSource) thumbnail(ctx context.Context, inner string) (*http.Response, error) {
	it, p, err := t.file(ctx, inner)
	if err != nil {
		return nil, err
	}
	l := p.entry.Files
	if l.Thumbnail == "" {
		return nil, errNotFound
	}
	resp, _, err := t.view.s.call(ctx, t.view.door, t.view.person, t.app, appCall{method: http.MethodGet, refusal: true,
		path: withQuery(fillPath(l.Thumbnail, it.ref, ""), fillQuery(l.ThumbnailQuery, it.ref, nil))})
	if err != nil {
		return nil, err
	}
	if err := statusError(resp); err != nil {
		drain(resp)
		return nil, err
	}
	return resp, nil
}

// put sends a file to a top folder that takes uploads, as a form with the file in its field. The app names it (an
// app that keeps a file once may answer that it has it already: that is a success).
func (t *treeSource) put(ctx context.Context, dir, name string, src io.ReaderAt, size int64, o putOptions) (string, error) {
	if strings.Contains(dir, "/") || dir == "" {
		return "", errForbidden
	}
	e, ok := t.entry(dir)
	if !ok {
		return "", errNotFound
	}
	if e.Upload == nil {
		return "", errAppReadOnly
	}
	u := e.Upload
	typ := mime.TypeByExtension(strings.ToLower(filepath.Ext(name)))
	if typ == "" {
		typ = rawPhotoType(name)
	}
	if typ == "" {
		typ = sniffType(src, size)
	}
	if i := strings.IndexByte(typ, ';'); i >= 0 {
		typ = strings.TrimSpace(typ[:i])
	}
	if !typeAllowed(u.Types, typ) {
		return "", errAppRefusedFile
	}
	if o.modified.IsZero() {
		o.modified = time.Now()
	}
	values := map[string]string{"file.name": name, "file.size": strconv.FormatInt(size, 10),
		"file.changed": o.modified.UTC().Format(time.RFC3339), "file.type": typ}
	fill := func(s string) string {
		for k, v := range values {
			s = strings.ReplaceAll(s, "${"+k+"}", v)
		}
		return s
	}
	var head bytes.Buffer
	mw := multipart.NewWriter(&head)
	for _, k := range sortedKeys(u.Form) {
		if err := mw.WriteField(k, fill(u.Form[k])); err != nil {
			return "", err
		}
	}
	h := textproto.MIMEHeader{}
	h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="%s"; filename="%s"`, escapeQuotes(u.Field), escapeQuotes(name)))
	h.Set("Content-Type", typ)
	if _, err := mw.CreatePart(h); err != nil {
		return "", err
	}
	tail := "\r\n--" + mw.Boundary() + "--\r\n"
	method := u.Method
	if method == "" {
		method = http.MethodPost
	}
	if o.naming != nil {
		o.naming(name)
	}
	call := appCall{method: method, path: u.Path, upload: true,
		header: http.Header{"Content-Type": {mw.FormDataContentType()}, "Accept": {"application/json"}},
		length: int64(head.Len()) + size + int64(len(tail)),
		body: func() (io.Reader, error) {
			return io.MultiReader(bytes.NewReader(head.Bytes()), io.NewSectionReader(src, 0, size), strings.NewReader(tail)), nil
		}}
	if err := t.view.s.upload(ctx, t.view, t.app, call); err != nil {
		return "", err
	}
	t.view.s.letGo(t.view.person.ID, t.app.ID, name)
	return name, nil
}

func sortedKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func escapeQuotes(s string) string {
	return strings.NewReplacer("\\", "\\\\", `"`, "\\\"", "\r", "", "\n", "").Replace(s)
}

// rawPhotos are the endings of cameras' and phones' raw photos: no table of the system's knows them, and their content
// looks like any data.
var rawPhotos = strings.Fields("3fr arw cr2 cr3 crw dcr dng erf fff iiq k25 kdc mrw nef nrw orf pef raf raw rw2 rwl sr2 srf srw x3f")

// rawPhotoType is a raw photo's media type by its name; "" for anything else.
func rawPhotoType(name string) string {
	ext := strings.TrimPrefix(strings.ToLower(filepath.Ext(name)), ".")
	if !slices.Contains(rawPhotos, ext) {
		return ""
	}
	return "image/x-raw-" + ext
}

func sniffType(src io.ReaderAt, size int64) string {
	buf := make([]byte, min(size, 512))
	n, _ := src.ReadAt(buf, 0)
	return http.DetectContentType(buf[:n])
}

// typeAllowed is whether a media type is one an upload takes (any, when it names none).
func typeAllowed(types []string, typ string) bool {
	if len(types) == 0 {
		return true
	}
	for _, t := range types {
		if t == typ || (strings.HasSuffix(t, "/*") && strings.HasPrefix(typ, strings.TrimSuffix(t, "*"))) {
			return true
		}
	}
	return false
}

func (t *treeSource) mkdir(context.Context, string) error { return errForbidden }

func (t *treeSource) move(context.Context, string, string, bool, bool) error { return errForbidden }

// remove deletes one file (a folder of the tree can't be deleted from Drive).
func (t *treeSource) remove(ctx context.Context, inner string) error {
	if p, err := t.place(ctx, inner); err == nil && p.folder {
		return errForbidden
	}
	it, p, err := t.file(ctx, inner)
	if err != nil {
		return err
	}
	d := p.entry.Files.Delete
	if d == nil {
		return errAppReadOnly
	}
	method := d.Method
	if method == "" {
		method = http.MethodDelete
	}
	call := appCall{method: method, path: fillPath(d.Path, it.ref, "")}
	if d.Body != nil {
		if call.body, call.length, err = jsonBody(fillBody(d.Body, it.ref)); err != nil {
			return err
		}
		call.header = http.Header{"Content-Type": {"application/json"}}
	}
	resp, _, err := t.view.s.call(ctx, t.view.door, t.view.person, t.app, call)
	if err != nil {
		return err
	}
	defer drain(resp)
	return statusError(resp)
}
