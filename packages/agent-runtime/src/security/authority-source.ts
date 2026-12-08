import { z } from 'zod'

/** Host-owned source facts. A ceiling alone cannot recreate these after restart. */
export const WorkflowAuthoritySourceSchema = z.object({
    version: z.literal(1), kind: z.literal('workflow'), invocationId: z.string().uuid(),
    runId: z.string().uuid(), workspaceId: z.string().uuid(), authorityUserId: z.string().uuid(),
    executingAssistantId: z.string().uuid(), contextGroupId: z.string().uuid().nullable(), contextProjectId: z.string().uuid().nullable(),
    authorityFingerprint: z.string().regex(/^[a-f0-9]{64}$/), inputFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    persistedFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict()
export const ConversationDestinationSourceSchema = z.object({
  channelType: z.string().min(1), channelId: z.string().min(1),
  anchorKind: z.string().min(1), anchorRef: z.string().nullable(), appOrigin: z.string().nullable(),
  version: z.string().regex(/^[1-9][0-9]*$/),
  scope: z.object({ clearance: z.enum(['public', 'internal', 'confidential']), compartments: z.array(z.string().min(1)),
    projectIds: z.array(z.string().uuid()) }).strict(),
}).strict()
export type ConversationDestinationSource = z.infer<typeof ConversationDestinationSourceSchema>
export const AuthoritySourceSchema = z.discriminatedUnion('kind', [
  WorkflowAuthoritySourceSchema,
  z.object({ version: z.literal(1), kind: z.literal('invocation'), invocationId: z.string().uuid() }).strict(),
  z.object({
    version: z.literal(1), kind: z.literal('session'), invocationId: z.string().uuid(),
    id: z.string().min(1), assistantId: z.string().min(1), userId: z.string().min(1),
    executingAssistantId: z.string().min(1), authorityUserId: z.string().min(1), workspaceId: z.string().min(1),
    contextGroupId: z.string().nullable(), contextProjectId: z.string().nullable(),
    contextLockedAt: z.string().datetime(),
    visibility: z.enum(['owner','personal']), mode: z.null(),
    effectiveClearance: z.enum(['public', 'internal', 'confidential']).nullable(),
    contextCompartments: z.array(z.string()),
    memberMode: z.enum(['enforce', 'assistant', 'member', 'external']),
    ignoreSessionBinding: z.boolean(), systemRead: z.boolean(),
    nativeCredential:z.object({userId:z.string().uuid(),sessionId:z.string().uuid(),authVersion:z.number().int().nonnegative()}).strict().optional(),
    recordDestination: ConversationDestinationSourceSchema.optional(),
  }).strict(),
])
export type AuthoritySource = z.infer<typeof AuthoritySourceSchema>
