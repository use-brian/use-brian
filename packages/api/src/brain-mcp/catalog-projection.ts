/** Schema projections for direct and compact MCP discovery. [COMP:api/brain-mcp] */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js'
import type { BrainTool } from './tools.js'

/** The exact input contract shared by ordinary and compact discovery. */
export function mcpToolInputSchema(tool: Pick<BrainTool, 'inputSchema'>): Record<string, unknown> {
  const nativeSchema = tool.inputSchema instanceof z.ZodType ? tool.inputSchema : z.object(tool.inputSchema)
  // The SDK converter supports nested unions/effects, while McpServer's
  // discovery silently replaces non-object root schemas with {}. Convert
  // through an object property so all native constraints survive discovery.
  const envelope = toJsonSchemaCompat(z.object({ arguments: nativeSchema }), { strictUnions: true, pipeStrategy: 'input' })
  const nestedSchema = (envelope.properties as Record<string, Record<string, unknown>>).arguments!
  // Rebase references emitted for reused/recursive native fields when
  // unwrapping the temporary object. Values and descriptions stay untouched.
  const inputSchema = JSON.parse(JSON.stringify(nestedSchema, (key, value: unknown) =>
    key === '$ref' && typeof value === 'string' && value.startsWith('#/properties/arguments')
      ? `#${value.slice('#/properties/arguments'.length)}` : value,
  )) as Record<string, unknown>
  return inputSchema
}

// Each request supplies current admission and handlers. Only schema projections
// can be reused across requests. Raw shapes and schemas with dynamic callbacks
// (e.g. a lazy schema or a computed default) must be converted afresh.
function hasStaticProjection(schema: z.ZodTypeAny, checks: (() => boolean)[], seen = new Set<z.ZodTypeAny>()): boolean {
  if (seen.has(schema)) return true
  seen.add(schema)
  const stable = (child: z.ZodTypeAny) => hasStaticProjection(child, checks, seen)
  if (schema instanceof z.ZodObject) {
    // Even a stable ZodObject can use a late or caller-owned shape. Recheck
    // the field identities and order before reusing its conversion.
    const entries = Object.entries<z.ZodTypeAny>(schema.shape)
    checks.push(() => {
      const shape = schema.shape
      const keys = Object.keys(shape)
      return keys.length === entries.length && entries.every(([name, field], i) => keys[i] === name && shape[name] === field)
    })
    return stable(schema._def.catchall) && entries.every(([, field]) => stable(field))
  }
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) return stable(schema.unwrap())
  if (schema instanceof z.ZodArray) return stable(schema.element)
  if (schema instanceof z.ZodUnion || schema instanceof z.ZodEnum) {
    const options = [...schema.options]
    checks.push(() => options.length === schema.options.length && options.every((option, i) => option === schema.options[i]))
    return schema instanceof z.ZodEnum || schema.options.every(stable)
  }
  if (schema instanceof z.ZodRecord) return stable(schema.keySchema) && stable(schema.valueSchema)
  // A caller can recompile a RegExp after passing it to string.regex().
  if (schema instanceof z.ZodString) return !schema._def.checks.some(check => check.kind === 'regex')
  return schema instanceof z.ZodNumber || schema instanceof z.ZodBoolean
    || schema instanceof z.ZodLiteral || schema instanceof z.ZodNull
    || schema instanceof z.ZodUnknown || schema instanceof z.ZodAny || schema instanceof z.ZodNever
}

type Projection = {
  nativeSchema: Record<string, unknown>
  inputSchema: Record<string, unknown> & { type: 'object' }
  digest: string
  operation?: { name: string; description: string; schemaRevision: string }
}
type ToolSchema = Pick<BrainTool, 'name' | 'description' | 'inputSchema'>
const projections = new WeakMap<z.ZodTypeAny, { value: Projection; checks: (() => boolean)[] }>()
export function projectMcpTool(tool: ToolSchema): Projection {
  const schema = tool.inputSchema
  if (schema instanceof z.ZodType) {
    const previous = projections.get(schema)
    if (previous && previous.checks.every(check => check())) return previous.value
  }
  const nativeSchema = mcpToolInputSchema(tool)
  const inputSchema = { ...nativeSchema, type: 'object' as const }
  const projection = { nativeSchema, inputSchema, digest: digest(inputSchema) }
  const checks: (() => boolean)[] = []
  if (schema instanceof z.ZodType && hasStaticProjection(schema, checks)) projections.set(schema, { value: projection, checks })
  return projection
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** Internal descriptor view. Wire responses exposing nativeSchema directly copy it. */
export function projectWorkspaceOperation(tool: ToolSchema) {
  const projection = projectMcpTool(tool)
  const { name, description } = tool
  const descriptor = { name, description, inputSchema: projection.nativeSchema }
  let operation = projection.operation
  if (!operation || operation.name !== name || operation.description !== description) {
    operation = { name, description, schemaRevision: digest(descriptor) }
    projection.operation = operation
  }
  return { ...descriptor, schemaRevision: operation.schemaRevision }
}

// A bounded set of digest pairs, shared by both discovery protocols. The
// lightweight key includes the complete ordered descriptor fingerprints. The
// wire value remains byte-compatible with cursors from other replicas/releases.
const revisions = new Map<string, string>()
export function catalogRevision(identity: unknown, wireValue: unknown): string {
  const key = digest(identity)
  let revision = revisions.get(key)
  if (revision === undefined) {
    revision = digest(wireValue)
    if (revisions.size >= 128) revisions.delete(revisions.keys().next().value!)
    revisions.set(key, revision)
  }
  return revision
}
