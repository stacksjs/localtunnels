/**
 * Remote Desk (AnyDesk-style) state, saved address book, and WebSocket relay
 * client for the mobile Craft app.
 *
 * Pure browser/JSC runtime — zero Node built-ins so it bundles cleanly into
 * iOS & Android native screens.
 */

export type MobileDeskQuality = 'low' | 'balanced' | 'high'
export type MobileDeskState = 'idle' | 'connecting' | 'awaiting-approval' | 'connected' | 'view-only' | 'error'

export interface SavedDesk {
  id: string
  alias: string
  relayUrl: string
  os?: string
}

export interface MobileDeskSession {
  state: MobileDeskState
  sessionId: string | null
  targetDeskId: string
  remoteName: string
  remoteOs: string
  relayUrl: string
  quality: MobileDeskQuality
  viewOnly: boolean
  frameDataUrl: string | null
  frameWidth: number
  frameHeight: number
  frameSeq: number
  latencyMs: number | null
  error: string | null
}

const DESKS_KEY = 'buddyvpn.mobile.desks'
const RELAY_KEY = 'buddyvpn.mobile.deskRelay'

export function normalizeDeskId(raw: string): string {
  return String(raw || '').replace(/\D/g, '').slice(0, 9)
}

export function formatDeskId(raw: string): string {
  const digits = normalizeDeskId(raw)
  if (digits.length <= 3)
    return digits
  if (digits.length <= 6)
    return `${digits.slice(0, 3)} ${digits.slice(3)}`
  return `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6, 9)}`
}

export function isValidDeskId(raw: string): boolean {
  return normalizeDeskId(raw).length === 9
}

export function readSavedDesks(): SavedDesk[] {
  try {
    const raw = globalThis.localStorage?.getItem(DESKS_KEY)
    if (!raw)
      return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed))
      return []
    return parsed.filter((item): item is SavedDesk =>
      Boolean(item && typeof item.id === 'string' && isValidDeskId(item.id)),
    )
  }
  catch {
    return []
  }
}

export function writeSavedDesks(desks: SavedDesk[]): SavedDesk[] {
  const deduped: SavedDesk[] = []
  const seen = new Set<string>()
  for (const d of desks) {
    const id = normalizeDeskId(d.id)
    if (!isValidDeskId(id) || seen.has(id))
      continue
    seen.add(id)
    deduped.push({
      id,
      alias: (d.alias || '').trim() || formatDeskId(id),
      relayUrl: (d.relayUrl || '').trim(),
      os: d.os || 'macOS',
    })
  }
  try {
    globalThis.localStorage?.setItem(DESKS_KEY, JSON.stringify(deduped))
  }
  catch {}
  return deduped
}

export function upsertSavedDesk(entry: SavedDesk): SavedDesk[] {
  const list = readSavedDesks().filter(d => d.id !== normalizeDeskId(entry.id))
  return writeSavedDesks([entry, ...list])
}

export function removeSavedDesk(id: string): SavedDesk[] {
  const normalized = normalizeDeskId(id)
  return writeSavedDesks(readSavedDesks().filter(d => d.id !== normalized))
}

export function readDefaultRelay(): string {
  try {
    return globalThis.localStorage?.getItem(RELAY_KEY) || 'wss://api.localtunnel.dev/desk/ws'
  }
  catch {
    return 'wss://api.localtunnel.dev/desk/ws'
  }
}

export function writeDefaultRelay(url: string): string {
  const cleaned = String(url || '').trim() || 'wss://api.localtunnel.dev/desk/ws'
  try {
    globalThis.localStorage?.setItem(RELAY_KEY, cleaned)
  }
  catch {}
  return cleaned
}

function emptySession(): MobileDeskSession {
  return {
    state: 'idle',
    sessionId: null,
    targetDeskId: '',
    remoteName: '',
    remoteOs: '',
    relayUrl: readDefaultRelay(),
    quality: 'balanced',
    viewOnly: false,
    frameDataUrl: null,
    frameWidth: 0,
    frameHeight: 0,
    frameSeq: 0,
    latencyMs: null,
    error: null,
  }
}

export class MobileDeskClient {
  private ws: WebSocket | null = null
  private session: MobileDeskSession = emptySession()
  private listeners = new Set<(snap: MobileDeskSession) => void>()

  snapshot(): MobileDeskSession {
    return { ...this.session }
  }

  subscribe(listener: (snap: MobileDeskSession) => void): () => void {
    this.listeners.add(listener)
    listener(this.snapshot())
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(): void {
    const snap = this.snapshot()
    for (const fn of this.listeners)
      fn(snap)
  }

  connect(input: { targetDeskId: string, relayUrl?: string, pin?: string, viewOnly?: boolean }): MobileDeskSession {
    const id = normalizeDeskId(input.targetDeskId)
    if (!isValidDeskId(id)) {
      this.session = { ...emptySession(), state: 'error', error: 'Enter a valid 9-digit Desk ID' }
      this.emit()
      return this.snapshot()
    }

    this.disconnect()
    const relayUrl = writeDefaultRelay(input.relayUrl || readDefaultRelay())
    const requestId = `mob-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    const viewOnly = Boolean(input.viewOnly)

    this.session = {
      ...emptySession(),
      state: 'connecting',
      sessionId: requestId,
      targetDeskId: id,
      remoteName: formatDeskId(id),
      relayUrl,
      viewOnly,
    }
    this.emit()

    if (typeof WebSocket === 'undefined') {
      this.session.state = 'error'
      this.session.error = 'WebSocket is unavailable in this runtime'
      this.emit()
      return this.snapshot()
    }

    try {
      const ws = new WebSocket(relayUrl)
      this.ws = ws

      ws.addEventListener('open', () => {
        if (this.ws !== ws)
          return
        this.session.state = 'awaiting-approval'
        this.emit()
        ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }))
        ws.send(JSON.stringify({
          type: 'connect-request',
          requestId,
          targetDeskId: id,
          peerId: '000000000',
          peerName: 'BuddyVPN Mobile',
          peerOs: 'iOS',
          pin: input.pin?.trim() || undefined,
          requestedPermissions: {
            control: !viewOnly,
            clipboard: true,
            fileTransfer: false,
            audio: false,
          },
        }))
      })

      ws.addEventListener('message', (event) => {
        if (this.ws !== ws)
          return
        let msg: Record<string, any>
        try {
          msg = JSON.parse(String(event.data))
        }
        catch {
          return
        }

        if (msg.type === 'pong' && typeof msg.ts === 'number') {
          this.session.latencyMs = Math.max(1, Date.now() - msg.ts)
          this.emit()
          return
        }

        if (msg.type === 'connect-response' && msg.requestId === requestId) {
          if (!msg.accepted) {
            this.session.state = 'error'
            this.session.error = String(msg.reason || 'Connection declined')
            this.emit()
            return
          }
          const controlGranted = Boolean(msg.grantedPermissions?.control)
          this.session.state = controlGranted ? 'connected' : 'view-only'
          this.session.remoteName = String(msg.hostName || formatDeskId(id))
          this.session.remoteOs = String(msg.hostOs || 'macOS')
          this.session.error = null
          this.emit()
          return
        }

        if (msg.type === 'frame' && msg.sessionId === this.session.sessionId) {
          this.session.frameDataUrl = String(msg.dataUrl || '')
          this.session.frameWidth = Number(msg.width) || 0
          this.session.frameHeight = Number(msg.height) || 0
          this.session.frameSeq = Number(msg.seq) || (this.session.frameSeq + 1)
          this.emit()
          return
        }

        if (msg.type === 'disconnect') {
          this.disconnect()
        }
      })

      ws.addEventListener('error', () => {
        if (this.ws !== ws)
          return
        this.session.state = 'error'
        this.session.error = `Could not reach Desk relay at ${relayUrl}`
        this.emit()
      })

      ws.addEventListener('close', () => {
        if (this.ws !== ws)
          return
        this.ws = null
        if (this.session.state !== 'error') {
          this.session = emptySession()
          this.emit()
        }
      })
    }
    catch (err) {
      this.session.state = 'error'
      this.session.error = err instanceof Error ? err.message : 'Failed to connect'
      this.emit()
    }

    return this.snapshot()
  }

  setQuality(quality: MobileDeskQuality): void {
    this.session.quality = quality
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.session.sessionId) {
      this.ws.send(JSON.stringify({ type: 'quality', sessionId: this.session.sessionId, quality }))
    }
    this.emit()
  }

  disconnect(): void {
    const ws = this.ws
    this.ws = null
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN && this.session.sessionId)
          ws.send(JSON.stringify({ type: 'disconnect', sessionId: this.session.sessionId }))
        ws.close()
      }
      catch {}
    }
    this.session = emptySession()
    this.emit()
  }
}

export const mobileDesk: MobileDeskClient = new MobileDeskClient()
