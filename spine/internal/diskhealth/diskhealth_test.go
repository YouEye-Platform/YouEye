package diskhealth

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/storage"
)

var clock = time.Unix(1796259370, 0).UTC()

// nvmeLog is a healthy drive's log page 02h (40 °C, 100 % spare, threshold 10 %, 3 % used, 1200 hours) changed by
// mod.
func nvmeLog(mod func(b []byte)) []byte {
	b := make([]byte, 512)
	binary.LittleEndian.PutUint16(b[1:3], 313)
	b[3], b[4], b[5] = 100, 10, 3
	binary.LittleEndian.PutUint64(b[48:], 2_000_000)
	binary.LittleEndian.PutUint64(b[128:], 1200)
	binary.LittleEndian.PutUint64(b[144:], 17)
	binary.LittleEndian.PutUint64(b[176:], 40)
	if mod != nil {
		mod(b)
	}
	return b
}

func reasonCodes(d Disk) string {
	var codes []string
	for _, r := range d.Reasons {
		codes = append(codes, r.Code)
	}
	return strings.Join(codes, ",")
}

func TestNVMeHealthLogLevels(t *testing.T) {
	for _, tc := range []struct {
		name  string
		mod   func(b []byte)
		level string
		codes string
	}{
		{"healthy", nil, LevelOK, ""},
		{"92 % used", func(b []byte) { b[5] = 92 }, LevelWarning, "wear_high"},
		{"104 % used", func(b []byte) { b[5] = 104 }, LevelError, "worn_out"},
		{"spare below threshold", func(b []byte) { b[3] = 8 }, LevelCritical, "spare_low"},
		{"spare bit", func(b []byte) { b[0] = nvmeWarnSpare; b[3] = 9 }, LevelCritical, "spare_low"},
		{"media errors", func(b []byte) { binary.LittleEndian.PutUint64(b[160:], 3) }, LevelWarning, "media_errors"},
		{"temperature bit", func(b []byte) { b[0] = nvmeWarnTemperature; binary.LittleEndian.PutUint16(b[1:3], 358) }, LevelWarning, "temperature"},
		{"read only and reliability", func(b []byte) { b[0] = nvmeWarnReliability | nvmeWarnReadOnly }, LevelCritical, "reliability_degraded,read_only"},
		{"backup failed", func(b []byte) { b[0] = nvmeWarnBackup }, LevelWarning, "backup_failed"},
	} {
		log, err := ParseNVMeHealthLog(nvmeLog(tc.mod))
		if err != nil {
			t.Fatal(err)
		}
		d := Disk{Level: LevelOK, Reasons: []Reason{}}
		log.apply(&d)
		if d.Level != tc.level || reasonCodes(d) != tc.codes {
			t.Errorf("%s: level %s reasons %q, want %s %q", tc.name, d.Level, reasonCodes(d), tc.level, tc.codes)
		}
	}
	log, _ := ParseNVMeHealthLog(nvmeLog(nil))
	d := Disk{Level: LevelOK}
	log.apply(&d)
	if *d.TemperatureC != 40 || *d.PercentUsed != 3 || *d.PowerOnHours != 1200 || *d.UnsafeShutdowns != 17 || *d.MediaErrors != 0 || *d.DataWrittenBytes != 2_000_000*512000 {
		t.Fatalf("values %+v", d)
	}
	if _, err := ParseNVMeHealthLog(make([]byte, 100)); err == nil {
		t.Fatal("a short log page parsed")
	}
	// A counter beyond 64 bits saturates instead of wrapping.
	big, _ := ParseNVMeHealthLog(nvmeLog(func(b []byte) { b[128+8] = 1 }))
	if big.PowerOnHours != ^uint64(0) {
		t.Fatalf("power-on hours %d", big.PowerOnHours)
	}
}

type ataAttr struct {
	id, flags, value, threshold uint8
	raw                         uint64
}

// ataSectors builds SMART READ DATA and READ THRESHOLDS sectors.
func ataSectors(attrs ...ataAttr) (data, thresholds []byte) {
	data, thresholds = make([]byte, 512), make([]byte, 512)
	for i, a := range attrs {
		slot := data[2+i*12:]
		slot[0], slot[1], slot[3], slot[4] = a.id, a.flags, a.value, a.value
		var raw [8]byte
		binary.LittleEndian.PutUint64(raw[:], a.raw)
		copy(slot[5:11], raw[:6])
		th := thresholds[2+i*12:]
		th[0], th[1] = a.id, a.threshold
	}
	return data, thresholds
}

func healthyATA() []ataAttr {
	return []ataAttr{
		{id: 1, flags: 1, value: 100, threshold: 6},
		{id: ataReallocated, flags: 1, value: 100, threshold: 10},
		{id: ataPowerOnHours, value: 98, raw: 2500},
		{id: ataReportedUncorr, value: 100},
		{id: ataTemperature, value: 64, raw: 36 | 20<<16 | 45<<32},
		{id: ataPending, value: 100},
		{id: ataOfflineUncorr, value: 100},
	}
}

func TestATASmartLevels(t *testing.T) {
	set := func(attrs []ataAttr, id uint8, raw uint64) []ataAttr {
		for i := range attrs {
			if attrs[i].id == id {
				attrs[i].raw = raw
			}
		}
		return attrs
	}
	for _, tc := range []struct {
		name    string
		attrs   []ataAttr
		failing bool
		level   string
		codes   string
	}{
		{"healthy", healthyATA(), false, LevelOK, ""},
		{"pending sectors", set(healthyATA(), ataPending, 8), false, LevelError, "pending_sectors"},
		{"reallocated", set(healthyATA(), ataReallocated, 24), false, LevelWarning, "reallocated_sectors"},
		{"failing status", healthyATA(), true, LevelCritical, "smart_failing"},
		{"pre-fail at threshold", append(healthyATA(), ataAttr{id: 3, flags: 1, value: 21, threshold: 21}), false, LevelCritical, "attribute_failing"},
	} {
		data, thresholds := ataSectors(tc.attrs...)
		smart, err := ParseATASmart(ATASmartRaw{Data: data, Thresholds: thresholds, StatusKnown: true, Failing: tc.failing})
		if err != nil {
			t.Fatal(err)
		}
		d := Disk{Level: LevelOK, Reasons: []Reason{}}
		smart.apply(&d)
		if d.Level != tc.level || reasonCodes(d) != tc.codes {
			t.Errorf("%s: level %s reasons %q, want %s %q", tc.name, d.Level, reasonCodes(d), tc.level, tc.codes)
		}
	}
	data, thresholds := ataSectors(healthyATA()...)
	smart, _ := ParseATASmart(ATASmartRaw{Data: data, Thresholds: thresholds, StatusKnown: true})
	d := Disk{Level: LevelOK}
	smart.apply(&d)
	if *d.TemperatureC != 36 || *d.PowerOnHours != 2500 || d.SmartStatus != "passed" || *d.PendingSectors != 0 {
		t.Fatalf("values %+v", d)
	}
	// A bridge that answered with an empty sector did not pass the command on.
	if _, err := ParseATASmart(ATASmartRaw{Data: make([]byte, 512)}); err == nil {
		t.Fatal("an empty SMART sector parsed")
	}
}

func TestATAReturnStatusAndSense(t *testing.T) {
	descriptor := func(mid, high byte) []byte {
		s := make([]byte, 22)
		s[0], s[1], s[2], s[3], s[7] = 0x72, 0x01, 0x00, 0x1D, 14
		s[8], s[9] = 0x09, 0x0C
		s[8+9], s[8+11] = mid, high
		return s
	}
	if known, failing := ataReturnStatus(descriptor(0x4F, 0xC2)); !known || failing {
		t.Fatal("good status not read")
	}
	if known, failing := ataReturnStatus(descriptor(0xF4, 0x2C)); !known || !failing {
		t.Fatal("failing status not read")
	}
	if known, _ := ataReturnStatus([]byte{0x70, 0, 5}); known {
		t.Fatal("fixed-format sense read as a status")
	}
	if senseRefused(descriptor(0x4F, 0xC2)) != nil {
		t.Fatal("a ck_cond answer read as a refusal")
	}
	// ILLEGAL REQUEST, INVALID COMMAND OPERATION CODE: a virtual disk or a bridge without SAT.
	refused := make([]byte, 18)
	refused[0], refused[2], refused[12] = 0x70, 0x05, 0x20
	if senseRefused(refused) == nil {
		t.Fatal("ILLEGAL REQUEST not read as a refusal")
	}
	cdb := ataPassThrough16(0xD0, true)
	if cdb[0] != 0x85 || cdb[4] != 0xD0 || cdb[10] != 0x4F || cdb[12] != 0xC2 || cdb[14] != 0xB0 {
		t.Fatalf("cdb % x", cdb)
	}
}

// fakeSys makes /sys/class/block entries: name → its device directory, partitions inside their disk's.
func fakeSys(t *testing.T, disks map[string][]string, attrs map[string]string) string {
	t.Helper()
	root := t.TempDir()
	classBlock := filepath.Join(root, "class", "block")
	if err := os.MkdirAll(classBlock, 0o755); err != nil {
		t.Fatal(err)
	}
	for disk, parts := range disks {
		dir := filepath.Join(root, "devices", "pci0", disk)
		if err := os.MkdirAll(filepath.Join(dir, "device"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "size"), []byte("1000215216\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(dir, filepath.Join(classBlock, disk)); err != nil {
			t.Fatal(err)
		}
		for _, part := range parts {
			pdir := filepath.Join(dir, part)
			if err := os.MkdirAll(pdir, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(pdir, "partition"), []byte("1\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(pdir, filepath.Join(classBlock, part)); err != nil {
				t.Fatal(err)
			}
		}
	}
	for path, value := range attrs {
		full := filepath.Join(classBlock, path)
		if err := os.WriteFile(full, []byte(value+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func readFixture(t *testing.T, name string) storage.PoolStatus {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "storage", "testdata", "zpool-status", name+".json"))
	if err != nil {
		t.Fatal(err)
	}
	p, err := storage.ParsePoolStatus(data, "default")
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestReadMapsPartitionsToDisks(t *testing.T) {
	sys := fakeSys(t, map[string][]string{"nvme0n1": {"nvme0n1p6"}, "sda": {"sda1"}, "vda": {"vda2"}}, map[string]string{
		"nvme0n1/device/model": "Example NVMe 1TB", "nvme0n1/device/serial": "S123", "nvme0n1/device/firmware_rev": "1.0",
		"sda/device/vendor": "QEMU", "sda/device/model": "QEMU HARDDISK", "sda/device/rev": "2.5+",
	})
	links := map[string]string{"/dev/disk/by-partuuid/a": "/dev/nvme0n1p6", "/dev/disk/by-partuuid/b": "/dev/sda1", "/dev/disk/by-partuuid/c": "/dev/vda2"}
	host := Host{
		SysRoot: sys, DevRoot: "/dev",
		EvalSymlinks: func(p string) (string, error) {
			if l, ok := links[p]; ok {
				return l, nil
			}
			return "", errors.New("no such file")
		},
		NVMeHealthLog: func(device string) ([]byte, error) {
			if device != "/dev/nvme0n1" {
				t.Fatalf("NVMe read of %s", device)
			}
			return nvmeLog(func(b []byte) { b[5] = 92 }), nil
		},
		ATASmart: func(device string) (ATASmartRaw, error) {
			return ATASmartRaw{}, errors.New("the device refused ATA pass-through (sense key 0x5, 0x20/0x00)")
		},
	}
	p := readFixture(t, "trim-complete")
	p.Leaves = []storage.PoolLeaf{{Path: "/dev/disk/by-partuuid/a"}, {Path: "/dev/disk/by-partuuid/a"}, {Path: "/dev/disk/by-partuuid/b"}, {Path: "/dev/disk/by-partuuid/c"}, {Path: "/dev/disk/by-partuuid/gone", Name: "gone"}}
	report := host.Read(context.Background(), p, clock)
	if len(report.Disks) != 4 {
		t.Fatalf("disks %+v", report.Disks)
	}
	nvme, sda, vda, gone := report.Disks[0], report.Disks[1], report.Disks[2], report.Disks[3]
	if nvme.Name != "nvme0n1" || nvme.Kind != "nvme" || !nvme.Readable || nvme.Model != "Example NVMe 1TB" || nvme.SizeBytes != 1000215216*512 || nvme.Level != LevelWarning {
		t.Fatalf("nvme %+v", nvme)
	}
	if sda.Name != "sda" || sda.Readable || sda.NotReadable != "pass-through-refused" || sda.Level != LevelOK || sda.Model != "QEMU QEMU HARDDISK" {
		t.Fatalf("sda %+v", sda)
	}
	if vda.NotReadable != "virtual" || vda.Level != LevelOK || gone.NotReadable != "not-found" || gone.Level != LevelOK {
		t.Fatalf("vda %+v gone %+v", vda, gone)
	}
	if report.Level != LevelWarning || report.Pool.Level != LevelOK {
		t.Fatalf("report level %s pool %s", report.Level, report.Pool.Level)
	}
}

func TestPoolReportLevels(t *testing.T) {
	for _, tc := range []struct {
		fixture string
		level   string
		codes   string
		scrub   string
		trim    string
	}{
		{"never-scrubbed", LevelOK, "", "never", "never"},
		{"scrub-running", LevelOK, "", "running", "never"},
		{"scrub-paused", LevelOK, "", "paused", "never"},
		{"scrub-finished", LevelOK, "", "finished", "never"},
		{"trim-complete", LevelOK, "", "finished", "complete"},
		{"trim-running", LevelOK, "", "finished", "running"},
		{"trim-unsupported", LevelOK, "", "never", "unsupported"},
		{"scrub-repaired", LevelWarning, "scrub_repaired", "finished", "never"},
		{"scrub-errors", LevelError, "pool_data_errors,pool_io_errors,scrub_errors", "finished", "never"},
		{"degraded-old-scrub", LevelCritical, "pool_state,pool_io_errors", "finished", "never"},
	} {
		pool := PoolReport(readFixture(t, tc.fixture), clock)
		var codes []string
		for _, r := range pool.Reasons {
			codes = append(codes, r.Code)
		}
		if pool.Level != tc.level || strings.Join(codes, ",") != tc.codes || pool.Scrub.State != tc.scrub || pool.Trim.State != tc.trim {
			t.Errorf("%s: level %s reasons %v scrub %s trim %s", tc.fixture, pool.Level, codes, pool.Scrub.State, pool.Trim.State)
		}
	}
	done := PoolReport(readFixture(t, "trim-complete"), clock)
	if done.Scrub.FinishedAt != "2026-12-03T00:56:04Z" || done.Trim.CompletedAt != "2026-12-03T00:56:05Z" || done.Scrub.NextDue != "2027-01-02T00:56:04Z" || done.Trim.NextDue != "2026-12-10T00:56:05Z" {
		t.Fatalf("dates %+v %+v", done.Scrub, done.Trim)
	}
}

func TestLatest(t *testing.T) {
	if _, ok := Latest(); ok {
		t.Fatal("a report before any was stored")
	}
	Store(Report{Level: LevelWarning})
	if r, ok := Latest(); !ok || r.Level != LevelWarning {
		t.Fatalf("latest %+v %v", r, ok)
	}
}

// The Control Panel reads this report (control-panel/tests/disk-health.spec.ts reads the same fixture).
func TestDiskHealthContract(t *testing.T) {
	sys := fakeSys(t, map[string][]string{"nvme0n1": {"nvme0n1p6"}, "sda": nil}, map[string]string{
		"nvme0n1/device/model": "Example NVMe 1TB", "nvme0n1/device/serial": "EXAMPLE0001", "nvme0n1/device/firmware_rev": "1.0",
		"sda/device/vendor": "QEMU", "sda/device/model": "QEMU HARDDISK",
	})
	host := Host{
		SysRoot: sys, DevRoot: "/dev",
		EvalSymlinks: func(p string) (string, error) { return strings.TrimPrefix(p, "/dev/disk/by-partuuid"), nil },
		NVMeHealthLog: func(string) ([]byte, error) {
			return nvmeLog(func(b []byte) { b[5] = 92; binary.LittleEndian.PutUint64(b[160:], 2) }), nil
		},
		ATASmart: func(string) (ATASmartRaw, error) {
			return ATASmartRaw{}, errors.New("the device refused ATA pass-through (sense key 0x5, 0x20/0x00)")
		},
	}
	p := readFixture(t, "trim-complete")
	p.Leaves[0].Path = "/dev/disk/by-partuuid/nvme0n1p6"
	p.Leaves = append(p.Leaves, storage.PoolLeaf{Path: "/dev/disk/by-partuuid/sda", TrimState: "COMPLETE", TrimAt: p.Leaves[0].TrimAt})
	report := host.Read(context.Background(), p, clock)
	got, err := json.MarshalIndent(report, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	got = append(got, '\n')
	path := filepath.Join("..", "..", "..", "contracts", "spine-cp", "disk-health.json")
	if os.Getenv("YOUEYE_UPDATE_CONTRACTS") == "1" {
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(want) != string(got) {
		t.Fatalf("disk-health.json changed; regenerate with YOUEYE_UPDATE_CONTRACTS=1 and run the CP contract test\nwant:\n%s\ngot:\n%s", want, got)
	}
}

// A Get Log Page the controller answers with an error status (the ioctl's return value, errno 0) is no reading: the
// zeroed buffer must not make a failing disk "ok, 0 % worn".
func TestNVMeControllerStatusIsNotReadable(t *testing.T) {
	old := nvmeAdminCommand
	t.Cleanup(func() { nvmeAdminCommand = old })
	dev := t.TempDir()
	if err := os.WriteFile(filepath.Join(dev, "nvme0n1"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	var sent nvmePassthruCmd
	status := uintptr(0x6) // Internal Error
	nvmeAdminCommand = func(_ uintptr, cmd *nvmePassthruCmd) (uintptr, error) {
		sent = *cmd
		return status, nil
	}
	if _, err := readNVMeHealthLog(filepath.Join(dev, "nvme0n1")); err == nil || !strings.Contains(err.Error(), "status 0x6") {
		t.Fatalf("status 0x6: %v", err)
	}
	if sent.Opcode != nvmeAdminGetLog || sent.NSID != 0xFFFFFFFF || sent.DataLen != nvmeHealthLogSize || sent.Cdw10 != 0x007F0002 {
		t.Fatalf("command %+v", sent)
	}

	sys := fakeSys(t, map[string][]string{"nvme0n1": {"nvme0n1p6"}}, map[string]string{"nvme0n1/device/model": "Example NVMe 1TB"})
	host := Host{
		SysRoot: sys, DevRoot: dev, NVMeHealthLog: readNVMeHealthLog,
		EvalSymlinks: func(string) (string, error) { return "/dev/nvme0n1p6", nil },
	}
	p := readFixture(t, "trim-complete")
	p.Leaves = []storage.PoolLeaf{{Path: "/dev/disk/by-partuuid/a"}}
	disk := host.Read(context.Background(), p, clock).Disks[0]
	if disk.Readable || disk.NotReadable != "read-failed" || !strings.Contains(disk.NotReadableDetail, "the controller answered status 0x6") || disk.PercentUsed != nil {
		t.Fatalf("disk %+v", disk)
	}

	status = 0
	if page, err := readNVMeHealthLog(filepath.Join(dev, "nvme0n1")); err != nil || len(page) != nvmeHealthLogSize {
		t.Fatalf("status 0: %d bytes, %v", len(page), err)
	}
}
