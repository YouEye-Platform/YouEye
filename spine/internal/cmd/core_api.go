package cmd

import (
	"context"
	"errors"
	"fmt"

	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/api"
	"github.com/youeye-platform/YouEye/spine/internal/systemupdate"
)

type coreAPIOperations struct{}

func (o coreAPIOperations) Check(ctx context.Context) (api.CoreUpdateCandidate, error) {
	var out api.CoreUpdateCandidate
	runtime, err := installedCoreRuntime()
	if err != nil {
		return out, err
	}
	installed, err := (systemupdate.CoreManager{Root: runtime.Root}).ReadReceipt()
	if err != nil {
		return out, err
	}
	policy, err := currentCoreSelection()
	if err != nil {
		return out, err
	}
	policy = policy.WithInstalled(installed.Release)
	choice, err := systemupdate.ResolveCoreChoice(ctx, runtime.Cache.Client, policy)
	if reinstall, ok := reinstallRequired(err); ok {
		// Nothing to install: the channel's release is installed from its installer (Settings → System says so).
		out.Release, out.ReinstallRequired, out.Message = reinstall.Head, true, reinstallMessage(reinstall)
		return out, nil
	}
	if err != nil {
		return out, err
	}
	release, digest := choice.Release, choice.Digest
	if choice.Stone {
		out.SteppingStone, out.ChannelHead, out.Message = true, choice.Head.Version,
			fmt.Sprintf("%s is a stepping stone: the channel's %s can't be installed from %s yet (%s)", releasecache.DisplayVersion(release.Version), releasecache.DisplayVersion(choice.Head.Version), releasecache.DisplayVersion(installed.Release.Version), choice.HeadRefused)
	}
	out.Release, out.ManifestSHA256 = release, digest
	out.PostgresMove = systemupdate.CoreRequestMovesPostgres(installed, release, digest)
	if err := systemupdate.RefuseDowngrade(policy.Channel, installed.Release, release); err != nil {
		// The message is shown in Settings → System: versions as screens show them ("0.7").
		out.Behind, out.Message = true, releasecache.DisplayVersionsIn(err.Error())
		return out, nil
	}
	for _, role := range []string{"appliance", "system-root", "system-a-uki", "system-b-uki", "system-updater", "internal-recovery", "recovery-uki"} {
		before, after := "", ""
		for _, m := range installed.Release.Members {
			if m.Role == role {
				before = m.Artifact.SHA256
			}
		}
		for _, m := range release.Members {
			if m.Role == role {
				after = m.Artifact.SHA256
			}
		}
		if before != after {
			out.RestartRequired = true
		}
	}
	return out, nil
}
func (o coreAPIOperations) Submit(ctx context.Context, action string, request api.CoreUpdateRequest) (api.CoreUpdateActionResult, error) {
	var out api.CoreUpdateActionResult
	runtime, err := installedCoreRuntime()
	if err != nil {
		return out, err
	}
	m := systemupdate.CoreManager{Root: runtime.Root, Executor: runtime.Executor()}
	var j systemupdate.CoreJournal
	if action == "stage" {
		j, err = prepareCoreRequest(ctx, m, request.RequestID, request.ManifestSHA256)
	} else {
		j, err = m.Read()
		if err == nil && (j.RequestID != request.RequestID || j.ManifestSHA256 != request.ManifestSHA256) {
			err = fmt.Errorf("exact current request required")
		}
	}
	if err != nil {
		return out, err
	}
	switch action {
	case "stage", "resume":
	case "activate":
		j, err = m.RequestActivation(ctx, request.RequestID, request.ManifestSHA256)
	case "recover":
		j, err = m.Recover(ctx, request.RequestID)
	case "cancel":
		j, err = m.Cancel(ctx, request.RequestID)
	default:
		return out, fmt.Errorf("unsupported core action")
	}
	if err != nil {
		return out, err
	}
	out = api.CoreUpdateActionResult{RequestID: j.RequestID, ManifestSHA256: j.ManifestSHA256, Phase: j.Phase, Control: systemupdate.CoreControlObservation{RequestID: j.RequestID, CommandID: request.CommandID, State: "settled"}}
	if j.Phase == "cancelled" {
		runtime.Runner.ResetFailedUnits(ctx, j)
		return out, nil
	}
	current, err := m.Read()
	if err != nil {
		return out, err
	}
	if current.RequestID != j.RequestID {
		out.Control.State = "retained"
		return out, nil
	}
	runner := systemupdate.CoreControlRunner{Root: runtime.Root, Executable: runtime.Runner.Executable}
	out.Control, err = runner.Start(ctx, request.RequestID, request.CommandID)
	return out, err
}

// reinstallRequired is the channel's refusal of a release this box can only reach by a reinstall.
func reinstallRequired(err error) (*releasecache.ReinstallError, bool) {
	var reinstall *releasecache.ReinstallError
	return reinstall, errors.As(err, &reinstall)
}

// reinstallMessage says it in screen words: versions as screens show them ("0.8").
func reinstallMessage(e *releasecache.ReinstallError) string {
	return fmt.Sprintf("YouEye %s needs a reinstall: it can't be installed as an update from %s. Make a backup of the whole box, "+
		"install %s from its installer, then restore the backup.", releasecache.DisplayVersion(e.Head.Version),
		releasecache.DisplayVersion(e.Installed), releasecache.DisplayVersion(e.Head.Version))
}
