package installer

type applianceWriteStage string

const (
	stageVerifyInputs       applianceWriteStage = "verify-inputs"
	stagePartitionTarget    applianceWriteStage = "partition-target"
	stageFormatState        applianceWriteStage = "format-state"
	stageInitializeJournal  applianceWriteStage = "initialize-journal"
	stagePrepareData        applianceWriteStage = "prepare-data"
	stageWriteSystemA       applianceWriteStage = "write-system-a"
	stageWriteSystemB       applianceWriteStage = "write-system-b"
	stageWriteRecovery      applianceWriteStage = "write-recovery"
	stageInitializeState    applianceWriteStage = "initialize-state"
	stageCopyOfflineFiles   applianceWriteStage = "copy-offline-files"
	stageInstallBootAssets  applianceWriteStage = "install-boot-assets"
	stageActivateSystemBoot applianceWriteStage = "activate-system-boot"
	stageVerifyInstall      applianceWriteStage = "verify-install"
)

type applianceWriteOperation struct {
	Stage       applianceWriteStage
	Target      string
	Description string
	Destructive bool
}

var applianceInstallStageOrder = []applianceWriteStage{
	stageVerifyInputs,
	stagePartitionTarget,
	stageFormatState,
	stageInitializeJournal,
	stagePrepareData,
	stageWriteSystemA,
	stageWriteSystemB,
	stageWriteRecovery,
	stageInitializeState,
	stageCopyOfflineFiles,
	stageInstallBootAssets,
	stageActivateSystemBoot,
	stageVerifyInstall,
}

func applianceStageIndex(stage applianceWriteStage) int {
	for i, candidate := range applianceInstallStageOrder {
		if candidate == stage {
			return i
		}
	}
	return -1
}

func applianceWriteOperations(plan applianceInstallPlan) []applianceWriteOperation {
	return []applianceWriteOperation{
		{Stage: stageVerifyInputs, Description: "verify seed, manifest digests, compatibility, disk sizing, and confirmation", Destructive: false},
		{Stage: stagePartitionTarget, Target: plan.TargetDiskPath, Description: "create the ESP, Recovery, System A/B, State, and YE-DATA partitions on one GPT drive", Destructive: true},
		{Stage: stageFormatState, Target: "YE-STATE", Description: "format state as ext4", Destructive: true},
		{Stage: stageInitializeJournal, Target: "YE-STATE", Description: "start the durable resumable install journal", Destructive: true},
		{Stage: stagePrepareData, Target: "YE-DATA", Description: "prepare the data partition for the appliance ZFS pool", Destructive: true},
		{Stage: stageWriteSystemA, Target: "YE-SYSTEM-A", Description: "write and verify the current root payload", Destructive: true},
		{Stage: stageWriteSystemB, Target: "YE-SYSTEM-B", Description: "write and verify the inactive root payload", Destructive: true},
		{Stage: stageWriteRecovery, Target: "YE-RECOVERY", Description: "write and verify the internal recovery artifact", Destructive: true},
		{Stage: stageInitializeState, Target: "YE-STATE", Description: "record layout, slot, and persistent identity metadata", Destructive: true},
		{Stage: stageCopyOfflineFiles, Target: "YE-STATE", Description: "copy and verify the offline installer's release files for first deployment (offline installers only)", Destructive: true},
		{Stage: stageInstallBootAssets, Target: "YE-ESP", Description: "install systemd-boot entries and UKIs", Destructive: true},
		{Stage: stageActivateSystemBoot, Target: "firmware", Description: "make System A the boot candidate only after images and state are durable", Destructive: true},
		{Stage: stageVerifyInstall, Description: "read back partition labels, payload hashes, state, and boot entries", Destructive: false},
	}
}

// applianceStageText is what the installing screens show for a stage: a title
// and one line in plain words. Commands never reach the screen; the graphical
// installer writes them only to its log (the serial console).
type applianceStageText struct {
	Title  string
	Detail string
}

var applianceStageTexts = map[applianceWriteStage]applianceStageText{
	stageVerifyInputs:       {"Checking the installation files", "Making sure the installation files are complete and the drive is ready"},
	stagePartitionTarget:    {"Creating partitions", "Dividing the drive into the parts YouEye uses"},
	stageFormatState:        {"Preparing the settings area", "Formatting the part of the drive that keeps this machine's settings"},
	stageInitializeJournal:  {"Starting the installation record", "Keeping a record so that an interrupted installation can continue"},
	stagePrepareData:        {"Preparing the data area", "Making room for your apps and files"},
	stageWriteSystemA:       {"Writing System A", "Copying YouEye to the drive and checking the copy"},
	stageWriteSystemB:       {"Writing System B", "Copying the second system, which keeps updates safe"},
	stageWriteRecovery:      {"Writing Recovery", "Copying the Recovery system, which can repair this machine"},
	stageInitializeState:    {"Saving this machine's settings", "Recording your choices and which system starts first"},
	stageCopyOfflineFiles:   {"Copying the offline files", "Copying the files YouEye sets itself up from without the internet"},
	stageInstallBootAssets:  {"Installing the boot loader", "Setting up how this machine starts YouEye"},
	stageActivateSystemBoot: {"Making YouEye start", "Telling the machine to start YouEye from this drive"},
	stageVerifyInstall:      {"Checking the installation", "Reading back everything that was written"},
}

// applianceStageWords names a stage in words; an unknown stage gets a neutral
// title, never its id.
func applianceStageWords(stage applianceWriteStage) applianceStageText {
	if text, ok := applianceStageTexts[stage]; ok {
		return text
	}
	return applianceStageText{Title: "Installing YouEye", Detail: "Writing to the drive"}
}
