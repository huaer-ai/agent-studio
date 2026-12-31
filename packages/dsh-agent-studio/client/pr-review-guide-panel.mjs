// Desktop Guided PR Review Tour panel (`pr.review_guide`, Wave M).
// Inlined into workspaces-tab.mjs via assets.mjs; top-level helpers use `prg` prefix.

function prgRiskTone(risk) {
  if (risk === 'high') return 'bad';
  if (risk === 'medium') return 'warn';
  return 'ok';
}

function prgRiskLabel(risk) {
  if (risk === 'high') return '高风险';
  if (risk === 'medium') return '中风险';
  return '低风险';
}

export function createPrReviewGuidePanel({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function PrReviewGuidePanel({ t, workspace, base = '', onSendPrompt }) {
    const [guide, setGuide] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);
    const [sentFeedback, setSentFeedback] = useState(null);
    const aliveRef = useRef(true);

    const load = async () => {
      if (!workspace?.workspace_id) return;
      setLoading(true);
      setError(null);
      try {
        const payload = { workspace_id: workspace.workspace_id };
        if (base) payload.base = base;
        const res = await call('pr.review_guide', payload);
        if (aliveRef.current) setGuide(res);
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setLoading(false);
      }
    };

    useEffect(() => {
      aliveRef.current = true;
      void load();
      return () => { aliveRef.current = false; };
    }, [workspace?.workspace_id, base]);

    const askAgentReviewChapter = async ch => {
      if (typeof onSendPrompt !== 'function') return;
      const files = (ch.files ?? []).slice(0, 12).map(f => `- ${f.path} (+${f.insertions}/-${f.deletions})`).join('\n');
      const prompt = `请按审阅导览重点审查章节「${ch.title}」（${prgRiskLabel(ch.risk)}）：\n${files}\n请逐文件检查潜在缺陷、安全边界与测试缺口。`;
      try {
        const res = await onSendPrompt(prompt, 'queue');
        if (aliveRef.current && res?.ok !== false) setSentFeedback(`已将章节「${ch.title}」发给 Agent 审查。`);
      } catch (err) {
        if (aliveRef.current) setError(err);
      }
    };

    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' }, 'data-testid': 'pr-review-guide-panel' },
      error ? h(Problem, { t, error, testId: 'pr-review-guide-error' }) : null,
      sentFeedback ? h('div', { className: 'as-note', 'data-tone': 'ok', style: { fontSize: '11.5px' } }, sentFeedback) : null,
      loading && !guide ? h('div', { className: 'as-muted', style: { fontSize: '12px' } }, t.loading ?? '正在生成审阅导览…') : null,
      guide ? h(React.Fragment, null,
        h('div', { className: 'as-chips' },
          h('span', { className: 'as-chip', 'data-tone': prgRiskTone(guide.risk_level), 'data-testid': 'pr-guide-risk' },
            `风险：${prgRiskLabel(guide.risk_level)}`),
          h('span', { className: 'as-chip as-mono' }, `预计 ${guide.estimated_minutes} 分钟`),
          h('span', { className: 'as-chip as-mono' }, `${guide.total_files} 文件 · +${guide.total_insertions}/-${guide.total_deletions}`),
          guide.branch ? h('span', { className: 'as-chip as-mono' }, `${guide.branch}${guide.base ? ` → ${guide.base}` : ''}`) : null,
          h('span', { className: 'as-grow' }),
          h(Button, { label: loading ? '…' : (t.refresh ?? '刷新'), small: true, variant: 'ghost', disabled: loading, onClick: load, testId: 'pr-guide-refresh' })),

        guide.checklist?.length > 0
          ? h('div', { className: 'as-branch-panel', style: { fontSize: '11.5px', display: 'flex', flexDirection: 'column', gap: '3px' } },
              h('strong', { style: { fontSize: '11.5px' } }, '审阅清单'),
              ...guide.checklist.map((item, idx) => h('div', { key: idx, className: 'as-muted' }, `• ${item}`)))
          : null,

        guide.chapters?.length === 0
          ? h('div', { className: 'as-muted', style: { fontSize: '12px' } }, '当前分支与工作区无待审变更。')
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '260px', overflowY: 'auto' } },
              ...(guide.chapters ?? []).map(ch => h('details', {
                key: ch.id, open: ch.risk === 'high' || guide.chapters.length <= 2,
                className: 'as-ri-tool', 'data-tone': prgRiskTone(ch.risk), 'data-testid': `pr-guide-chapter-${ch.id}`,
              },
                h('summary', { className: 'as-ri-tool-head' },
                  h('span', { className: 'as-chip', 'data-tone': prgRiskTone(ch.risk), style: { fontSize: '10.5px', padding: '0 6px' } }, prgRiskLabel(ch.risk)),
                  h('strong', null, `${ch.order}. ${ch.title}`),
                  h('span', { className: 'as-muted as-mono as-grow' }, `${ch.file_count} 文件 · +${ch.insertions}/-${ch.deletions}`),
                  onSendPrompt ? h(Button, {
                    label: '发给 Agent 审查', small: true, variant: 'ghost',
                    onClick: e => { e.preventDefault(); e.stopPropagation(); void askAgentReviewChapter(ch); },
                  }) : null),
                h('div', { className: 'as-muted', style: { fontSize: '11.5px', padding: '2px 8px 4px' } }, ch.summary),
                h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px', padding: '0 8px 6px' } },
                  ...(ch.files ?? []).map(f => h('div', { key: f.path, className: 'as-row', style: { fontSize: '11.5px', gap: '6px' } },
                    h('code', { className: 'as-mono as-grow', style: { wordBreak: 'break-all' } }, f.path),
                    h('span', { className: 'as-mono', style: { color: 'var(--as-ok)', flex: 'none' } }, `+${f.insertions}`),
                    h('span', { className: 'as-mono', style: { color: 'var(--as-danger)', flex: 'none' } }, `-${f.deletions}`),
                    f.hint ? h('span', { className: 'as-chip', 'data-tone': 'warn', style: { fontSize: '10px', padding: '0 5px' } }, f.hint) : null)))))))
        : null);
  };
}
