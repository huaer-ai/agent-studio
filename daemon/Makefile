GO ?= $(shell which go 2>/dev/null || echo $(HOME)/.local/go/bin/go)
DIST ?= dist
LDFLAGS := -s -w $(if $(VERSION),-X github.com/deepseek-ai/agent-studio-daemon/internal/proto.DaemonVersion=$(VERSION),)

.PHONY: test build-amd64 build-arm64 build-all verify-static clean

test:
	$(GO) test -v -race -p 1 ./...

build-amd64:
	@mkdir -p $(DIST)
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o $(DIST)/agent-studio-daemon-linux-amd64 ./cmd/agent-studio-daemon

build-arm64:
	@mkdir -p $(DIST)
	CGO_ENABLED=0 GOOS=linux GOARCH=arm64 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o $(DIST)/agent-studio-daemon-linux-arm64 ./cmd/agent-studio-daemon

build-all: build-amd64 build-arm64
	@cd $(DIST) && sha256sum agent-studio-daemon-linux-amd64 agent-studio-daemon-linux-arm64 > SHA256SUMS
	@cat $(DIST)/SHA256SUMS

verify-static: build-all
	@for bin in $(DIST)/agent-studio-daemon-linux-amd64 $(DIST)/agent-studio-daemon-linux-arm64; do \
		echo "Verifying static binary: $$bin"; \
		file "$$bin" | grep -E "statically linked|static-pie" >/dev/null || (echo "ERROR: $$bin is not statically linked"; exit 1); \
	done
	@file $(DIST)/agent-studio-daemon-linux-amd64 | grep -qi "x86-64" || (echo "ERROR: amd64 arch mismatch"; exit 1)
	@file $(DIST)/agent-studio-daemon-linux-arm64 | grep -qi "aarch64" || (echo "ERROR: arm64 arch mismatch"; exit 1)
	@echo "PASS: both linux/amd64 and linux/arm64 static Go binaries verified (N3)"

clean:
	rm -rf $(DIST)
