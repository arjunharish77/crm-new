"use client";
import { useEffect, useState } from "react";
import { useAuth } from "@/providers/auth-provider";
import { canUseApplications } from "@/lib/application-access";
import {
    applicationRuleSchema,
    defaultApplicationRule,
    formatApplicationNumber,
    type ApplicationNumberRule,
} from "@/lib/application-numbering";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ErrorState } from "@/components/common/error-state";
import { ListPager, usePagedList } from "@/components/common/list-pager";
import { ApplicationSelect, applicationErrorMessage } from "@/components/applications/fields";
import { useRetainedEditorDraft } from "@/providers/editor-draft-provider";
import { useConfirm } from "@/components/common/dialogs-provider";
import { TimeZoneSelect } from "@/components/common/time-zone-select";

const NO_RULES: any[] = [];

export default function NumberingPage() {
    const { user, isLoading } = useAuth();
    const allowed = canUseApplications(user, "manage");
    const [data, setData] = useState<any>(null),
        [error, setError] = useState(""),
        [attempt, setAttempt] = useState(0);
    const { draft, update, current } = useRetainedEditorDraft("application:numbering");
    const form: ApplicationNumberRule = draft.values?.form ?? defaultApplicationRule;
    const [message, setMessage] = useState("");
    // Problems shown beside each field (UI/UX plan §5.16: they were joined into one line).
    const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
    const confirm = useConfirm();
    useEffect(() => {
        if (!allowed) return;
        const controller = new AbortController();
        setError("");
        apiFetch("/applications/numbering", { signal: controller.signal })
            .then((value) => {
                if (!controller.signal.aborted) setData(value);
            })
            .catch((e) => {
                if (!controller.signal.aborted) setError(applicationErrorMessage(e));
            });
        return () => controller.abort();
    }, [allowed, attempt]);
    const change = (patch: Partial<ApplicationNumberRule>) => {
        setMessage("");
        setFieldErrors((current) => {
            const next = { ...current };
            for (const key of Object.keys(patch)) delete next[key];
            return next;
        });
        update({ values: { form: { ...form, ...patch } }, dirty: true, error: "" });
    };
    const select = async (rule: ApplicationNumberRule) => {
        if (current().pending) return;
        if (current().dirty && !(await confirm({ title: "Discard your changes?", description: "The rule you're editing has unsaved changes.", confirmLabel: "Discard changes", destructive: true }))) return;
        setFieldErrors({});
        update({ values: { form: applicationRuleSchema.parse(rule) }, dirty: false, error: "" });
        setMessage("");
    };
    const save = async () => {
        if (current().pending) return;
        const parsed = applicationRuleSchema.safeParse(form);
        if (!parsed.success) {
            const errors: Record<string, string> = {};
            for (const issue of parsed.error.issues) {
                const key = String(issue.path[0] ?? "form");
                errors[key] ??= issue.message;
            }
            setFieldErrors(errors);
            const first = ["prefix", "suffix", "timezone", "padding"].find((key) => errors[key]);
            if (first) document.getElementById("number-" + first)?.focus();
            if (errors.form) update({ error: errors.form });
            return;
        }
        setFieldErrors({});
        update({ pending: true, error: "" });
        try {
            await apiFetch("/applications/numbering", { method: "POST", body: JSON.stringify(parsed.data) });
            update({ dirty: false });
            setMessage("Numbering rule saved. Existing application numbers stay unchanged.");
            setAttempt((n) => n + 1);
        } catch (e) {
            update({ error: applicationErrorMessage(e) });
        } finally {
            update({ pending: false });
        }
    };
    const rulePages = usePagedList<any>(data?.rules ?? NO_RULES, 8);
    const valid = applicationRuleSchema.safeParse(form);
    const preview = valid.success ? formatApplicationNumber(valid.data, "1", new Date()) : "Complete the rule to see a preview";
    if (isLoading) return <p role="status">Loading numbering settings…</p>;
    if (!allowed) return <ErrorState kind="permission" description="Changing application numbering needs the Applications manage permission." />;
    return (
        <div className="@container/numbering min-w-0 space-y-4">
            <PageHeader
                title="Application numbering"
                description="Set the format used when new applications are created."
                backHref="/dashboard/applications"
                backLabel="Applications"
            />
            {error ? (
                <ErrorState description={error} onRetry={() => setAttempt((n) => n + 1)} />
            ) : !data ? (
                <p role="status">Loading numbering settings…</p>
            ) : (
                // The rules in a narrow column, the editor beside it with its boxes side by side, so the
                // whole page is one screen (owner, 24 Dec 2026). The page's own width in rem decides, so with
                // very large text the editor goes below the rules.
                <div className="grid min-w-0 items-start gap-4 @2xl/numbering:grid-cols-[minmax(0,24rem)_minmax(0,1fr)]">
                    <Card className="min-w-0 gap-3 p-4">
                        <div className="space-y-1">
                            <h2 className="font-semibold">Saved rules</h2>
                            <p className="text-xs text-muted-foreground">
                                The most specific matching scope wins. Ties prefer intake, then opportunity type. Opportunity type applies only
                                when an opportunity is linked.
                            </p>
                        </div>
                        <Button
                            className="h-auto min-h-8 max-md:min-h-10 max-w-full self-start whitespace-normal break-words"
                            variant="outline"
                            size="sm"
                            disabled={draft.pending}
                            onClick={() =>
                                select(
                                    data.rules.find((r: ApplicationNumberRule) => !r.universityId && !r.opportunityTypeId && !r.intakeId) ||
                                        defaultApplicationRule,
                                )
                            }
                        >
                            Workspace default
                        </Button>
                        {!data.rules.length && <p className="text-sm">No custom rules. The default format is APP-{"{YYYY}"}-000001.</p>}
                        {data.rules.length ? (
                            <ul className="divide-y rounded-md border">
                                {rulePages.items.map((rule: any) => (
                                    <li key={rule.id} className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2">
                                        <div className="min-w-0 flex-1 basis-48">
                                            <p className="break-words text-sm">
                                                {rule.universityName || "All universities"} · {rule.opportunityTypeName || "All opportunity types"} ·{" "}
                                                {rule.intakeName || "All intakes"}
                                            </p>
                                            <p className="break-all font-mono text-xs text-muted-foreground">
                                                {rule.prefix}
                                                {"0".repeat(rule.padding)}
                                                {rule.suffix}
                                            </p>
                                        </div>
                                        <Button
                                            className="h-auto min-h-7 max-md:min-h-10 max-w-full whitespace-normal break-words"
                                            variant="outline"
                                            size="xs"
                                            disabled={draft.pending}
                                            onClick={() => select(rule)}
                                        >
                                            Edit rule
                                        </Button>
                                    </li>
                                ))}
                            </ul>
                        ) : null}
                        <ListPager paging={rulePages} label="Saved rules" />
                    </Card>
                    <Card className="min-w-0 gap-3 p-4">
                        <div className="space-y-1">
                            <h2 className="font-semibold">Rule editor</h2>
                            <p className="text-xs text-muted-foreground">
                                Saving replaces the rule for the selected scope. Changing scope creates or updates another rule. Numbers use one
                                increasing workspace sequence, which does not reset each year.
                            </p>
                        </div>
                        <fieldset disabled={draft.pending} className="grid min-w-0 gap-x-4 gap-y-3 sm:grid-cols-2 xl:grid-cols-3">
                            <ApplicationSelect
                                id="number-university"
                                label="University (optional)"
                                optional
                                value={form.universityId || ""}
                                items={data.universities}
                                onChange={(v) => change({ universityId: v || null, opportunityTypeId: null, intakeId: null })}
                            />
                            <ApplicationSelect
                                id="number-type"
                                label="Opportunity type (optional)"
                                optional
                                value={form.opportunityTypeId || ""}
                                items={data.types.filter((t: any) => !form.universityId || t.universityId === form.universityId)}
                                onChange={(v) => change({ opportunityTypeId: v || null, intakeId: null })}
                            />
                            <ApplicationSelect
                                id="number-intake"
                                label="Intake (optional)"
                                optional
                                value={form.intakeId || ""}
                                items={data.intakes.filter(
                                    (i: any) =>
                                        (!form.universityId || i.universityId === form.universityId) &&
                                        (!form.opportunityTypeId ||
                                            i.programId === data.types.find((t: any) => t.id === form.opportunityTypeId)?.programId),
                                )}
                                onChange={(v) => change({ intakeId: v || null })}
                            />
                            {(["prefix", "suffix"] as const).map((key) => (
                                <div key={key} className="min-w-0 space-y-1">
                                    <Label htmlFor={"number-" + key}>{key === "prefix" ? "Prefix" : "Suffix"}</Label>
                                    <Input
                                        id={"number-" + key}
                                        value={form[key]}
                                        aria-invalid={!!fieldErrors[key]}
                                        aria-describedby={fieldErrors[key] ? `number-${key}-error` : "number-template-help"}
                                        onChange={(e) => change({ [key]: e.target.value })}
                                    />
                                    {fieldErrors[key] ? <p id={`number-${key}-error`} className="text-xs text-destructive">{fieldErrors[key]}</p> : null}
                                </div>
                            ))}
                            <div className="min-w-0 space-y-1">
                                <Label htmlFor="number-padding">Minimum sequence digits (1–12)</Label>
                                <Input
                                    id="number-padding"
                                    type="number"
                                    min={1}
                                    max={12}
                                    value={form.padding}
                                    aria-invalid={!!fieldErrors.padding}
                                    aria-describedby={fieldErrors.padding ? "number-padding-error" : undefined}
                                    onChange={(e) => change({ padding: Number(e.target.value) })}
                                />
                                {fieldErrors.padding ? <p id="number-padding-error" className="text-xs text-destructive">{fieldErrors.padding}</p> : null}
                            </div>
                            <p id="number-template-help" className="text-xs text-muted-foreground sm:col-span-2 xl:col-span-3">
                                Prefix and suffix support letters, digits, hyphens, underscores, {"{YYYY}"} for the calendar year and{" "}
                                {"{FY}"} for a financial year such as 2026-27.
                            </p>
                            <div className="min-w-0 space-y-1">
                                <Label htmlFor="number-timezone">Time zone (decides when the year changes)</Label>
                                <TimeZoneSelect
                                    id="number-timezone"
                                    value={form.timezone}
                                    onChange={(zone) => change({ timezone: zone })}
                                    invalid={!!fieldErrors.timezone}
                                    describedBy={fieldErrors.timezone ? "number-timezone-error" : undefined}
                                />
                                {fieldErrors.timezone ? <p id="number-timezone-error" className="text-xs text-destructive">{fieldErrors.timezone}</p> : null}
                            </div>
                            <ApplicationSelect
                                id="number-month"
                                label="Financial year starting month"
                                value={String(form.financialYearStartMonth)}
                                items={Array.from({ length: 12 }, (_, i) => ({
                                    id: String(i + 1),
                                    name: new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" }).format(
                                        new Date(Date.UTC(2026, i, 1)),
                                    ),
                                }))}
                                onChange={(v) => change({ financialYearStartMonth: Number(v) })}
                            />
                            <div className="min-w-0 space-y-2 sm:col-span-2 xl:col-span-3">
                                <p className="break-all text-sm">
                                    Example with sequence 1: <strong>{preview}</strong>
                                </p>
                                {draft.dirty && (
                                    <p className="text-xs text-muted-foreground">
                                        Unsaved changes are kept during navigation until refresh or sign out.
                                    </p>
                                )}
                                {draft.error && (
                                    <p role="alert" className="break-words text-sm text-destructive">
                                        {draft.error}
                                    </p>
                                )}
                                {message && (
                                    <p role="status" className="text-sm">
                                        {message}
                                    </p>
                                )}
                                <Button
                                    className="h-auto min-h-8 max-md:min-h-10 max-w-full whitespace-normal break-words"
                                    disabled={draft.pending}
                                    onClick={save}
                                >
                                    {draft.pending ? "Saving…" : "Save rule"}
                                </Button>
                            </div>
                        </fieldset>
                    </Card>
                </div>
            )}
        </div>
    );
}
