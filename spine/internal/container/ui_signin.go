package container

import (
	"context"
	"os"

	"github.com/youeye-platform/YouEye/spine/internal/corepart"
)

// uiSignInKeys are the dashboard's YouEye ID client settings in its env file.
var uiSignInKeys = map[string]bool{"IDENTITY_CLIENT_ID": true, "IDENTITY_CLIENT_SECRET": true}

// dropUISignIn rewrites the dashboard's env file on the host without its YouEye ID client and reports whether it
// changed. Everything else stays (the database, the JWT secret, its address): the dashboard keeps running on them.
// No file: nothing to drop.
func dropUISignIn(path string) (bool, error) {
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var kept corepart.Env
	for _, pair := range corepart.ParseEnv(raw) {
		if !uiSignInKeys[pair[0]] {
			kept = append(kept, pair)
		}
	}
	return corepart.WriteEnv(path, kept)
}

// TurnOffUISignIn is what turning the dashboard off does in Spine (the Control Panel has removed its Caddy route
// and its YouEye ID client): youeye-ui loses its sign-in settings and restarts on the rest. It stays running and
// starts at boot, because a System update checks, replaces and health-checks the dashboard like the Control Panel;
// a stopped youeye-ui would hold every update. Turning it on again writes the settings back.
func TurnOffUISignIn(ctx context.Context) error {
	return turnOffUISignIn(ctx, UIEnvHostPath, EnsureUI)
}

func turnOffUISignIn(ctx context.Context, hostEnv string, ensure func(context.Context, UIOptions) error) error {
	if _, err := dropUISignIn(hostEnv); err != nil {
		return err
	}
	// EnsureUI copies the host file into the dashboard's folder and restarts it to read it.
	return ensure(ctx, UIOptions{Start: true, Restart: true})
}
