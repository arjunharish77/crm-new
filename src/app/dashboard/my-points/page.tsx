"use client";

import { useConfirm } from "@/components/common/dialogs-provider";
import { ErrorState } from "@/components/common/error-state";
import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { PageHeader } from "@/components/layout/page-header";
import Link from "next/link";
import { Award, Copy } from "lucide-react";
import { toast } from "sonner";
import { TableSkeleton } from "@/components/common/skeletons";
import { EmptyState } from "@/components/common/empty-state";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { cn } from "@/lib/utils";
import { formatMoney } from "@/lib/display/format";
import { humanizeEnum } from "@/lib/display/status";
import { useFeature } from "@/components/auth/feature-gate";
import type { LevelProgress } from "@/lib/gamification";

type LedgerEntry = {
    id: string;
    points: number;
    entryType: string;
    triggerEvent: string | null;
    createdAt: string;
};

type UserBadgeRow = {
    id: string;
    earnedAt: string;
    Badge: { name: string; description: string | null; iconEmoji: string } | null;
};

type RewardCatalogItem = {
    key?: string;
    name: string;
    pointsCost: number;
    rewardType: "MONETARY" | "THIRD_PARTY_REWARD" | "INTERNAL_PERK";
    monetaryAmount?: number | null;
    thirdPartyProvider?: string | null;
    isActive?: boolean;
};

type Redemption = {
    id: string;
    rewardName: string | null;
    redemptionType: string;
    pointsRedeemed: number;
    status: "REQUESTED" | "FULFILLED" | "FAILED";
    failureReason: string | null;
    // What an admin typed at "Mark fulfilled": a voucher code or a reference.
    thirdPartyReference?: string | null;
    createdAt: string;
};

type PointsReview = { id: string; ruleName: string; points: number; status: "PENDING" | "REJECTED"; note: string | null; createdAt: string };
type PointsData = { ledger: LedgerEntry[]; balance: number; /** What can be spent now, and what waits for a target's week or month to close. */ redeemable?: number; waiting?: number; earned?: number; level?: LevelProgress | null; reviews?: PointsReview[] };
const NO_POINTS: PointsData = { ledger: [], balance: 0 };

const REDEMPTION_STATUS: Record<Redemption["status"], { label: string; tone: "warning" | "success" | "danger" }> = {
    REQUESTED: { label: "Waiting for an admin", tone: "warning" },
    FULFILLED: { label: "Fulfilled", tone: "success" },
    FAILED: { label: "Failed", tone: "danger" },
};
const LEDGER_LABEL: Record<string, string> = {
    REDEEMED: "Reward redeemed",
    REDEMPTION_FAILED_REFUND: "Refund for a declined reward",
    MANUAL_ADJUSTMENT: "Adjusted by an admin",
    TARGET_REACHED: "Target reached",
    TARGET_TAKEN_BACK: "Taken back: a target's number dropped",
    EARNED: "Points earned",
};
const REWARD_TYPE_LABEL: Record<RewardCatalogItem["rewardType"], string> = {
    MONETARY: "Cash",
    THIRD_PARTY_REWARD: "Gift card or voucher",
    INTERNAL_PERK: "Perk",
};

// Insights › My points (UI/UX plan §5.17): a load error shows an error, never a balance of 0;
// redeeming confirms the cost first; with nothing to show yet, one empty state, not five.
export default function MyPointsPage() {
    const gamificationEnabled = useFeature("gamificationEnabled");
    const [ledger, setLedger] = useState<LedgerEntry[]>([]);
    const [balance, setBalance] = useState(0);
    const [redeemable, setRedeemable] = useState(0);
    const [waiting, setWaiting] = useState(0);
    const [earned, setEarned] = useState(0);
    const [level, setLevel] = useState<LevelProgress | null>(null);
    const [reviews, setReviews] = useState<PointsReview[]>([]);
    const [badges, setBadges] = useState<UserBadgeRow[]>([]);
    const [rewards, setRewards] = useState<RewardCatalogItem[]>([]);
    const [redemptions, setRedemptions] = useState<Redemption[]>([]);
    const [redeemingKey, setRedeemingKey] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    // The balance couldn't be loaded: show an error, not a balance of 0 (UI/UX plan §5.17).
    const [pointsFailed, setPointsFailed] = useState(false);
    const confirm = useConfirm();

    const fetchAll = () => {
        setLoading(true);
        setPointsFailed(false);
        Promise.all([
            apiFetch<PointsData>("/gamification/me/points").catch(() => { setPointsFailed(true); return NO_POINTS; }),
            apiFetch<UserBadgeRow[]>("/gamification/me/badges").catch(() => []),
            apiFetch<RewardCatalogItem[]>("/gamification/rewards").catch(() => []),
            apiFetch<Redemption[]>("/gamification/me/redemptions").catch(() => []),
        ])
            .then(([pointsData, badgesData, settingsData, redemptionsData]) => {
                setLedger(pointsData.ledger ?? []);
                setBalance(pointsData.balance ?? 0);
                setRedeemable(pointsData.redeemable ?? pointsData.balance ?? 0);
                setWaiting(pointsData.waiting ?? 0);
                setEarned(pointsData.earned ?? 0);
                setLevel(pointsData.level ?? null);
                setReviews(pointsData.reviews ?? []);
                setBadges(Array.isArray(badgesData) ? badgesData : []);
                setRewards(Array.isArray(settingsData) ? settingsData.filter((reward) => reward.isActive !== false) : []);
                setRedemptions(Array.isArray(redemptionsData) ? redemptionsData : []);
            })
            .catch(() => setPointsFailed(true))
            .finally(() => setLoading(false));
    };

    useEffect(() => {
        fetchAll();
    }, []);

    const handleRedeem = async (reward: RewardCatalogItem, index: number) => {
        const cost = Number(reward.pointsCost ?? 0);
        const ok = await confirm({
            title: `Redeem ${reward.name}?`,
            description: `It costs ${cost.toLocaleString()} points, leaving you ${(balance - cost).toLocaleString()}. The points are taken now and given back if an admin turns the request down.`,
            confirmLabel: `Redeem for ${cost.toLocaleString()} points`,
        });
        if (!ok) return;
        const catalogItemKey = reward.key || `${reward.rewardType}:${reward.name}:${index}`;
        setRedeemingKey(catalogItemKey);
        try {
            await apiFetch("/gamification/me/redemptions", {
                method: "POST",
                body: JSON.stringify({
                    catalogItemKey,
                    rewardName: reward.name,
                    redemptionType: reward.rewardType,
                    notes: "",
                }),
            });
            toast.success(`${reward.name} requested`);
            fetchAll();
        } catch (error: any) {
            toast.error(error.message || "Failed to request redemption");
        } finally {
            setRedeemingKey(null);
        }
    };

    const copyCode = (code: string) => navigator.clipboard.writeText(code)
        .then(() => toast.success("Code copied"), () => toast.error("The code couldn't be copied. Select it and copy it yourself."));

    if (!gamificationEnabled) {
        return <EmptyState title="Gamification isn't turned on" description="Ask an admin to turn on the Gamification module." />;
    }

    const nothingYet = rewards.length === 0 && redemptions.length === 0 && badges.length === 0 && ledger.length === 0 && reviews.length === 0;

    return (
        <div className="min-w-0 max-w-[1080px]">
            <PageHeader
                title="My points"
                description="Points you've earned, rewards you can redeem, and badges."
                secondaryActions={<Button variant="outline" asChild><Link href="/dashboard/leaderboard">Leaderboard</Link></Button>}
            />

            {loading ? (
                <TableSkeleton rows={4} columns={2} hasToolbar={false} />
            ) : pointsFailed ? (
                <ErrorState description="Your points couldn't be loaded." onRetry={fetchAll} />
            ) : (
                <div className="space-y-4">
                    <div className="grid gap-4 rounded-xl border bg-card p-4 sm:grid-cols-2">
                        <div className="min-w-0">
                            <p className="text-sm text-muted-foreground">Your balance</p>
                            <p className="mt-1 text-2xl font-semibold tabular-nums">{balance.toLocaleString()} <span className="text-base font-normal text-muted-foreground">points</span></p>
                            {waiting > 0 ? <p className="mt-1 text-xs text-muted-foreground">{redeemable.toLocaleString()} can be redeemed now. {waiting.toLocaleString()} from targets can be redeemed once their week or month has closed.</p> : null}
                        </div>
                        {level ? <LevelCard level={level} earned={earned} /> : null}
                    </div>

                    {reviews.length > 0 ? (
                        <section aria-labelledby="reviews-heading">
                            <h2 id="reviews-heading" className="mb-2 text-sm font-semibold">Points for approval</h2>
                            <ul className="divide-y rounded-xl border bg-card">
                                {reviews.map((review) => (
                                    <li key={review.id} className="flex items-center justify-between gap-4 p-3">
                                        <div className="min-w-0">
                                            <p className="break-words text-sm font-medium">{review.ruleName}</p>
                                            <p className="text-xs text-muted-foreground">{formatWorkspaceDateTime(review.createdAt)}</p>
                                            {review.note ? <p className="break-words text-xs text-destructive">{review.note}</p> : null}
                                        </div>
                                        <div className="shrink-0 text-right">
                                            <Badge tone={review.status === "PENDING" ? "warning" : "danger"}>{review.status === "PENDING" ? "Waiting for approval" : "Not approved"}</Badge>
                                            <p className="mt-1 text-xs tabular-nums text-muted-foreground">{review.points.toLocaleString()} pts</p>
                                        </div>
                                    </li>
                                ))}
                            </ul>
                            <p className="mt-2 text-xs text-muted-foreground">Big amounts need a yes from your manager or an admin. They join your balance once they are approved.</p>
                        </section>
                    ) : null}

                    {nothingYet ? (
                        <EmptyState icon={<Award />} title="Nothing here yet" description="Points, badges and rewards appear here as you work leads and opportunities and an admin sets up rewards." />
                    ) : null}

                    {rewards.length > 0 ? (
                        <section aria-labelledby="rewards-heading">
                            <h2 id="rewards-heading" className="mb-3 text-sm font-semibold">Rewards</h2>
                            <div className="grid gap-3 sm:grid-cols-2 md:grid-cols-3">
                                {rewards.map((reward, index) => {
                                    const catalogItemKey = reward.key || `${reward.rewardType}:${reward.name}:${index}`;
                                    const cost = Number(reward.pointsCost ?? 0);
                                    const canRedeem = redeemable >= cost;
                                    return (
                                        <div key={catalogItemKey} className="flex flex-col rounded-xl border bg-card p-4">
                                            <div className="flex items-start justify-between gap-3">
                                                <div className="min-w-0">
                                                    <p className="break-words text-sm font-semibold">{reward.name}</p>
                                                    <p className="mt-0.5 text-xs text-muted-foreground">{REWARD_TYPE_LABEL[reward.rewardType] ?? reward.rewardType}</p>
                                                </div>
                                                <Badge tone="neutral" className="shrink-0 tabular-nums">{cost.toLocaleString()} pts</Badge>
                                            </div>
                                            {reward.monetaryAmount ? <p className="mt-2 text-xs text-muted-foreground">Value: {formatMoney(reward.monetaryAmount)}</p> : null}
                                            {reward.thirdPartyProvider ? <p className="mt-1 text-xs text-muted-foreground">From {reward.thirdPartyProvider}</p> : null}
                                            <div className="mt-auto pt-4">
                                                <Button
                                                    className="w-full"
                                                    size="sm"
                                                    variant={canRedeem ? "default" : "outline"}
                                                    disabled={!canRedeem}
                                                    isLoading={redeemingKey === catalogItemKey}
                                                    onClick={() => handleRedeem(reward, index)}
                                                >
                                                    {canRedeem ? "Redeem" : balance >= cost ? "Waiting for a target to close" : `${(cost - balance).toLocaleString()} more points needed`}
                                                </Button>
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        </section>
                    ) : null}

                    {redemptions.length > 0 ? (
                        <section aria-labelledby="redemptions-heading">
                            <h2 id="redemptions-heading" className="mb-3 text-sm font-semibold">Your redemptions</h2>
                            <ul className="divide-y rounded-xl border bg-card">
                                {redemptions.slice(0, 10).map((redemption) => {
                                    const status = REDEMPTION_STATUS[redemption.status];
                                    return (
                                        <li key={redemption.id} className="flex items-center justify-between gap-4 p-3">
                                            <div className="min-w-0">
                                                <p className="break-words text-sm font-medium">{redemption.rewardName ?? redemption.redemptionType}</p>
                                                <p className="text-xs text-muted-foreground">{formatWorkspaceDateTime(redemption.createdAt)}</p>
                                                {redemption.failureReason ? <p className="text-xs text-destructive">{redemption.failureReason}</p> : null}
                                                {redemption.status === "FULFILLED" && redemption.thirdPartyReference ? (
                                                    <p className="mt-0.5 flex min-w-0 items-center gap-1 text-xs">
                                                        <span className="min-w-0 break-all">Code or reference: <span className="select-all font-mono font-medium">{redemption.thirdPartyReference}</span></span>
                                                        <IconButton label="Copy code" onClick={() => copyCode(redemption.thirdPartyReference!)}><Copy className="size-3.5" /></IconButton>
                                                    </p>
                                                ) : null}
                                            </div>
                                            <div className="shrink-0 text-right">
                                                <Badge tone={status?.tone ?? "neutral"}>{status?.label ?? redemption.status}</Badge>
                                                <p className="mt-1 text-xs tabular-nums text-muted-foreground">−{redemption.pointsRedeemed.toLocaleString()} pts</p>
                                            </div>
                                        </li>
                                    );
                                })}
                            </ul>
                        </section>
                    ) : null}

                    {badges.length > 0 ? (
                        <section aria-labelledby="badges-heading">
                            <h2 id="badges-heading" className="mb-3 text-sm font-semibold">Badges</h2>
                            <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
                                {badges.map((userBadge) => (
                                    <li key={userBadge.id}>
                                        <Tooltip>
                                            <TooltipTrigger asChild>
                                                <div tabIndex={userBadge.Badge?.description ? 0 : undefined} className="rounded-xl border bg-card p-4 text-center">
                                                    <p className="text-2xl leading-none" aria-hidden>{userBadge.Badge?.iconEmoji ?? "🏆"}</p>
                                                    <p className="mt-2 break-words text-sm font-medium">{userBadge.Badge?.name}</p>
                                                    <p className="text-xs text-muted-foreground">{formatWorkspaceDateTime(userBadge.earnedAt)}</p>
                                                </div>
                                            </TooltipTrigger>
                                            {userBadge.Badge?.description ? <TooltipContent>{userBadge.Badge.description}</TooltipContent> : null}
                                        </Tooltip>
                                    </li>
                                ))}
                            </ul>
                        </section>
                    ) : null}

                    {ledger.length > 0 ? (
                        <section aria-labelledby="ledger-heading">
                            <h2 id="ledger-heading" className="mb-3 text-sm font-semibold">Recent points</h2>
                            <ul className="divide-y rounded-xl border bg-card">
                                {ledger.slice(0, 20).map((entry) => (
                                    <li key={entry.id} className="flex items-center justify-between gap-4 p-3">
                                        <div className="min-w-0">
                                            <p className="break-words text-sm font-medium">{LEDGER_LABEL[entry.triggerEvent ?? ""] ?? LEDGER_LABEL[entry.entryType] ?? humanizeEnum(entry.triggerEvent ?? entry.entryType)}</p>
                                            <p className="text-xs text-muted-foreground">{formatWorkspaceDateTime(entry.createdAt)}</p>
                                        </div>
                                        <span className={cn("shrink-0 text-sm font-semibold tabular-nums", entry.points < 0 ? "text-destructive" : "text-status-success-foreground")}>
                                            {entry.points > 0 ? "+" : entry.points < 0 ? "−" : ""}{Math.abs(entry.points).toLocaleString()}
                                        </span>
                                    </li>
                                ))}
                            </ul>
                        </section>
                    ) : null}
                </div>
            )}
        </div>
    );
}

// The level counts every point earned; the line under it says so, because the balance beside it goes down.
function LevelCard({ level, earned }: { level: LevelProgress; earned: number }) {
    return (
        <div className="min-w-0">
            <p className="text-sm text-muted-foreground">Your level</p>
            <p className="mt-1 flex min-w-0 items-center gap-2 text-base font-semibold">
                {level.current ? <span className="size-3 shrink-0 rounded-full border" style={{ backgroundColor: level.current.color ?? "transparent" }} aria-hidden /> : null}
                <span className="truncate">{level.current?.name ?? "No level yet"}</span>
            </p>
            {level.next ? (
                <>
                    <div role="progressbar" aria-label={`Way to ${level.next.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={level.progress} className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                        <div className="h-full rounded-full bg-primary" style={{ width: `${level.progress}%` }} />
                    </div>
                    <p className="mt-1.5 text-xs">{level.toNext.toLocaleString()} more points to reach {level.next.name}</p>
                </>
            ) : <p className="mt-1.5 text-xs">This is the highest level.</p>}
            <p className="mt-0.5 text-xs text-muted-foreground">Counts all {earned.toLocaleString()} points you have earned. Spending points doesn&apos;t lower it.</p>
        </div>
    );
}
