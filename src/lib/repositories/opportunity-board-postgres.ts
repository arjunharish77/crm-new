import { query } from "@/lib/db/query";
import { BOARD_MOST, BOARD_PAGE, NO_STAGE, type BoardCard, type BoardColumn, type OpportunityBoard } from "@/lib/opportunity-board";
import {
  getContacts, getOwnerNames, maskOpportunity, opportunityRecordsWhere, opportunitySort, STAGE_SINCE_SQL,
  type OpportunityListOptions,
} from "@/lib/repositories/opportunities-postgres";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { nameableTypes } from "@/lib/template-actions";
import { UserError } from "@/lib/user-error";

// The opportunity board (FE-21, audit of January 2027). Which opportunities, in which order and with which hidden fields:
// all as in the list, by the list's own functions. The amounts of a stage are added up here, in the database; when the
// amount is hidden from the person they are neither added up nor sent.

type TenantUser = Parameters<typeof opportunityRecordsWhere>[0];
type Filters = Parameters<typeof opportunityRecordsWhere>[1];
type Stage = { id: string; name: string; color: string | null };
type Row = Omit<BoardCard, "leadName" | "ownerName"> & { leadId: string; ownerId: string | null; stageSince: string | null; sortValue: string | null; createdText: string };

const cardSql = () => `"Opportunity".id, "Opportunity".title, "Opportunity".amount, "Opportunity"."stageId", "Opportunity"."leadId", "Opportunity"."opportunityTypeId", "Opportunity"."ownerId",
       "Opportunity".priority, "Opportunity"."expectedCloseDate", "Opportunity"."createdAt", "Opportunity"."createdAt"::text as "createdText", ${STAGE_SINCE_SQL} as "stageSince"`;

/** The type's stages that can be chosen. None for somebody who may not see the stage (then nothing tells one from another) or the type. */
async function stagesOf(user: TenantUser, typeId: string): Promise<Stage[]> {
  if (isFieldHidden(user, "opportunities", "stageId", typeId) || !nameableTypes(user, "opportunities", [{ id: typeId }]).length) return [];
  return query<Stage>(
    `select id, name, color from "StageDefinition" where "tenantId" is not distinct from $1 and "opportunityTypeId" = $2 and "archivedAt" is null order by "order" asc`,
    [user.tenantId, typeId],
  );
}

async function cardsOf(user: TenantUser, rows: Row[]): Promise<Map<string, BoardCard>> {
  const [contacts, owners] = await Promise.all([
    getContacts(user, [...new Set(rows.map((row) => row.leadId))]),
    getOwnerNames(user.tenantId, [...new Set(rows.map((row) => row.ownerId).filter((id): id is string => !!id))]),
  ]);
  return new Map(rows.map((row) => {
    const shown = maskOpportunity(user, { ...row, ownerName: row.ownerId ? owners.get(row.ownerId) ?? null : null });
    return [row.id, {
      id: shown.id, title: shown.title, amount: shown.amount, stageId: shown.stageId, opportunityTypeId: shown.opportunityTypeId, leadName: contacts.get(row.leadId)?.leadName ?? null,
      ownerName: shown.ownerName, priority: shown.priority, expectedCloseDate: shown.expectedCloseDate, stageSince: shown.stageSince, createdAt: shown.createdAt,
    }];
  }));
}

// Where a column's cards go on: the last card's own place in the order (what it is sorted by, when it was made, its id), not
// a page number. So a card that is added or leaves while somebody scrolls makes none appear twice and none go missing.
type Sort = ReturnType<typeof opportunitySort>;
// Sorted by owner it holds the owner's id, not the sorted word: for somebody without a name that is their email address.
const placeOf = (sort: Sort, row: Row) => Buffer.from(JSON.stringify([sort?.id ?? "", sort?.id === "owner" && row.sortValue !== null ? row.ownerId : row.sortValue, row.createdText, row.id])).toString("base64url");

const NUMBER = /^-?\d+(\.\d+)?$/, MOMENT = /^\d{4,}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?[+-]\d\d(:\d\d){0,2}$/;
const SORT_VALUE: Record<string, RegExp> = { amount: NUMBER, priority: NUMBER, stage: NUMBER, expectedCloseDate: MOMENT, createdAt: MOMENT, updatedAt: MOMENT };

function readPlace(sort: Sort, after: string): { value: string | null; created: string; id: string } {
  let place: unknown = null;
  try { place = JSON.parse(Buffer.from(after, "base64url").toString("utf8")); } catch { /* refused below */ }
  if (Array.isArray(place) && place.length === 4 && place[0] === (sort?.id ?? "")) {
    const [, value, created, id] = place as unknown[];
    const kind = SORT_VALUE[sort?.id ?? ""];
    if ((value === null || (typeof value === "string" && !!sort && (!kind || kind.test(value)))) && typeof created === "string" && MOMENT.test(created) && typeof id === "string") return { value, created, id };
  }
  throw new UserError("BOARD_PLACE_UNKNOWN", "Load the board again, then scroll on.");
}

/** "Comes after this place", in the order of opportunityOrderBy: the sorted value with the empty ones last, then newest first, then the id. */
function afterPlace(sort: Sort, place: ReturnType<typeof readPlace>, values: unknown[]): string {
  values.push(place.created, place.id);
  const later = `("createdAt", id) < ($${values.length - 1}, $${values.length})`;
  if (!sort) return later;
  if (place.value === null) return `(${sort.expression} is null and ${later})`;
  values.push(place.value);
  const value = sort.id === "owner" ? `(select lower(coalesce(u.name, u.email)) from "User" u where u.id = $${values.length})` : `$${values.length}`;
  return `(${sort.expression} is null or ${sort.expression} ${sort.desc ? "<" : ">"} ${value} or (${sort.expression} = ${value} and ${later}))`;
}

/**
 * Every stage of the type with its number, its amount and its first cards. `shown`: how many cards of a stage are on the
 * screen, by its id, for a board that is loaded again.
 */
export async function getOpportunityBoard(user: TenantUser, typeId: string, filters: Filters, options: OpportunityListOptions = {}, shown: unknown = null): Promise<OpportunityBoard> {
  const where = await opportunityRecordsWhere(user, filters, typeId, options);
  const stages = await stagesOf(user, typeId);
  const sort = opportunitySort(user, options.sort);
  const amountHidden = isFieldHidden(user, "opportunities", "amount", typeId);
  const most: Record<string, number> = {};
  if (shown && typeof shown === "object") for (const id of [...stages.map((stage) => stage.id), NO_STAGE]) {
    const count = Math.trunc(Number((shown as Record<string, unknown>)[id]));
    if (count > BOARD_PAGE) most[id] = Math.min(BOARD_MOST, count);
  }
  const values = [...where.values, stages.map((stage) => stage.id), JSON.stringify(most)];
  const order = `${sort ? `"sortValue" ${sort.desc ? "desc" : "asc"} nulls last, ` : ""}"createdAt" desc, id desc`;
  // One statement, so that the numbers, the amounts and the cards are of the same moment. One more card than is shown tells whether there are more.
  const rows = await query<Row & { column: string; total: number; sum: number | null; position: number }>(
    `with matching as (
       select id, "createdAt", ${amountHidden ? "" : "amount, "}${sort ? `${sort.expression} as "sortValue", ` : ""}case when "stageId" = any($${values.length - 1}::text[]) then "stageId" else '${NO_STAGE}' end as stage
       from "Opportunity" ${where.sql}
     ), placed as (
       select id, stage, ${sort ? '"sortValue"::text' : "null::text"} as "sortValue", row_number() over (partition by stage order by ${order})::int as position,
              count(*) over (partition by stage)::int as total, ${amountHidden ? "null::float8" : "(sum(amount) over (partition by stage))::float8"} as sum
       from matching
     )
     select placed.stage as "column", placed.total, placed.sum, placed.position, placed."sortValue", ${cardSql()}
     from placed join "Opportunity" on "Opportunity".id = placed.id
     where placed.position <= coalesce(($${values.length}::jsonb ->> placed.stage)::int, ${BOARD_PAGE}) + 1
     order by placed.stage, placed.position`,
    values,
  );
  const byColumn = new Map<string, typeof rows>();
  for (const row of rows) {
    const column = byColumn.get(row.column);
    if (column) column.push(row);
    else byColumn.set(row.column, [row]);
  }
  const cards = await cardsOf(user, rows.filter((row) => row.position <= (most[row.column] ?? BOARD_PAGE)));
  const columnOf = (stage: Stage): BoardColumn => {
    const all = byColumn.get(stage.id) ?? [];
    const first = all.filter((row) => cards.has(row.id));
    return { ...stage, total: all[0]?.total ?? 0, amount: amountHidden ? null : Number(all[0]?.sum ?? 0), cards: first.map((row) => cards.get(row.id)!), next: all.length > first.length ? placeOf(sort, first.at(-1)!) : null };
  };
  const columns = stages.map(columnOf);
  if (byColumn.has(NO_STAGE)) columns.push(columnOf({ id: NO_STAGE, name: "No matching stage", color: null }));
  return { amountHidden, columns };
}

/** The next cards of one stage, from the place the last answer gave. */
export async function getOpportunityBoardCards(user: TenantUser, typeId: string, stageId: string, after: string, filters: Filters, options: OpportunityListOptions = {}): Promise<Pick<BoardColumn, "cards" | "next">> {
  const sort = opportunitySort(user, options.sort);
  const place = readPlace(sort, after);
  const where = await opportunityRecordsWhere(user, filters, typeId, options);
  const stages = (await stagesOf(user, typeId)).map((stage) => stage.id);
  // Also for somebody who may not see stages: asking by one must not tell which opportunities are in it.
  if (stageId !== NO_STAGE && !stages.includes(stageId)) return { cards: [], next: null };
  const values = [...where.values, stageId === NO_STAGE ? stages : [stageId]];
  const inStage = `${stageId === NO_STAGE ? "not " : ""}("stageId" = any($${values.length}::text[]))`;
  const rows = await query<Row>(
    `select ${sort ? `(${sort.expression})::text` : "null::text"} as "sortValue", ${cardSql()}
     from "Opportunity" ${where.sql} and ${inStage} and ${afterPlace(sort, place, values)}
     order by ${sort ? `${sort.expression} ${sort.desc ? "desc" : "asc"} nulls last, ` : ""}"createdAt" desc, id desc
     limit ${BOARD_PAGE + 1}`,
    values,
  );
  const page = rows.slice(0, BOARD_PAGE);
  const cards = await cardsOf(user, page);
  return { cards: page.map((row) => cards.get(row.id)!), next: rows.length > BOARD_PAGE ? placeOf(sort, page.at(-1)!) : null };
}
