import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ apiFetch: vi.fn() }));
vi.mock("next/link", () => ({ default: () => null }));

import { buildLeadColumns, LEAD_DEFAULT_HIDDEN } from "@/app/dashboard/leads/columns";
import { leadFormMetadata } from "@/app/dashboard/leads/lead-form";
import { ListToolbar } from "@/components/common/list-toolbar";
import { duplicateDraft } from "@/components/leads/duplicate-lead-notice";
import { shortTimeAgo } from "@/components/leads/lead-times";
import { leadHasUsablePhone } from "@/components/leads/whatsapp-menu-item";
import { ownerFilterGroup, seesOthersRecords } from "@/components/records/owner-filter";
import { pickOrTypeChoices } from "@/components/records/pick-or-type";
import { listUrlSearch, nextListUrl, parseListUrl, rememberListScroll, takeListScroll } from "@/components/records/use-list-url";

const read = (path: string) => readFileSync(path, "utf8");
const VIEWS = ["all", "mine"] as const;

describe("Leads list columns", () => {
  it("the default columns fit a 1440 px screen with the sidebar open", () => {
    const shown = buildLeadColumns({}).filter((column) => !(String(column.id) in LEAD_DEFAULT_HIDDEN));
    expect(shown.map((column) => column.id)).toHaveLength(8);
    // + the checkbox (40) and row actions (92); 1,137 px is what the page has.
    expect(shown.reduce((sum, column) => sum + (column.size ?? 150), 0) + 40 + 92).toBeLessThanOrEqual(1137);
  });

  it("short times", () => {
    const now = new Date("2026-12-23T12:00:00.000Z");
    const ago = (minutes: number) => shortTimeAgo(new Date(now.getTime() - minutes * 60_000), now);
    expect([0, 12, 600, 3 * 1440 + 5].map(ago)).toEqual(["just now", "12 min ago", "10 h ago", "3 d ago"]);
    expect(ago(40 * 1440)).toMatch(/2026/);
    expect(shortTimeAgo(null, now)).toBe("—");
  });
});

describe("the list's address", () => {
  it("keeps search, view, owner, filters, page and size, and leaves defaults out", () => {
    const url = parseListUrl("?q=asha&view=mine&owner=u1&page=3&size=50&tab=x", VIEWS);
    expect(url).toMatchObject({ q: "asha", view: "mine", owner: "u1", page: 2, size: 50 });
    expect(parseListUrl(listUrlSearch("?tab=x", url, VIEWS), VIEWS)).toEqual(url);
    expect(listUrlSearch("?tab=x&page=3", parseListUrl("", VIEWS), VIEWS)).toBe("?tab=x");
    expect(parseListUrl("?view=nope&page=-2&size=7", VIEWS)).toMatchObject({ view: "all", page: 0, size: 25 });
  });

  it("a new filter goes to page 1; a page change doesn't touch the filters", () => {
    const url = parseListUrl("?owner=u1&page=3", VIEWS);
    expect(nextListUrl(url, { owner: "me" })).toMatchObject({ owner: "me", page: 0 });
    expect(nextListUrl(url, { page: 4 })).toMatchObject({ owner: "u1", page: 4 });
  });

  it("returns to the old scroll position only right after going back, and once", () => {
    rememberListScroll("/a", 700);
    expect(takeListScroll("/a", 100)).toBe(700);
    expect(takeListScroll("/a", 100)).toBeNull();
    rememberListScroll("/a", 700);
    expect(takeListScroll("/a", 60_000)).toBeNull();
  });
});

describe("whose leads", () => {
  it("only people who see more than their own records choose an owner", () => {
    const role = (permissions: object) => ({ id: "u1", role: { permissions } });
    expect(seesOthersRecords(role({ recordAccess: "OWN" }))).toBe(false);
    expect(seesOthersRecords(role({ recordAccess: "TEAM" }))).toBe(true);
    expect(seesOthersRecords(role({ recordAccess: "ALL", isPartnerRole: true }))).toBe(false);
    expect(seesOthersRecords({ ...role({ recordAccess: "OWN" }), isTenantAdmin: true })).toBe(true);
  });

  it("becomes a filter on the owner", () => {
    expect(ownerFilterGroup("", "u1")).toBeNull();
    expect(ownerFilterGroup("me", "u1")?.conditions[0]).toMatchObject({ field: "ownerId", operator: "equals", value: "u1" });
    expect(ownerFilterGroup("u2", "u1")?.conditions[0].value).toBe("u2");
  });
});

describe("sources", () => {
  it("still takes a new value, but not one that is already there", () => {
    expect(pickOrTypeChoices(["Website", "Walk-in"], "wa")).toEqual({ matches: ["Walk-in"], newValue: "wa" });
    expect(pickOrTypeChoices(["Website"], " website ")).toEqual({ matches: ["Website"], newValue: null });
  });
});

describe("Create lead", () => {
  it("checks for duplicates with a whole email or phone, and only for the fields the rules use", () => {
    expect(duplicateDraft({ email: "asha@", phone: "+9198", status: "NEW" }, null)).toBe("");
    expect(JSON.parse(duplicateDraft({ email: " Asha@X.com ", phone: "+919876543210", name: "Asha" }, null))).toEqual({ email: "Asha@X.com", phone: "+919876543210", name: "Asha" });
    // Once the server has said which fields matter, typing in another one asks nothing.
    expect(duplicateDraft({ name: "Asha" }, ["email", "phone"])).toBe("");
    expect(duplicateDraft({ name: "Asha", company: "Acme" }, ["email", "phone", "name"])).toBe('{"name":"Asha"}');
  });
  it("gives the phone the full width without changing other fields", () => {
    const fields = [{ key: "phone", type: "TEXT" }, { key: "email", type: "TEXT" }];
    expect(leadFormMetadata({ fields }).fields).toEqual([{ key: "phone", type: "TEXTAREA" }, fields[1]]);
  });
});

describe("row menu and shared components", () => {
  it("a hidden number can still be messaged; one that needs review can't", () => {
    expect(leadHasUsablePhone({ phone: null, phoneHidden: true })).toBe(true);
    expect(leadHasUsablePhone({ phone: "123", phoneReviewReason: "INVALID" })).toBe(false);
    expect(leadHasUsablePhone({ phone: null })).toBe(false);
  });
  it("other lists keep their search width and table layout", () => {
    const search = { value: "", onChange: () => undefined };
    // The box shrinks before the toolbar wraps (second UI review, 23 Dec 2026), up to these widths.
    expect(renderToStaticMarkup(createElement(ListToolbar, { search }))).toContain("sm:max-w-64");
    expect(renderToStaticMarkup(createElement(ListToolbar, { search: { ...search, wide: true } }))).toContain("sm:max-w-80");
    expect(read("src/components/ui/data-table.tsx")).toContain('fixedLayout && "table-fixed"');
    expect(read("src/app/dashboard/opportunities/page.tsx")).not.toContain("fixedLayout");
  });
  it("filters are worded plainly", () => {
    const drawer = read("src/components/filters/advanced-filter-drawer.tsx");
    expect(drawer).toContain("Match all of these");
    expect(drawer).toContain("Match any of these");
    expect(drawer).not.toContain("Advanced Filters");
  });
});
