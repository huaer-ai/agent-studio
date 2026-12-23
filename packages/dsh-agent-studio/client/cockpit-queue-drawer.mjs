// v2.3 Structured In-Session Prompt Queue Drawer (P2-6A):
// Stage, edit, reorder, cancel, send, or promote-to-steer follow-up prompts inside CockpitRunsDrawer.
// Inlined into workspaces-tab.mjs via assets.mjs (`cqu` / `CQU_` prefix).
import { cdrDeliverPrompt } from './cockpit-diff-review.mjs';

export function createCockpitQueueDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function CockpitQueueDrawer({ t, sessionId, onSendPrompt }) {
    const [items, setItems] = useState([]);
    const [loading, setLoading] = useState(true);
    const [draft, setDraft] = useState('');
    const [editingId, setEditingId] = useState(null);
    const [editText, setEditText] = useState('');
    const [busy, setBusy] = useState(null);
    const [feedback, setFeedback] = useState(null);
    const [error, setError] = useState(null);
    const aliveRef = useRef(true);

    const loadQueue = async () => {
      if (!sessionId) { setItems([]); setLoading(false); return; }
      setLoading(true);
      setError(null);
      try {
        const res = await call('queue.list', { session_id: sessionId });
        if (aliveRef.current) setItems(Array.isArray(res?.items) ? res.items : []);
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setLoading(false);
      }
    };

    useEffect(() => {
      aliveRef.current = true;
      setEditingId(null);
      setFeedback(null);
      void loadQueue();
      return () => { aliveRef.current = false; };
    }, [sessionId]);

    const mutate = async (key, payload) => {
      if (busy || !sessionId) return null;
      setBusy(key);
      setError(null);
      setFeedback(null);
      try {
        const res = await call('queue.mutate', { session_id: sessionId, ...payload });
        if (!aliveRef.current) return null;
        if (Array.isArray(res?.items)) setItems(res.items);
        return res;
      } catch (err) {
        if (aliveRef.current) setError(err);
        return null;
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    const submitAdd = async ev => {
      ev?.preventDefault?.();
      if (!draft.trim()) return;
      const res = await mutate('add', { action: 'add', text: draft.trim() });
      if (res && aliveRef.current) setDraft('');
    };

    const submitEdit = async ev => {
      ev?.preventDefault?.();
      if (!editingId || !editText.trim()) return;
      const res = await mutate(`edit:${editingId}`, { action: 'edit', item_id: editingId, text: editText.trim() });
      if (res && aliveRef.current) { setEditingId(null); setEditText(''); }
    };

    const dispatchItem = async (item, mode) => {
      if (busy) return;
      setBusy(`${mode}:${item.id}`);
      setError(null);
      setFeedback(null);
      try {
        const deliver = typeof onSendPrompt === 'function' ? text => onSendPrompt(text, mode) : undefined;
        const out = await cdrDeliverPrompt(deliver, item.text, t);
        if (!aliveRef.current) return;
        const next = await call('queue.mutate', { session_id: sessionId, action: 'remove', item_id: item.id });
        if (aliveRef.current && Array.isArray(next?.items)) setItems(next.items);
        setFeedback(mode === 'steer'
          ? (t.queueSteeredDone ?? 'Promoted to live steer immediately.')
          : (out?.message ?? t.queueSentDone ?? 'Queued prompt delivered to session.'));
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '4px' }, 'data-testid': 'cockpit-queue-drawer' },
      h('div', { className: 'as-muted', style: { fontSize: '11.5px' } },
        t.queueHint ?? 'Stage follow-up instructions while the agent runs. Edit, reorder, send in order, or promote directly to steer.'),
      error ? h(Problem, { t, error, testId: 'queue-error' }) : null,
      feedback ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', 'data-testid': 'queue-feedback' }, feedback) : null,

      h('form', { className: 'as-row', style: { flexWrap: 'nowrap', gap: '6px' }, onSubmit: submitAdd },
        h('input', {
          className: 'as-input as-grow', style: { padding: '4px 8px', fontSize: '12px', minWidth: 0 },
          value: draft, disabled: Boolean(busy) || !sessionId,
          placeholder: t.queueInputPlaceholder ?? 'Queue a follow-up prompt (saved across reloads)…',
          onChange: e => setDraft(e.target.value), 'data-testid': 'queue-input',
        }),
        h(Button, {
          label: `+ ${t.queueAddBtn ?? 'Queue'}`, small: true, variant: 'primary', submit: true,
          disabled: Boolean(busy) || !draft.trim() || !sessionId, testId: 'queue-add-btn',
        }),
        items.length > 1 ? h(Button, {
          label: t.diffReviewClearBtn ?? 'Clear', small: true, variant: 'ghost', disabled: Boolean(busy),
          onClick: () => void mutate('clear', { action: 'clear' }), testId: 'queue-clear-btn',
        }) : null),

      loading && items.length === 0
        ? h('div', { className: 'as-muted' }, t.loading ?? 'Loading…')
        : items.length === 0
          ? h('div', { className: 'as-muted', 'data-testid': 'queue-empty' }, t.queueEmpty ?? 'No follow-up prompts queued for this session.')
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
              ...items.map((item, idx) => {
                const isEditing = editingId === item.id;
                return h('div', { key: item.id, className: 'as-issue-card', 'data-testid': `queue-item-${item.id}` },
                  isEditing
                    ? h('form', { style: { display: 'flex', flexDirection: 'column', gap: '5px' }, onSubmit: submitEdit },
                        h('textarea', {
                          className: 'as-input', rows: 2, style: { padding: '4px 8px', fontSize: '12px' },
                          value: editText, onChange: e => setEditText(e.target.value), 'data-testid': `queue-edit-input-${item.id}`,
                        }),
                        h('div', { className: 'as-actions' },
                          h(Button, { label: t.save ?? 'Save', small: true, variant: 'primary', submit: true, disabled: !editText.trim() || Boolean(busy), testId: `queue-edit-save-${item.id}` }),
                          h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setEditingId(null) })))
                    : h(React.Fragment, null,
                        h('div', { className: 'as-row', style: { gap: '6px', alignItems: 'flex-start' } },
                          h('span', { className: 'as-chip as-mono', style: { fontSize: '10px', padding: '0 6px', flex: 'none' } }, `#${idx + 1}`),
                          h('div', { className: 'as-grow', style: { fontSize: '12.5px', whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, item.text)),
                        h('div', { className: 'as-actions' },
                          h(Button, {
                            label: `▶ ${t.queueSendBtn ?? 'Send'}`, small: true, variant: 'primary', disabled: Boolean(busy),
                            onClick: () => void dispatchItem(item, 'queue'), testId: `queue-send-${item.id}`,
                          }),
                          h(Button, {
                            label: `⚡ ${t.queueSteerBtn ?? 'Steer now'}`, small: true, disabled: Boolean(busy),
                            onClick: () => void dispatchItem(item, 'steer'), testId: `queue-steer-${item.id}`,
                          }),
                          h(Button, {
                            label: t.edit ?? 'Edit', small: true, variant: 'ghost', disabled: Boolean(busy),
                            onClick: () => { setEditingId(item.id); setEditText(item.text); }, testId: `queue-edit-${item.id}`,
                          }),
                          idx > 0 ? h(Button, {
                            label: '↑', small: true, variant: 'ghost', disabled: Boolean(busy),
                            onClick: () => void mutate(`up:${item.id}`, { action: 'move', item_id: item.id, direction: 'up' }),
                            testId: `queue-up-${item.id}`,
                          }) : null,
                          idx < items.length - 1 ? h(Button, {
                            label: '↓', small: true, variant: 'ghost', disabled: Boolean(busy),
                            onClick: () => void mutate(`dn:${item.id}`, { action: 'move', item_id: item.id, direction: 'down' }),
                            testId: `queue-down-${item.id}`,
                          }) : null,
                          h(Button, {
                            label: '×', small: true, variant: 'ghost', danger: true, disabled: Boolean(busy),
                            onClick: () => void mutate(`rm:${item.id}`, { action: 'remove', item_id: item.id }),
                            testId: `queue-rm-${item.id}`,
                          }))));
              })));
  };
}
