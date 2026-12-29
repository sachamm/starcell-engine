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
    expect(await page.evaluate(() => localStorage.getItem("starcell_tutorial_completed_v1"))).toBeNull();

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

  test("Interactive Starting Deployment: map placement, military cap, unlimited operatives, controls, List View & orbital staging", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/?mode=live&scenario=scn_spark&role=hegemony&seed=e2e-deploy-1");

    // Deploy tab auto-activates with map banner and staging panel
    const deployPanel = page.getByTestId("deployment-panel");
    await expect(deployPanel).toBeVisible();
    await expect(page.getByTestId("map-deployment-banner")).toBeVisible();
    await expect(page.getByTestId("right-tab-deploy")).toHaveAttribute("aria-selected", "true");

    // Zero overflow & compact header/footer inside 1280x720 fold
    const metrics = await page.evaluate(() => {
      const header = document.querySelector("header.sp-header")!;
      const footer = document.querySelector("footer.sp-action-bar")!;
      return {
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        headerH: header.getBoundingClientRect().height,
        footerBottom: footer.getBoundingClientRect().bottom,
      };
    });
    expect(metrics.overflowX).toBeLessThanOrEqual(2);
    expect(metrics.headerH).toBeLessThanOrEqual(48.5);
    expect(metrics.footerBottom).toBeLessThanOrEqual(720);

    // Click an eligible environ card on the map to deploy the selected military unit
    const firstEligibleCard = page.locator(".sp-planet-deploy-eligible .sp-environ-card").first();
    const targetEnvId = await firstEligibleCard.getAttribute("data-environ-id");
    expect(targetEnvId).toBeTruthy();
    const meterTextBefore = await firstEligibleCard.getByTestId("environ-deploy-meter").innerText();
    expect(meterTextBefore).toMatch(/MIL 0\/\d+/);
    await firstEligibleCard.click();
    await expect(firstEligibleCard.getByTestId("environ-staged-preview")).toBeVisible();
    const capMatch = meterTextBefore.match(/MIL 0\/(\d+)/);
    const cap = Number(capMatch?.[1] ?? "2");

    // Fill this environ up to its military cap
    for (let i = 1; i < cap; i += 1) {
      await firstEligibleCard.click();
    }
    await expect(firstEligibleCard.getByTestId("environ-deploy-meter")).toContainText(
      `MIL ${cap}/${cap}`,
    );
    await expect(firstEligibleCard).toHaveClass(/sp-environ-deploy-blocked/);

    // Now select an operative — the FULL military environ MUST still accept it (no stacking cap!)
    const firstOpCardBtn = deployPanel
      .locator('[data-testid="staged-operative-card"] .sp-deploy-card-select-btn')
      .first();
    await firstOpCardBtn.click();
    await expect(firstEligibleCard).not.toHaveClass(/sp-environ-deploy-blocked/);
    await firstEligibleCard.click();
    await expect(firstEligibleCard.getByTestId("environ-staged-preview")).toContainText(/\+1 OP/);

    // Exercise Undo, Clear, Auto-Deploy, and List View parity
    const toolbar = page.getByTestId("deployment-toolbar");
    await toolbar.getByRole("button", { name: "Undo" }).click();
    await toolbar.getByRole("button", { name: "Clear" }).click();
    await expect(page.getByTestId("deployment-confirm-btn")).toBeDisabled();

    // Check List View shows Deploy Here parity
    await page.getByRole("button", { name: "List View" }).click();
    await expect(page.getByTestId("list-deployment-banner")).toBeVisible();
    await expect(page.getByRole("button", { name: "Deploy Here" }).first()).toBeVisible();
    await page.getByRole("button", { name: "Map View" }).click();

    await toolbar.getByRole("button", { name: "Auto-Deploy" }).click();
    const confirmBtn = page.getByTestId("deployment-confirm-btn");
    await expect(confirmBtn).toBeEnabled();

    const prevSeq = Number(
      (await page.getByTestId("aria-live-region").getAttribute("data-submit-seq")) ?? "0",
    );
    await confirmBtn.click();
    await expect(page.getByTestId("aria-live-region")).toHaveAttribute(
      "data-submit-seq",
      String(prevSeq + 1),
      { timeout: 5000 },
    );

    // Orbital staging mode (Insurgent controls 0 planets in scn_spark)
    await page.goto("/?mode=live&scenario=scn_spark&role=insurgent&seed=e2e-deploy-2");
    await expect(page.getByTestId("orbital-staging-card")).toBeVisible();
    const orbitalBtn = page.getByTestId("deployment-confirm-btn");
    await expect(orbitalBtn).toContainText(/Confirm Orbital Staging/i);
    await expect(orbitalBtn).toBeEnabled();
    await orbitalBtn.click();
    await expect(page.getByTestId("orbital-staging-card")).toBeHidden({ timeout: 5000 });

    // Regression (PR #17 Codex P2): switching sessions with the same promptId (prompt_1) must reset deployment draft
    await page.goto("/?mode=live&scenario=scn_spark&role=hegemony&seed=e2e-deploy-reset-1");
    await expect(page.getByTestId("deployment-progress")).toContainText(/^0\/\d+ Military/);
    await page.locator(".sp-planet-deploy-eligible .sp-environ-card").first().click();
    await expect(page.getByTestId("deployment-progress")).toContainText(/^1\/\d+ Military/);
    // Return to main menu via header brand button and start a fresh Hegemony operation
    await page.getByRole("button", { name: "Return to Main Menu" }).click();
    await expect(page.getByTestId("home-screen")).toBeVisible();
    await page.getByRole("button", { name: "New Operation" }).click();
    const setup = page.getByTestId("scenario-setup-modal");
    await expect(setup).toBeVisible();
    await setup.getByRole("button", { name: /Proceed to Briefing|Briefing/i }).click();
    const briefing = page.getByTestId("scenario-briefing-modal");
    await expect(briefing).toBeVisible();
    await briefing.getByRole("button", { name: /Deploy/i }).first().click();
    await expect(page.getByTestId("deployment-panel")).toBeVisible();
    await expect(page.getByTestId("deployment-progress")).toContainText(/^0\/\d+ Military/);

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
