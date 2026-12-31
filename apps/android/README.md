# Agent Studio · Android 原生瘦客户端 (`apps/android/`)

参考 **T3 Code** 远程瘦客户端范式 + **DSH Go** 移动端交互体验打造的纯原生 **Kotlin + Jetpack Compose (Material 3)** Android 应用（Q22）。

## 架构与安全边界
- **纯瘦客户端（I22）**：手机本地不运行 PRoot/Node/沙箱执行引擎，不落盘源码，不存储任何上游 LLM / Git / 代理 / MCP 真密文。
- **硬件加密凭据库（I23）**：仅通过 Android Keystore（`EncryptedSharedPreferences` AES256-GCM）保存控制台 `origin + login token`，会话 Cookie 严格按控制台 Host 隔离。
- **确定性幂等审批与生物识别（I24）**：支持前台 SSE（`/agent-studio-events`）保活、脱敏系统通知栏一键「批准 / 拒绝」以及 App 内生物识别（指纹 / 面容 / 锁屏密码）确认，全部使用确定性 `op_id = android:<runId>:<approvalId>:<decision>`。

## 核心功能
1. **配对与多控制台管理**：CameraX + ZXing 离线扫码（零 GMS 依赖）、粘贴 `login.url`、`agentstudio://pair?url=...` 深链与多控制台切换。
2. **收件箱与审批**：待审批高危操作、过夜检查点（`sleeping_awaiting_human`）复核与恢复、无工具分诊建议清理。
3. **Multica 任务看板与详情**：按项目过滤、4 列状态切换（待办 / 进行中 / 待你处理 / 已完成）、新建/推进/重开/移除、一键跳入关联会话。
4. **我的助手与多模态对话**：SOUL 人格与长期记忆、自动巡检与定时任务、原生对话（支持**系统语音输入** + **相册选图/相机拍照**压缩上传至 `session.chat.send`）。
5. **工作区与开发者工具**：主机/沙箱状态、实时 Agent 运行流与 Workflow、原生彩色 **Git Diff**、远程 **Terminal** 与零打洞 **Port Preview**（Cookie 严格锁定控制台同源）。

## 构建与安装
- **GitHub Actions 自动构建 APK**：推送或手动触发 `.github/workflows/android-ci.yml` 即可直接下载 `agent-studio-android-debug-apk`。
- **本地 Android Studio**：直接打开 `apps/android/` 目录（需要 JDK 17 + Android SDK 35 + Gradle 8.10.2），运行 `gradle testDebugUnitTest assembleDebug`。
