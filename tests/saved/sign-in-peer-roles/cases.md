# Sign-in's peer roles: saved cases

| Round | Counterexample | Test |
|---|---|---|
| 0.11 range review | docs/architecture.md said a request waits for a refresh after a network or Caddy change the Control Panel makes; YouEye ID never hears those changes and uses roles up to 5 minutes old | words.spec.ts "the architecture doc says YouEye ID does not wait…" |
| 0.11 range review | nic-ipv6.ts said a network the Control Panel changes is read again at once; the gate's networks are kept for NETWORKS_TTL_MS (10 minutes) unless an install asks with refresh | words.spec.ts "the IPv6 gate's comment does not promise…" |
| Before this round | Peer roles from kept network reads, Caddy's addresses, partial roles, kept reads refreshed | auth-client-address.spec.ts, caddy-client-address.spec.ts, kept-networks.spec.ts |
