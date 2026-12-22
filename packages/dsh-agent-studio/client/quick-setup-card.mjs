// v1.0 1-Click AI Provider, API Key, Egress & Host Binding Quick Setup Card (Zero YAML/JSON).
// Shared by ProfilesTab and the in-session QuickModelSetupModal; top-level helpers use `qs` / `PB_` prefix.

export const PB_PROVIDERS = Object.freeze([
  { id: 'anthropic', route: 'anthropic', label: 'Anthropic (Claude)', api: 'anthropic-messages', baseURL: 'https://api.anthropic.com', apiKeyRef: 'AGENT_STUDIO_ANTHROPIC_KEY', models: ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5'] },
  { id: 'openai', route: 'openai', label: 'OpenAI (GPT / Codex)', api: 'openai-responses', baseURL: 'https://api.openai.com/v1', apiKeyRef: 'AGENT_STUDIO_OPENAI_KEY', models: ['gpt-5-codex', 'gpt-5', 'o3'] },
  { id: 'deepseek', route: 'deepseek', label: 'DeepSeek (OpenAI)', api: 'openai-completions', baseURL: 'https://api.deepseek.com', apiKeyRef: 'AGENT_STUDIO_DEEPSEEK_KEY', models: ['deepseek-chat', 'deepseek-reasoner'] },
  { id: 'deepseek-claude', route: 'deepseek-claude', label: 'DeepSeek (Claude 兼容)', api: 'anthropic-messages', baseURL: 'https://api.deepseek.com/anthropic', apiKeyRef: 'AGENT_STUDIO_DEEPSEEK_KEY', models: ['deepseek-chat', 'deepseek-reasoner'] },
  { id: 'gemini', route: 'gemini', label: 'Google Gemini', api: 'openai-completions', baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKeyRef: 'AGENT_STUDIO_GEMINI_KEY', models: ['gemini-2.5-pro', 'gemini-2.5-flash'] },
  { id: 'openrouter', route: 'openrouter', label: 'OpenRouter', api: 'openai-completions', baseURL: 'https://openrouter.ai/api/v1', apiKeyRef: 'AGENT_STUDIO_OPENROUTER_KEY', models: ['anthropic/claude-sonnet-4.6', 'openai/gpt-5', 'google/gemini-2.5-pro'] },
  { id: 'xai', route: 'xai', label: 'xAI (Grok)', api: 'openai-completions', baseURL: 'https://api.x.ai/v1', apiKeyRef: 'AGENT_STUDIO_XAI_KEY', models: ['grok-3', 'grok-3-mini'] },
  { id: 'moonshot', route: 'moonshot', label: 'Moonshot (Kimi)', api: 'openai-completions', baseURL: 'https://api.moonshot.cn/v1', apiKeyRef: 'AGENT_STUDIO_MOONSHOT_KEY', models: ['kimi-k2-0711-preview', 'moonshot-v1-128k'] },
]);

export function createQuickSetupCard({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState } = React;

  return function QuickSetupCard({ t, hosts = [], profiles = [], defaultHostId = '', onDone, compact = false }) {
    const first = PB_PROVIDERS[0];
    const [presetId, setPresetId] = useState(first.id);
    const [route, setRoute] = useState(first.route);
    const [api, setApi] = useState(first.api);
    const [baseURL, setBaseURL] = useState(first.baseURL);
    const [apiKeyRef, setApiKeyRef] = useState(first.apiKeyRef);
    const [apiKey, setApiKey] = useState('');
    const [modelsText, setModelsText] = useState(first.models.join(', '));
    const [defaultModel, setDefaultModel] = useState(first.models[0]);
    const [effort, setEffort] = useState('high');
    const [devEgress, setDevEgress] = useState(true);
    const [profileName] = useState(profiles[0]?.name ?? 'default');
    const [bindMode, setBindMode] = useState(defaultHostId ? 'explicit' : 'all');
    const [busy, setBusy] = useState(null);
    const [probe, setProbe] = useState(null);
    const [notice, setNotice] = useState(null);
    const [error, setError] = useState(null);

    const pickPreset = p => {
      setPresetId(p.id); setRoute(p.route); setApi(p.api); setBaseURL(p.baseURL);
      setApiKeyRef(p.apiKeyRef); setModelsText(p.models.join(', ')); setDefaultModel(p.models[0] ?? '');
      setProbe(null); setError(null);
    };

    const parsedModels = modelsText.split(',').map(s => s.trim()).filter(Boolean);

    const runProbe = async () => {
      if (busy) return;
      setBusy('probe'); setError(null); setProbe(null);
      try {
        if (apiKey.trim()) await call('credential.set', { ref: apiKeyRef.trim(), value: apiKey.trim() });
        const res = await call('profile.test_provider', { api, baseURL: baseURL.trim(), apiKeyRef: apiKeyRef.trim() });
        setProbe(res);
        if (res?.discovered_models?.length > 0 && parsedModels.length === 0) {
          const sample = res.discovered_models.slice(0, 6);
          setModelsText(sample.join(', '));
          setDefaultModel(sample[0]);
        }
      } catch (err) {
        setError(err);
      } finally {
        setBusy(null);
      }
    };

    const submit = async ev => {
      ev?.preventDefault?.();
      if (busy || !baseURL.trim() || parsedModels.length === 0) return;
      setBusy('save'); setError(null); setNotice(null);
      try {
        const res = await call('profile.quick_setup', {
          profile_name: profileName.trim() || 'default',
          ...(PB_PROVIDERS.some(p => p.id === presetId) ? { preset_id: presetId } : {}),
          route: route.trim() || 'primary',
          api,
          baseURL: baseURL.trim(),
          apiKeyRef: apiKeyRef.trim(),
          ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
          models: parsedModels,
          default_model: defaultModel.trim() || parsedModels[0],
          ...(effort ? { reasoning_effort: effort } : {}),
          auto_egress: true,
          dev_egress: devEgress,
          bind_mode: defaultHostId && bindMode === 'explicit' ? 'explicit' : bindMode,
          ...(defaultHostId && bindMode === 'explicit' ? { bind_host_ids: [defaultHostId] } : {}),
        });
        setApiKey('');
        const syncedCount = res?.bound_host_ids?.length ?? 0;
        setNotice(t.quickSetupDone ? t.quickSetupDone(res?.profile?.name ?? profileName, syncedCount) : `Saved and synced ${syncedCount} host(s).`);
        await onDone?.(res);
      } catch (err) {
        setError(err);
      } finally {
        setBusy(null);
      }
    };

    return h('form', { className: 'as-card as-wizard-card', 'data-testid': 'quick-setup-card', onSubmit: submit },
      h('div', { className: 'as-head' },
        h('strong', { className: 'as-title as-grow' }, `⚡ ${t.quickSetupTitle ?? 'Quick AI Provider & Host Setup'}`),
        h('span', { className: 'as-chip', 'data-tone': 'ok' }, 'Zero YAML / JSON')),
      !compact ? h('div', { className: 'as-muted' }, t.quickSetupHint) : null,
      h('div', { className: 'as-chips', role: 'group', 'aria-label': t.quickSetupProvider ?? 'Provider' },
        ...PB_PROVIDERS.map(p => h(Button, {
          key: p.id, label: p.label, small: true, pressed: presetId === p.id,
          onClick: () => pickPreset(p), testId: `quick-preset-${p.id}`,
        })),
        h(Button, {
          label: '+ Custom', small: true, pressed: presetId === 'custom',
          onClick: () => { setPresetId('custom'); setRoute('custom'); setBaseURL('https://'); setApiKeyRef('AGENT_STUDIO_CUSTOM_KEY'); },
          testId: 'quick-preset-custom',
        })),
      h('div', { className: 'as-grid-2' },
        h('label', { className: 'as-field' },
          h('span', { className: 'as-label' }, t.quickSetupBaseUrl ?? 'API Base URL'),
          h('input', { className: 'as-input as-mono', value: baseURL, onChange: e => setBaseURL(e.target.value), 'data-testid': 'quick-base-url' })),
        h('label', { className: 'as-field' },
          h('span', { className: 'as-label' }, `${t.quickSetupApiKey ?? 'API Key'} (${apiKeyRef})`),
          h('input', { type: 'password', className: 'as-input', value: apiKey, placeholder: 'sk-… / Bearer token', autoComplete: 'new-password', onChange: e => setApiKey(e.target.value), 'data-testid': 'quick-api-key' }))),
      h('div', { className: 'as-grid-2' },
        h('label', { className: 'as-field' },
          h('span', { className: 'as-label' }, t.quickSetupModels ?? 'Models (comma-separated)'),
          h('input', { className: 'as-input as-mono', value: modelsText, onChange: e => { setModelsText(e.target.value); if (!defaultModel) setDefaultModel(e.target.value.split(',')[0]?.trim() ?? ''); }, 'data-testid': 'quick-models' })),
        h('div', { className: 'as-grid-2' },
          h('label', { className: 'as-field' },
            h('span', { className: 'as-label' }, t.quickSetupDefaultModel ?? 'Default model'),
            h('select', { className: 'as-input as-mono', value: defaultModel, onChange: e => setDefaultModel(e.target.value), 'data-testid': 'quick-default-model' },
              ...parsedModels.map(m => h('option', { key: m, value: m }, m)))),
          h('label', { className: 'as-field' },
            h('span', { className: 'as-label' }, t.quickSetupEffort ?? 'Thinking Level'),
            h('select', { className: 'as-input', value: effort, onChange: e => setEffort(e.target.value), 'data-testid': 'quick-effort' },
              h('option', { value: '' }, 'Default'),
              h('option', { value: 'low' }, 'Low'),
              h('option', { value: 'medium' }, 'Medium'),
              h('option', { value: 'high' }, 'High'))))),
      presetId === 'custom' ? h('div', { className: 'as-grid-2' },
        h('label', { className: 'as-field' },
          h('span', { className: 'as-label' }, 'Protocol'),
          h('select', { className: 'as-input', value: api, onChange: e => setApi(e.target.value), 'data-testid': 'quick-protocol' },
            h('option', { value: 'openai-completions' }, 'OpenAI Chat Completions'),
            h('option', { value: 'openai-responses' }, 'OpenAI Responses (Codex)'),
            h('option', { value: 'anthropic-messages' }, 'Anthropic Messages (Claude Code)'))),
        h('label', { className: 'as-field' },
          h('span', { className: 'as-label' }, 'CredentialRef'),
          h('input', { className: 'as-input as-mono', value: apiKeyRef, onChange: e => setApiKeyRef(e.target.value.toUpperCase()), 'data-testid': 'quick-key-ref' }))) : null,
      probe ? h('div', { className: 'as-note', 'data-tone': probe.ok ? 'ok' : 'warn', 'data-testid': 'quick-probe-result' },
        h('div', null, probe.ok ? `✓ HTTP ${probe.status} (${probe.latency_ms} ms)` : `⚠ ${probe.error || `HTTP ${probe.status}`} (${probe.latency_ms} ms)`),
        probe.discovered_models?.length > 0 ? h('div', { className: 'as-chips', style: { marginTop: '6px' } },
          ...probe.discovered_models.slice(0, 14).map(m => h(Button, {
            key: m, label: parsedModels.includes(m) ? `✓ ${m}` : `+ ${m}`, small: true, variant: 'ghost',
            onClick: () => {
              const next = parsedModels.includes(m) ? parsedModels.filter(x => x !== m) : [...parsedModels, m];
              if (next.length > 0) { setModelsText(next.join(', ')); if (!next.includes(defaultModel)) setDefaultModel(next[0]); }
            },
          }))) : null) : null,
      error ? h(Problem, { t, error, testId: 'quick-setup-error' }) : null,
      notice ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', 'data-testid': 'quick-setup-notice' }, notice) : null,
      h('div', { className: 'as-head' },
        h('label', { className: 'as-muted', style: { display: 'inline-flex', gap: '6px', alignItems: 'center' } },
          h('input', { type: 'checkbox', checked: devEgress, onChange: e => setDevEgress(e.target.checked), 'data-testid': 'quick-dev-egress' }),
          t.quickSetupDevEgress ?? 'Allow dev registries (GitHub/npm/PyPI/Go)'),
        hosts.length > 0 ? h('select', { className: 'as-input', style: { width: 'auto' }, value: bindMode, onChange: e => setBindMode(e.target.value), 'data-testid': 'quick-bind-mode' },
          defaultHostId ? h('option', { value: 'explicit' }, `${hosts.find(x => x.host_id === defaultHostId)?.name ?? defaultHostId}`) : null,
          h('option', { value: 'all' }, t.quickSetupBindAll ?? 'Bind all hosts'),
          h('option', { value: 'unbound' }, t.quickSetupBindUnbound ?? 'Bind unbound hosts')) : null,
        h('span', { className: 'as-grow' }),
        h(Button, { label: busy === 'probe' ? (t.quickSetupTesting ?? 'Testing…') : (t.quickSetupTestBtn ?? 'Test & fetch models'), small: true, disabled: Boolean(busy) || !baseURL.trim(), onClick: runProbe, testId: 'quick-test-btn' }),
        h(Button, { label: busy === 'save' ? (t.loading ?? 'Saving…') : (t.quickSetupSubmit ?? 'Save & sync hosts'), variant: 'primary', submit: true, disabled: Boolean(busy) || !baseURL.trim() || parsedModels.length === 0, testId: 'quick-save-btn' })));
  };
}
