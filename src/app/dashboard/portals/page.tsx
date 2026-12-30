"use client";

import { ModuleGate } from "@/components/common/module-gate";
import { PortalsPage } from "@/components/portals/page/portals-page";

export default function PortalsRoute() {
    return <ModuleGate moduleKey="PORTALS" name="Portals"><PortalsPage /></ModuleGate>;
}
