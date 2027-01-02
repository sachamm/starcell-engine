import path from "node:path";
import { loadCampaignPackFromDir } from "../engine/loader/node.js";

import { compileRuleset, RulesCompilationError } from "../engine/rules/compile.js";
import { validateScenarioForCampaignLaunch } from "../engine/loader/validate.js";

const strict = process.argv.includes("--strict-province-launch");
const targets = process.argv.slice(2).filter((arg) => arg !== "--strict-province-launch");
const campaignDirs = targets.length > 0 ? targets : [path.join("examples", "minimal-sandbox")];

let failed = false;

for (const dir of campaignDirs) {
  const resolved = path.resolve(dir);
  const result = loadCampaignPackFromDir(resolved);
  if (!result.ok) {
    failed = true;
    console.error(`FAIL ${dir}`);
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
  } else {
    const pack = result.value;
    if (strict) {
      const diagnostics = pack.scenarios.flatMap((s) => {
        if (s.ruleset.tier !== "province") return [];
        let compiled;
        try {
          compiled = compileRuleset(s.ruleset);
        } catch (e) {
          if (!(e instanceof RulesCompilationError)) throw e;
          // Collect independent content diagnostics even when configuration compilation fails.
          const defaults = compileRuleset({
            ...s.ruleset,
            capabilities: {},
            variantProfile: "standard",
            visibility: {
              ...s.ruleset.visibility,
              missionAssignmentsVisible: true,
              undetectedOperativeVisibility: "public_untargetable",
            },
            variantFlags: {
              keepMobileRevealed: false,
              rebellionControlIgnoresPdb: false,
              actionResolutionMode: "card_deck",
            },
            tableOverrides: {},
          });
          const diagnostics = validateScenarioForCampaignLaunch(pack, s.id, { ...defaults, config: s.ruleset });
          const message = e.code + " " + e.message;
          return [...new Set([...diagnostics, s.id + ": " + message])];
        }
        return validateScenarioForCampaignLaunch(pack, s.id, compiled);
      });
      if (diagnostics.length) {
        failed = true;
        console.error("FAIL " + dir);
        for (const message of diagnostics) console.error("  - " + message);
        continue;
      }
    }
    const planetCount = pack.galaxy.systems.reduce((sum, s) => sum + s.planets.length, 0);
    const environCount = pack.galaxy.systems.reduce(
      (sum, s) => sum + s.planets.reduce((pSum, p) => pSum + p.environs.length, 0),
      0,
    );
    console.log(
      `OK   ${dir} -> ${pack.manifest.id}@${pack.manifest.version} ` +
        `(default: ${pack.manifest.defaultPlayerRole}, ` +
        `systems=${pack.galaxy.systems.length}, planets=${planetCount}, environs=${environCount}, ` +
        `characters=${pack.characters.length}, units=${pack.units.length}, ` +
        `missions=${pack.missions.length}, cards=${pack.events.length}, ` +
        `possessions=${pack.possessions.possessions.length}, transports=${pack.possessions.transports.length}, ` +
        `scenarios=${pack.scenarios.length})`,
    );
  }
}

if (failed) {
  process.exit(1);
}
