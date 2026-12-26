// Profiles tab components: Visual Configurator, 1-Click Quick Setup, templates, credential references (#60, #63), document export/import, and single-version optimistic-CAS editor (#34, #62).
import { createHostSyncFeedback } from './hosts-tab.mjs';
import { createQuickSetupCard } from './quick-setup-card.mjs';
export { createQuickSetupCard };
import { createVisualProfileBuilder } from './profile-builder.mjs';
import { edCollectProfileDenied } from './egress-denied-card.mjs';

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
  sandbox_spec: { image: 'agent-studio-sandbox:local', cpus: 4, memory_mb: 4096, pids_limit: 512 },
};
const PROFILE_TEMPLATE = JSON.stringify(TEMPLATES.claude, null, 2);

const M8_UI_PRESETS = Object.freeze([
  ['grok-build', 'Grok Build', { protocol: 'ndjson', executable: 'grok', args: ['--output-format', 'stream-json'], print_args: ['-p', '--output-format', 'stream-json'], model_flag: '--model', prompt_mode: 'arg' }],
  ['muse-code', 'Muse Code (ACP)', { protocol: 'acp', executable: 'muse', args: ['acp'], prompt_mode: 'acp' }],
  ['cursor-cli', 'Cursor CLI', { protocol: 'ndjson', executable: 'cursor-agent', args: ['--output-format', 'stream-json'], print_args: ['-p', '--output-format', 'stream-json'], model_flag: '--model', prompt_mode: 'arg' }],
  ['kimi-cli', 'Kimi CLI (ACP)', { protocol: 'acp', executable: 'kimi', args: ['--acp'], prompt_mode: 'acp' }],
  ['pi-cli', 'Pi CLI', { protocol: 'ndjson', executable: 'pi', args: ['--mode', 'json'], print_args: ['--mode', 'json', '-p'], model_flag: '--model', session_flag: '--session', prompt_mode: 'arg' }],
]);

function insertHarnessPresetJson(rawJson, presetId, spec) {
  try {
    const doc = JSON.parse(rawJson || '{}');
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return rawJson;
    const harnesses = (doc.harnesses && typeof doc.harnesses === 'object' && !Array.isArray(doc.harnesses)) ? { ...doc.harnesses } : {};
    harnesses[presetId] = spec;
    return JSON.stringify({ ...doc, harnesses }, null, 2);
  } catch (err) {
    void err;
    return rawJson;
  }
}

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

export function createProfilesTab({ React, useFormOpener, call, Button, Field, TextInput, Problem, Menu, Empty, SectionHead }) {
  const h = React.createElement;
  const { useState, useEffect, useCallback = fn => fn, useRef = init => ({ current: init }) } = React;
  const useHostSyncFeedback = createHostSyncFeedback({ React, call, Button });
  const QuickSetupCard = createQuickSetupCard({ React, call, Button, Problem });
  const VisualProfileBuilder = createVisualProfileBuilder({ React, call, Button });

  function CredentialRows({ t, profile, boundHosts, run, busy, onDone, callWithFeedback, credVersion, onCredChanged, staleCheck }) {
    const [check, setCheck] = useState(null);
    const [checkError, setCheckError] = useState(null);
    const [values, setValues] = useState({});
    const alive = useRef(true);
    const checkSeq = useRef(0);
    const checkCtrl = useRef(null);
    const loadCheck = useCallback(async () => {
      checkCtrl.current?.abort();
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      checkCtrl.current = ctrl;
      const seq = ++checkSeq.current;
      try {
        const result = await call('profile.check', { profile_id: profile.profile_id }, { signal: ctrl?.signal ?? null });
        if (alive.current && checkSeq.current === seq) { setCheck(result); setCheckError(null); }
      } catch (failure) {
        if (alive.current && checkSeq.current === seq && failure?.code !== 'aborted') setCheckError(failure);
      }
    }, [profile.profile_id, profile.digest, credVersion]);
    useEffect(() => {
      alive.current = true;
      loadCheck();
      return () => { alive.current = false; checkCtrl.current?.abort(); };
    }, [loadCheck]);
    const refs = [...new Map((check?.credentials ?? []).map(entry => [entry.ref, entry])).values()];
    const changed = async () => { if (onCredChanged) onCredChanged(); else await loadCheck(); await onDone?.(); };
    const invokeCred = (method, payload) => callWithFeedback ? callWithFeedback(method, payload) : call(method, payload);
    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
      staleCheck && t.profileCheckStale ? h('div', { className: 'as-note', 'data-tone': 'warn', role: 'status', 'data-testid': 'profile-check-stale' }, t.profileCheckStale) : null,
      checkError ? h(Problem, { t, error: checkError, className: 'as-note', testId: 'credential-check-error' }) : null,
      check?.provider_available === false && t.profileProviderUnavailable ? h('div', { className: 'as-note', 'data-tone': 'warn', role: 'status', 'data-testid': 'profile-provider-unavailable' }, t.profileProviderUnavailable) : null,
      check?.compatibility_error ? h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert', 'data-testid': 'profile-compat-error' },
        h('div', null, t.profileIncompatible ?? 'Incompatible profile:'),
        h('div', { className: 'as-mono' }, `${check.compatibility_error.code ?? ''}: ${check.compatibility_error.message ?? ''}`)) : null,
      check && refs.length === 0 ? h('div', { className: 'as-muted', 'data-testid': 'profile-no-creds-hint' },
        t.noCredentials,
        t.noCredentialsUnifiedHint ? ` ${t.noCredentialsUnifiedHint}` : '')
        : refs.map(entry => h('div', { key: entry.ref, className: 'as-cred', 'data-testid': 'credential-row', 'data-ref': entry.ref },
          h('code', { className: 'as-mono' }, entry.ref),
          h('span', { className: 'as-chip', 'data-tone': entry.configured ? 'ok' : 'warn', 'data-testid': 'credential-state', 'data-configured': String(entry.configured) }, entry.configured ? t.isSet : t.notSet),
          h('input', {
            type: 'password', className: 'as-input as-cred-input', placeholder: t.credentialValue, autoComplete: 'new-password',
            'aria-label': `${t.credentialValue} (${entry.ref})`,
            value: values[entry.ref] ?? '', 'data-testid': 'credential-input',
            onChange: event => setValues(current => ({ ...current, [entry.ref]: event.target.value })),
            onKeyDown: event => {
              if (event.key === 'Enter' && busy === null && (values[entry.ref] ?? '').length) {
                event.preventDefault();
                run(`credential:${entry.ref}`, async () => {
                  await invokeCred('credential.set', { ref: entry.ref, value: values[entry.ref] });
                  setValues(current => ({ ...current, [entry.ref]: '' }));
                  await changed();
                });
              }
            },
          }),
          h(Button, {
            label: t.setValue, small: true, disabled: busy !== null || !(values[entry.ref] ?? '').length, testId: 'credential-save',
            onClick: () => run(`credential:${entry.ref}`, async () => {
              await invokeCred('credential.set', { ref: entry.ref, value: values[entry.ref] });
              setValues(current => ({ ...current, [entry.ref]: '' }));
              await changed();
            }),
          }),
          entry.configured ? h(Button, {
            label: t.clearValue, small: true, variant: 'danger', disabled: busy !== null, testId: 'credential-remove',
            onClick: () => {
              if (!globalThis.confirm(t.confirmClearCredential(profile.name, entry.ref, boundHosts))) return;
              return run(`credential:${entry.ref}`, async () => {
                await invokeCred('credential.unset', { ref: entry.ref });
                await changed();
              });
            },
          }) : h('span', null))));
  }

  function ProfileDocuments({ t, run, busy, onDone, callWithFeedback }) {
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
        let document_;
        try { document_ = JSON.parse(await file.text()); }
        catch (err) { throw Object.assign(new Error(err?.message || 'invalid JSON'), { code: 'invalid-json' }); }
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
            onClick: () => run('profile-import', async () => {
              await (callWithFeedback ? callWithFeedback('profile.import', { document: plan.document }) : call('profile.import', { document: plan.document }));
              setPlan(null);
              await onDone();
            }),
          }),
          h(Button, { label: t.cancel, onClick: () => setPlan(null), testId: 'profile-import-cancel' }))) : null);
  }

  function ProfileRow({ t, profile, hosts = [], egress = {}, boundHosts, hostNames, run, busy, onDone, draft, setDraft, onClone, credVersion, onCredChanged, staleCheck }) {
    const [localDraft, setLocalDraft] = useState(null);
    const [showJson, setShowJson] = useState(true);
    const activeDraft = draft !== undefined ? draft : localDraft;
    const setActiveDraft = next => { if (setDraft) setDraft(next); else setLocalDraft(next); };
    const editing = Boolean(activeDraft);
    const text = activeDraft?.text ?? '';
    const baseDigest = activeDraft?.baseDigest;
    const keptDraft = activeDraft?.keptDraft ?? null;
    const serverConflict = activeDraft?.conflict === true;
    const { callWithFeedback, feedback } = useHostSyncFeedback({ t, run, busy, onDone, hostName: hostNames });
    const key = name => `${name}:${profile.profile_id}`;
    const users = profile.hosts.map(id => hostNames(id)).filter(Boolean);
    const invalid = editing ? jsonProblem(text) : null;
    // #34: Detect concurrent edit via digest mismatch after polling OR explicit server profile-conflict.
    const digestChanged = Boolean(editing && baseDigest && profile.digest && profile.digest !== baseDigest);
    const hasConflict = digestChanged || serverConflict;
    const saving = busy === key('save');

    const toggleEdit = () => {
      if (saving) return;
      if (editing) { setActiveDraft(null); return; }
      setActiveDraft({ text: profileEditorText(profile.content), baseDigest: profile.digest, keptDraft: null, conflict: false });
    };
    const reloadLatestKeepingDraft = () => {
      if (saving) return;
      setActiveDraft({
        text: profileEditorText(profile.content),
        baseDigest: profile.digest,
        keptDraft: text,
        conflict: false,
      });
    };
    const saveEdit = () => {
      if (saving || hasConflict || invalid !== null) return;
      return run(key('save'), async () => {
        try {
          await callWithFeedback('profile.update', {
            profile_id: profile.profile_id,
            content: JSON.parse(text),
            ...(baseDigest ? { expected_digest: baseDigest } : {}),
          });
          setActiveDraft(null);
          await onDone();
        } catch (err) {
          if (err?.code === 'profile-conflict') {
            setActiveDraft({ text, baseDigest, keptDraft, conflict: true });
          }
          throw err;
        }
      });
    };

    return h('div', { className: 'as-card', 'data-testid': 'profile', 'data-profile': profile.name },
      h('div', { className: 'as-head' },
        h('span', { className: 'as-title' }, profile.name),
        h('span', { className: 'as-chip as-mono', 'data-testid': 'profile-digest' }, profile.digest?.slice(0, 8) ?? ''),
        h('span', { className: 'as-muted as-grow' }, `${t.usedBy}: ${users.length ? users.join(', ') : t.noHostUses}`),
        h('div', { className: 'as-actions' },
          h(Button, { label: editing ? t.cancel : t.edit, small: true, disabled: saving, onClick: toggleEdit, testId: 'profile-edit' }),
          h(Menu, {
            label: t.moreActions, testId: 'profile-menu', items: [
              ...(onClone ? [{
                label: t.profileClone ?? 'Clone as new', testId: 'profile-clone', disabled: saving,
                onClick: () => onClone(profile),
              }] : []),
              {
                label: t.remove, danger: true, testId: 'profile-remove', disabled: busy === key('remove') || saving,
                onClick: () => { if (globalThis.confirm(t.confirmRemoveProfile(profile.name))) run(key('remove'), async () => { await call('profile.remove', { profile_id: profile.profile_id }); setActiveDraft(null); await onDone(); }); },
              },
            ],
          }))),
      editing ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        hasConflict ? h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert', 'data-testid': 'profile-conflict-banner' },
          h('div', null, t.profileConflict),
          h('div', { className: 'as-actions', style: { marginTop: '6px' } },
            h(Button, { label: t.profileConflictReload, small: true, variant: 'primary', disabled: saving, onClick: reloadLatestKeepingDraft, testId: 'profile-conflict-reload' }))) : null,
        invalid === null ? h(VisualProfileBuilder, {
          t, jsonText: text, hosts, recentDenied: edCollectProfileDenied(profile, hosts, egress), disabled: saving, onCredChanged, probeCreds: true,
          onChangeJson: nextJson => setActiveDraft({ text: nextJson, baseDigest, keptDraft, conflict: serverConflict }),
        }) : null,
        h('div', { className: 'as-advanced-json' },
          h('div', { className: 'as-head' },
            h('span', { className: 'as-muted', style: { fontWeight: 500 } }, `{ } ${t.visualJsonMode ?? 'Advanced JSON source (synced)'}`),
            h('span', { className: 'as-grow' }),
            invalid === null ? h(Button, { label: showJson ? (t.close ?? 'Hide') : (t.details ?? 'Show'), small: true, variant: 'ghost', onClick: () => setShowJson(v => !v), testId: 'profile-toggle-json' }) : null),
          (showJson || invalid !== null) ? h('div', { style: { marginTop: '6px' } },
            h(Field, { label: t.profileContent, invalid: invalid !== null, help: invalid === null ? null : h('span', { role: 'alert', 'data-testid': 'profile-json-error' }, `${t.jsonInvalid} ${invalid}`) }, h('textarea', {
              className: 'as-input', style: { minHeight: '110px', maxHeight: '220px', fontFamily: 'var(--as-mono)', fontSize: '12px' },
              value: text, disabled: saving, spellCheck: false, 'aria-label': t.profileContent, 'data-testid': 'profile-content',
              onChange: event => setActiveDraft({ text: event.target.value, baseDigest, keptDraft, conflict: serverConflict }),
              onKeyDown: event => { if ((event.metaKey || event.ctrlKey) && (event.key === 's' || event.key === 'Enter')) { event.preventDefault(); saveEdit(); } },
            }))) : null),
        keptDraft !== null ? h('div', { className: 'as-note', 'data-tone': 'warn', 'data-testid': 'profile-kept-draft' },
          h('div', { className: 'as-muted' }, t.profileDraftRef),
          h('pre', { className: 'as-mono as-scroll', style: { maxHeight: '140px', margin: '4px 0 0', whiteSpace: 'pre-wrap' } }, keptDraft)) : null,
        h('div', { className: 'as-actions' }, h(Button, {
          label: t.save, variant: 'primary', disabled: busy !== null || invalid !== null || hasConflict, testId: 'profile-save',
          onClick: saveEdit,
        }))) : null,
      feedback,
      h(CredentialRows, { t, profile, boundHosts, run, busy, onDone, callWithFeedback, credVersion, onCredChanged, staleCheck }));
  }

  function NewProfile({ t, hosts = [], run, busy, onDone, onClose, draft, setDraft }) {
    const emptyNew = { name: '', text: PROFILE_TEMPLATE };
    const [localState, setLocalState] = useState(emptyNew);
    const [showJson, setShowJson] = useState(true);
    const cur = draft ?? localState ?? emptyNew;
    const setCur = next => { if (setDraft) setDraft(next); else setLocalState(next ?? emptyNew); };
    const { name, text } = cur;
    const invalid = jsonProblem(text);
    const nameBad = name.trim().length > 100 || /[\u0000-\u001f]/.test(name);
    const nameMissing = !name.trim();
    const creating = busy === 'profile-create';
    const ready = !creating && !nameMissing && !nameBad && invalid === null;
    const submit = () => {
      if (!ready) return;
      run('profile-create', async () => {
        await call('profile.create', { name: name.trim(), content: JSON.parse(text) });
        await onDone();
        setCur(null);
        onClose();
      });
    };
    const template = key => JSON.stringify(TEMPLATES[key], null, 2);
    return h('form', { className: 'as-card', 'data-testid': 'new-profile', noValidate: true, onSubmit: event => { event.preventDefault(); submit(); } },
      h('div', { className: 'as-head' }, h('strong', { className: 'as-title as-grow' }, t.newProfile), h(Button, { label: t.cancel, variant: 'ghost', small: true, disabled: creating, onClick: onClose, testId: 'new-profile-close' })),
      h('fieldset', { disabled: creating, style: { border: 0, padding: 0, margin: 0, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '10px' } },
        h(Field, { label: t.requiredLabel(t.profileName), invalid: nameBad, help: nameBad ? t.profileNameRule : null }, h(TextInput, { required: true, value: name, onChange: val => setCur({ ...cur, name: val }), testId: 'profile-name', placeholder: 'team-endpoint', autoFocus: true })),
        h('div', { className: 'as-head' }, h('span', { className: 'as-muted' }, t.startFrom),
          ...[['claude', t.templateClaude], ['codex', t.templateCodex], ['both', t.templateBoth], ['git', t.templateGit], ['enterprise', t.templateEnterprise]].map(([key, label]) =>
            h(Button, { key, label, small: true, disabled: creating, onClick: () => setCur({ ...cur, text: template(key) }), testId: `profile-template-${key}` }))),
        invalid === null ? h(VisualProfileBuilder, {
          t, jsonText: text, hosts, disabled: creating, probeCreds: hosts.length > 0,
          onChangeJson: nextJson => setCur({ ...cur, text: nextJson }),
        }) : null,
        h('div', { className: 'as-advanced-json' },
          h('div', { className: 'as-head' },
            h('span', { className: 'as-muted', style: { fontWeight: 500 } }, `{ } ${t.visualJsonMode ?? 'Advanced JSON source (synced)'}`),
            h('span', { className: 'as-grow' }),
            invalid === null ? h(Button, { label: showJson ? (t.close ?? 'Hide') : (t.details ?? 'Show'), small: true, variant: 'ghost', onClick: () => setShowJson(v => !v), testId: 'new-profile-toggle-json' }) : null),
          (showJson || invalid !== null) ? h('div', { style: { marginTop: '6px' } },
            h(Field, { label: t.requiredLabel(t.profileContent), invalid: invalid !== null, help: invalid === null ? t.profileContentHelp : h('span', { role: 'alert', 'data-testid': 'new-profile-json-error' }, `${t.jsonInvalid} ${invalid}`) },
              h('textarea', { className: 'as-input', style: { minHeight: '110px', maxHeight: '220px', fontFamily: 'var(--as-mono)', fontSize: '12px' }, required: true, value: text, spellCheck: false, 'data-testid': 'new-profile-content', onChange: event => setCur({ ...cur, text: event.target.value }) }))) : null)),
      h('div', { className: 'as-actions' }, h(Button, { label: t.save, variant: 'primary', submit: true, disabled: !ready, testId: 'profile-create' }),
        nameMissing ? h('span', { className: 'as-muted', role: 'status', 'data-testid': 'profile-name-required' }, t.missingField(t.profileName)) : null));
  }

  return function ProfilesTab({ t, data, hostName, run, busy, load, go, profileDrafts, setProfileDrafts }) {
    const [addingLocal, setAddingLocal] = useState(false);
    const [cloneDraft, setCloneDraft] = useState(null);
    const [quickOpen, setQuickOpen] = useState(false);
    const [notesOpen, setNotesOpen] = useState(false);
    const [credVersion, setCredVersion] = useState(0);
    const { callWithFeedback, feedback: importFeedback } = useHostSyncFeedback({ t, run, busy, onDone: load, hostName });
    const newDraft = profileDrafts?.__new__ ?? cloneDraft;
    const adding = Boolean(newDraft) || addingLocal;
    const setAdding = (next, seed = null) => {
      setAddingLocal(next);
      setCloneDraft(next ? seed : null);
      if (setProfileDrafts) {
        setProfileDrafts(prev => {
          const copy = { ...(prev ?? {}) };
          if (next) copy.__new__ = seed ?? copy.__new__ ?? { name: '', text: PROFILE_TEMPLATE };
          else delete copy.__new__;
          return copy;
        });
      }
    };
    const cloneProfile = profile => {
      const base = String(profile.name ?? 'profile').slice(0, 90);
      setAdding(true, { name: `${base}-copy`, text: profileEditorText(profile.content) });
    };
    const setDraftFor = id => next => {
      if (!setProfileDrafts) return;
      setProfileDrafts(prev => {
        const copy = { ...(prev ?? {}) };
        if (next === null || next === undefined) delete copy[id];
        else copy[id] = next;
        return copy;
      });
    };
    const opener = useFormOpener?.(adding);
    const open = h(Button, { buttonRef: opener, label: t.newProfile, variant: 'ghost', onClick: () => setAdding(true), testId: 'new-profile-open' });
    const boundHosts = new Set(data.profiles.flatMap(item => item.hosts)).size;
    const empty = data.loaded && data.profiles.length === 0;
    const showQuick = empty || quickOpen;
    return h('div', { className: 'as-section' },
      h(SectionHead, { title: t.profiles, count: data.profiles.length },
        h('div', { className: 'as-actions' },
          !empty ? h(Button, { label: `⚡ ${t.quickSetupTitle ?? 'Quick Setup'}`, variant: quickOpen ? undefined : 'primary', pressed: quickOpen, onClick: () => setQuickOpen(v => !v), testId: 'quick-setup-toggle' }) : null,
          h(ProfileDocuments, { t, run, busy, onDone: load, callWithFeedback }),
          adding ? null : open)),
      importFeedback,
      h('div', { className: 'as-head' },
        h('span', { className: 'as-muted as-grow', 'data-testid': 'profile-model-help' }, t.profileModelHelp),
        go ? h(Button, { label: `🤖 ${t.agents ?? '智能体与 DSH 模型同步'}`, small: true, variant: 'ghost', onClick: () => go('agents'), testId: 'profile-open-agents' }) : null,
        h(Button, { label: `? ${t.details ?? 'Notes'}`, small: true, variant: 'ghost', pressed: notesOpen, onClick: () => setNotesOpen(v => !v), testId: 'profile-notes-toggle' })),
      notesOpen ? h('div', { className: 'as-note', 'data-tone': 'warn', 'data-testid': 'token-note' },
        h('div', { className: 'as-muted', style: { marginBottom: '4px' } }, `${t.profilesHint} ${t.profilesApply}`),
        h('div', null, t.tokenNote)) : null,
      showQuick ? h(QuickSetupCard, {
        t, hosts: data.hosts ?? [], profiles: data.profiles ?? [],
        onDone: async () => { setCredVersion(n => n + 1); await load?.(); },
      }) : null,
      adding ? h(NewProfile, { t, hosts: data.hosts ?? [], run, busy, onDone: load, onClose: () => setAdding(false), draft: newDraft, setDraft: setProfileDrafts ? setDraftFor('__new__') : setCloneDraft }) : null,
      !data.loaded ? h('div', { className: 'as-muted' }, t.loading)
        : empty ? (adding ? null : h(Empty, { text: t.noProfiles }))
        : data.profiles.map(profile => h(ProfileRow, {
          key: profile.profile_id, t, profile, hosts: data.hosts ?? [], egress: data.egress ?? {}, boundHosts, hostNames: hostName, run, busy, onDone: load,
          onClone: cloneProfile,
          draft: setProfileDrafts ? (profileDrafts?.[profile.profile_id] ?? null) : undefined,
          setDraft: setProfileDrafts ? setDraftFor(profile.profile_id) : undefined,
          credVersion, onCredChanged: () => setCredVersion(n => n + 1),
          staleCheck: Boolean(data.stale?.checks?.[profile.profile_id]),
        })));
  };
}

export { createAgentsTab } from './agents-tab.mjs';
export { createAutopilotTab } from './autopilot-tab.mjs';
export { createNotifyTab } from './notify-tab.mjs';
