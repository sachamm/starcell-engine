import { expect, test, type Page } from "@playwright/test";

const url = "/?mode=live&scenario=scn_stress_province&role=hegemony&seed=province";

// Change the authoritative input before bootstrap, never a projected view.
// Keep the same public setup and viewer in two independent browser contexts.
async function world(page: Page, variant: boolean, mutant = "") {
  const consoleLog: string[] = [], network: string[] = [];
  page.on("console", m => consoleLog.push(m.type() + ":" + m.text()));
  page.on("pageerror", e => consoleLog.push(e.message));
  page.on("request", r => network.push([r.method(), r.url(), r.postData() ?? ""].join(" ")));
  await page.route("**/app/main.tsx", async route => {
    const response = await route.fetch();
    const body = (await response.text())
      .replace("const initial = createProvinceInitialState", "let initial = createProvinceInitialState")
      .replace("const host = new LocalGameHost(initial", `
        initial = structuredClone(initial);
        const other = ${variant};
        const board = initial.board, province = board.province;
        const clockTwin = structuredClone(initial);
        clockTwin.revision = other ? 31 : 30;
        clockTwin.actionLog.length = other ? 29 : 28;
        window.projectClock = project => {
          const { revision, actionCount } = project(clockTwin, "hegemony");
          return { revision, actionCount };
        };
        initial.rng.seed = (other ? "b" : "a").repeat(64);
        province.hq.locationPlanetId = "pln_01";
        province.hq.locationEnvironId = other ? "env_02" : "env_03";
        province.hq.insurgentPrivateBalance = other ? 7 : 8;
        province.economy.forcePointsByRole.insurgent = province.hq.insurgentPrivateBalance;
        const combat = structuredClone(initial);
        const unit = combat.board.units.unit_hegemony_2;
        Object.assign(unit, { status: "on_map", revealed: false, environId: "env_01",
          originEnvironId: "env_01", templateId: other ? "unit_heg_patrol" : "unit_heg_line" });
        const battlefield = new LocalGameHost(combat, { kernel, humanRole: "insurgent", sessionMode: "solo" });
        window.stack = battlefield.getObservedStateV2("insurgent").planets[0].environs[0].military;
        board.possessions.pos_precision_rifle = { id: "pos_precision_rifle", zone: other ? "deck" : "removed",
          ownerOperativeId: null, confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null };
        const host = new LocalGameHost(initial`)
      .replace("aiDriver.onStatusChange(publication.updateStatus);", `
        Object.assign(window, { probeSeat: publication, probeStorage: wrappedStorage });
        aiDriver.onStatusChange(publication.updateStatus);`);
    await route.fulfill({ response, body });
  });
  if (mutant === "network") await page.route("**/hq.sweep?*", r => r.fulfill({ status: 204 }));
  await page.goto(url);
  await expect(page.getByRole("button", { name: "Auto-Deploy" })).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByTestId("aria-live-region")).toHaveText("Saved snapshot.");
  const client = await page.evaluate(async ({ variant, mutant }) => {
    const { probeSeat, probeStorage } = window as any;
    const projected = structuredClone(await probeSeat.playerSession.getSnapshot());
    const exported = (await probeStorage.exportSave()).encoded;
    const save = JSON.parse(exported.slice(5));
    // Insert one fault before the corresponding browser collector reads it.
    switch (mutant) {
      case "aria": document.body.setAttribute("aria-label", "inTransitDetail env_02"); break;
      case "dom": document.body.append("unit_heg_patrol 1 SP"); break;
      case "local": localStorage.setItem("treasury", "7"); break;
      case "consoleLog": console.warn("revision=31 actionCount=29 seed=" + "b".repeat(64)); break;
      case "projected": projected.setupPool[0].id = "unit_hegemony_1"; break;
      case "title": document.title += "event_b:grp_7"; break;
      case "exported": save.privateBlock = save.privateBlock.slice(4); break;
      case "network": await fetch("/hq.sweep?owner=chr_ins_01"); break;
    }
    const resource = (suffix: string) => performance.getEntriesByType("resource")
      .find(r => r.name.endsWith(suffix))!.name;
    const { projectStateForSide } = await import(resource("/core/projection/index.ts"));
    const { revision, actionCount } = (window as any).projectClock(projectStateForSide);
    const { projectPrompts } = await import(resource("/core/projection/prompts.ts"));
    const prompts = ["event.chooseOption", "missions.chooseTarget", "search.respond", "hq.sweep"].map(kind =>
      projectPrompts({
        board: { province: { clock: { activeRole: "insurgent" } } },
        activeDecisionWindow: { mode: "single", prompt: {
          role: "hegemony", promptId: "viewer", kind,
          context: { environId: "env_02", groupId: variant ? "grp_7" : "grp_8",
            missionCode: variant ? "E" : "I", eventId: variant ? "event_a" : "event_b",
            undetectedOwnerId: variant ? "chr_ins_01" : "chr_ins_02", possessionDeckNonEmpty: variant },
        } },
      }, "hegemony"));
    const publicBundle = (await import(resource("virtual:starcell-campaign-public"))).BUNDLED_PUBLIC_CAMPAIGN_PACK;
    let workerSource = await (await fetch(new URL("/worker/ai-worker.ts?worker_file&type=module", location.href))).text();
    if (mutant === "workerSource") workerSource += "chr_ins_08";
    return { revision, actionCount, stack: (window as any).stack, projected, prompts, publicBundle, workerSource, exported: mutant === "exported" ? "scv3:" + JSON.stringify(save) : exported };
  }, { variant, mutant });
  const visible = await page.evaluate(async mutant => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("starcell_saves_v1");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    if (mutant === "indexed")
      db.transaction("storage_meta", "readwrite").objectStore("storage_meta").put("pos_precision_rifle", "deck");
    const stores = await Promise.all([...db.objectStoreNames].map(async name => {
      const store = db.transaction(name).objectStore(name);
      const keys = store.getAllKeys(), values = store.getAll();
      return new Promise<[string, unknown[]]>((resolve, reject) => {
        values.onsuccess = () => resolve([name, keys.result.map((key, i) => [key, values.result[i]])]);
        values.onerror = () => reject(values.error);
      });
    }));
    db.close();
    return {
      dom: document.body.textContent, title: document.title,
      aria: [...document.querySelectorAll("*")].flatMap(el => [...el.attributes]
        .filter(a => a.name.startsWith("aria-") || a.name === "title").map(a => [a.name, a.value])),
      local: Object.fromEntries(Object.entries(localStorage).sort()),
      indexed: JSON.stringify(Object.fromEntries(stores), (_, value) =>
        value instanceof Map || value instanceof Set ? [...value] : value),
    };
  }, mutant);
  return { ...visible, ...client, consoleLog: consoleLog.sort(), network: network.sort() };
}

type Surface = Awaited<ReturnType<typeof world>>;

// Only private bytes and fresh publication nonces are opaque. Preserve exact
// public payloads, padding length, header fields and every storage key.
function normalize(surface: Surface) {
  return JSON.parse(JSON.stringify(surface, (_, value) => {
    if (typeof value !== "string") return value;
    if (value.startsWith('{"') && value.includes("quick_saves")) return JSON.parse(value);
    if (!value.startsWith("scv3:")) return value;
    const save = JSON.parse(value.slice(5));
    const { publicationId, ...header } = save.header;
    return { ...save, header, publicationLength: publicationId.length, privateBlock: save.privateBlock.length };
  }));
}

function leaks(a: Surface, b: Surface) {
  const left = normalize(a), right = normalize(b);
  return Object.keys(left).filter(key => JSON.stringify(left[key]) !== JSON.stringify(right[key]));
}

test("browser NI twins detect each independent client leak", async ({ browser, page, baseURL }) => {
  test.setTimeout(90_000);
  const twin = await browser.newPage({ baseURL });
  try {
    const [a, b] = await Promise.all([world(page, false), world(twin, true)]);
    expect(a.actionCount).toBe(0);
    expect(a.prompts.map(p => p.visiblePrompts[0].kind)).toEqual([
      "event.chooseOption", "missions.chooseTarget", "search.respond", "hq.sweep",
    ]);
    expect(a.stack[0].kind).toBe("concealed_stack");
    expect(a.projected.tier).toBe("province");
    expect(a.projected.setupPool[0].id).toMatch(/^vh_u_/);
    expect(a.projected.hq).not.toHaveProperty("inTransitDetail");
    expect(a.projected.hq).not.toHaveProperty("locationEnvironId");
    expect(a.projected.economy.forcePointsByRole).not.toHaveProperty("insurgent");
    expect(a.workerSource).toContain("handleAiWorkerMessage");
    expect(a.publicBundle.manifest.id).toBe("galactic-stress-sandbox");
    for (const surface of [a, b]) {
      expect(JSON.stringify(surface).includes("b".repeat(64))).toBe(false);
      expect(surface.indexed.includes("scv3:")).toBe(true);
      expect(surface.exported.startsWith("scv3:")).toBe(true);
      expect(JSON.parse(surface.exported.slice(5)).privateBlock.length).toBe(349_528);
      expect(JSON.stringify(surface).includes("solo_v1:")).toBe(false);
      expect(JSON.stringify([surface.publicBundle, surface.workerSource])).not.toContain("chr_ins_08");
    }
    expect(leaks(a, b)).toEqual([]);
    const mutants = {
      aria: "HQ location and inTransitDetail",
      dom: "concealed template and strength",
      local: "private FP treasury",
      indexed: "unrevealed possession",
      consoleLog: "global revision, actionCount and rng.seed",
      projected: "raw ID replaces viewer alias",
      title: "non-phasing mission option",
      exported: "variable privateBlock",
      workerSource: "private worker sentinel",
      network: "search.respond / hq.sweep undetected owner",
    };
    for (const [channel, name] of Object.entries(mutants)) {
      await test.step(name, async () => {
        const injected = await browser.newPage({ baseURL });
        try {
          const result = await world(injected, true, channel);
          expect(leaks(a, result)).toEqual([channel]);
        } finally { await injected.close(); }
      });
    }
    expect(leaks(a, { ...b, exported: "solo_v1:" + b.exported })).toEqual(["exported"]);
  } finally { await twin.close(); }
});

test("releaseAt masks early worker completion and terminal outcomes across UI-NI-ERROR paths", async ({ page }) => {
  await page.goto(url);
  await expect(page.getByRole("button", { name: "Auto-Deploy" })).toBeVisible();
  const pairs = await page.evaluate(async () => {
    const path = "/view-model/solo-controller.ts";
    const { createHumanSeatPublicationAdapter, createSoloSessionStorageWrapper } = await import(path);
    async function run(early: boolean, v2: boolean, concede: boolean) {
      const role = "insurgent", kind = "space.allocateLosses";
      const action = { kind, payload: { losses: [] } };
      const expectedView = { role, revision: 1 };
      const prompt = { role, kind, promptId: "human", context: { availableKinds: [kind] } };
      let now = 0, terminal = false, sends = 0, concessions = 0, exports = 0, updates = 0;
      let tick!: () => void, notify!: (u: unknown) => void;
      const getView = async () => ({
        view: { role, revision: terminal ? 2 : 1 },
        observed: { phase: terminal ? "game_over" : "space", visiblePrompts: terminal ? [] : [prompt] },
        catalog: {},
      });
      const send = async () => { sends++; return { ok: false, code: "MATCH_TERMINATED" }; };
      const adapter = createHumanSeatPublicationAdapter({
        now: () => now,
        scheduler: { schedule(cb: () => void, ms: number) { tick = cb; return ms; }, cancel() {} },
        client: {
          role, getView, subscribe(fn: typeof notify) { notify = fn; return () => {}; },
          getEvents: async () => [{ seq: terminal ? 2 : 1 }],
          getUndoStatus: async () => ({ terminal }),
          getRetainedPlaybackWindow: async () => ({ latestObsSeq: terminal ? 2 : 1 }),
          submit: send, undo: send, rewindPhase: send,
        },
        session: {
          role, subscribe: () => () => {},
          getActiveDecision: async () => terminal ? null : { kind, decisionToken: "human" },
          getSnapshot: async () => ({ obsSeq: terminal ? 2 : 1 }),
          getObservationBatch: async () => ({ toSeq: terminal ? 2 : 1, events: [] }),
          getPostMatchDisclosure: async () => terminal ? { outcome: { reason: "finished" } } : null,
          submitDecision: send,
          concede: async () => { concessions++; return { ok: true }; },
        },
        validate: () => true,
      });
      const { barrier, client, playerSession } = adapter;
      const statuses: string[] = [];
      client.subscribe(() => updates++);
      adapter.onAiStatusChange((status: { message: string }) => statuses.push(status.message));
      barrier.begin(100);
      if (early) {
        terminal = true;
        notify({ ...await getView(), beats: [] });
        adapter.updateStatus({ state: "idle", message: "finished", failures: 0 });
      }
      const storage = createSoloSessionStorageWrapper({
        exportSave: async () => { exports++; return { encoded: "scv3:queued" }; },
      }, {}, undefined, undefined, undefined, barrier);
      const saved = storage.exportSave();
      const submit = (stale = false) => v2
        ? playerSession.submitDecision({ decisionToken: stale ? "old" : "human", action })
        : client.submit({ action, expectedView: stale ? { role, revision: 0 } : expectedView, promptId: "human" });
      const errors = [
        await client.undo(expectedView), await client.rewindPhase(expectedView),
        await client.focusHubTab("hq.sweep"), await client.focusHubTab(kind), await submit(true),
      ];
      const accepted = concede ? undefined : await submit();
      const duplicate = concede ? undefined : await submit();
      let resolved = false;
      const result = concede ? playerSession.concede().then(() => { resolved = true; }) : undefined;
      now = 99;
      tick();
      await Promise.resolve();
      const before = {
        statuses: [...statuses], errors, accepted, duplicate, sends, exports, concessions, resolved, updates,
        remaining: barrier.remaining(), view: await client.getView(), events: await client.getEvents(0),
        undo: await client.getUndoStatus(), playback: await client.getRetainedPlaybackWindow(),
        decision: await playerSession.getActiveDecision(), disclosure: await playerSession.getPostMatchDisclosure(),
        snapshot: await playerSession.getSnapshot(), batch: await playerSession.getObservationBatch(),
      };
      now = 100;
      tick();
      await Promise.all([result, saved]);
      adapter.dispose();
      return { before, after: { sends, concessions, exports, resolved, updates } };
    }
    return Promise.all([[false, false], [true, false], [true, true]].map(async ([v2, concede]) =>
      ({ v2, concede, pending: await run(false, v2, concede), early: await run(true, v2, concede) })));
  });
  for (const { pending, early, v2, concede } of pairs) {
    const before = pending.before;
    expect(early.before).toEqual(before);
    expect(before).toMatchObject({ remaining: 1, sends: 0, exports: 0, concessions: 0, updates: 0,
      disclosure: null, resolved: false, snapshot: { obsSeq: 1 }, playback: { latestObsSeq: 1 } });
    const code = v2 ? "INVALID_DECISION_TOKEN" : "STALE_REVISION";
    expect(before.errors).toMatchObject([{ code: "STALE_REVISION" }, { code: "STALE_REVISION" }, false, true, { code }]);
    expect(before.statuses).toContain("Save queued");
    if (concede) {
      expect(before.statuses.at(-1)).toBe("Conceding...");
      expect(pending.after.concessions).toBe(1);
      expect(early.after.concessions).toBe(0);
    } else {
      expect(before.accepted).toEqual({ ok: true, awaitingPeer: true });
      expect(before.duplicate).toMatchObject({ ok: false, code });
    }
    for (const world of [pending, early]) {
      expect(world.after).toMatchObject({ sends: concede ? 0 : 1, exports: 1, resolved: concede });
    }
    expect(early.after.updates).toBe(1);
    // A premature terminal publication or error must distinguish the worlds.
    const differs = (candidate: typeof before) => JSON.stringify(candidate) !== JSON.stringify(before);
    expect(differs(early.before)).toBe(false);
    expect(differs({ ...early.before, updates: 1 })).toBe(true);
    expect(differs({ ...early.before, errors: [{ code: "MATCH_TERMINATED" }] })).toBe(true);
  }
});
