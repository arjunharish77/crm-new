import type { MessageDoc } from "@/lib/internal-tickets/message-doc";
import type { QuestionType, TargetKind, TicketPriority, TicketQuestion, TicketVisibility } from "@/lib/internal-tickets/category";

// What /api/internal-tickets answers with, shared by the server and the screens.

export const TICKET_STATUSES = ["WAITING_APPROVAL", "OPEN", "IN_PROGRESS", "WAITING_RAISER", "RESOLVED", "CLOSED", "REJECTED", "CANCELLED"] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];
export const STATUS_LABELS: Record<TicketStatus, string> = {
    WAITING_APPROVAL: "Waiting for approval", OPEN: "Open", IN_PROGRESS: "In progress", WAITING_RAISER: "Waiting for raiser",
    RESOLVED: "Resolved", CLOSED: "Closed", REJECTED: "Rejected", CANCELLED: "Cancelled",
};
/** Being worked on: its deadline counts and it can be assigned. */
export const WORKING_STATUSES: readonly TicketStatus[] = ["OPEN", "IN_PROGRESS", "WAITING_RAISER"];
/** Over: nothing on it can be changed. */
export const ENDED_STATUSES: readonly TicketStatus[] = ["CLOSED", "REJECTED", "CANCELLED"];

export const TICKET_TABS = ["raised", "assigned", "approvals", "team", "following", "all"] as const;
export type TicketTab = (typeof TICKET_TABS)[number];
export const TAB_LABELS: Record<TicketTab, string> = { raised: "Raised by me", assigned: "Assigned to me", approvals: "To approve", team: "My team", following: "Following", all: "All" };

export const TICKET_LINK_TYPES = ["LEAD", "OPPORTUNITY", "APPLICATION", "CASE"] as const;
export type TicketLinkType = (typeof TICKET_LINK_TYPES)[number];
export const LINK_TYPE_LABELS: Record<TicketLinkType, string> = { LEAD: "Lead", OPPORTUNITY: "Opportunity", APPLICATION: "Application", CASE: "Case" };

export const ticketCode = (number: number) => `IT-${number}`;
export const ticketPath = (id: string) => `/dashboard/internal-tickets/${id}`;

export type TicketPerson = { id: string; name: string };
export type TicketPersonChoice = TicketPerson & { away: boolean };

export type TicketLink = {
    type: TicketLinkType;
    id: string;
    /** The record's name as this person may see it; null when they can't open it or its name is hidden from them. */
    label: string | null;
    canOpen: boolean;
};

export type TicketListItem = {
    id: string; number: number; code: string; subject: string;
    status: TicketStatus; priority: TicketPriority;
    category: { id: string; name: string };
    visibility: TicketVisibility;
    raiser: TicketPerson | null; raisedFor: TicketPerson | null; handler: TicketPerson | null;
    /** The team it was assigned to; null while it is with the category's own people. */
    team: string | null;
    link: TicketLink | null;
    /** When it should be solved; null with no deadline, while waiting for the raiser, and once resolved. */
    solveDueAt: string | null;
    late: boolean;
    reopenCount: number;
    unread: boolean;
    /** This person is on the side that handles it. */
    handling: boolean;
    createdAt: string; lastActivityAt: string; resolvedAt: string | null; closedAt: string | null;
};
export type TicketList = { items: TicketListItem[]; total: number; page: number; limit: number };

export type TicketSummary = {
    /** Tickets with something unread for this person: the number on the menu. */
    unread: number;
    /** Open tickets behind each tab. */
    tabs: Record<Exclude<TicketTab, "all">, number>;
    canRaise: boolean; canReassign: boolean; isAdmin: boolean;
    /** Live signals: any ticket changed; something for this person changed. */
    refs: { list: string; mine: string };
};

export type TicketFile = { id: string; filename: string; contentType: string | null; byteSize: number };

export type TicketAnswer = {
    questionId: string; label: string; type: QuestionType;
    value: string | number | boolean | null;
    /** Filled in from a lead's field that this person's role hides. */
    hidden: boolean;
    files: TicketFile[];
};

/** The people, teams and sales groups a ticket can be assigned to. */
export type AssignChoices = { people: Array<TicketPersonChoice & { inTeam: boolean }>; teams: Array<{ kind: "CATEGORY" | "TEAM" | "GROUP"; id: string | null; name: string }> };

/** What this person may do on this ticket now. The server checks each again. */
export type TicketRights = {
    reply: boolean; note: boolean; take: boolean; reassign: boolean; setPriority: boolean;
    waitForRaiser: boolean; carryOn: boolean; resolve: boolean;
    confirm: boolean; reopen: boolean; cancel: boolean; followUp: boolean;
    decide: boolean; changeApprover: boolean; sendAgain: boolean;
    follow: boolean; unfollow: boolean; addFollower: boolean;
};

export type LeadCardRow = { label: string; value: string };

export type TicketDetail = TicketListItem & {
    teamNotes: boolean;
    questions: TicketQuestion[];
    answers: TicketAnswer[];
    leadCard: LeadCardRow[];
    approval: { waiting: boolean; approvers: TicketPerson[]; askedAt: string | null; decidedAt: string | null; decidedBy: TicketPerson | null } | null;
    firstReplyDueAt: string | null; firstRepliedAt: string | null;
    /** With working hours, what is left when the raiser answers. */
    solveMinutesLeft: number | null;
    resolution: { note: string; at: string; by: TicketPerson | null; closesAt: string | null } | null;
    closedByItself: boolean;
    reopenUntil: string | null;
    followers: TicketPerson[];
    followUpOf: { id: string; code: string; subject: string } | null;
    followUps: Array<{ id: string; code: string; subject: string; status: TicketStatus }>;
    can: TicketRights;
    refs: { ticket: string; writing: string };
};

export type TicketEventName =
    | "RAISED" | "SHARED_OUT" | "NOBODY_FREE" | "NO_ONE_WITH_SKILL" | "TAKEN" | "REASSIGNED" | "PRIORITY" | "WAITING" | "CARRIED_ON" | "ANSWERED" | "RESOLVED" | "CONFIRMED" | "CLOSED_BY_ITSELF"
    | "REOPENED" | "CANCELLED" | "APPROVAL_ASKED" | "APPROVED" | "REJECTED" | "APPROVERS_CHANGED" | "SENT_AGAIN" | "FOLLOWER_ADDED" | "FOLLOWER_REMOVED" | "HANDLER_LEFT" | "FIRST_REPLY_MISSED" | "SOLVE_MISSED";
export type TicketEvent = {
    event: TicketEventName;
    /** Shown to the handling side only. */
    teamOnly?: boolean;
    to?: string; from?: string; names?: string[]; reason?: string; priority?: TicketPriority; previous?: TicketPriority;
};

export type TicketMessage = {
    id: string;
    kind: "MESSAGE" | "NOTE" | "EVENT";
    author: TicketPerson | null;
    mine: boolean;
    body: MessageDoc | null;
    event: TicketEvent | null;
    files: TicketFile[];
    createdAt: string;
    edited: boolean; deleted: boolean;
    canEdit: boolean; canDelete: boolean;
    /** An admin may read how it was before. */
    canSeeEarlier: boolean;
};
export type TicketMessages = { items: TicketMessage[]; hasOlder: boolean };
export type TicketWriting = { people: TicketPerson[] };

/** A category as the "Raise ticket" window needs it. */
export type RaiseCategory = {
    id: string; name: string; description: string | null; visibility: TicketVisibility;
    questions: TicketQuestion[];
    raiserChooses: boolean;
    needsApproval: boolean;
    /** The working minutes it normally takes, by priority; null without a deadline. */
    solveMinutes: Record<TicketPriority, number | null>;
    workingHours: boolean;
};

/** A category as the settings page needs it. */
export type SettingsCategory = {
    id: string; name: string; description: string | null; position: number; isActive: boolean; visibility: TicketVisibility;
    config: import("@/lib/internal-tickets/category").CategoryConfig;
    targets: Array<{ kind: TargetKind; targetId: string; weight: number; name: string }>;
    named: TicketPerson[]; approvers: TicketPerson[];
    tickets: number; openTickets: number;
};

/** One line of the chat for something that happened. `who` is the person's name, or "The CRM". */
export function eventSentence(event: TicketEvent, who: string): string {
    const because = event.reason ? `: ${event.reason}` : "";
    switch (event.event) {
        case "RAISED": return event.to ? `${who} raised this ticket for ${event.to}` : `${who} raised this ticket`;
        case "SHARED_OUT": return `Assigned to ${event.to}`;
        case "NOBODY_FREE": return "Nobody was free, so it waits in the team's list";
        case "NO_ONE_WITH_SKILL": return "Nobody in the team has the skill set for this category, so everyone in it took turns";
        case "TAKEN": return event.from ? `${who} took it over from ${event.from}` : `${who} took this ticket`;
        case "REASSIGNED": return `${who} assigned it to ${event.to}${event.from ? ` instead of ${event.from}` : ""}${because}`;
        case "PRIORITY": return `${who} changed the priority from ${label(event.previous)} to ${label(event.priority)}`;
        case "WAITING": return `${who} is waiting for an answer. The deadline is paused`;
        case "CARRIED_ON": return `${who} started the deadline again`;
        case "ANSWERED": return `${who} answered, so the deadline counts again`;
        case "RESOLVED": return `${who} marked it resolved${because}`;
        case "CONFIRMED": return `${who} confirmed it's solved. The ticket is closed`;
        case "CLOSED_BY_ITSELF": return "Closed by itself, as nobody reopened it";
        case "REOPENED": return `${who} reopened it${because}`;
        case "CANCELLED": return `${who} cancelled this ticket${because}`;
        case "APPROVAL_ASKED": return `Waiting for ${joined(event.names)} to approve`;
        case "APPROVED": return `${who} approved it${because}`;
        case "REJECTED": return `${who} said no${because}`;
        case "APPROVERS_CHANGED": return `${who} asked ${joined(event.names)} to approve instead`;
        case "SENT_AGAIN": return `${who} changed it and sent it again`;
        case "FOLLOWER_ADDED": return `${who} added ${joined(event.names)} as a follower`;
        case "FOLLOWER_REMOVED": return `${who} took ${joined(event.names)} off the followers`;
        case "HANDLER_LEFT": return `${event.from ?? "The person handling it"} no longer works here, so it was shared out again`;
        case "FIRST_REPLY_MISSED": return "The time for a first reply has passed";
        case "SOLVE_MISSED": return "The time to solve it has passed";
    }
}
const label = (priority?: TicketPriority) => (priority ? priority.charAt(0) + priority.slice(1).toLowerCase() : "");
const joined = (names: string[] = []) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}` : names[0] ?? "someone");

/** A name for a button: the whole name, or the first word of a long one. */
export const nameForButton = (name: string) => (name.length <= 20 ? name : name.split(" ")[0]);
