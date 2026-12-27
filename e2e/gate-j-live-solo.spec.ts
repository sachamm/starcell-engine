import { expect, test, type Page } from "@playwright/test";

/**
 * Collects every client-visible surface for Gate B opponent-secret canary scanning:
 * document.title, DOM HTML & text, ARIA/title attributes, localStorage, sessionStorage,
 * and browser console messages.
 */
async function collectClientSurfaces(
  page: Page,
  consoleLogs: readonly string[],
): Promise<string> {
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

/**
 * Plays up to `maxSteps` live human decisions through the real DecisionDrawer
 * (with OddsCard verification), allowing the opponent AI to auto-step between turns.
 */
async function playLiveHumanSteps(
  page: Page,
  maxSteps: number,
  exerciseUndoOnce = false,
): Promise<{
  readonly submittedSteps: number;
  readonly didUndo: boolean;
  readonly sawOddsCard: boolean;
}> {
  let submittedSteps = 0;
  let didUndo = false;
  let sawOddsCard = false;

  for (let i = 0; i < maxSteps; i += 1) {
    // Wait briefly for either an enabled Open button or match completion
    const openBtn = page.locator("footer.sp-action-bar button.sp-btn-primary").first();
    const matchComplete = page.getByTestId("action-bar-summary").getByText(/Match Complete/i);

    const ready = await Promise.race([
      openBtn
        .waitFor({ state: "visible", timeout: 8000 })
        .then(() => "prompt" as const)
        .catch(() => "timeout" as const),
      matchComplete
        .waitFor({ state: "visible", timeout: 8000 })
        .then(() => "complete" as const)
        .catch(() => "timeout" as const),
    ]);

    if (ready !== "prompt") {
      break;
    }

    await expect(openBtn).toBeEnabled({ timeout: 5000 });

    if (exerciseUndoOnce && !didUndo) {
      const undoBtn = page.getByRole("button", { name: "Undo" });
      if (await undoBtn.isEnabled()) {
        await undoBtn.click();
        await expect(page.getByTestId("aria-live-region")).toContainText(
          /Undid last reversible step/i,
        );
        didUndo = true;
        await page.waitForTimeout(50);
        continue;
      }
    }

    await openBtn.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();

    const oddsCard = dialog.locator(".sp-odds-card");
    if ((await oddsCard.count()) > 0) {
      sawOddsCard = true;
    }

    // Explicitly click an enabled legal option button when present before committing
    const firstOptionBtn = dialog
      .locator('[data-testid="live-legal-options"] button:not([disabled])')
      .first();
    if ((await firstOptionBtn.count()) > 0) {
      await firstOptionBtn.click();
    }

    const commitBtn = dialog.locator(".sp-odds-card button.sp-btn-primary");
    await expect(commitBtn).toBeEnabled({ timeout: 5000 });
    await commitBtn.click();
    await expect(dialog).toBeHidden({ timeout: 5000 });
    submittedSteps += 1;

    // Small settle pause so AI auto-stepper & beat playback advance cleanly
    await page.waitForTimeout(80);
  }

  return { submittedSteps, didUndo, sawOddsCard };
}

test.describe("Gate J — Live Solo vs. AI Wiring, Persistence & Opponent-Secret Isolation", () => {
  test("Live Solo (Insurgent vs. Hegemony AI on scn_spark): real turns, odds cards, beats, undo, save/reload & canary scan", async ({
    page,
  }) => {
    const consoleLogs: string[] = [];
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    page.on("console", (msg) => {
      consoleLogs.push(msg.text());
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/?mode=live&scenario=scn_spark&role=insurgent&seed=e2e-live-spark-ins");

    await expect(page.locator('[data-session-mode="live"]')).toBeVisible();
    await expect(page.locator('[data-viewer-role="insurgent"]')).toBeVisible();
    await expect(page.getByTestId("turn-indicator")).toContainText("Turn 1/6");
    await expect(page.locator('[data-planet-id="planet_01"]')).toBeVisible();
    await expect(page.locator('[data-planet-id="planet_02"]')).toBeVisible();

    // Speed up beat playback for deterministic E2E progression
    await page.getByLabel("Playback Speed").selectOption("Skip");

    // Play real human decisions through setup & live Turn 1 actions (triggering Hegemony AI)
    const runResult = await playLiveHumanSteps(page, 7, true);
    expect(runResult.submittedSteps).toBeGreaterThanOrEqual(3);
    expect(runResult.sawOddsCard).toBe(true);

    // Verify real Undo integration: either exercised cleanly when reversible, or
    // disabled with a real host-reported undo barrier reason (e.g. opponent_disclosure)
    if (!runResult.didUndo) {
      const undoBtn = page.getByRole("button", { name: "Undo" });
      await expect(undoBtn).toBeDisabled();
      const undoReason = await undoBtn.getAttribute("data-undo-reason");
      expect(undoReason).toBeTruthy();
    }

    // Check real causal event / PresentationBeat log entries
    await page.getByRole("tab", { name: "Log" }).click();
    const logCount = await page.locator('[data-testid="causal-event-log"] li').count();
    expect(logCount).toBeGreaterThan(0);

    // Real Save -> Reload -> Load round-trip via SessionStorageClient + opaque localStorage
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByTestId("aria-live-region")).toContainText(/Saved snapshot/i);

    const turnBeforeReload = await page.getByTestId("turn-indicator").innerText();
    await page.reload();
    await expect(page.locator('[data-session-mode="live"]')).toBeVisible();
    await page.getByRole("button", { name: "Load" }).click();
    await expect(page.getByTestId("aria-live-region")).toContainText(/Loaded snapshot/i);
    await expect(page.getByTestId("turn-indicator")).toHaveText(turnBeforeReload);

    // Zero console or page errors
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);

    // Gate B Opponent-Secret Canary Scan (Insurgent seat must never see concealed Hegemony units,
    // raw deck order, or host RNG / authoritative state internals anywhere in DOM/ARIA/storage/console)
    const combined = await collectClientSurfaces(page, consoleLogs);
    const forbiddenCanaries = [
      "xoshiro128ss",
      "unit_heg_line",
      "unit_heg_patrol",
      "unit_heg_militia",
      "drawPile",
      "discardPile",
      "resolutionStack",
      "activeDecisionWindow",
      "card_01",
      "card_02",
    ];
    for (const canary of forbiddenCanaries) {
      expect(combined).not.toContain(canary);
    }
  });

  test("Live Solo (Hegemony vs. Insurgent AI on scn_flashpoint): real turns, AI progression & opponent-secret canary scan", async ({
    page,
  }) => {
    const consoleLogs: string[] = [];
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    page.on("console", (msg) => {
      consoleLogs.push(msg.text());
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/?mode=live&scenario=scn_flashpoint&role=hegemony&seed=e2e-live-flash-heg");

    await expect(page.locator('[data-session-mode="live"]')).toBeVisible();
    await expect(page.locator('[data-viewer-role="hegemony"]')).toBeVisible();
    await expect(page.getByTestId("turn-indicator")).toContainText("Turn 1/7");

    await page.getByLabel("Playback Speed").selectOption("Skip");

    const runResult = await playLiveHumanSteps(page, 6);
    expect(runResult.submittedSteps).toBeGreaterThanOrEqual(3);
    expect(runResult.sawOddsCard).toBe(true);

    // Save to localStorage to verify opaque envelope hides Insurgent AI secrets too
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByTestId("aria-live-region")).toContainText(/Saved snapshot/i);

    await page.getByRole("tab", { name: "Log" }).click();
    const logCount = await page.locator('[data-testid="causal-event-log"] li').count();
    expect(logCount).toBeGreaterThan(0);

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);

    // Gate B Opponent-Secret Canary Scan (Hegemony seat must never see Insurgent AI hidden possessions,
    // deck order, or host RNG internals in DOM/ARIA/title/storage/console)
    const combined = await collectClientSurfaces(page, consoleLogs);
    const forbiddenCanaries = [
      "xoshiro128ss",
      "personal_shield",
      "ecm_scrambler",
      "valuables_cache",
      "bodyguard_bot",
      "drawPile",
      "resolutionStack",
      "card_01",
    ];
    for (const canary of forbiddenCanaries) {
      expect(combined).not.toContain(canary);
    }
  });

  test("Default root '/' boots in Live Solo mode and switches cleanly between scenarios and Fixture Preview", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.goto("/");
    await expect(page.locator('[data-session-mode="live"]')).toBeVisible();
    await expect(page.getByTestId("turn-indicator")).toContainText("Turn 1/6");

    // Switch scenario to scn_flashpoint (7 turns)
    await page.getByLabel("Scenario").selectOption("scn_flashpoint");
    await expect(page.getByTestId("turn-indicator")).toContainText("Turn 1/7");

    // Switch to Fixture Preview mode and verify preset controls appear
    await page.getByLabel("Session Mode").selectOption("fixtures");
    await expect(page.locator('[data-session-mode="fixtures"]')).toBeVisible();
    await expect(page.getByLabel("Demo Preset")).toBeVisible();

    // Switch back to Live Solo vs. AI
    await page.getByLabel("Session Mode").selectOption("live");
    await expect(page.locator('[data-session-mode="live"]')).toBeVisible();

    expect(pageErrors).toEqual([]);
  });
});
