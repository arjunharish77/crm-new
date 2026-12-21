"use client";

import { useId, useState } from "react";
import { ArrowDown, ArrowUp, Copy, Plus, Trash2 } from "lucide-react";
import type { Block, BlockDocument, LeafBlock } from "@/lib/communication-templates/block-document";
import { FONT_FAMILIES, SOCIAL_NETWORKS } from "@/lib/communication-templates/block-document";
import { checkImageUrl, checkTemplateUrl, type TemplateVariable } from "@/lib/communication-templates/variables";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { ColorPicker } from "@/components/ui/color-picker";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { RichTextEditor } from "@/components/communications/templates/builder/rich-text-editor";
import { BlockRowList } from "@/components/communications/templates/builder/block-canvas";
import { InsertFieldMenu, useCaretInsert, useFieldInsert } from "@/components/communications/templates/builder/insert-field-menu";
import { LEAF_PALETTE, blockSummary, blockTypeLabel, defaultIdSource, duplicateBlock, inlineToPlain, moveItem, newBlock, plainToInline } from "@/components/communications/templates/builder/block-model";

// Communications P3 WP-3C: the properties panel for the selected block. Every field is labelled;
// URL fields show the server's rules as you type (https/http/mailto/tel links, https-only images
// with no variables, Q6). The server re-validates everything on save and preview.

type AnyBlock = Block | LeafBlock;

function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string | null; children: (id: string, describedBy?: string) => React.ReactNode }) {
  const id = useId();
  const hintId = hint || error ? `${id}-hint` : undefined;
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-sm font-medium">{label}</label>
      {children(id, hintId)}
      {error ? <p id={hintId} className="text-xs text-destructive">{error}</p> : hint ? <p id={hintId} className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

function TextInput({ label, value, onChange, hint, error, maxLength, placeholder, insert = false }: { label: string; value: string; onChange: (value: string) => void; hint?: string; error?: string | null; maxLength?: number; placeholder?: string; insert?: boolean }) {
  const caret = useCaretInsert<HTMLInputElement>(value, (next) => onChange(maxLength ? next.slice(0, maxLength) : next));
  return (
    <Field label={label} hint={hint} error={error}>
      {(id, describedBy) => (
        <div className="flex items-center gap-1">
          <Input ref={caret.ref} id={id} value={value} maxLength={maxLength} placeholder={placeholder} aria-describedby={describedBy} aria-invalid={!!error} onChange={(event) => onChange(event.target.value)} />
          {insert ? <InsertFieldMenu compact label={`Insert a field into ${label.toLowerCase()}`} onInsert={caret.insert} /> : null}
        </div>
      )}
    </Field>
  );
}

function NumberInput({ label, value, min, max, onChange }: { label: string; value: number | undefined; min: number; max: number; onChange: (value: number | undefined) => void }) {
  return (
    <Field label={label} hint={`${min} to ${max}`}>
      {(id, describedBy) => (
        <Input
          id={id}
          type="number"
          min={min}
          max={max}
          value={value ?? ""}
          aria-describedby={describedBy}
          onChange={(event) => {
            const raw = event.target.value;
            if (raw === "") return onChange(undefined);
            const next = Math.round(Number(raw));
            if (Number.isFinite(next)) onChange(Math.min(max, Math.max(min, next)));
          }}
        />
      )}
    </Field>
  );
}

// TB-15 (21 Dec 2026): the shared colour picker (palette + a custom hex field for brand colours).
function ColourInput({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  const valid = /^#[0-9a-fA-F]{6}$/.test(value);
  return (
    <Field label={label} error={valid ? null : "Use a colour like #1a2b3c"}>
      {(id, describedBy) => <ColorPicker id={id} label={label} value={value} onChange={onChange} allowCustom invalid={!valid} describedBy={describedBy} />}
    </Field>
  );
}

function Choice<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: ReadonlyArray<{ value: T; label: string }>; onChange: (value: T) => void }) {
  return (
    <Field label={label}>
      {(id) => (
        <Select value={value} onValueChange={(next) => onChange(next as T)}>
          <SelectTrigger id={id} className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent>
            {options.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
          </SelectContent>
        </Select>
      )}
    </Field>
  );
}

function Toggle({ label, checked, onChange, hint }: { label: string; checked: boolean; onChange: (value: boolean) => void; hint?: string }) {
  const id = useId();
  return (
    <div className="flex items-start gap-2">
      <Checkbox id={id} checked={checked} onCheckedChange={(next) => onChange(next === true)} className="mt-0.5" />
      <div>
        <label htmlFor={id} className="text-sm">{label}</label>
        {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      </div>
    </div>
  );
}

const ALIGN_OPTIONS = [{ value: "left", label: "Left" }, { value: "center", label: "Centre" }, { value: "right", label: "Right" }] as const;
const linkError = (value: string) => {
  const check = checkTemplateUrl(value.trim());
  if (!check.ok) return "Use an https, http, mailto or tel link. Variables can only go after the \"?\".";
  return null;
};
const linkHint = (value: string) => (checkTemplateUrl(value.trim()).ok && /^http:/i.test(value.trim()) ? "Prefer https: http links are not encrypted." : undefined);

export function BlockProperties({ block, onChange, variables, purpose }: { block: AnyBlock; onChange: (block: AnyBlock) => void; variables: readonly TemplateVariable[]; purpose: string }) {
  const set = (patch: Partial<AnyBlock>) => onChange({ ...block, ...patch } as AnyBlock);
  const fieldInsert = useFieldInsert();
  switch (block.type) {
    case "heading":
      return (
        <div className="space-y-3">
          <TextInput label="Heading text" value={inlineToPlain(block.content)} maxLength={500} insert hint="Use the { } button to add a field, such as the lead's name." error={inlineToPlain(block.content).trim() ? null : "A heading needs some text."} onChange={(value) => set({ content: plainToInline(value).length ? plainToInline(value) : [{ type: "text", text: " " }] })} />
          <Choice label="Level" value={String(block.level) as "1" | "2" | "3"} options={[{ value: "1", label: "Heading 1" }, { value: "2", label: "Heading 2" }, { value: "3", label: "Heading 3" }]} onChange={(value) => set({ level: Number(value) as 1 | 2 | 3 })} />
          <Choice label="Alignment" value={block.align} options={ALIGN_OPTIONS} onChange={(align) => set({ align })} />
        </div>
      );
    case "text":
      return (
        <div className="space-y-3">
          <div className="space-y-1">
            <p className="text-sm font-medium">Text</p>
            <RichTextEditor key={block.id} label="Text block" value={block.content} variables={variables} onChange={(content) => set({ content })} insertMenu={fieldInsert ? (insert) => <InsertFieldMenu onInsert={(token) => insert(token.slice(2, -2))} /> : undefined} />
          </div>
          <Choice label="Alignment" value={block.align} options={ALIGN_OPTIONS} onChange={(align) => set({ align })} />
        </div>
      );
    case "image": {
      const srcOk = checkImageUrl(block.src.trim());
      return (
        <div className="space-y-3">
          <TextInput label="Image address" value={block.src} maxLength={2048} placeholder="https://" error={srcOk ? null : "Use an https address you host. Paste the address of an image on your website (it must start with https://)."} onChange={(src) => set({ src })} />
          <Toggle label="Decorative image (no description)" checked={block.decorative} onChange={(decorative) => set({ decorative, ...(decorative ? { alt: "" } : {}) })} hint="Screen readers skip decorative images." />
          {!block.decorative ? <TextInput label="Description (alt text)" value={block.alt} maxLength={300} insert error={block.alt.trim() ? null : "Describe the image for people who can't see it."} onChange={(alt) => set({ alt })} /> : null}
          <NumberInput label="Width in pixels (optional)" value={block.width} min={16} max={600} onChange={(width) => set({ width })} />
          <TextInput label="Link (optional)" value={block.href ?? ""} maxLength={2048} placeholder="https://" error={block.href ? linkError(block.href) : null} hint={block.href ? linkHint(block.href) : undefined} onChange={(href) => set({ href: href.trim() ? href : undefined })} />
          {block.href ? <Toggle label="Don't track clicks on this image" checked={block.noTrack === true} onChange={(noTrack) => set({ noTrack: noTrack || undefined })} /> : null}
          <Choice label="Alignment" value={block.align} options={ALIGN_OPTIONS} onChange={(align) => set({ align })} />
        </div>
      );
    }
    case "button":
      return (
        <div className="space-y-3">
          <TextInput label="Button text" value={block.label} maxLength={80} insert error={block.label.trim() ? null : "A button needs text."} onChange={(label) => set({ label })} />
          <TextInput label="Link" value={block.href} maxLength={2048} error={linkError(block.href)} hint={linkHint(block.href)} onChange={(href) => set({ href })} />
          <Toggle label="Don't track clicks on this button" checked={block.noTrack === true} onChange={(noTrack) => set({ noTrack: noTrack || undefined })} hint={purpose === "MARKETING" ? "Marketing links are tracked by default." : "Only marketing email is ever tracked."} />
          <ColourInput label="Button colour" value={block.backgroundColor} onChange={(backgroundColor) => set({ backgroundColor })} />
          <ColourInput label="Text colour" value={block.textColor} onChange={(textColor) => set({ textColor })} />
          <Toggle label="Full width" checked={block.fullWidth} onChange={(fullWidth) => set({ fullWidth })} />
          <Choice label="Alignment" value={block.align} options={ALIGN_OPTIONS} onChange={(align) => set({ align })} />
        </div>
      );
    case "divider":
      return (
        <div className="space-y-3">
          <ColourInput label="Line colour" value={block.color} onChange={(color) => set({ color })} />
          <NumberInput label="Thickness" value={block.thickness} min={1} max={8} onChange={(thickness) => set({ thickness: thickness ?? 1 })} />
          <NumberInput label="Space above and below" value={block.paddingY} min={0} max={48} onChange={(paddingY) => set({ paddingY: paddingY ?? 0 })} />
        </div>
      );
    case "spacer":
      return <NumberInput label="Height in pixels" value={block.height} min={4} max={120} onChange={(height) => set({ height: height ?? 24 })} />;
    case "social":
      return (
        <div className="space-y-3">
          {block.links.map((link, index) => (
            <div key={index} className="space-y-2 rounded-lg border p-2">
              <Choice label={`Network ${index + 1}`} value={link.network} options={SOCIAL_NETWORKS.map((network) => ({ value: network, label: network === "x" ? "X" : network.charAt(0).toUpperCase() + network.slice(1) }))} onChange={(network) => set({ links: block.links.map((item, i) => (i === index ? { ...item, network } : item)) })} />
              <TextInput label={`Address ${index + 1}`} value={link.url} maxLength={2048} error={/^https:\/\//i.test(link.url) && checkTemplateUrl(link.url).ok && !/\{\{/.test(link.url) ? null : "Use an https address without variables."} onChange={(url) => set({ links: block.links.map((item, i) => (i === index ? { ...item, url } : item)) })} />
              <Button type="button" variant="ghost" size="xs" disabled={block.links.length <= 1} onClick={() => set({ links: block.links.filter((_, i) => i !== index) })}><Trash2 /> Remove</Button>
            </div>
          ))}
          <Button type="button" variant="outline" size="xs" disabled={block.links.length >= 8} onClick={() => set({ links: [...block.links, { network: "website", url: "https://" }] })}><Plus /> Add a link</Button>
          <Choice label="Alignment" value={block.align} options={ALIGN_OPTIONS} onChange={(align) => set({ align })} />
        </div>
      );
    case "custom_html":
      return (
        <div className="space-y-2">
          <CustomHtmlField value={block.html} onChange={(html) => set({ html })} />
        </div>
      );
    case "footer":
      return (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">The unsubscribe link and your postal address are always included and are never tracked.</p>
          <TextInput label="Extra line (optional)" value={inlineToPlain(block.content)} maxLength={500} insert hint="For example: You get this because you signed up on our website." onChange={(value) => set({ content: plainToInline(value).length ? plainToInline(value) : undefined })} />
          <TextInput label="Unsubscribe link text" value={block.unsubscribeLabel} maxLength={60} error={block.unsubscribeLabel.trim() ? null : "Required."} onChange={(unsubscribeLabel) => set({ unsubscribeLabel })} />
          <Toggle label="Show the email preferences link" checked={block.showPreferences} onChange={(showPreferences) => set({ showPreferences })} />
          {block.showPreferences ? <TextInput label="Preferences link text" value={block.preferencesLabel} maxLength={60} onChange={(preferencesLabel) => set({ preferencesLabel })} /> : null}
          <Choice label="Alignment" value={block.align} options={ALIGN_OPTIONS} onChange={(align) => set({ align })} />
        </div>
      );
    case "columns":
      return <ColumnsProperties block={block} onChange={(next) => onChange(next)} variables={variables} purpose={purpose} />;
    default:
      return null;
  }
}

function CustomHtmlField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const caret = useCaretInsert<HTMLTextAreaElement>(value, onChange, false);
  return (
    <Field label="HTML" hint="Sanitized on the server: scripts, forms, frames, event handlers and unsafe links or styles are removed. Check the preview.">
      {(id, describedBy) => (
        <div className="space-y-1">
          <InsertFieldMenu allowSystem onInsert={caret.insert} />
          <Textarea ref={caret.ref} id={id} value={value} aria-describedby={describedBy} rows={10} className="font-mono text-xs" onChange={(event) => onChange(event.target.value)} />
        </div>
      )}
    </Field>
  );
}

type ColumnsBlock = Extract<Block, { type: "columns" }>;

function ColumnsProperties({ block, onChange, variables, purpose }: { block: ColumnsBlock; onChange: (block: ColumnsBlock) => void; variables: readonly TemplateVariable[]; purpose: string }) {
  const setColumns = (columns: ColumnsBlock["columns"]) => onChange({ ...block, columns });
  const updateColumn = (index: number, update: (blocks: LeafBlock[]) => LeafBlock[]) =>
    setColumns(block.columns.map((item, i) => (i === index ? { ...item, blocks: update(item.blocks) } : item)));
  const [selectedLeaf, setSelectedLeaf] = useState<string | null>(null);
  const widths = block.columns.map((col) => col.widthPercent);
  const custom = widths.every((width) => width !== undefined);
  const total = widths.reduce<number>((sum, width) => sum + (width ?? 0), 0);
  return (
    <div className="space-y-4">
      <Choice label="Number of columns" value={String(block.columns.length) as "2" | "3"} options={[{ value: "2", label: "Two" }, { value: "3", label: "Three" }]} onChange={(value) => {
        const count = Number(value);
        const columns = block.columns.slice(0, count).map((col) => ({ blocks: col.blocks }));
        while (columns.length < count) columns.push({ blocks: [] });
        setColumns(columns);
      }} />
      <Toggle label="Stack columns on phones" checked={block.stackOnMobile} onChange={(stackOnMobile) => onChange({ ...block, stackOnMobile })} />
      <Toggle label="Set column widths" checked={custom} onChange={(on) => setColumns(block.columns.map((col, index) => ({ ...col, widthPercent: on ? (index === block.columns.length - 1 ? 100 - Math.floor(100 / block.columns.length) * (block.columns.length - 1) : Math.floor(100 / block.columns.length)) : undefined })))} />
      {custom && total !== 100 ? <p className="text-xs text-destructive">The widths add up to {total}%. They must add up to 100%.</p> : null}
      {block.columns.map((col, c) => (
        <fieldset key={c} className="space-y-2 rounded-lg border p-2">
          <legend className="px-1 text-sm font-medium">Column {c + 1}</legend>
          {custom ? <NumberInput label="Width (%)" value={col.widthPercent} min={10} max={90} onChange={(widthPercent) => setColumns(block.columns.map((item, i) => (i === c ? { ...item, widthPercent: widthPercent ?? 10 } : item)))} /> : null}
          {/* TB-25 (21 Dec 2026): the same rows as the main canvas (select, drag or move, duplicate, delete);
              the selected block's settings open under the list. */}
          {col.blocks.length ? (
            <BlockRowList
              blocks={col.blocks}
              selectedId={selectedLeaf}
              listLabel={`Blocks in column ${c + 1}`}
              actions={{
                onSelect: (id) => setSelectedLeaf((current) => (current === id ? null : id)),
                onReorder: (activeId, overId) => updateColumn(c, (blocks) => moveItem(blocks, blocks.findIndex((x) => x.id === activeId), blocks.findIndex((x) => x.id === overId))),
                onMove: (id, delta) => updateColumn(c, (blocks) => { const at = blocks.findIndex((x) => x.id === id); return moveItem(blocks, at, at + delta); }),
                onDuplicate: (id) => updateColumn(c, (blocks) => {
                  if (blocks.length >= 20) return blocks;
                  const at = blocks.findIndex((x) => x.id === id);
                  return [...blocks.slice(0, at + 1), duplicateBlock(blocks[at], defaultIdSource) as LeafBlock, ...blocks.slice(at + 1)];
                }),
                onDelete: (id) => { updateColumn(c, (blocks) => blocks.filter((x) => x.id !== id)); if (selectedLeaf === id) setSelectedLeaf(null); },
              }}
            />
          ) : <p className="text-xs text-muted-foreground">No blocks in this column yet.</p>}
          {col.blocks.map((leaf, l) => (leaf.id === selectedLeaf ? (
            <div key={leaf.id} className="space-y-2 rounded-md border bg-muted/30 p-2">
              <p className="text-xs font-medium">{blockTypeLabel(leaf.type)} settings</p>
              <BlockProperties block={leaf} variables={variables} purpose={purpose} onChange={(next) => updateColumn(c, (blocks) => blocks.map((x, j) => (j === l ? (next as LeafBlock) : x)))} />
            </div>
          ) : null))}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="outline" size="xs" disabled={col.blocks.length >= 20} aria-label={`Add a block to column ${c + 1}`}><Plus /> Add block</Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              {LEAF_PALETTE.map((entry) => (
                <DropdownMenuItem key={entry.type} onSelect={() => { const added = newBlock(entry.type, defaultIdSource) as LeafBlock; updateColumn(c, (blocks) => [...blocks, added]); setSelectedLeaf(added.id); }}>
                  {entry.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </fieldset>
      ))}
    </div>
  );
}

/** UI audit TB-11: a language picker instead of a free-text language code. */
const EMAIL_LANGUAGES: ReadonlyArray<{ value: string; label: string }> = [
  { value: "en", label: "English" },
  { value: "en-IN", label: "English (India)" },
  { value: "hi", label: "Hindi" },
  { value: "bn", label: "Bengali" },
  { value: "gu", label: "Gujarati" },
  { value: "kn", label: "Kannada" },
  { value: "ml", label: "Malayalam" },
  { value: "mr", label: "Marathi" },
  { value: "pa", label: "Punjabi" },
  { value: "ta", label: "Tamil" },
  { value: "te", label: "Telugu" },
  { value: "ur", label: "Urdu" },
  { value: "ar", label: "Arabic" },
  { value: "de", label: "German" },
  { value: "es", label: "Spanish" },
  { value: "fr", label: "French" },
];

export function languageOptions(current: string) {
  return EMAIL_LANGUAGES.some((option) => option.value === current) || !current ? EMAIL_LANGUAGES : [...EMAIL_LANGUAGES, { value: current, label: current }];
}

export function DocumentSettings({ settings, onChange }: { settings: BlockDocument["settings"]; onChange: (settings: BlockDocument["settings"]) => void }) {
  const set = (patch: Partial<BlockDocument["settings"]>) => onChange({ ...settings, ...patch });
  return (
    <div className="space-y-3">
      <Choice label="Font" value={settings.fontFamily} options={FONT_FAMILIES.map((font) => ({ value: font, label: font.charAt(0).toUpperCase() + font.slice(1) }))} onChange={(fontFamily) => set({ fontFamily })} />
      <ColourInput label="Page background" value={settings.backgroundColor} onChange={(backgroundColor) => set({ backgroundColor })} />
      <ColourInput label="Content background" value={settings.contentBackgroundColor} onChange={(contentBackgroundColor) => set({ contentBackgroundColor })} />
      <ColourInput label="Text colour" value={settings.textColor} onChange={(textColor) => set({ textColor })} />
      <ColourInput label="Link colour" value={settings.linkColor} onChange={(linkColor) => set({ linkColor })} />
      <TextInput label="Preview text (optional)" value={settings.preheader ?? ""} maxLength={200} hint="Shown by mail apps after the subject." onChange={(preheader) => set({ preheader: preheader.trim() ? preheader.replace(/[\r\n]+/g, " ") : undefined })} />
      <Choice label="Email language" value={settings.lang} options={languageOptions(settings.lang)} onChange={(lang) => set({ lang })} />
      <p className="text-xs text-muted-foreground">Helps screen readers and mail apps read the email in the right language.</p>
    </div>
  );
}
