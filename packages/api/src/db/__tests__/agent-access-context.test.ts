import { describe, expect, it } from 'vitest'
import { currentAgentAccess, runWithAgentAccess, runWithVerifiedReceiverAccess } from '../agent-access-context.js'

const parent = {
  workspaceId: 'workspace', userId: 'actor', clearance: 'internal' as const,
  compartments: ['team:common', 'team:caller-only'], projectIds: ['shared-project'],
  departmentRead: {
    workspaceId: 'workspace', userId: 'actor', assistantId: 'caller', base: 'internal' as const,
    departments: { common: 'internal' as const, 'caller-only': 'internal' as const },
    contextDepartment: null, binding: ['common', 'caller-only'], cap: 'internal' as const,
    projects: { 'shared-project': 'oversight' as const },
  },
}
const receiver = {
  ...parent, clearance: 'confidential' as const, compartments: ['team:common', 'team:receiver-only'],
  projectIds: ['shared-project', 'receiver-project'],
  departmentRead: {
    ...parent.departmentRead, assistantId: 'receiver', base: 'confidential' as const,
    departments: { common: 'confidential' as const, 'receiver-only': 'confidential' as const },
    binding: null, cap: null,
    projects: { 'shared-project': 'member' as const, 'receiver-project': 'member' as const },
  },
}

describe('[COMP:api/db-client] assistant access context', () => {
  it('switches only the verified receiver identity while retaining the narrower grants', async () => {
    await runWithAgentAccess(parent, async () => {
      expect(runWithAgentAccess(receiver, () => currentAgentAccess()?.departmentRead?.assistantId)).toBe('caller')
      await runWithVerifiedReceiverAccess(receiver, 'receiver', async () => {
        await Promise.resolve()
        expect(currentAgentAccess()).toMatchObject({
          workspaceId: 'workspace', userId: 'actor', clearance: 'internal', compartments: ['team:common'],
          projectIds: ['shared-project'],
          departmentRead: { assistantId: 'receiver', base: 'internal', cap: 'internal' },
        })
        expect(currentAgentAccess()?.departmentRead?.departments).toEqual({ common: 'internal' })
        expect(currentAgentAccess()?.departmentRead?.projects).toEqual({ 'shared-project': 'oversight' })
      })
      expect(currentAgentAccess()?.departmentRead?.assistantId).toBe('caller')
    })
    expect(currentAgentAccess()).toBeUndefined()
  })

  it('refuses a different actor, a mismatched receiver, or a missing v2 grant', () => {
    runWithAgentAccess(parent, () => {
      expect(() => runWithVerifiedReceiverAccess(receiver, 'other', () => null)).toThrow('access_assistant_mismatch')
      expect(() => runWithVerifiedReceiverAccess({ ...receiver, departmentRead: undefined }, 'receiver', () => null))
        .toThrow('access_assistant_mismatch')
      const otherActor = { ...receiver, userId: 'other', departmentRead: { ...receiver.departmentRead, userId: 'other' } }
      expect(() => runWithVerifiedReceiverAccess(otherActor, 'receiver', () => null)).toThrow('access_actor_mismatch')
    })
  })
})
