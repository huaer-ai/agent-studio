// v2.3 Unified Remote Skills, Rules & Prompt Templates Drawer (P1-4).
// Mounted as a segmented sub-tab inside CockpitScriptsDrawer so the 8 top-level Workbench tabs stay 100% unclipped.
// Inlined into workspaces-tab.mjs via assets.mjs (`csk` / `CSK_` prefix).
import { cdrDeliverPrompt } from './cockpit-diff-review.mjs';

const CSK_FILTERS = Object.freeze(['all', 'template', 'skill', 'rule']);

export function createCockpitSkillsDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function CockpitSkillsDrawer({ t, workspace, onSendPrompt }) {
    const [items, setItems] = useState([]);
    const [lastSync, setLastSync] = useState(null);
    const [filter, setFilter] = useState('all');
    const [loading, setLoading] = useState(true);
    const [adding, setAdding] = useState(false);
    const [name, setName] = useState('');
    const [kind, setKind] = useState('template');
    const [desc, setDesc] = useState('');
    const [content, setContent] = useState('');
    const [expandedId, setExpandedId] = useState(null);
    const [busy, setBusy] = useState(null);
    const [feedback, setFeedback] = useState(null);
    const [error, setError] = useState(null);
    const aliveRef = useRef(true);

    const loadLibrary = async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await call('skills.list', {
          ...(workspace?.workspace_id ? { workspace_id: workspace.workspace_id } : {}),
        });
        if (!aliveRef.current) return;
        setItems(Array.isArray(res?.items) ? res.items : []);
        setLastSync(res?.last_sync ?? null);
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setLoading(false);
      }
    };

    useEffect(() => {
      aliveRef.current = true;
      void loadLibrary();
      return () => { aliveRef.current = false; };
    }, [workspace?.workspace_id]);

    const submitSave = async ev => {
      ev?.preventDefault?.();
      if (busy || !name.trim() || !content.trim()) return;
      setBusy('save');
      setError(null);
      setFeedback(null);
      try {
        const res = await call('skills.save', {
          name: name.trim(),
          kind,
          ...(desc.trim() ? { description: desc.trim() } : {}),
          content: content.trim(),
        });
        if (!aliveRef.current) return;
        setName(''); setDesc(''); setContent(''); setAdding(false);
        setFeedback(t.skillsSavedDone ? t.skillsSavedDone(res?.item?.name ?? '') : `Saved "${res?.item?.name ?? ''}".`);
        await loadLibrary();
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    const removeItem = async id => {
      if (busy) return;
      setBusy(`rm:${id}`);
      setError(null);
      setFeedback(null);
      try {
        await call('skills.remove', { id });
        if (aliveRef.current) await loadLibrary();
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    const syncWorkspace = async (ids = null) => {
      if (busy || !workspace?.workspace_id) return;
      setBusy(ids ? `sync:${ids[0]}` : 'sync-all');
      setError(null);
      setFeedback(null);
      try {
        const res = await call('skills.sync_workspace', {
          workspace_id: workspace.workspace_id,
          ...(Array.isArray(ids) ? { ids } : {}),
          include_claude_commands: true,
        });
        if (!aliveRef.current) return;
        setLastSync(res);
        setFeedback(t.skillsSyncedDone ? t.skillsSyncedDone(res?.synced_count ?? 0) : `Synced ${res?.synced_count ?? 0} file(s) to workspace.`);
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    const sendTemplate = async item => {
      if (busy) return;
      setBusy(`send:${item.id}`);
      setError(null);
      setFeedback(null);
      try {
        const out = await cdrDeliverPrompt(onSendPrompt, item.content, t);
        if (aliveRef.current && out?.message) setFeedback(out.message);
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    const visible = filter === 'all' ? items : items.filter(it => it.kind === filter);
    const filterLabel = k => (k === 'all' ? (t.inboxFilterAll ?? 'All')
      : k === 'template' ? (t.skillsKindTemplate ?? 'Templates')
      : k === 'skill' ? (t.skillsKindSkill ?? 'Skills')
      : (t.skillsKindRule ?? 'Rules'));

    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' }, 'data-testid': 'cockpit-skills-drawer' },
      h('div', { className: 'as-row', style: { justifyContent: 'space-between', gap: '6px' } },
        h('div', { className: 'as-seg' },
          ...CSK_FILTERS.map(k => h(Button, {
            key: k, label: filterLabel(k), small: true, pressed: filter === k,
            onClick: () => setFilter(k), testId: `skills-filter-${k}`,
          }))),
        h('div', { className: 'as-actions' },
          h(Button, {
            label: busy === 'sync-all' ? (t.loading ?? '…') : `⬇ ${t.skillsSyncBtn ?? 'Sync to Workspace'}`,
            small: true, variant: 'primary', disabled: Boolean(busy) || !workspace?.workspace_id,
            onClick: () => void syncWorkspace(null), testId: 'skills-sync-btn',
          }),
          h(Button, {
            label: adding ? (t.cancel ?? 'Cancel') : `+ ${t.skillsAddBtn ?? 'New'}`,
            small: true, variant: adding ? 'ghost' : undefined,
            onClick: () => setAdding(v => !v), testId: 'skills-add-toggle',
          }))),

      lastSync ? h('div', { className: 'as-muted', style: { fontSize: '11.5px' }, 'data-testid': 'skills-sync-receipt' },
        `✓ ${t.skillsSyncedDone ? t.skillsSyncedDone(lastSync.synced_count ?? 0) : `Synced ${lastSync.synced_count ?? 0} file(s)`} · ${(lastSync.files ?? []).slice(0, 3).map(f => f.path).join(', ')}`) : null,

      error ? h(Problem, { t, error, testId: 'skills-error' }) : null,
      feedback ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', 'data-testid': 'skills-feedback' }, feedback) : null,

      adding ? h('form', { className: 'as-branch-panel', style: { display: 'flex', flexDirection: 'column', gap: '6px' }, onSubmit: submitSave, 'data-testid': 'skills-add-form' },
        h('div', { className: 'as-row', style: { gap: '6px', flexWrap: 'nowrap' } },
          h('input', {
            className: 'as-input as-grow', style: { padding: '4px 8px', fontSize: '12px', minWidth: 0 },
            value: name, placeholder: t.skillsNamePlaceholder ?? 'Name (e.g. API Contract Review)…',
            onChange: e => setName(e.target.value), 'data-testid': 'skills-name-input',
          }),
          h('select', {
            className: 'as-input', style: { width: 'auto', flex: 'none', padding: '4px 6px', fontSize: '12px' },
            value: kind, onChange: e => setKind(e.target.value), 'data-testid': 'skills-kind-select',
          },
            h('option', { value: 'template' }, t.skillsKindTemplate ?? 'Template'),
            h('option', { value: 'skill' }, t.skillsKindSkill ?? 'Skill'),
            h('option', { value: 'rule' }, t.skillsKindRule ?? 'Rule'))),
        h('input', {
          className: 'as-input', style: { padding: '4px 8px', fontSize: '12px' },
          value: desc, placeholder: t.skillsDescPlaceholder ?? 'Short description (optional)…',
          onChange: e => setDesc(e.target.value), 'data-testid': 'skills-desc-input',
        }),
        h('textarea', {
          className: 'as-input as-mono', rows: 4, style: { padding: '6px 8px', fontSize: '11.5px', resize: 'vertical' },
          value: content, placeholder: t.skillsContentPlaceholder ?? 'Markdown skill instructions, rules, or reusable prompt template…',
          onChange: e => setContent(e.target.value), 'data-testid': 'skills-content-input',
        }),
        h('div', { className: 'as-actions' },
          h(Button, {
            label: busy === 'save' ? (t.loading ?? '…') : (t.save ?? 'Save'),
            small: true, variant: 'primary', submit: true,
            disabled: Boolean(busy) || !name.trim() || !content.trim(), testId: 'skills-save-submit',
          }),
          h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setAdding(false) }))) : null,

      loading && items.length === 0
        ? h('div', { className: 'as-muted' }, t.loading ?? 'Loading…')
        : visible.length === 0
          ? h('div', { className: 'as-muted' }, t.skillsEmpty ?? 'No items in this category.')
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
              ...visible.map(it => {
                const expanded = expandedId === it.id;
                const tone = it.kind === 'rule' ? 'warn' : it.kind === 'skill' ? 'ok' : undefined;
                return h('div', { key: it.id, className: 'as-issue-card', 'data-testid': `skill-item-${it.slug}` },
                  h('div', { className: 'as-row', style: { gap: '6px' } },
                    h('span', { className: 'as-chip', 'data-tone': tone, style: { fontSize: '10px', padding: '0 6px', flex: 'none' }, 'data-testid': `skill-kind-${it.slug}` },
                      t.skillsKindBadge?.[it.kind] ?? it.kind),
                    h('button', {
                      type: 'button', className: 'as-cockpit-link as-grow',
                      style: { textAlign: 'left', color: 'inherit', fontWeight: 550, padding: 0 },
                      onClick: () => setExpandedId(expanded ? null : it.id),
                    }, it.name),
                    h('span', { className: 'as-muted as-mono', style: { fontSize: '10.5px' } }, it.slug)),
                  it.description ? h('div', { className: 'as-muted', style: { fontSize: '11.5px' } }, it.description) : null,
                  expanded ? h('pre', { className: 'as-ri-tool-out as-mono', style: { maxHeight: '130px' } }, it.content) : null,
                  h('div', { className: 'as-actions' },
                    h(Button, {
                      label: busy === `send:${it.id}` ? (t.loading ?? '…') : `▶ ${t.skillsSendBtn ?? 'Send to Agent'}`,
                      small: true, variant: 'primary', disabled: Boolean(busy),
                      onClick: () => void sendTemplate(it), testId: `skill-send-${it.slug}`,
                    }),
                    h(Button, {
                      label: busy === `sync:${it.id}` ? (t.loading ?? '…') : `⬇ ${t.skillsSyncOneBtn ?? 'Sync file'}`,
                      small: true, disabled: Boolean(busy) || !workspace?.workspace_id,
                      onClick: () => void syncWorkspace([it.id]), testId: `skill-sync-one-${it.slug}`,
                    }),
                    !it.builtin ? h(Button, {
                      label: '×', small: true, variant: 'ghost', danger: true, disabled: Boolean(busy),
                      onClick: () => void removeItem(it.id), testId: `skill-rm-${it.slug}`,
                    }) : null));
              })));
  };
}
