import { getPool } from "../../src/lib/db/pool";

// Raw SQL for the steps that the app's own functions cannot do (history dates, owners, etc.).
export async function sql<T = any>(text: string, params: unknown[] = []): Promise<T[]> {
    return (await getPool().query(text, params)).rows as T[];
}

// That IST wall-clock time, `daysAgo` days before today (India has no daylight saving: UTC+5:30).
export function istAt(daysAgo: number, hour: number, minute = 0): string {
    const now = new Date();
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysAgo, hour, minute) - 330 * 60_000);
    return date.toISOString();
}

// The same for something that has happened: a time of today is moved into the part of the day that is over,
// so a workspace built in the morning has no record from its own afternoon. The order of the day stays.
export function istPast(daysAgo: number, hour: number, minute = 0): string {
    if (daysAgo > 0) return istAt(daysAgo, hour, minute);
    const start = new Date(istAt(0, 0)).getTime();
    return new Date(start + Math.max(0, Date.now() - start) * ((hour * 60 + minute) / 1440)).toISOString();
}
