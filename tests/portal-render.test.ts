import { createElement, type ComponentProps } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BLOCKS, makeNode, type PortalNode } from "@/lib/portals/blocks";
import type { PortalDocument } from "@/lib/portals/document";
import { packOf } from "@/lib/portals/packs";
import type { SiteMode, SitePage } from "@/lib/portals/site-types";
import { starterDocument } from "@/lib/portals/starters";
import { PortalSiteProvider } from "@/components/portal-site/context";
import { effectiveStyle, portalPageCss } from "@/components/portal-site/page-css";
import { PortalPageView } from "@/components/portal-site/page-view";
import { PORTAL_ICON_NAMES } from "@/components/portal-site/icon-names";

const sitePage = (document: PortalDocument, pageId: string, mode: SiteMode = "live", extra: Partial<SitePage> = {}): SitePage => ({
  mode, portalId: "p", timeZone: "Asia/Kolkata", pack: { key: "education", words: packOf("education").words }, document, pageId, param: null, language: "en", account: null,
  signIn: { mode: "EMAIL", phoneChannel: "WHATSAPP", consentText: "I agree", marketingText: null, guardianAge: 0, guardianText: "" }, uploads: { open: false, maxMb: 5 }, questions: false, partner: { mode: "OFF" }, ...extra,
});
const draw = (page: SitePage, builder?: Parameters<typeof PortalPageView>[0]["builder"]) => renderToString(createElement(PortalSiteProvider, { page, base: "" } as ComponentProps<typeof PortalSiteProvider>, createElement(PortalPageView, { builder })));
const starter = () => starterDocument({ packKey: "education", name: "Example portal" });
const withBlocks = (nodes: PortalNode[]) => { const document = starter(); document.pages[0].sections = [{ ...makeNode("section"), children: nodes }]; return document; };

describe("drawing a portal page", () => {
  it("draws every page of the starters on the server, with header, footer and one place for the content", () => {
    for (const packKey of ["education", "request"]) {
      const document = starterDocument({ packKey, name: "Example portal" });
      for (const page of document.pages) {
        const html = draw(sitePage(document, page.id));
        expect(html).toContain("class=\"p-frame\" data-frame=\"header\"");
        expect(html.match(/<main/g)).toHaveLength(1);
        expect(html).toContain("--p-primary:#1d4ed8");
      }
    }
  });
  it("draws every kind of block, empty or filled, in every mode", () => {
    for (const block of BLOCKS.filter((entry) => !entry.parents && entry.type !== "section")) for (const mode of ["live", "staging", "preview", "builder"] as const) {
      const node = makeNode(block.type === "part" ? { type: "part", props: { partId: "gone" } } : block.type);
      const document = withBlocks([node]);
      expect(() => draw(sitePage(document, document.pages[0].id, mode)), `${block.type} ${mode}`).not.toThrow();
    }
    const document = withBlocks([
      makeNode({ type: "gallery", props: { columns: 2, items: [{ id: "a", assetId: "asset0001", alt: "A hall" }] } }), makeNode({ type: "countdown", props: { until: "2030-01-01T00:00:00+05:30", done: "Closed" } }),
      makeNode({ type: "video", props: { url: "https://www.youtube.com/watch?v=abc123", title: "Tour" } }), makeNode({ type: "slider", props: { perView: 2, auto: 5 } }), makeNode({ type: "box", props: { link: { to: "signin" } }, children: [{ type: "heading", props: { text: "Card" } }] }),
      makeNode({ type: "socialLinks", props: { items: [{ id: "a", network: "whatsapp", url: "https://example.com" }] } }), makeNode({ type: "table" }),
    ]);
    const html = draw(sitePage(document, document.pages[0].id));
    expect(html).toContain("src=\"/assets/asset0001\"");
    expect(html).toContain("aria-label=\"Card\"");
    expect(html).toContain("target=\"_blank\" rel=\"noopener noreferrer\"");
    expect(html).not.toMatch(/<iframe|<script|youtube\.com\/embed/);
  });
  it("cleans formatted text again and never lets a word become markup", () => {
    const document = withBlocks([makeNode({ type: "text", props: { html: "<p onclick=\"x\">Hi<script>alert(1)</script></p>" } }), makeNode({ type: "html", props: { html: "<img src=x onerror=alert(1)><svg onload=alert(1)>" } }), makeNode({ type: "heading", props: { text: "<img src=x onerror=alert(1)>" } })]);
    const html = draw(sitePage(document, document.pages[0].id));
    expect(html).not.toMatch(/<script|onclick|<img src=x|<svg onload/);
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });
  it("follows the page's kind and settings, and the language", () => {
    const document = starter(), home = document.pages[0];
    home.kind = "LANDING";
    expect(draw(sitePage(document, home.id))).not.toContain("data-frame=\"header\"");
    home.kind = "PUBLIC"; home.hideFooter = true;
    expect(draw(sitePage(document, home.id))).not.toContain("data-frame=\"footer\"");
    expect(draw(sitePage(document, home.id, "staging"))).toContain("p-testbar");
    expect(draw(sitePage(document, home.id))).not.toContain("p-testbar");
    document.languages.others = ["ar"]; document.translations = { ar: { [`menu:${document.menus.header[0].id}.label`]: "الرئيسية" } };
    const arabic = draw(sitePage(document, home.id, "live", { language: "ar" }));
    expect(arabic).toContain("dir=\"rtl\""); expect(arabic).toContain("الرئيسية"); expect(arabic).toContain("<select");
    const signedOut = draw(sitePage(document, home.id)), signedIn = draw(sitePage(document, home.id, "live", { account: { id: "a", name: "A", email: null, phone: null, emailVerified: true, phoneVerified: false, kind: "PERSON", locale: null } }));
    expect(signedOut).toContain(">Contact<"); expect(signedIn).not.toContain(">Contact<");
  });
  it("marks blocks for the builder only, and what is in a shared part never", () => {
    const document = starter(), home = document.pages[0], view = { document, openIds: new Set<string>() };
    const html = draw(sitePage(document, home.id, "builder"), view);
    expect(html).toContain(`data-node="${home.sections[0].id}"`);
    expect(html).not.toContain(`data-node="${document.parts[0].node.id}"`);
    expect(draw(sitePage(document, home.id, "builder"), { ...view, partId: document.parts[0].id })).toContain(`data-node="${document.parts[0].node.id}"`);
    expect(draw(sitePage(document, home.id))).not.toContain("data-node");
  });
  it("brings a pop-up along that stands on another page", () => {
    const document = starter(), popup = makeNode({ type: "popup", props: { title: "Dates", size: "small" } });
    document.pages[2].sections.push({ ...makeNode("section"), children: [popup] });
    expect(draw(sitePage(document, document.pages[0].id))).not.toContain(`p-popup-${popup.id}`);
    document.pages[0].sections.push({ ...makeNode("section"), children: [makeNode({ type: "button", props: { text: "Dates", link: { to: "popup", nodeId: popup.id } } })] });
    expect(draw(sitePage(document, document.pages[0].id))).toContain(`id="p-popup-${popup.id}"`);
  });
});

describe("CSS of a page", () => {
  const css = (document: PortalDocument, nodes: PortalNode[]) => portalPageCss(document, nodes, (id) => `/assets/${id}`);
  it("puts columns under each other on a small screen, unless told otherwise", () => {
    const columns = makeNode("columns");
    expect(effectiveStyle(columns)?.phone?.columns).toBe(1);
    expect(effectiveStyle({ ...columns, style: { ...columns.style, phone: { columns: 2 } } })?.phone?.columns).toBe(2);
    expect(effectiveStyle({ ...columns, props: { stackOn: "never" } })?.phone).toBeUndefined();
    expect(effectiveStyle({ ...columns, props: { stackOn: "tablet" } })?.tablet?.columns).toBe(1);
    columns.children![0].style = { base: { span: 2 } };
    expect(css(starter(), [columns])).toContain(`(max-width:639px){.portal-root .pn-${columns.children![0].id}{grid-column:1/-1}}`);
  });
  it("adds uploaded fonts and own CSS, and can't leave its place", () => {
    const document = starter();
    document.theme = { ...document.theme, headingFont: "asset:font00001" };
    document.site.css = "h1{color:red} </style><script>alert(1)</script> .a{color:blue}";
    const out = css(document, document.pages[0].sections);
    expect(out).toContain("@font-face{font-family:\"pf-font00001\";src:url(\"/assets/font00001\")");
    expect(out).toContain(".portal-root h1{color:red}");
    expect(out).not.toContain("<");
  });
  it("has each icon once", () => expect(new Set(PORTAL_ICON_NAMES).size).toBe(PORTAL_ICON_NAMES.length));
});
