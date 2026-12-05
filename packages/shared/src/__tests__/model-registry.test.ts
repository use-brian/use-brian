import { describe, it, expect } from 'vitest'
import {
  MODEL_REGISTRY,
  registryRow,
  registryRowForPricing,
  tierModelIds,
  tierForModelId,
  chatTierDefaults,
  tierCaseExpression,
  tierClassifierExpression,
  modelRates,
  modelContextWindow,
  providerAliasMap,
  recordedAliasIds,
  providerModelIds,
  providerPricingIds,
  decisionModelRows,
  isChatModelRow,
  menuForClass,
  MutableProviderAvailability,
  bracketFor,
  effectiveRatePerMTok,
  UNKNOWN_MODEL_RATES,
  type ModelRates,
} from '../model-registry.js'

describe('[COMP:providers/model-registry] registry integrity', () => {
  it.each(['standard', 'pro', 'max', 'research'] as const)('orders Codex %s candidates newest generation first', tier => {
    const cls = tier === 'standard' || tier === 'pro' ? 'standard-pro' : tier
    const generations = menuForClass(cls)
      .filter(row => row.provider === 'openai-codex' && row.tier === tier)
      .map(row => row.apiModelId.split('-')[1]!)
    expect(generations).toEqual([...generations].sort((a, b) => b.localeCompare(a, 'en', { numeric: true })))
  })

  it('pins native Codex deferred tools to the reviewed wire models', () => {
    const reviewed = MODEL_REGISTRY.filter(row => row.codexNativeDeferredTools === true)
    expect(reviewed.map(row => row.alias).sort()).toEqual([
      'gpt-5.5', 'gpt-5.6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra',
      'gpt-6-astra', 'gpt-6-luna', 'gpt-6-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.2-astra',
    ].sort())
    expect(reviewed.every(row => row.provider === 'openai-codex' && row.status === 'active' && isChatModelRow(row))).toBe(true)
    expect(registryRow('gpt-5.2')?.codexNativeDeferredTools).toBeUndefined()
    expect(registryRow('gpt-6.2-sol-pro')?.apiModelId).toBe('gpt-6.2-sol')
    expect(registryRow('gpt-6.1-sol-pro')?.apiModelId).toBe('gpt-6.1-sol')
  })

  it('every id (alias / idAliases / priceAliases) belongs to exactly one row', () => {
    // The module throws at import time on collision; assert the invariant
    // directly too so the failure reads as a test, not an import crash.
    const seen = new Set<string>()
    for (const row of MODEL_REGISTRY) {
      for (const id of [row.alias, ...(row.idAliases ?? []), ...(row.priceAliases ?? [])]) {
        expect(seen.has(id), `duplicate id '${id}'`).toBe(false)
        seen.add(id)
      }
    }
  })

  it('each chat tier key is claimed by exactly one row', () => {
    const keys = MODEL_REGISTRY.filter((r) => r.chatTierKey).map((r) => r.chatTierKey)
    expect([...keys].sort()).toEqual(['max', 'pro', 'research', 'standard'])
  })

  it('every active row is priced (legacy rows may be classification-only)', () => {
    for (const row of MODEL_REGISTRY) {
      if (row.status === 'active') {
        expect(row.rates, `active row '${row.alias}' has no rates`).toBeDefined()
      }
    }
  })

  it('chat-tier default rows are active and never legacy', () => {
    for (const row of MODEL_REGISTRY) {
      if (row.chatTierKey) expect(row.status).toBe('active')
    }
  })

  it('refreshes serving defaults while preserving historical identity and pricing', () => {
    expect(registryRow('gemini-4-argon-research')).toMatchObject({ apiModelId: 'gemini-4-argon', firstResponseTimeoutMs: 900000, maxOutput: 65536, status: 'active' })
    expect(modelRates('gemini-4-argon-research')).toMatchObject({ cacheReadPerMTok: 0.2, cacheWritePerMTok: 0, brackets: [{ inPerMTok: 4, outPerMTok: 20 }] })
    expect(registryRow('gemini-3-pro-research')?.status).toBe('legacy')
    expect(modelRates('gemini-3-pro-research')).toBe(modelRates('gemini-3.1-pro-preview'))
    expect(tierForModelId('gemini-3.6-flash')).toBe('max')
    expect(tierForModelId('gemini-3.6-flash-pro')).toBe('pro')
    expect(modelRates('gemini-3-flash-standard')?.brackets[0]?.inPerMTok).toBe(0.5)
    expect(modelRates('gemini-3.6-flash-standard')?.brackets[0]?.inPerMTok).toBe(1.5)
    expect(modelRates('gemini-3.5-flash-lite')?.brackets[0]?.outPerMTok).toBe(2.5)
    expect(modelRates('gemini-3.1-flash-lite')?.brackets[0]?.outPerMTok).toBe(1.5)
    expect(modelRates('pro')).toBe(modelRates('gemini-flash-3'))
    expect(modelRates('research')).toBe(modelRates('gemini-3-pro-research'))
  })

  it.each(['standard', 'pro'] as const)('preserves historical %s pricing and identity when the serving selector moves', tier => {
    const retired = registryRow(`gemini-3.6-flash-${tier}`)!
    const active = registryRow(chatTierDefaults()[tier])!
    expect(retired).toMatchObject({ tier, status: 'legacy', menu: false, apiModelId: 'gemini-3.6-flash', servingSuccessor: active.alias })
    expect(active).toMatchObject({ tier, status: 'active', recordAlias: true, apiModelId: tier === 'pro' ? 'gemini-4-hydrogen' : 'gemini-3.8-flash' })
    expect(modelRates(retired.alias)).toBe(modelRates('gemini-3.6-flash'))
    expect(modelRates(active.alias)).toBe(modelRates(active.apiModelId))
    expect(tierForModelId(active.apiModelId)).toBe('max')
  })

  it('rate brackets are ascending and end at Infinity', () => {
    for (const row of MODEL_REGISTRY) {
      if (!row.rates) continue
      const bounds = row.rates.brackets.map((b) => b.upToInputTokens)
      expect(bounds[bounds.length - 1]).toBe(Infinity)
      for (let i = 1; i < bounds.length; i++) expect(bounds[i]!).toBeGreaterThan(bounds[i - 1]!)
    }
  })
})

describe('[COMP:providers/model-registry] derivations match the pre-registry literals', () => {
  // These pin the exact pre-refactor contents of MODEL_MAP and the
  // *_TIER_MODELS sets. If a registry edit changes any of them, that is a
  // deliberate product change, not a refactor — update these with the spec.
  it('chatTierDefaults reproduces MODEL_MAP', () => {
    expect(chatTierDefaults()).toEqual({
      standard: 'gemini-3.8-flash-standard',
      pro: 'gemini-4-hydrogen-pro',
      max: 'gemini-4-hydrogen',
      research: 'gemini-4-argon-research',
    })
  })

  it('tierModelIds reproduces the four tier sets exactly', () => {
    expect([...tierModelIds('standard')].sort()).toEqual([
      'gemini-3.8-flash-standard', 'gemini-3.6-flash-standard', 'gemini-3.5-flash-lite',
      'gemini-3-flash-standard',
      'gemini-3.1-flash-lite',
      'gemini-3.1-flash-lite-preview',
      // Wave-1 background-lane candidate (plan §5.1): classifies standard
      // like the flash-lite lane it may replace.
      'qwen3.5-flash',
      'gpt-5.6-luna',
      'gpt-6-luna',
    ].sort())
    expect([...tierModelIds('pro')].sort()).toEqual([
      'pro', 'gemini-4-hydrogen-pro', 'gemini-3.8-flash-pro', 'gemini-3.6-flash-pro', 'gemini-flash-3', 'gemini-3-flash-preview', 'gemini-flash',
      'gpt-5.6-terra',
      'gpt-6.1-terra',
      'gpt-6.2-sol-pro',
      'gpt-6.1-sol-pro',
      'gpt-6-sol',
    ].sort())
    expect([...tierModelIds('max')].sort()).toEqual([
      'max', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3.1-pro-preview', 'gpt-5.6-sol', 'gpt-6.1-sol', 'gpt-6.2-sol',
    ].sort())
    expect([...tierModelIds('research')].sort()).toEqual([
      'research', 'gemini-4-argon-research', 'gemini-4-argon', 'gemini-3-pro-research', 'gpt-5.5', 'gpt-5.2', 'gpt-6-astra', 'gpt-6.2-astra',
    ].sort())
    expect([...tierModelIds('embedding')].sort()).toEqual([
      'gemini-embedding-001', 'text-embedding-004', 'text-embedding-005',
      'text-embedding-v3', // DashScope/Qwen embeddings (Google-free deploys)
    ].sort())
  })

  it('price-only aliases classify as other, never as their row tier', () => {
    // gemini-pro rows have always classified 'other'; the embedder's
    // namespaced id likewise. Reclassifying them would reprice history.
    expect(tierForModelId('gemini-pro')).toBe('other')
    expect(tierForModelId('gemini:gemini-embedding-001')).toBe('other')
    expect(registryRow('gemini-pro')).toBeUndefined()
    expect(registryRowForPricing('gemini-pro')?.alias).toBe('gemini-3.1-pro-preview')
  })

  it('tierForModelId keeps the historical Max/research split', () => {
    expect(tierForModelId('gemini-3-pro-research')).toBe('research')
    expect(tierForModelId('gemini-3.1-pro-preview')).toBe('max')
    expect(tierForModelId('gemini-3-flash-standard')).toBe('standard')
    expect(tierForModelId('gemini-flash-3')).toBe('pro')
    expect(tierForModelId('totally-unknown')).toBe('other')
  })

  it('tierClassifierExpression trusts recorded model_tier before the id CASE', () => {
    const sql = tierClassifierExpression('model', 'model_tier')
    expect(sql.startsWith('COALESCE(model_tier,')).toBe(true)
    expect(sql).toContain("ELSE 'other'")
    // Custom column names thread through both halves.
    const aliased = tierClassifierExpression('ut.model', 'ut.model_tier')
    expect(aliased).toContain('COALESCE(ut.model_tier,')
    expect(aliased).toContain('ut.model IN (')
  })

  it('tierCaseExpression covers every tier arm with the same ids', () => {
    const sql = tierCaseExpression('model')
    for (const tier of ['standard', 'pro', 'research', 'max', 'embedding'] as const) {
      expect(sql).toContain(`THEN '${tier}'`)
      for (const id of tierModelIds(tier)) expect(sql).toContain(`'${id}'`)
    }
    expect(sql).toContain("ELSE 'other'")
    expect(sql.startsWith('\n  CASE')).toBe(true)
  })
})

describe('[COMP:providers/model-registry] pricing lookups', () => {
  it('synthetic ids price at their underlying model rates', () => {
    expect(modelRates('gemini-3-flash-standard')).toBe(modelRates('gemini-3-flash-preview'))
    expect(modelRates('gemini-3-pro-research')).toBe(modelRates('gemini-3.1-pro-preview'))
  })

  it('preserves historical Flash pricing after Hydrogen becomes the Max default', () => {
    expect(modelRates('gemini-3.8-flash')?.brackets[0]?.outPerMTok).toBe(7.50)
    expect(modelRates('gemini-3.7-flash')?.brackets[0]?.outPerMTok).toBe(7.50)
    expect(modelRates('gemini-3.6-flash')?.brackets[0]?.outPerMTok).toBe(7.50)
    expect(modelRates('gemini-3.5-flash')?.brackets[0]?.outPerMTok).toBe(9.00)
    expect(registryRow('gemini-3.8-flash')?.status).toBe('legacy')
    expect(modelRates('gemini-3.8-flash')?.cacheReadPerMTok).toBe(0.15)
    expect(modelRates('gemini-4-hydrogen')?.cacheReadPerMTok).toBe(0.075)
    expect(modelRates('gemini-4-hydrogen-pro')).toBe(modelRates('gemini-4-hydrogen'))
    expect(registryRow('gemini-3.7-flash')?.status).toBe('legacy')
    expect(tierForModelId('gemini-3.7-flash')).toBe('max')
    expect(providerModelIds('gemini')).not.toContain('gemini-3.7-flash')
    expect(menuForClass('max').map((row) => row.alias)).not.toContain('gemini-3.7-flash')
    expect(registryRow('gemini-3.6-flash')?.status).toBe('legacy')
    expect(registryRow('gemini-3.5-flash')?.status).toBe('legacy')
  })

  it('resolved snapshot ids price via apiModelId', () => {
    // The anthropic provider records the dated snapshot; it must price at
    // haiku rates, not the unknown-model fallback.
    expect(modelRates('claude-haiku-4-5-20251001')).toBe(modelRates('claude-haiku-4-5'))
  })

  it('unknown and unpriced ids return undefined (fallback is the caller policy)', () => {
    expect(modelRates('mystery-model')).toBeUndefined()
    expect(modelRates('text-embedding-004')).toBeUndefined()
    expect(UNKNOWN_MODEL_RATES.brackets[0]!.inPerMTok).toBe(0.5)
  })

  it('modelContextWindow resolves known ids and stays silent on unknowns', () => {
    expect(modelContextWindow('gemini-flash-3')).toBe(1_048_576)
    expect(modelContextWindow('claude-haiku-4-5')).toBe(200_000)
    expect(modelContextWindow('mystery-model')).toBeUndefined()
  })
})

describe('[COMP:providers/model-registry] provider derivations', () => {
  it('gemini alias map resolves every synthetic + legacy alias to its wire id', () => {
    const map = providerAliasMap('gemini')
    expect(map['gemini-3-flash-standard']).toBe('gemini-3-flash-preview')
    expect(map['gemini-flash-3']).toBe('gemini-3-flash-preview')
    expect(map['gemini-flash']).toBe('gemini-3-flash-preview')
    expect(map['gemini-3-pro-research']).toBe('gemini-3.1-pro-preview')
    expect(map['gemini-pro']).toBe('gemini-3.1-pro-preview')
    expect(map['gemini-flash-25']).toBe('gemini-2.5-flash')
    expect(map['gemini-3.1-flash-lite-preview']).toBe('gemini-3.1-flash-lite')
    // Ids equal to their wire id never appear.
    expect(map['gemini-3-flash-preview']).toBeUndefined()
    expect(map['gemini-3.8-flash']).toBeUndefined()
    expect(map['gemini-3.6-flash']).toBeUndefined()
    expect(map['gemini-3.5-flash']).toBeUndefined()
  })

  it('anthropic alias map pins the dated snapshot', () => {
    expect(providerAliasMap('anthropic')['claude-haiku-4-5']).toBe('claude-haiku-4-5-20251001')
  })

  it('recordedAliasIds returns exactly the synthetic billing ids', () => {
    expect([...recordedAliasIds('gemini')].sort()).toEqual([
      'gemini-3-flash-standard', 'gemini-3-pro-research',
      'gemini-3.6-flash-standard', 'gemini-3.6-flash-pro',
      'gemini-3.8-flash-standard', 'gemini-3.8-flash-pro', 'gemini-4-hydrogen-pro', 'gemini-4-argon-research',
    ].sort())
    expect(recordedAliasIds('anthropic').size).toBe(0)
  })

  it('providerModelIds lists active callable ids without bare tier keys or embeddings', () => {
    const gemini = providerModelIds('gemini')
    expect(gemini).toContain('gemini-3.8-flash-standard')
    expect(gemini).not.toContain('gemini-3.6-flash-standard')
    expect(gemini).not.toContain('gemini-3.6-flash-pro')
    expect(gemini).toContain('gemini-4-hydrogen')
    expect(gemini).toContain('gemini-3.5-flash-lite')
    expect(gemini).not.toContain('pro')
    expect(gemini).not.toContain('max')
    expect(gemini).not.toContain('research')
    expect(gemini).not.toContain('gemini-embedding-001')
    expect(gemini).not.toContain('gemini-2.5-flash') // legacy
    expect(gemini).not.toContain('gemini-3.6-flash') // legacy
    expect(gemini).not.toContain('gemini-3.5-flash') // legacy
    expect(providerModelIds('anthropic')).toEqual(['claude-haiku-4-5'])
    expect(providerModelIds('openai-codex')).toEqual([
      'gpt-6-luna',
      'gpt-5.6-luna',
      'gpt-6.2-sol-pro',
      'gpt-6.1-terra',
      'gpt-6.1-sol-pro',
      'gpt-6-sol',
      'gpt-5.6-terra',
      'gpt-6.2-sol',
      'gpt-6.1-sol',
      'gpt-5.6-sol',
      'gpt-6.2-astra',
      'gpt-6-astra',
      'gpt-5.5',
      'gpt-5.2',
    ])
  })

  it('providerPricingIds includes recorded, wire, embedding, and historical ids', () => {
    const gemini = providerPricingIds('gemini')
    expect(gemini).toContain('gemini-3-pro-research')
    expect(gemini).toContain('gemini-3.1-pro-preview')
    expect(gemini).toContain('gemini:gemini-embedding-001')
    expect(gemini).toContain('gemini-2.5-flash')
    expect(gemini).not.toContain('claude-haiku-4-5')
  })
})

describe('[COMP:providers/model-registry] wave-1 slate + menus (plan §5.1)', () => {
  it('ports the locked wave-1 slate as metered/background rows, all text-only', () => {
    for (const alias of ['qwen3.7-plus', 'deepseek-v4-flash', 'qwen3.7-max', 'deepseek-v4-pro']) {
      const row = registryRow(alias)!
      expect(row.class).toBe('metered')
      expect(row.tier).toBe('other') // never in CREDIT_PER_TIER counts — the metered ledger bills
      expect(row.capabilities.vision).toBe(false)
      expect(row.provider).toBe('openai-compat:dashscope-intl')
    }
    const background = registryRow('qwen3.5-flash')!
    expect(background.class).toBe('background')
    expect(background.menu).not.toBe(true) // internal lane, never a menu
  })

  it('qwen3.7-max is snapshot-pinned at LIST price, not the promo (L6/L13)', () => {
    const row = registryRow('qwen3.7-max')!
    expect(row.apiModelId).toBe('qwen3.7-max-2026-06-08')
    expect(row.rates!.brackets[0]!.inPerMTok).toBe(5.00) // list, not the $2.50 promo
  })

  it('deepseek-v4-pro prices its cache exclusion honestly (full input rate)', () => {
    const rates = registryRow('deepseek-v4-pro')!.rates!
    expect(rates.cacheReadPerMTok).toBe(rates.brackets[0]!.inPerMTok)
  })

  it('menuForClass lists curated defaults and metered ports, never fallback/background/legacy', () => {
    expect(menuForClass('standard-pro').map((r) => r.alias)).toEqual([
      'gemini-3.8-flash-standard',
      'gemini-4-hydrogen-pro',
      'gpt-6-luna',
      'gpt-5.6-luna',
      'gpt-6.2-sol-pro',
      'gpt-6.1-terra',
      'gpt-6.1-sol-pro',
      'gpt-6-sol',
      'gpt-5.6-terra',
    ])
    expect(menuForClass('max').map((r) => r.alias)).toEqual([
      'gemini-4-hydrogen',
      'gpt-6.2-sol',
      'gpt-6.1-sol',
      'gpt-5.6-sol',
    ])
    expect(menuForClass('research').map((r) => r.alias)).toEqual([
      'gemini-4-argon-research',
      'gpt-6.2-astra',
      'gpt-6-astra',
      'gpt-5.5',
      'gpt-5.2',
    ])
    expect(menuForClass('metered').map((r) => r.alias).sort()).toEqual(
      ['qwen3.7-plus', 'deepseek-v4-flash', 'qwen3.7-max', 'deepseek-v4-pro'].sort(),
    )
    expect(menuForClass('background')).toEqual([])
  })

  it('keyless providers drop their models from every menu (L12)', () => {
    const geminiOnly = new Set(['gemini'])
    expect(menuForClass('metered', geminiOnly)).toEqual([])
    expect(menuForClass('standard-pro', geminiOnly).map((r) => r.alias))
      .toEqual(['gemini-3.8-flash-standard', 'gemini-4-hydrogen-pro'])
  })

  it('intersects dynamic-provider rows with the live account model catalog', () => {
    const availability = new MutableProviderAvailability()
    availability.setStaticProvider('gemini', true)
    availability.setModelCatalog('openai-codex', new Set(['gpt-5.6-sol', 'gpt-5.6-terra']))

    expect(menuForClass('standard-pro', availability).map((r) => r.alias)).toEqual([
      'gemini-3.8-flash-standard',
      'gemini-4-hydrogen-pro',
      'gpt-5.6-terra',
    ])
    expect(menuForClass('max', availability).map((r) => r.alias)).toEqual([
      'gemini-4-hydrogen',
      'gpt-5.6-sol',
    ])
    expect(menuForClass('research', availability).map(r => r.alias)).toEqual(['gemini-4-argon-research'])

    availability.setModelCatalog('openai-codex', null)
    expect(menuForClass('max', availability).map((r) => r.alias)).toEqual([
      'gemini-4-hydrogen',
    ])
  })
})

describe('[COMP:providers/model-registry] L6 effective rate', () => {
  const bracketed: ModelRates = {
    brackets: [
      { upToInputTokens: 256_000, inPerMTok: 0.40, outPerMTok: 1.60 },
      { upToInputTokens: Infinity, inPerMTok: 1.20, outPerMTok: 4.80 },
    ],
    thinkingOutPerMTok: 3.20,
    cacheReadPerMTok: 0.08,
    cacheWritePerMTok: 0.40,
  }

  it('bracketFor picks by input size, top bracket above every bound', () => {
    expect(bracketFor(bracketed, 10_000).inPerMTok).toBe(0.40)
    expect(bracketFor(bracketed, 256_000).inPerMTok).toBe(0.40)
    expect(bracketFor(bracketed, 300_000).inPerMTok).toBe(1.20)
  })

  it('blends input, cache-read, output and thinking shares at the bracket rates', () => {
    // 50% cache reads, 30% uncached input, 15% output, 5% thinking, short calls.
    const rate = effectiveRatePerMTok(bracketed, {
      inputShare: 0.30,
      cacheReadShare: 0.50,
      outputShare: 0.15,
      thinkingShare: 0.05,
      typicalInputTokens: 50_000,
    })
    // 0.3*0.40 + 0.5*0.08 + 0.15*1.60 + 0.05*3.20 = 0.12+0.04+0.24+0.16 = 0.56
    expect(rate).toBeCloseTo(0.56, 10)
  })

  it('length brackets change the effective rate — the L6 point', () => {
    const mix = { inputShare: 0.6, cacheReadShare: 0.2, outputShare: 0.2, typicalInputTokens: 400_000 }
    const short = effectiveRatePerMTok(bracketed, { ...mix, typicalInputTokens: 50_000 })
    const long = effectiveRatePerMTok(bracketed, mix)
    expect(long).toBeGreaterThan(short)
  })

  it('thinking output falls back to the bracket output rate when unpriced', () => {
    const noThinking: ModelRates = { ...bracketed, thinkingOutPerMTok: undefined }
    const mix = { inputShare: 0, cacheReadShare: 0, outputShare: 0, thinkingShare: 1, typicalInputTokens: 1 }
    expect(effectiveRatePerMTok(noThinking, mix)).toBe(1.60)
  })

  it('a cache-heavy mix can invert a sticker-price ordering (why L6 exists)', () => {
    // The live counterexample from the plan (§5): deepseek-v4-pro's sticker
    // ($2.40/$4.80) undercuts short-context Pro 3.1 ($2.00/$12.00) on output — but it is
    // EXCLUDED from the cache discount, so a deep agentic loop dominated by
    // cache reads prices it far above the incumbent. Sticker classification
    // would have admitted it; the effective rate rejects it.
    const pro31 = modelRates('gemini-3.1-pro-preview')!
    const cacheExcluded: ModelRates = {
      brackets: [{ upToInputTokens: Infinity, inPerMTok: 2.40, outPerMTok: 4.80 }],
      cacheReadPerMTok: 2.40, // no discount: full input rate (registry convention)
      cacheWritePerMTok: 2.40,
    }
    const agenticMix = { inputShare: 0.10, cacheReadShare: 0.85, outputShare: 0.05, typicalInputTokens: 100_000 }
    expect(effectiveRatePerMTok(pro31, agenticMix))
      .toBeLessThan(effectiveRatePerMTok(cacheExcluded, agenticMix))
    // Sticker ordering says the opposite (output rate alone): the inversion.
    expect(cacheExcluded.brackets[0]!.outPerMTok).toBeLessThan(pro31.brackets[0]!.outPerMTok)
  })
})

describe('[COMP:providers/model-registry] nativePdf capability', () => {
  it('every row declares nativePdf (the field is required, not inferred)', () => {
    for (const row of MODEL_REGISTRY) {
      expect(typeof row.capabilities.nativePdf, `${row.alias} must declare nativePdf`).toBe('boolean')
    }
  })

  it('only Gemini multimodal rows read application/pdf natively', () => {
    for (const row of MODEL_REGISTRY) {
      if (!row.capabilities.nativePdf) continue
      expect(row.provider, `${row.alias} claims nativePdf`).toBe('gemini')
      // Native PDF is delivered as an inlineData part — it presupposes vision.
      expect(row.capabilities.vision, `${row.alias} claims nativePdf without vision`).toBe(true)
    }
  })

  it('the providers the old prefix gate misclassified are non-native', () => {
    // `!provider.startsWith('openai-compat')` claimed native reading for both
    // of these: codex shipped a fake data:application/pdf image URL, anthropic
    // dropped the block. See docs/architecture/engine/file-handling.md.
    for (const alias of ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol', 'gpt-5.5', 'gpt-5.2', 'claude-haiku-4-5']) {
      expect(registryRow(alias)!.capabilities.nativePdf, `${alias} must not claim native PDF`).toBe(false)
    }
  })

  it('the chat tier defaults are all native (the zero-overhead path stays zero-overhead)', () => {
    for (const alias of Object.values(chatTierDefaults())) {
      expect(registryRow(alias)!.capabilities.nativePdf, `${alias} is a chat tier default`).toBe(true)
    }
  })
})

describe('[COMP:providers/model-registry] decision-only models', () => {
  it('keeps Jev identity, capabilities, and pricing in the single shared catalog', () => {
    const [jev] = decisionModelRows()
    expect(jev).toMatchObject({
      alias: 'typesafe-jev-1.13',
      provider: 'typesafe',
      apiModelId: 'jev-1.13.0',
      inference: 'decision',
      decisionCapabilities: {
        adapterId: 'typesafe',
        wireModelId: 'jev-1.13.0',
        maxInputTokens: 64_000, maxQuestionInputTokens: 32_000,
        primitives: ['choice', 'boolean', 'score'],
      },
    })
    expect(modelRates('typesafe-jev-1.13')?.brackets[0]).toMatchObject({
      inPerMTok: 0.042,
      outPerMTok: 0,
    })
  })

  it('keeps native OpenAI decisions distinct from same-wire subscription chat', () => {
    const native = registryRow('openai-decisions-gpt-6-luna')!
    const subscription = registryRow('gpt-6-luna')!
    expect(native).toMatchObject({
      provider: 'openai-decisions', apiModelId: 'gpt-6-luna', inference: 'decision', recordAlias: true,
      decisionCapabilities: { adapterId: 'openai-decisions', wireModelId: 'gpt-6-luna',
        maxQuestions: 400, maxOptions: 255, maxRubricLevels: 10, maxInputTokens: 64_000, maxQuestionInputTokens: 32_000 },
    })
    expect(subscription.provider).toBe('openai-codex')
    expect(registryRowForPricing('gpt-6-luna')).toBe(subscription)
    expect(modelRates(native.alias)).toMatchObject({
      brackets: [{ inPerMTok: 0.1, outPerMTok: 0 }], cacheReadPerMTok: 0.01, cacheWritePerMTok: 0.125,
    })
    expect(modelRates(subscription.alias)?.brackets[0]?.inPerMTok).toBe(0)
  })

  it('never leaks a decision row into chat defaults, menus, provider lists, or fallbacks', () => {
    for (const decision of decisionModelRows()) {
      expect(isChatModelRow(decision)).toBe(false)
      expect(Object.values(chatTierDefaults())).not.toContain(decision.alias)
      for (const cls of ['background', 'standard-pro', 'max', 'research', 'metered'] as const) {
        expect(menuForClass(cls, new Set([decision.provider]))).not.toContainEqual(decision)
      }
      expect(providerModelIds(decision.provider)).toEqual([])
      for (const row of MODEL_REGISTRY) {
        if (isChatModelRow(row)) expect(row.fallbackAlias).not.toBe(decision.alias)
      }
    }
  })
})
