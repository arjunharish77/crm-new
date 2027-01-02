import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

// 21 Dec 2026 (owner: "complete 1, 2, and 3"):
// 1. Buttons a person can't use are hidden: role module levels + permission-template actions
//    (Create / Edit / Delete / Import / Export, per module and per opportunity / activity type).
// 2. Hidden numbers: a popup-created lead takes the caller's number when the call is linked (see
//    call-log-access.test.ts); the Applications page calls like the lead page (no tel:, no WhatsApp).
// 3. Imports read "971 547908902" (no "+", not valid for the workspace country) as +971 with a warning.

const auth = vi.hoisted(() => ({ user: null as any, state: undefined as unknown }));
vi.mock("@/providers/auth-provider", () => ({ useAuth: () => ({ user: auth.user }) }));
vi.mock("@/lib/api", () => ({ apiFetch: vi.fn(async () => []) }));
// Hooks called as plain functions: memo/callback run inline, effects are skipped, and useState
// returns auth.state when a test sets it (the loaded type list for useCanCreateAnyType).
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useMemo: (factory: () => unknown) => factory(),
    useCallback: (fn: unknown) => fn,
    useEffect: () => undefined,
    useState: (initial: unknown) => [auth.state === undefined ? initial : auth.state, () => undefined],
  };
});

import { useCanAnyType, useCanCreateAnyType, useRecordAccess } from "@/hooks/use-record-access";
import { phoneForImport, PhoneValidationError } from "@/lib/phone";

const read = (path: string) => readFileSync(path, "utf8");
const tpl = (permissions: Record<string, unknown>) => ({ permissions });
const rep = (extra: Record<string, unknown> = {}) => ({ id: "u1", tenantId: "t1", role: { permissions: { modules: {} } }, permissionTemplates: [], ...extra });

describe("useRecordAccess (what the screens hide)", () => {
  beforeEach(() => { auth.user = null; auth.state = undefined; });

  it("hides nothing until the user has loaded, and nothing for an unconfigured user", () => {
    expect(useRecordAccess().can("leads", "delete")).toBe(true);
    auth.user = rep();
    const { can, canChangeOwner, canWriteNotes } = useRecordAccess();
    for (const action of ["create", "edit", "delete", "export"] as const) expect(can("leads", action)).toBe(true);
    expect(canChangeOwner("leads")).toBe(true);
    expect(canWriteNotes("leads")).toBe(true);
  });

  it("follows the template's ticked actions once a scope is configured", () => {
    auth.user = rep({ permissionTemplates: [tpl({ actions: { lead: { view: true, edit: true } } })] });
    const { can } = useRecordAccess();
    expect(can("leads", "edit")).toBe(true);
    expect(can("leads", "create")).toBe(false);
    expect(can("leads", "delete")).toBe(false);
    expect(can("leads", "export")).toBe(false);
  });

  it("follows the role module level: read-only can't create or edit; write can't delete", () => {
    auth.user = rep({ role: { permissions: { modules: { leads: "read" } } } });
    expect(useRecordAccess().can("leads", "view")).toBe(true);
    expect(useRecordAccess().can("leads", "export")).toBe(true);
    expect(useRecordAccess().can("leads", "create")).toBe(false);
    expect(useRecordAccess().can("leads", "edit")).toBe(false);
    expect(useRecordAccess().canWriteNotes("leads")).toBe(false);
    auth.user = rep({ role: { permissions: { modules: { leads: "write" } } } });
    expect(useRecordAccess().can("leads", "edit")).toBe(true);
    expect(useRecordAccess().can("leads", "delete")).toBe(false);
  });

  it("checks opportunity and activity actions per type", () => {
    auth.user = rep({ permissionTemplates: [tpl({ actions: { "opportunity:type-a": { view: true, create: true }, "activity:meet": { view: true } } })] });
    const { can } = useRecordAccess();
    expect(can("opportunities", "create", "type-a")).toBe(true);
    expect(can("opportunities", "edit", "type-a")).toBe(false);
    expect(can("opportunities", "edit", "type-b")).toBe(true);
    expect(can("activities", "create", "meet")).toBe(false);
  });

  it("owner changes need Edit and an Owner field that isn't read-only or hidden", () => {
    auth.user = rep({ permissionTemplates: [tpl({ fieldPermissions: { lead: { ownerId: "readonly" } } })] });
    expect(useRecordAccess().canChangeOwner("leads")).toBe(false);
    auth.user = rep({ permissionTemplates: [tpl({ fieldPermissions: { "opportunity:type-a": { ownerId: "hidden" } } })] });
    expect(useRecordAccess().canChangeOwner("opportunities", "type-a")).toBe(false);
    expect(useRecordAccess().canChangeOwner("opportunities", "type-b")).toBe(true);
    auth.user = rep({ permissionTemplates: [tpl({ actions: { lead: { view: true } } })] });
    expect(useRecordAccess().canChangeOwner("leads")).toBe(false);
    // As the server: a type's own rule can't loosen a read-only module-wide Owner (review, 21 Dec).
    auth.user = rep({ permissionTemplates: [tpl({ fieldPermissions: { opportunity: { ownerId: "readonly" }, "opportunity:type-a": { ownerId: "editable" } } })] });
    expect(useRecordAccess().canChangeOwner("opportunities", "type-a")).toBe(false);
  });

  it("Create on opportunities / activities needs Create on at least one type (review, 21 Dec)", () => {
    auth.user = rep({ permissionTemplates: [tpl({ actions: { "activity:call": { view: true, create: false }, "activity:meet": { view: true, create: false } } })] });
    expect(useCanCreateAnyType("activities")).toBe(true); // until the type list loads, the module level decides
    auth.state = [{ id: "call" }, { id: "meet" }, { id: "sys", isSystem: true }];
    expect(useCanCreateAnyType("activities")).toBe(false); // system types aren't pickable in the form
    auth.state = [{ id: "call" }, { id: "meet" }, { id: "note" }];
    expect(useCanCreateAnyType("activities")).toBe(true); // "note" isn't configured: unlimited
    expect(useCanAnyType("activities", "export")).toBe(true);
    auth.state = [{ id: "call" }, { id: "meet" }];
    expect(useCanAnyType("activities", "export")).toBe(false); // every type's Export is off: the file would be empty
    auth.user = rep({ role: { permissions: { modules: { opportunities: "read" } } } });
    expect(useCanCreateAnyType("opportunities")).toBe(false);
  });

  it("admins can do everything", () => {
    auth.user = rep({ isTenantAdmin: true, role: { permissions: { modules: { leads: "read" } } }, permissionTemplates: [tpl({ actions: { lead: { view: true } }, fieldPermissions: { lead: { ownerId: "readonly" } } })] });
    const { can, canChangeOwner } = useRecordAccess();
    expect(can("leads", "delete")).toBe(true);
    expect(canChangeOwner("leads")).toBe(true);
  });
});

describe("screens use the checks", () => {
  it("leads list: create, export, edit, status, assign, list, do-not-contact and delete are gated", () => {
    const page = read("src/app/dashboard/leads/page.tsx");
    expect(page).toContain("primaryAction={canCreate ? <CreateLeadDialog");
    expect(page).toContain("{canExport ? <QueueExportButton");
    expect(page).toContain("onStatusChange: canEdit ?");
    expect(page).toContain("{canEdit ? <DropdownMenuItem onSelect={() => setLeadToEdit(lead)}>");
    expect(page).toContain('...(canAssign ? [{ label: "Assign"');
    expect(page).toContain('...(canAddToList ? [{ label: "Add to list"');
    expect(page).toContain('...(canDelete ? [{ label: "Delete"');
    expect(page).toContain("onEdit={canEdit ?");
    expect(read("src/app/dashboard/leads/columns.tsx")).toContain(": <LeadStatusBadge value={row.original.status} />");
  });

  it("lead and opportunity pages: edit, status/stage, owner, note and activity buttons are gated", () => {
    const lead = read("src/app/dashboard/leads/[id]/page.tsx");
    const frame = read("src/components/records/page/record-page-frame.tsx"), state = read("src/components/records/page/use-record-page.ts");
    expect(lead).toContain("canEdit={canEditLead}");
    expect(frame).toContain("hidden: !canEdit }");
    expect(lead).toContain("disabled={savingStatus || !canEditLead}");
    expect(lead).toContain('readOnly={!page.canChangeOwner("leads")}');
    expect(lead).toContain("hidden: !canCreateOpportunity");
    expect(frame).toContain("hidden: !canAddNote");
    expect(frame).toContain("canWriteNotes={canAddNote}");
    expect(state).toContain('const canLogActivity = useCanCreateAnyType("activities")');
    expect(lead).toContain('const canCreateOpportunity = useCanCreateAnyType("opportunities")');
    // Disposition needs only phone calling (the server's rule), not Activities create.
    expect(frame).toContain("const logActivityButton = !telephonyEnabled && !canLogActivity ? null");
    expect(frame).toContain("{telephonyEnabled || canLogActivity ? <button");
    const opportunity = read("src/app/dashboard/opportunities/[id]/page.tsx");
    expect(opportunity).toContain('page.can("opportunities", "edit", opportunity.opportunityTypeId)');
    expect(opportunity).toContain("disabled={savingStage || !canEditOpportunity}");
    expect(opportunity).toContain('readOnly={!page.canChangeOwner("opportunities", opportunity.opportunityTypeId)}');
    expect(read("src/components/detail-shell/owner-control.tsx")).toContain("if (readOnly) {");
  });

  it("opportunity and activity lists and forms are type-aware", () => {
    const list = read("src/app/dashboard/opportunities/page.tsx");
    expect(list).toContain('pickableTypes(opportunityTypes).some((type) => can("opportunities", "create", type.id))');
    expect(list).toContain('can("opportunities", "edit", opportunity.opportunityTypeId)');
    expect(list).toContain('...(canDelete ? [{ label: "Delete"');
    expect(list).toContain("dragDisabled={!canEditScope}");
    expect(list).toContain(`if (!can("opportunities", "edit", opportunity.opportunityTypeId)) { toast.error`);
    expect(read("src/components/opportunities/kanban-card.tsx")).toContain("disabled: dragDisabled,");
    expect(read("src/app/dashboard/opportunities/opportunity-form.tsx")).toContain("can('opportunities', action, type.id)");
    expect(read("src/app/dashboard/activities/activity-form.tsx")).toContain("can('activities', action, type.id)");
    const activities = read("src/app/dashboard/activities/page.tsx");
    expect(activities).toContain("primaryAction={canCreate ? <CreateActivityDialog");
    expect(activities).toContain('const canCreate = useCanCreateAnyType("activities")');
    expect(activities).toContain('can("activities", "edit", activity.typeId)');
  });

  it("the header Create menu and search shortcuts need Create", () => {
    const header = read("src/components/layout/header.tsx");
    expect(header).toContain("canRecord('leads', 'create')");
    expect(header).toContain("useCanCreateAnyType('opportunities')");
    expect(header).toContain("useCanCreateAnyType('activities')");
    expect(header).toContain("onCreateLead={menuItems.includes('lead') ?");
  });

  it("browser code reads field rules from the shared module, never lib/server", () => {
    expect(read("src/hooks/use-record-access.ts")).not.toContain("lib/server");
    expect(read("src/lib/server/field-permissions.ts")).toContain('from "@/lib/field-permission-map"');
  });

  it("Applications page: click-to-call like the lead page, no tel: or wa.me link, hidden numbers called by record", () => {
    const page = read("src/app/dashboard/applications/[id]/page.tsx");
    expect(page).not.toMatch(/whatsAppHref|telHref|tel:|wa\.me|MessageCircle/);
    // The CRM's own chat, opened by the lead, never by a number.
    expect(page).toMatch(/<WhatsAppButton leadId=\{/);
    expect(page).toContain("placeCall(lead.phone || null, { leadId: record.leadId");
    expect(page).toContain("(lead.phone || lead.phoneHidden)");
    expect(page).toContain('<span className="text-muted-foreground">Hidden</span>');
  });
});

describe("phoneForImport", () => {
  it("keeps numbers that are valid for the workspace country as before, with no warning", () => {
    expect(phoneForImport("91 8547673175", "IN")).toEqual({ phone: "+918547673175", warning: null });
    expect(phoneForImport("8547673175", "IN")).toEqual({ phone: "+918547673175", warning: null });
    expect(phoneForImport("+971 547908902", "IN")).toEqual({ phone: "+971547908902", warning: null });
    expect(phoneForImport("", "IN")).toEqual({ phone: null, warning: null });
  });

  it("reads a no-plus international number with a warning", () => {
    const read = phoneForImport("971 547908902", "IN");
    expect(read.phone).toBe("+971547908902");
    expect(read.warning).toContain("+971 547908902");
    expect(read.warning).toContain("IN");
    expect(phoneForImport("'971547908902", "IN").phone).toBe("+971547908902");
  });

  it("still refuses numbers that are invalid either way, and short ones", () => {
    expect(() => phoneForImport("971 12", "IN")).toThrow(PhoneValidationError);
    expect(() => phoneForImport("12345", "IN")).toThrow(PhoneValidationError);
    expect(() => phoneForImport("abc", "IN")).toThrow(PhoneValidationError);
    expect(() => phoneForImport("999 9999999999", "IN")).toThrow(PhoneValidationError);
  });

  it("never reads a local number with one stray digit as a foreign one (review, 21 Dec)", () => {
    expect(() => phoneForImport("79876543210", "IN")).toThrow(PhoneValidationError); // not Russia's +7
    expect(() => phoneForImport("98765432101", "IN")).toThrow(PhoneValidationError);
    expect(phoneForImport("44 7911 123456", "IN").phone).toBe("+447911123456");
    expect(phoneForImport("966501234567", "IN").phone).toBe("+966501234567");
  });

  it("the import preview and the import itself use it, and the preview counts them", () => {
    const crm = read("src/lib/server/crm.ts");
    expect(crm.match(/phoneForImport\(payload\.phone, defaultPhoneCountry\)/g)?.length).toBe(2);
    expect(crm).toContain("rowWarnings.push({ row: index + 1, message: read.warning })");
    expect(crm).toContain("if (read.warning) extraNotes.push(read.warning);");
    expect(crm).toContain("phonesReadAsInternational,");
    expect(read("src/components/imports/step-preview.tsx")).toContain("phone numbers read as international");
  });
});
