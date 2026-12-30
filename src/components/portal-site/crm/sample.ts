import type { PortalForm } from "@/lib/portals/forms";
import { journeyOf } from "@/lib/portals/journey";
import type { SiteCharge, SiteDocument, SiteInterview, SiteProgramme, SiteSubmissionDetail } from "@/lib/portals/site-types";
import type { PortalSite } from "../context";

// What the builder and the private preview show where a real portal has somebody's own data. Made up, all of it.

export const SAMPLE_PROGRAMMES: SiteProgramme[] = [
  { id: "sample-a", name: "Bachelor of Business Administration", university: "Sample University", level: "UNDERGRADUATE", months: 36, description: "Management, marketing, finance and people skills, with a project in every year.", intakes: [{ id: "a1", name: "July 2027", startsOn: "2027-07-01", closesOn: "2027-05-31", isOpen: true }], courses: [{ id: "c1", name: "Marketing" }, { id: "c2", name: "Finance" }], documents: [{ name: "Class 12 marksheet", required: true }, { name: "Photo", required: true }], eligibility: ["At least Class 12", "50% or more"] },
  { id: "sample-b", name: "Master of Computer Applications", university: "Sample University", level: "POSTGRADUATE", months: 24, description: "Software, data and networks for graduates.", intakes: [{ id: "b1", name: "January 2027", startsOn: "2027-01-10", closesOn: "2026-12-01", isOpen: false }, { id: "b2", name: "July 2027", startsOn: "2027-07-01", closesOn: null, isOpen: true }], courses: [], documents: [{ name: "Degree certificate", required: true }], eligibility: ["At least Bachelor's degree"] },
  { id: "sample-c", name: "Diploma in Digital Marketing", university: "Sample College", level: "DIPLOMA", months: 6, description: "Search, social and content, with live campaigns.", intakes: [], courses: [], documents: [], eligibility: [] },
];

export const SAMPLE_CHARGES: SiteCharge[] = [
  { id: "a", submissionId: "sample", feeId: "a", part: 0, opensForm: false, name: "Application fee", amountMinor: 150_000, discountMinor: 0, taxMinor: 0, payableMinor: 150_000, paidMinor: 0, currency: "INR", dueOn: null, state: "DUE", needed: true, canPay: true, receipts: [] },
  { id: "b", submissionId: "sample", feeId: "b", part: 0, opensForm: false, name: "Registration fee", amountMinor: 2_500_000, discountMinor: 0, taxMinor: 0, payableMinor: 2_500_000, paidMinor: 2_500_000, currency: "INR", dueOn: null, state: "PAID", needed: false, canPay: false, receipts: [{ id: "r", number: "RCT/26-27/00001", kind: "RECEIPT", issuedAt: "2026-12-01T00:00:00Z" }] },
];
const DOCUMENTS: SiteDocument[] = [
  { key: "a", name: "Photo", description: null, required: true, state: "ACCEPTED", reason: null, accept: ["jpg", "png"], maxFiles: 1, canUpload: false, waits: null, files: [{ id: "f1", fieldKey: "a", fileName: "photo.jpg", byteSize: 240_000, createdAt: "2026-12-01T06:00:00Z", state: "ACCEPTED", reason: null }] },
  { key: "b", name: "Marksheet", description: "Both sides, easy to read", required: true, state: "REFUSED", reason: "The second page is missing", accept: ["pdf", "jpg", "png"], maxFiles: 2, canUpload: true, waits: null, files: [{ id: "f2", fieldKey: "b", fileName: "marksheet.pdf", byteSize: 900_000, createdAt: "2026-12-01T06:00:00Z", state: "REFUSED", reason: "The second page is missing" }] },
  { key: "c", name: "Transfer certificate", description: null, required: false, state: "MISSING", reason: null, accept: ["pdf", "jpg", "png"], maxFiles: 1, canUpload: true, waits: null, files: [] },
];

export const SAMPLE_INTERVIEW: SiteInterview = { state: "OPEN", minutes: 30, text: "", canBook: true, booking: null };
export const SAMPLE_TIMES = ["2027-01-11T04:30:00.000Z", "2027-01-11T05:00:00.000Z", "2027-01-11T05:30:00.000Z", "2027-01-11T09:00:00.000Z", "2027-01-12T06:00:00.000Z"];

const EMPTY_FORM = { id: "sample", name: "Form", purpose: "SUBMISSION", steps: [{ id: "sample-1", title: "Your details", fields: [] }], submitLabel: "Submit", successTitle: "Thank you", successText: "" } as PortalForm;
export function sampleSubmission(site: PortalSite): SiteSubmissionDetail {
  const form = site.document.forms.find((entry) => entry.purpose === "SUBMISSION") ?? EMPTY_FORM, isEducation = site.pack.key === "education";
  return {
    id: "sample", number: 1042, title: isEducation ? "Bachelor of Business Administration, July 2027" : "Sample request", state: "IN_PROGRESS", progress: 40, formId: form.id, formName: form.name, status: { label: "Under review", text: "We look at your papers. This usually takes three days." },
    createdAt: "2026-12-01T06:00:00Z", submittedAt: null, updatedAt: "2026-12-02T06:00:00Z", lastStep: null, todo: [{ kind: "DOCUMENT", text: "Upload again: Marksheet" }, { kind: "PAYMENT", text: "Pay: Application fee" }], unreadMessages: 1, byPartner: false,
    form, answers: {}, revision: 1, openSections: form.steps.map((step) => step.id), reopenNote: null, canEdit: true, canSubmit: true, canWithdraw: true, files: [],
    documents: DOCUMENTS, feeFirst: null, canChooseAgain: false, unpaidFees: [], backNote: null, canTakeBack: false, interview: null, facts: [],
    ...journeyOf({ state: "IN_PROGRESS", isPartner: false, form, answers: {}, files: {}, documents: DOCUMENTS, charges: SAMPLE_CHARGES, editable: new Set(form.steps.map((step) => step.id)), needsProgramme: false, formHref: null }),
    timeline: [{ id: "t2", at: "2026-12-02T06:00:00Z", title: "Under review", text: "We look at your papers. This usually takes three days." }, { id: "t1", at: "2026-12-01T06:00:00Z", title: "Sent in", text: null }], subject: {},
  };
}
