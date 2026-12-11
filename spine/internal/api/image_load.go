package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"path/filepath"
	"strings"

	"github.com/youeye-platform/YouEye/spine/internal/ociimage"
)

// imageLoader loads an OCI image archive into Incus (ociimage.Loader.Load).
type imageLoader func(ctx context.Context, file, expect string) (ociimage.Result, error)

func defaultImageLoader(ctx context.Context, file, expect string) (ociimage.Result, error) {
	return ociimage.NewLoader().Load(ctx, file, expect)
}

// imageLoadRoot is the only folder the API loads image files from: the box's data folder, which the Control Panel
// shares. The command line (youeye image load) takes any file root names.
var imageLoadRoot = "/var/lib/youeye"

type imageLoadRequest struct {
	Path   string `json:"path"`
	Expect string `json:"expect"`
}

var imageLoadStatus = map[string]int{
	ociimage.CodeInvalidRequest: http.StatusBadRequest,
	ociimage.CodeDigestMismatch: http.StatusConflict,
	ociimage.CodeInvalidArchive: http.StatusUnprocessableEntity,
	ociimage.CodeNoSpace:        http.StatusInsufficientStorage,
}

// handleImageLoad is POST /api/appliance/images/load {path, expect}: load the OCI image archive at path (below
// /var/lib/youeye) into Incus when it is the image expect (sha256:<manifest digest>) names, and answer {digest,
// fingerprint, reused}. Refusals answer {code, error}: invalid_request 400, digest_mismatch 409, invalid_archive 422,
// no_space 507.
func (s *Server) handleImageLoad(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		errorResponse(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.requireSealedAppliance(w) {
		return
	}
	var request imageLoadRequest
	decoder := json.NewDecoder(io.LimitReader(r.Body, 8*1024))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil {
		imageLoadRefusal(w, ociimage.CodeInvalidRequest, "invalid image load request")
		return
	}
	file, err := imageLoadPath(request.Path)
	if err != nil {
		imageLoadRefusal(w, ociimage.CodeInvalidRequest, err.Error())
		return
	}
	result, err := s.imageLoader(stepRequestContext(r), file, request.Expect)
	var refusal *ociimage.Error
	if errors.As(err, &refusal) {
		imageLoadRefusal(w, refusal.Code, refusal.Message)
		return
	}
	if err != nil {
		errorResponse(w, err.Error(), http.StatusInternalServerError)
		return
	}
	jsonResponse(w, result)
}

func imageLoadRefusal(w http.ResponseWriter, code, message string) {
	status, ok := imageLoadStatus[code]
	if !ok {
		status = http.StatusBadRequest
	}
	jsonStatusResponse(w, map[string]string{"code": code, "error": message}, status)
}

// imageLoadPath resolves the requested file and keeps it inside imageLoadRoot, links included.
func imageLoadPath(requested string) (string, error) {
	if requested == "" || !filepath.IsAbs(requested) {
		return "", errors.New("path must be an absolute path below " + imageLoadRoot)
	}
	resolved, err := filepath.EvalSymlinks(filepath.Clean(requested))
	if err != nil {
		return "", errors.New("the image file " + requested + " cannot be read")
	}
	root, err := filepath.EvalSymlinks(imageLoadRoot)
	if err != nil {
		return "", errors.New("the data folder " + imageLoadRoot + " cannot be read")
	}
	if !strings.HasPrefix(resolved, root+string(filepath.Separator)) {
		return "", errors.New("path must be a file below " + imageLoadRoot)
	}
	return resolved, nil
}
