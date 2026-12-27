/**
 * `fixed_baseline` Hidden HQ profile & Tier 3 permanent HQ destruction rule
 * (`docs/RULES_SPEC_T3.md` §3).
 *
 * Key normative invariants:
 * - Secret pre-deployment placement excluding forbidden systems, population homeworlds,
 *   and secret-bearing planets.
 * - Automatic host-sampled (never a Hegemony picker) elimination of 2 distinct non-HQ
 *   eligible candidate planets per Hegemony HQ intel gain as immutable timestamped facts.
 * - After 8 intel gains (16 exclusions), the 9th intel gain forces mandatory HQ disclosure.
 * - Ordinary unsuccessful operative searches never eliminate HQ candidates.
 * - Self-disclosure: deploying resource-track units at HQ or upgrading HQ PDB level
 *   reveals HQ; restoring a `down` PDB at HQ does NOT reveal HQ.
 * - Permanent Tier 3 HQ Destruction Rule (both `fixed_baseline` and `relocatable_extension`):
 *   wipes Insurgent stored resources to 0, cancels active relocation transit, and permanently
 *   prohibits Resource Track unit purchases (including HQ-only elites) while preserving
 *   local uprising militia spawns.
 */

import type { EnvironId, PlanetId } from "../../core/ids.js";
import { nextInt } from "../../core/rng.js";
import { appendPresentationBeat, makePatch } from "./beats.js";
import type {
  GalacticState,
  GalacticStepResult,
  GalacticValidationResult,
  HqExclusionFact,
} from "./types.js";

export const FIXED_BASELINE_EXCLUSIONS_PER_INTEL_GAIN = 2;
export const FIXED_BASELINE_DISCLOSURE_INTEL_GAIN_THRESHOLD = 9;

export type HqSelfDisclosureTrigger =
  | "resource_track_deploy"
  | "pdb_level_upgrade"
  | "pdb_restore_down"
  | "combat_discovery";

/**
 * Checks whether a planet is eligible to host the Insurgent Hidden HQ during setup
 * or as a non-HQ candidate for automatic exclusions.
 * Excludes: forbidden systems, population homeworlds, secret-bearing planets, destroyed planets.
 */
export function isPlanetHqEligible(state: GalacticState, planetId: PlanetId): boolean {
  const planet = Object.hasOwn(state.planets, planetId)
    ? state.planets[planetId]
    : undefined;
  if (planet === undefined || planet.politicalState === "destroyed") {
    return false;
  }
  const system = Object.hasOwn(state.systems, planet.systemId)
    ? state.systems[planet.systemId]
    : undefined;
  if (system === undefined || system.hqForbidden) {
    return false;
  }
  if (state.populationHomeworldPlanetIds.includes(planetId)) {
    return false;
  }
  const placedSecret = Object.hasOwn(state.planetarySecrets, planetId)
    ? state.planetarySecrets[planetId]
    : undefined;
  if (placedSecret !== undefined && !placedSecret.permanentlyRemoved) {
    return false;
  }
  return planet.environIds.some((eid) => {
    const env = Object.hasOwn(state.environs, eid) ? state.environs[eid] : undefined;
    return env !== undefined && env.isHqEligible && !env.devastated;
  });
}

export function validateFixedBaselineHqSelection(
  state: GalacticState,
  environId: EnvironId,
): GalacticValidationResult {
  if (state.hq.mode === "disabled") {
    return { valid: false, reason: "Hidden HQ is disabled in this ruleset." };
  }
  if (state.setupStage !== "setup_select_hq") {
    return {
      valid: false,
      reason: "HQ selection must occur during setup strictly before opposing deployment.",
    };
  }
  const environ = Object.hasOwn(state.environs, environId)
    ? state.environs[environId]
    : undefined;
  if (environ === undefined) {
    return { valid: false, reason: `Unknown environ "${environId}".` };
  }
  if (!environ.isHqEligible || environ.devastated) {
    return { valid: false, reason: `Environ "${environId}" is not HQ-eligible or is devastated.` };
  }
  if (!isPlanetHqEligible(state, environ.planetId)) {
    return {
      valid: false,
      reason: `Planet "${environ.planetId}" is not HQ-eligible (forbidden system, population homeworld, or secret-bearing).`,
    };
  }
  return { valid: true };
}

/**
 * Hook for `hq.setupSelect` during Stage 3 of Galactic Setup (strictly before deployment).
 */
export function selectFixedBaselineHq(
  state: GalacticState,
  environId: EnvironId,
): GalacticStepResult {
  const validation = validateFixedBaselineHqSelection(state, environId);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }
  const environ = state.environs[environId]!;
  const nextState: GalacticState = {
    ...state,
    setupStage: "setup_deploy_hegemony",
    activeRole: "hegemony",
    hq: {
      ...state.hq,
      locationEnvironId: environ.id,
      locationPlanetId: environ.planetId,
      revealed: false,
      disclosedOnTurn: null,
    },
  };

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "hq.setup_selected",
    actorRole: "insurgent",
    procedureRoot: "galactic.setup",
    summary: "Insurgent secretly established Hidden HQ prior to force deployment.",
    detail: { hqMode: nextState.hq.mode },
  });

  return { state: withBeat, beats: [beat] };
}

/**
 * Computes remaining unexcluded non-HQ eligible candidate planets in deterministic key order.
 */
export function getRemainingHqCandidatePlanetIds(state: GalacticState): readonly PlanetId[] {
  const alreadyExcluded = new Set<PlanetId>(
    state.hq.excludedPlanetFacts.map((fact) => fact.planetId),
  );
  return Object.keys(state.planets)
    .filter(
      (planetId) =>
        planetId !== state.hq.locationPlanetId &&
        !alreadyExcluded.has(planetId) &&
        isPlanetHqEligible(state, planetId),
    )
    .sort();
}

/**
 * Host-automatic Hegemony HQ intelligence gain (`fixed_baseline`):
 * - Never opens an interactive Hegemony picker.
 * - Samples 2 distinct non-HQ eligible candidate planets via host RNG (`dice` stream)
 *   and records immutable timestamped facts.
 * - On the 9th intel gain (after 8 gains / 16 exclusions), forces mandatory HQ disclosure.
 */
export function applyHegemonyHqIntelGain(state: GalacticState): GalacticStepResult {
  if (state.hq.mode === "disabled") {
    return { state, beats: [] };
  }

  const nextIntelCount = state.hq.intelGainCount + 1;

  // 9th intel gain forces mandatory HQ disclosure in fixed_baseline.
  if (
    state.hq.mode === "fixed_baseline" &&
    nextIntelCount >= FIXED_BASELINE_DISCLOSURE_INTEL_GAIN_THRESHOLD
  ) {
    const alreadyRevealed = state.hq.revealed;
    const nextState: GalacticState = {
      ...state,
      hq: {
        ...state.hq,
        intelGainCount: nextIntelCount,
        revealed: true,
        disclosedOnTurn: alreadyRevealed ? state.hq.disclosedOnTurn : state.turn,
      },
    };

    const { state: withBeat, beat } = appendPresentationBeat(nextState, {
      kind: "hq.mandatory_disclosure",
      actorRole: "hegemony",
      procedureRoot: "galactic.hq_intel",
      summary: `Hegemony reached intel gain #${nextIntelCount}: Insurgent Hidden HQ forcibly disclosed.`,
      detail: {
        intelGainCount: nextIntelCount,
        hqPlanetId: nextState.hq.locationPlanetId,
        hqEnvironId: nextState.hq.locationEnvironId,
        disclosedOnTurn: nextState.hq.disclosedOnTurn,
      },
      patches:
        nextState.hq.locationPlanetId !== null
          ? [makePatch("hq_revealed", [nextState.hq.locationPlanetId])]
          : [],
    });

    return {
      state: withBeat,
      beats: [beat],
      detail: {
        intelGainCount: nextIntelCount,
        forcedDisclosure: true,
        excludedPlanetIds: [],
      },
    };
  }

  // Host-sampled automatic exclusion of up to 2 distinct non-HQ eligible candidate planets.
  const candidates = [...getRemainingHqCandidatePlanetIds(state)];
  const sampled: PlanetId[] = [];
  let rng = state.rng;

  const sampleCount = Math.min(FIXED_BASELINE_EXCLUSIONS_PER_INTEL_GAIN, candidates.length);
  for (let i = 0; i < sampleCount; i += 1) {
    const draw = nextInt(rng, 0, candidates.length - 1, "dice");
    rng = draw.next;
    const picked = candidates.splice(draw.value, 1)[0]!;
    sampled.push(picked);
  }

  const newFacts: HqExclusionFact[] = sampled.map((planetId) =>
    Object.freeze({
      planetId,
      recordedAtTurn: state.turn,
      recordedAtPlayerTurnOrdinal: state.playerTurnOrdinal,
      reason: "galactic_intel_gain" as const,
    }),
  );

  const nextState: GalacticState = {
    ...state,
    rng,
    hq: {
      ...state.hq,
      intelGainCount: nextIntelCount,
      excludedPlanetFacts: [...state.hq.excludedPlanetFacts, ...newFacts],
    },
  };

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "hq.automatic_exclusions",
    actorRole: "hegemony",
    procedureRoot: "galactic.hq_intel",
    summary: `Hegemony intel gain #${nextIntelCount} automatically excluded ${sampled.length} candidate planet(s).`,
    detail: {
      intelGainCount: nextIntelCount,
      excludedPlanetIds: sampled,
      totalExcludedCount: nextState.hq.excludedPlanetFacts.length,
    },
    patches: sampled.length > 0 ? [makePatch("hq_candidates_excluded", sampled)] : [],
  });

  return {
    state: withBeat,
    beats: [beat],
    detail: {
      intelGainCount: nextIntelCount,
      forcedDisclosure: false,
      excludedPlanetIds: sampled,
    },
  };
}

/**
 * Evaluates self-disclosure triggers at the HQ location:
 * - `resource_track_deploy` -> reveals HQ
 * - `pdb_level_upgrade` -> reveals HQ
 * - `pdb_restore_down` -> does NOT reveal HQ
 * - `combat_discovery` -> reveals HQ
 */
export function recordHqSelfDisclosure(
  state: GalacticState,
  trigger: HqSelfDisclosureTrigger,
): GalacticStepResult {
  if (state.hq.mode === "disabled" || state.hq.locationPlanetId === null) {
    return { state, beats: [] };
  }

  if (trigger === "pdb_restore_down") {
    return { state, beats: [], detail: { revealed: state.hq.revealed, trigger } };
  }

  if (state.hq.revealed) {
    return { state, beats: [], detail: { revealed: true, trigger } };
  }

  const nextState: GalacticState = {
    ...state,
    hq: {
      ...state.hq,
      revealed: true,
      disclosedOnTurn: state.turn,
    },
  };

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "hq.disclosed",
    actorRole: "insurgent",
    procedureRoot: "galactic.hq_disclosure",
    summary: `Insurgent Hidden HQ revealed via ${trigger}.`,
    detail: {
      trigger,
      hqPlanetId: nextState.hq.locationPlanetId,
      hqEnvironId: nextState.hq.locationEnvironId,
      disclosedOnTurn: state.turn,
    },
    patches: [makePatch("hq_revealed", [nextState.hq.locationPlanetId!])],
  });

  return { state: withBeat, beats: [beat], detail: { revealed: true, trigger } };
}

/**
 * Permanent Tier 3 HQ Destruction Rule (applies to BOTH `fixed_baseline` and `relocatable_extension`):
 * - Immediately wipes all stored Insurgent Resource Track points to 0.
 * - Cancels any active relocation transit.
 * - Permanently prohibits spending Insurgent Resource Track points on new units
 *   (including HQ-only elites) for the remainder of the match while preserving
 *   local uprising militia spawns.
 */
export function applyTier3HqDestruction(state: GalacticState): GalacticStepResult {
  const nextState: GalacticState = {
    ...state,
    resources: {
      ...state.resources,
      insurgent: 0,
    },
    hq: {
      ...state.hq,
      revealed: true,
      disclosedOnTurn: state.hq.disclosedOnTurn ?? state.turn,
      destroyed: true,
      resourcePurchasesPermanentlyProhibited: true,
      inTransitDestinationEnvironId: null,
      inTransitDestinationPlanetId: null,
      relocationDepartureDetected: false,
    },
  };

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "hq.destroyed_tier3",
    actorRole: "hegemony",
    procedureRoot: "galactic.hq_destruction",
    summary:
      "Insurgent HQ destroyed: stored Insurgent resources wiped to 0, transit cancelled, and Resource Track unit purchases permanently prohibited.",
    detail: {
      hqMode: nextState.hq.mode,
      previousInsurgentResources: state.resources.insurgent,
      resourcePurchasesPermanentlyProhibited: true,
      localUprisingMilitiaPreserved: true,
    },
    patches:
      nextState.hq.locationPlanetId !== null
        ? [makePatch("hq_destroyed", [nextState.hq.locationPlanetId])]
        : [],
  });

  return { state: withBeat, beats: [beat] };
}

/**
 * Interrupts an in-transit `relocatable_extension` HQ relocation when Hegemony military
 * enters the HQ's origin environ prior to completion (`docs/RULES_SPEC_T2.md` §4.1–4.2).
 */
export function interruptHqRelocationOnHegemonyEntry(
  state: GalacticState,
  enteredEnvironIds: Iterable<EnvironId>,
): GalacticState {
  if (
    state.hq.mode !== "relocatable_extension" ||
    state.hq.destroyed ||
    state.hq.locationEnvironId === null ||
    state.hq.inTransitDestinationEnvironId === null
  ) {
    return state;
  }
  let enteredOrigin = false;
  for (const eid of enteredEnvironIds) {
    if (eid === state.hq.locationEnvironId) {
      enteredOrigin = true;
      break;
    }
  }
  if (!enteredOrigin) {
    return state;
  }
  const interruptionCooldown =
    state.ruleset.hqRelocationInterruptionCooldownPlayerTurns ?? 4;
  return {
    ...state,
    hq: {
      ...state.hq,
      inTransitDestinationEnvironId: null,
      inTransitDestinationPlanetId: null,
      relocationDepartureDetected: false,
      cooldownRemainingPlayerTurns: interruptionCooldown,
    },
  };
}
