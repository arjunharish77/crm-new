
import { Node, Edge } from 'reactflow';

export interface AutomationWorkflow {
    nodes: Node[];
    edges: Edge[];
    config?: {
        maxExecutionsPerRecord?: number;
        maxStepsPerRun?: number;
        exitConditionLogic?: "AND" | "OR";
        exitConditions?: Array<Record<string, any>>;
        /** Conditions and messages read the lead and the opportunity as they are now ("Use up-to-date details"). */
        currentValues?: boolean;
    };
}

export interface AutomationTrigger {
    type: string;
    opportunityTypeId?: string;
    activityTypeId?: string;
    appId?: string;
    eventName?: string;
    conditions?: Array<Record<string, any>>;
    config?: Record<string, any>;
}

export interface AutomationV2 {
    id: string;
    name: string;
    description?: string;
    isActive: boolean;
    trigger: AutomationTrigger;
    workflow: AutomationWorkflow;
    createdAt: string;
    updatedAt: string;
    tenantId: string;
}

export interface CreateAutomationDTO {
    name: string;
    description?: string;
    isActive: boolean;
    trigger: AutomationTrigger;
    workflow: AutomationWorkflow;
}

export interface UpdateAutomationDTO extends Partial<CreateAutomationDTO> { }
