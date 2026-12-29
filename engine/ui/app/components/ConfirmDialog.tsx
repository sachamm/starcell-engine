import { useRef } from "preact/hooks";
import { useModalFocusTrap } from "./useModalFocusTrap.js";

export interface ConfirmDialogProps {
  readonly open: boolean;
  readonly title: string;
  readonly message: string;
  readonly confirmLabel: string;
  readonly cancelLabel?: string;
  readonly destructive?: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel,
  cancelLabel = "Cancel",
  destructive = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const modalRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap(open, modalRef, onCancel, null, null);

  if (!open) {
    return null;
  }

  return (
    <div
      class="sp-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div
        ref={modalRef}
        class="sp-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sp-confirm-title"
        style="max-width:440px;"
      >
        <header style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <h2 id="sp-confirm-title" style="margin:0;font-size:16px;">
            {title}
          </h2>
        </header>
        <p style="margin:0;">{message}</p>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:8px;">
          <button type="button" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            type="button"
            class={destructive ? "sp-btn-alert" : "sp-btn-primary"}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
