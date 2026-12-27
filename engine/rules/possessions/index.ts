export {
  activatePossessionMode,
  canActivatePossessionMode,
  resetPossessionPhaseCounters,
  rollPerCombatBreakdowns,
  type ActivationCheckContext,
  type ActivationResult,
} from "./activation.js";
export {
  canOperativeHoldPossession,
  countPossessionPassengerSlots,
  disposeDetectionElimination,
  disposeExclusiveTransportIfUnstacked,
  disposeOperativeEquipment,
  disposeReturnToDeck,
  findEligibleEliteOfficerTransportRecipients,
  getPossessionClassification,
  grantReplacementStandardTransport,
  rearrangePossessionsAndTransports,
} from "./disposal.js";
export {
  detectionPossessionModifier,
  missionBonusPossessionModifier,
  operativeCombatPossessionModifier,
  POSSESSION_MODIFIER_PROVIDERS,
  searchPossessionModifier,
} from "./modifiers.js";
