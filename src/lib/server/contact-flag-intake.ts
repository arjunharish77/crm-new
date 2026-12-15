import type { Queryable } from "@/lib/db/query";
import { fieldPermissionMap } from "@/lib/server/field-permissions";
import { recordFlagChanges, type FlagChangeContext } from "@/lib/server/contact-flags";
import { CONTACT_FLAGS, contactFlagsOf, type ContactFlag, type ContactFlags } from "@/lib/contact-flags";
import {
  flagResultsForApi, hasFlagCells, invalidFlagReason, parseApiFlagFields, planFlagIntake,
  type FlagAccessMap, type FlagCells, type FlagIntakePlan, type FlagOutcome,
} from "@/lib/contact-flag-intake";

// P3 WP-3M (reduced; docs/communications-p3/reports/WP-3M-REPORT.md): writes the do-not-contact flags that
// arrive with a lead (CSV import, lead API, website push) in the caller's transaction, under the rules in
// src/lib/contact-flag-intake.ts: only ever turns a flag ON, one append-only "LeadContactFlagChange" row per
// flag turned on. The source names stay within 0197's list (no migration): an import is BULK by the person
// who imported, the API / website push is USER (the API key's creator, or the inbound webhook's actor), and
// "sourceRef" says which (import:<job>, api-key:<key>, api:leads, inbound-webhook).

export type FlagIntake = {
  cells: FlagCells;
  access: FlagAccessMap;
  context: FlagChangeContext;
  /** Called with what happened (inside the transaction, after the write). */
  onResult?: (result: FlagIntakeResult) => void;
};

export type FlagIntakeResult = {
  plan: FlagIntakePlan;
  flags: ContactFlags;
  /** The suppressed-address rule turned Do not Email on in the same transaction (lead create / import). */
  suppressedAddressFlagged: boolean;
};

type UserLike = { role?: { permissions?: unknown } | string | null; permissionTemplates?: unknown[] | null };

/** A signed-in user's (or the importer's) edit access to each flag: the leads field permissions. */
export function flagAccessForUser(user: UserLike): FlagAccessMap {
  const map = fieldPermissionMap(user as never, "leads");
  return Object.fromEntries(CONTACT_FLAGS.map(flag => [flag, map[flag] ?? "editable"])) as FlagAccessMap;
}

export class FlagIntakeError extends Error {
  constructor(readonly reason: string) {
    super(`CONTACT_FLAG_VALUE_INVALID: ${reason}`);
    this.name = "FlagIntakeError";
  }
}

/**
 * Applies the intake to one lead in the caller's transaction (row locked). Returns null when the lead isn't
 * there. Invalid values are refused (callers validate first, so nothing was written for that row).
 */
export async function applyFlagIntakeToLead(tx: Queryable, tenantId: string, leadId: string, intake: FlagIntake, extra: { suppressedAddressFlagged?: boolean } = {}): Promise<FlagIntakeResult | null> {
  const row = (await tx.query<Partial<ContactFlags>>(
    `select "doNotEmail", "doNotCall", "doNotSms", "doNotWhatsapp" from "Lead" where "tenantId" = $1 and id = $2 for update`, [tenantId, leadId])).rows?.[0];
  if (!row) return null;
  const current = contactFlagsOf(row);
  const plan = planFlagIntake(intake.cells, intake.access, current);
  if (plan.invalid.length) throw new FlagIntakeError(invalidFlagReason(plan.invalid));
  if (plan.toSet.length) {
    await tx.query(
      `update "Lead" set ${plan.toSet.map(flag => `"${flag}" = true`).join(", ")}, "updatedAt" = now() where "tenantId" = $1 and id = $2`,
      [tenantId, leadId]);
    await recordFlagChanges(tx, tenantId, plan.toSet.map(flag => ({ leadId, flag, oldValue: false, newValue: true })), intake.context);
  }
  const flags = { ...current, ...Object.fromEntries(plan.toSet.map(flag => [flag, true])) } as ContactFlags;
  const result = { plan, flags, suppressedAddressFlagged: extra.suppressedAddressFlagged === true };
  intake.onResult?.(result);
  return result;
}

export type ApiFlagIntake =
  | { ok: false; message: string }
  | { ok: true; intake: FlagIntake | null; results: () => Partial<Record<ContactFlag, FlagOutcome>> | null };

/**
 * The lead API / website push: the four optional boolean fields of a request body. A value that isn't a JSON
 * boolean (or null / omitted) refuses the request; a flag the caller can't edit is skipped and reported as
 * NOT_EDITABLE in `contactFlagResults`. Returns no intake when no flag was sent.
 */
export function prepareApiFlagIntake(body: unknown, access: FlagAccessMap, context: FlagChangeContext): ApiFlagIntake {
  const { cells, invalid } = parseApiFlagFields(body);
  if (invalid.length) return { ok: false, message: `${invalid.join(", ")} must be true or false (omit it, or send null, to leave it unchanged)` };
  if (!hasFlagCells(cells)) return { ok: true, intake: null, results: () => null };
  let captured: FlagIntakeResult | null = null;
  const intake: FlagIntake = { cells, access, context, onResult: result => { captured = result; } };
  return { ok: true, intake, results: () => (captured ? flagResultsForApi((captured as FlagIntakeResult).plan.notes) : null) };
}
