import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "@playwright/test";
import { resolveContainedNoSymlinks } from "../engine/loader/fs-utils.js";
import { loadCampaignPackFromDir } from "../engine/loader/node.js";
import { runDeckBalanceCheck } from "./check-deck-balance.js";
import { runProvenanceCheck } from "./check-provenance.js";
import { runSvgSanitizer } from "./sanitize-svg.js";

/**
 * Generic Steam / Electron release packager for any conforming Starcell Engine campaign pack.
 *
 * Usage:
 *   node dist/scripts/package-release.js --campaign <campaignDir> --out <outDir> [--skip-screenshots]
 */

interface CliOptions {
  readonly campaignDir: string;
  readonly outDir: string;
  readonly skipScreenshots: boolean;
}

interface GeneratedAssetRecord {
  readonly file: string;
  readonly width?: number;
  readonly height?: number;
  readonly bytes: number;
  readonly sha256: string;
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function parseArgs(argv: readonly string[]): CliOptions {
  let campaignDir = "";
  let outDir = "";
  let skipScreenshots = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--campaign" && i + 1 < argv.length) {
      campaignDir = path.resolve(argv[i + 1]!);
      i += 1;
    } else if (arg === "--out" && i + 1 < argv.length) {
      outDir = path.resolve(argv[i + 1]!);
      i += 1;
    } else if (arg === "--skip-screenshots") {
      skipScreenshots = true;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  if (!campaignDir || !outDir) {
    throw new Error(
      "Usage: node dist/scripts/package-release.js --campaign <dir> --out <dir> [--skip-screenshots]",
    );
  }
  return { campaignDir, outDir, skipScreenshots };
}

function sha256File(absPath: string): { readonly bytes: number; readonly sha256: string } {
  const buf = readFileSync(absPath);
  return {
    bytes: buf.byteLength,
    sha256: createHash("sha256").update(buf).digest("hex"),
  };
}

function recordAsset(baseDir: string, absPath: string, width?: number, height?: number): GeneratedAssetRecord {
  const { bytes, sha256 } = sha256File(absPath);
  return {
    file: path.relative(baseDir, absPath).replaceAll("\\", "/"),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    bytes,
    sha256,
  };
}

/**
 * Wraps a single 256x256 PNG buffer in a valid Windows ICO container (pure Node, zero native deps).
 */
function buildSinglePngIco(pngBuffer: Buffer, size = 256): Buffer {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: 1 = icon
  header.writeUInt16LE(1, 4); // count: 1 image

  const entry = Buffer.alloc(16);
  entry.writeUInt8(size >= 256 ? 0 : size, 0); // width (0 means 256)
  entry.writeUInt8(size >= 256 ? 0 : size, 1); // height (0 means 256)
  entry.writeUInt8(0, 2); // color palette
  entry.writeUInt8(0, 3); // reserved
  entry.writeUInt16LE(1, 4); // color planes
  entry.writeUInt16LE(32, 6); // bits per pixel
  entry.writeUInt32LE(pngBuffer.byteLength, 8); // image size
  entry.writeUInt32LE(6 + 16, 12); // offset

  return Buffer.concat([header, entry, pngBuffer]);
}

function startStaticServer(rootDir: string): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  const absRoot = path.resolve(rootDir);
  const server = http.createServer((req, res) => {
    const rawUrl = req.url ?? "/";
    let cleanPath: string;
    try {
      cleanPath = decodeURIComponent(rawUrl.split("?")[0] ?? "/");
    } catch {
      res.writeHead(400);
      res.end("Bad Request");
      return;
    }
    const rel = cleanPath === "/" ? "index.html" : cleanPath.replace(/^\/+/, "");
    const absPath = path.resolve(absRoot, rel);
    const relativeCheck = path.relative(absRoot, absPath);
    if (relativeCheck.startsWith("..") || path.isAbsolute(relativeCheck)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    let filePath = absPath;
    if (!existsSync(filePath) || lstatSync(filePath).isDirectory()) {
      filePath = path.join(absRoot, "index.html");
    }
    if (!existsSync(filePath)) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME_BY_EXT[ext] ?? "application/octet-stream" });
    res.end(readFileSync(filePath));
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        reject(new Error("Unexpected server address."));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((resClose, rejClose) => {
            server.close((err) => (err ? rejClose(err) : resClose()));
          }),
      });
    });
  });
}

function escapeXmlForDataUri(svgContent: string): string {
  return `data:image/svg+xml;base64,${Buffer.from(svgContent, "utf8").toString("base64")}`;
}

async function rasterizeSvgToPng(
  page: Page,
  svgPath: string,
  outPath: string,
  width: number,
  height: number,
  options: { readonly emblemFrame?: boolean; readonly accentHex?: string } = {},
): Promise<void> {
  const svgContent = readFileSync(svgPath, "utf8");
  const dataUri = escapeXmlForDataUri(svgContent);
  await page.setViewportSize({ width, height });
  const pad = Math.round(width * 0.14);
  const stroke = Math.max(4, Math.round(width * 0.025));
  const accent = options.accentHex ?? "#F0A43A";
  const html = options.emblemFrame
    ? `<!doctype html>
<html>
<head><meta charset="utf-8" /><style>
  html, body { margin: 0; padding: 0; width: ${width}px; height: ${height}px; overflow: hidden; background: #0B0F14; display: flex; align-items: center; justify-content: center; }
  .frame { width: ${width - stroke * 4}px; height: ${height - stroke * 4}px; box-sizing: border-box; background: radial-gradient(circle at 35% 30%, #1F2C39 0%, #0D131A 72%); border: ${stroke}px solid ${accent}; border-radius: ${Math.round(width * 0.12)}px; display: flex; align-items: center; justify-content: center; padding: ${pad}px; }
  img { width: 100%; height: 100%; object-fit: contain; display: block; }
</style></head>
<body><div class="frame"><img src="${dataUri}" alt="" /></div></body>
</html>`
    : `<!doctype html>
<html>
<head><meta charset="utf-8" /><style>
  html, body { margin: 0; padding: 0; width: ${width}px; height: ${height}px; overflow: hidden; background: #0B0F14; }
  img { width: ${width}px; height: ${height}px; object-fit: cover; display: block; }
</style></head>
<body><img src="${dataUri}" alt="" /></body>
</html>`;
  await page.setContent(html, { waitUntil: "load" });
  await page.waitForFunction(() => {
    const img = document.querySelector("img");
    return img !== null && img.complete && img.naturalWidth > 0;
  });
  await page.screenshot({ path: outPath, type: "png" });
}

async function assertPageHealthy(page: Page, label: string): Promise<number> {
  const broken = await page.evaluate(() => {
    const imgs = [...document.querySelectorAll("img")];
    return imgs
      .filter((img) => {
        const style = window.getComputedStyle(img);
        if (style.display === "none" || style.visibility === "hidden") return false;
        return !img.complete || img.naturalWidth === 0;
      })
      .map((img) => img.getAttribute("src") ?? "<no-src>");
  });
  if (broken.length > 0) {
    throw new Error(`Broken <img> detected on "${label}": ${broken.join(", ")}`);
  }
  return await page.evaluate(() => document.querySelectorAll("img").length);
}

function buildThirdPartyLicenses(engineRoot: string, campaignName: string, campaignLicense: string): string {
  const lines: string[] = [
    `${campaignName} — Third-Party Licenses`,
    "==========================================",
    "",
    `Campaign Data & Original Assets License: ${campaignLicense}`,
    "",
    "Runtime Engine: Starcell Engine (MIT License)",
  ];
  const engineLicensePath = path.join(engineRoot, "LICENSE");
  if (existsSync(engineLicensePath)) {
    lines.push("", readFileSync(engineLicensePath, "utf8").trim());
  }
  lines.push("", "Bundled Runtime Dependencies:");
  const pkgLockPath = path.join(engineRoot, "package-lock.json");
  if (existsSync(pkgLockPath)) {
    try {
      const lock = JSON.parse(readFileSync(pkgLockPath, "utf8")) as {
        readonly packages?: Readonly<Record<string, { readonly version?: string; readonly license?: string; readonly dev?: boolean }>>;
      };
      const entries = Object.entries(lock.packages ?? {})
        .filter(([k, v]) => k.startsWith("node_modules/") && v.dev !== true)
        .sort(([a], [b]) => a.localeCompare(b));
      for (const [pkgPath, meta] of entries) {
        const pkgName = pkgPath.replace(/^node_modules\//, "");
        lines.push(`- ${pkgName}@${meta.version ?? "unknown"} (${meta.license ?? "UNKNOWN"})`);
      }
    } catch {
      lines.push("- See engine package-lock.json for full dependency inventory.");
    }
  }
  lines.push(
    "",
    "Desktop Wrapper Notice:",
    "- When packaged with Electron, include Electron/Chromium LICENSES.chromium.html and LICENSE files generated inside the desktop distribution directory.",
  );
  return `${lines.join("\n")}\n`;
}

function resolveOptionalAsset(campaignDir: string, rel: string | undefined): string | undefined {
  if (!rel || !rel.toLowerCase().endsWith(".svg")) return undefined;
  const contained = resolveContainedNoSymlinks(campaignDir, rel);
  if (!contained.ok) return undefined;
  return contained.absPath;
}

function assertSafeOutDir(outDir: string, engineRoot: string, campaignDir: string): void {
  const normOut = path.resolve(outDir);
  const parsedRoot = path.parse(normOut).root;
  if (normOut === parsedRoot) {
    throw new Error(`Refusing to clear filesystem root as --out: ${normOut}`);
  }
  for (const protectedPath of [path.resolve(engineRoot), path.resolve(campaignDir)]) {
    const relFromOut = path.relative(normOut, protectedPath);
    if (relFromOut === "" || (!relFromOut.startsWith("..") && !path.isAbsolute(relFromOut))) {
      throw new Error(
        `Refusing to clear --out "${normOut}" because it matches or contains protected path "${protectedPath}".`,
      );
    }
  }
}

function countFilesRecursive(dir: string): number {
  let count = 0;
  for (const entry of readdirSync(dir)) {
    const abs = path.join(dir, entry);
    const st = statSync(abs);
    if (st.isDirectory()) count += countFilesRecursive(abs);
    else count += 1;
  }
  return count;
}

export const DESKTOP_CSP_META = "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; media-src 'self' blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'\">";

export function injectDesktopCsp(html: string): string {
  const head = /<head\b[^>]*>/i.exec(html);
  if (!head || /<(?:script|link)\b/i.test(html.slice(0, head.index))) throw new Error("Missing or late desktop head");
  const offset = head.index + head[0].length;
  return html.slice(0, offset) + "\n    " + DESKTOP_CSP_META + html.slice(offset);
}

const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)(?:\..*)?$/i;

export function validateCloudDir(name: string): string {
  if (!name || /[\\/:<>"|?*\x00-\x1f]|\.\.|[. ]$/.test(name) || WINDOWS_RESERVED_RE.test(name)) {
    throw new Error("Campaign productName must be a safe directory name");
  }
  return name;
}

export function configureAutoCloud(json: string, name: string): string {
  const starcellCloudDir = validateCloudDir(name);
  const config = JSON.parse(json) as { autoCloud: { rootOverrides: { path: string }[] } };
  for (const override of config.autoCloud.rootOverrides) override.path = starcellCloudDir + "/saves";
  return JSON.stringify(config, null, 2) + "\n";
}

export function checkReleaseProvenance(campaignDir: string, schemaVersion: string, hasAssets: boolean) {
  // Data-only sandboxes have neither an assets path nor a provenance log.
  if (!hasAssets) return { ok: true, assetCount: 0, rowCount: 0, errors: [] };
  const result = schemaVersion === "0.2.0"
    ? runProvenanceCheck(campaignDir, { checkOrphans: true })
    : runProvenanceCheck(campaignDir);
  if (!result.ok) throw new Error("Provenance check failed:\n  - " + result.errors.join("\n  - "));
  return result;
}

export async function launchProvince(page: Page, aiFirst = false): Promise<void> {
  const setup = page.getByTestId("scenario-setup-modal");
  await setup.getByRole("tab", { name: /Province/i }).click();
  const scenario = setup.locator(".sp-launch-select:enabled").first();
  await scenario.waitFor({ timeout: 5000 });
  await scenario.click();
  if (aiFirst) await setup.locator('.sp-faction-pick[data-role="insurgent"]').click();
  await setup.locator(".sp-launch-footer .sp-btn-primary").click();
  await setup.waitFor({ state: "hidden" });
  await page.getByTestId("turn-indicator").waitFor();
}

export async function packageCampaignRelease(options: CliOptions): Promise<void> {
  const engineRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const { campaignDir, outDir, skipScreenshots } = options;

  console.log(`[1/6] Validating campaign pack: ${campaignDir}`);
  const packRes = loadCampaignPackFromDir(campaignDir);
  if (!packRes.ok) {
    throw new Error(`Campaign validation failed:\n  - ${packRes.errors.join("\n  - ")}`);
  }
  const svgRes = runSvgSanitizer(campaignDir);
  if (svgRes.violations.length > 0) {
    throw new Error(`SVG sanitizer failed:\n  - ${svgRes.violations.join("\n  - ")}`);
  }
  const hasAssetsDir =
    packRes.value.manifest.paths.assets !== undefined ||
    existsSync(path.join(campaignDir, "assets"));
  const provRes = checkReleaseProvenance(campaignDir, packRes.value.manifest.schemaVersion, hasAssetsDir);
  const deckRes = runDeckBalanceCheck(campaignDir);
  if (!deckRes.ok) {
    throw new Error(`Deck balance check failed:\n  - ${deckRes.errors.join("\n  - ")}`);
  }

  const campaign = packRes.value;
  const manifest = campaign.manifest;
  const starcellCloudDir = validateCloudDir(manifest.name);
  const webDir = path.join(outDir, "web");
  const desktopOutDir = path.join(outDir, "desktop");
  const steamAssetsDir = path.join(outDir, "steam-assets");

  assertSafeOutDir(outDir, engineRoot, campaignDir);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(webDir, { recursive: true });
  mkdirSync(desktopOutDir, { recursive: true });
  mkdirSync(steamAssetsDir, { recursive: true });

  console.log(`[2/6] Building standalone web bundle via Vite into ${webDir}`);
  const viteBin = path.join(engineRoot, "node_modules", "vite", "bin", "vite.js");
  execFileSync(
    process.execPath,
    [viteBin, "build", "--outDir", webDir, "--emptyOutDir"],
    {
      cwd: engineRoot,
      env: { ...process.env, STARCELL_CAMPAIGN_DIR: campaignDir },
      stdio: "inherit",
    },
  );

  console.log(`[3/6] Assembling isolated Electron desktop wrapper into ${desktopOutDir}`);
  const desktopTemplateDir = path.join(engineRoot, "desktop");
  cpSync(desktopTemplateDir, desktopOutDir, {
    recursive: true,
    filter: (src) => !path.relative(desktopTemplateDir, src).split(path.sep).includes("node_modules"),
  });
  cpSync(webDir, path.join(desktopOutDir, "web"), { recursive: true });

  const indexPath = path.join(desktopOutDir, "web", "index.html");
  writeFileSync(indexPath, injectDesktopCsp(readFileSync(indexPath, "utf8")));

  const desktopPkgPath = path.join(desktopOutDir, "package.json");
  const desktopPkg = JSON.parse(readFileSync(desktopPkgPath, "utf8")) as Record<string, unknown>;
  const safeId = manifest.id.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  desktopPkg["name"] = `${safeId}-desktop`;
  desktopPkg["productName"] = manifest.name;
  desktopPkg["version"] = manifest.version;
  desktopPkg["description"] = manifest.description ?? `${manifest.name} standalone desktop release.`;
  const buildBlock = (desktopPkg["build"] as Record<string, unknown> | undefined) ?? {};
  desktopPkg["build"] = { ...buildBlock, appId: `org.starcell.${safeId}` };
  writeFileSync(desktopPkgPath, `${JSON.stringify(desktopPkg, null, 2)}\n`, "utf8");

  const cloudCfgPath = path.join(desktopOutDir, "steam", "steam_cloud_config.json");
  writeFileSync(cloudCfgPath, configureAutoCloud(readFileSync(cloudCfgPath, "utf8"), starcellCloudDir));

  writeFileSync(
    path.join(desktopOutDir, "THIRD_PARTY_LICENSES.txt"),
    buildThirdPartyLicenses(engineRoot, manifest.name, manifest.license),
    "utf8",
  );

  console.log(`[4/6] Rasterizing Steam capsules & application icons into ${steamAssetsDir}`);
  const browser = await chromium.launch();
  const steamAssets: GeneratedAssetRecord[] = [];
  const screenshotHealth: {
    readonly file: string;
    readonly imgCount: number;
    readonly consoleErrors: number;
    readonly pageErrors: number;
  }[] = [];

  try {
    const rasterPage = await browser.newPage();
    const titleArt = resolveOptionalAsset(campaignDir, manifest.assetRefs?.titleKeyArt);
    const insFaction = campaign.factions.factions.find((f) => f.role === "insurgent");
    const emblemSvg = resolveOptionalAsset(campaignDir, insFaction?.assetRefs?.crest) ?? titleArt;

    const capsuleTargets: readonly {
      readonly outName: string;
      readonly relPath: string | undefined;
      readonly w: number;
      readonly h: number;
    }[] = [
      {
        outName: "capsule_main_1232x706.png",
        relPath: manifest.assetRefs?.steamCapsules?.main ?? manifest.assetRefs?.titleKeyArt,
        w: 1232,
        h: 706,
      },
      {
        outName: "capsule_header_920x430.png",
        relPath: manifest.assetRefs?.steamCapsules?.header ?? manifest.assetRefs?.titleKeyArt,
        w: 920,
        h: 430,
      },
      {
        outName: "capsule_vertical_600x900.png",
        relPath: manifest.assetRefs?.steamCapsules?.vertical ?? manifest.assetRefs?.titleKeyArt,
        w: 600,
        h: 900,
      },
      {
        outName: "library_hero_1920x620.png",
        relPath: manifest.assetRefs?.steamCapsules?.hero ?? manifest.assetRefs?.titleKeyArt,
        w: 1920,
        h: 620,
      },
    ];

    for (const target of capsuleTargets) {
      const svgFile = resolveOptionalAsset(campaignDir, target.relPath) ?? titleArt;
      if (!svgFile) {
        console.warn(`  Skipping ${target.outName}: no source SVG found.`);
        continue;
      }
      const outPath = path.join(steamAssetsDir, target.outName);
      await rasterizeSvgToPng(rasterPage, svgFile, outPath, target.w, target.h);
      steamAssets.push(recordAsset(outDir, outPath, target.w, target.h));
    }

    if (emblemSvg) {
      const accentHex = insFaction?.theme.primaryHex ?? "#F0A43A";
      const icon512 = path.join(steamAssetsDir, "app_icon_512x512.png");
      await rasterizeSvgToPng(rasterPage, emblemSvg, icon512, 512, 512, {
        emblemFrame: true,
        accentHex,
      });
      steamAssets.push(recordAsset(outDir, icon512, 512, 512));

      const icon256 = path.join(steamAssetsDir, "_tmp_icon_256.png");
      await rasterizeSvgToPng(rasterPage, emblemSvg, icon256, 256, 256, {
        emblemFrame: true,
        accentHex,
      });
      const icoBuf = buildSinglePngIco(readFileSync(icon256), 256);
      rmSync(icon256, { force: true });
      const icoPath = path.join(steamAssetsDir, "app_icon.ico");
      writeFileSync(icoPath, icoBuf);
      cpSync(icoPath, path.join(desktopOutDir, "icon.ico"));
      steamAssets.push(recordAsset(outDir, icoPath, 256, 256));
    }
    await rasterPage.close();

    if (!skipScreenshots) {
      console.log("[5/6] Capturing 4 real 1920x1080 store screenshots from packaged web bundle");
      const server = await startStaticServer(webDir);
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      try {
        const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
        const page = await context.newPage();
        page.on("console", (msg) => {
          if (msg.type() === "error") consoleErrors.push(msg.text());
        });
        page.on("pageerror", (err) => {
          pageErrors.push(err.message);
        });

        await page.goto(`${server.url}/?screen=home`, { waitUntil: "networkidle" });
        await page.getByTestId("home-screen").waitFor({ state: "visible" });
        await page.waitForTimeout(250);
        const s1Imgs = await assertPageHealthy(page, "screenshot_01_title");
        const s1Path = path.join(steamAssetsDir, "screenshot_01_title.png");
        await page.screenshot({ path: s1Path, type: "png" });
        steamAssets.push(recordAsset(outDir, s1Path, 1920, 1080));
        screenshotHealth.push({
          file: "steam-assets/screenshot_01_title.png",
          imgCount: s1Imgs,
          consoleErrors: consoleErrors.length,
          pageErrors: pageErrors.length,
        });

        // Screenshot 2: Operation Setup modal showing Tier 1/2/3 & factions
        await page.getByRole("button", { name: /New Operation/i }).click();
        await page.getByTestId("scenario-setup-modal").waitFor({ state: "visible" });
        await page.waitForTimeout(200);
        const s2Imgs = await assertPageHealthy(page, "screenshot_02_setup");
        const s2Path = path.join(steamAssetsDir, "screenshot_02_setup.png");
        await page.screenshot({ path: s2Path, type: "png" });
        steamAssets.push(recordAsset(outDir, s2Path, 1920, 1080));
        screenshotHealth.push({
          file: "steam-assets/screenshot_02_setup.png",
          imgCount: s2Imgs,
          consoleErrors: consoleErrors.length,
          pageErrors: pageErrors.length,
        });

        const tutorial = page.getByRole("button", { name: /Guided Tutorial/i }).first();
        await page.getByTestId("scenario-setup-modal").getByRole("button", { name: /^Back$|^Close$/i }).first().click();
        const hasTutorial = campaign.scenarios.some(s => s.ruleset.tier === "star_system") &&
          await tutorial.isVisible() && await tutorial.isEnabled();
        if (hasTutorial) {
          await tutorial.click();
          await page.getByTestId("scenario-briefing-modal").getByRole("button", { name: /Tutorial|Deploy/i }).first().click();
          await page.getByTestId("tutorial-overlay").waitFor();
        } else {
          await page.getByRole("button", { name: /New Operation/i }).click();
          await launchProvince(page);
        }
        const third = hasTutorial ? "screenshot_03_tactical_tutorial" : "screenshot_03_province_operations";
        await page.waitForTimeout(450);
        const s3Imgs = await assertPageHealthy(page, third);
        const s3Path = path.join(steamAssetsDir, third + ".png");
        await page.screenshot({ path: s3Path, type: "png" });
        steamAssets.push(recordAsset(outDir, s3Path, 1920, 1080));
        screenshotHealth.push({
          file: "steam-assets/" + third + ".png",
          imgCount: s3Imgs,
          consoleErrors: consoleErrors.length,
          pageErrors: pageErrors.length,
        });

        // Screenshot 4: Field Manual / Codex (product mode) or Help dialog (sandbox dev chrome)
        const codexBtn = page.getByRole("button", { name: /^Codex$/i });
        if (await codexBtn.isVisible().catch(() => false)) {
          await codexBtn.click();
          await page.getByTestId("rules-codex-modal").waitFor({ state: "visible" });
        } else {
          await page.getByRole("button", { name: "Help and Keyboard Shortcuts" }).click();
          await page.getByRole("dialog").waitFor({ state: "visible" });
        }
        await page.waitForTimeout(200);
        const s4Imgs = await assertPageHealthy(page, "screenshot_04_codex_decision");
        const s4Path = path.join(steamAssetsDir, "screenshot_04_codex_decision.png");
        await page.screenshot({ path: s4Path, type: "png" });
        steamAssets.push(recordAsset(outDir, s4Path, 1920, 1080));
        screenshotHealth.push({
          file: "steam-assets/screenshot_04_codex_decision.png",
          imgCount: s4Imgs,
          consoleErrors: consoleErrors.length,
          pageErrors: pageErrors.length,
        });

        if (consoleErrors.length > 0 || pageErrors.length > 0) {
          throw new Error(
            `Runtime errors during screenshot verification:\nconsole: ${consoleErrors.join(" | ")}\npage: ${pageErrors.join(" | ")}`,
          );
        }
        await context.close();
      } finally {
        await server.close();
      }
    } else {
      console.log("[5/6] Skipping screenshots (--skip-screenshots).");
    }
  } finally {
    await browser.close();
  }

  console.log("[6/6] Writing release-manifest.json");
  const releaseManifest = {
    schemaVersion: "1.0.0",
    builtAt: new Date().toISOString(),
    campaign: {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      license: manifest.license,
      systems: campaign.galaxy.systems.length,
      planets: campaign.galaxy.systems.reduce((sum, s) => sum + s.planets.length, 0),
      environs: campaign.galaxy.systems.reduce(
        (sum, s) => sum + s.planets.reduce((pSum, p) => pSum + p.environs.length, 0),
        0,
      ),
      characters: campaign.characters.length,
      units: campaign.units.length,
      missions: campaign.missions.length,
      scenarios: campaign.scenarios.length,
      provinceScenarioIds: campaign.scenarios.filter(s => s.ruleset.tier === "province").map(s => s.id),
      playableStarSystemScenarios: campaign.scenarios.filter((s) => s.ruleset.tier === "star_system").length,
    },
    validation: {
      svgCount: svgRes.scannedCount,
      provenanceAssets: provRes.assetCount,
      provenanceRows: provRes.rowCount,
      actionCards: deckRes.actionCardCount,
      galacticEvents: deckRes.galacticEventCount,
    },
    outputs: {
      webFileCount: countFilesRecursive(webDir),
      desktopFileCount: countFilesRecursive(desktopOutDir),
      steamAssets,
      screenshotHealth,
    },
  };
  writeFileSync(
    path.join(outDir, "release-manifest.json"),
    `${JSON.stringify(releaseManifest, null, 2)}\n`,
    "utf8",
  );
  console.log(`Release package complete: ${outDir}`);
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  packageCampaignRelease(parseArgs(process.argv.slice(2))).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
