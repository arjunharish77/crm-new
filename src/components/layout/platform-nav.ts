import {
    Archive, Bot, Boxes, Coins, Database, FileText, Gauge, Globe, HeartPulse, LayoutDashboard, Lock, Mail, OctagonAlert, Package, Route, ServerCrash, ShieldAlert, SlidersHorizontal, Star, Timer, UserCog, UserSearch, Users,
    type LucideIcon,
} from "lucide-react";

// Super Admin menu (UI review 23 Dec 2026, N5): the overview, then Workspaces, Email, Health and
// Security, in the main menu's quiet style.
export const PLATFORM_NAV_GROUPS: Array<{ title: string | null; items: Array<{ href: string; label: string; icon: LucideIcon }> }> = [
    { title: null, items: [
        { href: "/platform-admin", label: "Overview", icon: LayoutDashboard },
        { href: "/platform-admin/settings", label: "Platform settings", icon: SlidersHorizontal },
    ] },
    { title: "Workspaces", items: [
        { href: "/platform-admin/tenants", label: "Workspaces", icon: Users },
        { href: "/platform-admin/people", label: "People", icon: UserSearch },
        { href: "/platform-admin/module-bundles", label: "Module bundles", icon: Boxes },
        { href: "/platform-admin/marketplace", label: "Marketplace", icon: Package },
        { href: "/platform-admin/ai-apps", label: "AI apps", icon: Bot },
        { href: "/platform-admin/usage", label: "Usage", icon: Gauge },
    ] },
    { title: "Email", items: [
        { href: "/platform-admin/communications/controls", label: "Communications controls", icon: OctagonAlert },
        { href: "/platform-admin/communications/health", label: "Email health", icon: HeartPulse },
        { href: "/platform-admin/communications/email-domains", label: "Email domains", icon: Globe },
        { href: "/platform-admin/communications/email-routing", label: "Email routing", icon: Route },
        { href: "/platform-admin/communications/credits", label: "Email credits", icon: Coins },
        { href: "/platform-admin/communications/reputation", label: "Email reputation", icon: Star },
        { href: "/platform-admin/communications/platform-email", label: "Platform email", icon: Mail },
    ] },
    { title: "Health", items: [
        { href: "/platform-admin/module-health", label: "Module health", icon: HeartPulse },
        { href: "/platform-admin/jobs", label: "Failed jobs", icon: ServerCrash },
        { href: "/platform-admin/rate-limits", label: "Rate limits", icon: Timer },
        { href: "/platform-admin/schema-status", label: "Schema", icon: Database },
    ] },
    { title: "Security", items: [
        { href: "/platform-admin/privileged-actions", label: "Approvals", icon: ShieldAlert },
        { href: "/platform-admin/impersonation-review", label: "Impersonation", icon: UserCog },
        { href: "/platform-admin/audit-logs", label: "Audit log", icon: FileText },
        { href: "/platform-admin/retention", label: "Data retention", icon: Archive },
        { href: "/platform-admin/security-policies", label: "Security policies", icon: Lock },
    ] },
];
