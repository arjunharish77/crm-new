"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Trophy } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { useAbortableRequest } from "@/hooks/use-abortable-request";
import { useAuth } from "@/providers/auth-provider";
import { useFeature } from "@/components/auth/feature-gate";
import { PageHeader } from "@/components/layout/page-header";
import { TableSkeleton } from "@/components/common/skeletons";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { SegmentedControl } from "@/components/common/page-tabs";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useUrlState } from "@/hooks/use-url-state";
import { formatCount } from "@/lib/display/format";
import { LEADERBOARD_RANGES, LEADERBOARD_RANGE_LABEL, type LeaderboardAudience, type LeaderboardRange } from "@/lib/gamification";
import type { TargetPeriodType } from "@/lib/targets";
import { cn } from "@/lib/utils";

type LeaderboardRow = {
    // Empty for a partner whose name the workspace hides.
    userId?: string | null;
    teamId?: string;
    name?: string;
    teamName?: string;
    email?: string | null;
    points?: number;
    /** On a target's board: how much of the target is reached, in percent. */
    share?: number;
    level?: { name: string; color: string | null } | null;
};
type BoardTarget = { id: string; name: string; weekly: boolean; monthly: boolean };
type Leaderboard = {
    range?: LeaderboardRange; audience?: LeaderboardAudience; entries: LeaderboardRow[]; targets?: BoardTarget[];
    /** Set on a target's board. */
    target?: BoardTarget; periodType?: TargetPeriodType; label?: string;
};
const WHEN = ["now", "last"] as const;
const POINTS = "points";

const WHO: Record<LeaderboardAudience, string> = { INTERNAL: "Staff, ranked by points.", PARTNER: "Partners, ranked by points.", ALL: "Staff and partners, ranked by points." };
const SCOPES = ["INDIVIDUAL", "TEAM"] as const;
// The top three get a trophy in these colours (with the rank as text too).
const TROPHY_TONE = ["text-amber-500", "text-slate-400", "text-orange-700"];

// Insights › Leaderboard (UI/UX plan §5.17): rank as text ("#1"), not only a medal; your own row
// marked "You"; a load error shows an error, not "no points yet".
export default function LeaderboardPage() {
    const { user } = useAuth();
    const gamificationEnabled = useFeature("gamificationEnabled");
    const [scope, setScope] = useUrlState<(typeof SCOPES)[number]>("scope", "INDIVIDUAL", { allowed: SCOPES });
    // Empty until somebody chooses: the board opens with the period from the workspace's settings.
    const [range, setRange] = useUrlState<LeaderboardRange | "">("range", "", { allowed: LEADERBOARD_RANGES });
    // Empty: ranked by points. Otherwise the target whose share is ranked.
    const [target, setTarget] = useUrlState<string>("target", "");
    const [period, setPeriod] = useUrlState<TargetPeriodType | "">("period", "", { allowed: ["WEEK", "MONTH"] });
    const [when, setWhen] = useUrlState<(typeof WHEN)[number]>("when", "now", { allowed: WHEN });
    const [board, setBoard] = useState<Leaderboard | null>(null);
    const [loading, setLoading] = useState(true);
    const [failed, setFailed] = useState(false);

    const nextSignal = useAbortableRequest();
    // False until the address has been read, so a shared link asks once, with its choices.
    const [ready, setReady] = useState(false);
    useEffect(() => { setReady(true); }, []);
    const fetchLeaderboard = useCallback(async () => {
        if (!ready) return;
        const signal = nextSignal();
        setLoading(true);
        setFailed(false);
        try {
            const params = new URLSearchParams({ scope, ...(target ? { target, when, ...(period ? { period } : {}) } : range ? { range } : {}) });
            setBoard(await apiFetch<Leaderboard>(`/gamification/leaderboard?${params.toString()}`, { signal }));
        } catch (error: any) {
            // The target was taken off the board, or a link names one that never was on it.
            if (!signal.aborted && target && error?.status === 404) return setTarget("");
            if (!signal.aborted) setFailed(true);
        } finally {
            if (!signal.aborted) setLoading(false);
        }
    }, [ready, scope, range, target, period, when, nextSignal, setTarget]);
    useEffect(() => { fetchLeaderboard(); }, [fetchLeaderboard]);

    if (!gamificationEnabled) {
        return <EmptyState title="Gamification isn't turned on" description="Ask an admin to turn on the Gamification module." />;
    }

    const rows = board?.entries ?? [];
    const isMine = (row: LeaderboardRow) => (scope === "INDIVIDUAL" ? !!row.userId && row.userId === user?.id : !!row.teamId && row.teamId === (user as any)?.teamId);

    return (
        <div className="min-w-0 max-w-[1080px]">
            <PageHeader
                title="Leaderboard"
                description={!board ? undefined : board.target ? "Staff, ranked by how much of their target they reached." : board.audience ? WHO[board.audience] : undefined}
                secondaryActions={<Button variant="outline" asChild><Link href="/dashboard/my-points">My points</Link></Button>}
            />
            <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <SegmentedControl label="Rank" value={scope} onChange={setScope} options={[{ value: "INDIVIDUAL", label: "People" }, { value: "TEAM", label: "Teams" }]} />
                <div className="flex flex-wrap items-center gap-2">
                    {board?.targets?.length || target ? (
                        <Select value={target || POINTS} onValueChange={(value) => setTarget(value === POINTS ? "" : value)}>
                            <SelectTrigger className="w-56" aria-label="Ranked by"><SelectValue placeholder="Ranked by" /></SelectTrigger>
                            <SelectContent>
                                <SelectItem value={POINTS}>Points</SelectItem>
                                {(board?.targets ?? []).map((item) => <SelectItem key={item.id} value={item.id}>Target: {item.name}</SelectItem>)}
                            </SelectContent>
                        </Select>
                    ) : null}
                    {!target ? <SegmentedControl label="Period" value={range || board?.range || ""} onChange={setRange} options={LEADERBOARD_RANGES.map((value) => ({ value, label: LEADERBOARD_RANGE_LABEL[value] }))} /> : (
                        <>
                            {board?.target?.weekly && board.target.monthly ? <SegmentedControl label="Week or month" value={board.periodType ?? "MONTH"} onChange={setPeriod} options={[{ value: "WEEK", label: "Week" }, { value: "MONTH", label: "Month" }]} /> : null}
                            <SegmentedControl label="Which one" value={when} onChange={setWhen} options={[{ value: "now", label: board?.periodType === "WEEK" ? "This week" : "This month" }, { value: "last", label: board?.periodType === "WEEK" ? "Last week" : "Last month" }]} />
                        </>
                    )}
                </div>
            </div>

            {loading ? (
                <TableSkeleton rows={6} columns={2} />
            ) : failed ? (
                <ErrorState description="The leaderboard couldn't be loaded." onRetry={fetchLeaderboard} />
            ) : rows.length === 0 ? (
                board?.target ? <EmptyState icon={<Trophy />} title={`Nobody has a number for ${board.label ?? "this period"}`} description="People appear here once this target has a number for them." /> : <EmptyState icon={<Trophy />} title="No points yet in this period" description="Rankings appear once points are awarded. Try a longer period." />
            ) : (
                <>
                <ol className="divide-y rounded-xl border bg-card">
                    {rows.map((row, index) => {
                        const mine = isMine(row);
                        const name = scope === "INDIVIDUAL" ? row.name : row.teamName;
                        return (
                            <li key={row.userId ?? row.teamId ?? index} className={cn("flex items-center gap-3 px-3 py-2.5", mine && "bg-selected")} aria-current={mine ? "true" : undefined}>
                                <span className="flex w-12 shrink-0 items-center gap-1 text-sm font-semibold tabular-nums">
                                    {index < 3 ? <Trophy className={cn("size-4", TROPHY_TONE[index])} aria-hidden /> : null}
                                    #{index + 1}
                                </span>
                                {scope === "INDIVIDUAL" ? (
                                    <Avatar className="size-8 shrink-0"><AvatarFallback className="bg-muted text-sm font-medium">{(name || "?").charAt(0).toUpperCase()}</AvatarFallback></Avatar>
                                ) : null}
                                <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-1.5">
                                        <span className="truncate text-sm font-medium">{name || "Unknown"}</span>
                                        {mine ? <Badge tone="info">You</Badge> : null}
                                    </div>
                                    {row.email ? <div className="truncate text-xs text-muted-foreground">{row.email}</div> : null}
                                </div>
                                {row.level ? (
                                    <span className="flex min-w-0 max-w-28 items-center gap-1.5 text-xs text-muted-foreground sm:max-w-48" title={row.level.name}>
                                        <span className="size-2.5 shrink-0 rounded-full border" style={{ backgroundColor: row.level.color ?? "transparent" }} aria-hidden />
                                        <span className="truncate"><span className="sr-only">Level </span>{row.level.name}</span>
                                    </span>
                                ) : null}
                                <span className="shrink-0 text-sm font-semibold tabular-nums">{board?.target ? `${formatCount(row.share ?? 0)}%` : `${formatCount(row.points ?? 0)} pts`}</span>
                            </li>
                        );
                    })}
                </ol>
                <p className="mt-2 text-xs text-muted-foreground">
                    {board?.target ? `Share of the target reached in ${board.label}.` : "Points spent on rewards in this period are taken off."}{rows.some((row) => row.level) ? " A level counts every point a person ever earned." : ""}
                </p>
                </>
            )}
        </div>
    );
}
