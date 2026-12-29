import { useEffect, useRef, useState } from "preact/hooks";
import {
  ALL_SAVE_SLOT_IDS,
  AUTOSAVE_SLOT_ID,
  type SaveSlotMetadata,
} from "../../view-model/save-slots.js";
import { useModalFocusTrap } from "./useModalFocusTrap.js";

export interface SaveSlotsModalProps {
  readonly open: boolean;
  readonly canSaveCurrent: boolean;
  readonly slots: readonly SaveSlotMetadata[];
  readonly onSaveToSlot: (slotId: string, label: string, overwrite: boolean) => void;
  readonly onLoadFromSlot: (slotId: string) => void;
  readonly onDeleteSlot: (slotId: string) => void;
  readonly onExportFile: () => void;
  readonly onTriggerImportFile: () => void;
  readonly onClose: () => void;
}

export function SaveSlotsModal({
  open,
  canSaveCurrent,
  slots,
  onSaveToSlot,
  onLoadFromSlot,
  onDeleteSlot,
  onExportFile,
  onTriggerImportFile,
  onClose,
}: SaveSlotsModalProps) {
  const modalRef = useRef<HTMLDivElement | null>(null);
  const [pending, setPending] = useState<{ id: string; action: "delete" | "overwrite" } | null>(null);

  useModalFocusTrap(open, modalRef, onClose, null, null);

  useEffect(() => {
    if (!open) {
      setPending(null);
    }
  }, [open]);

  if (!open) {
    return null;
  }

  const slotById = new Map(slots.map((s) => [s.slotId, s]));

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
        class="sp-modal sp-modal-wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sp-saves-title"
        data-testid="save-slots-modal"
      >
        <header style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <h2 id="sp-saves-title" style="margin:0;font-size:17px;">
            Save &amp; Load Operations
          </h2>
          <button type="button" onClick={onClose}>
            Close
          </button>
        </header>

        <p class="sp-muted" style="margin:0;font-size:12px;">
          Each save records confirmed orders on this device. Export a .scsave file to keep a backup.
        </p>

        <div class="sp-save-grid">
          {ALL_SAVE_SLOT_IDS.map((slotId, idx) => {
            const isAuto = slotId === AUTOSAVE_SLOT_ID;
            const label = isAuto ? "Autosave" : `Slot ${idx}`;
            const meta = slotById.get(slotId) ?? null;
            const isConfirming = pending?.id === slotId;

            return (
              <div key={slotId} class="sp-save-slot-card">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                  <strong>{label}</strong>
                  {isAuto && <span class="sp-pill">Auto</span>}
                </div>

                {meta !== null ? (
                  <div class="sp-muted" style="font-size:12px;">
                    <div><strong>{meta.scenarioName}</strong></div>
                    <div>{`${meta.role === "insurgent" ? "Insurgent" : "Hegemony"} · Turn ${meta.turn}/${meta.turnLimit} · ${meta.difficulty}`}</div>
                    <div>{new Date(meta.savedAtIso).toLocaleString()}</div>
                  </div>
                ) : (
                  <div class="sp-muted" style="font-size:12px;">Empty slot</div>
                )}

                <div class="sp-chip-row" style="margin-top:auto;">
                  {!isConfirming && meta !== null && (
                    <button
                      type="button"
                      class="sp-btn-xs sp-btn-primary"
                      onClick={() => onLoadFromSlot(slotId)}
                    >
                      Load
                    </button>
                  )}

                  {(isConfirming || (canSaveCurrent && !isAuto)) && (
                    isConfirming ? (
                      <>
                        <button
                          type="button"
                          class="sp-btn-xs sp-btn-alert"
                          onClick={() => {
                            setPending(null);
                            if (pending.action === "delete") onDeleteSlot(slotId);
                            else onSaveToSlot(slotId, label, true);
                          }}
                        >
                          {pending.action === "delete" ? "Confirm Delete" : "Confirm Overwrite"}
                        </button>
                        <button
                          type="button"
                          class="sp-btn-xs"
                          onClick={() => setPending(null)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        class="sp-btn-xs"
                        onClick={() => {
                          if (meta !== null) {
                            setPending({ id: slotId, action: "overwrite" });
                          } else {
                            onSaveToSlot(slotId, label, false);
                          }
                        }}
                      >
                        {meta !== null ? "Overwrite" : "Save"}
                      </button>
                    )
                  )}

                  {!isConfirming && meta !== null && (
                    <button
                      type="button"
                      class="sp-btn-xs"
                      aria-label={`Delete ${label}`}
                      onClick={() => setPending({ id: slotId, action: "delete" })}
                    >
                      Delete
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <footer style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-top:6px;">
          {canSaveCurrent ? (
            <div style="display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;width:100%;">
              <button type="button" onClick={onExportFile}>
                Export .scsave File
              </button>
              <button type="button" onClick={onTriggerImportFile}>
                Import .scsave File
              </button>
            </div>
          ) : (
            <span class="sp-muted" style="font-size:12px;">
              Start or load an operation to transfer a .scsave file.
            </span>
          )}
        </footer>
      </div>
    </div>
  );
}
