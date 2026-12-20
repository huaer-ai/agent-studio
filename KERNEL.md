# 系统地图：agent-studio

> **由 `kernel.yaml` 生成（内核元模型 v2 · 系统地图），不要手改。** 改地图就改 `kernel.yaml`，再运行 `python3 .kernel-map/bin/kernel_model.py render --write`。
> **中央 dsh 控制面经静态 Go Host Daemon 与容器外 Egress Gateway 统一驾驭多台 Linux 执行主机及其 --network none Docker 沙箱，支持单会话多后端直驱、总控并行调度、PR/CI 自动反应、零打洞端口预览、Autopilot/:ro Verifier 与移动端随身审批。**
> **刻意不做：** 不在每台执行主机部署完整 dsh 再聚合；不 fork 或魔改 dsh 核心源码（全插件化可随上游升级）；不在沙箱容器内塞 sshd，也不要求执行主机安装 Node/Python（统一零依赖静态 Go Host Daemon）；不把上游代理账密、分流规则或模型/Git/远程 MCP 真密文放进沙箱容器，禁止绕过外置网关直连外网或未放行私网；不做本地镜像同步式远程开发、code-server 或逐环境 IDE；不做 ProfileVersion 多版本表、多租户或静默跨主机迁移；不重造独立 iOS/Android 原生 App（移动端审批统一以认证 WebPush PWA 与受控 IM 卡片实现）
> **怎么读：** 先读这一页，再读你要改的那个系统目录里的 KERNEL.md；系统之间只经下面的契约来往，不直接引用对方的代码（exports 除外）。

## 1. 系统

| 系统 | 管什么 | 目录 | 负责 | exports | 元素 | 错误 | 缺口 | 提示 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `daemon` | 执行端零依赖静态 Go Host Daemon（linux/amd64 & linux/arm64）、容器外 Egress Gateway、--network none Docker 沙箱、机械 :ro Verifier 挂载与反向 preview.sock 隧道 | `daemon/` | runtime | `daemon/proto/` | 40 | 0 | 0 | 2 |
| `control_plane` | 中央 dsh 控制面插件核心（SQLite 持久化内核、透明路由器、单版本 Profile 与 5 后端投影、主机/沙箱生命周期、工作区文件与 Git 数据面、桌面面板与 CLI/MCP 入口） | `packages/dsh-agent-studio/` | owner | `packages/dsh-agent-studio/ext-sdk.mjs`、`packages/dsh-agent-studio/ext-test-sdk.mjs` | 80 | 0 | 0 | 7 |
| `extensions` | Phase B/C 自动化与交付扩展包（M4 PR/CI 自动反应、M5 零打洞端口预览代理、M6 Autopilot 与只读 Verifier 编排、M7 纯 Node WebPush PWA 与 IM 交互审批） | `packages/agent-studio-extensions/` | owner | `packages/agent-studio-extensions/schema.mjs`、`packages/agent-studio-extensions/index.mjs` | 74 | 0 | 0 | 13 |

## 2. 系统之间

实线：同步调用（调用方 → 提供方，标契约）；虚线：事件（发出方 → 订阅方）。

```mermaid
flowchart LR
  n0["daemon"]
  n1["control_plane"]
  n2["extensions"]
  n1 -->|"daemon_rpc"| n0
  n1 -->|"extensions_api"| n2
  n2 -->|"daemon_rpc"| n0
  n2 -->|"preview_ws"| n0
  n1 -.->|"lifecycle_events"| n2
```

## 3. 跨系统的契约

| 提供方 | 契约 | 形式 | 兼容 | 使用方 |
| --- | --- | --- | --- | --- |
| `daemon` | `daemon_rpc` | rpc | versioned | control_plane（调用）、extensions（调用） |
| `extensions` | `extensions_api` | lib | additive | control_plane（调用） |
| `daemon` | `preview_ws` | rpc | additive | extensions（调用） |
| `control_plane` | `lifecycle_events` | event | additive | extensions（订阅） |

## 4. 地图的发现

_（无）_

## 5. 决定

### 待决问题

_（无）_

### 已做的决定

| 编号 | 问题 | 选择 | 理由 | 影响 | 日期 |
| --- | --- | --- | --- | --- | --- |
| Q1 | 强隔离沙箱的网络与出网凭据边界？ | B：--network none + 容器外 Egress Gateway UDS + 零密钥入容器 | 物理阻断绕过分流代理与容器内偷读真密钥 | — | — |
| Q2 | 环境移除后重启中央控制面如何处理旧会话？ | B：持久化移除墓碑跨重启 fail-closed | 防止重启后旧会话误回退到中央空锚点 | — | — |
| Q3 | 启动时发现外部删容器或孤儿容器如何处理？ | B：按 owner/environment/generation 标签启动对账补偿 | 保证宿主事实与控制面状态严格一致 | — | — |
| Q4 | 文件写冲突语义如何选择？ | B：交互编辑强 CAS、批量上传显式原子覆写 | 防止编辑器静默覆盖同时兼顾批量上传体验 | — | — |
| Q5 | 历史 v0.4 数据表如何处理？ | C：向前迁移并解耦旧 v0.4 表 | 避免旧架构死代码拖累核心不变量 | — | — |
| Q9 | Profile 是否保留多版本历史与回滚表？ | A：单版本 Profile 直接更新同步 | 消除过度设计并保持改档案即刻同步重连生效 | — | — |
| Q11 | 多架构沙箱镜像与 Go Host Daemon 的分发范围？ | B：同时支持 linux/amd64 与 linux/arm64 静态产物 | 兼容异构 Linux x86 与 ARM64 执行主机池 | — | — |
| Q12 | 执行主机接入的主传输方式？ | B：反向 WebSocket 外连为主（零 SSH/零 Node）+ OpenSSH 可选回退 | 穿透 NAT/防火墙并做到一行 curl\|bash 零依赖纳管 | — | — |

## 6. 变更记录

| 日期 | 改了什么 | 为什么 | 受影响 |
| --- | --- | --- | --- |
| 2026-12-04 | 确立中央 dsh 控制面 + 静态 Go Host Daemon + 外置 Egress Gateway 架构并锁定 Q1–Q12 | 实现零密钥入容器、零魔改 dsh 核心与跨主机透明路由 | daemon, control_plane |
| 2026-12-19 | 完成 Phase A（M1–M3）、Phase B（M4 PR 反应 / M5 零打洞预览 / M6 Autopilot 与 :ro Verifier）与 Phase C（M7 移动端审批 PWA/IM），Schema 演进至 v18 | 补齐多机多沙箱并行编排、自动化与离桌随身审批闭环 | daemon, control_plane, extensions |
| 2026-12-19 | 将单文件 182 元素 / 107 KB 内核拆分为顶层系统地图 + daemon / control_plane / extensions 三子系统内核，清零 C18/C29 告警并保持单 SQLite 事务一致性 | 消除 AGENTS.md 24 KB 截断并确保每个子系统内核独立可读、跨系统仅经显式 exports 与契约协作 | daemon, control_plane, extensions |
| 2026-12-20 | v0.7 扩展 M8 声明式 ACP/CLI Harness 协议与 D6-B 持久化 Run 日志（SQLite Schema 19 run_history/run_events）及 M7.2 双向 IM 轻指令 | 零改代码纳管 Grok Build/Muse/Cursor CLI/Kimi/Pi、跨重启保留父子 Run 树与历史回放，并补齐移动端 IM 轻调度闭环 | daemon, control_plane, extensions |
