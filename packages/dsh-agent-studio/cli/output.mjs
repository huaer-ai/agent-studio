// Only render known summaries as tables. Raw RPC, profile documents, detailed
// objects and other structured results keep their JSON representation.
const cell = value => String(value ?? '-').replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu,
  char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
const width = text => text.replace(/\p{Mark}/gu, '').replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu, 'xx').length;

const status = (state, code) => code ? `${state ?? '-'} (${code})` : state;

function table(headers, rows) {
  if (!rows.length) return '(no results)';
  const lines = [headers, ...rows.map(row => row.map(cell))];
  const widths = headers.map((_, i) => lines.reduce((max, row) => Math.max(max, width(row[i])), 0));
  return lines.map(row => row.map((text, i) => i === row.length - 1 ? text : text + ' '.repeat(widths[i] - width(text))).join('  ')).join('\n');
}

export function formatResult(argv, value, format) {
  const json = () => JSON.stringify(value, null, 2);
  if (format !== 'table') return json();
  switch (argv.slice(0, 2).join(' ')) {
    case 'status':
      return table(['VERSION', 'HOSTS', 'WORKSPACES', 'RUNS', 'OWNER'], [[value.version, value.hosts, value.workspaces, value.runs, value.principal_id]]);
    case 'host list':
      return table(['NAME', 'STATE', 'DAEMON', 'DOCKER', 'TAGS', 'HOST ID'], value.map(h => [
        h.name, status(h.state, h.error_code), h.daemon_online ? 'online' : 'offline',
        h.docker_ready ? (h.docker_rootless ? 'rootless' : 'ready') : 'no', h.tags?.join(', ') || '-', h.host_id,
      ]));
    case 'host bootstrap':
      return value.command ? `Run on the target host (single use, expires ${cell(value.expires_at)}):\n${cell(value.command)}` : json();
    case 'host profile': {
      const sync = value.host_sync?.hosts?.[0];
      // Keep the full failure or warnings, including the retry method, when sync is incomplete.
      if (!value.host_sync?.all_synced || sync?.warnings?.length) return json();
      return table(['HOST ID', 'PROFILE ID', 'SYNC'], [[value.host_id, value.profile_id ?? 'none', sync?.status]]);
    }
    case 'workspace list':
      return table(['NAME', 'KIND', 'STATE', 'CONNECTION', 'ROOT', 'HOST ID', 'WORKSPACE ID'], value.map(w => [
        w.name, w.kind, status(w.state, w.error_code), status(w.connection?.state, w.connection?.code), w.remote_root, w.host_id, w.workspace_id,
      ]));
    case 'profile list':
      return table(['NAME', 'HOSTS', 'UPDATED', 'PROFILE ID'], value.map(p => [p.name, p.hosts?.length, p.updated_at, p.profile_id]));
    case 'agent list':
      return table(['BACKEND', 'MODEL', 'STATE', 'APPROVAL', 'WORKSPACE ID', 'RUN ID'], value.runs.map(r => [
        r.backend, r.model, status(r.state, r.start_uncertain && 'start-uncertain'), r.pending_approval_id, r.environment_id, r.run_id,
      ]));
    default: return json();
  }
}
