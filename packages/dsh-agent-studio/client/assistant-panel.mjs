// Business Layer 1 Thin Personal Assistant UI (Q14, Q16, Q17):
// I17-redacted Morning Digest, Zero-Process Overnight Checkpoints (with fail-closed HEAD-drift confirmation),
// Read-Only External Event Triage Queue, and Zero-Secret Long-Term Memory manager.
// Inlined into /agent-studio-assets/profiles-tab.mjs via notify-tab.mjs; top-level names use `as1` / `AS1_` prefix.

const AS1_CATEGORIES = ['preference', 'decision', 'fact', 'contact', 'workflow_note'];
const AS1_DRIFT_CODES = new Set(['checkpoint-head-drift', 'checkpoint-head-unverified']);

function as1EmptyMem() {
  return { scope: 'global', project_id: '', category: 'preference', key: '', value: '' };
}

export function createAssistantPanel({ React, call, Badge, Button, Field, TextInput, Problem, Empty, SectionHead }) {
  const h = React.createElement;
  const { useState, useEffect, useCallback = fn => fn, useRef = init => ({ current: init }) } = React;

  return function AssistantPanel({ t, run, busy, eventTick = 0 }) {
    const [digest, setDigest] = useState(null);
    const [triage, setTriage] = useState([]);
    const [triageFilter, setTriageFilter] = useState('open');
    const [checkpoints, setCheckpoints] = useState([]);
    const [memories, setMemories] = useState([]);
    const [projects, setProjects] = useState([]);
    const [memQuery, setMemQuery] = useState('');
    const [addingMem, setAddingMem] = useState(false);
    const [memForm, setMemForm] = useState(as1EmptyMem);
    const [driftByCp, setDriftByCp] = useState({});
    const [confirmCpId, setConfirmCpId] = useState(null);
    const [confirmMemId, setConfirmMemId] = useState(null);
    const [loaded, setLoaded] = useState(false);
    const [localError, setLocalError] = useState(null);
    const [notice, setNotice] = useState(null);
    const alive = useRef(true);
    const seqRef = useRef(0);
    const ctrlRef = useRef(null);
    const lastTickRef = useRef(eventTick);

    const refresh = useCallback(async (nextTriageState = triageFilter) => {
      ctrlRef.current?.abort();
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      ctrlRef.current = ctrl;
      const seq = ++seqRef.current;
      const opts = { signal: ctrl?.signal ?? null };
      try {
        const [digRes, trgRes, cpRes, memRes, prjRes] = await Promise.all([
          call('triage.digest', { max_items: 10 }, opts),
          call('triage.list', { state: nextTriageState, limit: 50 }, opts),
          call('checkpoint.list', { state: 'sleeping_awaiting_human', limit: 50 }, opts),
          call('memory.list', { limit: 100 }, opts),
          call('project.list', {}, opts).catch(() => ({ projects: [] })),
        ]);
        if (!alive.current || seqRef.current !== seq) return;
        setDigest(digRes ?? null);
        setTriage(Array.isArray(trgRes?.items) ? trgRes.items : []);
        setCheckpoints(Array.isArray(cpRes?.checkpoints) ? cpRes.checkpoints : []);
        setMemories(Array.isArray(memRes?.entries) ? memRes.entries : []);
        setProjects(Array.isArray(prjRes?.projects) ? prjRes.projects : []);
        setLoaded(true);
        setLocalError(null);
      } catch (err) {
        if (alive.current && seqRef.current === seq && err?.code !== 'aborted') {
          setLoaded(true);
          setLocalError(err);
        }
      }
    }, [triageFilter]);

    useEffect(() => {
      alive.current = true;
      void refresh(triageFilter);
      return () => { alive.current = false; ctrlRef.current?.abort(); };
    }, [refresh, triageFilter]);

    useEffect(() => {
      if (eventTick === lastTickRef.current) return undefined;
      lastTickRef.current = eventTick;
      if (!eventTick || eventTick === '0:0:0') return undefined;
      const timer = setTimeout(() => { void refresh(triageFilter); }, 220);
      timer.unref?.();
      return () => clearTimeout(timer);
    }, [eventTick, refresh, triageFilter]);

    const resumeCheckpoint = (cpId, allowDrift = false) => run(`cp-resume:${cpId}`, async () => {
      setLocalError(null);
      try {
        await call('checkpoint.resume', { checkpoint_id: cpId, ...(allowDrift ? { allow_head_drift: true } : {}) });
        if (!alive.current) return;
        setDriftByCp(prev => { const next = { ...prev }; delete next[cpId]; return next; });
        setNotice(`${cpId} resumed`);
        await refresh(triageFilter);
      } catch (err) {
        if (!alive.current) return;
        if (!allowDrift && AS1_DRIFT_CODES.has(err?.code)) {
          setDriftByCp(prev => ({ ...prev, [cpId]: err }));
          return;
        }
        throw err;
      }
    });

    const saveMemory = ev => {
      ev.preventDefault();
      if (!memForm.key.trim() || !memForm.value.trim()) return;
      if (memForm.scope === 'project' && !memForm.project_id) return;
      return run('memory-put', async () => {
        setLocalError(null);
        await call('memory.put', {
          scope: memForm.scope,
          ...(memForm.scope === 'project' ? { project_id: memForm.project_id } : {}),
          category: memForm.category,
          key: memForm.key.trim(),
          value: memForm.value.trim(),
        });
        if (!alive.current) return;
        setMemForm(as1EmptyMem());
        setAddingMem(false);
        await refresh(triageFilter);
      });
    };

    const needle = memQuery.trim().toLowerCase();
    const shownMemories = needle
      ? memories.filter(m => `${m.key} ${m.value} ${m.category}`.toLowerCase().includes(needle))
      : memories;
    const projName = id => projects.find(p => p.project_id === id)?.name ?? id;
    const counts = digest?.counts ?? { urgent: 0, action: 0, info: 0, sleeping_checkpoints: 0 };
    const memCanSave = Boolean(memForm.key.trim() && memForm.value.trim() && (memForm.scope !== 'project' || memForm.project_id));

    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' }, 'data-testid': 'assistant-panel' },
      h(SectionHead, { title: t.as1Title ?? 'Layer 1 Personal Assistant' },
        h(Button, { label: t.refresh, small: true, variant: 'ghost', disabled: busy !== null, onClick: () => void refresh(triageFilter), testId: 'as1-refresh' })),
      h('div', { className: 'as-muted' }, t.as1Hint),
      localError ? h(Problem, { t, error: localError, testId: 'as1-error', className: 'as-banner' }) : null,
      notice ? h('div', { className: 'as-note', role: 'status', style: { display: 'flex', alignItems: 'center', gap: '6px' }, 'data-testid': 'as1-notice' },
        h('span', { className: 'as-grow' }, notice),
        h(Button, { label: '×', small: true, variant: 'ghost', onClick: () => setNotice(null), testId: 'as1-notice-dismiss' })) : null,

      // 1) I17-redacted Morning Digest card
      h('div', { className: 'as-card', 'data-testid': 'as1-digest-card' },
        h('div', { className: 'as-row' },
          h('strong', null, `☀️ ${t.as1DigestTitle ?? 'Morning & Attention Digest'}`),
          h('span', { className: 'as-grow' }),
          counts.urgent > 0 ? h('span', { className: 'as-chip', 'data-tone': 'bad' }, t.as1DigestUrgent ? t.as1DigestUrgent(counts.urgent) : `${counts.urgent} urgent`) : null,
          counts.action > 0 ? h('span', { className: 'as-chip', 'data-tone': 'warn' }, t.as1DigestAction ? t.as1DigestAction(counts.action) : `${counts.action} action`) : null,
          counts.sleeping_checkpoints > 0 ? h('span', { className: 'as-chip', 'data-tone': 'warn' }, t.as1DigestCheckpoints ? t.as1DigestCheckpoints(counts.sleeping_checkpoints) : `${counts.sleeping_checkpoints} checkpoints`) : null),
        h('div', { className: 'as-muted', style: { marginTop: '6px' }, 'data-testid': 'as1-digest-headline' },
          digest?.headline || (t.as1DigestClear ?? 'All clear.'))),

      // 2) Zero-Process Overnight Human Checkpoints (Q17)
      h(SectionHead, { title: t.as1CheckpointsTitle ?? 'Overnight Human Checkpoints', count: checkpoints.length }),
      loaded && checkpoints.length === 0 ? h(Empty, { text: t.as1CheckpointsEmpty ?? 'No sleeping checkpoints.' }) : null,
      ...checkpoints.map(cp => {
        const driftErr = driftByCp[cp.checkpoint_id] ?? null;
        const confirmingCp = confirmCpId === cp.checkpoint_id;
        return h('div', { key: cp.checkpoint_id, className: 'as-card', 'data-testid': 'as1-checkpoint-row', 'data-checkpoint-id': cp.checkpoint_id },
          h('div', { className: 'as-row' },
            h('strong', null, cp.title),
            h(Badge, { state: cp.state, label: t.as1CpStates?.[cp.state] ?? cp.state }),
            cp.git_ref ? h('code', { className: 'as-chip as-mono' }, `⎇ ${cp.git_ref}`) : null,
            cp.expected_head_sha ? h('code', { className: 'as-chip as-mono' }, cp.expected_head_sha.slice(0, 10)) : null,
            cp.project_id ? h('span', { className: 'as-chip' }, projName(cp.project_id)) : null,
            h('span', { className: 'as-grow' }),
            h(Button, {
              label: t.as1ResumeBtn ?? 'Resume', small: true, variant: 'primary', disabled: busy !== null,
              testId: `as1-cp-resume-${cp.checkpoint_id}`, onClick: () => resumeCheckpoint(cp.checkpoint_id, false),
            }),
            !confirmingCp
              ? h(Button, {
                  label: t.as1CancelBtn ?? 'Cancel', small: true, variant: 'danger', disabled: busy !== null,
                  testId: `as1-cp-cancel-${cp.checkpoint_id}`, onClick: () => setConfirmCpId(cp.checkpoint_id),
                })
              : h(React.Fragment, null,
                  h(Button, {
                    label: t.as1CancelConfirm ?? 'Confirm cancel', small: true, variant: 'danger', disabled: busy !== null,
                    testId: `as1-cp-cancel-confirm-${cp.checkpoint_id}`,
                    onClick: () => { setConfirmCpId(null); return run(`cp-cancel:${cp.checkpoint_id}`, async () => { await call('checkpoint.cancel', { checkpoint_id: cp.checkpoint_id }); if (alive.current) await refresh(triageFilter); }); },
                  }),
                  h(Button, { label: t.cancel, small: true, variant: 'ghost', onClick: () => setConfirmCpId(null), testId: `as1-cp-cancel-abort-${cp.checkpoint_id}` }))),
          cp.summary ? h('div', { className: 'as-muted', style: { marginTop: '4px', fontSize: '12px' } }, cp.summary) : null,
          driftErr ? h('div', { className: 'as-note', 'data-tone': 'warn', style: { marginTop: '8px' }, 'data-testid': `as1-cp-drift-${cp.checkpoint_id}` },
            h('div', null, t.errors?.[driftErr.code] ?? t.as1DriftWarn ?? driftErr.message),
            driftErr.message ? h('div', { className: 'as-mono as-muted', style: { marginTop: '3px', fontSize: '11.5px' }, 'data-testid': `as1-cp-drift-detail-${cp.checkpoint_id}` }, driftErr.message) : null,
            h('div', { className: 'as-actions', style: { marginTop: '6px' } },
              h(Button, {
                label: t.as1ResumeDriftBtn ?? 'Resume anyway (allow HEAD drift)', small: true, variant: 'danger', disabled: busy !== null,
                testId: `as1-cp-resume-drift-${cp.checkpoint_id}`, onClick: () => resumeCheckpoint(cp.checkpoint_id, true),
              }),
              h(Button, {
                label: t.cancel, small: true, variant: 'ghost',
                onClick: () => setDriftByCp(prev => { const next = { ...prev }; delete next[cp.checkpoint_id]; return next; }),
              }))) : null);
      }),

      // 3) Read-Only External Event Triage Queue (Q14/Q16)
      h(SectionHead, { title: t.as1TriageTitle ?? 'Read-Only Event Triage Queue', count: triage.length },
        h('div', { className: 'as-seg' },
          h(Button, { label: t.as1TriageOpen ?? 'Open', small: true, pressed: triageFilter === 'open', onClick: () => setTriageFilter('open'), testId: 'as1-triage-filter-open' }),
          h(Button, { label: t.as1TriageAll ?? 'All', small: true, pressed: triageFilter === 'all', onClick: () => setTriageFilter('all'), testId: 'as1-triage-filter-all' }))),
      loaded && triage.length === 0 ? h(Empty, { text: t.as1TriageEmpty ?? 'No triaged events.' }) : null,
      ...triage.map(item => h('div', { key: item.triage_id, className: 'as-card', 'data-testid': 'as1-triage-row', 'data-triage-id': item.triage_id },
        h('div', { className: 'as-row' },
          h('strong', null, item.title),
          h(Badge, { state: item.priority, label: t.as1Priorities?.[item.priority] ?? item.priority }),
          h('span', { className: 'as-chip as-mono' }, item.source_kind),
          item.project_id ? h('span', { className: 'as-chip' }, projName(item.project_id)) : null,
          h('span', { className: 'as-grow' }),
          item.state === 'open' ? h(React.Fragment, null,
            h(Button, {
              label: t.as1PromoteBtn ?? 'Promote', small: true, variant: 'primary', disabled: busy !== null,
              testId: `as1-triage-promote-${item.triage_id}`,
              onClick: () => run(`triage-promote:${item.triage_id}`, async () => { await call('triage.resolve', { triage_id: item.triage_id, state: 'promoted' }); if (alive.current) await refresh(triageFilter); }),
            }),
            h(Button, {
              label: t.as1DismissBtn ?? 'Dismiss', small: true, variant: 'ghost', disabled: busy !== null,
              testId: `as1-triage-dismiss-${item.triage_id}`,
              onClick: () => run(`triage-dismiss:${item.triage_id}`, async () => { await call('triage.resolve', { triage_id: item.triage_id, state: 'dismissed' }); if (alive.current) await refresh(triageFilter); }),
            })) : h(Badge, { state: item.state, label: item.state })),
        item.summary ? h('div', { className: 'as-muted', style: { marginTop: '4px', fontSize: '12px' } }, item.summary) : null,
        item.suggested_action ? h('div', { className: 'as-mono as-muted', style: { marginTop: '3px', fontSize: '11.5px' } }, `→ ${item.suggested_action}`) : null)),

      // 4) Zero-Secret Long-Term Memory (Q14/Q16)
      h(SectionHead, { title: t.as1MemoryTitle ?? 'Long-Term Memory', count: shownMemories.length },
        h(TextInput, { value: memQuery, onChange: setMemQuery, placeholder: t.as1MemorySearch ?? 'Search memory…', testId: 'as1-mem-search' }),
        h(Button, { label: t.as1MemoryAddBtn ?? 'Add memory', small: true, variant: 'primary', disabled: busy !== null, onClick: () => setAddingMem(v => !v), testId: 'as1-mem-add' })),
      h('div', { className: 'as-muted', style: { fontSize: '12px' } }, t.as1MemoryHint),
      addingMem ? h('form', { className: 'as-card', 'data-testid': 'as1-mem-form', onSubmit: saveMemory },
        h('div', { className: 'as-grid-2' },
          h(Field, { label: t.as1MemoryScope ?? 'Scope' },
            h('select', { className: 'as-input', value: memForm.scope, 'data-testid': 'as1-mem-scope', onChange: e => setMemForm(prev => ({ ...prev, scope: e.target.value })) },
              h('option', { value: 'global' }, t.as1MemoryScopeGlobal ?? 'Global'),
              h('option', { value: 'project' }, t.as1MemoryScopeProject ?? 'Project'))),
          h(Field, { label: t.as1MemoryCategory ?? 'Category' },
            h('select', { className: 'as-input', value: memForm.category, 'data-testid': 'as1-mem-category', onChange: e => setMemForm(prev => ({ ...prev, category: e.target.value })) },
              ...AS1_CATEGORIES.map(c => h('option', { key: c, value: c }, t.as1Categories?.[c] ?? c))))),
        memForm.scope === 'project' ? h(Field, { label: t.wfProjectLabel ?? 'Project', wide: true },
          h('select', { className: 'as-input', value: memForm.project_id, 'data-testid': 'as1-mem-project', onChange: e => setMemForm(prev => ({ ...prev, project_id: e.target.value })) },
            h('option', { value: '' }, '—'),
            ...projects.map(p => h('option', { key: p.project_id, value: p.project_id }, p.name)))) : null,
        h(Field, { label: t.as1MemoryKey ?? 'Key', wide: true },
          h(TextInput, { value: memForm.key, onChange: v => setMemForm(prev => ({ ...prev, key: v })), placeholder: 'preferred_test_runner', testId: 'as1-mem-key' })),
        h(Field, { label: t.as1MemoryValue ?? 'Value', wide: true },
          h(TextInput, { value: memForm.value, onChange: v => setMemForm(prev => ({ ...prev, value: v })), placeholder: 'Always run vitest before PR', testId: 'as1-mem-value' })),
        h('div', { className: 'as-actions' },
          h(Button, { label: t.save, small: true, variant: 'primary', submit: true, disabled: busy !== null || !memCanSave, testId: 'as1-mem-save' }),
          h(Button, { label: t.cancel, small: true, variant: 'ghost', onClick: () => setAddingMem(false), testId: 'as1-mem-cancel' }))) : null,
      loaded && shownMemories.length === 0 && !addingMem ? h(Empty, { text: t.as1MemoryEmpty ?? 'No memory entries yet.' }) : null,
      ...shownMemories.map(mem => {
        const confirming = confirmMemId === mem.memory_id;
        return h('div', { key: mem.memory_id, className: 'as-card', 'data-testid': 'as1-mem-row', 'data-memory-id': mem.memory_id },
          h('div', { className: 'as-row' },
            h('code', { className: 'as-mono' }, mem.key),
            h('span', { className: 'as-chip' }, t.as1Categories?.[mem.category] ?? mem.category),
            h('span', { className: 'as-chip' }, mem.scope === 'project' && mem.project_id ? projName(mem.project_id) : (t.as1MemoryScopeGlobal ?? 'Global')),
            h('span', { className: 'as-grow' }),
            h(Button, {
              label: t.as1ArchiveBtn ?? 'Archive', small: true, variant: 'ghost', disabled: busy !== null,
              testId: `as1-mem-archive-${mem.memory_id}`,
              onClick: () => run(`mem-archive:${mem.memory_id}`, async () => { await call('memory.archive', { memory_id: mem.memory_id }); if (alive.current) await refresh(triageFilter); }),
            }),
            !confirming
              ? h(Button, { label: t.remove, small: true, variant: 'danger', disabled: busy !== null, testId: `as1-mem-remove-${mem.memory_id}`, onClick: () => setConfirmMemId(mem.memory_id) })
              : h(React.Fragment, null,
                  h(Button, {
                    label: t.notifyConfirmRemoveBtn ?? 'Confirm remove', small: true, variant: 'danger', disabled: busy !== null,
                    testId: `as1-mem-remove-confirm-${mem.memory_id}`,
                    onClick: () => { setConfirmMemId(null); return run(`mem-remove:${mem.memory_id}`, async () => { await call('memory.remove', { memory_id: mem.memory_id }); if (alive.current) await refresh(triageFilter); }); },
                  }),
                  h(Button, { label: t.cancel, small: true, variant: 'ghost', onClick: () => setConfirmMemId(null) }))),
          h('div', { className: 'as-muted', style: { marginTop: '4px', fontSize: '12px', whiteSpace: 'pre-wrap' } }, mem.value));
      }));
  };
}
