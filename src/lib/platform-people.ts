import { formatWorkspaceDateTime } from "@/lib/date-format";

// What Super Admin › People shows about a person, and the words for why they can't sign in.
export const PEOPLE_MIN_LETTERS = 3;

export type PersonFound = {
  id: string; name: string; email: string; role: string | null;
  workspace: { id: string; name: string; suspended: boolean } | null;
  active: boolean; deleted: boolean; twoStep: boolean; mustChangePassword: boolean;
  /** Also a Super Admin: never invited or reset from this page (but unlocked, like anybody). */
  platformAdmin: boolean;
  lastSignInAt: string | null;
  /** Until when this person can't sign in at some place, after too many wrong passwords or codes. */
  lockedUntil: string | null;
  invitation: "PENDING" | "EXPIRED" | "ACCEPTED" | "REVOKED" | "SUPERSEDED" | null;
};

/** The one thing to know first, with what helps. The order is the order in which sign-in refuses. */
export function signInState(person: PersonFound): { tone: "success" | "warning" | "danger" | "neutral"; label: string; help: string } {
  if (person.deleted) return { tone: "neutral", label: "Deleted", help: "This account was deleted." };
  if (!person.active) return { tone: "danger", label: "Switched off", help: "An admin of the workspace can switch this person on again under Users." };
  if (person.workspace?.suspended) return { tone: "danger", label: "Workspace suspended", help: "Nobody can sign in until the workspace is unsuspended." };
  if (person.lockedUntil) return { tone: "warning", label: "Locked", help: `After too many wrong passwords or codes, until ${formatWorkspaceDateTime(person.lockedUntil)}. A new password ends it, and so does Unlock in the menu.` };
  if (person.invitation === "PENDING") return { tone: "warning", label: "Invited", help: "The invitation is still open. The person has to use the link in the email." };
  if (person.invitation === "EXPIRED" && !person.lastSignInAt) return { tone: "warning", label: "Invitation ran out", help: "Send it again from the menu, or an admin of the workspace can under Users." };
  if (person.invitation === "REVOKED" && !person.lastSignInAt) return { tone: "warning", label: "Invitation withdrawn", help: "Send a new one from the menu, or an admin of the workspace can under Users." };
  if (person.mustChangePassword) return { tone: "warning", label: "Has to choose a password", help: "The CRM asks for a new password at the next sign-in." };
  return { tone: "success", label: "Can sign in", help: person.twoStep ? "Also needs the code from the authenticator app." : "" };
}

/** What Super Admin can do for this person, the same rules the server checks. */
export function peopleActions(person: PersonFound): { resendInvitation: boolean; resetTwoFactor: boolean; unlock: boolean } {
  const reachable = !!person.workspace && !person.deleted && !person.platformAdmin;
  return {
    resendInvitation: reachable && person.active && !person.workspace!.suspended && !!person.invitation && person.invitation !== "ACCEPTED",
    resetTwoFactor: reachable && person.twoStep,
    unlock: !person.deleted && !!person.lockedUntil,
  };
}
