import http from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'

const upstreamPort = Number(process.env.DSH_WEB_PORT || 3080)
const proxyPort = Number(process.env.DSH_WEB_PROXY_PORT || 3081)
const publicPrefix = process.env.DSH_WEB_PUBLIC_PREFIX || '/harness'
const upstreamHost = '127.0.0.1'
const proxyHost = '0.0.0.0'
const forwardedPaths = ['/api', '/plugins', '/assets', '/client', '/manifest.webmanifest', '/favicon.svg']
let authToken = ''

function rewriteText(value) {
  let result = value
  for (const path of forwardedPaths) {
    for (const quote of ['"', "'", '`']) {
      result = result.split(`${quote}${path}`).join(`${quote}${publicPrefix}${path}`)
    }
    result = result.split(`url(${path}`).join(`url(${publicPrefix}${path}`)
  }
  return result
}

function browserBridge() {
  const prefix = JSON.stringify(publicPrefix.replace(/\/$/, ''))
  return `<script>(() => {
  const prefix = ${prefix}
  const roots = ${JSON.stringify(forwardedPaths)}

  if (typeof crypto.randomUUID !== 'function') {
    crypto.randomUUID = () => {
      const bytes = crypto.getRandomValues(new Uint8Array(16))
      bytes[6] = (bytes[6] & 15) | 64
      bytes[8] = (bytes[8] & 63) | 128
      const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
      return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
    }
  }

  const route = (value) => {
    try {
      const url = new URL(String(value), location.href)
      const webSocketOnPage = (url.protocol === 'ws:' && location.protocol === 'http:')
        || (url.protocol === 'wss:' && location.protocol === 'https:')
      if (url.host !== location.host || (url.origin !== location.origin && !webSocketOnPage)
        || url.pathname === prefix || url.pathname.startsWith(prefix + '/')) return value
      if (!roots.some((root) => url.pathname === root || url.pathname.startsWith(root + '/'))) return value
      url.pathname = prefix + url.pathname
      return url.href
    } catch { return value }
  }

  const nativeFetch = window.fetch.bind(window)
  window.fetch = (input, init) => input instanceof Request
    ? nativeFetch(new Request(route(input.url), input), init)
    : nativeFetch(route(input), init)

  const nativeOpen = XMLHttpRequest.prototype.open
  XMLHttpRequest.prototype.open = function(method, url, ...rest) {
    return nativeOpen.call(this, method, route(url), ...rest)
  }

  const NativeWebSocket = window.WebSocket
  function RoutedWebSocket(url, protocols) {
    return protocols === undefined ? new NativeWebSocket(route(url)) : new NativeWebSocket(route(url), protocols)
  }
  RoutedWebSocket.prototype = NativeWebSocket.prototype
  for (const key of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) {
    Object.defineProperty(RoutedWebSocket, key, { value: NativeWebSocket[key] })
  }
  window.WebSocket = RoutedWebSocket

  if (window.EventSource) {
    const NativeEventSource = window.EventSource
    function RoutedEventSource(url, options) { return new NativeEventSource(route(url), options) }
    RoutedEventSource.prototype = NativeEventSource.prototype
    Object.defineProperties(RoutedEventSource, {
      CONNECTING: { value: NativeEventSource.CONNECTING },
      OPEN: { value: NativeEventSource.OPEN },
      CLOSED: { value: NativeEventSource.CLOSED }
    })
    window.EventSource = RoutedEventSource
  }

  const nativeAppend = document.head.append.bind(document.head)
  const pluginScripts = []
  let activePlugins = 0
  let pluginConcurrency = 1
  const loadNextPlugin = () => {
    while (activePlugins < pluginConcurrency && pluginScripts.length > 0) {
      const script = pluginScripts.shift()
      activePlugins += 1
      const finished = () => {
        activePlugins -= 1
        if (new URL(script.src, location.href).pathname.includes('/dsh-client-runtime/client.js')) {
          pluginConcurrency = 6
        }
        loadNextPlugin()
      }
      script.addEventListener('load', finished, { once: true })
      script.addEventListener('error', finished, { once: true })
      nativeAppend(script)
    }
  }
  document.head.append = (...nodes) => {
    for (const node of nodes) {
      if (node instanceof HTMLScriptElement && new URL(node.src, location.href).pathname.startsWith(prefix + '/plugins/')) {
        pluginScripts.push(node)
        loadNextPlugin()
      } else {
        nativeAppend(node)
      }
    }
  }
})()</script>`
}

function rewriteHtml(value) {
  const baseHref = `${publicPrefix.replace(/\/$/, '')}/`
  const rewritten = rewriteText(value).replace(
    /<base\s+href=(["'])\/\1\s*\/?>/iu,
    `<base href="${baseHref}">`
  )
  return rewritten.replace('<script type="module"', `${browserBridge()}\n    <script type="module"`)
}

function shouldRewrite(contentType, pathname) {
  return contentType.includes('text/html') || contentType.includes('text/css')
    || pathname === '/manifest.webmanifest' || pathname === '/favicon.svg'
}

function upstreamHeaders(headers) {
  return {
    ...headers,
    host: `${upstreamHost}:${upstreamPort}`,
    origin: `http://${upstreamHost}:${upstreamPort}`,
    'sec-fetch-site': 'same-origin',
    'accept-encoding': 'identity'
  }
}

const server = http.createServer((request, response) => {
  let upstreamPath = request.url
  const requestUrl = new URL(request.url || '/', 'http://localhost')
  const hasAuthCookie = String(request.headers.cookie || '').split(';')
    .some((cookie) => cookie.trim().startsWith('dsh-auth-'))
  if (authToken && requestUrl.pathname === '/' && !hasAuthCookie && !requestUrl.searchParams.has('token')) {
    requestUrl.searchParams.set('token', authToken)
    upstreamPath = `${requestUrl.pathname}${requestUrl.search}`
  }
  const upstream = http.request({
    hostname: upstreamHost,
    port: upstreamPort,
    method: request.method,
    path: upstreamPath,
    headers: upstreamHeaders(request.headers)
  }, (upstreamResponse) => {
    // A restarted Harness can invalidate its own month-long cookie. Expire
    // only the rejected Harness cookie and retry the ordinary landing page.
    // API calls, websocket upgrades and the platform login are untouched.
    if (request.method === 'GET' && requestUrl.pathname === '/' && !requestUrl.search &&
        authToken && hasAuthCookie && upstreamResponse.statusCode === 401) {
      const stale = String(request.headers.cookie || '').split(';')
        .map(pair => pair.trim().split('=')[0])
        .filter(name => /^dsh-auth-[a-zA-Z0-9_-]+$/.test(name))
      if (stale.length > 0) {
        upstreamResponse.resume()
        response.writeHead(303, {
          location: publicPrefix + '/?renew=1',
          'cache-control': 'no-store',
          'set-cookie': stale.map(name => name + '=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict')
        })
        response.end()
        return
      }
    }
    const headers = { ...upstreamResponse.headers }
    if (typeof headers.location === 'string' && headers.location.startsWith('/')) {
      headers.location = `${publicPrefix}${headers.location}`
    }

    const pathname = new URL(request.url || '/', 'http://localhost').pathname
    const contentType = String(headers['content-type'] || '')
    if (!shouldRewrite(contentType, pathname)) {
      response.writeHead(upstreamResponse.statusCode || 502, headers)
      upstreamResponse.pipe(response)
      return
    }

    const chunks = []
    upstreamResponse.on('data', (chunk) => chunks.push(chunk))
    upstreamResponse.on('end', () => {
      const source = Buffer.concat(chunks).toString('utf8')
      const body = Buffer.from(contentType.includes('text/html') ? rewriteHtml(source) : rewriteText(source))
      delete headers['content-encoding']
      delete headers['transfer-encoding']
      headers['content-length'] = String(body.length)
      response.writeHead(upstreamResponse.statusCode || 502, headers)
      response.end(body)
    })
  })
  upstream.on('error', () => {
    if (!response.headersSent) response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
    response.end('DeepSeek Harness 正在启动，请稍后刷新。')
  })
  request.pipe(upstream)
})

server.on('upgrade', (request, socket, head) => {
  const upstream = net.connect(upstreamPort, upstreamHost, () => {
    const headers = upstreamHeaders(request.headers)
    const lines = [`${request.method} ${request.url} HTTP/${request.httpVersion}`]
    for (const [name, value] of Object.entries(headers)) {
      if (value !== undefined) lines.push(`${name}: ${Array.isArray(value) ? value.join(', ') : value}`)
    }
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
    if (head.length) upstream.write(head)
    socket.pipe(upstream).pipe(socket)
  })
  upstream.on('error', () => socket.destroy())
})

server.listen(proxyPort, proxyHost, () => {
  console.log(`dsh-web: ${publicPrefix}/`)
})

const harness = spawn('dsh', [
  'web', '--host', upstreamHost, '--port', String(upstreamPort),
  '--no-open',
  '--trusted-host', `${upstreamHost}:${upstreamPort}`,
  '--trusted-host', `${upstreamHost}:${proxyPort}`,
  ...process.argv.slice(2)
], { stdio: ['inherit', 'pipe', 'pipe'], env: process.env })

function forwardHarnessOutput(chunk, destination) {
  const output = chunk.toString('utf8')
  const match = output.match(/[?&]token=([A-Za-z0-9_-]+)/u)
  if (match) authToken = match[1]
  destination.write(output.replace(/([?&]token=)[A-Za-z0-9_-]+/gu, '$1[redacted]'))
}

harness.stdout.on('data', (chunk) => forwardHarnessOutput(chunk, process.stdout))
harness.stderr.on('data', (chunk) => forwardHarnessOutput(chunk, process.stderr))

function shutdown(signal) {
  harness.kill(signal)
  server.close(() => process.exit(0))
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
harness.on('exit', (code, signal) => {
  server.close(() => process.exit(signal ? 1 : (code || 0)))
})
