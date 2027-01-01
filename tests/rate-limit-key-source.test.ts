import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// AUTH-20 and ATK-04 (audit of January 2027). Every part of a limiter's key is followed back to where it comes from:
//   address: an IP address counts by its connection (connectionFromRequest, connectionOf), never as it is, because a
//            home has 2^64 IPv6 addresses;
//   caller:  text that a caller chose (a part of the address, a query, a body) is hashed, goes through senderCounter, or
//            was looked up first, because each new key takes memory in the Redis of the job queues.
// What can't be followed fails too. Fix the key; an entry below needs a reason why the value is safe.
const EXCEPTIONS: Array<[place: RegExp, reason: string]> = [
  [/\/booking\/.* (\w+\.)?ip$/, "publicRoute (booking/http.ts) hands on connectionFromRequest, never the address"],
  [/booking\/http\.ts options\.slow$/, "a word written in the route, not in the request"],
  [/portals\/invitations\.ts (leadId|portalId)$/, "openLead and findPortal have found both in the person's workspace"],
  [/portals\/staff-access\.ts key$/, "a list of limits: each holds the person's own id, or that of an account personAccount has found"],
  [/marketplace-inbound\.ts request\.headers$/, "the app's id, counted after the secret that came with it was found to be right"],
  [/tenant-branding-actions\.ts id$/, "only for platform admins, and readWorkspaceBranding has found this workspace"],
];
const placeOf = ({ file, part }: { file: string; part: string }) => `${file} ${part}`;

const LIMITER = /^(check|peek|clear)RateLimit(WithAlert)?$/;
const CONNECTION = new Set(["connectionFromRequest", "connectionOf"]), HASH = new Set(["hashOf", "hashToken", "sha256Hex", "emailKeyPart"]), PLAIN_ADDRESS = new Set(["clientIpFromRequest", "clientIpFromHeaders"]);
const ADDRESS_NAME = /^(ip|sourceIp|ipAddress|clientIp|remoteAddress)$/;
/** Records that were read from the database, or the person who is signed in. Where a name is declared is looked at as well. */
const RECORD = new Set(["user", "admin", "account", "site", "person", "form", "page", "row", "setting", "subscription", "caller", "charge", "who", "candidate", "payment"]);
const RECORD_ID = new Set(["tenantId", "userId"]);
/** Its answer comes out of a token that we signed. */
const SIGNED = new Set(["verifyMfaPendingToken"]);
const FROM_CALLER = /\bparams\b|\.json\(|\.text\(|\.formData\(|safeParse|\.parse\(|searchParams|\bheaders\b|AtMost\(|[bB]ody\b|\braw\b|\bcookies\b/;

type Problem = { file: string; part: string; rule: "address" | "caller"; line: number };
type Sources = Map<string, string>;

function problemsOf(sources: Sources): Problem[] {
  const parsed = new Map<string, ts.SourceFile>(), found: Problem[] = [];
  const parse = (file: string) => { if (!parsed.has(file)) parsed.set(file, ts.createSourceFile(file, sources.get(file)!, ts.ScriptTarget.Latest, true)); return parsed.get(file)!; };
  const visit = (node: ts.Node, see: (node: ts.Node) => void) => { see(node); ts.forEachChild(node, (child) => visit(child, see)); };
  const bare = (node: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isAwaitExpression(node) || ts.isSatisfiesExpression(node) ? bare(node.expression) : node);
  const nameOf = (node: ts.Expression) => (ts.isIdentifier(node) ? node.text : ts.isPropertyAccessExpression(node) ? node.name.text : "");

  /** Where a name gets its value: the nearest declaration around its use. */
  function declarationOf(use: ts.Identifier): ts.VariableDeclaration | ts.BindingElement | ts.ParameterDeclaration | null {
    for (let scope: ts.Node | undefined = use.parent; scope; scope = scope.parent) {
      if (!(ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isFunctionLike(scope) || ts.isForOfStatement(scope) || ts.isCaseClause(scope))) continue;
      let hit: ts.VariableDeclaration | ts.BindingElement | ts.ParameterDeclaration | null = null;
      const look = (node: ts.Node, top: boolean) => {
        if (!top && (ts.isBlock(node) || ts.isFunctionLike(node) || ts.isForOfStatement(node))) return;
        if ((ts.isVariableDeclaration(node) || ts.isBindingElement(node) || ts.isParameter(node)) && ts.isIdentifier(node.name) && node.name.text === use.text) hit ??= node;
        ts.forEachChild(node, (child) => look(child, false));
      };
      look(scope, true);
      if (hit) return hit;
    }
    return null;
  }
  /** Was this name filled from the request? What is handed to a look-up doesn't count: its answer is a record. */
  function fromCaller(made: ts.Node | null): boolean {
    let outer = made;
    while (outer && ts.isBindingElement(outer)) outer = outer.parent.parent;
    if (!outer || !ts.isVariableDeclaration(outer) || !outer.initializer) return false;
    const start = (node: ts.Expression): string => { const inner = bare(node); return ts.isCallExpression(inner) ? `${ts.isPropertyAccessExpression(inner.expression) ? `${start(inner.expression.expression)}.${inner.expression.name.text}` : nameOf(inner.expression)}(` : ts.isPropertyAccessExpression(inner) ? `${start(inner.expression)}.${inner.name.text}` : ts.isBinaryExpression(inner) ? `${start(inner.left)} ${start(inner.right)}` : ts.isIdentifier(inner) ? inner.text : ""; };
    return FROM_CALLER.test(start(outer.initializer));
  }
  const functionName = (fn: ts.Node) => ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) && fn.name && ts.isIdentifier(fn.name) ? fn.name.text : fn.parent && ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name) ? fn.parent.name.text : null);
  /** What the callers of a function of this file hand to one of its parameters. */
  function handedIn(file: string, name: string, index: number) {
    const own = new RegExp(`export\\b[^\\n]*\\b${name}\\b`).test(sources.get(file)!), given: Array<[string, ts.Expression | undefined]> = [];
    const importedAs = file.replace(/^src\//, "").replace(/\.tsx?$/, "").split("/").pop()!;
    for (const [other, text] of sources) {
      if (other !== file && (!own || !new RegExp(`from "[^"]*/${importedAs}"`).test(text))) continue;
      if (!text.includes(`${name}(`)) continue;
      visit(parse(other), (node) => { if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) given.push([other, node.arguments[index]]); });
    }
    return given;
  }

  function check(file: string, input: ts.Expression, depth = 0, hashed = false): void {
    const node = bare(input), source = parse(file);
    const fail = (rule: Problem["rule"]) => void found.push({ file, part: node.getText(source), rule, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
    const again = (next: ts.Expression) => check(file, next, depth, hashed);
    // A hashed text is no longer the caller's choice of a key, but an address in it still is one address.
    const caller = () => { if (!hashed) fail("caller"); };
    if (depth > 6) return fail("caller");
    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(node.kind)) return;
    if (ts.isTemplateExpression(node)) return node.templateSpans.forEach((span) => again(span.expression));
    if (ts.isConditionalExpression(node)) { again(node.whenTrue); return again(node.whenFalse); }
    if (ts.isBinaryExpression(node)) { again(node.left); return again(node.right); }
    if (ts.isArrayLiteralExpression(node)) return node.elements.forEach(again);
    if (ts.isCallExpression(node)) {
      const name = nameOf(node.expression);
      if (CONNECTION.has(name)) return;
      if (PLAIN_ADDRESS.has(name)) return fail("address");
      if (SIGNED.has(name)) return;
      if (HASH.has(name)) return node.arguments.forEach((argument) => check(file, argument, depth, true));
      // .slice(0, 32) and the like: what it is done to.
      if (ts.isPropertyAccessExpression(node.expression)) return again(node.expression.expression);
      // The request as a whole says nothing yet: requireCurrentUser(request) and the like answer with a record.
      return node.arguments.filter((argument) => argument.getText(source) !== "request").forEach(again);
    }
    if (ts.isPropertyAccessExpression(node)) {
      if (ADDRESS_NAME.test(node.name.text)) return fail("address");
      let root: ts.Expression = node;
      while (ts.isPropertyAccessExpression(root) || ts.isNonNullExpression(root)) root = root.expression;
      if (!ts.isIdentifier(root)) return caller();
      const made = declarationOf(root), value = made && "initializer" in made ? made.initializer : undefined;
      const counter = value && bare(value);
      if (counter && ts.isCallExpression(counter) && nameOf(counter.expression) === "senderCounter" && /^(key|refusedKey)$/.test(node.name.text)) return;
      return (RECORD.has(root.text) || RECORD.has(nameOf(node.expression)) || RECORD_ID.has(node.name.text)) && !fromCaller(made) ? undefined : caller();
    }
    if (ts.isIdentifier(node)) {
      const made = declarationOf(node);
      if (node.text === "windowSeconds" || (/^(user|admin)$/.test(node.text) && !fromCaller(made))) return;
      if (!made) return ADDRESS_NAME.test(node.text) ? fail("address") : caller();
      if (ts.isVariableDeclaration(made) && made.initializer) return check(file, made.initializer, depth + 1, hashed);
      if (ts.isVariableDeclaration(made) && ts.isVariableDeclarationList(made.parent) && ts.isForOfStatement(made.parent.parent)) return RECORD_ID.has(node.text) && !FROM_CALLER.test(made.parent.parent.expression.getText(source)) ? undefined : caller();
      if (ts.isParameter(made)) {
        const fn = made.parent, name = functionName(fn), given = name ? handedIn(file, name, fn.parameters.indexOf(made)) : [];
        if (given.length) return given.forEach(([other, argument]) => { if (argument) check(other, argument, depth + 1, hashed); });
      }
      if (ts.isBindingElement(made)) {
        let outer: ts.Node = made;
        while (!ts.isVariableDeclaration(outer) && !ts.isParameter(outer)) outer = outer.parent;
        const loop = outer.parent?.parent, from = loop && ts.isForOfStatement(loop) ? bare(loop.expression) : null, list = from && ts.isIdentifier(from) ? declarationOf(from) : null;
        // A list of names written in the code.
        if (list && ts.isVariableDeclaration(list) && list.initializer && /as const$/.test(list.initializer.getText(source))) return;
      }
      if (ADDRESS_NAME.test(node.text)) return fail("address");
      return RECORD_ID.has(node.text) && !fromCaller(made) ? undefined : caller();
    }
    return caller();
  }

  for (const [file, text] of sources) {
    if (!/RateLimit(WithAlert)?\(/.test(text) || file === "src/lib/server/rate-limit.ts") continue;
    const source = parse(file);
    visit(source, (node) => {
      // The keys: `key` beside a limit or a window, wherever the list of limits is written.
      if (ts.isObjectLiteralExpression(node)) {
        const names = node.properties.map((property) => (property.name && ts.isIdentifier(property.name) ? property.name.text : ""));
        if (!names.includes("key") || !(names.includes("limit") || names.includes("windowSeconds"))) return;
        const key = node.properties[names.indexOf("key")];
        if (ts.isPropertyAssignment(key)) check(file, key.initializer);
        else if (ts.isShorthandPropertyAssignment(key)) {
          const made = declarationOf(key.name);
          // Taken out of one of the lists above, which are looked at where they are written.
          if (made && ts.isBindingElement(made)) return;
          check(file, key.name);
        }
      }
      if (ts.isCallExpression(node) && nameOf(node.expression) === "clearRateLimit") check(file, node.arguments[0]);
    });
  }
  return found.filter((problem, at) => found.findIndex((other) => other.file === problem.file && other.part === problem.part && other.line === problem.line && other.rule === problem.rule) === at);
}

const inCode = (text: string) => problemsOf(new Map([["src/app/api/x/route.ts", text]])).map(({ part, rule }) => `${rule}: ${part}`);
const ROOT = process.cwd();
const everyFile = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? everyFile(join(folder, entry.name)) : /\.tsx?$/.test(entry.name) ? [join(folder, entry.name)] : []));
const inRepo = problemsOf(new Map(everyFile(join(ROOT, "src")).map((file) => [relative(ROOT, file), readFileSync(file, "utf8")])));
const shown = (rule: Problem["rule"]) => inRepo.filter((problem) => problem.rule === rule && !EXCEPTIONS.some(([place]) => place.test(placeOf(problem)))).map(({ file, line, part }) => `${file}:${line} ${part}`);

describe("the keys of the limiter", () => {
  it("count an address by its connection", () => { expect(shown("address")).toEqual([]); });
  it("hold no text of a caller that wasn't checked", () => { expect(shown("caller")).toEqual([]); });
  it("have no exception that isn't needed any more", () => { expect(EXCEPTIONS.filter(([place]) => !inRepo.some((problem) => place.test(placeOf(problem))))).toEqual([]); });
});

describe("the check itself", () => {
  const route = (body: string) => `export async function POST(request: Request, { params }: any) {\n${body}\n}`;
  it("finds a plain address, also through a name, a hash and a helper", () => {
    expect(inCode(route("await checkRateLimit({ key: `a:${clientIpFromRequest(request)}`, limit: 1, windowSeconds: 1 });"))).toEqual(["address: clientIpFromRequest(request)"]);
    expect(inCode(route("const ip = clientIpFromHeaders(request.headers) ?? \"unknown\"; await checkRateLimit({ key: `a:${hashOf(ip)}`, limit: 1, windowSeconds: 1 });"))).toEqual(["address: clientIpFromHeaders(request.headers)"]);
    expect(inCode(`async function slow(who: string) { await checkRateLimit({ key: who, limit: 1, windowSeconds: 1 }); }\n${route("await slow(`a:${call.ip}`);")}`)).toEqual(["address: call.ip"]);
    expect(inCode(route("await peekRateLimit({ key: `a:${options.sourceIp || \"unknown\"}`, limit: 1, windowSeconds: 1 });"))).toEqual(["address: options.sourceIp"]);
  });
  it("finds a part of the address, a query and a body", () => {
    expect(inCode(route("const { id } = await params; await checkRateLimit({ key: `a:${id}`, limit: 1, windowSeconds: 1 });"))).toEqual(["caller: id"]);
    expect(inCode(route("const email = body.email.trim(); const limits = [{ key: `a:${email}`, limit: 1, windowSeconds: 1 }]; for (const limit of limits) await checkRateLimit(limit);"))).toEqual(["caller: body.email"]);
    expect(inCode(route("const who = new URL(request.url).searchParams.get(\"who\"); await checkRateLimit({ key: `a:${who}`, limit: 1, windowSeconds: 1 });"))).toHaveLength(1);
    expect(inCode(route("const row = await request.json(); await checkRateLimit({ key: `a:${row.id}`, limit: 1, windowSeconds: 1 });"))).toEqual(["caller: row.id"]);
  });
  it("lets through a connection, a hash, a saved record and senderCounter", () => {
    expect(inCode(route("const { id } = await params; const sender = await senderCounter(\"a\", id, request); await checkRateLimit({ key: sender.key, limit: 1, windowSeconds: 1 });"))).toEqual([]);
    expect(inCode(route("const ip = connectionFromRequest(request); await checkRateLimit({ key: `a:${ip}:${hashOf(body.email)}`, limit: 1, windowSeconds: 1 });"))).toEqual([]);
    expect(inCode(route("const user = await requireCurrentUser(request); await checkRateLimit({ key: `a:${user.id}`, limit: 1, windowSeconds: 1 });"))).toEqual([]);
  });
});
