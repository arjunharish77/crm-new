"use client";

import { useEffect, useState } from "react";
import { PageHeader } from "@/components/layout/page-header";
import { PAGE_WIDE } from "@/components/layout/page-width";
import { SettingsSections } from "@/components/layout/settings-sections";
import { HOLD_HOURS } from "@/lib/entry-hold";
import { LimitsPart } from "./limits-part";
import { WaitingPart } from "./waiting-part";

// Settings > Security & compliance > Held messages & calls (audit of January 2027, ATK-03). What entries without a code
// in public forms and portals set off above the workspace's daily numbers waits here; the numbers are the second part.
export default function HeldContactPage() {
    // The limits say how much of today is used, so they are read again each time their part is opened.
    const [limitsOpened, setLimitsOpened] = useState(0);
    const [section, setSection] = useState("");
    useEffect(() => { if (section === "limits") setLimitsOpened((count) => count + 1); }, [section]);
    return (
        <div className={PAGE_WIDE}>
            <PageHeader title="Held messages & calls" description={`What entries without a code set off above your daily limits. After ${HOLD_HOURS} hours it is dropped.`} />
            <SettingsSections label="Held messages and calls" onValueChange={setSection} sections={[
                { id: "waiting", label: "Waiting", content: <WaitingPart /> },
                { id: "limits", label: "Limits", content: <LimitsPart refreshKey={limitsOpened} /> },
            ]} />
        </div>
    );
}
