package blank

import (
	"strconv"
	"strings"
)

// The office types: the parts an office app needs to open the file as a new document, and no more. The font is one
// every system has or has a match for, with Cyrillic too.
const font = "Arial"

func docx(w words) []part {
	const ns = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"`
	heading := func(level int, before, size, color string) string {
		n := strconv.Itoa(level)
		return `<w:style w:type="paragraph" w:styleId="Heading` + n + `"><w:name w:val="heading ` + n + `"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/>` +
			`<w:uiPriority w:val="9"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="` + before + `" w:after="80"/><w:outlineLvl w:val="` + strconv.Itoa(level-1) + `"/></w:pPr>` +
			`<w:rPr><w:b/><w:color w:val="` + color + `"/><w:sz w:val="` + size + `"/><w:szCs w:val="` + size + `"/></w:rPr></w:style>`
	}
	return []part{
		contentTypes(
			"word/document.xml", "wordprocessingml.document.main",
			"word/styles.xml", "wordprocessingml.styles",
		),
		{"_rels/.rels", rels(rel{"rId1", "officeDocument", "word/document.xml"})},
		{"word/document.xml", xmlHead + `<w:document ` + ns + `><w:body><w:p/>` +
			`<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="709" w:footer="709" w:gutter="0"/></w:sectPr>` +
			`</w:body></w:document>`},
		{"word/_rels/document.xml.rels", rels(rel{"rId1", "styles", "styles.xml"})},
		{"word/styles.xml", xmlHead + `<w:styles ` + ns + `><w:docDefaults><w:rPrDefault><w:rPr>` +
			`<w:rFonts w:ascii="` + font + `" w:hAnsi="` + font + `" w:eastAsia="` + font + `" w:cs="` + font + `"/><w:sz w:val="22"/><w:szCs w:val="22"/>` +
			`<w:lang w:val="` + w.locale + `" w:eastAsia="` + w.locale + `" w:bidi="ar-SA"/></w:rPr></w:rPrDefault>` +
			`<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="264" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>` +
			`<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>` +
			`<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/></w:style>` +
			`<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:uiPriority w:val="99"/><w:semiHidden/>` +
			`<w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>` +
			heading(1, "360", "36", "1F3864") + heading(2, "280", "28", "1F3864") + heading(3, "240", "24", "2F5496") +
			`<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="10"/><w:qFormat/>` +
			`<w:pPr><w:spacing w:after="240"/></w:pPr><w:rPr><w:sz w:val="52"/><w:szCs w:val="52"/></w:rPr></w:style>` +
			`</w:styles>`},
	}
}

func xlsx(w words) []part {
	const ns = `xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"`
	return []part{
		contentTypes(
			"xl/workbook.xml", "spreadsheetml.sheet.main",
			"xl/worksheets/sheet1.xml", "spreadsheetml.worksheet",
			"xl/styles.xml", "spreadsheetml.styles",
		),
		{"_rels/.rels", rels(rel{"rId1", "officeDocument", "xl/workbook.xml"})},
		{"xl/workbook.xml", xmlHead + `<workbook ` + ns + ` xmlns:r="` + officeNS + `"><sheets><sheet name="` + w.sheet + `" sheetId="1" r:id="rId1"/></sheets></workbook>`},
		{"xl/_rels/workbook.xml.rels", rels(rel{"rId1", "worksheet", "worksheets/sheet1.xml"}, rel{"rId2", "styles", "styles.xml"})},
		{"xl/worksheets/sheet1.xml", xmlHead + `<worksheet ` + ns + `><sheetData/>` +
			`<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/><pageSetup paperSize="9"/></worksheet>`},
		{"xl/styles.xml", xmlHead + `<styleSheet ` + ns + `><fonts count="1"><font><sz val="11"/><name val="` + font + `"/><family val="2"/></font></fonts>` +
			`<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
			`<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
			`<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
			`<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>` +
			`<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`},
	}
}

// box is a place for something on a slide, in EMU (12192000 by 6858000 is the whole slide).
type box struct{ x, y, w, h int }

// holder is an empty box of a slide, a layout or the master: its kind and number, where it is (nil: as in the layout or
// master it comes from) and what it says while it is empty.
func holder(id int, kind string, idx int, at *box, style, prompt, locale string) string {
	n := strconv.Itoa(id)
	ph := `<p:ph type="` + kind + `"`
	if idx > 0 {
		ph += ` idx="` + strconv.Itoa(idx) + `"`
	}
	xfrm := ""
	if at != nil {
		xfrm = `<a:xfrm><a:off x="` + strconv.Itoa(at.x) + `" y="` + strconv.Itoa(at.y) + `"/><a:ext cx="` + strconv.Itoa(at.w) + `" cy="` + strconv.Itoa(at.h) + `"/></a:xfrm>`
	}
	if at != nil && style != "" {
		xfrm += `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`
	}
	text := `<a:p><a:endParaRPr lang="` + locale + `"/></a:p>`
	switch {
	case kind == "sldNum":
		text = `<a:p><a:fld id="{B6F15528-21DE-4FAA-801E-634DDDAF4B2B}" type="slidenum"><a:rPr lang="` + locale + `"/><a:t>‹#›</a:t></a:fld><a:endParaRPr lang="` + locale + `"/></a:p>`
	case prompt != "":
		text = `<a:p><a:r><a:rPr lang="` + locale + `"/><a:t>` + prompt + `</a:t></a:r><a:endParaRPr lang="` + locale + `"/></a:p>`
	}
	if style == "" {
		style = `<a:bodyPr/><a:lstStyle/>`
	}
	return `<p:sp><p:nvSpPr><p:cNvPr id="` + n + `" name="` + kind + " " + n + `"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr>` + ph + `/></p:nvPr></p:nvSpPr>` +
		`<p:spPr>` + xfrm + `</p:spPr><p:txBody>` + style + text + `</p:txBody></p:sp>`
}

func tree(shapes ...string) string {
	return `<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
		`<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
		strings.Join(shapes, "") + `</p:spTree>`
}

// pptx is a presentation with one title slide; its master has a layout each for a title, a title with content, two
// columns, a title alone and nothing.
func pptx(w words) []part {
	const ns = `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="` + officeNS + `" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"`
	const asMaster = `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>`
	const left, width = 838200, 10515600
	title := &box{left, 365125, width, 1325563}
	body := &box{left, 1825625, width, 4351338}
	small := func(align string) string {
		return `<a:bodyPr anchor="ctr"/><a:lstStyle><a:lvl1pPr algn="` + align + `"><a:defRPr sz="1200"><a:solidFill><a:srgbClr val="7F7F7F"/></a:solidFill></a:defRPr></a:lvl1pPr></a:lstStyle>`
	}
	foot := func(id int) string {
		return holder(id, "dt", 10, nil, "", "", w.locale) + holder(id+1, "ftr", 11, nil, "", "", w.locale) + holder(id+2, "sldNum", 12, nil, "", "", w.locale)
	}
	const centered = `<a:bodyPr anchor="b"/><a:lstStyle><a:lvl1pPr algn="ctr"><a:defRPr sz="6000"/></a:lvl1pPr></a:lstStyle>`
	const under = `<a:bodyPr/><a:lstStyle><a:lvl1pPr marL="0" indent="0" algn="ctr"><a:buNone/><a:defRPr sz="2400"/></a:lvl1pPr></a:lstStyle>`
	layouts := []struct{ kind, name, shapes string }{
		{"title", w.titleSlide, holder(2, "ctrTitle", 0, &box{1524000, 1122363, 9144000, 2387600}, centered, w.title, w.locale) +
			holder(3, "subTitle", 1, &box{1524000, 3602038, 9144000, 1655762}, under, w.subtitle, w.locale) + foot(4)},
		{"obj", w.titleContent, holder(2, "title", 0, nil, "", w.title, w.locale) + holder(3, "body", 1, nil, "", w.text, w.locale) + foot(4)},
		{"twoObj", w.twoContents, holder(2, "title", 0, nil, "", w.title, w.locale) +
			holder(3, "body", 1, &box{left, 1825625, 5181600, 4351338}, `<a:bodyPr/><a:lstStyle/>`, w.text, w.locale) +
			holder(4, "body", 2, &box{6172200, 1825625, 5181600, 4351338}, `<a:bodyPr/><a:lstStyle/>`, w.text, w.locale) + foot(5)},
		{"titleOnly", w.titleOnly, holder(2, "title", 0, nil, "", w.title, w.locale) + foot(3)},
		{"blank", w.blank, foot(2)},
	}

	types := []string{
		"ppt/presentation.xml", "presentationml.presentation.main",
		"ppt/slideMasters/slideMaster1.xml", "presentationml.slideMaster",
		"ppt/theme/theme1.xml", "theme",
		"ppt/slides/slide1.xml", "presentationml.slide",
	}
	ofMaster := []rel{}
	ids := ""
	made := []part{}
	for i, l := range layouts {
		n := strconv.Itoa(i + 1)
		name := "slideLayout" + n + ".xml"
		types = append(types, "ppt/slideLayouts/"+name, "presentationml.slideLayout")
		ofMaster = append(ofMaster, rel{"rId" + n, "slideLayout", "../slideLayouts/" + name})
		ids += `<p:sldLayoutId id="` + strconv.Itoa(2147483649+i) + `" r:id="rId` + n + `"/>`
		made = append(made,
			part{"ppt/slideLayouts/" + name, xmlHead + `<p:sldLayout ` + ns + ` type="` + l.kind + `" preserve="1"><p:cSld name="` + l.name + `">` + tree(l.shapes) + `</p:cSld>` + asMaster + `</p:sldLayout>`},
			part{"ppt/slideLayouts/_rels/" + name + ".rels", rels(rel{"rId1", "slideMaster", "../slideMasters/slideMaster1.xml"})})
	}
	ofMaster = append(ofMaster, rel{"rId" + strconv.Itoa(len(layouts)+1), "theme", "../theme/theme1.xml"})

	levels := ""
	for i, size := range []string{"2800", "2400", "2000", "1800", "1800"} {
		n := strconv.Itoa(i + 1)
		levels += `<a:lvl` + n + `pPr marL="` + strconv.Itoa(228600+457200*i) + `" indent="-228600" algn="l"><a:lnSpc><a:spcPct val="90000"/></a:lnSpc><a:spcBef><a:spcPts val="` + map[bool]string{true: "1000", false: "500"}[i == 0] + `"/></a:spcBef>` +
			`<a:buFont typeface="` + font + `"/><a:buChar char="•"/><a:defRPr sz="` + size + `">` + ink + `</a:defRPr></a:lvl` + n + `pPr>`
	}
	master := xmlHead + `<p:sldMaster ` + ns + `><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>` + tree(
		holder(2, "title", 0, title, `<a:bodyPr anchor="ctr"><a:normAutofit/></a:bodyPr><a:lstStyle/>`, w.title, w.locale),
		holder(3, "body", 1, body, `<a:bodyPr><a:normAutofit/></a:bodyPr><a:lstStyle/>`, w.text, w.locale),
		holder(4, "dt", 2, &box{left, 6356350, 2743200, 365125}, small("l"), "", w.locale),
		holder(5, "ftr", 3, &box{4038600, 6356350, 4114800, 365125}, small("ctr"), "", w.locale),
		holder(6, "sldNum", 4, &box{8610600, 6356350, 2743200, 365125}, small("r"), "", w.locale),
	) + `</p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>` +
		`<p:sldLayoutIdLst>` + ids + `</p:sldLayoutIdLst><p:txStyles>` +
		`<p:titleStyle><a:lvl1pPr algn="l"><a:lnSpc><a:spcPct val="90000"/></a:lnSpc><a:spcBef><a:spcPct val="0"/></a:spcBef><a:buNone/><a:defRPr sz="4400">` + ink + `</a:defRPr></a:lvl1pPr></p:titleStyle>` +
		`<p:bodyStyle>` + levels + `</p:bodyStyle><p:otherStyle><a:defPPr><a:defRPr lang="` + w.locale + `"/></a:defPPr></p:otherStyle></p:txStyles></p:sldMaster>`

	parts := []part{
		contentTypes(types...),
		{"_rels/.rels", rels(rel{"rId1", "officeDocument", "ppt/presentation.xml"})},
		{"ppt/presentation.xml", xmlHead + `<p:presentation ` + ns + `><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
			`<p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/>` +
			`<p:defaultTextStyle><a:defPPr><a:defRPr lang="` + w.locale + `"/></a:defPPr></p:defaultTextStyle></p:presentation>`},
		{"ppt/_rels/presentation.xml.rels", rels(rel{"rId1", "slideMaster", "slideMasters/slideMaster1.xml"},
			rel{"rId2", "slide", "slides/slide1.xml"}, rel{"rId3", "theme", "theme/theme1.xml"})},
		{"ppt/theme/theme1.xml", theme},
		{"ppt/slideMasters/slideMaster1.xml", master},
		{"ppt/slideMasters/_rels/slideMaster1.xml.rels", rels(ofMaster...)},
	}
	parts = append(parts, made...)
	return append(parts,
		part{"ppt/slides/slide1.xml", xmlHead + `<p:sld ` + ns + `><p:cSld>` +
			tree(holder(2, "ctrTitle", 0, nil, "", "", w.locale), holder(3, "subTitle", 1, nil, "", "", w.locale)) + `</p:cSld>` + asMaster + `</p:sld>`},
		part{"ppt/slides/_rels/slide1.xml.rels", rels(rel{"rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"})})
}

// ink is the text's color and font: the theme's.
const ink = `<a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/>`

var theme = func() string {
	colors := ""
	for _, c := range [][2]string{{"dk1", "000000"}, {"lt1", "FFFFFF"}, {"dk2", "1F2A44"}, {"lt2", "EEF1F6"}, {"accent1", "2F6FDE"}, {"accent2", "E07A2F"},
		{"accent3", "3C9D6B"}, {"accent4", "D9A514"}, {"accent5", "7A5CC8"}, {"accent6", "C8476A"}, {"hlink", "1D5FD0"}, {"folHlink", "6B4FA0"}} {
		colors += `<a:` + c[0] + `><a:srgbClr val="` + c[1] + `"/></a:` + c[0] + `>`
	}
	const typeface = `<a:latin typeface="` + font + `"/><a:ea typeface=""/><a:cs typeface=""/>`
	const fill = `<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>`
	const effect = `<a:effectStyle><a:effectLst/></a:effectStyle>`
	line := func(width string) string {
		return `<a:ln w="` + width + `">` + fill + `<a:prstDash val="solid"/></a:ln>`
	}
	return xmlHead + `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Drive"><a:themeElements>` +
		`<a:clrScheme name="Drive">` + colors + `</a:clrScheme>` +
		`<a:fontScheme name="Drive"><a:majorFont>` + typeface + `</a:majorFont><a:minorFont>` + typeface + `</a:minorFont></a:fontScheme>` +
		`<a:fmtScheme name="Drive"><a:fillStyleLst>` + fill + fill + fill + `</a:fillStyleLst><a:lnStyleLst>` + line("6350") + line("12700") + line("19050") + `</a:lnStyleLst>` +
		`<a:effectStyleLst>` + effect + effect + effect + `</a:effectStyleLst><a:bgFillStyleLst>` + fill + fill + fill + `</a:bgFillStyleLst></a:fmtScheme>` +
		`</a:themeElements></a:theme>`
}()
