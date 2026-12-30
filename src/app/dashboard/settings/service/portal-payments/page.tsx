"use client";

import { ModuleGate } from "@/components/common/module-gate";
import { PageHeader } from "@/components/layout/page-header";
import { SettingsSections } from "@/components/layout/settings-sections";
import { PaymentGateways } from "@/components/portals/payments/payment-gateways";
import { PaymentSettings } from "@/components/portals/payments/payment-settings";

export default function PortalPaymentsPage() {
    return (
        <ModuleGate moduleKey="PORTALS" name="Portals">
            <div className="min-w-0">
                <PageHeader title="Portal payments" description="The payment gateways your portals take fees with, who approves refunds, and what stands on receipts and tax invoices." />
                <SettingsSections
                    label="Portal payment settings"
                    sections={[
                        { id: "gateways", label: "Payment gateways", content: <PaymentGateways /> },
                        { id: "rules", label: "Refunds and receipts", content: <PaymentSettings /> },
                    ]}
                />
            </div>
        </ModuleGate>
    );
}
