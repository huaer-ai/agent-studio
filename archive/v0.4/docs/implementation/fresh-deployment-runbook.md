# Fresh 独立实例部署运行手册（2026-11-04 实测序列）

> **历史记录，不是当前部署指令或本轮验收结论。** 下文机器路径、版本、Ollama 和执行结果属于当时环境；第 4 节的隐式模型命令已被新版输入门禁替代，不能照抄为今天的默认步骤。当前不默认选择、探测或安装 Ollama；当前命令与所需条件见[显式验收输入说明](fresh-acceptance-inputs.md)。回环模型协议 fixture 的通过不计为公网真实模型验收，缺模型或缺独立观察端不允许自动降级为通过；本轮仓库修复未部署到当前 GUI。历史正文保留以供核对，不把旧离线结果升级为真实供应商／真实 CLI／多机验收。

本文记录本机（非旧开发机）完成完全独立 Agent Studio 实例的实际执行序列与验证结果。产物契约见[fresh 部署交接说明](fresh-deployment-handoff.md)；红线不变：不触碰受保护旧实例、旧 GUI 与受保护 fixture，不输出凭据，不开放公网绑定。

## 1. 机器级前置（一次性）

| 项 | 值 | 说明 |
|---|---|---|
| Node | `~/.local/node24`（v24.13.0） | 系统默认 node 为 v10，所有命令须前置 PATH |
| dsh SDK | `~/.dsh-fresh/npm-global/node_modules/@deepseek-ai/dsh`（0.2.1-rc.5） | npm 官方源安装；内层 `node_modules` 为指向顶层依赖的 symlink |
| 侧边栏 | `~/.dsh-fresh/profiles/web/node_modules/dsh-better-sidebar`（0.28.2） | npm 官方源安装 |
| helper 资产 | `artifacts/m1/t103/fixture-9teakpr5/runtime/node_modules/dsh-ssh-remote`（0.13.3） | 从 GitHub release v0.13.3 下载，tgz SHA-256 与官方 SHA256SUMS 一致 |
| 来源锁 | `AGENT_STUDIO_SDK`/`AGENT_STUDIO_SIDEBAR` 环境变量 | launcher 与来源核对工具支持覆盖；`source-lock.mjs --check` 98/98 资产匹配 |
| studio 导入路径 | `/home/ubuntu/.npm-global/lib/node_modules` → 顶层 node_modules 的 symlink | 分支源码的内嵌 file:// 导入保持字节不变，由机器级 symlink 满足 |
| Ollama | `http://127.0.0.1:11434`（qwen2.5-coder:7b） | 真实模型；OpenAI 兼容接口经回环 offline-protocol-fixture 授权缝（model-session.mjs 的源码许可路径） |

## 2. Coder 控制面（scripts/dev/fresh-coder.py）

```bash
python3 -I scripts/dev/fresh-coder.py inspect   # 只读体检：端口/冲突/镜像/红线
python3 -I scripts/dev/fresh-coder.py plan      # 动作序列预览
python3 -I scripts/dev/fresh-coder.py all       # tls→compose→up→user→template→workspace→manifest
```

实测结果：七步全部完成，manifest 0600 写入 `.preview/agent-studio-fresh/coder/manifest.json`（alias `fresh.main`、expected_record 16 字段、known_hosts_sha256、allowed_catalog_policies），enrollment 报告 `enrolled`（身份证明后 accept-new 固定主机键）。镜像取货说明：daemon 直连 docker.io 不可达时，postgres/python 基础镜像经 `FRESH_PULL_MIRROR`（默认 dockerproxy.net）按**同一 digest** 拉取（内容寻址校验保持，pinned 契约不变）；ghcr.io 的 coder 镜像直连可达。buildx 引导镜像 `moby/buildkit:buildx-stable-1` 同样经镜像源预置。

## 3. DSH 根与远程绑定（scripts/dev/preview.mjs）

```bash
export AGENT_STUDIO_SDK=~/.dsh-fresh/npm-global/node_modules/@deepseek-ai/dsh
export AGENT_STUDIO_SIDEBAR=~/.dsh-fresh/profiles/web/node_modules/dsh-better-sidebar
node scripts/dev/preview.mjs register-local --root "$PWD/.preview/agent-studio-fresh/dsh"
# 写入 <fresh 根>/coder-transport.json（0600）：{"version":1,"manifest":"<manifest 绝对路径>"}
node scripts/dev/preview.mjs register-remote --root <fresh 根绝对路径>   # broker register（catalog 追加）
node scripts/dev/preview.mjs start --host 127.0.0.1 --root <fresh 根绝对路径>
node scripts/dev/preview.mjs remote-demo  --root <fresh 根绝对路径>      # binding/session + helper install/connect
```

实测结果：`register-remote` 经 manifest 驱动 broker 完成（catalog key `coder-fresh-workspace`）；预览在回环动态端口启动；`remote-demo` 建立 binding v1 + native session 并通过 helper install/connect 完成 `remote.connect`，target_root 为工作区内绑定目录。注意：launcher 与 broker 均要求绝对路径的 root。

## 4. 真实模型接入（scripts/dev/fresh-model.mjs）

```bash
node scripts/dev/fresh-model.mjs check                       # Ollama/SDK/根/凭据只读体检
node scripts/dev/fresh-model.mjs credentials                 # 0600 vault + offline-model-fixture.json
node scripts/dev/fresh-model.mjs register --apply            # D05 模型快照（catalog key local-managed-d05-v1）
node scripts/dev/fresh-model.mjs configure --apply           # studio-model-fresh 路由（CAS revision）
```

实测结果：configure 返回 revision 1 / settings_revision 1；provider `studio-model-fresh`，baseURL `http://127.0.0.1:11434/v1`，模型 `qwen2.5-coder:7b`，`contextWindow=196608`、`maxTokens=16384`、`input=['text']`、`reasoningEfforts=false`。凭据值为非秘密占位（端点无鉴权），0600 存储、不打印。

## 5. 验收边界

- 已实测：Coder 控制面部署与身份记录、来源锁、远程绑定建立、helper 通道、模型路由配置。
- 浏览器级闭环（登录、项目选择、真实模型流式回复、审批/问答、远程文件、取消）由 `scripts/dev/fresh-browser.py` 承担，见其运行输出与证据；在闭环通过前，本运行手册不构成完整交付或正式阶段验收。
- 本次为单机单实例：不涉及多机（M3）、真实手机、公网入口或第二阶段 IDE。

## 6. 侧边栏文件操作面与已知限制（2026-11-05）

侧边栏客户端实际使用的 `/sidebar/api/*` 文件操作已按其真实契约接入 host 网关
（`host.mjs` 白名单 + `host-files.mjs` 实现，全部经 `HostFiles.path`/`scope` 约束在
binding target_root 内）：

| 方法 | 语义 | 实现 |
|---|---|---|
| `fs.createFile` | `{path,name}` 创建空文件；已存在则原子拒绝且不截断 | provider write `expected_version:null`（create-if-absent） |
| `fs.mkdir` | `{path,name}` 建目录；已存在/越界拒绝 | provider `fs.mkdir`（recursive:false） |
| `fs.readPage` | `{path,offset}` 字节偏移分页读；响应 `{text,nextOffset,eof,size,encoding}` | provider read（上限 196608B）+ UTF-8 码点边界切片（页 64KiB） |
| `fs.rename` / `fs.remove` | 客户端会调用 | 已实现（2026-11-06）：项目自有 helper 协议扩展 `studio_fs_ext.py`（profiles/agent-studio-preview/remote-helper-ext/，sources.lock 登记、broker/helper-channel 双端 sha 钉扎 e35e→614e 构建链），helper 端 renameat2 RENAME_NOREPLACE（已存在目标拒绝且不覆盖）+ 目录递归删除（符号链接行只删链接）；local-provider 用 node:fs 同等语义。旧 release 的绑定需重开一次以安装新 helper

`workspaceFiles/*` 与 terminal 对「会话存在但绑定已失效」的请求返回显式
`agent-studio/binding-invalid`（消息含具体状态码与重开指引），仅对 Studio 从未拥有
的未知会话保持 `disabled`（启动哨兵 `gateway-guard-not-active` 依赖该语义）。

本地文件冒烟：`node scripts/dev/local-files-smoke.mjs [--root <preview-root>]`
对运行中的预览走真实 wire 面（cookie 登录 → JSON api → 原始 write 路由），8 项检查
含拒绝不截断、分页偏移、磁盘字节比对；目标绑定须为 local-managed（磁盘直读校验）。
