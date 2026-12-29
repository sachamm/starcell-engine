/**
 * Pure WCAG 2.1 contrast checker and campaign theme token guardrail (`--sc-*` -> `--sp-*`).
 * Rejects any non-allowlisted key or non-#RRGGBB color string and falls back cleanly on low contrast.
 */

const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

const ALLOWED_SC_TOKENS = new Set([
  "--sc-surface-canvas",
  "--sc-surface-shell",
  "--sc-surface-panel",
  "--sc-surface-briefing-fill",
  "--sc-surface-counter-fill",
  "--sc-text-primary",
  "--sc-text-counter",
  "--sc-text-secondary",
  "--sc-insurgent-stroke",
  "--sc-insurgent-highlight",
  "--sc-insurgent-badge-fill",
  "--sc-hegemony-stroke",
  "--sc-hegemony-badge-fill",
  "--sc-accent-authority",
  "--sc-route-jump",
  "--sc-hazard-badge-fill",
  "--sc-hazard-stroke",
  "--sc-status-unrest",
  "--sc-status-rebellion",
  "--sc-status-alert",
  "--sc-status-ready",
]);

function parseHexRgb(hex: string): readonly [number, number, number] {
  const clean = hex.slice(1);
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance([r, g, b]: readonly [number, number, number]): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function computeHexContrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(parseHexRgb(fgHex));
  const l2 = relativeLuminance(parseHexRgb(bgHex));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

export interface SafeThemeResult {
  readonly cssVars: Readonly<Record<string, string>>;
  readonly warnings: readonly string[];
}

const DEFAULT_PANEL = "#18212A";
const DEFAULT_SHELL = "#10161B";

export function resolveSafeThemeTokens(
  rawTokens: Readonly<Record<string, string>> | null | undefined,
): SafeThemeResult {
  const warnings: string[] = [];
  const accepted: Record<string, string> = {};

  if (rawTokens !== null && rawTokens !== undefined) {
    for (const [key, val] of Object.entries(rawTokens)) {
      if (!ALLOWED_SC_TOKENS.has(key)) {
        warnings.push(`Ignored non-allowlisted theme token "${key}".`);
        continue;
      }
      if (typeof val !== "string" || !HEX_COLOR_RE.test(val)) {
        warnings.push(`Ignored invalid hex value for "${key}".`);
        continue;
      }
      accepted[key] = val.toUpperCase();
    }
  }

  const DEFAULT_TEXT = "#EDF2F5";
  const DEFAULT_INK_DARK = "#10161B";

  let panel = DEFAULT_PANEL;
  let shell = DEFAULT_SHELL;
  const cssVars: Record<string, string> = {};

  if (accepted["--sc-surface-shell"]) {
    const shellRatio = computeHexContrastRatio(DEFAULT_TEXT, accepted["--sc-surface-shell"]);
    if (shellRatio >= 4.5) {
      shell = accepted["--sc-surface-shell"];
      cssVars["--sp-canvas"] = shell;
    } else {
      warnings.push(
        `Rejected low-contrast surface "--sc-surface-shell" (${accepted["--sc-surface-shell"]} vs ${DEFAULT_TEXT} = ${shellRatio.toFixed(2)}:1 < 4.5:1).`,
      );
    }
  }
  if (accepted["--sc-surface-panel"]) {
    const panelRatio = computeHexContrastRatio(DEFAULT_TEXT, accepted["--sc-surface-panel"]);
    if (panelRatio >= 4.5) {
      panel = accepted["--sc-surface-panel"];
      cssVars["--sp-panel"] = panel;
    } else {
      warnings.push(
        `Rejected low-contrast surface "--sc-surface-panel" (${accepted["--sc-surface-panel"]} vs ${DEFAULT_TEXT} = ${panelRatio.toFixed(2)}:1 < 4.5:1).`,
      );
    }
  }

  const checkPair = (key: string, bg: string, minRatio: number): string | undefined => {
    const val = accepted[key];
    if (val === undefined) return undefined;
    const ratio = computeHexContrastRatio(val, bg);
    if (ratio < minRatio) {
      warnings.push(
        `Rejected low-contrast token "${key}" (${val} vs ${bg} = ${ratio.toFixed(2)}:1 < ${minRatio}:1).`,
      );
      return undefined;
    }
    return val;
  };

  if (accepted["--sc-surface-canvas"]) cssVars["--sp-map-bg"] = accepted["--sc-surface-canvas"];

  const brass = checkPair("--sc-accent-authority", panel, 4.5);
  if (brass) cssVars["--sp-brass"] = brass;
  const ready = checkPair("--sc-status-ready", panel, 4.5);
  if (ready) cssVars["--sp-ready"] = ready;
  const rebellion = checkPair("--sc-status-rebellion", panel, 4.5);
  if (rebellion) cssVars["--sp-rebellion"] = rebellion;

  const primaryText = checkPair("--sc-text-primary", panel, 4.5);
  if (primaryText) cssVars["--sp-text"] = primaryText;
  const mutedText = checkPair("--sc-text-secondary", panel, 4.5);
  if (mutedText) cssVars["--sp-text-muted"] = mutedText;
  const insStroke = checkPair("--sc-insurgent-stroke", panel, 4.5);
  if (insStroke) {
    const shellOk = checkPair("--sc-insurgent-stroke", shell, 4.5) !== undefined;
    const inkOk = checkPair("--sc-insurgent-stroke", DEFAULT_INK_DARK, 4.5) !== undefined;
    if (shellOk && inkOk) {
      cssVars["--sp-insurgent"] = insStroke;
    }
  }
  const hegStroke = checkPair("--sc-hegemony-stroke", panel, 4.5);
  if (hegStroke) {
    const shellOk = checkPair("--sc-hegemony-stroke", shell, 4.5) !== undefined;
    const inkOk = checkPair("--sc-hegemony-stroke", DEFAULT_INK_DARK, 4.5) !== undefined;
    if (shellOk && inkOk) {
      cssVars["--sp-hegemony"] = hegStroke;
    }
  }
  const alertStroke = checkPair("--sc-status-alert", panel, 4.5);
  if (alertStroke) cssVars["--sp-alert"] = alertStroke;
  const insHighlight = checkPair("--sc-insurgent-highlight", panel, 4.5);
  if (insHighlight) cssVars["--sp-gold"] = insHighlight;

  return { cssVars, warnings };
}
