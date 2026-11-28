# T-101 候选插件独立复核（2026-11-04）

复核日期：2026-11-04；执行方式：只读核查（npm registry、GitHub API 与 release 资产下载校验），未安装任何插件、未修改运行环境。本复核独立于 2026-10-30／31 的 [M1 只读核查](../../archive/v0.4/docs/implementation/m1-readonly-audit.md)，用于交叉验证该审计的候选固定 tag 结论是否仍然成立；两者均为来源核对，不构成运行兼容证明。执行计划中的 [T-101](../08-execution-plan.md) 只读范围保持不变。

## 结论摘要

| 候选 | 2026-11-04 复核事实 | 与既有审计的差异 | M1 固定 tag 建议 |
|---|---|---|---|
| CrazyShout/dsh-ssh-remote | 最新 release 仍为 v0.13.3（2026-10-29，commit 312524e，signed）；release 资产三件齐全（tgz 1,518,475 字节 + release-manifest + SHA256SUMS）；tgz SHA-256 `cab6fa53…b162` 与官方 SHA256SUMS 一致；dshVersions 枚举 0.2.0-rc.2／0.2.1-rc.2／0.2.1-rc.3，peer 语义覆盖 rc.4；main 分支有一个晚于 v0.13.3 的加固提交（#41，10-30）不在该 tag 内 | 与 T-103 已锁定的 helper 0.13.3 一致；新增「main 有 tag 外加固提交」观察 | v0.13.3（维持） |
| xiray-xia/dsh-remote-vs | 已推进到 v0.18.0（2026-11-03），`engines.dsh >=0.2.2-alpha.3 <0.3.0` 为硬门，插件页直接拒装 rc.4；rc.2 代的兼容 tag 为 v0.9.3（peer `^0.2.1-rc.2`）；release 无任何资产，走 npm／仓库 lib/ 分发 | 审计时为 0.11.1；当前 engines 已升级，不升级 dsh 即不能作为生产候选 | 对照审计用 v0.18.0；跑在 rc.4 上锁 v0.9.3 |
| jinsiyu/dsh-code-server-app | v0.3.74（2026-10-31），随 code-server 上游每周刷新；无 peerDependencies，engines 仅 node>=24；仅 tgz 资产，无 manifest／SHA256SUMS | 与审计结论一致：本地 IDE 集成，非远程执行底座 | v0.3.74（仅第二阶段参考） |

## npm 来源冲突复核

npm 同名 `dsh-ssh-remote` 仍为 0.1.5（2026-10-09 发布），repository 指向 `kkutysllb/dsh-kylin-ssh-tunnel`，不是 CrazyShout 的项目；「不能只凭包名安装」的既有结论成立。`dsh-remote-vs` 与 `dsh-code-server-app` 的 npm 包与 GitHub 同名同源（repository 字段一致），npm 是其官方渠道。此结论与[社区插件调研](02-plugin-and-runtime-survey.md)及[集成方案](../04-integration-plan.md)的安装来源要求一致。

## dsh npm 元数据复核（2026-11-04）

`@deepseek-ai/dsh` dist-tags：latest／next 为 0.2.1-rc.5（2026-10-29 发布），alpha 已推进到 **0.2.2-alpha.3**（复核时 alpha.2 已非通道头）。仓库 `deepseek-ai/deepseek-harness` 公开（MIT，默认分支 master，2026-11-03 仍有提交）。当前部署基线维持 0.2.1-rc.5（见[开发账本](../../archive/v0.4/docs/implementation/development-ledger.md)的 rc.5 迁移记录）；alpha 通道推进不触发任何升级动作。

## 方法与限制

- release-manifest.json 与 SHA256SUMS 资产本体为 octet-stream，未能直接逐字段读取；枚举结论由同 tag 打包脚本源码、发布说明文本与 GitHub API 官方资产 digest 三路印证。tgz 的 SHA-256 由本机下载后实测比对（`cab6fa53…b162`，与官方 SHA256SUMS 记录一致）。
- 本复核不验证运行时兼容（[版本门](../04-integration-plan.md)第 2 节的发布枚举／依赖约束／运行结果三分仍适用），也不改写 T-103/T-107 的既有实验记录。
- 资产下载件仅存放于本地证据目录并校验哈希，未在仓库内提交二进制；fresh 部署所需的 helper 资产按来源锁路径就位并通过 `scripts/dev/source-lock.mjs --check`（98/98 资产匹配）。
