// Inline Mechanical Read-Only Verifier Drawer for WorkspacesTab (Phase B · M6; inlined into /agent-studio-assets/workspaces-tab.mjs).
export function createVerifierDrawer({ React, call, Button, Problem }) {
  const h = React.createElement;
  const { useState, useRef, useEffect } = React;

  return function VerifierDrawer({ t, workspace, onClose }) {
    const isZhUi = /[\u4e00-\u9fff]/.test(String(t?.verifierSubmit ?? ''));
    const defaultPrompt = isZhUi
      ? '请审查近期改动，必要时在 /tmp 中运行测试，并汇报任何正确性或安全隐患。'
      : 'Review recent changes, run tests in /tmp if needed, and report any correctness or security issues.';
    const [backend, setBackend] = useState('codex');
    const [model, setModel] = useState('');
    const [prompt, setPrompt] = useState(defaultPrompt);
    const [running, setRunning] = useState(false);
    const [result, setResult] = useState(null);
    const [error, setError] = useState(null);
    const alive = useRef(true);

    useEffect(() => {
      alive.current = true;
      return () => { alive.current = false; };
    }, [workspace.workspace_id]);

    const startVerify = async () => {
      if (running) return;
      setRunning(true);
      setError(null);
      setResult(null);
      try {
        const res = await call('verifier.run', {
          workspace_id: workspace.workspace_id,
          backend,
          ...(model.trim() ? { model: model.trim() } : {}),
          ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
        });
        if (alive.current) setResult(res);
      } catch (err) {
        if (alive.current) setError(err);
      } finally {
        if (alive.current) setRunning(false);
      }
    };

    const tone = result?.verdict === 'pass' ? 'ok' : result?.verdict === 'fail' ? 'bad' : 'warn';

    return h('div', { className: 'as-note', style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px' }, 'data-testid': 'verifier-drawer' },
      h('div', { className: 'as-head' },
        h('strong', { className: 'as-title as-grow' }, t.verifierTitle ?? 'Read-Only Verifier (:ro Sandbox)'),
        h(Button, { label: t.close ?? 'Close', small: true, variant: 'ghost', onClick: onClose, testId: 'verifier-close-drawer' })),
      h('div', { className: 'as-muted' }, t.verifierHint ?? 'Mounts /workspace physically read-only (:ro) inside a separate --network none container.'),
      error ? h(Problem, { t, error, testId: 'verifier-error' }) : null,
      h('div', { className: 'as-row', style: { flexWrap: 'nowrap' } },
        h('select', { className: 'as-input', style: { width: 'auto', flex: 'none' }, value: backend, onChange: e => setBackend(e.target.value), 'data-testid': 'verifier-backend' },
          ...['codex', 'claude-code', 'dsh', 'agy', 'opencode'].map(b => h('option', { key: b, value: b }, b))),
        h('input', {
          className: 'as-input as-grow', value: model, placeholder: t.verifierModelPlaceholder ?? 'Model (optional override)',
          onChange: e => setModel(e.target.value), 'data-testid': 'verifier-model',
        }),
        h(Button, {
          label: running ? (t.loading ?? 'Verifying…') : (t.verifierSubmit ?? 'Run :ro Verifier'),
          small: true, variant: 'primary', disabled: running,
          onClick: startVerify, testId: 'verifier-submit',
        })),
      h('textarea', {
        className: 'as-input', rows: 2, value: prompt,
        onChange: e => setPrompt(e.target.value), 'data-testid': 'verifier-prompt',
      }),
      result ? h('div', { className: 'as-note', 'data-tone': tone, 'data-testid': 'verifier-result' },
        h('div', { className: 'as-head' },
          h('strong', null, t.verifierVerdictLabel ? t.verifierVerdictLabel(String(result.verdict ?? 'needs_human').toUpperCase()) : `Verdict: ${String(result.verdict ?? 'needs_human').toUpperCase()}`),
          h('span', { className: 'as-chip as-mono' }, result.workspace_read_only ? '/workspace:ro' : 'unknown')),
        h('div', { style: { marginTop: '4px' } }, result.summary),
        Array.isArray(result.findings) && result.findings.length > 0
          ? h('ul', { style: { margin: '6px 0 0 18px', padding: 0 } }, ...result.findings.map((f, i) => h('li', { key: i }, f)))
          : null) : null);
  };
}
