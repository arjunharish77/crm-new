import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

// Piece 3 UI audit, Batch C leftovers + Batch D (owner, 21 Dec 2026: "do batch c leftovers and batch d
// full"; answers: TB-22 rename with migration 0207, CA-12 dialog after submit, MF-01 workspace time zone,
// IN-02 per the audit). Pure helpers and the wiring of each item.

vi.mock("@/lib/api", () => ({ apiFetch: vi.fn() }));
vi.mock("@/providers/auth-provider", () => ({ useAuth: () => ({ user: null }) }));

import { composerChecklist, composerDraftFrom, submitLabel, subjectAfterTemplateChange } from "@/components/communications/campaigns/campaign-composer";
import { audienceTargetsEveryone } from "@/components/communications/campaigns/audience-picker";
import { campaignActionsFor } from "@/components/communications/campaigns/campaign-actions";
import { overviewTiles } from "@/components/communications/campaigns/campaign-overview";
import { setupStripText } from "@/components/communications/setup/email-setup-strip";
import { afterSectionSave, sectionSaveBody, type PreferenceSettings } from "@/lib/communication-preferences/section-save";
import { smtpSecurity, withSecret } from "@/app/dashboard/settings/integrations/provider-config-fields";
import { isDesignedTemplate } from "@/app/dashboard/settings/integrations/integrations-shared";
import { filterWorkspaceRows } from "@/components/communications/shared/workspace-filter";
import { onboardingRows } from "@/components/communications/platform/platform-email-onboarding-panel";
import { templateNameError } from "@/components/communications/templates/builder/rename";

const read = (path: string) => readFileSync(path, "utf8");
const draft = (over: Record<string, unknown> = {}) => ({ ...composerDraftFrom(null, "Asia/Kolkata", "2026-12-21"), ...over }) as ReturnType<typeof composerDraftFrom>;

describe("Batch C leftovers", () => {
  it("TB-22 rename: dialog validation, list and builder entry points, migration 0207", () => {
    expect(templateNameError(" ")).toBe("Give the template a name.");
    expect(templateNameError("x".repeat(121))).toBe("Use 120 characters or fewer.");
    expect(templateNameError("Welcome")).toBeNull();
    expect(read("src/components/communications/templates/builder/template-list.tsx")).toContain("Rename…");
    expect(read("src/components/communications/templates/builder/template-builder.tsx")).toContain("renameSaved");
    expect(read("src/app/api/communications/templates/[id]/rename/route.ts")).toContain("renameTemplateSchema");
    expect(read("migrations/0207_comm_template_rename.sql")).toContain("COMM_TEMPLATE_RENAME_ONLY");
  });

  it("TB-15/16: the shared colour picker (with a custom hex field) and shared checkboxes; no native inputs left in the builder", () => {
    expect(read("src/components/ui/color-picker.tsx")).toContain("allowCustom");
    const builderFiles = ["block-properties", "email-preview", "rich-text-editor", "template-builder"].map((f) => read(`src/components/communications/templates/builder/${f}.tsx`));
    for (const source of builderFiles) expect(source).not.toMatch(/<input type="(color|checkbox)"|<select\b/);
  });

  it("TB-25: column blocks use the canvas rows (select, drag, move, duplicate, delete)", () => {
    expect(read("src/components/communications/templates/builder/block-canvas.tsx")).toContain("export function BlockRowList");
    const properties = read("src/components/communications/templates/builder/block-properties.tsx");
    expect(properties).toContain("<BlockRowList");
    expect(properties).not.toContain("<details key={leaf.id}");
  });

  it("TB-19: leaving the composer with unsaved changes asks first", () => {
    expect(read("src/components/communications/campaigns/campaign-composer.tsx")).toContain('useUnsavedChangesGuard(dirty && editable, "the changes to this campaign")');
  });
});

describe("Batch D: campaign composer and page", () => {
  it("CA-12: the submit button says what happens; the dialog offers schedule / send now / later", () => {
    expect(submitLabel(draft(), false)).toBe("Submit");
    expect(submitLabel(draft({ schedule: { ...draft().schedule, mode: "ONE_TIME" } }), false)).toBe("Submit, then schedule");
    expect(submitLabel(draft({ schedule: { ...draft().schedule, mode: "RECURRING" } }), false)).toBe("Submit, then start the schedule");
    expect(submitLabel(draft(), true)).toBe("Submit for review");
    const composer = read("src/components/communications/campaigns/campaign-composer.tsx");
    expect(composer).toContain('void afterSubmitAction("schedule")');
    expect(composer).toContain('void afterSubmitAction("launch")');
    expect(composer).toContain("Sent for approval");
  });

  it("CA-13: a template fills an empty subject, or one that still equals the previous template's", () => {
    expect(subjectAfterTemplateChange("", null, "Open day")).toBe("Open day");
    expect(subjectAfterTemplateChange("Old subject", "Old subject", "New subject")).toBe("New subject");
    expect(subjectAfterTemplateChange("My own subject", "Old subject", "New subject")).toBeNull();
    expect(subjectAfterTemplateChange("", null, null)).toBeNull();
  });

  it("CA-15: the ready-to-submit checklist", () => {
    const empty = composerChecklist(draft(), { costChecked: false });
    expect(empty.map((item) => [item.key, item.done])).toEqual([["content", false], ["audience", false], ["schedule", true], ["cost", false]]);
    const ready = composerChecklist(draft({ name: "Open day", subject: "Visit", body: "Hi", audience: { type: "LEAD_LIST", leadListId: "l1" } }), { costChecked: true });
    expect(ready.every((item) => item.done)).toBe(true);
    const oneTime = composerChecklist(draft({ schedule: { ...draft().schedule, mode: "ONE_TIME", date: "", time: "" } }), { costChecked: false });
    expect(oneTime.find((item) => item.key === "schedule")?.done).toBe(false);
  });

  it("CA-16: a filter audience without conditions goes to everyone", () => {
    expect(audienceTargetsEveryone({ type: "FILTER", filters: [] } as any)).toBe(true);
    expect(audienceTargetsEveryone({ type: "OPPORTUNITY", filters: [{ logic: "AND", conditions: [] }] } as any)).toBe(true);
    expect(audienceTargetsEveryone({ type: "FILTER", filters: [{ logic: "AND", conditions: [{ field: "status", operator: "eq", value: "NEW" }] }] } as any)).toBe(false);
    expect(audienceTargetsEveryone({ type: "LEAD_LIST", leadListId: "l1" } as any)).toBe(false);
    expect(read("src/components/communications/campaigns/campaign-composer.tsx")).toContain('title: "Send to everyone you can see?"');
  });

  it("CA-14 / CA-17 / CA-18 wiring", () => {
    expect(read("src/components/communications/campaigns/estimate-panel.tsx")).toContain("Check recipients and cost");
    const page = read("src/app/dashboard/communications/campaigns/[id]/page.tsx");
    expect(page).toContain("<ApprovedTemplatePreview templateId={campaign.templateId} />");
    expect(page).toContain("campaignActionsFor(campaign, rights, { currentUserId, versionAuthor })");
  });

  it("CA-18: approve / reject disabled with the reason for the creator, submitter or version author", () => {
    const campaign = { status: "PENDING_APPROVAL" as const, scheduledAt: null, recurrence: null, createdBy: "u1", submittedBy: "u2" };
    const rights = { manage: true, approve: true };
    for (const userId of ["u1", "u2", "u3"]) {
      const own = campaignActionsFor(campaign as any, rights, { currentUserId: userId, versionAuthor: "u3" });
      expect(own.find((option) => option.action === "approve")?.disabledReason).toContain("another approver");
      expect(own.find((option) => option.action === "reject")?.disabledReason).toBeTruthy();
    }
    const other = campaignActionsFor(campaign as any, rights, { currentUserId: "u9", versionAuthor: "u3" });
    expect(other.find((option) => option.action === "approve")?.disabledReason).toBeUndefined();
  });

  it("CA-19 / RE-04: the tiles keep the caveats and show N/A, never a made-up zero", () => {
    const tiles = overviewTiles({ delivered: 900, accepted: 1000, openRateEstimate: 0.25, clickRate: null, attributedConversions: 3 });
    expect(tiles.map((tile) => tile.label)).toEqual(["Delivered", "Open rate", "Click rate", "Conversions"]);
    expect(tiles[0].caption).toContain("of 1,000 accepted");
    expect(tiles[1].caption).toContain("Estimate");
    expect(tiles[2].value).toBe("N/A");
    expect(tiles[3].caption).toContain("Attributed, not caused");
    expect(read("src/app/dashboard/communications/reports/page.tsx")).toContain("<CampaignOverview params={params}");
  });
});

describe("Batch D: setup, routing, preferences, frequency limits", () => {
  it("SU-05 / X-04: the readiness banner and the next-step links", () => {
    expect(setupStripText({ readyToSend: false, progress: { done: 4, required: 7 } })).toEqual({ tone: "warning", text: "Email isn't ready yet: 3 of 7 steps left" });
    expect(setupStripText({ readyToSend: true, progress: { done: 7, required: 7 } })).toEqual({ tone: "ok", text: "Part of Email setup (7 of 7 done)" });
    expect(setupStripText(null)).toBeNull();
    expect(read("src/app/dashboard/communications/domains/page.tsx")).toContain('label: "add a sender on a verified domain"');
    expect(read("src/app/dashboard/communications/senders/page.tsx")).toContain('href: "/dashboard/settings/messaging/email-routing"');
    expect(read("src/app/dashboard/settings/messaging/email-routing/page.tsx")).toContain('href: "/dashboard/communications/templates"');
    expect(read("src/app/dashboard/communications/templates/page.tsx")).toContain('href: "/dashboard/communications/campaigns"');
  });

  it("MR-01 / MR-02: the routing test answers under the form that asked, and the sample record is searched by name", () => {
    const page = read("src/app/dashboard/settings/messaging/email-routing/page.tsx");
    expect(page).toContain('void runTest(input, "new")');
    expect(page).toContain('previewFrom === "new" ? <RoutingTestResult preview={preview} inForm /> : null');
    expect(page).toContain("<RecordPicker key={test.recordType}");
    expect(page).not.toContain("Record ID (optional)");
  });

  it("MP-01: each preferences form saves only its own fields and keeps the other's unsaved edits", () => {
    const saved: PreferenceSettings = { displayName: "Saved name", privacyPolicyUrl: null, acceptableUseUrl: null, supportEmail: "a@x.test", supportUrl: null, policyVersion: "v1", postalAddress: "Saved address 1" };
    const edited: PreferenceSettings = { ...saved, displayName: "Unsaved name", postalAddress: "New address 22" };
    expect(sectionSaveBody("postal", saved, edited)).toMatchObject({ displayName: "Saved name", postalAddress: "New address 22" });
    const page = sectionSaveBody("page", saved, edited);
    expect(page).toMatchObject({ displayName: "Unsaved name", policyVersion: "v1" });
    expect(page).not.toHaveProperty("postalAddress");
    const after = afterSectionSave("postal", edited, { ...saved, postalAddress: "New address 22" });
    expect(after).toMatchObject({ postalAddress: "New address 22", displayName: "Unsaved name" });
  });

  it("MF-01 / MF-02: dates in the workspace time zone, and the page says what is limited", () => {
    const page = read("src/app/dashboard/settings/messaging/frequency-limits/page.tsx");
    expect(page).toContain("Each date runs midnight to midnight in the workspace time zone (${timeZoneLabel})");
    expect(page).not.toContain("Dates are in UTC");
  });
});

describe("Batch D: Integrations and Super Admin", () => {
  it("IN-01: SMTP security from the port and flag; write-only secrets", () => {
    expect(smtpSecurity({ port: 587 })).toBe("STARTTLS");
    expect(smtpSecurity({ port: 465 })).toBe("TLS");
    expect(smtpSecurity({ port: 2525, secure: true })).toBe("TLS");
    expect(withSecret({ username: "old" }, "password", "s3cret")).toEqual({ username: "old", password: "s3cret" });
    expect(withSecret({ password: "typed" }, "password", "")).toEqual({});
    expect(read("src/app/dashboard/settings/integrations/section-messaging.tsx")).toContain("<ProviderConfigFields");
  });

  it("IN-02: designed email templates are edited and approved in Communications", () => {
    expect(isDesignedTemplate({ editorType: "blocks" })).toBe(true);
    expect(isDesignedTemplate({ editorType: "plain" })).toBe(false);
    expect(isDesignedTemplate({ editorType: null })).toBe(false);
    expect(read("src/app/dashboard/settings/integrations/template-approval-card.tsx")).toContain("Open in Communications");
    expect(read("src/app/api/communications/templates/route.ts")).toContain("TEMPLATE_DESIGNED_IN_BUILDER");
  });

  it("IN-09: the webhook phone format follows the name, and the token help shows once", () => {
    const source = read("src/app/dashboard/settings/integrations/section-webhooks.tsx");
    expect(source.match(/<PhoneTokenHelp context="webhook" \/>/g)?.length).toBe(1);
    expect(source.indexOf("<PhoneFormatSelect value={wh.phoneFormat")).toBeGreaterThan(source.indexOf("{wh.name}"));
  });

  it("PA-07: search and quick filters on workspace tables", () => {
    const rows = [{ tenantName: "Unnati Vidya", on: true }, { tenantName: "UNext", on: false }, { tenantName: "Demo", on: true }];
    expect(filterWorkspaceRows(rows, "un", "all", {}).map((r) => r.tenantName)).toEqual(["Unnati Vidya", "UNext"]);
    expect(filterWorkspaceRows(rows, "", "enabled", { enabled: (r) => r.on }).map((r) => r.tenantName)).toEqual(["Unnati Vidya", "Demo"]);
    expect(filterWorkspaceRows(rows, "", "problems", { problems: (r) => !r.on }).map((r) => r.tenantName)).toEqual(["UNext"]);
    for (const path of ["src/components/communications/gates/platform-gates-console.tsx", "src/components/communications/domains/platform-domain-list.tsx", "src/app/platform-admin/communications/credits/page.tsx"]) {
      expect(read(path), path).toContain("<WorkspaceFilterBar");
    }
  });

  it("PA-08: the four onboarding steps per workspace", () => {
    const rows = onboardingRows(
      { tenants: [{ tenantId: "t1", tenantName: "Unnati Vidya", features: { COMMUNICATIONS_EMAIL: { state: "ON" } } }, { tenantId: "t2", tenantName: "UNext", features: {} }] },
      { tenants: [{ tenantId: "t1", tenantName: "Unnati Vidya", enabled: true, domainLimit: 3, domainCount: 1 }, { tenantId: "t2", tenantName: "UNext", enabled: true, domainLimit: 1, domainCount: 0 }], domains: [{ tenantId: "t1", state: "VERIFIED" }] },
      { tenants: [{ tenantId: "t1", tenantName: "Unnati Vidya", configured: true }, { tenantId: "t2", tenantName: "UNext", configured: false }], prices: [{ tenantId: null }] },
      { tenants: [{ tenantId: "t1", tenantName: "Unnati Vidya", state: "SES", canaryPercent: 0 }, { tenantId: "t2", tenantName: "UNext", state: "LEGACY", canaryPercent: 0 }] },
    );
    const uv = rows.find((row) => row.tenantId === "t1")!;
    const unext = rows.find((row) => row.tenantId === "t2")!;
    expect(uv.done).toBe(4);
    expect(unext.steps.map((step) => step.state)).toEqual(["todo", "partial", "partial", "todo"]);
    expect(read("src/app/platform-admin/communications/controls/page.tsx")).toContain("<EmailOnboardingPanel />");
  });
});

describe("Batch D extras named in the Batch A/B report, and the Batch C copy move", () => {
  it("CA-20: the campaign list filters by status and searches name and subject", async () => {
    const { filterCampaigns } = await import("@/components/communications/campaigns/campaign-list");
    const list = [
      { id: "1", name: "Open day", subject: "Visit us", status: "DRAFT" },
      { id: "2", name: "MBA intake", subject: "Apply now", status: "PENDING_APPROVAL" },
      { id: "3", name: "Results", subject: null, status: "COMPLETED" },
      { id: "4", name: "Old", subject: null, status: "CANCELLED" },
    ] as any[];
    expect(filterCampaigns(list, "", "review").map((c) => c.id)).toEqual(["2"]);
    expect(filterCampaigns(list, "apply", "all").map((c) => c.id)).toEqual(["2"]);
    expect(filterCampaigns(list, "", "sent").map((c) => c.id)).toEqual(["3"]);
    expect(filterCampaigns(list, "", "ended").map((c) => c.id)).toEqual(["4"]);
  });

  it("DO-04: with domains, the list and DNS details lead and Add a domain opens the form", () => {
    const page = read("src/app/dashboard/communications/domains/page.tsx");
    expect(page).toContain("{!hasDomains ? addSection : null}");
    expect(page).toContain("{hasDomains && showAdd ? addSection : null}");
    expect(page.indexOf("{!hasDomains ? addSection : null}")).toBeLessThan(page.indexOf('title="Your domains"'));
    expect(page.indexOf("{hasDomains && showAdd ? addSection : null}")).toBeGreaterThan(page.indexOf('title="Set up DNS"'));
  });

  it("template wording lives in one shared module (builder, Settings approval card, composer)", async () => {
    const copy = await import("@/lib/communication-copy/template-copy");
    expect(copy.templateApprovalStatusOf("PENDING_APPROVAL")).toEqual({ label: "Waiting for approval", tone: "warning" });
    expect(copy.templateBlockerSummary(["TEMPLATE_NOT_APPROVED", "TEMPLATE_HTML_NOT_RENDERED"], "PENDING_APPROVAL")).toBe("Save once to build the email");
    expect(copy.templateBlockerText("SOMETHING_NEW")).toBe("Something new");
    expect(read("src/components/communications/templates/builder/issue-copy.ts")).toContain('from "@/lib/communication-copy/template-copy"');
    expect(read("src/app/dashboard/settings/integrations/template-approval-card.tsx")).toContain("TEMPLATE_APPROVAL_STATUS");
    expect(read("src/components/communications/campaigns/campaign-composer.tsx")).toContain("templateBlockerSummary(selectedTemplate.sendBlockers");
  });
});
