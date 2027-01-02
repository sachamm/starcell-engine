import { expect, test, type Page } from "@playwright/test";

const SCENARIO_ID = "scn_stress_province";

type Rgb = readonly [number, number, number];
type Rgba = readonly [number, number, number, number];

function parseRgba(color: string): Rgba {
  const m = color.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
  if (!m) return [0, 0, 0, 1];
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1];
}

function compositeOver(fg: Rgba, bg: Rgb): Rgb {
  const a = Math.max(0, Math.min(1, fg[3]));
  return [
    Math.round(fg[0] * a + bg[0] * (1 - a)),
    Math.round(fg[1] * a + bg[1] * (1 - a)),
    Math.round(fg[2] * a + bg[2] * (1 - a)),
  ];
}

function relativeLuminance([r, g, b]: Rgb): number {
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(fg: Rgb, bg: Rgb): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

async function measureChromeHeight(page: Page): Promise<number> {
  return page.evaluate(() => {
    const header = document.querySelector<HTMLElement>(".sp-shell .sp-header");
    const rail = document.querySelector<HTMLElement>(".sp-shell .sp-phase-rail");
    const bar = document.querySelector<HTMLElement>(".sp-shell .sp-action-bar");
    const h = (el: HTMLElement | null) => (el ? el.getBoundingClientRect().height : 0);
    return Math.round(h(header) + h(rail) + h(bar));
  });
}

test.describe("Province E2E — WCAG 7:1 Contrast, Reflow, Chrome Budgets, Forced Colors, Settings & Toast", () => {
  test("verifies WCAG 7:1 body contrast, >=3.0:1 control borders, .sp-home-scrim, .sp-deploy-meter, and >=32x32 hit targets (including <summary> and sliders)", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });

    // 1. Check .sp-home-scrim on Home screen
    await page.goto("/?screen=home");
    const homeScrim = page.locator(".sp-home-scrim").first();
    await expect(homeScrim).toBeVisible({ timeout: 15_000 });
    const homeMetrics = await page.evaluate(() => {
      const scrim = document.querySelector<HTMLElement>(".sp-home-scrim");
      const hero = document.querySelector<HTMLElement>(".sp-home-hero, .sp-home-screen");
      const rootStyle = getComputedStyle(document.documentElement);
      return {
        scrimBgImage: scrim ? getComputedStyle(scrim).backgroundImage : "",
        heroColor: hero ? getComputedStyle(hero).color : rootStyle.getPropertyValue("--sp-text"),
        text: rootStyle.getPropertyValue("--sp-text").trim(),
        textMuted: rootStyle.getPropertyValue("--sp-text-muted").trim(),
      };
    });
    expect(homeMetrics.scrimBgImage).toContain("linear-gradient");
    // Worst-case pure-white image behind #071523d9 (rgba(7, 21, 35, 0.851)) scrim
    const worstCaseScrimBg = compositeOver([7, 21, 35, 0xd9 / 255], [255, 255, 255]);
    const heroFg = parseRgba(homeMetrics.heroColor);
    expect(contrastRatio([heroFg[0], heroFg[1], heroFg[2]], worstCaseScrimBg)).toBeGreaterThanOrEqual(7.0);

    // 2. Live Province match surfaces, control borders, hovered/selected rows, <summary>, and Settings sliders
    await page.goto(`/?mode=live&scenario=${SCENARIO_ID}&role=insurgent`);
    await expect(page.locator(".sp-shell")).toBeVisible({ timeout: 15_000 });

    const paletteSample = await page.evaluate(() => {
      const probe = (cssVar: string): string => {
        const el = document.createElement("div");
        el.style.color = `var(${cssVar})`;
        document.body.appendChild(el);
        const computed = getComputedStyle(el).color;
        el.remove();
        return computed;
      };
      return {
        text: probe("--sp-text"),
        textMuted: probe("--sp-text-muted"),
        canvas: probe("--sp-canvas"),
        panel: probe("--sp-panel"),
        surface: probe("--sp-surface"),
        surfaceAlt: probe("--sp-surface-alt"),
        borderControl: probe("--sp-border-control"),
      };
    });

    const textRgb = parseRgba(paletteSample.text).slice(0, 3) as Rgb;
    const mutedRgb = parseRgba(paletteSample.textMuted).slice(0, 3) as Rgb;
    const borderRgb = parseRgba(paletteSample.borderControl).slice(0, 3) as Rgb;
    const surfaces: readonly [string, Rgb][] = [
      ["--sp-canvas", parseRgba(paletteSample.canvas).slice(0, 3) as Rgb],
      ["--sp-panel", parseRgba(paletteSample.panel).slice(0, 3) as Rgb],
      ["--sp-surface", parseRgba(paletteSample.surface).slice(0, 3) as Rgb],
      ["--sp-surface-alt", parseRgba(paletteSample.surfaceAlt).slice(0, 3) as Rgb],
    ];

    for (const [name, bg] of surfaces) {
      expect(contrastRatio(textRgb, bg), `primary text on ${name}`).toBeGreaterThanOrEqual(7.0);
      expect(contrastRatio(mutedRgb, bg), `muted text on ${name}`).toBeGreaterThanOrEqual(7.0);
      expect(contrastRatio(borderRgb, bg), `control border on ${name}`).toBeGreaterThanOrEqual(3.0);
    }

    // Check selected list row contrast in List View
    await page.locator("header.sp-header button.sp-brand-btn").focus();
    await page.keyboard.press("v");
    const envTable = page.getByRole("table", { name: "Environs table" });
    await expect(envTable).toBeVisible();
    const firstRow = envTable.locator("tbody tr").first();
    await firstRow.hover();
    const rowColors = await firstRow.evaluate((el) => {
      const style = getComputedStyle(el);
      const cell = el.querySelector<HTMLElement>("td, th");
      return {
        fg: cell ? getComputedStyle(cell).color : style.color,
        bg: style.backgroundColor,
      };
    });
    const rowFg = parseRgba(rowColors.fg).slice(0, 3) as Rgb;
    const rowBg = compositeOver(parseRgba(rowColors.bg), parseRgba(paletteSample.panel).slice(0, 3) as Rgb);
    expect(contrastRatio(rowFg, rowBg)).toBeGreaterThanOrEqual(7.0);

    // Check >= 32x32px hit targets on visible buttons, selects, and <summary> elements
    const mainTargetFailures = await page.evaluate(() => {
      const failures: string[] = [];
      for (const el of document.querySelectorAll<HTMLElement>("button, select, summary")) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (rect.width < 31.5 || rect.height < 31.5) {
          failures.push(
            `${el.tagName}:${(el.textContent ?? "").trim().slice(0, 30)} (${rect.width.toFixed(1)}x${rect.height.toFixed(1)})`,
          );
        }
      }
      return failures;
    });
    expect(mainTargetFailures).toEqual([]);

    // Open SettingsModal via Home screen to verify range sliders >= 32px height
    await page.getByRole("button", { name: "Return to Main Menu" }).click();
    await page.getByRole("button", { name: /Settings/i }).click();
    const settingsModal = page.getByTestId("settings-modal");
    await expect(settingsModal).toBeVisible();
    const sliderFailures = await settingsModal.evaluate((root) => {
      const failures: string[] = [];
      for (const el of root.querySelectorAll<HTMLElement>('input[type="range"]')) {
        const rect = el.getBoundingClientRect();
        if (rect.height < 31.5 || rect.width < 31.5) {
          failures.push(`${el.getAttribute("aria-label") ?? "range"} (${rect.width.toFixed(1)}x${rect.height.toFixed(1)})`);
        }
      }
      return failures;
    });
    expect(sliderFailures).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(settingsModal).toBeHidden();

    // Check .sp-deploy-meter contrast & border on deployment fixture/live setup
    await page.goto("/?mode=fixtures&fixture=setup.deploy&role=insurgent");
    await expect(page.locator(".sp-shell")).toBeVisible({ timeout: 15_000 });
    const deployMeter = page.locator(".sp-deploy-meter").first();
    if ((await deployMeter.count()) > 0 && (await deployMeter.isVisible())) {
      const meterStyle = await deployMeter.evaluate((el) => {
        const s = getComputedStyle(el);
        return { fg: s.color, bg: s.backgroundColor, border: s.borderTopColor };
      });
      const canvasBg = parseRgba(paletteSample.canvas).slice(0, 3) as Rgb;
      const meterBg = compositeOver(parseRgba(meterStyle.bg), canvasBg);
      const meterFg = parseRgba(meterStyle.fg).slice(0, 3) as Rgb;
      const meterBorder = parseRgba(meterStyle.border).slice(0, 3) as Rgb;
      expect(contrastRatio(meterFg, meterBg)).toBeGreaterThanOrEqual(7.0);
      expect(contrastRatio(meterBorder, meterBg)).toBeGreaterThanOrEqual(3.0);
    }
  });

  test("verifies forced-colors: active focus rings (outline: 2px solid transparent)", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ forcedColors: "active" });
    await page.goto(`/?mode=live&scenario=${SCENARIO_ID}&role=insurgent`);
    await expect(page.locator(".sp-shell")).toBeVisible({ timeout: 15_000 });

    const brandBtn = page.locator("header.sp-header button.sp-brand-btn");
    await brandBtn.focus();
    await page.keyboard.press("Tab");

    const focusMetrics = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return null;
      const style = getComputedStyle(el);
      return {
        tag: el.tagName,
        outlineStyle: style.outlineStyle,
        outlineWidth: Number.parseFloat(style.outlineWidth),
      };
    });
    expect(focusMetrics).not.toBeNull();
    expect(focusMetrics!.outlineStyle).not.toBe("none");
    expect(focusMetrics!.outlineWidth).toBeGreaterThanOrEqual(2);
  });

  test("verifies narrow 320x640 & 639x800 List-first init with ARIA table roles and zero horizontal overflow", async ({
    page,
  }) => {
    for (const vp of [
      { width: 320, height: 640 },
      { width: 639, height: 800 },
    ]) {
      await page.setViewportSize(vp);
      await page.goto(`/?mode=live&scenario=${SCENARIO_ID}&role=insurgent`);
      await expect(page.locator(".sp-shell")).toBeVisible({ timeout: 15_000 });

      // Must initialize directly into List View (not Map View) at <= 639px
      const planetsTable = page.getByRole("table", { name: "Planets table" });
      await expect(planetsTable).toBeVisible();
      await expect(planetsTable.locator('[role="row"]').first()).toBeVisible();
      await expect(planetsTable.locator('[role="rowheader"]').first()).toBeVisible();
      await expect(planetsTable.locator('[role="cell"]').first()).toBeVisible();

      // Zero horizontal overflow across document root and visible shell descendants (exempting SVG map stage)
      const overflowAudit = await page.evaluate(() => {
        const rootOverflow = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
        const offenders: string[] = [];
        for (const el of document.querySelectorAll<HTMLElement>(".sp-shell *")) {
          if (el.closest(".sp-map-stage")) continue;
          const style = getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden") continue;
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0 || el.clientWidth === 0) continue;
          if (el.scrollWidth > el.clientWidth + 2 && style.overflowX !== "hidden" && style.overflowX !== "clip") {
            offenders.push(`${el.tagName}.${el.className} (${el.scrollWidth}>${el.clientWidth})`);
          }
        }
        return { rootOverflow, offenders };
      });
      expect(overflowAudit.rootOverflow, `root overflow at ${vp.width}x${vp.height}`).toBe(false);
      expect(overflowAudit.offenders, `shell descendant overflow at ${vp.width}x${vp.height}`).toEqual([]);
    }
  });

  test("verifies compact chrome height budgets across all viewport breakpoints and data-outer-scroll='true' at 1280x480", async ({
    page,
  }) => {
    const budgets: readonly { width: number; height: number; maxChromePx: number }[] = [
      { width: 320, height: 640, maxChromePx: 96 },
      { width: 639, height: 800, maxChromePx: 96 },
      { width: 640, height: 800, maxChromePx: 112 },
      { width: 1023, height: 768, maxChromePx: 112 },
      { width: 1024, height: 768, maxChromePx: 136 },
      { width: 1279, height: 800, maxChromePx: 136 },
      { width: 1280, height: 480, maxChromePx: 112 },
      { width: 1280, height: 800, maxChromePx: 168 },
      { width: 1600, height: 900, maxChromePx: 168 },
    ];

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/?mode=live&scenario=${SCENARIO_ID}&role=insurgent`);
    await expect(page.locator(".sp-shell")).toBeVisible({ timeout: 15_000 });

    for (const { width, height, maxChromePx } of budgets) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(80);
      const chromeHeight = await measureChromeHeight(page);
      expect(chromeHeight, `chrome height at ${width}x${height}`).toBeLessThanOrEqual(maxChromePx);
    }

    // Verify docked drawer at 1280x480 activates data-outer-scroll="true"
    await page.setViewportSize({ width: 1280, height: 480 });
    await page.waitForTimeout(100);
    const drawer = page.getByTestId("decision-drawer");
    if (!(await drawer.isVisible())) {
      const openBtn = page.locator("footer.sp-action-bar button.sp-btn-primary").first();
      await expect(openBtn).toBeVisible({ timeout: 10_000 });
      await openBtn.click();
    }
    await expect(drawer).toBeVisible();
    await expect(drawer).toHaveAttribute("data-outer-scroll", "true");

    // Verify desktop 1280x800 with docked drawer still satisfies <= 168px chrome budget
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(80);
    expect(await measureChromeHeight(page)).toBeLessThanOrEqual(168);
  });

  test("verifies SettingsModal reducedMotion, announcementVerbosity, all 13 shortcuts (incl. ? & Shift+Z & per-key null disable across reload), and single-owner .sp-toast tones", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/?mode=live&scenario=${SCENARIO_ID}&role=insurgent`);
    await expect(page.locator(".sp-shell")).toBeVisible({ timeout: 15_000 });

    // Open SettingsModal via Home screen
    await page.goto("/?screen=home");
    await page.getByRole("button", { name: /Settings/i }).click();
    const settingsModal = page.getByTestId("settings-modal");
    await expect(settingsModal).toBeVisible();

    // 1. Toggle in-app reducedMotion
    const reducedMotionCheckbox = settingsModal.getByLabel("Reduce motion");
    await expect(reducedMotionCheckbox).not.toBeChecked();
    await reducedMotionCheckbox.check();
    await expect(page.locator("html")).toHaveAttribute("data-reduced-motion", "true");

    // 2. Cycle announcementVerbosity across Detailed / Standard / Essential
    const verbositySelect = settingsModal.getByLabel("Announcement verbosity");
    await verbositySelect.selectOption("detailed");
    await expect(verbositySelect).toHaveValue("detailed");
    await verbositySelect.selectOption("standard");
    await expect(verbositySelect).toHaveValue("standard");
    await verbositySelect.selectOption("essential");
    await expect(verbositySelect).toHaveValue("essential");

    // 3. Verify all 13 shortcuts are present (including ? and Shift+Z) and disable one to null
    const shortcutRows = settingsModal.locator(".sp-shortcut-row");
    await expect(shortcutRows).toHaveCount(13);
    await expect(settingsModal.getByLabel("Open Help & Shortcuts shortcut key")).toHaveValue("?");
    await expect(settingsModal.getByLabel("Rewind Phase shortcut key")).toHaveValue("Shift+Z");

    await settingsModal.getByRole("button", { name: "Disable Open Search" }).click();
    await expect(settingsModal.getByLabel("Open Search shortcut key")).toHaveValue("");

    await settingsModal.getByRole("button", { name: "Close" }).click();
    await expect(settingsModal).toBeHidden();

    // Reload and verify reducedMotion, announcementVerbosity, and per-key null disable persist
    await page.reload();
    await expect(page.getByRole("button", { name: /Settings/i })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator("html")).toHaveAttribute("data-reduced-motion", "true");

    await page.getByRole("button", { name: /Settings/i }).click();
    await expect(settingsModal).toBeVisible();
    await expect(settingsModal.getByLabel("Reduce motion")).toBeChecked();
    await expect(settingsModal.getByLabel("Announcement verbosity")).toHaveValue("essential");
    await expect(settingsModal.getByLabel("Open Search shortcut key")).toHaveValue("");
    await expect(settingsModal.getByLabel("Open Help & Shortcuts shortcut key")).toHaveValue("?");
    await expect(settingsModal.getByLabel("Rewind Phase shortcut key")).toHaveValue("Shift+Z");
    await settingsModal.getByRole("button", { name: "Close" }).click();

    // 4. Single-owner .sp-toast tone behavior in live Province session: corrupt save import -> error toast (role="alert") suppresses polite live region
    await page.goto(`/?mode=live&scenario=${SCENARIO_ID}&role=insurgent`);
    await expect(page.locator(".sp-shell")).toBeVisible({ timeout: 15_000 });
    const importInput = page.getByLabel("Import Snapshot File");
    await importInput.setInputFiles({
      name: "corrupt.scsave",
      mimeType: "text/plain",
      buffer: Buffer.from("not-a-valid-save-payload", "utf8"),
    });

    const toast = page.getByTestId("status-toast");
    await expect(toast).toBeVisible({ timeout: 10_000 });
    await expect(toast).toHaveAttribute("data-tone", "error");
    await expect(toast).toHaveAttribute("role", "alert");
    // Single-owner live channel: polite aria-live-region must be cleared while error alert owns the channel
    await expect(page.getByTestId("aria-live-region")).toHaveText("");

    // Dismiss button clears error toast
    const dismissBtn = toast.getByRole("button", { name: /Dismiss/i });
    await expect(dismissBtn).toBeVisible();
    await dismissBtn.click();
    await expect(toast).toBeHidden();
  });
});
