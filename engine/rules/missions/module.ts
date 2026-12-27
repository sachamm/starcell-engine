import type { DomainModule, IntentValidatorMap } from "../contracts.js";
import {
  handleOperativeCombatFrame,
  handleSearchFrame,
  operativeCombatProfileProvider,
  searchProfileProvider,
} from "../operatives/index.js";
import { POSSESSION_MODIFIER_PROVIDERS } from "../possessions/modifiers.js";
import {
  handleBonusDrawBatchFrame,
  handleMissionCardFrame,
  handleMissionCleanupFrame,
  handleMissionEnvironFrame,
  handleMissionGroupResolutionFrame,
} from "./handlers.js";
import { missionsProfileProvider } from "./profiles.js";

const ws3bIntentValidators: IntentValidatorMap = Object.freeze({
  "search.declare": (_view, prompt, action) => {
    if (action.kind !== "search.declare") {
      return { valid: false, reason: "Expected search.declare action." };
    }
    if (action.payload["pass"] === true) return { valid: true };
    const st = action.payload["searchType"];
    const remaining = prompt.context["remainingSearchTypes"];
    if (
      (st !== "military" && st !== "operative") ||
      (Array.isArray(remaining) && !remaining.includes(st))
    ) {
      return { valid: false, reason: "Selected searchType is not available." };
    }
    return { valid: true };
  },
  "opcombat.engage": (_view, prompt, action) => {
    if (action.kind !== "opcombat.engage") {
      return { valid: false, reason: "Expected opcombat.engage action." };
    }
    if (action.payload["pass"] === true) {
      if (prompt.context["passAllowed"] !== true) {
        return { valid: false, reason: "Passing combat engagement is not allowed here." };
      }
      return { valid: true };
    }
    const allowedModes = prompt.context["allowedModes"];
    const mode = action.payload["mode"];
    if (Array.isArray(allowedModes) && mode !== undefined && !allowedModes.includes(mode)) {
      return { valid: false, reason: `Combat mode "${String(mode)}" is not allowed for this source.` };
    }
    return { valid: true };
  },
  "opcombat.resolveDisabled": (_view, _prompt, action) => {
    if (action.kind !== "opcombat.resolveDisabled") {
      return { valid: false, reason: "Expected opcombat.resolveDisabled action." };
    }
    const choice = action.payload["choice"];
    if (choice !== "capture" && choice !== "kill") {
      return { valid: false, reason: "Disabled combatant resolution must be 'capture' or 'kill'." };
    }
    return { valid: true };
  },
  "missions.bankOrContinue": (_view, _prompt, action) => {
    if (action.kind !== "missions.bankOrContinue") {
      return { valid: false, reason: "Expected missions.bankOrContinue action." };
    }
    const decision = action.payload["decision"];
    if (decision !== "bank" && decision !== "continue") {
      return { valid: false, reason: "Decision must be 'bank' or 'continue'." };
    }
    return { valid: true };
  },
});

/**
 * WS-3B DomainModule registering all 7 WS-3B ResolutionFrame handlers,
 * pure ProfileProviders (`search`, `operativeCombat`, `missions`),
 * possession ModifierProviders, and domain intentValidators.
 * Zero runtime imports from WS-3A directories.
 */
export const ws3bDomainModule: DomainModule = Object.freeze({
  id: "ws3b-operatives-missions-effects-queries",
  handlers: Object.freeze({
    search: handleSearchFrame,
    operative_combat: handleOperativeCombatFrame,
    mission_environ: handleMissionEnvironFrame,
    mission_card: handleMissionCardFrame,
    mission_group_resolution: handleMissionGroupResolutionFrame,
    bonus_draw_batch: handleBonusDrawBatchFrame,
    mission_cleanup: handleMissionCleanupFrame,
  }),
  profiles: Object.freeze({
    search: searchProfileProvider,
    operativeCombat: operativeCombatProfileProvider,
    missions: missionsProfileProvider,
  }),
  modifiers: POSSESSION_MODIFIER_PROVIDERS,
  intentValidators: ws3bIntentValidators,
});
