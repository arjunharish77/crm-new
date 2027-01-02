import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { describe, expect, it } from "vitest";

// What a page downloads before it is used, read from the imports (January 2027 audit, FE-10, FE-11, FE-12). A page
// brings its own file and the layouts above it, and everything those import; `import()` is left out, because that part
// is fetched when it is needed.
const SPEC = /(?:^|\n)\s*(?:import|export)\s+(type\s+)?(?:[^"';]*?\sfrom\s+)?["']([^"']+)["']/g;

function fileOf(base: string, spec: string): string | null {
  const path = spec.startsWith("@/") ? join("src", spec.slice(2)) : spec.startsWith(".") ? normalize(join(dirname(base), spec)) : null;
  if (!path) return null;
  return [path, `${path}.ts`, `${path}.tsx`, join(path, "index.ts"), join(path, "index.tsx")].find((file) => existsSync(file) && statSync(file).isFile()) ?? null;
}

const sources = new Map<string, string>();
const read = (file: string) => sources.get(file) ?? sources.set(file, readFileSync(file, "utf8")).get(file)!;

/** Every file and package reached, each with the file that brought it in. */
function reached(entries: string[]) {
  const files = new Map<string, string | null>(entries.map((entry) => [entry, null])), packages = new Map<string, string>();
  for (const file of files.keys()) {
    // What runs on the server never reaches the browser.
    if (file.includes("/lib/server/")) continue;
    for (const [, typeOnly, spec] of read(file).matchAll(SPEC)) {
      if (typeOnly) continue;
      const found = fileOf(file, spec);
      if (found) { if (!files.has(found)) files.set(found, file); } else if (!packages.has(spec)) packages.set(spec, file);
    }
  }
  return { files, packages };
}

const pages = (readdirSync("src/app", { recursive: true }) as string[]).map((file) => join("src/app", file)).filter((file) => /\/page\.tsx$/.test(file));
/** The page with the layouts above it, the root one left out: that is the same for all. */
function withLayouts(page: string) {
  const files = [page];
  for (let folder = dirname(page); folder !== "src/app"; folder = dirname(folder)) if (existsSync(join(folder, "layout.tsx"))) files.push(join(folder, "layout.tsx"));
  return files;
}
const area = (page: string) => page.split("/")[2];
const CRM = ["dashboard", "platform-admin"];
// Pages outside those two that ask who is signed in.
const ASKS_WHO = ["change-password", "oauth"];
const open = pages.filter((page) => ![...CRM, ...ASKS_WHO].includes(area(page)));
const SIGN_IN = ["login", "reset-password", "forgot-password", "change-password", "accept-invitation"];

describe("pages for people who aren't signed in", () => {
  it("are all found", () => {
    expect(new Set(open.map(area))).toEqual(new Set(["page.tsx", "accept-invitation", "agency", "book", "bootstrap", "case-survey", "f", "forgot-password", "help", "login", "portal-preview", "portal-site", "portal-upload", "public-form", "reply-to", "reset-password", "unsubscribe"]));
  });

  it("bring nothing of the CRM's frame, and so never ask who is signed in", () => {
    for (const page of ["src/app/layout.tsx", "src/app/error.tsx", "src/app/not-found.tsx", "src/app/global-error.tsx"]) {
      expect([...reached([page]).files.keys()].filter((file) => file.startsWith("src/providers/")), page).toEqual([]);
    }
    for (const page of open) expect([...reached(withLayouts(page)).files].filter(([file]) => file.startsWith("src/providers/")), page).toEqual([]);
  });

  it("have around them what they use: messages, questions, tips", () => {
    for (const page of [...open, ...pages.filter((file) => ASKS_WHO.includes(area(file)))]) {
      const { files, packages } = reached(withLayouts(page)), layouts = withLayouts(page).slice(1).map(read).join("\n");
      const texts = [...files.keys()].filter((file) => file !== "src/lib/api.ts" && !file.startsWith("src/components/ui/"));
      if (packages.has("sonner") && texts.some((file) => /\btoast(\.\w+)?\(/.test(read(file)) && /from ["']sonner["']/.test(read(file)))) expect(layouts, page).toContain("<Toaster");
      if (texts.some((file) => file !== "src/components/common/dialogs-provider.tsx" && /\buse(Confirm|AskText)\(\)/.test(read(file)))) expect(layouts, page).toContain("<DialogsProvider>");
      if (files.has("src/components/ui/tooltip.tsx")) expect(layouts, page).toContain("<TooltipProvider>");
      if (texts.some((file) => /\buseAuth\(\)/.test(read(file)))) expect(layouts, page).toContain("<AuthProvider>");
    }
  });
});

describe("what stays out of a page until it is needed", () => {
  it("the animation library on the sign-in pages", () => {
    for (const page of pages.filter((file) => [...SIGN_IN, "oauth"].includes(area(file)))) expect(reached(withLayouts(page)).packages.get("framer-motion"), page).toBeUndefined();
  });

  it("zod in the frame around every CRM page", () => {
    for (const entry of ["src/app/dashboard/layout.tsx", "src/app/platform-admin/layout.tsx", "src/components/layout/header.tsx", "src/lib/report-catalog.ts"]) expect(reached([entry]).packages.get("zod"), entry).toBeUndefined();
  });

  it("recharts, everywhere: a chart fetches it when it is drawn", () => {
    for (const page of pages) expect(reached(withLayouts(page)).packages.get("recharts"), page).toBeUndefined();
  });
});
