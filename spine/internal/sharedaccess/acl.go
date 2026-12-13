// Package sharedaccess gives the household access to a shared folder: every folder and file in it gets a POSIX ACL
// entry for the household group (gid 1000), and every folder a default ACL so that new files and folders inherit it
// whoever writes them. The download apps write as root with 0644 files and 0755 folders; File Browser (and later
// file sharing) runs as uid 1000 and could then read but never rename, move or delete their files.
//
// The ACLs are written as the kernel's extended attributes (system.posix_acl_access, system.posix_acl_default),
// never with setfacl (the System image has none). Owner, group and mode bits are left as they are, except that the
// mode's group bits show the ACL mask, as the kernel keeps them. A file that had an ACL of its own before keeps a
// copy of it (trusted.youeye.household_before), so that taking household access off again gives back exactly what
// was there.
package sharedaccess

import (
	"encoding/binary"
	"errors"
	"fmt"
	"sort"
)

// HouseholdGID is the household group: File Browser's user, and later file sharing's.
const HouseholdGID = 1000

// The extended attributes.
const (
	xattrAccess  = "system.posix_acl_access"
	xattrDefault = "system.posix_acl_default"
	// xattrBefore keeps a file's own ACLs from before the pass (only on files that had one); root only.
	xattrBefore = "trusted.youeye.household_before"
)

// ACL entry tags and permissions (linux/posix_acl_xattr.h, version 2).
const (
	aclVersion    = 2
	tagUserObj    = 0x01
	tagUser       = 0x02
	tagGroupObj   = 0x04
	tagGroup      = 0x08
	tagMask       = 0x10
	tagOther      = 0x20
	undefinedID   = 0xFFFFFFFF
	permRead      = 4
	permWrite     = 2
	permExecute   = 1
	permRW        = permRead | permWrite
	permRWX       = permRead | permWrite | permExecute
	entrySize     = 8
	headerSize    = 4
	maxACLEntries = 1024
)

// entry is one ACL entry; id is undefinedID for every tag but tagUser and tagGroup.
type entry struct {
	tag  uint16
	perm uint16
	id   uint32
}

// acl is an ACL in the kernel's order: by tag, then by id.
type acl []entry

var errBadACL = errors.New("unreadable ACL")

func parseACL(data []byte) (acl, error) {
	if len(data) < headerSize || (len(data)-headerSize)%entrySize != 0 || (len(data)-headerSize)/entrySize > maxACLEntries {
		return nil, errBadACL
	}
	if binary.LittleEndian.Uint32(data) != aclVersion {
		return nil, fmt.Errorf("%w: version %d", errBadACL, binary.LittleEndian.Uint32(data))
	}
	out := acl{}
	for offset := headerSize; offset < len(data); offset += entrySize {
		out = append(out, entry{
			tag:  binary.LittleEndian.Uint16(data[offset:]),
			perm: binary.LittleEndian.Uint16(data[offset+2:]),
			id:   binary.LittleEndian.Uint32(data[offset+4:]),
		})
	}
	return out, nil
}

func (a acl) encode() []byte {
	sorted := append(acl(nil), a...)
	sort.SliceStable(sorted, func(i, j int) bool {
		if sorted[i].tag != sorted[j].tag {
			return sorted[i].tag < sorted[j].tag
		}
		return sorted[i].id < sorted[j].id
	})
	data := make([]byte, headerSize+entrySize*len(sorted))
	binary.LittleEndian.PutUint32(data, aclVersion)
	for index, e := range sorted {
		offset := headerSize + index*entrySize
		binary.LittleEndian.PutUint16(data[offset:], e.tag)
		binary.LittleEndian.PutUint16(data[offset+2:], e.perm)
		binary.LittleEndian.PutUint32(data[offset+4:], e.id)
	}
	return data
}

// fromMode is the ACL a file without one has: its mode bits.
func fromMode(mode uint32) acl {
	return acl{
		{tag: tagUserObj, perm: uint16(mode>>6) & 7, id: undefinedID},
		{tag: tagGroupObj, perm: uint16(mode>>3) & 7, id: undefinedID},
		{tag: tagOther, perm: uint16(mode) & 7, id: undefinedID},
	}
}

func (a acl) find(tag uint16, id uint32) int {
	for index, e := range a {
		if e.tag == tag && (tag != tagUser && tag != tagGroup || e.id == id) {
			return index
		}
	}
	return -1
}

func (a acl) perm(tag uint16, id uint32) (uint16, bool) {
	if index := a.find(tag, id); index >= 0 {
		return a[index].perm, true
	}
	return 0, false
}

// hasNamed: the ACL has a user or group entry besides the owner's and the owning group's.
func (a acl) hasNamed() bool {
	for _, e := range a {
		if e.tag == tagUser || e.tag == tagGroup {
			return true
		}
	}
	return false
}

// grants: the household group has at least perm, and the mask lets it through.
func (a acl) grants(perm uint16) bool {
	group, ok := a.perm(tagGroup, HouseholdGID)
	mask, hasMask := a.perm(tagMask, undefinedID)
	return ok && hasMask && group&perm == perm && mask&perm == perm
}

// withHousehold adds perm for the household group to a and lets it through the mask; every other entry is kept.
// Without a mask yet (a plain mode), the mask becomes the owning group's permissions and perm.
func (a acl) withHousehold(perm uint16) acl {
	out := append(acl(nil), a...)
	if index := out.find(tagGroup, HouseholdGID); index >= 0 {
		out[index].perm |= perm
	} else {
		out = append(out, entry{tag: tagGroup, perm: perm, id: HouseholdGID})
	}
	if index := out.find(tagMask, undefinedID); index >= 0 {
		// A wider mask would let the other entries of the group class through further than before: each keeps
		// what the old mask let through, so only the household gains anything.
		old := out[index].perm
		for i := range out {
			if (out[i].tag == tagUser || out[i].tag == tagGroupObj || (out[i].tag == tagGroup && out[i].id != HouseholdGID)) &&
				out[i].perm&^old != 0 {
				out[i].perm &= old
			}
		}
		out[index].perm |= perm
	} else {
		groupObj, _ := out.perm(tagGroupObj, undefinedID)
		out = append(out, entry{tag: tagMask, perm: groupObj | perm, id: undefinedID})
	}
	return out
}

// withoutHousehold takes the household entry off again. before is the ACL from before the pass (nil: there was
// none): its household entry and mask come back as they were. Without named entries left and no mask before, the
// mask goes too and the owning group keeps what the mask let through, so that nothing is widened.
func (a acl) withoutHousehold(before acl) acl {
	out := acl{}
	beforeMask, hadMask := before.perm(tagMask, undefinedID)
	for _, e := range a {
		if e.tag == tagGroup && e.id == HouseholdGID {
			if perm, ok := before.perm(tagGroup, HouseholdGID); ok {
				e.perm = perm
			} else {
				continue
			}
		} else if hadMask && (e.tag == tagUser || e.tag == tagGroupObj || e.tag == tagGroup) {
			// withHousehold cut it to what the old mask let through: it gets back what it had.
			if perm, ok := before.perm(e.tag, e.id); ok && e.perm == perm&beforeMask {
				e.perm = perm
			}
		}
		out = append(out, e)
	}
	maskIndex := out.find(tagMask, undefinedID)
	if maskIndex < 0 {
		return out
	}
	if perm, ok := before.perm(tagMask, undefinedID); ok {
		out[maskIndex].perm = perm
		return out
	}
	if out.hasNamed() {
		return out
	}
	mask := out[maskIndex].perm
	collapsed := acl{}
	for _, e := range out {
		switch e.tag {
		case tagMask:
			continue
		case tagGroupObj:
			e.perm &= mask
		}
		collapsed = append(collapsed, e)
	}
	return collapsed
}

// minimal: only the owner, owning group and others; such an ACL is the mode bits and is not stored.
func (a acl) minimal() bool {
	for _, e := range a {
		if e.tag != tagUserObj && e.tag != tagGroupObj && e.tag != tagOther {
			return false
		}
	}
	return true
}

// modeOf is the mode's permission bits for a minimal ACL.
func (a acl) modeOf() uint32 {
	user, _ := a.perm(tagUserObj, undefinedID)
	group, _ := a.perm(tagGroupObj, undefinedID)
	other, _ := a.perm(tagOther, undefinedID)
	return uint32(user)<<6 | uint32(group)<<3 | uint32(other)
}

// effectiveMode is what the owner, the owning group (through the mask) and others may do, as permission bits.
func (a acl) effectiveMode() uint32 {
	mode := a.modeOf()
	if mask, ok := a.perm(tagMask, undefinedID); ok {
		mode &^= uint32(^mask&permRWX) << 3
	}
	return mode
}

// umaskLimit is what a default ACL gives new files at most besides the household: a default ACL takes the umask's
// place, and the apps' umask is 022 (no write for the owning group and others).
const umaskLimit = 0o755

// householdDefault is a folder's default ACL when it had none: new files and folders in it are the household's, and
// their owner, owning group and others get what the folder's own owner, group and others may do (mode), never more
// than the umask gave them (umaskLimit), so an app that keeps its folder private keeps what it makes there private too,
// and the 0777 a shared folder is made with opens nothing to others.
func householdDefault(mode uint32) acl {
	mode &= umaskLimit
	return acl{
		{tag: tagUserObj, perm: uint16(mode>>6) & permRWX, id: undefinedID},
		{tag: tagGroupObj, perm: uint16(mode>>3) & permRWX, id: undefinedID},
		{tag: tagGroup, perm: permRWX, id: HouseholdGID},
		{tag: tagMask, perm: permRWX, id: undefinedID},
		{tag: tagOther, perm: uint16(mode) & permRWX, id: undefinedID},
	}
}

// before is a file's own ACLs from before the pass, kept in xattrBefore. nil: the file had none.
type before struct {
	access []byte
	dflt   []byte
}

const beforeVersion = 1

func (b before) encode() []byte {
	out := []byte{beforeVersion}
	for _, part := range [][]byte{b.access, b.dflt} {
		length := make([]byte, 4)
		if part == nil {
			binary.LittleEndian.PutUint32(length, undefinedID)
		} else {
			binary.LittleEndian.PutUint32(length, uint32(len(part)))
		}
		out = append(out, length...)
		out = append(out, part...)
	}
	return out
}

func parseBefore(data []byte) (before, error) {
	if len(data) < 1 || data[0] != beforeVersion {
		return before{}, errBadACL
	}
	rest := data[1:]
	parts := [2][]byte{}
	for index := range parts {
		if len(rest) < 4 {
			return before{}, errBadACL
		}
		length := binary.LittleEndian.Uint32(rest)
		rest = rest[4:]
		if length == undefinedID {
			continue
		}
		if uint32(len(rest)) < length {
			return before{}, errBadACL
		}
		parts[index] = append([]byte{}, rest[:length]...)
		rest = rest[length:]
	}
	if len(rest) != 0 {
		return before{}, errBadACL
	}
	return before{access: parts[0], dflt: parts[1]}, nil
}
