# Product releases (native apps, Pointer)

The native apps (Notes, Wiki, Search, Translate, Weather, Cinema) and Pointer are released from their own
repositories and promoted like the System (see [releases.md](releases.md)). Nothing is signed; integrity comes from
HTTPS and SHA-256. The Market is not a product: it is published as static files
([market-format.md](market-format.md)), and no channel index carries it since 0.6.13
([the frozen Market entry](releases.md#the-frozen-market-entry)).

## Tags and versions

- Apps and Pointer: `v<version>`. A build is `X.Y.Z-dev.N`; promotion writes a
  new document for the same build named `X.Y.Z-alpha.N`, `X.Y.Z-beta.N` or `X.Y.Z` (see [releases.md](releases.md)).
- Releases are ordered like the System's: the line of `version`, then `sequence` (the build's publish time, kept by
  every promotion; `app-release` refuses one that is not higher than every earlier release of the repository).
  Release names are labels and never compared ([releases.md](releases.md#ordering-line-then-sequence)).
- The Control Panel finds a product only through the box's channel index (Spine `GET /api/releases/index`); it
  never lists releases and never derives a repository from an app manifest.

## The document

`product-release.json` (`youeye.product-release.v1`, `authority: "digest"`):

```json
{"schema":"youeye.product-release.v1","product":"notes","version":"0.6.4","tag":"v0.6.4",
 "source_tree":"<40 hex>","sequence":1795100000,"minimum_reader":2,"authority":"digest",
 "build_manifest_base64":"<base64 of youeye.product-build.v1>"}
```

The embedded `youeye.product-build.v1` has `product`, `kind` (`native` or `source`), `source_tree`,
`input_sha256`, the `primary` asset name (`standalone.tar` for native apps) and `assets`, each
`{name, sha256, size_bytes, release?}`. `contract_sha256` is the digest of the installer contract
(`youeye-app.yaml` for native apps, `pointer-build-contract.json` for Pointer). No source,
branch, channel, commit or URL is inside; a promotion changes only `version` and `tag` and keeps
`build_manifest_base64` byte for byte. The accepted document's SHA-256
(which must equal the channel index entry) is the installed identity.

**Two shapes.** The reader (`RELEASE_READER`, 2 since 0.6.12) reads both:

| Shape | `minimum_reader` | Build manifest | Written by |
|---|---|---|---|
| old | `1` | has `build_version` (the dev name of the build), so a promoted document still names it inside the base64 | every product release so far (`Tools/release/product`, `DOCUMENT_READER` 1) |
| new | `2` | no `build_version` | the same tool with `DOCUMENT_READER` 2, planned from the native apps' 0.6.4 and Pointer's 0.6.3 |

`build_version` is checked when present and never used for ordering or display. A Control Panel up to 0.6.11
(reader 1) says "needs a newer reader" for a new-shape document and waits; it updates the app once the box has
0.6.12 or later.

**Matching the channel index.** The Control Panel checks a document against the entry that named it by digest,
repository, tag and version (`verifyChannelEntryDocument`); the entry's temporary `build` field is ignored.

## Native apps in the Market

Since 0.6.20 a box reads product release documents for Pointer only. A native app's release still carries
`product-release.json`, but boxes install it from a market, whose manifest pins the release's `standalone.tar` by URL,
SHA-256 and size (`source.package`, [native-apps.md](native-apps.md)); `Tools/market/native-pin` takes those from
the document. Up to 0.6.19 the official Market's index named native apps by id (`native: [notes, …]`) and the box
resolved each through its channel index; those entries are frozen for older boxes. Records of native apps installed
that way keep their receipts and floors until they move to their market.

The reader is `control-panel/src/lib/releases/product-release.ts`. Duplicate JSON keys are rejected; unknown fields
are ignored (every reader since 0.6.15 does), so an optional field can be added inside v1.

## Needs YouEye

A Pointer release may name the YouEye it needs: `requires_youeye`, a YouEye line `X.Y.Z`, in the build manifest (so
promotion keeps it). A Control Panel that reads it does not offer or apply that release while the box's System
release is on a lower line (any label of the line meets it; an unknown System version does not): Settings → Apps
lists YouEye AI under the apps that get no updates with "Needs YouEye 0.8 or newer" (the line as screens show it:
`X.Y` when Z is 0, else `X.Y.Z`), and the update route refuses with the same reason before it changes anything
(`unmetYouEyeRequirement`, `pointerUpdateState`, `lxd-updater.ts`). Once the System update lands, the release is
offered as usual. Control Panels read the field from YouEye 0.7.0 on; one before it ignores it, so a Pointer change
that older boxes can't run must still wait for its YouEye on the channel.

Pointer names it in its own repository (`.youeye/requires-youeye`, written into `pointer-build-contract.json` as
`requiresYouEye`); `Tools/release/app-release` passes it to `Tools/release/product --requires-youeye`, which writes
it. A Pointer release is never promoted to a channel whose YouEye is below what it needs (`Tools/release/promote`).
A box whose Pointer was set up (it has an installed record) checks it on every install, not only updates: the
reconcile's reinstall of a missing `youeye-pointer` and its repair of an unhealthy one install the channel's head, and
when that head needs a newer YouEye they refuse with the same reason before anything is staged, keeping the runtime
that is there (`deployVerifiedPointer` in `src/lib/pointer/initial-install.ts`). Update the System first, then run
the reconcile again (`youeye deploy --resume`).

The first install of Pointer (the first-boot build and setup, with no installed record) does not check it. That box
installed its channel's current YouEye a few minutes before, and a Pointer reaches a channel only with or after the
YouEye it needs, so the two match. They can differ only when the installer was given an exact older release
(`--release-tag`) or the channel moved on during the installation; Pointer is then the channel's newer one on an older
YouEye, and the box offers the System update as usual. Holding it back would leave setup without YouEye AI, which
setup can't finish without.

## Never older, never different

The Control Panel keeps a floor per product (`acceptProductSequence`, `compareToProductFloor` in
`product-release.ts`) in Pointer's release state. (Install records of native apps from before 0.6.20 still hold
`productReleaseFloors`; nothing reads them since.) It refuses a release with an older key, line then sequence ("The channel offers notes 0.6.4; this box
has 0.6.5-dev.1; waiting for the channel to catch up"), and one with the same key but other contents. The same
build under another channel's name only updates the release record. The update checks for native apps and Pointer
and the provenance record (`lib/updates/provenance.ts`, `key`) use the same key.

A floor is written in both shapes until the Release cleanup: `{line, sequence, build, buildSHA256,
manifestSHA256}`, where `build` is the build manifest's `build_version` or, in the new shape, the release version
(a Control Panel up to 0.6.11 orders by it and requires it). A floor written before 0.6.12 has no `sequence`: it is
taken from the installed release document when that is the document the floor names. Otherwise lines decide, and
within one line the old build rule orders two build names (`-dev.N`) only; a new-shape release of that line is
newer unless it holds the floor's own build.
