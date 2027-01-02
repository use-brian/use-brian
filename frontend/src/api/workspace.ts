import { copy } from '@/messages'

export type FileProvider = 'page' | 'office'
export type RecordProvider = 'projects' | 'crm'
export const libraries = ['feed', 'memory', 'brain', 'graph', 'skills'] as const
export type LibraryProvider = (typeof libraries)[number]
export type CloudProvider = 'shopify' | 'google'
export type Provider = FileProvider | RecordProvider | LibraryProvider | CloudProvider
export type Workspace = {
  outpost?: boolean
  codexAdmin?: boolean
  id: string
  name: string
  iconSeed?: number | null
  icon?: string | null
  member?: string
  tags: string[]
  admin: boolean
  plugins: Record<Provider, boolean>
}

export const base = (id: string) => '/api/workspaces/' + encodeURIComponent(id)

export function audience(ws: Workspace, tag: string) {
  if (tag === 'workspace') return ws.name + ' · ' + copy.everyone
  if (tag.startsWith('personal:')) return tag.slice(9) + ' · ' + copy.onlyYou
  return tag.slice(5) + ' · ' + copy.team
}
