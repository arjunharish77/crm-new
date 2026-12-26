import { randomUUID } from "crypto";
import { canUseApplications } from "@/lib/application-access";
import { query } from "@/lib/db/query";
import {
  ApplicationError, createApplication, getApplication, getApplicationEligibility, getApplicationWorkflow, listApplications, outstandingApplicationDocuments, transitionApplication,
  type ApplicationListOptions,
} from "@/lib/repositories/applications-postgres";
import type { McpCaller } from "@/lib/server/mcp/access";
import { proveRecord } from "@/lib/server/mcp/messages";
import { closeLinkedColumns } from "@/lib/server/open-links";
import { ToolError } from "@/mcp/types";

// Applications for AI apps, through the CRM's own functions: they check the role's application rights, whose
// applications a person sees, and every rule of a stage. What is added here is what the CRM's screens leave
// open: the applicant and the opportunity are named only where the reader can open that record.

type User = McpCaller["user"];
type Row = Record<string, any>;

/** The CRM's refusals as this server says them. An application that is missing and one that isn't theirs read the same. */
async function inWords<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof ApplicationError)) throw error;
    throw error.status === 404 ? new Error("APPLICATION_NOT_FOUND") : new ToolError(error.message);
  }
}

const withOpenNames = (user: User, rows: readonly Row[]) => closeLinkedColumns(user as never, rows, { lead: ["applicantName"], opportunity: ["opportunityTitle"] });

export async function readApplications(user: User, input: Omit<ApplicationListOptions, "onlyOpenLeads"> & { search?: string; page: number; limit: number }) {
  const { search, page, ...options } = input;
  const found = await inWords(listApplications(user, search ?? "", page, { ...options, onlyOpenLeads: true }));
  const documents = await outstandingApplicationDocuments(user, found.data.map((row) => row.id));
  const rows = await withOpenNames(user, found.data);
  return { total: found.total, rows: rows.map((row): Row => ({ ...row, documents: documents.filter((item) => item.applicationId === row.id) })) };
}

export async function readApplication(user: User, id: string) {
  const record = await inWords(getApplication(user, id));
  if (!record) throw new Error("APPLICATION_NOT_FOUND");
  const [[row], workflow, eligibility, history] = await Promise.all([
    withOpenNames(user, [record]),
    inWords(getApplicationWorkflow(user, id)),
    inWords(getApplicationEligibility(user, id)),
    query<Row>(
      `select h."changedAt" as at, h.notes, s.name as stage, nullif(btrim(u.name), '') as by from "ApplicationStageHistory" h
         join "ApplicationStage" s on s.id = h."toStageId" and s."tenantId" = h."tenantId" left join "User" u on u.id = h."changedById" and u."tenantId" = h."tenantId"
        where h."tenantId" = $1 and h."applicationId" = $2 order by h."changedAt" desc, h.id limit 20`, [user.tenantId, id]),
  ]);
  return {
    row: row as Row, documents: workflow.checklist as Row[], stages: workflow.stages as Row[], eligibility: eligibility.evaluation, history,
    // Closing, marking as won and reopening need the CRM's "manage" right.
    mayClose: canUseApplications(user as never, "manage"),
  };
}

/** Each program with its application stages, in order, and the documents its applications ask for. */
export async function readApplicationPrograms(user: User, programId: string | null) {
  const values = [user.tenantId, programId];
  const [stages, documents] = await Promise.all([
    query<Row>(
      `select s.id, s.name, s."isClosed", s."isWon", s."requiresVerifiedDocuments", s."requiresEligibility", p.id as "programId", p.name as program, u.name as university, (p."isActive" and u."isActive") as offered
         from "ApplicationStage" s join "Program" p on p.id = s."programId" and p."tenantId" = s."tenantId" join "University" u on u.id = p."universityId" and u."tenantId" = p."tenantId"
        where s."tenantId" = $1 and ($2::text is null or p.id = $2) order by lower(u.name), lower(p.name), p.id, s."order", s.name, s.id`, values),
    query<{ programId: string; name: string; isRequired: boolean }>(
      `select "programId", name, "isRequired" from "ApplicationChecklist" where "tenantId" = $1 and ($2::text is null or "programId" = $2) and "isActive" order by "order", name, id`, values),
  ]);
  const programs = new Map<string, { id: string; name: string; university: string; offered: boolean; stages: Row[]; documents: typeof documents }>();
  for (const stage of stages) {
    if (!programs.has(stage.programId)) programs.set(stage.programId, { id: stage.programId, name: stage.program, university: stage.university, offered: stage.offered, stages: [], documents: documents.filter((item) => item.programId === stage.programId) });
    programs.get(stage.programId)!.stages.push(stage);
  }
  return [...programs.values()];
}

export async function startApplication(user: User, input: { leadId: string; programId: string; stageId: string; courseId?: string; intakeId?: string; opportunityId?: string }): Promise<string> {
  // The CRM's function checks whose records they are; the role's level for leads and opportunities is the route's.
  await proveRecord(user, "LEAD", input.leadId);
  if (input.opportunityId) await proveRecord(user, "OPPORTUNITY", input.opportunityId);
  const { record } = await inWords(createApplication(user, { ...input, requestKey: randomUUID() }));
  return record.id;
}

export async function moveApplication(user: User, id: string, stageId: string, reason: string) {
  const record = await inWords(getApplication(user, id));
  if (!record) throw new Error("APPLICATION_NOT_FOUND");
  if (record.stageId === stageId) throw new ToolError("The application is already in that stage.");
  await inWords(transitionApplication(user, id, { expectedStageId: record.stageId, stageId, reason }));
}
