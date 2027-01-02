import { expect, test } from "@playwright/test";

function parseRgb(color: string): readonly [number, number, number] {
  const match = color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!match) return [0, 0, 0];
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function relativeLuminance([r, g, b]: readonly [number, number, number]): number {
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(fg: readonly [number, number, number], bg: readonly [number, number, number]): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

test.describe("Gate J — U5 Playback Parity, List View & Full Accessibility (No axe-core)", () => {
  test("U5: Skip == Normal playback parity, List View parity, genuine keyboard-only completion & HelpDialog focus trap", async ({
    page,
  }) => {
    // Run 1: Normal speed (keyboard-only decision submission)
    await page.goto("/?mode=fixtures&preset=u5_full_loop&role=insurgent");
    await page.getByLabel("Playback Speed").selectOption("Normal");
    // Move focus out of select so single-key shortcuts are active
    await page.getByRole("button", { name: "List View" }).focus();
    await page.keyboard.press("d"); // shortcut opens decision drawer
    const drawer = page.getByRole("dialog");
    await expect(drawer).toBeVisible();

    // Tab inside drawer until Commit Move Order is focused, then press Enter (zero mouse clicks!)
    let reachedCommit = false;
    for (let i = 0; i < 20; i += 1) {
      const activeText = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? "");
      if (activeText === "Commit Move Order") {
        reachedCommit = true;
        break;
      }
      await page.keyboard.press("Tab");
    }
    expect(reachedCommit).toBe(true);
    await page.keyboard.press("Enter");
    await expect(drawer).toBeHidden();

    // U-P2-6: Focus must NEVER drop to <body> immediately after commit (even while beats are playing)
    const activeAfterCommit1 = await page.evaluate(() => document.activeElement?.tagName ?? "");
    expect(activeAfterCommit1).not.toBe("BODY");

    // Wait until queue drains and next prompt unlocks
    await expect(page.getByRole("button", { name: /Open End-of-Movement Reorganization/i })).toBeEnabled({
      timeout: 5000,
    });

    // U-P2-4: Separate action-status and beat-announcement ARIA live regions never mask each other
    await expect(page.getByTestId("aria-live-region")).toContainText("Submitted ops.move.");
    const beatRegionText = (await page.getByTestId("aria-beat-region").innerText()).trim();
    expect(beatRegionText.length).toBeGreaterThan(0);
    expect(beatRegionText).not.toContain("Submitted ops.move.");

    await page.getByRole("tab", { name: "Log" }).focus();
    await page.keyboard.press("Enter");
    const normalLogTexts = await page.locator('[data-testid="causal-event-log"] li').allInnerTexts();

    // Run 2: Skip speed + U-P2-16 multi-kind keyboard-only completion (ops.move -> ops.reorganize -> missions.assign)
    await page.goto("/?mode=fixtures&preset=u5_full_loop&role=insurgent");
    await page.getByLabel("Playback Speed").selectOption("Skip");
    await page.getByRole("button", { name: "List View" }).focus();
    await page.keyboard.press("d");
    await expect(page.getByRole("dialog")).toBeVisible();
    for (let i = 0; i < 20; i += 1) {
      const activeText = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? "");
      if (activeText === "Commit Move Order") break;
      await page.keyboard.press("Tab");
    }
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: /Open End-of-Movement Reorganization/i })).toBeEnabled();
    expect(await page.evaluate(() => document.activeElement?.tagName ?? "")).not.toBe("BODY");
    await page.getByRole("tab", { name: "Log" }).focus();
    await page.keyboard.press("Enter");
    const skipLogTexts = await page.locator('[data-testid="causal-event-log"] li').allInnerTexts();

    expect(skipLogTexts).toEqual(normalLogTexts);
    expect(skipLogTexts.length).toBe(2);

    // Complete 2nd kind (ops.reorganize) & 3rd kind (missions.assign) strictly via keyboard
    await page.keyboard.press("d");
    await expect(page.getByRole("dialog", { name: "End-of-Movement Reorganization" })).toBeVisible();
    for (let i = 0; i < 20; i += 1) {
      const activeText = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? "");
      if (activeText === "Confirm Environ Stacks") break;
      await page.keyboard.press("Tab");
    }
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toBeHidden();
    expect(await page.evaluate(() => document.activeElement?.tagName ?? "")).not.toBe("BODY");
    await expect(page.getByRole("button", { name: /Open Assign Mission Groups/i })).toBeEnabled();

    await page.keyboard.press("d");
    await expect(page.getByRole("dialog", { name: "Assign Mission Groups" })).toBeVisible();
    for (let i = 0; i < 25; i += 1) {
      const activeText = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? "");
      if (activeText === "Commit Mission Assignments") break;
      await page.keyboard.press("Tab");
    }
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toBeHidden();
    expect(await page.evaluate(() => document.activeElement?.tagName ?? "")).not.toBe("BODY");

    // List View toggle via keyboard shortcut 'v' and U-P2-15 table parity check (Coup Marker, Missions, Camp, Prisoners)
    await page.keyboard.press("v");
    const planetsTable = page.getByRole("table", { name: "Planets table" });
    const environsTable = page.getByRole("table", { name: "Environs table" });
    const operativesTable = page.getByRole("table", { name: "Operatives table" });
    await expect(planetsTable).toBeVisible();
    await expect(environsTable).toBeVisible();
    await expect(operativesTable).toBeVisible();
    await expect(planetsTable).toContainText("Coup Marker");
    await expect(environsTable).toContainText("Missions");
    await expect(environsTable).toContainText("Insurgent Camp");
    await expect(environsTable).toContainText("Prisoners");
    await expect(environsTable).toContainText("Present");

    // Help dialog via keyboard shortcut '?': verify Tab focus trap, shortcut suspension, Escape & focus return (R3-P2-9)
    const helpTrigger = page.getByRole("button", { name: "Help and Keyboard Shortcuts" });
    await helpTrigger.focus();
    await page.keyboard.press("Enter");
    const helpDialog = page.getByRole("dialog", { name: "Help & Keyboard Shortcuts" });
    await expect(helpDialog).toBeVisible();

    // Global shortcut 'u' (undo) and 'v' (toggle view) MUST be suspended while HelpDialog is open
    await page.keyboard.press("u");
    await expect(page.getByTestId("aria-live-region")).not.toContainText(/Undid/i);
    await page.keyboard.press("v");
    await expect(page.getByRole("table", { name: "Planets table" })).toBeVisible();

    // Tab and Shift+Tab trap focus strictly inside HelpDialog
    for (let i = 0; i < 10; i += 1) {
      await page.keyboard.press("Tab");
      const inside = await page.evaluate(() => {
        const dlg = document.querySelector('[role="dialog"]');
        return dlg !== null && dlg.contains(document.activeElement);
      });
      expect(inside).toBe(true);
    }
    await page.keyboard.press("Shift+Tab");
    const insideAfterShiftTab = await page.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"]');
      return dlg !== null && dlg.contains(document.activeElement);
    });
    expect(insideAfterShiftTab).toBe(true);

    // Remap shortcut input ignores global shortcuts while typing
    const toggleKeyInput = helpDialog.getByLabel("Toggle Map / List View shortcut key");
    const bindings = helpDialog.getByRole("textbox");
    const defaults = ["v", "l", "s", "m", "i", "r", "z", "p", "d", "u", "Shift+Z", "k", "?"];
    const keys = () => bindings.evaluateAll(inputs => inputs.map(input => (input as HTMLInputElement).value));
    expect(await keys()).toEqual(defaults);
    await toggleKeyInput.focus();
    await toggleKeyInput.fill("q");
    await expect(toggleKeyInput).toHaveValue("q");

    // Escape closes HelpDialog and returns focus to the '?' trigger button
    await page.keyboard.press("Escape");
    await expect(helpDialog).toBeHidden();
    const returnedLabel = await page.evaluate(
      () => document.activeElement?.getAttribute("aria-label") ?? "",
    );
    expect(returnedLabel).toBe("Help and Keyboard Shortcuts");
    await expect(page.getByRole("table", { name: "Planets table" })).toBeVisible();
    await page.reload();
    await helpTrigger.click();
    await expect(bindings).toHaveCount(13);
    expect(await keys()).toEqual(["q", ...defaults.slice(1)]);
    await toggleKeyInput.press("m");
    await expect(toggleKeyInput).toHaveValue("m");
    await expect(helpDialog.getByLabel("Open Move shortcut key")).toHaveValue("q");
  });

  test("U5 A11y: >=32px hit targets, computed WCAG AA contrast (incl. primary button :hover >= 4.5:1), focus ring, reduced motion, forced colors, and 200% zoom", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/?mode=fixtures&preset=u1_orbital&role=insurgent");
    await expect(page.getByText("Starcell Survey")).toBeVisible();

    // 1. All visible interactive buttons & selects >= 32px height and width
    const targetAudit = await page.evaluate(() => {
      const failures: string[] = [];
      for (const el of document.querySelectorAll<HTMLElement>('button, select, input[type="range"]')) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (rect.height < 32 || rect.width < 32) {
          failures.push(`${el.tagName}:${el.textContent?.trim()} (${Math.round(rect.width)}x${Math.round(rect.height)})`);
        }
      }
      return failures;
    });
    expect(targetAudit).toEqual([]);

    // 2. Computed contrast ratio checks (>= 4.5:1), including hovered Insurgent primary button (R3-P2-9)
    const primaryBtn = page.locator("footer.sp-action-bar button.sp-btn-primary").first();
    await primaryBtn.hover();
    const colorSamples = await page.evaluate(() => {
      const bodyStyle = getComputedStyle(document.body);
      const headerEl = document.querySelector(".sp-header")!;
      const insChip = document.querySelector(".sp-chip-insurgent")!;
      const hegChip = document.querySelector(".sp-chip-hegemony")!;
      const primary = document.querySelector("footer.sp-action-bar button.sp-btn-primary")!;
      return {
        bodyFg: bodyStyle.color,
        bodyBg: bodyStyle.backgroundColor,
        headerFg: getComputedStyle(headerEl).color,
        headerBg: getComputedStyle(headerEl).backgroundColor,
        insFg: getComputedStyle(insChip).color,
        insBg: getComputedStyle(insChip).backgroundColor,
        hegFg: getComputedStyle(hegChip).color,
        hegBg: getComputedStyle(hegChip).backgroundColor,
        primaryHoverFg: getComputedStyle(primary).color,
        primaryHoverBg: getComputedStyle(primary).backgroundColor,
      };
    });
    expect(contrastRatio(parseRgb(colorSamples.bodyFg), parseRgb(colorSamples.bodyBg))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(parseRgb(colorSamples.headerFg), parseRgb(colorSamples.headerBg))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(parseRgb(colorSamples.insFg), parseRgb(colorSamples.insBg))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(parseRgb(colorSamples.hegFg), parseRgb(colorSamples.hegBg))).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(parseRgb(colorSamples.primaryHoverFg), parseRgb(colorSamples.primaryHoverBg)),
    ).toBeGreaterThanOrEqual(4.5);

    // Also verify hovered Hegemony primary button contrast >= 4.5:1
    await page.goto("/?mode=fixtures&preset=u2_movement_privacy&role=hegemony");
    const hegPrimaryBtn = page.locator("footer.sp-action-bar button.sp-btn-primary").first();
    await expect(hegPrimaryBtn).toBeVisible();
    await hegPrimaryBtn.hover();
    const hegHoverColors = await page.evaluate(() => {
      const primary = document.querySelector("footer.sp-action-bar button.sp-btn-primary")!;
      return {
        fg: getComputedStyle(primary).color,
        bg: getComputedStyle(primary).backgroundColor,
      };
    });
    expect(contrastRatio(parseRgb(hegHoverColors.fg), parseRgb(hegHoverColors.bg))).toBeGreaterThanOrEqual(4.5);

    // 3. Reduced motion emulation
    await page.emulateMedia({ reducedMotion: "reduce" });
    const transitionDur = await page.evaluate(() => {
      const btn = document.querySelector("button")!;
      return getComputedStyle(btn).transitionDuration;
    });
    expect(Number.parseFloat(transitionDur)).toBeLessThanOrEqual(0.001);

    // 4. U-P2-13 & U-P2-16: Forced colors emulation (both dark and light schemes) with computed WCAG contrast checks
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ forcedColors: "active", colorScheme: scheme });
      await expect(page.getByText("Starcell Survey")).toBeVisible();
      const fcAudit = await page.evaluate(() => {
        const bodyStyle = getComputedStyle(document.body);
        const headerEl = document.querySelector(".sp-header")!;
        const btn = document.querySelector("header.sp-header button:not(:disabled):not([aria-disabled=\"true\"])")!;
        const primary = document.querySelector("footer.sp-action-bar button.sp-btn-primary")!;
        const insChip = document.querySelector(".sp-chip-insurgent")!;
        const hegChip = document.querySelector(".sp-chip-hegemony")!;
        return {
          bodyFg: bodyStyle.color,
          bodyBg: bodyStyle.backgroundColor,
          headerFg: getComputedStyle(headerEl).color,
          headerBg: getComputedStyle(headerEl).backgroundColor,
          btnFg: getComputedStyle(btn).color,
          btnBg: getComputedStyle(btn).backgroundColor,
          btnAdjust: getComputedStyle(btn).forcedColorAdjust,
          primaryFg: getComputedStyle(primary).color,
          primaryBg: getComputedStyle(primary).backgroundColor,
          insFg: getComputedStyle(insChip).color,
          insBg: getComputedStyle(insChip).backgroundColor,
          insAdjust: getComputedStyle(insChip).forcedColorAdjust,
          hegFg: getComputedStyle(hegChip).color,
          hegBg: getComputedStyle(hegChip).backgroundColor,
          hegAdjust: getComputedStyle(hegChip).forcedColorAdjust,
        };
      });
      expect(fcAudit.btnAdjust).not.toBe("none");
      expect(fcAudit.insAdjust).not.toBe("none");
      expect(fcAudit.hegAdjust).not.toBe("none");
      expect(
        contrastRatio(parseRgb(fcAudit.bodyFg), parseRgb(fcAudit.bodyBg)),
        `Forced-colors (${scheme}) body contrast`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(parseRgb(fcAudit.headerFg), parseRgb(fcAudit.headerBg)),
        `Forced-colors (${scheme}) header contrast`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(parseRgb(fcAudit.btnFg), parseRgb(fcAudit.btnBg)),
        `Forced-colors (${scheme}) button contrast`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(parseRgb(fcAudit.primaryFg), parseRgb(fcAudit.primaryBg)),
        `Forced-colors (${scheme}) primary button contrast`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(parseRgb(fcAudit.insFg), parseRgb(fcAudit.insBg)),
        `Forced-colors (${scheme}) insurgent chip contrast`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(parseRgb(fcAudit.hegFg), parseRgb(fcAudit.hegBg)),
        `Forced-colors (${scheme}) hegemony chip contrast`,
      ).toBeGreaterThanOrEqual(4.5);
    }
    await page.emulateMedia({ forcedColors: "none", colorScheme: "dark", reducedMotion: "no-preference" });

    // 5. 200% zoom layout safety (640x360 CSS viewport): zero horizontal overflow & panel toggle visible
    await page.setViewportSize({ width: 640, height: 360 });
    const zoomOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(zoomOverflow.scrollWidth).toBeLessThanOrEqual(zoomOverflow.innerWidth);
    await expect(page.getByRole("button", { name: "Panel" })).toBeVisible();
  });
});
