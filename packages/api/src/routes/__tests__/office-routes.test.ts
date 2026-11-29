import { createHash } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { officeArtifactRoutes } from '../office-artifacts.js'
import { officeJobRoutes } from '../office-jobs.js'
import { officeTemplateRoutes, type OfficeTemplatesRouteDeps } from '../office-templates.js'
import { internalOfficeCheckpointRoutes } from '../internal-office-checkpoint.js'
import { officeOfflineRoutes } from '../office-offline.js'
import { officeResourceRoutes } from '../office-resources.js'
import { officeCollaborationRoutes } from '../office-collaboration.js'
import { OfficeGenerationUnavailableError } from '../../office/service.js'
import { guidedTemplateSnapshot } from '../office-templates.js'
import { inferOfficeTemplateRouting, officeTemplateRoutingDiagnostics } from '@use-brian/core/office/templates/routing.js'
import { OfficeArtifactSnapshotSchema, OfficeTemplateRoutingDraftSchema, preflightOfficeCandidate } from '@use-brian/office-model'
import {readOfficeGenerationRecovery,resumeOfficeGeneration} from '../../office/generation-recovery.js'

vi.mock('../../office/generation-recovery.js',()=>({
  readOfficeGenerationRecovery:vi.fn(async()=>({canResumeTemplate:true,templateChoices:[]})),
  resumeOfficeGeneration:vi.fn(async()=>({artifactId:'20000000-0000-4000-8000-000000000004',jobId:'20000000-0000-4000-8000-000000000005'})),
}))

// Transport fixtures only; real transaction/RLS proof lives in office-library-scope.integration.
vi.mock('../../db/office-read-projection.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../db/office-read-projection.js')>(),
  readOfficeProjection: async (_user: string, read: () => Promise<import('../../db/office-read-projection.js').OfficeMetadataReply>) => {
    const reply=await read();return (reply.status??200)>=400?reply:{...reply,validForMs:30_000}
  },
}))

const USER = '20000000-0000-4000-8000-000000000001'
const WORKSPACE = '20000000-0000-4000-8000-000000000002'
const ASSISTANT = '20000000-0000-4000-8000-000000000003'
const ARTIFACT = '20000000-0000-4000-8000-000000000004'
const JOB = '20000000-0000-4000-8000-000000000005'
const RESOURCE = '20000000-0000-4000-8000-000000000006'

function app() {
  const server = express()
  server.use(express.json())
  server.use((req, _res, next) => { (req as { userId?: string }).userId = USER; next() })
  const projection = { artifactId: ARTIFACT, family: 'document' as const, title: 'Report', version: 0, lifecycleState: 'active' as const, role: 'edit' as const, job: { id: JOB, status: 'queued', stage: 'queued', errorCode: null } }
  const service = {
    create: vi.fn(async () => ({ artifactId: ARTIFACT, jobId: JOB })),
    get: vi.fn(async ({artifactId}:{artifactId:string}) => ({...projection,artifactId})),
    revise: vi.fn(async () => ({ jobId: JOB, mode: 'direct' as const })),
  }
  const job = { id: JOB, workspaceId: WORKSPACE, artifactId: ARTIFACT, initiatedByUserId: USER, assistantId: ASSISTANT, jobKind: 'create' as const, status: 'running' as const, stage: 'grounding', brief: {}, authorityProjection: {}, templateVersionId: null, baseArtifactVersion: 0, checkpoint: {}, checkpointVersion: 2, leaseToken: null, leaseExpiresAt: null, cancelRequestedAt: null, errorCode: null, createdAt: new Date(), updatedAt: new Date() }
  const artifacts = {
    service,
    generationAvailable: vi.fn(() => true),
    list: vi.fn(async () => [projection]),
    restoreVersion: vi.fn(async () => ({ id: 'v2', version: 2 })),
    getArtifact: vi.fn(async () => ({ id: ARTIFACT, workspaceId: WORKSPACE, defaultWorkspaceRole: 'comment' } as never)),
    resolveAccess: vi.fn(async () => ({ canEdit: true, canManageSharing: true } as never)),
    listVersions: vi.fn(async () => []),
    previewVersion: vi.fn(async () => ({ artifactId: ARTIFACT, family: 'document' } as never)),
    nameVersion: vi.fn(async () => true),
    copyVersion: vi.fn(async () => ({ artifactId: JOB, version: 1 })),
    listSharing: vi.fn(async () => ({status:'ok' as const,workspaceId:WORKSPACE,validForMs:25_000,defaultWorkspaceRole: 'comment' as const, grants: [], members: [{ userId: ASSISTANT, userName: 'Ari Example', email: 'ari@example.com', isOwner: false }] })),
    setGrant: vi.fn(async () => true),
    revokeGrant: vi.fn(async () => true),
    setDefaultWorkspaceRole: vi.fn(async () => true),
    canRestoreVersion: vi.fn(async () => true),
  }
  const jobs = { get: vi.fn(async () => job), events: vi.fn(async () => [{ seq: 1, code: 'office.job.queued' } as never]), steer: vi.fn(async () => ({ id: 'steer-1' })), cancel: vi.fn(async () => true) }
  const templates = {
    readPublished: vi.fn(async () => null),
    list: vi.fn(async () => []),
    getTemplate: vi.fn(async () => ({ id: 'template-1', workspaceId: WORKSPACE, family: 'document' as const, name: 'Pitch', lifecycleState: 'draft' as const, draftArtifactId: ARTIFACT })),
    getArtifact: vi.fn(async () => ({ id: ARTIFACT, workspaceId: WORKSPACE, family: 'document', mode: 'template', title: 'Pitch', headVersion: 0, headVersionId: null, lifecycleState: 'active' } as never)),
    getSnapshot: vi.fn(async () => null),
    createDraft: vi.fn(async () => ({ id: 'template-1' })),
    createTemplateShell: vi.fn(async () => ({ id: ARTIFACT })),
    initializeDraft: vi.fn(async (_params: Parameters<OfficeTemplatesRouteDeps['initializeDraft']>[0]) => true),
    getDraftRouting: vi.fn(async () => null),
    saveDraftRouting: vi.fn(async (_params: Parameters<OfficeTemplatesRouteDeps['saveDraftRouting']>[0]) => true),
    deleteEmptyDraft: vi.fn(async () => true),
    deleteEmptyShell: vi.fn(async () => true),
    createCompileJob: vi.fn(async () => ({ id: JOB })),
    transitionLifecycle: vi.fn(async () => ({ id: 'template-1', lifecycleState: 'deprecated' })),
  }
  server.use('/api/office', officeArtifactRoutes(artifacts))
  server.use('/api/office', officeJobRoutes(jobs))
  server.use('/api/office', officeTemplateRoutes(templates))
  return { server, artifacts, jobs, templates }
}

describe('[COMP:api/office-routes] Office API routes', () => {
  it('projects an older input question without private exception details and refuses text template steering',async()=>{
    const test=app();test.jobs.get.mockResolvedValue({...await test.jobs.get(),status:'needs_input',errorCode:'template_ambiguous',errorDetail:'private exception'} as never)
    const response=await request(test.server).get(`/api/office/jobs/${JOB}`).expect(200)
    expect(response.body.job.inputQuestion).toBe('Which published template should I use?')
    expect(response.body.job.errorDetail).toBeUndefined()
    expect(response.body.job.canResumeTemplate).toBe(true)
    expect(readOfficeGenerationRecovery).toHaveBeenCalledWith(USER,ARTIFACT,JOB)
    await request(test.server).post(`/api/office/jobs/${JOB}/steering`).send({instruction:'Use the uploaded file'}).expect(409)
    expect(test.jobs.steer).not.toHaveBeenCalled()
  })
  it('uses the authenticated identity and exact typed template selection for recovery',async()=>{
    const test=app()
    await request(test.server).post(`/api/office/jobs/${JOB}/template`).send({artifactId:ARTIFACT,templateVersionId:RESOURCE}).expect(202)
    expect(resumeOfficeGeneration).toHaveBeenCalledWith(USER,{artifactId:ARTIFACT,jobId:JOB,templateVersionId:RESOURCE})
    await request(test.server).post(`/api/office/jobs/${JOB}/template`).send({artifactId:ARTIFACT,templateVersionId:RESOURCE,userId:'other'}).expect(400)
  })
  it('creates a shell/job and exposes permission-filtered artifact state', async () => {
    const test = app()
    await request(test.server).get('/api/office/capabilities').expect(200, { generationAvailable: true, generationFamilies: ['document', 'presentation', 'spreadsheet'] })
    await request(test.server).post('/api/office/artifacts').send({ workspaceId: WORKSPACE, assistantId: ASSISTANT, family: 'document', outcome: 'Create a board report', audience: 'Board', additionalContext: 'Use the approved Q2 figures.', sourceHandles: [], idempotencyKey: 'request-12345678' }).expect(202, { artifactId: ARTIFACT, jobId: JOB })
    expect(test.artifacts.service.create).toHaveBeenCalledWith(expect.objectContaining({ additionalContext: 'Use the approved Q2 figures.' }))
    const read = await request(test.server).get(`/api/office/artifacts/${ARTIFACT}`).expect(200)
    expect(read.body.artifact).toMatchObject({ artifactId: ARTIFACT, role: 'edit', job: { id: JOB, stage: 'queued', errorCode: null } })
  })

  describe('[COMP:api/office-history-sharing] immutable history and managed sharing', () => {
  it('lets an active editor restore an earlier artifact version', async () => {
    const test = app()
    const response = await request(test.server).post(`/api/office/artifacts/${ARTIFACT}/restore`).send({ targetVersionId: RESOURCE, expectedVersion: 1, summary: 'Restore the previous revision' }).expect(200)
    expect(response.body).toEqual({ version: { id: 'v2', version: 2 },versions:[] })
    expect(response.headers['cache-control']).toBe('private, no-store')
    expect(response.headers.etag).toBeUndefined()
    expect(Number(response.headers['x-brian-projection-valid-for-ms'])).toBeGreaterThan(0)
    expect(test.artifacts.canRestoreVersion).toHaveBeenCalledWith(USER, ARTIFACT)
    expect(test.artifacts.restoreVersion).toHaveBeenCalledWith({ userId: USER, artifactId: ARTIFACT, targetVersionId: RESOURCE, expectedVersion: 1, summary: 'Restore the previous revision' })
  })

  it('previews, names and copies immutable versions', async () => {
    const test = app()
    const preview=await request(test.server).get(`/api/office/artifacts/${ARTIFACT}/versions/${RESOURCE}/preview`).expect(200)
    const named=await request(test.server).patch(`/api/office/artifacts/${ARTIFACT}/versions/${RESOURCE}`).send({ summary: 'Board-approved draft' }).expect(200,{versions:[]})
    const copied=await request(test.server).post(`/api/office/artifacts/${ARTIFACT}/versions/${RESOURCE}/copy`).send({ title: 'Board report copy' }).expect(201)
    expect(copied.body).toMatchObject({artifactId:JOB,version:1,artifact:{artifactId:JOB}})
    for(const response of [preview,named,copied]){
      expect(response.headers['cache-control']).toBe('private, no-store')
      expect(response.headers.etag).toBeUndefined()
      expect(Number(response.headers['x-brian-projection-valid-for-ms'])).toBeGreaterThan(0)
    }
    expect(test.artifacts.nameVersion).toHaveBeenCalledWith({ userId: USER, artifactId: ARTIFACT, versionId: RESOURCE, summary: 'Board-approved draft' })
    expect(test.artifacts.copyVersion).toHaveBeenCalledWith({ userId: USER, artifactId: ARTIFACT, versionId: RESOURCE, title: 'Board report copy' })
  })

  it('manages member grants and the workspace default only for sharing managers', async () => {
    const test = app()
    const sharing = await request(test.server).get(`/api/office/artifacts/${ARTIFACT}/sharing`).expect(200)
    expect(sharing.body).toMatchObject({ defaultWorkspaceRole: 'comment', canManage: true })
    for(const response of [
      await request(test.server).put(`/api/office/artifacts/${ARTIFACT}/sharing/${ASSISTANT}`).send({ role: 'edit', reason: 'Document owner approved' }).expect(200),
      await request(test.server).delete(`/api/office/artifacts/${ARTIFACT}/sharing/${ASSISTANT}`).expect(200),
      await request(test.server).patch(`/api/office/artifacts/${ARTIFACT}/sharing`).send({ defaultWorkspaceRole: 'view' }).expect(200),
    ]){
      expect(response.body).toMatchObject({defaultWorkspaceRole:'comment',canManage:true})
      expect(response.headers['cache-control']).toBe('private, no-store')
      expect(Number(response.headers['x-brian-projection-valid-for-ms'])).toBeGreaterThan(0)
    }
    expect(test.artifacts.setGrant).toHaveBeenCalledWith({ userId: USER, artifactId: ARTIFACT, targetUserId: ASSISTANT, role: 'edit', reason: 'Document owner approved' })
    expect(test.artifacts.setDefaultWorkspaceRole).toHaveBeenCalledWith({ userId: USER, artifactId: ARTIFACT, role: 'view' })
    test.artifacts.resolveAccess.mockResolvedValue({ canEdit: true, canManageSharing: false } as never)
    await request(test.server).patch(`/api/office/artifacts/${ARTIFACT}/sharing`).send({ defaultWorkspaceRole: 'edit' }).expect(404)
  })
  it('withholds sharing when the bounded member directory changes',async()=>{
    const test=app();test.artifacts.listSharing.mockResolvedValue({status:'changed'} as never)
    const response=await request(test.server).get(`/api/office/artifacts/${ARTIFACT}/sharing`).expect(409,{error:'member_directory_changed'})
    expect(response.headers['x-brian-projection-valid-for-ms']).toBeUndefined()
    expect(response.headers['cache-control']).toBe('private, no-store')
  })
  })

  it('supports late-join events, attributed steering, cancellation, and template drafts', async () => {
    const test = app()
    const events = await request(test.server).get(`/api/office/jobs/${JOB}/events?afterSeq=0`).expect(200)
    expect(events.body.events[0]).toMatchObject({ code: 'office.job.queued' })
    await request(test.server).post(`/api/office/jobs/${JOB}/steering`).send({ instruction: 'Emphasize retention' }).expect(202)
    expect(test.jobs.steer).toHaveBeenCalledWith({ userId: USER, workspaceId: WORKSPACE, jobId: JOB, instruction: 'Emphasize retention' })
    await request(test.server).post(`/api/office/jobs/${JOB}/cancel`).send({}).expect(202)
    await request(test.server).post('/api/office/templates').send({ workspaceId: WORKSPACE, family: 'presentation', name: 'Pitch', description: 'Company pitch', creationMethod: 'guided', canonicalWebsite: 'https://example.com', sensitivity: 'internal' }).expect(201)
    expect(test.templates.createDraft).toHaveBeenCalledWith(expect.objectContaining({ draftArtifactId: ARTIFACT }))
    expect(test.templates.initializeDraft).toHaveBeenCalledWith(expect.objectContaining({ artifactId: ARTIFACT, snapshot: expect.objectContaining({ artifactId: ARTIFACT, family: 'presentation', templateVersionId: null, slides: expect.arrayContaining([expect.objectContaining({ title: 'Title' }), expect.objectContaining({ title: 'Content' })]) }) }))
    expect(test.templates.saveDraftRouting).toHaveBeenCalledWith(expect.objectContaining({ templateId: 'template-1', routing: expect.objectContaining({ source: 'guided', slideRecipes: expect.arrayContaining([expect.objectContaining({ role: 'cover' })]) }) }))
  })

  it('lets a member inspect and adjust inferred slide routing before publish', async () => {
    const test = app()
    const snapshot = guidedTemplateSnapshot({ artifactId: ARTIFACT, workspaceId: WORKSPACE, family: 'presentation', title: 'Company deck', guidance: 'Use for company introductions.' })
    test.templates.getTemplate.mockResolvedValue({ id: 'template-1', workspaceId: WORKSPACE, family: 'presentation', name: 'Company deck', lifecycleState: 'draft', draftArtifactId: ARTIFACT } as never)
    test.templates.getArtifact.mockResolvedValue({id:ARTIFACT,workspaceId:WORKSPACE,family:'presentation',mode:'template',lifecycleState:'active'} as never)
    test.templates.getSnapshot.mockResolvedValue({ snapshot, seq: 1, baseVersion: 0 } as never)
    const inferred = await request(test.server).get('/api/office/templates/template-1/routing').expect(200)
    expect(inferred.body.routing).toMatchObject({ source: 'scratch', slideRecipes: [{ role: 'cover' }, { role: 'section' }] })

    const adjusted = structuredClone(inferred.body.routing)
    adjusted.slideRecipes[1].role = 'comparison'
    adjusted.slideRecipes[1].whenToUse = 'Use when comparing two supported alternatives.'
    adjusted.slideRecipes[1].reviewed = true
    await request(test.server).put('/api/office/templates/template-1/routing').send({ routing: adjusted }).expect(200)
    expect(test.templates.saveDraftRouting).toHaveBeenLastCalledWith({ userId: USER, templateId: 'template-1', routing: adjusted })

    adjusted.fields[0].targetIds = ['20000000-0000-4000-8000-000000000099']
    await request(test.server).put('/api/office/templates/template-1/routing').send({ routing: adjusted }).expect(400)
  })

  it('seeds guided template drafts with editable canonical structure', () => {
    const document = guidedTemplateSnapshot({ artifactId: ARTIFACT, workspaceId: WORKSPACE, family: 'document', title: 'Letterhead', guidance: 'Formal letters with company contact details.', canonicalWebsite: 'https://example.com' })
    expect(() => OfficeArtifactSnapshotSchema.parse(document)).not.toThrow()
    expect(preflightOfficeCandidate(document).ok).toBe(true)
    expect(document.family).toBe('document')
    if (document.family === 'document') {
      expect(document.sections[0].nodes).toMatchObject([{ kind: 'heading' }, { kind: 'heading' }, { kind: 'paragraph' }])
      expect(document.sections[0].footer[0]?.text).toBe('https://example.com')
    }

    const presentation = guidedTemplateSnapshot({ artifactId: ARTIFACT, workspaceId: WORKSPACE, family: 'presentation', title: 'Company deck', guidance: 'Use for general introductions and updates.' })
    expect(() => OfficeArtifactSnapshotSchema.parse(presentation)).not.toThrow()
    expect(preflightOfficeCandidate(presentation).ok).toBe(true)
    expect(presentation.family).toBe('presentation')
    if (presentation.family === 'presentation') {
      expect(presentation.slides.map((slide) => slide.title)).toEqual(['Title', 'Content'])
      const routing = inferOfficeTemplateRouting(presentation, 'guided')
      const optionalTargets = new Set(routing.fields.filter(field => !field.required).flatMap(field => field.targetIds))
      const optionalText = presentation.slides.flatMap(slide => slide.objects).filter(object => optionalTargets.has(object.id)).flatMap(object => object.kind === 'text' ? object.runs.map(run => run.text) : [])
      expect(optionalText).toHaveLength(2)
      expect(optionalText.every(text => text === '')).toBe(true)
    }

    const spreadsheet = guidedTemplateSnapshot({ artifactId: ARTIFACT, workspaceId: WORKSPACE, family: 'spreadsheet', title: 'Operating tracker', guidance: 'Use for recurring company operations.' })
    expect(() => OfficeArtifactSnapshotSchema.parse(spreadsheet)).not.toThrow()
    expect(preflightOfficeCandidate(spreadsheet).ok).toBe(true)
    expect(spreadsheet.family).toBe('spreadsheet')
    if (spreadsheet.family === 'spreadsheet') {
      expect(spreadsheet.worksheets[0].cells).toContainEqual(expect.objectContaining({ address: 'B6', value: '{{CONTENT}}', locked: false }))
    }
  })

  it.each(['document', 'presentation', 'spreadsheet'] as const)('keeps %s usage instructions out of visible starter content', (family) => {
    const guidance = 'Use only for internal quarterly reports. Never include these authoring instructions in the deliverable.'
    const snapshot = guidedTemplateSnapshot({ artifactId: ARTIFACT, workspaceId: WORKSPACE, family, title: 'Company template', guidance })
    expect(JSON.stringify(snapshot)).not.toContain(guidance)
    expect(preflightOfficeCandidate(snapshot).ok).toBe(true)
  })

  it.each(['document', 'presentation', 'spreadsheet'] as const)('saves valid guided %s routing without a website', async (family) => {
    const test = app()
    await request(test.server).post('/api/office/templates').send({ workspaceId: WORKSPACE, family, name: 'Company template', description: 'Use for internal updates.', creationMethod: 'guided', companyHasNoWebsite: true }).expect(201)
    const snapshot = test.templates.initializeDraft.mock.calls[0]![0]!.snapshot
    const routing = OfficeTemplateRoutingDraftSchema.parse(test.templates.saveDraftRouting.mock.calls[0]![0]!.routing)
    expect(routing).toEqual(inferOfficeTemplateRouting(snapshot, 'guided'))
    expect(officeTemplateRoutingDiagnostics(snapshot, routing)).toEqual([])
    expect(routing.fields.length).toBeGreaterThan(0)
    if (family !== 'presentation') {
      expect(routing.fields).toEqual([expect.objectContaining({ name: 'CONTENT', type: 'plainText', targetIds: [expect.any(String)] })])
    }
    test.templates.getTemplate.mockResolvedValue({ id: 'template-1', workspaceId: WORKSPACE, family, name: 'Company template', lifecycleState: 'draft', draftArtifactId: ARTIFACT } as never)
    test.templates.getArtifact.mockResolvedValue({ id: ARTIFACT, workspaceId: WORKSPACE, family, mode: 'template', lifecycleState: 'active' } as never)
    test.templates.getSnapshot.mockResolvedValue({ snapshot, seq: 1, baseVersion: 0 } as never)
    await request(test.server).put('/api/office/templates/template-1/routing').send({ routing }).expect(200)
    expect(test.templates.saveDraftRouting).toHaveBeenLastCalledWith({ userId: USER, templateId: 'template-1', routing })
  })

  it('accepts an explicit no-website choice during guided template setup', async () => {
    const test = app()
    await request(test.server).post('/api/office/templates').send({ workspaceId: WORKSPACE, family: 'document', name: 'Internal memo', description: 'Internal company updates', creationMethod: 'guided', companyHasNoWebsite: true, sensitivity: 'internal' }).expect(201)
    expect(test.templates.initializeDraft).toHaveBeenCalledWith(expect.objectContaining({ snapshot: expect.objectContaining({ family: 'document' }) }))
  })

  it('idempotently initializes a linked legacy template draft', async () => {
    const test = app()
    const live = { snapshot: { family: 'document' }, seq: 1, baseVersion: 0 }
    test.templates.getSnapshot.mockResolvedValueOnce(null).mockResolvedValueOnce(live as never)
    await request(test.server).post('/api/office/templates/template-1/draft/initialize').send({ workspaceId: WORKSPACE, draftArtifactId: ARTIFACT }).expect(201, live)
    expect(test.templates.initializeDraft).toHaveBeenCalledOnce()
  })

  it('rejects invalid boundaries before touching stores', async () => {
    const test = app()
    await request(test.server).post('/api/office/artifacts').send({ workspaceId: 'bad' }).expect(400)
    await request(test.server).post('/api/office/templates').send({ workspaceId: WORKSPACE, family: 'document', name: 'Letterhead', description: 'Company letters', creationMethod: 'guided', sensitivity: 'internal' }).expect(400)
    await request(test.server).post(`/api/office/jobs/${JOB}/steering`).send({ instruction: '' }).expect(400)
    expect(test.artifacts.service.create).not.toHaveBeenCalled()
  })

  it('returns a typed retryable error when no generation runner is configured', async () => {
    const test = app()
    test.artifacts.service.create.mockRejectedValueOnce(new OfficeGenerationUnavailableError())
    await request(test.server).post('/api/office/artifacts').send({ workspaceId: WORKSPACE, assistantId: ASSISTANT, family: 'presentation', outcome: 'Company introduction', audience: 'Public', sourceHandles: [], idempotencyKey: 'request-12345678' }).expect(503, { error: 'office_generation_unavailable' })
  })
})

describe('[COMP:api/office-routes] Office checkpoint route', () => {
  it('authenticates doc-sync and commits the exact canonical CAS tuple', async () => {
    const server = express()
    server.use(express.json())
    const checkpoint = vi.fn(async () => ({ version: 5 }))
    server.use(internalOfficeCheckpointRoutes({ sharedSecret: 'sync-secret', checkpoint }))

    await request(server).post('/internal/office-checkpoint').send({ artifactId: ARTIFACT, expectedVersion: 4, canonicalHash: 'a'.repeat(64) }).expect(403)
    const response = await request(server).post('/internal/office-checkpoint').set('x-doc-sync-secret', 'sync-secret').send({ artifactId: ARTIFACT, expectedVersion: 4, canonicalHash: 'a'.repeat(64) }).expect(201)

    expect(response.body).toEqual({ version: 5 })
    expect(checkpoint).toHaveBeenCalledOnce()
    expect(checkpoint).toHaveBeenCalledWith(ARTIFACT, 4, 'a'.repeat(64))
  })

  it('rejects malformed hashes and exposes CAS conflicts', async () => {
    const server = express()
    server.use(express.json())
    const checkpoint = vi.fn(async () => 'conflict' as const)
    server.use(internalOfficeCheckpointRoutes({ sharedSecret: 'sync-secret', checkpoint }))

    await request(server).post('/internal/office-checkpoint').set('x-doc-sync-secret', 'sync-secret').send({ artifactId: ARTIFACT, expectedVersion: 4, canonicalHash: 'bad' }).expect(400)
    await request(server).post('/internal/office-checkpoint').set('x-doc-sync-secret', 'sync-secret').send({ artifactId: ARTIFACT, expectedVersion: 4, canonicalHash: 'b'.repeat(64) }).expect(409, { error: 'version_conflict' })
  })
})

describe('[COMP:api/office-suggestions] Office comment and suggestion workflow', () => {
  function collaboration() {
    const suggestion = { id: RESOURCE, artifactId: ARTIFACT, status: 'open' as const, commandBatch: { commandId: RESOURCE, artifactId: ARTIFACT, baseVersion: 1, actor: { type: 'user', id: USER }, origin: 'manual', kind: 'deleteObject', targetId: JOB } }
    const deps = {
      getArtifact: vi.fn(async () => ({ id: ARTIFACT, workspaceId: WORKSPACE, headVersionId: JOB } as never)),
      resolveAccess: vi.fn(async () => ({ canComment: true, canEdit: true } as never)),
      getSnapshot: vi.fn(async () => ({ snapshot: { id: JOB }, seq: 1, baseVersion: 1 })), appendCommand: vi.fn(), listThreads: vi.fn(async () => []),
      getThreadContext: vi.fn(async () => ({ artifactId: ARTIFACT, workspaceId: WORKSPACE, status: 'open' as const })),
      getMessageContext: vi.fn(async () => ({ artifactId: ARTIFACT, workspaceId: WORKSPACE })),
      ensureCommentVersion: vi.fn<() => Promise<string | null>>(async () => RESOURCE),
      createThread: vi.fn(), reply: vi.fn(async () => ({ id: JOB })), resolve: vi.fn(async () => true),
      updateThread: vi.fn(async () => true), react: vi.fn(async () => true), detachMissingTargets: vi.fn(async () => 0),
      listSuggestions: vi.fn(async () => [suggestion]), getSuggestion: vi.fn(async () => suggestion),
      createSuggestion: vi.fn(), decideSuggestion: vi.fn(async () => true), applySuggestion: vi.fn<() => Promise<'applied' | 'conflict'>>(async () => 'applied'),
      service: { revise: vi.fn() },
    }
    const server = express(); server.use(express.json()); server.use((req, _res, next) => { (req as { userId?: string }).userId = USER; next() }); server.use('/api/office', officeCollaborationRoutes(deps as never))
    return { server, deps, suggestion }
  }

  it('lists authorized proposals and applies an accepted batch before deciding it', async () => {
    const test = collaboration()
    const listed = await request(test.server).get(`/api/office/artifacts/${ARTIFACT}/suggestions`).expect(200)
    expect(listed.body.suggestions).toHaveLength(1)
    await request(test.server).post(`/api/office/suggestions/${RESOURCE}/decision`).send({ decision: 'accepted' }).expect(200, { ok: true })
    expect(test.deps.applySuggestion).toHaveBeenCalledWith({ userId: USER, artifactId: ARTIFACT, suggestionId: RESOURCE, command: test.suggestion.commandBatch })
    expect(test.deps.decideSuggestion).toHaveBeenCalledWith({ userId: USER, suggestionId: RESOURCE, decision: 'accepted', expectedStatus: 'open' })
  })

  it('marks a stale proposal conflicted without accepting it', async () => {
    const test = collaboration(); test.deps.applySuggestion.mockResolvedValue('conflict')
    await request(test.server).post(`/api/office/suggestions/${RESOURCE}/decision`).send({ decision: 'accepted' }).expect(409, { error: 'suggestion_conflict' })
    expect(test.deps.decideSuggestion).toHaveBeenCalledWith({ userId: USER, suggestionId: RESOURCE, decision: 'conflicted', expectedStatus: 'open' })
  })

  it.each([true, false])('anchors a live-only draft with Comment access (canEdit=%s)', async canEdit => {
    const test = collaboration()
    test.deps.resolveAccess.mockResolvedValue({ canComment: true, canEdit } as never)
    test.deps.getArtifact.mockResolvedValue({ id: ARTIFACT, workspaceId: WORKSPACE, headVersionId: null } as never)
    await request(test.server).post(`/api/office/artifacts/${ARTIFACT}/comments`)
      .send({ anchor: { kind: 'block', targetIds: [JOB] }, body: 'Review this draft' }).expect(201)
    expect(test.deps.ensureCommentVersion).toHaveBeenCalledWith(USER, expect.objectContaining({ id: ARTIFACT }))
    expect(test.deps.createThread).toHaveBeenCalledWith(expect.objectContaining({ artifactVersionId: RESOURCE, workspaceId: WORKSPACE, userId: USER }))
  })

  it.each(['denied', 'missing', 'not-ready', 'revoked', 'existing'] as const)('handles %s comment anchoring without bypassing authority', async mode => {
    const test = collaboration()
    test.deps.getArtifact.mockResolvedValue(mode === 'missing' ? null as never : { id: ARTIFACT, workspaceId: WORKSPACE, headVersionId: mode === 'existing' ? JOB : null } as never)
    if (mode === 'denied') test.deps.resolveAccess.mockResolvedValue({ canComment: false } as never)
    if (mode === 'revoked') test.deps.resolveAccess.mockResolvedValueOnce({ canComment: true } as never).mockResolvedValue({ canComment: false } as never)
    if (mode === 'not-ready') test.deps.ensureCommentVersion.mockResolvedValue(null)
    await request(test.server).post(`/api/office/artifacts/${ARTIFACT}/comments`)
      .send({ anchor: { kind: 'block', targetIds: [JOB] }, body: 'Review' })
      .expect(mode === 'existing' ? 201 : mode === 'not-ready' ? 409 : 404)
    if (mode === 'existing') expect(test.deps.createThread).toHaveBeenCalledWith(expect.objectContaining({ artifactVersionId: JOB }))
    else {
      expect(test.deps.createThread).not.toHaveBeenCalled()
      expect(test.deps.service.revise).not.toHaveBeenCalled()
    }
    if (['denied', 'missing', 'existing'].includes(mode)) expect(test.deps.ensureCommentVersion).not.toHaveBeenCalled()
  })

  it('enforces Viewer, Commenter and Editor command roles', async () => {
    const commenter = collaboration()
    commenter.deps.resolveAccess.mockResolvedValue({ canComment: true, canEdit: false } as never)
    await request(commenter.server).post(`/api/office/artifacts/${ARTIFACT}/commands`).send({ expectedSeq: 1, mode: 'apply', command: commenter.suggestion.commandBatch }).expect(202)
    expect(commenter.deps.createSuggestion).toHaveBeenCalledWith(expect.objectContaining({ userId: USER, artifactId: ARTIFACT, affectedObjectIds: [JOB] }))
    expect(commenter.deps.appendCommand).not.toHaveBeenCalled()

    const viewer = collaboration()
    viewer.deps.resolveAccess.mockResolvedValue({ canComment: false, canEdit: false } as never)
    await request(viewer.server).post(`/api/office/artifacts/${ARTIFACT}/commands`).send({ expectedSeq: 1, mode: 'apply', command: viewer.suggestion.commandBatch }).expect(403, { error: 'comment_access_required' })

    const editor = collaboration()
    editor.deps.appendCommand.mockResolvedValue({ snapshot: {}, seq: 2, baseVersion: 1 })
    await request(editor.server).post(`/api/office/artifacts/${ARTIFACT}/commands`).send({ expectedSeq: 1, mode: 'apply', command: editor.suggestion.commandBatch }).expect(200)
    expect(editor.deps.appendCommand).toHaveBeenCalledOnce()
  })

  it.each(['apply', 'suggest'] as const)('binds every nested %s command to the authenticated manual actor', async mode => {
    const test = collaboration()
    test.deps.appendCommand.mockResolvedValue({ snapshot: {}, seq: 2, baseVersion: 1 })
    const atom = { ...test.suggestion.commandBatch, actor: { type: 'assistant', id: RESOURCE }, origin: 'ai' }
    const { kind: _kind, targetId: _targetId, ...base } = atom
    const batch = { ...base, commandId: JOB, kind: 'batch', commands: [atom] }
    await request(test.server).post(`/api/office/artifacts/${ARTIFACT}/commands`).send({ expectedSeq: 1, mode, command: batch }).expect(mode === 'apply' ? 200 : 202)
    const authorized = expect.objectContaining({ actor: { type: 'user', id: USER }, origin: 'manual', commands: [expect.objectContaining({ actor: { type: 'user', id: USER }, origin: 'manual' })] })
    expect(mode === 'apply' ? test.deps.appendCommand : test.deps.createSuggestion).toHaveBeenCalledWith(expect.objectContaining({ [mode === 'apply' ? 'command' : 'commandBatch']: authorized }))
  })

  it('requires Edit to accept or reject a suggestion', async () => {
    const test = collaboration()
    test.deps.resolveAccess.mockResolvedValue({ canComment: true, canEdit: false } as never)
    await request(test.server).post(`/api/office/suggestions/${RESOURCE}/decision`).send({ decision: 'rejected' }).expect(404)
    expect(test.deps.decideSuggestion).not.toHaveBeenCalled()
  })

  it('derives reply workspace from the protected thread and supports task fields and reactions', async () => {
    const test = collaboration()
    await request(test.server).post(`/api/office/comment-threads/${JOB}/replies`).send({ body: 'Looks good', mentions: [USER] }).expect(201)
    expect(test.deps.reply).toHaveBeenCalledWith({ userId: USER, workspaceId: WORKSPACE, threadId: JOB, body: 'Looks good', mentions: [USER] })
    await request(test.server).patch(`/api/office/comment-threads/${JOB}`).send({ assignedUserId: USER, assignedToBrian: false, dueAt: '2026-08-20T00:00:00.000Z' }).expect(200)
    await request(test.server).post(`/api/office/comment-messages/${JOB}/reactions`).send({ reaction: 'check', active: true }).expect(200)
    expect(test.deps.getMessageContext).toHaveBeenCalledWith(USER, JOB)
    await request(test.server).post(`/api/office/artifacts/${ARTIFACT}/comments/detach-missing`).send({}).expect(200, { detached: 0 })
    expect(test.deps.detachMissingTargets).toHaveBeenCalledWith({ userId: USER, artifactId: ARTIFACT, validTargetIds: [JOB] })
  })
})

describe('[COMP:api/office-routes] Office artifact resources', () => {
  it('serves only a live snapshot resource whose bytes match its immutable hash', async () => {
    const bytes = new Uint8Array([137, 80, 78, 71])
    const hash = createHash('sha256').update(bytes).digest('hex')
    const load = vi.fn(async () => ({
      artifact: { id: ARTIFACT, workspaceId: WORKSPACE },
      snapshot: { resources: [{ id: RESOURCE, hash, mime: 'image/png' }] },
    } as never))
    const readResource = vi.fn(async () => ({ bytes, hash, mime: 'image/png', validForMs: 30_000 }))
    const server = express()
    server.use((req, _res, next) => { (req as { userId?: string }).userId = USER; next() })
    server.use('/api/office', officeResourceRoutes({
      load,
      readResource,
      readUpload: vi.fn(),
      persistImage: vi.fn(),
    } as never))

    const response = await request(server).get(`/api/office/artifacts/${ARTIFACT}/resources/${RESOURCE}`).expect(200)
    expect(response.headers['content-type']).toMatch(/^image\/png/)
    expect(response.headers['cache-control']).toBe('private, no-store')
    expect(Buffer.from(response.body)).toEqual(Buffer.from(bytes))
    expect(readResource).toHaveBeenCalledWith(USER, WORKSPACE, RESOURCE)

    await request(server).get(`/api/office/artifacts/${ARTIFACT}/resources/20000000-0000-4000-8000-000000000099`).expect(404)
    expect(readResource).toHaveBeenCalledOnce()
  })

  it('refuses corrupt resource bytes', async () => {
    const expectedHash = createHash('sha256').update(new Uint8Array([1, 2, 3])).digest('hex')
    const server = express()
    server.use((req, _res, next) => { (req as { userId?: string }).userId = USER; next() })
    server.use('/api/office', officeResourceRoutes({
      load: vi.fn(async () => ({ artifact: { workspaceId: WORKSPACE }, snapshot: { resources: [{ id: RESOURCE, hash: expectedHash, mime: 'image/png', validForMs: 30_000 }] } } as never)),
      readResource: vi.fn(async () => ({ bytes: new Uint8Array([9]), hash: expectedHash, mime: 'image/png', validForMs: 30_000 })),
      readUpload: vi.fn(),
      persistImage: vi.fn(),
    } as never))

    await request(server).get(`/api/office/artifacts/${ARTIFACT}/resources/${RESOURCE}`).expect(409, { error: 'office_resource_incomplete', resourceId: RESOURCE })
  })
})
