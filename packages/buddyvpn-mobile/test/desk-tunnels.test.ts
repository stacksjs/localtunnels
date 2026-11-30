import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  formatDeskId,
  isValidDeskId,
  MobileDeskClient,
  normalizeDeskId,
  readDefaultRelay,
  readSavedDesks,
  removeSavedDesk,
  upsertSavedDesk,
  writeDefaultRelay,
} from '../src/desk'
import {
  addSavedTunnel,
  inspectTunnel,
  normalizeTunnelUrl,
  readSavedTunnels,
  removeSavedTunnel,
  replayTunnelRequest,
} from '../src/tunnels'

describe('mobile Remote Desk & Local Tunnels helpers', () => {
  const store = new Map<string, string>()

  beforeEach(() => {
    store.clear()
    ;(globalThis as any).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, String(v)) },
      removeItem: (k: string) => { store.delete(k) },
    }
  })

  afterEach(() => {
    delete (globalThis as any).localStorage
  })

  it('formats, validates, and persists saved Remote Desks', () => {
    expect(normalizeDeskId('482-910-374')).toBe('482910374')
    expect(formatDeskId('482910374')).toBe('482 910 374')
    expect(isValidDeskId('482 910 374')).toBe(true)
    expect(isValidDeskId('1234')).toBe(false)

    upsertSavedDesk({ id: '482 910 374', alias: 'Studio Mac', relayUrl: 'wss://relay.example/desk/ws' })
    expect(readSavedDesks()).toHaveLength(1)
    expect(readSavedDesks()[0].alias).toBe('Studio Mac')

    removeSavedDesk('482910374')
    expect(readSavedDesks()).toHaveLength(0)

    writeDefaultRelay('wss://custom.example/desk/ws')
    expect(readDefaultRelay()).toBe('wss://custom.example/desk/ws')
  })

  it('sends pointer moves, clicks, scroll, typing, shortcuts, and clipboard over a live DeskRelay', async () => {
    const received: any[] = []
    const relayServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, server) {
        if (server.upgrade(req))
          return undefined
        return new Response('ok')
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw))
          received.push(msg)
          if (msg.type === 'connect-request') {
            ws.send(JSON.stringify({
              type: 'connect-response',
              requestId: msg.requestId,
              accepted: true,
              grantedPermissions: { control: true, clipboard: true, fileTransfer: false, audio: false },
              hostName: 'Studio Mac',
              hostOs: 'macOS',
            }))
          }
        },
      },
    })

    const client = new MobileDeskClient()
    try {
      client.connect({
        targetDeskId: '482 910 374',
        relayUrl: `ws://127.0.0.1:${relayServer.port}`,
        viewOnly: false,
      })
      for (let i = 0; i < 30; i++) {
        if (client.snapshot().state === 'connected')
          break
        await new Promise(r => setTimeout(r, 20))
      }
      expect(client.snapshot().state).toBe('connected')

      expect(client.moveCursor(1, -1)).toBe(true)
      expect(client.snapshot().cursorX).toBeGreaterThan(0.5)
      expect(client.snapshot().cursorY).toBeLessThan(0.5)

      client.toggleCursorSpeed()
      expect(client.snapshot().fastCursor).toBe(true)

      expect(client.click('left', false)).toBe(true)
      expect(client.click('right', false)).toBe(true)
      expect(client.click('left', true)).toBe(true)
      expect(client.scroll(-60)).toBe(true)
      expect(client.sendText('hello mac')).toBe(true)
      expect(client.sendKey(' ', { meta: true }, '⌘ Space')).toBe(true)
      expect(client.sendClipboard('copied from phone')).toBe(true)

      await new Promise(r => setTimeout(r, 40))
      const inputKinds = received.filter(m => m.type === 'input').map(m => m.event.kind)
      expect(inputKinds).toContain('mouse-move')
      expect(inputKinds).toContain('mouse-click')
      expect(inputKinds).toContain('mouse-dblclick')
      expect(inputKinds).toContain('scroll')
      expect(inputKinds).toContain('text')
      expect(inputKinds).toContain('key')
      expect(received.some(m => m.type === 'clipboard' && m.text === 'copied from phone')).toBe(true)
    }
    finally {
      client.disconnect()
      relayServer.stop(true)
    }
  })

  it('normalizes, saves, inspects, and replays Local Tunnels', async () => {
    expect(normalizeTunnelUrl('myapp.localtunnel.dev/')).toBe('https://myapp.localtunnel.dev')

    const added = addSavedTunnel('myapp.localtunnel.dev', 'My App')
    expect(added).toHaveLength(1)
    expect(readSavedTunnels()[0].label).toBe('My App')

    removeSavedTunnel(added[0].id)
    expect(readSavedTunnels()).toHaveLength(0)

    let replayedId = -1
    const mockServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === '/devtools/api/stats')
          return Response.json({ totalRequests: 3, s2xx: 3, s3xx: 0, s4xx: 0, s5xx: 0, uptime: 42 })
        if (url.pathname === '/devtools/api/requests')
          return Response.json([{ id: 7, method: 'POST', path: '/hook', status: 200, size: '128B', time: '5ms', ts: '12:00:00' }])
        if (url.pathname === '/devtools/api/replay') {
          const body = await req.json() as { requestId: number }
          replayedId = body.requestId
          return Response.json({ success: true, status: 200 })
        }
        return new Response('Not found', { status: 404 })
      },
    })

    try {
      const base = `http://127.0.0.1:${mockServer.port}`
      const inspected = await inspectTunnel(base)
      expect(inspected.error).toBeNull()
      expect(inspected.stats.online).toBe(true)
      expect(inspected.stats.totalRequests).toBe(3)
      expect(inspected.requests).toHaveLength(1)

      const rep = await replayTunnelRequest(base, 7)
      expect(rep.success).toBe(true)
      expect(replayedId).toBe(7)
    }
    finally {
      mockServer.stop(true)
    }
  })
})
