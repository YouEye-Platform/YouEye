package installer

import (
	"flag"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/youeye-platform/YouEye/releasecache"
)

const (
	InstallerVersion             = "0.5.7.0.0.0.1"
	defaultApplianceArtifactRoot = "/run/youeye-appliance/artifacts"
	defaultApplianceManifestPath = defaultApplianceArtifactRoot + "/appliance-manifest.json"
	// defaultApplianceProvider selects the official public repository in the
	// interactive installers; "custom" means a repository URL was entered.
	defaultApplianceProvider = "github"
)

type InstallerMode string

const (
	InstallerModeInstall InstallerMode = "install"
	InstallerModeProxmox InstallerMode = "proxmox"
	InstallerModeNetwork InstallerMode = "network"
	InstallerModeConsole InstallerMode = "console"
	InstallerModeScreen  InstallerMode = "screen"
	InstallerModeServe   InstallerMode = "serve"
)

// CLIOptions covers the two supported installer surfaces: booted media
// and Proxmox provisioning of that exact media. The retired mutable-host and
// Debian-cloud-VM installers are intentionally absent.
type CLIOptions struct {
	Silent  bool
	Yes     bool
	Command string
	Mode    string

	ContainerID   string
	Hostname      string
	NetworkBridge string
	CPUCores      int
	RAMMB         int

	ApplianceSeedPath     string
	ApplianceAnswerPath   string
	ApplianceManifestPath string
	OfflineDir            string
	ApplianceTargetDisk   string
	ApplianceTargetDiskGB int
	AppliancePlanOnly     bool

	ProxmoxOperation          string
	ProxmoxTargetStorage      string
	ProxmoxISOStorage         string
	ProxmoxTargetDiskGB       int
	ProxmoxNetworkMode        string
	ProxmoxAddress            string
	ProxmoxGateway            string
	ProxmoxDNS                string
	ProxmoxImportHostSSHKeys  bool
	ProxmoxSSHKeysPath        string
	ProxmoxEraseConfirmed     bool
	ProxmoxUnitRequestPath    string
	ApplianceChannel          string
	ApplianceServiceSelection string
	ApplianceReleaseTag       string
	DownloadBase              string
	CoreManifestSHA256        string
	ApplianceISOSHA256        string
	ApplianceRepository       string
	ConsoleKind               string
	ConsoleScreenState        bool
	ScreenSave                string
	Listen                    string
}

func ParseOptions(args []string, _ io.Reader, stderr io.Writer) (CLIOptions, error) {
	commandArg := ""
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		commandArg, args = args[0], args[1:]
	}
	repository := envOrDefault("YOUEYE_INSTALLER_REPOSITORY", releasecache.OfficialRepository)
	opts := CLIOptions{
		Mode:                     "auto",
		ProxmoxOperation:         "create",
		ProxmoxTargetDiskGB:      128,
		ProxmoxNetworkMode:       "dhcp",
		ProxmoxImportHostSSHKeys: true,
		ApplianceChannel:         "stable",
		ApplianceRepository:      repository,
	}

	fs := flag.NewFlagSet("youeye-installer", flag.ContinueOnError)
	fs.SetOutput(stderr)
	fs.BoolVar(&opts.Silent, "silent", false, "run without the interactive interface")
	fs.BoolVar(&opts.Yes, "yes", false, "confirm a silent installation")
	fs.StringVar(&opts.Mode, "mode", opts.Mode, "compatibility selector: install or proxmox")
	fs.StringVar(&opts.ContainerID, "vmid", "", "Proxmox VM ID")
	fs.StringVar(&opts.ContainerID, "id", "", "alias for --vmid")
	fs.StringVar(&opts.Hostname, "hostname", "", "Proxmox VM name")
	fs.StringVar(&opts.NetworkBridge, "bridge", "", "Proxmox network bridge")
	fs.IntVar(&opts.CPUCores, "cpu", 0, "CPU cores")
	fs.IntVar(&opts.RAMMB, "memory", 0, "memory in MiB")

	fs.StringVar(&opts.ApplianceSeedPath, "seed", "", "Infra automation seed JSON")
	fs.StringVar(&opts.ApplianceAnswerPath, "answer", "", "installer answer JSON")
	fs.StringVar(&opts.ApplianceManifestPath, "manifest", "", "appliance image manifest JSON")
	fs.StringVar(&opts.OfflineDir, "offline", "", "offline installer bundle folder (default: the live medium's, when present)")
	fs.StringVar(&opts.ApplianceTargetDisk, "target-disk", "", "installation drive path for plan-only validation")
	fs.IntVar(&opts.ApplianceTargetDiskGB, "target-disk-size-gb", 0, "installation drive size in GiB for plan-only validation")
	fs.BoolVar(&opts.AppliancePlanOnly, "plan-only", false, "verify and print the disk plan without writing")

	fs.StringVar(&opts.ProxmoxOperation, "operation", opts.ProxmoxOperation, "Proxmox operation: create or reinstall")
	fs.StringVar(&opts.ProxmoxTargetStorage, "target-storage", "", "Proxmox storage for the installation drive")
	fs.StringVar(&opts.ProxmoxISOStorage, "iso-storage", "", "Proxmox ISO-capable storage")
	fs.IntVar(&opts.ProxmoxTargetDiskGB, "target-disk-gb", opts.ProxmoxTargetDiskGB, "installation drive size in GiB")
	fs.StringVar(&opts.ProxmoxNetworkMode, "network-mode", opts.ProxmoxNetworkMode, "guest network mode: dhcp or static")
	fs.StringVar(&opts.ProxmoxAddress, "address", "", "static guest IPv4 address in CIDR form")
	fs.StringVar(&opts.ProxmoxGateway, "gateway", "", "static guest IPv4 gateway")
	fs.StringVar(&opts.ProxmoxDNS, "dns", "", "static guest IPv4 DNS server")
	fs.BoolVar(&opts.ProxmoxImportHostSSHKeys, "import-host-ssh-keys", opts.ProxmoxImportHostSSHKeys, "import Proxmox root public keys")
	fs.StringVar(&opts.ProxmoxSSHKeysPath, "ssh-keys-file", "", "additional public SSH keys file")
	fs.BoolVar(&opts.ProxmoxEraseConfirmed, "erase-confirmed", false, "confirm destructive reinstall disk erasure")
	fs.StringVar(&opts.ProxmoxUnitRequestPath, "config", "", "internal: the install unit's request file (proxmox --silent --yes)")
	fs.StringVar(&opts.ApplianceChannel, "channel", opts.ApplianceChannel, "release channel the box follows: dev, alpha, beta or stable")
	fs.StringVar(&opts.ApplianceServiceSelection, "service-selection", opts.ApplianceServiceSelection, "first-boot services: current selection or sealed image pins")
	fs.StringVar(&opts.ApplianceReleaseTag, "release-tag", "", "install this exact youeye-v release of the channel (needs --core-manifest-sha256)")
	fs.StringVar(&opts.CoreManifestSHA256, "core-manifest-sha256", "", "core-release.json SHA-256 of --release-tag")
	fs.StringVar(&opts.DownloadBase, "download-base", "", "where --release-tag's files live (the channel index's download_base), when not in the repository")
	fs.StringVar(&opts.ApplianceISOSHA256, "iso-sha256", "", "optional ISO SHA-256 for exact selection")
	fs.StringVar(&opts.ApplianceRepository, "repository", opts.ApplianceRepository, "HTTPS repository URL (default: the official public repository)")
	fs.StringVar(&opts.ConsoleKind, "console-kind", "physical", "local status console kind: physical or serial")
	fs.BoolVar(&opts.ConsoleScreenState, "screen-state", false, "console: print whether the box's screen is on or off, and exit")
	fs.StringVar(&opts.ScreenSave, "save", "", "screen: write what the box's screen shows now to this PNG file, and exit")
	fs.StringVar(&opts.Listen, "listen", defaultServeListen, "serve: loopback address of the graphical installer")

	if err := fs.Parse(args); err != nil {
		return opts, err
	}
	if commandArg == "" && len(fs.Args()) == 1 {
		commandArg = fs.Args()[0]
	} else if len(fs.Args()) > 0 {
		return opts, fmt.Errorf("unexpected installer arguments: %s", strings.Join(fs.Args(), " "))
	}
	if commandArg != "" {
		opts.Command = strings.ToLower(strings.TrimSpace(commandArg))
		switch opts.Command {
		case "install":
			opts.Mode = "install"
		case "proxmox":
			opts.Mode = "proxmox"
		case "network":
			opts.Mode = "network"
		case "console":
			opts.Mode = "console"
		case "screen":
			opts.Mode = "screen"
		case "serve":
			opts.Mode = "serve"
		default:
			return opts, fmt.Errorf("unsupported installer command %q (use install, serve, proxmox, network, console, or screen)", commandArg)
		}
	}
	opts.Mode = strings.ToLower(strings.TrimSpace(opts.Mode))
	opts.ProxmoxOperation = strings.ToLower(strings.TrimSpace(opts.ProxmoxOperation))
	opts.ProxmoxNetworkMode = strings.ToLower(strings.TrimSpace(opts.ProxmoxNetworkMode))
	opts.ApplianceChannel = strings.ToLower(strings.TrimSpace(opts.ApplianceChannel))
	opts.ApplianceReleaseTag = strings.TrimSpace(opts.ApplianceReleaseTag)
	opts.ApplianceISOSHA256 = strings.ToLower(strings.TrimSpace(opts.ApplianceISOSHA256))
	opts.ConsoleKind = strings.ToLower(strings.TrimSpace(opts.ConsoleKind))
	repository, err := releasecache.CanonicalRepository(opts.ApplianceRepository)
	if err != nil {
		return opts, err
	}
	opts.ApplianceRepository = repository
	if !releasecache.ValidChannel(opts.ApplianceChannel) {
		return opts, fmt.Errorf("--channel must be dev, alpha, beta or stable")
	}
	if err := releasecache.CheckSourceChannel(opts.ApplianceRepository, opts.ApplianceChannel); err != nil {
		return opts, err
	}
	if (opts.ApplianceReleaseTag == "") != (opts.CoreManifestSHA256 == "") {
		return opts, fmt.Errorf("--release-tag and --core-manifest-sha256 go together")
	}
	return opts, nil
}

func SelectedInstallerMode(opts CLIOptions) (InstallerMode, error) {
	switch opts.Mode {
	case "install":
		return InstallerModeInstall, nil
	case "proxmox":
		return InstallerModeProxmox, nil
	case "network":
		return InstallerModeNetwork, nil
	case "console":
		if opts.ConsoleKind != "physical" && opts.ConsoleKind != "serial" {
			return "", fmt.Errorf("unsupported console kind %q", opts.ConsoleKind)
		}
		return InstallerModeConsole, nil
	case "screen":
		return InstallerModeScreen, nil
	case "serve":
		return InstallerModeServe, nil
	case "", "auto":
		return "", fmt.Errorf("choose an installer target: youeye-installer install or youeye-installer proxmox")
	case "host", "baremetal", "linux", "vm", "proxmox-vm":
		return "", fmt.Errorf("the mutable-host installer was retired; use the ISO directly or the proxmox command")
	default:
		return "", fmt.Errorf("unsupported --mode %q", opts.Mode)
	}
}

func IsProxmoxMode(opts CLIOptions) bool {
	mode, err := SelectedInstallerMode(opts)
	return err == nil && mode == InstallerModeProxmox
}

func configFromOptions(opts CLIOptions) installConfig {
	cfg := newConfig()
	if opts.ApplianceSeedPath != "" {
		cfg.ApplianceSeedPath = opts.ApplianceSeedPath
	}
	if opts.ApplianceAnswerPath != "" {
		cfg.ApplianceAnswerPath = opts.ApplianceAnswerPath
	}
	if opts.ApplianceManifestPath != "" {
		cfg.ApplianceManifestPath = opts.ApplianceManifestPath
	}
	if opts.OfflineDir != "" {
		cfg.OfflineDir = opts.OfflineDir
	}
	if opts.ApplianceTargetDisk != "" {
		cfg.ApplianceTargetDisk = opts.ApplianceTargetDisk
	}
	if opts.ApplianceTargetDiskGB > 0 {
		cfg.ApplianceTargetDiskGB = opts.ApplianceTargetDiskGB
	}
	cfg.AppliancePlanOnly = opts.AppliancePlanOnly
	return cfg
}

func envOrDefault(name, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(name)); value != "" {
		return value
	}
	return fallback
}

func shellQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'"
}
