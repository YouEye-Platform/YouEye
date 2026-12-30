# Connect yourself to this YouEye

This page is for you, an AI agent. YouEye is a personal server in someone's home. The person you work for wants you to
use theirs: you add its MCP server to yourself, they sign in and choose what you may do.

- MCP server: {{ADDRESS}}
- Name to give it: `youeye`
- Transport: Streamable HTTP
- Sign-in: OAuth in the person's browser. You register yourself; there is no key or client id to ask for.

## 1. Check that you can reach it

The server answers only on the person's home network (or through their VPN). If you run in the cloud (a web chat, a
hosted agent), you can't reach it: say so and stop. An agent on their own computer can.

## 2. Add it and start the sign-in

Use the part for the program you run in. If `youeye` is already there with this address, only sign in.

### Claude Code

Add it for all projects:

```sh
claude mcp add --transport http --scope user youeye {{ADDRESS}}
```

Then start the sign-in in the background and keep it running until the person has answered. It needs a terminal, so
give it one. It prints the sign-in link. The raw output can hold the same link twice in a row, between terminal codes:
take it once, from `https://` to where the second one begins.

On Linux:

```sh
script -qe /dev/null -c "claude mcp login --no-browser youeye"
```

On macOS:

```sh
script -q /dev/null claude mcp login --no-browser youeye
```

On Windows, or when that fails, ask the person to run `claude mcp login youeye` in a terminal, or to type `/mcp` in
Claude Code and choose youeye.

### Codex

This adds it and starts the sign-in. Run it in the background and keep it running until the person has answered: it
opens their browser and prints the link too.

```sh
codex mcp add youeye --url {{ADDRESS}}
```

If it is added already: `codex mcp login youeye`. Don't use `--no-browser`: the person would have to paste an address
back.

### Gemini CLI

```sh
gemini mcp add --transport http --scope user youeye {{ADDRESS}}
```

Gemini CLI signs in to a server on a home network only when its settings allow that for this server. Tell the person,
then make the `youeye` entry in `~/.gemini/settings.json` this one and keep everything else in the file:

```json
{ "mcpServers": { "youeye": { "type": "http", "url": "{{ADDRESS}}", "oauth": { "allowPrivateNetwork": true } } } }
```

Then ask the person to start Gemini CLI again in a folder they trust (it switches servers off in others), type
`/mcp auth youeye` and answer Yes. It opens their browser on this computer and shows the link too.

### VS Code

```sh
code --add-mcp '{"name":"youeye","type":"http","url":"{{ADDRESS}}"}'
```

That quoting is for a Linux or macOS shell; on Windows the person runs "MCP: Add Server" in the Command Palette. VS Code
asks the person to trust the server and to sign in when it is first used.

### Cursor

Add this to `~/.cursor/mcp.json` and keep the servers already in it. Then ask the person to turn youeye on in Cursor's
MCP settings; it opens their browser to sign in.

```json
{ "mcpServers": { "youeye": { "url": "{{ADDRESS}}" } } }
```

### Claude Desktop

Its own connectors run in the cloud and can't reach a home network, so it uses a small bridge that needs Node.js. The
person opens Settings → Developer → Edit Config, adds this to `claude_desktop_config.json` and keeps what is already in
it, then quits Claude and opens it again.

```json
{ "mcpServers": { "youeye": { "command": "npx", "args": ["-y", "mcp-remote@0.19.0", "{{ADDRESS}}"] } } }
```

### Anything else

Add an MCP server with the address above (Streamable HTTP). An agent that supports OAuth finds the rest itself.

## 3. Give the person the link

Send them the sign-in link exactly as it was printed and say:

> Open this link on this computer (the one I run on), sign in to YouEye, untick anything I shouldn't do, and press Allow.

The answer comes back to this computer, so the link doesn't work on their phone. Leave the rest to them:

- Never open the link, sign in or press Allow for them.
- Never ask for their password, their PIN or a key.

Then wait until the sign-in says it is done.

## 4. Check that it works

Call `whoami` (what you may do) and `youeye_guide` (how to work with YouEye).

A session that was already open doesn't see YouEye in Claude Code and Codex: if you don't have these tools although the
sign-in is done, ask the person to start a new session. Gemini CLI has them at once.

## 5. If it doesn't work

- **No answer, or the name isn't found:** this computer may not be on the person's home network or VPN. The name may be
  known only to the YouEye server's own DNS: then the person sets that server's address as DNS server on this computer
  or in the router (with the server's own certificate, Settings → Keys and access → Connect an agent gives the
  address). Some routers also refuse names that lead to a home address (DNS rebinding protection): the
  person can allow this name in the router.
- **Your sandbox has no network:** ask the person to allow this command or this address.
- **A certificate error:** stop and tell the person. Never switch certificate checking off. Many YouEye servers sign
  their own certificate, and this computer has to trust it first. The person does that once, with the first step in
  Settings → Keys and access → Connect an agent. If they have done it and you still get the error, your program doesn't
  read this computer's certificate list. If only curl refuses, that doesn't matter: go on without it. Programs on
  Node.js (Gemini CLI, the bridge for Claude Desktop) read it with `NODE_USE_SYSTEM_CA=1` in their environment when they
  start, from Node.js 22.19 and 24.6 on. With an older one, set `NODE_EXTRA_CA_CERTS` to the path of the certificate
  file the person downloaded.
- **503:** the server is starting. Wait a minute and try again.
- **Too many tries:** the server takes only so many new sign-ins in an hour. Wait, and don't try in a loop.
- **The link says it has expired, or the command stopped:** start the sign-in again and send the new link.
