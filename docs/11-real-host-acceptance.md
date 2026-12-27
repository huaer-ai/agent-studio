# 真机验收清单

版本：v0.5；日期：2026-11-29。本文是在**真实主机、真实模型、真实手机**上验证的做法，对应[执行计划](08-execution-plan.md)的 V-108 和[交付与验收](05-delivery-and-acceptance.md)里“对应场景在真实环境跑通”这条门槛。到目前为止的全部验证都在 CI 里用“同一台机器上的 OpenSSH 夹具”做的，本文补的是它回答不了的问题：真实网络上的时延、真实 CLI 认哪些环境变量、真实模型与审批流程、手机。

分两部分：**第一部分是一条命令**，自动跑完能自动化的；**第二部分是手工步骤**，需要你的模型端点和设备。

## 1. 一条命令

### 前提

中央机器（跑 dsh 的那台）：Node 24、本仓库、已运行过 `scripts/ci/setup-deps.sh`（装好固定版本的 dsh SDK 与 SSH 包）。

被测主机：

- 中央机器上有一个 SSH 别名能用**密钥免密**登录它，且主机密钥已经在 `known_hosts` 里（先手工 `ssh <别名>` 一次并接受；dsh 与本检查都不会自动接受未知主机密钥）；
- Node 22 以上（不在 `PATH` 上就用 `--node` 指定绝对路径）、`tar`、`sha256sum`；建议有 `rg` 与 `git`（没有也能跑，对应项会报失败并说明）。

### 运行

```bash
node scripts/real-host-check.mjs --alias <你的SSH别名>
```

可选参数：`--node 主机上node的绝对路径`、`--install-root 主机上放helper的目录`、`--base-dir 主机上放临时目录的绝对路径`（默认 `$HOME`）、`--iterations 次数`（默认 10，3 到 100）、`--json 报告文件`（默认 `real-host-report.json`）、`--keep`（不清理）。

### 它在主机上做什么、留下什么

- 用 ssh 做一次探测，并建**一个**临时目录 `.agent-studio-check-<12位十六进制>`，里面是两个探针脚本（打印自己的环境，代替 `claude` 与 `codex`）和一个工作目录。
- 在中央机器上起一个**自己的、私有的 dsh**（状态在临时目录，不碰你真实的 dsh），在里面注册这台主机。注册和任何主机注册一样，会把校验过的 helper 上传到 `--install-root`。
- **不会运行真实的 `claude` 或 `codex`**，也不会碰临时目录和 helper 目录之外的文件。
- 结束时删除临时目录、工作区、主机记录、档案和检查用的凭据（`--keep` 除外）。helper 留在原处（真实使用本来就需要它）。Ctrl-C 也会走清理。

### 检查与度量

| 项 | 内容 |
|---|---|
| 连通 | ssh 免密、Node 版本、`tar`/`sha256sum`/`rg`/`git`；用一条已建立连接上的命令估出一次往返约多少毫秒 |
| 注册与连接 | helper 上传校验、工作区连接 |
| 文件 | 4MiB 上传下载逐字节一致与吞吐；已存在文件不被默认覆盖；路径越界被拒 |
| Git | 初始化、暂存、提交、日志、状态 |
| 档案 | 档案里的变量与凭据只进到后端 CLI 进程，不进普通进程，中央环境变量不到主机；缺凭据时后端不启动 |
| 重连 | 重连后仍是同一台机器（身份摘要不变） |
| 时延（p50/p95，换算成往返次数，对照[预算](09-workspace-data-plane.md)第 2 节） | 列目录、读小文件、搜索、保存新文件、启动进程、Git 状态、上传与下载 1KiB |

### 怎么读报告

屏幕上打印一份，并写进 JSON。报告里**没有别名、主机名、用户名、路径**，只有平台、版本、时延和通过与否。你仍应在贴出之前自己看一遍。

- “≈N rt”是 p50 除以估出的一次往返：它告诉你一个操作大约是几次往返，和[基准](09-workspace-data-plane.md)里的数字直接可比（列目录与读小文件约 1、搜索约 1、启动进程约 6、Git 状态约 18）。**往返很小的网络（局域网）上这个换算不准**，因为本地进程开销占主导，请看绝对毫秒。
- “budget … OK/OVER”是列目录、读文件、保存、搜索的 p95 与预算（往返加固定开销）比较。`OVER` 要结合往返估计看：往返不到十毫秒时，固定开销里的噪声会让它偶尔超。
- 退出码 0 全部通过，1 有失败项（屏幕与报告里列出），2 用法不对，3 主机连不上或不满足前提。

### 预期的失败与处理

| 现象 | 原因与处理 |
|---|---|
| `Host key verification failed` | 主机密钥不在 `known_hosts`：手工 `ssh <别名>` 一次并接受 |
| `Permission denied` | 别名不是密钥免密登录 |
| 没有 Node 22 | 装 Node 22+，或用 `--node` 指向已有的 |
| helper 上传失败 | 缺 `tar` 或 `sha256sum`，或 `--install-root` 不可写 |
| 搜索不可用 | 主机没有 `rg` |
| 档案那一项失败 | 请把完整输出贴回来，这是最需要看的一项 |

## 2. 手工步骤（需要你的模型端点与设备）

下面每一步写了“预期”和“要记录什么”。**凭据不要贴到对话里**：令牌用 `agent-studio credential set <引用>` 从标准输入写入，或在面板里的密码框输入，本包任何地方都不会再把它显示出来。

### 2.1 一次真实的 Claude Code 会话（SC-02、SC-04、SC-06）

1. 在你真正使用的 dsh 里加载 Agent Studio，在面板里注册这台主机（真实的 `claude` 已装且已登录；不要固定路径，让它自己找）。
2. 把主机上一个真实的项目目录打开为工作区，在其中新建会话，选 Claude Code，下一个小任务。
3. 预期：会话在项目目录里运行；审批、追问、中断都能用；文件树与 Diff 随 Agent 的改动更新。
4. 记录：是否成功；失败时的错误文本；审批与追问各是否出现并可操作；文件树更新的延迟感觉。

### 2.2 用档案由中央下发端点与令牌（SC-05、SC-13）

1. 写一个档案：在 **Docker `--network none` 沙箱**中必须通过 `model_config` + 外置 Egress Gateway 注入凭据（`I10` 禁止把 `backends.<name>.credentials` 注入沙箱容器；仅裸机普通工作区可用 `backends.<name>.credentials`）：
   ```json
   {"model_config":{"providers":{"anthropic":{"api":"anthropic-messages","baseURL":"https://api.anthropic.com","apiKeyRef":"AGENT_STUDIO_CLAUDE_TOKEN","models":["claude-sonnet-4-6"]}},
                    "backend_bindings":{"claude-code":{"provider":"anthropic","model":"claude-sonnet-4-6"}}},
    "egress_rules":[{"match":"api.anthropic.com","action":"llm_gateway"},{"match":"*","action":"deny"}]}
   ```
   ```bash
   agent-studio --state <状态目录> profile apply team --file profile.json
   agent-studio --state <状态目录> credential set AGENT_STUDIO_CLAUDE_TOKEN   # 值从标准输入或提示输入
   agent-studio --state <状态目录> host profile <主机ID> <档案ID>
   ```
2. 开一个 Claude Code 会话。
3. 预期：CLI 经外置 Egress Gateway 访问你的端点与模型，容器内 `env` 绝不出现真实令牌。
4. **记录**：真实 Claude Code / Codex 在外置代理与流式输出下是否稳定；若是裸机测试，核对 `/proc/<pid>/environ` 不含中央宿主无关环境变量。

### 2.3 断线与重连（SC-09、SC-15）

1. 会话和文件树都在用的时候，断开中央到主机的网络，或在中央杀掉该主机的 ssh 主连接进程。
2. 预期：工作区在面板里变成“已挂起”并说明原因；该工作区里的会话**直接失败，不会落到中央机器上的任何目录**；网络恢复后自动重连（或点“重新连接”），文件树恢复。
3. 记录：挂起到恢复用了多久；中途有没有任何一次操作作用到了错误的机器上（有则是严重缺陷）。
4. 注意：Go Host Daemon 守护进程模式下，运行中的 `AgentRun` 会在中央断线期间继续保活，网络恢复后按 `last_seq` 续播输出与待审批事件；仅纯 SSH 回退终端在断线时会断开。

### 2.4 手感（SC-07）

在真实往返时延下，展开目录、打开文件、搜索、Git 面板、上传下载，各自觉得慢不慢。把一次往返估计和第 1 部分的毫秒数一起记下来。

### 2.5 手机与随身审批（SC-08 · M7）

1. 在中央机前配置 HTTPS 反向代理（或 Tailscale Serve），在手机浏览器登录 dsh 后访问 `https://<你的中央域名>/agent-studio-mobile/`（iOS 先「添加到主屏幕」），点击 **Enable Push** 注册纯 Node WebPush。
2. 在桌面「通知 / 审批」Tab 另可配置一条 IM 通道（飞书 / Slack / Telegram / 钉钉），触发一次普通命令审批与一次高危命令（如 `sudo` / `rm -rf`）审批。
3. 预期：锁屏推送仅含最小元数据（无明文命令/密文）；手机 PWA 在 `390×844` 窄屏可查看全文并一键 Allow/Deny；Mode 7B IM 卡片高危命令自动隐藏 Allow 按钮并回跳 PWA，重复点击同一按钮返回 `410` 防重放。
4. 记录：iOS/Android WebPush 到达延迟、IM 回调验签与白名单是否正常、PWA 审阅体验。

### 2.6 v0.6 扩展链路（M4–M6 实战核对）

1. **零 SSH 反向 WS 接入**：在无 Node.js / 无 SSH 入站的 Linux 执行机（优先同时测 `amd64` 与 `arm64`）粘贴一键 Bash 接入命令，验证主机在线、断网 fail-closed 与网络恢复自动重连。
2. **Docker `--network none` 沙箱 + 外置 Egress Gateway**：在执行机构建 `agent-studio-sandbox:local`，开一个沙箱工作区；在容器内确认 `env` 无真实 API Key、直连未放行域名被拒绝，同时 5 后端经外置网关调用真实模型成功。
3. **M4 PR 自动反应**：对一个真实测试仓库的 Worktree 绑定 GitHub / 自建 GitLab PR，故意推一个测试失败提交，核对自动修复在累计预算内执行、受保护路径不会自动推送、永不自动合并。
4. **M5 零打洞端口预览**：在沙箱内起一个本地 dev server（如 `3000`），通过 `preview open` 预览页面，同时确认尝试预览 `18080` 被立即拒绝、挂起工作区后预览立即返回 `410`。
5. **M6 Autopilot + `:ro` Verifier**：用 `coder_verifier` 模板或独立 `agent-studio verifier run` 触发一次审查，核对 Verifier 容器挂载为只读（容器内尝试写 `/workspace` 报 `Read-only file system`），结束后临时容器自动清理。

## 3. 贴回来什么

1. 第 1 部分的整段输出（或 `real-host-report.json` 的内容）。
2. 第 2 部分每一步的结果，用一两句话：成功、失败（附错误文本）、或没做。
3. 主机的大致情况：地区或往返、是否跨公网、Linux 发行版。**不要**贴别名、主机名、密钥、令牌、项目内容。

## 4. 这些数据会决定什么

- **Git 要不要放进常驻进程**：现在每条 Git 命令是一次官方的进程启动（约 6 次往返），Git 状态读一次是三个进程，约 18 次往返。判断办法：如果真实往返下面板的 Git 状态 p50 超过 1 秒，就把结构化 Git 放进常驻进程（降到约 1 次往返，代价是主机上多一个会执行 `git` 的新权限面，需要单独的安全设计）；不超过就保持现状。
- **档案里写哪些变量**：2.2 的记录决定档案的字段是否要按 CLI 做“模型端点”抽象。
- **断线续接值不值得做**：2.3 的记录决定要不要投入 V-107（依赖官方 helper 的改动，风险高）。

## 5. 这套检查证明不了什么

- 它用的探针脚本代替真实的 `claude` 与 `codex`，所以验证的是“环境进到了 CLI 进程”，不是“CLI 用了它”。
- 它在一台主机上跑一次：没有多主机、没有长时间运行、没有并发会话。
- 它不测手机、通知和入口认证。
- 它不是安全测试：对抗性的检查（不受信任的仓库、被说服的 Agent）在 CI 里，见[设计评审记录](07-design-review.md)的“安全复查”。
