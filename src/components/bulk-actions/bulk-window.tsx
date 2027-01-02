"use client";

import { useMemo, useRef, useState, type ReactNode } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { toast } from "sonner";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { BULK_AT_ONCE, BULK_MOST, type BulkAnswer, type BulkRefusal } from "@/lib/bulk-actions";
import { formatCount } from "@/lib/display/format";

type Totals = Omit<BulkAnswer, "rest">;
/** No clear "no" came back, so the server may have done them. */
const answerLost = (error: unknown) => { const status = (error as { status?: number } | null)?.status ?? 0; return status === 408 || status < 400 || status >= 500; };

/** One and many: ["case", "cases"]. */
export type BulkNoun = readonly [string, string];
export const bulkCount = (value: number, noun: BulkNoun) => `${formatCount(value)} ${value === 1 ? noun[0] : noun[1]}`;

/**
 * Does one thing to all the ticked rows: asks what is needed (`children`), sends them a part at a time, and lists the
 * ones that were refused with the reason. After a problem on the way the button goes on with the ones that are left;
 * what was chosen can't be changed any more by then, so that all of them get the same.
 */
export function BulkWindow({ title, subtitle, confirm, noun, selected, resolveIds, send, perRequest = BULK_AT_ONCE, ready = true, dirty = false, doneWords, sameWords, href, onClose, onDone, children }: {
    title: string;
    subtitle?: string;
    /** The button's words, a verb. */
    confirm: string;
    noun: BulkNoun;
    selected: number;
    resolveIds: () => Promise<string[]>;
    /** `runKey` is the same for the whole run. */
    send: (ids: string[], runKey: string) => Promise<BulkAnswer>;
    perRequest?: number;
    /** Everything needed is filled in. */
    ready?: boolean;
    /** Something was typed, so closing by accident asks first. */
    dirty?: boolean;
    /** After "3 cases": "assigned to Asha". */
    doneWords: string;
    /** After "1 case" and "3 cases": ["was already closed", "were already closed"]. */
    sameWords: readonly [string, string];
    href: (id: string) => string;
    onClose: () => void;
    /** Something was changed: read the list again. */
    onDone: () => void;
    children?: ReactNode;
}) {
    const [progress, setProgress] = useState<{ done: number; of: number } | null>(null);
    const [result, setResult] = useState<Totals | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    // What is still to do and what was done, so that pressing the button again after a problem goes on from there.
    const left = useRef<string[] | null>(null);
    const total = useRef<Totals>({ changed: 0, same: 0, refused: [] });
    const unsure = useRef(new Set<string>());
    const [started, setStarted] = useState(false);
    const [runKey] = useState(() => crypto.randomUUID());
    const busy = progress !== null;
    const count = (value: number) => bulkCount(value, noun);
    const close = () => { onClose(); if (total.current.changed || unsure.current.size) onDone(); };

    const run = async () => {
        setProblem(null);
        const sum = total.current;
        setProgress({ done: 0, of: left.current?.length ?? selected });
        try {
            const ids = left.current ??= await resolveIds();
            if (ids.length > BULK_MOST) { left.current = null; throw new Error(`Up to ${formatCount(BULK_MOST)} ${noun[1]} can be changed at a time. Tick fewer, or narrow the filters.`); }
            const of = ids.length;
            while (left.current.length) {
                const part: string[] = left.current.slice(0, perRequest);
                const answer: BulkAnswer = await send(part, runKey).catch((error) => {
                    if (answerLost(error)) { for (const id of part) unsure.current.add(id); setStarted(true); }
                    throw error;
                });
                setStarted(true);
                sum.changed += answer.changed;
                sum.same += answer.same;
                // Given away by the press whose answer was lost: they can't be opened any more, which doesn't mean nothing happened.
                sum.refused.push(...answer.refused.map((item) => (!item.label && unsure.current.has(item.id) ? { ...item, reason: `You can't open these any more. They were probably changed just before the connection was lost.` } : item)));
                if (answer.rest.length >= part.length) throw new Error("It's taking too long. Try again in a moment.");
                left.current = [...answer.rest, ...left.current.slice(part.length)];
                setProgress({ done: of - left.current.length, of });
            }
            if (sum.changed) toast.success(`${count(sum.changed)} ${doneWords}`);
            if (sum.refused.length || !sum.changed) setResult({ ...sum });
            else close();
        } catch (error) {
            const why = error instanceof Error && error.message ? error.message : `The ${noun[1]} couldn't be changed.`;
            setProblem(sum.changed ? `${count(sum.changed)} changed, then it stopped: ${why} Press the button again to go on with the other ${formatCount(left.current?.length ?? 0)}.` : why);
        } finally {
            setProgress(null);
        }
    };
    const tryAgain = () => {
        const sum = total.current;
        left.current = sum.refused.filter((item) => item.again).map((item) => item.id);
        sum.refused = sum.refused.filter((item) => !item.again);
        setResult(null);
        void run();
    };
    // The same reason only once, with the records it is about.
    const reasons = useMemo(() => {
        const groups = new Map<string, BulkRefusal[]>();
        for (const item of result?.refused ?? []) groups.set(item.reason, [...(groups.get(item.reason) ?? []), item]);
        return [...groups];
    }, [result]);

    return (
        <StandardDialog
            open onClose={close} maxWidth="xs"
            title={!result ? title : !result.changed ? (unsure.current.size ? `Check these ${noun[1]}` : `No ${noun[1]} were changed`) : `Some ${noun[1]} weren't changed`} subtitle={result ? undefined : subtitle}
            actions={result ? <>{result.refused.some((item) => item.again) ? <Button variant="outline" onClick={tryAgain}>Try again</Button> : null}<Button onClick={close}>Close</Button></> : <><Button variant="outline" onClick={close} disabled={busy}>Cancel</Button><Button onClick={() => void run()} disabled={!ready} isLoading={busy}>{progress?.done ? `${formatCount(progress.done)} of ${formatCount(progress.of)}` : <span className="max-w-56 truncate">{confirm}</span>}</Button></>}
        >
            <UnsavedGuard dirty={dirty && !result} pending={busy} />
            {result ? (
                <div className="space-y-3 pb-1 text-sm" role="status">
                    {result.changed || result.same ? <p>{[result.changed ? `${count(result.changed)} ${doneWords}.` : "", result.same ? `${count(result.same)} ${sameWords[result.same === 1 ? 0 : 1]}.` : ""].filter(Boolean).join(" ")}</p> : null}
                    {reasons.map(([reason, items]) => <Refused key={reason} reason={reason} items={items} count={count} href={href} />)}
                </div>
            ) : (
                <div className="space-y-4 pb-1">
                    <div className="space-y-4" inert={busy || started}>{children}</div>
                    {problem ? <p role="alert" className="rounded-lg border border-status-danger bg-status-danger/40 px-3 py-2 text-sm">{problem}</p> : null}
                    {busy && selected > perRequest ? <p role="status" className="text-xs text-muted-foreground">Keep this window open until it&apos;s done.</p> : null}
                </div>
            )}
        </StandardDialog>
    );
}

const MOST_SHOWN = 20;
function Refused({ reason, items, count, href }: { reason: string; items: BulkRefusal[]; count: (value: number) => string; href: (id: string) => string }) {
    const named = items.filter((item) => item.label), unnamed = items.length - named.length;
    return (
        <div className="space-y-1 rounded-lg border px-3 py-2">
            <p>{reason}</p>
            <p className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
                {named.slice(0, MOST_SHOWN).map((item) => <HoverLink key={item.id} href={href(item.id)} className="hover:underline">{item.label}</HoverLink>)}
                {named.length > MOST_SHOWN ? <span>and {formatCount(named.length - MOST_SHOWN)} more</span> : null}
                {unnamed ? <span>{named.length ? "and " : ""}{count(unnamed)}</span> : null}
            </p>
        </div>
    );
}
