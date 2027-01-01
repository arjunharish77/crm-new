import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { helpArticles } from "@/lib/help/content";
import { allBlocks } from "@/lib/help/parse";
import { API_ROUTES, apiReference } from "@/lib/server/api-reference";
import { captureStatus } from "@/lib/server/capture/answer";
import { leadListQuery, opportunityListQuery } from "@/lib/server/api-list-query";

vi.mock("@/lib/server/phone", () => ({ getTenantPhoneCountry: vi.fn(async () => "IN") }));

type Any = Record<string, any>;
const ROOT = path.join(process.cwd(), "src/app/api/v1");
const reference = apiReference() as Any;
const page = readFileSync(path.join(process.cwd(), "src/help/articles/connect/api-reference.md"), "utf8");
// Every word the page gives as code, in tables, text and examples.
const mentioned = new Set((page.match(/[A-Za-z_][\w-]*/g) ?? []));

const routes = (folder: string): string[] => readdirSync(folder).flatMap((name) => {
  const at = path.join(folder, name);
  return statSync(at).isDirectory() ? routes(at) : name === "route.ts" ? [at] : [];
});

describe("the API reference", () => {
  // Apps have their own credentials; the document doesn't describe itself; a key can't be given the right to
  // send email on the API keys screen yet.
  const LEFT_OUT = ["/api/v1/apps", "/api/v1/openapi.json", "/api/v1/communications/messages"];

  it("has every route and method of the API, and no other", () => {
    const real = routes(ROOT).flatMap((file) => {
      const address = `/api/v1${path.dirname(file).slice(ROOT.length)}`;
      if (LEFT_OUT.some((left) => address === left || address.startsWith(`${left}/`))) return [];
      return [...readFileSync(file, "utf8").matchAll(/export (?:async function|const) (GET|POST|PUT|PATCH|DELETE)\b/g)].map((match) => `${match[1]!.toLowerCase()} ${address}`);
    }).sort();
    const described = Object.entries(reference.paths as Any).flatMap(([address, methods]) => Object.keys(methods).map((method) => `${method} ${address}`)).sort();
    expect(described).toEqual(real);
    expect(API_ROUTES.map((route) => `${route.method} ${route.path}`).sort()).toEqual(real);
  });

  it("points only to parts that exist", () => {
    const names = [...JSON.stringify(reference).matchAll(/"#\/components\/schemas\/(\w+)"/g)].map((match) => match[1]!);
    expect(names.length).toBeGreaterThan(5);
    expect(names.filter((name) => !reference.components.schemas[name])).toEqual([]);
  });

  it("holds nothing internal and no name", () => {
    expect(JSON.stringify(reference)).not.toMatch(/unnati|tenant|smoke/i);
  });

  it("has a help page with every address, field, parameter and refusal", () => {
    const missing: string[] = [];
    for (const { method, path: address } of API_ROUTES) if (!page.includes(`\`${method.toUpperCase()} ${address}\``)) missing.push(`${method} ${address}`);
    for (const name of ["NewLead", "NewOpportunity", "NewLeadWithOpportunity"]) for (const field of Object.keys(reference.components.schemas[name].properties)) if (!mentioned.has(field)) missing.push(`${name}.${field}`);
    for (const methods of Object.values(reference.paths as Any)) for (const route of Object.values(methods as Any)) {
      for (const parameter of (route as Any).parameters ?? []) if (!mentioned.has(parameter.name)) missing.push(parameter.name);
      for (const status of Object.keys((route as Any).responses)) if (!status.startsWith("2") && !page.includes(`\`${status}\``)) missing.push(status);
    }
    expect(missing).toEqual([]);
  });

  it("knows every answer an added record can get", () => {
    const results = reference.components.schemas.Capture.properties.result.enum as string[];
    const possible = [...new Set([...results.map((result) => captureStatus({ capture: { result: result as "CREATED", message: "" } })), captureStatus({ capture: { result: "EXISTS", message: "", refused: true } })])].map(String).sort();
    expect(possible).toEqual(["200", "201", "409"]);
    for (const methods of Object.values(reference.paths as Any)) if (methods.post) expect(Object.keys(methods.post.responses)).toEqual(expect.arrayContaining(possible));
    for (const result of results) expect(page).toContain(`\`${result}\``);
  });

  it("shows examples a program can read", () => {
    const article = helpArticles().find((item) => item.path === "connect/api-reference")!;
    const code = allBlocks(article.blocks).flatMap((block) => block.kind === "code" ? [block.text] : []);
    expect(code.length).toBeGreaterThan(3);
    for (const example of code.filter((text) => text.startsWith("{"))) expect(() => JSON.parse(example)).not.toThrow();
  });
});

describe("what a list of the API can be asked", () => {
  beforeEach(() => vi.clearAllMocks());
  const ask = (query: string) => leadListQuery("t1", new URLSearchParams(query)) as Promise<Any>;

  it("gives the first 25, newest first, when nothing is asked", async () => {
    expect(await ask("")).toEqual({ page: 1, limit: 25, options: { strictFilters: true, extraWhere: null, sort: null } });
  });

  it("finds by email and phone however they are written", async () => {
    const { options } = await ask("email=%20Demo.Student1@Example.com&phone=%2B91%2012345-67890&page=2&limit=5");
    expect(options.extraWhere).toEqual({ sql: `lower(btrim(email)) = $1 and regexp_replace(phone, '[^0-9]', '', 'g') = $2`, values: ["demo.student1@example.com", "911234567890"] });
    // A plus sign that wasn't encoded arrives as a space.
    expect((await ask("phone=+911234567890")).options.extraWhere.values).toEqual(["911234567890"]);
  });

  it("reads changes oldest first", async () => {
    const { options } = await ask("updatedSince=2026-12-27T10:30:00Z");
    expect(options).toMatchObject({ extraWhere: { sql: '"updatedAt" >= $1', values: ["2026-12-27T10:30:00.000Z"] }, sort: { id: "updatedAt", desc: false } });
  });

  it("refuses a date or number it can't read, instead of giving everything", async () => {
    expect(await ask("updatedSince=yesterday")).toHaveProperty("refused");
    expect(await ask("updatedSince=2026-13-45")).toHaveProperty("refused");
    expect(await ask("phone=abc")).toHaveProperty("refused");
  });

  it("gives the opportunities of one lead", () => {
    expect((opportunityListQuery(new URLSearchParams("leadId=lead-1&updatedSince=2026-12-01")) as Any).options.extraWhere).toEqual({ sql: '"leadId" = $1 and "updatedAt" >= $2', values: ["lead-1", "2026-12-01T00:00:00.000Z"] });
  });
});
