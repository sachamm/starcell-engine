# Playing Star System

Run `npm ci` and `npm run dev:ui` from the engine root for the sandbox. To
play a campaign, set `STARCELL_CAMPAIGN_DIR` to its absolute directory before
starting Vite. For example, in PowerShell

```powershell
$env:STARCELL_CAMPAIGN_DIR = "D:/Games/my-campaign"
npm run dev:ui -- --port 4280
```

Choose **Guided Tutorial** for a first game. **New Operation** lets you
review the briefing or go directly to deployment. The turn strip shows who
acts, who decides and where the current order fits. Focus or hover over a
step to see its rules. Search the Field Manual for a specific topic.

## Giving orders

- On controlled worlds, drag a force onto a numbered sector, a location
  card or a list row. Use its destination selector for keyboard play.
  Auto-fill completes unplaced forces. Recall or undo before confirming.
- With no controlled world, confirm orbital staging. The first movement
  order chooses one landing site for the whole party. Compare destinations
  before committing. Each flight checks detection separately.
- **Assign gear** confirms placements and opens the starting loadout.
  Drag gear between recipients or choose an item and then a recipient.
  Confirming deployment directly accepts the suggested equipment.
- During movement, select a piece to filter routes or drag it onto a
  destination. Check passengers and the forecast before committing.
  Mission teams, leaders and stack assignments also support direct selection.
- On large screens orders sit beside the chart. Narrow screens use a
  separate sheet with the same order choices. Escape cancels a drag or
  closes the sheet. **Roster** links each visible operative to the inspector.
- Open the VP counter for a live score breakdown and victory conditions.
  Roster filters and field log location links help trace a unit or an event.
- Settings persist playback speed, shortcuts, tooltips, artwork, master volume,
  mute and music preferences locally. The [score and artwork](media/SOURCES.md)
  work offline. Follow the action blends between First Light at setup, Outer
  Patrol during operations and Night Signal during search and missions.
  Choose a single track to keep it playing. Disable illustrated art to use
  the campaign's own portraits and briefing art.

## Development

The Preact client renders projected observations and legal actions. Edits
remain local until submission. Presentation, audio and pointer gestures
must never advance the simulation or expose hidden state.

Run `npm run check` and `npm run test:e2e`. Set `STARCELL_TEST_PORT` to a
free port when testing alongside another checkout. Set
`PLAYWRIGHT_ALL_BROWSERS=1` for Chromium, Firefox and WebKit. For a release,
run `npm run build:release -- --campaign <campaign-dir> --out <new-dir>`.
The output directory is cleared during packaging.
