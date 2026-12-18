// Pure line-diff and numstat parsers matching @deepseek-ai/dsh-workspace-changes without central disk access (#50).
import { posix } from 'node:path';

const CONTEXT_LINES = 3;
const MAX_MYERS_CELLS = 1_500_000;

export function isInside(root, target) {
  const rel = posix.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !posix.isAbsolute(rel));
}

export function isTemporaryPath(path, roots) {
  return roots.some(root => isInside(root, path));
}

export function displayPathOf(absolute, cwd, root, home) {
  if (isInside(cwd, absolute) || isInside(root, absolute)) return posix.relative(cwd, absolute);
  if (home !== '' && isInside(home, absolute)) return `~/${posix.relative(home, absolute)}`;
  return absolute;
}

export function durablePathOf(absolute, cwd) {
  return isInside(cwd, absolute) ? posix.relative(cwd, absolute) : absolute;
}

export function compareDisplay(a, b) {
  return a.display < b.display ? -1 : a.display > b.display ? 1 : 0;
}

export function changedFile({ cwd, home }, root, absolute, counts) {
  return {
    path: durablePathOf(absolute, cwd),
    display: displayPathOf(absolute, cwd, root, home),
    added: counts.added,
    deleted: counts.deleted,
    ...(counts.binary ? { binary: true } : {}),
    ...(counts.oversized === true ? { oversized: true } : {}),
  };
}

export function parseNumstat(output) {
  const queue = output.split('\0');
  if (queue.at(-1) !== '') throw new Error('numstat output is not NUL-terminated');
  queue.pop();
  const entries = [];
  while (queue.length > 0) {
    const record = queue.shift();
    const first = record.indexOf('\t');
    const second = first < 0 ? -1 : record.indexOf('\t', first + 1);
    if (second < 0) throw new Error(`malformed numstat record: ${record}`);
    const added = record.slice(0, first);
    const deleted = record.slice(first + 1, second);
    let target = record.slice(second + 1);
    let oldPath;
    if (target === '') {
      oldPath = queue.shift();
      const renamed = queue.shift();
      if (oldPath === undefined || renamed === undefined) throw new Error('malformed numstat rename record');
      target = renamed;
    }
    const binary = added === '-';
    entries.push({
      path: target,
      ...(oldPath === undefined ? {} : { oldPath }),
      added: binary ? 0 : Number(added),
      deleted: binary ? 0 : Number(deleted),
      binary,
    });
  }
  return entries;
}

const terminated = text => (text === '' || text.endsWith('\n') ? text : `${text}\n`);
const splitLines = text => (text === '' ? [] : text.slice(0, -1).split('\n'));

function myersOps(a, b, deadline) {
  const n = a.length, m = b.length, max = n + m;
  if (n * m > MAX_MYERS_CELLS) return null;
  const v = new Int32Array(2 * max + 1);
  const trace = [];
  for (let d = 0; d <= max; d += 1) {
    if ((d & 31) === 0 && performance.now() > deadline) return null;
    trace.push(new Int32Array(v));
    for (let k = -d; k <= d; k += 2) {
      const idx = k + max;
      let x = (k === -d || (k !== d && v[idx - 1] < v[idx + 1])) ? v[idx + 1] : v[idx - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x += 1; y += 1; }
      v[idx] = x;
      if (x >= n && y >= m) {
        const ops = [];
        let cx = n, cy = m;
        for (let step = d; step > 0; step -= 1) {
          const prev = trace[step];
          const ck = cx - cy;
          const prevK = (ck === -step || (ck !== step && prev[ck - 1 + max] < prev[ck + 1 + max])) ? ck + 1 : ck - 1;
          const prevX = prev[prevK + max], prevY = prevX - prevK;
          while (cx > prevX && cy > prevY) { cx -= 1; cy -= 1; ops.push([' ', a[cx]]); }
          if (cx > prevX) { cx -= 1; ops.push(['-', a[cx]]); }
          else if (cy > prevY) { cy -= 1; ops.push(['+', b[cy]]); }
        }
        while (cx > 0 && cy > 0) { cx -= 1; cy -= 1; ops.push([' ', a[cx]]); }
        return ops.reverse();
      }
    }
  }
  return null;
}

function buildHunks(oldLines, newLines, timeoutMs) {
  const n = oldLines.length, m = newLines.length;
  let prefix = 0;
  while (prefix < n && prefix < m && oldLines[prefix] === newLines[prefix]) prefix += 1;
  let suffix = 0;
  while (prefix + suffix < n && prefix + suffix < m && oldLines[n - 1 - suffix] === newLines[m - 1 - suffix]) suffix += 1;
  if (prefix + suffix === n && prefix + suffix === m) return { hunks: [], coarse: false };

  const midOps = myersOps(oldLines.slice(prefix, n - suffix), newLines.slice(prefix, m - suffix), performance.now() + timeoutMs);
  if (midOps === null) {
    return {
      coarse: true,
      hunks: [{
        oldStart: 1, oldLines: n, newStart: 1, newLines: m,
        lines: [...oldLines.map(line => `-${line}`), ...newLines.map(line => `+${line}`)],
      }],
    };
  }
  const all = [
    ...oldLines.slice(0, prefix).map(l => [' ', l]),
    ...midOps,
    ...(suffix > 0 ? oldLines.slice(n - suffix).map(l => [' ', l]) : []),
  ];
  const changeIndices = [];
  for (let i = 0; i < all.length; i += 1) if (all[i][0] !== ' ') changeIndices.push(i);
  const groups = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - CONTEXT_LINES), end = Math.min(all.length - 1, idx + CONTEXT_LINES);
    const prev = groups.at(-1);
    if (prev && start <= prev.end + 1) prev.end = Math.max(prev.end, end);
    else groups.push({ start, end });
  }
  const oldPos = new Int32Array(all.length + 1), newPos = new Int32Array(all.length + 1);
  for (let i = 0; i < all.length; i += 1) {
    oldPos[i + 1] = oldPos[i] + (all[i][0] === '+' ? 0 : 1);
    newPos[i + 1] = newPos[i] + (all[i][0] === '-' ? 0 : 1);
  }
  const hunks = groups.map(({ start, end }) => {
    const slice = all.slice(start, end + 1);
    const oldCount = slice.filter(([t]) => t !== '+').length;
    const newCount = slice.filter(([t]) => t !== '-').length;
    return {
      oldStart: oldCount === 0 ? oldPos[start] : oldPos[start] + 1,
      oldLines: oldCount,
      newStart: newCount === 0 ? newPos[start] : newPos[start] + 1,
      newLines: newCount,
      lines: slice.map(([t, l]) => `${t}${l}`),
    };
  });
  return { hunks, coarse: false };
}

export function compareText(before, after, timeoutMs = 100) {
  const oldLines = splitLines(terminated(before ?? ''));
  const newLines = splitLines(terminated(after ?? ''));
  const { hunks, coarse } = buildHunks(oldLines, newLines, timeoutMs);
  let added = 0, deleted = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith('+')) added += 1;
      else if (line.startsWith('-')) deleted += 1;
    }
  }
  return { hunks, coarse, added, deleted };
}
