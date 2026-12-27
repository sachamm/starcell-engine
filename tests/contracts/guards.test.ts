import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { checkBoundaries } from "../../scripts/check-boundaries.js";
import {
  loadHashedDenylist,
  runCleanRoomCheck,
  scanContentForCleanRoomViolations,
} from "../../scripts/check-clean-room.js";

test("checkBoundaries passes on repository engine/ tree", () => {
  const violations = checkBoundaries(process.cwd());
  assert.deepEqual(violations, []);
});

test("clean-room scanner passes on all git-tracked files and catches synthetic violations", () => {
  const repoResult = runCleanRoomCheck(process.cwd());
  assert.ok(repoResult.scannedCount > 20);
  assert.deepEqual(repoResult.findings, []);

  const denylist = loadHashedDenylist(process.cwd());

  // 1. Local path violation (constructed dynamically so the test file itself stays clean)
  const syntheticLocalUri = ["file", ":///", "tmp/example.md"].join("");
  const localPathHits = scanContentForCleanRoomViolations(
    "docs/plans/test.md",
    `See ${syntheticLocalUri}`,
    denylist,
  );
  assert.ok(localPathHits.some((h) => h.includes("local filesystem reference path")));

  // 2. Card citation violation (constructed dynamically)
  const syntheticCardRange = ["#", "53", "-", "#", "67"].join("");
  const cardHits = scanContentForCleanRoomViolations(
    "docs/plans/test.md",
    `Verified physical cards (${syntheticCardRange}).`,
    denylist,
  );
  assert.ok(cardHits.some((h) => h.includes("card number citation")));

  // 3. Executable JSON violation
  const jsonHits = scanContentForCleanRoomViolations(
    "examples/test.json",
    JSON.stringify({ script: "() => { return 1; }" }),
    denylist,
  );
  assert.ok(jsonHits.some((h) => h.includes("forbidden executable key")));

  // 4. Hashed denylist single-word & multi-word detection (synthetic denylist without plaintext third-party terms)
  const syntheticDenylist = {
    version: 1,
    algorithm: "sha256" as const,
    normalization: "lowercase-alnum-single-space",
    singleWordHashes: [createHash("sha256").update("xyzzysingle", "utf8").digest("hex")],
    multiWordHashes: [createHash("sha256").update("xyzzy multi phrase", "utf8").digest("hex")],
    maxPhraseWords: 4,
  };

  const singleHashHits = scanContentForCleanRoomViolations(
    "engine/core/example.ts",
    "const x = 'XyzzySingle';",
    syntheticDenylist,
  );
  assert.ok(singleHashHits.some((h) => h.includes("hashed clean-room denylist entry")));

  const multiHashHits = scanContentForCleanRoomViolations(
    "engine/core/example.ts",
    "const y = 'Xyzzy-Multi   Phrase!';",
    syntheticDenylist,
  );
  assert.ok(multiHashHits.some((h) => h.includes("hashed clean-room denylist phrase")));
});
