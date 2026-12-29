import { expect, test, type Page } from "@playwright/test";
import { decodeTrustedSoloSaveEnvelope } from "../engine/ui/view-model/live-decision.js";

async function readDecodedLiveSaveState(
  page: Page,
  expectedScenarioId?: string,
): Promise<{
  readonly scenarioId?: string;
  readonly actionLog?: ReadonlyArray<{
    readonly role?: string;
    readonly action?: { readonly type?: string; readonly data?: Readonly<Record<string, unknown>> };
    readonly gameAction?: { readonly kind?: string; readonly payload?: Readonly<Record<string, unknown>> };
  }>;
  readonly events?: ReadonlyArray<{
    readonly kind?: string;
    readonly payload?: Readonly<Record<string, unknown>>;
  }>;
  readonly actionDeck?: { readonly drawPile?: readonly string[] };
} | null> {
  const rawValues = await page.evaluate(() => Object.values(window.localStorage));
  for (const raw of rawValues) {
    const env = decodeTrustedSoloSaveEnvelope(raw);
    if (env === null) continue;
    let hostEncoded = env.hostBlob.encoded;
    if (hostEncoded.startsWith("solo_v1:")) {
      const inner = JSON.parse(hostEncoded.slice("solo_v1:".length)) as {
        readonly hostBlob?: { readonly encoded?: string };
      };
      if (typeof inner.hostBlob?.encoded === "string") {
        hostEncoded = inner.hostBlob.encoded;
      }
    }
    const snap = JSON.parse(hostEncoded) as {
      readonly state?: {
        readonly scenarioId?: string;
        readonly actionLog?: ReadonlyArray<{
          readonly action?: {
            readonly type?: string;
            readonly data?: Readonly<Record<string, unknown>>;
          };
          readonly gameAction?: {
            readonly kind?: string;
            readonly payload?: Readonly<Record<string, unknown>>;
          };
        }>;
        readonly events?: ReadonlyArray<{
          readonly kind?: string;
          readonly payload?: Readonly<Record<string, unknown>>;
        }>;
        readonly actionDeck?: { readonly drawPile?: readonly string[] };
      };
    };
    if (
      snap.state !== undefined &&
      (expectedScenarioId === undefined || snap.state.scenarioId === expectedScenarioId)
    ) {
      return snap.state;
    }
  }
  return null;
}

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

const INSURGENT_FORBIDDEN_CANARIES = [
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
  "checksum ",
];

const HEGEMONY_FORBIDDEN_CANARIES = [
  "xoshiro128ss",
  "personal_shield",
  "ecm_scrambler",
  "valuables_cache",
  "bodyguard_bot",
  "drawPile",
  "resolutionStack",
  "card_01",
  "checksum ",
];

async function assertNoCanaryLeaks(
  page: Page,
  consoleLogs: readonly string[],
  canaries: readonly string[],
): Promise<void> {
  const combined = await collectClientSurfaces(page, consoleLogs);
  for (const canary of canaries) {
    expect(combined).not.toContain(canary);
  }
}

interface PlayLiveOptions {
  readonly maxSteps: number;
  readonly exerciseUndoOnce?: boolean;
  readonly preferNonDefaultBuilder?: boolean;
  readonly scanIntermediateDialogCanaries?: readonly string[];
  readonly consoleLogs?: readonly string[];
  readonly stopAtGameOver?: boolean;
}

/**
 * Plays up to `maxSteps` live human decisions through the real DecisionDrawer,
 * asserting accepted observable state progression at EVERY step (never silently
 * stopping on timeout or rejected actions).
 */
async function playLiveHumanSteps(
  page: Page,
  options: PlayLiveOptions,
): Promise<{
  readonly submittedSteps: number;
  readonly didUndo: boolean;
  readonly sawOddsCard: boolean;
  readonly exercisedNonDefaultBuilder: boolean;
  readonly exercisedBackAndReset: boolean;
  readonly sawMilitarySearch: boolean;
  readonly sawOperativeSearch: boolean;
  readonly reachedGameOver: boolean;
}> {
  const {
    maxSteps,
    exerciseUndoOnce = false,
    preferNonDefaultBuilder = true,
    scanIntermediateDialogCanaries,
    consoleLogs = [],
    stopAtGameOver = true,
  } = options;

  let submittedSteps = 0;
  let didUndo = false;
  let sawOddsCard = false;
  let exercisedNonDefaultBuilder = false;
  let exercisedBackAndReset = false;
  let sawMilitarySearch = false;
  let sawOperativeSearch = false;
  let reachedGameOver = false;

  for (let i = 0; i < maxSteps; i += 1) {
    const openBtn = page.locator("footer.sp-action-bar button.sp-btn-primary").first();
    const terminalOutcome = page.getByTestId("terminal-outcome");

    const ready = await Promise.race([
      openBtn
        .waitFor({ state: "visible", timeout: 10000 })
        .then(() => "prompt" as const)
        .catch(() => "timeout" as const),
      terminalOutcome
        .waitFor({ state: "visible", timeout: 10000 })
        .then(() => "complete" as const)
        .catch(() => "timeout" as const),
    ]);

    if (ready === "complete") {
      reachedGameOver = true;
      if (stopAtGameOver) {
        break;
      }
    }

    // Fail hard on timeout instead of silently stopping early (R3-P2-10)
    expect(ready, `Timed out waiting for prompt or game_over at step ${i + 1}`).toBe("prompt");
    await expect(openBtn).toBeEnabled({ timeout: 5000 });

    if (exerciseUndoOnce && !didUndo) {
      const undoBtn = page.getByRole("button", { name: "Undo" });
      if (await undoBtn.isEnabled()) {
        await undoBtn.click();
        await expect(page.getByTestId("aria-live-region")).toContainText(
          /Undid last reversible step/i,
        );
        didUndo = true;
        await page.waitForTimeout(40);
        continue;
      }
    }

    await openBtn.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();

    if (scanIntermediateDialogCanaries !== undefined && i === 0) {
      await assertNoCanaryLeaks(page, consoleLogs, scanIntermediateDialogCanaries);
    }

    const oddsCard = dialog.locator(".sp-odds-card");
    if ((await oddsCard.count()) > 0) {
      sawOddsCard = true;
    }

    const decisionKind = await dialog.getAttribute("data-decision-kind");
    const isSearchDeclare = decisionKind === "search.declare";
    const optionButtons = dialog.locator(
      '[data-testid="live-legal-options"] button:not([disabled])',
    );
    const optCount = await optionButtons.count();

    if (isSearchDeclare && optCount > 0) {
      // R3-P1-1: Verify search.declare does NOT auto-select Pass and lets user pick Military & Operative Search
      const commitBtnBeforePick = dialog.locator(".sp-odds-card button.sp-btn-primary");
      await expect(commitBtnBeforePick).toBeDisabled();

      const milBtn = dialog.getByRole("button", { name: /Military Search/i });
      const opBtn = dialog.getByRole("button", { name: /Operative Search/i });

      if ((await milBtn.count()) > 0 && (await milBtn.isEnabled()) && !sawMilitarySearch) {
        await milBtn.click();
        await expect(dialog.getByRole("button", { name: "Back" })).toBeVisible();
        await expect(dialog.getByRole("button", { name: "Reset Draft" })).toBeVisible();
        if (!exercisedBackAndReset) {
          await dialog.getByRole("button", { name: "Back" }).click();
          await expect(milBtn).toBeVisible();
          await milBtn.click();
          await dialog.getByRole("button", { name: "Reset Draft" }).click();
          await expect(milBtn).toBeVisible();
          await milBtn.click();
          exercisedBackAndReset = true;
        }
        sawMilitarySearch = true;
        exercisedNonDefaultBuilder = true;
      } else if ((await opBtn.count()) > 0 && (await opBtn.isEnabled()) && !sawOperativeSearch) {
        await opBtn.click();
        await expect(dialog.getByRole("button", { name: "Back" })).toBeVisible();
        sawOperativeSearch = true;
        exercisedNonDefaultBuilder = true;
      } else {
        await optionButtons.first().click();
      }
    } else if (optCount > 0) {
      // Exercise non-default builder decisions when available (e.g. second enabled option rather than pass/end)
      let chosenIdx = 0;
      if (preferNonDefaultBuilder && optCount > 1) {
        const firstLabel = (await optionButtons.nth(0).innerText()).trim();
        if (/^(End Movement|Pass|Skip|Decline|Hold Fire)/i.test(firstLabel)) {
          chosenIdx = 1;
          exercisedNonDefaultBuilder = true;
        }
      }
      await optionButtons.nth(chosenIdx).click();

      // Verify Back and Reset Draft controls appear on composed builders after selection
      const backBtn = dialog.getByRole("button", { name: "Back" });
      if (!exercisedBackAndReset && (await backBtn.count()) > 0) {
        await expect(dialog.getByRole("button", { name: "Reset Draft" })).toBeVisible();
        await backBtn.click();
        await optionButtons.nth(chosenIdx).click();
        exercisedBackAndReset = true;
      }
    }

    const commitBtn = dialog.locator(".sp-odds-card button.sp-btn-primary");
    await expect(commitBtn).toBeEnabled({ timeout: 5000 });
    const prevSubmitSeq = Number(
      (await page.getByTestId("aria-live-region").getAttribute("data-submit-seq")) ?? "0",
    );
    await commitBtn.click();
    await expect(dialog).toBeHidden({ timeout: 5000 });

    // Wait for submission-specific seq transition (impossible to satisfy from stale announcement)
    await expect(page.getByTestId("aria-live-region")).toHaveAttribute(
      "data-submit-seq",
      String(prevSubmitSeq + 1),
      { timeout: 5000 },
    );
    const liveRegionText = await page.getByTestId("aria-live-region").innerText();
    expect(liveRegionText).not.toMatch(/Submission rejected/i);
    submittedSteps += 1;

    await page.waitForTimeout(40);
  }

  return {
    submittedSteps,
    didUndo,
    sawOddsCard,
    exercisedNonDefaultBuilder,
    exercisedBackAndReset,
    sawMilitarySearch,
    sawOperativeSearch,
    reachedGameOver,
  };
}

test.describe("Gate J — Live Solo vs. AI Wiring, Persistence & Opponent-Secret Isolation", () => {
  test("Live Solo (Insurgent vs. Hegemony AI on scn_spark): real turns, non-default builder, Back/Reset, beats, undo, save/reload & canary scan", async ({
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

    // U-P2-7 & U-P2-16: Verify 1280x720 live shell has zero horizontal/vertical overflow, <=48px header, and footer inside fold
    const liveLayout = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      scrollHeight: document.documentElement.scrollHeight,
      innerHeight: window.innerHeight,
      headerHeight: document.querySelector("header.sp-header")!.getBoundingClientRect().height,
      footerBottom: document.querySelector("footer.sp-action-bar")!.getBoundingClientRect().bottom,
    }));
    expect(liveLayout.scrollWidth).toBeLessThanOrEqual(liveLayout.innerWidth);
    expect(liveLayout.scrollHeight).toBeLessThanOrEqual(liveLayout.innerHeight);
    expect(liveLayout.headerHeight).toBeLessThanOrEqual(48.5);
    expect(liveLayout.footerBottom).toBeLessThanOrEqual(720);

    await page.getByLabel("Playback Speed").selectOption("Skip");

    const runResult = await playLiveHumanSteps(page, {
      maxSteps: 8,
      exerciseUndoOnce: true,
      preferNonDefaultBuilder: true,
      scanIntermediateDialogCanaries: INSURGENT_FORBIDDEN_CANARIES,
      consoleLogs,
    });
    expect(runResult.submittedSteps).toBeGreaterThanOrEqual(4);
    expect(runResult.sawOddsCard).toBe(true);
    expect(runResult.exercisedBackAndReset).toBe(true);

    // Verify canonical live Phase Rail aria-current="step" (R3-P3-12)
    await expect(page.locator('.sp-phase-step[aria-current="step"]')).toHaveCount(1);

    if (!runResult.didUndo) {
      const undoBtn = page.getByRole("button", { name: "Undo" });
      await expect(undoBtn).toBeDisabled();
      const undoReason = await undoBtn.getAttribute("data-undo-reason");
      expect(undoReason).toBeTruthy();
    }

    await page.getByRole("tab", { name: "Log" }).click();
    const logCount = await page.locator('[data-testid="causal-event-log"] li').count();
    expect(logCount).toBeGreaterThan(0);

    // R3-P2-3, R3-P2-6 & U-P2-5: Save announces "Saved snapshot." with ZERO checksum AND displays visible toast
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByTestId("aria-live-region")).toHaveText("Saved snapshot.");
    await expect(page.getByTestId("status-toast")).toContainText("Saved snapshot.");
    await assertNoCanaryLeaks(page, consoleLogs, INSURGENT_FORBIDDEN_CANARIES);

    const turnBeforeReload = await page.getByTestId("turn-indicator").innerText();
    await page.reload();
    await expect(page.locator('[data-session-mode="live"]')).toBeVisible();
    await page.getByRole("button", { name: "Load" }).click();
    await expect(page.getByTestId("aria-live-region")).toContainText(/Loaded snapshot/i);
    await expect(page.getByTestId("turn-indicator")).toHaveText(turnBeforeReload);

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);

    await assertNoCanaryLeaks(page, consoleLogs, INSURGENT_FORBIDDEN_CANARIES);
  });

  test("Live Solo (Hegemony vs. Insurgent AI on scn_flashpoint): real turns, AI progression & twin-world canary scan", async ({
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

    const runResult = await playLiveHumanSteps(page, {
      maxSteps: 10,
      preferNonDefaultBuilder: true,
      scanIntermediateDialogCanaries: HEGEMONY_FORBIDDEN_CANARIES,
      consoleLogs,
    });
    expect(runResult.submittedSteps).toBeGreaterThanOrEqual(4);
    expect(runResult.sawOddsCard).toBe(true);

    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByTestId("aria-live-region")).toHaveText("Saved snapshot.");

    await page.getByRole("tab", { name: "Log" }).click();
    const logCount = await page.locator('[data-testid="causal-event-log"] li').count();
    expect(logCount).toBeGreaterThan(0);

    await assertNoCanaryLeaks(page, consoleLogs, HEGEMONY_FORBIDDEN_CANARIES);

    // Twin-world privacy check: switch seed to a second independent world and verify zero leaks
    await page.goto("/?mode=live&scenario=scn_flashpoint&role=hegemony&seed=e2e-live-flash-heg-twin");
    await expect(page.locator('[data-session-mode="live"]')).toBeVisible();
    await assertNoCanaryLeaks(page, consoleLogs, HEGEMONY_FORBIDDEN_CANARIES);

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test("U-P2-16 Role × Scenario Matrix: Live Solo (Insurgent on scn_flashpoint & Hegemony on scn_spark) + independent agentSeed check", async ({
    page,
    browser,
  }) => {
    const consoleLogs: string[] = [];
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      consoleLogs.push(msg.text());
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    // 1. Insurgent × scn_flashpoint
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/?mode=live&scenario=scn_flashpoint&role=insurgent&seed=e2e-matrix-ins-flash");
    await expect(page.locator('[data-session-mode="live"]')).toBeVisible();
    await expect(page.locator('[data-viewer-role="insurgent"]')).toBeVisible();
    await expect(page.getByTestId("turn-indicator")).toContainText("Turn 1/7");
    await page.getByLabel("Playback Speed").selectOption("Skip");
    const insFlashRun = await playLiveHumanSteps(page, {
      maxSteps: 6,
      preferNonDefaultBuilder: true,
      scanIntermediateDialogCanaries: INSURGENT_FORBIDDEN_CANARIES,
      consoleLogs,
    });
    expect(insFlashRun.submittedSteps).toBeGreaterThanOrEqual(4);
    expect(insFlashRun.sawOddsCard).toBe(true);
    await assertNoCanaryLeaks(page, consoleLogs, INSURGENT_FORBIDDEN_CANARIES);

    // 2. Hegemony × scn_spark
    await page.goto("/?mode=live&scenario=scn_spark&role=hegemony&seed=e2e-matrix-heg-spark");
    await expect(page.locator('[data-session-mode="live"]')).toBeVisible();
    await expect(page.locator('[data-viewer-role="hegemony"]')).toBeVisible();
    await expect(page.getByTestId("turn-indicator")).toContainText("Turn 1/6");
    await page.getByLabel("Playback Speed").selectOption("Skip");
    const hegSparkRun = await playLiveHumanSteps(page, {
      maxSteps: 6,
      preferNonDefaultBuilder: true,
      scanIntermediateDialogCanaries: HEGEMONY_FORBIDDEN_CANARIES,
      consoleLogs,
    });
    expect(hegSparkRun.submittedSteps).toBeGreaterThanOrEqual(4);
    expect(hegSparkRun.sawOddsCard).toBe(true);
    await assertNoCanaryLeaks(page, consoleLogs, HEGEMONY_FORBIDDEN_CANARIES);

    // 3. U-P2-14: Verify two sessions on the exact same matchSeed generate independent CSPRNG agentSeeds
    const ctx1 = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const p1 = await ctx1.newPage();
    const p2 = await ctx2.newPage();
    try {
      const sharedMatchSeed = "shared-match-seed-u-p2-14";
      await Promise.all([
        p1.goto(`/?mode=live&scenario=scn_spark&role=insurgent&seed=${sharedMatchSeed}`),
        p2.goto(`/?mode=live&scenario=scn_spark&role=insurgent&seed=${sharedMatchSeed}`),
      ]);
      await Promise.all([
        expect(p1.locator('[data-session-mode="live"]')).toBeVisible(),
        expect(p2.locator('[data-session-mode="live"]')).toBeVisible(),
      ]);
      await Promise.all([
        p1.getByRole("button", { name: "Save", exact: true }).click(),
        p2.getByRole("button", { name: "Save", exact: true }).click(),
      ]);
      await Promise.all([
        expect(p1.getByTestId("aria-live-region")).toHaveText("Saved snapshot."),
        expect(p2.getByTestId("aria-live-region")).toHaveText("Saved snapshot."),
      ]);

      const readAgentSeed = async (pg: Page): Promise<string | undefined> => {
        const vals = await pg.evaluate(() => Object.values(window.localStorage));
        for (const raw of vals) {
          const env = decodeTrustedSoloSaveEnvelope(raw);
          if (env?.aiContinuation?.agentSeed !== undefined) {
            return env.aiContinuation.agentSeed;
          }
        }
        return undefined;
      };
      const seedA = await readAgentSeed(p1);
      const seedB = await readAgentSeed(p2);
      expect(seedA).toMatch(/^[0-9a-f]{32}$/);
      expect(seedB).toMatch(/^[0-9a-f]{32}$/);
      expect(seedA).not.toBe(seedB);
      expect(seedA).not.toContain(sharedMatchSeed);
      expect(seedB).not.toContain(sharedMatchSeed);
    } finally {
      await ctx1.close();
      await ctx2.close();
    }

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test("Live Solo full setup-to-victory loop on scn_spark reaches terminal outcome cleanly", async ({
    page,
  }) => {
    /**
     * Drives a full live setup-to-victory match on `scn_spark` through `game_over`
     * and verifies the projected terminal outcome banner (winner, victory reason, and final VP).
     */
    test.setTimeout(90000);
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/?mode=live&scenario=scn_spark&role=insurgent&seed=e2e-full-victory-1&tutorial=1");
    await expect(page.locator('[data-session-mode="live"]')).toBeVisible();
    await page.getByLabel("Playback Speed").selectOption("Skip");

    // Use quick pass/confirm when available to drive the full 6-turn match to completion deterministically
    let reachedGameOver = false;
    let steps = 0;
    for (let i = 0; i < 160; i += 1) {
      const terminal = page.getByTestId("terminal-outcome");
      if (await terminal.isVisible()) {
        reachedGameOver = true;
        break;
      }
      const passBtn = page.locator("footer.sp-action-bar button:not(.sp-btn-primary)").last();
      const openBtn = page.locator("footer.sp-action-bar button.sp-btn-primary").first();

      const ready = await Promise.race([
        openBtn
          .waitFor({ state: "visible", timeout: 10000 })
          .then(() => "prompt" as const)
          .catch(() => "timeout" as const),
        terminal
          .waitFor({ state: "visible", timeout: 10000 })
          .then(() => "complete" as const)
          .catch(() => "timeout" as const),
      ]);

      if (ready === "complete") {
        reachedGameOver = true;
        break;
      }
      expect(ready, `Full-game loop timed out at step ${i + 1}`).toBe("prompt");

      const prevSubmitSeq = Number(
        (await page.getByTestId("aria-live-region").getAttribute("data-submit-seq")) ?? "0",
      );
      if ((await passBtn.count()) > 0 && (await passBtn.isEnabled()) && !(await passBtn.innerText()).includes("Skip Beats")) {
        await passBtn.click();
      } else {
        await openBtn.click();
        const dialog = page.getByRole("dialog");
        await expect(dialog).toBeVisible();
        const firstOpt = dialog
          .locator('[data-testid="live-legal-options"] button:not([disabled])')
          .first();
        if ((await firstOpt.count()) > 0) {
          await firstOpt.click();
        }
        const commitBtn = dialog.locator(".sp-odds-card button.sp-btn-primary");
        await expect(commitBtn).toBeEnabled({ timeout: 5000 });
        await commitBtn.click();
        await expect(dialog).toBeHidden({ timeout: 5000 });
      }
      await expect(page.getByTestId("aria-live-region")).toHaveAttribute(
        "data-submit-seq",
        String(prevSubmitSeq + 1),
        { timeout: 5000 },
      );
      const liveText = await page.getByTestId("aria-live-region").innerText();
      expect(liveText).not.toMatch(/Submission rejected/i);
      steps += 1;
      await page.waitForTimeout(25);
    }

    expect(reachedGameOver, `Expected match to reach game_over (completed ${steps} steps)`).toBe(true);
    await expect(page.getByTestId("terminal-outcome")).toContainText(/Match Complete/i);
    await expect(page.getByTestId("terminal-outcome")).toContainText(/Final Insurgent VP:/i);
    const debrief = page.getByTestId("post-match-modal");
    await expect(debrief).not.toContainText(/turn_limit_vp|instant_victory/);
    await expect(debrief.getByRole("table", { name: "Final totals by faction" })).toContainText(/Insurgent.*You/);
    const log = debrief.getByRole("listbox", { name: "Replay events" });
    const selected = debrief.getByTestId("replay-scrubber-entry");
    const slider = debrief.getByLabel("Replay timeline cursor");
    await expect(selected).toContainText(/Outcome.*Match Complete/);
    await log.press("Home");
    await expect(slider).toHaveValue("0");
    await log.press("ArrowDown");
    await expect(slider).toHaveValue("1");
    await debrief.getByLabel("Jump to turn").selectOption("2");
    await expect(selected).toContainText("Turn 2");
    const options = log.getByRole("option");
    const allEvents = await options.count();
    await debrief.getByRole("button", { name: "Key events only" }).click();
    expect(await options.count()).toBeLessThan(allEvents);
    await debrief.getByRole("button", { name: "Show all events" }).click();
    await expect(options).toHaveCount(allEvents);
    await log.press("End");
    await debrief.getByLabel("Replay speed").selectOption("4");
    await debrief.getByRole("button", { name: "Play", exact: true }).click();
    const pause = debrief.getByRole("button", { name: "Pause", exact: true });
    await expect(pause).toBeVisible();
    await expect.poll(async () => Number(await slider.inputValue())).toBeGreaterThan(0);
    await pause.click();
    await expect(debrief.getByRole("button", { name: "Play", exact: true })).toBeVisible();
    const pausedAt = Number(await slider.inputValue());
    await debrief.getByRole("button", { name: "Next", exact: true }).click();
    await expect(slider).toHaveValue(String(pausedAt + 1));
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await debrief.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.setViewportSize({ width: 1280, height: 720 });
    await debrief.getByRole("button", { name: "Inspect Final Board" }).click();
    await expect(debrief).toBeHidden();
    await page.getByRole("button", { name: "View Debrief & Replay" }).click();
    await debrief.getByRole("button", { name: "Review and finish tutorial" }).click();
    const coach = page.getByTestId("tutorial-overlay");
    await expect(coach).toContainText("Tutorial wrap-up");
    await coach.getByRole("button", { name: "Finish Tutorial" }).click();
    await expect(coach).toBeHidden();
    await page.goto("/?screen=home");
    await expect(page.getByRole("button", { name: /Guided Tutorial.*Replay/i })).toBeVisible();
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test("R3-P1-1 E2E: search.declare never auto-applies Pass and initiates BOTH Military Search and Operative Search with Back & Reset Draft", async ({
    page,
  }) => {
    /**
     * Plays live Solo until `search.declare` arrives, saves the pre-search state,
     * initiates Military Search (exercising Back & Reset Draft first), then loads
     * the saved pre-search state and initiates Operative Search.
     */
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/?mode=live&scenario=scn_flashpoint&role=hegemony&seed=e2e-search-both-1");
    await expect(page.locator('[data-session-mode="live"]')).toBeVisible();
    await page.getByLabel("Playback Speed").selectOption("Skip");

    let reachedSearch = false;
    for (let i = 0; i < 60; i += 1) {
      const summary = await page.getByTestId("action-bar-summary").innerText();
      if (summary.includes("search.declare")) {
        await page.locator("footer.sp-action-bar button.sp-btn-primary").first().click();
        const checkDlg = page.getByRole("dialog");
        await expect(checkDlg).toBeVisible();
        const milEnabled = await checkDlg.getByRole("button", { name: /Military Search/i }).isEnabled();
        const opEnabled = await checkDlg.getByRole("button", { name: /Operative Search/i }).isEnabled();
        await page.keyboard.press("Escape");
        await expect(checkDlg).toBeHidden();
        if (milEnabled && opEnabled) {
          reachedSearch = true;
          break;
        }
      }
      const openBtn = page.locator("footer.sp-action-bar button.sp-btn-primary").first();
      await expect(openBtn).toBeEnabled({ timeout: 8000 });
      const passBtn = page.locator("footer.sp-action-bar button:not(.sp-btn-primary)").last();
      if (
        (await passBtn.count()) > 0 &&
        (await passBtn.isEnabled()) &&
        !(await passBtn.innerText()).includes("Skip Beats")
      ) {
        await passBtn.click();
      } else {
        await openBtn.click();
        const dialog = page.getByRole("dialog");
        await expect(dialog).toBeVisible();
        const firstOpt = dialog
          .locator('[data-testid="live-legal-options"] button:not([disabled])')
          .first();
        if ((await firstOpt.count()) > 0) {
          await firstOpt.click();
        }
        const commitBtn = dialog.locator(".sp-odds-card button.sp-btn-primary");
        await expect(commitBtn).toBeEnabled({ timeout: 5000 });
        await commitBtn.click();
        await expect(dialog).toBeHidden({ timeout: 5000 });
      }
      await page.waitForTimeout(30);
    }

    expect(reachedSearch, "Expected live scn_spark session to reach search.declare").toBe(true);

    // Save pre-search state so we can deterministically execute BOTH Military Search and Operative Search
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByTestId("aria-live-region")).toHaveText("Saved snapshot.");

    // 1. Initiate Military Search (and verify no implicit Pass auto-apply + Back & Reset Draft)
    await page.locator("footer.sp-action-bar button.sp-btn-primary").first().click();
    const dialog1 = page.getByRole("dialog");
    await expect(dialog1).toBeVisible();
    const commitBtn1 = dialog1.locator(".sp-odds-card button.sp-btn-primary");
    await expect(commitBtn1).toBeDisabled();

    const milBtn = dialog1.getByRole("button", { name: /Military Search/i });
    const opBtn = dialog1.getByRole("button", { name: /Operative Search/i });
    await expect(milBtn).toBeEnabled();
    await expect(opBtn).toBeEnabled();

    await milBtn.click();
    await expect(commitBtn1).toBeEnabled();
    await expect(dialog1.getByRole("button", { name: "Back" })).toBeVisible();
    await expect(dialog1.getByRole("button", { name: "Reset Draft" })).toBeVisible();

    // Exercise Back -> restores options and disables commit again
    await dialog1.getByRole("button", { name: "Back" }).click();
    await expect(commitBtn1).toBeDisabled();
    await expect(milBtn).toBeVisible();

    // Select Military Search -> Reset Draft -> select Military Search again -> Commit
    await milBtn.click();
    await dialog1.getByRole("button", { name: "Reset Draft" }).click();
    await expect(commitBtn1).toBeDisabled();
    const prevSeq1 = Number(
      (await page.getByTestId("aria-live-region").getAttribute("data-submit-seq")) ?? "0",
    );
    await milBtn.click();
    await commitBtn1.click();
    await expect(dialog1).toBeHidden();
    await expect(page.getByTestId("aria-live-region")).toHaveAttribute(
      "data-submit-seq",
      String(prevSeq1 + 1),
      { timeout: 5000 },
    );
    await expect(page.getByTestId("aria-live-region")).toHaveAttribute(
      "data-last-submitted-kind",
      "search.declare",
    );
    await expect(page.getByTestId("aria-live-region")).not.toContainText(/Submission rejected/i);

    // 2. Load pre-search save and initiate Operative Search
    await page.getByRole("button", { name: "Load" }).click();
    await expect(page.getByTestId("aria-live-region")).toContainText(/Loaded snapshot/i);
    await expect(page.getByTestId("action-bar-summary")).toContainText("search.declare");

    await page.locator("footer.sp-action-bar button.sp-btn-primary").first().click();
    const dialog2 = page.getByRole("dialog");
    await expect(dialog2).toBeVisible();
    const commitBtn2 = dialog2.locator(".sp-odds-card button.sp-btn-primary");
    await expect(commitBtn2).toBeDisabled();
    const prevSeq2 = Number(
      (await page.getByTestId("aria-live-region").getAttribute("data-submit-seq")) ?? "0",
    );
    await dialog2.getByRole("button", { name: /Operative Search/i }).click();
    await expect(commitBtn2).toBeEnabled();
    await commitBtn2.click();
    await expect(dialog2).toBeHidden();
    await expect(page.getByTestId("aria-live-region")).toHaveAttribute(
      "data-submit-seq",
      String(prevSeq2 + 1),
      { timeout: 5000 },
    );
    await expect(page.getByTestId("aria-live-region")).toHaveAttribute(
      "data-last-submitted-kind",
      "search.declare",
    );
    await expect(page.getByTestId("aria-live-region")).not.toContainText(/Submission rejected/i);

    expect(pageErrors).toEqual([]);
  });

  test("Default root '/' boots in Live Solo mode and switches cleanly between scenarios and Fixture Preview", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.goto("/");
    await expect(page.locator('[data-session-mode="live"]')).toBeVisible();
    await expect(page.getByTestId("turn-indicator")).toContainText("Turn 1/6");

    await page.getByLabel("Scenario").selectOption("scn_flashpoint");
    await expect(page.getByTestId("turn-indicator")).toContainText("Turn 1/7");

    await page.getByLabel("Session Mode").selectOption("fixtures");
    await expect(page.locator('[data-session-mode="fixtures"]')).toBeVisible();
    await expect(page.getByLabel("Demo Preset")).toBeVisible();

    await page.getByLabel("Session Mode").selectOption("live");
    await expect(page.locator('[data-session-mode="live"]')).toBeVisible();

    expect(pageErrors).toEqual([]);
  });

  test("RC3-P2-5: Live item declaration acceptance, search preview-vs-resolution parity, and paired-world equivalent-observation UI comparison", async ({
    page,
    browser,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    // 1. Live item declaration acceptance in DecisionDrawer (Insurgent on scn_flashpoint -> missions.assign / ops.move)
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/?mode=live&scenario=scn_flashpoint&role=insurgent&seed=e2e-rc3-items-1");
    await expect(page.locator('[data-session-mode="live"]')).toBeVisible();
    await page.getByLabel("Playback Speed").selectOption("Skip");

    let submittedWithItem = false;
    for (let i = 0; i < 40; i += 1) {
      const openBtn = page.locator("footer.sp-action-bar button.sp-btn-primary").first();
      await expect(openBtn).toBeEnabled({ timeout: 8000 });
      await openBtn.click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();

      const decisionKind = await dialog.getAttribute("data-decision-kind");
      const optionButtons = dialog.locator(
        '[data-testid="live-legal-options"] button:not([disabled])',
      );
      const optCount = await optionButtons.count();
      if (optCount > 1 && decisionKind === "missions.assign") {
        // Pick an environ mission assignment so eligible inline items appear
        await optionButtons.nth(1).click();
      } else if (optCount > 0) {
        // Advance quickly through setup/movement/reorganize to reach missions.assign or combat
        await optionButtons.first().click();
      }

      const itemCheckboxes = dialog.locator(
        'section[aria-label="Inline Item Declaration Panel"] input[type="checkbox"]',
      );
      const commitBtn = dialog.locator(".sp-odds-card button.sp-btn-primary");
      if ((await itemCheckboxes.count()) > 0 && (await commitBtn.isEnabled())) {
        await itemCheckboxes.first().check();
        const prevSeq = Number(
          (await page.getByTestId("aria-live-region").getAttribute("data-submit-seq")) ?? "0",
        );
        await commitBtn.click();
        await expect(dialog).toBeHidden({ timeout: 5000 });
        await expect(page.getByTestId("aria-live-region")).toHaveAttribute(
          "data-submit-seq",
          String(prevSeq + 1),
          { timeout: 5000 },
        );
        const liveText = await page.getByTestId("aria-live-region").innerText();
        expect(liveText).not.toMatch(/Submission rejected/i);

        // FS3-P2-4: Verify the human player's accepted action in persisted live save contains declaredItemIds
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await expect(page.getByTestId("aria-live-region")).toHaveText("Saved snapshot.");
        const savedState = await readDecodedLiveSaveState(page);
        const savedActionLog = savedState?.actionLog ?? [];
        const lastHumanAction = [...savedActionLog]
          .reverse()
          .find((rec) => rec.role === "insurgent");
        const submittedItems =
          lastHumanAction?.gameAction?.payload?.["declaredItemIds"] ??
          lastHumanAction?.action?.data?.["declaredItemIds"];
        expect(
          Array.isArray(submittedItems) && submittedItems.length > 0,
          "Expected the newly accepted human actionLog entry to include non-empty declaredItemIds",
        ).toBe(true);

        submittedWithItem = true;
        break;
      }

      if (await commitBtn.isEnabled()) {
        await commitBtn.click();
        await expect(dialog).toBeHidden({ timeout: 5000 });
      } else {
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        const passBtn = page.locator("footer.sp-action-bar button:not(.sp-btn-primary)").last();
        if ((await passBtn.count()) > 0 && (await passBtn.isEnabled())) {
          await passBtn.click();
        }
      }
      await page.waitForTimeout(30);
    }
    expect(submittedWithItem, "Expected at least one live inline item declaration to be accepted").toBe(
      true,
    );

    // 2. Live search preview-vs-resolution parity (Hegemony military search on scn_flashpoint)
    await page.evaluate(() => window.localStorage.clear());
    await page.goto("/?mode=live&scenario=scn_flashpoint&role=hegemony&seed=e2e-search-both-1");
    await expect(page.locator('[data-session-mode="live"]')).toBeVisible();
    await page.getByLabel("Playback Speed").selectOption("Skip");

    let verifiedSearchParity = false;
    for (let i = 0; i < 60; i += 1) {
      const summary = await page.getByTestId("action-bar-summary").innerText();
      if (summary.includes("search.declare")) {
        await page.locator("footer.sp-action-bar button.sp-btn-primary").first().click();
        const dialog = page.getByRole("dialog");
        await expect(dialog).toBeVisible();
        const milBtn = dialog.getByRole("button", { name: /Military Search/i });
        if ((await milBtn.count()) > 0 && (await milBtn.isEnabled())) {
          await milBtn.click();
          const workingSummary = dialog.locator(".sp-odds-card summary");
          if ((await workingSummary.count()) > 0) {
            await workingSummary.first().click();
          }
          const oddsText = await dialog.locator(".sp-odds-card").innerText();
          // Verify Military Search preview displays real computed Search vs Hiding numbers (including leader)
          const previewMatch = oddsText.match(/Search (\d+) vs Hiding (-?\d+)/);
          expect(previewMatch).not.toBeNull();
          const previewSearchVal = Number(previewMatch![1]);
          const previewHidingVal = Number(previewMatch![2]);

          const prevSeq = Number(
            (await page.getByTestId("aria-live-region").getAttribute("data-submit-seq")) ?? "0",
          );
          await dialog.locator(".sp-odds-card button.sp-btn-primary").click();
          await expect(dialog).toBeHidden();
          await expect(page.getByTestId("aria-live-region")).toHaveAttribute(
            "data-submit-seq",
            String(prevSeq + 1),
            { timeout: 5000 },
          );
          // Wait for opponent AI to resolve search.respond and emit search.resolved
          await expect
            .poll(
              async () => {
                await page.getByRole("button", { name: "Save", exact: true }).click();
                const s = await readDecodedLiveSaveState(page, "scn_flashpoint");
                return (s?.events ?? []).some((e) => e.kind === "search.resolved");
              },
              { timeout: 8000, intervals: [50, 100, 200] },
            )
            .toBe(true);

          // FS3-P2-4: Compare actual resolved search.resolved event values against displayed preview
          const savedSearchState = await readDecodedLiveSaveState(page, "scn_flashpoint");
          const ev = [...(savedSearchState?.events ?? [])]
            .reverse()
            .find((e) => e.kind === "search.resolved");
          const respondAct = [...(savedSearchState?.actionLog ?? [])]
            .reverse()
            .find((a) => a.gameAction?.kind === "search.respond" || a.action?.type === "search.respond");
          expect(ev).toBeDefined();
          expect(ev!.payload?.["searchValue"]).toBe(previewSearchVal);
          const aiDeclaredItems =
            respondAct?.gameAction?.payload?.["declaredItemIds"] ??
            respondAct?.action?.data?.["declaredItemIds"];
          const aiUsedItems = Array.isArray(aiDeclaredItems) && aiDeclaredItems.length > 0;
          if (!aiUsedItems) {
            expect(ev!.payload?.["hidingValue"]).toBe(previewHidingVal);
          } else {
            expect(Number(ev!.payload?.["hidingValue"])).toBeGreaterThanOrEqual(previewHidingVal);
          }

          verifiedSearchParity = true;
          break;
        }
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
      }
      const openBtn = page.locator("footer.sp-action-bar button.sp-btn-primary").first();
      await expect(openBtn).toBeEnabled({ timeout: 8000 });
      const passBtn = page.locator("footer.sp-action-bar button:not(.sp-btn-primary)").last();
      if (
        (await passBtn.count()) > 0 &&
        (await passBtn.isEnabled()) &&
        !(await passBtn.innerText()).includes("Skip Beats")
      ) {
        await passBtn.click();
      } else {
        await openBtn.click();
        const dialog = page.getByRole("dialog");
        await expect(dialog).toBeVisible();
        const firstOpt = dialog
          .locator('[data-testid="live-legal-options"] button:not([disabled])')
          .first();
        if ((await firstOpt.count()) > 0) await firstOpt.click();
        await dialog.locator(".sp-odds-card button.sp-btn-primary").click();
        await expect(dialog).toBeHidden();
      }
      await page.waitForTimeout(25);
    }
    expect(verifiedSearchParity, "Expected live Military Search preview parity check to run").toBe(
      true,
    );

    // 3. True paired-world equivalent-observation UI comparison (two distinct seeds with identical Insurgent initial observation)
    const ctxA = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const ctxB = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    try {
      await Promise.all([
        pageA.goto("/?mode=live&scenario=scn_spark&role=insurgent&seed=paired-world-alpha"),
        pageB.goto("/?mode=live&scenario=scn_spark&role=insurgent&seed=paired-world-beta"),
      ]);
      await Promise.all([
        expect(pageA.locator('[data-session-mode="live"]')).toBeVisible(),
        expect(pageB.locator('[data-session-mode="live"]')).toBeVisible(),
        expect(pageA.locator("footer.sp-action-bar button.sp-btn-primary").first()).toBeEnabled({
          timeout: 8000,
        }),
        expect(pageB.locator("footer.sp-action-bar button.sp-btn-primary").first()).toBeEnabled({
          timeout: 8000,
        }),
      ]);

      const snapshotUi = async (p: Page) =>
        p.evaluate(() => ({
          turn: document.querySelector('[data-testid="turn-indicator"]')?.textContent ?? "",
          deciding: document.querySelector('[data-testid="deciding-role"]')?.textContent ?? "",
          actionBar: document.querySelector('[data-testid="action-bar-summary"]')?.textContent ?? "",
          mapText: document.querySelector("svg")?.textContent ?? "",
          planets: [...document.querySelectorAll("[data-planet-id]")].map((el) => ({
            id: el.getAttribute("data-planet-id"),
            text: el.textContent,
          })),
        }));

      const uiA = await snapshotUi(pageA);
      const uiB = await snapshotUi(pageB);
      expect(uiA).toEqual(uiB);

      // U-P2-16: Mid-game paired-world non-interference check — advance BOTH worlds through identical
      // deterministic human decisions (ops.begin_movement -> ops.move -> ops.reorganize) and assert
      // UI observations stay identical mid-game even though hidden decks differ!
      await Promise.all([
        pageA.getByLabel("Playback Speed").selectOption("Skip"),
        pageB.getByLabel("Playback Speed").selectOption("Skip"),
      ]);
      const advanceDeterministicStep = async (p: Page) => {
        const openBtn = p.locator("footer.sp-action-bar button.sp-btn-primary").first();
        await expect(openBtn).toBeEnabled({ timeout: 8000 });
        const passBtn = p.locator("footer.sp-action-bar button:not(.sp-btn-primary)").last();
        const prevSeq = Number(
          (await p.getByTestId("aria-live-region").getAttribute("data-submit-seq")) ?? "0",
        );
        if (
          (await passBtn.count()) > 0 &&
          (await passBtn.isEnabled()) &&
          !(await passBtn.innerText()).includes("Skip Beats")
        ) {
          await passBtn.click();
        } else {
          await openBtn.click();
          const dlg = p.getByRole("dialog");
          await expect(dlg).toBeVisible();
          const firstOpt = dlg
            .locator('[data-testid="live-legal-options"] button:not([disabled])')
            .first();
          if ((await firstOpt.count()) > 0) await firstOpt.click();
          await dlg.locator(".sp-odds-card button.sp-btn-primary").click();
          await expect(dlg).toBeHidden({ timeout: 5000 });
        }
        await expect(p.getByTestId("aria-live-region")).toHaveAttribute(
          "data-submit-seq",
          String(prevSeq + 1),
          { timeout: 5000 },
        );
      };

      for (let step = 0; step < 3; step += 1) {
        await Promise.all([advanceDeterministicStep(pageA), advanceDeterministicStep(pageB)]);
        await Promise.all([
          expect(pageA.locator("footer.sp-action-bar button.sp-btn-primary").first()).toBeEnabled({
            timeout: 8000,
          }),
          expect(pageB.locator("footer.sp-action-bar button.sp-btn-primary").first()).toBeEnabled({
            timeout: 8000,
          }),
        ]);
        const midUiA = await snapshotUi(pageA);
        const midUiB = await snapshotUi(pageB);
        expect(midUiA).toEqual(midUiB);
      }

      // FS3-P2-4: Prove paired seeds actually have differing hidden decks while producing identical initial & mid-game observations
      await Promise.all([
        pageA.getByRole("button", { name: "Save", exact: true }).click(),
        pageB.getByRole("button", { name: "Save", exact: true }).click(),
      ]);
      await Promise.all([
        expect(pageA.getByTestId("aria-live-region")).toHaveText("Saved snapshot."),
        expect(pageB.getByTestId("aria-live-region")).toHaveText("Saved snapshot."),
      ]);
      const stateA = await readDecodedLiveSaveState(pageA);
      const stateB = await readDecodedLiveSaveState(pageB);
      expect(stateA).not.toBeNull();
      expect(stateB).not.toBeNull();
      const deckA = stateA!.actionDeck?.drawPile ?? [];
      const deckB = stateB!.actionDeck?.drawPile ?? [];
      expect(deckA.length).toBeGreaterThan(0);
      expect(deckB.length).toBeGreaterThan(0);
      expect(deckA).not.toEqual(deckB);
    } finally {
      await ctxA.close();
      await ctxB.close();
    }

    expect(pageErrors).toEqual([]);
  });

  test("Live Start Rebellion & Non-Default Missions E2E: multi-step DecisionDrawer exposes C/S/R and submits R cleanly", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/?mode=live&scenario=scn_spark&role=insurgent&seed=e2e-start-rebellion-1");
    await expect(page.locator('[data-session-mode="live"]')).toBeVisible();
    await expect(page.locator('[data-viewer-role="insurgent"]')).toBeVisible();
    await page.getByLabel("Playback Speed").selectOption("Skip");

    // Advance Turn 1 setup/movement/reorganize/rearrange into missions.assign with operatives in env_04 (Alpha Minor — Deep Cavern Network, loyalty 0, coupRating 1, PDB up)
    let reachedMissionAssign = false;
    let landedInEnv04 = false;
    for (let step = 0; step < 30; step += 1) {
      const summary = await page.getByTestId("action-bar-summary").innerText();
      if (summary.includes("missions.assign")) {
        reachedMissionAssign = true;
        break;
      }

      const openBtn = page.locator("footer.sp-action-bar button.sp-btn-primary").first();
      await expect(openBtn).toBeEnabled({ timeout: 8000 });
      const prevSeq = Number(
        (await page.getByTestId("aria-live-region").getAttribute("data-submit-seq")) ?? "0",
      );

      await openBtn.click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();

      const env04Btn = dialog.locator('[data-testid="live-legal-options"] button:not([disabled])', {
        hasText: /Deep Cavern Network/i,
      });
      if ((summary.includes("setup.placeForces") || (summary.includes("ops.move") && !landedInEnv04)) && (await env04Btn.count()) > 0) {
        await env04Btn.first().click();
        if (summary.includes("ops.move")) {
          landedInEnv04 = true;
        }
      } else {
        const firstOpt = dialog
          .locator('[data-testid="live-legal-options"] button:not([disabled])')
          .first();
        if ((await firstOpt.count()) > 0) {
          await firstOpt.click();
        }
      }

      const commitBtn = dialog.locator(".sp-odds-card button.sp-btn-primary");
      await expect(commitBtn).toBeEnabled({ timeout: 5000 });
      await commitBtn.click();
      await expect(dialog).toBeHidden({ timeout: 5000 });
      await expect(page.getByTestId("aria-live-region")).toHaveAttribute(
        "data-submit-seq",
        String(prevSeq + 1),
        { timeout: 5000 },
      );
      await page.waitForTimeout(25);
    }

    expect(reachedMissionAssign, "Expected live scn_spark Turn 1 to reach missions.assign").toBe(true);

    // Open DecisionDrawer on missions.assign and exercise the upgraded multi-step builder
    await page.locator("footer.sp-action-bar button.sp-btn-primary").first().click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();

    // If select_environ step appears (multiple environs), select Deep Cavern Network (env_04)
    const envSelectBtn = dialog.locator('[data-testid="live-legal-options"] button:not([disabled])', {
      hasText: /Deep Cavern Network/i,
    });
    if ((await envSelectBtn.count()) > 0) {
      await envSelectBtn.first().click();
    }

    // Step: select_mission — verify non-default missions (Coup, Sabotage) are visible & enabled alongside Diplomacy,
    // and Start Rebellion (R) is visible with prerequisite gating before an unlocker is co-assigned.
    const coupBtn = dialog.getByRole("button", { name: /^C\s*[—-]\s*Coup/i });
    const sabotageBtn = dialog.getByRole("button", { name: /^S\s*[—-]\s*Sabotage/i });
    const diplomacyBtn = dialog.getByRole("button", { name: /^D\s*[—-]\s*Diplomacy/i });
    const startRebellionBtn = dialog.getByRole("button", { name: /^R\s*[—-]\s*Start Rebellion/i });

    await expect(coupBtn).toBeVisible();
    await expect(coupBtn).toBeEnabled();
    await expect(sabotageBtn).toBeVisible();
    await expect(sabotageBtn).toBeEnabled();
    await expect(diplomacyBtn).toBeVisible();
    await expect(diplomacyBtn).toBeEnabled();
    await expect(startRebellionBtn).toBeVisible();

    // Co-assign Diplomacy (D) to a solo operative first so Start Rebellion (R) unlocks via co-assignment on Neutral planet_02
    await diplomacyBtn.click();
    const soloForD = dialog
      .locator('[data-testid="live-legal-options"] button:not([disabled])', { hasText: /only$/i })
      .first();
    await expect(soloForD).toBeVisible();
    await soloForD.click();

    // Add a second mission group in the same Environ -> Start Rebellion (R) must now be ENABLED!
    const addAnotherBtn = dialog.getByRole("button", { name: /Add Another Mission Group/i });
    await expect(addAnotherBtn).toBeEnabled();
    await addAnotherBtn.click();

    await expect(startRebellionBtn).toBeVisible();
    await expect(startRebellionBtn).toBeEnabled();
    await startRebellionBtn.click();

    // Assign a solo operative to R so we can also add Sabotage (S) as a second non-default mission
    const soloForR = dialog
      .locator('[data-testid="live-legal-options"] button:not([disabled])', { hasText: /only$/i })
      .first();
    if ((await soloForR.count()) > 0) {
      await soloForR.click();
    } else {
      await dialog.locator('[data-testid="live-legal-options"] button:not([disabled])').first().click();
    }

    // Verify live OddsCard computes a real Mission Summary preview (not unavailable) for the composed Start Rebellion group
    await expect(dialog.locator(".sp-odds-card")).not.toContainText(/Preview unavailable/i);

    // Also add Sabotage (S) if another operative remains
    if ((await addAnotherBtn.count()) > 0 && (await addAnotherBtn.isEnabled())) {
      await addAnotherBtn.click();
      await expect(sabotageBtn).toBeEnabled();
      await sabotageBtn.click();
      await dialog.locator('[data-testid="live-legal-options"] button:not([disabled])').first().click();
    }

    // Commit the composed multi-mission assignment cleanly
    const prevSeq = Number(
      (await page.getByTestId("aria-live-region").getAttribute("data-submit-seq")) ?? "0",
    );
    const commitBtn = dialog.locator(".sp-odds-card button.sp-btn-primary");
    await expect(commitBtn).toBeEnabled({ timeout: 5000 });
    await commitBtn.click();
    await expect(dialog).toBeHidden({ timeout: 5000 });
    await expect(page.getByTestId("aria-live-region")).toHaveAttribute(
      "data-submit-seq",
      String(prevSeq + 1),
      { timeout: 5000 },
    );
    await expect(page.getByTestId("aria-live-region")).toContainText(/Submitted missions\.assign/i);
    await expect(page.getByTestId("aria-live-region")).not.toContainText(/Submission rejected/i);

    // Verify persisted authoritative actionLog recorded the non-default Start Rebellion ('R') assignment
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByTestId("aria-live-region")).toHaveText("Saved snapshot.");
    const savedState = await readDecodedLiveSaveState(page, "scn_spark");
    const assignRec = [...(savedState?.actionLog ?? [])]
      .reverse()
      .find(
        (rec) =>
          rec.role === "insurgent" &&
          (rec.gameAction?.kind === "missions.assign" || rec.action?.type === "missions.assign"),
      );
    const rawAssignments =
      (assignRec?.gameAction?.payload?.["assignments"] ??
        assignRec?.action?.data?.["assignments"]) as
        | ReadonlyArray<{ readonly missionCode?: string }>
        | undefined;
    expect(Array.isArray(rawAssignments), "Expected assignments array in missions.assign actionLog").toBe(
      true,
    );
    const submittedCodes = (rawAssignments ?? []).map((a) => a.missionCode);
    expect(submittedCodes).toContain("R");
    expect(submittedCodes.some((c) => c !== "D")).toBe(true);

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
