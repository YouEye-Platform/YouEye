package diskhealth

import (
	"encoding/binary"
	"fmt"
)

// ATA SMART (T13 ACS-3) read through SAT (T10 SAT-4 ATA PASS-THROUGH(16)).
const ataSmartSize = 512

// ATASmartRaw is what SG_IO returned: the SMART READ DATA and READ THRESHOLDS sectors and the RETURN STATUS
// answer (StatusKnown false when the bridge returned no ATA registers).
type ATASmartRaw struct {
	Data        []byte
	Thresholds  []byte
	StatusKnown bool
	Failing     bool
}

// ATAAttribute is one SMART attribute with its threshold.
type ATAAttribute struct {
	ID        uint8
	PreFail   bool
	Value     uint8
	Worst     uint8
	Raw       uint64 // the low 48 bits
	Threshold uint8
}

// ATASmart is what the SMART sectors say.
type ATASmart struct {
	Attributes  []ATAAttribute
	StatusKnown bool
	Failing     bool
}

// Attribute ids used.
const (
	ataReallocated     = 5
	ataPowerOnHours    = 9
	ataReportedUncorr  = 187
	ataAirflowTemp     = 190
	ataTemperature     = 194
	ataPending         = 197
	ataOfflineUncorr   = 198
	ataAttributeSlots  = 30
	ataAttributeLength = 12
)

// ParseATASmart reads the 30 attribute slots of SMART READ DATA and their thresholds.
func ParseATASmart(raw ATASmartRaw) (ATASmart, error) {
	if len(raw.Data) < ataSmartSize {
		return ATASmart{}, fmt.Errorf("SMART data is %d bytes, not %d", len(raw.Data), ataSmartSize)
	}
	thresholds := map[uint8]uint8{}
	if len(raw.Thresholds) >= ataSmartSize {
		for i := 0; i < ataAttributeSlots; i++ {
			slot := raw.Thresholds[2+i*ataAttributeLength:]
			if slot[0] != 0 {
				thresholds[slot[0]] = slot[1]
			}
		}
	}
	out := ATASmart{StatusKnown: raw.StatusKnown, Failing: raw.Failing}
	for i := 0; i < ataAttributeSlots; i++ {
		slot := raw.Data[2+i*ataAttributeLength : 2+(i+1)*ataAttributeLength]
		if slot[0] == 0 {
			continue
		}
		var rawBytes [8]byte
		copy(rawBytes[:6], slot[5:11])
		out.Attributes = append(out.Attributes, ATAAttribute{
			ID: slot[0], PreFail: binary.LittleEndian.Uint16(slot[1:3])&1 != 0, Value: slot[3], Worst: slot[4],
			Raw: binary.LittleEndian.Uint64(rawBytes[:]), Threshold: thresholds[slot[0]],
		})
	}
	if len(out.Attributes) == 0 {
		return out, fmt.Errorf("SMART data has no attributes")
	}
	return out, nil
}

func (s ATASmart) attribute(id uint8) (ATAAttribute, bool) {
	for _, a := range s.Attributes {
		if a.ID == id {
			return a, true
		}
	}
	return ATAAttribute{}, false
}

// apply fills the disk's values and levels.
func (s ATASmart) apply(d *Disk) {
	if s.StatusKnown {
		d.SmartStatus = "passed"
		if s.Failing {
			d.SmartStatus = "failing"
			d.add(reason(LevelCritical, "smart_failing", "the drive's own SMART check says it is failing"))
		}
	}
	for _, a := range s.Attributes {
		if a.PreFail && a.Threshold > 0 && a.Value > 0 && a.Value <= a.Threshold {
			d.add(reasonValue(LevelCritical, "attribute_failing", int64(a.ID), fmt.Sprintf("SMART attribute %d is at or below its failure threshold (%d ≤ %d)", a.ID, a.Value, a.Threshold)))
		}
	}
	if a, ok := s.attribute(ataPowerOnHours); ok {
		d.PowerOnHours = i64(int64(a.Raw & 0xFFFFFFFF))
	}
	for _, id := range []uint8{ataTemperature, ataAirflowTemp} {
		if a, ok := s.attribute(id); ok {
			if t := int64(a.Raw & 0xFF); t > 0 && t < 150 {
				d.TemperatureC = i64(t)
				break
			}
		}
	}
	counter := func(id uint8) *int64 {
		if a, ok := s.attribute(id); ok {
			return clampInt64(a.Raw)
		}
		return nil
	}
	d.ReallocatedSectors, d.ReportedUncorrectable = counter(ataReallocated), counter(ataReportedUncorr)
	d.PendingSectors, d.OfflineUncorrectable = counter(ataPending), counter(ataOfflineUncorr)
	if v := d.PendingSectors; v != nil && *v > 0 {
		d.add(reasonValue(LevelError, "pending_sectors", *v, fmt.Sprintf("%d sectors are waiting to be remapped (unreadable)", *v)))
	}
	if v := d.OfflineUncorrectable; v != nil && *v > 0 {
		d.add(reasonValue(LevelError, "offline_uncorrectable", *v, fmt.Sprintf("%d sectors could not be read in the drive's own scan", *v)))
	}
	if v := d.ReallocatedSectors; v != nil && *v > 0 {
		d.add(reasonValue(LevelWarning, "reallocated_sectors", *v, fmt.Sprintf("%d sectors have been remapped", *v)))
	}
	if v := d.ReportedUncorrectable; v != nil && *v > 0 {
		d.add(reasonValue(LevelWarning, "reported_uncorrectable", *v, fmt.Sprintf("%d errors the drive could not correct", *v)))
	}
}

// ataReturnStatus reads SMART RETURN STATUS from the sense data (ck_cond set): the ATA Status Return descriptor
// (code 09h) in descriptor-format sense data carries LBA mid and high: 4Fh/C2h good, F4h/2Ch threshold exceeded.
func ataReturnStatus(sense []byte) (known, failing bool) {
	if len(sense) < 8 || (sense[0]&0x7F) != 0x72 {
		return false, false
	}
	end := 8 + int(sense[7])
	if end > len(sense) {
		end = len(sense)
	}
	for i := 8; i+1 < end; i += 2 + int(sense[i+1]) {
		if sense[i] == 0x09 && i+12 <= end {
			mid, high := sense[i+9], sense[i+11]
			switch {
			case mid == 0x4F && high == 0xC2:
				return true, false
			case mid == 0xF4 && high == 0x2C:
				return true, true
			}
			return false, false
		}
	}
	return false, false
}

// ataPassThrough16 builds an ATA PASS-THROUGH(16) CDB for a SMART command (B0h, LBA mid/high 4Fh/C2h).
func ataPassThrough16(feature byte, dataIn bool) []byte {
	cdb := make([]byte, 16)
	cdb[0] = 0x85
	if dataIn {
		cdb[1] = 4 << 1 // PIO Data-In
		cdb[2] = 0x0E   // t_dir from device, byt_blok, t_length in the sector count
	} else {
		cdb[1] = 3 << 1 // Non-data
		cdb[2] = 0x20   // ck_cond: return the ATA registers in the sense data
	}
	cdb[4] = feature
	cdb[6] = 1
	cdb[8] = 1
	cdb[10] = 0x4F
	cdb[12] = 0xC2
	cdb[14] = 0xB0
	return cdb
}
