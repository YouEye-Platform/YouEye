// offline-bundle packs an offline installer's files for one release
// (docs/releases.md, "The offline installer"): the channel's YouEye release and
// everything a fresh box downloads for it, written as the folder the release's
// ISO carries at /offline. It runs where the release files can be read; the ISO
// itself is made by appending this folder to the release's own ISO.
//
//	offline-bundle --repository URL --channel beta [--version V] --out DIR \
//	  [--image REF@sha256:DIGEST]... [--market URL] [--no-pointer]
package main

import (
	"context"
	"flag"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/releasecache/offlinepack"
)

type list []string

func (l *list) String() string     { return strings.Join(*l, ",") }
func (l *list) Set(v string) error { *l = append(*l, v); return nil }

func main() {
	var opts offlinepack.Options
	var images list
	flag.StringVar(&opts.Repository, "repository", releasecache.OfficialRepository, "the repository the box follows")
	flag.StringVar(&opts.Channel, "channel", "", "the channel whose release is packed (the box follows it)")
	flag.StringVar(&opts.Version, "version", "", "refuse unless the channel holds this version")
	flag.StringVar(&opts.Out, "out", "", "the folder to write (must not exist)")
	flag.StringVar(&opts.Market, "market", "", "the Market whose files the bundle carries (empty: none)")
	flag.Var(&images, "image", "a system image pinned by digest, pulled as an OCI archive (repeat)")
	flag.BoolVar(&opts.NoPointer, "no-pointer", false, "leave YouEye AI out")
	quiet := flag.Bool("quiet", false, "no line per file")
	flag.Parse()
	if opts.Channel == "" || opts.Out == "" || flag.NArg() != 0 {
		flag.Usage()
		os.Exit(2)
	}
	opts.Images = images
	if !*quiet {
		opts.Log = func(line string) { fmt.Fprintln(os.Stderr, line) }
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	client := &http.Client{Timeout: 30 * time.Minute}
	media, err := offlinepack.Pack(ctx, client, opts)
	if err != nil {
		fmt.Fprintln(os.Stderr, "offline-bundle:", err)
		os.Exit(1)
	}
	fmt.Printf("packed YouEye %s (%s) for %s: %d files, %d bytes in %s\n", media.Bundle.YouEye.Version, media.Bundle.Channel,
		media.Bundle.Repository, len(media.Index.Objects), media.Bundle.Bytes, opts.Out)
}
