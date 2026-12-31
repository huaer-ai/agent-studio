// Control-plane isolated parallel worktree ports & Profile MCP allowlist extractor for Layer 2 WorkflowEngine (Q15, I1/I7).
import { EnvironmentKind, StudioError, requireThat } from '../store.mjs';

const SAFE_BRANCH_PART = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'task';

/** Extract declared MCP server names from a Profile's content for subtractive Playbook role intersection. */
export function extractProfileMcpNames(content) {
  if (!content || typeof content !== 'object') return null;
  const raw = content.mcp?.servers ?? content.mcp_servers ?? null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const names = Object.keys(raw).map(k => String(k).trim()).filter(Boolean);
  return names.length > 0 ? names : null;
}

/** Build `provisionTaskWorkspace`, `integrateTaskWorkspaces`, and `cleanupTaskWorkspace` ports for `WorkflowEngine`. */
export function createWorkflowWorktreePorts({ workspaces, git, getGit } = {}) {
  const resolveGit = () => git ?? (typeof getGit === 'function' ? getGit() : null);

  const provisionTaskWorkspace = async (principal, { workflow_run_id, stage_id, task_id, attempt = 1, base_environment_id }) => {
    requireThat(Boolean(workspaces && typeof workspaces.get === 'function' && typeof workspaces.create === 'function'), 'workspaces-unavailable', 'workspaces provider is not mounted');
    const base = workspaces.get(principal, base_environment_id);
    const repoRoot = base.worktree?.parent_repo_root || base.remote_root;
    requireThat(Boolean(base.host_id && repoRoot), 'parallel-isolation-unsupported', `base workspace "${base_environment_id}" has no host_id/root for isolated worktree`);

    let baseRef = base.worktree?.branch || base.worktree?.base_ref || 'HEAD';
    const gitSvc = resolveGit();
    if (base.anchor_path && gitSvc?.for) {
      try {
        const st = await gitSvc.for(base.anchor_path).status();
        if (st?.branch?.oid) baseRef = st.branch.oid;
        else if (st?.branch?.head) baseRef = st.branch.head;
      } catch (err) {
        console.warn('agent-studio: parallel base git ref probe skipped:', err?.message ?? err);
      }
    }

    const wfTag = SAFE_BRANCH_PART(String(workflow_run_id).slice(-8));
    const stTag = SAFE_BRANCH_PART(stage_id);
    const tkTag = SAFE_BRANCH_PART(task_id);
    const branch = `wf/${wfTag}/${stTag}-${tkTag}-a${attempt}`;
    const wsName = `wf-${wfTag}-${tkTag}-${attempt}`.slice(0, 60);
    const created = await workspaces.create(principal, {
      host_id: base.host_id,
      root: repoRoot,
      name: wsName,
      kind: base.kind === EnvironmentKind.host ? EnvironmentKind.host : EnvironmentKind.sandbox,
      worktree: {
        branch,
        base_ref: baseRef,
        parent_workspace_id: base.workspace_id,
      },
    });
    return {
      environment_id: created.workspace_id,
      branch: created.worktree?.branch || branch,
    };
  };

  const integrateTaskWorkspaces = async (principal, { base_environment_id, merge_strategy = 'diff_summary', task_workspaces = [] }) => {
    const gitSvc = resolveGit();
    const diffSections = [];
    const conflicts = [];

    for (const tw of task_workspaces) {
      if (!tw?.environment_id) continue;
      let statLine = '';
      if (workspaces?.get && gitSvc?.for) {
        try {
          const ws = workspaces.get(principal, tw.environment_id);
          if (ws?.anchor_path) {
            const g = gitSvc.for(ws.anchor_path);
            const res = await g.run(['diff', '--stat', 'HEAD']);
            const logRes = await g.run(['log', '--oneline', '-n', '5']);
            const stat = String(res?.stdout ?? '').trim().slice(0, 600);
            const log = String(logRes?.stdout ?? '').trim().slice(0, 400);
            statLine = [stat, log ? `commits:\n${log}` : ''].filter(Boolean).join('\n');
          }
        } catch (err) {
          statLine = `(diff probe skipped: ${err?.message ?? err})`;
        }
      }
      diffSections.push(`### ${tw.task_id} (${tw.branch || tw.environment_id})\n${statLine || '(no uncommitted diff)'}`);
    }

    if (merge_strategy === 'cherry_pick' && workspaces?.get && gitSvc?.for && base_environment_id) {
      const baseWs = workspaces.get(principal, base_environment_id);
      if (baseWs?.anchor_path) {
        const baseGit = gitSvc.for(baseWs.anchor_path);
        const baseHead = await baseGit.run(['rev-parse', 'HEAD']).catch(err => {
          console.warn('agent-studio: workflow base rev-parse skipped:', err?.message ?? err);
          return null;
        });
        const baseOid = String(baseHead?.stdout ?? '').trim();
        let appliedCommits = 0;
        let hitConflict = false;
        for (const tw of task_workspaces) {
          if (!tw?.branch || hitConflict) continue;
          const revRange = baseOid ? `${baseOid}..${tw.branch}` : tw.branch;
          const revList = await baseGit.run(['rev-list', '--reverse', revRange]).catch(err => {
            console.warn('agent-studio: workflow rev-list skipped:', err?.message ?? err);
            return { exitCode: 1, stdout: '' };
          });
          const commits = String(revList?.stdout ?? '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
          for (const sha of commits) {
            const cp = await baseGit.run(['cherry-pick', sha]);
            if (cp && cp.exitCode !== 0) {
              await baseGit.run(['cherry-pick', '--abort']).catch(err => {
                console.warn('agent-studio: workflow cherry-pick --abort skipped:', err?.message ?? err);
              });
              conflicts.push(`${tw.task_id}@${sha.slice(0, 10)}`);
              hitConflict = true;
              break;
            }
            appliedCommits += 1;
          }
        }
        if (hitConflict && appliedCommits > 0 && baseOid) {
          await baseGit.run(['reset', '--hard', baseOid]).catch(err => {
            console.warn('agent-studio: workflow cherry-pick rollback reset skipped:', err?.message ?? err);
          });
        }
      }
    }

    return {
      ok: conflicts.length === 0,
      conflicts,
      diff_summary: diffSections.join('\n\n').slice(0, 4000),
    };
  };

  const cleanupTaskWorkspace = async (principal, { environment_id }) => {
    if (!environment_id || typeof workspaces?.remove !== 'function') return;
    await workspaces.remove(principal, environment_id, { force: true });
  };

  return { provisionTaskWorkspace, integrateTaskWorkspaces, cleanupTaskWorkspace };
}
