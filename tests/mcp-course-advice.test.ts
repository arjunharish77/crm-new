import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { cleanAsked } from "@/lib/server/mcp/activity";
import { budgetFor, feesOf, fitOf, matchingArticles, nearestFirst, wordsOf } from "@/lib/server/mcp/course-advice";
import { courseAdviceModule } from "@/mcp/modules/course-advice";

const plan = (tuitionFeeTotal: number, more = {}) => feesOf({ name: "Plan", currency: "INR", applicationFee: 0, admissionFee: 0, tuitionFeeTotal, otherFees: [], ...more }, null);
const budget = { amount: 80_000, currency: "INR" };

describe("course advice for AI apps", () => {
  it("adds up what is filled in, and gives no total without the tuition", () => {
    expect(plan(60_000, { applicationFee: "500", otherFees: [{ label: "Exam", amount: 1_500 }, { label: "Empty", amount: 0 }] })).toMatchObject({ total: 62_000, notFilledIn: ["admission fee"], otherFees: [{ name: "Exam", amount: 1_500 }] });
    expect(plan(0, { applicationFee: 500 })).toMatchObject({ total: null, tuition: null });
  });

  it("compares the budget only with fees it knows, in the same currency", () => {
    expect(budgetFor([plan(75_000), plan(120_000)], budget).status).toBe("within");
    expect(budgetFor([plan(120_000)], budget)).toEqual({ status: "above", reason: "The lowest filled-in total is INR 1,20,000, INR 40,000 more than the budget.", aboveBy: 40_000 });
    expect(budgetFor([], budget).status).toBe("unknown");
    expect(budgetFor([plan(0)], budget).status).toBe("unknown");
    expect(budgetFor([plan(120_000), plan(0)], budget).status).toBe("unknown");
    expect(budgetFor([plan(900, { currency: "USD" })], budget).status).toBe("unknown");
    expect(budgetFor([plan(1)], undefined).status).toBe("not asked");
  });

  it("says yes only when the rules are met and nothing about the money is unknown", () => {
    expect([fitOf("MET", "within"), fitOf("MET", "not asked")]).toEqual(["yes", "yes"]);
    expect([fitOf("NOT_MET", "within"), fitOf("MET", "above")]).toEqual(["no", "no"]);
    expect([fitOf("NOT_CONFIGURED", "within"), fitOf("NEEDS_INFO", "within"), fitOf("MANUAL_REVIEW", "within"), fitOf("MET", "unknown")]).toEqual(["unknown", "unknown", "unknown", "unknown"]);
  });

  it("finds the newest active articles, and gives an agent none that are for staff", () => {
    const article = (slug: string, title: string, version: number, visibility: string, isActive = true, body = "") => ({ slug, title, version, visibility, isActive, body });
    const all = [
      article("a", "Commerce admissions", 1, "EXTERNAL"), article("a", "Commerce admissions, new", 2, "EXTERNAL"), article("b", "Discount for staff", 1, "INTERNAL", true, "Commerce students may get 10%"),
      article("c", "Commerce, old", 1, "EXTERNAL", false), article("d", "E-commerce tools", 1, "EXTERNAL"), article("e", "Hostel", 1, "EXTERNAL"),
    ];
    const words = wordsOf("The commerce course");
    expect(words).toEqual(["commerce"]);
    expect(matchingArticles(all, words, false).map((item) => item.title)).toEqual(["Commerce admissions, new", "E-commerce tools", "Discount for staff"]);
    expect(matchingArticles(all, words, true).map((item) => item.title)).toEqual(["Commerce admissions, new", "E-commerce tools"]);
  });

  it("keeps the student out of the log", () => {
    const [tool] = courseAdviceModule.tools;
    const asked = { student: { education: "CLASS_12", stream: "commerce", percentage: 62, budget }, search: "business", level: "UNDERGRADUATE", page: 1 };
    expect(tool.input.safeParse(asked).success).toBe(true);
    expect(cleanAsked(asked, tool.choices)).toEqual({ student: "(value)", search: "(typed text)", level: "UNDERGRADUATE", page: 1 });
  });

  it("puts what comes nearest first, also when nothing fits", () => {
    const course = (name: string, status: "MET" | "NEEDS_INFO" | "NOT_MET", aboveBy = 0) => {
      const cost = { status: aboveBy ? "above" as const : "within" as const, ...(aboveBy ? { aboveBy } : {}) };
      return { name, best: { status }, budget: cost, fits: fitOf(status, cost.status) };
    };
    const list = [course("masters", "NOT_MET"), course("dear", "NEEDS_INFO", 500_000), course("near", "MET", 10_000), course("marks missing", "NEEDS_INFO"), course("fits", "MET")];
    expect(list.sort(nearestFirst).map((item) => item.name)).toEqual(["fits", "marks missing", "near", "dear", "masters"]);
  });

  it("refuses a name, a phone number or anything else about the student", () => {
    const [tool] = courseAdviceModule.tools;
    for (const wrong of [{}, { student: { name: "A" } }, { student: { phone: "1" } }, { student: { percentage: 120 } }]) expect(tool.input.safeParse(wrong).success).toBe(false);
  });
});
