import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn(), info: vi.fn() } }));

import { CategoryCheckboxes } from "@/components/communications/senders/category-checkboxes";
import { SharedSenderForm } from "@/components/communications/senders/shared-sender-form";
import { BLOCKED_TEXT, type SendersAdminView } from "@/components/communications/senders/types";
import { OptionSelect } from "@/components/communications/shared/option-select";
import { RowActionsMenu } from "@/components/communications/shared/row-actions-menu";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { EmailReportMeta } from "@/components/communications/reports/email-report-panel";
import { PlatformDomainList } from "@/components/communications/domains/platform-domain-list";
import { DOMAIN_STATE_TEXT, HINT_TEXT, RECORD_STATUS_TEXT } from "@/lib/communication-domains/records";

// UI audit 2026-12-16 (PIECE-3, Batches A and B): stale "not available yet" copy is gone, tenant pages
// don't name the vendor, plain-text page references are links, and the shared controls (Select, row
// action menus, one loading style) replace native ones in the Communications and Settings › Messaging area.

const render = (element: ReturnType<typeof createElement>) => renderToStaticMarkup(element);
const ROOT = process.cwd();

function files(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const path = join(dir, name);
    return statSync(join(ROOT, path)).isDirectory() ? files(path) : /\.tsx?$/.test(name) ? [path] : [];
  });
}

// The audited area, minus the template builder and the email composer (other work streams).
const SCOPE = [
  ...files("src/app/dashboard/communications"),
  ...files("src/components/communications"),
  ...files("src/app/dashboard/settings/messaging"),
  ...files("src/app/platform-admin/communications"),
  "src/app/dashboard/settings/integrations/section-messaging.tsx",
].filter((path) => !/\/templates\/|\/composer\//.test(path));

const code = (path: string) => readFileSync(join(ROOT, path), "utf8").split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");

describe("copy (Batch A)", () => {
  it("no stale 'sending isn't available' copy anywhere in the area", () => {
    for (const path of [...SCOPE, "src/lib/communication-domains/records.ts"]) {
      expect(code(path), path).not.toMatch(/not available yet|isn't available yet|once sending is available|later be sent/);
    }
  });

  it("tenant pages and the copy they read don't name Amazon SES", () => {
    const tenant = SCOPE.filter((path) => !/platform-admin|platform-|\/gates\/|\/health\/|\/reputation\/|\/routing\/platform/.test(path));
    for (const path of tenant) expect(code(path), path).not.toMatch(/Amazon SES|by SES|\bSES\b(?!_)/);
    expect(JSON.stringify({ DOMAIN_STATE_TEXT, RECORD_STATUS_TEXT, BLOCKED_TEXT })).not.toMatch(/Amazon|\bSES\b/);
    expect(HINT_TEXT.DNS_LOOKUP_FAILED).not.toContain("Amazon");
  });

  it("no native select or checkbox controls, no 'Loading...' text, no SELECT_CLASS", () => {
    for (const path of SCOPE) {
      const text = code(path);
      expect(text, path).not.toMatch(/<select[\s>]|type="checkbox"|type="radio"|SELECT_CLASS|Loading\.\.\./);
    }
  });

  it("platform pages use the shared permission state", () => {
    for (const path of files("src/app/platform-admin/communications")) expect(code(path), path).not.toContain("You do not have permission to view this page");
  });
});

describe("senders (SE-02, SE-04)", () => {
  it("the last ticked kind can't be unticked and says why", () => {
    const html = render(createElement(CategoryCheckboxes, { idPrefix: "p", value: ["MARKETING"], onChange: () => undefined, keepOne: true }));
    expect(html).toContain("Choose at least one kind.");
    expect(html).toMatch(/id="p-MARKETING"[^>]*disabled=""|disabled=""[^>]*id="p-MARKETING"/);
    const free = render(createElement(CategoryCheckboxes, { idPrefix: "p", value: ["MARKETING", "TRANSACTIONAL"], onChange: () => undefined, keepOne: true }));
    expect(free).not.toContain("Choose at least one kind.");
  });

  it("with no verified domain, the shared sender form links to the Domains tab", () => {
    const data = { domains: [], principals: { roles: [], teams: [], users: [] } } as unknown as SendersAdminView;
    const html = render(createElement(SharedSenderForm, { data, onSubmit: () => undefined }));
    expect(html).toContain('href="/dashboard/settings/messaging/email?section=domains"');
  });
});

describe("shared controls (Batch B)", () => {
  it("OptionSelect puts the id and aria on the trigger, so FormField labels still point at it", () => {
    const html = render(createElement(OptionSelect, { id: "x", value: "", onValueChange: () => undefined, emptyLabel: "None", options: [{ value: "a", label: "A" }], "aria-describedby": "x-help" }));
    expect(html).toMatch(/<button[^>]*role="combobox"[^>]*id="x"|<button[^>]*id="x"[^>]*role="combobox"/);
    expect(html).toContain('aria-describedby="x-help"');
  });

  it("RowActionsMenu is a labelled menu button", () => {
    const html = render(createElement(RowActionsMenu, { label: "More actions for a@b.com", actions: [{ key: "archive", label: "Archive", destructive: true, onSelect: () => undefined }] }));
    expect(html).toContain('aria-label="More actions for a@b.com"');
    expect(html).toContain('aria-haspopup="menu"');
  });

  it("FormSkeleton announces loading once", () => {
    const html = render(createElement(FormSkeleton, { rows: 2 }));
    expect(html).toContain('role="status"');
    expect(html).toContain("Loading");
  });
});

describe("reports and platform lists (RE-02, PA-03)", () => {
  it("the email report header doesn't show the internal metric version", () => {
    const html = render(createElement(EmailReportMeta, { report: { reportKey: "email_delivery", metricVersion: "email-basic-v1", generatedAt: null } as never }));
    expect(html).not.toContain("email-basic-v1");
  });

  it("the Super Admin domain list shows statuses and problems in words, the code as a tooltip", () => {
    const html = render(createElement(PlatformDomainList, {
      tenants: [],
      domains: [{ id: "d1", tenantId: "t1", tenantName: "Acme", domain: "acme.com", displayDomain: "acme.com", mailFromDomain: "bounce.acme.com", state: "FAILED", dkimStatus: "SUCCESS", mailFromStatus: "PENDING", verifiedAt: null, lastCheckedAt: null, nextCheckAt: null, driftCodes: [], lastErrorCode: "SES_ACCESS_DENIED", sesTenantName: "t", sesTenantState: "ACTIVE" }],
      onSaveSettings: () => undefined,
    }));
    expect(html).toContain(">Confirmed<");
    expect(html).toContain(">Pending<");
    expect(html).toContain('title="SES_ACCESS_DENIED"');
    expect(html).toContain("SES access denied");
  });
});
