import { describe, expect, it } from 'vitest'
import { compileOfficeTemplate } from '@use-brian/core/office/templates/compiler.js'
import { inferOfficeTemplateRouting } from '@use-brian/core/office/templates/routing.js'
import { officeTemplateTokenTargets, type OfficeTemplateBundle } from '@use-brian/office-model'
import { guidedTemplateSnapshot } from '../office-templates.js'
import { generateDocumentFromTemplate } from '../../office/document-generation.js'

const WORKSPACE = '20000000-0000-4000-8000-000000000002'
const ARTIFACT = '20000000-0000-4000-8000-000000000004'
const VERSION = '20000000-0000-4000-8000-000000000005'

describe('[COMP:api/office-routes] guided document token contract', () => {
  it.each([undefined, 'https://example.com'])('compiles and fills CONTENT with website %s without mutating the admitted template', async (canonicalWebsite) => {
    const snapshot = guidedTemplateSnapshot({ artifactId: ARTIFACT, workspaceId: WORKSPACE, family: 'document', title: 'Internal memo', guidance: 'Use for internal company updates.', canonicalWebsite })
    const routing = inferOfficeTemplateRouting(snapshot, 'guided')
    expect([...officeTemplateTokenTargets(snapshot).keys()]).toEqual(['CONTENT'])
    const draft: OfficeTemplateBundle = {
      id: VERSION, workspaceId: WORKSPACE, family: 'document', version: 1, status: 'draft',
      name: 'Internal memo', description: 'Use for internal company updates.', tags: [], locales: ['en-US'],
      whenToUse: ['Internal updates'], whenNotToUse: ['External agreements'], exampleRequests: ['Write an internal update'],
      fields: routing.fields, slideRecipes: routing.slideRecipes, snapshot, resources: [], lockedObjectIds: [],
      allowedRepeatTargetIds: [], requiredEvidence: [], sensitivity: 'internal', visibilityUserIds: [], capabilityVersion: 1, sourceHash: 'a'.repeat(64),
    }
    const compiled = await compileOfficeTemplate({ authoringPath: 'scratch', draft, resources: [] })
    expect(compiled.receipt.ok, JSON.stringify(compiled.receipt.diagnostics)).toBe(true)
    expect(compiled.bundle?.status).toBe('admitted')
    if (!compiled.bundle) throw new Error('Expected admitted template')
    const admittedBefore = structuredClone(compiled.bundle)
    const provider = { async *stream() {
      yield { type: 'message_start' as const, model: 'test' }
      yield { type: 'text_delta' as const, text: JSON.stringify({ title: 'Office update', values: { CONTENT: 'The office closes at 5 pm today.' } }) }
      yield { type: 'message_end' as const, stopReason: 'end_turn' as const, usage: { inputTokens: 1, outputTokens: 1 } }
    } }
    const generated = await generateDocumentFromTemplate({ provider: provider as never, model: 'test', artifactId: WORKSPACE, workspaceId: WORKSPACE, templateVersionId: VERSION, outcome: 'The office closes at 5 pm today.', audience: 'Employees', template: compiled.bundle })
    expect(generated.sections[0]!.nodes[2]).toMatchObject({ kind: 'paragraph', runs: [{ text: 'The office closes at 5 pm today.' }] })
    expect(generated.sections[0]!.nodes.slice(0, 2)).toEqual(snapshot.family === 'document' ? snapshot.sections[0]!.nodes.slice(0, 2) : [])
    expect(generated.sections[0]!.footer).toEqual(snapshot.family === 'document' ? snapshot.sections[0]!.footer : [])
    expect(officeTemplateTokenTargets(generated).size).toBe(0)
    expect(compiled.bundle).toEqual(admittedBefore)
    expect(draft.status).toBe('draft')
  })
})
