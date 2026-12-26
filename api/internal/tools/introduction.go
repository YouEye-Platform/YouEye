package tools

import (
	"context"
	"fmt"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/youeye-platform/YouEye/api/internal/apptools"
	"github.com/youeye-platform/YouEye/api/internal/auth"
	"github.com/youeye-platform/YouEye/api/internal/mcp"
)

// Access answers which apps a caller may use now, and which the person kept back (apptools.IdentityCatalog).
type Access interface {
	Access(ctx context.Context, caller *auth.Caller) (apptools.Access, error)
}

const (
	// MaxIntroduction is the most characters an introduction has: agents cut longer ones.
	MaxIntroduction = 2000
	// accessTimeout is how long the introduction and whoami wait for YouEye ID to say which apps the caller may use.
	accessTimeout = 3 * time.Second
	maxName       = 60
)

// GeneralIntroduction is what the server says of itself when it cannot say what this caller may do.
const GeneralIntroduction = "YouEye is a person's own home server. These tools act there as the person who connected this agent, " +
	"with their own sign-in in each app, and only where the person allowed it. Call whoami first: it says who they are and " +
	"what this agent may do. App tools are named <app>__<tool>. Call youeye_guide to learn how to work with YouEye: apps " +
	"that need a key, requests that wait for the person, and what to say when something is not allowed."

// Introduction is how the server introduces itself to one caller (initialize's instructions).
type Introduction struct {
	Access Access
	// SiteName is the box's own name ("" when it has none).
	SiteName func(ctx context.Context) (string, error)
	// Timeout is how long YouEye ID may take to answer (default 3 seconds); then the general text goes out.
	Timeout time.Duration
}

// Text is the introduction, at most MaxIntroduction characters: whose box this is, which apps the caller may read,
// which it may change and which it may not use, whether it manages the box, and where the person changes that.
func (i Introduction) Text(ctx context.Context, call *mcp.Call) string {
	if call == nil || call.Caller == nil || i.Access == nil || i.SiteName == nil {
		return GeneralIntroduction
	}
	timeout := i.Timeout
	if timeout == 0 {
		timeout = accessTimeout
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	site, err := i.SiteName(ctx)
	if err != nil {
		return GeneralIntroduction
	}
	access, err := i.Access.Access(ctx, call.Caller)
	if err != nil {
		return GeneralIntroduction
	}
	return introduce(site, call.Caller, access)
}

func quoted(name string) string {
	return `"` + strings.ReplaceAll(mcp.Line(name, maxName), `"`, "'") + `"`
}

func introduce(site string, caller *auth.Caller, access apptools.Access) string {
	var read, change, others []string
	for _, app := range access.Given {
		if app.Access == auth.AppChange {
			change = append(change, appLabel(app))
		} else {
			read = append(read, appLabel(app))
		}
	}
	for _, app := range access.Others {
		others = append(others, appLabel(app))
	}

	who := quoted(caller.Username)
	if name := mcp.Line(caller.Name, maxName); name != "" && name != caller.Username {
		who = quoted(name) + " (user name " + who + ")"
	}
	if caller.Admin {
		who += ", an admin of the box"
	}
	first := "YouEye is a person's own home server. "
	if mcp.Line(site, maxName) != "" {
		first = "YouEye is a person's own home server; this one is named " + quoted(site) + ". "
	}
	first += "You act there as " + who + ", with their own sign-in in each app."

	// The lists take what the rest leaves, the more important ones first.
	more := "whoami"
	if caller.Has(auth.ScopeAppsRead) {
		more = "list_my_apps"
	}
	type list struct {
		before string
		names  []string
	}
	var lists []list
	if len(change) > 0 {
		lists = append(lists, list{"Apps you may read and change (add, change and delete things): ", change})
	}
	if len(read) > 0 {
		lists = append(lists, list{"Apps you may only read: ", read})
	}
	if len(others) > 0 {
		lists = append(lists, list{"Apps you may NOT use, as the person has not allowed them: ", others})
	}
	var last []string
	if len(change)+len(read) == 0 {
		last = append(last, "You may not use any app yet.")
	} else {
		last = append(last, "App tools are named <app>__<tool>.")
	}
	if !access.OthersKnown {
		last = append(last, "You may not see which other apps the person has.")
	}
	last = append(last, manageLine(caller),
		"The person changes what you may do in YouEye: "+caller.AccessPlace()+". When something you need is not allowed, tell them that; don't look for another way in.",
		"This is how it was when you connected: whoami has the current state, and youeye_guide says how to work with YouEye.")

	room := MaxIntroduction - length(first) - length(strings.Join(last, "\n")) - 2
	for _, l := range lists {
		room -= length(l.before) + 2 // its full stop and line break
	}
	lines := []string{first}
	for n, l := range lists {
		names := fit(l.names, room/(len(lists)-n), more)
		room -= length(names)
		lines = append(lines, l.before+names+".")
	}
	return strings.Join(append(lines, last...), "\n")
}

func appLabel(app apptools.App) string {
	if name := mcp.Line(app.Name, maxName); name != "" {
		return name
	}
	return app.ID
}

func manageLine(caller *auth.Caller) string {
	held := false
	for _, scope := range caller.Scopes {
		held = held || scope == auth.ScopeBoxManage
	}
	switch {
	case caller.Has(auth.ScopeBoxManage):
		return "You may manage the box: install, update, start, stop and remove apps, read their logs, start backups and update " +
			"YouEye. It affects everyone there. Some of it waits until the person allows it on the box (check_request)."
	case held && caller.Admin && caller.Kind == auth.KindAgent:
		return "You may manage the box only from its home network, and you are connected from elsewhere now."
	}
	return "You may not manage the box (install, update or remove apps, update YouEye, backups)."
}

// length counts characters as agents do (UTF-16 units).
func length(text string) int { return len(utf16.Encode([]rune(text))) }

// fit joins names within room characters; names that don't fit are counted, with the tool that lists them all.
func fit(names []string, room int, tool string) string {
	all := strings.Join(names, ", ")
	if length(all) <= room {
		return all
	}
	for n := len(names) - 1; n > 0; n-- {
		if text := fmt.Sprintf("%s and %d more: %s", strings.Join(names[:n], ", "), len(names)-n, tool); length(text) <= room {
			return text
		}
	}
	return fmt.Sprintf("%d apps: %s", len(names), tool)
}
