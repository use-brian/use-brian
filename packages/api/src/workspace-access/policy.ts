/** Deterministic policy, with all membership/grant facts supplied by the trusted store. */
export type WorkspaceAccessRole = 'owner' | 'admin' | 'member'
export type ManagerCapability = 'manage_members' | 'approve_read_requests'
export const REQUEST_LIFETIME_MS = 14 * 24 * 60 * 60 * 1000
export const DEFAULT_GRANT_DAYS = 30
export const MAX_DELEGATED_GRANT_DAYS = 90
const DAY_MS = 24 * 60 * 60 * 1000

export class WorkspaceAccessError extends Error {
  constructor(readonly code: string, readonly status = 403) { super(code) }
}

/** Every personal chat context refusal carries the same disclosure-safe explanation. */
export class PersonalChatAccessError extends WorkspaceAccessError {
  readonly refusalCode = 'personal_chat_access_denied'
  readonly userMessage = 'You don’t have access to start this chat with the selected assistant and context. Choose another assistant or context, or ask a workspace admin for access.'

  constructor() { super('context_not_available', 404) }
}

export function isAccessAdmin(role: WorkspaceAccessRole): boolean { return role === 'owner' || role === 'admin' }

export function grantInterval(input: {now:Date;startsAt?:Date;expiresAt?:Date|null;days?:number}): {startsAt:Date;expiresAt:Date|null} {
  const startsAt = input.startsAt ?? input.now
  const days = input.days ?? DEFAULT_GRANT_DAYS
  if (!Number.isFinite(startsAt.getTime()) || !Number.isInteger(days) || days < 1 || days > MAX_DELEGATED_GRANT_DAYS) {
    throw new WorkspaceAccessError('invalid_grant_interval',400)
  }
  const expiresAt = input.expiresAt === undefined ? new Date(startsAt.getTime() + days * DAY_MS) : input.expiresAt
  if (expiresAt && (!Number.isFinite(expiresAt.getTime()) || expiresAt <= startsAt || expiresAt <= input.now)) {
    throw new WorkspaceAccessError('invalid_grant_interval',400)
  }
  return {startsAt,expiresAt}
}

/** Manager status alone supplies neither this package nor content-read reach. */
export function assertManageTeamMembers(input: {
  role:WorkspaceAccessRole; capabilities:readonly ManagerCapability[]
  ownCompartment:string; readBundle:readonly string[]|null; hasActiveBeneficiaryGrant:boolean
}):void {
  if (isAccessAdmin(input.role)) return
  if (!input.capabilities.includes('manage_members')) throw new WorkspaceAccessError('department_manager_required')
  if (input.readBundle === null || input.readBundle.some(key=>key!==input.ownCompartment) || input.hasActiveBeneficiaryGrant) {
    throw new WorkspaceAccessError('expanded_team_requires_admin')
  }
}

export function assertApproveReadRequest(input: {
  actorUserId:string;role:WorkspaceAccessRole;capabilities:readonly ManagerCapability[]
  requesterUserId:string;beneficiaryKind:'member'|'team';beneficiaryId:string;beneficiaryMemberIds:readonly string[]
  startsAt:Date;expiresAt:Date|null;requestExpiresAt:Date;now:Date;targetActive:boolean;settled?:boolean
}):void {
  if (!input.targetActive || (!input.settled && input.requestExpiresAt <= input.now)) throw new WorkspaceAccessError('request_expired_or_unavailable',409)
  if (input.actorUserId===input.requesterUserId || (input.beneficiaryKind==='member' && input.actorUserId===input.beneficiaryId)
    || (input.beneficiaryKind==='team' && input.beneficiaryMemberIds.includes(input.actorUserId))) {
    throw new WorkspaceAccessError('independent_approver_required')
  }
  if (!input.settled && input.expiresAt && input.expiresAt <= input.now) throw new WorkspaceAccessError('grant_interval_expired',409)
  if (isAccessAdmin(input.role)) return
  if (!input.capabilities.includes('approve_read_requests')) throw new WorkspaceAccessError('department_approver_required')
  if (input.beneficiaryKind==='team' || input.expiresAt===null) throw new WorkspaceAccessError('admin_approval_required')
  if (input.expiresAt.getTime()-input.startsAt.getTime()>MAX_DELEGATED_GRANT_DAYS*DAY_MS) throw new WorkspaceAccessError('admin_approval_required')
}
