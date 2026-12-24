"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Copy, ExternalLink, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { BRAND_IMAGE_ACCEPT, BRAND_IMAGE_MAX_BYTES, DOMAIN_STATE_LABELS, type BrandAssetKind, type WorkspaceBranding } from "@/lib/tenant-branding";
import { PageHeader } from "@/components/layout/page-header";
import { Section } from "@/components/common/section";
import { SaveBar } from "@/components/common/save-bar";
import { ErrorState } from "@/components/common/error-state";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useConfirmDialog } from "@/components/common/confirm-dialog";
import { TenantBrand } from "@/components/brand/tenant-brand";

type Images = Partial<Record<BrandAssetKind, File>>;
const domainHelp: Record<string, string> = {
  DNS_NOT_READY: "The CNAME or TXT record is not visible yet. Check both records below, then try again after DNS has updated.",
  PLATFORM_SETUP_REQUIRED: "DNS is verified. Your platform administrator must enable custom-domain HTTPS before this address can connect.",
  HTTPS_NOT_READY: "DNS is verified, but HTTPS is not ready yet. Keep these records in place and verify again shortly. If this continues, contact your platform administrator.",
};

function ImagePicker({ kind, file, savedUrl, removed, disabled, onChange, onRemove }: { kind: BrandAssetKind; file?: File; savedUrl: string | null; removed: boolean; disabled: boolean; onChange: (file?: File) => void; onRemove: () => void }) {
  const id = `brand-${kind}`;
  return <div className="min-w-0 space-y-2">
    <Label htmlFor={id}>{kind === "logo" ? "Workspace logo" : "Compact icon (optional)"}</Label>
    <Input id={id} key={`${file?.name ?? "empty"}:${removed}`} type="file" accept={BRAND_IMAGE_ACCEPT} disabled={disabled} className="max-w-full" aria-describedby={`${id}-help`} onChange={event => {
      const value = event.target.files?.[0];
      if (value && (value.size > BRAND_IMAGE_MAX_BYTES || !BRAND_IMAGE_ACCEPT.split(",").includes(value.type))) { toast.error("Choose a PNG, JPEG or WebP image up to 2 MB."); event.target.value = ""; return; }
      onChange(value);
    }} />
    <p id={`${id}-help`} className="text-xs text-muted-foreground">{kind === "logo" ? "A wide logo works best. Transparent PNG is recommended." : "Used in the collapsed menu and mobile header. A square image works best."} Still PNG, JPEG or WebP, up to 2 MB.</p>
    {(file || (savedUrl && !removed)) ? <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={onRemove}>Remove {kind === "logo" ? "logo" : "icon"}</Button> : null}
    {file ? <p className="break-all text-xs text-muted-foreground">Selected: {file.name}</p> : null}
    {removed ? <p className="text-xs text-muted-foreground">Will be removed when you save.</p> : null}
  </div>;
}

/**
 * A workspace's name, logo and custom domain. A workspace admin edits their own (Settings › Branding &
 * domain); a Super Admin gets the same editor inside the workspace's page (UI-20), with `basePath`.
 */
export function WorkspaceBrandingEditor({ allowed, basePath = "/settings/branding", embedded = false }: { allowed: boolean; basePath?: string; embedded?: boolean }) {
  const [data, setData] = useState<WorkspaceBranding | null>(null);
  const [name, setName] = useState("");
  const [images, setImages] = useState<Images>({});
  const [removed, setRemoved] = useState({ logo: false, mark: false });
  const [preview, setPreview] = useState<Partial<Record<BrandAssetKind, string>>>({});
  const [error, setError] = useState("");
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState("");
  const [hostname, setHostname] = useState("");
  const [confirmDialog, askConfirm] = useConfirmDialog();
  const dirty = !!data && (name !== data.displayName || !!images.logo || !!images.mark || removed.logo || removed.mark);
  function accept(next: WorkspaceBranding) {
    setData(next); setName(next.displayName); setImages({}); setRemoved({ logo: false, mark: false }); setError("");
    window.dispatchEvent(new Event("unnatify:branding-updated"));
  }
  function load() {
    setFailed(false); setError("");
    apiFetch<WorkspaceBranding>(basePath).then(accept).catch(() => setFailed(true));
  }
  useEffect(() => { if (allowed) load(); }, [allowed]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const urls: Partial<Record<BrandAssetKind, string>> = {};
    for (const kind of ["logo", "mark"] as const) if (images[kind]) urls[kind] = URL.createObjectURL(images[kind]!);
    setPreview(urls);
    return () => Object.values(urls).forEach(url => URL.revokeObjectURL(url));
  }, [images]);

  async function save() {
    if (!data || busy) return;
    if (!name.trim()) { setError("Enter a workspace display name."); return; }
    setBusy("save"); setError("");
    try {
      const form = new FormData();
      form.set("displayName", name.trim()); form.set("revision", String(data.revision));
      form.set("removeLogo", String(removed.logo)); form.set("removeMark", String(removed.mark));
      for (const kind of ["logo", "mark"] as const) if (images[kind]) form.set(kind, images[kind]!);
      const response = await fetch(`/api${basePath}`, { method: "PATCH", body: form, signal: AbortSignal.timeout(30_000) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || "Branding could not be saved.");
      accept(result); toast.success("Workspace branding saved");
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Branding could not be saved."); }
    finally { setBusy(""); }
  }
  async function domainAction(action: "add" | "verify" | "remove") {
    if (!data || busy || dirty) return;
    setBusy(action); setError("");
    try {
      const next = await apiFetch<WorkspaceBranding>(`${basePath}/domain${action === "verify" ? "/verify" : ""}`, { method: action === "remove" ? "DELETE" : "POST", ...(action === "verify" ? {} : { body: JSON.stringify({ hostname: action === "remove" ? data.domain?.hostname : hostname.trim() }) }) });
      accept(next); setHostname("");
      toast.success(action === "remove" ? "Custom domain removed" : action === "add" ? "Domain added. Set up the DNS records below." : next.domain?.state === "ACTIVE" ? "Custom domain connected" : "Domain check complete");
      // The current host has just been disconnected; navigation must change origins.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      if (action === "remove" && window.location.hostname === data.domain?.hostname) window.location.assign(`${data.platformUrl}/login?workspace=${encodeURIComponent(data.publicKey ?? "")}`);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "The domain could not be updated."); }
    finally { setBusy(""); }
  }
  async function copy(value: string) {
    try { await navigator.clipboard.writeText(value); toast.success("Copied"); }
    catch { toast.error("Could not copy. Select and copy the value manually."); }
  }

  if (!allowed) return <div className="max-w-4xl"><PageHeader title="Branding & domain" /><p className="text-sm text-muted-foreground">Only workspace administrators can manage branding and the custom domain.</p><Link className="mt-4 inline-block text-sm text-primary hover:underline" href="/dashboard/settings/workspace">Back to workspace profile</Link></div>;
  const heading = embedded ? null : <PageHeader title="Branding & domain" description="Your identity in the workspace, on your sign-in page and on public CRM forms." />;
  if (failed) return <>{heading}<ErrorState description="Workspace branding could not be loaded." onRetry={load} /></>;
  if (!data) return <div aria-busy="true" className="max-w-4xl space-y-4">{heading}<Skeleton className="h-36" /><Skeleton className="h-52" /></div>;
  const logoUrl = preview.logo || (removed.logo ? null : data.logoUrl);
  const markUrl = preview.mark || (removed.mark ? null : data.markUrl);
  const brand = { publicKey: data.publicKey ?? "preview", displayName: name.trim() || "Workspace", logoUrl, markUrl, revision: data.revision, customDomain: false };
  return <div className="min-w-0 max-w-5xl">
    {heading}
    {embedded ? null : <Link href="/dashboard/settings/workspace" className="text-sm text-primary hover:underline">Back to workspace profile</Link>}
    {error ? <div role="alert" className="mt-4 rounded-md border border-destructive/30 p-3 text-sm text-destructive"><p>{error}</p><Button variant="link" className="h-auto px-0 text-destructive" disabled={!!busy} onClick={load}>Reload saved branding</Button></div> : null}
    <Section layout="split" id="brand-identity" title="Workspace identity" description="Upload your logo and an optional compact icon. Your workspace display name is also used as the accessible image label.">
      <div className="min-w-0 space-y-1.5"><Label htmlFor="brand-name">Display name</Label><Input id="brand-name" maxLength={120} value={name} disabled={!!busy} onChange={event => setName(event.target.value)} /></div>
      <div className="grid min-w-0 grid-cols-1 gap-5 lg:grid-cols-2">
        {(["logo", "mark"] as const).map(kind => <ImagePicker key={kind} kind={kind} file={images[kind]} savedUrl={kind === "logo" ? data.logoUrl : data.markUrl} removed={removed[kind]} disabled={!!busy} onChange={file => { setImages(current => ({ ...current, [kind]: file })); setRemoved(current => ({ ...current, [kind]: false })); }} onRemove={() => { setImages(current => ({ ...current, [kind]: undefined })); setRemoved(current => ({ ...current, [kind]: true })); }} />)}
      </div>
      <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2" aria-label="Branding previews">
        <div className="min-w-0 space-y-3 rounded-lg border bg-white p-4 text-slate-950"><p className="text-xs text-slate-600">Light background</p><div className="flex min-w-0 flex-wrap items-center gap-4"><TenantBrand branding={brand} /><TenantBrand branding={brand} compact /></div></div>
        <div className="min-w-0 space-y-3 rounded-lg border bg-slate-950 p-4 text-slate-50"><p className="text-xs text-slate-300">Dark background</p><div className="flex min-w-0 flex-wrap items-center gap-4"><TenantBrand branding={brand} /><TenantBrand branding={brand} compact /></div></div>
      </div>
      <p className="text-xs text-muted-foreground">Save to update all branded surfaces. With no saved branding, the standard Unnatify identity is shown. Images are re-encoded as PNG before publication.</p>
      <div className="flex flex-wrap gap-2"><Button onClick={save} disabled={!dirty || !!busy}>{busy === "save" ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}Save branding</Button><Button variant="outline" disabled={!dirty || !!busy} onClick={() => accept(data)}>Discard changes</Button></div>
    </Section>
    <Section layout="split" id="brand-login" title="Branded sign-in link" description="Share this link to show your branding on the existing platform address. Branding does not change account permissions.">
      {data.signInUrl ? <div className="min-w-0 space-y-2"><a href={data.signInUrl} className="block break-all text-sm text-primary hover:underline" target="_blank" rel="noopener noreferrer">{data.signInUrl}</a><Button size="sm" variant="outline" onClick={() => copy(data.signInUrl!)}><Copy className="mr-2 size-4" />Copy sign-in link</Button></div> : <p className="text-sm text-muted-foreground">Save your workspace identity to create its branded sign-in link.</p>}
    </Section>
    <Section layout="split" id="brand-domain" title="Custom CRM subdomain" description="Connect one subdomain on your organisation's domain, such as crm.example.com. The platform address stays available.">
      {dirty ? <p className="text-sm text-muted-foreground">Save or discard your branding changes before updating the domain.</p> : null}
      {!data.domain ? <div className="space-y-3"><div className="space-y-1.5"><Label htmlFor="brand-hostname">Your subdomain</Label><Input id="brand-hostname" value={hostname} onChange={event => setHostname(event.target.value)} placeholder="crm.example.com" autoCapitalize="none" autoCorrect="off" spellCheck={false} disabled={!!busy || dirty} /><p className="text-xs text-muted-foreground">Enter the hostname only. Root domains such as example.com are not supported.</p></div><Button onClick={() => domainAction("add")} disabled={!hostname.trim() || !!busy || dirty}>{busy === "add" ? "Adding…" : "Add subdomain"}</Button></div> : <div className="min-w-0 space-y-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2"><span className="break-all font-medium">{data.domain.hostname}</span><Badge variant="outline">{data.domain.state === "ACTIVE" && !data.infrastructureEnabled ? "Disabled by platform" : DOMAIN_STATE_LABELS[data.domain.state]}</Badge></div>
        <ol className="list-inside list-decimal space-y-2 text-sm text-muted-foreground"><li>Add both records at your DNS provider. Some providers expect the host relative to your root domain.</li><li>Use DNS-only mode for the CNAME. Turn off the DNS provider&apos;s proxy for this record.</li><li>Keep both records, then choose Verify DNS & HTTPS. DNS changes may take time to appear.</li></ol>
        {data.domain.dns.map(record => <div key={record.type} className="min-w-0 space-y-2 rounded-lg border p-3"><p className="text-xs font-semibold">{record.type} record</p>{([ ["Name", record.name], ["Value", record.value] ] as const).map(([label, value]) => <div key={label} className="min-w-0"><p className="text-xs text-muted-foreground">{label}</p><div className="flex min-w-0 items-start gap-2"><code className="min-w-0 flex-1 break-all text-xs leading-6">{value}</code><Button type="button" variant="ghost" size="icon" className="size-8 shrink-0" aria-label={`Copy ${record.type} ${label.toLowerCase()}`} onClick={() => copy(value)}><Copy className="size-4" /></Button></div></div>)}</div>)}
        {data.domain.error ? <p role="status" className="text-sm text-muted-foreground">{domainHelp[data.domain.error] ?? "Verify your DNS and HTTPS again."}</p> : null}
        {!data.infrastructureEnabled ? <p className="text-sm text-muted-foreground">Custom-domain HTTPS has not been enabled by the platform administrator. You can prepare and verify DNS now.</p> : null}
        <div className="flex flex-wrap gap-2"><Button disabled={!!busy || dirty} onClick={() => domainAction("verify")}>{busy === "verify" ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}Verify DNS & HTTPS</Button>{data.domain.state === "ACTIVE" && data.infrastructureEnabled ? <Button variant="outline" asChild><a href={`https://${data.domain.hostname}/login`} target="_blank" rel="noopener noreferrer">Open sign-in <ExternalLink className="ml-2 size-4" /></a></Button> : null}<Button variant="ghost" disabled={!!busy || dirty} onClick={async () => { if (await askConfirm({ title: "Remove this custom domain?", description: `The CRM will stop serving ${data.domain?.hostname}. Your workspace, branding and platform sign-in link stay available. Remove the DNS records from your provider afterwards.`, confirmLabel: "Remove domain", destructive: true })) await domainAction("remove"); }}>Remove domain</Button></div>
        <p className="text-xs text-muted-foreground">Sessions are separate on each domain. Sign in again when using your custom address. Existing integration and webhook URLs keep the platform address.</p>
      </div>}
    </Section>
    <SaveBar dirty={dirty} saving={busy === "save"} onSave={save} onDiscard={() => accept(data)} />
    {confirmDialog}
  </div>;
}
