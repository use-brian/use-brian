/** Shared accepted-content, readiness and manual delivery boundary. [COMP:feed/draft-projection] */
import { FEED_MEDIA_CAPS, FEED_TEXT_CAPS, feedLinkedInLongForm, feedMediaSchema, isFeedLinkedInManualMode, type FeedComposition, type FeedTarget, type FeedLinkedInIssue } from '@use-brian/shared'
import { projectFeedLinkedIn, projectFeed, walkFeed, feedCompositionHtml, feedText, canonicalFeedValue } from '@use-brian/doc-model/feed.js'
import type { FilesApi } from '@use-brian/core/workspace-files/api.js'
import { withFeedTransaction, readFeedCopy, requireFeedComposition, assertFeedFiles, FeedCollaborationError, type FeedActor, type StructuredFeedContent } from '../db/feed-collaboration-store.js'
import { query } from '../db/client.js'
export type FeedReadinessIssue = { code: FeedLinkedInIssue['code'] | 'unfinished_slot' | 'empty_post' | 'text_limit' | 'media_limit' | 'duplicate_media' | 'unsupported_format' | 'invalid_thread' | 'article_fields'; target: FeedTarget }
export function feedOutputProjection(content: StructuredFeedContent, platform: string) {
  const projection = projectFeed(content.composition); const issues: FeedReadinessIssue[] = []
  if (platform === 'linkedin') {
    const linkedin = projectFeedLinkedIn(content.composition, content.linkedin, content)
    const missing = walkFeed(content.composition).filter(r => r.node.type === 'generationPlaceholder').map(r => ({ kind: 'block' as const, segmentId: r.segmentId, blockId: r.node.attrs.id }))
    return { ...projection, text: linkedin.text, plainText: linkedin.text, threadSegments: [linkedin.text], html: feedCompositionHtml(content.composition),
      issues: linkedin.blockers.map(issue => ({ code: issue.code, target: { kind: 'post' as const } })), missing,
      manualArticle: isFeedLinkedInManualMode(linkedin.mode), platform,
      postFormat: content.postFormat, article: content.article, linkedin }
  }
  const format = content.postFormat ?? 'post'; const rows = walkFeed(content.composition)
  const missing = rows.filter(item => item.node.type === 'generationPlaceholder').map(item => ({ kind: 'block' as const, segmentId: item.segmentId, blockId: item.node.attrs.id }))
  issues.push(...missing.map(target => ({ code: 'unfinished_slot' as const, target })))
  const plainSegments = content.composition.segments.map(segment => segment.content.map(feedText).filter(Boolean).join('\n\n'))
  if (!plainSegments.some(text => text.trim()) && !projection.media.length) issues.push({ code: 'empty_post', target: { kind: 'post' } })
  if (!(platform in FEED_MEDIA_CAPS) || format === 'thread' && platform !== 'twitter' || format === 'article' && platform !== 'linkedin') issues.push({ code: 'unsupported_format', target: { kind: 'post' } })
  if (format === 'thread' && (plainSegments.length < 2 || plainSegments.length > 25 || plainSegments.some(text => !text.trim()))) issues.push({ code: 'invalid_thread', target: { kind: 'post' } })
  // Native article publishing is unavailable. Inline articles use the ZIP;
  // legacy link-card articles retain their existing source/title contract.
  const manualArticle = format === 'article' && projection.inlineImages.length > 0
  if (format === 'article' && !manualArticle && (!content.article?.title.trim() || !/^https?:\/\//i.test(content.article?.sourceUrl ?? ''))) issues.push({ code: 'article_fields', target: { kind: 'post' } })
  if (!manualArticle) for (let i = 0; i < plainSegments.length; i++) {
    const text = plainSegments[i]!; const length = platform === 'twitter' ? feedXLength(text) : text.length
    if (length > (FEED_TEXT_CAPS[platform] ?? 100_000)) issues.push({ code: 'text_limit', target: { kind: 'block', segmentId: content.composition.segments[i]!.id, blockId: content.composition.segments[i]!.content[0]!.attrs.id } })
  }
  if (projection.media.length > (FEED_MEDIA_CAPS[platform] ?? 1)) issues.push({ code: 'media_limit', target: { kind: 'post' } })
  if (new Set(projection.media.map(item => item.fileId)).size !== projection.media.length) issues.push({ code: 'duplicate_media', target: { kind: 'post' } })
  return { ...projection, linkedin: undefined, plainText: plainSegments.join('\n\n'), html: feedCompositionHtml(content.composition), issues, missing, manualArticle, platform, postFormat: format, article: content.article }
}
export function feedXLength(text: string): number {
  const points = (value: string) => [...value].reduce((sum, char) => { const p = char.codePointAt(0)!; return sum + (p <= 4351 || p >= 8192 && p <= 8205 || p >= 8208 && p <= 8223 || p >= 8242 && p <= 8247 ? 1 : 2) }, 0)
  let total = 0; let cursor = 0
  for (const match of text.matchAll(/https?:\/\/[^\s]+/gu)) { total += points(text.slice(cursor, match.index)) + 23; cursor = match.index! + match[0].length }
  return total + points(text.slice(cursor))
}
export type FeedSavedCanonical = { revision: number; content: StructuredFeedContent }
export async function readFeedSaveProjection(actor: FeedActor, expectedRevision: unknown, platform: string) {
  // Legacy saves keep their established contract. An upgraded row always
  // enters the locked command authority and requires an explicit revision.
  const row = (await query('SELECT content FROM feed_post_working_copies WHERE session_id=$1', [actor.sessionId])).rows[0]
  if (row?.content?.schemaVersion !== 2) return null
  return withFeedTransaction(actor, async (client, scope) => {
    const copy = await readFeedCopy(client, actor.sessionId)
    if (!copy || !Number.isSafeInteger(expectedRevision) || copy.revision !== expectedRevision) throw new FeedCollaborationError(409, 'revision_conflict')
    const content = requireFeedComposition(copy.content); await assertFeedFiles(client, actor, scope, content.composition, [], content.linkedin)
    return { projection: feedOutputProjection(content, platform), canonical: { revision: copy.revision, content } satisfies FeedSavedCanonical }
  })
}
export async function assertFeedSavedReady(actor: FeedActor, canonical: FeedSavedCanonical | undefined, platform: string) {
  const current = (await query('SELECT content FROM feed_post_working_copies WHERE session_id=$1', [actor.sessionId])).rows[0]
  if (current?.content?.schemaVersion !== 2 && !canonical) return null
  if (!canonical) throw new FeedCollaborationError(409, 'save_current_composition_required')
  const saved = await readFeedSaveProjection(actor, canonical.revision, platform)
  if (!saved) throw new FeedCollaborationError(409, 'save_current_composition_required')
  if (canonicalFeedValue(saved.canonical.content) !== canonicalFeedValue(canonical.content)) throw new FeedCollaborationError(409, 'saved_composition_conflict')
  if (saved.projection.issues.length) throw new FeedCollaborationError(409, saved.projection.issues[0]!.code)
  if (platform !== 'email' && saved.canonical.content.sourceSensitivity && saved.canonical.content.sourceSensitivity !== 'public') {
    const release = (await query('SELECT public_release FROM feed_post_working_copies WHERE session_id=$1', [actor.sessionId])).rows[0]?.public_release
    if (release?.audience !== 'public' || release.revision !== canonical.revision) throw new FeedCollaborationError(409, 'public_release_required')
  }
  return saved
}
const extension = (mime: string) => ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' })[mime] ?? 'bin'
const archiveText = (text: string) => text.replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]!)
const articleStyle = `
  body { box-sizing: border-box; max-width: 768px; margin: 32px auto; padding: 0 min(3vw, 24px); font: 400 16px/24px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; color: #191919; overflow-wrap: anywhere }
  header { margin-bottom: 40px }
  header h1, main { margin-inline: min(4%, 24px) }
  header h1 { margin-block: 0; font-size: 32px; font-weight: 600; line-height: 40px; letter-spacing: normal; white-space: pre-wrap }
  header figure + h1 { margin-top: 32px }
  header img { width: 100%; aspect-ratio: 16 / 9; object-fit: cover }
  figcaption { padding: 8px 12px; font-size: 12px; line-height: 16px; text-align: center; color: #555; white-space: pre-wrap }
  img { display: block; max-width: 100%; height: auto }
  figure, section > * { margin: 0 }
  section > * + * { margin-top: 32px }
  h1, h2 { font-weight: 600; font-size: 24px; line-height: 32px }
  h3, h4, h5, h6 { font-weight: 600; font-size: 20px; line-height: 28px }
  :is(ul, ol) { padding-inline-start: 32px }
  li { padding-inline-start: 8px }
  li > p { margin: 0 }
  li + li { margin-top: 8px }
  blockquote { padding-inline-start: 16px; border-inline-start: 3px solid currentColor; font-style: italic }
  a { color: #0a66c2 }
  pre { padding: 16px; border-radius: 8px; background: #f5f5f5; white-space: pre-wrap }
  hr { border: 0; border-top: 1px solid #ddd }
`
export async function exportFeedArticle(actor: FeedActor, expectedRevision: number, acknowledgeOmissions: boolean, files?: FilesApi) {
  const saved = await withFeedTransaction(actor, async (client, scope) => {
    const copy = await readFeedCopy(client, actor.sessionId)
    if (!copy || copy.revision !== expectedRevision) throw new FeedCollaborationError(409, 'revision_conflict')
    const content = requireFeedComposition(copy.content); await assertFeedFiles(client, actor, scope, content.composition, [], content.linkedin)
    const projection = projectFeed(content.composition)
    const linkedin = projectFeedLinkedIn(content.composition, content.linkedin, content)
    if (linkedin.blockers.length) {
      if (linkedin.mode === 'newsletter_edition') throw new FeedCollaborationError(409, 'newsletter_not_ready')
      if (linkedin.mode === 'article') throw new FeedCollaborationError(409, linkedin.blockers[0]!.code)
    }
    if (projection.missingSlots.length && !acknowledgeOmissions) throw new FeedCollaborationError(409, 'acknowledge_omitted_slots')
    return { content, projection, linkedin, scope }
  }, false)
  // jszip loads at export time, never at module evaluation (M4 step 5).
  const { default: JSZip } = await import('jszip')
  const zip = new JSZip(); const date = new Date('1980-01-01T00:00:00Z'); const assetPath = (id: string, mime: string) => `assets/${id}.${extension(mime)}`
  let total = 0
  const manifest: Array<{fileId:string;path:string;alt:string;blockId?:string;placement:string}> = []
  const allMedia = [...saved.projection.media]
  const longForm = isFeedLinkedInManualMode(saved.linkedin.mode) ? feedLinkedInLongForm(saved.content.linkedin) : undefined
  const cover = longForm?.coverFileId
  if (cover && !allMedia.some(m=>m.fileId===cover)) {
    if(!files)throw new FeedCollaborationError(503,'image_storage_unavailable')
    const row=await files.readBytes({workspaceId:saved.scope.workspaceId,userId:actor.userId,assistantId:actor.assistantId,assistantKind:'app',clearance:saved.scope.memberClearance as 'public'|'internal'|'confidential',compartments:saved.scope.memberCompartments},cover)
    if(!row.ok)throw new FeedCollaborationError(403,'file_unavailable')
    if(!feedMediaSchema.shape.mimeType.safeParse(row.value.file.mime).success)throw new FeedCollaborationError(400,'linkedin_cover_image_required')
    total+=row.value.bytes.length
    if(total>100*1024*1024)throw new FeedCollaborationError(413,'article_assets_too_large')
    zip.file(assetPath(cover,row.value.file.mime),row.value.bytes,{date})
    manifest.push({fileId:cover,path:assetPath(cover,row.value.file.mime),alt:longForm?.coverCaption??'',placement:'cover'})
  }
  for (const media of allMedia) {
    if (!files) throw new FeedCollaborationError(503, 'image_storage_unavailable')
    const result = await files.readBytes({ workspaceId: saved.scope.workspaceId, userId: actor.userId, assistantId: actor.assistantId, assistantKind: 'app', clearance: saved.scope.memberClearance as 'public' | 'internal' | 'confidential', compartments: saved.scope.memberCompartments }, media.fileId)
    if (!result.ok || result.value.file.mime !== media.mimeType) throw new FeedCollaborationError(403, 'file_unavailable')
    total += result.value.bytes.length
    if (total > 100 * 1024 * 1024) throw new FeedCollaborationError(413, 'article_assets_too_large')
    zip.file(assetPath(media.fileId, media.mimeType), result.value.bytes, { date })
    const block=walkFeed(saved.content.composition).find(r=>r.node.type==='image'&&r.node.attrs.fileId===media.fileId)
    manifest.push({fileId:media.fileId,path:assetPath(media.fileId,media.mimeType),alt:media.alt??'',blockId:block?.node.attrs.id,placement:block?.node.type==='image'?block.node.attrs.placement:'attachment'})
  }
  if(cover&&!manifest.some(asset=>asset.placement==='cover')){const body=manifest.find(asset=>asset.fileId===cover);if(body)manifest.unshift({...body,alt:longForm?.coverCaption??'',placement:'cover',blockId:undefined})}
  // Recheck after potentially slow byte reads before exposing the archive.
  await withFeedTransaction(actor, async (client, scope) => {const current=await readFeedCopy(client,actor.sessionId);if(current?.revision!==expectedRevision)throw new FeedCollaborationError(409,'revision_conflict');await assertFeedFiles(client, actor, scope, saved.content.composition, [], saved.content.linkedin)}, false)
  const html = feedCompositionHtml(saved.content.composition, assetPath)
  const context=saved.content.linkedin
  const title = longForm?.title || saved.content.title
  const newsletter = context?.mode === 'newsletter_edition' && context.newsletter ? {
    ...context.newsletter, editionTitle: title, coverFileId: longForm?.coverFileId, coverCaption: longForm?.coverCaption,
  } : null
  const coverAsset = manifest.find(asset => asset.placement === 'cover')
  const coverHtml = coverAsset
    ? `<figure><img src="${archiveText(coverAsset.path)}" alt="${archiveText(coverAsset.alt)}">${coverAsset.alt ? `<figcaption>${archiveText(coverAsset.alt)}</figcaption>` : ''}</figure>`
    : ''
  const header = isFeedLinkedInManualMode(saved.linkedin.mode)
    ? `<header>${coverHtml}<h1>${archiveText(title)}</h1></header>`
    : ''
  zip.file('article.html', `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${archiveText(title)}</title><style>${articleStyle}</style></head><body>${header}<main>${html}</main></body></html>`, { date })
  zip.file('article.txt',saved.linkedin.text,{date})
  zip.file('manifest.json',JSON.stringify({version:1,revision:expectedRevision,title,author:{kind:context?.authorKind??'person',display:context?.authorDisplay??'',destinationId:context?.destinationId??null},newsletter,assets:manifest},null,2)+'\n',{date})
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 }, platform: 'UNIX' })
}
