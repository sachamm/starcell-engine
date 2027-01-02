import { expect, test } from "@playwright/test";
import { decisionSurface } from "./helpers.js";

test("browsing the guide resumes at movement and orbital entry requires a destination", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?mode=live&scenario=scn_spark&role=insurgent&seed=guide-entry&tutorial=1");
  await page.getByLabel("Playback Speed").selectOption("Instant");
  const coach = page.getByTestId("tutorial-overlay");
  await expect(coach).toHaveAttribute("data-chapter-id", "welcome");
  await expect(coach.locator(".sp-tutorial-livehint")).toBeInViewport();
  await coach.getByRole("button", { name: /Next topic/ }).click();
  await expect(coach).not.toContainText("Click highlighted");
  await coach.getByRole("button", { name: /Previous/ }).click();
  await page.getByRole("button", { name: "Confirm Orbital Staging" }).click();
  await page.getByRole("button", { name: "Confirm Movement Start" }).click();
  await expect(coach).toHaveAttribute("data-chapter-id", "movement_detection");
  const end = page.getByRole("button", { name: "End Movement", exact: true });
  // The sandbox transport seats the entire starting party.
  await expect(end).toHaveCount(0);
  await page.locator("footer.sp-action-bar button.sp-btn-primary").click();
  const drawer = decisionSurface(page);
  await expect(end).toHaveCount(0);
  const guide = drawer.getByTestId("order-guide");
  await expect(guide).toContainText("Deep-Range Explorer");
  await expect(guide).toContainText("Pilot");
  await drawer.getByTestId("live-legal-options").getByRole("button", { name: /Deep Cavern Network/ }).first().click();
  await expect(drawer.getByLabel("Order forecast")).toContainText(/Undetected/);
  await drawer.getByRole("button", { name: "Commit Move Order" }).click();
  await expect(drawer).toBeHidden();
  await expect(page.getByRole("button", { name: /Deep Cavern Network.*INS 5 OP/ })).toBeVisible();
  await expect(end).toBeEnabled();
});
