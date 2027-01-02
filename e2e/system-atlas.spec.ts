import { expect, test } from "@playwright/test";
import { decisionSurface } from "./helpers.js";

test("orbital sectors, location rows, list and inspector share one selection without submitting", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/?mode=fixtures&preset=u1_orbital");
  const sequence = page.getByTestId("aria-live-region");
  await expect(sequence).toHaveAttribute("data-submit-seq", "0");
  const sector = page.locator(".sp-wedge").nth(1);
  const row = page.locator('[data-environ-id="env_02"]');
  await sector.focus();
  await page.keyboard.press("Space");
  await expect(sector).toHaveAttribute("aria-pressed", "true");
  await expect(row).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".sp-inspector-place h2")).toHaveText("Verdant Basin");
  await expect(row).toContainText("Reaction");
  await page.getByRole("tab", { name: "Roster" }).click();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Log" })).toBeFocused();
  await page.getByRole("button", { name: "List View" }).click();
  const table = page.getByRole("table", { name: "Environs table" });
  await expect(table.locator('[aria-pressed="true"]')).toHaveText("Selected");
  await table.getByRole("row").filter({ hasText: "Spire District" }).getByRole("button").click();
  await expect(page.locator(".sp-inspector-place h2")).toHaveText("Spire District");
  await page.getByRole("button", { name: "Map View" }).click();
  await expect(page.locator(".sp-wedge").first()).toHaveAttribute("aria-pressed", "true");
  await expect(sequence).toHaveAttribute("data-submit-seq", "0");
});

test("roster shows only the tooltip for the current operative, ship or possession", async ({ page }) => {
  await page.goto("/?mode=fixtures&preset=u1_orbital");
  await page.getByRole("tab", { name: "Roster" }).click();
  const card = page.locator(".sp-roster-card").first();
  const name = card.getByText("Kaelen Voss", { exact: true });
  const shield = card.getByText("Personal Deflector Shield", { exact: true });
  const titles = page.getByRole("tooltip").locator(".sp-tooltip-title");

  await name.hover();
  await expect(titles).toHaveText(["Kaelen Voss"]);
  await shield.hover();
  await expect(titles).toHaveText(["Personal Deflector Shield"]);
  await card.getByText(/^Ship: Courier Skiff/).hover();
  await expect(titles).toHaveText(["Courier Skiff"]);
  await name.hover();
  await expect(titles).toHaveText(["Kaelen Voss"]);

  // Switch between focus and hover without moving focus off the character first.
  await card.locator(".sp-roster-summary").focus();
  await shield.hover();
  await expect(titles).toHaveText(["Personal Deflector Shield"]);
  await page.keyboard.press("Tab");
  await expect(titles).toHaveText(["Courier Skiff"]);
  await page.keyboard.press("Tab");
  await expect(titles).toHaveText(["Personal Deflector Shield"]);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tooltip")).toHaveCount(0);
});

test("compact inspector opens from a location and restores keyboard focus", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?mode=fixtures&preset=u1_orbital");
  await expect(page.getByRole("table", { name: "Planets table" })).toBeVisible();
  await page.getByRole("button", { name: "Map View" }).click();
  await expect(page.locator(".sp-map-stage")).toBeVisible();
  const row = page.locator('[data-environ-id="env_02"]');
  await row.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Close inspector" })).toBeFocused();
  await expect(page.locator(".sp-inspector-place h2")).toHaveText("Verdant Basin");
  const inspector = page.getByRole("dialog");
  await page.keyboard.press("v");
  await page.keyboard.press("l");
  await expect(page.getByTestId("causal-event-log")).toBeHidden();
  await expect(page.locator(".sp-map-stage")).toBeVisible();
  for (const key of ["Shift+Tab", "Tab", ...Array<string>(12).fill("Tab")]) {
    await page.keyboard.press(key);
    await expect(inspector.locator(":focus")).toHaveCount(1);
  }
  await page.keyboard.press("Escape");
  await expect(row).toBeFocused();
  await expect(page.locator(".sp-right-panel")).toBeHidden();
});

test("space entry has no ground targets and controlled placement previews the chosen world", async ({ page }) => {
  await page.goto("/?mode=live&scenario=scn_spark&role=insurgent");
  const review = page.locator("footer.sp-action-bar .sp-btn-primary");
  const dialog = decisionSurface(page);
  await review.click();
  await expect(dialog.getByTestId("deployment-review")).toHaveText("Entry from space");
  await expect(dialog.getByTestId("live-legal-options")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Continue from space" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("aria-live-region")).toHaveAttribute("data-submit-seq", "1");

  await page.goto("/?mode=live&scenario=scn_flashpoint&role=hegemony");
  await page.getByRole("tab", { name: "Inspect" }).click();
  const inspForecast = page.locator(".sp-right-panel").getByTestId("move-mission-forecast");
  await expect(inspForecast).toContainText(/Mission Likelihoods Here/i);
  const blockedToggle = inspForecast.locator("details.sp-move-forecast-blocked summary");
  if (await blockedToggle.isVisible()) {
    await blockedToggle.click();
    await expect(inspForecast.locator(".sp-move-blocked-item").first()).toContainText(/\d+\/\d+ cards/);
  }
  await review.click();
  await expect(dialog.getByRole("button", { name: "Deploy automatically" })).toBeEnabled();
  const options = dialog.getByTestId("live-legal-options");
  await expect(options.getByRole("button")).toHaveCount(3);
  await expect(options).not.toContainText("Alpha Minor");
  await options.getByRole("button", { name: /Verdant Fringe/ }).click();
  await expect(dialog.getByTestId("deployment-review")).toContainText("Verdant Fringe");
  await expect(dialog.getByTestId("move-mission-forecast")).toContainText(/Verdant Fringe/i);
  await expect(dialog.locator(".sp-odds-card")).toContainText("Current control · Alpha Prime");
  await dialog.getByRole("button", { name: "Back" }).click();
  await expect(dialog.getByTestId("deployment-review")).toHaveText("Automatic deployment");
});

test("order review preserves staged forces across inspection, shortcuts and compact mode", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/?mode=live&scenario=scn_spark&role=hegemony");
  const progress = page.getByTestId("deployment-progress");
  const inspect = page.getByTestId("right-tab-inspect");
  const review = page.locator("footer.sp-action-bar .sp-btn-primary");
  await page.locator(".sp-wedge").first().focus();
  await page.keyboard.press("Enter");
  await expect(progress).toContainText(/^1\//);
  await inspect.click();
  await page.keyboard.press("d");
  await expect(progress).toContainText(/^1\//);
  await expect(decisionSurface(page)).toHaveCount(0);
  await inspect.click();
  await page.setViewportSize({ width: 390, height: 844 });
  await review.click();
  await expect(page.getByRole("dialog").getByTestId("deployment-progress")).toContainText(/^1\//);
  await page.keyboard.press("Escape");
  await expect(review).toBeFocused();
  await expect(page.getByTestId("aria-live-region")).toHaveAttribute("data-submit-seq", "0");
});

test("keyboard confirmation closes compact staging before the next prompt", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?mode=live&scenario=scn_spark&role=insurgent");
  await page.getByRole("button", { name: "Staging Tray" }).click();
  const dialog = decisionSurface(page);
  const staging = page.getByRole("dialog");
  const confirm = staging.getByTestId("deployment-confirm-btn");
  await expect(confirm).toBeEnabled();
  await confirm.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("aria-live-region")).toHaveAttribute("data-submit-seq", "1");
  await expect(staging).toHaveCount(0);
  await expect(page.locator(".sp-right-panel")).toBeHidden();
  await expect(page.locator("footer.sp-action-bar .sp-btn-primary")).toBeEnabled();
  await expect(page.locator("button:focus")).toHaveCount(1);
  await page.keyboard.press("d");
  await expect(dialog).toHaveCount(1);
  await expect(dialog).toHaveAttribute("data-decision-kind", /.+/);
});
