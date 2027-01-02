import { expect, test } from "@playwright/test";
import { assertLoadedCampaign } from "./helpers.js";

test("field log links a projected landing to the inspector and searches its passengers", async ({ page }) => {
  await page.goto("/?mode=live&scenario=scn_spark&role=insurgent&seed=guide-entry");
  await assertLoadedCampaign(page, {
    campaignId: "minimal-sandbox", scenarioId: "scn_spark", tier: "star_system", role: "insurgent",
  });
  await page.getByLabel("Playback Speed").selectOption("Instant");
  await page.getByTestId("deployment-confirm-btn").click();
  await page.getByRole("button", { name: "Confirm Movement Start" }).click();
  await page.locator("footer.sp-action-bar button.sp-btn-primary").click();
  await page.getByTestId("live-legal-options").getByRole("button", { name: /Deep Cavern Network/ }).first().click();
  await page.getByRole("button", { name: "Commit Move Order" }).click();
  await page.getByRole("tab", { name: "Log" }).click();
  const history = page.getByTestId("causal-event-log");
  const entries = history.locator(".sp-log-entry");
  await expect(entries.first()).toContainText("Explorer landed");
  await expect(history).not.toContainText(/env_04|movement\.transport_landed|op_ins_/);
  await page.getByRole("button", { name: "Show oldest events first" }).click();
  await expect(entries.first()).toContainText("Detection");
  await page.getByLabel("Filter by turn").selectOption("1");
  await page.getByLabel("Filter by topic").selectOption("Combat");
  await expect(history).toContainText("No events match");
  await page.getByRole("button", { name: "Clear filters" }).click();
  await page.getByRole("searchbox", { name: "Search event log" }).fill("lyra cavern");
  await expect(entries).toHaveCount(1);
  await history.getByRole("button", { name: "Inspect Deep Cavern Network on Alpha Minor" }).press("Enter");
  await expect(page.getByRole("tab", { name: "Inspect" })).toBeFocused();
  await expect(page.locator(".sp-inspector-place h2")).toHaveText("Deep Cavern Network");
  await expect(page.getByTestId("aria-live-region")).toHaveAttribute("data-submit-seq", "3");
});

test("local roster supports equipment search and rating comparisons without submitting", async ({ page }) => {
  await page.goto("/?mode=fixtures&preset=u4_rebellion_missions");
  await expect(page.getByLabel("Local missions")).toContainText("Kaelen Voss");
  await page.getByRole("button", { name: /View local roster/ }).press("Enter");
  await expect(page.getByRole("tab", { name: "Roster" })).toBeFocused();
  await expect(page.getByRole("button", { name: "Here" })).toHaveAttribute("aria-pressed", "true");
  const roster = page.getByLabel("Operative Roster");
  await expect(roster).not.toContainText("Orin Vale");
  await page.getByLabel("Search roster").fill("deflector");
  await expect(roster.locator(".sp-roster-card")).toHaveCount(1);
  await expect(roster).toContainText("Kaelen Voss");
  await roster.getByRole("button", { name: "Enemy" }).click();
  await expect(roster).toContainText("No operatives match");
  await roster.getByRole("button", { name: "Clear filters" }).click();
  await roster.getByRole("button", { name: "Friendly" }).click();
  await page.getByLabel("Sort operatives by base rating").selectOption("combat");
  await expect(roster.locator(".sp-roster-card").first()).toContainText("Orin Vale");
  await expect(roster.locator('[data-ranked="true"]').first()).toHaveText("CMB 5");
  await expect(page.getByTestId("aria-live-region")).toHaveAttribute("data-submit-seq", "0");
});
