"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ExternalLink, Pencil } from "lucide-react";
import { Section } from "@/components/common/section";
import { Button } from "@/components/ui/button";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { PAGE_KINDS } from "@/lib/portals/document";
import type { PortalProblem } from "@/lib/portals/problems";
import { ProblemList } from "../builder/problems-panel";
import { LookPreview } from "../look-preview";
import { portalApi, type PortalAnswer, type PortalDomain } from "../portal-api";
import { versionWords } from "./portal-words";

/** The portal at a glance: the draft, what is on staging and live, and the way into the builder. */
export function DesignTab({ answer, onPreview }: { answer: PortalAnswer; onPreview: () => void }) {
    const { portal, can } = answer, [problems, setProblems] = useState<PortalProblem[] | null>(null), [domains, setDomains] = useState<PortalDomain[] | null>(null);
    useEffect(() => {
        let left = false;
        portalApi.problems(portal.id).then((loaded) => { if (!left) setProblems(loaded.problems); }).catch(() => undefined);
        portalApi.domains(portal.id).then((loaded) => { if (!left) setDomains(loaded.domains); }).catch(() => undefined);
        return () => { left = true; };
    }, [portal.id, portal.draftRevision]);
    const stops = useMemo(() => problems?.filter((problem) => problem.level === "stop") ?? [], [problems]);
    const place = (environment: PortalDomain["environment"]) => domains?.find((domain) => domain.environment === environment && domain.isMain && domain.status === "CONNECTED");
    const row = (title: string, version: PortalAnswer["portal"]["live"], environment: PortalDomain["environment"]) => {
        const domain = place(environment);
        return <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm"><span className="w-20 shrink-0 font-medium">{title}</span><span className="min-w-0 flex-1 text-muted-foreground">{versionWords(version)}{version ? `, ${formatWorkspaceDateTime(version.createdAt)}` : ""}</span>{domain && version ? <a href={`https://${domain.hostname}`} target="_blank" rel="noreferrer" className="inline-flex min-w-0 items-center gap-1 text-primary hover:underline"><span className="truncate">{domain.hostname}</span><ExternalLink className="size-3.5 shrink-0" aria-hidden /></a> : <span className="text-xs text-muted-foreground">{domain || !domains ? "" : "No connected address"}</span>}</div>;
    };
    return (
        <div>
            <Section layout="split" title="Pages" description="Pages, forms, theme, menus and translations are all in the builder. It needs a wider screen than a phone." actions={<div className="flex flex-wrap gap-2"><Button asChild><Link href={`/dashboard/portals/${portal.id}/design`}><Pencil />{can.build ? "Open the builder" : "Look at the pages"}</Link></Button>{can.build ? <Button type="button" variant="outline" onClick={onPreview}>Preview link</Button> : null}</div>}>
                <div className="flex flex-wrap items-start gap-4">
                    <LookPreview theme={portal.draft.theme} className="w-48 shrink-0 rounded-lg border" />
                    <ul className="min-w-60 flex-1 divide-y rounded-lg border bg-card">{portal.draft.pages.slice(0, 12).map((page) => <li key={page.id} className="flex items-baseline justify-between gap-3 px-3 py-1.5 text-sm"><span className="min-w-0 truncate">{page.title}</span><span className="shrink-0 text-xs text-muted-foreground">{PAGE_KINDS[page.kind]}</span></li>)}{portal.draft.pages.length > 12 ? <li className="px-3 py-1.5 text-xs text-muted-foreground">and {portal.draft.pages.length - 12} more</li> : null}</ul>
                </div>
            </Section>
            <Section layout="split" title="Where it is" description="You change the draft. Visitors see it only once it is live.">
                <div className="divide-y rounded-lg border bg-card">
                    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm"><span className="w-20 shrink-0 font-medium">Draft</span><span className="min-w-0 flex-1 text-muted-foreground">Last changed {formatWorkspaceDateTime(portal.draftUpdatedAt)}{portal.draftUpdatedBy ? ` by ${portal.draftUpdatedBy}` : ""}</span></div>
                    {row("Staging", portal.staging, "STAGING")}{row("Live", portal.live, "LIVE")}
                </div>
            </Section>
            {problems ? <Section layout="split" title="Before it goes live" description={stops.length ? "These have to be put right in the builder first." : "The draft was checked."}>{stops.length ? <div className="rounded-lg border bg-card px-3"><ProblemList problems={stops} document={portal.draft} /></div> : <p className="text-sm text-muted-foreground">Nothing stands in the way.{problems.length ? ` ${problems.length} ${problems.length === 1 ? "thing is" : "things are"} worth a look in the builder, under Check.` : ""}</p>}</Section> : null}
        </div>
    );
}
