/**
 * Role-symmetric Star System AI difficulty tiers & doctrine personality presets.
 * Pure simulation-isolated module (zero campaign IDs, lore, DOM, or host imports).
 */

import type { AiPersonalityPreset } from "../core/campaign.js";
import type { Role } from "../core/ids.js";
import {
  HEGEMONY_WEIGHT_PROFILE,
  INSURGENT_WEIGHT_PROFILE,
  StarSystemHeuristicAgent,
  type HeuristicWeightProfile,
} from "./heuristic-agent.js";
import {
  ProvinceHeuristicAgentV2,
  type ProvinceForwardModelHooks,
} from "./province-agent.js";
import { DEFAULT_WORK_BUDGETS, type AiProfileConfig } from "./v2/types.js";

export type AiDifficulty = "novice" | "standard" | "veteran" | "expert";

export type AiPersonality = AiPersonalityPreset | "balanced";

export interface AiDifficultyMeta {
  readonly id: AiDifficulty;
  readonly label: string;
  readonly shortHint: string;
  readonly description: string;
}

export interface AiPersonalityMeta {
  readonly id: AiPersonality;
  readonly role: Role | "any";
  readonly label: string;
  readonly description: string;
}

export const AI_DIFFICULTY_META: readonly AiDifficultyMeta[] = [
  {
    id: "novice",
    label: "Novice",
    shortHint: "Forgiving, ideal for learning",
    description:
      "Damped tactical evaluation with frequent exploratory decisions so new commanders can learn missions, searches, and uprisings safely.",
  },
  {
    id: "standard",
    label: "Standard",
    shortHint: "Balanced tactical challenge",
    description:
      "Sound 1-ply positional heuristics with light unpredictability across movement, combat, and mission assignments.",
  },
  {
    id: "veteran",
    label: "Veteran",
    shortHint: "Sharp, punishing opponent",
    description:
      "High-precision odds evaluation prioritizing key loyalty thresholds, defensive control, and surgical operative hunts.",
  },
  {
    id: "expert",
    label: "Expert",
    shortHint: "Zero-noise optimal play",
    description:
      "Deterministic maximum-value evaluation with zero hesitation noise and aggressive exploitation of tactical openings.",
  },
];

export const AI_PERSONALITY_META: readonly AiPersonalityMeta[] = [
  {
    id: "balanced",
    role: "any",
    label: "Balanced Doctrine",
    description: "Follows standard strategic priorities across politics, security, and missions.",
  },
  {
    id: "iron_garrison",
    role: "hegemony",
    label: "Iron Garrison",
    description: "Fortifies planetary defense bases, holds choke points, and prioritizes overwhelming military advantage.",
  },
  {
    id: "hunter_killer",
    role: "hegemony",
    label: "Hunter-Killer",
    description: "Relentlessly hunts detected operatives with searches, ambush squads, and capture-focused engagements.",
  },
  {
    id: "political_technocrat",
    role: "hegemony",
    label: "Political Technocrat",
    description: "Focuses on counter-propaganda, stopping rebellions, loyalty recovery, and sweeping insurgent camps.",
  },
  {
    id: "shadow_cell",
    role: "insurgent",
    label: "Shadow Cell",
    description: "Prioritizes stealth, detection avoidance, healing wounded operatives, and surgical banking.",
  },
  {
    id: "mass_uprising",
    role: "insurgent",
    label: "Mass Uprising",
    description: "Pushes diplomacy, coups, and rebellions aggressively to flip planetary control across the system.",
  },
  {
    id: "strike_vanguard",
    role: "insurgent",
    label: "Strike Vanguard",
    description: "Favors sabotage, military pressure, captures, and opportunistic direct confrontations.",
  },
];

export interface CreateStarSystemAiAgentOptions {
  readonly id?: string;
  readonly role: Role;
  readonly seed: string | number;
  readonly difficulty?: AiDifficulty;
  readonly personality?: AiPersonality;
}

function scaleWeights(
  base: HeuristicWeightProfile,
  scale: number,
  overrides: Partial<HeuristicWeightProfile> = {},
): HeuristicWeightProfile {
  const missionValue: Partial<Record<keyof typeof base.missionValue, number>> = {};
  for (const [code, val] of Object.entries(base.missionValue)) {
    if (typeof val === "number") {
      missionValue[code as keyof typeof base.missionValue] = Math.round(val * scale * 100) / 100;
    }
  }
  return {
    missionValue: { ...missionValue, ...overrides.missionValue },
    rebellionBonus: overrides.rebellionBonus ?? base.rebellionBonus * scale,
    stopRebellionBonus: overrides.stopRebellionBonus ?? base.stopRebellionBonus * scale,
    baseControlWeight: overrides.baseControlWeight ?? base.baseControlWeight * scale,
    militaryAdvantageWeight: overrides.militaryAdvantageWeight ?? base.militaryAdvantageWeight * scale,
    operativePreservationWeight:
      overrides.operativePreservationWeight ?? base.operativePreservationWeight * scale,
    detectionRiskPenalty: overrides.detectionRiskPenalty ?? base.detectionRiskPenalty * scale,
    searchSuccessWeight: overrides.searchSuccessWeight ?? base.searchSuccessWeight * scale,
    captureBonus: overrides.captureBonus ?? base.captureBonus * scale,
    healWeight: overrides.healWeight ?? base.healWeight * scale,
    campSweepWeight: overrides.campSweepWeight ?? base.campSweepWeight * scale,
    bankSafetyBias: overrides.bankSafetyBias ?? base.bankSafetyBias * scale,
  };
}

function applyPersonality(
  base: HeuristicWeightProfile,
  personality: AiPersonality,
): HeuristicWeightProfile {
  switch (personality) {
    case "iron_garrison":
      return {
        ...base,
        baseControlWeight: base.baseControlWeight * 1.45,
        militaryAdvantageWeight: base.militaryAdvantageWeight * 1.4,
        campSweepWeight: base.campSweepWeight * 1.25,
        searchSuccessWeight: base.searchSuccessWeight * 0.9,
      };
    case "hunter_killer":
      return {
        ...base,
        searchSuccessWeight: base.searchSuccessWeight * 1.55,
        captureBonus: base.captureBonus * 1.5,
        missionValue: { ...base.missionValue, A: (base.missionValue.A ?? 12) * 1.45 },
        detectionRiskPenalty: base.detectionRiskPenalty * 0.75,
      };
    case "political_technocrat":
      return {
        ...base,
        stopRebellionBonus: base.stopRebellionBonus * 1.35,
        campSweepWeight: base.campSweepWeight * 1.4,
        missionValue: {
          ...base.missionValue,
          R: (base.missionValue.R ?? 28) * 1.3,
          D: (base.missionValue.D ?? 18) * 1.35,
          C: (base.missionValue.C ?? 14) * 1.3,
        },
      };
    case "shadow_cell":
      return {
        ...base,
        detectionRiskPenalty: base.detectionRiskPenalty * 1.6,
        operativePreservationWeight: base.operativePreservationWeight * 1.45,
        healWeight: base.healWeight * 1.4,
        bankSafetyBias: base.bankSafetyBias * 1.4,
      };
    case "mass_uprising":
      return {
        ...base,
        rebellionBonus: base.rebellionBonus * 1.4,
        missionValue: {
          ...base.missionValue,
          R: (base.missionValue.R ?? 30) * 1.35,
          D: (base.missionValue.D ?? 20) * 1.35,
          C: (base.missionValue.C ?? 16) * 1.35,
        },
        detectionRiskPenalty: base.detectionRiskPenalty * 0.85,
      };
    case "strike_vanguard":
      return {
        ...base,
        militaryAdvantageWeight: base.militaryAdvantageWeight * 1.45,
        captureBonus: base.captureBonus * 1.4,
        missionValue: {
          ...base.missionValue,
          S: (base.missionValue.S ?? 12) * 1.5,
          A: (base.missionValue.A ?? 10) * 1.4,
          T: (base.missionValue.T ?? 10) * 1.4,
        },
      };
    case "balanced":
    default:
      return base;
  }
}

export function createStarSystemAiAgent(
  options: CreateStarSystemAiAgentOptions,
): StarSystemHeuristicAgent {
  const difficulty: AiDifficulty = options.difficulty ?? "standard";
  const personality: AiPersonality = options.personality ?? "balanced";
  const roleBase =
    options.role === "insurgent" ? INSURGENT_WEIGHT_PROFILE : HEGEMONY_WEIGHT_PROFILE;

  let scale = 1.0;
  let tieBreakNoise = 1.5;
  switch (difficulty) {
    case "novice":
      scale = 0.55;
      tieBreakNoise = 14;
      break;
    case "standard":
      scale = 1.0;
      tieBreakNoise = 1.5;
      break;
    case "veteran":
      scale = 1.15;
      tieBreakNoise = 0.15;
      break;
    case "expert":
      scale = 1.25;
      tieBreakNoise = 0;
      break;
  }

  const weights = applyPersonality(scaleWeights(roleBase, scale), personality);

  return new StarSystemHeuristicAgent({
    id: options.id ?? `heuristic_${options.role}_${difficulty}_${personality}`,
    role: options.role,
    seed: options.seed,
    weights,
    tieBreakNoise,
  });
}

export interface CreateProvinceAiAgentOptions {
  readonly id?: string;
  readonly role: Role;
  readonly agentSeed?: string;
  readonly difficulty?: AiDifficulty;
  readonly personality?: AiPersonality;
  readonly maxEnumerateCandidates?: number;
  readonly forwardModel?: ProvinceForwardModelHooks;
}

export const PROVINCE_AI_DIFFICULTY_REGISTRY: Readonly<Record<AiDifficulty, AiDifficultyMeta>> = {
  novice: AI_DIFFICULTY_META[0]!,
  standard: AI_DIFFICULTY_META[1]!,
  veteran: AI_DIFFICULTY_META[2]!,
  expert: AI_DIFFICULTY_META[3]!,
};

export const PROVINCE_AI_PERSONALITY_REGISTRY: Readonly<Record<AiPersonality, AiPersonalityMeta>> = {
  balanced: AI_PERSONALITY_META[0]!,
  iron_garrison: AI_PERSONALITY_META[1]!,
  hunter_killer: AI_PERSONALITY_META[2]!,
  political_technocrat: AI_PERSONALITY_META[3]!,
  shadow_cell: AI_PERSONALITY_META[4]!,
  mass_uprising: AI_PERSONALITY_META[5]!,
  strike_vanguard: AI_PERSONALITY_META[6]!,
};

export function resolveProvinceAiProfileConfig(
  difficulty: AiDifficulty = "standard",
  personality: AiPersonality = "balanced",
): AiProfileConfig {
  return {
    difficulty,
    budget: DEFAULT_WORK_BUDGETS[difficulty],
    params: { personality },
  };
}

export function createProvinceAiAgent(
  options: CreateProvinceAiAgentOptions,
): ProvinceHeuristicAgentV2 {
  const difficulty: AiDifficulty = options.difficulty ?? "standard";
  const personality: AiPersonality = options.personality ?? "balanced";
  return new ProvinceHeuristicAgentV2({
    ...(options.id !== undefined ? { id: options.id } : {}),
    role: options.role,
    difficulty,
    personality,
    ...(options.agentSeed !== undefined ? { agentSeed: options.agentSeed } : {}),
    ...(options.maxEnumerateCandidates !== undefined
      ? { maxEnumerateCandidates: options.maxEnumerateCandidates }
      : {}),
    ...(options.forwardModel !== undefined ? { forwardModel: options.forwardModel } : {}),
  });
}
