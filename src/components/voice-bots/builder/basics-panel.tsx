"use client";

import { useMemo, useState } from "react";
import { PhoneTokenHelp } from "@/components/common/phone-token-help";
import { Search } from "lucide-react";
import { VOICE_BOT_AI_OPTIONS, VOICE_BOT_STT_OPTIONS, type VoiceBotConfig } from "@/lib/voice-bot-config";
import { callStartLanguage } from "@/lib/voice-bot-language";
import { Section } from "@/components/common/section";
import { FormField } from "@/components/common/form-field";
import { SelectField } from "./select-field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Switch } from "@/components/ui/switch";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { SelectItem } from "@/components/ui/select";
import { VoiceSelect } from "./voice-select";
import type { FieldCatalog, ProviderSettings } from "../types";

type Props = {
    name: string;
    onNameChange: (name: string) => void;
    nameError?: string | null;
    config: VoiceBotConfig;
    update: (patch: Partial<VoiceBotConfig>) => void;
    providers: ProviderSettings | null;
    catalog: FieldCatalog | null;
    opportunityTypes: Array<{ id: string; name: string }>;
};

export function BasicsPanel({ name, onNameChange, nameError, config, update, providers, catalog, opportunityTypes }: Props) {
    const claudeAvailable = !!providers?.claude.configured && (providers.claude.spentThisMonthUsd < providers.claude.monthlyCapUsd);
    const groqAvailable = !!providers?.groq.configured;
    const sarvamAvailable = !!providers?.sarvam?.configured;
    // The call starts in the language the opening line is written in (decision 36 review).
    const writtenStart = callStartLanguage(config.openingLine, config.languages, config.startLanguage);
    const toggleLanguage = (language: "hi" | "en", checked: boolean) => {
        const languages = checked ? [...new Set([...config.languages, language])] : config.languages.filter((item) => item !== language);
        if (!languages.length) return;
        update({ languages, startLanguage: languages.includes(config.startLanguage) ? config.startLanguage : languages[0] });
    };
    const groqHint = "Add a Groq key in Providers.";
    return (
        <div className="@container">
            <div className="grid gap-x-6 @4xl:grid-cols-12">
                <Section id="basics-name" className="@container first:pt-3 @4xl:col-span-5" title="Name and purpose" description="The name also labels this bot's calls on lead timelines.">
                    <div className="grid items-start gap-3 @2xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                        <FormField id="bot-name" label="Name" required error={nameError}>
                            <Input value={name} maxLength={80} onChange={(event) => onNameChange(event.target.value)} />
                        </FormField>
                        <FormField id="bot-description" label="Purpose" help="For your team; the bot follows the Goal and Rules in Conversation.">
                            <Textarea rows={2} maxLength={500} className="max-h-40" value={config.description} onChange={(event) => update({ description: event.target.value })} />
                        </FormField>
                    </div>
                </Section>

                <Section id="basics-ai" className="@4xl:col-span-7" title="AI" description="Runs the conversation. If it fails during a call, the other one takes over without the caller noticing.">
                    <RadioGroup value={config.ai} onValueChange={(ai) => update({ ai: ai as VoiceBotConfig["ai"] })} aria-label="AI for the conversation" className={choiceList}>
                        {VOICE_BOT_AI_OPTIONS.map((option) => (
                            <ChoiceRow key={option.value} id={`ai-${option.value}`} value={option.value} label={option.label} description={option.description}
                                warning={option.provider === "claude"
                                    ? (claudeAvailable ? null : providers?.claude.configured ? "This month's Claude budget is used up; Groq is used until next month." : "Add a Claude key in Providers.")
                                    : (groqAvailable ? null : groqHint)} />
                        ))}
                    </RadioGroup>
                </Section>

                <Section id="basics-hearing" className="@4xl:col-span-5" title="Hearing callers" description="Turns what the caller says into text. If Sarvam fails during a call and a Groq key is saved, Whisper takes over.">
                    <RadioGroup value={config.stt} onValueChange={(stt) => update({ stt: stt as VoiceBotConfig["stt"] })} aria-label="Speech-to-text for callers" className={choiceList}>
                        {VOICE_BOT_STT_OPTIONS.map((option) => (
                            <ChoiceRow key={option.value} id={`stt-${option.value}`} value={option.value} label={option.label} description={option.description}
                                warning={option.provider === "sarvam" ? (sarvamAvailable ? null : "Add a Sarvam key in Providers.") : (groqAvailable ? null : groqHint)} />
                        ))}
                    </RadioGroup>
                </Section>

                <Section id="basics-languages" className="@container @4xl:col-span-7" title="Languages and voices" description="The bot replies in the caller's language and switches when they do, including Hinglish.">
                    <div className="grid items-start gap-3 @md:grid-cols-2">
                        <fieldset className="space-y-1">
                            <legend className="text-sm font-medium leading-none">Languages</legend>
                            <div className="flex min-h-8 flex-wrap items-center gap-x-4 gap-y-1">
                                {(["hi", "en"] as const).map((language) => (
                                    <div key={language} className="flex items-center gap-2">
                                        <Checkbox id={`language-${language}`} checked={config.languages.includes(language)} onCheckedChange={(checked) => toggleLanguage(language, checked === true)} disabled={config.languages.length === 1 && config.languages.includes(language)} />
                                        <Label htmlFor={`language-${language}`} className="font-normal">{language === "hi" ? "Hindi" : "English"}</Label>
                                    </div>
                                ))}
                            </div>
                        </fieldset>
                        {config.languages.length > 1 ? (
                            <SelectField id="bot-start-language" label="Starts in" help="The opening line's language; the bot follows the caller after that." value={config.startLanguage} onValueChange={(startLanguage) => update({ startLanguage: startLanguage as "hi" | "en" })}>
                                <SelectItem value="hi">Hindi</SelectItem>
                                <SelectItem value="en">English</SelectItem>
                            </SelectField>
                        ) : null}
                    </div>
                    {config.languages.length > 1 && writtenStart !== config.startLanguage ? (
                        <p role="status" className="text-xs text-status-warning-foreground">
                            The opening line is written in {writtenStart === "hi" ? "Hindi" : "English"}, so calls start in {writtenStart === "hi" ? "Hindi" : "English"}, with that voice.
                        </p>
                    ) : null}
                    <div className="space-y-2">
                        {config.languages.map((language) => (
                            <VoiceSelect key={language} language={language} value={config.voices[language]} providers={{ google: !!providers?.google.configured, azure: !!providers?.azure.configured && !!providers.azure.region }}
                                onChange={(value) => update({ voices: { ...config.voices, [language]: value } })} />
                        ))}
                    </div>
                </Section>

                <Section id="basics-details" className="@4xl:col-span-7 @4xl:border-b-0" title="Caller details" description="Lead and opportunity fields the bot may see. Only these go to the AI and work as {{placeholders}}.">
                    <CallerDetailsPicker catalog={catalog} value={config.callerDetails} onChange={(callerDetails) => update({ callerDetails })} />
                </Section>

                <div className="min-w-0 @4xl:col-span-5">
                    <div className="space-y-1.5 border-b py-3">
                        <p className="text-xs text-muted-foreground">A phone token works once the Phone detail is ticked in Caller details.</p>
                        <PhoneTokenHelp context="voiceBot" />
                    </div>

                    <Section id="basics-opportunity" className="@container first:pt-3" title="Opportunity on lead calls" description="Which opportunity's details a call started from a lead uses. A call started from an opportunity always uses that one.">
                        <div className="grid items-start gap-3 @md:grid-cols-2">
                            <SelectField id="bot-opportunity-mode" label="Use" value={config.opportunityChoice.mode} onValueChange={(mode) => update({ opportunityChoice: { ...config.opportunityChoice, mode: mode as VoiceBotConfig["opportunityChoice"]["mode"] } })}>
                                <SelectItem value="LATEST_OPEN">The latest open opportunity</SelectItem>
                                <SelectItem value="LATEST_OF_TYPE">The latest of one opportunity type</SelectItem>
                                <SelectItem value="NONE">None (lead details only)</SelectItem>
                            </SelectField>
                            {config.opportunityChoice.mode === "LATEST_OF_TYPE" ? (
                                <SelectField id="bot-opportunity-type" label="Opportunity type" required error={!config.opportunityChoice.typeId ? "Choose the type." : null} value={config.opportunityChoice.typeId ?? undefined} onValueChange={(typeId) => update({ opportunityChoice: { ...config.opportunityChoice, typeId } })} placeholder="Choose a type">{opportunityTypes.map((type) => <SelectItem key={type.id} value={type.id}>{type.name}</SelectItem>)}</SelectField>
                            ) : null}
                        </div>
                    </Section>

                    <Section id="basics-recording" title="Recording">
                        <div className="flex items-start justify-between gap-3">
                            <div className="space-y-0.5">
                                <Label htmlFor="bot-keep-audio">Keep call audio</Label>
                                <p className="text-xs text-muted-foreground">Stored on your server and removed after the recording retention period in Compliance &amp; Consent. Transcripts and the summary are always kept on the bot&apos;s activity.</p>
                            </div>
                            <Switch id="bot-keep-audio" checked={config.keepAudio} onCheckedChange={(keepAudio) => update({ keepAudio })} />
                        </div>
                    </Section>
                </div>
            </div>
        </div>
    );
}

// A radio group shown as compact rows in one box: the name, then its one-line note and price.
const choiceList = "@container gap-0 divide-y overflow-hidden rounded-lg border";

function ChoiceRow({ id, value, label, description, warning }: { id: string; value: string; label: string; description: string; warning: string | null }) {
    return (
        <Label htmlFor={id} className="cursor-pointer items-start gap-2.5 px-3 py-2 font-normal hover:bg-muted/50 has-[[data-state=checked]]:bg-primary/5">
            <RadioGroupItem id={id} value={value} className="mt-0.5" />
            <span className="grid min-w-0 flex-1 items-baseline gap-x-3 gap-y-0.5 @lg:grid-cols-[10.5rem_minmax(0,1fr)]">
                <span className="text-sm font-medium">{label}</span>
                <span className="text-xs text-muted-foreground">
                    {description}
                    {warning ? <span className="text-status-warning-foreground"> {warning}</span> : null}
                </span>
            </span>
        </Label>
    );
}

// Grouped checkboxes with a filter, so a workspace with many custom fields stays usable.
function CallerDetailsPicker({ catalog, value, onChange }: { catalog: FieldCatalog | null; value: string[]; onChange: (value: string[]) => void }) {
    const [filter, setFilter] = useState("");
    const groups = useMemo(() => {
        const term = filter.trim().toLowerCase();
        const map = new Map<string, Array<{ key: string; label: string }>>();
        for (const item of catalog?.callerDetails ?? []) {
            if (term && !item.label.toLowerCase().includes(term) && !item.key.toLowerCase().includes(term)) continue;
            map.set(item.group, [...(map.get(item.group) ?? []), item]);
        }
        return [...map.entries()];
    }, [catalog, filter]);
    if (!catalog) return <p className="text-sm text-muted-foreground">Loading fields…</p>;
    const toggle = (key: string, checked: boolean) => onChange(checked ? [...new Set([...value, key])] : value.filter((item) => item !== key));
    return (
        <div className="@container space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="relative w-full max-w-72">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                    <Input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Find a field" aria-label="Find a caller detail" className="pl-8" />
                </div>
                <span className="text-sm text-muted-foreground" aria-live="polite">{value.length} selected</span>
            </div>
            <div className="max-h-60 space-y-2.5 overflow-y-auto rounded-lg border px-3 py-2.5">
                {groups.length === 0 ? <p className="text-sm text-muted-foreground">No fields match.</p> : groups.map(([group, items]) => (
                    <fieldset key={group} className="space-y-1">
                        <legend className="text-xs font-medium text-muted-foreground">{group}</legend>
                        <div className="grid gap-x-4 gap-y-1.5 @sm:grid-cols-2 @xl:grid-cols-3 @4xl:grid-cols-4">
                            {items.map((item) => (
                                <div key={item.key} className="flex min-w-0 items-center gap-2">
                                    <Checkbox id={`detail-${item.key}`} checked={value.includes(item.key)} onCheckedChange={(checked) => toggle(item.key, checked === true)} />
                                    <Label htmlFor={`detail-${item.key}`} className="min-w-0 truncate font-normal" title={`{{${item.key}}}`}>{item.label}</Label>
                                </div>
                            ))}
                        </div>
                    </fieldset>
                ))}
            </div>
        </div>
    );
}
