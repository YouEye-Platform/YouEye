package installer

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
)

type applianceLSBLKReport struct {
	BlockDevices []applianceLSBLKDevice `json:"blockdevices"`
}

type applianceLSBLKDevice struct {
	Name        string                 `json:"name"`
	Path        string                 `json:"path"`
	Type        string                 `json:"type"`
	Size        json.Number            `json:"size"`
	Model       string                 `json:"model"`
	Serial      string                 `json:"serial"`
	Removable   bool                   `json:"rm"`
	ReadOnly    bool                   `json:"ro"`
	Mountpoints []string               `json:"mountpoints"`
	FSType      string                 `json:"fstype"`
	Label       string                 `json:"label"`
	Children    []applianceLSBLKDevice `json:"children"`
}

func discoverApplianceTargetDisk(runner applianceCommandRunner, seed applianceSeed) (applianceDisk, error) {
	targetSerial := strings.TrimSpace(seed.TargetSerial)
	if targetSerial == "" {
		return applianceDisk{}, fmt.Errorf("appliance seed requires target_serial for automatic disk discovery")
	}
	disks, err := discoverApplianceDisks(runner)
	if err != nil {
		return applianceDisk{}, err
	}
	return selectApplianceDiskBySerial(disks, targetSerial, "installation")
}

func discoverApplianceDisks(runner applianceCommandRunner) ([]applianceDisk, error) {
	out, err := runner.Run("lsblk", "--json", "--bytes", "--output", "NAME,PATH,TYPE,SIZE,MODEL,SERIAL,RM,RO,MOUNTPOINTS,FSTYPE,LABEL")
	if err != nil {
		return nil, fmt.Errorf("discover appliance disks: %w", err)
	}
	disks, err := parseApplianceLSBLK(out)
	if err != nil {
		return nil, err
	}
	if len(disks) == 0 {
		return nil, fmt.Errorf("no disk devices were discovered")
	}
	return disks, nil
}

func parseApplianceLSBLK(raw string) ([]applianceDisk, error) {
	var report applianceLSBLKReport
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&report); err != nil {
		return nil, fmt.Errorf("decode lsblk appliance inventory: %w", err)
	}
	var disks []applianceDisk
	for _, node := range report.BlockDevices {
		if strings.TrimSpace(node.Type) != "disk" {
			continue
		}
		if applianceNodeIsInstallerMedia(node) {
			continue
		}
		size, err := node.Size.Int64()
		if err != nil {
			return nil, fmt.Errorf("decode lsblk size for %s: %w", node.Path, err)
		}
		disk := applianceDisk{
			Path:           strings.TrimSpace(node.Path),
			Model:          strings.TrimSpace(node.Model),
			Serial:         strings.TrimSpace(node.Serial),
			SizeBytes:      size,
			Removable:      node.Removable,
			ReadOnly:       node.ReadOnly,
			Mounted:        applianceNodeMounted(node),
			HasHolders:     applianceNodeHasHolders(node),
			InstallerMedia: false,
			Signatures:     applianceNodeSignatures(node),
		}
		disks = append(disks, disk)
	}
	return disks, nil
}

func applianceNodeIsInstallerMedia(node applianceLSBLKDevice) bool {
	for _, mountpoint := range node.Mountpoints {
		mountpoint = strings.TrimSpace(mountpoint)
		if mountpoint == "/run/live/medium" || mountpoint == "/lib/live/mount/medium" {
			return true
		}
	}
	for _, child := range node.Children {
		if applianceNodeIsInstallerMedia(child) {
			return true
		}
	}
	return false
}

func selectApplianceDiskBySerial(disks []applianceDisk, serial, role string) (applianceDisk, error) {
	var matches []applianceDisk
	for _, disk := range disks {
		if strings.EqualFold(strings.TrimSpace(disk.Serial), strings.TrimSpace(serial)) {
			matches = append(matches, disk)
		}
	}
	if len(matches) == 0 {
		return applianceDisk{}, fmt.Errorf("no %s disk with serial %q was found", role, serial)
	}
	if len(matches) > 1 {
		return applianceDisk{}, fmt.Errorf("multiple %s disks with serial %q were found", role, serial)
	}
	return matches[0], nil
}

func applianceNodeMounted(node applianceLSBLKDevice) bool {
	for _, mountpoint := range node.Mountpoints {
		if strings.TrimSpace(mountpoint) != "" {
			return true
		}
	}
	for _, child := range node.Children {
		if applianceNodeMounted(child) {
			return true
		}
	}
	return false
}

func applianceNodeHasHolders(node applianceLSBLKDevice) bool {
	for _, child := range node.Children {
		if child.Type != "" && child.Type != "part" {
			return true
		}
		if applianceNodeHasHolders(child) {
			return true
		}
	}
	return false
}

func applianceNodeSignatures(node applianceLSBLKDevice) []string {
	var signatures []string
	if value := strings.TrimSpace(node.FSType); value != "" {
		signatures = append(signatures, "fstype:"+value)
	}
	if value := strings.TrimSpace(node.Label); value != "" {
		signatures = append(signatures, "label:"+value)
	}
	for _, child := range node.Children {
		if child.Type == "part" {
			label := strings.TrimSpace(child.Label)
			if label == "" {
				label = strings.TrimSpace(child.Name)
			}
			if label == "" {
				label = strconv.Itoa(len(signatures) + 1)
			}
			signatures = append(signatures, "partition:"+label)
		}
		signatures = append(signatures, applianceNodeSignatures(child)...)
	}
	return signatures
}

// youeyePartitionLabels are the labels YouEye's installer gives its own
// partitions and file systems.
var youeyePartitionLabels = map[string]bool{
	"YE-ESP": true, "YE-RECOVERY": true, "YE-SYSTEM-A": true, "YE-SYSTEM-B": true, "YE-STATE": true, "YE-DATA": true,
}

// describeDiskContents says in words what is on a drive, for the drive cards
// only. It reads the signatures applianceNodeSignatures builds, in their order:
// the drive's own file system and label, then for each partition
// "partition:<name>" followed by that partition's file system and label. The
// blank-disk checks keep using the signatures themselves. A drive with any
// signature gets at least one phrase, so "not empty" stays visible.
func describeDiskContents(signatures []string) []string {
	type part struct{ fsType, label string }
	parts := []part{{}}
	partitions := 0
	for _, signature := range signatures {
		kind, value, _ := strings.Cut(strings.TrimSpace(signature), ":")
		value = strings.TrimSpace(value)
		current := &parts[len(parts)-1]
		switch kind {
		case "partition":
			partitions++
			parts = append(parts, part{})
		case "fstype":
			if current.fsType == "" {
				current.fsType = value
			}
		case "label":
			if current.label == "" {
				current.label = value
			}
		}
	}
	var phrases []string
	seen := map[string]bool{}
	add := func(phrase string) {
		if phrase != "" && !seen[phrase] {
			seen[phrase] = true
			phrases = append(phrases, phrase)
		}
	}
	youeye := false
	for _, p := range parts {
		if youeyePartitionLabels[strings.ToUpper(p.label)] {
			youeye = true
		}
	}
	if youeye {
		// Its partitions and file systems are YouEye's own: one phrase says it all.
		add("a YouEye installation")
	} else {
		for _, p := range parts {
			phrase := describeFileSystem(p.fsType)
			if p.label != "" {
				if phrase == "" {
					phrase = "a file system"
				}
				phrase += ` labelled "` + p.label + `"`
			}
			add(phrase)
		}
		switch {
		case partitions == 1:
			add("1 partition")
		case partitions > 1:
			add(strconv.Itoa(partitions) + " partitions")
		}
	}
	if len(phrases) == 0 && len(nonBlankSignatures(signatures)) > 0 {
		add("data of an unknown kind")
	}
	return phrases
}

// describeFileSystem names a file system type (lsblk FSTYPE) in words.
func describeFileSystem(fsType string) string {
	switch value := strings.ToLower(strings.TrimSpace(fsType)); value {
	case "":
		return ""
	case "ntfs":
		return "Windows (NTFS)"
	case "bitlocker":
		return "Windows, encrypted (BitLocker)"
	case "vfat", "msdos", "fat", "fat12", "fat16", "fat32":
		return "a FAT file system"
	case "exfat":
		return "an exFAT file system"
	case "ext2", "ext3", "ext4", "xfs", "btrfs", "f2fs", "jfs", "reiserfs":
		return "a Linux file system (" + value + ")"
	case "swap":
		return "Linux swap space"
	case "zfs_member":
		return "a ZFS pool"
	case "lvm2_member":
		return "Linux volumes (LVM)"
	case "linux_raid_member":
		return "part of a Linux RAID"
	case "crypto_luks":
		return "an encrypted volume (LUKS)"
	case "apfs", "hfs", "hfsplus":
		return "a Mac file system (" + value + ")"
	case "iso9660", "udf":
		return "a disc image (" + value + ")"
	default:
		return "a " + value + " file system"
	}
}
