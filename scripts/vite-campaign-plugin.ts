import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Plugin, ResolvedConfig } from "vite";
import type { CampaignManifest, CampaignPack, FactionsDef } from "../engine/core/campaign.js";
import { publicScenarioSummary, type PublicScenarioSummary } from "../engine/core/catalog.js";
import { loadCampaignPackFromDir } from "../engine/loader/node.js";
import { resolveContainedNoSymlinks } from "../engine/loader/fs-utils.js";
import { sanitizeSvgContent } from "./sanitize-svg.js";

export const VIRTUAL_CAMPAIGN_ID = "virtual:starcell-campaign";
export const VIRTUAL_CAMPAIGN_PUBLIC_ID = "virtual:starcell-campaign-public";
export const VIRTUAL_CAMPAIGN_HOST_ID = "virtual:starcell-campaign-host";

const RESOLVED_VIRTUAL_ID = `\0${VIRTUAL_CAMPAIGN_ID}`;
const RESOLVED_VIRTUAL_PUBLIC_ID = `\0${VIRTUAL_CAMPAIGN_PUBLIC_ID}`;
const RESOLVED_VIRTUAL_HOST_ID = `\0${VIRTUAL_CAMPAIGN_HOST_ID}`;
const ASSET_PREFIX = "campaign-assets";

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".svg": "image/svg+xml; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

export interface PublicCampaignPackBundle {
  readonly manifest: CampaignManifest;
  readonly factions: FactionsDef;
  readonly scenarios: readonly PublicScenarioSummary[];
}

/**
 * Projects a full `CampaignPack` down to its strictly public UI subset.
 * Strips all private scenario fields (`startingForces`, `reinforcements`,
 * `reserveOperativeIds`, `startingInsurgentDeploymentPlanetIds`, `secretBase` /
 * hidden placements, `events` deck order, `planetarySecrets`, etc.).
 */
export function buildPublicCampaignPack(pack: CampaignPack): PublicCampaignPackBundle {
  return {
    manifest: pack.manifest,
    factions: pack.factions,
    scenarios: pack.scenarios.map(publicScenarioSummary),
  };
}

function collectSafeAssets(
  rootDir: string,
  subDirAbs: string,
  out: Map<string, string>,
): void {
  if (!existsSync(subDirAbs)) {
    return;
  }
  const stat = lstatSync(subDirAbs);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return;
  }
  for (const entry of readdirSync(subDirAbs)) {
    const abs = path.join(subDirAbs, entry);
    const childStat = lstatSync(abs);
    if (childStat.isSymbolicLink()) {
      continue;
    }
    if (childStat.isDirectory()) {
      collectSafeAssets(rootDir, abs, out);
    } else if (childStat.isFile()) {
      const ext = path.extname(entry).toLowerCase();
      if (ext !== ".svg" && ext !== ".json") {
        continue;
      }
      const rel = path.relative(rootDir, abs).replaceAll("\\", "/");
      if (rel === "assets/SOURCES.md") {
        continue;
      }
      if (ext === ".svg") {
        const violations = sanitizeSvgContent(rel, readFileSync(abs, "utf8"));
        if (violations.length > 0) {
          throw new Error(
            `Campaign SVG sanitization failed for "${rel}":\n${violations.join("\n")}`,
          );
        }
      }
      out.set(rel, abs);
    }
  }
}

export interface StarcellCampaignVitePluginOptions {
  readonly defaultCampaignDir?: string;
}

interface LoadedCampaignBundle {
  readonly hostCode: string;
  readonly publicCode: string;
  readonly assets: Map<string, string>;
}

/**
 * Generic Vite plugin that validates and bundles any conforming campaign pack
 * referenced by `STARCELL_CAMPAIGN_DIR` (falling back to `examples/minimal-sandbox`).
 * Serves `virtual:starcell-campaign-public` (stripped public subset),
 * `virtual:starcell-campaign-host` (full host pack), and preserves
 * `virtual:starcell-campaign` for backwards compatibility during W6 migration.
 * Keeps all Node/filesystem logic strictly inside the Vite build plugin.
 */
export function starcellCampaignPlugin(
  options: StarcellCampaignVitePluginOptions = {},
): Plugin {
  let config: ResolvedConfig | null = null;
  let cached: LoadedCampaignBundle | null = null;

  const loadCampaign = (isBuild: boolean): LoadedCampaignBundle => {
    const envDir = process.env["STARCELL_CAMPAIGN_DIR"]?.trim();
    const rootDir = config?.root ? path.resolve(config.root, "../..") : process.cwd();
    const resolvedDir = path.resolve(
      envDir && envDir.length > 0
        ? envDir
        : (options.defaultCampaignDir ?? path.join(rootDir, "examples/minimal-sandbox")),
    );

    const loaded = loadCampaignPackFromDir(resolvedDir);
    if (!loaded.ok) {
      throw new Error(
        `STARCELL_CAMPAIGN_DIR validation failed (${resolvedDir}):\n${loaded.errors.join("\n")}`,
      );
    }
    const pack = loaded.value;
    const assetsRel = (pack.manifest.paths.assets ?? "assets").replace(/\/+$/, "");
    const assetsDirRes = resolveContainedNoSymlinks(resolvedDir, assetsRel);
    const assets = new Map<string, string>();
    if (assetsDirRes.ok) {
      collectSafeAssets(resolvedDir, assetsDirRes.absPath, assets);
    }

    let themeTokens: Readonly<Record<string, string>> | null = null;
    const themeTokensRel = `${assetsRel}/ui/theme-tokens.json`;
    const themeAbs = assets.get(themeTokensRel);
    if (themeAbs !== undefined) {
      const parsed: unknown = JSON.parse(readFileSync(themeAbs, "utf8"));
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        themeTokens = parsed as Readonly<Record<string, string>>;
      }
    }

    const assetMap: Record<string, string> = {};
    for (const rel of assets.keys()) {
      assetMap[rel] = isBuild ? `./${ASSET_PREFIX}/${rel}` : `/${ASSET_PREFIX}/${rel}`;
    }

    const isProductCampaign =
      pack.manifest.id !== "minimal-sandbox" && pack.manifest.id !== "galactic-stress-sandbox";
    const publicPack = buildPublicCampaignPack(pack);

    const sharedExports = [
      `export const BUNDLED_THEME_TOKENS = ${JSON.stringify(themeTokens)};`,
      `export const BUNDLED_ASSET_MAP = ${JSON.stringify(assetMap)};`,
      `export const IS_PRODUCT_CAMPAIGN = ${JSON.stringify(isProductCampaign)};`,
    ];

    const hostCode = [
      `export const BUNDLED_CAMPAIGN_PACK = ${JSON.stringify(pack)};`,
      ...sharedExports,
    ].join("\n");

    const publicCode = [
      `export const BUNDLED_PUBLIC_CAMPAIGN_PACK = ${JSON.stringify(publicPack)};`,
      ...sharedExports,
    ].join("\n");

    return { hostCode, publicCode, assets };
  };

  const ensureLoaded = (isBuild: boolean): LoadedCampaignBundle => {
    if (cached === null) {
      cached = loadCampaign(isBuild);
    }
    return cached;
  };

  return {
    name: "starcell-campaign-loader",
    configResolved(resolved) {
      config = resolved;
      cached = null;
    },
    resolveId(id) {
      if (id === VIRTUAL_CAMPAIGN_PUBLIC_ID) {
        return RESOLVED_VIRTUAL_PUBLIC_ID;
      }
      if (id === VIRTUAL_CAMPAIGN_HOST_ID) {
        return RESOLVED_VIRTUAL_HOST_ID;
      }
      if (id === VIRTUAL_CAMPAIGN_ID) {
        return RESOLVED_VIRTUAL_ID;
      }
      return null;
    },
    load(id) {
      if (
        id !== RESOLVED_VIRTUAL_PUBLIC_ID &&
        id !== RESOLVED_VIRTUAL_HOST_ID &&
        id !== RESOLVED_VIRTUAL_ID
      ) {
        return null;
      }
      const isBuild = config?.command === "build";
      const loaded = ensureLoaded(isBuild);
      if (id === RESOLVED_VIRTUAL_PUBLIC_ID) {
        return loaded.publicCode;
      }
      return loaded.hostCode;
    },
    configureServer(server) {
      server.middlewares.use(`/${ASSET_PREFIX}/`, (req, res, next) => {
        const loaded = ensureLoaded(false);
        const rawPath = (req.url ?? "").split("?")[0] ?? "";
        let decoded: string;
        try {
          decoded = decodeURIComponent(rawPath).replace(/^\/+/, "");
        } catch {
          res.statusCode = 400;
          res.end("Bad request");
          return;
        }
        const safeAbsPath = loaded.assets.get(decoded);
        if (safeAbsPath === undefined) {
          next();
          return;
        }
        const ext = path.extname(safeAbsPath).toLowerCase();
        const mime = MIME_BY_EXT[ext];
        if (mime === undefined) {
          res.statusCode = 403;
          res.end("Unsupported asset type");
          return;
        }
        try {
          const stat = lstatSync(safeAbsPath);
          if (stat.isSymbolicLink() || !stat.isFile()) {
            res.statusCode = 403;
            res.end("Forbidden");
            return;
          }
          res.setHeader("Content-Type", mime);
          res.setHeader("X-Content-Type-Options", "nosniff");
          res.end(readFileSync(safeAbsPath));
        } catch {
          res.statusCode = 404;
          res.end("Not found");
        }
      });
    },
    generateBundle() {
      if (config?.command !== "build") {
        return;
      }
      const loaded = ensureLoaded(true);
      for (const [rel, absPath] of loaded.assets.entries()) {
        this.emitFile({
          type: "asset",
          fileName: `${ASSET_PREFIX}/${rel}`,
          source: readFileSync(absPath),
        });
      }
    },
  };
}
