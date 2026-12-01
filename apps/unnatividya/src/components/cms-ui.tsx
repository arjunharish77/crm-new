// Small shared pieces for the one-person CMS screens.

export type FactState = "verified" | "needs-check" | "changed-at-source";
const FACT: Record<FactState, { label: string; tone: string }> = {
  verified: { label: "Verified", tone: "success" },
  "needs-check": { label: "Needs check", tone: "warning" },
  "changed-at-source": { label: "Changed at source", tone: "error" },
};

export function CmsStatePill({ state }: { state: FactState }) {
  return <span className="admin-state" data-tone={FACT[state].tone}>{FACT[state].label}</span>;
}

export function CmsLivePill({ live }: { live: boolean }) {
  return <span className="admin-state" data-tone={live ? "success" : "neutral"}>{live ? "Live" : "Not live"}</span>;
}

export function CmsDraftPill({ draft }: { draft: boolean }) {
  return draft ? <span className="admin-state" data-tone="info">Draft</span> : null;
}

export function formatWhen(iso: string | null | undefined) {
  return iso ? new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" }) : "";
}
