package drive

import (
	recent "container/list"
	"context"
	"slices"
	"strings"
	"sync"
	"syscall"

	"github.com/hanwen/go-fuse/v2/fs"
	"golang.org/x/sys/unix"
	"golang.org/x/text/unicode/norm"
)

// What a computer keeps beside a file. The box's share stores Windows' file attributes and the Mac's metadata in
// extended attributes, for the apps' files too: apps have nowhere to put them, so Drive takes them and keeps them in
// memory only, the latest of them, for as long as it runs. And the small files the Finder and Windows leave in every
// folder are refused, so they never reach an app.

const (
	// fileAttrsMax bounds all of them together, and fileAttrsEach how many one file has.
	fileAttrsMax  = 16 << 20
	fileAttrsEach = 64
	// attrValueMax is the largest value Linux takes.
	attrValueMax = 64 << 10
	// attrKeeping is what keeping one value takes in memory beside its own bytes (about, with its file's place here).
	attrKeeping = 512
)

// keptAttr is an attribute Samba writes for a computer: its DOS attributes, or a stream.
func keptAttr(name string) bool {
	return name == "user.DOSATTRIB" || strings.HasPrefix(name, "user.DosStream.")
}

// litterName is a file the Finder or Windows makes for itself in the folders it shows.
func litterName(name string) bool {
	switch strings.ToLower(name) {
	case ".ds_store", "thumbs.db", "desktop.ini":
		return true
	}
	return strings.HasPrefix(name, "._")
}

// fileAttrs are the attributes kept, by a person's id and a file's path in their apps folder. The zero value is ready.
type fileAttrs struct {
	mu    sync.Mutex
	files map[string]*recent.Element // of *attrsOf
	used  recent.List                // the latest used first
	bytes int
	// most is fileAttrsMax (tests set less).
	most int
}

type attrsOf struct {
	key    string
	values map[string][]byte
}

// attrsKey is a file's key, the same however the accents in its name are written.
func attrsKey(person, rel string) string { return person + "\x00" + norm.NFC.String(rel) }

func (a *fileAttrs) get(key, name string) ([]byte, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	e, ok := a.files[key]
	if !ok {
		return nil, false
	}
	a.used.MoveToFront(e)
	value, ok := e.Value.(*attrsOf).values[name]
	return value, ok
}

func (a *fileAttrs) names(key string) []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	var names []string
	if e, ok := a.files[key]; ok {
		for name := range e.Value.(*attrsOf).values {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	return names
}

func attrSize(key, name string, value []byte) int {
	return len(key) + len(name) + len(value) + attrKeeping
}

// set keeps a value; the files used longest ago make room for it.
func (a *fileAttrs) set(key, name string, value []byte, flags uint32) syscall.Errno {
	if len(value) > attrValueMax {
		return syscall.E2BIG
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	e, known := a.files[key]
	var old []byte
	has := false
	if known {
		old, has = e.Value.(*attrsOf).values[name]
	}
	switch {
	case has && flags&unix.XATTR_CREATE != 0:
		return syscall.EEXIST
	case !has && flags&unix.XATTR_REPLACE != 0:
		return syscall.ENODATA
	case !has && known && len(e.Value.(*attrsOf).values) >= fileAttrsEach:
		return syscall.ENOSPC
	}
	if !known {
		if a.files == nil {
			a.files = map[string]*recent.Element{}
		}
		e = a.used.PushFront(&attrsOf{key: key, values: map[string][]byte{}})
		a.files[key] = e
	}
	a.used.MoveToFront(e)
	if has {
		a.bytes -= attrSize(key, name, old)
	}
	e.Value.(*attrsOf).values[name] = slices.Clone(value)
	a.bytes += attrSize(key, name, value)
	most := a.most
	if most == 0 {
		most = fileAttrsMax
	}
	for a.bytes > most && a.used.Len() > 1 {
		a.drop(a.used.Back())
	}
	return 0
}

func (a *fileAttrs) remove(key, name string) syscall.Errno {
	a.mu.Lock()
	defer a.mu.Unlock()
	e, ok := a.files[key]
	if !ok {
		return syscall.ENODATA
	}
	f := e.Value.(*attrsOf)
	value, ok := f.values[name]
	if !ok {
		return syscall.ENODATA
	}
	a.bytes -= attrSize(key, name, value)
	delete(f.values, name)
	if len(f.values) == 0 {
		a.drop(e)
	}
	return 0
}

// drop forgets a file's. The caller holds mu.
func (a *fileAttrs) drop(e *recent.Element) {
	f := e.Value.(*attrsOf)
	for name, value := range f.values {
		a.bytes -= attrSize(f.key, name, value)
	}
	delete(a.files, f.key)
	a.used.Remove(e)
}

// forget drops what was kept for a deleted file or folder, and everything in it.
func (a *fileAttrs) forget(key string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.forgetLocked(key)
}

func (a *fileAttrs) forgetLocked(key string) {
	for k, e := range a.files {
		if k == key || strings.HasPrefix(k, key+"/") {
			a.drop(e)
		}
	}
}

// moved gives a renamed file or folder, and everything in it, its attributes under the new name.
func (a *fileAttrs) moved(from, to string) {
	if from == to {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if !strings.HasPrefix(to, from+"/") {
		a.forgetLocked(to)
	}
	type move struct {
		e  *recent.Element
		to string
	}
	var moves []move
	for k, e := range a.files {
		if k == from || strings.HasPrefix(k, from+"/") {
			moves = append(moves, move{e, to + strings.TrimPrefix(k, from)})
		}
	}
	for _, m := range moves {
		f := m.e.Value.(*attrsOf)
		delete(a.files, f.key)
		a.bytes += (len(m.to) - len(f.key)) * len(f.values)
		f.key = m.to
		a.files[m.to] = m.e
	}
}

var (
	_ fs.NodeGetxattrer    = (*fuseNode)(nil)
	_ fs.NodeSetxattrer    = (*fuseNode)(nil)
	_ fs.NodeListxattrer   = (*fuseNode)(nil)
	_ fs.NodeRemovexattrer = (*fuseNode)(nil)
)

// Getxattr never answers "not supported" (the kernel would then stop asking for the whole mount).
func (n *fuseNode) Getxattr(ctx context.Context, name string, dest []byte) (uint32, syscall.Errno) {
	_, p, errno := n.view(ctx)
	if errno != 0 {
		return 0, errno
	}
	value, ok := n.d.attrs.get(attrsKey(p.ID, n.rel()), name)
	if !ok {
		return 0, syscall.ENODATA
	}
	if len(value) > len(dest) {
		return uint32(len(value)), syscall.ERANGE
	}
	return uint32(copy(dest, value)), 0
}

func (n *fuseNode) Setxattr(ctx context.Context, name string, data []byte, flags uint32) syscall.Errno {
	_, p, errno := n.view(ctx)
	if errno != 0 {
		return errno
	}
	if !keptAttr(name) {
		return syscall.EOPNOTSUPP
	}
	return n.d.attrs.set(attrsKey(p.ID, n.rel()), name, data, flags)
}

func (n *fuseNode) Listxattr(ctx context.Context, dest []byte) (uint32, syscall.Errno) {
	_, p, errno := n.view(ctx)
	if errno != 0 {
		return 0, errno
	}
	var all []byte
	for _, name := range n.d.attrs.names(attrsKey(p.ID, n.rel())) {
		all = append(append(all, name...), 0)
	}
	if len(all) > len(dest) {
		return uint32(len(all)), syscall.ERANGE
	}
	return uint32(copy(dest, all)), 0
}

func (n *fuseNode) Removexattr(ctx context.Context, name string) syscall.Errno {
	_, p, errno := n.view(ctx)
	if errno != 0 {
		return errno
	}
	return n.d.attrs.remove(attrsKey(p.ID, n.rel()), name)
}
