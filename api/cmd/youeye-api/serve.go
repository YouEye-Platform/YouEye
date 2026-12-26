package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/youeye-platform/YouEye/api/internal/admintools"
	"github.com/youeye-platform/YouEye/api/internal/apptools"
	"github.com/youeye-platform/YouEye/api/internal/auth"
	"github.com/youeye-platform/YouEye/api/internal/config"
	"github.com/youeye-platform/YouEye/api/internal/mcp"
	"github.com/youeye-platform/YouEye/api/internal/server"
	"github.com/youeye-platform/YouEye/api/internal/tools"
)

// version is set at build time (-ldflags "-X main.version=…").
var version = "dev"

// DefaultConfig is youeye-api's env file, written by Spine into its read-only folder.
const DefaultConfig = "/etc/youeye-api/api.env"

func serve(ctx context.Context, args []string) error {
	flags := flag.NewFlagSet("serve", flag.ContinueOnError)
	configPath := flags.String("config", DefaultConfig, "env file")
	if err := flags.Parse(args); err != nil {
		return err
	}
	env, err := config.Read(*configPath)
	if err != nil {
		return err
	}
	listen := env.Get("LISTEN", ":3005")
	identityURL := env.Get("IDENTITY_URL", "")
	uiURL := env.Get("UI_URL", "")
	identityToken := env.Get("IDENTITY_TOKEN_FILE", "/etc/youeye-api/identity-token")
	uiToken := env.Get("UI_TOKEN_FILE", "/etc/youeye-api/ui-token")
	vaultDir := env.Get("VAULT_DIR", apptools.DefaultVaultDir)
	// The Control Panel's agent door (an admin's agent managing the box); an older env file has none, and the tools
	// then say the box cannot be managed yet.
	controlURL := env.Get("CONTROL_URL", "")
	controlToken := env.Get("CONTROL_TOKEN_FILE", "/etc/youeye-api/control-token")
	if identityURL == "" {
		return errors.New("IDENTITY_URL is not set")
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	identity := auth.Identity{Base: identityURL, Token: readToken(identityToken), HTTP: &http.Client{Timeout: 10 * time.Second}}
	site := auth.NewSiteCache(identity, 30*time.Second)

	resource := func(ctx context.Context) (string, error) {
		s, err := site.Get(ctx)
		return s.Resource, err
	}
	// The person's apps, as YouEye ID lets this caller use them: the apps' tools, the introduction, whoami.
	catalog := apptools.IdentityCatalog{Identity: identity, Resource: resource}

	mcpServer := &mcp.Server{
		Name:    "youeye",
		Version: version,
		Instructions: tools.Introduction{
			Access: catalog,
			SiteName: func(ctx context.Context) (string, error) {
				s, err := site.Get(ctx)
				return s.Name, err
			},
		}.Text,
		Log: log,
	}
	mcpServer.Add(tools.New(tools.Backends{
		Identity: identity,
		UI:       tools.UIClient{Base: uiURL, Token: readToken(uiToken)},
		Host: func(ctx context.Context) (string, error) {
			s, err := site.Get(ctx)
			return s.Host, err
		},
		Resource: resource,
		Access:   catalog,
	}))
	mcpServer.Add(apptools.New(apptools.Options{
		Catalog: catalog,
		Vault:   apptools.Vault{Dir: vaultDir},
		Log:     log,
		Version: version,
	}))

	mcpServer.Add(admintools.New(admintools.Door{Base: controlURL, Token: readToken(controlToken), HTTP: &http.Client{Timeout: 120 * time.Second}}))

	handler := &server.Handler{
		MCP: mcpServer, Checker: identity, Log: log,
		Site: func(ctx context.Context) (server.Site, error) {
			s, err := site.Get(ctx)
			return server.Site{Resource: s.Resource, Issuer: s.Issuer}, err
		},
		Scopes: []string{auth.ScopeAppsRead, auth.ScopeNotificationsRead, auth.ScopeTimelineRead, auth.ScopeBoxManage},
	}
	httpServer := &http.Server{
		Addr: listen, Handler: handler,
		ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 30 * time.Second, WriteTimeout: 150 * time.Second,
		IdleTimeout: 90 * time.Second, MaxHeaderBytes: 64 << 10,
		// Requests run on their own context: a stop (SIGTERM at a restart or a replacement) lets Shutdown finish the
		// ones under way instead of cancelling them.
	}
	errs := make(chan error, 1)
	go func() { errs <- httpServer.ListenAndServe() }()
	log.Info("youeye-api listening", "address", listen, "version", version)
	select {
	case err := <-errs:
		return err
	case <-ctx.Done():
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return httpServer.Shutdown(shutdown)
}

// readToken reads a key file at each use, so a renewed key needs no restart.
func readToken(path string) func() (string, error) {
	return func() (string, error) {
		raw, err := os.ReadFile(path)
		if err != nil {
			return "", err
		}
		value := strings.TrimSpace(string(raw))
		if value == "" {
			return "", fmt.Errorf("%s is empty", path)
		}
		return value, nil
	}
}
