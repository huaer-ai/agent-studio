// v1.8 Workspace Scripts Runner Drawer + v2.3 Skills/Rules/Prompt Templates Sub-Tab for Right Sidebar Workbench.
// Auto-discovers package.json / Makefile / pyproject.toml / Cargo.toml scripts, supports custom saved scripts,
// streams bounded output, stops running scripts, links preview ports, and syncs reusable skills/rules/templates.
// Inlined into workspaces-tab.mjs via assets.mjs (`cs` / `CS_` prefix).
import { createCockpitSkillsDrawer } from './cockpit-skills-drawer.mjs';
import { createAutoCheckConfigPanel } from './mission-board-ui.mjs';
import { createWorktreeCachePanel } from './worktree-cache-panel.mjs';
import { taStripAnsi } from './terminal-ansi.mjs';
import { ctmCopyText } from './terminal-helpers.mjs';

export function createCockpitScriptsDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;
  const CockpitSkillsDrawer = createCockpitSkillsDrawer({ React, call, Button, Problem });
  const AutoCheckConfigPanel = createAutoCheckConfigPanel({ React, call, Button, Problem });
  const WorktreeCachePanel = createWorktreeCachePanel({ React, call, Button, Problem });

  return function CockpitScriptsDrawer({ t, workspace, refreshTick = 0, onOpenPreviewPort, onSendPrompt, onClose }) {
    const [scripts, setScripts] = useState([]);
    const [runs, setRuns] = useState([]);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(null);
    const [error, setError] = useState(null);
    const [adding, setAdding] = useState(false);
    const [newName, setNewName] = useState('');
    const [newCmd, setNewCmd] = useState('');
    const [newPort, setNewPort] = useState('');
    const [newWorktreeHook, setNewWorktreeHook] = useState(false);
    const [activeRunId, setActiveRunId] = useState(null);
    const [subTab, setSubTab] = useState('scripts');
    const [feedback, setFeedback] = useState(null);
    const aliveRef = useRef(true);
    const loadSeqRef = useRef(0);
    const inFlightRef = useRef(false);

    const loadAll = async (silent = false) => {
      if (!workspace?.workspace_id) return;
      if (silent && inFlightRef.current) return;
      const seq = ++loadSeqRef.current;
      inFlightRef.current = true;
      if (!silent) setLoading(true);
      try {
        const res = await call('workspace.scripts.list', { workspace_id: workspace.workspace_id });
        if (!aliveRef.current || loadSeqRef.current !== seq) return;
        setScripts(Array.isArray(res?.scripts) ? res.scripts : []);
        const nextRuns = Array.isArray(res?.runs) ? res.runs : [];
        setRuns(nextRuns);
        setActiveRunId(cur => (cur && nextRuns.some(r => r.run_id === cur) ? cur : (nextRuns[0]?.run_id ?? null)));
        setError(null);
      } catch (err) {
        if (aliveRef.current && loadSeqRef.current === seq && !silent) setError(err);
      } finally {
        if (loadSeqRef.current === seq) inFlightRef.current = false;
        if (aliveRef.current && loadSeqRef.current === seq) setLoading(false);
      }
    };

    useEffect(() => {
      aliveRef.current = true;
      setScripts([]); setRuns([]); setActiveRunId(null); setError(null); setFeedback(null);
      void loadAll(false);
      return () => { aliveRef.current = false; loadSeqRef.current += 1; };
    }, [workspace?.workspace_id]);
    useEffect(() => { if (refreshTick) void loadAll(false); }, [refreshTick]);

    const hasRunning = runs.some(r => r.state === 'running');
    useEffect(() => {
      if (!hasRunning) return undefined;
      const timer = setInterval(() => { if (typeof document === 'undefined' || !document.hidden) void loadAll(true); }, 1200);
      timer.unref?.();
      return () => clearInterval(timer);
    }, [hasRunning, workspace?.workspace_id]);

    const runScript = async script => {
      if (busy) return;
      setBusy(`run:${script.id}`);
      setError(null);
      try {
        const started = await call('workspace.scripts.run', {
          workspace_id: workspace.workspace_id,
          script_id: script.id,
          name: script.name,
          command: script.command,
          ...(script.preview_port ? { preview_port: script.preview_port } : {}),
        });
        if (!aliveRef.current) return;
        setRuns(prev => [started, ...prev.filter(r => r.run_id !== started.run_id)]);
        setActiveRunId(started.run_id);
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    const stopRun = async runId => {
      if (busy) return;
      setBusy(`stop:${runId}`);
      setError(null);
      try {
        const stopped = await call('workspace.scripts.stop', { run_id: runId });
        if (!aliveRef.current) return;
        setRuns(prev => prev.map(r => (r.run_id === runId ? stopped : r)));
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    const submitAdd = async ev => {
      ev?.preventDefault?.();
      if (busy || !newName.trim() || !newCmd.trim()) return;
      setBusy('save');
      setError(null);
      try {
        await call('workspace.scripts.save', {
          workspace_id: workspace.workspace_id,
          name: newName.trim(),
          command: newCmd.trim(),
          ...(newPort.trim() ? { preview_port: Number(newPort.trim()) } : {}),
          ...(newWorktreeHook ? { run_on_worktree: true } : {}),
        });
        if (!aliveRef.current) return;
        setNewName(''); setNewCmd(''); setNewPort(''); setNewWorktreeHook(false); setAdding(false);
        await loadAll(false);
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    const removeScript = async scriptId => {
      if (busy) return;
      setBusy(`rm:${scriptId}`);
      setError(null);
      try {
        await call('workspace.scripts.remove', { workspace_id: workspace.workspace_id, script_id: scriptId });
        if (aliveRef.current) await loadAll(false);
      } catch (err) {
        if (aliveRef.current) setError(err);
      } finally {
        if (aliveRef.current) setBusy(null);
      }
    };

    const activeRun = runs.find(r => r.run_id === activeRunId) ?? runs[0] ?? null;
    const cleanScriptOutput = activeRun?.output ? taStripAnsi(activeRun.output) : '';

    const copyScriptOutput = async () => {
      if (!cleanScriptOutput) return;
      if (await ctmCopyText(cleanScriptOutput) && aliveRef.current) {
        setFeedback(t.copied ?? 'Copied');
        setTimeout(() => { if (aliveRef.current) setFeedback(null); }, 1800);
      }
    };

    const sendScriptToAgent = async () => {
      if (!activeRun || !onSendPrompt) return;
      const snippet = cleanScriptOutput.slice(-6000) || '(no output)';
      const prompt = `Script "${activeRun.name}" (${activeRun.state}${activeRun.exit_code !== null && activeRun.exit_code !== undefined ? `, exit ${activeRun.exit_code}` : ''}) output:\n\`\`\`\n${snippet}\n\`\`\`\nPlease inspect and fix any errors shown above.`;
      try {
        const res = await onSendPrompt(prompt, 'queue');
        if (res?.ok === false) throw new Error(res.error?.message || res.reason || 'Failed to send script output');
        if (aliveRef.current) {
          setFeedback(t.scriptsSentToAgent ?? 'Sent script output to Agent.');
          setTimeout(() => { if (aliveRef.current) setFeedback(null); }, 2500);
        }
      } catch (err) {
        if (aliveRef.current) setError(err);
      }
    };

    return h('div', { className: 'as-note', style: { marginTop: '6px', display: 'flex', flexDirection: 'column', gap: '8px' }, 'data-testid': 'cockpit-scripts-drawer' },
      h('div', { className: 'as-head' },
        h('div', { className: 'as-seg', role: 'group', 'aria-label': t.wbTabScripts ?? 'Scripts views' },
          h(Button, { label: `▶ ${t.wbTabScripts ?? 'Scripts'}`, small: true, pressed: subTab === 'scripts', onClick: () => setSubTab('scripts'), testId: 'scripts-subtab-scripts' }),
          h(Button, { label: `${t.acToggleBtn ?? 'Auto-Check'}`, small: true, pressed: subTab === 'autocheck', onClick: () => setSubTab('autocheck'), testId: 'scripts-subtab-autocheck' }),
          h(Button, { label: `${t.skillsSubTab ?? 'Skills & Templates'}`, small: true, pressed: subTab === 'skills', onClick: () => setSubTab('skills'), testId: 'scripts-subtab-skills' }),
          h(Button, { label: typeof t?.wbTabScripts === 'string' && /[\u4e00-\u9fff]/.test(t.wbTabScripts) ? '⚡ 依赖缓存' : '⚡ Cache', small: true, pressed: subTab === 'cache', onClick: () => setSubTab('cache'), testId: 'scripts-subtab-cache' })),
        h('span', { className: 'as-grow' }),
        subTab === 'scripts' ? h(Button, { label: adding ? (t.cancel ?? 'Cancel') : `+ ${t.scriptsAddBtn ?? 'Save script'}`, small: true, variant: adding ? 'ghost' : undefined, onClick: () => setAdding(v => !v), testId: 'scripts-add-toggle' }) : null,
        subTab === 'scripts' ? h(Button, { label: loading ? (t.loading ?? '…') : (t.refresh ?? 'Refresh'), small: true, variant: 'ghost', disabled: loading, onClick: () => void loadAll(false), testId: 'scripts-refresh' }) : null,
        h(Button, { label: t.close ?? '✕', small: true, variant: 'ghost', onClick: onClose, testId: 'scripts-close' })),

      subTab === 'skills'
        ? h(CockpitSkillsDrawer, { t, workspace, onSendPrompt })
        : subTab === 'autocheck'
          ? h(AutoCheckConfigPanel, { t, workspaces: workspace ? [workspace] : [], fixedWorkspaceId: workspace?.workspace_id ?? null })
          : subTab === 'cache'
            ? h(WorktreeCachePanel, { t, workspace })
            : h(React.Fragment, null,
      error ? h(Problem, { t, error, testId: 'scripts-error' }) : null,
      feedback ? h('div', { className: 'as-note', 'data-tone': 'ok', role: 'status', 'data-testid': 'scripts-feedback' }, feedback) : null,

      adding ? h('form', { className: 'as-branch-panel', style: { display: 'flex', flexDirection: 'column', gap: '6px' }, onSubmit: submitAdd, 'data-testid': 'scripts-add-form' },
        h('div', { className: 'as-row', style: { gap: '6px', flexWrap: 'nowrap' } },
          h('input', {
            className: 'as-input as-grow', style: { padding: '4px 8px', fontSize: '12px', minWidth: 0 },
            value: newName, placeholder: t.scriptsNamePlaceholder ?? 'Script name (e.g. dev, test)…',
            onChange: e => setNewName(e.target.value), 'data-testid': 'scripts-name-input',
          }),
          h('input', {
            className: 'as-input as-mono', style: { width: '110px', flex: 'none', padding: '4px 8px', fontSize: '12px' },
            type: 'number', min: 1024, max: 65535, value: newPort,
            placeholder: t.scriptsPortPlaceholder ?? 'Port (opt)',
            onChange: e => setNewPort(e.target.value), 'data-testid': 'scripts-port-input',
          })),
        h('div', { className: 'as-row', style: { gap: '6px', flexWrap: 'nowrap' } },
          h('input', {
            className: 'as-input as-mono as-grow', style: { padding: '4px 8px', fontSize: '12px', minWidth: 0 },
            value: newCmd, placeholder: t.scriptsCmdPlaceholder ?? 'Shell command (e.g. npm run dev)…',
            onChange: e => setNewCmd(e.target.value), 'data-testid': 'scripts-cmd-input',
          }),
          h(Button, { label: t.save ?? 'Save', small: true, variant: 'primary', submit: true, disabled: Boolean(busy) || !newName.trim() || !newCmd.trim(), testId: 'scripts-save-submit' })),
        h('label', { className: 'as-muted', style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '11.5px', cursor: 'pointer' } },
          h('input', { type: 'checkbox', checked: newWorktreeHook, onChange: e => setNewWorktreeHook(e.target.checked), 'data-testid': 'scripts-worktree-hook-input' }),
          t.scriptsWorktreeHook ?? 'Auto-run on new Worktree / Race creation')) : null,

      scripts.length === 0 && !loading
        ? h('div', { className: 'as-muted', 'data-testid': 'scripts-empty' }, t.scriptsEmpty ?? 'No package.json / Makefile scripts detected. Save a custom script above to run dev servers or tests in 1 click.')
        : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
            ...scripts.map(sc => {
              const running = runs.find(r => r.script_id === sc.id && r.state === 'running');
              return h('div', { key: sc.id, className: 'as-list-row', 'data-testid': `script-row-${sc.id}` },
                h('strong', { style: { fontSize: '12.5px', flex: 'none' } }, sc.name),
                h('span', { className: 'as-chip', style: { fontSize: '10.5px', padding: '0 6px' } },
                  sc.inherited ? (t.scriptsInheritedBadge ?? 'inherited')
                    : sc.source === 'saved' ? (t.scriptsSavedBadge ?? 'saved')
                    : sc.source),
                sc.run_on_worktree ? h('span', { className: 'as-chip', 'data-tone': 'ok', style: { fontSize: '10.5px', padding: '0 6px' }, 'data-testid': `script-hook-badge-${sc.id}` }, `${t.scriptsWorktreeBadge ?? 'worktree hook'}`) : null,
                sc.preview_port ? h('span', { className: 'as-chip as-mono', style: { fontSize: '10.5px', padding: '0 6px' } }, `:${sc.preview_port}`) : null,
                h('span', { className: 'as-name as-mono as-muted', style: { fontSize: '11.5px' }, title: sc.raw_command || sc.command }, sc.raw_command || sc.command),
                running
                  ? h(Button, { label: `■ ${t.cockpitStopRun ?? 'Stop'}`, small: true, danger: true, disabled: Boolean(busy), onClick: () => void stopRun(running.run_id), testId: `script-stop-${sc.id}` })
                  : h(Button, { label: `▶ ${t.scriptsRunBtn ?? 'Run'}`, small: true, variant: 'primary', disabled: Boolean(busy), onClick: () => void runScript(sc), testId: `script-run-${sc.id}` }),
                sc.source === 'saved' && !sc.inherited
                  ? h(Button, { label: '×', small: true, variant: 'ghost', danger: true, disabled: Boolean(busy), onClick: () => void removeScript(sc.id), testId: `script-rm-${sc.id}` })
                  : null);
            })),

      runs.length > 0 ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '4px' } },
        h('div', { className: 'as-row', style: { gap: '4px', flexWrap: 'wrap' } },
          ...runs.slice(0, 6).map(r => h(Button, {
            key: r.run_id, small: true, pressed: activeRun?.run_id === r.run_id,
            label: `${r.state === 'running' ? '● ' : (r.exit_code === 0 ? '✓ ' : '✕ ')}${r.name}`,
            onClick: () => setActiveRunId(r.run_id), testId: `script-run-tab-${r.run_id}`,
          }))),
        activeRun ? h('div', { className: 'as-branch-panel', style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h('div', { className: 'as-row', style: { justifyContent: 'space-between' } },
            h('span', { className: 'as-mono', style: { fontSize: '11.5px' }, 'data-testid': 'script-run-status' },
              `${activeRun.trigger === 'worktree_setup' ? `${t.scriptsSetupTriggerBadge ?? 'setup hook'} · ` : ''}${activeRun.name} · ${t.scriptsState?.[activeRun.state] ?? activeRun.state}${activeRun.exit_code !== null && activeRun.exit_code !== undefined ? ` (${t.scriptsExitCode ? t.scriptsExitCode(activeRun.exit_code) : `exit ${activeRun.exit_code}`})` : ''}`),
            h('div', { className: 'as-actions' },
              activeRun.preview_port && onOpenPreviewPort ? h(Button, {
                label: `${t.wbTabPreview ?? 'Preview'} :${activeRun.preview_port}`, small: true, variant: 'primary',
                onClick: () => onOpenPreviewPort(activeRun.preview_port), testId: 'script-open-preview',
              }) : null,
              cleanScriptOutput ? h(Button, {
                label: t.terminalCopyBtn ?? 'Copy', small: true, variant: 'ghost',
                onClick: () => void copyScriptOutput(), testId: 'script-copy-output',
              }) : null,
              onSendPrompt && cleanScriptOutput ? h(Button, {
                label: `${t.terminalSendAgentBtn ?? 'Send to Agent'}`, small: true,
                variant: activeRun.exit_code && activeRun.exit_code !== 0 ? 'primary' : 'ghost',
                onClick: () => void sendScriptToAgent(), testId: 'script-send-agent',
              }) : null,
              activeRun.state === 'running' ? h(Button, {
                label: `■ ${t.cockpitStopRun ?? 'Stop'}`, small: true, danger: true,
                onClick: () => void stopRun(activeRun.run_id), testId: 'script-active-stop',
              }) : null)),
          h('pre', { className: 'as-ri-tool-out as-mono', style: { maxHeight: '220px', borderTop: '1px solid var(--as-soft)', paddingTop: '6px' }, 'data-testid': 'script-log-output' },
            cleanScriptOutput || (activeRun.state === 'running' ? (t.loading ?? 'Running…') : (t.scriptsNoOutput ?? '(no output)')))) : null) : null));
  };
}
