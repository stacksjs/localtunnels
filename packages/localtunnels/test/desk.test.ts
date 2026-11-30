import { afterEach, describe, expect, it } from 'bun:test'
import {
  DeskRelay,
  deriveDeskId,
  formatDeskId,
  generateDeskId,
  hashPin,
  isValidDeskId,
  normalizeDeskId,
  verifyPin,
} from '../src/desk'
import { TunnelClient, TunnelServer } from '../src/tunnel'

describe('desk identity & security', () => {
  it('derives deterministic 9-digit Desk IDs from any seed', () => {
    const a = deriveDeskId('public-key-alpha')
    const b = deriveDeskId('public-key-alpha')
    const c = deriveDeskId('public-key-beta')
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(isValidDeskId(a)).toBe(true)
    expect(a).toMatch(/^[1-9]\d{8}$/)
  })

  it('formats and normalizes 9-digit Desk IDs', () => {
    expect(normalizeDeskId('482-910 374')).toBe('482910374')
    expect(formatDeskId('482910374')).toBe('482 910 374')
    expect(isValidDeskId('482 910 374')).toBe(true)
    expect(isValidDeskId('12345')).toBe(false)
    expect(isValidDeskId(generateDeskId())).toBe(true)
  })

  it('hashes and verifies unattended access PINs with scrypt', () => {
    const stored = hashPin('9482')
    expect(stored).not.toContain('9482')
    expect(verifyPin('9482', stored)).toBe(true)
    expect(verifyPin('0000', stored)).toBe(false)
    expect(verifyPin('9482', 'malformed')).toBe(false)
  })
})

describe('DeskRelay signaling & streaming', () => {
  let relay: DeskRelay | null = null

  afterEach(() => {
    relay?.stop()
    relay = null
  })

  it('routes host registration, connect handshake, frames, input, clipboard, and disconnect', async () => {
    relay = new DeskRelay({ host: '127.0.0.1', port: 0 })
    relay.start()
    const wsUrl = `ws://127.0.0.1:${relay.port}`

    const hostWs = new WebSocket(wsUrl)
    const viewerWs = new WebSocket(wsUrl)

    const hostMsgs: any[] = []
    const viewerMsgs: any[] = []

    const waitFor = (arr: any[], predicate: (m: any) => boolean, timeoutMs = 3000): Promise<any> =>
      new Promise((resolve, reject) => {
        const start = Date.now()
        const tick = () => {
          const hit = arr.find(predicate)
          if (hit)
            return resolve(hit)
          if (Date.now() - start > timeoutMs)
            return reject(new Error('Timed out waiting for relay message'))
          setTimeout(tick, 10)
        }
        tick()
      })

    hostWs.addEventListener('message', e => hostMsgs.push(JSON.parse(String(e.data))))
    viewerWs.addEventListener('message', e => viewerMsgs.push(JSON.parse(String(e.data))))

    await Promise.all([
      new Promise<void>(r => hostWs.addEventListener('open', () => r())),
      new Promise<void>(r => viewerWs.addEventListener('open', () => r())),
    ])

    const deskId = '482910374'
    hostWs.send(JSON.stringify({
      type: 'register-host',
      deskId,
      name: 'Studio Mac',
      os: 'macOS',
      accessMode: 'prompt',
    }))

    const reg = await waitFor(hostMsgs, m => m.type === 'host-registered')
    expect(reg.deskId).toBe(deskId)
    expect(relay.onlineHosts).toHaveLength(1)

    viewerWs.send(JSON.stringify({
      type: 'connect-request',
      requestId: 'req-1',
      targetDeskId: deskId,
      peerId: '111222333',
      peerName: 'MacBook Pro',
      peerOs: 'macOS',
      requestedPermissions: { control: true, clipboard: true, fileTransfer: true, audio: false },
    }))

    const incoming = await waitFor(hostMsgs, m => m.type === 'incoming-request')
    expect(incoming.requestId).toBe('req-1')
    expect(incoming.peerName).toBe('MacBook Pro')

    hostWs.send(JSON.stringify({
      type: 'connect-response',
      requestId: 'req-1',
      accepted: true,
      grantedPermissions: { control: true, clipboard: true, fileTransfer: true, audio: false },
      hostName: 'Studio Mac',
      hostOs: 'macOS',
    }))

    const accepted = await waitFor(viewerMsgs, m => m.type === 'connect-response')
    expect(accepted.accepted).toBe(true)
    expect(relay.activeSessionCount).toBe(1)

    // Host sends frame -> viewer receives it
    hostWs.send(JSON.stringify({
      type: 'frame',
      sessionId: 'req-1',
      seq: 1,
      timestamp: Date.now(),
      width: 1280,
      height: 720,
      mime: 'image/jpeg',
      dataUrl: 'data:image/jpeg;base64,AAAA',
    }))
    const frame = await waitFor(viewerMsgs, m => m.type === 'frame')
    expect(frame.seq).toBe(1)
    expect(frame.width).toBe(1280)

    // Viewer sends input + clipboard -> host receives them
    viewerWs.send(JSON.stringify({
      type: 'input',
      sessionId: 'req-1',
      event: { kind: 'mouse-click', x: 0.5, y: 0.5, button: 'left' },
    }))
    const input = await waitFor(hostMsgs, m => m.type === 'input')
    expect(input.event.kind).toBe('mouse-click')

    viewerWs.send(JSON.stringify({
      type: 'clipboard',
      sessionId: 'req-1',
      text: 'hello remote desk',
    }))
    const clip = await waitFor(hostMsgs, m => m.type === 'clipboard')
    expect(clip.text).toBe('hello remote desk')

    // Disconnect tears down session
    viewerWs.send(JSON.stringify({ type: 'disconnect', sessionId: 'req-1', reason: 'done' }))
    await waitFor(hostMsgs, m => m.type === 'disconnect')
    expect(relay.activeSessionCount).toBe(0)

    hostWs.close()
    viewerWs.close()
  })

  it('rejects connections to offline desks cleanly', async () => {
    relay = new DeskRelay({ host: '127.0.0.1', port: 0 })
    relay.start()
    const ws = new WebSocket(`ws://127.0.0.1:${relay.port}`)
    await new Promise<void>(r => ws.addEventListener('open', () => r()))

    const reply = await new Promise<any>((resolve) => {
      ws.addEventListener('message', e => resolve(JSON.parse(String(e.data))), { once: true })
      ws.send(JSON.stringify({
        type: 'connect-request',
        requestId: 'req-offline',
        targetDeskId: '999888777',
        peerId: '111222333',
        peerName: 'Viewer',
        peerOs: 'macOS',
        requestedPermissions: { control: true, clipboard: true, fileTransfer: false, audio: false },
      }))
    })
    expect(reply.type).toBe('connect-response')
    expect(reply.accepted).toBe(false)
    expect(reply.reason).toContain('offline')
    ws.close()
  })
})

describe('TunnelServer integrated DevTools STX & /desk/ws relay', () => {
  let localApp: ReturnType<typeof Bun.serve> | null = null
  let server: TunnelServer | null = null
  let client: TunnelClient | null = null

  afterEach(async () => {
    client?.disconnect()
    client = null
    if (server)
      await server.stop()
    server = null
    localApp?.stop(true)
    localApp = null
  })

  it('renders STX devtools UI, supports replay & clear, and hosts /desk/ws', async () => {
    let hitCount = 0
    localApp = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        hitCount += 1
        const url = new URL(req.url)
        return Response.json({ ok: true, path: url.pathname, hitCount })
      },
    })

    server = new TunnelServer({ host: '127.0.0.1', port: 0, secure: false })
    await server.start()
    const port = server.getPort()

    client = new TunnelClient({
      host: '127.0.0.1',
      port,
      localPort: localApp.port!,
      localHost: '127.0.0.1',
      subdomain: 'devtest',
      secure: false,
      verbose: false,
    })
    await client.connect()

    const hostHeader = `devtest.127.0.0.1:${port}`

    // 1. Send a proxied request
    const res1 = await fetch(`http://127.0.0.1:${port}/api/hello`, { headers: { Host: hostHeader } })
    expect(res1.status).toBe(200)
    expect(await res1.json()).toEqual({ ok: true, path: '/api/hello', hitCount: 1 })

    // 2. Render STX DevTools HTML
    const dtRes = await fetch(`http://127.0.0.1:${port}/devtools`, { headers: { Host: hostHeader } })
    expect(dtRes.status).toBe(200)
    const dtHtml = await dtRes.text()
    expect(dtHtml).toContain('devtest — localtunnels DevTools')
    expect(dtHtml).not.toContain('{{ pageTitle }}')

    // 3. Stats & requests APIs
    const reqs = await (await fetch(`http://127.0.0.1:${port}/devtools/api/requests`, { headers: { Host: hostHeader } })).json() as any[]
    expect(reqs.length).toBeGreaterThanOrEqual(1)
    const targetReq = reqs.find(r => r.path === '/api/hello')
    expect(targetReq).toBeDefined()

    // 4. Replay captured request
    const replayRes = await (await fetch(`http://127.0.0.1:${port}/devtools/api/replay`, {
      method: 'POST',
      headers: { 'Host': hostHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: targetReq.id }),
    })).json() as any
    expect(replayRes.success).toBe(true)
    expect(replayRes.status).toBe(200)
    expect(hitCount).toBe(2)

    // 5. Clear captured requests
    const delRes = await (await fetch(`http://127.0.0.1:${port}/devtools/api/requests`, {
      method: 'DELETE',
      headers: { Host: hostHeader },
    })).json() as any
    expect(delRes.success).toBe(true)
    const afterClear = await (await fetch(`http://127.0.0.1:${port}/devtools/api/requests`, { headers: { Host: hostHeader } })).json() as any[]
    expect(afterClear).toHaveLength(0)

    // 6. Embedded /desk/ws relay responds to host registration
    const deskWs = new WebSocket(`ws://127.0.0.1:${port}/desk/ws`)
    await new Promise<void>(r => deskWs.addEventListener('open', () => r()))
    const regMsg = await new Promise<any>((resolve) => {
      deskWs.addEventListener('message', e => resolve(JSON.parse(String(e.data))), { once: true })
      deskWs.send(JSON.stringify({
        type: 'register-host',
        deskId: '555666777',
        name: 'Embedded Host',
        os: 'macOS',
        accessMode: 'prompt',
      }))
    })
    expect(regMsg).toEqual({ type: 'host-registered', deskId: '555666777' })
    deskWs.close()
  })
})
