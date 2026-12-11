// Profiles tab components: templates, credential references, document export/import, and single-version editor.
import { createHostSyncFeedback } from './hosts-tab.mjs';

const anthropic = { api: 'anthropic-messages', baseURL: 'https://models.example.com/anthropic', apiKeyRef: 'AGENT_STUDIO_CLAUDE_TOKEN', models: ['claude-sonnet-4-6', 'claude-opus-4-6'] };
const openai = { api: 'openai-responses', baseURL: 'https://models.example.com/openai', apiKeyRef: 'AGENT_STUDIO_CODEX_KEY', models: ['gpt-5-codex'] };
const claudeBinding = { provider: 'anthropic', model: anthropic.models[0] };
const codexBinding = { provider: 'openai', model: openai.models[0] };
const catalog = (providers, backend_bindings) => ({ model_config: { providers, backend_bindings } });
export const TEMPLATES = {
  claude: catalog({ anthropic }, { 'claude-code': claudeBinding }),
  codex: catalog({ openai }, { codex: codexBinding }),
  both: catalog({ anthropic, openai }, { 'claude-code': claudeBinding, codex: codexBinding }),
};
TEMPLATES.git = { backends: {}, git: { hosts: ['github.com', 'gitlab.com'], credentials: { token: 'AGENT_STUDIO_GIT_TOKEN' } } };
TEMPLATES.enterprise = {
  backends: {},
  egress_rules: [
    { match: '*.internal.corp', action: 'direct' },
    { match: 'github.com', action: 'upstream_proxy', upstream: 'http://corp-proxy:3128', credential_ref: 'AGENT_STUDIO_PROXY_CRED' },
    { match: '*', action: 'deny' },
  ],
  ...catalog({ anthropic, openai }, {
    'claude-code': claudeBinding, codex: codexBinding, agy: codexBinding, opencode: claudeBinding,
  }),
  skills: ['github:team/skills/review'],
  mcp_servers: { docs: { transport: 'http', url: 'https://mcp.example.com/docs', credentials: { AUTHORIZATION: 'AGENT_STUDIO_MCP_TOKEN' } } },
  plugins: [
    { name: 'github-ops', backend: 'claude-code', source_kind: 'github', host: 'github.com', repo: 'org/claude-plugin', ref: 'main', credential_ref: 'AGENT_STUDIO_GITHUB_PLUGIN' },
    { name: 'gitlab-ops', backend: 'opencode', source_kind: 'gitlab', host: 'gitlab.com', repo: 'group/opencode-plugin', ref: 'main', credential_ref: 'AGENT_STUDIO_GITLAB_PLUGIN' },
  ],
  sandbox_spec: { image: 'ghcr.io/deepseek-ai/agent-studio-sandbox:latest', cpus: 4, memory_mb: 4096, pids_limit: 512 },
};
const PROFILE_TEMPLATE = JSON.stringify(TEMPLATES.claude, null, 2);

export function profileEditorText(content) {
  const backends = content?.backends;
  // Normalization drops empty legacy entries. Offer the editable env map without
  // seeding an override (or a second credential) alongside the model catalog.
  if (content?.model_config?.backend_bindings?.['claude-code'] && backends &&
      typeof backends === 'object' && !Array.isArray(backends) &&
      !Object.hasOwn(backends, 'claude') && !Object.hasOwn(backends, 'claude-code')) {
    return JSON.stringify({ ...content, backends: { ...backends, claude: { env: {} } } }, null, 2);
  }
  return JSON.stringify(content, null, 2);
}
const jsonProblem = text => { try { JSON.parse(text); return null; } catch (error) { return String(error.message); } };

export function createProfilesTab({ React, call, Button, Field, TextInput, Menu, Empty, SectionHead }) {
  const h = React.createElement;
  const { useState, useEffect, useCallback, useRef } = React;
  const useHostSyncFeedback = createHostSyncFeedback({ React, call, Button });

  function CredentialRows({ t, profile, run, busy, onDone }) {
    const [check, setCheck] = useState(null);
    const [values, setValues] = useState({});
    const alive = useRef(true);
    const load = useCallback(async () => {
      try {
        const result = await call('profile.check', { profile_id: profile.profile_id });
        if (alive.current) setCheck(result);
      } catch (failure) {
        console.warn('profile.check failed', failure);
      }
    }, [profile.profile_id, profile.digest]);
    useEffect(() => { alive.current = true; load(); return () => { alive.current = false; }; }, [load]);
    const refs = [...new Map((check?.credentials ?? []).map(entry => [entry.ref, entry])).values()];
    if (check && refs.length === 0) return h('div', { className: 'as-muted' }, t.noCredentials);
    const changed = async () => { await load(); await onDone?.(); };
    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
      ...refs.map(entry => h('div', { key: entry.ref, className: 'as-cred', 'data-testid': 'credential-row', 'data-ref': entry.ref },
        h('code', { className: 'as-mono' }, entry.ref),
        h('span', { className: 'as-chip', 'data-tone': entry.configured ? 'ok' : 'warn', 'data-testid': 'credential-state', 'data-configured': String(entry.configured) }, entry.configured ? t.isSet : t.notSet),
        h('input', {
          type: 'password', className: 'as-input as-cred-input', placeholder: t.credentialValue, autoComplete: 'new-password',
          value: values[entry.ref] ?? '', 'data-testid': 'credential-input',
          onChange: event => setValues(current => ({ ...current, [entry.ref]: event.target.value })),
        }),
        h(Button, {
          label: t.setValue, small: true, disabled: busy !== null || !(values[entry.ref] ?? '').length, testId: 'credential-save',
          onClick: () => run(`credential:${entry.ref}`, async () => {
            await call('credential.set', { ref: entry.ref, value: values[entry.ref] });
            setValues(current => ({ ...current, [entry.ref]: '' }));
            await changed();
          }),
        }),
        entry.configured ? h(Button, {
          label: t.clearValue, small: true, variant: 'danger', disabled: busy !== null, testId: 'credential-remove',
          onClick: () => run(`credential:${entry.ref}`, async () => { await call('credential.unset', { ref: entry.ref }); await changed(); }),
        }) : h('span', null))));
  }

  function ProfileDocuments({ t, run, busy, onDone }) {
    const [plan, setPlan] = useState(null);
    const picker = useRef(null);
    const exportAll = () => run('profile-export', async () => {
      const document_ = await call('profile.export');
      const url = URL.createObjectURL(new Blob([JSON.stringify(document_, null, 2) + '\n'], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url; link.download = 'agent-studio-profiles.json'; document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    });
    const choose = event => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;
      run('profile-import-plan', async () => {
        const document_ = JSON.parse(await file.text());
        const preview = await call('profile.import', { document: document_, dry_run: true });
        setPlan({ document: document_, results: preview.results });
      });
    };
    const verbs = { create: t.importCreate, update: t.importUpdate, unchanged: t.importUnchanged };
    const changes = plan?.results.filter(item => item.action !== 'unchanged').length ?? 0;
    return h(React.Fragment, null,
      h('input', { type: 'file', accept: '.json,application/json', ref: picker, onChange: choose, 'data-testid': 'profile-import-file', style: { display: 'none' } }),
      h(Button, { label: t.exportProfiles, disabled: busy === 'profile-export', onClick: exportAll, testId: 'profile-export' }),
      h(Button, { label: t.importProfiles, disabled: busy === 'profile-import-plan', onClick: () => picker.current?.click(), testId: 'profile-import' }),
      plan ? h('div', { className: 'as-card', style: { flexBasis: '100%' }, 'data-testid': 'profile-import-plan' },
        h('strong', null, t.importPlan),
        ...plan.results.map(item => h('div', { key: item.name, 'data-testid': 'profile-import-row', 'data-name': item.name, 'data-action': item.action }, `${verbs[item.action] ?? item.action} ${item.name}`)),
        changes === 0 ? h('div', { className: 'as-muted' }, t.importNothing) : null,
        h('div', { className: 'as-actions' },
          h(Button, {
            label: t.importApply, variant: 'primary', disabled: changes === 0 || busy === 'profile-import', testId: 'profile-import-apply',
            onClick: () => run('profile-import', async () => { await call('profile.import', { document: plan.document }); setPlan(null); await onDone(); }),
          }),
          h(Button, { label: t.cancel, onClick: () => setPlan(null), testId: 'profile-import-cancel' }))) : null);
  }

  function ProfileRow({ t, profile, hostNames, run, busy, onDone }) {
    const [editing, setEditing] = useState(false);
    const [text, setText] = useState('');
    const { callWithFeedback, feedback } = useHostSyncFeedback({ t, run, busy, onDone, hostName: hostNames });
    const key = name => `${name}:${profile.profile_id}`;
    const users = profile.hosts.map(id => hostNames(id)).filter(Boolean);
    const invalid = editing ? jsonProblem(text) : null;
    return h('div', { className: 'as-card', 'data-testid': 'profile', 'data-profile': profile.name },
      h('div', { className: 'as-head' },
        h('span', { className: 'as-title' }, profile.name),
        h('span', { className: 'as-chip as-mono', 'data-testid': 'profile-digest' }, profile.digest?.slice(0, 8) ?? ''),
        h('span', { className: 'as-muted as-grow' }, `${t.usedBy}: ${users.length ? users.join(', ') : t.noHostUses}`),
        h('div', { className: 'as-actions' },
          h(Button, { label: editing ? t.cancel : t.edit, small: true, onClick: () => { if (!editing) setText(profileEditorText(profile.content)); setEditing(!editing); }, testId: 'profile-edit' }),
          h(Menu, {
            label: t.moreActions, testId: 'profile-menu', items: [{
              label: t.remove, danger: true, testId: 'profile-remove', disabled: busy === key('remove'),
              onClick: () => { if (globalThis.confirm(t.confirmRemoveProfile)) run(key('remove'), async () => { await call('profile.remove', { profile_id: profile.profile_id }); await onDone(); }); },
            }],
          }))),
      editing ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        h('textarea', { className: 'as-input', style: { minHeight: '160px', fontFamily: 'var(--as-mono)', fontSize: '12px' }, value: text, spellCheck: false, 'data-testid': 'profile-content', onChange: event => setText(event.target.value) }),
        invalid !== null ? h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert', 'data-testid': 'profile-json-error' }, `${t.jsonInvalid} ${invalid}`) : null,
        h('div', { className: 'as-actions' }, h(Button, {
          label: t.save, variant: 'primary', disabled: busy !== null || invalid !== null, testId: 'profile-save',
          onClick: () => run(key('save'), async () => { await callWithFeedback('profile.update', { profile_id: profile.profile_id, content: JSON.parse(text) }); setEditing(false); await onDone(); }),
        }))) : null,
      feedback,
      h(CredentialRows, { t, profile, run, busy, onDone }));
  }

  function NewProfile({ t, run, busy, onDone, onClose }) {
    const [name, setName] = useState('');
    const [text, setText] = useState(PROFILE_TEMPLATE);
    const invalid = jsonProblem(text);
    const ready = busy !== 'profile-create' && name.trim() !== '' && invalid === null;
    const submit = () => {
      if (!ready) return;
      run('profile-create', async () => { await call('profile.create', { name: name.trim(), content: JSON.parse(text) }); setName(''); setText(PROFILE_TEMPLATE); await onDone(); onClose(); });
    };
    const template = key => JSON.stringify(TEMPLATES[key], null, 2);
    return h('form', { className: 'as-card', 'data-testid': 'new-profile', noValidate: true, onSubmit: event => { event.preventDefault(); submit(); } },
      h('div', { className: 'as-head' }, h('strong', { className: 'as-title as-grow' }, t.newProfile), h(Button, { label: t.cancel, variant: 'ghost', small: true, onClick: onClose, testId: 'new-profile-close' })),
      h(Field, { label: t.profileName }, h(TextInput, { value: name, onChange: setName, testId: 'profile-name', placeholder: 'team-endpoint', autoFocus: true })),
      h('div', { className: 'as-head' }, h('span', { className: 'as-muted' }, t.startFrom),
        ...[['claude', t.templateClaude], ['codex', t.templateCodex], ['both', t.templateBoth], ['git', t.templateGit], ['enterprise', t.templateEnterprise]].map(([key, label]) =>
          h(Button, { key, label, small: true, onClick: () => setText(template(key)), testId: `profile-template-${key}` }))),
      h(Field, { label: t.profileContent, help: t.profileContentHelp },
        h('textarea', { className: 'as-input', style: { minHeight: '150px', fontFamily: 'var(--as-mono)', fontSize: '12px' }, value: text, spellCheck: false, 'data-testid': 'new-profile-content', onChange: event => setText(event.target.value) })),
      invalid !== null ? h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert', 'data-testid': 'new-profile-json-error' }, `${t.jsonInvalid} ${invalid}`) : null,
      h('div', { className: 'as-actions' }, h(Button, { label: t.save, variant: 'primary', submit: true, disabled: !ready, testId: 'profile-create' })));
  }

  return function ProfilesTab({ t, data, hostName, run, busy, load }) {
    const [adding, setAdding] = useState(false);
    const open = h(Button, { label: t.newProfile, variant: 'primary', onClick: () => setAdding(true), testId: 'new-profile-open' });
    const empty = data.loaded && data.profiles.length === 0;
    return h('div', { className: 'as-section' },
      h(SectionHead, { title: t.profiles, count: data.profiles.length },
        h('div', { className: 'as-actions' }, h(ProfileDocuments, { t, run, busy, onDone: load }), adding ? null : open)),
      h('div', { className: 'as-muted' }, `${t.profilesHint} ${t.profilesApply}`),
      h('div', { className: 'as-note', 'data-tone': 'warn', 'data-testid': 'token-note' }, t.tokenNote),
      adding ? h(NewProfile, { t, run, busy, onDone: load, onClose: () => setAdding(false) }) : null,
      !data.loaded ? h('div', { className: 'as-muted' }, t.loading)
        : empty ? (adding ? null : h(Empty, { text: t.noProfiles }))
        : data.profiles.map(profile => h(ProfileRow, { key: profile.profile_id, t, profile, hostNames: hostName, run, busy, onDone: load })));
  };
}
