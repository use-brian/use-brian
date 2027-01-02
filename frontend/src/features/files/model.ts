import type { FileProvider } from '@/api/workspace'

export type Family = 'page' | 'document' | 'spreadsheet' | 'presentation'
export type Item = {
  tag: string
  id: string
  family: Family
  title: string
  version: number
  updatedAt: string
  archived: boolean
}
export type Block = { kind: string; id?: string; text?: string; level?: number; checked?: boolean }
export type Sheet = { name: string; rows: (string | number | boolean | null)[][] }
export type Content = {
  page?: { icon?: string; blocks: Block[] }
  snapshot?: { text?: string; slides?: { title: string; body: string }[]; worksheets?: Sheet[] }
}
export type FileItem = Item & Content

export const providerOf = (family: Family): FileProvider => (family === 'page' ? 'page' : 'office')
export const itemRef = (item: Item) =>
  item.family === 'page' ? { pageId: item.id } : { artifactId: item.id }
