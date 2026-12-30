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
    case 'pr list':
      return table(['PROVIDER', 'REPO', 'PR', 'STATE', 'ROUNDS', 'BINDING ID'], (value.bindings ?? value).map(b => [
        b.provider, b.repo, b.pr_number, status(b.state, b.error_code), `${b.auto_rounds_used ?? 0}/${b.max_auto_rounds ?? '-'}`, b.binding_id,
      ]));
    case 'preview list':
      return table(['PORT', 'MODE', 'STATE', 'URL', 'PREVIEW ID'], (value.previews ?? value).map(p => [
        p.target_port, p.mode, status(p.state, p.error_code), p.url, p.preview_id,
      ]));
    case 'autopilot list':
      return table(['NAME', 'TRIGGER', 'TEMPLATE', 'STATE', 'FAILS', 'RULE ID'], value.map(r => [
        r.name, r.schedule_expr ? `${r.trigger_kind} (${r.schedule_expr})` : r.trigger_kind, r.template_kind,
        status(r.state, r.error_code), r.consecutive_failures ?? 0, r.rule_id,
      ]));
    case 'autopilot runs':
      return table(['STATE', 'VERDICT', 'TRIGGER', 'RULE ID', 'AP RUN ID'], value.map(r => [
        status(r.state, r.error_code), r.verdict, `${r.trigger_kind}:${r.trigger_key}`, r.rule_id, r.ap_run_id,
      ]));
    case 'notify push-list':
      return table(['LABEL', 'STATE', 'ENDPOINT', 'SUB ID'], value.map(s => [
        s.label, s.state, s.endpoint, s.sub_id,
      ]));
    case 'notify channel-list':
      return table(['NAME', 'KIND', 'MODE', 'STATE', 'CHANNEL ID'], value.map(c => [
        c.name, c.kind, c.callback_mode, status(c.state, c.error_code), c.channel_id,
      ]));
    case 'sandbox list':
      return table(['CONTAINER', 'STATE', 'GEN', 'ENVIRONMENT ID'], (value.containers ?? value).map(c => [
        c.container_id, c.status ?? (c.running ? 'running' : 'stopped'), c.generation, c.env_id,
      ]));
    case 'harness presets':
      return table(['ID', 'PROTOCOL', 'EXEC', 'DESCRIPTION'], (value.presets ?? value).map(p => [
        p.id, p.protocol, p.executable, p.description,
      ]));
    case 'harness list':
      return table(['ID', 'PROTOCOL', 'EXEC', 'INSTALLED', 'DESCRIPTION'], (value.harnesses ?? value).map(h => {
        const installed = h.installed ?? h.present;
        return [h.id, h.protocol, h.executable, installed === undefined ? '-' : (installed ? 'yes' : 'no'), h.description];
      }));
    case 'agent history': {
      const fmtCost = u => {
        if (!u) return '-';
        if (typeof u.cost_usd === 'number' && u.cost_usd > 0) return `$${u.cost_usd.toFixed(3)}`;
        if (typeof u.estimated_cost_usd === 'number' && u.estimated_cost_usd > 0) return `~$${u.estimated_cost_usd.toFixed(3)}`;
        return '-';
      };
      const flat = [];
      if (Array.isArray(value?.roots)) {
        const walk = (nodes, depth) => {
          for (const node of nodes) {
            if (!node) continue;
            const prefix = depth > 0 ? `${'  '.repeat(depth)}└─ ` : '';
            flat.push([`${prefix}${node.backend ?? '-'}`, node.model, node.state, node.usage_summary?.total_tokens ?? '-', fmtCost(node.usage_summary), node.run_id]);
            if (Array.isArray(node.children) && node.children.length > 0) walk(node.children, depth + 1);
          }
        };
        walk(value.roots, 0);
      } else {
        for (const r of (Array.isArray(value?.runs) ? value.runs : (Array.isArray(value) ? value : []))) {
          flat.push([r.backend, r.model, r.state, r.usage_summary?.total_tokens ?? '-', fmtCost(r.usage_summary), r.run_id]);
        }
      }
      return table(['BACKEND', 'MODEL', 'STATE', 'TOKENS', 'COST', 'RUN ID'], flat);
    }
    case 'super-agent status': {
      const est = Number(value.fleet_estimated_cost_usd ?? 0) || 0;
      const rep = Number(value.fleet_cost_usd ?? 0) || 0;
      const cost = `$${rep.toFixed(2)}${est >= 0.005 ? ` (+~$${est.toFixed(2)})` : ''} / $${value.hard_cost_usd ?? '-'}`;
      return table(['PRESET', 'ACTIVE/MAX', 'APPROVALS', 'COST / HARD', 'TOKENS'], [[
        value.preset_id, `${value.active_runs ?? 0}/${value.max_concurrent_runs ?? '-'}`,
        value.pending_approvals ?? 0, cost, value.fleet_tokens ?? 0,
      ]]);
    }
    case 'project list':
      return table(['NAME', 'STATE', 'WORKSPACES', 'TAGS', 'PROJECT ID'], (value.projects ?? value).map(p => [
        p.name, p.state, p.workspace_ids?.length ?? 0, p.allowed_host_tags?.join(', ') || '-', p.project_id,
      ]));
    case 'budget status':
      return table(['SCOPE', 'PROJECT', 'TODAY', 'MONTH', 'LEDGER MO', 'REMOTE MO'], [[
        value.scope, value.project_name ?? value.project_id ?? 'global',
        `$${Number(value.today_usd ?? 0).toFixed(4)}`, `$${Number(value.month_usd ?? 0).toFixed(4)}`,
        `$${Number(value.ledger_month_usd ?? 0).toFixed(4)}`, `$${Number(value.remote_month_usd ?? 0).toFixed(4)}`,
      ]]);
    case 'memory list':
      return table(['SCOPE', 'CATEGORY', 'KEY', 'VALUE', 'MEMORY ID'], (value.entries ?? value).map(m => [
        m.scope === 'project' ? (m.project_id ?? 'project') : 'global', m.category, m.key, String(m.value ?? '').slice(0, 60), m.memory_id,
      ]));
    case 'triage list':
      return table(['PRIORITY', 'STATE', 'SOURCE', 'TITLE', 'TRIAGE ID'], (value.items ?? value).map(t => [
        t.priority, t.state, t.source_kind, String(t.title ?? '').slice(0, 60), t.triage_id,
      ]));
    case 'checkpoint list':
      return table(['STATE', 'GIT REF', 'HEAD', 'TITLE', 'CHECKPOINT ID'], (value.checkpoints ?? value).map(c => [
        c.state, c.git_ref ?? '-', c.expected_head_sha ? c.expected_head_sha.slice(0, 10) : '-', String(c.title ?? '').slice(0, 50), c.checkpoint_id,
      ]));
    case 'playbook list':
      return table(['ID', 'BUILTIN', 'ROLES', 'STAGES', 'MAX USD', 'NAME'], (value.playbooks ?? value).map(p => [
        p.playbook_id, p.builtin ? 'yes' : 'no', Object.keys(p.roles ?? {}).length, (p.stages ?? []).length,
        p.constraints?.max_budget_usd ?? '-', p.name,
      ]));
    case 'workflow list':
      return table(['STATUS', 'PLAYBOOK', 'STAGE', 'GOAL', 'WORKFLOW ID'], (value.workflows ?? value).map(w => [
        status(w.status, w.error_code), w.playbook_id, w.current_stage_id ?? '-', String(w.goal ?? '').slice(0, 48), w.workflow_run_id,
      ]));
    case 'task list':
      return table(['STATUS', 'PRIORITY', 'WORKSPACE', 'TITLE', 'NEXT STEP', 'TASK ID'], (value.tasks ?? value).map(t => [
        t.status, t.priority, t.workspace_name ?? t.environment_id ?? '-', String(t.title ?? '').slice(0, 44), String(t.next_step ?? '').slice(0, 36), t.task_id,
      ]));
    case 'assistant briefing':
      return table(['OPEN GOALS', 'NEEDS HUMAN', 'BLOCKED', 'URGENT TRIAGE', 'CHECKPOINTS', 'DRAFTS'], [[
        value.counts?.open_tasks ?? 0, value.counts?.waiting_human ?? 0, value.counts?.blocked ?? 0,
        value.counts?.urgent_triage ?? 0, value.counts?.sleeping_checkpoints ?? 0, value.counts?.pending_memory_drafts ?? 0,
      ]]);
    default: return json();
  }
}
