// A profile write commits centrally even when some bound hosts cannot apply it.
// Show the last write's per-host report, not an inference from the host's online badge.
export function createHostSyncFeedback({ React, call, Button }) {
  const h = React.createElement;
  return function useHostSyncFeedback({ t, run, busy, onDone, hostName }) {
    const [report, setReport] = React.useState(null);
    const copy = t.profileSync;

    async function callWithFeedback(method, payload) {
      setReport(null);
      const result = await call(method, payload);
      const refresh = method === 'host.refresh';
      const quietWhenAllSynced = refresh || method === 'credential.set' || method === 'credential.unset';
      // Refreshing an unbound host or credential writes where all hosts synced omit host_sync.
      if (!quietWhenAllSynced || result?.host_sync) setReport({ hosts: result?.host_sync?.hosts, refresh });
    }

    function retry(entry) {
      return run(`profile-sync:${entry.host_id}`, async () => {
        const result = await call('daemon.sync_profile', { host_id: entry.host_id, reconnect: true });
        const next = result?.host_sync?.hosts?.find(host => host.host_id === entry.host_id);
        if (!next) throw new Error(copy.unreported);
        // The retry report only contains one host. Don't discard siblings or overwrite a newer save.
        setReport(current => current?.hosts?.includes(entry)
          ? { ...current, hosts: current.hosts.map(host => host === entry ? next : host) } : current);
        await onDone();
      });
    }

    if (!report) return { callWithFeedback, feedback: null };
    const { hosts } = report;
    const tone = !Array.isArray(hosts) ? 'warn' : hosts.some(host => host.status === 'failed') ? 'bad'
      : hosts.some(host => host.status !== 'synced') ? 'warn' : hosts.length ? 'ok' : undefined;
    const feedback = h('div', { className: 'as-note', 'data-tone': tone, role: 'status', 'data-testid': 'profile-sync-report' },
      h('div', { className: 'as-head' },
        h('strong', { className: 'as-grow' }, report.refresh ? copy.onRefresh : copy.centralSaved),
        h(Button, { label: '×', small: true, variant: 'ghost', title: t.close ?? 'Dismiss', ariaLabel: t.close ?? 'Dismiss', onClick: () => setReport(null), testId: 'profile-sync-dismiss' })),
      !Array.isArray(hosts) ? h('div', null, copy.unreported) : !hosts.length ? h('div', null, copy.noHosts) : hosts.map(entry => {
        const { host_id, status, reason, phase, code, message } = entry;
        const detail = [...new Set([reason, phase, code, message].filter(Boolean))].join(' · ');
        const retryable = entry.retryable && entry.retry_method === 'daemon.sync_profile' && status !== 'synced';
        return h('div', { key: host_id, 'data-testid': 'profile-sync-host', 'data-host-id': host_id, 'data-status': status },
          h('div', { className: 'as-head' },
            h('span', null, `${hostName(host_id) || host_id}: ${copy.status[status] ?? copy.unreported}`),
            retryable ? h(Button, { label: copy.retry, small: true, disabled: busy !== null, onClick: () => retry(entry), testId: 'profile-sync-retry' }) : null),
          reason && copy.reasons[reason] ? h('div', null, copy.reasons[reason]) : null,
          detail ? h('div', { className: 'as-mono' }, detail) : null);
      }));
    return { callWithFeedback, feedback };
  };
}
