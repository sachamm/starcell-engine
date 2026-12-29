import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Plugin, ResolvedConfig } from "vite";
import { loadCampaignPackFromDir } from "../engine/loader/node.js";
import { resolveContainedNoSymlinks } from "../engine/loader/fs-utils.js";
import { sanitizeSvgContent } from "./sanitize-svg.js";

const VIRTUAL_ID = "virtual:starcell-campaign";
const RESOLVED_VIRTUAL_ID = "\0virtual:starcell-campaign";
const ASSET_PREFIX = "campaign-assets";

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".svg": "image/svg+xml; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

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

/**
 * Generic Vite plugin that validates and bundles any conforming campaign pack
 * referenced by `STARCELL_CAMPAIGN_DIR` (falling back to `examples/minimal-sandbox`).
 * Keeps all Node/filesystem logic strictly inside the Vite build plugin.
 */
export function starcellCampaignPlugin(
  options: StarcellCampaignVitePluginOptions = {},
): Plugin {
  let config: ResolvedConfig | null = null;
  let campaignDir = "";
  let cachedCode: string | null = null;
  let cachedAssets = new Map<string, string>();

  const loadCampaign = (isBuild: boolean): { readonly code: string; readonly assets: Map<string, string> } => {
    const envDir = process.env["STARCELL_CAMPAIGN_DIR"]?.trim();
    const rootDir = config?.root ? path.resolve(config.root, "../..") : process.cwd();
    const resolvedDir = path.resolve(
      envDir && envDir.length > 0
        ? envDir
        : (options.defaultCampaignDir ?? path.join(rootDir, "examples/minimal-sandbox")),
    );
    campaignDir = resolvedDir;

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

    const isProductCampaign = pack.manifest.id !== "minimal-sandbox" && pack.manifest.id !== "galactic-stress-sandbox";
    const code = [
      `export const BUNDLED_CAMPAIGN_PACK = ${JSON.stringify(pack)};`,
      `export const BUNDLED_THEME_TOKENS = ${JSON.stringify(themeTokens)};`,
      `export const BUNDLED_ASSET_MAP = ${JSON.stringify(assetMap)};`,
      `export const IS_PRODUCT_CAMPAIGN = ${JSON.stringify(isProductCampaign)};`,
    ].join("\n");

    return { code, assets };
  };

  return {
    name: "starcell-campaign-loader",
    configResolved(resolved) {
      config = resolved;
      cachedCode = null;
    },
    resolveId(id) {
      if (id === VIRTUAL_ID) {
        return RESOLVED_VIRTUAL_ID;
      }
      return null;
    },
    load(id) {
      if (id !== RESOLVED_VIRTUAL_ID) {
        return null;
      }
      const isBuild = config?.command === "build";
      const loaded = loadCampaign(isBuild);
      cachedCode = loaded.code;
      cachedAssets = loaded.assets;
      return loaded.code;
    },
    configureServer(server) {
      server.middlewares.use(`/${ASSET_PREFIX}/`, (req, res, next) => {
        if (cachedCode === null) {
          const loaded = loadCampaign(false);
          cachedCode = loaded.code;
          cachedAssets = loaded.assets;
        }
        const rawPath = (req.url ?? "").split("?")[0] ?? "";
        let decoded: string;
        try {
          decoded = decodeURIComponent(rawPath).replace(/^\/+/, "");
        } catch {
          res.statusCode = 400;
          res.end("Bad request");
          return;
        }
        const safeAbsPath = cachedAssets.get(decoded);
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
      if (cachedAssets.size === 0) {
        const loaded = loadCampaign(true);
        cachedCode = loaded.code;
        cachedAssets = loaded.assets;
      }
      for (const [rel, absPath] of cachedAssets.entries()) {
        this.emitFile({
          type: "asset",
          fileName: `${ASSET_PREFIX}/${rel}`,
          source: readFileSync(absPath),
        });
      }
    },
  };
}
