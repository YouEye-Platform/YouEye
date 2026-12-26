// Package blank makes the empty files Drive starts a new document from: what an office or drawing app opens as a new
// one, in the person's language and on A4. The files are Drive's own, a few KB each, and the same bytes every time: the
// parts of the office types are stored uncompressed and without a date, so neither the day nor the Go version changes
// them. That is how Drive knows a blank again when it is saved over (Is).
package blank

import (
	"archive/zip"
	"bytes"
	"hash/crc32"
	"io"
	"strings"
	"sync"
)

// Types are the endings (without the dot) there is a new file for.
func Types() []string { return []string{"txt", "docx", "xlsx", "pptx", "svg", "drawio", "dxf"} }

// words are the few words of a new file that a person sees, in each language of the pages.
type words struct {
	locale string
	// sheet and page name the first sheet of a spreadsheet and the first page of a diagram.
	sheet, page string
	// The names of a presentation's layouts, and what its empty boxes say until something is written in them.
	titleSlide, titleContent, twoContents, titleOnly, blank string
	title, subtitle, text                                   string
}

var languages = map[string]words{
	"en": {locale: "en-US", sheet: "Sheet1", page: "Page 1",
		titleSlide: "Title slide", titleContent: "Title and content", twoContents: "Two columns", titleOnly: "Title only", blank: "Blank",
		title: "Title", subtitle: "Subtitle", text: "Text"},
	"ru": {locale: "ru-RU", sheet: "Лист1", page: "Страница 1",
		titleSlide: "Титульный слайд", titleContent: "Заголовок и текст", twoContents: "Два столбца", titleOnly: "Только заголовок", blank: "Пустой слайд",
		title: "Заголовок", subtitle: "Подзаголовок", text: "Текст"},
	"es": {locale: "es-ES", sheet: "Hoja1", page: "Página 1",
		titleSlide: "Portada", titleContent: "Título y contenido", twoContents: "Dos columnas", titleOnly: "Solo título", blank: "En blanco",
		title: "Título", subtitle: "Subtítulo", text: "Texto"},
	"de": {locale: "de-DE", sheet: "Tabelle1", page: "Seite 1",
		titleSlide: "Titelfolie", titleContent: "Titel und Inhalt", twoContents: "Zwei Spalten", titleOnly: "Nur Titel", blank: "Leer",
		title: "Titel", subtitle: "Untertitel", text: "Text"},
	"fr": {locale: "fr-FR", sheet: "Feuil1", page: "Page 1",
		titleSlide: "Diapositive de titre", titleContent: "Titre et contenu", twoContents: "Deux colonnes", titleOnly: "Titre seul", blank: "Vide",
		title: "Titre", subtitle: "Sous-titre", text: "Texte"},
}

// Make is a new, empty file of a type (its ending, without the dot) in a language of the pages; false for a type there
// is none for. A language Drive does not speak gets English.
func Make(ending, language string) ([]byte, bool) {
	w, ok := languages[language]
	if !ok {
		w = languages["en"]
	}
	switch ending {
	case "txt":
		return []byte{}, true
	case "docx":
		return pack(docx(w)), true
	case "xlsx":
		return pack(xlsx(w)), true
	case "pptx":
		return pack(pptx(w)), true
	case "svg":
		return []byte(svg), true
	case "drawio":
		return []byte(drawio(w)), true
	case "dxf":
		return []byte(dxf), true
	}
	return nil, false
}

// all are the blanks of every type and language, by type.
var all = sync.OnceValue(func() map[string][][]byte {
	made := map[string][][]byte{}
	for _, ending := range Types() {
		for language := range languages {
			raw, _ := Make(ending, language)
			made[ending] = append(made[ending], raw)
		}
	}
	return made
})

// Is is whether a file holds nothing of anyone's: it is empty, or byte for byte one of the blanks of its type, in any
// language. The file is read only when it has a blank's size.
func Is(ending string, size int64, open func() (io.ReadCloser, error)) bool {
	if size == 0 {
		return true
	}
	var same [][]byte
	for _, raw := range all()[strings.ToLower(ending)] {
		if int64(len(raw)) == size {
			same = append(same, raw)
		}
	}
	if len(same) == 0 {
		return false
	}
	f, err := open()
	if err != nil {
		return false
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, size+1))
	if err != nil {
		return false
	}
	for _, blank := range same {
		if bytes.Equal(blank, raw) {
			return true
		}
	}
	return false
}

// part is one file of an office document.
type part struct{ name, text string }

// pack puts the parts of an office document together: stored, in this order, without a date.
func pack(parts []part) []byte {
	var out bytes.Buffer
	z := zip.NewWriter(&out)
	for _, p := range parts {
		// The sizes stand before each part: LibreOffice calls a file broken whose uncompressed parts have them after.
		// (Writing to a buffer can't fail.)
		size := uint64(len(p.text))
		w, _ := z.CreateRaw(&zip.FileHeader{Name: p.name, Method: zip.Store, CRC32: crc32.ChecksumIEEE([]byte(p.text)),
			CompressedSize64: size, UncompressedSize64: size, ModifiedDate: 1<<5 | 1})
		_, _ = io.WriteString(w, p.text)
	}
	_ = z.Close()
	return out.Bytes()
}

const (
	xmlHead  = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` + "\n"
	officeNS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
	relsNS   = "http://schemas.openxmlformats.org/package/2006/relationships"
	typesNS  = "http://schemas.openxmlformats.org/package/2006/content-types"
)

// rel is a relationship: what kind of part, and where it is from the part it belongs to.
type rel struct{ id, kind, target string }

func rels(list ...rel) string {
	var b strings.Builder
	b.WriteString(xmlHead + `<Relationships xmlns="` + relsNS + `">`)
	for _, r := range list {
		b.WriteString(`<Relationship Id="` + r.id + `" Type="` + officeNS + "/" + r.kind + `" Target="` + r.target + `"/>`)
	}
	b.WriteString(`</Relationships>`)
	return b.String()
}

// contentTypes says what each part is: pairs of a part's name and its type (after the common beginning).
func contentTypes(pairs ...string) part {
	var b strings.Builder
	b.WriteString(xmlHead + `<Types xmlns="` + typesNS + `">` +
		`<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
		`<Default Extension="xml" ContentType="application/xml"/>`)
	for i := 0; i+1 < len(pairs); i += 2 {
		b.WriteString(`<Override PartName="/` + pairs[i] + `" ContentType="application/vnd.openxmlformats-officedocument.` + pairs[i+1] + `+xml"/>`)
	}
	b.WriteString(`</Types>`)
	return part{"[Content_Types].xml", b.String()}
}

// drawio is a diagram with one empty A4 page.
func drawio(w words) string {
	return `<mxfile>
  <diagram id="page-1" name="` + w.page + `">
    <mxGraphModel dx="800" dy="600" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="827" pageHeight="1169" math="0" shadow="0">
      <root>
        <mxCell id="0"/>
        <mxCell id="1" parent="0"/>
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>
`
}

// svg is an empty A4 page, a unit to a CSS pixel.
const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="210mm" height="297mm" viewBox="0 0 793.7 1122.52"></svg>
`

// dxf is an empty drawing in millimetres with one layer, in the oldest form every CAD program reads (R12, plain ASCII).
var dxf = strings.Join([]string{
	"0", "SECTION", "2", "HEADER",
	"9", "$ACADVER", "1", "AC1009",
	"9", "$INSUNITS", "70", "4",
	"9", "$MEASUREMENT", "70", "1",
	"9", "$EXTMIN", "10", "0.0", "20", "0.0", "30", "0.0",
	"9", "$EXTMAX", "10", "297.0", "20", "210.0", "30", "0.0",
	"0", "ENDSEC",
	"0", "SECTION", "2", "TABLES",
	"0", "TABLE", "2", "LTYPE", "70", "1",
	"0", "LTYPE", "2", "CONTINUOUS", "70", "0", "3", "Solid line", "72", "65", "73", "0", "40", "0.0",
	"0", "ENDTAB",
	"0", "TABLE", "2", "LAYER", "70", "1",
	"0", "LAYER", "2", "0", "70", "0", "62", "7", "6", "CONTINUOUS",
	"0", "ENDTAB",
	"0", "TABLE", "2", "STYLE", "70", "1",
	"0", "STYLE", "2", "STANDARD", "70", "0", "40", "0.0", "41", "1.0", "50", "0.0", "71", "0", "42", "2.5", "3", "txt", "4", "",
	"0", "ENDTAB",
	"0", "ENDSEC",
	"0", "SECTION", "2", "BLOCKS",
	"0", "ENDSEC",
	"0", "SECTION", "2", "ENTITIES",
	"0", "ENDSEC",
	"0", "EOF", "",
}, "\r\n")
