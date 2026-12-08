package cmd

import (
	"errors"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/controlapi"
)

func TestUserDeleteRefusalSaysWhyAndHowToGoOn(t *testing.T) {
	refusal := &controlapi.HTTPError{StatusCode: 409, Body: []byte(`{"error":"Transfer application administration and explicitly retain/quarantine or dispose of private data before deleting this user","code":"disposition_required"}`)}
	err := userDeleteError(refusal, false)
	if !strings.HasPrefix(err.Error(), "Transfer application administration") || !strings.Contains(err.Error(), "--retain-data") {
		t.Fatalf("refusal without the way on: %v", err)
	}
	if strings.Contains(err.Error(), "control panel returned") {
		t.Fatalf("raw HTTP body shown: %v", err)
	}
	// With --retain-data the Control Panel's own reason is all (it names the apps the user administers or installed).
	installer := &controlapi.HTTPError{StatusCode: 409, Body: []byte(`{"error":"This user administers or installed photos.","code":"disposition_required"}`)}
	if err := userDeleteError(installer, true); err.Error() != "This user administers or installed photos." {
		t.Fatalf("got %v", err)
	}
	// The appliance owner cannot be deleted at all: no hint.
	owner := &controlapi.HTTPError{StatusCode: 409, Body: []byte(`{"error":"Appliance owner and management recovery access must remain active","code":"disposition_required"}`)}
	if err := userDeleteError(owner, false); strings.Contains(err.Error(), "--retain-data") {
		t.Fatalf("hint for the appliance owner: %v", err)
	}
	other := errors.New("unreachable")
	if userDeleteError(other, false) != other {
		t.Fatal("other errors must pass through")
	}
}

func TestUserCreateRefusalIsThePlainReason(t *testing.T) {
	held := &controlapi.HTTPError{StatusCode: 409, Body: []byte(`{"error":"tester2 belonged to a removed person whose data YouEye keeps: choose another","code":"name_held","field":"username","name":"tester2"}`)}
	if err := userRefusal(held); err.Error() != "tester2 belonged to a removed person whose data YouEye keeps: choose another" {
		t.Fatalf("got %v", err)
	}
	other := errors.New("unreachable")
	if userRefusal(other) != other {
		t.Fatal("other errors must pass through")
	}
}

const peopleList = `{"users":[{"pk":"30000000-0000-4000-8000-000000000003","username":"tester2","isActive":true},
	{"pk":"40000000-0000-4000-8000-000000000004","username":"gone","isActive":false,
	 "removedAt":"2026-12-01T10:00:00.000Z","restorableUntil":"2026-12-08T10:00:00.000Z"}]}`

func resetUserDeleteFlags(t *testing.T) {
	t.Cleanup(func() { userDeleteRetainData, userDeleteNow, userDeleteYes = false, false, false })
	userDeleteRetainData, userDeleteNow, userDeleteYes = false, false, false
}

func TestUserDeleteRemovesRestorableUntilADate(t *testing.T) {
	resetUserDeleteFlags(t)
	fake := useFakeControlPanel(t, map[string]func(string) (int, string){
		"GET /api/people": answer(200, peopleList),
		"DELETE /api/people/30000000-0000-4000-8000-000000000003?retainData=true": answer(200,
			`{"success":true,"retainedDataApps":["notes"],"restorableUntil":"2026-12-15T10:00:00.000Z"}`),
		"DELETE /api/people/30000000-0000-4000-8000-000000000003": answer(409,
			`{"error":"Transfer application administration and explicitly retain/quarantine or dispose of private data before deleting this user","code":"disposition_required"}`),
	})
	userDeleteRetainData = true
	var err error
	printed := captureStdout(t, func() { err = userDeleteCmd.RunE(userDeleteCmd, []string{"tester2"}) })
	want := "Removed tester2: they can't sign in. Restorable until " + removalDate("2026-12-15T10:00:00.000Z") + ": youeye user restore tester2"
	if err != nil || !strings.Contains(printed, want) || !strings.Contains(printed, "Retained their data in: notes") {
		t.Fatalf("delete --retain-data: %v\n%s", err, printed)
	}
	checkSent(t, fake, "GET /api/people", "DELETE /api/people/30000000-0000-4000-8000-000000000003?retainData=true")

	userDeleteRetainData = false
	captureStdout(t, func() { err = userDeleteCmd.RunE(userDeleteCmd, []string{"tester2"}) })
	if err == nil || !strings.Contains(err.Error(), "--retain-data") {
		t.Fatalf("a refusal says how to go on: %v", err)
	}
	checkSent(t, fake, "GET /api/people", "DELETE /api/people/30000000-0000-4000-8000-000000000003")

	if got := removalDate("2026-12-15T10:00:00.000Z"); !strings.HasPrefix(got, "2026-12-15") || len(got) < len("2026-12-15 10:00") {
		t.Fatalf("date: %q", got)
	}
	if got := removalDate("not a date"); got != "not a date" {
		t.Fatalf("an unreadable date is shown as it came: %q", got)
	}
}

func TestUserDeleteNowStopsWithoutYes(t *testing.T) {
	resetUserDeleteFlags(t)
	fake := useFakeControlPanel(t, map[string]func(string) (int, string){
		"GET /api/people": answer(200, peopleList),
		"DELETE /api/people/40000000-0000-4000-8000-000000000004?now=true": answer(200,
			`{"success":true,"final":true,"retainedDataApps":[],"restorableUntil":null}`),
		"DELETE /api/people/30000000-0000-4000-8000-000000000003?retainData=true&now=true": answer(200,
			`{"success":true,"final":true,"retainedDataApps":["notes"],"restorableUntil":null}`),
	})
	userDeleteNow = true
	var err error
	printed := captureStdout(t, func() { err = userDeleteCmd.RunE(userDeleteCmd, []string{"gone"}) })
	if err == nil || !strings.Contains(printed, "can't be restored") || !strings.Contains(printed, "--now --yes") {
		t.Fatalf("--now without --yes must explain and stop: %v\n%s", err, printed)
	}
	checkSent(t, fake)

	userDeleteYes = true
	printed = captureStdout(t, func() { err = userDeleteCmd.RunE(userDeleteCmd, []string{"gone"}) })
	if err != nil || !strings.Contains(printed, "Removed gone for good") {
		t.Fatalf("--now --yes on a removed user: %v\n%s", err, printed)
	}
	checkSent(t, fake, "GET /api/people", "DELETE /api/people/40000000-0000-4000-8000-000000000004?now=true")

	userDeleteRetainData = true
	printed = captureStdout(t, func() { err = userDeleteCmd.RunE(userDeleteCmd, []string{"tester2"}) })
	if err != nil || !strings.Contains(printed, "Removed tester2 for good") || !strings.Contains(printed, "Retained their data in: notes") {
		t.Fatalf("--retain-data --now --yes: %v\n%s", err, printed)
	}
	checkSent(t, fake, "GET /api/people", "DELETE /api/people/30000000-0000-4000-8000-000000000003?retainData=true&now=true")
}

func TestUserRestoreNamesWhatCameBackAndWhatIsLost(t *testing.T) {
	fake := useFakeControlPanel(t, map[string]func(string) (int, string){
		"GET /api/people": answer(200, peopleList),
		"POST /api/people/40000000-0000-4000-8000-000000000004/restore": answer(200,
			`{"success":true,"restoredApps":["notes"],"lostApps":["wiki"]}`),
		"POST /api/people/30000000-0000-4000-8000-000000000003/restore": answer(409,
			`{"error":"tester2 is not removed","code":"not_removed"}`),
	})
	var err error
	printed := captureStdout(t, func() { err = userRestoreCmd.RunE(userRestoreCmd, []string{"gone"}) })
	if err != nil || !strings.Contains(printed, "Restored gone: they can sign in again") ||
		!strings.Contains(printed, "Their data came back in: notes") || !strings.Contains(printed, "their data in wiki") {
		t.Fatalf("restore: %v\n%s", err, printed)
	}
	checkSent(t, fake, "GET /api/people", "POST /api/people/40000000-0000-4000-8000-000000000004/restore {}")

	captureStdout(t, func() { err = userRestoreCmd.RunE(userRestoreCmd, []string{"tester2"}) })
	if err == nil || err.Error() != "tester2 is not removed" {
		t.Fatalf("not removed: %v", err)
	}
	captureStdout(t, func() { err = userRestoreCmd.RunE(userRestoreCmd, []string{"nobody"}) })
	if err == nil || !strings.Contains(err.Error(), "not found") {
		t.Fatalf("unknown user: %v", err)
	}
}

func TestUserListAndInfoShowARemoval(t *testing.T) {
	useFakeControlPanel(t, map[string]func(string) (int, string){
		"GET /api/people": answer(200, peopleList),
	})
	var err error
	printed := captureStdout(t, func() { err = userListCmd.RunE(userListCmd, nil) })
	if err != nil || !strings.Contains(printed, "removed, restorable until "+removalDate("2026-12-08T10:00:00.000Z")) {
		t.Fatalf("list: %v\n%s", err, printed)
	}
	printed = captureStdout(t, func() { err = userInfoCmd.RunE(userInfoCmd, []string{"gone"}) })
	if err != nil || !strings.Contains(printed, "youeye user restore gone") {
		t.Fatalf("info: %v\n%s", err, printed)
	}
}
