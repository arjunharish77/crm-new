"use client";

import { useEffect, useId, useRef, useState } from "react";
import { mergeAttributes, Node } from "@tiptap/core";
import { EditorContent, useEditor, useEditorState, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { Bold, Italic, Link2, List, ListOrdered, Strikethrough, Underline, Unlink } from "lucide-react";
import { ticketApi } from "@/components/internal-tickets/ticket-api";
import type { TicketEditorProps } from "@/components/internal-tickets/ticket-editor";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent } from "@/components/ui/popover";
import { editorJsonToMessageDoc, messageText, safeHref } from "@/lib/internal-tickets/message-doc";
import type { TicketPerson } from "@/lib/internal-tickets/types";
import { matchingPeople, mentionQuery } from "@/lib/mentions";
import { cn } from "@/lib/utils";

// The text box of a ticket: bold, italic, underline, strike, lists, links and "@" for people. Its JSON is
// checked again on the server; HTML is never sent.

const Mention = Node.create({
    name: "mention",
    group: "inline",
    inline: true,
    atom: true,
    addAttributes() {
        return {
            id: { default: null, parseHTML: (element: HTMLElement) => element.getAttribute("data-mention"), renderHTML: (attributes: Record<string, unknown>) => ({ "data-mention": String(attributes.id ?? "") }) },
            label: { default: "", parseHTML: (element: HTMLElement) => (element.textContent ?? "").replace(/^@/, ""), renderHTML: () => ({}) },
        };
    },
    parseHTML() { return [{ tag: "span[data-mention]" }]; },
    renderHTML({ node, HTMLAttributes }) { return ["span", mergeAttributes(HTMLAttributes, { class: "rounded bg-selected px-1 font-medium text-primary", contenteditable: "false" }), `@${node.attrs.label}`]; },
    renderText({ node }) { return `@${node.attrs.label}`; },
});

const EXTENSIONS = [
    StarterKit.configure({
        heading: false, codeBlock: false, code: false, blockquote: false, horizontalRule: false,
        link: { openOnClick: false, autolink: true, linkOnPaste: true, defaultProtocol: "https", isAllowedUri: (url: string) => !!safeHref(url) || /^[\w-]+(\.[\w-]+)+/.test(url) },
    }),
    Mention,
];

function Tool({ label, active, onClick, disabled, children }: { label: string; active?: boolean; onClick: () => void; disabled?: boolean; children: React.ReactNode }) {
    return (
        <button
            type="button" aria-label={label} title={label} aria-pressed={active} disabled={disabled} onMouseDown={(event) => event.preventDefault()} onClick={onClick}
            className={cn("inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 [&_svg]:size-4", active && "bg-muted text-foreground")}
        >{children}</button>
    );
}

function LinkRow({ editor, onDone }: { editor: Editor; onDone: () => void }) {
    const id = useId();
    const [href, setHref] = useState(String(editor.getAttributes("link").href ?? "https://"));
    const allowed = safeHref(href);
    const apply = () => {
        if (!allowed) return;
        // With nothing selected the address itself becomes the text.
        if (editor.state.selection.empty && !editor.isActive("link")) editor.chain().focus().insertContent({ type: "text", text: allowed, marks: [{ type: "link", attrs: { href: allowed } }] }).run();
        else editor.chain().focus().extendMarkRange("link").setLink({ href: allowed }).run();
        onDone();
    };
    return (
        <div role="group" aria-label="Link" className="flex items-center gap-1.5 border-t px-2 py-1.5">
            <label className="sr-only" htmlFor={id}>Link address</label>
            <input
                id={id} value={href} autoFocus aria-invalid={!allowed} placeholder="https://example.com" onChange={(event) => setHref(event.target.value)}
                onKeyDown={(event) => {
                    if (event.key === "Enter") { event.preventDefault(); apply(); }
                    // Only the row closes, not the window around it.
                    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onDone(); editor.commands.focus(); }
                }}
                className="h-7 min-w-0 flex-1 rounded-md border bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <Button type="button" size="xs" disabled={!allowed} onClick={apply}>Add link</Button>
            <Button type="button" size="xs" variant="ghost" onClick={onDone}>Cancel</Button>
        </div>
    );
}

type Typed = { from: number; to: number; query: string; rect: DOMRect };

/** The "@…" just before the caret, with where it is on the screen. */
function typedMention(editor: Editor): Typed | null {
    const { selection } = editor.state;
    if (!selection.empty || !editor.isFocused) return null;
    const { $from } = selection;
    const before = $from.parent.textBetween(0, $from.parentOffset, "\n", "\ufffc");
    const found = mentionQuery(before, before.length);
    if (!found) return null;
    const from = selection.from - (before.length - found.start);
    const at = editor.view.coordsAtPos(from);
    return { from, to: selection.from, query: found.query, rect: new DOMRect(at.left, at.top, 1, at.bottom - at.top) };
}

export function TicketEditorBox({ onChange, ariaLabel, placeholder, autoFocus, compact, people = [], initial, onSubmit, onFiles, actions, invalid, describedBy }: TicketEditorProps) {
    const listId = useId();
    const [linkOpen, setLinkOpen] = useState(false);
    const [typed, setTyped] = useState<Typed | null>(null);
    const [active, setActive] = useState(0);
    const [found, setFound] = useState<TicketPerson[]>([]);
    const dismissed = useRef<number | null>(null);
    const query = typed?.query ?? null;
    const options = query === null ? [] : matchingPeople([...people, ...found.filter((person) => !people.some((entry) => entry.id === person.id))], query);
    const open = options.length > 0;

    useEffect(() => {
        if (query === null) return;
        let stale = false;
        const timer = setTimeout(() => { ticketApi.colleagues(query).then((result) => { if (!stale) setFound(result); }, () => undefined); }, query ? 200 : 0);
        return () => { stale = true; clearTimeout(timer); };
    }, [query]);

    // The editor is made once, so its handlers read what is current from here.
    const latest = useRef({ onChange, onSubmit, onFiles, options, active, compact, pick: (_: TicketPerson) => undefined as void });
    const look = (editor: Editor) => {
        const next = typedMention(editor);
        if (!next) dismissed.current = null;
        setTyped((current) => (next && next.from !== dismissed.current ? (current?.from === next.from && current.query === next.query ? current : next) : null));
        setActive(0);
    };
    const editor = useEditor({
        immediatelyRender: false,
        extensions: EXTENSIONS,
        content: initial ?? "",
        autofocus: autoFocus ? "end" : false,
        editorProps: {
            attributes: {
                role: "textbox", "aria-multiline": "true", "aria-label": ariaLabel, ...(placeholder ? { "aria-placeholder": placeholder } : {}),
                class: cn("overflow-y-auto px-3 py-2 text-sm focus:outline-none [&_a]:text-primary [&_a]:underline [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5", compact ? "max-h-40 min-h-9" : "max-h-72 min-h-24"),
            },
            handleKeyDown: (_view, event) => {
                const now = latest.current;
                if (now.options.length) {
                    if (event.key === "ArrowDown" || event.key === "ArrowUp") { setActive((now.active + (event.key === "ArrowDown" ? 1 : now.options.length - 1)) % now.options.length); return true; }
                    if (event.key === "Enter" || event.key === "Tab") { now.pick(now.options[now.active] ?? now.options[0]); return true; }
                }
                if (event.key !== "Enter" || !now.onSubmit || event.isComposing) return false;
                if (event.metaKey || event.ctrlKey) { now.onSubmit(); return true; }
                // Enter sends with a keyboard; on a phone and inside a list it makes a new line.
                if (!now.compact || event.shiftKey || editorRef.current?.isActive("listItem") || window.matchMedia("(pointer: coarse)").matches) return false;
                now.onSubmit();
                return true;
            },
            handlePaste: (_view, event) => {
                const files = Array.from(event.clipboardData?.files ?? []);
                if (!files.length || !latest.current.onFiles) return false;
                latest.current.onFiles(files);
                return true;
            },
            handleDrop: (_view, event) => {
                const files = Array.from((event as DragEvent).dataTransfer?.files ?? []);
                if (!files.length || !latest.current.onFiles) return false;
                event.preventDefault();
                // The chat around this box takes dropped files too.
                event.stopPropagation();
                latest.current.onFiles(files);
                return true;
            },
        },
        onUpdate: ({ editor: current }) => {
            const json = current.getJSON();
            latest.current.onChange(json, !messageText(editorJsonToMessageDoc(json)));
            look(current);
        },
        onSelectionUpdate: ({ editor: current }) => look(current),
        onBlur: () => setTyped(null),
    });
    const editorRef = useRef<Editor | null>(null);
    useEffect(() => { editorRef.current = editor; }, [editor]);
    useEffect(() => {
        const pick = (person: TicketPerson) => {
            if (!typed || !editor) return;
            editor.chain().focus().insertContentAt({ from: typed.from, to: editor.state.selection.from }, [{ type: "mention", attrs: { id: person.id, label: person.name } }, { type: "text", text: " " }]).run();
            setTyped(null);
        };
        latest.current = { onChange, onSubmit, onFiles, options, active, compact, pick };
    });
    const state = useEditorState({
        editor,
        selector: ({ editor: current }) => current ? {
            empty: current.isEmpty, bold: current.isActive("bold"), italic: current.isActive("italic"), underline: current.isActive("underline"), strike: current.isActive("strike"),
            bullet: current.isActive("bulletList"), ordered: current.isActive("orderedList"), link: current.isActive("link"),
        } : null,
    });
    // The text box is the editor's own element, so what changes on it is set here.
    useEffect(() => {
        const box = editor?.view.dom;
        if (!box) return;
        const set = (name: string, value: string | undefined) => (value ? box.setAttribute(name, value) : box.removeAttribute(name));
        set("aria-label", ariaLabel);
        set("aria-invalid", invalid ? "true" : undefined);
        set("aria-describedby", describedBy);
        set("aria-autocomplete", "list");
        set("aria-controls", open ? listId : undefined);
        set("aria-activedescendant", open ? `${listId}-${active}` : undefined);
    }, [editor, ariaLabel, invalid, describedBy, open, active, listId]);

    const run = (change: (chain: ReturnType<Editor["chain"]>) => ReturnType<Editor["chain"]>) => () => { if (editor) change(editor.chain().focus()).run(); };
    const anchor = useRef<{ getBoundingClientRect: () => DOMRect }>({ getBoundingClientRect: () => new DOMRect() });
    useEffect(() => { if (typed) anchor.current = { getBoundingClientRect: () => typed.rect }; }, [typed]);

    return (
        <div className={cn("min-w-0 rounded-lg border bg-background focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/30", invalid && "border-destructive")}>
            <div className="relative">
                {placeholder && state?.empty !== false ? <p aria-hidden className="pointer-events-none absolute inset-x-3 top-2 truncate text-sm text-muted-foreground">{placeholder}</p> : null}
                <EditorContent editor={editor} />
            </div>
            {linkOpen && editor ? <LinkRow editor={editor} onDone={() => setLinkOpen(false)} /> : null}
            <div className="flex min-w-0 items-center gap-1 border-t px-1 py-1">
                <div role="toolbar" aria-label="Formatting" className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]">
                    <Tool label="Bold" active={state?.bold} onClick={run((chain) => chain.toggleBold())}><Bold /></Tool>
                    <Tool label="Italic" active={state?.italic} onClick={run((chain) => chain.toggleItalic())}><Italic /></Tool>
                    <Tool label="Underline" active={state?.underline} onClick={run((chain) => chain.toggleUnderline())}><Underline /></Tool>
                    <Tool label="Strikethrough" active={state?.strike} onClick={run((chain) => chain.toggleStrike())}><Strikethrough /></Tool>
                    <Tool label="Bulleted list" active={state?.bullet} onClick={run((chain) => chain.toggleBulletList())}><List /></Tool>
                    <Tool label="Numbered list" active={state?.ordered} onClick={run((chain) => chain.toggleOrderedList())}><ListOrdered /></Tool>
                    {state?.link
                        ? <Tool label="Remove link" active onClick={run((chain) => chain.extendMarkRange("link").unsetLink())}><Unlink /></Tool>
                        : <Tool label="Add a link" onClick={() => setLinkOpen(true)}><Link2 /></Tool>}
                </div>
                {actions ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
            </div>
            <Popover open={open} onOpenChange={(next) => { if (!next) { dismissed.current = typed?.from ?? null; setTyped(null); } }}>
                <PopoverPrimitive.Anchor virtualRef={anchor} />
                <PopoverContent
                    // A new "@" is a new place on the screen.
                    key={typed?.from ?? "closed"} align="start" className="w-64 p-1" onOpenAutoFocus={(event) => event.preventDefault()} onCloseAutoFocus={(event) => event.preventDefault()}
                    onInteractOutside={(event) => { if (editor?.view.dom.contains(event.target as globalThis.Node)) event.preventDefault(); }}
                >
                    <ul id={listId} role="listbox" aria-label="People to mention">
                        {options.map((person, index) => (
                            <li
                                key={person.id} id={`${listId}-${index}`} role="option" aria-selected={index === active} onMouseEnter={() => setActive(index)}
                                // Before the text box loses the focus.
                                onMouseDown={(event) => { event.preventDefault(); latest.current.pick(person); }}
                                className={cn("cursor-pointer truncate rounded-md px-2 py-1.5 text-sm", index === active && "bg-accent text-accent-foreground")}
                            >{person.name}</li>
                        ))}
                    </ul>
                </PopoverContent>
            </Popover>
        </div>
    );
}
