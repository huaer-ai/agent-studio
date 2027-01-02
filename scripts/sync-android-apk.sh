#!/usr/bin/env bash
# Sync the latest green Android Lite R8 APK from GitHub Actions into Agent Studio's self-hosted APK folder.
# Usage:
#   scripts/sync-android-apk.sh [--root /path/to/studio-root] [--repo owner/repo] [--run-id <id>]
set -euo pipefail

REPO="${AGENT_STUDIO_REPO:-huaer-ai/agent-studio}"
STUDIO_ROOT="${AGENT_STUDIO_ROOT:-$HOME/.agent-studio/state}"
RUN_ID=""
ARTIFACT_NAME="agent-studio-android-lite-apk"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --root) STUDIO_ROOT="$2"; shift 2 ;;
    --repo) REPO="$2"; shift 2 ;;
    --run-id) RUN_ID="$2"; shift 2 ;;
    --artifact) ARTIFACT_NAME="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

command -v gh >/dev/null 2>&1 || { echo "gh CLI is required" >&2; exit 1; }
command -v sha256sum >/dev/null 2>&1 || { echo "sha256sum is required" >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "node is required" >&2; exit 1; }

if [[ -z "$RUN_ID" ]]; then
  RUN_JSON="$(gh run list --repo "$REPO" --workflow android-ci.yml --branch main --status success --limit 1 --json databaseId,number,headSha)"
  RUN_ID="$(node -e 'const a = JSON.parse(process.argv[1]); console.log(a[0]?.databaseId || "");' "$RUN_JSON")"
  RUN_NUM="$(node -e 'const a = JSON.parse(process.argv[1]); console.log(a[0]?.number || "");' "$RUN_JSON")"
else
  [[ "$RUN_ID" =~ ^[0-9]+$ ]] || { echo "Invalid --run-id (must be digits)" >&2; exit 2; }
  RUN_NUM="$(gh run view "$RUN_ID" --repo "$REPO" --json number --jq '.number')"
fi

[[ "$RUN_ID" =~ ^[0-9]+$ ]] || { echo "No successful android-ci.yml run found on main for $REPO" >&2; exit 1; }
[[ "$RUN_NUM" =~ ^[0-9]+$ ]] || { echo "Invalid CI run_number: $RUN_NUM" >&2; exit 1; }

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

gh run download "$RUN_ID" --repo "$REPO" --name "$ARTIFACT_NAME" --dir "$TMP_DIR"
APK_SRC="$(find "$TMP_DIR" -maxdepth 3 -type f -name '*.apk' | head -n 1)"
[[ -n "$APK_SRC" && -f "$APK_SRC" ]] || { echo "No .apk found inside artifact $ARTIFACT_NAME" >&2; exit 1; }

# Extract real versionCode from APK manifest when aapt2/apkanalyzer is installed;
# otherwise match android-ci.yml's exact ANDROID_VERSION_CODE=${{ github.run_number }}.
VERSION_CODE="$RUN_NUM"
if command -v apkanalyzer >/dev/null 2>&1; then
  EXTRACTED="$(apkanalyzer manifest version-code "$APK_SRC" 2>/dev/null | tr -d '[:space:]' || true)"
  if [[ "$EXTRACTED" =~ ^[0-9]+$ ]]; then VERSION_CODE="$EXTRACTED"; fi
elif command -v aapt2 >/dev/null 2>&1; then
  EXTRACTED="$(aapt2 dump badging "$APK_SRC" 2>/dev/null | sed -n "s/.*versionCode='\([0-9]*\)'.*/\1/p" | head -n 1 || true)"
  if [[ "$EXTRACTED" =~ ^[0-9]+$ ]]; then VERSION_CODE="$EXTRACTED"; fi
fi
VERSION_NAME="0.2.${RUN_NUM}-lite"

DEST_DIR="$STUDIO_ROOT/android"
mkdir -p "$DEST_DIR"
chmod 700 "$DEST_DIR"

APK_TMP="$(mktemp "$DEST_DIR/.agent-studio-apk.XXXXXX")"
META_TMP="$(mktemp "$DEST_DIR/.release-json.XXXXXX")"
trap 'rm -rf "$TMP_DIR"; rm -f "$APK_TMP" "$META_TMP"' EXIT

cp "$APK_SRC" "$APK_TMP"
chmod 644 "$APK_TMP"
SHA256="$(sha256sum "$APK_TMP" | awk '{print $1}')"
SIZE_BYTES="$(wc -c < "$APK_TMP" | tr -d ' ')"
UPDATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

node -e '
const fs = require("node:fs");
const [out, vc, vn, sz, sha, rid, ts] = process.argv.slice(1);
const doc = {
  version_code: Number(vc),
  version_name: vn,
  filename: `agent-studio-android-${vn}.apk`,
  size_bytes: Number(sz),
  sha256: sha,
  run_id: rid,
  updated_at: ts,
};
fs.writeFileSync(out, JSON.stringify(doc, null, 2) + "\n", { mode: 0o644 });
' "$META_TMP" "$VERSION_CODE" "$VERSION_NAME" "$SIZE_BYTES" "$SHA256" "$RUN_ID" "$UPDATED_AT"

mv -f "$APK_TMP" "$DEST_DIR/agent-studio-latest.apk"
mv -f "$META_TMP" "$DEST_DIR/release.json"
echo "Staged Android APK at $DEST_DIR/agent-studio-latest.apk (v${VERSION_NAME}, build ${VERSION_CODE}, ${SIZE_BYTES} bytes, sha256=${SHA256:0:12}...)"
