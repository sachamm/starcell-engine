import { DEFAULT_SHORTCUTS, formatShortcutEvent, type ShortcutAction, type ShortcutMap } from "../preferences.js";

const labels: Record<ShortcutAction, string> = {
  toggleView: "Toggle Map / List View", openLog: "Open Log", openSearch: "Open Search",
  openMove: "Open Move", openInspect: "Open Inspector", openRoster: "Open Roster",
  resetZoom: "Reset Zoom", togglePause: "Pause / Resume Playback", openDecision: "Open Decision Drawer",
  undo: "Undo Last Reversible Step", rewindPhase: "Rewind Phase",
  skipPlayback: "Skip Remaining Playback Beats", openHelp: "Open Help & Shortcuts",
};

export type UpdateShortcut = (action: ShortcutAction, value: string | null) => void;

export function ShortcutRow({ action, value, update }: {
  action: ShortcutAction; value: string | null; update: UpdateShortcut;
}) {
  const label = labels[action];
  return (
    <div class="sp-shortcut-row">
      <span>{label}</span>
      <input type="text" aria-label={label + " shortcut key"} value={value ?? ""} placeholder="Disabled"
        onFocus={e => e.currentTarget.select()}
        onKeyDown={e => {
          const chord = formatShortcutEvent(e);
          if (!chord && e.key !== "Backspace" && e.key !== "Delete") return;
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) update(action, chord);
        }}
        onInput={e => {
          const text = e.currentTarget.value;
          e.currentTarget.value = value ?? "";
          update(action, text || null);
        }} />
      <button type="button" aria-label={"Disable " + label} onClick={() => update(action, null)}>Disable</button>
      <button type="button" aria-label={"Reset " + label} onClick={() => update(action, DEFAULT_SHORTCUTS[action])}>Reset</button>
    </div>
  );
}

export function ShortcutRows({ shortcuts, update }: { shortcuts: ShortcutMap; update: UpdateShortcut }) {
  return (Object.keys(labels) as ShortcutAction[]).map(action =>
    <ShortcutRow key={action} action={action} value={shortcuts[action]} update={update} />);
}
