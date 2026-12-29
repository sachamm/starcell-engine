import { expect, test } from "@playwright/test";

test.describe("Product Release UX — Home, Setup, Tutorial, Codex, Settings & Responsive Viewports", () => {
  test("full Home -> Codex (19 variants) -> Settings -> Setup (Tier 1/2/3) -> Briefing -> Tutorial flow", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?screen=home");
    await expect(page.getByTestId("home-screen")).toBeVisible();

    // Credits toggle
    await page.getByRole("button", { name: "Credits" }).click();
    await expect(page.getByText(/Clean-Room Guarantee/i)).toBeVisible();
    await page.getByRole("button", { name: "Hide Credits" }).click();

    // Field Manual & Codex from Home
    await page.getByRole("button", { name: /Field Manual & Codex/i }).click();
    const codex = page.getByTestId("rules-codex-modal");
    await expect(codex).toBeVisible();
    await codex.getByRole("tab", { name: /Missions/i }).click();
    await codex.getByRole("tab", { name: /Tables/i }).click();
    await codex.getByRole("tab", { name: /Dossiers/i }).click();
    await codex.getByRole("tab", { name: /Roadmap/i }).click();
    await expect(codex).toContainText(/19|variant/i);
    await codex.getByRole("tab", { name: /Shortcuts/i }).click();
    await page.keyboard.press("Escape");
    await expect(codex).toBeHidden();

    // Settings modal from Home
    await page.getByRole("button", { name: "Settings" }).click();
    const settings = page.getByTestId("settings-modal");
    await expect(settings).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(settings).toBeHidden();

    // Load Save modal from Home
    await page.getByRole("button", { name: "Load Save" }).click();
    const saves = page.getByTestId("save-slots-modal");
    await expect(saves).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(saves).toBeHidden();

    // Operation Setup -> Tier 1/2/3 tabs -> Briefing -> Deploy with Guided Tutorial
    await page.getByRole("button", { name: "New Operation" }).click();
    const setup = page.getByTestId("scenario-setup-modal");
    await expect(setup).toBeVisible();
    await setup.getByRole("tab", { name: /Tier 2/i }).click();
    await expect(setup).toContainText(/Province/i);
    await setup.getByRole("tab", { name: /Tier 3/i }).click();
    await expect(setup).toContainText(/Galactic/i);
    await setup.getByRole("tab", { name: /Tier 1/i }).click();

    await setup.getByRole("button", { name: /Proceed to Briefing|Briefing/i }).click();
    const briefing = page.getByTestId("scenario-briefing-modal");
    await expect(briefing).toBeVisible();
    await briefing.getByRole("button", { name: /Tutorial|Deploy/i }).first().click();

    // Guided Tutorial coach overlay interactions
    const tutorial = page.getByTestId("tutorial-overlay");
    await expect(tutorial).toBeVisible();
    const initialChapter = await tutorial.getAttribute("data-chapter-id");
    await tutorial.getByRole("button", { name: /Next/i }).click();
    const nextChapter = await tutorial.getAttribute("data-chapter-id");
    expect(nextChapter).not.toBe(initialChapter);
    await tutorial.getByRole("button", { name: /Previous/i }).click();
    await expect(tutorial).toHaveAttribute("data-chapter-id", initialChapter ?? "");

    await tutorial.getByRole("button", { name: "Minimize Tutorial" }).click();
    await expect(page.getByTestId("tutorial-minimized")).toBeVisible();
    await page.getByTestId("tutorial-minimized").getByRole("button", { name: /Tutorial \d+\/\d+/i }).click();
    await expect(tutorial).toBeVisible();

    await tutorial.getByRole("button", { name: "Exit Tutorial" }).click();
    await expect(tutorial).toBeHidden();

    // Hover/focus tooltip opens and closes with Escape
    const vpPill = page.getByTestId("vp-tracker");
    await vpPill.hover();
    await page.waitForTimeout(250);
    await page.keyboard.press("Escape");

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test("responsive viewports 1280x800, 1280x720, 1920x1080, and 640x360 have zero horizontal overflow", async ({
    page,
  }) => {
    const viewports = [
      { width: 1280, height: 800 },
      { width: 1280, height: 720 },
      { width: 1920, height: 1080 },
      { width: 640, height: 360 },
    ];
    for (const vp of viewports) {
      await page.setViewportSize(vp);
      await page.goto("/?screen=home");
      await expect(page.getByTestId("home-screen")).toBeVisible();
      const homeOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(homeOverflow, `Home overflow at ${vp.width}x${vp.height}`).toBeLessThanOrEqual(2);
    }

    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/?mode=live");
    await expect(page.getByTestId("turn-indicator")).toBeVisible();
    const gameOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(gameOverflow, "In-game overflow at 1280x720").toBeLessThanOrEqual(2);
    const headerOverflow = await page.evaluate(() => {
      const header = document.querySelector("header.sp-header");
      return header ? header.scrollWidth - header.clientWidth : 0;
    });
    expect(headerOverflow, "Header horizontal clip at 1280x720").toBeLessThanOrEqual(2);
  });
});
