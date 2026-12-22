import { describe, expect, it, vi } from 'vitest'
import { registerRuntime } from '../runtime.register.js'
import type { RuntimeScope } from '../scope.js'

describe('[COMP:api/boot-runtime] deployment credentials', () => {
  it('passes through provider keys and rotated leases regardless of prefix', async () => {
    const lease = { credentialId: 'one', provider: 'dashscope', source: 'managed', secret: 'sk-sp-first', recordSpend: vi.fn() }
    const resolve = vi.fn(async (provider: string) => provider === 'dashscope' ? lease : null)
    const runtime = await registerRuntime({
      env: { DASHSCOPE_API_KEY: 'sk-sp-fallback' },
      ports: { externalCredentialPool: { resolve } },
      late: {},
    } as unknown as RuntimeScope)

    expect(resolve).toHaveBeenCalledWith('dashscope', 'sk-sp-fallback')
    expect(runtime.bootDashscopeCredential).toBe(lease)
    const rotated = { ...lease, credentialId: 'two', secret: 'sk-sp-rotated' }
    resolve.mockResolvedValueOnce(rotated)
    await expect(runtime.externalCredentialPool!.resolve('dashscope')).resolves.toBe(rotated)
  })
})
