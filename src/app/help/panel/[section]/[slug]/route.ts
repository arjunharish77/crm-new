import { NextResponse } from "next/server";
import { helpArticle, helpArticles, helpPanelPage } from "@/lib/help/content";

// One help page for the CRM's own help panel, ready-made at build time like the page itself.
export const dynamic = "force-static";
export const dynamicParams = false;
export const generateStaticParams = () => helpArticles().map(({ section, slug }) => ({ section, slug }));

export async function GET(_request: Request, { params }: { params: Promise<{ section: string; slug: string }> }) {
  const { section, slug } = await params;
  const article = helpArticle(section, slug);
  return article ? NextResponse.json(helpPanelPage(article)) : NextResponse.json({ message: "Help page not found" }, { status: 404 });
}
