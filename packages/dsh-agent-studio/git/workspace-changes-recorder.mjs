// Target-isolated RemoteTurnRecorder for WorkspaceChangesBridge (#50).
import { posix } from 'node:path';
import {
  changedFile, compareDisplay, compareText, isInside, isTemporaryPath,
} from './line-diff.mjs';
import {
  captureTargetFile, diffTargetTrees, initTargetWorkspace, readTargetSnapshotBlob,
  removeTargetScratch, sameTargetCapture, snapshotTargetTree, targetGitlinkPaths, targetIgnoredPaths,
} from './workspace-changes-target.mjs';

const under = (base, path) => typeof base === 'string' && typeof path === 'string' && (path === base || path.startsWith(base.endsWith('/') ? base : `${base}/`));

export const toTargetPath = (anchor, root, p) => {
  if (typeof p !== 'string' || !p.startsWith('/') || !under(anchor, p)) return p;
  const rel = posix.relative(anchor, p);
  return rel ? posix.join(root, rel) : root;
};

const isBinaryCapture = cap => cap?.kind === 'file' && cap.binary;
const freshTurnState = turn => ({ turn, baseline: null, captures: new Map(), lastMutatorSeq: -1, attemptedAfterSeq: -1, recordedAfterSeq: -1 });

export class RemoteTurnRecorder {
  constructor({ session, anchor, router, entry, config, warn }) {
    this.session = session;
    this.sessionCwd = session.header.cwd;
    this.anchor = anchor;
    this.router = router;
    this.entryKey = entry.key;
    this.entryGeneration = entry.generation;
    this.entry = entry;
    this.targetCwd = toTargetPath(anchor, entry.root, this.sessionCwd);
    this.config = config;
    this.warn = warn;
    this.chain = Promise.resolve();
    this.state = freshTurnState(0);
    this.records = new Map();
    this.lifetime = new AbortController();
    this.workspace = undefined;
    this.initPromise = undefined;
  }

  isStillValid() {
    if (this.lifetime.signal.aborted) return false;
    try {
      const current = this.router.serving(this.anchor);
      return current.key === this.entryKey && current.generation === this.entryGeneration;
    } catch {
      return false;
    }
  }

  enqueue(task) {
    const run = this.chain.then(async () => {
      if (this.lifetime.signal.aborted) return;
      try {
        await task(this.lifetime.signal);
      } catch (err) {
        if (!this.lifetime.signal.aborted) this.warn?.(`agent-studio workspace-changes: ${String(err?.message ?? err)}`);
      }
    });
    this.chain = run;
    return run;
  }

  async ensureWorkspace(signal) {
    if (this.workspace) return this.workspace;
    if (!this.initPromise) {
      const tag = String(this.session.id ?? 's').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 32) || 's';
      const pending = initTargetWorkspace({
        subprocess: this.entry.subprocess,
        gitHint: this.entry.executables?.git ?? 'git',
        targetCwd: this.targetCwd,
        tag,
        timeoutMs: this.config.timeoutMs,
        signal,
      }).then(
        ws => { this.workspace = ws; return ws; },
        err => {
          if (this.initPromise === pending) this.initPromise = null;
          throw err;
        },
      );
      this.initPromise = pending;
    }
    return this.initPromise;
  }

  start(turn) {
    const state = freshTurnState(turn);
    this.state = state;
    this.enqueue(async signal => {
      try {
        if (!this.isStillValid()) { state.baseline = 'failed'; return; }
        const ws = await this.ensureWorkspace(signal);
        if (!ws.repo) { state.baseline = null; return; }
        const tree = await snapshotTargetTree({
          subprocess: this.entry.subprocess, workspace: ws, targetCwd: this.targetCwd, timeoutMs: this.config.timeoutMs, signal,
        });
        state.baseline = { ...ws, tree };
      } catch (err) {
        state.baseline = 'failed';
        throw err;
      }
    });
  }

  capture(targetPath) {
    const state = this.state;
    const mapped = toTargetPath(this.anchor, this.entry.root, targetPath);
    const fs = this.entry.raw ?? this.entry.fs;
    this.enqueue(async signal => {
      if (!this.workspace || !this.isStillValid()) return;
      const { canonical, capture } = await captureTargetFile({
        fs, targetPath: mapped, cwd: this.targetCwd, maxBytes: this.config.maxFileBytes, signal,
      });
      if (!canonical || capture === undefined || state.captures.has(canonical)) return;
      state.captures.set(canonical, capture);
    });
  }

  observeEvent(event) {
    const state = this.state;
    if (event.type === 'tool/result') {
      if (event.data?.turn === state.turn) state.lastMutatorSeq = event.seq;
      return;
    }
    if (event.type === 'assistant/message') {
      const provider = event.data?.message?.source?.provider;
      if (typeof provider === 'string' && provider.startsWith('studio:')) state.lastMutatorSeq = event.seq;
    }
  }

  stopping(turn) {
    const state = this.state;
    if (turn !== state.turn) return Promise.resolve();
    return this.enqueue(signal => this.#record(state, signal));
  }

  end(turn) {
    const state = this.state;
    if (turn !== state.turn || state.attemptedAfterSeq >= state.lastMutatorSeq) return;
    this.enqueue(signal => this.#record(state, signal));
  }

  settled() { return this.chain; }

  summary(seq) {
    if (!this.isStillValid()) return undefined;
    return this.records.get(seq)?.summary;
  }

  async diff(seq, index, signal) {
    if (!this.isStillValid()) return undefined;
    const rec = this.records.get(seq);
    const file = rec?.summary?.files?.[index];
    const source = rec?.sources?.[index];
    if (!file || !source) return undefined;
    const { path, display } = file;
    if (source.refusal !== undefined) return { kind: source.refusal, path, display };
    const combined = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    try {
      const [before, after] = await Promise.all([this.#readSide(source.before, combined), this.#readSide(source.after, combined)]);
      if (before?.kind === 'oversized' || after?.kind === 'oversized') return { kind: 'oversized', path, display };
      const bText = before?.kind === 'text' ? before.text : null;
      const aText = after?.kind === 'text' ? after.text : null;
      const { hunks, coarse } = compareText(bText, aText, this.config.diffTimeoutMs);
      return { kind: 'text', path, display, before: bText !== null, after: aText !== null, hunks, coarse };
    } catch (err) {
      if (this.lifetime.signal.aborted) return undefined;
      throw err;
    }
  }

  async #readSide(side, signal) {
    if (side.kind === 'absent') return { kind: 'absent' };
    if (side.kind === 'capture') {
      return side.capture.kind === 'file' ? { kind: 'text', text: side.capture.text ?? '' } : side.capture;
    }
    return readTargetSnapshotBlob({
      subprocess: this.entry.subprocess,
      gitExe: side.gitExe,
      repo: side.repo,
      tree: side.tree,
      path: side.path,
      maxFileBytes: this.config.maxFileBytes,
      timeoutMs: this.config.timeoutMs,
      signal,
    });
  }

  async #record(state, signal) {
    const ws = this.workspace;
    if (!ws || state.baseline === 'failed' || state.lastMutatorSeq < 0 || !this.isStillValid()) return;
    state.attemptedAfterSeq = state.lastMutatorSeq;
    const { baseline } = state;
    const root = baseline?.repo?.root ?? ws.paths.cwd;
    const listed = new Map();
    let snapshot;

    if (baseline?.repo) {
      const after = await snapshotTargetTree({
        subprocess: this.entry.subprocess, workspace: ws, targetCwd: this.targetCwd, timeoutMs: this.config.timeoutMs, signal,
      });
      snapshot = { before: baseline.tree, after };
      const diffEntries = await diffTargetTrees({
        subprocess: this.entry.subprocess, gitExe: baseline.gitExe, repo: baseline.repo,
        before: baseline.tree, after, outputMaxBytes: this.config.outputMaxBytes, timeoutMs: this.config.timeoutMs, signal,
      });
      for (const entry of diffEntries) {
        const absolute = posix.resolve(root, entry.path);
        listed.set(absolute, {
          file: changedFile(ws.paths, root, absolute, entry),
          sources: entry.binary
            ? { refusal: 'binary' }
            : {
              before: { kind: 'snapshot', gitExe: baseline.gitExe, repo: baseline.repo, tree: baseline.tree, path: entry.oldPath ?? entry.path },
              after: { kind: 'snapshot', gitExe: baseline.gitExe, repo: baseline.repo, tree: after, path: entry.path },
            },
        });
      }
    }

    const captured = [...state.captures.keys()].filter(abs => !listed.has(abs));
    const relOf = abs => posix.relative(root, abs);
    let inWorkspace = captured.filter(abs => isInside(root, abs));
    if (baseline?.repo && inWorkspace.length > 0) {
      const links = await targetGitlinkPaths({
        subprocess: this.entry.subprocess, gitExe: baseline.gitExe, repo: baseline.repo,
        outputMaxBytes: this.config.outputMaxBytes, timeoutMs: this.config.timeoutMs, signal,
      });
      inWorkspace = inWorkspace.filter(abs => ![...links].some(link => isInside(posix.resolve(root, link), abs)));
    }
    const uncovered = baseline?.repo
      ? await targetIgnoredPaths({
        subprocess: this.entry.subprocess, gitExe: baseline.gitExe, repo: baseline.repo,
        relPaths: inWorkspace.map(relOf), outputMaxBytes: this.config.outputMaxBytes, timeoutMs: this.config.timeoutMs, signal,
      })
      : new Set(inWorkspace.map(relOf));

    const fs = this.entry.raw ?? this.entry.fs;
    for (const abs of captured) {
      const covered = isInside(root, abs) ? uncovered.has(relOf(abs)) : !isTemporaryPath(abs, ws.paths.temporaryRoots);
      if (!covered) continue;
      const beforeCap = state.captures.get(abs);
      const { capture: afterCap } = await captureTargetFile({ fs, targetPath: abs, cwd: this.targetCwd, maxBytes: this.config.maxFileBytes, signal });
      if (!afterCap || sameTargetCapture(beforeCap, afterCap)) continue;
      listed.set(abs, this.#comparedCapture(ws.paths, root, abs, beforeCap, afterCap));
    }

    const sorted = [...listed.values()].sort((a, b) => compareDisplay(a.file, b.file));
    if (sorted.length === 0 && state.recordedAfterSeq < 0) return;
    if (!this.isStillValid() || this.lifetime.signal.aborted) return;

    const event = this.session.append('workspace/changes', { turn: state.turn });
    const kept = sorted.slice(0, this.config.maxFiles);
    this.records.set(event.seq, {
      summary: {
        turn: state.turn,
        cwd: this.sessionCwd,
        files: kept.map(item => item.file),
        total: sorted.length,
        added: sorted.reduce((sum, item) => sum + item.file.added, 0),
        deleted: sorted.reduce((sum, item) => sum + item.file.deleted, 0),
        ...(snapshot ? { snapshot } : {}),
      },
      sources: kept.map(item => item.sources),
    });
    state.recordedAfterSeq = event.seq;
  }

  #comparedCapture(paths, root, absolute, before, after) {
    const emit = (counts, sources) => ({ file: changedFile(paths, root, absolute, counts), sources });
    if (before.kind === 'oversized' || after.kind === 'oversized') {
      return emit({ added: 0, deleted: 0, binary: false, oversized: true }, { refusal: 'oversized' });
    }
    if (isBinaryCapture(before) || isBinaryCapture(after)) {
      return emit({ added: 0, deleted: 0, binary: true }, { refusal: 'binary' });
    }
    const bText = before.kind === 'file' ? before.text : null;
    const aText = after.kind === 'file' ? after.text : null;
    const { added, deleted } = compareText(bText, aText, this.config.diffTimeoutMs);
    return emit({ added, deleted, binary: false }, { before: { kind: 'capture', capture: before }, after: { kind: 'capture', capture: after } });
  }

  async dispose() {
    this.lifetime.abort();
    this.records.clear();
    await this.chain;
    const scratchDir = this.workspace?.scratchDir;
    this.workspace = undefined;
    this.initPromise = null;
    if (scratchDir) await removeTargetScratch({ subprocess: this.entry.subprocess, targetCwd: this.targetCwd, scratchDir });
  }
}
