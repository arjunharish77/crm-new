import { randomUUID } from "crypto";
import { query, queryOne } from "@/lib/db/query";
import type { RequestState, RequestView } from "@/lib/mcp/request-view";
import { getActingUserById } from "@/lib/server/acting-user";
import { reportError } from "@/lib/server/error-reporting";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { accountRefusal, personOfConnection, type McpCaller } from "@/lib/server/mcp/access";
import { callerOfAgent } from "@/lib/server/mcp/agents";
import { logMcpActivity, type McpOutcome } from "@/lib/server/mcp/activity";
import { explain } from "@/lib/server/mcp/explain";
import { McpRefusedError } from "@/lib/server/mcp/refused";
import { payloadHashOf, requestFor, sha256, STATE_SQL, type RequestRow } from "@/lib/server/mcp/request-store";
import { mayUseTool, moduleTest, within } from "@/lib/server/mcp/run-tool";
import { findTool } from "@/mcp/registry";
import type { McpTool } from "@/mcp/types";

// What the person does with an AI request, inside the CRM (decision 6). Nothing here can be reached by an AI
// app. What runs is the saved content; every right is read again; and Confirm only counts for exactly what
// was on the screen: the page sends back the fingerprint of what it showed.

export type Person = { id: string; tenantId: string };
export type RequestProblem = "NOT_FOUND" | "DECIDED" | "CHANGED" | "BLOCKED";

export class McpRequestError extends Error {
  constructor(readonly problem: RequestProblem, message: string) {
    super(message);
  }
}

type SensitiveTool = Extract<McpTool, { level: "sensitive" }>;
const GONE = "This request isn't available.";

export type RequestListItem = {
  id: string; title: string; from: string; isAgent: boolean; state: RequestState; records: number; createdAt: string; expiresAt: string; decidedAt: string | null; result: string | null;
};
export type OpenedRequest = RequestListItem & { view: RequestView | null; shown: string | null; blocked: string | null };

const LIST_SQL = `select r.id, r."tool", r."agentId", ${STATE_SQL} as "state", jsonb_array_length(r."recordIds") as "records", r."createdAt", r."expiresAt", r."decidedAt", r."result",
    coalesce(g."name", a."name", 'An AI app') as "from"
  from "McpActionRequest" r
  left join "McpAgent" g on g.id = r."agentId" and g."tenantId" = r."tenantId"
  left join "McpConnection" c on c.id = r."connectionId" and c."tenantId" = r."tenantId" left join "McpApp" a on a.id = c."appId"
 where r."tenantId" = $1 and r."confirmerUserId" = $2`;

const listItem = (row: any): RequestListItem => ({
  id: row.id, title: findTool(row.tool)?.title ?? "An action that is no longer offered", from: row.from, isAgent: !!row.agentId, state: row.state, records: Number(row.records),
  createdAt: new Date(row.createdAt).toISOString(), expiresAt: new Date(row.expiresAt).toISOString(), decidedAt: row.decidedAt ? new Date(row.decidedAt).toISOString() : null, result: row.result?.message ?? null,
});

const PAGE = 50;
/** This person's requests: the waiting ones, or everything else newest first. */
export async function listRequests(person: Person, show: "WAITING" | "DECIDED", page = 1) {
  const rows = await query<any>(
    `select * from (${LIST_SQL}) q where (q."state" = 'WAITING') = $3 order by ${show === "WAITING" ? `q."expiresAt"` : `coalesce(q."decidedAt", q."createdAt") desc`}, q.id limit ${PAGE + 1} offset $4`,
    [person.tenantId, person.id, show === "WAITING", (Math.max(1, Math.min(1000, Math.trunc(page) || 1)) - 1) * PAGE]);
  return { requests: rows.slice(0, PAGE).map(listItem), hasMore: rows.length > PAGE };
}

export async function countWaitingRequests(person: Person) {
  const row = await queryOne<{ count: number }>(`select count(*)::int as count from "McpActionRequest" where "tenantId" = $1 and "confirmerUserId" = $2 and "state" = 'WAITING' and "expiresAt" > now()`, [person.tenantId, person.id]);
  return row?.count ?? 0;
}

export async function hasRequests(person: Person) {
  return !!(await queryOne(`select 1 as found from "McpActionRequest" where "tenantId" = $1 and "confirmerUserId" = $2 limit 1`, [person.tenantId, person.id]));
}

/** Who the request runs as, with every switch and right as it is now. Throws McpRefusedError. */
async function callerOf(person: Person, row: RequestRow): Promise<McpCaller> {
  const caller = row.agentId ? await callerOfAgent(row.tenantId, row.agentId) : row.connectionId ? await personOfConnection(row.tenantId, row.connectionId) : null;
  // The same account as when it was asked for: an agent moved to someone else's records starts anew. And the
  // person looking still has to be the one who confirms for it.
  if (!caller || caller.user.id !== row.userId || caller.confirmerUserId !== person.id) throw new McpRefusedError("SIGN_IN");
  return caller;
}

async function viewerOf(person: Person, caller: McpCaller): Promise<McpCaller["user"]> {
  // An agent works under a person's id with rights of its own: the one who looks always has their own rights.
  if (caller.kind === "PERSON") return caller.user;
  const user = await getActingUserById(person.id);
  if (!user || accountRefusal(user, person.tenantId)) throw new McpRefusedError("NOT_FOR_YOU");
  return { ...user, tenantId: person.tenantId, changeSource: caller.user.changeSource };
}

type Ready = { caller: McpCaller; tool: SensitiveTool; view: RequestView; shown: string };

const ACCESS_GONE = "This can't be confirmed any more: AI app access, the connection or the rights it needs were taken away.";

/** Everything that has to be true before Confirm, checked when the request is opened and again when it is confirmed. */
async function look(person: Person, row: RequestRow): Promise<Ready> {
  let caller: McpCaller;
  try {
    caller = await callerOf(person, row);
  } catch (error) {
    if (error instanceof McpRefusedError) throw new McpRequestError("BLOCKED", error.reason === "STOPPED" ? "AI apps are paused in the CRM for now. Try again later." : ACCESS_GONE);
    throw error;
  }
  return within(caller, async () => {
    const tool = findTool(row.tool);
    if (!tool || tool.level !== "sensitive" || !mayUseTool(caller, tool, await moduleTest(caller))) throw new McpRequestError("BLOCKED", ACCESS_GONE);
    // The saved content is what was prepared, or it doesn't run.
    if (payloadHashOf(row.tool, row.payload) !== row.payloadHash) throw new McpRequestError("BLOCKED", "This request was altered after it was made, so it can't be confirmed.");
    try {
      const view = await tool.request.preview({ viewer: await viewerOf(person, caller), actor: caller.user }, row.payload);
      return { caller, tool, view, shown: sha256({ payload: row.payloadHash, view: { ...view, facts: view.facts.filter((fact) => !fact.live) } }) };
    } catch (error) {
      const known = explain(error);
      if (known) throw new McpRequestError("BLOCKED", known.outcome === "NOT_FOUND" ? "The record isn't there any more, or you can't open it." : known.text);
      throw error;
    }
  });
}

/** Opens one request. A decided one shows what came of it, without its content. */
export async function openRequest(person: Person, id: string): Promise<OpenedRequest> {
  const row = await requestFor(person, id);
  const item = row && (await query<any>(`${LIST_SQL} and r.id = $3`, [person.tenantId, person.id, id]))[0];
  if (!row || !item) throw new McpRequestError("NOT_FOUND", GONE);
  const base = listItem(item);
  if (row.state !== "WAITING") return { ...base, view: null, shown: null, blocked: null };
  try {
    const { view, shown } = await look(person, row);
    return { ...base, view, shown, blocked: view.blocked };
  } catch (error) {
    if (error instanceof McpRequestError && error.problem === "BLOCKED") return { ...base, view: null, shown: null, blocked: error.message };
    throw error;
  }
}

const logCaller = (row: RequestRow, caller?: McpCaller) => caller ?? { tenantId: row.tenantId, agentId: row.agentId, connectionId: row.connectionId, appId: null, user: { id: row.userId } };
const logDecision = (row: RequestRow, decision: "confirmed" | "rejected", outcome: McpOutcome, caller?: McpCaller) =>
  logMcpActivity(logCaller(row, caller), { tool: row.tool, level: "SENSITIVE", outcome, asked: { decision }, choices: ["decision"], recordType: row.recordType, recordIds: row.recordIds });

/** Confirm. Runs once, whatever is pressed twice, and only for what the person was shown. */
export async function confirmRequest(person: Person, id: string, shown: unknown): Promise<{ state: "DONE" | "FAILED"; message: string }> {
  const row = await requestFor(person, id);
  if (!row) throw new McpRequestError("NOT_FOUND", GONE);
  if (row.state !== "WAITING") throw new McpRequestError("DECIDED", decidedText(row.state));
  const ready = await look(person, row);
  if (ready.view.blocked) throw new McpRequestError("BLOCKED", ready.view.blocked);
  if (shown !== ready.shown) throw new McpRequestError("CHANGED", "Something changed since you opened this. Look at it again, then confirm.");

  return within(ready.caller, async () => {
    // The one moment that decides: of two clicks, or a click and the expiry, only one gets the row.
    const mine = await queryOne(
      `update "McpActionRequest" set "state" = 'RUNNING', "decidedBy" = $3, "decidedAt" = now() where "tenantId" = $1 and id = $2 and "confirmerUserId" = $3 and "state" = 'WAITING' and "expiresAt" > now() and "payloadHash" = $4 returning id`,
      [row.tenantId, row.id, person.id, row.payloadHash]);
    if (!mine) throw new McpRequestError("DECIDED", decidedText("RUNNING"));
    const finish = async (state: "DONE" | "FAILED", message: string, outcome: McpOutcome) => {
      await query(`update "McpActionRequest" set "state" = $3, "result" = $4::jsonb where "tenantId" = $1 and id = $2 and "state" = 'RUNNING'`, [row.tenantId, row.id, state, JSON.stringify({ message })]);
      await logDecision(row, "confirmed", outcome, ready.caller);
      return { state, message };
    };
    let message: string;
    try {
      message = (await ready.tool.request.confirm({ actor: ready.caller.user, requestId: row.id }, row.payload)).message;
    } catch (error) {
      const known = explain(error);
      if (known) return finish("FAILED", known.text, known.outcome);
      const reference = randomUUID().slice(0, 8);
      logEvent("error", "MCP request failed", { tool: row.tool, reference, ...errorDetail(error) });
      reportError(error, { tool: row.tool, reference } as any);
      return finish("FAILED", `The CRM couldn't finish this. Part of it may have been done: check the record before you ask again. Reference: ${reference}.`, "ERROR");
    }
    return finish("DONE", message, "OK");
  });
}

/** Reject. Always possible, also when the access behind the request is gone. */
export async function rejectRequest(person: Person, id: string) {
  const row = await requestFor(person, id);
  if (!row) throw new McpRequestError("NOT_FOUND", GONE);
  const done = await queryOne(`update "McpActionRequest" set "state" = 'REJECTED', "decidedBy" = $3, "decidedAt" = now() where "tenantId" = $1 and id = $2 and "confirmerUserId" = $3 and "state" = 'WAITING' and "expiresAt" > now() returning id`, [person.tenantId, id, person.id]);
  if (!done) throw new McpRequestError("DECIDED", decidedText(row.state));
  await logDecision(row, "rejected", "REFUSED");
}

const decidedText = (state: RequestState) => (state === "EXPIRED" ? "This request has expired. Ask the AI app again if you still want it." : "This request was already decided.");
