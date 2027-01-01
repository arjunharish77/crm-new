import { randomUUID } from "crypto";
import { queryOne, queryOneAsSystem, type Queryable } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { withTransaction } from "@/lib/db/transaction";
import { BOT_CALLS_PER_CALLER, BOT_MINUTES_A_DAY } from "@/lib/voice-bot-config";
import { createAuditLog } from "@/lib/server/crm";
import { getTenantTimeZone, zonedWallClockParts, zonedWallClockToUTC } from "@/lib/server/date-format";
import { createUserNotification } from "@/lib/server/notifications";
import { requireTenantId } from "@/lib/server/tenant-guard";
import { tenantAdminIds } from "@/lib/server/voice-providers";

// The minutes all bots of a workspace may talk in a day (owner, 1 Jan 2027), in the workspace's own day. Calls they
// place, with "Call my phone", and incoming calls each have a limit, so that callers can't use up the bots' own calls
// nor the other way round. At the first one no new call is placed until the next day; at the second one incoming calls
// go to people. Both are kept in "VoiceProviderSettings".config, the workspace's one voice bot settings row.

const ALERT_PERCENT = 80;

type Direction = "OUT" | "IN";
const LIMIT_KEY = { OUT: "botMinutesPerDay", IN: "botIncomingMinutesPerDay" } as const;

// The workspace's day at `now`: its date, and when it and the next one begin.
export function botDay(timeZone: string, now = new Date()) {
    const { year, month, day } = zonedWallClockParts(now, timeZone);
    return {
        date: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
        start: zonedWallClockToUTC(year, month, day, 0, 0, timeZone),
        next: zonedWallClockToUTC(year, month, day + 1, 0, 0, timeZone),
    };
}

const readLimit = (value: unknown) => {
    const minutes = Number(value);
    return value !== null && value !== undefined && minutes >= BOT_MINUTES_A_DAY.min && minutes <= BOT_MINUTES_A_DAY.max ? minutes : BOT_MINUTES_A_DAY.default;
};

async function readMinutes(tenantId: string, direction: Direction, since: Date, client?: Queryable, exceptCallId: string | null = null) {
    const setting = await queryOne<{ minutes: string | null }>(`select config ->> $2 as minutes from "VoiceProviderSettings" where "tenantId" = $1`, [tenantId, LIMIT_KEY[direction]], client);
    // A call that is still running counts with the bot's longest call, so several at once can't go far over. So does
    // at most one that ended without the phone system telling its length (its hang-up was lost).
    const used = await queryOne<{ finished: string; running: string }>(
        `select coalesce(sum(coalesce(c."durationSeconds", case when c."answeredAt" is not null then least(extract(epoch from coalesce(c."endedAt", c."updatedAt") - c."answeredAt"), coalesce((b.config ->> 'maxCallMinutes')::numeric, 8) * 60) end, 0)) filter (where c.status not in ('DIALING', 'IN_PROGRESS')), 0) as finished,
                coalesce(sum(coalesce((b.config ->> 'maxCallMinutes')::numeric, 8) * 60) filter (where c.status in ('DIALING', 'IN_PROGRESS')), 0) as running
         from "VoiceBotCall" c join "VoiceBot" b on b.id = c."botId"
         where c."tenantId" = $1 and c."dialedAt" >= $2 and ($3::text is null or c.id <> $3) and (c.trigger = 'INBOUND') = $4`,
        [tenantId, since.toISOString(), exceptCallId, direction === "IN"], client,
    );
    return { perDay: readLimit(setting?.minutes), finished: Math.max(0, Number(used?.finished ?? 0)) / 60, running: Math.max(0, Number(used?.running ?? 0)) / 60 };
}

export type BotMinutesAnswer = "FREE" | "USED" | "HELD";
const answerOf = (minutes: { perDay: number; finished: number; running: number }): BotMinutesAnswer =>
    minutes.finished >= minutes.perDay ? "USED" : minutes.finished + minutes.running >= minutes.perDay ? "HELD" : "FREE";

// May another call start now? USED: not before the next day. HELD: only the running calls stand in the way, and
// they may end early. For telling a person; a call about to be dialled takes its place with takeBotMinutes.
export async function botMinutesLeft(tenantId: string): Promise<BotMinutesAnswer> {
    return answerOf(await readMinutes(tenantId, "OUT", botDay(await getTenantTimeZone(tenantId)).start));
}

// Takes a place in today's minutes for a call about to be dialled. One at a time per workspace, and "dialedAt" is
// set in the same step, so a call checked at the same moment already sees this one.
export async function takeBotMinutes(tenantId: string, callId: string, timeZone: string): Promise<BotMinutesAnswer> {
    return withTransaction({ id: "", tenantId }, async (tx) => {
        await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`voice-bot-minutes:${tenantId}`]);
        const answer = answerOf(await readMinutes(tenantId, "OUT", botDay(timeZone).start, tx, callId));
        if (answer === "FREE") await tx.query(`update "VoiceBotCall" set "dialedAt" = now(), "blockedReason" = null, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, callId]);
        return answer;
    });
}

// May a bot answer this incoming call? CALLER: this number has had its calls of the hour or the day. MINUTES: the
// day's minutes of incoming calls are used up. `write` notes the call in the same step, one at a time per workspace,
// so that two calls at the same moment can't both be the last one. `phone` null: the caller hides the number.
export async function takeIncomingCall(tenantId: string, phone: string | null, write: (tx: Queryable) => Promise<void>): Promise<"TAKEN" | "CALLER" | "MINUTES"> {
    const day = botDay(await getTenantTimeZone(tenantId)).start;
    const limit = phone ? BOT_CALLS_PER_CALLER.shown : BOT_CALLS_PER_CALLER.hidden;
    return withTransaction({ id: "", tenantId }, async (tx) => {
        await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`voice-bot-minutes:${tenantId}`]);
        // A shown number is kept as +91..., whatever else the phone system said for a hidden one.
        const had = await queryOne<{ hour: number; day: number }>(
            `select count(*) filter (where "dialedAt" > now() - interval '1 hour')::int as hour, count(*) filter (where "dialedAt" >= $3)::int as day
             from "VoiceBotCall" where "tenantId" = $1 and trigger = 'INBOUND' and "dialedAt" > least($3::timestamptz, now() - interval '1 hour') - interval '1 second'
               and case when $2::text is null then phone not like '+%' else phone = $2 end`,
            [tenantId, phone, day.toISOString()], tx,
        );
        if ((had?.hour ?? 0) >= limit.anHour || (had?.day ?? 0) >= limit.aDay) return "CALLER";
        // Calls still running aren't held against it: they are two at most, and a caller can't wait as a call out can.
        const minutes = await readMinutes(tenantId, "IN", day, tx);
        if (minutes.finished >= minutes.perDay) return "MINUTES";
        await write(tx);
        return "TAKEN";
    });
}

export async function botMinutesToday(tenantId: string) {
    const since = botDay(await getTenantTimeZone(tenantId)).start;
    const of = async (direction: Direction) => {
        const minutes = await readMinutes(tenantId, direction, since);
        return { perDay: minutes.perDay, usedToday: Math.round(minutes.finished * 10) / 10, runningToday: Math.round(minutes.running * 10) / 10 };
    };
    return { ...(await of("OUT")), incoming: await of("IN") };
}

// Tells the workspace's admins once a day at 80% and once at the limit, for each of the two; again when the limit was
// changed that day, as bots then go on to another one. Counts finished calls only.
export async function alertBotMinutes(tenantId: string, direction: Direction) {
    await runInWorkspace(tenantId, async () => {
        const day = botDay(await getTenantTimeZone(tenantId)), incoming = direction === "IN";
        const { perDay, finished } = await readMinutes(tenantId, direction, day.start);
        const level = finished >= perDay ? 100 : finished >= (perDay * ALERT_PERCENT) / 100 ? ALERT_PERCENT : null;
        if (!level) return;
        const first = await queryOneAsSystem<{ id: string }>(
            `insert into "VoiceProviderAlert" (id, "tenantId", provider, month, level) values ($1, $2, $5, $3, $4)
             on conflict ("tenantId", provider, month, level) do nothing returning id`,
            [randomUUID(), tenantId, `${day.date}:${perDay}`, level, incoming ? "bot-minutes-in" : "bot-minutes"],
        );
        if (!first) return;
        const limit = perDay.toLocaleString("en-IN");
        const used = `${Math.round(finished).toLocaleString("en-IN")} of ${limit} minutes are used.`;
        const [title, message] = incoming ? level === 100
            ? [`Voice bots have used today's ${limit} minutes for incoming calls`, "Until the next day, incoming calls go to your people where the phone settings name one; other callers hear that nobody can take the call. To let bots answer more today, raise the limit in Voice bots › Limits."]
            : [`Voice bots have used ${ALERT_PERCENT}% of today's minutes for incoming calls`, `${used} At the limit, bots answer no more calls until the next day. You can change the limit in Voice bots › Limits.`]
            : level === 100
            ? [`Voice bots have used today's ${limit} minutes`, "Bots place no new calls until the next day. Calls that are waiting go out on the next calling day. Incoming calls have a limit of their own. To let bots call more today, raise the limit in Voice bots › Limits."]
            : [`Voice bots have used ${ALERT_PERCENT}% of today's minutes`, `${used} At the limit, bots place no new calls until the next day. You can change the limit in Voice bots › Limits.`];
        for (const userId of await tenantAdminIds(tenantId)) {
            await createUserNotification({ tenantId, userId, title, message, data: { type: "VOICE_BOT_MINUTES", day: day.date, level, incoming } }).catch(() => undefined);
        }
    });
}

// The route checks that the person may manage voice bots. A limit that isn't given stays as it is.
export async function saveBotMinutesPerDay(user: { id: string; tenantId: string | null }, limits: { perDay?: unknown; incomingPerDay?: unknown }) {
    const tenantId = requireTenantId(user);
    const given = ([["OUT", limits.perDay], ["IN", limits.incomingPerDay]] as const).filter(([, value]) => value !== undefined);
    const allowed = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= BOT_MINUTES_A_DAY.min && value <= BOT_MINUTES_A_DAY.max;
    if (!given.length || !given.every(([, value]) => allowed(value))) throw new Error("VOICE_BOT_MINUTES_INVALID");
    const next = Object.fromEntries(given.map(([direction, value]) => [LIMIT_KEY[direction], value]));
    await withTransaction({ id: user.id, tenantId }, async (tx) => {
        await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`voice-bot-minutes:${tenantId}`]);
        const before = await queryOne<{ config: Record<string, unknown> }>(`select jsonb_build_object('botMinutesPerDay', config -> 'botMinutesPerDay', 'botIncomingMinutesPerDay', config -> 'botIncomingMinutesPerDay') as config from "VoiceProviderSettings" where "tenantId" = $1`, [tenantId], tx);
        // Merged into the row, so the provider keys beside it are never read or written here.
        await tx.query(
            `insert into "VoiceProviderSettings" ("tenantId", config, "updatedBy", "updatedAt") values ($1, $2::jsonb, $3, now())
             on conflict ("tenantId") do update set config = "VoiceProviderSettings".config || excluded.config, "updatedBy" = excluded."updatedBy", "updatedAt" = now()`,
            [tenantId, JSON.stringify(next), user.id],
        );
        // Calls the old limit held for the next calling day are looked at again now.
        if (limits.perDay !== undefined) await tx.query(`update "VoiceBotCall" set "notBefore" = now(), "blockedReason" = null, "updatedAt" = now() where "tenantId" = $1 and status = 'QUEUED' and "blockedReason" = 'MINUTES_USED'`, [tenantId]);
        await createAuditLog(user as any, "UPDATE", "VOICE_BOT_LIMITS", tenantId, Object.fromEntries(Object.keys(next).map((key) => [key, readLimit(before?.config[key])])), next, null, tx);
    });
    return botMinutesToday(tenantId);
}
