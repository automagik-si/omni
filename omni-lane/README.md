# Omni's release lane

Omni installs and updates from GitHub Releases, without the npm registry. One signed manifest
says which Omni each update channel points at, and where every asset of each listed release is:

- https://github.com/automagik-si/omni/releases/download/omni-lane/channels.json
- https://github.com/automagik-si/omni/releases/download/omni-lane/channels.json.sig

Read these two `releases/download` URLs and the asset URLs they list. Never read the
`api.github.com` releases API: anonymous callers get 60 requests an hour per IP.

## Signature

The same as the plugin lane (`plugin-lane/README.md`): ed25519 over the exact bytes of
`channels.json`, detached, base64, with the key `omni-2026-10` (public half in
`plugin-lane/keys.json`, PEM SPKI; private half the `PLUGIN_LANE_KEY` Actions secret). Pin the
public key in the consumer. Check the signature over the bytes you downloaded before parsing.

## Format (`schemaVersion` 1, `kind` `omni-channels`)

```json
{
  "schemaVersion": 1,
  "publisher": "omni",
  "kind": "omni-channels",
  "keyId": "omni-2026-10",
  "sequence": 42,
  "issuedAt": "2026-12-02T10:00:00Z",
  "repository": "https://github.com/automagik-si/omni",
  "channels": { "latest": "2.261202.3", "next": "2.261202.5" },
  "releases": [
    {
      "version": "2.261202.3",
      "channel": "stable",
      "commit": "<40-hex release commit>",
      "publishedAt": "2026-12-02T09:58:00Z",
      "package": {
        "name": "automagik-omni-2.261202.3.tgz",
        "url": "https://github.com/automagik-si/omni/releases/download/v2.261202.3/automagik-omni-2.261202.3.tgz",
        "sha256": "<64-hex>",
        "size": 15935614,
        "bundle": "<url>.bundle",
        "provenance": "<url>.provenance.json"
      },
      "binaries": {
        "linux-x64-glibc": { "name": "omni-2.261202.3-linux-x64-glibc.tar.gz", "url": "…", "sha256": "…", "size": 98000000, "bundle": "…", "provenance": "…" },
        "linux-x64-musl": { "…": "…" },
        "linux-arm64": { "…": "…" },
        "darwin-arm64": { "…": "…" }
      }
    }
  ]
}
```

- `channels.latest` is the newest stable release, `channels.next` the newest release of either
  channel (a stable release moves both forward). Neither ever moves back. Either may be absent
  before its first release; when present it is listed in `releases`.
- `sequence` grows by one with every issue. A consumer that remembers the last manifest it took
  refuses one with a lower `sequence`.
- `releases` is newest first and keeps the last 100 releases, plus whatever a channel names. A
  listed release never changes: a re-run that finds other digests fails.
- `package` is `npm pack` of `packages/cli`, the same file npm published: the CLI, the server
  bundle, the migrations and the plugin market. `bun add -g <file>` installs the CLI from it, and
  `omni install --sandbox --package <file>` runs a sandbox from it. Its third-party dependencies
  still come from the npm registry, as they always did; `@automagik/omni` itself does not.
- `binaries` are the compiled CLI (`bun build --compile`), one per platform.
- Every asset has a cosign keyless bundle (`bundle`; identity
  `https://github.com/automagik-si/omni/.github/workflows/sign-attest.yml@refs/tags/v<version>`,
  issuer `https://token.actions.githubusercontent.com`) and GitHub build provenance
  (`provenance`). The package also has `<name>.sha256`, one `sha256sum` line.

## Publishing

`release.yml` runs the `omni-lane` job after every publish, stable and dev, with
`scripts/release-channels.ts`:

1. it downloads the current `channels.json` and its signature and verifies them (a manifest that
   is there but does not verify stops the job: the lane is never reset silently);
2. `manifest` adds the release just published, from the GitHub release's own asset digests;
3. `sign` signs it, `verify` checks it, and both files replace the old ones on the rolling
   `omni-lane` release.

Writers queue on one concurrency group, so two releases never write the lane at once.
