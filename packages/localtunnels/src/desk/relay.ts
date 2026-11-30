import type { Server, ServerWebSocket } from 'bun'
import { randomUUID } from 'node:crypto'
import { isValidDeskId, normalizeDeskId } from './identity'
import type { DeskAccessMode, DeskWireMessage } from './types'

export interface DeskSocketData {
  role: 'unknown' | 'host' | 'viewer'
  deskId?: string
  sessionId?: string
  name?: string
  os?: string
  accessMode?: DeskAccessMode
}

interface ActiveHost {
  deskId: string
  name: string
  os: string
  accessMode: DeskAccessMode
  ws: ServerWebSocket<DeskSocketData>
  connectedAt: number
}

interface PendingRequest {
  requestId: string
  host: ActiveHost
  viewer: ServerWebSocket<DeskSocketData>
}

interface ActiveSession {
  sessionId: string
  host: ServerWebSocket<DeskSocketData>
  viewer: ServerWebSocket<DeskSocketData>
  hostDeskId: string
  createdAt: number
}

export interface DeskRelayOptions {
  port?: number
  host?: string
}

/**
 * WebSocket signaling and frame/input relay for AnyDesk-style Remote Desk
 * sessions. Can run standalone (`lt desk:relay`) or be mounted inside
 * `TunnelServer` on `/desk/ws`.
 *
 * The relay stores no screen data or credentials: hosts register their 9-digit
 * Desk ID, viewers send a connection request, hosts approve or reject, and
 * once accepted the relay forwards frames, input events, clipboard updates and
 * file chunks between the two endpoints.
 */
export class DeskRelay {
  private server: Server<DeskSocketData> | null = null
  private readonly bindPort: number
  private readonly bindHost: string
  private readonly hosts = new Map<string, ActiveHost>()
  private readonly pending = new Map<string, PendingRequest>()
  private readonly sessions = new Map<string, ActiveSession>()

  constructor(options: DeskRelayOptions = {}) {
    this.bindPort = options.port ?? 0
    this.bindHost = options.host ?? '127.0.0.1'
  }

  get port(): number {
    return this.server?.port ?? this.bindPort
  }

  get onlineHosts(): Array<{ deskId: string, name: string, os: string, accessMode: DeskAccessMode }> {
    return [...this.hosts.values()].map(h => ({
      deskId: h.deskId,
      name: h.name,
      os: h.os,
      accessMode: h.accessMode,
    }))
  }

  get activeSessionCount(): number {
    return this.sessions.size
  }

  start(): void {
    if (this.server)
      return

    this.server = Bun.serve<DeskSocketData>({
      port: this.bindPort,
      hostname: this.bindHost,
      fetch: (req, server) => {
        const url = new URL(req.url)
        if (url.pathname === '/health' || url.pathname === '/_health')
          return new Response('OK', { status: 200 })
        if (url.pathname === '/status') {
          return Response.json({
            status: 'ok',
            hostsOnline: this.hosts.size,
            activeSessions: this.sessions.size,
          })
        }
        if (req.headers.get('upgrade') === 'websocket') {
          const ok = server.upgrade(req, { data: { role: 'unknown' } })
          return ok ? undefined : new Response('WebSocket upgrade failed', { status: 400 })
        }
        return new Response('localtunnels desk relay', { status: 200 })
      },
      websocket: {
        maxPayloadLength: 32 * 1024 * 1024,
        idleTimeout: 60,
        message: (ws, raw) => this.handleMessage(ws, String(raw)),
        close: ws => this.handleClose(ws),
      },
    })
  }

  stop(): void {
    if (!this.server)
      return
    this.server.stop(true)
    this.server = null
    this.hosts.clear()
    this.pending.clear()
    this.sessions.clear()
  }

  /** Handle an incoming DeskWireMessage on any upgraded WebSocket (also usable by TunnelServer). */
  handleMessage(ws: ServerWebSocket<DeskSocketData>, raw: string): void {
    let msg: DeskWireMessage
    try {
      msg = JSON.parse(raw) as DeskWireMessage
    }
    catch {
      this.send(ws, { type: 'error', message: 'Invalid JSON frame' })
      return
    }

    switch (msg.type) {
      case 'ping':
        this.send(ws, { type: 'pong', ts: msg.ts })
        return

      case 'register-host': {
        const deskId = normalizeDeskId(msg.deskId)
        if (!isValidDeskId(deskId)) {
          this.send(ws, { type: 'error', message: 'Invalid 9-digit Desk ID' })
          return
        }
        ws.data.role = 'host'
        ws.data.deskId = deskId
        ws.data.name = msg.name || 'Remote Mac'
        ws.data.os = msg.os || 'macOS'
        ws.data.accessMode = msg.accessMode || 'prompt'
        this.hosts.set(deskId, {
          deskId,
          name: ws.data.name,
          os: ws.data.os,
          accessMode: ws.data.accessMode,
          ws,
          connectedAt: Date.now(),
        })
        this.send(ws, { type: 'host-registered', deskId })
        return
      }

      case 'connect-request': {
        const targetDeskId = normalizeDeskId(msg.targetDeskId)
        const host = this.hosts.get(targetDeskId)
        if (!host) {
          this.send(ws, {
            type: 'connect-response',
            requestId: msg.requestId,
            accepted: false,
            reason: `Desk ${targetDeskId} is offline or not sharing`,
          })
          return
        }
        if (host.accessMode === 'off') {
          this.send(ws, {
            type: 'connect-response',
            requestId: msg.requestId,
            accepted: false,
            reason: 'Remote desk has incoming connections disabled',
          })
          return
        }
        ws.data.role = 'viewer'
        const requestId = msg.requestId || randomUUID()
        this.pending.set(requestId, { requestId, host, viewer: ws })
        this.send(host.ws, {
          type: 'incoming-request',
          requestId,
          peerId: msg.peerId,
          peerName: msg.peerName,
          peerOs: msg.peerOs,
          pin: msg.pin,
          requestedPermissions: msg.requestedPermissions,
        })
        return
      }

      case 'connect-response': {
        const req = this.pending.get(msg.requestId)
        if (!req)
          return
        this.pending.delete(msg.requestId)

        if (!msg.accepted) {
          this.send(req.viewer, {
            type: 'connect-response',
            requestId: msg.requestId,
            accepted: false,
            reason: msg.reason || 'Connection declined by remote host',
          })
          return
        }

        const sessionId = msg.requestId
        const session: ActiveSession = {
          sessionId,
          host: req.host.ws,
          viewer: req.viewer,
          hostDeskId: req.host.deskId,
          createdAt: Date.now(),
        }
        this.sessions.set(sessionId, session)
        req.host.ws.data.sessionId = sessionId
        req.viewer.data.sessionId = sessionId

        this.send(req.viewer, {
          type: 'connect-response',
          requestId: sessionId,
          accepted: true,
          grantedPermissions: msg.grantedPermissions,
          hostName: msg.hostName ?? req.host.name,
          hostOs: msg.hostOs ?? req.host.os,
        })
        return
      }

      case 'frame':
      case 'input':
      case 'clipboard':
      case 'file-offer':
      case 'file-data':
      case 'file-ack':
      case 'quality': {
        const session = this.sessions.get(msg.sessionId)
        if (!session)
          return
        const peer = ws === session.host ? session.viewer : session.host
        this.send(peer, msg)
        return
      }

      case 'disconnect': {
        const sessionId = msg.sessionId ?? ws.data.sessionId
        if (!sessionId)
          return
        const session = this.sessions.get(sessionId)
        if (!session)
          return
        this.sessions.delete(sessionId)
        const peer = ws === session.host ? session.viewer : session.host
        this.send(peer, { type: 'disconnect', sessionId, reason: msg.reason ?? 'Peer disconnected' })
        return
      }

      default:
        return
    }
  }

  handleClose(ws: ServerWebSocket<DeskSocketData>): void {
    if (ws.data.role === 'host' && ws.data.deskId) {
      const current = this.hosts.get(ws.data.deskId)
      if (current?.ws === ws)
        this.hosts.delete(ws.data.deskId)
    }

    for (const [id, req] of this.pending) {
      if (req.host.ws === ws || req.viewer === ws) {
        this.pending.delete(id)
        if (req.host.ws === ws) {
          this.send(req.viewer, {
            type: 'connect-response',
            requestId: id,
            accepted: false,
            reason: 'Remote desk went offline',
          })
        }
      }
    }

    for (const [id, session] of this.sessions) {
      if (session.host === ws || session.viewer === ws) {
        this.sessions.delete(id)
        const peer = session.host === ws ? session.viewer : session.host
        this.send(peer, { type: 'disconnect', sessionId: id, reason: 'Peer disconnected' })
      }
    }
  }

  private send(ws: ServerWebSocket<DeskSocketData>, msg: DeskWireMessage): void {
    try {
      ws.send(JSON.stringify(msg))
    }
    catch {
      // Socket already closed.
    }
  }
}
