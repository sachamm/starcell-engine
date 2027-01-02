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
 * by parsing its top-level alternation branches so the lint stays cleanly
 * aligned with `engine/core/allocators.ts` (including `u_subvert`) without
 * picking up regex character-class fragments or trailing underscores.
 */
function splitTopLevelAlternations(pattern: string): string[] {
  const branches: string[] = [];
  let depth = 0;
  let inCharClass = false;
  let escaped = false;
  let start = 0;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
      }
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
    } else if (ch === "|" && depth === 0) {
      branches.push(pattern.slice(start, i));
      start = i + 1;
    }
  }
  branches.push(pattern.slice(start));
  return branches;
}

function extractPrefixesFromAllocatorRegex(regex: RegExp): string[] {
  let body = regex.source.replace(/^\^/, "").replace(/_\(\[0-9\]\+\)\$$/, "");
  if (body.startsWith("(?:") && body.endsWith(")")) {
    body = body.slice(3, -1);
  }
  const prefixes = new Set<string>();
  for (const branch of splitTopLevelAlternations(body)) {
    const match = /^([a-z][a-z0-9_]*)/.exec(branch);
    if (match !== null && match[1] !== undefined) {
      const normalized = match[1].replace(/_+$/, "");
      if (normalized.length > 0) {
        prefixes.add(normalized);
      }
    }
  }
  return [...prefixes];
}

const ALLOCATOR_PREFIXES = extractPrefixesFromAllocatorRegex(GENERATED_ENTITY_ID_RE);

/**
 * Runtime generated-ID prefixes derived cleanly from the complete
 * `GENERATED_ENTITY_ID_RE` (including `u_subvert`).
 */
export const GENERATED_ID_PREFIXES: readonly string[] = [...new Set(ALLOCATOR_PREFIXES)];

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
  "manifestOrder",
  "declarationIndex",
  "declarationOrder",
  "catalogIndex",
  "compareManifestOrder",
  "compareCanonicalOperativeOrder",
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

export function isAlwaysProvinceScopedFile(rel: string): boolean {
  return (
    rel.startsWith("engine/rules/province/") ||
    rel.startsWith("engine/rules/hq/") ||
    rel === "engine/core/projection/province.ts" ||
    rel.startsWith("engine/core/projection/province/") ||
    rel === "engine/rules/forward-model/province-determinize.ts" ||
    /^engine\/rules\/forward-model\/province-[^/]+\.tsx?$/.test(rel) ||
    rel.startsWith("engine/rules/forward-model/province/")
  );
}

export function isTargetFile(rel: string): boolean {
  return (
    rel === "engine/core/host.ts" ||
    rel.startsWith("engine/core/projection/") ||
    rel.startsWith("engine/rules/")
  );
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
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

function hasIdSortOkPragma(sourceText: string, sf: ts.SourceFile, node: ts.Node): boolean {
  const startPos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  const endPos = sf.getLineAndCharacterOfPosition(node.getEnd());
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

function isAuthoredCatalogUnitsAccess(expr: ts.Expression): boolean {
  const e = unwrapExpr(expr);
  if (ts.isPropertyAccessExpression(e) && e.name.text === "units") {
    const obj = unwrapExpr(e.expression);
    if (ts.isIdentifier(obj) && (obj.text === "campaign" || obj.text === "catalog")) {
      return true;
    }
    if (ts.isPropertyAccessExpression(obj) && (obj.name.text === "campaign" || obj.name.text === "catalog")) {
      return true;
    }
  }
  return false;
}

function collectNodeTokensExcludingCatalogUnits(root: ts.Node): NodeTokens {
  const identifiers = new Set<string>();
  const stringLiterals = new Set<string>();
  const propertyNames = new Set<string>();

  function visit(node: ts.Node): void {
    if (ts.isExpression(node) && isAuthoredCatalogUnitsAccess(node)) {
      return;
    }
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

function classifyReceiver(
  receiver: ts.Expression,
  localInitializers: ReadonlyMap<string, ts.Expression>,
  visitedVars: Set<string> = new Set(),
): ReceiverClassification {
  const unwrapped = unwrapExpr(receiver);

  // `campaign.units` and `catalog.units` are authored unit template catalogs, not runtime generated entities.
  if (isAuthoredCatalogUnitsAccess(unwrapped)) {
    return { isGenerated: false, isAuthored: true, detail: 'authored catalog "units"' };
  }

  // For a direct property access `obj.prop`, classify based on `prop` first so an unrelated
  // property (e.g., `d.transportIds` or `t.purchasableEnvironTypes`) does not inherit the
  // parent object's collection classification.
  if (ts.isPropertyAccessExpression(unwrapped)) {
    const propName = unwrapped.name.text;
    if (identifierIndicatesGenerated(propName)) {
      return { isGenerated: true, isAuthored: false, detail: `generated collection/ID "${propName}"` };
    }
    if (identifierIndicatesAuthored(propName)) {
      return { isGenerated: false, isAuthored: true, detail: `authored catalog ID "${propName}"` };
    }
    // Non-generated, non-authored property on an object (e.g., `t.purchasableEnvironTypes`):
    return { isGenerated: false, isAuthored: false, detail: null };
  }

  // If the receiver is a local variable with an initializer, inspect its initializer first
  // so variables like `const groups = ctx.searchGroupsByEnviron[id]` or `const units = campaign.units`
  // inherit the true source classification before falling back to variable-name heuristics.
  if (ts.isIdentifier(unwrapped) && !visitedVars.has(unwrapped.text)) {
    const init = localInitializers.get(unwrapped.text);
    if (init !== undefined) {
      visitedVars.add(unwrapped.text);
      const sub = classifyReceiver(init, localInitializers, visitedVars);
      if (sub.isGenerated || sub.isAuthored) {
        return sub;
      }
      // If the initializer is an explicit non-generated expression (e.g., `ctx.searchGroupsByEnviron[id]`
      // or `province.economy.pendingPurchases`), do not misclassify solely by a generic local name like `groups`.
      const initTokens = collectNodeTokensExcludingCatalogUnits(init);
      if (initTokens.propertyNames.size > 0 || initTokens.identifiers.size > 0) {
        return sub;
      }
    }
  }

  const tokens = collectNodeTokensExcludingCatalogUnits(unwrapped);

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

function isSafelyOrdered(
  expr: ts.Expression,
  localInitializers: ReadonlyMap<string, ts.Expression>,
  safelySortedVars: ReadonlySet<string>,
  visitedVars: Set<string> = new Set(),
): boolean {
  const e = unwrapExpr(expr);

  if (ts.isIdentifier(e)) {
    if (safelySortedVars.has(e.text)) {
      return true;
    }
    if (!visitedVars.has(e.text)) {
      const init = localInitializers.get(e.text);
      if (init !== undefined) {
        visitedVars.add(e.text);
        return isSafelyOrdered(init, localInitializers, safelySortedVars, visitedVars);
      }
    }
    return false;
  }

  if (ts.isArrayLiteralExpression(e)) {
    if (e.elements.length === 1 && ts.isSpreadElement(e.elements[0]!)) {
      return isSafelyOrdered(e.elements[0]!.expression, localInitializers, safelySortedVars, visitedVars);
    }
    return false;
  }

  if (ts.isCallExpression(e)) {
    const callee = unwrapExpr(e.expression);
    if (ts.isPropertyAccessExpression(callee)) {
      const method = callee.name.text;
      if (method === "sort" && e.arguments.length >= 1) {
        return analyzeComparator(e.arguments[0]!).isSafeOrder;
      }
      if (method === "filter" || method === "map" || method === "flatMap" || method === "slice") {
        return isSafelyOrdered(callee.expression, localInitializers, safelySortedVars, visitedVars);
      }
    } else if (ts.isIdentifier(callee)) {
      if (/(?:CreationOrdinal|CreationRank|ManifestOrder|CanonicalOrder|DeclarationOrder)/i.test(callee.text)) {
        return true;
      }
    }
  }

  return false;
}

function isNumericZeroLiteral(expr: ts.Expression): boolean {
  const e = unwrapExpr(expr);
  return ts.isNumericLiteral(e) && Number(e.text) === 0;
}

function predicateMatchesUniqueId(predicate: ts.Expression): boolean {
  const fn = unwrapExpr(predicate);
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) {
    return false;
  }
  const firstParam = fn.parameters[0];
  if (firstParam === undefined || !ts.isIdentifier(firstParam.name)) {
    return false;
  }
  const paramName = firstParam.name.text;

  function isParamIdExpr(expr: ts.Expression): boolean {
    const e = unwrapExpr(expr);
    if (ts.isIdentifier(e) && e.text === paramName) {
      return true;
    }
    if (ts.isPropertyAccessExpression(e)) {
      const base = unwrapExpr(e.expression);
      if (ts.isIdentifier(base) && base.text === paramName) {
        const prop = e.name.text;
        return prop === "id" || GENERATED_ID_FIELD_NAMES.has(prop);
      }
    }
    return false;
  }

  function hasUniqueEquality(node: ts.Node): boolean {
    if (ts.isParenthesizedExpression(node)) {
      return hasUniqueEquality(node.expression);
    }
    if (ts.isBlock(node)) {
      for (const stmt of node.statements) {
        if (ts.isReturnStatement(stmt) && stmt.expression !== undefined) {
          return hasUniqueEquality(stmt.expression);
        }
      }
      return false;
    }
    if (ts.isBinaryExpression(node)) {
      if (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
        return hasUniqueEquality(node.left) || hasUniqueEquality(node.right);
      }
      if (
        node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken
      ) {
        return isParamIdExpr(node.left) || isParamIdExpr(node.right);
      }
    }
    // Unique membership lookup such as `s.operativeIds.includes(prisoner.id)` or `s.memberUnitIds.includes(unitId)`
    if (ts.isCallExpression(node) && node.arguments.length === 1) {
      const callee = unwrapExpr(node.expression);
      if (
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === "includes" &&
        ts.isPropertyAccessExpression(unwrapExpr(callee.expression))
      ) {
        const memberAccess = unwrapExpr(callee.expression) as ts.PropertyAccessExpression;
        const base = unwrapExpr(memberAccess.expression);
        if (
          ts.isIdentifier(base) &&
          base.text === paramName &&
          (memberAccess.name.text === "operativeIds" ||
            memberAccess.name.text === "memberIds" ||
            memberAccess.name.text === "memberUnitIds" ||
            memberAccess.name.text === "unitIds")
        ) {
          return true;
        }
      }
    }
    return false;
  }

  return hasUniqueEquality(fn.body);
}

function isObjectEnumerationCall(expr: ts.Expression): boolean {
  const e = unwrapExpr(expr);
  if (!ts.isCallExpression(e)) {
    return false;
  }
  const callee = unwrapExpr(e.expression);
  return (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(unwrapExpr(callee.expression)) &&
    (unwrapExpr(callee.expression) as ts.Identifier).text === "Object" &&
    (callee.name.text === "keys" || callee.name.text === "values" || callee.name.text === "entries")
  );
}

function isRecordMapRepresentativeLookup(node: ts.ElementAccessExpression): boolean {
  // Never exempt `Object.keys(board.units)[0]` or generated-ID string literal arrays.
  if (isObjectEnumerationCall(node.expression)) {
    return false;
  }
  const recvTokens = collectNodeTokensExcludingCatalogUnits(node.expression);
  for (const lit of recvTokens.stringLiterals) {
    if (matchesGeneratedIdLiteral(lit)) {
      return false;
    }
  }

  // Walk through wrappers (`!`, `?? ""`, parens) to see if this `[0]` is the key expression
  // of an enclosing `board.units[...]` or `board.missionGroups[...]` map lookup.
  let cur: ts.Node = node;
  while (cur.parent !== undefined) {
    const parent = cur.parent;
    if (
      ts.isNonNullExpression(parent) ||
      ts.isParenthesizedExpression(parent) ||
      (ts.isBinaryExpression(parent) &&
        (parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
          parent.operatorToken.kind === ts.SyntaxKind.BarBarToken) &&
        parent.left === cur)
    ) {
      cur = parent;
      continue;
    }
    if (ts.isElementAccessExpression(parent) && parent.argumentExpression === cur) {
      return true;
    }
    break;
  }
  return false;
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

  function report(targetNode: ts.Node, reason: string): void {
    const pos = sf.getLineAndCharacterOfPosition(targetNode.getStart(sf));
    const rawText = targetNode.getText(sf).replace(/\s+/g, " ").trim();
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
    safelySortedVars: Set<string>,
  ): void {
    // Track local variable initializers in current lexical scope
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      localInitializers.set(node.name.text, node.initializer);
      if (isSafelyOrdered(node.initializer, localInitializers, safelySortedVars)) {
        safelySortedVars.add(node.name.text);
      }
    }

    // Check `.sort(...)`, `.find(...)`, and `.slice(0, ...)` call expressions
    if (ts.isCallExpression(node)) {
      const callee = unwrapParens(node.expression);
      if (ts.isPropertyAccessExpression(callee)) {
        const methodName = callee.name.text;
        const receiver = callee.expression;

        if (methodName === "sort") {
          // Track in-place safe sort on a local variable (e.g. `arr.sort((a, b) => a.creationOrdinal - b.creationOrdinal)`)
          const unwrappedRecv = unwrapExpr(receiver);
          if (
            ts.isIdentifier(unwrappedRecv) &&
            node.arguments.length >= 1 &&
            analyzeComparator(node.arguments[0]!).isSafeOrder
          ) {
            safelySortedVars.add(unwrappedRecv.text);
          }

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
        } else if (methodName === "find" && node.arguments.length >= 1) {
          const callInProvinceScope = inProvinceScope || expressionReferencesProvince(receiver);
          if (
            callInProvinceScope &&
            !hasIdSortOkPragma(content, sf, node) &&
            !isSafelyOrdered(receiver, localInitializers, safelySortedVars) &&
            !predicateMatchesUniqueId(node.arguments[0]!)
          ) {
            const receiverClass = classifyReceiver(receiver, localInitializers);
            if (receiverClass.isGenerated) {
              report(
                node,
                `Unguarded .find(...) on ${receiverClass.detail ?? "generated runtime IDs"} violates Province ID-sort invariance. Sort by creationOrdinal/creationRank/manifestIndex first, match by unique ID, or annotate with "// id-sort-ok: <reason>".`,
              );
            }
          }
        } else if (
          methodName === "slice" &&
          node.arguments.length >= 2 &&
          isNumericZeroLiteral(node.arguments[0]!)
        ) {
          const callInProvinceScope = inProvinceScope || expressionReferencesProvince(receiver);
          if (
            callInProvinceScope &&
            !hasIdSortOkPragma(content, sf, node) &&
            !isSafelyOrdered(receiver, localInitializers, safelySortedVars)
          ) {
            const receiverClass = classifyReceiver(receiver, localInitializers);
            if (receiverClass.isGenerated) {
              report(
                node,
                `Unguarded .slice(0, ...) on ${receiverClass.detail ?? "generated runtime IDs"} violates Province ID-sort invariance. Sort by creationOrdinal/creationRank/manifestIndex first or annotate with "// id-sort-ok: <reason>".`,
              );
            }
          }
        }
      }
    }

    // Check unguarded `[0]` element access on generated runtime ID collections
    if (
      ts.isElementAccessExpression(node) &&
      isNumericZeroLiteral(node.argumentExpression) &&
      !(
        ts.isBinaryExpression(node.parent) &&
        node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        node.parent.left === node
      )
    ) {
      const receiver = node.expression;
      const unwrappedRecv = unwrapExpr(receiver);
      const isSpliceCall =
        ts.isCallExpression(unwrappedRecv) &&
        ts.isPropertyAccessExpression(unwrapExpr(unwrappedRecv.expression)) &&
        (unwrapExpr(unwrappedRecv.expression) as ts.PropertyAccessExpression).name.text === "splice";

      if (!isSpliceCall && !isRecordMapRepresentativeLookup(node)) {
        const accessInProvinceScope = inProvinceScope || expressionReferencesProvince(receiver);
        if (
          accessInProvinceScope &&
          !hasIdSortOkPragma(content, sf, node) &&
          !isSafelyOrdered(receiver, localInitializers, safelySortedVars)
        ) {
          const receiverClass = classifyReceiver(receiver, localInitializers);
          if (receiverClass.isGenerated) {
            report(
              node,
              `Unguarded [0] access on ${receiverClass.detail ?? "generated runtime IDs"} violates Province ID-sort invariance. Sort by creationOrdinal/creationRank/manifestIndex first or annotate with "// id-sort-ok: <reason>".`,
            );
          }
        }
      }
    }

    // Scope propagation into child nodes
    if (ts.isBlock(node)) {
      const childInits = new Map(localInitializers);
      const childSorted = new Set(safelySortedVars);
      ts.forEachChild(node, (child) => visit(child, inProvinceScope, childInits, childSorted));
      return;
    }

    if (ts.isIfStatement(node)) {
      visit(node.expression, inProvinceScope, localInitializers, safelySortedVars);
      const condHasProvince = expressionReferencesProvince(node.expression);
      const isNegated =
        ts.isPrefixUnaryExpression(unwrapParens(node.expression)) &&
        unwrapParens(node.expression).kind === ts.SyntaxKind.PrefixUnaryExpression &&
        (unwrapParens(node.expression) as ts.PrefixUnaryExpression).operator ===
          ts.SyntaxKind.ExclamationToken;
      const thenScope = inProvinceScope || (condHasProvince && !isNegated);
      const elseScope = inProvinceScope || (condHasProvince && isNegated);
      visit(node.thenStatement, thenScope, new Map(localInitializers), new Set(safelySortedVars));
      if (node.elseStatement !== undefined) {
        visit(node.elseStatement, elseScope, new Map(localInitializers), new Set(safelySortedVars));
      }
      return;
    }

    if (ts.isConditionalExpression(node)) {
      visit(node.condition, inProvinceScope, localInitializers, safelySortedVars);
      const condHasProvince = expressionReferencesProvince(node.condition);
      visit(node.whenTrue, inProvinceScope || condHasProvince, localInitializers, safelySortedVars);
      visit(node.whenFalse, inProvinceScope, localInitializers, safelySortedVars);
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
      const childSorted = new Set(safelySortedVars);
      ts.forEachChild(node, (child) => visit(child, fnScope, childInits, childSorted));
      return;
    }

    ts.forEachChild(node, (child) => visit(child, inProvinceScope, localInitializers, safelySortedVars));
  }

  visit(sf, alwaysProvinceScoped, new Map(), new Set());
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
