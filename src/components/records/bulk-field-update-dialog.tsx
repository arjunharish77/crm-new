"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { StandardDialog } from "@/components/common/standard-dialog";
import { useConfirm } from "@/components/common/dialogs-provider";
import { ErrorState } from "@/components/common/error-state";
import { DynamicField } from "@/components/forms/dynamic-field";
import { useLeadSources } from "@/components/leads/use-lead-sources";
import { bulkValueText } from "@/components/records/bulk-field-words";
import { PickOrType } from "@/components/records/pick-or-type";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { isAbortError, useAbortableRequest } from "@/hooks/use-abortable-request";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import { apiFetch } from "@/lib/api";
import {
    BULK_CHANGE_UNDO_DAYS, BULK_FIELD_BATCH, BULK_FIELD_UPDATE_MAX, BULK_NOUNS, BULK_QUIET_LABEL, bulkTypedConfirmation, mergeRefusals,
    type BulkApplyResult, type BulkFieldChoice, type BulkFieldModule, type BulkPreview, type BulkRefusedGroup, type BulkSelection,
} from "@/lib/bulk-field-update";
import { chunk, plural } from "@/lib/bulk-selection";

const PATHS: Record<BulkFieldModule, string> = { LEAD: "/leads/bulk/field", OPPORTUNITY: "/opportunities/bulk/field" };

type Step = "choose" | "preview" | "running" | "done";
type Totals = { changed: number; same: number; refused: BulkRefusedGroup[]; reached: number; total: number; stopped: boolean; error: string | null };

const blank = (value: unknown) => value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);

/** The records that can't be changed, by reason, with the first message and a few names. */
export function BulkRefusedList({ groups, lead }: { groups: BulkRefusedGroup[]; lead: string }) {
    if (!groups.length) return null;
    return (
        <ul className="space-y-1.5">
            {groups.map((group) => (
                <li key={group.reason} className="text-sm">
                    <span className="font-medium tabular-nums">{group.count.toLocaleString()}</span> {lead}: {group.label.charAt(0).toLowerCase()}{group.label.slice(1)}
                    {group.detail || group.examples.length ? (
                        <span className="block break-words text-xs text-muted-foreground">
                            {group.detail ? `${group.detail} ` : ""}
                            {group.examples.length ? `For example: ${group.examples.join(", ")}${group.count > group.examples.length ? " …" : ""}` : ""}
                        </span>
                    ) : null}
                </li>
            ))}
        </ul>
    );
}

// "Update a field" from a list's selection bar (#275): pick one field and its new value, see what
// would change on exactly the records chosen, then change them a batch at a time. Every record goes
// through its normal update on the server; this window only shows what the server decided.
export function BulkFieldUpdateDialog({ open, onClose, module, count, selection, typeId = null, onChanged, onShowRecent }: {
    open: boolean;
    onClose: () => void;
    module: BulkFieldModule;
    /** How many records are chosen, for the title. */
    count: number;
    /** The ticked records, or the list's own search and filters for "select all matching". Read when the preview is asked for. */
    selection: () => BulkSelection;
    /** The opportunity type the list shows, when it shows one: its stages and its own fields are offered. */
    typeId?: string | null;
    /** After records changed: reload the list. */
    onChanged: () => void;
    onShowRecent: () => void;
}) {
    const confirm = useConfirm();
    const nextSignal = useAbortableRequest();
    const noun = BULK_NOUNS[module];
    const [step, setStep] = useState<Step>("choose");
    const [chosenCount, setChosenCount] = useState(count);
    const [fields, setFields] = useState<BulkFieldChoice[] | null>(null);
    const [loadError, setLoadError] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [fieldKey, setFieldKey] = useState("");
    const [value, setValue] = useState<unknown>("");
    const [clear, setClear] = useState(false);
    const [note, setNote] = useState("");
    // "Don't run automations and webhooks for this change": offered to workspace admins only (the
    // server says who, and refuses it from anyone else). Off every time the window opens.
    const [canRunQuietly, setCanRunQuietly] = useState(false);
    const [quiet, setQuiet] = useState(false);
    const [preview, setPreview] = useState<BulkPreview | null>(null);
    const [busy, setBusy] = useState(false);
    // The typed confirmation is open on top of this window: nothing underneath closes meanwhile.
    const [confirming, setConfirming] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [totals, setTotals] = useState<Totals | null>(null);
    const stop = useRef(false);
    const sources = useLeadSources(open && module === "LEAD");

    // Opened: start again, with the fields this person may change on these records.
    useEffect(() => {
        if (!open) return;
        setStep("choose"); setChosenCount(count); setConfirming(false); setFieldKey(""); setValue(""); setClear(false); setNote(""); setQuiet(false); setCanRunQuietly(false); setPreview(null); setError(null); setTotals(null); setFields(null); setLoadError(false);
        const signal = nextSignal();
        apiFetch<{ fields: BulkFieldChoice[]; canRunQuietly?: boolean }>(`${PATHS[module]}${typeId ? `?opportunityTypeId=${encodeURIComponent(typeId)}` : ""}`, { signal })
            .then((result) => { setFields(Array.isArray(result?.fields) ? result.fields : []); setCanRunQuietly(result?.canRunQuietly === true); })
            .catch((caught) => { if (!isAbortError(caught)) setLoadError(true); });
        // The count is read once, when the window opens.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, module, typeId, attempt, nextSignal]);

    const field = useMemo(() => fields?.find((item) => item.key === fieldKey) ?? null, [fields, fieldKey]);
    const stage = field?.input === "STAGE" && !clear ? field.options?.find((option) => option.value === value) : undefined;
    const closedStage = !!stage?.closed;
    const reasons = stage?.reasons ?? [];
    const sent = clear ? null : field?.input === "BOOLEAN" ? (value === "true" ? true : value === "false" ? false : null) : value;
    const ready = !!field && (clear || !blank(sent)) && (!closedStage || (reasons.length ? reasons.includes(note) : !!note.trim()));
    const running = step === "running";

    const pickField = (key: string) => { setFieldKey(key); setValue(""); setClear(false); setNote(""); setError(null); };

    const askPreview = async () => {
        if (!field || !ready || busy) return;
        setBusy(true);
        setError(null);
        const signal = nextSignal();
        try {
            const result = await apiFetch<BulkPreview>(`${PATHS[module]}/preview`, { method: "POST", signal, body: JSON.stringify({ field: field.key, value: sent, selection: selection(), ...(quiet ? { quiet: true } : {}) }) });
            setPreview(result);
            setStep("preview");
        } catch (caught: any) {
            if (!isAbortError(caught)) setError(caught?.message || "Couldn't work out what would change. Try again.");
        } finally {
            if (!signal.aborted) setBusy(false);
        }
    };

    const run = async () => {
        if (!preview || !field || running || confirming || !preview.ids.length) return;
        const typed = bulkTypedConfirmation(preview.change);
        if (typed) {
            setConfirming(true);
            const ok = await confirm({
                title: `Change ${plural(preview.change, noun[0], noun[1])}?`,
                description: `${field.label} becomes ${bulkValueText(preview.field.input, preview.value, preview.valueLabel)}.${preview.quiet ? " Automations and webhooks will not run." : ""} You can undo this for ${BULK_CHANGE_UNDO_DAYS} days.`,
                confirmLabel: `Change ${plural(preview.change, noun[0], noun[1])}`,
                typedConfirmation: typed,
            }).finally(() => setConfirming(false));
            if (!ok) return;
        }
        stop.current = false;
        const progress: Totals = { changed: 0, same: 0, refused: [], reached: 0, total: preview.ids.length, stopped: false, error: null };
        setTotals(progress);
        setStep("running");
        let runId: string | undefined;
        for (const ids of chunk(preview.ids, BULK_FIELD_BATCH)) {
            if (stop.current) { progress.stopped = true; break; }
            try {
                const result = await apiFetch<BulkApplyResult>(PATHS[module], { method: "POST", body: JSON.stringify({ field: field.key, value: sent, ids, runId, note: closedStage ? note.trim() : undefined, ...(preview.quiet ? { quiet: true } : {}) }) });
                runId = result.runId;
                progress.changed += result.changed;
                progress.same += result.same;
                progress.refused = mergeRefusals(progress.refused, result.refused);
                progress.reached += ids.length;
                setTotals({ ...progress });
            } catch (caught: any) {
                progress.error = caught?.message || "The connection was lost.";
                break;
            }
        }
        setTotals({ ...progress });
        setStep("done");
        if (progress.changed) onChanged();
    };

    const close = () => { if (!running && !busy && !confirming) onClose(); };
    const valueText = preview ? bulkValueText(preview.field.input, preview.value, preview.valueLabel) : "";
    const title = step === "done" ? (totals?.changed ? "Field updated" : "Nothing was changed") : `Update a field on ${plural(chosenCount, noun[0], noun[1])}`;

    return (
        <StandardDialog
            open={open}
            onClose={close}
            title={title}
            subtitle={step === "choose" ? "One field, the same new value on every record chosen. You see what will change before anything does." : undefined}
            actions={step === "choose" ? <>
                <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
                <Button onClick={askPreview} disabled={!ready} isLoading={busy}>Preview</Button>
            </> : step === "preview" ? <>
                <Button variant="outline" onClick={() => { setStep("choose"); setPreview(null); }}>Back</Button>
                <Button onClick={run} disabled={!preview?.change}>Change {plural(preview?.change ?? 0, noun[0], noun[1])}</Button>
            </> : step === "running" ? (
                <Button variant="outline" onClick={() => { stop.current = true; }}>Stop after this batch</Button>
            ) : <>
                <Button variant="outline" onClick={() => { onClose(); onShowRecent(); }}>Recent bulk changes</Button>
                <Button onClick={onClose}>Done</Button>
            </>}
        >
            {/* Escape or a click outside asks first once a field is chosen; nothing closes the window while records are changing. */}
            <UnsavedGuard dirty={(step === "choose" || step === "preview") && !!fieldKey} pending={running || busy || confirming} />
            {step === "choose" ? (
                loadError ? <ErrorState variant="inline" description="The fields couldn't be loaded." onRetry={() => setAttempt((current) => current + 1)} />
                : !fields ? <div className="space-y-3 pb-1" aria-busy="true"><Skeleton className="h-8 w-full" /><Skeleton className="h-8 w-full" /></div>
                : !fields.length ? <p className="pb-1 text-sm text-muted-foreground">There is no field you can change on these {noun[1]}. Ask an admin if you need access.</p>
                : (
                    <div className="space-y-3 pb-1">
                        {chosenCount > BULK_FIELD_UPDATE_MAX ? <p role="alert" className="text-sm text-destructive">At most {BULK_FIELD_UPDATE_MAX.toLocaleString()} {noun[1]} can be changed at once. Narrow the selection first.</p> : null}
                        <div className="space-y-1.5">
                            <Label htmlFor="bulk-field-key">Field</Label>
                            <Select value={fieldKey} onValueChange={pickField}>
                                <SelectTrigger id="bulk-field-key" className="w-full"><SelectValue placeholder="Choose a field" /></SelectTrigger>
                                <SelectContent>
                                    {fields.map((item) => <SelectItem key={item.key} value={item.key}>{item.label}</SelectItem>)}
                                </SelectContent>
                            </Select>
                            {module === "OPPORTUNITY" && !typeId ? <p className="text-xs text-muted-foreground">To change the stage, first choose one opportunity type above the list.</p> : null}
                        </div>
                        {field && !clear ? (
                            field.input === "SOURCE" ? (
                                <div className="space-y-1.5">
                                    <Label htmlFor="bulk-field-value">New value</Label>
                                    <PickOrType id="bulk-field-value" value={typeof value === "string" ? value : ""} onChange={setValue} options={sources} placeholder="Choose or type a source" />
                                </div>
                            ) : (
                                <DynamicField
                                    key={field.key}
                                    field={valueBox(field) as never}
                                    value={value}
                                    onChange={setValue}
                                    helperText={field.dependsOnLabel ? `These choices depend on ${field.dependsOnLabel}. A record whose ${field.dependsOnLabel} doesn't offer the choice is left as it is.`
                                        : field.dependentLabels?.length ? `${field.dependentLabels.join(" and ")} ${field.dependentLabels.length > 1 ? "depend" : "depends"} on this field. A record whose ${field.dependentLabels.join(" or ")} wouldn't belong to the new value is left as it is; nothing is cleared.` : undefined}
                                />
                            )
                        ) : null}
                        {field?.clearable ? (
                            <label className="flex items-center gap-2 text-sm">
                                <Checkbox checked={clear} onCheckedChange={(checked) => { setClear(!!checked); setValue(""); }} />
                                Empty this field instead
                            </label>
                        ) : null}
                        {closedStage ? (
                            <div className="space-y-1.5">
                                <Label htmlFor="bulk-field-note">Reason <span aria-hidden className="text-destructive">*</span></Label>
                                {reasons.length ? (
                                    <Select value={reasons.includes(note) ? note : ""} onValueChange={setNote}>
                                        <SelectTrigger id="bulk-field-note" aria-required className="w-full"><SelectValue placeholder="Choose a reason" /></SelectTrigger>
                                        <SelectContent>{reasons.map((reason) => <SelectItem key={reason} value={reason}>{reason}</SelectItem>)}</SelectContent>
                                    </Select>
                                ) : <Textarea id="bulk-field-note" aria-required rows={2} value={note} onChange={(event) => setNote(event.target.value)} placeholder="Why are these opportunities closed?" />}
                                <p className="text-xs text-muted-foreground">Kept on the stage history of each opportunity.</p>
                            </div>
                        ) : null}
                        {canRunQuietly && field ? (
                            <div className="space-y-1">
                                <label className="flex items-center gap-2 text-sm">
                                    <Checkbox checked={quiet} onCheckedChange={(checked) => setQuiet(!!checked)} aria-describedby="bulk-field-quiet-help" />
                                    {BULK_QUIET_LABEL}
                                </label>
                                <p id="bulk-field-quiet-help" className="text-xs text-muted-foreground">For corrections. Each record is changed and gets its history line as always; automations, webhooks and connected apps are not told. Only admins see this.</p>
                            </div>
                        ) : null}
                        {error ? <p role="alert" className="break-words text-sm text-destructive">{error}</p> : null}
                    </div>
                )
            ) : step === "preview" && preview ? (
                <div className="space-y-3 pb-1">
                    <p className="break-words text-sm"><span className="font-medium">{preview.field.label}</span> <span aria-hidden>→</span><span className="sr-only">becomes</span> <span className="font-medium">{valueText}</span>, for the {plural(preview.total, noun[0], noun[1])} chosen.</p>
                    <ul className="space-y-1.5 rounded-lg border p-3">
                        <li className="text-sm"><span className="font-semibold tabular-nums">{preview.change.toLocaleString()}</span> will change</li>
                        {preview.same ? <li className="text-sm"><span className="font-medium tabular-nums">{preview.same.toLocaleString()}</span> already {preview.same === 1 ? "has" : "have"} this value</li> : null}
                    </ul>
                    {preview.refused.length ? (
                        <div className="rounded-lg border p-3">
                            <BulkRefusedList groups={preview.refused} lead="can't be changed" />
                        </div>
                    ) : null}
                    {preview.change ? (preview.quiet
                        ? <p className="text-xs text-muted-foreground" data-bulk-quiet>Automations and webhooks will not run for this change, as you chose. Each record still gets its history line. You can undo the change for {BULK_CHANGE_UNDO_DAYS} days; the undo doesn’t run them either.</p>
                        : <p className="text-xs text-muted-foreground">Automations and webhooks run for each record, as for a single edit. You can undo the change for {BULK_CHANGE_UNDO_DAYS} days.</p>)
                        : <p className="text-sm text-muted-foreground">Nothing would change.</p>}
                </div>
            ) : totals ? (
                <div className="space-y-3 pb-1" aria-live="polite">
                    {running ? (
                        <>
                            <p className="text-sm">Changing {noun[1]}: <span className="tabular-nums">{totals.reached.toLocaleString()} of {totals.total.toLocaleString()}</span></p>
                            <div role="progressbar" aria-label="Records changed so far" aria-valuemin={0} aria-valuemax={totals.total} aria-valuenow={totals.reached} className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                                <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${totals.total ? Math.round((totals.reached / totals.total) * 100) : 0}%` }} />
                            </div>
                            <p className="text-xs text-muted-foreground">Keep this window open until it finishes.</p>
                        </>
                    ) : (
                        <>
                            <ul className="space-y-1.5 rounded-lg border p-3">
                                <li className="text-sm"><span className="font-semibold tabular-nums">{totals.changed.toLocaleString()}</span> {totals.changed === 1 ? noun[0] : noun[1]} changed{preview ? <>: {preview.field.label} is now {valueText}</> : null}</li>
                                {totals.same ? <li className="text-sm"><span className="font-medium tabular-nums">{totals.same.toLocaleString()}</span> already had this value</li> : null}
                                {totals.total - totals.reached > 0 ? <li className="text-sm"><span className="font-medium tabular-nums">{(totals.total - totals.reached).toLocaleString()}</span> not reached and left as they are</li> : null}
                            </ul>
                            {totals.refused.length ? <div className="rounded-lg border p-3"><BulkRefusedList groups={totals.refused} lead="couldn't be changed" /></div> : null}
                            {totals.error ? <p role="alert" className="break-words text-sm text-destructive">It stopped part way: {totals.error} What was changed stays changed.</p> : null}
                            {totals.changed ? <p className="text-xs text-muted-foreground">{preview?.quiet ? "Automations and webhooks were not run. " : ""}To undo it, open Recent bulk changes within {BULK_CHANGE_UNDO_DAYS} days.</p> : null}
                        </>
                    )}
                </div>
            ) : null}
        </StandardDialog>
    );
}

/** The field as the shared form box needs it: its own kind of input, under the words "New value". */
function valueBox(field: BulkFieldChoice) {
    const type = field.input === "STAGE" || field.input === "PRIORITY" || field.input === "LEAD_STATUS" || field.input === "BOOLEAN" ? "DROPDOWN" : field.input;
    const options = field.input === "BOOLEAN" ? [{ value: "true", label: "Yes" }, { value: "false", label: "No" }] : field.options ?? [];
    return { id: "bulk-field-value", key: "bulk-field-value", label: "New value", type, options, required: false };
}
