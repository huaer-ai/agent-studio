# Multi-arch (linux/amd64 + linux/arm64) hardened sandbox base image for Agent Studio (Q11=B, N3, I10, #75).
# Base images are pinned to official Docker Hub multi-arch OCI index digests; update via Dependabot.
# Builder toolchain satisfies daemon/go.mod (go 1.24+) while tracking Dependabot-pinned Go releases.
# Runs under Docker --network none with ZERO sshd and ZERO embedded credentials;
# PID 1 launches `agent-studio-daemon uds-bridge` mapping 127.0.0.1:18080 -> /run/agent-studio/egress.sock.

FROM --platform=$BUILDPLATFORM golang:1.27-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS daemon-builder
ARG TARGETOS=linux
ARG TARGETARCH
WORKDIR /src
COPY go.mod ./
COPY proto ./proto
COPY cmd ./cmd
COPY internal ./internal
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} \
    go build -trimpath -ldflags "-s -w" -o /out/agent-studio-daemon ./cmd/agent-studio-daemon

FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git ripgrep jq python3 python3-venv nodejs npm bash tini \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -m -u 10001 -s /bin/bash agent \
    && mkdir -p /workspace /etc/agent-studio/managed /run/agent-studio /run/agent-studio-preview /var/lib/agent-studio/state \
    && chown -R agent:agent /workspace /var/lib/agent-studio/state

COPY --from=daemon-builder /out/agent-studio-daemon /usr/local/bin/agent-studio-daemon
RUN chmod 0755 /usr/local/bin/agent-studio-daemon

LABEL org.opencontainers.image.source="https://github.com/huaer-ai/agent-studio" \
      org.opencontainers.image.description="Agent Studio hardened --network none multi-arch sandbox base image" \
      org.agent-studio.sandbox.variant="base"

USER agent
WORKDIR /workspace
ENV HOME=/var/lib/agent-studio/state \
    USER=agent \
    LOGNAME=agent \
    AGENT_STUDIO_EGRESS_SOCK=/run/agent-studio/egress.sock \
    AGENT_STUDIO_PREVIEW_SOCK=/run/agent-studio-preview/preview.sock \
    AGENT_STUDIO_MANAGED_DIR=/etc/agent-studio/managed \
    AGENT_STUDIO_STATE_DIR=/var/lib/agent-studio/state \
    HTTP_PROXY=http://127.0.0.1:18080 \
    HTTPS_PROXY=http://127.0.0.1:18080 \
    NO_PROXY=127.0.0.1,localhost

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/agent-studio-daemon", "uds-bridge", "--listen", "127.0.0.1:18080", "--socket", "/run/agent-studio/egress.sock", "--preview-socket", "/run/agent-studio-preview/preview.sock"]
