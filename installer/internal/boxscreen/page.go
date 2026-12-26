// Package boxscreen draws the box's own screen: the picture on a monitor that
// is connected to the box. A Page says what stands there; a Painter lays it out
// for the screen's size and draws it. It reads nothing and decides nothing.
package boxscreen

import (
	"bytes"
	_ "embed"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"math"
	"strings"

	xdraw "golang.org/x/image/draw"
	"rsc.io/qr"
)

// Tone is the colour of the dot before a status.
type Tone int

const (
	ToneNone Tone = iota
	ToneWork
	ToneWarn
	ToneBad
)

// Key is one entry of the bottom line: "S" "screen off".
type Key struct{ Key, Does string }

// Page is what the screen shows once the eye is gone. With Heading empty it is
// the everyday page: the server's logo in the middle and its address.
type Page struct {
	// Logo is the server's own (transparent, see LogoWidth); without one its
	// Name stands there, or Address when the font has no letter of the name.
	Logo image.Image
	Name string
	// Address is under the logo on the everyday page, Note one line below it.
	Address, Note string
	// Plain: the note needs nobody's attention and stands without a mark.
	Plain bool

	// Title takes the logo's place at the top of a page with a Heading.
	Title string
	// Status with its Tone is above the heading, Body below it, one paragraph
	// each; Code sets the heading in the code font.
	Status      string
	Tone        Tone
	Heading     string
	Code        bool
	Body        []string
	Fingerprint []string
	// QR is what the code opens.
	QR string

	// A page a person works on. List goes with Title, Status and Body; Fields,
	// a Problem with what was typed, and Buttons (Marked is what Enter does)
	// stand under the words of a page with a Heading.
	List    *List
	Fields  []Field
	Problem string
	Buttons []string
	Marked  int
	// Working is such a page between two steps.
	Working bool

	Keys    []Key
	Version string
}

// form says whether the keyboard is at work on this page.
func (page Page) form() bool {
	return page.List != nil || len(page.Fields) > 0 || len(page.Buttons) > 0 || page.Working
}

// The dashboard draws the server's logo at most LogoWidth by LogoHeight pixels:
// the title alone at most TitleHeight high, the title with its sticker above
// it the full height. So one scale fits both.
const (
	LogoWidth   = 2400
	LogoHeight  = 1000
	TitleHeight = 755
)

var (
	background = color.RGBA{0x12, 0x13, 0x16, 0xFF}
	bright     = color.RGBA{0xEC, 0xEC, 0xF0, 0xFF}
	dim        = color.RGBA{0xA3, 0xA6, 0xB0, 0xFF}
	link       = color.RGBA{0xD6, 0xD8, 0xDF, 0xFF}
	tones      = map[Tone]color.RGBA{ToneWork: {0x7F, 0xB0, 0xFF, 0xFF}, ToneWarn: {0xF0, 0xB0, 0x4F, 0xFF}, ToneBad: {0xFF, 0x7B, 0x72, 0xFF}}
)

// The small YouEye wordmark, made from the YouEye logo kit's dark wordmark.
//
//go:embed youeye-wordmark.png
var wordmarkPNG []byte

// Block is one thing on the page: where it is and, for text, what it says.
type Block struct {
	image.Rectangle
	Text  string
	paint func(*image.RGBA)
}

// Painter draws pages; it keeps what takes long (fonts, the scaled logo). Not
// for two goroutines at once.
type Painter struct {
	fonts    *fonts
	wordmark image.Image
	scaled   map[scaledKey]*image.RGBA
}

type scaledKey struct {
	source image.Image
	size   image.Point
}

func NewPainter() (*Painter, error) {
	fonts, err := newFonts()
	if err != nil {
		return nil, err
	}
	wordmark, err := png.Decode(bytes.NewReader(wordmarkPNG))
	if err != nil {
		return nil, err
	}
	return &Painter{fonts: fonts, wordmark: wordmark, scaled: map[scaledKey]*image.RGBA{}}, nil
}

// Draw is the page on a screen of that size.
func (painter *Painter) Draw(page Page, width, height int) *image.RGBA {
	picture := image.NewRGBA(image.Rect(0, 0, width, height))
	draw.Draw(picture, picture.Rect, image.NewUniform(background), image.Point{}, draw.Src)
	for _, block := range painter.Layout(page, width, height) {
		block.paint(picture)
	}
	return picture
}

// sheet is one page being laid out. A unit is a hundredth of the screen's
// height, less on an upright screen, so that lines keep their length.
type sheet struct {
	*Painter
	page          Page
	width, height int
	unit          float64
	area          image.Rectangle // inside the margins
	blocks        []Block
}

// Layout is where everything of the page stands on a screen of that size.
func (painter *Painter) Layout(page Page, width, height int) []Block {
	unit := math.Min(float64(height), float64(width)*0.8) / 100
	side := width * 62 / 1000
	sheet := &sheet{Painter: painter, page: page, width: width, height: height, unit: unit,
		area: image.Rect(side, int(8.5*unit), width-side, height-int(6*unit))}
	sheet.page.Body = nil
	for _, line := range page.Body {
		if line = painter.fonts.shown(line); line != "" {
			sheet.page.Body = append(sheet.page.Body, line)
		}
	}
	sheet.page.Heading = painter.fonts.shown(page.Heading)
	if page.form() {
		// It may name a network, which has to stay the one that was chosen.
		sheet.page.Heading = painter.fonts.legible(page.Heading)
	}
	sheet.page.Name = painter.fonts.shown(page.Name)
	if sheet.page.Name == "" {
		sheet.page.Name = strings.TrimPrefix(page.Address, "https://")
	}
	foot := sheet.foot()
	middle := image.Rect(sheet.area.Min.X, sheet.area.Min.Y, sheet.area.Max.X, foot-int(3*unit))
	switch {
	case page.List != nil:
		sheet.list(middle)
	case page.Heading == "":
		sheet.home(middle)
	default:
		sheet.message(middle)
	}
	return sheet.blocks
}

func (sheet *sheet) px(units float64) int { return int(math.Round(units * sheet.unit)) }

func (sheet *sheet) add(block Block) { sheet.blocks = append(sheet.blocks, block) }

// lineHeight and baseline place a line of text of that size in its box.
func lineHeight(size float64) int { return int(math.Ceil(size * 1.35)) }
func baseline(size float64) int   { return int(math.Round(size * 1.03)) }

// line adds one line of runs with its top left corner at x, y.
func (sheet *sheet) line(runs []run, size float64, x, y int) image.Rectangle {
	text := ""
	for _, run := range runs {
		text += run.text
	}
	where := image.Rect(x, y, x+sheet.fonts.runsWidth(runs, size), y+lineHeight(size))
	sheet.add(Block{Rectangle: where, Text: text, paint: func(picture *image.RGBA) {
		sheet.fonts.drawRuns(picture, runs, size, x, y+baseline(size))
	}})
	return where
}

// picture adds an image scaled to that size.
func (sheet *sheet) picture(source image.Image, where image.Rectangle) {
	painter := sheet.Painter
	sheet.add(Block{Rectangle: where, paint: func(target *image.RGBA) {
		draw.Draw(target, where, painter.scale(source, where.Size()), image.Point{}, draw.Over)
	}})
}

func (painter *Painter) scale(source image.Image, size image.Point) *image.RGBA {
	key := scaledKey{source, size}
	if scaled, ok := painter.scaled[key]; ok {
		return scaled
	}
	if len(painter.scaled) >= 8 {
		// Old logos and sizes: this one and the wordmark are drawn again soon.
		painter.scaled = map[scaledKey]*image.RGBA{}
	}
	scaled := image.NewRGBA(image.Rectangle{Max: size})
	xdraw.CatmullRom.Scale(scaled, scaled.Rect, source, source.Bounds(), xdraw.Src, nil)
	painter.scaled[key] = scaled
	return scaled
}

// logoSize scales the server's logo so that a title alone is title units high,
// and no wider than width.
func (sheet *sheet) logoSize(title float64, width int) image.Point {
	size := sheet.page.Logo.Bounds().Size()
	scale := math.Min(title*sheet.unit/TitleHeight, float64(width)/float64(size.X))
	return image.Pt(max(1, int(float64(size.X)*scale)), max(1, int(float64(size.Y)*scale)))
}

// column is what stands under each other in the middle of the page: a height
// and what to add there (nil: a gap).
type column []row

type row struct {
	height int
	add    func(y int)
}

func (rows column) height() int {
	height := 0
	for _, row := range rows {
		height += row.height
	}
	return height
}

func (rows column) place(middle image.Rectangle) {
	rows.from(middle.Min.Y + max(0, (middle.Dy()-rows.height())/2))
}

func (rows column) from(y int) {
	for _, row := range rows {
		if row.add != nil {
			row.add(y)
		}
		y += row.height
	}
}

// home is the everyday page: everything in the middle, under each other.
func (sheet *sheet) home(middle image.Rectangle) {
	var rows column
	centre := (middle.Min.X + middle.Max.X) / 2
	text := func(lines []string, weight weight, size float64, colour color.RGBA) {
		for _, line := range lines {
			runs := []run{{line, weight, colour}}
			left := centre - sheet.fonts.runsWidth(runs, size)/2
			rows = append(rows, row{lineHeight(size), func(y int) { sheet.line(runs, size, left, y) }})
		}
	}
	gap := func(units float64) { rows = append(rows, row{sheet.px(units), nil}) }
	if sheet.page.Logo != nil {
		size := sheet.logoSize(34, sheet.width*66/100)
		rows = append(rows, row{size.Y, func(y int) {
			left := centre - size.X/2
			sheet.picture(sheet.page.Logo, image.Rect(left, y, left+size.X, y+size.Y))
		}})
	} else {
		lines, size := sheet.fonts.fit(sheet.page.Name, semiBold, 17*sheet.unit, 7*sheet.unit, sheet.width*80/100, 2)
		text(lines, semiBold, size, bright)
	}
	if sheet.page.Address != "" {
		gap(3.5)
		lines, size := sheet.fonts.fit(sheet.page.Address, regular, 5.6*sheet.unit, 3*sheet.unit, middle.Dx(), 3)
		text(lines, regular, size, link)
	}
	if sheet.page.Note != "" {
		gap(4)
		size := 3.2 * sheet.unit
		dot := sheet.px(3.3)
		if sheet.page.Plain {
			dot = 0
		}
		lines := sheet.fonts.wrap(sheet.page.Note, regular, size, middle.Dx()-2*dot)
		for index, line := range lines {
			runs := []run{{line, regular, bright}}
			left := centre - (sheet.fonts.runsWidth(runs, size)+dot)/2
			rows = append(rows, row{lineHeight(size), func(y int) {
				if index == 0 && !sheet.page.Plain {
					sheet.dot(ToneWarn, left, y, size)
				}
				sheet.line(runs, size, left+dot, y)
			}})
		}
	}
	rows.place(middle)
}

// dot is the round mark before a line of that size.
func (sheet *sheet) dot(tone Tone, x, y int, size float64) {
	side := max(4, sheet.px(1.9))
	top := y + (lineHeight(size)-side)/2
	where := image.Rect(x, top, x+side, top+side)
	sheet.add(Block{Rectangle: where, paint: func(picture *image.RGBA) { disc(picture, where, tones[tone]) }})
}

func disc(picture *image.RGBA, where image.Rectangle, colour color.RGBA) {
	radius := float64(where.Dx()) / 2
	mask := image.NewAlpha(image.Rectangle{Max: where.Size()})
	for y := 0; y < where.Dy(); y++ {
		for x := 0; x < where.Dx(); x++ {
			covered := radius - math.Hypot(float64(x)+0.5-radius, float64(y)+0.5-radius) + 0.5
			mask.SetAlpha(x, y, color.Alpha{uint8(255 * math.Max(0, math.Min(1, covered)))})
		}
	}
	draw.DrawMask(picture, where, image.NewUniform(colour), image.Point{}, mask, image.Point{}, draw.Over)
}

// message is every other page: from one left edge, the logo or a title at the
// top, the words in the middle, the code to open beside them (below them on an
// upright screen).
func (sheet *sheet) message(middle image.Rectangle) {
	left := middle.Min.X
	middle.Min.Y = sheet.title(middle) + sheet.px(2)

	columns := middle
	upright := sheet.height > sheet.width
	code := qrCode{}
	if sheet.page.QR != "" {
		code = newQRCode(sheet.page.QR, sheet.px(38))
		if code.side > 0 && !upright {
			columns.Max.X -= code.side + sheet.width*4/100
		}
	}
	var rows column
	add := func(line string, weight weight, size float64, colour color.RGBA) {
		rows = append(rows, row{lineHeight(size), func(y int) { sheet.line([]run{{line, weight, colour}}, size, left, y) }})
	}
	gap := func(units float64) { rows = append(rows, row{sheet.px(units), nil}) }
	if sheet.page.Status != "" {
		dot := sheet.px(3.3)
		lines, size := sheet.fonts.fit(sheet.page.Status, regular, 3.8*sheet.unit, 2.8*sheet.unit, columns.Dx()-dot, 2)
		for index, line := range lines {
			rows = append(rows, row{lineHeight(size), func(y int) {
				if index == 0 {
					sheet.dot(sheet.page.Tone, left, y, size)
				}
				sheet.line([]run{{line, regular, bright}}, size, left+dot, y)
			}})
		}
		gap(3.5)
	}
	headingWeight, headingSize := semiBold, 6.4
	if sheet.page.Code {
		headingWeight, headingSize = monoBold, 12
	}
	lines, size := sheet.fonts.fit(sheet.page.Heading, headingWeight, headingSize*sheet.unit, 4*sheet.unit, columns.Dx(), 3)
	for _, line := range lines {
		add(line, headingWeight, size, bright)
	}
	for _, paragraph := range sheet.page.Body {
		gap(1)
		lines, size := sheet.fonts.fit(paragraph, regular, 3.1*sheet.unit, 2.6*sheet.unit, columns.Dx(), 4)
		for _, line := range lines {
			add(line, regular, size, dim)
		}
	}
	if len(sheet.page.Fingerprint) > 0 {
		gap(2.6)
		for _, line := range sheet.fonts.wrap("Fingerprint (SHA-256), to compare with the setup page", regular, 2.6*sheet.unit, columns.Dx()) {
			add(line, regular, 2.6*sheet.unit, dim)
		}
		for _, part := range sheet.page.Fingerprint {
			lines, size := sheet.fonts.fit(part, mono, 2.3*sheet.unit, 1.8*sheet.unit, columns.Dx(), 2)
			for _, line := range lines {
				add(line, mono, size, dim)
			}
		}
	}
	if len(sheet.page.Fields) > 0 {
		width := min(columns.Dx(), sheet.px(formWidth))
		for _, field := range sheet.page.Fields {
			gap(2.2)
			rows = append(rows, sheet.field(field, width)...)
		}
		if sheet.page.Problem != "" {
			gap(1.8)
			dot := sheet.px(3.3)
			lines, size := sheet.fonts.fit(sheet.page.Problem, regular, 3.1*sheet.unit, 2.6*sheet.unit, columns.Dx()-dot, 3)
			for index, line := range lines {
				rows = append(rows, row{lineHeight(size), func(y int) {
					if index == 0 {
						sheet.dot(ToneBad, left, y, size)
					}
					sheet.line([]run{{line, regular, bright}}, size, left+dot, y)
				}})
			}
		}
	}
	if len(sheet.page.Buttons) > 0 {
		gap(4)
		rows = append(rows, sheet.buttons(sheet.page.Buttons, sheet.page.Marked))
	}
	if code.side > 0 && upright {
		gap(5)
		rows = append(rows, row{code.side, func(y int) { sheet.add(code.block(image.Pt(left, y))) }})
	}
	if sheet.page.form() {
		// From one step to the next, and when a problem comes or goes, what
		// the person works on stays where it is.
		rows.from(middle.Min.Y + sheet.px(3))
		return
	}
	rows.place(middle)
	if code.side > 0 && !upright {
		sheet.add(code.block(image.Pt(middle.Max.X-code.side, middle.Min.Y+max(0, (middle.Dy()-code.side)/2))))
	}
}

// title puts the page's title, or the server's logo or name, at the top and
// returns where it ends.
func (sheet *sheet) title(middle image.Rectangle) int {
	left, top := middle.Min.X, middle.Min.Y
	switch {
	case sheet.page.Title != "":
		lines, size := sheet.fonts.fit(sheet.page.Title, semiBold, 8.4*sheet.unit, 5*sheet.unit, middle.Dx(), 2)
		for _, line := range lines {
			top = sheet.line([]run{{line, semiBold, bright}}, size, left, top).Max.Y
		}
	case sheet.page.Logo != nil:
		size := sheet.logoSize(13, sheet.width*46/100)
		sheet.picture(sheet.page.Logo, image.Rectangle{Min: image.Pt(left, top), Max: image.Pt(left, top).Add(size)})
		top += size.Y
	case sheet.page.Name != "":
		lines, size := sheet.fonts.fit(sheet.page.Name, semiBold, 8.4*sheet.unit, 5*sheet.unit, middle.Dx(), 2)
		for _, line := range lines {
			top = sheet.line([]run{{line, semiBold, bright}}, size, left, top).Max.Y
		}
	}
	return top
}

// qrQuiet is the light edge a scanner needs around the code, in modules.
const qrQuiet = 3

type qrCode struct {
	code         *qr.Code
	module, side int
	text         string
}

func newQRCode(text string, side int) qrCode {
	code, err := qr.Encode(text, qr.M)
	if err != nil {
		return qrCode{}
	}
	modules := code.Size + 2*qrQuiet
	module := max(2, side/modules)
	return qrCode{code: code, module: module, side: module * modules, text: text}
}

func (code qrCode) block(at image.Point) Block {
	return Block{Rectangle: image.Rectangle{Min: at, Max: at.Add(image.Pt(code.side, code.side))}, paint: func(picture *image.RGBA) {
		draw.Draw(picture, image.Rectangle{Min: at, Max: at.Add(image.Pt(code.side, code.side))}, image.White, image.Point{}, draw.Src)
		for y := 0; y < code.code.Size; y++ {
			for x := 0; x < code.code.Size; x++ {
				if code.code.Black(x, y) {
					corner := at.Add(image.Pt((x+qrQuiet)*code.module, (y+qrQuiet)*code.module))
					draw.Draw(picture, image.Rectangle{Min: corner, Max: corner.Add(image.Pt(code.module, code.module))}, image.Black, image.Point{}, draw.Src)
				}
			}
		}
	}}
}

// foot is the bottom line: the keys, how to reach Recovery, the YouEye wordmark
// and the version, spread over the width; two lines where one is too narrow.
// It returns where the line begins.
func (sheet *sheet) foot() int {
	var items [][]run
	for _, key := range sheet.page.Keys {
		items = append(items, []run{{key.Key, semiBold, bright}, {" " + key.Does, regular, dim}})
	}
	if !sheet.page.form() {
		items = append(items, []run{{"Recovery: hold ", regular, dim}, {"Space", semiBold, bright}, {" while it starts", regular, dim}})
	}
	logo := sheet.wordmark.Bounds().Size()

	size := 2.6 * sheet.unit
	var widths []int
	var mark, markHeight, version, total int
	measure := func() {
		widths, total = widths[:0], 0
		for _, item := range items {
			width := sheet.fonts.runsWidth(item, size)
			widths, total = append(widths, width), total+width
		}
		markHeight = int(math.Round(size * 1.27))
		mark = logo.X * markHeight / logo.Y
		version = 0
		if sheet.page.Version != "" {
			version = int(size*0.45) + sheet.fonts.width(sheet.page.Version, regular, size)
		}
		total += mark + version
	}
	measure()
	least := sheet.px(3)
	for total+least*len(items) > sheet.area.Dx() && size > 2.15*sheet.unit {
		size *= 0.97
		measure()
	}
	rows := 1
	if total+least*len(items) > sheet.area.Dx() {
		rows = 2
		size = 2.6 * sheet.unit
		measure()
		for total-mark-version+least*(len(items)-1) > sheet.area.Dx() && size > 1.6*sheet.unit {
			size *= 0.97
			measure()
		}
	}
	height := lineHeight(size)
	y := sheet.area.Max.Y - height
	// The wordmark and the version at the right end.
	x := sheet.area.Max.X - mark - version
	markTop := y + (height-markHeight)/2
	sheet.picture(sheet.wordmark, image.Rect(x, markTop, x+mark, markTop+markHeight))
	if version > 0 {
		sheet.line([]run{{sheet.page.Version, regular, dim}}, size, x+mark+int(size*0.45), y)
	}
	room := sheet.area.Dx() - total
	gaps := len(items)
	if rows == 2 {
		y -= height + sheet.px(1)
		room, gaps = sheet.area.Dx()-(total-mark-version), len(items)-1
	}
	between := 0
	if gaps > 0 {
		between = room / gaps
	}
	if sheet.page.form() {
		// The keys of one page belong together.
		between = min(between, sheet.px(5))
	}
	x = sheet.area.Min.X
	for index, item := range items {
		sheet.line(item, size, x, y)
		x += widths[index] + between
	}
	return y
}
