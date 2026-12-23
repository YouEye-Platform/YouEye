package cmd

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAppInstallFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "notes-1.0.0.youeye-app")
	if err := os.WriteFile(path, []byte("FILE"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { appFileTrusted, appFileAllowSetup, appFileAllowFolders = false, false, false })
	preview := `{"token":"11111111-2222-3333-4444-555555555555","mode":"install","app":{"id":"notes","name":"Notes","version":"1.0.0"},"setups":[]}`
	fake := useFakeControlPanel(t, map[string]func(string) (int, string){
		"POST /api/market/app-file/upload?name=notes-1.0.0.youeye-app":     answer(200, preview),
		"POST /api/market/app-file/11111111-2222-3333-4444-555555555555":   answer(200, `{"sourceId":"file:notes","appId":"notes","mode":"install"}`),
		"POST /api/market/install":                                         answer(409, `{"error":"Port 80 is taken","code":"port-taken"}`),
		"DELETE /api/market/app-file/11111111-2222-3333-4444-555555555555": answer(200, `{"status":"discarded"}`),
	})

	// Without --i-trust-this-file: refused, nothing sent.
	var err error
	captureStdout(t, func() { err = appInstallFileCmd.RunE(appInstallFileCmd, []string{path}) })
	if err == nil || !strings.Contains(err.Error(), "--i-trust-this-file") {
		t.Fatalf("without trust: %v", err)
	}
	checkSent(t, fake)

	// The file as its body, then the owner's yes, then the install from the file's source with the consent.
	appFileTrusted = true
	captureStdout(t, func() { err = appInstallFileCmd.RunE(appInstallFileCmd, []string{path}) })
	if err == nil || !strings.Contains(err.Error(), "Port 80 is taken") {
		t.Fatalf("install: %v", err)
	}
	checkSent(t, fake,
		"POST /api/market/app-file/upload?name=notes-1.0.0.youeye-app FILE",
		`POST /api/market/app-file/11111111-2222-3333-4444-555555555555 {"allowSetup":false}`,
		`POST /api/market/install {"acceptUnverifiedPublisher":true,"allowSetup":false,"appId":"notes","sourceId":"file:notes"}`,
	)

	// A file with setup files and no --allow-setup: the upload is discarded and the reason given.
	fake.routes["POST /api/market/app-file/upload?name=notes-1.0.0.youeye-app"] = answer(200,
		strings.Replace(preview, `"setups":[]`, `"setups":[{"name":"setup/install.yaml","for":"install"}]`, 1))
	captureStdout(t, func() { err = appInstallFileCmd.RunE(appInstallFileCmd, []string{path}) })
	if err == nil || !strings.Contains(err.Error(), "--allow-setup") || !strings.Contains(err.Error(), "setup/install.yaml") {
		t.Fatalf("setup files: %v", err)
	}
	checkSent(t, fake,
		"POST /api/market/app-file/upload?name=notes-1.0.0.youeye-app FILE",
		"DELETE /api/market/app-file/11111111-2222-3333-4444-555555555555",
	)

	// The Control Panel's refusal (a tampered image, an older version) is shown as it said it.
	fake.routes["POST /api/market/app-file/upload?name=notes-1.0.0.youeye-app"] = answer(422,
		`{"error":"image.tar holds the image sha256:eee, not the one the manifest names (sha256:ddd)","code":"image-mismatch"}`)
	captureStdout(t, func() { err = appInstallFileCmd.RunE(appInstallFileCmd, []string{path}) })
	if err == nil || err.Error() != "image.tar holds the image sha256:eee, not the one the manifest names (sha256:ddd)" {
		t.Fatalf("refusal: %v", err)
	}
	fake.take()

	// An update that wants more of the household folders: --allow-folders goes with it.
	fake.routes["POST /api/market/app-file/upload?name=notes-1.0.0.youeye-app"] = answer(200, strings.Replace(preview, `"install"`, `"update"`, 1))
	fake.routes["POST /api/market/update"] = answer(409, `{"error":"stop here","code":"folders-widened"}`)
	appFileAllowFolders = true
	captureStdout(t, func() { err = appInstallFileCmd.RunE(appInstallFileCmd, []string{path}) })
	if err == nil {
		t.Fatal("the update went on")
	}
	if sent := strings.Join(fake.take(), "\n"); !strings.Contains(sent, `"allowFolders":true`) {
		t.Fatalf("sent:\n%s", sent)
	}

	// A folder is not a file.
	captureStdout(t, func() { err = appInstallFileCmd.RunE(appInstallFileCmd, []string{dir}) })
	if err == nil || !strings.Contains(err.Error(), "is not a file") {
		t.Fatalf("folder: %v", err)
	}
}
