import { isTenantAdminPermissions } from './tenant-admin';
import { templateAllows, type TemplateAction } from './template-actions';
export type ApplicationActor = {
    id: string; tenantId: string | null; teamId?: string | null;
    isPartner?: boolean; isTenantAdmin?: boolean; isPlatformAdmin?: boolean;
    role?: string | { permissions?: any } | null;
    permissionTemplates?: Array<{ permissions?: any }> | null;
};
const TEMPLATE_ACTION: Record<'read' | 'create' | 'update' | 'manage', TemplateAction> = { read: 'view', create: 'create', update: 'edit', manage: 'edit' };
/** The role has to allow it and, where a permission template is set up for applications, the template too (owner, 30 Dec 2026). */
export function canUseApplications(user: Partial<ApplicationActor> | null | undefined, action: 'read' | 'create' | 'update' | 'manage') {
    if (!user?.tenantId || user.isPartner) return false;
    const permissions = typeof user.role === 'object' ? user.role?.permissions : null;
    if (permissions?.isPartnerRole) return false;
    if (user.isTenantAdmin || user.isPlatformAdmin || isTenantAdminPermissions(permissions)) return true;
    const grants = permissions?.modules?.applications;
    if (grants !== 'full' && !(typeof grants === 'object' && grants?.[action] === true)) return false;
    return templateAllows(user, 'applications', 'view') && templateAllows(user, 'applications', TEMPLATE_ACTION[action]);
}
