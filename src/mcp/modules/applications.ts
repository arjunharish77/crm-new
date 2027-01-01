import { z } from "zod";
import { assertOpenFields } from "@/lib/server/mcp/open-fields";
import { assertApplicationFields, changeApplicationFields, moveApplication, readApplication, readApplicationPrograms, readApplications, startApplication } from "@/lib/server/mcp/applications";
import { changeAndAsk, contactFieldsAmong, contactRequest, splitContacts } from "@/lib/server/mcp/contact-change";
import { portalHearsOf, STAGE_WAITS, stageRequest, type StagePayload } from "@/lib/server/mcp/stage-request";
import { compact, customFieldsInput, cut, filterGroups, filtersInput, pageInput, personId, plainId, recordId } from "@/mcp/inputs";
import { recordLink } from "@/mcp/links";
import { customFields } from "@/mcp/shapes";
import { defineTool, ToolError, type McpModule, type ToolContext } from "@/mcp/types";

// Applications (admissions). Reviewing, uploading and opening documents, eligibility answers and number rules
// stay in the CRM: an AI app sees only which documents are there and what the eligibility check says.

type Row = Record<string, any>;
const EVERYONE = ["PERSON", "AGENT"] as const;
const CATALOG = ["PRODUCT_CATALOG"] as const;
const applicationId = recordId("application");
const named = (id: unknown, name: unknown) => (id ? compact({ id, name }) : null);
const person = (id: unknown, name: unknown) => named(id, typeof name === "string" && name.includes("@") ? null : name);

/** A document's state in words. */
const DOCUMENT: Record<string, string> = { MISSING: "missing", EXPIRED: "expired", REJECTED: "rejected", PENDING: "uploaded, waiting for review", VERIFIED: "verified" };
const ELIGIBILITY: Record<string, string> = { MET: "met", NOT_MET: "not met", NEEDS_INFO: "information is missing", MANUAL_REVIEW: "a person has to decide", NOT_CONFIGURED: "no rules set" };
const stageNeeds = (stage: Row) => compact({ closes: (stage.isClosed || stage.isWon) || null, won: stage.isWon || null, needsVerifiedDocuments: stage.requiresVerifiedDocuments || null, needsEligibility: stage.requiresEligibility || null,
  // Own fields to fill in first; on one application, those it doesn't have yet.
  needsFields: stage.asksFor?.map((field: Row) => ({ key: field.key, label: field.label })) });
// A day from the database arrives as midnight here.
const day = (value: unknown) => (value instanceof Date ? [value.getFullYear(), value.getMonth() + 1, value.getDate()].map((part) => String(part).padStart(2, "0")).join("-") : value);

function applicationShape(caller: ToolContext["caller"], row: Row) {
  return compact({
    id: row.id, number: row.applicationNumber, applicant: row.leadClosed ? (row.applicantName ? { name: row.applicantName } : null) : named(row.leadId, row.applicantName), opportunity: row.opportunityClosed ? null : named(row.opportunityId, row.opportunityTitle),
    program: named(row.programId, row.programName), university: row.universityName, course: row.courseName, intake: row.intakeName, stage: named(row.stageId, row.stageName),
    owner: person(row.ownerId, row.ownerName), createdAt: row.createdAt, customFields: customFields(caller, row), url: recordLink("application", row.id),
  });
}

function detailShape(caller: ToolContext["caller"], { row, documents, stages, eligibility, history, mayClose }: Awaited<ReturnType<typeof readApplication>>) {
  const open = documents.filter((item) => item.isRequired && item.status !== "VERIFIED").length;
  const now = stages.find((stage) => stage.id === row.stageId);
  const isEnd = (stage: Row | undefined) => !!stage && (stage.isClosed || stage.isWon);
  const stops = (stage: Row) => [
    (isEnd(stage) || isEnd(now)) && !mayClose && "this account may not close or reopen applications",
    stage.requiresVerifiedDocuments && open > 0 && `${open} required document(s) aren't verified`,
    stage.requiresEligibility && eligibility.status !== "MET" && "the eligibility rules aren't met",
    stage.asksFor?.length > 0 && `these fields are empty: ${stage.asksFor.map((field: Row) => field.label).join(", ")} (send them with the move)`,
  ].filter(Boolean).join("; ");
  return {
    ...applicationShape(caller, row),
    documents: documents.map((item) => compact({
      name: item.name, required: item.isRequired, state: DOCUMENT[item.status] ?? item.status, expires: day(item.expiryDate),
      whyRejected: item.status === "REJECTED" ? cut(item.rejectionReason, 500) : null, reviewComment: cut(item.comments, 500),
    })),
    eligibility: compact({ result: ELIGIBILITY[eligibility.status], checks: eligibility.checks.slice(0, 50).map((check) => ({ rule: check.ruleName, about: check.criterion, result: ELIGIBILITY[check.status], detail: cut(check.detail, 300) })) }),
    // Where it can go from here; `cannotMoveYet` says what stands in the way.
    otherStages: stages.filter((stage) => stage.id !== row.stageId).map((stage) => compact({ id: stage.id, name: stage.name, ...stageNeeds(stage), cannotMoveYet: stops(stage) })),
    history: history.map((entry) => compact({ at: entry.at, stage: entry.stage, by: entry.by?.includes("@") ? null : entry.by, reason: cut(entry.notes, 500) })),
  };
}

const oneApplication = async ({ caller, reader }: ToolContext, id: string, done?: string, more: object = {}) => {
  const application = detailShape(caller, await readApplication(reader, id));
  return { data: done ? { done, ...more, application } : application, recordType: "APPLICATION", recordIds: [id] };
};

/** For "fetch" in search.ts. */
export async function openApplication({ caller, reader }: Pick<ToolContext, "caller" | "reader">, id: string) {
  const record = detailShape(caller, await readApplication(reader, id));
  return { title: record.number as string, record };
}

export const applicationsModule: McpModule = {
  key: "applications",
  label: "Applications",
  tools: [
    defineTool({
      name: "list_applications",
      title: "List applications",
      description: "Admission applications this account can see, newest first, with their stage and the required documents that aren't verified yet. For the ones stuck on documents use documents: NEEDED (one is missing, rejected or expired) or TO_REVIEW (one waits for a review). The workspace's own fields are under customFields and can be filtered by (customFields.<key> from describe_fields, recordType APPLICATION).",
      version: 1, level: "read", callers: EVERYONE, workspaceModules: CATALOG, permission: { applications: "read" }, choices: ["documents", "state", "match"],
      input: z.strictObject({
        search: z.string().trim().min(2).max(150).optional().describe("A part of the application's number, the applicant's name or the program's name"),
        documents: z.enum(["NEEDED", "TO_REVIEW", "COMPLETE"]).optional().describe("By the required documents, over all applications; COMPLETE: all verified"),
        state: z.enum(["OPEN", "CLOSED", "ANY"]).default("OPEN").describe("CLOSED: in a closing or won stage"),
        stageId: plainId("From list_application_stages").optional(), programId: plainId("From list_courses").optional(), owner: personId.optional(),
        leadId: recordId("lead", "Only this lead's applications").optional(), opportunityId: recordId("opportunity", "Only this opportunity's applications").optional(), ...filtersInput, ...pageInput,
      }),
      async run({ caller, reader }, { owner, state, filters, match, ...input }) {
        const wrong = filters?.find((condition) => !condition.field.startsWith("customFields."));
        if (wrong) throw new ToolError(`Applications can't be filtered by "${wrong.field}" here: use this tool's own inputs, or customFields.<key>.`);
        const fields = filterGroups({ filters, match });
        await assertOpenFields(caller, "applications", fields);
        const { total, rows } = await readApplications(reader, { ...input, fields: fields.length ? fields : null, strictFields: true, ownerId: owner === "me" ? reader.id : owner, state: state === "ANY" ? null : state });
        return {
          data: {
            total, page: input.page, pages: Math.ceil(total / input.limit),
            applications: rows.map((row) => ({ ...applicationShape(caller, row), documentsOpen: row.documents.map((item: Row) => `${item.name}: ${DOCUMENT[item.status] ?? item.status}`) })),
          },
          recordType: "APPLICATION", recordIds: rows.map((row) => row.id),
        };
      },
    }),
    defineTool({
      name: "get_application",
      title: "Open an application",
      description: "One application: its stage, every document asked for and its state, what the eligibility rules say, the stages it can move to with what stands in the way, and its history. The files themselves can't be opened here.",
      version: 1, level: "read", callers: EVERYONE, workspaceModules: CATALOG, permission: { applications: "read" },
      input: z.strictObject({ applicationId }),
      run: (context, input) => oneApplication(context, input.applicationId),
    }),
    defineTool({
      name: "list_application_stages",
      title: "List application stages",
      description: "The stages an application goes through, by program, with what each asks for and the program's documents. A new application starts in a stage marked canStart. Programs, courses and intakes are in list_courses.",
      version: 1, level: "read", callers: EVERYONE, workspaceModules: CATALOG, permission: { applications: "read" },
      input: z.strictObject({ programId: plainId("Only this program").optional(), ...pageInput }),
      async run({ reader }, { programId, page, limit }) {
        const all = await readApplicationPrograms(reader, programId ?? null);
        return {
          data: {
            total: all.length, page, pages: Math.ceil(all.length / limit),
            programs: all.slice((page - 1) * limit, page * limit).map((program) => compact({
              id: program.id, name: program.name, university: program.university, noLongerOffered: program.offered ? null : true,
              stages: program.stages.map((stage) => compact({
                id: stage.id, name: stage.name, ...stageNeeds(stage), canStart: (program.offered && !stage.isClosed && !stage.isWon && !stage.requiresVerifiedDocuments && !stage.requiresEligibility) || null,
              })),
              requiredDocuments: program.documents.filter((item) => item.isRequired).map((item) => item.name), otherDocuments: program.documents.filter((item) => !item.isRequired).map((item) => item.name),
            })),
          },
          count: 0,
        };
      },
    }),
    defineTool({
      name: "create_application",
      title: "Create an application",
      description: "Starts an application for a lead in one program. The CRM gives it its number, and the lead's owner as owner where it can. Check with list_applications that the lead has none for this program yet.",
      version: 1, level: "everyday", callers: EVERYONE, workspaceModules: CATALOG, permission: { applications: "create" },
      input: z.strictObject({
        leadId: recordId("lead"), programId: plainId("From list_courses"), stageId: plainId("A stage of that program marked canStart in list_application_stages"),
        courseId: plainId("A course of that program").optional(), intakeId: plainId("An intake of that program").optional(),
        opportunityId: recordId("opportunity", "The lead's opportunity for this program, if there is one").optional(), customFields: customFieldsInput,
      }),
      run: async (context, input) => oneApplication(context, await startApplication(context.writer, input), "The application was created."),
    }),
    defineTool({
      name: "update_application_fields",
      title: "Fill in an application's fields",
      description: "Changes the workspace's own fields of one application. describe_fields with recordType APPLICATION and the program's id as typeId lists them. Only the fields given change, and replace what was there; the application's history keeps it. A phone number or email waits for a person's confirm in the CRM, the rest changes at once.",
      version: 1, level: "everyday", overwrites: true, request: contactRequest, callers: EVERYONE, workspaceModules: CATALOG, permission: { applications: "update" },
      input: z.strictObject({ applicationId, customFields: customFieldsInput }),
      async run(context, input) {
        if (!Object.keys(input.customFields ?? {}).length) throw new ToolError("Say what to change.");
        await assertApplicationFields(context.writer, input.applicationId, input.customFields!);
        const parts = await splitContacts(context.caller, "application", input.applicationId, { customFields: input.customFields });
        const { done, ...more } = await changeAndAsk(context, parts, "The application was changed.", () => changeApplicationFields(context.writer, input.applicationId, parts.rest.customFields!));
        return oneApplication(context, input.applicationId, done, more);
      },
    }),
    defineTool({
      name: "move_application_stage",
      title: "Move an application to another stage",
      description: "Moves one application to another stage of its program. The CRM checks the stage's own rules (verified documents, eligibility, fields that must be filled in, who may close); get_application shows them beforehand. The reason is kept in its history: ask the person for it. A phone number or email can't be changed along the way: use update_application_fields. Where the applicant hears of a new stage from a portal, a person confirms the move in the CRM first; the answer then says that it waits.",
      version: 1, level: "everyday", overwrites: true, request: stageRequest, callers: EVERYONE, workspaceModules: CATALOG, permission: { applications: "update" },
      input: z.strictObject({ applicationId, stageId: plainId("A stage's id from get_application"), reason: z.string().trim().min(3).max(2_000).describe("Why it moves"), customFields: customFieldsInput }),
      async run(context, input) {
        const before = await assertApplicationFields(context.writer, input.applicationId, input.customFields ?? {});
        const contacts = await contactFieldsAmong(context.writer, "application", Object.keys(input.customFields ?? {}), before.programId);
        if (contacts.length) throw new ToolError(`Nothing was changed: ${contacts.map((field) => field.label).join(", ")} holds a phone number or email, which a person confirms first. Use update_application_fields for it, then move the application.`);
        if (await portalHearsOf(context.writer.tenantId, { applicationId: input.applicationId })) {
          if (before.stageId === input.stageId) throw new ToolError("The application is already in that stage.");
          const payload: StagePayload = { recordType: "application", recordId: input.applicationId, stageId: input.stageId, before: before.stageId, reason: input.reason, customFields: input.customFields ?? null };
          return oneApplication(context, input.applicationId, STAGE_WAITS, { waiting: await context.ask({ payload, recordType: "APPLICATION", recordIds: [input.applicationId] }) });
        }
        await moveApplication(context.writer, input.applicationId, input.stageId, input.reason, input.customFields);
        return oneApplication(context, input.applicationId, "The application was moved.");
      },
    }),
  ],
};
