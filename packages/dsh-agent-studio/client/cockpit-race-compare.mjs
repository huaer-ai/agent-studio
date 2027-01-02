// Wave Y1-2: Pro-Grade Multi-Agent Parallel Race Comparison Matrix & File-Synced Colored Diff Arena.
// Inlined into workspaces-tab.mjs via cockpit-race-drawer.mjs; top-level identifiers use `rc` / `RC_` prefix.

/** Split unified git diff text into per-file sections with +/- line counts. */
export function rcParseDiffByFile(rawDiff = '') {
  const files = new Map();
  const text = String(rawDiff || '');
  if (!text.trim()) return files;
  const lines = text.split('\n');
  let curPath = null;
  let buf = [];
  let adds = 0;
  let dels = 0;
  const flush = () => {
    if (!curPath) return;
    files.set(curPath, { path: curPath, lines: buf, adds, dels });
  };
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flush();
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      curPath = m ? m[2] : line.slice(11).trim();
      buf = [line];
      adds = 0;
      dels = 0;
      continue;
    }
    if (!curPath) {
      curPath = '(patch)';
      buf = [];
    }
    buf.push(line);
    if (line.startsWith('+') && !line.startsWith('+++')) adds += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) dels += 1;
  }
  flush();
  return files;
}

function rcLineKind(line) {
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git') || line.startsWith('index ')) return 'meta';
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'del';
  return 'ctx';
}

export function rcBuildJudgePrompt(race, candidates, isZh) {
  const rows = candidates.map(c => {
    const ds = c.diff_summary ?? {};
    const adds = ds.additions ?? ds.insertions ?? 0;
    const dels = ds.deletions ?? 0;
    const files = ds.total_files ?? ds.changed_files ?? ds.files?.length ?? 0;
    const cost = Number(c.usage_summary?.cost_usd ?? 0);
    const verdict = (c.verifier_result ?? c.verifier)?.verdict ? `verdict=${(c.verifier_result ?? c.verifier).verdict}` : 'unverified';
    return `- ${c.label} (${c.backend}): state=${c.state}, +${adds}/-${dels} across ${files} files, $${cost.toFixed(4)}, ${verdict}`;
  }).join('\n');
  return isZh
    ? `请对比以下并行竞速候选方案的改动质量、边界风险与 :ro 验证结论，推荐最稳妥的优胜方案或指出可融合之处：\n任务：${race.prompt}\n${rows}`
    : `Compare these parallel race candidates on code quality, edge-case safety, and :ro verification verdicts, and recommend the best winner (or hybrid):\nPrompt: ${race.prompt}\n${rows}`;
}

export function createRaceCompareArena({ React, Button, formatUsage, formatDuration, stateLabel }) {
  const h = React.createElement;
  const { useState } = React;

  return function RaceCompareArena({ t, race, diffByKey, isZh, onSendPrompt }) {
    const active = (race.candidates ?? []).filter(c => c.workspace_id && !c.removed);
    const [selectedFile, setSelectedFile] = useState('__all__');

    const parsedByCand = new Map();
    const allFileSet = new Set();
    for (const c of active) {
      const st = diffByKey[`${race.race_id}:${c.id}`];
      const map = rcParseDiffByFile(st?.diff || '');
      parsedByCand.set(c.id, map);
      for (const p of map.keys()) allFileSet.add(p);
    }
    const allFiles = [...allFileSet].sort();
    const activeFile = selectedFile !== '__all__' && allFileSet.has(selectedFile) ? selectedFile : '__all__';

    return h('div', { className: 'as-rc-wrap', 'data-testid': `race-compare-grid-${race.race_id}` },
      // Candidate Scorecard Matrix
      h('div', { className: 'as-row', style: { justifyContent: 'space-between', alignItems: 'center' } },
        h('strong', { style: { fontSize: '12px' } }, isZh ? '候选评分矩阵与文件同步对比' : 'Candidate Scorecard & File-Synced Diff Arena'),
        typeof onSendPrompt === 'function' ? h(Button, {
          label: isZh ? '请 Agent 综合评判' : 'Ask Agent to Judge',
          small: true, variant: 'ghost',
          onClick: () => onSendPrompt(rcBuildJudgePrompt(race, active, isZh), 'queue'),
          testId: `race-judge-${race.race_id}`,
        }) : null),

      h('div', { style: { overflowX: 'auto' } },
        h('table', { className: 'as-rc-table', 'data-testid': `race-scorecard-${race.race_id}` },
          h('thead', null,
            h('tr', null,
              h('th', null, isZh ? '候选' : 'Candidate'),
              h('th', null, isZh ? '状态' : 'State'),
              h('th', null, isZh ? '耗时' : 'Time'),
              h('th', null, isZh ? '费用' : 'Cost'),
              h('th', null, isZh ? '变更' : 'Diff'),
              h('th', null, ':ro'))),
          h('tbody', null,
            ...active.map(c => {
              const rec = race.recommended_candidate_id === c.id || race.adopted_candidate_id === c.id;
              const ds = c.diff_summary ?? {};
              const adds = ds.additions ?? ds.insertions ?? 0;
              const dels = ds.deletions ?? 0;
              const fCount = ds.total_files ?? ds.changed_files ?? ds.files?.length ?? parsedByCand.get(c.id)?.size ?? 0;
              const dur = formatDuration(c.started_at, c.finished_at, c.state, isZh) || '—';
              const usage = formatUsage(c.usage_summary) || '—';
              const vState = (c.verifier_result ?? c.verifier)?.verdict || '—';
              return h('tr', { key: `sc:${c.id}`, 'data-rec': rec ? 'true' : undefined },
                h('td', null, h('strong', null, `${rec ? '★ ' : ''}${c.label}`)),
                h('td', null, stateLabel(t, c.state, race.adopted_candidate_id === c.id)),
                h('td', { className: 'as-mono' }, dur),
                h('td', { className: 'as-mono' }, usage),
                h('td', { className: 'as-mono' },
                  h('span', { style: { color: 'var(--as-ok, #2e9d57)' } }, `+${adds}`), ' ',
                  h('span', { style: { color: 'var(--as-danger, #d6453d)' } }, `-${dels}`), ` (${fCount})`),
                h('td', null, vState));
            })))),

      // Cross-candidate touched files selector
      allFiles.length > 0 ? h('div', { className: 'as-rc-files', 'data-testid': `race-files-${race.race_id}` },
        h('button', {
          type: 'button', className: 'as-rc-file-btn', 'data-active': String(activeFile === '__all__'),
          onClick: () => setSelectedFile('__all__'), 'data-testid': `race-file-all-${race.race_id}`,
        }, isZh ? `全部文件 (${allFiles.length})` : `All files (${allFiles.length})`),
        ...allFiles.slice(0, 20).map(fp => {
          const hitCount = active.filter(c => parsedByCand.get(c.id)?.has(fp)).length;
          return h('button', {
            key: fp, type: 'button', className: 'as-rc-file-btn', 'data-active': String(activeFile === fp),
            title: fp, onClick: () => setSelectedFile(fp), 'data-testid': `race-file-${fp}`,
          }, `${fp.split('/').slice(-2).join('/')}${hitCount > 1 ? ` (${hitCount}/${active.length})` : ''}`);
        })) : null,

      // Side-by-side colored diff panes synchronized on selectedFile
      h('div', { className: 'as-rc-diff-grid' },
        ...active.map(c => {
          const st = diffByKey[`${race.race_id}:${c.id}`];
          const fmap = parsedByCand.get(c.id);
          const fileEntry = activeFile === '__all__' ? null : fmap?.get(activeFile);
          const lines = activeFile === '__all__'
            ? String(st?.diff || '').split('\n').slice(0, 240)
            : (fileEntry ? fileEntry.lines.slice(0, 240) : []);
          return h('div', { key: `cmp:${c.id}`, className: 'as-card', style: { padding: '7px', gap: '4px', minWidth: 0 } },
            h('div', { className: 'as-row', style: { justifyContent: 'space-between', fontSize: '11.5px' } },
              h('strong', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, c.label),
              fileEntry ? h('span', { className: 'as-mono' }, `+${fileEntry.adds} -${fileEntry.dels}`) : null),
            st?.loading ? h('div', { className: 'as-muted', style: { fontSize: '11.5px' } }, t.loading ?? 'Loading…')
              : st?.error ? h('div', { style: { color: 'var(--as-danger)', fontSize: '11.5px' } }, st.error)
                : lines.length === 0 || (lines.length === 1 && !lines[0])
                  ? h('div', { className: 'as-muted', style: { fontSize: '11.5px' } },
                      activeFile === '__all__'
                        ? (st?.status_lines?.join('\n') || (t.cockpitDiffEmpty ?? 'No diff yet.'))
                        : (isZh ? '该候选未修改此文件。' : 'Unchanged in this candidate.'))
                  : h('div', { className: 'as-rc-diff-box' },
                      ...lines.map((ln, idx) => h('div', { key: idx, className: 'as-rc-dl', 'data-k': rcLineKind(ln) }, ln || ' '))));
        })));
  };
}
