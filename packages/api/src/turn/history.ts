/**
 * Turn history acquisition under the original turn owner (D9). The owner, not
 * the adapter, selects and calls the main-turn history reader and returns one
 * captured admitted history frame. The readers are a port so the bounded
 * joint-acquisition reader can replace them without changing any adapter.
 *
 * This is data ownership, never authorization: the reader's own admitted query
 * decides what is visible, and every later dispatch, publication and completion
 * check stays an independent fresh operation. No allow result is cached.
 *
 * Spec: docs/architecture/engine/turn-kernel.md "Turn history acquisition";
 * docs/architecture/context-engine/session-messages.md "Turn history
 * acquisition belongs to the turn owner". [COMP:api/turn-kernel]
 */
import { createHash } from 'node:crypto'
import type { Message } from '@use-brian/agent-runtime/providers/types.js'
import type { SessionContextAuthority } from '@use-brian/core/memory/session-state-types.js'
import type { ContextScopeAccumulator } from '@use-brian/agent-runtime/security/context-scope.js'
import { getSessionMessages, isExactTelegramHistoryQuote, type SessionMessage } from '../db/sessions.js'
import { readRecentAdmittedSessionDialogue, type ConversationFrame } from '../db/conversation-store.js'
import { readAttendedSessionHistory, type PreparedAttendedSessionHistory } from '../routes/attended-session-context.js'
import { noteAutomaticScopeEvidence } from '../context-scope/resolve-turn-scope.js'
import {tryReadTurnConversationRecord} from '../context-scope/conversation-record-admission.js'
import {telegramKnowledgeGroup, type TelegramKnowledgeGroup} from '../context-scope/telegram-knowledge-audience.js'
import { AuthorityChangedError } from '../context-scope/authority-lease.js'
import {admitModelInput} from '../context-scope/admission.js'
import {executionToolContext} from '@use-brian/agent-runtime/security/execution-context.js'
import {ContextScopeAccumulator as EvidenceAccumulator} from '@use-brian/agent-runtime/security/context-scope.js'
import {DerivedScopeError} from '@use-brian/agent-runtime/security/derived-scope.js'
import {conversationRecordSelectedRow} from '../db/conversation-record.js'
import type { PublicTurnConversationBinding } from '../db/public-conversation.js'
import type {ScopeSource} from '@use-brian/agent-runtime/security/derived-scope.js'
import {bindScopeSources,boundScopeSources} from '@use-brian/agent-runtime/security/source-evidence.js'
import {readRetainedConversationTextFrame} from '../db/session-context-revisions.js'
import { clipRecent, recentDialogueLimit, recentDialogueScanLimit } from './recent-dialogue.js'
import {privateHistoryText} from '../db/session-legacy-history.js'
import {privateTranscriptText, readPrivateTranscript} from '../db/private-transcript.js'
import {previousRecentTextBoundary,recentTextSlots,selectVerifiedChannelRecentText,selectVerifiedChannelRecentTextWindows,type TelegramTextWindow} from '../db/verified-channel-record.js'
import {assertScopeEvidenceFitsCeiling,scopeEvidenceFailureOf} from '../context-scope/caller-evidence.js'
import { ContextVerificationUnavailableError, isAudienceScopeRestriction } from '../context-scope/delivery-failure.js'

/** The initial routing read failed before classifiers or preflight could run. */
export class InitialHistoryCaptureInterruptedError extends ContextVerificationUnavailableError {
  constructor(cause: ContextVerificationUnavailableError) {
    super(cause.verificationFailure, cause, 'conversation_history_capture')
  }
}

/** The swappable readers underneath the owner port. */
export type TurnHistoryReaders = {
  /** Canonical native admitted transcript read. */
  native(authority: SessionContextAuthority, sessionId: string, fromSequence?: number | null, throughSequence?: number): Promise<PreparedAttendedSessionHistory>
  /** Stored transcript read for non-native lanes; held rows are always excluded. */
  stored(sessionId: string, options: {
    fromSequence?: number | null
    throughSequence?: number
    publicConversation?: PublicTurnConversationBinding
    telegramTextWindow?: TelegramTextWindow & { firstSequence: number }
  }): Promise<SessionMessage[]>
}

const defaultReaders: TurnHistoryReaders = {
  // Exactly the arguments each adapter passed before the transfer.
  native: (authority, sessionId, fromSequence, throughSequence) => throughSequence === undefined
    ? readAttendedSessionHistory(authority, sessionId, fromSequence)
    : readAttendedSessionHistory(authority, sessionId, fromSequence, throughSequence),
  stored: (sessionId, options) => getSessionMessages(sessionId, { ...options, excludeHeld: true }),
}
let readers: TurnHistoryReaders = defaultReaders

/** Composition/test seam: replace the readers (`null` restores the defaults). */
export function configureTurnHistoryReaders(next: TurnHistoryReaders | null): void {
  readers = next ?? defaultReaders
}

export type TurnHistoryRequest = {
  /** The adapter's native transcript authority; `null` selects the stored reader. */
  native: SessionContextAuthority | null
  /** First retained sequence (compaction boundary); `null` reads the whole transcript. */
  fromSequence?: number | null
  /** Inclusive highest sequence to read. */
  throughSequence?: number
  /** Native only: the topic classifier's captured read continuation. */
  classified?: { topicThroughSequence?: number; readHistory(authority: SessionContextAuthority, fromSequence?: number | null): Promise<PreparedAttendedSessionHistory> }
  /** Stored only (channel): the adapter's declared audience projection. */
  projectStored?: (rows: SessionMessage[]) => Promise<SessionMessage[]>
  /** Stored public lane with its original credential and canonical generation. */
  publicConversation?: PublicTurnConversationBinding
  /** Note automatic scope evidence from the admitted rows on this accumulator. */
  evidence?: ContextScopeAccumulator
}

/** One captured admitted history frame. Data only; never a permission. */
export type CapturedTurnHistory = Readonly<{
  messages: SessionMessage[]
  frame?: ConversationFrame
  readCompleteRecord?: (authority: SessionContextAuthority) => Promise<SessionMessage[]>
  sourceForCurrentInput?: (message: SessionMessage) => ScopeSource | undefined
  readTurnCount?: PreparedAttendedSessionHistory['readTurnCount']
  source: 'native' | 'stored' | 'record'
}>

/** Captures the request synchronously, then reads through the current port. */
export function captureTurnHistory(sessionId: string, input: TurnHistoryRequest): () => Promise<CapturedTurnHistory> {
  const request = { ...input }
  const port = readers
  return async () => {
    if (request.native) {
      const authority=request.native
      // Match the classifier's prior-topic window. Publishing the pending
      // annotation must not change the exact selection used by a tool write.
      const topicThrough = request.classified?.topicThroughSequence
      const record=await tryReadTurnConversationRecord(authority.execution,request.fromSequence,request.throughSequence,topicThrough)
      if(record){
        request.evidence?.noteSource(record.source)
        const count=record.rows.filter(row=>row.role==='user').length
        const assertBound=(current:SessionContextAuthority)=>{
          if(current.execution!==authority.execution||current.accumulator!==authority.accumulator)
            throw new DerivedScopeError('scope_evidence_missing')
        }
        return Object.freeze({messages:record.rows,source:'record' as const,sourceForCurrentInput(message:SessionMessage){
          return message.sessionId===sessionId&&conversationRecordSelectedRow(record,message.id,message.sequenceNum,'user')
            ? record.source : undefined
        },async readCompleteRecord(current:SessionContextAuthority){
          assertBound(current)
          if((request.fromSequence??1)<=1)return record.rows
          const complete=await tryReadTurnConversationRecord(current.execution,null,request.throughSequence,topicThrough)
          if(!complete)throw new DerivedScopeError('scope_source_changed')
          return complete.rows
        },async readTurnCount(current:SessionContextAuthority){
          assertBound(current)
          const scopeAccumulator=new EvidenceAccumulator({sources:[record.source]})
          await admitModelInput({...executionToolContext(current.execution,{appId:'native-session-title-count'}),scopeAccumulator})
          return count
        }})
      }
      const prepared = request.classified
        ? await request.classified.readHistory(request.native, request.fromSequence)
        : await port.native(request.native, sessionId, request.fromSequence, request.throughSequence)
      if (request.evidence) noteAutomaticScopeEvidence(request.evidence, prepared.messages)
      return Object.freeze({ messages: prepared.messages, frame: prepared.frame, readTurnCount: prepared.readTurnCount, source: 'native' as const })
    }
    const stored = await port.stored(sessionId, {
      ...('fromSequence' in request ? { fromSequence: request.fromSequence } : {}),
      ...(request.throughSequence !== undefined ? { throughSequence: request.throughSequence } : {}),
      ...(request.publicConversation ? { publicConversation: request.publicConversation } : {}),
    })
    const messages = request.projectStored ? await request.projectStored(stored) : stored
    if (request.evidence) noteAutomaticScopeEvidence(request.evidence, messages)
    return Object.freeze({ messages, source: 'stored' as const })
  }
}

/**
 * A verified provider room can authorize individual text receipts below its
 * transcript floor. Capture just the visible text under the turn owner. A
 * fresh projection proves the exact bytes and labels before reuse, including
 * background classification. Annotations and file metadata have other owners.
 */
export async function captureProjectedGroupText(
  source: StoredTelegramHistorySource, current: Pick<SessionMessage, 'id' | 'sequenceNum' | 'channelMessageId'>,
  prepareHistory: (request: TurnHistoryRequest) => Promise<CapturedTurnHistory>,
  replyToMessageId?: string,
) {
  const throughSequence = current.sequenceNum
  const window = { fromSequence: Math.max(1, throughSequence - recentDialogueScanLimit), throughSequence }
  const isCurrent = (row: SessionMessage) => row.sessionId === source.sessionId && row.id === current.id
    && row.sequenceNum === throughSequence && row.role === 'user' && !!row.channelMessageId && row.channelMessageId === current.channelMessageId
  const projectStored = async (rows: SessionMessage[]) => {
    if (replyToMessageId) {
      // Resolve the original provider address uniquely across the entire
      // session, even if another post with the same address is in the window.
      const quote = await readers.stored(source.sessionId, { telegramTextWindow: {
        beforeSequence: throughSequence, firstSequence: throughSequence, quoteId: replyToMessageId,
      } })
      rows = [...quote.filter(isExactTelegramHistoryQuote), ...rows.filter(row => isCurrent(row) || row.channelMessageId !== replyToMessageId)]
        .sort((a, b) => a.sequenceNum - b.sequenceNum)
    }
    const dialogueText = (row: SessionMessage) => row.sessionId === source.sessionId && row.channelMessageId
      && (row.role === 'user' || row.role === 'assistant') ? privateHistoryText(row.content, row.role, 'group') : null
    const addressed = rows.filter(row => isCurrent(row) || dialogueText(row))
    return (await source.project(addressed)).flatMap(row => {
      // The exact current receipt admits an overlay of the fresh ingress.
      // Supplying its stored attachment bytes here would bypass that boundary.
      const currentReceipt = isCurrent(row)
      const body = currentReceipt ? null : dialogueText(row)
      if (!body && !currentReceipt) return []
      const message = { ...row, attachments: [], replyToText: null, topicLabel: null, topicConfidence: null,
        content: body ? [{ type: 'text', text: body }] : [] }
      return [bindScopeSources(message, boundScopeSources(row))]
    })
  }
  const { messages } = await prepareHistory({ native: null, ...window, projectStored })
  const digest = (rows: SessionMessage[]) => createHash('sha256')
    .update(JSON.stringify(rows.map(row => [row,boundScopeSources(row)]))).digest('hex')
  const original = digest(messages)
  // Match the paged Telegram reader. The original group's delivered receipts
  // stay bound to the live selection below. Only independent sources belong
  // in the native source accumulator for tools and publication.
  const dialogue = messages.map(row => bindScopeSources({ ...row }, source.sources([row])))
  return { messages: dialogue, async assertCurrent() {
    await source.assertCurrent()
    const rows = await readers.stored(source.sessionId, window)
    if (digest(await projectStored(rows)) !== original) throw new DerivedScopeError('scope_source_changed')
  } }
}

type RecentTurnMessage = SessionMessage & { role: 'user' | 'assistant'; content: { type: 'text'; text: string }[] }

type RecentHistoryInput = Pick<TurnHistoryRequest, 'native' | 'publicConversation' | 'evidence' | 'projectStored'> & { addressedOnly?: boolean }

async function readRecentHistoryPage(sessionId: string, fromSequence: number, throughSequence: number, input: RecentHistoryInput) {
  if (!input.native) {
    const rows = await readers.stored(sessionId, {
      fromSequence, throughSequence, ...(input.publicConversation ? { publicConversation: input.publicConversation } : {}),
    })
    return input.projectStored ? input.projectStored(rows) : rows
  }
  const record = await tryReadTurnConversationRecord(input.native.execution, fromSequence, throughSequence, 0)
  if (record) return record.rows
  // The transcript reader records a page receipt, even on an empty page.
  // Each visible row carries that same receipt. Enroll only selected rows in
  // the turn after the bounded search has finished.
  const privateAuthority = { execution: input.native.execution, accumulator: new EvidenceAccumulator() }
  return await readPrivateTranscript(privateAuthority, sessionId, throughSequence, { fromSequence })
    ?? readRecentAdmittedSessionDialogue(input.native, sessionId, fromSequence, throughSequence, input.addressedOnly)
}

/** Search backwards under the original transcript authority; present the
 * newest eligible dialogue in chronological order. Discovery keeps its
 * independent full-history port. */
export async function readRecentTurnHistory(sessionId: string, beforeSequence: number, input: RecentHistoryInput): Promise<RecentTurnMessage[]> {
  if (!Number.isSafeInteger(beforeSequence) || beforeSequence < 1 || input.native && input.native.execution.lifecycle.sessionId !== sessionId
    || input.publicConversation && input.publicConversation.sessionId !== sessionId) throw new DerivedScopeError('scope_evidence_missing')
  const oldest = Math.max(1, beforeSequence - recentDialogueScanLimit)
  const recent: RecentTurnMessage[] = []
  let end = beforeSequence
  while (end > oldest && recent.length < recentDialogueLimit) {
    const start = Math.max(oldest, previousRecentTextBoundary(end) ?? 1)
    const page = await readRecentHistoryPage(sessionId, start, end - 1, input)
    const visible = page.flatMap<RecentTurnMessage>(row => {
      if (row.sessionId !== sessionId || input.addressedOnly && !row.channelMessageId || row.sequenceNum < start || row.sequenceNum >= end
        || (row.role !== 'user' && row.role !== 'assistant')) return []
      if (Array.isArray(row.content) && row.content.some(block =>
        block?.type === 'tool_use' || block?.type === 'tool_result' || block?.type === 'host_observation')) return []
      const text = privateTranscriptText(row.content, row.role)
      return text ? [bindScopeSources<RecentTurnMessage>({ ...row, role: row.role, content: [{ type: 'text', text }] }, boundScopeSources(row))] : []
    })
    recent.unshift(...visible.slice(-(recentDialogueLimit - recent.length)))
    end = start
  }
  const evidence = input.native?.accumulator ?? input.evidence
  if (evidence) noteAutomaticScopeEvidence(evidence, recent)
  return recent
}

type StoredTelegramHistorySource = {
  kind: 'stored'
  isGroupChat?: boolean
  sessionId: string
  assertCurrent(): Promise<void>
  project(rows: SessionMessage[]): Promise<SessionMessage[]>
  sources(rows: SessionMessage[]): ScopeSource[]
}

export type TelegramHistorySource = (
  | { kind: 'native'; authority: SessionContextAuthority; groupCredential?: TelegramKnowledgeGroup }
  | StoredTelegramHistorySource
  | { kind: 'unavailable' }
) & {
  linkedSpeaker?: { isCurrent(): Promise<boolean>; isRecipient: boolean }
  speakerLabels?(senderIds: readonly string[]): Promise<ReadonlyMap<string, string>>
}

async function verifyHistorySpeaker(source: TelegramHistorySource) {
  if (source.linkedSpeaker && !await source.linkedSpeaker.isCurrent()) throw new AuthorityChangedError(false)
}

export type RecentChannelTextWitness = Readonly<{ window: TelegramTextWindow; fingerprint: string }>
type TranscriptText = { role: 'user' | 'assistant'; text: string }
type AuthoredText = TranscriptText & { senderUserId: string | null; sources: ScopeSource[] }
async function labelChannelDialogue(rows: AuthoredText[], source: TelegramHistorySource) {
  const authors = [...new Set(rows.flatMap(row => row.role === 'user' && row.senderUserId ? [row.senderUserId] : []))]
  const labels = authors.length ? await source.speakerLabels?.(authors) : undefined
  return rows.map(({ role, text, senderUserId, sources }) => bindScopeSources({
    role, text,
    ...(source.speakerLabels && role === 'user' ? { speakerLabel: (senderUserId && labels?.get(senderUserId)) || 'Participant' } : {}),
  }, sources))
}
type TranscriptQuote = ({ status: 'available' } & TranscriptText) | { status: 'unavailable' }

const unavailableQuote = { status: 'unavailable' } as const

async function readStoredTelegramText(source: StoredTelegramHistorySource, window: TelegramTextWindow) {
  const firstSequence = previousRecentTextBoundary(window.beforeSequence) ?? 1
  const rows = await readers.stored(source.sessionId, {
    telegramTextWindow: { ...window, firstSequence },
  })
  const visibleRows = await source.project(rows)
  const dialogue = visibleRows.flatMap<TranscriptText & { row: SessionMessage }>(row => {
    if (row.sessionId !== source.sessionId || row.sequenceNum >= window.beforeSequence
      || (!row.channelMessageId && !window.includeUnaddressedDialogue)
      || (row.sequenceNum < firstSequence && !isExactTelegramHistoryQuote(row))
      || (row.role !== 'user' && row.role !== 'assistant')) return []
    const text = privateHistoryText(row.content, row.role, source.isGroupChat ? 'group' : 'private')
    return text ? [{ row, role: row.role, text }] : []
  })
  const matchedQuote = dialogue.find(({ row }) => isExactTelegramHistoryQuote(row))
  const quote = buildTranscriptQuote(window, matchedQuote)
  const messages = dialogue.filter(({ row }) => row.sequenceNum >= firstSequence)
    .map(({ role, text, row }) => ({ role, text: clipRecent(text), senderUserId: row.senderUserId, sources: source.sources([row]) }))
  const roots = dialogue.map(({ row }) => row)
  const fingerprint = JSON.stringify(dialogue.map(({ row, role, text }) =>
    [row.id, row.channelMessageId, row.sequenceNum, row.senderUserId, role, text, row === matchedQuote?.row, boundScopeSources(row)]))
  return { messages, quote, sources: source.sources(roots), fingerprint }
}

function buildTranscriptQuote(window: TelegramTextWindow, entry?: TranscriptText): TranscriptQuote | undefined {
  if (!window.quoteId) return undefined
  return entry ? { status: 'available', role: entry.role, text: entry.text } : unavailableQuote
}

type NativeTelegramTextSelection = Awaited<ReturnType<typeof selectVerifiedChannelRecentText>>
function projectNativeTelegramText(authority: SessionContextAuthority, selection: NativeTelegramTextSelection): NativeTelegramTextSelection {
  const fitsOriginalCeiling = (candidate: NativeTelegramTextSelection['messages'][number]) => {
    try {
      assertScopeEvidenceFitsCeiling({ sources: [candidate.source] }, authority.execution.security.ceiling, 'caller')
      return true
    } catch (error) {
      if (isAudienceScopeRestriction(scopeEvidenceFailureOf(error))) return false
      throw error
    }
  }
  return {
    messages: selection.messages.filter(fitsOriginalCeiling),
    quote: selection.quote && fitsOriginalCeiling(selection.quote) ? selection.quote : null,
  }
}

/** Recheck only the selection. The surrounding lease and retained-source
 * owners perform the independent live and ancestry checks. */
export async function recentChannelTextSelectionsCurrent(source: TelegramHistorySource, witnesses: readonly RecentChannelTextWitness[], continued: boolean) {
  await verifyHistorySpeaker(source)
  if (source.kind === 'unavailable') return false
  if (source.kind === 'stored') {
    const current = await Promise.all(witnesses.map(async witness => {
      const selection = await readStoredTelegramText(source, witness.window)
      return selection.fingerprint === witness.fingerprint
    }))
    return current.every(Boolean)
  }
  const continuation = continued || witnesses.some(({ window }) => window.quoteId !== undefined) ? source.groupCredential : undefined
  if (continuation && continuation !== telegramKnowledgeGroup(source.authority.execution)) return false
  const pages = await selectVerifiedChannelRecentTextWindows(source.authority.execution, witnesses.map(witness => witness.window), continuation)
  return pages !== null && witnesses.every((witness, index) =>
    JSON.stringify(projectNativeTelegramText(source.authority, pages[index]!)) === witness.fingerprint)
}

/** Positive dialogue excerpts from the exact verified pre-input window. The
 * selector witness is local to the original invocation. Each model/reply
 * boundary independently checks the same slice and its retained source roots. */
export async function readRecentChannelText(source: TelegramHistorySource, window: TelegramTextWindow, signal: AbortSignal, continued: boolean) {
  signal.throwIfAborted()
  await verifyHistorySpeaker(source)
  if (source.kind === 'unavailable') return { available: false as const, quote: buildTranscriptQuote(window) }
  const nextBeforeSequence = previousRecentTextBoundary(window.beforeSequence)
  if (source.kind === 'stored') {
    await source.assertCurrent()
    const { messages, quote, sources, fingerprint } = await readStoredTelegramText(source, window)
    await source.assertCurrent()
    signal.throwIfAborted()
    return { available: true as const, messages: await labelChannelDialogue(messages, source), quote, sources, witness: { window, fingerprint }, nextBeforeSequence,
      verifiedReference: quote?.status === 'available' && source.linkedSpeaker?.isRecipient === true }
  }
  const { authority } = source
  const { execution } = authority
  const continuation = continued || window.quoteId !== undefined ? source.groupCredential : undefined
  if (continuation && continuation !== telegramKnowledgeGroup(execution)) throw new DerivedScopeError('scope_source_changed')
  const select = async () => projectNativeTelegramText(authority, await selectVerifiedChannelRecentText(execution, window, continuation))
  await execution.security.authority.assertCurrent()
  const selection = await select()
  const candidatesById = new Map(selection.messages.map(candidate => [candidate.source.resourceId, candidate]))
  if (selection.quote) candidatesById.set(selection.quote.source.resourceId, selection.quote)
  const witness: RecentChannelTextWitness = { window, fingerprint: JSON.stringify(selection) }
  const sources = [...candidatesById.values()].map(candidate => candidate.source)
  const entries = !sources.length ? new Map<string, TranscriptText>() : await readRetainedConversationTextFrame(authority, sources, async client => {
    const candidates = [...candidatesById.values()]
    const { rows } = await client.query<{ id: string; role: TranscriptText['role']; sequence: number; body: string | null }>(
      'SELECT id, role, sequence, body FROM public.read_conversation_dialogue_text($1,$2,$3,$4,$5)',
      [execution.security.access.workspaceId, execution.lifecycle.sessionId, candidates.map(row => row.source.resourceId),
        candidates.map(row => row.sequence), candidates.map(row => row.digest)],
    )
    if (rows.length !== candidatesById.size) throw new DerivedScopeError('scope_source_changed')
    const textById = new Map<string, TranscriptText>()
    for (const row of rows) {
      const candidate = candidatesById.get(row.id)
      if (!candidate || row.sequence !== candidate.sequence || row.role !== candidate.role) {
        throw new DerivedScopeError('scope_source_changed')
      }
      const text = row.body?.trim()
      if (text) textById.set(row.id, { role: row.role, text })
    }
    return textById
  })
  if (JSON.stringify(await select()) !== witness.fingerprint) throw new DerivedScopeError('scope_source_changed')
  signal.throwIfAborted()
  const messages = selection.messages.flatMap(candidate => {
    const entry = entries.get(candidate.source.resourceId)
    return entry ? [{ role: entry.role, text: clipRecent(entry.text), senderUserId: candidate.senderUserId, sources: [candidate.source] }] : []
  })
  const quoted = selection.quote ? entries.get(selection.quote.source.resourceId) : undefined
  const quote = buildTranscriptQuote(window, quoted)
  return { available: true as const, messages: await labelChannelDialogue(messages, source), quote, sources, witness, nextBeforeSequence,
    verifiedReference: quote?.status === 'available' && (source.linkedSpeaker?.isRecipient === true || !!continuation) }
}

/** Walk fixed-size authorized pages, keeping original dialogue roles and enrolling
 * only the rows that fit the automatic excerpt. Explicit page contents stay intact. */
export async function readAutomaticChannelDialogue<Cursor>(
  firstCursor: Cursor,
  readPage: (cursor: Cursor) => Promise<{ selection: Awaited<ReturnType<typeof readRecentChannelText>>; nextCursor?: Cursor }>,
): Promise<Message[]> {
  const messages: Message[] = []
  let cursor = firstCursor
  for (let scanned = 0; scanned < recentDialogueScanLimit; scanned += recentTextSlots) {
    const { selection, nextCursor } = await readPage(cursor)
    if (!selection.available) break
    const selected = selection.messages.slice(-(recentDialogueLimit - messages.length))
    messages.unshift(...selected.map(message => bindScopeSources<Message>({
      role: message.role, content: message.speakerLabel ? `[${message.speakerLabel}] ${message.text}` : message.text,
    }, boundScopeSources(message))))
    if (messages.length === recentDialogueLimit || nextCursor === undefined) break
    cursor = nextCursor
  }
  return messages
}
