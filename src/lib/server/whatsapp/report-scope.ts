import { query } from "@/lib/db/query";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { parseReportFilters, type ReportFilters } from "@/lib/server/report-scope";
import { visiblePeople } from "@/lib/server/reports/people";
import { inTenant, requireWhatsApp, usesLeads, WhatsAppError, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import { isMessageSource, isStatusGroup, REPLIED_WITHIN_DAYS, STATUS_GROUPS, WENT_OUT, type Direction, type MessageSource, type StatusGroup } from "@/lib/whatsapp/reports";

// Whose WhatsApp messages a report counts, and the filters the reports and the message log share
// (owner decision W17, 25 Dec 2026).
//
// A report follows the reporting hierarchy, like every report (owner, 23 Dec 2026): a counsellor sees
// their own figures, a manager their team's and the people below them, a role that sees every record
// everyone's. Each message belongs to one person for this: a message a person wrote in a chat is its
// sender's; every other message (the customer's, an automation's, a campaign's) is the chat's, and a
// chat is its lead's owner's (W10). A chat with no lead belongs to nobody and is counted only for
// people who see everything.
//
// The message log is different: it lists single messages, so it follows who may open the chat
// (chatScopeSql in access.ts); see message-log.ts.

export type WhatsAppFilters = ReportFilters & {
  numberId: string | null;
  connectionId: string | null;
  direction: Direction | null;
  status: StatusGroup | null;
  templateId: string | null;
  source: MessageSource | null;
};

export const NO_WHATSAPP_FILTERS: WhatsAppFilters = { from: null, to: null, ownerIds: null, teamId: null, numberId: null, connectionId: null, direction: null, status: null, templateId: null, source: null };

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const idOf = (value: string | null) => { const text = value?.trim() ?? ""; return ID.test(text) ? text : null; };

/** The address parameters of a report or of the log. Anything malformed is ignored, as the report filter bar does. */
export function parseWhatsAppFilters(params: URLSearchParams, userId: string): WhatsAppFilters {
  const direction = params.get("direction")?.trim().toUpperCase();
  const status = params.get("status")?.trim().toUpperCase();
  const source = params.get("source")?.trim().toUpperCase();
  return {
    ...parseReportFilters(params, userId),
    numberId: idOf(params.get("number")), connectionId: idOf(params.get("account")),
    direction: direction === "IN" || direction === "OUT" ? direction : null,
    status: isStatusGroup(status) ? status : null,
    templateId: idOf(params.get("template")),
    source: isMessageSource(source) ? source : null,
  };
}

// ---- SQL shared by the reports and the log (message m, its chat c, the chat's live lead ld; $1 the workspace) ----

export const MESSAGES_FROM = `public."WhatsAppMessage" m
  join public."WhatsAppConversation" c on c."tenantId" = m."tenantId" and c.id = m."conversationId"
  left join "Lead" ld on ld."tenantId" = c."tenantId" and ld.id = c."leadId" and ld."deletedAt" is null`;

/** The campaign that sent a message: the mark storeMessage leaves in the template snapshot (marketing-whatsapp.ts). */
export const CAMPAIGN_ID_SQL = `(m."templateSnapshot" -> 'campaign' ->> 'id')`;
export const SOURCE_SQL = `(case when m.direction = 'IN' then 'CUSTOMER' when m.source = 'USER' then 'CHAT' when ${CAMPAIGN_ID_SQL} is not null then 'CAMPAIGN' else 'AUTOMATION' end)`;
/** Whose figure a message is: its sender for a person's chat message, else the owner of the chat's lead. */
export const PERSON_SQL = `(case when m.source = 'USER' then m."sentBy" else ld."ownerId" end)`;

const list = (values: readonly string[]) => values.map((value) => `'${value}'`).join(", ");
export const WENT_OUT_SQL = `(${list(WENT_OUT)})`;

/**
 * "Replied": the customer wrote in that chat within a week after our message went out. The same words as
 * REPLIED in src/lib/server/marketing-whatsapp.ts, which the campaign results use
 * (tests/whatsapp-reports.test.ts holds the two together).
 */
export const REPLIED_SQL = `(m."sentAt" is not null and exists (select 1 from public."WhatsAppMessage" i where i."tenantId" = m."tenantId" and i."conversationId" = m."conversationId" and i.direction = 'IN'
    and i."occurredAt" >= date_trunc('second', m."sentAt") and i."occurredAt" < m."sentAt" + interval '${REPLIED_WITHIN_DAYS} days'))`;

/**
 * The people conditions on a column holding someone's id: the people this viewer may see (null: everyone),
 * then the filter bar's person and team. `bind` adds a value and returns its placeholder; $1 is the workspace.
 */
export function personConditions(people: string[] | null, filters: Pick<ReportFilters, "ownerIds" | "teamId">, column: string, bind: (value: unknown, type?: string) => string): string[] {
  const parts: string[] = [];
  if (people) parts.push(`${column} = any(${bind(people, "text[]")})`);
  if (filters.ownerIds) parts.push(`${column} = any(${bind(filters.ownerIds, "text[]")})`);
  if (filters.teamId) parts.push(`${column} in (select member.id from "User" member where member."tenantId" = $1 and member."teamId"::text = ${bind(filters.teamId)})`);
  return parts;
}

export type WhatsAppReportUser = WhatsAppUser & { permissionTemplates?: unknown[] | null; hasReports?: boolean | null; recordScopeActorId?: string | null };

export type WaEnv = {
  user: WhatsAppReportUser;
  tenantId: string;
  filters: WhatsAppFilters;
  timeZone: string;
  now: Date;
  /** Whose figures the viewer may see; null is everyone's. */
  people: string[] | null;
};

/** Checks that WhatsApp is on and this person may read chats, then reads what every report needs. */
export async function loadWaEnv(user: WhatsAppReportUser, filters: WhatsAppFilters, now: Date = new Date()): Promise<WaEnv> {
  const tenantId = await inTenant(user, (tx) => requireWhatsApp(tx, user, "read"));
  // The figures are about leads and their owners: Opportunities alone opens chats, not these reports.
  if (!usesLeads(user, "read")) throw new WhatsAppError("NOT_ALLOWED");
  const [timeZone, people] = await Promise.all([getTenantTimeZone(tenantId), visiblePeople(user as never)]);
  return { user, tenantId, filters, timeZone, now, people: people ? [...people] : null };
}

/** A query being built: every value is bound, and $1 is always the workspace. */
export class WaSql {
  readonly values: unknown[];

  constructor(readonly env: WaEnv) {
    this.values = [env.tenantId];
  }

  bind = (value: unknown, type = "text") => {
    this.values.push(value);
    return `$${this.values.length}::${type}`;
  };

  /** The chosen dates on a timestamp column, whole days of the workspace's calendar; "true" without dates. */
  period(column: string): string {
    const { from, to } = this.env.filters;
    const day = (value: string, extra: string) => `(((${this.bind(value, "date")})${extra})::timestamp at time zone ${this.bind(this.env.timeZone)})`;
    const parts = [...(from ? [`${column} >= ${day(from, "")}`] : []), ...(to ? [`${column} < ${day(to, " + 1")}`] : [])];
    return parts.length ? `(${parts.join(" and ")})` : "true";
  }

  /** The workspace day a moment falls on, as YYYY-MM-DD. */
  day(column: string): string {
    return `to_char(${column} at time zone ${this.bind(this.env.timeZone)}, 'YYYY-MM-DD')`;
  }

  /** Our number and account, on the chat (alias c). */
  numberConditions(): string[] {
    const { numberId, connectionId } = this.env.filters;
    const parts: string[] = [];
    if (numberId) parts.push(`c."numberId" = ${this.bind(numberId)}`);
    if (connectionId) parts.push(`c."numberId" in (select n.id from public."WhatsAppNumber" n where n."tenantId" = $1 and n."connectionId" = ${this.bind(connectionId)})`);
    return parts;
  }

  /** The filters on the message itself: direction, latest status, template and source. */
  messageConditions(): string[] {
    const { direction, status, templateId, source } = this.env.filters;
    const parts: string[] = [];
    if (direction) parts.push(`m.direction = ${this.bind(direction)}`);
    if (status) parts.push(`m.status = any(${this.bind([...STATUS_GROUPS[status].statuses], "text[]")})`);
    if (templateId) parts.push(`m."templateId" = ${this.bind(templateId)}`);
    if (source) parts.push(`${SOURCE_SQL} = ${this.bind(source)}`);
    return parts;
  }

  /** Whose figures: the people this viewer may see, then the chosen person and team, on `column`. */
  people(column: string = PERSON_SQL): string[] {
    return personConditions(this.env.people, this.env.filters, column, this.bind);
  }

  /** Everything that narrows the messages of a report: the workspace, the dates, the filters and whose they are. */
  messagesWhere(extra: string[] = []): string {
    return [`m."tenantId" = $1`, this.period(`m."occurredAt"`), ...this.numberConditions(), ...this.messageConditions(), ...this.people(), ...extra].join(" and ");
  }

  run<T = Record<string, unknown>>(text: string) {
    return query<T & Record<string, unknown>>(text, this.values) as Promise<T[]>;
  }
}
