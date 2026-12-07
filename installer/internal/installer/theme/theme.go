// Package theme is the terminal look of YouEye's machine screens: the text
// installer, the box console and the Proxmox installer.
//
// Calm by design: text is the terminal's own foreground, headings are bold,
// ink-blue/cyan marks focus and selection, and green, amber and red mean state
// only (done, needs a look, failed or destructive). Every colour names its
// truecolor, 256-colour and 16-colour value, so a Linux console (TERM=linux,
// 16 colours) gets a chosen colour instead of the nearest guess. With NO_COLOR
// or a terminal without colour, lipgloss drops colour and attributes alike:
// selection then still shows by its "›" marker, and state by its words.
package theme

import (
	"github.com/charmbracelet/lipgloss"
	"github.com/muesli/termenv"
)

// Marker is the cursor in front of the focused row. It is the only sign of
// selection that survives NO_COLOR, so every selectable row uses it.
const Marker = "›"

// Palette. The 16-colour values are the Linux console's: bold turns 2, 3, 6
// into their bright forms there. An empty value keeps the terminal default.
var (
	// Accent: focus, selection, keys and the YouEye mark. YouEye's ink blue,
	// lightened to read on the dark consoles these screens run on.
	Accent = lipgloss.CompleteColor{TrueColor: "#4a9cc9", ANSI256: "74", ANSI: "6"}
	// Muted: supporting text. On 16 colours it stays the default foreground,
	// because the console's dark grey is too faint to read.
	Muted = lipgloss.CompleteColor{TrueColor: "#8d9aa4", ANSI256: "246", ANSI: ""}
	// Line: borders and the empty part of a progress bar.
	Line    = lipgloss.CompleteColor{TrueColor: "#5e6b75", ANSI256: "242", ANSI: "8"}
	Success = lipgloss.CompleteColor{TrueColor: "#4cb782", ANSI256: "72", ANSI: "2"}
	Warning = lipgloss.CompleteColor{TrueColor: "#d29a2e", ANSI256: "178", ANSI: "3"}
	Red     = lipgloss.CompleteColor{TrueColor: "#ef6b63", ANSI256: "203", ANSI: "9"}
)

// Reusable styles. The names are the roles the screens use.
var (
	// Title is a screen's heading: bold, in the terminal's own colour.
	Title = lipgloss.NewStyle().Bold(true)

	// Subtitle and Dim are supporting text; Hint is the key line at the bottom.
	Subtitle = lipgloss.NewStyle().Foreground(Muted)
	Dim      = lipgloss.NewStyle().Foreground(Muted)
	Hint     = lipgloss.NewStyle().Foreground(Muted)

	// Body is ordinary text: no colour of its own.
	Body = lipgloss.NewStyle()

	// Selected is the focused row's label (after the Marker); Key is a key to
	// press or a short emphasis that is not a state.
	Selected = lipgloss.NewStyle().Foreground(Accent).Bold(true)
	Key      = lipgloss.NewStyle().Foreground(Accent).Bold(true)

	// Box frames a screen with a thin neutral line. BoxAccent is the same frame:
	// the name stays for the screens that used a louder one.
	Box = lipgloss.NewStyle().
		Border(lipgloss.NormalBorder()).
		BorderForeground(Line).
		Padding(0, 1)
	BoxAccent = Box

	// StatusBar is a percentage or a short status next to a bar.
	StatusBar = lipgloss.NewStyle().Bold(true)

	// State colours: only for state.
	Done    = lipgloss.NewStyle().Foreground(Success).Bold(true)
	Caution = lipgloss.NewStyle().Foreground(Warning).Bold(true)
	Danger  = lipgloss.NewStyle().Foreground(Red).Bold(true)
)

// Cursor is the two-column start of a selectable row: the marker when the row
// is focused, spaces otherwise.
func Cursor(focused bool) string {
	if focused {
		return Selected.Render(Marker) + " "
	}
	return "  "
}

// Row renders a selectable row: marker and accented label when focused, plain
// otherwise.
func Row(focused bool, label string) string {
	if focused {
		return Cursor(true) + Selected.Render(label)
	}
	return "  " + label
}

// ColorValue is c as the terminal's colour profile wants it, for components
// that take a colour string (the progress bar).
func ColorValue(c lipgloss.CompleteColor) string {
	switch lipgloss.ColorProfile() {
	case termenv.TrueColor:
		return c.TrueColor
	case termenv.ANSI256:
		return c.ANSI256
	case termenv.ANSI:
		return c.ANSI
	}
	return ""
}

// Profile is the colour profile lipgloss chose (NO_COLOR included), for
// components that would otherwise detect their own.
func Profile() termenv.Profile { return lipgloss.ColorProfile() }
