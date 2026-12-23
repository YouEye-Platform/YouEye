# AI agents using apps as the person: saved cases

| Round | Counterexample | Test |
|---|---|---|
| Range review round 1 | An app signed in to with YouEye ID (no key of the person's) that refused the call told the agent to have the person make a new key in Settings → Keys and access | api apptools TestARefusedYouEyeIDSignInDoesNotAskForAKey (built-in tools), TestAppMCPRefusingAYouEyeIDSignInDoesNotAskForAKey (the app's own MCP server) |
| Range review round 1 | An app built from the Canvas template answered 401 at its proxy to the agent server's call to `/api/agent/mcp` (a YouEye ID token, no session cookie), so it offered its agents no tools | YouEye-Canvas `tests/agent-tools-proxy.test.mjs` (the Canvas repository's own suite: `node --test tests/agent-tools-proxy.test.mjs` there) |
