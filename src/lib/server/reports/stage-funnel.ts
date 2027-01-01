import { addMoney } from "@/lib/money-sum";
import { query } from "@/lib/db/query";
import { fieldPermissionMap } from "@/lib/server/field-permissions";
import { NO_REPORT_FILTERS, scopedRecordsSql, type ReportFilters } from "@/lib/server/report-scope";
import { deniedTypeIds } from "@/lib/template-actions";

// Pipeline by stage as a real funnel: how many deals ever REACHED each stage, from the stage
// history, not how many sit there today. Each opportunity type has its own stages, so stages with
// the same name are shown as one row; one type can be picked to see it alone.

export type FunnelStage = { id: string; opportunityTypeId: string; name: string; order: number; isWon: boolean; isClosed: boolean };
export type FunnelDeal = { id: string; stageId: string | null; opportunityTypeId: string | null; amount: number | null };
export type FunnelHistory = { opportunityId: string; fromStageId: string | null; toStageId: string | null };

export type FunnelByStageRow = {
  stageId: string | null; // the first of stageIds
  stageIds: string[];
  stage: string;
  order: number;
  count: number; // deals in this stage now
  value: number;
  reached: number; // deals that got to this stage or further (a lost stage: deals lost there)
  isWon: boolean;
  isClosed: boolean;
  isLost: boolean;
  conversionFromFirst: number | null;
  conversionFromPrevious: number | null;
};

const isLostStage = (stage: FunnelStage) => stage.isClosed && !stage.isWon;

type Row = Omit<FunnelByStageRow, "conversionFromFirst" | "conversionFromPrevious"> & { entered: number; reachedAfter: number; reachedBefore: number };

export function calculateStageFunnel(deals: FunnelDeal[], stages: FunnelStage[], history: FunnelHistory[]) {
  const stageById = new Map(stages.map((stage) => [stage.id, stage]));
  const typesInUse = new Set(deals.map((deal) => deal.opportunityTypeId ?? stageById.get(deal.stageId ?? "")?.opportunityTypeId));
  // The path a deal takes: its own type's stages in order, without the lost ones.
  const pathByType = new Map<string, FunnelStage[]>();
  const rows = new Map<string, Row>();
  const keyOf = (stage: FunnelStage) => `${stage.name.trim().toLowerCase()}|${stage.isWon}|${isLostStage(stage)}`;
  for (const stage of [...stages].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))) {
    if (!typesInUse.has(stage.opportunityTypeId)) continue;
    if (!isLostStage(stage)) pathByType.set(stage.opportunityTypeId, [...(pathByType.get(stage.opportunityTypeId) ?? []), stage]);
    const row = rows.get(keyOf(stage));
    if (row) {
      row.stageIds.push(stage.id);
      row.order = Math.min(row.order, stage.order);
    } else {
      rows.set(keyOf(stage), {
        stageId: stage.id, stageIds: [stage.id], stage: stage.name, order: stage.order, count: 0, value: 0, reached: 0,
        isWon: stage.isWon, isClosed: stage.isClosed, isLost: isLostStage(stage), entered: 0, reachedAfter: 0, reachedBefore: 0,
      });
    }
  }

  const visited = new Map<string, Set<string>>();
  for (const entry of history) {
    const set = visited.get(entry.opportunityId) ?? new Set<string>();
    if (entry.fromStageId) set.add(entry.fromStageId);
    if (entry.toStageId) set.add(entry.toStageId);
    visited.set(entry.opportunityId, set);
  }

  const values = { totalValue: 0, openValue: 0, wonValue: 0, lostValue: 0 };
  let unassigned: Row | null = null;
  for (const deal of deals) {
    const amount = Number(deal.amount ?? 0);
    const current = deal.stageId ? stageById.get(deal.stageId) : undefined;
    values.totalValue = addMoney(values.totalValue, amount);
    if (current?.isWon) values.wonValue = addMoney(values.wonValue, amount);
    else if (current && isLostStage(current)) values.lostValue = addMoney(values.lostValue, amount);
    else values.openValue = addMoney(values.openValue, amount);

    const currentRow = current ? rows.get(keyOf(current)) : undefined;
    if (!current || !currentRow) {
      unassigned ??= {
        stageId: null, stageIds: [], stage: "Unassigned", order: Number.MAX_SAFE_INTEGER, count: 0, value: 0, reached: 0,
        isWon: false, isClosed: false, isLost: false, entered: 0, reachedAfter: 0, reachedBefore: 0,
      };
      unassigned.count += 1;
      unassigned.value = addMoney(unassigned.value, amount);
      continue;
    }
    currentRow.count += 1;
    currentRow.value = addMoney(currentRow.value, amount);
    if (currentRow.isLost) currentRow.reached += 1;

    const path = pathByType.get(current.opportunityTypeId) ?? [];
    let furthest = 0; // every deal starts at its type's first stage
    path.forEach((stage, index) => {
      // A deal reopened after being won hasn't reached "won" any more.
      if (stage.id === current.id || (visited.get(deal.id)?.has(stage.id) && (!stage.isWon || current.isWon))) furthest = Math.max(furthest, index);
    });
    const counted = new Set<Row>();
    path.forEach((stage, index) => {
      const row = rows.get(keyOf(stage));
      if (!row || counted.has(row)) return;
      counted.add(row);
      // Shares compare a stage only with deals whose type has that stage, so they stay within 100%.
      row.entered += 1;
      if (index <= furthest) row.reached += 1;
      if (index > 0 && index - 1 <= furthest) {
        row.reachedBefore += 1;
        if (index <= furthest) row.reachedAfter += 1;
      }
    });
  }

  const rank = (row: Row) => (row.stageId === null ? 3 : row.isLost ? 2 : row.isWon ? 1 : 0);
  const sorted = [...rows.values(), ...(unassigned ? [unassigned] : [])].sort((a, b) => rank(a) - rank(b) || a.order - b.order || a.stage.localeCompare(b.stage));
  return {
    totalOpportunities: deals.length,
    ...values,
    rows: sorted.map(({ entered, reachedAfter, reachedBefore, ...row }): FunnelByStageRow => ({
      ...row,
      conversionFromFirst: entered > 0 ? row.reached / entered : null,
      conversionFromPrevious: reachedBefore > 0 ? reachedAfter / reachedBefore : null,
    })),
  };
}

type ReportUser = { id: string; tenantId: string | null; teamId?: string | null; role?: any; permissionTemplates?: any[] | null };

export async function loadStageFunnel(user: ReportUser, filters: ReportFilters = NO_REPORT_FILTERS, opportunityTypeId: string | null = null) {
  if (!user.tenantId) return { ...calculateStageFunnel([], [], []), opportunityTypes: [] as Array<{ id: string; name: string }> };
  const scoped = await scopedRecordsSql(user, "opportunity", filters, `id, "stageId", "opportunityTypeId", amount`);
  const values = [...scoped.values];
  let only = "";
  if (opportunityTypeId) {
    values.push(opportunityTypeId);
    only = ` where "opportunityTypeId" = $${values.length}`;
  }
  const historyValues = [...values, user.tenantId];
  const [deals, history, stages, opportunityTypes] = await Promise.all([
    query<FunnelDeal>(`select * from (${scoped.sql}) deal${only}`, values),
    query<FunnelHistory>(
      `select "opportunityId", "fromStageId", "toStageId" from "OpportunityStageHistory"
       where "tenantId" = $${historyValues.length} and "opportunityId" in (select id from (${scoped.sql}) deal${only})`,
      historyValues,
    ),
    query<FunnelStage & { archivedAt: string | null }>(`select id, "opportunityTypeId", name, "order", "isWon", "isClosed", "archivedAt" from "StageDefinition" where "tenantId" = $1`, [user.tenantId]),
    query<{ id: string; name: string }>(`select id, name from "OpportunityType" where "tenantId" = $1 order by "order", name`, [user.tenantId]),
  ]);
  const visible = deals.map((deal) => (fieldPermissionMap(user as any, "opportunities", deal.opportunityTypeId).amount === "hidden" ? { ...deal, amount: null } : deal));
  // An archived stage shows only when one of these deals is or was in it.
  const used = new Set([...deals.map((deal) => deal.stageId), ...history.flatMap((entry) => [entry.fromStageId, entry.toStageId])]);
  // The list to pick a type from leaves out the ones closed to this person.
  const hidden = new Set(deniedTypeIds(user as any, "opportunities", "view"));
  return { ...calculateStageFunnel(visible, stages.filter((stage) => !stage.archivedAt || used.has(stage.id)), history), opportunityTypes: opportunityTypes.filter((type) => !hidden.has(type.id)) };
}
