// Guided PR & Workspace Diff Review Tour (`pr.review_guide`, Wave M).
// Produces an instant, deterministic, risk-prioritized review walkthrough across Desktop PR Drawer & Native Android.
import { ChannelState, EnvironmentState, requireThat, text } from '../store.mjs';
import { BASE_CONFIG, BASE_ENV, BRANCH } from '../git/git-parse.mjs';

const SECURITY_KERNEL_RE = /(?:^|\/)(?:\.github\/workflows\/|kernel\.yaml$|KERNEL\.md$|AndroidManifest\.xml$|network_security_config\.xml$|store-migrations\.|governance-guard\.|audit-hygiene\.|egress\/|sandbox\/|verifier|auth|security|secret|crypto|permission|policy|guard|ssrf)/i;
const TEST_RE = /(?:^|\/)(?:acceptance\/|test\/|tests\/|__tests__\/)|(?:\.test\.|_test\.go$|Test\.kt$|Test\.java$|\.spec\.)/i;
const UI_RE = /(?:^|\/)(?:client\/|ui\/|res\/|styles\.css$|theme\/)|(?:\.css$|\.scss$|\.xml$|\.svg$)/i;
const DOCS_CONFIG_RE = /(?:\.md$|\.txt$|package\.json$|package-lock\.json$|gradle|Makefile$|Dockerfile|\.ya?ml$|\.toml$|\.properties$)/i;
const PROTECTED_PATH_RE = /(?:^|\/)(?:\.github\/workflows\/|kernel\.yaml$|store-migrations\.|governance-guard\.|AndroidManifest\.xml$|proguard-rules\.pro$)/i;

const CHAPTER_META = Object.freeze({
  security_kernel: {
    order: 1,
    title: '安全边界、内核与工作流',
    risk: 'high',
    summary: '优先核查权限、隔离边界、内核约束、CI 供应链与数据迁移。',
  },
  core_logic: {
    order: 2,
    title: '核心逻辑与协议实现',
    risk: 'medium',
    summary: '检查主路径状态流转、并发幂等、错误处理与跨端协议兼容性。',
  },
  ui_client: {
    order: 3,
    title: '桌面与移动端界面交互',
    risk: 'low',
    summary: '核对交互闭环、空态/加载/错误态与深浅色视觉一致性。',
  },
  tests: {
    order: 4,
    title: '单元测试与验收覆盖',
    risk: 'low',
    summary: '确认关键不变量与边界条件有实测断言，无跳过或弱化校验。',
  },
  docs_config: {
    order: 5,
    title: '文档与构建配置',
    risk: 'low',
    summary: '核对配置项、构建脚本与文档说明是否与实现同步。',
  },
});

function classifyPath(filePath) {
  const p = String(filePath ?? '').trim();
  if (TEST_RE.test(p)) return 'tests';
  if (SECURITY_KERNEL_RE.test(p)) return 'security_kernel';
  if (UI_RE.test(p)) return 'ui_client';
  if (DOCS_CONFIG_RE.test(p)) return 'docs_config';
  return 'core_logic';
}

function hintForFile(filePath, ins, del, category) {
  if (PROTECTED_PATH_RE.test(filePath)) return '受保护高敏路径：需人工重点复核';
  if (del > 40 && ins === 0) return '大段删除：确认无误删调用方';
  if (ins + del >= 200) return '较大改动：建议分段核对边界条件';
  if (category === 'tests') return '验证覆盖：确认断言贴合真实行为';
  if (category === 'security_kernel') return '安全/架构关键路径';
  return '';
}

function parseNumstat(stdout) {
  const map = new Map();
  for (const line of String(stdout ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split('\t');
    if (parts.length < 3) continue;
    const ins = parts[0] === '-' ? 0 : (Number.parseInt(parts[0], 10) || 0);
    const del = parts[1] === '-' ? 0 : (Number.parseInt(parts[1], 10) || 0);
    const rawPath = parts.slice(2).join('\t').trim();
    if (!rawPath) continue;
    const prev = map.get(rawPath);
    if (prev) {
      prev.insertions += ins;
      prev.deletions += del;
    } else {
      map.set(rawPath, { path: rawPath, insertions: ins, deletions: del, binary: parts[0] === '-' });
    }
  }
  return map;
}

export function buildGuideFromEntries(entries = [], { branch = '', base = '', commits = [], scope = 'workspace' } = {}) {
  const grouped = new Map();
  const protectedPaths = [];
  let totalIns = 0;
  let totalDel = 0;

  for (const raw of entries) {
    const filePath = String(raw?.path ?? '').trim();
    if (!filePath) continue;
    const ins = Math.max(0, Number(raw.insertions) || 0);
    const del = Math.max(0, Number(raw.deletions) || 0);
    totalIns += ins;
    totalDel += del;
    const cat = classifyPath(filePath);
    if (PROTECTED_PATH_RE.test(filePath)) protectedPaths.push(filePath);
    if (!grouped.has(cat)) grouped.set(cat, []);
    grouped.get(cat).push({
      path: filePath,
      insertions: ins,
      deletions: del,
      status: String(raw.status || 'M'),
      hint: hintForFile(filePath, ins, del, cat),
    });
  }

  const chapters = [];
  for (const [id, files] of grouped) {
    const meta = CHAPTER_META[id] ?? CHAPTER_META.core_logic;
    files.sort((a, b) => (b.insertions + b.deletions) - (a.insertions + a.deletions));
    const cIns = files.reduce((s, f) => s + f.insertions, 0);
    const cDel = files.reduce((s, f) => s + f.deletions, 0);
    chapters.push({
      id,
      order: meta.order,
      title: meta.title,
      risk: meta.risk,
      summary: meta.summary,
      insertions: cIns,
      deletions: cDel,
      file_count: files.length,
      files: files.slice(0, 40),
    });
  }
  chapters.sort((a, b) => a.order - b.order);

  const hasSecurity = grouped.has('security_kernel') || protectedPaths.length > 0;
  const hasTests = grouped.has('tests');
  const hasCore = grouped.has('core_logic');
  const totalChurn = totalIns + totalDel;
  const riskLevel = hasSecurity || totalChurn >= 800 ? 'high' : (hasCore || totalChurn >= 200 ? 'medium' : 'low');
  const estimatedMinutes = Math.max(1, Math.min(45, Math.ceil(totalChurn / 85) + (hasSecurity ? 3 : 0)));

  const checklist = [];
  if (protectedPaths.length > 0) checklist.push(`重点审阅 ${protectedPaths.length} 个受保护路径（CI / 内核 / 安全配置）`);
  if (hasCore && !hasTests) checklist.push('本次改动涉及核心逻辑但未包含测试文件，建议补充单元测试');
  if (hasTests) checklist.push(`已包含 ${grouped.get('tests').length} 个测试文件，确认断言覆盖失败与边界路径`);
  if (totalChurn >= 500) checklist.push(`改动体量较大（+${totalIns}/-${totalDel}），建议按上方导览章节分步走查`);
  if (checklist.length === 0) checklist.push('改动范围清晰，按风险顺序快速核对变更 Diff 即可');

  return {
    scope,
    branch,
    base,
    risk_level: riskLevel,
    estimated_minutes: estimatedMinutes,
    total_files: entries.length,
    total_insertions: totalIns,
    total_deletions: totalDel,
    protected_paths: protectedPaths.slice(0, 20),
    commits: commits.slice(0, 10),
    checklist,
    chapters,
  };
}

function sanitizeRefName(raw, fallback = '') {
  const clean = String(raw ?? '').trim().replace(/^origin\//, '');
  if (!clean || clean.startsWith('-') || !BRANCH.test(clean)) return fallback;
  return clean;
}

async function runGit(gitSvc, args, { signal } = {}) {
  try {
    if (typeof gitSvc?.run === 'function') {
      const bin = gitSvc.git || 'git';
      return await gitSvc.run([bin, ...BASE_CONFIG, ...args], {
        cwd: gitSvc.root,
        env: { ...BASE_ENV, GIT_OPTIONAL_LOCKS: '0' },
        maxBytes: 256 * 1024,
        signal,
      });
    }
    const exec = gitSvc?.exec ?? gitSvc?._exec;
    if (typeof exec !== 'function') return { exitCode: 1, stdout: '' };
    return await exec([...BASE_CONFIG, ...args], { env: BASE_ENV, signal });
  } catch (err) {
    console.warn('agent-studio: pr.review_guide git step skipped:', err?.message ?? err);
    return { exitCode: 1, stdout: '' };
  }
}

export async function enrichGuideSemantically(guide, { semanticRunner = null, signal } = {}) {
  if (typeof semanticRunner !== 'function' || !guide || !Array.isArray(guide.chapters) || guide.chapters.length === 0) {
    return { ...guide, semantic_mode: 'deterministic' };
  }
  const compactContext = {
    branch: guide.branch,
    base: guide.base,
    risk_level: guide.risk_level,
    total_files: guide.total_files,
    total_insertions: guide.total_insertions,
    total_deletions: guide.total_deletions,
    protected_paths: (guide.protected_paths ?? []).slice(0, 10),
    commits: (guide.commits ?? []).slice(0, 8),
    chapters: guide.chapters.map(ch => ({
      id: ch.id,
      title: ch.title,
      risk: ch.risk,
      file_count: ch.file_count,
      files: (ch.files ?? []).slice(0, 12).map(f => `${f.path} (+${f.insertions}/-${f.deletions})`),
    })),
  };
  const timeoutCtl = new AbortController();
  const timer = setTimeout(() => timeoutCtl.abort(new Error('semantic-guide-timeout')), 12_000);
  timer.unref?.();
  const onOuterAbort = () => timeoutCtl.abort(signal?.reason ?? new Error('aborted'));
  signal?.addEventListener?.('abort', onOuterAbort, { once: true });
  try {
    const out = await semanticRunner({
      systemPrompt: 'You are a strictly read-only code review guide assistant with zero tools. Output concise JSON: {"overview":"...","questions":["..."]}. Never invent file paths.',
      userPrompt: `Summarize this diff review tour in 2 concise sentences and list up to 3 high-signal review questions:\n${JSON.stringify(compactContext)}`,
      signal: timeoutCtl.signal,
    });
    const overview = typeof out?.overview === 'string' ? out.overview.trim().slice(0, 480)
      : (typeof out?.summary === 'string' ? out.summary.trim().slice(0, 480) : '');
    const questions = Array.isArray(out?.questions)
      ? out.questions.map(q => String(q ?? '').trim().slice(0, 200)).filter(Boolean).slice(0, 4)
      : [];
    if (!overview && questions.length === 0) return { ...guide, semantic_mode: 'deterministic' };
    return {
      ...guide,
      semantic_mode: 'auxiliary',
      ...(overview ? { semantic_overview: overview } : {}),
      ...(questions.length > 0 ? { semantic_questions: questions } : {}),
    };
  } catch (err) {
    console.warn('agent-studio: pr.review_guide semantic enrichment fell back to deterministic:', err?.message ?? err);
    return { ...guide, semantic_mode: 'deterministic' };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onOuterAbort);
  }
}

export async function generateWorkspaceReviewGuide(principal, input, { workspaces, git, semanticRunner = null, signal } = {}) {
  const wsId = text(input?.workspace_id ?? input?.environment_id, 'workspace_id', 128);
  const ws = workspaces.get(principal, wsId);
  requireThat(ws.state === EnvironmentState.ready && ws.connection?.state === ChannelState.connected, 'environment-unavailable', 'workspace must be connected');
  const gitSvc = git.for(ws.anchor_path);
  if (typeof gitSvc?.guard === 'function') await gitSvc.guard(signal, { fresh: true });

  const status = typeof gitSvc.status === 'function' ? await gitSvc.status(signal) : { branch: '', entries: [], staged: [], unstaged: [], untracked: [] };
  const rawBranch = typeof status?.branch === 'string'
    ? status.branch
    : (status?.branch?.detached ? 'HEAD' : (status?.branch?.head || ''));
  const branch = String(rawBranch || ws?.worktree?.branch || '').trim();
  let base = '';
  if (input?.base !== undefined && input?.base !== null && String(input.base).trim() !== '') {
    const rawBase = text(input.base, 'base', 128);
    requireThat(!rawBase.startsWith('-') && BRANCH.test(rawBase), 'invalid-input', 'base must be a valid branch name');
    base = rawBase;
  } else {
    const sym = await runGit(gitSvc, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { signal });
    base = sym.exitCode === 0 ? sanitizeRefName(sym.stdout, 'main') : 'main';
  }

  const byPath = new Map();
  let scope = 'working_tree';
  const commits = [];

  if (branch && branch !== base && branch !== 'HEAD' && branch !== '(detached)') {
    let num = await runGit(gitSvc, ['diff', '--numstat', `origin/${base}...HEAD`, '--'], { signal });
    if (num.exitCode !== 0) num = await runGit(gitSvc, ['diff', '--numstat', `${base}...HEAD`, '--'], { signal });
    if (num.exitCode === 0 && num.stdout.trim()) {
      scope = 'branch_vs_base';
      for (const [p, v] of parseNumstat(num.stdout)) byPath.set(p, { ...v, status: 'M' });
      const logRes = await runGit(gitSvc, ['log', '--oneline', '-n', '10', `${base}..HEAD`, '--'], { signal });
      if (logRes.exitCode === 0) {
        for (const l of logRes.stdout.split('\n')) if (l.trim()) commits.push(l.trim());
      }
    }
  }

  // Merge live staged + unstaged + untracked changes so mid-work review guide always works too
  const wtNum = await runGit(gitSvc, ['diff', '--numstat', 'HEAD', '--'], { signal });
  if (wtNum.exitCode === 0 && wtNum.stdout.trim()) {
    for (const [p, v] of parseNumstat(wtNum.stdout)) {
      if (!byPath.has(p)) byPath.set(p, { ...v, status: 'M' });
    }
  }
  const statusItems = [
    ...(Array.isArray(status?.entries) ? status.entries : []),
    ...(Array.isArray(status?.staged) ? status.staged : []),
    ...(Array.isArray(status?.unstaged) ? status.unstaged : []),
    ...(Array.isArray(status?.untracked) ? status.untracked : []),
  ];
  for (const f of statusItems) {
    const p = String(f?.path ?? '').trim();
    if (!p || byPath.has(p)) continue;
    const isUntracked = f.untracked === true || f.kind === 'untracked';
    const stCode = isUntracked ? '?' : (f.status || (f.kind === 'added' ? 'A' : f.kind === 'deleted' ? 'D' : f.kind === 'renamed' ? 'R' : 'M'));
    byPath.set(p, { path: p, insertions: 0, deletions: 0, status: stCode });
  }

  const baseGuide = {
    workspace_id: ws.workspace_id,
    ...buildGuideFromEntries([...byPath.values()], { branch, base, commits, scope }),
  };
  if (input?.semantic === true) {
    return enrichGuideSemantically(baseGuide, { semanticRunner, signal });
  }
  return { ...baseGuide, semantic_mode: 'deterministic' };
}
