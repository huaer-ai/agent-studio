# 升级与回滚

版本：v0.5；日期：2026-11-29。本文是升级和回滚 Agent Studio 的做法，对应[交付与验收](05-delivery-and-acceptance.md)的 CK-03（“在有数据的环境中升级并回滚插件、helper 与档案版本，核对状态库、连接与会话可用”）和[执行计划](08-execution-plan.md)的 V-304。**自动化演练**在 [upgrade-drill.test.mjs](../scripts/dev/upgrade-drill.test.mjs)（真实 dsh 加 OpenSSH 夹具），**逐项机制**在 [state.test.mjs](../scripts/dev/state.test.mjs)。

## 1. 先要知道：什么在哪里

| 东西 | 在哪里 | 升级时 | 回滚时 |
|---|---|---|---|
| Agent Studio 的状态（主机、工作区、单版本档案、审计） | 状态目录里的 `bindings.sqlite`（及反向 WS 主机令牌摘要 `daemon-tokens.json`，权限 `0600`） | 新版本启动时**自动向前迁移**，没有向后迁移 | 用升级前的备份**恢复** |
| 插件代码 | dsh 加载的插件目录 | 换成新版本目录 | 换回旧版本目录，**同时**恢复旧状态（旧版本拒绝打开更新的数据库） |
| helper / Go Host Daemon | 每台主机上独立安装的静态二进制与托管目录，内容由 SHA-256 摘要锁定 | `host refresh` 或重新一键接入 | 换回旧插件后 `host refresh` 校验或重新接入 |
| 档案 | 状态库里，**单版本原地更新**（内核 `Q9=A` / `K1`，不维护多版本历史表） | `profile apply` / `profile update` 立即同步已绑定主机与外置网关（`Q1=B`） | 使用变更前 `profile export` 导出并纳入 Git 管理的声明式档案文件重新 `profile import` / `profile apply` |
| 凭据的**值** | **dsh 自己的**凭据库（dsh 主目录），不在本包的状态里 | 保留并单独备份 | 随 dsh 主目录还原；Studio 状态备份不含它 |
| 会话、dsh 自己的工作区登记 | dsh 主目录 | 沿用原目录并检查已有会话 | 和 Studio 状态恢复到同一停机点 |

所以一次完整的备份是**两样**：Agent Studio 的状态（下面的命令），加上 dsh 的主目录（凭据值、会话、工作区登记在里面；用你平时备份目录的办法即可，停着 dsh 备份最稳）。本包的备份**包含** `bindings.sqlite`、存在时的 `daemon-tokens.json` 与 `manifest.json`，**不含**凭据值、helper 安装、就绪与登录文件。

## 2. 备份与恢复

```bash
agent-studio --state <状态目录> state backup --out <新目录>        # dsh 运行时也能做
agent-studio --state <状态目录> state verify <备份目录>             # 只检查，不改任何东西
agent-studio --state <状态目录> state restore --from <备份目录> --yes   # 先停 dsh
```

- **备份**用 SQLite 的 `VACUUM INTO` 取一致快照，dsh 正在写（包括还在预写日志里的数据）也一致；目录里包含 `bindings.sqlite`、存在时的反向 WS 主机令牌摘要 `daemon-tokens.json`（`0600`）和 `manifest.json`（格式、时间、插件版本、schema 版本、校验和、各表行数、没有包含什么）。目标目录必须不存在或为空。
- **检查**会核对清单、校验和、数据库完整性、清单里的 schema 版本与文件一致，以及备份是不是**更新的版本**做的（`newer-database`：请用做它的版本或更新的版本恢复）。
- **恢复**先做同样的检查；**dsh 在运行就拒绝**（`dsh-running`，残留的就绪文件指向已经死掉的进程则不算）；备份是在别的路径做的就拒绝（`state-moved`：工作区的锚点路径是绝对路径，dsh 自己的登记里重复了它们，所以状态得回到原处，或者把 dsh 主目录一起搬）；通过后把现有的数据库**挪到** `previous-<时间>/`（**从不删除**），放入备份，并把已就绪工作区的锚点目录重建出来。恢复两次，两次被替换的状态都留着。
- 权限：备份目录 0700，文件 0600。

## 3. 升级

### 从 DSH `0.2.2-rc.5` / `0.3.0-rc.*` 切换到 `0.4.0-rc.1`

> **重要不可逆存储变更提示（DSH 0.4）**：DSH `0.4.0-rc.1` 首次启动时会自动将 `<DSH_HOME>/storages/workspace.json` 与 `schedule.json` 升级到 **version 3**（工作区改为通过 `defaultEnvironmentId` 关联环境资源），并在工作区会话首次运行回合时写入新的 `environment/change` 会话事件。旧版 DSH `0.3.x` 会以 `version-mismatch` 拒绝加载 v3 存储文件，也无法打开已写入 `environment/change` 事件的会话。**若可能回滚到 `0.3.x`，升级前务必先完整停服备份 `<DSH_HOME>` 与 Studio 状态库。**

1. **留好退路**。记录旧版源码目录、实际启动命令、`DSH_HOME`、Profile 名、状态目录和自定义安装选项。保留旧版 `.deps/`、`daemon/dist/` 和原路径；新版本使用另一份独立检出。中央机的 Node.js 需满足 `^24.22.3 || >=26.13.1`（不包括 25.x），启动服务的用户也要用这个版本。
2. **停写并备份**。等任务完成，保存编辑器草稿，停掉共用这份状态的实例。用旧版 CLI 执行第 2 节的 `state backup` 和 `state verify`，另行安全备份整个 dsh 主目录（特别是 `storages/workspace.json`、`storages/schedule.json` 与会话日志，保留权限和符号链接）。二者应来自同一个停机点。项目文件不在这两份备份里，按项目自己的方式留存。
3. **成套安装**。确认新检出的[依赖锁](../scripts/ci/deps.lock.json)是 `0.4.0-rc.1`（可选侧栏 `dsh-better-sidebar` `0.37.0`）。沿用原账号、主目录、Profile 名和本地 Documents 设置；默认安装不要继承旧的 `AGENT_STUDIO_SDK`。在新检出的根目录执行：

   ```bash
   bash scripts/deploy/install-and-test.sh --install-only
   node "$PWD/.deps/lib/node_modules/@deepseek-ai/dsh/lib/bin.js" --version
   ```

   应显示 `0.4.0-rc.1`。自管 SDK 用安装输出里的实际入口核对。安装会替换受管的插件副本和依赖链接，不会启动服务。只换全局 `dsh`、只拷插件或混用两套依赖均不等价。
4. **启动与核对**。用新安装输出的 `Launch command` 启动，另开终端按输出设置 CLI。核对 `agent-studio host list`、`agent-studio workspace list` 和 `agent-studio files list <工作区 ID>`；等连接回到 `connected`，确认档案绑定不变。在**原会话**打开已知的非空文件，再在**新会话**用 `pwd` 核对项目位置。若不符，停止写入并检查启动路径，不要靠删除、重建工作区来修复。
5. **仅 SSH 回退主机**：用 `agent-studio host refresh <主机 ID>` 校验并安装同版 helper；使用自定义 Node 或安装根时沿用 `--node`、`--install-root`。执行 `agent-studio workspace reconnect <工作区 ID>` 后复查原文件。新旧 helper 分目录保留。反向连接的 Go Daemon 不需要 SSH helper。

新版本如需迁移旧数据库，会在启动时逐步执行事务。**当前完整版（含 L1–L3 10 张业务表含 `studio_assistant_tasks`、`hosts.transport='daemon'`、M4–M8 与 D6-B 持久化 Run 日志）对应 Studio Schema v21**（从旧版 Schema 14–20 含 Schema v19/v20 升级时自动向前执行增量事务迁移）；相同或相邻 schema 均不可混用 Web Profile、依赖和会话数据。

### 从 v0.5 单包插件升级到 v0.6+/v1.0 多子系统布局（含 `agent-studio-extensions` 与 `agent-studio-assistant`）

自 v0.6 起扩展模块拆分为同级目录 `packages/agent-studio-extensions/`，自 Q19 起业务 L1/L2 领域核心拆分为同级纯 Node 目录 `packages/agent-studio-assistant/`（运行时维持单 SQLite、单 DSH 插件与单面板）。重新执行 `bash scripts/deploy/install-and-test.sh --install-only`（或 `node packages/dsh-agent-studio/cli/install-profile.mjs`）时，安装器会在受管 Profile（如 `~/.dsh/profiles/agent-studio/`）内先写入同目录临时 staging 再原子切换，自动完成：
1. 同步更新 `studio/`（核心控制面插件）与同级 `agent-studio-extensions/`（M4–M7 扩展包）、`agent-studio-assistant/`（L1/L2 助手与编排引擎）；
2. 生成非符号链接转发入口 `dsh-agent-studio/ext-sdk.mjs`，保持部署态与源码检出态 ESM 相对导入完全一致；
3. `--check` 预检会先核验 `agent-studio-extensions/`、`agent-studio-assistant/` 与 `dsh-agent-studio/` 无符号链接重定向或目录归属异常，再做任何写入。

回滚到 v0.5 时，只需按第 4 节停服并恢复旧版备份与旧检出目录，重新运行旧版安装脚本即可（旧版不读 `agent-studio-extensions/`，也不会打开 Schema 18/19 数据库）。

## 4. 回滚

1. 停掉新版本。另存当前的 dsh 主目录和 Studio 状态，避免丢失升级后新增的会话、登记和档案。确认手上有同一停机点的两份旧备份。
2. 将升级前的 dsh 主目录恢复到原位置，确保受管 Profile 链接指向原来的旧版检出。使用旧版 CLI 在原状态路径执行 `agent-studio --state <状态目录> state verify <旧备份目录>`，再执行 `agent-studio --state <状态目录> state restore --from <旧备份目录> --yes`。不要只切启动入口。旧插件若遇到比它更新的数据库，会拒绝打开（`newer-database`）。
3. 用记录的**旧版启动命令**启动，复查主机、档案、连接和原会话的文件内容。被替换的数据库保存在 `previous-<时间>/`，**不含** dsh 会话或项目文件。若需要恢复升级后的会话，请保留第 1 步另存的副本。
4. 只想撤销**档案**的改动，不需要回滚整个状态：Agent Studio 采用单版本档案（见 [KERNEL.md](../KERNEL.md) `Q9=A` / `K1`，不提供多版本历史回滚命令）；变更前先用 `agent-studio profile export > profiles.json` 留存声明式配置（建议纳入 Git），回退时直接执行 `agent-studio profile import --file profiles.json`（先加 `--dry-run` 预览差异）或 `agent-studio profile apply <档案> --file <旧文件>` 原地恢复并即时同步已绑定主机。

## 5. helper 出了问题

主机上的 helper 发布目录是只读语义：`host refresh` 会拿主机上那个入口的 sha256 和中央同版本副本比，**不一致就拒绝**（`helper-digest-mismatch`），工作区也不会通过它重连，保持关闭，而不是去运行被改过的 helper。修复：删掉主机上那个版本目录，再 `host refresh`，它会重新上传并校验，然后 `workspace reconnect`。

## 6. 演练做了什么

[upgrade-drill.test.mjs](../scripts/dev/upgrade-drill.test.mjs) 对真实 dsh 和 OpenSSH 夹具按顺序做：

1. 建主机、工作区、档案（两个版本）、分配、一个文件；
2. dsh 运行时在线备份，并确认运行时恢复被拒；
3. 把状态变成“上一个版本的样子”（schema 12，没有档案相关的表）并再备份一份；
4. 用现在的代码启动 dsh：迁移到新 schema，主机、标签、工作区还在，工作区自己重连，文件照常读出，新增部分为空；
5. 升级后再做一件事，然后停 dsh、恢复升级前的备份、再启动：工作区重新被服务，升级后的那件事完整保留在 `previous-…` 里；
6. 重建档案并原地更新，确认摘要变化，档案内容和主机绑定均正确；
7. 篡改主机上的 helper：`host refresh` 以 `helper-digest-mismatch` 拒绝，工作区不重连、保持关闭；删掉该发布、`host refresh`、重连：恢复正常。

[state.test.mjs](../scripts/dev/state.test.mjs) 的 11 个单元测试逐项覆盖第 2 节的每一条规则（含数据在预写日志里时的备份、被篡改的快照与清单、不是数据库的文件、更新版本的备份、运行中拒绝与死进程的残留文件、状态被搬走、旧状态不被覆盖），以及“旧版本遇到更新的数据库拒绝而不损坏它”。

另做了[跨版本冷启动演练](https://github.com/huaer-ai/agent-studio/pull/147)，与上面的自动化 schema 测试分开。Linux arm64、本机回环 OpenSSH、独立用户目录、两套真实 SDK 与受管 Web Profile：旧版建立主机、档案、工作区和会话，备份后换用 RC2；核对原生工作区 ID、档案绑定和摘要，刷新 helper 前后原会话均能读到同一份带中文文件名的内容，新会话能在子目录执行命令。再新增一个档案，停机还原两份旧备份，旧版重启后原会话、原档案与文件仍在，新增档案不在恢复后的列表中，被替换的数据库另存。

## 7. 限制

- **两种演练回答不同问题**：模拟旧 schema 的自动化用例验证数据库迁移；双 SDK 实测验证版本切换与恢复，并未跨越 Studio 的 schema 版本。
- **运行中的任务与会话**：这里只验证停机前已保存的会话。执行端断线补播不等于升级时能无损迁移运行中的 CLI、审批或未保存的草稿。
- 备份不含凭据值与 dsh 主目录，要自己另备；恢复也不会恢复它们。
- 可选通过 `state.backup.schedule` 开启定时在线备份与留存上限；备份目录仍需按密码目录权限保护（里面有主机别名、工作区路径与审计），并配合定期异地归档。
- 状态只能恢复到原路径（`state-moved`）；搬迁整套环境请连同 dsh 主目录一起搬并保持路径不变。
