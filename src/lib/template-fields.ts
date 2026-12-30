// The built-in fields a permission template can hide or make read-only, with the names people see.
// One list for the template window (Settings > Roles & permissions) and the access check, which
// names the fields hidden from a person. Custom fields are added from the workspace's own list.
export type TemplateFieldDef = { key: string; label: string; type?: string };

// A template's field rules apply to whoever has the template, workspace admins included: the code has no
// exemption for admins, and the owner decided to keep it so (decision 6, 25 Dec 2026). Said in plain words
// where the rules are set, and where a template is given to a role or a person.
export const TEMPLATE_FIELD_RULES_HELP = "Hidden and read-only fields apply to everyone who has this template, workspace admins too.";
export const TEMPLATE_ASSIGN_HINT = "A template's hidden and read-only fields apply to whoever has it, workspace admins too.";

export const TEMPLATE_BASE_FIELDS: Record<"lead" | "opportunity" | "activity" | "application", TemplateFieldDef[]> = {
    lead: [
        { key: "name", label: "Lead name", type: "Text" },
        { key: "email", label: "Email", type: "Email" },
        { key: "phone", label: "Phone", type: "Phone" },
        { key: "company", label: "Company", type: "Text" },
        { key: "source", label: "Source", type: "Dropdown" },
        { key: "status", label: "Status", type: "Dropdown" },
        { key: "score", label: "Score", type: "Number" },
        { key: "ownerId", label: "Owner", type: "User" },
        // Do-not-contact flags (owner decision 14 Dec 2026): hidden / read-only here governs the lead and
        // opportunity cards and the bulk update in Manage Leads / Manage Opportunities.
        { key: "doNotEmail", label: "Do not email", type: "Checkbox" },
        { key: "doNotCall", label: "Do not call", type: "Checkbox" },
        { key: "doNotSms", label: "Do not SMS", type: "Checkbox" },
        { key: "doNotWhatsapp", label: "Do not WhatsApp", type: "Checkbox" },
    ],
    opportunity: [
        { key: "title", label: "Opportunity title", type: "Text" },
        { key: "amount", label: "Amount", type: "Number" },
        { key: "stageId", label: "Stage", type: "Dropdown" },
        { key: "priority", label: "Priority", type: "Dropdown" },
        { key: "expectedCloseDate", label: "Expected close", type: "Date" },
        { key: "ownerId", label: "Owner", type: "User" },
    ],
    // Only the workspace's own fields: the rest of an application (its programme, stage, owner) follows the actions.
    application: [],
    activity: [
        { key: "outcome", label: "Outcome", type: "Dropdown" },
        { key: "notes", label: "Notes", type: "Long Text" },
        { key: "dueAt", label: "Due at", type: "Date" },
        { key: "completedAt", label: "Completed at", type: "Date" },
        { key: "createdBy", label: "Created by", type: "User" },
    ],
};
