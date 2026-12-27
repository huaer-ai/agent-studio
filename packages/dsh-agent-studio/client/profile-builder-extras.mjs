// Sub-panels for VisualProfileBuilder: Git/MCP (HTTP + Stdio), Managed Git Plugins, and Sandbox Spec (v1.1).
// Inlined into profiles-tab.mjs via profile-builder.mjs; top-level identifiers use `pbe` prefix.

function pbeNextMcpId(map, prefix) {
  let n = 1;
  while (Object.hasOwn(map, `${prefix}-${n}`)) n += 1;
  return `${prefix}-${n}`;
}

export function pbeRenderGitMcp({ h, Button, SecretRefInput, t, doc, mcp, disabled, patch, credMap, secretDrafts, setDraftVal, listField, markSaved }) {
  const bindList = (key, items, opts) => (typeof listField === 'function'
    ? listField(key, items, opts)
    : { value: items.join(opts.joiner ?? ', '), onChange: e => opts.onCommit(opts.parse(e.target.value)) });
  return h('div', { className: 'as-section', style: { gap: '8px' } },
    h('div', { className: 'as-grid-2' },
      h('label', { className: 'as-field' },
        h('span', { className: 'as-label' }, t.pbGitHosts ?? 'Git hosts (comma-separated)'),
        h('input', {
          className: 'as-input as-mono', placeholder: 'github.com, gitlab.com', disabled,
          ...bindList('git:hosts', doc.git?.hosts ?? [], {
            parse: raw => raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
            onCommit: list => patch(d => {
              if (!list.length) { delete d.git; return; }
              d.git = { hosts: list, credentials: { token: d.git?.credentials?.token ?? 'AGENT_STUDIO_GIT_TOKEN' } };
            }),
          }),
        })),
      h('label', { className: 'as-field' },
        h('span', { className: 'as-label' }, t.pbSkills ?? 'Global skills (comma-separated)'),
        h('input', {
          className: 'as-input as-mono', placeholder: 'github:org/skills/review', disabled,
          ...bindList('profile:skills', doc.skills ?? [], {
            parse: raw => raw.split(',').map(s => s.trim()).filter(Boolean),
            onCommit: list => patch(d => {
              if (list.length) d.skills = list; else delete d.skills;
            }),
          }),
        }))),
    doc.git ? h(SecretRefInput, {
      t, compact: true, disabled, label: 'Git Token',
      refName: doc.git.credentials?.token ?? 'AGENT_STUDIO_GIT_TOKEN',
      onChangeRef: val => patch(d => { d.git.credentials = { token: val.trim() || 'AGENT_STUDIO_GIT_TOKEN' }; }),
      value: secretDrafts.git ?? '', onChangeValue: v => setDraftVal('git', v),
      configured: credMap[doc.git.credentials?.token ?? 'AGENT_STUDIO_GIT_TOKEN']?.configured === true,
      onSaved: markSaved, testIdPrefix: 'pb-git-secret',
    }) : null,
    h('div', { className: 'as-actions' },
      h(Button, {
        label: t.pbAddHttpMcp ?? '+ Add HTTP MCP', small: true, variant: 'ghost', disabled, testId: 'pb-add-http-mcp',
        onClick: () => patch(d => {
          d.mcp_servers ??= {};
          d.mcp_servers[pbeNextMcpId(d.mcp_servers, 'mcp')] = { transport: 'http', url: 'https://mcp.example.com/sse', credentials: { AUTHORIZATION: 'AGENT_STUDIO_MCP_TOKEN' } };
        }),
      }),
      h(Button, {
        label: t.pbAddStdioMcp ?? '+ Add Stdio MCP', small: true, variant: 'ghost', disabled, testId: 'pb-add-stdio-mcp',
        onClick: () => patch(d => {
          d.mcp_servers ??= {};
          d.mcp_servers[pbeNextMcpId(d.mcp_servers, 'stdio')] = { transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/workspace'] };
        }),
      })),
    ...Object.entries(mcp).map(([mName, mSpec]) => h('div', { key: mName, className: 'as-note', style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
      h('div', { className: 'as-list-row', style: { padding: 0 } },
        h('code', { className: 'as-mono' }, mName),
        h('span', { className: 'as-chip' }, mSpec.transport ?? 'http'),
        mSpec.transport === 'stdio'
          ? h('input', {
              className: 'as-input as-mono', style: { maxWidth: '140px' }, value: mSpec.command ?? '', placeholder: t.pbMcpCommand ?? 'npx', disabled,
              onChange: e => patch(d => { d.mcp_servers[mName].command = e.target.value; }),
            })
          : h('input', {
              className: 'as-input as-mono as-grow', value: mSpec.url ?? '', placeholder: 'https://mcp.example.com', disabled,
              onChange: e => patch(d => { d.mcp_servers[mName].url = e.target.value; }),
            }),
        mSpec.transport === 'stdio' ? h('input', {
          className: 'as-input as-mono as-grow', placeholder: t.pbMcpArgs ?? 'args…', disabled,
          ...bindList(`mcp:args:${mName}`, Array.isArray(mSpec.args) ? mSpec.args : [], {
            joiner: ' ',
            parse: raw => raw.split(/\s+/).filter(Boolean),
            onCommit: args => patch(d => {
              if (args.length) d.mcp_servers[mName].args = args; else delete d.mcp_servers[mName].args;
            }),
          }),
        }) : null,
        h(Button, { label: '✕', small: true, variant: 'ghost', disabled, onClick: () => patch(d => { delete d.mcp_servers[mName]; if (!Object.keys(d.mcp_servers).length) delete d.mcp_servers; }) })),
      mSpec.transport !== 'stdio' ? h(SecretRefInput, {
        t, compact: true, disabled, label: 'Authorization',
        refName: mSpec.credentials?.AUTHORIZATION ?? '', defaultRef: 'AGENT_STUDIO_MCP_TOKEN',
        onChangeRef: val => patch(d => {
          if (val.trim()) d.mcp_servers[mName].credentials = { ...(d.mcp_servers[mName].credentials ?? {}), AUTHORIZATION: val.trim() };
          else delete d.mcp_servers[mName].credentials;
        }),
        value: secretDrafts[`mcp:${mName}`] ?? '', onChangeValue: v => setDraftVal(`mcp:${mName}`, v),
        configured: mSpec.credentials?.AUTHORIZATION ? credMap[mSpec.credentials.AUTHORIZATION]?.configured === true : false,
        onSaved: markSaved, testIdPrefix: `pb-mcp-secret-${mName}`,
      }) : null)));
}

export function pbeRenderPlugins({ h, Button, SecretRefInput, t, plugins, disabled, patch, credMap, secretDrafts, setDraftVal, dropPluginDraft, markSaved }) {
  return h('div', { className: 'as-section', style: { gap: '8px' }, 'data-testid': 'pb-plugins-section' },
    h('div', { className: 'as-actions' },
      h(Button, {
        label: t.pbAddPlugin ?? '+ Add Git plugin', small: true, variant: 'ghost', disabled, testId: 'pb-add-plugin',
        onClick: () => patch(d => {
          d.plugins = [...(d.plugins ?? []), { name: `plugin-${(d.plugins?.length ?? 0) + 1}`, backend: 'claude-code', source_kind: 'github', host: 'github.com', repo: 'org/claude-plugin', ref: 'main' }];
        }),
      })),
    plugins.length === 0 ? h('div', { className: 'as-muted' }, t.pbPluginsEmpty ?? 'No managed plugins configured yet.') : null,
    ...plugins.map((pl, idx) => h('div', { key: idx, className: 'as-note', style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
      h('div', { className: 'as-head' },
        h('input', {
          className: 'as-input as-mono', style: { maxWidth: '140px' }, value: pl.name ?? '', placeholder: 'plugin-name', disabled,
          onChange: e => patch(d => { d.plugins[idx].name = e.target.value; }),
        }),
        h('select', {
          className: 'as-input', style: { width: 'auto' }, value: pl.backend ?? 'claude-code', disabled,
          onChange: e => patch(d => { d.plugins[idx].backend = e.target.value; }),
        },
          h('option', { value: 'claude-code' }, 'claude-code'),
          h('option', { value: 'opencode' }, 'opencode')),
        h('select', {
          className: 'as-input', style: { width: 'auto' }, value: pl.source_kind ?? 'github', disabled,
          onChange: e => patch(d => {
            const kind = e.target.value;
            d.plugins[idx].source_kind = kind;
            if (kind === 'github') d.plugins[idx].host = 'github.com';
            else if (kind === 'gitlab') d.plugins[idx].host = 'gitlab.com';
          }),
        },
          h('option', { value: 'github' }, 'github'),
          h('option', { value: 'gitlab' }, 'gitlab'),
          h('option', { value: 'git' }, 'git')),
        h('input', {
          className: 'as-input as-mono as-grow',
          value: pl.source_kind === 'git' ? (pl.source ?? '') : (pl.repo ?? ''),
          placeholder: pl.source_kind === 'git' ? 'https://git.example.com/org/repo.git' : 'org/repo', disabled,
          onChange: e => patch(d => {
            if (d.plugins[idx].source_kind === 'git') d.plugins[idx].source = e.target.value;
            else d.plugins[idx].repo = e.target.value;
          }),
        }),
        h('input', {
          className: 'as-input as-mono', style: { maxWidth: '90px' }, value: pl.ref ?? 'main', placeholder: 'main', disabled,
          onChange: e => patch(d => { d.plugins[idx].ref = e.target.value; }),
        }),
        h(Button, { label: '✕', small: true, variant: 'ghost', disabled, onClick: () => { dropPluginDraft?.(idx); patch(d => { d.plugins.splice(idx, 1); if (!d.plugins.length) delete d.plugins; }); } })),
      h(SecretRefInput, {
        t, compact: true, disabled, label: 'Token Ref',
        refName: pl.credential_ref ?? '', defaultRef: 'AGENT_STUDIO_PLUGIN_TOKEN',
        onChangeRef: val => patch(d => {
          if (val.trim()) d.plugins[idx].credential_ref = val.trim();
          else delete d.plugins[idx].credential_ref;
        }),
        value: secretDrafts[`pl:${idx}`] ?? '', onChangeValue: v => setDraftVal(`pl:${idx}`, v),
        configured: pl.credential_ref ? credMap[pl.credential_ref]?.configured === true : false,
        onSaved: markSaved, testIdPrefix: `pb-plugin-secret-${idx}`,
      }))));
}

export function pbeRenderSandbox({ h, SecretRefInput, t, sandbox, disabled, patch, credMap, secretDrafts, setDraftVal, markSaved }) {
  return h('div', { className: 'as-section', style: { gap: '8px' } },
    h('div', { className: 'as-grid-2' },
      h('label', { className: 'as-field' },
        h('span', { className: 'as-label' }, t.sandboxImage ?? 'Default Sandbox Image'),
        h('input', {
          className: 'as-input as-mono', value: sandbox.image ?? '', placeholder: 'agent-studio-sandbox:local', disabled,
          onChange: e => patch(d => {
            d.sandbox_spec ??= {};
            if (e.target.value.trim()) d.sandbox_spec.image = e.target.value.trim(); else delete d.sandbox_spec.image;
          }),
        })),
      h('label', { className: 'as-field' },
        h('span', { className: 'as-label' }, t.pbRegistryServer ?? 'Private registry host'),
        h('input', {
          className: 'as-input as-mono', value: sandbox.registry_server ?? '', placeholder: 'ghcr.io', disabled,
          onChange: e => patch(d => {
            d.sandbox_spec ??= {};
            if (e.target.value.trim()) d.sandbox_spec.registry_server = e.target.value.trim(); else delete d.sandbox_spec.registry_server;
          }),
        }))),
    h('div', { className: 'as-form' },
      h('label', { className: 'as-field' },
        h('span', { className: 'as-label' }, t.pbCpuCores ?? 'CPU cores'),
        h('input', {
          className: 'as-input as-mono', type: 'number', min: 1, max: 128, value: sandbox.cpus ?? '', placeholder: '4', disabled,
          onChange: e => patch(d => {
            d.sandbox_spec ??= {};
            const v = Number(e.target.value);
            if (v > 0) d.sandbox_spec.cpus = v; else delete d.sandbox_spec.cpus;
          }),
        })),
      h('label', { className: 'as-field' },
        h('span', { className: 'as-label' }, t.pbMemoryMb ?? 'Memory (MB)'),
        h('input', {
          className: 'as-input as-mono', type: 'number', min: 256, step: 256, value: sandbox.memory_mb ?? '', placeholder: '4096', disabled,
          'data-testid': 'pb-sandbox-memory',
          onChange: e => patch(d => {
            d.sandbox_spec ??= {};
            const v = Number.parseInt(e.target.value, 10);
            if (Number.isFinite(v) && v > 0) d.sandbox_spec.memory_mb = v; else delete d.sandbox_spec.memory_mb;
          }),
          onBlur: e => patch(d => {
            const v = Number.parseInt(e.target.value, 10);
            if (Number.isFinite(v) && v > 0 && v < 256) { d.sandbox_spec ??= {}; d.sandbox_spec.memory_mb = 256; }
          }),
        })),
      h('label', { className: 'as-field' },
        h('span', { className: 'as-label' }, t.pbPidsLimit ?? 'PIDs limit'),
        h('input', {
          className: 'as-input as-mono', type: 'number', min: 32, step: 32, value: sandbox.pids_limit ?? '', placeholder: '512', disabled,
          'data-testid': 'pb-sandbox-pids',
          onChange: e => patch(d => {
            d.sandbox_spec ??= {};
            const v = Number.parseInt(e.target.value, 10);
            if (Number.isFinite(v) && v > 0) d.sandbox_spec.pids_limit = v; else delete d.sandbox_spec.pids_limit;
          }),
          onBlur: e => patch(d => {
            const v = Number.parseInt(e.target.value, 10);
            if (Number.isFinite(v) && v > 0 && v < 32) { d.sandbox_spec ??= {}; d.sandbox_spec.pids_limit = 32; }
          }),
        }))),
    sandbox.image || sandbox.registry_server ? h(SecretRefInput, {
      t, compact: true, disabled, label: t.pbRegistryCred ?? 'Registry credential',
      refName: sandbox.registry_credential_ref ?? '', defaultRef: 'AGENT_STUDIO_REGISTRY_AUTH',
      onChangeRef: val => patch(d => {
        d.sandbox_spec ??= {};
        if (val.trim()) d.sandbox_spec.registry_credential_ref = val.trim();
        else delete d.sandbox_spec.registry_credential_ref;
      }),
      value: secretDrafts.reg ?? '', onChangeValue: v => setDraftVal('reg', v),
      configured: sandbox.registry_credential_ref ? credMap[sandbox.registry_credential_ref]?.configured === true : false,
      onSaved: markSaved, testIdPrefix: 'pb-registry-secret',
    }) : null);
}
