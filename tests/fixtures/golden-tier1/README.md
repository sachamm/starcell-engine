# Tier 1 replay and save baselines

Recorded with engine and example files identical to commit
`17820323ca3ee1cc0502ea7b8641a0439a58910a`. The recording checkout at
`2d7b48b` added only the plan. Keep these files fixed when changing the engine.

All runs use `examples/minimal-sandbox`, scenario `scn_spark`, and seed
`golden` except for reaction, escape and allocated, which use `golden0`.
The seeds in replay headers are normalized. Use `start` in [setup.ts](setup.ts)
to reproduce each revision zero. Only missions starts at normal setup.
The other runs install a focused board and frame before host bootstrap,
so they require that same starting position for replay and import.

| Recording | Position and actions |
| --- | --- |
| missions | Both seats used the heuristic agent with seed `golden`. Undo the first mission rearrangement, repeat it and play through the first two bonus orders. |
| escort | A mobile unit guards a prisoner at origin. Fire the destination base at the escort and preserve the original prisoner location after landing. |
| purchase | Buy one urban garrison and stop at the next placement prompt. |
| squad | Resolve the first squad round against one operative. |
| reaction | Declare the surviving defender's rifle during reaction combat. |
| mission-item, military-item | Use the cache in the second round at engage and posture respectively. Its activation windows include mission and movement and exclude search. |
| escape, allocated | Attempt inactive-only escape with two active defenders and one inactive defender. Save at the allocation prompt, then assign one wound to each active defender and save again. |
| wild | An Insurgent searcher declares the hound in Wild. Its nominal +1 search gives +0 on this tier. |
| urban | An Insurgent defender declares the cloak against military search in Urban. Tier 1 still grants +2 hiding despite the terrain condition. |

Neither search item exists in the example. Each search adds one synthetic
definition with a Wild/Fire condition to its own in-memory pack and includes
the item in Insurgent starting holdings before setup and fingerprinting.

Actions were submitted through seat clients. Each `.replay.json` is the host's
`getReplayRecord()` with state hashes for every revision. For each endpoint,
`views.json` stores `computeCanonicalHash(getObservedState(role))` for both
seats. The same storage client's `exportSave()` blob was encoded with
`encodeOpaqueSaveEnvelope` and `encodeTrustedSoloSaveEnvelope` without AI
continuation. Each envelope is one line followed by a file newline.

To reproduce the bytes on the baseline, build, construct the matching host
(use escape for allocated), run `verifyReplay` on the recorded commands, then
export as above. The test only reads these files.
