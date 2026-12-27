import { expect, test, type Page } from "@playwright/test";

const SECRET_CANARIES = [
  "CANARY_HEG_STR_99",
  "CANARY_AI_ITEM_77",
  "CANARY_DECK_ORDER_55",
  "CANARY_RNG_SEED_33",
  "checksum ",
];

async function dumpAllSurfaces(page: Page, consoleLogs: readonly string[]): Promise<string> {
  const surfaceDump = await page.evaluate(() => {
    const ariaAttrs: string[] = [];
    for (const el of document.querySelectorAll("*")) {
      for (const attr of el.getAttributeNames()) {
        if (attr.startsWith("aria-") || attr === "title") {
          ariaAttrs.push(el.getAttribute(attr) ?? "");
        }
      }
    }
    const ls = Object.entries(window.localStorage)
      .map(([k, v]) => `${k}=${v}`)
      .join(" ");
    const ss = Object.entries(window.sessionStorage)
      .map(([k, v]) => `${k}=${v}`)
      .join(" ");
    return [
      document.title,
      document.documentElement.innerHTML,
      document.body.innerText,
      ariaAttrs.join(" "),
      ls,
      ss,
    ].join("\n");
  });
  return `${surfaceDump}\n${consoleLogs.join("\n")}`;
}

test.describe("Gate J — U1 Orbital Survey & Grayscale + U2 Opponent-Secret Isolation", () => {
  test("U1: 1280x720 zero overflow, 5+ environ card expansion, reaction badges, computed grayscale & focus-ring verification", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/?mode=fixtures&preset=u1_orbital");

    await expect(page.getByText("Starcell Survey")).toBeVisible();
    await expect(page.getByTestId("active-turn-role")).toContainText("INSURGENT TURN");
    await expect(page.getByTestId("deciding-role")).toContainText("INSURGENT DECIDES");

    // U-P2-7 & U-P2-16: Zero horizontal & vertical overflow, compact <=48px header, and footer completely inside 1280x720 fold
    const layoutMetrics = await page.evaluate(() => {
      const header = document.querySelector("header.sp-header")!;
      const footer = document.querySelector("footer.sp-action-bar")!;
      const hRect = header.getBoundingClientRect();
      const fRect = footer.getBoundingClientRect();
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        scrollHeight: document.documentElement.scrollHeight,
        innerHeight: window.innerHeight,
        headerHeight: hRect.height,
        footerBottom: fRect.bottom,
      };
    });
    expect(layoutMetrics.scrollWidth).toBeLessThanOrEqual(layoutMetrics.innerWidth);
    expect(layoutMetrics.scrollHeight).toBeLessThanOrEqual(layoutMetrics.innerHeight);
    expect(layoutMetrics.headerHeight).toBeLessThanOrEqual(48.5);
    expect(layoutMetrics.footerBottom).toBeLessThanOrEqual(720);

    // Planet 1 uses orbital-ring (3 environs), Planet 2 uses focused-cards (5 environs)
    await expect(page.locator('[data-planet-id="planet_01"]')).toHaveAttribute(
      "data-layout-mode",
      "orbital-ring",
    );
    await expect(page.locator('[data-planet-id="planet_02"]')).toHaveAttribute(
      "data-layout-mode",
      "focused-cards",
    );

    // Per-environ reaction badges
    await expect(page.locator('.sp-reaction-badge[data-status="available"]').first()).toContainText("available");
    await expect(page.locator('.sp-reaction-badge[data-status="used"]').first()).toContainText("used");
    await expect(page.locator('.sp-reaction-badge[data-status="not_eligible"]').first()).toContainText("not eligible");

    // Grayscale faction distinction: computed filter + distinct shape + label remain distinct across phase rail and map
    await page.addStyleTag({ content: "html { filter: grayscale(100%); }" });
    const chipStyles = await page.evaluate(() => {
      const htmlFilter = getComputedStyle(document.documentElement).filter;
      const ins = document.querySelector(".sp-map-stage .sp-chip-insurgent") ?? document.querySelector(".sp-chip-insurgent");
      const heg = document.querySelector(".sp-map-stage .sp-chip-hegemony") ?? document.querySelector(".sp-chip-hegemony");
      if (!ins || !heg) return null;
      const insStyle = getComputedStyle(ins);
      const hegStyle = getComputedStyle(heg);
      return {
        htmlFilter,
        insText: ins.textContent?.trim() ?? "",
        hegText: heg.textContent?.trim() ?? "",
        insClipPath: insStyle.clipPath,
        hegClipPath: hegStyle.clipPath,
        hegBoxShadow: hegStyle.boxShadow,
        hegBorderWidth: hegStyle.borderTopWidth,
      };
    });
    expect(chipStyles).not.toBeNull();
    expect(chipStyles!.htmlFilter).toContain("grayscale(1)");
    expect(chipStyles!.insClipPath).toContain("polygon");
    expect(chipStyles!.hegClipPath).toBe("none");
    expect(chipStyles!.hegBoxShadow).not.toBe("none");
    expect(Number.parseFloat(chipStyles!.hegBorderWidth)).toBeGreaterThanOrEqual(2);
    expect(chipStyles!.insText).not.toBe(chipStyles!.hegText);
    expect(chipStyles!.insText).toMatch(/INS/i);
    expect(chipStyles!.hegText).toMatch(/HEG/i);

    // Real computed focus-ring assertion via keyboard Tab (replacing byte-length screenshot check)
    await page.keyboard.press("Tab");
    const focusRing = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return null;
      const st = getComputedStyle(el);
      return {
        tag: el.tagName,
        outlineStyle: st.outlineStyle,
        outlineWidth: Number.parseFloat(st.outlineWidth),
      };
    });
    expect(focusRing).not.toBeNull();
    expect(focusRing!.outlineStyle).not.toBe("none");
    expect(focusRing!.outlineWidth).toBeGreaterThanOrEqual(2);
  });

  test("U2: opponent-secret canary scan across intermediate dialogs, DOM, ARIA, title, storage, console, undo, save, back & reload", async ({
    page,
  }) => {
    const consoleLogs: string[] = [];
    page.on("console", (msg) => consoleLogs.push(msg.text()));

    await page.goto("/?mode=fixtures&preset=u2_movement_privacy&role=insurgent");
    await expect(page.getByText("Move Units & Operatives", { exact: true })).toBeVisible();

    // Open decision drawer and scan intermediate dialog surface
    await page.getByRole("button", { name: /Open Move Units/i }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    const dialogDump = await dumpAllSurfaces(page, consoleLogs);
    for (const canary of SECRET_CANARIES) {
      expect(dialogDump).not.toContain(canary);
    }

    await page.getByRole("button", { name: "Commit Move Order" }).click();
    await expect(page.getByRole("dialog")).toBeHidden();

    // Save announces "Saved snapshot." with zero checksum AND shows visible non-blocking toast even with active prompt (U-P2-5)
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByTestId("aria-live-region")).toHaveText("Saved snapshot.");
    await expect(page.getByTestId("status-toast")).toBeVisible();
    await expect(page.getByTestId("status-toast")).toContainText("Saved snapshot.");
    const saveDump = await dumpAllSurfaces(page, consoleLogs);
    for (const canary of SECRET_CANARIES) {
      expect(saveDump).not.toContain(canary);
    }

    const undoBtn = page.getByRole("button", { name: "Undo" });
    await expect(undoBtn).toBeEnabled();
    await undoBtn.click();
    await expect(page.getByRole("button", { name: /Open Move Units/i })).toBeVisible();
    await expect(page.getByTestId("status-toast")).toContainText("Undid last reversible step.");
    await page.getByRole("button", { name: "Dismiss notification" }).click();
    await expect(page.getByTestId("status-toast")).toHaveCount(0);
    const undoDump = await dumpAllSurfaces(page, consoleLogs);
    for (const canary of SECRET_CANARIES) {
      expect(undoDump).not.toContain(canary);
    }

    // Navigate away and Back, then reload, scanning at every boundary
    await page.goto("/?mode=fixtures&preset=u1_orbital");
    await page.goBack();
    await expect(page.getByText("Starcell Survey")).toBeVisible();
    const backDump = await dumpAllSurfaces(page, consoleLogs);
    for (const canary of SECRET_CANARIES) {
      expect(backDump).not.toContain(canary);
    }

    await page.reload();
    await expect(page.getByText("Starcell Survey")).toBeVisible();
    const reloadDump = await dumpAllSurfaces(page, consoleLogs);
    for (const canary of SECRET_CANARIES) {
      expect(reloadDump).not.toContain(canary);
    }
  });
});
