# 升级与回滚

版本：v0.5；日期：2026-11-29。本文是升级和回滚 Agent Studio 的做法，对应[交付与验收](05-delivery-and-acceptance.md)的 CK-03（“在有数据的环境中升级并回滚插件、helper 与档案版本，核对状态库、连接与会话可用”）和[执行计划](08-execution-plan.md)的 V-304。**自动化演练**在 [upgrade-drill.test.mjs](../scripts/dev/upgrade-drill.test.mjs)（真实 dsh 加 OpenSSH 夹具），**逐项机制**在 [state.test.mjs](../scripts/dev/state.test.mjs)。

## 1. 先要知道：什么在哪里

| 东西 | 在哪里 | 升级时 | 回滚时 |
|---|---|---|---|
| Agent Studio 的状态（主机、工作区、单版本档案、审计） | 状态目录里的 `bindings.sqlite` | 新版本启动时**自动向前迁移**，没有向后迁移 | 用升级前的备份**恢复** |
| 插件代码 | dsh 加载的插件目录 | 换成新版本目录 | 换回旧版本目录，**同时**恢复旧状态（旧版本拒绝打开更新的数据库） |
| helper / Go Host Daemon | 每台主机上独立安装的静态二进制与托管目录，内容由 SHA-256 摘要锁定 | `host refresh` 或重新一键接入 | 换回旧插件后 `host refresh` 校验或重新接入 |
| 档案 | 状态库里，**单版本原地更新**（内核 `Q9=A` / `K1`，不维护多版本历史表） | `profile apply` / `profile update` 立即同步已绑定主机与外置网关（`Q1=C`） | 使用变更前 `profile export` 导出并纳入 Git 管理的声明式档案文件重新 `profile import` / `profile apply` |
| 凭据的**值** | **dsh 自己的**凭据库（dsh 主目录），不在本包的状态里 | 不变 | 不变；备份状态不含它 |
| 会话、dsh 自己的工作区登记 | dsh 主目录 | 不变 | 不变 |

所以一次完整的备份是**两样**：Agent Studio 的状态（下面的命令），加上 dsh 的主目录（凭据值、会话、工作区登记在里面；用你平时备份目录的办法即可，停着 dsh 备份最稳）。本包的备份**不含**凭据值、helper 安装、就绪与登录文件。

## 2. 备份与恢复

```bash
agent-studio --state <状态目录> state backup --out <新目录>        # dsh 运行时也能做
agent-studio --state <状态目录> state verify <备份目录>             # 只检查，不改任何东西
agent-studio --state <状态目录> state restore --from <备份目录> --yes   # 先停 dsh
```

- **备份**用 SQLite 的 `VACUUM INTO` 取一致快照，dsh 正在写（包括还在预写日志里的数据）也一致；目录里只有 `bindings.sqlite` 和 `manifest.json`（格式、时间、插件版本、schema 版本、校验和、各表行数、没有包含什么）。目标目录必须不存在或为空。
- **检查**会核对清单、校验和、数据库完整性、清单里的 schema 版本与文件一致，以及备份是不是**更新的版本**做的（`newer-database`：请用做它的版本或更新的版本恢复）。
- **恢复**先做同样的检查；**dsh 在运行就拒绝**（`dsh-running`，残留的就绪文件指向已经死掉的进程则不算）；备份是在别的路径做的就拒绝（`state-moved`：工作区的锚点路径是绝对路径，dsh 自己的登记里重复了它们，所以状态得回到原处，或者把 dsh 主目录一起搬）；通过后把现有的数据库**挪到** `previous-<时间>/`（**从不删除**），放入备份，并把已就绪工作区的锚点目录重建出来。恢复两次，两次被替换的状态都留着。
- 权限：备份目录 0700，文件 0600。

## 3. 升级

1. 备份：`state backup`（在线即可），并备份 dsh 主目录。
2. 换上新版本的插件目录，重启 dsh。新版本发现旧 schema 就在启动时迁移（每一步在一个事务里），已有的主机、工作区、档案原样保留；工作区自己重连。
3. 核对：`agent-studio host list`、`workspace list`（状态应变回 connected）、`files list`；新增的功能从空开始。
4. 新版本需要新 helper 时：`host refresh <主机>`。新版本的 helper 并排装进新目录，旧版本目录不动。

### 安装后如何确认使用的是新版 dsh（#104、#105）

只安装、不运行整套验收时，在仓库根目录运行 `bash scripts/deploy/install-and-test.sh --install-only`。安装独立档案后，请使用[安装脚本](../scripts/deploy/install-and-test.sh)输出中完整的 **Launch command**。它指定本次安装使用的 `DSH_HOME` 和 SDK 入口，不要简写成 PATH 里的全局 `dsh`。可在仓库根目录执行下列检查，两行版本必须一致：

```bash
node -p "require('./scripts/ci/deps.lock.json').sdk.version"
node "${AGENT_STUDIO_SDK:-$PWD/.deps/lib/node_modules/@deepseek-ai/dsh}/lib/bin.js" --version
```

- 默认使用项目锁定的 SDK。若显式指定 `AGENT_STUDIO_SDK`，它必须指向同版、带独立依赖树的 SDK 包目录。切换版本时停服务、先备份，再按目标版本重跑依赖安装和档案生成；不要混用旧全局宿主和新插件。生成的档案引用安装目录，请保留该目录。自管同名档案不会被覆盖，可另设 `DSH_PROFILE_NAME`。
- 无桌面的 Linux 上，如果 `xdg-user-dir DOCUMENTS` 不存在或返回主目录，dsh 首次打开可能提示无法创建默认工作区。可以在界面里选择文件夹；如确实需要首次启动时自动创建**中央本地**工作区，可在部署机上运行本地安装之前设置 `export AGENT_STUDIO_DOCUMENTS_DIR="$HOME/Documents"`。SDK 仅在不存在工作区、无会话历史且符合首次启动条件时使用该目录。它与远端沙箱根目录无关，不迁移已有工作区，也不是断线回退路径。

## 4. 回滚

1. 停 dsh。
2. 换回旧版本的插件目录。**同时**恢复升级前的状态：`state restore --from <升级前的备份> --yes`。如果不恢复，旧版本遇到已经迁移过的数据库会**拒绝打开**（`newer-database`），不会去改它。
3. 启动 dsh；工作区重连。升级之后做的事（新建或修改的档案等）不在回滚后的状态里，但在 `previous-<时间>/` 里完整保留，需要时可以另行取回。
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
6. 档案声明式导出、导入与原地更新回退：更新档案后验证摘要变化与绑定主机同步，再通过导出的声明式文档恢复先前配置；
7. 篡改主机上的 helper：`host refresh` 以 `helper-digest-mismatch` 拒绝，工作区不重连、保持关闭；删掉该发布、`host refresh`、重连：恢复正常。

[state.test.mjs](../scripts/dev/state.test.mjs) 的 11 个单元测试逐项覆盖第 2 节的每一条规则（含数据在预写日志里时的备份、被篡改的快照与清单、不是数据库的文件、更新版本的备份、运行中拒绝与死进程的残留文件、状态被搬走、旧状态不被覆盖），以及“旧版本遇到更新的数据库拒绝而不损坏它”。

## 7. 限制

- **没有真正的第二个版本**：只有一个 schema 13，“上一个版本的状态”是把当前 schema 去掉 13 加的那几张表模拟出来的；迁移本身是真实的，但“旧版本的插件代码在新数据库上运行”靠 `newer-database` 的拒绝测试覆盖，没有真的装一个旧版本。以后每次 schema 变化都应当在这个演练里加一步。
- **运行中的任务与会话**：演练核对了状态库、连接和文件服务，没有核对一个正在运行的 Claude Code 会话在升级重启中的命运。dsh 重启本身会结束进程；本包没有进程续接（V-107）。
- 备份不含凭据值与 dsh 主目录，要自己另备；恢复也不会恢复它们。
- 没有自动定时备份，也没有备份的保留与清理策略；备份目录要自己管理，并按密码目录保护（里面有主机别名、工作区路径与审计）。
- 状态只能恢复到原路径（`state-moved`）；搬迁整套环境请连同 dsh 主目录一起搬并保持路径不变。
