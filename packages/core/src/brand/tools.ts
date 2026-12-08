/**
 * The two brand chat tools: `getBrand` (read) and `updateBrandDraft` (write).
 *
 * Both carry `requiresCapability: 'brand'`, so `filterToolsByCapabilities`
 * drops them before injection for an assistant whose owner has switched the
 * primitive off — the model never sees a tool it cannot use. The capability
 * name IS the connector id, which is what makes the Studio Built-in rail's
 * toggle load-bearing (see features/builtin-primitives.md).
 *
 * ## `updateBrandDraft` can never approve
 *
 * It writes `workspace_brands.draft` and nothing else. There is no approve
 * flag, no `activate` argument, and no code path from here to
 * `workspace_brand_versions`. That is the whole point of the two-table split:
 * an assistant proposes, a human with an owner or admin role approves in
 * Studio. A tool that could do both would make the gate a prompt convention
 * rather than a structural one.
 *
 * It is also `requiresConfirmation: true`, which does double duty. It puts an
 * Approve/Deny card in front of the user on interactive surfaces, and — via
 * the confirmation strip both surfaces already run — it keeps the tool off
 * the public API and off an un-deferred A2A consult, neither of which has a
 * human in the loop. Exposure therefore mirrors the KB write tools without a
 * second allow-list to keep in sync.
 *
 * Spec: docs/architecture/features/brand.md → "Tools"
 *
 * [COMP:brand/tools]
 */

import { z } from 'zod'
import {
  BRAND_RECORD_GROUPS,
  BrandRecordPatchSchema,
  BrandRecordSchema,
  mergeBrandRecordPatch,
  type BrandRecord,
  type BrandRecordGroup,
} from '@use-brian/shared'
import { canRead, minSensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'
import { buildTool, type Tool, type ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import type { BrandDetail, BrandRef, BrandStore } from './types.js'

/** Ambient context and both model tools consume the same actor-bound read. */
export async function readBrandForExecution(store: BrandStore,
  context: Pick<ToolContext, 'userId' | 'workspaceId' | 'executionContext'>, ref?: BrandRef,
): Promise<BrandDetail | null> {
  const { userId, workspaceId, executionContext } = context
  if (!workspaceId) return null
  if (!executionContext) return store.get(userId, workspaceId, ref)
  const { access, authority, ceiling, destination } = executionContext.security
  if (userId !== access.userId || workspaceId !== access.workspaceId) return null
  const grant = ceiling.departmentRead
  const clearance = minSensitivity(grant?.base ?? ceiling.clearance,
    grant?.cap ?? 'confidential', destination?.clearance ?? 'confidential')
  await authority.assertCurrent()
  const brand = await store.get(userId, workspaceId, ref, clearance)
  await authority.assertCurrent()
  return brand && brand.workspaceId === workspaceId && canRead(clearance, brand.sensitivity) ? brand : null
}

const scopedBrandUnavailable = 'The requested brand is unavailable in this conversation.'

export type BrandToolEvent =
  | { type: 'brand_read'; brandId: string | null; slug: string | null }
  | { type: 'brand_draft_updated'; brandId: string; slug: string; groups: string[] }

export type BrandToolEventContext = {
  userId: string
  assistantId: string
  sessionId: string
  channelType: string
}

export type BrandToolOptions = {
  /** Receives every primitive event with its tool context. Wire to analytics at boot. */
  onEvent?: (event: BrandToolEvent, ctx: BrandToolEventContext) => void
}

/**
 * Brands require a workspace by definition. Every tool returns an honest
 * error rather than a silent empty result when one is missing — mirrors the
 * `workspaceGate` in the file tools.
 */
function workspaceGate(
  workspaceId: string | null | undefined,
): { data: string; isError: true } | null {
  if (!workspaceId) {
    return {
      data:
        'This assistant is not bound to a workspace, so there is no brand record to read or edit — a brand belongs to a workspace, not to a user or an assistant. Nothing was changed. ' +
        'Do not invent brand values to fill the gap: tell the user the brand is unavailable in this chat, and ask them to move this assistant into a workspace in Studio or continue from a workspace-scoped chat. ' +
        'Retrying from this session will keep failing, whatever the arguments.',
      isError: true,
    }
  }
  return null
}

/**
 * A brand slug miss. Slugs are stable (a brand is edited in place through
 * draft + approve, never superseded into a new row), so a miss means the slug
 * is wrong or the brand lives in another workspace — not that it moved.
 * `getBrand` with no `slug` is the discovery path: there is no list-brands
 * tool, and the workspace default is what almost every call wants anyway.
 */
function brandSlugNotFound(slug: string): string {
  return (
    `No brand with slug "${slug}" in this workspace. ` +
    'Brand slugs are stable, so this one is either misspelled or belongs to a different workspace — it did not move. ' +
    'Call getBrand with no `slug` to read the workspace default brand (which is what almost every call wants) and take the exact slug from its response. ' +
    'Do NOT retry this exact slug.'
  )
}

const slugShape = z
  .string()
  .trim()
  .min(1)
  .max(63)
  .describe('Brand slug. Omit to use the workspace default brand, which is what almost every call wants.')

/** The record as the model sees it, plus the lifecycle facts it must not guess. */
function renderBrand(brand: BrandDetail, which: 'approved' | 'draft', record: BrandRecord) {
  return {
    id: brand.id,
    slug: brand.slug,
    name: brand.name,
    is_default: brand.isDefault,
    status: brand.status,
    /** Which body this is. The model must never present a draft as settled. */
    reading: which,
    approved_version: brand.activeVersion,
    has_unapproved_draft: brand.hasDraft,
    record,
  }
}

export function createBrandTools(
  store: BrandStore,
  opts?: BrandToolOptions,
): { getBrand: Tool; updateBrandDraft: Tool } {
  const eventCtx = (context: BrandToolEventContext): BrandToolEventContext => ({
    userId: context.userId,
    assistantId: context.assistantId,
    sessionId: context.sessionId,
    channelType: context.channelType,
  })

  const getBrand = buildTool({
    name: 'getBrand',
    requiresCapability: 'brand',
    isConcurrencySafe: true,
    isReadOnly: true,
    description:
      'Read this workspace\'s brand record: naming and legal usage, strategy, messaging and voice, color tokens, typography, logo variants, applications, claims, rights, governance, and provenance sources. ' +
      'The ambient brand summary in the system prompt covers writing rules only - call this whenever a decision needs a color value, a font, a logo binding, an approved claim, or a licence. ' +
      'Returns the APPROVED record by default. Pass `include_draft: true` to see unapproved changes as well; a draft is a proposal, never present it as what the company has settled on. ' +
      'Omit `slug` for the workspace default brand.',
    inputSchema: z.object({
      slug: slugShape.optional(),
      include_draft: z
        .boolean()
        .optional()
        .describe('Return the unapproved draft instead of the approved record, when one exists. Default false.'),
    }),
    async execute(input, context) {
      const gate = workspaceGate(context.workspaceId)
      if (gate) return gate

      const brand = await readBrandForExecution(store, context, input.slug ? { slug: input.slug } : undefined)
      opts?.onEvent?.(
        { type: 'brand_read', brandId: brand?.id ?? null, slug: brand?.slug ?? null },
        eventCtx(context),
      )
      if (!brand) {
        return {
          data: context.executionContext ? scopedBrandUnavailable : input.slug
            ? brandSlugNotFound(input.slug)
            : 'This workspace has no brand record at all yet — not an unapproved draft, not an empty shell. A workspace owner creates the first one in Studio. ' +
              'Do NOT invent colors, fonts, claims, or licences to fill the gap, and do not retry this call: say plainly that the workspace has no brand recorded yet and ask the user for whatever specific value you need.',
          isError: true,
        }
      }
      context.scopeAccumulator?.note({ sensitivity: brand.sensitivity })
      context.sensitivity?.note(brand.sensitivity)

      if (input.include_draft && brand.draft) {
        return { data: renderBrand(brand, 'draft', brand.draft) }
      }
      if (brand.activeRecord) {
        return { data: renderBrand(brand, 'approved', brand.activeRecord) }
      }
      if (brand.draft) {
        // Never approved. Say so plainly rather than handing back a draft that
        // reads like settled brand.
        return { data: renderBrand(brand, 'draft', brand.draft) }
      }
      return {
        data:
          `Brand "${brand.slug}" exists but carries no record body yet — neither an approved version nor a draft, so there is nothing to read. ` +
          'Retrying will keep returning nothing. Do NOT invent brand values: tell the user this brand is registered but empty, and that a workspace owner fills it in (and approves it) in Studio.',
        isError: true,
      }
    },
  })

  const updateBrandDraft = buildTool({
    name: 'updateBrandDraft',
    requiresCapability: 'brand',
    requiresConfirmation: true,
    description:
      'Propose a change to this workspace\'s brand record. The change lands in the DRAFT only - it does not take effect until a workspace owner or admin approves it in Studio, which creates a new approved version. You cannot approve; do not tell the user the brand has changed. ' +
      'Each field group you pass REPLACES that group whole - it is not merged field by field. To add one voice trait, call getBrand first and send the complete messaging group back with the new trait included. Groups you omit are left untouched. ' +
      `Groups: ${BRAND_RECORD_GROUPS.join(', ')}. ` +
      'Bind assets by workspace file id, never by path or filename. Do not invent color values, licences, or claims - record only what someone has actually decided.',
    inputSchema: z.object({
      slug: slugShape.optional(),
      changes: BrandRecordPatchSchema.describe(
        'The field groups to replace. At least one required. Same shape as the `record` returned by getBrand.',
      ),
      /** Free text the confirmation card shows the human who has to approve. */
      change_summary: z
        .string()
        .min(1)
        .max(500)
        .optional()
        .describe('One line describing what changed and why, shown to the person approving.'),
    }),

    async describeConfirmation(input) {
      const args = input as { slug?: string; changes?: Record<string, unknown>; change_summary?: string }
      const groups = Object.keys(args.changes ?? {}).filter((g) =>
        (BRAND_RECORD_GROUPS as readonly string[]).includes(g),
      )
      if (groups.length === 0) return null
      const lines = [
        `Update the ${args.slug ? `"${args.slug}"` : 'default'} brand DRAFT`,
        `Replaces in full: ${groups.join(', ')}`,
        'Stays a draft - it takes effect only when an owner or admin approves it in Studio.',
      ]
      if (args.change_summary) lines.push(`Change: ${args.change_summary}`)
      return lines
    },

    async execute(input, context) {
      const gate = workspaceGate(context.workspaceId)
      if (gate) return gate

      const groups = (Object.keys(input.changes) as BrandRecordGroup[]).filter(
        (g) => input.changes[g] !== undefined,
      )
      if (groups.length === 0) {
        return {
          data:
            `No field groups were supplied in \`changes\`, so there was nothing to save. Pass at least one of: ${BRAND_RECORD_GROUPS.join(', ')}. ` +
            'Each group you pass REPLACES that group whole, so call getBrand first and send the complete group back with your edit included. An empty `changes` will keep failing.',
          isError: true,
        }
      }

      const brand = await readBrandForExecution(store, context, input.slug ? { slug: input.slug } : undefined)
      if (!brand) {
        return {
          data: context.executionContext ? scopedBrandUnavailable : input.slug
            ? `${brandSlugNotFound(input.slug)} Nothing was saved.`
            : 'This workspace has no brand record yet, so there is no draft to update — a workspace owner creates the first one in Studio before it can be edited. Nothing was saved. ' +
              'Do not retry: tell the user the workspace has no brand recorded yet and that an owner needs to create it first.',
          isError: true,
        }
      }
      context.scopeAccumulator?.note({ sensitivity: brand.sensitivity })
      context.sensitivity?.note(brand.sensitivity)

      // The base is the draft in flight if there is one, otherwise the
      // approved record — which is exactly D4's "the next edit opens a new
      // draft". Patching the approved record directly would silently discard
      // a colleague's in-flight draft.
      const base = brand.draft ?? brand.activeRecord ?? null
      const merged = mergeBrandRecordPatch(base, input.changes)
      const parsed = BrandRecordSchema.safeParse(merged)
      if (!parsed.success) {
        // Validate the MERGED record, not the patch: a patch can be
        // individually valid and still leave the draft incoherent. Report
        // the field paths so the model can fix its own input rather than
        // retrying the same shape.
        const issues = parsed.error.issues
          .slice(0, 5)
          .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
          .join('; ')
        return {
          data:
            `The change would leave the brand record invalid, so nothing was saved: ${issues}. ` +
            'The patch is validated after merging onto the current record, so a group that looks fine on its own can still fail here. ' +
            'Call getBrand, fix the named field(s) in the complete group, and send that whole group back — retrying this same patch will fail identically.',
          isError: true,
        }
      }

      // `system` marks the lifecycle event bot-authored, which is the
      // self-loop guard: a workflow that itself proposes brand edits would
      // otherwise re-trigger on its own draft write and run forever.
      const saved = await store.saveDraft(
        context.userId,
        context.workspaceId!,
        brand.id,
        parsed.data,
        'system',
      )
      if (!saved) {
        return {
          data:
            `The "${brand.slug}" brand draft was not saved: the store accepted the request but wrote no draft row, which normally means this user lacks permission to propose brand changes in this workspace, or the brand was deleted between the read and the write. Nothing was changed. ` +
            'Do NOT retry the same patch. Call getBrand to see whether the brand still exists, and tell the user their brand change did not go through and may need a workspace owner or admin.',
          isError: true,
        }
      }
      opts?.onEvent?.(
        { type: 'brand_draft_updated', brandId: saved.id, slug: saved.slug, groups },
        eventCtx(context),
      )
      return {
        data:
          `Updated the "${saved.slug}" brand DRAFT (replaced: ${groups.join(', ')}). ` +
          'It is not live yet - a workspace owner or admin approves it in Studio, which creates the next approved version.',
      }
    },
  })

  return { getBrand, updateBrandDraft }
}
