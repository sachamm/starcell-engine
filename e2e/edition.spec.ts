import { expect, test } from "@playwright/test";

test("settings remember the score, illustration choice and keyboard bindings after restart", async ({ page }) => {
  await page.goto("/?screen=home");
  const settings = page.getByRole("button", { name: "Settings" });
  await settings.click();
  await page.getByLabel("Soundtrack").selectOption("Night Signal");
  await page.getByLabel("Default Playback Speed").selectOption("Instant");
  await page.getByLabel(/Illustrated portraits/).uncheck();
  await page.getByLabel(/Show detailed hover/).uncheck();
  await page.getByLabel("Toggle Map / List View shortcut").fill("u");
  await expect(page.getByLabel("Undo Last Reversible Step shortcut")).toHaveValue("v");
  await page.keyboard.press("Escape");
  await page.reload();
  await settings.click();
  await expect(page.getByLabel("Soundtrack")).toHaveValue("Night Signal");
  await expect(page.getByLabel("Default Playback Speed")).toHaveValue("Instant");
  await expect(page.getByLabel(/Illustrated portraits/)).not.toBeChecked();
  await expect(page.getByLabel(/Show detailed hover/)).not.toBeChecked();
  await expect(page.getByLabel("Toggle Map / List View shortcut")).toHaveValue("u");
  await page.getByLabel("Soundtrack").selectOption("Outer Patrol");
  await page.getByLabel("Soundtrack").selectOption("Adaptive");
  await page.getByLabel("Mute all audio").check();
  await page.keyboard.press("Escape");
  await settings.click();
  await expect(page.getByLabel("Mute all audio")).toBeChecked();
});

test("objectives stay alongside the map and return focus on close", async ({ page }) => {
  await page.goto("/?mode=live&scenario=scn_spark&role=hegemony&seed=goals");
  const button = page.getByTestId("vp-tracker");
  await button.focus();
  await page.keyboard.press("Enter");
  const panel = page.getByRole("region", { name: "Victory objectives" });
  await expect(panel).toContainText("Points per world");
  await expect(panel).toContainText("Captives");
  await expect(button).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator(".sp-map-toolbar")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(button).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 });
  await button.click();
  await expect(panel).toBeVisible();
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBeTruthy();
  await panel.getByRole("button").click();
  await expect(panel).toBeHidden();
});

test("setup copy, codex match counts, and map telemetry render cleanly", async ({ page }) => {
  await page.goto("/?screen=home");
  await page.getByRole("button", { name: /New Operation/ }).click();
  const setup = page.getByTestId("scenario-setup-modal");
  await expect(setup).toContainText("Covert ops");
  await expect(setup).toContainText("Orbital grid");
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: /Field Manual/ }).click();
  const codex = page.getByTestId("rules-codex-modal");
  await codex.getByRole("searchbox").fill("landing");
  await expect(codex.locator(".sp-manual-count")).toContainText("result");
  await page.keyboard.press("Escape");

  await page.goto("/?mode=live&scenario=scn_spark&role=insurgent&seed=gold-plate");
  await expect(page.locator(".sp-base-line").first()).toContainText("Defense L");
  await expect(page.locator(".sp-location-details").first()).toContainText("Res ");
});
