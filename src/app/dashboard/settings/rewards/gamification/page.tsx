"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { Card } from "@/components/ui/card";
import { IconButton } from "@/components/ui/icon-button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Section } from "@/components/common/section";
import { SaveBar } from "@/components/common/save-bar";
import { StatusBadge } from "@/components/common/status-badge";
import { SettingsSections } from "@/components/layout/settings-sections";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Archive, Plus, Pencil, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { TableSkeleton } from "@/components/common/skeletons";
import { EmptyState } from "@/components/common/empty-state";
import { useFeature } from "@/components/auth/feature-gate";
import { ConditionBuilder, type ConditionFieldOption, type CrmCondition } from "@/components/common/condition-builder";
import { useConfirm } from "@/components/common/dialogs-provider";
import { useArchiveActions } from "@/hooks/use-archive-actions";
import { useLeadStatusOptions } from "@/hooks/use-lead-status-options";
import { ArchivedItemsSection } from "@/components/common/archived-items-section";
import { audienceLabel, eventLabel } from "@/lib/display/labels";
import { LEADERBOARD_RANGE_LABEL, RANGE_OF_PERIOD, leaderboardAudience, partnersNamedOnLeaderboard, type LeaderboardAudience } from "@/lib/gamification";

const TRIGGER_EVENT_TYPES = [
    "LEAD_CREATED",
    "LEAD_UPDATED",
    "OPPORTUNITY_CREATED",
    "OPPORTUNITY_UPDATED",
    "STAGE_CHANGED",
    "ACTIVITY_CREATED",
    "ACTIVITY_UPDATED",
];

const POINT_PRESETS = [
    { value: "5", label: "5 - micro action" },
    { value: "10", label: "10 - standard action" },
    { value: "25", label: "25 - qualified milestone" },
    { value: "50", label: "50 - conversion milestone" },
    { value: "100", label: "100 - strategic outcome" },
];

const PRIORITY_PRESETS = [
    { value: "0", label: "0 - normal" },
    { value: "10", label: "10 - specific" },
    { value: "50", label: "50 - high priority" },
    { value: "100", label: "100 - override" },
];

const BADGE_ICON_OPTIONS = ["🏆", "🥇", "🎯", "🔥", "⭐", "🚀", "🤝", "💼"];

const BADGE_THRESHOLD_PRESETS = [
    { value: "1", label: "1 - first time" },
    { value: "5", label: "5 - starter" },
    { value: "10", label: "10 - milestone" },
    { value: "25", label: "25 - advanced" },
    { value: "50", label: "50 - elite" },
    { value: "100", label: "100 - top tier" },
];

const BADGE_WINDOW_PRESETS = [
    { value: "__all_time__", label: "All time" },
    { value: "7", label: "Rolling 7 days" },
    { value: "30", label: "Rolling 30 days" },
    { value: "90", label: "Rolling 90 days" },
    { value: "365", label: "Rolling 365 days" },
];

type GamificationRule = {
    id: string;
    name: string;
    triggerEventType: string;
    audienceScope: "INTERNAL" | "PARTNER" | "ALL";
    conditions?: { logic?: string; conditions?: CrmCondition[] };
    pointsAwarded: number;
    priority: number;
    isActive: boolean;
};

type Badge = {
    id: string;
    name: string;
    description: string | null;
    iconEmoji: string;
    audienceScope: "INTERNAL" | "PARTNER" | "ALL";
    criteriaRules: { eventType: string; threshold: number; windowDays?: number | null };
    isActive: boolean;
};

type AudienceScope = "INTERNAL" | "PARTNER" | "ALL";
type GamificationSettings = {
    levels: Array<{ name: string; minPoints: number; color?: string }>;
    leaderboardConfig: {
        scope?: "INTERNAL" | "PARTNER" | "ALL";
        period?: "WEEKLY" | "MONTHLY" | "QUARTERLY" | "ALL_TIME";
        includePartners?: boolean;
        anonymizePartners?: boolean;
    };
    redemptionCatalog: Array<{ name: string; pointsCost: number; rewardType: "MONETARY" | "THIRD_PARTY_REWARD" | "INTERNAL_PERK"; isActive?: boolean }>;
    antiGamingRules: {
        maxPointsPerUserPerDay?: number;
        duplicateEventWindowMinutes?: number;
        requireManagerReviewAbovePoints?: number;
    };
    participantConfig: {
        mode: "ALL" | "SELECTED";
        userIds: string[];
        teamIds: string[];
        salesGroupIds: string[];
        partnerOrganizationIds: string[];
    };
};

const DEFAULT_GAMIFICATION_SETTINGS: GamificationSettings = {
    levels: [
        { name: "Rookie", minPoints: 0, color: "#64748b" },
        { name: "Builder", minPoints: 500, color: "#2563eb" },
        { name: "Closer", minPoints: 1500, color: "#16a34a" },
        { name: "Champion", minPoints: 3000, color: "#f59e0b" },
    ],
    leaderboardConfig: { scope: "INTERNAL", period: "MONTHLY", includePartners: false, anonymizePartners: true },
    redemptionCatalog: [],
    antiGamingRules: { maxPointsPerUserPerDay: 500, duplicateEventWindowMinutes: 30, requireManagerReviewAbovePoints: 1000 },
    participantConfig: { mode: "ALL", userIds: [], teamIds: [], salesGroupIds: [], partnerOrganizationIds: [] },
};

type TargetOption = { id: string; name?: string | null; email?: string | null; legalBusinessName?: string | null; partnerOrganizationId?: string | null; user?: { name?: string | null; email?: string | null } | null };

const emptyRuleForm: { name: string; triggerEventType: string; audienceScope: AudienceScope; conditions: CrmCondition[]; conditionLogic: "AND" | "OR"; pointsAwarded: number; priority: number; isActive: boolean } = {
    name: "",
    triggerEventType: "LEAD_CREATED",
    audienceScope: "ALL",
    conditions: [],
    conditionLogic: "AND",
    pointsAwarded: 10,
    priority: 0,
    isActive: true,
};
const emptyBadgeForm: { name: string; description: string; iconEmoji: string; audienceScope: AudienceScope; eventType: string; threshold: number; windowDays: string | number; isActive: boolean } = {
    name: "",
    description: "",
    iconEmoji: "🏆",
    audienceScope: "ALL",
    eventType: "LEAD_CREATED",
    threshold: 10,
    windowDays: "",
    isActive: true,
};

export default function GamificationSettingsPage() {
    const confirm = useConfirm();
    const [archiveToken, setArchiveToken] = useState(0);
    const { archive } = useArchiveActions({ basePath: "/gamification-rules", archiveKind: "gamification-rule", noun: "points rule", onChange: () => { fetchAll(); setArchiveToken((token) => token + 1); } });
    const gamificationEnabled = useFeature("gamificationEnabled");
    const [rules, setRules] = useState<GamificationRule[]>([]);
    const [badges, setBadges] = useState<Badge[]>([]);
    const [settings, setSettings] = useState<GamificationSettings>(DEFAULT_GAMIFICATION_SETTINGS);
    // What the server holds, to tell when the settings tabs have unsaved changes.
    const [savedSettings, setSavedSettings] = useState<GamificationSettings>(DEFAULT_GAMIFICATION_SETTINGS);
    const [section, setSection] = useState("rules");
    const statusOptions = useLeadStatusOptions({ settings, rules });
    const [savingSettings, setSavingSettings] = useState(false);
    const [partners, setPartners] = useState<any[]>([]);
    const [users, setUsers] = useState<TargetOption[]>([]);
    const [teams, setTeams] = useState<TargetOption[]>([]);
    const [salesGroups, setSalesGroups] = useState<TargetOption[]>([]);
    const [partnerOrgs, setPartnerOrgs] = useState<TargetOption[]>([]);
    const [opportunityTypes, setOpportunityTypes] = useState<any[]>([]);
    const [activityTypes, setActivityTypes] = useState<any[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState(false);

    const [ruleDialogOpen, setRuleDialogOpen] = useState(false);
    const [editingRule, setEditingRule] = useState<GamificationRule | null>(null);
    const [ruleForm, setRuleForm] = useState(emptyRuleForm);

    const [badgeDialogOpen, setBadgeDialogOpen] = useState(false);
    const [editingBadge, setEditingBadge] = useState<Badge | null>(null);
    const [badgeForm, setBadgeForm] = useState(emptyBadgeForm);

    const fetchAll = useCallback(async () => {
        setLoading(true);
        setLoadError(false);
        try {
            const [rulesData, badgesData, settingsData, partnersData, typesData, activityTypesData, usersData, teamsData, salesGroupsData] = await Promise.all([
                apiFetch<GamificationRule[]>("/gamification-rules"),
                apiFetch<Badge[]>("/badges"),
                apiFetch<Partial<GamificationSettings> | null>("/gamification-settings"),
                apiFetch<any[]>("/partners"),
                apiFetch<any[]>("/opportunity-types"),
                apiFetch<any[]>("/activity-types"),
                apiFetch<TargetOption[]>("/users"),
                apiFetch<TargetOption[]>("/teams"),
                apiFetch<TargetOption[]>("/sales-groups"),
            ]);
            setRules(Array.isArray(rulesData) ? rulesData : []);
            setBadges(Array.isArray(badgesData) ? badgesData : []);
            if (settingsData) {
                setSettings((current) => ({ ...current, ...settingsData }));
                setSavedSettings((current) => ({ ...current, ...settingsData }));
            }
            setPartners(Array.isArray(partnersData) ? partnersData : []);
            setOpportunityTypes(Array.isArray(typesData) ? typesData : []);
            setActivityTypes(Array.isArray(activityTypesData) ? activityTypesData : []);
            setUsers(Array.isArray(usersData) ? usersData : []);
            setTeams(Array.isArray(teamsData) ? teamsData : []);
            setSalesGroups(Array.isArray(salesGroupsData) ? salesGroupsData : []);
            const orgMap = new Map<string, TargetOption>();
            for (const partner of Array.isArray(partnersData) ? partnersData : []) {
                const orgId = partner.partnerOrganizationId;
                if (orgId) orgMap.set(orgId, { id: orgId, name: partner.legalBusinessName ?? partner.user?.name ?? orgId });
            }
            setPartnerOrgs([...orgMap.values()]);
        } catch {
            setLoadError(true);
        } finally {
            setLoading(false);
        }
    }, []);

    const handleSaveSettings = async () => {
        setSavingSettings(true);
        try {
            const saved = await apiFetch<GamificationSettings>("/gamification-settings", {
                method: "PUT",
                body: JSON.stringify(settings),
            });
            setSettings((current) => ({ ...current, ...saved }));
            setSavedSettings({ ...settings, ...saved });
            toast.success("Gamification settings saved");
        } catch (error: any) {
            toast.error(error.message || "Failed to save gamification settings");
        } finally {
            setSavingSettings(false);
        }
    };

    const toggleParticipantTarget = (
        key: "userIds" | "teamIds" | "salesGroupIds" | "partnerOrganizationIds",
        id: string,
        checked: boolean
    ) => {
        setSettings((current) => {
            const existing = current.participantConfig?.[key] ?? [];
            return {
                ...current,
                participantConfig: {
                    ...(current.participantConfig ?? DEFAULT_GAMIFICATION_SETTINGS.participantConfig),
                    mode: "SELECTED",
                    [key]: checked ? [...new Set([...existing, id])] : existing.filter((value) => value !== id),
                },
            };
        });
    };

    useEffect(() => {
        fetchAll();
    }, [fetchAll]);

    const openCreateRule = () => {
        setEditingRule(null);
        setRuleForm(emptyRuleForm);
        setRuleDialogOpen(true);
    };
    const openEditRule = (rule: GamificationRule) => {
        setEditingRule(rule);
        setRuleForm({
            name: rule.name,
            triggerEventType: rule.triggerEventType,
            audienceScope: rule.audienceScope,
            conditions: rule.conditions?.conditions ?? [],
            conditionLogic: (rule.conditions?.logic === "OR" ? "OR" : "AND") as "AND" | "OR",
            pointsAwarded: rule.pointsAwarded,
            priority: rule.priority,
            isActive: rule.isActive,
        });
        setRuleDialogOpen(true);
    };

    const handleSaveRule = async () => {
        try {
            const { conditionLogic, conditions, ...rulePayload } = ruleForm;
            const payload = {
                ...rulePayload,
                conditions: conditions.length > 0
                    ? { logic: conditionLogic, conditions }
                    : {},
            };
            if (editingRule) {
                await apiFetch(`/gamification-rules/${editingRule.id}`, { method: "PATCH", body: JSON.stringify(payload) });
                toast.success("Rule updated");
            } else {
                await apiFetch("/gamification-rules", { method: "POST", body: JSON.stringify(payload) });
                toast.success("Rule created");
            }
            setRuleDialogOpen(false);
            fetchAll();
        } catch (error: any) {
            toast.error(error.message || "Failed to save rule");
        }
    };

    // Delete archives the rule (decision 31): Undo in the toast, restore from Archived for 30 days.
    const handleDeleteRule = async (id: string) => {
        const rule = rules.find((item) => item.id === id);
        if (rule) await archive({ id, name: rule.name });
    };

    const openCreateBadge = () => {
        setEditingBadge(null);
        setBadgeForm(emptyBadgeForm);
        setBadgeDialogOpen(true);
    };
    const openEditBadge = (badge: Badge) => {
        setEditingBadge(badge);
        setBadgeForm({
            name: badge.name,
            description: badge.description ?? "",
            iconEmoji: badge.iconEmoji,
            audienceScope: badge.audienceScope,
            eventType: badge.criteriaRules.eventType,
            threshold: badge.criteriaRules.threshold,
            windowDays: badge.criteriaRules.windowDays ?? "",
            isActive: badge.isActive,
        });
        setBadgeDialogOpen(true);
    };

    const handleSaveBadge = async () => {
        try {
            const payload = {
                name: badgeForm.name,
                description: badgeForm.description || null,
                iconEmoji: badgeForm.iconEmoji || "🏆",
                audienceScope: badgeForm.audienceScope,
                isActive: badgeForm.isActive,
                criteriaRules: {
                    eventType: badgeForm.eventType,
                    threshold: Number(badgeForm.threshold),
                    windowDays: badgeForm.windowDays ? Number(badgeForm.windowDays) : null,
                },
            };
            if (editingBadge) {
                await apiFetch(`/badges/${editingBadge.id}`, { method: "PATCH", body: JSON.stringify(payload) });
                toast.success("Badge updated");
            } else {
                await apiFetch("/badges", { method: "POST", body: JSON.stringify(payload) });
                toast.success("Badge created");
            }
            setBadgeDialogOpen(false);
            fetchAll();
        } catch (error: any) {
            toast.error(error.message || "Failed to save badge");
        }
    };

    const handleDeleteBadge = async (id: string) => {
        if (!(await confirm({ title: "Delete this badge?", confirmLabel: "Delete badge", destructive: true }))) return;
        try {
            await apiFetch(`/badges/${id}`, { method: "DELETE" });
            toast.success("Badge deleted");
            fetchAll();
        } catch (error: any) {
            toast.error(error.message || "Failed to delete badge");
        }
    };
    const updateLevel = (index: number, patch: Partial<GamificationSettings["levels"][number]>) => {
        setSettings((current) => ({
            ...current,
            levels: current.levels.map((level, levelIndex) => levelIndex === index ? { ...level, ...patch } : level),
        }));
    };
    const addLevel = () => {
        setSettings((current) => ({
            ...current,
            levels: [...current.levels, { name: "New level", minPoints: 0, color: "#2563eb" }],
        }));
    };
    const updateRedemption = (index: number, patch: Partial<GamificationSettings["redemptionCatalog"][number]>) => {
        setSettings((current) => ({
            ...current,
            redemptionCatalog: current.redemptionCatalog.map((reward, rewardIndex) => rewardIndex === index ? { ...reward, ...patch } : reward),
        }));
    };
    const stageOptions = opportunityTypes.flatMap((type) => (type.stages ?? []).map((stage: any) => ({ value: stage.id, label: `${type.name}: ${stage.name}` })));
    const conditionFields: ConditionFieldOption[] = [
        { key: "lead.source", label: "Lead: Source", type: "select", options: ["Partner", "Google Ads", "Website", "Referral", "Direct", "Portal", "FORM"] },
        { key: "lead.status", label: "Lead: Status", type: "select", options: statusOptions },
        { key: "lead.score", label: "Lead: Score", type: "number" },
        { key: "lead.ownerId", label: "Lead: Owner / Partner", type: "select", options: partners.map((partner) => ({ value: partner.userId, label: partner.legalBusinessName })) },
        { key: "opportunity.amount", label: "Opportunity: Amount", type: "number" },
        { key: "opportunity.stageId", label: "Opportunity: Stage", type: "select", options: stageOptions },
        { key: "opportunity.priority", label: "Opportunity: Priority", type: "select", options: ["LOW", "MEDIUM", "HIGH"] },
        { key: "opportunity.opportunityTypeId", label: "Opportunity: Product", type: "select", options: opportunityTypes.map((type) => ({ value: type.id, label: type.name })) },
        { key: "activity.typeId", label: "Activity: Type", type: "select", options: activityTypes.map((type) => ({ value: type.id, label: type.name })) },
        { key: "activity.outcome", label: "Activity: Outcome", type: "select", options: ["SUCCESS", "FAILED", "NO_ANSWER", "FOLLOW_UP", "INTERESTED", "NOT_INTERESTED"] },
        { key: "activity.completedAt", label: "Activity: Completed Date", type: "date" },
        { key: "createdAt", label: "Record created date", type: "date" },
        { key: "ownerId", label: "Record owner", type: "select", options: partners.map((partner) => ({ value: partner.userId, label: partner.legalBusinessName })) },
    ];

    if (!gamificationEnabled) {
        return (
            <div className="@container/finance min-w-0">
                <EmptyState title="Points and rewards aren't turned on" description="Ask Unnatify to turn them on for this workspace." />
            </div>
        );
    }

    if (loadError) return <><PageHeader title="Gamification" /><ErrorState description="Gamification data could not be loaded." onRetry={fetchAll} /></>;
    if (loading) return <><PageHeader title="Gamification" /><TableSkeleton rows={4} columns={3} /></>;
    const setLeaderboard = (patch: Partial<GamificationSettings["leaderboardConfig"]>) => setSettings((current) => ({ ...current, leaderboardConfig: { ...current.leaderboardConfig, ...patch } }));
    const setGuardrail = (patch: Partial<GamificationSettings["antiGamingRules"]>) => setSettings((current) => ({ ...current, antiGamingRules: { ...current.antiGamingRules, ...patch } }));
    const addReward = () => setSettings((current) => ({
        ...current,
        redemptionCatalog: [...current.redemptionCatalog, { name: "New reward", pointsCost: 100, rewardType: "INTERNAL_PERK", isActive: true }],
    }));
    const settingsChanged = JSON.stringify(settings) !== JSON.stringify(savedSettings);
    const activeRules = rules.filter((rule) => rule.isActive).length;
    const activeBadges = badges.filter((badge) => badge.isActive).length;
    const panel = "gap-0 px-4 py-1";
    const field = "min-w-0 space-y-1";
    // The button that belongs to the tab on screen sits in the page header.
    const headerAction = section === "rules" ? <Button onClick={openCreateRule}><Plus className="size-4" />Add rule</Button>
        : section === "badges" ? <Button onClick={openCreateBadge}><Plus className="size-4" />Add badge</Button>
            : section === "levels" ? <Button onClick={addLevel}><Plus className="size-4" />Add level</Button>
                : section === "rewards" ? <Button onClick={addReward}><Plus className="size-4" />Add reward</Button>
                    : undefined;

    return (
        <div className="@container/finance min-w-0">
            <PageHeader
                title="Gamification"
                description="Points for what people do, badges, levels, the leaderboard and rewards. Matching point rules add up."
                meta={<span>{activeRules} active {activeRules === 1 ? "rule" : "rules"} · {activeBadges} active {activeBadges === 1 ? "badge" : "badges"}</span>}
                secondaryActions={<Button variant="outline" asChild><Link href="/dashboard/payouts?tab=redemptions">Reward requests</Link></Button>}
                primaryAction={headerAction}
            />

            {/* One topic at a time (settings standard, 24 Dec 2026). It was three figure tiles, three tabs, and five more
                tabs inside "Settings". Levels, leaderboard, rewards, guardrails and participants are saved together,
                from the bar that appears when one of them has changed. */}
            <SettingsSections
                label="Gamification"
                onValueChange={setSection}
                sections={[
                    { id: "rules", label: "Point rules", content: (
                        <div className="space-y-3">
                            {rules.length === 0 ? (
                                <EmptyState variant="inline" title="No point rules yet" description="Add a rule to start giving points for what people do in the CRM." />
                            ) : (
                                <Card className="gap-0 overflow-hidden py-0">
                                    <Table data-phone-cards>
                                        <TableHeader>
                                            <TableRow>
                                                <TableHead>Rule</TableHead>
                                                <TableHead>When</TableHead>
                                                <TableHead>For</TableHead>
                                                <TableHead>Conditions</TableHead>
                                                <TableHead className="text-right">Points</TableHead>
                                                <TableHead>State</TableHead>
                                                <TableHead><span className="sr-only">Actions</span></TableHead>
                                            </TableRow>
                                        </TableHeader>
                                        <TableBody>
                                            {rules.map((rule) => (
                                                <TableRow key={rule.id}>
                                                    <TableCell className="max-w-72 truncate font-medium">{rule.name}</TableCell>
                                                    <TableCell>{eventLabel(rule.triggerEventType)}</TableCell>
                                                    <TableCell>{audienceLabel(rule.audienceScope)}</TableCell>
                                                    <TableCell className="text-muted-foreground">{rule.conditions?.conditions?.length ? (rule.conditions.conditions.length === 1 ? "1 condition" : `${rule.conditions.conditions.length} conditions`) : "—"}</TableCell>
                                                    <TableCell className="text-right font-medium">+{rule.pointsAwarded}</TableCell>
                                                    <TableCell><StatusBadge tone={rule.isActive ? "success" : "neutral"} label={rule.isActive ? "Active" : "Inactive"} /></TableCell>
                                                    <TableCell className="py-0.5">
                                                        <div className="flex items-center justify-end gap-0.5">
                                                            <IconButton label={`Edit ${rule.name}`} onClick={() => openEditRule(rule)}><Pencil className="size-4" /></IconButton>
                                                            <IconButton label={`Archive ${rule.name}`} onClick={() => handleDeleteRule(rule.id)} className="text-muted-foreground"><Archive className="size-4" /></IconButton>
                                                        </div>
                                                    </TableCell>
                                                </TableRow>
                                            ))}
                                        </TableBody>
                                    </Table>
                                </Card>
                            )}
                            <ArchivedItemsSection kind="gamification-rule" basePath="/gamification-rules" noun="points rule" title="Archived rules" refreshToken={archiveToken} onChange={() => fetchAll()} />
                        </div>
                    ) },
                    { id: "badges", label: "Badges", content: badges.length === 0 ? (
                        <EmptyState variant="inline" title="No badges yet" description="Add a milestone badge, such as 10 conversions in a month." />
                    ) : (
                        <Card className="gap-0 overflow-hidden py-0">
                            <Table data-phone-cards>
                                <TableHeader>
                                    <TableRow>
                                        <TableHead>Badge</TableHead>
                                        <TableHead>Earned for</TableHead>
                                        <TableHead>For</TableHead>
                                        <TableHead>State</TableHead>
                                        <TableHead><span className="sr-only">Actions</span></TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody>
                                    {badges.map((badge) => (
                                        <TableRow key={badge.id}>
                                            <TableCell className="font-medium"><span className="mr-2" aria-hidden>{badge.iconEmoji}</span>{badge.name}</TableCell>
                                            <TableCell className="w-full">
                                                {eventLabel(badge.criteriaRules.eventType)}, {badge.criteriaRules.threshold} {badge.criteriaRules.threshold === 1 ? "time" : "times"}
                                                {badge.criteriaRules.windowDays ? ` in ${badge.criteriaRules.windowDays} days` : ", all time"}
                                            </TableCell>
                                            <TableCell>{audienceLabel(badge.audienceScope)}</TableCell>
                                            <TableCell><StatusBadge tone={badge.isActive ? "success" : "neutral"} label={badge.isActive ? "Active" : "Inactive"} /></TableCell>
                                            <TableCell className="py-0.5">
                                                <div className="flex items-center justify-end gap-0.5">
                                                    <IconButton label={`Edit ${badge.name}`} onClick={() => openEditBadge(badge)}><Pencil className="size-4" /></IconButton>
                                                    <IconButton label={`Delete ${badge.name}`} onClick={() => handleDeleteBadge(badge.id)} className="text-muted-foreground hover:text-destructive"><Trash2 className="size-4" /></IconButton>
                                                </div>
                                            </TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </Card>
                    ) },
                    { id: "levels", label: "Levels", content: settings.levels.length === 0 ? (
                        <EmptyState variant="inline" title="No levels yet" description="A level is reached at a number of points. Without levels, none are shown." />
                    ) : (
                        <div className="space-y-2">
                        <p className="text-xs text-muted-foreground">Shown on My points and the leaderboard. A level counts every point a person has earned. Spending points on rewards doesn&apos;t lower it.</p>
                        <Card className="max-w-3xl gap-0 overflow-hidden py-0">
                            <Table>
                                <TableHeader>
                                    <TableRow>
                                        <TableHead>Level</TableHead>
                                        <TableHead>From points</TableHead>
                                        <TableHead>Color</TableHead>
                                        <TableHead className="w-10"><span className="sr-only">Actions</span></TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody autoPage={false}>
                                    {settings.levels.map((level, index) => (
                                        <TableRow key={index}>
                                            <TableCell className="w-full py-1"><Input id={`gamification-level-name-${index}`} aria-label={`Level ${index + 1} name`} className="min-w-40 max-w-80" value={level.name} onChange={(e) => updateLevel(index, { name: e.target.value })} /></TableCell>
                                            <TableCell className="py-1"><Input id={`gamification-level-minimum-points-${index}`} aria-label={`Level ${index + 1} minimum points`} type="number" className="w-28" value={level.minPoints} onChange={(e) => updateLevel(index, { minPoints: Number(e.target.value) || 0 })} /></TableCell>
                                            <TableCell className="py-1">
                                                <div className="flex items-center gap-2">
                                                    <span className="size-4 shrink-0 rounded-full border" style={{ backgroundColor: level.color || "transparent" }} aria-hidden />
                                                    <Input id={`gamification-level-color-${index}`} aria-label={`Level ${index + 1} color`} className="w-28" value={level.color ?? ""} onChange={(e) => updateLevel(index, { color: e.target.value })} />
                                                </div>
                                            </TableCell>
                                            <TableCell className="py-1 text-right">
                                                <IconButton label={`Remove level ${index + 1}`} onClick={() => setSettings((current) => ({ ...current, levels: current.levels.filter((_, levelIndex) => levelIndex !== index) }))} className="text-muted-foreground hover:text-destructive"><Trash2 className="size-4" /></IconButton>
                                            </TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </Card>
                        </div>
                    ) },
                    { id: "leaderboard", label: "Leaderboard", content: (
                        <Card className={panel}>
                            <Section layout="split" title="What it shows" description="Who is ranked, and the period it opens with. People can switch to another period.">
                                <div className="flex flex-wrap gap-x-5 gap-y-3">
                                    <div className={field}>
                                        <Label htmlFor="gamification-field-1">Who is ranked</Label>
                                        <Select value={leaderboardAudience(settings.leaderboardConfig)} onValueChange={(value) => setLeaderboard({ scope: value as LeaderboardAudience, includePartners: value !== "INTERNAL" })}>
                                            <SelectTrigger id="gamification-field-1" className="w-44"><SelectValue /></SelectTrigger>
                                            <SelectContent>
                                                <SelectItem value="INTERNAL">Staff only</SelectItem>
                                                <SelectItem value="PARTNER">Partners only</SelectItem>
                                                <SelectItem value="ALL">Staff and partners</SelectItem>
                                            </SelectContent>
                                        </Select>
                                    </div>
                                    <div className={field}>
                                        <Label htmlFor="gamification-field-2">Opens with</Label>
                                        <Select value={settings.leaderboardConfig.period ?? "MONTHLY"} onValueChange={(value) => setLeaderboard({ period: value as any })}>
                                            <SelectTrigger id="gamification-field-2" className="w-44"><SelectValue /></SelectTrigger>
                                            <SelectContent>
                                                {Object.entries(RANGE_OF_PERIOD).map(([period, range]) => <SelectItem key={period} value={period}>{LEADERBOARD_RANGE_LABEL[range]}</SelectItem>)}
                                            </SelectContent>
                                        </Select>
                                    </div>
                                </div>
                            </Section>
                            <Section layout="split" title="Partners" description="When they are ranked. Partners never see the leaderboard themselves.">
                                <label className="flex items-center gap-2 text-sm">
                                    <Switch checked={!partnersNamedOnLeaderboard(settings.leaderboardConfig)} disabled={leaderboardAudience(settings.leaderboardConfig) === "INTERNAL"} onCheckedChange={(checked) => setLeaderboard({ anonymizePartners: checked })} />
                                    Hide the names of partners (&quot;Partner 1&quot;)
                                </label>
                            </Section>
                        </Card>
                    ) },
                    { id: "rewards", label: "Rewards", content: settings.redemptionCatalog.length === 0 ? (
                        <EmptyState variant="inline" title="No rewards yet" description="A reward is what people can ask for with their points." />
                    ) : (
                        <Card className="max-w-4xl gap-0 overflow-hidden py-0">
                            <Table>
                                <TableHeader>
                                    <TableRow>
                                        <TableHead>Reward</TableHead>
                                        <TableHead>Points cost</TableHead>
                                        <TableHead>Reward type</TableHead>
                                        <TableHead className="w-10"><span className="sr-only">Actions</span></TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody autoPage={false}>
                                    {settings.redemptionCatalog.map((reward, index) => (
                                        <TableRow key={index}>
                                            <TableCell className="w-full py-1"><Input id={`gamification-reward-name-${index}`} aria-label={`Reward ${index + 1} name`} className="min-w-40 max-w-96" value={reward.name} onChange={(e) => updateRedemption(index, { name: e.target.value })} /></TableCell>
                                            <TableCell className="py-1"><Input id={`gamification-reward-points-cost-${index}`} aria-label={`Reward ${index + 1} points cost`} type="number" className="w-28" value={reward.pointsCost} onChange={(e) => updateRedemption(index, { pointsCost: Number(e.target.value) || 0 })} /></TableCell>
                                            <TableCell className="py-1">
                                                <Select value={reward.rewardType} onValueChange={(value) => updateRedemption(index, { rewardType: value as any })}>
                                                    <SelectTrigger id={`gamification-reward-type-${index}`} aria-label={`Reward ${index + 1} type`} className="w-48"><SelectValue /></SelectTrigger>
                                                    <SelectContent>
                                                        <SelectItem value="INTERNAL_PERK">Internal perk</SelectItem>
                                                        <SelectItem value="MONETARY">Monetary</SelectItem>
                                                        <SelectItem value="THIRD_PARTY_REWARD">Third-party reward</SelectItem>
                                                    </SelectContent>
                                                </Select>
                                            </TableCell>
                                            <TableCell className="py-1 text-right">
                                                <IconButton label={`Remove reward ${index + 1}`} onClick={() => setSettings((current) => ({ ...current, redemptionCatalog: current.redemptionCatalog.filter((_, rewardIndex) => rewardIndex !== index) }))} className="text-muted-foreground hover:text-destructive"><Trash2 className="size-4" /></IconButton>
                                            </TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </Card>
                    ) },
                    { id: "guardrails", label: "Guardrails", content: (
                        <Card className={panel}>
                            <Section layout="split" title="Limits on points" description="Keeps points fair. 0 means no limit.">
                                <div className="flex flex-wrap gap-x-5 gap-y-3">
                                    <div className={field}>
                                        <Label htmlFor="gamification-field-3">Daily cap (points per person)</Label>
                                        <Input id="gamification-field-3" type="number" className="w-28" value={settings.antiGamingRules.maxPointsPerUserPerDay ?? 0} onChange={(e) => setGuardrail({ maxPointsPerUserPerDay: Number(e.target.value) || 0 })} />
                                    </div>
                                    <div className={field}>
                                        <Label htmlFor="gamification-field-4">Duplicate window (minutes)</Label>
                                        <Input id="gamification-field-4" type="number" className="w-28" value={settings.antiGamingRules.duplicateEventWindowMinutes ?? 0} onChange={(e) => setGuardrail({ duplicateEventWindowMinutes: Number(e.target.value) || 0 })} />
                                    </div>
                                    <div className={field}>
                                        <Label htmlFor="gamification-field-5">Manager review above (points)</Label>
                                        <Input id="gamification-field-5" type="number" className="w-28" value={settings.antiGamingRules.requireManagerReviewAbovePoints ?? 0} onChange={(e) => setGuardrail({ requireManagerReviewAbovePoints: Number(e.target.value) || 0 })} />
                                    </div>
                                </div>
                                <p className="text-xs text-muted-foreground">A rule that gives more points than the review limit waits in Approvals for a yes from the person&apos;s manager or a workspace admin. A yes gives all its points, also above the daily cap.</p>
                            </Section>
                        </Card>
                    ) },
                    { id: "participants", label: "Participants", content: (
                        <Card className={panel}>
                            <Section layout="split" title="Who takes part" description="Who can earn points, appear on the leaderboard and ask for rewards.">
                                <Select
                                    value={settings.participantConfig?.mode ?? "ALL"}
                                    onValueChange={(value) => setSettings((current) => ({
                                        ...current,
                                        participantConfig: { ...(current.participantConfig ?? DEFAULT_GAMIFICATION_SETTINGS.participantConfig), mode: value as "ALL" | "SELECTED" },
                                    }))}
                                >
                                    <SelectTrigger aria-label="Who takes part" className="w-96 max-w-full"><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="ALL">All eligible users</SelectItem>
                                        <SelectItem value="SELECTED">Selected users, teams, groups, and partner orgs</SelectItem>
                                    </SelectContent>
                                </Select>
                                {settings.participantConfig?.mode === "SELECTED" ? (
                                    <div className="grid gap-3 sm:grid-cols-2 @min-[1100px]/finance:grid-cols-4">
                                        <TargetChecklist title="Users" items={users} selected={settings.participantConfig.userIds} onToggle={(id, checked) => toggleParticipantTarget("userIds", id, checked)} />
                                        <TargetChecklist title="Teams" items={teams} selected={settings.participantConfig.teamIds} onToggle={(id, checked) => toggleParticipantTarget("teamIds", id, checked)} />
                                        <TargetChecklist title="Sales groups" items={salesGroups} selected={settings.participantConfig.salesGroupIds} onToggle={(id, checked) => toggleParticipantTarget("salesGroupIds", id, checked)} />
                                        <TargetChecklist title="Partner organizations" items={partnerOrgs} selected={settings.participantConfig.partnerOrganizationIds} onToggle={(id, checked) => toggleParticipantTarget("partnerOrganizationIds", id, checked)} />
                                    </div>
                                ) : null}
                            </Section>
                        </Card>
                    ) },
                ]}
            />
            <SaveBar dirty={settingsChanged} saving={savingSettings} onSave={handleSaveSettings} onDiscard={() => setSettings(savedSettings)} message="Levels, leaderboard, rewards, guardrails or participants have unsaved changes" saveLabel="Save settings" />

            <StandardDialog
                open={ruleDialogOpen}
                onClose={() => setRuleDialogOpen(false)}
                title={editingRule ? "Edit point rule" : "Add point rule"}
                maxWidth="xs"
                actions={
                    <>
                        <Button variant="ghost" onClick={() => setRuleDialogOpen(false)}>Cancel</Button>
                        <Button onClick={handleSaveRule} disabled={!ruleForm.name}>Save</Button>
                    </>
                }
            >
                <div className="space-y-4">
                    <div className="space-y-2">
                        <Label htmlFor="gamification-field-6">Name</Label>
                        <Input id="gamification-field-6" value={ruleForm.name} onChange={(e) => setRuleForm((f) => ({ ...f, name: e.target.value }))} />
                    </div>
                    <div className="space-y-2">
                        <Label htmlFor="gamification-field-7">What counts</Label>
                        <Select value={ruleForm.triggerEventType} onValueChange={(v) => setRuleForm((f) => ({ ...f, triggerEventType: v }))}>
                            <SelectTrigger id="gamification-field-7" className="w-full">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {TRIGGER_EVENT_TYPES.map((t) => <SelectItem key={t} value={t}>{eventLabel(t)}</SelectItem>)}
                            </SelectContent>
                        </Select>
                    </div>
                    <div className="space-y-2">
                        <Label htmlFor="gamification-field-8">Audience</Label>
                        <Select value={ruleForm.audienceScope} onValueChange={(v) => setRuleForm((f) => ({ ...f, audienceScope: v as AudienceScope }))}>
                            <SelectTrigger id="gamification-field-8" className="w-full">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value="ALL">Everyone</SelectItem>
                                <SelectItem value="INTERNAL">Staff only</SelectItem>
                                <SelectItem value="PARTNER">Partners only</SelectItem>
                            </SelectContent>
                        </Select>
                    </div>
                    <div className="grid gap-4 sm:grid-cols-2">
                        <div className="space-y-2">
                            <Label htmlFor="gamification-field-9">Points</Label>
                            <Select
                                value={POINT_PRESETS.some((preset) => Number(preset.value) === ruleForm.pointsAwarded) ? String(ruleForm.pointsAwarded) : "__custom__"}
                                onValueChange={(value) => {
                                    if (value !== "__custom__") setRuleForm((f) => ({ ...f, pointsAwarded: Number(value) }));
                                }}
                            >
                                <SelectTrigger id="gamification-field-9" className="w-full">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    {POINT_PRESETS.map((preset) => (
                                        <SelectItem key={preset.value} value={preset.value}>{preset.label}</SelectItem>
                                    ))}
                                    <SelectItem value="__custom__">Custom value</SelectItem>
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="space-y-2">
                            <Label htmlFor="gamification-field-10">Priority preset</Label>
                            <Select
                                value={PRIORITY_PRESETS.some((preset) => Number(preset.value) === ruleForm.priority) ? String(ruleForm.priority) : "__custom__"}
                                onValueChange={(value) => {
                                    if (value !== "__custom__") setRuleForm((f) => ({ ...f, priority: Number(value) }));
                                }}
                            >
                                <SelectTrigger id="gamification-field-10" className="w-full">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    {PRIORITY_PRESETS.map((preset) => (
                                        <SelectItem key={preset.value} value={preset.value}>{preset.label}</SelectItem>
                                    ))}
                                    <SelectItem value="__custom__">Custom value</SelectItem>
                                </SelectContent>
                            </Select>
                        </div>
                    </div>
                    <div className="grid gap-4 sm:grid-cols-2">
                        <div className="space-y-2">
                            <Label htmlFor="gamification-field-11">Custom points</Label>
                            <Input id="gamification-field-11" type="number" value={ruleForm.pointsAwarded} onChange={(e) => setRuleForm((f) => ({ ...f, pointsAwarded: Number(e.target.value) }))} />
                        </div>
                        <div className="space-y-2">
                            <Label htmlFor="gamification-field-12">Custom priority</Label>
                            <Input id="gamification-field-12" type="number" value={ruleForm.priority} onChange={(e) => setRuleForm((f) => ({ ...f, priority: Number(e.target.value) }))} />
                        </div>
                    </div>
                    <ConditionBuilder
                        title="Award conditions"
                        description="Optional. Points are given only when the record fits these conditions."
                        fields={conditionFields}
                        conditions={ruleForm.conditions}
                        logic={ruleForm.conditionLogic}
                        onLogicChange={(conditionLogic) => setRuleForm((f) => ({ ...f, conditionLogic }))}
                        onChange={(conditions) => setRuleForm((f) => ({ ...f, conditions }))}
                    />
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <Switch checked={ruleForm.isActive} onCheckedChange={(checked) => setRuleForm((f) => ({ ...f, isActive: checked }))} id="rule-active" />
                        <Label htmlFor="rule-active">Active</Label>
                    </div>
                </div>
            </StandardDialog>

            <StandardDialog
                open={badgeDialogOpen}
                onClose={() => setBadgeDialogOpen(false)}
                title={editingBadge ? "Edit badge" : "Add badge"}
                maxWidth="xs"
                actions={
                    <>
                        <Button variant="ghost" onClick={() => setBadgeDialogOpen(false)}>Cancel</Button>
                        <Button onClick={handleSaveBadge} disabled={!badgeForm.name}>Save</Button>
                    </>
                }
            >
                <div className="space-y-4">
                    <div className="grid gap-4 sm:grid-cols-[144px_minmax(0,1fr)]">
                        <div className="min-w-0 space-y-2">
                            <Label htmlFor="gamification-field-13">Icon</Label>
                            <Select value={badgeForm.iconEmoji} onValueChange={(value) => setBadgeForm((f) => ({ ...f, iconEmoji: value }))}>
                                <SelectTrigger id="gamification-field-13" className="w-full">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    {BADGE_ICON_OPTIONS.map((icon) => (
                                        <SelectItem key={icon} value={icon}>{icon}</SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="flex-1 space-y-2">
                            <Label htmlFor="gamification-field-14">Name</Label>
                            <Input id="gamification-field-14" value={badgeForm.name} onChange={(e) => setBadgeForm((f) => ({ ...f, name: e.target.value }))} />
                        </div>
                    </div>
                    <div className="space-y-2">
                        <Label htmlFor="gamification-field-15">Description (optional)</Label>
                        <Input id="gamification-field-15" value={badgeForm.description} onChange={(e) => setBadgeForm((f) => ({ ...f, description: e.target.value }))} />
                    </div>
                    <div className="space-y-2">
                        <Label htmlFor="gamification-field-16">What counts</Label>
                        <Select value={badgeForm.eventType} onValueChange={(v) => setBadgeForm((f) => ({ ...f, eventType: v }))}>
                            <SelectTrigger id="gamification-field-16" className="w-full">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {TRIGGER_EVENT_TYPES.map((t) => <SelectItem key={t} value={t}>{eventLabel(t)}</SelectItem>)}
                            </SelectContent>
                        </Select>
                    </div>
                    <p className="text-xs text-muted-foreground">
                        Counts how often the person got points for this. Add a point rule for the same thing, or nobody can earn this badge.
                    </p>
                    <div className="grid gap-4 sm:grid-cols-2">
                        <div className="space-y-2">
                            <Label htmlFor="gamification-field-17">Threshold preset</Label>
                            <Select
                                value={BADGE_THRESHOLD_PRESETS.some((preset) => Number(preset.value) === badgeForm.threshold) ? String(badgeForm.threshold) : "__custom__"}
                                onValueChange={(value) => {
                                    if (value !== "__custom__") setBadgeForm((f) => ({ ...f, threshold: Number(value) }));
                                }}
                            >
                                <SelectTrigger id="gamification-field-17" className="w-full">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    {BADGE_THRESHOLD_PRESETS.map((preset) => (
                                        <SelectItem key={preset.value} value={preset.value}>{preset.label}</SelectItem>
                                    ))}
                                    <SelectItem value="__custom__">Custom count</SelectItem>
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="space-y-2">
                            <Label htmlFor="gamification-field-18">Window</Label>
                            <Select
                                value={badgeForm.windowDays ? String(badgeForm.windowDays) : "__all_time__"}
                                onValueChange={(value) => setBadgeForm((f) => ({ ...f, windowDays: value === "__all_time__" ? "" : Number(value) }))}
                            >
                                <SelectTrigger id="gamification-field-18" className="w-full">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    {BADGE_WINDOW_PRESETS.map((preset) => (
                                        <SelectItem key={preset.value} value={preset.value}>{preset.label}</SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                    </div>
                    <div className="grid gap-4 sm:grid-cols-2">
                        <div className="space-y-2">
                            <Label htmlFor="gamification-field-19">Custom threshold</Label>
                            <Input id="gamification-field-19" type="number" value={badgeForm.threshold} onChange={(e) => setBadgeForm((f) => ({ ...f, threshold: Number(e.target.value) }))} />
                        </div>
                        <div className="space-y-2">
                            <Label htmlFor="gamification-field-20">Custom window days</Label>
                            <Input id="gamification-field-20" type="number" value={badgeForm.windowDays} onChange={(e) => setBadgeForm((f) => ({ ...f, windowDays: e.target.value }))} />
                        </div>
                    </div>
                    <div className="space-y-2">
                        <Label htmlFor="gamification-field-21">Audience</Label>
                        <Select value={badgeForm.audienceScope} onValueChange={(v) => setBadgeForm((f) => ({ ...f, audienceScope: v as AudienceScope }))}>
                            <SelectTrigger id="gamification-field-21" className="w-full">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value="ALL">Everyone</SelectItem>
                                <SelectItem value="INTERNAL">Staff only</SelectItem>
                                <SelectItem value="PARTNER">Partners only</SelectItem>
                            </SelectContent>
                        </Select>
                    </div>
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <Switch checked={badgeForm.isActive} onCheckedChange={(checked) => setBadgeForm((f) => ({ ...f, isActive: checked }))} id="badge-active" />
                        <Label htmlFor="badge-active">Active</Label>
                    </div>
                </div>
            </StandardDialog>
        </div>
    );
}

function TargetChecklist({
    title,
    items,
    selected,
    onToggle,
}: {
    title: string;
    items: TargetOption[];
    selected: string[];
    onToggle: (id: string, checked: boolean) => void;
}) {
    return (
        <div className="min-w-0 rounded-lg border">
            <div className="border-b px-3 py-1.5 text-xs font-semibold text-muted-foreground">{title}</div>
            <div className="max-h-56 divide-y overflow-auto">
                {items.length === 0 ? (
                    <p className="px-3 py-2 text-xs text-muted-foreground">No options found.</p>
                ) : items.map((item) => {
                    const label = item.name || item.legalBusinessName || item.user?.name || item.email || item.id;
                    const description = item.email || item.user?.email;
                    return (
                        <label key={item.id} className="flex min-h-8 items-center gap-2 px-3 py-1 text-sm hover:bg-muted" title={description || undefined}>
                            <Checkbox
                                checked={selected.includes(item.id)}
                                onCheckedChange={(checked) => onToggle(item.id, checked === true)}
                            />
                            <span className="min-w-0 truncate">{label}</span>
                        </label>
                    );
                })}
            </div>
        </div>
    );
}
