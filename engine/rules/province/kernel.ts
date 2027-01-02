import { computeActualController } from "../../core/projection/board.js";
import { evaluateVictoryConditionAst, scoreVictoryConditionAst, type VictorySnapshot } from "./victory.js";
import { TIER2_FRAME_KINDS, type Tier2FrameKind } from "../../core/frames.js";
import { composeRulesKernel } from "../compose.js";
import type { DomainModule, FrameHandler, RuleContext, RulesKernel } from "../contracts.js";
import { createIntentKernel } from "../legal/index.js";
import { ws3bDomainModule } from "../missions/module.js";
import { ws3aDomainModule } from "../politics/module.js";
import { provincePhaseDriver } from "./phase-driver.js";

const pendingHandler: FrameHandler<Tier2FrameKind> = (state) => ({
  state,
  step: { kind: "fault", code: "UNREGISTERED_FRAME_HANDLER" },
});

const provinceModule: DomainModule = {
  id: "province",
  handlers: Object.fromEntries(TIER2_FRAME_KINDS.map((kind) => [kind, pendingHandler])),
  profiles: {},
  modifiers: [],
  intentValidators: {},
};

export function composeProvinceKernel(context: RuleContext): RulesKernel {
  const kernel = composeRulesKernel(
    [{ ...ws3aDomainModule, phaseDriver: provincePhaseDriver }, ws3bDomainModule, provinceModule],
    context,
    createIntentKernel(),
    { tier: "province" },
  );
  return {
    ...kernel,
    evaluateProvinceVictory(state) {
      const board = state.board;
      const scenario = context.campaign.scenarios.find(s => s.id === state.scenarioId);
      const ast = scenario?.victoryConditionAst;
      if (!board?.province || !scenario || !ast) return null;
      const { province } = board;
      const operatives = Object.values(board.operatives);
      const captured = { insurgent: 0, hegemony: 0 };
      for (const op of operatives) if (op.lane === "prisoner") captured[op.role]++;
      const galaxy = context.campaign.galaxy;
      const snapshot: VictorySnapshot = {
        clock: province.clock, operatives,
        units: Object.values(board.units),
        planets: Object.values(board.planets).map(p => {
          const def = galaxy.systems.flatMap(s => s.planets).find(x => x.id === p.id);
          const initial = scenario.planetOverrides?.[p.id]?.loyalty ??
            (scenario.setupMode === "early_uprising" ? def?.earlyStart : def?.lateStart);
          return {
            planetId: p.id, controlState: p.controlState, loyalty: p.loyalty,
            actualController: computeActualController(p, board.units, context.ruleset.config),
            ...(initial !== undefined && { initialLoyalty: initial }),
            isCentralSeat: def?.isCentralGovernmentSeat ?? false,
            isFirstProvinceCapital: galaxy.provinces?.[0]?.capitalPlanetId === p.id,
            isProvincialCapital: def?.isProvincialCapital ?? galaxy.provinces?.some(x => x.capitalPlanetId === p.id) ?? false,
            isStarFaringHomeworld: Object.values(galaxy.populationHomeworlds ?? {}).some(ids => ids.includes(p.id)),
          };
        }),
        ...(province.hq && "hqRevealed" in province.hq && { hq: province.hq }),
        ...(board.retiredSubstituteCountByRole && { retiredSubstituteCountByRole: board.retiredSubstituteCountByRole }),
        ...(province.intelMissionVpByRole && { intelMissionVpByRole: province.intelMissionVpByRole }),
      };
      const scores = evaluateVictoryConditionAst(snapshot, ast, "immediate")?.finalVp ??
        scoreVictoryConditionAst(snapshot, ast);
      const contributions = { worlds: 0, captives: 0, losses: 0, intelligence: 0 };
      const end = ast.endOfGameScoring;
      if (end) for (const schedule of end.schedules) {
        const bucket = schedule.metric === "operatives_captured" ? "captives" :
          schedule.metric === "operatives_eliminated" ? "losses" :
          schedule.metric === "intel_mission_vp_capped" ? "intelligence" : "worlds";
        contributions[bucket] += Number(scoreVictoryConditionAst(snapshot, {
          ...ast, endOfGameScoring: { ...end, schedules: [schedule] },
        }).insurgent);
      }
      return {
        insurgentVp: Number(scores.insurgent),
        vpThreshold: ast.endOfGameScoring?.deadlineScoreThreshold?.minScore ?? ast.runningTerritorialSchedule?.threshold ?? 0,
        terminalCapturedCountsByRole: captured,
        terminalScoreContributions: contributions,
      };
    },
  };
}
