package diskhealth

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// LiveHost reads the running machine's disks.
func LiveHost() Host {
	return Host{SysRoot: "/sys", DevRoot: "/dev", EvalSymlinks: filepath.EvalSymlinks, NVMeHealthLog: readNVMeHealthLog, ATASmart: readATASmart}
}

// wholeDisk names the disk a vdev lives on (sda for /dev/disk/by-partuuid/… → /dev/sda6, nvme0n1 for nvme0n1p3).
func (h Host) wholeDisk(vdevPath string) (string, error) {
	if vdevPath == "" {
		return "", fmt.Errorf("the vdev has no device path")
	}
	node, err := h.EvalSymlinks(vdevPath)
	if err != nil {
		return "", err
	}
	base := filepath.Base(node)
	sys := filepath.Join(h.SysRoot, "class", "block", base)
	target, err := filepath.EvalSymlinks(sys)
	if err != nil {
		return "", fmt.Errorf("%s has no block device entry: %w", base, err)
	}
	if _, err := os.Stat(filepath.Join(target, "partition")); err == nil {
		return filepath.Base(filepath.Dir(target)), nil
	}
	return base, nil
}

func (h Host) sysValue(name string, parts ...string) string {
	raw, err := os.ReadFile(filepath.Join(append([]string{h.SysRoot, "class", "block", name}, parts...)...))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

// readDisk identifies a whole disk and reads its health.
func (h Host) readDisk(name string) Disk {
	disk := Disk{Device: filepath.Join(h.DevRoot, name), Name: name, Kind: "other", Level: LevelOK, Reasons: []Reason{}}
	if sectors, err := strconv.ParseUint(h.sysValue(name, "size"), 10, 64); err == nil {
		disk.SizeBytes = sectors * 512
	}
	switch {
	case strings.HasPrefix(name, "nvme"):
		disk.Kind = "nvme"
		// device is the controller: model, serial and firmware are its attributes.
		disk.Model, disk.Serial, disk.Firmware = h.sysValue(name, "device", "model"), h.sysValue(name, "device", "serial"), h.sysValue(name, "device", "firmware_rev")
		page, err := h.NVMeHealthLog(disk.Device)
		if errors.Is(err, ErrDiskAnswered) {
			disk.NotReadable, disk.NotReadableDetail = "read-failed", err.Error()
			return disk
		}
		if err != nil {
			disk.NotReadable, disk.NotReadableDetail = "pass-through-refused", err.Error()
			return disk
		}
		log, err := ParseNVMeHealthLog(page)
		if err != nil {
			disk.NotReadable, disk.NotReadableDetail = "pass-through-refused", err.Error()
			return disk
		}
		disk.Readable = true
		log.apply(&disk)
	case strings.HasPrefix(name, "sd"):
		vendor, model := h.sysValue(name, "device", "vendor"), h.sysValue(name, "device", "model")
		disk.Model = strings.TrimSpace(strings.TrimPrefix(vendor+" "+model, "ATA "))
		disk.Firmware = h.sysValue(name, "device", "rev")
		raw, err := h.ATASmart(disk.Device)
		if err != nil {
			disk.NotReadable, disk.NotReadableDetail = "pass-through-refused", err.Error()
			return disk
		}
		smart, err := ParseATASmart(raw)
		if err != nil {
			disk.NotReadable, disk.NotReadableDetail = "pass-through-refused", err.Error()
			return disk
		}
		disk.Kind, disk.Readable = "ata", true
		smart.apply(&disk)
	case strings.HasPrefix(name, "vd"), strings.HasPrefix(name, "xvd"):
		disk.NotReadable = "virtual"
	default:
		disk.NotReadable = "unsupported"
	}
	return disk
}

func (d *Disk) add(r Reason) {
	d.Reasons = append(d.Reasons, r)
	d.Level = Worse(d.Level, r.Level)
}
