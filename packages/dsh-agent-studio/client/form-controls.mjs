export function createFormControls(React) {
  const { createElement, useEffect, useLayoutEffect, useRef, useState } = React;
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

  function TextInput({ value, onChange, testId, placeholder, type, autoFocus, ariaLabel, required, list, disabled, mono }) {
    const field = React.useContext(FieldContext);
    return createElement('input', {
      className: mono ? 'as-input as-mono' : 'as-input', type: type ?? 'text', value, placeholder, autoFocus, required, list, disabled, ...field,
      'aria-label': ariaLabel, onChange: event => onChange(event.target.value), 'data-testid': testId, autoComplete: 'off', spellCheck: false,
    });
  }

  function Menu({ label, testId, items }) {
    const [open, setOpen] = useState(false);
    const ref = useRef(null), trigger = useRef(null), startLast = useRef(false);
    const id = React.useId();
    const choices = () => [...ref.current.querySelectorAll('[role="menuitem"]:not(:disabled)')];
    const close = () => { setOpen(false); trigger.current?.focus(); };
    const show = last => { startLast.current = last; setOpen(true); };
    useLayoutEffect(() => {
      if (!open) return;
      const anchor = ref.current;
      const panel = anchor.closest('.as-page');
      const list = anchor.querySelector('[role="menu"]');
      // #145: measure above first so inserting the popup at the bottom cannot
      // extend the scroll range and move the trigger before we decide where it fits.
      const place = () => {
        const bounds = panel.getBoundingClientRect();
        const button = anchor.getBoundingClientRect();
        const needed = list.getBoundingClientRect().height + parseFloat(getComputedStyle(list).marginTop);
        const fitsBelow = bounds.bottom - button.bottom >= needed;
        const fitsAbove = button.top - bounds.top >= needed;
        list.toggleAttribute('data-below', fitsBelow || !fitsAbove);
      };
      place();
      const resize = new ResizeObserver(place);
      resize.observe(panel);
      resize.observe(list);
      choices().at(startLast.current ? -1 : 0)?.focus();
      const away = event => { if (!ref.current?.contains(event.target)) setOpen(false); };
      document.addEventListener('pointerdown', away);
      return () => {
        resize.disconnect();
        document.removeEventListener('pointerdown', away);
      };
    }, [open]);
    const onKeyDown = event => {
      const key = event.key;
      if (!open) {
        if (key === 'ArrowDown' || key === 'ArrowUp') { event.preventDefault(); show(key === 'ArrowUp'); }
        return;
      }
      // Return to the trigger before the browser advances Tab/Shift+Tab.
      if (key === 'Tab') { close(); return; }
      if (!['ArrowUp', 'ArrowDown', 'Home', 'End', 'Escape'].includes(key)) return;
      event.preventDefault(); event.stopPropagation();
      if (key === 'Escape') { close(); return; }
      const list = choices(), index = list.indexOf(document.activeElement);
      if (list.length) list[key === 'Home' ? 0 : key === 'End' ? list.length - 1 : (index + (key === 'ArrowUp' ? -1 : 1) + list.length) % list.length].focus();
    };
    return createElement('div', { className: 'as-menu', ref, onKeyDown },
      createElement('button', {
        ref: trigger, type: 'button', className: 'as-btn as-btn-ghost', onClick: () => (open ? close() : show(false)),
        'aria-haspopup': 'menu', 'aria-expanded': String(open), 'aria-controls': open ? id : undefined,
        'aria-label': label, title: label, 'data-testid': testId,
      }, '⋯'),
      open ? createElement('div', { id, className: 'as-menu-list', role: 'menu', 'aria-label': label }, ...items.map(item => createElement('button', {
        key: item.testId, type: 'button', role: 'menuitem', tabIndex: -1,
        className: `as-menu-item${item.danger ? ' as-danger' : ''}`, disabled: item.disabled,
        'data-testid': item.testId, onClick: () => { close(); item.onClick(); },
      }, item.label))) : null);
  }

  return { useFormOpener, Field, TextInput, Menu };
}
