import { createCrmTools } from '@use-brian/core/crm/tools.js'
import { createDocTools } from '@use-brian/core/doc/tools.js'
import { createMemoryTools } from '@use-brian/core/memory/tools.js'
import { createTaskTools } from '@use-brian/core/tasks/tools.js'
import type { Tool } from '@use-brian/agent-runtime/tools/types.js'

/** A fill must patch its anchored page. renderPage would mint a new draft. */
export function anchoredDocTools(deps: Pick<Parameters<typeof createDocTools>[0],
  'savedViewStore' | 'docPageStore' | 'taskStore' | 'crmStore' | 'workflowRunStore' | 'workspaceDirectory'
>) {
  return (anchorPageId: string): Map<string, Tool> => {
    const tools = createDocTools({
      savedViewStore: deps.savedViewStore,
      docPageStore: deps.docPageStore,
      taskStore: deps.taskStore,
      crmStore: deps.crmStore,
      workflowRunStore: deps.workflowRunStore,
      workspaceDirectory: deps.workspaceDirectory,
      anchorPageId,
    })
    return new Map(Object.entries(tools).filter(([name]) => name !== 'renderPage'))
  }
}

/** Brain drafts and research findings have no provenance Episode. Recording
 * fills assemble their own writes with episode back-edges and task citations. */
export function draftBrainWrites(deps: {
  crmStore: Parameters<typeof createCrmTools>[0]
  taskStore: Parameters<typeof createTaskTools>[0]
  memoryStore?: Parameters<typeof createMemoryTools>[0]
}) {
  const crm = createCrmTools(deps.crmStore, { writeSource: 'extracted' })
  const tasks = createTaskTools(deps.taskStore, { writeSource: 'extracted' })
  const tools = new Map<string, Tool>([
    ['saveCompany', crm.saveCompany],
    ['saveContact', crm.saveContact],
    ['saveDeal', crm.saveDeal],
    ['saveTask', tasks.saveTask],
  ])
  if (deps.memoryStore) {
    const memory = createMemoryTools(deps.memoryStore, { writeSource: 'extracted' })
    tools.set('saveMemory', memory.saveMemory)
  }
  return tools
}
