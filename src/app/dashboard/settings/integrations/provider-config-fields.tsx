"use client";

import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { CommunicationProvider } from "./integrations-shared";

// IN-01 (Piece 3 UI audit, 21 Dec 2026): a messaging connector is set up with plain fields instead of
// hand-written JSON. SMTP: host, port, security, username, password (the keys smtp-sender.ts reads:
// config.host / port / secure, secretConfig.username / password). Generic HTTP API: address and method
// (config.endpointUrl / method); headers and the body template stay in Advanced (JSON).
// Secrets are write-only: a saved one is never shown; leaving its field empty keeps it.

type Config = Record<string, unknown>;

/** The SMTP security choice for a port and the stored "secure" flag (port 465 always means SSL/TLS). Pure. */
export function smtpSecurity(config: Config): "STARTTLS" | "TLS" {
  return config.secure === true || Number(config.port) === 465 ? "TLS" : "STARTTLS";
}

/** A write-only secret field's change: a value sets the key, an empty field leaves the saved one alone. Pure. */
export function withSecret(secretConfig: Config | undefined, key: string, value: string): Config {
  const next = { ...(secretConfig ?? {}) };
  if (value) next[key] = value;
  else delete next[key];
  return next;
}

export function ProviderConfigFields({ provider, onChange, advanced }: {
  provider: CommunicationProvider;
  onChange: (provider: CommunicationProvider) => void;
  /** The JSON editors, shown under "Advanced". */
  advanced: React.ReactNode;
}) {
  const config = (provider.publicConfig ?? {}) as Config;
  const secrets = (provider.secretConfig ?? {}) as Config;
  const saved = !!provider.id;
  const [showAdvanced, setShowAdvanced] = useState(false);
  const setConfig = (patch: Config) => onChange({ ...provider, publicConfig: { ...config, ...patch } });
  const setSecret = (key: string, value: string) => onChange({ ...provider, secretConfig: withSecret(provider.secretConfig as Config | undefined, key, value) });
  const secretHint = saved ? "Saved values aren't shown. Leave empty to keep the saved one." : undefined;

  return (
    <div className="min-w-0 space-y-3">
      {provider.providerType === "SMTP" ? (
        <div className="grid gap-3 md:grid-cols-2" data-smtp-fields>
          <div className="min-w-0 space-y-1.5">
            <Label htmlFor="smtp-host">SMTP server</Label>
            <Input id="smtp-host" value={String(config.host ?? "")} placeholder="smtp.example.com" autoComplete="off" spellCheck={false} onChange={(event) => setConfig({ host: event.target.value.trim() })} />
          </div>
          <div className="grid min-w-0 grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="smtp-port">Port</Label>
              <Input id="smtp-port" inputMode="numeric" value={String(config.port ?? 587)} onChange={(event) => {
                const port = Number(event.target.value.replace(/\D/g, "")) || "";
                setConfig({ port, ...(port === 465 ? { secure: true } : {}) });
              }} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="smtp-security">Security</Label>
              <Select value={smtpSecurity(config)} onValueChange={(value) => setConfig(value === "TLS" ? { secure: true, port: Number(config.port) === 587 || !config.port ? 465 : config.port } : { secure: false, port: Number(config.port) === 465 || !config.port ? 587 : config.port })}>
                <SelectTrigger id="smtp-security" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="STARTTLS">STARTTLS (usually port 587)</SelectItem>
                  <SelectItem value="TLS">SSL/TLS (usually port 465)</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="min-w-0 space-y-1.5">
            <Label htmlFor="smtp-username">Username</Label>
            <Input id="smtp-username" value={String(secrets.username ?? "")} autoComplete="off" spellCheck={false} placeholder={saved ? "Saved (hidden)" : undefined} aria-describedby={secretHint ? "smtp-secret-hint" : undefined} onChange={(event) => setSecret("username", event.target.value)} />
          </div>
          <div className="min-w-0 space-y-1.5">
            <Label htmlFor="smtp-password">Password</Label>
            <Input id="smtp-password" type="password" value={String(secrets.password ?? "")} autoComplete="new-password" placeholder={saved ? "Saved (hidden)" : undefined} aria-describedby={secretHint ? "smtp-secret-hint" : undefined} onChange={(event) => setSecret("password", event.target.value)} />
          </div>
          {secretHint ? <p id="smtp-secret-hint" className="text-xs text-muted-foreground md:col-span-2">{secretHint} Without SSL/TLS the connection must upgrade with STARTTLS, so the password never travels in clear.</p> : null}
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_160px]" data-http-fields>
          <div className="min-w-0 space-y-1.5">
            <Label htmlFor="http-endpoint">Provider API address</Label>
            <Input id="http-endpoint" value={String(config.endpointUrl ?? "")} placeholder="https://api.example.com/messages" autoComplete="off" spellCheck={false} onChange={(event) => setConfig({ endpointUrl: event.target.value.trim() })} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="http-method">Method</Label>
            <Select value={String(config.method ?? "POST").toUpperCase()} onValueChange={(method) => setConfig({ method })}>
              <SelectTrigger id="http-method" className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                {["POST", "PUT", "PATCH"].map((method) => <SelectItem key={method} value={method}>{method}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <p className="text-xs text-muted-foreground md:col-span-2">Headers (including secret ones such as an API key) and the request body are under Advanced.</p>
        </div>
      )}
      <div>
        <Button type="button" size="xs" variant="ghost" aria-expanded={showAdvanced} aria-controls="provider-advanced" onClick={() => setShowAdvanced((value) => !value)}>
          {showAdvanced ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}Advanced (JSON)
        </Button>
        {showAdvanced ? <div id="provider-advanced" className="mt-2">{advanced}</div> : null}
      </div>
    </div>
  );
}
