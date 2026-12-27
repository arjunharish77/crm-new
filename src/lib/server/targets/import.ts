import { importLines } from "@/lib/import-lines";
import { z } from "zod";
import { query, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { createAuditLog } from "@/lib/repositories/leads-postgres";
import { formatTargetValue } from "@/lib/target-words";
import { isDay, numberForPerson, periodLabel, periodStart, type TargetPeriodType } from "@/lib/targets";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { workspaceDay } from "@/lib/server/reports/period";
import { TargetError } from "@/lib/server/targets/errors";
import { targetPeople } from "@/lib/server/targets/people";
import { countNow, listTargets, numbersOf, writeNumbers, type NumberChange } from "@/lib/server/targets/store";

// Numbers for many people at once, from a file with the columns email, target, period and number (owner, 27 Dec
// 2026). Every row is checked and shown before anything is saved; rows with a problem are left out.

const rowsSchema = z.array(z.object({ email: z.string().max(320).default(""), target: z.string().max(200).default(""), period: z.string().max(60).default(""), number: z.string().max(60).default("") })).min(1, "The file has no rows.").max(5000, "A file can have up to 5,000 rows. Split it into smaller ones.");

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
export type ImportPeriod = { type: TargetPeriodType; start: string; repeats: boolean };

/** "2027-01" and "Jan 2027": that month. "2027-01-04" and "04/01/2027": the week that day is in. "every month", "every week": from now on. */
export function readPeriod(text: string, today: string, only: TargetPeriodType | null): ImportPeriod | null {
  const value = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (!value) return only ? { type: only, start: periodStart(today, only), repeats: true } : null;
  if (["every month", "monthly", "each month"].includes(value)) return { type: "MONTH", start: periodStart(today, "MONTH"), repeats: true };
  if (["every week", "weekly", "each week"].includes(value)) return { type: "WEEK", start: periodStart(today, "WEEK"), repeats: true };
  let found = /^(\d{4})[-/](\d{1,2})$/.exec(value);
  const month = (year: string, number: number) => (number >= 1 && number <= 12 ? { type: "MONTH" as const, start: `${year}-${String(number).padStart(2, "0")}-01`, repeats: false } : null);
  if (found) return month(found[1], Number(found[2]));
  found = /^(\d{1,2})[-/](\d{4})$/.exec(value);
  if (found) return month(found[2], Number(found[1]));
  // A spreadsheet likes to turn "Jan 2027" into "Jan-27".
  found = /^([a-z]{3,9})[ -]'?(\d{4}|\d{2})$/.exec(value);
  if (found) return month(found[2].length === 2 ? `20${found[2]}` : found[2], MONTHS.indexOf(found[1].slice(0, 3)) + 1);
  found = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(value);
  const day = found ? `${found[3]}-${found[2].padStart(2, "0")}-${found[1].padStart(2, "0")}` : value;
  return isDay(day) ? { type: "WEEK", start: periodStart(day, "WEEK"), repeats: false } : null;
}

/** "1,20,000", "₹ 50000" and "40" are numbers; anything else isn't. */
export function readNumber(text: string): number | null {
  const value = text.replace(/^(?:₹|rs\.?|inr)\s*/i, "").replace(/[,\s]/g, "");
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) return null;
  const number = Number(value);
  return number > 0 && number <= 9_999_999_999 ? number : null;
}

export type ImportRow = { row: number; email: string; person: string | null; target: string; period: string; number: string; before: string | null; problem: string | null };
export type ImportCheck = { rows: ImportRow[]; ready: number; problems: number };

async function check(user: any, input: unknown, targetId: string | null, lines?: unknown) {
  const parsed = rowsSchema.safeParse(input);
  if (!parsed.success) throw new TargetError(parsed.error.issues[0].message, "file");
  const tenantId = user.tenantId as string;
  const [targets, people, numbers, timeZone, others] = await Promise.all([
    listTargets(user), targetPeople(tenantId), numbersOf(tenantId), getTenantTimeZone(tenantId),
    query<{ email: string }>(`select lower(btrim(email)) as email from "User" where "tenantId" = $1`, [tenantId]),
  ]);
  const today = workspaceDay(new Date(), timeZone);
  // People are matched by email, whatever its capitals and spaces.
  const plain = (email: string) => email.replace(/[\s\u00a0\u200b\ufeff]+/g, "").toLowerCase();
  const byEmail = new Map(people.map((person) => [plain(person.email), person]));
  const known = new Set(others.map((other) => plain(other.email)));
  const byName = new Map(targets.map((target) => [target.name.trim().toLowerCase(), target]));
  const here = targetId ? targets.find((target) => target.id === targetId) ?? null : null;
  if (targetId && !here) throw new TargetError("This target isn't there any more.", null, 404);
  const seen = new Map<string, number>();
  const changes = new Map<string, NumberChange[]>();
  const places = importLines(lines, parsed.data.length);
  const rows = parsed.data.map((row, index): ImportRow => {
    const place = places[index];
    const person = byEmail.get(plain(row.email)) ?? null;
    const target = row.target.trim() ? byName.get(row.target.trim().replace(/\s+/g, " ").toLowerCase()) ?? null : here;
    const only: TargetPeriodType | null = target ? (target.weekly && target.monthly ? null : target.weekly ? "WEEK" : "MONTH") : null;
    const period = readPeriod(row.period, today, only);
    const amount = readNumber(row.number.trim());
    const shown: ImportRow = {
      row: place, email: row.email.trim(), person: person?.name ?? null, target: target?.name ?? row.target.trim(),
      period: period ? (period.repeats ? (period.type === "MONTH" ? "Every month from now on" : "Every week from now on") : periodLabel(period.start, period.type)) : row.period.trim(),
      number: amount !== null && target ? formatTargetValue(amount, target.unit) : row.number.trim(), before: null, problem: null,
    };
    const no = (problem: string) => ({ ...shown, problem });
    if (!row.email.trim()) return no("There is no email");
    if (!person) return no(known.has(plain(row.email)) ? "This person isn't active, or is a partner login" : "Nobody here has this email");
    if (!target) return no(row.target.trim() ? "There is no target with this name" : "There is no target name");
    if (!period) return no(row.period.trim() ? 'Write a month like "2027-01", a date for its week, "every month" or "every week"' : 'Say which period: "2027-01", a date for its week, "every month" or "every week"');
    if (!(period.type === "WEEK" ? target.weekly : target.monthly)) return no(`This target has no ${period.type === "WEEK" ? "weekly" : "monthly"} number`);
    if (period.start < periodStart(today, period.type)) return no("This week or month is over");
    if (amount === null) return no(row.number.trim() ? "This isn't a number above 0" : "There is no number");
    const key = `${target.id}:${person.id}:${period.type}:${period.start}:${period.repeats}`;
    if (seen.has(key)) return no(`Row ${seen.get(key)} already sets this`);
    seen.set(key, place);
    const before = numberForPerson(numbers.filter((item) => item.targetId === target.id), period.type, period.start, person).amount;
    changes.set(target.id, [...(changes.get(target.id) ?? []), { periodType: period.type, scope: "PERSON", subjectId: person.id, repeats: period.repeats, periodStart: period.start, amount }]);
    return { ...shown, before: before === null ? null : formatTargetValue(before, target.unit) };
  });
  const problems = rows.filter((row) => row.problem).length;
  return { result: { rows, ready: rows.length - problems, problems } satisfies ImportCheck, changes };
}

export const checkImport = async (user: any, rows: unknown, targetId: string | null, lines?: unknown) => (await check(user, rows, targetId, lines)).result;

/** Saves the rows that have no problem, all of them or none. */
export async function applyImport(user: any, input: unknown, targetId: string | null, lines?: unknown): Promise<ImportCheck> {
  const { result, changes } = await check(user, input, targetId, lines);
  if (!result.ready) throw new TargetError("No row can be saved. Correct the file and choose it again.", "file");
  await withTransaction(user, async (tx) => {
    // In one order, so two imports can't wait for each other.
    for (const id of [...changes.keys()].sort()) {
      await tx.query(`select 1 from "Target" where id = $1 and "tenantId" = $2 for update`, [id, user.tenantId]);
      await writeNumbers(tx as Queryable, user, id, changes.get(id)!);
      await createAuditLog(user, "IMPORT", "TARGET_NUMBERS", id, null, { numbers: changes.get(id)!.slice(0, 200), total: changes.get(id)!.length }, null, tx as Queryable);
    }
  });
  await countNow(user.tenantId, [...changes.keys()]);
  return result;
}
