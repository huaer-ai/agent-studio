// Wave C3: Visual Guided Playbook Builder + Bundle File Import Dry-Run Preview (Q15 zero-eval).
// Bidirectional visual form synced cleanly with Playbook JSON; inlined into profiles-tab.mjs via assets.mjs.
// All top-level identifiers use `pbb` / `PBB_` prefix to avoid bundle collisions.

const PBB_BACKENDS = Object.freeze(['claude-code', 'codex', 'opencode', 'agy']);
const PBB_STAGE_KINDS = Object.freeze(['agent', 'parallel', 'verify_ro', 'human_gate']);
const PBB_FAIL_POLICIES = Object.freeze(['fail', 'park_human', 'retry_stage']);

export function pbbStripServerFields(pb, { clone = false } = {}) {
  if (!pb || typeof pb !== 'object') return null;
  const copy = JSON.parse(JSON.stringify(pb));
  delete copy.created_at;
  delete copy.updated_at;
  delete copy.builtin;
  if (clone) {
    const baseId = String(copy.playbook_id || 'playbook').replace(/[^a-z0-9_-]/gi, '').slice(0, 48) || 'playbook';
    copy.playbook_id = `${baseId}-custom`.slice(0, 64);
    copy.name = `${copy.name || baseId} (Copy)`.slice(0, 120);
  }
  return copy;
}

export function pbbSafeParse(raw) {
  try {
    const obj = JSON.parse(String(raw || '').trim() || '{}');
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch (err) {
    void err;
    return null;
  }
}

function pbbCsvToArr(str) {
  return String(str || '').split(',').map(s => s.trim()).filter(Boolean);
}

function pbbArrToCsv(arr) {
  return Array.isArray(arr) ? arr.join(', ') : '';
}

function pbbUniqueSlug(base, existing) {
  let n = 1;
  let candidate = base;
  while (existing.has(candidate)) { n += 1; candidate = `${base}-${n}`; }
  return candidate;
}

function pbbNormalizeDoc(doc) {
  const roles = doc.roles && typeof doc.roles === 'object' && !Array.isArray(doc.roles) ? doc.roles : {};
  const stages = Array.isArray(doc.stages) ? doc.stages : [];
  const constraints = doc.constraints && typeof doc.constraints === 'object' ? doc.constraints : {};
  return {
    schema_version: 1,
    playbook_id: String(doc.playbook_id ?? ''),
    name: String(doc.name ?? ''),
    ...(doc.description ? { description: String(doc.description) } : {}),
    roles,
    stages,
    constraints: {
      max_budget_usd: Number(constraints.max_budget_usd ?? 0) || 0,
      allowed_backends: Array.isArray(constraints.allowed_backends) && constraints.allowed_backends.length
        ? constraints.allowed_backends : [...PBB_BACKENDS],
      ...(Array.isArray(constraints.allowed_host_tags) && constraints.allowed_host_tags.length ? { allowed_host_tags: constraints.allowed_host_tags } : {}),
      require_ro_verifier: Boolean(constraints.require_ro_verifier),
      allow_auto_push: false,
    },
  };
}

export function createPlaybookBuilder({ React, Button, Field, TextInput }) {
  const h = React.createElement;
  const { useState, useRef } = React;

  function PlaybookImportPreview({ t, preview, overwrite, busy, onToggleOverwrite, onConfirm, onCancel }) {
    if (!preview) return null;
    const items = Array.isArray(preview.items) ? preview.items : [];
    const actionable = items.filter(it => it.action === 'create' || it.action === 'update').length;
    const actionLabel = a => (a === 'create' ? (t.pbbActionCreate ?? 'create') : a === 'update' ? (t.pbbActionUpdate ?? 'update') : (t.pbbActionSkip ?? 'skip'));
    const actionTone = a => (a === 'create' ? 'ok' : a === 'update' ? 'warn' : undefined);
    return h('div', { className: 'as-card', 'data-testid': 'wf-pb-import-preview', style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
      h('div', { className: 'as-row' },
        h('strong', null, t.pbbImportTitle ?? 'Import Playbook Bundle Preview'),
        h('span', { className: 'as-grow' }),
        h(Button, { label: t.cancel, small: true, variant: 'ghost', onClick: onCancel, disabled: busy, testId: 'wf-pb-import-cancel' })),
      h('label', { className: 'as-row', style: { fontSize: '12px', cursor: 'pointer' } },
        h('input', {
          type: 'checkbox', checked: Boolean(overwrite), disabled: busy, 'data-testid': 'wf-pb-import-overwrite',
          onChange: e => onToggleOverwrite(e.target.checked),
        }),
        h('span', null, t.pbbImportOverwrite ?? 'Overwrite existing custom playbooks')),
      items.length === 0
        ? h('div', { className: 'as-muted' }, t.pbbImportEmpty ?? 'No playbooks found.')
        : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          ...items.map(it => h('div', { key: it.playbook_id, className: 'as-row', style: { fontSize: '12px', padding: '4px 6px', borderRadius: '6px', background: 'var(--as-surface-subtle, rgba(128,128,128,.08))' } },
            h('span', { className: 'as-chip', 'data-tone': actionTone(it.action) }, actionLabel(it.action)),
            h('strong', null, it.name || it.playbook_id),
            h('code', { className: 'as-chip as-mono' }, it.playbook_id),
            h('span', { className: 'as-grow' }),
            h('span', { className: 'as-muted' }, `${it.stages ?? 0}s`)))),
      h('div', { className: 'as-actions' },
        h(Button, {
          label: t.pbbImportConfirm ? t.pbbImportConfirm(actionable) : `Apply import (${actionable})`,
          small: true, variant: 'primary', disabled: busy || actionable === 0, onClick: onConfirm, testId: 'wf-pb-import-confirm',
        })));
  }

  function PlaybookBuilder({ t, specText, onChangeSpec, mode, onChangeMode, disabled = false }) {
    const [newRoleId, setNewRoleId] = useState('');
    const [extraBackend, setExtraBackend] = useState('');
    const [drafts, setDrafts] = useState({});
    const parsed = pbbSafeParse(specText);
    const clearDraft = k => setDrafts(prev => { if (!(k in prev)) return prev; const next = { ...prev }; delete next[k]; return next; });
    const draftVal = (k, fallback) => (Object.hasOwn(drafts, k) ? drafts[k] : fallback);

    if (mode === 'json') {
      return h('textarea', {
        className: 'as-input as-mono', style: { minHeight: '160px', width: '100%', fontSize: '12px' },
        value: specText, placeholder: t.wfSpecPlaceholder ?? 'Paste Playbook JSON…', spellCheck: false,
        'data-testid': 'wf-pb-json', onChange: e => onChangeSpec(e.target.value),
      });
    }

    if (!parsed) {
      return h('div', { className: 'as-note', 'data-testid': 'pbb-invalid-json' },
        t.pbbInvalidJson ?? 'Fix invalid JSON in JSON Source tab to use Visual Builder.',
        ' ',
        h(Button, { label: t.pbbModeJson ?? 'JSON Source', small: true, variant: 'ghost', onClick: () => onChangeMode('json') }));
    }

    const doc = pbbNormalizeDoc(parsed);
    const roleIds = Object.keys(doc.roles);
    const emit = next => onChangeSpec(JSON.stringify(next, null, 2));

    const updateTop = patch => emit({ ...doc, ...patch });
    const updateConstraints = patch => emit({ ...doc, constraints: { ...doc.constraints, ...patch } });

    const toggleBackend = b => {
      const cur = new Set(doc.constraints.allowed_backends);
      if (cur.has(b)) { if (cur.size > 1) cur.delete(b); } else cur.add(b);
      updateConstraints({ allowed_backends: [...cur] });
    };

    const addRole = () => {
      const raw = (newRoleId.trim() || pbbUniqueSlug('role', new Set(roleIds))).toLowerCase().replace(/[^a-z0-9_-]/g, '-');
      if (!raw || doc.roles[raw]) return;
      const defaultBackend = doc.constraints.allowed_backends[0] || 'claude-code';
      emit({ ...doc, roles: { ...doc.roles, [raw]: { backend: defaultBackend, read_only: false } } });
      setNewRoleId('');
    };

    const updateRole = (rid, patch) => {
      const cur = { ...(doc.roles[rid] || { backend: 'claude-code' }), ...patch };
      if (!cur.model) delete cur.model;
      if (!cur.prompt_prefix) delete cur.prompt_prefix;
      if (!Array.isArray(cur.allowed_tools) || cur.allowed_tools.length === 0) delete cur.allowed_tools;
      if (!Array.isArray(cur.allowed_mcp) || cur.allowed_mcp.length === 0) delete cur.allowed_mcp;
      const nextBackends = cur.backend && !doc.constraints.allowed_backends.includes(cur.backend)
        ? [...doc.constraints.allowed_backends, cur.backend] : doc.constraints.allowed_backends;
      emit({
        ...doc,
        roles: { ...doc.roles, [rid]: cur },
        constraints: { ...doc.constraints, allowed_backends: nextBackends },
      });
    };

    const removeRole = rid => {
      const nextRoles = { ...doc.roles };
      delete nextRoles[rid];
      emit({ ...doc, roles: nextRoles });
    };

    const addStage = () => {
      const sid = pbbUniqueSlug('stage', new Set(doc.stages.map(s => s.id)));
      const firstRole = roleIds[0];
      const nextStage = firstRole
        ? { id: sid, name: sid, kind: 'agent', role: firstRole, prompt_template: '{{goal}}', on_failure: 'fail', timeout_sec: 1800 }
        : { id: sid, name: 'Human review', kind: 'human_gate', prompt_template: 'Review {{goal}}' };
      emit({ ...doc, stages: [...doc.stages, nextStage] });
    };

    const updateStage = (idx, patch) => {
      const nextStages = doc.stages.map((s, i) => {
        if (i !== idx) return s;
        const next = { ...s, ...patch };
        if (next.kind === 'human_gate') {
          delete next.role; delete next.tasks; delete next.isolation; delete next.merge_strategy; delete next.on_reject_stage; delete next.max_revision_rounds;
        } else if (next.kind === 'parallel') {
          delete next.role; delete next.on_reject_stage; delete next.max_revision_rounds;
          if (!Array.isArray(next.tasks) || next.tasks.length === 0) {
            next.tasks = [{ id: 'task-1', role: roleIds[0] || 'coder', prompt_template: '{{goal}}' }];
          }
        } else {
          delete next.tasks; delete next.isolation; delete next.merge_strategy;
          if (!next.role && roleIds[0]) next.role = roleIds[0];
          if (!next.on_reject_stage) { delete next.on_reject_stage; delete next.max_revision_rounds; }
        }
        if (!Array.isArray(next.depends_on) || next.depends_on.length === 0) delete next.depends_on;
        return next;
      });
      emit({ ...doc, stages: nextStages });
    };

    const moveStage = (idx, dir) => {
      const target = idx + dir;
      if (target < 0 || target >= doc.stages.length) return;
      const nextStages = [...doc.stages];
      const [moved] = nextStages.splice(idx, 1);
      nextStages.splice(target, 0, moved);
      emit({ ...doc, stages: nextStages });
    };

    const removeStage = idx => emit({ ...doc, stages: doc.stages.filter((_, i) => i !== idx) });

    const allBackendChoices = [...new Set([...PBB_BACKENDS, ...doc.constraints.allowed_backends])];

    return h('div', { 'data-testid': 'pbb-visual-root', style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
      // Section 1: Basic Info & Constraints
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '10px', borderRadius: '8px', border: '1px solid var(--as-border)' } },
        h('strong', { style: { fontSize: '12.5px' } }, t.pbbBasicSection ?? 'Basic Info & Constraints'),
        h('div', { className: 'as-grid-2' },
          h(Field, { label: t.pbbIdLabel ?? 'Playbook ID (slug)' },
            h(TextInput, { value: doc.playbook_id, onChange: v => updateTop({ playbook_id: v.trim() }), placeholder: 'custom-workflow', mono: true, disabled, testId: 'pbb-id' })),
          h(Field, { label: t.pbbNameLabel ?? 'Display name' },
            h(TextInput, { value: doc.name, onChange: v => updateTop({ name: v }), placeholder: 'My Custom Workflow', disabled, testId: 'pbb-name' }))),
        h(Field, { label: t.pbbDescLabel ?? 'Description', wide: true },
          h(TextInput, { value: doc.description || '', onChange: v => updateTop({ description: v || undefined }), placeholder: 'Optional description…', disabled, testId: 'pbb-desc' })),
        h('div', { className: 'as-grid-2' },
          h(Field, { label: t.pbbMaxBudgetLabel ?? 'Max budget USD (0 = unlimited)' },
            h('input', {
              className: 'as-input as-mono', type: 'text', inputMode: 'decimal', disabled, 'data-testid': 'pbb-max-budget',
              value: draftVal('max_budget', String(doc.constraints.max_budget_usd ?? 0)),
              onChange: e => {
                const raw = e.target.value;
                setDrafts(prev => ({ ...prev, max_budget: raw }));
                if (raw.trim() === '' || /^\d*\.?\d*$/.test(raw.trim())) {
                  const n = Number(raw);
                  if (Number.isFinite(n) && n >= 0 && !raw.trim().endsWith('.')) updateConstraints({ max_budget_usd: n });
                }
              },
              onBlur: e => {
                const n = Number(e.target.value);
                updateConstraints({ max_budget_usd: Number.isFinite(n) && n >= 0 ? n : 0 });
                clearDraft('max_budget');
              },
            })),
          h('label', { className: 'as-row', style: { fontSize: '12px', alignSelf: 'end', paddingBottom: '6px', cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: Boolean(doc.constraints.require_ro_verifier), disabled, 'data-testid': 'pbb-require-ro', onChange: e => updateConstraints({ require_ro_verifier: e.target.checked }) }),
            h('span', null, t.pbbRequireRoLabel ?? 'Require :ro verifier stage'))),
        h('div', { className: 'as-row', style: { flexWrap: 'wrap', gap: '6px', fontSize: '12px' } },
          h('span', { className: 'as-muted' }, `${t.pbbAllowedBackendsLabel ?? 'Allowed backends'}:`),
          ...allBackendChoices.map(b => h('label', { key: b, className: 'as-chip', style: { cursor: 'pointer', gap: '4px', display: 'inline-flex', alignItems: 'center' } },
            h('input', { type: 'checkbox', checked: doc.constraints.allowed_backends.includes(b), disabled, onChange: () => toggleBackend(b) }),
            h('span', { className: 'as-mono' }, b))),
          h('input', {
            className: 'as-input as-mono', style: { width: '130px', fontSize: '11.5px', padding: '2px 6px' },
            value: extraBackend, placeholder: 'harness:id', disabled,
            onChange: e => setExtraBackend(e.target.value),
            onKeyDown: e => {
              if (e.key === 'Enter') {
                e.preventDefault();
                const clean = extraBackend.trim();
                if (/^harness:[a-z0-9][a-z0-9_-]{0,63}$/.test(clean) && !doc.constraints.allowed_backends.includes(clean)) {
                  updateConstraints({ allowed_backends: [...doc.constraints.allowed_backends, clean] });
                  setExtraBackend('');
                }
              }
            },
          }))),

      // Section 2: Roles
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '10px', borderRadius: '8px', border: '1px solid var(--as-border)' } },
        h('div', { className: 'as-row' },
          h('strong', { style: { fontSize: '12.5px' } }, `${t.pbbRolesSection ?? 'Roles'} (${roleIds.length})`),
          h('span', { className: 'as-grow' }),
          h('input', {
            className: 'as-input as-mono', style: { width: '140px', fontSize: '12px', padding: '3px 7px' },
            value: newRoleId, placeholder: t.pbbRoleIdPh ?? 'role-id', disabled, 'data-testid': 'pbb-new-role-id',
            onChange: e => setNewRoleId(e.target.value),
          }),
          h(Button, { label: t.pbbAddRoleBtn ?? '+ Add role', small: true, variant: 'ghost', disabled, onClick: addRole, testId: 'pbb-add-role' })),
        ...roleIds.map(rid => {
          const r = doc.roles[rid] || {};
          return h('div', { key: rid, style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '8px', borderRadius: '6px', background: 'var(--as-surface-subtle, rgba(128,128,128,.06))' }, 'data-testid': `pbb-role-${rid}` },
            h('div', { className: 'as-row', style: { flexWrap: 'wrap', gap: '6px' } },
              h('code', { className: 'as-chip as-mono' }, rid),
              h('select', { className: 'as-input', style: { width: '140px', fontSize: '12px' }, value: r.backend || 'claude-code', disabled, onChange: e => updateRole(rid, { backend: e.target.value }) },
                ...allBackendChoices.map(b => h('option', { key: b, value: b }, b))),
              h('input', { className: 'as-input as-mono', style: { width: '150px', fontSize: '12px' }, value: r.model || '', placeholder: t.pbbModelPh ?? 'model (optional)', disabled, onChange: e => updateRole(rid, { model: e.target.value.trim() }) }),
              h('label', { className: 'as-row', style: { fontSize: '12px', cursor: 'pointer' } },
                h('input', { type: 'checkbox', checked: Boolean(r.read_only), disabled, onChange: e => updateRole(rid, { read_only: e.target.checked }) }),
                h('span', null, t.pbbReadOnlyLabel ?? 'Read-only')),
              h('span', { className: 'as-grow' }),
              h(Button, { label: t.pbbRemoveShort ?? 'Remove', small: true, variant: 'ghost', disabled, onClick: () => removeRole(rid) })),
            h('div', { className: 'as-grid-2' },
              h('input', {
                className: 'as-input as-mono', style: { fontSize: '11.5px' }, placeholder: t.pbbAllowedToolsPh ?? 'allowed_tools (CSV)', disabled,
                value: draftVal(`role:${rid}:tools`, pbbArrToCsv(r.allowed_tools)),
                onChange: e => { const v = e.target.value; setDrafts(prev => ({ ...prev, [`role:${rid}:tools`]: v })); updateRole(rid, { allowed_tools: pbbCsvToArr(v) }); },
                onBlur: () => clearDraft(`role:${rid}:tools`),
              }),
              h('input', {
                className: 'as-input as-mono', style: { fontSize: '11.5px' }, placeholder: t.pbbAllowedMcpPh ?? 'allowed_mcp (CSV)', disabled,
                value: draftVal(`role:${rid}:mcp`, pbbArrToCsv(r.allowed_mcp)),
                onChange: e => { const v = e.target.value; setDrafts(prev => ({ ...prev, [`role:${rid}:mcp`]: v })); updateRole(rid, { allowed_mcp: pbbCsvToArr(v) }); },
                onBlur: () => clearDraft(`role:${rid}:mcp`),
              })),
            h('input', { className: 'as-input', style: { fontSize: '12px' }, value: r.prompt_prefix || '', placeholder: t.pbbPromptPrefixPh ?? 'Role prompt prefix (optional)…', disabled, onChange: e => updateRole(rid, { prompt_prefix: e.target.value }) }));
        })),

      // Section 3: Pipeline Stages
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '10px', borderRadius: '8px', border: '1px solid var(--as-border)' } },
        h('div', { className: 'as-row' },
          h('strong', { style: { fontSize: '12.5px' } }, `${t.pbbStagesSection ?? 'Pipeline Stages'} (${doc.stages.length})`),
          h('span', { className: 'as-grow' }),
          h(Button, { label: t.pbbAddStageBtn ?? '+ Add stage', small: true, variant: 'ghost', disabled, onClick: addStage, testId: 'pbb-add-stage' })),
        ...doc.stages.map((st, idx) => {
          const earlier = doc.stages.slice(0, idx);
          const earlierWork = earlier.filter(e => e.kind === 'agent' || e.kind === 'parallel');
          const deps = Array.isArray(st.depends_on) ? st.depends_on : [];
          return h('div', { key: `stage-${idx}`, style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '8px', borderRadius: '6px', background: 'var(--as-surface-subtle, rgba(128,128,128,.06))' }, 'data-testid': `pbb-stage-${idx}` },
            h('div', { className: 'as-row', style: { flexWrap: 'wrap', gap: '6px' } },
              h('span', { className: 'as-chip as-mono' }, `#${idx + 1}`),
              h('input', { className: 'as-input as-mono', style: { width: '110px', fontSize: '12px' }, value: st.id || '', placeholder: t.pbbStageIdPh ?? 'stage-id', disabled, onChange: e => updateStage(idx, { id: e.target.value.trim() }) }),
              h('input', { className: 'as-input', style: { width: '140px', fontSize: '12px' }, value: st.name || '', placeholder: t.pbbStageNamePh ?? 'Title', disabled, onChange: e => updateStage(idx, { name: e.target.value }) }),
              h('select', { className: 'as-input', style: { width: '120px', fontSize: '12px' }, value: st.kind || 'agent', disabled, onChange: e => updateStage(idx, { kind: e.target.value }) },
                ...PBB_STAGE_KINDS.map(k => h('option', { key: k, value: k }, k))),
              (st.kind === 'agent' || st.kind === 'verify_ro') ? h('select', { className: 'as-input', style: { width: '120px', fontSize: '12px' }, value: st.role || '', disabled, onChange: e => updateStage(idx, { role: e.target.value }) },
                h('option', { value: '' }, t.pbbRoleLabel ?? 'Role'),
                ...roleIds.map(rid => h('option', { key: rid, value: rid }, rid))) : null,
              h('select', { className: 'as-input', style: { width: '110px', fontSize: '12px' }, value: st.on_failure || 'fail', disabled, onChange: e => updateStage(idx, { on_failure: e.target.value }) },
                ...PBB_FAIL_POLICIES.map(fp => h('option', { key: fp, value: fp }, fp))),
              h('span', { className: 'as-grow' }),
              idx > 0 ? h(Button, { label: t.pbbMoveUp ?? 'Up', small: true, variant: 'ghost', disabled, onClick: () => moveStage(idx, -1) }) : null,
              idx < doc.stages.length - 1 ? h(Button, { label: t.pbbMoveDown ?? 'Down', small: true, variant: 'ghost', disabled, onClick: () => moveStage(idx, 1) }) : null,
              doc.stages.length > 1 ? h(Button, { label: t.pbbRemoveShort ?? 'Remove', small: true, variant: 'ghost', disabled, onClick: () => removeStage(idx) }) : null),
            earlier.length > 0 ? h('div', { className: 'as-row', style: { flexWrap: 'wrap', gap: '6px', fontSize: '11.5px' } },
              h('span', { className: 'as-muted' }, `${t.pbbDependsLabel ?? 'Depends on'}:`),
              ...earlier.map(e => h('label', { key: e.id, className: 'as-chip', style: { cursor: 'pointer', gap: '4px', display: 'inline-flex', alignItems: 'center' } },
                h('input', {
                  type: 'checkbox', checked: deps.includes(e.id), disabled,
                  onChange: () => updateStage(idx, { depends_on: deps.includes(e.id) ? deps.filter(d => d !== e.id) : [...deps, e.id] }),
                }),
                h('span', { className: 'as-mono' }, e.id)))) : null,
            (st.kind === 'agent' || st.kind === 'verify_ro') && earlierWork.length > 0 ? h('div', { className: 'as-row', style: { flexWrap: 'wrap', gap: '6px', fontSize: '11.5px' } },
              h('span', { className: 'as-muted' }, `${t.pbbRevisionLabel ?? 'On reject loop back to'}:`),
              h('select', { className: 'as-input', style: { width: '130px', fontSize: '11.5px' }, value: st.on_reject_stage || '', disabled, onChange: e => updateStage(idx, { on_reject_stage: e.target.value || undefined, max_revision_rounds: e.target.value ? (st.max_revision_rounds || 2) : undefined }) },
                h('option', { value: '' }, '—'),
                ...earlierWork.map(e => h('option', { key: e.id, value: e.id }, e.id))),
              st.on_reject_stage ? h('input', { className: 'as-input as-mono', style: { width: '64px', fontSize: '11.5px' }, type: 'number', min: 1, max: 5, value: st.max_revision_rounds || 2, disabled, onChange: e => updateStage(idx, { max_revision_rounds: Math.max(1, Math.min(5, Number(e.target.value) || 2)) }) }) : null) : null,
            st.kind === 'parallel' ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px', paddingLeft: '8px', borderLeft: '2px solid var(--as-border)' } },
              h('div', { className: 'as-row', style: { flexWrap: 'wrap', gap: '6px', fontSize: '11.5px' } },
                h('span', { className: 'as-muted' }, `${t.pbbIsolationLabel ?? 'Isolation'}:`),
                h('select', { className: 'as-input', style: { width: '110px', fontSize: '11.5px' }, value: st.isolation || 'shared', disabled, onChange: e => updateStage(idx, { isolation: e.target.value }) },
                  h('option', { value: 'shared' }, 'shared'), h('option', { value: 'worktree' }, 'worktree')),
                h('span', { className: 'as-muted' }, `${t.pbbMergeLabel ?? 'Merge'}:`),
                h('select', { className: 'as-input', style: { width: '130px', fontSize: '11.5px' }, value: st.merge_strategy || (st.isolation === 'worktree' ? 'diff_summary' : 'none'), disabled, onChange: e => updateStage(idx, { merge_strategy: e.target.value }) },
                  h('option', { value: 'none' }, 'none'), h('option', { value: 'diff_summary' }, 'diff_summary'), h('option', { value: 'cherry_pick' }, 'cherry_pick')),
                h('span', { className: 'as-grow' }),
                h(Button, {
                  label: t.pbbAddTaskBtn ?? '+ Task', small: true, variant: 'ghost', disabled,
                  onClick: () => {
                    const curTasks = Array.isArray(st.tasks) ? st.tasks : [];
                    const tid = pbbUniqueSlug('task', new Set(curTasks.map(tk => tk.id)));
                    updateStage(idx, { tasks: [...curTasks, { id: tid, role: roleIds[0] || 'coder', prompt_template: '{{goal}}' }] });
                  },
                })),
              ...(Array.isArray(st.tasks) ? st.tasks : []).map((tk, ti) => h('div', { key: `task-${ti}`, className: 'as-row', style: { gap: '6px', flexWrap: 'wrap' } },
                h('input', { className: 'as-input as-mono', style: { width: '90px', fontSize: '11.5px' }, value: tk.id || '', disabled, onChange: e => updateStage(idx, { tasks: st.tasks.map((x, j) => j === ti ? { ...x, id: e.target.value.trim() } : x) }) }),
                h('select', { className: 'as-input', style: { width: '110px', fontSize: '11.5px' }, value: tk.role || '', disabled, onChange: e => updateStage(idx, { tasks: st.tasks.map((x, j) => j === ti ? { ...x, role: e.target.value } : x) }) },
                  ...roleIds.map(rid => h('option', { key: rid, value: rid }, rid))),
                h('input', { className: 'as-input', style: { flex: '1 1 180px', fontSize: '11.5px' }, value: tk.prompt_template || '', placeholder: '{{goal}}', disabled, onChange: e => updateStage(idx, { tasks: st.tasks.map((x, j) => j === ti ? { ...x, prompt_template: e.target.value } : x) }) }),
                st.tasks.length > 1 ? h(Button, { label: '×', small: true, variant: 'ghost', disabled, onClick: () => updateStage(idx, { tasks: st.tasks.filter((_, j) => j !== ti) }) }) : null))) : null,
            st.kind !== 'parallel' ? h('textarea', {
              className: 'as-input', style: { minHeight: '48px', width: '100%', fontSize: '12px' },
              value: st.prompt_template ?? '', placeholder: t.pbbPromptTplPh ?? 'Prompt template ({{goal}})…', disabled,
              onChange: e => updateStage(idx, { prompt_template: e.target.value }),
            }) : null);
        })));
  }

  return { PlaybookBuilder, PlaybookImportPreview, useFileRef: useRef };
}
