"use client";

import { useState } from "react";
import { linkSchema, type PortalLinkTarget } from "@/lib/portals/blocks";
import { allNodes, walkNodes, type PortalDocument } from "@/lib/portals/document";
import { AssetControl } from "./assets";
import { useBuilder } from "./builder-context";
import { ChoiceControl, SwitchControl, TextControl } from "./controls";

// Where something goes: a page, an address, a part of a page, a file, a pop-up, starting or signing in.

const WORDS: Record<PortalLinkTarget["to"], string> = {
    page: "A page", url: "A web address", email: "An email", phone: "A phone call", anchor: "A part of this page", file: "A PDF file", popup: "A pop-up", start: "Starting an application or request", signin: "Signing in", signout: "Signing out",
};
const KINDS = Object.entries(WORDS).map(([value, label]) => ({ value, label }));

/** What a kind of link starts with. An address, email, phone or file isn't there yet, so those start empty. */
function startOf(to: PortalLinkTarget["to"], document: PortalDocument): PortalLinkTarget {
    switch (to) {
        case "page": return { to, pageId: document.pages.find((page) => page.path === "")?.id ?? document.pages[0].id };
        case "url": return { to, url: "https://", newTab: true };
        case "email": return { to, email: "" };
        case "phone": return { to, phone: "" };
        case "anchor": return { to, anchor: anchorsOf(document)[0]?.value ?? "" };
        case "popup": return { to, nodeId: popupsOf(document)[0]?.value ?? "" };
        case "file": return { to, assetId: "" };
        default: return { to } as PortalLinkTarget;
    }
}
const anchorsOf = (document: PortalDocument, pageId?: string) => {
    const out: Array<{ value: string; label: string }> = [];
    for (const page of document.pages) if (!pageId || page.id === pageId) walkNodes(page.sections, (node) => { if (typeof node.props.anchor === "string" && node.props.anchor && !out.some((entry) => entry.value === node.props.anchor)) out.push({ value: node.props.anchor, label: node.props.anchor }); });
    return out;
};
const popupsOf = (document: PortalDocument) => allNodes(document).filter((node) => node.type === "popup").map((node) => ({ value: node.id, label: String(node.props.title || "Pop-up") }));

const wrong = (link: PortalLinkTarget) => { const checked = linkSchema.safeParse(link); return checked.success ? null : checked.error.issues[0]?.message ?? "This can't be used"; };

export function LinkControl({ label, value, onChange, optional = true, help, disabled }: { label: string; value: PortalLinkTarget | undefined; onChange: (value: PortalLinkTarget | undefined) => void; optional?: boolean; help?: string; disabled?: boolean }) {
    const document = useBuilder((state) => state.document);
    const anchors = anchorsOf(document), popups = popupsOf(document);
    // Chosen, but not filled in yet: only a link that works goes into the page.
    const [begun, setBegun] = useState<PortalLinkTarget | null>(null), shown = begun ?? value;
    const kinds = KINDS.filter((kind) => kind.value === shown?.to || (kind.value === "anchor" ? anchors.length : kind.value === "popup" ? popups.length : true));
    const take = (next: PortalLinkTarget | undefined) => { if (next && wrong(next)) setBegun(next); else { setBegun(null); onChange(next); } };
    return (
        <div className="space-y-2">
            <ChoiceControl label={label} help={help} value={shown?.to} onChange={(to) => take(to ? startOf(to as PortalLinkTarget["to"], document) : undefined)} choices={kinds} none={optional ? "Nowhere" : undefined} disabled={disabled} />
            {shown ? <div className="space-y-2 border-l-2 pl-2.5"><Target key={shown.to} value={shown} onChange={take} document={document} anchors={anchors} popups={popups} disabled={disabled} /></div> : null}
            {begun ? <p className="text-xs text-muted-foreground">Fill this in to make the link work.</p> : null}
        </div>
    );
}
function Target({ value, onChange, document, anchors, popups, disabled }: { value: PortalLinkTarget; onChange: (value: PortalLinkTarget) => void; document: PortalDocument; anchors: Array<{ value: string; label: string }>; popups: Array<{ value: string; label: string }>; disabled?: boolean }) {
    switch (value.to) {
        case "page": {
            const parts = anchorsOf(document, value.pageId);
            return <>
                <ChoiceControl label="Page" value={value.pageId} onChange={(pageId) => pageId && onChange({ to: "page", pageId })} choices={document.pages.filter((page) => page.kind !== "NOT_FOUND").map((page) => ({ value: page.id, label: page.title }))} disabled={disabled} />
                {parts.length || value.anchor ? <ChoiceControl label="Part of that page" value={value.anchor} onChange={(anchor) => onChange({ to: "page", pageId: value.pageId, ...(anchor ? { anchor } : {}) })} choices={parts} none="The top" disabled={disabled} /> : null}
            </>;
        }
        case "url": return <>
            <TextControl label="Address" value={value.url} onChange={(url) => onChange({ ...value, url: url.trim() })} check={(url) => wrong({ ...value, url: url.trim() })} placeholder="https://example.com" max={2000} disabled={disabled} />
            <SwitchControl label="Open in a new tab" value={value.newTab} onChange={(newTab) => onChange({ ...value, newTab })} disabled={disabled} />
        </>;
        case "email": return <TextControl label="Email" value={value.email} onChange={(email) => onChange({ ...value, email: email.trim() })} check={(email) => wrong({ ...value, email: email.trim() }) && "Enter an email such as name@example.com"} disabled={disabled} />;
        case "phone": return <TextControl label="Phone number" value={value.phone} onChange={(phone) => onChange({ ...value, phone })} check={(phone) => wrong({ ...value, phone }) && "Use numbers with the country code in front"} disabled={disabled} />;
        case "anchor": return <ChoiceControl label="Part" value={value.anchor} onChange={(anchor) => anchor && onChange({ to: "anchor", anchor })} choices={anchors} help="A section gets a name for links in its own settings." disabled={disabled} />;
        case "file": return <AssetControl label="File" kind="DOCUMENT" value={value.assetId || undefined} onChange={(assetId) => assetId && onChange({ to: "file", assetId })} disabled={disabled} />;
        case "popup": return <ChoiceControl label="Pop-up" value={value.nodeId} onChange={(nodeId) => nodeId && onChange({ to: "popup", nodeId })} choices={popups} disabled={disabled} />;
        case "start": {
            const forms = document.forms.filter((form) => form.purpose === "SUBMISSION");
            return forms.length > 1 || value.formId ? <ChoiceControl label="Form" value={value.formId} onChange={(formId) => onChange({ to: "start", ...(formId ? { formId } : {}) })} choices={forms.map((form) => ({ value: form.id, label: form.name }))} none="The first one" disabled={disabled} /> : null;
        }
        default: return null;
    }
}
