"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@/components/ui/select";
import { apiFetch } from "@/lib/api";
import { toast } from "sonner";
import { Plus, Loader2 } from "lucide-react";
import { Switch } from "@/components/ui/switch";

import { MODULE_AVAILABILITY_NOTES, isModuleOnByDefault } from "@/lib/module-availability";
import { MODULE_COVERAGE_NOTES, type PlatformModuleOption } from "@/lib/tenant-provisioning";
import { dependencyViolations, requiredModules } from "@/lib/module-dependencies";
import { humanizeEnum } from "@/lib/display/status";

// A Radix Select can't hold an empty value, so "no bundle matches" travels as this.
const NONE_VALUE = "__none__";

interface CreateTenantDialogProps {
    onSuccess: () => void;
}

export function CreateTenantDialog({ onSuccess }: CreateTenantDialogProps) {
    const [open, setOpen] = useState(false);
    const [submitError, setSubmitError] = useState("");
    const [loading, setLoading] = useState(false);
    const [catalog, setCatalog] = useState<PlatformModuleOption[] | null>(null);
    const [catalogError, setCatalogError] = useState("");
    const [catalogAttempt, setCatalogAttempt] = useState(0);
    const [moduleSearch, setModuleSearch] = useState("");
    // Optional usage limits (Module 21); empty = unlimited, which is also the default.
    const [limits, setLimits] = useState({ maxActiveUsers: "", maxPartnerLogins: "", maxStorageMb: "", maxMonthlyMessages: "" });
    const [bundles, setBundles] = useState<{ key: string; name: string; description: string | null; modules: string[] }[]>([]);

    const [form, setForm] = useState({
        name: "",
        plan: "Pro",
        adminName: "",
        adminEmail: "",
        adminPassword: "",
        modules: {} as Record<string, boolean>,
        features: { apiAccessEnabled: false, salesGroupsEnabled: true },
    });

    useEffect(() => {
        if (!open) return;
        const controller = new AbortController();
        setCatalog(null);setCatalogError("");
        apiFetch<PlatformModuleOption[]>("/platform-admin/modules",{signal:controller.signal}).then(rows=>{
            if(controller.signal.aborted)return;
            if(!rows.length)throw new Error("No modules are set up on this platform yet. Apply the database updates first.");
            setCatalog(rows);
            setForm(previous=>({...previous,modules:Object.fromEntries(rows.map(row=>[row.key,row.isCore || (row.availability!=="NOT_BUILT" && (row.key in previous.modules ? previous.modules[row.key] : isModuleOnByDefault(row.key)))]))}));
        }).catch(error=>{if(!controller.signal.aborted)setCatalogError(error.originalMessage || error.message || "The modules couldn't be loaded");});
        // Bundles are a convenience; if they fail to load the per-module switches still work.
        apiFetch<{ key: string; name: string; description: string | null; modules: string[] }[]>("/platform-admin/module-bundles",{signal:controller.signal})
            .then(rows=>{ if(!controller.signal.aborted) setBundles(Array.isArray(rows)?rows:[]); })
            .catch(()=>{ if(!controller.signal.aborted) setBundles([]); });
        return ()=>controller.abort();
    },[open,catalogAttempt]);

    // The bundle whose module set exactly matches the current switches, if any ("Custom" otherwise).
    const matchingBundle = catalog ? bundles.find(bundle=>catalog.every(module=>!!form.modules[module.key] === (module.isCore || (module.availability!=="NOT_BUILT" && bundle.modules.includes(module.key)))))?.key ?? "" : "";
    const applyBundle = (key:string) => {
        const bundle = bundles.find(entry=>entry.key===key);
        if(!bundle || !catalog) return;
        setForm(previous=>({...previous,modules:Object.fromEntries(catalog.map(module=>[module.key,module.isCore || (module.availability!=="NOT_BUILT" && bundle.modules.includes(module.key))]))}));
    };

    // Same rule the server enforces on provisioning (src/lib/module-dependencies.ts); shown live
    // so an invalid combination is explained before submitting rather than after.
    const catalogNames = Object.fromEntries((catalog ?? []).map(module=>[module.key,module.name]));
    const catalogName = (key:string)=>catalogNames[key]??key;
    const dependencyProblems = catalog ? dependencyViolations(Object.fromEntries(catalog.map(module=>[module.key,!!form.modules[module.key]])),catalogName) : [];

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (loading || !catalog?.length) return;
        setSubmitError("");
        setLoading(true);

        try {
            await apiFetch("/platform-admin/tenants", {
                method: "POST",
                body: JSON.stringify({
                    ...form,
                    ...(Object.values(limits).some((value) => value.trim() !== "")
                        ? { limits: Object.fromEntries(Object.entries(limits).map(([key, value]) => [key, value.trim() === "" ? null : Number(value)])) }
                        : {}),
                }),
            });
            toast.success("Workspace created");
            setOpen(false);
            setForm({
                name: "",
                plan: "Pro",
                adminName: "",
                adminEmail: "",
                adminPassword: "",
                modules: {},
                features: { apiAccessEnabled: false, salesGroupsEnabled: true },
            });
            setLimits({ maxActiveUsers: "", maxPartnerLogins: "", maxStorageMb: "", maxMonthlyMessages: "" });
            onSuccess();
        } catch (error: any) {
            setSubmitError(error.originalMessage || error.message || "The workspace couldn't be created");
        } finally {
            setLoading(false);
        }
    };

    return (
        <Dialog open={open} onOpenChange={(next) => { if (!loading) setOpen(next); }}>
            <DialogTrigger asChild>
                <Button>
                    <Plus className="size-4" /> Create workspace
                </Button>
            </DialogTrigger>
            <DialogContent showCloseButton={!loading} className="p-4 sm:max-w-2xl sm:p-4">
                <DialogHeader>
                    <DialogTitle>Create workspace</DialogTitle>
                    <DialogDescription>
                        Create a new workspace and its first admin user.
                    </DialogDescription>
                </DialogHeader>
                <form onSubmit={handleSubmit} className="min-w-0">
                    <fieldset disabled={loading} className="min-w-0 space-y-3">
                    <div className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
                    <div className="grid gap-1.5">
                        <Label htmlFor="name">Workspace name</Label>
                        <Input
                            id="name"
                            required
                            placeholder="e.g. Sunrise College"
                            value={form.name}
                            onChange={(e) => setForm({ ...form, name: e.target.value })}
                        />
                    </div>
                    <div className="grid gap-1.5">
                        <Label htmlFor="plan">Plan</Label>
                        <Select
                            disabled={loading}
                            value={form.plan}
                            onValueChange={(value) => setForm({ ...form, plan: value })}
                        >
                            <SelectTrigger id="plan" className="w-full">
                                <SelectValue placeholder="Choose a plan" />
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value="Basic">Basic</SelectItem>
                                <SelectItem value="Pro">Pro</SelectItem>
                                <SelectItem value="Enterprise">Enterprise</SelectItem>
                            </SelectContent>
                        </Select>
                    </div>
                    </div>

                    <section className="min-w-0 space-y-2" aria-label="Workspace access">
                        <h3 className="text-sm font-semibold">Module access</h3>
                        {catalog && bundles.length > 0 && (
                            <div className="space-y-1">
                                <Label htmlFor="tenant-bundle">Start from a bundle</Label>
                                <Select disabled={loading} value={matchingBundle || NONE_VALUE} onValueChange={(value)=>{ if(value!==NONE_VALUE) applyBundle(value); }}>
                                    <SelectTrigger id="tenant-bundle" className="w-full"><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value={NONE_VALUE} disabled>Custom selection</SelectItem>
                                        {bundles.map(bundle=><SelectItem key={bundle.key} value={bundle.key}>{bundle.name} ({catalog.filter(module=>module.isCore || (module.availability!=="NOT_BUILT" && bundle.modules.includes(module.key))).length} modules)</SelectItem>)}
                                    </SelectContent>
                                </Select>
                                {bundles.find(bundle=>bundle.key===matchingBundle)?.description && <p className="text-xs text-muted-foreground">{bundles.find(bundle=>bundle.key===matchingBundle)?.description}</p>}
                                <p className="text-xs text-muted-foreground">A bundle only fills in the switches below; change any module before you create the workspace.</p>
                            </div>
                        )}
                        <p className="text-xs text-muted-foreground">Core modules stay on. Choose the optional modules here; they are saved together with the admin account. The plan does not choose modules by itself.</p>
                        {!catalog && !catalogError && <p role="status" className="text-sm text-muted-foreground">Loading modules…</p>}
                        {catalogError && <div role="alert" className="space-y-2 text-sm text-destructive"><p>{catalogError}</p><Button className="h-auto min-h-8 max-md:min-h-10 max-w-full whitespace-normal break-words" type="button" variant="outline" onClick={()=>setCatalogAttempt(value=>value+1)}>Try again</Button></div>}
                        {catalog && <details className="min-w-0 rounded-md border p-2">
                            <summary className="cursor-pointer text-sm font-medium">{catalog.filter(module=>form.modules[module.key]).length} of {catalog.length} modules on. Open to review them</summary>
                            <Input aria-label="Find modules" placeholder="Find a module…" className="mt-2" value={moduleSearch} onChange={event=>setModuleSearch(event.target.value)}/>
                            <div className="mt-2 grid min-w-0 gap-2 sm:grid-cols-2">
                                {catalog.filter(module=>`${module.name} ${module.category} ${module.description??''}`.toLowerCase().includes(moduleSearch.toLowerCase())).map(module=><div key={module.key} className="flex min-w-0 items-start justify-between gap-2 rounded-md border px-2.5 py-1.5">
                                    <div className="min-w-0 flex-1 break-words"><Label htmlFor={`module-${module.key}`} className="block break-words text-sm">{module.name}</Label><p className="mt-0.5 text-xs text-muted-foreground">{module.availability==='NOT_BUILT'?MODULE_AVAILABILITY_NOTES.NOT_BUILT:module.isCore?'Core · always on':humanizeEnum(module.category)}</p>{module.availability==='PLATFORM_OFF' && <p className="mt-1 text-xs text-muted-foreground">{MODULE_AVAILABILITY_NOTES.PLATFORM_OFF}</p>}{module.description && <p className="mt-1 text-xs text-muted-foreground">{module.description}</p>}{requiredModules(module.key).length>0 && <p className="mt-1 text-xs text-muted-foreground">Needs {requiredModules(module.key).map(catalogName).join(' and ')}.</p>}{MODULE_COVERAGE_NOTES[module.key] && <p className="mt-1 text-xs font-medium">{MODULE_COVERAGE_NOTES[module.key]}</p>}</div>
                                    <Switch id={`module-${module.key}`} disabled={loading||module.isCore||module.availability==='NOT_BUILT'} checked={module.availability!=='NOT_BUILT' && !!form.modules[module.key]} onCheckedChange={checked=>setForm(previous=>({...previous,modules:{...previous.modules,[module.key]:checked}}))}/>
                                </div>)}
                            </div>
                            {!catalog.some(module=>`${module.name} ${module.category} ${module.description??''}`.toLowerCase().includes(moduleSearch.toLowerCase())) && <p className="mt-3 text-sm text-muted-foreground">No modules match this search.</p>}
                        </details>}
                        {dependencyProblems.length>0 && <div role="alert" className="space-y-1 text-sm text-destructive">{dependencyProblems.map(problem=><p key={problem.moduleKey} className="break-words">{problem.message} Turn it off or turn on what it needs.</p>)}</div>}
                        <div className="grid gap-3 sm:grid-cols-2">
                            <div className="flex min-w-0 flex-wrap items-center justify-between gap-3"><Label htmlFor="tenant-api-access">API access</Label><Switch id="tenant-api-access" disabled={loading} checked={form.features.apiAccessEnabled} onCheckedChange={checked=>setForm(previous=>({...previous,features:{...previous.features,apiAccessEnabled:checked}}))}/></div>
                            <div className="flex min-w-0 flex-wrap items-center justify-between gap-3"><Label htmlFor="tenant-sales-groups">Sales groups</Label><Switch id="tenant-sales-groups" disabled={loading} checked={form.features.salesGroupsEnabled} onCheckedChange={checked=>setForm(previous=>({...previous,features:{...previous.features,salesGroupsEnabled:checked}}))}/></div>
                        </div>
                        <details className="min-w-0 rounded-md border p-2">
                            <summary className="cursor-pointer text-sm font-medium">Usage limits (optional; unlimited unless set)</summary>
                            <div className="mt-2 grid min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                                {([["maxActiveUsers", "Active users"], ["maxPartnerLogins", "Partner logins"], ["maxStorageMb", "File storage (MB)"], ["maxMonthlyMessages", "Messages per month"]] as const).map(([key, label]) => (
                                    <div key={key} className="min-w-0 space-y-1">
                                        <Label htmlFor={`tenant-limit-${key}`}>{label}</Label>
                                        <Input id={`tenant-limit-${key}`} inputMode="numeric" placeholder="Unlimited" disabled={loading} value={limits[key]} onChange={event=>setLimits(previous=>({...previous,[key]:event.target.value.replace(/[^0-9]/g,"")}))}/>
                                    </div>
                                ))}
                            </div>
                        </details>
                    </section>

                    <div className="border-t pt-3">
                        <h3 className="mb-2 text-sm font-semibold">First workspace admin</h3>
                        <div className="grid gap-3 sm:grid-cols-2">
                            <div className="grid gap-1.5">
                                <Label htmlFor="adminName">Admin name</Label>
                                <Input
                                    id="adminName"
                                    required
                                    placeholder="e.g. Demo Admin"
                                    value={form.adminName}
                                    onChange={(e) => setForm({ ...form, adminName: e.target.value })}
                                />
                            </div>
                            <div className="grid gap-1.5">
                                <Label htmlFor="adminEmail">Admin email</Label>
                                <Input
                                    id="adminEmail"
                                    required
                                    type="email"
                                    placeholder="demo.admin@example.com"
                                    value={form.adminEmail}
                                    onChange={(e) => setForm({ ...form, adminEmail: e.target.value })}
                                />
                            </div>
                            <div className="grid gap-1.5">
                                <Label htmlFor="adminPassword">Password</Label>
                                <Input
                                    id="adminPassword"
                                    required
                                    autoComplete="new-password"
                                    type="password"
                                    value={form.adminPassword}
                                    onChange={(e) => setForm({ ...form, adminPassword: e.target.value })}
                                />
                            </div>
                        </div>
                    </div>

                    {submitError && <p role="alert" className="break-words text-sm text-destructive">{submitError}</p>}
                    <DialogFooter>
                        <Button className="h-auto min-h-8 max-md:min-h-10 max-w-full whitespace-normal break-words" type="button" variant="outline" disabled={loading} onClick={() => setOpen(false)}>Cancel</Button>
                        <Button className="h-auto min-h-8 max-md:min-h-10 max-w-full whitespace-normal break-words" type="submit" disabled={loading || !catalog?.length || dependencyProblems.length > 0}>
                            {loading && <Loader2 className="size-4 animate-spin" />}
                            {loading ? "Creating…" : "Create workspace"}
                        </Button>
                    </DialogFooter>
                    </fieldset>
                </form>
            </DialogContent>
        </Dialog>
    );
}
