/**
 * The agent: a Bun server on loopback that the Craft desktop window talks to.
 *
 * Serves the STX-compiled app UI (VPN + Remote Desk + Local Tunnels) and owns
 * the loopback JSON API for:
 *   - VPN control plane (`/api/status`, `/api/connect`, `/api/disconnect`,
 *     `/api/location`, `/api/pairing`, `/api/settings*`, `/api/helper/uninstall`)
 *   - Local Tunnels / ngrok-style port sharing (`/api/tunnels*`)
 *   - Remote Desk / AnyDesk-style screen sharing & control (`/api/desk*`)
 *
 * Bound strictly to `127.0.0.1` — never `0.0.0.0`.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import process from 'node:process'
import { renderSVG } from 'uqr'
import { version } from '../package.json'
import { DeskManager } from './desk'
import { DNS_LABELS } from './dns'
import { loginItemEnabled, setLoginItem } from './login-item'
import { pairingUrl } from './pairing'
import { DEFAULT_REGION, REGIONS } from './regions'
import { selfUpdater } from './self-update'
import { readSettings, writeSettings } from './settings'
import { TunnelManager } from './tunnels'
import { connect, connectionPid, connectionUptime, coordinatorHealth, disconnect, readServers } from './vpn/control'
import { readCore, readIdentity, readTunnels } from './vpn/core'
import { lookupLocation } from './vpn/geo'
import { helperLogPath, helperPresent, helperReady, uninstallHelper } from './vpn/helper'

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
}

function webRoot(): string {
  // In the compiled .app bundle this points to `Contents/Resources/web`
  // (populated by `scripts/build-web.ts` from `views/*.stx`). In a source run
  // we prefer prebuilt `dist/web` or fall back to live STX rendering of `views/app.stx`.
  return process.env.BUDDYVPN_WEB_ROOT || path.join(import.meta.dir, '../web')
}

function viewsDir(): string {
  return path.join(import.meta.dir, '../views')
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  })
}

function settingsPayload(): Record<string, unknown> {
  const settings = readSettings()
  return {
    success: true,
    settings: { ...settings, launchAtLogin: loginItemEnabled() },
    dnsChoices: Object.entries(DNS_LABELS).map(([id, label]) => ({ id, label })),
    helperPresent: helperPresent(),
    helperReady: helperReady(),
    logPath: helperLogPath(),
    versions: { app: version, cli: readCore(false).version },
  }
}

function updateSettings(patch: Record<string, unknown>): Record<string, unknown> {
  let loginError: string | undefined
  if (typeof patch.launchAtLogin === 'boolean') {
    const applied = setLoginItem(patch.launchAtLogin)
    patch.launchAtLogin = applied.enabled
    loginError = applied.error
  }
  writeSettings(patch as Parameters<typeof writeSettings>[0])
  return { ...settingsPayload(), error: loginError }
}

function pairingFor(regionId: string): Record<string, unknown> {
  const entry = readServers()[regionId]
  const url = pairingUrl(regionId, entry)
  if (!url)
    return { success: false, error: 'No server is deployed in that location yet' }
  return { success: true, region: regionId, url, svg: renderSVG(url, { border: 1 }) }
}

function status(refresh: boolean): Response {
  const core = readCore(refresh)
  const servers = readServers()
  const tunnels = readTunnels()
  const managedPid = connectionPid()
  const connected = tunnels.some(tunnel => tunnel.localtunnelsRange)

  return json({
    success: true,
    supported: process.platform === 'darwin',
    core,
    identity: readIdentity(),
    tunnels,
    connected,
    coordinator: connected ? coordinatorHealth() : { reachable: true, message: null, detail: null },
    managedPid,
    uptimeSeconds: managedPid === null ? null : connectionUptime(managedPid),
    needsPassword: !helperReady(),
    defaultRegion: DEFAULT_REGION,
    regions: REGIONS.map(region => ({
      ...region,
      configured: Boolean(servers[region.id]),
    })),
  })
}

async function body(request: Request): Promise<Record<string, unknown>> {
  try {
    const parsed = await request.json()
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
  }
  catch {
    return {}
  }
}

const cachedStxHtml = new Map<string, string>()

async function renderViewStx(viewName: 'app' | 'settings'): Promise<string | null> {
  const stxFile = path.join(viewsDir(), `${viewName}.stx`)
  if (!fs.existsSync(stxFile))
    return null
  const cached = cachedStxHtml.get(viewName)
  if (cached && process.env.BUDDYVPN_DEV_RELOAD !== '1')
    return cached

  const { loadStxConfig, renderTemplate } = await import('@stacksjs/stx')
  const packageDir = path.resolve(viewsDir(), '..')
  const stxConfig = await loadStxConfig(packageDir)
  const html = await renderTemplate(stxFile, {
    injectCSS: true,
    processClientScripts: true,
    options: {
      ...stxConfig,
      componentsDir: path.join(viewsDir(), 'components'),
    },
    context: {
      appName: 'BuddyVPN',
      version,
    },
  })
  cachedStxHtml.set(viewName, html)
  return html
}

/** Serve an STX-compiled view or static asset from the payload, refusing path escape. */
async function asset(pathname: string): Promise<Response> {
  if (pathname === '/' || pathname === '/index.html' || pathname === '/settings' || pathname === '/settings.html') {
    const viewName = pathname.startsWith('/settings') ? 'settings' : 'app'
    // In a bundled .app (`BUDDYVPN_WEB_ROOT` set), serve the precompiled
    // STX HTML from `Contents/Resources/web/`. In a source run, render
    // `views/*.stx` through `@stacksjs/stx` directly.
    if (!process.env.BUDDYVPN_WEB_ROOT) {
      try {
        const rendered = await renderViewStx(viewName)
        if (rendered) {
          return new Response(rendered, {
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          })
        }
      }
      catch (error) {
        console.error(`[buddyvpn] failed to render views/${viewName}.stx:`, error)
      }
    }
  }

  const root = webRoot()
  const relative = pathname === '/'
    ? 'index.html'
    : pathname === '/settings'
      ? 'settings.html'
      : pathname.replace(/^\/+/, '')
  const resolved = path.resolve(root, relative)
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`))
    return new Response('Not found', { status: 404 })
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile())
    return new Response('Not found', { status: 404 })

  return new Response(fs.readFileSync(resolved), {
    headers: { 'Content-Type': MIME[path.extname(resolved)] ?? 'application/octet-stream' },
  })
}

export function agentShutdown(stop: () => unknown): () => void {
  let done = false
  return () => {
    if (done)
      return
    done = true
    try {
      stop()
    }
    catch {
      // Best-effort teardown on process exit.
    }
  }
}

export async function runAgent(): Promise<void> {
  const requested = Number.parseInt(process.env.BUDDYVPN_PORT ?? '0', 10)
  const tunnelManager = new TunnelManager()
  const deskManager = new DeskManager()

  const shutdown = agentShutdown(() => {
    tunnelManager.stopAll()
    deskManager.shutdown()
    disconnect()
  })
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
    process.on(signal, () => {
      shutdown()
      process.exit(0)
    })
  process.on('exit', shutdown)

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: Number.isInteger(requested) && requested > 0 ? requested : 0,
    async fetch(request) {
      const url = new URL(request.url)

      if (url.pathname === '/__health')
        return json({ ok: true })

      if (request.method === 'POST') {
        switch (url.pathname) {
          // ── VPN endpoints ──────────────────────────────────────────
          case '/api/status':
            return status((await body(request)).refresh === true)
          case '/api/connect': {
            const region = (await body(request)).region
            return json(connect(typeof region === 'string' ? region : ''))
          }
          case '/api/disconnect':
            return json(disconnect())
          case '/api/location': {
            if (!readSettings().showLocation)
              return json({ success: true, location: null, disabled: true })
            return json({ success: true, location: await lookupLocation() })
          }
          case '/api/pairing': {
            const region = (await body(request)).region
            if (typeof region !== 'string')
              return json({ success: false, error: 'No location given' })
            return json(pairingFor(region))
          }
          case '/api/settings':
            return json(settingsPayload())
          case '/api/settings/update':
            return json(updateSettings(await body(request)))
          case '/api/helper/uninstall': {
            const removed = uninstallHelper()
            return json({ ...removed, ...settingsPayload() })
          }

          // ── Self-updater endpoints ─────────────────────────────────
          case '/api/self-update/status':
            return json({ success: true, ...(await selfUpdater.getStatus()) })
          case '/api/self-update/check':
            return json({ success: true, ...(await selfUpdater.check()) })
          case '/api/self-update/install':
            return json({ success: true, ...(await selfUpdater.downloadAndInstall()) })
          case '/api/self-update/relaunch':
            return json({ success: true, ...(await selfUpdater.relaunch()) })

          // ── Local Tunnels (ngrok-style) endpoints ──────────────────
          case '/api/tunnels':
            return json({ success: true, tunnels: tunnelManager.list() })
          case '/api/tunnels/start': {
            const payload = await body(request)
            const started = await tunnelManager.start({
              localPort: payload.localPort as number | string | undefined,
              localHost: typeof payload.localHost === 'string' ? payload.localHost : undefined,
              subdomain: typeof payload.subdomain === 'string' ? payload.subdomain : undefined,
              server: typeof payload.server === 'string' ? payload.server : undefined,
              secure: typeof payload.secure === 'boolean' ? payload.secure : undefined,
            })
            return json({ ...started, tunnels: tunnelManager.list() })
          }
          case '/api/tunnels/stop': {
            const id = (await body(request)).id
            if (typeof id !== 'string')
              return json({ success: false, error: 'Missing tunnel id' }, 400)
            const stopped = await tunnelManager.stop(id)
            return json({ ...stopped, tunnels: tunnelManager.list() })
          }
          case '/api/tunnels/requests': {
            const id = (await body(request)).id
            if (typeof id !== 'string')
              return json({ success: false, error: 'Missing tunnel id' }, 400)
            return json({ success: true, requests: tunnelManager.getRequests(id) })
          }
          case '/api/tunnels/requests/clear': {
            const id = (await body(request)).id
            if (typeof id !== 'string')
              return json({ success: false, error: 'Missing tunnel id' }, 400)
            return json({ success: tunnelManager.clearRequests(id), requests: [] })
          }
          case '/api/tunnels/replay': {
            const payload = await body(request)
            if (typeof payload.id !== 'string' || typeof payload.requestId !== 'number')
              return json({ success: false, error: 'Missing tunnel id or requestId' }, 400)
            const replayed = await tunnelManager.replay(payload.id, payload.requestId)
            return json({ ...replayed, requests: tunnelManager.getRequests(payload.id) })
          }

          // ── Remote Desk (AnyDesk-style) endpoints ──────────────────
          case '/api/desk/status':
            return json({ success: true, desk: deskManager.snapshot() })
          case '/api/desk/frame':
            return json({ success: true, frame: deskManager.getLatestFrame(), session: deskManager.snapshot().session })
          case '/api/desk/config': {
            const payload = await body(request)
            return json({ success: true, desk: deskManager.updateConfig(payload as any) })
          }
          case '/api/desk/pin': {
            const payload = await body(request)
            const pin = typeof payload.pin === 'string' ? payload.pin : null
            return json({ success: true, desk: deskManager.setUnattendedPin(pin) })
          }
          case '/api/desk/host/start':
            return json(await deskManager.startHosting())
          case '/api/desk/host/stop':
            return json({ success: true, desk: deskManager.stopHosting() })
          case '/api/desk/incoming/respond': {
            const payload = await body(request)
            return json({
              success: true,
              desk: deskManager.respondToIncoming({
                requestId: String(payload.requestId || ''),
                accept: payload.accept === true,
                viewOnly: payload.viewOnly === true,
                permissions: payload.permissions as any,
              }),
            })
          }
          case '/api/desk/connect': {
            const payload = await body(request)
            return json(await deskManager.connect({
              targetDeskId: String(payload.targetDeskId || ''),
              pin: typeof payload.pin === 'string' ? payload.pin : undefined,
              relayUrl: typeof payload.relayUrl === 'string' ? payload.relayUrl : undefined,
              viewOnly: payload.viewOnly === true,
            }))
          }
          case '/api/desk/disconnect':
            return json({ success: true, desk: deskManager.disconnectSession() })
          case '/api/desk/input': {
            const payload = await body(request)
            const ok = payload.event ? deskManager.sendInput(payload.event as any) : false
            return json({ success: ok })
          }
          case '/api/desk/quality': {
            const quality = (await body(request)).quality
            if (typeof quality !== 'string')
              return json({ success: false, error: 'Missing quality' }, 400)
            return json({ success: true, desk: deskManager.setSessionQuality(quality as any) })
          }
          case '/api/desk/clipboard': {
            const payload = await body(request)
            return json(deskManager.pushClipboard(typeof payload.text === 'string' ? payload.text : undefined))
          }
          case '/api/desk/file': {
            const payload = await body(request)
            if (typeof payload.filename !== 'string' || typeof payload.base64 !== 'string')
              return json({ success: false, error: 'Missing filename or base64 data' }, 400)
            return json({ ...deskManager.sendFile(payload.filename, payload.base64), desk: deskManager.snapshot() })
          }
          case '/api/desk/address/upsert': {
            const payload = await body(request)
            return json(deskManager.upsertAddress(payload as any))
          }
          case '/api/desk/address/remove': {
            const id = (await body(request)).id
            if (typeof id !== 'string')
              return json({ success: false, error: 'Missing Desk ID' }, 400)
            return json({ success: true, addressBook: deskManager.removeAddress(id) })
          }
          case '/api/desk/permissions/open': {
            const kind = (await body(request)).kind
            const ok = kind === 'accessibility'
              ? deskManager.openPermission('accessibility')
              : deskManager.openPermission('screen-recording')
            return json({ success: ok })
          }
          default:
            return json({ success: false, error: 'Unknown endpoint' }, 404)
        }
      }

      return asset(url.pathname)
    },
  })

  // The launcher reads the port off this line, so its shape is a contract.
  console.log(`buddyvpn-agent listening on http://127.0.0.1:${server.port}`)
}
