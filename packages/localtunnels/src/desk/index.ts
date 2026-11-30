export {
  captureDisplayFrame,
  checkMacOSPermissions,
  injectInputEvent,
  openPermissionSettings,
  readSystemClipboard,
  writeSystemClipboard,
} from './capture'
export type { CapturedFrame, MacOSDeskPermissions } from './capture'

export {
  deriveDeskId,
  formatDeskId,
  generateDeskId,
  hashPin,
  isValidDeskId,
  normalizeDeskId,
  verifyPin,
} from './identity'

export { DeskRelay } from './relay'
export type { DeskRelayOptions, DeskSocketData } from './relay'

export { DEFAULT_DESK_PERMISSIONS } from './types'
export type {
  DeskAccessMode,
  DeskAddressEntry,
  DeskFileTransferOffer,
  DeskFrame,
  DeskIncomingRequest,
  DeskInputEvent,
  DeskPermissions,
  DeskQuality,
  DeskSessionState,
  DeskWireMessage,
} from './types'
