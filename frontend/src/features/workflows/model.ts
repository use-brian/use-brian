import type { Provider, Workspace } from '@/api/workspace'
import type { Controls } from './flow-controls'

export type Kind = 'workflows' | 'sequences'
export type Summary = {
  builtin?: boolean
  name: string
  tag: string
  version: number
  nextRunAt?: string
  scheduleStatus?: 'active' | 'paused' | 'completed' | 'filtered' | 'blocked'
}
export type Timer = {
  type: 'once' | 'daily' | 'weekly' | 'monthly' | 'cron'
  timezone: string
  time?: string
  datetime?: string
  days?: string[]
  dayOfMonth?: number
  expression?: string
  paused?: boolean
  data?: Record<string, unknown>
}
export type Condition = { field?: string; path?: string; operator: string; value?: string }
export type Ref = { step?: number; item?: boolean; path?: string; field?: string }
export type Plan = Summary &
  Controls & {
    action?: string
    actions?: string[]
    trigger?: string
    schedule?: Timer
    filter?: { mode: 'all' | 'any'; conditions: Condition[] }
    goal?: string
    allowedTools?: string[]
    agentTools?: Record<number, string[]>
    agentInstructions?: Record<number, string>
    onSuccess?: string
    onFailure?: string
    inputMappings?: Record<number, Record<string, Ref>>
  }
export type Tool = {
  name: string
  type: string
  provider?: Provider
  description?: string
  requiredInputs?: string[]
  input?: { fields?: Record<string, { type: string; description: string }> }
}

export const actionsOf = (p: Plan) => p.actions ?? [p.action!]

export type Library = {
  ws: Workspace
  workflows: Summary[]
  tools: Tool[]
  redraw: () => Promise<void>
  available: Map<string, Tool>
  endpoint: (kind: Kind) => string
}
