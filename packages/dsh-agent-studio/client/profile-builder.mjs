// v1.0/v1.1 6-Domain Visual Profile Configurator (Models, CLI Harnesses, Egress, Git/MCP, Plugins, Sandbox Spec).
// Fully localized, supports inline CredentialRef secret entry, stdio+HTTP MCP, Git plugins & pids_limit.
// Inlined into profiles-tab.mjs via assets.mjs; top-level identifiers use `pb` / `PB_` prefix.
import { PB_PROVIDERS } from './quick-setup-card.mjs';
import { createSecretRefInput, siFetchCredentialStatus } from './secret-input.mjs';
import { pbeRenderGitMcp, pbeRenderPlugins, pbeRenderSandbox } from './profile-builder-extras.mjs';
import { edApplyEgressRule, edCanQuickAllow, edDetectProfileProxy } from './egress-denied-card.mjs';

const PB_BACKEND_COMPAT = Object.freeze({
  'claude-code': ['anthropic-messages'],
  codex: ['openai-responses'],
  opencode: ['anthropic-messages', 'openai-responses', 'openai-completions', 'google-generative-ai'],
  agy: ['anthropic-messages', 'openai-responses', 'openai-completions', 'google-generative-ai'],
  dsh: ['anthropic-messages', 'openai-responses', 'openai-completions', 'google-generative-ai'],
});

const PB_HARNESSES = Object.freeze([
  ['grok-build', 'Grok Build', 'grok', { protocol: 'ndjson', executable: 'grok', args: ['--output-format', 'stream-json'], print_args: ['-p', '--output-format', 'stream-json'], model_flag: '--model', prompt_mode: 'arg' }],
  ['muse-code', 'Muse Code (ACP)', 'muse', { protocol: 'acp', executable: 'muse', args: ['acp'], prompt_mode: 'acp' }],
  ['cursor-cli', 'Cursor CLI', 'cursor-agent', { protocol: 'ndjson', executable: 'cursor-agent', args: ['--output-format', 'stream-json'], print_args: ['-p', '--output-format', 'stream-json'], model_flag: '--model', prompt_mode: 'arg' }],
  ['kimi-cli', 'Kimi CLI (ACP)', 'kimi', { protocol: 'acp', executable: 'kimi', args: ['--acp'], prompt_mode: 'acp' }],
  ['pi-cli', 'Pi CLI', 'pi', { protocol: 'ndjson', executable: 'pi', args: ['--mode', 'json'], print_args: ['--mode', 'json', '-p'], model_flag: '--model', session_flag: '--session', prompt_mode: 'arg' }],
]);

const PB_DEV_HOSTS = Object.freeze([
  'github.com', 'api.github.com', 'codeload.github.com', 'objects.githubusercontent.com',
  'gitlab.com', 'registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org',
  'crates.io', 'static.crates.io', 'proxy.golang.org', 'sum.golang.org',
]);

function pbSafeParse(raw) {
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (err) {
    void err;
    return null;
  }
}

function pbHostFromUrl(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h && h !== 'localhost' && !/^\d+\.\d+\.\d+\.\d+$/.test(h) ? h : null;
  } catch (err) {
    void err;
    return null;
  }
}

function pbMergeEgress(rules = [], domains = []) {
  const next = Array.isArray(rules) ? rules.map(r => ({ ...r })) : [];
  const seen = new Set(next.map(r => String(r?.match ?? '').toLowerCase()));
  const added = [];
  for (const d of domains) {
    const clean = String(d ?? '').trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    added.push({ match: clean, action: 'direct' });
  }
  if (!added.length) return next;
  const star = next.findIndex(r => r?.match === '*');
  return star >= 0 ? [...next.slice(0, star), ...added, ...next.slice(star)] : [...next, ...added, { match: '*', action: 'deny' }];
}

function pbCollectRefs(doc) {
  const refs = [];
  for (const s of Object.values(doc?.model_config?.providers ?? {})) if (s?.apiKeyRef) refs.push(s.apiKeyRef);
  if (doc?.git?.credentials?.token) refs.push(doc.git.credentials.token);
  for (const m of Object.values(doc?.mcp_servers ?? {})) {
    if (m?.credentials && typeof m.credentials === 'object') refs.push(...Object.values(m.credentials));
  }
  for (const p of doc?.plugins ?? []) if (p?.credential_ref) refs.push(p.credential_ref);
  if (doc?.sandbox_spec?.registry_credential_ref) refs.push(doc.sandbox_spec.registry_credential_ref);
  return [...new Set(refs.filter(Boolean))];
}

export function createVisualProfileBuilder({ React, call, Button }) {
  const h = React.createElement;
  const { useState, useEffect = () => {} } = React;
  const SecretRefInput = createSecretRefInput({ React, call, Button });

  return function VisualProfileBuilder({ t, jsonText, onChangeJson, hosts = [], recentDenied = [], disabled = false, onCredChanged = null, probeCreds = false }) {
    const [sec, setSec] = useState('providers');
    const [credMap, setCredMap] = useState({});
    const [secretDrafts, setSecretDrafts] = useState({});
    const [listDrafts, setListDrafts] = useState({});
    const doc = pbSafeParse(jsonText);
    const refKey = doc ? pbCollectRefs(doc).sort().join('|') : '';

    useEffect(() => {
      if (!probeCreds || !refKey || typeof call !== 'function') return undefined;
      let alive = true;
      void siFetchCredentialStatus(call, refKey.split('|')).then(map => {
        if (alive) setCredMap(prev => ({ ...prev, ...map }));
      });
      return () => { alive = false; };
    }, [probeCreds, refKey]);

    if (!doc) return null;

    const patch = mutator => {
      const clone = structuredClone(doc);
      mutator(clone);
      onChangeJson(JSON.stringify(clone, null, 2));
    };

    const setDraftVal = (k, v) => setSecretDrafts(prev => ({ ...prev, [k]: v }));
    const listField = (fieldKey, items, { joiner = ', ', parse, onCommit }) => ({
      value: Object.hasOwn(listDrafts, fieldKey) ? listDrafts[fieldKey] : items.join(joiner),
      onChange: e => {
        const raw = e.target.value;
        setListDrafts(prev => ({ ...prev, [fieldKey]: raw }));
        onCommit(parse(raw));
      },
      onBlur: () => setListDrafts(prev => {
        if (!Object.hasOwn(prev, fieldKey)) return prev;
        const next = { ...prev };
        delete next[fieldKey];
        return next;
      }),
    });
    const dropPluginDraft = dropIdx => setSecretDrafts(prev => {
      const next = {};
      for (const [k, v] of Object.entries(prev)) {
        const m = /^pl:(\d+)$/.exec(k);
        if (!m) { next[k] = v; continue; }
        const n = Number(m[1]);
        if (n < dropIdx) next[k] = v;
        else if (n > dropIdx) next[`pl:${n - 1}`] = v;
      }
      return next;
    });
    const markSaved = ref => {
      setCredMap(prev => ({ ...prev, [ref]: { configured: true, writable: true } }));
      onCredChanged?.();
    };

    const providers = doc.model_config?.providers ?? {};
    const bindings = doc.model_config?.backend_bindings ?? {};
    const harnesses = doc.harnesses ?? {};
    const egress = Array.isArray(doc.egress_rules) ? doc.egress_rules : [];
    const mcp = doc.mcp_servers ?? {};
    const plugins = Array.isArray(doc.plugins) ? doc.plugins : [];
    const sandbox = doc.sandbox_spec ?? {};
    const installedTools = new Set(hosts.flatMap(host => Object.keys(host?.tools ?? {}).filter(k => Boolean(host.tools[k]))));

    const addPresetProvider = p => patch(d => {
      d.model_config ??= { providers: {} };
      d.model_config.providers ??= {};
      d.model_config.providers[p.route] = {
        api: p.api, baseURL: p.baseURL,
        ...(p.apiKeyRef ? { apiKeyRef: p.apiKeyRef } : {}),
        displayName: p.label, models: [...p.models], reasoningEfforts: ['low', 'medium', 'high'],
      };
      d.model_config.backend_bindings ??= {};
      for (const [b, apis] of Object.entries(PB_BACKEND_COMPAT)) {
        if (apis.includes(p.api) && !d.model_config.backend_bindings[b]) d.model_config.backend_bindings[b] = { provider: p.route, model: p.models[0] };
      }
      const dom = pbHostFromUrl(p.baseURL);
      if (dom) d.egress_rules = pbMergeEgress(d.egress_rules, [dom]);
    });

    const tabs = [
      ['providers', t.visualSecProviders ?? 'Models & Routing', Object.keys(providers).length],
      ['harnesses', t.visualSecHarnesses ?? 'CLI Harnesses', Object.keys(harnesses).length],
      ['egress', t.visualSecEgress ?? 'Egress & Proxy', egress.length],
      ['gitmcp', t.visualSecGitMcp ?? 'Git, PR & MCP', Object.keys(mcp).length + (doc.git?.hosts?.length ?? 0)],
      ['plugins', t.visualSecPlugins ?? 'Plugins', plugins.length],
      ['sandbox', t.visualSecSandbox ?? 'Sandbox Spec', sandbox.image ? 1 : 0],
    ];

    return h('div', { className: 'as-visual-builder', 'data-testid': 'visual-profile-builder' },
      h('div', { className: 'as-chips as-builder-tabs', role: 'group', 'aria-label': t.visualBuilderSections ?? 'Profile sections' },
        ...tabs.map(([id, label, count]) => h(Button, {
          key: id, label: count > 0 ? `${label} (${count})` : label, small: true, pressed: sec === id,
          disabled, onClick: () => setSec(id), testId: `visual-tab-${id}`,
        }))),

      sec === 'providers' ? h('div', { className: 'as-section', style: { gap: '10px' } },
        h('div', { className: 'as-chips' },
          ...PB_PROVIDERS.map(p => h(Button, { key: p.id, label: `+ ${(t.save === 'Save' && p.labelEn) ? p.labelEn : p.label}`, small: true, variant: 'ghost', disabled, onClick: () => addPresetProvider(p), testId: `visual-add-provider-${p.id}` })),
          h(Button, {
            label: t.pbCustomGateway ?? '+ Custom Gateway', small: true, variant: 'ghost', disabled,
            onClick: () => addPresetProvider({ route: `gateway-${Object.keys(providers).length + 1}`, label: 'Custom Gateway', api: 'openai-completions', baseURL: 'https://api.example.com/v1', apiKeyRef: 'AGENT_STUDIO_GATEWAY_KEY', models: ['gpt-4o'] }),
          })),
        ...Object.entries(providers).map(([rKey, spec]) => h('div', { key: rKey, className: 'as-note', style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h('div', { className: 'as-head', style: { flexWrap: 'nowrap' } },
            h('strong', { className: 'as-mono', style: { whiteSpace: 'nowrap', flex: 'none' } }, rKey),
            h('select', {
              className: 'as-input', style: { width: 'auto' }, value: spec.api ?? 'openai-completions', disabled,
              onChange: e => patch(d => { d.model_config.providers[rKey].api = e.target.value; }),
            },
              h('option', { value: 'anthropic-messages' }, 'anthropic-messages'),
              h('option', { value: 'openai-responses' }, 'openai-responses'),
              h('option', { value: 'openai-completions' }, 'openai-completions'),
              h('option', { value: 'google-generative-ai' }, 'google-generative-ai')),
            h('span', { className: 'as-grow' }),
            h(Button, {
              label: '✕', small: true, variant: 'danger', disabled,
              onClick: () => patch(d => {
                delete d.model_config.providers[rKey];
                for (const [b, bind] of Object.entries(d.model_config.backend_bindings ?? {})) if (bind?.provider === rKey) delete d.model_config.backend_bindings[b];
              }),
            })),
          h('input', {
            className: 'as-input as-mono', value: spec.baseURL ?? '', placeholder: 'https://api.example.com/v1', disabled,
            onChange: e => patch(d => { d.model_config.providers[rKey].baseURL = e.target.value; }),
          }),
          h('input', {
            className: 'as-input as-mono',
            ...listField(`models:${rKey}`, (spec.models ?? []).map(m => (typeof m === 'string' ? m : m?.id ?? '')).filter(Boolean), {
              parse: raw => raw.split(',').map(s => s.trim()).filter(Boolean),
              onCommit: models => patch(d => { d.model_config.providers[rKey].models = models; }),
            }),
            placeholder: t.quickSetupModels ?? 'model-1, model-2', disabled,
          }),
          h(SecretRefInput, {
            t, compact: true, disabled,
            refName: spec.apiKeyRef ?? '',
            defaultRef: `AGENT_STUDIO_${rKey.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_KEY`,
            onChangeRef: val => patch(d => {
              if (val.trim()) d.model_config.providers[rKey].apiKeyRef = val.trim();
              else delete d.model_config.providers[rKey].apiKeyRef;
            }),
            value: secretDrafts[`prov:${rKey}`] ?? '',
            onChangeValue: v => setDraftVal(`prov:${rKey}`, v),
            configured: spec.apiKeyRef ? credMap[spec.apiKeyRef]?.configured === true : false,
            onSaved: markSaved,
            testIdPrefix: `pb-prov-secret-${rKey}`,
          }))),
        Object.keys(providers).length > 0 ? h('div', { className: 'as-note', style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h('strong', null, t.pbBackendRouting ?? 'Agent backend routing'),
          ...Object.entries(PB_BACKEND_COMPAT).map(([backend, compatApis]) => {
            const compatRoutes = Object.entries(providers).filter(([, s]) => compatApis.includes(s?.api));
            const cur = bindings[backend] ?? null;
            const curModels = (providers[cur?.provider]?.models ?? []).map(m => (typeof m === 'string' ? m : m?.id)).filter(Boolean);
            return h('div', { key: backend, className: 'as-list-row' },
              h('code', { className: 'as-mono', style: { minWidth: '110px' } }, backend),
              h('select', {
                className: 'as-input', style: { width: 'auto' }, value: cur?.provider ?? '', disabled,
                onChange: e => patch(d => {
                  d.model_config.backend_bindings ??= {};
                  const nextRoute = e.target.value;
                  if (!nextRoute) { delete d.model_config.backend_bindings[backend]; return; }
                  const firstM = (d.model_config.providers[nextRoute]?.models ?? [])[0];
                  d.model_config.backend_bindings[backend] = { provider: nextRoute, model: (typeof firstM === 'string' ? firstM : firstM?.id) || 'default' };
                }),
              },
                h('option', { value: '' }, t.pbUnbound ?? '(unbound)'),
                ...compatRoutes.map(([rk]) => h('option', { key: rk, value: rk }, rk))),
              cur ? h('select', {
                className: 'as-input as-mono as-grow', value: cur.model ?? '', disabled,
                onChange: e => patch(d => { d.model_config.backend_bindings[backend].model = e.target.value; }),
              }, ...[...new Set([cur.model, ...curModels].filter(Boolean))].map(m => h('option', { key: m, value: m }, m))) : null,
              cur ? h('select', {
                className: 'as-input', style: { width: 'auto' }, value: cur.reasoningEffort ?? '', disabled,
                onChange: e => patch(d => {
                  if (e.target.value) d.model_config.backend_bindings[backend].reasoningEffort = e.target.value;
                  else delete d.model_config.backend_bindings[backend].reasoningEffort;
                }),
              },
                h('option', { value: '' }, t.pbEffortAuto ?? 'Thinking: Auto'),
                h('option', { value: 'low' }, 'Low'),
                h('option', { value: 'medium' }, 'Medium'),
                h('option', { value: 'high' }, 'High')) : null);
          })) : null) : null,

      sec === 'harnesses' ? h('div', { className: 'as-section', style: { gap: '8px' }, 'data-testid': 'profile-harness-presets' },
        h('div', { className: 'as-chips' },
          ...PB_HARNESSES.map(([id, label, bin, spec]) => {
            const on = Boolean(harnesses[id]);
            const probed = installedTools.has(bin);
            return h(Button, {
              key: id, label: `${on ? '✓' : '+'} ${label}${probed ? ' · host✓' : ''}`, small: true, pressed: on, disabled,
              testId: `profile-preset-${id}`,
              onClick: () => patch(d => {
                d.harnesses = { ...(d.harnesses ?? {}) };
                if (d.harnesses[id]) delete d.harnesses[id]; else d.harnesses[id] = structuredClone(spec);
                if (Object.keys(d.harnesses).length === 0) delete d.harnesses;
              }),
            });
          })),
        ...Object.entries(harnesses).map(([hid, spec]) => h('div', { key: hid, className: 'as-list-row' },
          h('code', { className: 'as-mono' }, `harness:${hid}`),
          h('span', { className: 'as-chip' }, spec.protocol),
          h('input', {
            className: 'as-input as-mono as-grow', value: spec.executable ?? '', disabled,
            onChange: e => patch(d => { d.harnesses[hid].executable = e.target.value; }),
          })))) : null,

      sec === 'egress' ? h('div', { className: 'as-section', style: { gap: '8px' } },
        (() => {
          const allowedSet = new Set(egress.filter(r => r && r.action !== 'deny' && r.match !== '*').map(r => String(r.match ?? '').trim().toLowerCase().replace(/\.+$/, '')));
          const pendingDenied = recentDenied.filter(item => edCanQuickAllow(item) && !allowedSet.has(String(item.host).trim().toLowerCase()));
          if (!pendingDenied.length) return null;
          const proxyInfo = edDetectProfileProxy(doc);
          return h('div', { className: 'as-note', 'data-tone': 'warn', 'data-testid': 'visual-egress-denied-strip', style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
            h('strong', null, t.egressPbDeniedTitle ? t.egressPbDeniedTitle(pendingDenied.length) : `Recently blocked on bound hosts (${pendingDenied.length})`),
            ...pendingDenied.map(item => h('div', { key: item.host, className: 'as-list-row' },
              h('code', { className: 'as-mono as-grow' }, item.host),
              Number(item.count) > 1 ? h('span', { className: 'as-chip as-mono', 'data-tone': 'warn' }, `×${item.count}`) : null,
              h(Button, {
                label: `+ ${t.egressAllowDirectBtn ?? 'Allow direct'}`, small: true, disabled, testId: `visual-egress-allow-direct-${item.host}`,
                onClick: () => { try { onChangeJson(JSON.stringify(edApplyEgressRule(doc, item.host, 'direct'), null, 2)); } catch (err) { console.warn('agent-studio: allow direct rule failed:', err?.message ?? err); } },
              }),
              h(Button, {
                label: `+ ${t.egressAllowProxyBtn ?? 'Via proxy'}`, small: true, variant: 'ghost', disabled, testId: `visual-egress-allow-proxy-${item.host}`,
                onClick: () => { try { onChangeJson(JSON.stringify(edApplyEgressRule(doc, item.host, 'upstream_proxy', proxyInfo?.upstream || 'http://127.0.0.1:10080', proxyInfo?.credential_ref || ''), null, 2)); } catch (err) { console.warn('agent-studio: allow proxy rule failed:', err?.message ?? err); } },
              }))));
        })(),
        h('div', { className: 'as-actions' },
          h(Button, {
            label: t.pbAllowProviderDomains ?? '+ Allow provider domains', small: true, disabled,
            onClick: () => patch(d => {
              const doms = Object.values(d.model_config?.providers ?? {}).map(s => pbHostFromUrl(s?.baseURL)).filter(Boolean);
              d.egress_rules = pbMergeEgress(d.egress_rules, doms);
            }),
          }),
          h(Button, {
            label: t.pbAllowDevHosts ?? '+ Allow GitHub / npm / PyPI / Go / Crates', small: true, disabled,
            onClick: () => patch(d => { d.egress_rules = pbMergeEgress(d.egress_rules, PB_DEV_HOSTS); }),
            testId: 'visual-egress-dev-bundle',
          }),
          h(Button, {
            label: t.pbAddRule ?? '+ Add rule', small: true, variant: 'ghost', disabled,
            testId: 'visual-egress-add-rule',
            onClick: () => patch(d => {
              const list = [...(d.egress_rules ?? [])];
              const catchAll = list.findIndex(r => r?.match === '*' && r?.action === 'deny');
              const rule = { match: 'example.com', action: 'direct' };
              if (catchAll >= 0) list.splice(catchAll, 0, rule);
              else list.push(rule);
              d.egress_rules = list;
            }),
          }),
          (() => {
            const hostProxy = ['agy', 'opencode', 'claude-code', 'codex']
              .map(b => doc.backends?.[b]?.env?.HTTPS_PROXY ?? doc.backends?.[b]?.env?.HTTP_PROXY ?? '')
              .find(Boolean) || '';
            return hostProxy ? h(Button, {
              label: typeof t.pbRouteViaHostProxy === 'function' ? t.pbRouteViaHostProxy(hostProxy) : `↳ Route direct rules via ${hostProxy}`, small: true, variant: 'ghost', disabled,
              testId: 'visual-egress-apply-proxy',
              onClick: () => patch(d => {
                d.egress_rules = (d.egress_rules ?? []).map(r => (
                  r && r.action === 'direct' && r.match !== '*'
                    ? { match: r.match, action: 'upstream_proxy', upstream: hostProxy }
                    : r
                ));
              }),
            }) : null;
          })()),
        ...egress.map((rule, idx) => h('div', { key: idx, className: 'as-list-row' },
          h('input', {
            className: 'as-input as-mono as-grow', value: rule.match ?? '', placeholder: 'api.openai.com or *', disabled,
            onChange: e => patch(d => { d.egress_rules[idx].match = e.target.value; }),
          }),
          h('select', {
            className: 'as-input', style: { width: 'auto', minWidth: '148px', flex: 'none' }, value: rule.action ?? 'direct', disabled,
            onChange: e => patch(d => {
              const act = e.target.value;
              d.egress_rules[idx] = act === 'upstream_proxy'
                ? { match: rule.match, action: act, upstream: rule.upstream || 'http://127.0.0.1:10080' }
                : { match: rule.match, action: act };
            }),
          },
            h('option', { value: 'direct' }, t.pbEgressActions?.direct ?? 'direct'),
            h('option', { value: 'llm_gateway' }, t.pbEgressActions?.llm_gateway ?? 'llm_gateway'),
            h('option', { value: 'upstream_proxy' }, t.pbEgressActions?.upstream_proxy ?? 'upstream_proxy'),
            h('option', { value: 'deny' }, t.pbEgressActions?.deny ?? 'deny')),
          rule.action === 'upstream_proxy' ? h('input', {
            className: 'as-input as-mono', style: { flex: '1 1 210px', minWidth: '210px' }, value: rule.upstream ?? '', placeholder: 'http://127.0.0.1:10080', disabled,
            onChange: e => patch(d => { d.egress_rules[idx].upstream = e.target.value; }),
          }) : null,
          h(Button, {
            label: '↑', small: true, variant: 'ghost', disabled: disabled || idx === 0, testId: `visual-egress-up-${idx}`,
            onClick: () => patch(d => { const [m] = d.egress_rules.splice(idx, 1); d.egress_rules.splice(idx - 1, 0, m); }),
          }),
          h(Button, {
            label: '↓', small: true, variant: 'ghost', disabled: disabled || idx >= egress.length - 1, testId: `visual-egress-down-${idx}`,
            onClick: () => patch(d => { const [m] = d.egress_rules.splice(idx, 1); d.egress_rules.splice(idx + 1, 0, m); }),
          }),
          h(Button, { label: '✕', small: true, variant: 'ghost', disabled, onClick: () => patch(d => { d.egress_rules.splice(idx, 1); }) }))),
        h('div', { className: 'as-note', style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '4px' } },
          h('strong', null, t.pbBackendProxyTitle ?? 'Bare-host Backend Proxy (HTTP/HTTPS_PROXY)'),
          h('div', { className: 'as-muted' }, t.pbBackendProxyHint ?? 'Optional local proxy (e.g. http://127.0.0.1:10080) injected for bare-host CLI turns and subscription login; never leaks into --network none sandboxes.'),
          ...['agy', 'claude-code', 'codex', 'opencode'].map(b => {
            const curEnv = doc.backends?.[b]?.env ?? {};
            const curProxy = curEnv.HTTPS_PROXY ?? curEnv.https_proxy ?? curEnv.HTTP_PROXY ?? curEnv.http_proxy ?? '';
            return h('div', { key: b, className: 'as-list-row' },
              h('code', { className: 'as-mono', style: { minWidth: '100px' } }, b),
              h('input', {
                className: 'as-input as-mono as-grow', value: curProxy, disabled,
                placeholder: 'http://127.0.0.1:10080', 'data-testid': `pb-backend-proxy-${b}`,
                onChange: e => patch(d => {
                  const val = e.target.value.trim();
                  d.backends ??= {};
                  d.backends[b] ??= { env: {}, credentials: {} };
                  d.backends[b].env ??= {};
                  if (!val) {
                    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) delete d.backends[b].env[k];
                  } else {
                    d.backends[b].env.HTTP_PROXY = val;
                    d.backends[b].env.HTTPS_PROXY = val;
                    if (!d.backends[b].env.NO_PROXY) d.backends[b].env.NO_PROXY = '127.0.0.1,localhost';
                  }
                }),
              }));
          }))) : null,

      sec === 'gitmcp' ? pbeRenderGitMcp({ h, Button, SecretRefInput, t, doc, mcp, disabled, patch, credMap, secretDrafts, setDraftVal, listField, markSaved }) : null,
      sec === 'plugins' ? pbeRenderPlugins({ h, Button, SecretRefInput, t, plugins, disabled, patch, credMap, secretDrafts, setDraftVal, dropPluginDraft, markSaved }) : null,
      sec === 'sandbox' ? pbeRenderSandbox({ h, SecretRefInput, t, sandbox, disabled, patch, credMap, secretDrafts, setDraftVal, markSaved }) : null);
  };
}
