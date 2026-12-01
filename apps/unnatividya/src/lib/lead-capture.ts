import { getPublishedCatalog } from "@/lib/catalog-snapshot-server";
import { createHash, timingSafeEqual } from "crypto";
import { z } from "zod";
import { leadCourseOptions } from "@/lib/lead-course-options";
import { publishedFeeCategory } from "@/lib/total-cost";

export { CONTACT_CONSENT_VERSION, CONTACT_CONSENT_TEXT } from "@/lib/lead-consent";
export const contactSchema = z.object({
  submissionKey: z.string().uuid(),
  name: z.string().trim().min(2).max(150),
  email: z.string().trim().email().max(254).transform(value => value.toLowerCase()),
  phone: z.string().regex(/^\+[1-9]\d{5,14}$/),
  consent: z.literal(true),
  // Optional and separate from contact consent (decision 9). Absent means "not given".
  marketingConsent: z.boolean().optional(),
  intent: z.string().max(80).optional(),
}).strict();
export const preferencesSchema = z.object({
  coursePreference: z.string().min(1).max(150),
  university: z.string().max(100).default(""),
  feeCategoryKey: z.string().regex(/^(?:row-\d{1,2})?$/).optional(),
}).strict();

// A choice the learner can fix; its message is safe to show. Anything else (for example the
// catalog being unavailable) is reported with a plain message instead of the internal one.
export class PreferenceChoiceError extends Error {}

export async function resolvePreferences(input: z.infer<typeof preferencesSchema>) {
  const catalog = await getPublishedCatalog();
  const option = leadCourseOptions(catalog).find(item => item.label === input.coursePreference);
  if (!option) throw new PreferenceChoiceError("Choose an available course.");
  const university = input.university ? option.universities.find(item => item.id === input.university) : null;
  if (input.university && !university) throw new PreferenceChoiceError("Choose a university offering this course, or No preference.");
  let feeCategory: ReturnType<typeof publishedFeeCategory> = null;
  if (input.feeCategoryKey) {
    if (!university?.courseId) throw new PreferenceChoiceError("Choose a university for this fee category.");
    const selectedCourse = catalog.courses.find(course => course.id === university.courseId);
    feeCategory = selectedCourse ? publishedFeeCategory(catalog.courseWithUniversity(selectedCourse), input.feeCategoryKey) : null;
    if (!feeCategory) throw new PreferenceChoiceError("This fee category is not published for the selected course.");
  }
  return { coursePreference: option.label, courseId: university?.courseId || null, universityId: university?.id || null, feeCategory };
}
export function editToken(request: Request) {
  const token = request.headers.get("authorization")?.replace(/^Bearer /, "") || "";
  return /^[a-f0-9]{64}$/.test(token) ? token : null;
}
export function tokenHash(token: string) { return createHash("sha256").update(token).digest("hex"); }
export function ownsLead(token: string, row: { edit_token_hash: string | null; edit_expires_at: string | Date | null }) {
  if (!row.edit_token_hash || !row.edit_expires_at || new Date(row.edit_expires_at).getTime() <= Date.now()) return false;
  const a = Buffer.from(tokenHash(token));
  const b = Buffer.from(row.edit_token_hash);
  return a.length === b.length && timingSafeEqual(a, b);
}
// Accept same-origin browser writes; non-browser clients still require the capability.
// The browser's Origin is compared with the site's public host: the proxy's X-Forwarded-Host (or
// Host) and the configured site URL. `request.url` alone isn't enough: in the container it is the
// server's own bind address (HOSTNAME=0.0.0.0 gives http://0.0.0.0:3100), so it never matched a
// real visitor's https://unnatividya.com and every enquiry would get 403. A page on another site
// can't set Host or X-Forwarded-Host, so this still rejects cross-site writes.
export function validOrigin(request: Request) {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return false;
  }
  const allowed = new Set<string>();
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  if (forwardedHost) allowed.add(forwardedHost);
  const host = request.headers.get("host")?.trim();
  if (host) allowed.add(host);
  try { allowed.add(new URL(request.url).host); } catch { /* ignore */ }
  const site = process.env.NEXT_PUBLIC_UNNATIVIDYA_SITE_URL;
  if (site) {
    try { allowed.add(new URL(site).host); } catch { /* ignore */ }
  }
  return allowed.has(originHost);
}
