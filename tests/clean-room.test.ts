import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  loadHashedDenylist,
  runCleanRoomCheck,
  scanContentForCleanRoomViolations,
} from "../scripts/check-clean-room.js";

function collectFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...collectFilesRecursive(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

test("clean-room scanner passes across all git-tracked files in repository", () => {
  const result = runCleanRoomCheck(process.cwd());
  assert.ok(result.scannedCount > 0);
  assert.deepEqual(result.findings, []);
});

test("engine media approval is restricted to reviewed bytes, the original path and engine mode", () => {
  const root = mkdtempSync(path.join(tmpdir(), "engine-media-"));
  try {
    const dir = path.join(root, "engine/ui/media");
    mkdirSync(dir, { recursive: true });
    const original = readFileSync("engine/ui/media/dust.webp");
    const file = path.join(dir, "dust.webp");
    writeFileSync(file, original);
    const denylist = loadHashedDenylist(process.cwd());
    assert.deepEqual(runCleanRoomCheck(root, { denylist }).findings, []);
    assert.equal(runCleanRoomCheck(root, { denylist, mode: "campaign" }).findings.length, 1);
    writeFileSync(path.join(dir, "renamed.webp"), original);
    writeFileSync(file, original.subarray(0, 256));
    assert.equal(runCleanRoomCheck(root, { denylist }).findings.length, 2);
    writeFileSync(file, "RIFF");
    assert.ok(runCleanRoomCheck(root, { denylist }).findings.some(message =>
      message.includes("dust.webp") && message.includes("approved media digest")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("all schemas and examples/minimal-sandbox files pass clean-room scanning", () => {
  const denylist = loadHashedDenylist(process.cwd());
  const root = process.cwd();
  const files = [
    ...collectFilesRecursive(path.join(root, "schemas")),
    ...collectFilesRecursive(path.join(root, "examples", "minimal-sandbox")),
  ];
  assert.ok(files.length >= 19, `Expected >= 19 schema + sandbox files, found ${files.length}`);

  const findings: string[] = [];
  for (const abs of files) {
    const rel = path.relative(root, abs).replaceAll("\\", "/");
    const content = readFileSync(abs, "utf8");
    findings.push(...scanContentForCleanRoomViolations(rel, content, denylist));
  }
  assert.deepEqual(findings, []);
});

test("clean-room scanner rejects third-party titles, local paths, card citations, and campaign coupling", () => {
  const denylist = loadHashedDenylist(process.cwd());

  const syntheticTitle = ["Free", "dom in the Gal", "axy"].join("");
  const titleFindings = scanContentForCleanRoomViolations(
    "examples/minimal-sandbox/data/galaxy/test.json",
    JSON.stringify({ name: syntheticTitle }),
    denylist,
  );
  assert.ok(titleFindings.some((f) => f.includes("third-party board game title")));

  const syntheticPath = ["D:/Pro", "jects/refer", "ences/notes.txt"].join("");
  const pathFindings = scanContentForCleanRoomViolations(
    "engine/loader/test.ts",
    `const p = "${syntheticPath}";`,
    denylist,
  );
  assert.ok(pathFindings.some((f) => f.includes("local filesystem reference path")));

  const syntheticCards = ["#", "68", "-", "97"].join("");
  const cardFindings = scanContentForCleanRoomViolations(
    "docs/plans/test.md",
    `See cards ${syntheticCards} for details.`,
    denylist,
  );
  assert.ok(cardFindings.some((f) => f.includes("third-party source card number citation")));

  const syntheticCoupling = ["Free", "hold Pro", "tocol"].join("");
  const couplingFindings = scanContentForCleanRoomViolations(
    "schemas/galaxy.schema.json",
    JSON.stringify({ description: `${syntheticCoupling} specific` }),
    denylist,
  );
  assert.ok(couplingFindings.some((f) => f.includes("campaign-specific coupling")));
});

test("clean-room scanner rejects executable keys and JS snippets inside JSON files", () => {
  const denylist = loadHashedDenylist(process.cwd());

  const execKeyFindings = scanContentForCleanRoomViolations(
    "examples/minimal-sandbox/data/events/bad.json",
    '{"script":"return 1;"}',
    denylist,
  );
  assert.ok(execKeyFindings.some((f) => f.includes('forbidden executable key "script"')));

  const execValueFindings = scanContentForCleanRoomViolations(
    "examples/minimal-sandbox/data/events/bad2.json",
    '{"label":"function() { return 42; }"}',
    denylist,
  );
  assert.ok(execValueFindings.some((f) => f.includes("suspicious executable JS/TS snippet")));
});
