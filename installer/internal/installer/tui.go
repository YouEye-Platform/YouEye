package installer

import (
	"fmt"
	"io"
	"os"

	tea "github.com/charmbracelet/bubbletea"
)

// rootModel wraps the installer Model as a top-level Bubble Tea program.
type rootModel struct {
	installer Model
	width     int
	height    int
}

func newRootModel(opts CLIOptions, live *liveSession) rootModel {
	installer := NewWithOptions(opts)
	installer.live = live
	return rootModel{installer: installer}
}

func (m rootModel) Init() tea.Cmd {
	return m.installer.Init()
}

func (m rootModel) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg := msg.(type) {
	case tea.KeyMsg:
		if msg.String() == "ctrl+c" {
			return m, tea.Quit
		}
	case tea.WindowSizeMsg:
		m.width, m.height = msg.Width, msg.Height
	case QuitMsg:
		return m, tea.Quit
	}

	var cmd tea.Cmd
	m.installer, cmd = m.installer.Update(msg)
	return m, cmd
}

func (m rootModel) View() string {
	return m.installer.View()
}

// RunInstallerMedia launches the interactive installer from booted installer media. It takes over the terminal
// and returns when the user exits.
//
// On the live ISO (live_power.go) it locks itself in memory, watches the USB
// stick, and turns the machine off itself when the owner leaves it.
func RunInstallerMedia(opts CLIOptions) error {
	// Its messages would draw over the screens, which own the terminal.
	live := newLiveSession(io.Discard)
	live.start()
	p := tea.NewProgram(
		newRootModel(opts, live),
		tea.WithAltScreen(),
		tea.WithMouseAllMotion(),
	)
	if _, err := p.Run(); err != nil {
		fmt.Fprintf(os.Stderr, "installer error: %v\n", err)
		return err
	}
	live.turnOff("")
	return nil
}
