import { createTenantWithAdmin, getCurrentUserById } from "../../src/lib/repositories/auth-admin-postgres";
import { createTenantRole, createTenantScopedUser, updateTenantScopedUser } from "../../src/lib/server/admin";
import { addTeamMemberForTenant, createTeamForTenant, updateGeneralSettingsForTenant } from "../../src/lib/server/admin-modules";
import { createPartnerForTenant } from "../../src/lib/server/partners";
import { updateSecurityPolicy } from "../../src/lib/server/security-policy";
import { validatePasswordStrength } from "../../src/lib/server/password-policy";
import { demoModuleSelection, type DemoWorkspace } from "./config";
import { sql } from "./db";

export type DemoPersonKey = "admin" | "head" | "senior" | "priya" | "arjun" | "partner";
export type DemoPerson = { key: DemoPersonKey; name: string; email: string; label: string; userId: string; actor: any };
export type DemoPeople = Record<DemoPersonKey, DemoPerson> & { teamId: string; partnerProfileId: string; roleIds: Record<"head" | "senior" | "counsellor" | "partner", string> };

const NONE = { forms: "none", automations: "none", payouts: "none", partners: "none", admin: "none", integrations: "none", voiceBots: "none" };
export const DEMO_ROLE_PERMISSIONS = {
    head: { recordAccess: "ALL" as const, modules: { leads: "full", opportunities: "full", activities: "full", tasks: "full", views: "full", reports: "full", dashboard: "full", ...NONE, forms: "read", automations: "read", payouts: "read", partners: "read", applications: "full" } },
    senior: { recordAccess: "TEAM" as const, modules: { leads: "write", opportunities: "write", activities: "write", tasks: "write", views: "write", reports: "read", dashboard: "write", ...NONE, applications: { read: true, create: true, update: true } } },
    counsellor: { recordAccess: "OWN" as const, modules: { leads: "write", opportunities: "write", activities: "write", tasks: "write", views: "write", reports: "read", dashboard: "read", ...NONE, applications: { read: true, create: true, update: true } } },
    partner: { recordAccess: "OWN" as const, isPartnerRole: true, modules: { leads: "write", opportunities: "read", activities: "write", tasks: "write", views: "read", reports: "none", dashboard: "read", ...NONE, payouts: "read" } },
};

export function demoPeopleSpec(workspace: DemoWorkspace) {
    const at = (local: string) => `${local}@${workspace.emailDomain}`;
    return [
        { key: "admin" as const, name: "Ananya Iyer", email: at("admin"), label: "Admin (Admin & Settings Full)", phone: "+919845012345" },
        { key: "head" as const, name: "Rahul Menon", email: at("head"), label: "Admissions head (All records)", phone: "+919845023456" },
        { key: "senior" as const, name: "Sneha Kulkarni", email: at("sneha"), label: "Senior counsellor (Team records)", phone: "+919845034567" },
        { key: "priya" as const, name: "Priya Nair", email: at("priya"), label: "Counsellor (Own records)", phone: "+919845045678" },
        { key: "arjun" as const, name: "Arjun Reddy", email: at("arjun"), label: "Counsellor (Own records)", phone: "+919845056789" },
        { key: "partner" as const, name: "Vikram Joshi", email: at("partner"), label: "Partner (EduBridge Consultants)", phone: "+919845067890" },
    ].map((person) => ({ ...person, ...workspace.people?.[person.key] }));
}

export function checkDemoPassword(password: string, policy: Parameters<typeof validatePasswordStrength>[1]): string[] {
    return validatePasswordStrength(password, policy);
}

export async function createDemoWorkspace(workspace: DemoWorkspace, password: string): Promise<DemoPeople> {
    const spec = demoPeopleSpec(workspace);
    const byKey = Object.fromEntries(spec.map((person) => [person.key, person])) as Record<DemoPersonKey, (typeof spec)[number]>;
    const clash = await sql(`select email from "User" where lower(email) = any($1::text[]) and "tenantId" is distinct from $2`, [spec.map((person) => person.email.toLowerCase()), workspace.id]);
    if (clash.length) throw new Error(`These demo emails already belong to users in another workspace: ${clash.map((row) => row.email).join(", ")}`);

    const catalog = (await sql<{ key: string }>(`select "key" from "PlatformModule" order by "key"`)).map((row) => row.key);
    const { tenantId, userId: adminId } = await createTenantWithAdmin({
        name: workspace.name, plan: "ENTERPRISE",
        adminName: byKey.admin.name, adminEmail: byKey.admin.email, adminPassword: password,
        modules: demoModuleSelection(catalog),
        // Backstop: any message that is ever queued for this workspace is suppressed, not sent.
        limits: { maxMonthlyMessages: 0 },
    }, undefined, { tenantId: workspace.id });
    const adminActor: any = await getCurrentUserById(adminId);
    // Platform admins see it labelled as a sandbox, not a customer (Tenant.environment, migration 0059).
    await sql(`update "Tenant" set environment = 'SANDBOX' where id = $1`, [tenantId]);

    await updateGeneralSettingsForTenant(adminActor, { companyName: workspace.name, timezone: "Asia/Kolkata", currency: "INR", language: "en", defaultPhoneCountry: "IN", phoneDisplayFormat: "DASHED" } as any);
    // Presenters share logins and the demo lives for months: no expiry, room for 20 sessions, MFA optional.
    await updateSecurityPolicy(tenantId, { passwordExpiryDays: 0, maxConcurrentSessions: 20, mfaEnforcementMode: "OPTIONAL" });
    await sql(`update "User" set phone = $1, "phoneCountryCode" = '91', "phoneNational" = $2 where id = $3`, [byKey.admin.phone, byKey.admin.phone.slice(3), adminId]);

    const roleIds = {
        head: (await createTenantRole(tenantId, { name: "Admissions head", description: "All records, not an admin", permissions: DEMO_ROLE_PERMISSIONS.head } as any, adminActor)).id,
        senior: (await createTenantRole(tenantId, { name: "Senior counsellor", description: "Own team's records", permissions: DEMO_ROLE_PERMISSIONS.senior } as any, adminActor)).id,
        counsellor: (await createTenantRole(tenantId, { name: "Counsellor", description: "Own records", permissions: DEMO_ROLE_PERMISSIONS.counsellor } as any, adminActor)).id,
        partner: (await createTenantRole(tenantId, { name: "Partner", description: "Partner portal", permissions: DEMO_ROLE_PERMISSIONS.partner } as any, adminActor)).id,
    };
    const user = (key: DemoPersonKey, roleId: string, extra: Record<string, unknown> = {}) =>
        createTenantScopedUser(tenantId, { name: byKey[key].name, email: byKey[key].email, password, roleId, phone: byKey[key].phone, ...extra } as any);
    const head: any = await user("head", roleIds.head);
    const team: any = await createTeamForTenant(adminActor, { name: "Admissions – South", description: "Counsellors for South India enquiries", leadId: head.id, timezone: "Asia/Kolkata" } as any);
    await updateTenantScopedUser(tenantId, head.id, { teamId: team.id } as any);
    const senior: any = await user("senior", roleIds.senior, { teamId: team.id, managerId: head.id });
    const priya: any = await user("priya", roleIds.counsellor, { teamId: team.id, managerId: senior.id });
    const arjun: any = await user("arjun", roleIds.counsellor, { teamId: team.id, managerId: senior.id });
    for (const member of [head, senior, priya, arjun]) await addTeamMemberForTenant(adminActor, team.id, { userId: member.id, role: "MEMBER" } as any);
    const partnerProfile: any = await createPartnerForTenant(adminActor, {
        name: byKey.partner.name, email: byKey.partner.email, password, roleId: roleIds.partner,
        legalBusinessName: "EduBridge Consultants Pvt Ltd", gstin: "29ABCDE1234F1Z5", panNumber: "ABCDE1234F",
        registeredAddress: { line1: "4th Floor, 12 MG Road", city: "Bengaluru", state: "Karnataka", postalCode: "560001", country: "India" }, registeredState: "Karnataka", invoiceNumberPrefix: "EBC",
    } as any);
    // createPartnerForTenant takes no phone; the three columns are written together (the table's CHECK).
    // WP-10 makes an admin-chosen partner password temporary (change at first sign-in). The demo's logins are
    // shared by presenters for months, like the other five demo users (no expiry above), so the demo partner
    // is not asked to change it; without this the partner portal answers PASSWORD_CHANGE_REQUIRED.
    await sql(`update "User" set phone = $1, "phoneCountryCode" = '91', "phoneNational" = $2, "mustChangePassword" = false, "mustChangePasswordSetAt" = null where id = $3`, [byKey.partner.phone, byKey.partner.phone.slice(3), partnerProfile.userId]);
    return loadDemoPeople(workspace, { teamId: team.id, partnerProfileId: partnerProfile.id, roleIds });
}

export async function loadDemoPeople(workspace: DemoWorkspace, known?: { teamId: string; partnerProfileId: string; roleIds: DemoPeople["roleIds"] }): Promise<DemoPeople> {
    const spec = demoPeopleSpec(workspace);
    const rows = await sql<{ id: string; email: string }>(`select id, email from "User" where "tenantId" = $1 and lower(email) = any($2::text[])`, [workspace.id, spec.map((person) => person.email.toLowerCase())]);
    const people: any = {};
    for (const person of spec) {
        const row = rows.find((candidate) => candidate.email.toLowerCase() === person.email.toLowerCase());
        if (!row) throw new Error(`Demo user ${person.email} is missing`);
        people[person.key] = { key: person.key, name: person.name, email: person.email, label: person.label, userId: row.id, actor: await getCurrentUserById(row.id) };
    }
    const teamId = known?.teamId ?? (await sql(`select id from "Team" where "tenantId" = $1 limit 1`, [workspace.id]))[0]?.id;
    const partnerProfileId = known?.partnerProfileId ?? (await sql(`select id from "PartnerProfile" where "tenantId" = $1 limit 1`, [workspace.id]))[0]?.id;
    const roleNames = { head: "Admissions head", senior: "Senior counsellor", counsellor: "Counsellor", partner: "Partner" } as const;
    const roleIds = known?.roleIds ?? Object.fromEntries(await Promise.all((Object.keys(roleNames) as Array<keyof typeof roleNames>).map(async (key) => [key, (await sql(`select id from "Role" where "tenantId" = $1 and name = $2`, [workspace.id, roleNames[key]]))[0]?.id])));
    return { ...people, teamId, partnerProfileId, roleIds };
}
