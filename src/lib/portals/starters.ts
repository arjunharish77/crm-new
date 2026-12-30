import { makeNode, newId, type BlockSeed } from "./blocks";
import { documentSchema, type PortalDocument, type PortalPage } from "./document";
import type { PortalForm } from "./forms";
import { DEFAULT_THEME, type PortalTheme } from "./style";
import { packOf } from "./packs";

// What a new portal starts with: a complete small site that works, to change rather than to build from nothing.

export type StarterLook = { key: string; label: string; description: string; theme: PortalTheme };
const look = (key: string, label: string, description: string, colors: Partial<PortalTheme["colors"]>, rest: Partial<PortalTheme> = {}): StarterLook => ({ key, label, description, theme: { ...DEFAULT_THEME, ...rest, colors: { ...DEFAULT_THEME.colors, ...colors } } });
export const STARTER_LOOKS: StarterLook[] = [
  look("clear", "Clear", "White, blue, plain and quick to read", {}),
  look("campus", "Campus", "Deep green with serif headings", { primary: "#14532d", accent: "#b45309", surface: "#f6f7f2", border: "#d8dccf" }, { headingFont: "serif", radius: 4, buttons: { ...DEFAULT_THEME.buttons, radius: 4 }, fields: { radius: 4, look: "outline" } }),
  look("bright", "Bright", "Violet, round corners, large headings", { primary: "#6d28d9", accent: "#be185d", surface: "#f8f5ff", border: "#ddd6fe" }, { headingFont: "geometric", scale: 1.3, radius: 18, buttons: { ...DEFAULT_THEME.buttons, radius: 40 }, fields: { radius: 12, look: "outline" }, shadow: "medium" }),
  look("formal", "Formal", "Dark blue and grey, square corners", { primary: "#1e3a5f", accent: "#7c2d12", surface: "#f3f4f6", border: "#cbd5e1" }, { headingFont: "grotesque", radius: 0, buttons: { ...DEFAULT_THEME.buttons, radius: 0 }, fields: { radius: 0, look: "outline" }, shadow: "none" }),
];

const page = (title: string, path: string, kind: PortalPage["kind"], sections: BlockSeed[], extra: Partial<PortalPage> = {}): PortalPage => ({ id: newId(), title, path, kind, noindex: false, hideHeader: false, hideFooter: false, ...extra, sections: sections.map(makeNode) });
const section = (children: BlockSeed[], extra: Partial<BlockSeed> = {}): BlockSeed => ({ type: "section", props: { width: "content" }, ...extra, children });
const heading = (text: string, level = "2"): BlockSeed => ({ type: "heading", props: { text, level } });
const text = (html: string, style?: BlockSeed["style"]): BlockSeed => ({ type: "text", props: { html }, ...(style ? { style } : {}) });
const tight: BlockSeed["style"] = { base: { padding: { top: 40, bottom: 40 } }, phone: { padding: { top: 24, bottom: 24 } } };

type FieldSeed = Partial<PortalForm["steps"][number]["fields"][number]> & { key: string; type: string; label: string };
const field = (seed: FieldSeed) => ({ id: newId(), required: false, width: "half", ...seed }) as PortalForm["steps"][number]["fields"][number];
const person = () => [
  field({ key: "firstName", type: "text", label: "First name", required: true, mapTo: "lead.firstName", maxLength: 80 }),
  field({ key: "lastName", type: "text", label: "Last name", mapTo: "lead.lastName", maxLength: 80 }),
  field({ key: "email", type: "email", label: "Email", required: true, mapTo: "lead.email" }),
  field({ key: "phone", type: "phone", label: "Phone number", required: true, mapTo: "lead.phone" }),
];

function forms(packKey: string): { enquiry: PortalForm; main: PortalForm } {
  const words = packOf(packKey).words;
  const enquiry: PortalForm = {
    id: newId(), name: "Enquiry", purpose: "ENQUIRY", submitLabel: "Send", successTitle: "Thank you", successText: "We have your question and will be in touch.",
    steps: [{ id: newId(), title: "Your question", fields: [...person(), field({ key: "question", type: "textarea", label: "What would you like to know?", width: "full", maxLength: 2000 })] }],
  };
  const education: PortalForm["steps"] = [
    { id: newId(), title: "Programme", fields: [field({ key: "programme", type: "programme", label: "Programme", required: true, width: "full", mapTo: "application.programId" }), field({ key: "intake", type: "intake", label: "Intake", width: "full", mapTo: "application.intakeId" })] },
    { id: newId(), title: "About you", fields: [...person(), field({ key: "birthday", type: "date", label: "Date of birth", required: true, dateRule: "past" }), field({ key: "gender", type: "select", label: "Gender", options: [{ value: "female", label: "Female" }, { value: "male", label: "Male" }, { value: "other", label: "Other" }, { value: "not_said", label: "I'd rather not say" }] }), field({ key: "address", type: "address", label: "Address", width: "full" })] },
    { id: newId(), title: "Education", fields: [
      field({ key: "highestLevel", type: "select", label: "Highest level you have finished", mapTo: "application.educationLevel", options: [{ value: "CLASS_10", label: "Class 10" }, { value: "CLASS_12", label: "Class 12" }, { value: "BACHELORS", label: "Bachelor's degree" }, { value: "MASTERS", label: "Master's degree" }, { value: "DOCTORATE", label: "Doctorate" }] }),
      field({ key: "highestMarks", type: "number", label: "Your marks in it, in percent", min: 0, max: 100, mapTo: "application.percentage" }), field({ key: "education", type: "repeat", label: "Your education so far", width: "full", itemLabel: "Education", minItems: 1, maxItems: 6, fields: [
      field({ key: "level", type: "select", label: "Level", required: true, options: [{ value: "10", label: "Class 10" }, { value: "12", label: "Class 12" }, { value: "diploma", label: "Diploma" }, { value: "bachelor", label: "Bachelor's degree" }, { value: "master", label: "Master's degree" }] }),
      field({ key: "school", type: "text", label: "School or university", required: true }), field({ key: "year", type: "number", label: "Year finished", min: 1950, max: 2100 }), field({ key: "marks", type: "text", label: "Marks or grade", maxLength: 40 }),
    ] } as FieldSeed)] },
    { id: newId(), title: "Documents", description: "You can add these now or later.", fields: [field({ key: "photo", type: "file", label: "Photo", accept: ["jpg", "png"], width: "full" }), field({ key: "marksheet", type: "file", label: "Latest mark sheet", accept: ["pdf", "jpg", "png"], width: "full" })] },
  ];
  const request: PortalForm["steps"] = [
    { id: newId(), title: "About you", fields: person() },
    { id: newId(), title: "Your request", fields: [field({ key: "title", type: "text", label: "What is it about?", required: true, width: "full", mapTo: "opportunity.title", maxLength: 160 }), field({ key: "details", type: "textarea", label: "Tell us more", required: true, width: "full", maxLength: 4000 }), field({ key: "attachment", type: "file", label: "Files", accept: ["pdf", "jpg", "png"], maxFiles: 5, width: "full" })] },
  ];
  return { enquiry, main: { id: newId(), name: words.one === "application" ? "Application" : "Request", purpose: "SUBMISSION", submitLabel: `Send in my ${words.one}`, successTitle: `Your ${words.one} is in`, successText: "We have sent you an email. You can follow it here at any time.", declaration: "What I have written is true and complete.", steps: packKey === "education" ? education : request } };
}

export function starterDocument(input: { packKey: string; name: string; look?: string }): PortalDocument {
  const pack = packOf(input.packKey), words = pack.words, isEducation = pack.key === "education";
  const theme = (STARTER_LOOKS.find((entry) => entry.key === input.look) ?? STARTER_LOOKS[0]).theme;
  const { enquiry, main } = forms(pack.key);
  const many = words.many[0].toUpperCase() + words.many.slice(1), one = words.one[0].toUpperCase() + words.one.slice(1);
  const home = page("Home", "", "PUBLIC", [
    section([{ type: "columns", props: { stackOn: "tablet" }, style: { base: { columns: [1.2, 1], gap: 48, align: "center" } }, children: [
      { type: "box", style: { base: { gap: 20 } }, children: [heading(isEducation ? "Apply online, step by step" : "Send us your request online", "1"), text(`<p>${isEducation ? "Choose a programme, fill in your application, upload your documents and follow it here until the decision." : "Fill in the form, add your files and follow your request here."}</p>`, { base: { fontSize: 18 } }), { type: "row", children: [{ type: "button", props: { text: words.start, link: { to: "start" } } }, { type: "button", props: { text: `My ${words.many}`, look: "outline", link: { to: "signin" } } }] }] },
      { type: "box", style: { base: { padding: { top: 28, right: 28, bottom: 28, left: 28 }, background: "background", radius: 16, shadow: "medium", gap: 14 } }, children: [heading("How it works", "3"), { type: "list", props: { look: "number", items: [{ id: "a", text: "Sign in with a code. There is no password." }, { id: "b", text: isEducation ? "Choose a programme and fill in the form." : "Fill in the form." }, { id: "c", text: "Add your files. What you typed is saved." }, { id: "d", text: "Follow it here and answer our questions." }] } }] },
    ] }], { style: { base: { padding: { top: 72, bottom: 72 }, background: "surface" }, phone: { padding: { top: 40, bottom: 40 } } } }),
    ...(isEducation ? [section([heading("Programmes"), { type: "programmeList" }], { props: { width: "content", anchor: "programmes" } })] : []),
    section([heading("Questions"), { type: "accordion", props: { firstOpen: false }, children: [
      { type: "panel", props: { title: "Can I stop and go on later?" }, children: [text("<p>Yes. Everything is saved while you type. Sign in again with the same email to go on.</p>")] },
      { type: "panel", props: { title: "Which files can I send?" }, children: [text("<p>PDF, JPG and PNG.</p>")] },
    ] }], { props: { width: "narrow" } }),
    section([{ type: "columns", props: { stackOn: "phone" }, style: { base: { columns: 2, gap: 40 } }, children: [{ type: "box", children: [heading("Ask us"), text("<p>Send us your question and we will get back to you.</p>")] }, { type: "enquiryForm", props: { formId: enquiry.id } }] }], { props: { width: "content", anchor: "contact" }, style: { base: { padding: { top: 64, bottom: 64 }, background: "surface" } } }),
  ], { description: isEducation ? "Apply online and follow your application." : "Send a request online and follow it." });
  const programme = page("Programme", "programmes", "PUBLIC", [section([{ type: "programmeDetails" }])], { param: "programme" });
  const signIn = page("Sign in", "sign-in", "SIGN_IN", [section([{ type: "signIn", style: { base: { maxWidth: 460, margin: { left: 0, right: 0 }, selfAlign: "center" } } }], { style: { base: { padding: { top: 56, bottom: 56 }, background: "surface", minHeight: 520 } } })], { noindex: true });
  const overview = page(`My ${words.many}`, "my", "SIGNED_IN", [section([heading(`My ${words.many}`, "1"), { type: "mySubmissions" }], { style: tight })], { noindex: true });
  const form = page(one, words.one, "SIGNED_IN", [section([{ type: "submissionForm" }], { style: tight })], { noindex: true, param: "submission" });
  const status = page("Status", "status", "SIGNED_IN", [section([{ type: "submissionStatus" }, { type: "interview", props: { title: "Interview" } }, { type: "documents", props: { title: "Documents" } }, { type: "payments", props: { title: "Payment" } }, { type: "messages", props: { title: "Questions" } }], { style: tight })], { noindex: true, param: "submission" });
  // Where somebody lands after starting: the form, the documents and the payment together, before the pages of each.
  const journey = page(`Your ${words.one}`, `my-${words.one}`, "SIGNED_IN", [section([{ type: "journey" }, { type: "messages", props: { title: "Questions" } }], { style: tight })], { noindex: true, param: "submission" });
  const profile = page("Profile", "profile", "SIGNED_IN", [section([heading("Profile", "1"), { type: "profile" }], { props: { width: "narrow" }, style: tight })], { noindex: true });
  const privacy = page("Privacy notice", "privacy", "PUBLIC", [section([heading("Privacy notice", "1"), text("<p><strong>Replace this with your own privacy notice before you publish.</strong> Say who you are, which details you ask for and why, how long you keep them, who sees them, and how somebody can ask to see or delete them.</p>")], { props: { width: "narrow" } })]);
  const notFound = page("Page not found", "not-found", "NOT_FOUND", [section([heading("This page isn't here", "1"), text("<p>The address may be old or mistyped.</p>"), { type: "button", props: { text: "Go to the first page", link: { to: "page", pageId: home.id } } }], { props: { width: "narrow" } })], { noindex: true });
  const header = makeNode({ type: "section", props: { width: "content", name: "Header" }, style: { base: { padding: { top: 12, bottom: 12 }, background: "background", border: { width: 1, color: "border", style: "solid", sides: ["bottom"] }, sticky: true } }, children: [{ type: "row", style: { base: { gap: 24, align: "center", justify: "between" } }, children: [{ type: "logo", props: { height: 36 } }, { type: "row", style: { base: { gap: 16, align: "center" } }, children: [{ type: "menu", props: { menu: "header", look: "row" } }, { type: "languageSwitch" }, { type: "accountButton" }] }] }] });
  const footer = makeNode({ type: "section", props: { width: "content", name: "Footer" }, style: { dark: true, base: { padding: { top: 32, bottom: 32 } } }, children: [{ type: "row", style: { base: { gap: 24, align: "center", justify: "between", wrap: true } }, children: [text(`<p>${input.name.replace(/[<>&"]/g, "")}</p>`), { type: "menu", props: { menu: "footer", look: "row" } }] }] });
  const headerId = newId(), footerId = newId();
  const go = (label: string, target: PortalPage, show: "always" | "signed_in" | "signed_out" = "always") => ({ id: newId(), label, link: { to: "page" as const, pageId: target.id }, show });
  return documentSchema.parse({
    format: 1, site: { title: input.name, description: home.description, privacyPageId: privacy.id }, languages: { main: "en", others: [] }, theme,
    menus: { header: [go("Home", home), ...(isEducation ? [{ id: newId(), label: "Programmes", link: { to: "page" as const, pageId: home.id, anchor: "programmes" }, show: "always" as const }] : []), { id: newId(), label: "Contact", link: { to: "page", pageId: home.id, anchor: "contact" }, show: "signed_out" }], footer: [go("Privacy notice", privacy)], account: [go(`My ${words.many}`, overview), go("Profile", profile)] },
    headerPartId: headerId, footerPartId: footerId, parts: [{ id: headerId, name: "Header", node: header }, { id: footerId, name: "Footer", node: footer }],
    pages: [home, ...(isEducation ? [programme] : []), signIn, overview, journey, form, status, profile, privacy, notFound], forms: [main, enquiry], translations: {},
  });
}
