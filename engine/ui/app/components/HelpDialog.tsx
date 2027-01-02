import { ShortcutRows, type UpdateShortcut } from "./ShortcutRow.js";
import { useRef } from "preact/hooks";
import { useModalFocusTrap } from "./useModalFocusTrap.js";

export type { ShortcutMap } from "../preferences.js";
import type { ShortcutMap } from "../preferences.js";

export interface HelpDialogProps {
  readonly open: boolean;
  readonly shortcutsEnabled: boolean;
  readonly shortcuts: ShortcutMap;
  readonly onToggleShortcutsEnabled: (enabled: boolean) => void;
  readonly onUpdateShortcut: UpdateShortcut;
  readonly onClose: () => void;
  readonly returnFocusEl: HTMLElement | null;
  readonly fallbackFocusEl?: HTMLElement | null;
}

export function HelpDialog({
  open,
  shortcutsEnabled,
  shortcuts,
  onToggleShortcutsEnabled,
  onUpdateShortcut,
  onClose,
  returnFocusEl,
  fallbackFocusEl = null,
}: HelpDialogProps) {
  const modalRef = useRef<HTMLDivElement | null>(null);

  useModalFocusTrap(open, modalRef, onClose, returnFocusEl, fallbackFocusEl);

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
          <ShortcutRows shortcuts={shortcuts} update={onUpdateShortcut} />
        </div>
      </div>
    </div>
  );
}
