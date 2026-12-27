import { expect, test } from "@playwright/test";

const SECRET_CANARIES = [
  "CANARY_HEG_STR_99",
  "CANARY_AI_ITEM_77",
  "CANARY_DECK_ORDER_55",
  "CANARY_RNG_SEED_33",
];

test.describe("Gate J — U1 Orbital Survey & Grayscale + U2 Opponent-Secret Isolation", () => {
  test("U1: 1280x720 zero overflow, 5+ environ card expansion, reaction badges, and grayscale faction distinction", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/?mode=fixtures&preset=u1_orbital");

    await expect(page.getByText("Starcell Survey")).toBeVisible();
    await expect(page.getByTestId("active-turn-role")).toContainText("INSURGENT TURN");
    await expect(page.getByTestId("deciding-role")).toContainText("INSURGENT DECIDES");

    // Zero horizontal overflow at 1280x720
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth);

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

    // Grayscale faction distinction: shape + label remain distinct under 100% grayscale
    await page.addStyleTag({ content: "html { filter: grayscale(100%); }" });
    const chipStyles = await page.evaluate(() => {
      const ins = document.querySelector(".sp-chip-insurgent");
      const heg = document.querySelector(".sp-chip-hegemony");
      if (!ins || !heg) return null;
      const insStyle = getComputedStyle(ins);
      const hegStyle = getComputedStyle(heg);
      return {
        insText: ins.textContent?.trim() ?? "",
        hegText: heg.textContent?.trim() ?? "",
        insClipPath: insStyle.clipPath,
        hegBoxShadow: hegStyle.boxShadow,
        hegBorderRadius: hegStyle.borderRadius,
      };
    });
    expect(chipStyles).not.toBeNull();
    expect(chipStyles!.insClipPath).toContain("polygon");
    expect(chipStyles!.hegBoxShadow).not.toBe("none");
    expect(chipStyles!.insText).not.toBe(chipStyles!.hegText);

    // Verify grayscale screenshot capture succeeds in memory without committing artifacts
    const shot = await page.screenshot({ fullPage: false });
    expect(shot.byteLength).toBeGreaterThan(1000);
  });

  test("U2: opponent-secret canary scan across DOM, ARIA, title, storage, console + undo & save", async ({
    page,
  }) => {
    const consoleLogs: string[] = [];
    page.on("console", (msg) => consoleLogs.push(msg.text()));

    await page.goto("/?mode=fixtures&preset=u2_movement_privacy&role=insurgent");
    await expect(page.getByText("Move Units & Operatives", { exact: true })).toBeVisible();

    // Open decision drawer, commit move, save, undo, reload
    await page.getByRole("button", { name: /Open Move Units/i }).click();
    await page.getByRole("button", { name: "Commit Move Order" }).click();

    await page.getByRole("button", { name: "Save" }).click();
    const undoBtn = page.getByRole("button", { name: "Undo" });
    await expect(undoBtn).toBeEnabled();
    await undoBtn.click();
    await expect(page.getByRole("button", { name: /Open Move Units/i })).toBeVisible();

    // Reload and verify still zero leaks
    await page.reload();
    await expect(page.getByText("Starcell Survey")).toBeVisible();

    const surfaceDump = await page.evaluate(() => {
      const ariaAttrs: string[] = [];
      for (const el of document.querySelectorAll("*")) {
        for (const attr of el.getAttributeNames()) {
          if (attr.startsWith("aria-") || attr === "title") {
            ariaAttrs.push(el.getAttribute(attr) ?? "");
          }
        }
      }
      const ls = Object.entries(window.localStorage).map(([k, v]) => `${k}=${v}`).join(" ");
      const ss = Object.entries(window.sessionStorage).map(([k, v]) => `${k}=${v}`).join(" ");
      return [
        document.title,
        document.documentElement.innerHTML,
        document.body.innerText,
        ariaAttrs.join(" "),
        ls,
        ss,
      ].join("\n");
    });

    const combined = `${surfaceDump}\n${consoleLogs.join("\n")}`;
    for (const canary of SECRET_CANARIES) {
      expect(combined).not.toContain(canary);
    }
  });
});
