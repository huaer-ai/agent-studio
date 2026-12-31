// Mobile PWA Layer 2 Workflows client module (Wave C4, Q15/Q17).
// Concatenated into /agent-studio-mobile/app.mjs; zero external dependencies, strictly <= 390px safe.

export const MOBILE_WORKFLOWS_JS = `
const workflowState = {
  workflows: [],
  playbooks: [],
  workspaces: [],
  expandedId: '',
  cancelConfirmWf: '',
  busy: false,
  driftWfId: '',
  draftPb: 'default-general',
  draftEnv: '',
  draftGoal: '',
  draftOpKey: '',
  draftOpId: '',
  formMsg: '',
};

function workflowAttentionCount() {
  return workflowState.workflows.filter(w => w.status === 'running' || w.status === 'sleeping_awaiting_human').length;
}

function clearWorkflowsStateDom() {
  workflowState.workflows = [];
  workflowState.playbooks = [];
  workflowState.workspaces = [];
  workflowState.expandedId = '';
  workflowState.cancelConfirmWf = '';
  workflowState.formMsg = '';
  for (const id of ['workflows-start', 'workflows-list']) {
    const el = document.getElementById(id);
    if (el) el.innerHTML = '';
  }
}

function syncWorkflowsPane(wfRes, pbRes, workspaces) {
  workflowState.workflows = Array.isArray(wfRes?.workflows) ? wfRes.workflows : [];
  workflowState.playbooks = Array.isArray(pbRes?.playbooks) ? pbRes.playbooks : [];
  workflowState.workspaces = Array.isArray(workspaces) ? workspaces : [];
  if (workflowState.playbooks.length > 0 && !workflowState.playbooks.some(p => p.playbook_id === workflowState.draftPb)) {
    workflowState.draftPb = workflowState.playbooks[0].playbook_id;
  }
  renderWorkflowsPane();
}

function getMobileWfDraftOpId(pbId, envId, goal) {
  const key = pbId + '|' + envId + '|' + goal;
  if (workflowState.draftOpKey === key && workflowState.draftOpId) return workflowState.draftOpId;
  const rnd = Array.from(crypto.getRandomValues(new Uint8Array(6)), b => b.toString(16).padStart(2, '0')).join('');
  workflowState.draftOpKey = key;
  workflowState.draftOpId = 'mobile-wf:' + pbId.slice(0, 24) + ':' + rnd;
  return workflowState.draftOpId;
}

function jumpToWorkflowCheckpoint(wf) {
  if (!wf) return;
  if (workflowState.driftWfId && workflowState.driftWfId === wf.workflow_run_id) {
    void resumeWorkflowDirect(wf.workflow_run_id, true);
    return;
  }
  if (wf.checkpoint_id) {
    remoteState.tab = 'assistant';
    const vals = [...remoteState.runsCache.values()];
    renderTabs(vals.filter(r => r.state === 'running' && r.pending_approval_id).length, vals.filter(r => r.state === 'running').length, assistantAttentionCount(), workflowAttentionCount());
    const cpEl = document.querySelector('[data-cp-id="' + wf.checkpoint_id + '"]');
    if (cpEl) {
      cpEl.dataset.focused = '1';
      cpEl.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    }
    return;
  }
  void resumeWorkflowDirect(wf.workflow_run_id);
}

async function resumeWorkflowDirect(wfId, allowDrift = false) {
  if (workflowState.busy) return;
  workflowState.busy = true;
  renderWorkflowsPane();
  const c = tr();
  try {
    await rpc('workflow.resume', { workflow_run_id: wfId, ...(allowDrift ? { allow_head_drift: true } : {}) });
    workflowState.driftWfId = '';
    statusEl.textContent = c.wfResumed(wfId.slice(0, 12));
    await load();
  } catch (err) {
    if (err?.code === 'checkpoint-head-drift' || err?.code === 'checkpoint-branch-drift') {
      workflowState.driftWfId = wfId;
    }
    if (sseMode !== 'unauthorized') statusEl.textContent = c.errPrefix(err.message);
  } finally {
    workflowState.busy = false;
    renderWorkflowsPane();
  }
}

async function cancelMobileWorkflow(wfId) {
  if (workflowState.busy) return;
  workflowState.busy = true;
  renderWorkflowsPane();
  const c = tr();
  try {
    await rpc('workflow.cancel', { workflow_run_id: wfId });
    workflowState.cancelConfirmWf = '';
    statusEl.textContent = c.wfCancelled(wfId.slice(0, 12));
    await load();
  } catch (err) {
    if (sseMode !== 'unauthorized') statusEl.textContent = c.errPrefix(err.message);
  } finally {
    workflowState.busy = false;
    renderWorkflowsPane();
  }
}

async function startMobileWorkflow(ev) {
  ev.preventDefault();
  if (workflowState.busy) return;
  const c = tr();
  const pbId = workflowState.draftPb;
  const envId = workflowState.draftEnv;
  const goal = workflowState.draftGoal.trim();
  if (!pbId || !goal) return;
  const pb = workflowState.playbooks.find(p => p.playbook_id === pbId);
  const needsEnv = !pb || (pb.stages || []).some(s => s.kind !== 'human_gate');
  if (needsEnv && !envId) {
    workflowState.formMsg = c.wfNeedWorkspace;
    renderWorkflowsPane();
    return;
  }
  workflowState.busy = true;
  workflowState.formMsg = '';
  renderWorkflowsPane();
  try {
    const opId = getMobileWfDraftOpId(pbId, envId, goal);
    const res = await rpc('workflow.start', {
      op_id: opId,
      playbook_id: pbId,
      ...(envId ? { environment_id: envId } : {}),
      goal,
    });
    workflowState.draftGoal = '';
    workflowState.draftOpKey = '';
    workflowState.draftOpId = '';
    const wfId = res?.workflow?.workflow_run_id || '';
    workflowState.formMsg = c.wfStarted(wfId ? wfId.slice(0, 12) : pbId);
    statusEl.textContent = workflowState.formMsg;
    await load();
  } catch (err) {
    if (sseMode !== 'unauthorized') {
      workflowState.formMsg = c.errPrefix(err.message);
      statusEl.textContent = workflowState.formMsg;
    }
  } finally {
    workflowState.busy = false;
    renderWorkflowsPane();
  }
}

function renderWorkflowsPane() {
  const startEl = document.getElementById('workflows-start');
  const listWrap = document.getElementById('workflows-list');
  if (!startEl || !listWrap) return;
  const c = tr();
  const readyWs = workflowState.workspaces.filter(w => w.state === 'ready');
  const pbOpts = workflowState.playbooks.map(p =>
    '<option value="' + esc(p.playbook_id) + '"' + (p.playbook_id === workflowState.draftPb ? ' selected' : '') + '>' + esc((p.name || p.playbook_id) + ' (' + p.playbook_id + ')') + '</option>'
  ).join('');
  const wsOpts = '<option value="">—</option>' + readyWs.map(w =>
    '<option value="' + esc(w.workspace_id) + '"' + (w.workspace_id === workflowState.draftEnv ? ' selected' : '') + '>' + esc(w.name || w.workspace_id.slice(0, 11)) + '</option>'
  ).join('');

  const formFocused = Boolean(startEl.contains(document.activeElement));
  if (!formFocused) {
  startEl.innerHTML = '<h2>' + esc(c.wfStartTitle) + '</h2>'
    + '<form class="card wf-form" id="mobile-wf-form" data-testid="mobile-wf-form">'
    + '<label class="meta" for="mobile-wf-pb">' + esc(c.wfPlaybookLbl) + '</label>'
    + '<select id="mobile-wf-pb" class="wf-field" data-testid="mobile-wf-pb">' + pbOpts + '</select>'
    + '<label class="meta" for="mobile-wf-ws" style="margin-top:6px;">' + esc(c.wfWorkspaceLbl) + '</label>'
    + '<select id="mobile-wf-ws" class="wf-field" data-testid="mobile-wf-ws">' + wsOpts + '</select>'
    + '<label class="meta" for="mobile-wf-goal" style="margin-top:6px;">' + esc(c.wfGoalLbl) + '</label>'
    + '<input id="mobile-wf-goal" class="wf-field" type="text" maxlength="500" placeholder="' + esc(c.wfGoalPh) + '" value="' + esc(workflowState.draftGoal) + '" data-testid="mobile-wf-goal" />'
    + (workflowState.formMsg ? '<div class="muted" style="font-size:12px;margin-top:6px;">' + esc(workflowState.formMsg) + '</div>' : '')
    + '<div class="row"><button type="submit" class="allow" data-testid="mobile-wf-start-btn"' + (workflowState.busy || !workflowState.draftGoal.trim() ? ' disabled' : '') + '>' + esc(c.wfStartBtn) + '</button></div>'
    + '</form>';

  const form = document.getElementById('mobile-wf-form');
  const pbSel = document.getElementById('mobile-wf-pb');
  const wsSel = document.getElementById('mobile-wf-ws');
  const goalIn = document.getElementById('mobile-wf-goal');
  if (pbSel) pbSel.onchange = e => { workflowState.draftPb = e.target.value; };
  if (wsSel) wsSel.onchange = e => { workflowState.draftEnv = e.target.value; };
  if (goalIn) goalIn.oninput = e => {
    workflowState.draftGoal = e.target.value;
    const btn = form?.querySelector('[data-testid="mobile-wf-start-btn"]');
    if (btn) btn.disabled = workflowState.busy || !workflowState.draftGoal.trim();
  };
  if (form) form.onsubmit = startMobileWorkflow;
  }

  const wfs = workflowState.workflows;
  const wfTitle = '<h2>' + esc(c.wfRunsTitle) + ' (' + wfs.length + ')</h2>';
  if (wfs.length === 0) {
    listWrap.innerHTML = wfTitle + '<div class="card muted">' + esc(c.wfEmpty) + '</div>';
    return;
  }
  const stTone = st => (st === 'completed' ? 'ok' : (st === 'failed' || st === 'cancelled' ? 'bad' : (st === 'running' || st === 'sleeping_awaiting_human' ? 'warn' : '')));
  listWrap.innerHTML = wfTitle + wfs.map(w => {
    const wid = w.workflow_run_id || '';
    const shortId = wid.length > 12 ? wid.slice(0, 12) : wid;
    const stLbl = (c.wfStatus && c.wfStatus[w.status]) || w.status || '';
    const wsLbl = remoteState.wsNames.get(w.environment_id) || (w.environment_id ? w.environment_id.slice(0, 11) : '');
    const spent = Number(w.artifacts?._spent_usd ?? 0);
    const maxB = Number(w.policy?.effective_max_budget_usd ?? 0);
    const budgetChip = (spent > 0 || maxB > 0) ? '<span class="chip">$' + spent.toFixed(2) + (maxB > 0 ? '/$' + maxB : '') + '</span>' : '';
    const expanded = workflowState.expandedId === wid;
    const stages = Array.isArray(w.stages) ? w.stages : [];
    const stageHtml = expanded ? '<div style="margin-top:8px;display:flex;flex-direction:column;gap:5px;">' + stages.map(s => {
      const sLbl = (c.wfStatus && c.wfStatus[s.status]) || s.status || '';
      return '<div class="run-item"><div class="run-top"><strong>' + esc(s.stage_id || s.name || '') + '</strong>'
        + '<span class="chip ' + stTone(s.status) + '">' + esc(sLbl) + '</span></div>'
        + (s.output_summary ? '<div class="muted" style="font-size:12px;">' + esc(String(s.output_summary).slice(0, 180)) + '</div>' : '')
        + (s.error_message ? '<div class="run-err">' + esc(String(s.error_message).slice(0, 180)) + '</div>' : '')
        + '</div>';
    }).join('') + '</div>' : '';
    const canCancel = w.status === 'running' || w.status === 'sleeping_awaiting_human' || w.status === 'queued';
    const confirming = workflowState.cancelConfirmWf === wid;
    return '<section class="card" data-testid="mobile-wf-card" data-wf-id="' + esc(wid) + '">'
      + '<div class="run-top"><strong>' + esc(w.goal || w.playbook_id || shortId) + '</strong>'
      + '<span class="chip ' + stTone(w.status) + '">' + esc(stLbl) + '</span></div>'
      + '<div class="stat-row" style="margin:6px 0 0;">'
      + '<span class="chip">' + esc(shortId) + '</span>'
      + '<span class="chip">' + esc(w.playbook_id || '') + '</span>'
      + (wsLbl ? '<span class="chip">' + esc(wsLbl) + '</span>' : '')
      + budgetChip
      + '</div>'
      + (w.error_message ? '<div class="run-err" style="margin-top:6px;">' + esc(String(w.error_message).slice(0, 200)) + '</div>' : '')
      + stageHtml
      + '<div class="row">'
      + '<button type="button" data-wf-toggle="' + esc(wid) + '">' + esc(expanded ? c.wfHideStages : c.wfStages + ' (' + stages.length + ')') + '</button>'
      + (w.status === 'sleeping_awaiting_human' ? '<button type="button" class="allow" data-wf-review="' + esc(wid) + '"' + (workflowState.busy ? ' disabled' : '') + '>' + esc(workflowState.driftWfId === wid ? (c.wfForceResume || 'Force Resume') : c.wfReviewGate) + '</button>' : '')
      + (canCancel ? '<button type="button" class="' + (confirming ? 'warn-confirm' : 'deny') + '" data-wf-cancel="' + esc(wid) + '"' + (workflowState.busy ? ' disabled' : '') + '>' + esc(confirming ? c.asCpConfirmCancel : c.wfCancel) + '</button>' : '')
      + '</div></section>';
  }).join('');

  listWrap.querySelectorAll('[data-wf-toggle]').forEach(btn => {
    btn.onclick = () => {
      const id = btn.dataset.wfToggle;
      workflowState.expandedId = workflowState.expandedId === id ? '' : id;
      renderWorkflowsPane();
    };
  });
  listWrap.querySelectorAll('[data-wf-review]').forEach(btn => {
    btn.onclick = () => {
      const wf = workflowState.workflows.find(x => x.workflow_run_id === btn.dataset.wfReview);
      jumpToWorkflowCheckpoint(wf);
    };
  });
  listWrap.querySelectorAll('[data-wf-cancel]').forEach(btn => {
    btn.onclick = () => {
      const id = btn.dataset.wfCancel;
      if (workflowState.cancelConfirmWf !== id) {
        workflowState.cancelConfirmWf = id;
        renderWorkflowsPane();
        return;
      }
      void cancelMobileWorkflow(id);
    };
  });
}
`.trim();
