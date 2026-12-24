/** Runs at most `limit` tasks at once; the rest wait their turn. */
export function requestQueue(limit: number) {
    let running = 0;
    const waiting: Array<() => void> = [];
    return async function run<T>(task: () => Promise<T>): Promise<T> {
        if (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
        else running += 1;
        try {
            return await task();
        } finally {
            // The place goes straight to the next one waiting.
            const next = waiting.shift();
            if (next) next();
            else running -= 1;
        }
    };
}
