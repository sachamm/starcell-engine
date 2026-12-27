import path from "node:path";
import { loadCampaignManifestFromDir } from "../engine/loader/manifest.js";

const targets = process.argv.slice(2);
const campaignDirs = targets.length > 0 ? targets : [path.join("examples", "minimal-sandbox")];

let failed = false;

for (const dir of campaignDirs) {
  const resolved = path.resolve(dir);
  const result = loadCampaignManifestFromDir(resolved);
  if (!result.ok) {
    failed = true;
    console.error(`FAIL ${dir}`);
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
  } else {
    console.log(
      `OK   ${dir} -> ${result.manifest.id}@${result.manifest.version} (default: ${result.manifest.defaultPlayerRole})`,
    );
  }
}

if (failed) {
  process.exit(1);
}
