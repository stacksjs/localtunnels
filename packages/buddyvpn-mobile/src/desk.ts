/**
 * Remote Desk (AnyDesk-style) state, saved address book, and WebSocket relay
 * client for the mobile Craft app.
 *
 * Pure browser/JSC runtime — zero Node built-ins so it bundles cleanly into
 * iOS & Android native screens. Supports full remote computer navigation:
 * pointer movement, left/right/double click, scroll, remote typing, macOS
 * shortcut keys, quality tiers, and clipboard sync.
 */

export type MobileDeskQuality = 'low' | 'balanced' | 'high'
export type MobileDeskState = 'idle' | 'connecting' | 'awaiting-approval' | 'connected' | 'view-only' | 'error'

export interface MobileDeskModifiers {
  meta?: boolean
  ctrl?: boolean
  alt?: boolean
  shift?: boolean
}

export type MobileDeskInputEvent =
  | { kind: 'mouse-move', x: number, y: number }
  | { kind: 'mouse-click' | 'mouse-dblclick', x: number, y: number, button: 'left' | 'right' | 'middle' }
  | { kind: 'scroll', x: number, y: number, dx: number, dy: number }
  | { kind: 'key', key: string, modifiers?: MobileDeskModifiers }
  | { kind: 'text', text: string }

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
  cursorX: number
  cursorY: number
  fastCursor: boolean
  lastAction: string
  error: string | null
}

const DESKS_KEY = 'buddyvpn.mobile.desks'
const RELAY_KEY = 'buddyvpn.mobile.deskRelay'

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, Math.round(n * 1000) / 1000))
}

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
    cursorX: 0.5,
    cursorY: 0.5,
    fastCursor: false,
    lastAction: '',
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
          this.session.viewOnly = !controlGranted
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

  sendInput(event: MobileDeskInputEvent, label?: string): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN)
      return false
    if (!this.session.sessionId || this.session.state !== 'connected' || this.session.viewOnly)
      return false
    this.ws.send(JSON.stringify({
      type: 'input',
      sessionId: this.session.sessionId,
      event,
    }))
    if (label) {
      this.session.lastAction = label
      this.emit()
    }
    return true
  }

  moveCursor(dirX: number, dirY: number): boolean {
    const step = this.session.fastCursor ? 0.09 : 0.035
    this.session.cursorX = clamp01(this.session.cursorX + dirX * step)
    this.session.cursorY = clamp01(this.session.cursorY + dirY * step)
    const sent = this.sendInput(
      { kind: 'mouse-move', x: this.session.cursorX, y: this.session.cursorY },
      `Cursor ${Math.round(this.session.cursorX * 100)}%, ${Math.round(this.session.cursorY * 100)}%`,
    )
    if (!sent)
      this.emit()
    return sent
  }

  centerCursor(): boolean {
    this.session.cursorX = 0.5
    this.session.cursorY = 0.5
    const sent = this.sendInput({ kind: 'mouse-move', x: 0.5, y: 0.5 }, 'Cursor centered')
    if (!sent)
      this.emit()
    return sent
  }

  toggleCursorSpeed(): void {
    this.session.fastCursor = !this.session.fastCursor
    this.session.lastAction = this.session.fastCursor ? 'Fast pointer' : 'Precision pointer'
    this.emit()
  }

  click(button: 'left' | 'right' = 'left', doubleClick = false): boolean {
    const kind = doubleClick ? 'mouse-dblclick' : 'mouse-click'
    const label = doubleClick ? 'Double click' : (button === 'right' ? 'Right click' : 'Left click')
    return this.sendInput({ kind, x: this.session.cursorX, y: this.session.cursorY, button }, label)
  }

  scroll(dy: number): boolean {
    return this.sendInput(
      { kind: 'scroll', x: this.session.cursorX, y: this.session.cursorY, dx: 0, dy },
      dy < 0 ? 'Scroll up' : 'Scroll down',
    )
  }

  sendText(text: string): boolean {
    const cleaned = String(text || '')
    if (!cleaned)
      return false
    return this.sendInput({ kind: 'text', text: cleaned }, `Typed "${cleaned.slice(0, 18)}"`)
  }

  sendKey(key: string, modifiers?: MobileDeskModifiers, label?: string): boolean {
    if (!key)
      return false
    return this.sendInput({ kind: 'key', key, modifiers }, label || `Key ${key}`)
  }

  sendClipboard(text: string): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.session.sessionId || !text)
      return false
    this.ws.send(JSON.stringify({
      type: 'clipboard',
      sessionId: this.session.sessionId,
      text,
    }))
    this.session.lastAction = 'Sent to Mac clipboard'
    this.emit()
    return true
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
