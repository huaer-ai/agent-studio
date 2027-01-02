// Wave V1 helper for CockpitRaceDrawer: renders :ro Verifier verdicts, findings, and Morning Decision Card actions,
// plus pure race candidate formatting helpers. Inlined into workspaces-tab.mjs via assets.mjs (`prv` prefix).

export function prvVerdictTone(verdict) {
  if (verdict === 'pass') return 'ok';
  if (verdict === 'fail') return 'bad';
  return 'warn';
}

export function prvFormatDuration(startedAt, finishedAt, state, isZh = false) {
  if (!startedAt) return '';
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return '';
  const active = !state || state === 'running' || state === 'queued';
  if (!finishedAt && !active) return '';
  const end = finishedAt ? Date.parse(finishedAt) : Date.now();
  const sec = Math.max(0, Math.round(((Number.isFinite(end) ? end : Date.now()) - start) / 1000));
  const m = Math.floor(sec / 60), s = sec % 60;
  if (isZh) return m > 0 ? `${m}分${s}秒` : `${sec}秒`;
  return m > 0 ? `${m}m ${s}s` : `${sec}s`;
}

export function prvFormatUsage(u) {
  if (!u || typeof u !== 'object') return '';
  const tok = ((u.input_tokens ?? 0) + (u.output_tokens ?? 0)) || (u.total_tokens ?? 0);
  const parts = [];
  if (tok > 0) parts.push(tok >= 1000 ? `${(tok / 1000).toFixed(1)}k` : `${tok}`);
  if (typeof u.cost_usd === 'number' && u.cost_usd > 0) parts.push(`$${u.cost_usd.toFixed(u.cost_usd < 0.01 ? 4 : 3)}`);
  return parts.join(' · ');
}

export function prvStateTone(state, adopted) {
  if (adopted || state === 'completed') return 'ok';
  if (state === 'failed') return 'bad';
  if (state === 'running' || state === 'queued') return 'warn';
  return undefined;
}

export function prvStateLabel(t, state, adopted = false) {
  if (adopted) return `${t?.raceStateAdopted ?? 'Adopted'}`;
  if (state === 'running') return t?.raceStateRunning ?? 'Running';
  if (state === 'queued') return t?.raceStateQueued ?? 'Queued';
  if (state === 'completed') return t?.raceStateCompleted ?? 'Completed';
  if (state === 'failed') return t?.raceStateFailed ?? 'Failed';
  if (state === 'cancelled') return t?.raceStateCancelled ?? 'Cancelled';
  return state || '';
}

export function prvRenderCandidateVerifier(h, cand, isRecommended, isZh) {
  const vr = cand?.verifier_result;
  if (!vr && !isRecommended) return null;
  const nodes = [];
  if (isRecommended) {
    nodes.push(h('span', {
      key: 'rec', className: 'as-chip', 'data-tone': 'ok',
      style: { fontSize: '10.5px', fontWeight: 600 }, 'data-testid': `race-rec-${cand.id}`,
    }, isZh ? '★ 推荐采纳' : '★ Recommended'));
  }
  if (vr) {
    const label = `:ro ${String(vr.verdict || 'warn').toUpperCase()}`;
    nodes.push(h('span', {
      key: 'vr', className: 'as-chip as-mono', 'data-tone': prvVerdictTone(vr.verdict),
      style: { fontSize: '10.5px', fontWeight: 600 }, title: vr.summary || '', 'data-testid': `race-verdict-${cand.id}`,
    }, label));
  }
  const findings = Array.isArray(vr?.findings) ? vr.findings.slice(0, 2) : [];
  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
    h('div', { className: 'as-chips' }, ...nodes),
    vr?.summary ? h('div', { className: 'as-muted', style: { fontSize: '11px' } }, vr.summary) : null,
    findings.length > 0 ? h('div', { className: 'as-muted', style: { fontSize: '10.5px' } }, findings.map(f => `• ${f}`).join('  ')) : null);
}

export function prvRenderRaceVerifyBar(h, Button, { race, isSandbox, verifyingKey, busy, isZh, onVerifyAll, onEmitCard }) {
  const readyCount = (race.candidates ?? []).filter(c => c.workspace_id && !c.removed).length;
  if (readyCount === 0) return null;
  const allKey = `all:${race.race_id}`;
  return h('span', { style: { display: 'inline-flex', gap: '4px', alignItems: 'center' } },
    isSandbox ? h(Button, {
      label: verifyingKey === allKey
        ? (isZh ? ':ro 校验中…' : 'Verifying…')
        : (isZh ? '✓ 全部 :ro 校验' : '✓ :ro Verify all'),
      small: true, variant: 'ghost', disabled: busy || Boolean(verifyingKey),
      onClick: () => onVerifyAll(race.race_id), testId: `race-verify-all-${race.race_id}`,
    }) : null,
    h(Button, {
      label: isZh ? '☀ 晨间决策卡' : '☀ Decision card',
      small: true, variant: 'ghost', disabled: busy || Boolean(verifyingKey),
      onClick: () => onEmitCard(race.race_id), testId: `race-decision-card-${race.race_id}`,
    }));
}
