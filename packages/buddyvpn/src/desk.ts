/**
 * Remote Desk manager for the desktop app (AnyDesk competitor).
 *
 * Owns this Mac's 9-digit Desk ID, unattended-access PIN (scrypt-hashed),
 * address book & recent sessions, incoming session approval, live macOS screen
 * streaming + CoreGraphics input injection on the host side, and outgoing
 * viewer sessions over the localtunnels DeskRelay WebSocket protocol.
 */
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'
import type {
  DeskAccessMode,
  DeskAddressEntry,
  DeskFrame,
  DeskIncomingRequest,
  DeskInputEvent,
  DeskPermissions,
  DeskQuality,
  DeskSessionState,
  DeskWireMessage,
} from 'localtunnels/desk'
import {
  captureDisplayFrame,
  checkMacOSPermissions,
  DEFAULT_DESK_PERMISSIONS,
  deriveDeskId,
  DeskRelay,
  formatDeskId,
  generateDeskId,
  hashPin,
  injectInputEvent,
  isValidDeskId,
  normalizeDeskId,
  openPermissionSettings,
  readSystemClipboard,
  verifyPin,
  writeSystemClipboard,
} from 'localtunnels/desk'
import { appSupportDir } from './vpn/control'
import { readIdentity } from './vpn/core'

export interface DeskConfig {
  deskId: string
  alias: string
  relayUrl: string
  accessMode: DeskAccessMode
  unattendedPinHash: string | null
  defaultPermissions: DeskPermissions
  quality: DeskQuality
}

export interface DeskRecentSession {
  id: string
  alias: string
  os: string
  connectedAt: string
  durationSeconds: number
}

export interface DeskSessionInfo {
  sessionId: string | null
  state: DeskSessionState
  direction: 'outgoing' | 'incoming' | null
  remoteDeskId: string | null
  remoteName: string | null
  remoteOs: string | null
  permissions: DeskPermissions
  quality: DeskQuality
  startedAt: number | null
  fps: number
  latencyMs: number | null
  frameWidth: number
  frameHeight: number
  frameSeq: number
  error: string | null
}

export interface DeskStateSnapshot {
  deskId: string
  formattedDeskId: string
  alias: string
  os: string
  relayUrl: string
  localRelayUrl: string
  hosting: boolean
  accessMode: DeskAccessMode
  hasUnattendedPin: boolean
  defaultPermissions: DeskPermissions
  quality: DeskQuality
  systemPermissions: ReturnType<typeof checkMacOSPermissions>
  incomingRequest: DeskIncomingRequest | null
  session: DeskSessionInfo
  addressBook: DeskAddressEntry[]
  recentSessions: DeskRecentSession[]
  transfers: Array<{ id: string, filename: string, direction: 'sent' | 'received', ok: boolean, path?: string, at: string }>
}

function deskConfigPath(): string {
  return path.join(appSupportDir(), 'desk-config.json')
}

function addressBookPath(): string {
  return path.join(appSupportDir(), 'address-book.json')
}

function recentSessionsPath(): string {
  return path.join(appSupportDir(), 'desk-recent.json')
}

function defaultDeskId(): string {
  const identity = readIdentity()
  if (identity?.publicKey)
    return deriveDeskId(identity.publicKey)
  return generateDeskId()
}

function osLabel(): string {
  if (process.platform === 'darwin')
    return `macOS ${os.release()}`
  if (process.platform === 'win32')
    return 'Windows'
  return 'Linux'
}

export class DeskManager {
  private config: DeskConfig
  private addressBook: DeskAddressEntry[] = []
  private recentSessions: DeskRecentSession[] = []
  private readonly transfers: DeskStateSnapshot['transfers'] = []

  // Embedded local relay so two local/VPN/LAN instances can connect immediately
  // even when no external cloud relay URL is configured.
  private readonly localRelay: DeskRelay = new DeskRelay({ host: '127.0.0.1', port: 0 })
  private hostWs: WebSocket | null = null
  private viewerWs: WebSocket | null = null
  private hosting = false
  private captureTimer: ReturnType<typeof setInterval> | null = null
  private captureInFlight = false
  private hostSessionId: string | null = null
  private hostSessionPermissions: DeskPermissions = { ...DEFAULT_DESK_PERMISSIONS }
  private hostFrameSeq = 0
  private hostScreenSize = { width: 1440, height: 900 }
  private incomingRequest: DeskIncomingRequest | null = null
  private latestFrame: DeskFrame | null = null
  private frameTimes: number[] = []
  private pingSentAt = 0

  private session: DeskSessionInfo = {
    sessionId: null,
    state: 'idle',
    direction: null,
    remoteDeskId: null,
    remoteName: null,
    remoteOs: null,
    permissions: { ...DEFAULT_DESK_PERMISSIONS },
    quality: 'balanced',
    startedAt: null,
    fps: 0,
    latencyMs: null,
    frameWidth: 0,
    frameHeight: 0,
    frameSeq: 0,
    error: null,
  }

  constructor() {
    this.localRelay.start()
    this.config = this.loadConfig()
    this.addressBook = this.loadAddressBook()
    this.recentSessions = this.loadRecentSessions()
  }

  get localRelayUrl(): string {
    return `ws://127.0.0.1:${this.localRelay.port}`
  }

  private effectiveRelayUrl(explicit?: string): string {
    const candidate = (explicit ?? this.config.relayUrl ?? '').trim()
    return candidate || this.localRelayUrl
  }

  snapshot(): DeskStateSnapshot {
    return {
      deskId: this.config.deskId,
      formattedDeskId: formatDeskId(this.config.deskId),
      alias: this.config.alias,
      os: osLabel(),
      relayUrl: this.config.relayUrl,
      localRelayUrl: this.localRelayUrl,
      hosting: this.hosting,
      accessMode: this.config.accessMode,
      hasUnattendedPin: Boolean(this.config.unattendedPinHash),
      defaultPermissions: { ...this.config.defaultPermissions },
      quality: this.config.quality,
      systemPermissions: checkMacOSPermissions(),
      incomingRequest: this.incomingRequest,
      session: { ...this.session, permissions: { ...this.session.permissions } },
      addressBook: [...this.addressBook],
      recentSessions: [...this.recentSessions],
      transfers: [...this.transfers],
    }
  }

  getLatestFrame(): DeskFrame | null {
    return this.latestFrame
  }

  updateConfig(patch: Partial<{
    alias: string
    relayUrl: string
    accessMode: DeskAccessMode
    quality: DeskQuality
    defaultPermissions: Partial<DeskPermissions>
  }>): DeskStateSnapshot {
    if (typeof patch.alias === 'string' && patch.alias.trim())
      this.config.alias = patch.alias.trim().slice(0, 64)
    if (typeof patch.relayUrl === 'string')
      this.config.relayUrl = patch.relayUrl.trim()
    if (patch.accessMode && ['prompt', 'unattended', 'off'].includes(patch.accessMode))
      this.config.accessMode = patch.accessMode
    if (patch.quality && ['low', 'balanced', 'high', 'lossless'].includes(patch.quality)) {
      this.config.quality = patch.quality
      this.session.quality = patch.quality
    }
    if (patch.defaultPermissions && typeof patch.defaultPermissions === 'object') {
      this.config.defaultPermissions = {
        ...this.config.defaultPermissions,
        ...(typeof patch.defaultPermissions.control === 'boolean' ? { control: patch.defaultPermissions.control } : {}),
        ...(typeof patch.defaultPermissions.clipboard === 'boolean' ? { clipboard: patch.defaultPermissions.clipboard } : {}),
        ...(typeof patch.defaultPermissions.fileTransfer === 'boolean' ? { fileTransfer: patch.defaultPermissions.fileTransfer } : {}),
        ...(typeof patch.defaultPermissions.audio === 'boolean' ? { audio: patch.defaultPermissions.audio } : {}),
      }
    }
    this.saveConfig()
    if (this.hosting)
      void this.startHosting()
    return this.snapshot()
  }

  setUnattendedPin(pin: string | null): DeskStateSnapshot {
    if (!pin || !pin.trim()) {
      this.config.unattendedPinHash = null
      if (this.config.accessMode === 'unattended')
        this.config.accessMode = 'prompt'
    }
    else {
      this.config.unattendedPinHash = hashPin(pin.trim())
      if (this.config.accessMode !== 'off')
        this.config.accessMode = 'unattended'
    }
    this.saveConfig()
    return this.snapshot()
  }

  async startHosting(): Promise<{ success: boolean, error?: string, desk: DeskStateSnapshot }> {
    this.stopHosting()
    const url = this.effectiveRelayUrl()

    return new Promise((resolve) => {
      let settled = false
      const ws = new WebSocket(url)
      this.hostWs = ws

      const timeout = setTimeout(() => {
        if (settled) return
        settled = true
        this.stopHosting()
        resolve({ success: false, error: `Could not reach Desk relay at ${url}`, desk: this.snapshot() })
      }, 6000)

      ws.addEventListener('open', () => {
        this.sendWs(ws, {
          type: 'register-host',
          deskId: this.config.deskId,
          name: this.config.alias,
          os: osLabel(),
          accessMode: this.config.accessMode,
        })
      })

      ws.addEventListener('message', (event) => {
        let msg: DeskWireMessage
        try {
          msg = JSON.parse(String(event.data)) as DeskWireMessage
        }
        catch {
          return
        }

        if (msg.type === 'host-registered') {
          this.hosting = true
          if (!settled) {
            settled = true
            clearTimeout(timeout)
            resolve({ success: true, desk: this.snapshot() })
          }
          return
        }

        if (msg.type === 'incoming-request') {
          this.handleIncomingRequest(msg)
          return
        }

        if (msg.type === 'input' && this.hostSessionId === msg.sessionId) {
          if (this.hostSessionPermissions.control)
            void injectInputEvent(msg.event, this.hostScreenSize)
          return
        }

        if (msg.type === 'clipboard' && this.hostSessionId === msg.sessionId) {
          if (this.hostSessionPermissions.clipboard && typeof msg.text === 'string')
            writeSystemClipboard(msg.text)
          return
        }

        if (msg.type === 'quality' && this.hostSessionId === msg.sessionId) {
          this.config.quality = msg.quality
          return
        }

        if (msg.type === 'file-data' && this.hostSessionId === msg.sessionId) {
          this.receiveFile(msg)
          return
        }

        if (msg.type === 'disconnect') {
          this.stopHostStream()
        }
      })

      ws.addEventListener('error', () => {
        if (!settled) {
          settled = true
          clearTimeout(timeout)
          this.stopHosting()
          resolve({ success: false, error: `Relay connection error (${url})`, desk: this.snapshot() })
        }
      })

      ws.addEventListener('close', () => {
        this.hosting = false
        this.stopHostStream()
      })
    })
  }

  stopHosting(): DeskStateSnapshot {
    this.stopHostStream()
    this.hosting = false
    this.incomingRequest = null
    if (this.hostWs) {
      try { this.hostWs.close() }
      catch {}
      this.hostWs = null
    }
    return this.snapshot()
  }

  private handleIncomingRequest(msg: Extract<DeskWireMessage, { type: 'incoming-request' }>): void {
    if (this.config.accessMode === 'off') {
      if (this.hostWs) {
        this.sendWs(this.hostWs, {
          type: 'connect-response',
          requestId: msg.requestId,
          accepted: false,
          reason: 'Incoming connections are disabled',
        })
      }
      return
    }

    // Auto-accept when unattended access is enabled and PIN checks out.
    if (this.config.accessMode === 'unattended' && this.config.unattendedPinHash && msg.pin && verifyPin(msg.pin, this.config.unattendedPinHash)) {
      this.acceptIncoming(msg.requestId, {
        control: msg.requestedPermissions.control && this.config.defaultPermissions.control,
        clipboard: msg.requestedPermissions.clipboard && this.config.defaultPermissions.clipboard,
        fileTransfer: msg.requestedPermissions.fileTransfer && this.config.defaultPermissions.fileTransfer,
        audio: false,
      }, msg.peerId, msg.peerName, msg.peerOs)
      return
    }

    this.incomingRequest = {
      requestId: msg.requestId,
      peerId: msg.peerId,
      peerName: msg.peerName,
      peerOs: msg.peerOs,
      requestedPermissions: msg.requestedPermissions,
      createdAt: Date.now(),
    }
  }

  respondToIncoming(input: {
    requestId: string
    accept: boolean
    viewOnly?: boolean
    permissions?: Partial<DeskPermissions>
  }): DeskStateSnapshot {
    const req = this.incomingRequest
    if (!req || req.requestId !== input.requestId)
      return this.snapshot()
    this.incomingRequest = null

    if (!input.accept) {
      if (this.hostWs) {
        this.sendWs(this.hostWs, {
          type: 'connect-response',
          requestId: req.requestId,
          accepted: false,
          reason: 'Declined by user',
        })
      }
      return this.snapshot()
    }

    const granted: DeskPermissions = {
      control: input.viewOnly ? false : (input.permissions?.control ?? req.requestedPermissions.control),
      clipboard: input.permissions?.clipboard ?? req.requestedPermissions.clipboard,
      fileTransfer: input.permissions?.fileTransfer ?? req.requestedPermissions.fileTransfer,
      audio: false,
    }
    this.acceptIncoming(req.requestId, granted, req.peerId, req.peerName, req.peerOs)
    return this.snapshot()
  }

  private acceptIncoming(
    requestId: string,
    granted: DeskPermissions,
    peerId: string,
    peerName: string,
    peerOs: string,
  ): void {
    if (!this.hostWs)
      return
    this.hostSessionId = requestId
    this.hostSessionPermissions = granted
    this.hostFrameSeq = 0

    this.sendWs(this.hostWs, {
      type: 'connect-response',
      requestId,
      accepted: true,
      grantedPermissions: granted,
      hostName: this.config.alias,
      hostOs: osLabel(),
    })

    // Only update top-level session info if we aren't simultaneously viewing another desk.
    if (this.session.state === 'idle') {
      this.session = {
        sessionId: requestId,
        state: granted.control ? 'connected' : 'view-only',
        direction: 'incoming',
        remoteDeskId: peerId,
        remoteName: peerName,
        remoteOs: peerOs,
        permissions: granted,
        quality: this.config.quality,
        startedAt: Date.now(),
        fps: 0,
        latencyMs: null,
        frameWidth: this.hostScreenSize.width,
        frameHeight: this.hostScreenSize.height,
        frameSeq: 0,
        error: null,
      }
    }

    this.startHostStream()
  }

  private startHostStream(): void {
    this.stopHostStreamTimerOnly()
    const intervalMs = this.config.quality === 'low' ? 400 : this.config.quality === 'high' ? 180 : 250

    const captureOnce = async () => {
      if (!this.hostWs || !this.hostSessionId || this.captureInFlight)
        return
      this.captureInFlight = true
      try {
        const frame = await captureDisplayFrame({ quality: this.config.quality })
        if (!frame || !this.hostWs || !this.hostSessionId)
          return
        this.hostScreenSize = { width: frame.width, height: frame.height }
        this.hostFrameSeq += 1
        this.sendWs(this.hostWs, {
          type: 'frame',
          sessionId: this.hostSessionId,
          seq: this.hostFrameSeq,
          timestamp: Date.now(),
          width: frame.width,
          height: frame.height,
          mime: frame.mime,
          dataUrl: frame.dataUrl,
        })
      }
      finally {
        this.captureInFlight = false
      }
    }

    void captureOnce()
    this.captureTimer = setInterval(() => { void captureOnce() }, intervalMs)
  }

  private stopHostStreamTimerOnly(): void {
    if (this.captureTimer) {
      clearInterval(this.captureTimer)
      this.captureTimer = null
    }
  }

  private stopHostStream(): void {
    this.stopHostStreamTimerOnly()
    if (this.hostSessionId && this.session.direction === 'incoming') {
      this.resetSession()
    }
    this.hostSessionId = null
  }

  async connect(input: {
    targetDeskId: string
    pin?: string
    relayUrl?: string
    viewOnly?: boolean
  }): Promise<{ success: boolean, error?: string, desk: DeskStateSnapshot }> {
    const normalized = normalizeDeskId(input.targetDeskId)
    if (!isValidDeskId(normalized))
      return { success: false, error: 'Enter a valid 9-digit Desk ID (e.g. 482 910 374)', desk: this.snapshot() }

    this.disconnectSession()
    const url = this.effectiveRelayUrl(input.relayUrl)
    const requestId = randomUUID()
    const requestedPermissions: DeskPermissions = {
      control: !input.viewOnly,
      clipboard: true,
      fileTransfer: true,
      audio: false,
    }

    this.session = {
      sessionId: requestId,
      state: 'connecting',
      direction: 'outgoing',
      remoteDeskId: normalized,
      remoteName: this.addressBook.find(e => normalizeDeskId(e.id) === normalized)?.alias ?? formatDeskId(normalized),
      remoteOs: null,
      permissions: requestedPermissions,
      quality: this.config.quality,
      startedAt: null,
      fps: 0,
      latencyMs: null,
      frameWidth: 0,
      frameHeight: 0,
      frameSeq: 0,
      error: null,
    }

    return new Promise((resolve) => {
      let settled = false
      const ws = new WebSocket(url)
      this.viewerWs = ws

      const timeout = setTimeout(() => {
        if (settled) return
        settled = true
        this.session.state = 'error'
        this.session.error = 'Timed out waiting for remote desk'
        resolve({ success: false, error: this.session.error, desk: this.snapshot() })
      }, 25_000)

      ws.addEventListener('open', () => {
        this.session.state = 'awaiting-approval'
        this.pingSentAt = Date.now()
        this.sendWs(ws, { type: 'ping', ts: this.pingSentAt })
        this.sendWs(ws, {
          type: 'connect-request',
          requestId,
          targetDeskId: normalized,
          peerId: this.config.deskId,
          peerName: this.config.alias,
          peerOs: osLabel(),
          pin: input.pin,
          requestedPermissions,
        })
        // Resolve immediately so the UI shows "Waiting for approval…" rather than blocking HTTP!
        if (!settled) {
          settled = true
          clearTimeout(timeout)
          resolve({ success: true, desk: this.snapshot() })
        }
      })

      ws.addEventListener('message', (event) => {
        let msg: DeskWireMessage
        try {
          msg = JSON.parse(String(event.data)) as DeskWireMessage
        }
        catch {
          return
        }

        if (msg.type === 'pong') {
          this.session.latencyMs = Math.max(1, Date.now() - msg.ts)
          return
        }

        if (msg.type === 'connect-response' && msg.requestId === requestId) {
          if (!msg.accepted) {
            this.session.state = 'error'
            this.session.error = msg.reason || 'Connection declined'
            return
          }
          const perms = msg.grantedPermissions ?? requestedPermissions
          this.session.state = perms.control ? 'connected' : 'view-only'
          this.session.permissions = perms
          this.session.remoteName = msg.hostName ?? this.session.remoteName
          this.session.remoteOs = msg.hostOs ?? 'macOS'
          this.session.startedAt = Date.now()
          this.session.error = null
          this.recordRecent({
            id: normalized,
            alias: this.session.remoteName || formatDeskId(normalized),
            os: this.session.remoteOs,
            connectedAt: new Date().toISOString(),
            durationSeconds: 0,
          })
          return
        }

        if (msg.type === 'frame' && msg.sessionId === this.session.sessionId) {
          const now = Date.now()
          this.frameTimes.push(now)
          this.frameTimes = this.frameTimes.filter(t => now - t <= 3000)
          this.session.fps = Math.round((this.frameTimes.length / 3) * 10) / 10
          this.session.frameWidth = msg.width
          this.session.frameHeight = msg.height
          this.session.frameSeq = msg.seq
          this.latestFrame = {
            seq: msg.seq,
            timestamp: msg.timestamp,
            width: msg.width,
            height: msg.height,
            mime: msg.mime,
            dataUrl: msg.dataUrl,
            bytes: msg.dataUrl.length,
          }
          return
        }

        if (msg.type === 'clipboard' && msg.sessionId === this.session.sessionId) {
          if (this.session.permissions.clipboard && typeof msg.text === 'string')
            writeSystemClipboard(msg.text)
          return
        }

        if (msg.type === 'file-ack' && msg.sessionId === this.session.sessionId) {
          const item = this.transfers.find(t => t.id === msg.transferId)
          if (item) {
            item.ok = msg.ok
            item.path = msg.savedPath
          }
          return
        }

        if (msg.type === 'disconnect') {
          this.disconnectSession(msg.reason)
        }
      })

      ws.addEventListener('error', () => {
        this.session.state = 'error'
        this.session.error = `Could not reach relay at ${url}`
        if (!settled) {
          settled = true
          clearTimeout(timeout)
          resolve({ success: false, error: this.session.error, desk: this.snapshot() })
        }
      })

      ws.addEventListener('close', () => {
        if (this.session.direction === 'outgoing' && this.session.state !== 'error')
          this.resetSession()
      })
    })
  }

  disconnectSession(reason?: string): DeskStateSnapshot {
    const activeId = this.session.sessionId
    if (this.viewerWs) {
      if (activeId)
        this.sendWs(this.viewerWs, { type: 'disconnect', sessionId: activeId, reason })
      try { this.viewerWs.close() }
      catch {}
      this.viewerWs = null
    }
    if (this.hostSessionId && this.session.direction === 'incoming' && this.hostWs) {
      this.sendWs(this.hostWs, { type: 'disconnect', sessionId: this.hostSessionId, reason })
      this.stopHostStream()
    }
    this.resetSession()
    return this.snapshot()
  }

  sendInput(event: DeskInputEvent): boolean {
    if (!this.viewerWs || !this.session.sessionId || this.session.state !== 'connected')
      return false
    if (!this.session.permissions.control)
      return false
    this.sendWs(this.viewerWs, { type: 'input', sessionId: this.session.sessionId, event })
    return true
  }

  setSessionQuality(quality: DeskQuality): DeskStateSnapshot {
    this.config.quality = quality
    this.session.quality = quality
    this.saveConfig()
    if (this.viewerWs && this.session.sessionId)
      this.sendWs(this.viewerWs, { type: 'quality', sessionId: this.session.sessionId, quality })
    return this.snapshot()
  }

  pushClipboard(text?: string): { success: boolean, text: string } {
    const content = typeof text === 'string' ? text : readSystemClipboard()
    const ws = this.session.direction === 'outgoing' ? this.viewerWs : this.hostWs
    const sessionId = this.session.sessionId
    if (!ws || !sessionId || !content)
      return { success: false, text: content }
    this.sendWs(ws, { type: 'clipboard', sessionId, text: content })
    return { success: true, text: content }
  }

  sendFile(filename: string, base64: string): { success: boolean, transferId?: string, error?: string } {
    if (!this.viewerWs || !this.session.sessionId)
      return { success: false, error: 'No active remote desk session' }
    if (!this.session.permissions.fileTransfer)
      return { success: false, error: 'File transfer is not permitted on this session' }
    const safeName = path.basename(filename).replace(/[^\w.-]+/g, '_')
    if (!safeName)
      return { success: false, error: 'Invalid filename' }
    const transferId = randomUUID()
    this.sendWs(this.viewerWs, {
      type: 'file-data',
      sessionId: this.session.sessionId,
      transferId,
      filename: safeName,
      base64,
    })
    this.transfers.unshift({
      id: transferId,
      filename: safeName,
      direction: 'sent',
      ok: true,
      at: new Date().toISOString(),
    })
    return { success: true, transferId }
  }

  private receiveFile(msg: Extract<DeskWireMessage, { type: 'file-data' }>): void {
    if (!this.hostWs || !this.hostSessionPermissions.fileTransfer) {
      if (this.hostWs) {
        this.sendWs(this.hostWs, {
          type: 'file-ack',
          sessionId: msg.sessionId,
          transferId: msg.transferId,
          ok: false,
          error: 'File transfer not permitted',
        })
      }
      return
    }
    try {
      const safeName = path.basename(msg.filename).replace(/[^\w.-]+/g, '_') || `file-${Date.now()}`
      const destDir = path.join(os.homedir(), 'Downloads', 'LocalTunnels')
      fs.mkdirSync(destDir, { recursive: true })
      const dest = path.join(destDir, safeName)
      fs.writeFileSync(dest, Buffer.from(msg.base64, 'base64'))
      this.transfers.unshift({
        id: msg.transferId,
        filename: safeName,
        direction: 'received',
        ok: true,
        path: dest,
        at: new Date().toISOString(),
      })
      this.sendWs(this.hostWs, {
        type: 'file-ack',
        sessionId: msg.sessionId,
        transferId: msg.transferId,
        ok: true,
        savedPath: dest,
      })
    }
    catch (err: any) {
      this.sendWs(this.hostWs, {
        type: 'file-ack',
        sessionId: msg.sessionId,
        transferId: msg.transferId,
        ok: false,
        error: err?.message || 'Could not save file',
      })
    }
  }

  upsertAddress(entry: Partial<DeskAddressEntry> & { id: string }): { success: boolean, error?: string, addressBook: DeskAddressEntry[] } {
    const clean = normalizeDeskId(entry.id)
    if (!isValidDeskId(clean))
      return { success: false, error: 'Desk ID must be 9 digits', addressBook: this.addressBook }

    const existing = this.addressBook.find(e => normalizeDeskId(e.id) === clean)
    const updated: DeskAddressEntry = {
      id: clean,
      alias: (entry.alias ?? existing?.alias ?? formatDeskId(clean)).trim() || formatDeskId(clean),
      hostname: entry.hostname ?? existing?.hostname,
      os: entry.os ?? existing?.os ?? 'macOS',
      notes: entry.notes ?? existing?.notes ?? '',
      tags: entry.tags ?? existing?.tags ?? [],
      favorite: entry.favorite ?? existing?.favorite ?? false,
      vpnIp: entry.vpnIp ?? existing?.vpnIp,
      lastConnectedAt: entry.lastConnectedAt ?? existing?.lastConnectedAt,
    }
    this.addressBook = [updated, ...this.addressBook.filter(e => normalizeDeskId(e.id) !== clean)]
    this.saveAddressBook()
    return { success: true, addressBook: [...this.addressBook] }
  }

  removeAddress(id: string): DeskAddressEntry[] {
    const clean = normalizeDeskId(id)
    this.addressBook = this.addressBook.filter(e => normalizeDeskId(e.id) !== clean)
    this.saveAddressBook()
    return [...this.addressBook]
  }

  openPermission(kind: 'screen-recording' | 'accessibility'): boolean {
    return openPermissionSettings(kind)
  }

  shutdown(): void {
    this.disconnectSession('App closed')
    this.stopHosting()
    this.localRelay.stop()
  }

  private resetSession(): void {
    this.latestFrame = null
    this.frameTimes = []
    this.session = {
      sessionId: null,
      state: 'idle',
      direction: null,
      remoteDeskId: null,
      remoteName: null,
      remoteOs: null,
      permissions: { ...DEFAULT_DESK_PERMISSIONS },
      quality: this.config.quality,
      startedAt: null,
      fps: 0,
      latencyMs: null,
      frameWidth: 0,
      frameHeight: 0,
      frameSeq: 0,
      error: null,
    }
  }

  private recordRecent(entry: DeskRecentSession): void {
    this.recentSessions = [entry, ...this.recentSessions.filter(r => r.id !== entry.id)].slice(0, 12)
    try {
      fs.mkdirSync(appSupportDir(), { recursive: true })
      fs.writeFileSync(recentSessionsPath(), `${JSON.stringify(this.recentSessions, null, 2)}\n`, { mode: 0o600 })
    }
    catch {}
  }

  private loadConfig(): DeskConfig {
    const fallback: DeskConfig = {
      deskId: defaultDeskId(),
      alias: os.hostname().replace(/\.local$/, ''),
      relayUrl: '',
      accessMode: 'prompt',
      unattendedPinHash: null,
      defaultPermissions: { ...DEFAULT_DESK_PERMISSIONS },
      quality: 'balanced',
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(deskConfigPath(), 'utf8')) as Partial<DeskConfig>
      return {
        ...fallback,
        ...parsed,
        deskId: parsed.deskId && isValidDeskId(parsed.deskId) ? normalizeDeskId(parsed.deskId) : fallback.deskId,
        defaultPermissions: { ...DEFAULT_DESK_PERMISSIONS, ...(parsed.defaultPermissions ?? {}) },
      }
    }
    catch {
      return fallback
    }
  }

  private saveConfig(): void {
    try {
      fs.mkdirSync(appSupportDir(), { recursive: true })
      fs.writeFileSync(deskConfigPath(), `${JSON.stringify(this.config, null, 2)}\n`, { mode: 0o600 })
    }
    catch {}
  }

  private loadAddressBook(): DeskAddressEntry[] {
    try {
      const parsed = JSON.parse(fs.readFileSync(addressBookPath(), 'utf8'))
      return Array.isArray(parsed) ? parsed as DeskAddressEntry[] : []
    }
    catch {
      return []
    }
  }

  private saveAddressBook(): void {
    try {
      fs.mkdirSync(appSupportDir(), { recursive: true })
      fs.writeFileSync(addressBookPath(), `${JSON.stringify(this.addressBook, null, 2)}\n`, { mode: 0o600 })
    }
    catch {}
  }

  private loadRecentSessions(): DeskRecentSession[] {
    try {
      const parsed = JSON.parse(fs.readFileSync(recentSessionsPath(), 'utf8'))
      return Array.isArray(parsed) ? parsed as DeskRecentSession[] : []
    }
    catch {
      return []
    }
  }

  private sendWs(ws: WebSocket, msg: DeskWireMessage): void {
    try {
      if (ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify(msg))
    }
    catch {}
  }
}
