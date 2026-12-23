package drive

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"golang.org/x/image/bmp"
	"golang.org/x/image/tiff"
	"golang.org/x/sys/unix"
)

// One reaper per process, just as in the container.
var testProcesses = sync.OnceValue(NewProcesses)

func TestMain(m *testing.M) {
	if len(os.Args) == 3 && os.Args[1] == "drive" {
		testChild(os.Args[2])
	}
	if len(os.Args) == 5 && os.Args[1] == "drive" && os.Args[2] == "thumbnail" {
		if Main(context.Background(), os.Args[2:]) != nil {
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func picture(t *testing.T, ext string) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 400, 200))
	for y := range 200 {
		for x := range 400 {
			c := color.RGBA{R: 255, A: 255}
			if x >= 200 {
				c = color.RGBA{B: 255, A: 255}
			}
			img.SetRGBA(x, y, c)
		}
	}
	var buf bytes.Buffer
	var err error
	switch ext {
	case "png":
		err = png.Encode(&buf, img)
	case "gif":
		err = gif.Encode(&buf, img, nil)
	case "tiff":
		err = tiff.Encode(&buf, img, nil)
	case "bmp":
		err = bmp.Encode(&buf, img)
	default:
		err = jpeg.Encode(&buf, img, nil)
	}
	if err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func number(n int) string           { return string(binary.BigEndian.AppendUint32(nil, uint32(n))) }
func atom(name, data string) string { return number(len(data)+8) + name + data }

func testCover(ext string, img []byte) []byte {
	const mime = "image/jpeg"
	switch ext {
	case "mp3":
		body := "\x00" + mime + "\x00\x03\x00" + string(img)
		frame := "APIC" + number(len(body)) + "\x00\x00" + body
		n := len(frame)
		return append([]byte("ID3\x03\x00\x00\x00\x00"), append([]byte{byte(n >> 7), byte(n & 127)}, frame...)...)
	case "m4a":
		art := atom("covr", atom("data", number(13)+number(0)+string(img)))
		return []byte(atom("ftyp", "M4A ") + atom("moov", atom("udta", atom("meta", number(0)+atom("ilst", art)))))
	default:
		block := number(3) + number(len(mime)) + mime + number(0) + number(400) + number(200) + number(24) + number(0) + number(len(img)) + string(img)
		return []byte("fLaC\x86" + number(len(block))[1:] + block)
	}
}

func TestPreviewFormats(t *testing.T) {
	// Solid 32x16 swatches encoded as WebP and HEIC.
	const webp = "UklGRkQAAABXRUJQVlA4IDgAAAAQAwCdASogABAAPm0skUWkIqGYBABABsSgB2APwAAQigAA/u4KZ//5glfkG7UP//npmvMH9NAAAA=="
	const heic = "AAAAHGZ0eXBoZWljAAAAAG1pZjFoZWljbWlhZgAAAXxtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAABoAABAAAAAAAAADYAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAA5waXRtAAAAAAABAAAA/GlwcnAAAADcaXBjbwAAAHVodmNDAQNwAAAAkAAAAAAAHvAA/P34+AAADwNgAAEAGEABDAH//wNwAAADAJAAAAMAAAMAHroCQGEAAQApQgEBA3AAAAMAkAAAAwAAAwAeoCCBBZbqrprm4CGgwIAAAAyAAAADAIRiAAEABkQBwXPBiQAAABNjb2xybmNseAABAA0ABoAAAAAUaXNwZQAAAAAAAABAAAAAQAAAAChjbGFwAAAAIAAAAAEAAAAQAAAAAf///+AAAAAC////0AAAAAIAAAAQcGl4aQAAAAADCAgIAAAAGGlwbWEAAAAAAAAAAQABBYECAwWEAAAAPm1kYXQAAAAyKAGvBHIWhzRlA4p4/uVX//872OQ+pa77v75BS+hSPdrpAfAt0EyxsWhkRFAbtJL+BQc="
	for _, ext := range []string{"jpg", "gif", "tiff", "bmp", "png", "webp", "heic", "heif", "mp3", "m4a", "flac"} {
		t.Run(ext, func(t *testing.T) {
			data := picture(t, ext)
			w, h := 256, 128
			switch ext {
			case "webp", "heic", "heif":
				encoded := webp
				if ext != "webp" {
					if _, err := exec.LookPath("heif-thumbnailer"); err != nil {
						t.Skip("requires the image's HEIC decoder")
					}
					encoded = heic
				}
				data, _ = base64.StdEncoding.DecodeString(encoded)
				w, h = 32, 16
			case "mp3", "m4a", "flac":
				data = testCover(ext, data)
			}
			file, err := os.CreateTemp(t.TempDir(), "preview")
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			if _, err = file.WriteAt(data, 0); err != nil {
				t.Fatal(err)
			}
			out, err := os.CreateTemp(t.TempDir(), "result")
			if err != nil {
				t.Fatal(err)
			}
			defer out.Close()
			ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
			defer cancel()
			if testProcesses().preview(ctx, file, out, "/proc/self/exe", "drive", "thumbnail", "."+ext, "s") != previewMade {
				t.Fatal("preview worker failed")
			}
			if _, err := out.Seek(0, 0); err != nil {
				t.Fatal(err)
			}
			got, err := jpeg.Decode(out)
			if err != nil {
				t.Fatal(err)
			}
			if got.Bounds() != image.Rect(0, 0, w, h) {
				t.Fatalf("unexpected preview %v, %v", got.Bounds(), err)
			}
		})
	}
}

func TestPreviewOrientation(t *testing.T) {
	data := picture(t, "jpg")
	for _, o := range []byte{6, 8} {
		tag := "Exif\x00\x00MM\x00*" + number(8) + "\x00\x01\x01\x12\x00\x03" + number(1) + "\x00" + string(o) + "\x00\x00" + number(0)
		src := string(data[:2]) + "\xff\xe1" + number(len(tag) + 2)[2:] + tag + string(data[2:])
		var out bytes.Buffer
		if err := scalePreview(strings.NewReader(src), &out, 256); err != nil {
			t.Fatal(err)
		}
		img, err := jpeg.Decode(&out)
		if err != nil {
			t.Fatal(err)
		}
		r, _, b, _ := img.At(10, 10).RGBA()
		if img.Bounds() != image.Rect(0, 0, 128, 256) || (r > b) != (o == 6) {
			t.Errorf("orientation %d: %v, red %d blue %d", o, img.Bounds(), r, b)
		}
	}
}

func TestPreviewLimits(t *testing.T) {
	// A header alone suffices for DecodeConfig. Decoding the pixels would fail with EOF instead.
	gifHeader := []byte("GIF89a\xe0\x2e\x10\x27\x00\x00\x00")
	var out bytes.Buffer
	if cfg, _, err := image.DecodeConfig(bytes.NewReader(gifHeader)); err != nil || cfg.Width*cfg.Height != 120_000_000 {
		t.Fatal(cfg, err)
	}
	if err := scalePreview(bytes.NewReader(gifHeader), &out, 256); err != noThumbnail {
		t.Fatalf("120 MP: %v", err)
	}
	meta := atom("meta", number(0)+atom("iprp", atom("ipco", atom("ispe", number(0)+number(12000)+number(10000)))))
	if heifPixels(strings.NewReader(meta), 0, int64(len(meta)), 0) != 0 {
		t.Fatal("oversized HEIC accepted")
	}
	tiles := atom("ispe", number(0)+number(512)+number(512)) + atom("ispe", number(0)+number(4000)+number(3000))
	meta = atom("meta", number(0)+atom("iprp", atom("ipco", tiles)))
	if got := heifPixels(strings.NewReader(meta), 0, int64(len(meta)), 0); got != 12_000_000 {
		t.Fatal("tiled HEIC", got)
	}
}

func TestPreviewDecodeMemory(t *testing.T) {
	frame := func(marker string, sampling ...string) string {
		s := "\xff\xd8\xff\xe0\x00\x04ab\xff" + marker + string([]byte{0, byte(8 + 3*len(sampling))}) + "\x08\x1b\x58\x1f\x40" + string([]byte{byte(len(sampling))})
		for i, f := range sampling {
			s += string([]byte{byte(i + 1)}) + f + "\x00"
		}
		return s
	}
	for name, tc := range map[string]struct {
		header string
		want   float64
	}{
		"phone photo":        {frame("\xc0", "\x22", "\x11", "\x11"), 1.5},
		"full colour":        {frame("\xc0", "\x11", "\x11", "\x11"), 3},
		"progressive":        {frame("\xc2", "\x22", "\x11", "\x11"), 7.5},
		"progressive colour": {frame("\xc2", "\x11", "\x11", "\x11"), 15},
		"cut off":            {"\xff\xd8\xff\xc0\x00", 15},
	} {
		if got := jpegPixelBytes(strings.NewReader(tc.header)); got != tc.want {
			t.Errorf("%s: %v bytes a pixel, not %v", name, got, tc.want)
		}
	}
	// 56 MP progressive would take 400 MiB: refused from its header alone (reading on would fail with EOF instead).
	if err := scalePreview(strings.NewReader(frame("\xc2", "\x22", "\x11", "\x11")), &bytes.Buffer{}, 256); err != noThumbnail {
		t.Fatal("a picture too big to open:", err)
	}
	// 45 MP of 16-bit colour is 343 MiB.
	header := "\x89PNG\r\n\x1a\n" + number(13)
	chunk := "IHDR" + number(9000) + number(5000) + "\x10\x02\x00\x00\x00"
	header += chunk + number(int(crc32.ChecksumIEEE([]byte(chunk))))
	if err := scalePreview(strings.NewReader(header), &bytes.Buffer{}, 256); err != noThumbnail {
		t.Fatal("a 16-bit picture too big to open:", err)
	}
}

func TestPreviewTurns(t *testing.T) {
	first := takeTurn(decodeShared + 1)
	takeTurn(decodeShared)() // small ones never wait
	second := make(chan struct{})
	go func() { takeTurn(decodeShared + 1)(); close(second) }()
	select {
	case <-second:
		t.Fatal("two big pictures at once")
	case <-time.After(100 * time.Millisecond):
	}
	first()
	select {
	case <-second:
	case <-time.After(5 * time.Second):
		t.Fatal("the next big picture still waits")
	}
}

func TestPreviewFailureRemembered(t *testing.T) {
	d, c, sub := webDrive(t)
	d.previews.dir, d.previews.wait = t.TempDir(), previewWait
	d.previews.configure(c)
	d.proc = testProcesses()
	person := c.People[0].ID
	b := signIn(t, d, sub, person)
	song := filepath.Join(HomePath(person), "song.mp3")
	if err := os.WriteFile(song, []byte("no cover"), 0600); err != nil {
		t.Fatal(err)
	}
	get := func() int { return b.do("GET", "/api/thumbnail?size=s&path=/home/song.mp3", nil).Code }
	marks := func() []string {
		names, _ := filepath.Glob(filepath.Join(d.previews.dir, "*", "*.none"))
		return names
	}
	if get() != 404 || len(marks()) != 1 {
		t.Fatal("the failure was not kept", marks())
	}
	// While it is kept no worker is asked: with every place taken it still answers 404, not 503.
	for range cap(d.previews.admitted) {
		d.previews.admitted <- struct{}{}
	}
	if code := get(); code != 404 {
		t.Fatal("tried again at once", code)
	}
	old := time.Now().Add(-2 * previewRetry)
	if err := os.Chtimes(marks()[0], old, old); err != nil {
		t.Fatal(err)
	}
	if code := get(); code != 503 {
		t.Fatal("never tried again", code)
	}
	d.previews.sweep(previewQuota)
	if len(marks()) != 0 {
		t.Fatal("an old mark stays")
	}
}

// previewBox is a Drive with a cache of its own and one person signed in.
func previewBox(t *testing.T) (d *Drive, home string, get func(name string) int, marks func() []string) {
	t.Helper()
	d, c, sub := webDrive(t)
	d.previews.dir, d.previews.wait = t.TempDir(), previewWait
	d.previews.configure(c)
	d.proc = testProcesses()
	b := signIn(t, d, sub, c.People[0].ID)
	return d, HomePath(c.People[0].ID), func(name string) int {
			return b.do("GET", "/api/thumbnail?size=s&path=/home/"+name, nil).Code
		}, func() []string {
			names, _ := filepath.Glob(filepath.Join(d.previews.dir, "*", "*.none"))
			return names
		}
}

// bigPicture needs its turn: more than decodeShared to open, a few hundred kB on disk.
func bigPicture(t *testing.T, name string) {
	t.Helper()
	var buf bytes.Buffer
	if err := (&png.Encoder{CompressionLevel: png.BestSpeed}).Encode(&buf, image.NewNRGBA(image.Rect(0, 0, 6000, 4400))); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(name, buf.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
}

// A good picture that only waited for another one's turn is asked again, never remembered as one without a picture.
func TestPreviewWaitIsNoFailure(t *testing.T) {
	d, home, get, marks := previewBox(t)
	bigPicture(t, filepath.Join(home, "big.png"))
	d.previews.wait = time.Second
	free := takeTurn(decodeShared + 1)
	code := get("big.png")
	free()
	if code != 503 || len(marks()) != 0 {
		t.Fatal("waited in vain:", code, marks())
	}
	d.previews.wait = previewWait
	if code := get("big.png"); code != 200 {
		t.Fatal("not made once its turn came:", code)
	}
}

// The same with the real limits: the turn comes only after more than a worker's own time. Beside it, a decoder that
// never ends is stopped with its worker, and its file is tried again in minutes.
func TestPreviewRealLimits(t *testing.T) {
	if os.Getenv("YOUEYE_SLOW_TESTS") == "" {
		t.Skip("takes 17 s: YOUEYE_SLOW_TESTS=1")
	}
	pid := filepath.Join(t.TempDir(), "pid")
	fakeDecoder(t, "echo $$ > "+pid+"; exec sleep 100")
	_, home, get, marks := previewBox(t)
	bigPicture(t, filepath.Join(home, "big.png"))
	smallHEIC(t, filepath.Join(home, "endless.heic"))
	free := takeTurn(decodeShared + 1)
	time.AfterFunc(previewLimit+2*time.Second, free)
	endless := make(chan int)
	go func() { endless <- get("endless.heic") }()
	if code := get("big.png"); code != 200 {
		t.Error("stopped while it waited:", code)
	}
	if code := <-endless; code != 404 || len(marks()) != 1 {
		t.Fatal("endless decoder:", code, marks())
	}
	if left := triedAgainIn(t, marks()[0]); left > previewPause {
		t.Error("tried again only in", left)
	}
	child, err := os.ReadFile(pid)
	if err != nil {
		t.Fatal(err)
	}
	for range 50 {
		if _, err := os.Stat("/proc/" + strings.TrimSpace(string(child))); err != nil {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Error("the decoder outlived its worker")
}

// fakeDecoder puts a shell script in the place of the image's HEIC decoder.
func fakeDecoder(t *testing.T, script string) {
	t.Helper()
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "heif-thumbnailer"), []byte("#!/bin/sh\n"+script+"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
}

func smallHEIC(t *testing.T, name string) {
	t.Helper()
	header := atom("meta", number(0)+atom("iprp", atom("ipco", atom("ispe", number(0)+number(640)+number(480)))))
	if err := os.WriteFile(name, []byte(header), 0600); err != nil {
		t.Fatal(err)
	}
}

func triedAgainIn(t *testing.T, mark string) time.Duration {
	t.Helper()
	info, err := os.Stat(mark)
	if err != nil {
		t.Fatal(err)
	}
	return previewRetry - time.Since(info.ModTime())
}

func TestPreviewLimitStartsWithTheTurn(t *testing.T) {
	var late atomic.Bool
	workLimit = time.AfterFunc(100*time.Millisecond, func() { late.Store(true) })
	defer func() { workLimit.Stop(); workLimit = nil }()
	first := make(chan func())
	other, err := os.Open("/proc/self/exe")
	if err != nil {
		t.Fatal(err)
	}
	if err := unix.Flock(int(other.Fd()), unix.LOCK_EX); err != nil {
		t.Fatal(err)
	}
	go func() { first <- takeTurn(decodeShared + 1) }()
	time.Sleep(300 * time.Millisecond)
	_ = other.Close()
	(<-first)()
	if late.Load() {
		t.Fatal("the wait for the turn was counted")
	}
	if !workLimit.Stop() {
		t.Fatal("no limit after the turn came")
	}
}

// A file the decoder refuses waits an hour; one whose decoder was killed, for memory say, only minutes.
func TestPreviewStoppedIsTriedSooner(t *testing.T) {
	for name, tc := range map[string]struct {
		script string
		pause  time.Duration
	}{
		"refused": {"exit 1", previewRetry},
		"killed":  {"kill -9 $$", previewPause},
	} {
		t.Run(name, func(t *testing.T) {
			fakeDecoder(t, tc.script)
			_, home, get, marks := previewBox(t)
			smallHEIC(t, filepath.Join(home, "a.heic"))
			if code := get("a.heic"); code != 404 || len(marks()) != 1 {
				t.Fatal(code, marks())
			}
			if left := triedAgainIn(t, marks()[0]); left > tc.pause || left < tc.pause-time.Minute {
				t.Errorf("tried again in %v, not %v", left, tc.pause)
			}
		})
	}
}

// A disk that fails says nothing of the picture (a folder in the file's place: every read is an error).
func TestPreviewDiskError(t *testing.T) {
	for _, ext := range []string{".jpg", ".gif", ".mp3", ".heic"} {
		dir, err := os.Open(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		if err := renderPreview(dir, io.Discard, ext, "s"); err == nil || errors.Is(err, noThumbnail) {
			t.Errorf("%s: %v", ext, err)
		}
		_ = dir.Close()
	}
}

// Without its volume Drive must not fill the container's own disk with pictures.
func TestPreviewCacheNotMounted(t *testing.T) {
	d, c, sub := webDrive(t)
	d.previews.dir, d.previews.volume = t.TempDir(), true
	d.previews.configure(c)
	d.proc = testProcesses()
	person := c.People[0].ID
	if err := os.WriteFile(filepath.Join(HomePath(person), "a.jpg"), picture(t, "jpg"), 0600); err != nil {
		t.Fatal(err)
	}
	if code := signIn(t, d, sub, person).do("GET", "/api/thumbnail?size=s&path=/home/a.jpg", nil).Code; code != 404 {
		t.Fatal(code)
	}
	if left, _ := os.ReadDir(d.previews.dir); len(left) != 0 {
		t.Fatal("written outside the volume", left)
	}
}

func TestThumbnail(t *testing.T) {
	d, c, sub := webDrive(t)
	d.previews.dir, d.previews.wait = t.TempDir(), previewWait
	d.previews.configure(c)
	d.proc = testProcesses()
	person := c.People[0].ID
	b := signIn(t, d, sub, person)
	home := HomePath(person)
	put := func(name string, data []byte) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(home, name), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	put("a.JPG", picture(t, "jpg"))
	put("track.mp3", nil)
	put("file.pdf", nil)
	list := b.do("GET", "/api/files?path=/home", nil)
	if strings.Count(list.Body.String(), `"thumb":"image"`) != 1 || strings.Count(list.Body.String(), `"thumb":"audio"`) != 1 {
		t.Fatal(list.Body)
	}
	const start = "/api/thumbnail?size=s&path=/home/"
	first := b.do("GET", start+"a.JPG", nil)
	if first.Code != 200 || first.Header().Get("Vary") != "Cookie" || first.Header().Get("Content-Type") != "image/jpeg" || first.Header().Get("Cache-Control") != "private, max-age=31536000, immutable" {
		t.Fatal(first.Code, first.Header(), first.Body)
	}
	cache := filepath.Join(d.previews.dir, previewHash(home))
	files, _ := os.ReadDir(cache)
	if len(files) != 1 {
		t.Fatal(files)
	}
	// Exhaust admission. A hit must still work without entering the decode queue.
	for range cap(d.previews.admitted) {
		d.previews.admitted <- struct{}{}
	}
	hit := b.do("GET", start+"a.JPG", nil)
	if hit.Code != 200 || !bytes.Equal(hit.Body.Bytes(), first.Body.Bytes()) {
		t.Fatal("missed cache")
	}
	busy := b.do("GET", "/api/thumbnail?size=m&path=/home/a.JPG", nil)
	if busy.Code != 503 || busy.Header().Get("Retry-After") != "2" {
		t.Fatal(busy.Code, busy.Header())
	}
	for range cap(d.previews.admitted) {
		<-d.previews.admitted
	}
	now := time.Now().Add(time.Minute)
	if err := os.Chtimes(filepath.Join(home, "a.JPG"), now, now); err != nil {
		t.Fatal(err)
	}
	if changed := b.do("GET", start+"a.JPG", nil); changed.Code != 200 {
		t.Fatal(changed.Code)
	}
	files, _ = os.ReadDir(cache)
	if len(files) != 2 {
		t.Fatal("unchanged key after edit")
	}
	for _, name := range []string{"large.jpg", "large.heic"} {
		put(name, nil)
		length := int64(200<<20) + 1
		if strings.HasSuffix(name, "heic") {
			length = 64<<20 + 1
		}
		if err := os.Truncate(filepath.Join(home, name), length); err != nil {
			t.Fatal(err)
		}
	}
	for name, to := range map[string]string{"link.jpg": "a.JPG", "alias": "."} {
		if err := os.Symlink(to, filepath.Join(home, name)); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"link.jpg", "alias/a.JPG", "large.jpg", "large.heic", "file.pdf"} {
		rec := b.do("GET", start+name, nil)
		if rec.Code != 404 || !strings.Contains(rec.Body.String(), "no_thumbnail") {
			t.Fatal(name, rec.Code)
		}
	}
	if err := os.WriteFile(filepath.Join(SharedPath("home"), "a.jpg"), picture(t, "jpg"), 0600); err != nil {
		t.Fatal(err)
	}
	const shared = "/api/thumbnail?size=m&path=/home_shared/a.jpg"
	if b.do("GET", shared, nil).Code != 200 {
		t.Fatal("owner cannot read shared preview")
	}
	other := signIn(t, d, sub, c.People[1].ID)
	if other.do("GET", shared, nil).Code != 404 {
		t.Fatal("shared preview visible to a nonmember")
	}
	d.previews.configure(&Config{})
	if _, err := os.Stat(cache); !os.IsNotExist(err) {
		t.Fatal("removed root retained")
	}
}

func TestPreviewSweep(t *testing.T) {
	c := previewCache{dir: t.TempDir()}
	for i := 0; i < 10; i++ {
		name := filepath.Join(c.dir, fmt.Sprintf("%d.jpg", i))
		if err := os.WriteFile(name, []byte("0123456789"), 0600); err != nil {
			t.Fatal(err)
		}
		at := time.Unix(int64(i), 0)
		if err := os.Chtimes(name, at, at); err != nil {
			t.Fatal(err)
		}
	}
	info, err := os.Stat(filepath.Join(c.dir, "0.jpg"))
	if err != nil {
		t.Fatal(err)
	}
	c.sweep(10 * max(info.Size(), info.Sys().(*syscall.Stat_t).Blocks*512))
	files, _ := os.ReadDir(c.dir)
	if len(files) != 7 || files[0].Name() != "3.jpg" {
		t.Fatal(files)
	}
}

func TestPreviewKillsGroup(t *testing.T) {
	// Put a slow decoder in the worker's path. The marker distinguishes a real
	// timeout from a failure to start the worker or a rejected image header.
	dir := t.TempDir()
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	t.Setenv("MARKER", filepath.Join(dir, "started"))
	if err := os.WriteFile(filepath.Join(dir, "heif-thumbnailer"), []byte("#!/bin/sh\necho ready > \"$MARKER\"\nexec sleep 20\n"), 0700); err != nil {
		t.Fatal(err)
	}
	header := atom("meta", number(0)+atom("iprp", atom("ipco", atom("ispe", number(0)+number(640)+number(480)))))
	src, err := os.CreateTemp(dir, "source")
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	if _, err := src.WriteAt([]byte(header), 0); err != nil {
		t.Fatal(err)
	}
	file, err := os.CreateTemp(dir, "output")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 750*time.Millisecond)
	defer cancel()
	start := time.Now()
	if testProcesses().preview(ctx, src, file, "/proc/self/exe", "drive", "thumbnail", ".heic", "s") != previewBusy || ctx.Err() == nil || time.Since(start) > 4*time.Second {
		t.Fatal("stuck worker did not stop at deadline")
	}
	if _, err := os.Stat(os.Getenv("MARKER")); err != nil {
		t.Fatal("did not start the thumbnailer", err)
	}
}

func TestPartialGIFPreview(t *testing.T) {
	frame := image.NewPaletted(image.Rect(40, 0, 80, 40), color.Palette{color.Black, color.White})
	var src, out bytes.Buffer
	if err := gif.EncodeAll(&src, &gif.GIF{Image: []*image.Paletted{frame}, Delay: []int{0}, Config: image.Config{Width: 80, Height: 40, ColorModel: frame.Palette}}); err != nil {
		t.Fatal(err)
	}
	if err := scalePreview(bytes.NewReader(src.Bytes()), &out, 256); err != nil {
		t.Fatal(err)
	}
	img, err := jpeg.Decode(&out)
	if err != nil {
		t.Fatal(err)
	}
	left, _, _, _ := img.At(10, 20).RGBA()
	right, _, _, _ := img.At(60, 20).RGBA()
	if left < 50000 || right > 5000 {
		t.Fatal("wrong frame position")
	}
}
