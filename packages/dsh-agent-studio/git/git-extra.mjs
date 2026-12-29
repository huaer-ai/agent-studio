// Pure porcelain parsers for Git worktrees and line-level blame (Sidebar bridge parity, I7).

const MAX_WORKTREES = 128;
const MAX_BLAME_LINES = 500;

/**
 * Parse `git worktree list --porcelain` into structured worktree entries.
 * Preserves first entry as main worktree (`isMain: true`).
 */
export function parseWorktrees(stdout) {
  const blocks = String(stdout ?? '').replace(/\r\n/g, '\n').trim().split(/\n{2,}/).filter(Boolean);
  const out = [];
  for (let i = 0; i < blocks.length && out.length < MAX_WORKTREES; i += 1) {
    const entry = {
      path: '',
      head: '',
      branch: null,
      bare: false,
      detached: false,
      locked: false,
      prunable: false,
      isMain: i === 0,
    };
    for (const rawLine of blocks[i].split('\n')) {
      const line = rawLine.trimEnd();
      if (line.startsWith('worktree ')) entry.path = line.slice('worktree '.length);
      else if (line.startsWith('HEAD ')) entry.head = line.slice('HEAD '.length).trim();
      else if (line.startsWith('branch ')) entry.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
      else if (line === 'bare') entry.bare = true;
      else if (line === 'detached') entry.detached = true;
      else if (line === 'locked' || line.startsWith('locked ')) entry.locked = true;
      else if (line === 'prunable' || line.startsWith('prunable ')) entry.prunable = true;
    }
    if (entry.path) out.push(entry);
  }
  return out;
}

/**
 * Parse `git blame --line-porcelain` into compact per-line blame metadata suitable for editor hover.
 */
export function parseBlame(stdout) {
  const rawLines = String(stdout ?? '').replace(/\r\n/g, '\n').split('\n');
  const lines = [];
  let cur = null;
  for (const raw of rawLines) {
    if (lines.length >= MAX_BLAME_LINES) break;
    if (raw.startsWith('\t')) {
      if (cur) {
        lines.push({
          line: cur.line,
          hash: cur.hash.slice(0, 8),
          hashFull: cur.hash,
          author: cur.author,
          email: cur.email,
          time: cur.time,
          summary: cur.summary,
        });
        cur = null;
      }
      continue;
    }
    const hdr = /^([0-9a-f]{40})\s+(\d+)\s+(\d+)(?:\s+(\d+))?$/.exec(raw);
    if (hdr) {
      cur = {
        hash: hdr[1],
        origLine: Number(hdr[2]),
        line: Number(hdr[3]),
        author: '',
        email: '',
        time: 0,
        summary: '',
      };
      continue;
    }
    if (!cur) continue;
    if (raw.startsWith('author ')) cur.author = raw.slice('author '.length).trim();
    else if (raw.startsWith('author-mail ')) cur.email = raw.slice('author-mail '.length).trim().replace(/^<|>$/g, '');
    else if (raw.startsWith('author-time ')) cur.time = Number(raw.slice('author-time '.length).trim()) || 0;
    else if (raw.startsWith('summary ')) cur.summary = raw.slice('summary '.length).trim().slice(0, 240);
  }
  return { lines };
}

/** Build safe `git blame --line-porcelain` argv for one validated workspace-relative path. */
export function blameArgs(target, startLine, endLine) {
  const s = Number.isInteger(startLine) && startLine > 0 ? startLine : null;
  const e = Number.isInteger(endLine) && endLine >= (s ?? 1) ? Math.min(endLine, (s ?? 1) + MAX_BLAME_LINES - 1) : null;
  return ['blame', '--no-textconv', '--line-porcelain', ...(s ? ['-L', `${s},${e ?? s + MAX_BLAME_LINES - 1}`] : []), '--', target];
}

export async function runWorktrees(repoCheck, runGit, signal) {
  if (!(await repoCheck(signal)).repository) return [];
  const res = await runGit(['worktree', 'list', '--porcelain'], { readOnly: true, ok: [0, 1], signal });
  return res.exitCode === 0 ? parseWorktrees(res.stdout) : [];
}

export async function runBlame(repoCheck, runGit, target, { startLine, endLine, maxBytes, signal }) {
  if (!(await repoCheck(signal)).repository) return { lines: [] };
  const res = await runGit(blameArgs(target, startLine, endLine), { readOnly: true, ok: [0, 128], maxBytes, signal });
  return res.exitCode === 0 ? parseBlame(res.stdout) : { lines: [] };
}
