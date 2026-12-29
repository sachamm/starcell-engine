import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import {
  AI_DIFFICULTY_META,
  AI_PERSONALITY_META,
  createStarSystemAiAgent,
  type AiDifficulty,
  type AiPersonality,
} from "../../engine/ai/index.js";
import type { Role } from "../../engine/core/client.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { createStarSystemSession } from "../../engine/rules/star-system.js";

const SANDBOX_DIR = path.resolve(process.cwd(), "examples/minimal-sandbox");

test("AI difficulty and personality metadata covers all profiles", () => {
  assert.deepEqual(
    AI_DIFFICULTY_META.map((d) => d.id),
    ["novice", "standard", "veteran", "expert"],
  );
  assert.ok(AI_PERSONALITY_META.length >= 6);
});

test("all AI difficulties and personalities play legally and deterministically across both roles", async () => {
  const loaded = loadCampaignPackFromDir(SANDBOX_DIR);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;

  const difficulties: readonly AiDifficulty[] = ["novice", "standard", "veteran", "expert"];
  const pairings: readonly { readonly role: Role; readonly personality: AiPersonality }[] = [
    { role: "insurgent", personality: "balanced" },
    { role: "insurgent", personality: "shadow_cell" },
    { role: "insurgent", personality: "mass_uprising" },
    { role: "hegemony", personality: "balanced" },
    { role: "hegemony", personality: "iron_garrison" },
    { role: "hegemony", personality: "hunter_killer" },
    { role: "hegemony", personality: "political_technocrat" },
  ];

  for (const difficulty of difficulties) {
    for (const pair of pairings) {
      const session = createStarSystemSession(
        loaded.value,
        "scn_spark",
        `diff-${difficulty}-${pair.personality}`,
      );
      const insAgent = createStarSystemAiAgent({
        id: "ins_ai",
        role: "insurgent",
        seed: `seed-ins-${difficulty}-${pair.personality}`,
        difficulty: pair.role === "insurgent" ? difficulty : "standard",
        personality: pair.role === "insurgent" ? pair.personality : "balanced",
      });
      const hegAgent = createStarSystemAiAgent({
        id: "heg_ai",
        role: "hegemony",
        seed: `seed-heg-${difficulty}-${pair.personality}`,
        difficulty: pair.role === "hegemony" ? difficulty : "standard",
        personality: pair.role === "hegemony" ? pair.personality : "balanced",
      });

      let steps = 0;
      while (steps < 30) {
        const insView = await session.insurgentClient.getView();
        const hegView = await session.hegemonyClient.getView();
        if (insView.observed.phase === "game_over") break;
        const insPrompts = insView.observed.visiblePrompts ?? [];
        const hegPrompts = hegView.observed.visiblePrompts ?? [];

        if (insPrompts.length > 0) {
          const prompt = insPrompts[0]!;
          const legal = session.kernel.intents.legalFor(insView.observed, prompt, insView.catalog);
          const action = insAgent.selectDecision({
            observed: insView.observed,
            prompt,
            legal,
            catalog: insView.catalog,
            queries: session.queries,
          });
          const res = await session.insurgentClient.submit({
            expectedView: insView.view,
            promptId: prompt.promptId,
            action,
          });
          assert.equal(
            res.ok,
            true,
            `Illegal action from ${difficulty}/${pair.personality} (insurgent) on ${prompt.kind}: ${res.ok ? "" : res.message}`,
          );
          steps += 1;
        } else if (hegPrompts.length > 0) {
          const prompt = hegPrompts[0]!;
          const legal = session.kernel.intents.legalFor(hegView.observed, prompt, hegView.catalog);
          const action = hegAgent.selectDecision({
            observed: hegView.observed,
            prompt,
            legal,
            catalog: hegView.catalog,
            queries: session.queries,
          });
          const res = await session.hegemonyClient.submit({
            expectedView: hegView.view,
            promptId: prompt.promptId,
            action,
          });
          assert.equal(
            res.ok,
            true,
            `Illegal action from ${difficulty}/${pair.personality} (hegemony) on ${prompt.kind}: ${res.ok ? "" : res.message}`,
          );
          steps += 1;
        } else {
          break;
        }
      }
      assert.ok(steps > 0);
    }
  }
});

test("expert AI is deterministic across identical seeds", async () => {
  const loaded = loadCampaignPackFromDir(SANDBOX_DIR);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;
  const campaign = loaded.value;

  async function runSequence(): Promise<string[]> {
    const session = createStarSystemSession(campaign, "scn_spark", "det-match-seed");
    const ins = createStarSystemAiAgent({
      id: "i",
      role: "insurgent",
      seed: "det-ins",
      difficulty: "expert",
    });
    const heg = createStarSystemAiAgent({
      id: "h",
      role: "hegemony",
      seed: "det-heg",
      difficulty: "expert",
    });
    const picked: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const iv = await session.insurgentClient.getView();
      const hv = await session.hegemonyClient.getView();
      const ip = iv.observed.visiblePrompts ?? [];
      const hp = hv.observed.visiblePrompts ?? [];
      if (ip.length > 0) {
        const prompt = ip[0]!;
        const legal = session.kernel.intents.legalFor(iv.observed, prompt, iv.catalog);
        const action = ins.selectDecision({
          observed: iv.observed,
          prompt,
          legal,
          catalog: iv.catalog,
          queries: session.queries,
        });
        picked.push(JSON.stringify(action));
        await session.insurgentClient.submit({
          expectedView: iv.view,
          promptId: prompt.promptId,
          action,
        });
      } else if (hp.length > 0) {
        const prompt = hp[0]!;
        const legal = session.kernel.intents.legalFor(hv.observed, prompt, hv.catalog);
        const action = heg.selectDecision({
          observed: hv.observed,
          prompt,
          legal,
          catalog: hv.catalog,
          queries: session.queries,
        });
        picked.push(JSON.stringify(action));
        await session.hegemonyClient.submit({
          expectedView: hv.view,
          promptId: prompt.promptId,
          action,
        });
      } else {
        break;
      }
    }
    return picked;
  }

  const runA = await runSequence();
  const runB = await runSequence();
  assert.deepEqual(runA, runB);
});
