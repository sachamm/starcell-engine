import { PLAYBACK_SPEEDS, type PlaybackSpeed } from "../view-model/playback.js";
import type { ShortcutMap } from "./components/HelpDialog.js";
import { getSafeLocalStorage } from "./storage.js";

const key = "starcell_interface_v1";
const defaults: ShortcutMap = {
  toggleView: "l", openDecision: "d", undo: "u", openHelp: "?", skipPlayback: "s",
};

interface Preferences {
  speed: PlaybackSpeed;
  tooltips: boolean;
  shortcutsEnabled: boolean;
  shortcuts: ShortcutMap;
  illustrated: boolean;
}

const actions = Object.keys(defaults) as (keyof ShortcutMap)[];

// A previously assigned key swaps places, keeping both commands reachable.
export function rebind(current: ShortcutMap, action: keyof ShortcutMap, value: string): ShortcutMap {
  const other = actions.find(k => current[k] === value);
  const next = { ...current, [action]: value };
  if (other) next[other] = current[action];
  return next;
}

export function readPreferences(): Preferences {
  const fallback: Preferences = {
    speed: "Normal", tooltips: true, shortcutsEnabled: true, shortcuts: defaults, illustrated: true,
  };
  try {
    const stored = JSON.parse(getSafeLocalStorage()?.getItem(key) ?? "{}") as Partial<Preferences>;
    const keys = stored.shortcuts;
    return {
      speed: stored.speed && PLAYBACK_SPEEDS.includes(stored.speed) ? stored.speed : "Normal",
      tooltips: stored.tooltips !== false,
      shortcutsEnabled: stored.shortcutsEnabled !== false,
      illustrated: stored.illustrated !== false,
      shortcuts: keys && actions.every(k => typeof keys[k] === "string" && /^\S$/.test(keys[k]))
        && new Set(actions.map(k => keys[k])).size === actions.length ? keys : defaults,
    };
  } catch { return fallback; }
}

export function writePreferences(value: Preferences) {
  try { getSafeLocalStorage()?.setItem(key, JSON.stringify(value)); }
  catch { /* Keep the current session usable when local storage is unavailable. */ }
}
