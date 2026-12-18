#!/usr/bin/env bash
# Build and optionally push multi-arch (linux/amd64 + linux/arm64) sandbox base image
# to Docker Hub (e.g. docker.io/<org>/agent-studio-sandbox:v0.5) or GitHub Container Registry
# (e.g. ghcr.io/<org>/agent-studio-sandbox:v0.5). Supports Q11=B & quality.N3.
set -euo pipefail

IMAGE="${1:-agent-studio-sandbox:local}"
MODE="${2:---load}" # pass --push to publish multi-arch manifest list to Docker Hub or ghcr.io
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DAEMON_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

case "${MODE}" in
  --push)
    NAME="${IMAGE##*/}"
    TAG=""
    if [[ "${NAME}" == *:* ]]; then
      TAG="${NAME#*:}"
    fi
    if [[ "${IMAGE}" == "agent-studio-sandbox:local" || -z "${TAG}" || "${TAG}" == "latest" || "${TAG}" == "local" ]]; then
      echo "Refusing --push with mutable or local tag (${IMAGE}); pass an explicit versioned image tag (e.g. ghcr.io/<org>/agent-studio-sandbox:v0.5)." >&2
      exit 2
    fi
    docker buildx build \
      --platform linux/amd64,linux/arm64 \
      -f "${SCRIPT_DIR}/Dockerfile" \
      -t "${IMAGE}" \
      --push \
      "${DAEMON_DIR}"
    ;;
  --load)
    # Local single-host validation build for current arch.
    DOCKER_BUILDKIT=1 docker build \
      -f "${SCRIPT_DIR}/Dockerfile" \
      -t "${IMAGE}" \
      "${DAEMON_DIR}"
    ;;
  *)
    echo "Unsupported mode (${MODE}); expected --load or --push." >&2
    exit 2
    ;;
esac
