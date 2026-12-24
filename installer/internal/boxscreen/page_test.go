package boxscreen

import (
	"fmt"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"rsc.io/qr"
)

var sizes = []image.Point{{800, 600}, {1024, 768}, {1920, 1080}, {3840, 2160}, {1080, 1920}, {1280, 1024}, {1366, 768}, {3440, 1440}}

func painterFor(t *testing.T) *Painter {
	t.Helper()
	painter, err := NewPainter()
	if err != nil {
		t.Fatal(err)
	}
	return painter
}

func logo(width, height int) image.Image {
	picture := image.NewNRGBA(image.Rect(0, 0, width, height))
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			picture.SetNRGBA(x, y, color.NRGBA{0xD9, 0xC6, 0xFF, 0xFF})
		}
	}
	return picture
}

const (
	longName    = "The Extraordinarily Long Name Of A Household By The Old Mill"
	cyrillic    = "Домашний сервер семьи Ивановых"
	longAddress = "https://a-rather-long-label-for-a-house.another-long-label-of-a-zone.example.org"
	keepNote    = "New network setting: press Keep in Settings within 4:12, or the old one comes back."
)

// pages is every state the screen has, with the texts that are hard to place.
func pages(t *testing.T) map[string]Page {
	keys := []Key{{"Ctrl+Alt+F2", "terminal"}, {"S", "screen off"}}
	network := append(keys[:2:2], Key{"N", "network"})
	print := strings.TrimSuffix(strings.Repeat("3A:", 32), ":")
	fingerprint := []string{print[:47], print[48:]}
	millers := logo(2400, 560)
	if file, err := os.Open(filepath.Join(os.Getenv("BOXSCREEN_LOGOS"), "millers.png")); err == nil {
		defer file.Close()
		if millers, err = png.Decode(file); err != nil {
			t.Fatal(err)
		}
	}
	home := Page{Logo: millers, Name: "The Millers", Address: "https://millers.example", Keys: keys, Version: "0.12"}
	with := func(page Page, change func(*Page)) Page { change(&page); return page }
	install := Page{Title: "Setting up your server", Status: "Installing the dashboard", Tone: ToneWork, Heading: "http://youeye.local",
		Body: []string{"or http://192.168.1.50", "Scan the code to follow along on your phone."}, QR: "http://192.168.1.50", Keys: network, Version: "0.12"}
	claim := Page{Title: "Ready to set up", Heading: "http://youeye.local", Body: []string{"or http://192.168.1.50", "Scan the code, or open the address on any device at home."},
		Fingerprint: fingerprint, QR: "http://192.168.1.50", Keys: network, Version: "0.12"}
	attention := Page{Logo: millers, Name: "The Millers", Status: "Needs attention", Tone: ToneBad, Heading: "The dashboard does not answer",
		Body: []string{"Restart the box. If it stays like this, open the terminal and run: sudo youeye status"}, Keys: keys, Version: "0.12"}
	reset := Page{Logo: millers, Name: "The Millers", Status: "Owner password reset", Tone: ToneWarn, Heading: "K7QF2-9XMPD", Code: true,
		Body: []string{"Open https://192.168.100.150/settings/reset-owner and enter this code.", "It works once, for 24 hours."}, Keys: keys, Version: "0.12"}
	return map[string]Page{
		"home":         home,
		"home-sticker": with(home, func(page *Page) { page.Logo = logo(1500, 1000) }),
		"home-tall":    with(home, func(page *Page) { page.Logo = logo(300, 1000) }),
		"home-wide":    with(home, func(page *Page) { page.Logo = logo(2400, 60) }),
		"home-plain":   with(home, func(page *Page) { page.Logo = nil }),
		"home-long": with(home, func(page *Page) {
			page.Logo, page.Name, page.Address = nil, longName, longAddress
			page.Note = keepNote
		}),
		"home-cyrillic":  with(home, func(page *Page) { page.Logo, page.Name = nil, cyrillic }),
		"home-nonetwork": with(home, func(page *Page) { page.Note = "No network. Check the cable or the Wi-Fi." }),
		"home-network":   with(home, func(page *Page) { page.Note, page.Keys = keepNote, network }),
		"install":        install,
		"install-waiting": with(install, func(page *Page) {
			page.Heading, page.QR = "Waiting for the network", ""
			page.Body = []string{"Check the cable, or press N to choose a Wi-Fi."}
		}),
		"claim": claim,
		"claim-second": with(claim, func(page *Page) {
			page.Heading, page.QR = "http://youeye-12.local", "http://192.168.100.150"
			page.Body = []string{"or http://192.168.100.150", page.Body[1]}
			page.Version = "0.12.3 Dev 14 (development)"
		}),
		"attention": attention,
		"attention-wifi": with(attention, func(page *Page) {
			page.Logo, page.Name = nil, longName
			page.Heading = "The network needs attention"
			page.Body = []string{"Wi-Fi (" + strings.Repeat("W", 32) + ") The password was refused by the access point, so the box is not connected.", "Press N to set the network up."}
		}),
		"reset":       reset,
		"reset-plain": with(reset, func(page *Page) { page.Logo, page.Name = nil, cyrillic }),
	}
}

func TestEveryPageFitsEveryScreen(t *testing.T) {
	painter := painterFor(t)
	for name, page := range pages(t) {
		for _, size := range sizes {
			blocks := painter.Layout(page, size.X, size.Y)
			screen := image.Rectangle{Max: size}
			for index, block := range blocks {
				if !block.In(screen) || block.Empty() {
					t.Errorf("%s at %v: %q leaves the screen: %v", name, size, block.Text, block.Rectangle)
				}
				for _, other := range blocks[:index] {
					if block.Overlaps(other.Rectangle) {
						t.Errorf("%s at %v: %q %v and %q %v overlap", name, size, block.Text, block.Rectangle, other.Text, other.Rectangle)
					}
				}
			}
			if t.Failed() {
				return
			}
		}
	}
}

// What a letter really covers stays in its line's box: no picture spills over
// what the layout says.
func TestPagesPaintOnlyInTheirBlocks(t *testing.T) {
	painter := painterFor(t)
	for name, page := range pages(t) {
		for _, size := range []image.Point{{800, 600}, {1080, 1920}} {
			picture := painter.Draw(page, size.X, size.Y)
			inside := image.NewAlpha(picture.Rect)
			for _, block := range painter.Layout(page, size.X, size.Y) {
				// Letters may lean over their advance by a pixel or two.
				area := block.Inset(-2).Intersect(picture.Rect)
				for y := area.Min.Y; y < area.Max.Y; y++ {
					for x := area.Min.X; x < area.Max.X; x++ {
						inside.Pix[inside.PixOffset(x, y)] = 1
					}
				}
			}
			for y := 0; y < size.Y; y++ {
				for x := 0; x < size.X; x++ {
					if inside.Pix[inside.PixOffset(x, y)] == 0 && picture.RGBAAt(x, y) != background {
						t.Fatalf("%s at %v: paint outside every block at %d,%d", name, size, x, y)
					}
				}
			}
		}
	}
}

func text(blocks []Block) string {
	lines := []string{}
	for _, block := range blocks {
		if block.Text != "" {
			lines = append(lines, block.Text)
		}
	}
	return strings.Join(lines, "\n")
}

func TestLongAndForeignNames(t *testing.T) {
	painter := painterFor(t)
	show := func(page Page) string { return text(painter.Layout(page, 800, 600)) }
	if got := show(Page{Name: longName, Address: "https://a.example"}); !strings.Contains(strings.ReplaceAll(got, "\n", " "), longName) {
		t.Errorf("a 60-character name should wrap, not lose words:\n%s", got)
	}
	if got := show(Page{Name: strings.Repeat("Ж", 200), Address: "https://a.example"}); !strings.Contains(got, "…") {
		t.Errorf("a name that can't fit should be cut:\n%s", got)
	}
	if got := show(Page{Name: cyrillic}); !strings.Contains(strings.ReplaceAll(got, "\n", " "), cyrillic) {
		t.Errorf("a Cyrillic name has all its letters:\n%s", got)
	}
	if got := show(Page{Name: "我的家", Address: "https://home.example"}); !strings.HasPrefix(got, "Recovery") || !strings.Contains(got, "\nhome.example\nhttps://home.example") {
		t.Errorf("a name the font can't write gives way to the address:\n%s", got)
	}
	if got := show(Page{Name: "Дом\u202e \x1b[31m\nдва"}); !strings.Contains(got, "Дом [31m два") {
		t.Errorf("control characters stay out:\n%q", got)
	}
}

func TestQRCodeReadsAsTheAddress(t *testing.T) {
	painter := painterFor(t)
	page := pages(t)["claim"]
	for _, size := range sizes {
		picture := painter.Draw(page, size.X, size.Y)
		var where image.Rectangle
		for _, block := range painter.Layout(page, size.X, size.Y) {
			if block.Text == "" && block.Dx() == block.Dy() && block.Dx() > where.Dx() {
				where = block.Rectangle
			}
		}
		want, err := qr.Encode(page.QR, qr.M)
		if err != nil {
			t.Fatal(err)
		}
		module := where.Dx() / (want.Size + 2*qrQuiet)
		if module < 3 || where.Dx() != module*(want.Size+2*qrQuiet) {
			t.Fatalf("%v: the code is %v with modules of %d", size, where, module)
		}
		for y := -qrQuiet; y < want.Size+qrQuiet; y++ {
			for x := -qrQuiet; x < want.Size+qrQuiet; x++ {
				at := where.Min.Add(image.Pt((x+qrQuiet)*module+module/2, (y+qrQuiet)*module+module/2))
				if dark := picture.RGBAAt(at.X, at.Y).R < 128; dark != want.Black(x, y) {
					t.Fatalf("%v: module %d,%d differs", size, x, y)
				}
			}
		}
	}
}

// TestWritePictures writes every page and pose as PNG for a look:
// BOXSCREEN_PICTURES=<folder> go test -run TestWritePictures ./internal/boxscreen
func TestWritePictures(t *testing.T) {
	folder := os.Getenv("BOXSCREEN_PICTURES")
	if folder == "" {
		t.Skip("BOXSCREEN_PICTURES is not set")
	}
	painter := painterFor(t)
	for name, page := range pages(t) {
		for _, size := range []image.Point{{1920, 1080}, {800, 600}, {1080, 1920}} {
			file, err := os.Create(filepath.Join(folder, fmt.Sprintf("%s-%dx%d.png", name, size.X, size.Y)))
			if err != nil {
				t.Fatal(err)
			}
			if err := png.Encode(file, painter.Draw(page, size.X, size.Y)); err != nil {
				t.Fatal(err)
			}
			file.Close()
		}
	}
}
