import type { Metadata } from "next";
import { HoverLink } from "@/components/common/hover-link";
import { notFound } from "next/navigation";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { HelpBody } from "@/components/help/help-body";
import { HelpOnThisPage, HelpOnThisPageFolded } from "@/components/help/help-on-this-page";
import { HelpCrumbs } from "@/components/help/help-crumbs";
import { HelpPageTools } from "@/components/help/help-page-tools";
import { helpArticle, helpArticles, relatedArticles, sectionArticles } from "@/lib/help/content";
import { helpPartTitles } from "@/lib/help/parts";
import { helpSection } from "@/lib/help/sections";

export const dynamic = "force-static";
export const dynamicParams = false;
export const generateStaticParams = () => helpArticles().map(({ section, slug }) => ({ section, slug }));

const CARD = "block h-full rounded-lg border bg-card px-3.5 py-2.5 transition-colors hover:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

type Props = { params: Promise<{ section: string; slug: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { section, slug } = await params;
  const article = helpArticle(section, slug);
  return article ? { title: article.title, description: article.summary, alternates: { canonical: `/help/${article.path}` }, openGraph: { title: article.title, description: article.summary, type: "article" } } : {};
}

export default async function HelpArticlePage({ params }: Props) {
  const { section: sectionSlug, slug } = await params;
  const article = helpArticle(sectionSlug, slug);
  const section = helpSection(sectionSlug);
  if (!article || !section) notFound();
  const siblings = sectionArticles(section.slug);
  const at = siblings.findIndex((item) => item.slug === article.slug);
  const before = siblings[at - 1], after = siblings[at + 1];
  const related = relatedArticles(article);
  // A screen of one record ("/dashboard/leads/[id]") has no address of its own to open.
  const screen = article.screens.find((item) => item.startsWith("/dashboard") && !item.includes("[")) ?? null;
  const parts = helpPartTitles(article.blocks);
  return (
    <div className="mx-auto flex w-full max-w-5xl gap-10 px-4 py-6 md:px-8">
      <article className="min-w-0 max-w-3xl flex-1 space-y-4">
        <header className="space-y-2">
          <HelpCrumbs items={[{ title: "Help centre", href: "/help" }, { title: section.title, href: `/help/${section.slug}` }]} />
          <h1 className="text-2xl font-semibold tracking-tight">{article.title}</h1>
          <p className="text-base text-muted-foreground">{article.summary}</p>
          <p className="text-sm"><span className="font-medium">For:</span> {article.audience}</p>
          <HelpPageTools path={article.path} screen={screen} />
          {article.module ? <p className="rounded-lg border bg-muted px-3 py-2 text-sm">This is part of <strong className="font-semibold">{article.module}</strong>. If you can&apos;t find it, your workspace may not have it: ask your admin.</p> : null}
        </header>
        {parts.length > 2 ? <HelpOnThisPageFolded parts={parts} /> : null}
        <HelpBody blocks={article.blocks} />
        {related.length ? (
          <section aria-labelledby="related" className="space-y-2 pt-2">
            <h2 id="related" className="text-sm font-semibold">Related pages</h2>
            <ul className="grid gap-2 sm:grid-cols-2">
              {related.map((item) => <li key={item.path}><HoverLink href={`/help/${item.path}`} className={CARD}><span className="block text-sm font-medium">{item.title}</span><span className="mt-0.5 line-clamp-2 text-xs leading-5 text-muted-foreground">{item.summary}</span></HoverLink></li>)}
            </ul>
          </section>
        ) : null}
        <nav aria-label="More in this topic" className="grid gap-2 border-t pt-4 sm:grid-cols-2 print:hidden">
          {before ? <HoverLink href={`/help/${before.path}`} className={CARD}><span className="flex items-center gap-1 text-xs text-muted-foreground"><ArrowLeft aria-hidden className="size-3.5" />Previous</span><span className="mt-0.5 block text-sm font-medium">{before.title}</span></HoverLink> : null}
          {after ? <HoverLink href={`/help/${after.path}`} className={`${CARD} sm:col-start-2 sm:text-right`}><span className="flex items-center gap-1 text-xs text-muted-foreground sm:justify-end">Next<ArrowRight aria-hidden className="size-3.5" /></span><span className="mt-0.5 block text-sm font-medium">{after.title}</span></HoverLink> : null}
        </nav>
      </article>
      {parts.length > 1 ? <HelpOnThisPage parts={parts} /> : null}
    </div>
  );
}
