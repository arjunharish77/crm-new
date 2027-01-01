import { formatPhonePayload } from "@/lib/phone";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { createHash } from "crypto";
import { z } from "zod";
import type { NewOptions } from "@/lib/field-rules";
import { MOST_NAME, MOST_TITLE, MOST_WORDS } from "@/lib/record-input";
import { filterVisibleLeadIds, stripPhoneParts } from "@/lib/repositories/leads-postgres";
import { leadBody, opportunityBody } from "@/lib/server/capture/answer";
import { runCapture } from "@/lib/server/capture/capture";
import type { ApiFlagIntake } from "@/lib/server/contact-flag-intake";
const optionalText = z.string().trim().max(500).nullable().optional();
// INT-14: a wrong email or a text that is too long doesn't refuse the lead. What can't be kept goes on its timeline and
// into `warnings` of the answer (lib/record-input.ts, tidySentLead).
const sentText = (what:string) => z.string().trim().max(2000).describe(what), SHORTENED = (most:number) => `Longer than ${most} characters is shortened, with a warning in the answer.`;
// Custom field values by field key (keys that aren't a custom field of the record are ignored).
const customFieldValues = z.record(z.string().max(100), z.union([z.string().max(10000), z.number().finite(), z.boolean(), z.array(z.string().max(500)).max(100), z.null()])).optional();
// P3 WP-3M: the four do-not-contact flags, optional JSON booleans (null = leave unchanged / false on create).
const contactFlag = (key:string) => z.boolean({error:`${key} must be true or false (omit it, or send null, to leave it unchanged)`}).nullable().optional();
// `status`: the key or the label of one of the workspace's own statuses; any other is refused (LEAD_STATUS_UNKNOWN).
export const apiLeadCreate = z.object({name:z.string().trim().min(1).max(2000).describe(SHORTENED(MOST_NAME)),email:sentText("One email address. What isn't a valid one is left out, with a warning in the answer.").nullable().optional(),phone:optionalText,company:sentText(SHORTENED(MOST_WORDS)).nullable().optional(),source:sentText(SHORTENED(MOST_WORDS)).nullable().optional(),status:z.string().trim().min(1).max(100).optional(),customFields:customFieldValues,doNotEmail:contactFlag("doNotEmail"),doNotCall:contactFlag("doNotCall"),doNotSms:contactFlag("doNotSms"),doNotWhatsapp:contactFlag("doNotWhatsapp")}).strict();
export const apiOpportunityCreate = z.object({title:z.string().trim().min(1).max(MOST_TITLE),leadId:z.string().min(1).max(100),opportunityTypeId:z.string().min(1).max(100),stageId:z.string().min(1).max(100).optional(),amount:z.number().finite().min(0).nullable().optional(),expectedCloseDate:z.iso.date().nullable().optional(),priority:z.enum(["LOW","MEDIUM","HIGH","URGENT"]).optional(),customFields:customFieldValues}).strict();
export const combinedCreate = z.object({lead:apiLeadCreate,opportunity:apiOpportunityCreate.omit({leadId:true})}).strict();
export function validIdempotencyKey(key:string|null) { return key === null || (key.length >= 1 && key.length <= 200 && /^[\x21-\x7e]+$/.test(key)); }
/** A canonical body makes JSON property ordering irrelevant to retry identity. */
function canonical(value:unknown):string { if(Array.isArray(value))return `[${value.map(canonical).join(",")}]`; if(value && typeof value === "object")return `{${Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,v])=>`${JSON.stringify(key)}:${canonical(v)}`).join(",")}}`;return JSON.stringify(value); }
// `options.leadContactFlags` (P3 WP-3M, combined only): the lead's flags, validated and scoped by the caller
// (prepareApiFlagIntake with the key's scope). The results go into `lead.contactFlagResults`. `mayRead`: whether the
// key may be told the fields of a record that was there already (lib/server/capture/answer.ts).
// Both records or neither: an API caller sees the error and sends it again.
export async function createApiRecords(user:{id:string;tenantId:string|null;apiKeyId?:string;newOptions?:NewOptions}, kind:"opportunity"|"combined", input:Record<string,unknown>, key:string|null, options:{leadContactFlags?:ApiFlagIntake;mayRead?:{leads?:boolean;opportunities?:boolean}}={}) {
 if(!user.tenantId)throw new Error("TENANT_REQUIRED");
 const {tenantId} = user, source = `api.v1.${kind}.create`, hash = createHash("sha256").update(canonical(input)).digest("hex");
 const connection = user.apiKeyId ? `API:${user.apiKeyId}` : null, mayReadLead = !!options.mayRead?.leads, mayReadOpportunity = !!options.mayRead?.opportunities;
 const shared = {actor:{...user,tenantId},origin:{way:"API" as const},answerAsSaved:true,...(key ? {once:{source,key,hash}} : {})};
 let output:Record<string,any>;
 if(kind === "combined"){
  const parsed = combinedCreate.parse(input), {opportunityTypeId,...values} = parsed.opportunity;
  const flags = options.leadContactFlags?.ok ? options.leadContactFlags : null;
  const {answer} = await runCapture<Record<string,any>>({...shared,lead:{values:parsed.lead,...(flags?.intake ? {contactFlags:flags.intake} : {})},opportunity:{typeId:opportunityTypeId,values},answer:outcome=>{
   const contactFlagResults = flags?.results() ?? null;
   const lead = leadBody(outcome.lead!,outcome.settings,{connection,mayRead:mayReadLead,extra:contactFlagResults ? {contactFlagResults} : null});
   const opportunity = opportunityBody(outcome.opportunity!,outcome.settings,{connection,mayRead:mayReadOpportunity});
   return {lead,opportunity,duplicateWarnings:[...(lead.duplicateWarnings??[]),...(opportunity.duplicateWarnings??[])]};
  }});
  output = {...answer,lead:stripPhoneParts(answer.lead)};
 }else{
  const {leadId,opportunityTypeId,...values} = apiOpportunityCreate.parse(input);
  if(!(await filterVisibleLeadIds(user as never,[leadId])).has(leadId))throw new Error("INVALID_OPPORTUNITY_REFERENCE");
  output = (await runCapture<Record<string,any>>({...shared,opportunity:{leadId,typeId:opportunityTypeId,values},answer:outcome=>opportunityBody(outcome.opportunity!,outcome.settings,{connection,mayRead:mayReadOpportunity})})).answer;
 }
 return formatPhonePayload(output, "E164", await getTenantPhoneCountry(tenantId)) as Record<string,any>;
}
