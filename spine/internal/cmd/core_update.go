package cmd

import (
	"context"
	"fmt"
	"path/filepath"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/appliance"
	"github.com/youeye-platform/YouEye/spine/internal/corepart"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
	"github.com/youeye-platform/YouEye/spine/internal/util"
)

var coreUpdatePolicyPath string
var coreUpdateCmd = &cobra.Command{Use: "core", Short: "Manage one complete YouEye System release"}
var coreInitializeCmd = &cobra.Command{
	Use: "initialize", Hidden: true, Short: "Record the exact fresh installed release after native health verification",
	RunE: func(cmd *cobra.Command, args []string) error {
		return initializeInstalledCore(cmd.Context(), coreUpdatePolicyPath)
	},
}

func init() {
	coreInitializeCmd.Flags().StringVar(&coreUpdatePolicyPath, "policy", filepath.Join(systemupdate.CoreBootstrapPath, "release-policy.json"), "protected first-boot release policy")
	coreUpdateCmd.AddCommand(coreInitializeCmd)
	updateCmd.AddCommand(coreUpdateCmd)
}

func installedCoreMachine() (systemupdate.CoreMachineIdentity, error) {
	s, err := appliance.LoadState(appliance.StatePath)
	if err != nil {
		return systemupdate.CoreMachineIdentity{}, err
	}
	i := systemupdate.CoreMachineIdentity{InstallIDRef: s.InstallIDRef, DeviceIDRef: s.DeviceIDRef, ParentDiskID: s.ParentDiskID, StatePartUUID: s.StatePartUUID, DataPartUUID: s.DataPartUUID}
	return i, i.Validate()
}

func initializeInstalledCore(ctx context.Context, policyPath string) error {
	policy, err := systemupdate.LoadReleasePolicy(policyPath)
	if err != nil {
		return err
	}
	if policy.CoreManifestSHA256 == "" {
		return fmt.Errorf("fresh core initialization requires an installed new-format selection")
	}
	root := filepath.Dir(policyPath)
	selection, _, _, err := systemupdate.ReadAcceptedCoreSelection(root)
	if err != nil {
		return err
	}
	m := systemupdate.CoreManager{Root: systemupdate.CoreStatePath}
	receipt, err := m.Initialize(ctx, selection, policy.CoreManifestSHA256,
		func(ctx context.Context, release releasecache.CoreRelease) (systemupdate.CoreMachineIdentity, string, error) {
			if err := ctx.Err(); err != nil {
				return systemupdate.CoreMachineIdentity{}, "", err
			}
			if _, err := systemupdate.VerifyCoreInstalledMedia(policy, root, appliance.ManifestPath,
				"/var/lib/youeye-state/installer/appliance-manifest.json"); err != nil {
				return systemupdate.CoreMachineIdentity{}, "", err
			}
			health := collectApplianceHealth("operational")
			if health.ExitCode != healthExitHealthy {
				return systemupdate.CoreMachineIdentity{}, "", fmt.Errorf("fresh core has not passed native operational and exact payload health")
			}
			hostIP, err := util.ReadStoredHostIP()
			if err != nil || hostIP == "" {
				return systemupdate.CoreMachineIdentity{}, "", fmt.Errorf("fresh deployment has no verified host identity")
			}
			if err := verifyDeploymentCompletion(hostIP); err != nil {
				return systemupdate.CoreMachineIdentity{}, "", err
			}
			if err := verifyFreshCorePayloads(ctx, m, selection); err != nil {
				return systemupdate.CoreMachineIdentity{}, "", err
			}
			machine, err := installedCoreMachine()
			return machine, "fresh-media/exact-service-membership/installed-images/operational-health/bridge-and-cli-binding", err
		})
	if err != nil {
		return err
	}
	fmt.Printf("Recorded installed YouEye %s (%s)\n", receipt.Release.Version, receipt.ManifestSHA256)
	return nil
}

// verifyFreshCorePayloads checks that first deploy made the core containers from the images of the release this
// box records as installed: the Control Panel and YouEye ID from the cp file, the dashboard from the ui file.
func verifyFreshCorePayloads(ctx context.Context, m systemupdate.CoreManager, selection systemupdate.CoreHostSelection) error {
	cache := systemupdate.CoreArtifactCache{Root: "/var/lib/youeye/cache/core-update"}
	release, _, err := cache.StageFreshServices(ctx, selection)
	if err != nil {
		return fmt.Errorf("retain fresh service verification inputs: %w", err)
	}
	return verifyFreshCoreContainers(ctx, coreHostParts(), release)
}

// verifyFreshCoreContainers compares each core container's image with the one its release file holds. A fresh
// install: first deploy made these containers moments ago, so another image refuses the installation.
func verifyFreshCoreContainers(ctx context.Context, parts corepart.Parts, release releasecache.CoreRelease) error {
	check := systemupdate.NativeCoreCheckpoint{Parts: parts}
	for _, member := range release.Members {
		if member.Role != "cp" && member.Role != "ui" {
			continue
		}
		names := []string{corepart.Control, corepart.Identity}
		if member.Role == "ui" {
			names = []string{corepart.UI}
		}
		for _, name := range names {
			if _, err := check.VerifyCoreContainerImage(ctx, name, member.Artifact.SHA256, systemupdate.CorePayloadStrict); err != nil {
				return fmt.Errorf("verify installed %s: %w", name, err)
			}
		}
	}
	return nil
}
