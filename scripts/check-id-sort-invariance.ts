import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { GENERATED_ENTITY_ID_RE } from "../engine/core/allocators.js";

export interface IdSortViolation {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly snippet: string;
  readonly reason: string;
}

/**
 * Extract leading generated-entity prefix tokens from `GENERATED_ENTITY_ID_RE`
 * so the lint stays aligned with `engine/core/allocators.ts`.
 */
function extractPrefixesFromAllocatorRegex(regex: RegExp): string[] {
  const src = regex.source;
  const prefixes = new Set<string>();
  for (const match of src.matchAll(/\b([a-z][a-z0-9_]*)\b/g)) {
    const token = match[1];
    if (token !== undefined && token !== "insurgent" && token !== "hegemony" && token !== "target") {
      prefixes.add(token);
    }
  }
  return [...prefixes];
}

const ALLOCATOR_PREFIXES = extractPrefixesFromAllocatorRegex(GENERATED_ENTITY_ID_RE);

/**
 * Runtime generated-ID prefixes derived from `GENERATED_ENTITY_ID_RE` plus
 * Province runtime ID classes.
 */
export const GENERATED_ID_PREFIXES: readonly string[] = [
  ...new Set([
    ...ALLOCATOR_PREFIXES,
    "unit",
    "u_subvert",
    "grp",
    "mg",
    "reinf",
    "sub",
    "drift",
    "batch",
    "domino",
  ]),
];

const PROVINCE_RUNTIME_GENERATED_ID_RE = /^(?:sub|drift|batch|domino|grp)_[0-9]+$/;

const GENERATED_ID_FIELD_NAMES = new Set<string>([
  "unitId",
  "unitIds",
  "groupId",
  "groupIds",
  "missionGroupId",
  "missionGroupIds",
  "reinfId",
  "reinfIds",
  "reinforcementId",
  "reinforcementIds",
  "subId",
  "subIds",
  "subvertId",
  "subvertIds",
  "driftId",
  "driftIds",
  "driftStackId",
  "driftStackIds",
  "batchId",
  "batchIds",
  "batchKey",
  "batchKeys",
  "dominoId",
  "dominoIds",
  "grantId",
  "grantIds",
  "revealId",
  "revealIds",
  "modId",
  "modIds",
]);

const GENERATED_COLLECTION_NAMES = new Set<string>([
  "units",
  "withheldUnits",
  "missionGroups",
  "groups",
  "reinforcements",
  "reinfQueue",
  "driftStacks",
  "drifts",
  "batches",
  "reservedBonusBatches",
  "dominoQueue",
  "dominoEntries",
  "subvertedUnits",
  "subversions",
  "revealGrants",
  "grants",
]);

const AUTHORED_CATALOG_ID_NAMES = new Set<string>([
  "planetId",
  "planetIds",
  "planets",
  "environId",
  "environIds",
  "environs",
  "operativeId",
  "operativeIds",
  "operatives",
  "possessionId",
  "possessionIds",
  "possessions",
  "systemId",
  "systemIds",
  "systems",
  "templateId",
  "templateIds",
  "templates",
  "missionCode",
  "missionCodes",
  "missions",
  "transportId",
  "transportIds",
  "transports",
  "sovereignId",
  "sovereignIds",
  "sovereigns",
  "cardId",
  "cardIds",
  "cards",
  "provinceId",
  "provinceIds",
  "provinces",
  "sectorId",
  "sectorIds",
  "scenarioId",
  "role",
  "roles",
]);

const SAFE_ORDER_PROPERTIES = new Set<string>([
  "creationOrdinal",
  "creationRank",
  "manifestIndex",
  "declarationIndex",
  "catalogIndex",
]);

const ID_SORT_OK_PRAGMA_RE = /\/\/\s*id-sort-ok:\s*\S+/;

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

function isAlwaysProvinceScopedFile(rel: string): boolean {
  return (
    rel.startsWith("engine/rules/province/") ||
    rel.startsWith("engine/rules/hq/") ||
    rel === "engine/core/projection/province.ts" ||
    rel.startsWith("engine/core/projection/province/")
  );
}

function isTargetFile(rel: string): boolean {
  return (
    rel === "engine/core/host.ts" ||
    rel.startsWith("engine/core/projection/") ||
    rel.startsWith("engine/rules/")
  );
}

function unwrapParens(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

function matchesGeneratedIdLiteral(text: string): boolean {
  return GENERATED_ENTITY_ID_RE.test(text) || PROVINCE_RUNTIME_GENERATED_ID_RE.test(text);
}

function identifierIndicatesGenerated(name: string): boolean {
  if (GENERATED_ID_FIELD_NAMES.has(name) || GENERATED_COLLECTION_NAMES.has(name)) {
    return true;
  }
  const lower = name.toLowerCase();
  for (const prefix of GENERATED_ID_PREFIXES) {
    if (
      lower === `${prefix}id` ||
      lower === `${prefix}ids` ||
      lower.startsWith(`${prefix}_`) ||
      lower.endsWith(`_${prefix}`) ||
      lower.endsWith(`_${prefix}s`)
    ) {
      return true;
    }
  }
  return false;
}

function identifierIndicatesAuthored(name: string): boolean {
  if (AUTHORED_CATALOG_ID_NAMES.has(name)) {
    return true;
  }
  return (
    /^(?:planet|environ|operative|possession|system|template|mission|transport|sovereign|card|province|sector)(?:Id|Ids|Code|Codes|List|s)?$/i.test(
      name,
    ) ||
    /(?:Planet|Environ|Operative|Possession|System|Template|Mission|Transport|Sovereign|Card|Province|Sector)(?:Id|Ids|Code|Codes)$/.test(
      name,
    )
  );
}

interface NodeTokens {
  readonly identifiers: Set<string>;
  readonly stringLiterals: Set<string>;
  readonly propertyNames: Set<string>;
}

function collectNodeTokens(root: ts.Node): NodeTokens {
  const identifiers = new Set<string>();
  const stringLiterals = new Set<string>();
  const propertyNames = new Set<string>();

  function visit(node: ts.Node): void {
    if (ts.isIdentifier(node)) {
      identifiers.add(node.text);
    } else if (ts.isPropertyAccessExpression(node)) {
      propertyNames.add(node.name.text);
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      stringLiterals.add(node.text);
    }
    ts.forEachChild(node, visit);
  }

  visit(root);
  return { identifiers, stringLiterals, propertyNames };
}

function expressionReferencesProvince(node: ts.Node): boolean {
  let found = false;
  function visit(cur: ts.Node): void {
    if (found) {
      return;
    }
    if (ts.isPropertyAccessExpression(cur) && cur.name.text === "province") {
      found = true;
      return;
    }
    if (
      (ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur)) &&
      cur.text === "province"
    ) {
      found = true;
      return;
    }
    if (ts.isIdentifier(cur) && (cur.text === "provinceBoard" || cur.text === "isProvince")) {
      found = true;
      return;
    }
    ts.forEachChild(cur, visit);
  }
  visit(node);
  return found;
}

function functionIsProvinceScoped(
  node: ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration,
): boolean {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name !== undefined) {
    const nameText = ts.isIdentifier(node.name) ? node.name.text : "";
    if (/province/i.test(nameText)) {
      return true;
    }
  }
  for (const param of node.parameters) {
    if (ts.isIdentifier(param.name) && /province/i.test(param.name.text)) {
      return true;
    }
    if (param.type !== undefined && /province/i.test(param.type.getText())) {
      return true;
    }
  }
  return false;
}

function hasIdSortOkPragma(sourceText: string, sf: ts.SourceFile, callNode: ts.CallExpression): boolean {
  const startPos = sf.getLineAndCharacterOfPosition(callNode.getStart(sf));
  const endPos = sf.getLineAndCharacterOfPosition(callNode.getEnd());
  const lines = sourceText.split(/\r?\n/);

  // Check lines spanning the call expression itself
  for (let lineIdx = startPos.line; lineIdx <= endPos.line; lineIdx++) {
    const lineText = lines[lineIdx];
    if (lineText !== undefined && ID_SORT_OK_PRAGMA_RE.test(lineText)) {
      return true;
    }
  }

  // Check immediately preceding comment line(s)
  for (let lineIdx = startPos.line - 1; lineIdx >= 0; lineIdx--) {
    const trimmed = (lines[lineIdx] ?? "").trim();
    if (trimmed.length === 0) {
      break;
    }
    if (!trimmed.startsWith("//")) {
      break;
    }
    if (ID_SORT_OK_PRAGMA_RE.test(trimmed)) {
      return true;
    }
  }

  return false;
}

interface ReceiverClassification {
  readonly isGenerated: boolean;
  readonly isAuthored: boolean;
  readonly detail: string | null;
}

function classifyReceiver(
  receiver: ts.Expression,
  localInitializers: ReadonlyMap<string, ts.Expression>,
  visitedVars: Set<string> = new Set(),
): ReceiverClassification {
  const tokens = collectNodeTokens(receiver);

  // Check string literals first (e.g. ["unit_10", "unit_2"].sort())
  for (const lit of tokens.stringLiterals) {
    if (matchesGeneratedIdLiteral(lit)) {
      return { isGenerated: true, isAuthored: false, detail: `generated ID literal "${lit}"` };
    }
  }

  // Check property names and identifiers for explicit generated collections/IDs
  for (const prop of tokens.propertyNames) {
    if (identifierIndicatesGenerated(prop)) {
      return { isGenerated: true, isAuthored: false, detail: `generated collection/ID "${prop}"` };
    }
  }
  for (const id of tokens.identifiers) {
    if (identifierIndicatesGenerated(id)) {
      return { isGenerated: true, isAuthored: false, detail: `generated collection/ID "${id}"` };
    }
  }

  // Follow local variable initializers if the receiver references local variables
  for (const id of tokens.identifiers) {
    if (visitedVars.has(id)) {
      continue;
    }
    const init = localInitializers.get(id);
    if (init !== undefined) {
      visitedVars.add(id);
      const sub = classifyReceiver(init, localInitializers, visitedVars);
      if (sub.isGenerated) {
        return sub;
      }
      if (sub.isAuthored) {
        return sub;
      }
    }
  }

  // Check authored catalog IDs
  for (const prop of tokens.propertyNames) {
    if (identifierIndicatesAuthored(prop)) {
      return { isGenerated: false, isAuthored: true, detail: `authored catalog ID "${prop}"` };
    }
  }
  for (const id of tokens.identifiers) {
    if (identifierIndicatesAuthored(id)) {
      return { isGenerated: false, isAuthored: true, detail: `authored catalog ID "${id}"` };
    }
  }

  return { isGenerated: false, isAuthored: false, detail: null };
}

interface ComparatorAnalysis {
  readonly isSafeOrder: boolean;
  readonly isLexicographic: boolean;
  readonly comparedGeneratedField: string | null;
  readonly comparedAuthoredField: string | null;
  readonly comparesGenericId: boolean;
  readonly comparesDirectValues: boolean;
  readonly methodDescription: string;
}

function analyzeComparator(arg: ts.Expression): ComparatorAnalysis {
  const unwrapped = unwrapParens(arg);

  // Direct `.sort(compareOrdinal)`
  if (ts.isIdentifier(unwrapped) && unwrapped.text === "compareOrdinal") {
    return {
      isSafeOrder: false,
      isLexicographic: true,
      comparedGeneratedField: null,
      comparedAuthoredField: null,
      comparesGenericId: false,
      comparesDirectValues: true,
      methodDescription: "compareOrdinal",
    };
  }

  const tokens = collectNodeTokens(unwrapped);

  // Safe ordering by creationOrdinal / creationRank / manifestIndex
  for (const safeProp of SAFE_ORDER_PROPERTIES) {
    if (tokens.propertyNames.has(safeProp) || tokens.identifiers.has(safeProp)) {
      return {
        isSafeOrder: true,
        isLexicographic: false,
        comparedGeneratedField: null,
        comparedAuthoredField: null,
        comparesGenericId: false,
        comparesDirectValues: false,
        methodDescription: safeProp,
      };
    }
  }

  if (!ts.isArrowFunction(unwrapped) && !ts.isFunctionExpression(unwrapped)) {
    return {
      isSafeOrder: false,
      isLexicographic: false,
      comparedGeneratedField: null,
      comparedAuthoredField: null,
      comparesGenericId: false,
      comparesDirectValues: false,
      methodDescription: "",
    };
  }

  const paramNames = new Set<string>();
  for (const p of unwrapped.parameters) {
    if (ts.isIdentifier(p.name)) {
      paramNames.add(p.name.text);
    }
  }

  let isLexicographic = false;
  let methodDescription = "";
  const comparedProps = new Set<string>();
  let comparesDirectValues = false;

  function inspectComparedExpr(expr: ts.Expression): void {
    const e = unwrapParens(expr);
    if (ts.isIdentifier(e) && paramNames.has(e.text)) {
      comparesDirectValues = true;
    } else if (ts.isPropertyAccessExpression(e)) {
      comparedProps.add(e.name.text);
    }
  }

  function visitBody(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const callee = unwrapParens(node.expression);
      if (ts.isIdentifier(callee) && callee.text === "compareOrdinal") {
        isLexicographic = true;
        methodDescription = "compareOrdinal";
        for (const callArg of node.arguments) {
          inspectComparedExpr(callArg);
        }
      } else if (ts.isPropertyAccessExpression(callee) && callee.name.text === "localeCompare") {
        isLexicographic = true;
        methodDescription = "localeCompare";
        inspectComparedExpr(callee.expression);
        for (const callArg of node.arguments) {
          inspectComparedExpr(callArg);
        }
      }
    } else if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.LessThanToken ||
        node.operatorToken.kind === ts.SyntaxKind.GreaterThanToken)
    ) {
      // Only treat `<` / `>` as lexicographic if comparing `.id`, generated ID fields, or direct params
      const left = unwrapParens(node.left);
      const right = unwrapParens(node.right);
      const leftProp = ts.isPropertyAccessExpression(left) ? left.name.text : null;
      const rightProp = ts.isPropertyAccessExpression(right) ? right.name.text : null;
      const bothDirect =
        ts.isIdentifier(left) &&
        paramNames.has(left.text) &&
        ts.isIdentifier(right) &&
        paramNames.has(right.text);
      if (
        bothDirect ||
        leftProp === "id" ||
        rightProp === "id" ||
        (leftProp !== null && identifierIndicatesGenerated(leftProp)) ||
        (rightProp !== null && identifierIndicatesGenerated(rightProp))
      ) {
        isLexicographic = true;
        methodDescription = "relational string comparison";
        inspectComparedExpr(left);
        inspectComparedExpr(right);
      }
    }
    ts.forEachChild(node, visitBody);
  }

  visitBody(unwrapped.body);

  let comparedGeneratedField: string | null = null;
  let comparedAuthoredField: string | null = null;
  let comparesGenericId = false;

  for (const prop of comparedProps) {
    if (identifierIndicatesGenerated(prop)) {
      comparedGeneratedField = prop;
    } else if (identifierIndicatesAuthored(prop)) {
      comparedAuthoredField = prop;
    } else if (prop === "id") {
      comparesGenericId = true;
    }
  }

  return {
    isSafeOrder: false,
    isLexicographic,
    comparedGeneratedField,
    comparedAuthoredField,
    comparesGenericId,
    comparesDirectValues,
    methodDescription,
  };
}

export function scanSourceForIdSortViolations(
  relFile: string,
  content: string,
  alwaysProvinceScoped: boolean,
): IdSortViolation[] {
  const kind = relFile.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(relFile, content, ts.ScriptTarget.ES2023, true, kind);
  const violations: IdSortViolation[] = [];

  function report(callNode: ts.CallExpression, reason: string): void {
    const pos = sf.getLineAndCharacterOfPosition(callNode.getStart(sf));
    const rawText = callNode.getText(sf).replace(/\s+/g, " ").trim();
    const snippet = rawText.length > 120 ? `${rawText.slice(0, 117)}...` : rawText;
    violations.push({
      file: relFile,
      line: pos.line + 1,
      column: pos.character + 1,
      snippet,
      reason,
    });
  }

  function visit(
    node: ts.Node,
    inProvinceScope: boolean,
    localInitializers: Map<string, ts.Expression>,
  ): void {
    // Track local variable initializers in current lexical scope
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      localInitializers.set(node.name.text, node.initializer);
    }

    // Check `.sort(...)` call expressions
    if (ts.isCallExpression(node)) {
      const callee = unwrapParens(node.expression);
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "sort") {
        const receiver = callee.expression;
        const callInProvinceScope = inProvinceScope || expressionReferencesProvince(receiver);

        if (callInProvinceScope && !hasIdSortOkPragma(content, sf, node)) {
          const receiverClass = classifyReceiver(receiver, localInitializers);

          if (node.arguments.length === 0) {
            // Bare `.sort()`
            if (receiverClass.isGenerated) {
              report(
                node,
                `Lexicographic bare .sort() on ${receiverClass.detail ?? "generated runtime IDs"} violates Province ID-sort invariance. Sort by creationOrdinal/creationRank or annotate with "// id-sort-ok: <reason>".`,
              );
            }
          } else {
            const firstArg = node.arguments[0]!;
            const comp = analyzeComparator(firstArg);
            if (!comp.isSafeOrder && comp.isLexicographic) {
              if (comp.comparedGeneratedField !== null) {
                report(
                  node,
                  `Lexicographic .sort() via ${comp.methodDescription} on generated runtime ID field "${comp.comparedGeneratedField}" violates Province ID-sort invariance. Sort by creationOrdinal/creationRank or annotate with "// id-sort-ok: <reason>".`,
                );
              } else if (comp.comparedAuthoredField !== null) {
                // Sorting by authored catalog ID (planetId, environId, etc.) is allowed.
              } else if (comp.comparesGenericId && receiverClass.isGenerated) {
                report(
                  node,
                  `Lexicographic .sort() via ${comp.methodDescription} on ".id" of ${receiverClass.detail ?? "generated collection"} violates Province ID-sort invariance. Sort by creationOrdinal/creationRank or annotate with "// id-sort-ok: <reason>".`,
                );
              } else if (comp.comparesDirectValues && receiverClass.isGenerated) {
                report(
                  node,
                  `Lexicographic .sort() via ${comp.methodDescription} on ${receiverClass.detail ?? "generated runtime IDs"} violates Province ID-sort invariance. Sort by creationOrdinal/creationRank or annotate with "// id-sort-ok: <reason>".`,
                );
              }
            }
          }
        }
      }
    }

    // Scope propagation into child nodes
    if (ts.isBlock(node)) {
      const childInits = new Map(localInitializers);
      ts.forEachChild(node, (child) => visit(child, inProvinceScope, childInits));
      return;
    }

    if (ts.isIfStatement(node)) {
      visit(node.expression, inProvinceScope, localInitializers);
      const condHasProvince = expressionReferencesProvince(node.expression);
      const isNegated =
        ts.isPrefixUnaryExpression(unwrapParens(node.expression)) &&
        unwrapParens(node.expression).kind === ts.SyntaxKind.PrefixUnaryExpression &&
        (unwrapParens(node.expression) as ts.PrefixUnaryExpression).operator ===
          ts.SyntaxKind.ExclamationToken;
      const thenScope = inProvinceScope || (condHasProvince && !isNegated);
      const elseScope = inProvinceScope || (condHasProvince && isNegated);
      visit(node.thenStatement, thenScope, new Map(localInitializers));
      if (node.elseStatement !== undefined) {
        visit(node.elseStatement, elseScope, new Map(localInitializers));
      }
      return;
    }

    if (ts.isConditionalExpression(node)) {
      visit(node.condition, inProvinceScope, localInitializers);
      const condHasProvince = expressionReferencesProvince(node.condition);
      visit(node.whenTrue, inProvinceScope || condHasProvince, localInitializers);
      visit(node.whenFalse, inProvinceScope, localInitializers);
      return;
    }

    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node)
    ) {
      const fnScope = inProvinceScope || functionIsProvinceScoped(node);
      const childInits = new Map(localInitializers);
      ts.forEachChild(node, (child) => visit(child, fnScope, childInits));
      return;
    }

    ts.forEachChild(node, (child) => visit(child, inProvinceScope, localInitializers));
  }

  visit(sf, alwaysProvinceScoped, new Map());
  return violations;
}

export function checkIdSortInvariance(rootDir: string): IdSortViolation[] {
  const engineDir = path.resolve(rootDir, "engine");
  const files = collectSourceFiles(engineDir);
  const violations: IdSortViolation[] = [];

  for (const absFile of files) {
    const rel = normalizeRel(rootDir, absFile);
    if (!isTargetFile(rel)) {
      continue;
    }
    const content = readFileSync(absFile, "utf8");
    const alwaysProvinceScoped = isAlwaysProvinceScopedFile(rel);
    violations.push(...scanSourceForIdSortViolations(rel, content, alwaysProvinceScoped));
  }

  return violations;
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const rootDir = process.cwd();
  const violations = checkIdSortInvariance(rootDir);
  if (violations.length > 0) {
    console.error("ID-sort invariance check FAILED:");
    for (const v of violations) {
      console.error(`  - ${v.file}:${v.line}:${v.column} (${v.snippet}): ${v.reason}`);
    }
    process.exit(1);
  }
  console.log("ID-sort invariance check OK (zero generated-ID lexical sorts in Province paths).");
}
