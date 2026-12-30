import type { StageRules } from '@/lib/stage-rules';
import { Lead, PredictiveRecordScore } from './leads';

/**
 * Opportunity type definitions.
 *
 * Architecture: Opportunities use OpportunityType + StageDefinition for stages.
 * Stages are configured per tenant via the
 * OpportunityTypes admin page (opportunity-types API).
 */
export interface Opportunity {
    id: string;
    // Custom field values by field key, and their labels.
    customFields?: Record<string, unknown> | null;
    customFieldLabels?: Record<string, string>;
    tenantId: string;
    objectId: string;
    leadId: string;
    opportunityTypeId: string;
    stageId: string;

    title: string;
    amount: number | null;
    expectedCloseDate: string | null;
    probability?: number | null; // 0-100, inherited from stage if not set
    priority: 'HIGH' | 'MEDIUM' | 'LOW';
    tags: string[];
    ownerId: string | null;

    createdAt: string;
    updatedAt: string;
    deletedAt?: string | null;

    // The student's name, phone and email: the opportunity's own fields, for whoever can open it.
    leadName?: string | null;
    leadNameHidden?: boolean;
    phone?: string | null;
    phoneHidden?: boolean;
    phoneReviewReason?: string | null;
    email?: string | null;
    emailHidden?: boolean;

    // Relations (populated when included)
    lead?: Lead | null;
    // One opportunity whose lead this person can't open: only whether it can be called.
    closedLead?: { canBeCalled: boolean };
    /** What was sent in on a portal behind it; null for somebody who may not open that. */
    portalSubmission?: { number: number; portalName: string; href: string } | null;
    opportunityType?: OpportunityType;
    stage?: StageDefinition;
    owner?: { id: string; name: string; email: string } | null;
    activities?: any[];
    stageHistory?: OpportunityStageHistory[];
    predictiveScore?: PredictiveRecordScore | null;
    pendingNbaCount?: number;
    // List and board rows: the owner's display name.
    ownerName?: string | null;
    // Since when it has been in its stage.
    stageSince?: string | null;
}

/**
 * A stage within an OpportunityType.
 * Replaces the old standalone `Stage` type.
 */
export interface StageDefinition {
    id: string;
    tenantId: string;
    opportunityTypeId: string;
    name: string;        // Internal key (e.g. 'negotiation')
    label: string;       // Display label (e.g. 'Negotiation')
    order: number;
    probability: number; // 0-100
    isClosed: boolean;
    isWon: boolean;
    color?: string;
    /** What an admin set for this stage (lib/stage-rules.ts). */
    rules?: StageRules;
}

/**
 * Opportunity type that groups stages.
 * Configurable per-tenant — e.g. "B2B Deal", "Renewal", "Partnership".
 */
export interface OpportunityType {
    id: string;
    tenantId: string;
    name: string;
    description?: string;
    icon?: string;
    color?: string;
    order: number;
    isActive: boolean;
    stages?: StageDefinition[];
}

export interface OpportunityStageHistory {
    id: string;
    tenantId: string;
    opportunityId: string;
    fromStageId: string | null;
    toStageId: string;
    changedById: string;
    changedAt: string;
    notes?: string;
    /** Chosen from the reasons an admin set on the stage. */
    reason?: string | null;
    fromStage?: { name: string; label: string };
    toStage: { name: string; label: string };
    changedBy: { name: string; email: string };
}

/** Stats grouped by stage — returned by GET /api/opportunities/stats */
export interface OpportunityStageStats {
    stageId: string;
    stage: string;
    isWon: boolean;
    isClosed: boolean;
    probability: number;
    totalValue: number;
    count: number;
    weightedValue: number; // totalValue × (probability / 100)
}

/** Request body for creating an opportunity */
export interface CreateOpportunityRequest {
    title: string;
    leadId: string;
    opportunityTypeId: string;
    stageId?: string;      // Optional — defaults to first stage
    amount?: number;
    expectedCloseDate?: string;
    probability?: number;  // Optional — inherited from stage if omitted
    priority?: 'HIGH' | 'MEDIUM' | 'LOW';
    tags?: string[];
    ownerId?: string;
}

/** Request body for updating an opportunity */
export interface UpdateOpportunityRequest {
    title?: string;
    stageId?: string;
    amount?: number;
    expectedCloseDate?: string;
    probability?: number;
    priority?: 'HIGH' | 'MEDIUM' | 'LOW';
    tags?: string[];
    opportunityTypeId?: string;
    ownerId?: string;
}
