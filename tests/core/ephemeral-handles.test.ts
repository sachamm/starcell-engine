import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ALIAS_KINDS,
  assertConcealedCargoGlobalUniqueness,
  decodeHandleTableSnapshotBytes,
  decodeLeb128U32At,
  decodeStationaryInterceptScopeRawKey,
  encodeHandleTableSnapshotBytes,
  encodeLeb128U32,
  encodeStationaryInterceptScopeRawKey,
  EphemeralHandleTable,
  formatCargoCarrierRawKey,
  formatConcealedStackRawKey,
  formatStationaryInterceptScopeRawId,
  isRawGeneratedId,
  MAX_ALIAS_ORDINAL,
  MAX_HANDLE_TABLE_BYTES_PER_SEAT,
  MAX_RAW_SEQ,
  MAX_SUBSTITUTE_ALIAS_LENGTH,
  measureSerializedHandleTableBytes,
  parseAliasToken,
  resolveAliasedActionFields,
  restoreHandleTableState,
  serializeHandleTableState,
  type AliasFieldRule,
  type SerializedHandleTableState,
} from "../../engine/core/ephemeral-handles.js";

describe("EphemeralHandleTable & Viewer-Local Aliasing", () => {
  it("supports all 10 alias kinds with monotonic per-viewer allocation and bidirectional lookup", () => {
    assert.equal(ALIAS_KINDS.length, 10);
    const table = new EphemeralHandleTable("insurgent");

    const u1 = table.toAlias("unit", "unit_insurgent_42");
    const u2 = table.toAlias("unit", "u_subvert_77");
    const g1 = table.toAlias("group", "grp_insurgent_9");
    const g2 = table.toAlias("group", "mg_14");
    const r1 = table.toAlias("reinf", "reinf_5");
    const sub1 = table.toAlias("substitute", "sub_tpl_scout_12");
    const d1 = table.toAlias("drift", "drift_33");
    const b1 = table.toAlias("batch", "batch_4");
    const dm1 = table.toAlias("domino", "domino_18");
    const t1 = table.toAlias("scope", "battle_6");
    const s1 = table.toAlias("concealedStack", "surface_environ:12", { firstObservedSeq: 41 });
    const c1 = table.toAlias("concealedCargoCarrier", "3:7");

    assert.equal(u1, "vh_u_1");
    assert.equal(u2, "vh_u_2");
    assert.equal(g1, "vh_g_1");
    assert.equal(g2, "vh_g_2");
    assert.equal(r1, "vh_r_1");
    assert.equal(sub1, "vh_sub_tpl_scout_1");
    assert.equal(d1, "vh_d_1");
    assert.equal(b1, "vh_b_1");
    assert.equal(dm1, "vh_dm_1");
    assert.equal(t1, "vh_t_1");
    assert.equal(s1, "vh_s_1");
    assert.equal(c1, "vh_c_1");

    // Idempotent on repeated visibility
    assert.equal(table.toAlias("unit", "unit_insurgent_42"), "vh_u_1");
    assert.equal(table.getNextAliasOrdinal("unit"), 3);

    // Bidirectional reverse resolution
    assert.equal(table.hasAlias("vh_u_1"), true);
    assert.equal(table.hasAlias("vh_u_999"), false);
    assert.equal(table.fromAlias("vh_u_1")?.rawKey, "unit_insurgent_42");
    assert.equal(table.fromAlias("vh_sub_tpl_scout_1")?.templateId, "tpl_scout");
    assert.equal(table.fromAlias("vh_s_1")?.firstObservedSeq, 41);
    assert.equal(table.fromAlias("vh_c_1")?.stackOrdinal, 3);
    assert.equal(table.fromAlias("vh_c_1")?.carrierOrdinal, 7);
    assert.equal(table.fromAlias("vh_u_999"), null);
  });

  it("guarantees paired-world gap independence across arbitrary raw allocator gaps", () => {
    const worldA = new EphemeralHandleTable("hegemony");
    const worldB = new EphemeralHandleTable("hegemony");

    // World A has sequential raw IDs; World B has large hidden allocator gaps.
    const aliasesA = [
      worldA.toAlias("unit", "unit_1"),
      worldA.toAlias("unit", "unit_2"),
      worldA.toAlias("group", "grp_insurgent_1"),
      worldA.toAlias("reinf", "reinf_1"),
      worldA.toAlias("drift", "drift_1"),
      worldA.toAlias("batch", "batch_1"),
      worldA.toAlias("domino", "domino_1"),
      worldA.toAlias("scope", "transit_1"),
    ];

    const aliasesB = [
      worldB.toAlias("unit", "unit_501"),
      worldB.toAlias("unit", "unit_84219"),
      worldB.toAlias("group", "grp_insurgent_9999"),
      worldB.toAlias("reinf", "reinf_777"),
      worldB.toAlias("drift", "drift_42000"),
      worldB.toAlias("batch", "batch_303"),
      worldB.toAlias("domino", "domino_9123"),
      worldB.toAlias("scope", "transit_654321"),
    ];

    assert.deepEqual(aliasesA, aliasesB);
  });

  it("pre-mints substitutes in ascending creationOrdinal order and enforces 64-char max length", () => {
    const table = new EphemeralHandleTable("insurgent");

    // Out-of-order input (e.g. from traversing Environs in map order)
    const minted = table.preMintSubstitutes([
      { rawId: "sub_agent_b_900", templateId: "agent_b", creationOrdinal: 30 },
      { rawId: "sub_agent_a_50", templateId: "agent_a", creationOrdinal: 10 },
      { rawId: "sub_agent_c_12", templateId: "agent_c", creationOrdinal: 20 },
    ]);

    assert.equal(minted.get("sub_agent_a_50"), "vh_sub_agent_a_1");
    assert.equal(minted.get("sub_agent_c_12"), "vh_sub_agent_c_2");
    assert.equal(minted.get("sub_agent_b_900"), "vh_sub_agent_b_3");

    // Verify alias ordinals are strictly monotonic with creationOrdinal
    const ordA = table.fromAlias("vh_sub_agent_a_1")!.aliasOrdinal;
    const ordC = table.fromAlias("vh_sub_agent_c_2")!.aliasOrdinal;
    const ordB = table.fromAlias("vh_sub_agent_b_3")!.aliasOrdinal;
    assert.ok(ordA < ordC && ordC < ordB);

    // 48-char templateId + 8-digit MAX_ALIAS_ORDINAL = exactly 64 chars
    const maxLenTable = new EphemeralHandleTable("insurgent");
    maxLenTable._setNextOrdinal("substitute", MAX_ALIAS_ORDINAL);
    const tpl48 = "t".repeat(48);
    const maxAlias = maxLenTable.toAlias("substitute", `sub_${tpl48}_1`, { templateId: tpl48 });
    assert.equal(maxAlias.length, MAX_SUBSTITUTE_ALIAS_LENGTH);
    assert.equal(maxAlias, `vh_sub_${tpl48}_${MAX_ALIAS_ORDINAL}`);
    assert.notEqual(parseAliasToken(maxAlias), null);

    // 49-char templateId must be rejected
    const tpl49 = "t".repeat(49);
    assert.throws(
      () => table.toAlias("substitute", `sub_${tpl49}_1`, { templateId: tpl49 }),
      RangeError,
    );
  });

  it("encodes and decodes space.interceptStationary canonical raw keys in 0..191", () => {
    const seen = new Set<number>();
    for (let planetOrd = 0; planetOrd <= 47; planetOrd += 1) {
      for (const roleBit of [0, 1] as const) {
        for (const stackKindOrd of [0, 1] as const) {
          const key = encodeStationaryInterceptScopeRawKey(planetOrd, roleBit, stackKindOrd);
          assert.ok(key >= 0 && key <= 191);
          assert.equal(seen.has(key), false);
          seen.add(key);

          const decoded = decodeStationaryInterceptScopeRawKey(key);
          assert.deepEqual(decoded, {
            planetCatalogOrdinal: planetOrd,
            roleBit,
            orbitalStackKindOrdinal: stackKindOrd,
          });
        }
      }
    }
    assert.equal(seen.size, 192);

    // Bounds rejection
    assert.throws(() => encodeStationaryInterceptScopeRawKey(-1, 0, 0), RangeError);
    assert.throws(() => encodeStationaryInterceptScopeRawKey(48, 0, 0), RangeError);
    assert.throws(() => decodeStationaryInterceptScopeRawKey(192), RangeError);

    // Aliasing stationary intercept scope
    const table = new EphemeralHandleTable("hegemony");
    const rawScopeId = formatStationaryInterceptScopeRawId(47, 1, 1);
    assert.equal(rawScopeId, "stationary_intercept_191");
    const alias = table.toAlias("scope", rawScopeId);
    assert.equal(alias, "vh_t_1");
    assert.equal(table.fromAlias(alias)?.rawKey, "stationary_intercept_191");
  });

  it("validates concealed stack location kinds/ordinals and rotates handles on reconcealment", () => {
    const table = new EphemeralHandleTable("insurgent");

    // All 5 valid location kinds at their upper boundaries
    const hSurf = table.toAlias("concealedStack", formatConcealedStackRawKey({ locationKind: "surface_environ", locationOrdinal: 95 }), { firstObservedSeq: 10 });
    const hOrbUn = table.toAlias("concealedStack", formatConcealedStackRawKey({ locationKind: "orbit_unintercepted", locationOrdinal: 47 }), { firstObservedSeq: 11 });
    const hOrbInt = table.toAlias("concealedStack", formatConcealedStackRawKey({ locationKind: "orbit_interception", locationOrdinal: 47 }), { firstObservedSeq: 12 });
    const hDrift = table.toAlias("concealedStack", formatConcealedStackRawKey({ locationKind: "drift_entry", locationOrdinal: 249 }), { firstObservedSeq: 13 });
    const hTransit = table.toAlias("concealedStack", formatConcealedStackRawKey({ locationKind: "transit", locationOrdinal: 0 }), { firstObservedSeq: 14 });

    assert.equal(hSurf, "vh_s_1");
    assert.equal(hOrbUn, "vh_s_2");
    assert.equal(hOrbInt, "vh_s_3");
    assert.equal(hDrift, "vh_s_4");
    assert.equal(hTransit, "vh_s_5");

    // Out-of-bounds ordinals rejected
    assert.throws(() => formatConcealedStackRawKey({ locationKind: "surface_environ", locationOrdinal: 96 }), RangeError);
    assert.throws(() => formatConcealedStackRawKey({ locationKind: "orbit_unintercepted", locationOrdinal: 48 }), RangeError);
    assert.throws(() => formatConcealedStackRawKey({ locationKind: "orbit_interception", locationOrdinal: 48 }), RangeError);
    assert.throws(() => formatConcealedStackRawKey({ locationKind: "drift_entry", locationOrdinal: 250 }), RangeError);
    assert.throws(() => formatConcealedStackRawKey({ locationKind: "transit", locationOrdinal: 1 }), RangeError);

    // Rotation invalidates previous handle and issues a fresh monotonic handle
    const rotated = table.rotateConcealedStackHandle("surface_environ:95", 25);
    assert.equal(rotated, "vh_s_6");
    assert.equal(table.hasAlias(hSurf), false);
    assert.equal(table.fromAlias(hSurf), null);
    assert.equal(table.fromAlias(rotated)?.rawKey, "surface_environ:95");
    assert.equal(table.fromAlias(rotated)?.firstObservedSeq, 25);
  });

  it("manages concealed cargo carrier lifecycle (0 -> 1 -> 0 -> 1) and global uniqueness", () => {
    const table = new EphemeralHandleTable("hegemony");

    // 0 -> no handle
    assert.equal(table.syncCargoCarrierLifecycle(4, 12, 0), null);

    // 0 -> 1 allocates vh_c_1
    const c1 = table.syncCargoCarrierLifecycle(4, 12, 1);
    assert.equal(c1, "vh_c_1");

    // 1 -> 2 preserves vh_c_1
    assert.equal(table.syncCargoCarrierLifecycle(4, 12, 2), "vh_c_1");

    // 2 -> 0 prunes vh_c_1
    assert.equal(table.syncCargoCarrierLifecycle(4, 12, 0), null);
    assert.equal(table.hasAlias("vh_c_1"), false);
    assert.equal(table.fromAlias("vh_c_1"), null);

    // 0 -> 1 allocates fresh rotated vh_c_2
    const c2 = table.syncCargoCarrierLifecycle(4, 12, 1);
    assert.equal(c2, "vh_c_2");

    // Explicit rotation (e.g., on reconcealment) rotates to vh_c_3
    const c3 = table.rotateCargoCarrierHandle(4, 12);
    assert.equal(c3, "vh_c_3");
    assert.equal(table.hasAlias("vh_c_2"), false);

    const cTransit = table.syncCargoCarrierLifecycle(0, 99, 1);
    assert.equal(cTransit, "vh_c_4");

    // Global uniqueness across board stacks + transit passes when disjoint and bijective
    const loadedRegistry = new Set(["vh_u_1", "vh_u_2", "vh_u_3"]);
    assert.doesNotThrow(() =>
      assertConcealedCargoGlobalUniqueness(
        [
          {
            locationLabel: "orbit:planet_01",
            cargoGroups: [{ carrierHandle: c3, cargoUnitIds: ["vh_u_1", "vh_u_2"] }],
          },
          {
            locationLabel: "transit",
            cargoGroups: [{ carrierHandle: cTransit!, cargoUnitIds: ["vh_u_3"] }],
          },
        ],
        loadedRegistry,
      ),
    );

    // Duplicate carrierHandle across board & transit throws
    assert.throws(() =>
      assertConcealedCargoGlobalUniqueness([
        {
          locationLabel: "orbit:planet_01",
          cargoGroups: [{ carrierHandle: c3, cargoUnitIds: ["vh_u_1"] }],
        },
        {
          locationLabel: "transit",
          cargoGroups: [{ carrierHandle: c3, cargoUnitIds: ["vh_u_2"] }],
        },
      ]),
    );

    // Empty cargo group throws
    assert.throws(() =>
      assertConcealedCargoGlobalUniqueness([
        {
          locationLabel: "orbit:planet_01",
          cargoGroups: [{ carrierHandle: c3, cargoUnitIds: [] }],
        },
      ]),
    );

    // Bijection mismatch with loadedUnitRegistry throws
    assert.throws(() =>
      assertConcealedCargoGlobalUniqueness(
        [
          {
            locationLabel: "orbit:planet_01",
            cargoGroups: [{ carrierHandle: c3, cargoUnitIds: ["vh_u_1"] }],
          },
        ],
        loadedRegistry,
      ),
    );
  });

  it("prunes inactive entries after terminal events without reusing retired ordinals", () => {
    const table = new EphemeralHandleTable("insurgent");
    const u1 = table.toAlias("unit", "unit_10");
    const u2 = table.toAlias("unit", "unit_20");
    const g1 = table.toAlias("group", "grp_insurgent_3");
    assert.equal(u1, "vh_u_1");
    assert.equal(u2, "vh_u_2");
    assert.equal(g1, "vh_g_1");

    // unit_10 eliminated, group completed
    const pruned = table.pruneInactiveEntries({
      unit: new Set(["unit_20"]),
      group: new Set(),
    });
    assert.equal(pruned, 2);
    assert.equal(table.hasAlias(u1), false);
    assert.equal(table.fromAlias(u1), null);
    assert.equal(table.hasAlias(g1), false);
    assert.equal(table.hasAlias(u2), true);

    // Next allocations continue monotonically and never reuse retired ordinals
    assert.equal(table.toAlias("unit", "unit_30"), "vh_u_3");
    assert.equal(table.toAlias("group", "grp_insurgent_4"), "vh_g_2");
  });

  it("enforces two-phase action alias resolution and rejects raw generated IDs, stale, cross-role, and wrong-kind aliases", () => {
    const insurgentTable = new EphemeralHandleTable("insurgent");
    const hegemonyTable = new EphemeralHandleTable("hegemony");

    const uAlias = insurgentTable.toAlias("unit", "unit_insurgent_15");
    const u2Alias = insurgentTable.toAlias("unit", "u_subvert_22");
    const gAlias = insurgentTable.toAlias("group", "grp_insurgent_8");
    const subAlias = insurgentTable.toAlias("substitute", "sub_pilot_9");
    const scopeAlias = insurgentTable.toAlias("scope", "battle_3");
    const hegOnlyAlias = hegemonyTable.toAlias("unit", "unit_hegemony_99");
    // Give hegemony a distinct second alias so it definitely does not exist in insurgentTable
    const hegSecondAlias = hegemonyTable.toAlias("unit", "unit_hegemony_100");
    const hegThirdAlias = hegemonyTable.toAlias("unit", "unit_hegemony_101");
    assert.equal(hegOnlyAlias, "vh_u_1");
    assert.equal(hegSecondAlias, "vh_u_2");
    assert.equal(hegThirdAlias, "vh_u_3");

    const fieldSpec: readonly AliasFieldRule[] = [
      { path: "targetGroupId", expectedKinds: "group" },
      { path: "battleId", expectedKinds: "scope" },
      { path: "selectedUnitIds", expectedKinds: "unit", isArray: true },
      { path: "placements[].unitIds", expectedKinds: "unit", isArray: true },
      { path: "operativeIds", expectedKinds: "substitute", isArray: true, allowStaticCatalogId: true },
      { path: "possessionAssignments", expectedKinds: "substitute", mapKeys: true, allowStaticCatalogId: true },
    ];

    const aliasedAction = {
      kind: "province.testAction",
      targetGroupId: gAlias,
      battleId: scopeAlias,
      selectedUnitIds: [uAlias, u2Alias],
      placements: [{ planetId: "planet_01", unitIds: [uAlias] }],
      operativeIds: ["char_static_01", subAlias],
      possessionAssignments: {
        char_static_01: ["item_01"],
        [subAlias]: ["item_02"],
      },
    };

    const okRes = resolveAliasedActionFields(insurgentTable, aliasedAction, fieldSpec);
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      // Original aliasedAction untouched
      assert.equal(okRes.aliasedAction.targetGroupId, gAlias);
      assert.deepEqual(okRes.aliasedAction.selectedUnitIds, [uAlias, u2Alias]);

      // Canonical action fully reverse-resolved
      assert.equal(okRes.canonicalAction.targetGroupId, "grp_insurgent_8");
      assert.equal(okRes.canonicalAction.battleId, "battle_3");
      assert.deepEqual(okRes.canonicalAction.selectedUnitIds, [
        "unit_insurgent_15",
        "u_subvert_22",
      ]);
      assert.deepEqual(okRes.canonicalAction.placements, [
        { planetId: "planet_01", unitIds: ["unit_insurgent_15"] },
      ]);
      assert.deepEqual(okRes.canonicalAction.operativeIds, ["char_static_01", "sub_pilot_9"]);
      assert.deepEqual(okRes.canonicalAction.possessionAssignments, {
        char_static_01: ["item_01"],
        sub_pilot_9: ["item_02"],
      });
    }

    // Reject ALL raw generated IDs on public submission
    const rawSamples = [
      "unit_1",
      "unit_insurgent_15",
      "u_subvert_22",
      "grp_insurgent_8",
      "mg_4",
      "reinf_3",
      "sub_pilot_9",
      "drift_5",
      "batch_2",
      "domino_7",
      "prv_insurgent_hq_1",
      "prv_hegemony_reinf_2",
      "prv_frame_hegemony_3",
      "battle_3",
      "crossing_4",
      "transit_5",
    ];
    for (const rawId of rawSamples) {
      assert.equal(isRawGeneratedId(rawId), true, `Expected isRawGeneratedId("${rawId}") === true`);
      const res = resolveAliasedActionFields(
        insurgentTable,
        { targetGroupId: rawId },
        [{ path: "targetGroupId", expectedKinds: "group" }],
      );
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.code, "REJECT_RAW_GENERATED_ID");
        assert.equal(res.field, "targetGroupId");
        assert.equal(res.value, rawId);
      }
    }

    // Reject raw generated ID even when allowStaticCatalogId is true
    const rawStaticRes = resolveAliasedActionFields(
      insurgentTable,
      { operativeIds: ["sub_pilot_9"] },
      [{ path: "operativeIds", expectedKinds: "substitute", isArray: true, allowStaticCatalogId: true }],
    );
    assert.equal(rawStaticRes.ok, false);
    if (!rawStaticRes.ok) {
      assert.equal(rawStaticRes.code, "REJECT_RAW_GENERATED_ID");
    }

    // Reject cross-role / unknown alias
    const crossRoleRes = resolveAliasedActionFields(
      insurgentTable,
      { selectedUnitIds: [hegThirdAlias] },
      [{ path: "selectedUnitIds", expectedKinds: "unit", isArray: true }],
    );
    assert.equal(crossRoleRes.ok, false);
    if (!crossRoleRes.ok) {
      assert.equal(crossRoleRes.code, "STALE_OR_WRONG_ROLE_ALIAS");
    }

    // Reject wrong-kind alias (passing group alias into unit field)
    const wrongKindRes = resolveAliasedActionFields(
      insurgentTable,
      { selectedUnitIds: [gAlias] },
      [{ path: "selectedUnitIds", expectedKinds: "unit", isArray: true }],
    );
    assert.equal(wrongKindRes.ok, false);
    if (!wrongKindRes.ok) {
      assert.equal(wrongKindRes.code, "STALE_OR_WRONG_ROLE_ALIAS");
    }

    // Reject pruned / stale alias
    insurgentTable.pruneInactiveEntries({ unit: new Set(["u_subvert_22"]) });
    const staleRes = resolveAliasedActionFields(
      insurgentTable,
      { selectedUnitIds: [uAlias] },
      [{ path: "selectedUnitIds", expectedKinds: "unit", isArray: true }],
    );
    assert.equal(staleRes.ok, false);
    if (!staleRes.ok) {
      assert.equal(staleRes.code, "STALE_OR_WRONG_ROLE_ALIAS");
    }

    // Reject malformed alias syntax
    for (const bad of ["vh_u_0", "vh_unknown_1", "vh_u_100000000", "not_an_alias"]) {
      const fmtRes = resolveAliasedActionFields(
        insurgentTable,
        { targetGroupId: bad },
        [{ path: "targetGroupId", expectedKinds: "group" }],
      );
      assert.equal(fmtRes.ok, false);
      if (!fmtRes.ok) {
        assert.equal(fmtRes.code, "INVALID_ALIAS_FORMAT");
      }
    }
  });

  it("round-trips compact persistence snapshot (JSON + binary LEB128) and enforces strict LEB128 decoding", () => {
    const table = new EphemeralHandleTable("insurgent");
    const tplOrdById = new Map<string, number>([
      ["tpl_agent_alpha", 0],
      ["tpl_agent_beta", 1],
    ]);
    const tplIdByOrd = ["tpl_agent_alpha", "tpl_agent_beta"] as const;

    table.toAlias("unit", "unit_insurgent_10");
    table.toAlias("unit", "u_subvert_20");
    table.toAlias("group", "grp_insurgent_5");
    table.toAlias("group", "mg_7");
    table.toAlias("reinf", "reinf_3");
    table.preMintSubstitutes([
      { rawId: "sub_tpl_agent_beta_8", templateId: "tpl_agent_beta", creationOrdinal: 2 },
      { rawId: "sub_tpl_agent_alpha_4", templateId: "tpl_agent_alpha", creationOrdinal: 1 },
    ]);
    table.toAlias("drift", "drift_12");
    table.toAlias("batch", "batch_2");
    table.toAlias("domino", "domino_9");
    table.toAlias("scope", formatStationaryInterceptScopeRawId(14, 1, 0));
    table.toAlias("scope", "battle_4");
    table.toAlias("concealedStack", "surface_environ:17", { firstObservedSeq: 1234 });
    table.toAlias("concealedStack", "transit:0", { firstObservedSeq: 1235 });
    table.syncCargoCarrierLifecycle(17, 3, 2);

    // Prune one unit before serialization to verify retired ordinal is never reused after restore
    table.pruneInactiveEntries({ unit: new Set(["u_subvert_20"]) });

    const snap = serializeHandleTableState(table, tplOrdById);
    const bytes = encodeHandleTableSnapshotBytes(snap);
    assert.equal(measureSerializedHandleTableBytes(snap), bytes.byteLength);

    const decodedSnap = decodeHandleTableSnapshotBytes(bytes);
    assert.deepEqual(decodedSnap, snap);

    const restored = restoreHandleTableState(decodedSnap, tplIdByOrd);
    assert.equal(restored.viewerRole, "insurgent");
    assert.equal(restored.fromAlias("vh_u_1"), null); // pruned stays pruned
    assert.equal(restored.fromAlias("vh_u_2")?.rawKey, "u_subvert_20");
    assert.equal(restored.toAlias("unit", "unit_insurgent_99"), "vh_u_3"); // monotonic post-restore
    assert.equal(restored.fromAlias("vh_sub_tpl_agent_alpha_1")?.rawKey, "sub_tpl_agent_alpha_4");
    assert.equal(restored.fromAlias("vh_sub_tpl_agent_beta_2")?.rawKey, "sub_tpl_agent_beta_8");
    assert.equal(restored.fromAlias("vh_t_1")?.rawKey, "stationary_intercept_58");
    assert.equal(restored.fromAlias("vh_s_1")?.firstObservedSeq, 1234);
    assert.equal(restored.fromAlias("vh_c_1")?.rawKey, formatCargoCarrierRawKey(17, 3));

    // Strict canonical LEB128 validation checks
    const validBuf: number[] = [];
    encodeLeb128U32(MAX_RAW_SEQ, validBuf);
    assert.equal(decodeLeb128U32At(new Uint8Array(validBuf), 0).value, MAX_RAW_SEQ);

    // Reject overlong LEB128 (0x81 0x00 encodes 1 non-canonically)
    assert.throws(() => decodeLeb128U32At(new Uint8Array([0x81, 0x00]), 0), RangeError);

    // Reject 5th byte >= 0x10 (u32 overflow)
    assert.throws(
      () => decodeLeb128U32At(new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x10]), 0),
      RangeError,
    );

    // Reject trailing bytes in snapshot
    const withTrailing = new Uint8Array(bytes.length + 1);
    withTrailing.set(bytes, 0);
    withTrailing[bytes.length] = 0x00;
    assert.throws(() => decodeHandleTableSnapshotBytes(withTrailing), RangeError);

    // Reject invalid concealedStackHandles transit ordinal != 0 on decode
    const badTransitSnap: SerializedHandleTableState = {
      ...snap,
      concealedStackHandles: [[4, 1, 1, 0]],
    };
    const badTransitBytes = encodeHandleTableSnapshotBytes(badTransitSnap);
    assert.throws(() => decodeHandleTableSnapshotBytes(badTransitBytes), RangeError);
  });

  it("proves worst-case adversarial occupancy stays strictly <= 11,264 B/seat", () => {
    const table = new EphemeralHandleTable("hegemony");
    const tplOrdById = new Map<string, number>();
    const tplIdByOrd: string[] = [];

    // Push all 10 next ordinals near MAX_ALIAS_ORDINAL so every aliasOrdinal takes full 4 B LEB128
    const baseAliasOrd = MAX_ALIAS_ORDINAL - 1_000;
    for (const kind of ALIAS_KINDS) {
      table._setNextOrdinal(kind, baseAliasOrd);
    }

    // Worst-case mutual-exclusion partition: u_rev = 125, k_cs = 125, c = 125
    const baseRawSeq = MAX_RAW_SEQ - 1_000;
    for (let i = 0; i < 125; i += 1) {
      table.toAlias("unit", `unit_hegemony_${baseRawSeq + i}`);
    }
    // 125 concealed stacks across valid location families (96 surface + 29 orbit_unintercepted)
    for (let i = 0; i < 96; i += 1) {
      table.toAlias("concealedStack", `surface_environ:${i}`, {
        firstObservedSeq: MAX_RAW_SEQ,
      });
    }
    for (let i = 0; i < 29; i += 1) {
      table.toAlias("concealedStack", `orbit_unintercepted:${i}`, {
        firstObservedSeq: MAX_RAW_SEQ,
      });
    }
    // 125 non-empty concealed cargo carriers
    for (let i = 0; i < 125; i += 1) {
      table.syncCargoCarrierLifecycle(i, i, 1);
    }

    // Non-unit entityAliases: 160 active groups + 64 active reinf = 224
    for (let i = 0; i < 160; i += 1) {
      table.toAlias("group", `grp_hegemony_${baseRawSeq + i}`);
    }
    for (let i = 0; i < 64; i += 1) {
      table.toAlias("reinf", `reinf_${baseRawSeq + i}`);
    }

    // 64 substitutes
    for (let i = 0; i < 64; i += 1) {
      const tplId = `sub_tpl_${i}`;
      tplOrdById.set(tplId, i);
      tplIdByOrd.push(tplId);
      table.toAlias("substitute", `sub_${tplId}_${baseRawSeq + i}`, { templateId: tplId });
    }

    // 314 active drift entries (250 unit-bearing + 64 transport-only)
    for (let i = 0; i < 314; i += 1) {
      table.toAlias("drift", `drift_${baseRawSeq + i}`);
    }

    // 120 typedScopeAliases: 8 batch + 96 domino + 16 transient scopes
    for (let i = 0; i < 8; i += 1) {
      table.toAlias("batch", `batch_${baseRawSeq + i}`);
    }
    for (let i = 0; i < 96; i += 1) {
      table.toAlias("domino", `domino_${baseRawSeq + i}`);
    }
    for (let i = 0; i < 16; i += 1) {
      table.toAlias("scope", `battle_${baseRawSeq + i}`);
    }

    const snapshot = serializeHandleTableState(table, tplOrdById);
    const measuredBytes = measureSerializedHandleTableBytes(snapshot);
    const encoded = encodeHandleTableSnapshotBytes(snapshot);

    assert.equal(measuredBytes, encoded.byteLength);
    assert.ok(
      measuredBytes <= MAX_HANDLE_TABLE_BYTES_PER_SEAT,
      `Worst-case serialized handle table (${measuredBytes} B) exceeded ${MAX_HANDLE_TABLE_BYTES_PER_SEAT} B/seat budget.`,
    );

    // Verify full binary decode + restore succeeds at worst-case occupancy
    const decoded = decodeHandleTableSnapshotBytes(encoded);
    const restored = restoreHandleTableState(decoded, tplIdByOrd);
    assert.equal(restored.entriesForKind("unit").length, 125);
    assert.equal(restored.entriesForKind("group").length, 160);
    assert.equal(restored.entriesForKind("reinf").length, 64);
    assert.equal(restored.entriesForKind("substitute").length, 64);
    assert.equal(restored.entriesForKind("drift").length, 314);
    assert.equal(restored.entriesForKind("batch").length, 8);
    assert.equal(restored.entriesForKind("domino").length, 96);
    assert.equal(restored.entriesForKind("scope").length, 16);
    assert.equal(restored.entriesForKind("concealedStack").length, 125);
    assert.equal(restored.entriesForKind("concealedCargoCarrier").length, 125);
  });
});
