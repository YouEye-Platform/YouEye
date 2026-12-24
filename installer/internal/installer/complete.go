package installer

import (
	"strings"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"

	"github.com/youeye-platform/YouEye/installer/internal/installer/theme"
)

type completeModel struct {
	width, height int
	offline       bool // the installer carried the whole release
}

func newCompleteModel(offline bool) completeModel { return completeModel{offline: offline} }
func (model completeModel) Init() tea.Cmd         { return nil }
func (model completeModel) Update(message tea.Msg) (completeModel, tea.Cmd) {
	if size, ok := message.(tea.WindowSizeMsg); ok {
		model.width, model.height = size.Width, size.Height
	}
	return model, nil
}
func (model completeModel) View() string {
	first := []string{"The first start downloads the rest of YouEye and says on", "its screen when it is ready."}
	if model.offline {
		first = []string{"The first start sets YouEye up and says on its screen when", "it is ready."}
	}
	rows := []string{
		theme.Done.Render("YouEye installed"),
		"",
		"YouEye is on the drive, with a second system for safe",
		"updates and a Recovery system. Everything was checked.",
		"",
		theme.Title.Render("Remove the USB stick or press Enter:"),
		theme.Title.Render("the machine turns off."),
		"",
		theme.Dim.Render(first[0]),
		theme.Dim.Render(first[1]),
		theme.Dim.Render("The owner and admins sign in on the console (Ctrl+Alt+F2)"),
		theme.Dim.Render("with their YouEye ID password. Root is for emergencies and"),
		theme.Dim.Render("stays locked unless you set a root password."),
		"",
		theme.Hint.Render("Press ") + theme.Key.Render("Enter") + theme.Hint.Render(" to turn off"),
	}
	boxed := theme.Box.Width(wizardWidth + 2).Render(strings.Join(rows, "\n"))
	if model.width > 0 {
		return lipgloss.Place(model.width, model.height, lipgloss.Center, lipgloss.Center, boxed)
	}
	return boxed
}

type errorModel struct {
	width, height int
	err           error
}

func newErrorModel(err error) errorModel { return errorModel{err: err} }
func (model errorModel) Init() tea.Cmd   { return nil }
func (model errorModel) Update(message tea.Msg) (errorModel, tea.Cmd) {
	if size, ok := message.(tea.WindowSizeMsg); ok {
		model.width, model.height = size.Width, size.Height
	}
	return model, nil
}
func (model errorModel) View() string {
	rows := []string{
		theme.Danger.Render("Installation failed"),
		"",
		theme.Danger.Render(strings.Join(wrapText(model.err.Error(), wizardWidth), "\n")),
		"",
		theme.Dim.Render("The installer changes nothing more on the drive."),
		"",
		theme.Hint.Render("Press ") + theme.Key.Render("Enter") + theme.Hint.Render(" to turn off"),
	}
	boxed := theme.Box.Width(wizardWidth + 2).Render(strings.Join(rows, "\n"))
	if model.width > 0 {
		return lipgloss.Place(model.width, model.height, lipgloss.Center, lipgloss.Center, boxed)
	}
	return boxed
}

func wrapText(value string, width int) []string {
	if len(value) <= width {
		return []string{value}
	}
	var lines []string
	for len(value) > width {
		cut := width
		for cut > 0 && value[cut] != ' ' {
			cut--
		}
		if cut == 0 {
			cut = width
		}
		lines = append(lines, value[:cut])
		value = strings.TrimLeft(value[cut:], " ")
	}
	if value != "" {
		lines = append(lines, value)
	}
	return lines
}
