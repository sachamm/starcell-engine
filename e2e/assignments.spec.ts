import { expect, test, type Page } from "@playwright/test";
import { assertNoRejection, commitButton, decisionSurface } from "./helpers.js";

async function start(page: Page, scenario = "scn_spark") {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/?mode=live&scenario=${scenario}&role=insurgent&seed=e2e-start-rebellion-1`);
  await page.getByLabel("Playback Speed").selectOption("Instant");
}

async function orders(page: Page) {
  const drawer = decisionSurface(page);
  if (!(await drawer.isVisible())) {
    await page.locator("footer.sp-action-bar button.sp-btn-primary").click();
  }
  await expect(drawer).toBeVisible();
  return drawer;
}

async function submit(page: Page) {
  const drawer = decisionSurface(page);
  await commitButton(drawer).click();
  await expect(drawer).toBeHidden();
  await assertNoRejection(page);
}

test("starting gear can be dragged, reassigned by keyboard and undone before submission", async ({ page }) => {
  await start(page);
  await page.getByRole("button", { name: "Assign gear", exact: true }).click();
  await expect(page.getByTestId("action-bar-summary")).toContainText("setup.assignPossessions");
  const drawer = await orders(page);
  const board = drawer.getByTestId("assign-possessions-board");
  const item = board.locator('[data-gear="item-field_medikit"]');
  const origin = board.locator('[data-recipient="op_ins_02"]');
  const target = board.locator('[data-recipient="op_ins_03"]');
  await expect(origin).toContainText("Field Medikit");
  await item.dragTo(target);
  await expect(target).toContainText("Field Medikit");
  await drawer.getByRole("button", { name: "Back", exact: true }).click();
  await expect(origin).toContainText("Field Medikit");
  await item.press("Enter");
  await target.locator(":scope > button").press("Enter");
  await expect(target).toContainText("Field Medikit");
  await expect(item).toBeFocused();
  await expect(drawer.getByLabel("Review orders")).toContainText("Field Medikit");
  await submit(page);
  await expect(page.getByTestId("action-bar-summary")).toContainText("ops.begin_movement");
});

test("equipment transfers and custom mission teams share the live order builder", async ({ page }) => {
  await start(page);
  await page.getByTestId("deployment-confirm-btn").click();
  await page.getByRole("button", { name: "Confirm Movement Start" }).click();
  const drawer = await orders(page);
  const options = drawer.getByTestId("live-legal-options");
  await expect(drawer).not.toHaveAttribute("aria-modal", "true");
  const landing = drawer.getByTestId("landing-party");
  await expect(landing).toContainText(/NAV\s*\d+/);
  await expect(landing).toContainText(/MAN\s*\d+/);
  await expect(landing).toContainText(/EVA\s*\d+/);
  await landing.dragTo(page.locator('.sp-location[data-move-target="env_04"]'));
  await expect(drawer.getByLabel("Review orders")).toContainText("Deep Cavern Network");
  await expect(drawer.getByTestId("move-mission-forecast")).toContainText(/Mission Likelihoods Here/i);
  const destination = drawer.getByTestId("move-mission-forecast");
  await expect(destination).toContainText("3 base draws");
  const unknown = destination.getByTestId("move-forecast-unknown");
  for (const mission of ["Sabotage", "Diplomacy"]) {
    await expect(unknown.getByRole("listitem").filter({ hasText: mission })).toContainText("Unknown");
  }
  await submit(page);
  await page.getByRole("button", { name: "End Movement", exact: true }).click();

  const ready = drawer.getByTestId("team-available");
  const assigned = drawer.getByTestId("team-assigned");
  await orders(page);
  const gear = drawer.getByTestId("assign-possessions-board");
  const recipient = gear.locator('[data-recipient="op_ins_03"]');
  await gear.locator('[data-gear="item-field_medikit"]').dragTo(recipient);
  await expect(recipient).toContainText("Field Medikit");
  await submit(page);

  await orders(page);
  await expect(drawer.getByTestId("mission-reference-guide")).toBeVisible();
  await options.getByRole("button", { name: /^D\s*—\s*Diplomacy/ }).click();
  await expect(drawer.getByTestId("mission-dossier")).toContainText(/Highest Diplomacy \(DIP\)/);
  await expect(drawer.getByTestId("mission-dossier")).toContainText(/Shift loyalty 2/);
  await expect(ready.locator(".sp-op-stat-hi").first()).toContainText(/DIP \d+/);
  await ready.locator("button[data-member]").first().dragTo(assigned);
  await expect(assigned.locator("button[data-member]")).toHaveCount(1);
  await ready.locator("button[data-member]").first().press("Enter");
  await expect(assigned.locator("button[data-member]")).toHaveCount(2);
  await assigned.getByRole("button", { name: /^Make .* team lead/ }).click();
  await page.getByRole("button", { name: "Return to board" }).click();
  await expect(drawer).toBeHidden();
  await orders(page);
  await expect(assigned.locator("button[data-member]")).toHaveCount(2);
  await drawer.getByRole("button", { name: /Add team · 2/ }).click();
  const reviewOrders = drawer.getByLabel("Review orders");
  await expect(reviewOrders.getByTestId("composed-draft-summary")).toContainText(/Diplomacy.*Envoy Solis, Commander Vega/);
  await reviewOrders.getByRole("button", { name: "Edit Diplomacy mission" }).click();
  await expect(assigned.locator("button[data-member]")).toHaveCount(2);
  await drawer.getByRole("button", { name: /Add team · 2/ }).click();
  await expect(reviewOrders.getByTestId("composed-draft-summary")).toContainText(/Diplomacy.*Envoy Solis, Commander Vega/);
  await drawer.getByRole("button", { name: /Add Another Mission Group/ }).click();
  await options.getByRole("button", { name: /^S\s*—\s*Sabotage/ }).click();
  await expect(ready.locator("button[data-member]")).toHaveCount(3);
  await options.getByRole("button", { name: /All Remaining/ }).click();
  await expect(reviewOrders.getByTestId("composed-draft-summary").locator("li")).toHaveCount(2);
  // Clicking each mission card in Review orders switches the Order forecast to that mission's draws!
  const forecast = drawer.getByLabel("Order forecast");
  await expect(forecast).toContainText(/Mission S .*\(\d+\/\d+\)/);
  const diplomacy = reviewOrders.getByRole("button", { name: /Diplomacy.*Envoy Solis/i });
  await diplomacy.click();
  await expect(diplomacy).toHaveAttribute("aria-pressed", "true");
  await expect.soft(forecast).toContainText(/Mission D .*\(\d+\/\d+\)/);
  await reviewOrders.getByRole("button", { name: /Sabotage/i }).first().click();
  await expect(forecast).toContainText(/Mission S .*\(\d+\/\d+\)/);
  await reviewOrders.getByRole("button", { name: "Delete Sabotage mission" }).click();
  await expect(reviewOrders.getByTestId("composed-draft-summary").locator("li")).toHaveCount(1);
  await drawer.getByRole("button", { name: /Add Another Mission Group/ }).click();
  await options.getByRole("button", { name: /^S\s*—\s*Sabotage/ }).click();
  await options.getByRole("button", { name: /All Remaining/ }).click();
  await submit(page);
  await expect(page.getByTestId("aria-live-region")).toContainText("Submitted missions.assign");
});

test("an operative can change stacks and return to mission-ready status", async ({ page }) => {
  await start(page, "scn_flashpoint");
  const drawer = await orders(page);
  await drawer.getByTestId("live-legal-options").getByRole("button", { name: /Deep Cavern Network/ }).first().click();
  await submit(page);
  await page.getByRole("button", { name: "Confirm Movement Start" }).click();
  await page.getByRole("button", { name: "End Movement", exact: true }).click();
  await orders(page);
  const ready = drawer.getByTestId("team-available");
  const assigned = drawer.getByTestId("team-assigned");
  await expect(ready.locator("button[data-member]")).toHaveCount(5);
  await ready.locator("button[data-member]").first().dragTo(assigned);
  await expect(assigned.locator("button[data-member]")).toHaveCount(1);
  await expect(page.locator("footer.sp-action-bar").getByRole("button", { name: /Stacks/ })).toHaveCount(0);
  await assigned.locator("button[data-member]").press("Enter");
  await expect(ready.locator("button[data-member]")).toHaveCount(5);
  await submit(page);
});

test("an interplanetary flight can leave a passenger behind while preserving the pilot", async ({ page }) => {
  await start(page, "scn_flashpoint");
  const drawer = await orders(page);
  const options = drawer.getByTestId("live-legal-options");
  await options.getByRole("button", { name: /Deep Cavern Network/ }).first().click();
  await submit(page);
  await page.getByRole("button", { name: "Confirm Movement Start" }).click();
  await orders(page);
  const moveSelector = drawer.getByTestId("movement-selector");
  await expect(moveSelector.locator("[data-mover^=ship-]").first()).toContainText(/NAV\s*\d+/);
  await expect(moveSelector.locator("[data-mover^=ship-]").first()).toContainText(/EVA\s*\d+/);
  await options.getByRole("button", { name: /Fly .*Citadel Concourse/i }).first().click();
  const manifest = drawer.getByTestId("boarding-party");
  await expect(manifest).toContainText("Pilot");
  await expect(manifest).toContainText(/NAV\s*\d+/);
  await expect(manifest).toContainText(/CMB\s*\d+/);
  await expect(manifest).toContainText(/MAN\s*\d+/);
  const flying = manifest.getByTestId("team-assigned").locator("button[data-member]");
  const count = await flying.count();
  expect(count).toBeGreaterThan(0);
  await flying.first().dragTo(manifest.getByTestId("team-available"));
  await expect(flying).toHaveCount(count - 1);
  await submit(page);
  await expect(page.getByTestId("aria-live-region")).toContainText("Submitted ops.move");
});
