/** [COMP:app-web/channel-recordings] Exact conversation recording policy requests. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/auth-fetch', () => ({ authFetch: vi.fn() }));
import { SurfaceCacheEvictionError } from '@/lib/surface-cache';
import { authFetch } from '@/lib/auth-fetch';
import { getChannelRecordings, updateChannelRecording } from '../channels';
const fetch = vi.mocked(authFetch);
const row = { id: 'policy', revision: 3, conversationId: 'group:topic:7', enabled: true,
  destination: 'personal' as const, projectId: null, sessionId: 'session' };
beforeEach(() => vi.resetAllMocks());
describe('[COMP:app-web/channel-recordings] policy SDK', () => {
  it('loads only the requested channel recording policies', async () => {
    const data = { ownership: 'mine', recordings: [row] };
    fetch.mockResolvedValue(Response.json(data));
    expect(await getChannelRecordings('workspace', 'channel')).toEqual(data);
    expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/workspace\/channels\/channel\/recordings$/));
  });
  it.each([401, 403, 404])('evicts the last owner’s settings after an access denial (%i)', async status => {
    fetch.mockResolvedValue(new Response(null, { status }));
    await expect(getChannelRecordings('workspace', 'channel')).rejects.toBeInstanceOf(SurfaceCacheEvictionError);
  });
  it('uses the displayed policy revision and refuses stale writes', async () => {
    const change = { enabled: false, destination: row.destination, projectId: null };
    fetch.mockResolvedValue(new Response(null, { status: 409 }));
    await expect(updateChannelRecording('workspace', 'channel', row, change)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/recordings\/policy$/), expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ revision: row.revision, ...change }),
    }));
  });
});
