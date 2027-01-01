import { z } from "zod";
import { MOST_A_DAY } from "@/lib/entry-hold";
import { isPhoneCountry } from "@/lib/phone-client";
import { requireTenantAdmin } from "@/lib/server/auth";
import { entryLimitsOf, saveEntryLimits } from "@/lib/server/entry-held";
import { route } from "@/lib/server/route";

// How many messages and calls public entries without a code may set off on a day, today's use, and the countries besides
// the workspace's own that get codes by SMS and WhatsApp (ATK-03). Workspace admins only; a change is in the audit log.
const aDay = z.number({ error: "Enter a whole number." }).int("Enter a whole number.").min(0, "Enter 0 or more.").max(MOST_A_DAY, `Enter at most ${MOST_A_DAY.toLocaleString("en-IN")}.`);
const limits = z.strictObject({
  messagesPerDay: aDay, callsPerDay: aDay,
  codeCountries: z.array(z.string().refine(isPhoneCountry, "Choose countries from the list.")).max(250),
});

export const GET = route({ guard: requireTenantAdmin, workspace: true, failed: "The limits couldn't be loaded" }, ({ user }) => entryLimitsOf(user.tenantId));

export const PUT = route(
  { guard: requireTenantAdmin, workspace: true, body: limits, labels: { messagesPerDay: "Messages a day", callsPerDay: "Calls a day", codeCountries: "Countries" }, failed: "The limits couldn't be saved" },
  ({ user, body }) => saveEntryLimits(user, body),
);
