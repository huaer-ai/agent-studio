// v2.2 Multi-Account Subscription Pool & Automatic 429 Failover UI Strip for AgentsTab (P1-5).
// Inlined into profiles-tab.mjs via assets.mjs (`apool` / `APOOL_` prefix).

export function apoolFmtRemaining(sec, t = null) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  if (s < 60) return t?.agentPoolFmtSec ? t.agentPoolFmtSec(s) : `${s}s`;
  const m = Math.ceil(s / 60);
  if (m < 60) return t?.agentPoolFmtMin ? t.agentPoolFmtMin(m) : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  if (t?.agentPoolFmtHr) return t.agentPoolFmtHr(h, rm);
  return rm > 0 ? `${h}h${rm}m` : `${h}h`;
}

export function createSubscriptionPoolPanel({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState } = React;

  return function SubscriptionPoolPanel({ t, agent, hostId, onChanged }) {
    const pool = agent.subscription_pool ?? { backend: agent.id, active_slot: 'default', total_slots: 0, ready_slots: 0, cooldown_slots: 0, failover_count: 0, last_failover: null, slots: [] };
    const [labelInput, setLabelInput] = useState('');
    const [busy, setBusy] = useState(null);
    const [confirmRemove, setConfirmRemove] = useState(null);
    const [notice, setNotice] = useState(null);
    const [err, setErr] = useState(null);

    const runOp = async (key, method, payload, okMsgFn) => {
      if (busy) return false;
      setBusy(key);
      setErr(null);
      setNotice(null);
      try {
        const res = await call(method, payload);
        if (okMsgFn) setNotice(okMsgFn(res));
        await onChanged?.();
        return true;
      } catch (e) {
        setErr(e);
        return false;
      } finally {
        setBusy(null);
      }
    };

    const submitSave = async ev => {
      ev?.preventDefault?.();
      const cleanLabel = labelInput.trim();
      const ok = await runOp('save', 'agent_auth.pool.save_slot', {
        backend: agent.id,
        ...(cleanLabel ? { label: cleanLabel } : {}),
        ...(hostId && !agent.cluster_auth ? { host_id: hostId } : {}),
        activate: false,
      }, res => (t.agentPoolSavedDone ? t.agentPoolSavedDone(res?.slot_id ?? '') : `Saved account slot "${res?.slot_id ?? ''}".`));
      if (ok) setLabelInput('');
    };

    const triggerFailover = () => runOp('failover', 'agent_auth.pool.failover', {
      backend: agent.id,
      reason: 'Manual 429 cooldown failover',
      cooldown_sec: 900,
    }, res => (res?.failed_over
      ? (t.agentPoolFailoverDone ? t.agentPoolFailoverDone(res.from_slot, res.to_slot) : `Switched ${res.from_slot} → ${res.to_slot} (15m cooldown).`)
      : (t.agentPoolNoStandby ?? 'Active account entered cooldown; add another slot for automatic failover.')));

    const slots = Array.isArray(pool.slots) ? pool.slots : [];
    const canSaveCurrent = Boolean(agent.cluster_auth || (hostId && agent.hosts?.some(x => x.host_id === hostId && x.subscription_authenticated)));

    return h('div', { className: 'as-pool-box', 'data-testid': `agent-pool-panel-${agent.id}` },
      h('div', { className: 'as-head', style: { gap: '6px' } },
        h('strong', { style: { fontSize: '12px' } }, t.agentPoolTitle ?? 'Multi-Account Pool & 429 Failover'),
        pool.failover_count > 0 ? h('span', { className: 'as-chip as-mono', 'data-tone': 'warn' }, `⚡ ${pool.failover_count}`) : null,
        h('span', { className: 'as-grow' }),
        slots.length > 0 ? h(Button, {
          label: busy === 'failover' ? (t.loading ?? '…') : `⚡ ${t.agentPoolFailoverBtn ?? 'Failover (429)'}`,
          small: true, disabled: Boolean(busy),
          title: t.agentPoolFailoverHint ?? 'Mark active slot in 15m cooldown and promote the next healthy account across all hosts',
          onClick: triggerFailover, testId: `agent-pool-failover-${agent.id}`,
        }) : null),

      h('div', { className: 'as-muted', style: { fontSize: '11.5px' } },
        t.agentPoolDesc ?? 'On HTTP 429 / quota limit, the active slot enters 15m cooldown and all hosts auto-switch to the next healthy account.'),

      err ? h(Problem, { t, error: err, className: 'as-note', testId: `agent-pool-error-${agent.id}` }) : null,
      notice ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', 'data-testid': `agent-pool-notice-${agent.id}` }, notice) : null,

      slots.length === 0
        ? h('div', { className: 'as-muted', style: { fontSize: '11.5px' } },
            t.agentPoolEmpty ?? 'No pool slots yet. Sign in above, then save your login as a named slot before adding a second account.')
        : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
            ...slots.map(slot => {
              const tone = slot.status === 'active' ? 'ok' : slot.status === 'cooldown' ? 'warn' : slot.status === 'expired' ? 'bad' : undefined;
              const removing = confirmRemove === slot.slot_id;
              return h('div', { key: slot.slot_id, className: 'as-list-row', style: { fontSize: '12px', minHeight: '30px' }, 'data-testid': `agent-pool-slot-${agent.id}-${slot.slot_id}` },
                h('span', { className: 'as-dot', 'data-tone': tone }),
                h('strong', { className: 'as-name', title: slot.email || slot.slot_id }, slot.label || slot.slot_id),
                h('span', { className: 'as-muted as-mono', style: { fontSize: '11px' } }, slot.slot_id),
                h('span', { className: 'as-chip', 'data-tone': tone, style: { fontSize: '10.5px', padding: '0 6px' } },
                  slot.status === 'active' ? (t.agentPoolActive ?? 'Active')
                    : slot.status === 'cooldown' ? `${t.agentPoolCooldown ?? 'Cooldown'} ${apoolFmtRemaining(slot.cooldown_remaining_sec, t)}`
                    : slot.status === 'expired' ? (t.agentPoolExpired ?? 'Expired')
                    : (t.agentPoolReady ?? 'Ready')),
                slot.ttl_sec != null && slot.status !== 'expired'
                  ? h('span', { className: 'as-muted as-mono', style: { fontSize: '10.5px' } }, apoolFmtRemaining(slot.ttl_sec, t))
                  : null,
                h('div', { className: 'as-actions', style: { flex: 'none' } },
                  !slot.active ? h(Button, {
                    label: t.agentPoolActivateBtn ?? 'Use', small: true, variant: 'ghost', disabled: Boolean(busy),
                    onClick: () => runOp(`act:${slot.slot_id}`, 'agent_auth.pool.activate', { backend: agent.id, slot_id: slot.slot_id },
                      () => (t.agentPoolActivatedDone ? t.agentPoolActivatedDone(slot.label || slot.slot_id) : `Activated "${slot.label || slot.slot_id}" across hosts.`)),
                    testId: `agent-pool-activate-${agent.id}-${slot.slot_id}`,
                  }) : null,
                  slot.status === 'cooldown' ? h(Button, {
                    label: t.agentPoolResetBtn ?? 'Reset', small: true, variant: 'ghost', disabled: Boolean(busy),
                    onClick: () => runOp(`rst:${slot.slot_id}`, 'agent_auth.pool.failover', { backend: agent.id, slot_id: slot.slot_id, clear_cooldown: true },
                      () => (t.agentPoolResetDone ?? 'Cooldown cleared.')),
                    testId: `agent-pool-reset-${agent.id}-${slot.slot_id}`,
                  }) : null,
                  !removing ? h(Button, {
                    label: '×', small: true, variant: 'ghost', danger: true, disabled: Boolean(busy),
                    onClick: () => setConfirmRemove(slot.slot_id), testId: `agent-pool-remove-${agent.id}-${slot.slot_id}`,
                  }) : h(React.Fragment, null,
                    h(Button, {
                      label: t.remove ?? 'Remove?', small: true, danger: true, disabled: Boolean(busy),
                      onClick: () => {
                        setConfirmRemove(null);
                        void runOp(`rm:${slot.slot_id}`, 'agent_auth.pool.remove_slot', { backend: agent.id, slot_id: slot.slot_id },
                          () => (t.agentPoolRemovedDone ?? 'Account slot removed.'));
                      },
                      testId: `agent-pool-remove-confirm-${agent.id}-${slot.slot_id}`,
                    }),
                    h(Button, { label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', onClick: () => setConfirmRemove(null) }))));
            })),

      pool.last_failover ? h('div', { className: 'as-muted', style: { fontSize: '11px' } },
        `${t.agentPoolLastFailover ?? 'Last failover'}: ${pool.last_failover.from} → ${pool.last_failover.to} (${pool.last_failover.reason})`) : null,

      h('form', { className: 'as-row', style: { flexWrap: 'nowrap', gap: '6px' }, onSubmit: submitSave, 'data-testid': `agent-pool-save-form-${agent.id}` },
        h('input', {
          className: 'as-input as-grow', style: { padding: '4px 8px', fontSize: '12px', minWidth: 0 },
          value: labelInput, disabled: Boolean(busy) || !canSaveCurrent,
          placeholder: canSaveCurrent
            ? (t.agentPoolLabelPlaceholder ?? 'Save current login as slot (e.g. Work Pro)…')
            : (t.agentPoolSignInFirst ?? 'Sign in first to save into account pool…'),
          onChange: e => setLabelInput(e.target.value), 'data-testid': `agent-pool-label-${agent.id}`,
        }),
        h(Button, {
          label: busy === 'save' ? (t.loading ?? '…') : `+ ${t.agentPoolSaveBtn ?? 'Save slot'}`,
          small: true, variant: 'primary', submit: true, disabled: Boolean(busy) || !canSaveCurrent,
          testId: `agent-pool-save-btn-${agent.id}`,
        })));
  };
}
