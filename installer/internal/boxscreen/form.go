package boxscreen

import (
	"image"
	"image/color"
	"image/draw"
	"math"
	"strings"
	"unicode/utf8"
)

// The parts of a page a person works on with the keyboard: a list with one
// marked row, text fields and buttons. What Enter acts on is always the light
// one.

// List is a list of networks that scrolls, with fixed choices under it.
type List struct {
	Rows []Row
	// Empty stands there while there are no rows.
	Empty   string
	Choices []string
	// Marked counts the rows, then the choices. Near is the row that stays in
	// view while a choice is marked.
	Marked, Near int
}

// Row is one network.
type Row struct {
	Name string
	// Note tells two rows of one name apart.
	Note   string
	Locked bool
	// Signal is 1 (weak) to 3 (strong).
	Signal int
}

// Field is a line to type on.
type Field struct {
	Label, Text string
	// Hidden shows a dot for each letter; Text then holds anything as long.
	Hidden  bool
	Focused bool
}

var (
	surface   = color.RGBA{0x22, 0x24, 0x2A, 0xFF}
	edge      = color.RGBA{0x6B, 0x6F, 0x7B, 0xFF}
	unlit     = color.RGBA{0x4A, 0x4D, 0x57, 0xFF}
	onLight   = color.RGBA{0x17, 0x18, 0x1C, 0xFF}
	dimLight  = color.RGBA{0x50, 0x53, 0x5C, 0xFF}
	unlitMark = color.RGBA{0xB4, 0xB6, 0xBE, 0xFF}
)

const (
	rowHeight = 5.8
	rowText   = 3.3
	rowInset  = 1.8
	// formWidth keeps a name and its signal close together on a wide screen.
	formWidth = 112
)

// list is a page to choose from: the title at the top, what to do, the rows
// and the choices under them.
func (sheet *sheet) list(middle image.Rectangle) {
	list := sheet.page.List
	left, top := middle.Min.X, sheet.title(middle)
	width := min(middle.Dx(), sheet.px(formWidth))
	top += sheet.px(1)
	if sheet.page.Status != "" {
		dot := sheet.px(3.3)
		lines, size := sheet.fonts.fit(sheet.page.Status, regular, 3.3*sheet.unit, 2.6*sheet.unit, middle.Dx()-dot, 2)
		for index, line := range lines {
			if index == 0 {
				sheet.dot(sheet.page.Tone, left, top, size)
			}
			top = sheet.line([]run{{line, regular, bright}}, size, left+dot, top).Max.Y
		}
	}
	for _, paragraph := range sheet.page.Body {
		lines, size := sheet.fonts.fit(paragraph, regular, 3.1*sheet.unit, 2.6*sheet.unit, middle.Dx(), 2)
		for _, line := range lines {
			top = sheet.line([]run{{line, regular, dim}}, size, left, top).Max.Y
		}
	}
	top += sheet.px(2)

	height, gap := sheet.px(rowHeight), 0
	if len(list.Rows) > 0 || list.Empty != "" {
		gap = sheet.px(2)
	}
	room := middle.Max.Y - top - len(list.Choices)*height - gap
	fits := max(1, min(room/height, len(list.Rows)))
	marked := list.Marked
	if marked >= len(list.Rows) {
		marked = list.Near
	}
	first := max(0, min(marked-fits/2, len(list.Rows)-fits))
	at := func(y, right int) image.Rectangle { return image.Rect(left, y, right, y+height) }
	rows := top
	for index := first; index < min(first+fits, len(list.Rows)); index++ {
		right := left + width
		if fits < len(list.Rows) {
			right -= sheet.px(2)
		}
		sheet.row(list.Rows[index], at(top, right), index == list.Marked)
		top += height
	}
	switch {
	case len(list.Rows) == 0 && list.Empty != "":
		for _, line := range sheet.fonts.wrap(list.Empty, regular, rowText*sheet.unit, width) {
			top = sheet.line([]run{{line, regular, dim}}, rowText*sheet.unit, left, top).Max.Y
		}
	case fits < len(list.Rows):
		sheet.scrollbar(image.Rect(left+width-sheet.px(0.8), rows, left+width, top), first, fits, len(list.Rows))
	}
	top += gap
	for index, choice := range list.Choices {
		sheet.row(Row{Name: choice}, at(top, left+width), len(list.Rows)+index == list.Marked)
		top += height
	}
}

func (sheet *sheet) row(row Row, where image.Rectangle, marked bool) {
	size, inset := rowText*sheet.unit, sheet.px(rowInset)
	ink, note, off := bright, dim, unlit
	if marked {
		ink, note, off = onLight, dimLight, unlitMark
	}
	right := where.Max.X - inset
	side := sheet.px(3)
	var icons []func(*image.RGBA)
	icon := func(paint func(*image.RGBA, image.Rectangle)) {
		area := image.Rect(right-side, where.Min.Y+(where.Dy()-side)/2, right, where.Min.Y+(where.Dy()-side)/2+side)
		icons = append(icons, func(picture *image.RGBA) { paint(picture, area) })
		right -= side + sheet.px(1.4)
	}
	if row.Signal > 0 {
		icon(func(picture *image.RGBA, area image.Rectangle) { signal(picture, area, row.Signal, ink, off) })
	}
	if row.Locked {
		icon(func(picture *image.RGBA, area image.Rectangle) { lock(picture, area, note) })
	}
	noteLeft := right
	if row.Note != "" {
		noteLeft = right - sheet.fonts.width(row.Note, regular, 2.6*sheet.unit)
		right = noteLeft - sheet.px(1.4)
	}
	name := sheet.fonts.cut(sheet.fonts.legible(row.Name), regular, size, right-where.Min.X-inset)
	line := func(size float64) int { return where.Min.Y + (where.Dy()-lineHeight(size))/2 + baseline(size) }
	sheet.add(Block{Rectangle: where, Text: name, paint: func(picture *image.RGBA) {
		if marked {
			rounded(picture, where, sheet.unit, bright)
		}
		sheet.fonts.drawRuns(picture, []run{{name, regular, ink}}, size, where.Min.X+inset, line(size))
		if row.Note != "" {
			sheet.fonts.drawRuns(picture, []run{{row.Note, regular, note}}, 2.6*sheet.unit, noteLeft, line(size))
		}
		for _, paint := range icons {
			paint(picture)
		}
	}})
}

func (sheet *sheet) scrollbar(where image.Rectangle, first, shown, all int) {
	thumb := where
	thumb.Min.Y = where.Min.Y + where.Dy()*first/all
	thumb.Max.Y = where.Min.Y + where.Dy()*(first+shown)/all
	sheet.add(Block{Rectangle: where, paint: func(picture *image.RGBA) {
		radius := float64(where.Dx()) / 2
		rounded(picture, where, radius, surface)
		rounded(picture, thumb, radius, edge)
	}})
}

// field is a labelled line to type on. What is typed is in the code font,
// where l, 1, O and 0 differ, made smaller before its beginning is cut.
func (sheet *sheet) field(field Field, width int) column {
	left, height, inset := sheet.area.Min.X, sheet.px(7), sheet.px(rowInset)
	labelSize := 2.8 * sheet.unit
	text := sheet.fonts.legible(field.Text)
	if field.Hidden {
		text = strings.Repeat("•", utf8.RuneCountInString(field.Text))
	}
	caret := max(2, sheet.px(0.3))
	room := width - 2*inset - 2*caret
	size := 3.5 * sheet.unit
	for size > 2.1*sheet.unit && sheet.fonts.width(text, mono, size) > room {
		size *= 0.96
	}
	for letters := []rune(text); len(letters) > 1 && sheet.fonts.width(text, mono, size) > room; {
		letters = letters[1:]
		text = "…" + string(letters)
	}
	return column{
		{lineHeight(labelSize), func(y int) { sheet.line([]run{{field.Label, regular, dim}}, labelSize, left, y) }},
		{sheet.px(0.6), nil},
		{height, func(y int) {
			where := image.Rect(left, y, left+width, y+height)
			sheet.add(Block{Rectangle: where, Text: text, paint: func(picture *image.RGBA) {
				border, colour := max(1, sheet.px(0.2)), edge
				if field.Focused {
					border, colour = max(2, sheet.px(0.4)), bright
				}
				rounded(picture, where, sheet.unit, colour)
				rounded(picture, where.Inset(border), sheet.unit-float64(border), surface)
				middle := y + (height-lineHeight(size))/2
				sheet.fonts.drawRuns(picture, []run{{text, mono, bright}}, size, left+inset, middle+baseline(size))
				if field.Focused {
					x := left + inset + sheet.fonts.width(text, mono, size) + caret
					draw.Draw(picture, image.Rect(x, y+height/4, x+caret, y+height-height/4), image.NewUniform(bright), image.Point{}, draw.Src)
				}
			}})
		}},
	}
}

// buttons stand beside each other; the marked one is what Enter does.
func (sheet *sheet) buttons(names []string, marked int) row {
	height, size := sheet.px(7), 3.4*sheet.unit
	return row{height, func(y int) {
		x := sheet.area.Min.X
		for index, name := range names {
			text := sheet.fonts.width(name, semiBold, size)
			where := image.Rect(x, y, x+max(text+2*sheet.px(3), sheet.px(20)), y+height)
			sheet.add(Block{Rectangle: where, Text: name, paint: func(picture *image.RGBA) {
				ink := bright
				if index == marked {
					rounded(picture, where, sheet.unit, bright)
					ink = onLight
				} else {
					border := max(1, sheet.px(0.2))
					rounded(picture, where, sheet.unit, edge)
					rounded(picture, where.Inset(border), sheet.unit-float64(border), background)
				}
				sheet.fonts.drawRuns(picture, []run{{name, semiBold, ink}}, size, where.Min.X+(where.Dx()-text)/2, y+(height-lineHeight(size))/2+baseline(size))
			}})
			x = where.Max.X + sheet.px(2)
		}
	}}
}

// rounded fills a rectangle with round corners.
func rounded(picture *image.RGBA, where image.Rectangle, radius float64, colour color.RGBA) {
	radius = max(0, min(radius, float64(where.Dx())/2, float64(where.Dy())/2))
	corner := int(math.Ceil(radius))
	draw.Draw(picture, image.Rect(where.Min.X, where.Min.Y+corner, where.Max.X, where.Max.Y-corner), image.NewUniform(colour), image.Point{}, draw.Src)
	centre := func(at, size int) float64 {
		x := float64(at) + 0.5
		return max(radius-x, x-(float64(size)-radius), 0)
	}
	for _, band := range []image.Rectangle{
		image.Rect(0, 0, where.Dx(), corner), image.Rect(0, max(corner, where.Dy()-corner), where.Dx(), where.Dy()),
	} {
		cover(picture, band.Add(where.Min), colour, func(x, y int) float64 {
			return radius - math.Hypot(centre(x-where.Min.X, where.Dx()), centre(y-where.Min.Y, where.Dy())) + 0.5
		})
	}
}

// cover paints a part with a colour, as strongly as covered says for a pixel.
func cover(picture *image.RGBA, where image.Rectangle, colour color.RGBA, covered func(x, y int) float64) {
	for y := where.Min.Y; y < where.Max.Y; y++ {
		for x := where.Min.X; x < where.Max.X; x++ {
			part := max(0, min(1, covered(x, y)))
			if part == 0 {
				continue
			}
			under := picture.RGBAAt(x, y)
			mix := func(a, b uint8) uint8 { return uint8(math.Round(float64(a)*(1-part) + float64(b)*part)) }
			picture.SetRGBA(x, y, color.RGBA{mix(under.R, colour.R), mix(under.G, colour.G), mix(under.B, colour.B), 0xFF})
		}
	}
}

// signal is three bars, as many of them lit as the signal is strong.
func signal(picture *image.RGBA, where image.Rectangle, strength int, lit, off color.RGBA) {
	width := max(2, where.Dx()*24/100)
	for bar := range 3 {
		left := where.Min.X + (where.Dx()-width)*bar/2
		colour := off
		if bar < strength {
			colour = lit
		}
		rounded(picture, image.Rect(left, where.Max.Y-where.Dy()*(bar*30+38)/100, left+width, where.Max.Y), float64(width)/5, colour)
	}
}

// lock is a closed padlock.
func lock(picture *image.RGBA, where image.Rectangle, colour color.RGBA) {
	side := float64(where.Dx())
	line := max(1.2, side*0.1)
	middle, radius := float64(where.Min.X)+side/2, side*0.2
	top := float64(where.Min.Y) + side*0.32
	body := image.Rect(int(middle-side*0.32), where.Min.Y+int(side*0.46), int(math.Ceil(middle+side*0.32)), where.Max.Y-int(side*0.06))
	cover(picture, image.Rect(where.Min.X, where.Min.Y, where.Max.X, body.Min.Y), colour, func(x, y int) float64 {
		dx, dy := float64(x)+0.5-middle, min(0, float64(y)+0.5-top)
		return line/2 - math.Abs(math.Hypot(dx, dy)-radius) + 0.5
	})
	rounded(picture, body, side*0.08, colour)
}

// legible is a name as it can be drawn: a letter the font doesn't have is a
// question mark, so that a name never disappears or looks like another.
func (set *fonts) legible(text string) string {
	return strings.Map(func(character rune) rune {
		if character == ' ' || set.shown(string(character)) != "" {
			return character
		}
		return '?'
	}, text)
}

// cut is as much of a text as fits, with "…" for the rest.
func (set *fonts) cut(text string, weight weight, size float64, width int) string {
	if set.width(text, weight, size) <= width {
		return text
	}
	letters := []rune(text)
	for len(letters) > 0 && set.width(string(letters)+"…", weight, size) > width {
		letters = letters[:len(letters)-1]
	}
	return string(letters) + "…"
}
