import { z } from "zod";
import { CAMPAIGN_CHANNEL_LABELS, campaignHref } from "@/lib/campaign-directory";
import { appBaseUrlString } from "@/lib/app-url";
import { listCampaignDirectory } from "@/lib/server/campaign-directory";
import {
  campaignStatus, listTemplates, mayReadCampaigns, mayReadTemplates, mayWriteCampaigns, openCampaign, openTemplate, saveCampaignDraft, saveTemplateDraft, templateShape, isAdmin,
} from "@/lib/server/mcp/drafts";
import { compact, pageInput, pageOf, plainId } from "@/mcp/inputs";
import { defineTool, type McpModule } from "@/mcp/types";

// Email templates and email campaigns, as drafts. There is no tool here that submits, approves, schedules,
// sends or tests, and there should never be one: that is for a person, in the CRM.

const CAMPAIGNS_ON = ["MARKETING", "COMMUNICATIONS_EMAIL_CAMPAIGNS"];
const PER_PAGE = 20;
const line = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\r\n]*$/);
const search = z.string().trim().min(2).max(100).optional().describe("A word in the name or subject");

export const draftsModule: McpModule = {
  key: "drafts",
  label: "Email templates and campaigns",
  tools: [
    defineTool({
      name: "list_email_templates",
      title: "List email templates",
      description: "The workspace's email templates with their status, 20 to a page, and for admins the merge fields an email can use. People who only make campaigns see the approved ones.",
      version: 1, level: "read", callers: ["PERSON"], permission: { allowed: mayReadTemplates },
      input: z.strictObject({ search, page: pageInput.page }),
      async run({ reader }, input) {
        const { templates, mergeFields } = await listTemplates(reader, input.search);
        const rows = templates.slice((input.page - 1) * PER_PAGE, input.page * PER_PAGE).map(compact);
        return { data: compact({ ...pageOf({ total: templates.length, page: input.page, last_page: Math.max(1, Math.ceil(templates.length / PER_PAGE)) }), templates: rows, mergeFields }), count: rows.length };
      },
    }),
    defineTool({
      name: "get_email_template",
      title: "Open an email template",
      description: "One email template: subject, text, HTML it was written in, merge fields, and whether it can still be changed.",
      version: 1, level: "read", callers: ["PERSON"], permission: { allowed: mayReadTemplates },
      input: z.strictObject({ templateId: plainId("The template's id, from list_email_templates") }),
      run: async ({ reader }, { templateId }) => ({ data: compact(templateShape(await openTemplate(reader, templateId))), count: 1 }),
    }),
    defineTool({
      name: "save_email_template_draft",
      title: "Save an email template draft",
      description: "Write a new email template as a draft, or change one that is still an unused draft. Merge fields are written {{lead_name}}; list_email_templates has them. Nothing is submitted, approved or sent: a person does that in the CRM. For a series of emails, save one template each.",
      version: 1, level: "everyday", overwrites: true, callers: ["PERSON"], permission: { allowed: isAdmin }, choices: ["purpose"],
      input: z.strictObject({
        templateId: plainId("The draft to change; leave out for a new template").optional(),
        name: line(120).optional().describe("For a new template"),
        purpose: z.enum(["MARKETING", "BUSINESS_COMMUNICATION", "TRANSACTIONAL"]).optional().describe("MARKETING unless given; campaigns need it"),
        subject: line(300).optional(),
        text: z.string().trim().min(1).max(50_000).optional().describe("The email as plain text"),
        html: z.string().trim().min(1).max(100_000).optional().describe("Optional HTML version; the CRM removes what an email may not hold. Marketing HTML needs a link to {{system.unsubscribe_url}} and the text {{system.postal_address}}; plain text gets both by itself."),
        fallbacks: z.array(z.strictObject({ field: z.string().regex(/^[a-z][a-z0-9_]{0,47}$/), text: z.string().trim().min(1).max(200) })).max(30).optional().describe("What to write where a merge field is empty, e.g. lead_name: there"),
      }),
      async run(people, input) {
        const { id, removed } = await saveTemplateDraft(people, input);
        return {
          data: compact({
            done: input.templateId ? "The draft was changed." : "The template was saved as a draft.", template: compact(templateShape(await openTemplate(people.reader, id))), removedFromHtml: removed,
            note: "It is a draft: nothing was sent. A person checks it in the CRM and submits it for approval there.",
          }),
          count: 0,
        };
      },
    }),
    defineTool({
      name: "list_campaigns",
      title: "List campaigns",
      description: "The workspace's email, WhatsApp and SMS campaigns this person may see, last changed first, with status and how many messages were sent.",
      version: 1, level: "read", callers: ["PERSON"], permission: { allowed: mayReadCampaigns }, workspaceModules: ["MARKETING"], choices: ["status", "channel"],
      input: z.strictObject({
        search, channel: z.enum(["EMAIL", "WHATSAPP", "SMS"]).optional(),
        status: z.enum(["draft", "review", "ready", "sending", "sent", "ended"]).optional().describe("review: waiting for approval; ready: approved or scheduled"),
        page: z.int().min(1).max(200).default(1),
      }),
      async run({ reader }, input) {
        const found = await listCampaignDirectory(reader as never, { search: input.search ?? "", channel: input.channel ?? null, group: input.status ?? null, page: input.page, pageSize: PER_PAGE });
        return {
          data: compact({
            ...pageOf({ total: found.total, page: input.page, last_page: Math.max(1, Math.ceil(found.total / PER_PAGE)) }),
            campaigns: found.campaigns.map((row) => compact({
              id: row.id, name: row.name, channel: CAMPAIGN_CHANNEL_LABELS[row.channel], status: campaignStatus(row.status), subject: row.subject, people: row.audience, messagesSent: row.sent, sentAt: row.sentAt,
              plannedAt: row.plannedAt, repeats: row.repeats || null, updatedAt: row.updatedAt, url: `${appBaseUrlString()}${campaignHref(row)}`,
            })),
            note: found.sources.email === "failed" || found.sources.messages === "failed" ? "Some campaigns couldn't be read just now." : null,
          }),
          count: found.campaigns.length,
        };
      },
    }),
    defineTool({
      name: "get_campaign",
      title: "Open an email campaign",
      description: "One email campaign: its text or template, who it goes to, and what a draft still needs. For an audience from a view it says how many records this person sees in it; fewer people get the email, because of consent and missing addresses.",
      version: 1, level: "read", callers: ["PERSON"], permission: { allowed: mayReadCampaigns }, workspaceModules: CAMPAIGNS_ON,
      input: z.strictObject({ campaignId: plainId("The campaign's id, from list_campaigns") }),
      run: async (people, { campaignId }) => ({ data: compact(await openCampaign(people, campaignId)), count: 1 }),
    }),
    defineTool({
      name: "save_campaign_draft",
      title: "Save an email campaign draft",
      description: "Make an email campaign as a draft, or change one that is still a draft. Its email is a marketing template, or a subject and plain text without merge fields. Its audience is a view (create_view makes one). It can't set dates, submit, approve or send: a person does that in the CRM. One campaign is one email; for a series make one draft each and tell the person that the timing between them is set in the CRM.",
      version: 1, level: "everyday", overwrites: true, callers: ["PERSON"], permission: { allowed: mayWriteCampaigns }, workspaceModules: CAMPAIGNS_ON, choices: ["audienceRecords"],
      input: z.strictObject({
        campaignId: plainId("The draft to change; leave out for a new campaign").optional(),
        name: line(200).optional(),
        notes: z.string().trim().max(2_000).optional().describe("For colleagues; not part of the email"),
        templateId: plainId("An email template's id").optional(),
        subject: line(300).optional(),
        text: z.string().trim().min(1).max(50_000).optional(),
        audienceView: plainId("A view's id from list_views. Its first tab of these records is used, also when the view changes later.").optional(),
        audienceRecords: z.enum(["LEADS", "OPPORTUNITIES"]).optional().describe("Which tab of the view; LEADS unless given"),
      }),
      async run(people, input) {
        const id = await saveCampaignDraft(people, input);
        return {
          data: {
            done: input.campaignId ? "The draft was changed." : "The campaign was saved as a draft.", campaign: compact(await openCampaign(people, id)),
            note: "It is a draft: nothing was sent or scheduled. A person chooses the sender and the time and submits it in the CRM.",
          },
          count: 0,
        };
      },
    }),
  ],
};
