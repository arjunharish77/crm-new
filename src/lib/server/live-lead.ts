/**
 * A live lead: not deleted and not merged into another lead. A merge keeps the merged-away row with its
 * phone, email, owner and status and only sets "mergedIntoId", so a statement that finds leads by anything
 * but their id has to leave those rows out: otherwise one person is found twice, or found on a lead nobody
 * can open. `alias` is the statement's name for "Lead" (`l`); leave it out where the table has none.
 * tests/live-lead-lookups.test.ts fails on a phone or email look-up without it.
 */
export const liveLead = (alias = "") => `${alias && `${alias}.`}"deletedAt" is null and ${alias && `${alias}.`}"mergedIntoId" is null`;
