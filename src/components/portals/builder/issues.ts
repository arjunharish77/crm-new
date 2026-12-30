import type { PortalNode } from "@/lib/portals/blocks";
import type { DocumentIssue, PortalDocument } from "@/lib/portals/document";

// Problems the server found while saving come with a path into the document ("pages.0.sections.2.props.text").
// Here that path becomes the page, block or question a person can go to.

export type IssuePlace = { pageId?: string; partId?: string; nodeId?: string; formId?: string; fieldId?: string; area?: "theme" | "menus" | "site" | "languages" };

export function placeOfIssue(document: PortalDocument, path: string): IssuePlace {
    const [area, at, ...rest] = path.split(".");
    if (area === "pages" || area === "parts") {
        const page = area === "pages" ? document.pages[Number(at)] : undefined, part = area === "parts" ? document.parts[Number(at)] : undefined;
        const out: IssuePlace = page ? { pageId: page.id } : part ? { partId: part.id } : {};
        let list: PortalNode[] | undefined = page?.sections, node: PortalNode | undefined = part?.node;
        const steps = rest[0] === "sections" ? rest.slice(1) : part && rest[0] === "node" ? rest.slice(1) : [];
        for (let step = 0; step < steps.length; step += 1) {
            if (list && /^\d+$/.test(steps[step])) { node = list[Number(steps[step])]; list = undefined; continue; }
            if (steps[step] !== "children") break;
            list = node?.children;
        }
        return node ? { ...out, nodeId: node.id } : out;
    }
    if (area === "forms") {
        const form = document.forms[Number(at)];
        if (!form) return {};
        const step = rest[0] === "steps" ? form.steps[Number(rest[1])] : undefined, field = step && rest[2] === "fields" ? step.fields[Number(rest[3])] : undefined;
        return { formId: form.id, ...(field ? { fieldId: field.id } : {}) };
    }
    if (area === "theme" || area === "menus" || area === "site" || area === "languages") return { area };
    return {};
}
/** The words of each issue under the block they belong to. */
export function issuesByNode(document: PortalDocument, issues: DocumentIssue[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const issue of issues) { const { nodeId } = placeOfIssue(document, issue.path); if (nodeId) out.set(nodeId, [...(out.get(nodeId) ?? []), issue.message]); }
    return out;
}
