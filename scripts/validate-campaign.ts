import path from "node:path";
import { loadCampaignPackFromDir } from "../engine/loader/node.js";

const targets = process.argv.slice(2);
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
