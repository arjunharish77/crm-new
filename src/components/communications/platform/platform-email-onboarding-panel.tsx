"use client";

import { useCallback, useEffect, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { apiFetch } from "@/lib/api";
import { Section } from "@/components/common/section";
import { StatusBadge } from "@/components/common/status-badge";
import { ErrorState } from "@/components/common/error-state";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { WorkspaceFilterBar, filterWorkspaceRows, type WorkspaceFilterMode } from "@/components/communications/shared/workspace-filter";

// PA-08 (Piece 3 UI audit, 21 Dec 2026): onboarding one workspace for email took four Super Admin pages
// (features → email domains → credits and price → route). This panel shows the four steps per
// workspace with their state and a link to the page that sets each one. Read only: it reads the same
// four Super Admin APIs those pages use and changes nothing.

const BASE = "/platform-admin/communications";
type StepState = "done" | "partial" | "todo";
export type OnboardingStep = { key: "features" | "domains" | "credits" | "route"; label: string; state: StepState; detail: string; href: string };
export type OnboardingRow = { tenantId: string; tenantName: string; steps: OnboardingStep[]; done: number };

type Gates = { tenants: Array<{ tenantId: string; tenantName: string; features: Record<string, { state?: string } | undefined> }> };
type Domains = { tenants: Array<{ tenantId: string; tenantName: string; enabled: boolean; domainLimit: number; domainCount: number }>; domains: Array<{ tenantId: string; state: string }> };
type Credits = { tenants: Array<{ tenantId: string; tenantName: string; configured: boolean }>; prices: Array<{ tenantId: string | null }> };
type Routes = { tenants: Array<{ tenantId: string; tenantName: string; state: string; canaryPercent: number }> };

/** The four steps for each workspace. Pure, for tests. */
export function onboardingRows(gates: Gates, domains: Domains, credits: Credits, routes: Routes): OnboardingRow[] {
  const names = new Map<string, string>();
  for (const list of [gates.tenants, domains.tenants, credits.tenants, routes.tenants]) for (const t of list) if (!names.has(t.tenantId)) names.set(t.tenantId, t.tenantName);
  const defaultPrice = credits.prices.some((price) => price.tenantId === null);
  return [...names.entries()].map(([tenantId, tenantName]) => {
    const emailState = gates.tenants.find((t) => t.tenantId === tenantId)?.features.COMMUNICATIONS_EMAIL?.state ?? "OFF";
    const domainSettings = domains.tenants.find((t) => t.tenantId === tenantId);
    const verified = domains.domains.filter((d) => d.tenantId === tenantId && d.state === "VERIFIED").length;
    const credit = credits.tenants.find((t) => t.tenantId === tenantId);
    const priced = defaultPrice || credits.prices.some((price) => price.tenantId === tenantId);
    const route = routes.tenants.find((t) => t.tenantId === tenantId);
    const steps: OnboardingStep[] = [
      { key: "features", label: "Email feature", href: `${BASE}/controls`,
        state: emailState === "ON" || emailState === "TRIAL" ? "done" : "todo",
        detail: emailState === "ON" ? "On" : emailState === "TRIAL" ? "Trial" : emailState === "TRIAL_EXPIRED" ? "Trial ended" : emailState === "SUSPENDED" ? "Suspended" : "Off" },
      { key: "domains", label: "Email domains", href: `${BASE}/email-domains`,
        state: domainSettings?.enabled && verified ? "done" : domainSettings?.enabled ? "partial" : "todo",
        detail: !domainSettings?.enabled ? "Off" : verified ? `${verified} verified` : `On, no verified domain (${domainSettings.domainCount} of ${domainSettings.domainLimit} added)` },
      { key: "credits", label: "Credits and price", href: `${BASE}/credits`,
        state: credit?.configured && priced ? "done" : credit?.configured || priced ? "partial" : "todo",
        detail: credit?.configured ? (priced ? "Set up" : "No price") : "Not set up" },
      { key: "route", label: "Route", href: `${BASE}/email-routing`,
        state: route && (route.state === "SES" || route.state === "BLOCKED") ? "done" : route?.state === "SES_CANARY" ? "partial" : "todo",
        detail: !route ? "Legacy connector" : route.state === "SES" ? "Unnatify email" : route.state === "BLOCKED" ? "Unnatify email (legacy retired)" : route.state === "SES_CANARY" ? `Trial (${route.canaryPercent}%)` : "Legacy connector" },
    ];
    return { tenantId, tenantName, steps, done: steps.filter((step) => step.state === "done").length };
  }).sort((a, b) => a.tenantName.localeCompare(b.tenantName));
}

const TONE: Record<StepState, "success" | "warning" | "neutral"> = { done: "success", partial: "warning", todo: "neutral" };

export function EmailOnboardingPanel() {
  const [rows, setRows] = useState<OnboardingRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [search, setSearch] = useState("");
  const [mode, setMode] = useState<WorkspaceFilterMode>("all");
  const load = useCallback(async () => {
    setFailed(false);
    try {
      const [gates, domains, credits, routes] = await Promise.all([
        apiFetch<Gates>(`${BASE}/gates`), apiFetch<Domains>(`${BASE}/domains`), apiFetch<Credits>(`${BASE}/credits`), apiFetch<Routes>(`${BASE}/email-routing`),
      ]);
      setRows(onboardingRows(gates, domains, credits, routes));
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  return (
    <Section title="Email onboarding" description="The four steps that put a workspace on Unnatify email, in order: switch the email feature on, verify a domain, set up credits and a price, then move its route. Each step links to its page.">
      {failed ? <ErrorState variant="inline" title="Couldn't load the onboarding steps" onRetry={load} />
        : !rows ? <FormSkeleton rows={3} />
          : (
            <div className="min-w-0 space-y-3">
              <WorkspaceFilterBar id="onboarding" search={search} onSearch={setSearch} mode={mode} onMode={setMode} enabledLabel="Fully onboarded" problemsLabel="Steps left" shown={filterWorkspaceRows(rows, search, mode, { enabled: (row) => row.done === 4, problems: (row) => row.done < 4 }).length} total={rows.length} />
              <div className="overflow-x-auto">
                <Table exportName="Email setup by workspace" data-phone-cards>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Workspace</TableHead>
                      <TableHead>1. Email feature</TableHead>
                      <TableHead>2. Email domains</TableHead>
                      <TableHead>3. Credits and price</TableHead>
                      <TableHead>4. Route</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filterWorkspaceRows(rows, search, mode, { enabled: (row) => row.done === 4, problems: (row) => row.done < 4 }).map((row) => (
                      <TableRow key={row.tenantId} data-onboarding-row={row.tenantId}>
                        <TableCell className="min-w-0 break-words font-medium">{row.tenantName}<span className="block text-xs font-normal text-muted-foreground">{row.done} of 4 done</span></TableCell>
                        {row.steps.map((step) => (
                          <TableCell key={step.key}>
                            <HoverLink href={step.href} className="inline-flex flex-col gap-0.5 rounded-md hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={`${step.label} for ${row.tenantName}: ${step.detail}. Open the page`}>
                              <StatusBadge tone={TONE[step.state]} label={step.state === "done" ? "Done" : step.state === "partial" ? "In progress" : "To do"} />
                              <span className="text-xs text-muted-foreground">{step.detail}</span>
                            </HoverLink>
                          </TableCell>
                        ))}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </div>
          )}
    </Section>
  );
}
