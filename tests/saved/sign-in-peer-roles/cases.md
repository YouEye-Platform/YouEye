# Sign-in's peer roles: saved cases

| Round | Counterexample | Test |
|---|---|---|
| 0.11 range review | docs/architecture.md said a request waits for a refresh after a network or Caddy change the Control Panel makes; YouEye ID never hears those changes and uses roles up to 5 minutes old | words.spec.ts "the architecture doc says YouEye ID does not wait…" |
| 0.11 range review | nic-ipv6.ts said a network the Control Panel changes is read again at once; the gate's networks are kept for NETWORKS_TTL_MS (10 minutes) unless an install asks with refresh | words.spec.ts "the IPv6 gate's comment does not promise…" |
| Before this round | Peer roles from kept network reads, Caddy's addresses, partial roles, kept reads refreshed | auth-client-address.spec.ts, caddy-client-address.spec.ts, kept-networks.spec.ts |
| This change | YouEye ID used roles up to 5 minutes old without waiting: an app that got Caddy's old address was taken for Caddy, so the header it wrote became the client's address. A peer kept as Caddy waits for the refresh past a minute (3 seconds at most, shared; Spine silent: the kept roles) | auth-client-address.spec.ts "YouEye ID: past a minute, a peer kept as Caddy waits…", "YouEye ID: Spine silent holds a sign-in 3 s at most…", "the Control Panel's own process, which hears of changes…" |
