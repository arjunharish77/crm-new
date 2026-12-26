import { randomUUID } from "crypto";
import { z } from "zod";
import { jsonbParam, query } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { blanksIn, fillPrompt, hasBrokenBlank, MAX_PROMPT_BLANKS, MAX_PROMPTS, PROMPT_LENGTH, PROMPT_NAME, type WorkspacePrompt, visibleText } from "@/lib/mcp/prompts";
import { createAuditLog } from "@/lib/server/crm";
import { McpSettingsError } from "@/lib/server/mcp/settings";
import { MCP_PROMPTS } from "@/mcp/registry";
import type { McpPrompt } from "@/mcp/types";

// Prompts a workspace admin writes. A prompt is only text a person picks in their AI app: it opens nothing,
// and each tool the AI then uses checks that person's rights as always.

type Admin = { id: string; tenantId: string; roleId?: string | null };

const builtIn = new Set(MCP_PROMPTS.map((prompt) => prompt.name));

const LIST_SQL = `select p.id, p."name", p."title", p."description", p."text", p."inputs", p."isActive", p."updatedAt", u.name as "updatedByName"
  from "McpPrompt" p left join "User" u on u.id = coalesce(p."updatedBy", p."createdBy") and u."tenantId" = p."tenantId"
 where p."tenantId" = $1`;

const toPrompt = (row: any): WorkspacePrompt => ({
  id: row.id, name: row.name, title: row.title, description: row.description, text: row.text, inputs: row.inputs, isActive: row.isActive,
  updatedAt: new Date(row.updatedAt).toISOString(), updatedBy: row.updatedByName ?? null,
});

export async function listWorkspacePrompts(tenantId: string) {
  return (await query<any>(`${LIST_SQL} order by lower(p."title"), p.id limit ${MAX_PROMPTS}`, [tenantId])).map(toPrompt);
}

/** The ones people see in their AI app, in the shape of the built-in ones. If a built-in one ever takes a name, it wins. */
export async function offeredWorkspacePrompts(tenantId: string): Promise<McpPrompt[]> {
  return (await listWorkspacePrompts(tenantId)).filter((prompt) => prompt.isActive && !builtIn.has(prompt.name)).map((prompt) => ({
    name: prompt.name, title: prompt.title, description: prompt.description, callers: ["PERSON"], tools: [], inputs: prompt.inputs,
    text: (given) => fillPrompt(prompt.text, given),
  }));
}

const typed = (max: number) => z.string().max(max * 2).transform((value) => visibleText(value)).pipe(z.string().min(1).max(max));
const promptInput = z.strictObject({
  name: z.string().regex(PROMPT_NAME),
  title: typed(PROMPT_LENGTH.title), description: typed(PROMPT_LENGTH.description), text: typed(PROMPT_LENGTH.text),
  inputs: z.array(z.strictObject({ name: z.string().max(30), description: typed(PROMPT_LENGTH.blank), required: z.boolean() })).max(MAX_PROMPT_BLANKS),
  isActive: z.boolean(),
});
const PROBLEMS: Record<string, string> = {
  name: "The name needs 3 to 40 small letters, digits or _, and starts with a letter.",
  title: `Give the prompt a title of up to ${PROMPT_LENGTH.title} letters.`,
  description: `Say what the prompt is for, in up to ${PROMPT_LENGTH.description} letters.`,
  text: `Write the text, up to ${PROMPT_LENGTH.text.toLocaleString("en-IN")} letters.`,
  inputs: `Describe each blank in up to ${PROMPT_LENGTH.blank} letters. A prompt can have ${MAX_PROMPT_BLANKS} blanks.`,
};

function readPrompt(body: unknown) {
  const parsed = promptInput.safeParse(body);
  if (!parsed.success) throw new McpSettingsError(PROBLEMS[String(parsed.error.issues[0]?.path[0] ?? "")] ?? "The prompt couldn't be read. Try again.");
  const prompt = parsed.data;
  if (builtIn.has(prompt.name)) throw new McpSettingsError("A built-in prompt has this name. Choose a different one.");
  if (hasBrokenBlank(prompt.text)) throw new McpSettingsError("Write a blank like {{lead}}: small letters, digits and _ between double brackets.");
  const blanks = blanksIn(prompt.text);
  if (blanks.length !== prompt.inputs.length || !blanks.every((name) => prompt.inputs.some((input) => input.name === name))) {
    throw new McpSettingsError(blanks.length > MAX_PROMPT_BLANKS ? PROBLEMS.inputs! : "Every blank in the text needs a description, and nothing else does.");
  }
  // In the order of the text, which is the order the person is asked in.
  return { ...prompt, inputs: blanks.map((name) => prompt.inputs.find((input) => input.name === name)!) };
}

const forAudit = ({ id: _id, updatedAt: _at, updatedBy: _by, ...rest }: WorkspacePrompt) => rest;
const GONE = "This prompt isn't there any more.";

async function saving<T>(run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: string })?.code === "23505") throw new McpSettingsError("Another prompt has this name. Choose a different one.");
    throw error;
  }
}

export async function createPrompt(admin: Admin, body: unknown): Promise<WorkspacePrompt> {
  const { tenantId } = admin;
  const prompt = readPrompt(body);
  const id = randomUUID();
  return saving(() => withTransaction(admin, async (tx) => {
    await tx.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`mcp-prompts:${tenantId}`]);
    if ((await tx.query<{ n: number }>(`select count(*)::int as n from "McpPrompt" where "tenantId" = $1`, [tenantId])).rows[0]!.n >= MAX_PROMPTS) throw new McpSettingsError(`A workspace can have ${MAX_PROMPTS} prompts. Change or delete one first.`);
    await tx.query(
      `insert into "McpPrompt" (id, "tenantId", "name", "title", "description", "text", "inputs", "isActive", "createdBy") values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)`,
      [id, tenantId, prompt.name, prompt.title, prompt.description, prompt.text, jsonbParam(prompt.inputs), prompt.isActive, admin.id]);
    const made = toPrompt((await tx.query(`${LIST_SQL} and p.id = $2`, [tenantId, id])).rows[0]);
    await createAuditLog(admin as any, "CREATE", "MCP_PROMPT", id, null, forAudit(made), null, tx as any);
    return made;
  }));
}

/** `body`: the whole form. */
export async function updatePrompt(admin: Admin, id: string, body: unknown) {
  const prompt = readPrompt(body);
  return change(admin, id, `"name" = $4, "title" = $5, "description" = $6, "text" = $7, "inputs" = $8::jsonb, "isActive" = $9`,
    [prompt.name, prompt.title, prompt.description, prompt.text, jsonbParam(prompt.inputs), prompt.isActive]);
}

/** Off: gone from everyone's AI app the next time it asks for the list. */
export const switchPrompt = (admin: Admin, id: string, isActive: boolean) => change(admin, id, `"isActive" = $4`, [isActive]);

async function change(admin: Admin, id: string, set: string, values: unknown[]): Promise<WorkspacePrompt> {
  const { tenantId } = admin;
  return saving(() => withTransaction(admin, async (tx) => {
    if (!(await tx.query(`select id from "McpPrompt" where "tenantId" = $1 and id = $2 for update`, [tenantId, id])).rows[0]) throw new McpSettingsError(GONE);
    const was = toPrompt((await tx.query(`${LIST_SQL} and p.id = $2`, [tenantId, id])).rows[0]);
    await tx.query(`update "McpPrompt" set ${set}, "updatedBy" = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, id, admin.id, ...values]);
    const now = toPrompt((await tx.query(`${LIST_SQL} and p.id = $2`, [tenantId, id])).rows[0]);
    await createAuditLog(admin as any, "UPDATE", "MCP_PROMPT", id, forAudit(was), forAudit(now), null, tx as any);
    return now;
  }));
}

export async function deletePrompt(admin: Admin, id: string) {
  const { tenantId } = admin;
  await withTransaction(admin, async (tx) => {
    const row = (await tx.query(`${LIST_SQL} and p.id = $2`, [tenantId, id])).rows[0];
    const gone = row && await tx.query(`delete from "McpPrompt" where "tenantId" = $1 and id = $2 returning id`, [tenantId, id]);
    if (!gone?.rows[0]) throw new McpSettingsError(GONE);
    await createAuditLog(admin as any, "DELETE", "MCP_PROMPT", id, forAudit(toPrompt(row)), null, null, tx as any);
  });
}
