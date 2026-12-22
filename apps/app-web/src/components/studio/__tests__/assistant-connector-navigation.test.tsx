// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/lib/i18n/client';
import { en } from '@/lib/i18n/dictionaries/en';
import { AssistantDetail } from '../assistant-detail';

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), query: '' }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(mocks.query),
  useParams: () => ({ workspaceId: 'work' }),
}));
vi.mock('@/lib/workspace-context', () => {
  const viewer = { workspaceId: 'work', me: { id: 'viewer' }, role: 'owner' };
  return { useWorkspaceContext: () => viewer, useOptionalWorkspaceContext: () => viewer };
});
vi.mock('@/lib/surface-cache', () => ({
  useCachedResource: () => ({ data: { assistant: { id: 'selected', name: 'Selected', role: 'owner', workspaceId: 'work', clearance: 'internal' }, workspaceRole: 'owner' }, refresh: vi.fn() }),
  mutateSurfaceCache: vi.fn(), invalidateSurfaceCache: vi.fn(),
}));
vi.mock('@/lib/auth-fetch', () => ({ authFetch: mocks.fetch }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement, root: Root;
const row = { name: 'Records', id: 'records:exact', instanceId: 'exact', scope: 'team-native', custom: true, connected: true, enabled: true };
const tools = vi.fn();
const route = 'assistant=selected&tab=tools&subTab=connectors&connectorInstanceId=exact';
async function render(query = route, connector = row) {
  mocks.query = query;
  mocks.fetch.mockImplementation(async (url: string) => {
    if (url.endsWith('/connectors')) return Response.json({ connectors: [{ ...row, id: 'other', instanceId: 'other' }, connector] });
    if (url.endsWith('/tools')) return tools(url);
    if (url.endsWith('/tool-policies')) return Response.json({ policies: [], tools: [], signedDiscovery: true });
    return Response.json({ skills: [] });
  });
  await act(async () => root.render(<I18nProvider locale="en" dict={en}><AssistantDetail id="selected" workspaceId="work" /></I18nProvider>));
}

beforeEach(() => {
  vi.clearAllMocks();
  tools.mockImplementation(() => Response.json({ tools: [{ name: 'list_records', classification: 'read', effectivePolicy: 'ask' }] }));
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

describe('[COMP:app-web/assistant-detail] workspace connector links', () => {
  it('expands the exact instance once and keeps it closed after a manual collapse', async () => {
    await render();
    expect(tools).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('/api/assistants/selected/connectors/records%3Aexact/tools'));
    expect(host.textContent).toContain('list_records');
    const button = host.querySelector<HTMLButtonElement>('button[aria-expanded=true]')!;
    await act(async () => button.click());
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(tools).toHaveBeenCalledTimes(1);
  });
  it('accepts legacy links without picking a connector', async () => {
    await render('assistant=selected&tab=connectors');
    expect(host.textContent).toContain('Records');
    expect(tools).not.toHaveBeenCalled();
  });
  it('never follows the link under a fallback assistant', async () => {
    await render(route.replace('selected', 'unknown'));
    expect(tools).not.toHaveBeenCalled();
  });
  it.each([{ enabled: false }, { connected: false }, { scope: 'personal' }, { instanceId: 'different' }])('does not probe an unavailable instance %o', async change => {
    await render(route, { ...row, ...change });
    expect(tools).not.toHaveBeenCalled();
    expect(host.textContent).toContain(en.attendedSourceSetup.connectionUnavailable);
  });
  it.each([
    [403, true, en.attendedSourceSetup.signedUnavailable],
    [403, false, en.attendedSourceSetup.toolsDenied],
    [502, false, en.settings.connectors.wsToolLoadError],
    [200, false, en.settings.connectors.wsToolLoadError],
  ] as const)('shows recovery for HTTP %i signed %s, never empty tools', async (status, signedDiscovery, message) => {
    tools.mockImplementationOnce(() => Response.json({ signedDiscovery }, { status }));
    await render();
    expect(host.textContent).toContain(message);
    expect(host.textContent).not.toContain(en.connectorToolList.noTools);
    const retry = [...host.querySelectorAll('button')].find(button => button.textContent === en.settings.connectors.wsToolRetry)!;
    await act(async () => retry.click());
    expect(host.textContent).toContain('list_records');
    expect(tools).toHaveBeenCalledTimes(2);
  });
  it('reserves empty state for a successful empty catalog', async () => {
    tools.mockImplementationOnce(() => Response.json({ tools: [] }));
    await render();
    expect(host.textContent).toContain(en.connectorToolList.noTools);
  });
});
