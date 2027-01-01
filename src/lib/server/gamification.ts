import { archiveItemForTenant } from "@/lib/server/archive-items";
import { assertFeatureEnabled, isFeatureEnabledForTenant } from "@/lib/server/entitlements";
import { randomUUID } from "crypto";
import { createAuditLog, automationConditionMatches } from "@/lib/server/crm";
import { conditionTimeZone, getTenantTodayRange } from "@/lib/server/date-format";
import { userMatchesTargetingConfig, type ParticipantConfig } from "@/lib/server/partner-access";
import { query, queryOne, jsonbParam, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { bestEffort } from "@/lib/db/transaction-safety";
import { createUserNotification } from "@/lib/server/notifications";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";

type TenantUser = {
  id: string;
  tenantId: string | null;
  isPlatformAdmin?: boolean;
  role?: { permissions?: any } | string | null;
};

export type GamificationRuleInput = {
  name: string;
  triggerEventType: string;
  audienceScope?: "INTERNAL" | "PARTNER" | "ALL";
  conditions?: Record<string, unknown>;
  pointsAwarded: number;
  priority?: number;
  isActive?: boolean;
};

export type GamificationSettingsInput = {
  levels?: unknown[];
  leaderboardConfig?: Record<string, unknown>;
  redemptionCatalog?: unknown[];
  antiGamingRules?: Record<string, unknown>;
  participantConfig?: ParticipantConfig | null;
};

type RedemptionCatalogItem = {
  key?: string;
  name: string;
  pointsCost: number;
  rewardType: "MONETARY" | "THIRD_PARTY_REWARD" | "INTERNAL_PERK";
  monetaryAmount?: number | null;
  thirdPartyProvider?: string | null;
  isActive?: boolean;
};

export type GamificationRedemptionInput = {
  catalogItemKey?: string | null;
  rewardName?: string | null;
  redemptionType?: "MONETARY" | "THIRD_PARTY_REWARD" | "INTERNAL_PERK";
  pointsRedeemed?: number;
  monetaryAmount?: number | null;
  thirdPartyProvider?: string | null;
  notes?: string | null;
};

const UPDATABLE_FIELDS = [
  "name",
  "triggerEventType",
  "audienceScope",
  "conditions",
  "pointsAwarded",
  "priority",
  "isActive",
] as const;

const DEFAULT_LEVELS = [
  { name: "Rookie", minPoints: 0, color: "#64748b" },
  { name: "Builder", minPoints: 500, color: "#2563eb" },
  { name: "Closer", minPoints: 1500, color: "#16a34a" },
  { name: "Champion", minPoints: 3000, color: "#f59e0b" },
];

const DEFAULT_LEADERBOARD_CONFIG = {
  scope: "INTERNAL",
  period: "MONTHLY",
  includePartners: false,
  anonymizePartners: true,
};

const DEFAULT_ANTI_GAMING_RULES = {
  maxPointsPerUserPerDay: 500,
  duplicateEventWindowMinutes: 30,
  requireManagerReviewAbovePoints: 1000,
};

const DEFAULT_PARTICIPANT_CONFIG: ParticipantConfig = {
  mode: "ALL",
  userIds: [],
  teamIds: [],
  salesGroupIds: [],
  partnerOrganizationIds: [],
};

// Unguarded reader for callers that already checked the module (e.g. the per-save hot path);
// routes use getGamificationSettingsForTenant, which checks first.
export async function readGamificationSettings(user: TenantUser, client?: Queryable) {
  if (!user.tenantId) return null;
  const data = await queryOne<any>(
    `select id, "tenantId", levels, "leaderboardConfig", "redemptionCatalog", "antiGamingRules",
            "participantConfig", "createdAt", "updatedAt"
     from "GamificationSettings"
     where "tenantId" = $1
     limit 1`,
    [user.tenantId],
    client,
  );
  return data ?? {
    levels: DEFAULT_LEVELS,
    leaderboardConfig: DEFAULT_LEADERBOARD_CONFIG,
    redemptionCatalog: [],
    antiGamingRules: DEFAULT_ANTI_GAMING_RULES,
    participantConfig: DEFAULT_PARTICIPANT_CONFIG,
  };
}

export async function getGamificationSettingsForTenant(user: TenantUser) {
  await assertFeatureEnabled(user.tenantId, "gamificationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return readGamificationSettings(user);
}

export async function upsertGamificationSettingsForTenant(user: TenantUser, input: GamificationSettingsInput) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertFeatureEnabled(user.tenantId, "gamificationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const existing = await readGamificationSettings(user);
  const now = new Date().toISOString();
  const payload = {
    levels: jsonbParam(Array.isArray(input.levels) ? input.levels : DEFAULT_LEVELS),
    leaderboardConfig: input.leaderboardConfig ?? DEFAULT_LEADERBOARD_CONFIG,
    redemptionCatalog: jsonbParam(Array.isArray(input.redemptionCatalog) ? input.redemptionCatalog : []),
    antiGamingRules: input.antiGamingRules ?? DEFAULT_ANTI_GAMING_RULES,
    participantConfig: normalizeParticipantConfig(input.participantConfig),
    updatedBy: user.id,
    updatedAt: now,
  };

  const existingId = (existing as any)?.id;
  if (existingId) {
    const data = await queryOne<any>(
      `update "GamificationSettings"
       set levels = $1, "leaderboardConfig" = $2, "redemptionCatalog" = $3, "antiGamingRules" = $4,
           "participantConfig" = $5, "updatedBy" = $6, "updatedAt" = $7
       where "tenantId" = $8
       returning id, "tenantId", levels, "leaderboardConfig", "redemptionCatalog", "antiGamingRules",
                 "participantConfig", "createdAt", "updatedAt"`,
      [
        payload.levels,
        payload.leaderboardConfig,
        payload.redemptionCatalog,
        payload.antiGamingRules,
        payload.participantConfig,
        payload.updatedBy,
        payload.updatedAt,
        user.tenantId,
      ],
    );
    if (!data) throw new Error("GAMIFICATION_SETTINGS_NOT_FOUND");
    await createAuditLog(user as any, "UPDATE", "GAMIFICATION_SETTINGS", data.id, existing, data, null);
    return data;
  }

  const data = await queryOne<any>(
    `insert into "GamificationSettings"
      (id, "tenantId", levels, "leaderboardConfig", "redemptionCatalog", "antiGamingRules",
       "participantConfig", "updatedBy", "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
     returning id, "tenantId", levels, "leaderboardConfig", "redemptionCatalog", "antiGamingRules",
               "participantConfig", "createdAt", "updatedAt"`,
    [
      randomUUID(),
      user.tenantId,
      payload.levels,
      payload.leaderboardConfig,
      payload.redemptionCatalog,
      payload.antiGamingRules,
      payload.participantConfig,
      payload.updatedBy,
      now,
    ],
  );
  if (!data) throw new Error("GAMIFICATION_SETTINGS_INSERT_FAILED");
  await createAuditLog(user as any, "CREATE", "GAMIFICATION_SETTINGS", data.id, null, data, null);
  return data;
}

function normalizeParticipantConfig(config?: ParticipantConfig | null): ParticipantConfig {
  const mode = config?.mode === "SELECTED" ? "SELECTED" : "ALL";
  return {
    mode,
    userIds: Array.isArray(config?.userIds) ? config.userIds.filter(Boolean) : [],
    teamIds: Array.isArray(config?.teamIds) ? config.teamIds.filter(Boolean) : [],
    salesGroupIds: Array.isArray(config?.salesGroupIds) ? config.salesGroupIds.filter(Boolean) : [],
    partnerOrganizationIds: Array.isArray(config?.partnerOrganizationIds) ? config.partnerOrganizationIds.filter(Boolean) : [],
  };
}

export async function isUserIncludedInGamification(user: TenantUser, targetUserId: string, client?: Queryable) {
  if (!user.tenantId) return false;
  const settings = await readGamificationSettings(user, client);
  return userMatchesTargetingConfig(user.tenantId, targetUserId, settings?.participantConfig, "ALL", client);
}

export async function listGamificationRulesForTenant(user: TenantUser) {
  if (!user.tenantId) return [];
  await assertFeatureEnabled(user.tenantId, "gamificationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return query<any>(
    `select id, "tenantId", name, "triggerEventType", "audienceScope", conditions, "pointsAwarded",
            priority, "isActive", "createdAt", "updatedAt"
     from "GamificationRule"
     where "tenantId" = $1 and "deletedAt" is null
     order by priority desc, "createdAt" desc`,
    [user.tenantId],
  );
}

export async function createGamificationRuleForTenant(user: TenantUser, input: GamificationRuleInput) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertFeatureEnabled(user.tenantId, "gamificationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const now = new Date().toISOString();
  const data = await queryOne<any>(
    `insert into "GamificationRule"
      (id, "tenantId", name, "triggerEventType", "audienceScope", conditions, "pointsAwarded",
       priority, "isActive", "createdBy", "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
     returning id, "tenantId", name, "triggerEventType", "audienceScope", conditions, "pointsAwarded",
               priority, "isActive", "createdAt", "updatedAt"`,
    [
      randomUUID(),
      user.tenantId,
      input.name,
      input.triggerEventType,
      input.audienceScope ?? "ALL",
      input.conditions ?? {},
      input.pointsAwarded,
      input.priority ?? 0,
      input.isActive ?? true,
      user.id,
      now,
    ],
  );
  if (!data) throw new Error("GAMIFICATION_RULE_INSERT_FAILED");
  await createAuditLog(user as any, "CREATE", "GAMIFICATION_RULE", data.id, null, data, null);
  return data;
}

export async function updateGamificationRuleForTenant(
  user: TenantUser,
  id: string,
  input: Partial<GamificationRuleInput>
) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertFeatureEnabled(user.tenantId, "gamificationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const existing = await queryOne<any>(
    `select id, "tenantId", name, "triggerEventType", "audienceScope", conditions, "pointsAwarded",
            priority, "isActive", "createdAt", "updatedAt"
     from "GamificationRule"
     where "tenantId" = $1 and id = $2 and "deletedAt" is null
     limit 1`,
    [user.tenantId, id],
  );
  if (!existing) return null;

  const updatePayload: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  for (const key of UPDATABLE_FIELDS) {
    if (input[key] !== undefined) updatePayload[key] = input[key];
  }

  const columns = Object.keys(updatePayload);
  const values = columns.map((column) => updatePayload[column]);
  const assignments = columns.map((column, index) => `"${column}" = $${index + 1}`).join(", ");
  const data = await queryOne<any>(
    `update "GamificationRule"
     set ${assignments}
     where "tenantId" = $${columns.length + 1} and id = $${columns.length + 2} and "deletedAt" is null
     returning id, "tenantId", name, "triggerEventType", "audienceScope", conditions, "pointsAwarded",
               priority, "isActive", "createdAt", "updatedAt"`,
    [...values, user.tenantId, id],
  );
  if (!data) return null;
  await createAuditLog(user as any, "UPDATE", "GAMIFICATION_RULE", data.id, existing, data, null);
  return data;
}

export async function deleteGamificationRuleForTenant(user: TenantUser, id: string) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertFeatureEnabled(user.tenantId, "gamificationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const existing = await queryOne<any>(
    `select id, "tenantId", name, "triggerEventType", "audienceScope", conditions, "pointsAwarded",
            priority, "isActive", "createdAt", "updatedAt"
     from "GamificationRule"
     where "tenantId" = $1 and id = $2 and "deletedAt" is null
     limit 1`,
    [user.tenantId, id],
  );
  if (!existing) return null;

  // Delete archives the rule (decision 31): it stops applying to new events at once and can be
  // restored for 30 days; what it already awarded is unchanged, and a rule something was awarded
  // under is never purged.
  const archived = await archiveItemForTenant(user as any, "gamification-rule", id);
  return { ...existing, purgeAfter: archived.purgeAfter };
}

// Deliberately different resolution semantics from commission's first-match-wins:
// gamification points are additive, not a zero-sum payout, so EVERY active matching
// rule fires and contributes its points — a "base points" rule and a "bonus" rule
// can both award on the same event. Exported for direct testing.
export function ruleMatchesAudience(rule: { audienceScope: string }, isPartnerUser: boolean): boolean {
  if (rule.audienceScope === "ALL") return true;
  if (rule.audienceScope === "PARTNER") return isPartnerUser;
  if (rule.audienceScope === "INTERNAL") return !isPartnerUser;
  return false;
}

export async function resolveMatchingGamificationRules(
  tenantId: string,
  params: { triggerEventType: string; isPartnerUser: boolean; record: Record<string, unknown> },
  client?: Queryable,
) {
  const rules = await query<any>(
    `select id, "tenantId", name, "triggerEventType", "audienceScope", conditions, "pointsAwarded",
            priority, "isActive", "createdAt", "updatedAt"
     from "GamificationRule"
     where "tenantId" = $1 and "triggerEventType" = $2 and "isActive" = true and "deletedAt" is null`,
    [tenantId, params.triggerEventType],
    client,
  );
  const timeZone = await conditionTimeZone(tenantId, rules.map((rule: any) => rule.conditions), client);
  return rules.filter(
    (rule: any) =>
      ruleMatchesAudience(rule, params.isPartnerUser) &&
      automationConditionMatches(params.record, (rule.conditions ?? {}) as Record<string, unknown>, timeZone)
  );
}

export async function writeGamificationPointsLedgerEntry(
  user: TenantUser,
  input: {
    /** The review's id for points a manager approved: one review can never give points twice. */
    id?: string;
    userId: string;
    gamificationRuleId?: string | null;
    points: number;
    entryType: "EARNED" | "MANUAL_ADJUSTMENT" | "REDEEMED";
    sourceEntityType?: string | null;
    sourceEntityId?: string | null;
    triggerEvent?: string | null;
    redemptionId?: string | null;
  },
  client?: Queryable,
) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const data = await queryOne<any>(
    `insert into "GamificationPointsLedger"
      (id, "tenantId", "userId", "gamificationRuleId", points, "entryType", "sourceEntityType",
       "sourceEntityId", "triggerEvent", "redemptionId", "createdBy", "createdAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     returning id, "tenantId", "userId", "gamificationRuleId", points, "entryType", "sourceEntityType",
               "sourceEntityId", "triggerEvent", "redemptionId", "createdAt", "createdBy"`,
    [
      input.id ?? randomUUID(),
      user.tenantId,
      input.userId,
      input.gamificationRuleId || null,
      input.points,
      input.entryType,
      input.sourceEntityType || null,
      input.sourceEntityId || null,
      input.triggerEvent || null,
      input.redemptionId || null,
      user.id,
      new Date().toISOString(),
    ],
    client,
  );
  if (!data) throw new Error("GAMIFICATION_LEDGER_INSERT_FAILED");
  await createAuditLog(user as any, "CREATE", "GAMIFICATION_POINTS_LEDGER", data.id, null, data, null, client);
  return data;
}

// One at a time per person for everything that reads their points and then writes some: awards, the
// daily cap, redemptions. Held until the transaction ends; the reads after it see what the others wrote.
async function lockPointsOfPerson(tx: Queryable, tenantId: string, userId: string) {
  await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`redeem:${tenantId}:${userId}`]);
}

export function resolveTargetUserId(entityType: string, record: Record<string, any>): string | null {
  if (entityType === "ACTIVITY") return record.createdBy ?? null;
  return record.ownerId ?? null; // LEAD, OPPORTUNITY
}

// Trigger-time flow called from the "award_points" automation step. Resolves the record's owner
// (or, for activities, whoever logged it), determines whether they're a partner, evaluates every
// matching GamificationRule, and writes one ledger entry per match. No-op if there's no
// resolvable target user. With `client` (the automation run's transaction) everything is read and
// written on it: a second connection inside a transaction can stop the whole process once as many
// runs are under way as the pool has connections (INT-16). Without one it opens its own transaction.
export async function awardPointsForEvent(
  user: TenantUser,
  entityType: string,
  record: Record<string, any>,
  triggerEventType: string,
  options: { client?: Queryable } = {},
): Promise<any[]> {
  const { client } = options;
  if (!user.tenantId) return [];
  if (!client) return withTransaction(user as any, (tx) => awardPointsForEvent(user, entityType, record, triggerEventType, { client: tx }));
  if (!(await isFeatureEnabledForTenant(user.tenantId, "gamificationEnabled", client))) return [];
  const targetUserId = resolveTargetUserId(entityType, record);
  if (!targetUserId) return [];
  if (!(await isUserIncludedInGamification(user, targetUserId, client))) {
    await createAuditLog(user as any, "SKIP", "GAMIFICATION_POINTS_LEDGER", targetUserId, null, null, {
      reason: "USER_NOT_IN_GAMIFICATION_PARTICIPANTS",
      targetUserId,
    }, client);
    return [];
  }

  let isPartnerUser = false;
  const partnerProfile = await queryOne<any>(
    'select id from "PartnerProfile" where "tenantId" = $1 and "userId" = $2 limit 1',
    [user.tenantId, targetUserId],
    client,
  );
  isPartnerUser = !!partnerProfile;

  const matchingRules = await resolveMatchingGamificationRules(user.tenantId, {
    triggerEventType,
    isPartnerUser,
    record,
  }, client);
  if (!matchingRules.length) return [];

  const settings = await readGamificationSettings(user, client);
  const antiGamingRules = (settings?.antiGamingRules ?? {}) as {
    maxPointsPerUserPerDay?: number;
    duplicateEventWindowMinutes?: number;
    requireManagerReviewAbovePoints?: number;
  };
  // From here to the end of the transaction: what was earned today and "the same event" are read, then written.
  await lockPointsOfPerson(client, user.tenantId, targetUserId);
  const dailyCap = Number(antiGamingRules.maxPointsPerUserPerDay ?? 0);
  let remainingDailyPoints = dailyCap > 0 ? Math.max(dailyCap - await getPositivePointsEarnedToday(user, targetUserId, client), 0) : Number.POSITIVE_INFINITY;
  const duplicateWindowMinutes = Number(antiGamingRules.duplicateEventWindowMinutes ?? 0);
  const reviewThreshold = Number(antiGamingRules.requireManagerReviewAbovePoints ?? 0);

  const entries = [];
  for (const rule of matchingRules) {
    if (duplicateWindowMinutes > 0 && await hasRecentDuplicateAward(user, {
      userId: targetUserId,
      gamificationRuleId: rule.id,
      sourceEntityType: entityType,
      sourceEntityId: record.id ?? null,
      triggerEvent: triggerEventType,
      duplicateWindowMinutes,
    }, client)) {
      await createAuditLog(user as any, "SKIP", "GAMIFICATION_POINTS_LEDGER", rule.id, null, null, {
        reason: "DUPLICATE_EVENT_WINDOW",
        duplicateWindowMinutes,
        targetUserId,
      }, client);
      continue;
    }
    if (reviewThreshold > 0 && Number(rule.pointsAwarded ?? 0) > reviewThreshold) {
      await queuePointsForReview(user, {
        userId: targetUserId,
        rule,
        sourceEntityType: entityType,
        sourceEntityId: record.id ?? null,
        triggerEvent: triggerEventType,
        duplicateWindowMinutes,
      }, client);
      continue;
    }
    const pointsToAward = Math.min(Number(rule.pointsAwarded ?? 0), remainingDailyPoints);
    if (pointsToAward <= 0) {
      await createAuditLog(user as any, "SKIP", "GAMIFICATION_POINTS_LEDGER", rule.id, null, null, {
        reason: "DAILY_CAP_REACHED",
        dailyCap,
        targetUserId,
      }, client);
      continue;
    }
    entries.push(
      await writeGamificationPointsLedgerEntry(user, {
        userId: targetUserId,
        gamificationRuleId: rule.id,
        points: pointsToAward,
        entryType: "EARNED",
        sourceEntityType: entityType,
        sourceEntityId: record.id ?? null,
        triggerEvent: triggerEventType,
      }, client)
    );
    remainingDailyPoints -= pointsToAward;
  }
  return entries;
}

// Points above "Manager review above" wait for a yes (gamification-reviews.ts decides). This runs while
// a record is being saved, so a fault here is logged and never stops the save or the other points.
async function queuePointsForReview(
  user: TenantUser,
  input: {
    userId: string;
    rule: { id: string; name: string; pointsAwarded: number };
    sourceEntityType: string;
    sourceEntityId: string | null;
    triggerEvent: string;
    duplicateWindowMinutes: number;
  },
  client?: Queryable,
) {
  const review = await bestEffort(client, "gamification_points_review", async (db) => {
    const event = [user.tenantId, input.userId, input.rule.id, input.sourceEntityType, input.sourceEntityId, input.triggerEvent];
    // Decided a moment ago (a yes is in the ledger too, a no only here): the same event isn't asked about again.
    if (input.duplicateWindowMinutes > 0 && await queryOne(
      `select id from "GamificationPointsReview"
       where "tenantId" = $1 and "userId" = $2 and "gamificationRuleId" = $3 and "sourceEntityType" = $4
         and "sourceEntityId" = $5 and "triggerEvent" = $6 and "createdAt" >= $7
       limit 1`,
      [...event, new Date(Date.now() - input.duplicateWindowMinutes * 60_000).toISOString()],
      db,
    )) return null;
    // Already waiting: the unique index keeps it to one.
    const row = await queryOne<any>(
      `insert into "GamificationPointsReview"
        ("tenantId", "userId", "gamificationRuleId", "sourceEntityType", "sourceEntityId", "triggerEvent", id, "ruleName", points)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict do nothing
       returning id, "userId", "gamificationRuleId", "ruleName", points, "sourceEntityType", "sourceEntityId", "triggerEvent", status, "createdAt"`,
      [...event, randomUUID(), input.rule.name, Number(input.rule.pointsAwarded)],
      db,
    );
    if (row) await createAuditLog(user as any, "CREATE", "GAMIFICATION_POINTS_REVIEW", row.id, null, row, null, db);
    return row;
  });
  if (review) await bestEffort(client, "gamification_points_review_notice", (db) => tellPointsApprovers(user, review, db));
}

// The person's own manager when that person can decide, otherwise the workspace admins.
async function tellPointsApprovers(user: TenantUser, review: { id: string; userId: string; ruleName: string; points: number }, client?: Queryable) {
  const person = await queryOne<{ name: string; managerId: string | null }>(
    `select coalesce(nullif(u.name, ''), u.email) as name, m.id as "managerId"
     from "User" u
     left join "User" m on m.id = u."managerId" and m."tenantId" = u."tenantId" and m.id <> u.id and m."deletedAt" is null
       and coalesce(m.status, 'ACTIVE') = 'ACTIVE'
       and not exists (select 1 from "Role" r where r.id = m."roleId" and r.permissions ->> 'isPartnerRole' = 'true')
     where u."tenantId" = $1 and u.id = $2`,
    [user.tenantId, review.userId],
    client,
  );
  const approvers = person?.managerId ? [person.managerId] : (await query<{ id: string }>(
    `select u.id from "User" u join "Role" r on r.id = u."roleId"
     where u."tenantId" = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE' and ${TENANT_ADMIN_ROLE_SQL}
     limit 50`,
    [user.tenantId],
    client,
  )).map((admin) => admin.id).filter((id) => id !== review.userId);
  for (const userId of approvers) {
    await createUserNotification({
      tenantId: user.tenantId, userId, title: "Points are waiting for your approval",
      message: `${person?.name || "Someone"} earned ${Number(review.points).toLocaleString("en-IN")} points for "${review.ruleName}". Approve or reject them in Approvals.`,
      data: { event: "POINTS_REVIEW", reviewId: review.id },
    }, client);
  }
}

async function getPositivePointsEarnedToday(user: TenantUser, targetUserId: string, client?: Queryable) {
  if (!user.tenantId) return 0;
  const { start } = await getTenantTodayRange(user.tenantId, new Date(), client); // the workspace's day
  // Points a manager approved aren't cut by the daily cap, and don't use it up for the rest of that day.
  const rows = await query<any>(
    `select l.points
     from "GamificationPointsLedger" l
     where l."tenantId" = $1 and l."userId" = $2 and l."createdAt" >= $3
       and not exists (select 1 from "GamificationPointsReview" r where r."tenantId" = l."tenantId" and r.id = l.id)`,
    [user.tenantId, targetUserId, start],
    client,
  );
  return rows.reduce((sum: number, entry: any) => {
    const points = Number(entry.points ?? 0);
    return points > 0 ? sum + points : sum;
  }, 0);
}

async function hasRecentDuplicateAward(
  user: TenantUser,
  input: {
    userId: string;
    gamificationRuleId: string;
    sourceEntityType: string;
    sourceEntityId: string | null;
    triggerEvent: string;
    duplicateWindowMinutes: number;
  },
  client?: Queryable,
) {
  if (!user.tenantId || !input.sourceEntityId) return false;
  const since = new Date(Date.now() - input.duplicateWindowMinutes * 60 * 1000).toISOString();
  const row = await queryOne<any>(
    `select id
     from "GamificationPointsLedger"
     where "tenantId" = $1 and "userId" = $2 and "gamificationRuleId" = $3
       and "sourceEntityType" = $4 and "sourceEntityId" = $5 and "triggerEvent" = $6
       and "entryType" = 'EARNED' and "createdAt" >= $7
     limit 1`,
    [
      user.tenantId,
      input.userId,
      input.gamificationRuleId,
      input.sourceEntityType,
      input.sourceEntityId,
      input.triggerEvent,
      since,
    ],
    client,
  );
  return !!row;
}

export async function listGamificationPointsLedgerForUser(user: TenantUser, targetUserId: string) {
  if (!user.tenantId) return [];
  await assertFeatureEnabled(user.tenantId, "gamificationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return query<any>(
    `select id, "tenantId", "userId", "gamificationRuleId", points, "entryType", "sourceEntityType",
            "sourceEntityId", "triggerEvent", "redemptionId", "createdAt", "createdBy"
     from "GamificationPointsLedger"
     where "tenantId" = $1 and "userId" = $2
     order by "createdAt" desc`,
    [user.tenantId, targetUserId],
  );
}

/**
 * What a person has, and what of it they can redeem. Points a target gave are theirs at once but can be redeemed
 * only when its week or month has closed, as they go again if the number drops before that (owner, 27 Dec 2026).
 */
export async function getPointsSummaryForUser(user: TenantUser, targetUserId: string, client?: Queryable): Promise<{ balance: number; redeemable: number; waiting: number }> {
  if (!user.tenantId) return { balance: 0, redeemable: 0, waiting: 0 };
  const row = await queryOne<{ balance: number; waiting: number }>(
    `select coalesce(sum(l.points), 0)::int as balance, coalesce(sum(l.points) filter (where g.id is not null), 0)::int as waiting
       from "GamificationPointsLedger" l
       left join "TargetRewardGiven" g on l."sourceEntityType" = 'TARGET_STEP' and g.id = l."sourceEntityId" and g."tenantId" = l."tenantId" and g."releasedAt" is null
      where l."tenantId" = $1 and l."userId" = $2`, [user.tenantId, targetUserId], client);
  const balance = Number(row?.balance ?? 0);
  const waiting = Number(row?.waiting ?? 0);
  return { balance, waiting, redeemable: Math.max(0, balance - waiting) };
}

export async function getPointsBalanceForUser(user: TenantUser, targetUserId: string) {
  return (await getPointsSummaryForUser(user, targetUserId)).balance;
}

function normalizeCatalogItem(item: any, index: number): RedemptionCatalogItem | null {
  if (!item?.name || !item?.rewardType || !Number.isFinite(Number(item?.pointsCost))) return null;
  return {
    key: item.key || `${item.rewardType}:${item.name}:${index}`,
    name: String(item.name),
    pointsCost: Number(item.pointsCost),
    rewardType: item.rewardType,
    monetaryAmount: item.monetaryAmount == null ? null : Number(item.monetaryAmount),
    thirdPartyProvider: item.thirdPartyProvider || null,
    isActive: item.isActive !== false,
  };
}

async function resolveRedemptionCatalogItem(user: TenantUser, input: GamificationRedemptionInput) {
  const settings = await readGamificationSettings(user);
  const catalog = Array.isArray(settings?.redemptionCatalog)
    ? settings.redemptionCatalog.map(normalizeCatalogItem).filter(Boolean) as RedemptionCatalogItem[]
    : [];

  const item = catalog.find((candidate) => {
    if (!candidate.isActive) return false;
    if (input.catalogItemKey && candidate.key === input.catalogItemKey) return true;
    return candidate.name === input.rewardName && candidate.rewardType === input.redemptionType;
  });

  if (!item) throw new Error("REDEMPTION_REWARD_NOT_FOUND");
  if (item.pointsCost <= 0) throw new Error("INVALID_REDEMPTION_POINTS");
  return item;
}

export async function listGamificationRedemptionsForUser(user: TenantUser, targetUserId: string) {
  if (!user.tenantId) return [];
  await assertFeatureEnabled(user.tenantId, "gamificationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return query<any>(
    `select id, "tenantId", "userId", "redemptionType", "pointsRedeemed", "monetaryAmount",
            "thirdPartyProvider", "thirdPartyReference", status, "catalogItemKey", "rewardName",
            notes, "failureReason", "reviewedBy", "reviewedAt", "createdAt", "updatedAt"
     from "GamificationRedemption"
     where "tenantId" = $1 and "userId" = $2
     order by "createdAt" desc`,
    [user.tenantId, targetUserId],
  );
}

export async function listGamificationRedemptionsForTenant(user: TenantUser) {
  if (!user.tenantId) return [];
  await assertFeatureEnabled(user.tenantId, "gamificationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const redemptions = await query<any>(
    `select id, "tenantId", "userId", "redemptionType", "pointsRedeemed", "monetaryAmount",
            "thirdPartyProvider", "thirdPartyReference", status, "catalogItemKey", "rewardName",
            notes, "failureReason", "reviewedBy", "reviewedAt", "createdAt", "updatedAt"
     from "GamificationRedemption"
     where "tenantId" = $1
     order by "createdAt" desc`,
    [user.tenantId],
  );
  if (!redemptions.length) return [];
  const users = await query<any>('select id, name, email from "User" where "tenantId" = $1 and id = any($2::text[])', [
    user.tenantId,
    [...new Set(redemptions.map((redemption: any) => redemption.userId))],
  ]);
  const userMap = new Map(users.map((row) => [row.id, row]));
  return redemptions.map((redemption: any) => ({ ...redemption, user: userMap.get(redemption.userId) ?? null }));
}

export async function requestGamificationRedemption(user: TenantUser, input: GamificationRedemptionInput) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertFeatureEnabled(user.tenantId, "gamificationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  if (!(await isUserIncludedInGamification(user, user.id))) throw new Error("USER_NOT_IN_GAMIFICATION_PARTICIPANTS");

  const catalogItem = await resolveRedemptionCatalogItem(user, input);
  const now = new Date().toISOString();
  // Checked and spent in one go, one request at a time per person: two at once could spend the same points twice.
  return withTransaction(user as any, async (tx) => {
    await lockPointsOfPerson(tx, user.tenantId!, user.id);
    const { redeemable, waiting } = await getPointsSummaryForUser(user, user.id, tx);
    if (redeemable < catalogItem.pointsCost) throw new Error(redeemable + waiting >= catalogItem.pointsCost ? "POINTS_WAITING_FOR_TARGET" : "INSUFFICIENT_POINTS");

    const redemption = await queryOne<any>(
      `insert into "GamificationRedemption"
        (id, "tenantId", "userId", "redemptionType", "pointsRedeemed", "monetaryAmount",
         "thirdPartyProvider", "thirdPartyReference", status, "catalogItemKey", "rewardName",
         notes, "createdAt", "updatedAt")
       values ($1, $2, $3, $4, $5, $6, $7, null, 'REQUESTED', $8, $9, $10, $11, $11)
       returning id, "tenantId", "userId", "redemptionType", "pointsRedeemed", "monetaryAmount",
                 "thirdPartyProvider", "thirdPartyReference", status, "catalogItemKey", "rewardName",
                 notes, "failureReason", "reviewedBy", "reviewedAt", "createdAt", "updatedAt"`,
      [
        randomUUID(),
        user.tenantId,
        user.id,
        catalogItem.rewardType,
        catalogItem.pointsCost,
        catalogItem.monetaryAmount ?? input.monetaryAmount ?? null,
        catalogItem.thirdPartyProvider ?? input.thirdPartyProvider ?? null,
        catalogItem.key ?? null,
        catalogItem.name,
        input.notes || null,
        now,
      ],
      tx,
    );
    if (!redemption) throw new Error("GAMIFICATION_REDEMPTION_INSERT_FAILED");

    await writeGamificationPointsLedgerEntry(user, {
      userId: user.id,
      points: -catalogItem.pointsCost,
      entryType: "REDEEMED",
      sourceEntityType: "GAMIFICATION_REDEMPTION",
      sourceEntityId: redemption.id,
      redemptionId: redemption.id,
    }, tx);

    await createAuditLog(user as any, "CREATE", "GAMIFICATION_REDEMPTION", redemption.id, null, redemption, null, tx);
    return redemption;
  });
}

export async function updateGamificationRedemptionStatus(
  user: TenantUser,
  id: string,
  input: { status: "FULFILLED" | "FAILED"; thirdPartyReference?: string | null; failureReason?: string | null }
) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertFeatureEnabled(user.tenantId, "gamificationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  // The decision, the points back and the audit line are saved together or not at all.
  return withTransaction(user as any, async (tx) => {
    const existing = await queryOne<any>(
      `select id, "tenantId", "userId", "redemptionType", "pointsRedeemed", "monetaryAmount",
              "thirdPartyProvider", "thirdPartyReference", status, "catalogItemKey", "rewardName",
              notes, "failureReason", "reviewedBy", "reviewedAt", "createdAt", "updatedAt"
       from "GamificationRedemption"
       where "tenantId" = $1 and id = $2
       limit 1`,
      [user.tenantId, id],
      tx,
    );
    if (!existing) return null;
    if (existing.status !== "REQUESTED") throw new Error("REDEMPTION_ALREADY_REVIEWED");

    const now = new Date().toISOString();
    const data = await queryOne<any>(
      `update "GamificationRedemption"
       set status = $1, "thirdPartyReference" = $2, "failureReason" = $3,
           "reviewedBy" = $4, "reviewedAt" = $5, "updatedAt" = $5
       where "tenantId" = $6 and id = $7 and status = 'REQUESTED'
       returning id, "tenantId", "userId", "redemptionType", "pointsRedeemed", "monetaryAmount",
                 "thirdPartyProvider", "thirdPartyReference", status, "catalogItemKey", "rewardName",
                 notes, "failureReason", "reviewedBy", "reviewedAt", "createdAt", "updatedAt"`,
      [
        input.status,
        input.thirdPartyReference || existing.thirdPartyReference || null,
        input.status === "FAILED" ? input.failureReason || "Rejected by admin" : null,
        user.id,
        now,
        user.tenantId,
        id,
      ],
      tx,
    );
    // Somebody else decided it between the two statements.
    if (!data) throw new Error("REDEMPTION_ALREADY_REVIEWED");

    if (input.status === "FAILED") {
      await writeGamificationPointsLedgerEntry(user, {
        userId: existing.userId,
        points: Number(existing.pointsRedeemed ?? 0),
        entryType: "MANUAL_ADJUSTMENT",
        sourceEntityType: "GAMIFICATION_REDEMPTION_REFUND",
        sourceEntityId: existing.id,
        triggerEvent: "REDEMPTION_FAILED_REFUND",
        redemptionId: existing.id,
      }, tx);
    }

    await createAuditLog(user as any, "UPDATE", "GAMIFICATION_REDEMPTION", data.id, existing, data, {
      status: { before: existing.status, after: input.status },
    }, tx);
    return data;
  });
}
