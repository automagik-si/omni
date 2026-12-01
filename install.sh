#!/usr/bin/env bash
# ============================================================================
# Omni v2 — Bootstrap installer (GitHub Releases; @automagik/omni never comes from npm)
#
# Installs bun (if missing), then Omni's CLI from its GitHub release on the
# channel the operator last used (latest|next from ~/.omni/config.json,
# OMNI_CHANNEL overrides it), then hands off to `omni install --non-interactive`
# for the rest of the setup wizard (NATS download, PM2 process registration,
# pgserve canonical backbone, instance prompts, AI provider config). Any future
# wizard work belongs in the TS installer, NOT in this bash script.
#
# Where the CLI comes from (omni-lane/README.md):
#   1. channels.json + channels.json.sig from
#      https://github.com/automagik-si/omni/releases/download/omni-lane/ —
#      ed25519-signed with Omni's release-lane key (pinned below). Never the
#      api.github.com API (60 anonymous requests an hour).
#   2. The channel's release package, automagik-omni-<v>.tgz (the same
#      `npm pack` npm published), from that release's releases/download URL;
#      its sha256 must equal the signed manifest's.
#   3. Its cosign keyless bundle, verified against the release workflow
#      identity when cosign is on PATH or can be bootstrapped (pinned, checksum-
#      verified, never installed system-wide).
#   4. `bun add -g <the verified file>`, kept in ~/.omni/releases/ so later
#      `bun add -g` runs and `omni update` find it.
# No npm token, no .npmrc. Only when the lane cannot be reached at all does it
# fall back to `bun add -g @automagik/omni@<channel>` from the npm registry, as
# before, with a warning. A file that does not verify is never installed.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/automagik-si/omni/dev/install.sh | bash
#   curl -fsSL <…>/install.sh | bash -s -- --cli       # CLI only (no server bootstrap)
#   curl -fsSL <…>/install.sh | bash -s -- --server    # Default; runs full wizard
#   curl -fsSL <…>/install.sh | OMNI_CHANNEL=next bash # dev builds (the variable goes on bash)
# The script is the same on every branch: the channel, not the branch, picks the release.
#
# Exit codes: 0 ok | 1 generic | 4 verification failed | 5 download failed
# ============================================================================
# Set OMNI_ALLOW_BUN_DOWNGRADE=1 only to consent to replacing a newer Bun.
set -euo pipefail

PACKAGE='@automagik/omni'
REPO='automagik-si/omni'
LANE_URL="https://github.com/${REPO}/releases/download/omni-lane/channels.json"
# A mirror of the lane (tests, air-gapped hosts): https, or http on loopback only. The
# manifest it serves must still carry Omni's signature.
case "${OMNI_RELEASE_CHANNELS_URL:-}" in
  https://*|http://127.0.0.1:*|http://localhost:*) LANE_URL="$OMNI_RELEASE_CHANNELS_URL" ;;
esac
# Omni's release-lane public key (plugin-lane/keys.json, keyId omni-2026-10).
LANE_KEY_ID='omni-2026-10'
LANE_PUBLIC_KEY='-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAa1ZDA6O54kba66SFR536+hIOGhiDZQZZRuvGKEkqh5w=
-----END PUBLIC KEY-----'
# The release workflow's identity; fetch_release_package pins it to the version it installs.
COSIGN_IDENTITY_PREFIX="^https://github\\.com/${REPO}/\\.github/workflows/sign-attest\\.yml@refs/tags/v"
COSIGN_ISSUER='https://token.actions.githubusercontent.com'
COSIGN_VERSION='v2.4.1'
GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; NC='\033[0m'
TMP_DIR="$(umask 077; mktemp -d -t omni-install-XXXXXX)"
trap 'rm -rf "$TMP_DIR"' EXIT

# Status lines go to stderr: stdout carries values between functions.
ok()   { printf "${GREEN}✓${NC}  %s\n" "$*" >&2; }
warn() { printf "${YELLOW}⚠${NC}  %s\n" "$*" >&2; }
fail() { printf "${RED}✗${NC}  %s\n" "$1" >&2; exit "${2:-1}"; }
has()  { command -v "$1" >/dev/null 2>&1; }

sha256_file() {
  if has sha256sum; then sha256sum "$1" | awk '{print $1}'; else shasum -a 256 "$1" | awk '{print $1}'; fi
}

# OMNI_CHANNEL (latest|next), else a previously-saved channel preference so a
# reinstall doesn't silently move an operator from next to latest. Defaults to latest.
resolve_channel() {
  local cfg="$HOME/.omni/config.json"
  case "${OMNI_CHANNEL:-}" in
    latest|stable) printf 'latest'; return ;;
    next|dev) printf 'next'; return ;;
    '') ;;
    *) fail "unknown OMNI_CHANNEL '${OMNI_CHANNEL}' (latest|next)" ;;
  esac
  if [[ -f "$cfg" ]] && grep -q '"updateChannel"[[:space:]]*:[[:space:]]*"next"' "$cfg" 2>/dev/null; then
    printf 'next'
  else
    printf 'latest'
  fi
}

# These entrypoints also run directly from curl, so keep the replacement guard standalone.
# An explicit opt-in is required before replacing a newer machine-wide Bun.
prepare_bun_install() {
  local candidate found previous=""
  for candidate in "$(command -v bun || true)" "$HOME/.bun/bin/bun"; do
    [[ -x "$candidate" && "$candidate" != "$previous" ]] || continue
    previous="$candidate"
    found="$("$candidate" --version)" || { echo "Cannot read Bun version at $candidate; nothing replaced."; return 1; }
    printf 'Found Bun %s at %s; installation will replace %s with Bun 1.4.4.\n' "$found" "$candidate" "$HOME/.bun/bin/bun"
    if [[ ! "$found" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]]; then
      echo "Cannot compare Bun version '$found'; nothing replaced."
      return 1
    fi
    if awk -v found="$found" 'BEGIN {
      split(found, v, "."); split("1.4.4", required, ".");
      for (i = 1; i <= 3; i++) {
        if (v[i]+0 > required[i]+0) exit 0;
        if (v[i]+0 < required[i]+0) exit 1;
      }
      exit 1;
    }' && [[ "${OMNI_ALLOW_BUN_DOWNGRADE:-}" != "1" ]]; then
      echo "Refusing to downgrade Bun $found. Re-run with OMNI_ALLOW_BUN_DOWNGRADE=1 to consent; nothing replaced."
      return 1
    fi
  done
}

ensure_bun() {
  if has bun && [[ "$(bun --version)" == "1.4.4" ]]; then ok "bun $(bun --version)"; return 0; fi
  prepare_bun_install || exit 1
  printf "Installing bun 1.4.4...\n"
  curl -fsSL https://bun.sh/install | bash -s "bun-v1.4.4" >/dev/null 2>&1 || fail "Bun download/install failed; install Bun 1.4.4 manually and re-run."
  export BUN_INSTALL="$HOME/.bun"
  export PATH="$BUN_INSTALL/bin:$PATH"
  BUN_JUST_INSTALLED=1
  has bun || fail "bun install failed; install manually from https://bun.sh and re-run."
  [[ "$(bun --version)" == "1.4.4" ]] || fail "Bun 1.4.4 is required; check which bun is on PATH."
  ok "bun $(bun --version) installed"
}

# Prints "<version> <url> <sha256> <size> <bundle url>" for the channel from the
# signed manifest in $TMP_DIR, or fails. Checked with Bun's own crypto (Bun is
# required anyway), over the exact bytes downloaded, before anything is parsed.
read_lane() {
  local channel="$1"
  # shellcheck disable=SC2016 # the single-quoted program is JavaScript, not shell
  OMNI_LANE_KEY="$LANE_PUBLIC_KEY" OMNI_LANE_KEY_ID="$LANE_KEY_ID" OMNI_LANE_CHANNEL="$channel" \
    bun -e '
      const { readFileSync } = require("node:fs");
      const { createPublicKey, verify } = require("node:crypto");
      const [file, sigFile] = process.argv.slice(-2);
      const bytes = readFileSync(file);
      const signature = Buffer.from(readFileSync(sigFile, "utf8").trim(), "base64");
      // The signature first, over the exact bytes; only then is anything in them read.
      let verified = false;
      try { verified = verify(null, bytes, createPublicKey(process.env.OMNI_LANE_KEY), signature); } catch {}
      if (!verified) { console.error("channels.json does not match its signature"); process.exit(4); }
      const lane = JSON.parse(bytes.toString("utf8"));
      if (lane.keyId !== process.env.OMNI_LANE_KEY_ID) { console.error("channels.json is signed by an unknown key"); process.exit(4); }
      if (lane.schemaVersion !== 1 || lane.publisher !== "omni" || lane.kind !== "omni-channels") { console.error("channels.json is not a release lane"); process.exit(4); }
      const version = lane.channels?.[process.env.OMNI_LANE_CHANNEL];
      const release = (lane.releases ?? []).find((r) => r.version === version);
      // A channel the lane does not name yet (it may be absent before its first release): exit 3,
      // so the caller installs from the npm registry as before. Exit 4 stays for what does not verify.
      if (version === undefined || !release) { console.error(`channels.json names no ${process.env.OMNI_LANE_CHANNEL} release yet`); process.exit(3); }
      const pkg = release.package;
      const ok = typeof version === "string" && /^\d+\.\d{6}\.\d+$/.test(version) && pkg
        && pkg.name === `automagik-omni-${version}.tgz` && /^[0-9a-f]{64}$/.test(pkg.sha256)
        && /^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost):)/.test(pkg.url) && Number.isInteger(pkg.size);
      if (!ok) { console.error(`channels.json names no package for ${process.env.OMNI_LANE_CHANNEL}`); process.exit(4); }
      console.log([version, pkg.url, pkg.sha256, pkg.size, pkg.bundle].join(" "));
    ' "$TMP_DIR/channels.json" "$TMP_DIR/channels.json.sig"
}

cosign_asset() {
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64|Linux-amd64) echo "cosign-linux-amd64 8b24b946dd5809c6bd93de08033bcf6bc0ed7d336b7785787c080f574b89249b" ;;
    Linux-aarch64|Linux-arm64) echo "cosign-linux-arm64 3b2e2e3854d0356c45fe6607047526ccd04742d20bd44afb5be91fa2a6e7cb4a" ;;
    Darwin-arm64) echo "cosign-darwin-arm64 13343856b69f70388c4fe0b986a31dde5958e444b41be22d785d3dc5e1a9cc62" ;;
    *) return 1 ;;
  esac
}

# cosign on PATH, else a pinned, checksum-verified copy in $TMP_DIR; empty when neither.
find_cosign() {
  if has cosign; then command -v cosign; return; fi
  local spec asset expected
  spec="$(cosign_asset)" || return 0
  asset="${spec%% *}"; expected="${spec##* }"
  curl -fsSL -o "$TMP_DIR/cosign" "https://github.com/sigstore/cosign/releases/download/${COSIGN_VERSION}/${asset}" 2>/dev/null || return 0
  [[ "$(sha256_file "$TMP_DIR/cosign")" == "$expected" ]] || { warn "cosign download does not match its pinned checksum; not using it"; return 0; }
  chmod +x "$TMP_DIR/cosign"
  "$TMP_DIR/cosign" version >/dev/null 2>&1 || return 0
  printf '%s' "$TMP_DIR/cosign"
}

# The verified package path on stdout; exit 3 (lane unreachable, or no release on the channel
# yet) lets the caller fall back to npm. Anything that does not verify fails with 4.
fetch_release_package() {
  local channel="$1" line version url sha size bundle dir file cosign lane_status=0
  if ! curl -fsSL --retry 3 --connect-timeout 10 --max-filesize 2097152 -o "$TMP_DIR/channels.json" "$LANE_URL" 2>/dev/null ||
     ! curl -fsSL --retry 3 --connect-timeout 10 --max-filesize 4096 -o "$TMP_DIR/channels.json.sig" "${LANE_URL}.sig" 2>/dev/null; then
    return 3
  fi
  line="$(read_lane "$channel")" || lane_status=$?
  [[ "$lane_status" -ne 3 ]] || return 3
  [[ "$lane_status" -eq 0 ]] || fail "Omni's release lane did not verify; nothing was installed." 4
  read -r version url sha size bundle <<<"$line"
  dir="$HOME/.omni/releases"
  file="$dir/automagik-omni-${version}.tgz"
  mkdir -p "$dir"; chmod 700 "$dir" 2>/dev/null || true
  printf "Downloading Omni %s (%s)...\n" "$version" "$channel" >&2
  curl -fsSL --retry 3 --connect-timeout 10 --max-filesize 268435456 -o "$TMP_DIR/pkg.tgz" "$url" || fail "download failed: $url" 5
  [[ "$(sha256_file "$TMP_DIR/pkg.tgz")" == "$sha" ]] ||
    fail "automagik-omni-${version}.tgz does not match the signed release lane; nothing was installed." 4
  [[ "$(wc -c < "$TMP_DIR/pkg.tgz" | tr -d ' ')" == "$size" ]] ||
    fail "automagik-omni-${version}.tgz is not the size the signed release lane says; nothing was installed." 4
  cosign="$(find_cosign)"
  if [[ -n "$cosign" ]]; then
    curl -fsSL --retry 3 --connect-timeout 10 -o "$TMP_DIR/pkg.tgz.bundle" "$bundle" || fail "download failed: $bundle" 5
    "$cosign" verify-blob --bundle "$TMP_DIR/pkg.tgz.bundle" \
      --certificate-identity-regexp "${COSIGN_IDENTITY_PREFIX}${version//./\\.}\$" \
      --certificate-oidc-issuer "$COSIGN_ISSUER" "$TMP_DIR/pkg.tgz" >/dev/null 2>&1 ||
      fail "cosign did not verify automagik-omni-${version}.tgz; nothing was installed." 4
    ok "cosign verify-blob: OK"
  else
    warn "cosign is not available here; the package is checked against the signed release lane's sha256 only."
  fi
  mv "$TMP_DIR/pkg.tgz" "$file"
  printf '%s  %s\n' "$sha" "automagik-omni-${version}.tgz" > "${file}.sha256"
  chmod 600 "$file" "${file}.sha256"
  ok "automagik-omni-${version}.tgz verified (sha256 ${sha:0:12}…)"
  printf '%s' "$file"
}

install_cli() {
  local channel="$1" file status=0
  file="$(fetch_release_package "$channel")" || status=$?
  if [[ "$status" -eq 0 ]]; then
    printf "Installing %s from its GitHub release...\n" "$PACKAGE"
    bun add -g --force "$file" >/dev/null 2>&1 || fail "bun add -g ${file} failed"
  elif [[ "$status" -eq 3 ]]; then
    warn "Omni's release lane could not be reached or names no ${channel} release yet; installing ${PACKAGE}@${channel} from the npm registry instead."
    bun add -g "${PACKAGE}@${channel}" >/dev/null 2>&1 || fail "bun add -g ${PACKAGE}@${channel} failed"
  else
    exit "$status"
  fi
  has omni || fail "omni binary not on PATH after install; check \$PATH includes \$HOME/.bun/bin"
  ok "omni $(omni --version) installed (channel: ${channel})"
}

bootstrap_server() {
  # Hand the wizard off to TS — `omni install --non-interactive` owns
  # NATS download, PM2 registration, pgserve canonical backbone,
  # instance/provider prompts, and writing ~/.omni/config.json.
  printf "Running omni install --non-interactive...\n"
  omni install --non-interactive
}

main() {
  local mode="${1:-server}"
  if [[ "$mode" == "--help" || "$mode" == "-h" ]]; then
    printf "Usage: install.sh [--cli|--server]\n  --cli     CLI only (no server bootstrap)\n  --server  CLI + omni install --non-interactive (default)\n"
    exit 0
  fi
  ensure_bun
  local channel; channel="$(resolve_channel)"
  install_cli "$channel"
  [[ "$mode" != "--cli" ]] && bootstrap_server
  ok "Installation complete. Next: omni status, omni instances list, omni --help."
  # Bun (and so omni) went into ~/.bun/bin on this run's PATH only; the caller's shell lacks it.
  if [[ "${BUN_JUST_INSTALLED:-0}" == "1" ]]; then
    warn "Open a new terminal, or run: export PATH=\"\$HOME/.bun/bin:\$PATH\""
  fi
}

main "$@"
