import { z } from "zod";
import { BOOKING_KINDS, KIND_WORDS, PROOF_WAYS, type BookingKind, type BookingStatus, type ProofWay } from "@/lib/booking/settings";
import { changeRules, isZone, pickHost } from "@/lib/booking/times";
import { queryOne, queryOneAsSystem, type Queryable } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { calendarFile } from "@/lib/portals/interviews";
import { parsePhone } from "@/lib/phone";
import type { PublicTenantBranding } from "@/lib/tenant-branding";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { phoneFor } from "@/lib/server/portals/people";
import { getOwnPublicBranding } from "@/lib/server/tenant-branding-read";
import { actorFor, addWhatWasMissing, captureVisitor, findVisitor, firstNameOf, inOneGo, markLinkUsed, visitorByLink, type KnownVisitor, type Newcomer } from "./people";
import { askForCode, checkCode, hashOf, isToken, manageToken, spendProof, type Proof } from "./codes";
import { afterCancel, afterTime, endBooking, hostName, insertBooking, lockBooking, moveBooking, pageOfBooking, type BookingRow } from "./book";
import { BookingError, bookingInputError, gone, notOpen, taken } from "./errors";
import { assertMayBook, countNewBooking, PLAIN_EMAIL_SQL, plainEmail } from "./limits";
import { offersOf, openPage, PERSON_NAME, waysOf, type OpenPage } from "./pages";
import { oneAtATime, startsOf, timesOf } from "./slots";
import { forgetTimes } from "./times-kept";

// What the public pages can do. Nobody is signed in, so nothing here says whether an address is known: everybody who
// proved one gets the same answers, and somebody with a link sees their first name and nothing else about themselves.

const kindInput = z.enum(BOOKING_KINDS);
const checked = <T>(schema: z.ZodType<T>, raw: unknown): T => { const result = schema.safeParse(raw); if (!result.success) throw bookingInputError(result.error, "Check the marked boxes."); return result.data; };
async function open(slug: string): Promise<OpenPage> { const page = await openPage(slug); if (!page) throw notOpen(); return page; }
function offered(page: OpenPage, kind: BookingKind) { if (!page.settings.kinds[kind].on) throw new BookingError("Choose how you want to talk to us.", 400, { fields: { kind: "Choose one" } }); }

export type PublicPage = {
  title: string; text: string; workspace: string; branding: PublicTenantBranding | null; /** The person whose page it is. */ person: string | null; kinds: Array<{ kind: BookingKind; minutes: number }>; prove: ProofWay[];
  /** Somebody who came with our link. `needs`: what we can't do without. */
  visitor: { firstName: string; needs: { phone: boolean; email: boolean } } | null;
};
const needsOf = (known: KnownVisitor) => ({ phone: !known.phone, email: !known.email });
export async function pageForVisitor(slug: string, link: string | undefined): Promise<PublicPage> {
  const page = await open(slug);
  return runInWorkspace(page.tenantId, async () => {
    const [branding, prove, known, person] = await Promise.all([getOwnPublicBranding(page.tenantId), waysOf(page), visitorByLink(page, link), page.userId ? queryOne<{ name: string }>(`select ${PERSON_NAME.replace("u.email", "''")} as name from "User" u where u."tenantId" = $1 and u.id = $2`, [page.tenantId, page.userId]) : null]);
    return { title: page.settings.title || page.name, text: page.settings.text, workspace: branding?.displayName ?? page.workspace, branding, person: person?.name || null, kinds: offersOf(page), prove, visitor: known ? { firstName: firstNameOf(known.name), needs: needsOf(known) } : null };
  });
}
/** A link we sent is opened: null when it isn't good on this page. How long it still lasts, for its cookie. */
export async function openLink(slug: string, token: unknown): Promise<{ slug: string; token: string; maxAge: number } | null> {
  const page = await openPage(slug);
  if (!page || !isToken(token)) return null;
  return runInWorkspace(page.tenantId, async () => { const maxAge = (await visitorByLink(page, token)) ? await markLinkUsed(page, token) : null; return maxAge ? { slug: page.slug, token, maxAge } : null; });
}
export async function timesForVisitor(slug: string, kind: unknown, link: string | undefined): Promise<{ times: string[]; minutes: number }> {
  const page = await open(slug), wanted = checked(kindInput, kind);
  offered(page, wanted);
  return runInWorkspace(page.tenantId, async () => {
    const known = await visitorByLink(page, link), starts = await startsOf(page, wanted, known?.ownerId);
    return { times: starts.map((at) => new Date(at).toISOString()), minutes: page.settings.kinds[wanted].minutes };
  });
}

const email = z.string().trim().toLowerCase().max(254).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "Check the email address");
const codeInput = z.strictObject({ channel: z.enum(PROOF_WAYS), email: email.optional(), phone: z.string().trim().max(40).optional() });
async function phoneOf(tenantId: string, value: string | undefined | null, client?: Queryable) {
  const phone = value ? await phoneFor(tenantId, value, client) : null;
  if (!phone) throw new BookingError("Check the phone number. Add the country code for a number from abroad.", 400, { fields: { phone: "Check the number" } });
  return phone;
}
const countryName = (code: string) => new Intl.DisplayNames(["en"], { type: "region" }).of(code) ?? code;
/** A code to a phone abroad can cost many times as much, and some numbers earn money with each one: only to the workspace's own country. */
async function assertOwnCountry(tenantId: string, phone: string, hasEmail: boolean) {
  const own = await getTenantPhoneCountry(tenantId);
  if (parsePhone(phone).country === own) return;
  throw new BookingError(`We can only send codes to phone numbers in ${countryName(own)}. ${hasEmail ? "Choose email for your code instead." : "With this number you can't book online. Please call or write to us."}`, 400, { code: "OTHER_COUNTRY", fields: { phone: hasEmail ? "Choose email instead" : "Not possible online" } });
}
export async function sendCode(slug: string, raw: unknown, ip: string): Promise<string> {
  const page = await open(slug), input = checked(codeInput, raw);
  return runInWorkspace(page.tenantId, async () => {
    const ways = await waysOf(page);
    if (!ways.includes(input.channel)) throw new BookingError("Choose another way to get your code.", 400, { fields: { channel: "Choose another way" } });
    if (input.channel === "EMAIL" && !input.email) throw new BookingError("Type your email address.", 400, { fields: { email: "Type your email address" } });
    const destination = input.channel === "EMAIL" ? input.email! : await phoneOf(page.tenantId, input.phone);
    if (input.channel !== "EMAIL") await assertOwnCountry(page.tenantId, destination, ways.includes("EMAIL"));
    // No code for a booking that would be refused.
    await assertMayBook(page, ip);
    return askForCode(page, { channel: input.channel, destination, ip });
  });
}

const zone = z.string().max(64).refine(isZone, "Choose a time zone"), startsAt = z.iso.datetime({ offset: true, error: "Choose a time" }).transform((value) => Date.parse(value));
const bookInput = z.strictObject({ kind: kindInput, startsAt, timeZone: zone, note: z.string().trim().max(1000, "At most 1000 characters").optional(), name: z.string().trim().max(200).optional(), email: email.or(z.literal("")).optional(), phone: z.string().trim().max(40).optional(), code: z.string().max(20).optional() });
const MOST_AHEAD = 3;
/** Nobody fills the week: at most three ahead for one person. Counted for what they proved, or for the lead of their link. */
async function assertNotTooMany(tx: Queryable, tenantId: string, who: { leadId: string } | Proof) {
  const [sql, value] = "leadId" in who ? [`"leadId" = $2`, who.leadId] : who.channel === "EMAIL" ? [`${PLAIN_EMAIL_SQL} = $2`, plainEmail(who.destination)] : [`phone = $2`, who.destination];
  const row = await queryOne<{ count: number }>(`select count(*)::int as count from "Booking" where "tenantId" = $1 and ${sql} and status = 'BOOKED' and "bookedBy" = 'VISITOR' and "endsAt" > now()`, [tenantId, value], tx);
  if ((row?.count ?? 0) >= MOST_AHEAD) throw new BookingError("You have several times booked already. Move or cancel one of those first.", 409, { code: "TOO_MANY_BOOKINGS" });
}

/** The list that offered it is out of date: the next one is read again. */
const takenHere = (tenantId: string) => { forgetTimes(tenantId); return taken(); };

export type Booked = { token: string };
export async function bookByVisitor(slug: string, raw: unknown, held: { ip: string; link?: string; challenge?: string }): Promise<Booked> {
  const page = await open(slug), input = checked(bookInput, raw), { tenantId } = page;
  offered(page, input.kind);
  return runInWorkspace(tenantId, async () => {
    const known = await visitorByLink(page, held.link);
    // Somebody who came with a link that has ended since goes on like everybody else.
    if (!known) await assertMayBook(page, held.ip);
    const person = known ? null : await newcomer(page, input, held.challenge);
    const given = known ? { phone: known.phone ? null : input.phone ? await phoneOf(tenantId, input.phone) : null, email: known.email ? null : input.email || null } : null;
    if (known && input.kind === "PHONE" && !known.phone && !given!.phone) throw new BookingError("Type the number we can call you on.", 400, { fields: { phone: "Type your phone number" } });
    const row = await inOneGo(tenantId, async (unit) => {
      const { tx } = unit, found = person ? await findVisitor(tx, page, person) : null;
      await oneAtATime(tx, tenantId);
      await assertNotTooMany(tx, tenantId, known ?? person!.proof);
      if (person) await assertMayBook(page, held.ip);
      const times = await timesOf(page, input.kind, { prefer: known?.ownerId, only: input.startsAt, client: tx }), slot = times.slots[0];
      if (!slot) throw takenHere(tenantId);
      // Whoever looks after them already, when they are free then. The page doesn't say so before it is booked.
      const ownerId = known?.ownerId ?? (found?.isProven ? found.ownerId : null), hostId = ownerId && slot.userIds.includes(ownerId) ? ownerId : pickHost(slot.userIds, times.busy, Date.now())!;
      const actor = await actorFor(tenantId, page, [ownerId, hostId], tx);
      if (known) await addWhatWasMissing(unit, actor, page, known, given!);
      const lead = known ? { leadId: known.leadId, opportunityId: known.opportunityId } : await captureVisitor(unit, actor, page, person!, found, hostId);
      if (person) await spendProof(tx, tenantId, person.proof);
      const row = await insertBooking(tx, actor, {
        page, userId: hostId, ...lead, kind: input.kind, startsAt: new Date(input.startsAt), minutes: times.minutes, meetingUrl: times.hosts.find((host) => host.userId === hostId)?.meetingUrl ?? null, timeZone: input.timeZone, note: input.note || null, by: "VISITOR",
        name: person?.name ?? (known!.name || "No name"), email: person?.email ?? known!.email ?? given!.email, phone: person?.phone ?? known!.phone ?? given!.phone,
      });
      // Under the lock, so that many at once can't get past the limit.
      if (person) await countNewBooking(page, held.ip);
      return row;
    });
    await afterTime(row, null, "VISITOR");
    return { token: manageToken(row.id) };
  });
}
async function newcomer(page: OpenPage, input: z.infer<typeof bookInput>, challenge: string | undefined): Promise<Newcomer> {
  if (!input.name || !input.email) throw new BookingError("Fill in your name and your email address.", 400, { fields: { ...(input.name ? {} : { name: "Type your name" }), ...(input.email ? {} : { email: "Type your email address" }) } });
  const phone = await phoneOf(page.tenantId, input.phone), proof = await checkCode(page, challenge, input.code);
  // Another address than the code went to: that one isn't proven.
  if (proof.destination !== (proof.channel === "EMAIL" ? input.email : phone)) throw new BookingError("The code belongs to another address. Ask for a new one.", 400, { code: "CODE_ENDED" });
  return { name: input.name, email: input.email, phone, proof };
}

// ---- The link in the confirmation --------------------------------------------------------------------------------------------
/** The booking behind a link. It ends a day after the time is over. */
async function byToken(token: string): Promise<BookingRow> {
  const row = isToken(token) ? await queryOneAsSystem<BookingRow>(`select b.* from "Booking" b join "Tenant" t on t.id = b."tenantId" and t.status = 'ACTIVE' where b."tokenHash" = $1 and b."endsAt" > now() - interval '1 day'`, [hashOf(token)]) : null;
  if (!row) throw new BookingError("This link has ended.", 404, { code: "LINK_ENDED" });
  return row;
}
export type ManagedBooking = {
  workspace: string; branding: PublicTenantBranding | null; kind: BookingKind; startsAt: string; endsAt: string; timeZone: string; status: BookingStatus; with: string | null; meetingUrl: string | null;
  canMove: boolean; canCancel: boolean; why: string | null; /** To choose a new one after this ended. */ page: string | null;
};
export async function bookingForVisitor(token: string): Promise<ManagedBooking> {
  const row = await byToken(token);
  return runInWorkspace(row.tenantId, async () => {
    const page = await pageOfBooking(row), [branding, workspace, host] = [await getOwnPublicBranding(row.tenantId), await queryOne<{ name: string }>(`select name from "Tenant" where id = $1`, [row.tenantId]), await hostName(row)], rules = changeRules(row, page.settings.changes, Date.now());
    return {
      workspace: branding?.displayName ?? workspace?.name ?? "", branding, kind: row.kind, startsAt: new Date(row.startsAt).toISOString(), endsAt: new Date(row.endsAt).toISOString(), timeZone: row.timeZone, status: row.status, with: host,
      meetingUrl: row.status === "BOOKED" && +row.endsAt > Date.now() ? row.meetingUrl : null, canMove: rules.canMove, canCancel: rules.canCancel, why: rules.why, page: page.isActive && page.slug ? page.slug : null,
    };
  });
}
const LOCKED = (why: string | null) => new BookingError(why ?? "This can't be changed any more.", 409, { code: "LOCKED" });
export async function timesToMove(token: string): Promise<{ times: string[]; minutes: number }> {
  const row = await byToken(token);
  return runInWorkspace(row.tenantId, async () => {
    const page = await pageOfBooking(row), rules = changeRules(row, page.settings.changes, Date.now());
    if (!rules.canMove) throw LOCKED(rules.why);
    const { slots, minutes } = await timesOf(page, row.kind, { prefer: row.userId, but: row.id, minutes: lengthOf(row) });
    return { times: slots.filter((slot) => slot.startsAt !== +row.startsAt).map((slot) => new Date(slot.startsAt).toISOString()), minutes };
  });
}
export const lengthOf = (row: Pick<BookingRow, "startsAt" | "endsAt">) => Math.round((+row.endsAt - +row.startsAt) / 60_000);
const manageInput = z.discriminatedUnion("do", [z.strictObject({ do: z.literal("MOVE"), startsAt }), z.strictObject({ do: z.literal("CANCEL") })]);
export async function changeByVisitor(token: string, raw: unknown): Promise<void> {
  const input = checked(manageInput, raw), { tenantId, id } = await byToken(token);
  await runInWorkspace(tenantId, async () => {
    const done = await inOneGo(tenantId, async ({ tx }) => {
      const row = await lockBooking(tx, tenantId, id);
      if (!row) throw gone();
      // The same press twice.
      if (input.do === "CANCEL" ? row.status === "CANCELLED" : row.status === "BOOKED" && +row.startsAt === input.startsAt) return null;
      const page = await pageOfBooking(row, tx), rules = changeRules(row, page.settings.changes, Date.now()), actor = await actorFor(tenantId, page, [row.userId], tx);
      if (input.do === "CANCEL") {
        if (!rules.canCancel) throw LOCKED(rules.why);
        await endBooking(tx, actor, row, "CANCELLED", "VISITOR");
        return { row, before: null };
      }
      if (!rules.canMove) throw LOCKED(rules.why);
      const times = await timesOf(page, row.kind, { prefer: row.userId, but: row.id, minutes: lengthOf(row), only: input.startsAt, client: tx }), slot = times.slots[0];
      if (!slot) throw takenHere(tenantId);
      const userId = slot.userIds.includes(row.userId) ? row.userId : pickHost(slot.userIds, times.busy, Date.now())!;
      const moved = await moveBooking(tx, actor, row, { userId, startsAt: new Date(input.startsAt), minutes: times.minutes, meetingUrl: times.hosts.find((host) => host.userId === userId)?.meetingUrl ?? null }, "VISITOR");
      return { row: moved, before: row };
    });
    if (!done) return;
    if (done.before) await afterTime(done.row, done.before, "VISITOR"); else await afterCancel(done.row, "VISITOR");
  });
}
export async function calendarForVisitor(token: string): Promise<string> {
  const row = await byToken(token);
  if (row.status !== "BOOKED") throw new BookingError("This booking has ended.", 404);
  return runInWorkspace(row.tenantId, async () => {
    const [workspace, host] = [await queryOne<{ name: string }>(`select name from "Tenant" where id = $1`, [row.tenantId]), await hostName(row)];
    return calendarFile({ uid: `${row.id}@booking`, revision: row.round, startsAt: row.startsAt, endsAt: row.endsAt, title: `${KIND_WORDS[row.kind].name}: ${workspace?.name ?? ""}`, text: [host ? `With ${host}.` : "", row.kind === "PHONE" ? KIND_WORDS.PHONE.how : row.meetingUrl ? `Join here: ${row.meetingUrl}` : ""].filter(Boolean).join("\n\n"), url: row.meetingUrl, now: Date.now() });
  });
}
