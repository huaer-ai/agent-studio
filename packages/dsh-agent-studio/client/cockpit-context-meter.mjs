// v3.0 In-Session Context Window Utilization Meter, Quick /compact Trigger & Session Pin Toggle.
// Inlined into workspaces-tab.mjs via assets.mjs (`ccm` / `CCM_` prefix).

function ccmFormatTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(num >= 10_000_000 ? 0 : 1)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(num >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(num));
}

function ccmFormatCost(usd) {
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd <= 0) return '';
  return `$${usd.toFixed(usd < 0.01 ? 4 : 3)}`;
}

export function createCockpitContextMeter({ React, call, Button }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function CockpitContextMeter({ t, sessionId, meter, pinned = false, onPinnedChange, onCompact, onOpenUsage, onOpenSession }) {
    const [open, setOpen] = useState(false);
    const [alignLeft, setAlignLeft] = useState(false);
    const [busyPin, setBusyPin] = useState(false);
    const [busyCompact, setBusyCompact] = useState(false);
    const [busyFork, setBusyFork] = useState(false);
    const [note, setNote] = useState(null);
    const boxRef = useRef(null);
    const sessionIdRef = useRef(sessionId);
    sessionIdRef.current = sessionId;

    useEffect(() => { setOpen(false); setNote(null); setBusyPin(false); setBusyCompact(false); setBusyFork(false); }, [sessionId]);

    useEffect(() => {
      if (!open) return undefined;
      const onDown = ev => {
        if (boxRef.current && !boxRef.current.contains(ev.target)) setOpen(false);
      };
      const onKey = ev => { if (ev.key === 'Escape') setOpen(false); };
      globalThis.document?.addEventListener?.('mousedown', onDown);
      globalThis.document?.addEventListener?.('keydown', onKey);
      return () => {
        globalThis.document?.removeEventListener?.('mousedown', onDown);
        globalThis.document?.removeEventListener?.('keydown', onKey);
      };
    }, [open]);

    const used = meter?.used_tokens ?? 0;
    const total = meter?.session_total_tokens ?? used;
    const win = meter?.context_window ?? 128_000;
    const pct = meter?.pct ?? (win > 0 ? Math.min(100, Math.round((used / win) * 100)) : 0);
    const level = meter?.level ?? (pct >= 85 ? 'bad' : pct >= 65 ? 'warn' : 'ok');
    const costStr = ccmFormatCost(meter?.total_cost_usd ?? 0);

    const togglePin = async () => {
      if (!sessionId || busyPin) return;
      const reqSessionId = sessionId;
      setBusyPin(true);
      setNote(null);
      try {
        const res = await call('session.pin', { session_id: reqSessionId, pinned: !pinned });
        if (sessionIdRef.current !== reqSessionId) return;
        onPinnedChange?.(Boolean(res?.pinned), reqSessionId);
      } catch (err) {
        if (sessionIdRef.current === reqSessionId) setNote({ tone: 'bad', text: err?.message || err?.code || String(err) });
      } finally {
        if (sessionIdRef.current === reqSessionId) setBusyPin(false);
      }
    };

    const triggerCompact = async () => {
      if (!onCompact || busyCompact) return;
      const reqSessionId = sessionId;
      setBusyCompact(true);
      setNote(null);
      try {
        const res = await onCompact();
        if (sessionIdRef.current !== reqSessionId) return;
        if (res?.ok === false) throw new Error(res.error?.message || res.reason || 'Failed to send /compact');
        setNote({ tone: 'ok', text: t.ctxCompactSent ?? 'Compact command sent.' });
        setTimeout(() => { if (sessionIdRef.current === reqSessionId) setOpen(false); }, 700);
      } catch (err) {
        if (sessionIdRef.current === reqSessionId) setNote({ tone: 'bad', text: err?.message || err?.code || String(err) });
      } finally {
        if (sessionIdRef.current === reqSessionId) setBusyCompact(false);
      }
    };

    const triggerFork = async () => {
      if (!sessionId || !onOpenSession || busyFork) return;
      const reqSessionId = sessionId;
      setBusyFork(true);
      setNote(null);
      try {
        const res = await call('session.fork', { session_id: reqSessionId });
        if (sessionIdRef.current !== reqSessionId) return;
        const nextSid = typeof res?.session_id === 'string' ? res.session_id : '';
        if (!nextSid) throw new Error('Server did not return a forked session id');
        const carried = Number(res?.carried_messages ?? 0);
        setNote({
          tone: 'ok',
          text: typeof t.ctxForkDone === 'function' ? t.ctxForkDone(carried) : `Forked (${carried} msgs carried).`,
        });
        setTimeout(() => {
          if (sessionIdRef.current === reqSessionId) {
            setOpen(false);
            onOpenSession(nextSid);
          }
        }, 350);
      } catch (err) {
        if (sessionIdRef.current === reqSessionId) setNote({ tone: 'bad', text: err?.message || err?.code || String(err) });
      } finally {
        if (sessionIdRef.current === reqSessionId) setBusyFork(false);
      }
    };

    const pctLabel = used > 0 && pct === 0 ? '<1%' : `${pct}%`;
    const pillLabel = used > 0
      ? `${pctLabel} · ${ccmFormatTokens(used)}/${ccmFormatTokens(win)}`
      : `${ccmFormatTokens(win)} ctx`;

    const pinLabel = pinned ? (t.ctxUnpinSession ?? 'Unpin session') : (t.ctxPinSession ?? 'Pin session to top of Cmd+K');
    return h('span', { ref: boxRef, style: { position: 'relative', display: 'inline-flex', alignItems: 'center', gap: '4px' } },
      sessionId ? h('button', {
        type: 'button', className: 'as-cockpit-link',
        title: pinLabel, 'aria-label': pinLabel, 'aria-pressed': String(Boolean(pinned)),
        disabled: busyPin, onClick: () => void togglePin(),
        'data-active': String(Boolean(pinned)), 'data-testid': 'cockpit-pin-session',
        style: { padding: '0 4px', fontSize: '12px' },
      }, pinned ? '★' : '☆') : null,
      h('button', {
        type: 'button', className: 'as-cockpit-link as-mono',
        'aria-haspopup': 'dialog', 'aria-expanded': String(open), 'data-active': String(open),
        'data-warn': level !== 'ok' ? 'true' : undefined,
        style: { fontSize: '11px', color: level === 'bad' ? 'var(--as-danger)' : level === 'warn' ? 'var(--as-warn)' : undefined },
        title: t.ctxMeterHint ?? 'Context window utilization & quick /compact',
        onClick: () => {
          const next = !open;
          setNote(null);
          if (next && typeof boxRef.current?.getBoundingClientRect === 'function') setAlignLeft(boxRef.current.getBoundingClientRect().right < 286);
          setOpen(next);
        },
        'data-testid': 'cockpit-context-meter',
      }, `◔ ${pillLabel}${costStr ? ` · ${costStr}` : ''}`),
      open ? h('div', {
        className: 'as-ctx-popover', role: 'dialog', 'data-testid': 'cockpit-context-popover',
        style: alignLeft ? { left: 0, right: 'auto' } : undefined,
      },
        h('div', { className: 'as-head', style: { gap: '6px' } },
          h('strong', { style: { fontSize: '12px' }, className: 'as-grow' }, t.ctxMeterTitle ?? 'Context Window'),
          h('span', { className: 'as-chip as-mono', 'data-tone': level, style: { fontSize: '10.5px' } }, `${pctLabel} / ${ccmFormatTokens(win)}`)),
        h('div', { className: 'as-meter-track', role: 'progressbar', 'aria-valuenow': pct, 'aria-valuemin': 0, 'aria-valuemax': 100 },
          h('div', { className: 'as-meter-fill', 'data-tone': level, style: { width: `${Math.max(used > 0 ? 2 : 0, pct)}%` } })),
        h('div', { className: 'as-muted as-mono', style: { fontSize: '11px', display: 'flex', justifyContent: 'space-between', gap: '8px' } },
          h('span', null, `${t.ctxLatestFootprint ?? 'Latest'}: ${ccmFormatTokens(used)}`),
          h('span', null, `${t.ctxSessionTotal ?? 'Session'}: ${ccmFormatTokens(total)}${costStr ? ` · ${costStr}` : ''}`)),
        meter?.model ? h('div', { className: 'as-muted as-mono', style: { fontSize: '10.5px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
          `${meter.backend || 'dsh'} · ${meter.model}`) : null,
        note ? h('div', {
          className: 'as-muted', role: note.tone === 'bad' ? 'alert' : 'status', 'data-tone': note.tone,
          style: { fontSize: '11px', color: note.tone === 'bad' ? 'var(--as-danger)' : 'var(--as-ok)' },
          'data-testid': 'cockpit-context-note',
        }, note.text) : null,
        h('div', { className: 'as-actions', style: { marginTop: '2px' } },
          onCompact ? h(Button, {
            label: busyCompact ? '…' : `${t.ctxCompactBtn ?? 'Compact (/compact)'}`,
            small: true, variant: level === 'ok' ? 'ghost' : 'primary', disabled: busyCompact,
            onClick: () => void triggerCompact(), testId: 'cockpit-compact-btn',
          }) : null,
          sessionId && onOpenSession ? h(Button, {
            label: busyFork ? '…' : `${t.ctxForkBtn ?? 'Fork session'}`,
            small: true, variant: 'ghost', disabled: busyFork,
            onClick: () => void triggerFork(), testId: 'cockpit-fork-session-btn',
          }) : null,
          onOpenUsage ? h(Button, {
            label: `${t.ctxUsageBtn ?? 'Usage'}`, small: true, variant: 'ghost',
            onClick: () => { setOpen(false); onOpenUsage(); }, testId: 'cockpit-usage-jump-btn',
          }) : null)) : null);
  };
}
