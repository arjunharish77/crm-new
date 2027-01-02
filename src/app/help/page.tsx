import type { Metadata } from "next";
import { HoverLink } from "@/components/common/hover-link";
import { Sparkles } from "lucide-react";
import { HelpForScreen } from "@/components/help/help-for-screen";
import { HelpRoles } from "@/components/help/help-roles";
import { HelpSearch } from "@/components/help/help-search";
import { HelpSectionIcon } from "@/components/help/section-icon";
import { helpArticles, sectionArticles } from "@/lib/help/content";
import { HELP_POPULAR, HELP_ROLES } from "@/lib/help/home";
import { HELP_SECTIONS } from "@/lib/help/sections";

export const dynamic = "force-static";
export const metadata: Metadata = { title: { absolute: "Help centre" }, alternates: { canonical: "/help" } };

const page = (address: string) => {
  const found = helpArticles().find((article) => article.path === address);
  if (!found) throw new Error(`The help centre's first page names "${address}", which doesn't exist (src/lib/help/home.ts)`);
  return { path: found.path, title: found.title, summary: found.summary };
};

export default function HelpHome() {
  return (
    <div className="mx-auto w-full max-w-6xl space-y-8 px-4 pb-12 md:px-8">
      <div className="mx-auto max-w-2xl space-y-4 pt-8 text-center md:pt-12">
        <div className="space-y-1.5">
          <h1 className="text-2xl font-semibold tracking-tight md:text-3xl">How can we help?</h1>
          <p className="text-sm text-muted-foreground">Every part of the CRM, step by step, with pictures.</p>
        </div>
        <div className="text-left"><HelpSearch large /></div>
        <ul aria-label="Often asked" className="flex flex-wrap justify-center gap-2">
          {HELP_POPULAR.map((item) => <li key={item.text}><HoverLink href={`/help/${page(item.to).path}`} className="inline-flex min-h-8 items-center rounded-full border bg-card px-3 text-sm text-muted-foreground transition-colors hover:border-primary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-10">{item.text}</HoverLink></li>)}
        </ul>
      </div>
      <HelpForScreen />
      <HelpRoles roles={HELP_ROLES.map((role) => ({ key: role.key, title: role.title, guide: page(role.guide), pages: role.pages.map(page) }))} />
      <section aria-labelledby="topics" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="topics" className="text-base font-semibold">All topics</h2>
          <HoverLink href={`/help/${page("start/whats-new").path}`} className="inline-flex min-h-8 items-center gap-1.5 text-sm text-primary underline-offset-4 hover:underline"><Sparkles aria-hidden className="size-4" />What&apos;s new in the CRM</HoverLink>
        </div>
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {HELP_SECTIONS.map((section) => {
            const articles = sectionArticles(section.slug);
            if (!articles.length) return null;
            return (
              <li key={section.slug} className="relative rounded-xl border bg-card p-4 transition-colors hover:border-primary">
                <h3 className="flex items-center gap-2.5 text-sm font-semibold">
                  <HelpSectionIcon section={section.slug} className="size-5 shrink-0 text-primary" />
                  {/* The whole card opens the topic; the pages in it keep links of their own. */}
                  <HoverLink href={`/help/${section.slug}`} className="after:absolute after:inset-0 after:rounded-xl focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-ring">{section.title}</HoverLink>
                  <span className="ml-auto text-xs font-normal text-muted-foreground">{articles.length === 1 ? "1 page" : `${articles.length} pages`}</span>
                </h3>
                <p className="mt-1.5 text-sm text-muted-foreground">{section.summary}</p>
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}
