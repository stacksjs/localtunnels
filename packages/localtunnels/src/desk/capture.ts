import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'
import type { DeskInputEvent, DeskQuality } from './types'

export interface CapturedFrame {
  dataUrl: string
  width: number
  height: number
  mime: string
  bytes: number
}

export interface MacOSDeskPermissions {
  supported: boolean
  screenRecording: boolean
  accessibility: boolean
}

const QUALITY_SETTINGS: Record<DeskQuality, { format: 'jpg' | 'png', maxWidth: number }> = {
  low: { format: 'jpg', maxWidth: 960 },
  balanced: { format: 'jpg', maxWidth: 1280 },
  high: { format: 'jpg', maxWidth: 1680 },
  lossless: { format: 'png', maxWidth: 2560 },
}

async function runAsync(cmd: string[], captureStdout = false): Promise<{ exitCode: number, stdout: string }> {
  const proc = Bun.spawn(cmd, {
    stdout: captureStdout ? 'pipe' : 'ignore',
    stderr: 'ignore',
  })
  const stdout = captureStdout ? await new Response(proc.stdout).text() : ''
  const exitCode = await proc.exited
  return { exitCode, stdout }
}

/**
 * Capture the primary display on macOS into a base64 data URL.
 *
 * Uses `screencapture -x` (silent, no shutter sound) and `sips` for optional
 * downscaling according to the requested quality tier, cleaning up its temp
 * file immediately. Runs asynchronously so WebSocket signaling and UI polling
 * never stall while a frame is being encoded.
 */
export async function captureDisplayFrame(options: {
  quality?: DeskQuality
  display?: number
} = {}): Promise<CapturedFrame | null> {
  if (process.platform !== 'darwin')
    return null

  const quality = options.quality ?? 'balanced'
  const spec = QUALITY_SETTINGS[quality] ?? QUALITY_SETTINGS.balanced
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-desk-frame-'))
  const file = path.join(dir, `frame.${spec.format}`)

  try {
    const args = ['-x', '-t', spec.format]
    if (options.display && Number.isInteger(options.display) && options.display > 0)
      args.push('-D', String(options.display))
    args.push(file)

    const cap = await runAsync(['screencapture', ...args])
    if (cap.exitCode !== 0 || !fs.existsSync(file))
      return null

    // Resize to keep frame size responsive over WAN / VPN links.
    if (spec.maxWidth > 0) {
      await runAsync(['sips', '--resampleWidth', String(spec.maxWidth), file])
    }

    const dimProbe = await runAsync(['sips', '-g', 'pixelWidth', '-g', 'pixelHeight', file], true)
    const dimText = dimProbe.stdout
    const width = Number(dimText.match(/pixelWidth:\s*(\d+)/)?.[1] ?? 1280)
    const height = Number(dimText.match(/pixelHeight:\s*(\d+)/)?.[1] ?? 720)

    const bytes = await Bun.file(file).bytes()
    const mime = spec.format === 'png' ? 'image/png' : 'image/jpeg'
    return {
      dataUrl: `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`,
      width,
      height,
      mime,
      bytes: bytes.byteLength,
    }
  }
  catch {
    return null
  }
  finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

let cachedPerms: { at: number, value: MacOSDeskPermissions } | null = null

/**
 * Probe macOS Screen Recording and Accessibility authorization without raising
 * blocking modal dialogs. Cached briefly so frequent UI status polls stay
 * snappy.
 */
export function checkMacOSPermissions(forceRefresh = false): MacOSDeskPermissions {
  if (process.platform !== 'darwin')
    return { supported: false, screenRecording: false, accessibility: false }

  const now = Date.now()
  if (!forceRefresh && cachedPerms && now - cachedPerms.at < 10_000)
    return cachedPerms.value

  const script = `
ObjC.import('CoreGraphics');
ObjC.import('ApplicationServices');
var sr = false;
var ax = false;
try { sr = Boolean($.CGPreflightScreenCaptureAccess()); } catch (e) {}
try { ax = Boolean($.AXIsProcessTrusted()); } catch (e) {}
JSON.stringify({ screenRecording: sr, accessibility: ax });
`
  try {
    const res = Bun.spawnSync(['osascript', '-l', 'JavaScript', '-e', script], { stdout: 'pipe', stderr: 'ignore' })
    if (res.exitCode === 0) {
      const parsed = JSON.parse(res.stdout.toString().trim()) as { screenRecording?: boolean, accessibility?: boolean }
      const value: MacOSDeskPermissions = {
        supported: true,
        screenRecording: Boolean(parsed.screenRecording),
        accessibility: Boolean(parsed.accessibility),
      }
      cachedPerms = { at: now, value }
      return value
    }
  }
  catch {
    // Fall through to conservative false values.
  }
  const fallback: MacOSDeskPermissions = { supported: true, screenRecording: false, accessibility: false }
  cachedPerms = { at: now, value: fallback }
  return fallback
}

/**
 * Open the relevant macOS Privacy & Security System Settings pane.
 */
export function openPermissionSettings(kind: 'screen-recording' | 'accessibility'): boolean {
  if (process.platform !== 'darwin')
    return false
  const anchor = kind === 'screen-recording'
    ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
    : 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
  const res = Bun.spawnSync(['open', anchor], { stdout: 'ignore', stderr: 'ignore' })
  return res.exitCode === 0
}

/**
 * Inject a remote mouse or keyboard event on macOS via CoreGraphics JXA.
 *
 * Callers MUST gate this behind an explicit `permissions.control === true`
 * check on the active session.
 */
export async function injectInputEvent(
  event: DeskInputEvent,
  screenSize: { width: number, height: number },
): Promise<boolean> {
  if (process.platform !== 'darwin')
    return false

  const clamp01 = (v: number): number => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0))
  const px = Math.round(clamp01('x' in event ? event.x : 0) * Math.max(1, screenSize.width))
  const py = Math.round(clamp01('y' in event ? event.y : 0) * Math.max(1, screenSize.height))

  let jxa = ''
  if (event.kind === 'mouse-move') {
    jxa = `
ObjC.import('CoreGraphics');
var pt = $.CGPointMake(${px}, ${py});
var ev = $.CGEventCreateMouseEvent($(), $.kCGEventMouseMoved, pt, $.kCGMouseButtonLeft);
$.CGEventPost($.kCGHIDEventTap, ev);
`
  }
  else if (event.kind === 'mouse-click' || event.kind === 'mouse-dblclick' || event.kind === 'mouse-down' || event.kind === 'mouse-up') {
    const btn = event.button === 'right'
      ? { down: 'kCGEventRightMouseDown', up: 'kCGEventRightMouseUp', code: 'kCGMouseButtonRight' }
      : event.button === 'middle'
        ? { down: 'kCGEventOtherMouseDown', up: 'kCGEventOtherMouseUp', code: 'kCGMouseButtonCenter' }
        : { down: 'kCGEventLeftMouseDown', up: 'kCGEventLeftMouseUp', code: 'kCGMouseButtonLeft' }
    const clicks = event.kind === 'mouse-dblclick' ? 2 : 1
    const emitDown = event.kind !== 'mouse-up'
    const emitUp = event.kind !== 'mouse-down'
    jxa = `
ObjC.import('CoreGraphics');
var pt = $.CGPointMake(${px}, ${py});
for (var c = 1; c <= ${clicks}; c++) {
  ${emitDown ? `var d = $.CGEventCreateMouseEvent($(), $.${btn.down}, pt, $.${btn.code}); $.CGEventSetIntegerValueField(d, $.kCGMouseEventClickState, c); $.CGEventPost($.kCGHIDEventTap, d);` : ''}
  ${emitUp ? `var u = $.CGEventCreateMouseEvent($(), $.${btn.up}, pt, $.${btn.code}); $.CGEventSetIntegerValueField(u, $.kCGMouseEventClickState, c); $.CGEventPost($.kCGHIDEventTap, u);` : ''}
}
`
  }
  else if (event.kind === 'scroll') {
    const dy = Math.max(-20, Math.min(20, Math.round(-event.dy / 20)))
    jxa = `
ObjC.import('CoreGraphics');
var ev = $.CGEventCreateScrollWheelEvent($(), $.kCGScrollEventUnitLine, 1, ${dy});
$.CGEventPost($.kCGHIDEventTap, ev);
`
  }
  else if (event.kind === 'text' && event.text) {
    const safe = JSON.stringify(event.text.slice(0, 512))
    jxa = `
var se = Application('System Events');
se.keystroke(${safe});
`
  }
  else if (event.kind === 'key' && event.key) {
    const specialCodes: Record<string, number> = {
      Enter: 36,
      Return: 36,
      Tab: 48,
      Space: 49,
      ' ': 49,
      Backspace: 51,
      Escape: 53,
      ArrowLeft: 123,
      ArrowRight: 124,
      ArrowDown: 125,
      ArrowUp: 126,
      Delete: 117,
    }
    const mods: string[] = []
    if (event.modifiers?.meta) mods.push('command down')
    if (event.modifiers?.ctrl) mods.push('control down')
    if (event.modifiers?.alt) mods.push('option down')
    if (event.modifiers?.shift) mods.push('shift down')
    const usingClause = mods.length > 0 ? `{ using: [${mods.map(m => JSON.stringify(m)).join(', ')}] }` : ''
    const keyCode = specialCodes[event.key]
    if (keyCode !== undefined) {
      jxa = `var se = Application('System Events'); se.keyCode(${keyCode}${usingClause ? `, ${usingClause}` : ''});`
    }
    else if (event.key.length === 1) {
      jxa = `var se = Application('System Events'); se.keystroke(${JSON.stringify(event.key)}${usingClause ? `, ${usingClause}` : ''});`
    }
    else {
      return false
    }
  }
  else {
    return false
  }

  try {
    const res = await runAsync(['osascript', '-l', 'JavaScript', '-e', jxa])
    return res.exitCode === 0
  }
  catch {
    return false
  }
}

export function readSystemClipboard(): string {
  if (process.platform !== 'darwin')
    return ''
  try {
    const res = Bun.spawnSync(['pbpaste'], { stdout: 'pipe', stderr: 'ignore' })
    return res.exitCode === 0 ? res.stdout.toString() : ''
  }
  catch {
    return ''
  }
}

export function writeSystemClipboard(text: string): boolean {
  if (process.platform !== 'darwin')
    return false
  try {
    const res = Bun.spawnSync(['pbcopy'], { stdin: new TextEncoder().encode(text), stdout: 'ignore', stderr: 'ignore' })
    return res.exitCode === 0
  }
  catch {
    return false
  }
}
