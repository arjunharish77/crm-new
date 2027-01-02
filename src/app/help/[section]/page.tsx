import type { Metadata } from "next";
import { HoverLink } from "@/components/common/hover-link";
import { notFound } from "next/navigation";
import { ChevronRight } from "lucide-react";
import { HelpCrumbs } from "@/components/help/help-crumbs";
import { HelpSectionIcon } from "@/components/help/section-icon";
import { sectionArticles, sectionGroups } from "@/lib/help/content";
import { headingId } from "@/lib/help/parse";
import { HELP_SECTIONS, helpSection } from "@/lib/help/sections";

export const dynamic = "force-static";
export const dynamicParams = false;
export const generateStaticParams = () => HELP_SECTIONS.filter((section) => sectionArticles(section.slug).length).map((section) => ({ section: section.slug }));

type Props = { params: Promise<{ section: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const section = helpSection((await params).section);
  return section ? { title: section.title, description: section.summary, alternates: { canonical: `/help/${section.slug}` }, openGraph: { title: section.title, description: section.summary, type: "website" } } : {};
}

export default async function HelpSectionPage({ params }: Props) {
  const section = helpSection((await params).section);
  if (!section) notFound();
  const groups = sectionGroups(section.slug);
  return (
    <div className="mx-auto w-full max-w-5xl space-y-4 px-4 py-6 md:px-8">
      <div className="space-y-2">
        <HelpCrumbs items={[{ title: "Help centre", href: "/help" }]} />
        <h1 className="flex items-center gap-2.5 text-2xl font-semibold tracking-tight"><HelpSectionIcon section={section.slug} className="size-6 shrink-0 text-primary" />{section.title}</h1>
        <p className="text-sm text-muted-foreground">{section.summary}</p>
        {groups.length > 4 ? (
          <nav aria-label="Parts of this topic" className="flex flex-wrap gap-2 pt-1">
            {groups.map((group) => <a key={group.title} href={`#${headingId(group.title!)}`} className="inline-flex min-h-8 items-center rounded-full border bg-card px-3 text-sm text-muted-foreground hover:border-primary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-10">{group.title}</a>)}
          </nav>
        ) : null}
      </div>
      {groups.map((group) => (
        <section key={group.title ?? "all"} aria-labelledby={group.title ? headingId(group.title) : undefined} aria-label={group.title ? undefined : section.title} className="rounded-xl border bg-card">
          {group.title ? (
            <div className="flex items-center gap-2.5 border-b px-4 py-2.5">
              <h2 id={headingId(group.title)} className="min-w-0 flex-1 scroll-mt-20 text-base font-semibold">{group.title}</h2>
              <span className="shrink-0 text-xs text-muted-foreground">{group.articles.length === 1 ? "1 page" : `${group.articles.length} pages`}</span>
            </div>
          ) : null}
          <ul className="grid gap-x-2 p-1.5 md:grid-cols-2">
            {group.articles.map((article) => (
              <li key={article.path}>
                <HoverLink href={`/help/${article.path}`} className="group/page flex h-full items-start gap-2 rounded-lg px-2.5 py-2 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  <span className="min-w-0 flex-1"><span className="block text-sm font-medium">{article.title}</span><span className="mt-0.5 block text-sm text-muted-foreground">{article.summary}</span></span>
                  <ChevronRight aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground group-hover/page:text-foreground" />
                </HoverLink>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
