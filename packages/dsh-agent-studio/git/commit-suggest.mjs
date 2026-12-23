// v1.7 Smart Conventional Commit Message Suggester (zero LLM latency, works offline & in --network none sandboxes).
// Inspects staged changes first (falling back to all dirty entries) via GitService without mutating repo state.
import { requireThat } from '../store.mjs';

const TEST_RE = /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.go$/i;
const DOC_RE = /(?:^|\/)(?:README|CHANGELOG|LICENSE|CONTRIBUTING|docs?\/)|\.md$/i;
const STYLE_RE = /\.(?:css|scss|less|styl)$/i;
const CI_RE = /^\.github\/workflows\/|^\.gitlab-ci\.yml$/i;
const BUILD_RE = /(?:^|\/)(?:package(?:-lock)?\.json|pnpm-lock\.yaml|go\.(?:mod|sum)|Cargo\.(?:toml|lock)|Dockerfile|Makefile)$/i;
const FIX_HUNK_RE = /\b(?:fix(?:ed|es)?|bug|guard|fallback|prevent|null|undefined|race|crash|timeout|error)\b/i;

function inferScope(paths) {
  if (paths.length === 0) return '';
  const buckets = new Map();
  for (const p of paths) {
    const segs = String(p).split('/').filter(Boolean);
    let cand = '';
    if (segs.length >= 3 && (segs[0] === 'packages' || segs[0] === 'internal' || segs[0] === 'src')) {
      cand = segs[2].includes('.') ? segs[1] : segs[2];
    } else if (segs.length >= 2) {
      cand = segs[0];
    } else if (segs.length === 1) {
      cand = segs[0].replace(/\.[^.]+$/, '');
    }
    const clean = cand.toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (clean && (segs.length === 1 || (clean !== 'src' && clean !== 'packages'))) {
      buckets.set(clean, (buckets.get(clean) ?? 0) + 1);
    }
  }
  if (buckets.size === 0) return '';
  const sorted = [...buckets.entries()].sort((a, b) => b[1] - a[1]);
  return sorted[0][0].slice(0, 20);
}

function inferType(entries, diffSnippet) {
  const paths = entries.map(e => e.path);
  if (paths.length > 0 && paths.every(p => TEST_RE.test(p))) return 'test';
  if (paths.length > 0 && paths.every(p => DOC_RE.test(p))) return 'docs';
  if (paths.length > 0 && paths.every(p => STYLE_RE.test(p))) return 'style';
  if (paths.length > 0 && paths.every(p => CI_RE.test(p))) return 'ci';
  if (paths.length > 0 && paths.every(p => BUILD_RE.test(p))) return 'build';
  const allAdded = entries.length > 0 && entries.every(e => e.kind === 'untracked' || e.index === 'A');
  if (allAdded) return 'feat';
  const allDeleted = entries.length > 0 && entries.every(e => e.index === 'D' || e.worktree === 'D');
  if (allDeleted) return 'chore';
  if (diffSnippet && FIX_HUNK_RE.test(diffSnippet)) return 'fix';
  if (entries.some(e => e.kind === 'untracked' || e.index === 'A')) return 'feat';
  return 'chore';
}

function summarizeSubjects(entries) {
  const names = entries.map(e => {
    const base = String(e.path).split('/').pop() || e.path;
    return base.replace(/\.[^.]+$/, '');
  });
  const uniq = [...new Set(names)].filter(Boolean);
  if (uniq.length === 0) return 'update workspace files';
  const allAdded = entries.every(e => e.kind === 'untracked' || e.index === 'A');
  const allDeleted = entries.every(e => e.index === 'D' || e.worktree === 'D');
  const verb = allAdded ? 'add' : (allDeleted ? 'remove' : 'update');
  if (uniq.length === 1) return `${verb} ${uniq[0]}`;
  if (uniq.length === 2) return `${verb} ${uniq[0]} and ${uniq[1]}`;
  return `${verb} ${uniq[0]}, ${uniq[1]} and ${uniq.length - 2} more`;
}

/**
 * Analyze current staged (or unstaged) workspace changes and synthesize a crisp Conventional Commit message.
 */
export async function suggestCommitMessage(gitService, { signal } = {}) {
  requireThat(Boolean(gitService && typeof gitService.status === 'function'), 'invalid-git-service');
  const status = await gitService.status(signal);
  requireThat(status.repository === true, 'not-a-repository', 'this workspace is not a Git repository');
  const allEntries = Array.isArray(status.entries) ? status.entries : [];
  requireThat(allEntries.length > 0, 'nothing-to-commit', 'working tree is clean; no changes to summarize');

  const staged = allEntries.filter(e => e.staged);
  const target = staged.length > 0 ? staged : allEntries;
  const useStaged = staged.length > 0;

  let additions = 0;
  let deletions = 0;
  try {
    const ns = await gitService.numstat(signal);
    const bucket = useStaged ? (ns?.staged ?? {}) : { ...(ns?.staged ?? {}), ...(ns?.unstaged ?? {}) };
    for (const e of target) {
      const c = bucket[e.path];
      if (c) { additions += c.additions ?? 0; deletions += c.deletions ?? 0; }
    }
  } catch (err) {
    void err;
  }

  let diffSnippet = '';
  try {
    const d = await gitService.diffAll({ staged: useStaged }, signal);
    if (typeof d?.diff === 'string') {
      diffSnippet = d.diff.split('\n').filter(l => l.startsWith('+') && !l.startsWith('+++')).slice(0, 40).join('\n').slice(0, 3000);
    }
  } catch (err) {
    void err;
  }

  const type = inferType(target, diffSnippet);
  const scope = inferScope(target.map(e => e.path));
  const prefix = scope ? `${type}(${scope}): ` : `${type}: `;
  const subject = summarizeSubjects(target);
  const full = `${prefix}${subject}`.slice(0, 72);

  return {
    message: full,
    type,
    scope: scope || null,
    staged_only: useStaged,
    files_count: target.length,
    additions,
    deletions,
  };
}
