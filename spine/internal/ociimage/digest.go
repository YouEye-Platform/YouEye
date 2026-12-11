package ociimage

// ManifestDigest reads the image manifest digest (sha256:…) of an OCI image archive without loading it: what
// Load's expect names for a file whose own sha256 the caller already checked (a release file).
func ManifestDigest(file string) (string, error) {
	a, err := openArchive(file)
	if err != nil {
		return "", err
	}
	defer a.Close()
	img, err := a.resolve()
	if err != nil {
		return "", err
	}
	return img.manifestDigest, nil
}
