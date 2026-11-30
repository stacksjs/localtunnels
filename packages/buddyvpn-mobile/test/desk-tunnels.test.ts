import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  formatDeskId,
  isValidDeskId,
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
