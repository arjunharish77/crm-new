import type { Block, LeafBlock, RichTextDoc, RichTextInline } from "@/lib/communication-templates/block-document";
import { defaultIdSource, type IdSource } from "@/components/communications/templates/builder/block-model";

// Ready-made starting designs for the block builder (owner, 23 Dec 2026). Each one is ordinary
// blocks, so everything in it can be changed, moved or deleted. They live in the browser: no
// database change, and a workspace's own templates stay separate from these.
// `nameKey` is the template variable that holds the lead's name, when the builder could add one.

export type StarterDesign = { id: string; name: string; description: string; blocks: (nameKey: string | null, nextId?: IdSource) => Block[] };

const text = (value: string): RichTextInline => ({ type: "text", text: value });
const bold = (value: string): RichTextInline => ({ type: "text", text: value, marks: [{ type: "bold" }] });
const greeting = (nameKey: string | null): RichTextInline[] => (nameKey ? [text("Hi "), { type: "variable", attrs: { key: nameKey } }, text(",")] : [text("Hi,")]);
type Line = string | RichTextInline[] | { list: string[] };
const doc = (lines: Line[]): RichTextDoc => ({
  type: "doc",
  content: lines.map((line) => typeof line === "object" && !Array.isArray(line)
    ? { type: "bulletList" as const, content: line.list.map((item) => ({ type: "listItem" as const, content: [{ type: "paragraph" as const, content: [text(item)] }] })) }
    : { type: "paragraph" as const, content: typeof line === "string" ? [text(line)] : line }),
});

function make(nextId: IdSource) {
  return {
    heading: (value: string, level: 1 | 2 | 3 = 1, align: "left" | "center" = "left"): Block => ({ type: "heading", id: nextId(), level, content: [text(value)], align }),
    body: (lines: Line[]): Block => ({ type: "text", id: nextId(), content: doc(lines), align: "left" }),
    button: (label: string): Block => ({ type: "button", id: nextId(), label, href: "https://", backgroundColor: "#1b6c31", textColor: "#ffffff", fullWidth: false, align: "center" }),
    divider: (): Block => ({ type: "divider", id: nextId(), color: "#dadce0", thickness: 1, paddingY: 16 }),
    spacer: (height = 16): Block => ({ type: "spacer", id: nextId(), height }),
    columns: (left: Block[], right: Block[]): Block => ({ type: "columns", id: nextId(), columns: [{ blocks: left as LeafBlock[] }, { blocks: right as LeafBlock[] }], stackOnMobile: true }),
  };
}

export const STARTER_DESIGNS: StarterDesign[] = [
  {
    id: "enquiry-reply", name: "Reply to an enquiry", description: "Thanks, what happens next and a button to book a call.",
    blocks: (nameKey, nextId = defaultIdSource) => {
      const b = make(nextId);
      return [
        b.heading("Thanks for your enquiry"),
        b.body([greeting(nameKey), "Thank you for your interest in our programmes. A counsellor will call you within one working day.", [bold("What happens next")], { list: ["We call you to understand what you are looking for", "We share the fee details and the dates", "You apply online in a few minutes"] }]),
        b.button("Book a counselling call"),
        b.body(["If you have a question before then, just reply to this email.", "Admissions team"]),
      ];
    },
  },
  {
    id: "open-day", name: "Invitation to an event", description: "Date, time and place, with a button to reserve a seat.",
    blocks: (nameKey, nextId = defaultIdSource) => {
      const b = make(nextId);
      return [
        b.heading("You're invited to our open day", 1, "center"),
        b.body([greeting(nameKey), "Meet the faculty, see the campus and get your questions answered.", [bold("When: "), text("Saturday, 10 am to 1 pm")], [bold("Where: "), text("Main campus, admissions block")]]),
        b.button("Reserve my seat"),
        b.divider(),
        b.body([[bold("Bring along")], { list: ["A photo ID", "Your latest mark sheet", "A parent or guardian, if you like"] }]),
      ];
    },
  },
  {
    id: "application-received", name: "Application received", description: "Confirms the application and lists the next steps.",
    blocks: (nameKey, nextId = defaultIdSource) => {
      const b = make(nextId);
      return [
        b.heading("We've received your application"),
        b.body([greeting(nameKey), "Your application is with our admissions team. Here is what happens now.", { list: ["We check your documents within two working days", "We write to you if anything is missing", "You get the decision by email"] }]),
        b.button("View my application"),
        b.body(["Thank you for applying.", "Admissions team"]),
      ];
    },
  },
  {
    id: "fee-reminder", name: "Fee reminder", description: "Amount, due date and a button to pay.",
    blocks: (nameKey, nextId = defaultIdSource) => {
      const b = make(nextId);
      return [
        b.heading("Your fee is due soon"),
        b.body([greeting(nameKey), "This is a reminder about your fee.", [bold("Amount: "), text("₹ …")], [bold("Due date: "), text("…")]]),
        b.button("Pay now"),
        b.body(["Already paid? Please ignore this email. For help, reply to it or call the accounts office."]),
      ];
    },
  },
  {
    id: "offer", name: "Offer of admission", description: "Good news, the steps to accept and the last date.",
    blocks: (nameKey, nextId = defaultIdSource) => {
      const b = make(nextId);
      return [
        b.heading("Congratulations!", 1, "center"),
        b.body([greeting(nameKey), "We are happy to offer you a seat. To keep it:", { list: ["Accept the offer with the button below", "Pay the admission fee", "Upload the documents we still need"] }, [bold("Last date to accept: "), text("…")]]),
        b.button("Accept my offer"),
        b.body(["We look forward to welcoming you.", "Admissions team"]),
      ];
    },
  },
  {
    id: "newsletter", name: "Newsletter", description: "A headline, two stories side by side and one button.",
    blocks: (nameKey, nextId = defaultIdSource) => {
      const b = make(nextId);
      return [
        b.heading("This month on campus", 1, "center"),
        b.body([greeting(nameKey), "Here is what is new this month."]),
        b.columns([b.heading("First story", 3), b.body(["Two or three lines about it."])], [b.heading("Second story", 3), b.body(["Two or three lines about it."])]),
        b.divider(),
        b.button("Read more"),
      ];
    },
  },
];
