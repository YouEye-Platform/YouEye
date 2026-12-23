package admintools

import "github.com/youeye-platform/YouEye/api/internal/mcp"

type spec struct {
	name, title, description, schema string
	annotations                      mcp.Annotations
}

const (
	noArgs      = `{"type":"object","properties":{},"additionalProperties":false}`
	appProp     = `"app":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,62}$","description":"The app's id (list_box_apps or list_market_apps)."}`
	appArgs     = `{"type":"object","properties":{` + appProp + `},"required":["app"],"additionalProperties":false}`
	sourceProps = `"manifest":{"type":"string","maxLength":262144,"description":"The app's youeye-app.yaml, as text."},` +
		`"setups":{"type":"object","additionalProperties":{"type":"string","maxLength":262144},"maxProperties":20,` +
		`"description":"Its setup files: name → text."}`
)

// changes is a tool that changes the box but removes nothing.
func changes(idempotent bool) mcp.Annotations {
	return mcp.Annotations{ReadOnly: mcp.False, Destructive: mcp.False, Idempotent: &idempotent, OpenWorld: mcp.False}
}

// destructive is a tool whose action can remove things; it only asks, and the person allows it on the box.
func destructive() mcp.Annotations {
	return mcp.Annotations{ReadOnly: mcp.False, Destructive: mcp.True, Idempotent: mcp.False, OpenWorld: mcp.False}
}

// readsOutside is a read that reaches outside the box (image registries).
func readsOutside() mcp.Annotations {
	a := mcp.ReadOnly()
	a.OpenWorld = mcp.True
	return a
}

var specs = []spec{
	{
		name: "list_market_apps", title: "Apps in the Market",
		description: "Search the apps this box can install: the markets it follows, apps added by address and drafts. " +
			"Each says whether it is installed. At most 50; give a query for the others.",
		schema:      `{"type":"object","properties":{"query":{"type":"string","maxLength":100,"description":"Words of the name, id, description or category."}},"additionalProperties":false}`,
		annotations: mcp.ReadOnly(),
	},
	{
		name: "list_box_apps", title: "Installed apps",
		description: "Every app installed on the box (for everyone): version, whether an update is ready, health and where it came from.",
		schema:      noArgs, annotations: mcp.ReadOnly(),
	},
	{
		name: "app_status", title: "App status",
		description: "One installed app: running or stopped, its health, version and each container's state.",
		schema:      appArgs, annotations: mcp.ReadOnly(),
	},
	{
		name: "app_logs", title: "App logs",
		description: "The last lines of an installed app's logs, per container. Secrets, keys and addresses are redacted.",
		schema:      `{"type":"object","properties":{` + appProp + `,"lines":{"type":"integer","minimum":1,"maximum":500,"description":"How many lines per container (default 100)."}},"required":["app"],"additionalProperties":false}`,
		annotations: mcp.ReadOnly(),
	},
	{
		name: "install_app", title: "Install an app",
		description: "Queue an app's install, as the Market does for the person (the app is for everyone on the box). " +
			"Answers a job; check_job tells how it goes. An app the Market would ask the person about first (added by address, " +
			"a draft, or with setup files that run inside its containers) waits for the person to allow it on the box: " +
			"it answers a request id, and check_request tells the outcome and the job. Inputs an app asks for are given in the Market.",
		schema: `{"type":"object","properties":{` + appProp + `,` +
			`"source":{"type":"string","maxLength":200,"description":"Where it comes from (list_market_apps' source_id); the official market when not given."},` +
			`"subdomain":{"type":"string","maxLength":63,"description":"Its address on the box (the app's own when not given)."}` +
			`},"required":["app"],"additionalProperties":false}`,
		annotations: mcp.Annotations{ReadOnly: mcp.False, Destructive: mcp.False, Idempotent: mcp.False, OpenWorld: mcp.True},
	},
	{
		name: "update_app", title: "Update an app",
		description: "Queue the update of an installed app to the version its source offers (for a draft: the saved draft). " +
			"Answers a job; check_job tells how it goes. The app's data is kept, and a failed update goes back. " +
			"An app added by address or a draft, or an update with new or changed setup files, waits for the person to allow it " +
			"on the box (a request id; check_request).",
		schema:      appArgs,
		annotations: mcp.Annotations{ReadOnly: mcp.False, Destructive: mcp.False, Idempotent: mcp.False, OpenWorld: mcp.True},
	},
	{
		name: "start_app", title: "Start an app",
		description: "Start an installed app that is stopped.",
		schema:      appArgs, annotations: changes(true),
	},
	{
		name: "stop_app", title: "Stop an app",
		description: "Stop an installed app for everyone; its data stays. start_app starts it again.",
		schema:      appArgs, annotations: changes(true),
	},
	{
		name: "check_job", title: "Check a job",
		description: "How an install or update the agent queued goes: waiting, running (with its progress), done or failed (with why).",
		schema:      `{"type":"object","properties":{"job":{"type":"string","maxLength":100,"description":"The job id install_app or update_app answered."}},"required":["job"],"additionalProperties":false}`,
		annotations: mcp.ReadOnly(),
	},
	{
		name: "uninstall_app", title: "Uninstall an app",
		description: "Ask to remove an app from the box (for everyone). Nothing happens until the person allows it on the box: " +
			"this answers a request id at once, and check_request tells whether it was allowed, denied or expired (after 10 minutes). " +
			"Its data is kept unless delete_data is true.",
		schema:      `{"type":"object","properties":{` + appProp + `,"delete_data":{"type":"boolean","description":"Delete the app's data too (it cannot be undone)."}},"required":["app"],"additionalProperties":false}`,
		annotations: destructive(),
	},
	{
		name: "check_youeye_update", title: "Check for a YouEye update",
		description: "The YouEye release installed, the one on offer, and an update under way.",
		schema:      noArgs, annotations: mcp.ReadOnly(),
	},
	{
		name: "start_youeye_update", title: "Update YouEye",
		description: "Ask to update the box to the YouEye release on offer. Nothing happens until the person allows it on the box: " +
			"this answers a request id at once, and check_request tells the outcome. Apps may be unavailable for a few minutes.",
		schema: noArgs, annotations: destructive(),
	},
	{
		name: "check_request", title: "Check a request",
		description: "Whether a request that waits for the person (uninstall_app, start_youeye_update) was allowed, denied or expired, and how it ended.",
		schema:      `{"type":"object","properties":{"request":{"type":"string","maxLength":64,"description":"The request id the tool answered."}},"required":["request"],"additionalProperties":false}`,
		annotations: mcp.ReadOnly(),
	},
	{
		name: "list_backups", title: "Backups",
		description: "Whether backups are set up and scheduled, the backup drives, the latest backup points and a backup under way.",
		schema:      noArgs, annotations: mcp.ReadOnly(),
	},
	{
		name: "run_backup", title: "Back up now",
		description: "Start a backup now, as Settings' Back up now does, with the recovery key the box keeps. " +
			"Only on a box whose backups are set up with a saved recovery key. list_backups shows it once it is done.",
		schema: noArgs, annotations: changes(false),
	},
	{
		name: "list_people", title: "People",
		description: "The people on this box: username, name, whether they are an admin and active, and their last sign-in.",
		schema:      noArgs, annotations: mcp.ReadOnly(),
	},
	{
		name: "validate_app_manifest", title: "Check an app manifest",
		description: "Check a youeye-app.yaml (and its setup files) as the box reads it, and as a market would take it: " +
			"errors, warnings, and the market's findings. With check_images, the images are looked up at their registries.",
		schema:      `{"type":"object","properties":{` + sourceProps + `,"check_images":{"type":"boolean","description":"Look the images up at their registries."}},"required":["manifest"],"additionalProperties":false}`,
		annotations: readsOutside(),
	},
	{
		name: "try_app_manifest", title: "Try an app draft",
		description: "Save a youeye-app.yaml as a draft on this box, to try it as a test app before it goes to a market. " +
			"It is checked first; it answers the warnings the Market would show (not from a market, images, setup files, " +
			"home network, ports, USB). With install, it asks the person to install the draft (or to update an installed draft): " +
			"nobody checked a draft, so it waits for their tap on the box (a request id; check_request).",
		schema: `{"type":"object","properties":{` + sourceProps + `,"install":{"type":"boolean","description":"Ask the person to install it now (update an installed draft)."}` +
			`},"required":["manifest"],"additionalProperties":false}`,
		annotations: mcp.Annotations{ReadOnly: mcp.False, Destructive: mcp.False, Idempotent: mcp.False, OpenWorld: mcp.True},
	},
}
