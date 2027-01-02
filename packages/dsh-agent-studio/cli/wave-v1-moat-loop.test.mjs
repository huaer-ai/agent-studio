import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertOwnerGovernanceAllowed } from './governance-guard.mjs';
import { verifyRaceCandidates, emitRaceDecisionCard, rankRaceCandidates } from './parallel-race-verify.mjs';
import { saveWorkspaceRaces, loadWorkspaceRaces } from './parallel-race.mjs';
import { buildGuideFromEntries, enrichGuideSemantically } from './pr-review-guide.mjs';
import { cdhRenderDiffExpandBar } from '../client/cockpit-diff-helpers.mjs';
import { prvRenderCandidateVerifier, prvRenderRaceVerifyBar } from '../client/cockpit-race-verify.mjs';
import { installClientAssets } from '../client/assets.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

function makeMemStore() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE deployment (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const audits = [];
  return {
    db,
    principal: 'owner-1',
    audit(p, action, target, status, detail) { audits.push({ p, action, target, status, detail }); },
    audits,
  };
}

test('Wave V1: race.verify runs :ro Verifier on candidates, scrubs secrets, ranks winner, and emits Morning Decision Card', async () => {
  const store = makeMemStore();
  const wsMap = new Map([
    ['ws-src', { workspace_id: 'ws-src', name: 'payments-api', kind: 'sandbox', state: 'ready', connection: { state: 'connected' } }],
    ['ws-c1', { workspace_id: 'ws-c1', name: 'payments-race-1', kind: 'sandbox', state: 'ready', connection: { state: 'connected' } }],
    ['ws-c2', { workspace_id: 'ws-c2', name: 'payments-race-2', kind: 'sandbox', state: 'ready', connection: { state: 'connected' } }],
  ]);
  const workspaces = { get: (_p, id) => { const w = wsMap.get(id); if (!w) throw new Error('missing'); return w; } };
  saveWorkspaceRaces(store, 'ws-src', [{
    race_id: 'race-v1',
    principal_id: 'owner-1',
    workspace_id: 'ws-src',
    prompt: 'Add idempotency keys to checkout endpoint',
    created_at: new Date().toISOString(),
    adopted_candidate_id: null,
    candidates: [
      { id: 'cand-1', label: 'Codex', backend: 'codex', workspace_id: 'ws-c1', removed: false, diff_summary: { total_files: 3, insertions: 45, deletions: 10 }, usage_summary: { cost_usd: 0.08 } },
      { id: 'cand-2', label: 'Claude', backend: 'claude-code', workspace_id: 'ws-c2', removed: false, diff_summary: { total_files: 2, insertions: 30, deletions: 5 }, usage_summary: { cost_usd: 0.05 } },
    ],
  }]);

  const ingested = [];
  const autopilot = {
    async runStandaloneVerifier(_p, input) {
      if (input.workspace_id === 'ws-c1') {
        return {
          verdict: 'fail',
          summary: 'Checkout test failed with Authorization: Bearer secret_leak_abc123456789',
          findings: ['Missing retry guard'],
          exit_code: 1,
          cost_usd: 0.02,
        };
      }
      return {
        verdict: 'pass',
        summary: 'All 48 unit + integration tests passed in :ro container',
        findings: [],
        exit_code: 0,
        cost_usd: 0.01,
      };
    },
  };
  const assistantTriage = {
    async ingestEvent(_p, ev) {
      ingested.push(ev);
      return { item: { triage_id: 'tri-card-1', title: ev.title, state: 'open' } };
    },
  };

  const res = await verifyRaceCandidates('owner-1', { workspace_id: 'ws-src', race_id: 'race-v1' }, {
    workspaces, autopilot, assistantTriage, store,
  });

  assert.equal(res.results.length, 2);
  assert.equal(res.recommended_candidate_id, 'cand-2');
  assert.equal(ingested.length, 1);
  assert.equal(ingested[0].source_kind, 'run_terminal');
  assert.equal(ingested[0].dedupe_key, 'race-decision:race-v1');
  assert.equal(ingested[0].payload.recommended_candidate_id, 'cand-2');

  const persisted = loadWorkspaceRaces(store, 'ws-src')[0];
  assert.equal(persisted.recommended_candidate_id, 'cand-2');
  assert.equal(persisted.decision_card_triage_id, 'tri-card-1');
  assert.equal(persisted.candidates[0].verifier_result.verdict, 'fail');
  assert.ok(!persisted.candidates[0].verifier_result.summary.includes('secret_leak_abc123456789'), 'must redact secrets from verifier summary');
  assert.equal(persisted.candidates[1].verifier_result.verdict, 'pass');

  // Ranking prefers pass > warn > fail
  const rank = rankRaceCandidates(persisted.candidates);
  assert.equal(rank.recommendedCandidateId, 'cand-2');

  // Non-sandbox workspace fails closed
  wsMap.set('ws-host', { workspace_id: 'ws-host', name: 'bare', kind: 'host', state: 'ready', connection: { state: 'connected' } });
  await assert.rejects(
    () => verifyRaceCandidates('owner-1', { workspace_id: 'ws-host', race_id: 'race-v1' }, { workspaces, autopilot, store }),
    (e) => e?.code === 'verifier-requires-sandbox',
  );

  // Governance guard enforces owner-only for race.verify & race.decision_card
  for (const m of ['race.verify', 'race.decision_card']) {
    assert.throws(() => assertOwnerGovernanceAllowed(m, 'mcp', {}), (e) => e?.code === 'owner-only-governance');
    assert.throws(() => assertOwnerGovernanceAllowed(m, 'orchestrator', {}), (e) => e?.code === 'owner-only-governance');
  }

  // Standalone emitRaceDecisionCard works without autopilot
  const standalone = await emitRaceDecisionCard('owner-1', { workspace_id: 'ws-src', race_id: 'race-v1' }, { workspaces, assistantTriage, store });
  assert.equal(standalone.recommended_candidate_id, 'cand-2');
});

test('Wave V1: pr.review_guide semantic enrichment uses toolless runner and falls back cleanly', async () => {
  const baseGuide = buildGuideFromEntries([
    { path: 'packages/dsh-agent-studio/cli/governance-guard.mjs', insertions: 40, deletions: 5 },
    { path: 'packages/dsh-agent-studio/cli/wave-v1-moat-loop.test.mjs', insertions: 90, deletions: 0 },
  ], { branch: 'feat/v1', base: 'main' });

  const enriched = await enrichGuideSemantically(baseGuide, {
    semanticRunner: async () => ({
      overview: 'Tightens owner-only governance guards and adds regression tests.',
      questions: ['Are all new RPC methods listed in OWNER_ONLY_GOVERNANCE_METHODS?'],
    }),
  });
  assert.equal(enriched.semantic_mode, 'auxiliary');
  assert.match(enriched.semantic_overview, /governance/);
  assert.equal(enriched.semantic_questions.length, 1);

  const fallback = await enrichGuideSemantically(baseGuide, {
    semanticRunner: async () => { throw new Error('auxiliary model offline'); },
  });
  assert.equal(fallback.semantic_mode, 'deterministic');
  assert.equal(fallback.chapters.length, baseGuide.chapters.length);
});

test('Wave V1: Diff expand bar & Race verifier UI helpers render without global React and workspaces-tab bundle is valid ESM', async () => {
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const Button = (props) => ({ type: 'button', props });
  const bar = cdhRenderDiffExpandBar(h, Button, {
    shownCount: 400, totalCount: 950, serverTruncated: false, t: { cockpitChangesTab: '变更' },
    onMore: () => {}, onAll: () => {},
  });
  assert.equal(bar.props['data-testid'], 'cockpit-diff-expand-bar');
  assert.equal(cdhRenderDiffExpandBar(h, Button, { shownCount: 50, totalCount: 50, serverTruncated: false, t: {} }), null);

  const badge = prvRenderCandidateVerifier(h, {
    id: 'cand-2', verifier_result: { verdict: 'pass', summary: 'All green', findings: [] },
  }, true, true);
  assert.ok(badge);
  const vbar = prvRenderRaceVerifyBar(h, Button, {
    race: { race_id: 'r1', candidates: [{ id: 'c1', workspace_id: 'w1', removed: false }] },
    isSandbox: true, verifyingKey: '', busy: false, isZh: true, onVerifyAll: () => {}, onEmitCard: () => {},
  });
  assert.ok(vbar);

  // Verify assets.mjs inlines cockpit-race-verify.mjs & cockpit-diff-helpers.mjs cleanly into valid ESM
  let wsBundle = '';
  const webServer = {
    register({ path, handler }) {
      if (path === '/agent-studio-assets/workspaces-tab.mjs') {
        const res = {
          headers: {},
          setHeader(k, v) { this.headers[k] = v; },
          end(buf) { wsBundle = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? ''); },
        };
        handler({ method: 'GET', headers: {} }, res);
      }
      return () => {};
    },
  };
  installClientAssets({ webServer, admit: () => ({ ok: true }) });
  assert.ok(wsBundle.includes('prvRenderCandidateVerifier'), 'cockpit-race-verify.mjs must be inlined into workspaces-tab.mjs');
  assert.ok(wsBundle.includes('cdhRenderDiffExpandBar'), 'cdhRenderDiffExpandBar must be inlined into workspaces-tab.mjs');
  const tmp = mkdtempSync(join(tmpdir(), 'wave-v1-esm-'));
  try {
    const f = join(tmp, 'workspaces-tab.mjs');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(f, wsBundle);
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Wave V1: quickstart.sh passes bash syntax check & --help', () => {
  const qsPath = join(REPO_ROOT, 'scripts/quickstart.sh');
  execFileSync('bash', ['-n', qsPath], { stdio: 'pipe' });
  const helpOut = execFileSync('bash', [qsPath, '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /--install-only/);
  assert.match(helpOut, /--skip-install/);
  const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8');
  assert.match(readme, /scripts\/quickstart\.sh/);
  assert.match(readme, /apps\/android\/KERNEL\.md/);
});
