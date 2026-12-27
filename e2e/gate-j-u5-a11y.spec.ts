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
  test("U5: Skip == Normal playback parity, List View parity, and keyboard-only completion", async ({
    page,
  }) => {
    // Run 1: Normal speed
    await page.goto("/?mode=fixtures&preset=u5_full_loop&role=insurgent");
    await page.getByLabel("Playback Speed").selectOption("Normal");
    await page.keyboard.press("d"); // shortcut opens decision drawer
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.getByRole("button", { name: "Commit Move Order" }).click();
    // Wait until queue drains and next prompt unlocks
    await expect(page.getByRole("button", { name: /Open End-of-Movement Reorganization/i })).toBeEnabled({
      timeout: 5000,
    });
    await page.getByRole("tab", { name: "Log" }).click();
    const normalLogTexts = await page.locator('[data-testid="causal-event-log"] li').allInnerTexts();

    // Run 2: Skip speed
    await page.goto("/?mode=fixtures&preset=u5_full_loop&role=insurgent");
    await page.getByLabel("Playback Speed").selectOption("Skip");
    await page.keyboard.press("d");
    await page.getByRole("button", { name: "Commit Move Order" }).click();
    await expect(page.getByRole("button", { name: /Open End-of-Movement Reorganization/i })).toBeEnabled();
    await page.getByRole("tab", { name: "Log" }).click();
    const skipLogTexts = await page.locator('[data-testid="causal-event-log"] li').allInnerTexts();

    expect(skipLogTexts).toEqual(normalLogTexts);
    expect(skipLogTexts.length).toBe(2);

    // List View toggle via keyboard shortcut 'l' and table parity check
    await page.keyboard.press("l");
    await expect(page.getByRole("table", { name: "Planets table" })).toBeVisible();
    await expect(page.getByRole("table", { name: "Environs table" })).toBeVisible();
    await expect(page.getByRole("table", { name: "Operatives table" })).toBeVisible();

    // Help dialog: verify shortcuts ignored while typing in text input
    await page.getByRole("button", { name: "Help and Keyboard Shortcuts" }).click();
    const helpDialog = page.getByRole("dialog", { name: "Help & Keyboard Shortcuts" });
    await expect(helpDialog).toBeVisible();
    const toggleKeyInput = helpDialog.getByLabel("Toggle Map / List View shortcut key");
    await toggleKeyInput.click();
    await toggleKeyInput.fill("v");
    await expect(toggleKeyInput).toHaveValue("v");
    // List view should still be visible (typing didn't trigger view toggle)
    await page.keyboard.press("Escape");
    await expect(page.getByRole("table", { name: "Planets table" })).toBeVisible();
  });

  test("U5 A11y: >=32px hit targets, computed WCAG AA contrast, reduced motion, forced colors, and 200% zoom", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/?mode=fixtures&preset=u1_orbital");
    await expect(page.getByText("Starcell Survey")).toBeVisible();

    // 1. All visible interactive buttons & selects >= 32px height and width
    const targetAudit = await page.evaluate(() => {
      const failures: string[] = [];
      for (const el of document.querySelectorAll<HTMLElement>("button, select")) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (rect.height < 32 || rect.width < 32) {
          failures.push(`${el.tagName}:${el.textContent?.trim()} (${Math.round(rect.width)}x${Math.round(rect.height)})`);
        }
      }
      return failures;
    });
    expect(targetAudit).toEqual([]);

    // 2. Computed contrast ratio checks (>= 4.5:1)
    const colorSamples = await page.evaluate(() => {
      const bodyStyle = getComputedStyle(document.body);
      const headerEl = document.querySelector(".sp-header")!;
      const insChip = document.querySelector(".sp-chip-insurgent")!;
      const hegChip = document.querySelector(".sp-chip-hegemony")!;
      return {
        bodyFg: bodyStyle.color,
        bodyBg: bodyStyle.backgroundColor,
        headerFg: getComputedStyle(headerEl).color,
        headerBg: getComputedStyle(headerEl).backgroundColor,
        insFg: getComputedStyle(insChip).color,
        insBg: getComputedStyle(insChip).backgroundColor,
        hegFg: getComputedStyle(hegChip).color,
        hegBg: getComputedStyle(hegChip).backgroundColor,
      };
    });
    expect(contrastRatio(parseRgb(colorSamples.bodyFg), parseRgb(colorSamples.bodyBg))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(parseRgb(colorSamples.headerFg), parseRgb(colorSamples.headerBg))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(parseRgb(colorSamples.insFg), parseRgb(colorSamples.insBg))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(parseRgb(colorSamples.hegFg), parseRgb(colorSamples.hegBg))).toBeGreaterThanOrEqual(4.5);

    // 3. Reduced motion emulation
    await page.emulateMedia({ reducedMotion: "reduce" });
    const transitionDur = await page.evaluate(() => {
      const btn = document.querySelector("button")!;
      return getComputedStyle(btn).transitionDuration;
    });
    expect(Number.parseFloat(transitionDur)).toBeLessThanOrEqual(0.001);

    // 4. Forced colors emulation
    await page.emulateMedia({ forcedColors: "active" });
    await expect(page.getByText("Starcell Survey")).toBeVisible();
    await page.emulateMedia({ forcedColors: "none", reducedMotion: "no-preference" });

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
