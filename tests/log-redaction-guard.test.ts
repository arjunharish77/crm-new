// G5 credential contract §3.6 rule 2 (rollout): every server-side `console.*` call that prints an
// error, an error message or a payload passes the logged value through the shared redactor
// (`redactForLog` / `redactText` from src/lib/log-redaction.ts). `logEvent` already redacts, so it
// is not scanned.
//
// How the scan works (TypeScript AST, so comments, strings and regex literals can't confuse it):
//   - files: src/**/*.ts(x) without a "use client" directive, and scripts/worker.ts;
//   - every `console.error/warn/log/info/debug/trace` that is called (directly, or as a branch of
//     a parenthesised `cond ? console.log : console.error` callee) has its arguments checked;
//   - an argument is risky when it reads an identifier named like an error or a payload
//     (`error`, `err`, `e`, `*Error`, `cause`, `reason`, `message`, `body`, `headers`, `payload`,
//     `response`, `request`, ...) or a `.message`/`.stack`/`.body`/`.headers`/`.response`/
//     `.payload` property, outside a `redactForLog(...)`/`redactText(...)` call;
//   - not risky: the operand of `instanceof`/`typeof`, and a chain that ends in a plain scalar
//     property (`response.status`, `error.code`, `request.toolChoice.name`, ...);
//   - `console.*` passed by reference (e.g. `.catch(console.error)`) always fails: it would log
//     the raw error.
// A call that is safe for a reason the scan can't see goes in ALLOWLIST with that reason. An
// allowlist entry that no longer matches anything fails too, so the list can't go stale.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");
const CONSOLE_METHODS = new Set(["error", "warn", "log", "info", "debug", "trace"]);
const REDACTORS = new Set(["redactForLog", "redactText"]);
const RISKY_NAME = /^(?:e|err|errs|error|errors|cause|reason|message|body|rawBody|headers|payload|response|res|request|req|details?)$|(?:Error|Err|Errors)$/;
const RISKY_PROPERTY = new Set(["message", "stack", "body", "headers", "response", "payload"]);
const SAFE_SCALAR_PROPERTY = new Set(["status", "statusCode", "code", "name", "type", "id", "length", "ok"]);

// "<file> | <the name the scan flagged>" -> why that file's calls are safe without the redactor.
const ALLOWLIST: Record<string, string> = {
  "src/lib/server/settings-check.ts | errors":
    "checkSettings' fixed messages: setting NAMES and rule descriptions, never a setting's value.",
  "src/lib/server/settings-check.ts | message":
    "The same fixed checkSettings messages joined into one line.",
};

type Finding = { file: string; line: number; key: string; reason: string };

function isServerFile(text: string) {
  return !/^(?:\s*(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/))*\s*["']use client["']/.test(text);
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name !== "node_modules") out.push(...listFiles(full));
    } else if (/\.tsx?$/.test(name) && !name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

function consoleMethodOf(node: ts.Node): string | null {
  if (!ts.isPropertyAccessExpression(node)) return null;
  if (!ts.isIdentifier(node.expression) || node.expression.text !== "console") return null;
  return CONSOLE_METHODS.has(node.name.text) ? node.name.text : null;
}

// From a `console.x` reference, climb through parentheses and conditional branches; the call it
// ends up as the callee of, or null when it is used as a value (passed by reference).
function enclosingCallOf(ref: ts.Node): ts.CallExpression | null {
  let node: ts.Node = ref;
  for (;;) {
    const parent = node.parent;
    if (ts.isParenthesizedExpression(parent)) node = parent;
    else if (ts.isConditionalExpression(parent) && parent.condition !== node) node = parent;
    else if (ts.isCallExpression(parent) && parent.expression === node) return parent;
    else return null;
  }
}

function isRedactorCall(node: ts.Node) {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && REDACTORS.has(node.expression.text);
}

// Does this argument read an error/payload value outside the redactor?
function riskyReadIn(arg: ts.Node): string | null {
  let found: string | null = null;
  const visit = (node: ts.Node) => {
    if (found || isRedactorCall(node)) return;
    // `x instanceof Error` and `typeof x` only test the value; they don't print it.
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) return;
    if (ts.isTypeOfExpression(node)) return;
    if (ts.isPropertyAccessExpression(node)) {
      if (SAFE_SCALAR_PROPERTY.has(node.name.text)) return;
      if (RISKY_PROPERTY.has(node.name.text)) {
        found = node.getText();
        return;
      }
      visit(node.expression);
      return;
    }
    if (ts.isElementAccessExpression(node)) {
      visit(node.expression);
      return;
    }
    if (ts.isPropertyAssignment(node)) {
      visit(node.initializer); // the key is a name, not a read
      return;
    }
    if (ts.isShorthandPropertyAssignment(node)) {
      if (RISKY_NAME.test(node.name.text)) found = node.name.text;
      return;
    }
    if (ts.isIdentifier(node)) {
      if (RISKY_NAME.test(node.text) && node.text !== "Error") found = node.text;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(arg);
  return found;
}

function scanSource(file: string, text: string): Finding[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const findings: Finding[] = [];
  const seenCalls = new Set<ts.CallExpression>();
  const visit = (node: ts.Node) => {
    const method = consoleMethodOf(node);
    if (method) {
      const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      const call = enclosingCallOf(node);
      if (!call) {
        findings.push({ file, line, key: `${file} | console.${method} by reference`, reason: `console.${method} passed by reference logs the raw value` });
      } else if (!seenCalls.has(call)) {
        seenCalls.add(call);
        for (const arg of call.arguments) {
          const risky = riskyReadIn(arg);
          if (risky) {
            findings.push({ file, line, key: `${file} | ${risky}`, reason: `logs \`${risky}\` without redactForLog/redactText` });
            break;
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
}

function scanRepository() {
  const files = [...listFiles(path.join(ROOT, "src")), path.join(ROOT, "scripts/worker.ts")];
  const findings: Finding[] = [];
  for (const full of files) {
    const text = readFileSync(full, "utf8");
    if (!text.includes("console") || !isServerFile(text)) continue;
    findings.push(...scanSource(path.relative(ROOT, full).split(path.sep).join("/"), text));
  }
  return findings;
}

describe("log redaction guard (scanner)", () => {
  const scan = (code: string) => scanSource("x.ts", code).map((f) => f.reason);

  it("flags raw errors, error messages and payloads", () => {
    expect(scan(`console.error("x failed", error);`)).toHaveLength(1);
    expect(scan(`console.warn("x", err instanceof Error ? err.message : err);`)).toHaveLength(1);
    expect(scan(`console.error(JSON.stringify({ msg: "X", error: e.message }));`)).toHaveLength(1);
    expect(scan(`console.log("sent", { body, status: 200 });`)).toHaveLength(1);
    expect(scan(`console.info("reply", response);`)).toHaveLength(1);
    expect(scan(`p.catch((dlqError) => console.error(\`dlq \${id}\`, dlqError));`)).toHaveLength(1);
    expect(scan(`p.catch(console.error);`)).toHaveLength(1);
    expect(scan(`(ok ? console.log : console.error)(JSON.stringify({ ...payload }));`)).toHaveLength(1);
  });

  it("accepts redacted values and plain scalars", () => {
    expect(scan(`console.error("x failed", redactForLog(error));`)).toEqual([]);
    expect(scan(`console.warn("x", redactForLog(err instanceof Error ? err.message : err));`)).toEqual([]);
    expect(scan(`console.error(JSON.stringify({ error: error instanceof Error ? redactForLog(error.message).slice(0, 200) : "unknown" }));`)).toEqual([]);
    expect(scan(`console.warn(JSON.stringify({ msg: "X", status: response.status, code: error.code, reason: redactText(body.error.message) }));`)).toEqual([]);
    expect(scan(`console.log(\`[worker] \${job.name}#\${job.id}: completed\`);`)).toEqual([]);
    expect(scan(`console.error("AUTH_LOGIN_FAILED", redactForLog({ stage: "x", error: null, email }));`)).toEqual([]);
    expect(scan(`// console.error("x", error)\nconst s = "console.error(error)";`)).toEqual([]);
  });
});

describe("log redaction guard (repository)", () => {
  const findings = scanRepository();

  it("every server-side console call that logs an error or payload goes through the redactor", () => {
    const unexpected = findings.filter((f) => !(f.key in ALLOWLIST)).map((f) => `${f.file}:${f.line} ${f.reason}`);
    expect(unexpected).toEqual([]);
  });

  it("every allowlist entry still matches a call (no stale entries)", () => {
    const used = new Set(findings.map((f) => f.key));
    expect(Object.keys(ALLOWLIST).filter((key) => !used.has(key))).toEqual([]);
  });
});
