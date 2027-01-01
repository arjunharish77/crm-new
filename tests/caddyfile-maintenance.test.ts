import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Phase B B2-4 (OPS-5, OPS-12 part): body-size limit and maintenance page, in the CRM site only.
// Text-level checks; `caddy validate` (Docker) is the operator's check before the Caddy redeploy.
const caddy = readFileSync("deploy/vps/caddy/Caddyfile", "utf8");
const crmStart = caddy.indexOf("(crm_host) {");
const websiteStart = caddy.indexOf("www.{$UNNATIVIDYA_DOMAIN}");
const crmSite = caddy.slice(crmStart, caddy.indexOf("# Explicit platform hosts"));
const websiteSites = caddy.slice(websiteStart);

function balanced(text: string) {
  // Placeholders like {$APP_DOMAIN} and CSS rules in the heredoc are balanced on their own lines.
  let depth = 0;
  for (const char of text.replace(/\{\$[A-Z_]+\}/g, "")) {
    if (char === "{") depth += 1;
    if (char === "}") depth -= 1;
    if (depth < 0) return false;
  }
  return depth === 0;
}

describe("Caddyfile: maintenance page and body limit (B2-4)", () => {
  it("keeps the braces balanced", () => {
    expect(crmStart).toBeGreaterThan(-1);
    expect(websiteStart).toBeGreaterThan(crmStart);
    expect(balanced(caddy)).toBe(true);
  });

  // Which addresses are uploads: tests/caddy-upload-paths.test.ts.
  it("caps request bodies at 1 MB in the CRM site, and at 30 MB where files are sent", () => {
    expect(crmSite.match(/\n\trequest_body [^\n]*\{\n\t\tmax_size \S+\n\t\}\n/g)).toEqual([
      "\n\trequest_body @uploads {\n\t\tmax_size 30MB\n\t}\n",
      "\n\trequest_body @notUploads {\n\t\tmax_size 1MB\n\t}\n",
    ]);
  });

  it("answers Caddy's own 502/503/504 with a 503 maintenance response and Retry-After", () => {
    const block = crmSite.slice(crmSite.indexOf("handle_errors 502 503 504 {"));
    expect(block).toContain("header Retry-After 120");
    expect(block).toContain("header Cache-Control no-store");
    expect(block).toMatch(/@api path \/api\/\*\n\t\thandle @api \{\n\t\t\theader Content-Type application\/json\n\t\t\trespond `\{"error":"MAINTENANCE"\}` 503\n/);
    expect(block).toContain("<title>Down for maintenance</title>");
    expect(block).toMatch(/\n\t\t\t\tHTML 503\n/);
    // Unbranded and self-contained: no product name, no external resources, no scripts.
    expect(block).not.toMatch(/unnatify|unnati vidya|<script|https?:\/\//i);
  });

  it("lets the app's own page policies count: a portal's pages send others than the CRM's", () => {
    expect(crmSite).toMatch(/\n\theader @crmPages \?Permissions-Policy /);
    expect(crmSite).toMatch(/\n\theader @appPages \{\n\t\t\?X-Frame-Options "DENY"\n\t\t\?Content-Security-Policy "/);
  });

  it("handles only proxy errors, so an oversized body keeps its 413", () => {
    expect(crmSite).toMatch(/\n\thandle_errors 502 503 504 \{\n/);
    expect(crmSite).not.toMatch(/handle_errors[^\n{]*413/);
  });

  it("keeps the heredoc lines indented at least as far as its closing marker", () => {
    const heredoc = crmSite.slice(crmSite.indexOf("respond <<HTML\n") + "respond <<HTML\n".length, crmSite.indexOf("\t\t\t\tHTML 503"));
    for (const line of heredoc.split("\n").filter(Boolean)) expect(line.startsWith("\t\t\t\t")).toBe(true);
  });

  it("puts the error handler after the proxy and leaves the website sites untouched", () => {
    expect(crmSite.indexOf("handle_errors")).toBeGreaterThan(crmSite.indexOf("reverse_proxy web:3000"));
    expect(websiteSites).not.toMatch(/handle_errors|MAINTENANCE/);
    expect(caddy.match(/^\s*handle_errors /gm)).toHaveLength(1);
  });
});
