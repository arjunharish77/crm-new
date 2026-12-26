import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// UI review 23 Dec 2026, S1, S2 and K12: fewer start-up requests, answers kept in memory never reach
// another person, pages keep their place while they load, and a table's first paint uses the saved
// row height.
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn(), info: vi.fn() } }));

import { loadCommunicationsEntitlements } from "@/hooks/use-communications-access";
import { loadEmailDomainsEnabled } from "@/hooks/use-communications-email-domains";
import { rememberReportFavourites, rememberedReportFavourites } from "@/hooks/use-report-favourites";
import { DataTable } from "@/components/ui/data-table";
import { libraryGroups, ReportLibrarySkeleton, type LibraryReport } from "@/components/reports/report-library";
import { resetSessionCaches, setSessionCacheScope } from "@/lib/session-cache-registry";

const read = (path: string) => readFileSync(path, "utf8");
const asUser = (tenantId: string, userId: string, impersonating = false) => setSessionCacheScope({ tenantId, userId, impersonating });
const answer = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const fetchMock = vi.fn();

beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    setSessionCacheScope({});
    resetSessionCaches();
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("Communications entitlements (what this person may do)", () => {
    const forAsha = { features: { EMAIL: true }, actions: ["send"] };
    const forBala = { features: { EMAIL: true }, actions: [] };

    it("is asked once however many parts of the page want it, at the same moment or later", async () => {
        asUser("t-1", "asha");
        fetchMock.mockResolvedValue(answer(forAsha));
        const [first, second] = await Promise.all([loadCommunicationsEntitlements(), loadCommunicationsEntitlements()]);
        expect(first).toEqual(forAsha);
        expect(second).toEqual(forAsha);
        expect(await loadCommunicationsEntitlements()).toEqual(forAsha);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledWith("/api/communications/entitlements", { credentials: "same-origin" });
    });

    it("never gives one person's answer to another person of the same workspace, or to an impersonator", async () => {
        asUser("t-1", "asha");
        fetchMock.mockResolvedValueOnce(answer(forAsha));
        expect(await loadCommunicationsEntitlements()).toEqual(forAsha);
        asUser("t-1", "bala");
        fetchMock.mockResolvedValueOnce(answer(forBala));
        expect(await loadCommunicationsEntitlements()).toEqual(forBala);
        asUser("t-1", "asha", true);
        fetchMock.mockResolvedValueOnce(answer(forBala));
        expect(await loadCommunicationsEntitlements()).toEqual(forBala);
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("is asked again after sign-out", async () => {
        asUser("t-1", "asha");
        fetchMock.mockResolvedValue(answer(forAsha));
        await loadCommunicationsEntitlements();
        resetSessionCaches();
        await loadCommunicationsEntitlements();
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("does not keep an answer that arrives after the person changed", async () => {
        asUser("t-1", "asha");
        let arrive: (value: unknown) => void = () => undefined;
        fetchMock.mockReturnValueOnce(new Promise((resolve) => { arrive = resolve; }));
        const pending = loadCommunicationsEntitlements();
        asUser("t-2", "bala");
        arrive(answer(forAsha));
        await pending;
        fetchMock.mockResolvedValueOnce(answer(forBala));
        expect(await loadCommunicationsEntitlements()).toEqual(forBala);
    });

    it("keeps a refusal, but asks again after a server error or no network", async () => {
        asUser("t-1", "asha");
        fetchMock.mockResolvedValueOnce(answer({ error: "no" }, 403));
        expect(await loadCommunicationsEntitlements()).toBeNull();
        expect(await loadCommunicationsEntitlements()).toBeNull();
        expect(fetchMock).toHaveBeenCalledTimes(1);

        asUser("t-1", "bala");
        fetchMock.mockResolvedValueOnce(answer({ error: "down" }, 503));
        expect(await loadCommunicationsEntitlements()).toBeNull();
        fetchMock.mockRejectedValueOnce(new Error("offline"));
        expect(await loadCommunicationsEntitlements()).toBeNull();
        fetchMock.mockResolvedValueOnce(answer(forBala));
        expect(await loadCommunicationsEntitlements()).toEqual(forBala);
        expect(fetchMock).toHaveBeenCalledTimes(4);
    });
});

describe("Email domains switch", () => {
    it("is asked once and shared by the menu and the settings page", async () => {
        asUser("t-1", "admin");
        fetchMock.mockResolvedValue(answer({ enabled: true }));
        expect(await Promise.all([loadEmailDomainsEnabled(), loadEmailDomainsEnabled()])).toEqual([true, true]);
        expect(await loadEmailDomainsEnabled()).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("is asked again for another workspace, after sign-out, and after a request that failed outright", async () => {
        asUser("t-1", "admin");
        fetchMock.mockResolvedValueOnce(answer({ enabled: true }));
        expect(await loadEmailDomainsEnabled()).toBe(true);
        asUser("t-2", "admin-2");
        fetchMock.mockResolvedValueOnce(answer({ enabled: false }));
        expect(await loadEmailDomainsEnabled()).toBe(false);
        resetSessionCaches();
        fetchMock.mockRejectedValueOnce(new Error("offline"));
        await expect(loadEmailDomainsEnabled()).rejects.toThrow("offline");
        fetchMock.mockResolvedValueOnce(answer({ enabled: true }));
        expect(await loadEmailDomainsEnabled()).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    // Review 24 Dec 2026: a server error was kept as "off", hiding Email domains until a reload.
    it("isn't kept as off after a server error, but a refusal is the answer", async () => {
        asUser("t-1", "admin");
        fetchMock.mockResolvedValueOnce(answer({ message: "boom" }, 503));
        await expect(loadEmailDomainsEnabled()).rejects.toThrow("EMAIL_DOMAINS_SWITCH_UNAVAILABLE");
        fetchMock.mockResolvedValueOnce(answer({ enabled: true }));
        expect(await loadEmailDomainsEnabled()).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        resetSessionCaches();
        fetchMock.mockResolvedValueOnce(answer({ message: "no" }, 403));
        expect(await loadEmailDomainsEnabled()).toBe(false);
        expect(await loadEmailDomainsEnabled()).toBe(false);
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });
});

describe("starred reports kept for the next visit to Reports", () => {
    const stars = { standard: ["pipeline_by_stage"], saved: [{ id: "r-1", name: "Mine" }] };

    it("belong to one person and are dropped on sign-out", () => {
        asUser("t-1", "asha");
        expect(rememberedReportFavourites()).toBeNull();
        rememberReportFavourites(stars);
        expect(rememberedReportFavourites()).toEqual(stars);
        asUser("t-1", "bala");
        expect(rememberedReportFavourites()).toBeNull();
        asUser("t-1", "asha");
        expect(rememberedReportFavourites()).toEqual(stars);
        resetSessionCaches();
        expect(rememberedReportFavourites()).toBeNull();
    });

    it("an answer asked for by the previous person is not kept", () => {
        asUser("t-1", "asha");
        rememberReportFavourites(stars, "t-9:someone-else");
        expect(rememberedReportFavourites()).toBeNull();
    });
});

describe("requests a page no longer makes", () => {
    it("lead statuses wait until a signed-in person has a call popup", () => {
        const source = read("src/providers/inbound-call-popup-provider.tsx");
        expect(source).toContain("useLeadStatuses({ enabled: !!user && queue.length > 0 })");
    });

    it("Exports doesn't ask for the workspace settings again, or overwrite the person's time zone", () => {
        const source = read("src/app/dashboard/exports/page.tsx");
        expect(source).not.toContain('apiFetch("/settings/general")');
        expect(source).not.toContain("saveDisplaySettings");
    });
});

describe("a table's row height on first paint", () => {
    const columns = [{ accessorKey: "name", header: "Name" }];
    const table = (props: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(DataTable as any, { data: [{ name: "Asha" }], columns, storageKey: "density-test", ...props }));
    const rowClass = (html: string) => /<tbody[^>]*>\s*<tr[^>]*class="([^"]*)"/.exec(html)?.[1] ?? "";

    it("a server render uses the screen's default whatever this browser saved, so hydration matches", () => {
        const saved = new Map([["data-table-density:density-test", "comfortable"], ["unnatify.personalization", JSON.stringify({ density: "comfortable" })]]);
        vi.stubGlobal("window", { localStorage: { getItem: (key: string) => saved.get(key) ?? null, setItem: () => undefined, removeItem: () => undefined }, addEventListener: () => undefined, removeEventListener: () => undefined, matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }) });
        expect(rowClass(table())).toContain("h-8");
        expect(rowClass(table({ defaultDensity: "comfortable" }))).toContain("h-9");
    });

    it("the saved value is read while rendering, not in an effect after the first paint", () => {
        const source = read("src/components/ui/data-table.tsx");
        const hook = source.slice(source.indexOf("function useDensity"), source.indexOf("function useColumnVisibility"));
        expect(hook).toContain("React.useSyncExternalStore(subscribeTableDensity, () => readTableDensity(storageKey), noSavedDensity)");
        expect(hook).toContain("useCachedPersonalization()?.density");
        expect(hook).not.toContain("useEffect");
    });
});

describe("the reports list while the stars load", () => {
    it("has a row for every report of an open group, in the same groups and grid as the real list", () => {
        const reports: LibraryReport[] = [
            { value: "a", label: "A", description: "First", category: "Sales", href: "/a" },
            { value: "b", label: "B", description: "Second", category: "Sales", href: "/b" },
            { value: "c", label: "C", description: "Third", category: "Team", href: "/c" },
        ];
        // Sales is open until the person chooses; Team is folded, in the placeholder as in the list.
        const html = renderToStaticMarkup(createElement(ReportLibrarySkeleton, { groups: libraryGroups(reports, []) }));
        expect(html.match(/<li /g)).toHaveLength(2);
        expect(html.match(/rounded-lg border bg-card/g)).toHaveLength(2);
        expect(html).toContain("grid gap-x-3 border-t px-1.5 py-1 md:grid-cols-2 2xl:grid-cols-3");
        expect(html).toContain("Loading reports");
        // A search opens every group, in both.
        expect(renderToStaticMarkup(createElement(ReportLibrarySkeleton, { groups: libraryGroups(reports, []), search: "a" })).match(/<li /g)).toHaveLength(3);
        const source = read("src/components/reports/report-library.tsx");
        for (const part of ["LIST", "GROUP", "GRID"]) expect(source.match(new RegExp(`className=\\{${part}\\}`, "g"))).toHaveLength(2);
        expect(source.match(/cn\(ROW|className=\{ROW\}/g)).toHaveLength(2);
        expect(source.match(/useOpenReportGroups\(\)/g)).toHaveLength(3);
    });

    it("the page waits for the stars before it lists the reports", () => {
        const page = read("src/app/dashboard/reports/page.tsx");
        expect(page).toContain("favouritesLoaded || !user");
        expect(page).toContain("<ReportLibrarySkeleton groups={groups} search={search} />");
    });
});
