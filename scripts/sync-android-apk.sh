#!/usr/bin/env bash
# Sync the latest green Android Lite R8 APK from GitHub Actions into Agent Studio's self-hosted APK folder.
# Usage:
#   scripts/sync-android-apk.sh [--root /path/to/studio-root] [--repo owner/repo] [--run-id <id>]
set -euo pipefail

REPO="${AGENT_STUDIO_REPO:-huaer-ai/agent-studio}"
STUDIO_ROOT="${AGENT_STUDIO_ROOT:-$HOME/.dsh/profiles/agent-studio/agent-studio}"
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

if [[ -z "$RUN_ID" ]]; then
  RUN_JSON="$(gh run list --repo "$REPO" --workflow android-ci.yml --branch main --status success --limit 1 --json databaseId,number,headSha)"
  RUN_ID="$(node -e 'const a = JSON.parse(process.argv[1]); console.log(a[0]?.databaseId || "");' "$RUN_JSON")"
  RUN_NUM="$(node -e 'const a = JSON.parse(process.argv[1]); console.log(a[0]?.number || "2");' "$RUN_JSON")"
else
  RUN_NUM="$(gh run view "$RUN_ID" --repo "$REPO" --json number --jq '.number')"
fi

[[ -n "$RUN_ID" ]] || { echo "No successful android-ci.yml run found on main for $REPO" >&2; exit 1; }

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

gh run download "$RUN_ID" --repo "$REPO" --name "$ARTIFACT_NAME" --dir "$TMP_DIR"
APK_SRC="$(find "$TMP_DIR" -maxdepth 3 -type f -name '*.apk' | head -n 1)"
[[ -n "$APK_SRC" && -f "$APK_SRC" ]] || { echo "No .apk found inside artifact $ARTIFACT_NAME" >&2; exit 1; }

DEST_DIR="$STUDIO_ROOT/android"
mkdir -p "$DEST_DIR"
chmod 700 "$DEST_DIR"

APK_TMP="$DEST_DIR/agent-studio-latest.apk.tmp"
APK_DEST="$DEST_DIR/agent-studio-latest.apk"
META_TMP="$DEST_DIR/release.json.tmp"
META_DEST="$DEST_DIR/release.json"

cp "$APK_SRC" "$APK_TMP"
chmod 644 "$APK_TMP"
SHA256="$(sha256sum "$APK_TMP" | awk '{print $1}')"
SIZE_BYTES="$(wc -c < "$APK_TMP" | tr -d ' ')"
VERSION_CODE="$((100 + RUN_NUM))"
VERSION_NAME="0.2.${RUN_NUM}"
UPDATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

mv -f "$APK_TMP" "$APK_DEST"
cat > "$META_TMP" <<JSON
{
  "version_code": ${VERSION_CODE},
  "version_name": "${VERSION_NAME}-lite",
  "filename": "agent-studio-android-${VERSION_NAME}-lite.apk",
  "size_bytes": ${SIZE_BYTES},
  "sha256": "${SHA256}",
  "run_id": "${RUN_ID}",
  "updated_at": "${UPDATED_AT}"
}
JSON
mv -f "$META_TMP" "$META_DEST"
echo "Staged Android APK at $APK_DEST (v${VERSION_NAME}-lite, build ${VERSION_CODE}, ${SIZE_BYTES} bytes, sha256=${SHA256:0:12}...)"
