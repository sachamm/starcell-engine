import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export interface BoundaryViolation {
  readonly file: string;
  readonly specifier: string;
  readonly target: string;
  readonly reason: string;
}

const NODE_BUILTINS = new Set<string>(
  builtinModules.map((mod) => (mod.startsWith("node:") ? mod.slice(5) : mod)),
);

const UI_RUNTIME_PACKAGES = new Set(["preact", "@preact/signals", "vite"]);

export interface ExtractedSpecifiers {
  readonly specifiers: readonly string[];
  readonly unresolvedDynamicImports: readonly string[];
  readonly unsupportedModuleLoads: readonly string[];
}

function normalizeRel(rootDir: string, absPath: string): string {
  return path.relative(rootDir, absPath).replaceAll("\\", "/");
}

function collectSourceFiles(dirPath: string): string[] {
  if (!existsSync(dirPath)) {
    return [];
  }
  const out: string[] = [];
  for (const entry of readdirSync(dirPath)) {
    const full = path.join(dirPath, entry);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) {
      continue;
    }
    if (stat.isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else if (entry.endsWith(".ts") || entry.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

function unwrapParens(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

export function extractModuleSpecifiersDetailed(
  filePath: string,
  content: string,
): ExtractedSpecifiers {
  const kind = filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.ES2023, true, kind);
  const specifiers: string[] = [];
  const unresolvedDynamicImports: string[] = [];
  const unsupportedModuleLoads: string[] = [];

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node)) {
      if (ts.isStringLiteral(node.moduleSpecifier) || ts.isNoSubstitutionTemplateLiteral(node.moduleSpecifier)) {
        specifiers.push(node.moduleSpecifier.text);
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      if (ts.isStringLiteral(node.moduleSpecifier) || ts.isNoSubstitutionTemplateLiteral(node.moduleSpecifier)) {
        specifiers.push(node.moduleSpecifier.text);
      }
    } else if (ts.isImportEqualsDeclaration(node)) {
      if (ts.isExternalModuleReference(node.moduleReference)) {
        const expr = unwrapParens(node.moduleReference.expression);
        if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
          specifiers.push(expr.text);
        } else {
          unsupportedModuleLoads.push(node.getText(sf));
        }
      }
    } else if (ts.isCallExpression(node)) {
      const callee = unwrapParens(node.expression);
      const firstArg = node.arguments[0] !== undefined ? unwrapParens(node.arguments[0]) : undefined;
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        if (firstArg && (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg))) {
          specifiers.push(firstArg.text);
        } else {
          unresolvedDynamicImports.push(firstArg ? firstArg.getText(sf) : "<empty>");
        }
      } else if (ts.isIdentifier(callee) && callee.text === "require") {
        if (firstArg && (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg))) {
          specifiers.push(firstArg.text);
        }
        unsupportedModuleLoads.push(node.getText(sf));
      } else if (
        ts.isPropertyAccessExpression(callee) &&
        (callee.name.text === "require" ||
          callee.name.text === "getBuiltinModule" ||
          callee.name.text === "createRequire")
      ) {
        if (firstArg && (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg))) {
          specifiers.push(firstArg.text);
        }
        unsupportedModuleLoads.push(node.getText(sf));
      } else if (ts.isElementAccessExpression(callee)) {
        const keyExpr = unwrapParens(callee.argumentExpression);
        if (
          (ts.isStringLiteral(keyExpr) || ts.isNoSubstitutionTemplateLiteral(keyExpr)) &&
          (keyExpr.text === "require" ||
            keyExpr.text === "getBuiltinModule" ||
            keyExpr.text === "createRequire")
        ) {
          if (firstArg && (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg))) {
            specifiers.push(firstArg.text);
          }
          unsupportedModuleLoads.push(node.getText(sf));
        }
      }
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument)) {
        if (ts.isStringLiteral(node.argument.literal) || ts.isNoSubstitutionTemplateLiteral(node.argument.literal)) {
          specifiers.push(node.argument.literal.text);
        } else {
          unsupportedModuleLoads.push(node.getText(sf));
        }
      } else {
        unsupportedModuleLoads.push(node.getText(sf));
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return { specifiers, unresolvedDynamicImports, unsupportedModuleLoads };
}

export function extractModuleSpecifiers(filePath: string, content: string): string[] {
  return [...extractModuleSpecifiersDetailed(filePath, content).specifiers];
}

interface PackageSelfExports {
  readonly packageName: string;
  readonly subpathToSourceRel: ReadonlyMap<string, string>;
}

function loadPackageSelfExports(rootDir: string): PackageSelfExports | null {
  const pkgPath = path.resolve(rootDir, "package.json");
  if (!existsSync(pkgPath)) {
    return null;
  }
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      readonly name?: unknown;
      readonly exports?: unknown;
    };
    if (typeof pkg.name !== "string" || pkg.name.length === 0) {
      return null;
    }
    const subpathToSourceRel = new Map<string, string>();
    if (pkg.exports !== null && typeof pkg.exports === "object" && !Array.isArray(pkg.exports)) {
      for (const [subpath, target] of Object.entries(pkg.exports as Record<string, unknown>)) {
        let importTarget: string | undefined;
        if (typeof target === "string") {
          importTarget = target;
        } else if (target !== null && typeof target === "object" && !Array.isArray(target)) {
          const rec = target as Record<string, unknown>;
          if (typeof rec["import"] === "string") {
            importTarget = rec["import"];
          } else if (typeof rec["default"] === "string") {
            importTarget = rec["default"];
          }
        }
        if (importTarget === undefined) {
          continue;
        }
        const normalizedTarget = importTarget
          .replace(/^\.\//, "")
          .replace(/^dist\//, "")
          .replace(/\.(js|mjs|cjs)$/, ".ts");
        const fullSpec = subpath === "." ? pkg.name : `${pkg.name}/${subpath.replace(/^\.\//, "")}`;
        subpathToSourceRel.set(fullSpec, normalizedTarget);
      }
    }
    return { packageName: pkg.name, subpathToSourceRel };
  } catch {
    return null;
  }
}

function resolveImportTarget(
  rootDir: string,
  fromFileRel: string,
  specifier: string,
  selfExports: PackageSelfExports | null,
): { readonly resolved: string | null; readonly unresolvedSelfRef?: boolean } {
  if (selfExports !== null) {
    if (
      specifier === selfExports.packageName ||
      specifier.startsWith(`${selfExports.packageName}/`)
    ) {
      const mapped = selfExports.subpathToSourceRel.get(specifier);
      if (mapped !== undefined) {
        return { resolved: mapped };
      }
      return { resolved: null, unresolvedSelfRef: true };
    }
  }
  if (!specifier.startsWith(".")) {
    return { resolved: null };
  }
  const fromDir = path.dirname(path.resolve(rootDir, fromFileRel));
  const rawTarget = path.resolve(fromDir, specifier);
  const stripped = rawTarget.replace(/\.(js|mjs|cjs|jsx)$/, "");
  const candidates = [
    rawTarget,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    path.join(stripped, "index.ts"),
    path.join(stripped, "index.tsx"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && lstatSync(candidate).isFile()) {
      return { resolved: normalizeRel(rootDir, candidate) };
    }
  }
  return { resolved: normalizeRel(rootDir, stripped) };
}

function isNodeSpecifier(specifier: string): boolean {
  if (specifier.startsWith("node:")) {
    return true;
  }
  if (NODE_BUILTINS.has(specifier)) {
    return true;
  }
  const base = specifier.split("/")[0] ?? specifier;
  return NODE_BUILTINS.has(base);
}

function isUiPackageSpecifier(specifier: string): boolean {
  const pkg = specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : (specifier.split("/")[0] ?? specifier);
  return UI_RUNTIME_PACKAGES.has(pkg);
}

function isSimIsolatedFile(rel: string): boolean {
  return (
    rel.startsWith("engine/core/") ||
    rel.startsWith("engine/rules/") ||
    rel.startsWith("engine/ai/") ||
    /^engine\/loader\/validate.*\.ts$/.test(rel) ||
    rel.startsWith("engine/ui/view-model/")
  );
}

const FORBIDDEN_HOST_TARGETS = new Set([
  "engine/core/host.ts",
  "engine/core/rng.ts",
  "engine/core/rng-v2.ts",
  "engine/core/projection.ts",
  "engine/core/projection/index.ts",
  "engine/core/state.ts",
  "engine/core/local-client.ts",
  "engine/core/replay.ts",
  "engine/core/invariants.ts",
  "engine/core/undo-runtime.ts",
  "engine/rules/compose.ts",
  "engine/loader/manifest.ts",
  "engine/loader/node.ts",
  "engine/loader/fs-utils.ts",
]);

function isForbiddenForAi(targetRel: string): string | null {
  if (FORBIDDEN_HOST_TARGETS.has(targetRel)) {
    return `AI must not depend (directly or transitively) on authoritative/host module "${targetRel}".`;
  }
  if (targetRel.startsWith("engine/core/scheduler/")) {
    return `AI must not depend on core scheduler module "${targetRel}".`;
  }
  if (targetRel.startsWith("engine/ui/")) {
    return `AI must not depend on UI module "${targetRel}".`;
  }
  if (
    targetRel.startsWith("engine/rules/") &&
    !targetRel.startsWith("engine/rules/queries/") &&
    !targetRel.startsWith("engine/rules/forward-model/") &&
    targetRel !== "engine/rules/tables/military-crt.ts" &&
    targetRel !== "engine/rules/tables/operative-crt.ts" &&
    targetRel !== "engine/rules/tables/search.ts" &&
    targetRel !== "engine/rules/tables/detection.ts" &&
    targetRel !== "engine/rules/policies/index.ts" &&
    targetRel !== "engine/rules/legal/types.ts"
  ) {
    return `AI may only import pure queries, forward-model, CRT/search tables, and legal/types from engine/rules (found "${targetRel}").`;
  }
  return null;
}

function isForbiddenForUi(fromRel: string, targetRel: string): string | null {
  if (fromRel === "engine/ui/app/main.tsx") {
    return null;
  }
  if (FORBIDDEN_HOST_TARGETS.has(targetRel)) {
    return `UI must not depend (directly or transitively) on authoritative/host module "${targetRel}".`;
  }
  if (targetRel.startsWith("engine/core/scheduler/")) {
    return `UI must not depend on core scheduler module "${targetRel}".`;
  }
  if (targetRel.startsWith("engine/ai/")) {
    return `UI (outside app/main.tsx) must not depend on AI module "${targetRel}".`;
  }
  if (
    targetRel.startsWith("engine/rules/") &&
    !targetRel.startsWith("engine/rules/queries/") &&
    !targetRel.startsWith("engine/rules/legal/")
  ) {
    return `UI may only import browser-safe rules/legal and rules/queries subpaths (found "${targetRel}").`;
  }
  return null;
}

export function checkBoundaries(rootDir: string): BoundaryViolation[] {
  const engineDir = path.resolve(rootDir, "engine");
  const files = collectSourceFiles(engineDir);
  const selfExports = loadPackageSelfExports(rootDir);
  const directImports = new Map<
    string,
    { readonly specifier: string; readonly resolved: string | null; readonly unresolvedSelfRef?: boolean }[]
  >();
  const dynamicImportsByFile = new Map<string, readonly string[]>();
  const unsupportedLoadsByFile = new Map<string, readonly string[]>();

  for (const absFile of files) {
    const rel = normalizeRel(rootDir, absFile);
    const content = readFileSync(absFile, "utf8");
    const { specifiers, unresolvedDynamicImports, unsupportedModuleLoads } =
      extractModuleSpecifiersDetailed(absFile, content);
    directImports.set(
      rel,
      specifiers.map((specifier) => {
        const res = resolveImportTarget(rootDir, rel, specifier, selfExports);
        return {
          specifier,
          resolved: res.resolved,
          ...(res.unresolvedSelfRef === true ? { unresolvedSelfRef: true } : {}),
        };
      }),
    );
    if (unresolvedDynamicImports.length > 0) {
      dynamicImportsByFile.set(rel, unresolvedDynamicImports);
    }
    if (unsupportedModuleLoads.length > 0) {
      unsupportedLoadsByFile.set(rel, unsupportedModuleLoads);
    }
  }

  const violations: BoundaryViolation[] = [];

  for (const [startRel, edges] of directImports.entries()) {
    const isIsolatedModule =
      (startRel.startsWith("engine/ui/") && startRel !== "engine/ui/app/main.tsx") ||
      isSimIsolatedFile(startRel);

    // 0. Reject unresolved dynamic import(...) and unsupported module-loading forms in isolated UI and simulation modules
    const unresolvedDynamics = dynamicImportsByFile.get(startRel);
    if (unresolvedDynamics !== undefined && isIsolatedModule) {
      for (const expr of unresolvedDynamics) {
        violations.push({
          file: startRel,
          specifier: `import(${expr})`,
          target: expr,
          reason: "Isolated UI/simulation modules must not use unresolved dynamic import(...).",
        });
      }
    }
    const unsupportedLoads = unsupportedLoadsByFile.get(startRel);
    if (unsupportedLoads !== undefined && isIsolatedModule) {
      for (const expr of unsupportedLoads) {
        violations.push({
          file: startRel,
          specifier: expr,
          target: expr,
          reason: "Isolated UI/simulation modules must not use unsupported module-loading forms (require/getBuiltinModule/non-literal import type).",
        });
      }
    }

    // 1. Direct external package checks & unresolved self-references
    for (const edge of edges) {
      if (edge.unresolvedSelfRef === true) {
        violations.push({
          file: startRel,
          specifier: edge.specifier,
          target: edge.specifier,
          reason: `Unresolved package self-reference "${edge.specifier}" is not an approved subpath export.`,
        });
      }
      if (isSimIsolatedFile(startRel)) {
        if (isNodeSpecifier(edge.specifier)) {
          violations.push({
            file: startRel,
            specifier: edge.specifier,
            target: edge.specifier,
            reason: "Simulation/view-model modules must never import Node built-ins.",
          });
        }
        if (isUiPackageSpecifier(edge.specifier)) {
          violations.push({
            file: startRel,
            specifier: edge.specifier,
            target: edge.specifier,
            reason: "Simulation/view-model modules must never import UI/DOM frameworks.",
          });
        }
      }
      if (startRel.startsWith("engine/ui/") && isNodeSpecifier(edge.specifier)) {
        violations.push({
          file: startRel,
          specifier: edge.specifier,
          target: edge.specifier,
          reason: "Browser UI modules must never import Node built-ins.",
        });
      }
    }

    // 2. Transitive local import graph walk
    const visited = new Set<string>([startRel]);
    const queue: { readonly node: string; readonly firstSpec: string }[] = [];
    for (const edge of edges) {
      if (edge.resolved !== null && !visited.has(edge.resolved)) {
        visited.add(edge.resolved);
        queue.push({ node: edge.resolved, firstSpec: edge.specifier });
      }
    }

    while (queue.length > 0) {
      const current = queue.shift()!;
      const target = current.node;

      if (isSimIsolatedFile(startRel) && target.startsWith("engine/ui/app/")) {
        violations.push({
          file: startRel,
          specifier: current.firstSpec,
          target,
          reason: "Simulation/view-model modules must never depend on engine/ui/app/**.",
        });
      }
      if (startRel.startsWith("engine/ai/")) {
        const aiErr = isForbiddenForAi(target);
        if (aiErr !== null) {
          violations.push({
            file: startRel,
            specifier: current.firstSpec,
            target,
            reason: aiErr,
          });
        }
      }
      if (startRel.startsWith("engine/ui/")) {
        const uiErr = isForbiddenForUi(startRel, target);
        if (uiErr !== null) {
          violations.push({
            file: startRel,
            specifier: current.firstSpec,
            target,
            reason: uiErr,
          });
        }
      }

      const nextEdges = directImports.get(target) ?? [];
      for (const nextEdge of nextEdges) {
        if ((isSimIsolatedFile(startRel) || startRel.startsWith("engine/ui/")) && isNodeSpecifier(nextEdge.specifier)) {
          violations.push({
            file: startRel,
            specifier: current.firstSpec,
            target: `${target} -> ${nextEdge.specifier}`,
            reason: startRel.startsWith("engine/ui/")
              ? "Browser UI modules must not transitively depend on Node built-ins."
              : "Simulation/view-model modules must not transitively depend on Node built-ins.",
          });
        }
        if (nextEdge.resolved !== null && !visited.has(nextEdge.resolved)) {
          visited.add(nextEdge.resolved);
          queue.push({ node: nextEdge.resolved, firstSpec: current.firstSpec });
        }
      }
    }
  }

  return violations;
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const rootDir = process.cwd();
  const violations = checkBoundaries(rootDir);
  if (violations.length > 0) {
    console.error("Boundary check FAILED:");
    for (const v of violations) {
      console.error(`  - ${v.file} (via "${v.specifier}" -> ${v.target}): ${v.reason}`);
    }
    process.exit(1);
  }
  console.log("Boundary check OK (engine import isolation verified).");
}
