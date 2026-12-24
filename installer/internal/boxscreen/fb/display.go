package fb

import (
	"bytes"
	"image"
	"image/color"
	"image/draw"
)

// Surface is what a Display paints on: an open framebuffer.
type Surface interface {
	Describe() Info
	Usable() error
	Paint(picture *image.RGBA, area image.Rectangle, at image.Point) error
	// Row reads width pixels of one row of the screen as they lie in memory.
	Row(y, x, width int) ([]byte, error)
	Close() error
}

// Display keeps one full picture on the screen. The kernel or another program
// may paint over it (the text console after a switch, a GPU driver that takes
// the screen over): Check notices and repaints.
type Display struct {
	Open func() (Surface, error)

	info    Info
	picture *image.RGBA
}

// NewDisplay paints on the kernel's framebuffer.
func NewDisplay() *Display {
	return &Display{Open: func() (Surface, error) {
		frame, err := Open(Device)
		if err != nil {
			return nil, err
		}
		return frame, nil
	}}
}

// Size is the present screen's size.
func (display *Display) Size() (image.Point, error) {
	surface, err := display.Open()
	if err != nil {
		return image.Point{}, err
	}
	defer surface.Close()
	if err := surface.Usable(); err != nil {
		return image.Point{}, err
	}
	info := surface.Describe()
	return image.Pt(info.Width, info.Height), nil
}

// Show paints a full picture and keeps it as the one that belongs there. The
// caller may change it later and call Update.
func (display *Display) Show(picture *image.RGBA) error {
	display.picture = picture
	surface, err := display.Open()
	if err != nil {
		return err
	}
	defer surface.Close()
	return display.paint(surface)
}

func (display *Display) paint(surface Surface) error {
	display.info = Info{}
	if err := surface.Paint(display.picture, display.picture.Rect, image.Point{}); err != nil {
		return err
	}
	display.info = surface.Describe()
	return nil
}

// Update paints the changed part of the picture.
func (display *Display) Update(area image.Rectangle) error {
	if area.Empty() {
		return nil
	}
	surface, err := display.Open()
	if err != nil {
		return err
	}
	defer surface.Close()
	if surface.Describe() != display.info {
		// Another framebuffer: Check says so, and its size may differ.
		return nil
	}
	return surface.Paint(display.picture, area, image.Point{})
}

// probes is how many rows Check reads: enough to notice a cleared or a
// scrolled screen, few enough to cost nothing on the firmware's slow memory.
const probes = 9

// Check compares the screen with the picture. resized: the screen has another
// size, so a picture of that size is needed. repainted: something had painted
// over the picture and it is back.
func (display *Display) Check() (resized, repainted bool, err error) {
	surface, err := display.Open()
	if err != nil {
		return false, false, err
	}
	defer surface.Close()
	if err := surface.Usable(); err != nil {
		return false, false, err
	}
	info := surface.Describe()
	if display.picture == nil || display.picture.Rect.Size() != image.Pt(info.Width, info.Height) {
		return true, false, nil
	}
	if info == display.info && display.intact(surface) {
		return false, false, nil
	}
	return false, true, display.paint(surface)
}

func (display *Display) intact(surface Surface) bool {
	info := surface.Describe()
	want := make([]byte, info.Width*info.Bits/8)
	for index := 0; index < probes; index++ {
		// Through the middle first, then the top, where text begins.
		y := info.Height/2 + (index-probes/2)*info.Height/(2*probes)
		switch index {
		case 0:
			y = 4
		case probes - 1:
			y = info.Height - 5
		}
		if y < 0 || y >= info.Height {
			continue
		}
		have, err := surface.Row(y, 0, info.Width)
		if err != nil {
			return false
		}
		encode(info, want, display.picture.Pix[y*display.picture.Stride:])
		// Exactly the same nearly always; the slower look only when not.
		if !bytes.Equal(have, want) && !bytes.Equal(usedBits(info, have), want) {
			return false
		}
	}
	return true
}

// usedBits sets the unused bits of the pixels to 0: a driver may keep its own there.
func usedBits(info Info, row []byte) []byte {
	pixel := info.Bits / 8
	used := (uint32(1)<<info.Red.Length-1)<<info.Red.Offset | (uint32(1)<<info.Green.Length-1)<<info.Green.Offset | (uint32(1)<<info.Blue.Length-1)<<info.Blue.Offset
	for start := 0; start+pixel <= len(row); start += pixel {
		for index := 0; index < pixel; index++ {
			row[start+index] &= byte(used >> (8 * index))
		}
	}
	return row
}

// Canvas is a picture of one colour.
func Canvas(width, height int, background color.RGBA) *image.RGBA {
	picture := image.NewRGBA(image.Rect(0, 0, width, height))
	draw.Draw(picture, picture.Rect, image.NewUniform(background), image.Point{}, draw.Src)
	return picture
}
