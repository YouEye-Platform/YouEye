package installer

import (
	"context"
	"fmt"
	"os"
	"strconv"
	"strings"

	"github.com/youeye-platform/YouEye/releasecache"

	"github.com/charmbracelet/bubbles/progress"
	"github.com/charmbracelet/bubbles/textinput"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"

	"github.com/youeye-platform/YouEye/installer/internal/installer/tetris"
	"github.com/youeye-platform/YouEye/installer/internal/installer/theme"
)

type proxmoxTUIPhase int

const (
	proxmoxPhaseLoading proxmoxTUIPhase = iota
	proxmoxPhaseChoice
	proxmoxPhaseAdvanced
	proxmoxPhaseReviewLoading
	proxmoxPhaseReview
	proxmoxPhaseProgress
	proxmoxPhaseDone
	proxmoxPhaseError
)

type proxmoxInventoryMsg struct {
	Inventory proxmoxApplianceInventory
	Pending   []proxmoxPendingInstall
	// Warning is a start-time check that failed without stopping the installer (stray answer discs it could not
	// delete).
	Warning error
	Err     error
}

// proxmoxCleanedMsg ends "Stop the VM and remove its installer media".
type proxmoxCleanedMsg struct {
	VMID int
	Err  error
}

// proxmoxStartChoice is a row of the first page: a pending install to follow, finish or clean up, then Quick and
// Advanced.
type proxmoxStartChoice struct {
	Kind   string
	VMID   int
	Label  string
	Detail string
}

type proxmoxExistingMsg struct {
	Existing compatibleProxmoxApplianceVM
	Err      error
}

type proxmoxProgressMsg struct {
	Progress proxmoxApplianceProgress
	Open     bool
}

type proxmoxFormField struct {
	Label    string
	Kind     string
	InputKey string
	Page     int
}

var proxmoxAdvancedFields = []proxmoxFormField{
	{Label: "Operation", Kind: "operation", Page: 0},
	{Label: "VMID", Kind: "input", InputKey: "vmid", Page: 0},
	{Label: "Name", Kind: "input", InputKey: "name", Page: 0},
	{Label: "Continue", Kind: "continue", Page: 0},
	{Label: "CPU cores", Kind: "input", InputKey: "cpu", Page: 1},
	{Label: "Memory MiB", Kind: "input", InputKey: "ram", Page: 1},
	{Label: "Drive size GiB", Kind: "input", InputKey: "target-size", Page: 1},
	{Label: "Continue", Kind: "continue", Page: 1},
	{Label: "Drive storage", Kind: "target-storage", Page: 2},
	{Label: "ISO storage", Kind: "iso-storage", Page: 2},
	{Label: "Bridge", Kind: "bridge", Page: 2},
	{Label: "Network", Kind: "network", Page: 2},
	{Label: "IPv4 CIDR", Kind: "input", InputKey: "address", Page: 2},
	{Label: "Gateway", Kind: "input", InputKey: "gateway", Page: 2},
	{Label: "DNS", Kind: "input", InputKey: "dns", Page: 2},
	{Label: "Continue", Kind: "continue", Page: 2},
	{Label: "Release source", Kind: "release-provider", Page: 3},
	{Label: "Repository URL", Kind: "input", InputKey: "releases-api", Page: 3},
	{Label: "Release channel", Kind: "channel", Page: 3},
	{Label: "Continue", Kind: "continue", Page: 3},
	{Label: "Host SSH keys", Kind: "ssh-toggle", Page: 4},
	{Label: "Extra SSH keys", Kind: "input", InputKey: "keys", Page: 4},
	{Label: "Continue", Kind: "continue", Page: 4},
	{Label: "Root password", Kind: "console-root", Page: 5},
	{Label: "Password SSH", Kind: "console-ssh", Page: 5},
	{Label: "New root password", Kind: "input", InputKey: "root-password", Page: 5},
	{Label: "Confirm password", Kind: "input", InputKey: "root-password-confirm", Page: 5},
	{Label: "Continue", Kind: "continue", Page: 5},
}

type proxmoxApplianceModel struct {
	opts      CLIOptions
	runner    proxmoxCommandRunner
	phase     proxmoxTUIPhase
	inventory proxmoxApplianceInventory
	config    proxmoxApplianceConfig
	existing  compatibleProxmoxApplianceVM
	pending   []proxmoxPendingInstall
	warning   error
	// followVMID is the VM whose install unit the progress page follows.
	followVMID int
	notice     string

	choice       int
	cursor       int
	page         int
	quick        bool
	eraseChoice  int
	inputs       map[string]textinput.Model
	releaseAPIs  map[string]string
	consoleRoot  bool
	consoleSSH   bool
	keyPreflight sshKeyImportResult

	progressCh <-chan proxmoxApplianceProgress
	bar        progress.Model
	game       tetris.Model
	stage      string
	detail     string
	percent    float64
	resultURL  string
	err        error
	width      int
	height     int
}

func newProxmoxApplianceModel(opts CLIOptions) proxmoxApplianceModel {
	bar := newProgressBar()
	bar.Width = proxmoxSideWidth - 5
	return proxmoxApplianceModel{
		opts: opts, runner: execProxmoxCommandRunner{}, phase: proxmoxPhaseLoading, inputs: make(map[string]textinput.Model), releaseAPIs: make(map[string]string),
		bar: bar, game: tetris.New(), stage: "Inspecting Proxmox host",
	}
}

func (m proxmoxApplianceModel) Init() tea.Cmd {
	runner := m.runner
	return func() tea.Msg {
		inventory, err := discoverProxmoxApplianceInventory(runner)
		if err != nil {
			return proxmoxInventoryMsg{Err: err}
		}
		pending, warning := prepareProxmoxInstallerStart(inventory, proxmoxDefaultCacheRoot, runner)
		return proxmoxInventoryMsg{Inventory: inventory, Pending: pending, Warning: warning}
	}
}

// startChoices are the first page's rows: what a half-done or running install needs, then Quick and Advanced.
func (m proxmoxApplianceModel) startChoices() []proxmoxStartChoice {
	var choices []proxmoxStartChoice
	for _, pending := range m.pending {
		vm := fmt.Sprintf("VM %d", pending.VMID)
		if pending.Name != "" {
			vm += " (" + pending.Name + ")"
		}
		switch pending.State {
		case proxmoxPendingRunning:
			choices = append(choices, proxmoxStartChoice{Kind: "follow", VMID: pending.VMID, Label: "Follow the install into " + vm,
				Detail: "It runs on its own; this screen only shows its progress"})
		case proxmoxPendingStopped:
			choices = append(choices, proxmoxStartChoice{Kind: "finish", VMID: pending.VMID, Label: "Finish installation of " + vm,
				Detail: "Its install stopped before the first boot: detach the installer media and boot it; nothing is erased"})
		case proxmoxPendingAttached:
			choices = append(choices,
				proxmoxStartChoice{Kind: "finish", VMID: pending.VMID, Label: "Finish installation of " + vm,
					Detail: "It still runs the installer: wait for it to power off, then boot it; nothing is erased"},
				proxmoxStartChoice{Kind: "clean", VMID: pending.VMID, Label: "Stop " + vm + " and remove its installer media",
					Detail: "For an install that failed; reinstall it afterwards"})
		}
	}
	return append(choices,
		proxmoxStartChoice{Kind: "quick", Label: "Quick install", Detail: "4 CPU · 8 GiB RAM · 128 GiB installation drive"},
		proxmoxStartChoice{Kind: "advanced", Label: "Advanced", Detail: "VM, storage, network, release source, and reinstall controls"},
	)
}

// followInstall shows the progress of VM vmid's install unit; leaving the screen never stops the install.
func (m proxmoxApplianceModel) followInstall(vmid int, progressPath, stage string) (tea.Model, tea.Cmd) {
	m.err = nil
	m.followVMID = vmid
	m.phase = proxmoxPhaseProgress
	m.stage = stage
	m.detail = ""
	m.percent = 0
	m.progressCh = followProxmoxInstall(context.Background(), vmid, progressPath, m.runner)
	return m, tea.Batch(listenProxmoxProgress(m.progressCh), m.game.Init())
}

func (m proxmoxApplianceModel) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	if size, ok := msg.(tea.WindowSizeMsg); ok {
		m.width, m.height = size.Width, size.Height
		m.resizeAdvancedInputs()
	}
	if key, ok := msg.(tea.KeyMsg); ok && key.String() == "ctrl+c" {
		return m, tea.Quit
	}

	switch m.phase {
	case proxmoxPhaseLoading:
		if result, ok := msg.(proxmoxCleanedMsg); ok {
			if result.Err != nil {
				m.err = result.Err
				m.phase = proxmoxPhaseError
				return m, nil
			}
			m.notice = fmt.Sprintf("VM %d was stopped and its installer media removed. Its install did not finish: reinstall it (Advanced, operation Reinstall).", result.VMID)
			m.phase = proxmoxPhaseDone
			return m, nil
		}
		if result, ok := msg.(proxmoxInventoryMsg); ok {
			if result.Err != nil {
				m.err = result.Err
				m.phase = proxmoxPhaseError
				return m, nil
			}
			m.inventory = result.Inventory
			m.pending = result.Pending
			m.warning = result.Warning
			m.config = proxmoxApplianceConfigFromOptions(m.opts, m.inventory)
			m.initAdvancedInputs()
			m.choice = 0
			m.phase = proxmoxPhaseChoice
		}
		return m, nil

	case proxmoxPhaseChoice:
		if key, ok := msg.(tea.KeyMsg); ok {
			choices := m.startChoices()
			switch key.String() {
			case "up", "k":
				m.choice = (m.choice - 1 + len(choices)) % len(choices)
			case "down", "j":
				m.choice = (m.choice + 1) % len(choices)
			case "enter":
				choice := choices[min(m.choice, len(choices)-1)]
				switch choice.Kind {
				case "follow":
					return m.followInstall(choice.VMID, "", fmt.Sprintf("Following the install into VM %d", choice.VMID))
				case "finish":
					request := proxmoxUnitRequest{Action: proxmoxUnitActionFinish, Config: proxmoxApplianceConfig{VMID: choice.VMID}}
					progressPath, err := startProxmoxInstallUnit(request, m.runner)
					if err != nil {
						m.err = err
						m.phase = proxmoxPhaseError
						return m, nil
					}
					return m.followInstall(choice.VMID, progressPath, fmt.Sprintf("Finishing the installation of VM %d", choice.VMID))
				case "clean":
					m.phase = proxmoxPhaseLoading
					m.stage = fmt.Sprintf("Stopping VM %d and removing its installer media", choice.VMID)
					vmid, runner := choice.VMID, m.runner
					return m, func() tea.Msg { return proxmoxCleanedMsg{VMID: vmid, Err: cleanUpProxmoxInstall(vmid, runner)} }
				}
				if choice.Kind == "quick" {
					m.quick = true
					m.config.Operation = "create"
					m.config.CPUCores = proxmoxQuickCPU
					m.config.RAMMiB = proxmoxQuickRAMMiB
					m.config.TargetDiskGiB = proxmoxQuickTargetGiB
					m.config.Channel = "stable"
					m.config.ReleaseProvider = defaultApplianceProvider
					m.config.RepositoryURL = releasecache.OfficialRepository
					m.config.ReleaseTag = ""
					m.config.CoreManifestSHA256 = ""
					if m.opts.ApplianceRepository != "" {
						selected := proxmoxApplianceConfigFromOptions(m.opts, m.inventory)
						m.config.RepositoryURL, m.config.ReleaseProvider = selected.RepositoryURL, selected.ReleaseProvider
						m.config.Channel, m.config.ReleaseTag, m.config.CoreManifestSHA256 = selected.Channel, selected.ReleaseTag, selected.CoreManifestSHA256
					}
					m.config.EraseConfirmed = false
					m.eraseChoice = 0
					m.page, m.cursor = 0, 0
					m.phase = proxmoxPhaseAdvanced
					m.focusAdvancedInput()
				} else {
					m.quick = false
					m.page, m.cursor = 0, 0
					m.phase = proxmoxPhaseAdvanced
					m.focusAdvancedInput()
				}
			case "q", "esc":
				return m, tea.Quit
			}
		}
		return m, nil

	case proxmoxPhaseAdvanced:
		return m.updateAdvanced(msg)

	case proxmoxPhaseReviewLoading:
		if result, ok := msg.(proxmoxExistingMsg); ok {
			if result.Err != nil {
				m.err = result.Err
				m.phase = proxmoxPhaseError
				return m, nil
			}
			m.existing = result.Existing
			m.config.Name = result.Existing.Name
			m.config.TargetStorage = strings.SplitN(result.Existing.TargetVolume, ":", 2)[0]
			m.config.TargetDiskGiB = result.Existing.TargetDiskGiB
			m.config.EraseConfirmed = false
			m.eraseChoice = 0
			m.phase = proxmoxPhaseReview
			return m, nil
		}
		return m, nil

	case proxmoxPhaseReview:
		if key, ok := msg.(tea.KeyMsg); ok {
			// Esc, or Enter on "No, go back": back to the last settings page, nothing erased.
			if key.String() == "esc" || (key.String() == "enter" && m.eraseChoice == 0) {
				m.page, m.cursor = m.lastConfigPage(), 0
				m.phase = proxmoxPhaseAdvanced
				m.err = nil
				m.focusAdvancedInput()
				return m, nil
			}
			switch key.String() {
			case "up", "down", "left", "right", "j", "k":
				m.eraseChoice = 1 - m.eraseChoice
				m.err = nil
				return m, nil
			case "n":
				m.eraseChoice = 0
				return m, nil
			case "y":
				m.eraseChoice = 1
				return m, nil
			}
			if key.String() == "enter" {
				m.config.EraseConfirmed = true
				m.err = nil
				// From here the install runs in its own unit: closing this window only stops following it.
				progressPath, err := startProxmoxInstallUnit(proxmoxUnitRequest{Action: proxmoxUnitActionInstall, Config: m.config}, m.runner)
				if err != nil {
					m.err = err
					m.phase = proxmoxPhaseError
					return m, nil
				}
				return m.followInstall(m.config.VMID, progressPath, "Starting installation")
			}
		}
		return m, nil

	case proxmoxPhaseProgress:
		switch update := msg.(type) {
		case proxmoxProgressMsg:
			if !update.Open {
				if m.phase == proxmoxPhaseProgress {
					m.err = fmt.Errorf("Proxmox provisioner stopped before completion")
					m.phase = proxmoxPhaseError
				}
				return m, nil
			}
			m.stage = update.Progress.Stage
			m.detail = update.Progress.Detail
			// The bar only moves forward, whatever order the stages report in.
			m.percent = max(m.percent, update.Progress.Percent)
			if update.Progress.Err != nil {
				m.err = update.Progress.Err
				m.phase = proxmoxPhaseError
				return m, nil
			}
			if update.Progress.Done {
				m.resultURL = update.Progress.URL
				m.phase = proxmoxPhaseDone
				return m, m.bar.SetPercent(1)
			}
			return m, tea.Batch(listenProxmoxProgress(m.progressCh), m.bar.SetPercent(m.percent))
		case progress.FrameMsg:
			model, cmd := m.bar.Update(msg)
			m.bar = model.(progress.Model)
			return m, cmd
		case tea.KeyMsg:
			var cmd tea.Cmd
			m.game, cmd = m.game.Update(msg)
			return m, cmd
		default:
			var cmd tea.Cmd
			m.game, cmd = m.game.Update(msg)
			return m, cmd
		}

	case proxmoxPhaseDone, proxmoxPhaseError:
		if key, ok := msg.(tea.KeyMsg); ok && (key.String() == "enter" || key.String() == "q" || key.String() == "esc") {
			return m, tea.Quit
		}
	}
	return m, nil
}

func (m *proxmoxApplianceModel) initAdvancedInputs() {
	values := map[string]string{
		"vmid": strconv.Itoa(m.config.VMID), "name": m.config.Name,
		"cpu": strconv.Itoa(m.config.CPUCores), "ram": strconv.Itoa(m.config.RAMMiB),
		"target-size": strconv.Itoa(m.config.TargetDiskGiB),
		"address":     m.config.Network.Address, "gateway": m.config.Network.Gateway, "dns": m.config.Network.DNS,
		"releases-api":  repositoryInputValue(m.config.ReleaseProvider, m.config.RepositoryURL),
		"keys":          m.config.SSHKeysPath,
		"root-password": "", "root-password-confirm": "",
	}
	for key, value := range values {
		input := textinput.New()
		styleTextInput(&input)
		input.SetValue(value)
		input.Width = 42
		input.CharLimit = 256
		if key == "root-password" || key == "root-password-confirm" {
			input.EchoMode = textinput.EchoPassword
			input.EchoCharacter = '•'
		}
		m.inputs[key] = input
	}
	m.releaseAPIs[m.config.ReleaseProvider] = m.inputs["releases-api"].Value()
	m.resizeAdvancedInputs()
}

func (m *proxmoxApplianceModel) resizeAdvancedInputs() {
	width := 42
	if m.width > 0 && m.width-30 < width {
		width = m.width - 30
	}
	if width < 16 {
		width = 16
	}
	for key, input := range m.inputs {
		input.Width = width
		m.inputs[key] = input
	}
}

func (m proxmoxApplianceModel) updateAdvanced(msg tea.Msg) (tea.Model, tea.Cmd) {
	key, isKey := msg.(tea.KeyMsg)
	fields := m.visibleAdvancedFields()
	if len(fields) == 0 {
		m.err = fmt.Errorf("installer page has no available controls")
		return m, nil
	}
	if m.cursor >= len(fields) {
		m.cursor = len(fields) - 1
	}
	if isKey {
		switch key.String() {
		case "esc":
			m.blurAdvancedInputs()
			m.err = nil
			if m.page == 0 {
				m.phase = proxmoxPhaseChoice
			} else {
				m.page--
				m.cursor = 0
				m.focusAdvancedInput()
			}
			return m, nil
		case "up", "shift+tab":
			m.applyAdvancedInputs()
			m.cursor = (m.cursor - 1 + len(fields)) % len(fields)
			m.focusAdvancedInput()
			return m, nil
		case "down", "tab":
			m.applyAdvancedInputs()
			m.cursor = (m.cursor + 1) % len(fields)
			m.focusAdvancedInput()
			return m, nil
		case "left", "right":
			field := fields[m.cursor]
			if field.Kind != "input" && field.Kind != "continue" {
				m.cycleAdvancedSelection(field.Kind, key.String() == "right")
				m.applyAdvancedInputs()
				m.focusAdvancedInput()
				return m, nil
			}
		case "enter":
			field := fields[m.cursor]
			if err := m.applyAdvancedInputs(); err != nil {
				m.err = err
				return m, nil
			}
			if field.Kind == "advanced-route" {
				m.quick = false
				m.page, m.cursor = 4, 0
				m.err = nil
				m.focusAdvancedInput()
				return m, nil
			}
			if field.Kind == "continue" {
				if err := m.validateAdvancedPage(); err != nil {
					m.err = err
					return m, nil
				}
				m.err = nil
				if m.page < m.lastConfigPage() {
					m.page++
					m.cursor = 0
					m.focusAdvancedInput()
					return m, nil
				}
				return m.prepareProxmoxReview()
			}
			m.cursor = (m.cursor + 1) % len(fields)
			m.focusAdvancedInput()
			return m, nil
		}
	}
	field := fields[m.cursor]
	if field.Kind == "input" {
		input := m.inputs[field.InputKey]
		var cmd tea.Cmd
		input, cmd = input.Update(msg)
		m.inputs[field.InputKey] = input
		return m, cmd
	}
	return m, nil
}

func (m *proxmoxApplianceModel) validateAdvancedPage() error {
	validateVM := func() error {
		if m.config.Operation != "create" && m.config.Operation != "reinstall" {
			return fmt.Errorf("operation must be Create or Reinstall")
		}
		if m.config.VMID < 100 || m.config.VMID > 999999999 {
			return fmt.Errorf("VMID must be between 100 and 999999999")
		}
		if m.config.Name == "" {
			return fmt.Errorf("VM name is required")
		}
		return refuseExistingProxmoxVMID(m.config)
	}
	validateResources := func() error {
		if m.config.CPUCores < proxmoxMinimumCPU {
			return fmt.Errorf("YouEye requires at least %d CPU cores", proxmoxMinimumCPU)
		}
		if m.config.RAMMiB < proxmoxMinimumRAMMiB {
			return fmt.Errorf("YouEye requires at least %d MiB RAM", proxmoxMinimumRAMMiB)
		}
		if m.config.TargetDiskGiB < proxmoxMinimumTargetGiB {
			return fmt.Errorf("YouEye requires an installation drive of at least %d GiB", proxmoxMinimumTargetGiB)
		}
		return nil
	}
	validateStorage := func() error {
		if !containsString(m.inventory.ImageStorages, m.config.TargetStorage) || !containsString(m.inventory.ISOStorages, m.config.ISOStorage) {
			return fmt.Errorf("select available installation-drive and Installer-media storage")
		}
		return nil
	}
	validateNetwork := func() error {
		if !containsString(m.inventory.Bridges, m.config.Bridge) {
			return fmt.Errorf("select an available Proxmox network bridge")
		}
		answer := applianceAnswer{
			Schema: applianceAnswerSchema, Operation: "erase-install", EraseConfirmed: true,
			TransactionID: "00000000000000000000000000000000", TargetSerial: "TARGET",
			Network: m.config.Network, ReleasePolicy: defaultApplianceReleasePolicy(), ConsoleAccess: defaultConsoleAccessPolicy(),
		}
		if err := validateApplianceAnswer(answer); err != nil {
			return err
		}
		return nil
	}
	validateSoftware := func() error {
		if _, err := releasecache.CanonicalRepository(m.config.RepositoryURL); err != nil {
			return err
		}
		if !releasecache.ValidChannel(m.config.Channel) {
			return fmt.Errorf("select Stable, Beta, Alpha or Dev")
		}
		if m.config.ReleaseProvider == defaultApplianceProvider {
			if err := releasecache.CheckSourceChannel(releasecache.OfficialRepository, m.config.Channel); err != nil {
				return err
			}
		}
		return nil
	}
	validateSSH := func() error {
		preflight, err := loadProxmoxAuthorizedKeys(m.config)
		if err != nil {
			return err
		}
		m.keyPreflight = preflight
		return nil
	}
	validateConsoleAccess := func() error {
		policy, err := buildConsoleAccess(
			m.consoleRoot,
			m.consoleSSH,
			m.inputs["root-password"].Value(),
			m.inputs["root-password-confirm"].Value(),
			m.config.ConsoleAccess,
		)
		if err != nil {
			return err
		}
		m.config.ConsoleAccess = policy
		for _, key := range []string{"root-password", "root-password-confirm"} {
			input := m.inputs[key]
			input.SetValue("")
			m.inputs[key] = input
		}
		return nil
	}

	if m.quick {
		switch m.page {
		case 0:
			return validateVM()
		case 1:
			return validateResources()
		case 2:
			if err := validateStorage(); err != nil {
				return err
			}
			return validateNetwork()
		case 3:
			return validateSoftware()
		case 4:
			if err := validateSSH(); err != nil {
				return err
			}
			return validateConsoleAccess()
		}
	}

	switch m.page {
	case 0:
		return validateVM()
	case 1:
		return validateResources()
	case 2:
		return validateStorage()
	case 3:
		return validateNetwork()
	case 4:
		return validateSoftware()
	case 5:
		return validateSSH()
	case 6:
		return validateConsoleAccess()
	}
	return nil
}

func (m proxmoxApplianceModel) prepareProxmoxReview() (tea.Model, tea.Cmd) {
	if err := m.applyAdvancedInputs(); err != nil {
		m.err = err
		return m, nil
	}
	if err := validateProxmoxApplianceConfig(m.config, m.inventory); err != nil {
		m.err = err
		return m, nil
	}
	m.err = nil
	m.blurAdvancedInputs()
	m.config.EraseConfirmed = false
	m.eraseChoice = 0
	if m.config.Operation == "reinstall" {
		m.phase = proxmoxPhaseReviewLoading
		vmid, runner := m.config.VMID, m.runner
		return m, func() tea.Msg {
			existing, err := inspectCompatibleProxmoxApplianceVM(vmid, runner)
			return proxmoxExistingMsg{Existing: existing, Err: err}
		}
	}
	m.phase = proxmoxPhaseReview
	return m, nil
}

func (m *proxmoxApplianceModel) applyAdvancedInputs() error {
	parse := func(key, label string) (int, error) {
		value, err := strconv.Atoi(strings.TrimSpace(m.inputs[key].Value()))
		if err != nil {
			return 0, fmt.Errorf("%s must be a number", label)
		}
		return value, nil
	}
	var err error
	if m.config.VMID, err = parse("vmid", "VMID"); err != nil {
		return err
	}
	m.config.Name = strings.TrimSpace(m.inputs["name"].Value())
	if m.config.CPUCores, err = parse("cpu", "CPU cores"); err != nil {
		return err
	}
	if m.config.RAMMiB, err = parse("ram", "Memory"); err != nil {
		return err
	}
	if m.config.TargetDiskGiB, err = parse("target-size", "Installation drive"); err != nil {
		return err
	}
	m.config.Network.Address = strings.TrimSpace(m.inputs["address"].Value())
	m.config.Network.Gateway = strings.TrimSpace(m.inputs["gateway"].Value())
	m.config.Network.DNS = strings.TrimSpace(m.inputs["dns"].Value())
	if m.config.ReleaseProvider == defaultApplianceProvider {
		m.config.RepositoryURL = releasecache.OfficialRepository
	} else {
		repository, sourceErr := releasecache.CanonicalRepository(m.inputs["releases-api"].Value())
		if sourceErr != nil {
			return sourceErr
		}
		if repository != m.config.RepositoryURL {
			m.config.ReleaseTag, m.config.CoreManifestSHA256 = "", ""
		}
		m.config.RepositoryURL = repository
		m.releaseAPIs[m.config.ReleaseProvider] = repository
	}
	m.config.SSHKeysPath = strings.TrimSpace(m.inputs["keys"].Value())
	return nil
}

func (m proxmoxApplianceModel) visibleAdvancedFields() []proxmoxFormField {
	if m.quick && m.page == 3 {
		return []proxmoxFormField{
			{Label: "Release source", Kind: "software-summary"},
			{Label: "Release track", Kind: "software-track-summary"},
			{Label: "Change policy", Kind: "advanced-route"},
			{Label: "Continue", Kind: "continue"},
		}
	}
	fields := make([]proxmoxFormField, 0, len(proxmoxAdvancedFields))
	for _, field := range proxmoxAdvancedFields {
		if !m.advancedFieldOnCurrentPage(field) {
			continue
		}
		if m.quick && field.Kind == "operation" {
			continue
		}
		if (field.Kind == "console-ssh" || field.InputKey == "root-password" || field.InputKey == "root-password-confirm") && !m.consoleRoot {
			continue
		}
		if (field.InputKey == "address" || field.InputKey == "gateway" || field.InputKey == "dns") && m.config.Network.Mode != "static" {
			continue
		}
		if field.InputKey == "releases-api" && m.config.ReleaseProvider == defaultApplianceProvider {
			continue
		}
		fields = append(fields, field)
	}
	return fields
}

func (m proxmoxApplianceModel) advancedFieldOnCurrentPage(field proxmoxFormField) bool {
	if m.quick {
		switch m.page {
		case 0, 1, 2:
			return field.Page == m.page
		case 4:
			return field.Page == 4
		default:
			return false
		}
	}
	switch m.page {
	case 0, 1:
		return field.Page == m.page
	case 2:
		return field.Page == 2 && (field.Kind == "target-storage" || field.Kind == "iso-storage" || field.Kind == "continue")
	case 3:
		return field.Page == 2 && field.Kind != "target-storage" && field.Kind != "iso-storage"
	case 4:
		return field.Page == 3
	case 5:
		return field.Page == 4
	case 6:
		return field.Page == 5
	default:
		return false
	}
}

func (m proxmoxApplianceModel) lastConfigPage() int {
	if m.quick {
		return 4
	}
	return 6
}

func (m *proxmoxApplianceModel) focusAdvancedInput() {
	m.blurAdvancedInputs()
	fields := m.visibleAdvancedFields()
	if len(fields) == 0 {
		return
	}
	if m.cursor >= len(fields) {
		m.cursor = len(fields) - 1
	}
	field := fields[m.cursor]
	if field.Kind == "input" {
		input := m.inputs[field.InputKey]
		input.Focus()
		m.inputs[field.InputKey] = input
	}
}

func (m *proxmoxApplianceModel) blurAdvancedInputs() {
	for key, input := range m.inputs {
		input.Blur()
		m.inputs[key] = input
	}
}

func (m *proxmoxApplianceModel) cycleAdvancedSelection(kind string, forward bool) {
	cycle := func(current string, values []string) string {
		index := 0
		for i, value := range values {
			if value == current {
				index = i
				break
			}
		}
		if forward {
			index = (index + 1) % len(values)
		} else {
			index = (index - 1 + len(values)) % len(values)
		}
		return values[index]
	}
	switch kind {
	case "operation":
		m.config.Operation = cycle(m.config.Operation, []string{"create", "reinstall"})
	case "target-storage":
		m.config.TargetStorage = cycle(m.config.TargetStorage, m.inventory.ImageStorages)
	case "iso-storage":
		m.config.ISOStorage = cycle(m.config.ISOStorage, m.inventory.ISOStorages)
	case "bridge":
		m.config.Bridge = cycle(m.config.Bridge, m.inventory.Bridges)
	case "network":
		m.config.Network.Mode = cycle(m.config.Network.Mode, []string{"dhcp", "static"})
	case "release-provider":
		current := m.config.ReleaseProvider
		if current != defaultApplianceProvider {
			m.releaseAPIs[current] = strings.TrimSpace(m.inputs["releases-api"].Value())
		}
		m.config.ReleaseProvider = cycle(current, []string{"github", "custom"})
		// A pinned release belongs to the repository it was chosen from.
		m.config.ReleaseTag, m.config.CoreManifestSHA256 = "", ""
		if m.config.ReleaseProvider == defaultApplianceProvider {
			m.config.RepositoryURL = releasecache.OfficialRepository
			input := m.inputs["releases-api"]
			input.SetValue("")
			m.inputs["releases-api"] = input
		} else {
			value := m.releaseAPIs[m.config.ReleaseProvider]
			m.config.RepositoryURL = value
			input := m.inputs["releases-api"]
			input.SetValue(value)
			m.inputs["releases-api"] = input
		}
		// Alpha and Dev come only from a repository URL: on the official
		// source they move to Stable.
		if !containsString(m.offeredChannels(), m.config.Channel) {
			m.config.Channel = "stable"
		}
	case "channel":
		m.config.Channel = cycle(m.config.Channel, m.offeredChannels())
		// A pinned release belongs to the channel it was chosen from.
		m.config.ReleaseTag, m.config.CoreManifestSHA256 = "", ""
	case "ssh-toggle":
		m.config.ImportHostSSHKeys = !m.config.ImportHostSSHKeys
	case "console-root":
		m.consoleRoot = !m.consoleRoot
		if !m.consoleRoot {
			m.consoleSSH = false
		}
	case "console-ssh":
		m.consoleSSH = !m.consoleSSH
	}
}

func (m proxmoxApplianceModel) advancedFieldValue(field proxmoxFormField) string {
	if field.Kind == "input" {
		return m.inputs[field.InputKey].View()
	}
	switch field.Kind {
	case "operation":
		return strings.Title(m.config.Operation)
	case "target-storage":
		return m.config.TargetStorage
	case "iso-storage":
		return m.config.ISOStorage
	case "bridge":
		return m.config.Bridge
	case "network":
		return strings.ToUpper(m.config.Network.Mode)
	case "release-provider":
		return releaseProviderLabel(m.config.ReleaseProvider)
	case "channel":
		return strings.Title(m.config.Channel)
	case "ssh-toggle":
		if m.config.ImportHostSSHKeys {
			return "Import"
		}
		return "Do not import"
	case "console-root":
		if m.consoleRoot {
			return "Set · advanced, for emergencies"
		}
		return "Off · root locked"
	case "console-ssh":
		if m.consoleSSH {
			return "On · local network only"
		}
		return "Off"
	case "continue":
		if m.page == m.lastConfigPage() {
			return "Review installation"
		}
		return "Next"
	case "software-summary":
		return "Official GitHub"
	case "software-track-summary":
		return "Latest Stable release"
	case "advanced-route":
		return "Open Advanced software options"
	}
	return ""
}

func listenProxmoxProgress(channel <-chan proxmoxApplianceProgress) tea.Cmd {
	return func() tea.Msg {
		update, ok := <-channel
		return proxmoxProgressMsg{Progress: update, Open: ok}
	}
}

// proxmoxPanelWidth is the width of the Proxmox installer's panels (72
// columns with their frame), so every page fits an 80×24 terminal.
const proxmoxPanelWidth = 70

// proxmoxSideWidth is the column beside the Tetris well while installing.
const proxmoxSideWidth = 52

func (m proxmoxApplianceModel) View() string {
	var content string
	switch m.phase {
	case proxmoxPhaseLoading:
		content = m.centeredPanel("YouEye Installer", m.stage, "")
	case proxmoxPhaseChoice:
		rows := []string{theme.Title.Render("YouEye Installer"), ""}
		for index, choice := range m.startChoices() {
			if index > 0 {
				rows = append(rows, "")
			}
			rows = append(rows, theme.Row(m.choice == index, choice.Label))
			for _, line := range wrapText(choice.Detail, proxmoxPanelWidth-4) {
				rows = append(rows, theme.Dim.Render("  "+line))
			}
		}
		if m.warning != nil {
			rows = append(rows, "", theme.Caution.Render(strings.Join(wrapText(m.warning.Error(), proxmoxPanelWidth-2), "\n")))
		}
		rows = append(rows, "", proxmoxKeys("Up/Down select", "Enter continue", "Esc quit"))
		content = m.panel(strings.Join(rows, "\n"))
	case proxmoxPhaseAdvanced:
		content = m.advancedView()
	case proxmoxPhaseReviewLoading:
		content = m.centeredPanel("Review reinstall", "Inspecting the exact existing VM and installation-drive identity", "")
	case proxmoxPhaseReview:
		content = m.reviewView()
	case proxmoxPhaseProgress:
		content = m.progressView()
	case proxmoxPhaseDone:
		if m.resultURL == "" {
			content = m.centeredPanel("YouEye Installer", m.notice, "Enter close")
			break
		}
		content = m.panel(strings.Join([]string{
			theme.Done.Render("YouEye is ready"), "",
			theme.Key.Render(m.resultURL), "",
			proxmoxKeys("Enter close"),
		}, "\n"))
	case proxmoxPhaseError:
		detail := "Installation failed"
		if m.err != nil {
			detail = m.err.Error()
		}
		content = m.panel(strings.Join([]string{
			theme.Danger.Render("YouEye Installer"), "",
			strings.Join(wrapText(detail, proxmoxPanelWidth-2), "\n"), "",
			proxmoxKeys("Enter close"),
		}, "\n"))
	}
	if m.width > 0 {
		return lipgloss.Place(m.width, m.height, lipgloss.Center, lipgloss.Center, content)
	}
	return content
}

// proxmoxKeys is a page's key line.
func proxmoxKeys(keys ...string) string {
	return theme.Hint.Render(strings.Join(keys, " · "))
}

// panel frames a page at the fixed panel width, so pages do not jump in size.
func (m proxmoxApplianceModel) panel(body string) string {
	return theme.Box.Width(proxmoxPanelWidth).Render(body)
}

func (m proxmoxApplianceModel) advancedView() string {
	fields := m.visibleAdvancedFields()
	visibleRows := 11
	if m.height > 0 && m.height-10 < visibleRows {
		visibleRows = m.height - 10
	}
	if visibleRows < 3 {
		visibleRows = 3
	}
	start := m.cursor - visibleRows/2
	if start < 0 {
		start = 0
	}
	end := start + visibleRows
	if end > len(fields) {
		end = len(fields)
		start = end - visibleRows
		if start < 0 {
			start = 0
		}
	}
	pageTitles := []string{"Operation and VM", "Resources", "Storage", "Network", "Software", "SSH keys", "Console access"}
	totalPages := 8
	journey := "Advanced"
	if m.quick {
		journey = "Quick"
		pageTitles = []string{"VM", "Resources", "Storage and network", "Software", "Access"}
		totalPages = 6
	}
	rows := []string{theme.Title.Render(fmt.Sprintf("%s installation · %s · %d/%d", journey, pageTitles[m.page], m.page+1, totalPages)), ""}
	if start > 0 {
		rows = append(rows, theme.Dim.Render("  ↑ more"))
	}
	for index := start; index < end; index++ {
		field := fields[index]
		focused := index == m.cursor
		value := m.advancedFieldValue(field)
		label := theme.Dim.Render(fmt.Sprintf("%-19s", field.Label))
		switch {
		case field.Kind == "continue" || field.Kind == "advanced-route":
			// An action, not a setting: the row is its label.
			rows = append(rows, "", theme.Row(focused, value))
			continue
		case focused && field.Kind != "input" && !strings.HasSuffix(field.Kind, "summary"):
			// Left/Right changes a choice: show it.
			value = theme.Key.Render("‹ ") + value + theme.Key.Render(" ›")
		}
		if focused {
			label = theme.Selected.Render(fmt.Sprintf("%-19s", field.Label))
		}
		rows = append(rows, theme.Cursor(focused)+label+" "+value)
	}
	if end < len(fields) {
		rows = append(rows, theme.Dim.Render("  ↓ more"))
	}
	if !m.quick && m.page == m.lastConfigPage() {
		rows = append(rows, "", theme.Dim.Render("The owner and admins sign in on the console with their YouEye ID password."),
			theme.Dim.Render("Root is locked unless you set a password; it is for emergencies."))
	}
	if m.err != nil {
		rows = append(rows, "", theme.Danger.Render(strings.Join(wrapText(m.err.Error(), proxmoxPanelWidth-2), "\n")))
	}
	rows = append(rows, "", proxmoxKeys("Up/Down move", "Left/Right change", "Enter next", "Esc back"))
	return m.panel(strings.Join(rows, "\n"))
}

func (m proxmoxApplianceModel) reviewView() string {
	const labelWidth = 19
	// row is one labelled line; a long value wraps under the value column, so
	// every entry of the lists below is one screen line.
	row := func(label, value string) []string {
		lines := wrapText(value, proxmoxPanelWidth-2-labelWidth)
		out := []string{theme.Dim.Render(fmt.Sprintf("%-*s", labelWidth, label)) + lines[0]}
		for _, line := range lines[1:] {
			out = append(out, strings.Repeat(" ", labelWidth)+line)
		}
		return out
	}
	var general []string
	add := func(lines ...[]string) {
		for _, l := range lines {
			general = append(general, l...)
		}
	}
	add(
		row("Operation", strings.Title(m.config.Operation)),
		row("VM", fmt.Sprintf("%d · %s", m.config.VMID, m.config.Name)),
		row("Resources", fmt.Sprintf("%d CPU · %d MiB", m.config.CPUCores, m.config.RAMMiB)),
		row("Drive", fmt.Sprintf("%s · %d GiB", m.config.TargetStorage, m.config.TargetDiskGiB)),
		row("Network", fmt.Sprintf("%s · %s", m.config.Bridge, strings.ToUpper(m.config.Network.Mode))),
		row("Release source", releaseProviderLabel(m.config.ReleaseProvider)),
		row("Repository", m.config.RepositoryURL),
		row("Release channel", strings.Title(m.config.Channel)),
	)
	if m.config.ReleaseTag != "" {
		add(row("Release", m.config.ReleaseTag))
	}
	add(
		row("SSH keys", fmt.Sprintf("%d compatible · %d skipped", len(m.keyPreflight.Accepted), m.keyPreflight.RejectedTotal())),
		row("Console access", consoleAccessSummary(m.config.ConsoleAccess)),
	)
	if m.config.TargetDiskGiB < proxmoxLowCapacityGiB {
		general = append(general, theme.Caution.Render(fmt.Sprintf("Low capacity       About %d GiB remains for apps and personal data.", estimatedProxmoxDataGiB(m.config.TargetDiskGiB))))
	}
	// What is on the existing drive always stays in view: it is what the
	// erase confirmation is about.
	var existing []string
	if m.config.Operation == "reinstall" {
		existing = append(existing, "")
		existing = append(existing, row("Drive target", fmt.Sprintf("%s · %d GiB", m.existing.TargetSerial, m.existing.TargetDiskGiB))...)
		existing = append(existing, row("Drive contents", summarizeProxmoxDiskContents(m.existing.TargetContents))...)
		if m.existing.RecordedRelease != "" {
			existing = append(existing, row("Recorded release", m.existing.RecordedRelease)...)
		}
	}
	footer := []string{
		"",
		theme.Danger.Render("The installation drive will be completely erased."),
		theme.Row(m.eraseChoice == 0, "No, go back"),
		theme.Row(m.eraseChoice == 1, "Yes, erase and install"),
	}
	if m.err != nil {
		footer = append(footer, "")
		footer = append(footer, theme.Danger.Render(strings.Join(wrapText(m.err.Error(), proxmoxPanelWidth-2), "\n")))
	}
	footer = append(footer, "", proxmoxKeys("Up/Down choose", "Enter confirm", "Esc back"))
	header := []string{theme.Title.Render(fmt.Sprintf("Review YouEye installation · %d/%d", m.lastConfigPage()+2, m.lastConfigPage()+2)), ""}
	// The frame takes two rows; on a short console the general details give
	// way first, with a line that says so.
	if m.height > 0 {
		fixed := len(header) + len(existing) + lipgloss.Height(strings.Join(footer, "\n"))
		if available := m.height - 2 - fixed; available >= 3 && len(general) > available {
			general = append(general[:available-1], theme.Dim.Render("… more verified details omitted on this short console …"))
		}
	}
	rows := append(append(append(header, general...), existing...), footer...)
	return m.panel(strings.Join(rows, "\n"))
}

// progressView is the installation's progress beside the Tetris well: the
// progress first, the game for the wait. Both fit an 80×24 terminal.
func (m proxmoxApplianceModel) progressView() string {
	pct := theme.StatusBar.Render(fmt.Sprintf("%3d%%", int(m.percent*100)))
	side := []string{
		theme.Title.Render("Installing YouEye"), "",
		theme.Body.Render(m.stage),
		theme.Dim.Render(wrapFixed(m.detail, proxmoxSideWidth, 2)), "",
		m.bar.View() + " " + pct,
		"",
		theme.Dim.Render("You can close this window: the install goes on."),
		theme.Dim.Render("Watch it: " + proxmoxInstallWatchHint(m.followVMID)),
		tetris.Header(), m.game.Stats(), "", m.game.Next(),
	}
	if status := m.game.Status(); status != "" {
		side = append(side, "", status)
	}
	side = append(side, "", theme.Hint.Render(strings.Join(wrapText(tetris.Keys(false), proxmoxSideWidth), "\n")))
	return lipgloss.JoinHorizontal(lipgloss.Top, m.game.Board(), "   ", lipgloss.NewStyle().Width(proxmoxSideWidth).Render(strings.Join(side, "\n")))
}

func (m proxmoxApplianceModel) centeredPanel(title, detail, keys string) string {
	rows := []string{theme.Title.Render(title), "", strings.Join(wrapText(detail, proxmoxPanelWidth-2), "\n")}
	if keys != "" {
		rows = append(rows, "", proxmoxKeys(keys))
	}
	return m.panel(strings.Join(rows, "\n"))
}

// RunProxmoxAppliance launches the appliance host provisioner TUI.
func RunProxmoxAppliance(opts CLIOptions) error {
	program := tea.NewProgram(newProxmoxApplianceModel(opts), tea.WithAltScreen())
	if _, err := program.Run(); err != nil {
		fmt.Fprintf(os.Stderr, "installer error: %v\n", err)
		return err
	}
	return nil
}

// offeredChannels are the channels the chosen release source publishes, in the
// order the channel field cycles through them.
func (m proxmoxApplianceModel) offeredChannels() []string {
	if m.config.ReleaseProvider == defaultApplianceProvider {
		return releasecache.OfficialChannels
	}
	return []string{"stable", "beta", "alpha", "dev"}
}
