// Client-side JS helpers for Mobile PWA Remote Control: structured risk-badged Approval Cards,
// deep-link ?approval_id=&run_id= handling, and Live Runs Output Tail / Diff / Steer / Interrupt (UX-P1-5).

export const MOBILE_REMOTE_JS = `
function setCardDisabled(card, disabled) {
  if (!card) return;
  card.querySelectorAll('button').forEach(b => { b.disabled = disabled; });
}

function esc(s) { return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

function relTime(iso) {
  const ts = Date.parse(iso || '');
  if (!Number.isFinite(ts)) return '';
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  const fmt = tr().rel || ((n, u) => n + u);
  if (sec < 60) return fmt(sec, 's');
  if (sec < 3600) return fmt(Math.floor(sec / 60), 'm');
  if (sec < 86400) return fmt(Math.floor(sec / 3600), 'h');
  return fmt(Math.floor(sec / 86400), 'd');
}

function renderOverview(hosts, runs, wsNames) {
  const c = tr();
  const hostList = Array.isArray(hosts) ? hosts : [];
  const onlineHosts = hostList.filter(h => h && h.state === 'ready' && !h.error_code && h.daemon_online !== false).length;
  const runList = Array.isArray(runs) ? runs : [];
  const runningCount = runList.filter(r => r.state === 'running').length;
  const failedCount = runList.filter(r => r.state === 'failed').length;
  const recent = runList.slice().sort((a, b) => String(b.updated_at || b.started_at || '').localeCompare(String(a.updated_at || a.started_at || ''))).slice(0, 6);
  const rowsHtml = recent.length
    ? recent.map(r => {
        const tone = r.state === 'failed' ? 'bad' : (r.state === 'running' ? 'warn' : 'ok');
        const mod = r.model ? String(r.model).split('/').pop() : c.defaultModel;
        const wsLbl = wsNames.get(r.environment_id);
        const stLbl = (c.state && c.state[r.state]) || r.state || '';
        const errLine = r.state === 'failed' && r.error
          ? '<div class="run-err" title="' + esc(r.error) + '">⚠ ' + esc(String(r.error).slice(0, 140)) + '</div>'
          : '';
        return '<div class="run-item run-clickable" data-run-id="' + esc(r.run_id) + '"><div class="run-top"><div class="run-main"><strong>' + esc(r.backend || 'agent') + '</strong> <span class="muted">· ' + esc(mod) + (wsLbl ? ' · ' + esc(wsLbl) : '') + '</span></div>'
          + '<span class="chip ' + tone + '">' + esc(stLbl) + '</span>'
          + '<span class="muted" style="font-size:12px;flex:none;">' + esc(relTime(r.finished_at || r.updated_at || r.started_at)) + '</span></div>' + errLine + '</div>';
      }).join('')
    : '<div class="muted">' + esc(c.noRecentRuns) + '</div>';
  overviewEl.innerHTML = '<h2>' + esc(c.fleetTitle) + '</h2>'
    + '<div class="card" data-testid="mobile-overview-card">'
    + '<div class="stat-row">'
    + (hostList.length ? '<span class="chip ' + (onlineHosts === hostList.length ? 'ok' : 'warn') + '">' + esc(c.hostsOnline(onlineHosts, hostList.length)) + '</span>' : '')
    + (runningCount > 0 ? '<span class="chip warn">' + esc(c.runningRuns(runningCount)) + '</span>' : '')
    + (failedCount > 0 ? '<span class="chip bad">' + esc(c.failedRuns(failedCount)) + '</span>' : '')
    + '</div>' + rowsHtml
    + '<div class="muted" style="font-size:12px;margin-top:10px;">' + esc(c.desktopTip) + '</div></div>';
  overviewEl.querySelectorAll('[data-run-id]').forEach(row => {
    row.onclick = () => { void openRemoteRun(row.dataset.runId, { switchTab: true }); };
  });
}

async function waitForActiveSw(reg) {
  if (reg?.active?.state === 'activated') return reg;
  const sw = reg?.installing || reg?.waiting || reg?.active;
  if (!sw || typeof sw.addEventListener !== 'function') return reg;
  await new Promise((resolve, reject) => {
    const done = () => {
      if (sw.state === 'activated') { sw.removeEventListener?.('statechange', done); resolve(); }
      else if (sw.state === 'redundant') { sw.removeEventListener?.('statechange', done); reject(new Error('Service worker failed to activate')); }
    };
    sw.addEventListener('statechange', done);
    done();
  });
  return reg;
}

const HIGH_RISK_RE = [
  /\\brm\\s+[^\\n]*(?:-[a-zA-Z]*[rf][a-zA-Z]*\\b|--recursive\\b|--force\\b)/,
  /\\bsudo\\b/,
  /\\bchmod\\s+[^\\n]*(?:0?777\\b|a\\+rwx\\b|[ug]?\\+s\\b)/,
  /\\b(?:curl|wget)\\b[^\\n|]*\\|\\s*(?:sh|bash|zsh)\\b/,
  /\\bgit\\s+push\\b[^\\n]*(?:\\s-f\\b|--force(?:-with-lease)?\\b)/,
  /\\bgit\\s+(?:reset\\s+--hard|clean\\s+-[a-zA-Z]*f)/,
  /\\bfind\\b[^\\n]*\\s-delete\\b/,
  /\\b(?:sh|bash|zsh|python3?|perl|ruby)\\s+-c\\b|\\bnode\\s+-e\\b/,
  /\\b(?:mkfs|dd\\s+if=|shutdown|reboot|kubectl\\s+delete)\\b/,
  /(?:\\.github\\/workflows\\/|\\.gitlab-ci\\.yml|kernel\\.yaml|KERNEL\\.md|\\.ssh\\/|\\.env\\b)/,
];

function extractApprovalFields(reqEv, approvalId) {
  const src = (reqEv && (reqEv.detail || reqEv.data || reqEv)) || {};
  const input = (src.input && typeof src.input === 'object') ? src.input : {};
  const tool = String(src.tool_name || src.tool || input.tool || '').trim();
  const cmd = String(src.command || src.cmd || input.command || input.cmd || '').trim();
  const cwd = String(src.cwd || input.cwd || '').trim();
  const reason = String(src.reason || src.description || src.summary || '').trim();
  const rawPaths = []
    .concat(Array.isArray(src.file_paths) ? src.file_paths : [])
    .concat(Array.isArray(src.paths) ? src.paths : [])
    .concat(src.path ? [src.path] : [])
    .concat(input.path ? [input.path] : [])
    .filter(Boolean).map(String);
  const paths = [...new Set(rawPaths)].slice(0, 8);
  const fullText = cmd + ' ' + paths.join(' ') + ' ' + reason;
  const highRisk = HIGH_RISK_RE.some(re => re.test(fullText)) || /delete|destroy/i.test(tool);
  return { tool, cmd, cwd, reason, paths, highRisk, rawJson: reqEv ? JSON.stringify(src, null, 2) : ('Approval ID: ' + approvalId) };
}

function renderApprovalBody(box, fields, c) {
  let html = '<div class="ap-head">';
  if (fields.tool) html += '<span class="chip">' + esc(fields.tool) + '</span>';
  if (fields.highRisk) html += '<span class="chip bad" data-testid="mobile-risk-badge">⚠ ' + esc(c.highRiskTag) + '</span>';
  if (fields.cwd) html += '<span class="muted" style="font-size:11.5px;">' + esc(fields.cwd) + '</span>';
  html += '</div>';
  if (fields.reason) html += '<div class="ap-reason">' + esc(fields.reason) + '</div>';
  if (fields.cmd) html += '<pre class="ap-cmd">' + esc(fields.cmd) + '</pre>';
  if (fields.paths.length > 0) {
    html += '<div class="stat-row" style="margin:6px 0 0;">' + fields.paths.map(p => '<span class="chip">' + esc(p) + '</span>').join('') + '</div>';
  }
  if (!fields.cmd && !fields.reason) {
    html += '<pre>' + esc(fields.rawJson) + '</pre>';
  } else {
    html += '<details class="ap-raw"><summary>' + esc(c.rawPayload) + '</summary><pre>' + esc(fields.rawJson) + '</pre></details>';
  }
  box.innerHTML = html;
}

function extractTailLines(events) {
  const out = [];
  for (const ev of (Array.isArray(events) ? events : [])) {
    if (!ev || typeof ev !== 'object') continue;
    const d = ev.data || ev.detail || {};
    const kind = String(ev.kind || ev.type || '');
    const text = typeof ev.text === 'string' ? ev.text
      : typeof d.text === 'string' ? d.text
      : typeof d.delta === 'string' ? d.delta
      : typeof d.message === 'string' ? d.message
      : typeof d.output === 'string' ? d.output
      : (kind === 'tool_use' || kind === 'tool_call') ? ('[' + (d.tool_name || d.name || 'tool') + '] ' + String(d.command || d.path || '').slice(0, 120))
      : (kind === 'approval_request') ? ('[approval] ' + String(d.tool_name || '') + ' ' + String(d.command || d.summary || '').slice(0, 120))
      : '';
    if (text) {
      for (const ln of String(text).split(/\\r?\\n/)) if (ln.trim()) out.push(ln);
    }
  }
  return out.slice(-50);
}

const remoteState = {
  tab: 'approvals',
  selectedRunId: '',
  deepLinkApplied: false,
  runsCache: new Map(),
  wsNames: new Map(),
  loadingDetail: false,
  sendingSteer: false,
  detailSeq: 0,
  tail: [],
  diff: null,
  detailErr: '',
  steerMsg: '',
  steerDraft: '',
};

function readDeepLinkParams() {
  try {
    const q = new URLSearchParams(location.search);
    return { approvalId: (q.get('approval_id') || '').trim(), runId: (q.get('run_id') || '').trim(), tab: (q.get('tab') || '').trim() };
  } catch { return { approvalId: '', runId: '', tab: '' }; }
}

function renderTabs(pendingCount, runningCount, assistantCount = 0, workflowCount = (typeof workflowAttentionCount === 'function' ? workflowAttentionCount() : 0)) {
  const tabsEl = document.getElementById('mobile-tabs');
  if (!tabsEl) return;
  const c = tr();
  const bAp = tabsEl.querySelector('[data-tab=approvals]');
  const bAs = tabsEl.querySelector('[data-tab=assistant]');
  const bWf = tabsEl.querySelector('[data-tab=workflows]');
  const bRuns = tabsEl.querySelector('[data-tab=runs]');
  if (bAp) {
    bAp.textContent = c.tabApprovals + (pendingCount > 0 ? (' (' + pendingCount + ')') : '');
    bAp.dataset.active = remoteState.tab === 'approvals' ? '1' : '0';
  }
  if (bAs) {
    bAs.textContent = (c.tabAssistant || 'Assistant') + (assistantCount > 0 ? (' (' + assistantCount + ')') : '');
    bAs.dataset.active = remoteState.tab === 'assistant' ? '1' : '0';
  }
  if (bWf) {
    bWf.textContent = (c.tabWorkflows || 'Workflows') + (workflowCount > 0 ? (' (' + workflowCount + ')') : '');
    bWf.dataset.active = remoteState.tab === 'workflows' ? '1' : '0';
  }
  if (bRuns) {
    bRuns.textContent = c.tabRuns + (runningCount > 0 ? (' (' + runningCount + ')') : '');
    bRuns.dataset.active = remoteState.tab === 'runs' ? '1' : '0';
  }
  const apWrap = document.getElementById('approvals-pane');
  const asWrap = document.getElementById('assistant-pane');
  const wfWrap = document.getElementById('workflows-pane');
  const runsWrap = document.getElementById('runs-pane');
  if (apWrap) apWrap.hidden = remoteState.tab !== 'approvals';
  if (asWrap) asWrap.hidden = remoteState.tab !== 'assistant';
  if (wfWrap) wfWrap.hidden = remoteState.tab !== 'workflows';
  if (runsWrap) runsWrap.hidden = remoteState.tab !== 'runs';
}

function renderRemoteDrawer() {
  const drawer = document.getElementById('run-drawer');
  if (!drawer) return;
  const rid = remoteState.selectedRunId;
  const run = rid ? remoteState.runsCache.get(rid) : null;
  if (!rid || !run) { drawer.hidden = true; drawer.innerHTML = ''; return; }
  const c = tr();
  drawer.hidden = false;
  const isRunning = run.state === 'running';
  const tone = run.state === 'failed' ? 'bad' : (isRunning ? 'warn' : 'ok');
  const wsLbl = remoteState.wsNames.get(run.environment_id) || run.environment_id || '';
  const stLbl = (c.state && c.state[run.state]) || run.state || '';
  const diff = remoteState.diff;
  const files = Array.isArray(diff?.files) ? diff.files : [];
  const diffHtml = diff
    ? '<div class="stat-row" style="margin:6px 0;">'
      + '<span class="chip">' + esc(c.diffFiles(diff.file_count ?? files.length)) + '</span>'
      + '<span class="chip ok">+' + esc(diff.additions ?? 0) + '</span>'
      + '<span class="chip bad">-' + esc(diff.deletions ?? 0) + '</span></div>'
      + (files.length ? '<div class="muted" style="font-size:11.5px;margin-bottom:8px;">' + files.slice(0, 6).map(f => esc(f.path || f)).join(' · ') + '</div>' : '')
    : '<div class="muted" style="font-size:12px;margin:6px 0;">' + esc(remoteState.loadingDetail ? c.loadingTail : c.noDiff) + '</div>';
  const tailText = remoteState.tail.length > 0 ? remoteState.tail.join('\\n') : (remoteState.loadingDetail ? c.loadingTail : c.noTail);
  const steerBlocked = Boolean(run.pending_approval_id);
  const prevInp = drawer.querySelector('#mobile-steer-input');
  const keepFocus = Boolean(prevInp && document.activeElement === prevInp);
  const selStart = keepFocus ? prevInp.selectionStart : null;
  const selEnd = keepFocus ? prevInp.selectionEnd : null;
  if (prevInp) remoteState.steerDraft = prevInp.value;
  const controlsHtml = isRunning
    ? (steerBlocked
        ? '<div class="run-err" style="margin-top:8px;">' + esc(c.steerBlockedApproval) + '</div>'
        : '<form id="mobile-steer-form" class="steer-form" data-testid="mobile-steer-form">'
          + '<input id="mobile-steer-input" type="text" placeholder="' + esc(c.steerPlaceholder) + '" value="' + esc(remoteState.steerDraft) + '" ' + (remoteState.sendingSteer ? 'disabled' : '') + ' />'
          + '<button type="submit" class="allow" ' + (remoteState.sendingSteer ? 'disabled' : '') + '>' + esc(c.steerSend) + '</button>'
          + '<button type="button" id="mobile-interrupt-btn" class="deny" ' + (remoteState.sendingSteer ? 'disabled' : '') + '>' + esc(c.interrupt) + '</button>'
          + '</form>')
    : '';
  drawer.innerHTML = '<div class="card" data-testid="mobile-run-drawer">'
    + '<div class="run-top" style="margin-bottom:8px;"><div class="run-main"><strong>' + esc(run.backend || 'agent') + '</strong> <span class="muted">· ' + esc(wsLbl) + ' · ' + esc(rid.slice(0, 14)) + '</span></div>'
    + '<span class="chip ' + tone + '">' + esc(stLbl) + '</span>'
    + '<button type="button" id="close-drawer-btn" style="min-height:30px;padding:0 9px;">✕</button></div>'
    + (remoteState.detailErr ? '<div class="run-err">' + esc(remoteState.detailErr) + '</div>' : '')
    + (remoteState.steerMsg ? '<div class="chip ok" style="margin-bottom:8px;" data-testid="mobile-steer-feedback">' + esc(remoteState.steerMsg) + '</div>' : '')
    + '<div class="meta">' + esc(c.diffLabel) + '</div>' + diffHtml
    + '<div class="meta">' + esc(c.tailLabel) + '</div><pre class="tail-pre" data-testid="mobile-run-tail">' + esc(tailText) + '</pre>'
    + controlsHtml + '</div>';

  const clsBtn = drawer.querySelector('#close-drawer-btn');
  if (clsBtn) clsBtn.onclick = () => { remoteState.selectedRunId = ''; remoteState.steerDraft = ''; renderRemoteDrawer(); };
  const newInp = drawer.querySelector('#mobile-steer-input');
  if (newInp) {
    newInp.oninput = e => { remoteState.steerDraft = e.target.value; };
    if (keepFocus && !remoteState.sendingSteer) {
      newInp.focus();
      if (typeof selStart === 'number' && typeof selEnd === 'number') {
        try { newInp.setSelectionRange(selStart, selEnd); } catch { /* ignore */ }
      }
    }
  }
  const form = drawer.querySelector('#mobile-steer-form');
  if (form) {
    form.onsubmit = async ev => {
      ev.preventDefault();
      const inp = drawer.querySelector('#mobile-steer-input');
      const txt = String(inp?.value || remoteState.steerDraft || '').trim();
      if (!txt || remoteState.sendingSteer) return;
      remoteState.sendingSteer = true; remoteState.detailErr = ''; remoteState.steerMsg = '';
      renderRemoteDrawer();
      try {
        const opId = 'mobile-steer:' + rid + ':' + Date.now().toString(36);
        await rpc('agent.control', { op_id: opId, run_id: rid, command: 'input', text: txt });
        remoteState.steerDraft = '';
        remoteState.steerMsg = c.steerSent;
        void openRemoteRun(rid, { switchTab: false });
      } catch (err) {
        remoteState.detailErr = err?.message || String(err);
      } finally {
        remoteState.sendingSteer = false;
        renderRemoteDrawer();
      }
    };
  }
  const intBtn = drawer.querySelector('#mobile-interrupt-btn');
  if (intBtn) {
    intBtn.onclick = async () => {
      if (remoteState.sendingSteer) return;
      remoteState.sendingSteer = true; remoteState.detailErr = '';
      renderRemoteDrawer();
      try {
        await rpc('agent.control', { op_id: 'mobile-int:' + rid + ':' + Date.now().toString(36), run_id: rid, command: 'interrupt' });
        remoteState.steerMsg = c.submitted(c.decisions.interrupt);
        void load();
      } catch (err) {
        remoteState.detailErr = err?.message || String(err);
      } finally {
        remoteState.sendingSteer = false;
        renderRemoteDrawer();
      }
    };
  }
}

async function openRemoteRun(runId, { switchTab = true } = {}) {
  if (!runId) return;
  if (remoteState.selectedRunId !== runId) remoteState.steerDraft = '';
  remoteState.selectedRunId = runId;
  if (switchTab) {
    remoteState.tab = 'runs';
    const pendingCnt = [...remoteState.runsCache.values()].filter(r => r.state === 'running' && r.pending_approval_id).length;
    const runningCnt = [...remoteState.runsCache.values()].filter(r => r.state === 'running').length;
    renderTabs(pendingCnt, runningCnt, assistantAttentionCount());
  }
  const seq = ++remoteState.detailSeq;
  remoteState.loadingDetail = true; remoteState.detailErr = '';
  renderRemoteDrawer();
  const run = remoteState.runsCache.get(runId);
  try {
    const [evRes, diffRes] = await Promise.all([
      run?.state === 'running'
        ? rpc('agent.control', { op_id: 'mobile-tail:' + runId + ':' + seq, run_id: runId, command: 'attach', last_seq: 0 }).catch(err => {
            console.warn('[agent-studio-pwa] attach fallback to replay', err);
            return rpc('agent.replay', { run_id: runId, after_seq: 0, limit: 120 });
          })
        : rpc('agent.replay', { run_id: runId, after_seq: 0, limit: 120 }).catch(err => {
            console.warn('[agent-studio-pwa] replay skipped', err);
            return { events: [] };
          }),
      rpc('agent.diff', { run_id: runId }).catch(err => {
        console.warn('[agent-studio-pwa] diff skipped', err);
        return null;
      }),
    ]);
    if (seq !== remoteState.detailSeq) return;
    remoteState.tail = extractTailLines(evRes?.events || []);
    remoteState.diff = diffRes?.diff_summary || null;
  } catch (err) {
    if (seq !== remoteState.detailSeq) return;
    remoteState.detailErr = err?.message || String(err);
  } finally {
    if (seq === remoteState.detailSeq) {
      remoteState.loadingDetail = false;
      renderRemoteDrawer();
    }
  }
}

function renderRunsPane(runs, wsNames) {
  const el = document.getElementById('runs-list');
  if (!el) return;
  const c = tr();
  const sorted = (Array.isArray(runs) ? runs : []).slice()
    .sort((a, b) => (a.state === 'running' ? -1 : 1) - (b.state === 'running' ? -1 : 1) || String(b.updated_at || b.started_at || '').localeCompare(String(a.updated_at || a.started_at || '')))
    .slice(0, 15);
  if (!sorted.length) {
    el.innerHTML = '<div class="card"><div class="muted">' + esc(c.noRecentRuns) + '</div></div>';
    return;
  }
  el.innerHTML = '<div class="card" data-testid="mobile-runs-card">' + sorted.map(r => {
    const tone = r.state === 'failed' ? 'bad' : (r.state === 'running' ? 'warn' : 'ok');
    const mod = r.model ? String(r.model).split('/').pop() : c.defaultModel;
    const wsLbl = wsNames.get(r.environment_id)
      || (r.diff_summary && r.diff_summary.branch ? String(r.diff_summary.branch) : '')
      || (r.environment_id ? String(r.environment_id).slice(0, 11) : '');
    const runTag = r.label ? (' · ' + esc(String(r.label).slice(0, 36))) : '';
    const stLbl = (c.state && c.state[r.state]) || r.state || '';
    const activeCls = remoteState.selectedRunId === r.run_id ? ' data-selected="1"' : '';
    return '<div class="run-item run-clickable"' + activeCls + ' data-run-id="' + esc(r.run_id) + '">'
      + '<div class="run-top"><div class="run-main"><strong>' + esc(r.backend || 'agent') + '</strong> <span class="muted">· ' + esc(mod) + runTag + (wsLbl ? ' · ' + esc(wsLbl) : '') + '</span></div>'
      + '<span class="chip ' + tone + '">' + esc(stLbl) + '</span>'
      + '<span class="muted" style="font-size:12px;flex:none;">' + esc(relTime(r.finished_at || r.updated_at || r.started_at)) + '</span></div>'
      + (r.state === 'failed' && r.error ? '<div class="run-err">⚠ ' + esc(String(r.error).slice(0, 140)) + '</div>' : '')
      + '</div>';
  }).join('') + '</div>';
  el.querySelectorAll('[data-run-id]').forEach(row => {
    row.onclick = () => { void openRemoteRun(row.dataset.runId, { switchTab: false }); };
  });
}
`.trim();
