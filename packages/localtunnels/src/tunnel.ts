import type { ServerWebSocket } from 'bun'
import type { DeskSocketData } from './desk'
import type { ClientState, ServerStats, TunnelClientEvents, TunnelOptions, TunnelRequest, TunnelServerEvents } from './types'
import { version } from '../package.json'
import { DeskRelay } from './desk'
import { TypedEventEmitter } from './types'
import { canSystemConnect, cleanupMacOSResolver, ensureMacOSResolver, isLocalOrIpHost, resolveHostname } from './hosts'
import { calculateBackoff, debugLog, delay, generateSubdomain, incrementSubdomain, isValidSubdomain } from './utils'

// Internal options type with ssl being optional
type ResolvedTunnelOptions = Omit<Required<TunnelOptions>, 'ssl' | 'manageHosts' | 'domain'> & { ssl?: TunnelOptions['ssl'], manageHosts: boolean, domain: string }

// Scalability limits
const MAX_CONNECTIONS_PER_SUBDOMAIN = 5
const MAX_TOTAL_CONNECTIONS = 10_000
const IDLE_TIMEOUT_MS = 60 * 1000 // 1 minute
const IDLE_CLEANUP_INTERVAL_MS = 15 * 1000 // check every 15 seconds
const MAX_PAYLOAD_SIZE = 64 * 1024 * 1024 // 64MB

// Pre-cached JSON strings for static control messages (avoid JSON.stringify on every call)
const MSG_PONG = '{"type":"pong"}'
const MSG_CONNECTED = '{"type":"connected"}'
const MSG_PING = '{"type":"ping"}'
const MSG_ERR_INVALID_SUBDOMAIN = '{"type":"error","message":"Invalid subdomain format"}'
const MSG_ERR_CONN_LIMIT = '{"type":"error","message":"Connection limit reached"}'

// Header names to skip when forwarding requests (Set for O(1) lookup)
const SKIP_REQUEST_HEADERS = new Set(['host', 'connection', 'upgrade', 'content-length'])

// Header names to skip when forwarding responses
const SKIP_RESPONSE_HEADERS = new Set(['content-encoding', 'transfer-encoding', 'connection', 'content-length'])

// Headers whose values are secrets — redacted in the devtools request log
const REDACTED_LOG_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key'])

// Maximum bytes of request/response body kept per devtools log entry
const MAX_LOGGED_BODY = 4096

// Client gives up requesting alternate subdomains after this many rejections
const MAX_SUBDOMAIN_RETRIES = 10

// Text content-type detection — shared between server and client.
// Anything not recognized as text is base64-encoded for the JSON transport,
// so binary payloads (fonts, archives, wasm, media, office docs, unknown
// types) survive the tunnel byte-for-byte instead of being corrupted by
// UTF-8 decoding.
function isTextContentType(contentType: string): boolean {
  if (!contentType)
    return false
  const semi = contentType.indexOf(';')
  const mime = (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase()
  return mime.startsWith('text/')
    || mime.endsWith('+json')
    || mime.endsWith('+xml')
    || mime === 'application/json'
    || mime === 'application/javascript'
    || mime === 'application/x-javascript'
    || mime === 'application/xml'
    || mime === 'application/x-www-form-urlencoded'
}

// Fast path extraction from a full URL string (avoids new URL() ~230ns overhead)
// Input: "http://host:port/path?query" → "/path?query"
function extractPath(url: string): string {
  // Skip past the protocol + "://" and the host portion to find the path
  const pathStart = url.indexOf('/', url.indexOf('//') + 2)
  return pathStart === -1 ? '/' : url.substring(pathStart)
}

// Fast subdomain extraction (avoids split('.') array allocation)
function extractSubdomain(host: string): string {
  const dotIdx = host.indexOf('.')
  return dotIdx === -1 ? host : host.substring(0, dotIdx)
}

interface RequestLogEntry {
  id: number
  method: string
  path: string
  status: number
  size: string
  time: string
  ts: string
  headers: Record<string, string>
  body: string | null
  response: string
}

const MAX_REQUEST_LOG = 100

interface WebSocketData extends DeskSocketData {
  kind?: 'tunnel' | 'desk'
  subdomain: string
  connectedAt: number
  lastSeen: number
}

interface InternalStats extends ServerStats {
  bytesIn: number
  bytesOut: number
}

// ============================================
// TunnelServer - Self-hosted server mode
// ============================================

export class TunnelServer extends TypedEventEmitter<TunnelServerEvents> {
  private server: ReturnType<typeof Bun.serve> | null = null
  private options: ResolvedTunnelOptions
  private requestCounter = 0
  private responseHandlers: Map<number, (response: any) => void> = new Map()
  private responseTimeouts: Map<number, ReturnType<typeof setTimeout>> = new Map()
  // Which client socket each in-flight request was sent to, so pending
  // requests can be failed fast when that socket goes away.
  private requestSockets: Map<number, ServerWebSocket<WebSocketData>> = new Map()
  private subdomainSockets: Map<string, Set<ServerWebSocket<WebSocketData>>> = new Map()
  private subdomainRequestLogs: Map<string, RequestLogEntry[]> = new Map()
  private idleCleanupInterval: ReturnType<typeof setInterval> | null = null
  private activeConnections = 0
  private totalConnections = 0
  private devtoolsCache: Map<string, string> = new Map()
  private deskRelay: DeskRelay = new DeskRelay()
  private stats: InternalStats = {
    connections: 0,
    requests: 0,
    startTime: new Date(),
    uptime: 0,
    activeSubdomains: [],
    bytesIn: 0,
    bytesOut: 0,
  }

  constructor(options: TunnelOptions = {}) {
    super()
    const host = options.host || '0.0.0.0'
    this.options = {
      // Use ?? so an explicit `port: 0` (request an OS-assigned port) is honored
      // instead of collapsing to the default.
      port: options.port ?? 3000,
      host,
      secure: options.secure || false,
      verbose: options.verbose || false,
      localPort: options.localPort || 8000,
      localHost: options.localHost || 'localhost',
      subdomain: options.subdomain || '',
      timeout: options.timeout || 30000,
      maxReconnectAttempts: options.maxReconnectAttempts || 10,
      apiKey: options.apiKey || '',
      manageHosts: false,
      insecure: options.insecure || false,
      domain: options.domain || (host.startsWith('api.') ? host.slice(4) : host),
      ...(options.ssl ? { ssl: options.ssl } : {}),
    }
  }

  private addSocket(subdomain: string, socket: ServerWebSocket<WebSocketData>): boolean {
    // Global connection limit
    if (this.activeConnections >= MAX_TOTAL_CONNECTIONS) {
      debugLog('server', `Rejected connection for ${subdomain}: global limit reached (${this.activeConnections})`, this.options.verbose, 'error')
      return false
    }

    if (!this.subdomainSockets.has(subdomain)) {
      this.subdomainSockets.set(subdomain, new Set())
    }

    const sockets = this.subdomainSockets.get(subdomain)!
    // Per-subdomain connection limit
    if (sockets.size >= MAX_CONNECTIONS_PER_SUBDOMAIN) {
      debugLog('server', `Rejected connection for ${subdomain}: per-subdomain limit reached (${sockets.size})`, this.options.verbose, 'error')
      return false
    }

    sockets.add(socket)
    this.activeConnections++
    this.totalConnections++
    this.stats.connections = this.activeConnections
    this.emit('connection', { subdomain, totalConnections: this.activeConnections })
    return true
  }

  private removeSocket(subdomain: string, socket: ServerWebSocket<WebSocketData>) {
    const sockets = this.subdomainSockets.get(subdomain)
    if (sockets) {
      sockets.delete(socket)
      if (sockets.size === 0) {
        this.subdomainSockets.delete(subdomain)
        this.subdomainRequestLogs.delete(subdomain)
      }
    }
    this.activeConnections = Math.max(0, this.activeConnections - 1)
    this.stats.connections = this.activeConnections
    this.failPendingRequests(socket)
    this.emit('disconnection', { subdomain })
  }

  // Fail all in-flight requests that were sent to a now-closed socket with an
  // immediate 502 instead of leaving callers hanging until the gateway timeout.
  private failPendingRequests(socket: ServerWebSocket<WebSocketData>): void {
    for (const [id, sock] of this.requestSockets) {
      if (sock !== socket)
        continue
      this.requestSockets.delete(id)
      const handler = this.responseHandlers.get(id)
      if (handler) {
        this.responseHandlers.delete(id)
        handler({
          status: 502,
          headers: { 'Content-Type': 'text/plain' },
          body: 'Tunnel client disconnected',
        })
      }
    }
  }

  private getSocketForSubdomain(subdomain: string): ServerWebSocket<WebSocketData> | undefined {
    const sockets = this.subdomainSockets.get(subdomain)
    if (!sockets || sockets.size === 0) return undefined

    // Find the first socket that is still open (readyState check)
    // Bun ServerWebSocket doesn't expose readyState, so we rely on
    // the close handler + removeSocket to keep the set clean.
    // But as a safety measure, try sending and let the caller handle errors.
    const iter = sockets.values()
    const first = iter.next().value
    if (first?.data) first.data.lastSeen = Date.now()
    return first
  }

  private async forwardRequest(req: Request, path: string, subdomain: string, clientIp?: string): Promise<Response> {
    const requestId = ++this.requestCounter
    const startTime = Date.now()

    // Read request body if present
    let body: string | undefined
    let isBase64Encoded = false
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      try {
        const contentType = req.headers.get('content-type') || ''
        if (isTextContentType(contentType)) {
          body = await req.text()
          this.stats.bytesIn += Buffer.byteLength(body)
        }
        else {
          const buffer = await req.arrayBuffer()
          body = Buffer.from(buffer).toString('base64')
          isBase64Encoded = true
          this.stats.bytesIn += buffer.byteLength
        }
      }
      catch {
        // Body might be empty or not readable
      }
    }

    // Build headers inline, skipping hop-by-hop headers during conversion
    const headers: Record<string, string> = {}
    req.headers.forEach((value, key) => {
      if (!SKIP_REQUEST_HEADERS.has(key)) {
        headers[key] = value
      }
    })

    // Standard forwarding headers so the local app can see the real request origin
    const originalHost = req.headers.get('host')
    if (originalHost)
      headers['x-forwarded-host'] = originalHost
    headers['x-forwarded-proto'] = this.options.secure ? 'https' : 'http'
    if (clientIp)
      headers['x-forwarded-for'] = headers['x-forwarded-for'] ? `${headers['x-forwarded-for']}, ${clientIp}` : clientIp

    const message: TunnelRequest = {
      type: 'request',
      id: requestId,
      method: req.method,
      path,
      headers,
      body,
    }
    if (isBase64Encoded) message.isBase64Encoded = true

    const socket = this.getSocketForSubdomain(subdomain)
    if (!socket) {
      return new Response('No tunnel client connected', { status: 502 })
    }

    return new Promise<Response>((resolve) => {
      // Set up response handler
      this.responseHandlers.set(requestId, (responseData) => {
        // Cancel the timeout — response arrived
        const tid = this.responseTimeouts.get(requestId)
        if (tid) {
          clearTimeout(tid)
          this.responseTimeouts.delete(requestId)
        }
        this.requestSockets.delete(requestId)

        // Track response size
        const bodySize = responseData.body?.length || 0
        this.stats.bytesOut += bodySize

        const duration = Date.now() - startTime
        if (this.options.verbose) debugLog('server', `Response for ${requestId}: ${responseData.status} (${bodySize} bytes, ${duration}ms)`, true)

        // Log request for devtools
        const now = new Date()
        const ts = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`
        const sizeStr = bodySize > 1024 ? `${(bodySize / 1024).toFixed(1)} KB` : `${bodySize} B`

        // Redact credential-bearing headers before logging — the devtools API
        // serves this log to anyone who can reach the tunnel URL.
        const loggedHeaders: Record<string, string> = {}
        for (const key of Object.keys(headers)) {
          loggedHeaders[key] = REDACTED_LOG_HEADERS.has(key.toLowerCase()) ? '<redacted>' : headers[key]
        }

        this.logRequest(subdomain, {
          id: requestId,
          method: req.method,
          path,
          status: responseData.status,
          size: sizeStr,
          time: `${duration}ms`,
          ts,
          headers: loggedHeaders,
          body: body ? body.slice(0, MAX_LOGGED_BODY) : null,
          response: typeof responseData.body === 'string' ? responseData.body.slice(0, MAX_LOGGED_BODY) : '',
        })

        // Handle binary responses
        let responseBody: string | Uint8Array = responseData.body || ''
        if (responseData.isBase64Encoded && typeof responseBody === 'string') {
          responseBody = Buffer.from(responseBody, 'base64')
        }

        // Pass response headers directly — already filtered by client
        resolve(new Response(responseBody, {
          status: responseData.status,
          headers: responseData.headers,
        }))
      })

      // Send request to client — handle socket being closed mid-flight
      try {
        socket.send(JSON.stringify(message))
        this.requestSockets.set(requestId, socket)
      }
      catch (err) {
        this.responseHandlers.delete(requestId)
        if (this.options.verbose) debugLog('server', `Failed to send request ${requestId}: ${err}`, true, 'error')
        resolve(new Response('Tunnel client disconnected', { status: 502 }))
        return
      }

      // Set timeout for response
      const tid = setTimeout(() => {
        if (this.responseHandlers.has(requestId)) {
          this.responseHandlers.delete(requestId)
          this.responseTimeouts.delete(requestId)
          this.requestSockets.delete(requestId)
          resolve(new Response('Gateway timeout - tunnel client did not respond', { status: 504 }))
        }
      }, this.options.timeout)
      this.responseTimeouts.set(requestId, tid)
    })
  }

  private logRequest(subdomain: string, entry: RequestLogEntry): void {
    let logs = this.subdomainRequestLogs.get(subdomain)
    if (!logs) {
      logs = []
      this.subdomainRequestLogs.set(subdomain, logs)
    }
    logs.push(entry)
    if (logs.length > MAX_REQUEST_LOG) {
      logs.shift()
    }
  }

  private getSubdomainStats(subdomain: string): Record<string, unknown> {
    const logs = this.subdomainRequestLogs.get(subdomain) || []
    const s2xx = logs.filter(r => r.status >= 200 && r.status < 300).length
    const s3xx = logs.filter(r => r.status >= 300 && r.status < 400).length
    const s4xx = logs.filter(r => r.status >= 400 && r.status < 500).length
    const s5xx = logs.filter(r => r.status >= 500).length
    const avgTime = logs.length > 0
      ? Math.round(logs.reduce((sum, r) => sum + Number.parseInt(r.time), 0) / logs.length)
      : 0
    const proto = this.options.secure ? 'https' : 'http'
    return {
      subdomain,
      tunnelUrl: `${proto}://${subdomain}.${this.options.domain}`,
      server: this.options.domain,
      secure: this.options.secure,
      version,
      totalRequests: logs.length,
      s2xx,
      s3xx,
      s4xx,
      s5xx,
      avgResponseTime: avgTime,
      bytesIn: this.stats.bytesIn,
      bytesOut: this.stats.bytesOut,
      activeSubdomains: Array.from(this.subdomainSockets.keys()),
      uptime: Math.floor((Date.now() - this.stats.startTime.getTime()) / 1000),
    }
  }

  private async serveDevtools(subdomain: string): Promise<Response> {
    const proto = this.options.secure ? 'https' : 'http'
    const tunnelUrl = `${proto}://${subdomain}.${this.options.domain}`
    const cacheKey = `${subdomain}|${tunnelUrl}`
    const cached = this.devtoolsCache.get(cacheKey)
    if (cached) {
      return new Response(cached, {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      })
    }

    try {
      const templatePath = new URL('./ui/devtools/index.stx', import.meta.url).pathname
      const { renderTemplate } = await import('@stacksjs/stx')
      const html = await renderTemplate(templatePath, {
        injectCSS: true,
        processClientScripts: true,
        context: {
          version,
          subdomain,
          tunnelUrl,
          serverDomain: this.options.domain,
          secure: this.options.secure,
          protocol: this.options.secure ? 'wss://' : 'ws://',
        },
      })
      this.devtoolsCache.set(cacheKey, html)
      return new Response(html, {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      })
    }
    catch {
      return new Response('DevTools not available', { status: 404 })
    }
  }

  /**
   * Determine whether `host` is a host this server is willing to terminate TLS for.
   *
   * Used by the on-demand TLS `ask` endpoint so a reverse proxy (e.g. Caddy)
   * only issues certificates for live tunnel subdomains and the apex/api hosts.
   *
   * Accepts:
   *  - the apex domain (e.g. `localtunnel.dev`)
   *  - the `api.` host for the apex (e.g. `api.localtunnel.dev`)
   *  - `<subdomain>.<apex>` where `<subdomain>` is an active tunnel
   */
  public isKnownHost(host: string): boolean {
    if (!host)
      return false

    // Strip any port suffix (e.g. "sub.localtunnel.dev:443")
    const colonIdx = host.indexOf(':')
    const hostname = (colonIdx === -1 ? host : host.slice(0, colonIdx)).toLowerCase()

    const apex = this.options.domain.toLowerCase()

    // Apex and the reserved service hosts (api., www.) always qualify.
    if (hostname === apex || hostname === `api.${apex}` || hostname === `www.${apex}`)
      return true

    // Must be a direct subdomain of the apex: "<sub>.<apex>".
    const suffix = `.${apex}`
    if (!hostname.endsWith(suffix))
      return false

    const subdomain = hostname.slice(0, hostname.length - suffix.length)

    // Reject nested subdomains (e.g. "a.b.localtunnel.dev"); only one label.
    if (subdomain.length === 0 || subdomain.includes('.'))
      return false

    // O(1) lookup against the in-memory registry of active tunnels.
    return this.subdomainSockets.has(subdomain)
  }

  public getStats(includeSubdomains = false): ServerStats {
    return {
      connections: this.activeConnections,
      requests: this.stats.requests,
      startTime: this.stats.startTime,
      uptime: Math.floor((Date.now() - this.stats.startTime.getTime()) / 1000),
      activeSubdomains: includeSubdomains ? Array.from(this.subdomainSockets.keys()) : [],
    }
  }

  public async start(): Promise<void> {
    this.stats.startTime = new Date()

    // Build TLS config if ssl options are provided
    const tlsConfig = this.options.ssl
      ? {
          key: Bun.file(this.options.ssl.key),
          cert: Bun.file(this.options.ssl.cert),
          ...(this.options.ssl.ca ? { ca: Bun.file(this.options.ssl.ca) } : {}),
        }
      : undefined

    this.server = Bun.serve<WebSocketData>({
      port: this.options.port,
      hostname: this.options.host,
      development: false,
      ...(tlsConfig ? { tls: tlsConfig } : {}),

      fetch: async (req, server) => {
        const path = extractPath(req.url)
        const host = req.headers.get('host') || ''
        let subdomain = extractSubdomain(host)
        if ((!subdomain || !this.subdomainSockets.has(subdomain)) && path.startsWith('/devtools')) {
          const qsSub = new URL(req.url).searchParams.get('subdomain')?.trim()
          if (qsSub && this.subdomainSockets.has(qsSub))
            subdomain = qsSub
          else if (this.subdomainSockets.size > 0)
            subdomain = [...this.subdomainSockets.keys()][0]
        }

        // Handle status endpoint
        if (path === '/status' || path === '/_status') {
          const stats = this.getStats()
          return new Response(JSON.stringify({
            status: 'ok',
            version,
            connections: this.activeConnections,
            totalConnections: this.totalConnections,
            activeSubdomains: this.subdomainSockets.size,
            pendingResponses: this.responseHandlers.size,
            requests: stats.requests,
            uptime: `${stats.uptime}s`,
            bytesIn: this.stats.bytesIn,
            bytesOut: this.stats.bytesOut,
          }), {
            headers: { 'Content-Type': 'application/json' },
          })
        }

        // Handle health check
        if (path === '/health' || path === '/_health') {
          return new Response('OK', { status: 200 })
        }

        // On-demand TLS authorization endpoint (Caddy `ask`).
        // Caddy issues a GET to this URL with `?domain=<host>` before obtaining a
        // certificate; respond 200 to allow, 404 to refuse. This ensures certs are
        // only minted for live tunnel subdomains and the apex/api hosts.
        if (path === '/tls-check' || path === '/_tls-check' || path.startsWith('/tls-check?') || path.startsWith('/_tls-check?')) {
          const queryIdx = req.url.indexOf('?')
          const query = queryIdx === -1 ? '' : req.url.slice(queryIdx + 1)
          const requestedDomain = new URLSearchParams(query).get('domain') || ''

          if (this.isKnownHost(requestedDomain))
            return new Response('OK', { status: 200 })

          return new Response('Unknown host', { status: 404 })
        }

        // Handle metrics endpoint (Prometheus format)
        if (path === '/metrics' || path === '/_metrics') {
          const uptime = Math.floor((Date.now() - this.stats.startTime.getTime()) / 1000)
          const metrics = [
            `# HELP tunnel_connections_active Current active connections`,
            `# TYPE tunnel_connections_active gauge`,
            `tunnel_connections_active ${this.activeConnections}`,
            `# HELP tunnel_connections_total Total connections since start`,
            `# TYPE tunnel_connections_total counter`,
            `tunnel_connections_total ${this.totalConnections}`,
            `# HELP tunnel_requests_total Total number of requests`,
            `# TYPE tunnel_requests_total counter`,
            `tunnel_requests_total ${this.stats.requests}`,
            `# HELP tunnel_active_subdomains Current number of active subdomains`,
            `# TYPE tunnel_active_subdomains gauge`,
            `tunnel_active_subdomains ${this.subdomainSockets.size}`,
            `# HELP tunnel_uptime_seconds Server uptime in seconds`,
            `# TYPE tunnel_uptime_seconds gauge`,
            `tunnel_uptime_seconds ${uptime}`,
            `# HELP tunnel_bytes_in Total bytes received`,
            `# TYPE tunnel_bytes_in counter`,
            `tunnel_bytes_in ${this.stats.bytesIn}`,
            `# HELP tunnel_bytes_out Total bytes sent`,
            `# TYPE tunnel_bytes_out counter`,
            `tunnel_bytes_out ${this.stats.bytesOut}`,
            `# HELP tunnel_pending_responses Pending response handlers`,
            `# TYPE tunnel_pending_responses gauge`,
            `tunnel_pending_responses ${this.responseHandlers.size}`,
          ].join('\n')
          return new Response(metrics, {
            headers: { 'Content-Type': 'text/plain' },
          })
        }

        if (this.options.verbose) debugLog('server', `Received request for subdomain: ${subdomain}, path: ${path}`, true)

        // Handle WebSocket upgrade (Remote Desk relay vs HTTP tunnel client)
        if (req.headers.get('upgrade') === 'websocket') {
          if (path === '/desk/ws' || path.startsWith('/desk/ws?')) {
            const upgraded = server.upgrade(req, {
              data: {
                kind: 'desk',
                role: 'unknown',
                subdomain: '',
                connectedAt: Date.now(),
                lastSeen: Date.now(),
              },
            })
            return upgraded ? undefined : new Response('WebSocket upgrade failed', { status: 400 })
          }

          debugLog('server', `Upgrading connection for client`, this.options.verbose)
          const upgraded = server.upgrade(req, {
            data: {
              kind: 'tunnel',
              role: 'unknown',
              subdomain: '',
              connectedAt: Date.now(),
              lastSeen: Date.now(),
            },
          })
          return upgraded ? undefined : new Response('WebSocket upgrade failed', { status: 400 })
        }

        // Serve devtools page
        const cleanPath = path.split('?')[0]
        if ((cleanPath === '/devtools' || cleanPath === '/devtools/') && subdomain && this.subdomainSockets.has(subdomain)) {
          return this.serveDevtools(subdomain)
        }

        // Serve devtools API endpoints
        if (cleanPath === '/devtools/api/requests' && subdomain) {
          if (req.method === 'DELETE') {
            this.subdomainRequestLogs.set(subdomain, [])
            return Response.json({ success: true, cleared: true })
          }
          return Response.json(this.subdomainRequestLogs.get(subdomain) || [])
        }
        if (cleanPath === '/devtools/api/replay' && req.method === 'POST' && subdomain && this.subdomainSockets.has(subdomain)) {
          const payload = await req.json().catch(() => ({})) as { id?: number, requestId?: number }
          const targetId = payload.requestId ?? payload.id
          const logs = this.subdomainRequestLogs.get(subdomain) || []
          const original = logs.find(entry => entry.id === targetId)
          if (!original)
            return Response.json({ success: false, error: 'Request not found' }, { status: 404 })

          const headers = new Headers()
          for (const [k, v] of Object.entries(original.headers)) {
            if (v !== '<redacted>')
              headers.set(k, v)
          }
          const replayReq = new Request(new URL(original.path, 'http://localhost').toString(), {
            method: original.method,
            headers,
            ...(original.body && original.method !== 'GET' && original.method !== 'HEAD' ? { body: original.body } : {}),
          })
          const replayRes = await this.forwardRequest(replayReq, original.path, subdomain, server.requestIP(req)?.address)
          return Response.json({ success: true, ok: true, status: replayRes.status })
        }
        if (cleanPath === '/devtools/api/stats' && subdomain) {
          return Response.json(this.getSubdomainStats(subdomain))
        }

        // Forward HTTP request to connected client
        if (subdomain && this.subdomainSockets.has(subdomain)) {
          this.stats.requests++
          if (this.options.verbose) debugLog('server', `Publishing HTTP request to subdomain: ${subdomain}`, true)

          return this.forwardRequest(req, path, subdomain, server.requestIP(req)?.address)
        }

        // No tunnel client for this subdomain
        return new Response(JSON.stringify({
          error: 'Tunnel not found',
          subdomain,
          message: `No tunnel client is connected for subdomain: ${subdomain}`,
        }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        })
      },

      websocket: {
        maxPayloadLength: MAX_PAYLOAD_SIZE,
        idleTimeout: 30, // seconds - Bun auto-pings, closes if no pong in 30s
        perMessageDeflate: false,

        message: (ws, message) => {
          if (ws.data.kind === 'desk') {
            this.deskRelay.handleMessage(ws, String(message))
            return
          }
          try {
            const data = JSON.parse(String(message))
            if (this.options.verbose) debugLog('server', `Received WebSocket message: ${data.type}`, true)

            if (data.type === 'ready') {
              const subdomain = data.subdomain

              // Validate subdomain
              if (!subdomain || !isValidSubdomain(subdomain)) {
                ws.send(MSG_ERR_INVALID_SUBDOMAIN)
                return
              }

              // Check if subdomain is already in use by another client
              if (this.subdomainSockets.has(subdomain) && this.subdomainSockets.get(subdomain)!.size > 0) {
                ws.send(JSON.stringify({ type: 'subdomain_taken', subdomain }))
                debugLog('server', `Subdomain ${subdomain} already in use, notifying client`, this.options.verbose)
                return
              }

              ws.data.subdomain = subdomain
              const accepted = this.addSocket(subdomain, ws)
              if (!accepted) {
                ws.send(MSG_ERR_CONN_LIMIT)
                ws.close(1013, 'Connection limit reached')
                return
              }
              debugLog('server', `Client ${subdomain} is ready (${this.activeConnections} total connections)`, this.options.verbose)

              // Confirm registration
              const proto = this.options.secure ? 'https' : 'http'
              ws.send(JSON.stringify({
                type: 'registered',
                subdomain,
                url: `${proto}://${subdomain}.${this.options.domain}`,
              }))
            }
            else if (data.type === 'response') {
              const handler = this.responseHandlers.get(data.id)
              if (handler) {
                handler(data)
                this.responseHandlers.delete(data.id)
              }
            }
            else if (data.type === 'disconnect') {
              // Client is explicitly disconnecting — remove subdomain immediately
              const sub = data.subdomain || ws.data.subdomain
              if (sub) {
                debugLog('server', `Client explicitly disconnecting: ${sub}`, this.options.verbose)
                this.removeSocket(sub, ws)
                ws.data.subdomain = '' // prevent double-remove in close handler
              }
              ws.close(1000, 'Client disconnected')
            }
            else if (data.type === 'ping') {
              ws.data.lastSeen = Date.now()
              ws.send(MSG_PONG)
            }
          }
          catch (err) {
            debugLog('server', `Error handling message: ${err}`, this.options.verbose, 'error')
          }
        },

        open: (ws) => {
          if (ws.data.kind === 'desk')
            return
          debugLog('server', `WebSocket opened`, this.options.verbose)
          ws.send(MSG_CONNECTED)
        },

        close: (ws) => {
          if (ws.data.kind === 'desk') {
            this.deskRelay.handleClose(ws)
            return
          }
          if (ws.data.subdomain) {
            debugLog('server', `WebSocket closed for subdomain: ${ws.data.subdomain}`, this.options.verbose)
            this.removeSocket(ws.data.subdomain, ws)
          }
        },

        drain: (ws) => {
          debugLog('server', `WebSocket drain for subdomain: ${ws.data?.subdomain}`, this.options.verbose)
        },
      },
    })

    // Reflect OS-assigned ephemeral port when started with `port: 0`.
    if (this.server.port) {
      this.options.port = this.server.port
    }

    // Start idle connection cleanup interval
    this.idleCleanupInterval = setInterval(() => {
      this.cleanupIdleConnections()
      this.cleanupStaleHandlers()
    }, IDLE_CLEANUP_INTERVAL_MS)

    debugLog('server', `Server started on ${this.options.host}:${this.options.port}`, this.options.verbose)
    this.emit('start', { host: this.options.host, port: this.options.port })
  }

  public getPort(): number {
    return this.server?.port ?? this.options.port
  }

  private cleanupIdleConnections(): void {
    const now = Date.now()
    let cleaned = 0
    // Collect sockets to remove first, then mutate — avoids modifying Set during iteration
    const toRemove: Array<[string, ServerWebSocket<WebSocketData>]> = []
    for (const [subdomain, sockets] of this.subdomainSockets) {
      for (const socket of sockets) {
        if (now - socket.data.lastSeen > IDLE_TIMEOUT_MS) {
          toRemove.push([subdomain, socket])
        }
      }
    }
    for (const [subdomain, socket] of toRemove) {
      debugLog('server', `Closing idle connection for ${subdomain} (idle ${Math.round((now - socket.data.lastSeen) / 1000)}s)`, this.options.verbose)
      socket.close(1000, 'Idle timeout')
      this.removeSocket(subdomain, socket)
      cleaned++
    }
    if (cleaned > 0) {
      debugLog('server', `Cleaned up ${cleaned} idle connections (${this.activeConnections} remaining)`, this.options.verbose)
    }
  }

  private cleanupStaleHandlers(): void {
    // Safety net: clean up response handlers whose timeouts may have been GC'd.
    // The responseTimeouts map tracks active timeouts — any handler without a
    // matching timeout entry is orphaned and should be removed.
    let cleaned = 0
    for (const [id] of this.responseHandlers) {
      if (!this.responseTimeouts.has(id)) {
        this.responseHandlers.delete(id)
        cleaned++
      }
    }
    // Also clean up orphaned timeouts (shouldn't happen, but defensive)
    for (const [id, tid] of this.responseTimeouts) {
      if (!this.responseHandlers.has(id)) {
        clearTimeout(tid)
        this.responseTimeouts.delete(id)
      }
    }
    if (cleaned > 0) {
      debugLog('server', `Cleaned up ${cleaned} stale response handlers`, this.options.verbose)
    }
  }

  public stop(): void {
    if (this.idleCleanupInterval) {
      clearInterval(this.idleCleanupInterval)
      this.idleCleanupInterval = null
    }
    if (this.server) {
      this.server.stop()
      this.subdomainSockets.clear()
      this.responseHandlers.clear()
      // Cancel all pending response timeouts
      for (const tid of this.responseTimeouts.values()) {
        clearTimeout(tid)
      }
      this.responseTimeouts.clear()
      this.requestSockets.clear()
      this.activeConnections = 0
      debugLog('server', 'Server stopped', this.options.verbose)
      this.emit('stop')
    }
  }
}

// ============================================
// TunnelClient - Connects to tunnel server
// ============================================

export class TunnelClient extends TypedEventEmitter<TunnelClientEvents> {
  private ws: WebSocket | null = null
  private options: ResolvedTunnelOptions
  private localUrlPrefix: string
  private reconnectAttempts = 0
  private shouldReconnect = true
  private state: ClientState = 'disconnected'
  private pingInterval: ReturnType<typeof setInterval> | null = null
  private resolvedIp: string | null = null
  private resolverCreated = false
  private subdomainRetries = 0

  constructor(options: TunnelOptions = {}) {
    super()
    const host = options.host || 'localhost'
    this.options = {
      port: options.port || 3000,
      host,
      secure: options.secure || false,
      verbose: options.verbose || false,
      localPort: options.localPort || 8000,
      localHost: options.localHost || 'localhost',
      subdomain: options.subdomain || generateSubdomain(),
      timeout: options.timeout || 10000,
      maxReconnectAttempts: options.maxReconnectAttempts || 10,
      apiKey: options.apiKey || '',
      manageHosts: options.manageHosts !== false,
      insecure: options.insecure || false,
      domain: options.domain || (host.startsWith('api.') ? host.slice(4) : host),
    }
    // Cache the local URL prefix to avoid building it on every request
    this.localUrlPrefix = `http://${this.options.localHost}:${this.options.localPort}`
  }

  public getState(): ClientState {
    return this.state
  }

  public async connect(): Promise<void> {
    // Re-enable reconnection in case a previous disconnect() turned it off
    this.shouldReconnect = true

    // Localhost and IP-literal hosts never need resolver fixes or DNS fallback —
    // skipping them avoids pointless probes and surprise sudo prompts locally.
    if (this.options.manageHosts && !isLocalOrIpHost(this.options.host)) {
      // On macOS, fix the system DNS so browsers can also reach the tunnel URL.
      // This must run regardless of canSystemConnect — the tunnel client can bypass DNS
      // with direct IP, but browsers need system DNS to work.
      if (!this.resolverCreated) {
        try {
          this.resolverCreated = await ensureMacOSResolver(this.options.domain, this.options.verbose)
        }
        catch (err) {
          debugLog('client', `macOS resolver setup failed (non-fatal): ${err}`, this.options.verbose, 'warn')
        }
      }

      // If DNS/connectivity to the server doesn't work, resolve the IP directly
      // so we can connect to the IP and bypass broken system DNS (common on macOS with .dev TLD)
      if (!this.resolvedIp) {
        try {
          const reachable = await canSystemConnect(this.options.host, this.options.secure, this.options.port)
          if (!reachable) {
            debugLog('client', `Cannot reach ${this.options.host} via system DNS, resolving IP...`, this.options.verbose)
            this.resolvedIp = await resolveHostname(this.options.host, this.options.verbose)
            if (this.resolvedIp) {
              debugLog('client', `Will connect directly to ${this.resolvedIp} for ${this.options.host}`, this.options.verbose)
            }
          }
        }
        catch (err) {
          debugLog('client', `DNS resolution fallback failed (non-fatal): ${err}`, this.options.verbose, 'warn')
        }
      }
    }

    return new Promise((resolve, reject) => {
      this.state = 'connecting'

      const protocol = this.options.secure ? 'wss' : 'ws'
      const connectHost = this.resolvedIp || this.options.host
      let url = `${protocol}://${connectHost}`

      // Add port if not default
      if ((this.options.secure && this.options.port !== 443)
        || (!this.options.secure && this.options.port !== 80)) {
        url += `:${this.options.port}`
      }

      // Add subdomain as query parameter for initial connection
      url += `?subdomain=${encodeURIComponent(this.options.subdomain)}`

      debugLog('client', `Connecting to WebSocket server at ${url}`, this.options.verbose)

      // When bypassing DNS we connect to a raw IP, so the default TLS check
      // (cert must match the connection host) would reject a valid cert for
      // the domain. Instead of turning verification off, pin SNI + the Host
      // header to the real hostname: the handshake still validates the cert
      // against the domain, just over an IP socket. `insecure` restores the
      // old skip-verification behavior for self-signed / mismatched certs.
      let wsOptions: { headers?: Record<string, string>, tls?: Record<string, unknown> } | undefined
      if (this.resolvedIp) {
        wsOptions = { headers: { Host: this.options.host } }
        wsOptions.tls = this.options.insecure
          ? { rejectUnauthorized: false }
          : { serverName: this.options.host, rejectUnauthorized: true }
      }
      else if (this.options.insecure && this.options.secure) {
        wsOptions = { tls: { rejectUnauthorized: false } }
      }

      this.ws = new WebSocket(url, wsOptions as any)

      let settled = false

      // The timeout covers the full connect flow: socket open AND server
      // registration. Clearing it on 'open' alone would let the promise hang
      // forever if the server never confirms (or rejects) the subdomain.
      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true
          debugLog('client', 'Connection timeout', this.options.verbose)
          this.ws?.close()
          this.state = 'error'
          reject(new Error('Connection timeout - server did not confirm registration'))
        }
      }, this.options.timeout)

      this.ws.addEventListener('open', () => {
        this.state = 'connected'
        this.reconnectAttempts = 0
        debugLog('client', 'Connected to tunnel server', this.options.verbose)

        // Send ready message with subdomain — wait for 'registered' before resolving
        this.ws?.send(JSON.stringify({
          type: 'ready',
          subdomain: this.options.subdomain,
        }))
      })

      this.ws.addEventListener('message', async (event) => {
        try {
          const data = JSON.parse(event.data as string)
          if (this.options.verbose) debugLog('client', `Received message: ${data.type}`, true)

          if (data.type === 'registered') {
            // Server confirmed our subdomain — now we're truly ready
            this.options.subdomain = data.subdomain
            this.subdomainRetries = 0
            debugLog('client', `Registered with subdomain: ${data.subdomain}`, this.options.verbose)

            this.emit('connected', {
              url: `${this.options.secure ? 'https' : 'http'}://${this.options.subdomain}.${this.options.domain}`,
              subdomain: this.options.subdomain,
              tunnelServer: this.options.host,
            })

            this.startPing()

            if (!settled) {
              settled = true
              clearTimeout(timeout)
              resolve()
            }
          }
          else if (data.type === 'subdomain_taken') {
            // Subdomain in use — try an incremented suffix, then fall back to
            // random names, and give up after MAX_SUBDOMAIN_RETRIES so a busy
            // server can't keep us in an endless retry loop.
            this.subdomainRetries++
            if (this.subdomainRetries > MAX_SUBDOMAIN_RETRIES) {
              const error = new Error(`Could not acquire a free subdomain after ${MAX_SUBDOMAIN_RETRIES} attempts`)
              this.emit('error', error)
              if (!settled) {
                settled = true
                clearTimeout(timeout)
                this.state = 'error'
                this.shouldReconnect = false
                this.ws?.close()
                reject(error)
              }
              return
            }

            this.options.subdomain = this.subdomainRetries > 3
              ? generateSubdomain()
              : incrementSubdomain(this.options.subdomain)
            debugLog('client', `Subdomain ${data.subdomain} taken, trying ${this.options.subdomain}`, this.options.verbose)

            this.ws?.send(JSON.stringify({
              type: 'ready',
              subdomain: this.options.subdomain,
            }))
          }
          else if (data.type === 'request') {
            await this.handleRequest(data)
          }
          else if (data.type === 'pong') {
            debugLog('client', 'Received pong', this.options.verbose)
          }
          else if (data.type === 'error') {
            debugLog('client', `Server error: ${data.message}`, this.options.verbose, 'error')
            const error = new Error(data.message)
            this.emit('error', error)
            // A server error before registration (e.g. invalid subdomain) is
            // fatal for this connect attempt — fail fast instead of hanging.
            if (!settled) {
              settled = true
              clearTimeout(timeout)
              this.state = 'error'
              this.shouldReconnect = false
              this.ws?.close()
              reject(error)
            }
          }
        }
        catch (err) {
          debugLog('client', `Error handling message: ${err}`, this.options.verbose, 'error')
        }
      })

      this.ws.addEventListener('close', async () => {
        clearTimeout(timeout)
        this.stopPing()
        this.state = 'disconnected'
        debugLog('client', 'Disconnected from tunnel server', this.options.verbose)
        this.emit('close')

        // Closed before registration completed — fail the connect promise
        // (reconnection below may still recover the tunnel in the background)
        if (!settled) {
          settled = true
          reject(new Error('Connection closed before registration'))
        }

        // Attempt reconnection
        if (this.shouldReconnect && this.reconnectAttempts < this.options.maxReconnectAttempts) {
          this.state = 'reconnecting'
          this.reconnectAttempts++
          const backoff = calculateBackoff(this.reconnectAttempts)
          debugLog('client', `Reconnecting in ${Math.round(backoff / 1000)}s (attempt ${this.reconnectAttempts}/${this.options.maxReconnectAttempts})`, this.options.verbose)
          this.emit('reconnecting', {
            attempt: this.reconnectAttempts,
            delay: backoff,
            maxAttempts: this.options.maxReconnectAttempts,
          })

          await delay(backoff)
          if (this.shouldReconnect) {
            try {
              await this.connect()
            }
            catch (err) {
              debugLog('client', `Reconnection failed: ${err}`, this.options.verbose, 'error')
            }
          }
        }

        this.ws = null
      })

      this.ws.addEventListener('error', (event) => {
        clearTimeout(timeout)
        debugLog('client', `WebSocket error: ${event}`, this.options.verbose, 'error')
        const error = event instanceof Error ? event : new Error('WebSocket connection error')
        this.emit('error', error)
        if (!settled && this.state === 'connecting') {
          settled = true
          this.state = 'error'
          reject(error)
        }
      })
    })
  }

  private startPing() {
    this.stopPing()
    this.pingInterval = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(MSG_PING)
      }
    }, 25000)
  }

  private stopPing() {
    if (this.pingInterval) {
      clearInterval(this.pingInterval)
      this.pingInterval = null
    }
  }

  private async handleRequest(data: TunnelRequest) {
    const localUrl = this.localUrlPrefix + data.path
    const startTime = Date.now()

    if (this.options.verbose) debugLog('client', `Forwarding ${data.method} ${data.path} to: ${localUrl}`, true)

    this.emit('request', {
      method: data.method,
      url: data.path,
      path: data.path,
    })

    try {
      // Server already filters hop-by-hop headers, so pass directly
      const fetchOptions: RequestInit = {
        method: data.method,
        headers: data.headers,
      }

      // Add body for non-GET/HEAD requests
      if (data.method !== 'GET' && data.method !== 'HEAD' && data.body) {
        if (data.isBase64Encoded) {
          fetchOptions.body = Buffer.from(data.body, 'base64')
        }
        else {
          fetchOptions.body = data.body
        }
      }

      const response = await fetch(localUrl, fetchOptions)

      // Text responses travel as-is; everything else (including responses
      // without a content-type) is base64-encoded to stay binary-safe.
      const contentType = response.headers.get('content-type') || ''
      let responseBody: string
      let isBase64Encoded = false

      if (isTextContentType(contentType)) {
        responseBody = await response.text()
      }
      else {
        const buffer = await response.arrayBuffer()
        responseBody = Buffer.from(buffer).toString('base64')
        isBase64Encoded = true
      }

      const duration = Date.now() - startTime
      if (this.options.verbose) debugLog('client', `Response: ${response.status} (${responseBody.length} bytes, ${duration}ms)`, true)

      // Convert headers to plain object, filtering with Set (O(1) lookup)
      const responseHeaders: Record<string, string> = {}
      response.headers.forEach((value, key) => {
        if (!SKIP_RESPONSE_HEADERS.has(key)) {
          responseHeaders[key] = value
        }
      })

      const responseMsg: any = {
        type: 'response',
        id: data.id,
        status: response.status,
        headers: responseHeaders,
        body: responseBody,
      }
      if (isBase64Encoded) responseMsg.isBase64Encoded = true
      this.ws?.send(JSON.stringify(responseMsg))

      this.emit('response', {
        status: response.status,
        size: responseBody.length,
        duration,
      })
    }
    catch (err: any) {
      const duration = Date.now() - startTime
      debugLog('client', `Error forwarding request: ${err.message}`, this.options.verbose, 'error')

      this.ws?.send(JSON.stringify({
        type: 'response',
        id: data.id,
        status: 502,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          error: 'Bad Gateway',
          message: `Could not connect to local server at ${this.options.localHost}:${this.options.localPort}`,
          details: err.message,
        }),
      }))

      this.emit('error', err)
      this.emit('response', {
        status: 502,
        size: 0,
        duration,
      })
    }
  }

  public async disconnect(): Promise<void> {
    this.shouldReconnect = false
    this.stopPing()

    if (this.ws) {
      // Tell the server to remove our subdomain immediately.
      // This is more reliable than relying on WebSocket close frames,
      // because process.exit/SIGKILL can kill the process before the
      // close handshake completes, leaving stale subdomain mappings.
      if (this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify({
            type: 'disconnect',
            subdomain: this.options.subdomain,
          }))
        }
        catch { /* socket may already be closing */ }
      }

      // Wait for the WebSocket close frame to reach the server (max 500ms)
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(resolve, 500)
        this.ws!.addEventListener('close', () => {
          clearTimeout(timeout)
          resolve()
        }, { once: true })
        this.ws!.close()
      })
      this.ws = null
    }

    this.state = 'disconnected'
    this.emit('disconnected')

    // Clean up macOS resolver file
    if (this.resolverCreated) {
      await cleanupMacOSResolver(this.options.domain, this.options.verbose).catch(() => {})
    }
  }

  public isConnected(): boolean {
    return this.state === 'connected' && this.ws?.readyState === WebSocket.OPEN
  }

  public getSubdomain(): string {
    return this.options.subdomain
  }

  public getTunnelUrl(): string {
    return `${this.options.secure ? 'https' : 'http'}://${this.options.subdomain}.${this.options.domain}`
  }
}

// ============================================
// Convenience function for quick usage
// ============================================

/**
 * Start a local tunnel with the given options
 * This is a convenience function for quick usage
 */
export async function startLocalTunnel(options: {
  port: number
  subdomain?: string
  host?: string
  server?: string
  verbose?: boolean
  timeout?: number
  maxReconnectAttempts?: number
  manageHosts?: boolean
  onConnect?: (info: { url: string, subdomain: string }) => void
  onRequest?: (req: { method: string, url: string }) => void
  onResponse?: (res: { status: number, size: number, duration?: number }) => void
  onError?: (error: Error) => void
  onReconnecting?: (info: { attempt: number, delay: number }) => void
}): Promise<TunnelClient> {
  const serverHost = options.server?.replace(/^(wss?|https?):\/\//, '') || 'api.localtunnel.dev'
  const secure = options.server?.startsWith('wss://')
    || options.server?.startsWith('https://')
    || serverHost === 'api.localtunnel.dev'
    || serverHost === 'localtunnel.dev'

  const client = new TunnelClient({
    host: serverHost,
    port: secure ? 443 : 80,
    secure,
    verbose: options.verbose,
    localPort: options.port,
    localHost: options.host || 'localhost',
    subdomain: options.subdomain,
    ...(options.timeout ? { timeout: options.timeout } : {}),
    ...(options.maxReconnectAttempts ? { maxReconnectAttempts: options.maxReconnectAttempts } : {}),
    ...(options.manageHosts !== undefined ? { manageHosts: options.manageHosts } : {}),
  })

  if (options.onConnect) {
    client.on('connected', options.onConnect)
  }

  if (options.onRequest) {
    client.on('request', options.onRequest)
  }

  if (options.onResponse) {
    client.on('response', options.onResponse)
  }

  if (options.onError) {
    client.on('error', options.onError)
  }

  if (options.onReconnecting) {
    client.on('reconnecting', options.onReconnecting)
  }

  await client.connect()

  return client
}
