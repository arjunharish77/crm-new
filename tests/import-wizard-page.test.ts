import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// Piece 4 (import wizard): the /dashboard/imports/new page picks the module from ?module= and is
// behind the same admin guard as Settings; the Leads and Opportunities lists link to it.
vi.mock("@/components/auth/role-guard", () => ({
    RoleGuard: ({ children, requiredRole, denied }: { children: ReactNode; requiredRole: string; denied?: ReactNode }) =>
        createElement("div", { "data-guard": requiredRole }, children, createElement("aside", null, denied)),
}));
vi.mock("@/components/imports/import-wizard", () => ({
    ImportWizard: ({ module }: { module: string }) => createElement("div", { "data-wizard": module }),
}));

vi.mock("@/components/capture/from-an-agency", () => ({ FromAnAgency: () => createElement("div", { "data-agency": true }) }));

import NewImportPage from "@/app/dashboard/imports/new/page";

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
const renderPage = async (params: Record<string, string | string[] | undefined>) =>
    renderToStaticMarkup(await NewImportPage({ searchParams: Promise.resolve(params) }));

describe("import wizard page", () => {
    it("opens the opportunity wizard behind the admin guard", async () => {
        const html = await renderPage({ module: "opportunity" });
        expect(html).toContain('data-guard="Tenant Admin"');
        // Anyone else is told so, instead of being sent to the list without a word (review B5).
        expect(html).toContain("You don&#x27;t have access to imports");
        expect(html).toContain('data-wizard="OPPORTUNITY"');
        expect(html).toContain("Import opportunities");
        expect(html).toContain('href="/dashboard/opportunities"');
    });
    it("defaults to leads for a missing or unsupported module", async () => {
        for (const params of [{}, { module: "ACTIVITY" }, { module: ["LEAD", "OPPORTUNITY"] }]) {
            const html = await renderPage(params);
            expect(html).toContain('data-wizard="LEAD"');
            expect(html).toContain("Import leads");
            expect(html).toContain("data-agency");
        }
    });
});

describe("entry points", () => {
    it("the Leads and Opportunities lists show the Import button for their module", () => {
        expect(read("src/app/dashboard/leads/page.tsx")).toContain('<ImportButton module="LEAD" />');
        expect(read("src/app/dashboard/opportunities/page.tsx")).toContain('<ImportButton module="OPPORTUNITY" />');
    });
    it("Settings › Integrations › Imports links to the wizard and keeps the quick import dialog", () => {
        const section = read("src/app/dashboard/settings/integrations/section-imports.tsx");
        expect(section).toContain('href="/dashboard/imports/new?module=LEAD"');
        expect(section).toContain('href="/dashboard/imports/new?module=OPPORTUNITY"');
        expect(section).toContain("setIsImportOpen(true)");
    });
});
