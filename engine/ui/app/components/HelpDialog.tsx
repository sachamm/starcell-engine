import { useEffect, useRef } from "preact/hooks";

export interface ShortcutMap {
  readonly toggleView: string;
  readonly openDecision: string;
  readonly undo: string;
  readonly openHelp: string;
  readonly skipPlayback: string;
}

export interface HelpDialogProps {
  readonly open: boolean;
  readonly shortcutsEnabled: boolean;
  readonly shortcuts: ShortcutMap;
  readonly onToggleShortcutsEnabled: (enabled: boolean) => void;
  readonly onUpdateShortcut: (key: keyof ShortcutMap, value: string) => void;
  readonly onClose: () => void;
  readonly returnFocusEl: HTMLElement | null;
}

export function HelpDialog({
  open,
  shortcutsEnabled,
  shortcuts,
  onToggleShortcutsEnabled,
  onUpdateShortcut,
  onClose,
  returnFocusEl,
}: HelpDialogProps) {
  const modalRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) {
      returnFocusEl?.focus();
      return;
    }
    const container = modalRef.current;
    if (container === null) return;
    const focusables = container.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), select:not([disabled])',
    );
    focusables[0]?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onClose, returnFocusEl]);

  if (!open) {
    return null;
  }

  return (
    <div
      class="sp-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={modalRef}
        class="sp-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sp-help-title"
      >
        <header style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <h2 id="sp-help-title" style="margin:0;font-size:16px;">
            Help & Keyboard Shortcuts
          </h2>
          <button type="button" onClick={onClose}>
            Close
          </button>
        </header>

        <p style="margin:0;" class="sp-muted">
          Single-key shortcuts can be disabled or remapped below and are always ignored while typing
          in text fields.
        </p>

        <label style="display:flex;align-items:center;gap:8px;min-height:36px;cursor:pointer;">
          <input
            type="checkbox"
            checked={shortcutsEnabled}
            onChange={(e) => onToggleShortcutsEnabled((e.currentTarget as HTMLInputElement).checked)}
          />
          <span>Enable single-key shortcuts</span>
        </label>

        <div class="sp-section">
          <h4>Remap Keys</h4>
          {(
            [
              ["toggleView", "Toggle Map / List View"],
              ["openDecision", "Open Decision Drawer"],
              ["undo", "Undo Last Reversible Step"],
              ["skipPlayback", "Skip Remaining Playback Beats"],
              ["openHelp", "Open Help & Shortcuts"],
            ] as const
          ).map(([id, label]) => (
            <label
              key={id}
              style="display:flex;justify-content:space-between;align-items:center;gap:8px;"
            >
              <span>{label}</span>
              <input
                type="text"
                maxLength={1}
                style="width:52px;text-align:center;"
                aria-label={`${label} shortcut key`}
                value={shortcuts[id]}
                onInput={(e) => {
                  const val = (e.currentTarget as HTMLInputElement).value.trim().slice(0, 1);
                  if (val.length === 1) {
                    onUpdateShortcut(id, val.toLowerCase());
                  }
                }}
              />
            </label>
          ))}
        </div>
      </div>
    </div>
  );
}
