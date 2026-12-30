"use client";

import { PageHeader } from "@/components/layout/page-header";

// Priority Module 12's "product catalog" item 4, "admin catalog management UI for universities,
// campuses, programs, courses, intakes, fees, scholarships, eligibility criteria, application
// stages, and document checklists." A 3-level drill-down (University -> Campuses/Programs ->
// Program's own Courses/Intakes/FeePlans/Scholarships/Eligibility/Stages/Checklists), mirroring
// the real hierarchy the schema itself encodes (migrations 0100/0101). `ProductCatalog` and
// `Specialization` are deliberately NOT managed here -- neither is named in this checklist
// item's own wording (see `catalog-postgres.ts`'s own comment on why `ProductCatalog` is
// auto-managed per tenant instead of a user-facing concept).
import { Fragment, useEffect, useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { PageTabs } from "@/components/common/page-tabs";
import { CatalogEntityManager } from "@/components/catalog/catalog-entity-manager";
import { FieldsEditor } from "@/components/admin/fields-editor";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate } from "@/lib/date-format";

const PROGRAM_LEVEL_OPTIONS = [
    { value: "CERTIFICATE", label: "Certificate" },
    { value: "DIPLOMA", label: "Diploma" },
    { value: "UNDERGRADUATE", label: "Undergraduate" },
    { value: "POSTGRADUATE", label: "Postgraduate" },
    { value: "DOCTORATE", label: "Doctorate" },
];

const DISCOUNT_TYPE_OPTIONS = [
    { value: "PERCENTAGE", label: "Percentage" },
    { value: "FIXED_AMOUNT", label: "Fixed amount" },
];

const UNIVERSITY_TABS = [
    { value: "programs", label: "Programs" },
    { value: "campuses", label: "Campuses" },
] as const;

const PROGRAM_TABS = [
    { value: "courses", label: "Courses" },
    { value: "intakes", label: "Intakes" },
    { value: "fee-plans", label: "Fee plans" },
    { value: "scholarships", label: "Scholarships" },
    { value: "eligibility", label: "Eligibility" },
    { value: "stages", label: "Stages" },
    { value: "checklists", label: "Document checklist" },
    { value: "fields", label: "Fields" },
] as const;

/** The fields that applications to this program have: those of every program and its own. */
function useApplicationFields(programId: string | null, version: string) {
    const [fields, setFields] = useState<Array<{ id: string; label: string }>>([]);
    useEffect(() => {
        if (!programId) return;
        let active = true;
        // Without them a stage only can't be asked to need one.
        apiFetch<any[]>("/custom-fields?objectType=APPLICATION")
            .then((rows) => { if (active) setFields((Array.isArray(rows) ? rows : []).filter((field) => field.isActive !== false && (!field.entityTypeId || field.entityTypeId === programId))); })
            .catch(() => { if (active) setFields([]); });
        return () => { active = false; };
    }, [programId, version]);
    return fields;
}

const joined = (...parts: Array<string | number | null | undefined | false>) => parts.filter(Boolean).join(" · ") || null;
const day = (value: unknown) => (value ? formatWorkspaceDate(String(value)) : null);
const levelLabel = (value: unknown) => PROGRAM_LEVEL_OPTIONS.find((option) => option.value === value)?.label;

// One level on screen at a time (settings standard, 24 Dec 2026): the universities; then one university's
// programs and campuses; then one program's courses, intakes, fees and the rest. Opening a row replaces the
// list where it was clicked, with the path above it to go back. It used to add a card lower on the page.
export default function CatalogSettingsPage() {
    const [selectedUniversity, setSelectedUniversity] = useState<any | null>(null);
    const [selectedProgram, setSelectedProgram] = useState<any | null>(null);
    const [universityTab, setUniversityTab] = useState<(typeof UNIVERSITY_TABS)[number]["value"]>("programs");
    const [programTab, setProgramTab] = useState<(typeof PROGRAM_TABS)[number]["value"]>("courses");

    const applicationFields = useApplicationFields(selectedProgram?.id ?? null, programTab);
    const fieldScope = useMemo(() => (selectedProgram ? { entityType: "PROGRAM" as const, typeId: selectedProgram.id as string, typeName: String(selectedProgram.name) } : undefined), [selectedProgram]);

    const path: Array<{ label: string; onOpen: () => void }> = [
        { label: "Universities", onOpen: () => { setSelectedUniversity(null); setSelectedProgram(null); } },
        ...(selectedUniversity ? [{ label: String(selectedUniversity.name), onOpen: () => setSelectedProgram(null) }] : []),
        ...(selectedProgram ? [{ label: String(selectedProgram.name), onOpen: () => {} }] : []),
    ];

    const neededFields = (stage: { requiredFieldIds?: string[] }) => applicationFields.filter((field) => stage.requiredFieldIds?.includes(field.id)).map((field) => field.label).join(", ");

    return (
        <div className="min-w-0 max-w-5xl">
            <PageHeader title="Product catalog" description="Universities, their programs, and each program's courses, fees and admission requirements." />

            {path.length > 1 ? (
                <nav aria-label="Catalog path" className="mb-3 flex min-w-0 flex-wrap items-center gap-1 text-sm">
                    {path.map((step, index) => (
                        <Fragment key={index}>
                            {index > 0 ? <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden /> : null}
                            {index === path.length - 1
                                ? <span aria-current="page" className="min-w-0 truncate font-semibold">{step.label}</span>
                                : <button type="button" onClick={step.onOpen} className="min-w-0 truncate rounded-sm text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{step.label}</button>}
                        </Fragment>
                    ))}
                </nav>
            ) : null}

            {!selectedUniversity ? (
                <CatalogEntityManager
                    entityKey="universities"
                    requiresParent={false}
                    title="Universities"
                    hint="Open a university to see its programs and campuses."
                    emptyDescription="Add your first university to start the catalog."
                    onSelectItem={(item) => { setSelectedUniversity(item); setSelectedProgram(null); setUniversityTab("programs"); }}
                    summary={(item) => joined(item.code, [item.city, item.country].filter(Boolean).join(", "))}
                    fields={[
                        { key: "name", label: "Name", type: "text" },
                        { key: "code", label: "Code", type: "text" },
                        { key: "country", label: "Country", type: "text" },
                        { key: "city", label: "City", type: "text" },
                        { key: "website", label: "Website", type: "text" },
                        { key: "isActive", label: "Active", type: "boolean", defaultValue: true },
                    ]}
                />
            ) : !selectedProgram ? (
                <>
                    <PageTabs tabs={UNIVERSITY_TABS} value={universityTab} onChange={setUniversityTab} label={`${selectedUniversity.name}`} className="mb-3" />
                    <div role="tabpanel" aria-labelledby={`tab-${universityTab}`}>
                        {universityTab === "programs" ? (
                            <CatalogEntityManager
                                key="programs"
                                entityKey="programs"
                                parentId={selectedUniversity.id}
                                title="Programs"
                                hint="Open a program to set its courses, intakes, fees and requirements."
                                emptyDescription="Add a program this university offers, such as MBA or Bachelor of Science."
                                onSelectItem={(item) => { setSelectedProgram(item); setProgramTab("courses"); }}
                                summary={(item) => joined(levelLabel(item.level), item.durationMonths ? `${item.durationMonths} months` : null, item.description)}
                                fields={[
                                { key: "name", label: "Name", type: "text" },
                                { key: "level", label: "Level", type: "select", options: PROGRAM_LEVEL_OPTIONS, defaultValue: "UNDERGRADUATE" },
                                { key: "durationMonths", label: "Duration (months)", type: "number" },
                                { key: "description", label: "Description", type: "textarea" },
                                { key: "isActive", label: "Active", type: "boolean", defaultValue: true },
                            ]}
                            />
                        ) : (
                            <CatalogEntityManager
                                key="campuses"
                                entityKey="campuses"
                                parentId={selectedUniversity.id}
                                title="Campuses"
                                emptyDescription="Add a campus of this university."
                                summary={(item) => [item.addressLine, item.city, item.state, item.country].filter(Boolean).join(", ")}
                                fields={[
                                { key: "name", label: "Name", type: "text" },
                                { key: "addressLine", label: "Address", type: "text" },
                                { key: "city", label: "City", type: "text" },
                                { key: "state", label: "State", type: "text" },
                                { key: "country", label: "Country", type: "text" },
                                { key: "isActive", label: "Active", type: "boolean", defaultValue: true },
                            ]}
                            />
                        )}
                    </div>
                </>
            ) : (
                <>
                    <PageTabs tabs={PROGRAM_TABS} value={programTab} onChange={setProgramTab} label={`${selectedProgram.name}`} className="mb-3" />
                    <div role="tabpanel" aria-labelledby={`tab-${programTab}`}>
                        {programTab === "courses" ? (
                            <CatalogEntityManager
                                key="courses"
                                entityKey="courses"
                                parentId={selectedProgram.id}
                                title="Courses"
                                emptyDescription="Add a course or major within this program."
                                summary={(item) => joined(item.code, item.description)}
                                fields={[
                                    { key: "name", label: "Name", type: "text" },
                                    { key: "code", label: "Code", type: "text" },
                                    { key: "description", label: "Description", type: "textarea" },
                                    { key: "isActive", label: "Active", type: "boolean", defaultValue: true },
                                ]}
                            />
                        ) : programTab === "intakes" ? (
                            <CatalogEntityManager
                                key="intakes"
                                entityKey="intakes"
                                parentId={selectedProgram.id}
                                title="Intakes"
                                emptyDescription="Add an admission cycle for this program, such as Fall 2026."
                                summary={(item) => joined(item.startDate ? `Starts ${day(item.startDate)}` : null, item.applicationDeadline ? `apply by ${day(item.applicationDeadline)}` : null, item.capacity ? `${item.capacity} seats` : null)}
                                fields={[
                                    { key: "name", label: "Name", type: "text" },
                                    { key: "startDate", label: "Start date", type: "date" },
                                    { key: "endDate", label: "End date", type: "date" },
                                    { key: "applicationDeadline", label: "Application deadline", type: "date" },
                                    { key: "capacity", label: "Capacity", type: "number" },
                                    { key: "isActive", label: "Active", type: "boolean", defaultValue: true },
                                ]}
                            />
                        ) : programTab === "fee-plans" ? (
                            <CatalogEntityManager
                                key="fee-plans"
                                entityKey="fee-plans"
                                parentId={selectedProgram.id}
                                title="Fee plans"
                                emptyDescription="Add a fee structure for this program."
                                summary={(item) => joined(item.tuitionFeeTotal ? `Tuition ${item.currency ?? ""} ${Number(item.tuitionFeeTotal).toLocaleString()}`.replace("  ", " ") : null)}
                                fields={[
                                    { key: "name", label: "Name", type: "text" },
                                    { key: "currency", label: "Currency", type: "text", defaultValue: "INR" },
                                    { key: "applicationFee", label: "Application fee", type: "number" },
                                    { key: "admissionFee", label: "Admission fee", type: "number" },
                                    { key: "tuitionFeeTotal", label: "Tuition fee total", type: "number" },
                                    { key: "isActive", label: "Active", type: "boolean", defaultValue: true },
                                ]}
                            />
                        ) : programTab === "scholarships" ? (
                            <CatalogEntityManager
                                key="scholarship-rules"
                                entityKey="scholarship-rules"
                                parentId={selectedProgram.id}
                                title="Scholarships"
                                emptyDescription="Add a scholarship or discount for this program."
                                summary={(item) => joined(item.discountValue ? (item.discountType === "PERCENTAGE" ? `${item.discountValue}% off` : `${Number(item.discountValue).toLocaleString()} off`) : null, item.description)}
                                fields={[
                                    { key: "name", label: "Name", type: "text" },
                                    { key: "description", label: "Description", type: "textarea" },
                                    { key: "discountType", label: "Discount type", type: "select", options: DISCOUNT_TYPE_OPTIONS, defaultValue: "PERCENTAGE" },
                                    { key: "discountValue", label: "Discount value", type: "number" },
                                    { key: "isActive", label: "Active", type: "boolean", defaultValue: true },
                                ]}
                            />
                        ) : programTab === "eligibility" ? (
                            <CatalogEntityManager
                                key="eligibility-rules"
                                entityKey="eligibility-rules"
                                parentId={selectedProgram.id}
                                title="Eligibility rules"
                                emptyDescription="Add something applicants must meet for this program."
                                summary={(item) => joined(item.minPercentage ? `At least ${item.minPercentage}%` : null, item.requiredEntranceExam, item.description)}
                                fields={[
                                    { key: "name", label: "Name", type: "text" },
                                    { key: "description", label: "Description", type: "textarea" },
                                    { key: "minEducationLevel", label: "Minimum education level", type: "select", options: [{value:"CLASS_10",label:"Class 10"},{value:"CLASS_12",label:"Class 12"},{value:"BACHELORS",label:"Bachelor’s degree"},{value:"MASTERS",label:"Master’s degree"},{value:"DOCTORATE",label:"Doctorate"}] },
                                    { key: "minPercentage", label: "Min percentage", type: "number" },
                                    { key: "requiredEntranceExam", label: "Required entrance exam", type: "text" },
                                    { key: "isActive", label: "Active", type: "boolean", defaultValue: true },
                                ]}
                            />
                        ) : programTab === "stages" ? (
                            <CatalogEntityManager
                                key="application-stages"
                                entityKey="application-stages"
                                parentId={selectedProgram.id}
                                title="Application stages"
                                emptyDescription="Add a stage that applications to this program go through."
                                summary={(item) => joined(item.slaDays ? `${item.slaDays} days` : null, item.isWon ? "Won" : item.isClosed ? "Closed" : null, item.requiresVerifiedDocuments && "needs verified documents", item.requiresEligibility && "needs eligibility", neededFields(item) && `needs ${neededFields(item)}`)}
                                fields={[
                                    { key: "name", label: "Name", type: "text" },
                                    { key: "slaDays", label: "SLA (days)", type: "number" },
                                    { key: "color", label: "Color", type: "text", placeholder: "#3b82f6" },
                                    { key: "isClosed", label: "Closed stage", type: "boolean" },
                                    { key: "isWon", label: "Won stage (does not create enrollment)", type: "boolean" },
                                    { key: "requiresVerifiedDocuments", label: "Require verified documents before entry", type: "boolean" },
                                    { key: "requiresEligibility", label: "Require eligibility checks to be met before entry", type: "boolean" },
                                    {
                                        key: "requiredFieldIds", label: "Fields that must be filled in before entry", type: "choices", options: applicationFields.map((field) => ({ value: field.id, label: field.label })),
                                        help: applicationFields.length ? "An application can't be moved into this stage while one of these is empty." : "Applications have no fields of your own yet. Add them in the Fields tab.",
                                    },
                                ]}
                            />
                        ) : programTab === "fields" ? (
                            <FieldsEditor key={selectedProgram.id} objectType="APPLICATION" scope={fieldScope} />
                        ) : (
                            <CatalogEntityManager
                                key="application-checklists"
                                entityKey="application-checklists"
                                parentId={selectedProgram.id}
                                title="Document checklist"
                                emptyDescription="Add a document applicants must or may submit for this program."
                                summary={(item) => joined(item.isRequired ? "Required" : "Optional", item.description)}
                                fields={[
                                    { key: "name", label: "Name", type: "text" },
                                    { key: "description", label: "Description", type: "textarea" },
                                    { key: "isRequired", label: "Required", type: "boolean", defaultValue: true },
                                    { key: "isActive", label: "Active", type: "boolean", defaultValue: true },
                                ]}
                            />
                        )}
                    </div>
                </>
            )}
        </div>
    );
}
