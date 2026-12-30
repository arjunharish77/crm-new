import { execute, query, queryOne } from "@/lib/db/query";
import { answerText } from "@/lib/portals/answer-words";
import { allFields, type PortalForm } from "@/lib/portals/forms";
import type { SiteAccount, SiteStaff, SiteSubmissionDetail } from "@/lib/portals/site-types";
import { formForStaff, hidesAQuestion, locksFor, NO_LOCKS, staffMay, withoutHidden, type Locks, type StaffMode } from "@/lib/portals/staff-access";
import { canUseModule } from "@/lib/module-access";
import { getActingUserById } from "@/lib/server/acting-user";
import { hiddenContactFields, maskFormAnswers } from "@/lib/server/record-privacy";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { isPortalAdmin, mayUsePortals, submissionScopeSql, type PortalUser } from "./access";
import { PortalError } from "./errors";
import { shownPerson } from "./person-access";
import { cookieOf, hashToken, isTester, type AccountRow, type SiteContext } from "./site";
import type { SubmissionRow } from "./submission-row";

// A staff member's own session on a portal: looking at it as one person, or filling in one submission for them. It has
// its own cookie, next to whatever this browser is signed in with, and while it lasts it comes first. Who the staff
// member is and what they may see is asked again with every request, so rights that were taken away count at once.

export const STAFF_COOKIE = "__Host-portal_staff";
export type StaffSession = { id: string; mode: StaffMode; submissionId: string | null; user: PortalUser; name: string; until: Date };
export type StaffAccount = AccountRow & { staff: StaffSession };
type Site = Pick<SiteContext, "tenantId" | "portalId" | "isTest">;
type Row = AccountRow & { accessId: string; mode: StaffMode; submissionId: string | null; createdBy: string; createdByName: string; until: Date };

export async function staffSession(site: Site, headers: Headers): Promise<StaffAccount | null> {
  const token = cookieOf(headers, STAFF_COOKIE);
  if (!token) return null;
  const row = await queryOne<Row>(
    `select a.id, a."tenantId", a."portalId", a."isTest", a.kind, a."partnerId", a.name, a.email, a."emailVerifiedAt", a.phone, a."phoneVerifiedAt", a.locale, a."leadId", a.source, a.status, a."createdAt",
            x.id as "accessId", x.kind as mode, x."submissionId", x."createdBy", x."createdByName", x."sessionExpiresAt" as until
       from "PortalAccess" x join "PortalAccount" a on a."tenantId" = x."tenantId" and a.id = x."accountId"
      where x."tenantId" = $1 and x."portalId" = $2 and x."isTest" = $3 and x."sessionHash" = $4 and x.kind in ('VIEW', 'FILL') and x."revokedAt" is null and x."sessionEndedAt" is null and x."sessionExpiresAt" > now()
        and a."portalId" = $2 and a."isTest" = $3 and a.kind = 'PERSON' and a.status = 'ACTIVE'`, [site.tenantId, site.portalId, site.isTest, hashToken(token)]);
  if (!row) return null;
  const { accessId, mode, submissionId, createdBy, createdByName, until, ...account } = row, user = await getActingUserById(createdBy) as (PortalUser & { status?: string | null; deletedAt?: Date | null }) | null;
  // Somebody who was switched off in the CRM meanwhile is out here as well.
  if (!user || user.deletedAt || (user.status ?? "ACTIVE") !== "ACTIVE" || user.tenantId !== site.tenantId || (await whyNot(user, mode, account, submissionId)) || (site.isTest && !(await isTester(site, account)))) {
    await endStaffSession(site.tenantId, accessId);
    return null;
  }
  return { ...account, staff: { id: accessId, mode, submissionId, user, name: user.name || createdByName, until } };
}
export const endStaffSession = (tenantId: string, accessId: string) => execute(`update "PortalAccess" set "sessionEndedAt" = now() where "tenantId" = $1 and id = $2 and "sessionEndedAt" is null`, [tenantId, accessId]);

/** The one place that says no: every route of a portal comes through siteContext, and that comes through here. */
export function assertStaffMay(staff: StaffSession, request: Request) {
  if (staffMay(staff, request.method, new URL(request.url).pathname)) return;
  throw staff.mode === "VIEW" ? new PortalError("You are looking at this as somebody else. Nothing can be changed.", 403, { code: "STAFF_VIEW" }) : new PortalError("This can't be done while you fill in for somebody.", 403, { code: "STAFF_FILL" });
}

// ---- Who may -------------------------------------------------------------------------------------------------------
/** Why this staff member may not (any more), in words for them; null: they may. */
export function whyNot(user: PortalUser, mode: StaffMode, account: Pick<AccountRow, "id" | "tenantId" | "leadId">, submissionId: string | null): Promise<string | null> {
  return mode === "VIEW" ? whyNotView(user, account) : whyNotFill(user, account, submissionId);
}
const HIDDEN = "Some of this person's details are hidden from you, and the portal would show them. Ask an admin to look at it.";
/** The portal shows a person everything of theirs, so the staff member has to be somebody who may see everything of it. */
async function whyNotView(user: PortalUser, account: Pick<AccountRow, "id" | "tenantId" | "leadId">): Promise<string | null> {
  if (!mayUsePortals(user, "read")) return "Your role doesn't include Portals.";
  const contacts = hiddenContactFields(user as never);
  if (contacts.name || contacts.email || contacts.phone) return HIDDEN;
  const values: unknown[] = [account.tenantId, account.id], scope = submissionScopeSql(user, values), rows = await query<{ isOpen: boolean; form: PortalForm }>(`select ${scope} as "isOpen", s.form from "PortalSubmission" s where s."tenantId" = $1 and s."accountId" = $2`, values);
  const own: unknown[] = [account.tenantId, account.id], ownScope = submissionScopeSql(user, own, "w"), person = await queryOne<{ isOpen: boolean }>(`select ${ownScope} as "isOpen" from "PortalAccount" w where w."tenantId" = $1 and w.id = $2`, own);
  if (!person?.isOpen || rows.some((row) => !row.isOpen)) return "This person has more on this portal than you can open, so you can't look at it as them.";
  return hidesAQuestion(user as never, rows.map((row) => row.form)) ? HIDDEN : null;
}
/** Making a sign-in link: the workspace's own admins, whatever another role is allowed. */
export const mayMakeLinks = (user: PortalUser) => !user.isPartner && !user.isImpersonating && (!!user.isTenantAdmin || isTenantAdminPermissions(user.role && typeof user.role === "object" ? user.role.permissions : null));
/** Filling in writes to the lead and its record as well: for those who may change leads and can open this one. */
export const mayFillIn = (user: PortalUser) => mayUsePortals(user, "read") && (isPortalAdmin(user) || canUseModule(user as never, "leads", "write"));
async function whyNotFill(user: PortalUser, account: Pick<AccountRow, "id" | "tenantId">, submissionId: string | null): Promise<string | null> {
  if (!mayFillIn(user)) return "Your role can't change leads, so it can't fill this in either.";
  const values: unknown[] = [account.tenantId, submissionId, account.id], scope = submissionScopeSql(user, values);
  return (await queryOne(`select s.id from "PortalSubmission" s where s."tenantId" = $1 and s.id = $2 and s."accountId" = $3 and ${scope}`, values)) ? null : "This submission isn't there, or you can't open it.";
}

// ---- What they are shown -------------------------------------------------------------------------------------------
type Settings = Pick<SiteContext["settings"], "staff">;
const byStaffAlone = (settings: Settings) => settings.staff.sendIn === "BY_STAFF";
/** Questions this session can't answer. For the person themselves there are none. */
export function locksOf(account: Pick<AccountRow, "staff">, row: Pick<SubmissionRow, "form" | "answers" | "subject">, settings: Settings): Locks {
  if (account.staff?.mode !== "FILL") return NO_LOCKS;
  const user = account.staff.user as never, goesTo = new Map(allFields(row.form).map((field) => [field.key, field.mapTo?.replace(/^lead\.(custom\.)?/, "").replace(/^(first|last)Name$/, "name")]));
  const shown = maskFormAnswers(user, row.answers, (key) => goesTo.get(key) ?? null), masked = Object.keys(row.answers).filter((key) => JSON.stringify(shown[key] ?? null) !== JSON.stringify(row.answers[key] ?? null));
  return locksFor(user, row.form, { opportunityTypeId: row.subject.opportunityTypeId, masked, ticksAreTheirs: !byStaffAlone(settings) });
}
/** Who is signed in, as this session may know them. */
export function staffSees(account: AccountRow, shown: SiteAccount): SiteAccount {
  return account.staff?.mode === "FILL" ? { ...shown, ...shownPerson(account.staff.user, account) } : shown;
}
export function shownStaff(account: AccountRow | null, settings: Settings): SiteStaff | null {
  if (!account?.staff) return null;
  const { mode, until, submissionId, user } = account.staff;
  return { mode, name: shownPerson(user, account).name, until: new Date(until).toISOString(), submissionId, alone: byStaffAlone(settings), canTell: !!account.email };
}
/** One submission for the page: without what is hidden from the staff member, and without buttons they can't use. */
export function detailForStaff(settings: Settings, account: AccountRow, row: SubmissionRow, detail: SiteSubmissionDetail): SiteSubmissionDetail {
  if (!account.staff) return detail;
  const nothing = { canSubmit: false, canEdit: false, canChooseAgain: false, openSections: [], send: detail.send && ["MISSING", "WAITING"].includes(detail.send.state) ? detail.send : null };
  const interview = detail.interview ? { ...detail.interview, canBook: false, booking: detail.interview.booking ? { ...detail.interview.booking, canChange: false, why: null } : null } : null;
  const documents = (mayUpload: boolean) => detail.documents.map((entry) => ({ ...entry, canUpload: mayUpload && entry.canUpload }));
  if (account.staff.mode === "VIEW") return { ...detail, ...nothing, canWithdraw: false, canTakeBack: false, interview, documents: documents(false) };
  const locks = locksOf(account, row, settings), waits = detail.state === "WAITING_CONFIRM", none = { programmes: new Map<string, string>(), intakes: new Map<string, string>() };
  return {
    ...detail, ...(waits ? { ...nothing, send: null } : {}), canWithdraw: false, canTakeBack: false, interview,
    form: formForStaff(detail.form, detail.answers, locks, (field, value) => (field.type === "programme" ? detail.title : field.type === "intake" ? null : answerText(field, value, none))), answers: withoutHidden(detail.answers, locks),
    files: detail.files.filter((file) => !locks.hidden.has(file.fieldKey)), documents: documents(!waits).filter((entry) => !locks.hidden.has(entry.key)),
  };
}
