import { decodeEntities, getAttribute, scanHtml } from "@/lib/communication-html/html-scan";
import type { BlockDocument, LeafBlock, Block } from "@/lib/communication-templates/block-document";

// Communications P3 WP-3C (P3_PLAN §6.7 "Accessibility and deliverability checks"): checks on one
// rendered email. Pure and client-safe.
//
//   IMAGE_ALT_MISSING    error    an <img> with no alt attribute (alt="" marks a decorative image)
//   HEADING_ORDER        warning  the first heading is not level 1, or a level is skipped (h1 -> h3)
//   CONTRAST_LOW         warning  text/background colour pairs from the design below WCAG AA 4.5:1
//   HTML_SIZE_LARGE      warning  more than 100 KB of HTML (Gmail clips messages near 102 KB)
//   LINK_TEXT_MISSING    warning  a link with no text and no image alt (screen readers say "link")
//   LINK_COUNT_HIGH      warning  more than 50 links (spam filters and readers both dislike it)
//   LANG_MISSING         warning  no <html lang> (the renderer always writes one)
// Errors refuse a save; warnings are shown in the builder and stored nowhere.

export const GMAIL_CLIP_WARNING_BYTES = 100 * 1024;
export const LINK_COUNT_WARNING = 50;
export const MIN_CONTRAST_RATIO = 4.5;

export type EmailCheckIssue = { code: string; severity: "error" | "warning"; location: string; message: string };
export type EmailCheckStats = { htmlBytes: number; textBytes: number | null; linkCount: number; imageCount: number; headingCount: number };
export type EmailChecks = { issues: EmailCheckIssue[]; stats: EmailCheckStats };

function luminance(hex: string): number {
  const value = hex.replace("#", "");
  const channels = [0, 2, 4].map((at) => parseInt(value.slice(at, at + 2), 16) / 255);
  const [r, g, b] = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio of two #rrggbb colours (1..21). */
export function contrastRatio(foreground: string, background: string): number {
  if (!/^#[0-9a-fA-F]{6}$/.test(foreground) || !/^#[0-9a-fA-F]{6}$/.test(background)) return 21;
  const [a, b] = [luminance(foreground), luminance(background)].sort((x, y) => y - x);
  return Math.round(((a + 0.05) / (b + 0.05)) * 100) / 100;
}

function contrastIssues(doc: BlockDocument): EmailCheckIssue[] {
  const issues: EmailCheckIssue[] = [];
  const settings = doc.settings;
  const pair = (foreground: string, background: string, location: string, what: string) => {
    const ratio = contrastRatio(foreground, background);
    if (ratio < MIN_CONTRAST_RATIO) {
      issues.push({ code: "CONTRAST_LOW", severity: "warning", location, message: `${what} has a contrast of ${ratio.toFixed(2)}:1 (aim for at least 4.5:1).` });
    }
  };
  pair(settings.textColor, settings.contentBackgroundColor, "settings.textColor", "Text on the content background");
  pair(settings.linkColor, settings.contentBackgroundColor, "settings.linkColor", "Links on the content background");
  const visit = (block: Block | LeafBlock, location: string) => {
    if (block.type === "button") pair(block.textColor, block.backgroundColor, location, `The button "${block.label.slice(0, 40)}"`);
    if (block.type === "columns") block.columns.forEach((col, c) => col.blocks.forEach((leaf, l) => visit(leaf, `${location}.columns.${c}.blocks.${l}`)));
  };
  doc.blocks.forEach((block, index) => visit(block, `blocks.${index}`));
  return issues;
}

/**
 * Checks one rendered email (the full HTML document). `doc` adds the colour checks of a block
 * template; `text` adds the text part's size to the stats.
 */
export function checkEmail(html: string, options: { doc?: BlockDocument | null; text?: string | null } = {}): EmailChecks {
  const issues: EmailCheckIssue[] = [];
  const tokens = scanHtml(String(html ?? ""));
  let linkCount = 0;
  let imageCount = 0;
  let headingCount = 0;
  let previousLevel = 0;
  let hasLang = false;
  const openLinks: Array<{ index: number; text: string; alt: string }> = [];
  tokens.forEach((token, index) => {
    if (token.type === "text" && openLinks.length) openLinks[openLinks.length - 1].text += decodeEntities(token.raw);
    if (token.type === "close" && token.name === "a") {
      const link = openLinks.pop();
      if (link && !link.text.trim() && !link.alt.trim()) {
        issues.push({ code: "LINK_TEXT_MISSING", severity: "warning", location: `a[${link.index}]`, message: "A link has no text or image description." });
      }
    }
    if (token.type !== "open") return;
    if (token.name === "html" && (getAttribute(token, "lang")?.value ?? "").trim()) hasLang = true;
    if (token.name === "a" && getAttribute(token, "href")) {
      linkCount += 1;
      openLinks.push({ index: linkCount, text: "", alt: "" });
    }
    if (token.name === "img") {
      imageCount += 1;
      const alt = getAttribute(token, "alt");
      if (!alt || alt.value === null) {
        issues.push({ code: "IMAGE_ALT_MISSING", severity: "error", location: `img[${imageCount}]`, message: "Every image needs a description (alt text), or alt=\"\" if it is only decoration." });
      }
      if (openLinks.length && alt?.value) openLinks[openLinks.length - 1].alt += decodeEntities(alt.value);
    }
    const heading = token.name.match(/^h([1-6])$/);
    if (heading) {
      const level = Number(heading[1]);
      headingCount += 1;
      if (previousLevel === 0 && level !== 1) {
        issues.push({ code: "HEADING_ORDER", severity: "warning", location: `h${level}[${headingCount}]`, message: `The first heading is level ${level}; start with a level 1 heading.` });
      } else if (previousLevel !== 0 && level > previousLevel + 1) {
        issues.push({ code: "HEADING_ORDER", severity: "warning", location: `h${level}[${headingCount}]`, message: `A level ${level} heading follows a level ${previousLevel} heading; don't skip levels.` });
      }
      previousLevel = level;
    }
  });
  const htmlBytes = new TextEncoder().encode(String(html ?? "")).length;
  if (htmlBytes > GMAIL_CLIP_WARNING_BYTES) {
    issues.push({ code: "HTML_SIZE_LARGE", severity: "warning", location: "html", message: `The email is ${Math.ceil(htmlBytes / 1024)} KB. Gmail cuts off messages over about 102 KB.` });
  }
  if (linkCount > LINK_COUNT_WARNING) {
    issues.push({ code: "LINK_COUNT_HIGH", severity: "warning", location: "html", message: `The email has ${linkCount} links. Fewer links read better and look less like spam.` });
  }
  if (!hasLang && /<html[\s>]/i.test(String(html ?? ""))) issues.push({ code: "LANG_MISSING", severity: "warning", location: "html", message: "The email doesn't say which language it is in." });
  if (options.doc) issues.push(...contrastIssues(options.doc));
  return {
    issues,
    stats: {
      htmlBytes,
      textBytes: options.text === undefined || options.text === null ? null : new TextEncoder().encode(options.text).length,
      linkCount,
      imageCount,
      headingCount,
    },
  };
}
