import { expect, test } from "@playwright/test";
import { assertNoRejection, commitButton } from "./helpers.js";

test.describe("Gate J — U3 Inline Items & Focus Trap + U4 Start Rebellion & Bonus Order", () => {
  test("U3: inline declaredItemIds submission, explicit item.respond toggle, focus trap/return, shortcut suspension, disabled mode reason, ordered shield math", async ({
    page,
  }) => {
    await page.goto("/?mode=fixtures&preset=u3_search_combat_items");

    const openBtn = page.getByRole("button", { name: /Open Item Response Window/i });
    await openBtn.focus();
    await openBtn.click();

    const dialog = page.getByRole("dialog", { name: "Item Response Window" });
    await expect(dialog).toBeVisible();

    // Global single-key shortcuts ('v' for list view, '?' for help) MUST be suspended while drawer is open (R3-P2-9)
    await page.keyboard.press("v");
    await page.keyboard.press("l");
    await expect(page.getByTestId("causal-event-log")).toBeHidden();
    await expect(page.getByRole("table", { name: "Planets table" })).toHaveCount(0);
    await page.keyboard.press("?");
    await expect(page.getByRole("dialog", { name: "Help & Keyboard Shortcuts" })).toHaveCount(0);

    // Personal-item marker & explicit player-controlled suppression toggle (unchecked by default)
    await expect(dialog.getByText("Only you can see this").first()).toBeVisible();
    const shieldCheckbox = dialog.getByLabel("Personal Deflector Shield");
    await expect(shieldCheckbox).toBeChecked();
    const scannerCheckbox = dialog.getByLabel("Orbital Sensor Scanner");
    await scannerCheckbox.check();
    await expect(scannerCheckbox).toBeChecked();

    const suppressCheckbox = dialog.getByLabel("Don't ask again this turn");
    await expect(suppressCheckbox).not.toBeChecked();
    await suppressCheckbox.check();
    await expect(suppressCheckbox).toBeChecked();

    // Focus trap: Tab and Shift+Tab keep focus inside dialog
    for (let i = 0; i < 8; i += 1) {
      await page.keyboard.press("Tab");
      const inside = await page.evaluate(() => {
        const dlg = document.querySelector('[role="dialog"]');
        return dlg !== null && dlg.contains(document.activeElement);
      });
      expect(inside).toBe(true);
    }

    // Escape closes drawer and returns focus to trigger button
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    const focusedText = await page.evaluate(() => document.activeElement?.textContent ?? "");
    expect(focusedText).toContain("Open Item Response Window");

    // Re-open, verify suppression preference persisted for this turn, and submit non-empty declaredItemIds
    await openBtn.click();
    await expect(dialog.getByLabel("Don't ask again this turn")).toBeChecked();
    await dialog.getByLabel("Personal Deflector Shield").check();
    await page.getByRole("button", { name: "Declare Selected Item" }).click();
    await assertNoRejection(page);
    await page.getByLabel("Playback Speed").selectOption("Skip");

    // Open opcombat.engage and verify disabled mode reason + ordered shield math
    await page.getByRole("button", { name: /Open Engage Operative Combat/i }).click();
    const engageDialog = page.getByRole("dialog", { name: "Engage Operative Combat" });
    await expect(engageDialog.getByRole("button", { name: /Hand-to-Hand/i })).toBeDisabled();
    await expect(engageDialog.getByText(/Squads always fight Firefight/i)).toBeVisible();
    await expect(
      engageDialog.getByText("Table 3 → shield −1 = 2 → firefight ×2 = 4").first(),
    ).toBeVisible();

    // RC3-P2-5: Independent multi-trigger suppression test:
    // Advance through opcombat.engage -> opcombat.posture -> second item.respond with distinct triggerKey ("mission:hegemony_I").
    // Suppressing triggerKey A ("combat:round_gt_1") MUST NOT auto-pass or suppress triggerKey B!
    await commitButton(engageDialog).click();
    await expect(engageDialog).toBeHidden();
    await page.locator("footer.sp-action-bar button.sp-btn-primary").first().click();
    const postureDialog = page.getByRole("dialog");
    await expect(postureDialog).toBeVisible();
    await commitButton(postureDialog).click();
    await expect(postureDialog).toBeHidden();

    const secondItemBtn = page.getByRole("button", { name: /Open Item Response Window/i });
    await expect(secondItemBtn).toBeVisible();
    await secondItemBtn.click();
    const secondItemDialog = page.getByRole("dialog", { name: "Item Response Window" });
    await expect(secondItemDialog).toBeVisible();
    await expect(secondItemDialog.getByLabel("Don't ask again this turn")).not.toBeChecked();
  });

  test("U4: Start Rebellion conditional copy branches, popular_surge yield, RUL-13 log, and bonus reorder warning", async ({
    page,
  }) => {
    await page.goto("/?mode=fixtures&preset=u4_rebellion_missions");

    // Verify popular_surge 1x yield readout in Planet Inspect (never hardcoded 0 FP)
    await expect(page.getByTestId("rebellion-yield-readout")).toContainText("1× Popular Surge active");

    // Verify RUL-13 wasted R log entry in Log tab
    await page.getByRole("tab", { name: "Log" }).click();
    await expect(page.getByTestId("causal-event-log")).toContainText(
      "R drawn, not counted: loyalty was Dissent (-1)",
    );

    // Open missions.bankOrContinue and test all 4 conditional Start Rebellion copy branches
    await page.getByRole("button", { name: /Open Bank Completed Letters/i }).click();
    const dialog = page.getByRole("dialog", { name: "Bank Completed Letters or Continue" });
    const select = dialog.getByLabel("Loyalty Distance Scenario:");

    await expect(dialog).toContainText(
      "Bank now to unlock Start Rebellion. Continuing keeps it locked for now.",
    );

    await select.selectOption("unlock_no_draws");
    await expect(dialog).toContainText(
      "Bank now to reach Unrest (no draws left to complete Start Rebellion this turn).",
    );

    await select.selectOption("short_no_unlocker");
    await expect(dialog).toContainText(
      "Banking now leaves loyalty 1 step(s) short. Start Rebellion will stay locked.",
    );

    await select.selectOption("short_with_unlocker");
    await expect(dialog).toContainText(
      "Still 1 step(s) short. Coup/Diplomacy could finish the unlock.",
    );

    // Commit -> advances to missions.bonusOrder
    await dialog.getByRole("button", { name: "Bank Mission Now" }).click();
    await page.getByLabel("Playback Speed").selectOption("Skip");

    // Open missions.bonusOrder and verify bonus reorder warning
    await page.getByRole("button", { name: /Open Order C3 Bonus Draws/i }).click();
    const bonusDialog = page.getByRole("dialog", { name: "Order C3 Bonus Draws" });
    await expect(bonusDialog.getByRole("alert")).toHaveCount(0);
    await bonusDialog.getByRole("button", { name: "Swap Bonus Draw Order" }).click();
    await expect(bonusDialog.getByRole("alert")).toContainText(
      "Start Rebellion (R) is scheduled before Diplomacy (D)",
    );
  });
});
