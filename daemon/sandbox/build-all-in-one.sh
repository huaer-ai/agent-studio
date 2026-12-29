#!/usr/bin/env bash
# Build an all-in-one hardened --network none sandbox image with all available coding-agent CLIs
# (claude, codex, opencode, and optionally agy) + latest static agent-studio-daemon.
#
# Usage:
#   # 1) Clean multi-arch build from npm registry (linux/amd64 + linux/arm64):
#   build-all-in-one.sh --npm ghcr.io/<org>/agent-studio-sandbox:all-in-one-v0.8 --push [--base IMAGE]
#   build-all-in-one.sh --npm agent-studio-sandbox:all-in-one-local --load [--base IMAGE]
#
#   # 2) Fast single-host build bundling verified native host ELF binaries (claude/codex/opencode/agy + daemon):
#   build-all-in-one.sh --bundle-host-clis agent-studio-sandbox:rb-all-arm64 [--base IMAGE] [--daemon-bin PATH]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DAEMON_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

usage() {
  cat <<'EOF' >&2
Usage:
  build-all-in-one.sh --npm <image:tag> <--load|--push> [--base <base-image>]
  build-all-in-one.sh --bundle-host-clis <image:tag> [--base <base-image>] [--daemon-bin <path>]
EOF
  exit 2
}

[[ $# -ge 2 ]] || usage
SOURCE_MODE="$1"; shift
IMAGE="$1"; shift

PUSH_MODE="--load"
BASE_IMAGE="agent-studio-sandbox:local"
DAEMON_BIN=""

if [[ "${SOURCE_MODE}" == "--npm" ]]; then
  [[ $# -ge 1 ]] || usage
  PUSH_MODE="$1"; shift
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --base) BASE_IMAGE="${2:-}"; shift 2 ;;
    --daemon-bin) DAEMON_BIN="${2:-}"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; usage ;;
  esac
done

validate_push_tag() {
  local img="$1"
  local name="${img##*/}"
  local tag=""
  [[ "${name}" == *:* ]] && tag="${name#*:}"
  if [[ "${img}" == "agent-studio-sandbox:local" || -z "${tag}" || "${tag}" == "latest" || "${tag}" == "local" ]]; then
    echo "Refusing --push with mutable or local tag (${img}); pass an explicit versioned image tag." >&2
    exit 2
  fi
}

is_native_elf() {
  local f="$1"
  [[ -f "$f" && -x "$f" ]] || return 1
  local magic
  magic="$(od -An -tx1 -N4 "$f" 2>/dev/null | tr -d ' \n')"
  [[ "${magic}" == "7f454c46" ]]
}

resolve_claude_elf() {
  local cand
  for cand in \
    "${CLAUDE_BIN:-}" \
    "$HOME/.npm-global/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe" \
    "$HOME/.local/bin/claude" \
    "$(command -v claude 2>/dev/null || true)"; do
    [[ -n "${cand}" ]] || continue
    local real
    real="$(readlink -f "${cand}" 2>/dev/null || echo "${cand}")"
    if is_native_elf "${real}"; then
      echo "${real}"
      return 0
    fi
  done
  return 1
}

resolve_codex_dir() {
  local arch_triple
  case "$(uname -m)" in
    x86_64|amd64) arch_triple="x86_64-unknown-linux-musl" ;;
    aarch64|arm64) arch_triple="aarch64-unknown-linux-musl" ;;
    *) return 1 ;;
  esac
  local cand
  for cand in \
    "${CODEX_BIN:-}" \
    "$HOME/.nvm/versions/node/"*"/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-"*"/vendor/${arch_triple}/bin/codex" \
    "$HOME/.npm-global/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-"*"/vendor/${arch_triple}/bin/codex" \
    "/usr/local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-"*"/vendor/${arch_triple}/bin/codex" \
    "$(command -v codex 2>/dev/null || true)"; do
    [[ -n "${cand}" && -e "${cand}" ]] || continue
    local real
    real="$(readlink -f "${cand}" 2>/dev/null || echo "${cand}")"
    if is_native_elf "${real}"; then
      dirname "${real}"
      return 0
    fi
  done
  return 1
}

resolve_opencode_elf() {
  local cand
  for cand in \
    "${OPENCODE_BIN:-}" \
    "$HOME/.opencode/bin/opencode" \
    "$HOME/.npm-global/bin/opencode" \
    "/usr/local/bin/opencode"; do
    [[ -n "${cand}" && -e "${cand}" ]] || continue
    local real
    real="$(readlink -f "${cand}" 2>/dev/null || echo "${cand}")"
    if is_native_elf "${real}"; then
      echo "${real}"
      return 0
    fi
  done
  return 1
}

resolve_agy_elf() {
  local cand
  for cand in \
    "${AGY_BIN:-}" \
    "$HOME/.local/bin/agy" \
    "/usr/local/bin/agy" \
    "$(command -v agy 2>/dev/null || true)"; do
    [[ -n "${cand}" && -e "${cand}" ]] || continue
    local real
    real="$(readlink -f "${cand}" 2>/dev/null || echo "${cand}")"
    if is_native_elf "${real}"; then
      echo "${real}"
      return 0
    fi
  done
  return 1
}

TMP_CTX="$(mktemp -d "${TMPDIR:-/tmp}/as-allinone-XXXXXX")"
trap 'rm -rf "${TMP_CTX}"' EXIT
mkdir -p "${TMP_CTX}/staged-bin"
cp "${SCRIPT_DIR}/Dockerfile.all-in-one" "${TMP_CTX}/Dockerfile.all-in-one"

case "${SOURCE_MODE}" in
  --npm)
    case "${PUSH_MODE}" in
      --push)
        validate_push_tag "${IMAGE}"
        SMOKE_TAG="agent-studio-sandbox:all-in-one-prepush-smoke-$$"
        trap 'docker image rm -f "${SMOKE_TAG}" >/dev/null 2>&1 || true; rm -rf "${TMP_CTX}"' EXIT
        echo "=== Pre-push local build & --network none smoke check (${SMOKE_TAG}) ==="
        DOCKER_BUILDKIT=1 docker build \
          -f "${TMP_CTX}/Dockerfile.all-in-one" \
          --build-arg "BASE_IMAGE=${BASE_IMAGE}" \
          --build-arg "CLI_SOURCE=npm" \
          --build-arg "BAKED_CLIS=claude,codex,opencode" \
          -t "${SMOKE_TAG}" \
          "${TMP_CTX}"
        docker run --rm --network none --entrypoint /bin/sh "${SMOKE_TAG}" -c '
          set -eu
          [ "$(id -u)" = "10001" ]
          [ "$(whoami)" = "agent" ]
          ! command -v sshd >/dev/null 2>&1
          node --version | grep -Eq "^v22\."
          for c in claude codex opencode; do
            p="$(command -v "$c")"
            [ -n "$("$p" --version 2>&1 | head -n 1)" ]
          done
        '
        docker image rm -f "${SMOKE_TAG}" >/dev/null 2>&1 || true
        docker buildx build \
          --platform linux/amd64,linux/arm64 \
          -f "${TMP_CTX}/Dockerfile.all-in-one" \
          --build-arg "BASE_IMAGE=${BASE_IMAGE}" \
          --build-arg "CLI_SOURCE=npm" \
          --build-arg "BAKED_CLIS=claude,codex,opencode" \
          -t "${IMAGE}" \
          --push \
          "${TMP_CTX}"
        ;;
      --load)
        DOCKER_BUILDKIT=1 docker build \
          -f "${TMP_CTX}/Dockerfile.all-in-one" \
          --build-arg "BASE_IMAGE=${BASE_IMAGE}" \
          --build-arg "CLI_SOURCE=npm" \
          --build-arg "BAKED_CLIS=claude,codex,opencode" \
          -t "${IMAGE}" \
          "${TMP_CTX}"
        ;;
      *)
        echo "Unsupported mode (${PUSH_MODE}); expected --load or --push." >&2
        exit 2
        ;;
    esac
    ;;

  --bundle-host-clis)
    FOUND_CLIS=()

    if [[ -n "${DAEMON_BIN}" && -f "${DAEMON_BIN}" ]]; then
      is_native_elf "${DAEMON_BIN}" || { echo "daemon bin is not a native ELF binary: ${DAEMON_BIN}" >&2; exit 2; }
      cp "${DAEMON_BIN}" "${TMP_CTX}/staged-bin/agent-studio-daemon"
      chmod 0755 "${TMP_CTX}/staged-bin/agent-studio-daemon"
      echo "Staged agent-studio-daemon from ${DAEMON_BIN}"
    fi

    if claude_elf="$(resolve_claude_elf)"; then
      cp "${claude_elf}" "${TMP_CTX}/staged-bin/claude"
      chmod 0755 "${TMP_CTX}/staged-bin/claude"
      FOUND_CLIS+=("claude")
      echo "Staged claude ELF from ${claude_elf}"
    fi

    if codex_dir="$(resolve_codex_dir)"; then
      cp "${codex_dir}/codex" "${TMP_CTX}/staged-bin/codex"
      chmod 0755 "${TMP_CTX}/staged-bin/codex"
      if [[ -f "${codex_dir}/codex-code-mode-host" ]] && is_native_elf "${codex_dir}/codex-code-mode-host"; then
        cp "${codex_dir}/codex-code-mode-host" "${TMP_CTX}/staged-bin/codex-code-mode-host"
        chmod 0755 "${TMP_CTX}/staged-bin/codex-code-mode-host"
      fi
      FOUND_CLIS+=("codex")
      echo "Staged codex ELF from ${codex_dir}"
    fi

    if opencode_elf="$(resolve_opencode_elf)"; then
      cp "${opencode_elf}" "${TMP_CTX}/staged-bin/opencode"
      chmod 0755 "${TMP_CTX}/staged-bin/opencode"
      FOUND_CLIS+=("opencode")
      echo "Staged opencode ELF from ${opencode_elf}"
    fi

    if agy_elf="$(resolve_agy_elf)"; then
      cp "${agy_elf}" "${TMP_CTX}/staged-bin/agy"
      chmod 0755 "${TMP_CTX}/staged-bin/agy"
      FOUND_CLIS+=("agy")
      echo "Staged agy ELF from ${agy_elf}"
    fi

    if [[ ${#FOUND_CLIS[@]} -eq 0 ]]; then
      echo "No native host CLI ELF binaries found (checked claude, codex, opencode, agy)." >&2
      exit 1
    fi

    BAKED_CSV="$(IFS=,; echo "${FOUND_CLIS[*]}")"
    DOCKER_BUILDKIT=1 docker build \
      -f "${TMP_CTX}/Dockerfile.all-in-one" \
      --build-arg "BASE_IMAGE=${BASE_IMAGE}" \
      --build-arg "CLI_SOURCE=staged" \
      --build-arg "BAKED_CLIS=${BAKED_CSV}" \
      -t "${IMAGE}" \
      "${TMP_CTX}"

    echo "=== Smoke-testing ${IMAGE} under --network none (non-root agent) ==="
    docker run --rm --network none --entrypoint /bin/sh "${IMAGE}" -c '
      set -e
      echo "uid=$(id -u) user=$(whoami)"
      for c in '"${FOUND_CLIS[*]}"'; do
        p="$(command -v "$c")"
        ver_out="$("$p" --version 2>&1)"
        ver="$(printf "%s\n" "$ver_out" | head -n 1)"
        echo "OK $c -> $p ($ver)"
      done
    '
    ;;

  *)
    echo "Unsupported source mode (${SOURCE_MODE}); expected --npm or --bundle-host-clis." >&2
    exit 2
    ;;
esac
