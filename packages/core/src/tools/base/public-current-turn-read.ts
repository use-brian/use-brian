import { buildTool, type Tool, type ToolInput } from '@use-brian/agent-runtime/tools/types.js'
import type { z } from 'zod'

const publicReads = new WeakMap<Tool, Pick<Tool, 'name' | 'inputSchema' | 'execute'>>()

/**
 * Declare a built-in read whose result depends only on the supplied inputs
 * and public information. The original implementation must need no private
 * account or workspace sources, discovery, or confirmation. This declaration
 * only affects roster selection for tools already available to the turn.
 */
export function buildPublicCurrentTurnRead<Input extends z.ZodType>(
  definition: ToolInput<Input> & { isReadOnly: true },
): Tool<Input> {
  const tool = buildTool(definition)
  publicReads.set(tool, { name: tool.name, inputSchema: tool.inputSchema, execute: tool.execute })
  return tool
}

/** Only the original registered implementation can carry the declaration. */
export function ownsPublicCurrentTurnRead(tool: Tool): boolean {
  const original = publicReads.get(tool)
  return original !== undefined && tool.name === original.name
    && tool.inputSchema === original.inputSchema && tool.execute === original.execute
}
