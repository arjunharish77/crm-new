"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { Section } from "@/components/common/section";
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
        <div className="min-w-0 max-w-4xl">
            <PageHeader title="Sign-in networks" description="Only allow sign-in, and everything after it, from your organisation's networks." />
            {failed ? <ErrorState variant="inline" description="The sign-in networks couldn't be loaded." onRetry={load} /> : policy === null ? (
                <p role="status" className="text-sm text-muted-foreground">Loading…</p>
            ) : (
                <form onSubmit={save} noValidate>
                    <Section layout="split" id="restriction" title="Restriction" description="People outside these networks can't sign in, and anyone already signed in is signed out on their next action. Platform support staff are never restricted, so they can help if your team is locked out. API keys keep their own IP lists.">
                        <div className="flex items-center justify-between gap-4 rounded-md border border-border px-3 py-2">
                            <Label htmlFor={enforceId} className="min-w-0 text-sm font-medium leading-5">Only allow sign-in from approved networks</Label>
                            <Switch id={enforceId} checked={enforce} onCheckedChange={setEnforce} />
                        </div>
                        <div className="mt-2 flex items-start justify-between gap-4 rounded-md border border-border px-3 py-2">
                            <div className="min-w-0">
                                <Label htmlFor={partnersId} className="text-sm font-medium leading-5">Also apply to partner users</Label>
                                <p id={partnersHintId} className="mt-0.5 text-sm text-muted-foreground">Turn off if partner agencies work from their own offices.</p>
                            </div>
                            <Switch id={partnersId} checked={applyToPartners} onCheckedChange={setApplyToPartners} aria-describedby={partnersHintId} />
                        </div>
                        <p className="mt-2 text-sm text-muted-foreground">
                            Your current IP address: <span className="font-mono text-foreground">{policy.currentIp ?? "unknown"}</span>
                        </p>
                    </Section>
                    <Section layout="split" id="approved" title="Approved networks" description={`One address or range per line, IPv4 or IPv6, up to ${policy.maxRanges}. For example 203.0.113.0/24, 203.0.113.7 or 2001:db8::/32.`}>
                        <Label htmlFor={allowedId} className="sr-only">Approved networks</Label>
                        <Textarea id={allowedId} rows={6} className="font-mono" value={allowed} onChange={(event) => setAllowed(event.target.value)} aria-invalid={!!error || undefined} aria-describedby={error ? errorId : undefined} />
                        <Button type="button" variant="outline" size="sm" className="mt-2" onClick={addCurrentIp} disabled={!policy.currentIp}>
                            <Plus className="size-4" />Add my current IP address
                        </Button>
                    </Section>
                    <Section layout="split" id="blocked" title="Blocked networks" description="Refused even when they are inside an approved network. Optional.">
                        <Label htmlFor={blockedId} className="sr-only">Blocked networks</Label>
                        <Textarea id={blockedId} rows={3} className="font-mono" value={blocked} onChange={(event) => setBlocked(event.target.value)} aria-invalid={!!error || undefined} aria-describedby={error ? errorId : undefined} />
                    </Section>
                    {error ? <p id={errorId} role="alert" className="mt-2 text-sm text-destructive">{error}</p> : null}
                    <div className="mt-4 flex justify-end">
                        <Button type="submit" isLoading={saving}>Save</Button>
                    </div>
                </form>
            )}
        </div>
    );
}
