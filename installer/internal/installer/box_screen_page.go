package installer

import (
	"bytes"
	"fmt"
	"image"
	"image/png"
	"io"
	"os"
	"time"

	"github.com/youeye-platform/YouEye/installer/internal/boxscreen"
	"github.com/youeye-platform/YouEye/releasecache"
)

// What the box's screen can find wrong itself (applianceConsoleSnapshot.Attention).
const (
	// consoleStartStopped: the system gave up starting (emergency.target).
	consoleStartStopped = "start"
	// consoleDashboardDown: the dashboard has not answered for a long time.
	consoleDashboardDown = "dashboard"
)

// boxPage is what the box's screen shows for a snapshot. logo is the server's
// own (nil: its name). network says whether N does something now. notice is one
// sentence about something that just happened at this screen.
func boxPage(snapshot applianceConsoleSnapshot, logo image.Image, network bool, notice string, now time.Time) boxscreen.Page {
	page := boxscreen.Page{Logo: logo, Name: snapshot.SiteName, Keys: []boxscreen.Key{{Key: "Ctrl+Alt+F2", Does: "terminal"}, {Key: "S", Does: "screen off"}}}
	if network {
		page.Keys = append(page.Keys, boxscreen.Key{Key: "N", Does: "network"})
	}
	if snapshot.Release != "" {
		page.Version = releasecache.DisplayVersion(snapshot.Release)
	}
	if snapshot.OverlayArtifact != "" {
		page.Version += " (development)"
	}
	setUp := snapshot.Complete && !snapshot.InSetup()
	if !setUp {
		// The box has no name yet, or not for good.
		page.Logo, page.Name = nil, ""
		page.Title = "Setting up your server"
		if snapshot.Complete {
			page.Title = setupUnfinishedTitle
			if snapshot.ConsoleUnclaimed {
				page.Title = "Ready to set up"
			}
		}
	}
	local := "http://" + valueOr(snapshot.LocalName, "youeye.local")
	byNumber := "http://" + snapshot.IPv4Address
	pressN := func(otherwise string) string {
		if network {
			return "Press N to set the network up."
		}
		return otherwise
	}

	switch {
	case snapshot.OwnerResetCode != "":
		page.Status, page.Tone = "Owner password reset", boxscreen.ToneWarn
		page.Heading, page.Code = snapshot.OwnerResetCode, true
		// The reset page answers only on the box's own address (not its name).
		page.Body = []string{"Open https://" + snapshot.IPv4Address + "/settings/reset-owner and enter this code.", "It works once, for 24 hours."}
		if snapshot.IPv4Address == "" {
			page.Body[0] = "The box has no network yet. The page to enter this code opens on its IP address."
		}
	case snapshot.Attention == consoleStartStopped:
		page.Status, page.Tone = "Needs attention", boxscreen.ToneBad
		page.Heading = "The box did not start"
		page.Body = []string{"Restart the box. If it stays like this, hold Space while it starts and choose YouEye Recovery."}
	case snapshot.Waiting && !snapshot.Complete:
		// One sentence says what is missing; nothing has to be pressed.
		page.Heading, page.Body = snapshot.Title, []string{snapshot.Detail}
	case snapshot.Stage == "needs_attention" && !snapshot.Complete:
		page.Status, page.Tone = "Needs attention", boxscreen.ToneBad
		page.Heading = "The installation stopped"
		page.Body = []string{"Check the network cable and the internet connection."}
		if snapshot.Title != "" {
			page.Heading, page.Body = snapshot.Title, []string{snapshot.Detail}
		}
		if snapshot.IPv4Address != "" {
			page.Body = append(page.Body, "Then open "+local+" or "+byNumber+" and press Try again.")
			page.QR = byNumber
		}
	case snapshot.NetworkPhase == "needs_attention":
		page.Status, page.Tone = "Needs attention", boxscreen.ToneBad
		page.Heading = "The network needs attention"
		if snapshot.NetworkDetail != "" {
			page.Body = append(page.Body, snapshot.NetworkDetail)
		}
		page.Body = append(page.Body, pressN("Check the cable or the Wi-Fi. An admin can set the network up in the terminal: sudo youeye-installer network"))
	case snapshot.Attention == consoleDashboardDown:
		page.Status, page.Tone = "Needs attention", boxscreen.ToneBad
		page.Heading = "The dashboard does not answer"
		page.Body = []string{"Restart the box. If it stays like this, open the terminal and run: sudo youeye status"}
	case !setUp && snapshot.IPv4Address == "":
		page.Heading = "Waiting for the network"
		page.Body = []string{"Check the cable."}
		if network {
			page.Body = []string{"Check the cable, or press N to set the network up."}
			if snapshot.HasRadio {
				page.Body = []string{"Check the cable, or press N to choose a Wi-Fi."}
			}
		}
		if !snapshot.Complete && snapshot.Detail != "" {
			page.Status, page.Tone = snapshot.Detail, boxscreen.ToneWork
		}
	case !setUp:
		page.Heading, page.QR = local, byNumber
		page.Body = []string{"or " + byNumber, "Scan the code, or open the address on any device at home."}
		if !snapshot.Complete {
			page.Status, page.Tone = valueOr(snapshot.Detail, "Starting"), boxscreen.ToneWork
			page.Body[1] = "Scan the code to follow along on your phone."
		} else if !snapshot.ConsoleUnclaimed {
			page.Body[1] = setupUnfinishedDetail
		}
		if len(snapshot.CAFingerprint) == 95 {
			page.Fingerprint = []string{snapshot.CAFingerprint[:47], snapshot.CAFingerprint[48:]}
		}
	default:
		if snapshot.Domain != "" {
			page.Address = "https://" + snapshot.Domain
		}
		switch {
		case notice != "":
			page.Note = notice
		case snapshot.IPv4Address == "":
			page.Note = boxScreenOffline
		case snapshot.NetworkChangeWaiting():
			page.Note = "New network setting: press Keep in Settings within " + timeLeft(snapshot.NetworkChangeKeepBy, now) + ", or the old one comes back."
			if network {
				page.Note = "New network setting: press N, or Keep in Settings, within " + timeLeft(snapshot.NetworkChangeKeepBy, now) + ", or the old one comes back."
			}
		}
		if page.Name == "" && page.Address == "" {
			// Its settings can't be read (yet): the product's name, as on the
			// text console.
			page.Name = "YouEye"
		}
		return page
	}
	switch {
	case notice != "":
		page.Body = append(page.Body, notice)
	case network && snapshot.NetworkChangeWaiting() && snapshot.OwnerResetCode == "":
		// Without a dashboard this is the only place that says it.
		page.Body = append(page.Body, "New network setting: press N within "+timeLeft(snapshot.NetworkChangeKeepBy, now)+" to keep it, or the old one comes back.")
	}
	return page
}

// timeLeft is the time until end in minutes and seconds.
func timeLeft(end, now time.Time) string {
	left := max(0, end.Sub(now).Round(time.Second))
	return fmt.Sprintf("%d:%02d", int(left.Minutes()), int(left.Seconds())%60)
}

// The server's logo is a picture the dashboard draws into its data folder. A
// container writes that folder and this program reads it as root, so nothing in
// it is trusted: not where a name leads, not how big the picture says it is.
const (
	serverLogoFolder = "/var/lib/youeye/ui-data"
	serverLogoName   = "branding/screen-logo.png"
	serverLogoBytes  = 4 << 20
)

// serverLogo reads the logo again only when the file changed.
type serverLogo struct {
	folder  string
	picture image.Image
	size    int64
	changed time.Time
}

// read returns the logo, or nil when there is none that can be shown.
func (logo *serverLogo) read() image.Image {
	picture, err := logo.load()
	if err != nil {
		*logo = serverLogo{folder: logo.folder}
		return nil
	}
	return picture
}

func (logo *serverLogo) load() (image.Image, error) {
	// A link in the folder can't lead out of it.
	root, err := os.OpenRoot(logo.folder)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	// Before opening it: opening a pipe would wait for its other end.
	info, err := root.Lstat(serverLogoName)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > serverLogoBytes {
		return nil, fmt.Errorf("%s is not a small file", serverLogoName)
	}
	if logo.picture != nil && info.Size() == logo.size && info.ModTime().Equal(logo.changed) {
		return logo.picture, nil
	}
	file, err := root.OpenFile(serverLogoName, os.O_RDONLY|openNoWait, 0)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	if opened, err := file.Stat(); err != nil || !os.SameFile(info, opened) {
		return nil, fmt.Errorf("%s changed while it was opened", serverLogoName)
	}
	raw, err := io.ReadAll(io.LimitReader(file, serverLogoBytes+1))
	if err != nil || len(raw) > serverLogoBytes {
		return nil, fmt.Errorf("read %s: %w", serverLogoName, err)
	}
	header, err := png.DecodeConfig(bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	if header.Width < 1 || header.Height < 1 || header.Width > boxscreen.LogoWidth || header.Height > boxscreen.LogoHeight {
		return nil, fmt.Errorf("the logo is %dx%d pixels", header.Width, header.Height)
	}
	picture, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	logo.picture, logo.size, logo.changed = picture, info.Size(), info.ModTime()
	return picture, nil
}
