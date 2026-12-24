package fb

import (
	"image"
	"image/color"
	"os"
	"path/filepath"
	"testing"
)

// memory is a framebuffer in a test: bytes with the layout Info names.
type memory struct {
	info   Info
	pixels []byte
	paints int
}

func newMemory(info Info) *memory {
	return &memory{info: info, pixels: make([]byte, info.Stride*(info.Height+info.YOffset))}
}

func (screen *memory) Describe() Info { return screen.info }
func (screen *memory) Usable() error  { return screen.info.Usable() }
func (screen *memory) Close() error   { return nil }

func (screen *memory) Paint(picture *image.RGBA, area image.Rectangle, at image.Point) error {
	screen.paints++
	return paint(screen.info, picture, area, at, func(row []byte, offset int64) error {
		copy(screen.pixels[offset:], row)
		return nil
	})
}

func (screen *memory) Row(y, x, width int) ([]byte, error) {
	info, pixel := screen.info, screen.info.Bits/8
	start := (y+info.YOffset)*info.Stride + (x+info.XOffset)*pixel
	return append([]byte(nil), screen.pixels[start:start+width*pixel]...), nil
}

func (screen *memory) at(x, y int) color.RGBA {
	row, _ := screen.Row(y, x, 1)
	target := make([]byte, 4)
	decode(screen.info, target, row)
	return color.RGBA{target[0], target[1], target[2], target[3]}
}

var layouts = map[string]Info{
	"32 bits":             {Name: "a", Width: 40, Height: 30, Bits: 32, Stride: 160, Red: Channel{16, 8}, Green: Channel{8, 8}, Blue: Channel{0, 8}},
	"32 bits, long rows":  {Name: "a", Width: 40, Height: 30, Bits: 32, Stride: 256, Red: Channel{16, 8}, Green: Channel{8, 8}, Blue: Channel{0, 8}},
	"32 bits, blue first": {Name: "a", Width: 40, Height: 30, Bits: 32, Stride: 160, Red: Channel{0, 8}, Green: Channel{8, 8}, Blue: Channel{16, 8}},
	"24 bits":             {Name: "a", Width: 40, Height: 30, Bits: 24, Stride: 128, Red: Channel{16, 8}, Green: Channel{8, 8}, Blue: Channel{0, 8}},
	"16 bits":             {Name: "a", Width: 40, Height: 30, Bits: 16, Stride: 96, Red: Channel{11, 5}, Green: Channel{5, 6}, Blue: Channel{0, 5}},
	"an offset":           {Name: "a", Width: 40, Height: 30, XOffset: 4, YOffset: 7, Bits: 32, Stride: 192, Red: Channel{16, 8}, Green: Channel{8, 8}, Blue: Channel{0, 8}},
}

func picture(width, height int) *image.RGBA {
	picture := image.NewRGBA(image.Rect(0, 0, width, height))
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			picture.SetRGBA(x, y, color.RGBA{uint8(x * 255 / width), uint8(y * 255 / height), uint8((x + y) * 255 / (width + height)), 0xFF})
		}
	}
	return picture
}

func alike(a, b color.RGBA, by int) bool {
	apart := func(a, b uint8) bool { return int(a)-int(b) > by || int(b)-int(a) > by }
	return !apart(a.R, b.R) && !apart(a.G, b.G) && !apart(a.B, b.B)
}

func TestEveryPixelLayout(t *testing.T) {
	for name, info := range layouts {
		screen := newMemory(info)
		want := picture(info.Width, info.Height)
		display := &Display{Open: func() (Surface, error) { return screen, nil }}
		if err := display.Show(want); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		by := 0
		if info.Bits == 16 {
			by = 8
		}
		for y := 0; y < info.Height; y++ {
			for x := 0; x < info.Width; x++ {
				if have := screen.at(x, y); !alike(have, want.RGBAAt(x, y), by) {
					t.Fatalf("%s: pixel %d,%d is %v, want %v", name, x, y, have, want.RGBAAt(x, y))
				}
			}
		}
		// The bytes between two rows belong to nobody.
		for y := 0; y < info.Height; y++ {
			end := (y+info.YOffset)*info.Stride + (info.XOffset+info.Width)*info.Bits/8
			for _, value := range screen.pixels[end : (y+info.YOffset+1)*info.Stride] {
				if value != 0 {
					t.Fatalf("%s: row %d was written past its end", name, y)
				}
			}
		}
		if resized, repainted, err := display.Check(); resized || repainted || err != nil {
			t.Fatalf("%s: an untouched screen: %v %v %v", name, resized, repainted, err)
		}
	}
}

func TestUpdatePaintsOnlyThePartNamed(t *testing.T) {
	screen := newMemory(layouts["32 bits, long rows"])
	canvas := Canvas(40, 30, color.RGBA{1, 2, 3, 0xFF})
	display := &Display{Open: func() (Surface, error) { return screen, nil }}
	if err := display.Show(canvas); err != nil {
		t.Fatal(err)
	}
	for index := range canvas.Pix {
		canvas.Pix[index] = 0xF0
	}
	area := image.Rect(5, 6, 9, 11)
	if err := display.Update(area); err != nil {
		t.Fatal(err)
	}
	for y := 0; y < 30; y++ {
		for x := 0; x < 40; x++ {
			if painted := screen.at(x, y).R == 0xF0; painted != image.Pt(x, y).In(area) {
				t.Fatalf("pixel %d,%d painted: %v", x, y, painted)
			}
		}
	}
	paints := screen.paints
	if err := display.Update(image.Rectangle{}); err != nil || screen.paints != paints {
		t.Fatal("nothing changed, but it painted")
	}
}

func TestCheckRepaintsWhatIsGone(t *testing.T) {
	screen := newMemory(layouts["32 bits"])
	open := func() (Surface, error) { return screen, nil }
	display := &Display{Open: open}
	if resized, _, err := display.Check(); !resized || err != nil {
		t.Fatal("a display without a picture needs one")
	}
	want := picture(40, 30)
	if err := display.Show(want); err != nil {
		t.Fatal(err)
	}
	intact := func(when string) {
		t.Helper()
		if have := screen.at(39, 29); !alike(have, want.RGBAAt(39, 29), 0) {
			t.Fatalf("%s: the picture is not back: %v", when, have)
		}
	}

	// The text console painted a line at the top.
	for index := 0; index < 8*160; index++ {
		screen.pixels[index] = 0
	}
	if resized, repainted, err := display.Check(); resized || !repainted || err != nil {
		t.Fatalf("painted over: %v %v %v", resized, repainted, err)
	}
	intact("painted over")

	// A GPU driver took over with a framebuffer of the same size.
	screen = newMemory(screen.info)
	screen.info.Name = "b"
	if resized, repainted, err := display.Check(); resized || !repainted || err != nil {
		t.Fatalf("another driver: %v %v %v", resized, repainted, err)
	}
	intact("another driver")

	// And with another size: the picture has to be made anew; until then an
	// update of the old one paints nothing.
	screen = newMemory(Info{Name: "b", Width: 80, Height: 60, Bits: 32, Stride: 320, Red: Channel{16, 8}, Green: Channel{8, 8}, Blue: Channel{0, 8}})
	if err := display.Update(image.Rect(0, 0, 40, 30)); err != nil || screen.paints != 0 {
		t.Fatal("an old picture was painted on a new screen")
	}
	if resized, _, err := display.Check(); !resized || err != nil {
		t.Fatal("another size wasn't noticed")
	}

	// The byte the driver keeps for itself is no difference.
	screen = newMemory(layouts["32 bits"])
	if err := display.Show(want); err != nil {
		t.Fatal(err)
	}
	for index := 3; index < len(screen.pixels); index += 4 {
		screen.pixels[index] = 0xFF
	}
	if _, repainted, _ := display.Check(); repainted {
		t.Fatal("the unused byte counts as a change")
	}

	screen.info.Bits = 8
	if _, _, err := display.Check(); err == nil {
		t.Fatal("a layout it doesn't know was accepted")
	}
}

func TestLayoutsItRefuses(t *testing.T) {
	good := layouts["32 bits"]
	good.Size = good.Stride * good.Height
	if err := good.Usable(); err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(*Info){
		"8 bits":            func(info *Info) { info.Bits = 8 },
		"no colours":        func(info *Info) { info.Red = Channel{} },
		"a colour outside":  func(info *Info) { info.Red = Channel{28, 8} },
		"no width":          func(info *Info) { info.Width = 0 },
		"a huge size":       func(info *Info) { info.Width = 1 << 20 },
		"rows too short":    func(info *Info) { info.Stride = 150 },
		"too little memory": func(info *Info) { info.Size-- },
	} {
		info := good
		change(&info)
		if info.Usable() == nil {
			t.Errorf("%s was accepted", name)
		}
	}
}

func TestABoxWithoutAFramebuffer(t *testing.T) {
	_, err := Open(filepath.Join(t.TempDir(), "fb0"))
	if err == nil || !Missing(err) {
		t.Fatalf("no device: %v", err)
	}
	plain := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(plain, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(plain); err == nil || Missing(err) {
		t.Fatalf("a file is no framebuffer, nor a missing one: %v", err)
	}
}
