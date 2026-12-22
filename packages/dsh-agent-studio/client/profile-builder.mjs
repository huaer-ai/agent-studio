// v1.0 5-Domain Visual Profile Configurator (Models, CLI Harnesses, Egress, Git/MCP, Sandbox Spec) synced with JSON.
// Inlined into profiles-tab.mjs via assets.mjs; top-level identifiers use `pb` / `PB_` prefix.
import { PB_PROVIDERS } from './quick-setup-card.mjs';

const PB_BACKEND_COMPAT = Object.freeze({
  'claude-code': ['anthropic-messages'],
  codex: ['openai-responses'],
  opencode: ['anthropic-messages', 'openai-responses', 'openai-completions'],
  agy: ['anthropic-messages', 'openai-responses', 'openai-completions'],
  dsh: ['anthropic-messages', 'openai-responses', 'openai-completions'],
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

export function createVisualProfileBuilder({ React, Button }) {
  const h = React.createElement;
  const { useState } = React;

  return function VisualProfileBuilder({ t, jsonText, onChangeJson, hosts = [], disabled = false }) {
    const [sec, setSec] = useState('providers');
    const doc = pbSafeParse(jsonText);
    if (!doc) return null;

    const patch = mutator => {
      const clone = structuredClone(doc);
      mutator(clone);
      onChangeJson(JSON.stringify(clone, null, 2));
    };

    const providers = doc.model_config?.providers ?? {};
    const bindings = doc.model_config?.backend_bindings ?? {};
    const harnesses = doc.harnesses ?? {};
    const egress = Array.isArray(doc.egress_rules) ? doc.egress_rules : [];
    const mcp = doc.mcp_servers ?? {};
    const sandbox = doc.sandbox_spec ?? {};
    const installedTools = new Set(hosts.flatMap(host => Object.keys(host?.tools ?? {}).filter(k => Boolean(host.tools[k]))));

    const addPresetProvider = p => patch(d => {
      d.model_config ??= { providers: {} };
      d.model_config.providers ??= {};
      d.model_config.providers[p.route] = { api: p.api, baseURL: p.baseURL, apiKeyRef: p.apiKeyRef, displayName: p.label, models: [...p.models], reasoningEfforts: ['low', 'medium', 'high'] };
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
      ['sandbox', t.visualSecSandbox ?? 'Sandbox Spec', sandbox.image ? 1 : 0],
    ];

    return h('div', { className: 'as-visual-builder', 'data-testid': 'visual-profile-builder' },
      h('div', { className: 'as-chips as-builder-tabs', role: 'tablist' },
        ...tabs.map(([id, label, count]) => h(Button, {
          key: id, label: count > 0 ? `${label} (${count})` : label, small: true, pressed: sec === id,
          disabled, onClick: () => setSec(id), testId: `visual-tab-${id}`,
        }))),

      sec === 'providers' ? h('div', { className: 'as-section', style: { gap: '10px' } },
        h('div', { className: 'as-chips' },
          ...PB_PROVIDERS.map(p => h(Button, { key: p.id, label: `+ ${p.label}`, small: true, variant: 'ghost', disabled, onClick: () => addPresetProvider(p), testId: `visual-add-provider-${p.id}` })),
          h(Button, {
            label: '+ Custom', small: true, variant: 'ghost', disabled,
            onClick: () => addPresetProvider({ route: `gateway-${Object.keys(providers).length + 1}`, label: 'Custom Gateway', api: 'openai-completions', baseURL: 'https://api.example.com/v1', apiKeyRef: 'AGENT_STUDIO_GATEWAY_KEY', models: ['gpt-4o'] }),
          })),
        ...Object.entries(providers).map(([rKey, spec]) => h('div', { key: rKey, className: 'as-note', style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h('div', { className: 'as-head' },
            h('strong', { className: 'as-mono' }, rKey),
            h('select', {
              className: 'as-input', style: { width: 'auto' }, value: spec.api ?? 'openai-completions', disabled,
              onChange: e => patch(d => { d.model_config.providers[rKey].api = e.target.value; }),
            },
              h('option', { value: 'anthropic-messages' }, 'anthropic-messages'),
              h('option', { value: 'openai-responses' }, 'openai-responses'),
              h('option', { value: 'openai-completions' }, 'openai-completions')),
            h('input', {
              className: 'as-input as-mono as-grow', value: spec.baseURL ?? '', placeholder: 'https://api.example.com/v1', disabled,
              onChange: e => patch(d => { d.model_config.providers[rKey].baseURL = e.target.value; }),
            }),
            h(Button, {
              label: '✕', small: true, variant: 'danger', disabled,
              onClick: () => patch(d => {
                delete d.model_config.providers[rKey];
                for (const [b, bind] of Object.entries(d.model_config.backend_bindings ?? {})) if (bind?.provider === rKey) delete d.model_config.backend_bindings[b];
              }),
            })),
          h('div', { className: 'as-grid-2' },
            h('input', {
              className: 'as-input as-mono', value: spec.apiKeyRef ?? '', placeholder: 'AGENT_STUDIO_API_KEY', disabled,
              onChange: e => patch(d => { d.model_config.providers[rKey].apiKeyRef = e.target.value.toUpperCase(); }),
            }),
            h('input', {
              className: 'as-input as-mono',
              value: (spec.models ?? []).map(m => (typeof m === 'string' ? m : m?.id ?? '')).join(', '),
              placeholder: 'model-1, model-2', disabled,
              onChange: e => patch(d => { d.model_config.providers[rKey].models = e.target.value.split(',').map(s => s.trim()).filter(Boolean); }),
            })))),
        Object.keys(providers).length > 0 ? h('div', { className: 'as-note', style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h('strong', null, 'Agent Backend Routing'),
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
                h('option', { value: '' }, '(unbound)'),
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
                h('option', { value: '' }, 'Effort: Auto'),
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
        h('div', { className: 'as-actions' },
          h(Button, {
            label: '+ Allow provider domains', small: true, disabled,
            onClick: () => patch(d => {
              const doms = Object.values(d.model_config?.providers ?? {}).map(s => pbHostFromUrl(s?.baseURL)).filter(Boolean);
              d.egress_rules = pbMergeEgress(d.egress_rules, doms);
            }),
          }),
          h(Button, {
            label: '+ Allow GitHub / npm / PyPI / Go / Crates', small: true, disabled,
            onClick: () => patch(d => { d.egress_rules = pbMergeEgress(d.egress_rules, PB_DEV_HOSTS); }),
            testId: 'visual-egress-dev-bundle',
          }),
          h(Button, {
            label: '+ Rule', small: true, variant: 'ghost', disabled,
            onClick: () => patch(d => { d.egress_rules = [...(d.egress_rules ?? []), { match: 'example.com', action: 'direct' }]; }),
          })),
        ...egress.map((rule, idx) => h('div', { key: `${idx}:${rule.match}`, className: 'as-list-row' },
          h('input', {
            className: 'as-input as-mono as-grow', value: rule.match ?? '', placeholder: 'api.openai.com or *', disabled,
            onChange: e => patch(d => { d.egress_rules[idx].match = e.target.value; }),
          }),
          h('select', {
            className: 'as-input', style: { width: 'auto' }, value: rule.action ?? 'direct', disabled,
            onChange: e => patch(d => {
              const act = e.target.value;
              d.egress_rules[idx] = act === 'upstream_proxy'
                ? { match: rule.match, action: act, upstream: rule.upstream || 'http://proxy.internal:3128' }
                : { match: rule.match, action: act };
            }),
          },
            h('option', { value: 'direct' }, 'direct'),
            h('option', { value: 'upstream_proxy' }, 'upstream_proxy'),
            h('option', { value: 'deny' }, 'deny')),
          rule.action === 'upstream_proxy' ? h('input', {
            className: 'as-input as-mono', value: rule.upstream ?? '', placeholder: 'http://proxy:3128', disabled,
            onChange: e => patch(d => { d.egress_rules[idx].upstream = e.target.value; }),
          }) : null,
          h(Button, { label: '✕', small: true, variant: 'ghost', disabled, onClick: () => patch(d => { d.egress_rules.splice(idx, 1); }) })))) : null,

      sec === 'gitmcp' ? h('div', { className: 'as-section', style: { gap: '8px' } },
        h('div', { className: 'as-grid-2' },
          h('label', { className: 'as-field' },
            h('span', { className: 'as-label' }, 'Git hosts (comma-separated)'),
            h('input', {
              className: 'as-input as-mono', value: (doc.git?.hosts ?? []).join(', '), placeholder: 'github.com, gitlab.com', disabled,
              onChange: e => patch(d => {
                const list = e.target.value.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
                if (!list.length) { delete d.git; return; }
                d.git = { hosts: list, credentials: { token: d.git?.credentials?.token ?? 'AGENT_STUDIO_GIT_TOKEN' } };
              }),
            })),
          h('label', { className: 'as-field' },
            h('span', { className: 'as-label' }, 'Skills (comma-separated)'),
            h('input', {
              className: 'as-input as-mono', value: (doc.skills ?? []).join(', '), placeholder: 'github:org/skills/review', disabled,
              onChange: e => patch(d => {
                const list = e.target.value.split(',').map(s => s.trim()).filter(Boolean);
                if (list.length) d.skills = list; else delete d.skills;
              }),
            }))),
        h('div', { className: 'as-actions' },
          h(Button, {
            label: '+ Add HTTP MCP Server', small: true, variant: 'ghost', disabled,
            onClick: () => patch(d => {
              d.mcp_servers ??= {};
              d.mcp_servers[`mcp-${Object.keys(d.mcp_servers).length + 1}`] = { transport: 'http', url: 'https://mcp.example.com/sse', credentials: { AUTHORIZATION: 'AGENT_STUDIO_MCP_TOKEN' } };
            }),
          })),
        ...Object.entries(mcp).map(([mName, mSpec]) => h('div', { key: mName, className: 'as-list-row' },
          h('code', { className: 'as-mono' }, mName),
          h('input', {
            className: 'as-input as-mono as-grow', value: mSpec.url ?? '', placeholder: 'https://mcp.example.com', disabled,
            onChange: e => patch(d => { d.mcp_servers[mName].url = e.target.value; }),
          }),
          h(Button, { label: '✕', small: true, variant: 'ghost', disabled, onClick: () => patch(d => { delete d.mcp_servers[mName]; if (!Object.keys(d.mcp_servers).length) delete d.mcp_servers; }) })))) : null,

      sec === 'sandbox' ? h('div', { className: 'as-grid-2' },
        h('label', { className: 'as-field' },
          h('span', { className: 'as-label' }, t.sandboxImage ?? 'Default Sandbox Image'),
          h('input', {
            className: 'as-input as-mono', value: sandbox.image ?? '', placeholder: 'agent-studio-sandbox:local', disabled,
            onChange: e => patch(d => {
              d.sandbox_spec ??= {};
              if (e.target.value.trim()) d.sandbox_spec.image = e.target.value.trim(); else delete d.sandbox_spec.image;
            }),
          })),
        h('div', { className: 'as-grid-2' },
          h('label', { className: 'as-field' },
            h('span', { className: 'as-label' }, 'CPU Cores'),
            h('input', {
              className: 'as-input as-mono', type: 'number', min: 1, max: 128, value: sandbox.cpus ?? '', placeholder: '4', disabled,
              onChange: e => patch(d => {
                d.sandbox_spec ??= {};
                const v = Number(e.target.value);
                if (v > 0) d.sandbox_spec.cpus = v; else delete d.sandbox_spec.cpus;
              }),
            })),
          h('label', { className: 'as-field' },
            h('span', { className: 'as-label' }, 'Memory (MB)'),
            h('input', {
              className: 'as-input as-mono', type: 'number', min: 256, step: 256, value: sandbox.memory_mb ?? '', placeholder: '4096', disabled,
              onChange: e => patch(d => {
                d.sandbox_spec ??= {};
                const v = Number.parseInt(e.target.value, 10);
                if (v >= 256) d.sandbox_spec.memory_mb = v; else delete d.sandbox_spec.memory_mb;
              }),
            })))) : null);
  };
}
