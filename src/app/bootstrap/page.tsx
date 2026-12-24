"use client";

import { useState, useEffect, useCallback } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import * as z from "zod";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";

import { Button } from "@/components/ui/button";
import {
    Form,
    FormControl,
    FormField,
    FormItem,
    FormLabel,
    FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { BrandLogo } from "@/components/brand/brand-logo";
import { CircleCheck, Loader2, ShieldCheck, TriangleAlert } from "lucide-react";

const formSchema = z.object({
    name: z.string().min(2, "Enter your name (at least 2 characters)"),
    email: z.string().email("Enter an email address, like name@company.com"),
    // The rule itself is the line under the box; this says what is wrong with what was typed.
    password: z.string().min(8, "That is shorter than 8 characters"),
    setupToken: z.string().trim().min(1, "Enter the setup token from your server's settings"),
});

// The same frame as the sign-in pages: the logo, then one card with an icon, a title and a line under it.
function SetupCard({ icon, title, description, problem = false, children }: { icon: React.ReactNode; title: string; description?: string; problem?: boolean; children?: React.ReactNode }) {
    return (
        <div className="flex min-h-dvh w-full items-center justify-center bg-background px-4 py-6">
            <div className="w-full max-w-[440px]">
                <div className="mb-6 flex min-w-0 justify-center"><BrandLogo className="h-9" /></div>
                <Card className="w-full gap-0 overflow-hidden py-0">
                    <div className="px-5 pt-6 pb-2 text-center sm:px-8">
                        <div className={cn("mx-auto mb-4 flex size-12 items-center justify-center rounded-xl", problem ? "bg-status-danger text-status-danger-foreground" : "bg-primary text-primary-foreground")}>{icon}</div>
                        <h1 className="mb-1 text-xl font-semibold">{title}</h1>
                        {description ? <p className="text-sm text-muted-foreground">{description}</p> : null}
                    </div>
                    {children ? <CardContent className="p-5 sm:px-8 sm:py-6">{children}</CardContent> : <div className="pb-6" />}
                </Card>
            </div>
        </div>
    );
}

export default function BootstrapPage() {
    const router = useRouter();
    const [loading, setLoading] = useState(false);
    const [checkingStatus, setCheckingStatus] = useState(true);
    const [statusError, setStatusError] = useState(false);
    const [submitError, setSubmitError] = useState("");
    const [created, setCreated] = useState(false);
    const [needsBootstrap, setNeedsBootstrap] = useState(false);

    const form = useForm<z.infer<typeof formSchema>>({
        resolver: zodResolver(formSchema),
        defaultValues: {
            name: "",
            email: "",
            password: "",
            setupToken: "",
        },
    });

    const checkStatus = useCallback(async () => {
        setCheckingStatus(true);
        setStatusError(false);
        try {
            const res = await apiFetch("/auth/bootstrap/status");
            setNeedsBootstrap(res.needsBootstrap);
        } catch {
            setStatusError(true);
        } finally {
            setCheckingStatus(false);
        }
    }, []);

    useEffect(() => { checkStatus(); }, [checkStatus]);

    async function onSubmit(values: z.infer<typeof formSchema>) {
        if (loading || created) return;
        setSubmitError("");
        setLoading(true);
        try {
            await apiFetch("/auth/bootstrap", {
                method: "POST",
                body: JSON.stringify(values),
            });

            toast.success("Super Admin account created");
            setCreated(true);
        } catch (error: any) {
            // A wrong or missing setup token is a 403; show the server's own wording for it.
            setSubmitError((error.status === 403 && error.originalMessage) || error.message || "The account couldn't be created. Try again.");
        } finally {
            setLoading(false);
        }
    }

    if (checkingStatus) {
        return (
            <SetupCard icon={<Loader2 className="size-5 animate-spin motion-reduce:animate-none" aria-hidden />} title="Checking setup…">
                <p role="status" className="text-center text-sm text-muted-foreground">This takes a moment.</p>
            </SetupCard>
        );
    }

    if (statusError) {
        return (
            <SetupCard problem icon={<TriangleAlert className="size-5" aria-hidden />} title="Couldn't check setup">
                <div className="space-y-4">
                    <p role="alert" className="text-sm">Could not check whether setup is needed. Try again.</p>
                    <Button className="h-11 w-full" onClick={checkStatus}>Try again</Button>
                </div>
            </SetupCard>
        );
    }

    if (created || !needsBootstrap) {
        return (
            <SetupCard
                icon={<CircleCheck className="size-5" aria-hidden />}
                title="Setup is complete"
                description={created ? "The Super Admin account was created. Sign in to continue." : "A Super Admin account already exists. Sign in to continue."}
            >
                <Button className="h-11 w-full" onClick={() => router.push("/login")}>Go to sign in</Button>
            </SetupCard>
        );
    }

    return (
        <SetupCard
            icon={<ShieldCheck className="size-5" aria-hidden />}
            title="Set up Unnatify"
            description="Create the first Super Admin account. A Super Admin can open and manage every workspace."
        >
            <Form {...form}>
                <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
                    <FormField
                        control={form.control}
                        name="setupToken"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Setup token</FormLabel>
                                <FormControl>
                                    <Input disabled={loading} autoComplete="off" type="password" {...field} />
                                </FormControl>
                                <p className="text-xs text-muted-foreground">
                                    The setup token from your server&apos;s settings. It proves you are the person installing Unnatify.
                                    {/* The exact name, for the person installing: small and secondary. */}
                                    <span className="mt-0.5 block text-[11px]">Installing? It is the value of <code className="font-mono">BOOTSTRAP_TOKEN</code>.</span>
                                </p>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                    <FormField
                        control={form.control}
                        name="name"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Full name</FormLabel>
                                <FormControl>
                                    <Input disabled={loading} autoComplete="name" {...field} />
                                </FormControl>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                    <FormField
                        control={form.control}
                        name="email"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Email</FormLabel>
                                <FormControl>
                                    <Input disabled={loading} type="email" autoComplete="username" placeholder="name@company.com" {...field} />
                                </FormControl>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                    <FormField
                        control={form.control}
                        name="password"
                        render={({ field }) => (
                            <FormItem>
                                <FormLabel>Password</FormLabel>
                                <FormControl>
                                    <Input disabled={loading} autoComplete="new-password" type="password" {...field} />
                                </FormControl>
                                <p className="text-xs text-muted-foreground">Use at least 8 characters.</p>
                                <FormMessage />
                            </FormItem>
                        )}
                    />
                    {submitError && <p role="alert" className="break-words text-sm text-destructive">{submitError}</p>}
                    <Button type="submit" className="h-11 w-full" isLoading={loading}>
                        {loading ? "Creating…" : "Create Super Admin"}
                    </Button>
                </form>
            </Form>
        </SetupCard>
    );
}
