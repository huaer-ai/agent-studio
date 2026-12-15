# 沙箱（sandbox-docker）与 Go Host Daemon 执行架构

版本：v0.5（内核锁定 `status: confirmed`）；状态：**核心已实现并通过单元、双架构静态构建及真机 OpenSSH 联调验证**（多架构真容器运行待在带 `dockerd` 的宿主机执行）。

本文替代早期基于“容器内 `sshd` + `ProxyCommand`”的草案，落盘当前执行架构的真实实现与边界，对应唯一内核真相源 [kernel.yaml](../kernel.yaml) 与 [KERNEL.md](../KERNEL.md)。

## 1. 为什么放弃容器内 `sshd` 改用静态 Go `Host Daemon` + 容器外 `Egress Gateway`

1. **代理与密钥绝不进容器（`I10`）**：把代理放进容器或把真实 API Key / Git Token / 上游代理账密作为环境变量塞进容器，容器内的 Code Agent 既可直接读明文密钥，也可绕过代理直连外网。
2. **断线不杀任务、实时结构化回显（`I11`）**：裸 SSH stdio 管道一断线，远端进程就失联或丢输出；主机侧常驻 Go Daemon 把所有受管 `AgentRun` 与控制连接解耦，按单调 `seq` 写入环形缓冲，中央重连携带 `last_seq` 无缝续播且审批幂等不重放副作用。
3. **跨架构零依赖分发（`N3`）**：单文件 `CGO_ENABLED=0` 静态 Go 二进制同时覆盖 `linux/amd64` 与 `linux/arm64`，不依赖目标主机上的 Node/Python 运行时，通过 SSH 按 `Host.arch` 自动核验 SHA-256 分发。

## 2. 执行架构与网络隔离拓扑

```
中央控制面 dsh（0 行修改核心，纯插件：agent-studio-dsh + dsh-better-sidebar + ds-harness-remote）
  │  JSON-RPC 2.0 over NDJSON（daemon/proto/daemon-rpc.v1.json）
  │  SSH 隧道 / UDS
  ▼
远端主机：静态 Go Host Daemon（linux/amd64 & linux/arm64）
  ├── Egress Gateway（容器外 UDS：~/.agent-studio/daemon-state/egress/egress.sock）
  │     ├── 默认拒绝（default-deny）+ 精确域名 / *.wildcard / CIDR 目标分流（direct / upstream_proxy / deny）
  │     ├── 上游代理认证头仅在宿主机内存注入（容器不知代理地址与密码）
  │     └── /_llm/<provider>、/_mcp/<name>、/_git/<host> 反代网关：剥离容器占位符，仅对精确目标注入真实密钥
  ├── Syncer（隔离只读托管目录：~/.agent-studio/daemon-state/managed）
  │     └── 仅落盘脱敏后的 skills / mcp-servers.json / plugins.json（支持 GitHub & GitLab 含自建）/ models.json
  ├── Runner Supervisor（托管 5 大后端进程：dsh / claude-code / codex / agy / opencode 2.0）
  │     └── 单调 seq 环形缓冲 + 幂等 approval + live switch_model
  └── Docker Sandbox Manager（强制 --network none）
        └── 容器内 PID 1：`agent-studio-daemon uds-bridge`（127.0.0.1:18080 → /run/agent-studio/egress.sock）
              ├── /workspace                         (rw)  项目目录
              ├── /etc/agent-studio/managed          (ro)  宿主机只读托管目录（零明文密钥）
              ├── /run/agent-studio                  (ro)  可连接容器外 Egress Gateway UDS，不可替换套接字
              └── /var/lib/agent-studio/state        (rw)  后端原生断点状态（HOME，不污染宿主机 ~/.claude）
```

## 3. 容器安全硬约束（不可被 Profile 放宽）

由 [docker.go](../daemon/internal/sandbox/docker.go) 与 [Dockerfile](../daemon/sandbox/Dockerfile) 强制执行：

| 维度 | 强制策略 |
| --- | --- |
| 网络 | 强制 `--network none`，容器无任何外部网卡；全部出网必须经宿主机挂载的 UDS 进入容器外 `Egress Gateway` |
| 权限 | `--cap-drop ALL`、`--security-opt no-new-privileges:true`，不传入宿主用户的附加组。Rootless Docker（优先模式）在 userns 内使用 `0:0`（映射到宿主机当前非特权用户，无宿主机 root 权限，避免 subuid 文件与 `git dubious ownership`）并叠加 `--read-only` 根文件系统与 `/tmp`、`/var/tmp` tmpfs；标准 rootful Docker 非 root daemon 对齐有效 UID:GID，root daemon 降权为 `10001:<egid>`。容器只读挂载运行时合成的 `/etc/passwd` 与 `/etc/group`（并设置 `USER`/`LOGNAME`）以保证 `os.userInfo()`、`getpass` 与 `git` 正常解析 |
| 文件系统 | 仅挂载工作区（`rw`）、只读托管配置（`ro`）、UDS 目录（`ro`）、独立 `agent-state` 目录（`rw`）及只读合成身份文件；不挂载宿主机 `$HOME` 或 `docker.sock` |
| 凭据与密钥 | 目标分流规则、上游代理账密、LLM Key、GitHub/GitLab Token、远程 MCP 认证头**永不进入容器磁盘与环境变量** |
| 资源配额 | `--cpus`、`--memory`、`--pids-limit` 均设默认值并受 `Profile.sandbox_spec` 约束 |

**升级与存量沙箱（#169）**：先更新执行主机程序，再更新中央插件。旧主机程序无法复检挂载时，工作区会提示更新，并拒绝创建或重连沙箱。新版在启动和重连前检查 Docker 实际挂载到 `/workspace` 的目录，解析符号链接后须与登记路径一致，且不得与主机的 XDG 私有目录重叠。同机部署还会排除中央状态目录、dsh 与 agents 主目录、内置技能及自定义中央目录；这些路径不发往其他主机。如果显示 `unsafe-sandbox-root`，请保留原项目文件，移除旧沙箱，再选择独立的项目目录重建。

daemon 自管目录（`managed`、`egress`、`agent-state` 与同步产物）由 daemon 显式 `chmod` 维护（同 UID 映射时保持 `0700` 私有，root daemon 组映射时放开所需组权限，不受 `UMask=0077` 影响），创建沙箱绝不更改项目目录的权限或所有者。Rootless Docker 与标准非 root daemon 均直接对齐宿主用户属主，无需修改项目权限；标准 rootful Docker 下，如果宿主 daemon 以 root 运行，容器会降权为 `10001:<egid>`。项目文件须允许该身份读写；组权限可以满足文件读写，但不能通过 Git 的仓库属主检查。此模式下建议使用宿主上由 UID `10001` 拥有的专用工作副本（包括工作区根目录和 `.git`），无需改动开发者原仓库的属主。上述标准 Docker 配置假设未启用 `userns-remap`；启用该选项时 UID/GID 会再次映射，本方案不自动适配。不应使用 `chmod 777` 或在容器中提权来修复挂载。升级 daemon 后需要重建既有容器，才能应用新的运行身份和只读挂载；重建不会删除宿主项目和后端状态目录。

## 4. 统一单版本 `Profile` 与双层控制面

- **单版本原地更新（`Q9=A`、`Q1=C`）**：废除多版本历史表，统一通过 8 段结构（`egress_rules`、`model_config`、`backends`、`skills`、`mcp_servers`、`plugins`、`git`、`sandbox_spec` + `secrets` 引用）在控制面或总控会话一次下发，变更立即同步至托管目录并热更新容器外 `Egress Gateway`。
- **插件源与边界**：`Profile.plugins`（执行端 Code Agent 插件）原生支持 `github`、`gitlab`（含自建 GitLab 与多级子组）、`git`（仅允许 `https://` 协议，拒绝本地路径与私有/回环 IP）、`npm`、`marketplace`，与运行在中央的 DSH Plugin（`agent-studio-dsh`、`dsh-better-sidebar`、`ds-harness-remote`）完全分层。
- **私网端点防 SSRF 与停止容器恢复（N-a / N-b）**：容器外 `Egress Gateway` 仅允许经显式 IP/CIDR 规则放行私网地址，私网域名（如 `http://ollama.lan:11434`）会被 SSRF 检查 fail-closed 拦截，请改用 IP 字面量加对应 CIDR 放行规则；主机重启后若沙箱容器处于停止态（`container-stopped`），主机重新上线或点击“重新连接”时由守护进程通过 `sandbox.start` 原地 `docker start` 同一容器（保留 `container_id` 与世代号）。
- **显式沙箱镜像要求（#75）**：创建 Docker 沙箱必须通过表单或档案 `sandbox_spec.image` 显式提供镜像（不再隐式回退到未发布的可变 `:latest` 标签）。
- **双层控制面**：
  - **层 1（单会话直驱）**：经 `ctx.llm.registerAdapter` 零 fork 注册 4 个外部后端（`studio:claude-code`、`studio:codex`、`studio:agy`、`studio:opencode`）+ 原生 `dsh`，支持 T3 Code 风格同后端实时切模型（`switchSessionModel`）及跨后端安全分叉。
  - **层 2（中央总控 Agent）**：经 `ctx.tools.register` 注册 `studio_*` 全局调度与统一配置下发工具集，与 `ds-harness-remote` 的 `remote_*` 零冲突共存。
- **会话持久化分工**：主对话历史、工具摘要、审批记录与原生恢复指针统一落盘在中央 `dsh`（`dsh-session-persistence-jsonl`）；执行端仅在独立挂载的 `agent-state` 保留后端原生断点以支持 `--resume`，并在 Go Daemon 内存保留短时 `seq` 环形缓冲用于断线补播。

## 5. 镜像构建与真机验收

- **双架构静态 Go Daemon**：在仓库根目录执行 `make -C daemon test && make -C daemon verify-static`，生成并核验 `daemon/dist/agent-studio-daemon-linux-{amd64,arm64}`（`CGO_ENABLED=0` 静态 ELF）。
- **多架构沙箱镜像（Docker Hub / `ghcr.io`）**：在装有 Docker Buildx 的宿主机执行：
  ```bash
  daemon/sandbox/build-multiarch.sh ghcr.io/<org>/agent-studio-sandbox:v0.5 --push
  ```
- **让 OpenCode 在沙箱中可用**：基础镜像提供隔离和网关桥，不等于容器里已经装好 Agent CLI；宿主机能运行 `opencode` 也不代表沙箱能运行。在执行主机上使用[派生镜像示例](examples/Dockerfile.opencode)，准备只含一个目标架构可执行文件 `opencode` 的构建上下文，从可信发布渠道核对预期 SHA-256，然后离线构建：
  ```bash
  docker build --network=none -f docs/examples/Dockerfile.opencode \
    --build-arg STUDIO_BASE="$STUDIO_BASE" --build-arg OPENCODE_SHA256="$EXPECTED_SHA256" \
    -t agent-studio-sandbox:opencode-local "$OPENCODE_BUILD_CONTEXT"
  docker run --rm --network=none --entrypoint /usr/local/bin/opencode agent-studio-sandbox:opencode-local --version
  ```
  `STUDIO_BASE` 是本机已有、与 daemon 匹配的 Studio 基础镜像（发布时固定摘要）；不要使用普通 Linux 镜像替代。正常创建工作区时**不覆盖入口点**。在“新建 Docker 工作区”的镜像栏填 `agent-studio-sandbox:opencode-local`，或将档案 `sandbox_spec.image` 指向它。改镜像不会升级既有容器。档案还需包含实际可达的 `model_config.providers` 及 OpenCode 后端绑定，并同步给所选主机；选得出模型、容器内 CLI 可启动、工具确实落盘是三项不同检查。
- **零 SSH 反向 WebSocket 传输与持久化边界（#38 / #71）**：
  - 一键引导脚本（`/agent-studio/bootstrap.sh`）与静态 Go Host Daemon（`agent-studio-daemon --connect`）默认要求非回环地址使用 **HTTPS / WSS（TLS）**，仅当运维在可信私网显式启用 `allow_insecure`（`--allow-insecure`）时才允许非回环明文 `http://` / `ws://`。
  - 引导脚本在具备 `systemd` 的主机上优先安装系统级 unit（root）或用户级 `systemd --user` unit 并自动执行 `loginctl enable-linger` 以防止 SSH 退出登录或主机重启后守护进程掉线；若无 `systemd` 或无法启用 linger，会在引导日志及主机注册元数据中显式标注 `persistence_mode` 与告警。
- **自动化验证覆盖**：
  - Go 单元测试（含 `-race`）：`daemon/internal/{egress,ringbuf,runner,sandbox,syncer,rpc}`（含 `sandbox.list` 标签枚举与双架构静态 ELF 验证）
  - 控制面与真实 Go Daemon 端到端：`scripts/dev/daemon-rpc.test.mjs`、`scripts/dev/step3-control-plane.test.mjs`（含真实 OpenSSH 静态二进制上传校验连接）
  - 真实浏览器 UI 与内核不变量：`scripts/dev/panel.test.mjs`（真实 Chromium）、`scripts/dev/kernel-invariants.test.mjs`、`scripts/dev/state.test.mjs`
  - 零 SSH / 零 Node 真机链路：`daemon/sandbox/verify-zero-ssh.mjs`（一行 `curl|bash` 引导，守护进程反向 WebSocket 外连，覆盖文件/上传/Git/原生工具/断线重连/错误令牌拒绝）；Go 侧 `daemon/internal/{rws,hostfs,hostexec}` 与 `daemon/internal/rpc/data_plane_test.go`
