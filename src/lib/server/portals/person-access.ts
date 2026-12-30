import { HIDDEN_NAME, hiddenContactFields } from "@/lib/server/record-privacy";
import type { PortalUser } from "./access";

// A person of a portal is a lead of the CRM: a name, email or phone number that is hidden from somebody on the lead is
// hidden from them here as well.

export const isLeadNameHidden = (user: PortalUser) => hiddenContactFields(user as never).name;
export function shownPerson(user: PortalUser, person: { name: string | null; email: string | null; phone: string | null }): { name: string; email: string | null; phone: string | null } {
  const hidden = hiddenContactFields(user as never), email = hidden.email ? null : person.email, phone = hidden.phone ? null : person.phone;
  return { name: hidden.name ? HIDDEN_NAME : person.name?.trim() || email || phone || "No name", email, phone };
}
