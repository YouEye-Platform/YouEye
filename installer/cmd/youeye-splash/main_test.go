package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/image/bmp"

	"github.com/youeye-platform/YouEye/installer/internal/boxscreen/eye"
)

// The boot image's picture is the eye's first pose, pixel for pixel.
func TestBitmapIsTheStillEye(t *testing.T) {
	path := filepath.Join(t.TempDir(), "eye.bmp")
	if err := run([]string{"--bmp", path}); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := bmp.Decode(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	drawn := eye.New(240).Picture()
	if decoded.Bounds() != drawn.Rect {
		t.Fatalf("size %v", decoded.Bounds())
	}
	for y := 0; y < 240; y++ {
		for x := 0; x < 240; x++ {
			r, g, b, _ := decoded.At(x, y).RGBA()
			want := drawn.RGBAAt(x, y)
			if uint8(r>>8) != want.R || uint8(g>>8) != want.G || uint8(b>>8) != want.B {
				t.Fatalf("pixel %d,%d differs", x, y)
			}
		}
	}
}

// The screen's program begins with the same picture at the same place.
func TestStillFillsTheScreen(t *testing.T) {
	picture := still(1920, 1080)
	square := eye.Square(1920, 1080)
	if picture.Rect.Dx() != 1920 || picture.Rect.Dy() != 1080 || square.Dx() != 240 {
		t.Fatalf("screen %v, eye %v", picture.Rect, square)
	}
	middle, corner := picture.RGBAAt(960, 540), picture.RGBAAt(2, 2)
	if middle == corner || corner != eye.Black {
		t.Fatalf("middle %v, corner %v", middle, corner)
	}
}

func TestFailedTextSaysWhatToDo(t *testing.T) {
	for _, step := range []struct{ reason, want string }{
		{"YouEye State partition was not found\n", "  YouEye State partition was not found.\r\n"},
		{"", "  Its System could not be opened.\r\n"},
		{"bad\x1b[2Jreason", "  bad [2Jreason.\r\n"},
		{strings.Repeat("x", 500), "  " + strings.Repeat("x", 200) + ".\r\n"},
	} {
		text := failedText(step.reason)
		if !strings.Contains(text, step.want) || !strings.Contains(text, "hold Space") || !strings.Contains(text, "YouEye Recovery") || strings.Contains(text, "\x1b") {
			t.Fatalf("%q: %q", step.reason, text)
		}
	}
}

func TestUnknownArgument(t *testing.T) {
	if err := run([]string{"--help"}); err == nil {
		t.Fatal("accepted")
	}
}
