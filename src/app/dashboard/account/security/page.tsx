"use client";

import { PageHeader } from "@/components/layout/page-header";
import { SettingsSections } from "@/components/layout/settings-sections";
import { Section } from "@/components/common/section";
import { PasswordSection } from "@/components/account/password-section";
import { TwoFactorSection } from "@/components/account/two-factor-section";
import { SessionsSection } from "@/components/account/sessions-section";
import { SignInHistorySection } from "@/components/account/sign-in-history-section";

// Sign-in & security: Password, Two-factor, Sessions and Sign-in history on one page, each linkable
// (?section=password, two-factor, sessions or sign-ins). They were three admin-only Settings pages.
export default function AccountSecurityPage() {
    return (
        <div className="min-w-0">
            <PageHeader title="Sign-in & security" description="Your password, two-factor sign-in and the devices signed in as you." />
            <SettingsSections
                label="Sign-in and security"
                sections={[
                    { id: "password", label: "Password", content: <>
                    <Section layout="split" id="password" title="Password" description="Use a password you don't use anywhere else.">
                        <PasswordSection />
                    </Section>
                    </> },
                    { id: "two-factor", label: "Two-factor sign-in", content: <>
                    <Section layout="split" id="two-factor" title="Two-factor sign-in" description="A code from an authenticator app as well as your password.">
                        <TwoFactorSection />
                    </Section>
                    </> },
                    { id: "sessions", label: "Sessions", content: <>
                    <Section layout="split" id="sessions" title="Sessions" description="Sign out a device you've lost or no longer use.">
                        <SessionsSection />
                    </Section>
                    </> },
                    { id: "sign-ins", label: "Sign-in history", content: <>
                    <Section layout="split" id="sign-ins" title="Sign-in history" description="Your last 20 sign-ins.">
                        <SignInHistorySection />
                    </Section>
                    </> },
                ]}
            />
        </div>
    );
}
