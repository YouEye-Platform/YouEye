package ociimage

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"regexp"
	"strings"
)

// CLIStore is the Incus image store through the incus command line, as the rest of Spine uses Incus.
type CLIStore struct{}

type cliImage struct {
	Fingerprint string            `json:"fingerprint"`
	Properties  map[string]string `json:"properties"`
}

func (CLIStore) list(ctx context.Context, filter string) ([]cliImage, error) {
	args := []string{"image", "list", "--format", "json"}
	if filter != "" {
		args = append(args, filter)
	}
	out, err := runIncus(ctx, args...)
	if err != nil {
		return nil, err
	}
	var images []cliImage
	if err := json.Unmarshal(out, &images); err != nil {
		return nil, fmt.Errorf("read the Incus image list: %w", err)
	}
	return images, nil
}

func (s CLIStore) FindByDigest(ctx context.Context, digest string) (string, bool, error) {
	images, err := s.list(ctx, "")
	if err != nil {
		return "", false, err
	}
	for _, image := range images {
		if image.Properties["type"] == "oci" && image.Properties[DigestProperty] == digest {
			return image.Fingerprint, true, nil
		}
	}
	return "", false, nil
}

func (s CLIStore) Image(ctx context.Context, fingerprint string) (ImageInfo, bool, error) {
	images, err := s.list(ctx, fingerprint)
	if err != nil {
		return ImageInfo{}, false, err
	}
	for _, image := range images {
		if image.Fingerprint == fingerprint {
			return ImageInfo{Fingerprint: image.Fingerprint, Properties: image.Properties}, true, nil
		}
	}
	return ImageInfo{}, false, nil
}

var importedFingerprint = regexp.MustCompile(`fingerprint:\s*([0-9a-f]{64})`)

func (CLIStore) Import(ctx context.Context, metadataPath, rootfsPath string) (string, error) {
	out, err := runIncus(ctx, "image", "import", metadataPath, rootfsPath)
	if err != nil {
		return "", err
	}
	match := importedFingerprint.FindSubmatch(out)
	if match == nil {
		return "", fmt.Errorf("incus image import gave no fingerprint: %s", strings.TrimSpace(string(out)))
	}
	return string(match[1]), nil
}

func (CLIStore) Delete(ctx context.Context, fingerprint string) error {
	_, err := runIncus(ctx, "image", "delete", fingerprint)
	return err
}

// runIncus runs the incus command line with no input (it reads a YAML document from a non-terminal stdin).
func runIncus(ctx context.Context, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "incus", args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		message := strings.TrimSpace(stderr.String())
		var exitErr *exec.ExitError
		if message != "" && errors.As(err, &exitErr) {
			return nil, fmt.Errorf("incus %s: %s", args[0]+" "+args[1], message)
		}
		return nil, fmt.Errorf("incus %s: %w", args[0]+" "+args[1], err)
	}
	return stdout.Bytes(), nil
}
