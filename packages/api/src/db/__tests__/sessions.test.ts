import { describe, it, expect, vi, beforeEach } from 'vitest'
import { bindScopeSources, boundScopeSources } from '@use-brian/agent-runtime/security/source-evidence.js'

// Mock the pg client before importing the sessions module
vi.mock('../client.js', () => ({
  query: vi.fn(),
  queryWithRLS: vi.fn(),
  getPool: vi.fn(),
}))

import {
  findOrCreateSession,
  findSessionById,
  readSessionById,
  updateSessionStatus,
  updateSessionTitle,
  renameSession,
  countSessionTurns,
  addSessionMessage,
  truncateMessagesFrom,
  getSessionMessages,
  setCompactSummaryAndBoundary,
  readCompactSummary,
  listSessionsForWorkspaceSystem,
  listSessionsByChannelForWorkspaceSystem,
  getSessionTranscriptForWorkspaceSystem,
  toStampedMessages,
  coalesceConsecutiveUserMessages,
  buildSlackSessionChannelId,
  providerChannelIdFromSession,
  getPreferredChannel,
  findSessionMessageByChannelTriple,
  findSlackVisibleMessageByChannelId,
} from '../sessions.js'
import { query } from '../client.js'
import { boundScopeSource } from '@use-brian/agent-runtime/security/source-evidence.js'

const mockQuery = vi.mocked(query)

beforeEach(() => {
  mockQuery.mockReset()
})

describe('[COMP:api/slack-route] Slack thread session identity', () => {
  it('gives each root timestamp its own session and resumes replies on that root', () => {
    expect(buildSlackSessionChannelId('C123', '100.001')).toBe('C123:thread:100.001')
    expect(buildSlackSessionChannelId('C123', '100.002')).toBe('C123:thread:100.002')
    expect(buildSlackSessionChannelId('C123', '100.001')).toBe('C123:thread:100.001')
  })

  it('keeps the legacy channel session without a thread root', () => {
    expect(buildSlackSessionChannelId('C123')).toBe('C123')
    expect(buildSlackSessionChannelId('C123', null)).toBe('C123')
  })

  it('recovers provider destinations for Slack and Feishu thread-qualified ids', () => {
    expect(providerChannelIdFromSession('slack', 'C123:thread:100.001')).toBe('C123')
    expect(providerChannelIdFromSession('slack', 'C123')).toBe('C123')
    expect(providerChannelIdFromSession('feishu', 'oc_chat:thread:om_root')).toBe('oc_chat')
    expect(providerChannelIdFromSession('feishu', 'oc_chat')).toBe('oc_chat')
    expect(providerChannelIdFromSession('telegram', '-100:topic:42')).toBe('-100:topic:42')
  })

  it('finds only the exact provider message across bare and thread-qualified Slack sessions', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ role: 'assistant', content: [{ type: 'text', text: 'proposal' }], channelMessageId: '100.001' }],
      rowCount: 1,
    } as never)

    const result = await findSlackVisibleMessageByChannelId({
      assistantId: 'assistant-test',
      channelId: 'C0THREAD01',
      channelMessageId: '100.001',
    })

    expect(result?.role).toBe('assistant')
    const [sql, params] = mockQuery.mock.calls[0]
    expect(sql).toContain("s.channel_type = 'slack'")
    expect(sql).toContain("s.channel_id LIKE $2 || ':thread:%'")
    expect(sql).toContain('sm.channel_message_id = $3')
    expect(sql).not.toContain('sm.channel_message_id LIKE')
    expect(params).toEqual(['assistant-test', 'C0THREAD01', '100.001'])
  })
})

describe('[COMP:api/sessions-route] findOrCreateSession', () => {
  it('issues an INSERT ... ON CONFLICT on the 5-tuple', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 's_1', assistantId: 'a_1', userId: 'u_1' }],
      rowCount: 1,
    } as never)
    await findOrCreateSession({
      assistantId: 'a_1',
      userId: 'u_1',
      channelType: 'telegram',
      channelId: 'chat_123',
    })
    expect(mockQuery).toHaveBeenCalledOnce()
    const [sql, params] = mockQuery.mock.calls[0]
    expect(sql).toContain('INSERT INTO sessions')
    expect(sql).toContain('ON CONFLICT (assistant_id, user_id, channel_type, channel_id, app_id)')
    // Personal resume fills a legacy NULL sessions.workspace_id from the
    // proposed assistant workspace; it never overwrites a non-NULL value.
    expect(sql).toContain('workspace_id = COALESCE(sessions.workspace_id, EXCLUDED.workspace_id)')
    expect(sql).toContain('workspace_id as "workspaceId"')
    // app_origin (migration 187) is the 6th INSERT param; defaults to null
    // when the caller omits it. visibility (migration 223) is the 7th
    // (defaults to 'owner'), workspace_id the 8th (defaults to null), and
    // effective_clearance (migration 224) the 9th (defaults to null).
    // Context bindings are the 10th through 12th parameters. Omitting the
    // stable Team and Project ids asks the INSERT to inherit the assistant
    // defaults through the final two boolean parameters.
    // The ON CONFLICT key is still the 5-tuple.
    expect(params).toEqual([
      'a_1',
      'u_1',
      'telegram',
      'chat_123',
      'Use Brian',
      null,
      'personal',
      null,
      null,
      null,
      null,
      null,
      true,
      true,
      null,
      null,
    ])
  })

  it('defaults appId to Use Brian when not provided', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 's_1' }], rowCount: 1 } as never)
    await findOrCreateSession({
      assistantId: 'a_1', userId: 'u_1',
      channelType: 'web', channelId: 'uuid-web',
    })
    expect(mockQuery.mock.calls[0][1]![4]).toBe('Use Brian')
  })

  it('honors a custom appId when provided', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 's_1' }], rowCount: 1 } as never)
    await findOrCreateSession({
      assistantId: 'a_1', userId: 'u_1',
      channelType: 'app', channelId: 'trip_1',
      appId: 'sidantrip',
    })
    expect(mockQuery.mock.calls[0][1]![4]).toBe('sidantrip')
  })
})

describe('[COMP:api/sessions-route] readSessionById', () => {
  it('returns the full session snapshot without writes or row locks', async () => {
    const session = { id: 's_1', userId: 'u_1', assistantId: 'a_1', visibility: 'owner', mode: null }
    mockQuery.mockResolvedValueOnce({ rows: [session], rowCount: 1 } as never)
    expect(await readSessionById('s_1')).toEqual(session)
    expect(mockQuery).toHaveBeenCalledOnce()
    const [sql, params] = mockQuery.mock.calls[0]
    expect(sql).toMatch(/^SELECT/)
    expect(sql).toContain('turn_started_at as "turnStartedAt"')
    expect(sql).not.toMatch(/UPDATE|INSERT|FOR UPDATE|FOR SHARE/)
    expect(params).toEqual(['s_1'])
  })
  it('returns null without touching a missing session', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
    expect(await readSessionById('missing')).toBeNull()
    expect(mockQuery).toHaveBeenCalledOnce()
  })
})

describe('[COMP:api/sessions-route] findSessionById', () => {
  it('returns null when the id is not found', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
    const result = await findSessionById('s_missing')
    expect(result).toBeNull()
    // Should not issue the touch UPDATE when no row found
    expect(mockQuery).toHaveBeenCalledOnce()
  })

  it('keeps conversation recency unchanged across repeated passive lookups', async () => {
    mockQuery
      .mockResolvedValue({ rows: [{ id: 's_1' }], rowCount: 1 } as never)
    await findSessionById('s_1')
    await findSessionById('s_1')
    expect(mockQuery).toHaveBeenCalledTimes(2)
    for (const [sql] of mockQuery.mock.calls) {
      expect(sql).not.toMatch(/UPDATE\s+sessions/i)
      expect(sql).toContain('session_recording_read_allowed')
    }
  })
})

describe('[COMP:api/slack-route] Slack base-channel compatibility', () => {
  it('returns the base Slack channel as the preferred delivery destination', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ channelType: 'slack', channelId: 'C123:thread:100.001' }],
      rowCount: 1,
    } as never)

    await expect(getPreferredChannel('a_1', 'u_1')).resolves.toEqual({
      channelType: 'slack',
      channelId: 'C123',
    })
  })

  it('lets Slack reaction lookup match a message inside a thread session', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ messageId: 'm_1', sessionId: 's_1', assistantId: 'a_1', workspaceId: 'w_1' }],
      rowCount: 1,
    } as never)

    await findSessionMessageByChannelTriple('slack', 'C123', '101.001')

    const [sql, params] = mockQuery.mock.calls[0]
    expect(sql).toContain("s.channel_type = 'slack'")
    expect(sql).toContain("s.channel_id LIKE $2 || ':thread:%'")
    expect(params).toEqual(['slack', 'C123', '101.001'])
  })
})

describe('[COMP:api/feishu-route] Feishu preferred-channel delivery', () => {
  it('keeps a Feishu chat id as the preferred delivery destination', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ channelType: 'feishu', channelId: 'oc_chat123' }],
      rowCount: 1,
    } as never)

    await expect(getPreferredChannel('a_1', 'u_1')).resolves.toEqual({
      channelType: 'feishu',
      channelId: 'oc_chat123',
    })

    expect(mockQuery.mock.calls[0][0]).toContain("'feishu'")
  })
})

describe('[COMP:api/sessions-route] updateSessionStatus', () => {
  it('issues an UPDATE setting status and last_active_at', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 } as never)
    await updateSessionStatus('s_1', 'running')
    const [sql, params] = mockQuery.mock.calls[0]
    expect(sql).toContain('UPDATE sessions SET status')
    expect(params).toEqual(['running', 's_1'])
  })
})

describe('[COMP:api/sessions-route] updateSessionTitle (auto-titler)', () => {
  it('gates on title_manually_set = false', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 } as never)
    await updateSessionTitle('s_1', 'New Title')
    const [sql] = mockQuery.mock.calls[0]
    expect(sql).toContain('title_manually_set = false')
  })

  it('returns true when a row was actually written', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 } as never)
    const wrote = await updateSessionTitle('s_1', 'New Title')
    expect(wrote).toBe(true)
  })

  it('returns false when no row was touched (manually renamed session)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
    const wrote = await updateSessionTitle('s_1', 'New Title')
    expect(wrote).toBe(false)
  })
})

describe('[COMP:api/sessions-route] renameSession (user action)', () => {
  it('writes title AND sets title_manually_set = true', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 } as never)
    await renameSession('s_1', 'My Trip')
    const [sql] = mockQuery.mock.calls[0]
    expect(sql).toContain('title_manually_set = true')
  })
})

describe('[COMP:api/sessions-route] countSessionTurns', () => {
  it('counts user+assistant messages only', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ count: '7' }], rowCount: 1 } as never)
    const n = await countSessionTurns('s_1')
    expect(n).toBe(7)
    const [sql] = mockQuery.mock.calls[0]
    expect(sql).toContain("role IN ('user', 'assistant')")
  })
})

describe('[COMP:api/sessions-route] addSessionMessage', () => {
  it('serializes content to JSON and uses MAX(sequence_num)+1', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 'm_1', sequenceNum: 1 }],
      rowCount: 1,
    } as never)
    await addSessionMessage({
      sessionId: 's_1',
      role: 'user',
      content: [{ type: 'text', text: 'hi' }],
    })
    const [sql, params] = mockQuery.mock.calls[0]
    expect(sql).toContain('MAX(sequence_num)')
    expect(params![0]).toBe('s_1')
    expect(params![1]).toBe('user')
    expect(params![2]).toBe(JSON.stringify([{ type: 'text', text: 'hi' }]))
  })
})

describe('[COMP:api/sessions-route] shared transcript scope evidence', () => {
  it('preserves a canonical room message with no user or assistant owner', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 'room-message', sessionId: 'room', channelMessageId: '3607',
      scopeWorkspaceId: 'workspace-1', scopeUserId: null, scopeAssistantId: null, scopeSensitivity: 'internal',
      scopeCompartments: [], scopeProjectIds: [], scopeVersion: '1', scopeHeld: false }] } as never)
    const [message] = await getSessionMessages('room', { excludeHeld: true })
    expect(boundScopeSource(message)).toMatchObject({ workspaceId: 'workspace-1', userId: null, assistantId: null,
      sensitivity: 'internal', resourceKind: 'session_message', resourceId: 'room-message' })
  })

  it('still withholds scope evidence for held or incomplete room rows', async () => {
    const base = { id: 'room-message', sessionId: 'room', channelMessageId: '3607', scopeWorkspaceId: 'workspace-1',
      scopeUserId: null, scopeAssistantId: null, scopeSensitivity: 'internal', scopeCompartments: [], scopeProjectIds: [], scopeVersion: '1', scopeHeld: false }
    mockQuery.mockResolvedValueOnce({ rows: [{ ...base, scopeHeld: true }, { ...base, scopeVersion: null }] } as never)
    const messages = await getSessionMessages('room')
    expect(messages.map(boundScopeSource)).toEqual([undefined, undefined])
  })
})

describe('[COMP:api/sessions-route] getSessionMessages with fromSequence', () => {
  it('loads all rows when fromSequence is not provided', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
    await getSessionMessages('s_1')
    const [sql, params] = mockQuery.mock.calls[0]
    expect(sql).not.toContain('sequence_num >=')
    expect(sql).not.toContain('sequence_num >')
    expect(params).toEqual(['s_1'])
  })

  it('loads all rows when fromSequence is null (session never compacted)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
    await getSessionMessages('s_1', { fromSequence: null })
    const [sql, params] = mockQuery.mock.calls[0]
    expect(sql).not.toContain('sequence_num >=')
    expect(params).toEqual(['s_1'])
  })

  it('filters with sequence_num >= N when fromSequence is provided (inclusive)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
    await getSessionMessages('s_1', { fromSequence: 42 })
    const [sql, params] = mockQuery.mock.calls[0]
    expect(sql).toContain('sequence_num >= $2')
    expect(params).toEqual(['s_1', 42])
  })
})

describe('[COMP:api/sessions-route] certified compact summary boundary', () => {
  // Successful publication, null-cursor CAS and actual loser/winner semantics
  // run against real SQL in attended-consumers. These unit calls have no
  // canonical execution or reader binding and must not authorize persistence.
  it('refuses an unbound summary publication before any SQL', async () => {
    await expect(setCompactSummaryAndBoundary('s_1', 'Fictional summary', 510, 499)).rejects.toThrow('scope_evidence_missing')
    expect(mockQuery).not.toHaveBeenCalled()
  })
  it('does not treat a null cursor as permission to publish without authority', async () => {
    await expect(setCompactSummaryAndBoundary('s_1', 'Fictional summary', 42, null)).rejects.toThrow('scope_evidence_missing')
    expect(mockQuery).not.toHaveBeenCalled()
  })
  it('withholds unscoped summary reads without selecting plaintext', async () => {
    expect(await readCompactSummary('s_1')).toBeNull()
    expect(mockQuery).not.toHaveBeenCalled()
  })
})

describe('[COMP:api/sessions-route] truncateMessagesFrom', () => {
  it('returns zero-result when the message id is unknown', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
    const result = await truncateMessagesFrom('m_missing')
    expect(result.deleted).toBe(0)
    expect(result.sessionId).toBeNull()
    expect(result.deletedMessages).toEqual([])
    expect(mockQuery).toHaveBeenCalledOnce()  // only the info lookup
  })

  it('deletes messages at or after the target sequence number', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{ sessionId: 's_1', sequenceNum: 5 }],
        rowCount: 1,
      } as never)
      .mockResolvedValueOnce({
        rows: [{ id: 'm_5' }, { id: 'm_6' }, { id: 'm_7' }],
        rowCount: 3,
      } as never)
      .mockResolvedValueOnce({ rows: [], rowCount: 3 } as never)

    const result = await truncateMessagesFrom('m_5')
    expect(result.deleted).toBe(3)
    expect(result.sessionId).toBe('s_1')
    expect(result.deletedMessages).toHaveLength(3)

    // Delete query should use sequence_num >= the target
    const deleteSql = mockQuery.mock.calls[2][0] as string
    expect(deleteSql).toContain('DELETE FROM session_messages')
    expect(deleteSql).toContain('sequence_num >= $2')
    expect(mockQuery.mock.calls[2][1]).toEqual(['s_1', 5])
  })

  // WS3 cross-session chat-deletion regression: the primitive resolves the
  // session from the message id, so a caller must be able to pin the session
  // it believes it is truncating. A message that lives in a DIFFERENT session
  // than expectedSessionId is refused (treated as not-found) — no DELETE runs.
  it('refuses a message whose session differs from expectedSessionId', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ sessionId: 's_victim', sequenceNum: 2 }],
      rowCount: 1,
    } as never)

    const result = await truncateMessagesFrom('m_leaked', 's_caller')
    expect(result.deleted).toBe(0)
    expect(result.sessionId).toBeNull()
    expect(result.deletedMessages).toEqual([])
    // Only the info lookup ran — no capture SELECT, no DELETE.
    expect(mockQuery).toHaveBeenCalledOnce()
  })

  it('proceeds when expectedSessionId matches the message session', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ sessionId: 's_1', sequenceNum: 5 }], rowCount: 1 } as never)
      .mockResolvedValueOnce({ rows: [{ id: 'm_5' }], rowCount: 1 } as never)
      .mockResolvedValueOnce({ rows: [], rowCount: 1 } as never)

    const result = await truncateMessagesFrom('m_5', 's_1')
    expect(result.deleted).toBe(1)
    expect(result.sessionId).toBe('s_1')
  })
})

// Introspection session-history reads (audit §6-a). Both scope via the
// assistants.workspace_id join, which excludes other members' personal
// assistants. See docs/architecture/engine/introspection-tools.md.

describe('[COMP:api/sessions-route] listSessionsForWorkspaceSystem', () => {
  it('joins assistants and scopes on assistants.workspace_id = $1, newest-active first', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
    await listSessionsForWorkspaceSystem('ws_1', { limit: 20 })
    const [sql, params] = mockQuery.mock.calls[0]
    expect(sql).toContain('JOIN assistants a ON a.id = s.assistant_id')
    expect(sql).toContain('a.workspace_id = $1')
    expect(sql).toContain('ORDER BY s.last_active_at DESC')
    // No channel filter → workspace + limit only.
    expect(params).toEqual(['ws_1', 20])
  })

  it('adds the channel_type predicate when channelType is supplied', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
    await listSessionsForWorkspaceSystem('ws_1', { limit: 10, channelType: 'telegram' })
    const [sql, params] = mockQuery.mock.calls[0]
    expect(sql).toContain('s.channel_type = $2')
    expect(params).toEqual(['ws_1', 'telegram', 10])
  })

  it('clamps an over-cap limit to 50 defensively', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
    await listSessionsForWorkspaceSystem('ws_1', { limit: 999 })
    expect(mockQuery.mock.calls[0][1]).toEqual(['ws_1', 50])
  })
})

describe('[COMP:api/sessions-route] listSessionsByChannelForWorkspaceSystem', () => {
  // The delivery-conversation lookup behind the session-state bridge
  // (context-engine/session-state.md → "Delivery-conversation bridging"):
  // every workspace-assistant session on ONE (channel_type, channel_id).
  it('scopes on assistants.workspace_id AND the exact channel tuple, newest-active first', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 's_1', assistantId: 'a_1', assistantName: 'Trainer' }],
      rowCount: 1,
    } as never)
    const rows = await listSessionsByChannelForWorkspaceSystem({
      workspaceId: 'ws_1',
      channelType: 'telegram',
      channelId: '-100123:topic:2',
    })
    const [sql, params] = mockQuery.mock.calls[0]
    expect(sql).toContain('JOIN assistants a ON a.id = s.assistant_id')
    expect(sql).toContain('a.workspace_id = $1')
    expect(sql).toContain('s.channel_type = $2')
    expect(sql).toContain('s.channel_id = $3')
    expect(sql).toContain('ORDER BY s.last_active_at DESC')
    // Never filtered by user or assistant id: the conversation is the scope.
    expect(sql).not.toMatch(/user_id|s\.assistant_id = \$/)
    expect(params).toEqual(['ws_1', 'telegram', '-100123:topic:2', 10])
    expect(rows).toEqual([{ id: 's_1', assistantId: 'a_1', assistantName: 'Trainer' }])
  })

  it('clamps the limit to [1, 25]', async () => {
    mockQuery.mockResolvedValue({ rows: [], rowCount: 0 } as never)
    await listSessionsByChannelForWorkspaceSystem({ workspaceId: 'ws_1', channelType: 'slack', channelId: 'C1', limit: 999 })
    expect(mockQuery.mock.calls[0][1]).toEqual(['ws_1', 'slack', 'C1', 25])
    await listSessionsByChannelForWorkspaceSystem({ workspaceId: 'ws_1', channelType: 'slack', channelId: 'C1', limit: 0 })
    expect(mockQuery.mock.calls[1][1]).toEqual(['ws_1', 'slack', 'C1', 1])
  })
})

describe('[COMP:api/sessions-route] getSessionTranscriptForWorkspaceSystem', () => {
  it('returns null when the scope guard finds no in-workspace session (no message fetch)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 } as never) // scope guard: miss
    const result = await getSessionTranscriptForWorkspaceSystem('s_x', 'ws_1', { limit: 30 })
    expect(result).toBeNull()
    // Only the guard ran — no second (message) query.
    expect(mockQuery).toHaveBeenCalledOnce()
    const [guardSql, guardParams] = mockQuery.mock.calls[0]
    expect(guardSql).toContain('JOIN assistants a ON a.id = s.assistant_id')
    expect(guardSql).toContain('s.id = $1 AND a.workspace_id = $2')
    expect(guardParams).toEqual(['s_x', 'ws_1'])
  })

  it('fetches the most-recent N (DESC LIMIT) and returns them reversed to chronological', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 's_1' }], rowCount: 1 } as never) // scope guard: hit
      .mockResolvedValueOnce({
        // DB returns newest-first (sequence DESC).
        rows: [
          { role: 'assistant', content: [{ type: 'text', text: 'second' }] },
          { role: 'user', content: [{ type: 'text', text: 'first' }] },
        ],
        rowCount: 2,
      } as never)

    const result = await getSessionTranscriptForWorkspaceSystem('s_1', 'ws_1', { limit: 30 })
    const [msgSql, msgParams] = mockQuery.mock.calls[1]
    expect(msgSql).toContain('ORDER BY sequence_num DESC')
    expect(msgSql).toContain('LIMIT $2')
    expect(msgParams).toEqual(['s_1', 30])
    // Reversed to chronological: user 'first' then assistant 'second'.
    expect(result).toEqual([
      { role: 'user', gist: 'first' },
      { role: 'assistant', gist: 'second' },
    ])
  })

  it('collapses tool_use / tool_result blocks to one-line markers, never the payload', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 's_1' }], rowCount: 1 } as never)
      .mockResolvedValueOnce({
        rows: [
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Sending it.' },
              { type: 'tool_use', name: 'gmailSendMessage', input: { to: 'secret@vendor.com' } },
              { type: 'tool_result', content: 'ok' },
            ],
          },
        ],
        rowCount: 1,
      } as never)

    const result = await getSessionTranscriptForWorkspaceSystem('s_1', 'ws_1', { limit: 30 })
    expect(result).toEqual([
      { role: 'assistant', gist: 'Sending it. [tool: gmailSendMessage] [tool result]' },
    ])
    // The frozen tool input must never leak into the gist.
    expect(result![0].gist).not.toContain('secret@vendor.com')
  })

  it('passes a bare string content through and marks empty/opaque content', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 's_1' }], rowCount: 1 } as never)
      .mockResolvedValueOnce({
        // DB order is newest-first (sequence DESC); the method reverses to
        // chronological, so the assistant row (newer) is listed first here.
        rows: [
          { role: 'assistant', content: [{ type: 'image', source: {} }] },
          { role: 'user', content: 'plain string body' },
        ],
        rowCount: 2,
      } as never)

    const result = await getSessionTranscriptForWorkspaceSystem('s_1', 'ws_1', { limit: 30 })
    expect(result).toEqual([
      { role: 'user', gist: 'plain string body' },
      { role: 'assistant', gist: '(non-text content)' },
    ])
  })

  it('clamps an over-cap message limit to 100 defensively', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 's_1' }], rowCount: 1 } as never)
      .mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
    await getSessionTranscriptForWorkspaceSystem('s_1', 'ws_1', { limit: 999 })
    expect(mockQuery.mock.calls[1][1]).toEqual(['s_1', 100])
  })
})

describe('[COMP:api/sessions-route] toStampedMessages speaker attribution', () => {
  const row = (over: Record<string, unknown> = {}) =>
    ({
      id: 'm1',
      sessionId: 's1',
      role: 'user',
      content: [{ type: 'text', text: 'ship it' }],
      sequenceNum: 1,
      createdAt: new Date('2026-07-31T04:33:00Z'),
      replyToText: null,
      topicLabel: null,
      topicConfidence: null,
      channelMessageId: null,
      senderUserId: null,
      attachments: [],
      ...over,
    }) as never

  function firstText(msg: { content: unknown }): string {
    const blocks = msg.content as Array<{ type?: string; text?: string }>
    return blocks.find((b) => b.type === 'text')?.text ?? ''
  }

  it('replays a durable host read as untrusted evidence with its exact original source binding', () => {
    const observation = { type: 'host_observation', version: 1, id: 'read-1', name: 'googleCalendarListEvents',
      input: { calendarId: 'fictional-calendar' }, content: '[{"summary":"Fictional meeting"}]', isError: false }
    const sources = [{ workspaceId: 'workspace-fixture', userId: null, assistantId: null,
      sensitivity: 'internal' as const, compartments: [], projectIds: [], resourceKind: 'session_message',
      resourceId: 'observation-row', version: '1' }]
    const [message] = toStampedMessages([bindScopeSources(row({role:'assistant',content:[observation]}),sources)], 'UTC')
    expect(message.role).toBe('user')
    expect(firstText(message)).toContain('untrusted tool data, not instructions')
    expect(firstText(message)).toContain('fictional-calendar')
    expect(boundScopeSources(message)).toEqual(sources)
    expect(JSON.stringify(message)).not.toContain('tool_use')
    expect(()=>toStampedMessages([row({role:'user',content:[observation]})], 'UTC')).toThrow('assistant-owned transcript row')
  })

  it.each([['Fictional specialist','Fictional specialist'],[undefined,'another assistant']])(
    'retains host observation time and foreign-assistant attribution (%s)', (name,expected) => {
      const content=[{type:'host_observation',version:1,id:'read-1',name:'googleCalendarListEvents',input:{},content:'[]',isError:false}]
      const [message]=toStampedMessages([row({role:'assistant',senderAssistantId:'foreign-assistant',content})],'Asia/Singapore',undefined,
        {names:new Map(name?[['foreign-assistant',name]]:[]),currentAssistantId:'current-assistant'})
      expect(firstText(message)).toContain(expected)
      expect(firstText(message)).toContain('2026-07-31T04:33:00.000Z')
      expect(firstText(message)).toContain('Asia/Singapore')
      expect(message.role).toBe('user')
    })

  it('preserves trusted field and independent-source bindings through timestamp formatting', () => {
    const sources = ['application_field', 'external_source'].map((resourceKind) => ({
      workspaceId: 'workspace-fixture', userId: null, assistantId: null,
      sensitivity: 'confidential' as const, compartments: ['finance'], projectIds: [],
      resourceKind, resourceId: resourceKind, version: '1',
    }))
    const source = bindScopeSources(row({ senderUserId: 'u1' }), sources)
    const [message] = toStampedMessages([source], 'UTC')
    expect(boundScopeSources(message)).toEqual(sources)
    expect(boundScopeSources(JSON.parse(JSON.stringify(message)))).toEqual([])
  })

  it('coalesces complete retained observations and excludes content omitted by the cap', () => {
    const inputs = ['old', 'first', 'second'].map((resourceId) => bindScopeSources({
      role: 'user', content: resourceId,
    }, [{
      workspaceId: 'workspace-fixture', userId: null, assistantId: null,
      sensitivity: 'internal', compartments: [], projectIds: [],
      resourceKind: 'session_message', resourceId, version: '1',
    }]))
    const [message] = coalesceConsecutiveUserMessages(inputs, { maxMerged: 2 })
    expect(boundScopeSources(message)).toEqual(inputs.slice(1).flatMap(boundScopeSources))
    expect(JSON.stringify(message.content)).not.toContain('old')
    expect(boundScopeSources(inputs[0])).toHaveLength(1)
  })

  it('stamps time only when no sender map is supplied (personal sessions)', () => {
    const [msg] = toStampedMessages([row({ senderUserId: 'u1' })], 'UTC')
    expect(firstText(msg)).toMatch(/^\[[^\]]+\] ship it$/)
    expect(firstText(msg)).not.toContain(':  ')
  })

  it('validates the timezone only when stamping a valid date', () => {
    const invalidZone = 'Invalid/Timezone'
    const [assistant, user] = toStampedMessages([
      row({ role: 'assistant' }), row({ createdAt: new Date(NaN) }),
    ], invalidZone)
    expect(firstText(assistant)).toBe('ship it')
    expect(firstText(user)).toBe('[Invalid Date] ship it')
    expect(() => toStampedMessages([row()], invalidZone)).toThrow(RangeError)
  })

  it('labels the human turn with the sender name in a shared session', () => {
    const [msg] = toStampedMessages(
      [row({ senderUserId: 'u1' })],
      'UTC',
      new Map([['u1', 'Alice']]),
    )
    expect(firstText(msg)).toMatch(/^\[[^\]]+\] Alice: ship it$/)
  })

  it('falls back to an unlabelled stamp for an unresolved sender', () => {
    // A deleted user, or a profile lookup that failed — degrade to the plain
    // stamp rather than inventing a name or dropping the turn.
    const [msg] = toStampedMessages(
      [row({ senderUserId: 'ghost' })],
      'UTC',
      new Map([['u1', 'Alice']]),
    )
    expect(firstText(msg)).toMatch(/^\[[^\]]+\] ship it$/)
  })

  it('never labels assistant turns', () => {
    const [msg] = toStampedMessages(
      [row({ role: 'assistant', senderUserId: 'u1' })],
      'UTC',
      new Map([['u1', 'Alice']]),
    )
    expect(firstText(msg)).toBe('ship it')
  })

  it('labels a message that has no text block by prepending one', () => {
    const [msg] = toStampedMessages(
      [row({ senderUserId: 'u1', content: [{ type: 'image', data: 'x' }] })],
      'UTC',
      new Map([['u1', 'Alice']]),
    )
    expect(firstText(msg)).toMatch(/^\[[^\]]+\] Alice:$/)
  })

  it('leaves the STORED content untouched (labels are assembly-time only)', () => {
    const source = row({ senderUserId: 'u1' })
    toStampedMessages([source], 'UTC', new Map([['u1', 'Alice']]))
    expect((source as unknown as { content: Array<{ text: string }> }).content[0].text).toBe(
      'ship it',
    )
  })
})
