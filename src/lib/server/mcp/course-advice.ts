import { educationLevels, eligibilityFactsSchema, evaluateApplicationEligibility, type EligibilityFacts, type EligibilityStatus } from "@/lib/application-eligibility";
import { listCatalogEntitiesForTenant } from "@/lib/repositories/catalog-postgres";
import { listKnowledgeBaseArticlesForTenant } from "@/lib/repositories/knowledge-base-postgres";
import type { McpCaller } from "@/lib/server/mcp/access";
import { hideForCaller } from "@/lib/server/mcp/hide";
import { readPrograms, type CatalogueProgram } from "@/lib/server/mcp/reference";
import { compact, cut } from "@/mcp/inputs";

// Which of the workspace's own courses fit a student: only what the catalogue, its eligibility rules and fee
// plans, and the knowledge base say. The rules are judged by the same function as an application's
// (lib/application-eligibility.ts). What the CRM doesn't hold is "unknown", never a guess.

type User = McpCaller["user"];
type Row = Record<string, any>;

export type Student = { education?: EligibilityFacts["educationLevel"]; stream?: string; percentage?: number; examsTaken?: string[]; budget?: { amount: number; currency: string } };
export type CourseAsk = { student: Student; search?: string; level?: string; universityId?: string; programId?: string; page: number; limit: number };

const WORDS: Record<EligibilityStatus, string> = {
  MET: "meets the CRM's rules", NOT_MET: "doesn't meet the CRM's rules", NEEDS_INFO: "more details of the student are needed", MANUAL_REVIEW: "a person has to check", NOT_CONFIGURED: "unknown: the CRM has no eligibility rule",
};
// Which one speaks for a program whose courses have different rules: one course they can join is enough.
const BEST: EligibilityStatus[] = ["MET", "NEEDS_INFO", "MANUAL_REVIEW", "NOT_CONFIGURED", "NOT_MET"];

export function factsOf(student: Student): EligibilityFacts {
  return eligibilityFactsSchema.parse({ educationLevel: student.education ?? null, percentage: student.percentage ?? null, entranceExams: student.examsTaken ?? [], examInformationProvided: student.examsTaken !== undefined });
}

const money = (value: unknown) => { const amount = Number(value); return Number.isFinite(amount) && amount > 0 ? amount : null; };

/** A fee plan as it is filled in. A fee of 0 is the CRM's empty value, so it reads as "not filled in". */
export function feesOf(plan: Row, intake: string | null) {
  const other = (Array.isArray(plan.otherFees) ? plan.otherFees : []).flatMap((item: Row) => (money(item?.amount) ? [{ name: cut(String(item.label ?? "Other fee"), 100), amount: money(item.amount) }] : [])).slice(0, 10);
  const parts = [money(plan.applicationFee), money(plan.admissionFee), money(plan.tuitionFeeTotal), ...other.map((item) => item.amount)];
  const tuition = money(plan.tuitionFeeTotal);
  return {
    name: String(plan.name), intake, currency: String(plan.currency ?? "INR").toUpperCase(), applicationFee: money(plan.applicationFee), admissionFee: money(plan.admissionFee), tuition, otherFees: other,
    // Without the tuition the rest would look like the price of the course.
    total: tuition === null ? null : parts.reduce<number>((sum, part) => sum + (part ?? 0), 0),
    notFilledIn: [["application fee", parts[0]], ["admission fee", parts[1]], ["tuition fee", parts[2]]].filter(([, amount]) => amount === null).map(([label]) => String(label)),
  };
}

export type BudgetAnswer = { status: "within" | "above" | "unknown" | "not asked"; reason?: string; aboveBy?: number };
export function budgetFor(plans: ReadonlyArray<ReturnType<typeof feesOf>>, budget: Student["budget"]): BudgetAnswer {
  if (!budget) return { status: "not asked" };
  if (!plans.length) return { status: "unknown", reason: "The CRM has no fee plan for it." };
  const currency = budget.currency.toUpperCase();
  const say = (amount: number) => `${currency} ${amount.toLocaleString("en-IN")}`;
  const comparable = plans.flatMap((plan) => (plan.total !== null && plan.currency === currency ? [plan.total] : [])).sort((a, b) => a - b);
  if (comparable.length && comparable[0] <= budget.amount) return { status: "within", reason: `The lowest filled-in total is ${say(comparable[0])}.` };
  if (plans.some((plan) => plan.total === null)) return { status: "unknown", reason: "A fee plan has no tuition fee filled in." };
  if (comparable.length < plans.length) return { status: "unknown", reason: `A fee plan is in another currency than ${currency}.` };
  return { status: "above", reason: `The lowest filled-in total is ${say(comparable[0])}, ${say(comparable[0] - budget.amount)} more than the budget.`, aboveBy: comparable[0] - budget.amount };
}

/** What comes nearest first: also when nothing fits, a course the student may take comes before one they may not. */
export function nearestFirst(a: { fits: Fit; best: { status: EligibilityStatus }; budget: BudgetAnswer }, b: typeof a) {
  const order: Fit[] = ["yes", "unknown", "no"];
  const refused = (item: typeof a) => Number(item.best.status === "NOT_MET");
  return order.indexOf(a.fits) - order.indexOf(b.fits) || refused(a) - refused(b) || (a.budget.aboveBy ?? 0) - (b.budget.aboveBy ?? 0);
}

export type Fit = "yes" | "no" | "unknown";
export function fitOf(eligibility: EligibilityStatus, budget: BudgetAnswer["status"]): Fit {
  if (eligibility === "NOT_MET" || budget === "above") return "no";
  return eligibility === "MET" && budget !== "unknown" ? "yes" : "unknown";
}

const ruleShape = (rule: Row) => compact({
  name: cut(rule.name, 200), text: cut(rule.description, 600), minimumEducation: educationLevels.find((level) => level.id === rule.minEducationLevel)?.name ?? rule.minEducationLevel,
  minimumPercent: rule.minPercentage === null || rule.minPercentage === undefined ? null : Number(rule.minPercentage), entranceExam: rule.requiredEntranceExam,
  hasOtherConditions: (rule.criteria && typeof rule.criteria === "object" && Object.keys(rule.criteria).length > 0) || null,
});

const SAID: Record<EligibilityStatus, string> = { MET: "met", NOT_MET: "not met", NEEDS_INFO: "not known yet", MANUAL_REVIEW: "a person has to check", NOT_CONFIGURED: "no rule" };

function judge(student: Student, rules: Row[]) {
  const { status, checks } = evaluateApplicationEligibility(factsOf(student), rules);
  return { status, reasons: checks.map((check) => `${check.ruleName}, ${SAID[check.status]}: ${check.detail}`).slice(0, 10) };
}

const MAX_ARTICLES = 5;
const ARTICLE_CHARACTERS = 1_500;
const STOP = new Set(["and", "the", "for", "with", "from", "what", "which", "course", "courses", "program", "programs", "student", "bachelor", "master", "bachelors", "masters", "diploma", "degree"]);
export const wordsOf = (text: string) => [...new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 2 && !STOP.has(word)))];

/** The newest active version of each article that has one of the words, best match first. */
export function matchingArticles(articles: readonly Row[], words: readonly string[], isAgent: boolean) {
  const newest = new Map<string, Row>();
  for (const article of articles) if (article.isActive && (newest.get(article.slug)?.version ?? 0) < article.version) newest.set(article.slug, article);
  const has = (text: string, word: string) => new RegExp(`(?<![\\p{L}\\p{N}])${word}`, "u").test(text);
  return [...newest.values()]
    // An agent may be talking to students itself: what is written for staff isn't for it.
    .filter((article) => !isAgent || article.visibility === "EXTERNAL")
    .map((article) => ({ article, score: words.reduce((sum, word) => sum + (has(String(article.title).toLowerCase(), word) ? 3 : 0) + (has(String(article.body).toLowerCase(), word) ? 1 : 0), 0) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || String(a.article.title).localeCompare(String(b.article.title)))
    .map((item) => item.article);
}

async function articlesFor(caller: McpCaller, reader: User, words: string[]) {
  let all: Row[];
  try {
    all = await listKnowledgeBaseArticlesForTenant(reader as any);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return { note: "The knowledge base isn't switched on in this workspace." };
    throw error;
  }
  const found = matchingArticles(all, words, caller.kind === "AGENT");
  return {
    ...(found.length > MAX_ARTICLES ? { note: `Shows the best ${MAX_ARTICLES} of ${found.length} articles.` } : found.length ? {} : { note: "No article of the knowledge base fits these words." }),
    list: found.slice(0, MAX_ARTICLES).map((article) => ({
      title: cut(article.title, 200), updatedAt: article.updatedAt,
      ...(article.visibility === "EXTERNAL" ? { mayBeQuoted: true } : { forStaffOnly: "For staff. Don't quote it to a student." }),
      // Hidden before it is cut: half a number would no longer be recognised as one.
      text: cut(hideForCaller(caller, String(article.body)), ARTICLE_CHARACTERS),
    })),
  };
}

const MAX_COURSES = 20;

export async function adviseCourses(caller: McpCaller, reader: User, ask: CourseAsk) {
  const { student } = ask;
  const [programs, courses, rules, plans, intakes, scholarships] = await Promise.all([
    readPrograms(reader),
    ...(["courses", "eligibility-rules", "fee-plans", "intakes", "scholarship-rules"] as const).map(async (key) => ((await listCatalogEntitiesForTenant(reader as any, key)) as Row[]).filter((row) => row.isActive)),
  ]) as [CatalogueProgram[], Row[], Row[], Row[], Row[], Row[]];
  if (ask.programId && !programs.some((program) => program.id === ask.programId)) throw new Error("PROGRAM_NOT_FOUND");
  const of = (rows: Row[], programId: string) => rows.filter((row) => row.programId === programId);
  const terms = (ask.search ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const wanted = programs.filter((program) => {
    if ((ask.programId && program.id !== ask.programId) || (ask.level && program.level !== ask.level) || (ask.universityId && program.universityId !== ask.universityId)) return false;
    const text = [program.name, program.university, program.city, program.description, ...of(courses, program.id).flatMap((course) => [course.name, course.code, course.description])].join(" ").toLowerCase();
    return terms.every((term) => text.includes(term));
  });

  const judged = wanted.map((program) => {
    const [own, itsRules] = [of(courses, program.id), of(rules, program.id)];
    const shared = itsRules.filter((rule) => !rule.courseId);
    const special = own.flatMap((course) => {
      const extra = itsRules.filter((rule) => rule.courseId === course.id);
      return extra.length ? [{ course, rules: extra, ...judge(student, [...shared, ...extra]) }] : [];
    });
    const options = [...(special.length && special.length === own.length ? [] : [judge(student, shared)]), ...special];
    const best = BEST.map((status) => options.find((option) => option.status === status)).find((option) => option)!;
    const itsIntakes = of(intakes, program.id);
    const fees = of(plans, program.id)
      .filter((plan) => !plan.intakeId || itsIntakes.some((intake) => intake.id === plan.intakeId))
      .map((plan) => feesOf(plan, itsIntakes.find((intake) => intake.id === plan.intakeId)?.name ?? null));
    const budget = budgetFor(fees, student.budget);
    return { program, own, shared, special, best, fees, budget, fits: fitOf(best.status, budget.status) };
  });
  judged.sort(nearestFirst);
  const shown = judged.slice((ask.page - 1) * ask.limit, ask.page * ask.limit);
  const count = (fit: Fit) => judged.filter((item) => item.fits === fit).length;

  const list = shown.map(({ program, own, shared, special, best, fees, budget, fits }) => compact({
    id: program.id, name: program.name, level: program.level, university: program.university, city: program.city, months: program.durationMonths, about: cut(program.description, 400),
    fits, eligibility: { result: WORDS[best.status], reasons: best.reasons, rules: shared.slice(0, 5).map(ruleShape) },
    budget: budget.status === "not asked" ? null : budget,
    fees: fees.length ? fees.slice(0, 6).map((plan) => compact(plan)) : "unknown: the CRM has no fee plan",
    courses: own.slice(0, MAX_COURSES).map((course) => {
      const extra = special.find((item) => item.course.id === course.id);
      return compact({ name: course.name, about: cut(course.description, 200), ...(extra ? { eligibility: { result: WORDS[extra.status], reasons: extra.reasons, rules: extra.rules.slice(0, 5).map(ruleShape) } } : {}) });
    }),
    moreCourses: own.length > MAX_COURSES ? own.length - MAX_COURSES : null,
    scholarships: of(scholarships, program.id).slice(0, 5).map((item) => compact({ name: cut(item.name, 200), about: cut(item.description, 300), discount: money(item.discountValue) ? `${Number(item.discountValue)}${item.discountType === "PERCENTAGE" ? "%" : " off"}` : null })),
  }));

  const words = wordsOf([ask.search ?? "", student.stream ?? "", ...shown.slice(0, 5).map((item) => item.program.name)].join(" "));
  return {
    data: {
      total: judged.length, page: ask.page, pages: Math.ceil(judged.length / ask.limit), fitting: count("yes"), notFitting: count("no"), unknown: count("unknown"), programs: list,
      articles: words.length ? await articlesFor(caller, reader, words) : { note: "Give a search or the student's stream to look in the knowledge base." },
      notes: [
        ...(judged.length ? [] : ["The CRM has no course like this. Try without the search or the other filters before saying there is none."]),
        ...(judged.length && judged.every((item) => item.fits === "no") ? ["None fits completely. What comes nearest is first: courses whose rules the student may meet, the smallest gap in the budget first."] : []),
        ...(student.stream ? ["The CRM's rules have no field for the stream or subjects, so they weren't checked. Read the text of the rules and the articles, and say so if they don't mention it."] : []),
        "The total of a fee plan is for the whole program, as far as it is filled in. Ask whether the budget is for the whole program or for one year.",
        "Scholarships aren't taken off the fees, and nobody has checked whether the student gets one.",
        "Where something is unknown, tell the person that the CRM doesn't hold it. Don't fill it in from anywhere else.",
      ],
    },
    count: 0,
  };
}
