import { randomUUID } from "crypto";
import { queryOne, queryOneAsSystem, type Queryable } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { withTransaction } from "@/lib/db/transaction";
import { BOT_MINUTES_A_DAY } from "@/lib/voice-bot-config";
import { createAuditLog } from "@/lib/server/crm";
import { getTenantTimeZone, zonedWallClockParts, zonedWallClockToUTC } from "@/lib/server/date-format";
import { createUserNotification } from "@/lib/server/notifications";
import { requireTenantId } from "@/lib/server/tenant-guard";
import { tenantAdminIds } from "@/lib/server/voice-providers";

// The minutes all bots of a workspace may talk in a day (owner, 1 Jan 2027): calls out, incoming calls and "Call my
// phone" together, in the workspace's own day. When they are used up no new call is placed until the next day;
// incoming calls are still answered. The limit is kept in "VoiceProviderSettings".config, the workspace's one
// voice bot settings row.

const ALERT_PERCENT = 80;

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

async function readMinutes(tenantId: string, since: Date, client?: Queryable, exceptCallId: string | null = null) {
    const setting = await queryOne<{ minutes: string | null }>(`select config ->> 'botMinutesPerDay' as minutes from "VoiceProviderSettings" where "tenantId" = $1`, [tenantId], client);
    // A call that is still running counts with the bot's longest call, so several at once can't go far over. So does
    // at most one that ended without the phone system telling its length (its hang-up was lost).
    const used = await queryOne<{ finished: string; running: string }>(
        `select coalesce(sum(coalesce(c."durationSeconds", case when c."answeredAt" is not null then least(extract(epoch from coalesce(c."endedAt", c."updatedAt") - c."answeredAt"), coalesce((b.config ->> 'maxCallMinutes')::numeric, 8) * 60) end, 0)) filter (where c.status not in ('DIALING', 'IN_PROGRESS')), 0) as finished,
                coalesce(sum(coalesce((b.config ->> 'maxCallMinutes')::numeric, 8) * 60) filter (where c.status in ('DIALING', 'IN_PROGRESS')), 0) as running
         from "VoiceBotCall" c join "VoiceBot" b on b.id = c."botId"
         where c."tenantId" = $1 and c."dialedAt" >= $2 and ($3::text is null or c.id <> $3)`,
        [tenantId, since.toISOString(), exceptCallId], client,
    );
    return { perDay: readLimit(setting?.minutes), finished: Math.max(0, Number(used?.finished ?? 0)) / 60, running: Math.max(0, Number(used?.running ?? 0)) / 60 };
}

export type BotMinutesAnswer = "FREE" | "USED" | "HELD";
const answerOf = (minutes: { perDay: number; finished: number; running: number }): BotMinutesAnswer =>
    minutes.finished >= minutes.perDay ? "USED" : minutes.finished + minutes.running >= minutes.perDay ? "HELD" : "FREE";

// May another call start now? USED: not before the next day. HELD: only the running calls stand in the way, and
// they may end early. For telling a person; a call about to be dialled takes its place with takeBotMinutes.
export async function botMinutesLeft(tenantId: string): Promise<BotMinutesAnswer> {
    return answerOf(await readMinutes(tenantId, botDay(await getTenantTimeZone(tenantId)).start));
}

// Takes a place in today's minutes for a call about to be dialled. One at a time per workspace, and "dialedAt" is
// set in the same step, so a call checked at the same moment already sees this one.
export async function takeBotMinutes(tenantId: string, callId: string, timeZone: string): Promise<BotMinutesAnswer> {
    return withTransaction({ id: "", tenantId }, async (tx) => {
        await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`voice-bot-minutes:${tenantId}`]);
        const answer = answerOf(await readMinutes(tenantId, botDay(timeZone).start, tx, callId));
        if (answer === "FREE") await tx.query(`update "VoiceBotCall" set "dialedAt" = now(), "blockedReason" = null, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, callId]);
        return answer;
    });
}

export async function botMinutesToday(tenantId: string) {
    const minutes = await readMinutes(tenantId, botDay(await getTenantTimeZone(tenantId)).start);
    return { perDay: minutes.perDay, usedToday: Math.round(minutes.finished * 10) / 10, runningToday: Math.round(minutes.running * 10) / 10 };
}

// Tells the workspace's admins once a day at 80% and once at the limit; again when the limit was changed that day, as
// bots then go on to another one. Counts finished calls only.
export async function alertBotMinutes(tenantId: string) {
    await runInWorkspace(tenantId, async () => {
        const day = botDay(await getTenantTimeZone(tenantId));
        const { perDay, finished } = await readMinutes(tenantId, day.start);
        const level = finished >= perDay ? 100 : finished >= (perDay * ALERT_PERCENT) / 100 ? ALERT_PERCENT : null;
        if (!level) return;
        const first = await queryOneAsSystem<{ id: string }>(
            `insert into "VoiceProviderAlert" (id, "tenantId", provider, month, level) values ($1, $2, 'bot-minutes', $3, $4)
             on conflict ("tenantId", provider, month, level) do nothing returning id`,
            [randomUUID(), tenantId, `${day.date}:${perDay}`, level],
        );
        if (!first) return;
        const limit = perDay.toLocaleString("en-IN");
        const [title, message] = level === 100
            ? [`Voice bots have used today's ${limit} minutes`, "Bots place no new calls until the next day. Calls that are waiting go out on the next calling day, and incoming calls are still answered. To let bots call more today, raise the limit in Voice bots › Limits."]
            : [`Voice bots have used ${ALERT_PERCENT}% of today's minutes`, `${Math.round(finished).toLocaleString("en-IN")} of ${limit} minutes are used. At the limit, bots place no new calls until the next day. You can change the limit in Voice bots › Limits.`];
        for (const userId of await tenantAdminIds(tenantId)) {
            await createUserNotification({ tenantId, userId, title, message, data: { type: "VOICE_BOT_MINUTES", day: day.date, level } }).catch(() => undefined);
        }
    });
}

// The route checks that the person may manage voice bots.
export async function saveBotMinutesPerDay(user: { id: string; tenantId: string | null }, value: unknown) {
    const tenantId = requireTenantId(user);
    if (typeof value !== "number" || !Number.isInteger(value) || value < BOT_MINUTES_A_DAY.min || value > BOT_MINUTES_A_DAY.max) throw new Error("VOICE_BOT_MINUTES_INVALID");
    await withTransaction({ id: user.id, tenantId }, async (tx) => {
        await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`voice-bot-minutes:${tenantId}`]);
        const before = await queryOne<{ minutes: string | null }>(`select config ->> 'botMinutesPerDay' as minutes from "VoiceProviderSettings" where "tenantId" = $1`, [tenantId], tx);
        // Merged into the row, so the provider keys beside it are never read or written here.
        await tx.query(
            `insert into "VoiceProviderSettings" ("tenantId", config, "updatedBy", "updatedAt") values ($1, jsonb_build_object('botMinutesPerDay', $2::int), $3, now())
             on conflict ("tenantId") do update set config = "VoiceProviderSettings".config || excluded.config, "updatedBy" = excluded."updatedBy", "updatedAt" = now()`,
            [tenantId, value, user.id],
        );
        // Calls the old limit held for the next calling day are looked at again now.
        await tx.query(`update "VoiceBotCall" set "notBefore" = now(), "blockedReason" = null, "updatedAt" = now() where "tenantId" = $1 and status = 'QUEUED' and "blockedReason" = 'MINUTES_USED'`, [tenantId]);
        await createAuditLog(user as any, "UPDATE", "VOICE_BOT_LIMITS", tenantId, { botMinutesPerDay: readLimit(before?.minutes) }, { botMinutesPerDay: value }, null, tx);
    });
    return botMinutesToday(tenantId);
}
