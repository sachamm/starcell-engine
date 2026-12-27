# engine/loader

Campaign pack loader and validator:
- Reads `campaign.json` and referenced data directories
- Validates against `schemas/*.schema.json`
- Verifies referential integrity (system links, starting locations, mission/event references)
- Reports actionable diagnostics for campaign authors
