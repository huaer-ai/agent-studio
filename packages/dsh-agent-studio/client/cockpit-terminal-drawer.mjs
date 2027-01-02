// v2.7 + UX-P1-4 Interactive Remote/Sandbox PTY Terminal Drawer for Right Sidebar Workbench (`>_ Shell`).
// Streams real-time Linux PTY over WebSocket duplex (/agent-studio-terminal/ws) with SSE/RPC fallback,
// visible cursor, native CJK/IME hidden textarea, wide-char VT100, Ctrl+C, port jump & Send-to-Agent.
// Inlined into workspaces-tab.mjs via assets.mjs (`ctm` / `CTM_` prefix).
import { taCreateBuffer, taCursorPos, taEncodeKeyEvent, taFeed, taPlainText, taRenderSpans, taResize, taSpanStyle, taWrapPaste } from './terminal-ansi.mjs';
import { ctmCopyText, ctmCountSearchMatches, ctmFormatAgentPrompt, ctmMeasureGrid, ctmPushCmdHistory, ctmRenderSearchBar, ctmRenderTerminalLines, ctmStepCmdHistory } from './terminal-helpers.mjs';
import { twsConnectTerminal } from './terminal-ws-client.mjs';

export function createCockpitTerminalDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef, useMemo = fn => fn() } = React;

  return function CockpitTerminalDrawer({ t, workspace, onOpenPreviewPort, onSendPrompt, onClose }) {
    const [terms, setTerms] = useState([]);
    const [activeId, setActiveId] = useState(null);
    const [renderTick, setRenderTick] = useState(0);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(null);
    const [focused, setFocused] = useState(false);
    const [autoFollow, setAutoFollow] = useState(true);
    const [expanded, setExpanded] = useState(false);
    const [searchOpen, setSearchOpen] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const [quickCmd, setQuickCmd] = useState('');
    const [feedback, setFeedback] = useState(null);
    const [error, setError] = useState(null);
    const [transport, setTransport] = useState(null);

    const aliveRef = useRef(true);
    const autoFollowRef = useRef(true);
    autoFollowRef.current = autoFollow;
    const composingRef = useRef(false);
    const buffersRef = useRef(new Map()); // term_id -> { buf, lastSeq }
    const rootRef = useRef(null);
    const screenRef = useRef(null);
    const imeRef = useRef(null);
    const connRef = useRef(null);
    const writeQueueRef = useRef([]);
    const writingRef = useRef(false);
    const activeIdRef = useRef(null);
    activeIdRef.current = activeId;
    const wsIdRef = useRef(workspace?.workspace_id ?? null);
    wsIdRef.current = workspace?.workspace_id ?? null;
    const termsRef = useRef(terms);
    termsRef.current = terms;
    const cmdHistRef = useRef({ items: [], cursor: -1, draft: '' });

    const focusTerminal = () => {
      const target = imeRef.current || screenRef.current;
      try { target?.focus?.({ preventScroll: true }); }
      catch { target?.focus?.(); }
    };

    const getBufEntry = termId => {
      let entry = buffersRef.current.get(termId);
      if (!entry) {
        entry = { buf: taCreateBuffer(), lastSeq: 0 };
        buffersRef.current.set(termId, entry);
      }
      return entry;
    };

    const bump = () => { if (aliveRef.current) setRenderTick(v => v + 1); };

    const scrollToBottom = (force = false) => {
      const el = screenRef.current;
      if (el && (force || autoFollowRef.current)) el.scrollTop = el.scrollHeight;
    };

    const flushWrites = async () => {
      if (writingRef.current) return;
      writingRef.current = true;
      try {
        while (writeQueueRef.current.length > 0 && aliveRef.current) {
          const first = writeQueueRef.current.shift();
          let data = first.data;
          while (writeQueueRef.current.length > 0 && writeQueueRef.current[0].termId === first.termId && data.length < 4096) {
            data += writeQueueRef.current.shift().data;
          }
          try {
            await call('terminal.write', { term_id: first.termId, data });
          } catch (err) {
            if (aliveRef.current) setError(err);
            writeQueueRef.current = writeQueueRef.current.filter(x => x.termId !== first.termId);
            continue;
          }
        }
      } finally {
        writingRef.current = false;
      }
    };

    const enqueueWrite = (termId, data) => {
      if (!termId || !data) return;
      if (termId === activeIdRef.current && connRef.current?.sendInput?.(data)) return;
      writeQueueRef.current.push({ termId, data });
      void flushWrites();
    };

    const openNewShell = async () => {
      const targetWsId = workspace?.workspace_id;
      if (!targetWsId) return null;
      setBusy('open'); setError(null);
      try {
        const { cols, rows } = ctmMeasureGrid(screenRef.current || rootRef.current);
        const created = await call('terminal.open', { workspace_id: targetWsId, cols, rows });
        if (!aliveRef.current || wsIdRef.current !== targetWsId) return null;
        taResize(getBufEntry(created.term_id).buf, created.cols ?? cols, created.rows ?? rows);
        setTerms(prev => [...prev.filter(x => x.term_id !== created.term_id), created]);
        setActiveId(created.term_id); setAutoFollow(true);
        setTimeout(() => { focusTerminal(); scrollToBottom(true); }, 40);
        return created;
      } catch (err) { if (aliveRef.current && wsIdRef.current === targetWsId) setError(err); return null; }
      finally { if (aliveRef.current && wsIdRef.current === targetWsId) setBusy(null); }
    };

    const closeShell = async termId => {
      const targetWsId = workspace?.workspace_id;
      if (!termId || busy || !targetWsId) return;
      setBusy(`close:${termId}`); setError(null);
      try {
        await call('terminal.close', { term_id: termId });
        if (!aliveRef.current || wsIdRef.current !== targetWsId) return;
        buffersRef.current.delete(termId);
        const nextList = termsRef.current.filter(x => x.term_id !== termId);
        setTerms(nextList);
        if (activeIdRef.current === termId) setActiveId(nextList[0]?.term_id ?? null);
      } catch (err) { if (aliveRef.current && wsIdRef.current === targetWsId) setError(err); }
      finally { if (aliveRef.current && wsIdRef.current === targetWsId) setBusy(null); }
    };

    const sendSigint = async () => {
      const targetWsId = workspace?.workspace_id;
      const tid = activeIdRef.current;
      if (!tid || !targetWsId) return;
      setError(null);
      if (connRef.current?.sendSignal?.('SIGINT')) return;
      try { await call('terminal.signal', { term_id: tid, signal: 'SIGINT' }); }
      catch (err) { if (aliveRef.current && wsIdRef.current === targetWsId) setError(err); }
    };

    // Load existing shells for workspace on mount/workspace change; auto-open Shell 1 when none running.
    useEffect(() => {
      aliveRef.current = true; setLoading(true); setBusy(null); setError(null); setTerms([]); setActiveId(null);
      buffersRef.current.clear(); writeQueueRef.current = [];
      let cancelled = false;
      (async () => {
        if (!workspace?.workspace_id) { setLoading(false); return; }
        try {
          const res = await call('terminal.list', { workspace_id: workspace.workspace_id });
          if (cancelled || !aliveRef.current) return;
          const list = Array.isArray(res?.terminals) ? res.terminals : [];
          setTerms(list);
          const running = list.find(x => x.state === 'running');
          if (running) setActiveId(running.term_id);
          else if (list.length > 0) setActiveId(list[0].term_id);
          else await openNewShell();
        } catch (err) { if (!cancelled && aliveRef.current) setError(err); }
        finally { if (!cancelled && aliveRef.current) setLoading(false); }
      })();
      return () => { cancelled = true; aliveRef.current = false; };
    }, [workspace?.workspace_id]);

    // Subscribe to real-time WebSocket duplex for active terminal (auto-fallback to SSE & terminal.read).
    useEffect(() => {
      if (!activeId) { connRef.current = null; setTransport(null); return undefined; }
      const entry = getBufEntry(activeId);
      let rafId = null;
      const scheduleRender = () => {
        if (typeof globalThis.requestAnimationFrame === 'function') {
          if (rafId !== null) return;
          rafId = globalThis.requestAnimationFrame(() => { rafId = null; if (aliveRef.current) { bump(); scrollToBottom(); } });
        } else { bump(); setTimeout(scrollToBottom, 0); }
      };
      const applyChunks = (chunks, termMeta) => {
        const list = Array.isArray(chunks) ? chunks : [];
        const restore = entry.lastSeq === 0 && (termMeta?.cols || termMeta?.rows)
          ? { cols: entry.buf.cols, rows: entry.buf.rows }
          : null;
        if (restore) taResize(entry.buf, termMeta.cols, termMeta.rows);
        else if (!entry.buf.cols && (termMeta?.cols || termMeta?.rows)) taResize(entry.buf, termMeta.cols, termMeta.rows);
        let changed = false;
        for (const ch of list) {
          if (ch.seq > entry.lastSeq) {
            taFeed(entry.buf, ch.data);
            entry.lastSeq = ch.seq;
            changed = true;
          }
        }
        if (restore && (restore.cols || restore.rows)) taResize(entry.buf, restore.cols, restore.rows);
        if (termMeta) {
          setTerms(prev => prev.map(x => (x.term_id === termMeta.term_id ? { ...x, ...termMeta } : x)));
        }
        if (changed) scheduleRender();
      };

      const conn = twsConnectTerminal({
        termId: activeId,
        getAfterSeq: () => entry.lastSeq,
        call,
        fatalAuthCodes: ['http-401', 'http-403', 'unauthorized', 'forbidden', 'not-found', 'terminal-not-found'],
        onChunks: applyChunks,
        onExit: meta => {
          setTerms(prev => prev.map(x => (x.term_id === meta.term_id ? { ...x, ...meta } : x)));
          bump();
        },
        onError: err => { if (aliveRef.current) setError(err); },
        onTransport: kind => { if (aliveRef.current) setTransport(kind); },
      });
      connRef.current = conn;
      return () => {
        if (rafId !== null && typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(rafId);
        if (connRef.current === conn) connRef.current = null;
        conn.close();
      };
    }, [activeId]);

    const activeTerm = terms.find(x => x.term_id === activeId) ?? null;

    // Sync PTY dimensions immediately once screenRef mounts and whenever sidebar width/height changes.
    useEffect(() => {
      const el = screenRef.current;
      if (!activeId || !el) return undefined;
      let timer = null;
      let lastKey = '';
      const pushSize = () => {
        const { cols, rows } = ctmMeasureGrid(el);
        const key = `${cols}x${rows}`;
        if (key === lastKey) return;
        lastKey = key;
        taResize(getBufEntry(activeId).buf, cols, rows);
        if (connRef.current?.sendResize?.(cols, rows)) return;
        void call('terminal.resize', { term_id: activeId, cols, rows })
          .then(res => {
            const ent = buffersRef.current.get(activeId);
            if (aliveRef.current && ent && (res?.cols || res?.rows)) taResize(ent.buf, res.cols, res.rows);
          })
          .catch(err => { void err; });
      };
      pushSize();
      if (typeof globalThis.ResizeObserver !== 'function') return undefined;
      const ro = new globalThis.ResizeObserver(() => {
        clearTimeout(timer);
        timer = setTimeout(pushSize, 150);
      });
      ro.observe(el);
      return () => { clearTimeout(timer); ro.disconnect(); };
    }, [activeId, loading, Boolean(activeTerm), expanded]);

    const activeEntry = activeId ? getBufEntry(activeId) : null;
    const isRunning = activeTerm?.state === 'running';
    const lines = useMemo(() => (activeEntry ? taRenderSpans(activeEntry.buf) : [[]]), [activeId, renderTick]);
    const matchCount = useMemo(() => (searchOpen && activeTerm ? ctmCountSearchMatches(lines, searchQuery) : 0), [searchOpen, Boolean(activeTerm), lines, searchQuery]);
    const cursor = activeEntry && isRunning ? { ...taCursorPos(activeEntry.buf), focused } : null;

    const handleKeyDown = ev => {
      if (!activeId || !isRunning || composingRef.current || ev.isComposing || ev.keyCode === 229) return;
      // F-P1-9: Always provide keyboard focus escape hatch (Shift+Escape or Ctrl+]) out of the terminal screen.
      if ((ev.shiftKey && ev.key === 'Escape') || (ev.ctrlKey && ev.key === ']')) {
        ev.preventDefault();
        imeRef.current?.blur?.();
        screenRef.current?.blur?.();
        return;
      }
      // Preserve native copy when text is selected on Ctrl+C / Cmd+C.
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'c') {
        const sel = globalThis.getSelection?.()?.toString?.() ?? '';
        if (sel) return;
        if (ev.ctrlKey) { ev.preventDefault(); void sendSigint(); return; }
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'v') return; // let onPaste handle it
      const seq = taEncodeKeyEvent(ev, activeEntry?.buf ?? null);
      if (seq !== null) { ev.preventDefault(); enqueueWrite(activeId, seq); }
    };

    const handleCompositionEnd = ev => {
      composingRef.current = false;
      const text = ev?.data || ev?.currentTarget?.value || '';
      if (ev?.currentTarget) ev.currentTarget.value = '';
      if (imeRef.current) imeRef.current.value = '';
      if (!activeId || !isRunning || !text) return;
      enqueueWrite(activeId, text);
    };

    const handleImeInput = ev => {
      if (composingRef.current || ev?.nativeEvent?.isComposing) return;
      const target = ev?.currentTarget;
      const val = target?.value ?? '';
      if (target) target.value = '';
      if (!activeId || !isRunning || !val) return;
      enqueueWrite(activeId, val);
    };

    const handleScreenScroll = ev => {
      const el = ev.currentTarget;
      if (!el) return;
      const atBottom = (el.scrollHeight - el.scrollTop - el.clientHeight) < 32;
      if (atBottom !== autoFollowRef.current) setAutoFollow(atBottom);
    };

    const handlePaste = ev => {
      if (!activeId || !isRunning) return;
      const pasted = ev.clipboardData?.getData?.('text') ?? '';
      if (!pasted) return;
      ev.preventDefault();
      enqueueWrite(activeId, taWrapPaste(pasted, activeEntry?.buf ?? null));
    };

    const flashFeedback = (msg, ms = 2000) => {
      if (!aliveRef.current || !msg) return;
      setFeedback(msg);
      setTimeout(() => { if (aliveRef.current) setFeedback(null); }, ms);
    };

    const copyOutput = async () => {
      if (!activeEntry) return;
      const text = (globalThis.getSelection?.()?.toString?.() ?? '') || taPlainText(activeEntry.buf, 120);
      if (!text) return;
      const ok = await ctmCopyText(text);
      if (ok) flashFeedback(t.copied ?? 'Copied', 1800);
    };

    const pasteClipboard = async () => {
      if (!activeId || !isRunning) return;
      try {
        if (typeof globalThis.navigator?.clipboard?.readText !== 'function') throw new Error('clipboard-unavailable');
        const text = await globalThis.navigator.clipboard.readText();
        if (text) enqueueWrite(activeId, taWrapPaste(text, activeEntry?.buf ?? null));
      } catch (err) {
        console.debug?.('agent-studio: clipboard.readText fallback:', err?.message ?? err);
        focusTerminal();
        flashFeedback(t.terminalPasteFallback ?? 'Focus terminal and press Ctrl/Cmd+V to paste.', 2600);
      }
    };

    const submitQuickCmd = ev => {
      ev?.preventDefault?.();
      if (!activeId || !isRunning) return;
      const cmd = quickCmd;
      cmdHistRef.current = { items: ctmPushCmdHistory(cmdHistRef.current.items, cmd), cursor: -1, draft: '' };
      setQuickCmd('');
      enqueueWrite(activeId, `${cmd}\r`);
      setTimeout(() => { focusTerminal(); }, 10);
    };

    const handleQuickCmdKeyDown = ev => {
      if (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') return;
      const hst = cmdHistRef.current;
      if (hst.items.length === 0) return;
      ev.preventDefault();
      const next = ctmStepCmdHistory(hst.items, hst.cursor, hst.draft, ev.key === 'ArrowUp' ? -1 : 1, quickCmd);
      cmdHistRef.current = { ...hst, cursor: next.cursor, draft: next.draft };
      setQuickCmd(next.value);
    };

    const restartExitedShell = async () => {
      const deadId = activeTerm && !isRunning ? activeTerm.term_id : null;
      if (deadId) await closeShell(deadId);
      await openNewShell();
    };

    const clearScreen = () => {
      if (!activeEntry) return;
      activeEntry.buf = taCreateBuffer({ cols: activeEntry.buf.cols, rows: activeEntry.buf.rows });
      bump();
      if (activeId && isRunning) enqueueWrite(activeId, '\x0c');
    };

    const sendToAgent = async () => {
      if (!activeEntry || !onSendPrompt) return;
      const snippet = (globalThis.getSelection?.()?.toString?.().trim() ?? '') || taPlainText(activeEntry.buf, 60);
      if (!snippet) return;
      try {
        await onSendPrompt(ctmFormatAgentPrompt(workspace, snippet), 'queue');
        flashFeedback(t.terminalSentToAgent ?? 'Sent terminal output to Agent.', 2500);
      } catch (err) {
        if (aliveRef.current) setError(err);
      }
    };

    return h('div', { ref: rootRef, className: 'as-note', style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '6px' }, 'data-testid': 'cockpit-terminal-drawer' },
      h('div', { className: 'as-head', style: { flexWrap: 'wrap', gap: '4px' } },
        h('div', { className: 'as-chips', style: { flex: '1 1 auto', minWidth: 0 } },
          ...terms.map(item => h('span', {
            key: item.term_id, className: 'as-chip as-mono',
            'data-tone': item.term_id === activeId ? (item.state === 'running' ? 'ok' : 'warn') : undefined,
            style: { display: 'inline-flex', alignItems: 'center', gap: '4px', paddingRight: '3px', fontWeight: item.term_id === activeId ? 600 : 400 },
          },
            h('button', {
              type: 'button', style: { background: 'none', border: 0, padding: 0, color: 'inherit', font: 'inherit', cursor: 'pointer' },
              onClick: () => { setActiveId(item.term_id); setAutoFollow(true); setTimeout(() => { focusTerminal(); scrollToBottom(true); }, 20); },
              'data-testid': `terminal-tab-${item.term_id}`,
            }, `${item.state === 'running' ? '● ' : '○ '}${item.name}`),
            h('button', {
              type: 'button', disabled: Boolean(busy), title: t.terminalCloseBtn ?? 'Close shell',
              style: { background: 'none', border: 0, padding: '0 2px', color: 'inherit', opacity: 0.72, cursor: 'pointer', fontSize: '11px', lineHeight: 1 },
              onClick: ev => { ev.stopPropagation(); void closeShell(item.term_id); },
              'data-testid': item.term_id === activeId ? 'terminal-close-shell-btn' : `terminal-close-shell-${item.term_id}`,
            }, '×'))),
          h(Button, { label: busy === 'open' ? '…' : `+ ${t.terminalNewBtn ?? 'New'}`, small: true, variant: 'ghost', disabled: Boolean(busy), onClick: () => void openNewShell(), testId: 'terminal-new-btn' })),
        h('div', { className: 'as-actions', style: { gap: '2px', flexWrap: 'wrap' } },
          activeTerm?.detected_port && onOpenPreviewPort ? h(Button, {
            label: `:${activeTerm.detected_port}`, small: true, variant: 'primary',
            onClick: () => onOpenPreviewPort(activeTerm.detected_port), testId: 'terminal-open-port',
          }) : null,
          !autoFollow ? h(Button, {
            label: `↓ ${t.riFollowBtn ?? 'Follow'}`, small: true, variant: 'primary',
            onClick: () => { setAutoFollow(true); scrollToBottom(true); }, testId: 'terminal-follow-btn',
          }) : null,
          h(Button, { label: `${t.terminalSearchBtn ?? 'Find'}`, small: true, variant: 'ghost', pressed: searchOpen, disabled: !activeId, onClick: () => setSearchOpen(v => { if (v) setSearchQuery(''); return !v; }), testId: 'terminal-search-toggle' }),
          h(Button, { label: expanded ? '⤡' : '⤢', small: true, variant: 'ghost', title: expanded ? (t.terminalCompactBtn ?? 'Compact height') : (t.terminalExpandBtn ?? 'Expand height'), onClick: () => setExpanded(v => !v), testId: 'terminal-expand-btn' }),
          isRunning ? h(Button, { label: 'Ctrl+C', small: true, variant: 'ghost', onClick: () => void sendSigint(), testId: 'terminal-sigint-btn' }) : null,
          h(Button, { label: t.terminalCopyBtn ?? 'Copy', small: true, variant: 'ghost', disabled: !activeId, onClick: () => void copyOutput(), testId: 'terminal-copy-btn' }),
          isRunning ? h(Button, { label: t.terminalPasteBtn ?? 'Paste', small: true, variant: 'ghost', onClick: () => void pasteClipboard(), testId: 'terminal-paste-btn' }) : null,
          h(Button, { label: t.terminalClearBtn ?? 'Clear', small: true, variant: 'ghost', disabled: !activeId, onClick: clearScreen, testId: 'terminal-clear-btn' }),
          onSendPrompt ? h(Button, { label: `${t.terminalSendAgentBtn ?? 'Send to Agent'}`, small: true, variant: 'ghost', disabled: !activeId, onClick: () => void sendToAgent(), testId: 'terminal-send-agent-btn' }) : null,
          h(Button, { label: t.close ?? 'Close', small: true, variant: 'ghost', onClick: onClose, testId: 'terminal-close' }))),

      error ? h(Problem, { t, error, testId: 'terminal-error' }) : null,
      feedback ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', 'data-testid': 'terminal-feedback' }, feedback) : null,
      searchOpen && activeTerm ? ctmRenderSearchBar({ React, Button, t, query: searchQuery, setQuery: setSearchQuery, matchCount, onClose: () => { setSearchOpen(false); setSearchQuery(''); } }) : null,

      loading && !activeTerm
        ? h('div', { className: 'as-muted', style: { padding: '12px 4px' } }, t.terminalConnecting ?? 'Starting interactive PTY shell…')
        : !activeTerm
          ? h('div', { className: 'as-note', style: { padding: '12px', textAlign: 'center' } },
              h('div', { className: 'as-muted', style: { marginBottom: '8px' } }, t.terminalEmpty ?? 'No active terminal in this workspace.'),
              h(Button, { label: `>_ ${t.terminalOpenBtn ?? 'Start Shell'}`, small: true, variant: 'primary', onClick: () => void openNewShell(), testId: 'terminal-start-empty' }))
          : h(React.Fragment, null,
              h('div', { className: 'as-row as-mono', style: { justifyContent: 'space-between', fontSize: '11px', color: 'var(--as-muted)' } },
                h('span', null, `${workspace?.kind === 'sandbox' ? `${t.terminalSandboxLabel ?? 'sandbox'} · /workspace` : `${t.terminalHostLabel ?? 'host'} · ${workspace?.remote_root || '/'}`}${activeEntry?.buf?.title ? ` · ${activeEntry.buf.title}` : ''}${transport === 'ws' ? ' · WS' : ''}`),
                h('span', { 'data-testid': 'terminal-status-label' }, isRunning
                  ? (focused ? `${t.terminalFocusedHint ?? 'PTY active · type directly'} (Shift+Esc)` : (t.terminalClickHint ?? 'Click terminal to type'))
                  : `${t.terminalExited ?? 'Exited'}${activeTerm.exit_code !== null && activeTerm.exit_code !== undefined ? ` (${activeTerm.exit_code})` : ''}`)),
              h('div', {
                ref: screenRef, tabIndex: 0, role: 'region', 'aria-label': t.wbTabShell ?? 'Shell', className: 'as-term-screen',
                style: expanded ? { minHeight: 'min(62vh, 560px)', maxHeight: 'min(68vh, 620px)' } : undefined,
                'data-focused': String(focused), 'data-expanded': String(expanded), 'data-transport': transport || '', 'data-testid': 'terminal-screen',
                onFocus: ev => {
                  if (ev.target === screenRef.current && imeRef.current) focusTerminal();
                  else setFocused(true);
                },
                onBlur: ev => { if (!screenRef.current?.contains?.(ev.relatedTarget)) setFocused(false); },
                onClick: () => {
                  if (!(globalThis.getSelection?.()?.toString?.())) focusTerminal();
                },
                onScroll: handleScreenScroll,
                onKeyDown: ev => { if (ev.target !== imeRef.current) handleKeyDown(ev); },
                onPaste: ev => { if (ev.target !== imeRef.current) handlePaste(ev); },
              },
                h('textarea', {
                  ref: imeRef, className: 'as-term-ime-input', 'data-testid': 'terminal-ime-input',
                  'aria-label': t.wbTabShell ?? 'Shell', rows: 1,
                  autoCapitalize: 'off', autoComplete: 'off', autoCorrect: 'off', spellCheck: false,
                  onFocus: () => setFocused(true), onBlur: () => setFocused(false),
                  onKeyDown: handleKeyDown,
                  onCompositionStart: () => { composingRef.current = true; },
                  onCompositionEnd: handleCompositionEnd,
                  onInput: handleImeInput,
                  onPaste: handlePaste,
                }),
                ...ctmRenderTerminalLines({ React, lines, taSpanStyle, t, onOpenPreviewPort, searchQuery: searchOpen ? searchQuery : '', cursor })),
              h('form', { className: 'as-row', style: { gap: '5px', flexWrap: 'nowrap' }, onSubmit: submitQuickCmd, 'data-testid': 'terminal-cmd-form' },
                h('input', {
                  className: 'as-input as-mono as-grow', style: { padding: '4px 8px', fontSize: '12px', minWidth: 0 },
                  value: quickCmd, disabled: !isRunning, 'data-testid': 'terminal-cmd-input',
                  placeholder: isRunning ? (t.terminalCmdPlaceholder ?? 'Run a command or click above to type interactively…') : (t.terminalExitedPlaceholder ?? 'Shell exited — click + New to start another'),
                  onChange: ev => setQuickCmd(ev.target.value), onKeyDown: handleQuickCmdKeyDown,
                }),
                isRunning
                  ? h(Button, { label: t.terminalSendBtn ?? 'Run', small: true, variant: 'primary', submit: true, testId: 'terminal-cmd-send' })
                  : h(Button, { label: busy ? '…' : `↻ ${t.terminalRestartBtn ?? 'Restart shell'}`, small: true, variant: 'primary', disabled: Boolean(busy), onClick: () => void restartExitedShell(), testId: 'terminal-restart-btn' }))));
  };
}
