import { copy } from '@/messages'
import { request, type Args } from './client'
import { base, type Provider } from './workspace'

let serial = 0

export async function call<T>(
  workspace: string,
  provider: Provider,
  name: string,
  args: Args,
): Promise<T> {
  const reply = await request<{
    error?: { message: string }
    result?: { isError?: boolean; content?: { text: string }[]; structuredContent: T }
  }>(base(workspace) + '/mcp/' + provider, 'POST', {
    jsonrpc: '2.0',
    id: ++serial,
    method: 'tools/call',
    params: { name, arguments: args },
  })
  if (!reply.result || reply.result.isError) {
    const error = reply.result?.content?.[0]?.text || reply.error?.message || copy.toolError
    throw new Error(error === 'version conflict' ? copy.versionConflictHint : error)
  }
  return reply.result.structuredContent
}
