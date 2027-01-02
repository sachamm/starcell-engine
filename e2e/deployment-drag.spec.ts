import { expect, test } from "@playwright/test";

test("drag a different unit, reassign on the atlas, return to staging and undo", async ({ page }) => {
  await page.goto("/?mode=live&scenario=scn_flashpoint&role=hegemony&seed=drag-deploy");
  const roster = page.getByTestId("staged-unit-card");
  const selected = roster.nth(0).locator("select");
  const another = roster.nth(1);
  const source = another.getByRole("button", { pressed: false });
  const first = page.locator('[data-environ-id="env_01"]');
  const second = page.locator('[data-environ-id="env_02"]');
  await expect(source).toBeVisible();
  // The initial host location is provisional. Only draft pieces belong on this map.
  await expect(first).not.toContainText("HEG 3 OP");
  await source.dragTo(first);
  await expect(another.locator("select")).toHaveValue("env_01");
  await expect(selected).toHaveValue("");
  const staged = page.locator(".sp-staged-piece");
  await expect(staged).toHaveCount(1);

  // An uncontrolled destination must leave the force and its history intact.
  await staged.dragTo(page.locator('[data-environ-id="env_04"]'));
  await expect(another.locator("select")).toHaveValue("env_01");
  await staged.dragTo(second);
  await expect(another.locator("select")).toHaveValue("env_02");
  await expect(first.getByTestId("environ-staged-preview")).toHaveCount(0);
  await staged.dragTo(page.getByTestId("deployment-progress"));
  await expect(another.locator("select")).toHaveValue("");
  await expect(staged).toHaveCount(0);

  const undo = page.getByTestId("deployment-toolbar").getByRole("button", { name: "Undo" });
  await undo.click();
  await expect(another.locator("select")).toHaveValue("env_02");
  await undo.click();
  await expect(another.locator("select")).toHaveValue("env_01");
  await undo.click();
  await expect(undo).toBeDisabled();
  await expect(page.getByTestId("aria-live-region")).toHaveAttribute("data-submit-seq", "0");
});

test("place operatives separately from list view and preserve their orders when filling vacancies", async ({ page }) => {
  await page.goto("/?mode=live&scenario=scn_spark&role=hegemony&seed=drag-list");
  await page.getByRole("button", { name: "List View" }).click();
  const ops = page.getByTestId("staged-operative-card");
  const table = page.getByRole("table", { name: "Environs table" });
  const destination = table.getByRole("rowheader", { name: "Verdant Fringe" });
  await ops.first().locator(".sp-deploy-card-select-btn").dragTo(destination);
  await expect(ops.first().locator("select")).toHaveValue("env_02");
  await expect(page.getByRole("table", { name: "Operatives table" }).getByRole("row")
    .filter({ hasText: "Marshal Vane" })).toContainText("Verdant Fringe");
  await ops.nth(1).locator("select").selectOption("env_03");
  await page.getByRole("button", { name: "Auto-Deploy", exact: true }).click();
  await expect(page.getByTestId("deployment-confirm-btn")).toBeEnabled();
  await expect(ops.first().locator("select")).toHaveValue("env_02");
  await expect(ops.nth(1).locator("select")).toHaveValue("env_03");
  await page.getByRole("button", { name: "Map View" }).click();
  await expect(page.locator('[data-environ-id="env_02"]').getByTestId("environ-staged-preview")).toContainText("+1 OP");
  await expect(page.getByTestId("aria-live-region")).toHaveAttribute("data-submit-seq", "0");
});

test("a compact atlas exposes the selected force to drag, cancel or place without a panel", async ({ page }) => {
  await page.setViewportSize({ width: 740, height: 920 });
  await page.goto("/?mode=live&scenario=scn_spark&role=hegemony&seed=drag-compact");
  const active = page.getByTestId("map-deployment-banner").locator('[data-drag-piece="deploy"]');
  const target = page.locator('[data-environ-id="env_01"]');
  await active.hover();
  await page.mouse.down();
  await target.hover();
  await expect(page.locator(".sp-drop-over")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(page.locator(".sp-drop-ready")).toHaveCount(0);
  await expect(page.locator(".sp-staged-piece")).toHaveCount(0);
  await active.dragTo(target);
  await expect(target.getByTestId("environ-deploy-meter")).toContainText("MIL 1/");
  await page.locator(".sp-staged-piece").dragTo(page.getByRole("button", { name: "Return to staging" }));
  await expect(target.getByTestId("environ-deploy-meter")).toContainText("MIL 0/");
});

test("compact deployment surfaces controlled worlds and blocks incompatible terrain", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?mode=live&scenario=scn_flashpoint&role=insurgent&seed=drag-affinity");
  await expect(page.getByRole("table", { name: "Planets table" })).toBeVisible();
  await page.getByRole("button", { name: "Map View" }).click();
  await expect(page.locator(".sp-map-stage")).toBeVisible();
  const active = page.getByTestId("map-deployment-banner").locator('[data-drag-piece="deploy"]');
  const cave = page.locator('[data-environ-id="env_04"]');
  const ridge = page.locator('[data-environ-id="env_05"]');
  await expect(cave).toBeInViewport();
  await expect(ridge).toContainText("Requires subterranean");
  await active.dragTo(ridge);
  await expect(page.locator(".sp-staged-piece")).toHaveCount(0);
  await active.dragTo(cave);
  await expect(cave.getByTestId("environ-deploy-meter")).toContainText("MIL 1/");
});
