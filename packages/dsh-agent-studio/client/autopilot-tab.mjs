// Autopilot & Mechanical :ro Verifier management tab (Phase B · M6 + v1.1 visual schedule, M8 harnesses & inline secrets).
// Inlined into /agent-studio-assets/profiles-tab.mjs by assets.mjs; keep top-level names prefixed with `ap`.
import { SI_REF_RE, createSecretRefInput, siFetchCredentialStatus } from './secret-input.mjs';
import { createWorkflowsPanel } from './workflows-panel.mjs';

const AP_BACKENDS = ['claude-code', 'codex', 'agy', 'opencode'];
const AP_DEFAULT_HARNESSES = ['harness:grok-build', 'harness:muse-code', 'harness:cursor-cli', 'harness:kimi-cli', 'harness:pi-cli'];
const AP_SCHEDULE_PRESETS = Object.freeze([
  ['*/15 * * * *', 'apPreset15m', 'Every 15 min'],
  ['*/30 * * * *', 'apPreset30m', 'Every 30 min'],
  ['0 * * * *', 'apPresetHourly', 'Every hour'],
  ['0 9 * * *', 'apPresetDaily9', 'Daily 09:00'],
  ['0 9 * * 1-5', 'apPresetWorkday9', 'Weekdays 09:00'],
]);

function apBackendOptions(profiles = [], currentValues = []) {
  const fromProfiles = (profiles ?? []).flatMap(p => Object.keys(p?.content?.harnesses ?? {}).map(id => `harness:${id}`));
  return [...new Set([...AP_BACKENDS, ...fromProfiles, ...AP_DEFAULT_HARNESSES, ...currentValues.filter(Boolean)])];
}

function apEmptyForm() {
  return {
    rule_id: null, name: '', trigger_kind: 'cron', schedule_expr: '*/30 * * * *', timezone: 'UTC',
    webhook_provider: 'github', webhook_secret_ref: '', target_env_id: '', template_kind: 'coder_verifier',
    playbook_id: '', coder_backend: 'claude-code', coder_prompt: '', verifier_backend: 'codex', verifier_prompt: '',
    approval_timeout_sec: '300', approval_on_timeout: 'deny', daily_run_cap: '10', max_concurrent_runs: '1',
  };
}

function apFormFromRule(rule) {
  const tpl = rule.template ?? {};
  return {
    rule_id: rule.rule_id, name: rule.name ?? '', trigger_kind: rule.trigger_kind ?? 'cron',
    schedule_expr: rule.schedule_expr ?? '*/30 * * * *', timezone: rule.timezone ?? 'UTC',
    webhook_provider: rule.webhook_provider ?? 'github', webhook_secret_ref: rule.webhook_secret_ref ?? '',
    target_env_id: rule.target_env_id ?? '', template_kind: rule.template_kind ?? 'single_sandbox',
    playbook_id: tpl.playbook_id ?? '',
    coder_backend: tpl.coder_backend ?? tpl.coder?.backend ?? 'claude-code',
    coder_prompt: tpl.prompt ?? tpl.coder?.prompt ?? '',
    verifier_backend: tpl.verifier_backend ?? tpl.verifier?.backend ?? 'codex',
    verifier_prompt: tpl.verifier_prompt ?? tpl.verifier?.prompt ?? '',
    approval_timeout_sec: String(rule.approval_timeout_sec ?? 300),
    approval_on_timeout: rule.approval_on_timeout === 'interrupt' ? 'interrupt' : 'deny',
    daily_run_cap: String(rule.daily_run_cap ?? 10), max_concurrent_runs: String(rule.max_concurrent_runs ?? 1),
  };
}

function apBuildPayload(form) {
  const template = {};
  if (form.template_kind !== 'verifier_only') {
    template.coder_backend = form.coder_backend;
    if (form.coder_prompt.trim()) template.prompt = form.coder_prompt.trim();
    if (form.playbook_id && form.playbook_id.trim()) template.playbook_id = form.playbook_id.trim();
  }
  if (form.template_kind !== 'single_sandbox') {
    template.verifier_backend = form.verifier_backend;
    if (form.verifier_prompt.trim()) template.verifier_prompt = form.verifier_prompt.trim();
  }
  const payload = {
    name: form.name.trim(),
    trigger_kind: form.trigger_kind,
    template_kind: form.template_kind,
    template,
    approval_timeout_sec: Number(form.approval_timeout_sec) || 300,
    approval_on_timeout: form.approval_on_timeout,
    daily_run_cap: Number(form.daily_run_cap) || 10,
    max_concurrent_runs: Number(form.max_concurrent_runs) || 1,
  };
  if (form.rule_id) payload.rule_id = form.rule_id;
  if (form.target_env_id) payload.target_env_id = form.target_env_id;
  if (form.trigger_kind === 'cron') {
    payload.schedule_expr = form.schedule_expr.trim();
    payload.timezone = form.timezone.trim() || 'UTC';
  } else if (form.trigger_kind === 'webhook') {
    payload.webhook_provider = form.webhook_provider;
    if (form.webhook_secret_ref.trim()) payload.webhook_secret_ref = form.webhook_secret_ref.trim();
  }
  return payload;
}

function apOriginUrl(path) {
  const origin = globalThis.location?.origin;
  return origin && origin !== 'null' ? `${origin}${path}` : path;
}

export function createAutopilotTab({ React, call, Badge, Button, Field, TextInput, Problem, Empty, SectionHead }) {
  const h = React.createElement;
  const { useState, useEffect, useCallback = fn => fn, useRef = init => ({ current: init }) } = React;

  const SecretRefInput = createSecretRefInput({ React, call, Button });
  const WorkflowsPanel = createWorkflowsPanel({ React, call, Badge, Button, Field, TextInput, Problem, Empty, SectionHead });

  function AutopilotRuleForm({ t, workspaces, profiles = [], playbooks = [], initial, busy, onCancel, onSubmit }) {
    const [form, setForm] = useState(() => initial ? apFormFromRule(initial) : apEmptyForm());
    const [webhookSecretValue, setWebhookSecretValue] = useState('');
    const [credMap, setCredMap] = useState({});
    const set = (k, v) => setForm(prev => ({ ...prev, [k]: v }));
    const readyWorkspaces = (workspaces ?? []).filter(w => w.state === 'ready');
    const selectedWs = readyWorkspaces.find(w => w.workspace_id === form.target_env_id) ?? null;
    const hostRoMismatch = Boolean(selectedWs && selectedWs.kind !== 'sandbox' && form.template_kind !== 'single_sandbox');
    const backendChoices = apBackendOptions(profiles, [form.coder_backend, form.verifier_backend]);
    const effWebhookRef = form.webhook_secret_ref.trim() || (webhookSecretValue.trim() ? 'AGENT_STUDIO_WEBHOOK_SECRET' : '');
    const webhookRefOk = form.trigger_kind !== 'webhook' || SI_REF_RE.test(effWebhookRef);
    const timeoutVal = Number(form.approval_timeout_sec);
    const dailyCapVal = Number(form.daily_run_cap);
    const maxConcVal = Number(form.max_concurrent_runs);
    const boundsOk = Number.isInteger(timeoutVal) && timeoutVal >= 30 && timeoutVal <= 3600
      && Number.isInteger(dailyCapVal) && dailyCapVal >= 1 && dailyCapVal <= 50
      && Number.isInteger(maxConcVal) && maxConcVal >= 1 && maxConcVal <= 3;
    const canSave = Boolean(form.name.trim())
      && (form.trigger_kind !== 'cron' || Boolean(form.schedule_expr.trim()))
      && webhookRefOk && boundsOk;

    useEffect(() => {
      if (form.trigger_kind !== 'webhook') return undefined;
      const ref = form.webhook_secret_ref.trim() || 'AGENT_STUDIO_WEBHOOK_SECRET';
      if (!SI_REF_RE.test(ref)) return undefined;
      let alive = true;
      void siFetchCredentialStatus(call, [ref]).then(m => { if (alive) setCredMap(prev => ({ ...prev, ...m })); });
      return () => { alive = false; };
    }, [form.trigger_kind, form.webhook_secret_ref]);

    const handleFormSubmit = event => {
      event.preventDefault();
      if (!canSave) return;
      const effectiveForm = form.trigger_kind === 'webhook' && !form.webhook_secret_ref.trim() && webhookSecretValue.trim()
        ? { ...form, webhook_secret_ref: 'AGENT_STUDIO_WEBHOOK_SECRET' }
        : form;
      return onSubmit(apBuildPayload(effectiveForm), webhookSecretValue.trim() ? [{ ref: effectiveForm.webhook_secret_ref.trim(), value: webhookSecretValue.trim() }] : []);
    };

    const matchedPreset = AP_SCHEDULE_PRESETS.some(([expr]) => expr === form.schedule_expr.trim()) ? form.schedule_expr.trim() : '__custom__';

    return h('form', {
      className: 'as-card',
      'data-testid': 'autopilot-form',
      onSubmit: handleFormSubmit,
    },
      h('div', { className: 'as-section-head' },
        h('h3', null, form.rule_id ? t.autopilotEditRule : t.autopilotNewRule),
        h('span', { className: 'as-grow' }),
        h(Button, { label: t.cancel, small: true, variant: 'ghost', onClick: onCancel, testId: 'autopilot-form-cancel' })),
      h('div', { className: 'as-form' },
        h(Field, { label: t.autopilotRuleName, wide: true },
          h(TextInput, { value: form.name, onChange: v => set('name', v), placeholder: 'nightly-audit', testId: 'autopilot-name' })),
        h('div', { className: 'as-grid-2' },
          h(Field, { label: t.autopilotTriggerKind },
            h('select', { className: 'as-input', value: form.trigger_kind, 'data-testid': 'autopilot-trigger-kind', onChange: e => set('trigger_kind', e.target.value) },
              h('option', { value: 'cron' }, t.autopilotTriggerCron),
              h('option', { value: 'webhook' }, t.autopilotTriggerWebhook),
              h('option', { value: 'manual' }, t.autopilotTriggerManual))),
          h(Field, { label: t.autopilotTemplate },
            h('select', { className: 'as-input', value: form.template_kind, 'data-testid': 'autopilot-template-kind', onChange: e => set('template_kind', e.target.value) },
              h('option', { value: 'coder_verifier' }, t.autopilotTemplateCoderVerifier),
              h('option', { value: 'single_sandbox' }, t.autopilotTemplateSingle),
              h('option', { value: 'verifier_only' }, t.autopilotTemplateVerifierOnly)))),
        form.trigger_kind === 'cron' ? h('div', { className: 'as-grid-2' },
          h(Field, { label: t.apSchedulePreset ?? 'Schedule preset' },
            h('select', {
              className: 'as-input', value: matchedPreset, 'data-testid': 'autopilot-schedule-preset',
              onChange: e => { if (e.target.value !== '__custom__') set('schedule_expr', e.target.value); },
            },
              ...AP_SCHEDULE_PRESETS.map(([expr, key, fallback]) => h('option', { key: expr, value: expr }, `${t[key] ?? fallback} (${expr})`)),
              h('option', { value: '__custom__' }, t.apPresetCustom ?? 'Custom cron'))),
          h(Field, { label: t.autopilotTimezone },
            h(TextInput, { value: form.timezone, onChange: v => set('timezone', v), placeholder: 'UTC', testId: 'autopilot-timezone' })),
          h(Field, { label: t.autopilotSchedule, wide: true },
            h(TextInput, { value: form.schedule_expr, onChange: v => set('schedule_expr', v), placeholder: '*/30 * * * *', mono: true, testId: 'autopilot-schedule' }))) : null,
        form.trigger_kind === 'webhook' ? h('div', { className: 'as-grid-2' },
          h(Field, { label: t.autopilotWebhookProvider },
            h('select', { className: 'as-input', value: form.webhook_provider, 'data-testid': 'autopilot-webhook-provider', onChange: e => set('webhook_provider', e.target.value) },
              h('option', { value: 'github' }, 'GitHub (X-Hub-Signature-256)'),
              h('option', { value: 'gitlab' }, 'GitLab (X-Gitlab-Token)'),
              h('option', { value: 'generic_signed' }, 'Generic HMAC-SHA256'))),
          h(Field, { label: t.autopilotWebhookSecret },
            h(TextInput, { value: form.webhook_secret_ref, onChange: v => set('webhook_secret_ref', v.toUpperCase()), placeholder: 'AGENT_STUDIO_WEBHOOK_SECRET', mono: true, testId: 'autopilot-webhook-secret' })),
          h('div', { className: 'as-wide' }, h(SecretRefInput, {
            t, compact: true, disabled: busy !== null,
            label: t.apWebhookSecretValue ?? 'Webhook secret value',
            refName: form.webhook_secret_ref, defaultRef: 'AGENT_STUDIO_WEBHOOK_SECRET',
            onChangeRef: null,
            value: webhookSecretValue, onChangeValue: setWebhookSecretValue,
            configured: credMap[form.webhook_secret_ref.trim() || 'AGENT_STUDIO_WEBHOOK_SECRET']?.configured === true,
            onSaved: r => setCredMap(prev => ({ ...prev, [r]: { configured: true, writable: true } })),
            testIdPrefix: 'autopilot-webhook-inline-secret',
          }))) : null,
        h(Field, { label: t.autopilotTargetWorkspace, wide: true },
          h('select', { className: 'as-input', value: form.target_env_id, 'data-testid': 'autopilot-target-env', onChange: e => set('target_env_id', e.target.value) },
            h('option', { value: '' }, t.autopilotTargetNone),
            ...readyWorkspaces.map(w => h('option', { key: w.workspace_id, value: w.workspace_id }, `${w.kind === 'sandbox' ? '🔒 ' : '📁 '}${w.name} (${w.remote_root})`)))),
        hostRoMismatch ? h('div', { className: 'as-note', 'data-tone': 'warn', 'data-testid': 'autopilot-host-ro-warn' },
          t.apHostRoWarn ?? 'Read-only :ro Verifier requires a Docker --network none sandbox workspace.') : null,
        form.template_kind !== 'verifier_only' ? h('div', { className: 'as-grid-2' },
          h(Field, { label: t.autopilotCoderBackend },
            h('select', { className: 'as-input', value: form.coder_backend, 'data-testid': 'autopilot-coder-backend', onChange: e => set('coder_backend', e.target.value) },
              ...backendChoices.map(b => h('option', { key: b, value: b }, b)))),
          h(Field, { label: t.autopilotCoderPrompt },
            h(TextInput, { value: form.coder_prompt, onChange: v => set('coder_prompt', v), placeholder: t.apCoderPromptPh ?? 'Run tests and fix regressions', testId: 'autopilot-coder-prompt' })),
          h(Field, { label: t.apPlaybookId ?? 'Layer 2 Playbook (optional)', wide: true },
            h('select', { className: 'as-input', value: form.playbook_id, 'data-testid': 'autopilot-playbook-id', onChange: e => set('playbook_id', e.target.value) },
              h('option', { value: '' }, t.apPlaybookDirectOpt ?? 'Direct Coder → Verifier (no playbook)'),
              ...(form.playbook_id && !playbooks.some(pb => pb.playbook_id === form.playbook_id)
                ? [h('option', { key: form.playbook_id, value: form.playbook_id }, form.playbook_id)]
                : []),
              ...playbooks.map(pb => h('option', { key: pb.playbook_id, value: pb.playbook_id }, `${pb.name} (${pb.playbook_id})`))))) : null,
        form.template_kind !== 'single_sandbox' ? h('div', { className: 'as-grid-2' },
          h(Field, { label: t.autopilotVerifierBackend },
            h('select', { className: 'as-input', value: form.verifier_backend, 'data-testid': 'autopilot-verifier-backend', onChange: e => set('verifier_backend', e.target.value) },
              ...backendChoices.map(b => h('option', { key: b, value: b }, b)))),
          h(Field, { label: t.autopilotVerifierPrompt },
            h(TextInput, { value: form.verifier_prompt, onChange: v => set('verifier_prompt', v), placeholder: t.apVerifierPromptPh ?? 'Verify diff read-only', testId: 'autopilot-verifier-prompt' }))) : null,
        h('div', { className: 'as-grid-2' },
          h(Field, { label: t.autopilotApprovalTimeout },
            h(TextInput, { value: form.approval_timeout_sec, onChange: v => set('approval_timeout_sec', v), testId: 'autopilot-timeout' })),
          h(Field, { label: t.autopilotApprovalPolicy },
            h('select', { className: 'as-input', value: form.approval_on_timeout, 'data-testid': 'autopilot-policy', onChange: e => set('approval_on_timeout', e.target.value) },
              h('option', { value: 'deny' }, t.autopilotPolicyDeny),
              h('option', { value: 'interrupt' }, t.autopilotPolicyInterrupt)))),
        h('div', { className: 'as-grid-2' },
          h(Field, { label: t.autopilotDailyCap },
            h(TextInput, { value: form.daily_run_cap, onChange: v => set('daily_run_cap', v), testId: 'autopilot-daily-cap' })),
          h(Field, { label: t.autopilotMaxConc },
            h(TextInput, { value: form.max_concurrent_runs, onChange: v => set('max_concurrent_runs', v), testId: 'autopilot-max-conc' }))),
        !canSave ? h('div', { className: 'as-muted as-wide', style: { fontSize: '12px' }, role: 'status', 'data-testid': 'autopilot-form-missing' },
          !form.name.trim() ? (t.apMissingName ?? 'Enter a rule name to save.')
            : form.trigger_kind === 'cron' && !form.schedule_expr.trim() ? (t.apMissingSchedule ?? 'Enter a 5-field cron schedule.')
            : !webhookRefOk ? (effWebhookRef ? (t.secretRefRuleHint ?? 'Credential ref must match AGENT_STUDIO_*.') : (t.apMissingWebhookSecret ?? 'Webhook rules require a signing secret ref.'))
            : (t.apInvalidNumbers ?? 'Check bounds: timeout 30–3600s, daily cap 1–50, concurrency 1–3.')) : null,
        h('div', { className: 'as-actions as-wide' },
          h(Button, { label: t.save, variant: 'primary', submit: true, disabled: busy !== null || !canSave, testId: 'autopilot-save' }))));
  }

  return function AutopilotTab({ t, data, run, busy, intent, consumeIntent, eventTick = 0 }) {
    const [subView, setSubView] = useState(() => (intent?.view === 'workflows' ? 'workflows' : 'rules'));
    const [rules, setRules] = useState([]);
    const [runs, setRuns] = useState([]);
    const [playbooks, setPlaybooks] = useState([]);
    const [loaded, setLoaded] = useState(false);
    const [localError, setLocalError] = useState(null);
    const [notice, setNotice] = useState(null);
    const [editing, setEditing] = useState(null); // null | 'new' | rule object
    const [copiedId, setCopiedId] = useState(null);
    const [confirmRemoveId, setConfirmRemoveId] = useState(null);
    const [logOpenId, setLogOpenId] = useState(null);
    const [logById, setLogById] = useState({});
    const alive = useRef(true);
    const seqRef = useRef(0);
    const ctrlRef = useRef(null);
    const lastTickRef = useRef(eventTick);

    const refresh = useCallback(async () => {
      ctrlRef.current?.abort();
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      ctrlRef.current = ctrl;
      const seq = ++seqRef.current;
      try {
        const [rList, runList, pbRes] = await Promise.all([
          call('autopilot.list', {}, { signal: ctrl?.signal ?? null }),
          call('autopilot.runs', { limit: 30 }, { signal: ctrl?.signal ?? null }),
          call('playbook.list', {}, { signal: ctrl?.signal ?? null }).catch(() => ({ playbooks: [] })),
        ]);
        if (alive.current && seqRef.current === seq) {
          setRules(Array.isArray(rList) ? rList : []);
          setRuns(Array.isArray(runList) ? runList : []);
          setPlaybooks(Array.isArray(pbRes?.playbooks) ? pbRes.playbooks : []);
          setLoaded(true);
          setLocalError(null);
        }
      } catch (err) {
        if (alive.current && seqRef.current === seq && err?.code !== 'aborted') {
          setLoaded(true);
          setLocalError(err);
        }
      }
    }, []);

    useEffect(() => {
      alive.current = true;
      refresh();
      return () => { alive.current = false; ctrlRef.current?.abort(); };
    }, [refresh]);

    useEffect(() => {
      if (!intent) return;
      if (intent.view === 'workflows' || intent.view === 'rules') setSubView(intent.view);
      consumeIntent?.();
    }, [intent]);

    useEffect(() => {
      if (subView !== 'rules' || eventTick === lastTickRef.current) return undefined;
      lastTickRef.current = eventTick;
      if (!eventTick || eventTick === '0:0:0' || eventTick === '0:0:0:0') return undefined;
      const timer = setTimeout(() => { void refresh(); }, 200);
      timer.unref?.();
      return () => clearTimeout(timer);
    }, [eventTick, refresh, subView]);

    const toggleRunLog = async item => {
      const id = item.ap_run_id;
      if (logOpenId === id) { setLogOpenId(null); return; }
      setLogOpenId(id);
      const runIds = [item.coder_run_id, item.verifier_run_id].filter(Boolean);
      if (runIds.length === 0) return;
      setLogById(prev => ({ ...prev, [id]: { loading: true, lines: [] } }));
      try {
        const blocks = await Promise.all(runIds.map(async rid => {
          const res = await call('agent.replay', { run_id: rid, after_seq: 0, limit: 80 });
          const evs = Array.isArray(res?.events) ? res.events : [];
          const txt = evs.map(e => {
            const d = e?.data ?? {};
            const body = d.text ?? d.delta ?? d.message ?? d.command ?? d.summary ?? (e.kind === 'exited' ? `exit=${d.exit_code ?? 0}` : '');
            return body ? `[${e.kind}] ${String(body).slice(0, 260)}` : '';
          }).filter(Boolean).join('\n');
          return `=== ${rid} ===\n${txt || (t.apLogNoEvents ?? '(no events)')}`;
        }));
        if (alive.current) setLogById(prev => ({ ...prev, [id]: { loading: false, text: blocks.join('\n\n') } }));
      } catch (err) {
        if (alive.current) setLogById(prev => ({ ...prev, [id]: { loading: false, text: err?.message || String(err) } }));
      }
    };

    const copyUrl = async (id, path) => {
      const full = apOriginUrl(path);
      let ok = false;
      if (typeof globalThis.navigator?.clipboard?.writeText === 'function') {
        try { await globalThis.navigator.clipboard.writeText(full); ok = true; } catch (err) { void err; }
      }
      if (!ok && globalThis.document?.createElement && globalThis.document?.body) {
        const ta = globalThis.document.createElement('textarea');
        ta.value = full; ta.style.cssText = 'position:fixed;left:-9999px;opacity:0';
        globalThis.document.body.appendChild(ta);
        try { ta.select(); ok = Boolean(globalThis.document.execCommand?.('copy')); } catch (err) { void err; } finally { globalThis.document.body.removeChild(ta); }
      }
      if (ok) { setCopiedId(id); setTimeout(() => { if (alive.current) setCopiedId(c => (c === id ? null : c)); }, 1500); }
      else { setNotice(`${t.copyManually} (${full})`); }
    };

    const wsName = id => data.workspaces?.find(w => w.workspace_id === id)?.name ?? id;
    const ruleName = id => rules.find(r => r.rule_id === id)?.name ?? '';

    const subSwitch = h('div', { className: 'as-seg' },
      h(Button, { label: `🔁 ${t.apSubRules ?? t.autopilot}`, small: true, pressed: subView === 'rules', onClick: () => setSubView('rules'), testId: 'ap-sub-rules' }),
      h(Button, { label: `🧩 ${t.apSubWorkflows ?? 'Playbooks & Workflows'}`, small: true, pressed: subView === 'workflows', onClick: () => setSubView('workflows'), testId: 'ap-sub-workflows' }));
    if (subView === 'workflows') {
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' }, 'data-testid': 'autopilot-tab' },
        subSwitch, h(WorkflowsPanel, { t, workspaces: data?.workspaces ?? [], run, busy, eventTick }));
    }

    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' }, 'data-testid': 'autopilot-tab' },
      subSwitch,
      h(SectionHead, { title: t.autopilot, count: rules.length },
        h(Button, { label: t.refresh, small: true, variant: 'ghost', disabled: busy !== null, onClick: refresh, testId: 'autopilot-refresh' }),
        h(Button, { label: t.autopilotNewRule, small: true, variant: 'primary', disabled: busy !== null, onClick: () => setEditing('new'), testId: 'autopilot-new' })),
      h('div', { className: 'as-muted' }, t.autopilotHint),
      localError ? h(Problem, { t, error: localError, testId: 'autopilot-error', className: 'as-banner' }) : null,
      notice ? h('div', { className: 'as-note', role: 'status', style: { display: 'flex', alignItems: 'center', gap: '6px' }, 'data-testid': 'autopilot-notice' },
        h('span', { className: 'as-grow' }, notice),
        h(Button, { label: '×', small: true, variant: 'ghost', title: t.close ?? 'Dismiss', ariaLabel: t.close ?? 'Dismiss', onClick: () => setNotice(null), testId: 'autopilot-notice-dismiss' })) : null,
      editing ? h(AutopilotRuleForm, {
        key: editing === 'new' ? 'form:new' : `form:${editing.rule_id}`,
        t, workspaces: data.workspaces, profiles: data.profiles, playbooks, initial: editing === 'new' ? null : editing, busy,
        onCancel: () => setEditing(null),
        onSubmit: (payload, secrets = []) => run('autopilot-save', async () => {
          for (const s of secrets) if (s.ref && s.value) await call('credential.set', { ref: s.ref, value: s.value });
          const method = payload.rule_id ? 'autopilot.update' : 'autopilot.create';
          await call(method, payload);
          setEditing(null);
          await refresh();
        }),
      }) : null,
      loaded && rules.length === 0 && !editing ? h(Empty, { text: t.autopilotNoRules }) : null,
      ...rules.map(rule => {
        const isPaused = rule.state === 'paused';
        const confirming = confirmRemoveId === rule.rule_id;
        const webhookPath = `/agent-studio/webhooks/${rule.rule_id}`;
        return h('div', { key: rule.rule_id, className: 'as-card', 'data-testid': 'autopilot-rule-row', 'data-rule-id': rule.rule_id },
          h('div', { className: 'as-row' },
            h('strong', null, rule.name),
            h(Badge, { state: rule.state, label: t.apStates?.[rule.state] ?? rule.state }),
            h('span', { className: 'as-chip' }, t.apTriggers?.[rule.trigger_kind] ?? rule.trigger_kind),
            h('span', { className: 'as-chip' }, t.apTemplates?.[rule.template_kind] ?? rule.template_kind),
            rule.schedule_expr ? h('code', { className: 'as-mono' }, rule.schedule_expr) : null,
            rule.target_env_id ? h('span', { className: 'as-muted' }, wsName(rule.target_env_id)) : null,
            h('span', { className: 'as-grow' }),
            h(Button, {
              label: t.autopilotTriggerNow, small: true, variant: 'primary', disabled: busy !== null || isPaused,
              title: isPaused ? (t.apPausedTriggerTip ?? 'Rule is paused — resume it before triggering.') : undefined,
              testId: `autopilot-trigger-${rule.rule_id}`,
              onClick: () => run(`autopilot-trigger:${rule.rule_id}`, async () => {
                const res = await call('autopilot.trigger', { rule_id: rule.rule_id });
                setNotice(t.autopilotTriggered(res?.ap_run_id ?? rule.rule_id));
                await refresh();
              }),
            }),
            h(Button, {
              label: isPaused ? t.autopilotResume : t.autopilotPause, small: true, disabled: busy !== null,
              testId: `autopilot-toggle-${rule.rule_id}`,
              onClick: () => run(`autopilot-toggle:${rule.rule_id}`, async () => {
                await call(isPaused ? 'autopilot.resume' : 'autopilot.pause', { rule_id: rule.rule_id });
                await refresh();
              }),
            }),
            h(Button, { label: t.edit, small: true, variant: 'ghost', disabled: busy !== null, onClick: () => setEditing(rule), testId: `autopilot-edit-${rule.rule_id}` }),
            !confirming
              ? h(Button, { label: t.remove, small: true, variant: 'danger', disabled: busy !== null, testId: `autopilot-remove-${rule.rule_id}`, onClick: () => setConfirmRemoveId(rule.rule_id) })
              : h(React.Fragment, null,
                  h(Button, {
                    label: t.notifyConfirmRemoveBtn ?? 'Confirm remove', small: true, variant: 'danger', disabled: busy !== null,
                    testId: `autopilot-remove-confirm-${rule.rule_id}`,
                    onClick: () => { setConfirmRemoveId(null); return run(`autopilot-remove:${rule.rule_id}`, async () => { await call('autopilot.remove', { rule_id: rule.rule_id }); await refresh(); }); },
                  }),
                  h(Button, { label: t.cancel, small: true, variant: 'ghost', onClick: () => setConfirmRemoveId(null), testId: `autopilot-remove-cancel-${rule.rule_id}` }))),
          rule.trigger_kind === 'webhook' ? h('div', { className: 'as-row', style: { marginTop: '6px', gap: '8px', alignItems: 'center' } },
            h('span', { className: 'as-muted', style: { flex: 'none' } }, `${t.autopilotWebhookUrl}:`),
            h('code', { className: 'as-mono as-grow', style: { minWidth: '180px', wordBreak: 'break-all', fontSize: '12px' } }, apOriginUrl(webhookPath)),
            h(Button, { label: copiedId === rule.rule_id ? t.copied : t.autopilotCopyUrl, small: true, variant: 'ghost', onClick: () => copyUrl(rule.rule_id, webhookPath), testId: `autopilot-copy-wh-${rule.rule_id}` })) : null,
          rule.consecutive_failures > 0 ? h('div', { className: 'as-note', 'data-tone': 'warn', style: { marginTop: '6px' } },
            t.autopilotCircuitHint(rule.consecutive_failures)) : null);
      }),
      h(SectionHead, { title: t.autopilotRunsTitle, count: runs.length }),
      loaded && runs.length === 0 ? h(Empty, { text: t.autopilotNoRuns }) : null,
      ...runs.map(item => {
        const held = item.state === 'awaiting_human';
        const active = held || item.state === 'queued' || item.state === 'coding' || item.state === 'verifying';
        return h('div', { key: item.ap_run_id, className: 'as-card', 'data-testid': 'autopilot-run-row', 'data-ap-run-id': item.ap_run_id },
          h('div', { className: 'as-row' },
            h('code', { className: 'as-mono' }, item.ap_run_id),
            ruleName(item.rule_id) ? h('strong', { style: { fontSize: '12.5px' }, 'data-testid': `autopilot-run-rule-${item.ap_run_id}` }, ruleName(item.rule_id)) : null,
            h(Badge, { state: item.state, label: t.apStates?.[item.state] ?? item.state }),
            item.verdict ? h('span', { className: 'as-chip', 'data-tone': item.verdict === 'pass' ? 'ok' : item.verdict === 'fail' ? 'bad' : 'warn' }, t.verifierVerdicts?.[item.verdict] ?? item.verdict) : null,
            item.workflow_run_id ? h(Button, { label: `🧩 ${item.workflow_run_id.slice(0, 12)} ↗`, small: true, variant: 'ghost', testId: `autopilot-wf-link-${item.ap_run_id}`, onClick: () => setSubView('workflows') }) : null,
            h('span', { className: 'as-muted' }, `${t.apTriggers?.[item.trigger_kind] ?? item.trigger_kind} · ${item.trigger_key}`),
            h('span', { className: 'as-grow' }),
            held ? h(Button, {
              label: t.autopilotRelease, small: true, variant: 'primary', disabled: busy !== null,
              testId: `autopilot-release-${item.ap_run_id}`,
              onClick: () => run(`autopilot-release:${item.ap_run_id}`, async () => {
                await call('autopilot.trigger', { ap_run_id: item.ap_run_id });
                setNotice(t.autopilotReleased(item.ap_run_id));
                await refresh();
              }),
            }) : null,
            (item.coder_run_id || item.verifier_run_id) ? h(Button, {
              label: logOpenId === item.ap_run_id ? (t.runHideLogs ?? 'Hide') : `🔍 ${t.autopilotLogsBtn ?? 'Logs'}`,
              small: true, variant: 'ghost', onClick: () => void toggleRunLog(item), testId: `autopilot-log-${item.ap_run_id}`,
            }) : null,
            active ? h(Button, {
              label: t.autopilotCancelRun, small: true, variant: 'danger', disabled: busy !== null,
              testId: `autopilot-cancel-${item.ap_run_id}`,
              onClick: () => run(`autopilot-cancel:${item.ap_run_id}`, async () => {
                await call('autopilot.cancel_run', { ap_run_id: item.ap_run_id });
                await refresh();
              }),
            }) : null),
          item.summary ? h('div', { className: 'as-muted', style: { marginTop: '4px' } }, item.summary) : null,
          item.error_code ? h('div', { className: 'as-mono as-muted', style: { marginTop: '4px' } }, item.error_code) : null,
          logOpenId === item.ap_run_id ? h('pre', {
            className: 'as-ri-tool-out as-mono', style: { maxHeight: '200px', marginTop: '6px', whiteSpace: 'pre-wrap' },
            'data-testid': `autopilot-log-view-${item.ap_run_id}`,
          }, logById[item.ap_run_id]?.loading ? (t.loading ?? 'Loading…') : (logById[item.ap_run_id]?.text || '')) : null);
      }));
  };
}
