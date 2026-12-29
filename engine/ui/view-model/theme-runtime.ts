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

  const panel = accepted["--sc-surface-panel"] ?? DEFAULT_PANEL;
  const shell = accepted["--sc-surface-shell"] ?? DEFAULT_SHELL;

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

  const cssVars: Record<string, string> = {};
  if (accepted["--sc-surface-shell"]) cssVars["--sp-canvas"] = accepted["--sc-surface-shell"];
  if (accepted["--sc-surface-panel"]) cssVars["--sp-panel"] = accepted["--sc-surface-panel"];
  if (accepted["--sc-surface-canvas"]) cssVars["--sp-map-bg"] = accepted["--sc-surface-canvas"];
  if (accepted["--sc-accent-authority"]) cssVars["--sp-brass"] = accepted["--sc-accent-authority"];
  if (accepted["--sc-status-ready"]) cssVars["--sp-ready"] = accepted["--sc-status-ready"];
  if (accepted["--sc-status-rebellion"]) cssVars["--sp-rebellion"] = accepted["--sc-status-rebellion"];

  const primaryText = checkPair("--sc-text-primary", panel, 4.5);
  if (primaryText) cssVars["--sp-text"] = primaryText;
  const mutedText = checkPair("--sc-text-secondary", panel, 4.5);
  if (mutedText) cssVars["--sp-text-muted"] = mutedText;
  const insStroke = checkPair("--sc-insurgent-stroke", panel, 4.5);
  if (insStroke && computeHexContrastRatio(insStroke, shell) >= 4.5) {
    cssVars["--sp-insurgent"] = insStroke;
  }
  const hegStroke = checkPair("--sc-hegemony-stroke", panel, 4.5);
  if (hegStroke && computeHexContrastRatio(hegStroke, shell) >= 4.5) {
    cssVars["--sp-hegemony"] = hegStroke;
  }
  const alertStroke = checkPair("--sc-status-alert", panel, 4.5);
  if (alertStroke) cssVars["--sp-alert"] = alertStroke;
  const insHighlight = checkPair("--sc-insurgent-highlight", panel, 4.5);
  if (insHighlight) cssVars["--sp-gold"] = insHighlight;

  return { cssVars, warnings };
}
