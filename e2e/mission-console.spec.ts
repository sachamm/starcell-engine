import { expect, test, type Page } from "@playwright/test";
import { assertNoRejection, commitButton, decisionSurface } from "./helpers.js";

async function plan(page: Page, seed: string, first: "D" | "S" = "D") {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?mode=live&role=insurgent&scenario=scn_spark&seed=" + seed);
  await page.getByLabel("Playback Speed").selectOption("Instant");
  const drawer = decisionSurface(page);
  const open = async () => {
    await page.locator("footer.sp-action-bar button.sp-btn-primary").click();
    await expect(drawer).toBeVisible();
  };
  const confirm = commitButton(drawer);
  const submit = async () => {
    await confirm.click();
    await expect(drawer).toBeHidden();
    await assertNoRejection(page);
  };
  await page.getByTestId("deployment-confirm-btn").click();
  await page.getByRole("button", { name: "Confirm Movement Start" }).click();
  await open();
  const options = drawer.getByTestId("live-legal-options");
  await options.getByRole("button", { name: /Deep Cavern Network/ }).first().click();
  await submit();
  await page.getByRole("button", { name: "End Movement", exact: true }).click();
  await open();
  await submit();
  await open();
  const progress = drawer.getByLabel("Mission assignment progress");
  await expect(progress.locator('[aria-current="step"]')).toHaveText("Mission");
  const diplomacy = options.getByRole("button", { name: /^D\s*—\s*Diplomacy/ });
  const sabotage = options.getByRole("button", { name: /^S\s*—\s*Sabotage/ });
  await (first === "D" ? diplomacy : sabotage).click();
  await expect(progress.locator('[aria-current="step"]')).toHaveText("Team");
  await options.getByRole("button", { name: /Envoy Solis only/ }).click();
  const review = drawer.getByLabel("Order forecast");
  await expect(review).toContainText(first === "D"
    ? "Mission D (4 bonus draws) · ≥ 1 D · 56% (327/580)"
    : "Mission S (0 bonus draws) · ≥ 1 S · 43% (88/203)");
  await options.getByRole("button", { name: /Add Another Mission Group/ }).click();
  await (first === "D" ? sabotage : diplomacy).click();
  await drawer.getByTestId("team-available").locator("button[data-member]").first().click();
  await expect(review).toContainText(first === "D" ? "Mission S" : "Mission D");
  await expect(review).not.toContainText(first === "D" ? "Mission D" : "Mission S");
  await options.getByRole("button", { name: /All Remaining/ }).click();
  await expect(progress).toContainText("2 groups ready");
  await expect(progress.locator('[aria-current="step"]')).toHaveText("Review");
  await expect(drawer.getByRole("button", { name: /Commit .*Mission/ })).toHaveCount(1);
  await submit();
  return { drawer, open, submit, options, confirm };
}

test("ordinary cards show progress and effects, then bonus priority can be changed by drag or key", async ({ page }) => {
  const { drawer, open, submit, options, confirm } = await plan(page, "mission-7");
  const panel = drawer.getByTestId("mission-console");
  for (let count = 0; count < 3; count++) {
    await open();
    await expect(panel.getByRole("progressbar")).toHaveAttribute("value", String(count));
    await expect(panel).toContainText(`${count} of 3 drawn`);
    if (count === 0) {
      await expect(options).toHaveCount(0);
      await expect(panel.getByTestId("action-card-ready")).toContainText("Ready to flip card 1 of 3");
      const team = panel.locator('[data-mission="D"]');
      await team.locator("summary").click();
      await expect(team).toContainText("3 of 30 cards show D here.");
      await expect(team).toContainText("Shift loyalty 2");
    } else {
      await expect(panel.getByTestId("action-card-reveal")).toContainText(/Card #\d+ \/ 30/);
    }
    await expect(confirm).toHaveText("Draw Action Card");
    await submit();
    await expect(page.getByTestId("resolution-card")).toBeVisible();
  }
  await open();
  const order = panel.getByTestId("bonus-order");
  const next = order.locator('[data-next="true"]');
  await expect(next).toHaveAttribute("data-mission", "D");
  await expect(confirm).toHaveText("Resolve Diplomacy");
  const move = order.locator('[data-mission="S"] [data-drag-piece="bonus"]');
  await move.dragTo(next);
  await expect(next).toHaveAttribute("data-mission", "S");
  await expect(confirm).toHaveText("Resolve Sabotage");
  await drawer.getByRole("button", { name: "Back", exact: true }).click();
  await expect(next).toHaveAttribute("data-mission", "D");
  await order.getByRole("button", { name: "Move Diplomacy down" }).press("Enter");
  await expect(next).toHaveAttribute("data-mission", "S");
  await order.getByLabel("Move Diplomacy to position").selectOption("1");
  await expect(next).toHaveAttribute("data-mission", "D");
  await order.getByRole("button", { name: "Move Sabotage up" }).press("Enter");
  await expect(next).toHaveAttribute("data-mission", "S");
  await expect(next.getByRole("status", { name: "Sabotage up next" })).toBeFocused();
  await submit();
  await open();
  await expect(panel.getByTestId("bonus-batch-reveal")).toContainText(/Sabotage bonus draw/i);
  await expect(next).toHaveAttribute("data-mission", "D");
  await expect(order.locator("[data-mission]")).toHaveCount(1);
  await expect(confirm).toHaveText("Resolve Diplomacy");
  await submit();
});

test("untouched bonus order resolves the displayed team even when it was assigned second", async ({ page }) => {
  const { drawer, open, submit, confirm } = await plan(page, "mission-7", "S");
  for (let count = 0; count < 3; count++) {
    await open();
    await expect(confirm).toHaveText("Draw Action Card");
    await submit();
  }
  await open();
  await expect(confirm).toHaveText("Resolve Diplomacy");
  await expect(drawer.getByTestId("composed-draft-controls")).toHaveCount(0);
  await submit();
  await open();
  await expect(drawer.getByTestId("bonus-order").locator("[data-mission]")).toHaveCount(1);
  await expect(confirm).toHaveText("Resolve Sabotage");
});

test("banking compares the active tier with the next and early stopping forfeits further draws", async ({ page }) => {
  const { drawer, open, submit, options, confirm } = await plan(page, "mission-2");
  await open();
  await submit();
  await page.setViewportSize({ width: 390, height: 844 });
  await open();
  const active = drawer.getByTestId("mission-console").locator('[data-mission="D"]');
  await expect(active.locator('[data-reached="true"]')).toContainText("Shift loyalty 1");
  await expect(active.locator('[data-reached="false"]')).toContainText("Shift loyalty 2");
  await options.getByRole("button", { name: /Continue Drawing/ }).click();
  await expect(confirm).toContainText("Continue");
  await expect(drawer.getByLabel("Order forecast")).toContainText("Defer the effect");
  await options.getByRole("button", { name: /Bank Completed/ }).click();
  await expect(confirm).toHaveText("Bank Mission Now");
  await expect(drawer.getByLabel("Order forecast")).toContainText("Bank now · Shift loyalty 1");
  expect(await drawer.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await submit();
  await open();
  await expect(drawer.getByTestId("mission-console").locator('[data-mission="D"]')).toHaveCount(0);
  await options.getByRole("button", { name: /Stop Drawing/ }).click();
  await expect(confirm).toContainText("Forfeit Bonus Draws");
  await submit();
  await expect(page.getByTestId("action-bar-summary")).not.toContainText("missions.bonusOrder");
});
