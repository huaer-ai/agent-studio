// CLI-only conveniences. Resolve against owner-scoped lists, never by retrying a
// failed mutation. One invocation (including every file chunk) pins the same IDs.
import { ClientError } from './client.mjs';
import { UsageError } from './args.mjs';

const prefix = { host: 'host-', profile: 'profile-', workspace: 'ws-', project: 'proj-' };
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const keys = { host_id: 'host', target_host_id: 'host', profile_id: 'profile', workspace_id: 'workspace', environment_id: 'workspace', target_env_id: 'workspace', project_id: 'project' };
const pathKey = path => path.replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/';

export function resolveTargets(call) {
  const lists = new Map();
  async function list(kind) {
    if (!lists.has(kind)) {
      // A failed or partially created workspace can share a name with a ready one.
      const params = kind === 'workspace' ? { include_failed: true } : {};
      const raw = await call(`${kind}.list`, params);
      const rows = kind === 'project' && raw && !Array.isArray(raw) ? raw.projects : raw;
      const fields = kind === 'workspace' ? ['workspace_id', 'name', 'host_id', 'remote_root'] : [`${kind}_id`, 'name'];
      if (!Array.isArray(rows) || rows.some(row => fields.some(key => typeof row?.[key] !== 'string' || !row[key]))) {
        throw new ClientError('invalid-response', `Cannot resolve targets: invalid ${kind}.list result`);
      }
      lists.set(kind, rows);
    }
    return lists.get(kind);
  }

  async function resolve(kind, value) {
    if (typeof value !== 'string' || !value.trim()) throw new UsageError(`a ${kind} name or ID is required`);
    // Reserve full IDs even after removal. Never retarget an old ID at a namesake.
    if (value.startsWith(prefix[kind]) && uuid.test(value.slice(prefix[kind].length))) return value;
    const id = `${kind}_id`;
    const location = kind === 'workspace' && /^([^:/]+):(\/.*)$/.exec(value);
    let matches;
    if (location) {
      const host = await resolve('host', location[1]);
      const root = pathKey(location[2]);
      const rows = await list(kind);
      matches = rows.filter(row => row.host_id === host && pathKey(row.remote_root) === root);
      // A workspace name may itself look like a locator. Never silently pick
      // another workspace or turn a missing host/path into a name lookup.
      if (matches.length) matches.push(...rows.filter(row => row.name === value && !matches.includes(row)));
    } else {
      matches = (await list(kind)).filter(row => row[id] === value || row.name === value);
    }
    if (matches.length === 1) return matches[0][id];
    const target = `${kind} ${JSON.stringify(value)}`;
    if (!matches.length) throw new ClientError(`${kind}-not-found`, `No matching ${target}. Run agent-studio ${kind} list to check the name or ID.`);
    const hosts = kind === 'workspace' ? new Map((await list('host')).map(h => [h.host_id, h.name])) : null;
    const choices = matches.map(row => {
      const where = hosts ? ` (${hosts.get(row.host_id) ?? row.host_id}:${row.remote_root})` : '';
      return `  ${row[id]}  ${JSON.stringify(row.name + where)}`;
    });
    throw new ClientError(`ambiguous-${kind}`, `Ambiguous ${target}. Use one of these IDs:\n${choices.join('\n')}`);
  }

  return async (method, payload, options) => {
    const params = { ...payload };
    for (const [key, kind] of Object.entries(keys)) {
      // host profile ... none sends null, not a profile named "none".
      if (params[key] != null) params[key] = await resolve(kind, params[key]);
    }
    if (params.profile_ids) {
      const ids = [];
      for (const value of params.profile_ids) ids.push(await resolve('profile', value));
      params.profile_ids = ids;
    }
    return call(method, params, options);
  };
}
