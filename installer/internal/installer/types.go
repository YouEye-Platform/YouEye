package installer

// installConfig is the booted installer-media execution contract. Proxmox
// provisioning has its own host-side config because it never writes a guest
// disk directly; both paths converge on the same ISO and manifest.
type installConfig struct {
	wifiInterface string
	// ownScreens: the owner chose this installation on the installer's own
	// screens. It names no release (the first start chooses it), and when no
	// port was chosen the box uses whichever wired port has the cable.
	ownScreens            bool
	ApplianceSeedPath     string
	ApplianceAnswerPath   string
	ApplianceManifestPath string
	// OfflineDir: the offline installer's bundle folder; nothing there is an
	// ordinary installer.
	OfflineDir            string
	ApplianceTargetDisk   string
	ApplianceTargetDiskGB int
	AppliancePlanOnly     bool

	ResultIP string
}

func newConfig() installConfig {
	return installConfig{
		ApplianceManifestPath: defaultApplianceManifestPath,
		OfflineDir:            defaultOfflineDir,
	}
}
