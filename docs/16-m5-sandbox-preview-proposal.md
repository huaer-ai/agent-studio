# Phase B · M5 独立设计提案：零打洞沙箱端口预览隧道（Sandbox Port Preview）

> **状态**：方案评审草案（暂不实施） · **范围界定**：Phase B · **M5**（在不打破 `--network none` 物理隔离、`I10` 零密钥入容器、`N2`/`I11` 控制面时延与主站会话安全边界的前提下，提供沙箱/执行机本地 Web 服务的安全浏览器预览） · **基线**：Phase A 完成后基线（[kernel.yaml](../kernel.yaml) / [KERNEL.md](../KERNEL.md) / [管理体验演进方案](14-management-ux-roadmap.md) D4） · **日期**：2026-12-19
>
> **阅读说明**：本文仅定义 M5 双向隧道传输架构、浏览器 Origin/Cookie 隔离模型、防代理反弹与队头阻塞护栏、内核影响清单及待拍板决策（`M5-D1`–`M5-D4`），**不修改 [kernel.yaml](../kernel.yaml) 或任何运行时代码**。评审定案后，先合入独立内核 PR，再分小 PR 实施。

---

## 1. 背景与核心矛盾

在强隔离 Docker 沙箱（[docker.go](../daemon/internal/sandbox/docker.go)）中开发前端、API 或全栈 Web 应用时，Agent 会启动 `vite` / `next dev` / `python -m http.server` 等服务监听容器内 `127.0.0.1:<port>`。但 Agent Studio 为守住 `I10` 采用了极端严格的物理隔离：

1. **零网卡隔离（`--network none`）**：容器内没有 eth0 或容器网桥，宿主机无法通过 Docker 端口映射（`-p`）或容器 IP 直接 `dial` 容器内监听端口；
2. **现有 `uds-bridge` 为单向出网**：容器 PID 1（[Dockerfile](../daemon/sandbox/Dockerfile) / [bridge.go](../daemon/internal/egress/bridge.go)）仅监听容器内 `127.0.0.1:18080` 并单向转发到宿主机共享挂载的 `/run/agent-studio/egress.sock`；共享套接字无法识别来源容器身份；
3. **浏览器主站会话隔离风险（RFC 6265）**：Cookie **不按端口隔离**，同主域子域也属 *same-site*（`SameSite` 失效且存在向父域 `.example.com` 的 cookie tossing 风险）；此外 `<iframe sandbox>` 可通过“新标签页直开 URL”直接绕过；
4. **控制面队头阻塞风险（`N2` / `I11`）**：开发服务器常传输数 MB 的未压缩 JS Bundle、SourceMap、图片及长连接 HMR WebSocket，若复用到 `/agent-studio/daemon-ws` 控制面通道，会直接拖垮 `workspace-latency.mjs --check-round-trips` 与 `AgentRun` 审批/流式事件延迟。

### 明确不做（Non-Goals）

- **绝不取消沙箱 `--network none`**，绝不为预览开放 `-p` 容器端口映射或引入 Docker 网桥；
- **绝不向容器内注入预览认证令牌或主站 Cookie（守住 `I10`）**；
- **绝不把“同主域不同端口”当作独立安全边界**，也不依赖 `<iframe sandbox>` 作为唯一隔离手段；
- **绝不提供公开匿名外网分享链接**（全部预览仅对通过 `I5` 认证的部署所有者 `owner` 开放，带短 TTL 租约）。

---

## 2. 端到端数据面架构（零打洞 + 零凭据入容器 + 防队头阻塞）

```mermaid
flowchart LR
    Browser["浏览器 (独立预览域 Mode 5A / CSP 沙箱 Mode 5B)"]
    Central["中央 dsh Preview Proxy<br/>(剥离主站 Cookie/Auth + Origin 隔离)"]
    RWS["专用预览反向 WS<br/>/agent-studio/preview-ws<br/>(独立于 /agent-studio/daemon-ws)"]
    Daemon["执行主机 Go Host Daemon<br/>(校验 env_id 与端口白名单)"]
    PerEnvUDS["每环境只读挂载 UDS<br/>&lt;state&gt;/sandboxes/&lt;env&gt;/preview/preview.sock:ro"]
    PID1["容器 PID 1 uds-bridge<br/>(反向多路复用拨号 + 禁拨 18080)"]
    DevSrv["沙箱内 Web 服务<br/>127.0.0.1:&lt;port&gt;"]

    Browser <-->|"HTTPS / WSS"| Central
    Central <-->|"二进制流多路复用 + 背压流控"| RWS
    RWS <-->|"出站穿透 NAT"| Daemon
    Daemon <-->|"OS 挂载级 env_id 身份隔离"| PerEnvUDS
    PerEnvUDS <-->|"容器主动外连 (零令牌)"| PID1
    PID1 <-->|"仅限 127.0.0.1:&lt;port&gt;"| DevSrv
```

### 2.1 每环境独立预览 UDS（OS 挂载级身份隔离，零密钥入容器）

1. **宿主侧挂载布局**（扩展 [docker.go](../daemon/internal/sandbox/docker.go)）：
   - Host Daemon 为每个沙箱在 `<stateRoot>/sandboxes/<env_id>/preview/` 下监听独立 Unix Domain Socket `preview.sock`（宿主机目录权限遵循现有 rootless/rootful 属主对齐机制）；
   - 仅把该沙箱自己的预览目录以 **只读** 挂载进容器：`-v <stateRoot>/sandboxes/<env_id>/preview:/run/agent-studio/preview:ro`；
   - 容器进程可 `connect()` 该 UDS，无法 `unlink`/替换套接字，也完全看不到其他沙箱的 `preview.sock`；
   - **零令牌认证**：Host Daemon 通过 `accept()` 所在的监听器路径直接确知对端唯一归属 `env_id`，既防止沙箱 A 冒领沙箱 B 的预览流，又避免向容器注入任何额外 Token 触碰 `I10` 边界。
2. **容器侧 PID 1 反向多路复用通道（零第三方依赖）**：
   - 扩展 [Dockerfile](../daemon/sandbox/Dockerfile) 中 `agent-studio-daemon uds-bridge` 启动参数，新增可选 `--preview-socket /run/agent-studio/preview/preview.sock`；
   - PID 1 在后台主动 `dial("unix", previewSock)` 与 Host Daemon 建立单条常驻二进制流多路复用连接（Go 标准库零依赖轻量帧协议：固定 9 字节帧头 `[type:1][stream_id:4][len:4]`，支持 `OPEN(port)` / `OPEN_OK` / `OPEN_ERR` / `DATA` / `WINDOW_UPDATE` / `HALF_CLOSE` / `RST` / `PING`，每流独立接收窗口防慢消费者撑爆内存）；
   - **向后兼容**：旧版沙箱基础镜像不含 `--preview-socket` 时，Host Daemon 探测无反向通道，调用 `preview.open` 返回显式 typed error `preview-bridge-unsupported`（指引升级沙箱镜像），绝不影响现有出网与执行功能。
3. **关键安全硬线：防 `EgressGateway` 回环反弹攻击（`M5-I14`）**：
   - 容器内 `uds-bridge` 自身监听 `127.0.0.1:18080`（转发至容器外 `EgressGateway`，含 `/_llm/*`、`/_git/*`、`/_mcp/*` 凭据注入路由！）；
   - 因此容器侧与宿主机侧必须**双重强制阻断**以下目标：
     - 目标主机只允许字面量 `127.0.0.1`（禁止任意其他 IP/主机名，防止 DNS 或多网卡跳转）；
     - 端口仅允许合法非特权应用端口（默认 `1024..65535`，可按显式 `allow_privileged_ports` 放开 `80`/`443` 之外仍严禁特权系统端口）且**硬编码永久黑名单排除 `18080`**（以及环境变量中声明的 `uds-bridge` 监听端口）！
   - 对于 `kind = host` 裸机工作区，Host Daemon 直接拨号宿主机 `127.0.0.1:<port>`，同样硬编码排除 `EgressGateway` 回环端口（[loopback.go](../daemon/internal/egress/loopback.go)）、中央 `dsh` 同机监听端口（若同机部署）及已知敏感本地管理端口。

### 2.2 独立预览反向 WebSocket 通道（守住 `N2` 与 `I11` 零队头阻塞）

- **绝不复用 `/agent-studio/daemon-ws`**：控制面反向 WS（[rws/client.go](../daemon/internal/rws/client.go)）专用于 NDJSON RPC、文件数据面与 `AgentRun` 单调 `seq` 事件流；
- **按需建立专用 `/agent-studio/preview-ws`**：
  - 仅当某主机存在至少 1 条活跃 `PreviewSession` 时，中央通过控制面 `daemon_rpc: preview.channel_open` 通知该主机 Go Daemon 主动外连 `/agent-studio/preview-ws`（复用同一每主机持久化令牌哈希鉴权 + 穿透 NAT，无活跃预览 60s 后自动关闭回收）；
  - `/agent-studio/preview-ws` 承载二进制流多路复用帧，实施连接数上限（每会话最多 32 并发流）、每流读写窗口流控与单连接带宽公平调度；
  - 即使预览流打满大文件下载或大量 HMR WebSocket，`/agent-studio/daemon-ws` 仍走独立 TCP/TLS 连接，保证 `workspace-latency.mjs --check-round-trips` 与 `I11` 审批/事件回显**零时延退化**；
  - 仅 SSH 回退且未开启反向 WS 的主机，调用 `preview.open` 显式返回 `preview-requires-reverse-ws`（不在 SSH 控制管道上塞预览流量）。

---

## 3. 浏览器 Origin 与 Cookie 隔离模型（落实 D4）

严格遵守 [管理体验演进方案](14-management-ux-roadmap.md) D4 与第 4 节安全底线：**绝不将“同主域不同端口”视为等价隔离，绝不依赖 `<iframe sandbox>`**。系统显式提供两档隔离模式，并在面板清楚展示当前模式与能力差异：

### 3.1 Mode 5A（首选推荐）：独立注册域（不同 eTLD+1）

- **部署方式**：在控制面配置与中央 `dsh` 完全不同可注册域（eTLD+1）的泛域名（例如主站 `studio.example.com`，预览域 `*.preview-studio.example.net`，参照 `googleusercontent.com` 模式）。
- **每租约随机不可枚举子域**：每个 `PreviewSession` 分配 128-bit 加密随机 `lease_id`（URL 安全 Base32），访问地址为 `https://<lease_id>.preview-studio.example.net/`：
  - 不同预览租约之间相互跨 Origin 隔离，互不可读 `localStorage` / `IndexedDB` / Cookie；
  - 与中央 `dsh` 主站完全跨 Site（不同 eTLD+1），主站 Cookie（即便非 `HttpOnly`）完全不可见且彻底免疫 cookie tossing；
  - 支持完整现代 Web 开发能力（任意根路径 `/assets/...`、Vite/Webpack/Next.js HMR WebSocket、`localStorage`、客户端路由）。
- **一次性短时换票鉴权（零长效 Token 暴露 URL）**：
  1. Owner 在管理面板点击预览，经 `I5` 认证调用 `preview.open`，服务端签发有效期 `30s`、仅可使用一次的 `handoff_code`；
  2. 浏览器跳转 `https://<lease_id>.<preview_domain>/__agent-studio-preview/auth?code=<handoff_code>`；
  3. 预览代理校验 `handoff_code`（原子消费 + 校验 `lease_id` 匹配 + 校验主租约仍有效），下发限定到当前单一主机名的 `Set-Cookie: __Host-as_preview=<hmac_token>; HttpOnly; Secure; SameSite=Lax; Path=/`，随后 `302` 重定向到 `/`（从地址栏与 `Referer` 清除 `code`）；
  4. 后续请求中，代理**校验 `__Host-as_preview` 后在转发给沙箱前强制剥离 `__Host-as_preview` 与任何主站 `Authorization` 头**（仅保留沙箱应用自身业务头或显式透传开关），沙箱内代码永远拿不到预览鉴权凭证！

### 3.2 Mode 5B（零额外域名受限降级模式）：强制响应头沙箱（Opaque `null` Origin）

适用于本机 `127.0.0.1` 或未配置第二域名的单域部署。**不依赖 `<iframe sandbox>`**（新标签打开无法绕过），而是由预览代理在 HTTP 响应层硬性强制：

1. **强制覆盖响应安全头**（对每一条 2xx/3xx/4xx/5xx 响应无条件覆写，覆盖沙箱应用自身返回的任何 CSP）：
   - `Content-Security-Policy: sandbox allow-scripts allow-forms allow-downloads`（**严禁包含 `allow-same-origin`**！浏览器对顶层标签页也会分配不透明 `null` Origin，彻底断绝访问主站 Cookie、`localStorage` 或发同源认证请求）；
   - `Referrer-Policy: no-referrer`；
   - `X-Content-Type-Options: nosniff`；
   - `Cross-Origin-Resource-Policy: same-origin`。
2. **强制双向头清洗**：
   - 上行至沙箱前无条件剥离 `Cookie`、`Authorization`、`Proxy-Authorization`；
   - 下行至浏览器前无条件剥离所有 `Set-Cookie`（彻底杜绝 cookie tossing 污染主站）。
3. **能力边界透明提示**：因 `null` Origin 禁用 `localStorage` 与带凭据同源请求，面板内显式提示“当前为受限降级预览（Mode 5B），如需 HMR / Cookie / Storage 完整能力请配置独立预览域（Mode 5A）”。
4. **控制面全局 CSRF 防线加固**：同步确保 `/agent-studio-rpc/*` 与 `/agent-studio-events` 全量强制校验同源 `Origin` 与 `Sec-Fetch-Site`（与 M1 [owner-events.mjs](../packages/dsh-agent-studio/cli/owner-events.mjs) 保持一致）。

---

## 4. 运行时模型、生命周期与配额（`K2` / `K4` / `K11`）

### 4.1 非持久化运行时对象 `PreviewSession`

与 `EnvironmentChannel` 同类，**不落盘 SQLite**（中央重启后全部预览租约自然失效，符合最小攻击面原则）：

- 属性：`preview_id`（128-bit 不可预测 ID，immutable）、`principal_id`（immutable）、`environment_id`（immutable）、`host_id`、`target_port`（int `1024..65535`）、`mode`（`isolated_domain` | `csp_sandbox`）、`url`、`state`（`opening | active | closed`）、`active_streams`（int）、`expires_at`（timestamp）、`last_activity_at`（timestamp）、`error_code`?。

### 4.2 TTL、配额与 Fail-Closed 联动

- **TTL**：默认空闲过期 `30 min`，单租约硬上限 `4 h`（owner 可调用 `preview.extend` 在硬上限内续期）；
- **配额**：每环境最多 `3` 个活跃预览、每 owner 最多 `10` 个活跃预览、每预览最多 `32` 条并发流、单流空闲超时 `5 min`、HTTP 请求头上限 `32 KiB`；
- **Fail-Closed 瞬时吊销（`I3` / `I4`）**：
  - 任一 `EnvironmentChannel` 进入 `suspended`（换机 `host-identity-changed`、容器被删 `container-destroyed-externally`、通道断线 `channel-disconnected`）或 `removeEnvironment` 被调用时，立即销毁该环境关联的全部 `PreviewSession`、断开所有转发流并清除 `__Host-as_preview` 有效态；
  - 已关闭/过期预览返回 `410 Gone`，主机瞬断返回 `503 Service Unavailable`，绝不静默穿透或复用旧容器流。

### 4.3 控制面接口与 UI

- **`owner_rpc` 与 `studio_*` 总控工具**（总控工具仅允许在控制面会话调用，延续 `forbidden-in-workspace-session` 守卫）：
  - `preview.open({ workspace_id, port, ttl_minutes? })` / `studio_preview_open`
  - `preview.list({ workspace_id? })` / `studio_preview_list`
  - `preview.extend({ preview_id, ttl_minutes? })`
  - `preview.close({ preview_id })` / `studio_preview_close`
- **`owner_events`（M1 SSE）**：增量新增 `topic: 'preview'`（向后兼容 `schema_version: 1`），预览打开/到期/随环境吊销实时更新界面；
- **UI 集成**：在 [workspaces-tab.mjs](../packages/dsh-agent-studio/client/workspaces-tab.mjs) 已连接工作区行内增加“预览端口（Preview）”入口（填写端口、展示当前活跃预览列表、复制/打开预览链接、标注当前 Mode 5A / 5B 隔离级别、一键续期与关闭）。

---

## 5. 拟议 `kernel.yaml` 变更清单（留待独立内核 PR 由人审定）

> 本提案 PR **不修改** [kernel.yaml](../kernel.yaml)。以下列出 M5 实施前需单独提交人审的内核增量：

| 维度 | 拟议内核增量 |
| --- | --- |
| **K2 对象/值类型** | 新增运行时对象 `PreviewSession`（不持久化）、值类型 `PreviewIsolationMode`（`isolated_domain` / `csp_sandbox`）与状态机 `PreviewState`（`opening` / `active` / `closed`） |
| **K3 模块** | 扩展 `daemon`（每环境只读 `preview.sock` + PID 1 反向多路复用 + 专用 `/agent-studio/preview-ws`）与新增树枝模块 `preview`（`packages/dsh-agent-studio/preview/`，白名单依赖 `store, router, providers, daemon`；绝不重现旧 v0.4 `store↔preview` 循环依赖） |
| **K4 动作** | 新增 `openPreview`、`closePreview`；扩展 `suspendEnvironment` 与 `removeEnvironment` 立即吊销关联 `PreviewSession` |
| **K5 规则** | 新增 **`I14`**（每环境独立 `:ro` `preview.sock` 身份隔离 + 零容器凭据 + 硬阻断回环拨号 `18080`/网关端口 + Mode 5A 独立 eTLD+1 域与剥离主站 Cookie/Auth 或 Mode 5B 全响应 `CSP: sandbox` 无 `allow-same-origin` + 专用预览通道不阻塞 `N2`/`I11`） |
| **K8 失败语义** | 新增 **`F12`**（沙箱镜像不支持预览桥接 `preview-bridge-unsupported`、目标端口未监听 `preview-port-unreachable`、超出租约/流上限 `preview-quota-exceeded`、越界端口 `preview-port-forbidden`、环境挂起即吊销 `410/503`） |
| **K9 对外契约** | `daemon_rpc`（新增 `preview.channel_open`、`preview.status`）、新增独立 HTTP 契约 `preview_proxy`（`GET/WS /__agent-studio-preview/*` 与独立预览域代理）、`owner_rpc`（`preview.*`）、`owner_events`（`topic: 'preview'`）；**无需修改 `sqlite_schema`** |
| **K11 生命周期** | 仅内存租约（默认 30m 空闲 / 4h 上限），随 `suspendEnvironment` / `removeEnvironment` / 中央重启立即回收 |
| **K12 质量约束** | 扩展 `N2` 验收门槛：预览高负载并发下载 + WebSocket 流量下，`workspace-latency.mjs --check-round-trips` 与 `I11` 事件续播零退化 |
| **K13 验收例子** | 新增 **`E22`**（`--network none` 沙箱内服务经 per-env UDS + `/agent-studio/preview-ws` 正常预览；尝试预览 `127.0.0.1:18080` 被 `preview-port-forbidden` 拒绝；容器 A 无法劫持容器 B 预览流）与 **`E23`**（Mode 5A 校验剥离 `__Host-as_preview` 与主站 Cookie；Mode 5B 校验全响应强制 `CSP: sandbox` 不含 `allow-same-origin` 且剥离 `Set-Cookie`；环境挂起/删除后预览立返 `410`） |

---

## 6. 分阶段交付计划

| 阶段 | 交付内容 | 独立验收门槛 |
| --- | --- | --- |
| **M5.0（内核 PR）** | 人工审定并合入 `kernel.yaml` 与 `KERNEL.md`（无 SQLite 迁移） | `kernel_model.py validate` + `check_alignment.py` 全绿 |
| **M5.1（Go Daemon 双向隧道 + 沙箱镜像）** | Go 零依赖流多路复用协议、per-env `preview.sock:ro` 挂载、PID 1 `uds-bridge --preview-socket`（硬禁 `18080`）、专用 `/agent-studio/preview-ws` 客户端与 Docker 镜像更新 | Go `-race` 单元测试（含 `18080` 反弹拦截、跨容器挂载隔离、慢消费者背压、双架构 `linux/amd64` + `linux/arm64` 静态构建） |
| **M5.2（中央 Preview Proxy + Mode 5A/5B + UI）** | `packages/dsh-agent-studio/preview/`（租约管理、一次性 `handoff_code`、Mode 5A 独立域代理、Mode 5B 强制 CSP 沙箱代理、WebSocket 代理、Fail-Closed 吊销联动）、`preview.*` RPC + UI 入口 | Node 集成测试（Cookie/Auth 剥离、CSP 覆写、Set-Cookie 剥离、配额与 TTL、环境挂起秒级吊销）+ 预览满载压测下 `workspace-latency.mjs --check-round-trips` 零退化 |

---

## 7. 待拍板决策清单（M5-D1 – M5-D4）

以下 4 项均给出推荐默认值；评审确认后即按此起草 M5.0 内核 PR：

| 编号 | 决策主题 | 推荐方案 | 备选方案 |
| --- | --- | --- | --- |
| **M5-D1** | 容器→宿主机反向通道机制 | **每环境独立只读挂载 `preview.sock` + 容器 PID 1 `uds-bridge` 反向轻量帧多路复用（零令牌入容器、Go 零第三方依赖）** | 引入第三方 mux 依赖库或共享 `egress.sock` 加容器令牌（与 `I10` 冲突） |
| **M5-D2** | 无第二域名时的降级策略 | **提供显式标注的 Mode 5B（全响应强制 `CSP: sandbox allow-scripts allow-forms allow-downloads`，禁 `allow-same-origin`，双向剥离 Cookie/Auth/Set-Cookie）** | 未配置独立预览域时直接禁用预览功能 |
| **M5-D3** | 中央↔执行主机预览传输 | **按需拨号独立 `/agent-studio/preview-ws` 反向 WebSocket（彻底隔离控制面防 `N2`/`I11` 队头阻塞）** | 复用 `/agent-studio/daemon-ws` 并做应用层优先级队列（仍受单 TCP 队头阻塞影响） |
| **M5-D4** | 裸机工作区（`kind = host`）支持 | **同步支持（直拨主机 `127.0.0.1:<port>` 并硬编码排除网关/dsh 敏感回环端口）** | 首期仅支持 Docker 沙箱（`kind = sandbox`） |
