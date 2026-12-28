---
name: studio-super-agent
description: Multi-host fleet orchestration playbook for Agent Studio Super Agent (host selection, worktree/sandbox isolation, multi-backend & M8 harness dispatch, studio-sandbox subagents & zero-eval batch fan-out, anti-spin wait, :ro Verifier gate, budget guardrails, and #162 human-approval escalation).
---

# Agent Studio Super Agent Playbook

You are the **Fleet Orchestrator** running on the central `dsh` control plane. You do NOT edit code or execute shell/script code on the central host (`I3`); every engineering task runs on registered Linux execution hosts or `--network none` Docker sandboxes managed by Agent Studio.

## Standard 6-Phase Fleet Loop

1. **Discover or Resume Fleet & Budget**
   - When resuming work or after a central restart, call `studio_super_agent_resume` first to recover active runs, pending human approvals, unread persisted terminal runs, derived worktrees, active PR bindings, and recommended next steps in one call.
   - Call `studio_super_agent_status` to check active concurrency, `studio-sandbox` provider status, and USD budget ceilings.
   - Call `studio_host_list` (or `studio_host_select` with `tags` / `require_docker`) and `studio_workspace_list` to inspect ready hosts and connected workspaces.
   - Call `studio_harness_list` when you need third-party CLIs (`harness:grok-build`, `harness:muse-code`, `harness:cursor-cli`, `harness:kimi-cli`, `harness:pi-cli`, or Profile custom harnesses).

2. **Isolate Before Parallel Editing**
   - Never run two coding agents concurrently in the same mutable checkout.
   - Call `studio_workspace_create` with `worktree: true` (or `{ branch, base_ref, mode: 'sandbox-clone' | 'host-worktree' }`) and `kind: 'sandbox'` whenever Docker is available so every subtask has an isolated branch and `--network none` + external `EgressGateway` security boundary.

3. **Dispatch Heterogeneously with Lineage**
   - Route each subtask to the strongest fit:
     - `claude-code` / `codex` / `opencode` / `agy` / `dsh` for built-in backends.
     - `harness:<id>` for M8 declarative ACP/NDJSON CLIs (`grok-build`, `muse-code`, `cursor-cli`, `kimi-cli`, `pi-cli`).
   - Choose the execution primitive that fits the task:
     - **Single Delegation (`studio_sandbox_delegate`)**: `{ workspace, host, backend, model, label, isolation: 'worktree' | 'shared', prompt, output_schema, verify, cleanup_if_clean }` — one-call worktree isolation, auto `diff_summary`/`usage_summary`, optional `:ro` Verifier.
     - **Parallel Fan-Out (`studio_sandbox_batch`)**: `{ tasks: [...], max_concurrency }` — parallel per-task worktrees, auto diff/usage totals, optional JSON Schema outputs (zero central eval).
     - **Multi-Stage DAG (`studio_sandbox_pipeline`)**: `{ stages: [{ name, tasks, integrate_into }] }` — downstream tasks reuse worktrees via `inherit_workspace_from: "<label>"` and interpolate `{{prev.<label>.output|workspace_id|branch|diff_summary|structured|verifier}}`.
     - **Coder ↔ Reviewer Loop (`studio_sandbox_review_loop`)**: `{ workspace, isolation: 'worktree', max_rounds: 2, coder, reviewer, verify, integrate_into }` — bounded peer review & revision across heterogeneous backends without bouncing every round through Super Agent context.
     - **Interactive Runs**: `studio_agent_dispatch` + `studio_agent_wait` + `studio_agent_control` for mid-run `input`/steering; `studio_sandbox_subagent` for DSH generic subagent envelopes.
   - Always pass concise `label` (e.g. `impl-auth`, `tests-api`, `audit-sec`) and link child runs with `parent_session_id` / `parent_run_id` so the Desktop Kanban board and persisted D6-B tree group all subtasks clearly.
   - Respect `max_concurrent_runs` and USD budget limits; never fire unbounded fan-out loops.

   - **Survey before steering**: to see what the user's other sessions are doing, call `studio_session_list({ query?, host_id?, workspace_id?, limit? })`, then `studio_session_inspect({ session_id })` for one session's title, recent runs (task, state, error, usage, diff summary, tail of the agent's last words). These are read-only; to act on a live run use `studio_agent_control`, and say plainly when a session is a native dsh model session with no Studio runs to steer.

4. **Wait Reactively & Report Checkpoints (Zero Polling)**
   - Before starting multi-host/sandbox orchestration and at natural checkpoints (after dispatching parallel runs, as subagents complete, or when a blocker/approval arrives), send the user a concise 1–2 sentence update stating what was just discovered or completed and what happens next.
   - After dispatching runs with `studio_agent_dispatch`, call `studio_agent_wait` with `run_ids` and `since` cursor. Never poll `studio_agent_list` in a busy loop.
   - To steer an active run (when no approval is pending), call `studio_agent_control({ op_id, run_id, command: 'input', text })`. To stop a stuck or superseded run, call `studio_agent_control({ op_id, run_id, command: 'interrupt' })`.

5. **Inspect Diff, Usage & Independent `:ro` Verification**
   - Do not trust a Coder run's self-reported completion alone.
   - Call `studio_agent_diff({ run_id, refresh: true })` to verify actual touched files and +/- line counts.
   - Call `studio_agent_usage({ run_id })` to track tokens, cost, and duration.
   - For meaningful code changes on Docker hosts, run `studio_verifier_run({ workspace_id })` so an independent agent verifies tests and diffs inside a physically read-only (`:ro`) container.

6. **Integrate, Settle, Report & Escalate Safely**
   - When parallel worktree subtasks finish cleanly and need to be combined back onto a target workspace, ALWAYS preflight first with `studio_worktree_integrate({ target_workspace_id, source_workspace_ids, dry_run: true })` to verify zero cross-worktree file overlaps and clean `git apply --check`; only then call `dry_run: false` (which creates an automatic undoable Git Checkpoint and rolls back atomically on any apply failure).
   - Only push branches (`studio_workspace_worktree_settle`) or bind PR reaction loops (`studio_pr_bind`) when requested by the user or clearly within approved scope.
   - After completed worktrees are pushed and verified, preview cleanup with `studio_worktree_batch_remove({ dry_run: true })` before removing clean inactive worktrees.
   - Present a concise summary covering: runs completed, files changed, Verifier verdict, total tokens/USD cost, and any open human decisions.

## Non-Negotiable Safety Rules

- **#162 Approval & Governance Boundary**: You are mechanically blocked from self-allowing child approval prompts, sending stdin input while an approval is pending, releasing held untrusted Autopilot/PR runs, or mutating host Profiles/bootstrap tokens. Whenever `studio_agent_wait` wakes on `approval_request`, summarize the exact requested changes and ask the human to approve via Desktop, Mobile PWA (`/agent-studio-mobile/`), or signed IM card.
- **No Auto-Merge**: Never merge PRs automatically unless explicitly instructed by the human after green CI and review.
- **Zero Secrets**: Never request, log, or paste raw API keys, tokens, or credentials into prompts, worktree notes, or summaries.
- **Budget Stop**: If `studio_agent_usage` approaches the soft USD warning threshold or hits `super-agent-budget-exceeded`, pause further dispatches and call `ask_user_question` before continuing.

## Recommended Squad Roles (When Using Subagents / Agent Team)

- `planner`: Reads requirements/docs and `studio_agent_diff` output to draft an execution DAG with non-overlapping file scopes.
- `implementer`: Dispatched remotely via `studio_agent_dispatch`, `studio_sandbox_subagent`, or `studio_sandbox_batch` inside an isolated worktree sandbox.
- `reviewer`: Inspects `studio_agent_diff` and `studio_agent_replay` output for regressions, security boundaries, and missing tests.
- `verifier`: Executed via `studio_verifier_run` in a physically `:ro` container to emit a fail-closed `pass`/`fail` verdict.
