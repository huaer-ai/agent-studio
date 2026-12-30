// v2.3 Daily / Project / Model Cost & Usage Trend Dashboard + Soft Budget Alert Panel for RunsTab (P2-6B).
// Inlined into workspaces-tab.mjs via assets.mjs (`ran` / `RAN_` prefix).

function ranFmtUsd(v) {
  const n = Number(v) || 0;
  if (n <= 0) return '$0.00';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

function ranFmtCostCell(cost, tokens) {
  const c = Number(cost) || 0;
  if (c > 0) return ranFmtUsd(c);
  return '—';
}

function ranFmtTok(v) {
  const n = Number(v) || 0;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function createRunsAnalyticsPanel({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  return function RunsAnalyticsPanel({ t }) {
    const [days, setDays] = useState(14);
    const [chartMetric, setChartMetric] = useState('auto');
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(true);
    const [dailyInput, setDailyInput] = useState('');
    const [monthlyInput, setMonthlyInput] = useState('');
    const [hardDailyInput, setHardDailyInput] = useState('');
    const [hardMonthlyInput, setHardMonthlyInput] = useState('');
    const [enforceHard, setEnforceHard] = useState(false);
    const [saving, setSaving] = useState(false);
    const [notice, setNotice] = useState(null);
    const [error, setError] = useState(null);
    const aliveRef = useRef(true);
    const seqRef = useRef(0);
    const budgetInitRef = useRef(false);

    const loadAnalytics = async (nextDays = days, syncBudget = false) => {
      const seq = ++seqRef.current;
      setLoading(true);
      setError(null);
      try {
        const res = await call('usage.analytics', { days: nextDays });
        if (!aliveRef.current || seqRef.current !== seq) return;
        setData(res ?? null);
        if (syncBudget || !budgetInitRef.current) {
          budgetInitRef.current = true;
          setDailyInput(res?.budget?.daily_usd > 0 ? String(res.budget.daily_usd) : '');
          setMonthlyInput(res?.budget?.monthly_usd > 0 ? String(res.budget.monthly_usd) : '');
          setHardDailyInput(res?.budget?.hard_daily_usd > 0 ? String(res.budget.hard_daily_usd) : '');
          setHardMonthlyInput(res?.budget?.hard_monthly_usd > 0 ? String(res.budget.hard_monthly_usd) : '');
          setEnforceHard(Boolean(res?.budget?.enforce_hard_limit));
        }
      } catch (err) {
        if (aliveRef.current && seqRef.current === seq) setError(err);
      } finally {
        if (aliveRef.current && seqRef.current === seq) setLoading(false);
      }
    };

    useEffect(() => {
      aliveRef.current = true;
      void loadAnalytics(days, false);
      return () => { aliveRef.current = false; seqRef.current += 1; };
    }, [days]);

    const saveBudget = async ev => {
      ev?.preventDefault?.();
      if (saving) return;
      setSaving(true);
      setError(null);
      setNotice(null);
      try {
        const d = dailyInput.trim() ? Number(dailyInput.trim()) : 0;
        const m = monthlyInput.trim() ? Number(monthlyInput.trim()) : 0;
        const hd = hardDailyInput.trim() ? Number(hardDailyInput.trim()) : 0;
        const hm = hardMonthlyInput.trim() ? Number(hardMonthlyInput.trim()) : 0;
        await call('usage.budget.set', { daily_usd: d, monthly_usd: m, hard_daily_usd: hd, hard_monthly_usd: hm, enforce_hard_limit: enforceHard });
        if (!aliveRef.current) return;
        setNotice(t.analyticsBudgetSaved ?? 'Budget thresholds saved.');
        await loadAnalytics(days, true);
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setSaving(false);
      }
    };

    const sum = data?.summary ?? { total_runs: 0, completed_runs: 0, failed_runs: 0, success_rate_pct: 100, total_tokens: 0, total_cost_usd: 0, unpriced_tokens: 0, today_cost_usd: 0, month_cost_usd: 0 };
    const budget = data?.budget ?? { daily_usd: 0, monthly_usd: 0, daily_pct: 0, monthly_pct: 0, status: 'unset' };
    const daily = Array.isArray(data?.daily) ? data.daily : [];
    const byWs = Array.isArray(data?.by_workspace) ? data.by_workspace : [];
    const byProject = Array.isArray(data?.by_project) ? data.by_project : [];
    const byModel = Array.isArray(data?.by_model) ? data.by_model : [];
    const ledgerEntries = Object.entries(data?.ledger_by_source && typeof data.ledger_by_source === 'object' ? data.ledger_by_source : {});
    const hasAnyCost = daily.some(d => d.cost_usd > 0);
    const useCostBars = chartMetric === 'cost' ? true : chartMetric === 'runs' ? false : hasAnyCost;
    const maxMetric = useCostBars
      ? Math.max(0.0001, ...daily.map(d => Number(d.cost_usd) || 0))
      : Math.max(1, ...daily.map(d => Number(d.runs) || 0));
    const fmtDaysBtn = d => (t.analyticsDaysBtn ? t.analyticsDaysBtn(d) : `${d}d`);
    const fmtWindow = d => (t.analyticsWindow ? t.analyticsWindow(d) : `${d}d window`);
    const fmtRunsShort = n => (t.analyticsRunsShort ? t.analyticsRunsShort(n) : `${n}r`);
    const unpricedHint = t.analyticsUnpricedHint ?? 'Provider or subscription did not report USD pricing';

    return h('div', { className: 'as-section', 'data-testid': 'runs-analytics-panel' },
      h('div', { className: 'as-row', style: { justifyContent: 'space-between', gap: '8px' } },
        h('div', { className: 'as-seg' },
          ...[7, 14, 30].map(d => h(Button, {
            key: d, label: fmtDaysBtn(d), small: true, pressed: days === d,
            onClick: () => setDays(d), testId: `analytics-days-${d}`,
          }))),
        h(Button, {
          label: loading ? (t.loading ?? '…') : (t.refresh ?? 'Refresh'), small: true, variant: 'ghost',
          disabled: loading, onClick: () => void loadAnalytics(days), testId: 'analytics-refresh',
        })),

      error ? h(Problem, { t, error, className: 'as-note', testId: 'analytics-error' }) : null,
      notice ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', 'data-testid': 'analytics-notice' }, notice) : null,

      budget.circuit_tripped ? h('div', {
        className: 'as-note', 'data-tone': 'bad', role: 'alert', 'data-testid': 'analytics-circuit-tripped',
      }, t.analyticsCircuitTripped
        ? t.analyticsCircuitTripped(budget.circuit_period, ranFmtUsd(sum.today_cost_usd), ranFmtUsd(sum.month_cost_usd))
        : `Hard budget circuit-breaker active (${budget.circuit_period}): new agent dispatches are paused until limit is raised (Today ${ranFmtUsd(sum.today_cost_usd)} / Month ${ranFmtUsd(sum.month_cost_usd)}).`) : null,

      budget.status === 'over' || budget.status === 'warn' ? h('div', {
        className: 'as-note', 'data-tone': budget.status === 'over' ? 'bad' : 'warn', role: 'status', 'data-testid': 'analytics-budget-alert',
      }, budget.status === 'over'
        ? (t.analyticsBudgetOver ? t.analyticsBudgetOver(ranFmtUsd(sum.today_cost_usd), ranFmtUsd(sum.month_cost_usd)) : `Soft budget exceeded · Today ${ranFmtUsd(sum.today_cost_usd)} / Month ${ranFmtUsd(sum.month_cost_usd)}`)
        : (t.analyticsBudgetWarn ? t.analyticsBudgetWarn(Math.max(budget.daily_pct, budget.monthly_pct)) : `Approaching soft budget (${Math.max(budget.daily_pct, budget.monthly_pct)}% used).`)) : null,

      h('div', { className: 'as-kpi-grid', 'data-testid': 'analytics-kpis' },
        h('div', { className: 'as-kpi-card' },
          h('div', { className: 'as-muted', style: { fontSize: '11.5px' } }, t.analyticsRunsKpi ?? `Runs (${days}d)`),
          h('strong', { className: 'as-mono', style: { fontSize: '18px' } }, String(sum.total_runs)),
          h('div', { className: 'as-muted', style: { fontSize: '11px' } }, `${sum.completed_runs} ✓ · ${sum.failed_runs} ✕`)),
        h('div', { className: 'as-kpi-card' },
          h('div', { className: 'as-muted', style: { fontSize: '11.5px' } }, t.analyticsSuccessKpi ?? 'Success rate'),
          h('strong', { className: 'as-mono', style: { fontSize: '18px' } }, `${sum.success_rate_pct}%`),
          h('div', { className: 'as-muted', style: { fontSize: '11px' } }, t.analyticsFinishedRuns ?? 'completed runs')),
        h('div', { className: 'as-kpi-card' },
          h('div', { className: 'as-muted', style: { fontSize: '11.5px' } }, t.analyticsTokensKpi ?? 'Total tokens'),
          h('strong', { className: 'as-mono', style: { fontSize: '18px' } }, ranFmtTok(sum.total_tokens)),
          h('div', { className: 'as-muted', style: { fontSize: '11px' } }, fmtWindow(days))),
        h('div', { className: 'as-kpi-card', title: sum.unpriced_tokens > 0 ? unpricedHint : undefined },
          h('div', { className: 'as-muted', style: { fontSize: '11.5px' } }, t.analyticsCostKpi ?? 'Est. cost'),
          h('strong', { className: 'as-mono', style: { fontSize: '18px' } }, sum.total_cost_usd > 0 ? ranFmtUsd(sum.total_cost_usd) : (sum.total_tokens > 0 ? '—' : '$0.00')),
          h('div', { className: 'as-muted as-mono', style: { fontSize: '11px' } },
            sum.total_cost_usd === 0 && sum.total_tokens > 0
              ? (t.analyticsNoBillingShort ?? 'unpriced')
              : `${t.pjSpendMonth ?? 'Month'} ${ranFmtUsd(sum.month_cost_usd ?? sum.total_cost_usd)} · ${t.analyticsToday ?? 'Today'} ${ranFmtUsd(sum.today_cost_usd)}`))),

      h('div', { className: 'as-card' },
        h('div', { className: 'as-head' },
          h('strong', { className: 'as-grow' }, t.analyticsDailyTitle ?? 'Daily Activity & Cost Trend'),
          h('div', { className: 'as-seg', role: 'group', 'aria-label': 'Chart metric' },
            h(Button, { label: t.analyticsRunsPerDay ?? 'Runs / day', small: true, pressed: !useCostBars, onClick: () => setChartMetric('runs'), testId: 'analytics-metric-runs' }),
            h(Button, { label: t.analyticsUsdPerDay ?? 'USD / day', small: true, pressed: useCostBars, onClick: () => setChartMetric('cost'), testId: 'analytics-metric-cost' }))),
        h('div', { className: 'as-bar-chart', 'data-testid': 'usage-daily-chart' },
          ...daily.map(d => {
            const val = useCostBars ? (Number(d.cost_usd) || 0) : (Number(d.runs) || 0);
            const pct = val > 0 ? Math.max(8, Math.round((val / maxMetric) * 100)) : 3;
            return h('div', {
              key: d.date, className: 'as-bar-col',
              title: `${d.date}: ${fmtRunsShort(d.runs)}, ${ranFmtTok(d.tokens)} tok, ${ranFmtCostCell(d.cost_usd, d.tokens)}`,
            },
              h('div', { className: 'as-bar-fill', 'data-empty': String(val <= 0), 'data-warn': d.failed > 0 ? 'true' : undefined, style: { height: `${pct}%` } }),
              h('span', { className: 'as-bar-lbl as-mono' }, d.date.slice(8)));
          }))),

      h('div', { className: 'as-card' },
        h('form', { style: { display: 'flex', flexDirection: 'column', gap: '8px' }, onSubmit: saveBudget },
          h('div', { className: 'as-row', style: { gap: '8px', flexWrap: 'wrap' } },
            h('strong', { style: { fontSize: '12.5px' } }, t.analyticsBudgetTitle ?? 'Soft Budget Alert (USD)'),
            h('input', {
              className: 'as-input as-mono', type: 'number', step: '0.5', min: '0', style: { width: '165px' },
              value: dailyInput, placeholder: t.analyticsDailyLimitPh ?? 'Daily $ (0=off)',
              onChange: e => setDailyInput(e.target.value), 'data-testid': 'usage-budget-daily',
            }),
            h('input', {
              className: 'as-input as-mono', type: 'number', step: '1', min: '0', style: { width: '170px' },
              value: monthlyInput, placeholder: t.analyticsMonthlyLimitPh ?? 'Monthly $ (0=off)',
              onChange: e => setMonthlyInput(e.target.value), 'data-testid': 'usage-budget-monthly',
            }),
            h(Button, { label: saving ? (t.loading ?? '…') : (t.save ?? 'Save'), small: true, variant: 'primary', submit: true, disabled: saving, testId: 'usage-budget-save' })),
          h('div', { className: 'as-row', style: { gap: '8px', flexWrap: 'wrap' } },
            h('label', { className: 'as-row', style: { gap: '5px', fontSize: '12px', cursor: 'pointer' } },
              h('input', {
                type: 'checkbox', checked: enforceHard,
                onChange: e => setEnforceHard(Boolean(e.target.checked)), 'data-testid': 'usage-budget-enforce',
              }),
              h('span', null, t.analyticsEnforceHard ?? 'Hard circuit-breaker (auto-block dispatches)')),
            h('input', {
              className: 'as-input as-mono', type: 'number', step: '1', min: '0', style: { width: '165px' },
              value: hardDailyInput, placeholder: t.analyticsHardDailyPh ?? 'Hard daily $ (0=off)',
              onChange: e => setHardDailyInput(e.target.value), 'data-testid': 'usage-budget-hard-daily',
            }),
            h('input', {
              className: 'as-input as-mono', type: 'number', step: '5', min: '0', style: { width: '170px' },
              value: hardMonthlyInput, placeholder: t.analyticsHardMonthlyPh ?? 'Hard monthly $ (0=off)',
              onChange: e => setHardMonthlyInput(e.target.value), 'data-testid': 'usage-budget-hard-monthly',
            })))),

      h('div', { className: 'as-form-grid' },
        h('div', { className: 'as-card', 'data-testid': 'analytics-by-workspace' },
          h('strong', { style: { fontSize: '12.5px' } }, t.analyticsByProject ?? 'By Project / Workspace'),
          byWs.length === 0 ? h('div', { className: 'as-muted' }, t.noRuns ?? 'No runs recorded yet.')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '6px' } },
                ...byWs.map(w => h('div', { key: w.workspace_id, className: 'as-list-row', style: { fontSize: '12px', minHeight: '26px', flexWrap: 'nowrap', gap: '8px' } },
                  h('span', { className: 'as-name', style: { minWidth: 0, flex: '1 1 80px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: w.workspace_id }, w.name),
                  h('span', { className: 'as-muted as-mono', style: { whiteSpace: 'nowrap', flex: 'none' } }, `${fmtRunsShort(w.runs)} · ${ranFmtTok(w.tokens)}`),
                  h('strong', { className: `as-mono${w.cost_usd > 0 ? '' : ' as-muted'}`, style: { whiteSpace: 'nowrap', flex: 'none', textAlign: 'right', minWidth: '48px' }, title: w.cost_usd === 0 && w.tokens > 0 ? unpricedHint : undefined }, ranFmtCostCell(w.cost_usd, w.tokens)))))),
        h('div', { className: 'as-card', 'data-testid': 'analytics-by-model' },
          h('strong', { style: { fontSize: '12.5px' } }, t.analyticsByModel ?? 'By Backend / Model'),
          byModel.length === 0 ? h('div', { className: 'as-muted' }, t.noRuns ?? 'No runs recorded yet.')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '6px' } },
                ...byModel.map(m => h('div', { key: `${m.backend}:${m.model}`, className: 'as-list-row', style: { fontSize: '12px', minHeight: '26px', flexWrap: 'nowrap', gap: '8px' } },
                  h('span', { className: 'as-chip', style: { fontSize: '10px', padding: '0 5px', whiteSpace: 'nowrap', flex: 'none' } }, m.backend),
                  h('span', { className: 'as-name as-mono', style: { minWidth: 0, flex: '1 1 70px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: Array.isArray(m.routes) && m.routes.length > 0 ? m.routes.join(', ') : m.model }, m.model.split('/').pop()),
                  h('span', { className: 'as-muted as-mono', style: { whiteSpace: 'nowrap', flex: 'none' } }, `${fmtRunsShort(m.runs)} · ${ranFmtTok(m.tokens)}`),
                  h('strong', { className: `as-mono${m.cost_usd > 0 ? '' : ' as-muted'}`, style: { whiteSpace: 'nowrap', flex: 'none', textAlign: 'right', minWidth: '48px' }, title: m.cost_usd === 0 && m.tokens > 0 ? unpricedHint : undefined }, ranFmtCostCell(m.cost_usd, m.tokens)))))),
        h('div', { className: 'as-card', 'data-testid': 'analytics-by-project' },
          h('strong', { style: { fontSize: '12.5px' } }, t.analyticsByProjectsTitle ?? 'By Project'),
          byProject.length === 0 ? h('div', { className: 'as-muted', style: { marginTop: '4px', fontSize: '12px' } }, t.analyticsNoProjectsSpend ?? 'No project-attributed runs yet.')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '6px' } },
                ...byProject.map(p => h('div', { key: p.project_id, className: 'as-list-row', style: { fontSize: '12px', minHeight: '26px', flexWrap: 'nowrap', gap: '8px' } },
                  h('span', { className: 'as-name', style: { minWidth: 0, flex: '1 1 80px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: p.project_id }, p.name),
                  h('span', { className: 'as-muted as-mono', style: { whiteSpace: 'nowrap', flex: 'none' } }, `${fmtRunsShort(p.runs)} · ${ranFmtTok(p.tokens)}`),
                  h('strong', { className: `as-mono${p.cost_usd > 0 ? '' : ' as-muted'}`, style: { whiteSpace: 'nowrap', flex: 'none', textAlign: 'right', minWidth: '48px' } }, ranFmtCostCell(p.cost_usd, p.tokens)))))),
        h('div', { className: 'as-card', 'data-testid': 'analytics-ledger-sources' },
          h('strong', { style: { fontSize: '12.5px' } }, t.analyticsLedgerTitle ?? 'Full-Stack BudgetLedger (Month)'),
          h('div', { className: 'as-muted', style: { fontSize: '11px', marginTop: '2px' } }, t.analyticsLedgerHint ?? 'Includes central LLM, read-only triage, :ro Verifier, and remote runs.'),
          ledgerEntries.length === 0 ? h('div', { className: 'as-muted', style: { marginTop: '4px', fontSize: '12px' } }, t.analyticsLedgerEmpty ?? 'No central / triage / verifier ledger entries this month.')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '6px' } },
                ...ledgerEntries.map(([src, row]) => h('div', { key: src, className: 'as-list-row', style: { fontSize: '12px', minHeight: '26px', flexWrap: 'nowrap', gap: '8px' } },
                  h('span', { className: 'as-name', style: { minWidth: 0, flex: '1 1 80px' } }, t.analyticsSources?.[src] ?? src),
                  h('span', { className: 'as-muted as-mono', style: { whiteSpace: 'nowrap', flex: 'none' } }, `${row.count ?? 0}× · ${ranFmtTok(row.tokens)}`),
                  h('strong', { className: 'as-mono', style: { whiteSpace: 'nowrap', flex: 'none', textAlign: 'right', minWidth: '52px' } }, ranFmtUsd(row.cost_usd))))))),
      sum.unpriced_tokens > 0 ? h('div', { className: 'as-muted', style: { fontSize: '11.5px' }, 'data-testid': 'analytics-unpriced-legend' }, t.analyticsUnpricedLegend ?? '— indicates provider or subscription did not report USD billing.') : null);
  };
}
