// Package releasecache provides optional exact-URL transport for staged
// releases. It never changes source identity, trust or artifact verification.
package releasecache

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const DefaultRoot = "/var/lib/youeye-state/release-cache"

type Object struct {
	SHA256 string `json:"sha256"`
	Bytes  int64  `json:"bytes"`
}
type Index struct {
	Schema  string            `json:"schema"`
	Objects map[string]Object `json:"objects"`
}

func Root() string {
	if root := os.Getenv("YOUEYE_RELEASE_CACHE"); root != "" {
		return root
	}
	return DefaultRoot
}
func validDigest(v string) bool {
	if len(v) != 64 {
		return false
	}
	_, e := hex.DecodeString(v)
	return e == nil && v == strings.ToLower(v)
}
func Load(root string) (Index, error) {
	var index Index
	info, e := os.Lstat(filepath.Join(root, "index.json"))
	if e != nil {
		return index, e
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0022 != 0 || info.Size() > 1<<20 {
		return index, fmt.Errorf("release cache index is not a protected regular file")
	}
	raw, e := os.ReadFile(filepath.Join(root, "index.json"))
	if e != nil {
		return index, e
	}
	if e = json.Unmarshal(raw, &index); e != nil || index.Schema != "youeye.release-cache.v1" || index.Objects == nil {
		return index, fmt.Errorf("invalid release cache index")
	}
	for source, obj := range index.Objects {
		u, err := url.Parse(source)
		if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.Fragment != "" || !validDigest(obj.SHA256) || obj.Bytes <= 0 {
			return index, fmt.Errorf("invalid release cache object")
		}
	}
	return index, nil
}

// MediaObjectPath preserves the full digest within ISO9660 filename limits.
func MediaObjectPath(digest string) string {
	if !validDigest(digest) {
		return ""
	}
	return filepath.Join(digest[:16], digest[16:32], digest[32:48], digest[48:])
}

func Open(root, source string) (*os.File, int64, error) {
	return openObject(root, source, false)
}

// OpenMedia verifies an object carried on portable answer media.
func OpenMedia(root, source string) (*os.File, int64, error) {
	return openObject(root, source, true)
}

func openObject(root, source string, media bool) (*os.File, int64, error) {
	index, e := Load(root)
	if e != nil {
		return nil, 0, e
	}
	obj, ok := index.Objects[source]
	if !ok {
		return nil, 0, os.ErrNotExist
	}
	name := obj.SHA256
	if media {
		name = MediaObjectPath(obj.SHA256)
	}
	path := filepath.Join(root, "objects", name)
	info, e := os.Lstat(path)
	if e != nil {
		return nil, 0, fmt.Errorf("cached release object is missing")
	}
	if !info.Mode().IsRegular() || info.Size() != obj.Bytes || info.Mode().Perm()&0022 != 0 {
		return nil, 0, fmt.Errorf("cached release object has invalid size or permissions")
	}
	f, e := os.Open(path)
	if e != nil {
		return nil, 0, e
	}
	h := sha256.New()
	n, e := io.Copy(h, f)
	if e != nil || n != obj.Bytes || hex.EncodeToString(h.Sum(nil)) != obj.SHA256 {
		f.Close()
		return nil, 0, fmt.Errorf("cached release object digest rejected")
	}
	if _, e = f.Seek(0, 0); e != nil {
		f.Close()
		return nil, 0, e
	}
	return f, n, nil
}

// openCached looks in the host's release cache, then in the box's offline
// bundle (OfflineRoot). A URL in neither is os.ErrNotExist. The offline
// bundle only ever adds files: one it can't give whole and unchanged (a file
// list or an object damaged or half removed) is a miss, so the file comes from
// the network as on any other box.
func openCached(source string) (*os.File, int64, error) {
	f, n, e := Open(Root(), source)
	if os.IsNotExist(e) {
		if root := OfflineRoot(); root != "" {
			if f, n, e := Open(root, source); e == nil {
				return f, n, nil
			}
		}
		return nil, 0, os.ErrNotExist
	}
	return f, n, e
}

type transport struct{ next http.RoundTripper }

type liveDiscoveryKey struct{}

// LiveDiscovery bypasses the frozen installation cache for mutable discovery.
// Ordinary network errors remain effective.
// Apply this only to discovery requests; exact artifact reads still use the cache.
func LiveDiscovery(ctx context.Context) context.Context {
	return context.WithValue(ctx, liveDiscoveryKey{}, true)
}

func Wrap(next http.RoundTripper) http.RoundTripper {
	if next == nil {
		next = http.DefaultTransport
	}
	return transport{next}
}
func (t transport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.Method != http.MethodGet {
		return t.next.RoundTrip(req)
	}
	var f *os.File
	var n int64
	e := error(os.ErrNotExist)
	if live, _ := req.Context().Value(liveDiscoveryKey{}).(bool); !live && !uncachedVerification(req.Context()) {
		f, n, e = openCached(req.URL.String())
	}
	if os.IsNotExist(e) {
		return roundTripRetryingConnect(t.next, req)
	}
	if e != nil {
		return nil, e
	}
	return &http.Response{StatusCode: 200, Status: "200 OK", Header: http.Header{"Content-Type": []string{"application/octet-stream"}, "X-YouEye-Release-Transport": []string{"verified-local-cache"}}, Body: f, ContentLength: n, Request: req}, nil
}

// connectRetryDelays are the waits before retrying a GET that never reached the server. A home resolver can time
// out for a moment (installs on a LAN with a flaky DNS server failed on one lookup).
var connectRetryDelays = []time.Duration{2 * time.Second, 5 * time.Second, 10 * time.Second, 20 * time.Second}

// roundTripRetryingConnect retries a GET only when no connection was made (DNS lookup or dial failed): nothing
// was sent, so a retry cannot repeat an effect. Any response, or a failure after connecting, is returned as is.
func roundTripRetryingConnect(next http.RoundTripper, req *http.Request) (*http.Response, error) {
	for attempt := 0; ; attempt++ {
		resp, err := next.RoundTrip(req)
		if err == nil || attempt >= len(connectRetryDelays) || !isConnectFailure(err) {
			return resp, err
		}
		timer := time.NewTimer(connectRetryDelays[attempt])
		select {
		case <-req.Context().Done():
			timer.Stop()
			return nil, err
		case <-timer.C:
		}
	}
}

func isConnectFailure(err error) bool {
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		return !dnsErr.IsNotFound
	}
	var opErr *net.OpError
	return errors.As(err, &opErr) && opErr.Op == "dial"
}
