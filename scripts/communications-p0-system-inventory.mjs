/* Read-only source inventory; no DB/env loading, SQL execution or provider requests.
 * Run from the repository root with Node 24. JSON includes locations/names, never SQL.
 * This is a static call/reference map, not a security or reachability certificate.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const root = process.cwd();
function filesIn(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? filesIn(file) : /\.(?:[cm]?[jt]sx?)$/.test(file) ? [file] : [];
  });
}
const roots = ["src", "scripts"].flatMap(dir => filesIn(path.join(root, dir)));
const config = ts.readConfigFile(path.join(root, "tsconfig.json"), ts.sys.readFile);
if (config.error) throw new Error("Cannot read tsconfig.json");
const options = ts.parseJsonConfigFileContent(config.config, ts.sys, root).options;
const program = ts.createProgram(roots, { ...options, allowJs: true, checkJs: false, noEmit: true, incremental: false });
const checker = program.getTypeChecker();
const relative = file => path.relative(root, file).split(path.sep).join("/");
const sources = program.getSourceFiles().filter(file => roots.includes(file.fileName));
const rootFunctions = new Map([
  ["src/lib/db/query.ts", new Set(["queryAsSystem", "queryOneAsSystem", "executeAsSystem"])],
  ["src/lib/db/pool.ts", new Set(["getPool", "getRuntimePool", "getRealtimePool", "withClient"])],
  ["src/lib/db/transaction.ts", new Set(["withTransaction", "withRestrictedTenantTransaction"])],
]);
function declaredName(node) {
  if (node.name && ts.isIdentifier(node.name)) return node.name.text;
  if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) return node.parent.name.text;
  if (ts.isPropertyAssignment(node.parent)) return node.parent.name.getText();
  return null;
}
function location(node) {
  const source = node.getSourceFile();
  return { file: relative(source.fileName), line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1 };
}
function functionId(node) {
  const loc = location(node);
  return `${loc.file}:${loc.line}:${declaredName(node) || "<callback>"}`;
}
function ownerOf(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isFunctionLike(p) && p.body) return functionId(p);
  }
  return `${relative(node.getSourceFile().fileName)}:<module>`;
}
function targets(expression, seen = new Set()) {
  if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isNonNullExpression(expression)) return targets(expression.expression, seen);
  if (ts.isConditionalExpression(expression)) return [...targets(expression.whenTrue, seen), ...targets(expression.whenFalse, seen)];
  let symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(expression) ? expression.name : expression);
  if (!symbol || seen.has(symbol)) return [];
  seen = new Set(seen).add(symbol);
  while (symbol.flags & ts.SymbolFlags.Alias) {
    symbol = checker.getAliasedSymbol(symbol);
    if (seen.has(symbol)) return [];
    seen.add(symbol);
  }
  return (symbol.declarations || []).flatMap(declaration => {
    if (ts.isVariableDeclaration(declaration) && declaration.initializer) {
      if (ts.isFunctionLike(declaration.initializer)) return [declaration.initializer];
      return targets(declaration.initializer, seen);
    }
    return ts.isFunctionLike(declaration) ? [declaration] : [];
  });
}
const calls = [];
const edges = [];
const registrations = [];
const credentialReferences = [];
const pgImports = [];
const pgConstructors = [];
const functions = new Map();
for (const source of sources) {
  function visit(node) {
    if (ts.isFunctionLike(node) && node.body) functions.set(functionId(node), { ...location(node), name: declaredName(node) || "<callback>", parent: ownerOf(node) });
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === "pg") pgImports.push(location(node));
    if (ts.isNewExpression(node)) {
      let symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression);
      if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
      if (symbol?.declarations?.some(declaration => /\/(?:@types\/)?pg\//.test(declaration.getSourceFile().fileName))) pgConstructors.push({ ...location(node), name: symbol.name });
    }
    if (ts.isPropertyAccessExpression(node) && /^process\.env$/.test(node.expression.getText(source)) && /DATABASE_URL|ENFORCE_TENANT_RLS/.test(node.name.text)) credentialReferences.push({ ...location(node), name: node.name.text });
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression) && node.expression.text === "require" && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === "pg") pgImports.push(location(node));
      const owner = ownerOf(node);
      for (const target of targets(node.expression)) {
        const file = relative(target.getSourceFile().fileName);
        if (!file.startsWith("src/") && !file.startsWith("scripts/")) continue;
        const name = declaredName(target);
        const targetId = functionId(target);
        edges.push({ from: owner, to: targetId, ...location(node) });
        if (rootFunctions.get(file)?.has(name)) {
          const nullContext = name === "withTransaction" && node.arguments[0]?.kind === ts.SyntaxKind.NullKeyword;
          calls.push({ ...location(node), owner, target: name, nullContext, conditional: ts.isParenthesizedExpression(node.expression) && ts.isConditionalExpression(node.expression.expression) });
        }
      }
      // Registration is lexical evidence only: an argument reference is not proof of invocation.
      for (const argument of node.arguments) {
        for (const target of targets(argument)) {
          if (functions.has(functionId(target)) || relative(target.getSourceFile().fileName).startsWith("src/")) registrations.push({ ...location(argument), owner, target: functionId(target) });
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}
const privileged = calls.filter(call => ["queryAsSystem", "queryOneAsSystem", "executeAsSystem", "getPool", "getRealtimePool", "withClient"].includes(call.target) || call.nullContext);
const sourcePrivileged = privileged.filter(call => call.file.startsWith("src/"));
const incoming = new Map();
for (const edge of edges) {
  if (!incoming.has(edge.to)) incoming.set(edge.to, []);
  incoming.get(edge.to).push({ owner: edge.from, file: edge.file, line: edge.line });
}
const ancestors = new Set(sourcePrivileged.map(call => call.owner));
let changed = true;
while (changed) {
  changed = false;
  for (const edge of edges) if (ancestors.has(edge.to) && !ancestors.has(edge.from)) { ancestors.add(edge.from); changed = true; }
  for (const id of [...ancestors]) {
    const parent = functions.get(id)?.parent;
    if (parent && !ancestors.has(parent)) { ancestors.add(parent); changed = true; }
  }
}
const byFile = {};
for (const call of sourcePrivileged) {
  byFile[call.file] ||= {};
  const kind = call.nullContext ? "withTransaction(null)" : call.target;
  byFile[call.file][kind] = (byFile[call.file][kind] || 0) + 1;
}
const output = {
  scope: "Current src and scripts only; no website, env reading, DB connection or provider request",
  limits: "TypeScript-resolved named/aliased/namespace/re-export/local alias and conditional calls; call edges and lexical callback parents. Dynamic imports, reflective calls, runtime DI, external clients, computed env keys, ordinary query/client authority and SQL are not certified. Registrations are references, not proof of execution. No tests/apps/ml-service traversal.",
  totals: { scannedFiles: sources.length, sourcePrivilegedSites: sourcePrivileged.length, sourcePrivilegedFiles: Object.keys(byFile).length, scriptPrivilegedSites: privileged.length - sourcePrivileged.length },
  byFile,
  privilegedCalls: privileged,
  contextualTransactions: calls.filter(call => ["withTransaction", "withRestrictedTenantTransaction"].includes(call.target) && !call.nullContext),
  functions: [...ancestors].sort().map(id => ({ id, incoming: incoming.get(id) || [], registrations: registrations.filter(ref => ref.target === id) })),
  pgImports,
  pgConstructors,
  credentialReferences,
};
process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
