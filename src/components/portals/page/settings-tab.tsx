"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { ErrorState } from "@/components/common/error-state";
import { SaveBar } from "@/components/common/save-bar";
import { Section } from "@/components/common/section";
import { SourceValue } from "@/components/leads/source-values";
import { TableSkeleton } from "@/components/common/skeletons";
import { SettingsSections } from "@/components/layout/settings-sections";
import { ChoiceList } from "@/components/targets/choice-list";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useUnsavedChangesGuard } from "@/hooks/use-unsaved-changes-guard";
import { PROOF_WAYS, PROOF_WORDS, type ProofWay } from "@/lib/booking/settings";
import { packOf } from "@/lib/portals/packs";
import { portalSettingsSchema, type PortalSettings } from "@/lib/portals/settings";
import { ChoiceControl, NumberControl, SwitchControl, TextControl } from "../builder/controls";
import { fieldErrors, portalApi, saidBy, type PortalAnswer, type PortalOptions } from "../portal-api";
import { NewsSection } from "./news-section";
import { PartnerLink } from "./partner-link";
import { ShownFieldsSection } from "./shown-fields";
import { readDays, readHours, stageNames, wordsOfStage, writeStage, type StageName } from "./stage-words";

type Set = <K extends keyof PortalSettings>(part: K, change: Partial<PortalSettings[K]>) => void;
const named = (list: ReadonlyArray<{ id: string; name: string }>) => list.map(({ id, name }) => ({ value: id, label: name }));

/** How the portal works. A change counts at once, on staging and live. */
export function SettingsTab({ answer, onChanged }: { answer: PortalAnswer; onChanged: (answer: PortalAnswer) => void }) {
    const { portal, can } = answer, off = !can.manage, pack = packOf(portal.packKey);
    const [name, setName] = useState(portal.name), [settings, setSettings] = useState(portal.settings), [options, setOptions] = useState<PortalOptions | null>(null), [error, setError] = useState<string | null>(null), [round, setRound] = useState(0);
    const [saving, setSaving] = useState(false), [fields, setFields] = useState<Record<string, string>>({}), [version, setVersion] = useState(0);
    useEffect(() => {
        let left = false;
        portalApi.options(portal.packKey).then((loaded) => { if (!left) { setOptions(loaded); setError(null); } }).catch((problem) => { if (!left) setError(saidBy(problem)); });
        return () => { left = true; };
    }, [portal.packKey, round]);
    const dirty = name !== portal.name || JSON.stringify(settings) !== JSON.stringify(portal.settings);
    useUnsavedChangesGuard(dirty, "the settings you haven't saved");
    const set: Set = (part, change) => setSettings((now) => ({ ...now, [part]: { ...(now[part] as object), ...change } }));
    const save = async () => {
        const checked = portalSettingsSchema.safeParse(settings);
        if (!checked.success) { setFields(Object.fromEntries(checked.error.issues.map((issue) => [issue.path.join("."), issue.message]))); toast.error("Some of this can't be saved yet."); return; }
        setSaving(true); setFields({});
        try {
            const changed = await portalApi.change(portal.id, { ...(name.trim() !== portal.name ? { name: name.trim() } : {}), settings: checked.data });
            onChanged(changed); setName(changed.portal.name); setSettings(changed.portal.settings); toast.success("Settings saved");
        } catch (problem) { setFields(fieldErrors(problem)); toast.error(saidBy(problem)); } finally { setSaving(false); }
    };
    const stages = useMemo(() => options ? stageNames(portal.packKey, options, settings) : [], [options, portal.packKey, settings]);
    if (error && !options) return <ErrorState description={error} onRetry={() => setRound((now) => now + 1)} />;
    if (!options) return <TableSkeleton rows={6} />;
    const { ready } = options, words = pack.words, type = options.opportunityTypes.find((entry) => entry.id === settings.pack.opportunityTypeId);
    const text = (label: string, value: string, onChange: (value: string) => void, more: { help?: string; long?: boolean; max?: number; needed?: string } = {}) => <TextControl label={label} value={value} onChange={onChange} long={more.long} max={more.max} help={more.help} check={more.needed ? (typed) => typed.trim() ? null : more.needed! : undefined} disabled={off} />;
    const note = (words: ReactNode) => <p className="rounded-md bg-status-warning px-2.5 py-1.5 text-xs text-status-warning-foreground">{words}</p>;
    const part = (title: string, description: string, children: ReactNode) => <Section layout="split" title={title} description={description}><div className="max-w-md space-y-3">{children}</div></Section>;
    return (
        <div>
            <p className="mb-3 text-sm text-muted-foreground">{off ? "You can look at the settings. Changing them needs full rights to portals." : "What you change here counts as soon as you save it, on staging and live."}</p>
            {Object.keys(fields).length ? <ul role="alert" className="mb-3 rounded-lg border border-status-danger bg-status-danger/40 px-3 py-2 text-sm">{Object.entries(fields).map(([path, words]) => <li key={path}>{SAID[path] ?? "One of the settings"}: {words}</li>)}</ul> : null}
            <div key={version}><SettingsSections label="Settings" sections={[
                { id: "general", label: "General", content: <>
                    {part("Name", "How you and your team know this portal. Visitors read the name that is set in the builder, under Portal.", text("Name", name, setName, { max: 120, needed: "Give the portal a name" }))}
                    {part("When it is closed", "What visitors read while the portal is closed.", text("Text", settings.closedText, (closedText) => setSettings((now) => ({ ...now, closedText })), { long: true, max: 1000 }))}
                    {part("Files people add", "PDF, JPG and PNG. Every file is checked for viruses before anybody can open it.", <><NumberControl label="Largest file" unit="MB" min={1} max={20} whole optional={false} value={settings.uploads.maxMb} onChange={(maxMb) => maxMb && set("uploads", { maxMb })} disabled={off} />{ready.uploads ? null : note("The virus check isn't switched on for this CRM yet, so people can't add files. Ask Unnatify to turn it on.")}</>)}
                </> },
                { id: "sign-in", label: "Sign-in", content: <>
                    {part("How people sign in", "They get a code. There is no password to remember or lose.", <>
                        <ChoiceControl label="With" value={settings.signIn.mode} onChange={(mode) => mode && set("signIn", { mode: mode as PortalSettings["signIn"]["mode"] })} choices={[{ value: "EMAIL", label: "Email" }, { value: "EMAIL_PLUS", label: "Email, and confirm the phone too" }, { value: "EITHER", label: "Email or phone" }]} disabled={off} />
                        {settings.signIn.mode === "EMAIL" ? null : <>
                            <ChoiceControl label="Code for the phone goes by" value={settings.signIn.phoneChannel} onChange={(channel) => channel && set("signIn", { phoneChannel: channel as "WHATSAPP" | "SMS" })} choices={[{ value: "WHATSAPP", label: "WhatsApp" }, { value: "SMS", label: "SMS" }]} disabled={off} />
                            {settings.signIn.phoneChannel === "WHATSAPP" ? <><ChoiceControl label="WhatsApp template" value={settings.signIn.whatsappTemplateId ?? undefined} none="Choose for me" onChange={(id) => set("signIn", { whatsappTemplateId: id ?? null })} choices={named(options.whatsappTemplates)} help="An approved template for sign-in codes" disabled={off} />{ready.whatsapp ? null : note("WhatsApp can't send codes yet. It needs a connected number and an approved template for sign-in codes.")}</> : <><ChoiceControl label="SMS template" value={settings.signIn.smsTemplateId ?? undefined} none="Choose for me" onChange={(id) => set("signIn", { smsTemplateId: id ?? null })} choices={named(options.smsTemplates)} help="A template with the blank {{code}}" disabled={off} />{ready.sms && options.smsTemplates.length ? null : note("SMS can't send codes yet. It needs SMS switched on and a template with the blank {{code}}.")}</>}
                        </>}
                        <NumberControl label="Stay signed in for" unit="days" min={1} max={60} whole optional={false} value={settings.signIn.days} onChange={(days) => days && set("signIn", { days })} disabled={off} />
                    </>)}
                    {part("Who may sign in", "Off: only people whose email or phone is already with a lead.", <SwitchControl label="Everybody" value={settings.signIn.openToAll} onChange={(openToAll) => set("signIn", { openToAll })} disabled={off} />)}
                    {part("Enquiries", "Anybody can send an enquiry form without signing in. A code proves that the email or phone they typed is theirs.", <EnquiryCode settings={settings} ready={ready} off={off} onChange={(enquiry) => setSettings((now) => ({ ...now, enquiry }))} />)}
                </> },
                { id: "privacy", label: "Privacy", content: <>
                    {part("Agreeing", "People tick this before they sign in for the first time. The words they agreed to are kept with their answer.", <>{text("What they agree to", settings.privacy.consentText, (consentText) => set("privacy", { consentText }), { long: true, max: 2000, needed: "This can't be empty" })}{text("News and offers", settings.privacy.marketingText ?? "", (marketingText) => set("privacy", { marketingText: marketingText.trim() ? marketingText : null }), { long: true, max: 2000, help: "A second box they may leave empty. Without words here it isn't shown." })}</>)}
                    {part("Children", "Below this age a parent or guardian has to agree as well.", <><NumberControl label="Age" min={0} max={25} whole optional={false} value={settings.privacy.guardianAge} onChange={(guardianAge) => guardianAge !== undefined && set("privacy", { guardianAge })} help="0: don't ask" disabled={off} />{settings.privacy.guardianAge ? text("What the parent or guardian agrees to", settings.privacy.guardianText, (guardianText) => set("privacy", { guardianText }), { long: true, max: 2000 }) : null}</>)}
                    <p className="py-3 text-sm text-muted-foreground">The privacy notice itself is a page of the portal. Write it in the builder, under Portal.</p>
                </> },
                { id: "crm", label: "In the CRM", content: <>
                    {part("Leads", "Everybody who signs up or asks something becomes a lead. Somebody you know already isn't added again.", <>{off ? text("Source", settings.lead.source, () => {}) : <div className="space-y-1"><Label htmlFor="portal-lead-source" className="text-xs">Source</Label><SourceValue id="portal-lead-source" size="sm" value={settings.lead.source} onChange={(source) => set("lead", { source: source.slice(0, 80) })} /></div>}<ChoiceControl label="Status of a new lead" value={settings.lead.statusId ?? undefined} none="The first one" onChange={(id) => set("lead", { statusId: id ?? null })} choices={named(options.statuses)} disabled={off} /><ChoiceControl label="Owner of a new lead" value={settings.lead.ownerId ?? undefined} none="By your assignment rules" onChange={(id) => set("lead", { ownerId: id ?? null })} choices={named(options.users)} disabled={off} /></>)}
                    {part(portal.packKey === "education" ? "Applications" : "Requests", portal.packKey === "education" ? "Each one is an application in the CRM." : "Each one is an opportunity in the CRM.", <>
                        {portal.packKey === "education" ? <div className="space-y-1"><Label className="text-xs">Programmes people can apply for</Label>{off ? <p className="text-sm">{settings.pack.programIds.length ? `${settings.pack.programIds.length} chosen` : "Every active one"}</p> : <ChoiceList label="Programmes" options={options.programmes.map((programme) => ({ id: programme.id, label: programme.university ? `${programme.name}, ${programme.university}` : programme.name }))} value={settings.pack.programIds} onChange={(programIds) => set("pack", { programIds })} placeholder="Every active one" />}</div> : <>
                            <ChoiceControl label="Opportunity type" value={settings.pack.opportunityTypeId ?? undefined} none="The first one" onChange={(id) => set("pack", { opportunityTypeId: id ?? null, stageId: null, submittedStageId: null })} choices={named(options.opportunityTypes)} disabled={off} />
                            {type ? <ChoiceControl label="Stage it starts in" value={settings.pack.stageId ?? undefined} none="The first one" onChange={(id) => set("pack", { stageId: id ?? null })} choices={named(type.stages)} disabled={off} /> : null}
                        </>}
                        {portal.packKey !== "education" && !type ? null : <StageChoice label="Stage when it is sent in" stages={stages} value={settings.pack.submittedStageId ?? null} onChange={(submittedStageId) => set("pack", { submittedStageId })} disabled={off} />}
                        <NumberControl label={`Open ${words.many} one person may have`} min={1} max={50} whole optional={false} value={settings.pack.maxOpen} onChange={(maxOpen) => maxOpen && set("pack", { maxOpen })} disabled={off} />
                        {portal.packKey === "education" ? <><SwitchControl label="Required papers must be there before sending in" value={settings.pack.papersFirst} onChange={(papersFirst) => set("pack", { papersFirst })} help="Off: a paper of the checklist that is missing can follow later." disabled={off} />{settings.pack.papersFirst && !ready.uploads ? note("This counts once people can add files. The virus check isn't switched on for this CRM yet.") : null}</> : null}
                    </>)}
                </> },
                { id: "stages", label: "What people see", content: <>
                    <StageTable stages={stages} settings={settings} off={off} onChange={setSettings} one={words.one} />
                    <ShownFieldsSection packKey={portal.packKey} one={words.one} value={settings.shownFields} options={options} off={off} onChange={(shownFields) => setSettings((now) => ({ ...now, shownFields }))} />
                </> },
                { id: "questions", label: "Questions and partners", content: <>
                    {part("Questions", "People can write to you from their own page.", <><ChoiceControl label="Where questions go" value={settings.questions.mode} onChange={(mode) => mode && set("questions", { mode: mode as PortalSettings["questions"]["mode"] })} choices={[{ value: "OFF", label: "Nowhere: people can't ask" }, { value: "CASE", label: "A support case" }, { value: "CHAT", label: "Messages with the submission" }]} disabled={off} />{settings.questions.mode === "CASE" ? ready.serviceDesk ? <ChoiceControl label="Kind of case" value={settings.questions.categoryId ?? undefined} none="No kind" onChange={(id) => set("questions", { categoryId: id ?? null })} choices={named(options.caseCategories)} disabled={off} /> : note("The Service desk isn't switched on, so questions stay with the submission.") : null}</>)}
                    {part("Partners", "Your partners can bring people to this portal.", <><ChoiceControl label="Partners can" value={settings.partners.mode} onChange={(mode) => mode && set("partners", { mode: mode as PortalSettings["partners"]["mode"] })} choices={[{ value: "OFF", label: "Do nothing here" }, { value: "LINK", label: "Share their own link" }, { value: "FILL_CONFIRM", label: "Fill it in, the person confirms" }, { value: "SUBMIT", label: "Fill it in and send it in" }]} disabled={off} />{settings.partners.mode !== "OFF" && options.partners ? <PartnerLink portalId={portal.id} partners={options.partners} saved={portal.settings.partners.mode !== "OFF"} /> : null}</>)}
                    {part("Filling in for somebody", "Your team can fill something in for a person, from Submissions.", <ChoiceControl label="When it is done" value={settings.staff.sendIn} onChange={(sendIn) => sendIn && set("staff", { sendIn: sendIn as PortalSettings["staff"]["sendIn"] })} choices={[{ value: "AFTER_CONFIRM", label: "The person checks it and sends it in" }, { value: "BY_STAFF", label: "Your team sends it in right away" }]} disabled={off} />)}
                </> },
                { id: "interviews", label: "Interviews", content: <>
                    {part("Online interviews", "People choose a time themselves, out of the hours your interviewers set on the portal's Interviews tab.", <SwitchControl label="People can book an interview" value={settings.interviews.on} onChange={(on) => set("interviews", { on })} disabled={off} />)}
                    {settings.interviews.on ? <>
                        {part("When", "Booking opens in the stages you choose.", <>
                            <div className="space-y-1"><Label className="text-xs">Stages in which people can book</Label>{off ? <p className="text-sm">{chosenStages(stages, settings.interviews.stageIds).map((stage) => stage.name).join(", ") || "None"}</p> : <ChoiceList label="Stages in which people can book" placeholder="Choose stages" options={stages.map((stage) => ({ id: stage.ids[0], label: stage.name }))} value={chosenStages(stages, settings.interviews.stageIds).map((stage) => stage.ids[0])} onChange={(ids) => set("interviews", { stageIds: stages.filter((stage) => ids.includes(stage.ids[0])).flatMap((stage) => stage.ids.slice(0, 5)).slice(0, 50) })} />}</div>
                            {settings.interviews.stageIds.length ? null : note("Choose at least one stage. Until then only your team can book.")}
                            <StageChoice label="Stage once a time is booked" stages={stages} value={settings.interviews.bookedStageId ?? null} onChange={(bookedStageId) => set("interviews", { bookedStageId })} disabled={off} />
                        </>)}
                        {part("Times", "How the hours of an interviewer are divided.", <>
                            <NumberControl label="One interview takes" unit="minutes" min={5} max={240} whole optional={false} value={settings.interviews.minutes} onChange={(minutes) => minutes && set("interviews", { minutes })} disabled={off} />
                            <NumberControl label="Pause after each" unit="minutes" min={0} max={120} whole optional={false} value={settings.interviews.gapMinutes} onChange={(gapMinutes) => gapMinutes !== undefined && set("interviews", { gapMinutes })} disabled={off} />
                            <NumberControl label="Book at least this long ahead" unit="hours" min={0} max={336} whole optional={false} value={settings.interviews.noticeHours} onChange={(noticeHours) => noticeHours !== undefined && set("interviews", { noticeHours })} disabled={off} />
                            <NumberControl label="Show times for the next" unit="days" min={1} max={120} whole optional={false} value={settings.interviews.daysAhead} onChange={(daysAhead) => daysAhead && set("interviews", { daysAhead })} disabled={off} />
                        </>)}
                        {part("Changing it", "Choosing another time and cancelling count together. Your team can always change it.", <>
                            <NumberControl label="How often a person may change it" min={0} max={20} whole optional={false} value={settings.interviews.maxChanges} onChange={(maxChanges) => maxChanges !== undefined && set("interviews", { maxChanges })} help="0: they can't" disabled={off} />
                            {settings.interviews.maxChanges ? <NumberControl label="Until this long before" unit="hours" min={0} max={336} whole optional={false} value={settings.interviews.changeHours} onChange={(changeHours) => changeHours !== undefined && set("interviews", { changeHours })} disabled={off} /> : null}
                        </>)}
                        {part("Messages", "The person hears of every booking, change and reminder.", <>
                            <TextControl label="Reminders, hours before" value={settings.interviews.reminderHours.join(", ")} check={(typed) => readHours(typed) ? null : "Up to three numbers from 1 to 168, such as 24, 1"} help="Empty: no reminders" onChange={(typed) => set("interviews", { reminderHours: readHours(typed) ?? [] })} disabled={off} />
                            {text("What to have ready", settings.interviews.text, (value) => set("interviews", { text: value }), { long: true, max: 1000, help: "On their page and in the message, such as an ID card or a quiet room." })}
                        </>)}
                    </> : null}
                </> },
                { id: "messages", label: "Messages", content: <>
                    {part("Email", "Where the portal's emails come from.", <><ChoiceControl label="Sender" value={settings.messages.senderId ?? undefined} none="The workspace's usual one" onChange={(id) => set("messages", { senderId: id ?? null })} choices={options.senders.map((sender) => ({ value: sender.id, label: sender.name ? `${sender.name} (${sender.address})` : sender.address }))} disabled={off} /></>)}
                    <NewsSection messages={settings.messages} options={options} off={off} withInterviews={settings.interviews.on} errors={fields} onChange={(change) => set("messages", change)} />
                    {part("Reminders", `For ${words.many} that were started and not sent in.`, <TextControl label="Days after they last did something" value={settings.messages.reminderDays.join(", ")} check={(typed) => readDays(typed) ? null : "Up to five numbers from 1 to 60, such as 2, 7"} help="Empty: no reminders" onChange={(typed) => set("messages", { reminderDays: readDays(typed) ?? [] })} disabled={off} />)}
                </> },
            ]} /></div>
            <SaveBar dirty={dirty} saving={saving} onSave={save} onDiscard={() => { setName(portal.name); setSettings(portal.settings); setFields({}); setVersion((now) => now + 1); }} />
        </div>
    );
}
const SAID: Record<string, string> = { name: "Name", shownFields: "Fields of the CRM they see", "lead.ownerId": "Owner of a new lead", "pack.opportunityTypeId": "Opportunity type", "pack.stageId": "Stage it starts in", "pack.programIds": "Programmes", "enquiry.code": "Ask for a code first", "signIn.smsTemplateId": "SMS template", "signIn.whatsappTemplateId": "WhatsApp template", "questions.categoryId": "Kind of case", "interviews.stageIds": "Stages in which people can book", "interviews.bookedStageId": "Stage once a time is booked", "interviews.reminderHours": "Reminders, hours before", "interviews.text": "What to have ready", "privacy.consentText": "What they agree to" };

const chosenStages = (stages: StageName[], ids: string[]) => stages.filter((stage) => stage.ids.some((id) => ids.includes(id)));
/** Nothing chosen and Off stays out of the settings (lib/portals/settings.ts says why). */
function EnquiryCode({ settings, ready, off, onChange }: { settings: PortalSettings; ready: PortalOptions["ready"]; off: boolean; onChange: (enquiry: PortalSettings["enquiry"]) => void }) {
    const { code, ways } = settings.enquiry ?? { code: "OFF" as const, ways: [] as ProofWay[] }, isReady = { EMAIL: ready.email, SMS: ready.sms, WHATSAPP: ready.whatsapp };
    const change = (next: { code: "OFF" | "ALWAYS"; ways: ProofWay[] }) => onChange(next.code === "OFF" && !next.ways.length ? undefined : next), shown: ProofWay[] = ways.length ? ways : ["EMAIL"];
    return (
        <>
            <ChoiceControl label="Ask for a code first" value={code} onChange={(next) => next && change({ code: next as "OFF" | "ALWAYS", ways })} choices={[{ value: "OFF", label: "Off" }, { value: "ALWAYS", label: "Always" }]} help="Off: the form only asks while far more enquiries come in than usual." disabled={off} />
            {code === "ALWAYS" || ready.sms || ready.whatsapp ? (
                <div role="group" aria-label="Send the code by" className="space-y-1">
                    <Label className="text-xs">Send the code by</Label>
                    {PROOF_WAYS.map((way) => <div key={way} className="flex min-h-8 items-center gap-2 max-md:min-h-10"><Checkbox id={`enquiry-code-${way}`} checked={shown.includes(way)} disabled={off || (!isReady[way] && !shown.includes(way))} onCheckedChange={(on) => change({ code, ways: PROOF_WAYS.filter((entry) => (entry === way ? on === true : shown.includes(entry))) })} /><Label htmlFor={`enquiry-code-${way}`} className="font-normal">{PROOF_WORDS[way]}{isReady[way] ? "" : " (not set up)"}</Label></div>)}
                </div>
            ) : null}
        </>
    );
}
/** The setting holds one stage; the other programmes use theirs of the same name. */
function StageChoice({ label, stages, value, onChange, disabled }: { label: string; stages: StageName[]; value: string | null; onChange: (id: string | null) => void; disabled: boolean }) {
    const chosen = value ? stages.find((stage) => stage.ids.includes(value)) : undefined;
    return <ChoiceControl label={label} value={chosen ? chosen.ids[0] : value ?? undefined} none="Leave it where it is" onChange={(id) => onChange(id ?? null)} choices={stages.map((stage) => ({ value: stage.ids[0], label: stage.name }))} disabled={disabled} />;
}
function StageTable({ stages, settings, off, onChange, one }: { stages: StageName[]; settings: PortalSettings; off: boolean; onChange: (change: (settings: PortalSettings) => PortalSettings) => void; one: string }) {
    return (
        <Section title="Words for each stage" description={`What a person reads about their ${one} once it is sent in. Without your own words they see the name of the stage.`}>
            {stages.length ? <Table className="min-w-[640px]"><TableHeader><TableRow><TableHead className="w-48">Stage</TableHead><TableHead className="w-56">Name they see</TableHead><TableHead>What it means for them</TableHead><TableHead className="w-24">Show it</TableHead></TableRow></TableHeader>
                <TableBody>{stages.map((stage) => {
                    const words = wordsOfStage(settings, stage), set = (change: Parameters<typeof writeStage>[2]) => onChange((now) => writeStage(now, stage, change));
                    return <TableRow key={stage.ids[0]}><TableCell className="font-medium">{stage.name}</TableCell><TableCell><Input aria-label={`Name people see for ${stage.name}`} value={words?.label ?? ""} placeholder={stage.name} maxLength={120} disabled={off || words?.hidden} onChange={(event) => set({ label: event.target.value })} /></TableCell><TableCell><Input aria-label={`What ${stage.name} means for them`} value={words?.text ?? ""} maxLength={600} disabled={off || words?.hidden} onChange={(event) => set({ text: event.target.value })} /></TableCell><TableCell><Switch size="sm" aria-label={`Show ${stage.name} to people`} checked={!words?.hidden} disabled={off} onCheckedChange={(on) => set({ hidden: !on })} /></TableCell></TableRow>;
                })}</TableBody></Table> : <p className="text-sm text-muted-foreground">There are no stages yet. They come from the CRM.</p>}
        </Section>
    );
}
