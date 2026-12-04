package diskhealth

import (
	"encoding/binary"
	"fmt"
	"math"
)

// NVMe SMART / Health Information log (log page 02h), NVM Express Base Specification 2.0 §5.16.1.3. Little-endian.
const nvmeHealthLogSize = 512

// Critical Warning bits.
const (
	nvmeWarnSpare       = 1 << 0
	nvmeWarnTemperature = 1 << 1
	nvmeWarnReliability = 1 << 2
	nvmeWarnReadOnly    = 1 << 3
	nvmeWarnBackup      = 1 << 4
)

// NVMeHealthLog is what the log page says.
type NVMeHealthLog struct {
	CriticalWarning uint8
	// TemperatureK is the composite temperature in kelvin (0: not reported).
	TemperatureK     uint16
	AvailableSpare   uint8
	SpareThreshold   uint8
	PercentUsed      uint8
	DataUnitsWritten uint64 // × 512 000 bytes
	PowerOnHours     uint64
	UnsafeShutdowns  uint64
	MediaErrors      uint64
	ErrorLogEntries  uint64
}

// u128 reads a 16-byte little-endian counter; one beyond 64 bits saturates.
func u128(b []byte) uint64 {
	if binary.LittleEndian.Uint64(b[8:16]) != 0 {
		return math.MaxUint64
	}
	return binary.LittleEndian.Uint64(b[0:8])
}

// ParseNVMeHealthLog reads log page 02h.
func ParseNVMeHealthLog(b []byte) (NVMeHealthLog, error) {
	if len(b) < nvmeHealthLogSize {
		return NVMeHealthLog{}, fmt.Errorf("the NVMe health log is %d bytes, not %d", len(b), nvmeHealthLogSize)
	}
	return NVMeHealthLog{
		CriticalWarning:  b[0],
		TemperatureK:     binary.LittleEndian.Uint16(b[1:3]),
		AvailableSpare:   b[3],
		SpareThreshold:   b[4],
		PercentUsed:      b[5],
		DataUnitsWritten: u128(b[48:64]),
		PowerOnHours:     u128(b[128:144]),
		UnsafeShutdowns:  u128(b[144:160]),
		MediaErrors:      u128(b[160:176]),
		ErrorLogEntries:  u128(b[176:192]),
	}, nil
}

// apply fills the disk's values and levels (the drive's own verdict first; docs/spine.md, "Disk care").
func (l NVMeHealthLog) apply(d *Disk) {
	if l.TemperatureK > 0 {
		d.TemperatureC = i64(int64(l.TemperatureK) - 273)
	}
	d.PercentUsed = i64(int64(l.PercentUsed))
	d.AvailableSpare, d.SpareThreshold = i64(int64(l.AvailableSpare)), i64(int64(l.SpareThreshold))
	d.PowerOnHours, d.UnsafeShutdowns, d.MediaErrors = clampInt64(l.PowerOnHours), clampInt64(l.UnsafeShutdowns), clampInt64(l.MediaErrors)
	written := uint64(math.MaxUint64)
	if l.DataUnitsWritten < math.MaxUint64/512000 {
		written = l.DataUnitsWritten * 512000
	}
	d.DataWrittenBytes = clampInt64(written)
	d.CriticalWarning = i64(int64(l.CriticalWarning))

	if l.CriticalWarning&nvmeWarnSpare != 0 || l.AvailableSpare < l.SpareThreshold {
		d.add(reasonValue(LevelCritical, "spare_low", int64(l.AvailableSpare), fmt.Sprintf("spare blocks are below the drive's threshold (%d%% left, threshold %d%%)", l.AvailableSpare, l.SpareThreshold)))
	}
	if l.CriticalWarning&nvmeWarnReliability != 0 {
		d.add(reason(LevelCritical, "reliability_degraded", "the drive reports its reliability is degraded by media errors"))
	}
	if l.CriticalWarning&nvmeWarnReadOnly != 0 {
		d.add(reason(LevelCritical, "read_only", "the drive has put itself in read-only mode"))
	}
	switch {
	case l.PercentUsed >= 100:
		d.add(reasonValue(LevelError, "worn_out", int64(l.PercentUsed), fmt.Sprintf("the drive has used %d%% of its rated life", l.PercentUsed)))
	case l.PercentUsed >= 90:
		d.add(reasonValue(LevelWarning, "wear_high", int64(l.PercentUsed), fmt.Sprintf("the drive has used %d%% of its rated life", l.PercentUsed)))
	}
	if l.MediaErrors > 0 {
		d.add(reasonValue(LevelWarning, "media_errors", *clampInt64(l.MediaErrors), fmt.Sprintf("%d media and data integrity errors", l.MediaErrors)))
	}
	if l.CriticalWarning&nvmeWarnTemperature != 0 {
		d.add(reason(LevelWarning, "temperature", "the drive reports a temperature beyond its limits"))
	}
	if l.CriticalWarning&nvmeWarnBackup != 0 {
		d.add(reason(LevelWarning, "backup_failed", "the drive's power-loss protection has failed"))
	}
}
