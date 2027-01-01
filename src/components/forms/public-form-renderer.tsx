import { useEffect, useState, useMemo } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PhoneInput } from "@/components/common/phone-input";
import { phoneCountry } from "@/lib/phone-client";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { apiFetch } from "@/lib/api";
import { toast } from "sonner";
import { browserUuid } from "@/lib/browser-id";
import { FORM_HONEYPOT_FIELD, formFieldTarget } from "@/lib/forms/form-answers";
import { codeNeededBy, FormCodeStep, type NeedsCode } from "@/components/forms/form-code-step";
import { CheckCircle2 } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { useSearchParams } from "next/navigation";
import { type LogicRule } from "@/lib/forms/visibility";
import { checkFormValues, formFieldKind, formFieldOptions, formVisibility, type FormLayout } from "@/lib/forms/form-schema";
import type { FormDependentChoices } from "@/lib/forms/dependent-choices";
import { DependentChoiceLines, DependentChoicesStatus, dependentHelpId, useDependentChoices } from "@/components/forms/use-dependent-choices";
import { formAutofillHint } from "@/lib/forms/form-autofill";
import { safeFormRedirectUrl } from "@/lib/forms/redirect-url";
import { safeFormCss } from "@/lib/forms/custom-css";
import { storageGet, storageSet, storageRemove } from "@/lib/storage";
import { sectionHeading } from "@/lib/forms/section-names";
import { cn } from "@/lib/utils";

type FormField = { id: string; label: string; type?: string; tabId?: string; helpText?: string; [key: string]: any };

interface FormConfig {
    defaultPhoneCountry?: string;
    fields: any[];
    successMessage?: string;
    redirectUrl?: string;
    theme?: string;
    customCss?: string;
    submitButtonText?: string;
    layoutColumns?: number;
    tabs?: Array<{ id: string; label: string; logic?: LogicRule }>;
    sections?: Array<{ id: string; tabId: string; label: string; logic?: LogicRule }>;
    useMultiStep?: boolean;
    showSectionNames?: boolean;
    // Dropdowns whose choices depend on another question of this form (lib/forms/dependent-choices.ts).
    dependentChoices?: FormDependentChoices;
    /** It always asks for a code before it takes an entry. Left out: only in a flood, and then the answer says so. */
    asksForCode?: boolean;
}

interface RendererProps {
    slug: string;
    config: FormConfig;
}

export function PublicFormRenderer({ slug, config }: RendererProps) {
    const searchParams = useSearchParams();
    const [formData, setFormData] = useState<Record<string, any>>({});
    const [submitting, setSubmitting] = useState(false);
    const [honeypot, setHoneypot] = useState("");
    const [submitted, setSubmitted] = useState(false);
    // Problems shown beside each field and summarised at the top (they were a
    // single toast listing field names).
    const [errors, setErrors] = useState<Record<string, string>>({});
    const [submitError, setSubmitError] = useState<string | null>(null);
    const [needsCode, setNeedsCode] = useState<NeedsCode | null>(null);
    const [activeTabId, setActiveTabId] = useState(config.tabs?.[0]?.id || "tab_1");
    // Stable per-page-load id, not tied to any user identity -- just enough to bucket
    // "did this same visit reach tab N" for the drop-off report without correlating to a
    // real person.
    const [sessionId] = useState(browserUuid);
    const fields = Array.isArray(config.fields) ? config.fields : [];
    const tabs = config.tabs?.length ? config.tabs : [{ id: "tab_1", label: "Tab 1" }];
    const sections = config.sections?.length ? config.sections : [{ id: "section_1", tabId: tabs[0].id, label: "Section 1" }];
    const draftKey = `crm-form-draft:${slug}`;

    // What is shown is worked out by the same code the server uses to check the answers
    // (lib/forms/form-schema.ts): fields, sections and tabs, conditions and Opportunity Type
    // scoping included. A section or tab with nothing left to show is hidden too.
    const layout = useMemo<FormLayout>(() => ({ fields, tabs, sections }), [fields, tabs, sections]);
    const visibility = useMemo(() => formVisibility(layout, formData), [layout, formData]);
    // A dropdown that depends on another question offers only the choices of that question's answer,
    // as the CRM's own forms do; a choice that no longer belongs is cleared and the person is told
    // ("Course was cleared because University changed.", under the question and read out once by a
    // screen reader). Shared with the form filled in inside the CRM (use-dependent-choices.tsx).
    // The server checks the pair again when the form is sent.
    const choices = useDependentChoices({ layout, choices: config.dependentChoices, values: formData, shown: visibility.fieldIds });
    const optionsOf = (field: FormField) => choices.optionsOf(field);

    // Initialize pre-fill from URL params
    useEffect(() => {
        const initialData: Record<string, any> = {};

        fields.forEach(field => {
            // Check for mapping name or field label in URL params
            const mappingKey = field.mapping?.toLowerCase();
            const labelKey = field.label?.toLowerCase().replace(/\s+/g, '_');

            const value = searchParams.get(mappingKey || "") || searchParams.get(labelKey || "");
            if (value) {
                initialData[field.id] = value;
            } else if (field.defaultValue) {
                initialData[field.id] = field.defaultValue;
            }
        });

        const savedDraft = typeof window !== "undefined" ? storageGet(draftKey) : null;
        const draftData = parseDraft(savedDraft);
        // A saved or pre-filled choice that doesn't belong to its parent's answer is left out.
        setFormData(prev => choices.settle({ ...prev, ...initialData, ...draftData }));
    }, [fields, searchParams]);

    useEffect(() => {
        if (submitted || Object.keys(formData).length === 0) return;
        storageSet(draftKey, JSON.stringify(formData));
    }, [draftKey, formData, submitted]);

    // Drop-off telemetry: fires on mount (tab 0) and every subsequent tab change, completely
    // separate from the final submit call -- this is the only thing that can ever tell you
    // how far a real visitor got before abandoning a multi-tab form. sendBeacon is preferred
    // since it's designed to survive the page unloading immediately after (e.g. closing the
    // tab mid-abandon), which a normal fetch call is not guaranteed to.
    useEffect(() => {
        if (submitted) return;
        const payload = JSON.stringify({ sessionId, tabId: activeTabId });
        const url = `/api/public/forms/${slug}/progress`;
        if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
            navigator.sendBeacon(url, new Blob([payload], { type: "application/json" }));
        } else {
            fetch(url, { method: "POST", body: payload, headers: { "Content-Type": "application/json" }, keepalive: true }).catch(() => undefined);
        }
        // Deliberately scoped to activeTabId/submitted only -- sessionId/slug never change
        // after mount, and tabs is a fresh array reference every render in the single-tab
        // fallback case, which would otherwise re-fire the beacon on every keystroke.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeTabId, submitted]);

    const visibleSections = sections.filter((section) => visibility.sectionIds.has(section.id));
    const visibleTabs = useMemo(() => tabs.filter((tab) => visibility.tabIds.has(tab.id)), [tabs, visibility]);
    const visibleFields = fields.filter((field) => visibility.fieldIds.has(field.id));

    useEffect(() => {
        if (visibleTabs.length && !visibleTabs.some((tab) => tab.id === activeTabId)) {
            setActiveTabId(visibleTabs[0].id);
        }
    }, [visibleTabs, activeTabId]);

    const activeTabIndex = visibleTabs.findIndex((tab) => tab.id === activeTabId);

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();

        // The same checks the server makes. Answers to hidden questions are left out.
        const checked = checkFormValues(layout, formData, { phoneCountry: phoneCountry(config.defaultPhoneCountry), notNeeded: choices.notNeeded });
        setErrors(checked.fieldErrors);
        setSubmitError(null);
        const firstInvalid = visibleFields.find((field) => checked.fieldErrors[field.id]);
        if (firstInvalid) {
            focusField(firstInvalid);
            return;
        }

        setSubmitting(true);
        // Only answers to the questions shown, cleaned as the server cleans them.
        const payload: Record<string, any> = { ...checked.answers };

        // Capture UTM Parameters
        const utms = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];
        utms.forEach(utm => {
            const val = searchParams.get(utm);
            if (val) payload[utm] = val;
        });

        if (honeypot) payload[FORM_HONEYPOT_FIELD] = honeypot;

        // Add metadata
        payload._metadata = {
            url: window.location.href,
            referrer: document.referrer,
            touch: navigator.maxTouchPoints > 1,
            session: sessionId,
            timestamp: new Date().toISOString()
        };
        try {
            try {
                await sendEntry(payload);
            } catch (error) {
                const need = await codeNeededBy(error, slug, payload);
                if (!need) throw error;
                setNeedsCode(need);
                setSubmitting(false);
            }
        } catch (error) {
            showRefusal(error);
        }
    };

    async function sendEntry(payload: Record<string, unknown>) {
        const result = await apiFetch<{ warnings?: string[] }>(`/public/forms/${slug}/submit`, {
            method: 'POST',
            body: JSON.stringify(payload)
        });

        if (Array.isArray(result?.warnings)) {
            result.warnings.forEach((warning) => toast.warning(warning));
        }

        storageRemove(draftKey);
        setSubmitted(true);
        const redirectTo = safeFormRedirectUrl(config.redirectUrl);
        if (redirectTo) {
            setTimeout(() => {
                window.location.assign(redirectTo);
            }, 2000);
        }
    }

    function showRefusal(error: any) {
        // A refusal from the server's check is shown by each question, like the page's own.
        const fieldErrors = error?.body?.fieldErrors;
        if (fieldErrors && typeof fieldErrors === "object") {
            setErrors(fieldErrors);
            const first = visibleFields.find((field) => fieldErrors[field.id]);
            if (first) focusField(first);
        }
        setSubmitError(error?.message || "Your answers couldn't be sent. Try again.");
        setSubmitting(false);
    }

    /** From the code back to the form, which still has everything in it. */
    function leaveCode(error?: unknown) {
        const way = needsCode?.sent?.way ?? needsCode?.ways[0]?.way;
        setNeedsCode(null);
        if (error) { showRefusal(error); return; }
        const own = visibleFields.find((field) => { const target = formFieldTarget(field); return target?.module === "lead" && target.key.toLowerCase() === (way === "EMAIL" ? "email" : "phone"); });
        if (own) focusField(own);
    }

    // Show the field's tab, then move focus to it.
    function focusField(field: FormField) {
        const tabId = field.tabId || tabs[0]?.id;
        if (tabId && tabId !== activeTabId) setActiveTabId(tabId);
        window.setTimeout(() => {
            const element = document.getElementById(field.id) ?? document.querySelector<HTMLElement>(`[name="${CSS.escape(field.id)}"]`) ?? document.getElementById(`${field.id}-error`);
            element?.focus();
            element?.scrollIntoView({ block: "center", behavior: "smooth" });
        }, 0);
    }
    const errorEntries = visibleFields.filter((field) => errors[field.id]);
    const describedBy = (field: FormField) => [field.helpText ? `${field.id}-help` : null, dependentHelpId(choices, field), errors[field.id] ? `${field.id}-error` : null].filter(Boolean).join(" ") || undefined;
    const fieldA11y = (field: FormField) => ({ "aria-invalid": errors[field.id] ? true : undefined, "aria-describedby": describedBy(field) });

    if (submitted) {
        return (
            <div className="text-center py-12 animate-in fade-in zoom-in duration-300">
                <div className="inline-flex items-center justify-center w-20 h-20 rounded-full bg-status-success mb-6">
                    <CheckCircle2 className="h-10 w-10 text-status-success-foreground" aria-hidden />
                </div>
                <h2 className="text-2xl font-semibold text-foreground mb-2" role="status">Thank you</h2>
                <p className="text-muted-foreground text-lg">{config.successMessage || "Thank you for your submission."}</p>
            </div>
        );
    }

    const handleChange = (id: string, value: any) => {
        // A choice that no longer belongs to the new answer is cleared, and the person is told.
        const { next: settled, cleared } = choices.change(formData, id, value);
        setFormData(settled);
        if (errors[id] || cleared.some((item) => errors[item.fieldId])) {
            setErrors((current) => { const next = { ...current }; delete next[id]; for (const item of cleared) delete next[item.fieldId]; return next; });
        }
    };

    const clearDraft = () => {
        storageRemove(draftKey);
        setFormData({});
        choices.forget();
        toast.success("Draft cleared");
    };

    return (
        <>
            {config.customCss && <style dangerouslySetInnerHTML={{ __html: safeFormCss(config.customCss) }} />}
            {needsCode ? <FormCodeStep slug={slug} need={needsCode} theme={config.theme || "default"} onNeed={setNeedsCode} onSend={sendEntry} onBack={leaveCode} /> : null}
            {/* Hidden and not taken away while the code is asked for, so that everything typed is still there. */}
            <form onSubmit={handleSubmit} noValidate style={needsCode ? { display: "none" } : undefined} className={`space-y-4 form-theme-${config.theme || 'default'}`}>
                {/* Spam trap: hidden from people and screen readers; form-filling bots fill it in. */}
                <div aria-hidden="true" style={{ position: "absolute", left: "-10000px", top: "auto", width: 1, height: 1, overflow: "hidden" }}>
                    <label htmlFor={FORM_HONEYPOT_FIELD}>Leave this field empty</label>
                    <input id={FORM_HONEYPOT_FIELD} name={FORM_HONEYPOT_FIELD} type="text" tabIndex={-1} autoComplete="off" value={honeypot} onChange={(event) => setHoneypot(event.target.value)} />
                </div>
                <DependentChoicesStatus choices={choices} />
                {errorEntries.length > 0 && (
                    <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm">
                        <p className="font-semibold text-destructive">{errorEntries.length === 1 ? "One answer needs fixing" : `${errorEntries.length} answers need fixing`}</p>
                        <ul className="mt-1 list-disc space-y-0.5 pl-5">
                            {errorEntries.map((field) => (
                                <li key={field.id}>
                                    <button type="button" className="text-left underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => focusField(field)}>{errors[field.id]}</button>
                                </li>
                            ))}
                        </ul>
                    </div>
                )}
                {submitError && (
                    <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">{submitError}</div>
                )}
                {Object.keys(formData).length > 0 && (
                    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                        <span>Draft is saved automatically on this device.</span>
                        <button type="button" className="rounded-sm font-semibold text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={clearDraft}>Clear draft</button>
                    </div>
                )}
                {fields.length === 0 && (
                    <div className="rounded-lg border border-dashed border-border bg-muted/40 p-6 text-center text-sm text-muted-foreground">
                        This form does not have any fields yet.
                    </div>
                )}
                {visibleTabs.length > 1 && (
                    <div className="flex min-w-0 max-w-full gap-2 border-b border-border overflow-x-auto">
                        {visibleTabs.map((tab) => (
                            <button
                                key={tab.id}
                                type="button"
                                onClick={() => setActiveTabId(tab.id)}
                                className={`min-w-0 shrink-0 max-w-full break-words px-3 py-2 text-sm font-semibold border-b-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${activeTabId === tab.id ? "border-primary text-primary" : "border-transparent text-muted-foreground"}`}
                            >
                                {tab.label}
                            </button>
                        ))}
                    </div>
                )}
                {visibleSections.filter((section) => section.tabId === activeTabId).map((section) => {
                    const sectionFields = visibleFields.filter((field) => (field.tabId || tabs[0].id) === activeTabId && (field.sectionId || sections.find((item) => item.tabId === activeTabId)?.id) === section.id);
                    if (sectionFields.length === 0) return null;
                    return (
                        <div key={section.id} className="space-y-3">
                            {config.showSectionNames !== false && sectionHeading(section.label) ? <h3 className="text-sm font-semibold text-foreground">{sectionHeading(section.label)}</h3> : null}
                            <div className={config.layoutColumns === 1 ? "grid grid-cols-1 gap-4" : "grid grid-cols-1 @min-[440px]/public-form:grid-cols-2 gap-4"}>
                {sectionFields.map((field) => { const kind = formFieldKind(field); const required = field.required && !choices.notNeeded.has(field.id); return (
                    <div key={field.id} className={cn("min-w-0 break-words space-y-2 animate-in fade-in slide-in-from-top-2 duration-200", kind === "phone" && config.layoutColumns !== 1 && "@min-[440px]/public-form:col-span-2")}>
                        {kind !== 'hidden' && (
                            <Label htmlFor={field.id} className="text-sm font-semibold text-foreground">
                                {field.label}
                                {required && <span className="text-destructive ml-1" aria-hidden>*</span>}{required && <span className="sr-only"> (required)</span>}
                            </Label>
                        )}

                        <div className="relative">
                            {kind === 'hidden' ? (
                                <input id={field.id} type="hidden" value={formData[field.id] || ''} readOnly />
                            ) : kind === 'textarea' ? (
                                <Textarea
                                    id={field.id}
                                    {...fieldA11y(field)}
                                    placeholder={field.placeholder}
                                    value={formData[field.id] || ''}
                                    onChange={e => handleChange(field.id, e.target.value)}
                                    className="min-h-[120px] resize-y"
                                />
                            ) : kind === 'select' ? (
                                <Select onValueChange={val => handleChange(field.id, val)} value={formData[field.id] || ''}>
                                    <SelectTrigger id={field.id} className="w-full" {...fieldA11y(field)}>
                                        <SelectValue placeholder={field.placeholder || "Select option…"} />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {optionsOf(field).map((opt) => (
                                            <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            ) : (kind === 'multi' || kind === 'boolean') ? (
                                <div className="space-y-2 pt-1">
                                    {kind === 'multi' ? (
                                        formFieldOptions(field).map((opt) => (
                                            <div key={opt.value} className="flex items-center space-x-2">
                                                <Checkbox
                                                    id={`${field.id}-${opt.value}`}
                                                    {...fieldA11y(field)}
                                                    checked={(formData[field.id] || []).includes(opt.value)}
                                                    onCheckedChange={(checked) => {
                                                        const current = formData[field.id] || [];
                                                        if (checked) {
                                                            handleChange(field.id, [...current, opt.value]);
                                                        } else {
                                                            handleChange(field.id, current.filter((v: string) => v !== opt.value));
                                                        }
                                                    }}
                                                />
                                                <label htmlFor={`${field.id}-${opt.value}`} className="min-w-0 break-words text-sm font-medium leading-snug cursor-pointer">
                                                    {opt.label}
                                                </label>
                                            </div>
                                        ))
                                    ) : (
                                        <div className="flex items-center space-x-2">
                                            <Checkbox
                                                id={field.id}
                                                {...fieldA11y(field)}
                                                checked={formData[field.id] || false}
                                                onCheckedChange={(checked) => handleChange(field.id, checked)}
                                            />
                                            <label htmlFor={field.id} className="min-w-0 break-words text-sm font-medium leading-snug cursor-pointer">
                                                {field.placeholder || "Confirm"}
                                            </label>
                                        </div>
                                    )}
                                </div>
                            ) : kind === 'radio' ? (
                                <div className="space-y-2 pt-1">
                                    {optionsOf(field).map((opt) => (
                                        <div key={opt.value} className="flex items-center space-x-2">
                                            <input
                                                type="radio"
                                                id={`${field.id}-${opt.value}`}
                                                name={field.id}
                                                {...fieldA11y(field)}
                                                value={opt.value}
                                                checked={formData[field.id] === opt.value}
                                                onChange={e => handleChange(field.id, e.target.value)}
                                                className="h-4 w-4 border-border text-primary focus:ring-primary"
                                            />
                                            <label htmlFor={`${field.id}-${opt.value}`} className="text-sm font-medium leading-none cursor-pointer text-foreground">
                                                {opt.label}
                                            </label>
                                        </div>
                                    ))}
                                </div>
                            ) : kind === 'phone' ? (
                                <PhoneInput id={field.id} aria-label={field.label} {...fieldA11y(field)} value={formData[field.id] || ''} onChange={value => handleChange(field.id, value)} defaultCountry={phoneCountry(config.defaultPhoneCountry)} />
                            ) : kind === 'file' ? (
                                <div className="rounded-md bg-status-warning px-3 py-2 text-sm text-status-warning-foreground">
                                    File upload fields are not supported in this hosted form yet.
                                </div>
                            ) : kind === 'readonly' ? (
                                <Input
                                    id={field.id}
                                    type="text"
                                    value={formData[field.id] || field.defaultValue || ''}
                                    readOnly
                                    className="w-full bg-muted/40"
                                />
                            ) : (
                                <Input
                                    id={field.id}
                                    {...fieldA11y(field)}
                                    autoComplete={formAutofillHint(field, kind)}
                                    type={kind === 'number' ? 'number' : kind === 'email' ? 'email' : kind === 'date' ? 'date' : kind === 'url' ? 'url' : 'text'}
                                    placeholder={field.placeholder}
                                    value={formData[field.id] || ''}
                                    onChange={e => handleChange(field.id, e.target.value)}
                                    className="w-full"
                                />
                            )}
                        </div>
                        {kind !== 'hidden' && field.helpText && <p id={`${field.id}-help`} className="text-xs text-muted-foreground mt-1">{field.helpText}</p>}
                        {kind !== 'hidden' ? <DependentChoiceLines choices={choices} field={field} answered={!!formData[field.id]} className="mt-1" /> : null}
                        {errors[field.id] ? <p id={`${field.id}-error`} tabIndex={-1} className="text-xs font-medium text-destructive">{errors[field.id]}</p> : null}
                    </div>
                ); })}
                            </div>
                        </div>
                    );
                })}

                {config.asksForCode && activeTabIndex === visibleTabs.length - 1 ? <p className="text-xs text-muted-foreground">We check your email address or phone number with a code before we take your answers.</p> : null}
                <div className="flex flex-wrap gap-2">
                    {activeTabIndex > 0 && (
                        <Button type="button" variant="outline" className="w-full h-auto min-h-10 whitespace-normal py-3 text-base font-semibold" onClick={() => setActiveTabId(visibleTabs[activeTabIndex - 1].id)}>
                            Previous
                        </Button>
                    )}
                    {config.useMultiStep && activeTabIndex >= 0 && activeTabIndex < visibleTabs.length - 1 ? (
                        <Button type="button" className="w-full h-auto min-h-10 whitespace-normal py-3 text-base font-semibold" onClick={() => setActiveTabId(visibleTabs[activeTabIndex + 1].id)}>
                            Next
                        </Button>
                    ) : (
                <Button type="submit" className="w-full h-auto min-h-10 whitespace-normal py-3 text-base font-semibold shadow-sm transition-transform hover:scale-[1.01] active:scale-[0.99]" disabled={submitting}>
                    {submitting ? (
                        <div className="flex items-center gap-2">
                            <span className="h-4 w-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                            Submitting…
                        </div>
                    ) : (config.submitButtonText || "Submit")}
                </Button>
                    )}
                </div>
            </form>
        </>
    );
}

function parseDraft(value: string | null) {
    if (!value) return {};
    try {
        return JSON.parse(value);
    } catch {
        return {};
    }
}
