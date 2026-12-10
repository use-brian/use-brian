// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { HOME_APP_TOOL_CAPABILITIES } from '@use-brian/shared';
import { I18nProvider } from '@/lib/i18n/client';
import { en } from '@/lib/i18n/dictionaries/en';
import type { Dictionary } from '@/lib/i18n/dictionaries';
import { authFetch } from '@/lib/auth-fetch';
import { HomeAppToolSettings } from '../home-app-tool-settings';
vi.mock('@/lib/auth-fetch', () => ({ authFetch: vi.fn() }));
const fetchMock = vi.mocked(authFetch);
let root: Root;
let container: HTMLDivElement;
const response = (body: unknown, ok = true) => ({ ok, json: async () => body }) as Response;
const render = async () => act(async () => {
  root.render(<I18nProvider locale="en" dict={en as unknown as Dictionary}><HomeAppToolSettings assistantId="assistant-one" /></I18nProvider>);
});
const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const disclosure = (label: string) => Array.from(container.querySelectorAll<HTMLButtonElement>('button[aria-controls]'))
  .find((trigger) => document.getElementById(trigger.getAttribute('aria-labelledby')!)?.textContent === label)!;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(response({ grants: HOME_APP_TOOL_CAPABILITIES.map((capability) => ({ capability, enabled: true })) }));
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

describe('[COMP:app-web/home-app-tool-settings] per-assistant switches', () => {
  it('shows the app switches by default and opens just one app without writing permissions', async () => {
    await render();
    expect(container.querySelectorAll('[role="switch"]').length).toBe(6);
    expect(button('Page: Read')).toBeNull();
    expect(disclosure('Association')).toBeUndefined();
    expect(document.getElementById(disclosure('Page').getAttribute('aria-describedby')!)?.textContent).toBe('Read · Write');
    await act(async () => disclosure('Page').click());
    expect(disclosure('Page').getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelectorAll('[role="switch"]').length).toBe(8);
    await act(async () => disclosure('Office').click());
    expect(disclosure('Page').getAttribute('aria-expanded')).toBe('false');
    expect(button('Page: Read')).toBeNull();
    expect(button('Office: Read').disabled).toBe(false);
    await act(async () => disclosure('Office').click());
    expect(container.querySelectorAll('[role="switch"]').length).toBe(6);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('preserves tool-set choices when the app is disabled', async () => {
    await render();
    await act(async () => disclosure('Page').click());
    fetchMock.mockResolvedValueOnce(response({ capability: 'page', enabled: false }));
    await act(async () => button('Page').click());
    expect(fetchMock).toHaveBeenLastCalledWith(expect.stringContaining('/assistants/assistant-one/primitive-grants/page'), expect.objectContaining({ method: 'PATCH', body: '{"enabled":false}' }));
    expect(button('Page').getAttribute('aria-checked')).toBe('false');
    expect(button('Page: Read').getAttribute('aria-checked')).toBe('true');
    expect(button('Page: Read').disabled).toBe(true);
    expect(disclosure('Page').getAttribute('aria-expanded')).toBe('true');
    fetchMock.mockResolvedValueOnce(response({ capability: 'page', enabled: true }));
    await act(async () => button('Page').click());
    expect(button('Page: Read').getAttribute('aria-checked')).toBe('true');
    expect(button('Page: Read').disabled).toBe(false);
  });
  it('toggles a specific set without changing its sibling or app', async () => {
    await render();
    await act(async () => disclosure('Office').click());
    fetchMock.mockResolvedValueOnce(response({ capability: 'home_app:office:write', enabled: false }));
    await act(async () => button('Office: Write').click());
    expect(fetchMock).toHaveBeenLastCalledWith(expect.stringContaining('home_app%3Aoffice%3Awrite'), expect.anything());
    expect(button('Office: Write').getAttribute('aria-checked')).toBe('false');
    expect(button('Office: Read').getAttribute('aria-checked')).toBe('true');
    expect(button('Office').getAttribute('aria-checked')).toBe('true');
    await act(async () => disclosure('Office').click());
    expect(document.getElementById(disclosure('Office').getAttribute('aria-describedby')!)?.textContent).toBe('Read');
  });
  it('retains saved state and shows failures, with retry after a load error', async () => {
    fetchMock.mockResolvedValueOnce(response({}, false));
    await render();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(en.assistant.toolsTab.homeApps.load);
    await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
    fetchMock.mockRejectedValueOnce(new Error('network'));
    await act(async () => button('Page').click());
    expect(button('Page').getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(en.assistant.toolsTab.homeApps.save);
  });
  it('shows a tool-set save error when its details were closed during the request', async () => {
    await render();
    await act(async () => disclosure('Page').click());
    let rejectSave!: (reason: Error) => void;
    fetchMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSave = reject; }));
    await act(async () => button('Page: Write').click());
    await act(async () => disclosure('Page').click());
    await act(async () => rejectSave(new Error('network')));
    expect(button('Page: Write')).toBeNull();
    expect(disclosure('Page').closest('li')?.querySelector('[role="alert"]')?.textContent).toBe(en.assistant.toolsTab.homeApps.save);
  });
});
