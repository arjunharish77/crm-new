// Generated fixture only. Never prints credentials or calls a provider.
// B18: automations started by the system (delivery events, SLA timers, survey answers, inbound
// cases) run with the "system" actor. Each step must still complete, attribute its writes to a
// real user (the automation's author, else the workspace's first user) and keep the automation as
// the visible change source. Every expectation is an observation: the expanded audit reports
// unmet ones as a finding; the default (strict) harness fails on any of them.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { runWithTenantContext } from "../../src/lib/db/tenant-context";
import { runAutomationsForEvent } from "../../src/lib/repositories/automations-postgres";
import { systemActor } from "../../src/lib/server/system-actor";

type Subject = { id: string; tenantId: string };
type Input = { target: Client; runtimeRole: string; a: Subject; b: Subject };

export async function auditSystemAutomations({ target, runtimeRole, a }: Input, strict = false) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query("select current_database() db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  const flag = process.env.ENFORCE_TENANT_RLS;
  const marker = `Generated B18 ${randomUUID()}`;
  const issues: string[] = [];
  // B19: the add-opportunity step itself (it inserted no stage into a required column).
  const stepIssues: string[] = [];
  const created = { automations: [] as string[], leads: [] as string[], activityTypes: [] as string[], opportunityTypes: [] as string[], objects: [] as string[] };
  const one = async (sql: string, args: unknown[] = []) => (await target.query(sql, args)).rows[0];
  const grant = async (privileges: string, tables: string[]) => {
    for (const table of tables) if ((await one("select to_regclass($1) t", [`public."${table}"`])).t) await target.query(`grant ${privileges} on "${table}" to "${runtimeRole}"`);
  };
  const objectId = async (name: string) => {
    const existing = await one('select id from "ObjectDefinition" where "tenantId"=$1 and name=$2', [a.tenantId, name]);
    if (existing) return existing.id as string;
    const id = randomUUID(); created.objects.push(id);
    await target.query('insert into "ObjectDefinition" (id,"tenantId",name,label,"updatedAt") values ($1,$2,$3,$4,now())', [id, a.tenantId, name, name[0].toUpperCase() + name.slice(1)]);
    return id;
  };

  try {
    // Fixture-only CRM test permissions (not future communications-service grants).
    await grant("select,insert,update,delete", ["AutomationExecution", "AutomationEventBacklog", "AutomationQueue", "Task", "Notification", "Activity", "Opportunity", "Lead", "AuditLog", "ObjectDefinition", "DomainEventOutbox", "WebhookOutbox", "AppEventOutbox", "RecordScore", "NextBestActionRecommendation"]);
    await grant("select", ["AutomationV2", "ActivityType", "OpportunityType", "TenantFeature", "TenantModuleEntitlement", "User", "Role", "Tenant", "StageDefinition", "DuplicateRule", "TenantConfig", "FieldDefinition", "CustomField", "LeadStatusDefinition", "LeadScoringRule", "LeadListMember", "Program", "TeamMember", "SalesGroupMember"]);
    const activityType = randomUUID(); created.activityTypes.push(activityType);
    await target.query('insert into "ActivityType" (id,"tenantId","objectId",name,"updatedAt") values ($1,$2,$3,$4,now())', [activityType, a.tenantId, await objectId("activity"), `${marker} note`]);
    const opportunityType = randomUUID(); created.opportunityTypes.push(opportunityType);
    await target.query('insert into "OpportunityType" (id,"tenantId","objectId",name,"updatedAt") values ($1,$2,$3,$4,now())', [opportunityType, a.tenantId, await objectId("opportunity"), `${marker} type`]);
    const chosenStage = randomUUID();
    await target.query('insert into "StageDefinition" (id,"tenantId","opportunityTypeId",name,"order","updatedAt") values ($1,$2,$3,$4,1,now()),($5,$2,$3,$6,2,now())', [randomUUID(), a.tenantId, opportunityType, `${marker} first stage`, chosenStage, `${marker} chosen stage`]);
    await objectId("lead");

    const steps: Array<[string, Record<string, unknown>]> = [
      ["create_task", { type: "create_task", label: "Task", title: `${marker} task` }],
      ["notify_user", { type: "notify_user", label: "Notify", title: `${marker} notice` }],
      ["add_opportunity", { type: "add_opportunity", label: "Opportunity", opportunityTypeId: opportunityType, stageId: chosenStage, title: `${marker} deal` }],
      ["add_activity", { type: "add_activity", label: "Activity", activityTypeId: activityType, notes: `${marker} activity` }],
      ["update_lead", { type: "update_lead", label: "Update", updates: [{ field: "source", value: "B18 automation" }] }],
    ];

    for (const enforcement of ["false", "true"]) {
      process.env.ENFORCE_TENANT_RLS = enforcement;
      const mode = enforcement === "true" ? "restricted" : "legacy";
      const leadId = randomUUID(); created.leads.push(leadId);
      await target.query(`insert into "Lead" (id,"tenantId","objectId",name,source,"updatedAt",tags) values ($1,$2,$3,$4,'Website',now(),'{}')`, [leadId, a.tenantId, await objectId("lead"), `${marker} ${mode} lead`]);
      const automationFor = new Map<string, string>();
      for (const [label, data] of steps) {
        const id = randomUUID(); created.automations.push(id); automationFor.set(label, id);
        const workflow = { nodes: [{ id: "trigger", data: { type: "trigger" } }, { id: "s0", data }], edges: [{ source: "trigger", target: "s0" }] };
        await target.query(`insert into "AutomationV2" (id,"tenantId",name,trigger,workflow,"isActive","publishedVersion","createdBy","updatedAt") values ($1,$2,$3,$4,$5,true,1,$6,now())`,
          [id, a.tenantId, `${marker} ${mode} ${label}`, { type: "COMMUNICATION_DELIVERED" }, workflow, a.id]);
      }
      // The worker fires delivery-event automations in the tenant's scope with no user.
      const results = await runWithTenantContext({ tenantId: a.tenantId, userId: null, roleId: null }, () =>
        runAutomationsForEvent(systemActor(a.tenantId), "COMMUNICATION_DELIVERED", "LEAD", leadId, { id: leadId, name: `${marker} ${mode} lead` }),
      ).catch((error: unknown) => { issues.push(`${mode}: the system-started event failed outright (${error instanceof Error ? error.message.slice(0, 120) : String(error)}).`); return [] as any[]; });
      for (const [label] of steps) {
        const automationId = automationFor.get(label)!;
        const run = await one('select status,error from "AutomationExecution" where "automationId"=$1 order by "startedAt" desc limit 1', [automationId]);
        const result = (results as any[]).find(item => item.automationId === automationId);
        if (run?.status !== "COMPLETED") (label === "add_opportunity" ? stepIssues : issues).push(`${mode}: system-started "${label}" step ended ${run?.status ?? result?.status ?? "with no run"}${run?.error ? ` (${String(run.error).slice(0, 110)})` : ""}.`);
      }
      // Effects are attributed to a real user (the author here) and marked as the automation's.
      const task = await one('select "createdBy","ownerId" from "Task" where "tenantId"=$1 and "leadId"=$2', [a.tenantId, leadId]);
      if (task && (task.createdBy !== a.id || task.ownerId !== a.id)) issues.push(`${mode}: the automation task is attributed to creator ${task.createdBy} / owner ${task.ownerId} instead of the automation's author.`);
      const notice = await one('select "userId" from "Notification" where "tenantId"=$1 and title=$2', [a.tenantId, `${marker} notice`]);
      if (notice && notice.userId !== a.id) issues.push(`${mode}: the default notification went to ${notice.userId} instead of the automation's author.`);
      const deal = await one('select "createdBy","stageId" from "Opportunity" where "tenantId"=$1 and "leadId"=$2', [a.tenantId, leadId]);
      if (deal && deal.createdBy !== a.id) issues.push(`${mode}: the automation opportunity is attributed to ${deal.createdBy} instead of the automation's author.`);
      if (deal && deal.stageId !== chosenStage) stepIssues.push(`${mode}: the automation opportunity was put in stage ${deal.stageId} instead of the step's chosen stage.`);
      const activity = await one('select "createdBy","createdSource" from "Activity" where "tenantId"=$1 and "leadId"=$2 and notes=$3', [a.tenantId, leadId, `${marker} activity`]);
      if (activity && (activity.createdBy !== a.id || !JSON.stringify(activity.createdSource ?? "").includes("AUTOMATION"))) issues.push(`${mode}: the automation activity is attributed to ${activity.createdBy} with source ${JSON.stringify(activity.createdSource)}.`);
      const lead = await one('select source from "Lead" where id=$1', [leadId]);
      if (lead.source !== "B18 automation") issues.push(`${mode}: the system-started field update did not apply (source "${lead.source}").`);
      await target.query('delete from "Task" where "tenantId"=$1 and "leadId"=$2', [a.tenantId, leadId]);
      await target.query('delete from "Notification" where "tenantId"=$1 and title=$2', [a.tenantId, `${marker} notice`]);
      await target.query('delete from "Opportunity" where "tenantId"=$1 and "leadId"=$2', [a.tenantId, leadId]);
      await target.query('delete from "Activity" where "tenantId"=$1 and "leadId"=$2', [a.tenantId, leadId]);
      await target.query('update "AutomationV2" set "isActive"=false where id=any($1)', [[...automationFor.values()]]);
    }
  } finally {
    await target.query("rollback").catch(() => undefined);
    await target.query('delete from "AutomationExecution" where "automationId"=any($1)', [created.automations]);
    await target.query('delete from "AutomationEventBacklog" where "tenantId"=$1', [a.tenantId]).catch(() => undefined);
    await target.query('delete from "AuditLog" where "entityId"=any($1)', [created.leads]);
    await target.query('delete from "Task" where "leadId"=any($1)', [created.leads]);
    await target.query('delete from "Notification" where "tenantId"=$1 and title like $2', [a.tenantId, `${marker}%`]);
    await target.query('delete from "Opportunity" where "leadId"=any($1)', [created.leads]);
    await target.query('delete from "Activity" where "leadId"=any($1)', [created.leads]);
    await target.query('delete from "AutomationV2" where id=any($1)', [created.automations]);
    await target.query('delete from "Lead" where id=any($1)', [created.leads]);
    await target.query('delete from "ActivityType" where id=any($1)', [created.activityTypes]);
    await target.query('delete from "StageDefinition" where "opportunityTypeId"=any($1)', [created.opportunityTypes]);
    await target.query('delete from "OpportunityType" where id=any($1)', [created.opportunityTypes]);
    await target.query('delete from "ObjectDefinition" where id=any($1)', [created.objects]).catch(() => undefined);
    if (flag === undefined) delete process.env.ENFORCE_TENANT_RLS; else process.env.ENFORCE_TENANT_RLS = flag;
  }
  const findings = [
    ...(issues.length ? [{ id: "B18", boundary: "System-started automation steps", observed: issues.join(" ") }] : []),
    ...(stepIssues.length ? [{ id: "B19", boundary: "Automation add-opportunity step", observed: stepIssues.join(" ") }] : []),
  ];
  if (strict) {
    assert.deepEqual(findings, [], `System-started automations:\n${findings.map(f => `${f.id}: ${f.observed}`).join("\n")}`);
    console.log("PASS: B18/B19 system-started automations (delivery event, no user) complete create-task, notify, add-opportunity (chosen stage), add-activity and field-update steps, attribute writes to the automation's author and keep the automation as change source. Both runtime modes; no provider called.");
  }
  return findings.length
    ? { passed: [] as string[], findings }
    : { passed: ["B18/B19 system-started automation steps complete with real-user attribution, and add-opportunity uses the chosen stage, in both runtime modes."], findings: [] };
}

export async function checkSystemAutomations(input: Input) { await auditSystemAutomations(input, true); }
