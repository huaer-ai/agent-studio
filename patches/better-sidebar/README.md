# Agent Studio #32：恢复已打开文件时重新核对磁盘内容

[问题与复现](https://github.com/huaer-ai/agent-studio/issues/32)发生在 Better Sidebar 保留的 CodeMirror 编辑器，不在 Studio 的目录监听。这个[候选补丁](v0.33.0-retained-editor.patch)用于上游评审和隔离测试，**不随 Studio 自动安装**。不改 DSH 核心、Profile 或依赖锁；未安装候选的 0.33.0 仍有旧行为。

## 行为

- 同一文件的侧栏重新显示，或浏览器标签从后台回到前台时，仅对可见编辑器按其实际文件会话重新读取；不轮询后台标签。未编辑的文件若内容变化，复用这次读取的结果更新预览/编辑器；仅修改时间变化则更新保存基准，不替换编辑器。
- 如果已有草稿，或在读取期间开始输入，保留草稿和原始保存版本，在点保存前显示外部变更提示。用户可以明确选择从磁盘重新载入；忽略提示直接保存仍由原有条件写入拒绝冲突。隐藏、切换会话、开始保存和卸载都会使过期响应失效。

## 复核补丁

基线：[上游 v0.33.0](https://github.com/omdsh-dev/DSH-better-sidebar/tree/v0.33.0)，提交 `0f4b87c49dc6ae4aef7371be0a78f9d277a7b4e0`。使用源码仓库（npm 发布物不含测试），不要对正在服务的安装目录打补丁。在 Studio 仓库根运行：

```sh
patch="$PWD/patches/better-sidebar/v0.33.0-retained-editor.patch"
tmp=$(mktemp -d)
git clone --depth 1 --branch v0.33.0 https://github.com/omdsh-dev/DSH-better-sidebar.git "$tmp/sidebar"
(
  set -eu
  cd "$tmp/sidebar"
  test "$(git rev-parse HEAD)" = 0f4b87c49dc6ae4aef7371be0a78f9d277a7b4e0
  git apply --check --whitespace=error "$patch"
  git apply "$patch"
  pnpm install --frozen-lockfile
  pnpm build:asset && pnpm typecheck && pnpm build
  pnpm exec vitest run --maxWorkers=2 tests/{editor-conflict-reload,editor-host,editor-auto-refresh,text-editor-visibility,text-editor-save-baseline,editor-refresh,text-editor-conflict,editor-draft-backup}.spec.tsx tests/locales.spec.ts
)
```

以上命令使用 Bash；Node 和 pnpm 按上游开发环境准备。新增用例覆盖干净/脏草稿、读取期间键入、只改修改时间、文本被二进制替换，及保存、切换会话或卸载后的迟到结果。组件测试经过编辑器本身的读写流程，后端 API 为测试替身。

## 浏览器复测

在同一份准备好的候选源码上，[浏览器探针](chromium/replay.sh)独立构建基线与候选，各测一次侧栏重新显示、一次同一 Chromium 窗口内的真实标签切换。需 Linux、Python Playwright 及 Chromium、`xvfb-run` 和 `xauth`：

```bash
bash patches/better-sidebar/chromium/replay.sh "$tmp/sidebar"
```

两种模式下，旧版 B 返回后仍显示旧文；候选 B 的三次读取分别是初次打开、干净返回、带草稿返回。带草稿的 B 不换编辑器，保存请求仍带版本 1001，测试后端返回 409，磁盘仍为 1002。每次运行会打印完整日志和截图的位置；不需要启动 DSH 或访问线上服务。待上游合入并发布兼容版本后，再评估更新 Studio 的 Sidebar 依赖；本轮没有升级 DSH。
