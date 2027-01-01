export type Args = Record<string, unknown>

let token = ''
export function setToken(value: string) {
  token = value.trim()
}

let signingKey: CryptoKey | undefined
export async function unlock(value: string) {
  signingKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(value),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
}

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message)
  }
}

export async function request<T>(
  path: string,
  method = 'GET',
  payload?: Args | string,
  onRun?: (id: string) => void,
): Promise<T> {
  const res = await requestResponse(path, method, payload, onRun)
  return res.json()
}

export async function requestResponse(
  path: string,
  method = 'GET',
  payload?: Args | string,
  onRun?: (id: string) => void,
  credential = token,
): Promise<Response> {
  const body = typeof payload === 'string' ? payload : payload ? JSON.stringify(payload) : ''
  const headers = new Headers({
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  })
  if (credential) headers.set('Authorization', 'Bearer ' + credential)
  if (signingKey) {
    const message = new TextEncoder().encode([method, path.split('?')[0], body].join('\n'))
    const digest = new Uint8Array(await crypto.subtle.sign('HMAC', signingKey, message))
    headers.set(
      'X-Event-Signature',
      'sha256=' + Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join(''),
    )
  }
  const res = await fetch(path, {
    method,
    headers,
    body: body || undefined,
    signal: AbortSignal.timeout(
      method === 'POST' && /\/(run|rerun|chat|events)$/.test(path)
        ? 190000
        : method === 'POST' && /\/themes(\/[^/]+\/refine)?$/.test(path)
          ? 40000
          : 20000,
    ),
  })
  const runId = res.headers.get('X-Workflow-Run-ID')
  if (runId) onRun?.(runId)
  if (!res.ok) throw new ApiError((await res.text()).trim() || res.statusText, res.status)
  return res
}
