import { describe, expect, it } from "vitest";
import { cleanPortalHtml, portalHtmlAssets, portalPlainText, safePortalHref, safePortalStyle } from "@/lib/portals/html";

const text = (html: string) => cleanPortalHtml(html, "text");
const own = (html: string) => cleanPortalHtml(html, "html");

/** What came out, read strictly: only `<name attr="value">`, and which tags and attributes there are. */
function shape(html: string) {
  const tags: string[] = [], attributes: string[] = [], open: string[] = [];
  let rest = html;
  while (rest) {
    const cut = rest.indexOf("<");
    if (cut === -1) { expect(rest).not.toMatch(/>/); break; }
    expect(rest.slice(0, cut)).not.toMatch(/>/);
    rest = rest.slice(cut);
    const tag = /^<(\/?)([a-z][a-z0-9]*)((?: [a-z-]+="[^"<>]*")*)>/.exec(rest);
    expect(tag, `not a clean tag: ${rest.slice(0, 80)}`).not.toBeNull();
    if (!tag) break;
    if (tag[1]) expect(open.pop()).toBe(tag[2]);
    else { tags.push(tag[2]); if (!["br", "hr", "img"].includes(tag[2])) open.push(tag[2]); }
    for (const attribute of tag[3].matchAll(/ ([a-z-]+)="([^"]*)"/g)) attributes.push(`${tag[2]}.${attribute[1]}=${attribute[2]}`);
    rest = rest.slice(tag[0].length);
  }
  expect(open).toEqual([]);
  return { tags, attributes };
}

const HOSTILE = [
  "<script>alert(1)</script>", "<ScRiPt src=//evil.example/x.js></sCrIpT >ok", "<script>alert(1)", "<scr<script>ipt>alert(1)</scr</script>ipt>", "<<script>alert(1)//<</script>",
  "<img src=x onerror=alert(1)>", "<img/src=\"x\"/onerror=alert(1)>", "<img src=\"asset:abcdefgh1234\" onerror=\"alert(1)\">", "<img src='asset:abcdefgh1234\" onload=\"alert(1)'>", "<img src=\"https://evil.example/track.gif\">",
  "<a href=\"javascript:alert(1)\">x</a>", "<a href=\"  JaVaScRiPt:alert(1)\">x</a>", "<a href=\"java\nscript:alert(1)\">x</a>", "<a href=\"&#106;avascript:alert(1)\">x</a>", "<a href=\"&#x6A&#x61&#x76&#x61&#x73&#x63&#x72&#x69&#x70&#x74&#x3A;alert(1)\">x</a>",
  "<a href=\"javascript&colon;alert(1)\">x</a>", "<a href=\"java&Tab;script:alert(1)\">x</a>", "<a href=\"\u0001javascript:alert(1)\">x</a>", "<a href=\"data:text/html,<script>alert(1)</script>\">x</a>", "<a href=\"vbscript:msgbox(1)\">x</a>", "<a href=//evil.example>x</a>", "<a href=\"/\\evil.example\">x</a>", "<a href=\"\\\\evil.example\">x</a>",
  "<a href='x' onclick='alert(1)'>x</a>", "<a href=x onclick=alert(1)//>x</a>", "<a href=\"x\"onmouseover=\"alert(1)\">x</a>", "<p title='\"><script>alert(1)</script>'>x</p>", "<p style=\"background:url(javascript:alert(1))\">x</p>",
  "<iframe src=\"https://evil.example\"></iframe>", "<iframe srcdoc=\"<script>alert(1)</script>\">", "<object data=x></object><embed src=x>", "<form action=\"https://evil.example\"><input name=password><button>Sign in</button></form>",
  "<svg onload=alert(1)>", "<svg><script>alert(1)</script></svg>", "<svg><style><img src=x onerror=alert(1)></style></svg>", "<math><mtext><table><mglyph><style><!--</style><img title=\"--&gt;&lt;img src=1 onerror=alert(1)&gt;\">", "<math href=\"javascript:alert(1)\">x</math>",
  "<style>body{display:none}</style>", "<link rel=stylesheet href=//evil.example>", "<meta http-equiv=refresh content=\"0;url=//evil.example\">", "<base href=//evil.example>", "<template><script>alert(1)</script></template>", "<noscript><p title=\"</noscript><img src=x onerror=alert(1)>\">",
  "<textarea><script>alert(1)</script></textarea>", "<title><img src=x onerror=alert(1)></title>", "<xmp><script>alert(1)</script></xmp>", "<plaintext><script>alert(1)", "<select><script>alert(1)</script></select>", "<dialog open>x</dialog>",
  "<!--><script>alert(1)</script>-->", "<!-- x --!><script>alert(1)</script>", "<![CDATA[<script>alert(1)</script>]]>", "<?xml version=1?><script>alert(1)</script>", "<p>a</p", "<a href=\"x", "<a href='x\"", "<", "</", "</>", "<>", "< script>alert(1)</script>", "<p/onclick=alert(1)>x", "<p =onclick=alert(1)>x", "<p \"onclick=alert(1)>x",
  "</div></section></main><h1>outside</h1>", "<div style=\"position:fixed;inset:0;z-index:9999\">over</div>", "<div class=\"fixed inset-0 z-50 absolute -mt-40 pn-abc portal-root\">over</div>", "<div id=\"location\" name=\"cookie\">x</div>",
  "\u0000<\u0000script>alert(1)</script>", "<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>", "<p>&amp;lt;script&gt;</p>", "<x-custom onfoo=1>x</x-custom>", "<a href=\"https://user:pass@evil.example\">x</a>", "<a href=\"https://evil.example\" target=\"parent\">x</a>",
];

describe("cleaning formatted text and own HTML", () => {
  it("lets nothing dangerous through, whatever it is given", () => {
    const allowed = { text: new Set(["p", "h2", "h3", "h4", "strong", "em", "u", "s", "a", "ul", "ol", "li", "br", "blockquote"]), html: null as Set<string> | null };
    for (const kind of ["text", "html"] as const) for (const evil of [...HOSTILE, ...HOSTILE.map((entry) => `<p>before ${entry} after</p>`), HOSTILE.join("")]) {
      const out = cleanPortalHtml(evil, kind), { tags, attributes } = shape(out);
      for (const tag of tags) { expect(tag, evil).not.toMatch(/^(?:script|style|iframe|object|embed|form|input|button|svg|math|link|meta|base|template|textarea|dialog)$/); if (allowed[kind]) expect(allowed[kind]!.has(tag), `${tag} from ${evil}`).toBe(true); }
      for (const attribute of attributes) {
        expect(attribute, evil).not.toMatch(/^\w+\.(?:on|id=|name=|src=(?!asset:)|srcset|formaction|action|xlink)/);
        const href = /^a\.href=(.*)$/.exec(attribute)?.[1];
        if (href) expect(href, evil).toMatch(/^(?:https?:\/\/(?!user)|mailto:|tel:|x$|\/(?![/\\])|#)/);
        expect(attribute, evil).not.toMatch(/url\(|position|z-index|expression/i);
      }
      expect(cleanPortalHtml(out, kind), `cleaned twice: ${evil}`).toBe(out);
    }
  });
  it("keeps ordinary writing as it is", () => {
    const written = "<h2>Title</h2><p>One <strong>two</strong> <em>three</em> <u>four</u> <s>five</s><br>six &amp; seven</p><ul><li><p>a</p></li><li>b</li></ul><blockquote><p>q</p></blockquote>";
    expect(text(written)).toBe(written);
    expect(text("<h1>Big</h1><b>x</b><i>y</i><div>z</div><span>w</span>")).toBe("<h2>Big</h2><strong>x</strong><em>y</em><p>z</p>w");
    expect(text("<p>5 < 6 & 7 > 2</p>")).toBe("<p>5 &lt; 6 &amp; 7 &gt; 2</p>");
    expect(text("<p>हिन्दी العربية &nbsp;</p>")).toBe("<p>हिन्दी العربية &nbsp;</p>");
    expect(own("<table class=\"fees\"><tr><th scope=\"col\">A<td colspan=2>1<tr><td>2</table>")).toBe("<table class=\"fees\"><tr><th scope=\"col\">A</th><td colspan=\"2\">1</td></tr><tr><td>2</td></tr></table>");
    expect(own("<ul><li>a<ul><li>b</ul><li>c</ul>")).toBe("<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>");
    expect(own("<p>one<p>two<div>three</div>")).toBe("<p>one</p><p>two</p><div>three</div>");
  });
  it("writes links safely", () => {
    expect(text("<a href='https://example.com/a?b=1&amp;c=2' target=_blank>x</a>")).toBe("<a href=\"https://example.com/a?b=1&amp;c=2\" target=\"_blank\" rel=\"noopener noreferrer\">x</a>");
    for (const fine of ["https://example.com", "http://example.com/x#y", "mailto:a@example.com", "tel:+91 98765 43210", "/about", "about-us", "#contact", "?a=1", "/a/b?c=d&e=f"]) expect(safePortalHref(fine), fine).toBe(fine);
    for (const bad of ["", "javascript:alert(1)", "//evil.example", "\\\\evil.example", "/\\evil.example", "https://", "https:evil.example", "https://a@b.example", "file:///etc/passwd", "blob:x", "a:b", "x\" onclick=\"y"]) expect(safePortalHref(bad), bad).toBeNull();
    expect(text("<a href=\"https://a.example\">one <a href=\"https://b.example\">two</a></a>")).toBe("<a href=\"https://a.example\" rel=\"noopener noreferrer\">one </a><a href=\"https://b.example\" rel=\"noopener noreferrer\">two</a>");
  });
  it("keeps harmless looks only", () => {
    expect(safePortalStyle("color: red; background: linear-gradient(90deg, #fff, rgba(0,0,0,.2)); padding: 1em 2px")).toBe("color:red;background:linear-gradient(90deg, #fff, rgba(0,0,0,.2));padding:1em 2px");
    for (const bad of ["background:url(x)", "background:u\\72l(x)", "background:image-set('x' 1x)", "position:fixed", "position:absolute", "behavior:url(x)", "width:expression(alert(1))", "color:red}body{display:none", "content:'x'", "color:red/*", "width:env(x)", "background:-webkit-image-set(x)", "margin:0 !important", "font-size:calc(1px", "color:'red", "color:<b>"]) expect(safePortalStyle(bad), bad).toBe("");
    expect(own("<p style=\"color:red;position:fixed\" class=\"card fixed\">x</p>")).toBe("<p class=\"card\" style=\"color:red\">x</p>");
    expect(text("<p style=\"color:red\" class=\"card\">x</p>")).toBe("<p>x</p>");
  });
  it("only shows the portal's own pictures", () => {
    const cleaned = own("<img src=\"asset:abcdefgh1234\" alt=\"A &quot;b&quot;\" width=\"200\">");
    expect(cleaned).toBe("<img src=\"asset:abcdefgh1234\" alt=\"A &quot;b&quot;\" loading=\"lazy\" width=\"200\">");
    expect(portalHtmlAssets(cleaned, (id) => `/assets/${id}`)).toContain("<img src=\"/assets/abcdefgh1234\"");
    expect(portalPlainText("<p>One &amp; <b>two</b></p><p>three</p>")).toBe("One & two three");
  });
  it("stays quick and shallow with very long or very deep input", () => {
    const started = Date.now();
    for (const long of ["<div>".repeat(20000), "<".repeat(60000), "<a href=\"".repeat(6000), "<!--".repeat(15000), "<p title='".repeat(6000), "&#x".repeat(20000), "<script>".repeat(7500), "<li>".repeat(15000), "</p>".repeat(15000), "<p ".repeat(20000), "a".repeat(200000)]) {
      const out = own(long);
      let depth = 0, most = 0;
      for (const tag of out.matchAll(/<(\/?)[a-z]/g)) { depth += tag[1] ? -1 : 1; most = Math.max(most, depth); }
      expect(most).toBeLessThanOrEqual(60);
    }
    expect(Date.now() - started).toBeLessThan(3000);
  });
});
