package cmd

import (
	"reflect"
	"testing"
)

func TestHostGPURowsShowWhichGPUAppsUse(t *testing.T) {
	rows := hostGPURows([]interface{}{
		map[string]interface{}{"vendor": "intel", "driver": "i915", "pci": "0000:00:02.0", "render": "renderD128", "product": "UHD Graphics 620", "supported": true, "used": true},
		map[string]interface{}{"vendor": "amd", "driver": "amdgpu", "pci": "0000:03:00.0", "render": "renderD129", "supported": true, "used": false},
		map[string]interface{}{"vendor": "nvidia", "driver": "nouveau", "pci": "0000:04:00.0", "render": nil, "product": "GA106\x1b[31m", "supported": false},
	})
	want := [][]string{
		{"UHD Graphics 620", "Intel", "i915", "0000:00:02.0", "/dev/dri/renderD128", "yes"},
		{"-", "AMD", "amdgpu", "0000:03:00.0", "/dev/dri/renderD129", "no"},
		{"GA106", "NVIDIA", "nouveau", "0000:04:00.0", "-", "no (not supported)"},
	}
	if !reflect.DeepEqual(rows, want) {
		t.Fatalf("rows = %q, want %q", rows, want)
	}
	if rows := hostGPURows(nil); len(rows) != 0 {
		t.Fatalf("no GPU gave rows %q", rows)
	}
	// A virtual machine's display adapter is listed, but apps can't use it: the command says so under the table.
	display := []interface{}{map[string]interface{}{"vendor": "other", "driver": "bochs-drm", "pci": "0000:00:01.0", "supported": false, "used": false}}
	if anyGPUUsed(display) || !anyGPUUsed([]interface{}{map[string]interface{}{"used": true}}) {
		t.Fatal("anyGPUUsed must say whether apps use one of the GPUs")
	}
}

func TestAppGPUStateSaysWhatTheAppUses(t *testing.T) {
	intel := map[string]interface{}{"vendor": "intel", "product": "UHD Graphics 620"}
	cases := []struct {
		data map[string]interface{}
		want string
	}{
		{map[string]interface{}{"on": true, "active": true, "known": true, "host": intel}, "on, the Intel GPU (UHD Graphics 620)"},
		{map[string]interface{}{"on": true, "active": true, "known": true, "required": true, "host": map[string]interface{}{"vendor": "amd"}}, "on, the AMD GPU; the app needs it"},
		{map[string]interface{}{"on": false, "active": false, "known": true, "host": intel}, "off: the app uses the processor"},
		{map[string]interface{}{"on": false, "active": false, "known": true, "host": nil}, "off: the box has no GPU"},
		{map[string]interface{}{"on": true, "active": false, "known": true, "host": nil}, "on, but the box has no GPU: the app uses the processor until it has one"},
		{map[string]interface{}{"on": true, "active": false, "known": false, "host": nil}, "unknown: the box could not tell whether it has a GPU"},
	}
	for _, c := range cases {
		if got := appGPUState(c.data); got != c.want {
			t.Errorf("appGPUState(%v) = %q, want %q", c.data, got, c.want)
		}
	}
	if got := appGPUUses(map[string]interface{}{"use": []interface{}{"video", "compute"}}); got != "video, machine learning" {
		t.Errorf("uses = %q", got)
	}
}

func TestGPUSwitchArgTakesOnAndOff(t *testing.T) {
	if on, err := gpuSwitchArg("ON"); err != nil || !on {
		t.Fatalf("ON = %v, %v", on, err)
	}
	if on, err := gpuSwitchArg("off"); err != nil || on {
		t.Fatalf("off = %v, %v", on, err)
	}
	if _, err := gpuSwitchArg("yes"); err == nil {
		t.Fatal("yes was taken")
	}
}

func TestAppGPULowMemorySaysWhatStaysOnTheProcessor(t *testing.T) {
	data := map[string]interface{}{"lowMemory": map[string]interface{}{"use": []interface{}{"compute"}, "neededMiB": float64(6144)}}
	if got, want := appGPULowMemory(data), "machine learning: the box has less than 6 GB of memory"; got != want {
		t.Fatalf("appGPULowMemory = %q, want %q", got, want)
	}
	for _, data := range []map[string]interface{}{
		{},
		{"lowMemory": map[string]interface{}{"use": []interface{}{}, "neededMiB": float64(6144)}},
		{"lowMemory": map[string]interface{}{"use": []interface{}{"video"}}},
	} {
		if got := appGPULowMemory(data); got != "" {
			t.Fatalf("appGPULowMemory(%v) = %q, want nothing", data, got)
		}
	}
}
