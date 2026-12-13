package sharedaccess

import (
	"bytes"
	"reflect"
	"testing"
)

func TestACLEncodeParseRoundTrip(t *testing.T) {
	in := acl{
		{tag: tagOther, perm: permRead, id: undefinedID},
		{tag: tagGroup, perm: permRW, id: HouseholdGID},
		{tag: tagUserObj, perm: permRWX, id: undefinedID},
		{tag: tagGroup, perm: permRead, id: 50},
		{tag: tagMask, perm: permRW, id: undefinedID},
		{tag: tagGroupObj, perm: permRead, id: undefinedID},
	}
	data := in.encode()
	out, err := parseACL(data)
	if err != nil {
		t.Fatal(err)
	}
	want := acl{
		{tag: tagUserObj, perm: permRWX, id: undefinedID},
		{tag: tagGroupObj, perm: permRead, id: undefinedID},
		{tag: tagGroup, perm: permRead, id: 50},
		{tag: tagGroup, perm: permRW, id: HouseholdGID},
		{tag: tagMask, perm: permRW, id: undefinedID},
		{tag: tagOther, perm: permRead, id: undefinedID},
	}
	if !reflect.DeepEqual(out, want) {
		t.Fatalf("parsed %v, want kernel order %v", out, want)
	}
	for _, bad := range [][]byte{nil, {2, 0, 0}, {1, 0, 0, 0}, append(data, 1)} {
		if _, err := parseACL(bad); err == nil {
			t.Fatalf("parseACL(%v) accepted", bad)
		}
	}
}

func TestWithHouseholdOnAPlainMode(t *testing.T) {
	got := fromMode(0o644).withHousehold(permRW)
	want := acl{
		{tag: tagUserObj, perm: permRW, id: undefinedID},
		{tag: tagGroupObj, perm: permRead, id: undefinedID},
		{tag: tagOther, perm: permRead, id: undefinedID},
		{tag: tagGroup, perm: permRW, id: HouseholdGID},
		{tag: tagMask, perm: permRW, id: undefinedID},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	if !got.grants(permRW) || fromMode(0o777).grants(permRW) {
		t.Fatal("grants is wrong")
	}
	// Taken off again: the plain mode.
	back := got.withoutHousehold(nil)
	if !back.minimal() || back.modeOf() != 0o644 {
		t.Fatalf("taken back: %v (mode %o)", back, back.modeOf())
	}
}

func TestWithHouseholdKeepsOtherEntries(t *testing.T) {
	own := acl{
		{tag: tagUserObj, perm: permRW, id: undefinedID},
		{tag: tagUser, perm: permRWX, id: 2000},
		{tag: tagGroupObj, perm: permRead, id: undefinedID},
		{tag: tagMask, perm: permRead | permExecute, id: undefinedID},
		{tag: tagOther, perm: 0, id: undefinedID},
	}
	got := own.withHousehold(permRW)
	// The wider mask lets user 2000 through no further than before: it keeps r-x (its rwx under the old mask).
	if perm, _ := got.perm(tagUser, 2000); perm != permRead|permExecute {
		t.Fatalf("user 2000: %v", got)
	}
	if mask, _ := got.perm(tagMask, undefinedID); mask != permRWX {
		t.Fatalf("mask %o, want rwx (r-x and rw-)", mask)
	}
	back := got.withoutHousehold(own)
	if !bytes.Equal(back.encode(), own.encode()) {
		t.Fatalf("taken back %v, want %v", back, own)
	}
	// An earlier household entry comes back as it was.
	earlier := append(append(acl{}, own...), entry{tag: tagGroup, perm: permRead, id: HouseholdGID})
	back = earlier.withHousehold(permRW).withoutHousehold(earlier)
	if !bytes.Equal(back.encode(), earlier.encode()) {
		t.Fatalf("taken back %v, want %v", back, earlier)
	}
}

func TestWithoutHouseholdNeverWidens(t *testing.T) {
	// A file made in a household folder inherits group::rwx and group:1000:rwx through a mask of rw-; without the
	// household entry its owning group keeps what the mask let through.
	inherited := acl{
		{tag: tagUserObj, perm: permRW, id: undefinedID},
		{tag: tagGroupObj, perm: permRWX, id: undefinedID},
		{tag: tagGroup, perm: permRWX, id: HouseholdGID},
		{tag: tagMask, perm: permRW, id: undefinedID},
		{tag: tagOther, perm: permRead, id: undefinedID},
	}
	back := inherited.withoutHousehold(nil)
	if !back.minimal() || back.modeOf() != 0o664 {
		t.Fatalf("got %v (mode %o), want 0664", back, back.modeOf())
	}
}

func TestBeforeRecordRoundTrip(t *testing.T) {
	for _, record := range []before{{}, {access: []byte{1, 2, 3}}, {dflt: []byte{4}}, {access: []byte{}, dflt: []byte{5, 6}}} {
		got, err := parseBefore(record.encode())
		if err != nil {
			t.Fatal(err)
		}
		if (got.access == nil) != (record.access == nil) || (got.dflt == nil) != (record.dflt == nil) ||
			!bytes.Equal(got.access, record.access) || !bytes.Equal(got.dflt, record.dflt) {
			t.Fatalf("got %+v, want %+v", got, record)
		}
	}
	if _, err := parseBefore([]byte{9}); err == nil {
		t.Fatal("a wrong version was read")
	}
	if _, err := parseBefore(append(before{access: []byte{1}}.encode(), 0)); err == nil {
		t.Fatal("trailing bytes were read")
	}
}

func TestEffectiveModeAndTheDefaultItGives(t *testing.T) {
	// The owning group's entry is wider than the mask: only what the mask lets through counts.
	a := acl{
		{tag: tagUserObj, perm: permRWX, id: undefinedID},
		{tag: tagGroupObj, perm: permRWX, id: undefinedID},
		{tag: tagGroup, perm: permRWX, id: HouseholdGID},
		{tag: tagMask, perm: permRead | permExecute, id: undefinedID},
		{tag: tagOther, perm: permRead | permExecute, id: undefinedID},
	}
	if got := a.effectiveMode(); got != 0o755 {
		t.Fatalf("effective mode %o", got)
	}
	if got := fromMode(0o750).effectiveMode(); got != 0o750 {
		t.Fatalf("plain mode %o", got)
	}
	// Never more than umask 022 gives, besides the household.
	d := householdDefault(0o777)
	if perm, _ := d.perm(tagOther, undefinedID); perm != permRead|permExecute {
		t.Fatalf("others get %o in a 0777 folder", perm)
	}
	if perm, _ := d.perm(tagGroupObj, undefinedID); perm != permRead|permExecute {
		t.Fatalf("the owning group gets %o in a 0777 folder", perm)
	}
	if !d.grants(permRWX) {
		t.Fatalf("no household: %v", d)
	}
}
