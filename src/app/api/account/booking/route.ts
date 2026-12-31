import { staffRoute } from "@/lib/server/booking/http";
import { assertStaff } from "@/lib/server/booking/staff";
import { createPage, hostSettings, ownPage, readyWays, saveHost, savePage, typeChoices, type BookingUser } from "@/lib/server/booking/pages";

const mine = async (user: BookingUser) => {
  const [page, host, opportunityTypes, ready] = await Promise.all([ownPage(user.tenantId, user.id), hostSettings(user.tenantId, user.id), typeChoices(user.tenantId), readyWays(user.tenantId)]);
  return { page, host, opportunityTypes, ready };
};
/** My account, "Booking page": the person's own page, meeting link and days off. */
export const GET = (request: Request) => staffRoute(request, async (user) => { await assertStaff(user); return mine(user); });
/** The link and days off first: a page that offers meetings needs the link. */
export const PUT = (request: Request) => staffRoute(request, async (user, body) => {
  await assertStaff(user);
  const { host, page } = (body ?? {}) as { host?: unknown; page?: Record<string, unknown> };
  if (host) await saveHost(user, user.id, host);
  if (page) {
    const own = await ownPage(user.tenantId, user.id);
    if (own) await savePage(user, own.id, page);
    else { const { version: _version, ...first } = page; await createPage(user, { ...first, kind: "PERSON", userId: user.id }); }
  }
  return mine(user);
});
