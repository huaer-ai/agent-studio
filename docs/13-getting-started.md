# 首次使用：从安装到第一个主机会话

**中央机**运行 dsh Web 和 Agent Studio，保存会话、凭据和主机登记。**执行主机**存放项目、运行命令，只需接入 Go 守护进程。可以先用同一台 Linux 机器试用；跨机时，浏览器能打开页面不代表执行主机也能连回中央机。

## 1. 只在中央机安装

用自己的普通账号，不要用 `sudo`。准备 Bash、Git、Node.js `^24.22.3 || >=26.13.1`（含 npm、`node:sqlite`；建议使用最新的 24.x，25.x 不适用）、Go 1.24+、GNU Make 和 `sha256sum`，并确保能访问 npm 仓库。若原生 npm 包需要本地编译，还需 Python 3、C/C++ 编译工具。先在终端确认 `node --version`、`npm --version`、`go version` 和 `make --version` 可用。

```bash
git clone https://github.com/huaer-ai/agent-studio.git
cd agent-studio
bash scripts/quickstart.sh
```

若仅安装不立即启动，可运行 `bash scripts/quickstart.sh --install-only`（等价于 `bash scripts/deploy/install-and-test.sh --install-only`）。已有专用源码目录就从仓库根目录执行最后一行。安装会编译两种 Linux 架构的守护进程供下载，按[仓库锁文件](../scripts/ci/deps.lock.json)安装依赖，生成一个带 Studio 插件的 dsh Web Profile 和一个 CLI 链接。`--skip-ci` 不是只安装；`--remote` 用于在另一台测试机部署并验收，不是接入执行主机。

- 保留这个仓库及其 `.deps/` 和 `daemon/dist/`；不要与别的版本共用依赖目录，也不要把安装目录移走。使用默认安装时不要设置 `AGENT_STUDIO_SDK`。若显式指定，必须是与本次锁文件同版、带独立依赖树的 SDK 包目录。
- 默认 Web Profile 是 `~/.dsh/profiles/agent-studio/`。已有自管同名 Profile 时，另选名称，如 `DSH_PROFILE_NAME=studio-lab bash scripts/deploy/install-and-test.sh --install-only`。使用自定义 `DSH_HOME` 时请给绝对路径。以上情形都要用安装输出的实际命令，不要照抄下面的默认路径。
- 无桌面 Linux 第一次打开时，若提示“无法创建默认工作区”，这是 dsh 的**中央机本地目录**提示，不代表主机接入失败。可在页面手动选目录；需要首次启动自动创建本地工作区时，可在安装命令前显式设置 `AGENT_STUDIO_DOCUMENTS_DIR="$HOME/Documents"`（绝对路径）。不要把这里设为执行主机上的项目路径。
- 重装会替换安装器管理的插件副本和 Profile 配置。升级前先停服务并[备份](12-upgrade-and-rollback.md)。各 Profile 默认共用同一用户的 `~/.agent-studio/state`，不要同时启动多个实例读写它。

## 2. 启动并打开面板

安装成功后，在中央机复制执行输出的 **Launch command**。默认安装在仓库根目录可用：

```bash
DSH_HOME="$HOME/.dsh" node "$PWD/.deps/lib/node_modules/@deepseek-ai/dsh/lib/bin.js" --profile agent-studio --host 127.0.0.1 --port 3081 --no-open
```

这里直接调用刚安装的 SDK，**不要换成 PATH 上的全局 `dsh`**。`--no-open` 表示不自动打开浏览器。保持终端运行；端口已占用可换空闲端口，并同步修改下文中的转发端口和接入地址。停止按 `Ctrl+C`，下次重复启动命令即可，不必重装。

- 生产常驻与反向代理模板见 [agent-studio-central.service](ops/agent-studio-central.service) 与 [nginx-agent-studio.conf](ops/nginx-agent-studio.conf)；中央服务内置免认证存活/就绪探针 `GET /healthz` 与 `GET /readyz`。
- 需要查看详细内部错误栈但不开放测试诊断 RPC 时，可单独设置 `AGENT_STUDIO_VERBOSE_ERRORS=1`（`AGENT_STUDIO_DIAG_RPC=1` 仅用于测试环境）。

**怎么看实际版本？** [首次欢迎弹窗可能仍写着 0.2](https://github.com/huaer-ai/agent-studio/issues/133)，不代表升级失败。阅读并确认后，打开左下角 **账号菜单 → 设置 → 通用设置**，在底部查看「当前版本」。本版 Web 页面应显示 `0.4.0-rc.1`。

要核对中央机的启动入口，在仓库根目录另开终端运行 `node "$PWD/.deps/lib/node_modules/@deepseek-ai/dsh/lib/bin.js" --version`。自定义 SDK 时用 Launch command 中的同一个入口。若网页与命令行版本不同，先确认连接的是刚启动的服务，再重新加载页面。

1. 在中央机浏览器打开启动终端给出的**完整登录链接**，不要只输入裸地址。找不到链接时，可由同一账号在本机私下查看 `~/.agent-studio/state/login.url`。它相当于所有者凭据，勿贴到聊天、工单或日志里。
2. 如果浏览器在另一台电脑，而中央机仅监听回环地址，可在浏览器所在电脑建立 SSH 隧道（替换账号和主机，保持隧道运行），再在本机浏览器打开同一条回环登录链接：

   ```bash
   ssh -N -L 127.0.0.1:3081:127.0.0.1:3081 user@central.example.com
   ```

3. 点 dsh 侧栏的 **Agent Studio 控制台图标**，可进入「工作台 / 收件箱 / 任务 / 助手 / 基础设施（工作区·主机·档案·网关）」视图。初次没有主机是正常的。若 dsh 提示选择本地目录，那是中央机上的本地工作区，不是要接入的远端项目。

## 3. 接入第一台执行主机

目标为 Linux x86_64 或 ARM64，需要 Bash、`curl`、`sha256sum`、`awk` 等常规命令和可写的用户主目录。接入本身不要求目标机装 dsh、Node.js、Go、Docker 或开放 SSH 入站。只授予守护进程所需权限；它能以运行账号身份访问项目并执行操作。

先确定表单中「执行主机可访问的中央 dsh 地址」。这里填**协议、主机和可选端口**，不要填登录链接、令牌或子路径：

| 场景 | 监听与填写方式 |
| --- | --- |
| 同机试用 | 保留默认监听，填 `http://127.0.0.1:3081`。跨机时这个地址指向执行主机自己；浏览器的 SSH 隧道也不会替执行主机转发。 |
| 跨机，推荐 HTTPS | 中央机可继续只监听回环地址。让同机 HTTPS 反向代理把 `/agent-studio/` 下的下载和注册请求转发到 `http://127.0.0.1:3081`，保留路径、查询参数和认证头；为 `/agent-studio/daemon-ws` 支持 WebSocket Upgrade 和长连接。填实际可达且证书受信的地址，如 `https://studio.example.com`。浏览器仍可经隧道管理，无需公开整个控制台。 |
| 仅可信、受限私网 | 如确实接受明文传输风险，将启动命令的 `--host 127.0.0.1` 换成中央机的具体私网地址，限制入站来源，填 `http://<中央机私网地址>:3081`，在面板显式勾选允许明文 HTTP。HTTP/WS 可能暴露令牌、下发的凭据和操作内容，不要在公网这样做。 |

不要在代理日志记录带令牌的查询串（模板 [nginx-agent-studio.conf](ops/nginx-agent-studio.conf) 已定义 `agent_studio_no_query` 日志格式，仅记录 `$request_method $uri $server_protocol` 而不记录 `$request`/`$args`）。只在信任中央机和下载来源时运行生成的命令。

1. 点 **主机 → 注册主机 → 一键 Bash 命令接入**。名称用未占用的小写短名，如 `lab`；SSH 别名可留空，档案先选「（无）」。确认上面的地址，点「生成接入命令」。
2. 将完整命令复制到**执行主机**，用能访问项目的普通账号运行。命令包含一次性令牌，默认 10 分钟有效；过期、已用或地址填错时重新生成，不要转发给别人。
3. 目标机下载并校验守护进程，注册后主动连回中央机。回到面板刷新，确认 `lab` **就绪且在线**。不要只凭本地脚本跑完判断成功。若提示 `nohup` 或用户服务未启用 linger，注销或重启后可能需要恢复服务。

## 4. 打开目录和会话

在「工作区」点「打开目录」，选择 `lab`。第一次可以打开已有的普通项目目录：用「浏览」选择，或填**执行主机上的绝对路径**（如 `/srv/app`，不是中央机路径或 `~/app`），核对工作区名如 `app`，点「打开」。普通主机目录**不隔离**，请勿选择不信任的项目；需要容器隔离时，先在执行主机准备可用的 Docker 引擎和[沙箱镜像](10-sandbox-design.md)。

等工作区已连接，点「打开会话」，也可从侧栏该工作区创建新会话。在会话终端运行 `pwd` 核对目标目录。普通主机目录应显示项目路径，Docker 沙箱应显示 `/workspace`。若工作区断线，先检查主机在线状态再重连；不会改在中央机执行。

- 让原生助手在子目录运行测试时，可指定这条命令的 `workdir`（如 `src`）。下一条命令仍从会话目录开始；收到 `working-directory-outside-workspace` 时，请改用当前项目内的路径。
- 侧栏打开 Markdown 文件后默认是预览，切到「编辑 / Edit」标签再保存。若提示文件已被别人改动，先保留草稿并核对磁盘上的新内容，不要直接覆盖。

### 可选：为外部后端配置模型

只用原生 dsh 可跳过 Studio 档案，模型账号仍按 dsh 自身要求配置。要使用 Claude Code、Codex、Agy 或 OpenCode，请确保相应 CLI 在执行环境可用，然后：

1. 「档案 → 新建档案」，为要用的后端配置兼容协议、模型和绑定，替换模板中的 `models.example.com` 和示例模型 ID。档案只写 `AGENT_STUDIO_*` 凭据引用，不写密钥值。
2. 保存后，在档案的「凭据」里设置对应的值；回「主机」给 `lab` 绑定该档案。这里的**环境档案**与安装时的 **dsh Web Profile** 不是同一件事。
3. 确认同步成功，再在会话选择后端和模型。模型列表为空时先检查绑定、后端协议和模型目录，启动提示缺少凭据时检查引用是否已设置。

## 5. 在中央机用 CLI 检查

保持 Web 进程运行，用同一账号另开一个 Bash 终端，执行安装输出的两行 `export`。默认是：

```bash
export PATH="$HOME/.dsh/profiles/agent-studio/bin:$PATH"
export AGENT_STUDIO_ROOT="$HOME/.agent-studio/state"
command -v agent-studio
agent-studio status
agent-studio host list
agent-studio workspace list
```

`command -v` 应指向上面的 Profile；主机和工作区列表应与界面一致。安装器不修改 shell 配置。想在新终端继续使用，可自行把两行 `export` 加到 Bash 的 `~/.bashrc` 或 Zsh 的 `~/.zshrc`，重开终端。无需改 PATH 也能运行：

```bash
"$HOME/.dsh/profiles/agent-studio/bin/agent-studio" --state "$HOME/.agent-studio/state" status
```

`--state` 优先于 `AGENT_STUDIO_ROOT`，指的是 **Studio 状态目录**，不是 dsh 的主目录或远端项目。`agent-studio --help` 可离线查看命令。

| 现象 | 先检查 |
| --- | --- |
| 找不到命令、看不到「主机」图标 | 核对安装输出中的 PATH、`DSH_HOME`、Profile 名和启动入口。不要启动另一份全局 dsh。 |
| `no-root`、`not-running` 或登录失败 | 确认是同一账号、同一状态目录，启动终端未退出。等待写入 `ready.json`，再运行 `status`；不要分享 `login.url`。 |
| 注册后离线 | 从执行主机检查中央地址、证书和 WebSocket 代理。用户服务可看 `journalctl --user -u agent-studio-daemon.service`；`nohup` 模式看 `~/.agent-studio/daemon-state/daemon.log`。 |
| `daemon-binary-missing` 或 SDK 版本不符 | 检查安装目录是否被移动、`.deps/` 是否来自别的版本。停止服务，备份后在专用源码目录重装，使用新输出的启动命令。 |

## 6. 进阶实战配置（Phase B/C：M4–M7）

基础主机与会话跑通后，可按需启用 M4–M7 自动化与随身审批能力（桌面面板与 CLI 均支持）：

### M4 · PR / CI 自动反应（GitHub & 自建 GitLab）
1. 在「档案 → 凭据」配置 GitHub PAT 或 GitLab Token 引用（仅写 `AGENT_STUDIO_*` 引用键，密钥留在宿主机外置 Egress Gateway，绝不进容器）。
2. 在「工作区」为目标 Worktree 绑定 PR/MR（或用 CLI `agent-studio pr bind --workspace <工作区 ID> --provider github --repo owner/repo --pr 42`）。
3. 系统按 ETag 轮询 CI 与评审评论，对外部不可信日志做防注入清洗与密文擦除，受保护路径（如 `.github/workflows/`、`kernel.yaml`）禁止自动推送，跨 `head_sha` 累计预算耗尽自动挂起待人工，**永不自动合并 PR**。

### M5 · 零打洞沙箱端口预览
- **Mode 5B（开箱即用，无需泛域名）**：执行机无需 `docker -p`，在工作区卡片或 CLI 执行 `agent-studio preview open --workspace <工作区 ID> --port 3000`，中央代理经 `/agent-studio/preview-ws` 与沙箱专属只读 `preview.sock` 转发，并强制不透明 CSP 沙箱、剥离 Cookie/Authorization。
- **Mode 5A（独立泛域名，可选）**：在 HTTPS 反代将 `*.preview.example.com` 指向中央 dsh，并在启动环境变量设置 `AGENT_STUDIO_PREVIEW_DOMAIN=preview.example.com`；访问时以 30 秒一次性 `handoff_code` 换取隔离 Cookie，环境挂起或移除瞬间返回 `410`；端口 `18080` 全链路硬禁。

### M6 · Autopilot 与只读 Verifier
1. 准备沙箱镜像（二选一）：
   - **零编译拉取官方预构建多架构镜像（推荐，支持 `linux/amd64` + `linux/arm64`）**：在「工作区 → 打开目录 → Docker 强隔离沙箱」点「探测主机本地镜像」后直接一键拉取，或在执行机执行：
     `docker pull ghcr.io/huaer-ai/agent-studio-sandbox:all-in-one-v0.8.0`（含 Node 22 + `claude` / `codex` / `opencode`）或 `docker pull ghcr.io/huaer-ai/agent-studio-sandbox:v0.8.0`（仅基础版）。
   - **本地自建镜像**：基础镜像 `bash daemon/sandbox/build-multiarch.sh`；或一键构建含 `claude` / `codex` / `opencode` / `agy` 全家桶镜像：`bash daemon/sandbox/build-all-in-one.sh --bundle-host-clis agent-studio-sandbox:all-in-one` 或 `--npm <image:tag> --load|--push`。
2. 在桌面面板切到 **「Autopilot」** 标签（或用 `agent-studio autopilot create`）：支持 `>=5 分钟` Cron 定时或验签 Webhook（GitHub / GitLab / Generic HMAC-SHA256，HTTPS 反代转发 `/agent-studio/webhooks/` 到中央机），`approval_on_timeout` 仅允许 `deny` 或 `interrupt`（禁止 `auto_allow`）。
3. 选择 `coder_verifier` 模板或独立运行 `agent-studio verifier run` 时，Go Host Daemon 以 Linux VFS `:ro` 物理只读挂载源工作区，Verifer 无法篡改代码，运行结束自动销毁临时容器。

### M7 · 移动端随身指挥台（原生 Android 瘦客户端 + WebPush PWA & IM 卡片）
1. **纯原生 Android 瘦客户端（按 Q22 引入，零本地引擎、零上游密文落盘）**：在桌面端「档案 → 移动端配对二维码」生成离线扫码深链（支持多通道地址，HTTPS 主通道默认不含明文 HTTP 备选），用 Android 端扫码即可接入；支持常驻前台 SSE 通知栏幂等审批与生物识别门禁、Diff Hunk 审阅、PR/CI、多模型竞速 + `:ro` 只读校验、全双工 WebSocket PTY 终端与自托管签名校验 APK 更新（`/agent-studio/android.apk`）。
2. **认证 Mobile PWA（免安装浏览器备选）**：在 HTTPS 反代下用手机浏览器打开 `https://<你的中央域名>/agent-studio-mobile/`（先完成 dsh 登录），点击 **Enable Push** 即可注册纯 Node RFC 8291/8292 WebPush；iOS 需先「添加到主屏幕」再开启推送。推送内容仅含最小元数据，绝不含明文命令或密文。
3. **IM 交互审批卡片（飞书 / Slack / Telegram / 钉钉）**：在桌面面板切到 **「通知 / 审批」** 标签（或 `agent-studio notify channel-create`）：
   - `pwa_link_only`（7A）：发脱敏摘要卡片 + PWA 跳转链接，无需公网回调；
   - `interactive_callback`（7B）：需配置验签密钥与审批人白名单（`allowed_user_ids`），HTTPS 反代转发 `/agent-studio/im-callback/`（或为 Telegram 开启无需入站的 `telegram_polling`）；所有按钮绑定一次性 Nonce（防重放 `410`），高危或截断命令自动隐藏 Allow 按钮并引导回 PWA 审阅全文。

### M4–M7 CLI 速查

```bash
agent-studio pr list && agent-studio pr pause <binding_id>
agent-studio preview open --workspace <workspace_id> --port 3000 && agent-studio preview list
agent-studio autopilot list && agent-studio autopilot trigger --rule <rule_id>
agent-studio verifier run --workspace <workspace_id> --prompt "Review diff read-only"
agent-studio notify vapid && agent-studio notify channel-list
```
