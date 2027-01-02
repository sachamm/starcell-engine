import { expect, test } from "@playwright/test";
import { commitButton, decisionSurface } from "./helpers.js";

test("locating a roster member moves keyboard focus to their inspector without issuing an order", async ({ page }) => {
  await page.goto("/?mode=fixtures&preset=u1_orbital");
  await page.getByRole("tab", { name: "Roster" }).click();
  const locate = page.getByRole("button", { name: /^Locate Kaelen Voss at / });
  const location = (await locate.getAttribute("aria-label"))!.replace(/^Locate Kaelen Voss at /, "");
  await locate.press("Enter");
  await expect(page.getByRole("tab", { name: "Inspect" })).toBeFocused();
  await expect(page.locator(".sp-inspector-place h2")).toHaveText(location);
  await expect(page.getByTestId("aria-live-region")).toHaveAttribute("data-submit-seq", "0");
});

test("a save notice leaves the equipment confirmation accessible", async ({ page }) => {
  await page.goto("/?mode=live&scenario=scn_spark&role=insurgent&seed=notice");
  await page.getByLabel("Playback Speed").selectOption("Instant");
  await page.getByRole("button", { name: "Assign gear", exact: true }).click();
  await page.getByRole("button", { name: "Open Assign Starting Possessions" }).click();
  await expect(page.getByTestId("assign-possessions-board")).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const notice = page.getByTestId("status-toast");
  await expect(notice).toContainText("Saved snapshot.");
  await expect(page.getByTestId("aria-live-region")).toHaveText("Saved snapshot.");
  const confirm = commitButton(decisionSurface(page));
  await expect(confirm).toBeEnabled();
  const [a, b] = await Promise.all([notice.boundingBox(), confirm.boundingBox()]);
  expect(a!.y).toBeGreaterThanOrEqual(b!.y + b!.height);
  await confirm.click();
  await expect(page.getByTestId("action-bar-summary")).toContainText("ops.begin_movement");
});

test("direct launch, terrain art, manual search and saved music preference", async ({ page }) => {
  await page.goto("/?screen=home");
  await expect(page.locator(".sp-home-keyart")).toHaveJSProperty("complete", true);
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByLabel("Music Volume").fill("0.15");
  await page.reload();
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByLabel("Music Volume")).toHaveValue("0.15");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /Field Manual/ }).click();
  const search = page.getByRole("searchbox");
  await search.fill("landing gear");
  await expect(page.locator(".sp-codex-body h4")).toHaveText("Deployment and first landing");
  await search.fill("no-such-section");
  await expect(page.locator(".sp-manual-empty")).toBeVisible();
  await page.getByRole("tab", { name: "Core Rules" }).press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Missions" })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "New Operation" }).click();
  await page.getByRole("button", { name: /Deploy now/ }).click();
  await expect(page.getByTestId("scenario-briefing-modal")).toHaveCount(0);
  await expect(page.locator(".sp-location .sp-terrain").first()).toBeVisible();
  await expect(page.locator(".sp-phase-step[aria-current]")).toHaveAttribute("data-stage", "setup");
});

test("one landing draft can compare several sites with no extra submission", async ({ page }) => {
  await page.goto("/?mode=live&scenario=scn_spark&role=insurgent&seed=multi-site");
  await page.getByLabel("Playback Speed").selectOption("Instant");
  await page.getByTestId("deployment-confirm-btn").click();
  await page.getByRole("button", { name: "Confirm Movement Start" }).click();
  await page.locator("footer.sp-action-bar button.sp-btn-primary").click();
  const draft = page.getByTestId("composed-draft-summary");
  await page.locator('[data-environ-id="env_01"]').click();
  await expect(draft).toContainText("Citadel Concourse");
  await page.locator('[data-environ-id="env_04"]').press("Enter");
  await expect(draft).toContainText("Deep Cavern Network");
  await expect(draft).not.toContainText("Citadel Concourse");
  await expect(page.getByTestId("aria-live-region")).toHaveAttribute("data-submit-seq", "2");
  await expect(page.getByRole("button", { name: "Commit Move Order" })).toBeInViewport();
  await expect(page.locator(".sp-phase-step[aria-current]")).toHaveAttribute("data-stage", "movement");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(decisionSurface(page)).toHaveAttribute("aria-modal", "true");
  await page.keyboard.press("Escape");
  await expect(page.locator(".sp-phase-step[aria-current]")).toBeInViewport();
});

test("dragging a ship sets its route before selecting the passenger manifest", async ({ page }) => {
  await page.goto("/?mode=live&scenario=scn_flashpoint&role=insurgent&seed=route");
  await page.getByLabel("Playback Speed").selectOption("Instant");
  const orders = page.locator("footer.sp-action-bar button.sp-btn-primary");
  await orders.click();
  const drawer = decisionSurface(page);
  await drawer.getByRole("button", { name: /Deep Cavern Network/ }).first().click();
  await commitButton(drawer).click();
  await page.getByRole("button", { name: "Confirm Movement Start" }).click();
  await orders.click();
  await drawer.locator("[data-mover^=ship-]").first().dragTo(page.locator('[data-environ-id="env_01"]'));
  await expect(drawer.getByTestId("boarding-party")).toContainText("Citadel Concourse");
  await expect(commitButton(drawer)).toBeEnabled();
});
