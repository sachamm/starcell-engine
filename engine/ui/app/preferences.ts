import { PLAYBACK_SPEEDS, type PlaybackSpeed } from "../view-model/playback.js";
import { getSafeLocalStorage } from "./storage.js";

const key = "starcell_interface_v1";
export const DEFAULT_SHORTCUTS = {
  toggleView: "v", openLog: "l", openSearch: "s", openMove: "m", openInspect: "i",
  openRoster: "r", resetZoom: "z", togglePause: "p", openDecision: "d", undo: "u",
  rewindPhase: "Shift+Z", skipPlayback: "k", openHelp: "?",
} as const;
export type ShortcutAction = keyof typeof DEFAULT_SHORTCUTS;
export type ShortcutMap = Record<ShortcutAction, string | null>;
export type AnnouncementVerbosity = "detailed" | "standard" | "essential";
export interface Preferences {
  speed: PlaybackSpeed;
  tooltips: boolean;
  shortcutsEnabled: boolean;
  shortcuts: ShortcutMap;
  illustrated: boolean;
  reducedMotion: boolean;
  announcementVerbosity: AnnouncementVerbosity;
}

const actions = Object.keys(DEFAULT_SHORTCUTS) as ShortcutAction[];
const legacy = { toggleView: "l", openDecision: "d", undo: "u", openHelp: "?", skipPlayback: "s" };
type ShortcutEvent = { key: string; shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; isComposing?: boolean };

export function formatShortcutEvent(event: ShortcutEvent): string | null {
  if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing || !/^\S$/u.test(event.key)) return null;
  if (!/^\p{L}$/u.test(event.key)) return event.key;
  return event.shiftKey ? "Shift+" + event.key.toUpperCase() : event.key.toLowerCase();
}

export function matchesShortcut(event: ShortcutEvent, binding: string | null): boolean {
  return binding !== null && formatShortcutEvent(event) === binding;
}

function normalize(value: unknown) {
  if (typeof value !== "string") return null;
  return /^Shift\+\p{L}$/u.test(value)
    ? formatShortcutEvent({ key: value.slice(6), shiftKey: true })
    : formatShortcutEvent({ key: value });
}

export function rebind(current: ShortcutMap, action: ShortcutAction, value: string | null): ShortcutMap {
  const binding = normalize(value);
  if (value !== null && !binding) return current;
  const other = binding && actions.find(k => current[k] === binding);
  const next = { ...current, [action]: binding };
  if (other) next[other] = current[action];
  return next;
}

function migrate(keys?: Partial<ShortcutMap>): ShortcutMap {
  const result: ShortcutMap = { ...DEFAULT_SHORTCUTS };
  if (!keys || (Object.keys(keys).length === 5 &&
    Object.entries(legacy).every(([id, value]) => keys[id as ShortcutAction] === value))) return result;

  // Reserve saved bindings before filling missing or invalid entries.
  const used = new Set<string>();
  const missing: ShortcutAction[] = [];
  for (const id of actions) {
    const binding = normalize(keys[id]);
    if (keys[id] !== null && !binding) missing.push(id);
    else {
      result[id] = binding && !used.has(binding) ? binding : null;
      if (binding) used.add(binding);
    }
  }
  for (const id of missing) if (used.has(DEFAULT_SHORTCUTS[id])) result[id] = null;
  return result;
}

export function readPreferences(): Preferences {
  let stored: Partial<Preferences> = {};
  try { stored = JSON.parse(getSafeLocalStorage()?.getItem(key) ?? "{}") ?? {}; }
  catch { /* Corrupt or inaccessible storage uses defaults. */ }
  return {
    speed: stored.speed && PLAYBACK_SPEEDS.includes(stored.speed) ? stored.speed : "Normal",
    tooltips: stored.tooltips !== false,
    shortcutsEnabled: stored.shortcutsEnabled !== false,
    illustrated: stored.illustrated !== false,
    shortcuts: migrate(stored.shortcuts),
    reducedMotion: stored.reducedMotion === true,
    announcementVerbosity: stored.announcementVerbosity === "detailed" || stored.announcementVerbosity === "essential"
      ? stored.announcementVerbosity : "standard",
  };
}

export function writePreferences(value: Omit<Preferences, "reducedMotion" | "announcementVerbosity"> &
  Partial<Pick<Preferences, "reducedMotion" | "announcementVerbosity">>) {
  try { getSafeLocalStorage()?.setItem(key, JSON.stringify({ ...readPreferences(), ...value })); }
  catch { /* Keep the current session usable when local storage is unavailable. */ }
}
