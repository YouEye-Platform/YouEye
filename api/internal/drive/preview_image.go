package drive

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"image"
	"image/color"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"syscall"
	"time"

	"github.com/dhowden/tag"
	_ "golang.org/x/image/bmp"
	"golang.org/x/image/draw"
	_ "golang.org/x/image/tiff"
	_ "golang.org/x/image/webp"
	"golang.org/x/sys/unix"
)

var noThumbnail = errors.New("no thumbnail")

func thumbKind(ext string) string {
	switch ext {
	case ".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".tif", ".tiff", ".heic", ".heif":
		return "image"
	case ".mp3", ".m4a", ".flac":
		return "audio"
	}
	return ""
}

func thumbEdge(size string) int {
	switch size {
	case "s":
		return 256
	case "m":
		return 1600
	}
	return 0
}

// The worker inherits an already opened file on stdin. Its entire process group, including
// the HEIC decoder, is stopped together on timeout or if the request goes away.
func renderPreview(input *os.File, output io.Writer, ext, size string) error {
	src := &previewSource{file: input}
	err := makeThumbnail(src, output, ext, size)
	if src.err != nil && errors.Is(err, noThumbnail) {
		return src.err // the disk failed, which says nothing of the picture
	}
	return err
}

// previewSource remembers that the disk failed: the decoders don't pass the reason on.
type previewSource struct {
	file *os.File
	err  error
}

func (s *previewSource) note(n int, err error) (int, error) {
	if err != nil && err != io.EOF {
		s.err = err
	}
	return n, err
}

func (s *previewSource) Read(p []byte) (int, error)               { return s.note(s.file.Read(p)) }
func (s *previewSource) ReadAt(p []byte, at int64) (int, error)   { return s.note(s.file.ReadAt(p, at)) }
func (s *previewSource) Seek(at int64, whence int) (int64, error) { return s.file.Seek(at, whence) }

func makeThumbnail(input *previewSource, output io.Writer, ext, size string) error {
	edge := thumbEdge(size)
	if edge == 0 || thumbKind(ext) == "" {
		return noThumbnail
	}
	var source io.ReadSeeker = input
	switch {
	case thumbKind(ext) == "audio":
		m, err := tag.ReadFrom(input)
		if err != nil {
			return noThumbnail
		}
		art := m.Picture()
		if art == nil {
			return noThumbnail
		}
		source = bytes.NewReader(art.Data)
	case ext == ".heic" || ext == ".heif":
		stat, err := input.file.Stat()
		if err != nil {
			return noThumbnail
		}
		// The decoder holds the picture's planes and its RGB copy.
		pixels := heifPixels(input, 0, stat.Size(), 0)
		if pixels == 0 || pixels*6 > decodeMax {
			return noThumbnail
		}
		defer takeTurn(pixels * 6)()
		args := []string{"-s", strconv.Itoa(edge)}
		if size == "m" {
			args = append(args, "-p")
		}
		// The thumbnailer writes PNG. Passing descriptors keeps the source private and avoids scratch files.
		cmd := exec.Command("heif-thumbnailer", append(args, "/proc/self/fd/3", "/proc/self/fd/1")...)
		cmd.ExtraFiles = []*os.File{input.file}
		// It ends with this worker, as the worker ends with Drive (Linux counts the thread that started it).
		cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
		runtime.LockOSThread()
		out, err := cmd.Output()
		runtime.UnlockOSThread()
		if err != nil {
			var ended *exec.ExitError
			if errors.As(err, &ended) && ended.Exited() {
				return noThumbnail
			}
			return err // stopped, not refused by the decoder
		}
		source = bytes.NewReader(out)
	}
	return scalePreview(source, output, edge)
}

func validPixels(w, h int) bool { return w > 0 && h > 0 && w <= 100_000_000/h }

// Two workers share the container's 512 MiB with Drive and its SMB server: a picture that needs more than decodeMax
// to open gets no preview, and those above decodeShared are opened one at a time.
const (
	decodeMax    = 320 << 20
	decodeShared = 96 << 20
)

// workLimit stops this worker when its time is up; nil outside a worker.
var workLimit *time.Timer

// takeTurn waits until no other worker opens a big picture; the worker's own time starts again after that. The lock is
// on the program itself, which every worker has.
func takeTurn(need int64) (done func()) {
	if need <= decodeShared {
		return func() {}
	}
	f, err := os.Open("/proc/self/exe")
	if err != nil {
		return func() {}
	}
	if workLimit != nil {
		workLimit.Stop()
	}
	_ = unix.Flock(int(f.Fd()), unix.LOCK_EX)
	if workLimit != nil {
		workLimit.Reset(previewLimit)
	}
	return func() { _ = f.Close() }
}

// decodeBytes is what opening the picture takes in memory.
func decodeBytes(cfg image.Config, format string, src io.Reader) int64 {
	pixels := int64(cfg.Width) * int64(cfg.Height)
	if format == "jpeg" {
		return int64(float64(pixels) * jpegPixelBytes(src))
	}
	if _, ok := cfg.ColorModel.(color.Palette); ok {
		return pixels
	}
	switch cfg.ColorModel {
	case color.GrayModel:
		return pixels
	case color.Gray16Model:
		return pixels * 2
	case color.YCbCrModel:
		return pixels * 3
	case color.RGBA64Model, color.NRGBA64Model:
		return pixels * 8
	}
	return pixels * 4
}

// jpegPixelBytes reads the frame header: a byte for each sample, and four more in a progressive picture, whose
// coefficients are all kept until its last scan.
func jpegPixelBytes(src io.Reader) float64 {
	const most = 15
	r := bufio.NewReader(src)
	if _, err := r.Discard(2); err != nil {
		return most
	}
	for {
		var hdr [4]byte
		if _, err := io.ReadFull(r, hdr[:]); err != nil || hdr[0] != 0xff {
			return most
		}
		n := int(binary.BigEndian.Uint16(hdr[2:])) - 2
		if hdr[1] < 0xc0 || hdr[1] > 0xc2 {
			if _, err := r.Discard(max(n, 0)); err != nil {
				return most
			}
			continue
		}
		frame := make([]byte, max(n, 0))
		if _, err := io.ReadFull(r, frame); err != nil || n < 6 || n < 6+3*int(frame[5]) {
			return most
		}
		var samples, across, down int
		for i := range int(frame[5]) {
			h, v := int(frame[7+3*i]>>4), int(frame[7+3*i]&15)
			samples += h * v
			across, down = max(across, h), max(down, v)
		}
		if samples == 0 {
			return most
		}
		bytes := float64(samples) / float64(across*down)
		if hdr[1] == 0xc2 {
			bytes *= 5
		}
		if frame[5] == 4 {
			bytes += 4 // CMYK is put together in a copy
		}
		return bytes
	}
}

// HEIF stores the pixel dimensions in ispe properties inside meta/iprp/ipco.
// Check every image (including tiled images) before handing it to libheif: the largest one's pixels, 0 to refuse.
func heifPixels(r io.ReaderAt, start, end int64, depth int) int64 {
	var largest int64
	for start+8 <= end {
		var header [12]byte
		if _, err := r.ReadAt(header[:8], start); err != nil {
			return 0
		}
		kind := string(header[4:8])
		n := int64(binary.BigEndian.Uint32(header[:4]))
		body := start + 8
		if n == 1 {
			if _, err := r.ReadAt(header[:8], body); err != nil {
				return 0
			}
			n = int64(binary.BigEndian.Uint64(header[:8]))
			body += 8

		}
		if n == 0 {
			n = end - start
		}
		if n < body-start || n > end-start {
			return 0
		}
		if kind == []string{"meta", "iprp", "ipco", "ispe"}[depth] {
			if depth == 3 {
				if start+n-body < 12 {
					return 0
				}
				if _, err := r.ReadAt(header[:12], body); err != nil {
					return 0
				}
				w, h := int(binary.BigEndian.Uint32(header[4:8])), int(binary.BigEndian.Uint32(header[8:12]))
				if !validPixels(w, h) {
					return 0
				}
				largest = max(largest, int64(w)*int64(h))
			} else {
				if depth == 0 {
					body += 4
				}
				inner := heifPixels(r, body, start+n, depth+1)
				if inner == 0 {
					return 0
				}
				largest = max(largest, inner)
			}
		}
		start += n
	}
	return largest
}

func scalePreview(src io.ReadSeeker, output io.Writer, edge int) error {
	cfg, format, err := image.DecodeConfig(src)
	if err != nil || !validPixels(cfg.Width, cfg.Height) {
		return noThumbnail
	}
	if _, err := src.Seek(0, io.SeekStart); err != nil {
		return err
	}
	need := decodeBytes(cfg, format, src)
	if need > decodeMax {
		return noThumbnail
	}
	defer takeTurn(need)()
	orientation := 1
	if format == "jpeg" {
		if _, err := src.Seek(0, io.SeekStart); err != nil {
			return err
		}
		orientation = jpegOrientation(src)
	}
	if _, err := src.Seek(0, io.SeekStart); err != nil {
		return err
	}
	img, _, err := image.Decode(src)
	if err != nil {
		return fmt.Errorf("%w: %w", noThumbnail, err)
	}
	w, h := cfg.Width, cfg.Height
	bounds := image.Rect(0, 0, w, h)
	if img.Bounds() != bounds && (format != "gif" || !img.Bounds().In(bounds)) {
		return noThumbnail
	}
	if longest := max(w, h); longest > edge {
		w, h = max(1, w*edge/longest), max(1, h*edge/longest)
	}
	dst := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.Draw(dst, dst.Bounds(), image.White, image.Point{}, draw.Src)
	// The first GIF frame can occupy only part of its logical screen.
	rect := dst.Bounds()
	if frame := img.Bounds(); frame != bounds {
		rect = image.Rect(frame.Min.X*w/cfg.Width, frame.Min.Y*h/cfg.Height, (frame.Max.X*w+cfg.Width-1)/cfg.Width, (frame.Max.Y*h+cfg.Height-1)/cfg.Height)
	}
	draw.ApproxBiLinear.Scale(dst, rect, img, img.Bounds(), draw.Over, nil)
	return jpeg.Encode(output, orient(dst, orientation), &jpeg.Options{Quality: 80})
}

// Read just APP1's EXIF directory. Other metadata and absent or malformed orientation
// fields leave the picture as it was stored.
func jpegOrientation(src io.Reader) int {
	r := bufio.NewReader(src)
	if _, err := r.Discard(2); err != nil {
		return 1
	}
	for {
		var hdr [4]byte
		if _, err := io.ReadFull(r, hdr[:]); err != nil || hdr[0] != 0xff || hdr[1] == 0xda {
			return 1
		}
		n := int(binary.BigEndian.Uint16(hdr[2:])) - 2
		if n < 0 {
			return 1
		}
		if hdr[1] != 0xe1 || n < 14 {
			if _, err := r.Discard(n); err != nil {
				return 1
			}
			continue
		}
		data := make([]byte, n)
		if _, err := io.ReadFull(r, data); err != nil {
			return 1
		}
		if string(data[:6]) != "Exif\x00\x00" {
			continue
		}
		b := data[6:]
		var order binary.ByteOrder = binary.BigEndian
		if string(b[:2]) == "II" {
			order = binary.LittleEndian
		} else if string(b[:2]) != "MM" {
			return 1
		}
		offset := int(order.Uint32(b[4:]))
		if order.Uint16(b[2:]) != 42 || offset+2 > len(b) {
			return 1
		}
		count := int(order.Uint16(b[offset:]))
		for p := offset + 2; count > 0 && p+12 <= len(b); p += 12 {
			if order.Uint16(b[p:]) == 0x112 && order.Uint16(b[p+2:]) == 3 && order.Uint32(b[p+4:]) == 1 {
				return int(order.Uint16(b[p+8:]))
			}
			count--
		}
		return 1
	}
}

// Rotate after scaling so the second buffer is at most the size of the preview.
func orient(src *image.RGBA, o int) *image.RGBA {
	if o < 2 || o > 8 {
		return src
	}
	w, h := src.Rect.Dx(), src.Rect.Dy()
	bounds := src.Rect
	if o >= 5 {
		bounds = image.Rect(0, 0, h, w)
	}
	dst := image.NewRGBA(bounds)
	for y := range h {
		for x := range w {
			u, v := x, y
			if o == 2 || o == 3 || o == 7 || o == 8 {
				u = w - 1 - x
			}
			if o == 3 || o == 4 || o == 6 || o == 7 {
				v = h - 1 - y
			}
			if o >= 5 {
				u, v = v, u
			}
			dst.SetRGBA(u, v, src.RGBAAt(x, y))
		}
	}
	return dst
}
