import { expect, test } from "@playwright/test";
import { commitButton, decisionSurface } from "./helpers.js";

test("combat stage renders attacker vs defender and personal item secrecy copy in search and operative combat", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?mode=fixtures&preset=u3_search_combat_items&fixture=opcombat.engage");
  const drawer = decisionSurface(page);
  await page.locator("footer.sp-action-bar button.sp-btn-primary").click();
  await expect(drawer).toBeVisible();

  const stage = drawer.getByTestId("combat-stage");
  await expect(stage).toBeVisible();
  await expect(stage).toContainText(/Operative Combat/i);
  await expect(stage).toContainText("VS");

  const itemsPanel = drawer.getByLabel("Inline Item Declaration Panel");
  await expect(itemsPanel).toContainText(/hidden \(OFF\) until you check them/i);
  await expect(itemsPanel).toContainText("Active · Revealed");
});

test("live detection roll surfaces visual SVG die in the non-blocking resolution card", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?mode=live&role=insurgent&scenario=scn_spark&seed=e2e-combat-stage-1");
  await page.getByLabel("Playback Speed").selectOption("Instant");

  const drawer = decisionSurface(page);
  await page.getByTestId("deployment-confirm-btn").click();
  await page.getByRole("button", { name: "Confirm Movement Start" }).click();

  await page.locator("footer.sp-action-bar button.sp-btn-primary").click();
  await expect(drawer).toBeVisible();
  await drawer.getByTestId("live-legal-options").getByRole("button", { name: /Deep Cavern Network/ }).first().click();
  await commitButton(drawer).click();
  await expect(drawer).toBeHidden();

  const card = page.getByTestId("resolution-card");
  await expect(card).toBeVisible();
  await expect(card).toContainText(/Orbital Detection/i);
  await expect(card.locator("svg.sp-die")).toHaveCount(1);

  await card.getByRole("button", { name: "Dismiss resolution card" }).click();
  await expect(card).toBeHidden();
});
