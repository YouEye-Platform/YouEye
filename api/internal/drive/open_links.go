package drive

import (
	"mime"
	"net/http"
	"path"
	"strings"
)

// The link an app gets for a file a person opened in it: https://drive.<domain>/open/<token>/file. The app's page
// reads the file there and, when the person may change it, saves it with PUT. The token in the address is all it needs
// (no cookie is read), and a browser lets only the app's own pages use it. An app that takes the file by messages never
// gets the link: Drive's page uses it for the app, and for a text file in its own editor.

const (
	linkMethods = "GET, HEAD, PUT"
	linkHeaders = "Content-Type, If-Match, If-None-Match, If-Modified-Since, If-Range, Range"
	linkExposed = "Accept-Ranges, Content-Length, Content-Range, ETag, Last-Modified"
)

func (d *Drive) handleOpenLink(w http.ResponseWriter, r *http.Request) {
	header := w.Header()
	// no-transform: a proxy that compresses would change the ETag the app sends back.
	header.Set("Cache-Control", "no-store, no-transform")
	header.Set("Referrer-Policy", "no-referrer")
	header.Add("Vary", "Origin")
	token := r.PathValue("token")
	s, h, p, ok := d.openedBy(token)
	web := d.webConfig()
	if !ok && s.Kind == openMessage {
		d.fail(w, errAway)
		return
	}
	if !ok || s.Kind == openWopi || web == nil {
		d.fail(w, errNotFound)
		return
	}
	allowed := strings.TrimSuffix(web.Origin, "/")
	if s.Kind == openByLink {
		allowed = h.origin()
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		if origin != allowed {
			d.fail(w, errForbidden)
			return
		}
		if s.Kind == openByLink {
			header.Set("Access-Control-Allow-Origin", origin)
			header.Set("Access-Control-Expose-Headers", linkExposed)
		}
	}
	switch r.Method {
	case http.MethodOptions:
		header.Set("Access-Control-Allow-Methods", linkMethods)
		header.Set("Access-Control-Allow-Headers", linkHeaders)
		header.Set("Access-Control-Max-Age", "600")
		w.WriteHeader(http.StatusNoContent)
	case http.MethodGet, http.MethodHead:
		if s.Kind == openByLink {
			d.appAsked(token, s)
		}
		d.readOpenLink(w, r, s, p)
	case http.MethodPut:
		d.saveOpenLink(w, r, s, token, p)
	default:
		header.Set("Allow", linkMethods+", OPTIONS")
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

func (d *Drive) readOpenLink(w http.ResponseWriter, r *http.Request, s openSession, p Person) {
	fsys, t, info, err := d.openedFile(s, p)
	if err != nil {
		d.fail(w, err)
		return
	}
	defer fsys.Close()
	f, err := t.root.open(t.rel)
	if err != nil {
		d.fail(w, err)
		return
	}
	defer f.Close()
	if opened, err := f.Stat(); err != nil || !opened.Mode().IsRegular() {
		d.fail(w, errNotFound)
		return
	} else {
		info = opened
	}
	name := path.Base(t.rel)
	h := w.Header()
	h.Set("ETag", `"`+fileVersion(info)+`"`)
	kind := mime.TypeByExtension(strings.ToLower(path.Ext(name)))
	if kind == "" {
		kind = "application/octet-stream"
	}
	h.Set("Content-Type", kind)
	// Opened as a page of its own, the file is a download, and could run nothing even if it were shown.
	h.Set("Content-Disposition", contentDisposition("attachment", name))
	h.Set("Content-Security-Policy", "sandbox; default-src 'none'")
	http.ServeContent(w, r, "", info.ModTime(), f)
}

func (d *Drive) saveOpenLink(w http.ResponseWriter, r *http.Request, s openSession, token string, p Person) {
	if !s.Write {
		d.fail(w, errForbidden)
		return
	}
	var match func(string) bool
	if want := strings.TrimSpace(strings.Join(r.Header.Values("If-Match"), ",")); want != "" && want != "*" {
		match = func(version string) bool {
			for _, tag := range strings.Split(want, ",") {
				if strings.Trim(strings.TrimPrefix(strings.TrimSpace(tag), "W/"), `"`) == version {
					return true
				}
			}
			return false
		}
	}
	info, err := d.saveOpened(s, token, p, pacedBody(w, r), r.ContentLength, "", match)
	if err != nil {
		d.fail(w, err)
		return
	}
	w.Header().Set("ETag", `"`+fileVersion(info)+`"`)
	w.Header().Set("Last-Modified", info.ModTime().UTC().Format(http.TimeFormat))
	w.WriteHeader(http.StatusNoContent)
}
