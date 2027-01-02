export function backendOrigin(value = 'http://127.0.0.1:8080') {
  const url = URL.parse(value)
  if (!url || url.username || url.password || url.href !== url.origin + '/' ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
    throw new Error('BRIAN_BACKEND_URL must be an HTTPS origin or a loopback HTTP origin.')
  }
  return url.origin
}

export function isApi(path) {
  return path === '/api' || path.startsWith('/api/')
}

export function trustedPage(origin, value) {
  const url = URL.parse(value)
  return url?.origin === origin && url.protocol === 'http:' && !url.username && !url.password &&
    (url.pathname === '/' || url.pathname === '/index.html')
}

export function allowResource(origin, { url, resourceType }) {
  const target = URL.parse(url)
  if (!target || target.username || target.password) return false
  if (resourceType === 'mainFrame') return trustedPage(origin, url)
  if (resourceType === 'subFrame' || resourceType === 'object') return false
  if (target.protocol === 'ws:') return target.origin === origin.replace('http:', 'ws:')
  if (target.protocol === 'blob:') return target.origin === origin && resourceType !== 'script'
  if (target.protocol === 'data:') return resourceType === 'image' || resourceType === 'font'
  if (target.origin !== origin || target.protocol !== 'http:') return false
  // A backend response must never become executable renderer code.
  return !isApi(target.pathname) || ['xhr', 'image', 'media'].includes(resourceType)
}

export function externalLink(value) {
  const url = URL.parse(value)
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password) return null
  if (['auth.openai.com', 'chatgpt.com', 'openai.com'].includes(url.hostname) ||
      url.href === 'https://chromewebstore.google.com/detail/use-brian-browser-agent/nnmbbacnkekaoccmkmlfaghjaamgdpjn') {
    return url.href
  }
  return null
}

export function trustedFrame(origin, details) {
  return details.isMainFrame === true && trustedPage(origin, details.requestingUrl) &&
    (!details.securityOrigin || trustedPage(origin, details.securityOrigin)) && !details.embeddingOrigin
}

export function audioOnly(permission, details) {
  return permission === 'media' && Array.isArray(details.mediaTypes) &&
    details.mediaTypes.length === 1 && details.mediaTypes[0] === 'audio'
}
