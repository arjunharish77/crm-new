// Generated fixture only. Never prints credentials or calls a provider (no provider is configured
// for the messages this probe queues; the worker records a local failure instead of sending).
// B16: campaign save — exact tenant on a supplied campaign ID, tenant/channel ownership of the
//      referenced provider/sender/template, one transaction for campaign + steps; queue-time
//      ownership of a supplied provider/sender.
// B17: system-originated messages (case survey, worker final-failure fallback, inbound case
//      auto-acknowledgement) — queued with no fake user id, atomically with their own markers.
// Every expectation is an observation: the expanded audit reports unmet ones as findings; the
// default (strict) harness fails on any of them.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { runWithTenantContext } from "../../src/lib/db/tenant-context";
import { upsertMarketingCampaignForTenant } from "../../src/lib/server/marketing-communications";
import { processCommunicationOutbox, queueCommunicationForTenant } from "../../src/lib/server/communications";
import { dispatchCaseSurveys } from "../../src/lib/repositories/case-survey-postgres";
import { captureInboundCaseMessage } from "../../src/lib/repositories/case-inbound-postgres";

type Subject = { id: string; tenantId: string };
type Input = { target: Client; runtimeRole: string; a: Subject; b: Subject };
type Outcome<T> = { ok: true; value: T } | { ok: false; error: string };

async function outcome<T>(work: () => Promise<T>): Promise<Outcome<T>> {
  try { return { ok: true, value: await work() }; } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
}
const describe = (result: Outcome<unknown>) => (result.ok ? "success" : `error ${result.error.slice(0, 120)}`);

export async function auditCommunicationProducers({ target, runtimeRole, a, b }: Input, strict = false) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query("select current_database() db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  const flag = process.env.ENFORCE_TENANT_RLS;
  const marker = `Generated B16 ${randomUUID()}`;
  const issues: Record<"B16" | "B17", string[]> = { B16: [], B17: [] };
  const created = { campaigns: [] as string[], senders: [] as string[], providers: [] as string[], templates: [] as string[], cases: [] as string[], caseSetup: [] as Array<[string, string]>, inbound: [] as string[], macros: [] as string[] };
  const one = async (sql: string, args: unknown[] = []) => (await target.query(sql, args)).rows[0];
  const scoped = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: a.tenantId, userId: a.id, roleId: null }, work);
  const actorRole = (await one('select "roleId" from "User" where id=$1', [a.id])).roleId;
  const oldPermissions = (await one('select permissions from "Role" where id=$1', [actorRole])).permissions;
  const user = { ...a };
  // Queued messages reserve the monthly allowance; restore the counters so later checks start clean.
  const savedCounters = (await target.query('select * from "TenantUsageCounter" where "tenantId"=any($1)', [[a.tenantId, b.tenantId]])).rows;

  const insertSender = async (tenant: Subject, channel: string, address: string) => {
    const id = randomUUID(); created.senders.push(id);
    await target.query(`insert into "SenderIdentity" (id,"tenantId",channel,name,address,"updatedAt") values ($1,$2,$3,'Generated B16',$4,now())`, [id, tenant.tenantId, channel, address]);
    return id;
  };
  const insertProvider = async (tenant: Subject, channel: string) => {
    const id = randomUUID(); created.providers.push(id);
    await target.query(`insert into "CommunicationProviderConfig" (id,"tenantId",channel,"providerType",name,"isActive","updatedAt") values ($1,$2,$3,'GENERIC_HTTP','Generated B16',false,now())`, [id, tenant.tenantId, channel]);
    return id;
  };
  const insertTemplate = async (tenant: Subject, channel: string) => {
    const id = randomUUID(); created.templates.push(id);
    await target.query(`insert into "CommunicationTemplate" (id,"tenantId",channel,name,body,"approvalStatus","updatedAt") values ($1,$2,$3,$4,'Hello','APPROVED',now())`, [id, tenant.tenantId, channel, `${marker} ${id}`]);
    return id;
  };
  const campaignRow = (id: string) => one('select "tenantId",name,body,status,"senderIdentityId","providerConfigId","templateId" from "MarketingCampaign" where id=$1', [id]);
  const stepCount = async (campaignId: string, tenantId?: string) => Number((await one(`select count(*) n from "MarketingCampaignStep" where "campaignId"=$1 ${tenantId ? 'and "tenantId"=$2' : ""}`, tenantId ? [campaignId, tenantId] : [campaignId])).n);

  try {
    // Fixture-only CRM test permissions (not future communications-service grants).
    const grant = async (privileges: string, tables: string[]) => {
      for (const table of tables) if ((await one("select to_regclass($1) t", [`public."${table}"`])).t) await target.query(`grant ${privileges} on "${table}" to "${runtimeRole}"`);
    };
    await grant("select,insert,update,delete", ["MarketingCampaign", "MarketingCampaignStep", "MarketingCampaignRecipient", "CommunicationOutbox", "CommunicationDeliveryEvent", "AuditLog", "CaseSurveyResponse", "CaseInboundMessage", "Case", "CaseComment", "Activity", "CaseAssignmentLog", "FileObject"]);
    await grant("select", ["SenderIdentity", "CommunicationProviderConfig", "CommunicationTemplate", "CommunicationSuppression", "CommunicationConsent", "TenantModuleEntitlement", "TenantConfig", "Case", "CaseType", "CaseStatus", "CasePriority", "CaseQueue", "CaseInboundAddress", "CaseMacro", "CaseSlaPolicy", "CaseQueue", "CaseQueueMember", "Lead", "User", "Role", "Tenant", "TenantFeature", "PlatformModule"]);
    await target.query(`update "Role" set permissions='{"modules":{"admin":"full"}}' where id=$1`, [actorRole]);
    const ownEmailSender = await insertSender(a, "EMAIL", `own-${randomUUID().slice(0, 8)}@a.invalid`);
    const ownWhatsappSender = await insertSender(a, "WHATSAPP", "+919876500001");
    const ownEmailProvider = await insertProvider(a, "EMAIL");
    const foreignSender = await insertSender(b, "EMAIL", `foreign-${randomUUID().slice(0, 8)}@b.invalid`);
    const foreignProvider = await insertProvider(b, "EMAIL");
    const foreignTemplate = await insertTemplate(b, "EMAIL");

    for (const enforcement of ["false", "true"]) {
      process.env.ENFORCE_TENANT_RLS = enforcement;
      const mode = enforcement === "true" ? "restricted" : "legacy";

      // B16-1: a supplied foreign campaign ID must not reach the other tenant's row, even a started one.
      const foreignCampaign = randomUUID(); created.campaigns.push(foreignCampaign);
      await target.query(`insert into "MarketingCampaign" (id,"tenantId",name,channel,body,status,"createdBy","createdAt","updatedAt") values ($1,$2,$3,'EMAIL','B original','RUNNING',$4,now(),now())`, [foreignCampaign, b.tenantId, `${marker} foreign ${mode}`, b.id]);
      const foreignBefore = JSON.stringify(await campaignRow(foreignCampaign));
      const forged = await outcome(() => scoped(() => upsertMarketingCampaignForTenant(user, { id: foreignCampaign, name: "forged", channel: "EMAIL", body: "forged", campaignType: "DRIP", steps: [{ stepOrder: 1, delayMinutes: 0, body: "forged step" }] } as never)));
      if (JSON.stringify(await campaignRow(foreignCampaign)) !== foreignBefore) issues.B16.push(`${mode}: saving a campaign with another workspace's campaign ID overwrote that (running) campaign.`);
      if (await stepCount(foreignCampaign)) issues.B16.push(`${mode}: the forged save attached ${await stepCount(foreignCampaign)} step row(s) to the other workspace's campaign.`);
      if (forged.ok || forged.error !== "MARKETING_CAMPAIGN_NOT_FOUND") issues.B16.push(`${mode}: forged campaign ID returned ${describe(forged)} instead of MARKETING_CAMPAIGN_NOT_FOUND.`);

      // B16-2: referenced provider/sender/template must belong to this workspace and channel.
      for (const [label, reference, expected] of [
        ["foreign sender", { senderIdentityId: foreignSender }, "SENDER_IDENTITY_NOT_FOUND"],
        ["sender on another channel", { senderIdentityId: ownWhatsappSender }, "SENDER_IDENTITY_NOT_FOUND"],
        ["foreign provider", { providerConfigId: foreignProvider }, "COMMUNICATION_PROVIDER_NOT_FOUND"],
        ["foreign template", { templateId: foreignTemplate }, "COMMUNICATION_TEMPLATE_NOT_FOUND"],
      ] as const) {
        const result = await outcome(() => scoped(() => upsertMarketingCampaignForTenant(user, { name: `${marker} ${mode} ${label}`, channel: "EMAIL", body: "Hello", ...reference } as never)));
        if (result.ok) created.campaigns.push((result.value as { id: string }).id);
        if (result.ok || result.error !== expected) issues.B16.push(`${mode}: campaign with a ${label} returned ${describe(result)} instead of ${expected}.`);
      }

      // B16-3: a valid save works; a failing step write rolls back the whole update.
      const valid = await outcome(() => scoped(() => upsertMarketingCampaignForTenant(user, {
        name: `${marker} ${mode} valid`, channel: "EMAIL", body: "Original body", campaignType: "DRIP",
        senderIdentityId: ownEmailSender, providerConfigId: ownEmailProvider,
        steps: [{ stepOrder: 1, delayMinutes: 0, body: "Step one" }, { stepOrder: 2, delayMinutes: 60, body: "Step two" }],
      } as never)));
      assert.ok(valid.ok, `${mode}: a valid campaign save must succeed (${describe(valid)})`);
      const validId = (valid.value as { id: string }).id; created.campaigns.push(validId);
      if (await stepCount(validId, a.tenantId) !== 2) issues.B16.push(`${mode}: valid DRIP save stored ${await stepCount(validId, a.tenantId)} steps (expected 2).`);
      await target.query(`create or replace function comm_p0_b16_step_fault() returns trigger language plpgsql as $$ begin if new.body = 'fault step' then raise exception 'injected campaign step failure'; end if; return new; end $$;
        create trigger comm_p0_b16_step_fault before insert on "MarketingCampaignStep" for each row execute function comm_p0_b16_step_fault()`);
      try {
        await outcome(() => scoped(() => upsertMarketingCampaignForTenant(user, { id: validId, name: `${marker} ${mode} valid`, channel: "EMAIL", body: "Changed body", campaignType: "DRIP", senderIdentityId: ownEmailSender, steps: [{ stepOrder: 1, delayMinutes: 0, body: "fault step" }] } as never)));
      } finally {
        await target.query('drop trigger if exists comm_p0_b16_step_fault on "MarketingCampaignStep"; drop function if exists comm_p0_b16_step_fault()');
      }
      const afterFault = await campaignRow(validId);
      if (afterFault.body !== "Original body" || await stepCount(validId, a.tenantId) !== 2) issues.B16.push(`${mode}: a failed step write left the campaign half-saved (body "${afterFault.body}", ${await stepCount(validId, a.tenantId)} steps).`);

      // B16-4: queue time — a supplied sender/provider must belong to this workspace and channel.
      for (const [label, reference, expected] of [
        ["foreign sender", { senderIdentityId: foreignSender }, "SENDER_IDENTITY_NOT_FOUND"],
        ["foreign provider", { providerConfigId: foreignProvider }, "COMMUNICATION_PROVIDER_NOT_FOUND"],
        ["sender on another channel", { senderIdentityId: ownWhatsappSender }, "SENDER_IDENTITY_NOT_FOUND"],
      ] as const) {
        const result = await outcome(() => scoped(() => queueCommunicationForTenant(user, { channel: "EMAIL", recipient: `queue-${randomUUID().slice(0, 8)}@a.invalid`, body: "Hello", sourceType: "MANUAL", ...reference } as never)));
        if (result.ok || result.error !== expected) issues.B16.push(`${mode}: queueing with a ${label} returned ${describe(result)} instead of ${expected}.`);
      }

      // B17-1: case survey — queued (no fake user) together with its response marker.
      const caseId = randomUUID(); created.cases.push(caseId);
      const [type, status, priority] = [randomUUID(), randomUUID(), randomUUID()];
      created.caseSetup.push(["CaseType", type], ["CaseStatus", status], ["CasePriority", priority]);
      await target.query(`insert into "CaseType" (id,"tenantId",name,"updatedAt") values ($1,$2,$3,now())`, [type, a.tenantId, `Generated B17 ${type}`]);
      await target.query(`insert into "CaseStatus" (id,"tenantId",name,category,"updatedAt") values ($1,$2,$3,'RESOLVED',now())`, [status, a.tenantId, `Generated B17 ${status}`]);
      await target.query(`insert into "CasePriority" (id,"tenantId",name,"updatedAt") values ($1,$2,$3,now())`, [priority, a.tenantId, `Generated B17 ${priority}`]);
      const caseNumber = Number((await one('select coalesce(max("caseNumber"),0)+1 n from "Case" where "tenantId"=$1', [a.tenantId])).n);
      await target.query(`insert into "Case" (id,"tenantId","caseNumber",subject,"typeId","statusId","priorityId","requesterEmail","resolvedAt","updatedAt") values ($1,$2,$3,'Generated B17 survey',$4,$5,$6,$7,now(),now())`,
        [caseId, a.tenantId, caseNumber, type, status, priority, `survey-${randomUUID().slice(0, 8)}@a.invalid`]);
      const survey = await outcome(() => dispatchCaseSurveys(100));
      const response = await one('select id from "CaseSurveyResponse" where "caseId"=$1', [caseId]);
      const surveyMessage = await one(`select id,"createdBy" from "CommunicationOutbox" where "tenantId"=$1 and "sourceType"='CASE_SURVEY' and "entityId"=$2`, [a.tenantId, caseId]);
      if (!surveyMessage) issues.B17.push(`${mode}: the case survey job (${describe(survey)}) queued no survey message${response ? " but still recorded the case as surveyed, so it is never retried" : ""}.`);
      else if (surveyMessage.createdBy !== null) issues.B17.push(`${mode}: the survey message is attributed to "${surveyMessage.createdBy}" instead of no user.`);
      if (!surveyMessage && !response && survey.ok) issues.B17.push(`${mode}: the survey job skipped an eligible resolved case.`);

      // B17-1b: a permanently unsendable recipient (invalid phone) is marked, not retried forever.
      const badPhoneCase = randomUUID(); created.cases.push(badPhoneCase);
      await target.query(`insert into "Case" (id,"tenantId","caseNumber",subject,"typeId","statusId","priorityId","requesterPhone","resolvedAt","updatedAt") values ($1,$2,$3,'Generated B17 bad phone',$4,$5,$6,'12',now(),now())`,
        [badPhoneCase, a.tenantId, caseNumber + 1, type, status, priority]);
      await outcome(() => dispatchCaseSurveys(100));
      const badPhoneMarker = await one('select id from "CaseSurveyResponse" where "caseId"=$1', [badPhoneCase]);
      const badPhoneMessage = await one(`select id from "CommunicationOutbox" where "tenantId"=$1 and "sourceType"='CASE_SURVEY' and "entityId"=$2`, [a.tenantId, badPhoneCase]);
      if (!badPhoneMarker || badPhoneMessage) issues.B17.push(`${mode}: a case with an invalid requester phone was ${badPhoneMessage ? "messaged" : "left unmarked, so every run retries it"}.`);

      // B17-2: worker final-failure fallback is queued with no fake user.
      const failing = randomUUID();
      await target.query(`insert into "CommunicationOutbox" (id,"tenantId",channel,recipient,body,payload,status,attempts,"nextAttemptAt") values ($1,$2,'WHATSAPP','+919876500002','Generated B17 primary',$3,'QUEUED',4,now() - interval '1 minute')`,
        [failing, a.tenantId, { fallback: { channel: "EMAIL", recipient: `fallback-${randomUUID().slice(0, 8)}@a.invalid`, body: "Generated B17 fallback", delayMinutes: 0 } }]);
      await outcome(() => processCommunicationOutbox(50));
      const primary = await one('select status from "CommunicationOutbox" where id=$1', [failing]);
      const fallback = await one(`select id,"createdBy" from "CommunicationOutbox" where "tenantId"=$1 and payload->>'fallbackFromOutboxId'=$2`, [a.tenantId, failing]);
      if (primary?.status !== "FAILED") issues.B17.push(`${mode}: fixture primary message ended ${primary?.status ?? "missing"} instead of FAILED (probe setup).`);
      else if (!fallback) issues.B17.push(`${mode}: a message that finally failed did not queue its configured fallback (the error is swallowed).`);
      else if (fallback.createdBy !== null) issues.B17.push(`${mode}: the fallback message is attributed to "${fallback.createdBy}" instead of no user.`);

      // B17-3: inbound case capture with an auto-acknowledgement macro.
      const macro = randomUUID(); created.macros.push(macro);
      await target.query(`insert into "CaseMacro" (id,"tenantId",name,"bodyTemplate",channel,"isActive","updatedAt") values ($1,$2,$3,'We received case {{caseNumber}}','EMAIL',true,now())`, [macro, a.tenantId, `Generated B17 ack ${macro}`]);
      const address = `support-${randomUUID().slice(0, 8)}@a.invalid`;
      const inbound = randomUUID(); created.inbound.push(inbound);
      await target.query(`insert into "CaseInboundAddress" (id,"tenantId",channel,address,"defaultCaseTypeId","autoAckMacroId","isActive","updatedAt") values ($1,$2,'EMAIL',$3,$4,$5,true,now())`, [inbound, a.tenantId, address, type, macro]);
      const from = `customer-${randomUUID().slice(0, 8)}@a.invalid`;
      const captured = await outcome(() => runWithTenantContext({ tenantId: a.tenantId, userId: null, roleId: null }, () => captureInboundCaseMessage(a.tenantId, { channel: "EMAIL", fromAddress: from, toAddress: address, subject: "Generated B17 inbound", body: "Please help" } as never)));
      const capturedCase = captured.ok ? (captured.value as { caseId?: string }).caseId : undefined;
      if (capturedCase) created.cases.push(capturedCase);
      if (!captured.ok) issues.B17.push(`${mode}: inbound case capture failed outright (${describe(captured)}), so no case and no acknowledgement.`);
      else {
        const ack = await one(`select "createdBy" from "CommunicationOutbox" where "tenantId"=$1 and "sourceType"='CASE_AUTO_ACK' and "entityId"=$2`, [a.tenantId, capturedCase]);
        if (!ack) issues.B17.push(`${mode}: a new inbound case got no auto-acknowledgement although its address has an ack macro (the error is swallowed).`);
        else if (ack.createdBy !== null) issues.B17.push(`${mode}: the auto-acknowledgement is attributed to "${ack.createdBy}" instead of no user.`);
      }
    }
  } finally {
    await target.query("rollback").catch(() => undefined);
    await target.query('drop trigger if exists comm_p0_b16_step_fault on "MarketingCampaignStep"; drop function if exists comm_p0_b16_step_fault()');
    const tenants = [a.tenantId, b.tenantId];
    await target.query(`delete from "CommunicationDeliveryEvent" where "tenantId"=any($1)`, [tenants]);
    await target.query(`delete from "Activity" where "tenantId"=any($1) and notes like '%Generated B1%'`, [tenants]).catch(() => undefined);
    await target.query(`delete from "CommunicationOutbox" where "tenantId"=any($1)`, [tenants]);
    await target.query(`delete from "CaseSurveyResponse" where "caseId"=any($1)`, [created.cases]);
    await target.query(`delete from "CaseInboundMessage" where "tenantId"=any($1)`, [tenants]);
    await target.query(`delete from "CaseComment" where "caseId"=any($1)`, [created.cases]).catch(() => undefined);
    await target.query(`delete from "CaseInboundAddress" where id=any($1)`, [created.inbound]);
    await target.query(`delete from "CaseMacro" where id=any($1)`, [created.macros]);
    await target.query(`delete from "AuditLog" where "entityId"=any($1)`, [[...created.campaigns, ...created.cases]]);
    await target.query(`delete from "Case" where id=any($1)`, [created.cases]).catch(() => undefined);
    for (const [table, id] of created.caseSetup) await target.query(`delete from "${table}" where id=$1`, [id]).catch(() => undefined);
    await target.query(`delete from "MarketingCampaignStep" where "campaignId"=any($1)`, [created.campaigns]);
    await target.query(`delete from "MarketingCampaign" where id=any($1) or name like $2`, [created.campaigns, `${marker}%`]);
    await target.query(`delete from "CommunicationTemplate" where id=any($1)`, [created.templates]);
    await target.query(`delete from "SenderIdentity" where id=any($1)`, [created.senders]);
    await target.query(`delete from "CommunicationProviderConfig" where id=any($1)`, [created.providers]);
    await target.query('update "Role" set permissions=$1 where id=$2', [oldPermissions, actorRole]);
    await target.query('delete from "TenantUsageCounter" where "tenantId"=any($1)', [tenants]);
    for (const row of savedCounters) {
      const columns = Object.keys(row);
      await target.query(`insert into "TenantUsageCounter" (${columns.map(column => `"${column}"`).join(",")}) values (${columns.map((_, index) => `$${index + 1}`).join(",")})`, columns.map(column => row[column]));
    }
    if (flag === undefined) delete process.env.ENFORCE_TENANT_RLS; else process.env.ENFORCE_TENANT_RLS = flag;
  }
  const findings = (["B16", "B17"] as const).filter(id => issues[id].length).map(id => ({
    id, boundary: id === "B16" ? "Campaign save and queue-time sender/provider ownership" : "System-originated messages (survey, fallback, auto-ack)", observed: issues[id].join(" "),
  }));
  if (strict) {
    assert.deepEqual(findings, [], `Communication producer boundaries:\n${findings.map(f => `${f.id}:\n- ${issues[f.id].join("\n- ")}`).join("\n")}`);
    console.log("PASS: B16/B17 campaign saves refuse forged/foreign campaign IDs and foreign or wrong-channel provider/sender/template references and save campaign+steps atomically; queue-time sender/provider ownership; case surveys, final-failure fallbacks and inbound auto-acknowledgements queue with no fake user, atomically with their markers. Both runtime modes; no provider called.");
  }
  return findings.length
    ? { passed: [] as string[], findings }
    : { passed: ["B16/B17 campaign save scope/references/atomicity, queue-time ownership and system-originated messages hold in both runtime modes."], findings: [] };
}

export async function checkCommunicationProducers(input: Input) { await auditCommunicationProducers(input, true); }
