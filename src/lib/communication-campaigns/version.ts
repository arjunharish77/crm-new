import { createHash } from "crypto";
import { AB_VARIANT_KEYS, evenWeights, type AbTestConfig, type AbTestDraft } from "@/lib/communication-campaigns/ab-test";

// Communications P3 WP-3A (P3_PLAN §6.1): what a campaign version freezes and its content hash.
// The canonicaliser is the one the legacy campaign content key always used (marketing-communications.ts
// campaignContentKey now imports it from here): object keys sorted, arrays kept in order, undefined
// treated as null. contentHash = SHA-256 (hex) of stableJson(content).
//
// Only MATERIAL fields are in a version: what is sent, to whom, from which sender, when, and under which
// caps. Name, description, folder and labels are not material: changing them never makes a new version
// and never drops an approval.

export const CAMPAIGN_VERSION_SCHEMA = 1;

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** The editable draft as stored on "MarketingCampaign" (engine COMM_V1). */
export type CampaignDraft = {
  channel?: string | null;
  category?: string | null;
  subject?: string | null;
  body?: string | null;
  templateId?: string | null;
  senderIdentityId?: string | null;
  audienceType?: string | null;
  audienceConfig?: Record<string, unknown> | null;
  audiencePolicy?: string | null;
  maxRecipients?: number | string | null;
  budgetCredits?: number | string | null;
  scheduledAt?: string | Date | null;
  scheduleTimezone?: string | null;
  recurrence?: Record<string, unknown> | null;
  missedRunPolicy?: Record<string, unknown> | null;
  trackingMode?: string | null;
  utmDefaults?: Record<string, unknown> | null;
  tokens?: Record<string, unknown> | null;
  quietHours?: Record<string, unknown> | null;
  throttlePerMinute?: number | null;
  /** WP-3H/WP-3D: the consent purpose chosen for the campaign (CommunicationConsentPurpose.key). */
  purposeKey?: string | null;
  /** WP-3I: A/B settings and variants B-E (variant A is the campaign's own subject/template/sender). */
  abTest?: AbTestDraft | null;
};

export type CampaignVersionContent = {
  schemaVersion: number;
  channel: "EMAIL";
  category: string;
  /** Variant A carries the campaign's subject, template and sender; WP-3I adds B-E for an A/B test. */
  variants: Array<{ key: string; weight: number; subject: string | null; templateId: string | null; senderIdentityId: string | null }>;
  body: string;
  audience: { type: string | null; config: Record<string, unknown>; policy: string };
  caps: { maxRecipients: number | null; budgetCredits: number | null };
  schedule: { scheduledAt: string | null; timezone: string | null; recurrence: Record<string, unknown> | null; missedRunPolicy: Record<string, unknown> | null };
  trackingMode: string;
  utmDefaults: Record<string, unknown>;
  tokens: Record<string, unknown>;
  quietHours: Record<string, unknown> | null;
  throttlePerMinute: number | null;
  /** Present only when chosen (omitted otherwise, so hashes of versions without one are unchanged). */
  purposeKey?: string;
  /** WP-3I: present only for an A/B test (2-5 variants), so hashes of single-variant versions are unchanged. */
  abTest?: AbTestConfig;
};

function intOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function isoOrNull(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Variant A from the campaign's own fields, then B-E from the A/B draft (even weights, in key order). */
function variantsOf(draft: CampaignDraft): CampaignVersionContent["variants"] {
  const a = { key: "A", subject: draft.subject ?? null, templateId: draft.templateId ?? null, senderIdentityId: draft.senderIdentityId ?? null };
  const extra = (draft.abTest?.variants ?? []).map((v, i) => ({ key: AB_VARIANT_KEYS[i + 1] ?? v.key, subject: v.subject ?? null, templateId: v.templateId ?? null, senderIdentityId: v.senderIdentityId ?? null }));
  const all = draft.abTest && extra.length ? [a, ...extra] : [a];
  const weights = evenWeights(all.length);
  return all.map((v, i) => ({ key: v.key, weight: weights[i], subject: v.subject, templateId: v.templateId, senderIdentityId: v.senderIdentityId }));
}

function abConfigOf(draft: CampaignDraft): AbTestConfig | null {
  const ab = draft.abTest;
  if (!ab || !(ab.variants ?? []).length) return null;
  return { schema: 1, testPercent: ab.testPercent, metric: ab.metric, windowHours: ab.windowHours, winnerRule: ab.winnerRule, seed: ab.seed ?? "" };
}

export function campaignVersionContent(draft: CampaignDraft): CampaignVersionContent {
  const abTest = abConfigOf(draft);
  return {
    schemaVersion: CAMPAIGN_VERSION_SCHEMA,
    channel: "EMAIL",
    category: draft.category ?? "MARKETING",
    variants: variantsOf(draft),
    body: draft.body ?? "",
    audience: { type: draft.audienceType ?? null, config: draft.audienceConfig ?? {}, policy: draft.audiencePolicy ?? "SNAPSHOT" },
    caps: { maxRecipients: intOrNull(draft.maxRecipients), budgetCredits: intOrNull(draft.budgetCredits) },
    schedule: { scheduledAt: isoOrNull(draft.scheduledAt), timezone: draft.scheduleTimezone ?? null, recurrence: draft.recurrence ?? null, missedRunPolicy: draft.missedRunPolicy ?? null },
    trackingMode: draft.trackingMode ?? "ON",
    utmDefaults: draft.utmDefaults ?? {},
    tokens: draft.tokens ?? {},
    quietHours: draft.quietHours ?? null,
    throttlePerMinute: draft.throttlePerMinute ?? null,
    ...(draft.purposeKey ? { purposeKey: draft.purposeKey } : {}),
    ...(abTest ? { abTest } : {}),
  };
}

export function campaignContentHash(content: CampaignVersionContent | Record<string, unknown>): string {
  return createHash("sha256").update(stableJson(content), "utf8").digest("hex");
}
