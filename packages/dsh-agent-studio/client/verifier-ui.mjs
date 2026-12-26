// Inline Mechanical Read-Only Verifier Drawer for WorkspacesTab (Phase B · M6; inlined into /agent-studio-assets/workspaces-tab.mjs).
import { cdrDeliverPrompt, cdrFormatVerifierPrompt } from './cockpit-diff-review.mjs';

const VUI_FALLBACK_BACKENDS = Object.freeze(['codex', 'claude-code', 'opencode', 'agy']);

function vuiPickDefaultModel(agent) {
  const models = Array.isArray(agent?.models) ? agent.models : [];
  if (models.length === 0) return '';
  const preferred = models.find(m => m && m.source !== 'builtin' && m.configured !== false)
    ?? models.find(m => m && m.configured !== false)
    ?? models[0];
  return String(preferred?.dsh_model || preferred?.id || '');
}

function vuiResolveBackends(rich, workspace = null) {
  const isSandbox = (rich?.kind ?? workspace?.kind) === 'sandbox';
  const list = Array.isArray(rich?.code_agents) ? rich.code_agents.filter(a => a && a.id && a.id !== 'dsh') : [];
  if (list.length === 0) {
    return VUI_FALLBACK_BACKENDS.map(id => ({ id, label: id, missing: false, subBlocked: false, ready: true, models: [] }));
  }
  return list.map(a => {
    const rawModels = Array.isArray(a.models) ? a.models : [];
    const hostAgySandboxOk = a.id === 'agy' && Boolean(a.hosts?.some(x => x.agy_sandbox_token_support));
    const runnableModels = isSandbox
      ? rawModels.filter(m => !(m?.source === 'subscription' && !['claude-code', 'codex'].includes(a.id) && !hostAgySandboxOk))
      : rawModels;
    const subBlocked = isSandbox && rawModels.length > 0 && runnableModels.length === 0;
    const missing = Boolean(a.workspace_cli_missing);
    return {
      id: a.id,
      label: a.name || a.id,
      missing,
      subBlocked,
      disabled: missing || subBlocked,
      ready: !missing && !subBlocked && a.ready !== false,
      models: runnableModels,
    };
  });
}

export function createVerifierDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useRef, useEffect } = React;

  return function VerifierDrawer({ t, workspace, rich = null, onSendPrompt, onClose }) {
    const isZhUi = /[\u4e00-\u9fff]/.test(String(t?.verifierSubmit ?? ''));
    const defaultPrompt = isZhUi
      ? '请审查近期改动，必要时在 /tmp 中运行测试，并汇报任何正确性或安全隐患。'
      : 'Review recent changes, run tests in /tmp if needed, and report any correctness or security issues.';
    const backends = vuiResolveBackends(rich, workspace);
    const defaultAgent = backends.find(b => !b.disabled && b.ready)
      ?? backends.find(b => !b.disabled)
      ?? backends[0];
    const [backend, setBackend] = useState(() => defaultAgent?.id ?? 'codex');
    const [model, setModel] = useState(() => vuiPickDefaultModel(defaultAgent));
    const [prompt, setPrompt] = useState(defaultPrompt);
    const [running, setRunning] = useState(false);
    const [sending, setSending] = useState(false);
    const [sendFeedback, setSendFeedback] = useState(null);
    const [result, setResult] = useState(null);
    const [error, setError] = useState(null);
    const alive = useRef(true);

    useEffect(() => {
      alive.current = true;
      setResult(null);
      setError(null);
      setSendFeedback(null);
      return () => { alive.current = false; };
    }, [workspace.workspace_id]);

    useEffect(() => {
      const cur = backends.find(b => b.id === backend);
      if ((!cur || cur.disabled) && defaultAgent && !defaultAgent.disabled && defaultAgent.id !== backend) {
        setBackend(defaultAgent.id);
        setModel(vuiPickDefaultModel(defaultAgent));
      } else if (cur && !cur.disabled && !model) {
        const picked = vuiPickDefaultModel(cur);
        if (picked) setModel(picked);
      }
    }, [workspace.workspace_id, backends.map(b => `${b.id}:${b.disabled ? 0 : 1}`).join(',')]);

    const onBackendChange = nextId => {
      setBackend(nextId);
      const ag = backends.find(b => b.id === nextId);
      setModel(vuiPickDefaultModel(ag));
    };

    const activeAgent = backends.find(b => b.id === backend) ?? defaultAgent;
    const modelOptions = (activeAgent?.models ?? [])
      .map(m => String(m?.dsh_model || m?.id || ''))
      .filter((v, i, arr) => v && arr.indexOf(v) === i);
    const datalistId = `verifier-models-${workspace.workspace_id}`;

    const startVerify = async () => {
      if (running) return;
      setRunning(true);
      setError(null);
      setSendFeedback(null);
      setResult(null);
      try {
        const res = await call('verifier.run', {
          workspace_id: workspace.workspace_id,
          backend,
          ...(model.trim() ? { model: model.trim() } : {}),
          ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
        });
        if (alive.current) setResult(res);
      } catch (err) {
        if (alive.current) setError(err);
      } finally {
        if (alive.current) setRunning(false);
      }
    };

    const sendFindings = async () => {
      if (sending || !result) return;
      setSending(true);
      setError(null);
      setSendFeedback(null);
      try {
        const out = await cdrDeliverPrompt(onSendPrompt, cdrFormatVerifierPrompt(result), t);
        if (alive.current && out?.message) setSendFeedback(out.message);
      } catch (err) {
        if (alive.current) setError(err);
      } finally {
        if (alive.current) setSending(false);
      }
    };

    const tone = result?.verdict === 'pass' ? 'ok' : result?.verdict === 'fail' ? 'bad' : 'warn';

    return h('div', { className: 'as-note', style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px' }, 'data-testid': 'verifier-drawer' },
      h('div', { className: 'as-head' },
        h('strong', { className: 'as-title as-grow' }, t.verifierTitle ?? 'Read-Only Verifier (:ro Sandbox)'),
        h(Button, { label: t.close ?? 'Close', small: true, variant: 'ghost', onClick: onClose, testId: 'verifier-close-drawer' })),
      h('div', { className: 'as-muted' }, t.verifierHint ?? 'Mounts /workspace physically read-only (:ro) inside a separate --network none container.'),
      error ? h(Problem, { t, error, testId: 'verifier-error' }) : null,
      h('div', { className: 'as-row', style: { flexWrap: 'nowrap' } },
        h('select', { className: 'as-input', style: { width: 'auto', flex: 'none' }, value: backend, onChange: e => onBackendChange(e.target.value), 'data-testid': 'verifier-backend' },
          ...backends.map(b => h('option', { key: b.id, value: b.id, disabled: b.disabled },
            b.missing ? `${b.label} (${t.cockpitTagNotInSandbox ?? 'not in sandbox'})`
              : b.subBlocked ? `${b.label} (${t.cockpitTagSubHostOnly ?? 'Host only'})` : b.label))),
        h('input', {
          className: 'as-input as-grow', value: model, list: modelOptions.length > 0 ? datalistId : undefined,
          placeholder: t.verifierModelPlaceholder ?? 'Model (optional override)',
          onChange: e => setModel(e.target.value), 'data-testid': 'verifier-model',
        }),
        modelOptions.length > 0 ? h('datalist', { id: datalistId },
          ...modelOptions.map(m => h('option', { key: m, value: m }))) : null,
        h(Button, {
          label: running ? (t.loading ?? 'Verifying…') : (t.verifierSubmit ?? 'Run :ro Verifier'),
          small: true, variant: 'primary', disabled: running || Boolean(activeAgent?.disabled),
          onClick: startVerify, testId: 'verifier-submit',
        })),
      h('textarea', {
        className: 'as-input', rows: 2, value: prompt,
        onChange: e => setPrompt(e.target.value),
        onKeyDown: e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); void startVerify(); } },
        'data-testid': 'verifier-prompt',
      }),
      running ? h('div', { className: 'as-muted', role: 'status', 'aria-live': 'polite', style: { fontSize: '11.5px' }, 'data-testid': 'verifier-running-hint' },
        `⏳ ${t.verifierRunningHint ?? 'Running isolated --network none :ro verifier container…'}`) : null,
      result ? h('div', { className: 'as-note', 'data-tone': tone, 'data-testid': 'verifier-result' },
        h('div', { className: 'as-head' },
          h('strong', null, (() => {
            const vKey = String(result.verdict ?? 'needs_human').toLowerCase();
            const vLabel = t.verifierVerdicts?.[vKey] ?? vKey.toUpperCase();
            return t.verifierVerdictLabel ? t.verifierVerdictLabel(vLabel) : `Verdict: ${vLabel}`;
          })()),
          result.approval_timed_out ? h('span', { className: 'as-chip', 'data-tone': 'warn', 'data-testid': 'verifier-approval-timeout' }, `⏱ ${t.verifierApprovalTimedOut ?? 'Approval timed out'}`) : null,
          h('span', { className: 'as-chip as-mono', 'data-testid': 'verifier-ro-badge' }, result.workspace_read_only ? '/workspace:ro' : (t.state?.unknown ?? 'Unknown'))),
        h('div', { style: { marginTop: '4px' } }, result.summary),
        Array.isArray(result.findings) && result.findings.length > 0
          ? h('ul', { style: { margin: '6px 0 0 18px', padding: 0 } }, ...result.findings.map((f, i) => h('li', { key: i }, f)))
          : null,
        Array.isArray(result.commands_run) && result.commands_run.length > 0
          ? h('div', { style: { marginTop: '6px' }, 'data-testid': 'verifier-commands-run' },
              h('div', { className: 'as-muted', style: { fontSize: '11px', marginBottom: '3px' } }, `${t.verifierCommandsRun ?? 'Commands run'} (${result.commands_run.length})`),
              h('div', { className: 'as-chips as-mono', style: { fontSize: '11px' } },
                ...result.commands_run.map((cmd, i) => h('span', { key: i, className: 'as-chip' }, `$ ${cmd}`))))
          : null,
        h('div', { className: 'as-actions', style: { marginTop: '8px' } },
          h(Button, {
            label: sending ? (t.loading ?? 'Sending…') : `✨ ${t.verifierSendToAgentBtn ?? 'Send findings to Agent'}`,
            small: true, variant: result.verdict === 'pass' ? undefined : 'primary', disabled: sending,
            onClick: () => void sendFindings(), testId: 'verifier-send-to-agent',
          })),
        sendFeedback ? h('div', { className: 'as-muted', style: { marginTop: '4px', fontSize: '11.5px' }, role: 'status', 'data-testid': 'verifier-send-feedback' }, sendFeedback) : null) : null);
  };
}
