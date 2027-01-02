# Steam Release Checklist

1. **App & Depot IDs:** Replace `REPLACE_WITH_STEAM_APP_ID`, `REPLACE_WITH_WIN64_DEPOT_ID`, and `REPLACE_WITH_LINUX_DEPOT_ID` in the `.vdf.template` files and rename them to `.vdf`.
2. **Store Assets:** Upload generated capsules and screenshots from `steam-assets/`:
   - `capsule_main_1232x706.png` (Main Capsule)
   - `capsule_header_920x430.png` (Header Capsule)
   - `capsule_vertical_600x900.png` (Vertical Capsule)
   - `library_hero_1920x620.png` (Library Hero)
   - `app_icon_512x512.png` / `app_icon.ico` (Application Icon)
   - `screenshot_01_title.png` .. `screenshot_04_codex_decision.png` (1920x1080 Store Screenshots)
3. **Electron Packaging:** Inside the packaged `desktop/` folder, run `npm install` followed by `npm run dist:win` (and `npm run dist:linux` / `npm run dist:mac` as needed). Place `app_icon.ico` at `desktop/icon.ico` before building Windows installers.
4. **Steam Auto-Cloud:** Mirror the paths in `steam_cloud_config.json` in Steamworks -> Application -> Cloud Settings using the exact `productName` folder from the packaged campaign. Sync `<productName>/saves/*.json` with `quotaBytes` set to 150994944 (144 MiB) and `maxFiles` set to 64. Keep backups outside the sync folder.
5. **Legal & Provenance:** Confirm `THIRD_PARTY_LICENSES.txt` ships beside the executable and all campaign media provenance entries match `assets/SOURCES.md`.
6. **Pre-Release Smoke Test:** Launch the built binary offline, complete at least one Guided Tutorial or Province Operations turn, save/load a slot, open the Field Manual/Codex, and verify clean exit (`Quit` button & `F11` fullscreen toggle).
7. **SteamPipe Upload:** Run `steamcmd +login <builder> +run_app_build ./steam/app_build.vdf +quit`, verify on the `beta` branch, then promote to `default`.
