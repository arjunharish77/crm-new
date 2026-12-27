export interface ActivityType {
    id: string;
    name: string;
    description?: string | null;
    icon?: string | null;
    color?: string | null;
    defaultSLA?: number | null;
    defaultOutcome?: string | null;
    isDefault?: boolean;
    isActive?: boolean;
    // Logged by the CRM itself (calls, sent messages, page visits, voice bots): not pickable by hand.
    isSystem?: boolean;
    systemKey?: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface Activity {
    id: string;
    typeId: string;
    leadId: string | null;
    opportunityId: string | null;
    outcome: string | null;
    notes: string | null;
    dueAt: string | null;
    completedAt: string | null;
    duration: number | null;
    slaStatus: 'PENDING' | 'MET' | 'BREACHED' | null;
    slaTarget: string | null;
    isRecurring: boolean;
    recurrenceRule: string | null;
    seriesId: string | null;
    customFields: Record<string, any> | null;
    createdAt: string;
    updatedAt: string;
    tenantId: string;

    // Relations
    type?: ActivityType;
    lead?: any;
    opportunity?: any;
    /** The linked record is one this person can't open. A closed lead's name only where they have an opportunity of it. */
    leadClosed?: boolean;
    leadName?: string | null;
    opportunityClosed?: boolean;
    user?: {
        id: string;
        name: string;
        email: string;
    };
    auditEvents?: Array<{
        id: string;
        action: string;
        diff?: Record<string, { before: any; after: any }> | null;
        before?: Record<string, any> | null;
        after?: Record<string, any> | null;
        createdAt: string;
        user?: {
            id?: string;
            name?: string;
            email?: string;
        };
        valueLabels?: {
            activityTypes?: Record<string, string>;
            stages?: Record<string, string>;
            opportunityTypes?: Record<string, string>;
        };
    }>;
}
