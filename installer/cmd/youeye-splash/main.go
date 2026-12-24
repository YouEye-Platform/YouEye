// youeye-splash is the box's screen before the System is there. It runs in the
// initramfs, once, and is small: only the eye and the framebuffer.
//
//	youeye-splash            the still eye, in place of the picture the kernel's console cleared
//	youeye-splash --failed   what went wrong and how to reach Recovery, as text
//	youeye-splash --bmp FILE the same still eye as a BMP, for the boot image's splash
//
// youeye-installer screen takes over from it once the System runs.
package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"image"
	"image/draw"
	"os"
	"strings"

	"github.com/youeye-platform/YouEye/installer/internal/boxscreen/eye"
	"github.com/youeye-platform/YouEye/installer/internal/boxscreen/fb"
)

const (
	terminal = "/dev/tty1"
	// The initramfs script youeye-state leaves its reason here before it stops.
	reasonFile = "/run/youeye-boot-error"

	// The console stays in text mode, as fb says; only its cursor goes.
	hideText = "\x1b[?25l\x1b[2J\x1b[H"
	showText = "\x1b[0m\x1b[2J\x1b[H\x1b[?25h"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "youeye-splash:", err)
		os.Exit(1)
	}
}

func run(arguments []string) error {
	switch {
	case len(arguments) == 0:
		if err := write(terminal, hideText); err != nil {
			return err
		}
		frame, err := fb.Open(fb.Device)
		if err != nil {
			return err
		}
		defer frame.Close()
		if err := frame.Usable(); err != nil {
			return err
		}
		picture := still(frame.Width, frame.Height)
		return frame.Paint(picture, picture.Rect, image.Point{})
	case len(arguments) == 1 && arguments[0] == "--failed":
		reason, _ := os.ReadFile(reasonFile)
		return write(terminal, showText+failedText(string(reason)))
	case len(arguments) == 2 && arguments[0] == "--bmp":
		// The boot stub doesn't scale it. 240 pixels is the eye's size on every
		// screen up to 1080 rows.
		return os.WriteFile(arguments[1], bitmap(still(240, 240)), 0o644)
	}
	return fmt.Errorf("usage: youeye-splash [--failed | --bmp FILE]")
}

func write(path, text string) error {
	file, err := os.OpenFile(path, os.O_WRONLY, 0)
	if err != nil {
		return err
	}
	defer file.Close()
	_, err = file.WriteString(text)
	return err
}

// still is the eye's first picture, on black, in the middle of the screen.
func still(width, height int) *image.RGBA {
	picture := fb.Canvas(width, height, eye.Black)
	square := eye.Square(width, height)
	draw.Draw(picture, square, eye.New(square.Dx()).Picture(), image.Point{}, draw.Src)
	return picture
}

func failedText(reason string) string {
	reason = strings.TrimSpace(strings.Map(func(char rune) rune {
		if char < ' ' || char > '~' {
			return ' '
		}
		return char
	}, reason))
	if reason == "" {
		reason = "Its System could not be opened"
	}
	if len(reason) > 200 {
		reason = reason[:200]
	}
	return strings.Join([]string{"", "  This box could not start.", "", "  " + strings.TrimSuffix(reason, ".") + ".", "",
		"  Turn it off and on again. If it stops here again: hold Space while it", "  starts, then choose YouEye Recovery.", "", ""}, "\r\n")
}

// bitmap writes a 24-bit BMP: rows from the bottom up, blue first, each row
// filled up to four bytes.
func bitmap(picture *image.RGBA) []byte {
	width, height := picture.Rect.Dx(), picture.Rect.Dy()
	row := (width*3 + 3) &^ 3
	const header = 14 + 40
	var out bytes.Buffer
	out.WriteString("BM")
	for _, value := range []any{
		uint32(header + row*height), uint32(0), uint32(header),
		uint32(40), int32(width), int32(height), uint16(1), uint16(24), uint32(0), uint32(row * height),
		int32(2835), int32(2835), uint32(0), uint32(0),
	} {
		_ = binary.Write(&out, binary.LittleEndian, value)
	}
	line := make([]byte, row)
	for y := height - 1; y >= 0; y-- {
		for x := 0; x < width; x++ {
			pixel := picture.Pix[picture.PixOffset(x, y):]
			line[x*3], line[x*3+1], line[x*3+2] = pixel[2], pixel[1], pixel[0]
		}
		out.Write(line)
	}
	return out.Bytes()
}
