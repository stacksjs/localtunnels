export type DeskQuality = 'low' | 'balanced' | 'high' | 'lossless'

export type DeskAccessMode = 'prompt' | 'unattended' | 'off'

export type DeskSessionState =
  | 'idle'
  | 'connecting'
  | 'awaiting-approval'
  | 'connected'
  | 'view-only'
  | 'error'

export interface DeskPermissions {
  control: boolean
  clipboard: boolean
  fileTransfer: boolean
  audio: boolean
}

export const DEFAULT_DESK_PERMISSIONS: DeskPermissions = {
  control: true,
  clipboard: true,
  fileTransfer: true,
  audio: false,
}

export interface DeskIncomingRequest {
  requestId: string
  peerId: string
  peerName: string
  peerOs: string
  requestedPermissions: DeskPermissions
  createdAt: number
}

export interface DeskAddressEntry {
  id: string
  alias: string
  hostname?: string
  os?: string
  notes?: string
  tags?: string[]
  favorite?: boolean
  vpnIp?: string
  lastConnectedAt?: string
  online?: boolean
}

export interface DeskFrame {
  seq: number
  timestamp: number
  width: number
  height: number
  mime: string
  dataUrl: string
  bytes: number
}

export type DeskInputEvent =
  | { kind: 'mouse-move', x: number, y: number }
  | { kind: 'mouse-down' | 'mouse-up' | 'mouse-click' | 'mouse-dblclick', x: number, y: number, button: 'left' | 'right' | 'middle' }
  | { kind: 'scroll', x: number, y: number, dx: number, dy: number }
  | {
    kind: 'key'
    key: string
    code?: string
    action: 'down' | 'up' | 'press'
    modifiers?: { shift?: boolean, ctrl?: boolean, alt?: boolean, meta?: boolean }
  }
  | { kind: 'text', text: string }

export interface DeskFileTransferOffer {
  transferId: string
  filename: string
  size: number
  mime?: string
}

export type DeskWireMessage =
  | { type: 'register-host', deskId: string, name: string, os: string, accessMode: DeskAccessMode }
  | { type: 'host-registered', deskId: string }
  | {
    type: 'connect-request'
    requestId: string
    targetDeskId: string
    peerId: string
    peerName: string
    peerOs: string
    pin?: string
    requestedPermissions: DeskPermissions
  }
  | {
    type: 'incoming-request'
    requestId: string
    peerId: string
    peerName: string
    peerOs: string
    pin?: string
    requestedPermissions: DeskPermissions
  }
  | {
    type: 'connect-response'
    requestId: string
    accepted: boolean
    reason?: string
    grantedPermissions?: DeskPermissions
    hostName?: string
    hostOs?: string
  }
  | {
    type: 'frame'
    sessionId: string
    seq: number
    timestamp: number
    width: number
    height: number
    mime: string
    dataUrl: string
  }
  | { type: 'input', sessionId: string, event: DeskInputEvent }
  | { type: 'clipboard', sessionId: string, text: string }
  | { type: 'file-offer', sessionId: string, offer: DeskFileTransferOffer }
  | { type: 'file-data', sessionId: string, transferId: string, filename: string, base64: string }
  | { type: 'file-ack', sessionId: string, transferId: string, ok: boolean, savedPath?: string, error?: string }
  | { type: 'quality', sessionId: string, quality: DeskQuality }
  | { type: 'disconnect', sessionId?: string, reason?: string }
  | { type: 'ping', ts: number }
  | { type: 'pong', ts: number }
  | { type: 'error', message: string }
