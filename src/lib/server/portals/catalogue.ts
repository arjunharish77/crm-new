import { z } from "zod";
import { query } from "@/lib/db/query";
import { educationLevels, evaluateApplicationEligibility } from "@/lib/application-eligibility";
import type { SiteProgramme } from "@/lib/portals/site-types";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { PortalError, portalInputError } from "./errors";
import type { SiteContext } from "./site";

// The programmes a portal shows: active ones of the catalogue, of the portal's own choice where it made one.

type Site = Pick<SiteContext, "tenantId" | "portal" | "settings" | "timeZone">;
const day = (value: unknown) => (value ? String(value).slice(0, 10) : null);

export async function programmes(site: Site, ids: string[] | null = null): Promise<SiteProgramme[]> {
  if (site.portal.packKey !== "education" || !(await isModuleEnabledForTenant(site.tenantId, "PRODUCT_CATALOG"))) return [];
  const allowed = site.settings.pack.programIds, wanted = ids && allowed.length ? ids.filter((id) => allowed.includes(id)) : ids ?? (allowed.length ? allowed : null);
  const rows = await query<{ id: string; name: string; level: string | null; durationMonths: number | null; description: string | null; university: string; intakes: any[]; courses: any[]; documents: any[]; rules: any[] }>(
    `select p.id, p.name, p.level, p."durationMonths", p.description, u.name as university,
       coalesce((select jsonb_agg(jsonb_build_object('id', i.id, 'name', i.name, 'startsOn', i."startDate", 'closesOn', i."applicationDeadline", 'isOpen', i."applicationDeadline" is null or i."applicationDeadline" >= (now() at time zone $3)::date) order by i."startDate" nulls last, i.name) from "Intake" i where i."tenantId" = p."tenantId" and i."programId" = p.id and i."isActive"), '[]') as intakes,
       coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) order by c."order", c.name) from "Course" c where c."tenantId" = p."tenantId" and c."programId" = p.id and c."isActive"), '[]') as courses,
       coalesce((select jsonb_agg(jsonb_build_object('name', k.name, 'required', k."isRequired") order by k."order", k.name) from "ApplicationChecklist" k where k."tenantId" = p."tenantId" and k."programId" = p.id and k."isActive"), '[]') as documents,
       coalesce((select jsonb_agg(jsonb_build_object('minEducationLevel', e."minEducationLevel", 'minPercentage', e."minPercentage", 'requiredEntranceExam', e."requiredEntranceExam") order by e."createdAt") from "EligibilityRule" e where e."tenantId" = p."tenantId" and e."programId" = p.id and e."courseId" is null and e."isActive"), '[]') as rules
     from "Program" p join "University" u on u.id = p."universityId" and u."tenantId" = p."tenantId" and u."isActive"
    where p."tenantId" = $1 and p."isActive" and ($2::text[] is null or p.id = any($2::text[])) order by u."order", u.name, p."order", p.name limit 500`, [site.tenantId, wanted, site.timeZone]);
  return rows.map((row) => ({
    id: row.id, name: row.name, university: row.university, level: row.level, months: row.durationMonths, description: row.description,
    intakes: row.intakes.map((intake) => ({ id: intake.id, name: intake.name, startsOn: day(intake.startsOn), closesOn: day(intake.closesOn), isOpen: !!intake.isOpen })), courses: row.courses, documents: row.documents,
    eligibility: row.rules.flatMap((rule) => [
      ...(rule.minEducationLevel ? [`At least ${educationLevels.find((level) => level.id === rule.minEducationLevel)?.name ?? rule.minEducationLevel}`] : []), ...(rule.minPercentage !== null && rule.minPercentage !== undefined ? [`${Number(rule.minPercentage)}% or more`] : []), ...(rule.requiredEntranceExam ? [`${rule.requiredEntranceExam} taken`] : []),
    ]),
  }));
}

const checkInput = z.object({ programId: z.string().max(64), educationLevel: z.enum(["CLASS_10", "CLASS_12", "BACHELORS", "MASTERS", "DOCTORATE"]).nullish(), percentage: z.number().min(0).max(100).nullish(), entranceExams: z.array(z.string().trim().min(1).max(100)).max(20).default([]) });
/** A first idea for the visitor, by the same rules staff use. Nothing of it is kept. */
export async function checkEligibility(site: Site, raw: unknown): Promise<{ status: "MET" | "NOT_MET" | "NEEDS_INFO" | "ASK_US"; reasons: string[] }> {
  const checked = checkInput.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error);
  const { programId, educationLevel, percentage, entranceExams } = checked.data;
  if (!(await programmes(site, [programId])).length) throw new PortalError("This programme isn't here any more.", 404);
  const rules = await query<any>(`select id, name, "minEducationLevel", "minPercentage", "requiredEntranceExam", criteria from "EligibilityRule" where "tenantId" = $1 and "programId" = $2 and "isActive" and "courseId" is null order by "createdAt", id`, [site.tenantId, programId]);
  const { status, checks } = evaluateApplicationEligibility({ educationLevel: educationLevel ?? null, percentage: percentage ?? null, entranceExams, examInformationProvided: true, notes: "" }, rules);
  if (status === "NOT_CONFIGURED" || status === "MANUAL_REVIEW") return { status: "ASK_US", reasons: [] };
  return { status, reasons: checks.filter((check) => check.status === status).map((check) => check.detail) };
}
