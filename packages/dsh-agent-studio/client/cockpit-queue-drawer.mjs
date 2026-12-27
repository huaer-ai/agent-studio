// v2.3 Structured In-Session Prompt Queue Drawer (P2-6A):
// Stage, edit, reorder, cancel, send, or promote-to-steer follow-up prompts inside CockpitRunsDrawer.
// Inlined into workspaces-tab.mjs via assets.mjs (`cqu` / `CQU_` prefix).
import { cdrDeliverPrompt } from './cockpit-diff-review.mjs';

const CQU_QUEUE_EVENT = 'agent-studio:queue-changed';
const cquAutoDrainBySession = new Map();

export function cquGetAutoDrain(sessionId) {
  if (!sessionId) return true;
  return cquAutoDrainBySession.has(sessionId) ? cquAutoDrainBySession.get(sessionId) : true;
}

export function cquSetAutoDrain(sessionId, enabled) {
  if (!sessionId) return;
  cquAutoDrainBySession.set(sessionId, Boolean(enabled));
}

function cquNotifyQueueChanged(sessionId, items) {
  try {
    globalThis.dispatchEvent?.(new CustomEvent(CQU_QUEUE_EVENT, { detail: { sessionId, items } }));
  } catch (err) {
    console.warn('agent-studio: queue event dispatch skipped:', err?.message ?? err);
  }
}

/** Auto-dispatch the next queued prompt atomically when an active turn transitions back to idle (O-P1-7). */
export function usePromptQueueAutoDrain({ React, call, sessionId, isBusy, sendDshPrompt }) {
  const { useEffect, useRef } = React;
  const wasBusyRef = useRef(false);
  const busyNowRef = useRef(Boolean(isBusy));
  const sessionIdRef = useRef(sessionId);
  const drainingSessionsRef = useRef(new Set());
  const lastDrainedBySessionRef = useRef(new Map());
  const callRef = useRef(call);
  const sendRef = useRef(sendDshPrompt);

  busyNowRef.current = Boolean(isBusy);
  sessionIdRef.current = sessionId;
  callRef.current = call;
  sendRef.current = sendDshPrompt;

  useEffect(() => {
    wasBusyRef.current = Boolean(isBusy);
  }, [sessionId]);

  useEffect(() => {
    const prevBusy = wasBusyRef.current;
    wasBusyRef.current = Boolean(isBusy);
    const targetSession = sessionId;
    if (!targetSession || typeof sendRef.current !== 'function') return undefined;
    if (!prevBusy || isBusy || drainingSessionsRef.current.has(targetSession) || !cquGetAutoDrain(targetSession)) return undefined;

    let cancelled = false;
    const timer = setTimeout(async () => {
      if (cancelled || sessionIdRef.current !== targetSession || busyNowRef.current
        || drainingSessionsRef.current.has(targetSession) || !cquGetAutoDrain(targetSession)) return;
      drainingSessionsRef.current.add(targetSession);
      const requeueFront = async (popped, mode) => {
        lastDrainedBySessionRef.current.delete(targetSession);
        await callRef.current('queue.mutate', {
          session_id: targetSession, action: 'prepend', item_id: popped.id, text: popped.text, mode,
        }).then(r => {
          if (Array.isArray(r?.items)) cquNotifyQueueChanged(targetSession, r.items);
        }).catch(reAddErr => console.warn('agent-studio: prompt queue requeue failed:', reAddErr?.message ?? reAddErr));
      };
      try {
        // Atomic server-side pop_next prevents multi-tab double-dispatch and remove-failure replay.
        const popRes = await callRef.current('queue.mutate', { session_id: targetSession, action: 'pop_next' });
        const popped = popRes?.popped;
        if (Array.isArray(popRes?.items)) cquNotifyQueueChanged(targetSession, popRes.items);
        if (!popped || !popped.id || !popped.text || popped.id === lastDrainedBySessionRef.current.get(targetSession)) return;
        lastDrainedBySessionRef.current.set(targetSession, popped.id);
        const mode = popped.mode === 'steer' ? 'steer' : 'queue';
        let delivered;
        try {
          delivered = await sendRef.current(targetSession, popped.text, mode);
        } catch (sendErr) {
          console.warn('agent-studio: prompt queue send rejected; requeuing at front:', sendErr?.message ?? sendErr);
          await requeueFront(popped, mode);
          return;
        }
        if (delivered?.ok === false) await requeueFront(popped, mode);
      } catch (err) {
        lastDrainedBySessionRef.current.delete(targetSession);
        console.warn('agent-studio: prompt queue auto-drain skipped:', err?.message ?? err);
      } finally {
        drainingSessionsRef.current.delete(targetSession);
      }
    }, 300);
    timer.unref?.();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [sessionId, isBusy]);
}

export function createCockpitQueueDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function CockpitQueueDrawer({ t, sessionId, eventTick = 0, onCountChange, onSendPrompt }) {
    const [items, setItems] = useState([]);
    const [autoDrain, setAutoDrain] = useState(() => cquGetAutoDrain(sessionId));
    const [loading, setLoading] = useState(true);
    const [draft, setDraft] = useState('');
    const [editingId, setEditingId] = useState(null);
    const [editText, setEditText] = useState('');
    const [confirmClear, setConfirmClear] = useState(false);
    const [busy, setBusy] = useState(null);
    const [feedback, setFeedback] = useState(null);
    const [error, setError] = useState(null);
    const aliveRef = useRef(true);
    const loadSeqRef = useRef(0);
    const sessionIdRef = useRef(sessionId);
    sessionIdRef.current = sessionId;

    const applyItems = next => {
      const list = Array.isArray(next) ? next : [];
      setItems(list);
      onCountChange?.(list.length);
      if (list.length <= 1) setConfirmClear(false);
    };

    const loadQueue = async () => {
      const seq = ++loadSeqRef.current;
      if (!sessionId) { applyItems([]); setLoading(false); return; }
      setLoading(true);
      setError(null);
      try {
        const res = await call('queue.list', { session_id: sessionId });
        if (aliveRef.current && loadSeqRef.current === seq) applyItems(res?.items);
      } catch (err) {
        if (aliveRef.current && loadSeqRef.current === seq) setError(err);
      } finally {
        if (aliveRef.current && loadSeqRef.current === seq) setLoading(false);
      }
    };

    useEffect(() => {
      aliveRef.current = true;
      setBusy(null);
      setEditingId(null);
      setConfirmClear(false);
      setFeedback(null);
      setAutoDrain(cquGetAutoDrain(sessionId));
      void loadQueue();
      const onChanged = ev => {
        if (!aliveRef.current || ev?.detail?.sessionId !== sessionId) return;
        if (Array.isArray(ev.detail.items)) applyItems(ev.detail.items);
      };
      globalThis.addEventListener?.(CQU_QUEUE_EVENT, onChanged);
      return () => {
        aliveRef.current = false;
        globalThis.removeEventListener?.(CQU_QUEUE_EVENT, onChanged);
      };
    }, [sessionId]);
    useEffect(() => { if (eventTick) void loadQueue(); }, [eventTick]);

    const mutate = async (key, payload) => {
      const targetSession = sessionId;
      if (busy || !targetSession) return null;
      setBusy(key);
      setError(null);
      setFeedback(null);
      try {
        const res = await call('queue.mutate', { session_id: targetSession, ...payload });
        if (!aliveRef.current || sessionIdRef.current !== targetSession) return null;
        if (Array.isArray(res?.items)) applyItems(res.items);
        return res;
      } catch (err) {
        if (aliveRef.current && sessionIdRef.current === targetSession) setError(err);
        return null;
      } finally {
        if (aliveRef.current && sessionIdRef.current === targetSession) setBusy(null);
      }
    };

    const submitAdd = async ev => {
      ev?.preventDefault?.();
      const targetSession = sessionId;
      if (!draft.trim()) return;
      const res = await mutate('add', { action: 'add', text: draft.trim() });
      if (res && aliveRef.current && sessionIdRef.current === targetSession) setDraft('');
    };

    const submitEdit = async ev => {
      ev?.preventDefault?.();
      const targetSession = sessionId;
      if (!editingId || !editText.trim()) return;
      const res = await mutate(`edit:${editingId}`, { action: 'edit', item_id: editingId, text: editText.trim() });
      if (res && aliveRef.current && sessionIdRef.current === targetSession) { setEditingId(null); setEditText(''); }
    };

    const dispatchItem = async (item, mode) => {
      if (busy) return;
      const targetSession = sessionId;
      setBusy(`${mode}:${item.id}`);
      setError(null);
      setFeedback(null);
      try {
        const deliver = typeof onSendPrompt === 'function' ? text => onSendPrompt(text, mode) : undefined;
        const out = await cdrDeliverPrompt(deliver, item.text, t);
        const next = await call('queue.mutate', { session_id: targetSession, action: 'remove', item_id: item.id });
        if (Array.isArray(next?.items)) cquNotifyQueueChanged(targetSession, next.items);
        if (!aliveRef.current || sessionIdRef.current !== targetSession) return;
        if (Array.isArray(next?.items)) applyItems(next.items);
        setFeedback(mode === 'steer'
          ? (t.queueSteeredDone ?? 'Promoted to live steer immediately.')
          : (out?.message ?? t.queueSentDone ?? 'Queued prompt delivered to session.'));
      } catch (err) {
        if (aliveRef.current && sessionIdRef.current === targetSession) setError(err);
      } finally {
        if (aliveRef.current && sessionIdRef.current === targetSession) setBusy(null);
      }
    };

    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '4px' }, 'data-testid': 'cockpit-queue-drawer' },
      h('div', { className: 'as-muted', style: { fontSize: '11.5px' } },
        t.queueHint ?? 'Stage follow-up instructions while the agent runs. Edit, reorder, send in order, or promote directly to steer.'),
      h('label', { className: 'as-muted', style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '11.5px', cursor: 'pointer' } },
        h('input', {
          type: 'checkbox', checked: autoDrain,
          onChange: e => { const v = e.target.checked; setAutoDrain(v); cquSetAutoDrain(sessionId, v); },
          'data-testid': 'queue-autodrain-toggle',
        }),
        t.queueAutoDrainLabel ?? 'Auto-send next queued prompt when the current turn finishes'),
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
        items.length > 1 ? (confirmClear
          ? h(React.Fragment, null,
              h(Button, {
                label: t.queueClearConfirm ?? 'Clear all?', small: true, danger: true, disabled: Boolean(busy),
                onClick: () => { setConfirmClear(false); void mutate('clear', { action: 'clear' }); }, testId: 'queue-clear-confirm',
              }),
              h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setConfirmClear(false), testId: 'queue-clear-cancel' }))
          : h(Button, {
              label: t.diffReviewClearBtn ?? 'Clear', small: true, variant: 'ghost', danger: true, disabled: Boolean(busy),
              onClick: () => setConfirmClear(true), testId: 'queue-clear-btn',
            })) : null),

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
                          value: editText, onChange: e => setEditText(e.target.value),
                          onKeyDown: e => {
                            if (e.key === 'Escape') { e.preventDefault(); setEditingId(null); }
                            else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); void submitEdit(); }
                          },
                          'data-testid': `queue-edit-input-${item.id}`,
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
                            title: t.queueMoveUp ?? 'Move up', ariaLabel: t.queueMoveUp ?? 'Move up',
                            onClick: () => void mutate(`up:${item.id}`, { action: 'move', item_id: item.id, direction: 'up' }),
                            testId: `queue-up-${item.id}`,
                          }) : null,
                          idx < items.length - 1 ? h(Button, {
                            label: '↓', small: true, variant: 'ghost', disabled: Boolean(busy),
                            title: t.queueMoveDown ?? 'Move down', ariaLabel: t.queueMoveDown ?? 'Move down',
                            onClick: () => void mutate(`dn:${item.id}`, { action: 'move', item_id: item.id, direction: 'down' }),
                            testId: `queue-down-${item.id}`,
                          }) : null,
                          h(Button, {
                            label: '×', small: true, variant: 'ghost', danger: true, disabled: Boolean(busy),
                            title: t.queueRemove ?? 'Remove', ariaLabel: t.queueRemove ?? 'Remove',
                            onClick: () => void mutate(`rm:${item.id}`, { action: 'remove', item_id: item.id }),
                            testId: `queue-rm-${item.id}`,
                          }))));
              })));
  };
}
