package installer

import (
	"fmt"
	"strings"

	"github.com/charmbracelet/bubbles/progress"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"

	"github.com/youeye-platform/YouEye/installer/internal/installer/theme"
)

func listenEngine(ch <-chan engineMsg) tea.Cmd {
	return func() tea.Msg {
		message, ok := <-ch
		if !ok {
			return engineMsg{Done: true}
		}
		return message
	}
}

type progressModel struct {
	width  int
	height int

	engineCh <-chan engineMsg
	stepName string
	percent  float64
	lastLog  string
	bar      progress.Model
	done     bool
	err      error
	config   installConfig
}

func newProgressModel(config installConfig) progressModel {
	bar := newProgressBar()
	bar.Width = wizardWidth - 6
	return progressModel{config: config, stepName: "Starting the installation", bar: bar}
}

func (model progressModel) Init() tea.Cmd {
	if model.engineCh == nil {
		return nil
	}
	return listenEngine(model.engineCh)
}

func (model progressModel) Update(message tea.Msg) (progressModel, tea.Cmd) {
	switch message := message.(type) {
	case tea.WindowSizeMsg:
		model.width, model.height = message.Width, message.Height
		return model, nil
	case engineMsg:
		if message.Err != nil {
			model.err, model.done = message.Err, true
			return model, nil
		}
		if message.StepName != "" {
			model.stepName = message.StepName
		}
		if message.LogLine != "" {
			model.lastLog = message.LogLine
		}
		if message.Percent > model.percent {
			model.percent = message.Percent
		}
		if message.Done {
			model.done, model.percent, model.stepName = true, 1, "Installation complete"
			return model, model.bar.SetPercent(1)
		}
		return model, tea.Batch(listenEngine(model.engineCh), model.bar.SetPercent(model.percent))
	case progress.FrameMsg:
		updated, command := model.bar.Update(message)
		model.bar = updated.(progress.Model)
		return model, command
	}
	return model, nil
}

// newProgressBar is the screens' bar: solid ink blue on a quiet track, in the
// colour profile the rest of the screen uses (none with NO_COLOR).
func newProgressBar() progress.Model {
	return progress.New(
		progress.WithColorProfile(theme.Profile()),
		progress.WithSolidFill(theme.ColorValue(theme.Accent)),
		progress.WithoutPercentage(),
		func(bar *progress.Model) { bar.EmptyColor = theme.ColorValue(theme.Line) },
	)
}

func (model progressModel) View() string {
	status := theme.Title.Render(model.stepName)
	if model.err != nil {
		status = theme.Danger.Render(strings.Join(wrapText("ERROR: "+model.err.Error(), wizardWidth), "\n"))
	} else if model.done {
		status = theme.Done.Render("Complete: " + model.stepName)
	}
	detail := "Nothing on the drive changes until every check has passed."
	if model.lastLog != "" {
		detail = model.lastLog
	}
	hint := "Keep this window open until the current stage finishes."
	if model.done {
		hint = "Press Enter to continue."
	}
	content := lipgloss.JoinVertical(lipgloss.Left,
		theme.Dim.Render("YouEye Installer"),
		"",
		status,
		"",
		model.bar.View()+" "+theme.StatusBar.Render(fmt.Sprintf("%3d%%", int(model.percent*100))),
		theme.Dim.Render(wrapFixed(detail, wizardWidth, 2)),
		"",
		theme.Hint.Render(hint),
	)
	boxed := theme.Box.Width(wizardWidth + 2).Render(content)
	if model.width > 0 {
		return lipgloss.Place(model.width, model.height, lipgloss.Center, lipgloss.Center, boxed)
	}
	return boxed
}

// wrapFixed wraps text and pads it to at least lines lines, so a stage with a
// short detail does not make the screen jump.
func wrapFixed(text string, width, lines int) string {
	wrapped := wrapText(text, width)
	for len(wrapped) < lines {
		wrapped = append(wrapped, "")
	}
	return strings.Join(wrapped, "\n")
}
