export function createFormControls(React) {
  const { createElement, useEffect, useRef } = React;
  const FieldContext = React.createContext(null);

  // Launch buttons are unmounted while a form is open. Use the remounted button,
  // not the detached element, and never take focus on the initial panel load.
  function useFormOpener(adding) {
    const button = useRef(null), previous = useRef(adding);
    useEffect(() => {
      if (previous.current && !adding) button.current?.focus();
      previous.current = adding;
    }, [adding]);
    return button;
  }

  function Field({ label, children, wide, help, invalid, asDiv }) {
    const id = React.useId();
    const props = { 'aria-labelledby': id, 'aria-describedby': help ? `${id}-hint` : undefined, 'aria-invalid': invalid || undefined };
    // A directory has a nested input and a separate Browse button. Only the
    // input inherits the field hints; native selects and textareas are direct.
    const control = children.type === 'select' || children.type === 'textarea' ? React.cloneElement(children, props) : children;
    return createElement(asDiv ? 'div' : 'label', { className: `as-field${wide ? ' as-wide' : ''}` },
      createElement('span', { id }, label),
      createElement(FieldContext.Provider, { value: props }, control),
      help ? createElement('span', { id: `${id}-hint`, style: invalid ? { color: 'var(--as-danger)' } : undefined }, help) : null);
  }

  function TextInput({ value, onChange, testId, placeholder, type, autoFocus, ariaLabel, required }) {
    const field = React.useContext(FieldContext);
    return createElement('input', {
      className: 'as-input', type: type ?? 'text', value, placeholder, autoFocus, required, ...field,
      'aria-label': ariaLabel, onChange: event => onChange(event.target.value), 'data-testid': testId, autoComplete: 'off', spellCheck: false,
    });
  }

  return { useFormOpener, Field, TextInput };
}
