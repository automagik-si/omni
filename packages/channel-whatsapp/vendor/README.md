# Vendored Baileys build

`baileys-v7.2.1.tgz` is the official npm `baileys@7.2.1` package with the focused Omni patch in `baileys-7.2.1.patch`. Its package version and upstream MIT license are unchanged. Both the channel and API manifests resolve this artifact; `bun.lock` records its own integrity, distinct from the official npm SRI.

## Provenance and exact deltas

Verified on 2026-12-11:

- [Upstream release](https://github.com/WhiskeySockets/Baileys/releases/tag/v7.2.1), commit `ad949a85666cad3447b530e651e501f447e75486`.
- [Official registry metadata](https://registry.npmjs.org/baileys/7.2.1) and downloaded tarball match SHA-512 SRI and SHA-1. npm ECDSA package signatures verify against the registry signing key. Published provenance names the same tarball digest, upstream repository, tag and commit; independent Sigstore certificate verification was not performed.
- Official archive SHA-256: `dfea87293d48349399b7d10e757ff6235e1cb01e2434b8e55f7946f7bc49c8bf`.
- Patched archive SHA-256: `ec6717d9196ed38e03a7548a958ea6a86b6af0af8f228e134df32d2149dd2a02`.
- `provenance.json` records every changed/added path and its official/local SHA-256 for both the previous shipping rc14 archive and this archive. There are 22 rc14 local deltas and 19 target local deltas. The patch contains the complete target source delta. The original rc14 archives remain for historical comparison; neither manifest selects them.

Patch disposition:

| Previous change | 7.2.1 disposition |
| --- | --- |
| Passkey companion pairing, methods, events and exported types | Retained, merged with upstream socket lifecycle changes. |
| Bun WebSocket unsupported `upgrade` / `unexpected-response` events | Retain omission of both; upstream already omits `unexpected-response`. |
| Transient missing-session/pre-key retry and quiet logging | Retained. |
| `supportGroupHistory` from socket configuration | Retained, including explicit false; upstream now hardcodes true. |
| Mac Desktop `MACOS` + `DARWIN`, independent of full history | Retained. |
| Windows Desktop `WIN_HYBRID` | Upstream now includes it; backport removed. |
| rc14 crypto/media Buffer declaration and logger import differences | Compiler artifacts, superseded by official 7.2.1 declarations. |

Upstream's new `baileys-core@0.6.1` and `libsignal@7.0.1` use Rust/WASM. The server build externalizes `baileys-core`; the CLI declares it as a production dependency so its `dist/wasm/{simd,nosimd}.wasm` files and third-party licenses survive standalone installs and the existing container production-dependency stage. Do not inline this core without also relocating its WASM assets. Its external runtime dependency follows the existing native-dependency knip allowlist.

## Advisories

[Upstream security advisories](https://github.com/WhiskeySockets/Baileys/security/advisories) were checked on 2026-12-11. These published ranges apply to the shipped rc14 baseline and are patched in 7.0.2, therefore also in 7.2.1. Local rc14 changes do not alter these vulnerable paths:

| Advisory | Subject | Published affected range |
| --- | --- | --- |
| [GHSA-cwvh-p3gm-x27q](https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-cwvh-p3gm-x27q) | Link-preview SSRF | <=7.0.1 |
| [GHSA-6v5f-rv4q-qmqr](https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-6v5f-rv4q-qmqr) | Sender-key group IDs escape auth folder on Windows | <=7.0.1 |
| [GHSA-mpch-h3qj-2v56](https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-mpch-h3qj-2v56) | Media/malformed-stanza process crashes | <=7.0.1 |
| [GHSA-mchp-4q3r-rw7m](https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-mchp-4q3r-rw7m) | Retry receipts resend received messages as own | <=7.0.1 |
| [GHSA-j837-5w38-8ccf](https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-j837-5w38-8ccf) | Sender-controlled media host and unchecked MAC | <=7.0.1 |
| [GHSA-xq6x-f65q-gm4j](https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-xq6x-f65q-gm4j) | Unauthenticated Noise server certificates | <=7.0.1 |

GHSA-qvv5-jq5g-4cgg (history/upsert spoofing) was already fixed before rc14, in rc12 / 6.7.22. The Windows file-write path does not describe Omni's storage-backed auth adapter, but its group-ID validation remains exercised. These are upstream applicability statements, not a claim that every vulnerability was exploitable through Omni. Advisory inventory does not constitute a full transitive dependency security audit.

## Offline qualification

Run through `OMNI_GATE_WRAPPER` when set:

```sh
bun install --frozen-lockfile --ignore-scripts
make test-file F=packages/channel-whatsapp
make typecheck
make lint dead-code verify-migrations verify-versions verify-rfcs
bun run --cwd packages/cli build:server
```

`src/__tests__/vendor-offline.test.ts` starts a clean Bun process so process-wide module mocks cannot replace the dependency under test. It exercises synthetic rc14 credentials, bidirectional DM sessions, sender keys, storage restart, typed-byte persistence, invalid group IDs, device identities, group-history configuration, idle socket lifecycle, reconnect policy, passkey cryptography, compressed history, media encryption/decryption, MAC rejection and media-host rejection. A second test builds the dependency with the actual CLI external flags and runs with both CPU modes in a standalone directory containing the installed core package.

`test/compat/rc14-session.json` was generated by the previous vendored rc14 and `libsignal@6.0.0`: two synthetic peers completed a DM exchange and a group sender-key exchange offline. Buffer wrappers use the auth adapter's supported base64 representation; legacy numeric-index identity objects are preserved. These keys have never linked to accounts. No account data is required. The adapter preserves new Uint8Array values and reconstructs legacy numeric-index byte records only for binary Signal row types.

Offline tests do not establish live QR/code/passkey linking, remote reconnect timing, real media transfer, server-side history delivery or every session migration shape. Those remain separate qualification. No live accounts, services, databases or production systems were used. Full `make check`/pre-push tests start disposable services and require separate authorization in a restricted offline assignment.

## Refreshing

1. Download official registry metadata and both official baseline/target tarballs. Verify SHA-512 SRI before extraction; verify upstream repository, release, signing metadata, advisories and licenses.
2. Diff the actual selected local archive against its official baseline. Account for every path; port only required changes. Apply `baileys-7.2.1.patch` with `patch -p1` from an extracted target's `package/` directory. Do not replace upstream security or socket-lifecycle fixes with old files.
3. Repack with sorted regular-file paths under `package/`, gzip mtime 0 and no filename, PAX tar headers, uid/gid 0, blank owner/group names and tar mtime 0. Preserve file modes and contents. Regenerate `provenance.json` and compare every package file, including LICENSE.
4. Update both dependency pins, lockfile, runtime packaging and this record. Run the offline checks above. Record unrun live qualification explicitly before release.
