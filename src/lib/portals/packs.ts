// What a portal is for. The base (pages, sign-in, forms, files, fees, messages) knows nothing of an industry; a pack
// says what a submission is about, where its answers go in the CRM and what it is called. The server half of each
// pack is in src/lib/server/portals/packs/. A new industry is a new entry here and a new file there.

export type MapTarget = { key: string; label: string; group: string; types?: string[] };
export type PortalPack = {
  key: string; label: string; description: string;
  /** What a fee or a discount can be limited to: the subject of a submission it looks at. */
  feeSubject: "programId" | "opportunityTypeId";
  /** What the person sends in, in their words. */
  words: { one: string; many: string; start: string };
  /** The CRM modules this pack writes to (Settings › Modules keys). */
  modules: string[];
  mapTargets: MapTarget[];
  /** The record it becomes: the workspace's own fields of it are `<record>.custom.<key>`. */
  record: "application" | "opportunity";
};

const LEAD_TARGETS: MapTarget[] = [
  { key: "lead.firstName", label: "First name", group: "Lead" }, { key: "lead.lastName", label: "Last name", group: "Lead" }, { key: "lead.name", label: "Full name", group: "Lead" },
  { key: "lead.email", label: "Email", group: "Lead", types: ["email"] }, { key: "lead.phone", label: "Phone", group: "Lead", types: ["phone"] },
];

export const PORTAL_PACKS: PortalPack[] = [
  {
    key: "education", label: "Admissions", feeSubject: "programId", description: "People apply for a programme of your catalogue. Each one becomes a lead and an application.",
    words: { one: "application", many: "applications", start: "Start your application" }, modules: ["PRODUCT_CATALOG"], record: "application",
    mapTargets: [...LEAD_TARGETS, { key: "application.programId", label: "Programme", group: "Application", types: ["programme"] }, { key: "application.intakeId", label: "Intake", group: "Application", types: ["intake"] },
      { key: "application.educationLevel", label: "Education, for eligibility", group: "Application", types: ["select", "radio"] }, { key: "application.percentage", label: "Marks in percent, for eligibility", group: "Application", types: ["number"] }, { key: "application.entranceExams", label: "Entrance exams taken, for eligibility", group: "Application", types: ["multiselect", "select", "radio", "text"] }],
  },
  {
    key: "request", label: "Requests", feeSubject: "opportunityTypeId", description: "People send you a request with a form, files and a fee. Each one becomes a lead and an opportunity.",
    words: { one: "request", many: "requests", start: "Start your request" }, modules: ["OPPORTUNITIES"], record: "opportunity",
    mapTargets: [...LEAD_TARGETS, { key: "opportunity.title", label: "Name of the opportunity", group: "Opportunity" }, { key: "opportunity.value", label: "Value", group: "Opportunity", types: ["number"] }],
  },
];
export const packOf = (key: string): PortalPack => PORTAL_PACKS.find((pack) => pack.key === key) ?? PORTAL_PACKS[1];
export const isPackKey = (key: string) => PORTAL_PACKS.some((pack) => pack.key === key);
