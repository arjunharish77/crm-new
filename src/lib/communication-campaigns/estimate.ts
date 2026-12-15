// Communications P3 WP-3G (built with WP-3O, P3_PLAN §6.8): the dry run and cost estimate for an email
// campaign, as a pure calculation over facts the server reads (read-only; nothing is reserved or sent).
//
// - Eligibility comes from WP-3D's audience preview: the record count is exact under the caller's record
//   scope; the eligibility breakdown covers the first records (AUDIENCE_PREVIEW_SAMPLE_RECORDS). When the
//   sample is the whole audience the eligible count is exact; otherwise it is scaled from the sample and
//   labelled an estimate.
// - Credits: one credit per recipient accepted for delivery (P2 Q9; each campaign message has one To
//   address), so the estimate is an upper bound: refusals at send (Do not Email, suppression) and bounces
//   before acceptance use none.
// - Amount: the credits at the price version in force now (WP-I findPriceVersion), rounded once, in minor
//   units. Included credits are part of the plan: the amount is the value of the credits, not a bill.
// - Caps (spec §14, "never truncated"): above the approved recipient cap the run is held for re-approval;
//   the budget cap stops dispatching (the run ends PARTIAL). Both are reported, never applied silently.
// - A/B (WP-3I): the test send goes to testPercent of the eligible recipients split evenly between the
//   variants; the rest are held for the winner.
import type { ExclusionReason } from "@/lib/communication-audiences/definition";
import { chargeMinor } from "@/lib/communication-credits/rules";

export const CREDITS_PER_RECIPIENT = 1;

export type EstimatePreviewFacts = {
  totalRecords: number;
  sample: { records: number; complete: boolean; eligible: number; excluded: number; byReason: Partial<Record<ExclusionReason, number>> };
};

export type EstimateCampaignFacts = {
  audiencePolicy: string | null;
  maxRecipients: number | null;
  budgetCredits: number | null;
  abTest: { testPercent: number; variantCount: number } | null;
};

export type EstimateCreditFacts = {
  accountConfigured: boolean;
  currency: string | null;
  price: { id: string; unitPriceMinor: string; unitCredits: number; scope: "TENANT" | "PLATFORM" } | null;
  availableNow: number | null;
};

export type EstimateProblem =
  | "NO_ELIGIBLE_RECIPIENTS"
  | "AUDIENCE_CAP_EXCEEDED"
  | "BUDGET_BELOW_AUDIENCE"
  | "CREDIT_ACCOUNT_MISSING"
  | "PRICE_NOT_CONFIGURED"
  | "INSUFFICIENT_CREDITS";

export type CampaignEstimate = {
  records: number;
  eligibility: {
    exact: boolean;
    sampledRecords: number;
    sampledEligible: number;
    sampledExcluded: number;
    byReason: Partial<Record<ExclusionReason, number>>;
  };
  eligibleEstimate: number;
  /** What the first send would dispatch after the budget cap (the A/B test share applies on top). */
  recipientsToSend: number;
  ab: { testRecipients: number; perVariant: number; held: number; testPercent: number; variants: number } | null;
  credits: { estimated: number; perRecipient: number; firstSend: number };
  /** Null for people who aren't workspace admins (money and balances are Tenant Admin views), or without a price. */
  amount: { minor: string; currency: string; priceVersionId: string; scope: "TENANT" | "PLATFORM" } | null;
  balance: { availableNow: number | null; sufficient: boolean | null };
  problems: EstimateProblem[];
  notes: string[];
};

/** The WP-I rule (rules.ts chargeMinor): rounded half up once, never per message. */
export function creditsCharge(credits: number, unitPriceMinor: string, unitCredits: number): string {
  if (unitCredits <= 0 || credits < 0) return "0";
  return chargeMinor(credits, BigInt(unitPriceMinor), unitCredits).toString();
}

const nonNegative = (value: number) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);

export function buildCampaignEstimate(input: {
  preview: EstimatePreviewFacts;
  campaign: EstimateCampaignFacts;
  credits: EstimateCreditFacts;
  /** Workspace admins see the amount and the balance number; everyone sees whether the balance is enough. */
  showMoney: boolean;
}): CampaignEstimate {
  const { preview, campaign, credits } = input;
  const records = nonNegative(preview.totalRecords);
  const sampled = nonNegative(preview.sample.records);
  const exact = preview.sample.complete || sampled >= records;
  const eligibleEstimate = exact
    ? nonNegative(preview.sample.eligible)
    : sampled > 0 ? Math.round((records * nonNegative(preview.sample.eligible)) / sampled) : 0;

  const problems: EstimateProblem[] = [];
  const notes: string[] = [];
  if (!exact) notes.push(`Eligibility was checked on the first ${sampled.toLocaleString("en-US")} of ${records.toLocaleString("en-US")} records; the eligible count is scaled from them, so it is an estimate.`);
  notes.push("Eligibility is checked again for every recipient when the campaign sends (Do not Email, suppression), so the real count can be lower.");
  if (eligibleEstimate === 0) problems.push("NO_ELIGIBLE_RECIPIENTS");

  if (campaign.maxRecipients !== null && eligibleEstimate > campaign.maxRecipients) {
    problems.push("AUDIENCE_CAP_EXCEEDED");
    notes.push(`More eligible recipients than the recipient cap (${campaign.maxRecipients.toLocaleString("en-US")}): the send would be held for a new approval, never cut short.`);
  }

  let recipientsToSend = eligibleEstimate;
  if (campaign.budgetCredits !== null) {
    const budgetRecipients = Math.floor(campaign.budgetCredits / CREDITS_PER_RECIPIENT);
    if (budgetRecipients < eligibleEstimate) {
      problems.push("BUDGET_BELOW_AUDIENCE");
      notes.push(`The budget (${campaign.budgetCredits.toLocaleString("en-US")} credits) covers about ${budgetRecipients.toLocaleString("en-US")} recipients; sending stops there and the send ends as partial.`);
      recipientsToSend = budgetRecipients;
    }
  }

  let ab: CampaignEstimate["ab"] = null;
  if (campaign.abTest && campaign.abTest.variantCount >= 2) {
    const percent = Math.min(100, Math.max(0, campaign.abTest.testPercent));
    const testRecipients = percent >= 100 ? recipientsToSend : Math.round((recipientsToSend * percent) / 100);
    const variants = campaign.abTest.variantCount;
    ab = { testRecipients, perVariant: Math.floor(testRecipients / variants), held: recipientsToSend - testRecipients, testPercent: percent, variants };
    if (percent < 100) notes.push("The held recipients get the version chosen after the test; their credits are used only then.");
  }

  const estimated = recipientsToSend * CREDITS_PER_RECIPIENT;
  const firstSend = (ab ? ab.testRecipients : recipientsToSend) * CREDITS_PER_RECIPIENT;
  notes.push("One credit is used for each recipient accepted for delivery; refused or bounced-before-acceptance messages use none.");

  if (!credits.accountConfigured) problems.push("CREDIT_ACCOUNT_MISSING");
  if (!credits.price) problems.push("PRICE_NOT_CONFIGURED");
  const sufficient = credits.availableNow === null ? null : credits.availableNow >= estimated;
  if (sufficient === false) problems.push("INSUFFICIENT_CREDITS");

  const amount = input.showMoney && credits.price && credits.currency
    ? { minor: creditsCharge(estimated, credits.price.unitPriceMinor, credits.price.unitCredits), currency: credits.currency, priceVersionId: credits.price.id, scope: credits.price.scope }
    : null;
  if (amount) notes.push("The amount is the value of these credits at the current price. Credits included in your plan are already paid for.");

  return {
    records,
    eligibility: {
      exact,
      sampledRecords: sampled,
      sampledEligible: nonNegative(preview.sample.eligible),
      sampledExcluded: nonNegative(preview.sample.excluded),
      byReason: preview.sample.byReason,
    },
    eligibleEstimate,
    recipientsToSend,
    ab,
    credits: { estimated, perRecipient: CREDITS_PER_RECIPIENT, firstSend },
    amount,
    balance: { availableNow: input.showMoney ? credits.availableNow : null, sufficient },
    problems,
    notes,
  };
}
