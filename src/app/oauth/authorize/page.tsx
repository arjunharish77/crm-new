"use client";

import { useEffect, useState } from "react";
import { Loader2, Plug } from "lucide-react";
import { BrandLogo } from "@/components/brand/brand-logo";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { apiFetch } from "@/lib/api";
import type { AllowScreen } from "@/lib/server/mcp/allow-screen";
import { useAuth } from "@/providers/auth-provider";

// Where an AI app (Claude, ChatGPT) sends someone to connect it to their CRM account. The server decides
// everything shown here, and checks it all again when a button is pressed.
export default function AuthorizePage() {
    const { user, isLoading } = useAuth();
    const [screen, setScreen] = useState<AllowScreen | null>(null);
    const [error, setError] = useState("");
    const [answering, setAnswering] = useState<"allow" | "cancel" | null>(null);
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
        if (isLoading) return;
        if (!user) {
            window.location.replace(`/login?from=${encodeURIComponent(window.location.pathname + window.location.search)}`);
            return;
        }
        let current = true;
        apiFetch(`/mcp/sign-in${window.location.search}`)
            .then((result: AllowScreen) => {
                if (!current) return;
                if (result.state === "GO_BACK") window.location.replace(result.backTo);
                else setScreen(result);
            })
            .catch((caught: any) => current && setError(caught?.message || "This page couldn't be loaded."));
        return () => { current = false; };
    }, [isLoading, user, attempt]);

    const answer = async (allow: boolean) => {
        if (answering) return;
        setAnswering(allow ? "allow" : "cancel");
        setError("");
        try {
            const result: AllowScreen = await apiFetch("/mcp/sign-in", { method: "POST", body: JSON.stringify({ query: window.location.search.slice(1), allow }) });
            if (result.state === "GO_BACK") {
                // Stays busy: the browser is on its way back to the AI app.
                window.location.replace(result.backTo);
                return;
            }
            setScreen(result);
        } catch (caught: any) {
            setError(caught?.message || "That didn't work. Try again.");
        }
        setAnswering(null);
    };

    const title = !screen ? "Connect an AI app"
        : screen.state === "ASK" ? `Connect ${screen.app} to your CRM?`
        : screen.state === "REFUSED" ? `${screen.app} can't be connected`
        : "This AI app isn't approved";

    return (
        <main className="flex min-h-dvh w-full items-center justify-center bg-background px-4 py-6">
            <div className="w-full max-w-[440px]">
                <BrandLogo className="mx-auto mb-6 h-9" />
                <Card className="overflow-hidden rounded-3xl shadow-[0_4px_20px_rgba(0,0,0,0.05)]">
                    <CardContent className="space-y-5 p-5 sm:p-8">
                        <div className="text-center">
                            <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-xl bg-primary text-primary-foreground">
                                <Plug className="size-5" aria-hidden />
                            </div>
                            <h1 className="text-xl font-semibold tracking-[-0.3px]">{title}</h1>
                            {screen?.state === "ASK" && <p className="mt-1 break-words text-sm text-muted-foreground">Signed in as {screen.person}, {screen.workspace}</p>}
                        </div>

                        {!screen && !error && <p role="status" className="text-center text-sm text-muted-foreground">Loading…</p>}

                        {screen?.state === "UNKNOWN_APP" && (
                            <p className="text-sm text-muted-foreground">Only AI apps approved for this CRM can be connected. Nothing was shared. Ask your workspace admin if you need this one.</p>
                        )}

                        {screen?.state === "REFUSED" && (
                            <>
                                <p className="text-sm text-muted-foreground">{screen.message}</p>
                                <Button className="w-full" variant="outline" onClick={() => window.location.replace(screen.backTo)}>Go back to {screen.app}</Button>
                            </>
                        )}

                        {screen?.state === "ASK" && (
                            <>
                                <ul className="list-disc space-y-2 pl-5 text-sm">
                                    <li>{screen.app} will be able to read the CRM records you can see, and nothing more.</li>
                                    <li>{screen.showContacts ? "Phone numbers and email addresses are included." : "Phone numbers and email addresses stay hidden from it."}</li>
                                    <li>{screen.canChange ? "It can also make everyday changes in your name. Sensitive ones wait for you to confirm them in the CRM." : "It can't change anything."}</li>
                                    <li>What it reads is sent to the company behind {screen.app}.</li>
                                </ul>
                                <p className="text-sm text-muted-foreground">Only allow this if you started it yourself in {screen.app}. It lasts 90 days, and you can disconnect it at any time.</p>
                                <div className="grid grid-cols-2 gap-3">
                                    <Button variant="outline" disabled={!!answering} onClick={() => answer(false)}>
                                        {answering === "cancel" && <Loader2 className="size-4 animate-spin" />} Cancel
                                    </Button>
                                    <Button disabled={!!answering} onClick={() => answer(true)}>
                                        {answering === "allow" && <Loader2 className="size-4 animate-spin" />} Allow
                                    </Button>
                                </div>
                            </>
                        )}

                        {error && (
                            <div className="space-y-3">
                                <p role="alert" className="break-words text-sm text-destructive">{error}</p>
                                {!screen && <Button variant="outline" className="w-full" onClick={() => { setError(""); setAttempt((n) => n + 1); }}>Try again</Button>}
                            </div>
                        )}
                    </CardContent>
                </Card>
            </div>
        </main>
    );
}
