package cmd

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/spf13/cobra"
	"github.com/youeye-platform/YouEye/spine/internal/ociimage"
	"github.com/youeye-platform/YouEye/spine/internal/output"
)

var (
	imageLoadExpect string
	imageLoadJSON   bool
)

var imageCmd = &cobra.Command{
	Use:   "image",
	Short: "Container images that come as files",
}

var imageLoadCmd = &cobra.Command{
	Use:   "load <file> --expect sha256:<digest>",
	Short: "Load an OCI image archive into Incus",
	Long: `Load an OCI image archive (an OCI image layout in one tar, as skopeo
"oci-archive:", docker save or YouEye's image build write it) into Incus as an
application-container image.

The file must be the image --expect names: its manifest digest, as the build
printed it. Anything else is refused before anything is written. An image Incus
already has is reused. Prints the Incus image fingerprint.`,
	Args: cobra.ExactArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		if os.Geteuid() != 0 {
			return errors.New("youeye image load must run as root")
		}
		file, err := filepath.Abs(args[0])
		if err != nil {
			return err
		}
		result, err := ociimage.NewLoader().Load(context.Background(), file, imageLoadExpect)
		if err != nil {
			return err
		}
		if imageLoadJSON {
			encoder := json.NewEncoder(os.Stdout)
			encoder.SetIndent("", "  ")
			return encoder.Encode(result)
		}
		if result.Reused {
			output.Success(fmt.Sprintf("Image %s is already loaded", result.Digest))
		} else {
			output.Success(fmt.Sprintf("Loaded image %s", result.Digest))
		}
		output.StatusLine("Fingerprint", result.Fingerprint, "")
		return nil
	},
}

func init() {
	imageLoadCmd.Flags().StringVar(&imageLoadExpect, "expect", "", "the image's manifest digest (sha256:<64 hex>)")
	_ = imageLoadCmd.MarkFlagRequired("expect")
	imageLoadCmd.Flags().BoolVar(&imageLoadJSON, "json", false, "print the result as JSON")
	imageCmd.AddCommand(imageLoadCmd)
}
