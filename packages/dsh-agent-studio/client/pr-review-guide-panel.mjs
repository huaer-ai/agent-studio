// Desktop Guided PR Review Tour panel (`pr.review_guide`, Wave M).
// Inlined into workspaces-tab.mjs via assets.mjs; top-level helpers use `prg` prefix.

function prgIsZh(t) {
  return typeof t?.refresh === 'string' && /[\u4e00-\u9fff]/.test(t.refresh);
}

function prgRiskTone(risk) {
  if (risk === 'high') return 'bad';
  if (risk === 'medium') return 'warn';
  return 'ok';
}

function prgRiskLabel(risk, zh) {
  if (risk === 'high') return zh ? '高风险' : 'High risk';
  if (risk === 'medium') return zh ? '中风险' : 'Medium risk';
  return zh ? '低风险' : 'Low risk';
}

export function createPrReviewGuidePanel({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function PrReviewGuidePanel({ t, workspace, base = '', onSendPrompt }) {
    const [guide, setGuide] = useState(null);
    const [loading, setLoading] = useState(true);
    const [semanticLoading, setSemanticLoading] = useState(false);
    const [error, setError] = useState(null);
    const [sentFeedback, setSentFeedback] = useState(null);
    const aliveRef = useRef(true);
    const loadSeqRef = useRef(0);
    const zh = prgIsZh(t);
    const tr = (z, e) => (zh ? z : e);

    const load = async (semantic = false) => {
      if (!workspace?.workspace_id) return;
      const seq = ++loadSeqRef.current;
      if (semantic) setSemanticLoading(true);
      else setLoading(true);
      setError(null);
      try {
        const payload = { workspace_id: workspace.workspace_id };
        if (base) payload.base = base;
        if (semantic) payload.semantic = true;
        const res = await call('pr.review_guide', payload);
        if (aliveRef.current && loadSeqRef.current === seq) setGuide(res);
      } catch (err) {
        if (aliveRef.current && loadSeqRef.current === seq) setError(err);
      } finally {
        if (aliveRef.current && loadSeqRef.current === seq) {
          setLoading(false);
          setSemanticLoading(false);
        }
      }
    };

    useEffect(() => {
      aliveRef.current = true;
      setGuide(null);
      void load(false);
      return () => { aliveRef.current = false; loadSeqRef.current += 1; };
    }, [workspace?.workspace_id, base]);

    const askAgentReviewChapter = async ch => {
      if (typeof onSendPrompt !== 'function') return;
      const files = (ch.files ?? []).slice(0, 12).map(f => `- ${f.path} (+${f.insertions}/-${f.deletions})`).join('\n');
      const prompt = zh
        ? `请按审阅导览重点审查章节「${ch.title}」（${prgRiskLabel(ch.risk, true)}）：\n${files}\n请逐文件检查潜在缺陷、安全边界与测试缺口。`
        : `Please review PR Guide chapter "${ch.title}" (${prgRiskLabel(ch.risk, false)}):\n${files}\nInspect each file for defects, security boundaries, and test gaps.`;
      try {
        const res = await onSendPrompt(prompt, 'queue');
        if (aliveRef.current && res?.ok !== false) {
          setSentFeedback(zh ? `已将章节「${ch.title}」发给 Agent 审查。` : `Sent chapter "${ch.title}" to Agent for review.`);
        }
      } catch (err) {
        if (aliveRef.current) setError(err);
      }
    };

    const busy = loading || semanticLoading;
    const isAi = guide?.semantic_mode === 'auxiliary' || guide?.semantic_mode === 'llm';

    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' }, 'data-testid': 'pr-review-guide-panel' },
      error ? h(Problem, { t, error, testId: 'pr-review-guide-error' }) : null,
      sentFeedback ? h('div', { className: 'as-note', 'data-tone': 'ok', style: { fontSize: '11.5px' } }, sentFeedback) : null,
      loading && !guide ? h('div', { className: 'as-muted', style: { fontSize: '12px' } }, t.loading ?? tr('正在生成审阅导览…', 'Generating review guide…')) : null,
      guide ? h(React.Fragment, null,
        h('div', { className: 'as-chips' },
          h('span', { className: 'as-chip', 'data-tone': prgRiskTone(guide.risk_level), 'data-testid': 'pr-guide-risk' },
            `${tr('风险：', 'Risk: ')}${prgRiskLabel(guide.risk_level, zh)}`),
          h('span', { className: 'as-chip as-mono' }, zh ? `预计 ${guide.estimated_minutes} 分钟` : `~${guide.estimated_minutes}m`),
          h('span', { className: 'as-chip as-mono' }, zh ? `${guide.total_files} 文件 · +${guide.total_insertions}/-${guide.total_deletions}` : `${guide.total_files} files · +${guide.total_insertions}/-${guide.total_deletions}`),
          guide.branch ? h('span', { className: 'as-chip as-mono' }, `${guide.branch}${guide.base ? ` → ${guide.base}` : ''}`) : null,
          isAi ? h('span', { className: 'as-chip', 'data-tone': 'ok', 'data-testid': 'pr-guide-semantic-badge' }, tr('AI 深度导览', 'AI Guide')) : null,
          h('span', { className: 'as-grow' }),
          h(Button, {
            label: semanticLoading ? '…' : (t.prGuideAiBtn ?? tr('AI 深度导览', 'AI Guide')),
            small: true, variant: isAi ? 'ghost' : 'primary', disabled: busy,
            onClick: () => void load(true), testId: 'pr-guide-semantic',
          }),
          h(Button, { label: loading ? '…' : (t.refresh ?? tr('刷新', 'Refresh')), small: true, variant: 'ghost', disabled: busy, onClick: () => void load(false), testId: 'pr-guide-refresh' })),

        guide.semantic_overview || (Array.isArray(guide.semantic_questions) && guide.semantic_questions.length > 0)
          ? h('div', { className: 'as-branch-panel', style: { fontSize: '11.5px', display: 'flex', flexDirection: 'column', gap: '4px' }, 'data-testid': 'pr-guide-semantic-box' },
              h('strong', { style: { fontSize: '11.5px' } }, tr('AI 架构导读与必审问题', 'AI Overview & Review Questions')),
              guide.semantic_overview ? h('div', { className: 'as-muted' }, guide.semantic_overview) : null,
              ...(guide.semantic_questions ?? []).map((q, idx) => h('div', { key: idx, className: 'as-muted' }, `? ${q}`)))
          : null,

        guide.checklist?.length > 0
          ? h('div', { className: 'as-branch-panel', style: { fontSize: '11.5px', display: 'flex', flexDirection: 'column', gap: '3px' } },
              h('strong', { style: { fontSize: '11.5px' } }, tr('审阅清单', 'Review Checklist')),
              ...guide.checklist.map((item, idx) => h('div', { key: idx, className: 'as-muted' }, `• ${item}`)))
          : null,

        guide.chapters?.length === 0
          ? h('div', { className: 'as-muted', style: { fontSize: '12px' } }, tr('当前分支与工作区无待审变更。', 'No pending changes on this branch or working tree.'))
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '260px', overflowY: 'auto' } },
              ...(guide.chapters ?? []).map(ch => h('details', {
                key: ch.id, open: ch.risk === 'high' || guide.chapters.length <= 2,
                className: 'as-ri-tool', 'data-tone': prgRiskTone(ch.risk), 'data-testid': `pr-guide-chapter-${ch.id}`,
              },
                h('summary', { className: 'as-ri-tool-head' },
                  h('span', { className: 'as-chip', 'data-tone': prgRiskTone(ch.risk), style: { fontSize: '10.5px', padding: '0 6px' } }, prgRiskLabel(ch.risk, zh)),
                  h('strong', null, `${ch.order}. ${ch.title}`),
                  h('span', { className: 'as-muted as-mono as-grow' }, zh ? `${ch.file_count} 文件 · +${ch.insertions}/-${ch.deletions}` : `${ch.file_count} files · +${ch.insertions}/-${ch.deletions}`),
                  onSendPrompt ? h(Button, {
                    label: tr('发给 Agent 审查', 'Review with Agent'), small: true, variant: 'ghost',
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
