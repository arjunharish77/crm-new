"use client";

import { useParams } from "next/navigation";
import { lazyWindow } from "@/components/common/lazy-window";
import { ModuleGate } from "@/components/common/module-gate";

// The builder is large, so it comes down only when somebody opens it.
const PortalBuilder = lazyWindow<{ portalId: string }>(() => import("@/components/portals/builder/builder").then((loaded) => loaded.default));

export default function PortalDesignRoute() {
    const { id } = useParams<{ id: string }>();
    return <ModuleGate moduleKey="PORTALS" name="Portals"><PortalBuilder key={id} portalId={id} /></ModuleGate>;
}
