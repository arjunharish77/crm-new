import { emailAddress } from "@/lib/email-address";
import { codeQuestions, readCodeCheck } from "@/lib/forms/code-check";
import { splitFormPayloadByModule } from "@/lib/forms/form-answers";
import type { FormLayout } from "@/lib/forms/form-schema";
import { queryOne } from "@/lib/db/query";
import { tenantPhoneColumns } from "@/lib/server/phone";
import type { Proof } from "@/lib/server/visitor-codes/engine";
import { entryCodes, provenEntry, sendEntryCode, waysFor, type EntryCodes, type GivenCode, type Typed } from "@/lib/server/visitor-codes/entry";
import { sendVisitorCodeMail } from "@/lib/server/visitor-codes/mail";

// The code on a public form: which of its questions it proves, and the answers with exactly the proven address in them.
// The rest is shared with the enquiry of a portal (visitor-codes/entry.ts).

type PublicForm = { id: string; name: string; config: Record<string, unknown> };
const placeOf = (tenantId: string, form: PublicForm) => ({ kind: "FORM" as const, tenantId, id: form.id });

export function codesOfForm(tenantId: string, form: PublicForm): Promise<EntryCodes> {
  const { email, phone } = codeQuestions({ ...form.config, fields: Array.isArray(form.config?.fields) ? form.config.fields : [] } as FormLayout);
  return entryCodes(tenantId, readCodeCheck(form.config?.codeCheck), { email: email?.id ?? null, phone: phone?.id ?? null });
}

const words = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
/** As writeFormSubmission reads them. */
const emailOf = (lead: Record<string, unknown>) => words(lead.email) ?? words(lead.Email), phoneOf = (lead: Record<string, unknown>) => words(lead.phone ?? lead.Phone);
async function typedIn(tenantId: string, form: PublicForm, answers: Record<string, unknown>): Promise<Typed> {
  const { lead } = splitFormPayloadByModule(form, answers), phone = phoneOf(lead);
  return { email: emailAddress(emailOf(lead))?.toLowerCase() ?? null, phone: phone ? (await tenantPhoneColumns(tenantId, phone).catch(() => ({ phone: null }))).phone : null };
}
export const waysForForm = async (tenantId: string, form: PublicForm, codes: EntryCodes, answers: Record<string, unknown>) => waysFor(tenantId, codes, await typedIn(tenantId, form, answers));

export async function sendFormCode(tenantId: string, form: PublicForm, codes: EntryCodes, input: { way: unknown; answers: Record<string, unknown>; connection: string }): Promise<string> {
  return sendEntryCode(placeOf(tenantId, form), codes, { way: input.way, connection: input.connection, typed: await typedIn(tenantId, form, input.answers) }, {
    email: async (id, to, code) => {
      const workspace = (await queryOne<{ name: string }>(`select name from "Tenant" where id = $1`, [tenantId]))?.name ?? form.name;
      return sendVisitorCodeMail({ tenantId, workspace, source: { kind: "WEB_FORM", id: form.id, label: form.name }, sourceId: form.id, id, to, code, log: "visitor" });
    },
  });
}

/** What the visitor proved, and the answers with that in them: the same address in another writing, like with capital letters, gives way to it. */
export async function provenAnswers(tenantId: string, form: PublicForm, answers: Record<string, unknown>, given: GivenCode): Promise<{ proof: Proof; answers: Record<string, unknown> }> {
  const proof = await provenEntry(placeOf(tenantId, form), given, await typedIn(tenantId, form, answers)), { lead } = splitFormPayloadByModule(form, answers), typed = proof.channel === "EMAIL" ? emailOf(lead) : phoneOf(lead);
  return { proof, answers: Object.fromEntries(Object.entries(answers).map(([name, value]) => [name, typeof value === "string" && value.trim() === typed ? proof.destination : value])) };
}
