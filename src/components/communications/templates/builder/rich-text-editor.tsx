"use client";

import { useState } from "react";
import { Node, mergeAttributes } from "@tiptap/core";
import { EditorContent, useEditor, useEditorState, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Bold, Braces, Heading1, Heading2, Heading3, Italic, Link2, List, ListOrdered, Strikethrough, Underline, Unlink } from "lucide-react";
import type { RichTextDoc } from "@/lib/communication-templates/block-document";
import { checkTemplateUrl, type TemplateVariable } from "@/lib/communication-templates/variables";
import { NO_TRACK_CLASS, editorJsonToRichTextDoc, richTextDocToEditorJson } from "@/components/communications/templates/builder/rich-text-map";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

// Communications P3 WP-3C (P3-E8): the pinned rich-text editor for text blocks and rich-text
// templates. Tiptap 3.35.1 with StarterKit limited to what the WP-3B schema allows (paragraph,
// heading 1-3, bullet and ordered lists, bold, italic, underline, strike, link, hard break) plus a
// variable chip. codeBlock, code, blockquote and horizontalRule are off. The editor's JSON is mapped
// back to the schema (rich-text-map.ts) on every change; editor HTML is never sent to the server.

export const VariableChip = Node.create({
  name: "variable",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      key: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute("data-variable"),
        renderHTML: (attributes: Record<string, unknown>) => ({ "data-variable": String(attributes.key ?? "") }),
      },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-variable]" }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return ["span", mergeAttributes(HTMLAttributes, { class: "rounded bg-primary/10 px-1 font-mono text-xs text-primary", contenteditable: "false" }), `{{${node.attrs.key}}}`];
  },
  renderText({ node }) {
    return `{{${node.attrs.key}}}`;
  },
});

export const RICH_TEXT_EXTENSIONS = [
  StarterKit.configure({
    codeBlock: false,
    code: false,
    blockquote: false,
    horizontalRule: false,
    heading: { levels: [1, 2, 3] },
    link: {
      openOnClick: false,
      autolink: false,
      linkOnPaste: false,
      defaultProtocol: "https",
      protocols: ["https", "http", "mailto", "tel"],
      isAllowedUri: (url: string) => checkTemplateUrl(url).ok,
    },
  }),
  VariableChip,
];

function ToolButton({ label, active, onClick, children, disabled }: { label: string; active?: boolean; onClick: () => void; children: React.ReactNode; disabled?: boolean }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={active === undefined ? undefined : active}
      disabled={disabled}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
      className={cn("inline-flex size-8 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40", active && "bg-muted text-foreground")}
    >
      {children}
    </button>
  );
}

function LinkForm({ editor, onDone, tracking = true }: { editor: Editor; onDone: () => void; tracking?: boolean }) {
  const current = editor.getAttributes("link") as { href?: string; class?: string | null };
  const [href, setHref] = useState(current.href ?? "https://");
  const [noTrack, setNoTrack] = useState(String(current.class ?? "").includes(NO_TRACK_CLASS));
  const check = checkTemplateUrl(href.trim());
  const apply = () => {
    if (!check.ok) return;
    editor.chain().focus().extendMarkRange("link").setLink({ href: href.trim(), class: noTrack ? NO_TRACK_CLASS : null }).run();
    onDone();
  };
  return (
    <div className="flex flex-wrap items-center gap-2 border-t bg-muted/40 px-2 py-2 text-sm" role="group" aria-label="Link">
      <label className="sr-only" htmlFor="rte-link-href">Link address</label>
      <input
        id="rte-link-href"
        value={href}
        onChange={(event) => setHref(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            apply();
          }
          if (event.key === "Escape") onDone();
        }}
        className="h-8 min-w-0 flex-1 rounded-lg border bg-background px-2 text-sm"
        placeholder="https://example.com"
        aria-invalid={!check.ok}
        autoFocus
      />
      {tracking ? (
        <label className="flex items-center gap-1.5 text-xs">
          <Checkbox checked={noTrack} onCheckedChange={(checked) => setNoTrack(checked === true)} />
          Don&apos;t track this link
        </label>
      ) : null}
      <Button type="button" size="xs" onClick={apply} disabled={!check.ok}>Apply</Button>
      <Button type="button" size="xs" variant="ghost" onClick={onDone}>Cancel</Button>
      {!check.ok ? <p className="w-full text-xs text-destructive">Use an https, http, mailto or tel link. Variables can only go after the &quot;?&quot;.</p> : check.warning ? <p className="w-full text-xs text-muted-foreground">Prefer https: http links are not encrypted.</p> : null}
    </div>
  );
}

// `linkTracking` false hides the per-link "Don't track" choice (the record email composer: business
// email is never tracked).
//
// `insertMenu` (optional, additive, UI audit TB-20) renders the toolbar's variable control instead of
// the "Insert variable" select. It gets `insert(key)`, which puts a variable chip for `key` at the caret.
// Without it the editor behaves as before.
export function RichTextEditor({ value, onChange, variables, label, allowHeadings = true, linkTracking = true, insertMenu }: { value: RichTextDoc; onChange: (doc: RichTextDoc) => void; variables: readonly TemplateVariable[]; label: string; allowHeadings?: boolean; linkTracking?: boolean; insertMenu?: (insert: (key: string) => void) => React.ReactNode }) {
  const [linkOpen, setLinkOpen] = useState(false);
  const editor = useEditor({
    immediatelyRender: false,
    extensions: RICH_TEXT_EXTENSIONS,
    content: richTextDocToEditorJson(value),
    editorProps: {
      attributes: {
        "aria-label": label,
        role: "textbox",
        "aria-multiline": "true",
        class: "prose prose-sm max-w-none min-h-28 px-3 py-2 focus:outline-none [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5 [&_a]:text-primary [&_a]:underline",
      },
    },
    onUpdate: ({ editor: current }) => onChange(editorJsonToRichTextDoc(current.getJSON())),
  });
  const state = useEditorState({
    editor,
    selector: ({ editor: current }) =>
      current
        ? {
            bold: current.isActive("bold"),
            italic: current.isActive("italic"),
            underline: current.isActive("underline"),
            strike: current.isActive("strike"),
            h1: current.isActive("heading", { level: 1 }),
            h2: current.isActive("heading", { level: 2 }),
            h3: current.isActive("heading", { level: 3 }),
            bullet: current.isActive("bulletList"),
            ordered: current.isActive("orderedList"),
            link: current.isActive("link"),
          }
        : null,
  });
  const run = (fn: (editor: Editor) => void) => () => editor && fn(editor);
  const insertVariable = (key: string) => {
    if (key && editor) editor.chain().focus().insertContent({ type: "variable", attrs: { key } }).run();
  };
  return (
    <div className="rounded-xl border bg-background">
      <div className="flex flex-wrap items-center gap-0.5 border-b px-1 py-1" role="toolbar" aria-label={`${label} formatting`}>
        <ToolButton label="Bold" active={state?.bold} onClick={run((e) => e.chain().focus().toggleBold().run())}><Bold /></ToolButton>
        <ToolButton label="Italic" active={state?.italic} onClick={run((e) => e.chain().focus().toggleItalic().run())}><Italic /></ToolButton>
        <ToolButton label="Underline" active={state?.underline} onClick={run((e) => e.chain().focus().toggleUnderline().run())}><Underline /></ToolButton>
        <ToolButton label="Strikethrough" active={state?.strike} onClick={run((e) => e.chain().focus().toggleStrike().run())}><Strikethrough /></ToolButton>
        {allowHeadings ? (
          <>
            <ToolButton label="Heading 1" active={state?.h1} onClick={run((e) => e.chain().focus().toggleHeading({ level: 1 }).run())}><Heading1 /></ToolButton>
            <ToolButton label="Heading 2" active={state?.h2} onClick={run((e) => e.chain().focus().toggleHeading({ level: 2 }).run())}><Heading2 /></ToolButton>
            <ToolButton label="Heading 3" active={state?.h3} onClick={run((e) => e.chain().focus().toggleHeading({ level: 3 }).run())}><Heading3 /></ToolButton>
          </>
        ) : null}
        <ToolButton label="Bulleted list" active={state?.bullet} onClick={run((e) => e.chain().focus().toggleBulletList().run())}><List /></ToolButton>
        <ToolButton label="Numbered list" active={state?.ordered} onClick={run((e) => e.chain().focus().toggleOrderedList().run())}><ListOrdered /></ToolButton>
        <ToolButton label="Add or edit link" active={state?.link} onClick={() => setLinkOpen(true)}><Link2 /></ToolButton>
        <ToolButton label="Remove link" disabled={!state?.link} onClick={run((e) => e.chain().focus().extendMarkRange("link").unsetLink().run())}><Unlink /></ToolButton>
        {insertMenu ? <span className="ml-1 inline-flex">{insertMenu(insertVariable)}</span> : variables.length ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" size="xs" variant="ghost" aria-label="Insert variable" className="ml-1 text-muted-foreground"><Braces className="size-3.5" aria-hidden />Insert variable…</Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              {variables.map((variable) => <DropdownMenuItem key={variable.key} onSelect={() => insertVariable(variable.key)}>{variable.label ?? variable.key}</DropdownMenuItem>)}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
      {linkOpen && editor ? <LinkForm editor={editor} onDone={() => setLinkOpen(false)} tracking={linkTracking} /> : null}
      <EditorContent editor={editor} />
    </div>
  );
}
