import { useEffect, useId, useRef } from 'react';
import { GO_SHORTCUTS, SCREEN_SHORTCUTS } from '../../app/shortcuts';

export interface ShortcutHelpProps {
  open: boolean;
  onClose: () => void;
}

const OTHER_SHORTCUTS: readonly { keys: readonly string[]; label: string }[] = [
  { keys: ['/'], label: 'Focus search or filter' },
  { keys: ['?'], label: 'Show this shortcut help' },
  { keys: ['Esc'], label: 'Close help and dialogs' },
];

function KeyRow({ keys, label }: { keys: readonly string[]; label: string }) {
  return (
    <li>
      <span className="shortcut-keys">
        {keys.map((key) => <kbd key={key}>{key}</kbd>)}
      </span>
      <span>{label}</span>
    </li>
  );
}

/** Keyboard shortcut reference; native <dialog> keeps the page inert while open. */
export function ShortcutHelp({ open, onClose }: ShortcutHelpProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open && !element.open) {
      if (typeof element.showModal === 'function') element.showModal();
      else element.setAttribute('open', '');
      element.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    } else if (!open && element.open) {
      if (typeof element.close === 'function') element.close();
      else element.removeAttribute('open');
    }
  }, [open]);

  return (
    <dialog
      ref={dialog}
      className="dialog shortcut-help"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClose={onClose}
    >
      <div className="dialog-body">
        <h2 id={titleId} className="dialog-title">Keyboard shortcuts</h2>
        <div className="shortcut-groups">
          <section className="shortcut-group" aria-label="Go to screen">
            <h3>Go to screen</h3>
            <ul className="shortcut-list">
              {SCREEN_SHORTCUTS.map((shortcut) => (
                <KeyRow key={shortcut.key} keys={[shortcut.key]} label={shortcut.label} />
              ))}
            </ul>
          </section>
          <section className="shortcut-group" aria-label="Go to agents or workflow">
            <h3>Go to</h3>
            <ul className="shortcut-list">
              {GO_SHORTCUTS.map((shortcut) => (
                <KeyRow key={shortcut.key} keys={['g', shortcut.key]} label={shortcut.label} />
              ))}
            </ul>
          </section>
          <section className="shortcut-group" aria-label="Other shortcuts">
            <h3>Other</h3>
            <ul className="shortcut-list">
              {OTHER_SHORTCUTS.map((shortcut) => (
                <KeyRow key={shortcut.keys.join('+')} keys={shortcut.keys} label={shortcut.label} />
              ))}
            </ul>
          </section>
        </div>
        <div className="dialog-actions">
          <button type="button" className="btn btn-primary" onClick={onClose} data-autofocus>
            Close
          </button>
        </div>
      </div>
    </dialog>
  );
}
