import { redactForLog } from "@/lib/log-redaction";
import { formatPhonePayload } from "@/lib/phone";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { createHash, randomUUID } from "crypto";
import { z } from "zod";
import { withTransaction } from "@/lib/db/transaction";
import { createLeadForTenant, stripPhoneParts } from "@/lib/repositories/leads-postgres";
import { createOpportunityForTenant } from "@/lib/repositories/opportunities-postgres";
import type { CreateUnitOfWork } from "@/lib/repositories/create-unit-of-work";
import type { ApiFlagIntake } from "@/lib/server/contact-flag-intake";
const optionalText = z.string().trim().max(500).nullable().optional();
// Custom field values by field key (keys that aren't a custom field of the record are ignored).
const customFieldValues = z.record(z.string().max(100), z.union([z.string().max(10000), z.number().finite(), z.boolean(), z.array(z.string().max(500)).max(100), z.null()])).optional();
// P3 WP-3M: the four do-not-contact flags, optional JSON booleans (null = leave unchanged / false on create).
const contactFlag = (key:string) => z.boolean({error:`${key} must be true or false (omit it, or send null, to leave it unchanged)`}).nullable().optional();
// `status`: the key or the label of one of the workspace's own statuses; createLeadForTenant refuses any other (LEAD_STATUS_UNKNOWN).
export const apiLeadCreate = z.object({name:z.string().trim().min(1).max(250),email:z.union([z.email(),z.literal("")]).nullable().optional(),phone:optionalText,company:optionalText,source:optionalText,status:z.string().trim().min(1).max(100).optional(),customFields:customFieldValues,doNotEmail:contactFlag("doNotEmail"),doNotCall:contactFlag("doNotCall"),doNotSms:contactFlag("doNotSms"),doNotWhatsapp:contactFlag("doNotWhatsapp")}).strict();
export const apiOpportunityCreate = z.object({title:z.string().trim().min(1).max(250),leadId:z.string().min(1).max(100),opportunityTypeId:z.string().min(1).max(100),stageId:z.string().min(1).max(100).optional(),amount:z.number().finite().min(0).nullable().optional(),expectedCloseDate:z.iso.date().nullable().optional(),priority:z.enum(["LOW","MEDIUM","HIGH","URGENT"]).optional(),customFields:customFieldValues}).strict();
export const combinedCreate = z.object({lead:apiLeadCreate,opportunity:apiOpportunityCreate.omit({leadId:true})}).strict();
export function validIdempotencyKey(key:string|null) { return key === null || (key.length >= 1 && key.length <= 200 && /^[\x21-\x7e]+$/.test(key)); }
/** A canonical body makes JSON property ordering irrelevant to retry identity. */
function canonical(value:unknown):string { if(Array.isArray(value))return `[${value.map(canonical).join(",")}]`; if(value && typeof value === "object")return `{${Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,v])=>`${JSON.stringify(key)}:${canonical(v)}`).join(",")}}`;return JSON.stringify(value); }
// `options.leadContactFlags` (P3 WP-3M, combined only): the lead's flags, validated and scoped by the caller
// (prepareApiFlagIntake with the key's scope). The results go into `lead.contactFlagResults`.
export async function createApiRecords(user:{id:string;tenantId:string|null;apiKeyId?:string}, kind:"opportunity"|"combined", input:Record<string,unknown>, key:string|null, options:{leadContactFlags?:ApiFlagIntake}={}) {
 if(!user.tenantId)throw new Error("TENANT_REQUIRED");
 const source = `api.v1.${kind}.create`;
 const hash = createHash("sha256").update(canonical(input)).digest("hex");
 const afterCommit:CreateUnitOfWork["afterCommit"] = [];
 const result = await withTransaction(user, async tx => {
  if(key){
   await tx.query("select pg_advisory_xact_lock(hashtextextended($1,0))",[`${user.tenantId}:${source}:${key}`]);
   const existing=(await tx.query('select "requestHash","responseSnapshot" from "RequestIdempotencyKey" where "tenantId"=$1 and source=$2 and "idempotencyKey"=$3',[user.tenantId,source,key])).rows[0];
   if(existing){if(existing.requestHash!==hash)throw new Error("IDEMPOTENCY_KEY_CONFLICT");return existing.responseSnapshot;}
  }
  const unit = {tx,afterCommit};
  let response;
  if(kind === "combined"){
   const parsed = combinedCreate.parse(input);
   const flags = options.leadContactFlags?.ok ? options.leadContactFlags : null;
   const created=await createLeadForTenant(user,parsed.lead,null,unit,flags?.intake ? {contactFlags:flags.intake} : {});
   const contactFlagResults = flags?.results() ?? null;
   const lead = contactFlagResults ? { ...created, contactFlagResults } : created;
   const opportunity=await createOpportunityForTenant(user,{...parsed.opportunity,leadId:lead.id},unit);
   response={lead,opportunity,duplicateWarnings:[...(lead.duplicateWarnings??[]),...(opportunity.duplicateWarnings??[])]};
  }else{ response=await createOpportunityForTenant(user,apiOpportunityCreate.parse(input),unit); }
  if(key)await tx.query(`insert into "RequestIdempotencyKey" (id,"tenantId",source,"idempotencyKey","requestHash","entityType","entityId","responseSnapshot","createdAt") values ($1,$2,$3,$4,$5,$6,$7,$8,now())`,[randomUUID(),user.tenantId,source,key,hash,kind === "combined" ? "LEAD" : "OPPORTUNITY",kind === "combined" ? response.lead.id : response.id,response]);
  return response;
 });
 // Durable webhook events committed with the records. Secondary processing must never
 // make a committed create appear to fail, which could cause unsafe client retries.
 for(const hook of afterCommit)await hook().catch(error=>console.error("Post-create processing failed",redactForLog(error)));
 const output = kind === "combined" ? { ...result, lead: stripPhoneParts(result.lead) } : result;
 return formatPhonePayload(output, "E164", await getTenantPhoneCountry(user.tenantId));
}
