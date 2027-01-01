import { z } from "zod";
import { apiLeadCreate, apiOpportunityCreate, combinedCreate } from "@/lib/server/create-records";

// The API for a workspace's own systems (/api/v1, API keys) as an OpenAPI 3.1 document, for Postman, Zapier,
// Make and code generators (MH-20). What a request may hold comes from the schemas the routes check with, so
// it can't drift. The page for people: src/help/articles/connect/api-reference.md
// (tests/api-reference.test.ts keeps that page complete). The routes for marketplace apps (/api/v1/apps) have
// their own credentials and aren't part of it. Sending email (/api/v1/communications/messages) is left out until
// a key can be given that right on the API keys screen.

type Json = Record<string, unknown>;
/** The routes this describes. */
export const API_ROUTES = [
  { method: "get", path: "/api/v1/leads" },
  { method: "post", path: "/api/v1/leads" },
  { method: "get", path: "/api/v1/opportunities" },
  { method: "post", path: "/api/v1/opportunities" },
  { method: "get", path: "/api/v1/opportunity-types" },
  { method: "post", path: "/api/v1/leads-with-opportunity" },
] as const;

const schemaOf = (schema: z.ZodType): Json => {
  const { $schema: _version, ...rest } = z.toJSONSchema(schema, { io: "input" }) as Json;
  return rest;
};
const json = (schema: Json) => ({ content: { "application/json": { schema } } });
const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });
const query = (name: string, description: string, schema: Json = { type: "string" }) => ({ name, in: "query", required: false, description, schema });
const PAGING = [
  query("page", "Page, from 1.", { type: "integer", minimum: 1, default: 1 }),
  query("limit", "Records on a page.", { type: "integer", minimum: 1, maximum: 1000, default: 25 }),
];
const UPDATED_SINCE = query("updatedSince", "Only records created or changed since this date or time (ISO 8601), the oldest change first.");
const REFUSED = {
  "400": { description: "Something in the request isn't right. `message` says what.", ...json(ref("Error")) },
  "401": { description: "The key is missing, wrong or expired.", ...json(ref("Error")) },
  "403": { description: "The key may not do this, was revoked, or isn't allowed from this address.", ...json(ref("Error")) },
  "429": { description: "Too many requests for this key. Wait a minute.", ...json(ref("Error")) },
};
const NOT_ADDED = { "409": { description: "Not added: the workspace answers a record that exists already with an error, or this Idempotency-Key was used before with other data. In the first case `capture` is there too.", ...json({ type: "object", properties: { message: { type: "string" }, capture: ref("Capture") } }) } };
/** An answer about a record: its fields, and `capture` with what happened to it. */
const warnings: Json = { type: "array", items: ref("Warning"), description: "Only there when something you sent couldn't be kept as it was. The lead is saved all the same." };
const captured = (name: string) => json({ allOf: [ref(name), { type: "object", properties: { ...(name === "Lead" ? { warnings } : {}), capture: ref("Capture") } }] });
const existed = (what: string, content: Json) => ({ "200": { description: `${what} was there already. \`capture.result\` says if it was updated by the workspace's capture rules (UPDATED) or left as it is (EXISTS). A key without the right to read gets only the id, and no id for a record it can't open.`, ...content } });
const retryKey = (required: boolean) => ({
  name: "Idempotency-Key", in: "header", required,
  description: "Your own text for this request, for example the number of the enquiry. Sending the same request again with the same text returns the first record instead of adding a second one.",
  schema: { type: "string", minLength: 1, maxLength: 200, pattern: "^[!-~]+$" },
});
const listOf = (name: string): Json => ({ type: "object", properties: { data: { type: "array", items: ref(name) }, meta: ref("Page") } });
const text = (description?: string): Json => ({ type: ["string", "null"], ...(description ? { description } : {}) });

export function apiReference(): Json {
  const both = json({ type: "object", properties: Object.fromEntries([["lead", "Lead"], ["opportunity", "Opportunity"]].map(([key, name]) => [key, { allOf: [ref(name!), { type: "object", properties: { ...(key === "lead" ? { warnings } : {}), capture: ref("Capture") } }] }])) });
  return {
    openapi: "3.1.0",
    info: {
      title: "CRM API", version: "1",
      description: "Add and read leads and opportunities from your own systems. Create a key under Settings › Security & compliance › API keys.",
    },
    servers: [{ url: "/", description: "The address of your CRM" }],
    security: [{ apiKey: [] }],
    paths: {
      "/api/v1/leads": {
        get: {
          operationId: "listLeads", tags: ["Leads"], summary: "List or find leads", description: "Newest first. The key needs Leads: read.",
          parameters: [
            ...PAGING,
            query("email", "Only leads with this email address. Capital letters don't matter."),
            query("phone", "Only leads with this phone number, with its country code. Spaces and dashes don't matter. Write the plus sign as %2B."),
            UPDATED_SINCE,
          ],
          responses: { "200": { description: "A page of leads", ...json(listOf("Lead")) }, ...REFUSED },
        },
        post: {
          operationId: "createLead", tags: ["Leads"], summary: "Add a lead", description: "The workspace's rules for duplicates and assignment apply. A wrong email address is left out and a text that is too long is shortened; the lead is saved all the same, `warnings` says so, and what you sent is kept on the lead's timeline. The key needs Leads: create.",
          parameters: [retryKey(false)],
          requestBody: { required: true, ...json(ref("NewLead")) },
          responses: { "201": { description: "The new lead", ...captured("Lead") }, ...existed("The lead", captured("Lead")), ...REFUSED, ...NOT_ADDED },
        },
      },
      "/api/v1/opportunities": {
        get: {
          operationId: "listOpportunities", tags: ["Opportunities"], summary: "List opportunities", description: "Newest first. The key needs Opportunities: read.",
          parameters: [...PAGING, query("leadId", "Only the opportunities of this lead."), UPDATED_SINCE],
          responses: { "200": { description: "A page of opportunities", ...json(listOf("Opportunity")) }, ...REFUSED },
        },
        post: {
          operationId: "createOpportunity", tags: ["Opportunities"], summary: "Add an opportunity to a lead", description: "The key needs Opportunities: create.",
          parameters: [retryKey(false)],
          requestBody: { required: true, ...json(ref("NewOpportunity")) },
          responses: { "201": { description: "The new opportunity", ...captured("Opportunity") }, ...existed("The opportunity", captured("Opportunity")), ...REFUSED, ...NOT_ADDED },
        },
      },
      "/api/v1/opportunity-types": {
        get: {
          operationId: "listOpportunityTypes", tags: ["Opportunities"], summary: "List opportunity types and their stages", description: "Their ids go into opportunityTypeId and stageId. The key needs Opportunities: read or create.",
          responses: { "200": { description: "The types", ...json({ type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, isActive: { type: "boolean" }, stages: { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, isWon: { type: "boolean" }, isClosed: { type: "boolean" } } } } } } }) }, ...REFUSED },
        },
      },
      "/api/v1/leads-with-opportunity": {
        post: {
          operationId: "createLeadWithOpportunity", tags: ["Leads", "Opportunities"], summary: "Add a lead and its opportunity together", description: "Both or none. The key needs create for Leads and for Opportunities.",
          parameters: [retryKey(true)],
          requestBody: { required: true, ...json(ref("NewLeadWithOpportunity")) },
          responses: { "201": { description: "At least one of the two is new; `capture` of each says which", ...both }, ...existed("Both", both), ...REFUSED, ...NOT_ADDED },
        },
      },
    },
    components: {
      securitySchemes: { apiKey: { type: "http", scheme: "bearer", description: "The key's id, a full stop, and its secret, as the CRM showed them when the key was created." } },
      schemas: {
        NewLead: schemaOf(apiLeadCreate),
        NewOpportunity: schemaOf(apiOpportunityCreate),
        NewLeadWithOpportunity: schemaOf(combinedCreate),
        Lead: {
          type: "object", description: "The main fields. An answer can hold more.",
          properties: { id: { type: "string" }, name: { type: "string" }, email: text(), phone: text(), company: text(), source: text(), status: { type: "string" }, ownerId: text(), customFields: { type: "object", description: "Values of your own fields, by the name of the field in the API" }, customFieldLabels: { type: "object", description: "What each of those fields is called on the screen" }, createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" } },
        },
        Opportunity: {
          type: "object", description: "The main fields. An answer can hold more.",
          properties: { id: { type: "string" }, title: { type: "string" }, leadId: text(), leadName: { ...text(), description: "The name of its lead" }, phone: { ...text(), description: "The phone of its lead" }, email: { ...text(), description: "The email of its lead" }, opportunityTypeId: text(), stageId: text(), amount: { type: ["number", "string", "null"] }, expectedCloseDate: text(), priority: text(), ownerId: text(), customFields: { type: "object", description: "Values of your own fields, by the name of the field in the API" }, customFieldLabels: { type: "object", description: "What each of those fields is called on the screen" }, createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" } },
        },
        Page: { type: "object", properties: { total: { type: "integer", description: "How many records match in all" }, page: { type: "integer" }, last_page: { type: "integer" }, limit: { type: "integer" } } },
        Capture: {
          type: "object", description: "What happened to the record.",
          properties: { result: { type: "string", enum: ["CREATED", "UPDATED", "EXISTS"] }, message: { type: "string" }, matchedBy: { type: "string", description: "What the record was found by, when it was there already" } },
        },
        Warning: {
          type: "object", description: "Something you sent that couldn't be kept as it was.",
          properties: { field: { type: "string", enum: ["name", "email", "company", "source"] }, message: { type: "string" } },
        },
        Error: { type: "object", properties: { message: { type: "string" } } },
      },
    },
  };
}
