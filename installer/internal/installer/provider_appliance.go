package installer

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/releasecache"

	"github.com/youeye-platform/YouEye/appliance/ordering"
)

func installAppliance(cfg installConfig, ch chan<- engineMsg) {
	installApplianceWithRunner(cfg, ch, shellApplianceRunner{})
}

func installApplianceWithRunner(cfg installConfig, ch chan<- engineMsg, runner applianceCommandRunner) {
	if cfg.wifiInterface != "" {
		defer resetLive()
	}
	send(ch, "Checking the installation files", "Making sure the installation files are complete and unchanged", 0.05)
	bundle, err := verifyApplianceBundle(cfg.ApplianceManifestPath)
	if err != nil {
		sendErr(ch, err)
		return
	}
	root := bundle.Assets["system-root"]
	recovery := bundle.Assets["internal-recovery"]
	systemAUKI := bundle.Assets["system-a-uki"]
	systemBUKI := bundle.Assets["system-b-uki"]
	recoveryUKI := bundle.Assets["recovery-uki"]
	rootBytes := root.Manifest.UncompressedSizeBytes
	if rootBytes == 0 {
		rootBytes = root.Manifest.SizeBytes
	}

	input, err := loadApplianceInstallInput(cfg)
	if err != nil {
		sendErr(ch, err)
		return
	}
	if input.ManifestSHA256 != "" && input.ManifestSHA256 != bundle.ManifestSHA256 {
		sendErr(ch, fmt.Errorf("automation seed manifest identity does not match the verified appliance bundle"))
		return
	}
	if input.Operation == "cancel" {
		send(ch, "Installation cancelled", "No drive was changed", 1.0)
		sendDone(ch, "appliance-cancelled")
		return
	}
	_, markerErr := os.Stat(coreSelectionRequiredPath)
	if markerErr != nil && !os.IsNotExist(markerErr) {
		sendErr(ch, markerErr)
		return
	}
	send(ch, "Finding the drive", input.Description, 0.20)
	targetDisk, err := applianceTargetDisk(cfg, input, runner)
	if err != nil {
		sendErr(ch, err)
		return
	}
	journal, journalErr := inspectApplianceInstallJournal(runner, targetDisk)
	resuming := input.Operation == "resume"
	preserving := input.Operation == "preserve-reinstall"
	if resuming {
		if journalErr != nil {
			sendErr(ch, journalErr)
			return
		}
		if journal == nil || !journal.matches(bundle, targetDisk, input.TransactionID) {
			sendErr(ch, fmt.Errorf("resume requires the exact matching transaction, manifest, image, and installation drive"))
			return
		}
		preserving = journal.Operation == "preserve-reinstall"
	}
	if resuming && markerErr == nil {
		input, err = restoreCoreInstallSelection(runner, targetDisk, input, bundle.ManifestSHA256)
		if err != nil {
			sendErr(ch, err)
			return
		}
	}
	if input.ReleaseCacheSHA256 == "" {
		input.Offline, err = readOfflineRelease(cfg.OfflineDir, bundle)
		if err != nil {
			sendErr(ch, err)
			return
		}
	}
	ctx, cancelSelection := context.WithTimeout(context.Background(), 2*time.Minute)
	input, err = prepareCoreInstallInput(ctx, input, bundle, applianceHTTPClient(), markerErr == nil && !cfg.ownScreens)
	cancelSelection()
	if err != nil {
		var mismatch *coreMediaMismatchError
		if !errors.As(err, &mismatch) {
			err = fmt.Errorf("verify complete System selection before disk changes: %w", err)
		}
		sendErr(ch, err)
		return
	}
	// Name what is being installed by its release version (the image's own
	// version is internal and never shown).
	if input.CoreRelease != nil {
		if release, _, decodeErr := decodeCoreAnswer(input.CoreRelease); decodeErr == nil {
			send(ch, "Choosing the release to install", "YouEye "+releasecache.DisplayVersion(release.Version), 0.30)
		}
	}
	allowNonBlank := input.EraseConfirmed || resuming || preserving
	plan, err := planApplianceInstall(targetDisk, applianceArtifactSet{
		RootPayloadBytes: rootBytes,
		ManifestSHA256:   bundle.ManifestSHA256,
		Verified:         true,
		Compatible:       true,
		AllowNonBlank:    allowNonBlank,
	})
	if err != nil {
		sendErr(ch, err)
		return
	}
	send(ch, "Planning the drive layout", plan.TargetDiskPath+": boot, Recovery, System A and B, settings, and data", 0.45)
	if cfg.AppliancePlanOnly {
		send(ch, "Plan-only complete", "No drive was changed", 1.0)
		sendDone(ch, "appliance-plan-only")
		return
	}
	if input.Offline != nil {
		send(ch, "Checking the offline files", "Making sure the files YouEye sets itself up from are complete and unchanged", 0.47)
		if err := verifyOfflineFiles(input.Offline); err != nil {
			sendErr(ch, err)
			return
		}
	}
	answerPath := input.AnswerPath
	if answerPath == "" {
		answerPath, err = writeRuntimeApplianceAnswer(input, targetDisk)
		if err != nil {
			sendErr(ch, err)
			return
		}
		defer os.Remove(answerPath)
	}
	assets := applianceImageAssets{
		Operation:       "erase-install",
		RootPayload:     appliancePayloadFromVerified(root),
		RecoveryPayload: appliancePayloadFromVerified(recovery),
		SystemAUKIPath:  systemAUKI.Path,
		SystemBUKIPath:  systemBUKI.Path,
		RecoveryUKIPath: recoveryUKI.Path,
		ManifestPath:    cfg.ApplianceManifestPath,
		ManifestSHA256:  bundle.ManifestSHA256,
		ImageVersion:    bundle.Manifest.ImageVersion,
		TransactionID:   input.TransactionID,
		Network:         input.Network,
		AnswerPath:      answerPath,
		AuthorizedKeys:  input.AuthorizedKeys,
	}
	if input.Offline != nil {
		assets.OfflineDir = input.Offline.dir
	}
	if cfg.wifiInterface != "" {
		assets.WiFiPath = liveWiFi
	}
	if cfg.ownScreens && input.Network.Mode == "dhcp" && input.Network.AdapterMAC == "" {
		assets.AnyWiredPort = true
		assets.WiredPort = linkedWiredPort()
	}
	if preserving {
		assets.Operation = "preserve-reinstall"
	}
	if preserving && !resuming {
		installed, inspectErr := inspectInstalledApplianceIdentity(runner, targetDisk)
		if inspectErr != nil || installed == nil {
			if inspectErr == nil {
				inspectErr = fmt.Errorf("no installed appliance identity was found")
			}
			sendErr(ch, fmt.Errorf("preserve reinstall preflight: %w", inspectErr))
			return
		}
		if err := ordering.RequireUpgradeIdentity(installed.ImageVersion, bundle.Manifest.ImageVersion); err != nil {
			sendErr(ch, fmt.Errorf("preserve reinstall requires a strictly newer appliance: %w", err))
			return
		}
	}
	var commands []applianceCommand
	if preserving {
		commands, err = appliancePreserveCommandPlan(plan, assets, bundle.Manifest)
	} else {
		commands, err = applianceCommandPlan(plan, assets)
	}
	if err != nil {
		sendErr(ch, err)
		return
	}
	if resuming {
		commands, err = applianceResumeCommandPlan(commands, journal.Stage, plan, assets)
		if err != nil {
			sendErr(ch, err)
			return
		}
		send(ch, "Continuing the interrupted installation", fmt.Sprintf("It had reached \"%s\"; what was written is checked again before it continues", applianceStageWords(journal.Stage).Title), 0.48)
	} else if input.EraseConfirmed && len(nonBlankSignatures(targetDisk.Signatures)) > 0 {
		send(ch, "Starting the installation again", "The drive is erased completely, as you confirmed", 0.48)
	} else if preserving {
		send(ch, "Keeping your settings and data", "Settings, apps and files on this drive stay as they are", 0.48)
	}
	if !resuming {
		currentTarget, err := discoverApplianceTargetDisk(runner, applianceSeed{TargetSerial: input.TargetSerial})
		if err != nil {
			sendErr(ch, fmt.Errorf("re-discover installation drive before writing: %w", err))
			return
		}
		if err := verifyApplianceTargetUnchanged(targetDisk, currentTarget); err != nil {
			sendErr(ch, err)
			return
		}
	}
	if cfg.wifiInterface != "" {
		if err := validateLiveCandidate(cfg, input, bundle); err != nil {
			sendErr(ch, err)
			return
		}
	}
	detail := "Erasing the drive and writing YouEye"
	if preserving {
		detail = "Replacing the system and Recovery; your settings, apps and files stay"
	}
	send(ch, "Installing YouEye", detail, 0.50)
	err = executeApplianceCommands(commands, runner, func(command applianceCommand) {
		words := applianceStageWords(command.Stage)
		ch <- engineMsg{StepName: words.Title, LogLine: words.Detail, Command: applianceCommandLogText(command), Percent: applianceStageProgress(command.Stage)}
	})
	if err != nil {
		sendErr(ch, err)
		return
	}
	complete := "Everything was written and checked"
	if preserving {
		complete = "The system was replaced and checked; your settings, apps and files were kept"
	}
	send(ch, "Install complete", complete, 1.0)
	sendDone(ch, "appliance-installed")
}

type applianceInstallInput struct {
	ReleaseCacheSHA256 string
	CoreRelease        *coreAnswerSelection
	Operation          string
	TransactionID      string
	TargetSerial       string
	EraseConfirmed     bool
	Network            applianceAnswerNetwork
	AuthorizedKeys     []string
	ReleasePolicy      applianceReleasePolicy
	ConsoleAccess      consoleAccessPolicy
	AnswerPath         string
	ManifestSHA256     string
	Description        string
	// Offline: the offline installer's own release (nil for an ordinary
	// installer, or when answer media bring their own files).
	Offline *offlineRelease
}

func loadApplianceInstallInput(cfg installConfig) (applianceInstallInput, error) {
	if cfg.ApplianceAnswerPath != "" {
		raw, err := os.ReadFile(cfg.ApplianceAnswerPath)
		if err != nil {
			return applianceInstallInput{}, fmt.Errorf("read appliance answer: %w", err)
		}
		answer, err := parseApplianceAnswer(raw)
		if err != nil {
			return applianceInstallInput{}, err
		}
		if answer.ReleaseCacheSHA256 != "" {
			raw, err := os.ReadFile(filepath.Join(filepath.Dir(cfg.ApplianceAnswerPath), "release-cache", "index.json"))
			if err != nil {
				return applianceInstallInput{}, err
			}
			digest := sha256.Sum256(raw)
			if hex.EncodeToString(digest[:]) != answer.ReleaseCacheSHA256 {
				return applianceInstallInput{}, fmt.Errorf("answer release cache digest differs")
			}
			cacheRoot := filepath.Join(filepath.Dir(cfg.ApplianceAnswerPath), "release-cache")
			index, err := releasecache.Load(cacheRoot)
			if err != nil {
				return applianceInstallInput{}, err
			}
			for source := range index.Objects {
				f, _, err := releasecache.OpenMedia(cacheRoot, source)
				if err != nil {
					return applianceInstallInput{}, fmt.Errorf("answer cache object rejected before disk changes: %w", err)
				}
				f.Close()
			}
		}
		policy, consoleAccess := answer.ReleasePolicy, answer.ConsoleAccess
		return applianceInstallInput{
			CoreRelease: answer.CoreRelease, ReleaseCacheSHA256: answer.ReleaseCacheSHA256,
			Operation: answer.Operation, TransactionID: answer.TransactionID,
			TargetSerial: answer.TargetSerial, EraseConfirmed: answer.EraseConfirmed,
			Network: answer.Network, ReleasePolicy: policy, ConsoleAccess: consoleAccess,
			AuthorizedKeys: answer.AuthorizedKeys, AnswerPath: cfg.ApplianceAnswerPath,
			Description: "Reading your choices",
		}, nil
	}
	if cfg.ApplianceSeedPath != "" {
		raw, err := os.ReadFile(cfg.ApplianceSeedPath)
		if err != nil {
			return applianceInstallInput{}, fmt.Errorf("read appliance seed: %w", err)
		}
		seed, err := parseApplianceSeed(raw)
		if err != nil {
			return applianceInstallInput{}, err
		}
		transactionID := seed.TransactionID
		if transactionID == "" && (seed.Operation == "install" || seed.Operation == "reinstall") {
			transactionID, err = newApplianceTransactionID()
			if err != nil {
				return applianceInstallInput{}, err
			}
		}
		return applianceInstallInput{
			Operation: seed.Operation, TransactionID: transactionID, TargetSerial: seed.TargetSerial, ManifestSHA256: seed.ManifestSHA256,
			EraseConfirmed: seed.Operation == "reinstall",
			Network:        applianceAnswerNetwork{Mode: "dhcp"}, ReleasePolicy: defaultApplianceReleasePolicy(), ConsoleAccess: defaultConsoleAccessPolicy(),
			Description: "Reading Infra automation seed for rig " + seed.RigID,
		}, nil
	}
	if cfg.ApplianceTargetDisk != "" {
		transactionID, err := newApplianceTransactionID()
		if err != nil {
			return applianceInstallInput{}, err
		}
		return applianceInstallInput{Operation: "install", TransactionID: transactionID, Network: applianceAnswerNetwork{Mode: "dhcp"}, ReleasePolicy: defaultApplianceReleasePolicy(), ConsoleAccess: defaultConsoleAccessPolicy(), Description: "Using an explicitly selected installation drive"}, nil
	}
	return applianceInstallInput{}, fmt.Errorf("install requires --answer, --seed, or an explicitly selected installation drive")
}

func writeRuntimeApplianceAnswer(input applianceInstallInput, target applianceDisk) (string, error) {
	tmp, err := os.CreateTemp("", ".youeye-runtime-answer-*.json")
	if err != nil {
		return "", fmt.Errorf("create protected runtime answer: %w", err)
	}
	path := tmp.Name()
	if err := tmp.Close(); err != nil {
		os.Remove(path)
		return "", fmt.Errorf("close protected runtime answer: %w", err)
	}
	if err := os.Remove(path); err != nil {
		return "", fmt.Errorf("prepare protected runtime answer: %w", err)
	}
	operation := input.Operation
	eraseConfirmed := input.EraseConfirmed
	if operation == "install" || operation == "reinstall" || operation == "resume" {
		operation = "erase-install"
		eraseConfirmed = true
	}
	answer := applianceAnswer{
		Schema: applianceAnswerSchema, Operation: operation, TransactionID: input.TransactionID,
		TargetSerial: target.Serial, EraseConfirmed: eraseConfirmed,
		Network: input.Network, ReleasePolicy: input.ReleasePolicy, ConsoleAccess: input.ConsoleAccess,
		AuthorizedKeys: input.AuthorizedKeys,
	}
	answer.CoreRelease = input.CoreRelease
	if err := writeApplianceAnswerFile(path, answer); err != nil {
		os.Remove(path)
		return "", err
	}
	return path, nil
}

func verifyApplianceTargetUnchanged(selected, current applianceDisk) error {
	if selected.Path != current.Path || !strings.EqualFold(strings.TrimSpace(selected.Serial), strings.TrimSpace(current.Serial)) || selected.SizeBytes != current.SizeBytes {
		return fmt.Errorf("installation drive identity changed after confirmation; no disk was changed")
	}
	if err := validateApplianceTargetDisk("installation drive", current, true); err != nil {
		return fmt.Errorf("installation drive became unsafe after confirmation: %w", err)
	}
	return nil
}

func appliancePayloadFromVerified(asset verifiedApplianceAsset) appliancePayloadAsset {
	sha256 := asset.Manifest.SHA256
	size := asset.Manifest.SizeBytes
	if asset.Manifest.Compression != "" {
		sha256 = asset.Manifest.UncompressedSHA256
		size = asset.Manifest.UncompressedSizeBytes
	}
	return appliancePayloadAsset{
		Path: asset.Path, Compression: asset.Manifest.Compression,
		SHA256: sha256, SizeBytes: size,
	}
}

func applianceTargetDisk(cfg installConfig, input applianceInstallInput, runner applianceCommandRunner) (applianceDisk, error) {
	if cfg.ApplianceTargetDisk != "" || cfg.ApplianceTargetDiskGB > 0 {
		if !cfg.AppliancePlanOnly {
			return applianceDisk{}, fmt.Errorf("an explicit installation-drive path is available only with --plan-only; effectful installs require live serial discovery")
		}
		return applianceDisk{
			Path: cfg.ApplianceTargetDisk, Serial: input.TargetSerial,
			SizeBytes: int64(cfg.ApplianceTargetDiskGB) * applianceGiB,
		}, nil
	}
	return discoverApplianceTargetDisk(runner, applianceSeed{TargetSerial: input.TargetSerial})
}

// applianceCommandLogText is a command as the installer's log shows it. Script
// arguments can carry secrets (SSH keys, password hashes), so they never appear.
func applianceCommandLogText(command applianceCommand) string {
	if command.Name == "sh" || command.Name == "bash" {
		return command.Name + " [redacted script arguments]"
	}
	return command.Name + " " + strings.Join(command.Args, " ")
}

func applianceStageProgress(stage applianceWriteStage) float64 {
	switch stage {
	case stageVerifyInputs:
		return 0.50
	case stagePartitionTarget:
		return 0.56
	case stageFormatState:
		return 0.66
	case stageInitializeJournal:
		return 0.68
	case stagePrepareData:
		return 0.72
	case stageWriteSystemA:
		return 0.78
	case stageWriteSystemB:
		return 0.84
	case stageWriteRecovery:
		return 0.89
	case stageInitializeState:
		return 0.92
	case stageCopyOfflineFiles:
		return 0.93
	case stageInstallBootAssets:
		return 0.95
	case stageActivateSystemBoot:
		return 0.98
	default:
		return 0.99
	}
}
