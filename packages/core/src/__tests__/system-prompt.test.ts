import { describe, it, expect } from 'vitest'
import {
  LAYER_1_SYSTEM_PROMPT,
  RESEARCH_MODE_ADDENDUM,
  FOLLOW_UP_QUESTIONS_ADDENDUM,
  COORDINATOR_BASE_ADDENDUM,
  COORDINATOR_RESEARCH_ADDENDUM,
} from '../system-prompt.js'

describe('[COMP:context-engine/layer-1-system-prompt] system-prompt constants', () => {
  it('LAYER_1_SYSTEM_PROMPT carries the base assistant identity and shipping rules', () => {
    expect(LAYER_1_SYSTEM_PROMPT).toContain('Use Brian')
    expect(LAYER_1_SYSTEM_PROMPT).toContain('How you use tools')
    expect(LAYER_1_SYSTEM_PROMPT).toContain('Two search attempts with no useful results = stop searching')
  })

  it('clarifies materially underspecified commitments without blocking safe work or duplicating approval', () => {
    expect(LAYER_1_SYSTEM_PROMPT).toContain('For reversible work, assume reasonably')
    expect(LAYER_1_SYSTEM_PROMPT).toContain('Before external commitments, ask for missing material details')
    expect(LAYER_1_SYSTEM_PROMPT).toContain('time window, rough headcount, venue')
    expect(LAYER_1_SYSTEM_PROMPT).toContain('A draft or search is not permission to submit')
    expect(LAYER_1_SYSTEM_PROMPT).toContain('Clarify missing inputs before calling the tool')
  })

  it('distinguishes a live recheck from discussion of earlier observations', () => {
    expect(LAYER_1_SYSTEM_PROMPT).toContain('fresh read through an appropriate available tool during the current request')
    expect(LAYER_1_SYSTEM_PROMPT).toContain('Earlier conversation results do not prove that external state is unchanged')
    expect(LAYER_1_SYSTEM_PROMPT).toContain('Reuse a successful host or tool read already obtained for this request')
    expect(LAYER_1_SYSTEM_PROMPT).toContain('summarize or discuss earlier findings without refreshing')
    expect(LAYER_1_SYSTEM_PROMPT).toContain('If a current read is unavailable or fails, say you could not verify')
    expect(LAYER_1_SYSTEM_PROMPT).not.toContain('MUST be answered from a tool result obtained this conversation')
  })

  it('allows opportunistic worker delegation while preferring cheaper concurrency', () => {
    expect(LAYER_1_SYSTEM_PROMPT).toContain('2 or more isolated subtasks')
    expect(LAYER_1_SYSTEM_PROMPT).toContain('connector batch operation')
    expect(LAYER_1_SYSTEM_PROMPT).toContain('sibling concurrency-safe tool calls')
    expect(LAYER_1_SYSTEM_PROMPT).toContain('keep final synthesis with yourself')
  })

  it('LAYER_1_SYSTEM_PROMPT extends honesty-about-what-you-see to operational self-state', () => {
    // Regression — 2026-06-15: the prod "Product" assistant confabulated a
    // "sleeping scheduler" root cause and asserted "no workflow runs executed"
    // without calling getWorkflowRun — contradicting 17 real runs. The honesty
    // section must cover claims about the assistant's OWN operation (run
    // history / status / analytics), not just files and URLs.
    expect(LAYER_1_SYSTEM_PROMPT).toContain('your own operation')
    expect(LAYER_1_SYSTEM_PROMPT).toContain('run history')
    expect(LAYER_1_SYSTEM_PROMPT).toMatch(/haven't checked/)
  })

  it('requires discovery before denying access on a partial tool list', () => {
    expect(LAYER_1_SYSTEM_PROMPT).toContain('use the available capability discovery before denying')
    expect(LAYER_1_SYSTEM_PROMPT).toContain('access could not be verified')
    expect(LAYER_1_SYSTEM_PROMPT).not.toContain('Unlisted = not supported')
  })

  it('bans the em dash and never demonstrates it', () => {
    // Founder rule 2026-07-22: assistants must never emit "—" — humans type
    // "-", and the long dash reads as AI-generated. The prompt few-shots style
    // as much as it instructs, so beyond the ban rule itself the character may
    // not appear anywhere in the emitted constants (the ban line names it
    // once, as a mention). If an edit reintroduces one, this fails.
    const emDashes = (s: string) => s.split('—').length - 1
    expect(LAYER_1_SYSTEM_PROMPT).toContain('Never type the em dash character')
    expect(emDashes(LAYER_1_SYSTEM_PROMPT)).toBe(1)
    for (const addendum of [
      RESEARCH_MODE_ADDENDUM,
      FOLLOW_UP_QUESTIONS_ADDENDUM,
      COORDINATOR_BASE_ADDENDUM,
      COORDINATOR_RESEARCH_ADDENDUM,
    ]) {
      expect(emDashes(addendum)).toBe(0)
    }
  })

  it('FOLLOW_UP_QUESTIONS_ADDENDUM is the opt-in chip-render block', () => {
    expect(FOLLOW_UP_QUESTIONS_ADDENDUM).toContain('<followup>')
    expect(FOLLOW_UP_QUESTIONS_ADDENDUM).toMatch(/2-4 questions/)
  })

  it('RESEARCH_MODE_ADDENDUM suspends the base "two searches and stop" rule', () => {
    expect(RESEARCH_MODE_ADDENDUM).toMatch(/two searches and stop.*suspended/i)
    expect(RESEARCH_MODE_ADDENDUM).toContain('depth is the product')
  })

  it('RESEARCH_MODE_ADDENDUM lists all five operating principles', () => {
    expect(RESEARCH_MODE_ADDENDUM).toContain('Brain-first')
    expect(RESEARCH_MODE_ADDENDUM).toContain('Parallelism')
    expect(RESEARCH_MODE_ADDENDUM).toContain('Triangulation')
    expect(RESEARCH_MODE_ADDENDUM).toContain('Never fabricate')
    expect(RESEARCH_MODE_ADDENDUM).toContain('Synthesize yourself')
  })

  it('RESEARCH_MODE_ADDENDUM keeps the multi-angle stop criterion', () => {
    expect(RESEARCH_MODE_ADDENDUM).toMatch(/3 distinct angles/)
  })

  it('RESEARCH_MODE_ADDENDUM routes ingestion to the right primitive, not loose saveMemory', () => {
    expect(RESEARCH_MODE_ADDENDUM).toContain('updateSelfProfile')
    expect(RESEARCH_MODE_ADDENDUM).toContain('saveContact')
    expect(RESEARCH_MODE_ADDENDUM).toContain('saveCompany')
    expect(RESEARCH_MODE_ADDENDUM).toContain('saveDeal')
    expect(RESEARCH_MODE_ADDENDUM).toMatch(/last resort/i)
  })

  it('RESEARCH_MODE_ADDENDUM defers tactical protocol to the coordinator addendum', () => {
    // The tactical 5-phase steps live in COORDINATOR_RESEARCH_ADDENDUM (this
    // module) — L1 just sets the principles. This deduplication keeps the
    // static research overhead small (~1KB instead of the prior ~3.6KB).
    expect(RESEARCH_MODE_ADDENDUM).toContain('coordinator-mode addendum')
    expect(RESEARCH_MODE_ADDENDUM.length).toBeLessThan(1500)
  })

  it('LAYER_1_SYSTEM_PROMPT keeps confirmations in the UI without prescribing KB auto-saves', () => {
    // Regression — deadlock 2026-06-04: the model asked "Want this saved to the
    // brain?" in prose. The base rule must cover brain saves; the askQuestion-
    // not-prose routing lives in the coordinator addenda (kept out of L1 to
    // hold the fresh-user token budget — see prompt-token-cost.test.ts).
    expect(LAYER_1_SYSTEM_PROMPT).toContain('never ask for text confirmation')
    expect(LAYER_1_SYSTEM_PROMPT).not.toMatch(/Saving facts, research findings, or entities/)
    expect(LAYER_1_SYSTEM_PROMPT).not.toMatch(/Want this saved\?/)
  })

  it('COORDINATOR_RESEARCH_ADDENDUM routes questions through askQuestion, never prose', () => {
    // Regression — deadlock 2026-06-04. A prose question is invisible to the
    // query loop; only askQuestion is terminal + answerable.
    expect(COORDINATOR_RESEARCH_ADDENDUM).toMatch(/askQuestion tool, never prose/)
    expect(COORDINATOR_RESEARCH_ADDENDUM).toMatch(/Don't pre-empt Phase 4/)
    expect(COORDINATOR_RESEARCH_ADDENDUM).toMatch(/Save without asking/)
    // The four-phase protocol is still intact.
    expect(COORDINATOR_RESEARCH_ADDENDUM).toContain('Phase 1 - recall')
    expect(COORDINATOR_RESEARCH_ADDENDUM).toContain('Phase 4 - ingest + reply')
  })

  it('COORDINATOR_BASE_ADDENDUM forbids prose questions while workers run', () => {
    expect(COORDINATOR_BASE_ADDENDUM).toContain('coordinator mode')
    expect(COORDINATOR_BASE_ADDENDUM).toMatch(/askQuestion as your sole action/)
    expect(COORDINATOR_BASE_ADDENDUM).toMatch(/never a plain-text question/i)
  })
})
