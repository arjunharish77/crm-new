"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { PAGE_NARROW } from "@/components/layout/page-width";
import { Section } from "@/components/common/section";
import { Skeleton } from "@/components/ui/skeleton";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";

type NetworkPolicy = {
    enforceIpRestrictions: boolean;
    allowedIpRanges: string[];
    blockedIpRanges: string[];
    ipRestrictionsApplyToPartners: boolean;
    currentIp: string | null;
    maxRanges: number;
};

const toText = (ranges: string[]) => ranges.join("\n");
const toList = (text: string) => text.split(/[\s,]+/).map((part) => part.trim()).filter(Boolean);

// Settings > Security & compliance > Sign-in networks. The server refuses a policy that would
// block the admin saving it and names every invalid entry.
export default function SignInNetworksPage() {
    const enforceId = useId();
    const partnersId = useId();
    const partnersHintId = useId();
    const allowedId = useId();
    const blockedId = useId();
    const errorId = useId();
    const blockedHintId = useId();
    const [policy, setPolicy] = useState<NetworkPolicy | null>(null);
    const [failed, setFailed] = useState(false);
    const [enforce, setEnforce] = useState(false);
    const [applyToPartners, setApplyToPartners] = useState(true);
    const [allowed, setAllowed] = useState("");
    const [blocked, setBlocked] = useState("");
    const [error, setError] = useState("");
    const [saving, setSaving] = useState(false);

    const apply = useCallback((data: NetworkPolicy) => {
        setPolicy(data);
        setEnforce(data.enforceIpRestrictions);
        setApplyToPartners(data.ipRestrictionsApplyToPartners !== false);
        setAllowed(toText(data.allowedIpRanges));
        setBlocked(toText(data.blockedIpRanges));
    }, []);

    const load = useCallback(async () => {
        setFailed(false);
        try {
            apply(await apiFetch<NetworkPolicy>("/settings/security/networks"));
        } catch {
            setFailed(true);
        }
    }, [apply]);
    useEffect(() => { load(); }, [load]);

    const save = async (event: React.FormEvent) => {
        event.preventDefault();
        setError("");
        setSaving(true);
        try {
            apply(await apiFetch<NetworkPolicy>("/settings/security/networks", {
                method: "PUT",
                body: JSON.stringify({
                    enforceIpRestrictions: enforce,
                    ipRestrictionsApplyToPartners: applyToPartners,
                    allowedIpRanges: toList(allowed),
                    blockedIpRanges: toList(blocked),
                }),
            }));
            toast.success(enforce ? "Sign-in is now limited to approved networks" : "Sign-in networks saved");
        } catch (caught: any) {
            setError(caught?.message || "The sign-in networks couldn't be saved.");
        } finally {
            setSaving(false);
        }
    };

    const addCurrentIp = () => {
        const ip = policy?.currentIp;
        if (!ip || toList(allowed).includes(ip)) return;
        setAllowed((text) => (text.trim() ? `${text.trim()}\n${ip}` : ip));
    };

    return (
        <div className={PAGE_NARROW}>
            <PageHeader title="Sign-in networks" description="Only allow sign-in, and everything after it, from your organisation's networks." />
            {failed ? <ErrorState variant="inline" description="The sign-in networks couldn't be loaded." onRetry={load} /> : policy === null ? (
                <div className="space-y-3" role="status"><span className="sr-only">Loading</span><Skeleton className="h-20" /><Skeleton className="h-36" /></div>
            ) : (
                <form onSubmit={save} noValidate>
                    <Section layout="split" id="restriction" title="Restriction" description="People outside these networks can't sign in, and anyone already signed in is signed out on their next action. Platform support staff are never restricted, so they can help if your team is locked out. API keys keep their own IP lists.">
                        <div className="divide-y">
                            <div className="flex items-center justify-between gap-4 pb-2">
                                <Label htmlFor={enforceId} className="min-w-0 text-sm font-medium leading-5">Only allow sign-in from approved networks</Label>
                                <Switch id={enforceId} checked={enforce} onCheckedChange={setEnforce} />
                            </div>
                            <div className="flex items-center justify-between gap-4 pt-2">
                                <div className="min-w-0">
                                    <Label htmlFor={partnersId} className="text-sm font-medium leading-5">Also apply to partner users</Label>
                                    <p id={partnersHintId} className="text-xs text-muted-foreground">Turn off if partner agencies work from their own offices.</p>
                                </div>
                                <Switch id={partnersId} checked={applyToPartners} onCheckedChange={setApplyToPartners} aria-describedby={partnersHintId} />
                            </div>
                        </div>
                    </Section>
                    <Section layout="split" id="networks" title="Networks" description={`One address or range per line, IPv4 or IPv6, up to ${policy.maxRanges}. For example 203.0.113.0/24, 203.0.113.7 or 2001:db8::/32.`}>
                        <div className="grid min-w-0 gap-4 sm:grid-cols-2">
                            <div className="min-w-0 space-y-1">
                                <Label htmlFor={allowedId}>Approved networks</Label>
                                <Textarea id={allowedId} rows={5} className="font-mono" value={allowed} onChange={(event) => setAllowed(event.target.value)} aria-invalid={!!error || undefined} aria-describedby={error ? errorId : undefined} />
                                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                                    <Button type="button" variant="outline" size="sm" onClick={addCurrentIp} disabled={!policy.currentIp}><Plus className="size-4" />Add my current address</Button>
                                    <span className="text-xs text-muted-foreground">You are on <span className="font-mono text-foreground">{policy.currentIp ?? "an unknown address"}</span></span>
                                </div>
                            </div>
                            <div className="min-w-0 space-y-1">
                                <Label htmlFor={blockedId}>Blocked networks (optional)</Label>
                                <Textarea id={blockedId} rows={5} className="font-mono" value={blocked} onChange={(event) => setBlocked(event.target.value)} aria-invalid={!!error || undefined} aria-describedby={error ? errorId : blockedHintId} />
                                <p id={blockedHintId} className="text-xs text-muted-foreground">Refused even when they are inside an approved network.</p>
                            </div>
                        </div>
                    </Section>
                    {error ? <p id={errorId} role="alert" className="mt-2 text-sm text-destructive">{error}</p> : null}
                    <div className="mt-3 flex justify-end">
                        <Button type="submit" isLoading={saving}>Save</Button>
                    </div>
                </form>
            )}
        </div>
    );
}
