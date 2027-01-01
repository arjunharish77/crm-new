import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ADMIN_ONLY_ROUTES, LEVEL_WORDS, OFF_FOR_WORKSPACE, RECORD_ACTION_ROUTES, RIGHT_ROUTES, explainRecord, explainSeeing, lastAgreeing, levelFromChecks, lineExportText, markRightsOff, markWorkspaceOff, partLine, partlyOffNotes, signInBlock,
  type RecordFacts, type SeeingFacts,
} from "@/lib/access-review";
import { PERMISSION_MODULES, ROLE_MODULE_PARTLY_OFF, ROLE_MODULE_WORKSPACE_MODULES, moduleRequirementForRequest, workspaceModulesOf } from "@/lib/module-access";
import { SETTINGS_PAGES } from "@/lib/settings-pages";

const read = (file: string) => readFileSync(file, "utf8");

describe("access check: words", () => {
  it("uses the words of the role window for each level", () => {
    const roleWindow = read("src/app/dashboard/settings/access/roles/role-dialog.tsx");
    for (const [value, words] of Object.entries(LEVEL_WORDS)) {
      expect(roleWindow).toContain(`{ value: "${value}", label: "${words.label}", description: "${words.description}" }`);
    }
  });

  it("turns the server's three checks into one level", () => {
    expect(levelFromChecks({ read: true, write: true, full: true })).toBe("full");
    expect(levelFromChecks({ read: true, write: true, full: false })).toBe("write");
    expect(levelFromChecks({ read: true, write: false, full: false })).toBe("read");
    expect(levelFromChecks({ read: false, write: false, full: false })).toBe("none");
  });

  it("says a part nobody limited is not limited, and a limited one by its level", () => {
    expect(partLine("leads", undefined, "full", "Role: Counsellor")).toMatchObject({ label: "Leads", value: "Not limited", tone: "ok", from: "Role: Counsellor" });
    expect(partLine("leads", "read", "read", "Role: Counsellor")).toMatchObject({ value: "View only", tone: "limited" });
    expect(partLine("reports", "none", "none", "Permission template: Trainee")).toMatchObject({ label: "Reports", value: "No access", tone: "off" });
    expect(partLine("tasks", "full", "full", "Workspace admin")).toMatchObject({ value: "Full", tone: "ok" });
    // A module with its own words (Voice bots).
    expect(partLine("voiceBots", "write", "write", "Role: Caller").value).toBe("Use");
  });
});

// Owner decision 26 (25 Dec 2026): a module that is off for the whole workspace says so on its own line.
describe("access check: a module switched off for the whole workspace", () => {
  const NAMES: Record<string, string> = { OPPORTUNITIES: "Opportunities", PAYOUTS: "Payouts", PARTNERS: "Partners", FORMS: "Forms", TELEPHONY: "Telephony" };
  const off = (...keys: string[]) => (key: string) => (keys.includes(key) ? NAMES[key] ?? key : null);
  const lines = [
    partLine("leads", undefined, "full", "Role: Counsellor"),
    partLine("opportunities", "full", "full", "Role: Counsellor"),
    partLine("payouts", "read", "read", "Permission template: Finance"),
    partLine("partners", "none", "none", "Role: Counsellor"),
    { key: "admin", label: "Settings", value: "Not an admin", from: "Role: Counsellor", tone: "off" as const },
  ];

  it("its line says so, with the role's level beside it and the switch that decides it", () => {
    const { lines: marked, shown } = markWorkspaceOff(lines, off("OPPORTUNITIES"));
    expect(marked[1]).toEqual({
      key: "opportunities", label: "Opportunities", value: "Off for this workspace", detail: "Role level: Full", roleLevel: "Full", tone: "off", level: "none",
      from: "Opportunities is switched off in Settings › Workspace › Modules",
    });
    expect(OFF_FOR_WORKSPACE).toBe("Off for this workspace");
    // Every other line is exactly as it was.
    expect(marked.filter((_, index) => index !== 1)).toEqual(lines.filter((_, index) => index !== 1));
    expect(shown).toEqual(["OPPORTUNITIES"]);
  });

  it("a part that needs two modules is off when either is, and names the one that is off", () => {
    expect(markWorkspaceOff(lines, off("PARTNERS")).lines.map((line) => [line.key, line.value, line.roleLevel ?? null])).toEqual([
      ["leads", "Not limited", null], ["opportunities", "Full", null], ["payouts", "Off for this workspace", "View only"], ["partners", "Off for this workspace", "No access"], ["admin", "Not an admin", null],
    ]);
    expect(markWorkspaceOff(lines, off("PARTNERS")).lines[2].from).toBe("Partners is switched off in Settings › Workspace › Modules");
    const both = markWorkspaceOff(lines, off("PAYOUTS", "PARTNERS"));
    expect(both.lines[2].from).toBe("Payouts and Partners are switched off in Settings › Workspace › Modules");
    expect(both.shown.sort()).toEqual(["PARTNERS", "PAYOUTS"]);
  });

  it("a right that needs a switched-off module isn't a Yes any more; a No keeps its own reason", () => {
    const rights = [
      { key: "reports-manager", label: "Reports for managers", value: "Yes", from: "Role: Counsellor", tone: "ok" as const },
      { key: "reports-workspace", label: "Workspace-wide reports", value: "No", from: "Role: Counsellor", tone: "off" as const },
      { key: "delete-leads", label: "Delete leads", value: "Yes", from: "Role: Counsellor", tone: "ok" as const },
    ];
    const marked = markRightsOff(rights, (key) => (key === "REPORTS" ? "Reports" : null));
    expect(marked[0]).toEqual({ key: "reports-manager", label: "Reports for managers", value: OFF_FOR_WORKSPACE, detail: "Otherwise: Yes", from: "Reports is switched off in Settings › Workspace › Modules", tone: "off" });
    expect(marked.slice(1)).toEqual(rights.slice(1));
    expect(markRightsOff(rights, () => null)).toEqual(rights);
  });

  it("changes nothing when everything is on, or when the module that is off has no line of its own", () => {
    expect(markWorkspaceOff(lines, off())).toEqual({ lines, shown: [] });
    expect(markWorkspaceOff(lines, off("TELEPHONY"))).toEqual({ lines, shown: [] });
  });

  it("the downloaded file says the same in one cell", () => {
    const marked = markWorkspaceOff(lines, off("OPPORTUNITIES")).lines;
    expect(lineExportText(marked[1])).toBe("Off for this workspace (role level: Full)");
    // Any other line is written as before: the answer, then its explanation.
    expect(lineExportText(marked[0])).toBe(`${lines[0].value}: ${lines[0].detail}`);
    expect(lineExportText(marked[0])).toMatch(/^Not limited: /);
    expect(lineExportText({ value: "Yes" })).toBe("Yes");
    expect(read("src/app/dashboard/settings/access/review/review-panels.tsx")).toContain("data-export={lineExportText(line)}");
  });

  // Owner's answer of 26 Dec 2026: Reports is marked too, although not everything of it stops.
  it("Reports off is marked on its line, says what stays on, and only then", () => {
    const withReports = [partLine("leads", undefined, "full", "Role: Counsellor"), partLine("reports", "read", "read", "Role: Counsellor")];
    const isOff = (key: string) => (key === "REPORTS" ? "Reports" : null);
    const { lines: marked, shown } = markWorkspaceOff(withReports, isOff);
    expect(marked[1]).toEqual({
      key: "reports", label: "Reports", value: "Off for this workspace (dashboard counts stay on)", detail: "Role level: View only", roleLevel: "View only", tone: "off", level: "none",
      from: "Reports is switched off in Settings › Workspace › Modules",
    });
    expect(marked[0]).toEqual(withReports[0]);
    // Said on its line, so it isn't named again under the table.
    expect(shown).toEqual(["REPORTS"]);
    expect(lineExportText(marked[1])).toBe("Off for this workspace (dashboard counts stay on; role level: View only)");
    expect(partlyOffNotes(marked)).toEqual([ROLE_MODULE_PARTLY_OFF.reports.note]);
    expect([partlyOffNotes(withReports), partlyOffNotes(markWorkspaceOff(lines, off("OPPORTUNITIES")).lines)]).toEqual([[], []]);
    expect(markWorkspaceOff(withReports, () => null)).toEqual({ lines: withReports, shown: [] });
    expect(read("src/app/dashboard/settings/access/review/page.tsx")).toContain("partlyOffNotes(data.parts).map(");
  });
  it("marking Reports changes no rule: it isn't in the list the export rules read", () => {
    expect(Object.keys(ROLE_MODULE_PARTLY_OFF)).toEqual(["reports"]);
    for (const key of Object.keys(ROLE_MODULE_PARTLY_OFF)) expect(workspaceModulesOf(key)).toEqual([]);
    expect(read("src/lib/server/exports.ts")).not.toContain("ROLE_MODULE_PARTLY_OFF");
  });

  it("which workspace modules a part of a role needs is one list, read by the export rules and by this page", () => {
    expect(ROLE_MODULE_WORKSPACE_MODULES).toEqual({ opportunities: ["OPPORTUNITIES"], forms: ["FORMS"], automations: ["AUTOMATIONS"], payouts: ["PAYOUTS", "PARTNERS"], partners: ["PARTNERS"], voiceBots: ["VOICE_BOT"], internalTickets: ["INTERNAL_TICKETS"], portals: ["PORTALS"] });
    // Every key is a part of a role, and a part with no entry needs nothing (never an object's built-in name).
    for (const key of Object.keys(ROLE_MODULE_WORKSPACE_MODULES)) expect(PERMISSION_MODULES.some((entry) => entry.key === key), key).toBe(true);
    expect([workspaceModulesOf("leads"), workspaceModulesOf("reports"), workspaceModulesOf(null), workspaceModulesOf("toString"), workspaceModulesOf("constructor")]).toEqual([[], [], [], [], []]);
    const exportsSource = read("src/lib/server/exports.ts");
    expect(exportsSource).toContain("for (const key of workspaceModulesOf(rule.permissionModule))");
    expect(exportsSource).not.toMatch(/tenantModules/);
    expect(read("src/lib/access-review.ts")).toContain("workspaceModulesOf(line.key)");
    // The server asks the module checks' own on/off answer, and never keeps a list of its own.
    const server = read("src/lib/server/access-review.ts");
    expect(server).toMatch(/\bgetEffectiveModuleStates\(tenantId\)/);
    expect(server).toMatch(/markWorkspaceOff\(parts, /);
    expect(server).not.toMatch(/"(OPPORTUNITIES|PAYOUTS|PARTNERS|FORMS|AUTOMATIONS|VOICE_BOT)"\]/);
  });
});

describe("access check: which setting decides", () => {
  it("names the last setting that alone gives the final answer", () => {
    const probes = [{ from: "Role: Counsellor", value: "write" }, { from: "Permission template: A", value: "read" }, { from: "Permission template: B", value: undefined }];
    expect(lastAgreeing(probes, "read")).toBe("Permission template: A");
    expect(lastAgreeing([...probes, { from: "Permission template: C", value: "read" }], "read")).toBe("Permission template: C");
    expect(lastAgreeing(probes, "write")).toBe("Role: Counsellor");
  });

  it("names nobody when no single setting gives the answer", () => {
    expect(lastAgreeing([{ from: "Role: Counsellor", value: "write" }], "none")).toBeNull();
    expect(lastAgreeing<boolean>([{ from: "Role: Counsellor", value: null }], false)).toBeNull();
  });
});

const kinds = (leads: [number, number], opportunities: [number, number] = [0, 0], tasks: [number, number] = [0, 0]): SeeingFacts["kinds"] => [
  { key: "leads", label: "leads", one: "lead", visible: leads[0], total: leads[1], open: true, from: "Leads: Not limited" },
  { key: "opportunities", label: "opportunities", one: "opportunity", visible: opportunities[0], total: opportunities[1], open: true, from: "Opportunities: Not limited" },
  { key: "tasks", label: "tasks", one: "task", visible: tasks[0], total: tasks[1], open: true, from: "Tasks: Not limited" },
];
const seeing = (facts: Partial<SeeingFacts>): SeeingFacts => ({
  viewerName: "Priya", ownerName: "Rahul", blocked: null, same: false, level: "OWN", everyone: false, inVisiblePeople: false, reportsToViewer: false, lineUsed: true, teamName: null, kinds: kinds([0, 4]), ...facts,
});

describe("access check: can Priya see Rahul's records?", () => {
  it("no: own records only, and he is not below her", () => {
    const answer = explainSeeing(seeing({}));
    expect(answer.answer).toBe("no");
    expect(answer.headline).toBe("No. Priya doesn't see Rahul's records.");
    expect(answer.reasons[0]).toBe("Priya's role sees only their own records, and Rahul is not below Priya in the reporting line.");
  });

  it("no: a partner login, whoever reports to it", () => {
    expect(explainSeeing(seeing({ lineUsed: false })).reasons[0]).toBe("Priya's role sees only their own records, and a partner login never sees records through the reporting line.");
    expect(explainRecord(record({ lineUsed: false })).reasons[0]).toContain("their role sees only their own records, a partner login never sees records through the reporting line, and it isn't shared");
  });

  it("yes: he is below her in the reporting line", () => {
    const answer = explainSeeing(seeing({ reportsToViewer: true, inVisiblePeople: true, kinds: kinds([4, 4], [2, 2]) }));
    expect(answer.answer).toBe("yes");
    expect(answer.reasons[0]).toContain("below Priya in the reporting line");
  });

  it("yes: team records and the same team, named", () => {
    const answer = explainSeeing(seeing({ level: "TEAM", inVisiblePeople: true, teamName: "North", kinds: kinds([4, 4]) }));
    expect(answer.answer).toBe("yes");
    expect(answer.reasons[0]).toBe("Priya's role sees team records, and both are in the team North.");
  });

  it("no: team records, another team; and team records with no team at all", () => {
    expect(explainSeeing(seeing({ level: "TEAM", teamName: "North" })).reasons[0]).toContain("Rahul is not in the team North");
    expect(explainSeeing(seeing({ level: "TEAM", teamName: null })).reasons[0]).toContain("Priya is in no team");
  });

  it("yes: all records, and their own", () => {
    expect(explainSeeing(seeing({ level: "ALL", everyone: true, kinds: kinds([4, 4]) })).reasons[0]).toBe("Priya's role sees all records.");
    const own = explainSeeing(seeing({ same: true, ownerName: "Priya", kinds: kinds([3, 3]) }));
    expect(own.headline).toBe("Yes. Priya sees their own records.");
  });

  it("partly: the rule says no, but some records were shared one by one", () => {
    const answer = explainSeeing(seeing({ kinds: kinds([1, 4], [2, 5]) }));
    expect(answer.answer).toBe("partly");
    expect(answer.reasons.at(-1)).toBe("Still, 1 lead and 2 opportunities of Rahul's can be opened: each was shared with Priya or their team one by one.");
  });

  it("partly: the rule says yes, but a record type is closed to her", () => {
    const answer = explainSeeing(seeing({ reportsToViewer: true, inVisiblePeople: true, kinds: kinds([4, 4], [1, 3]) }));
    expect(answer.answer).toBe("partly");
    expect(answer.reasons.at(-1)).toContain("1 of 3 opportunities");
  });

  it("says when a whole part of the CRM is closed to her", () => {
    const closed = kinds([4, 4]).map((kind) => (kind.key === "leads" ? { ...kind, open: false, visible: 0, from: "Leads: No access · Role: Trainee" } : kind));
    const answer = explainSeeing(seeing({ level: "ALL", everyone: true, kinds: closed }));
    expect(answer.answer).toBe("partly");
    expect(answer.reasons).toContain("Priya has no access to leads at all (Leads: No access · Role: Trainee).");
  });

  it("yes, with a note, when he owns nothing", () => {
    const answer = explainSeeing(seeing({ level: "ALL", everyone: true, kinds: kinds([0, 0]) }));
    expect(answer.answer).toBe("yes");
    expect(answer.reasons.at(-1)).toBe("Rahul owns no records right now.");
  });

  it("no for an account that can't sign in, with what they would get", () => {
    const answer = explainSeeing(seeing({ blocked: "the account is switched off", level: "ALL", everyone: true, kinds: kinds([4, 4]) }));
    expect(answer.answer).toBe("no");
    expect(answer.headline).toBe("No. Priya can't sign in: the account is switched off.");
    expect(answer.reasons[0]).toBe("If that changed, they would. Priya's role sees all records.");
  });
});

const record = (facts: Partial<RecordFacts>): RecordFacts => ({
  viewerName: "Priya", blocked: null, level: "OWN", everyone: false, teamName: null, lineUsed: true, kind: "lead", recordName: "Asha Rao", open: true, openFrom: "Leads: Not limited",
  visible: false, merged: false, typeViewable: true, typeName: null, ownerName: "Rahul", ownerIsViewer: false, ownerReportsToViewer: false, ownerInVisiblePeople: false, ...facts,
});

describe("access check: can Priya open this record?", () => {
  it("yes, with the rule that lets her", () => {
    expect(explainRecord(record({ visible: true, ownerIsViewer: true, ownerName: "Priya" })).reasons).toEqual(["Priya owns it."]);
    expect(explainRecord(record({ visible: true, everyone: true, level: "ALL" })).reasons).toEqual(["Priya's role sees all records."]);
    expect(explainRecord(record({ visible: true, ownerReportsToViewer: true })).reasons[0]).toContain("Its owner, Rahul, is below Priya in the reporting line");
    expect(explainRecord(record({ visible: true, level: "TEAM", teamName: "North", ownerInVisiblePeople: true })).reasons[0]).toContain("is in the team North");
    const answer = explainRecord(record({ visible: true }));
    expect(answer.headline).toBe("Yes. Priya can open the lead Asha Rao.");
    expect(answer.reasons[0]).toContain("so it was shared with Priya or their team");
  });

  it("no, with what is missing", () => {
    const answer = explainRecord(record({}));
    expect(answer.headline).toBe("No. Priya can't open the lead Asha Rao.");
    expect(answer.reasons).toEqual(["It is owned by Rahul: not Priya, their role sees only their own records, not below them in the reporting line, and it isn't shared with them or their team."]);
    expect(explainRecord(record({ ownerName: null })).reasons[0]).toContain("It is owned by nobody");
    expect(explainRecord(record({ level: "TEAM", teamName: "North" })).reasons[0]).toContain("not in their team North");
  });

  it("no: the module is closed, the record was merged, or its type is closed", () => {
    expect(explainRecord(record({ open: false, visible: true, openFrom: "Leads: No access · Role: Trainee" })).reasons).toEqual(["Priya has no access to Leads at all (Leads: No access · Role: Trainee)."]);
    expect(explainRecord(record({ merged: true })).reasons[0]).toContain("merged into another one");
    expect(explainRecord(record({ kind: "opportunity", typeViewable: false, typeName: "MBA" })).reasons).toEqual(["Priya's permission template doesn't allow viewing MBA opportunities."]);
  });

  it("never invents a reason when the list disagrees with the rule", () => {
    expect(explainRecord(record({ ownerIsViewer: true })).reasons[0]).toContain("for a reason this page can't name");
  });

  it("lists what she may do with it only when she can open it", () => {
    const can = [{ key: "edit", label: "Edit", value: "Yes", from: "Role", tone: "ok" as const }];
    expect(explainRecord(record({ visible: true, ownerIsViewer: true }), can).can).toEqual(can);
    expect(explainRecord(record({}), can).can).toEqual([]);
    expect(explainRecord(record({ visible: true, ownerIsViewer: true, blocked: "the account was removed" }), can)).toMatchObject({ answer: "no", can: [] });
  });
});

describe("access check: stays in step with the server", () => {
  it("knows the same three reasons a request is refused before anything else", () => {
    expect(signInBlock({ status: "ACTIVE" })).toBeNull();
    expect(signInBlock({ status: "INACTIVE" })).toBe("the account is switched off");
    expect(signInBlock({ status: "ACTIVE", deletedAt: "2026-12-01" })).toBe("the account was removed");
    expect(signInBlock({ status: "ACTIVE", tenantStatus: "SUSPENDED" })).toBe("the workspace is suspended");
    // Platform admins are exempt from the status and suspension checks, never from removal.
    expect(signInBlock({ status: "INACTIVE", tenantStatus: "SUSPENDED", isPlatformAdmin: true })).toBeNull();
    expect(signInBlock({ deletedAt: "2026-12-01", isPlatformAdmin: true })).toBe("the account was removed");
    // The checks themselves are written inside auth.ts; this fails when they change there.
    const auth = read("src/lib/server/auth.ts");
    expect(auth).toContain('if (user.tenantStatus === "SUSPENDED" && !user.isPlatformAdmin) return null;');
    expect(auth).toContain("if (user.deletedAt) return null;");
    expect(auth).toContain('if (!user.isPlatformAdmin && user.status && user.status !== "ACTIVE") return null;');
  });

  it("asks each action of the route that really performs it", () => {
    const expected: Record<string, string> = { leads: "leads", opportunities: "opportunities", activities: "activities" };
    for (const [module, routes] of Object.entries(RECORD_ACTION_ROUTES)) {
      for (const [action, route] of Object.entries(routes)) {
        const source = read(route.file);
        expect(source, `${route.file} has ${route.method}`).toMatch(new RegExp(`export (async function|const) ${route.method}\\b`));
        if (route.asserts) expect(source, `${module} ${action}`).toContain(route.asserts);
        const requirement = moduleRequirementForRequest(route.method, route.path);
        expect(requirement?.module.key, `${module} ${action}`).toBe(expected[module]);
        expect(requirement?.need, `${module} ${action}`).toBe(action === "view" ? "read" : action === "delete" ? "full" : "write");
      }
    }
    // Activities can't be deleted through the CRM: the page shows a dash, not a made-up answer.
    expect(RECORD_ACTION_ROUTES.activities.delete).toBeUndefined();
    expect(read("src/app/api/activities/[id]/route.ts")).not.toMatch(/export (async function|const) DELETE\b/);
  });

  it("calls a right admin-only only while its route asks for an admin", () => {
    for (const route of ADMIN_ONLY_ROUTES) {
      const handler = read(route.file).match(new RegExp(`export async function ${route.method}\\b([\\s\\S]*?)(?=\\nexport |$)`))?.[1] ?? "";
      expect(handler, route.file).toContain("requireTenantAdmin(request)");
    }
    for (const route of RIGHT_ROUTES) expect(read(route.file), route.file).toContain(route.asserts);
  });

  it("works every answer out with the functions the server enforces with", () => {
    const source = read("src/lib/server/access-review.ts");
    for (const name of [
      "getActingUserById", "effectiveModuleLevels", "canUseModule", "moduleRequirementForRequest", "fieldPermissionMap", "isFieldHidden", "isLeadPhoneHiddenFor",
      "recordAccessLevel", "usesHierarchy", "reportingLineSql", "reportsTo", "visiblePeople", "templateAllows", "templateActionSetting", "deniedTypeIds",
      "assertCanChangeOwner", "exportAccessDenial", "buildLeadWhere", "buildOpportunityWhere", "buildTaskWhere", "campaignRightsFor", "canBulkCallWithVoiceBots",
      "voiceBotAccess", "hasIntegrationsAccess", "canUseApplications", "canOpenEveryCase", "canUseApprovalInbox", "canSeeReport", "savedReportRights",
    ]) expect(source, name).toMatch(new RegExp(`\\b${name}\\(`));
    // No second copy of the rules: it never reads module levels, template actions or field rules itself.
    expect(source).not.toMatch(/permissions\??\.(modules|actions|fieldPermissions)\b/);
    expect(source).not.toMatch(/isPartnerRole|RecordShare/);
    // Read-only: it never writes.
    expect(source).not.toMatch(/\b(insert into|update "|delete from)\b/i);
    expect(source).not.toMatch(/\bexecute\(|withTransaction\(/);
  });

  it("its routes are for workspace admins only", () => {
    for (const file of ["route.ts", "people/route.ts", "why/route.ts"]) {
      const source = read(`src/app/api/admin/users/[id]/access-review/${file}`);
      expect(source).toContain("await requireTenantAdmin(request)");
      expect(source).not.toMatch(/requireCurrentUser\(/);
      expect(source.match(/export async function (\w+)/g)).toEqual(["export async function GET"]);
    }
  });
});

describe("access check: where it is found", () => {
  it("is a Settings page under Users & access, and a user's row links to it", () => {
    const page = SETTINGS_PAGES.find((entry) => entry.href === "/dashboard/settings/access/review");
    expect(page).toMatchObject({ group: "access", title: "Access check" });
    expect(page?.keywords).toContain("effective permissions");
    expect(SETTINGS_PAGES.filter((entry) => entry.group === "access").length).toBeLessThanOrEqual(8);
    expect(read("src/app/dashboard/settings/access/users/page.tsx")).toContain("/dashboard/settings/access/review?user=${encodeURIComponent(user.id)}");
  });
});
