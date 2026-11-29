# 沙箱（sandbox-docker）设计

版本：v0.5；日期：2026-11-29；状态：**只有设计，没有实现**。本文回答[执行计划](08-execution-plan.md) V-201 到 V-205 怎么做、哪些假设还没核实、做之前要你拍板什么。沙箱在[系统架构](03-system-architecture.md)第 5、8 节和[工作区数据面](09-workspace-data-plane.md)里已有约定，本文不重复，只在需要处引用。

## 1. 结论先说

**把沙箱做成“一台通过容器入口到达的主机”，而不是第二套环境实现。** 已经做好并验证过的全部能力（文件树、搜索、Git、上传下载、终端、Claude Code 与 Codex 的环境、档案与凭据引用、世代失效、命令行与 MCP）都建立在“环境 = 官方 `dsh-ssh` 系列包连到的一个 SSH 别名”之上。让容器也成为这样一个别名，这些能力就一行不改地覆盖沙箱；新写的只有容器的生命周期和入口。

理由来自对官方包的核对（0.2.2-rc.5，`@deepseek-ai/dsh-ssh` 包里的 `src/index.ts`，由 `scripts/ci/setup-deps.sh` 安装）：它只会启动 `ssh -T -M -S <控制套接字> … <别名> <命令>`，数据流靠 OpenSSH 控制连接的 `-O forward -L 本地套接字:远端套接字` 转发，调用方不能改 ssh 命令行，也不能换传输。所以不存在“让官方 fs 与 subprocess 走 `docker exec`”这条路：要走就得重写官方包的全部文件、进程、流、监听实现，体量与风险远大于上面的做法。

## 2. 入口：容器里跑 sshd，经主机的 `docker exec` 进入

```
中央 ssh（官方包启动）
  └─ 别名 sbx-<id>（OpenSSH 配置片段，由本包生成）
       ProxyCommand ssh -T <主机别名> docker exec -i <容器> /usr/sbin/sshd -i
            └─ 主机上的 docker exec → 容器里的 sshd（inetd 模式，一个连接一个进程）
```

- **容器不监听任何端口，也不向主机发布端口**：sshd 只在中央连上来时由 `docker exec` 临时拉起一次（`-i`）。没有端口分配与冲突，也没有对网络暴露的入口。
- **每个沙箱一对专用密钥**：创建时由中央生成，私钥只在中央（0600，随环境删除），公钥在装配时写进容器里的 `authorized_keys`。销毁沙箱即吊销。
- **主机密钥严格校验**：装配时从容器读出 sshd 主机公钥，写进该沙箱专用的 `known_hosts`，配置片段里 `StrictHostKeyChecking=yes`、`UserKnownHostsFile` 指向它，与现有主机的严格程度一致。
- **配置片段怎么被 ssh 读到**：官方包不允许传 `-F`，所以只能让 OpenSSH 自己读到。方案是在中央用户的 `~/.ssh/config` 里加**一行一次性的** `Include ~/.ssh/agent-studio.d/*.conf`，片段文件都放那个目录。这要改用户自己的 ssh 配置，需要你同意（见第 8 节问题 3）；备选是在 dsh 进程的 PATH 前面放一个只加 `-F` 的 `ssh` 包装，不碰用户配置但更隐蔽，不推荐。
- 镜像里的 sshd 配置：`AllowStreamLocalForwarding yes`（官方包靠它转发 Unix 套接字）、关密码登录、只认 `authorized_keys`、非 root 用户。

## 3. 数据模型：沙箱是 `hosts` 里的一行

现在的 `hosts` 表、`workspaces` 表、`host_profiles` 都以 `host_id` 为键。沙箱登记为 `hosts` 的一行，另加几列（`kind`、`parent_host_id`、`container_id`、`image`、生命周期状态；`generation` 已有）。注意现在 `transport` 有 CHECK 只允许 `ssh`、`state` 只有四个值，SQLite 改 CHECK 要重建表，所以这是一次真正的迁移，要带升级与回滚测试：

- 工作区、会话、Git、文件、档案分配、命令行与 MCP 都已经按 `host_id` 工作，**不改**；
- **世代**：重建沙箱 = 新容器 = 新的容器主机名与 machine-id = 新的身份摘要。现有逻辑已经把“别名背后的机器变了”处理成事件，使该主机上的工作区挂起、旧会话失败（SC-15 的行为本来就在）。差别只在：重建是我们自己有意做的，所以 provider 在重建时**先写入新身份并递增世代**，再放行，而不是等它被当成异常拦下。
- **外部删除**：容器带标签（第 4 节），provider 定期经主机列出标签匹配的容器；容器没了或状态变了，就把该行标为 `destroyed-externally`、递增世代、发事件，工作区挂起并说明原因。

需要新增的只有一张 `environment_jobs`（创建、启动、停止、销毁、重建的作业：状态、进度、错误码、时间，可轮询）和生命周期状态机 `creating → starting → ready → stopping → stopped → destroying → destroyed`，任一步可到 `failed` 或 `unknown`（[架构](03-system-architecture.md)已定义，`unknown` 不自动重试）。

## 4. 生命周期：全部经 SSH 到主机执行 `docker`

主机上需要 docker CLI，并且 SSH 用户能用它。提供方法组与[架构第 5 节](03-system-architecture.md)的 provider 契约一致：发现、生命周期、连接、装配、事件。

**创建作业的步骤**（每步写进作业进度，失败停在该步并给出错误码）：

1. 核验主机：`docker version --format '{{.Server.Version}}'`，确认能用、记录版本与是否 rootless；
2. 镜像：本地没有就拉取或按本仓库的 Dockerfile 构建，进度行写进作业；镜像拉取失败、磁盘不足是 SC-03 要求显示原因的异常；
3. 卷：为工作目录建命名卷（默认），或按明确指定的主机目录做绑定挂载（第 6 节）；
4. 建容器 `docker create`，带标签 `agent-studio.environment=<id>`、`agent-studio.generation=<n>`、`agent-studio.profile=<档案>@<版本>`、`agent-studio.owner=<中央部署 id>`；**标签是事实来源**，中央数据库丢了也能据它找回或清理；
5. 启动；
6. 装配：生成密钥对、写 `authorized_keys`、读出 sshd 主机公钥、写入该沙箱的 `known_hosts` 与配置片段；
7. 上传并校验 helper：走现有的 `provisionHelper`，目标是新别名，不用改；
8. 登记 `hosts` 行并置为 `ready`。

**“结果未知”**：创建过程中丢了响应（SSH 断了），状态置 `unknown`，**不自动重试**；提供 `reconcile`，按标签列出主机上的容器与中央记录对账后收敛到 `ready` 或 `failed`。`failed` 的沙箱提供一键清理（删容器、卷、密钥、配置片段、数据库行），清理按标签，不依赖创建时的记录。

**停止与启动**保持世代不变；**重建**先停、删容器、保留或丢弃卷（用户选）、按当前档案版本再建，世代加一。

## 5. 容器的安全设置

这些是创建时的固定参数，不是档案里可调的开关（档案只能在安全范围内收紧资源与网络）：

| 项 | 设置 |
|---|---|
| 权限 | `--cap-drop=ALL`、`--security-opt=no-new-privileges`、不 `--privileged`、不挂 docker 套接字、不用主机网络与主机 PID |
| 用户 | 非 root 用户运行（镜像里的 `dev`）；rootless docker 优先（见问题 1） |
| 文件系统 | 根文件系统只读可选，`/tmp`、`/run` 为 tmpfs；可写的只有工作卷与专用 HOME |
| 资源 | 档案给内存、CPU、进程数上限（`--memory`、`--cpus`、`--pids-limit`），有默认值 |
| 运行时 | 默认 runc；可选 `--runtime=runsc`（gVisor）。普通容器共享内核，**不宣称等同虚拟机**（沿用[架构第 13 节](03-system-architecture.md)的说法） |
| 网络 | 见下 |

**网络策略**：`bridge`（默认，可出网）和 `none`（完全断网，只剩从主机经 `docker exec` 进来的入口，此入口不依赖容器网络，所以 helper 与会话仍可用）两档，用 Docker 自己的能力即可实现。**“出网白名单”不在首期**：单靠 Docker 做不干净，需要容器旁的转发代理或主机防火墙规则，要等你确认真实需求再做（问题 4），不写“已支持”。

**凭据**：沿用已有机制，不新增通路——档案里的凭据引用只注入 `claude`、`codex` 进程的环境，模型的 bash 工具和终端拿不到；中央环境变量不进入容器。容器自己的 `HOME` 就是专用的，所以不会碰主机用户的配置目录（这正是架构要求的“专用 CLI HOME”）。沿用同一个已记录的限制：令牌在 CLI 进程环境里，运行在该 CLI 里的模型读得到，应给专门签发、可吊销的令牌。

## 6. 工作区与数据

- 默认**命名卷**挂到 `/workspace`：项目代码只在环境中，中央不保存副本（[架构第 12 节](03-system-architecture.md)的约定）；停止后保留，销毁时询问是否一并删除。
- **绑定挂载**主机目录是明确的选择（把主机上已有的项目放进沙箱），需要用户指定路径，只读或读写，并说明用户 ID 映射（rootless 下尤其要注意）。沙箱因此能看到那个目录，不是别的目录。
- 工作区就是 `hosts` 行上现有的工作区，根目录是 `/workspace` 或其子目录；文件、Git、上传下载、搜索都已就绪。

## 7. 档案如何装配进沙箱

现在的档案只覆盖“主机上后端的环境变量与凭据引用”。对沙箱需要再加三块，其余字段（MCP、skills、插件）等对应需求具体了再加：

- `sandbox`：镜像、资源、网络档位、初始化脚本；
- `cli`：允许的后端与版本（装进镜像或在初始化时装），默认审批模式；
- 档案仍是不可变版本，**只影响新建的沙箱和新会话**；已有沙箱记着自己建时的档案版本，要用新版本就重建。

装配后做回读核验（SC-03 的证据）：从容器里读回 CLI 版本与配置文件，与档案摘要比对，摘要写进环境记录。

## 8. 要你拍板的问题

1. **目标主机上的 docker 是 rootless 吗？** 加入 `docker` 组等于主机 root，这是沙箱隔离的前提会被削弱的地方。若主机只有传统 docker，要在界面上标注，并建议改用 rootless。
2. **镜像怎么分发？** 在每台主机上按 Dockerfile 构建（不依赖镜像仓库，首次慢），还是推到你有的镜像仓库（需要凭据，走凭据引用）。
3. **能否在中央用户的 `~/.ssh/config` 里加一行 `Include ~/.ssh/agent-studio.d/*.conf`？** 这是让官方包找到沙箱别名最干净的办法（第 2 节）。
4. **网络要求到哪一档？** 只要 `bridge` 与 `none` 够不够；需要“只允许访问模型端点”的话，要决定用转发代理还是主机防火墙。
5. **工作目录默认用卷还是绑定主机目录？** 影响“销毁后代码还在不在”。
6. **要不要 GPU 直通？** 影响运行时与资源参数。
7. **每台主机同时多少个沙箱？** 决定资源默认值与是否要排队。

## 9. 测试与验证方案

我这里没有 docker，所以做法是先把不需要 docker 的部分在 CI 里测透，再在有 docker 的 CI 跑器上验真容器：

- **纯函数与状态机（不需要 docker）**：把“环境规格 → `docker create` 参数”做成纯函数，快照测试安全参数全部在（`--cap-drop=ALL`、`no-new-privileges`、无特权、无 docker 套接字、标签齐全、卷与绑定的参数）；作业状态机、`unknown` 不重试、按标签对账、一键清理都用测试替身的 `docker` 命令在 SSH 夹具主机上测（替身是一个小脚本，把状态记在临时目录，`exec … sshd -i` 就在夹具主机上起一个真 sshd）。这样还能端到端测 `ProxyCommand`、`Include` 的配置片段、严格主机密钥、helper 上传与世代事件，不依赖 docker。
- **真容器（需要 docker，GitHub 托管的 Linux 跑器自带）**：创建到就绪、容器外无改动、容器内读回档案配置（SC-03）；进程环境快照只含档案引用的凭据、容器挂载清单里没有主机其他目录（SC-13）；重建与在 provider 之外手工删除容器后旧会话失败、新世代可用（SC-15）；同一套文件与进程用例对 local、host、sandbox 各跑一遍（[数据面第 9 节](09-workspace-data-plane.md)的契约测试）。
- **不在 CI 里的**：gVisor 与 rootless 的真实行为、GPU，需要在你的主机上手工验证并记入[设计评审记录](07-design-review.md)。

## 10. 实施顺序

1. 环境规格与 `docker create` 参数的纯函数、作业表与状态机、`docker` 测试替身（全部可在现有 CI 里跑）；
2. 创建与装配（密钥、known_hosts、配置片段、helper 上传），用测试替身端到端；
3. 真容器测试接入有 docker 的 CI 跑器；
4. 世代与外部删除检测、对账与一键清理；
5. 档案的 `sandbox` 与 `cli` 字段与装配回读；
6. 面板与命令行（创建、启动、停止、销毁、重建、作业进度）；MCP 只加只读与不破坏的动作，销毁沿用确认规则。

第 1 步可以在你回答问题 3 之前开始；第 2 步起需要问题 1、3 的答案。

## 11. 不在首期

出网白名单、GPU、多个沙箱共享卷、容器内再跑 docker、Kubernetes 与云沙箱 provider（[架构第 5 节](03-system-architecture.md)已把它们列为后续）。
