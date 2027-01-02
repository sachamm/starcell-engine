/**
 * Pure WCAG 2.1 contrast checker and campaign theme token guardrail (`--sc-*` -> `--sp-*`).
 * Enforces WCAG AAA `7.0:1` body/accent text contrast and `>= 3.0:1` non-text control
 * boundary contrast across the complete resolved palette (including CSS fallback tokens).
 * Rejects any non-allowlisted key or non-#RRGGBB color string and falls back cleanly.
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
  "--sc-border-control",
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

export const DEFAULT_PANEL = "#18212A";
export const DEFAULT_SHELL = "#10161B";
export const DEFAULT_INK_DARK = "#0A111C";

const CSS_FALLBACK_PANEL = "#101D2C";
const CSS_FALLBACK_SURFACE = "#17283A";
const CSS_FALLBACK_SURFACE_ALT = "#20364B";
const CSS_FALLBACK_DECK_HEADER_START = "#25475E";
const DEFENSIVE_OVERRIDE_SURFACE = "#1D252F";
const READY_BADGE_SURFACE = "#09262B";
const SCRIM_OVER_WHITE_SURFACE = "#162330";

const CSS_FALLBACK_TEXT = "#EDF2F5";
const CSS_FALLBACK_TEXT_MUTED = "#B8C8D6";
const CSS_FALLBACK_INSURGENT = "#FFB656";
const CSS_FALLBACK_HEGEMONY = "#74B4FF";
const CSS_FALLBACK_READY = "#5CD692";
const CSS_FALLBACK_GOLD = "#F2B94B";
const CSS_FALLBACK_ALERT = "#FF6FA8";
const CSS_FALLBACK_BORDER_CONTROL = "#7895AE";

function checkTokenAgainstSurfaces(
  key: string,
  val: string | undefined,
  requirements: readonly { readonly bg: string; readonly minRatio: number }[],
  warnings: string[],
): string | undefined {
  if (val === undefined) return undefined;
  for (const { bg, minRatio } of requirements) {
    const ratio = computeHexContrastRatio(val, bg);
    if (ratio < minRatio) {
      warnings.push(
        `Rejected low-contrast token "${key}" (${val} vs ${bg} = ${ratio.toFixed(2)}:1 < ${minRatio.toFixed(1)}:1).`,
      );
      return undefined;
    }
  }
  return val;
}

interface ResolvedForegrounds {
  readonly primaryText: string | undefined;
  readonly mutedText: string | undefined;
  readonly insStroke: string | undefined;
  readonly hegStroke: string | undefined;
  readonly ready: string | undefined;
  readonly gold: string | undefined;
  readonly alert: string | undefined;
  readonly borderControl: string | undefined;
  readonly brass: string | undefined;
  readonly rebellion: string | undefined;
}

function evaluateForegrounds(
  accepted: Readonly<Record<string, string>>,
  shell: string,
  panel: string,
  warnings: string[],
): ResolvedForegrounds {
  const primaryText = checkTokenAgainstSurfaces(
    "--sc-text-primary",
    accepted["--sc-text-primary"],
    [
      { bg: shell, minRatio: 7.0 },
      { bg: panel, minRatio: 7.0 },
      { bg: CSS_FALLBACK_SURFACE, minRatio: 7.0 },
      { bg: CSS_FALLBACK_SURFACE_ALT, minRatio: 7.0 },
      { bg: CSS_FALLBACK_DECK_HEADER_START, minRatio: 7.0 },
    ],
    warnings,
  );

  const mutedText = checkTokenAgainstSurfaces(
    "--sc-text-secondary",
    accepted["--sc-text-secondary"],
    [
      { bg: shell, minRatio: 7.0 },
      { bg: panel, minRatio: 7.0 },
      { bg: CSS_FALLBACK_SURFACE, minRatio: 7.0 },
      { bg: CSS_FALLBACK_SURFACE_ALT, minRatio: 7.0 },
    ],
    warnings,
  );

  const factionSurfaces = [
    { bg: panel, minRatio: 7.0 },
    { bg: CSS_FALLBACK_PANEL, minRatio: 7.0 },
    { bg: shell, minRatio: 7.0 },
    { bg: DEFAULT_INK_DARK, minRatio: 7.0 },
    { bg: DEFENSIVE_OVERRIDE_SURFACE, minRatio: 7.0 },
  ] as const;

  const insStroke = checkTokenAgainstSurfaces(
    "--sc-insurgent-stroke",
    accepted["--sc-insurgent-stroke"],
    factionSurfaces,
    warnings,
  );

  const hegStroke = checkTokenAgainstSurfaces(
    "--sc-hegemony-stroke",
    accepted["--sc-hegemony-stroke"],
    factionSurfaces,
    warnings,
  );

  const ready = checkTokenAgainstSurfaces(
    "--sc-status-ready",
    accepted["--sc-status-ready"],
    [
      { bg: panel, minRatio: 7.0 },
      { bg: READY_BADGE_SURFACE, minRatio: 7.0 },
      { bg: shell, minRatio: 3.0 },
    ],
    warnings,
  );

  const gold = checkTokenAgainstSurfaces(
    "--sc-insurgent-highlight",
    accepted["--sc-insurgent-highlight"],
    [
      { bg: panel, minRatio: 7.0 },
      { bg: shell, minRatio: 7.0 },
      { bg: SCRIM_OVER_WHITE_SURFACE, minRatio: 7.0 },
      { bg: CSS_FALLBACK_SURFACE, minRatio: 7.0 },
    ],
    warnings,
  );

  const alert = checkTokenAgainstSurfaces(
    "--sc-status-alert",
    accepted["--sc-status-alert"],
    [
      { bg: panel, minRatio: 4.5 },
      { bg: DEFAULT_INK_DARK, minRatio: 4.5 },
      { bg: shell, minRatio: 4.5 },
    ],
    warnings,
  );

  const borderControl = checkTokenAgainstSurfaces(
    "--sc-border-control",
    accepted["--sc-border-control"],
    [
      { bg: shell, minRatio: 3.0 },
      { bg: panel, minRatio: 3.0 },
    ],
    warnings,
  );

  const brass = checkTokenAgainstSurfaces(
    "--sc-accent-authority",
    accepted["--sc-accent-authority"],
    [{ bg: panel, minRatio: 4.5 }],
    warnings,
  );

  const rebellion = checkTokenAgainstSurfaces(
    "--sc-status-rebellion",
    accepted["--sc-status-rebellion"],
    [{ bg: panel, minRatio: 4.5 }],
    warnings,
  );

  return {
    primaryText,
    mutedText,
    insStroke,
    hegStroke,
    ready,
    gold,
    alert,
    borderControl,
    brass,
    rebellion,
  };
}

function validateSurfaceAgainstFinalPalette(
  surfaceKey: "--sc-surface-shell" | "--sc-surface-panel",
  surfaceHex: string,
  fg: ResolvedForegrounds,
): string | null {
  const checks: readonly { readonly label: string; readonly color: string; readonly minRatio: number }[] =
    surfaceKey === "--sc-surface-panel"
      ? [
          { label: "--sp-text", color: fg.primaryText ?? CSS_FALLBACK_TEXT, minRatio: 7.0 },
          { label: "--sp-text-muted", color: fg.mutedText ?? CSS_FALLBACK_TEXT_MUTED, minRatio: 7.0 },
          { label: "--sp-insurgent", color: fg.insStroke ?? CSS_FALLBACK_INSURGENT, minRatio: 7.0 },
          { label: "--sp-hegemony", color: fg.hegStroke ?? CSS_FALLBACK_HEGEMONY, minRatio: 7.0 },
          { label: "--sp-ready", color: fg.ready ?? CSS_FALLBACK_READY, minRatio: 7.0 },
          { label: "--sp-gold", color: fg.gold ?? CSS_FALLBACK_GOLD, minRatio: 7.0 },
          { label: "--sp-alert", color: fg.alert ?? CSS_FALLBACK_ALERT, minRatio: 4.5 },
          { label: "--sp-border-control", color: fg.borderControl ?? CSS_FALLBACK_BORDER_CONTROL, minRatio: 3.0 },
        ]
      : [
          { label: "--sp-text", color: fg.primaryText ?? CSS_FALLBACK_TEXT, minRatio: 7.0 },
          { label: "--sp-text-muted", color: fg.mutedText ?? CSS_FALLBACK_TEXT_MUTED, minRatio: 7.0 },
          { label: "--sp-insurgent", color: fg.insStroke ?? CSS_FALLBACK_INSURGENT, minRatio: 7.0 },
          { label: "--sp-hegemony", color: fg.hegStroke ?? CSS_FALLBACK_HEGEMONY, minRatio: 7.0 },
          { label: "--sp-ready", color: fg.ready ?? CSS_FALLBACK_READY, minRatio: 3.0 },
          { label: "--sp-gold", color: fg.gold ?? CSS_FALLBACK_GOLD, minRatio: 7.0 },
          { label: "--sp-alert", color: fg.alert ?? CSS_FALLBACK_ALERT, minRatio: 4.5 },
          { label: "--sp-border-control", color: fg.borderControl ?? CSS_FALLBACK_BORDER_CONTROL, minRatio: 3.0 },
        ];

  for (const { label, color, minRatio } of checks) {
    const ratio = computeHexContrastRatio(color, surfaceHex);
    if (ratio < minRatio) {
      return `Rejected low-contrast surface "${surfaceKey}" (${surfaceHex} vs ${label} ${color} = ${ratio.toFixed(2)}:1 < ${minRatio.toFixed(1)}:1).`;
    }
  }
  return null;
}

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

  let shell = DEFAULT_SHELL;
  let panel = DEFAULT_PANEL;
  let shellOverridden = false;
  let panelOverridden = false;

  if (accepted["--sc-surface-shell"]) {
    const candidate = accepted["--sc-surface-shell"];
    const ratio = computeHexContrastRatio(CSS_FALLBACK_TEXT, candidate);
    if (ratio >= 7.0) {
      shell = candidate;
      shellOverridden = true;
    } else {
      warnings.push(
        `Rejected low-contrast surface "--sc-surface-shell" (${candidate} vs ${CSS_FALLBACK_TEXT} = ${ratio.toFixed(2)}:1 < 7.0:1).`,
      );
    }
  }

  if (accepted["--sc-surface-panel"]) {
    const candidate = accepted["--sc-surface-panel"];
    const ratio = computeHexContrastRatio(CSS_FALLBACK_TEXT, candidate);
    if (ratio >= 7.0) {
      panel = candidate;
      panelOverridden = true;
    } else {
      warnings.push(
        `Rejected low-contrast surface "--sc-surface-panel" (${candidate} vs ${CSS_FALLBACK_TEXT} = ${ratio.toFixed(2)}:1 < 7.0:1).`,
      );
    }
  }

  // Evaluate foregrounds against tentative surfaces, then validate the final resolved
  // palette (including absent/rejected tokens falling back to CSS defaults) against
  // overridden surfaces. If a surface fails final palette validation, reject it back
  // to its safe default and re-evaluate foregrounds cleanly.
  let fgWarnings: string[] = [];
  let fg = evaluateForegrounds(accepted, shell, panel, fgWarnings);

  let surfaceRejected = false;
  if (shellOverridden) {
    const err = validateSurfaceAgainstFinalPalette("--sc-surface-shell", shell, fg);
    if (err !== null) {
      warnings.push(err);
      shell = DEFAULT_SHELL;
      shellOverridden = false;
      surfaceRejected = true;
    }
  }
  if (panelOverridden) {
    const err = validateSurfaceAgainstFinalPalette("--sc-surface-panel", panel, fg);
    if (err !== null) {
      warnings.push(err);
      panel = DEFAULT_PANEL;
      panelOverridden = false;
      surfaceRejected = true;
    }
  }

  if (surfaceRejected) {
    fgWarnings = [];
    fg = evaluateForegrounds(accepted, shell, panel, fgWarnings);
  }
  warnings.push(...fgWarnings);

  const cssVars: Record<string, string> = {};
  if (shellOverridden) cssVars["--sp-canvas"] = shell;
  if (panelOverridden) cssVars["--sp-panel"] = panel;
  if (accepted["--sc-surface-canvas"]) cssVars["--sp-map-bg"] = accepted["--sc-surface-canvas"];
  if (fg.brass) cssVars["--sp-brass"] = fg.brass;
  if (fg.ready) cssVars["--sp-ready"] = fg.ready;
  if (fg.rebellion) cssVars["--sp-rebellion"] = fg.rebellion;
  if (fg.primaryText) cssVars["--sp-text"] = fg.primaryText;
  if (fg.mutedText) cssVars["--sp-text-muted"] = fg.mutedText;
  if (fg.insStroke) cssVars["--sp-insurgent"] = fg.insStroke;
  if (fg.hegStroke) cssVars["--sp-hegemony"] = fg.hegStroke;
  if (fg.alert) cssVars["--sp-alert"] = fg.alert;
  if (fg.gold) cssVars["--sp-gold"] = fg.gold;
  if (fg.borderControl) cssVars["--sp-border-control"] = fg.borderControl;

  return { cssVars, warnings };
}
