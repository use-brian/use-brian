/**
 * `sendFile` — deliver a workspace file to the current channel as a real
 * document (Telegram document message, Slack file upload, web attachment
 * card). The outbound counterpart of `saveFileToBrain`.
 *
 * The tool moves NO bytes: it resolves metadata via `FilesApi.stat`, runs
 * the gates (delivery surface → sensitivity → caps), and registers an
 * `OutboundAttachment` on `ToolContext.outboundAttachments`. The channel
 * route drains the collector at `turn_complete` and resolves bytes via
 * `FilesApi.readBytes` only for documents that actually deliver.
 *
 * See docs/architecture/features/files.md → "`sendFile`" and
 * docs/architecture/channels/adapter-pattern.md → "Outbound documents".
 * [COMP:files/send-file]
 */

import { z } from 'zod'
import { buildTool, type Tool } from '@use-brian/agent-runtime/tools/types.js'
import { toolTransport } from '@use-brian/agent-runtime/tools/capability-gate.js'
import { scopeEvidenceFromRows } from '@use-brian/agent-runtime/security/context-scope.js'
import type { FilesApi } from './api.js'
import type { WorkspaceFile } from './types.js'
import {
  DOCUMENT_CAPABLE_CHANNELS,
  MAX_ATTACHMENTS_PER_TURN,
  MAX_EXTERNAL_DOCUMENT_BYTES,
  documentByteCapFor,
} from './attachments.js'
import {
  ctxFor,
  errorMessage,
  idOrPathShape,
  policyBlockGate,
  policyConfirmation,
  workspaceGate,
  type ResolveFileToolPolicy,
} from './tool-helpers.js'

function formatMb(bytes: number): string {
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`
}

export function createSendFileTool(
  api: FilesApi,
  opts?: { resolvePolicy?: ResolveFileToolPolicy },
): Tool {
  return buildTool({
    name: 'sendFile',
    requiresCapability: 'files',
    isConcurrencySafe: true,
    // Reads the brain, writes nothing — the side effect (delivery) is owned
    // by the channel route after the turn.
    isReadOnly: true,
    resolveConfirmation: policyConfirmation(opts?.resolvePolicy, 'sendFile'),
    description:
      'Attach an existing workspace file to your reply as a real document (a downloadable file in the chat), preserving the original bytes. ' +
      'Use when the user asks you to send / share / give them a file from the brain. To send freshly written content, first save it with fileWrite, then call sendFile with the saved path. ' +
      'The file is delivered alongside your message — do NOT paste its contents into the reply. ' +
      'For multiple exports (for example XLSX plus PDF), pass their IDs together in the file array to attach them in one call. Batch preparation is all-or-nothing. ' +
      'Registration prepares delivery; files are delivered only after reply validation succeeds. Never claim already delivered from a preparation result. ' +
      'Confidential files can only be attached in web chat. Limits: 5 attachments per reply; 45 MB per file on messaging channels. ' +
      'If this tool returns an error, relay the reason honestly — never claim a file was sent when it was not.',
    inputSchema: z.object({
      file: z.union([idOrPathShape, z.array(idOrPathShape).min(1).max(MAX_ATTACHMENTS_PER_TURN)])
        .describe('UUID/path of one file, or up to five UUIDs/paths to attach atomically in one call.'),
      caption: z
        .string()
        .min(1)
        .max(512)
        .optional()
        .describe('Optional short caption shown with the document (plain text).'),
    }),
    async execute(input, context) {
      const gate = workspaceGate(context.workspaceId)
      if (gate) return gate
      const policyGate = await policyBlockGate(opts?.resolvePolicy, 'sendFile', context)
      if (policyGate) return policyGate

      // ── Gate 1: delivery surface ──
      // Transport, not channelType: an anchored web thread (doc, Office,
      // feed) stores its anchor in channelType but is delivered on web.
      const transport = toolTransport(context)
      const collector = context.outboundAttachments
      if (!collector) {
        return {
          data:
            'File attachments cannot be delivered from this context — no chat channel is attached to this turn. ' +
            'Tell the user to ask in a direct chat (web, Telegram, or Slack) instead.',
          isError: true,
        }
      }
      // A channel whose adapter ignores `documents` must be refused HERE.
      // The pipeline hands documents to every adapter and the incapable ones
      // drop them silently, so without this the tool would report success and
      // the model would tell the user a file is attached that never arrives.
      // `channelDocumentsSupported` admits a channel INSTANCE that proved the
      // capability at runtime (a custom bridge declaring `documents` in its
      // state report) without widening the static per-type set.
      if (!DOCUMENT_CAPABLE_CHANNELS.has(transport) && context.channelDocumentsSupported !== true) {
        const where = 'Tell the user to fetch the file from the web app, or to ask again on web chat, Telegram, or Slack.'
        return {
          data:
            transport === 'whatsapp'
              ? `File attachments are not supported on WhatsApp. ${where}`
              : `File attachments are not supported on this channel (${transport}). ${where}`,
          isError: true,
        }
      }

      const files: WorkspaceFile[] = []
      const references = Array.isArray(input.file) ? input.file : [input.file]
      const external = transport !== 'web'
      const byteCap = external ? documentByteCapFor(transport) : MAX_EXTERNAL_DOCUMENT_BYTES
      for (const reference of references) {
        const result = await api.stat(ctxFor(context), reference)
        if (!result.ok) return { data: errorMessage(result.error), isError: true }
        const file = result.value

        // Preflight every file before registering any part of the batch.
        if (external && file.sensitivity === 'confidential') {
          return {
            data: 'The requested file is confidential and can only be shared in the web app chat. Tell the user to open it there — do not paste its contents here.',
            isError: true,
          }
        }
        if (external && file.sizeBytes > byteCap) {
          return {
            data: `${file.path} is ${formatMb(file.sizeBytes)} — over the ${formatMb(byteCap)} limit for this channel. Tell the user to download it from the web app.`,
            isError: true,
          }
        }
        if (!files.some(existing => existing.id === file.id)) files.push(file)
      }
      const outcome = collector.noteBatch(files.map(file => ({
        fileId: file.id,
        workspaceId: context.workspaceId!,
        path: file.path,
        name: file.name,
        mime: file.mime,
        sizeBytes: file.sizeBytes,
        caption: input.caption,
      })))
      if (outcome === 'cap_reached') {
        return {
          data: `Attachment limit reached for this reply (${MAX_ATTACHMENTS_PER_TURN}). Send the remaining files in a follow-up message.`,
          isError: true,
        }
      }
      return {
        data: outcome === 'duplicate'
          ? 'These files are already prepared for this reply. Delivery happens only after reply validation succeeds.'
          : `Prepared ${files.map(file => `${file.path} (${file.sizeBytes} bytes, ${file.mime})`).join(', ')} for this reply. Delivery happens only after reply validation succeeds — do not paste the contents.`,
        // Native message publication retains the exact file ID/version, not
        // just metadata text or an unrelated parent Office observation.
        scopeEvidence: scopeEvidenceFromRows(files),
      }
    },
  })
}
