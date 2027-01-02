import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { checkCssFocusShadows } from "../../scripts/check-css-focus-shadows.js";
import {
  formatShortcutEvent, matchesShortcut, readPreferences, rebind, writePreferences,
} from "../../engine/ui/app/preferences.js";

const expected = {
  toggleView: "v", openLog: "l", openSearch: "s", openMove: "m", openInspect: "i",
  openRoster: "r", resetZoom: "z", togglePause: "p", openDecision: "d", undo: "u",
  rewindPhase: "Shift+Z", skipPlayback: "k", openHelp: "?",
};
const legacy = { toggleView: "l", openDecision: "d", undo: "u", openHelp: "?", skipPlayback: "s" };

function withStorage(run: (save: (shortcuts: unknown) => void) => void) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  const data = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage } });
  try {
    run(shortcuts => localStorage.setItem("starcell_interface_v1", JSON.stringify({ shortcuts })));
  } finally {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  }
}

test("fresh and unchanged legacy profiles have thirteen unique shortcuts", () => withStorage(save => {
  assert.deepEqual(readPreferences().shortcuts, expected);
  assert.equal(new Set(Object.values(readPreferences().shortcuts)).size, 13);
  save(legacy);
  assert.deepEqual(readPreferences().shortcuts, expected);
}));

test("custom legacy bindings win over new defaults across reloads", () => withStorage(save => {
  save({ ...legacy, undo: "m" });
  const prefs = readPreferences();
  assert.deepEqual(prefs.shortcuts, {
    ...expected, ...legacy, undo: "m", openLog: null, openSearch: null, openMove: null,
  });
  writePreferences(prefs);
  assert.deepEqual(readPreferences(), prefs);
  save({ ...legacy, resetZoom: null });
  assert.equal(readPreferences().shortcuts.toggleView, "l");
  assert.equal(readPreferences().shortcuts.resetZoom, null);
}));

test("swapping chords and disabling individual shortcuts preserves siblings and accessibility settings", () => withStorage(() => {
  const prefs = readPreferences();
  const swapped = rebind(prefs.shortcuts, "undo", "Shift+Z");
  assert.equal(swapped.rewindPhase, "u");
  assert.equal(swapped.undo, "Shift+Z");
  assert.equal(swapped.resetZoom, "z");
  const disabled = rebind(rebind(swapped, "openHelp", null), "openLog", null);
  const shortcuts = rebind(disabled, "openLog", "Z");
  assert.equal(shortcuts.resetZoom, null);
  assert.equal(shortcuts.openHelp, null);
  assert.equal(shortcuts.openLog, "z");
  for (const announcementVerbosity of ["detailed", "standard", "essential"] as const) {
    const updated = { ...prefs, shortcuts, reducedMotion: true, announcementVerbosity };
    writePreferences(updated);
    writePreferences({ speed: prefs.speed, shortcuts, illustrated: true, tooltips: true, shortcutsEnabled: true });
    assert.deepEqual(readPreferences(), updated);
  }
}));

test("shifted punctuation matches the printed key and shifted letters retain Shift", () => {
  const question = { key: "?", shiftKey: true };
  const rewind = { key: "Z", shiftKey: true };
  assert.equal(formatShortcutEvent(question), "?");
  assert.ok(matchesShortcut(question, "?"));
  assert.ok(matchesShortcut(rewind, "Shift+Z"));
  assert.ok(!matchesShortcut(rewind, "z"));
  assert.ok(!matchesShortcut({ key: "z" }, "Shift+Z"));
  assert.ok(!matchesShortcut({ key: "z", ctrlKey: true }, "z"));
  assert.ok(!matchesShortcut({ key: "Tab" }, null));
});

test("all styles compose interactive focus shadows", () => {
  assert.deepEqual(checkCssFocusShadows(process.cwd()), []);
});

test("dialogs share shortcut capture and resolve operative definitions through the catalog API", () => {
  for (const name of ["SettingsModal", "HelpDialog", "RulesCodexModal", "ScenarioSetupModal",
    "ScenarioBriefingModal", "PostMatchModal", "HomeScreen", "Artwork", "ShortcutRow"]) {
    const source = readFileSync("engine/ui/app/components/" + name + ".tsx", "utf8");
    assert.doesNotMatch(source, /catalog\.characters/);
    if (["SettingsModal", "HelpDialog", "RulesCodexModal"].includes(name)) {
      assert.match(source, /<ShortcutRows /);
      assert.doesNotMatch(source, /maxLength=\{1\}/);
    }
  }
});

test("theme fallbacks preserve text and control contrast across dark surfaces", () => {
  const css = readFileSync("engine/ui/styles/survey-plate.css", "utf8");
  const token = (name: string) => {
    const hex = css.match(new RegExp("--sp-" + name + ": #([0-9a-f]{6});", "i"))?.[1];
    assert.ok(hex, name);
    return hex;
  };
  const luminance = (hex: string) => [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
    const channel = parseInt(hex.slice(i * 2, i * 2 + 2), 16) / 255;
    return sum + weight * (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  }, 0);
  for (const bg of ["canvas", "panel", "surface", "surface-alt", "deck-header"]) {
    const deck = bg === "deck-header";
    const dark = luminance(deck ? "25475E" : token(bg));
    const contrast = (fg: string) => (luminance(token(fg)) + 0.05) / (dark + 0.05);
    assert.ok(contrast("border-control") >= 3, bg);
    assert.ok(contrast(deck ? "text" : "text-muted") >= 7, bg);
  }
});
