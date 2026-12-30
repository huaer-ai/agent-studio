// Client-side JS for Mobile PWA Layer 1 Personal Assistant Tab (Digest, Overnight Checkpoints with HEAD-drift guard, Read-Only Triage).
// Concatenated into /agent-studio-mobile/app.mjs by mobile-pwa.mjs (pure Node N1, zero external bundle).

export const MOBILE_ASSISTANT_JS = `
const assistantState = {
  digest: null,
  checkpoints: [],
  triage: [],
  driftByCp: {},
  cancelConfirmCp: '',
  busyId: '',
  notice: '',
  error: '',
};

function clearAssistantStateDom() {
  assistantState.digest = null;
  assistantState.checkpoints = [];
  assistantState.triage = [];
  assistantState.driftByCp = {};
  assistantState.cancelConfirmCp = '';
  assistantState.busyId = '';
  assistantState.notice = '';
  assistantState.error = '';
  for (const id of ['assistant-digest', 'assistant-checkpoints', 'assistant-triage']) {
    const el = document.getElementById(id);
    if (el) el.innerHTML = '';
  }
}

function assistantAttentionCount() {
  const cpN = Array.isArray(assistantState.checkpoints) ? assistantState.checkpoints.length : 0;
  const urgentN = (Array.isArray(assistantState.triage) ? assistantState.triage : []).filter(t => t && t.priority === 'urgent').length;
  return cpN + urgentN;
}

function renderAssistantPane() {
  const digEl = document.getElementById('assistant-digest');
  const cpEl = document.getElementById('assistant-checkpoints');
  const trEl = document.getElementById('assistant-triage');
  if (!digEl || !cpEl || !trEl) return;
  if (sseMode === 'unauthorized') { clearAssistantStateDom(); return; }
  const c = tr();
  const d = assistantState.digest;
  const cnt = (d && d.counts) || { urgent: 0, action: 0, info: 0, sleeping_checkpoints: 0, stalled: 0 };
  const totalOpen = (cnt.urgent || 0) + (cnt.action || 0) + (cnt.info || 0) + (cnt.sleeping_checkpoints || 0) + (cnt.stalled || 0);
  const isZh = lang === 'zh';
  let headline = c.asDigestClear;
  if (totalOpen > 0 || (d && typeof d.today_usd === 'number')) {
    const parts = [];
    if (cnt.stalled > 0) parts.push(isZh ? (cnt.stalled + ' 项停滞') : (cnt.stalled + ' stalled'));
    if (cnt.sleeping_checkpoints > 0) parts.push(c.asCpCnt(cnt.sleeping_checkpoints));
    if (cnt.urgent > 0) parts.push(c.asUrgentCnt(cnt.urgent));
    if (cnt.action > 0) parts.push(c.asActionCnt(cnt.action));
    if (cnt.info > 0) parts.push(isZh ? (cnt.info + ' 提示') : (cnt.info + ' info'));
    if (d && typeof d.today_usd === 'number') parts.push((isZh ? '今日 $' : 'today $') + d.today_usd.toFixed(2));
    headline = parts.length > 0 ? ((isZh ? '晨间摘要：' : 'Studio Digest: ') + parts.join(' · ')) : ((d && d.headline) || c.asDigestClear);
  }
  digEl.innerHTML = '<h2>' + esc(c.asDigestTitle) + '</h2>'
    + '<div class="card" data-testid="mobile-assistant-digest">'
    + (assistantState.error ? '<div class="run-err" style="margin-bottom:8px;">' + esc(assistantState.error) + '</div>' : '')
    + (assistantState.notice ? '<div class="chip ok" style="margin-bottom:8px;" data-testid="mobile-assistant-notice">' + esc(assistantState.notice) + '</div>' : '')
    + '<div class="stat-row">'
    + (cnt.urgent > 0 ? '<span class="chip bad">' + esc(c.asUrgentCnt(cnt.urgent)) + '</span>' : '')
    + (cnt.action > 0 ? '<span class="chip warn">' + esc(c.asActionCnt(cnt.action)) + '</span>' : '')
    + (cnt.sleeping_checkpoints > 0 ? '<span class="chip warn">' + esc(c.asCpCnt(cnt.sleeping_checkpoints)) + '</span>' : '')
    + '</div><div class="muted">' + esc(headline) + '</div></div>';

  const cps = Array.isArray(assistantState.checkpoints) ? assistantState.checkpoints : [];
  cpEl.innerHTML = '<h2>' + esc(c.asCpTitle) + ' (' + cps.length + ')</h2>'
    + (cps.length === 0
      ? '<div class="card muted">' + esc(c.asCpEmpty) + '</div>'
      : cps.map(cp => {
          const drift = assistantState.driftByCp[cp.checkpoint_id] || '';
          const busy = assistantState.busyId === cp.checkpoint_id;
          const confirmingCancel = assistantState.cancelConfirmCp === cp.checkpoint_id;
          return '<div class="card" data-testid="mobile-cp-card" data-cp-id="' + esc(cp.checkpoint_id) + '">'
            + '<div class="run-top"><strong>' + esc(cp.title) + '</strong>'
            + (cp.git_ref ? '<span class="chip">' + esc(cp.git_ref) + (cp.expected_head_sha ? ' · ' + esc(cp.expected_head_sha.slice(0, 8)) : '') + '</span>' : '')
            + '</div>'
            + (cp.summary ? '<div class="muted" style="margin-top:4px;font-size:12.5px;">' + esc(cp.summary) + '</div>' : '')
            + (drift ? '<div class="run-err" style="margin-top:6px;">⚠ ' + esc(c.asCpDriftWarn) + ' (' + esc(drift) + ')</div>' : '')
            + '<div class="row">'
            + (drift
                ? '<button type="button" class="warn-confirm" data-cp-act="resume-drift" data-cp-id="' + esc(cp.checkpoint_id) + '"' + (busy ? ' disabled' : '') + '>' + esc(c.asCpResumeDrift) + '</button>'
                : '<button type="button" class="allow" data-cp-act="resume" data-cp-id="' + esc(cp.checkpoint_id) + '"' + (busy ? ' disabled' : '') + '>' + esc(c.asCpResume) + '</button>')
            + '<button type="button" class="' + (confirmingCancel ? 'warn-confirm' : 'deny') + '" data-cp-act="' + (confirmingCancel ? 'cancel-confirm' : 'cancel') + '" data-cp-id="' + esc(cp.checkpoint_id) + '"' + (busy ? ' disabled' : '') + '>' + esc(confirmingCancel ? c.asCpConfirmCancel : c.asCpCancel) + '</button>'
            + '</div></div>';
        }).join(''));

  const items = Array.isArray(assistantState.triage) ? assistantState.triage : [];
  trEl.innerHTML = '<h2>' + esc(c.asTriageTitle) + ' (' + items.length + ')</h2>'
    + (items.length === 0
      ? '<div class="card muted">' + esc(c.asTriageEmpty) + '</div>'
      : items.map(it => {
          const tone = it.priority === 'urgent' ? 'bad' : (it.priority === 'action' ? 'warn' : '');
          const busy = assistantState.busyId === it.triage_id;
          const isFb = it.triage_model === 'deterministic-fallback';
          const priLabel = (c.asPriority && c.asPriority[it.priority]) || it.priority;
          return '<div class="card" data-testid="mobile-triage-card" data-triage-id="' + esc(it.triage_id) + '">'
            + '<div class="run-top"><strong>' + esc(it.title) + '</strong>'
            + '<span class="chip ' + tone + '">' + esc(priLabel) + '</span>'
            + (isFb ? '<span class="chip warn">' + esc(c.asFallbackTag) + '</span>' : '')
            + '</div>'
            + (it.summary ? '<div class="muted" style="margin-top:4px;font-size:12.5px;">' + esc(it.summary) + '</div>' : '')
            + (it.suggested_action ? '<div class="muted" style="margin-top:3px;font-size:12px;">→ ' + esc(it.suggested_action) + '</div>' : '')
            + '<div class="row">'
            + '<button type="button" class="allow" data-tr-act="promote" data-tr-id="' + esc(it.triage_id) + '"' + (busy ? ' disabled' : '') + '>' + esc(c.asTriagePromote) + '</button>'
            + '<button type="button" data-tr-act="dismiss" data-tr-id="' + esc(it.triage_id) + '"' + (busy ? ' disabled' : '') + '>' + esc(c.asTriageDismiss) + '</button>'
            + '</div></div>';
        }).join(''));

  cpEl.querySelectorAll('[data-cp-act]').forEach(btn => {
    btn.onclick = async () => {
      if (sseMode === 'unauthorized') return;
      const cpId = btn.dataset.cpId;
      const act = btn.dataset.cpAct;
      if (!cpId || assistantState.busyId) return;
      if (act === 'cancel') {
        assistantState.cancelConfirmCp = cpId;
        renderAssistantPane();
        return;
      }
      assistantState.cancelConfirmCp = '';
      assistantState.busyId = cpId; assistantState.error = ''; assistantState.notice = '';
      renderAssistantPane();
      try {
        if (act === 'cancel-confirm') {
          await rpc('checkpoint.cancel', { checkpoint_id: cpId });
          assistantState.notice = c.asCpCancelled(cpId);
        } else {
          await rpc('checkpoint.resume', { checkpoint_id: cpId, ...(act === 'resume-drift' ? { allow_head_drift: true } : {}) });
          delete assistantState.driftByCp[cpId];
          assistantState.notice = c.asCpResumed(cpId);
        }
        await load();
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        const code = err && err.code ? String(err.code) : '';
        if (act === 'resume' && (code === 'checkpoint-head-drift' || code === 'checkpoint-head-unverified')) {
          assistantState.driftByCp[cpId] = msg;
        } else if (sseMode !== 'unauthorized') {
          assistantState.error = msg;
        }
      } finally {
        assistantState.busyId = '';
        renderAssistantPane();
      }
    };
  });

  trEl.querySelectorAll('[data-tr-act]').forEach(btn => {
    btn.onclick = async () => {
      if (sseMode === 'unauthorized') return;
      const tid = btn.dataset.trId;
      const act = btn.dataset.trAct;
      if (!tid || assistantState.busyId) return;
      assistantState.busyId = tid; assistantState.error = ''; assistantState.notice = '';
      renderAssistantPane();
      try {
        if (act === 'promote') {
          const res = await rpc('triage.promote', { triage_id: tid, mode: 'assistant' });
          assistantState.notice = res && res.needs_assistant_session ? c.asTriageNeedsSession : c.asTriagePromoted(tid);
        } else {
          await rpc('triage.resolve', { triage_id: tid, state: 'dismissed' });
          assistantState.notice = c.asTriageDismissed(tid);
        }
        await load();
      } catch (err) {
        if (sseMode !== 'unauthorized') assistantState.error = err && err.message ? err.message : String(err);
      } finally {
        assistantState.busyId = '';
        renderAssistantPane();
      }
    };
  });
}
`.trim();
