# Away from home

A household's phones and laptops reach the box and its apps from anywhere through an **away-from-home app**: a VPN
app from the Market (Tailscale, NetBird or Pangolin) that connects the box to a network of the household's own
devices. A phone with that VPN on opens `https://notes.<name>.ui.bingo` as at home: the same name, the same
certificate, the same YouEye sign-in. **Nothing on the box is opened to the internet** and nothing changes on the
router: the app makes an outgoing connection to its VPN service, and only devices signed in to that service can use
it. This is the supported way in from outside; YouEye never opens a port on the internet for it.

| App | Setup | Who runs the VPN service |
|---|---|---|
| Tailscale | sign in by a link on the app's page, then approve the box's route | Tailscale, or your own Headscale |
| NetBird | a setup key at install, then a network in the NetBird dashboard | NetBird, or your own NetBird server |
| Pangolin | a site ID and secret at install, then a private resource in Pangolin | Pangolin Cloud, or your own Pangolin server |

Each runs in userspace (no tunnel device, no extra rights) and uses about 30–65 MiB of memory at rest.

## How it reaches the box

The app advertises (or you enter in the service's dashboard) **one route: the box's own address on the home network**
(`192.168.1.20/32`, say). A phone away from home sends traffic for that address through the VPN to the app, which
passes it to the box like any device at home would. Names still come from public DNS, which answers the box's
private address, so the same names work at home and away.

- **Only the box by default.** The app cannot reach other devices on the home network; it reaches the box's own
  address only (the same egress policy as "Can reach devices on your home network" off,
  [market.md](market.md)).
- **"Your whole home network"** (off by default): the route becomes the whole home network (`192.168.1.0/24`), and
  the app may reach every device at home. Phones away from home then reach a printer or a NAS too. Turning it on or off
  restarts the app; with Tailscale approve the new route, with NetBird and Pangolin change the resource to match.
- **"Use as exit node"** (Tailscale only, off by default): devices away from home may send all their internet traffic
  through the box, as if they were at home. Each device picks it in its Tailscale app. With NetBird, an exit node is
  a network with the resource `0.0.0.0/0` and the box as its routing peer, made in the NetBird dashboard.
- **When the box's address changes** (a new DHCP lease, a static address), Spine restarts the Control Panel with the
  new address and the apps follow it within a minute: the route and every value the app was given are written again
  and the app restarts. A change of the network size alone (Settings, This machine, Host network; the address
  stays) reaches them the same way when it is applied; a DHCP lease that changes only the mask, within 15 minutes. With Tailscale the new route needs approving (or an `autoApprovers` rule, below); with
  NetBird and Pangolin the resource needs the new address. Administrators are told when that waits
  ([When it stops working](#when-it-stops-working)).

## Setting it up

1. **Install the app** from the Market (category "Away from home"). The install dialog says what it does. Tailscale
   asks nothing (an auth key is optional); NetBird asks for a setup key; Pangolin for the site's ID and secret.
   Under the inputs, the control server, management server or endpoint is set to the vendor's service: change it to
   use a server of your own.
2. **Settings → Apps → the app → Away from home** shows one next step at a time, with Check again:
   - **Sign in** (Tailscale without a key): "Sign in to Tailscale" opens Tailscale's sign-in page. Sign in with the
     account your phones and laptops use; the box joins that tailnet as one of its devices.
   - **Approve** (Tailscale): in the admin console (Machines → the box → Edit route settings) approve the route the
     box offers. **Turn off key expiry for the box** (Machines → the box → Disable key expiry): otherwise Tailscale
     signs it out after 180 days. An `autoApprovers` rule in the tailnet policy approves it by itself, also after an
     address change:
     ```json
     "autoApprovers": { "routes": { "192.168.1.0/24": ["you@example.com"] } }
     ```
     A route inside a listed network is approved too, so the home network covers the box's own address.
   - **Add the box in your dashboard** (NetBird, Pangolin): the step shows the values to enter, each with Copy: the
     box's address, the home network and its names (`*.<name>.ui.bingo`).
     - **NetBird:** Networks → Add network; a resource with the box's address; the box (its peer) as the routing peer;
       and an access policy that lets your devices' group reach the resource.
     - **Pangolin:** on the site, add a **private** resource for the box's address, with the alias
       `*.<name>.ui.bingo`. **Never a public resource**: that would put the box on the internet. Pangolin's app can
       only tell that its tunnel is up, not whether the resource exists, so the step shows as done once the site
       connects; its values and the dashboard link stay on show under it to check.
   - **Connected**, with the account or network name the app reports.
3. **On each phone and laptop**, install the VPN app (the dashboard's page links it) and sign in with the same
   account. On Linux, Tailscale needs `tailscale set --accept-routes` (phones, Windows and macOS accept routes by
   default). Then open the box's apps at their usual addresses.

**For everyone in the household:** the dashboard's page for the app (Open, or `/connect/<app>`) has the steps for a
phone: get the app, sign in with the household's account, open the dashboard's address. While the box is not
connected it says so, with a link to the app's settings for admins.

**Settings → Network → Away from home** lists the installed away-from-home apps with their state ("Connected",
"Needs a sign-in", "Waiting for approval", …) and a link to each; with none, "Get an app" opens the Market category.

## When it stops working

The Control Panel reads each away-from-home app's state 2 minutes after it starts, then every 10 minutes, and a
minute after an install or a switch change. Once an app has been connected, administrators get one notification and
Settings → Health shows the issue when two reads in a row find that it:

- **needs a sign-in again** (Tailscale's key expired, the box was removed from the tailnet): "Tailscale on Home needs
  you to sign in again";
- **waits for approval** (Tailscale: the route after a new address or "Your whole home network" turned on and not
  approved, or the device itself in a tailnet that approves devices): "Tailscale on Home needs approval";
- **waits for its resource to be updated** (NetBird, when its network still holds the old address): "NetBird on Home
  needs its resource updated";
- **reports an error** (NetBird refused the setup key, the management server is unreachable): "NetBird on Home is not
  connected". An error is told also before the app was first connected.

Both go away by themselves when it is connected again. **Pangolin** can't tell any of these: its app reports only
"starting" (a wrong or revoked site ID or secret, an unreachable endpoint) or "connected", so no notification comes
for it; its settings say "Not connected to Pangolin yet" with what to check.

## Names on networks that drop private answers

Away from home, a phone asks the network it is on for `notes.<name>.ui.bingo`. Public DNS answers the box's private
address, but some routers drop such answers (DNS rebinding protection: FRITZ!Box, OpenWrt and other dnsmasq routers,
many hotel and office networks; [youeye-names.md](youeye-names.md#routers-that-block-private-answers)). On such a
network the VPN is connected but names don't resolve. Let the VPN answer the box's names instead, from the box's own
DNS (Pi-hole answers every `*.<name>.ui.bingo` name itself):

- **Tailscale:** admin console → DNS → Add nameserver → Custom: the box's address, **Restrict to domain**
  `<name>.ui.bingo`. With Headscale: `dns.nameservers.split` in its configuration.
- **NetBird:** DNS → Nameservers → Add nameserver: the box's address, match domain `<name>.ui.bingo`, for your
  devices' group.
- **Pangolin:** the resource's alias `*.<name>.ui.bingo` (step 2) makes the Pangolin client answer those names itself.
- **Android:** Settings → Network → Private DNS set to a provider's hostname ("strict") sends every lookup to that
  provider and bypasses the VPN's nameserver. Set it to Automatic (or Off) for the names above to work.

## Good to know

- **Another device already offers the home network.** If a second Tailscale subnet router (a small computer, another
  box) already offers `192.168.1.0/24`, Tailscale keeps using that one and the box's route stays "Waiting for
  approval" even when approved, so with "Your whole home network" on, administrators are told that it waits. The
  household still reaches home through the other router: turn "Your whole home network" off on the box (its own
  address is never offered by another device).

- **The same address range at home and away.** If the network a laptop is on uses the same range as home (both
  `192.168.1.0/24`), the box's single address usually still wins (the more specific route), but with "Your whole home
  network" on the device's own network usually wins and devices at home can't be reached. If that bites, move the home
  network to a less common range on the router (`192.168.77.0/24`, say).
- **Your own control server.** A self-hosted Headscale, NetBird or Pangolin server needs a public address, so it runs
  on a rented server (a VPS), never on the box. Enter its address in the app's advanced input (Settings → Apps → the
  app → Keys and values) and the app signs in there.
- **Sign-in limits see one address.** Everyone away from home reaches the box through the app, so YouEye ID's sign-in
  limits count them as one address: many failed sign-ins by one person away from home can briefly hold back the
  others away from home too. People at home are not affected.
- **Removing the app** disconnects the box at once. Remove the box from the service's device list too.
- **Backups, updates and restores** keep the app's sign-in (its state is in its data), its inputs and both switches.

## For app makers

An away-from-home app says `remote_access:` in its manifest: [app-manifest.md](app-manifest.md#away-from-home-apps-remote_access)
has the fields, the variables and the status contract. The three apps above are in the Control Panel's test market
(`control-panel/tests/fixtures/remote-access/`).

The Control Panel side: `lib/market/remote-access.ts` (values, status, switches, the address keeper),
`remote-access-watch.ts` (the watch and its notifications; issue `app.<id>.away-from-home`, sent notices in
`/var/lib/youeye/state/away-from-home.json`), `GET`/`PUT /api/apps/<id>/remote-access` (an admin's view and the two
switches, `{ "homeNetwork": true, "exitNode": false }`) and `GET /api/market/remote-access` (the Network tab's list).
