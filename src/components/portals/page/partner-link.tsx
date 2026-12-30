"use client";

import { useEffect, useState } from "react";
import { CopyValueButton } from "@/components/communications/domains/copy-value-button";
import { Input } from "@/components/ui/input";
import { ChoiceControl } from "../builder/controls";
import { portalApi } from "../portal-api";

/** The link a partner shares: whoever signs up through it is theirs. It leads to the live portal. */
export function PartnerLink({ portalId, partners, saved }: { portalId: string; partners: ReadonlyArray<{ id: string; name: string }>; saved: boolean }) {
    const [partner, setPartner] = useState<string>(), [address, setAddress] = useState<string | null>();
    useEffect(() => {
        let left = false;
        portalApi.list().then(({ portals }) => { if (!left) setAddress(portals.find((portal) => portal.id === portalId)?.liveAddress ?? null); }).catch(() => { if (!left) setAddress(null); });
        return () => { left = true; };
    }, [portalId]);
    if (address === undefined) return null;
    if (!address) return <p className="text-xs text-muted-foreground">Each partner gets a link of their own here once the portal has a live address.</p>;
    if (!partners.length) return <p className="text-xs text-muted-foreground">No partner has a login yet. Add one in Settings, Partners.</p>;
    const link = partner ? `${address.replace(/\/$/, "")}/?ref=${encodeURIComponent(partner)}` : null;
    return (
        <div className="space-y-2">
            <ChoiceControl label="Link of a partner" value={partner} placeholder="Choose a partner" onChange={setPartner} choices={partners.map(({ id, name }) => ({ value: id, label: name }))} help={saved ? "Whoever signs up through it counts as theirs" : "It works once you have saved"} />
            {link ? <div className="flex gap-2"><Input readOnly value={link} aria-label="The partner's link" onFocus={(event) => event.target.select()} className="min-w-0 flex-1 text-sm" /><CopyValueButton value={link} label="Copy the partner's link" /></div> : null}
        </div>
    );
}
