"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { EditorContent, useEditor, useEditorState, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Bold, Italic, Link2, List, ListOrdered, Quote, Strikethrough, Underline, Unlink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cleanPortalHtml, safePortalHref } from "@/lib/portals/html";
import { cn } from "@/lib/utils";

// The formatted text of a page: headings, bold, links, lists. Only what the portal keeps (lib/portals/html.ts).

const EXTENSIONS = [StarterKit.configure({
    heading: { levels: [2, 3, 4] }, codeBlock: false, code: false, horizontalRule: false,
    link: { openOnClick: false, autolink: true, linkOnPaste: true, defaultProtocol: "https", HTMLAttributes: { target: null, rel: null, class: null }, isAllowedUri: (url: string) => !!safePortalHref(url) || /^[\w-]+(\.[\w-]+)+/.test(url) },
})];
const TEXT_LOOK = "min-h-14 max-h-80 space-y-2 overflow-y-auto px-2.5 py-2 text-sm outline-none [&_a]:text-primary [&_a]:underline [&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground [&_h2]:text-lg [&_h2]:font-semibold [&_h3]:text-base [&_h3]:font-semibold [&_h4]:font-semibold [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5";
const BLOCKS = [{ value: "p", label: "Text" }, { value: "2", label: "Large heading" }, { value: "3", label: "Heading" }, { value: "4", label: "Small heading" }];

function Tool({ label, active, onClick, children }: { label: string; active?: boolean; onClick: () => void; children: ReactNode }) {
    return <button type="button" aria-label={label} title={label} aria-pressed={active} onMouseDown={(event) => event.preventDefault()} onClick={onClick} className={cn("inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-3.5", active && "bg-muted text-foreground")}>{children}</button>;
}
function LinkRow({ editor, onDone }: { editor: Editor; onDone: () => void }) {
    const [href, setHref] = useState(String(editor.getAttributes("link").href ?? "https://")), allowed = safePortalHref(href.trim());
    const apply = () => {
        if (!allowed) return;
        if (editor.state.selection.empty && !editor.isActive("link")) editor.chain().focus().insertContent({ type: "text", text: allowed, marks: [{ type: "link", attrs: { href: allowed } }] }).run();
        else editor.chain().focus().extendMarkRange("link").setLink({ href: allowed }).run();
        onDone();
    };
    return (
        <div role="group" aria-label="Link" className="flex items-center gap-1 border-b p-1.5">
            <input value={href} autoFocus aria-label="Link address" aria-invalid={!allowed} placeholder="https://example.com" onChange={(event) => setHref(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); apply(); } if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onDone(); editor.commands.focus(); } }}
                className="h-7 min-w-0 flex-1 rounded-md border bg-background px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" />
            <Button type="button" size="xs" disabled={!allowed} onClick={apply}>Set link</Button>
        </div>
    );
}

export default function RichText({ label, value, onChange, disabled }: { label: string; value: string; onChange: (html: string) => void; disabled?: boolean }) {
    const sent = useRef(value), latest = useRef(onChange);
    useEffect(() => { latest.current = onChange; }, [onChange]);
    const editor = useEditor({
        extensions: EXTENSIONS, content: value, editable: !disabled, immediatelyRender: false,
        editorProps: { attributes: { role: "textbox", "aria-multiline": "true", "aria-label": label, class: TEXT_LOOK } },
        onUpdate: ({ editor: current }) => { const html = cleanPortalHtml(current.getHTML(), "text"); sent.current = html; latest.current(html); },
    });
    // Undo, or somebody else's version: only what didn't come from here goes back into the editor.
    useEffect(() => { if (editor && value !== sent.current) { sent.current = value; if (!editor.isFocused || cleanPortalHtml(editor.getHTML(), "text") !== value) editor.commands.setContent(value, { emitUpdate: false }); } }, [editor, value]);
    // The buttons follow the editor, so they come once it is there (a state asked for before that stays empty).
    return editor ? <EditorBox editor={editor} label={label} /> : <div className="h-24 animate-pulse rounded-md border bg-muted" aria-hidden />;
}
function EditorBox({ editor, label }: { editor: Editor; label: string }) {
    const [linking, setLinking] = useState(false);
    const state = useEditorState({ editor, selector: ({ editor: current }) => ({
        block: current.isActive("heading", { level: 2 }) ? "2" : current.isActive("heading", { level: 3 }) ? "3" : current.isActive("heading", { level: 4 }) ? "4" : "p",
        bold: current.isActive("bold"), italic: current.isActive("italic"), underline: current.isActive("underline"), strike: current.isActive("strike"), link: current.isActive("link"), bullets: current.isActive("bulletList"), numbers: current.isActive("orderedList"), quote: current.isActive("blockquote"),
    }) });
    const run = (change: (chain: ReturnType<Editor["chain"]>) => ReturnType<Editor["chain"]>) => () => { change(editor.chain().focus()).run(); };
    return (
        <div className="rounded-md border border-input bg-card focus-within:border-primary focus-within:ring-[3px] focus-within:ring-primary/20">
            <div role="toolbar" aria-label={`Formatting of ${label.toLowerCase()}`} className="flex flex-wrap items-center gap-0.5 border-b p-1">
                <Select value={state.block} onValueChange={(next) => run((chain) => next === "p" ? chain.setParagraph() : chain.setHeading({ level: Number(next) as 2 | 3 | 4 }))()}>
                    <SelectTrigger aria-label="Kind of paragraph" className="h-7 w-28 border-0 px-1.5 text-xs shadow-none data-[size=default]:h-7"><SelectValue /></SelectTrigger>
                    <SelectContent position="popper">{BLOCKS.map((block) => <SelectItem key={block.value} value={block.value}>{block.label}</SelectItem>)}</SelectContent>
                </Select>
                <Tool label="Bold" active={state.bold} onClick={run((chain) => chain.toggleBold())}><Bold /></Tool>
                <Tool label="Italic" active={state.italic} onClick={run((chain) => chain.toggleItalic())}><Italic /></Tool>
                <Tool label="Underline" active={state.underline} onClick={run((chain) => chain.toggleUnderline())}><Underline /></Tool>
                <Tool label="Strike through" active={state.strike} onClick={run((chain) => chain.toggleStrike())}><Strikethrough /></Tool>
                <Tool label="Points" active={state.bullets} onClick={run((chain) => chain.toggleBulletList())}><List /></Tool>
                <Tool label="Numbers" active={state.numbers} onClick={run((chain) => chain.toggleOrderedList())}><ListOrdered /></Tool>
                <Tool label="Quote" active={state.quote} onClick={run((chain) => chain.toggleBlockquote())}><Quote /></Tool>
                <Tool label={state.link ? "Change the link" : "Add a link"} active={state.link || linking} onClick={() => setLinking(!linking)}><Link2 /></Tool>
                {state.link ? <Tool label="Take the link away" onClick={run((chain) => chain.extendMarkRange("link").unsetLink())}><Unlink /></Tool> : null}
            </div>
            {linking ? <LinkRow editor={editor} onDone={() => setLinking(false)} /> : null}
            <EditorContent editor={editor} />
        </div>
    );
}
