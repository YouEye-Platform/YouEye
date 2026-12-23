// Package config reads youeye-api's env file: KEY='value' lines as Spine writes them (corepart.Env.Render), also
// unquoted and double-quoted values and comments.
package config

import (
	"fmt"
	"os"
	"strings"
)

// Env is an env file's values.
type Env map[string]string

// Get is a value, or fallback when it is missing or empty.
func (e Env) Get(name, fallback string) string {
	if value := e[name]; value != "" {
		return value
	}
	return fallback
}

// Parse reads env file text.
func Parse(data string) Env {
	env := Env{}
	for _, line := range strings.Split(data, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "export ")
		name, value, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		name, value = strings.TrimSpace(name), strings.TrimSpace(value)
		if len(value) >= 2 && (value[0] == '\'' && value[len(value)-1] == '\'' || value[0] == '"' && value[len(value)-1] == '"') {
			value = value[1 : len(value)-1]
		}
		env[name] = value
	}
	return env
}

// Read reads an env file.
func Read(path string) (Env, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", path, err)
	}
	return Parse(string(data)), nil
}
