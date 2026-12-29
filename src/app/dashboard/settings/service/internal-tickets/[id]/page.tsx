"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { AlertCircle } from "lucide-react";
import { toast } from "sonner";
import { useRecordTitle } from "@/components/app-states/page-title";
import { useConfirm } from "@/components/common/dialogs-provider";
import { ErrorState } from "@/components/common/error-state";
import { ModuleGate } from "@/components/common/module-gate";
import { PageTabs, usePageTab } from "@/components/common/page-tabs";
import { SaveBar } from "@/components/common/save-bar";
import { StatusBadge } from "@/components/common/status-badge";
import { PageHeader } from "@/components/layout/page-header";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useUnsavedChangesGuard } from "@/hooks/use-unsaved-changes-guard";
import { apiFetch } from "@/lib/api";
import { VISIBILITY_LABELS } from "@/lib/internal-tickets/category";
import type { SettingsCategory } from "@/lib/internal-tickets/types";
import type { TicketSettings } from "@/lib/server/internal-tickets/categories";
import { useAuth } from "@/providers/auth-provider";
import { differs } from "../../../components/unsaved-guard";
import { draftOf, inputOf, losesLeadFields, plainErrors, SECTIONS, sectionsWithErrors, visibilityChange, type CategoryDraft, type FieldErrors } from "../category-draft";
import { ChatPanel, DeadlinesPanel, GeneralPanel, PeoplePanel, RaisingPanel, type PanelProps } from "./panels";
import { QuestionsPanel } from "./questions-panel";

const LIST = "/dashboard/settings/service/internal-tickets";
const TABS = SECTIONS.map((section) => ({ value: section.id, label: section.label }));

export default function TicketCategoryPage() {
    return <ModuleGate moduleKey="INTERNAL_TICKETS" name="Internal Tickets"><LoadCategory /></ModuleGate>;
}

function LoadCategory() {
    const { id } = useParams<{ id: string }>();
    const [settings, setSettings] = useState<TicketSettings | null>(null);
    const [failed, setFailed] = useState(false);
    const load = useCallback(async () => {
        setFailed(false);
        try {
            setSettings(await apiFetch<TicketSettings>("/internal-tickets/settings"));
        } catch {
            setFailed(true);
        }
    }, []);
    useEffect(() => { load(); }, [load]);

    const isNew = id === "new";
    const category = settings?.categories.find((entry) => entry.id === id) ?? null;
    if (failed) return <><PageHeader title="Ticket category" backHref={LIST} backLabel="Internal tickets" /><ErrorState description="The category couldn't be loaded." onRetry={load} /></>;
    if (!settings) return <><PageHeader title={isNew ? "Add category" : "Ticket category"} backHref={LIST} backLabel="Internal tickets" /><Skeleton className="h-64 w-full" /></>;
    if (!isNew && !category) return <><PageHeader title="Ticket category" backHref={LIST} backLabel="Internal tickets" /><ErrorState title="Category not found" description="It may have been deleted." /></>;
    return <CategoryEditor key={id} opened={category} settings={settings} />;
}

function CategoryEditor({ opened, settings }: { opened: SettingsCategory | null; settings: TicketSettings }) {
    const router = useRouter();
    const confirm = useConfirm();
    const { user } = useAuth();
    const [category, setCategory] = useState(opened);
    const saved = useMemo(() => draftOf(category, settings), [category, settings]);
    const [draft, setDraft] = useState<CategoryDraft>(saved);
    const [errors, setErrors] = useState<FieldErrors>({});
    const [problem, setProblem] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const [tab, setTab] = usePageTab(TABS, "general", "section");
    const dirty = differs(draft, saved);
    useRecordTitle(category?.name ?? "Add category");
    useUnsavedChangesGuard(dirty, category ? `the changes to “${category.name}”` : "the new category");

    const change = (patch: Partial<CategoryDraft>) => setDraft((current) => ({ ...current, ...patch }));
    /** Takes away the messages of what was just corrected. */
    const clear = (...paths: string[]) => setErrors((current) => Object.fromEntries(Object.entries(current).filter(([path]) => !paths.some((one) => path === one || path.startsWith(`${one}.`)))));
    const showErrors = (found: FieldErrors) => {
        setErrors(found);
        const wrong = sectionsWithErrors(found);
        if (wrong.length && !wrong.includes(tab)) setTab(wrong[0]);
        // The first marked field of that section, once it is on the screen.
        window.setTimeout(() => document.querySelector<HTMLElement>("[data-category-section] [aria-invalid=true]")?.focus(), 60);
    };

    const save = async () => {
        const { input, errors: found } = inputOf(draft, settings.workingHours);
        setProblem(null);
        if (Object.keys(found).length) return showErrors(found);
        if (category?.tickets && visibilityChange(category.visibility, draft.visibility) === "stricter") {
            const many = category.tickets === 1 ? "The ticket already in this category changes" : `All ${category.tickets.toLocaleString()} tickets already in this category change`;
            const mine = draft.visibility === "PRIVATE" && !draft.namedUserIds.includes(user?.id ?? "") ? " You aren't named, so you can only open the ones you are on yourself." : "";
            if (!(await confirm({ title: `Change to “${VISIBILITY_LABELS[draft.visibility].label}”?`, description: `${many} too. People who can open them now may not be able to after this, and making the category more open later won't bring it back for them.${mine}`, confirmLabel: "Change and save" }))) return;
        }
        setSaving(true);
        try {
            const result = await apiFetch<SettingsCategory>(category ? `/internal-tickets/settings/categories/${category.id}` : "/internal-tickets/settings/categories", { method: category ? "PUT" : "POST", body: JSON.stringify(input) });
            setErrors({});
            setDraft(draftOf(result, settings));
            setCategory(result);
            toast.success(category ? "Category saved" : `${result.name} added`);
            if (!category) router.push(LIST);
        } catch (error: any) {
            const fields = plainErrors(error?.body?.fieldErrors ?? {});
            if (Object.keys(fields).length) showErrors(fields);
            else setProblem(error?.message || "The category couldn't be saved. Try again.");
        } finally {
            setSaving(false);
        }
    };

    const panel: PanelProps = { draft, change, clear, errors, category, settings, userId: user?.id ?? null, lost: category ? losesLeadFields(category, settings) : { card: false, questions: false } };
    const wrong = sectionsWithErrors(errors);
    return (
        <div className="min-w-0">
            <PageHeader
                title={category?.name ?? "Add category"}
                backHref={LIST}
                backLabel="Internal tickets"
                meta={category ? <><StatusBadge tone={category.isActive ? "success" : "neutral"} label={category.isActive ? "On" : "Off"} /><span>{category.openTickets === 1 ? "1 open ticket" : `${category.openTickets.toLocaleString()} open tickets`}</span></> : null}
            />
            <PageTabs
                tabs={TABS.map((entry) => ({ ...entry, icon: wrong.includes(entry.value) ? <AlertCircle className="size-3.5 text-destructive" role="img" aria-label="Needs a correction:" /> : undefined }))}
                value={tab}
                onChange={setTab}
                label="Parts of the category"
            />
            <div role="tabpanel" aria-labelledby={`tab-${tab}`} data-category-section={tab} className="mt-3 max-w-4xl">
                {problem ? <p role="alert" className="mb-3 rounded-lg border border-status-danger bg-status-danger/40 px-3 py-2 text-sm">{problem}</p> : null}
                <Card className="gap-0 px-4 py-1">
                    {tab === "general" ? <GeneralPanel {...panel} /> : null}
                    {tab === "people" ? <PeoplePanel {...panel} /> : null}
                    {tab === "raising" ? <RaisingPanel {...panel} /> : null}
                    {tab === "deadlines" ? <DeadlinesPanel {...panel} /> : null}
                    {tab === "questions" ? <QuestionsPanel {...panel} /> : null}
                    {tab === "chat" ? <ChatPanel {...panel} /> : null}
                </Card>
            </div>
            <SaveBar
                className="max-w-4xl"
                dirty={dirty}
                saving={saving}
                onSave={save}
                onDiscard={() => { setDraft(saved); setErrors({}); setProblem(null); }}
                message={wrong.length ? `Check the marked fields in ${SECTIONS.filter((section) => wrong.includes(section.id)).map((section) => section.label).join(", ")}` : category ? undefined : "This category isn't added yet"}
                saveLabel={category ? undefined : "Add category"}
            />
        </div>
    );
}
