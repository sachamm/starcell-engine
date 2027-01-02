import { useEffect, useRef, useState } from "preact/hooks";
import {
  ALL_SAVE_SLOT_IDS,
  AUTOSAVE_SLOT_ID,
  MANUAL_SLOT_IDS,
  isAutosaveSlotId,
  slotRoleLabel,
  type LegacySlotMetadata,
} from "../../view-model/save-slots.js";
import { useModalFocusTrap } from "./useModalFocusTrap.js";

export interface SaveSlotsModalProps {
  readonly open: boolean;
  readonly canSaveCurrent: boolean;
  readonly slots: readonly LegacySlotMetadata[];
  readonly captureHandle?: (slotId: string) => string;
  readonly rows?: readonly import("../storage.js").SlotRow[];
  readonly recovered?: readonly Pick<import("../storage.js").RecoveredSave, "id" | "groupKey" | "reason">[];
  readonly onExportRecovered?: (id: string) => void;
  readonly onRetryRecovered?: (id: string) => void;
  readonly onDiscardRecovered?: (id: string, confirmed: boolean) => void;
  readonly onRestore?: (id: string, handle?: string) => void;
  readonly onResolve?: (id: string, choice: "keep_local" | "use_desktop", handle?: string) => void;
  readonly onExportSlot?: (id: string) => void;
  readonly onSaveToSlot: (
    slotId: string,
    label: string,
    overwrite: boolean,
    observationHandleId?: string,
  ) => void;
  readonly onLoadFromSlot: (slotId: string, role?: "insurgent" | "hegemony") => void;
  readonly onDeleteSlot: (slotId: string, observationHandleId?: string) => void;
  readonly onExportFile: () => void;
  readonly onTriggerImportFile: () => void;
  readonly onClose: () => void;
}

export function SaveSlotsModal({
  open,
  captureHandle,
  rows,
  recovered,
  onExportRecovered,
  onRetryRecovered,
  onDiscardRecovered,
  onResolve,
  onRestore,
  onExportSlot,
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
  const [pending, setPending] = useState<{
    id: string;
    handle?: string | undefined;
    action: "delete" | "overwrite" | "discard";
  } | null>(null);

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
          {ALL_SAVE_SLOT_IDS.map((slotId) => {
            const isAuto = isAutosaveSlotId(slotId);
            const handle = captureHandle?.(slotId);
            const row = rows?.find((r) => r.slotId === slotId);
            const blocked = row?.localCorruptBlocked || row?.reconciliationDeferred || row?.versionRejected;
            const label =
              slotId === AUTOSAVE_SLOT_ID
                ? "Autosave"
                : isAuto
                  ? "Autosave (New Match)"
                  : `Slot ${MANUAL_SLOT_IDS.indexOf(slotId) + 1}`;
            const meta = row?.metadata ?? slotById.get(slotId) ?? null;
            const isConfirming = pending?.id === slotId && pending.action !== "discard";

            return (
              <div key={slotId} class="sp-save-slot-card">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                  <strong>{label}</strong>
                  {isAuto && <span class="sp-pill">Auto</span>}
                </div>

                {meta !== null ? (
                  <div class="sp-muted" style="font-size:12px;">
                    <div>
                      <strong>{meta.scenarioName}</strong>
                    </div>
                    <div>{`${slotRoleLabel(meta.role)} · Turn ${meta.turn}/${meta.turnLimit} · ${meta.difficulty}`}</div>
                    <div>{meta.savedAtIso ? new Date(meta.savedAtIso).toLocaleString() : "Date unknown"}</div>
                  </div>
                ) : (
                  <div class="sp-muted" style="font-size:12px;">
                    Empty slot
                  </div>
                )}

                <div class="sp-chip-row" style="margin-top:auto;">
                  {row?.desktopOnlyLocalQuotaDeferred && (
                    <span class="sp-pill">Desktop only · Local storage full</span>
                  )}
                  {row?.localCorruptBlocked && onRestore && (
                    <button
                      type="button"
                      aria-label={`Restore ${label} from desktop`}
                      onClick={() => onRestore(slotId, handle)}
                    >
                      Restore from desktop
                    </button>
                  )}
                  {row?.reconciliationDeferred && !row.localCorruptBlocked && onResolve && (
                    <>
                      <button
                        type="button"
                        aria-label={`Keep local ${label}`}
                        onClick={() => onResolve(slotId, "keep_local", handle)}
                      >
                        Keep local
                      </button>
                      <button
                        type="button"
                        aria-label={`Use desktop ${label}`}
                        onClick={() => onResolve(slotId, "use_desktop", handle)}
                      >
                        Use desktop
                      </button>
                    </>
                  )}
                  {blocked && onExportSlot && (
                    <button type="button" aria-label={`Export ${label}`} onClick={() => onExportSlot(slotId)}>
                      Export
                    </button>
                  )}
                  {!blocked && !isConfirming && meta?.role === "unresolved" && (
                    <fieldset>
                      <legend>Side unknown · Choose your side</legend>
                      {(["insurgent", "hegemony"] as const).map((role) => (
                        <button
                          type="button"
                          key={role}
                          aria-label={`Load ${label} as ${slotRoleLabel(role)}`}
                          onClick={() => onLoadFromSlot(slotId, role)}
                        >
                          {slotRoleLabel(role)}
                        </button>
                      ))}
                    </fieldset>
                  )}
                  {!blocked && !isConfirming && meta !== null && meta.role !== "unresolved" && (
                    <button
                      type="button"
                      class="sp-btn-xs sp-btn-primary"
                      onClick={() => onLoadFromSlot(slotId)}
                    >
                      Load
                    </button>
                  )}

                  {(isConfirming || (canSaveCurrent && !isAuto && !blocked)) &&
                    (isConfirming ? (
                      <>
                        <button
                          type="button"
                          class="sp-btn-xs sp-btn-alert"
                          onClick={() => {
                            setPending(null);
                            if (pending.action === "delete") onDeleteSlot(slotId, pending.handle);
                            else onSaveToSlot(slotId, label, true, pending.handle);
                          }}
                        >
                          {pending.action === "delete" ? "Confirm Delete" : "Confirm Overwrite"}
                        </button>
                        <button type="button" class="sp-btn-xs" onClick={() => setPending(null)}>
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        class="sp-btn-xs"
                        onClick={() => {
                          if (meta !== null) {
                            setPending({ id: slotId, handle, action: "overwrite" });
                          } else {
                            onSaveToSlot(slotId, label, false, handle);
                          }
                        }}
                      >
                        {meta !== null ? "Overwrite" : "Save"}
                      </button>
                    ))}

                  {!isConfirming && meta !== null && (
                    <button
                      type="button"
                      class="sp-btn-xs"
                      aria-label={`Delete ${label}`}
                      onClick={() => setPending({ id: slotId, handle, action: "delete" })}
                    >
                      Delete
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {!!recovered?.length && (
          <section aria-label="Recovered saves">
            <h3>Recovered saves</h3>
            {recovered.map((item, index) => {
              const name = "recovered save " + (index + 1) + " · " + item.groupKey;
              return (
                <div class="sp-chip-row" key={item.id}>
                  <span>
                    {item.groupKey} · {item.reason}
                  </span>
                  <button
                    type="button"
                    aria-label={"Export " + name}
                    onClick={() => onExportRecovered?.(item.id)}
                  >
                    Export
                  </button>
                  <button
                    type="button"
                    aria-label={"Retry " + name}
                    onClick={() => onRetryRecovered?.(item.id)}
                  >
                    Retry
                  </button>
                  {pending?.action === "discard" && pending.id === item.id ? (
                    <>
                      <button
                        type="button"
                        aria-label={"Confirm discard " + name}
                        onClick={() => {
                          setPending(null);
                          modalRef.current?.querySelector("button")?.focus();
                          onDiscardRecovered?.(item.id, true);
                        }}
                      >
                        Confirm Discard
                      </button>
                      <button type="button" onClick={() => setPending(null)}>
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      aria-label={"Discard " + name}
                      onClick={() => setPending({ id: item.id, action: "discard" })}
                    >
                      Discard
                    </button>
                  )}
                </div>
              );
            })}
          </section>
        )}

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
