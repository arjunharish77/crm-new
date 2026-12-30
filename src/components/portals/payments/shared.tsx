"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { ListPager } from "@/components/common/list-pager";
import { ErrorState } from "@/components/common/error-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate } from "@/lib/date-format";
import { decimalToMinor, minorToDecimal } from "@/lib/portals/payments";
import { fieldErrors, saidBy, type PortalApiError } from "../portal-api";

/** Reads one list and keeps the old rows on screen while it reads again. An answer to an older question is dropped. */
export function useAnswer<T>(path: string) {
    const [state, setState] = useState<{ path: string | null; data: T | null; error: string | null; closed: boolean }>({ path: null, data: null, error: null, closed: false });
    const asked = useRef(0);
    const load = useCallback(async () => {
        const turn = ++asked.current;
        try {
            const data = await apiFetch<T>(path);
            if (turn === asked.current) setState({ path, data, error: null, closed: false });
        } catch (error) {
            if (turn === asked.current) setState((old) => ({ path, data: old.data, error: saidBy(error), closed: (error as PortalApiError)?.status === 403 }));
        }
    }, [path]);
    useEffect(() => {
        void load();
        // Leaving the screen, or another question: what is still on its way no longer counts.
        const turns = asked;
        return () => { turns.current += 1; };
    }, [load]);
    return { data: state.data, error: state.error, closed: state.closed, loading: state.path !== path, load };
}
export const LoadFailed = ({ answer }: { answer: { error: string | null; closed: boolean; load: () => unknown } }) =>
    <ErrorState variant="inline" kind={answer.closed ? "permission" : "error"} description={answer.error ?? undefined} onRetry={answer.closed ? undefined : () => void answer.load()} />;

/** One thing done with a button: says so, or says what went wrong. */
export function useDoing() {
    const [doing, setDoing] = useState<string | null>(null);
    const run = useCallback(async (key: string, work: () => Promise<unknown>, done: string | null, after?: () => unknown) => {
        setDoing(key);
        try { await work(); if (done) toast.success(done); await after?.(); return true; } catch (error) { toast.error(saidBy(error)); return false; } finally { setDoing(null); }
    }, []);
    return { doing, run };
}

/** The window of a form. A refusal is shown on top and beside the boxes it is about; the window closes when the save worked. */
export function FormWindow({ title, subtitle, saveLabel, maxWidth = "xs", dirty, onClose, save, children }: {
    title: string; subtitle?: string; saveLabel: string; maxWidth?: "xs" | "sm" | "md"; dirty: boolean; onClose: () => void; save: () => Promise<unknown>; children: (errors: Record<string, string>) => ReactNode;
}) {
    const [saving, setSaving] = useState(false), [errors, setErrors] = useState<Record<string, string>>({}), [message, setMessage] = useState<string | null>(null), box = useRef<HTMLParagraphElement>(null);
    useEffect(() => { if (message) box.current?.scrollIntoView({ block: "nearest" }); }, [message, errors]);
    const submit = async (event?: FormEvent) => {
        event?.preventDefault(); event?.stopPropagation();
        if (saving) return;
        setSaving(true); setErrors({}); setMessage(null);
        try { await save(); setSaving(false); onClose(); } catch (error) { setErrors(fieldErrors(error)); setMessage(saidBy(error)); setSaving(false); }
    };
    return (
        <StandardDialog open onClose={onClose} title={title} subtitle={subtitle} maxWidth={maxWidth}
            actions={<><Button variant="outline" disabled={saving} onClick={onClose}>Cancel</Button><Button isLoading={saving} disabled={saving} onClick={() => void submit()}>{saveLabel}</Button></>}>
            <form className="space-y-3" onSubmit={submit} noValidate>
                <UnsavedGuard dirty={dirty} pending={saving} />
                {message ? <p ref={box} role="alert" className="rounded-lg border border-status-danger bg-status-danger/40 px-3 py-2 text-sm">{message}</p> : null}
                {children(errors)}
                <button type="submit" hidden aria-hidden tabIndex={-1} />
            </form>
        </StandardDialog>
    );
}

export function SwitchRow({ id, label, help, error, checked, disabled, onChange }: { id: string; label: string; help?: string; error?: string; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void }) {
    return (
        <div className="space-y-1">
            <div className="flex min-h-8 items-center gap-2"><Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onChange} aria-describedby={help ? `${id}-help` : undefined} /><Label htmlFor={id} className="font-normal">{label}</Label></div>
            {error ? <p className="text-xs text-destructive">{error}</p> : null}
            {help ? <p id={`${id}-help`} className="text-xs text-muted-foreground">{help}</p> : null}
        </div>
    );
}

export function ServerPager({ label, total, page, pageSize, onPage }: { label: string; total: number; page: number; pageSize: number; onPage: (page: number) => void }) {
    const pages = Math.max(1, Math.ceil(total / pageSize));
    return <ListPager label={label} className="border-t px-3 py-2" paging={{ pages, total, first: Math.min(total, (page - 1) * pageSize + 1), last: Math.min(total, page * pageSize), hasPrevious: page > 1, hasNext: page < pages, previous: () => onPage(page - 1), next: () => onPage(page + 1) }} />;
}

/** The person and what it is about, in one cell. */
export const WhoCell = ({ row, withPortal }: { row: { person: string; submissionNumber: number; submissionTitle: string; portalName: string }; withPortal: boolean }) => {
    const about = `No. ${row.submissionNumber}${row.submissionTitle ? `, ${row.submissionTitle}` : ""}${withPortal ? `, ${row.portalName}` : ""}`;
    return <span className="block min-w-0 max-w-64"><span className="block truncate font-medium" title={row.person}>{row.person}</span><span className="block truncate text-xs text-muted-foreground" title={about}>{about}</span></span>;
};

export const Part = ({ title, children }: { title: string; children: ReactNode }) => <section className="space-y-1"><h3 className="text-sm font-semibold">{title}</h3><div className="divide-y rounded-lg border px-3">{children}</div></section>;
export const Line = ({ left, small, right, children }: { left: string; small?: string; right?: string; children?: ReactNode }) => (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1.5">
        <div className="min-w-0 flex-1 basis-48"><p className="truncate text-sm" title={left}>{left}</p>{small ? <p className="break-words text-xs text-muted-foreground">{small}</p> : null}</div>
        <div className="flex flex-wrap items-center gap-2">{right ? <span className="text-sm tabular-nums">{right}</span> : null}{children}</div>
    </div>
);

/** A day without a time ("2026-12-30") in the workspace's own way of writing dates, never a day off. */
export const dayText = (day: string | null | undefined) => (day ? formatWorkspaceDate(`${day.slice(0, 10)}T11:00:00Z`) : "—");
/** What is typed in an amount box: null for nothing, NaN for something that isn't an amount. */
export const typedAmount = (text: string): number | null => (text.trim() ? decimalToMinor(text) ?? Number.NaN : null);
export const amountText = (minor: number | null | undefined) => (minor === null || minor === undefined ? "" : minor % 100 ? minorToDecimal(minor) : String(minor / 100));
export const typedNumber = (text: string): number | null => (text.trim() ? Number(text) : null);
export function refuse(message: string, fields: Record<string, string>): never { throw Object.assign(new Error(message), { status: 400, body: { message, fields } }); }
/** Boxes that hold no number are told about here: NaN would travel to the server as "nothing". */
export function checkNumbers(values: Record<string, number | null>, needed: string[] = []) {
    const fields = Object.fromEntries(Object.entries(values).filter(([key, value]) => (value === null ? needed.includes(key) : !Number.isFinite(value))).map(([key]) => [key, "Type a number."]));
    if (Object.keys(fields).length) refuse("Check the marked boxes.", fields);
}
export const changed = (now: unknown, opened: unknown) => JSON.stringify(now) !== JSON.stringify(opened);
export const requestKey = () => crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
