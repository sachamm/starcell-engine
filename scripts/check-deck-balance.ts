import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverJsonFilesDeterministic } from "../engine/loader/fs-utils.js";
import { loadManifestFromDirNode } from "../engine/loader/node.js";

/**
 * Reusable Action Deck & Galactic Event Deck balance/integrity validator (`--target <dir>`).
 * Checks:
 * - Action Deck presence, minimum deck size (>= 30), unique card IDs
 * - Per-section (`urban`, `special`, `wild`) MissionCode validity, no duplicate letters per card section,
 *   and balanced presence of all core Tier 1 mission codes (`A, B, C, D, F, G, I, P, R, S, T`) in every section
 * - Galactic Event Deck (when present): unique IDs, `visibility === "public"`, valid `duration`
 */

const VALID_MISSION_CODES = new Set(["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "P", "Q", "R", "S", "T"]);

const CORE_TIER1_CODES = ["A", "B", "C", "D", "F", "G", "I", "P", "R", "S", "T"] as const;
const SECTIONS = ["urban", "special", "wild"] as const;
const VALID_GALACTIC_DURATIONS = new Set(["immediate", "until_game_turn_end", "permanent"]);

export interface DeckBalanceResult {
  readonly ok: boolean;
  readonly actionCardCount: number;
  readonly galacticEventCount: number;
  readonly letterDistributions: Readonly<Record<"urban" | "special" | "wild", Readonly<Record<string, number>>>>;
  readonly errors: readonly string[];
}

interface RawActionCard {
  readonly id?: unknown;
  readonly urban?: { readonly letters?: unknown; readonly event?: { readonly id?: unknown } | null };
  readonly special?: { readonly letters?: unknown; readonly event?: { readonly id?: unknown } | null };
  readonly wild?: { readonly letters?: unknown; readonly event?: { readonly id?: unknown } | null };
}

interface RawGalacticEvent {
  readonly id?: unknown;
  readonly visibility?: unknown;
  readonly duration?: unknown;
}

export function validateDeckBalanceData(
  actionCards: readonly unknown[],
  galacticEvents: readonly unknown[] = [],
  expandedDiceRows?: readonly unknown[],
): DeckBalanceResult {
  const errors: string[] = [];
  const distributions: Record<"urban" | "special" | "wild", Record<string, number>> = {
    urban: {},
    special: {},
    wild: {},
  };

  if (actionCards.length < 30) {
    errors.push(`Action Deck must contain at least 30 cards (found ${actionCards.length}).`);
  }

  if (expandedDiceRows && expandedDiceRows.length !== 6) errors.push("Expected six expandedDiceRows.");
  const seenCardIds = new Set<string>();
  for (const [key, rows] of [
    ["actionCards", actionCards],
    ["expandedDiceRows", expandedDiceRows ?? []],
  ] as const) {
    for (let i = 0; i < rows.length; i += 1) {
      const card = rows[i] as RawActionCard | null | undefined;
      if (card === null || typeof card !== "object") {
        errors.push(`${key}[${i}]: card must be an object.`);
        continue;
      }
      if (key === "actionCards") {
        if (typeof card.id !== "string" || card.id.length === 0) {
          errors.push(`${key}[${i}]: missing or invalid card id.`);
        } else if (seenCardIds.has(card.id)) {
          errors.push(`${key}[${i}]: duplicate action card id "${card.id}".`);
        } else {
          seenCardIds.add(card.id);
        }
      }

      for (const sec of SECTIONS) {
        const section = card[sec];
        if (section === undefined || section === null || typeof section !== "object") {
          errors.push(`${key}[${i}].${sec}: missing section object.`);
          continue;
        }
        if (!Array.isArray(section.letters)) {
          errors.push(`${key}[${i}].${sec}.letters: must be an array.`);
        } else {
          const seenInSection = new Set<string>();
          for (const letter of section.letters) {
            if (typeof letter !== "string" || !VALID_MISSION_CODES.has(letter)) {
              errors.push(`${key}[${i}].${sec}.letters: invalid mission code "${String(letter)}".`);
              continue;
            }
            if (seenInSection.has(letter)) {
              errors.push(`${key}[${i}].${sec}.letters: duplicate letter "${letter}" on same card section.`);
            }
            seenInSection.add(letter);
            if (key === "actionCards") distributions[sec][letter] = (distributions[sec][letter] ?? 0) + 1;
          }
        }
        if (
          section.event === undefined ||
          section.event === null ||
          typeof section.event !== "object" ||
          typeof section.event.id !== "string" ||
          section.event.id.length === 0
        ) {
          errors.push(`${key}[${i}].${sec}.event: missing or invalid event object/id.`);
        }
      }
    }
  }
  // Verify every core Tier 1 mission code appears at least once in every section
  for (const sec of SECTIONS) {
    for (const code of CORE_TIER1_CODES) {
      if ((distributions[sec][code] ?? 0) === 0) {
        errors.push(`Action Deck ${sec} section is missing core mission letter "${code}".`);
      }
    }
  }

  // Validate Galactic Event Deck (when present)
  const seenGalacticIds = new Set<string>();
  for (let i = 0; i < galacticEvents.length; i += 1) {
    const ge = galacticEvents[i] as RawGalacticEvent | null | undefined;
    if (ge === null || typeof ge !== "object") {
      errors.push(`galacticEvents[${i}]: entry must be an object.`);
      continue;
    }
    if (typeof ge.id !== "string" || ge.id.length === 0) {
      errors.push(`galacticEvents[${i}]: missing or invalid id.`);
    } else if (seenGalacticIds.has(ge.id)) {
      errors.push(`galacticEvents[${i}]: duplicate galactic event id "${ge.id}".`);
    } else {
      seenGalacticIds.add(ge.id);
    }
    if (ge.visibility !== "public") {
      errors.push(`galacticEvents[${i}]: visibility must be "public".`);
    }
    if (typeof ge.duration !== "string" || !VALID_GALACTIC_DURATIONS.has(ge.duration)) {
      errors.push(`galacticEvents[${i}]: invalid duration "${String(ge.duration)}".`);
    }
  }

  return {
    ok: errors.length === 0,
    actionCardCount: actionCards.length,
    galacticEventCount: galacticEvents.length,
    letterDistributions: distributions,
    errors,
  };
}

export function runDeckBalanceCheck(targetDir: string): DeckBalanceResult {
  const absTarget = path.resolve(targetDir);
  let eventsRelPath = "data/events";
  if (existsSync(path.join(absTarget, "campaign.json"))) {
    const manifestRes = loadManifestFromDirNode(absTarget);
    if (!manifestRes.ok) {
      return {
        ok: false,
        actionCardCount: 0,
        galacticEventCount: 0,
        letterDistributions: { urban: {}, special: {}, wild: {} },
        errors: manifestRes.errors,
      };
    }
    eventsRelPath = manifestRes.value.paths.events;
  }

  const discovered = discoverJsonFilesDeterministic(absTarget, eventsRelPath);
  if (!discovered.ok) {
    return {
      ok: false,
      actionCardCount: 0,
      galacticEventCount: 0,
      letterDistributions: { urban: {}, special: {}, wild: {} },
      errors: [`${eventsRelPath}: ${discovered.error}`],
    };
  }

  const actionCards: unknown[] = [];
  let expanded: unknown[] | undefined;
  const galacticEvents: unknown[] = [];
  const fileErrors: string[] = [];
  for (const abs of discovered.files) {
    const relFile = path.relative(absTarget, abs).replaceAll("\\", "/");
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(abs, "utf8"));
    } catch {
      fileErrors.push(`${relFile}: invalid JSON.`);
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      fileErrors.push(`${relFile}: root must be a JSON object.`);
      continue;
    }
    const rec = parsed as Record<string, unknown>;
    if (Object.hasOwn(rec, "expandedDiceRows")) {
      if (!Array.isArray(rec["expandedDiceRows"]))
        fileErrors.push(relFile + ": expandedDiceRows must be an array.");
      else (expanded ??= []).push(...rec["expandedDiceRows"]);
    }
    if (Object.prototype.hasOwnProperty.call(rec, "actionCards")) {
      if (!Array.isArray(rec["actionCards"])) {
        fileErrors.push(`${relFile}: "actionCards" must be an array.`);
      } else {
        actionCards.push(...rec["actionCards"]);
      }
    }
    if (Object.prototype.hasOwnProperty.call(rec, "galacticEvents")) {
      if (!Array.isArray(rec["galacticEvents"])) {
        fileErrors.push(`${relFile}: "galacticEvents" must be an array.`);
      } else {
        galacticEvents.push(...rec["galacticEvents"]);
      }
    }
  }

  const res = validateDeckBalanceData(actionCards, galacticEvents, expanded);
  if (fileErrors.length > 0) {
    return {
      ...res,
      ok: false,
      errors: [...fileErrors, ...res.errors],
    };
  }
  return res;
}

function parseTargetArg(argv: readonly string[]): string {
  let target = process.cwd();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--target") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error("Missing value for --target.");
      }
      target = path.resolve(next);
      i += 1;
    } else {
      throw new Error(`Unknown CLI argument: "${arg}".`);
    }
  }
  return target;
}

const isMain =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const target = parseTargetArg(process.argv.slice(2));
  const result = runDeckBalanceCheck(target);
  if (!result.ok) {
    console.error(`Deck balance check FAILED (${result.errors.length} errors):`);
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log(
    `Deck balance check OK (${result.actionCardCount} action cards, ${result.galacticEventCount} galactic events).`,
  );
}
