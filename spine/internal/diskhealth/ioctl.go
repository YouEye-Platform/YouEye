package diskhealth

import (
	"fmt"
	"os"
	"runtime"
	"unsafe"

	"golang.org/x/sys/unix"
)

// nvmePassthruCmd is struct nvme_passthru_cmd (linux/nvme_ioctl.h), 72 bytes.
type nvmePassthruCmd struct {
	Opcode      uint8
	Flags       uint8
	Rsvd1       uint16
	NSID        uint32
	Cdw2        uint32
	Cdw3        uint32
	Metadata    uint64
	Addr        uint64
	MetadataLen uint32
	DataLen     uint32
	Cdw10       uint32
	Cdw11       uint32
	Cdw12       uint32
	Cdw13       uint32
	Cdw14       uint32
	Cdw15       uint32
	TimeoutMs   uint32
	Result      uint32
}

const (
	nvmeIoctlAdminCmd = 0xC0484E41 // _IOWR('N', 0x41, struct nvme_admin_cmd)
	nvmeAdminGetLog   = 0x02
	nvmeLogSmart      = 0x02
	sgIO              = 0x2285
	sgDxferNone       = -1
	sgDxferFromDev    = -3
	ioTimeoutMs       = 10000
)

func openDevice(device string) (*os.File, error) {
	return os.OpenFile(device, os.O_RDONLY|unix.O_NONBLOCK, 0)
}

// readNVMeHealthLog sends Get Log Page (02h, SMART / Health Information, 512 bytes, every namespace).
func readNVMeHealthLog(device string) ([]byte, error) {
	f, err := openDevice(device)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	buf := make([]byte, nvmeHealthLogSize)
	cmd := nvmePassthruCmd{
		Opcode: nvmeAdminGetLog, NSID: 0xFFFFFFFF, Addr: uint64(uintptr(unsafe.Pointer(&buf[0]))), DataLen: nvmeHealthLogSize,
		Cdw10: uint32(nvmeHealthLogSize/4-1)<<16 | nvmeLogSmart, TimeoutMs: ioTimeoutMs,
	}
	status, err := nvmeAdminCommand(f.Fd(), &cmd)
	runtime.KeepAlive(buf)
	if err != nil {
		return nil, fmt.Errorf("NVMe Get Log Page: %w", err)
	}
	if status != 0 {
		// The controller refused or failed the command: the buffer holds nothing to read.
		return nil, fmt.Errorf("NVMe Get Log Page: the controller answered status %#x: %w", status, ErrDiskAnswered)
	}
	return buf, nil
}

// nvmeAdminCommand sends an NVMe admin command (tests replace it). The ioctl returns the controller's completion
// status as its value, with no errno (Linux nvme_user_cmd: 0 is success; cmd.Result is only the completion's
// dword 0); errno is set when the command could not be sent at all.
var nvmeAdminCommand = func(fd uintptr, cmd *nvmePassthruCmd) (uintptr, error) {
	status, _, errno := unix.Syscall(unix.SYS_IOCTL, fd, nvmeIoctlAdminCmd, uintptr(unsafe.Pointer(cmd)))
	if errno != 0 {
		return 0, errno
	}
	return status, nil
}

// sgIOHdr is struct sg_io_hdr (scsi/sg.h) on 64-bit Linux, 88 bytes.
type sgIOHdr struct {
	InterfaceID    int32
	DxferDirection int32
	CmdLen         uint8
	MxSbLen        uint8
	IovecCount     uint16
	DxferLen       uint32
	Dxferp         uintptr
	Cmdp           uintptr
	Sbp            uintptr
	Timeout        uint32
	Flags          uint32
	PackID         int32
	_              [4]byte
	UsrPtr         uintptr
	Status         uint8
	MaskedStatus   uint8
	MsgStatus      uint8
	SbLenWr        uint8
	HostStatus     uint16
	DriverStatus   uint16
	Resid          int32
	Duration       uint32
	Info           uint32
	_              [4]byte
}

// sgCommand sends one CDB; data is nil for a non-data command. It returns the sense data the device wrote.
func sgCommand(f *os.File, cdb, data []byte) ([]byte, error) {
	sense := make([]byte, 64)
	hdr := sgIOHdr{
		InterfaceID: 'S', DxferDirection: sgDxferNone, CmdLen: uint8(len(cdb)), MxSbLen: uint8(len(sense)),
		Cmdp: uintptr(unsafe.Pointer(&cdb[0])), Sbp: uintptr(unsafe.Pointer(&sense[0])), Timeout: ioTimeoutMs,
	}
	if len(data) > 0 {
		hdr.DxferDirection, hdr.DxferLen, hdr.Dxferp = sgDxferFromDev, uint32(len(data)), uintptr(unsafe.Pointer(&data[0]))
	}
	_, _, errno := unix.Syscall(unix.SYS_IOCTL, f.Fd(), sgIO, uintptr(unsafe.Pointer(&hdr)))
	runtime.KeepAlive(cdb)
	runtime.KeepAlive(data)
	runtime.KeepAlive(sense)
	if errno != 0 {
		return nil, fmt.Errorf("SG_IO: %w", errno)
	}
	sense = sense[:hdr.SbLenWr]
	if hdr.HostStatus != 0 || (hdr.DriverStatus&0x0F) != 0 && (hdr.DriverStatus&0x0F) != 0x08 {
		return sense, fmt.Errorf("SG_IO: host status %#x, driver status %#x", hdr.HostStatus, hdr.DriverStatus)
	}
	return sense, nil
}

// senseRefused: the device answered with sense data that is not an ATA register return (an ILLEGAL REQUEST from a
// disk or bridge that does not do ATA pass-through, for example).
func senseRefused(sense []byte) error {
	if len(sense) == 0 {
		return nil
	}
	var key, asc, ascq byte
	switch sense[0] & 0x7F {
	case 0x72, 0x73:
		if len(sense) > 3 {
			key, asc, ascq = sense[1]&0x0F, sense[2], sense[3]
		}
	case 0x70, 0x71:
		if len(sense) > 13 {
			key, asc, ascq = sense[2]&0x0F, sense[12], sense[13]
		}
	default:
		return nil
	}
	// RECOVERED ERROR with ATA PASS-THROUGH INFORMATION AVAILABLE (00h/1Dh) is the normal ck_cond answer.
	if key == 0 || (key == 1 && asc == 0x00 && ascq == 0x1D) {
		return nil
	}
	return fmt.Errorf("the device refused ATA pass-through (sense key %#x, %#02x/%#02x)", key, asc, ascq)
}

// readATASmart sends SMART READ DATA, READ THRESHOLDS and RETURN STATUS through ATA PASS-THROUGH(16).
func readATASmart(device string) (ATASmartRaw, error) {
	f, err := openDevice(device)
	if err != nil {
		return ATASmartRaw{}, err
	}
	defer f.Close()
	var out ATASmartRaw
	out.Data = make([]byte, ataSmartSize)
	sense, err := sgCommand(f, ataPassThrough16(0xD0, true), out.Data)
	if err == nil {
		err = senseRefused(sense)
	}
	if err != nil {
		return ATASmartRaw{}, err
	}
	thresholds := make([]byte, ataSmartSize)
	if sense, err := sgCommand(f, ataPassThrough16(0xD1, true), thresholds); err == nil && senseRefused(sense) == nil {
		out.Thresholds = thresholds
	}
	if sense, err := sgCommand(f, ataPassThrough16(0xDA, false), nil); err == nil {
		out.StatusKnown, out.Failing = ataReturnStatus(sense)
	}
	return out, nil
}
