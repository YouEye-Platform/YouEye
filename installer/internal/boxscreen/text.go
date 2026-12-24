package boxscreen

import (
	_ "embed"
	"image"
	"image/color"
	"strings"
	"unicode"

	"golang.org/x/image/font"
	"golang.org/x/image/font/opentype"
	"golang.org/x/image/font/sfnt"
	"golang.org/x/image/math/fixed"
)

// IBM Plex as its makers ship it (fonts/provenance.json).
var (
	//go:embed fonts/IBMPlexSans-Regular.ttf
	sansRegular []byte
	//go:embed fonts/IBMPlexSans-SemiBold.ttf
	sansSemiBold []byte
	//go:embed fonts/IBMPlexMono-Regular.ttf
	monoRegular []byte
	//go:embed fonts/IBMPlexMono-SemiBold.ttf
	monoSemiBold []byte
)

type weight int

const (
	regular weight = iota
	semiBold
	mono
	monoBold
)

// fonts keeps the parsed fonts and the sizes in use; not for two goroutines.
type fonts struct {
	parsed map[weight]*sfnt.Font
	faces  map[faceKey]font.Face
}

type faceKey struct {
	weight weight
	size   float64
}

func newFonts() (*fonts, error) {
	set := &fonts{parsed: map[weight]*sfnt.Font{}, faces: map[faceKey]font.Face{}}
	for weight, raw := range map[weight][]byte{regular: sansRegular, semiBold: sansSemiBold, mono: monoRegular, monoBold: monoSemiBold} {
		parsed, err := opentype.Parse(raw)
		if err != nil {
			return nil, err
		}
		set.parsed[weight] = parsed
	}
	return set, nil
}

func (set *fonts) face(weight weight, size float64) font.Face {
	key := faceKey{weight, size}
	if face, ok := set.faces[key]; ok {
		return face
	}
	if len(set.faces) > 64 {
		// A screen that changed its size often.
		set.faces = map[faceKey]font.Face{}
	}
	face, err := opentype.NewFace(set.parsed[weight], &opentype.FaceOptions{Size: size, DPI: 72})
	if err != nil {
		// Only a size of 0 or less can fail, and no caller asks for one.
		face, _ = opentype.NewFace(set.parsed[weight], &opentype.FaceOptions{Size: 16, DPI: 72})
	}
	set.faces[key] = face
	return face
}

// shown is the part of a text the screen's font has letters for, on one line
// with single spaces; control characters go too.
func (set *fonts) shown(text string) string {
	var buffer sfnt.Buffer
	kept := strings.Map(func(character rune) rune {
		if unicode.IsSpace(character) {
			return ' '
		}
		if index, err := set.parsed[regular].GlyphIndex(&buffer, character); err != nil || index == 0 || unicode.IsControl(character) {
			return -1
		}
		return character
	}, text)
	return strings.Join(strings.Fields(kept), " ")
}

func (set *fonts) width(text string, weight weight, size float64) int {
	return font.MeasureString(set.face(weight, size), text).Ceil()
}

// wrap breaks text into lines of at most width pixels: between words, and
// inside a word that is wider than a line of its own (a long address).
func (set *fonts) wrap(text string, weight weight, size float64, width int) []string {
	var lines []string
	line := ""
	for _, word := range strings.Fields(text) {
		candidate := word
		if line != "" {
			candidate = line + " " + word
		}
		if set.width(candidate, weight, size) <= width {
			line = candidate
			continue
		}
		if line != "" {
			lines = append(lines, line)
		}
		line = ""
		for _, character := range word {
			if line != "" && set.width(line+string(character), weight, size) > width {
				lines = append(lines, line)
				line = ""
			}
			line += string(character)
		}
	}
	if line != "" {
		lines = append(lines, line)
	}
	return lines
}

// fit finds the largest size, from size down to least, at which text takes at
// most lines lines of that width; a text too long even then is cut with "…".
// One line at up to a quarter smaller goes before a second line.
func (set *fonts) fit(text string, weight weight, size, least float64, width, lines int) ([]string, float64) {
	try := func(from, to float64, lines int) ([]string, float64) {
		for try := from; try >= to; try *= 0.96 {
			if wrapped := set.wrap(text, weight, try, width); len(wrapped) <= lines {
				return wrapped, try
			}
		}
		return nil, 0
	}
	if wrapped, found := try(size, max(least, size*0.75), 1); found > 0 {
		return wrapped, found
	}
	if wrapped, found := try(size, least, lines); found > 0 {
		return wrapped, found
	}
	wrapped := set.wrap(text, weight, least, width)
	if len(wrapped) > lines {
		last := []rune(wrapped[lines-1])
		for len(last) > 0 && set.width(string(last)+"…", weight, least) > width {
			last = last[:len(last)-1]
		}
		wrapped = append(wrapped[:lines-1:lines-1], strings.TrimRight(string(last), " ")+"…")
	}
	return wrapped, least
}

// run is a piece of text in one weight and colour.
type run struct {
	text   string
	weight weight
	colour color.RGBA
}

// drawRuns writes runs after each other from x on the baseline y.
func (set *fonts) drawRuns(picture *image.RGBA, runs []run, size float64, x, y int) {
	dot := fixed.P(x, y)
	for _, run := range runs {
		drawer := font.Drawer{Dst: picture, Src: image.NewUniform(run.colour), Face: set.face(run.weight, size), Dot: dot}
		drawer.DrawString(run.text)
		dot = drawer.Dot
	}
}

func (set *fonts) runsWidth(runs []run, size float64) int {
	total := fixed.Int26_6(0)
	for _, run := range runs {
		total += font.MeasureString(set.face(run.weight, size), run.text)
	}
	return total.Ceil()
}
