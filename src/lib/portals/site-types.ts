import type { PortalDocument, PortalPlaces } from "./document";
import type { Answers, PortalForm } from "./forms";
import type { PortalPack } from "./packs";

// What travels between a portal's pages and its own API (/api/portal/*). Only what the signed-in person may see: no
// owner, note, score, internal stage name or id of a CRM user is ever in here.

export type SiteMode = "live" | "staging" | "preview" | "builder";
export type SiteAccount = { id: string; name: string; email: string | null; phone: string | null; emailVerified: boolean; phoneVerified: boolean; kind: "PERSON" | "PARTNER"; locale: string | null };
export type SiteProgramme = {
  id: string; name: string; university: string | null; /** CERTIFICATE, DIPLOMA, UNDERGRADUATE, POSTGRADUATE or DOCTORATE; the page has the words. */ level: string | null; months: number | null; description: string | null;
  intakes: Array<{ id: string; name: string; startsOn: string | null; closesOn: string | null; isOpen: boolean }>;
  courses: Array<{ id: string; name: string }>; documents: Array<{ name: string; required: boolean }>; eligibility: string[];
};
export type SiteSubmissionState = "IN_PROGRESS" | "WAITING_CONFIRM" | "WAITING_PAYMENT" | "SUBMITTED" | "REOPENED" | "WITHDRAWN" | "CLOSED";
export type SiteSubmission = {
  id: string; number: number; title: string; state: SiteSubmissionState; progress: number; formId: string; formName: string;
  /** Wording for where it stands (the portal's own words for a stage). */
  status: { label: string; text: string | null }; createdAt: string; submittedAt: string | null; updatedAt: string; lastStep: string | null;
  /** Number of things the person has to do, and the first of them in words. */
  todo: Array<{ kind: "FORM" | "DOCUMENT" | "PAYMENT" | "CONFIRM" | "ANSWER" | "INTERVIEW"; text: string }>;
  unreadMessages: number; byPartner: boolean;
};
export type SiteFile = { id: string; fieldKey: string; fileName: string; byteSize: number; createdAt: string; state: "CHECKING" | "READY" | "ACCEPTED" | "REFUSED" | "UNSAFE"; reason: string | null };
export type SiteDocument = { key: string; name: string; description: string | null; required: boolean; state: "MISSING" | "CHECKING" | "SENT" | "ACCEPTED" | "REFUSED" | "EXPIRED"; reason: string | null; accept: string[]; maxFiles: number; canUpload: boolean; files: SiteFile[]; /** Why nothing can be uploaded here yet: what has to be paid or finished first. */ waits: string | null };
export type SiteTimelineEntry = { id: string; at: string; title: string; text: string | null };
export type SiteSubmissionDetail = SiteSubmission & { form: PortalForm; answers: Answers; revision: number; openSections: string[]; reopenNote: string | null; canEdit: boolean; canSubmit: boolean; canWithdraw: boolean; files: SiteFile[]; documents: SiteDocument[]; timeline: SiteTimelineEntry[]; subject: Record<string, string>;
  /** The form is closed until this is paid, in words. Null: it is open, or closed for another reason. */
  feeFirst: string | null;
  /** The form is closed by a fee, and the programme or intake chosen in it may still be another one. */
  canChooseAgain: boolean;
  /** Fees asked for and not settled: steps can wait for them. */
  unpaidFees: Array<{ id: string; name: string }>;
  /** Why it came back to be changed instead of being sent in by itself. */
  backNote: string | null;
  /** It waits for a payment, and this person may take it back to change something. */
  canTakeBack: boolean;
  cards: SiteCard[]; send: SiteSend | null;
  interview: SiteInterview | null;
  /** Fields of the CRM the workspace chose to show here. */
  facts: SiteFact[];
};
/** DAY and TIME: a moment to write in the page's language. YESNO: "yes" or "no". */
export type SiteFact = { label: string; kind: "TEXT" | "DAY" | "TIME" | "YESNO"; value: string };
/** `alone`: staff send it in themselves; else the person confirms it. `canTell`: there is an address for the message about that. */
export type SiteStaff = { mode: "VIEW" | "FILL"; name: string; until: string; submissionId: string | null; alone: boolean; canTell: boolean };
/** One part of the way: what it is, how far it is, and what to do next, in words. `href`: where that is done; null: on the page that shows the cards. */
export type SiteCard = { kind: "FORM" | "DOCUMENTS" | "PAYMENT" | "INTERVIEW"; state: "TODO" | "WAITING" | "DONE"; progress: number; done: number; of: number; text: string; href: string | null };
export type SiteMissing = { kind: "FORM" | "DOCUMENT" | "PAYMENT"; text: string; stepId?: string };
/** Sending in: what is missing, that it can be sent now, or that only the payment is missing. WAITING: it was asked for and waits for the payment. */
export type SiteSend = { state: "MISSING" | "READY" | "WHEN_PAID" | "WAITING"; missing: SiteMissing[] };
export type SiteMessage = { id: string; from: "PERSON" | "STAFF"; author: string; body: string; createdAt: string };
export type SiteFee = { id: string; name: string; description: string | null; amountMinor: number; currency: string; when: string };
export type SiteCharge = { id: string; submissionId: string; feeId: string; /** 0: the whole fee; 1, 2 …: that instalment. */ part: number; /** The form opens once it is settled. */ opensForm: boolean; name: string; amountMinor: number; discountMinor: number; taxMinor: number; payableMinor: number; paidMinor: number; currency: string; dueOn: string | null; state: "DUE" | "LATE" | "PARTLY_PAID" | "PAID" | "WAIVED" | "CANCELLED" | "REFUNDED" | "CHECKING"; needed: boolean; canPay: boolean; receipts: Array<{ id: string; number: string; kind: "RECEIPT" | "TAX_INVOICE" | "CREDIT_NOTE"; issuedAt: string }> };

/** Everything a page is drawn from. `account` is null for somebody who isn't signed in. */
export type SitePage = {
  /** Other pages come without their blocks; this says which one is for what. Missing in the builder, which has them all. */
  places?: PortalPlaces;
  mode: SiteMode; portalId: string; /** The workspace's own clock: every day and hour on the page. */ timeZone: string; pack: Pick<PortalPack, "key" | "words">; document: PortalDocument; pageId: string; param: string | null; language: string;
  account: SiteAccount | null;
  /** A staff member looks at this as that person, or fills one in for them. */
  staff?: SiteStaff | null;
  signIn: { mode: "EMAIL" | "EMAIL_PLUS" | "EITHER"; phoneChannel: "WHATSAPP" | "SMS"; consentText: string; marketingText: string | null; guardianAge: number; guardianText: string };
  uploads: { open: boolean; maxMb: number }; questions: boolean; partner: { mode: "OFF" | "LINK" | "FILL_CONFIRM" | "SUBMIT" };
};
/** The online interview of one submission; null on its page when there is nothing to say yet. */
export type SiteInterview = {
  state: "OPEN" | "BOOKED" | "DONE" | "MISSED"; minutes: number; text: string; canBook: boolean;
  booking: { startsAt: string; endsAt: string; when: string; with: string | null; meetingUrl: string | null; canChange: boolean; why: string | null; changesLeft: number; changeUntil: string } | null;
};
