/**
 * Local Tunnels manager for the desktop app (ngrok-style port exposure).
 *
 * Runs real `TunnelClient` instances inside the loopback agent so the UI can
 * start/stop multiple local HTTP tunnels, inspect live requests & responses,
 * replay any captured request, and generate QR codes for testing on phones.
 */
import { randomUUID } from 'node:crypto'
import { renderSVG } from 'uqr'
import { generateSubdomain, isValidPort, isValidSubdomain, TunnelClient } from 'localtunnels'

export interface ManagedTunnelRequest {
  id: number
  method: string
  path: string
  status: number
  size: number
  durationMs: number
  timestamp: string
}

export interface ManagedTunnelSummary {
  id: string
  subdomain: string
  url: string
  localHost: string
  localPort: number
  server: string
  secure: boolean
  state: string
  startedAt: number
  requestCount: number
  lastError: string | null
  qrSvg: string
}

interface ActiveTunnel {
  id: string
  client: TunnelClient
  subdomain: string
  url: string
  localHost: string
  localPort: number
  server: string
  secure: boolean
  startedAt: number
  lastError: string | null
  reqCounter: number
  pendingMethod: string
  pendingPath: string
  requests: ManagedTunnelRequest[]
}

const MAX_REQUESTS_PER_TUNNEL = 200
const DEFAULT_TUNNEL_SERVER = process.env.TUNNEL_SERVER || 'api.localtunnel.dev'

export class TunnelManager {
  private readonly tunnels = new Map<string, ActiveTunnel>()

  list(): ManagedTunnelSummary[] {
    return [...this.tunnels.values()].map(entry => this.summarize(entry))
  }

  getRequests(id: string): ManagedTunnelRequest[] {
    return [...(this.tunnels.get(id)?.requests ?? [])]
  }

  clearRequests(id: string): boolean {
    const entry = this.tunnels.get(id)
    if (!entry)
      return false
    entry.requests = []
    return true
  }

  async start(input: {
    localPort?: number | string
    localHost?: string
    subdomain?: string
    server?: string
    secure?: boolean
  }): Promise<{ success: true, tunnel: ManagedTunnelSummary } | { success: false, error: string }> {
    const localPort = typeof input.localPort === 'string' ? Number.parseInt(input.localPort, 10) : Number(input.localPort ?? 3000)
    if (!isValidPort(localPort))
      return { success: false, error: `Invalid local port: ${String(input.localPort)}` }

    const localHost = (input.localHost || 'localhost').trim() || 'localhost'
    const rawSubdomain = (input.subdomain || '').trim().toLowerCase()
    if (rawSubdomain && !isValidSubdomain(rawSubdomain))
      return { success: false, error: 'Subdomain must be lowercase letters, numbers, and hyphens only' }

    const rawServer = (input.server || DEFAULT_TUNNEL_SERVER).trim() || DEFAULT_TUNNEL_SERVER
    const serverHost = rawServer.replace(/^(wss?|https?):\/\//, '').replace(/\/.*$/, '')
    const [hostOnly, explicitPort] = serverHost.split(':')
    const secure = input.secure ?? (
      rawServer.startsWith('wss://')
      || rawServer.startsWith('https://')
      || hostOnly === 'api.localtunnel.dev'
      || hostOnly === 'localtunnel.dev'
    )
    const serverPort = explicitPort ? Number.parseInt(explicitPort, 10) : (secure ? 443 : 80)
    const subdomain = rawSubdomain || generateSubdomain()

    const client = new TunnelClient({
      host: hostOnly,
      port: serverPort,
      secure,
      localHost,
      localPort,
      subdomain,
      manageHosts: false,
    })

    const id = randomUUID()
    const record: ActiveTunnel = {
      id,
      client,
      subdomain,
      url: '',
      localHost,
      localPort,
      server: serverHost,
      secure,
      startedAt: Date.now(),
      lastError: null,
      reqCounter: 0,
      pendingMethod: 'GET',
      pendingPath: '/',
      requests: [],
    }

    client.on('request', (req) => {
      record.pendingMethod = req.method
      record.pendingPath = req.path || req.url || '/'
    })

    client.on('response', (res) => {
      const now = new Date()
      const ts = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`
      record.requests.unshift({
        id: ++record.reqCounter,
        method: record.pendingMethod,
        path: record.pendingPath,
        status: res.status,
        size: res.size,
        durationMs: res.duration ?? 0,
        timestamp: ts,
      })
      if (record.requests.length > MAX_REQUESTS_PER_TUNNEL)
        record.requests.length = MAX_REQUESTS_PER_TUNNEL
    })

    client.on('error', (err) => {
      record.lastError = err.message
    })

    try {
      await client.connect()
      record.subdomain = client.getSubdomain()
      record.url = client.getTunnelUrl()
      this.tunnels.set(id, record)
      return { success: true, tunnel: this.summarize(record) }
    }
    catch (err: any) {
      try { await client.disconnect() }
      catch {}
      return { success: false, error: err?.message || 'Could not connect to tunnel server' }
    }
  }

  async stop(id: string): Promise<{ success: boolean, error?: string }> {
    const record = this.tunnels.get(id)
    if (!record)
      return { success: false, error: 'Tunnel not found' }
    this.tunnels.delete(id)
    try {
      await record.client.disconnect()
    }
    catch {}
    return { success: true }
  }

  async replay(id: string, requestId: number): Promise<{ success: boolean, status?: number, error?: string }> {
    const record = this.tunnels.get(id)
    if (!record)
      return { success: false, error: 'Tunnel not found' }
    const req = record.requests.find(r => r.id === requestId)
    if (!req)
      return { success: false, error: 'Request not found' }
    try {
      const target = `http://${record.localHost}:${record.localPort}${req.path.startsWith('/') ? req.path : `/${req.path}`}`
      const started = Date.now()
      const res = await fetch(target, { method: req.method })
      const buf = await res.arrayBuffer()
      const now = new Date()
      const ts = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`
      record.requests.unshift({
        id: ++record.reqCounter,
        method: req.method,
        path: req.path,
        status: res.status,
        size: buf.byteLength,
        durationMs: Date.now() - started,
        timestamp: ts,
      })
      if (record.requests.length > MAX_REQUESTS_PER_TUNNEL)
        record.requests.length = MAX_REQUESTS_PER_TUNNEL
      return { success: true, status: res.status }
    }
    catch (err: any) {
      return { success: false, error: err?.message || 'Replay failed' }
    }
  }

  stopAll(): void {
    for (const [, record] of this.tunnels) {
      void record.client.disconnect().catch(() => {})
    }
    this.tunnels.clear()
  }

  private summarize(entry: ActiveTunnel): ManagedTunnelSummary {
    return {
      id: entry.id,
      subdomain: entry.subdomain,
      url: entry.url,
      localHost: entry.localHost,
      localPort: entry.localPort,
      server: entry.server,
      secure: entry.secure,
      state: entry.client.getState(),
      startedAt: entry.startedAt,
      requestCount: entry.requests.length,
      lastError: entry.lastError,
      qrSvg: entry.url ? renderSVG(entry.url, { border: 1 }) : '',
    }
  }
}
