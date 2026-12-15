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
    runInputPrevious: 'Delivery of the previous input is unconfirmed. Check the logs before sending your new draft.',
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
    runInputPrevious: '上一条输入是否送达尚未确认。请先查看输出，再发送新草稿。',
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
  },
};
