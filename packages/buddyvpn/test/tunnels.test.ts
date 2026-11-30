import { afterEach, describe, expect, it } from 'bun:test'
import { TunnelServer } from 'localtunnels'
import { TunnelManager } from '../src/tunnels'

describe('TunnelManager (desktop ngrok-style tunnels)', () => {
  let localApp: ReturnType<typeof Bun.serve> | null = null
  let server: TunnelServer | null = null
  let manager: TunnelManager | null = null

  afterEach(async () => {
    manager?.stopAll()
    manager = null
    if (server)
      await server.stop()
    server = null
    localApp?.stop(true)
    localApp = null
  })

  it('starts a tunnel, captures live HTTP requests, replays, clears, and stops cleanly', async () => {
    let calls = 0
    localApp = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        calls += 1
        return Response.json({ pong: true, calls, path: new URL(req.url).pathname })
      },
    })

    server = new TunnelServer({ host: '127.0.0.1', port: 0, secure: false })
    await server.start()
    const serverPort = server.getPort()

    manager = new TunnelManager()
    const started = await manager.start({
      localPort: localApp.port!,
      localHost: '127.0.0.1',
      subdomain: 'desktop-demo',
      server: `127.0.0.1:${serverPort}`,
      secure: false,
    })

    expect(started.success).toBe(true)
    if (!started.success)
      throw new Error(started.error)
    expect(started.tunnel).toBeDefined()
    expect(started.tunnel.qrSvg).toContain('<svg')
    expect(manager.list()).toHaveLength(1)

    const id = started.tunnel.id

    // Forward a request through the tunnel server
    const res = await fetch(`http://127.0.0.1:${serverPort}/webhook`, {
      headers: { Host: `desktop-demo.127.0.0.1:${serverPort}` },
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ pong: true, calls: 1, path: '/webhook' })

    // Verify captured request
    const logs = manager.getRequests(id)
    expect(logs.length).toBeGreaterThanOrEqual(1)
    expect(logs[0].path).toBe('/webhook')

    // Replay captured request directly against local service
    const replayed = await manager.replay(id, logs[0].id)
    expect(replayed.success).toBe(true)
    expect(replayed.status).toBe(200)
    expect(calls).toBe(2)

    // Clear logs and stop tunnel
    expect(manager.clearRequests(id)).toBe(true)
    expect(manager.getRequests(id)).toHaveLength(0)

    const stopped = await manager.stop(id)
    expect(stopped.success).toBe(true)
    expect(manager.list()).toHaveLength(0)
  })
})
