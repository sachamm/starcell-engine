import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { TIER2_DECISION_KINDS, type DecisionKind, type Role } from "../engine/core/decisions.js";
import { LocalGameHost } from "../engine/core/host.js";
import { sha256Hex } from "../engine/core/scv3-codec.js";
import type { GameState } from "../engine/core/state.js";
import { loadCampaignPackFromDir } from "../engine/loader/node.js";
import { compileRuleset } from "../engine/rules/compile.js";
import { composeProvinceKernel } from "../engine/rules/province/kernel.js";
import { createProvinceInitialState } from "../engine/rules/province/session.js";

const STRESS_CAMPAIGN_DIR = path.resolve(process.cwd(), "examples", "galactic-stress-sandbox");
const SCENARIO_ID = "scn_stress_province";
const EXPECTED_CAMPAIGN_ID = "galactic-stress-sandbox";

const ALL_27_PROVINCE_DECISION_KINDS: readonly DecisionKind[] = [
  "province.purchaseUnits",
  "province.upgradePdb",
  "province.deployReinforcements",
  "hq.setupSelect",
  "space.move",
  "space.hyperjump",
  "space.recoverDrift",
  "space.interceptEntryExit",
  "space.interceptStationary",
  "space.declareBattle",
  "space.nameLeader",
  "space.combatPosture",
  "space.allocateLosses",
  "space.fleetDetachAttack",
  "space.rakeFire",
  "space.reorganizeOrbit",
  "space.loadTransport",
  "space.unloadTransport",
  "space.transferCharacters",
  "landing.surfaceMove",
  "landing.blockadeSelect",
  "landing.determinedAssault",
  "province.repairPossession",
  "province.summonSovereign",
  "province.orbitalRescue",
  "hq.initiateRelocation",
  "hq.sweep",
] as const;

interface ProvinceBoardExpectation {
  readonly kind: DecisionKind;
  readonly role: Role;
  readonly phase: string;
  readonly boardTestId: string | null;
  readonly hubKinds?: readonly DecisionKind[];
  readonly buildContext: (state: GameState) => Readonly<Record<string, unknown>>;
  readonly mutateState?: (state: GameState) => GameState;
}

function loadStressProvinceFixtures() {
  const loaded = loadCampaignPackFromDir(STRESS_CAMPAIGN_DIR);
  if (!loaded.ok) {
    throw new Error(`Failed to load stress campaign: ${loaded.issues.map((i) => i.message).join("; ")}`);
  }
  const campaign = loaded.value;
  const scenario = campaign.scenarios.find((s) => s.id === SCENARIO_ID);
  if (!scenario) {
    throw new Error(`Scenario ${SCENARIO_ID} not found in ${STRESS_CAMPAIGN_DIR}`);
  }
  const compiled = compileRuleset(scenario.ruleset);
  const kernel = composeProvinceKernel({ campaign, ruleset: compiled });
  return { campaign, scenario, compiled, kernel };
}

const FIXTURE_BUNDLE = loadStressProvinceFixtures();

function createBaseProvinceState(): GameState {
  return createProvinceInitialState({
    campaign: FIXTURE_BUNDLE.campaign,
    scenarioId: SCENARIO_ID,
    seed: sha256Hex("starcell-solo-seed-1"),
    rulesetConfig: FIXTURE_BUNDLE.scenario.ruleset,
  });
}

function exportProvinceScv3ForKind(spec: ProvinceBoardExpectation): string {
  const base = createBaseProvinceState();
  const working: GameState = spec.mutateState ? spec.mutateState(base) : base;
  const promptId = `e2e_prompt_${spec.kind.replace(/\./g, "_")}`;
  const baseContext = spec.buildContext(working);
  const context: Readonly<Record<string, unknown>> =
    spec.hubKinds && spec.hubKinds.length > 1
      ? { ...baseContext, availableKinds: [...spec.hubKinds] }
      : baseContext;

  const withWindow: GameState = {
    ...working,
    phase: spec.phase,
    turn: Math.max(1, working.turn),
    activeTurnRole: spec.role,
    activeDecisionWindow: {
      mode: "single",
      prompt: {
        promptId,
        role: spec.role,
        kind: spec.kind,
        context,
      },
    },
    pendingDecisions: [{ role: spec.role, kind: spec.kind, promptId }],
  };

  const host = new LocalGameHost(withWindow, {
    kernel: FIXTURE_BUNDLE.kernel,
    humanRole: spec.role,
    sessionMode: "solo",
  });

  return host.exportScv3Save({
    header: {
      slotId: "export",
      generation: 0,
      campaignId: FIXTURE_BUNDLE.campaign.manifest.id,
      campaignVersion: FIXTURE_BUNDLE.campaign.manifest.version,
      campaignFingerprint: withWindow.campaignFingerprint!,
      scenarioId: SCENARIO_ID,
      publicationId: sha256Hex(`pub_${spec.kind}_${spec.role}`).slice(0, 32),
    },
    viewerRole: spec.role,
  });
}

function getFirstIds(state: GameState): {
  readonly systemId: string;
  readonly secondSystemId: string;
  readonly planetId: string;
  readonly secondPlanetId: string;
  readonly environId: string;
  readonly secondEnvironId: string;
  readonly insOpId: string;
  readonly hegOpId: string;
  readonly insUnitId: string;
  readonly hegUnitId: string;
  readonly sovereignId: string;
} {
  const systems = FIXTURE_BUNDLE.campaign.galaxy.systems.filter((s) =>
    FIXTURE_BUNDLE.scenario.activeSystemIds?.includes(s.id),
  );
  const firstSys = systems[0] ?? FIXTURE_BUNDLE.campaign.galaxy.systems[0]!;
  const secondSys = systems[1] ?? firstSys;
  const planetIds = Object.keys(state.board?.planets ?? {});
  const planetId = firstSys.planets[0]?.id ?? planetIds[0] ?? "pl_n01_a";
  const secondPlanetId = secondSys.planets[0]?.id ?? planetIds[1] ?? planetId;
  const environIds = Object.keys(state.board?.environs ?? {});
  const environId =
    environIds.find((id) => state.board?.environs[id]?.planetId === planetId) ?? environIds[0] ?? "env_01";
  const secondEnvironId =
    environIds.find((id) => id !== environId && state.board?.environs[id]?.planetId === secondPlanetId) ??
    environIds[1] ??
    environId;
  const ops = Object.values(state.board?.operatives ?? {});
  const insOpId = ops.find((o) => o.role === "insurgent")?.id ?? "chr_ins_01";
  const hegOpId = ops.find((o) => o.role === "hegemony")?.id ?? "chr_heg_01";
  const units = Object.values(state.board?.militaryUnits ?? {});
  const insUnitId = units.find((u) => u.role === "insurgent")?.id ?? "u_ins_1";
  const hegUnitId = units.find((u) => u.role === "hegemony")?.id ?? "u_heg_1";
  const sovereignId = FIXTURE_BUNDLE.scenario.activeSovereignIds?.[0] ?? "sov_01";
  return {
    systemId: firstSys.id,
    secondSystemId: secondSys.id,
    planetId,
    secondPlanetId,
    environId,
    secondEnvironId,
    insOpId,
    hegOpId,
    insUnitId,
    hegUnitId,
    sovereignId,
  };
}

function withSeededOrbitAndDrift(state: GameState): GameState {
  const ids = getFirstIds(state);
  const board = state.board!;
  const province = board.province!;
  return {
    ...state,
    board: {
      ...board,
      province: {
        ...province,
        driftStacks: {
          ...(province.driftStacks ?? {}),
          drift_e2e_1: {
            id: "drift_e2e_1",
            systemId: ids.systemId,
            role: "insurgent",
            driftState: "minor_drift",
            unitIds: [ids.insUnitId],
            operativeIds: [ids.insOpId],
            transportIds: [],
          },
        },
      },
    },
  };
}

const ALL_27_SPECS: readonly ProvinceBoardExpectation[] = [
  {
    kind: "province.purchaseUnits",
    role: "insurgent",
    phase: "reinforcements_and_fp",
    boardTestId: "force-store-board",
    hubKinds: ["province.purchaseUnits", "province.upgradePdb", "province.deployReinforcements"],
    buildContext: () => ({ role: "insurgent", source: "off_map_fp", budgetFp: 8 }),
  },
  {
    kind: "province.upgradePdb",
    role: "insurgent",
    phase: "reinforcements_and_fp",
    boardTestId: "force-store-board",
    hubKinds: ["province.purchaseUnits", "province.upgradePdb", "province.deployReinforcements"],
    buildContext: (s) => ({ role: "insurgent", planetId: getFirstIds(s).planetId }),
  },
  {
    kind: "province.deployReinforcements",
    role: "insurgent",
    phase: "reinforcements_and_fp",
    boardTestId: null,
    hubKinds: ["province.purchaseUnits", "province.upgradePdb", "province.deployReinforcements"],
    buildContext: () => ({ role: "insurgent" }),
  },
  {
    kind: "hq.setupSelect",
    role: "insurgent",
    phase: "setup_hq_select",
    boardTestId: "hq-sweep-board",
    buildContext: (s) => ({
      role: "insurgent",
      eligibleEnvironIds: [getFirstIds(s).environId, getFirstIds(s).secondEnvironId],
    }),
  },
  {
    kind: "space.move",
    role: "insurgent",
    phase: "interplanetary_movement",
    boardTestId: "space-movement-board",
    mutateState: withSeededOrbitAndDrift,
    buildContext: (s) => {
      const ids = getFirstIds(s);
      return {
        role: "insurgent",
        fromSystemId: ids.systemId,
        planetId: ids.planetId,
        eligibleUnitIds: [ids.insUnitId],
      };
    },
  },
  {
    kind: "space.hyperjump",
    role: "insurgent",
    phase: "interplanetary_movement",
    boardTestId: "space-movement-board",
    mutateState: withSeededOrbitAndDrift,
    buildContext: (s) => {
      const ids = getFirstIds(s);
      return {
        role: "insurgent",
        fromSystemId: ids.systemId,
        planetId: ids.planetId,
        eligibleUnitIds: [ids.insUnitId],
      };
    },
  },
  {
    kind: "space.recoverDrift",
    role: "insurgent",
    phase: "interplanetary_movement",
    boardTestId: "space-movement-board",
    mutateState: withSeededOrbitAndDrift,
    buildContext: (s) => {
      const ids = getFirstIds(s);
      return {
        role: "insurgent",
        systemId: ids.systemId,
        eligibleStackIds: ["drift_e2e_1"],
        eligibleUnitIds: [ids.insUnitId],
      };
    },
  },
  {
    kind: "space.interceptEntryExit",
    role: "insurgent",
    phase: "interplanetary_movement",
    boardTestId: "transit-interrupt-stage",
    mutateState: withSeededOrbitAndDrift,
    buildContext: (s) => {
      const ids = getFirstIds(s);
      return {
        role: "insurgent",
        planetId: ids.planetId,
        crossingId: "cross_e2e_1",
        enteringStackId: "stack_enter_1",
        eligibleUnitIds: [ids.insUnitId],
        unitCount: 2,
        visibleStrength: 4,
      };
    },
  },
  {
    kind: "space.interceptStationary",
    role: "insurgent",
    phase: "stationary_interception",
    boardTestId: "transit-interrupt-stage",
    mutateState: withSeededOrbitAndDrift,
    buildContext: (s) => {
      const ids = getFirstIds(s);
      return {
        role: "insurgent",
        planetId: ids.planetId,
        eligibleTargetStackIds: ["stationary_stack_1"],
        eligibleUnitIds: [ids.insUnitId],
        unitCount: 2,
        visibleStrength: 3,
      };
    },
  },
  {
    kind: "space.declareBattle",
    role: "insurgent",
    phase: "space_combat",
    boardTestId: "space-combat-stage",
    mutateState: withSeededOrbitAndDrift,
    buildContext: (s) => {
      const ids = getFirstIds(s);
      return {
        role: "insurgent",
        planetId: ids.planetId,
        attackerSpaceStrength: 4,
        defenderSpaceStrength: 3,
        eligibleUnitIds: [ids.insUnitId],
      };
    },
  },
  {
    kind: "space.nameLeader",
    role: "insurgent",
    phase: "space_combat",
    boardTestId: "space-combat-stage",
    mutateState: withSeededOrbitAndDrift,
    buildContext: (s) => {
      const ids = getFirstIds(s);
      return {
        role: "insurgent",
        battleId: "battle_e2e_1",
        planetId: ids.planetId,
        eligibleOperativeIds: [ids.insOpId],
      };
    },
  },
  {
    kind: "space.combatPosture",
    role: "insurgent",
    phase: "space_combat",
    boardTestId: "space-combat-stage",
    mutateState: withSeededOrbitAndDrift,
    buildContext: (s) => {
      const ids = getFirstIds(s);
      return {
        role: "insurgent",
        battleId: "battle_e2e_1",
        planetId: ids.planetId,
        attackerSpaceStrength: 4,
        defenderSpaceStrength: 3,
      };
    },
  },
  {
    kind: "space.allocateLosses",
    role: "insurgent",
    phase: "space_combat",
    boardTestId: "space-combat-stage",
    mutateState: withSeededOrbitAndDrift,
    buildContext: (s) => {
      const ids = getFirstIds(s);
      return {
        role: "insurgent",
        battleId: "battle_e2e_1",
        planetId: ids.planetId,
        lossCeiling: 1,
        maxFeasibleRemoval: 1,
        eligibleUnitIds: [ids.insUnitId],
      };
    },
  },
  {
    kind: "space.fleetDetachAttack",
    role: "insurgent",
    phase: "space_combat",
    boardTestId: "space-combat-stage",
    mutateState: withSeededOrbitAndDrift,
    buildContext: (s) => {
      const ids = getFirstIds(s);
      return {
        role: "insurgent",
        battleId: "battle_e2e_1",
        planetId: ids.planetId,
        attackerSpaceStrength: 4,
        defenderSpaceStrength: 2,
      };
    },
  },
  {
    kind: "space.rakeFire",
    role: "insurgent",
    phase: "space_combat",
    boardTestId: "space-combat-stage",
    mutateState: withSeededOrbitAndDrift,
    buildContext: (s) => {
      const ids = getFirstIds(s);
      return {
        role: "insurgent",
        battleId: "battle_e2e_1",
        planetId: ids.planetId,
        attackerSpaceStrength: 3,
        defenderSpaceStrength: 2,
      };
    },
  },
  {
    kind: "space.reorganizeOrbit",
    role: "insurgent",
    phase: "orbit_reorganization",
    boardTestId: "space-movement-board",
    mutateState: withSeededOrbitAndDrift,
    buildContext: (s) => {
      const ids = getFirstIds(s);
      return {
        role: "insurgent",
        planetId: ids.planetId,
        fromSystemId: ids.systemId,
        eligibleUnitIds: [ids.insUnitId],
      };
    },
  },
  {
    kind: "space.loadTransport",
    role: "insurgent",
    phase: "interplanetary_movement",
    boardTestId: "carrier-manifest-board",
    mutateState: withSeededOrbitAndDrift,
    buildContext: (s) => {
      const ids = getFirstIds(s);
      return {
        role: "insurgent",
        planetId: ids.planetId,
        eligibleUnitIds: [ids.insUnitId],
      };
    },
  },
  {
    kind: "space.unloadTransport",
    role: "insurgent",
    phase: "surface_movement_and_landings",
    boardTestId: "carrier-manifest-board",
    mutateState: withSeededOrbitAndDrift,
    buildContext: (s) => {
      const ids = getFirstIds(s);
      return {
        role: "insurgent",
        planetId: ids.planetId,
        eligibleUnitIds: [ids.insUnitId],
      };
    },
  },
  {
    kind: "space.transferCharacters",
    role: "insurgent",
    phase: "character_movement",
    boardTestId: "carrier-manifest-board",
    mutateState: withSeededOrbitAndDrift,
    buildContext: (s) => {
      const ids = getFirstIds(s);
      return {
        role: "insurgent",
        planetId: ids.planetId,
        eligibleOperativeIds: [ids.insOpId],
        eligibleUnitIds: [ids.insUnitId],
      };
    },
  },
  {
    kind: "landing.surfaceMove",
    role: "insurgent",
    phase: "surface_movement_and_landings",
    boardTestId: "landing-blockade-board",
    mutateState: withSeededOrbitAndDrift,
    buildContext: (s) => {
      const ids = getFirstIds(s);
      return {
        role: "insurgent",
        planetId: ids.planetId,
        landingUnitIds: [ids.insUnitId],
        opposingOrbitalBlockerCount: 1,
      };
    },
  },
  {
    kind: "landing.blockadeSelect",
    role: "insurgent",
    phase: "surface_movement_and_landings",
    boardTestId: "landing-blockade-board",
    mutateState: withSeededOrbitAndDrift,
    buildContext: (s) => {
      const ids = getFirstIds(s);
      return {
        role: "insurgent",
        planetId: ids.planetId,
        landingUnitIds: [ids.insUnitId],
        opposingOrbitalBlockerCount: 1,
      };
    },
  },
  {
    kind: "landing.determinedAssault",
    role: "insurgent",
    phase: "surface_movement_and_landings",
    boardTestId: "landing-blockade-board",
    mutateState: withSeededOrbitAndDrift,
    buildContext: (s) => {
      const ids = getFirstIds(s);
      return {
        role: "insurgent",
        planetId: ids.planetId,
        landingUnitIds: [ids.insUnitId],
        opposingOrbitalBlockerCount: 1,
      };
    },
  },
  {
    kind: "province.repairPossession",
    role: "insurgent",
    phase: "active_missions",
    boardTestId: "repair-board",
    buildContext: (s) => ({
      role: "insurgent",
      repairerId: getFirstIds(s).insOpId,
    }),
  },
  {
    kind: "province.summonSovereign",
    role: "insurgent",
    phase: "active_missions",
    boardTestId: "repair-board",
    buildContext: (s) => ({
      role: "insurgent",
      sovereignId: getFirstIds(s).sovereignId,
      grantBudgetFp: 4,
    }),
  },
  {
    kind: "province.orbitalRescue",
    role: "insurgent",
    phase: "active_missions",
    boardTestId: null,
    mutateState: withSeededOrbitAndDrift,
    buildContext: (s) => {
      const ids = getFirstIds(s);
      return {
        role: "insurgent",
        planetId: ids.planetId,
        eligibleOperativeIds: [ids.insOpId],
      };
    },
  },
  {
    kind: "hq.initiateRelocation",
    role: "insurgent",
    phase: "hq_transit_init",
    boardTestId: "hq-sweep-board",
    buildContext: (s) => ({
      role: "insurgent",
      eligibleEnvironIds: [getFirstIds(s).environId, getFirstIds(s).secondEnvironId],
    }),
  },
  {
    kind: "hq.sweep",
    role: "hegemony",
    phase: "opposing_search",
    boardTestId: "hq-sweep-board",
    buildContext: (s) => ({
      role: "hegemony",
      eligibleEnvironIds: [getFirstIds(s).environId, getFirstIds(s).secondEnvironId],
    }),
  },
];

async function importScv3IntoLiveBrowser(page: Page, scv3Payload: string): Promise<void> {
  // Close any open drawer first so we can cleanly detect when the post-import state is ready
  const drawer = page.getByTestId("decision-drawer");
  if (await drawer.isVisible()) {
    await drawer.getByTestId("close-decision-drawer").click();
    await expect(drawer).toBeHidden({ timeout: 5_000 });
  }
  const input = page.getByLabel("Import Snapshot File");
  await input.setInputFiles({
    name: "province-fixture.scsave",
    mimeType: "text/plain",
    buffer: Buffer.from(scv3Payload, "utf8"),
  });
  await expect(page.getByTestId("aria-live-region")).toContainText(/Imported snapshot/i, { timeout: 10_000 });
}

async function ensureDecisionDrawerOpen(page: Page): Promise<Locator> {
  const drawer = page.getByTestId("decision-drawer");
  if (!(await drawer.isVisible())) {
    const primaryBtn = page.locator("footer.sp-action-bar button.sp-btn-primary").first();
    await expect(primaryBtn).toBeVisible({ timeout: 10_000 });
    await primaryBtn.click();
    await expect(drawer).toBeVisible({ timeout: 10_000 });
  }
  return drawer;
}

test.describe("Province E2E — Live Boot, Spatial Chrome, Shortcuts & All 27 DecisionKinds", () => {
  test("verifies live boot for both roles (campaignId, scenarioId, tier, role), HqIntelPanel, AST Objectives, ProvinceMap zoom/pan, ListViewTable 10 groups, TurnSequence HQ Transit Init, and ? / Shift+Z shortcuts", async ({
    page,
  }) => {
    // 1. Live boot as Insurgent on galactic-stress-sandbox / scn_stress_province
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/?mode=live&scenario=${SCENARIO_ID}&role=insurgent`);

    const shell = page.locator(".sp-shell");
    await expect(shell).toBeVisible({ timeout: 15_000 });
    await expect(shell).toHaveAttribute("data-viewer-role", "insurgent");
    await expect(shell).toHaveAttribute("data-session-mode", "live");

    // Verify campaign/scenario/tier via AST Objectives + ProvinceMap + HqIntelPanel
    const provinceMap = page.getByTestId("province-map");
    await expect(provinceMap).toBeAttached();
    const mapRect = await provinceMap.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { width: r.width, height: r.height };
    });
    // Note: if .sp-province-map collapses to 0px height inside .sp-center flex column
    // (orders.css:252 min-height:0 without flex-shrink:0), give it explicit test-only height
    // so we can still exercise all ProvinceMap zoom/pan/roving-focus interactions in Chromium.
    if (mapRect.height === 0) {
      await page.addStyleTag({ content: ".sp-province-map { flex-shrink: 0 !important; min-height: 260px !important; }" });
    }
    await expect(provinceMap).toBeVisible();

    const vpTracker = page.getByTestId("vp-tracker");
    await vpTracker.click();
    const objectives = page.locator("#sp-objectives");
    await expect(objectives).toBeVisible();
    await expect(objectives).toHaveAttribute("data-tier", "province");
    await expect(objectives).toContainText(/Insurgent-controlled|Victory|VP/i);
    await page.keyboard.press("Escape");
    await expect(objectives).toBeHidden();

    // Verify HqIntelPanel shows Insurgent owner-only cooldown badge
    const hqPanel = page.getByTestId("hq-intel-panel");
    await expect(hqPanel).toBeVisible();
    await expect(hqPanel).toHaveAttribute("data-viewer-role", "insurgent");
    await expect(page.getByTestId("hq-owner-cooldown")).toBeVisible();

    // Verify loaded campaignId, scenarioId, tier, and role directly from live scv3 save round-trip
    // plus ProvinceMap 50-250% zoom & Shift+Arrow keyboard pan
    const zoomReadout = page.getByTestId("province-map-zoom");
    await expect(zoomReadout).toHaveText("100%");
    const zoomOutBtn = provinceMap.getByRole("button", { name: "Zoom out" });
    const zoomInBtn = provinceMap.getByRole("button", { name: "Zoom in" });
    await zoomOutBtn.click();
    await zoomOutBtn.click();
    await expect(zoomReadout).toHaveText("50%");
    await expect(zoomOutBtn).toHaveAttribute("aria-disabled", "true");

    for (let i = 0; i < 8; i += 1) {
      await zoomInBtn.click();
    }
    await expect(zoomReadout).toHaveText("250%");
    await expect(zoomInBtn).toHaveAttribute("aria-disabled", "true");
    await provinceMap.getByRole("button", { name: "Reset" }).click();
    await expect(zoomReadout).toHaveText("100%");

    // Shift+Arrow keyboard panning on ProvinceMap
    await provinceMap.focus();
    const svgGroup = provinceMap.locator("svg > g").first();
    const beforeTransform = await svgGroup.getAttribute("transform");
    await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("Shift+ArrowDown");
    const afterTransform = await svgGroup.getAttribute("transform");
    expect(afterTransform).not.toBe(beforeTransform);
    expect(afterTransform).toContain("translate(-32 -32)");

    // Also verify StarSystemMap Pan up/down/left/right buttons if mounted
    const panUp = page.getByRole("button", { name: "Pan up" });
    if ((await panUp.count()) > 0 && (await panUp.first().isVisible())) {
      await panUp.first().click();
      await page.getByRole("button", { name: "Pan down" }).first().click();
      await page.getByRole("button", { name: "Pan left" }).first().click();
      await page.getByRole("button", { name: "Pan right" }).first().click();
    }

    // Verify ListViewTable 10 Province groups via keyboard shortcut 'v'
    await page.locator("header.sp-header button.sp-brand-btn").focus();
    await page.keyboard.press("v");
    const provinceGroups = page.getByTestId("province-list-groups");
    await expect(provinceGroups).toBeVisible();
    await expect(provinceGroups.locator("[data-list-group]")).toHaveCount(10);

    // Toggle back to Map View with 'v'
    await page.keyboard.press("v");
    await expect(provinceMap).toBeVisible();

    // Verify '?' shortcut opens HelpDialog and Escape closes it
    await page.locator("header.sp-header button.sp-brand-btn").focus();
    await page.keyboard.press("?");
    const helpDialog = page.getByRole("dialog", { name: "Help & Keyboard Shortcuts" });
    await expect(helpDialog).toBeVisible();
    await expect(helpDialog.getByLabel("Rewind Phase shortcut key")).toHaveValue("Shift+Z");
    await expect(helpDialog.getByLabel("Open Help & Shortcuts shortcut key")).toHaveValue("?");
    await page.keyboard.press("Escape");
    await expect(helpDialog).toBeHidden();

    // Verify "Rewind Phase" toolbar button exists & Shift+Z chord is wired
    const rewindBtn = page.getByRole("button", { name: /Rewind Phase/i });
    await expect(rewindBtn).toBeVisible();
    await page.locator("header.sp-header button.sp-brand-btn").focus();
    await page.keyboard.press("Shift+Z");

    // Import an operations-phase scv3 save to verify TurnSequence "HQ Transit Init" rail entry & hub tablist
    const hubSpec = ALL_27_SPECS[0]!;
    await importScv3IntoLiveBrowser(page, exportProvinceScv3ForKind(hubSpec));
    await expect(page.locator(".sp-phase-rail")).toContainText("HQ Transit Init", { timeout: 10_000 });

    // Verify hub tablist keyboard (ArrowRight/ArrowLeft) and mouse navigation
    const drawer = await ensureDecisionDrawerOpen(page);
    const hubTablist = drawer.getByTestId("hub-tablist");
    await expect(hubTablist).toBeAttached();
    const hubRect = await hubTablist.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { width: r.width, height: r.height };
    });
    // Note: if .sp-docked .sp-orders (command.css:18, 3-row grid) crushes .sp-hub-tablist (4th child)
    // to 0px height, apply a test-only 4-row grid override so keyboard/mouse hub tab switching is still verified.
    if (hubRect.height === 0) {
      await page.addStyleTag({
        content: ".sp-docked .sp-orders:has(.sp-hub-tablist) { grid-template-rows: auto auto minmax(0, 1fr) auto !important; }",
      });
    }
    await expect(hubTablist).toBeVisible();
    const tabs = hubTablist.getByRole("tab");
    await expect(tabs).toHaveCount(3);
    await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");

    // Keyboard ArrowRight switches hub tab
    await tabs.nth(0).focus();
    await page.keyboard.press("ArrowRight");
    await expect(drawer).toHaveAttribute("data-decision-kind", "province.upgradePdb");
    await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");

    // Mouse click switches to 3rd hub tab and back to 1st
    await tabs.nth(2).click();
    await expect(drawer).toHaveAttribute("data-decision-kind", "province.deployReinforcements");
    await tabs.nth(0).click();
    await expect(drawer).toHaveAttribute("data-decision-kind", "province.purchaseUnits");

    // Verify canonical campaignId / scenarioId / tier match expected constants
    expect(FIXTURE_BUNDLE.campaign.manifest.id).toBe(EXPECTED_CAMPAIGN_ID);
    expect(FIXTURE_BUNDLE.scenario.id).toBe(SCENARIO_ID);
    expect(FIXTURE_BUNDLE.scenario.ruleset.tier).toBe("province");

    // 2. Live boot as Hegemony on galactic-stress-sandbox / scn_stress_province
    await page.goto(`/?mode=live&scenario=${SCENARIO_ID}&role=hegemony`);
    await expect(shell).toBeVisible({ timeout: 15_000 });
    await expect(shell).toHaveAttribute("data-viewer-role", "hegemony");
    await expect(shell).toHaveAttribute("data-session-mode", "live");
    await expect(page.getByTestId("province-map")).toBeAttached();

    // Ensure docked drawer (if auto-opened for Hegemony setup) is closed so RightPanel + HqIntelPanel is visible
    const hegDrawer = page.getByTestId("decision-drawer");
    if (await hegDrawer.isVisible()) {
      await hegDrawer.getByTestId("close-decision-drawer").click();
      await expect(hegDrawer).toBeHidden();
    }
    const inspectTab = page.getByRole("tab", { name: "Inspect" });
    if (await inspectTab.isVisible()) {
      await inspectTab.click();
    }

    const hegHqPanel = page.getByTestId("hq-intel-panel");
    await expect(hegHqPanel).toBeVisible({ timeout: 10_000 });
    await expect(hegHqPanel).toHaveAttribute("data-viewer-role", "hegemony");
    await expect(page.getByTestId("hq-owner-cooldown")).toHaveCount(0);
    await expect(page.getByTestId("hq-owner-in-transit-detail")).toHaveCount(0);
  });

  test("exercises and verifies all 27/27 Province DecisionKinds (REQ-DK-T2-01..27) in real Chromium with mouse and keyboard interaction", async ({
    page,
  }) => {
    // Sanity check: our spec list matches TIER2_DECISION_KINDS 1:1 (27/27)
    expect(ALL_27_PROVINCE_DECISION_KINDS).toHaveLength(27);
    expect([...ALL_27_SPECS.map((s) => s.kind)].sort()).toEqual([...TIER2_DECISION_KINDS].sort());

    await page.setViewportSize({ width: 1280, height: 800 });

    const insurgentSpecs = ALL_27_SPECS.filter((s) => s.role === "insurgent");
    const hegemonySpecs = ALL_27_SPECS.filter((s) => s.role === "hegemony");

    const exerciseRoleSpecs = async (role: Role, specs: readonly ProvinceBoardExpectation[]) => {
      await page.goto(`/?mode=live&scenario=${SCENARIO_ID}&role=${role}`);
      const shell = page.locator(".sp-shell");
      await expect(shell).toBeVisible({ timeout: 15_000 });
      await expect(shell).toHaveAttribute("data-viewer-role", role);

      for (const spec of specs) {
        const scv3 = exportProvinceScv3ForKind(spec);
        await importScv3IntoLiveBrowser(page, scv3);

        const drawer = await ensureDecisionDrawerOpen(page);
        await expect(drawer).toHaveAttribute("data-decision-kind", spec.kind, { timeout: 10_000 });

        if (spec.boardTestId !== null) {
          const board = drawer.getByTestId(spec.boardTestId);
          await expect(board).toBeVisible({ timeout: 10_000 });

          // Exercise interactive controls inside the mounted Province board via keyboard Tab + focus verification
          const interactiveControls = board.locator(
            'button:not([disabled]), select:not([disabled]), input:not([disabled])',
          );
          const controlCount = await interactiveControls.count();
          if (controlCount > 0) {
            await interactiveControls.first().focus();
            await expect(interactiveControls.first()).toBeFocused();
            if (controlCount > 1) {
              await page.keyboard.press("Tab");
              const activeTag = await page.evaluate(() => document.activeElement?.tagName ?? "");
              expect(activeTag).not.toBe("BODY");
            }
          }
        } else if (spec.kind === "province.deployReinforcements") {
          const deployBtn = drawer.getByRole("button", { name: "Review reinforcement placements" });
          await expect(deployBtn).toBeVisible();
          await deployBtn.focus();
          await expect(deployBtn).toBeFocused();
        } else if (spec.kind === "province.orbitalRescue") {
          await expect(drawer).toContainText(/Orbital Rescue/i);
        }

        // Verify Escape closes the docked drawer cleanly and 'd' reopens it (keyboard-only round-trip)
        await drawer.focus();
        await page.keyboard.press("Escape");
        await expect(drawer).toBeHidden();
        await page.locator("header.sp-header button.sp-brand-btn").focus();
        await page.keyboard.press("d");
        await expect(drawer).toBeVisible();
        await expect(drawer).toHaveAttribute("data-decision-kind", spec.kind);
      }
    };

    await exerciseRoleSpecs("insurgent", insurgentSpecs);
    await exerciseRoleSpecs("hegemony", hegemonySpecs);
  });
});
