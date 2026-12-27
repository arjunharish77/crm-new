// What the help centre's first page puts in front of people. Addresses are "section/slug"; tests/help-lib.test.ts
// checks that every one exists.
export const HELP_ROLES = [
  {
    key: "counsellor", title: "Counsellor", guide: "start/first-day-counsellor",
    pages: ["sales/add-lead", "sales/find-leads", "sales/log-activity", "calls/make-a-call", "calls/call-outcomes", "messages/whatsapp-chat", "messages/send-email", "my-work/tasks", "sales/move-opportunity"],
  },
  {
    key: "manager", title: "Manager", guide: "start/first-day-manager",
    pages: ["reports/read-report", "reports/report-team", "my-work/approvals", "sales/bulk-actions", "sales/views", "reports/schedule-report", "calls/call-center", "settings/call-campaign-results", "reports/exports"],
  },
  {
    key: "admin", title: "Admin", guide: "start/first-day-admin",
    pages: ["settings/users", "settings/roles", "sales/import-leads", "settings/assignment-rules", "settings/email-setup", "settings/whatsapp-setup", "settings/phone-system", "settings/fields", "marketing/build-automation"],
  },
] as const;

/** Shown under the search: what people ask most, in the words they use. */
export const HELP_POPULAR = [
  { text: "Import leads", to: "sales/import-leads" },
  { text: "I forgot my password", to: "start/sign-in" },
  { text: "Why can't I see a lead?", to: "settings/record-access" },
  { text: "Send a WhatsApp message", to: "messages/whatsapp-chat" },
  { text: "Find duplicates", to: "sales/duplicate-leads" },
  { text: "Export to Excel", to: "sales/export-leads" },
] as const;
