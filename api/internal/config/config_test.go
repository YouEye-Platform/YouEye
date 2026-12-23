package config

import "testing"

func TestParse(t *testing.T) {
	env := Parse("# comment\nA='x y'\nexport B=\"z\"\nC=plain\n\nD=\nbroken\n")
	for name, want := range map[string]string{"A": "x y", "B": "z", "C": "plain", "D": ""} {
		if env[name] != want {
			t.Fatalf("%s = %q, want %q", name, env[name], want)
		}
	}
	if env.Get("D", "fallback") != "fallback" || env.Get("missing", "f") != "f" {
		t.Fatal("Get fallback")
	}
}
