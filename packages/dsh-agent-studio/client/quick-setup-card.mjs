// v1.2 Clean Zero-Overlap AI Model Setup Card: writes directly to DSH Single Source of Truth (`dsh.models.upsert`)
// or host Profile (`profile.quick_setup`), with aligned 2-column layout, visual model tags, and live endpoint probe.
import { SI_REF_RE, siFetchCredentialStatus } from './secret-input.mjs';

export const PB_PROVIDERS = Object.freeze([
  { id: 'anthropic', route: 'anthropic', label: 'Anthropic (Claude)', api: 'anthropic-messages', baseURL: 'https://api.anthropic.com', apiKeyRef: 'AGENT_STUDIO_ANTHROPIC_KEY', dshKeyEnv: 'ANTHROPIC_API_KEY', models: ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5'] },
  { id: 'openai', route: 'openai', label: 'OpenAI (GPT / Codex)', api: 'openai-responses', baseURL: 'https://api.openai.com/v1', apiKeyRef: 'AGENT_STUDIO_OPENAI_KEY', dshKeyEnv: 'OPENAI_API_KEY', models: ['gpt-5-codex', 'gpt-5', 'o3'] },
  { id: 'deepseek', route: 'deepseek', label: 'DeepSeek (OpenAI)', api: 'openai-completions', baseURL: 'https://api.deepseek.com', apiKeyRef: 'AGENT_STUDIO_DEEPSEEK_KEY', dshKeyEnv: 'DEEPSEEK_API_KEY', models: ['deepseek-chat', 'deepseek-reasoner'] },
  { id: 'deepseek-claude', route: 'deepseek-claude', label: 'DeepSeek (Claude 兼容)', labelEn: 'DeepSeek (Anthropic)', api: 'anthropic-messages', baseURL: 'https://api.deepseek.com/anthropic', apiKeyRef: 'AGENT_STUDIO_DEEPSEEK_KEY', dshKeyEnv: 'DEEPSEEK_API_KEY', models: ['deepseek-chat', 'deepseek-reasoner'] },
  { id: 'gemini', route: 'gemini', label: 'Google Gemini', api: 'google-generative-ai', baseURL: 'https://generativelanguage.googleapis.com/v1beta', apiKeyRef: 'AGENT_STUDIO_GEMINI_KEY', dshKeyEnv: 'GEMINI_API_KEY', models: ['gemini-2.5-pro', 'gemini-2.5-flash'] },
  { id: 'openrouter', route: 'openrouter', label: 'OpenRouter', api: 'openai-completions', baseURL: 'https://openrouter.ai/api/v1', apiKeyRef: 'AGENT_STUDIO_OPENROUTER_KEY', dshKeyEnv: 'OPENROUTER_API_KEY', models: ['anthropic/claude-sonnet-4.6', 'openai/gpt-5', 'google/gemini-2.5-pro'] },
  { id: 'xai', route: 'xai', label: 'xAI (Grok)', api: 'openai-completions', baseURL: 'https://api.x.ai/v1', apiKeyRef: 'AGENT_STUDIO_XAI_KEY', dshKeyEnv: 'XAI_API_KEY', models: ['grok-3', 'grok-3-mini'] },
  { id: 'moonshot', route: 'moonshot', label: 'Moonshot (Kimi)', api: 'openai-completions', baseURL: 'https://api.moonshot.cn/v1', apiKeyRef: 'AGENT_STUDIO_MOONSHOT_KEY', dshKeyEnv: 'MOONSHOT_API_KEY', models: ['kimi-k2-0711-preview', 'moonshot-v1-128k'] },
  { id: 'local-lan', route: 'local-lan', label: 'Local / LAN (Ollama · vLLM)', api: 'openai-completions', baseURL: 'http://192.168.1.10:11434/v1', apiKeyRef: '', dshKeyEnv: '', allowPrivateGateway: true, models: ['qwen2.5-coder:32b', 'deepseek-r1:32b'] },
]);

function qsLooksPrivateUrl(raw) {
  try {
    const u = new URL(String(raw ?? '').trim());
    if (u.protocol === 'http:') return true;
    const h = u.hostname.toLowerCase();
    return /^10(?:\.\d{1,3}){3}$/.test(h) || /^192\.168(?:\.\d{1,3}){2}$/.test(h) || /^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(h);
  } catch (err) {
    void err;
    return false;
  }
}

export function createQuickSetupCard({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect = () => {}, useRef = init => ({ current: init }) } = React;

  return function QuickSetupCard({ t, hosts = [], profiles = [], defaultHostId = '', onDone, compact = false, defaultTargetMode = 'auto', initialProvider = null }) {
    const first = PB_PROVIDERS[0];
    const matchedInit = initialProvider ? (PB_PROVIDERS.find(p => p.route === initialProvider.route) ?? null) : null;
    const initModels = initialProvider && Array.isArray(initialProvider.models) && initialProvider.models.length > 0
      ? initialProvider.models.map(m => (typeof m === 'string' ? m : m?.id ?? '')).filter(Boolean)
      : (matchedInit?.models ?? first.models);
    const [presetId, setPresetId] = useState(initialProvider ? (matchedInit?.id ?? 'custom') : first.id);
    const [route, setRoute] = useState(initialProvider?.route ?? first.route);
    const [api, setApi] = useState(initialProvider?.api ?? first.api);
    const [baseURL, setBaseURL] = useState(initialProvider?.baseURL ?? first.baseURL);
    const [apiKeyRef, setApiKeyRef] = useState(initialProvider?.apiKeyEnv ?? initialProvider?.apiKeyRef ?? first.apiKeyRef);
    const [apiKey, setApiKey] = useState('');
    const [allowPrivate, setAllowPrivate] = useState(() => qsLooksPrivateUrl(initialProvider?.baseURL ?? first.baseURL));
    const [modelsText, setModelsText] = useState(initModels.join(', '));
    const [newModelDraft, setNewModelDraft] = useState('');
    const [defaultModel, setDefaultModel] = useState(initModels[0] ?? '');
    const [effort, setEffort] = useState('high');
    const [devEgress, setDevEgress] = useState(true);
    const targetHost = (defaultHostId ? hosts.find(x => x?.host_id === defaultHostId) : null) ?? hosts.find(x => x?.state === 'ready') ?? hosts[0] ?? null;
    const boundProfile = targetHost?.profile_id ? (profiles.find(p => p?.profile_id === targetHost.profile_id) ?? null) : null;
    const defaultProfName = boundProfile?.name ?? profiles[0]?.name ?? '';
    const [saveTarget, setSaveTarget] = useState(defaultTargetMode === 'dsh' ? 'dsh' : 'profile');
    const [dshWritable, setDshWritable] = useState(defaultTargetMode === 'dsh');
    const [dshProviders, setDshProviders] = useState([]);
    const [profileSelect, setProfileSelect] = useState(() => (defaultProfName || '__new__'));
    const [newProfileName, setNewProfileName] = useState(() => (defaultProfName ? '' : 'default'));
    const profileTouched = useRef(false);
    const [gitHostsText, setGitHostsText] = useState('');
    const [gitToken, setGitToken] = useState('');
    const [sandboxImage, setSandboxImage] = useState(() => String(boundProfile?.content?.sandbox_spec?.image ?? '').trim());
    const [localImages, setLocalImages] = useState([]);
    const [prebuiltImages, setPrebuiltImages] = useState([]);
    const [imagesBusy, setImagesBusy] = useState(false);
    const [pullingImage, setPullingImage] = useState('');
    const detectImages = async () => {
      if (imagesBusy || !targetHost?.host_id || !targetHost.docker_ready) return;
      setImagesBusy(true);
      try {
        const res = await call('host.docker.images', { host_id: targetHost.host_id });
        if (Array.isArray(res?.images)) setLocalImages(res.images);
        if (Array.isArray(res?.prebuilt)) setPrebuiltImages(res.prebuilt);
      } catch (err) { void err; } finally { setImagesBusy(false); }
    };
    const pullPrebuiltImage = async imageRef => {
      if (pullingImage || !targetHost?.host_id || !targetHost.docker_ready) return;
      setPullingImage(imageRef); setError(null);
      try {
        const res = await call('host.docker.pull', { host_id: targetHost.host_id, image: imageRef });
        if (Array.isArray(res?.images)) setLocalImages(res.images);
        if (Array.isArray(res?.prebuilt)) setPrebuiltImages(res.prebuilt);
        setSandboxImage(imageRef);
      } catch (err) { setError(err); } finally { setPullingImage(''); }
    };
    const [bindMode, setBindMode] = useState(defaultHostId ? 'explicit' : 'all');
    const [credStatus, setCredStatus] = useState({});
    const [busy, setBusy] = useState(null);
    const [probe, setProbe] = useState(null);
    const [notice, setNotice] = useState(null);
    const [error, setError] = useState(null);

    const targetProfileName = profileSelect === '__new__'
      ? (newProfileName.trim() || 'default')
      : (profileSelect || defaultProfName || 'default');
    const selectedProfileObj = profiles.find(p => p?.name === targetProfileName) ?? boundProfile ?? null;

    useEffect(() => {
      if (!profileTouched.current && defaultProfName && (profileSelect === '__new__' || (boundProfile && profileSelect !== boundProfile.name))) {
        setProfileSelect(defaultProfName);
      }
      if (!sandboxImage && boundProfile?.content?.sandbox_spec?.image) {
        setSandboxImage(String(boundProfile.content.sandbox_spec.image).trim());
      }
    }, [profiles.length, boundProfile?.profile_id]);

    const activePreset = PB_PROVIDERS.find(p => p.id === presetId) ?? null;
    const dshKeyRef = (initialProvider && route.trim() === initialProvider.route && initialProvider.apiKeyEnv)
      ? initialProvider.apiKeyEnv
      : (activePreset?.dshKeyEnv ?? (route.trim() ? `${route.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY` : ''));
    const effectiveKeyRef = (saveTarget === 'dsh' && dshWritable) ? dshKeyRef : apiKeyRef.trim();

    useEffect(() => {
      if (defaultTargetMode === 'profile') return undefined;
      let alive = true;
      void call('dsh.models.list', { refresh: false }).then(res => {
        if (!alive) return;
        const canWrite = Boolean(res?.dsh_settings_writable);
        setDshWritable(canWrite);
        if (Array.isArray(res?.providers)) setDshProviders(res.providers);
        if (defaultTargetMode !== 'profile' && canWrite) setSaveTarget('dsh');
      }).catch(err => { void err; });
      return () => { alive = false; };
    }, [defaultTargetMode]);

    useEffect(() => {
      let alive = true;
      const refs = [effectiveKeyRef, 'AGENT_STUDIO_GIT_TOKEN'].filter(r => SI_REF_RE.test(String(r ?? '').trim()));
      if (refs.length === 0) return () => { alive = false; };
      void siFetchCredentialStatus(call, refs).then(map => {
        if (alive) setCredStatus(prev => ({ ...prev, ...map }));
      });
      return () => { alive = false; };
    }, [effectiveKeyRef]);

    const pickPreset = p => {
      setPresetId(p.id); setRoute(p.route); setApi(p.api); setBaseURL(p.baseURL);
      setApiKeyRef(p.apiKeyRef ?? ''); setAllowPrivate(Boolean(p.allowPrivateGateway));
      setModelsText(p.models.join(', ')); setDefaultModel(p.models[0] ?? '');
      setProbe(null); setError(null);
    };

    const parsedModels = [...new Set(modelsText.split(',').map(s => s.trim()).filter(Boolean))];
    const setModelsList = next => {
      const clean = [...new Set(next.map(s => s.trim()).filter(Boolean))];
      setModelsText(clean.join(', '));
      if (clean.length > 0 && !clean.includes(defaultModel)) setDefaultModel(clean[0]);
    };
    const addModelChip = () => {
      const m = newModelDraft.trim();
      if (!m) return;
      setModelsList([...parsedModels, m]);
      setNewModelDraft('');
    };

    const cleanRef = effectiveKeyRef;
    const matchedDshProv = (saveTarget === 'dsh' && dshWritable)
      ? dshProviders.find(p => p?.route === route.trim() || (cleanRef && p?.apiKeyEnv === cleanRef))
      : null;
    const apiKeyConfigured = (cleanRef && credStatus[cleanRef]?.configured === true)
      || Boolean(matchedDshProv?.configured === true)
      || Boolean(initialProvider && route.trim() === initialProvider.route && initialProvider.configured === true);
    const gitTokenConfigured = credStatus.AGENT_STUDIO_GIT_TOKEN?.configured === true;
    const isCustomOrLan = presetId === 'custom' || presetId === 'local-lan';

    const onChangeUrl = nextUrl => {
      setBaseURL(nextUrl);
      if (qsLooksPrivateUrl(nextUrl)) setAllowPrivate(true);
    };

    const runProbe = async () => {
      if (busy) return;
      setBusy('probe'); setError(null); setProbe(null);
      try {
        const isDshMode = saveTarget === 'dsh' && dshWritable;
        let probeArgs;
        if (isDshMode) {
          probeArgs = {
            api, baseURL: baseURL.trim(),
            ...(route.trim() ? { route: route.trim() } : {}),
            ...(cleanRef ? { dsh_api_key_env: cleanRef } : {}),
            ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
            ...(allowPrivate ? { allow_private_gateway: true } : {}),
          };
        } else {
          const effRef = cleanRef || (apiKey.trim()
            ? `AGENT_STUDIO_${(route.trim() || 'LOCAL').toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_KEY`
            : '');
          if (apiKey.trim() && effRef && SI_REF_RE.test(effRef)) {
            if (!apiKeyRef.trim()) setApiKeyRef(effRef);
            await call('credential.set', { ref: effRef, value: apiKey.trim() });
            setCredStatus(prev => ({ ...prev, [effRef]: { configured: true, writable: true } }));
          }
          probeArgs = {
            api, baseURL: baseURL.trim(),
            ...(effRef && SI_REF_RE.test(effRef) ? { apiKeyRef: effRef } : {}),
            ...(apiKey.trim() && (!effRef || !SI_REF_RE.test(effRef)) ? { api_key: apiKey.trim() } : {}),
            ...(allowPrivate ? { allow_private_gateway: true } : {}),
          };
        }
        const res = await call('profile.test_provider', probeArgs);
        setProbe(res);
        const presetDefaults = activePreset?.models ?? [];
        const isUneditedPreset = parsedModels.length === 0
          || (presetDefaults.length === parsedModels.length && parsedModels.every((m, i) => m === presetDefaults[i]));
        if (res?.discovered_models?.length > 0 && isUneditedPreset) {
          setModelsList(res.discovered_models.slice(0, 6));
        }
      } catch (err) {
        setError(err);
      } finally {
        setBusy(null);
      }
    };

    const submit = async ev => {
      ev?.preventDefault?.();
      const draftModel = newModelDraft.trim();
      const finalModels = draftModel ? [...new Set([...parsedModels, draftModel])] : parsedModels;
      if (busy || !baseURL.trim() || finalModels.length === 0) return;
      if (draftModel) { setModelsList(finalModels); setNewModelDraft(''); }
      setBusy('save'); setError(null); setNotice(null);
      try {
        if (saveTarget === 'dsh' && dshWritable) {
          const dshEnv = dshKeyRef || (apiKey.trim() ? `${(route.trim() || 'CUSTOM').toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY` : '');
          const res = await call('dsh.models.upsert', {
            route: route.trim() || 'custom',
            displayName: activePreset?.label ?? route.trim(),
            api, baseURL: baseURL.trim(),
            ...(dshEnv ? { apiKeyEnv: dshEnv } : {}),
            ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
            models: finalModels,
            reasoningEfforts: effort ? [effort, ...['low', 'medium', 'high'].filter(x => x !== effort)] : ['low', 'medium', 'high'],
            sync_hosts: true,
          });
          setApiKey('');
          const syncedCount = res?.host_sync?.synced?.length ?? 0;
          setNotice(t.dshUpsertDone ? t.dshUpsertDone(res.route, syncedCount) : `Saved to DSH Models (${res.route}) and synced ${syncedCount} online host(s).`);
          await onDone?.(res);
          return;
        }
        const gitHosts = gitHostsText.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
        const effRef = apiKeyRef.trim() || (apiKey.trim() ? `AGENT_STUDIO_${(route.trim() || 'LOCAL').toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_KEY` : '');
        const res = await call('profile.quick_setup', {
          profile_name: targetProfileName,
          ...(PB_PROVIDERS.some(p => p.id === presetId) ? { preset_id: presetId } : {}),
          route: route.trim() || 'primary',
          api, baseURL: baseURL.trim(), apiKeyRef: effRef,
          ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
          models: finalModels,
          default_model: defaultModel.trim() || finalModels[0],
          ...(effort ? { reasoning_effort: effort } : {}),
          auto_egress: true, ...(allowPrivate ? { allow_private_gateway: true } : {}), dev_egress: devEgress,
          ...(gitHosts.length > 0 ? { git_hosts: gitHosts } : {}),
          ...(gitToken.trim() ? { git_token: gitToken.trim() } : {}),
          ...(sandboxImage.trim() ? { sandbox_image: sandboxImage.trim() } : {}),
          bind_mode: defaultHostId && bindMode === 'explicit' ? 'explicit' : bindMode,
          ...(defaultHostId && bindMode === 'explicit' ? { bind_host_ids: [defaultHostId] } : {}),
        });
        if (apiKey.trim() && effRef) setCredStatus(prev => ({ ...prev, [effRef]: { configured: true, writable: true } }));
        if (gitToken.trim()) setCredStatus(prev => ({ ...prev, AGENT_STUDIO_GIT_TOKEN: { configured: true, writable: true } }));
        setApiKey(''); setGitToken('');
        const syncedCount = res?.bound_host_ids?.length ?? 0;
        setNotice(t.quickSetupDone ? t.quickSetupDone(res?.profile?.name ?? targetProfileName, syncedCount) : `Saved and synced ${syncedCount} host(s).`);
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
        dshWritable ? h('div', { className: 'as-seg', role: 'group', 'aria-label': 'Save target' },
          h(Button, { label: t.qsTargetDsh ?? 'DSH 统一模型库', small: true, pressed: saveTarget === 'dsh', onClick: () => setSaveTarget('dsh'), testId: 'quick-target-dsh' }),
          h(Button, { label: t.qsTargetProfile ?? '环境档案', small: true, pressed: saveTarget === 'profile', onClick: () => setSaveTarget('profile'), testId: 'quick-target-profile' })) : h('span', { className: 'as-chip', 'data-tone': 'ok' }, 'Zero YAML')),
      !compact ? h('div', { className: 'as-muted' }, saveTarget === 'dsh' ? (t.qsDshHint ?? '写入 DSH 原生模型库（单一真源），DSH 原生智能体与所有远端主机/沙箱立即可用，无需配置两次。') : t.quickSetupHint) : null,
      targetHost || selectedProfileObj ? h('div', { className: 'as-chips', style: { fontSize: '11.5px' }, 'data-testid': 'quick-context-strip' },
        targetHost ? h('span', { className: 'as-chip' }, `☁ ${targetHost.name}`) : null,
        selectedProfileObj ? h('span', { className: 'as-chip', 'data-tone': 'ok' }, `${t.qsBoundProfileChip ?? '档案'}: ${selectedProfileObj.name}`) : null,
        selectedProfileObj?.content?.egress_rules?.length ? h('span', { className: 'as-chip' }, `${t.qsEgressChip ?? '出网规则'}: ${selectedProfileObj.content.egress_rules.length}`) : null,
        selectedProfileObj?.content?.sandbox_spec?.image ? h('span', { className: 'as-chip as-mono' }, `🐳 ${selectedProfileObj.content.sandbox_spec.image}`) : null) : null,

      h('div', { className: 'as-chips', role: 'group', 'aria-label': t.quickSetupProvider ?? 'Provider' },
        ...PB_PROVIDERS.map(p => h(Button, {
          key: p.id, label: (t.save === 'Save' && p.labelEn) ? p.labelEn : p.label, small: true, pressed: presetId === p.id,
          onClick: () => pickPreset(p), testId: `quick-preset-${p.id}`,
        })),
        h(Button, {
          label: t.pbCustomGateway ?? '+ 自定义网关', small: true, pressed: presetId === 'custom',
          onClick: () => { setPresetId('custom'); setRoute('custom'); setBaseURL('https://'); setApiKeyRef('AGENT_STUDIO_CUSTOM_KEY'); setAllowPrivate(false); },
          testId: 'quick-preset-custom',
        })),

      // Row 1: Endpoint & API Key (single-line aligned headers, zero overlap)
      h('div', { className: 'as-form-grid' },
        h('label', { className: 'as-field' },
          h('div', { className: 'as-field-head' },
            h('span', { className: 'as-label' }, t.quickSetupBaseUrl ?? 'API Base URL'),
            isCustomOrLan ? h('span', { className: 'as-mono as-muted' }, route) : null),
          h('input', { className: 'as-input as-mono', value: baseURL, onChange: e => onChangeUrl(e.target.value), 'data-testid': 'quick-base-url' })),
        h('label', { className: 'as-field' },
          h('div', { className: 'as-field-head' },
            h('span', { className: 'as-label', title: cleanRef || 'API Key' }, t.quickSetupApiKey ?? 'API Key'),
            cleanRef ? h('span', {
              className: 'as-chip', 'data-tone': apiKeyConfigured ? 'ok' : 'warn', 'data-testid': 'quick-key-status',
            }, apiKeyConfigured ? `✓ ${t.secretSet ?? '已配置'}` : (t.secretUnset ?? '未配置')) : h('span', { className: 'as-chip' }, t.qsKeyless ?? '无密钥')),
          h('input', {
            type: 'password', className: 'as-input', value: apiKey,
            placeholder: apiKeyConfigured ? (t.secretKeepHint ?? '已配置 · 留空保持不变') : (!cleanRef ? (t.quickSetupKeyOptional ?? '局域网网关可留空') : 'sk-… / Bearer token'),
            autoComplete: 'new-password', onChange: e => setApiKey(e.target.value), 'data-testid': 'quick-api-key',
          })),

        // Row 2: Custom / LAN protocol + Route / CredentialRef (clean full pair)
        isCustomOrLan ? h('label', { className: 'as-field' },
          h('div', { className: 'as-field-head' }, h('span', { className: 'as-label' }, t.qsProtocol ?? 'API 协议')),
          h('select', { className: 'as-input', style: { width: '100%' }, value: api, onChange: e => setApi(e.target.value), 'data-testid': 'quick-protocol' },
            h('option', { value: 'openai-completions' }, 'OpenAI Chat Completions'),
            h('option', { value: 'openai-responses' }, 'OpenAI Responses (Codex)'),
            h('option', { value: 'anthropic-messages' }, 'Anthropic Messages (Claude Code)'),
            h('option', { value: 'google-generative-ai' }, 'Google Gemini API'))) : null,
        isCustomOrLan ? h('label', { className: 'as-field' },
          h('div', { className: 'as-field-head' }, h('span', { className: 'as-label' }, saveTarget === 'dsh' ? 'Provider Route ID' : 'CredentialRef')),
          saveTarget === 'dsh'
            ? h('input', { className: 'as-input as-mono', value: route, placeholder: 'my-gateway', onChange: e => setRoute(e.target.value.trim()), 'data-testid': 'quick-route-id' })
            : h('input', { className: 'as-input as-mono', value: apiKeyRef, placeholder: presetId === 'local-lan' ? (t.quickSetupKeyOptional ?? 'Optional') : 'AGENT_STUDIO_CUSTOM_KEY', onChange: e => setApiKeyRef(e.target.value.toUpperCase()), 'data-testid': 'quick-key-ref' })) : null,

        // Row 3: Visual Model Chips + Quick Add (full width, clean!)
        h('div', { className: 'as-field as-wide' },
          h('div', { className: 'as-field-head' },
            h('span', { className: 'as-label' }, t.quickSetupModels ?? '启用模型'),
            h('span', { className: 'as-muted' }, `${parsedModels.length} ${t.qsModelsCount ?? '个模型'}`)),
          h('div', { className: 'as-model-tags' },
            ...parsedModels.map(m => h('span', { key: m, className: 'as-model-tag as-mono' },
              m,
              parsedModels.length > 1 ? h('button', { type: 'button', 'aria-label': `Remove ${m}`, onClick: () => setModelsList(parsedModels.filter(x => x !== m)) }, '×') : null)),
            h('input', {
              className: 'as-palette-input as-mono', style: { minWidth: '150px', fontSize: '12.5px', padding: '2px 4px' },
              value: newModelDraft, placeholder: t.qsAddModelPlaceholder ?? '+ 输入模型名回车添加…',
              onChange: e => setNewModelDraft(e.target.value),
              onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); addModelChip(); } },
            }),
            newModelDraft.trim() ? h(Button, { label: '+', small: true, onClick: addModelChip }) : null),
          h('input', {
            className: 'as-input as-mono', style: { marginTop: '4px', fontSize: '12px' },
            value: modelsText, 'aria-label': t.quickSetupModels ?? 'Models (comma-separated)', 'data-testid': 'quick-models',
            onChange: e => {
              const raw = e.target.value;
              setModelsText(raw);
              const next = raw.split(',').map(s => s.trim()).filter(Boolean);
              if (next.length > 0 && !next.includes(defaultModel)) setDefaultModel(next[0]);
            },
          })),

        // Row 4: Default model + Thinking level (aligned side-by-side)
        h('label', { className: 'as-field' },
          h('div', { className: 'as-field-head' }, h('span', { className: 'as-label' }, t.quickSetupDefaultModel ?? '默认模型')),
          h('select', { className: 'as-input as-mono', style: { width: '100%' }, value: defaultModel, onChange: e => setDefaultModel(e.target.value), 'data-testid': 'quick-default-model' },
            ...parsedModels.map(m => h('option', { key: m, value: m }, m)))),
        h('label', { className: 'as-field' },
          h('div', { className: 'as-field-head' }, h('span', { className: 'as-label' }, t.quickSetupEffort ?? '默认推理档位 (Thinking Level)')),
          h('select', { className: 'as-input', style: { width: '100%' }, value: effort, onChange: e => setEffort(e.target.value), 'data-testid': 'quick-effort' },
            h('option', { value: '' }, 'Auto'),
            h('option', { value: 'low' }, 'Low'),
            h('option', { value: 'medium' }, 'Medium'),
            h('option', { value: 'high' }, 'High'))),

        // Row 5: Target Profile (when saving to Profile) + LAN checkbox
        saveTarget === 'profile' ? h('div', { className: 'as-field' },
          h('div', { className: 'as-field-head' }, h('span', { className: 'as-label' }, t.quickSetupProfileLabel ?? '目标档案')),
          h('div', { className: 'as-inline-group' },
            h('select', {
              className: 'as-input', style: { width: '100%' }, value: profileSelect, 'data-testid': 'quick-profile-select',
              onChange: e => { profileTouched.current = true; setProfileSelect(e.target.value); },
            },
              ...profiles.map(p => h('option', { key: p.profile_id ?? p.name, value: p.name }, p.name)),
              h('option', { value: '__new__' }, t.quickSetupProfileNew ?? '+ 新建档案…')),
            profileSelect === '__new__' ? h('input', {
              className: 'as-input as-mono', value: newProfileName, placeholder: t.quickSetupProfilePlaceholder ?? 'default',
              onChange: e => { profileTouched.current = true; setNewProfileName(e.target.value); }, 'data-testid': 'quick-profile-name',
            }) : h('span', { className: 'as-muted' }, t.qsMergeProfileHint ?? '合并到现有档案'))) : null,

        h('div', { className: saveTarget === 'profile' ? 'as-field' : 'as-field as-wide', style: { justifyContent: 'flex-end', paddingTop: saveTarget === 'profile' ? '24px' : '0' } },
          h('label', { className: 'as-muted', style: { display: 'inline-flex', gap: '6px', alignItems: 'center', cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: allowPrivate, onChange: e => setAllowPrivate(e.target.checked), 'data-testid': 'quick-allow-private' }),
            t.quickSetupAllowPrivate ?? '允许内网 HTTP 网关 (LAN / Ollama / vLLM / One-API)'))),

      saveTarget === 'profile' ? h('details', { className: 'as-muted', 'data-testid': 'quick-more-options' },
        h('summary', { style: { cursor: 'pointer' } }, t.quickSetupOptionalMore ?? '更多选项：Git Token 与默认沙箱镜像'),
        h('div', { className: 'as-form-grid', style: { marginTop: '10px' } },
          h('label', { className: 'as-field' },
            h('div', { className: 'as-field-head' }, h('span', { className: 'as-label' }, t.quickSetupGitHosts ?? 'Git 托管域名')),
            h('input', { className: 'as-input as-mono', value: gitHostsText, placeholder: 'github.com, gitlab.com', onChange: e => setGitHostsText(e.target.value), 'data-testid': 'quick-git-hosts' })),
          h('label', { className: 'as-field' },
            h('div', { className: 'as-field-head' },
              h('span', { className: 'as-label' }, t.quickSetupGitToken ?? 'Git 访问令牌'),
              h('span', { className: 'as-chip', 'data-tone': gitTokenConfigured ? 'ok' : undefined }, gitTokenConfigured ? `✓ ${t.secretSet ?? '已配置'}` : (t.secretUnset ?? '未配置'))),
            h('input', { type: 'password', className: 'as-input', value: gitToken, placeholder: gitTokenConfigured ? (t.secretKeepHint ?? '已配置 · 留空保持') : 'ghp_… / glpat-…', autoComplete: 'new-password', onChange: e => setGitToken(e.target.value), 'data-testid': 'quick-git-token' })),
          h('div', { className: 'as-field as-wide' },
            h('div', { className: 'as-field-head' },
              h('span', { className: 'as-label' }, t.quickSetupSandboxImage ?? '默认沙箱 Docker 镜像'),
              targetHost?.docker_ready ? h(Button, {
                label: imagesBusy ? (t.loading ?? '…') : `🐳 ${t.dockerImagesDetectBtn ?? 'Detect local images'}`,
                small: true, variant: 'ghost', disabled: imagesBusy, onClick: () => void detectImages(), testId: 'quick-detect-images',
              }) : null),
            h('input', { className: 'as-input as-mono', value: sandboxImage, placeholder: 'ghcr.io/huaer-ai/agent-studio-sandbox:all-in-one-v0.8.0', onChange: e => setSandboxImage(e.target.value), 'data-testid': 'quick-sandbox-image' }),
            localImages.length > 0 ? h('div', { className: 'as-chips', style: { marginTop: '4px' } },
              ...localImages.slice(0, 6).map(img => h(Button, {
                key: img.image, label: `${img.recommended ? '★ ' : ''}${img.image}${img.clis?.length ? ` [${img.clis.join('·')}]` : ''}`, small: true,
                pressed: sandboxImage.trim() === img.image, variant: img.recommended ? undefined : 'ghost',
                onClick: () => setSandboxImage(img.image),
              }))) : null,
            prebuiltImages.filter(p => !localImages.some(l => l.image === p.image)).length > 0 ? h('div', { className: 'as-chips', style: { marginTop: '4px' } },
              ...prebuiltImages.filter(p => !localImages.some(l => l.image === p.image)).map(p => h(Button, {
                key: p.image,
                label: pullingImage === p.image ? (t.dockerImagePulling ?? 'Pulling…') : `⬇ ${t.dockerImagePullBtn ?? 'Pull'} ${p.image}${p.clis?.length ? ` [${p.clis.join('·')}]` : ''}`,
                small: true, variant: p.recommended ? 'primary' : 'ghost', disabled: Boolean(pullingImage),
                onClick: () => void pullPrebuiltImage(p.image),
              }))) : null))) : null,

      probe ? h('div', { className: 'as-note', 'data-tone': probe.ok ? 'ok' : 'warn', 'data-testid': 'quick-probe-result' },
        h('div', null, probe.ok ? `✓ HTTP ${probe.status} (${probe.latency_ms} ms)` : `⚠ ${probe.error || `HTTP ${probe.status}`} (${probe.latency_ms} ms)`),
        probe.discovered_models?.length > 0 ? h('div', { className: 'as-chips', style: { marginTop: '6px' } },
          ...probe.discovered_models.slice(0, 14).map(m => h(Button, {
            key: m, label: parsedModels.includes(m) ? `✓ ${m}` : `+ ${m}`, small: true, variant: 'ghost',
            onClick: () => {
              const next = parsedModels.includes(m) ? parsedModels.filter(x => x !== m) : [...parsedModels, m];
              if (next.length > 0) setModelsList(next);
            },
          }))) : null) : null,
      error ? h(Problem, { t, error, testId: 'quick-setup-error' }) : null,
      notice ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', 'data-testid': 'quick-setup-notice' }, notice) : null,

      h('div', { className: 'as-head', style: { paddingTop: '4px', borderTop: '1px solid var(--as-soft)' } },
        saveTarget === 'profile' ? h('label', { className: 'as-muted as-grow', style: { display: 'inline-flex', gap: '6px', alignItems: 'center' } },
          h('input', { type: 'checkbox', checked: devEgress, onChange: e => setDevEgress(e.target.checked), 'data-testid': 'quick-dev-egress' }),
          t.quickSetupDevEgress ?? '自动放行常用开发包源 (GitHub / npm / PyPI / Go / Crates)') : h('span', { className: 'as-grow as-muted' }, t.qsDshSyncNote ?? '将立即热同步到所有在线主机出网网关'),
        saveTarget === 'profile' ? h('select', { className: 'as-input', value: bindMode, onChange: e => setBindMode(e.target.value), 'data-testid': 'quick-bind-mode' },
          defaultHostId ? h('option', { value: 'explicit' }, t.quickSetupBindThis ?? '仅绑定当前主机') : null,
          h('option', { value: 'all' }, t.quickSetupBindAll ?? '绑定并同步到全部主机'),
          h('option', { value: 'unbound' }, t.quickSetupBindUnbound ?? '仅绑定未配置主机'),
          h('option', { value: 'none' }, t.quickSetupBindNone ?? '仅保存档案')) : null,
        h(Button, { label: busy === 'probe' ? (t.quickSetupTesting ?? t.loading ?? 'Testing…') : (t.quickSetupTestBtn ?? 'Test & fetch models'), disabled: busy !== null || !baseURL.trim(), onClick: runProbe, testId: 'quick-test-btn' }),
        h(Button, { label: busy === 'save' ? (t.loading ?? 'Saving…') : (saveTarget === 'dsh' ? (t.qsSaveDshBtn ?? 'Save to DSH Models & sync hosts') : (t.quickSetupSubmit ?? 'Save, store key & sync hosts')), variant: 'primary', submit: true, disabled: busy !== null || !baseURL.trim() || (parsedModels.length === 0 && !newModelDraft.trim()), testId: 'quick-save-btn' })));
  };
}
