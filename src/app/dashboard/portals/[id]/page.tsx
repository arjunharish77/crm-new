"use client";

import { useParams } from "next/navigation";
import { ModuleGate } from "@/components/common/module-gate";
import { PortalPage } from "@/components/portals/page/portal-page";

export default function PortalRoute() {
    const { id } = useParams<{ id: string }>();
    return <ModuleGate moduleKey="PORTALS" name="Portals"><PortalPage key={id} portalId={id} /></ModuleGate>;
}
