import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkComplianceLedgers } from "../../../scripts/check-compliance-ledger.js";

test("checkComplianceLedgers passes on repository errata-faq.json and rulings.json (42 entries) and tracks coverage breakdown", () => {
  const result = checkComplianceLedgers(process.cwd());
  assert.deepEqual(result.errors, []);
  assert.ok(result.filesChecked >= 2);
  assert.ok(result.entriesChecked >= 42);
  assert.equal(
    result.coverageCounts.engine + result.coverageCounts.oracle + result.coverageCounts.scaffold,
    result.entriesChecked,
  );

  // Strict engine gate flags scaffold entries awaiting Wave 3 live-engine execution
  const strictResult = checkComplianceLedgers(process.cwd(), { strictEngineCoverage: true });
  assert.ok(strictResult.errors.some((e) => e.includes('coverage "scaffold"')));
});

test("checkComplianceLedgers rejects source_missing, unapproved ruling, non-official verified, absolute paths, and missing test files", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-ledger-test-"));
  try {
    writeFileSync(
      path.join(tmpDir, "bad.json"),
      JSON.stringify({
        schemaVersion: 1,
        ledger: "bad",
        entries: [
          {
            id: "BAD-01",
            status: "source_missing",
            sourceClass: "none",
            coverage: "scaffold",
            tests: ["tests/compliance/errata/rulings.test.ts"],
            approvedBy: null,
            approvalRef: null,
          },
          {
            id: "BAD-02",
            status: "ruling",
            sourceClass: "none",
            coverage: "oracle",
            tests: ["tests/compliance/errata/rulings.test.ts"],
            approvedBy: null,
            approvalRef: null,
          },
          {
            id: "BAD-03",
            status: "verified",
            sourceClass: "none",
            coverage: "oracle",
            tests: ["tests/compliance/errata/errata-faq.test.ts"],
            approvedBy: null,
            approvalRef: null,
          },
          {
            id: "BAD-04",
            status: "verified",
            sourceClass: "official",
            coverage: "engine",
            tests: ["tests/does-not-exist.test.ts"],
            approvedBy: null,
            approvalRef: null,
          },
          {
            id: "BAD-05",
            status: "verified",
            sourceClass: "official",
            coverage: "engine",
            tests: ["/etc/passwd"],
            approvedBy: null,
            approvalRef: null,
          },
        ],
      }),
      "utf8",
    );

    const res = checkComplianceLedgers(process.cwd(), path.relative(process.cwd(), tmpDir).replaceAll("\\", "/"));
    assert.ok(res.errors.some((e) => e.includes("BAD-01") && e.includes("source_missing")));
    assert.ok(res.errors.some((e) => e.includes("BAD-02") && e.includes("approvedBy")));
    assert.ok(res.errors.some((e) => e.includes("BAD-03") && e.includes("official")));
    assert.ok(res.errors.some((e) => e.includes("BAD-04") && e.includes("does not exist")));
    assert.ok(res.errors.some((e) => e.includes("BAD-05") && e.includes("repo-relative")));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
