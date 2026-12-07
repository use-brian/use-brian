import type { ReactNode } from 'react';
export default function Link({ children, href }: { children: ReactNode; href: string }) { return <a href={href}>{children}</a>; }
const row = { id: 'policy', revision: 3, conversationId: 'group:topic:7', enabled: true, destination: 'personal', projectId: null, sessionId: 'saved-chat' };
export const fixture = { ownership: 'mine', fail: false, row };
export const requests: { method: string; path: string; body: unknown }[] = [];
export async function authFetch(input: string, init?: RequestInit): Promise<Response> {
  const path = new URL(input, location.origin).pathname;
  const method = init?.method ?? 'GET';
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  requests.push({ method, path, body });
  if (path.endsWith('/recordings')) {
    if (fixture.fail) return Response.json({}, { status: 503 });
    return Response.json({ ownership: fixture.ownership, recordings: fixture.ownership === 'mine' ? [row] : [] });
  }
  if (method === 'PATCH' && path.endsWith('/recordings/policy')) {
    Object.assign(row, body, { revision: row.revision + 1 });
    return Response.json(row);
  }
  if (path.includes('/projects')) return Response.json({ projects: [] });
  return Response.json({});
}
export function useRouter() { return { push() {}, replace() {}, prefetch() {} }; }
export function getAccessToken() { return 'synthetic-local-fixture'; }
export async function getValidAccessToken() { return getAccessToken(); }
