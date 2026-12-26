"use client";

import { useState } from "react";
import { FormField } from "@/components/common/form-field";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { blanksIn, hasBrokenBlank, MAX_PROMPT_BLANKS, PROMPT_LENGTH, PROMPT_NAME, promptNameFrom, type WorkspacePrompt } from "@/lib/mcp/prompts";
import { UnsavedGuard, differs } from "../../components/unsaved-guard";

type Blank = { description: string; required: boolean };
const NEW_BLANK: Blank = { description: "", required: true };

const draftOf = (prompt: WorkspacePrompt | null) => ({
    title: prompt?.title ?? "", name: prompt?.name ?? "", description: prompt?.description ?? "", text: prompt?.text ?? "",
    // By name, so that a blank keeps its description while the text around it is being rewritten.
    blanks: Object.fromEntries((prompt?.inputs ?? []).map((input) => [input.name, { description: input.description, required: input.required }])) as Record<string, Blank>,
});

/** Add or edit a prompt of the workspace. Its blanks follow from the text: {{lead}} asks the person for "lead". */
export function PromptWindow({ prompt, taken, saving, onClose, onSave }: {
    prompt: WorkspacePrompt | null; taken: string[]; saving: boolean; onClose: () => void; onSave: (body: Record<string, unknown>) => Promise<void>;
}) {
    const [opened] = useState(() => draftOf(prompt));
    const [draft, setDraft] = useState(opened);
    const [ownName, setOwnName] = useState(!!prompt);
    const set = (change: Partial<typeof draft>) => setDraft((current) => ({ ...current, ...change }));
    const name = ownName ? draft.name : promptNameFrom(draft.title);
    const blanks = blanksIn(draft.text);
    const blankOf = (key: string) => draft.blanks[key] ?? NEW_BLANK;
    const setBlank = (key: string, change: Partial<Blank>) => set({ blanks: { ...draft.blanks, [key]: { ...blankOf(key), ...change } } });

    const nameProblem = !name ? undefined : !PROMPT_NAME.test(name) ? "3 to 40 small letters, digits or _, starting with a letter." : taken.includes(name) ? "Another prompt has this name." : undefined;
    const textProblem = hasBrokenBlank(draft.text) ? "Write a blank like {{lead}}: small letters, digits and _ only."
        : blanks.length > MAX_PROMPT_BLANKS ? `A prompt can have ${MAX_PROMPT_BLANKS} blanks.` : undefined;
    const missing = !draft.title.trim() ? "Give the prompt a title."
        : !name ? "Give the prompt a name."
            : nameProblem ? "Correct the name."
                : !draft.description.trim() ? "Say what it is for."
                    : !draft.text.trim() ? "Write the text."
                        : textProblem ? "Correct the text."
                            : blanks.some((key) => !blankOf(key).description.trim()) ? "Describe each blank." : null;

    const submit = () => onSave({
        name, title: draft.title.trim(), description: draft.description.trim(), text: draft.text.trim(), isActive: prompt?.isActive ?? true,
        inputs: blanks.map((key) => ({ name: key, description: blankOf(key).description.trim(), required: blankOf(key).required })),
    });

    return (
        <StandardDialog
            open
            onClose={onClose}
            maxWidth="md"
            title={prompt ? "Edit prompt" : "Add prompt"}
            subtitle="People pick it in their AI app. It is only text: it gives no one more rights in the CRM."
            actions={
                <>
                    {missing ? <span className="mr-auto text-sm text-muted-foreground">{missing}</span> : null}
                    <Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button>
                    <Button onClick={() => void submit()} disabled={!!missing || !differs(draft, opened)} isLoading={saving}>{prompt ? "Save changes" : "Add prompt"}</Button>
                </>
            }
        >
            <UnsavedGuard dirty={differs(draft, opened)} pending={saving} />
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <FormField id="prompt-title" label="Title" required><Input value={draft.title} maxLength={PROMPT_LENGTH.title} placeholder="Prepare a parent call" onChange={(event) => set({ title: event.target.value })} /></FormField>
                <FormField id="prompt-name" label="Name" required error={nameProblem} help="How some AI apps list it."><Input value={name} maxLength={PROMPT_LENGTH.name} spellCheck={false} autoCapitalize="none" onChange={(event) => { setOwnName(true); set({ name: event.target.value }); }} /></FormField>
                <FormField id="prompt-description" className="md:col-span-2" label="What it is for" required><Input value={draft.description} maxLength={PROMPT_LENGTH.description} placeholder="A short note before calling a parent: what they asked and what was promised" onChange={(event) => set({ description: event.target.value })} /></FormField>
                <FormField id="prompt-text" className="md:col-span-2" label="Text" required error={textProblem} help="Write a blank as {{lead}} and the person is asked for it. Keep phone numbers and other private details out: everyone connected can read this.">
                    <Textarea className="max-h-[38vh] min-h-32" value={draft.text} maxLength={PROMPT_LENGTH.text} onChange={(event) => set({ text: event.target.value })} />
                </FormField>
                {blanks.slice(0, MAX_PROMPT_BLANKS).map((key) => (
                    <div key={key} className="flex flex-wrap items-end gap-3 md:col-span-2">
                        <FormField id={`prompt-blank-${key}`} className="min-w-0 flex-1 basis-60" label={`What to fill in for ${key}`} required><Input value={blankOf(key).description} maxLength={PROMPT_LENGTH.blank} placeholder="The lead's name" onChange={(event) => setBlank(key, { description: event.target.value })} /></FormField>
                        <label className="flex h-10 items-center gap-2 text-sm md:h-8"><Checkbox checked={blankOf(key).required} onCheckedChange={(checked) => setBlank(key, { required: checked === true })} />Must be filled in</label>
                    </div>
                ))}
            </div>
        </StandardDialog>
    );
}
