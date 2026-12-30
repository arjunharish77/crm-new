"use client";

import { useEffect, useState } from "react";
import type { PortalNode } from "@/lib/portals/blocks";
import { formatMoney } from "@/lib/portals/payments";
import type { SiteFee } from "@/lib/portals/site-types";
import { portalCall, usePortalSite } from "../context";
import { useSay } from "./shared";

// What the portal costs. The amounts come from the fees in the CRM each time, so the page is never out of date.
const SAMPLE: SiteFee[] = [
  { id: "a", name: "Application fee", description: "Covers looking at your papers.", amountMinor: 150_000, currency: "INR", when: "Before you send it in" },
  { id: "b", name: "Registration fee", description: null, amountMinor: 2_500_000, currency: "INR", when: "After you send it in, within 14 days" },
];

export function FeeTableBlock({ node }: { node: PortalNode }) {
  const site = usePortalSite(), { said } = site, say = useSay(), props = node.props as { programId?: string; title?: string }, programId = props.programId ?? "";
  const [loaded, setLoaded] = useState<{ key: string; fees: SiteFee[] | null } | null>(null);
  useEffect(() => {
    if (!site.isReal) return;
    const stop = new AbortController();
    portalCall<{ fees: SiteFee[] }>(`pay/fees${programId ? `?programId=${encodeURIComponent(programId)}` : ""}`, { signal: stop.signal })
      .then(({ fees }) => setLoaded({ key: programId, fees }), (error) => { if ((error as Error).name !== "AbortError") setLoaded({ key: programId, fees: null }); });
    return () => stop.abort();
  }, [site.isReal, programId]);
  const ready = !site.isReal || loaded?.key === programId, fees = site.isReal ? loaded?.fees : SAMPLE;
  return (
    <div className="p-stack">
      {props.title ? <h2 className="p-title">{site.t(`${node.id}.title`, props.title)}</h2> : null}
      {!ready ? <div className="p-skeleton" style={{ blockSize: 96 }} role="status" aria-label={say("loading")} /> : !fees ? <p className="p-notice" data-tone="warning">{said("The fees can't be shown right now. Please try again in a moment.")}</p>
        : !fees.length ? <p className="p-empty">{said("There are no fees.")}</p> : (
          <div className="p-table-scroll">
            <table className="p-table">
              <thead><tr><th scope="col">{said("Fee")}</th><th scope="col">{said("When")}</th><th scope="col" style={{ textAlign: "end" }}>{said("Amount")}</th></tr></thead>
              <tbody>{fees.map((fee) => <tr key={fee.id}><td><span className="p-strong">{fee.name}</span>{fee.description ? <div className="p-small p-muted">{fee.description}</div> : null}</td><td>{said(fee.when)}</td><td style={{ textAlign: "end", whiteSpace: "nowrap" }}>{formatMoney(fee.amountMinor, fee.currency)}</td></tr>)}</tbody>
            </table>
          </div>
        )}
    </div>
  );
}
