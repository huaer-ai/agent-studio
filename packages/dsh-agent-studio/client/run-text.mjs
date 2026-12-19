export const RUN_TEXT = {
  en: {
    runs: 'Agents & Egress', noRuns: 'No tasks yet. Start one from the orchestrator or a remote session.',
    egressTitle: 'Egress Gateways', noEgress: 'No connected hosts have reported their gateway status yet.',
    egressRules: n => `${n} rules`, egressProxied: n => `${n} proxied`, egressDenied: n => `${n} denied`,
    runApprove: 'Allow', runDeny: 'Deny', runInterrupt: 'Interrupt', runAttach: 'Logs', runHideLogs: 'Hide logs',
    runInputPlaceholder: 'Send input to running agent…', runSendInput: 'Send',
    runExitCode: code => `exit ${code}`, runStartUncertain: 'Start confirmation timed out; check logs or refresh before re-dispatching.',
    runApprovalTool: name => `Tool: ${name}`, runApprovalSummary: detail => `Details: ${detail}`,
    runApprovalMissing: 'Request details are unavailable. Refresh, or deny and ask the agent to submit a new request.',
    runApprovalNoAction: 'The agent provided no action details. Deny this request and ask it to include the command or file changes.',
    runApprovalIncomplete: 'The host truncated this request. Deny it and ask the agent to split the operation for review.',
    runApprovalPreview: 'Show available details',
    runApprovalFields: { cwd: 'Working directory', grantRoot: 'Requested write access for this session', locations: 'Target files',
      reason: 'Reason', rawInput: 'Arguments', changes: 'Changes', preview: 'Partial details', commandActions: 'Command actions',
      networkApprovalContext: 'Network access', additionalPermissions: 'Additional permissions' },
    runApprovalContent: (key, n, all) => `${key === 'before' ? 'Replace' : 'New content'} (${n} ${n === 1 ? 'line' : 'lines'}${all ? ', all occurrences' : ''})`,
    runApprovalTruncated: 'Preview only. Expand and review the full request before allowing it.',
    runApprovalExpand: 'Show full request', runApprovalCollapse: 'Show preview',
    runInputRejected: 'The task did not accept this input. Your draft is still here.',
    runInputUnknown: 'Delivery is unconfirmed. Check the output first. Sending as new could repeat the input.',
    runInputUnconfirmed: 'Delivery is unconfirmed. Check the logs or retry the original request without creating a new one.',
    runInputPrevious: 'Delivery of a previous input is unconfirmed. Check the logs before dismissing.',
    runInputRetry: 'Retry original request', runInputResend: 'Not delivered — send as new',
    runLogError: msg => `Could not load the output. Refresh to try again. ${msg}`,
    staleRuns: 'Showing last known runs (refresh failed; retrying).', staleEgress: 'stale (refresh failed)',
    runLogsTruncated: 'Earlier output was evicted from the daemon ring buffer; showing available tail only.',
    runLogsRefresh: seq => seq ? `Refresh (after #${seq})` : 'Refresh output', runLogsCursor: seq => seq ? `Loaded through #${seq}` : 'No output yet',
    switchModel: 'Switch model', modelPlaceholder: 'e.g. claude-opus-4-6', effortPlaceholder: 'effort (optional)',
    runSessionTarget: 'Session target', runOlderInSession: targetId => `Older active run in session; model switching applies to latest active run ${targetId}.`,
    switchOutcome: res => res.mode === 'fork_required'
      ? `New session required (${res.reason ?? 'backend_changed'}): cannot hot-switch ${res.previous_model || res.previous_backend} → ${res.model}.`
      : res.mode === 'next_turn'
        ? `Saved for next turn (${res.reason ?? 'live_switch_unsupported'}): ${res.model} did not hot-switch this run.`
        : res.mode === 'unknown'
          ? `Switch confirmation timed out (${res.requested_model}); current model still reported as ${res.current_model || 'unknown'}.`
          : res.mode === 'configured'
            ? `Saved default model for next turn: ${res.model}.`
            : res.mode === 'superseded'
              ? `Switch superseded (${res.reason ?? 'newer_request'}): ${res.model} was neither applied nor saved.`
              : res.mode === 'switched'
                ? (res.unapplied_reasoning_effort
                  ? `Switched model to ${res.model}; reasoning effort "${res.unapplied_reasoning_effort}" was not applied.`
                  : `Switched live to ${res.model}${res.reasoning_effort ? ` (${res.reasoning_effort})` : ''}.`)
                : `Model switch returned status "${res.mode || 'unknown'}" for ${res.model || 'model'} (not applied live).`,
    pendingApproval: 'Waiting for approval', seqLabel: n => `Latest event: #${n}`,
    runsGroupNeedsAttention: 'Needs your attention',
    runsGroupRunning: 'Running',
    runsGroupCompleted: 'Completed · Ready for review',
    runsGroupArchived: 'Interrupted & archived',
    runsCompletedBoundedNote: 'Best-effort bounded list of recent completed runs (in memory / daemon cache). Read markers stay local to this browser session.',
    runsFilterAll: 'All',
    runsFilterHost: 'All hosts',
    runsFilterWorkspace: 'All workspaces',
    runsFilterSessionPlaceholder: 'Filter by session or run…',
    runsOpenSession: 'Open session',
    runsMarkRead: 'Mark read',
    runsUnmarkRead: 'Mark unread',
    runsClearFilters: 'Clear filters',
    runsParentGroup: id => `Orchestrator · ${id}`,
    eventsLive: 'Live updates',
    eventsConnecting: 'Connecting live updates…',
    eventsDegraded: 'Live stream disconnected; polling every 3s until reconnected.',
    eventsDegradedShort: 'Polling fallback',
    eventsUnauthorized: 'Session expired; live updates stopped. Reload to sign in.',
    notifyEnable: 'Desktop alerts',
    notifyEnabled: 'Desktop alerts on',
    notifyBlocked: 'Desktop alerts blocked by browser',
    notifyApprovalTitle: (backend, where) => `Approval needed · ${backend}${where ? ` (${where})` : ''}`,
    notifyApprovalBody: (sessionId) => `A running agent is waiting for your decision${sessionId ? ` (${sessionId})` : ''}.`,
    sumPendingApprovals: n => `${n} pending approval${n === 1 ? '' : 's'}`,
    globalApprovalsBanner: (n, preview) => `${n} agent task${n === 1 ? '' : 's'} waiting for approval${preview ? ` (${preview})` : ''}`,
    globalApprovalsReview: 'Review approvals',
  },
  zh: {
    runs: '代理与网关', noRuns: '暂无任务。可从总控或远程会话启动任务。',
    egressTitle: '出网网关', noEgress: '暂时没有已连接的主机上报网关状态。',
    egressRules: n => `${n} 条规则`, egressProxied: n => `放行 ${n}`, egressDenied: n => `阻断 ${n}`,
    runApprove: '批准', runDeny: '拒绝', runInterrupt: '打断', runAttach: '查看输出', runHideLogs: '收起输出',
    runInputPlaceholder: '向运行中的代理发送输入…', runSendInput: '发送',
    runExitCode: code => `退出码 ${code}`, runStartUncertain: '启动确认超时；请先查看日志或刷新后再决定是否重派。',
    runApprovalTool: name => `工具：${name}`, runApprovalSummary: detail => `详情：${detail}`,
    runApprovalMissing: '未找到请求详情。请刷新，或拒绝并让代理重新提交。',
    runApprovalNoAction: '代理未提供操作详情。请拒绝本次请求，并让代理附上命令或文件改动后重新申请。',
    runApprovalIncomplete: '主机已截断请求，无法核对完整内容。请拒绝并让代理拆分操作后重新申请。',
    runApprovalPreview: '查看已收到的内容',
    runApprovalFields: { cwd: '工作目录', grantRoot: '本次会话申请写入的根目录', locations: '目标文件',
      reason: '申请原因', rawInput: '操作参数', changes: '文件改动', preview: '部分详情', commandActions: '命令操作',
      networkApprovalContext: '网络访问', additionalPermissions: '额外权限' },
    runApprovalContent: (key, n, all) => `${key === 'before' ? '替换前' : '新内容'}（${n} 行${all ? '，全部替换' : ''}）`,
    runApprovalTruncated: '内容已截断，请展开并核对完整请求后再批准。',
    runApprovalExpand: '展开完整请求', runApprovalCollapse: '收起详情',
    runInputRejected: '任务未接受这条输入，已保留草稿。',
    runInputUnknown: '尚未确认任务是否收到输入。请先查看输出，作为新输入发送可能导致重复执行。',
    runInputUnconfirmed: '未收到发送回执。请查看输出，也可重试原请求，不会创建新输入。',
    runInputPrevious: '上一条输入是否送达尚未确认。请先查看输出核实后再关闭提示。',
    runInputRetry: '重试原请求', runInputResend: '确认未送达，作为新输入发送',
    runLogError: msg => `无法加载输出，请点击刷新重试。${msg}`,
    staleRuns: '显示上次成功获取的运行列表（刷新失败，正在重试）。', staleEgress: '数据过期（拉取失败）',
    runLogsTruncated: '更早的输出已被主机事件环覆盖，当前仅显示剩余尾部（历史不完整）。',
    runLogsRefresh: seq => seq ? `刷新（从第 ${seq} 条后继续）` : '刷新输出', runLogsCursor: seq => seq ? `已加载至第 ${seq} 条` : '暂无输出',
    switchModel: '切换模型', modelPlaceholder: '例如 claude-opus-4-6', effortPlaceholder: '推理档位（可选）',
    runSessionTarget: '会话当前目标', runOlderInSession: targetId => `该会话已有更新的活动运行；模型切换仅对最新活动运行 ${targetId} 生效。`,
    switchOutcome: res => res.mode === 'fork_required'
      ? `需要新建会话（${res.reason ?? 'backend_changed'}）：无法原地热切换 ${res.previous_model || res.previous_backend} → ${res.model}。`
      : res.mode === 'next_turn'
        ? `已保存至下一轮生效（${res.reason ?? 'live_switch_unsupported'}）：当前运行未实时热切换为 ${res.model}。`
        : res.mode === 'unknown'
          ? `模型切换确认超时（目标 ${res.requested_model}）；当前仍显示 ${res.current_model || '未知'}。`
          : res.mode === 'configured'
            ? `已保存下一轮默认模型：${res.model}。`
            : res.mode === 'superseded'
              ? `切换已被更新请求覆盖（${res.reason ?? 'newer_request'}）：未应用也未保存 ${res.model}。`
              : res.mode === 'switched'
                ? (res.unapplied_reasoning_effort
                  ? `已切换模型为 ${res.model}，但推理档位“${res.unapplied_reasoning_effort}”未被后端应用。`
                  : `已实时切换至 ${res.model}${res.reasoning_effort ? `（${res.reasoning_effort}）` : ''}。`)
                : `模型 ${res.model || ''} 切换状态“${res.mode || 'unknown'}”（未确认实时切换）。`,
    pendingApproval: '等待审批', seqLabel: n => `最近事件：第 ${n} 条`,
    runsGroupNeedsAttention: '待我处理',
    runsGroupRunning: '运行中',
    runsGroupCompleted: '已完成待验收',
    runsGroupArchived: '已中断 / 已归档',
    runsCompletedBoundedNote: '仅尽力保留近期终态记录（受内存与主机缓存上限约束）；“已阅”标记仅保存在当前浏览器会话内。',
    runsFilterAll: '全部',
    runsFilterHost: '全部主机',
    runsFilterWorkspace: '全部工作区',
    runsFilterSessionPlaceholder: '按会话或运行 ID 筛选…',
    runsOpenSession: '打开会话',
    runsMarkRead: '标记已阅',
    runsUnmarkRead: '取消已阅',
    runsClearFilters: '清除筛选',
    runsParentGroup: id => `总控会话 · ${id}`,
    eventsLive: '实时推送',
    eventsConnecting: '正在连接实时推送…',
    eventsDegraded: '实时推送已断开，已降级为每 3 秒轮询，正在后台重连。',
    eventsDegradedShort: '轮询降级',
    eventsUnauthorized: '登录状态已失效，实时推送已停止，请刷新页面重新登录。',
    notifyEnable: '桌面通知',
    notifyEnabled: '桌面通知已开启',
    notifyBlocked: '浏览器已阻止桌面通知',
    notifyApprovalTitle: (backend, where) => `待审批 · ${backend}${where ? `（${where}）` : ''}`,
    notifyApprovalBody: (sessionId) => `有运行中的代理正在等待你的审批裁决${sessionId ? `（${sessionId}）` : ''}。`,
    sumPendingApprovals: n => `${n} 项待审批`,
    globalApprovalsBanner: (n, preview) => `有 ${n} 个代理任务正在等待审批${preview ? `（${preview}）` : ''}`,
    globalApprovalsReview: '查看审批',
  },
};
