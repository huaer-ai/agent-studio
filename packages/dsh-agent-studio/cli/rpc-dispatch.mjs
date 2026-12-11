// Unified owner RPC method dispatcher shared by Web panel, CLI, MCP server, and Layer 2 studio_* orchestrator tools.
import { randomUUID } from 'node:crypto';
import { EnvironmentKind, StudioError, fields, requireThat, text } from '../store.mjs';
import { credentialRef, credentialValue } from '../profiles/profile-service.mjs';
import { switchSessionModel } from './orchestrator-tools.mjs';
import { createHostProfileSyncer, emptyHostSyncReport } from './plugin-helpers.mjs';
import { reconcileSessionDefault } from './session-defaults.mjs';

const HOST_REGISTER = ['name', 'alias', 'tags', 'node', 'install_root', 'source', 'executables', 'profile_id'];

function cliPaths(value) {
  if (value === undefined) return undefined;
  requireThat(
    value !== null && typeof value === 'object' && !Array.isArray(value)
      && Object.keys(value).every(key => ['claude', 'codex', 'agy', 'opencode'].includes(key)),
    'invalid-executables',
    'executables may only name claude, codex, agy, or opencode',
  );
  return value;
}

export function createRpcDispatcher({
  ctx, store, hosts, workspaces, router, profiles, git, transfers, editorStatus,
  daemons, daemonHub, bootstrap, coordinator, sessionDefaults, syncBoundHosts, getCredentialProvider, getSessionPersistence, loadPreStepModules, diagnosticSessions, diagnosticWatches,
}) {
  const syncHosts = syncBoundHosts ?? createHostProfileSyncer({ profiles, daemons, workspaces, store, logger: ctx?.logger });
  const workspaceOf = (principal, input) => workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
  const gitOf = (principal, input) => git.for(workspaces.get(principal, text(input.workspace_id, 'workspace_id')).anchor_path);
  const withProfile = host => ({ ...host, profile_id: profiles.assigned(host.host_id) });

  async function autoStartHostDaemon(principal, host) {
    if (!daemons || host.transport === 'daemon' || !daemons.hasBinaryFor(host.arch)) return;
    try {
      await daemons.ensureConnected(host.host_id);
      store.audit(principal, 'host.daemon_start', host.host_id, 'connected', { arch: host.arch });
    } catch (error) {
      store.audit(principal, 'host.daemon_start', host.host_id, 'deferred', { code: error?.code ?? 'daemon-start-failed', message: error?.message ?? String(error) });
      ctx.logger?.warn?.('agent-studio: automatic Go Host Daemon startup deferred for %s: %s', host.name, error?.message ?? String(error));
    }
  }

  async function profileForSession(principal, session_id, targetRun = coordinator.activeForSession(principal, session_id)) {
    let ws;
    const refRun = targetRun ?? coordinator.list?.(principal, { session_id })?.at(-1);
    if (refRun) {
      ws = workspaces.list(principal, { include_failed: true }).find(w => w.workspace_id === refRun.environment_id);
    } else if (ctx?.sessions && router) {
      const live = ctx.sessions.get(session_id);
      const cwd = live ? (ctx.workingDirectory?.get(live) ?? live.header?.cwd) : (await getSessionPersistence?.()?.stat?.(session_id))?.cwd;
      const hit = cwd ? router.locate(cwd) : undefined;
      if (hit) ws = workspaces.list(principal, { include_failed: true }).find(w => w.anchor_path === hit.anchor);
    }
    if (!ws) return undefined;
    return profiles.assignedForExecution(principal, ws.host_id)?.content;
  }
  const checkCredentialConfigured = async ref => {
    const provider = getCredentialProvider?.();
    if (!provider) return false;
    try { return (await provider.describe(ref))?.configured === true; }
    catch { return false; }
  };

  return async function dispatch(method, input, signal, principal) {
    switch (method) {
      case 'status':
        fields(input, []);
        return { version: '0.5', principal_id: principal, hosts: hosts.list(principal).length, workspaces: workspaces.list(principal).length, runs: coordinator.list(principal).length };

      case 'host.register': {
        fields(input, HOST_REGISTER, ['name', 'alias']);
        const registered = await hosts.register(principal, { name: input.name, alias: input.alias, tags: input.tags, node: input.node, installRoot: input.install_root, source: input.source, executables: cliPaths(input.executables) });
        await autoStartHostDaemon(principal, registered);
        let host_sync;
        if (input.profile_id !== undefined && input.profile_id !== null) {
          await profiles.assign(principal, registered.host_id, text(input.profile_id, 'profile_id'));
          host_sync = await syncHosts([registered.host_id], { reconnect: false, principal });
        }
        return { ...withProfile(hosts.get(principal, registered.host_id)), ...(host_sync ? { host_sync } : {}) };
      }
      case 'host.bootstrap_token': {
        fields(input, ['name', 'alias', 'tags', 'profile_id', 'origin', 'allow_insecure'], ['name']);
        requireThat(bootstrap !== undefined, 'bootstrap-unavailable', 'bootstrap service is not mounted');
        return bootstrap.issueToken(principal, {
          name: text(input.name, 'name', 63),
          ...(input.alias !== undefined && input.alias !== '' ? { alias: text(input.alias, 'alias', 128) } : {}),
          ...(input.tags !== undefined ? { tags: input.tags } : {}),
          ...(input.profile_id !== undefined && input.profile_id !== null ? { profile_id: text(input.profile_id, 'profile_id') } : {}),
          ...(input.origin !== undefined && input.origin !== '' ? { origin: text(input.origin, 'origin', 512) } : {}),
          ...(input.allow_insecure === true ? { allow_insecure: true } : {}),
        });
      }
      case 'host.list':
        fields(input, ['tags']);
        return hosts.list(principal, { tags: input.tags }).map(withProfile);
      case 'host.get':
        fields(input, ['host_id'], ['host_id']);
        return withProfile(hosts.get(principal, text(input.host_id, 'host_id')));
      case 'host.select': {
        fields(input, ['tags', 'require_docker']);
        const selection = await hosts.rank(principal, { tags: input.tags, require_docker: input.require_docker === true });
        store.audit(principal, 'host.select', selection.chosen ?? 'none', selection.chosen ? 'chosen' : selection.reason, {
          tags: selection.tags,
          candidates: selection.candidates.map(e => ({ host_id: e.host_id, score: e.score, workspaces: e.workspaces })),
          excluded: selection.excluded.map(e => ({ host_id: e.host_id, reason: e.reason })),
        });
        return selection;
      }
      case 'host.profile': {
        fields(input, ['host_id', 'profile_id'], ['host_id', 'profile_id']);
        const hostId = text(input.host_id, 'host_id');
        const res = await profiles.assign(principal, hostId, input.profile_id === null ? null : text(input.profile_id, 'profile_id'));
        const host_sync = await syncHosts([hostId], { reconnect: true, principal });
        return { ...res, host_sync };
      }
      case 'host.refresh': {
        fields(input, ['host_id', 'node', 'install_root', 'source', 'executables', 'profile_id'], ['host_id']);
        const hostId = text(input.host_id, 'host_id');
        // A Reverse-WS host dials in by itself: keep its live link; only SSH-transport hosts are re-dialed.
        if (hosts.get(principal, hostId).transport !== 'daemon') daemons?.disconnectHost(hostId);
        const refreshed = await hosts.refresh(principal, hostId, { node: input.node, installRoot: input.install_root, source: input.source, executables: cliPaths(input.executables) });
        await autoStartHostDaemon(principal, refreshed);
        let host_sync;
        if (input.profile_id !== undefined) {
          await profiles.assign(principal, hostId, input.profile_id === null ? null : text(input.profile_id, 'profile_id'));
          host_sync = await syncHosts([hostId], { reconnect: true, principal });
        } else if (profiles.assigned(hostId)) {
          host_sync = await syncHosts([hostId], { reconnect: false, principal });
        }
        return { ...withProfile(hosts.get(principal, hostId)), ...(host_sync ? { host_sync } : {}) };
      }
      case 'host.browse':
        fields(input, ['host_id', 'path', 'hidden'], ['host_id']);
        return hosts.browse(principal, text(input.host_id, 'host_id'), { path: input.path === undefined ? undefined : text(input.path, 'path', 4096), hidden: input.hidden === true });
      case 'host.tags':
        fields(input, ['host_id', 'tags'], ['host_id', 'tags']);
        return hosts.setTags(principal, text(input.host_id, 'host_id'), input.tags);
      case 'host.remove': {
        fields(input, ['host_id', 'retire_offline_host'], ['host_id']);
        const host_id = text(input.host_id, 'host_id');
        const retireOffline = input.retire_offline_host === true;
        const hostRow = hosts.get(principal, host_id);
        const hostWorkspaces = workspaces.list(principal, { host_id, include_failed: true });
        if (retireOffline && hostWorkspaces.length > 0) {
          // #56: revoke host token first so a retired offline host can never reconnect, then tombstone its workspaces.
          daemonHub?.revokeHostToken(host_id);
          daemons?.disconnectHost(host_id);
          bootstrap?.revokeForHost?.(hostRow.name);
          for (const ws of hostWorkspaces) {
            await workspaces.remove(principal, ws.workspace_id, { retire_offline_host: true });
            git.forget(ws.anchor_path);
            transfers.forget(ws.anchor_path, ws.workspace_id);
          }
        } else {
          requireThat(hostWorkspaces.length === 0, 'host-has-workspaces', 'remove or move its workspaces first');
        }
        await hosts.remove(principal, host_id);
        daemons?.disconnectHost(host_id);
        daemonHub?.revokeHostToken(host_id);
        bootstrap?.revokeForHost?.(hostRow.name);
        profiles.dropHost(host_id);
        return { host_id, removed: true, ...(retireOffline ? { retired_workspaces: hostWorkspaces.length } : {}) };
      }

      case 'profile.list': fields(input, []); return profiles.list(principal);
      case 'profile.get': fields(input, ['profile_id'], ['profile_id']); return profiles.get(principal, text(input.profile_id, 'profile_id'));
      case 'profile.check': fields(input, ['profile_id'], ['profile_id']); return profiles.check(principal, text(input.profile_id, 'profile_id'));
      case 'profile.create': fields(input, ['name', 'content'], ['name', 'content']); return profiles.create(principal, { name: input.name, content: input.content });
      case 'profile.update':
      case 'profile.apply': {
        fields(input, ['profile_id', 'name', 'content', 'expected_digest'], method === 'profile.apply' ? ['name', 'content'] : ['profile_id', 'content']);
        const result = method === 'profile.apply'
          ? profiles.apply(principal, { name: input.name, content: input.content })
          : profiles.update(principal, text(input.profile_id, 'profile_id'), {
              name: input.name,
              content: input.content,
              ...(input.expected_digest !== undefined ? { expectedDigest: input.expected_digest } : {}),
            });
        let host_sync;
        if (result.hosts?.length > 0) host_sync = await syncHosts(result.hosts, { reconnect: true, principal });
        else { await profiles.refreshAll(); host_sync = emptyHostSyncReport(); }
        return { ...result, host_sync };
      }
      case 'profile.export':
        fields(input, ['profile_ids']);
        requireThat(input.profile_ids === undefined || (Array.isArray(input.profile_ids) && input.profile_ids.length <= 100), 'invalid-input', 'profile_ids');
        return profiles.exportDocument(principal, { profile_ids: input.profile_ids?.map(id => text(id, 'profile_id')) });
      case 'profile.import': {
        fields(input, ['document', 'dry_run'], ['document']);
        const result = profiles.import(principal, input.document, { dryRun: input.dry_run === true });
        if (result.dry_run) return result;
        const updatedIds = [...new Set(
          (result.results ?? [])
            .filter(item => item?.action === 'updated' && typeof item.profile_id === 'string' && item.profile_id.length > 0)
            .map(item => item.profile_id),
        )];
        const bound = updatedIds.length === 0 ? [] : [...new Set(
          updatedIds.flatMap(pid => store.db.prepare('SELECT host_id FROM host_profiles WHERE profile_id=?').all(pid).map(row => row.host_id)),
        )];
        const host_sync = bound.length > 0 ? await syncHosts(bound, { reconnect: true, principal }) : emptyHostSyncReport();
        return { ...result, host_sync };
      }
      case 'profile.remove': fields(input, ['profile_id'], ['profile_id']); return profiles.remove(principal, text(input.profile_id, 'profile_id'));

      case 'credential.describe': {
        fields(input, ['refs'], ['refs']);
        requireThat(Array.isArray(input.refs) && input.refs.length <= 50, 'invalid-input', 'refs');
        const provider = getCredentialProvider(); requireThat(provider !== undefined, 'credentials-unavailable', 'no credential store is mounted');
        const result = {};
        for (const ref of input.refs) { const info = await provider.describe(credentialRef(ref)); result[ref] = { configured: info.configured === true, writable: info.writable === true }; }
        return result;
      }
      case 'credential.set':
      case 'credential.unset': {
        fields(input, ['ref', 'value'], method === 'credential.set' ? ['ref', 'value'] : ['ref']);
        const provider = getCredentialProvider(); requireThat(provider !== undefined, 'credentials-unavailable', 'no credential store is mounted');
        const ref = credentialRef(input.ref);
        if (method === 'credential.set') await provider.set(ref, credentialValue(input.value)); else await provider.unset(ref);
        store.audit(principal, method, ref, 'done', {});
        const bound = store.db.prepare('SELECT host_id FROM host_profiles').all().map(row => row.host_id);
        const host_sync = await syncHosts(bound, { reconnect: true, principal });
        return { ref, configured: method === 'credential.set', ...(host_sync.all_synced ? {} : { host_sync }) };
      }

      case 'editor.status':
        fields(input, ['session_id'], ['session_id']);
        return editorStatus(principal, text(input.session_id, 'session_id'));
      case 'workspace.create':
        fields(input, ['host_id', 'root', 'name', 'kind', 'image'], ['host_id', 'root', 'name']);
        return workspaces.create(principal, {
          host_id: text(input.host_id, 'host_id'),
          root: text(input.root, 'root', 4096),
          name: text(input.name, 'name', 100),
          ...(input.kind !== undefined ? { kind: input.kind } : {}),
          ...(input.image !== undefined ? { image: text(input.image, 'image', 500) } : {}),
        });
      case 'workspace.reconcile': {
        fields(input, ['host_id']);
        const rec = await workspaces.reconcile(input.host_id !== undefined ? { host_id: text(input.host_id, 'host_id') } : {});
        await rec.settled;
        return { workspaces: rec.workspaces, tombstones: rec.tombstones, reconciled: rec.reconciled };
      }
      case 'workspace.list': fields(input, ['host_id', 'include_failed']); return workspaces.list(principal, { host_id: input.host_id, include_failed: input.include_failed === true });
      case 'workspace.get': fields(input, ['workspace_id'], ['workspace_id']); return workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
      case 'workspace.reconnect': fields(input, ['workspace_id'], ['workspace_id']); return workspaces.reconnect(principal, text(input.workspace_id, 'workspace_id'));
      case 'workspace.remove': {
        fields(input, ['workspace_id', 'retire_offline_host'], ['workspace_id']);
        const wsId = text(input.workspace_id, 'workspace_id');
        const anchor = workspaces.anyLiveRow(principal, wsId).anchor_path;
        await workspaces.remove(principal, wsId, { retire_offline_host: input.retire_offline_host === true });
        git.forget(anchor);
        transfers.forget(anchor, wsId);
        return { workspace_id: wsId, removed: true };
      }

      // ---- Step 2/3: Go Host Daemon, Docker --network none Sandbox, Managed AgentRuns & Model Switching
      case 'daemon.info': {
        fields(input, ['host_id'], ['host_id']);
        const hostId = text(input.host_id, 'host_id');
        hosts.get(principal, hostId);
        const client = await daemons.ensureConnected(hostId);
        return client.info();
      }
      case 'daemon.sync_profile': {
        fields(input, ['host_id', 'reconnect'], ['host_id']);
        const hostId = text(input.host_id, 'host_id');
        hosts?.get?.(principal, hostId);
        const host_sync = await syncHosts([hostId], { reconnect: input.reconnect === true, principal, requireDaemon: true });
        const entry = host_sync.hosts[0] ?? { host_id: hostId, status: 'failed', reason: 'sync-empty' };
        return { ...entry, synced: entry.status === 'synced', host_sync };
      }
      case 'egress.status': {
        fields(input, ['host_id'], ['host_id']);
        const hostId = text(input.host_id, 'host_id');
        hosts.get(principal, hostId);
        // Read-only poll: never trigger SSH daemon deployment on a read-only egress status probe (#53).
        const client = daemons.getClient?.(hostId);
        requireThat(client && !client.closed, 'daemon-offline', 'host daemon is not connected');
        return client.egressStatus();
      }
      case 'sandbox.create':
      case 'sandbox.remove':
        throw new StudioError('use-workspace-api', 'use workspace.create / workspace.remove to manage Docker sandboxes');
      case 'sandbox.inspect': {
        fields(input, ['host_id', 'container_id'], ['host_id', 'container_id']);
        const hostId = text(input.host_id, 'host_id');
        hosts.get(principal, hostId);
        const client = await daemons.ensureConnected(hostId);
        return client.inspectSandbox(text(input.container_id, 'container_id'));
      }
      case 'sandbox.list': {
        fields(input, ['host_id'], ['host_id']);
        const hostId = text(input.host_id, 'host_id');
        hosts.get(principal, hostId);
        const client = await daemons.ensureConnected(hostId);
        return client.listSandboxes();
      }
      case 'agent.dispatch':
        fields(input, ['op_id', 'environment_id', 'session_id', 'backend', 'model', 'reasoning_effort', 'prompt', 'argv', 'native_session_id', 'env'], ['op_id', 'environment_id', 'session_id', 'backend']);
        return coordinator.dispatchAgentRun(principal, input);
      case 'agent.control': {
        fields(input, ['op_id', 'run_id', 'command', 'last_seq', 'text', 'eof', 'approval_id', 'decision', 'reason', 'force'], ['op_id', 'run_id', 'command']);
        if (input.last_seq !== undefined) {
          requireThat(typeof input.last_seq === 'number' && Number.isSafeInteger(input.last_seq) && input.last_seq >= 0, 'invalid-input', 'last_seq must be a non-negative safe integer');
        }
        const res = await coordinator.controlAgentRun(principal, input);
        if (input.command === 'attach' && res?.run?.session_id) {
          reconcileSessionDefault(sessionDefaults, coordinator, principal, res.run.session_id);
        }
        return res;
      }
      case 'agent.list':
        fields(input, ['environment_id', 'session_id']);
        return { runs: coordinator.list(principal, input) };
      case 'agent.get':
        fields(input, ['run_id'], ['run_id']);
        return coordinator.get(principal, text(input.run_id, 'run_id'));
      case 'session.switch_model':
        fields(input, ['session_id', 'backend', 'model', 'reasoning_effort', 'expected_run_id'], ['session_id', 'backend', 'model']);
        return switchSessionModel(principal, input, { coordinator, store, profileForSession, checkCredentialConfigured, sessionDefaults });

      // ---- Git & File Data Plane
      case 'git.status': fields(input, ['workspace_id'], ['workspace_id']); return gitOf(principal, input).status(signal);
      case 'git.diff': fields(input, ['workspace_id', 'path', 'staged', 'untracked'], ['workspace_id', 'path']); return gitOf(principal, input).diff({ path: input.path, staged: input.staged === true, untracked: input.untracked === true }, signal);
      case 'git.log': fields(input, ['workspace_id', 'limit', 'ref'], ['workspace_id']); return gitOf(principal, input).log({ limit: input.limit, ref: input.ref }, signal);
      case 'git.branches': fields(input, ['workspace_id'], ['workspace_id']); return gitOf(principal, input).branches(signal);
      case 'git.push': case 'git.pull': {
        fields(input, ['workspace_id'], ['workspace_id']);
        const ws = workspaceOf(principal, input);
        const service = git.for(ws.anchor_path);
        const creds = ws.kind === EnvironmentKind.sandbox
          ? profiles.gitHosts(ws.host_id).map(host => ({ host }))
          : await profiles.gitCredentials(ws.host_id);
        const result = method === 'git.push' ? await service.push({ credentials: creds }, signal) : await service.pull({ credentials: creds }, signal);
        store.audit(principal, method, ws.workspace_id, 'done', {});
        return result;
      }
      case 'git.stage': case 'git.unstage': case 'git.discard': case 'git.commit': case 'git.switch': case 'git.init': {
        fields(input, ['workspace_id', 'paths', 'confirm', 'message', 'amend', 'identity', 'branch', 'create'], ['workspace_id']);
        const service = gitOf(principal, input), op = method.slice(4);
        const result = op === 'stage' ? await service.stage(input.paths, signal)
          : op === 'unstage' ? await service.unstage(input.paths, signal)
          : op === 'discard' ? await service.discard({ paths: input.paths, confirm: input.confirm }, signal)
          : op === 'commit' ? await service.commit({ message: input.message, amend: input.amend === true, identity: input.identity }, signal)
          : op === 'switch' ? await service.switchBranch({ branch: input.branch, create: input.create === true }, signal)
          : await service.init(signal);
        store.audit(principal, method, input.workspace_id, 'done', { paths: Array.isArray(input.paths) ? input.paths.length : undefined, branch: input.branch, message_length: typeof input.message === 'string' ? input.message.length : undefined });
        return result;
      }
      case 'file.list': fields(input, ['workspace_id', 'path'], ['workspace_id']); return transfers.for(workspaceOf(principal, input).anchor_path).list(input.path ?? '', signal);
      case 'file.download': {
        fields(input, ['workspace_id', 'path', 'offset', 'length', 'version'], ['workspace_id', 'path']);
        const result = await transfers.for(workspaceOf(principal, input).anchor_path).download({ path: input.path, offset: input.offset, length: input.length, version: input.version }, signal);
        if (!(input.offset > 0)) store.audit(principal, 'file.download', input.workspace_id, 'started', { path: String(input.path).slice(0, 200), size: result.size });
        return result;
      }
      case 'file.upload.begin': {
        fields(input, ['workspace_id', 'path', 'name', 'size', 'overwrite'], ['workspace_id', 'name', 'size']);
        const workspace = workspaceOf(principal, input);
        const started = await transfers.begin(principal, workspace.workspace_id, workspace.anchor_path, { path: input.path ?? '', name: input.name, size: input.size, overwrite: input.overwrite === true }, signal);
        store.audit(principal, 'file.upload', workspace.workspace_id, 'started', { path: `${input.path ?? ''}/${String(input.name).slice(0, 200)}`, size: input.size, overwrite: input.overwrite === true });
        return started;
      }
      case 'file.upload.chunk': fields(input, ['upload_id', 'offset', 'data'], ['upload_id', 'offset', 'data']); return transfers.chunk(principal, text(input.upload_id, 'upload_id'), { offset: input.offset, data: input.data });
      case 'file.upload.commit': {
        fields(input, ['upload_id'], ['upload_id']);
        const result = await transfers.commit(principal, text(input.upload_id, 'upload_id'));
        store.audit(principal, 'file.upload', text(input.upload_id, 'upload_id'), 'done', { size: result.size });
        return result;
      }
      case 'file.upload.abort': fields(input, ['upload_id'], ['upload_id']); return transfers.abort(principal, text(input.upload_id, 'upload_id'));

      // ---- Test-only diagnostics (never enabled in deployment)
      case 'diag.session.create': case 'diag.session.close': case 'diag.native': case 'diag.spawn': case 'diag.tool':
      case 'diag.terminal': case 'diag.prompt': case 'diag.preStep': case 'diag.watch.open': case 'diag.watch.frames':
      case 'diag.watch.close': case 'diag.search':
        return dispatchDiagnostic({ ctx, hosts, workspaces, router, method, input, signal, principal, loadPreStepModules, diagnosticSessions, diagnosticWatches });

      default:
        throw new StudioError('unknown-method');
    }
  };
}

async function dispatchDiagnostic({ ctx, hosts, workspaces, router, method, input, signal, principal, loadPreStepModules, diagnosticSessions, diagnosticWatches }) {
  requireThat(process.env.AGENT_STUDIO_DIAGNOSTICS === '1', 'unknown-method');
  if (method === 'diag.session.create') {
    fields(input, ['workspace_id'], ['workspace_id']);
    const workspace = workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
    const sessionId = randomUUID();
    diagnosticSessions.set(sessionId, await ctx.agents.create({ sessionId, meta: { cwd: workspace.anchor_path } }));
    await ctx.workspaceRegistry.get(workspace.dsh_workspace_id).attachSession(sessionId);
    return { session_id: sessionId };
  }
  if (method === 'diag.session.close') {
    fields(input, ['session_id'], ['session_id']);
    await diagnosticSessions.get(input.session_id)?.dispose(); diagnosticSessions.delete(input.session_id);
    return { closed: true };
  }
  if (method === 'diag.spawn') {
    fields(input, ['cwd', 'argv', 'env'], ['cwd', 'argv']);
    // #53: never allow diag.spawn to execute directly on the central dsh host outside a bound remote workspace anchor.
    requireThat(typeof input.cwd === 'string' && router?.locate?.(input.cwd) !== undefined, 'outside-workspace', 'diag.spawn requires a cwd inside a bound remote workspace anchor');
    const handle = ctx.subprocess.spawn({ argv: input.argv, cwd: input.cwd, graceMs: 1000, env: input.env ?? {}, stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' } });
    let stdout = ''; for await (const chunk of handle.stdout) stdout += chunk;
    handle.stderr.resume();
    return { stdout, exit_code: (await handle.done).exitCode };
  }
  if (method === 'diag.tool') {
    fields(input, ['session_id', 'name', 'args'], ['session_id', 'name', 'args']);
    const agent = ctx.agents.get(input.session_id); requireThat(agent !== undefined, 'session-not-live');
    const batch = await agent.ctx.tools.execute({ agent, signal, calls: [{ type: 'tool-call', id: `diag-${randomUUID()}`, name: input.name, arguments: JSON.stringify(input.args) }] });
    const { result } = batch.results[0];
    return { is_error: result.isError === true, content: result.content, meta: result.meta ?? null, value: result.value ?? null };
  }
  if (method === 'diag.search') {
    return [...hosts.environments.values()].map(environment => ({ key: environment.key, search: environment.search?.state ?? 'none' }));
  }
  if (method === 'diag.watch.open') {
    fields(input, ['workspace_id', 'path'], ['workspace_id']);
    const workspace = workspaces.get(principal, text(input.workspace_id, 'workspace_id'));
    const controller = new AbortController(), frames = [], watch_id = randomUUID();
    const feed = ctx.workspaceFiles.changes({ sessionId: `diag-${watch_id}`, workspaceRoot: workspace.anchor_path }, input.path ?? '.', controller.signal);
    void (async () => { try { for await (const frame of feed) frames.push(frame); } catch (error) { frames.push({ kind: 'error', message: String(error?.message ?? error) }); } })();
    diagnosticWatches.set(watch_id, { controller, frames });
    return { watch_id };
  }
  if (method === 'diag.watch.frames') { fields(input, ['watch_id'], ['watch_id']); return { frames: diagnosticWatches.get(input.watch_id)?.frames ?? [] }; }
  if (method === 'diag.watch.close') {
    fields(input, ['watch_id'], ['watch_id']);
    diagnosticWatches.get(input.watch_id)?.controller.abort(); diagnosticWatches.delete(input.watch_id);
    return { closed: true };
  }
  if (method === 'diag.preStep') {
    fields(input, ['session_id'], ['session_id']);
    const agent = ctx.agents.get(input.session_id); requireThat(agent !== undefined, 'session-not-live');
    const [{ createUserMessage }, { scopeTarget }] = await loadPreStepModules();
    const message = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } });
    const decision = await ctx.agents.withInitiator(agent, () => ctx.waterfall(scopeTarget(agent, agent), 'agent/pre-step',
      { agent, messages: [message], turn: 1, step: 1, signal, modelSelection: {} }, async () => ({ kind: 'enter', messages: [message] })));
    return { kind: decision.kind, texts: (decision.messages ?? []).flatMap(entry => entry.content.filter(block => block.type === 'text').map(block => block.text)) };
  }
  if (method === 'diag.prompt') {
    fields(input, ['session_id'], ['session_id']);
    const agent = ctx.agents.get(input.session_id); requireThat(agent !== undefined, 'session-not-live');
    const assembly = await agent.ctx.systemPrompt.assemble({ agent, signal });
    return { text: [...assembly.sections, ...assembly.contexts].map(entry => `${entry.name}: ${entry.text}`).join('\n') };
  }
  if (method === 'diag.terminal') {
    fields(input, ['session_id', 'action', 'terminal_id'], ['session_id', 'action']);
    const agent = ctx.agents.get(input.session_id), controller = agent?.ctx.get('terminalController');
    requireThat(controller !== undefined, 'terminal-unavailable');
    if (input.action === 'shells') return (await controller.shells(agent, signal)).map(shell => ({ name: shell.name, path: shell.path }));
    if (input.action === 'create') return controller.create(agent, { id: input.terminal_id, cols: 80, rows: 24 }, signal);
    if (input.action === 'close') { await controller.close(agent, input.terminal_id); return { closed: true }; }
    throw new StudioError('unknown-method');
  }
  fields(input, ['namespace', 'method', 'args'], ['namespace', 'method', 'args']);
  return ctx.typertGateway.invoke({ namespace: input.namespace, method: input.method, args: input.args, peer: ctx.connection.browserPeer, signal });
}
