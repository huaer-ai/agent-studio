// Shared zero-plaintext inline CredentialRef status + password entry widget (v1.1).
// Inlined into profiles-tab.mjs and workspaces-tab.mjs via assets.mjs; top-level identifiers use `si` / `SI_` prefix.

export const SI_REF_RE = /^AGENT_STUDIO_[A-Z0-9_]{1,100}$/;

export async function siFetchCredentialStatus(call, rawRefs = []) {
  const refs = [...new Set((rawRefs ?? []).map(r => String(r ?? '').trim()).filter(r => SI_REF_RE.test(r)))].slice(0, 50);
  if (refs.length === 0 || typeof call !== 'function') return {};
  try {
    const res = await call('credential.describe', { refs });
    return res && typeof res === 'object' ? res : {};
  } catch (err) {
    void err;
    return {};
  }
}

export function createSecretRefInput({ React, call, Button }) {
  const h = React.createElement;
  const { useState, useEffect = () => {} } = React;

  return function SecretRefInput({
    t,
    label,
    refName = '',
    onChangeRef = null,
    defaultRef = '',
    value = '',
    onChangeValue = null,
    configured = null,
    onSaved = null,
    disabled = false,
    inlineSave = true,
    compact = false,
    placeholder = '',
    testIdPrefix = 'secret',
  }) {
    const [saving, setSaving] = useState(false);
    const [savedMsg, setSavedMsg] = useState(false);
    const [saveErr, setSaveErr] = useState(null);
    const cleanRef = String(refName ?? '').trim();
    const effectiveRef = cleanRef || String(defaultRef ?? '').trim();
    const refValid = SI_REF_RE.test(effectiveRef);
    const isSet = configured === true || savedMsg;

    useEffect(() => { setSavedMsg(false); setSaveErr(null); }, [effectiveRef]);

    const saveInline = async () => {
      const secret = String(value ?? '').trim();
      if (!secret || !refValid || saving || disabled) return;
      setSaving(true);
      setSaveErr(null);
      try {
        if (!cleanRef && defaultRef && onChangeRef) onChangeRef(defaultRef);
        await call('credential.set', { ref: effectiveRef, value: secret });
        onChangeValue?.('');
        setSavedMsg(true);
        await onSaved?.(effectiveRef);
      } catch (err) {
        setSaveErr(err?.message || err?.code || String(err));
      } finally {
        setSaving(false);
      }
    };

    return h('div', { className: compact ? 'as-secret-row is-compact' : 'as-secret-row', 'data-testid': `${testIdPrefix}-box` },
      label || onChangeRef ? h('div', { className: 'as-head', style: { gap: '6px' } },
        label ? h('span', { className: 'as-label', style: { fontSize: '12px', fontWeight: 500 } }, label) : null,
        onChangeRef ? h('input', {
          className: 'as-input as-mono', style: { flex: '1 1 180px', maxWidth: '280px', padding: '3px 7px', fontSize: '12px' },
          value: refName ?? '', placeholder: defaultRef || 'AGENT_STUDIO_SECRET_KEY', disabled,
          'data-testid': `${testIdPrefix}-ref`,
          onChange: e => { setSavedMsg(false); onChangeRef(e.target.value.toUpperCase()); },
        }) : (effectiveRef ? h('code', { className: 'as-mono as-muted' }, effectiveRef) : null),
        refValid ? h('span', {
          className: 'as-chip',
          'data-tone': isSet ? 'ok' : 'warn',
          'data-testid': `${testIdPrefix}-status`,
          'data-configured': String(isSet),
        }, isSet ? `✓ ${t.secretSet ?? 'Configured'}` : (t.secretUnset ?? 'Not set')) : null) : null,
      h('div', { className: 'as-actions', style: { flexWrap: 'nowrap' } },
        h('input', {
          type: 'password',
          className: 'as-input as-grow',
          style: compact ? { padding: '4px 8px', fontSize: '12px' } : undefined,
          autoComplete: 'new-password',
          value: value ?? '',
          disabled: disabled || saving,
          placeholder: isSet ? (t.secretKeepHint ?? 'Configured · leave blank to keep') : (placeholder || t.secretPlaceholder || 'Paste secret…'),
          'data-testid': `${testIdPrefix}-value`,
          onChange: e => { setSaveErr(null); onChangeValue?.(e.target.value); },
          onKeyDown: e => { if (inlineSave && e.key === 'Enter') { e.preventDefault(); void saveInline(); } },
        }),
        inlineSave ? h(Button, {
          label: saving ? (t.loading ?? 'Saving…') : (t.secretSaveBtn ?? 'Save key'),
          small: true,
          disabled: disabled || saving || !String(value ?? '').trim() || !refValid,
          onClick: saveInline,
          testId: `${testIdPrefix}-save`,
        }) : null),
      cleanRef && !refValid ? h('div', { className: 'as-muted', style: { color: 'var(--as-danger)', fontSize: '11.5px' }, role: 'alert', 'data-testid': `${testIdPrefix}-ref-invalid` },
        t.secretRefRuleHint ?? 'Credential ref must match AGENT_STUDIO_* (A–Z, 0–9, _).') : null,
      savedMsg ? h('div', { className: 'as-muted', style: { color: 'var(--as-ok)' }, 'data-testid': `${testIdPrefix}-saved` }, `✓ ${t.secretSaved ?? 'Saved to CredentialStore'}`) : null,
      saveErr ? h('div', { className: 'as-muted', style: { color: 'var(--as-danger)' }, role: 'alert', 'data-testid': `${testIdPrefix}-error` }, saveErr) : null);
  };
}
