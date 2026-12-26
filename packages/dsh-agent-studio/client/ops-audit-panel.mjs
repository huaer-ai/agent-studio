// v3.5 Control Plane Operations Panel: Principal-Scoped Audit Log Query/Export & Managed SQLite Backups.
// Inlined into hosts-tab.mjs via assets.mjs (`ops` / `OPS_` prefix).
const OPS_OK_OUTCOMES = new Set([
  'done', 'ok', 'verified', 'connected', 'rebuilt', 'started', 'synced', 'created', 'updated', 'removed',
  'chosen', 'integrated', 'active', 'cloned', 'closed', 'configured', 'dispatched', 'enabled', 'pass',
  'pulled', 'ready', 'saved', 'stage', 'steered', 'orchestrator', 'running', 'creating',
]);
const OPS_BAD_OUTCOMES = new Set(['failed', 'error', 'denied', 'rejected', 'blocked', 'corrupt']);

function opsCsvCell(raw) {
  let s = String(raw ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/** Format audit events as RFC-4180 CSV with spreadsheet formula-injection neutralization. */
export function opsFormatAuditCsv(events) {
  const header = ['event_id', 'created_at', 'action', 'resource_id', 'outcome', 'details_json'];
  const lines = [header.join(',')];
  for (const ev of (Array.isArray(events) ? events : [])) {
    lines.push([
      opsCsvCell(ev?.event_id),
      opsCsvCell(ev?.created_at),
      opsCsvCell(ev?.action),
      opsCsvCell(ev?.resource_id),
      opsCsvCell(ev?.outcome),
      opsCsvCell(JSON.stringify(ev?.details ?? {})),
    ].join(','));
  }
  return `${lines.join('\n')}\n`;
}

function opsTriggerDownload(filename, content, mimeType) {
  if (typeof globalThis.Blob !== 'function' || typeof globalThis.URL?.createObjectURL !== 'function' || !globalThis.document) return false;
  const blob = new globalThis.Blob([content], { type: mimeType });
  const url = globalThis.URL.createObjectURL(blob);
  const a = globalThis.document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  globalThis.document.body?.appendChild?.(a);
  a.click();
  a.remove();
  setTimeout(() => globalThis.URL.revokeObjectURL(url), 1000);
  return true;
}

function opsFormatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function opsFormatTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
}

export function opsOutcomeTone(outcome) {
  const k = String(outcome ?? '').toLowerCase();
  if (OPS_BAD_OUTCOMES.has(k)) return 'bad';
  if (OPS_OK_OUTCOMES.has(k)) return 'ok';
  return 'warn';
}

export function createOpsAuditPanel({ React, call, Button }) {
  const h = React.createElement;
  const { useState, useEffect = () => {}, useRef = init => ({ current: init }) } = React;

  return function OpsAuditPanel({ t }) {
    const [openTab, setOpenTab] = useState(null); // null | 'audit' | 'backups'
    const [auditData, setAuditData] = useState({ events: [], has_more: false, next_before_created_at: null, total_count: 0, facets: { actions: [], outcomes: [] } });
    const [auditLoading, setAuditLoading] = useState(false);
    const [actionFilter, setActionFilter] = useState('');
    const [outcomeFilter, setOutcomeFilter] = useState('');
    const [queryText, setQueryText] = useState('');
    const [backupsData, setBackupsData] = useState(null);
    const [backupsLoading, setBackupsLoading] = useState(false);
    const [backupLabel, setBackupLabel] = useState('');
    const [schedEnabled, setSchedEnabled] = useState(false);
    const [schedHours, setSchedHours] = useState(24);
    const [schedKeep, setSchedKeep] = useState(15);
    const [busy, setBusy] = useState(null);
    const [confirmRemoveId, setConfirmRemoveId] = useState(null);
    const [notice, setNotice] = useState(null);
    const [error, setError] = useState(null);
    const aliveRef = useRef(true);
    const auditSeqRef = useRef(0);
    useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false; auditSeqRef.current += 1; }; }, []);

    const loadAudit = async ({ append = false, before = null, action = actionFilter, outcome = outcomeFilter, query = queryText } = {}) => {
      const seq = ++auditSeqRef.current;
      setAuditLoading(true);
      setError(null);
      try {
        const res = await call('audit.list', {
          limit: 40,
          ...(action ? { action } : {}),
          ...(outcome ? { outcome } : {}),
          ...(query.trim() ? { query: query.trim() } : {}),
          ...(before ? { before_created_at: before } : {}),
        });
        if (!aliveRef.current || auditSeqRef.current !== seq || !res) return;
        setAuditData(prev => ({
          events: append ? [...prev.events, ...(res.events ?? [])] : (res.events ?? []),
          has_more: Boolean(res.has_more),
          next_before_created_at: res.next_before_created_at ?? null,
          total_count: res.total_count ?? prev.total_count,
          facets: res.facets ?? prev.facets,
        }));
      } catch (err) {
        if (aliveRef.current && auditSeqRef.current === seq) setError(err?.message || err?.code || String(err));
      } finally {
        if (aliveRef.current && auditSeqRef.current === seq) setAuditLoading(false);
      }
    };

    const loadBackups = async () => {
      setBackupsLoading(true);
      setError(null);
      try {
        const res = await call('state.backup.list', {});
        if (aliveRef.current && res) {
          setBackupsData(res);
          if (res.schedule) {
            setSchedEnabled(Boolean(res.schedule.enabled));
            setSchedHours(Number(res.schedule.interval_hours) || 24);
            setSchedKeep(Number(res.schedule.keep) || 15);
          }
        }
      } catch (err) {
        if (aliveRef.current) setError(err?.message || err?.code || String(err));
      } finally {
        if (aliveRef.current) setBackupsLoading(false);
      }
    };

    const saveSchedule = async ev => {
      ev?.preventDefault?.();
      if (busy) return;
      setBusy('backup-schedule');
      setNotice(null);
      setError(null);
      try {
        const res = await call('state.backup.schedule.set', {
          enabled: Boolean(schedEnabled),
          interval_hours: Number(schedHours) || 24,
          keep: Number(schedKeep) || 15,
        });
        if (!aliveRef.current) return;
        const sc = res?.schedule;
        setBackupsData(prev => ({ ...(prev ?? {}), schedule: sc ?? prev?.schedule }));
        setNotice({
          tone: 'ok',
          text: sc?.enabled
            ? (t.opsBackupSchedSavedOn ? t.opsBackupSchedSavedOn(sc.interval_hours, sc.keep) : `Auto-backup enabled every ${sc.interval_hours}h (keep ${sc.keep}).`)
            : (t.opsBackupSchedSavedOff ?? 'Scheduled auto-backup disabled.'),
        });
      } catch (err) {
        if (aliveRef.current) setError(err?.message || err?.code || String(err));
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    const openSection = tab => {
      const next = openTab === tab ? null : tab;
      setOpenTab(next);
      setNotice(null);
      setError(null);
      if (next === 'audit') void loadAudit();
      if (next === 'backups') void loadBackups();
    };

    const runBackupNow = async ev => {
      ev?.preventDefault?.();
      if (busy) return;
      setBusy('backup-run');
      setNotice(null);
      setError(null);
      try {
        const res = await call('state.backup.run', { ...(backupLabel.trim() ? { label: backupLabel.trim() } : {}) });
        if (!aliveRef.current) return;
        setBackupLabel('');
        setBackupsData(prev => ({ ...(prev ?? {}), backups: res?.backups ?? prev?.backups ?? [] }));
        const b = res?.backup;
        setNotice({
          tone: 'ok',
          text: t.opsBackupCreated
            ? t.opsBackupCreated(b?.backup_id ?? 'snapshot', b?.sha256_short ?? '', opsFormatBytes(b?.size_bytes ?? 0))
            : `Verified SQLite backup ${b?.backup_id ?? ''} (${b?.sha256_short ?? ''}, ${opsFormatBytes(b?.size_bytes ?? 0)}).`,
        });
      } catch (err) {
        if (aliveRef.current) setError(err?.message || err?.code || String(err));
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    const verifyOne = async backupId => {
      if (busy) return;
      setBusy(`verify:${backupId}`);
      setNotice(null);
      setError(null);
      try {
        const res = await call('state.backup.verify', { backup_id: backupId });
        if (!aliveRef.current) return;
        const rows = res?.rows ?? {};
        setNotice({
          tone: 'ok',
          text: t.opsBackupVerified
            ? t.opsBackupVerified(backupId, res?.schema_version ?? 0, rows.hosts ?? 0, rows.workspaces ?? 0, rows.audit_events ?? 0)
            : `Backup ${backupId} passed integrity + FK + migration probe (schema v${res?.schema_version}, ${rows.hosts ?? 0} hosts, ${rows.workspaces ?? 0} workspaces, ${rows.audit_events ?? 0} audit rows).`,
        });
      } catch (err) {
        if (aliveRef.current) setError(err?.message || err?.code || String(err));
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    const removeOne = async backupId => {
      if (busy) return;
      setConfirmRemoveId(null);
      setBusy(`remove:${backupId}`);
      setNotice(null);
      setError(null);
      try {
        const res = await call('state.backup.remove', { backup_id: backupId });
        if (!aliveRef.current) return;
        setBackupsData(prev => ({ ...(prev ?? {}), backups: res?.backups ?? [] }));
        setNotice({ tone: 'ok', text: t.opsBackupRemoved ? t.opsBackupRemoved(backupId) : `Removed backup ${backupId}.` });
      } catch (err) {
        if (aliveRef.current) setError(err?.message || err?.code || String(err));
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    const exportAudit = format => {
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      if (format === 'csv') {
        opsTriggerDownload(`agent-studio-audit-${stamp}.csv`, opsFormatAuditCsv(auditData.events), 'text/csv;charset=utf-8');
      } else {
        opsTriggerDownload(`agent-studio-audit-${stamp}.json`, `${JSON.stringify(auditData.events, null, 2)}\n`, 'application/json;charset=utf-8');
      }
      setNotice({ tone: 'ok', text: t.opsAuditExported ? t.opsAuditExported(auditData.events.length, format.toUpperCase()) : `Exported ${auditData.events.length} audit events as ${format.toUpperCase()}.` });
    };

    const hasAuditFilter = Boolean(actionFilter || outcomeFilter || queryText.trim());
    const clearAuditFilters = () => {
      setActionFilter('');
      setOutcomeFilter('');
      setQueryText('');
      void loadAudit({ action: '', outcome: '', query: '' });
    };

    const backups = backupsData?.backups ?? [];
    const actions = auditData.facets?.actions ?? [];
    const outcomes = auditData.facets?.outcomes ?? [];

    return h('div', { className: 'as-card', style: { minWidth: 0 }, 'data-testid': 'ops-audit-panel' },
      h('div', { className: 'as-head', style: { flexWrap: 'wrap', gap: '8px', minWidth: 0 } },
        h('span', { className: 'as-title' }, `🛡️ ${t.opsPanelTitle ?? 'Control Plane Operations'}`),
        h('span', { className: 'as-muted', style: { fontSize: '12px', flex: '1 1 180px', minWidth: 0 } }, t.opsPanelHint ?? 'Principal-scoped audit trail and verified online SQLite backups.'),
        h('div', { className: 'as-actions', style: { flexWrap: 'wrap' } },
          h(Button, {
            label: `📜 ${t.opsTabAudit ?? 'Audit Log'}${auditData.total_count > 0 ? ` (${auditData.total_count})` : ''}`,
            small: true, pressed: openTab === 'audit', onClick: () => openSection('audit'), testId: 'ops-tab-audit',
          }),
          h(Button, {
            label: `💾 ${t.opsTabBackups ?? 'SQLite Backups'}${backups.length > 0 ? ` (${backups.length})` : ''}`,
            small: true, pressed: openTab === 'backups', onClick: () => openSection('backups'), testId: 'ops-tab-backups',
          }))),

      error ? h('div', { className: 'as-note', 'data-tone': 'bad', role: 'alert', style: { display: 'flex', alignItems: 'center', gap: '8px' }, 'data-testid': 'ops-error' },
        h('span', { className: 'as-grow' }, error),
        h(Button, { label: '×', small: true, variant: 'ghost', title: t.close ?? 'Dismiss', ariaLabel: t.close ?? 'Dismiss', onClick: () => setError(null), testId: 'ops-error-dismiss' })) : null,
      notice ? h('div', { className: 'as-note', 'data-tone': notice.tone || 'ok', role: 'status', style: { display: 'flex', alignItems: 'center', gap: '8px' }, 'data-testid': 'ops-notice' },
        h('span', { className: 'as-grow' }, notice.text),
        h(Button, { label: '×', small: true, variant: 'ghost', title: t.close ?? 'Dismiss', ariaLabel: t.close ?? 'Dismiss', onClick: () => setNotice(null), testId: 'ops-notice-dismiss' })) : null,

      openTab === 'audit' ? h('div', { className: 'as-section', style: { gap: '8px', marginTop: '6px' }, 'data-testid': 'ops-audit-view' },
        h('form', {
          className: 'as-actions',
          onSubmit: ev => { ev.preventDefault(); void loadAudit(); },
        },
          h('select', {
            className: 'as-input', style: { maxWidth: '200px' }, value: actionFilter, 'aria-label': t.opsFilterAction ?? 'Action', 'data-testid': 'ops-audit-action',
            onChange: ev => { const v = ev.target.value; setActionFilter(v); void loadAudit({ action: v }); },
          },
            h('option', { value: '' }, t.opsAllActions ?? 'All actions'),
            ...actions.map(a => h('option', { key: a, value: a }, a))),
          h('select', {
            className: 'as-input', style: { maxWidth: '140px' }, value: outcomeFilter, 'aria-label': t.opsFilterOutcome ?? 'Outcome', 'data-testid': 'ops-audit-outcome',
            onChange: ev => { const v = ev.target.value; setOutcomeFilter(v); void loadAudit({ outcome: v }); },
          },
            h('option', { value: '' }, t.opsAllOutcomes ?? 'All outcomes'),
            ...outcomes.map(o => h('option', { key: o, value: o }, o))),
          h('input', {
            className: 'as-input as-grow', style: { minWidth: '160px' }, value: queryText,
            'aria-label': t.opsAuditSearchPlaceholder ?? 'Search audit log',
            placeholder: t.opsAuditSearchPlaceholder ?? 'Search resource, action, details…',
            onChange: ev => setQueryText(ev.target.value),
            onKeyDown: ev => { if (ev.key === 'Escape' && queryText) { ev.preventDefault(); setQueryText(''); void loadAudit({ query: '' }); } },
            'data-testid': 'ops-audit-query',
          }),
          h(Button, { label: auditLoading ? '…' : (t.refresh ?? 'Refresh'), small: true, submit: true, disabled: auditLoading, testId: 'ops-audit-refresh' }),
          hasAuditFilter ? h(Button, { label: t.opsAuditClearFilters ?? 'Clear', small: true, variant: 'ghost', disabled: auditLoading, onClick: clearAuditFilters, testId: 'ops-audit-clear' }) : null,
          h(Button, { label: '⬇ JSON', small: true, variant: 'ghost', disabled: auditData.events.length === 0, onClick: () => exportAudit('json'), testId: 'ops-audit-export-json' }),
          h(Button, { label: '⬇ CSV', small: true, variant: 'ghost', disabled: auditData.events.length === 0, onClick: () => exportAudit('csv'), testId: 'ops-audit-export-csv' })),

        auditData.events.length === 0 && !auditLoading
          ? h('div', { className: 'as-muted', 'data-testid': 'ops-audit-empty' }, t.opsAuditEmpty ?? 'No matching audit events.')
          : h('div', { className: 'as-scroll', style: { maxHeight: '340px' }, 'data-testid': 'ops-audit-list' },
              ...auditData.events.map(ev => {
                const hasDetails = ev.details && Object.keys(ev.details).length > 0;
                return h('div', { key: ev.event_id, className: 'as-list-row', style: { alignItems: 'flex-start', gap: '8px', flexWrap: 'wrap', padding: '6px 10px', flex: 'none' }, 'data-testid': 'ops-audit-row' },
                  h('span', { className: 'as-muted as-mono', style: { fontSize: '11px', flex: 'none' } }, opsFormatTime(ev.created_at)),
                  h('span', { className: 'as-chip as-mono' }, ev.action),
                  h('span', { className: 'as-chip', 'data-tone': opsOutcomeTone(ev.outcome) }, ev.outcome),
                  h('span', { className: 'as-mono as-grow', style: { fontSize: '11.5px', wordBreak: 'break-all', minWidth: '140px' } }, ev.resource_id),
                  hasDetails ? h('details', { style: { width: '100%' } },
                    h('summary', { className: 'as-muted', style: { fontSize: '11px', cursor: 'pointer' } }, t.details ?? 'Details'),
                    h('pre', { className: 'as-mono', style: { fontSize: '11px', margin: '6px 0 2px', padding: '6px 8px', borderRadius: '6px', background: 'var(--as-layer)', border: '1px solid var(--as-soft)', maxHeight: '220px', overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, JSON.stringify(ev.details, null, 2))) : null);
              })),

        auditData.has_more ? h('div', { className: 'as-actions' },
          h(Button, {
            label: auditLoading ? (t.loading ?? 'Loading…') : (t.opsAuditLoadMore ?? 'Load older events'),
            small: true, disabled: auditLoading,
            onClick: () => void loadAudit({ append: true, before: auditData.next_before_created_at }),
            testId: 'ops-audit-load-more',
          })) : null) : null,

      openTab === 'backups' ? h('div', { className: 'as-section', style: { gap: '8px', marginTop: '6px' }, 'data-testid': 'ops-backups-view' },
        h('form', { className: 'as-list-row', style: { flexWrap: 'wrap', gap: '8px', padding: '6px 8px', borderRadius: '8px', background: 'var(--as-layer)' }, onSubmit: saveSchedule, 'data-testid': 'ops-backup-schedule-form' },
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', fontWeight: 550, cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: schedEnabled, disabled: Boolean(busy), onChange: e => setSchedEnabled(e.target.checked), 'data-testid': 'ops-backup-sched-enabled' }),
            t.opsBackupSchedLabel ?? 'Auto Backup'),
          h('select', {
            className: 'as-input', style: { width: 'auto', minWidth: '105px' }, value: String(schedHours), disabled: Boolean(busy),
            'aria-label': t.opsBackupSchedFreq ?? 'Interval', 'data-testid': 'ops-backup-sched-interval',
            onChange: e => setSchedHours(Number(e.target.value)),
          },
            h('option', { value: '6' }, t.opsBackupEvery6h ?? 'Every 6h'),
            h('option', { value: '12' }, t.opsBackupEvery12h ?? 'Every 12h'),
            h('option', { value: '24' }, t.opsBackupDaily ?? 'Daily (24h)'),
            h('option', { value: '168' }, t.opsBackupWeekly ?? 'Weekly (7d)')),
          h('select', {
            className: 'as-input', style: { width: 'auto', minWidth: '92px' }, value: String(schedKeep), disabled: Boolean(busy),
            'aria-label': t.opsBackupSchedKeep ?? 'Retention', 'data-testid': 'ops-backup-sched-keep',
            onChange: e => setSchedKeep(Number(e.target.value)),
          },
            h('option', { value: '7' }, t.opsBackupKeepN ? t.opsBackupKeepN(7) : 'Keep 7'),
            h('option', { value: '15' }, t.opsBackupKeepN ? t.opsBackupKeepN(15) : 'Keep 15'),
            h('option', { value: '30' }, t.opsBackupKeepN ? t.opsBackupKeepN(30) : 'Keep 30')),
          h(Button, { label: busy === 'backup-schedule' ? '…' : (t.save ?? 'Save'), small: true, submit: true, disabled: Boolean(busy), testId: 'ops-backup-sched-save' }),
          backupsData?.schedule?.enabled && backupsData?.schedule?.next_run_at
            ? h('span', { className: 'as-chip as-mono', 'data-tone': backupsData.schedule.last_status === 'failed' ? 'bad' : 'ok', 'data-testid': 'ops-backup-sched-status' },
                `${t.opsBackupNextRun ?? 'Next'}: ${opsFormatTime(backupsData.schedule.next_run_at)}`)
            : h('span', { className: 'as-muted', style: { fontSize: '11.5px' }, 'data-testid': 'ops-backup-sched-status' }, t.opsBackupSchedOffHint ?? 'Scheduled backup is off')),

        h('form', { className: 'as-actions', onSubmit: runBackupNow },
          h('input', {
            className: 'as-input as-mono', style: { maxWidth: '220px' }, value: backupLabel, disabled: Boolean(busy),
            'aria-label': t.opsBackupLabelPlaceholder ?? 'Backup label',
            placeholder: t.opsBackupLabelPlaceholder ?? 'Optional tag (e.g. pre-upgrade)',
            onChange: ev => setBackupLabel(ev.target.value), 'data-testid': 'ops-backup-label',
          }),
          h(Button, {
            label: busy === 'backup-run' ? (t.loading ?? 'Backing up…') : `💾 ${t.opsBackupRunBtn ?? 'Backup & Verify Now'}`,
            small: true, variant: 'primary', submit: true, disabled: Boolean(busy), testId: 'ops-backup-run',
          }),
          h(Button, { label: backupsLoading ? '…' : (t.refresh ?? 'Refresh'), small: true, variant: 'ghost', disabled: backupsLoading, onClick: () => void loadBackups(), testId: 'ops-backup-refresh' })),

        backupsData ? h('div', { className: 'as-muted as-mono', style: { fontSize: '11.5px' }, 'data-testid': 'ops-backup-meta' },
          `Schema v${backupsData.schema_version} · ${backupsData.backups_dir} · ${t.opsBackupRestoreHint ?? 'Restore offline: agent-studio state restore --from <dir>'}`) : null,

        backups.length === 0 && !backupsLoading
          ? h('div', { className: 'as-muted', 'data-testid': 'ops-backup-empty' }, t.opsBackupEmpty ?? 'No managed SQLite backups yet. Click Backup & Verify Now to take an online WAL-safe snapshot.')
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' }, 'data-testid': 'ops-backup-list' },
              ...backups.map(b => {
                const counts = t.opsBackupRowCounts
                  ? t.opsBackupRowCounts(b.rows?.hosts ?? 0, b.rows?.workspaces ?? 0, b.rows?.environment_profiles ?? 0, b.rows?.audit_events ?? 0)
                  : `${b.rows?.hosts ?? 0} hosts · ${b.rows?.workspaces ?? 0} workspaces · ${b.rows?.environment_profiles ?? 0} profiles · ${b.rows?.audit_events ?? 0} audit`;
                const confirming = confirmRemoveId === b.backup_id;
                return h('div', { key: b.backup_id, className: 'as-list-row', style: { flexWrap: 'wrap', gap: '6px' }, 'data-testid': 'ops-backup-row' },
                  h('span', { className: 'as-mono', style: { fontWeight: 600, fontSize: '12px' } }, b.backup_id),
                  h('span', { className: 'as-chip as-mono', 'data-tone': 'ok' }, `v${b.schema_version} · ${opsFormatBytes(b.size_bytes)}`),
                  b.sha256_short ? h('span', { className: 'as-chip as-mono', title: 'SHA-256' }, b.sha256_short) : null,
                  h('span', { className: 'as-muted as-grow', style: { fontSize: '11.5px' }, 'data-testid': `ops-backup-counts-${b.backup_id}` },
                    `${opsFormatTime(b.created_at)} · ${counts}`),
                  h('div', { className: 'as-actions' },
                    h(Button, {
                      label: busy === `verify:${b.backup_id}` ? '…' : `✓ ${t.opsBackupVerifyBtn ?? 'Verify'}`,
                      small: true, disabled: Boolean(busy), onClick: () => void verifyOne(b.backup_id), testId: `ops-backup-verify-${b.backup_id}`,
                    }),
                    !confirming
                      ? h(Button, {
                          label: t.remove ?? 'Remove', small: true, danger: true, disabled: Boolean(busy),
                          onClick: () => setConfirmRemoveId(b.backup_id), testId: `ops-backup-remove-${b.backup_id}`,
                        })
                      : h(React.Fragment, null,
                          h(Button, {
                            label: t.opsBackupConfirmBtn ?? 'Confirm remove', small: true, danger: true, disabled: Boolean(busy),
                            onClick: () => void removeOne(b.backup_id), testId: `ops-backup-remove-confirm-${b.backup_id}`,
                          }),
                          h(Button, {
                            label: t.cancel ?? 'Cancel', small: true, variant: 'ghost', disabled: Boolean(busy),
                            onClick: () => setConfirmRemoveId(null), testId: `ops-backup-remove-cancel-${b.backup_id}`,
                          }))));
              }))) : null);
  };
}
